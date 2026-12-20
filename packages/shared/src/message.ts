import type { Segment } from './segments'
// workflow-result 通知的 reason 判据词表镜像（类型级引用：workflow.ts 只导出类型、无运行时值，
// 镜像表 WORKFLOW_DONE_REASON_OUTCOME 以 Record 穷尽性把增删值收敛到编译期）
import type { WorkflowDoneReason } from './workflow'
// notify 通道 customType 词表单源（extension-protocol）：生产侧（壳 sendMessage /
// subagent-core notifier）与全部消费方 import 同一常量，双侧等值构造性成立
// 轻量子出口：schema 直持型符号（assertDetails/CompatContractViolation 单契约常量）不经
// CONTRACTS 全索引（94 模块）——test-growth CPU 棘轮 shared 侧装载链切断点，
// 禁止在此文件重新引 CONTRACTS（需要全索引的查表逻辑归 extension-protocol 侧 assert.ts）
import { assertDetails, CompatContractViolation, MANAGED_SESSION_NOTIFY_CONTRACT, SESSION_MANAGER_CROSS_SEND_CONTRACT, QuotaWatchFinishedContract, SubagentBgNotifyRecordSchema, SUBAGENT_GROUP_NOTIFY_CONTRACT, WORKFLOW_RESULT_CONTRACT } from '@zhushanwen/extension-protocol/contracts'
import { SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE, SUBAGENT_DIRECTIVE_CUSTOM_TYPE, systemNoticeOf } from '@zhushanwen/extension-protocol'

export type MessageRole = 'user' | 'assistant' | 'system'

/**
 * 完成通知类 customType（派生自 extension-protocol 契约登记表的轻量单源，本符号纯转发）。
 *
 * 判据 = 登记表里 `isCompleteNotify === true` 的契约（subagent-bg-notify / workflow-result /
 * managed-session-notify 三模块轻量清单，contracts/complete-notify.ts）：这些 custom_message
 * 由扩展经 delivery-port 送达并唤醒 agent 在后续 turn 处理结果——对用户是「已处理」的聚合
 * 行（core 按 details 折叠成一条边界行），原始 custom_message 行本身必须隐藏，否则同一事实
 * 两行可见。判定与登记表同步，新增结果类通知只登记不改本集合。
 *
 * 两条消费通路共用此判别（避免字面量漂移）：
 * - core apply-entry custom_message case：覆写 display:false（实时 customStart 喂 entry 与
 *   重开 replay 同一个 reducer 覆写点，2026-08-19 custom 双管线收敛）；
 * - runtime mapSessionEntries / entry-tree-builder：对称覆写 display:false（历史链路，方案 Z）。
 *
 * 防漂移：轻量清单与 CONTRACTS 全索引派生的全等由 extension-protocol assert.test.ts
 * parity 用例双向锁定（新契约登记 isCompleteNotify 未进清单即红）。
 */
export { COMPLETE_NOTIFY_CUSTOM_TYPES } from '@zhushanwen/extension-protocol/contracts'

/**
 * 派生链路（可见性判别的必需输入，不是可选装饰参数）：同一条 custom_message entry 有两条
 * 互斥的派生链路，覆写判定必须知道自己正为哪一条代言——
 * - `live`：core reducer 的实时入流（message.customStart / message_end 回声构造的 entry）；
 * - `reload`：runtime mapSessionEntries 的历史映射（session JSONL / get_entries 回放）。
 *
 * 目前只有 subagent-directive 分支对链路敏感（两条链路的可见载体不同，见该分支注释）；
 * 其余分支两链路同值。参数仍强制显式传递：新增链路相关规则时不会漏改调用点，漏改即
 * 编译期红（共两处生产调用点，无隐式缺省）。
 */
export type NoticeDisplayChannel = 'live' | 'reload'

/**
 * 对话流可见性判别（登记表唯一判据）：consumer（core reducer / runtime mapper）在
 * custom_message 派生段调本函数，不各自维护 customType 集合。
 *
 * 语义：登记表的 `display` 是**作者意图**（该通道是否把握手权交给用户视野）；持久化 entry
 * 里的 display 是 pi TUI 语义的历史值，可能与之不符。真实可见性 = 登记值（未登记 →
 * 退回 entry 原值，兼容第三方扩展）。`undefined` 表示「按 entry 原值」。
 *
 * 完成通知类（audience='result'）额外恒判 false 的原因：它们的用户可见形态由 core 折叠
 * 聚合行承担，原始行必须退场（与 COMPLETE_NOTIFY_CUSTOM_TYPES 同一事实的两个视角）。
 * `details` 只被 subagent-directive 分支消费（定向气泡要求载荷可解析才可见）。两条规则按
 * customType 先后短路，不会叠加。`details` 与 `channel` 都是必填（无隐式缺省）：漏传即编译期红。
 *
 * `channel` 区分派生链路：subagent-directive 的可见气泡在 live 与 reload 由不同载体承担
 * （见分支注释），覆写只发生在 reload；其余分支与链路无关，两链路同值。
 */
export function resolveNoticeDisplay(
  customType: string,
  persisted: boolean | undefined,
  details: unknown,
  channel: NoticeDisplayChannel,
): boolean | undefined {
  // 登记键是 (customType, source) 二元组：smart-context 一个 customType 承载用户行 / agent
  // 注入 / 结果回执 / 落盘信号四类，必须按 details.source 定位，否则查不到 → 退回持久化值
  // （真实缺口：agent 行若被持久化成 display:true 就会漏进对话流，登记表的 display:false
  // 形同虚设）。source 取不出（畸形 details）时按「无 source」查，未命中仍回退持久化值。
  const source = typeof details === 'object' && details !== null && !Array.isArray(details)
    ? (details as Record<string, unknown>).source
    : undefined
  const entry = systemNoticeOf(customType, typeof source === 'string' ? source : undefined)
  if (!entry) return persisted
  // 结果语义：用户可见形态由 core 折叠聚合行承担，原始行恒隐藏
  if (entry.audience === 'result') return false
  // 定向消息（表内 dualReader 例外）：写侧落 display:false（pi TUI 语义），taiji 要求
  // 「重开后仍在」。可见性覆写**只发生在 reload**——两条链路的可见载体不同：
  // - live：可见气泡由 renderer 消费 subagent.directive 广播后 overlay 插入（store.
  //   appendSubagentDirective）。entry 派生消息若在此放行，同一事实就有了第二条可见通路
  //   （U2c 契约：generic 通路不可见），live 同时产出两个 systemNotice 而 reload 只有一个
  //   ——live ≠ reload。故原样返回持久化值（写侧恒 false → 分组管线透明跳过，不产出渲染项）。
  // - reload：无广播可消费，entry 派生消息是唯一载体 → 按登记表覆写为可见，且要求 details
  //   可解析（畸形载荷降级隐藏，与 live 侧解析失败不广播对称）。
  // 该判定需要 details，故本函数是 details 敏感的单一判别点。
  if (customType === SUBAGENT_DIRECTIVE_CUSTOM_TYPE) {
    if (channel === 'live') return persisted
    return subagentDirectiveRowVisible(details)
  }
  return entry.display
}

/**
 * [m1] 定向子代理气泡可见性判别单点：details 可解析出定向载荷才可见（畸形降级隐藏）。
 * 两处调用（m1「reload 通道判别收敛单点」）：resolveNoticeDisplay 的 reload 分支与
 * overrideSubagentDirectiveDisplay——filelog 确认路径的 live 派生不再依赖广播 overlay
 * （overlay 只写投影，折叠重建即抹掉），按同一判别就地放行，确认 ≡ 快照两链路深度一致。
 */
export function subagentDirectiveRowVisible(details: unknown): boolean {
  return parseSubagentDirective('', details) !== null
}

/**
 * [m1] 定向子代理气泡的通道覆写单点（Message 级）：customType 命中且载荷可解析 → display
 * 置 true，其余字段原样透传。消费方 = runtime 快照装配（applyReloadTransforms）与 core
 * filelog 确认路径（applyConfirmedEntry）；legacy/mock 分区的 live 通道不经本函数
 * （resolveNoticeDisplay 'live' 保持持久化值隐藏——可见载体仍是广播 overlay，U2c 契约不动）。
 */
export function overrideSubagentDirectiveDisplay(message: Message): Message {
  if (message.customType !== SUBAGENT_DIRECTIVE_CUSTOM_TYPE) return message
  if (!subagentDirectiveRowVisible(message.details)) return message
  return { ...message, display: true }
}

// subagent-directive customType SSOT：经 extension-protocol 单源 re-export（生产侧
// = 壳 /subagents message 留痕写点，消费侧 = parseSubagentDirective 判型 / runtime
// display 覆写 / renderer 定向气泡）。
//
// 用户经 @ subagent chip 发送的定向消息：subagent-workflow extension（/subagents message
// 命令入口）在 deliverMessage 成功后经 pi.sendMessage 落 custom_message entry——
// customType 即本常量，content=定向文本原文，details={subagentId, slug, direction:'user'}，
// display:false（false 是 pi TUI 渲染语义；taiji 消费侧另行决定显隐，见
// parseSubagentDirective 消费点）。留痕进主 agent 上下文但不 triggerTurn（留痕 ≠ 处理）。
export { SUBAGENT_DIRECTIVE_CUSTOM_TYPE }

/** 跨会话 agent 文本 customType SSOT re-export（写侧 / UI / 测试共用同一身份）。 */
export { SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE }

/**
 * 定向消息数据——live 广播（subagent.directive payload 去掉 sessionId）与 reload 聊天流
 * 消息项（custom system message 的 content + details）的公共字段。两链路共用
 * parseSubagentDirective 单点解析，live ≡ reload 字段一致性构造性成立（关键规则 9）。
 */
