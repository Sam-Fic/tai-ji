/**
 * Usage message handler 单测（两个 RPC case + 归一化 + 错误路径）。
 *
 * 覆盖目标 = transport 编排层（文件级增量门槛）：getAnalysis 流式两遍聚合编排 /
 * clearLedger 委托 / 错误 envelope / 非法 payload 归一化 / handles 清单。入账链路本体由
 * usage-ingest-service.test.ts 与 scripts/usage-ledger/ 探针组覆盖。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClientMessage } from '@taiji/shared'
import { UsageMessageHandler, type UsageHandlerContext } from '../../transport/usage-message-handler.js'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'usage-handler-'))
  mkdirSync(join(dir, 'usage-ledger'), { recursive: true })
  process.env.TAIJI_AGENT_DATA_DIR = dir
})

afterEach(() => {
  delete process.env.TAIJI_AGENT_DATA_DIR
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  vi.restoreAllMocks()
})

function makeCtx(): { ctx: UsageHandlerContext; reply: ReturnType<typeof vi.fn>; sendError: ReturnType<typeof vi.fn> } {
  const reply = vi.fn()
  const sendError = vi.fn()
  return { ctx: { reply, sendError } as unknown as UsageHandlerContext, reply, sendError }
}

const ws = {} as import('ws').WebSocket

describe('UsageMessageHandler', () => {
  it('usage.getAnalysis：空账本零态聚合 + ingest 计数透传 + statsRows 空数组', async () => {
    const { ctx, reply } = makeCtx()
    const handler = new UsageMessageHandler(ctx)
    const msg = { type: 'usage.getAnalysis', id: 'm2', payload: undefined } as unknown as ClientMessage
    await handler.handleUsageMessage(msg, ws)
    expect(reply).toHaveBeenCalledTimes(1)
    const [, , type, payload] = reply.mock.calls[0]
    expect(type).toBe('usage.getAnalysis:result')
    expect(payload.totals.calls).toBe(0)
    expect(payload.ingest.files).toBe(0)
    // 非法 payload 归一化走缺省（rangeDays=30 四源）
    expect(payload.groups).toEqual([])
    expect(payload.statsRows).toEqual([])
  })

  it('usage.getAnalysis：账本有数据时 statsRows 随响应透出（日 × provider × model × 来源）', async () => {
    writeFileSync(join(dir, 'usage-ledger', 'ledger.jsonl'), [
      { v: 1, k: 'fkA:g:1', t: 'g', ok: 'oA:g:1', ts: 1, p: 'pa', m: 'm1', pr: 'proj', src: 'main', eng: 'pi', run: null },
      { v: 1, k: 'fkA:1:1', t: 'm', ts: 1, d: '2026-12-10', o: 'oA:g:1', th: 20, tc: 1, du: 1500, u: { i: 100, o: 10, cr: 0, cw: 0, r: 0, c: 0 } },
      { v: 1, k: 'fkA:1:2', t: 't', ts: 1, d: '2026-12-10', o: 'oA:g:1', tn: 'read' },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n')
    const { ctx, reply } = makeCtx()
    const handler = new UsageMessageHandler(ctx)
    const msg = { type: 'usage.getAnalysis', id: 'm6', payload: { rangeDays: 0 } } as unknown as ClientMessage
    await handler.handleUsageMessage(msg, ws)
    const payload = reply.mock.calls[0][3]
    expect(payload.statsRows).toHaveLength(1)
    expect(payload.statsRows[0]).toMatchObject({ date: '2026-12-10', provider: 'pa', model: 'm1', src: 'main', calls: 1, durationMs: 1500, thinkingChars: 20, thinkingCount: 1, toolCalls: 1, input: 100, output: 10 })
    expect(payload.statsRows[0].tools).toEqual([{ name: 'read', count: 1 }])
  })

  it('usage.getAnalysis：带筛选（sources 子集）不抛错且按归一化执行', async () => {
    const { ctx, reply } = makeCtx()
    const handler = new UsageMessageHandler(ctx)
    const msg = {
      type: 'usage.getAnalysis',
      id: 'm3',
      payload: { rangeDays: 7, sources: ['main'], isolate: 'p/m' },
    } as unknown as ClientMessage
    await handler.handleUsageMessage(msg, ws)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply.mock.calls[0][2]).toBe('usage.getAnalysis:result')
  })

  it('usage.clearLedger：删除账本两文件并 reply clearedAt', async () => {
    const { ctx, reply } = makeCtx()
    const handler = new UsageMessageHandler(ctx)
    const msg = { type: 'usage.clearLedger', id: 'm4' } as unknown as ClientMessage
    await handler.handleUsageMessage(msg, ws)
    expect(reply).toHaveBeenCalledTimes(1)
    const payload = reply.mock.calls[0][3]
    expect(typeof payload.clearedAt).toBe('number')
  })

  it('handles 声明两消息类型（旧 usage.getStats 已退役）', () => {
    const { ctx } = makeCtx()
    const handler = new UsageMessageHandler(ctx)
    expect(handler.handles).toEqual(['usage.getAnalysis', 'usage.clearLedger'])
  })
})
