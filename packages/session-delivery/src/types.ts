/**
 * @zhushanwen/session-delivery 类型定义（消息域收敛版）。
 *
 * 设计约束：
 * - 零 pi 依赖：不出现 steer/followUp/triggerTurn/streamingBehavior 等 pi 词汇。
 *   lane 字面量中的 'steer' 是投递路径语义名（非 pi API 词汇）——intent → 底层参数的
 *   翻译在适配器内部，本包零依赖纪律对 lane 不破例。
 *   登记例外（S-1-6）：outbox.ts `OutboxIntent` 是锁定的磁盘持久词表（'steer' | 'followUp'），
 *   与 `DeliveryIntent` 两套词表的唯一转换点 = runtime `session-delivery-registry.ts`
 *   的 `toStreamingBehavior` / `deliveryIntentOf`；新代码不得再写第三套映射。
 * - 判别联合 payload：适配器声明 supportedPayloads 能力。
 * - 持久化两段（唯一权威源，见 outbox.ts 契约）：未送达 = taiji 侧 outbox 记录；
 *   已送达 = pi 会话文件 user entry（文本尾 shared marker），taiji 不留副本。内核
 *   不写终局行、不建终局索引——送达确认只驱动内存投影与 onSettled 通知。
 *
 * 消息域收敛（message-domain-refactor，outbox 契约同批）：条目状态收敛为
 * 'pending' | 'delivered' 两态（outbox「有记录 = 未送达」的内存投影）；失败保留
 * 策略收敛为单一语义「留队并上报」（DeliveryFailurePolicy 单值）；判重收敛为在途
 * 条目 id 一级（幂等重建归 outbox，内核不查持久终局）；合批删除（一条目一次
 * port.send）；DeliveryStore 端口收敛为 persist/ack/loadUndelivered/loadAll 最小面。
 */

// ─── 投递意图 ───────────────────────────────────────────────

/** 投递意图：turn 边界抢占 / run 结束后注入，均含 idle 唤醒语义。 */
export type DeliveryIntent = 'interrupt-at-turn-boundary' | 'after-run'

// ─── 消息 payload ───────────────────────────────────────────

/**
 * 文本 payload。images：可选图片附件（base64 data + mimeType）。内核不解析、随出站
 * 投递透传，底层 wire 格式组装归 runtime 适配层——本包零依赖纪律不变。
 */
export interface TextPayload {
  kind: 'text'
  content: string
  images?: Array<{ data: string; mimeType: string }>
}

/** custom message payload（extension 通路支持）。 */
export interface CustomPayload {
  kind: 'custom'
  customType: string
  content: string
  display: boolean
  details?: unknown
}

/** 判别联合：envelope / payload 分离。 */
export type DeliveryPayload = TextPayload | CustomPayload

// ─── 消息 envelope ──────────────────────────────────────────

/**
 * envelope additive meta（notify-once：notifyId 穿 envelope）。
 *
 * 内核对 meta 零读取零加工——只随消息对象本身流转；per-message 终态回调（onSettled）
 * 收到的是该条原始消息，meta 因此原样到达回调。消费方（runtime 债权桥接）在 delivered
 * 回调读 `msg.meta.notifyId` 完成受理回执锚定。
 */
export interface DeliveryMeta {
  /** 通知债权幂等键（notify-once）：delivered 回执据此锚定受理事实。 */
  notifyId?: string
  [key: string]: unknown
}

/** 投递消息 envelope。 */
export interface DeliveryMessage {
  payload: DeliveryPayload
  /** 缺省回落 config.intent。 */
  intent?: DeliveryIntent
  /** additive meta：不参与内核策略，per-message 原样透传 onSettled（见 DeliveryMeta）。 */
  meta?: DeliveryMeta
}

// ─── 端口（注入运行时能力） ──────────────────────────────────

