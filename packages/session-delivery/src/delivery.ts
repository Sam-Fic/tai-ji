/**
 * 投递内核实现：createDelivery（消息域收敛版）。
 *
 * 零 pi 依赖：确认/撤销由适配器（runtime registry / delivery-port）调 handle 方法驱动。
 *
 * 出站模型（message-domain-refactor 收敛）：受理即出站、**一条目一次 port.send**——
 * 合批机制（批拼接 / 组批隔离）随消息域重设计退役：用户消息持久化与身份归
 * outbox（每 session 一份 outbox.json，本包 src/outbox.ts 契约），通知域走
 * delivery-port 的 entry log；批形态的合成职责若仍有需要归 port 提交侧承载，内核
 * 不再拼接文本。
 *
 * 状态模型：条目两态 'pending' | 'delivered'（outbox「有记录 = 未送达」的内存投影）。
 * - pending → delivered：confirmDelivered（message_end 回执命中）/ confirmDeliveredByProof
 *   （details-id 凭据）/ 'acceptance' 锚条目受理即终局。
 * - delivered 仅作内存投影派生（deliveredLog 环形，上限 50 条，供帧装配），不写终局行、
 *   不建终局索引——已送达的持久权威 = pi 会话文件 user entry；跨重启的幂等与恢复归
 *   outbox（runtime 侧 takeStartupPlan），内核零终局持久面。
 *
 * 失败语义（留队并上报，DeliveryFailurePolicy 单值 'retain'）：port.send 失败（含
 * accepted:false 非 deferred）一次即收尾——条目保持 pending 留队（移到队尾让位后续
 * 条目）、lastError 记录、显式上报（onSettled('rejected') / sendChecked waiter
 * reject）。重投时机 = 下一 settled 边沿 / 外部 flush / 新 send（事件驱动，内核零
 * 自动重试——ADR-0122）；失败回合不主动 pump（防同步失败循环）。
 *
 * deferred 语义（设计内等待，DeliveryDeferReason）：`{accepted:false, deferred}` =
 * 消息从未注入底层通道，不计首败——条目留队且**保持队列位**（deferred 是通道整体关闭
 * 的设计内等待——压缩窗 pi 硬拒绝一切 prompt，不存在可插队的旁路；移队尾会让后提交
 * 条目在释放边沿先出站，破坏提交序 FIFO）、checked waiter 按
 * 「受理未知按成功」resolve（不挂死 promise）、非 checked 条目零通知。
 *
 * 判重（收敛为一级）：显式 id 命中在途条目即吞。跨重启幂等归 outbox 记录
 * （upsertPending 同 id 幂等替换），内核不查持久终局——原三级判重链（内存终局索引 /
 * store.hasTerminal）随终局行族一并退役。
 *
 * 持久化（DeliveryStore 最小面）：send/sendChecked 受理前 store.persist（承诺先于
 * 投递尝试；抛错 = 拒收，条目回滚）；delivered 终局与 cancel 时 store.ack（磁盘权威
 * 序：ack 抛错 = 不登记内存终态，分型上抛 DeliveryAckPersistError）。通知域
 * （delivery-port）的 ack 写点经本调用承载（appendEntry ACK 列）；用户消息域的
 * 持久化归 outbox（适配层装配，内核 store 可缺省）。
 *
 * [ADR-0122 退役登记] backoff 自动重试链、watchdog 定时复核、settle 挂死兜底——
 * 时间平抑/补偿类机制全部删除。depth() 口径 = 尚未交通道的 pending 条目数。
 */

import { DeliveryAckPersistError, DeliveryPersistFailedError, DeliveryReclaimError } from './errors.js'
import type {
  DeliveryCancelResult,
  DeliveryConfig,
  DeliveryDeferReason,
  DeliveryEntriesFull,
  DeliveryEntriesProjection,
  DeliveryEntry,
  DeliveryHandleV2,
  DeliveryIntent,
  DeliveryMessage,
  DeliveryPayload,
  DeliveryPort,
  DeliverySendResult,
  DeliverySubmitOptions,
  SendReceipt,
} from './types.js'

