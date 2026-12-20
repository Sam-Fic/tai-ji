/**
 * `message.notice` 记录帧的投影（chat-log T-b2，api.md「协议帧」表 message.notice 行 /
 * 记录种类登记表 notice 行 / 对账表各提示行）。
 *
 * 背景：taiji 自产提示行原来以三种形态存在——core 直插 liveOnly system 消息
 * （stream_warn / 停止 / 截断 / 崩溃恢复横幅）、renderer 会话内存态（skillNotice）、
 * transient feed（forkNotice）。三者重同步后都不可得（靠 ring 回放碰运气或直接消失）。
 * 新设计把它们统一为 runtime 产的 `notice` 记录：随 `records` 回放与快照元数据收敛，
 * 投影按 seq 折叠、key 幂等（api.md 帧表语义）。
 *
 * 本模块是 notice 记录的投影单点（effects/registry 只留接线，complete-streaming /
 * finalized-rebuild 同款拆出先例）。幂等键 = 记录 key（`n-<uuid>`）直接作消息 id——
 * 重复投递（seq-gap 回放 / 重连重叠段）命中同 id 即 no-op，不产生第二行。
 *
 * 投影范围（本段）：pi-respawn / turn-stopped / turn-truncated / stream-warn 四类的
 * core 侧直插点在本段删除，改由本模块投影。mobile-action 由同一投影单点承载，
 * mobile 壳仅在 notice.append 成功回执后喂入记录帧；请求在途与失败不直插。
 */
import type { Message } from '@taiji/shared'
import { PI_RESPAWN_NOTICE_CUSTOM_TYPE, SKILL_NOTICE_CUSTOM_TYPE, SKILL_NOTICE_REASONS, type SkillNoticeReasonKind } from '@taiji/shared'
import type { MessageEffectHandler } from '../effect-types'
import { readString, readDetail, readStringArray } from '../readers'
import { commitMessages } from '../mutations'
import { chatNoticeText, type ChatNoticeKey } from './notice-text'
import { hasNaturalTurnEnd } from './complete-streaming'

/** notice kind → 提示行文案键（turn-truncated 按 details.stopReason 二次分流，见下方）。 */
const NOTICE_TEXT_KEYS: Partial<Record<string, ChatNoticeKey>> = {
  'turn-stopped': 'stoppedBeforeStart',
}

/**
 * turn-stopped 的投影守卫（原 complete-streaming 停止提示行的实体判定，随插入点迁移而来）：
 * 本回合已有 assistant **产出**（占位气泡不算——见 turnHasAssistantOutput）或已见非 abort
 * 终态 → 不投影。判定读消费方分区事实，故留在投影侧而非记录侧。
 *
 * [fix-chat-duplicate-msg 2026-11-30] 判定从「有 assistant 气泡」收紧为「有 assistant 产出」：
 * pi 1.0.0 的 streamAssistantResponse 在 abort 早于流 start 时仍 emit message_start{finalMessage}
 * （`if (!addedPartial)` 分支，docs/pi-semantics.json PS-110；dist/agent-loop.js:316-319，
 * 既有锚点 docs/chat-log/fact-check.parts/A.md L20）——占位气泡恒被创建，旧判据使
 * 「dispatching 窗口点停止」的「已停止：回复尚未开始」行结构性不可达（R3 真机红）。占位
 * （content 空 + 无 toolCalls/thinking/contentBlocks）不等于「回复已开始产出」，按提示行
 * 文案语义不应挡投影。快照 / records 回放两侧同一判据（entry 折叠出的空 assistant 同样放行）。
 */
export function shouldProjectTurnStopped(sid: string, prev: Message[]): boolean {
  if (hasNaturalTurnEnd(sid)) return false
  return !turnHasAssistantOutput(prev)
}

/**
 * 本回合（自尾向首扫到最近 user 为止）的 assistant 是否已有**产出**：
 * content 非空（string 非空 / Segment[] 非空）/ toolCalls 非空 / thinking 非空 /
 * contentBlocks 非空任一命中即真。纯占位气泡（message_start 建、无任何内容）为假。
 */
function messageHasOutput(m: Message): boolean {
  const content = m.content
  const hasContent = typeof content === 'string' ? content.length > 0 : Array.isArray(content) && content.length > 0
  if (hasContent) return true
  return (m.toolCalls?.length ?? 0) > 0 || (m.thinking?.length ?? 0) > 0 || (m.contentBlocks?.length ?? 0) > 0
}

function turnHasAssistantOutput(prev: Message[]): boolean {
  for (let i = prev.length - 1; i >= 0; i -= 1) {
    const m = prev[i]!
    if (m.role === 'user') return false
    if (m.role !== 'assistant') continue
    if (messageHasOutput(m)) return true
  }
  return false
}

/**
 * notice 记录 → system 提示行消息（未登记投影的 kind 返 undefined = 只入日志不投影）。
 *
 * 形态与既有 system 提示行一致（role:'system' / status:'complete' / 客户端时钟）：
 * live 投影与重放投影同构（同 id 同内容），「记录化后 live ≡ reload」对提示行成立。
 */