/**
 * 设计内等待原因：port 半区投递端的「注入门禁 hold」——这些拒绝不是失败（消息未注入
 * 底层通道），内核不计首败，条目留守等投递端下一边沿重新提交。两端唯一契约点：内核
 * 消费（onSendReceipt 的 deferred 分流）与 port 产单（`{ accepted: false, deferred }`）
 * 共用本词表。
 * - 'merge-commit-hold'：port 提交窗的注入门禁（窗口结束 kernel.flush 重提）。
 * - 'compaction-wait'：port compaction 提交侧等待的第二道防线（覆盖提交同步链与
 *   compaction 边沿交叠的残余窗口；compaction 终态边沿复位唤醒重提）。
 */
export type DeliveryDeferReason = 'merge-commit-hold' | 'compaction-wait'

/**
 * port.send 显式受理回执。受理 = 底层通道接受了消息（进入投递路径），不等于送达
 * 事实——送达判定由调用方按自身回执锚点确认。旧 port 实现返回 void 不受影响
 * （void = 受理未知，按成功处理）。
 *
 * 拒绝分支为判别联合（deferred 与 reason 互斥）：
 * - `{ accepted: false, deferred }` = 设计内等待（见 DeliveryDeferReason）——内核
 *   不计首败，条目留守（onSendDeferred）；
 * - `{ accepted: false, reason }` = 显式拒绝（消息未进入任何通道，走失败留队上报，
 *   reason 进 warn 日志）。
 */
export type SendReceipt =
  | { accepted: true }
  | { accepted: false; deferred: DeliveryDeferReason }
  | { accepted: false; reason?: string }

/** 内核与外部世界的唯一接口（端口注入）。 */
export interface DeliveryPort {
  /** 本通路支持的 payload kind（fail-fast）。 */
  supportedPayloads: readonly DeliveryPayload['kind'][]
  /** 主 agent 是否空闲（受理即出站下内核不读——port 契约与诊断面保留）。 */
  isIdle(): boolean
  /**
   * 投递消息（intent → pi 参数的翻译在适配器内部）。
   * 返回受理回执：显式 `{accepted:false}` = 受理失败；void / `{accepted:true}` =
   * 受理成功。旧实现返回 void 兼容。
   *
   * settle 契约：返回 promise 时实现必须 settle（resolve 或 reject）——悬挂的
   * promise 会让内核在途防重永久占位、通路停摆。信任边界内不设防（ADR-0122 范围
   * 纪律）：本机操作无响应 = 底层已挂，内核不建墙钟兜底，处置 = 用户显式失败 +
   * 重启应用。
   */
  send(msg: DeliveryMessage, intent: DeliveryIntent): Promise<SendReceipt | void> | SendReceipt | void
  /**
   * agent_settled 边沿订阅：边沿即留队条目的重投触发（事件驱动，无定时器）。
   * 缺省时留队条目归外部 flush/send 触发。返回退订函数。
   */
  subscribeSettled?(cb: () => void): () => void
}

// ─── 配置 ───────────────────────────────────────────────────

/**
 * 送达凭据锚（提交方申报制，缺省 'marker'）：
 * - 'marker'：出站文本尾附裸标记、送达以回执命中为准（用户消息主通路）。
 * - 'acceptance'：受理即送达——无回执锚点条目的「受理 = 送达」是唯一可判事实，
 *   port.send 受理成功即落 delivered（agent 跨会话 send 等受理口径通路）。
 * - 'details-id'：通知条目送达判定 = 对话记录中出现 details 携带本条目 id 的通知
 *   条目（deliveryId 由注入端附加）。判定逻辑不在内核——以可注入凭据检查函数
 *   （DeliveryProofCheck）承载，调用点 = handle.confirmDeliveredByProof。
 *
 * 收敛登记（message-domain-refactor）：三值词表保留——'marker' / 'details-id' 是
 * 两个主通路（用户文本 / custom 通知），'acceptance' 保留为「受理即终局」档
 * （runtime session-manager send 消费）。不再扩档。
 */
export type DeliveryReceiptAnchor = 'marker' | 'acceptance' | 'details-id'

/**
 * 失败保留策略（值收敛：单一语义「留队并上报」）。
 *
 * port.send 首败时条目一律留队（state 保持 pending、记录不删除）+ 显式上报
 * （onSettled('rejected') / sendChecked waiter reject），重投时机 = 下一 settled
 * 边沿 / 外部 flush / 新 send（事件驱动，内核零自动重试——ADR-0122）。
 *
 * 词表收敛为单值 'retain'（message-domain-refactor：'forget'/'failed' 的差异化
 * 处置随五态机与终局行族一并退役）。类型名与字段名保留（消费方 import 兼容）。
 */
