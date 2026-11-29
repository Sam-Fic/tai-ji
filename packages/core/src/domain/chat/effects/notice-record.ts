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
 * core 侧直插点在本段删除，改由本模块投影。其余 kind（stream-error / skill / fork /
 * compacting-reason / mobile-action）本段只记录不投影——它们的消费方在 renderer /
 * mobile 壳（本段禁改领地），投影随壳侧迁移落地；记录已在 runtime 日志，重同步可达。
 */
import type { Message } from '@taiji/shared'
import { PI_RESPAWN_NOTICE_CUSTOM_TYPE } from '@taiji/shared'
import type { MessageEffectHandler } from '../effect-types'
import { readString, readDetail } from '../readers'
import { commitMessages } from '../mutations'
import { chatNoticeText, type ChatNoticeKey } from './notice-text'
import { hasNaturalTurnEnd, turnHasAssistantBubble } from './complete-streaming'

/** notice kind → 提示行文案键（turn-truncated 按 details.stopReason 二次分流，见下方）。 */
const NOTICE_TEXT_KEYS: Partial<Record<string, ChatNoticeKey>> = {
  'turn-stopped': 'stoppedBeforeStart',
}

/**
 * turn-stopped 的投影守卫（原 complete-streaming 停止提示行的实体判定，随插入点迁移而来）：
 * 本回合已有 assistant 气泡（回复已开始产出）或已见非 abort 终态 → 不投影。
 * 判定读消费方分区事实（runtime 无从判定），故留在投影侧而非记录侧。
 */
function shouldProjectTurnStopped(sid: string, prev: Message[]): boolean {
  if (hasNaturalTurnEnd(sid)) return false
  return !turnHasAssistantBubble(prev)
}

/**
 * notice 记录 → system 提示行消息（未登记投影的 kind 返 undefined = 只入日志不投影）。
 *
 * 形态与既有 system 提示行一致（role:'system' / status:'complete' / 客户端时钟）：
 * live 投影与重放投影同构（同 id 同内容），「记录化后 live ≡ reload」对提示行成立。
 */
function noticeMessage(kind: string, key: string, payload: Record<string, unknown>): Message | undefined {
  const text = readString(payload, 'text')
  const details = readDetail(payload, 'details')
  const stopReason = typeof details === 'object' ? readString(details, 'stopReason') : undefined
  switch (kind) {
    case 'pi-respawn': {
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
    case 'turn-stopped':
    case 'turn-truncated': {
      const noticeKey: ChatNoticeKey = kind === 'turn-stopped'
        ? 'stoppedBeforeStart'
        : stopReason === 'content_filter' ? 'truncatedContentFilter' : 'truncatedMaxTokens'
      return {
        id: key,
        role: 'system',
        content: text ?? chatNoticeText(noticeKey),
        status: 'complete',
        timestamp: Date.now(),
      }
    }
    case 'stream-warn':
      return {
        id: key,
        role: 'system',
        content: text ?? '长时间无响应',
        status: 'complete',
        timestamp: Date.now(),
      }
    default:
      return undefined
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
  const message = noticeMessage(kind, key, payload)
  if (message === undefined) return
  commitMessages(ctx.messages, sid, [...prev, message])
}

export { NOTICE_TEXT_KEYS }
