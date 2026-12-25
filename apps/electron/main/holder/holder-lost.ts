import type { ChildProcess } from 'node:child_process'
import type net from 'node:net'

/** holder 死亡事件形态（E7）：接管态 = 生命线 socket close；spawned 态 = child exit。 */
export type HolderLostForm = 'adopted' | 'spawned'

/**
 * 接管态死亡监听（E7）：生命线 socket close 是 holder 进程死亡的唯一、最早的内核级
 * 事件（新 main 非 parent，waitpid/SIGCHLD 不可用）。close 事件同时也会在 main 自发
 * destroy 时发射——顺序契约由 disarm 承载。
 *
 * close 是单发事件：若死亡事实先于 arm（destroyed 已置位），挂 once('close') 永不
 * 触发——arm 时同步补发（死亡事实驱动，非时间推测）。
 */
export function armAdoptedLost(socket: net.Socket, onLost: () => void): { disarm(): void } {
  if (socket.destroyed) {
    onLost()
    return { disarm: () => {} }
  }
  const onClose = () => onLost()
  socket.once('close', onClose)
  return {
    disarm: () => { socket.off('close', onClose) },
  }
}

/**
 * spawned 态死亡监听（E7）：child exit 是 holder 进程死亡的直接事实。正常收尾
 * （close() 的 stdin.end → holder EOF 自退）同样发射 exit——先 disarm 再 end。
 *
 * exit 是单发事件：waitForHolderReady 的 settle 会 off 掉自己的 exit 监听，若死亡
 * 事实先于本 arm（exitCode/signalCode 已置位——Node 在 emit 'exit' 前赋值），新监听
 * 永不触发——arm 时同步补发（死亡事实驱动，非时间推测）。
 */
export function armSpawnedLost(child: ChildProcess, onLost: () => void): { disarm(): void } {
  if (child.exitCode !== null || child.signalCode !== null) {
    onLost()
    return { disarm: () => {} }
  }
  const onExit = () => onLost()
  child.once('exit', onExit)
  return {
    disarm: () => { child.off('exit', onExit) },
  }
}
