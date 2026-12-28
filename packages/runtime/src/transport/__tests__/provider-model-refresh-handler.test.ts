/**
 * ProviderMessageHandler「config.refreshProviderModels」路由与收尾单测（默认 mock 档）。
 * 断言：参数校验、成功 reply + broadcast + 仅向进程已运行的会话投递刷新命令、失败不广播不投递。
 */
import { describe, expect, it, vi } from 'vitest'
import type { WebSocket as WsType } from 'ws'
import type { ClientMessage, ProviderModelRefreshReply } from '@taiji/shared'
import { ProviderMessageHandler } from '../provider-message-handler.js'
import type { SettingsHandlerContext } from '../settings-message-handler.js'

const TEST_WS = {} as unknown as WsType

function makeCtx(result: ProviderModelRefreshReply) {
  const sendSystemCommand = vi.fn(async () => ({ kind: 'sent' as const }))
  const ctx = {
    reply: vi.fn(),
    sendError: vi.fn(),
    broadcastProviderList: vi.fn(),
    providersMutatedSync: undefined,
    nextPushId: vi.fn(() => 'push-1'),
    broadcast: vi.fn(),
    configService: {
      refreshProviderModels: vi.fn(async () => result),
    },
    sessionService: {
      getActiveSessionIds: vi.fn(() => ['running-sid', 'idle-sid']),
      getRpcClient: vi.fn((sid: string) => (sid === 'running-sid' ? { prompt: vi.fn() } : undefined)),
      sendSystemCommand,
    },
  }
  return { ctx: ctx as unknown as SettingsHandlerContext, raw: ctx, sendSystemCommand }
}

describe('config.refreshProviderModels handler', () => {
  it('空 providerId → invalid_payload sendError，不调 service', async () => {
    const { ctx, raw } = makeCtx({ providerId: '', success: true, modelCount: 0, addedCount: 0, addedIds: [] })
    const msg = { type: 'config.refreshProviderModels', id: 'm-1', payload: { providerId: '  ' } } as ClientMessage
    expect(await new ProviderMessageHandler(ctx).handle(msg, TEST_WS)).toBe(true)
    expect(raw.sendError).toHaveBeenCalledWith(TEST_WS, 'invalid_payload', expect.stringContaining('providerId'), 'm-1')
    expect(raw.configService.refreshProviderModels).not.toHaveBeenCalled()
    expect(raw.reply).not.toHaveBeenCalled()
  })

  it('成功 → 同名 reply 回执 + broadcastProviderList + 只对运行中会话投递 __taiji_refresh_models__', async () => {
    const replyPayload: ProviderModelRefreshReply = {
      providerId: 'deepseek-2', success: true, modelCount: 6, addedCount: 1, addedIds: ['new-m'], lastRefreshAt: 123456,
    }
    const { ctx, raw, sendSystemCommand } = makeCtx(replyPayload)
    const msg = { type: 'config.refreshProviderModels', id: 'm-2', payload: { providerId: 'deepseek-2' } } as ClientMessage
    // 事件驱动同步信号：旁路投递真正调用 sendSystemCommand 时 resolve（零轮询零 sleep）
    let notifyCalled!: () => void
    const calledSignal = new Promise<void>(r => { notifyCalled = r })
    sendSystemCommand.mockImplementation(async () => {
      notifyCalled()
      return { kind: 'sent' as const }
    })
    await new ProviderMessageHandler(ctx).handle(msg, TEST_WS)

    expect(raw.configService.refreshProviderModels).toHaveBeenCalledWith('deepseek-2')
    expect(raw.reply).toHaveBeenCalledWith(TEST_WS, 'm-2', 'config.refreshProviderModels', replyPayload)
    expect(raw.broadcastProviderList).toHaveBeenCalledTimes(1)
    await calledSignal
    expect(sendSystemCommand).toHaveBeenCalledWith('running-sid', '/__taiji_refresh_models__', '__taiji_refresh_models__')
    expect(raw.sessionService.getRpcClient).toHaveBeenCalledWith('idle-sid')
  })

  it('领域失败（success=false）→ 原样 reply 错误回执，不广播列表、不通知 pi 会话', async () => {
    const failPayload: ProviderModelRefreshReply = {
      providerId: 'deepseek', success: false, modelCount: 4, addedCount: 0, addedIds: [], lastRefreshAt: 999, error: 'HTTP 401',
    }
    const { ctx, raw, sendSystemCommand } = makeCtx(failPayload)
    const msg = { type: 'config.refreshProviderModels', id: 'm-3', payload: { providerId: 'deepseek' } } as ClientMessage
    await new ProviderMessageHandler(ctx).handle(msg, TEST_WS)
    expect(raw.reply).toHaveBeenCalledWith(TEST_WS, 'm-3', 'config.refreshProviderModels', failPayload)
    expect(raw.broadcastProviderList).not.toHaveBeenCalled()
    expect(sendSystemCommand).not.toHaveBeenCalled()
  })
})
