/**
 * B4 wire recordId→subagentId 双键过渡回归（rename-execution-plan §B4 + §3.3）：
 *
 * 1. 双键一致性（写侧）：SubagentTee 发布的 subagent.stream_chunk、EventInterpreter
 *    发布的 subagent.stream_delta、SubagentMirrorHub 发布的 session.subagentStreamDegraded
 *    三路同时携带 subagentId（新权威键）与 recordId（旧键），两键同值同源；
 * 2. 读侧兼容（读侧）：subagent.setModel / session.getSubagentStreamState 旧载荷只带
 *    recordId 时 handler 正常解析；两键不一致取 subagentId（新键权威，`subagentId ??
 *    recordId` 判据显式钉住——攻击视角二 S4）。
 *
 * 运行：cd packages/runtime && npx vitest run test/subagent-wire-dualkey.test.ts
 */
import { describe, expect, it, vi } from 'vitest'
import type { ServerMessage } from '@taiji/shared'
import { SubagentTee } from '../src/infra/subagent-control/subagent-tee.js'
import { SubagentMessageHandler } from '../src/transport/subagent-message-handler.js'
import { SessionMessageHandler } from '../src/transport/session-message-handler.js'
import { EventInterpreter } from '../src/services/session/event-interpreter.js'
import { SubagentMirrorHub } from '../src/infra/subagent-control/mirror.js'
import type { ClientMessage } from '@taiji/shared'

// ══════════ 写侧：SubagentTee 双键一致性 ══════════
describe('SubagentTee — subagent.stream_chunk 双键同写（B4 写侧一致性）', () => {
  it('chunk 帧同时携带 subagentId + recordId 且两键同值', () => {
    const published: ServerMessage[] = []
    const tee = new SubagentTee({
      mainSessionId: 'main-1',
      recordId: 'sa-dual',
      publish: (_sessionId, msg) => {
        published.push(msg)
      },
    })
    const line = JSON.stringify({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'he' },
    })
    tee.feed(Buffer.from(`${line}\n`))
    const chunk = published.find((m) => m.type === 'subagent.stream_chunk')
    expect(chunk).toBeDefined()
    const payload = chunk!.payload as Record<string, unknown>
    expect(payload.subagentId).toBe('sa-dual')
    expect(payload.recordId).toBe('sa-dual')
    expect(payload.subagentId).toBe(payload.recordId)
  })
})

// ══════════ 读侧：subagent.setModel 双键读兼容 ══════════
function msg(type: string, payload: Record<string, unknown>, id = 'm1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}

function makeHandler() {
  const cap = { replies: [] as Array<Record<string, unknown>>, errors: [] as Array<Record<string, unknown>> }
  const gateway = {
    setModel: vi.fn().mockResolvedValue({ kind: 'effective' }),
    resolveSessionId: vi.fn((_target: { recordId?: string; runId?: string }) => 's1'),
  }
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: unknown) => {
      cap.replies.push({ id, type, payload } as Record<string, unknown>)
    }),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string, details?: Record<string, unknown>) => {
      cap.errors.push({ id, code, message, details } as Record<string, unknown>)
    }),
    modelSwitchGateway: gateway,
  }
  const handler = new SubagentMessageHandler(ctx as unknown as ConstructorParameters<typeof SubagentMessageHandler>[0])
  return { cap, gateway, handler }
}

const WS = {} as never

type Published = { sid: string; msg: ServerMessage }

/** 镜像帧编码（writer 同款形态；与 mirror.test.ts encodeFrame 同构，本文件自带零共享）。 */
function encodeFrame(recordId: string, seq: number, line: string): string {
  return `${JSON.stringify({ v: 1, recordId, seq, b64: Buffer.from(line, 'utf8').toString('base64') })}\n`
}

function piLine(event: Record<string, unknown>): string {
  return JSON.stringify(event)
}

describe('subagent.setModel — wire recordId→subagentId 双键读兼容（B4 读侧）', () => {
  it('旧载荷只带 recordId → 读侧兼容（chat 目标解析为该值，§3.3 wire 历史回归）', async () => {
    const { cap, gateway, handler } = makeHandler()
    await handler.handleSubagentMessage(msg('subagent.setModel', { recordId: 'sa-old', provider: 'openai', modelId: 'gpt' }), WS)
    expect(gateway.setModel).toHaveBeenCalledWith(expect.objectContaining({ recordId: 'sa-old', provider: 'openai', modelId: 'gpt' }))
    expect(cap.errors).toHaveLength(0)
    expect(cap.replies).toHaveLength(1)
  })

  it('新载荷只带 subagentId → 新键权威直读（错误信封路径经 resolveSessionId 解析）', async () => {
    const { cap, gateway, handler } = makeHandler()
    gateway.setModel.mockRejectedValueOnce(new Error('switch failed'))
    await handler.handleSubagentMessage(msg('subagent.setModel', { subagentId: 'sa-new', provider: 'openai', modelId: 'gpt' }), WS)
    expect(gateway.setModel).toHaveBeenCalledWith(expect.objectContaining({ recordId: 'sa-new' }))
    // 错误信封 sessionId 解析按取合后目标（recordId 形入参，gateway 端口不随双键过渡）
    expect(gateway.resolveSessionId).toHaveBeenCalledWith({ recordId: 'sa-new' })
    expect(cap.errors[0]).toMatchObject({ code: 'subagent_model_switch_failed' })
  })

  it('subagentId 与 runId 双给 → 畸形帧 invalid_payload（二选一判定对两键取合后进行）', async () => {
    const { cap, gateway, handler } = makeHandler()
    await handler.handleSubagentMessage(msg('subagent.setModel', { subagentId: 'sa-1', runId: 'wf-1', provider: 'openai', modelId: 'gpt' }), WS)
    expect(gateway.setModel).not.toHaveBeenCalled()
    expect(cap.errors[0]).toMatchObject({ code: 'invalid_payload' })
  })

  it('两键不一致 → 取 subagentId（新键权威，recordId 仅旧读兼容）', async () => {
    const { gateway, handler } = makeHandler()
    await handler.handleSubagentMessage(msg('subagent.setModel', { subagentId: 'sa-new', recordId: 'sa-old', provider: 'openai', modelId: 'gpt' }), WS)
    // 读侧判据 = `subagentId ?? recordId`（transport/subagent-message-handler.ts:66）——
    // 双写期两键恒同值，不一致帧只能来自写侧漂移；取新键并把漂移显式钉住。
    expect(gateway.setModel).toHaveBeenCalledWith(expect.objectContaining({ recordId: 'sa-new' }))
  })
})

