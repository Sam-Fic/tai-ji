/**
 * resync-trigger —— 连接不可用原因的单点持有者（chat-log T-c）。
 *
 * 背景：重同步诊断日志的 reason 字段（session.history / session.subscribe 请求体可选
 * reason）要按触发路径区分 'reconnect' 与 'runtime-restart'，而两条路径在 renderer 的
 * 调用点上是同一个 connected 边沿（useSidebar 的 registerAuxiliaryRefresh('focused-history')
 * → core.refreshHistory；壳不传参，禁改 renderer 的约束下无法由调用点区分）。事实源在
 * 连接状态机里：进入 restarting = runtime 换代（主进程正在拉起新实例），进入 failed /
 * connected→非 connected = 同进程链路断开。
 *
 * 故由 transport 的状态迁移点（唯一能区分两者的地方）写原因，domain/session 的 refreshHistory
 * 与 coordination 的 resubscribeAll 读它——单一写点 + 两个读点，不建第二份判定。
 *
 * [T-f F8 补充写点] runtime-failed IPC 广播（supervisor 上报 runtime 进程意外退出）在
 * setFailed 之后经微任务补写 'runtime-restart'：ws onclose 的「链路断开」归 ('reconnect')
 * 由 stateWatch 的 failed 分支先记（Vue flush 微任务），本写点是同一事实的权威覆盖——进程
 * 换代与链路闪断在 renderer 侧都表现为「进 failed」，只有 supervisor 的退出上报能区分。
 * 两种到达序（IPC 先 / ws 先）都收敛到 'runtime-restart'。
 *
 * 生命周期：模块级单值（非 per-session）。值在下次「链路不可用」迁移时被覆盖，读取点
 * （connected 边沿的同步段内）恒读到「本次掉线的原因」。测试隔离走 resetResyncTrigger。
 */
import type { ResyncReason } from '@taiji/shared'

/** 最近一次链路不可用的原因（初值 'unspecified'：首连前无从区分，首连也无重同步可标）。 */
let lastUnavailable: ResyncReason = 'unspecified'

/** 记录链路不可用原因（写点 = use-connection 的连接状态迁移汇合点）。 */
export function noteConnectionUnavailable(reason: ResyncReason): void {
  lastUnavailable = reason
}

/** 读最近一次链路不可用的原因（读点 = resubscribeAll / refreshHistory 的 connected 边沿）。 */
export function lastUnavailableReason(): ResyncReason {
  return lastUnavailable
}

/** 测试隔离：复位到初值（生产路径无需调用——下次迁移即覆盖）。 */
export function resetResyncTrigger(): void {
  lastUnavailable = 'unspecified'
}
