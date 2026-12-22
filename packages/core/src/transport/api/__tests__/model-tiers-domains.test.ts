// model-tiers 门面委托测试（model-tiers E9/F8）：core transport 门面的两域档位 RPC +
// 全局订阅是对 runtime 协议的纯转发（校验/落盘归 runtime services/model-tiers 域）——
// 本文件锚「转发面契约」：command 类型字面量与 payload 形状不漂移（协议字面量是
// wire 契约，漂移即跨进程静默失配，故逐条断言调用形状）。
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  getModelTiers as getConfigModelTiers,
  setModelTiers as setConfigModelTiers,
  onModelTiers as onConfigModelTiers,
} from '../domains/config'
import {
  getModelTiers as getSessionModelTiers,
  setModelTiers as setSessionModelTiers,
  clearModelTiers as clearSessionModelTiers,
} from '../domains/session'

const mockCommand = vi.fn<(type: string, payload: unknown) => Promise<Record<string, unknown>>>()
/** events mock：捕获全局订阅 handler 供用例手动派发广播帧（模拟 server-push） */
const mockOnGlobalType = vi.fn<(type: string, handler: (msg: { payload: unknown }) => void) => () => void>()

vi.mock('../request', () => ({
  command: (type: string, payload: unknown) => mockCommand(type, payload),
}))
vi.mock('../events', () => ({
  onGlobalType: (type: string, handler: (msg: { payload: unknown }) => void) => mockOnGlobalType(type, handler),
}))
// session.ts 模块顶层 import send（fork 等通道）；本文件只测档位 RPC（command 通道），
// mock 掉 ws-client 防真实模块链副作用。
vi.mock('../../ws-client', () => ({
  send: vi.fn(),
}))

const SESSION_ID = '019c0e58-7a11-7d70-bbbb-5f9d1e83a1a1'

beforeEach(() => {
  vi.resetAllMocks()
  mockCommand.mockImplementation(async () => ({}))
})

describe('config 域 model-tiers 门面（全局默认表）', () => {
  it('getModelTiers 转发 config.getModelTiers（无参 payload），reply 原样返回', async () => {
    const view = { status: 'empty', source: 'none', tiers: [], path: '/p' }
    mockCommand.mockResolvedValue({ view })
    const reply = await getConfigModelTiers()
    expect(mockCommand).toHaveBeenCalledWith('config.getModelTiers', {})
    expect(reply).toEqual({ view })
  })

  it('setModelTiers 转发 config.setModelTiers（tiers 随 payload 整表携带）', async () => {
    const tiers = [{ id: 't1', model: 'a', thinkingLevel: 'high' }]
    mockCommand.mockResolvedValue({ view: { status: 'ok', source: 'global', tiers, path: '/p' } })
    await setConfigModelTiers(tiers)
    expect(mockCommand).toHaveBeenCalledWith('config.setModelTiers', { tiers })
  })

  it('onModelTiers 经 events.onGlobalType 订阅 config.modelTiers，handler 收广播 payload', () => {
    const handler = vi.fn()
    const off = vi.fn()
    mockOnGlobalType.mockReturnValue(off)
    const returned = onConfigModelTiers(handler)
    expect(mockOnGlobalType).toHaveBeenCalledTimes(1)
    const [type, registered] = mockOnGlobalType.mock.calls[0]!
    expect(type).toBe('config.modelTiers')
    registered({ payload: { view: { status: 'empty', source: 'none', tiers: [], path: '/p' } } })
    expect(handler).toHaveBeenCalledTimes(1)
    expect(returned).toBe(off)
  })
})

describe('session 域 model-tiers 门面（会话覆盖表三 RPC）', () => {
  it('getModelTiers 转发 session.getModelTiers（sessionId 定位）', async () => {
    await getSessionModelTiers(SESSION_ID)
    expect(mockCommand).toHaveBeenCalledWith('session.getModelTiers', { sessionId: SESSION_ID })
  })

  it('setModelTiers 转发 session.setModelTiers（sessionId + tiers）', async () => {
    const tiers = [{ id: 't2', model: 'b', thinkingLevel: 'off' }]
    await setSessionModelTiers(SESSION_ID, tiers)
    expect(mockCommand).toHaveBeenCalledWith('session.setModelTiers', { sessionId: SESSION_ID, tiers })
  })

  it('clearModelTiers 转发 session.clearModelTiers（sessionId 定位，恢复继承）', async () => {
    await clearSessionModelTiers(SESSION_ID)
    expect(mockCommand).toHaveBeenCalledWith('session.clearModelTiers', { sessionId: SESSION_ID })
  })
})