/**
 * U4 warn 出口注入：装配方接 extensionLogger 使投递失败警告落 `<dataDir>/logs/`
 * （console.warn 走 stderr tee 不到日志盘——排查无痕）。通用包不硬依赖 taiji logger，
 * 以可选注入挂载。
 */
export interface DeliveryWarnSink {
  /** 投递失败/异常警告出口。缺省 console.warn（前缀 `[session-delivery]`）。 */
  warn?: (msg: string, err?: unknown) => void
}

/** createDelivery 配置（DeliveryConfig + warn 出口注入）。 */
export type DeliveryConfigWithWarn = DeliveryConfig & DeliveryWarnSink

/** 派生视图默认窗口；同时是 delivered 完整条目留存上限（环形）。 */
const DEFAULT_DELIVERED_WINDOW = 50

/** 失败日志正文遮蔽的最短正文长度阈值（超短正文易误伤错误文本中的无关片段）。 */
const MIN_REDACT_PAYLOAD_CHARS = 8

/** sendChecked 的挂起：resolve/reject 挂钩所属条目的 port.send 受理结果（per-entry
 * 字段承载，无中央等待者表——消息域收敛后 checked 与普通条目同队列序出站）。 */
interface AcceptWaiter {
  resolve: () => void
  reject: (err: unknown) => void
}

/**
 * 内核条目：DeliveryEntry + 实现私有字段。msg 为原始消息引用（onSettled 回调身份源）；
 * receiptAnchor 为提交方申报的送达凭据锚；acceptWaiter 为 sendChecked 的受理挂起。
 */
interface KernelEntry extends DeliveryEntry {
  msg: DeliveryMessage
  receiptAnchor: DeliverySubmitOptions['receiptAnchor']
  acceptWaiter: AcceptWaiter | undefined
}

function isThenable(v: unknown): v is Promise<SendReceipt | void> {
  return !!v && typeof (v as Promise<SendReceipt | void>).then === 'function'
}

/** warn 辅助（U4 出口参数化）：注入优先，缺省 console.warn 保持通用包零 logger 依赖。 */
function resolveWarnSink(config?: DeliveryConfigWithWarn): (msg: string, err?: unknown) => void {
  return (
    config?.warn ??
    ((msg: string, err?: unknown) => {
      console.warn(`[session-delivery] ${msg}`, err ?? '')
    })
  )
}

/**
 * 创建投递句柄。
 *
 * 约束：同 session 必须单例 handle（多 handle 并发投递竞态无保护）。
 * subscribeSettled 的退订语义由适配器负责兑现。
 */
