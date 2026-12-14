/**
 * B4 wire recordId→subagentId 双键过渡：renderer 帧读侧兼容（rename-execution-plan §B4
 * + §3.3）。三个 apply*Frame 纯分派函数直接驱动——旧载荷只带 recordId 时照常路由，
 * 新载荷只带 subagentId 时同路由（同写期双键同值）。
 */
import { describe, expect, it, vi } from 'vitest'
import { applyChunkFrame, applyDegradedFrame, applyDeltaFrame } from './subagent.js'

function makeCtx() {
  const chunkOps = {
    applyChunk: vi.fn(),
    seal: vi.fn(),
    requestState: vi.fn(),
    markDegraded: vi.fn(),
  }
  const ctx = {
    recordId: 'sa-1',
    virtualId: 'v-1',
    chunkOps,
    chatApplyDelta: vi.fn(),
    chatFinalizeStream: vi.fn(),
  }
  return { ctx, chunkOps }
}

type Ctx = Parameters<typeof applyChunkFrame>[1]

describe('subagent stream 帧读侧 — wire recordId→subagentId 双键兼容（B4）', () => {
  it('chunk 帧旧键 recordId → 路由 chunkOps.applyChunk（旧 runtime 帧可读，§3.3 wire 历史回归）', () => {
    const { ctx, chunkOps } = makeCtx()
    applyChunkFrame({ type: 'subagent.stream_chunk', payload: { recordId: 'sa-1', msgSeq: 1, deltaSeq: 0, delta: 'x' } }, ctx as Ctx)
    expect(chunkOps.applyChunk).toHaveBeenCalledWith('v-1', 'sa-1', 1, 0, 'x')
  })

  it('chunk 帧新键 subagentId → 同路由', () => {
    const { ctx, chunkOps } = makeCtx()
    applyChunkFrame({ type: 'subagent.stream_chunk', payload: { subagentId: 'sa-1', msgSeq: 2, deltaSeq: 1, delta: 'y' } }, ctx as Ctx)
    expect(chunkOps.applyChunk).toHaveBeenCalledWith('v-1', 'sa-1', 2, 1, 'y')
  })

  it('delta 清除帧旧键 recordId → 置定稿水位 + 收尾流实体', () => {
    const { ctx, chunkOps } = makeCtx()
    applyDeltaFrame({ type: 'subagent.stream_delta', payload: { recordId: 'sa-1', lines: undefined, msgSeq: 3 } }, ctx as Ctx)
    expect(chunkOps.seal).toHaveBeenCalledWith('v-1', 'sa-1', 3)
    expect(ctx.chatFinalizeStream).toHaveBeenCalledWith('v-1')
  })

  it('degraded 帧旧键 recordId → markDegraded（DC-8 一次性降级信号可读）', () => {
    const { ctx, chunkOps } = makeCtx()
    applyDegradedFrame({ type: 'session.subagentStreamDegraded', payload: { sessionId: 'main', recordId: 'sa-1' } }, ctx as Ctx)
    expect(chunkOps.markDegraded).toHaveBeenCalledWith('v-1', 'sa-1')
  })

  it('两键均不匹配 → 忽略（归属过滤不变）', () => {
    const { ctx, chunkOps } = makeCtx()
    applyChunkFrame({ type: 'subagent.stream_chunk', payload: { subagentId: 'sa-other', recordId: 'sa-other' } }, ctx as Ctx)
    expect(chunkOps.applyChunk).not.toHaveBeenCalled()
  })
})
