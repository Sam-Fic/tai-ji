import type { ChildProcess } from 'node:child_process'
import type net from 'node:net'

/** holder 死亡事件形态（E7）：接管态 = 生命线 socket close；spawned 态 = child exit。 */
export type HolderLostForm = 'adopted' | 'spawned'

/**
 * 摘除死亡监听。顺序契约（E7，close() 两分支首动作）：main 自发关闭（restart /
 * before-quit 的 destroy 生命线、stdin.end）必须先 disarm 再 destroy/end——否则
 * main 自己触发的 socket close / child exit 会被误判为 holder 死亡（摘 env + 误报
 * 日志 → 只换 pi 升级后 runtime 落直连）。
 */
export function armAdoptedLost(socket: net.Socket, onLost: () => void): { disarm(): void } {
  const onClose = () => onLost()
  socket.once('close', onClose)
  return {
    disarm: () => { socket.off('close', onClose) },
  }
}

/**
 * spawned 态死亡监听（E7）：child exit 是 holder 进程死亡的直接事实。正常收尾
 * （close() 的 stdin.end → holder EOF 自退）同样发射 exit——先 disarm 再 end。
 */
export function armSpawnedLost(child: ChildProcess, onLost: () => void): { disarm(): void } {
  const onExit = () => onLost()
  child.once('exit', onExit)
  return {
    disarm: () => { child.off('exit', onExit) },
  }
}