export function createDelivery(
  port: DeliveryPort,
  config?: DeliveryConfigWithWarn,
): DeliveryHandleV2 {
  const cfg = {
    intent: 'interrupt-at-turn-boundary' as DeliveryIntent,
    ...config,
  }

  // ─── 内部状态 ─────────────────────────────────────────────
  // @data-owner #15（docs/architecture/data-source-registry.md）：本条目集是「已向
  // 发起方确认 queued 的待投递消息」的内存投影——非持久，runtime 重启即丢（恢复面
  // 归 outbox 启动校验）。active 数组序 = 队列序（含首败留队条目——失败条目移队尾）。
  const active: KernelEntry[] = []
  const activeIndex = new Map<string, KernelEntry>()
  /**
   * delivered 完整条目环形留存（派生视图源，「最近 50 条」）。仅内存投影——判重与
   * 恢复不依赖它（持久权威 = pi 会话文件 / outbox）。
   */
  const deliveredLog: KernelEntry[] = []
  /** 出站在途条目（一条一次 send 的防重位；受理回执到达后复位）。 */
  let inFlightEntry: KernelEntry | null = null
  let disposed = false
  let settledUnsub: (() => void) | undefined
  let idSeq = 0 // 内部条目 id 计数器（未显式传 id 时）

  // onChange 订阅（state topic 装配消费）
  const changeSubs = new Set<() => void>()

  const store = config?.store

  /** 受理前写入记录（承诺先于投递尝试）。抛错 = 承诺未写入 → 调用方拒收。 */
  function persistRecord(e: KernelEntry): void {
    if (!store) return
    store.persist({
      id: e.id,
      lane: e.lane,
      payload: e.payload,
      intent: e.intent,
      recordedAt: e.createdAt,
      receiptAnchor: e.receiptAnchor,
      meta: e.msg.meta,
    })
  }

  /** 终局写持久终局（磁盘权威序第一步）：store.ack 抛错包装分型错误上抛——调用方不得登记内存终态。 */
  function ackStore(id: string, state: 'delivered' | 'cancelled'): void {
    if (!store) return
    try {
      store.ack(id)
    } catch (err) {
      throw new DeliveryAckPersistError(id, state, err)
    }
  }

  function now(): number {
    return Date.now()
  }

  function genId(): string {
    idSeq += 1
    return `d-${idSeq}`
  }

  /** 条目快照（剥离实现私有字段，防外部可变引用泄漏）。payload 引用透传。 */
  function snapshot(e: KernelEntry): DeliveryEntry {
    return {
      id: e.id,
      state: e.state,
      lane: e.lane,
      intent: e.intent,
      payload: e.payload,
      createdAt: e.createdAt,
      updatedAt: e.updatedAt,
      ...(e.attempted === true ? { attempted: true } : {}),
      ...(e.lastError !== undefined ? { lastError: e.lastError } : {}),
      ...(e.settledAt !== undefined ? { settledAt: e.settledAt } : {}),
    }
  }

  function notifyChange(): void {
    // 回调异常隔离：一处订阅者 throw 不得中断其余订阅者与状态机
    for (const cb of changeSubs) {
      try {
        cb()
      } catch (err) {
        warn('onChange callback threw; isolated to keep notifying remaining subscribers', err)
      }
    }
  }

  /** onSettled 回调异常隔离：回调异常 ≠ 投递失败，捕获留痕后状态照常。 */
  function callOnSettled(msg: DeliveryMessage, outcome: 'delivered' | 'rejected'): void {
    try {
      cfg.onSettled?.(msg, outcome)
    } catch (err) {
      warn(`onSettled callback threw (outcome=${outcome}); isolated from delivery state`, err)
    }
  }

  /** 活跃条目是否仍在册（迟到回执/出站收尾检查：已 cancel/dispose 的条目不在）。 */
  function inRegistry(e: KernelEntry): boolean {
    return activeIndex.get(e.id) === e
  }

  /** 首败条目移到队尾（让位后续条目；留队条目的重投仍事件驱动）。deferred 条目**不走**
   * 本函数——保持队列位是释放边沿按提交序重提的前提（见 onSendDeferred）。 */
  function demote(e: KernelEntry): void {
    const idx = active.indexOf(e)
    if (idx === -1) return
    active.splice(idx, 1)
    active.push(e)
  }

  // ─── settled 订阅管理 ──────────────────────────────────────
  function ensureSettledSub(): void {
    if (settledUnsub || !port.subscribeSettled) return
    settledUnsub = port.subscribeSettled(() => {
      if (disposed) return
      // settled 边沿 → flush（受理即出站，无忙闲复核）：留队条目的「下一边沿重投」
      // 由本触发承载；无可投条目时 pump 空转，边沿零成本。
      flush()
    })
  }

  function teardownSettledSub(): void {
    if (settledUnsub) {
      settledUnsub()
      settledUnsub = undefined
    }
  }

  // ─── attemptSend：对单条目执行 port.send ──────────────────
  function attemptSend(e: KernelEntry): void {
    const intent: DeliveryIntent = e.msg.intent ?? cfg.intent
    try {
      const result = port.send(e.msg, intent)
      if (isThenable(result)) {
        result.then(
          (receipt) => onSendReceipt(e, receipt),
          (err: unknown) => onSendFail(e, err),
        )
      } else {
        onSendReceipt(e, result)
      }
    } catch (err) {
      onSendFail(e, err)
    }
  }

  /**
   * 受理判定：拒绝分支按判别字段分流——`{ accepted: false, deferred }` 为设计内等待
   * 走 onSendDeferred（暂不收，非失败）；`{ accepted: false, reason }` 走失败留队上报；
   * void / `{ accepted: true }` = 受理成功（旧 port 兼容）。条目可能在在途窗口内被
   * cancel / confirmDelivered 先行终局——按在册检查跳过（文本身份以在册为准）。
   */
  function onSendReceipt(e: KernelEntry, receipt: SendReceipt | void): void {
    if (inFlightEntry === e) inFlightEntry = null
    if (receipt !== undefined && receipt.accepted === false) {
      if ('deferred' in receipt) {
        onSendDeferred(e, receipt.deferred)
        return
      }
      onSendFail(e, new Error(receipt.reason ?? 'port.send rejected (accepted:false)'))
      return
    }
    onSendOk(e)
  }

  function onSendOk(e: KernelEntry): void {
    if (disposed) return
    // D9⑤ 显式例外保留：checked 的 settle 维持受理口径（受理成功即 resolve）
    if (inRegistry(e) && e.acceptWaiter !== undefined) {
      const waiter = e.acceptWaiter
      e.acceptWaiter = undefined
      waiter.resolve()
    }
    if (!inRegistry(e)) {
      pump()
      return
    }
    e.attempted = true
    e.lastError = undefined
    e.updatedAt = now()
    notifyChange()
    // 'acceptance' 锚条目受理即落地——无回执锚点条目的「受理 = 送达」是唯一可判事实
    // （提交方申报，内核零 pi 知识零正则），直接终态化，不待回执（永挂源构造性消除）。
    if (e.receiptAnchor === 'acceptance') {
      confirmDelivered(e.id)
    }
    pump()
  }

  /** 失败 err 进日志前按条目正文遮蔽（失败日志不回吐正文全文；正文 ≥8 字符才参与）。 */
  function redactErrAgainstPayload(err: unknown, e: KernelEntry): string {
    const raw = err instanceof Error ? err.message : String(err ?? '')
    let out = raw
    const content = e.msg.payload.content
    if (content.length >= MIN_REDACT_PAYLOAD_CHARS && out.includes(content)) out = out.split(content).join('[redacted]')
    return out
  }

  /**
   * 发送失败收尾（留队并上报）：条目保持 pending 留队（移队尾让位后续条目）+
   * lastError 记录 + 显式上报——checked 条目 waiter reject（失败同步交调用方，不重复
   * onSettled）；非 checked 条目 onSettled('rejected')。store 记录保留（恒可重放/重报）。
   * 本回合不主动 pump：失败条目立即重投会形成同步失败循环（首败即停红线的对偶面）——
   * 重投触发由 settled 边沿 / 外部 flush / 新 send 承载（事件驱动）。
   */
  function onSendFail(e: KernelEntry, err: unknown): void {
    if (disposed) return
    // 同步 throw 路径（attemptSend catch）不经 onSendReceipt 的复位点——在此复位防在途位卡死
    if (inFlightEntry === e) inFlightEntry = null
    warn('port.send failed (first-failure stop, no kernel retry)', redactErrAgainstPayload(err, e))
    if (!inRegistry(e)) {
      pump()
      return
    }
    if (e.acceptWaiter !== undefined) {
      const waiter = e.acceptWaiter
      e.acceptWaiter = undefined
      waiter.reject(err)
    } else {
      callOnSettled(e.msg, 'rejected')
    }
    const ts = now()
    e.lastError = err instanceof Error ? err.message : String(err ?? '')
    e.updatedAt = ts
    demote(e)
    notifyChange()
  }

  /**
   * 设计内等待收尾：port.send 返回 `{ accepted: false, deferred }`（消息从未注入底层
   * 通道）时，不计首败——条目留队且保持队列位（等投递端下一边沿重提，窗口结束的 flush
   * 承诺重投；不移队尾：deferred 是通道整体关闭的设计内等待，队首保持 = 释放边沿按
   * 提交序重提，移队尾会让后提交条目插队）、checked waiter 按「受理未知按成功」resolve
   * （不挂死）、非 checked 条目零通知。本回合不主动 pump：提交窗未结束时重投必再次
   * 被 hold（同步循环）。
   */
  function onSendDeferred(e: KernelEntry, reason: DeliveryDeferReason): void {
    if (disposed) return
    if (inRegistry(e) && e.acceptWaiter !== undefined) {
      const waiter = e.acceptWaiter
      e.acceptWaiter = undefined
      waiter.resolve()
    }
    warn(
      `port.send deferred (designed-in wait, reason=${reason}); entry stays queued for next dispatch edge`,
    )
  }

  // ─── pump：在途空闲时取下一条可投条目 ─────────────────────
  /** checked（挂起受理确认）优先直投，其余 FIFO（首败条目已移队尾让位；deferred 条目
   * 保持队列位——窗口结束的边沿按提交序重提）。attempted 条目（已交通道待回执，原
   * delivering 态语义）不参与重投——再次投递会与在途文本双投。 */
  function nextDispatchable(): KernelEntry | undefined {
    for (const e of active) {
      if (e.acceptWaiter !== undefined && e.attempted !== true) return e
    }
    for (const e of active) {
      if (e.attempted !== true) return e
    }
    return undefined
  }

  function pump(): void {
    if (disposed || inFlightEntry !== null) return
    const e = nextDispatchable()
    if (e === undefined) return
    inFlightEntry = e
    attemptSend(e)
  }

  // ─── warn 出口 ────────────────────────────────────────────
  const warnSink = resolveWarnSink(config)

  function warn(msg: string, err?: unknown): void {
    warnSink(msg, err)
  }

  // ─── 在途 id 幂等判重（收敛一级）───────────────────────────
  function seenId(id: string | undefined): boolean {
    if (id === undefined) return false
    return activeIndex.has(id)
  }

  function removeActive(e: KernelEntry): void {
    const idx = active.indexOf(e)
    if (idx !== -1) active.splice(idx, 1)
    activeIndex.delete(e.id)
  }

  function createEntry(msg: DeliveryMessage, opts?: DeliverySubmitOptions): KernelEntry {
    const ts = now()
    const entry: KernelEntry = {
      id: opts?.id ?? genId(),
      state: 'pending',
      lane: opts?.lane ?? 'direct',
      intent: msg.intent ?? cfg.intent,
      payload: msg.payload,
      createdAt: ts,
      updatedAt: ts,
      msg,
      receiptAnchor: opts?.receiptAnchor ?? 'marker',
      acceptWaiter: undefined,
    }
    active.push(entry)
    activeIndex.set(entry.id, entry)
    notifyChange()
    return entry
  }

  // ─── 入口函数 ──────────────────────────────────────────────

  function send(msg: DeliveryMessage, opts?: DeliverySubmitOptions): DeliverySendResult {
    if (disposed) {
      warn('send ignored: delivery handle disposed (caller should re-create the handle)')
      return { kind: 'rejected', reason: 'disposed' }
    }

    // 1. payload 能力 fail-fast
    if (!port.supportedPayloads.includes(msg.payload.kind)) {
      warn(`unsupported payload kind: ${msg.payload.kind}`)
      return { kind: 'rejected', reason: 'unsupported-payload' }
    }

    // 2. 在途 id 幂等判重（重报去重；跨重启幂等归 outbox 记录）
    if (seenId(opts?.id)) {
      warn(`send swallowed by idempotency dedupe: id already seen (id=${opts?.id})`)
      return { kind: 'swallowed', reason: 'already-seen' }
    }

    // 3. 入条目（pending）+ 受理前写入记录（承诺先于投递尝试；persist 失败 =
    //    承诺未写入 → 拒收，条目已回滚）
    const entry = createEntry(msg, opts)
    try {
      persistRecord(entry)
    } catch (err) {
      warn(`store.persist failed before accept; entry rejected (id=${entry.id})`, err)
      removeActive(entry)
      return { kind: 'rejected', reason: 'persist-failed' }
    }

    // 4. 立即投（受理即出站，无忙闲门禁；留队条目由 pump 按序承载）
    ensureSettledSub()
    pump()
    return { kind: 'accepted', id: entry.id }
  }

  async function sendChecked(msg: DeliveryMessage, opts?: DeliverySubmitOptions): Promise<void> {
    if (disposed) throw new Error('delivery handle disposed')

    // payload 能力 fail-fast
    if (!port.supportedPayloads.includes(msg.payload.kind)) {
      throw new Error(`unsupported payload kind: ${msg.payload.kind}`)
    }

    // 在途 id 幂等判重（已见过，resolve——与 send 吞同语义）
    if (seenId(opts?.id)) {
      warn(`sendChecked swallowed by idempotency dedupe: id already seen (id=${opts?.id})`)
      return
    }

    // 入条目 + 受理前写入记录（persist 失败 = 承诺未写入 → 分型错误 reject，条目已回滚）
    const entry = createEntry(msg, opts)
    try {
      persistRecord(entry)
    } catch (err) {
      removeActive(entry)
      // 分型错误：persist 抛错 = 承诺未落盘、条目已回滚——消费方 instanceof 判别后走
      // 「拒收 + 债权 disarm」，与其余 throw（出站首败 = 承诺已 persist，留队上报）区分。
      throw new DeliveryPersistFailedError(entry.id, err)
    }
    ensureSettledSub()

    // 受理口径等待：resolve 挂钩本条目的 port.send 受理结果（受理成功即 resolve——
    // session_manager send 的「立即受理确认」契约锚；deferred 按「受理未知按成功」
    // resolve 不挂死；首败 reject 且条目留队）。checked 条目优先直投（nextDispatchable）。
    return new Promise<void>((resolve, reject) => {
      entry.acceptWaiter = { resolve, reject }
      pump()
    })
  }

  function flush(): void {
    if (disposed) return
    pump()
  }

  function depth(): number {
    // 口径 = 尚未交通道的 pending 条目数（attempted 条目已受理，等回执不计）。
    let n = 0
    for (const e of active) if (e.attempted !== true) n++
    return n
  }

  // ─── 视图 / 订阅 ──────────────────────────────────────────

  function entriesFull(): DeliveryEntriesFull {
    return { active: active.map(snapshot) }
  }

  function projection(): DeliveryEntriesProjection {
    return { entries: [...active.map(snapshot), ...deliveredLog.map(snapshot)] }
  }

  function onChange(cb: () => void): () => void {
    changeSubs.add(cb)
    return () => {
      changeSubs.delete(cb)
    }
  }

  // ─── 送达确认 ─────────────────────────────────────────────

  function confirmDelivered(id: string): boolean {
    if (disposed) {
      warn(`confirmDelivered ignored: delivery handle disposed (id=${id})`)
      return false
    }
    const e = activeIndex.get(id)
    if (!e) return false // 未知 id：幂等 no-op
    if (e.state !== 'pending') return false
    // 磁盘权威序：持久终局写盘成功后才登记内存投影；写盘失败在任一内存变更前抛
    // DeliveryAckPersistError 中止（条目留守 pending）。外部送达事实不回滚——恢复后
    // 可能重报（outbox 侧 at-least-once 显式接受），返回 false = 终局未登记（回执
    // 边沿幂等重入，写盘恢复后同一调用补落终局）。
    try {
      ackStore(e.id, 'delivered')
    } catch (err) {
      if (!(err instanceof DeliveryAckPersistError)) throw err
      warn(`store.ack failed; terminal not registered, entry stays pending (id=${id})`, err)
      return false
    }
    const idx = active.indexOf(e)
    if (idx !== -1) active.splice(idx, 1)
    activeIndex.delete(e.id)
    if (inFlightEntry === e) inFlightEntry = null
    const ts = now()
    e.state = 'delivered'
    e.updatedAt = ts
    e.settledAt = ts
    e.lastError = undefined
    // delivered 蕴含受理已发生：挂起的 sendChecked 受理确认随之了结（回执先于受理
    // 回执到达的时序倒挂下 waiter 不永挂）。
    if (e.acceptWaiter !== undefined) {
      const waiter = e.acceptWaiter
      e.acceptWaiter = undefined
      waiter.resolve()
    }
    deliveredLog.push(e)
    if (deliveredLog.length > DEFAULT_DELIVERED_WINDOW) deliveredLog.shift()
    notifyChange()
    // 'delivered' 仅由送达回执（本调用）驱动回调；per-message 契约保持
    if (!disposed) callOnSettled(e.msg, 'delivered')
    return true
  }

  function confirmDeliveredByProof(id: string): boolean {
    if (disposed) {
      warn(`confirmDeliveredByProof ignored: delivery handle disposed (id=${id})`)
      return false
    }
    const e = activeIndex.get(id)
    // 幂等：未知 / 已终态 no-op；凭据锚分派——只有申报 'details-id' 的条目走凭据检查
    // （marker 走回执命中、acceptance 受理即终态，各有判定通路，误确认在结构上不可达）
    if (!e || e.receiptAnchor !== 'details-id') return false
    if (e.state !== 'pending') return false
    if (!cfg.proofCheck) {
      warn(`details-id entry has no proofCheck injected; delivery unconfirmed (id=${id})`)
      return false
    }
    let proven: boolean
    try {
      proven = cfg.proofCheck(id)
    } catch (err) {
      // 凭据检查异常降级：视为未送达 + warn 留痕（条目留守等下一次证据驱动调用）
      warn(`proofCheck threw; treating as not-delivered (id=${id})`, err)
      return false
    }
    if (!proven) return false
    return confirmDelivered(id)
  }

  // ─── 撤销 / 编辑 ──────────────────────────────────────────

  function cancel(id: string): DeliveryCancelResult {
    if (disposed) {
      // disposed 后以 not-found 返回（判别联合不扩面），真因经 warn 留痕
      warn(`cancel ignored: delivery handle disposed (id=${id}, reported as not-found)`)
      return { kind: 'not-found' }
    }
    const e = activeIndex.get(id)
    if (!e) return { kind: 'not-found' }
    // 撤销意图的通知面：挂起的 sendChecked waiter reject（条目已被内核移除——不是
    // 投递失败，消费方 instanceof 判别 DeliveryReclaimError 后只记日志）。
    if (e.acceptWaiter !== undefined) {
      const waiter = e.acceptWaiter
      e.acceptWaiter = undefined
      waiter.reject(new DeliveryReclaimError('cancelled', id))
    }
    // 磁盘权威序：持久终局写盘失败 → 条目留守 pending（不移除），分型错误上抛——
    // cancel 是用户驱动入口，显式失败面 = 调用方收到撤销未生效并可重试。
    try {
      ackStore(e.id, 'cancelled')
    } catch (err) {
      if (!(err instanceof DeliveryAckPersistError)) throw err
      warn(`store.ack failed; cancel not registered, entry stays pending (id=${id})`, err)
      throw err
    }
    removeActive(e)
    if (inFlightEntry === e) inFlightEntry = null
    // 条目集变更通知：cancel 使条目离场（projection 不再含它），订阅方（session.delivery
    // topic 等）依 onChange 收敛帧——漏发即前端队列区留幽灵条目（下一次无关变更才消失）。
    notifyChange()
    pump()
    return { kind: 'cancelled', entry: snapshot(e) }
  }

  function edit(id: string, payload: DeliveryPayload): boolean {
    if (disposed) return false
    const e = activeIndex.get(id)
    if (!e) return false
    if (e.state !== 'pending') return false
    // 已交通道（attempted / 在途出站）拒绝：文本可能已进底层通道，替换会双投——
    // 已投条目的编辑走撤回-重投编排（调用方职责，经 outbox 记录承载）。
    if (e.attempted === true || inFlightEntry === e) return false
    e.payload = payload
    // msg 与条目 payload 单一真值：onSettled per-message 契约的消费方拿到替换后内容
    e.msg.payload = payload
    e.updatedAt = now()
    notifyChange()
    return true
  }

  /**
   * 终态回调契约：dispose 丢弃条目但**不**触发 onSettled(_, 'rejected')
   * （sendChecked 挂起除外——显式 reject 兜底）。依赖 onSettled 做清理/对账的调用方
   * 须自行在 dispose 路径补记录。
   */
  function dispose(): void {
    disposed = true

    teardownSettledSub()

    // 挂起中的 sendChecked 不留永久 pending（reject 先于清空——数组清空后无处遍历）
    for (const e of active) {
      e.acceptWaiter?.reject(new Error('delivery handle disposed'))
    }
    active.length = 0
    activeIndex.clear()
    deliveredLog.length = 0
    inFlightEntry = null
    changeSubs.clear()
  }

  return { send, sendChecked, flush, depth, entriesFull, projection, onChange, confirmDelivered, confirmDeliveredByProof, cancel, edit, dispose }
}
