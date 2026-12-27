/**
 * provider-catalog-discovery 纯语义与档位表默认档 mock 测试。
 * F3 档位断言直调 pi-ai 1.8.0 实装 `getSupportedThinkingLevels`（验证黑名单语义不泄漏档位）。
 */
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai'
import {
  DISCOVERY_TIER_MAPS,
  parseCatalog,
} from '@taiji/shared/provider-catalog-discovery'
import {
  applyDiscoveryDeltaToLatest,
  computeDiscoveryDelta,
  loadDiscoveryTemplateCache,
  retireDiscoveredSnapshotEntries,
  validateDiscoveryState,
  type DiscoveryModelEntry,
} from '../provider-catalog-discovery.js'
import { getBuiltinTemplateModels } from '../provider-catalog-refresh.js'
import { CACHE_FILENAME, makeMemoryFs, MEMORY_DATA_DIR } from './catalog-discovery-test-kit.js'

afterEach(() => {
  vi.restoreAllMocks()
})

type LevelProbe = Parameters<typeof getSupportedThinkingLevels>[0]
function supportedLevels(map: Record<string, string | null> | undefined): string[] {
  return getSupportedThinkingLevels({ reasoning: true, thinkingLevelMap: map } as LevelProbe)
}

describe('F3 档位默认表黑名单语义（pi-ai 1.8.0 getSupportedThinkingLevels 实装断言）', () => {
  it('五表有效档位集与官方支持档完全一致（off/minimal/medium 等不支持档零泄漏）', () => {
    expect(supportedLevels({ ...DISCOVERY_TIER_MAPS.deepseek })).toEqual(['low', 'medium', 'high', 'max'])
    expect(supportedLevels({ ...DISCOVERY_TIER_MAPS.zai })).toEqual(['low', 'high', 'max'])
    expect(supportedLevels({ ...DISCOVERY_TIER_MAPS.kimi })).toEqual(['low', 'high', 'max'])
    expect(supportedLevels({ ...DISCOVERY_TIER_MAPS.minimax })).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    // mimo 关档官方实收值 = 'off'（快照 xiaomi thinkingLevelMap 同值；'none' 是 zai 的值）
    expect(supportedLevels({ ...DISCOVERY_TIER_MAPS.mimo })).toEqual(['off', 'high'])
    expect(DISCOVERY_TIER_MAPS.mimo.off).toBe('off')
  })

  it('每张表七档键齐全（全 null 打底 + 显式映射），强制思考族 off/minimal/medium 显式 null', () => {
    for (const map of Object.values(DISCOVERY_TIER_MAPS)) {
      expect(Object.keys(map).sort()).toEqual(['high', 'low', 'max', 'medium', 'minimal', 'off', 'xhigh'].sort())
    }
    expect(DISCOVERY_TIER_MAPS.zai.minimal).toBeNull()
    expect(DISCOVERY_TIER_MAPS.zai.medium).toBeNull()
    expect(DISCOVERY_TIER_MAPS.zai.off).toBeNull()
    expect(DISCOVERY_TIER_MAPS.kimi.minimal).toBeNull()
    expect(DISCOVERY_TIER_MAPS.kimi.medium).toBeNull()
  })

  it('tierMapFromLevels（rich-openai effort 与 kimi think_efforts）同样全量 null 打底', () => {
    const rich = parseCatalog('rich-openai', {
      data: [{ id: 'm', effort: { supported_levels: ['low', 'max'] } }],
    })[0]
    expect(rich.thinkingLevelMap).toEqual({ off: null, minimal: null, low: 'low', medium: null, high: null, xhigh: null, max: 'max' })
    expect(supportedLevels(rich.thinkingLevelMap)).toEqual(['low', 'max'])

    const kimi = parseCatalog('kimi-shape', {
      data: [{ id: 'k', think_efforts: { support: true, valid_efforts: ['high'] } }],
    })[0]
    expect(supportedLevels(kimi.thinkingLevelMap)).toEqual(['high'])
  })
})

