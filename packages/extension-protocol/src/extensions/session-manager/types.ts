/**
 * session-manager extension 的类型定义。
 *
 * 11 个 action 的请求 params 和结果类型，供 handler 和 extension 共用。
 * marker 检测后按 action 分发到对应 handler 分支。
 */
import type { SESSION_MANAGER_ACTIONS } from './marker.js'
import type { ChannelErrorResult } from '../../core/select-rpc.js'

/** session-manager 支持的 11 个 action（从 SESSION_MANAGER_ACTIONS 集合派生，值与类型同源） */
export type SessionManagerAction = (typeof SESSION_MANAGER_ACTIONS)[number]

/** 各 action 的请求参数映射 */
export interface SessionManagerParams {
  create: SessionManagerCreateParams
  send: SessionManagerSendParams
  history: SessionManagerHistoryParams
  status: SessionManagerStatusParams
  list: SessionManagerListParams
  abort: SessionManagerAbortParams
  delete: SessionManagerDeleteParams
  archive: SessionManagerArchiveParams
  watch: SessionManagerWatchParams
  manage: SessionManagerManageParams
  setModel: SessionManagerSetModelParams
}

/** create action 参数 */
export interface SessionManagerCreateParams {
  /** session 工作目录 */
  cwd?: string
  /** session 标签 */
  label?: string
  /** 初始 prompt（可选；提供时 create 后立即注入——设计文档 §5.2 原子性决策） */
  prompt?: string
  /**
   * 创建时生效模型（`provider/modelId` 复合串，optional）。提供时 runtime 经
   * SessionCreateOptions.modelOverride 透传至 pi spawn `--model`（优先级高于 preset 与
   * 全局默认）；缺省 = 全局默认模型档。
   *
   * 存在性校验**不在本协议层**：权威清单 = 子进程实际解析的模型目录（与发起方 pi 进程
   * 同 agentDir 派生），在 extension 侧对 ctx.modelRegistry 全等校验后才会进本载荷
   * （见 pi-session src/manager/model-param.ts）。本层只做类型范围检查（optional
   * string）——畸形值仍走 error envelope，不静默流入 sessionService。
   *
   * additive 演进：旧 runtime 不读本字段 = 按默认模型创建，回包 modelId 恒为生效真值，
   * 调用方可从结果自行判定是否生效。
   */
  model?: string
  /**
   * 创建时生效思考档位（optional，`off|minimal|low|medium|high|xhigh|max`）。
   *
   * 解析在 extension 侧完成（四象限规则）：
   *   - model + thinking → 按指定；档位在该模型不可用 → 该模型最高可用档
   *   - 仅 thinking     → 报错（推断不出属于哪个模型）
   *   - 仅 model        → 该模型最高可用档
   *   - 都不给          → 继承发起会话的 model + thinking
   * 所以载荷里出现 thinkingLevel 时它已是解析终值；runtime 只透传
   *（SessionCreateOptions.thinkingOverride → spawn `--thinking`）。
   */
  thinkingLevel?: string
  /**
   * 完成通知债权的幂等键（optional，notify-once D2/D6）：extension 侧
   * `crypto.randomUUID()` 前缀 `sm-` 生成。缺省/畸形 → runtime 不 arm、
   * `willNotify:false`、零完成通知——兼容判据从版本二分改为字段有无。
   * 形态判定不在 params 检查（畸形不构成 params 错误、动作照常执行），
   * 由 runtime 受理点消费 `isSessionManagerNotifyId` 作 arm 判据。
   */
  notifyId?: string
}

