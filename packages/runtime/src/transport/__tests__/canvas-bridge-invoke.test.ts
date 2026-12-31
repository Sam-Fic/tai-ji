/**
 * CanvasMessageHandler.invokeCanvasCall（Host Bridge canvas.call 入口）文件级补测：
 * 畸形守卫 / 正常分派透传 / 领域错误折叠 / 未分类异常收口。
 */
import { describe, it, expect, vi } from 'vitest'
import { CanvasMessageHandler, type CanvasHandlerContext } from '../canvas-message-handler.js'
import { CanvasDomainError } from '../../services/canvas/canvas-foundation.js'

function makeCtx(overrides: Record<string, unknown> = {}) {
  const canvasService = {
    readState: vi.fn().mockReturnValue({ id: 'c1', nodes: [] }),
    listCanvases: vi.fn().mockReturnValue([]),
    mutate: vi.fn(async () => ({ ok: true, canvasId: 'c1' })),
    getBoundSessions: vi.fn().mockReturnValue([]),
    ...overrides,
  }
  const ctx = {
    canvasService,
    sessionService: { getRpcClient: vi.fn().mockReturnValue(undefined) },
    sendExtensionUiResponse: vi.fn().mockReturnValue(true),
    sendError: vi.fn(),
    reply: vi.fn(),
    broadcast: vi.fn(),
    nextPushId: vi.fn().mockReturnValue('p-1'),
  }
  return { ctx: ctx as unknown as CanvasHandlerContext, canvasService, rawCtx: ctx }
}

describe('invokeCanvasCall', () => {
  it('畸形 params（非对象 / 词表外 action / params 形状不符）→ invalid_params malformedReply，不触碰服务', async () => {
    const { ctx, canvasService, rawCtx } = makeCtx()
    const h = new CanvasMessageHandler(ctx)
    for (const bad of [null, 42, { action: 'not-in-vocab', params: {} }, { action: 'read', params: 'bad' }]) {
      const r = (await h.invokeCanvasCall('s-1', bad)) as { ok: boolean; error: { code: string } }
      expect(r.ok).toBe(false)
      expect(r.error.code).toBe('invalid_params')
    }
    expect(canvasService.readState).not.toHaveBeenCalled()
    expect(rawCtx.sendExtensionUiResponse).not.toHaveBeenCalled()
  })

  it('合法 list/read → 直接返回 dispatch 结果（不经 marker select 写回）', async () => {
    const { ctx, rawCtx } = makeCtx()
    const h = new CanvasMessageHandler(ctx)
    const listR = await h.invokeCanvasCall('s-1', { action: 'list', params: {} })
    expect(Array.isArray(listR)).toBe(true)
    const readR = (await h.invokeCanvasCall('s-1', { action: 'read', params: { canvasId: 'c1' } })) as { id: string }
    expect(readR.id).toBe('c1')
    expect(rawCtx.sendExtensionUiResponse).not.toHaveBeenCalled()
  })

  it('分派抛 CanvasDomainError → 折叠 {ok:false, error: detail}（detail 携带领域码）', async () => {
    const detail = { code: 'canvas_not_found', message: 'canvas c-x 不存在', recover: 'list first' }
    const { ctx } = makeCtx({
      readState: vi.fn(() => { throw new CanvasDomainError(detail as never) }),
    })
    const h = new CanvasMessageHandler(ctx)
    const r = (await h.invokeCanvasCall('s-1', { action: 'read', params: { canvasId: 'c-x' } })) as {
      ok: boolean
      error: { code: string; message: string }
    }
    expect(r.ok).toBe(false)
    expect(r.error.code).toBe('canvas_not_found')
    expect(r.error.message).toContain('c-x')
  })

  it('分派抛未分类异常 → console.error 留痕 + 返回 {ok:false, error: invalid_params} 不向上抛', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { ctx } = makeCtx({
      listCanvases: vi.fn(() => { throw new Error('disk EIO') }),
    })
    const h = new CanvasMessageHandler(ctx)
    try {
      const r = (await h.invokeCanvasCall('s-1', { action: 'list', params: {} })) as { ok: boolean; error: { code: string; message: string } }
      expect(r.ok).toBe(false)
      expect(r.error.code).toBe('invalid_params')
      expect(r.error.message).toContain('disk EIO')
      expect(spy).toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })
})
