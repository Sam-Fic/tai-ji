/**
 * skill-notice-publisher 的 clientUuid 标记提取口径（dmg-r1-16 回归）：
 * 发送侧把权威标记尾附在文本末尾（core useChat 经 shared markerLiteral），正文里的
 * 粘贴字面标记在前——提取取**末个**匹配，与 host-internals msg-id-mapper 的
 * extractClientUuid 同口径；取首个会把内联提示行锚到粘贴 uuid。
 */
import { describe, expect, it } from 'vitest'
import { publishSkillNotices } from '../skill-notice-publisher.js'
import type { SkillNotice } from '../skill-injector.js'
import type { IMessageBus } from '../../message-bus/message-bus.js'

const PASTED_UUID = '11111111-1111-4111-8111-111111111111'
const AUTH_UUID = '22222222-2222-4222-8222-222222222222'

const NOTICES: SkillNotice[] = [{ reason: 'skill_missing', skills: ['ghost'] }]

interface PublishedFrame { // oe-exempt:20261208:test:测试内 mock bus 发布帧捕获夹具形状（makeBus 与断言辅助函数共用）
  type: string
  payload?: { clientUuid?: string; details?: { clientUuid?: string } }
}

function makeBus(): { published: PublishedFrame[]; bus: IMessageBus } {
  const published: PublishedFrame[] = []
  const bus = {
    publish: (_sessionId: string, frame: PublishedFrame) => {
      published.push(frame)
    },
  } as unknown as IMessageBus
  return { published, bus }
}

function liveAndRecordClientUuids(published: PublishedFrame[]): { live?: string; record?: string } {
  return {
    live: published.find((frame) => frame.type === 'session.skillNotice')?.payload?.clientUuid,
    record: published.find((frame) => frame.type === 'message.notice')?.payload?.details?.clientUuid,
  }
}

describe('publishSkillNotices clientUuid 标记提取', () => {
  it('正文粘贴 u- 形态字面标记时，两条发布腿都锚定末个（权威尾附）标记', () => {
    const { published, bus } = makeBus()
    const sentText = `正文 <!--taiji:msg:u-${PASTED_UUID}-->\n<!--taiji:msg:${AUTH_UUID}-->`
    publishSkillNotices(bus, 's1', sentText, NOTICES)
    expect(liveAndRecordClientUuids(published)).toEqual({
      live: `u-${AUTH_UUID}`,
      record: `u-${AUTH_UUID}`,
    })
  })

  it('仅权威标记时与原口径一致（裸 uuid 归一为 u-<uuid>）', () => {
    const { published, bus } = makeBus()
    publishSkillNotices(bus, 's1', `正文\n<!--taiji:msg:${AUTH_UUID}-->`, NOTICES)
    expect(liveAndRecordClientUuids(published)).toEqual({
      live: `u-${AUTH_UUID}`,
      record: `u-${AUTH_UUID}`,
    })
  })

  it('无 uuid 标记时 clientUuid 缺省（无气泡可锚定）', () => {
    const { published, bus } = makeBus()
    publishSkillNotices(bus, 's1', '纯文本', NOTICES)
    expect(liveAndRecordClientUuids(published)).toEqual({ live: undefined, record: undefined })
    expect('clientUuid' in (published.find((frame) => frame.type === 'session.skillNotice')?.payload ?? {}))
      .toBe(false)
  })
})