function systemNotice(key: string, content: string): Message {
  return { id: key, role: 'system', content, status: 'complete', timestamp: Date.now() }
}

function piRespawnNotice(key: string, payload: Record<string, unknown>, text: string | undefined): Message {
  // 恢复横幅：customType 分支由 ui SystemNotice → RespawnNoticeBar 渲染（文案与重试
  // 按钮在 ui locale，core 不持 i18n）；content 是 customType 解析失败时的兜底原文。
  return {
    id: key,
    role: 'system',
    customType: PI_RESPAWN_NOTICE_CUSTOM_TYPE,
    content: text ?? '会话引擎已从崩溃中恢复',
    details: { variant: readString(payload, 'variant') ?? 'restored' },
    display: true,
    status: 'complete',
    timestamp: Date.now(),
  }
}

function turnNotice(
  kind: 'turn-stopped' | 'turn-truncated',
  key: string,
  detail: Record<string, unknown> | undefined,
  text: string | undefined,
): Message {
  const stopReason = detail === undefined ? undefined : readString(detail, 'stopReason')
  const noticeKey: ChatNoticeKey = kind === 'turn-stopped'
    ? 'stoppedBeforeStart'
    : stopReason === 'content_filter' ? 'truncatedContentFilter' : 'truncatedMaxTokens'
  return systemNotice(key, text ?? chatNoticeText(noticeKey))
}

function mobileActionNotice(key: string, text: string | undefined): Message | undefined {
  if (text === undefined) return undefined
  return systemNotice(key, text)
}

function skillNotice(
  key: string,
  text: string | undefined,
  detail: Record<string, unknown> | undefined,
): Message | undefined {
  // skill 注入提示（filelog-verify：内联行渲染源从 renderer 会话内存态迁到记录投影）。
  // 原消费方 useSkillNoticeStream 的分区是「每次组件挂载新建的实例态 Map」——skill 帧恒
  // 发在 delivery 受理段（乐观气泡上屏前后），恰落 MessageStream 卸载/重挂窗口内时写入
  // 丢失，切回 / 重连后分区也不回放。记录层 key 幂等 + 随快照收敛，投影后内联行天然
  // 具备重同步可得性（T-b2「记录化后切回 / 重连可得」的本枝完成面）。
  // display:false = 不走 systemNotice 通面，渲染唯一入口是 renderer 的 SkillNoticeInline
  // 专用分支（按 details 组装 i18n 文案，core 不持此文案）；畸形 reason 丢弃不投影。
  // 锚字段 messageId（消息域重构：锚 = runtime 受理生成的 messageId，与气泡 id 同源；
  // 旧 clientUuid 字段只读兼容读——L1 起 publisher 的字段值已是 marker 提取的 messageId，
  // 仅字段名未随协议 DTO 改名落地）。
  const reason = detail === undefined ? undefined : readString(detail, 'reason')
  if (reason === undefined || !SKILL_NOTICE_REASONS.includes(reason as SkillNoticeReasonKind)) return undefined
  const skills = detail === undefined ? [] : (readStringArray(detail, 'skills') ?? [])
  const anchorMessageId = detail === undefined ? undefined : readString(detail, 'messageId') ?? readString(detail, 'clientUuid')
  return {
    id: key,
    role: 'system',
    customType: SKILL_NOTICE_CUSTOM_TYPE,
    content: text ?? '',
    details: { reason, skills, ...(anchorMessageId !== undefined ? { messageId: anchorMessageId } : {}) },
    display: false,
    status: 'complete',
    timestamp: Date.now(),
  }
}

export function noticeMessageFromRecord(kind: string, key: string, payload: Record<string, unknown>): Message | undefined {
  const text = readString(payload, 'text')
  const details = readDetail(payload, 'details')
  const detail = typeof details === 'object' ? details : undefined
  switch (kind) {
    case 'pi-respawn': return piRespawnNotice(key, payload, text)
    case 'turn-stopped':
    case 'turn-truncated': return turnNotice(kind, key, detail, text)
    case 'stream-warn': return systemNotice(key, text ?? '长时间无响应')
    case 'mobile-action': return mobileActionNotice(key, text)
    case 'skill': return skillNotice(key, text, detail)
    default: return undefined
  }
}

/** `message.notice` 记录帧投影（registry 表接线；未登记投影的 kind 静默 no-op）。 */
export const noticeRecordEffect: MessageEffectHandler = (ctx, sid, payload) => {
  const key = readString(payload, 'key')
  const kind = readString(payload, 'kind')
  // key / kind 缺失 = 畸形记录帧（构造侧必填）——丢弃不投影（记录侧已 warn 过）。
  if (key === undefined || kind === undefined) return
  const prev = ctx.messages.value.get(sid)?.value ?? []
  // key 幂等：同 id 已在分区（重复投递 / 回放重叠段）→ no-op。
  if (prev.some((m) => m.id === key)) return
  if (kind === 'turn-stopped' && !shouldProjectTurnStopped(sid, prev)) return
  const message = noticeMessageFromRecord(kind, key, payload)
  if (message === undefined) return
  commitMessages(ctx.messages, sid, [...prev, message])
}

export { NOTICE_TEXT_KEYS }
