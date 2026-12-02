/**
 * 签发入口 clientUuid 形态校验单测（P-06-03 wave-2.5：runtime WS handler 边界 fail-closed，
 * shared isMessageClientUuid 单点谓词）。
 *
 * 覆盖四入口的拒绝面与放行面：
 * - session.editAndResend：畸形 clientUuid → invalid_payload，编排零调用（树操作/受理之前）
 * - delivery.submit：畸形 clientUuid → invalid_payload，受理入口零调用
 * - message.send：畸形 clientUuid → invalid_payload；缺省（undefined）放行（可选字段）
 * - session.writeSegments：entry.clientUuid 畸形 → invalid_payload；缺省放行（sidecar 可选键）；
 *   合法 u- 形态放行（R2-08 wave-4：放行面与拒绝面同测，闭合过拒变异体）
 *
 * 不覆盖：非 string / 空串等既有 invalid_payload 分支（各 handler 原有单测已锁）；
 * 查找入口（delivery.cancel/peek/edit/resync）与 targetId 不套谓词（ADR-0076 双 id 空间，
 * P-06-03 分析结论——内核收养 id m- 形态会误拒，无新校验即无回归面）。
 *
 * Mock 边界：SessionHandlerContext 窄替身（reply/sendError 捕获 + service 桩）；不触真实
 * 注册表与 pi。
 *
 * 运行：cd packages/runtime && npx vitest run src/transport/__tests__/session-message-handler-client-uuid.test.ts
 */
import { describe, it, expect, vi } from 'vitest'
import { SessionMessageHandler, type SessionHandlerContext } from '../session-message-handler.js'
import type { ClientMessage } from '@taiji/shared'

const SID = 'sess-client-uuid-guard'
const GOOD_UUID = 'u-aaaaaaa1-1111-4111-8111-111111111111'
const BAD_UUIDS = [
  '../etc/passwd',
  'u-',
  'u-XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX', // 大写 hex 非任何产生方输出
  'u-aaaaaaa1-1111-4111-8111-1111111111', // 35 位缺段
  'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', // 裸 uuid（session.create 幂等键空间，另一域）
  `u-${GOOD_UUID.slice(2)}-extra`, // 超长
]

interface ErrorFrame { // oe-exempt:20261201:test:测试替身数据形状（sendError 捕获帧的单文件局部形状，非架构契约）
  code: string
  message: string
  id?: string
  details?: Record<string, unknown>
}

type Errors = ErrorFrame[]

function makeHandler(service: Record<string, unknown>): { handler: SessionMessageHandler; errors: Errors; replies: { type: string; payload: Record<string, unknown> }[] } {
  const errors: Errors = []
  const replies: { type: string; payload: Record<string, unknown> }[] = []
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, _id: string | undefined, type: string, payload: Record<string, unknown>) => {
      replies.push({ type, payload })
    }),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string, details?: Record<string, unknown>) => {
      errors.push({ code, message, id, details })
    }),
    sessionService: service as unknown as SessionHandlerContext['sessionService'],
    deliveryRegistry: {},
  }
  return { handler: new SessionMessageHandler(ctx as unknown as SessionHandlerContext), errors, replies }
}

async function call(handler: SessionMessageHandler, m: ClientMessage): Promise<void> {
  await handler.handleSessionMessage(m, {} as never)
}