export interface SubagentDirectiveData {
  subagentId: string
  slug: string
  /** 方向：'user' = 用户 → subagent（本期唯一方向，extension details.direction 同源） */
  direction: 'user'
  /** 定向文本原文（custom_message entry 的 content） */
  text: string
}

// ── details 对象检查（防御解析器族共用）────────────────────────────
/** details 收窄为 Record：非对象形态（null / 原始类型 / 数组）→ null（防御性解析，不信任运行时形状）。 */
function asDetailsRecord(details: unknown): Record<string, unknown> | null {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null
  // as 安全性：上方 typeof + Array.isArray 检查已排除全部非 Record 形态。
  return details as Record<string, unknown>
}

/**
 * 还原 runtime encodeDirectiveText（runtime session-records.ts）的定向文本转义编码：
 * 字面 `\n`（反斜杠 + n）→ 真实换行，字面 `\\`（两反斜杠）→ 单反斜杠。
 *
 * composer 多行输入在 client.prompt 传输前把真实换行编码为字面 \n、原生反斜杠编码为
 * \\（命令保持单行），本函数是其互逆还原。反斜杠转义必须与换行转义在**单次遍历**里
 * 成对处理（交替分支 `\\\\|\\n`，两反斜杠优先匹配）——若只处理 \n，原文里的字面
 * 反斜杠 + n（如路径 `C:\new`）会被误解码为换行，产生往返歧义。
 */
export function decodeNewlineEscapes(s: string): string {
  return s.replace(/\\\\|\\n/g, (m) => (m === '\\\\' ? '\\' : '\n'))
}

/**
 * 防御性解析 subagent-directive custom message → 定向数据。
 *
 * 消费点（单点解析，避免多处字段读取漂移——parseBgNotifyDetails 同款范式）：
 * - runtime live：event-adapter 组装 subagent.directive 广播 payload
 * - runtime reload：session-entry-mapper 对该 customType 的 display 覆写判定
 * - renderer（U2b）：定向气泡渲染（content + details → 结构化字段）
 *
 * details 必需字段（subagentId/slug/direction==='user'）缺失或类型异常 → null（消费侧
 * 降级不崩溃）；content 非 string 时 text 归空串（details 有效则气泡仍携带去向信息）。
 */
export function parseSubagentDirective(content: unknown, details: unknown): SubagentDirectiveData | null {
  const d = asDetailsRecord(details)
  if (!d) return null
  if (typeof d.subagentId !== 'string' || typeof d.slug !== 'string' || d.direction !== 'user') return null
  return {
    subagentId: d.subagentId,
    slug: d.slug,
    direction: 'user',
    text: typeof content === 'string' ? content : '',
  }
}

/**
 * pi-respawn 恢复提示条 customType SSOT（D7，u8-pi-respawn）。
 *
 * pi 进程非主动退出后自动恢复（session.restored / session.restoreFailed 推送）时，
 * renderer 在对话流插入的 ephemeral 系统提示条（Message.customType = 本常量）。
 * 该提示条是 runtime 推送 session.restored / session.restoreFailed 帧、renderer
 * （core chat store appendRespawnNotice）据此插入的 live-only 提示条（pi session
 * JSONL 无对应 entry，写入点置 liveOnly:true）——重开 session 后不出现，属一次性通知语义。
 *
 * 与 SUBAGENT_DIRECTIVE_CUSTOM_TYPE 同款约定：写入方（core chat store
 * appendRespawnNotice）与渲染方（ui SystemNotice 分支）共用本常量，禁字面量漂移。
 */
export const PI_RESPAWN_NOTICE_CUSTOM_TYPE = 'pi-respawn-notice'

/**
 * skill 注入提示行 customType（notice{kind:'skill'} 记录的投影载体）。投影方（core
 * notice-record）与渲染方（renderer MessageStream → SkillNoticeInline）共用本常量，
 * 禁字面量漂移；不进 system-notices 登记表：core 记录投影的 customType，不经 pi
 * sendMessage/appendEntry 通道（同表头 liveOnly 排除口径）。
 */
export const SKILL_NOTICE_CUSTOM_TYPE = 'skill-notice'

/** skill 注入提示的失效/降级 reason 词表（runtime skill-injector 产出，details.reason）。 */
export type SkillNoticeReasonKind =
  | 'skill_missing'
  | 'skill_read_failed'
  | 'marker_malformed'
  | 'mapping_unavailable'
  | 'budget_exceeded'
  | 'context_window_unavailable'

/** reason 词表的运行时值（core 投影门禁与 renderer 派生守卫共用，禁各写一份字面量）。 */
export const SKILL_NOTICE_REASONS: readonly SkillNoticeReasonKind[] = [
  'skill_missing',
  'skill_read_failed',
  'marker_malformed',
  'mapping_unavailable',
  'budget_exceeded',
  'context_window_unavailable',
]

/** 恢复提示条形态：restored = 恢复成功（T4 文案）；restoreFailed = 熔断终态（含重试按钮）。 */
export type PiRespawnNoticeVariant = 'restored' | 'restoreFailed'

/**
 * 防御性解析 pi-respawn-notice custom message 的 details → variant。
 * 解析失败（details 畸形 / variant 非法）→ null（消费侧降级为普通 system 文本行，不崩溃）。
 */
export function parseRespawnNoticeVariant(details: unknown): PiRespawnNoticeVariant | null {
  const d = asDetailsRecord(details)
  if (!d) return null
  const v = d.variant
  return v === 'restored' || v === 'restoreFailed' ? v : null
}

/**
 * uuid 字符结构单点（8-4-4-4-12 hex）：下方三个标记正则形态（MSG_ID_TAG_RE /
 * MSG_ID_TAG_BARE_RE / BARE_UUID_RE）的 uuid 段全部由本串构造——uuid 模式段禁止在
 * 本仓他处手写（[MF-1-11]；PS-26 探针锁定全仓单处手写体，msg-id-mapper extension
 * 的同构正则属「extension 独立发布不依赖 shared」登记豁免，不在收敛面）。
 *
 * 导出给「只认 renderer 气泡 id（uuid 形态）、不认内核收养 id」的提取方组合
 * （skill-notice-publisher 的气泡锚定 clientUuid——收养 id 无本地气泡，锚定无意义），
 * 段本体仍单点。
 */
export const MSG_ID_UUID_SEGMENT = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

/**
 * 消息身份 clientUuid 全串锚定正则（`u-<uuid>` 严格小写 8-4-4-4-12，不带 i 旗标）。
 * 合法集 = core 发号器输出集（produce = judge 契约对）：uuid 段与 MSG_ID_UUID_SEGMENT
 * 单点同源；大写 hex 不是任何产生方的输出，接受它等于给同一身份开第二种拼写。
 * 不导出（R1-14 wave-3 卫生，对齐 P-07-5「全仓零外部引用不导出」同一标准）：生产消费面
 * 全部经下方谓词 isMessageClientUuid（导出单点），正则是谓词私有实现细节。
 */
const MESSAGE_CLIENT_UUID_RE = new RegExp(`^u-${MSG_ID_UUID_SEGMENT}$`)

/**
 * 消息身份 clientUuid 谓词（P-06-03 wave-2.5）：`u-<uuid>` 形态判定单点。消费方 =
 * runtime WS handler 三个签发入口（message.send / delivery.submit / session.editAndResend
 * 的 clientUuid）与 session.writeSegments 的 entry.clientUuid（sidecar 主键，同域）——
 * wire 层 fail-closed 校验，把「任意串成为内核条目 id 与出站标记身份」的边界关死；
 * 不套用到查找入口（delivery.cancel/peek/edit/resync）与定位入参 targetId（内核收养 id
 * `m-` 形态与 pi entryId 两空间是 ADR-0076 的设计前提，形态分派归 locateTarget）。
 */
export function isMessageClientUuid(value: unknown): value is string {
  return typeof value === 'string' && MESSAGE_CLIENT_UUID_RE.test(value)
}

/**
 * 内核收养条目 id 段（`m-<token>-<n>`，runtime registry 对无 clientUuid 提交生成的
 * 收养形态；与 session-delivery-registry DELIVERY_MARKER_ID_RE 的 `m-` 分支同构）。
 * 两个标记正则的身份段 = uuid 段 | 收养段——缺收养段时（2026-10-03 D3 验收 A8 归因，
 * 探针实证）外部 message.send 无 clientUuid 提交的回执标记在消费端构造性 miss：
 * runtime 侧派生视图正常转 delivered，前端 user-delivery ① 命中不了条目 → 观看端 live
 * 无人入流（live ≠ reload）。ADR-0077 严格/宽松二分在消费端补齐宽松半边。
 */
export const MSG_ID_ADOPTED_SEGMENT = 'm-[0-9a-z]+-[0-9a-z]+'

/** 标记身份段（uuid 形态 | 内核收养形态），MSG_ID_TAG_RE / MSG_ID_TAG_BARE_RE 共用。 */
const MSG_ID_IDENTITY_SEGMENT = `(${MSG_ID_UUID_SEGMENT}|${MSG_ID_ADOPTED_SEGMENT})`

/**
 * 投递身份标记正则（`<!--taiji:msg:<uuid>-->` 全文匹配 SSOT，双形态）：
 * `u-<uuid>`（renderer 气泡 id 写侧，msg-id-mapper TAG_MATCH 同构）与裸 `<uuid>`
 * （内核出站标记形态，刻意不被 msg-id-mapper 剥离——出站身份必须存活进 transcript
 * 供送达回执匹配）。两形态指向同一 clientUuid，回归期（renderer 拼 u- 形态 + 内核
 * 追加裸形态）首个命中即正确值。
 *
 * 捕获组：1 = 可选 `u-` 前缀；2 = 身份段（uuid 或内核收养 `m-` 形态，见
 * MSG_ID_ADOPTED_SEGMENT）。i 旗标 + 小写字符类等价覆盖大写十六进制，消费方统一
 * toLowerCase 归一。无 /g 无 lastIndex 状态，模块级单例可安全跨消费方共享。
 * （收敛自 core user-delivery.ts 与 runtime skill-notice-publisher.ts 两份已漂移手写体。）
 */
