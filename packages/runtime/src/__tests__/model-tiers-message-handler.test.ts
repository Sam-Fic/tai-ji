// src/__tests__/model-tiers-message-handler.test.ts
//
// 档位域 message handler 单测（model-tiers 五消息编排层）：reply/broadcast 通道选择、
// 校验失败错误信封（不落盘不广播）、store 抛错转信封、bus 未注入广播缺席显形。
//
// 分层判据（TEST-STRATEGY）：本文件是 mock 型纯逻辑——store 模块整体 vi.mock（零真文件
// 系统、零 env 依赖）；真文件系统断言（落盘/零写入/损坏读回）归 scripts/model-tiers-probe
// 探针层（B7/B18，mkdtemp 自建自删），不回流单测层。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClientMessage, ModelTiersView } from '@taiji/shared'
import type { WebSocket as WsType } from 'ws'

vi.mock('../services/model-tiers/model-tiers-store.js', () => ({
  readSessionModelTiersView: vi.fn(),
  readGlobalModelTiersView: vi.fn(),
  setSessionModelTiers: vi.fn(),
  setGlobalModelTiers: vi.fn(),
  clearSessionModelTiers: vi.fn(),
}))

import {
  ModelTiersConfigMessageHandler,
  ModelTiersSessionMessageHandler,
} from '../transport/model-tiers-message-handler.js'
import * as store from '../services/model-tiers/model-tiers-store.js'

/** handler 形参类型（三条消息的 Extract 联合）——测试消息字面量按它收窄，不经 ClientMessage 宽联合。 */
type SessionMsg = Parameters<ModelTiersSessionMessageHandler['handle']>[0]
type ConfigMsg = Parameters<ModelTiersConfigMessageHandler['handle']>[0]

const mocked = vi.mocked(store)

const ws = {} as WsType

function okView(overrides: Partial<ModelTiersView> = {}): ModelTiersView {
  return {
    status: 'ok',
    source: 'session',
    tiers: [{ id: 'fast', model: 'mockllm/mock-fast', thinkingLevel: 'medium' }],
    path: '/tmp/tiers.json',
    ...overrides,
  }
}

function makeSessionCtx() {
  const reply = vi.fn()
  const sendError = vi.fn()
  const publish = vi.fn()
  const nextPushId = vi.fn(() => 'push-1')
  const ctx = { reply, sendError, nextPushId, messageBus: { publish } } as never
  return { ctx, reply, sendError, publish, nextPushId }
}

function makeConfigCtx() {
  const reply = vi.fn()
  const sendError = vi.fn()
  const broadcast = vi.fn()
  const nextPushId = vi.fn(() => 'push-1')
  const ctx = { reply, sendError, broadcast, nextPushId } as never
  return { ctx, reply, sendError, broadcast }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('ModelTiersSessionMessageHandler（session 覆盖表三 RPC）', () => {
  it('getModelTiers：reply session.modelTiers { sessionId, view }（读回三态 view 原样透传）', async () => {
    const view = okView()
    mocked.readSessionModelTiersView.mockReturnValue(view)
    const { ctx, reply, publish } = makeSessionCtx()
    const handler = new ModelTiersSessionMessageHandler(ctx as never)
    const msg = { type: 'session.getModelTiers', id: 'm1', payload: { sessionId: 's1' } } satisfies SessionMsg
    await handler.handle(msg, ws)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply.mock.calls[0].slice(1)).toEqual(['m1', 'session.modelTiers', { sessionId: 's1', view }])
    // 读 RPC 不广播
    expect(publish).not.toHaveBeenCalled()
  })

  it('setModelTiers 成功：reply + bus.publish（带 sid 帧走 IMessageBus.publish，payload 带 sessionId）', async () => {
    const view = okView()
    mocked.setSessionModelTiers.mockReturnValue({ ok: true, view })
    const { ctx, reply, publish } = makeSessionCtx()
    const handler = new ModelTiersSessionMessageHandler(ctx as never)
    const msg = {
      type: 'session.setModelTiers',
      id: 'm2',
      payload: { sessionId: 's1', tiers: [{ id: 'fast', model: 'mockllm/mock-fast' }] },
    } satisfies SessionMsg
    await handler.handle(msg, ws)
    expect(mocked.setSessionModelTiers).toHaveBeenCalledWith('s1', [{ id: 'fast', model: 'mockllm/mock-fast' }])
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply.mock.calls[0][2]).toBe('session.modelTiers')
    expect(publish).toHaveBeenCalledTimes(1)
    const [sid, message] = publish.mock.calls[0]
    expect(sid).toBe('s1')
    expect(message).toMatchObject({ type: 'session.modelTiers', id: 'push-1', payload: { sessionId: 's1', view } })
  })

  it('setModelTiers 校验失败：sendError 信封逐条列原因 + 零 reply 零广播（B7 零写入语义）', async () => {
    mocked.setSessionModelTiers.mockReturnValue({ ok: false, errors: ['tiers[0].id "Bad" must match ...', 'tiers[1] duplicated'] })
    const { ctx, reply, sendError, publish } = makeSessionCtx()
    const handler = new ModelTiersSessionMessageHandler(ctx as never)
    const msg = {
      type: 'session.setModelTiers',
      id: 'm3',
      payload: { sessionId: 's1', tiers: [] },
    } satisfies SessionMsg
    await handler.handle(msg, ws)
    expect(sendError).toHaveBeenCalledTimes(1)
    const [wsArg, code, message, id, details] = sendError.mock.calls[0]
    expect(code).toBe('set_model_tiers_failed')
    expect(message).toContain('tiers[0].id')
    expect(message).toContain('；')
    expect(id).toBe('m3')
    expect(details).toEqual({ sessionId: 's1' })
    expect(reply).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
  })

  it('setModelTiers store 抛错（锁冲突/IO）：转错误信封 + 零广播', async () => {
    mocked.setSessionModelTiers.mockImplementation(() => {
      throw new Error('lock conflict')
    })
    const { ctx, sendError, publish } = makeSessionCtx()
    const handler = new ModelTiersSessionMessageHandler(ctx as never)
    const msg = {
      type: 'session.setModelTiers',
      id: 'm4',
      payload: { sessionId: 's1', tiers: [] },
    } satisfies SessionMsg
    await handler.handle(msg, ws)
    expect(sendError).toHaveBeenCalledTimes(1)
    expect(sendError.mock.calls[0][1]).toBe('set_model_tiers_failed')
    expect(sendError.mock.calls[0][2]).toContain('lock conflict')
    expect(publish).not.toHaveBeenCalled()
  })

  it('clearModelTiers：reply + publish（幂等回读 view 原样透传）', async () => {
    const view = okView({ source: 'global', tiers: [] })
    mocked.clearSessionModelTiers.mockReturnValue(view)
    const { ctx, reply, publish } = makeSessionCtx()
    const handler = new ModelTiersSessionMessageHandler(ctx as never)
    const msg = { type: 'session.clearModelTiers', id: 'm5', payload: { sessionId: 's1' } } satisfies SessionMsg
    await handler.handle(msg, ws)
    expect(mocked.clearSessionModelTiers).toHaveBeenCalledWith('s1')
    expect(reply.mock.calls[0][3]).toEqual({ sessionId: 's1', view })
    expect(publish).toHaveBeenCalledTimes(1)
  })

  it('messageBus 未注入（最小 mock 装配）：广播缺席显形 warn，reply 不受影响', async () => {
    const view = okView()
    mocked.setSessionModelTiers.mockReturnValue({ ok: true, view })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const reply = vi.fn()
    const sendError = vi.fn()
    const nextPushId = vi.fn(() => 'push-1')
    const ctx = { reply, sendError, nextPushId, messageBus: undefined } as never
    const handler = new ModelTiersSessionMessageHandler(ctx)
    const msg = {
      type: 'session.setModelTiers',
      id: 'm6',
      payload: { sessionId: 's1', tiers: [] },
    } satisfies SessionMsg
    await handler.handle(msg, ws)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('message bus not wired')
    warn.mockRestore()
  })
})

