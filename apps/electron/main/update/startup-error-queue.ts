/**
 * 启动相位升级错误补投队列（main → renderer 的 update:error 通道）。
 *
 * holder 版本门 / 渡口拒绝发生在 bootstrapMainWindow 内，此刻 renderer 尚未挂载
 * （AppShell 仅在 WS 连接后渲染，Sidebar setup 才注册 onUpdateError 监听），
 * webContents.send 无缓冲必丢。载荷入队，由 renderer 的启动拉取
 * （update:getLaunchResult）排空补投——该拉取由 useAppUpdate 控制器在
 * subscribeProgress 注册监听之后发起（Sidebar setup: useAppUpdate().initAutoCheck()），
 * 故补投必达。推送是即时提示（renderer 已订阅时立刻可见），队列是事实通道
 * （ADR-0097 拉为主、推补充）：推送丢了不丢消息，补投不依赖任何时序假设。
 */
import type { UpdateErrorPayload } from '@taiji/shared'

export function createStartupErrorQueue(send: (payload: UpdateErrorPayload) => void) {
  const pending: UpdateErrorPayload[] = []
  return {
    /** 入队一条待补投的升级错误并即时推送（renderer 未订阅时这次推送丢失，队列保证补投）。 */
    enqueue(payload: UpdateErrorPayload): void {
      pending.push(payload)
      send(payload)
    },
    /** 排空队列并逐条补投（renderer 完成订阅后的启动拉取调用；一次性）。 */
    drain(): void {
      for (const payload of pending.splice(0)) send(payload)
    },
  }
}