export const MSG_ID_TAG_RE = new RegExp(`<!--taiji:msg:(u-)?${MSG_ID_IDENTITY_SEGMENT}-->`, 'i')

/**
 * 裸形态标记正则（双形态中只认裸身份段，DEFER 判定专用——**不是投递身份判定
 * 正则**，后者 = runtime session-delivery-registry 的 DELIVERY_MARKER_ID_RE，其
 * `m-` 收养分支与本正则的身份段同源同构）。捕获组 1 = 裸身份段。
 *
 * 消费方（core apply-entry-convert 的 DEFER_FLUSH_MARKER_RE 面 / runtime
 * entry-tree-builder 的 deferId 提取）一律 import 本常量：身份段与 MSG_ID_TAG_RE
 * 同源（MSG_ID_IDENTITY_SEGMENT 单点），无独立派生器、无双侧同步纪律。
 * id 空间互斥语义：uuid 字符集不含字母 u，结构上不命中 `u-` 前缀标记（反之 TAG_MATCH
 * 的 u- 分支不命中裸标记）——锚定 PS-26 探针行为断言。
 */
export const MSG_ID_TAG_BARE_RE = new RegExp(`<!--taiji:msg:${MSG_ID_IDENTITY_SEGMENT}-->`, 'i')

/**
 * 裸 uuid 全串锚定正则（8-4-4-4-12 hex，i 旗标）。消费方 = runtime revoke-orchestrator
 * 的 targetId 形态分派（撤回 U8 保留原 id 子形态锚）：与 pi entryId 的 8 位 hex 形态构造性
 * 区分（无连字符不匹配）。uuid 结构与 MSG_ID_TAG_RE 同源（MSG_ID_UUID_SEGMENT 单点），
 * 禁单侧漂移。
 */
export const BARE_UUID_RE = new RegExp(`^${MSG_ID_UUID_SEGMENT}$`, 'i')

/**
 * 出站投递标记字面量唯一构造点（`<!--taiji:msg:<裸 id>-->`，msg-pipeline-debloat D5-6）。
 * 内核尾附（withDeliveryMarker）、对账 needle、尾附锚文末判定等消费方统一经本函数构造，
 * 禁手拼字面量。入参 = 裸 id 形态（`u-` 前缀由调用方先剥——runtime bareMarkerId）。
 */
export function markerLiteral(bareId: string): string {
  return `<!--taiji:msg:${bareId}-->`
}

/**
 * 发送侧 clientUuid 回填锚正则（`<!--taiji:msg:u-<uuid>-->`，仅 u- 形态；裸形态
 * `<!--taiji:msg:<uuid>-->` 是投递身份标记，不在此列）。与 pi extension host-internals
 * msg-id-mapper 的 TAG_STRIP 同构（extension 独立发布不依赖 shared，两侧手抄）。
 */
const CLIENT_UUID_MARKER_RE = new RegExp(`<!--taiji:msg:u-${MSG_ID_UUID_SEGMENT}-->`, 'i')

/**
 * 出站 prompt 文本 → 会话记录落盘投影（= msg-id-mapper input hook 对 rpc 提交文本的
 * 持久化形态）：命中回填锚时剥离全部 u- 形态标记并 trimEnd；无回填锚时原样返回（hook
 * 不改写）。投递归属判据（出站全文包含）比较的是会话记录 user 文本，带回填锚的消息
 *（非纯文本段：图片 / 会话芯片 / 提及）落盘后不含该锚——不投影则全文包含恒 miss
 *（送达回执不落终局 → 队列条目滞留「投递中」；重放 / 撤销裁决同判据同受害）。
 */
export function persistedPromptTextOf(outboundText: string): string {
  if (!CLIENT_UUID_MARKER_RE.test(outboundText)) return outboundText
  const strip = new RegExp(CLIENT_UUID_MARKER_RE.source, 'gi')
  return outboundText.replace(strip, '').trimEnd()
}

/**
 * sendMessage 回执 reason 词表单点（msg-pipeline-debloat D4-6：原 runtime
 * message-dispatcher / interfaces / session-api / session-service 与 plugin-sdk 五处
 * 手写词表收敛至此，消费方一律 import 本类型）。
 *
 * 值语义（投递所有权内核架构下受理段实际产出）：
 * - 'command-missing'：requireCommand 前置校验未命中拒发（命令串不进模型）；
 * - 'hook-blocked'：BeforeSend hook 拦截；
 * - 'error'：传输/装配级失败收尾（session-api 异常收尾、plugin-rpc-setup 装配缺失等）。
 *
 * busy/compacting/bash 三退役值已删：「排队取代拒绝」后投递内核对暂不可收时态只排队
 * 不回拒，运行面只产上述三值。收窄裁决（P7 定案，非 breaking）：plugin-sdk
 * private:true 不发布 npm（词表非外部发布契约范围）+ 运行面只看 blocked/rejected 布尔
 * （reason 是诊断/文案面，插件不得依赖精确值做行为分支）。词表收窄的传播义务：
 * 仓内消费方（含插件与测试 mock）不得比较或注入退役值——出现即属收窄未同步清扫，
 * 须一并删除。
 *
 * 另一语境勿混淆：WS 广播 send.rejected 的 reason（protocol.ts，'busy' | 'compacting'
 * | 'processing'）是 bash 通道 busy 预检的防御反馈词表，不经本类型。
 */
export type SendPromptReason = 'command-missing' | 'hook-blocked' | 'error'

/**
 * 帧条目 preview 截断长度（投递队列展示派生视图）。runtime transport 与 core mock 层共用
 * 同值——mock 层/真实进程层帧形态一致（否则 mock 型前端测试的基线会与真机分叉）。
 */
export const DELIVERY_PREVIEW_MAX_CHARS = 80
/** 消息生命周期状态（steer/followup 解耦后 pending 不再进消息流——m4 清理）。 */
export type MessageStatus = 'streaming' | 'complete' | 'error'
export type ToolCallStatus = 'running' | 'completed' | 'error' | 'end_not_received'

/**
 * assistant 回合失败的兜底错误文案（errorMessage 缺失/空串时的呈现保底）。
 *
 * 不变量（M2 error-visibility 追加形态的渲染依据）：status:'error' 的 assistant 消息
 * error 字段必非空——TextRow 以「error 字段有无」判 error 独立 danger 行，空串会让
 * 错误气泡静默成空白。live（core mutations REASON_FALLBACK_ERROR_TEXT.error）与重放
 * （core apply-entry-convert 重放派生）两链共用本单源，防同文案双处维护漂移。
 */
export const ASSISTANT_ERROR_FALLBACK_TEXT = '会话出错，回复已中断。'

export interface ToolCall {
  id: string
  toolName: string
  input: unknown
  output?: string
  /** tool result 原始文本（含 ANSI 转义，未经 stripAnsi）。前端用 ansi_up 渲染着色。
   *  无此字段时回退到 output（已 stripAnsi 的纯文本）。 */
  outputRaw?: string
  /**
   * output/outputRaw 是否被 entryStates 条目级截断裁剪 [D6-⑧]。
   * 累积态单条 tool output 超 64KB（ENTRY_TOOL_OUTPUT_MAX_BYTES）时为 true，文本尾部
   * 带截断标记。live（tool_call_end overlay）与 reload（reducer replay）经同一截断函数，
   * 两路径标记一致（D3 代价 C 根治）。可选字段：缺省 = 未截断。
   */
  outputTruncated?: boolean
  /** pi tool_execution_end result.details — 结构化扩展数据 */
  details?: Record<string, unknown>
  /**
   * edit 工具 result.details.diff 的增删行数统计（core computeToolCallFill 解析，live 与
   * reload 同函数同口径）。pi edit.js details = { diff, patch, firstChangedLine }，write
   * 工具 details 恒 undefined。缺省 = 数据不可得（write / 历史会话 / 非本口径引擎），渲染侧
   * 不显示统计段。
   */
  diffStat?: { additions: number; deletions: number }
  /** Extension tool_call_update 详细信息。
   *  subagent sync 模式下存 pi-subagents 推送的 AgentProgress 快照（聚合摘要：
   *  currentTool/turnCount/tokens/recentTools 等），前端据此滚动更新 subagent 行。 */
  detail?: string | Record<string, unknown>
  /** 实时流式失败（tool_execution_end isError）时的错误文本，与 status:'error' 同源 */
  error?: string
  /**
   * 工具结果携带的图片（W5 提取，pi toolResult content 的 image 块：base64 data + mimeType）。
   * core apply-entry 保字段写入（normalizePiToolResult 归一）；渲染消费 = ui ToolResultImages
   * （Block 按字段有值挂载）。
   */
  images?: Array<{ data: string; mimeType: string }>
  status: ToolCallStatus
  /**
   * 工具开始执行的毫秒时间戳（由后端 tool_call_start 事件或会话记录提供）。可选的原因：
   * 旧形态快照、重启后重载等路径无任何时间事实——缺值显式表达「未知」，重建路径禁伪造
   * 填当前时刻（伪造会让切回前后计时跳变）；消费点对缺值按时长位省略处理（不显示 0、不产
   * NaN、不判进行中）。
   */
  startTime?: number
  /** 工具结束的毫秒时间戳（由后端 tool_call_end 事件提供）。缺值 = 结束时刻未知。 */
  endTime?: number
}