describe('签发入口 clientUuid 形态校验（P-06-03 wave-2.5）', () => {
  it('session.editAndResend：畸形形态全闭集 → invalid_payload，编排零调用', async () => {
    const editAndResend = vi.fn()
    for (const bad of BAD_UUIDS) {
      const { handler, errors } = makeHandler({ editAndResend })
      await call(handler, { type: 'session.editAndResend', id: 'm1', payload: { sessionId: SID, targetId: GOOD_UUID, content: 'E', clientUuid: bad } } as unknown as ClientMessage)
      expect(errors, bad).toHaveLength(1)
      expect(errors[0]?.code, bad).toBe('invalid_payload')
    }
    expect(editAndResend).not.toHaveBeenCalled()
  })

  it('delivery.submit：畸形形态全闭集 → invalid_payload，受理入口零调用', async () => {
    const sendMessage = vi.fn()
    for (const bad of BAD_UUIDS) {
      const { handler, errors } = makeHandler({ sendMessage })
      await call(handler, { type: 'delivery.submit', id: 'm1', payload: { sessionId: SID, content: 'E', clientUuid: bad } } as unknown as ClientMessage)
      expect(errors, bad).toHaveLength(1)
      expect(errors[0]?.code, bad).toBe('invalid_payload')
    }
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('message.send：畸形形态 → invalid_payload，受理入口零调用；缺省 clientUuid 放行', async () => {
    const sendMessage = vi.fn(async () => ({ blocked: false, receipt: { clientUuid: GOOD_UUID, state: 'queued', lane: 'direct' } }))
    for (const bad of BAD_UUIDS) {
      const { handler, errors } = makeHandler({ sendMessage })
      await call(handler, { type: 'message.send', id: 'm1', payload: { sessionId: SID, content: 'E', clientUuid: bad } } as unknown as ClientMessage)
      expect(errors, bad).toHaveLength(1)
      expect(errors[0]?.code, bad).toBe('invalid_payload')
    }
    // 可选字段：缺省 = undefined 放行（无 clientUuid 提交走内核收养发号，既有语义）
    const okHarness = makeHandler({ sendMessage })
    await call(okHarness.handler, { type: 'message.send', id: 'm2', payload: { sessionId: SID, content: 'E' } } as unknown as ClientMessage)
    expect(okHarness.errors).toHaveLength(0)
    expect(okHarness.replies).toHaveLength(1)
    expect(sendMessage).toHaveBeenCalledWith(SID, 'E', undefined, undefined)
  })

  it('session.writeSegments：entry.clientUuid 畸形 → invalid_payload；缺省键放行；合法 u- 形态放行', async () => {
    const writeSegmentsMetadata = vi.fn(async () => undefined)
    for (const bad of BAD_UUIDS) {
      const { handler, errors } = makeHandler({ writeSegmentsMetadata })
      await call(handler, { type: 'session.writeSegments', id: 'm1', payload: { sessionId: SID, entry: { clientUuid: bad, segments: [{ type: 'text', text: 'E' }], timestamp: 1 } } } as unknown as ClientMessage)
      expect(errors, bad).toHaveLength(1)
      expect(errors[0]?.code, bad).toBe('invalid_payload')
    }
    // defer flush 链条目无 clientUuid（可选键）→ 放行
    const okHarness = makeHandler({ writeSegmentsMetadata })
    await call(okHarness.handler, { type: 'session.writeSegments', id: 'm2', payload: { sessionId: SID, entry: { deferEntryId: 'q-1', segments: [], timestamp: 1 } } } as unknown as ClientMessage)
    expect(okHarness.errors).toHaveLength(0)
    expect(okHarness.replies).toHaveLength(1)
    // 合法 u- 形态放行（R2-08 wave-4：闭合「凡带 clientUuid 一律拒绝」的过拒变异体——
    // 放行面与拒绝面同测，判据行删改任一方向必红）
    const goodHarness = makeHandler({ writeSegmentsMetadata })
    await call(goodHarness.handler, { type: 'session.writeSegments', id: 'm3', payload: { sessionId: SID, entry: { clientUuid: GOOD_UUID, segments: [{ type: 'text', text: 'E' }], timestamp: 1 } } } as unknown as ClientMessage)
    expect(goodHarness.errors).toHaveLength(0)
    expect(goodHarness.replies).toHaveLength(1)
    expect(writeSegmentsMetadata).toHaveBeenCalledWith(SID, expect.objectContaining({ clientUuid: GOOD_UUID }))
  })
})
