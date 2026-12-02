/**
 * session.editAndResend handler 的 outcome→reply/envelope 映射单测（P-07-7 wave-1 部分修复：
 * handler 层映射面补 case——原覆盖缺口由 seam 探针 c07-handler-seam 实证形态，本套件把该
 * 形态落成 vitest 单测进回归线；不进 acceptance 表）。
 *
 * 覆盖：
 * - invalid_payload（四必填字段校验）
 * - edit_resend_unsupported（sessionService 转发缺席防御分支）
 * - 成功臂：reply submit 映射（frameStateOf/frameLaneOf、isCommand 透传）+ segments 快照登记
 * - 领域失败臂七码（busy / no-mapping / extension-missing / nav-failed / pi-reclaimed /
 *   workflow-running / content-blocked）reply 透传 + reason 短句（P-05-04）
 * - envelope 三码：message_blocked（hook 否决）/ delivery_unsupported（内核未接线）/
 *   edit_resend_failed（编排抛错兜底）
 *
 * Mock 边界：SessionHandlerContext 窄替身（reply/sendError 捕获 + sessionService.editAndResend
 * 可控桩）；不触真实注册表与 pi（segments 登记用 attachSegments spy）。
 *
 * 运行：cd packages/runtime && npx vitest run src/transport/__tests__/session-message-handler-edit-resend.test.ts
 */
import { describe, it, expect, vi } from 'vitest'
import { SessionMessageHandler, type SessionHandlerContext } from '../session-message-handler.js'
import type { ClientMessage } from '@taiji/shared'
import type { EditResendOutcome } from '../../services/session/edit-resend-orchestrator.js'

const SID = 'sess-edit-resend-handler'
const TARGET = 'u-44444444-4444-4444-8444-444444444444'
const DRAFT_UUID = 'u-55555555-5555-4555-8555-555555555555'

interface Harness { // oe-exempt:20261201:test:测试 harness 参数包（单文件局部，非架构契约）
  handler: SessionMessageHandler
  replies: { id: string | undefined; type: string; payload: Record<string, unknown> }[]
  errors: { code: string; message: string; id?: string; details?: Record<string, unknown> }[]
  editAndResend: ReturnType<typeof vi.fn>
  attachSegments: ReturnType<typeof vi.fn>
}

function makeHarness(outcome?: EditResendOutcome | Error): Harness {
  const replies: Harness['replies'] = []
  const errors: Harness['errors'] = []
  const editAndResend = vi.fn(async (): Promise<EditResendOutcome> => {
    if (outcome instanceof Error) throw outcome
    return outcome ?? { ok: true, receipt: { clientUuid: DRAFT_UUID, state: 'queued', lane: 'direct' } }
  })
  const attachSegments = vi.fn()
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
      replies.push({ id, type, payload })
    }),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string, details?: Record<string, unknown>) => {
      errors.push({ code, message, id, details })
    }),
    sessionService: { editAndResend } as unknown as SessionHandlerContext['sessionService'],
    deliveryRegistry: { attachSegments },
    nextPushId: vi.fn(() => 'push-1'),
    broadcastSessionList: vi.fn(),
    broadcast: vi.fn(),
  }
  const handler = new SessionMessageHandler(ctx as unknown as SessionHandlerContext)
  return { handler, replies, errors, editAndResend, attachSegments }
}

function msg(payload: Record<string, unknown>, id = 'req-1'): ClientMessage {
  return { type: 'session.editAndResend', payload, id } as unknown as ClientMessage
}

const WS = {} as never
const BASE_PAYLOAD = { sessionId: SID, targetId: TARGET, content: '编辑后的文本', clientUuid: DRAFT_UUID }

async function runEdit(h: Harness, payload: Record<string, unknown> = BASE_PAYLOAD): Promise<void> {
  await h.handler.handleSessionMessage(msg(payload), WS)
}

describe('session.editAndResend handler：payload 校验与装配防御', () => {
  it('缺必填字段（content 空）→ invalid_payload envelope，编排零调用', async () => {
    const h = makeHarness()
    await runEdit(h, { ...BASE_PAYLOAD, content: '' })
    expect(h.replies).toHaveLength(0)
    expect(h.errors).toHaveLength(1)
    expect(h.errors[0]?.code).toBe('invalid_payload')
    expect(h.editAndResend).not.toHaveBeenCalled()
  })

  it('sessionService.editAndResend 缺席（最小 mock 装配）→ edit_resend_unsupported envelope', async () => {
    const h = makeHarness()
    ;(h.handler as unknown as { ctx: SessionHandlerContext }).ctx.sessionService.editAndResend = undefined
    await runEdit(h)
    expect(h.replies).toHaveLength(0)
    expect(h.errors).toHaveLength(1)
    expect(h.errors[0]?.code).toBe('edit_resend_unsupported')
  })
})