export interface ThinkingBlock {
  id: string
  content: string
  collapsed: boolean
  /** Thinking 开始的毫秒时间戳（由后端 thinking_start 事件或会话记录提供） */
  startTime?: number
  /** Thinking 结束的毫秒时间戳（由后端 thinking_end 事件提供） */
  endTime?: number
  /**
   * pi content array 中的产出顺序索引（chat-log perf-batch 枝）。
   *
   * 存在的理由：`message.delta_batch` 的偏移门控按 `(key, contentIndex)` 定位块，而 thinking
   * 块在投影侧的锚点是 `contentBlocks` 里 `type==='thinking'` 且 `contentIndex` 相等的条目。
   * 建块时点把索引写进块本体，UI 侧才能用同一个三元组发 `body.subscribe`（点开思考卡才拉正文），
   * 不必反查 contentBlocks。
   */
  contentIndex?: number
  /**
   * 分块链表（chat-log perf-batch 枝，design.md 契约要点 5）：流式期 delta 按偏移推入，
   * 每批只 join 一次（`joinBlockChunks` 单点）。`block_end{thinking}` / `message_end` 权威体
   * 落位后清除（闭合块无分块链表，正文住 content）。
   */
  chunks?: BlockChunks
  /**
   * 流式进度提示（`message.delta_batch` 的 progress 段）：只喂进度 chip，不参与正文。
   * 按需订阅思考正文时（用户未点开）它是唯一可见反馈——正文不进 DOM。
   */
  progress?: { bytes: number; chars: number }
}

/**
 * 内容块分块链表（chat-log perf-batch 枝，design.md 契约要点 5 / streaming-perf-design §3.2）。
 *
 * 形态：`chunks` 是增量段数组，`len` 是块内绝对长度（各段长度之和）。delta 的 `from` 必须
 * 等于 `len` 才推入，否则丢弃并等 `block_end` / `message_end` 权威全量体（偏移幂等）。
 *
 * 为什么不是「每 delta 一次字符串拼接」：批处理下一帧含 N 条 delta，拼 N 次 cons string 再被
 * 每帧读取反复 flatten 是 O(n²) 风险；推入数组 + 每批 join 一次是 O(n)/批。
 */
export interface BlockChunks {
  chunks: string[]
  len: number
}

/**
 * 分块链表 → 全文（唯一 join 出口；禁散落 `.join('')`）。
 *
 * `undefined` = 无分块链表（闭合块 / 权威体直写形态）→ 空串：调用方在那些形态下读
 * `Message.content` / `ThinkingBlock.content`，不走本函数。
 */
export function joinBlockChunks(block: BlockChunks | undefined): string {
  return block === undefined ? '' : block.chunks.join('')
}

/** 有序内容块类型，保证流式消息各 block 按到达顺序渲染 */
export type ContentBlockType = 'thinking' | 'toolCall' | 'text'

export interface ContentBlock {
  type: ContentBlockType
  /** thinking/toolCall 指向对应数组的元素 id；text 指向 'text' */
  refId: string
  /**
   * pi content array 中的产出顺序索引（模型输出顺序，非到达顺序）。
   * 两条 contentBlocks 填充路径（streaming 事件流 / 持久化 content array）统一按此排序，
   * 消除「同 turn 内 text 在 tool 之后」时 streaming 的 toolCall 块延迟到达导致的顺序错位。
   * 旧数据/无 index 事件缺省（渲染层不读该字段，仅排序语义）。
   */
  contentIndex?: number
}

export interface Usage {
  inputTokens: number
  outputTokens: number
}

/** 上下文压缩摘要（W07-C，对应 message.compactionSummary） */
export interface CompactionSummary {
  summary?: string
  tokensBefore?: number
  timestamp?: number
}

/** 分支摘要（W07-C，对应 message.branchSummary） */
export interface BranchSummary {
  summary?: string
  fromId?: string
  timestamp?: number
}

/**
 * Bash 执行结果（composer-bash-execute W1，对应 message.bashResult）。
 *
 * composer 直接执行 bash 命令（不经 LLM agent turn），结果进对话流渲染为 BashResult 气泡。
 * exitCode 用 number | null：pi 返回 number|undefined，shared 统一转 null 防 JSON 丢值
 * （undefined 在 JSON.stringify 会丢字段，前端读到就是 undefined 而非 null）。
 */
export interface BashExecutionData {
  command: string
  output: string
  exitCode: number | null
  cancelled: boolean
  truncated: boolean
  /** 是否排除出 LLM 上下文（透传自 message.bash 请求，pi bash excludeFromContext 参数） */
  excludeFromContext?: boolean
  timestamp: number
  /** pi truncated 时的完整输出文件路径（前端按需读取全文，避免大输出撑爆 WS 帧） */
  fullOutputPath?: string
}

/**
 * Background subagent 完成通知的单条记录。
 *
 * 生产端权威 = packages/subagent-core/src/execution/notify/notifier.ts 的 BgNotifyRecord，
 * 经 customType:"subagent-bg-notify" 的 CustomMessage details 传递。写侧在主对话流注入
 * 此通知，triggerTurn:true 唤醒父 agent 接力处理结果。本接口是 wire 契约镜像：
 * 增删字段须与写侧字段表对齐（OPTIONAL_RECORD_FIELD_WRITERS 按接口属性序拷贝）。
 */
export interface BgNotifyRecord {
  id: string
  /** 扩展状态枚举（v4 B-1 两态）：
   *  running = 对话模式轮次完成（每轮送达，携带本轮结果，等待下一轮续聊，非终态）；
   *  closed = 统一终态载体（含 cancelled/gc 等，closedReason 表达 L2 原因；永久会话
   *  模型 U5 起 close（收起）的「已收起」提示与 one-shot 轮终亦经本值送达——终态概念
   *  删除后 closed 只是通知文案族的载荷词，不再代表会话结束）。
   *  done/failed/cancelled 为 legacy 兼容值（v4 之前旧版扩展产物，历史 session 落盘存在）。 */
  status: 'done' | 'failed' | 'cancelled' | 'closed' | 'running'
  agent: string
  /** 执行所用 model（用于通知展示） */
  model?: string
  /** 完成结果文本（closed 终态结果 / running 轮次结果；进 LLM context，不截断） */
  result?: string
  /** 错误文本（closed 失败终态 / legacy failed 状态） */
  error?: string
  startedAt: number
  endedAt?: number
  /** fork+worktree 模式下子 agent 改动的 patch 路径（worktree cleanup 后留存）。
   *  closed 时通知显式提示 git apply，否则改动会静默丢失。 */
  patchFile?: string
  /** L2 关闭原因子枚举（仅 status="closed" 时有意义）。词表对齐
   *  packages/subagent-core/src/execution/assembly/types.ts 的 SubagentClosedReason。 */
  closedReason?: string
  /**
   * 终态三态对外语义（仅 closed 通知携带；running 轮次通知语义上无终局，缺省）。
   * 写侧在 notify() 派生边界物化（closed 缺省时按 closedReason+error 派生）——消费侧
   * 读本字段即得一等成败判定，无需自行从 closedReason 派生。
   * [Batch B-2 改名] wire 键 outcome → turnOutcome；旧 details 的 outcome 键由
   * parseBgNotifyDetails 归一兼容读。
   */
  turnOutcome?: 'completed' | 'failed' | 'cancelled'
  /** 对话轮次计数（仅 running 轮次通知有意义，非轮次通知恒定）。dedup key 按 id:round 去重。
   * [Batch B-3 改名] wire 键 round → turn（旧键归一兼容读）。 */
  turn?: number
  /**
   * 通知身份键（写侧 notify() 派生边界物化 = 去重/回执匹配键：`id` / `id:round`，
   * 世代 epoch>0 扩为 `id:epoch:round`）。凭此可跨进程识别「同一条通知的重复注入」；
   * 只进 details 不进 LLM 文案。
   */
  notifyId?: string
  /** 当前 producer 的会话指针、世代与轮收条事实；旧记录可缺省。 */
  sessionFile?: string
  /** [Batch C-5 改名] wire 键 epoch → reopenGeneration（旧 epoch 键读侧忽略）。 */
  reopenGeneration?: number
  dedupKey?: string
  /** [Batch B-3 改名] wire 键 totalRounds → totalTurns（旧键归一兼容读）。 */
  totalTurns?: number
  /** [Batch B-3 改名] wire 键 lastRoundFailure → lastTurnFailure（旧键归一兼容读）。 */
  lastTurnFailure?: {
    class: 'provider' | 'harness' | 'agent' | 'user' | 'engine'
    kind: string
    retryable: boolean | 'conditional'
    retryAfterMs?: number
    raw: string
    budget?: { used: number; limit: number }
  }
  lastTurnStopReason?: 'stop' | 'error' | 'aborted'
  lastTurnDisposition?: 'started' | 'queued' | 'handled'
}

/**
 * Background subagent 完成通知（单条或批量合并）。
 *
 * pi-subagents notifier 的滑动窗口在 60s 内合并多个完成，批量时 details 为 {batch, items}。
 * 单条时 details 直接是 BgNotifyRecord。
 */
export type BgNotifyDetails = BgNotifyRecord | { batch: true; items: BgNotifyRecord[] }

/**
 * 防御性解析 customType:"subagent-bg-notify" 的 details 字段。
 *
 * details 两种形态（写侧 packages/subagent-core/src/execution/notify/notifier.ts
 * flushPendingNotifications）：
 *   - 单条：BgNotifyRecord
 *   - 批量：{ batch: true, items: BgNotifyRecord[] }
 *
 * runtime（convertPiHistory）与 renderer（customStart effect）共用此纯函数，
 * 避免两处重复实现 + 字段读取不一致。任何字段缺失/类型异常返回 null（渲染层降级为纯文本）。
 */
