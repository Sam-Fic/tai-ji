/**
 * RUNTIME_PORT 推送载荷的 remote 装饰挂点（main.ts 窗口创建路径安装）。
 *
 * 为什么包装 webContents.send：RUNTIME_PORT 的广播由 supervisor 单点发出
 * （onRuntimeReady / restartRuntime 幂等重播等），supervisor 域归 Stream R 改动、
 * 本流禁改——remote 模式下快照注入（port=代理端口等三字段）只能在 main→renderer
 * 的唯一出口（webContents.send）上按通道拦截装饰。local 模式（装饰器为 null）逐
 * 字节直通，现有行为零变化。
 *
 * 安装点 = main.ts 的 createWindowFn（bootstrap 与 create-window IPC 两条建窗路径
 * 都汇于此），每个窗口装一次；装饰函数按次取用（controller.snapshotDecorator()），
 * 模式切换即时生效，无需重建窗口。
 *
 * 依赖方向：send-decorator → @taiji/shared（通道名/形态）。无 electron 类型依赖
 * （webContents 以结构化类型接收，可单测）。
 */
import { RUNTIME_PORT } from '@taiji/shared'
import type { RuntimeTargetSnapshot } from '@taiji/shared'

/** 快照形态判据（只装饰形似 RuntimeTargetSnapshot 的载荷——通道语义唯一，防御性收窄）。 */
function looksLikeTargetSnapshot(payload: unknown): payload is RuntimeTargetSnapshot {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false
  const record = payload as Record<string, unknown>
  return (
    typeof record.seq === 'number' &&
    typeof record.runtimeId === 'string' &&
    typeof record.port === 'number' &&
    typeof record.token === 'string'
  )
}

/** webContents.send 的结构化最小面（避免 import electron 类型，保持可单测）。 */
export interface SendLikeWebContents { // oe-exempt:20261201:framework:webContents.send 形状注入端口（RUNTIME_PORT 推送拦截点 DI，不依 electron 类型）
  send(channel: string, ...args: unknown[]): void
}

/**
 * 把窗口 webContents.send 包装为「RUNTIME_PORT 载荷按需装饰」：getDecorator() 返回
 * null 时直通（local 模式原样），返回装饰函数时对快照形态载荷施加装饰。
 * 幂等：重复安装同一实例会叠加包装（main.ts 每窗口只装一次；重复调用属编程错误
 * 不做防御）。
 */
export function attachRuntimePortSnapshotDecorator(
  webContents: SendLikeWebContents,
  getDecorator: () => ((snapshot: RuntimeTargetSnapshot) => RuntimeTargetSnapshot) | null,
): void {
  const originalSend = webContents.send.bind(webContents)
  webContents.send = (channel: string, ...args: unknown[]): void => {
    if (channel === RUNTIME_PORT && args.length > 0 && looksLikeTargetSnapshot(args[0])) {
      const decorate = getDecorator()
      if (decorate !== null) {
        const decorated = decorate(args[0])
        // 装饰函数返回原引用（local 直通）时保持 args 原样，零拷贝零行为差
        if (decorated !== args[0]) {
          return originalSend(channel, decorated, ...args.slice(1))
        }
      }
    }
    return originalSend(channel, ...args)
  }
}
