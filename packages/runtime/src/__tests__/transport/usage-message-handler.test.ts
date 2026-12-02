/**
 * Usage message handler 单测（三个 RPC case + 归一化 + 错误路径）。
 *
 * 覆盖目标 = transport 编排层（文件级增量门槛）：getStats 委托 / getAnalysis 流式两遍
 * 聚合编排 / clearLedger 委托 / 错误 envelope / 非法 payload 归一化。入账链路本体由
 * usage-ingest-service.test.ts 与 scripts/usage-ledger/ 探针组覆盖。
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClientMessage } from '@taiji/shared'
import { UsageMessageHandler, type UsageHandlerContext } from '../../transport/usage-message-handler.js'
import type { UsageStatsService } from '../../services/usage/usage-stats-service.js'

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
  const usageStatsService = {
    getStats: vi.fn(async () => ({ scannedAt: 1, sessionCount: 0, rows: [], skippedLines: 0, failedFiles: [] })),
  } as unknown as UsageStatsService
  return { ctx: { reply, sendError, usageStatsService } as unknown as UsageHandlerContext, reply, sendError }
}

const ws = {} as import('ws').WebSocket

describe('UsageMessageHandler', () => {
  it('usage.getStats：委托 service 并 reply 结果', async () => {
    const { ctx, reply } = makeCtx()
    const handler = new UsageMessageHandler(ctx)
    const msg = { type: 'usage.getStats', id: 'm1' } as unknown as ClientMessage
    await handler.handleUsageMessage(msg, ws)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply.mock.calls[0][2]).toBe('usage.getStats:result')
  })

  it('usage.getAnalysis：空账本零态聚合 + ingest 计数透传', async () => {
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

  it('getStats 内部异常 → sendError envelope（不崩）', async () => {
    const { ctx, sendError } = makeCtx()
    vi.mocked(ctx.usageStatsService.getStats).mockRejectedValueOnce(new Error('boom'))
    const handler = new UsageMessageHandler(ctx)
    const msg = { type: 'usage.getStats', id: 'm5' } as unknown as ClientMessage
    await handler.handleUsageMessage(msg, ws)
    expect(sendError).toHaveBeenCalledTimes(1)
    expect(sendError.mock.calls[0][1]).toBe('usage_scan_failed')
  })

  it('handles 声明三消息类型', () => {
    const { ctx } = makeCtx()
    const handler = new UsageMessageHandler(ctx)
    expect(handler.handles).toEqual(['usage.getStats', 'usage.getAnalysis', 'usage.clearLedger'])
  })
})
