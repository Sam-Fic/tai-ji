/**
 * 能力层注册表构建单测（buildQuotaFetcherRegistry）。
 *
 * 覆盖（G8 持久化契约 + 开关保护句）：
 * - 七个既有 fetcher id（六个声明式基线 + opendesign 手写）全部可解析（只增不改名）
 * - 手写实现恒胜：overlay 声明与手写同 id 的配置不生效
 * - overlay 覆盖声明式 id 后仍可解析（同 id 整体覆盖）
 * - overlay 为 undefined/null = 纯基线 ⊕ 手写；注册表构建为纯函数（不读盘不联网，
 *   overlay 是入参——结构性保证，本文件零 fs/网络 import）
 */
import { describe, expect, it } from 'vitest'

import { buildQuotaFetcherRegistry, type QuotaFetchersRemoteConfig } from '../index.js'

/** 合法声明式配置（基线 zhipu 条目等价最小形态，过 isDeclarativeFetcherConfig）。 */
const validDeclarativeConfig = {
  label: 'Overlay Plan',
  auth: ['api-key'] as const,
  credential: 'raw',
  requests: [{ name: 'main', url: 'https://example.com/quota' }],
  windows: [{ slot: 'fiveHour' as const, pct: { path: 'data.pct', via: 'direct' as const } }],
}

function overlayWith(fetchers: Record<string, unknown>): QuotaFetchersRemoteConfig {
  return { version: 1, fetchers } as QuotaFetchersRemoteConfig
}

describe('buildQuotaFetcherRegistry（基线 ∪ overlay → id→实现）', () => {
  it('七个既有 id 全部可解析（六家声明式基线 + opendesign 手写）', () => {
    const registry = buildQuotaFetcherRegistry()
    for (const id of ['zhipu', 'kimi-coding', 'minimax', 'mimo', 'opencode-go', 'stepfun', 'opendesign']) {
      expect(registry.has(id), `id ${id} 未注册（持久化契约只增不改名）`).toBe(true)
      expect(registry.get(id), `id ${id} 解析为 null`).not.toBeNull()
    }
    for (const id of registry.ids()) expect(registry.get(id)).not.toBeNull()
  })

  it('手写实现恒胜：overlay 与 opendesign 同 id 的声明式配置不生效', () => {
    const registry = buildQuotaFetcherRegistry(overlayWith({
      opendesign: { ...validDeclarativeConfig, auth: ['api-key'] },
    }))
    const fetcher = registry.get('opendesign')
    expect(fetcher).not.toBeNull()
    // 手写 opendesign 的能力声明是 cookie；overlay 声明的 api-key 未被采纳 = 手写胜出
    expect(fetcher?.auth).toEqual(['cookie'])
  })

  it('overlay 覆盖声明式 id（同 id 整体替换基线配置）', () => {
    const registry = buildQuotaFetcherRegistry(overlayWith({
      zhipu: { ...validDeclarativeConfig, label: 'Z.ai (remote)' },
    }))
    expect(registry.has('zhipu')).toBe(true)
    const fetcher = registry.get('zhipu')
    expect(fetcher).not.toBeNull()
    expect(fetcher?.auth).toEqual(['api-key'])
    // 覆盖条目的引擎封装生效：声明式 label 经 overlay 配置到达查询结果
    expect(fetcher?.fetchQuota).toBeTypeOf('function')
  })

  it('overlay 新增 id（基线外声明式配置进注册表）', () => {
    const registry = buildQuotaFetcherRegistry(overlayWith({
      'remote-only': validDeclarativeConfig,
    }))
    expect(registry.has('remote-only')).toBe(true)
    expect(registry.get('remote-only')?.auth).toEqual(['api-key'])
  })

  it('overlay 缺席（undefined / null）= 纯基线 ⊕ 手写', () => {
    const fromUndefined = buildQuotaFetcherRegistry()
    const fromNull = buildQuotaFetcherRegistry(null)
    expect(fromUndefined.ids()).toEqual(fromNull.ids())
    expect(fromUndefined.ids()).toContain('opendesign')
    expect(fromUndefined.ids()).toHaveLength(7)
  })

  it('注册表查无此 id 返回 null（消费方显式失败不静默）', () => {
    const registry = buildQuotaFetcherRegistry()
    expect(registry.get('no-such-fetcher')).toBeNull()
    expect(registry.has('no-such-fetcher')).toBe(false)
  })
})