export type DeliveryFailurePolicy = 'retain'

/**
 * 送达凭据检查函数（'details-id' 凭据的判定承载形态）：判定「对话记录中是否已
 * 存在 details 携带该 id 的通知条目」。由装配方注入实现（实现读对话记录——内核
 * 零 pi 零 fs 知识，只持有函数位与调用点）。
 */
export type DeliveryProofCheck = (id: string) => boolean

/**
 * DeliveryStore 的持久记录（persist 的写入单元 / loadAll 的读取单元）。
 * 消息域收敛后用户文本通路的持久权威 = outbox（runtime 侧 outbox.json），本端口
 * 主要承载通知域（delivery-port 的 entry log 半区）与子代理 chat 承诺域（磁盘
 * JSONL，disk-store.ts）——记录字段是重放重报所需的最小快照。
 */
export interface DeliveryStoreRecord {
  /** 幂等 id（= 条目 id）。 */
  id: string
  /** 投递路径（重报时按原路径重报）。 */
  lane: DeliveryLane
  /** 载荷（原样）。 */
  payload: DeliveryPayload
  /** 期望注入时机（persist 时按 msg.intent ?? config.intent 解析定型）。 */
  intent: DeliveryIntent
  /** 记录写入时间（epoch ms）。 */
  recordedAt: number
  /** 送达凭据申报（重报时保真重报）。 */
  receiptAnchor?: DeliveryReceiptAnchor
  /** additive meta（原样透传债权等消费方字段，重报时保真重报）。 */
  meta?: DeliveryMeta
}

/**
 * 持久化存储端口（最小面，message-domain-refactor 收敛）：
 * - persist：受理前调用（承诺先于投递尝试）。persist 抛错 = 承诺未落 → 内核拒收
 *   该条目（send 返回 persist-failed / sendChecked 同步 reject），不进入投递流程。
 * - ack：终局（delivered / cancelled）时调用。抛错 = 持久终局未写入 → 内核不登记
 *   内存终态（条目留守）并分型上抛 DeliveryAckPersistError（磁盘权威序：内存派生
 *   数据只在落盘成功后登记）。
 * - loadUndelivered / loadAll：启动 / 重放路径的便捷读取源（内核热路径零调用，
 *   消费方 = 通知域差集重放 / 子代理 chat 启动重放）。
 */
export interface DeliveryStore {
  /** 受理前写入记录（承诺先于投递尝试）。抛错 = 承诺未写入，内核拒收。 */
  persist(record: DeliveryStoreRecord): void
  /** 终局（delivered / cancelled）写持久终局。抛错 = 持久终局未写入 → 内核不登记内存终态。 */
  ack(id: string): void
  /** 未终局记录全量（启动 / 重放重报的读取源）。 */
  loadUndelivered(): readonly DeliveryStoreRecord[]
  /** 全量读取（重放数据源）。 */
  loadAll(): { records: readonly DeliveryStoreRecord[] }
}

/** 内核配置。 */
export interface DeliveryConfig {
  /** 默认意图：'interrupt-at-turn-boundary'。 */
  intent?: DeliveryIntent
  /**
   * 投递终态信号。per-message 契约：每条消息各获一次终态回调，msg 为该条原始消息
   * （additive meta 随原消息一并到达回调）。
   *
   * outcome 'delivered' = 送达口径（confirmDelivered 驱动；受理 ≠ 送达——显式例外：
   * sendChecked 的同步 settle 维持受理口径不变，promise 在受理成功时点 resolve）。
   * outcome 'rejected' = 失败终局通知（首败显式上报——条目留队不移除，回调是失败
   * 可见面非移除信号）。重试决策归消费方，内核不建自动重试。
   *
   * 异常契约：实现不应抛——回调异常由内核捕获并 warn 留痕，不影响条目与其余回调。
   */
  onSettled?: (msg: DeliveryMessage, outcome: 'delivered' | 'rejected') => void
  /** 持久化存储端口。缺省 undefined = 无耐久层（纯内存条目集）。 */
  store?: DeliveryStore
  /**
   * 送达凭据检查函数：'details-id' 凭据条目的送达判定承载（见 DeliveryProofCheck）。
   * 缺省 undefined = details-id 条目无法经 confirmDeliveredByProof 确认（留守）。
   */
  proofCheck?: DeliveryProofCheck
}