/** setModel action 参数（2026-12 set_session_model 工具面） */
export interface SessionManagerSetModelParams {
  /** 目标会话（extension 缺省填发起会话 id；runtime 不信任 null → 必须 string） */
  sessionId: string
  /** 目标模型 provider（已过 extension 侧目录全等校验） */
  provider: string
  /** 目标模型 id（与 provider 同一目录条目） */
  modelId: string
  /**
   * 解析终值思考档位（extension 侧四象限解析产物）：显式不可用 → 该模型最高可用档；
   * 缺省 → 该模型最高可用档。runtime 在 switchModel 成功后显式落该档位
   *（pi 的 set_model 会把档位重置成 per-model/全局默认，不能依赖联动值）。
   */
  thinkingLevel: string
}

/** send action 参数 */
export interface SessionManagerSendParams {
  sessionId: string
  prompt: string
  /** 完成通知债权的幂等键（optional，语义同 create：缺省/畸形 → 不 arm + willNotify:false） */
  notifyId?: string
}

/** history action 参数 */
export interface SessionManagerHistoryParams {
  sessionId: string
  /** 截断尾部 turn 数（0 = 不截断） */
  tailTurns?: number
}

/** status action 参数 */
export interface SessionManagerStatusParams {
  sessionId: string
}

/**
 * list action 参数（分页 + 检索 + 归档可见性）。
 *
 * 全量可见性裁决：任意 session 都可列出任意会话（不再按发起方父 id 过滤——权限门已
 * 从「归属」改为「存在」，见 handler 的 sessionExists）。默认口径 = 未归档会话按
 * 最近活跃倒序分页；归档条目不在 sessions 扫描面内，需显式 includeArchived 才合并
 * （由 ArchiveService.listArchiveEntries 提供，归档域唯一入口）。
 */
export interface SessionManagerListParams {
  /** 检索子串（大小写不敏感）：匹配 label / sessionId / cwd 三者任一 */
  search?: string
  /** 是否合并归档条目（默认 false——归档会话体积大、列表用途低，需显式打开） */
  includeArchived?: boolean
  /** 单页条数（默认 20，上限 100；越界值被收窄而非报错——分页参数是导航便利非安全边界） */
  limit?: number
  /** 页偏移（默认 0，负数按 0 处理） */
  offset?: number
}

/** abort action 参数 */
export interface SessionManagerAbortParams {
  sessionId: string
}

/**
 * delete action 参数（session-manager-archive-delete U2）：彻底删除目标会话
 * （进程 + 历史 + 衍生数据整树废纸篓，不可恢复）。人身约束（USER-INITIATED ONLY）
 * 承载在 extension 工具文案层，协议层只定契约。目标校验 = 存在性校验（内存在册 ‖
 * 磁盘扫描在册即放行，任意会话可操作；不在册统一 'target session not found'），
 * 在 runtime handler 侧执行。
 */
export interface SessionManagerDeleteParams {
  sessionId: string
}

/**
 * archive action 参数（session-manager-archive-delete U2）：归档目标会话——
 * 退场进归档区、文件压缩搬移、可由用户恢复。生成中会话拒绝（错误码
 * archive_generating 经 ChannelErrorResult.code 透传）。
 */
export interface SessionManagerArchiveParams {
  sessionId: string
}

/**
 * watch action 参数（notify-once D2/D6）：通知债权的纯应答通道，**单键寻址**——
 * runtime 按 `(调用方 parentSid, notifyId)` 反查 claim，parentSid 取自调用方连接身份、
 * **协议范围不定义不携带**（可推导字段免传，多余字段被检查拒绝）。不传 timeout、
 * fire-and-forget 长挂 select；每 claim 单 watch 槽（新覆盖旧，runtime 只 respond 最新）。
 */
export interface SessionManagerWatchParams {
  /** 目标 claim/lifetime 的幂等键（`sm-` 前缀 UUID，形态自检见 isSessionManagerNotifyId） */
  notifyId: string
}