describe('成功臂映射', () => {
  it('ok:true → reply edited:true + submit（frameStateOf/frameLaneOf 映射）+ segments 快照登记', async () => {
    const h = makeHarness({ ok: true, receipt: { clientUuid: DRAFT_UUID, state: 'queued', lane: 'direct' } })
    const segments = [{ type: 'text', text: '编辑后的文本' }]
    await runEdit(h, { ...BASE_PAYLOAD, segments })
    expect(h.errors).toHaveLength(0)
    expect(h.replies).toHaveLength(1)
    expect(h.replies[0]?.type).toBe('session.editAndResend')
    expect(h.replies[0]?.payload).toEqual({
      sessionId: SID,
      edited: true,
      submit: { clientUuid: DRAFT_UUID, state: 'queued', lane: 'direct' },
    })
    expect(h.attachSegments).toHaveBeenCalledWith(SID, DRAFT_UUID, segments)
  })

  it('isCommand 回执透传；segments 缺省零登记', async () => {
    const h = makeHarness({ ok: true, receipt: { clientUuid: DRAFT_UUID, state: 'in-flight', lane: 'steer', isCommand: true } })
    await runEdit(h)
    expect(h.replies[0]?.payload).toEqual({
      sessionId: SID,
      edited: true,
      submit: { clientUuid: DRAFT_UUID, state: 'in-flight', lane: 'steer', isCommand: true },
    })
    expect(h.attachSegments).not.toHaveBeenCalled()
  })
})

describe('领域失败臂（七码 reply + reason 透传）', () => {
  const cases: Array<{ error: string; reason: string }> = [
    { error: 'busy', reason: 'session busy (occupancy)' },
    { error: 'no-mapping', reason: 'target not on active chain' },
    { error: 'extension-missing', reason: 'nav command outcome: extension-missing' },
    { error: 'nav-failed', reason: 'verify: target still on active chain' },
    { error: 'pi-reclaimed', reason: 'ensureActive failed' },
    { error: 'workflow-running', reason: 'session has a running workflow' },
    { error: 'content-blocked', reason: 'edited text starts with "/" (command form rejected)' },
  ]
  for (const { error, reason } of cases) {
    it(`${error} → reply edited:false（领域回执不走 envelope），reason 透传`, async () => {
      const h = makeHarness({ ok: false, error: error as never, reason })
      await runEdit(h)
      expect(h.errors).toHaveLength(0)
      expect(h.replies).toHaveLength(1)
      expect(h.replies[0]?.type).toBe('session.editAndResend')
      expect(h.replies[0]?.payload).toEqual({ sessionId: SID, edited: false, error, reason })
    })
  }
})

describe('envelope 三码（runtime 内部标记码翻译）', () => {
  it("blocked → message_blocked envelope（hook 否决，dispatcher 已广播错误气泡）", async () => {
    const h = makeHarness({ ok: false, error: 'blocked', reason: 'blocked by plugin hook' })
    await runEdit(h)
    expect(h.replies).toHaveLength(0)
    expect(h.errors).toHaveLength(1)
    expect(h.errors[0]?.code).toBe('message_blocked')
  })

  it('kernel-unwired → delivery_unsupported envelope（组合根异常形态）', async () => {
    const h = makeHarness({ ok: false, error: 'kernel-unwired', reason: 'delivery registry unwired' })
    await runEdit(h)
    expect(h.replies).toHaveLength(0)
    expect(h.errors).toHaveLength(1)
    expect(h.errors[0]?.code).toBe('delivery_unsupported')
  })

  it('编排 throw → edit_resend_failed envelope（reportFailure 兜底）', async () => {
    const h = makeHarness(new Error('probe: orchestrator threw'))
    await runEdit(h)
    expect(h.replies).toHaveLength(0)
    expect(h.errors).toHaveLength(1)
    expect(h.errors[0]?.code).toBe('edit_resend_failed')
  })
})