// ─── Handle ──────────────────────────────────────────────────

/** 投递句柄基础面（DeliveryHandleV2 的父接口，结构兼容保留）。 */
export interface DeliveryHandle {
  /** 受理即出站立即投。 */
  send(msg: DeliveryMessage): DeliverySendResult | void
  /** 入队 + 受理口径同步确认。reject = 受理失败 / 受理前持久化失败。 */
  sendChecked(msg: DeliveryMessage): Promise<void>
  /** 强制投递尝试（shutdown flush / 外部重触发 / settled 边沿内部复用）。 */
  flush(): void
  /** 队列深度（诊断/测试）。 */
  depth(): number
  /** 销毁（清空条目集 + 退订 settled + reject 挂起 waiter）。 */
  dispose(): void
}

// ─── 条目状态 ───────────────────────────────────────────────

/**
 * 投递路径。lane 在条目创建时由 runtime 内核适配层判定后记录，此后不变。三档为
 * 投递路径语义名（非底层通道 API 词汇）。
 */
export type DeliveryLane = 'direct' | 'steer' | 'queued'

/**
 * 条目状态两态（消息域收敛：outbox「有记录 = 未送达」的内存投影）。
 * - 'pending'：未送达（涵盖未投 / 已交底层通道待回执 / 首败留队——attempted 与
 *   lastError 字段区分，对齐 outbox 记录的 attempted / lastError 语义）。
 * - 'delivered'：已送达。仅作内存投影派生（projection 的 deliveredLog 环形，上限
 *   50 条），不写终局行、不建终局索引——已送达的持久权威 = pi 会话文件 user entry
 *   （文本尾 marker）。
 */
export type DeliveryEntryStatus = 'pending' | 'delivered'

/**
 * 活跃条目。id 即客户端幂等 id（协议层 messageId，出站裸标记身份源），是提交幂等
 * 判重的锚（在途一级判重；跨重启幂等归 outbox 记录）。
 */
export interface DeliveryEntry {
  /** 幂等 id（= 协议层 messageId）。 */
  id: string
  state: DeliveryEntryStatus
  /** 投递路径（创建时判定后记录，不变）。 */
  lane: DeliveryLane
  /** 投递意图（提交时定型 = msg.intent ?? config.intent，帧透传源）。 */
  intent: DeliveryIntent
  /** 载荷。 */
  payload: DeliveryPayload
  /** 入队时间（epoch ms）。 */
  createdAt: number
  /** 最近一次状态变更时间（epoch ms）。 */
  updatedAt: number
  /** 是否已交给底层通道（受理成功置真；outbox 记录 attempted 同语义的内存投影）。 */
  attempted?: boolean
  /** 最近一次明确失败的错误文本（首败留队上报的可见面；重投受理成功后清除）。 */
  lastError?: string
  /** 送达时间（epoch ms；delivered 投影时有值）。 */
  settledAt?: number
}

/**
 * 全量视图：pending 条目（完整字段）+ deliveredLog 的 delivered 条目。
 * 消费方：delivery-port 重绑交接（attempted pending 条目集）等。
 */
export interface DeliveryEntriesFull {
  active: readonly DeliveryEntry[]
}

/**
 * 派生视图（帧装配用）：pending 条目全量 + delivered 最近 50 条完整条目；稳态体积
 * 有界 ≤ 50 + pending 条目数。装配（帧 DTO 转换）归 runtime transport 侧，内核只
 * 产出本视图。
 */
export interface DeliveryEntriesProjection {
  entries: readonly DeliveryEntry[]
}

// ─── 提交选项 / 结果（delivery.ts 领地，此处集中声明供适配器 import）──────

