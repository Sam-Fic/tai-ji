/**
 * 内核错误类（msg-pipeline-debloat D4-1，审计候选 16）。
 *
 * 判别形态依据（设计 §3.3 D4 尾注）：本包与消费方（runtime registry）是进程内同包
 * 调用边界——编译期类型可得，instanceof 是最简判别且免词表；与跨进程 WS 边界的
 * error envelope 分类码形态不构成双轨。
 */

/**
 * 「用户主动回收」对挂起 sendChecked waiter 的 reject 错误类。
 *
 * 产生点（delivery.ts）：cancel 终结条目（queued/failed 本地终结 + delivering 收回确认）
 * 与 drain 全量回收时的 waiter reject。语义：文本已回草稿（V9/V11），条目已被内核
 * 终结——不是投递失败，消费方（registry dispose 错误分级）据 instanceof 判别后
 * 只记日志、不进用户可见错误范围。
 *
 * 结构化字段（原文案契约的语义信息转字段，文案漂移不再击穿判别）：
 * - kind：回收方式。'cancelled' = cancel(id) 单条回收；'drained' = drain() 全量回收。
 * - entryId：被回收条目 id（drain 全量回收无单条目指向，undefined）。
 *
 * message 保持历史文案形态（`delivery cancelled: <id>` / `delivery drained`）：
 * 日志与诊断输出字节级不变，判别不再依赖它。
 */
export class DeliveryReclaimError extends Error {
  readonly kind: 'cancelled' | 'drained'
  readonly entryId: string | undefined

  constructor(kind: 'cancelled' | 'drained', entryId?: string) {
    super(kind === 'cancelled' ? `delivery cancelled: ${entryId ?? ''}` : 'delivery drained')
    this.name = 'DeliveryReclaimError'
    this.kind = kind
    this.entryId = entryId
  }
}

/**
 * 「终局事实已发生，但持久终局（store.ack）写入失败」的分型错误（2026-10-30 用户裁决
 * 「磁盘为准」：内存终态必须以磁盘确认为准）。
 *
 * 产生点（delivery.ts ackStore）：confirmDelivered / cancel / drain 终局化时先写持久
 * 终局，store.ack 抛错即包装为本类——内核不登记内存终态（条目留守活跃集非终态，判重
 * 与恢复以磁盘为唯一权威），由各终局入口捕获留痕并显式上报。
 *
 * 语义边界：外部送达事实不可回滚（消息已实际发出）——写盘失败期间该条不视为已终态，
 * 恢复（重启重放 / 下一回执边沿重驱动）后可能重投，at-least-once 语义被显式接受
 * （宁可可能重投，不做内存单方终态）。
 *
 * 结构化字段：
 * - entryId：终局写入失败的条目 id。
 * - state：本应落定的终态（'delivered' | 'cancelled'）——文案按它分叉：delivered 强调
 *   送达事实已成立；cancelled 强调本地撤销意图已发生但持久撤销凭据未落。
 */
export class DeliveryAckPersistError extends Error {
  readonly entryId: string
  readonly state: 'delivered' | 'cancelled'

  constructor(entryId: string, state: 'delivered' | 'cancelled', cause?: unknown) {
    super(
      state === 'delivered'
        ? `delivery delivered but terminal record not persisted; recovery may redeliver (id=${entryId})`
        : `entry cancelled locally but terminal record not persisted; recovery may redeliver (id=${entryId})`,
      { cause },
    )
    this.name = 'DeliveryAckPersistError'
    this.entryId = entryId
    this.state = state
  }
}

/**
 * 「受理前持久化（store.persist）失败」的分型错误（v13.1 D8/D9 分型锚）：persist 抛
 * 错 = 承诺未落盘 → 条目已回滚，**无投递承诺产生**。消费方（session-manager-handler
 * 的 sendChecked catch）据 instanceof 判别后走「拒收 + 债权 disarm」路径（D8）；其余
 * throw（出站首败等）= 承诺已 persist，走「已受理并留队、补投归重放对账接管」路径
 * （D9：armed 保留，重放接管；[C02-3/C04-6] 回执禁 retry 话术——同正文重发 = 双投）。
 *
 * 结构化字段：entryId = 被拒收条目 id。cause 的原文并入 message（回执要给用户可操作
 * 的原因——「磁盘满」与「权限不足」的恢复动作不同，只报分型等于把原因藏起来）。
 */
export class DeliveryPersistFailedError extends Error {
  readonly entryId: string

  constructor(entryId: string, cause?: unknown) {
    const causeText =
      cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : cause === undefined ? '' : String(cause)
    super(
      causeText === ''
        ? `store.persist failed before accept (id=${entryId})`
        : `store.persist failed before accept (id=${entryId}): ${causeText}`,
      { cause },
    )
    this.name = 'DeliveryPersistFailedError'
    this.entryId = entryId
  }
}
