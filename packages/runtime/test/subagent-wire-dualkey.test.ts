/**
 * B4 wire recordId→subagentId 双键过渡回归（rename-execution-plan §B4 + §3.3）：
 *
 * 1. 双键一致性（写侧）：SubagentTee 发布的 subagent.stream_chunk 同时携带
 *    subagentId（新权威键）与 recordId（旧键），两键同值同源；
 * 2. 读侧兼容（读侧）：subagent.setModel 旧载荷只带 recordId 时 handler 正常解析
 *    （新 renderer / 旧 runtime 版本错配窗口内的旧帧旧请求可读）。
 *
 * 运行：cd packages/runtime && npx vitest run test/subagent-wire-dualkey.test.ts
 */
import { describe, expect, it, vi } from 'vitest'
import type { ServerMessage } from '@taiji/shared'
import { SubagentTee } from '../src/infra/subagent-control/subagent-tee.js'
import { SubagentMessageHandler } from '../src/transport/subagent-message-handler.js'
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
})
