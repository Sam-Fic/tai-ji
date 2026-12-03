/**
 * config.providerInstances.setEnabled 的 handler 收尾契约（provider-instances 开关表 R1）。
 *
 * 断言重点 = config.defaults 广播的来源：停用的是 default 承载实例且 service 重选出新默认
 * 时，newDefault 直接进广播（不读盘）；无重选时回落 getDefaultModel 兜底；service 拒绝时
 * 错误信封、零广播。
 *
 * configService 以闭包存储桩接（quota-call-refresh-config-message-handler.test.ts 同款形态）。
 */
import { describe, expect, it, vi } from 'vitest'
import type { WebSocket as WsType } from 'ws'
import type { ClientMessage, ServerMessage } from '@taiji/shared'
import type { SettingsHandlerContext } from '../settings-message-handler.js'
import { ProviderMessageHandler } from '../provider-message-handler.js'

const TEST_WS = {} as never as WsType

function mockCtx(setEnabledResult: unknown) {
  const broadcasts: ServerMessage[] = []
  const errors: Array<{ code: string; message: string }> = []
  const configService = {
    setProviderInstanceEnabled: vi.fn(async () => setEnabledResult),
    getDefaultModel: vi.fn(() => ({ provider: 'openai', modelId: 'gpt-fallback' })),
  }
  const ctx = {
    send: vi.fn(),
    sendError: vi.fn((_ws: unknown, code: string, message: string) => errors.push({ code, message })),
    reply: vi.fn(),
    broadcast: vi.fn((message: unknown) => broadcasts.push(message as ServerMessage)),
    nextPushId: vi.fn(() => 'push-1'),
    broadcastProviderList: vi.fn(),
    configService,
  }
  return { ctx: ctx as unknown as SettingsHandlerContext, broadcasts, errors, configService }
}

function setEnabledMessage(): ClientMessage {
  return {
    type: 'config.providerInstances.setEnabled',
    payload: { providerId: 'anthropic-2', enabled: false },
    id: 'm1',
  } as unknown as ClientMessage
}

describe('config.providerInstances.setEnabled 收尾广播', () => {
  it('service 返回 newDefault → config.defaults 广播该模型，不读盘', async () => {
    const { ctx, broadcasts, configService } = mockCtx({
      ok: true,
      id: 'anthropic-2',
      newDefault: { provider: 'anthropic-3', modelId: 'claude-fable-5' },
    })
    expect(await new ProviderMessageHandler(ctx).handle(setEnabledMessage(), TEST_WS)).toBe(true)
    expect(configService.setProviderInstanceEnabled).toHaveBeenCalledWith('anthropic-2', false)
    expect(configService.getDefaultModel).not.toHaveBeenCalled()
    expect(broadcasts).toEqual([
      { type: 'config.defaults', id: 'push-1', payload: { defaultModel: 'anthropic-3/claude-fable-5', source: 'provider-updated' } },
    ])
  })

  it('无重选（service 不带 newDefault）→ 回落 getDefaultModel 兜底并广播', async () => {
    const { ctx, broadcasts, configService } = mockCtx({ ok: true, id: 'anthropic-2' })
    await new ProviderMessageHandler(ctx).handle(setEnabledMessage(), TEST_WS)
    expect(configService.getDefaultModel).toHaveBeenCalledTimes(1)
    expect(broadcasts).toEqual([
      { type: 'config.defaults', id: 'push-1', payload: { defaultModel: 'openai/gpt-fallback', source: 'provider-updated' } },
    ])
  })

  it('service 拒绝 → 错误信封，零广播', async () => {
    const { ctx, broadcasts, errors } = mockCtx({ ok: false, code: 'instance_not_found', reason: '实例 "anthropic-2" 不存在' })
    await new ProviderMessageHandler(ctx).handle(setEnabledMessage(), TEST_WS)
    expect(errors).toHaveLength(1)
    expect(broadcasts).toHaveLength(0)
  })
})