export function parseBgNotifyDetails(details: unknown): BgNotifyDetails | null {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null
  const d = details as Record<string, unknown>
  if (d.batch === true && Array.isArray(d.items)) {
    const items = d.items.map(parseSingleRecord).filter((r): r is BgNotifyRecord => r !== null)
    return items.length > 0 ? { batch: true, items } : null
  }
  return parseSingleRecord(d)
}

/** Schema 准入后仍由既有 writer 投影：未知键剥离、optional 非法丢字段、属性顺序均不变。 */
type ContractObjectSchema = { properties: Record<string, unknown>; required?: string[] }

function acceptContractRecord(schema: ContractObjectSchema, value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const candidate: Record<string, unknown> = {}
  const properties = schema.properties
  for (const key of Object.keys(properties)) {
    if (Object.prototype.hasOwnProperty.call(value, key)) candidate[key] = (value as Record<string, unknown>)[key]
  }
  try {
    // 不在返回对象上原地删字段；只改本次投影副本。
    for (let attempt = 0; attempt <= Object.keys(candidate).length; attempt += 1) {
      try {
        assertDetails(schema as Parameters<typeof assertDetails>[0], 'contract-consumer', candidate)
        return candidate
      } catch (error) {
        if (!(error instanceof CompatContractViolation)) return null
        const optional = error.errors.map((entry) => entry.path.slice(1)).filter((path) => {
          const field = path.split('/')[0] ?? ''
          return !path.includes('/') && Object.prototype.hasOwnProperty.call(candidate, field) && !schema.required?.includes(field)
        })
        if (optional.length === 0) return null
        for (const field of optional) delete candidate[field]
      }
    }
    return null
  } catch {
    return null
  }
}

// ── parseSingleRecord 内部 helper（按处理阶段拆分：必需字段解析 / 可选字段拷贝）──────
// 模块私有，不进导出清单。判定语义（含空串拒绝、属性写入顺序）与拆分前逐字节一致。

/** 字符串字段窄化：非 string → null（防御性解析，不信任运行时形状） */
function asRecordString(v: unknown): string | null {
  return typeof v === 'string' ? v : null
}

/** 数值字段窄化：非 number → null */
function asRecordNumber(v: unknown): number | null {
  return typeof v === 'number' ? v : null
}

/** status 字面量校验：=== 链与 BgNotifyRecord.status 联合逐一对齐（v4 两态 + legacy 三态），非法值 → null */
function asBgNotifyStatus(v: unknown): BgNotifyRecord['status'] | null {
  return v === 'done' || v === 'failed' || v === 'cancelled' || v === 'closed' || v === 'running' ? v : null
}

/** 必需字段（id/status/agent/startedAt）解析：任一缺失/空串/类型非法 → null */
function parseRequiredRecordFields(d: Record<string, unknown>): Pick<BgNotifyRecord, 'id' | 'status' | 'agent' | 'startedAt'> | null {
  const id = asRecordString(d.id)
  const status = asBgNotifyStatus(d.status)
  const agent = asRecordString(d.agent)
  const startedAt = asRecordNumber(d.startedAt)
  // !id / !agent 沿用空串拒绝语义（空串视为缺失，与拆分前一致）
  if (!id || !status || !agent || startedAt === null) return null
  return { id, status, agent, startedAt }
}

/** 单个可选字段的拷贝 writer（窄化 + 条件写入） */
type RecordFieldWriter = (record: BgNotifyRecord, d: Record<string, unknown>) => void

function stringFieldWriter(field: 'model' | 'result' | 'error' | 'patchFile' | 'closedReason' | 'notifyId' | 'sessionFile' | 'dedupKey'): RecordFieldWriter {
  return (record, d) => {
    const value = asRecordString(d[field])
    if (value !== null) record[field] = value
  }
}

function numberFieldWriter(field: 'endedAt' | 'turn' | 'reopenGeneration' | 'totalTurns'): RecordFieldWriter {
  return (record, d) => {
    const value = asRecordNumber(d[field])
    if (value !== null) record[field] = value
  }
}

/** turnOutcome 字面量校验：=== 链与 BgNotifyRecord.turnOutcome 联合逐一对齐（终态三态），非法值 → null */
function asBgNotifyTurnOutcome(v: unknown): BgNotifyRecord['turnOutcome'] | null {
  return v === 'completed' || v === 'failed' || v === 'cancelled' ? v : null
}

/** turnOutcome 专用 writer（[Batch B-2] 旧键 outcome 归一兼容读 + 新键 turnOutcome）：
 * 字面量联合不落宽 string（与 status 校验同款 === 链范式） */
function turnOutcomeFieldWriter(record: BgNotifyRecord, d: Record<string, unknown>): void {
  const value = asBgNotifyTurnOutcome(d.turnOutcome ?? d.outcome)
  if (value !== null) record.turnOutcome = value
}

/** round 族改名字段的旧键归一 writer（[Batch B-3] turn/totalTurns 读旧键回落）。 */
function renamedNumberFieldWriter(
  field: 'turn' | 'totalTurns',
  legacyField: 'round' | 'totalRounds',
): RecordFieldWriter {
  return (record, d) => {
    const value = asRecordNumber(d[field] ?? d[legacyField])
    if (value !== null) record[field] = value
  }
}

/** 可选字段拷贝表：数组顺序 = record 属性写入顺序（JSON.stringify 序列化依赖属性序，重排即 WS 帧/落盘字节漂移） */
const OPTIONAL_RECORD_FIELD_WRITERS: ReadonlyArray<RecordFieldWriter> = [
  stringFieldWriter('model'),
  stringFieldWriter('result'),
  stringFieldWriter('error'),
  numberFieldWriter('endedAt'),
  stringFieldWriter('patchFile'),
  stringFieldWriter('closedReason'),
  turnOutcomeFieldWriter,
  renamedNumberFieldWriter('turn', 'round'),
  stringFieldWriter('notifyId'),
  stringFieldWriter('sessionFile'),
  // 世代：[Batch C-5] 只读新键 reopenGeneration（旧 details 的 epoch 键读侧忽略——
  // 世代归 0 语义，裁决登记见 subagent-domain-naming.md C-5）。
  numberFieldWriter('reopenGeneration'),
  stringFieldWriter('dedupKey'),
  renamedNumberFieldWriter('totalTurns', 'totalRounds'),
  (record, d) => {
    if (d.lastTurnFailure !== undefined) record.lastTurnFailure = d.lastTurnFailure as BgNotifyRecord['lastTurnFailure']
    if (d.lastTurnStopReason !== undefined) record.lastTurnStopReason = d.lastTurnStopReason as BgNotifyRecord['lastTurnStopReason']
    if (d.lastTurnDisposition !== undefined) record.lastTurnDisposition = d.lastTurnDisposition as BgNotifyRecord['lastTurnDisposition']
    // [Batch B-3 改名兼容读] 旧键 lastRoundFailure/lastRoundStopReason/lastRoundDisposition 回落。
    if (d.lastTurnFailure === undefined && d.lastRoundFailure !== undefined) record.lastTurnFailure = d.lastRoundFailure as BgNotifyRecord['lastTurnFailure']
    if (d.lastTurnStopReason === undefined && d.lastRoundStopReason !== undefined) record.lastTurnStopReason = d.lastRoundStopReason as BgNotifyRecord['lastTurnStopReason']
    if (d.lastTurnDisposition === undefined && d.lastRoundDisposition !== undefined) record.lastTurnDisposition = d.lastRoundDisposition as BgNotifyRecord['lastTurnDisposition']
  },
]

function copyOptionalRecordFields(d: Record<string, unknown>, record: BgNotifyRecord): void {
  for (const write of OPTIONAL_RECORD_FIELD_WRITERS) {
    write(record, d)
  }
}

/** 防御性解析单条 BgNotifyRecord（必需字段 id/status/agent/startedAt 缺失返回 null） */
function parseSingleRecord(d: Record<string, unknown>): BgNotifyRecord | null {
  const accepted = acceptContractRecord(SubagentBgNotifyRecordSchema, d)
  if (!accepted) return null
  d = accepted
  const required = parseRequiredRecordFields(d)
  if (!required) return null
  const record: BgNotifyRecord = { ...required }
  copyOptionalRecordFields(d, record)
  return record
}

// ── 完成通知 details 防御解析（background-bash / workflow-result）─────────────────
// 与 parseBgNotifyDetails / parseSubagentDirective / parseRespawnNoticeVariant 同址并列：
// 同族解析器单点收敛，避免消费方各自读 details 字段造成字面量漂移面。

/**
 * background-bash 结束原因（对话流系统通知渲染升级 D1 收敛值）。
 *
 * 只两值：killed 与 process-exit 不可达——notify.ts handleTaskExit 对 reason === "killed"
 * 提前返回不通知；process-exit 由收殓路径直接 finalizeTask（无投递目标不发消息）。
 * schema 不落死值。
 */
export type BackgroundBashEndReason = 'natural' | 'timeout'

/**
 * background-bash 完成通知的结构化 details（D1 schema）。
 *
 * 生产端：extensions/universal/base-tool-enhance/src/background/notify.ts（后台任务退出
 * 事件检测终态 → pi.sendMessage(customType:"background-bash") 时附 details）。content 模板字符串
 * 保持原文（triggerTurn:true 的载荷给 LLM 接力），结构化字段只服务渲染。
 */
export interface BackgroundBashDetails {
  taskId: string
  command: string
  durationMs: number
  endReason: BackgroundBashEndReason
  /** 进程退出码。timeout（超时杀进程）语义下为 null；可空字段缺失时解析归 null。 */
  exitCode: number | null
}

