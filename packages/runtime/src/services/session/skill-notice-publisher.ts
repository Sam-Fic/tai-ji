/**
 * skillNotice 广播编排共享函数（adversarial-review-fixes A2 D-A2-2 提取）。
 *
 * 原为 MessageDispatcher 私有方法（composer-multi-skill-injection D6/D8，三入口
 * 共用）；A2 给 subagentAction（session-records.ts）与 deliverText
 * （session-delivery-registry.ts）两个新挂载点同款复用，提取为本模块——注入器本体
 * 保持「只产出 notices 不发消息」（skill-injector.ts 类注释契约），广播编排收敛于此。
 *
 * 时机契约（调用方必须遵守）：发送成功（client.prompt/steer/followUp await 无异常）
 * 之后才调用——提示描述的注入形态此时才成立；发送失败路径不发（用户可见错误已由
 * 各自的错误通路覆盖）。
 */
import { MESSAGE_MARKER_PREFIX, MESSAGE_MARKER_SUFFIX, buildNoticeFrame, extractMessageId } from '@taiji/shared'
import type { SkillNotice } from './skill-injector.js'
import type { IMessageBus } from '../message-bus/message-bus.js'

/**
 * 气泡锚 id 从发送文本提取：权威标记尾附在文本末尾，正文可能粘贴字面标记——取**末个**
 * 标记（共享常量定位末次出现，extractMessageId 解析，认新形态与 legacy `u-`）;
 * 无标记 → 回退调用方传入锚（字段可空，消费方按可空消费）。
 */
function lastMarkerMessageId(text: string): string | null {
  const end = text.lastIndexOf(MESSAGE_MARKER_SUFFIX)
  if (end < 0) return null
  const start = text.lastIndexOf(MESSAGE_MARKER_PREFIX, end)
  if (start < 0) return null
  return extractMessageId(text.slice(start, end + MESSAGE_MARKER_SUFFIX.length))
}

/**
 * 逐条定向发布 skill 注入提示（session.skillNotice，payload 契约见 protocol.ts）。
 * notices 为空 no-op；bus 为 null/undefined（晚期注入前 / 测试未装配）同样 no-op——
 * 与 SessionRecordsDeps「getMessageBus 未注入时 null → 广播 no-op」语义同构。
 */
export function publishSkillNotices(
  bus: IMessageBus | null | undefined,
  sessionId: string,
  sentText: string,
  notices: SkillNotice[],
  afterOrdinal?: number,
  anchorClientUuid?: string,
): void {
  if (notices.length === 0) return
  const clientUuid = lastMarkerMessageId(sentText) ?? anchorClientUuid
  for (const notice of notices) {
    bus?.publish(sessionId, {
      type: 'session.skillNotice',
      payload: {
        sessionId,
        ...(clientUuid !== undefined ? { clientUuid } : {}),
        reason: notice.reason,
        skills: notice.skills,
      },
    })
    // [chat-log T-b2] skill 注入提示行记录化（api.md 登记表 notice 行 / 对账表
    // SkillNoticeInline 行）：内联行渲染源 = 本条 notice 记录投影（core notice-子代理 →
    // skill-notice 系统消息，随快照收敛、key 幂等）；live session.skillNotice 帧保留只驱动
    // toast（失效类禁静默），不再承载内联行数据。
    bus?.publish(sessionId, buildNoticeFrame(sessionId, {
      kind: 'skill',
      details: {
        reason: notice.reason,
        skills: notice.skills,
        ...(clientUuid !== undefined ? { clientUuid } : {}),
      },
      ...(afterOrdinal !== undefined ? { afterOrdinal } : {}),
    }))
  }
}