/**
 * manage action 参数（unified-delivery-semantics v13.1 E 档：message_manage 工具面
 * 的转发载荷，design §6 / api §2）。嵌套 {action, params} 契约 SSOT 在本模块
 * （watch action 先例）；工具注册落点 = subagent-workflow 扩展（d5 §2.1 波 6 终裁）。
 *
 * 语义门在 runtime MessageManageService（定位顺序 entryId → deliveryId → content、
 * edit 无 id 键拒收、landed edit 要求 user 条目）——协议层只做类型范围检查。
 */
export interface SessionManagerManageParams {
  /** 目标会话 id（managed session；子代理目标由 runtime 判层收窄语义回 no-target，registered） */
  target: string
  /** 操作：revoke（撤回）| edit（改口） */
  action: 'revoke' | 'edit'
  /** 定位键：会话记录条目 id（landed 直查） */
  entryId?: string
  /** 定位键：投递承诺 id（精确匹配） */
  deliveryId?: string
  /** revoke：pending 模糊定位键；edit：替换后的新正文 */
  content?: string
}

// ── params 运行时检查（信任边界：params 来自 extension_ui_request，LLM 可控 JSON）──
// handler 侧 dispatch 前校验；非法 params 不再经 `as unknown as` 断言静默流入
// sessionService（曾以 undefined 流入 create 的 cwd/label/prompt）。

