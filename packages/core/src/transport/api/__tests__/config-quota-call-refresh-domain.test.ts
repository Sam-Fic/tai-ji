/**
 * config 域 quota-call-refresh 三封装单测（quota-call-refresh §G4）：getQuotaCallRefresh /
 * setQuotaCallRefresh / onQuotaCallRefresh 的帧 type、payload 形状与 reply 解包（同
 * plugin-domain-rpc.test.ts 范式——本文件只验 renderer 侧发帧契约，runtime 注册与
 * reply 组装由 runtime 的 quota-call-refresh-config-message-handler 测试承载）。
 *
 * 运行：cd packages/core && npx vitest run src/transport/api/__tests__/config-quota-call-refresh-domain.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockCommand = vi.fn<(type: string, payload: unknown) => Promise<unknown>>()
vi.mock('../request', () => ({
  command: (type: string, payload: unknown) => mockCommand(type, payload),
}))

const globalTypeHandlers = new Map<string, (msg: { payload: unknown }) => void>()
vi.mock('../events', () => ({
  onGlobalType: (type: string, handler: (msg: { payload: unknown }) => void) => {
    globalTypeHandlers.set(type, handler)
    return () => globalTypeHandlers.delete(type)
  },
}))

import { getQuotaCallRefresh, setQuotaCallRefresh, onQuotaCallRefresh } from '../domains/config'
import type { QuotaCallRefreshConfig } from '@taiji/shared'

beforeEach(() => {
  vi.clearAllMocks()
  globalTypeHandlers.clear()
  mockCommand.mockResolvedValue({ config: { threshold: 50 }, corrupted: false })
})

describe('config.getQuotaCallRefresh 域封装', () => {
  it('帧 type 与 payload 形状正确，reply 解包为 { config, corrupted }', async () => {
    mockCommand.mockResolvedValue({ config: { threshold: 7 }, corrupted: true })
    const r = await getQuotaCallRefresh()
    expect(mockCommand).toHaveBeenCalledWith('config.getQuotaCallRefresh', {})
    expect(r).toEqual({ config: { threshold: 7 }, corrupted: true })
  })

  it('reply 缺 corrupted 字段时解包为 false', async () => {
    mockCommand.mockResolvedValue({ config: { threshold: 50 } })
    const r = await getQuotaCallRefresh()
    expect(r.corrupted).toBe(false)
  })
})

describe('config.setQuotaCallRefresh 域封装', () => {
  it('config 走 payload.config 通道，reply 解包同构', async () => {
    const cfg: QuotaCallRefreshConfig = { threshold: 9 }
    mockCommand.mockResolvedValue({ config: { threshold: 9 }, corrupted: false })
    const r = await setQuotaCallRefresh(cfg)
    expect(mockCommand).toHaveBeenCalledWith('config.setQuotaCallRefresh', { config: cfg })
    expect(r).toEqual({ config: { threshold: 9 }, corrupted: false })
  })
})

describe('config.onQuotaCallRefresh 订阅封装', () => {
  it('订阅全局 config.quotaCallRefresh 通道，payload 解包（corrupted 缺省 false）', () => {
    const seen: Array<{ cfg: QuotaCallRefreshConfig; corrupted: boolean }> = []
    const off = onQuotaCallRefresh((cfg, corrupted) => seen.push({ cfg, corrupted }))
    const handler = globalTypeHandlers.get('config.quotaCallRefresh')
    expect(handler).toBeDefined()
    handler?.({ payload: { config: { threshold: 6 } } })
    handler?.({ payload: { config: { threshold: 8 }, corrupted: true } })
    expect(seen).toEqual([
      { cfg: { threshold: 6 }, corrupted: false },
      { cfg: { threshold: 8 }, corrupted: true },
    ])
    off()
    expect(globalTypeHandlers.has('config.quotaCallRefresh')).toBe(false)
  })
})