/** endReason 字面量校验：=== 链与 BackgroundBashEndReason 逐一对齐，非法值 → null */
function asBackgroundBashEndReason(v: unknown): BackgroundBashEndReason | null {
  return v === 'natural' || v === 'timeout' ? v : null
}

/**
 * 防御性解析 customType:"background-bash" 的 details → 结构化字段。
 *
 * 与 parseBgNotifyDetails 同款防御范式（消费侧单点收敛，避免字面量漂移）：
 * - 必需字段（taskId/command/durationMs/endReason）缺失、空串或类型异常 → null；
 *   消费侧降级为 content 原文行（旧数据逐字节回到现状渲染）
 * - exitCode 可空：null / 缺失 → 归 null（timeout 语义，降级只显命令 + 耗时）；
 *   其余非 number 值 → 整体拒绝（字段类型异常不静默吞）
 */
export function parseBackgroundBashDetails(details: unknown): BackgroundBashDetails | null {
  const d = asDetailsRecord(details)
  if (!d) return null
  const taskId = asRecordString(d.taskId)
  const command = asRecordString(d.command)
  const durationMs = asRecordNumber(d.durationMs)
  const endReason = asBackgroundBashEndReason(d.endReason)
  // 空串视为缺失（沿用 BgNotifyRecord 必需字段的空串拒绝语义）
  if (!taskId || !command || durationMs === null || !endReason) return null
  const rawExitCode = d.exitCode
  if (rawExitCode !== undefined && rawExitCode !== null && typeof rawExitCode !== 'number') return null
  return { taskId, command, durationMs, endReason, exitCode: rawExitCode ?? null }
}

/**
 * workflow-result 完成通知的 reason 三态判定（D5 边界聚合 failedCount/neutralCount 的判据输入）。
 * - completed：reason === 'completed'（正常完成）
 * - failed：reason 属失败族（failed / aborted / budget_limited；time_limited 已随
 *   ADR-0190/E18 退役出词表，落词表外 neutral）
 * - neutral：reason 缺失或不在 shared WorkflowDoneReason 镜像词表内（枚举漂移防御——词表外
 *   一律中性，不静默当成功；消费侧并入 neutralCount，与 cancelled 同档）；
 *   partially_succeeded 同落 neutral（部分成功非全败非全成，见镜像表行注）
 *
 * bg-notify 载荷的成败判据不在此列（仍复用 deriveClosedDisplay，D5 两段式判据）。
 */
export type WorkflowResultOutcome = 'completed' | 'failed' | 'neutral'

/**
 * reason → 三态判定镜像表。
 *
 * Record<WorkflowDoneReason, ...> 穷尽性由编译器强制：shared/workflow.ts 的
 * WorkflowDoneReason（只导出类型、无运行时值）增删值本处即编译期报错，不静默漂移。
 */
const WORKFLOW_DONE_REASON_OUTCOME: Record<WorkflowDoneReason, WorkflowResultOutcome> = {
  completed: 'completed',
  failed: 'failed',
  aborted: 'failed',
  budget_limited: 'failed',
  // [subagent-observability §3.3.8] 部分成功 = 存在失败成员但非全败——不落 failed
  // 计数（夸大失败数）也不落 completed（吞失败成分，即本设计反对的 done 吞失败）。
  // 「部分成功」独立档呈现已落（u4，f64d98dbe）：TUI display-state.ts 独立档 +
  // GUI WORKFLOW_RUN_OUTCOME_LABELS 档 + runtime 消费链 Set 单源对账；计数档 = 本表
  // neutral（中立计数）。
  partially_succeeded: 'neutral',
}

/** reason 词表成员判定（hasOwnProperty.call 检查原型链键如 toString/constructor；不用
 *  Object.hasOwn——renderer 侧 vue-tsc 的 lib 是 ES2020，报 TS2550，同 core route-inbound 先例） */
function asWorkflowDoneReason(v: unknown): WorkflowDoneReason | null {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(WORKFLOW_DONE_REASON_OUTCOME, v)
    ? (v as WorkflowDoneReason)
    : null
}

/** workflow-result 完成通知的解析结果（runId + 三态判定） */
export interface WorkflowResultNotify {
  /** run 唯一标识（details.runId）——聚合层去重键（与 subagent 通知 id[:round] 去重对称） */
  runId: string
  /** 三态判定（消费侧映射：failed → failedCount；neutral → neutralCount；completed → 成功计数） */
  outcome: WorkflowResultOutcome
  /** 词表内的 reason 原值；词表外/缺失时不写入（保持 undefined，消费侧只看 outcome）。
   *  诊断透传字段：当前零生产读取，成败判定一律走 outcome。 */
  reason?: WorkflowDoneReason
  /** run 名称（details.name，写侧 notifyDone 携带）——完成通知收纳明细行的摘要文本。
   *  可选：旧 session / 畸形载荷缺失时消费侧回退 runId。 */
  name?: string
}

/**
 * 防御性解析 customType:"workflow-result" 的 details → 完成通知三态。
 *
 * 生产端：extensions/universal/subagent-workflow/src/interface/helpers.ts notifyDone
 * （details = {runId, name, status, reason, traceLength, __gui__?}）。
 *
 * 失败分级（D5，消费侧落点不同）：
 * - runId 缺失 / 非 string / 空串 → null：去重键不可得，消费侧落「消息级」中性
 *   （不产出 record、只增 neutralCount）
 * - reason 缺失 / 词表外 → outcome:'neutral'：记录级中性
 */
export function parseWorkflowResultNotify(details: unknown): WorkflowResultNotify | null {
  const accepted = acceptContractRecord(WORKFLOW_RESULT_CONTRACT.schema, details)
  if (!accepted) return null
  const d = accepted
  const runId = asRecordString(d.runId)
  if (!runId) return null
  const name = asRecordString(d.name)
  const reason = asWorkflowDoneReason(d.reason)
  if (!reason) return name ? { runId, outcome: 'neutral', name } : { runId, outcome: 'neutral' }
  return name
    ? { runId, outcome: WORKFLOW_DONE_REASON_OUTCOME[reason], reason, name }
    : { runId, outcome: WORKFLOW_DONE_REASON_OUTCOME[reason], reason }
}

export interface ManagedSessionNotify {
  notifyId: string
  outcome: 'success' | 'failed' | 'neutral'
}

export function parseManagedSessionNotify(details: unknown): ManagedSessionNotify | null {
  const accepted = acceptContractRecord(MANAGED_SESSION_NOTIFY_CONTRACT.schema, details)
  if (!accepted) return null
  const raw = accepted.reason ?? accepted.status
  if (raw === undefined) return null
  return { notifyId: accepted.notifyId as string, outcome: raw === 'completed' ? 'success' : raw === 'failed' ? 'failed' : 'neutral' }
}

// quota-watch:finished reason 七值词表镜像（shared 不引 extension 源码、无 typebox 依赖，
// 按 WORKFLOW_DONE_REASON 同款本地镜像：契约面 = extension-protocol
// contracts/quota-watch__finished QuotaWatchFinishReason——result.json 六值 + 投递侧合成
// no-result，值漂移由消费测试与契约文件对拍锁定）。
export type QuotaWatchFinishedOutcome = 'success' | 'failed' | 'neutral'

type QuotaWatchFinishReasonValue =
  | 'recovered'
  | 'deadline'
  | 'terminated'
  | 'first-query-failed'
  | 'poll-failed'
  | 'no-window'
  | 'no-result'

/**
 * reason → 三态判定镜像表（Record 穷尽性由编译器强制）：recovered（提前检测到窗口翻新）
 * 与 deadline（等到截止时刻窗口翻新后退出）= 等待成功结束；terminated = 用户主动取消
 * （中性，不冒充成败）；其余四值为失败收尾 → failed。
 */
const QUOTA_WATCH_FINISH_REASON_OUTCOME: Record<QuotaWatchFinishReasonValue, QuotaWatchFinishedOutcome> = {
  recovered: 'success',
  deadline: 'success',
  terminated: 'neutral',
  'first-query-failed': 'failed',
  'poll-failed': 'failed',
  'no-window': 'failed',
  'no-result': 'failed',
}

/** quota-watch:finished 完成通知的解析结果（身份 + 守望对象 + 三态判定）。 */
export interface QuotaWatchFinishedNotify {
  /** 守望归属会话（details.sessionId）——收纳明细行 id（聚合去重键 = 终态消息 msg.id，
   *  同 session 多次守望终态各自计数，见 core notify-summary dmg-r1-4） */
  sessionId: string
  /** 守望对象 provider id（details.providerId）——收纳明细行摘要文本 */
  providerId: string
  /** 三态判定（消费侧映射：failed → failedCount；neutral → neutralCount；success → 成功计数） */
  outcome: QuotaWatchFinishedOutcome
  /** 词表内的 reason 原值；缺失/词表外时不写入（保持 undefined，消费侧只看 outcome） */
  reason?: QuotaWatchFinishReasonValue
}

/**
 * 防御性解析 customType:"quota-watch:finished" 的 details → 完成通知三态。
 *
 * 生产端：extensions/universal/provider-aggregation/src/quota-watch/deliver.ts
 * buildWatchDetails（details = {sessionId, providerId, reason, untilMs, expectedResetAt,
 * fiveHour}，契约 = contracts/quota-watch__finished）。
 *
 * 失败分级（workflow-result 同口径）：
 * - sessionId / providerId 任一缺失 / 非串 / 空串 → null：身份不可得，消费侧落
 *   「消息级」中性（不产出 record、只增 neutralCount）
 * - reason 缺失 / 词表外 → outcome:'neutral'：记录级中性（不静默当成功）
 */