function isRecord(v: unknown): v is Record<string, unknown> {
  // 排数组严版（canonical = ext-guards isRecord）——六个 action 的 params schema 契约均为
  // JSON object（extension 侧 Type.Object），数组属畸形输入走检查拒绝闭环
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isOptionalString(v: unknown): boolean {
  return v === undefined || typeof v === 'string'
}

/** 非空串（[F2/E1] edit 的 content：undefined 与 '' 均拒——空正文会静默抹掉目标消息）。 */
function isNonEmptyString(v: unknown): boolean {
  return typeof v === 'string' && v.length > 0
}

/** 可选数值字段（watch respond 检查用）：undefined 放行，present 须为 number */
function isOptionalNumber(v: unknown): boolean {
  return v === undefined || typeof v === 'number'
}

/** 可选数值或显式 null 字段（exitCode：进程未退出时 runtime 供 null） */
function isOptionalNumberOrNull(v: unknown): boolean {
  return v === undefined || v === null || typeof v === 'number'
}

/**
 * notifyId 形态入站自检（notify-once D2/D6，廉价防御级校验）——协议范围单一权威：
 * extension 侧 `crypto.randomUUID()` 前缀 `sm-` 生成、runtime 生成的 `lifetimeNotifyId`
 * 同形态**同本函数**（防 kind=lifetime 的 watch 被自检拒掉）。形状 = `sm-` + RFC4122
 * 十六进制 UUID（8-4-4-4-12，大小写不敏感），总长构造性固定 39 字符——超长/截断/
 * 错前缀/非 UUID 体一律拒绝，无独立长度上限条款。
 *
 * 消费点：① watch params 检查（拒绝即 error envelope）；② send/create 受理点 arm 判据
 * （缺省/畸形 → 不 arm + willNotify:false，动作本身照常执行——params 检查刻意不查形态）。
 */
const NOTIFY_ID_PATTERN = /^sm-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

export function isSessionManagerNotifyId(v: unknown): v is string {
  return typeof v === 'string' && NOTIFY_ID_PATTERN.test(v)
}

/** optional notifyId 的类型范围校验（缺省放行；present 须为 string——非 string 属形状
 *  违规拒绝走 error envelope，字符串形态不符留给 arm 判据降级为 willNotify:false） */
function isOptionalNotifyId(v: unknown): boolean {
  return v === undefined || typeof v === 'string'
}

function isSessionIdParams(v: unknown): boolean {
  return isRecord(v) && typeof v.sessionId === 'string'
}

/** create：字段可选 string + optional notifyId（类型范围，sm- 形态判定归 arm 判据） */
export function isSessionManagerCreateParams(v: unknown): v is SessionManagerCreateParams {
  return (
    isRecord(v) &&
    isOptionalString(v.cwd) &&
    isOptionalString(v.label) &&
    isOptionalString(v.prompt) &&
    isOptionalString(v.model) &&
    isOptionalString(v.thinkingLevel) &&
    isOptionalNotifyId(v.notifyId)
  )
}

/** setModel：sessionId/provider/modelId/thinkingLevel 四字段必填 string（类型范围） */
export function isSessionManagerSetModelParams(v: unknown): v is SessionManagerSetModelParams {
  return (
    isRecord(v) &&
    typeof v.sessionId === 'string' &&
    typeof v.provider === 'string' &&
    typeof v.modelId === 'string' &&
    typeof v.thinkingLevel === 'string'
  )
}

/** send：sessionId + prompt 必填，notifyId optional（类型范围校验同 create） */
export function isSessionManagerSendParams(v: unknown): v is SessionManagerSendParams {
  return (
    isRecord(v) &&
    typeof v.sessionId === 'string' &&
    typeof v.prompt === 'string' &&
    isOptionalNotifyId(v.notifyId)
  )
}

/** history：sessionId 必填、tailTurns 可选 number */
export function isSessionManagerHistoryParams(v: unknown): v is SessionManagerHistoryParams {
  return (
    isRecord(v) &&
    typeof v.sessionId === 'string' &&
    (v.tailTurns === undefined || typeof v.tailTurns === 'number')
  )
}

/** status / abort / delete / archive：sessionId 必填 */
export function isSessionManagerStatusParams(v: unknown): v is SessionManagerStatusParams {
  return isSessionIdParams(v)
}

export function isSessionManagerAbortParams(v: unknown): v is SessionManagerAbortParams {
  return isSessionIdParams(v)
}

export function isSessionManagerDeleteParams(v: unknown): v is SessionManagerDeleteParams {
  return isSessionIdParams(v)
}

export function isSessionManagerArchiveParams(v: unknown): v is SessionManagerArchiveParams {
  return isSessionIdParams(v)
}

/**
 * list：四可选字段（search/includeArchived/limit/offset）的类型范围检查——**非封闭键集**，
 * 额外键放行不拒绝（handler 不读即忽略；封闭单键仅 watch）。过滤语义不在协议层固化：
 * 列表全量列会话，导航维度由 params 声明（分页越界收窄归 handler，畸形类型仍走 error envelope）。
 */
export function isSessionManagerListParams(v: unknown): v is SessionManagerListParams {
  return (
    isRecord(v) &&
    isOptionalString(v.search) &&
    (v.includeArchived === undefined || typeof v.includeArchived === 'boolean') &&
    (v.limit === undefined || typeof v.limit === 'number') &&
    (v.offset === undefined || typeof v.offset === 'number')
  )
}

/**
 * watch：**封闭单键** `{notifyId}` 检查（notify-once D2 形态入站自检）——
 * 空载荷 / 缺字段 / 夹带任何额外字段（如 parentSid：归属由 runtime 取连接身份，
 * 协议范围不定义）/ notifyId 非 string / 形态不符（缺 `sm-` 前缀、非 UUID 体、超长）
 * → false → handler dispatch 抛错走 respond({error}) 错误闭环（error envelope）。
 * 形态函数与 lifetimeNotifyId 同一实现（防自检拒掉 runtime 生成的 lifetime watch）。
 */
export function isSessionManagerWatchParams(v: unknown): v is SessionManagerWatchParams {
  if (!isRecord(v)) return false
  const keys = Object.keys(v)
  return keys.length === 1 && keys[0] === 'notifyId' && isSessionManagerNotifyId(v.notifyId)
}

/**
 * manage：target + action 必填（action 收窄到 revoke/edit 词表），三定位键可选
 * string。[F2/E1] edit 分支 content 必填非空串（revoke 仍可选——模糊定位键）：空正文
 * 编辑会静默抹掉目标消息（pending 覆盖空承诺 / landed 回退后重发空稿），协议层
 * fail-closed 先于语义门（runtime MessageManageService 入口同门，双层防御）。
 * 非封闭键集（额外键放行不拒绝，与 list 同式——handler 只读声明字段）。
 * 其余语义门槛（edit 的 id 键要求 / 定位顺序）归 runtime MessageManageService。
 */
export function isSessionManagerManageParams(v: unknown): v is SessionManagerManageParams {
  return (
    isRecord(v) &&
    typeof v.target === 'string' &&
    (v.action === 'revoke' || v.action === 'edit') &&
    isOptionalString(v.entryId) &&
    isOptionalString(v.deliveryId) &&
    (v.action === 'edit' ? isNonEmptyString(v.content) : isOptionalString(v.content))
  )
}

/** create 结果 */
export interface SessionManagerCreateResult {
  sessionId: string
  status: 'created'
  modelId?: string
  /** 创建时生效思考档位（get_state 读回值；无档位上下文时缺席） */
  thinkingLevel?: string
  /**
   * 完成通知债权是否已 arm（notify-once D6，LLM 契约范围显式化）：create 无 prompt /
   * notifyId 缺省或畸形 → false（零完成通知）；true 时首次完成恰回一条通知。
   * 注意与 lifetimeNotifyId 正交——后者恒存在（死亡通知与债权无关）。
   */
  willNotify: boolean
  /**
   * runtime 在 handleCreate 自动 arm 的 lifetime（死亡）通知幂等键（notify-once D2/D5）：
   * create 成恒返回、`sm-` 同形态同校验；与 params.notifyId（claim 键）双键独立，
   * 杜绝撞幂等键。extension 据此注册 pending（register id = 本键）并开终身 watch。
   */
  lifetimeNotifyId: string
}

/**
 * setModel 结果（2026-12 set_session_model 工具面）：**恒为读回生效值**。
 *
 * `model` = switchModel 后 get_state 读回的 'provider/id'复合串（pi 可能把请求模型
 * 静默换成同族条目，故不回显请求值）；`thinkingLevel` = setThinkingLevel 后 get_state
 * 读回的钳制后档位。
 */
export interface SessionManagerSetModelResult {
  sessionId: string
  /** 生效模型（'provider/modelId'复合串） */
  model: string
  /** 生效思考档位（pi 侧钳制后的真值） */
  thinkingLevel: string
}

/**
 * send 结果（bridge 面契约，sd-u5 起）：消息已入队/已投递——目标 busy 时在下一 turn
 * 边界注入。失败形状走 SessionManagerErrorResult（error + hint），不再出现旧的
 * {blocked, rejected}。
 *
 * 双面契约（MF-11 marker 兼容裁决）：本类型 = bridge 面（invokeAction/MethodRouter）
 * 返回形状；marker 面（SessionManagerHandler.handle 的 select 通道 respond）恢复旧形
 * {queued: true, willNotify}——外部旧版 session-manager 扩展按旧契约读 queued，
 * breaking 不外溢（runtime 在 marker respond 前折叠，两通道各自稳定）。
 */
export interface SessionManagerSendResult {
  /**
   * 领域消息 id（= delivery registry 受理条目 id / details.deliveryId，wire 字段沿用
   * 领域身份；send-to-session receipt / delivery records / 幂等查重同源此 id）。
   */
  messageId: string
  /** 受理口径（D9⑤）：同步返回受理回执，不等送达；busy 入队在下一 turn 边界注入。 */
  accepted: true
  /** 完成通知债权是否已 arm（notify-once D6）：notifyId 缺省/畸形 → false（零完成通知） */
  willNotify: boolean
}

/** history 结果 */
export interface SessionManagerHistoryResult {
  messages: unknown[]
  truncated: boolean
}

/** status 结果 */
export interface SessionManagerStatusResult {
  status: string
  modelId?: string
  /**
   * 「未送达结果」事实计数（notify-once D6/D7，非警示布尔）：该目标会话名下、
   * **发起方自己**（路由上下文 parentSid）的孤儿化计数（父级维度——多父共管同一
   * 目标时按发起方分桶，不跨父串数）。不在册目标（not_found）恒 0。
   * 天然无清除语义问题、无 cry-wolf；持久化二期补投时递减自洽。
   */
  undeliveredResults: number
}

/** list 结果（分页形状） */
export interface SessionManagerListResult {
  /** 本页条目（按 lastActiveAt 倒序；归档条目混排，按 archivedAt 折算成 lastActiveAt） */
  sessions: SessionManagerSessionSummary[]
  /** 过滤后（含 search / includeArchived）的总条数——hasMore 的判据来源 */
  total: number
  /** 是否还有下一页（offset + sessions.length < total） */
  hasMore: boolean
  /** 「未送达结果」事实计数（语义同 status：发起方名下全量，与分页/检索参数无关） */
  undeliveredResults: number
}

/** list 返回的 session 摘要（精简版） */
export interface SessionManagerSessionSummary {
  id: string
  label: string
  cwd: string
  status: string
  /**
   * 最近活跃时刻（epoch ms）：活跃会话 = 内存态值，扫描态 = 文件 mtime，归档条目 =
   * archivedAt 折算。列表默认按此字段倒序——调用方据它判断「哪条是刚聊过的」。
   */
  lastActiveAt?: number
  /** 是否来自归档区（true 时 status 恒 'archived'、cwd 为归档前原 cwd；恢复归用户） */
  archived?: boolean
  spawnSource?: 'user' | 'agent'
  parentAgentSessionId?: string
}

/** abort 结果 */
export interface SessionManagerAbortResult {
  success: boolean
}

/**
 * delete 结果（session-manager-archive-delete U2）：字段名以设计 §3.1 交互样例为权威
 * ——成功回包 `{sessionId, deleted:true}`。侧栏消失 + 整树废纸篓由 runtime delete 链
 * 内建，协议回包只做完成陈述。
 */
export interface SessionManagerDeleteResult {
  deleted: true
  sessionId: string
}

/**
 * archive 结果（session-manager-archive-delete U2）：字段名以设计 §3.1 交互样例为权威
 * ——成功回包 `{sessionId, archived:true}`。归档成功后该会话全部通知债权由 runtime
 * handler 三步收尾统一应答 'exited'（协议范围外，契约属 handler 编排）。
 */
export interface SessionManagerArchiveResult {
  archived: true
  sessionId: string
}

// ── watch respond 契约（notify-once D2/D3/D6） ──

/**
 * watch 应答 reason 词表（封闭 7 值）——与 pending-entries `mapReasonToStatus` 的
 * 4 个新 case 同词形（stopped→aborted、exited/deleted/orphaned→cancelled），
 * **不扩共享词表**：精确状态由通知正文与 `get_session_status` 承载。
 */
export type SessionManagerWatchReason =
  /** settle 兑现 / catch-up 快照（outcome 映射 completed/failed/stopped） */
  | 'completed'
  | 'failed'
  | 'stopped'
  /** 终局死亡（delete/forceQuit/不可恢复 crash；respawn 链静默不发声） */
  | 'exited'
  | 'deleted'
  /** 静默折叠（主 abort / fail-closed 查无 claim / 旧 runtime 兼容象限） */
  | 'cancelled'
  /** orphan 吸收态（父 pi 死亡批量转移 / TTL 清扫 / respond 失败） */
  | 'orphaned'

const WATCH_REASON_SET: ReadonlySet<string> = new Set<SessionManagerWatchReason>([
  'completed',
  'failed',
  'stopped',
  'exited',
  'deleted',
  'cancelled',
  'orphaned',
])

/**
 * watch respond payload（notify-once D6，全 additive）——extension 侧 watch 响应的
 * 唯一权威形状。旧 runtime 象限 respond `null`（不识 watch action），由 extension
 * 折叠 cancelled——null 不在本类型内，消费方须同时处理。
 */
export interface SessionManagerWatchRespondPayload {
  /** 分拣键 (sessionId, reason) 的 reason 路径（D3 两层模型：cancelled/orphaned → 仅
   *  unregister；exited/deleted → 死亡新闻槽；completed/failed/stopped → 结果新闻） */
  reason: SessionManagerWatchReason
  /**
   * claim 所属子会话 id 回带——D3 槽键 (sessionId, deathSeq) / 分拣键 (sessionId,
   * reason) / D9 文案 `<sid>` 的唯一数据源（收敛路径闭包仅有父 sid，缺此字段则同父
   * 多子 deathSeq 跨 child 碰撞）。claim 命中路径（settle/death/orphaned/二次校验）
   * 恒带；fail-closed（查无 claim）无 claim 可回带 → 缺席——该路径 reason 恒
   * 'cancelled'，extension 静默收尾不消费 sessionId。
   */
  sessionId?: string
  /** death 批身份（per session 递增；同一死亡事件循环 respond 时 runtime 直供） */
  deathSeq?: number
  /** settle 批身份（per session 递增；批身份 = settleSeq/deathSeq——同批身份才合一条子代理） */
  settleSeq?: number
  /** 本批兑现总笔数（同批每条应答携带同值）；death 侧 = 同 deathSeq 的 claim 数（D3 合批口径，runtime 直供，死亡/结果新闻正文消费 fulfills N） */
  fulfillsN?: number
  /** death 应答携带：exit 路径诊断数据通路复刻（400 字截尾沿用现值），extension 文案构造消费 */
  exitCode?: number | null
  stderrTail?: string
  /**
   * 会话文件绝对路径（additive optional，notify-once D9）：通知正文 `Full transcript:`
   * 指针行的唯一数据源（`~/.taiji/agent/sessions/.../<sid>.jsonl` 形态）。死亡/settle
   * 应答携带（正文构造消费）；fail-closed 等无 claim 应答不携（该路径静默无文案）。
   */
  sessionFilePath?: string
}

/**
 * watch respond payload 运行时检查（extension 读侧不信任外部格式——AGENTS 关键规则 5）：
 * null（旧 runtime 象限）/ 非子代理 / reason 缺失、非 string 或词表外 / 可选 meta
 * 类型不符 → false（可选字段缺席一律放行——含 sessionFilePath）。消费方对 false 与
 * null 同路折叠静默 unregister（fail-safe：未知 reason 不得落 default 误标）。
 */
export function isSessionManagerWatchRespondPayload(
  v: unknown,
): v is SessionManagerWatchRespondPayload {
  if (!isRecord(v)) return false
  if (typeof v.reason !== 'string' || !WATCH_REASON_SET.has(v.reason)) return false
  if (!isOptionalString(v.sessionId)) return false
  if (!isOptionalNumber(v.deathSeq)) return false
  if (!isOptionalNumber(v.settleSeq)) return false
  if (!isOptionalNumber(v.fulfillsN)) return false
  if (!isOptionalNumberOrNull(v.exitCode)) return false
  if (!isOptionalString(v.stderrTail)) return false
  if (!isOptionalString(v.sessionFilePath)) return false
  return true
}

/** 错误响应形状（send 同步失败时 = { error, hint }；create 已成功时另附 sessionId）。
 * D8 单源化：交集扩展 alias——error/hint 单源于 core 的 ChannelErrorResult，sessionId
 * 为本协议独有扩展（runtime session-manager-handler 活构造：create 已成功但后续步骤
 * 失败时附 sessionId + hint 恢复路径）。导出名与文件位置不变，public API 零破坏。 */
export type SessionManagerErrorResult = ChannelErrorResult & { sessionId?: string }
