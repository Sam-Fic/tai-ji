/**
 * 后台任务交付门禁查询槽——bte 单例任务表 ↔ 消费方（structured-output 交付门禁等）
 * 的跨 extension 进程级通道契约（subagent-bash-bg delivery-gate / G3）。
 *
 * 为什么是槽而不是依赖边：bte 与消费方之间不存在 npm 依赖边（跨扩展依赖通道
 * 不存在，delivery-port 注释同款论证），双方共同依赖本契约包；槽键 Symbol.for
 * + globalThis（C-ext-06）防 jiti 多实例槽分裂，先例 = pi-delivery-port。
 *
 * 只读契约（设计非功能项）：接口只暴露查询方法，不暴露任何写路径——消费方不得
 * 经槽写单例表 / registry；写路径单点仍在 bte（registerSpawnedTask / finalizeTask /
 * markResultSettled），「每次 registry 写先经内存状态更新」不变量（task-store.ts
 * 头部登记）不受新读方影响。
 *
 * 缺席语义 = 消费方放行：bte 未装 / 未 load 时无登记任务存在，无门禁对象；
 * 误实现为缺席拒绝会把独立 pi 用户「装 structured-output 不装 bte」的 workflow
 * 流程全部打断（fail-closed 错误方向）。
 *
 * 查询面语义（D1-1 扩面）：交付必须建立在**已结束且结果面已处置**的事实上——
 * 「活跃」（running/killing）只是两种不可交付形态之一；任务自然退出（含 exit 1）
 * 后的输出若从未被模型处置，交付同样建立在没看的事实上。因此查询面按两态分开
 * 暴露，判据由消费方组合：
 *  - listActiveBackgroundTasks（running/killing）→ 等它结束；
 *  - listUnsettledCompletedTasks（终态且本进程从未处置）→ 先读结果或显式放弃；
 *  - countEvictedUnsettledTasks（可选）→ 内存上限淘汰掉的未读条目累计数，供文案
 *    如实说明「视野之外还有 N 条」。
 * 「结果面已处置」的事实源 = bte 条目上的 resultSettledAt（写点全是「结果确实到达
 * 模型」的事实：完成通知送达 / bash_output 详情读取「读过了」/ bash_kill 显式放弃
 * 「明确不要了」（含对已终态任务的放弃）；enforcement 不是时间窗判据——ADR-0122：
 * 不据时间做决策，只记事实）。
 */

import type { BackgroundTaskState } from './background-task'

/** 进程级槽键（C-ext-06：Symbol.for + globalThis，防 jiti 多实例槽分裂）。 */
export const BACKGROUND_TASK_QUERY_SLOT_KEY = Symbol.for(
  '@zhushanwen/extension-protocol.backgroundTaskQuery',
)

/** 单条后台任务摘要（只读投影：标识 + 状态；数量经数组长度承载）。 */
export interface ActiveBackgroundTaskSummary { // oe-exempt:20261203:framework:跨扩展槽契约投影（bte 定义、消费方结构兼容锚，非单实现抽象）
  taskId: string
  /**
   * 条目状态。值域约束：实现方经活跃判定（isActiveBackgroundTaskState）过滤后
   * 只返回 running / killing；类型面保留全枚举，避免实现侧为收窄做无谓 cast。
   */
  state: BackgroundTaskState
}

/** 已结束但从未被收取的任务摘要（只读投影，字段语义同 ActiveBackgroundTaskSummary）。 */
export interface UnsettledBackgroundTaskSummary { // oe-exempt:20261203:framework:跨扩展槽契约投影（v2 投影与既有摘要同形，消费方按状态给出不同指引）
  taskId: string
  /** 值域约束：实现方经终态判定过滤后只返回 exited / orphaned。 */
  state: BackgroundTaskState
}

/**
 * 本进程后台任务查询接口（只读）。实现方 = bte 装配（default(pi) 挂槽），
 * 事实源 = bte 模块级单例任务表；消费方 = structured-output 交付门禁。
 */
export interface ActiveBackgroundTaskQuery { // oe-exempt:20261203:framework:跨扩展槽契约接口（bte 定义、structured-output 门禁消费，非单实现抽象）
  /** 全部活跃（running / killing）条目摘要，startedAt 升序无保证——排序归消费方。 */
  listActiveBackgroundTasks(): ActiveBackgroundTaskSummary[]
  /**
   * 全部终态（exited / orphaned）且本进程**从未收取**（resultSettledAt 缺省）的条目摘要。
   * 收取事实由 bash_output 读取时写入条目（markResultSettled），本查询只读该事实。
   *
   * 视野边界：实现方可能对终态条目设内存上限（bte = LRU 50）。被淘汰的未读条目不在
   * 本列表里——其事实由 countEvictedUnsettledTasks 承载，消费方不得把空数组当成
   * 「全部已读」。
   */
  listUnsettledCompletedTasks(): UnsettledBackgroundTaskSummary[]
  /**
   * 累计因容量淘汰而从未读取结果的终态条目数（可选；实现方不提供 = 无容量代价，
   * 缺席按 0 处理）。淘汰是内存上限的必然代价，但静默丢掉「有结果没交到模型手里」
   * 的事实不行——实现方在淘汰那一刻 warn 留痕，并经本方法把累计数交给门禁，
   * 使拒绝文案能告知模型「有 N 条结果已因容量被丢弃」。
   *
   * 语义是累计事实（只增不减，进程级），不是当前存量：它不能被用来反推仍可读的任务。
   */
  countEvictedUnsettledTasks?(): number
}
// 历史注记（F07-2 contract-drift 裁剪）：本接口曾另有 countActiveBackgroundTasks()
// （等价 listActiveBackgroundTasks().length 的「便利口径」）——全仓零生产消费
// （唯一调用点 = 测试与探针），已删；接口面最小完备，数量经数组长度承载。

type BackgroundTaskQuerySlot = { current: ActiveBackgroundTaskQuery | undefined }

function getSlot(): BackgroundTaskQuerySlot {
  // globalThis 无 symbol 索引签名，Reflect 安全读写
  const slot = Reflect.get(globalThis, BACKGROUND_TASK_QUERY_SLOT_KEY) as
    | BackgroundTaskQuerySlot
    | undefined
  if (slot !== undefined) return slot
  const created: BackgroundTaskQuerySlot = { current: undefined }
  Reflect.set(globalThis, BACKGROUND_TASK_QUERY_SLOT_KEY, created)
  return created
}

/** 装配入口：bte default(pi) 挂查询实现。重复 load（session 替换）同槽覆盖，幂等。 */
export function setActiveBackgroundTaskQuery(query: ActiveBackgroundTaskQuery): void {
  getSlot().current = query
}

/** 消费入口：未装配（bte 缺席窗口）→ undefined——调用方按缺席语义放行。 */
export function getActiveBackgroundTaskQuery(): ActiveBackgroundTaskQuery | undefined {
  return getSlot().current
}

/** 测试隔离：清进程级绑定（生产禁用——槽生命周期与进程内 bte 装配一致）。 */
export function _resetBackgroundTaskQueryForTest(): void {
  getSlot().current = undefined
}