describe('F2 快照收录退位纯函数（retireDiscoveredSnapshotEntries）', () => {
  const current: DiscoveryModelEntry[] = [
    { id: 'deepseek-flash', contextWindow: 1_000_000, discoveredFromCatalog: true },
    { id: 'deepseek-v4-pro', contextWindow: 1_000_000 }, // 无标记 = 用户手改/域 5 物化 → 永不退位
    { id: 'deepseek-chat', contextWindow: 1_000_000, discoveredFromCatalog: true, userLocked: true },
    { id: 'user-custom', contextWindow: 128_000 },
  ]

  it('只删带 discoveredFromCatalog:true 且未锁且 id∈快照的条目', () => {
    const { retained, retiredIds } = retireDiscoveredSnapshotEntries(current, 'deepseek')
    expect(retiredIds).toEqual(['deepseek-flash'])
    expect(retained.map(e => e.id)).toEqual(['deepseek-v4-pro', 'deepseek-chat', 'user-custom'])
    // 纯函数：不改输入
    expect(current).toHaveLength(4)
  })

  it('taijiExtra（opendesign）整体跳过退位：即使带标记且 id∈快照也不删', () => {
    const snapId = String(getBuiltinTemplateModels('opendesign')[0]?.id)
    const od: DiscoveryModelEntry[] = [{ id: snapId, discoveredFromCatalog: true }]
    const r = retireDiscoveredSnapshotEntries(od, 'opendesign')
    expect(r.retiredIds).toEqual([])
    expect(r.retained).toHaveLength(1)
  })
})

describe('F6 差量计算与写盘前重读应用（computeDiscoveryDelta / applyDiscoveryDeltaToLatest）', () => {
  it('只把差量应用到最新数组：并发新增保留、并发修改非目标字段保留、并发锁定不覆盖', () => {
    const before: DiscoveryModelEntry[] = [
      { id: 'retire-me', discoveredFromCatalog: true, contextWindow: 1000 },
      { id: 'keep-user', contextWindow: 2000 },
    ]
    const planned: DiscoveryModelEntry[] = [
      { id: 'keep-user', contextWindow: 2000 },
      { id: 'brand-new', contextWindow: 3000, discoveredFromCatalog: true },
    ]
    const delta = computeDiscoveryDelta(before, planned)
    const latest: DiscoveryModelEntry[] = [
      { id: 'keep-user', contextWindow: 2000 },
      { id: 'added-during-fetch', contextWindow: 999, userLocked: true }, // 并发用户新增
      { id: 'retire-me', discoveredFromCatalog: true, contextWindow: 555, userLocked: true }, // 并发锁定
    ]
    const out = applyDiscoveryDeltaToLatest(latest, delta)
    const ids = out.map(e => e.id)
    expect(ids).toContain('added-during-fetch')
    expect(ids).toContain('brand-new')
    // 并发锁定的直拉条目在退位与覆盖两处均被保护
    expect(out.find(e => e.id === 'retire-me')).toMatchObject({ contextWindow: 555, userLocked: true })
  })
})

describe('F6 状态与模板缓存校验（validateDiscoveryState / loadDiscoveryTemplateCache）', () => {
  it('validateDiscoveryState：兼容无 version 合法旧文件；拒绝数组/负 checkedAt/未来异常版本并给出 error', () => {
    expect(validateDiscoveryState({ providers: { deepseek: { checkedAt: 10 } } }).state.providers.deepseek.checkedAt).toBe(10)
    expect(validateDiscoveryState([]).error).toBeTruthy()
    expect(validateDiscoveryState({ version: 1, providers: { deepseek: { checkedAt: -1 } } }).error).toBeTruthy()
    expect(validateDiscoveryState({ version: 2, providers: {} }).error).toBeTruthy()
    expect(validateDiscoveryState({ version: 1, providers: {}, templateCheckedAt: 'x' }).error).toBeTruthy()
  })

  it('loadDiscoveryTemplateCache：providers null/数组、version 不符、models 非数组均拒绝并 warn 含路径', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const path = join(MEMORY_DATA_DIR, CACHE_FILENAME)
    const badValues: unknown[] = [
      { version: 1, checkedAt: 1, providers: null },
      { version: 1, checkedAt: 1, providers: [] },
      { version: 2, checkedAt: 1, providers: {} },
      { version: 1, checkedAt: 1, providers: { opendesign: { discoveredAt: 1, models: 'not-array' } } },
    ]
    for (const v of badValues) {
      const mfs = makeMemoryFs({ [path]: JSON.stringify(v) })
      expect(loadDiscoveryTemplateCache(mfs.io, MEMORY_DATA_DIR)).toBeUndefined()
    }
    // 坏 JSON（corrupt）
    const corrupt = makeMemoryFs({ [path]: '{broken' })
    expect(loadDiscoveryTemplateCache(corrupt.io, MEMORY_DATA_DIR)).toBeUndefined()
    expect(warn).toHaveBeenCalled()
    expect(warn.mock.calls.every(args => JSON.stringify(args).includes(path))).toBe(true)

    const valid = makeMemoryFs({ [path]: JSON.stringify({ version: 1, checkedAt: 1, providers: { opendesign: { discoveredAt: 1, models: [{ id: 'x' }] } } }) })
    expect(loadDiscoveryTemplateCache(valid.io, MEMORY_DATA_DIR)?.providers.opendesign.models[0].id).toBe('x')
  })
})