// ══════════ 读侧：session.getSubagentStreamState 双键取谁（B4 读侧第二判定位） ══════════
describe('session.getSubagentStreamState — 双键不一致取 subagentId（session-message-handler 读侧）', () => {
  function makeSessionHandler() {
    const replies: Array<Record<string, unknown>> = []
    const sessionService = { getSubagentStreamState: vi.fn(() => ({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })) }
    const ctx = {
      reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: unknown) => {
        replies.push({ id, type, payload } as Record<string, unknown>)
      }),
      sendError: vi.fn(),
      sessionService,
    }
    const handler = new SessionMessageHandler(ctx as unknown as ConstructorParameters<typeof SessionMessageHandler>[0])
    return { sessionService, handler }
  }

  it('两键不一致 → 取 subagentId（`subagentId ?? recordId`，session-message-handler 读侧判据）', async () => {
    const { sessionService, handler } = makeSessionHandler()
    await handler.handleSessionMessage(
      msg('session.getSubagentStreamState', { sessionId: 'main-1', subagentId: 'sa-new', recordId: 'sa-old' }),
      WS,
    )
    expect(sessionService.getSubagentStreamState).toHaveBeenCalledWith('main-1', 'sa-new')
  })

  it('旧载荷只带 recordId → 读兼容（同款取合后判据兜底）', async () => {
    const { sessionService, handler } = makeSessionHandler()
    await handler.handleSessionMessage(
      msg('session.getSubagentStreamState', { sessionId: 'main-1', recordId: 'sa-old' }),
      WS,
    )
    expect(sessionService.getSubagentStreamState).toHaveBeenCalledWith('main-1', 'sa-old')
  })
})

// ══════════ 写侧：stream_delta / subagentStreamDegraded 双写断言（chunk 帧之外的另两路） ══════════
const MAIN_SID = 'main-dualkey'
const REC_ID = 'sa-delta-dual'

describe('EventInterpreter — subagent.stream_delta 双键同写（B4 写侧第二路）', () => {
  it('stream_delta 帧同时携带 subagentId + recordId 且两键同值', () => {
    const sent: ServerMessage[] = []
    const interpreter = new EventInterpreter(MAIN_SID, { send: (frame) => sent.push(frame) })
    interpreter.interpret([
      { kind: 'subagent-stream', sessionId: MAIN_SID, recordId: REC_ID, lines: ['delta line'] } as never,
    ])
    const delta = sent.find((m) => m.type === 'subagent.stream_delta')
    expect(delta).toBeDefined()
    const payload = delta!.payload as Record<string, unknown>
    expect(payload.subagentId).toBe(REC_ID)
    expect(payload.recordId).toBe(REC_ID)
    expect(payload.subagentId).toBe(payload.recordId)
  })
})

describe('SubagentMirrorHub — session.subagentStreamDegraded 双键同写（B4 写侧第三路）', () => {
  it('降级广播帧同时携带 subagentId + recordId 且两键同值', () => {
    const published: Published[] = []
    const hub = new SubagentMirrorHub({
      publish: (sid, frame) => published.push({ sid, msg: frame }),
      createLog: () => ({ write: () => {}, end: () => {} }),
      warn: () => {},
    })
    hub.openChannel('ch-dual', MAIN_SID)
    // 首帧 seq=1（writer 从 0 起步）→ seq 不连续判定 → markDegraded → 降级广播
    hub.ingestBytes('ch-dual', Buffer.from(encodeFrame(REC_ID, 1, piLine({ type: 'message_update' })), 'utf8'))
    const degraded = published.find((p) => p.msg.type === 'session.subagentStreamDegraded')
    expect(degraded).toBeDefined()
    const payload = degraded!.msg.payload as Record<string, unknown>
    expect(payload.subagentId).toBe(REC_ID)
    expect(payload.recordId).toBe(REC_ID)
    expect(payload.subagentId).toBe(payload.recordId)
  })
})