describe('ModelTiersConfigMessageHandler（config 全局默认表两 RPC）', () => {
  it('getModelTiers：reply config.modelTiers { view }（只读全局表，不带 sessionId）', async () => {
    const view = okView({ source: 'global', status: 'ok', path: '/tmp/global.json' })
    mocked.readGlobalModelTiersView.mockReturnValue(view)
    const { ctx, reply, broadcast } = makeConfigCtx()
    const handler = new ModelTiersConfigMessageHandler(ctx as never)
    const msg = { type: 'config.getModelTiers', id: 'c1', payload: {} } satisfies ConfigMsg
    await handler.handle(msg, ws)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply.mock.calls[0].slice(1)).toEqual(['c1', 'config.modelTiers', { view }])
    expect(broadcast).not.toHaveBeenCalled()
  })

  it('setModelTiers 成功：reply + ctx.broadcast（无 sid 全局帧，retry-rules 样板）', async () => {
    const view = okView({ source: 'global', path: '/tmp/global.json' })
    mocked.setGlobalModelTiers.mockReturnValue({ ok: true, view })
    const { ctx, reply, broadcast } = makeConfigCtx()
    const handler = new ModelTiersConfigMessageHandler(ctx as never)
    const msg = {
      type: 'config.setModelTiers',
      id: 'c2',
      payload: { tiers: [{ id: 'fast', model: 'mockllm/mock-fast' }] },
    } satisfies ConfigMsg
    await handler.handle(msg, ws)
    expect(mocked.setGlobalModelTiers).toHaveBeenCalledWith([{ id: 'fast', model: 'mockllm/mock-fast' }])
    expect(reply).toHaveBeenCalledTimes(1)
    expect(broadcast).toHaveBeenCalledTimes(1)
    expect(broadcast.mock.calls[0][0]).toMatchObject({
      type: 'config.modelTiers',
      id: 'push-1',
      payload: { view },
    })
  })

  it('setModelTiers 校验失败：sendError 信封 + 零 reply 零 broadcast', async () => {
    mocked.setGlobalModelTiers.mockReturnValue({ ok: false, errors: ['model ref has ":level" suffix'] })
    const { ctx, reply, sendError, broadcast } = makeConfigCtx()
    const handler = new ModelTiersConfigMessageHandler(ctx as never)
    const msg = { type: 'config.setModelTiers', id: 'c3', payload: { tiers: [] } } satisfies ConfigMsg
    await handler.handle(msg, ws)
    expect(sendError).toHaveBeenCalledTimes(1)
    expect(sendError.mock.calls[0][1]).toBe('set_model_tiers_failed')
    expect(sendError.mock.calls[0][2]).toContain(':level')
    expect(reply).not.toHaveBeenCalled()
    expect(broadcast).not.toHaveBeenCalled()
  })

  it('非档位域消息：返回 false 由 SettingsMessageHandler 继续路由', async () => {
    const { ctx } = makeConfigCtx()
    const handler = new ModelTiersConfigMessageHandler(ctx as never)
    // default 分支验证：非档位域消息经双断言传入（运行时同形，类型上不属档位域两条）。
    const msg = { type: 'config.getRetryRules', id: 'c4', payload: {} } as unknown as ConfigMsg
    await expect(handler.handle(msg, ws)).resolves.toBe(false)
  })
})
