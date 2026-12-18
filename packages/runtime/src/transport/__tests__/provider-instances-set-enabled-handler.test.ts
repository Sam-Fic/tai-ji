/**
 * ProviderMessageHandler 的 provider-instances 契约：setEnabled 收尾广播（开关表 R1）+
 * getProviders reply 的实例降级态字段（R6）。
 *
 * setEnabled 断言重点 = config.defaults 广播的来源：停用的是 default 承载实例且 service 重选出新默认
 * 时，newDefault 直接进广播（不读盘）；无重选时回落 getDefaultModel 兜底；service 拒绝时
 * 错误信封、零广播。
 *
 * configService 以闭包存储桩接（smart-context-config-message-handler.test.ts 同款形态；
 * quota-call-refresh set 段已同批并入该文件）。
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

// ── config.getProviders reply 的实例降级态字段（provider-instances 设计 R6）──────────
// 设置页损坏提示的数据源：instancesCorrupted（布尔标记，既有）+ instancesCorruption（定位信息：
// 文件路径 + 原因 + 恢复指引）。只读替身未实现定位信息查询时字段缺席，设置页回落通用文案。

describe('config.getProviders reply 携带实例降级态字段', () => {
  type Corruption = { path: string; kind: 'corrupt'; reason: string; recovery: string }
  const CORRUPTION: Corruption = {
    path: '/data/provider-instances.json',
    kind: 'corrupt',
    reason: 'schema 不符（instances[0] enabled must be a boolean）',
    recovery: '修正该文件的内容；修复后无需重启',
  }

  function getProvidersCtx(degraded: boolean, corruptionQuery: 'present' | 'absent' = 'present') {
    const replies: Array<{ type: string; payload: Record<string, unknown> }> = []
    const configService = {
      listProviders: vi.fn(() => []),
      getScopedModels: vi.fn(() => []),
      isModelsStoreCorrupted: vi.fn(() => false),
      isInstancesStoreCorrupted: vi.fn(() => degraded),
      ...(corruptionQuery === 'present'
        ? { instancesStoreCorruption: vi.fn((): Corruption | null => (degraded ? CORRUPTION : null)) }
        : {}),
    }
    const ctx = {
      send: vi.fn(),
      sendError: vi.fn(),
      reply: vi.fn((_ws: unknown, _id: string, type: string, payload: unknown) => replies.push({ type, payload: payload as Record<string, unknown> })),
      broadcast: vi.fn(),
      nextPushId: vi.fn(() => 'push-1'),
      broadcastProviderList: vi.fn(),
      configService,
      modelService: {},
    }
    return { ctx: ctx as unknown as SettingsHandlerContext, replies }
  }

  const getProvidersMessage = (): ClientMessage => ({ type: 'config.getProviders', id: 'm1' } as unknown as ClientMessage)

  it('降级态 → 标记置位 + 定位信息（路径 / 原因 / 恢复指引）', async () => {
    const { ctx, replies } = getProvidersCtx(true)
    expect(await new ProviderMessageHandler(ctx).handle(getProvidersMessage(), TEST_WS)).toBe(true)
    expect(replies).toHaveLength(1)
    expect(replies[0].type).toBe('config.providers')
    expect(replies[0].payload).toMatchObject({ instancesCorrupted: true, instancesCorruption: CORRUPTION })
  })

  it('正常态 → 标记复位，定位信息字段不出现', async () => {
    const { ctx, replies } = getProvidersCtx(false)
    await new ProviderMessageHandler(ctx).handle(getProvidersMessage(), TEST_WS)
    expect(replies[0].payload).toMatchObject({ instancesCorrupted: false })
    expect(replies[0].payload.instancesCorruption).toBeUndefined()
  })

  it('只读替身未实现定位信息查询 → 只有布尔标记（可选成员降级，不抛）', async () => {
    const { ctx, replies } = getProvidersCtx(true, 'absent')
    await new ProviderMessageHandler(ctx).handle(getProvidersMessage(), TEST_WS)
    expect(replies[0].payload).toMatchObject({ instancesCorrupted: true })
    expect(replies[0].payload.instancesCorruption).toBeUndefined()
  })
})