export function parseQuotaWatchFinishedNotify(details: unknown): QuotaWatchFinishedNotify | null {
  const accepted = acceptContractRecord(QuotaWatchFinishedContract.schema, details)
  if (!accepted) return null
  const sessionId = asRecordString(accepted.sessionId)
  const providerId = asRecordString(accepted.providerId)
  if (!sessionId || !providerId) return null
  const raw = accepted.reason
  const reason =
    typeof raw === 'string' && Object.prototype.hasOwnProperty.call(QUOTA_WATCH_FINISH_REASON_OUTCOME, raw)
      ? (raw as QuotaWatchFinishReasonValue)
      : null
  return reason !== null
    ? { sessionId, providerId, outcome: QUOTA_WATCH_FINISH_REASON_OUTCOME[reason], reason }
    : { sessionId, providerId, outcome: 'neutral' }
}

// ── subagent-group-notify details 防御解析（subagent-domain-redesign §6.2 M2）──────

/**
 * subagent 组交付通知的单成员索引行结构化字段（契约 MemberSchema 的防御镜像）。
 *
 * 正文全文进交付文件（不截断），本结构只承载索引面：行范围供 read offset/limit
 * 精读单成员；status 三态供聚合层成败判定。error 全文进 details 不进通知 content。
 */
export interface SubagentGroupNotifyMember {
  index: number
  subagentId: string
  slug: string
  agent: string
  status: 'ok' | 'failed' | 'cancelled'
  stopReason?: string
  /** [Batch C-5/B-3 改名] 组交付成员世代 / 回合（契约 = subagent-group-notify 新键）。 */
  reopenGeneration: number
  turn: number
  chars: number
  lineStart: number
  lineEnd: number
  sessionFile?: string
  error?: string
}

/** subagent 组交付通知的结构化 details（契约 producerSchema 的防御镜像）。 */
export interface SubagentGroupNotifyDetails {
  groupId: string
  /** 交付序号（账本条数派生，1 起）——与交付文件名 <n> 段同值。 */
  delivery: number
  dispatcher: string
  /** 交付文件绝对路径（全文恢复通道）。 */
  resultFile: string
  /** 投递幂等键 group-done:<groupId>:<事实指纹>。 */
  notifyId: string
  members: SubagentGroupNotifyMember[]
}

/**
 * 防御性解析 customType:"subagent-group-notify" 的 details。
 *
 * 生产端：packages/subagent-core/src/execution/notify/group-delivery.ts
 * deliverGroupResult（details = SubagentGroupNotifyProducer，契约 =
 * contracts/subagent-group-notify）。runtime（convertPiHistory）与 renderer
 * （customStart effect）共用此纯函数；必需字段缺失/类型异常 → null（消费侧
 * 降级为 content 原文，同 parseBgNotifyDetails 范式）。
 */
/** 成员状态三值词表（非成员即解析失败）。 */
function asGroupNotifyMemberStatus(v: unknown): SubagentGroupNotifyMember['status'] | null {
  return v === 'ok' || v === 'failed' || v === 'cancelled' ? v : null
}

/** 成员必需数值段（epoch/round/chars/lineStart/lineEnd/index）——任一缺失即 null。 */
function groupNotifyMemberNumbers(m: Record<string, unknown>) {
  const reopenGeneration = asRecordNumber(m.reopenGeneration)
  const turn = asRecordNumber(m.turn)
  const chars = asRecordNumber(m.chars)
  const lineStart = asRecordNumber(m.lineStart)
  const lineEnd = asRecordNumber(m.lineEnd)
  const index = asRecordNumber(m.index)
  if (reopenGeneration === null || turn === null || chars === null || lineStart === null || lineEnd === null || index === null) return null
  return { reopenGeneration, turn, chars, lineStart, lineEnd, index }
}

/** 单成员防御解析（必需段缺失/类型异常 → null，整帧随之判 null）。 */
function parseSubagentGroupNotifyMember(raw: unknown): SubagentGroupNotifyMember | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const m = raw as Record<string, unknown>
  const subagentId = asRecordString(m.subagentId)
  const slug = asRecordString(m.slug)
  const agent = asRecordString(m.agent)
  const status = asGroupNotifyMemberStatus(m.status)
  const numbers = groupNotifyMemberNumbers(m)
  if (!subagentId || slug === null || agent === null || status === null || numbers === null) return null
  const sessionFile = asRecordString(m.sessionFile)
  const error = asRecordString(m.error)
  const stopReason = asRecordString(m.stopReason)
  return {
    index: numbers.index,
    subagentId,
    slug,
    agent,
    status,
    reopenGeneration: numbers.reopenGeneration,
    turn: numbers.turn,
    chars: numbers.chars,
    lineStart: numbers.lineStart,
    lineEnd: numbers.lineEnd,
    ...(sessionFile !== null ? { sessionFile } : {}),
    ...(error !== null ? { error } : {}),
    ...(stopReason !== null ? { stopReason } : {}),
  }
}

export function parseSubagentGroupNotifyDetails(details: unknown): SubagentGroupNotifyDetails | null {
  const accepted = acceptContractRecord(SUBAGENT_GROUP_NOTIFY_CONTRACT.schema, details)
  if (!accepted) return null
  const groupId = asRecordString(accepted.groupId)
  const resultFile = asRecordString(accepted.resultFile)
  const notifyId = asRecordString(accepted.notifyId)
  const delivery = asRecordNumber(accepted.delivery)
  if (!groupId || !resultFile || !notifyId || delivery === null) return null
  const dispatcher = asRecordString(accepted.dispatcher) ?? ''
  if (!Array.isArray(accepted.members) || accepted.members.length === 0) return null
  const members: SubagentGroupNotifyMember[] = []
  for (const raw of accepted.members) {
    const member = parseSubagentGroupNotifyMember(raw)
    if (member === null) return null
    members.push(member)
  }
  return { groupId, delivery, dispatcher, resultFile, notifyId, members }
}

// ── 跨会话 send_to_session details 解析（只进 UI 来源标注，不进 LLM）────────────

/**
 * 跨会话 agent 文本 details（extension-protocol §3.2 八字段）：
 * 来源会话 id / label / agent 身份 / 目标会话 id / delivery 回执 id / 时间戳。
 * 与 content 同源同 entry，但不拼进正文——目标 agent 的模型上下文仍只有原样文本。
 */
export interface CrossSessionSendDetails {
  schemaVersion: 1
  kind: 'agent-cross-session-send'
  sourceSessionId: string
  sourceLabel?: string
  sourceKind: 'agent'
  targetSessionId: string
  deliveryId: string
  sentAt: string
}

/**
 * 防御性解析 customType:"session-manager:cross-session-send" 的 details。
 *
 * 消费方（UI SystemNotice 来源短语 / 测试）共用单点，避免各自读字段漂移；
 * schema 违规交由契约 assertDetails 投影收口：必需字段异常 → null（降级兜底行，
 * 不静默消失），可选 sourceLabel 非法 → 丢字段走短 id 回退。
 */
export function parseCrossSessionSendDetails(details: unknown): CrossSessionSendDetails | null {
  const accepted = acceptContractRecord(SESSION_MANAGER_CROSS_SEND_CONTRACT.schema, details)
  if (!accepted) return null
  if (accepted.schemaVersion !== 1 || accepted.kind !== 'agent-cross-session-send' || accepted.sourceKind !== 'agent') return null
  const sourceSessionId = asRecordString(accepted.sourceSessionId)
  const targetSessionId = asRecordString(accepted.targetSessionId)
  const deliveryId = asRecordString(accepted.deliveryId)
  const sentAt = asRecordString(accepted.sentAt)
  if (!sourceSessionId || !targetSessionId || !deliveryId || !sentAt) return null
  const sourceLabel = asRecordString(accepted.sourceLabel)
  return {
    schemaVersion: 1,
    kind: 'agent-cross-session-send',
    sourceSessionId,
    ...(sourceLabel !== null ? { sourceLabel } : {}),
    sourceKind: 'agent',
    targetSessionId,
    deliveryId,
    sentAt,
  }
}

// ── Flow-2 代码变更审查数据契约（FileChanges 通道）──────────────────
// 依据：docs/architecture/v3-specs/flow-2-code-review/spec.md（§S3 变更集聚合 + §状态机·变更集卡）
//      （v3 重建审计档案 wave-W11/W14 已随 .v3-audit/ 清理，需求追溯见 git 历史）
// 本契约只定义类型，runtime 解析方案见 ADR-0024，chat store 数据流由 flow-2 完整实施落地。

/**
 * 单个文件的变更状态。映射 pi 工具语义 + git A/M/D/U：
 * - write 新建文件 → added；覆盖既有文件 → modified
 * - edit 永远 → modified
 * - bash 驱动的删除/移动 → deleted（需 git 对账判定，见 ADR-0024）
 * - unmerged → git 冲突态
 *
 * 与 git.ts GitFileStatus 是两个词表、不共用：后者面向 git.status 全量派生视图，多
 * renamed/untracked 两值——file_changes 通道只消费 pi 工具语义面，不收 renamed/untracked。
 */
export type FileChangeStatus = 'added' | 'modified' | 'deleted' | 'unmerged'

/**
 * 单个文件的变更记录。挂在 assistant message 上（见 Message.fileChanges）。
 * filePath 为相对工作根的路径（pi write/edit 工具 args.path 已 resolveToCwd 归一）。
 * addLines/delLines 为可选：edit 工具可从 details.patch 解析；write 新文件无基线 diff，
 * bash 改动需 git 对账才有，故非必填。
 */
export interface FileChange {
  filePath: string
  status: FileChangeStatus
  addLines?: number
  delLines?: number
}

/**
 * 变更集卡 5 态状态机（flow-2 spec §状态机·变更集卡）。
 * accumulating：agent 仍在改，文件数实时增长（带 loading 指示）
 * ready：agent 完成回合，等待用户审查
 * partially-reviewed：部分文件已 accept/reject
 * resolved：全部处理完，变更集卡折叠
 * superseded：agent 又改了一轮，旧变更集折叠归档
 */