/** send/sendChecked 提交选项。 */
export interface DeliverySubmitOptions {
  /**
   * 幂等 id（= 条目 id）。显式提供时参与在途判重：命中活跃条目即吞（重报去重）。
   * 缺省内部生成、不参与判重。
   */
  id?: string
  /** 投递路径：适配器判定后传入记录；缺省 'direct'。 */
  lane?: DeliveryLane
  /** 送达凭据锚申报（见 DeliveryReceiptAnchor；缺省 'marker'）。 */
  receiptAnchor?: DeliveryReceiptAnchor
  /**
   * 失败保留策略（值收敛单值 'retain'，见 DeliveryFailurePolicy；字段名保留兼容）。
   * 申报与否行为一致：首败留队 + 显式上报。缺省 'retain'。
   */
  onFailure?: DeliveryFailurePolicy
}

/** send() 受理结果。调用方忽略返回值不受影响（句柄面 send 声明含 void，结构兼容）。三分口径：
 * - accepted：已入队并进入投递流程（id = 条目 id）
 * - swallowed：幂等吞（在途 id 命中）——设计内去重，非失败
 * - rejected：拒收未入队（disposed / unsupported-payload / persist-failed）——仅 warn
 *   单表面 + 本返回值，无终态无 onSettled
 */
export type DeliverySendResult =
  | { kind: 'accepted'; id: string }
  | { kind: 'swallowed'; reason: 'already-seen' }
  | { kind: 'rejected'; reason: 'disposed' | 'unsupported-payload' | 'persist-failed' }

/** cancel(id) 结果：cancelled 携带移除前条目快照（含 payload 全文供草稿恢复；
 * state 恒 'pending'——撤销即出系统，内核无 cancelled 终态）。 */
export type DeliveryCancelResult =
  | { kind: 'cancelled'; entry: DeliveryEntry }
  | { kind: 'not-found' }

/** v2 句柄：DeliveryHandle 的超集（既有消费者零改动）。 */
export interface DeliveryHandleV2 extends DeliveryHandle {
  send(msg: DeliveryMessage, opts?: DeliverySubmitOptions): DeliverySendResult | void
  sendChecked(msg: DeliveryMessage, opts?: DeliverySubmitOptions): Promise<void>
  /** 全量视图（快照，防御性拷贝）。 */
  entriesFull(): DeliveryEntriesFull
  /** 派生视图（pending 全量 + delivered 最近 50 条）。 */
  projection(): DeliveryEntriesProjection
  /** 变更订阅：任何条目创建/迁移/终态触发。返回退订函数。回调实现不应抛。 */
  onChange(cb: () => void): () => void
  /**
   * 送达回执驱动转 delivered。幂等：未知/已终态 no-op。@returns 是否发生了状态转移。
   */
  confirmDelivered(id: string): boolean
  /**
   * 凭据检查驱动的送达确认：仅对申报 'details-id' 的条目生效——调 config.proofCheck(id)，
   * true → confirmDelivered，false → 留守。非 details-id 条目、未注入 proofCheck、
   * proofCheck 抛错（降级 warn 视为未送达）时一律返回 false 不转移。
   * 幂等：未知/已终态 no-op。
   */
  confirmDeliveredByProof(id: string): boolean
  /**
   * 撤销：pending 条目本地移除 + store.ack 持久终局（写失败则条目留守并上抛
   * DeliveryAckPersistError，调用方可重试）。挂起的 sendChecked waiter reject
   * （DeliveryReclaimError）。幂等：未知 id 返回 not-found。
   */
  cancel(id: string): DeliveryCancelResult
  /**
   * 原位替换条目内容：语义 = 替换指定条目的 payload 且条目 id 与排队位置均不变。
   * 只接受未交通道（attempted 非真且非在途出站）的 pending 条目——已交通道的替换
   * 会与在途文本双投，调用方（撤回-重投编排）按自身流程处置。msg.payload 同步替换
   * 引用（onSettled per-message 契约的消费方拿到替换后内容）。持久面（outbox 记录
   * /store 记录）由调用方承载，本原语只做内存替换。
   */
  edit(id: string, payload: DeliveryPayload): boolean
}
