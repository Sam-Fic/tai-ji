/**
 * pi-respawn-notice / skill-notice 两个 system-notice 通道的身份常量与词表——
 * 自 message.ts 拆出（max-lines 纪律），经 message.ts 转发导出保持既有 import 路径不变。
 */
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

// —— notice-display 判别/解析家族随 max-lines 拆分迁入（asDetailsRecord 单源在 ./details-record.ts；
// Message 形参为 type-only 反向引用 ./message，无运行时循环）——

import { SUBAGENT_DIRECTIVE_CUSTOM_TYPE, systemNoticeOf } from "@zhushanwen/extension-protocol"
import { asDetailsRecord } from "./details-record"
import type { Message } from "./message"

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
 * 定向消息数据——live 广播（subagent.directive payload 去掉 sessionId）与 reload 聊天流
 * 消息项（custom system message 的 content + details）的公共字段。两链路共用
 * parseSubagentDirective 单点解析，live ≡ reload 字段一致性构造性成立（关键规则 9）。
 */
export interface SubagentDirectiveData { // oe-exempt:20261224:framework:SDK 契约接口——跨包协议载体（定向消息 live/reload 双链路），接口先立、单实现常态
  subagentId: string
  slug: string
  /** 方向：'user' = 用户 → subagent（本期唯一方向，extension details.direction 同源） */
  direction: 'user'
  /** 定向文本原文（custom_message entry 的 content） */
  text: string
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