export type ChangeSetStatus = 'accumulating' | 'ready' | 'partially-reviewed' | 'resolved' | 'superseded'

/** 模型切换行数据（chat-flow-v2）：provider/modelId 是切换后的生效值，previous* 是切换前。
 *  切换来源（pi `model_select` 的 source）不在本数据：WS 帧契约未携带，来源归属已登记
 *  显式不做（要带须帧加字段并逐层透传）。 */
export interface ModelSwitchData {
  provider?: string
  modelId: string
  previousProvider?: string
  previousModelId?: string
}

export interface Message {
  id: string
  role: MessageRole
  /**
   * 消息内容。按 role 语义区分（ADR-0043）：
   * - user message → Segment[]（badge 载体，含 skill/file/mention 结构化片段）
   * - assistant message → string（流式 text_delta 热路径）
   * - system/custom message → string（提示文本）
   *
   * 消费纯文本时用 normalizeContent() 归一化（处理 string | Segment[] 联合类型）。
   */
  content: string | Segment[]
  status: MessageStatus
  toolCalls?: ToolCall[]
  thinking?: ThinkingBlock[]
  /** 有序内容块，记录 thinking/toolCall/text 的实际到达顺序 */
  contentBlocks?: ContentBlock[]
  /**
   * 正文块分块链表（chat-log perf-batch 枝）：单消息单正文块（正文住 `content`），流式期
   * delta 按偏移推入本链表、每批经 `joinBlockChunks` 单点 join 回写 `content`；`block_end` /
   * `message_end` 权威体落位后清除（正文直写，无链表）。
   */
  textChunks?: BlockChunks
  usage?: Usage
  timestamp: number
  /**
   * 该消息产出的结束时刻（epoch ms）；`timestamp` 是开始时刻。
   *
   * 只对 assistant message 有意义（唯一写侧）：
   * - live：终态收尾（message.complete / abort / error / 断连）当下写入
   * - reload：JSONL / get_entries 的 entry 时间戳（pi appendMessage 落在 message_end，
   *   即该消息产出结束；entry 时间戳不参与 reducer——由运行时历史链路回填，见
   *   runtime infra `session-entry-mapper.applyEntryEndTimes`；pi 行为锚点见
   *   docs/pi-semantics.json PS-37（agent-session.js message_end 落点，verifiedWith 以该登记为准））
   *
   * 用途 = turn 级聚合口径的时间轴右端（TurnMeta「已工作」时长/时刻区间）：没有它，
   * 单条 assistant 的 turn 会退化为 startedAt === endedAt（旧实现恒显「1s」）。
   * 缺失（旧历史帧/未收尾）时消费侧回退 `timestamp`，等价于修复前行为。
   */
  endedAt?: number
  /**
   * 该 assistant 消息的文本流已定稿（chat-flow-text-color D1）。
   *
   * 只对 live assistant 气泡有意义：pi 回合 =「assistant 消息 → 工具 → assistant 消息 → …」
   * 循环，live 气泡的 status 要到回合级 message.complete 才整体收尾（registry.ts
   * message.complete handler），期间早己写完的中间消息一直挂着 status:'streaming'——
   * 若 UI 颜色直接跟 status，长工具回合中已定稿正文会一直灰。本字段由
   * message.message_end（assistant role）当下写入，是「该消息文本不再增长」的确定性事
   * 实标记；status 不动（sealed guard isLastAssistantStreaming 依赖 streaming 态定位
   * 工具事件属主，提前翻 complete 会丢 tool_execution_* 帧）。
   *
   * 写入点唯一：core effects/finalized-rebuild.rebuildAssistantOnFinalize（registry
   * message.message_end assistant 分支调用——定稿权威重建与打标共用同一次定位）。定位 =
   * id 锚定优先：帧级 messageId 即 interpreter currentMessageId（runtime a-uuid，
   * event-adapter assistantTurnStart，与 live 气泡同一 id 空间，构造性可匹配；
   * chat-flow-consistency §6「D3 定位升级」裁决，wire 锚点见 protocol.ts
   * message.message_end 帧注），锚点缺失（旧 runtime / 异常帧）时回退末条 streaming
   * assistant 位置定位（升级前行为的兼容路径，pi 串行协议下即属主）。
   * reload 基线消息不设置（status 已是 complete，消费侧无需本字段）。
   */
  textFinalized?: boolean
  /**
   * 该 assistant 消息产生的文件变更集合（flow-2 FileChanges 通道）。
   * runtime 经 pi 工具事件解析后推送，变更集卡（W11 WP-L3-11）据此渲染。
   * 仅 assistant 消息有值；user/system 消息不设置。
   */
  fileChanges?: FileChange[]
  /** 是否被 abort 中断，仅 assistant 消息有值 */
  isInterrupted?: boolean
  /**
   * 消息级错误文本/标记（status:'error' 同源）。
   * - assistant turn：message.error / send.rejected 通道写入错误文本
   * - bash 消息：markBashError abortBash 失败兜底写入错误文本
 * 前端按值区分渲染（如 BashOutputBlock 消费 'timeout' 显示「超时」而非「已取消」——
 * 'timeout' 值的原写方 bash timer 收尾已随 dormant 契约删除，渲染兼容分支保留）。
   */
  error?: string
  /** 上下文压缩摘要（W07-C，message.compactionSummary） */
  compactionSummary?: CompactionSummary
  /** 模型切换行（chat-flow-v2）：模型真实变化时由 reducer 派生（首个 model_change 只是基线，
   *  同模型重复写入不出行）。渲染走 SystemNotice 横线分隔行族；回合进行中切换由分组层放进
   *  该回合内部，回合之间切换作静态分隔行。content 带 `previous → next` 的兜底文本。 */
  modelSwitch?: ModelSwitchData
  /** 分支摘要（W07-C，message.branchSummary） */
  branchSummary?: BranchSummary
  /** pi CustomMessage 的 customType（识别来源扩展，如 "subagent-bg-notify"）。
   *  来自 pi sendMessage 注入的 custom message，role 还原为 system。 */
  customType?: string
  /** pi CustomMessage 的 display 字段透传（ADR-0048）。
   *  pi 协议层是必填 boolean：false=隐藏不渲染，true=用区别于 user message 的样式渲染。
   *  taiji 只消费 false 分支，现役消费方 = core message-turns 分组管线：display===false 的
   *  完成通知（customType ∈ COMPLETE_NOTIFY_CUSTOM_TYPES）作 turn 边界触发器，其余
   *  display===false 消息在分组输入透明跳过（不产出渲染项）；true 与 undefined 在渲染上
   *  等价（ADR-0048 决策点 3 scope 只做过滤，未实现区别样式）。
   *  shared.Message 是聚合类型含非 custom 消息，故 optional——
   *  仅 false 隐藏，undefined/true 都显示（undefined 来自无 customType 的普通消息或旧数据）。 */
  display?: boolean
  /**
   * 交接指令行标记（chat-flow-consistency U9 / 特殊流程 S2）：该消息原是 user entry，
   * 内容逐字等于 HANDOFF_PROMPT_TEMPLATE（runtime handoff turn 的固定 prompt）→
   * reducer 派生段转为 system 提示行（「交接指令（内部）」），原文携带在 text 供悬停
   * 详情展示。live 帧与 reload 重放经同一转换点（convertMessageBody），识别恒一致。
   * 分组层据此作 turn 锚（其后 assistant 回合挂「交接文档」标签）。undefined = 普通消息。
   */
  handoffInstruction?: { text: string }
  /** Bash 执行结果（composer-bash-execute）。system 消息有值：实时经 message.bashResult
   *  effect 创建 system 消息，历史经 converter 还原为 system 消息，统一走 BashOutputBlock 渲染。
   *  与 toolCall 互斥（bash 不走工具链）。 */
  bashExecution?: BashExecutionData
  /**
   * 消息携带的图片（W5 提取）：user 消息 image part（pi UserMessage.content 的
   * ImageContent 块：base64 data + mimeType）。core apply-entry-convert 保字段写入
   *（extension sendMessage images 通道 / 手写 session 文件可达）；渲染消费待后续 wave。
   */
  images?: Array<{ data: string; mimeType: string }>
  /** pi CustomMessage details 原始字段（含 __gui__ 结构化渲染数据）。
   *  前端检测 details.__gui__ 路由到 GuiComponentRenderer。 */
  details?: Record<string, unknown>
  /**
   * pi session JSONL 中对应 entry 的 id（entry 树节点标识）。
   * 仅文件路径读取（session-history）时填充——RPC 路径（pi get_messages）不返回 entryId。
   * fork session 时用于在 pi 端定位截断点（runtime 按 piEntryId 在 JSONL 树回溯截断）。
   * 缺失时（在线重开的 session 走 RPC）fork 需 fallback 读 JSONL 按 timestamp 匹配。
   */
  piEntryId?: string
  /** 文件行序号（从 0 起）；仅文件确认或快照持久层消息携带，用于消费方按序号唯一接纳。 */
  ordinal?: number
  /**
   * live-only 消息标记（conversation-turn-attribution D4）：该消息在 pi session 文件中
   * 无对应 entry（如 stream_warn 非终结提示——pi 静默卡死健康警告 / busy 拒绝等，见
   * ADR-0078），重开 session 后不存在。写入点两处 = core effects registry 的
   * stream_warn handler 与 store.appendRespawnNotice（respawn 恢复提示条）；
   * 分组层据此归为 turn 内 notice（不切断 turn），
   * 不参与「live ≡ reload」等价性断言。
   */
  liveOnly?: boolean
}
