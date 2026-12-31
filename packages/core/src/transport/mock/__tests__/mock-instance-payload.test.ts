/**
 * mock 实例四 RPC 的载荷白名单对齐（TR-3）：mock 对协议外键的拒绝与真实 runtime
 * describeInstancePayloadProblem 同判据（instance_field_invalid、不静默丢弃）。为什么 mock
 * 也要拒：实例不携带端点与请求头（2026-12-04 设计修订），同一载荷在 mock 与真实 RPC 必须
 * 同一结局，否则「mock 通过、真实运行必拒」会把分歧推迟到运行时才暴露。
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import type { ProviderId } from '@taiji/shared'
import { config, setMockTiming, resetMockTiming } from '../index'

beforeEach(() => {
  setMockTiming({ ack: 1 })
})

afterEach(() => {
  resetMockTiming()
})

describe('mock 实例 create/update：协议外键拒绝与 runtime 同判据', () => {
  it('create 携带 baseUrl → instance_field_invalid 拒绝（存量端点键已移出实例面）', async () => {
    const payload = { instanceOf: 'anthropic', baseUrl: 'https://gw.example' } as unknown as Parameters<typeof config.createProviderInstance>[0]
    await expect(config.createProviderInstance(payload)).rejects.toMatchObject({ code: 'instance_field_invalid' })
  })

  it('update 携带 baseUrl / headers / authHeader → 同判据拒绝', async () => {
    const patch = { baseUrl: 'https://gw.example', headers: { 'X-Team': 'v' }, authHeader: true } as unknown as Parameters<typeof config.updateProviderInstance>[1]
    await expect(config.updateProviderInstance('anthropic' as Parameters<typeof config.updateProviderInstance>[0], patch)).rejects.toMatchObject({ code: 'instance_field_invalid' })
  })

  it('白名单内字段（instanceOf / name / apiKey）照常接受', async () => {
    const created = await config.createProviderInstance({ instanceOf: 'anthropic' as ProviderId, name: '工作号', apiKey: 'sk-1' })
    expect(created.providerId).toEqual(expect.stringMatching(/^anthropic(-\d+)?$/))
    await expect(config.updateProviderInstance(created.providerId as ProviderId, { name: '改名' })).resolves.toMatchObject({ providerId: created.providerId })
  })
})

describe('mock 单 provider 手动模型刷新回显', () => {
  it('返回 success=true、目标 providerId 与刷新时间戳，不改动模型集合', async () => {
    const r = await config.refreshProviderModels('deepseek-2')
    expect(r.providerId).toBe('deepseek-2')
    expect(r.success).toBe(true)
    expect(r.addedCount).toBe(0)
    expect(r.addedIds).toEqual([])
    expect(typeof r.lastRefreshAt).toBe('number')
  })
})

/**
 * mock transport 的 quota-call-refresh set 与 runtime 规范化对偶（D4-8 升格）。
 *
 * 断言 mock 的 setQuotaCallRefresh 回写落盘规范化形状 {threshold}（剥掉客户端额外字段）——
 * 与 runtime handler 的修复后行为一致；对偶断裂时（mock 回显原对象）本用例转红。
 */
describe('mock config.setQuotaCallRefresh 规范化对偶（D4-8）', () => {
  it('set 回写只含 threshold（客户端额外字段被剥），与 runtime 一致', async () => {
    const reply = await config.setQuotaCallRefresh({ threshold: 5, extra: 'x' } as never)
    expect(reply).toEqual({ config: { threshold: 5 }, corrupted: false })
  })

  it('get 返回缺省阈值 50（corrupted=false），与 runtime 读侧同形', async () => {
    const reply = await config.getQuotaCallRefresh()
    expect(reply).toEqual({ config: { threshold: 50 }, corrupted: false })
  })

  it('set 后广播规范化 config（订阅面 = 初推当前值 + set 广播，与 runtime 订阅语义一致）', async () => {
    const seen: Array<{ cfg: { threshold: number }; corrupted: boolean }> = []
    const off = config.onQuotaCallRefresh((cfg, corrupted) => seen.push({ cfg, corrupted }))
    // 订阅即微任务初推当前快照（模拟 runtime sendInitialState，工厂 queueMicrotask 语义）
    await Promise.resolve()
    expect(seen).toEqual([{ cfg: { threshold: 50 }, corrupted: false }])
    await config.setQuotaCallRefresh({ threshold: 9, extra: 'x' } as never)
    expect(seen).toEqual([
      { cfg: { threshold: 50 }, corrupted: false },
      { cfg: { threshold: 9 }, corrupted: false },
    ])
    off()
  })
})
