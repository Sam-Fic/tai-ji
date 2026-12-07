/**
 * 守望对象路由两级解析 + fetcher 三级解析单测（B-route；档① 同步纯函数）。
 *
 * 覆盖面：
 *  - route-target.ts 两级解析（design.md「主候选的定义」第 4 步）：第一级 route-live、
 *    第二级 route-primary、simple 模式恒第一级、悬空端点跳过、两级皆败
 *  - fetcher-resolve.ts 三级解析（QuotaService.getFetcherForProvider 同序）：
 *    手动在册 → preset 匹配（baseUrl/name）→ providerId 兜底；preset 命中不在册 =
 *    显式失败；可守望 provider 列表
 *  - fetcher-view.ts preset 视图（overlayPresetsOf：信封/裸表两形态 + 畸形拒用）
 *
 * 求值墙钟 / 额度快照 / 模型目录 / quota 配置表全部注入——零 fs、零子进程。
 */

import { describe, expect, it } from 'vitest'

import { matchQuotaPreset, QUOTA_PRESETS, type QuotaPreset } from '@taiji/shared/quota-presets'
import type { AggregationMember, AggregationRoute, AggregationTimeWindowTable } from '@zhushanwen/extension-protocol/aggregation'

import type { RouteQuotaSnapshot } from '../router.ts'
import {
  resolveRouteLiveEndpoint,
  resolveRoutePrimaryEndpoint,
  resolveRouteWatchEndpoint,
} from '../quota-watch/route-target.ts'
import {
  listWatchableProviderIds,
  resolveWatchFetcherId,
  type WatchProviderInfo,
} from '../quota-watch/fetcher-resolve.ts'
import { overlayPresetsOf } from '../quota-watch/fetcher-view.ts'
import type { ProviderQuotaConfig } from '../quota-watch/provider-quota-config.ts'

// ── fixture ─────────────────────────────────────────────────────────────

/** 固定求值墙钟：2026-11-02（周一）10:00 本地时间——落格 slot 20（route-matrix 同款）。 */
const NOW = new Date(2026, 10, 2, 10, 0, 0)

function windowTable(cells: Array<[day: number, slot: number]>): AggregationTimeWindowTable {
  const table: AggregationTimeWindowTable = Array.from({ length: 7 }, () => Array.from({ length: 48 }, () => false as boolean))
  for (const [day, slot] of cells) table[day][slot] = true
  return table
}

/** 周一 10:00 所在格可用的窗表。 */
const MONDAY_10_WINDOW = windowTable([[0, 20]])

const member = (opts: Partial<AggregationMember>): AggregationMember => ({
  id: 'm1',
  providerId: 'prov-a',
  modelId: 'ma-1',
  type: 'none',
  ...opts,
})

const route = (members: AggregationMember[], opts: Partial<AggregationRoute> = {}): AggregationRoute => ({
  id: 'r1',
  name: 'Route One',
  modelId: 'r1',
  enabled: true,
  mode: 'advanced',
  members,
  specials: [],
  ...opts,
})

const quotaMap = (entries: Array<[providerId: string, percent: number]>): ReadonlyMap<string, RouteQuotaSnapshot> =>
  new Map(entries.map(([providerId, percent]) => [providerId, { percent }]))

/** 目录解析注入：inDir 集合内的 provider 可解析。 */
const directory = (inDir: readonly string[]) => (providerId: string) =>
  inDir.includes(providerId) ? { id: 'x' } : undefined

// ── 第一级 route-live ───────────────────────────────────────────────────

describe('resolveRouteLiveEndpoint：第一级「路由此刻在用的端点」', () => {
  it('候选序第一个可解析端点命中（R2 形态：首选被额度挡下，次端点在用）', () => {
    const r = route([
      member({ id: 'm1', providerId: 'prov-a', type: 'quota', quota: { thresholdPercent: 50 } }),
      member({ id: 'm2', providerId: 'prov-b', type: 'quota', quota: { thresholdPercent: 50 } }),
    ])
    // prov-a 剩余 10%（已用 90）< 阈值 50 挡下；prov-b 剩余 60% ≥ 50 可用
    const hit = resolveRouteLiveEndpoint(r, NOW, quotaMap([['prov-a', 90], ['prov-b', 40]]), directory(['prov-a', 'prov-b']))
    expect(hit).toEqual({ providerId: 'prov-b', ref: 'prov-b/ma-1' })
  })

  it('额度快照未知 fail-open：无快照 = 条件满足（与路由求值同语义）', () => {
    const r = route([member({ type: 'quota', quota: { thresholdPercent: 100 } })])
    const hit = resolveRouteLiveEndpoint(r, NOW, quotaMap([]), directory(['prov-a']))
    expect(hit?.providerId).toBe('prov-a')
  })

  it('悬空端点静默落选续试：候选一不在目录 → 候选二命中', () => {
    const r = route([
      member({ id: 'm1', providerId: 'prov-a' }),
      member({ id: 'm2', providerId: 'prov-b' }),
    ])
    const hit = resolveRouteLiveEndpoint(r, NOW, quotaMap([]), directory(['prov-b']))
    expect(hit?.providerId).toBe('prov-b')
  })

  it('全部候选悬空 → null', () => {
    const r = route([member({ providerId: 'prov-a' })])
    expect(resolveRouteLiveEndpoint(r, NOW, quotaMap([]), directory([]))).toBeNull()
  })

  it('advanced 全员被额度挡下 → null（交给第二级）', () => {
    const r = route([member({ type: 'quota', quota: { thresholdPercent: 50 } })])
    expect(resolveRouteLiveEndpoint(r, NOW, quotaMap([['prov-a', 90]]), directory(['prov-a']))).toBeNull()
  })

  it('simple 模式不判条件，恒第一级命中（额度全挡下同样命中）', () => {
    const r = route(
      [member({ type: 'quota', quota: { thresholdPercent: 100 } })],
      { mode: 'simple' },
    )
    const hit = resolveRouteLiveEndpoint(r, NOW, quotaMap([['prov-a', 100]]), directory(['prov-a']))
    expect(hit?.providerId).toBe('prov-a')
  })

  it('simple 模式候选序取第一个可解析端点（条件不判，悬空照跳）', () => {
    const r = route(
      [
        member({ id: 'm1', providerId: 'prov-a', type: 'quota', quota: { thresholdPercent: 100 } }),
        member({ id: 'm2', providerId: 'prov-b' }),
      ],
      { mode: 'simple' },
    )
    // prov-a 悬空（不在目录）落选续试 → m2 命中；条件（阈值 100）不参与判定
    const hit = resolveRouteLiveEndpoint(r, NOW, quotaMap([['prov-a', 100]]), directory(['prov-b']))
    expect(hit?.providerId).toBe('prov-b')
  })
})

// ── 第二级 route-primary ────────────────────────────────────────────────

describe('resolveRoutePrimaryEndpoint：第二级「额度视为满足再求值一次」', () => {
  it('R1 形态：全员低于阈值 → 第二级命中配置序首个（额度条件视为满足）', () => {
    const r = route([
      member({ id: 'm1', providerId: 'prov-a', type: 'quota', quota: { thresholdPercent: 50 } }),
      member({ id: 'm2', providerId: 'prov-b', type: 'quota', quota: { thresholdPercent: 50 } }),
    ])
    const hit = resolveRoutePrimaryEndpoint(r, NOW, quotaMap([['prov-a', 90], ['prov-b', 95]]), directory(['prov-a', 'prov-b']))
    expect(hit).toEqual({ providerId: 'prov-a', ref: 'prov-a/ma-1' })
  })

  it('combo 端点降级后仍受时间窗约束：窗外跳过、窗内命中', () => {
    const r = route([
      member({ id: 'm1', providerId: 'prov-a', type: 'combo', window: MONDAY_10_WINDOW, quota: { thresholdPercent: 50 } }),
      member({ id: 'm2', providerId: 'prov-b', type: 'combo', window: windowTable([[1, 20]]), quota: { thresholdPercent: 50 } }),
    ])
    // 周一 10:00：prov-a 窗内命中、prov-b（周二格）窗外跳过
    const hit = resolveRoutePrimaryEndpoint(r, NOW, quotaMap([['prov-a', 90]]), directory(['prov-a', 'prov-b']))
    expect(hit?.providerId).toBe('prov-a')
  })

  it('全部在时间窗外 → null（两级皆败：无可守望端点）', () => {
    const r = route([member({ type: 'combo', window: windowTable([[1, 20]]), quota: { thresholdPercent: 50 } })])
    expect(resolveRoutePrimaryEndpoint(r, NOW, quotaMap([['prov-a', 90]]), directory(['prov-a']))).toBeNull()
  })

  it('悬空端点在第二级同样落选续试', () => {
    const r = route([
      member({ id: 'm1', providerId: 'prov-a', type: 'quota', quota: { thresholdPercent: 50 } }),
      member({ id: 'm2', providerId: 'prov-b', type: 'quota', quota: { thresholdPercent: 50 } }),
    ])
    const hit = resolveRoutePrimaryEndpoint(r, NOW, quotaMap([['prov-a', 90], ['prov-b', 90]]), directory(['prov-b']))
    expect(hit?.providerId).toBe('prov-b')
  })
})

// ── 两级串联 ────────────────────────────────────────────────────────────

describe('resolveRouteWatchEndpoint：两级串联（前一级有结果就停）', () => {
  it('第一级命中 → tier=route-live', () => {
    const r = route([
      member({ id: 'm1', providerId: 'prov-a', type: 'quota', quota: { thresholdPercent: 50 } }),
      member({ id: 'm2', providerId: 'prov-b', type: 'quota', quota: { thresholdPercent: 50 } }),
    ])
    const res = resolveRouteWatchEndpoint(r, NOW, quotaMap([['prov-a', 90], ['prov-b', 40]]), directory(['prov-a', 'prov-b']))
    expect(res).toEqual({ ok: true, providerId: 'prov-b', ref: 'prov-b/ma-1', tier: 'route-live' })
  })

  it('第二级命中 → tier=route-primary', () => {
    const r = route([member({ id: 'm1', providerId: 'prov-a', type: 'quota', quota: { thresholdPercent: 50 } })])
    const res = resolveRouteWatchEndpoint(r, NOW, quotaMap([['prov-a', 90]]), directory(['prov-a']))
    expect(res).toEqual({ ok: true, providerId: 'prov-a', ref: 'prov-a/ma-1', tier: 'route-primary' })
  })

  it('两级皆败 → ok:false（R4：全部在时间窗外或不在模型目录）', () => {
    const r = route([member({ type: 'combo', window: windowTable([[1, 20]]), quota: { thresholdPercent: 50 } })])
    expect(resolveRouteWatchEndpoint(r, NOW, quotaMap([['prov-a', 90]]), directory(['prov-a'])).ok).toBe(false)
  })

  it('simple 模式恒第一级命中（tier=route-live，第二级不可达）', () => {
    const r = route(
      [member({ type: 'quota', quota: { thresholdPercent: 100 } })],
      { mode: 'simple' },
    )
    const res = resolveRouteWatchEndpoint(r, NOW, quotaMap([['prov-a', 100]]), directory(['prov-a']))
    expect(res.ok && res.tier === 'route-live').toBe(true)
  })
})

// ── fetcher 三级解析（QuotaService.getFetcherForProvider 同序） ──────────

describe('resolveWatchFetcherId：手动在册 → preset 匹配 → providerId 兜底', () => {
  const view = new Set(['zhipu', 'kimi-coding', 'e2e-mock-quota'])
  const presets = QUOTA_PRESETS
  const info = (over: Partial<WatchProviderInfo>): WatchProviderInfo | undefined => ({ baseUrl: 'https://open.bigmodel.cn/api', name: 'Zhipu', ...over })
  const quotaCfg = (fetcher?: string): ProviderQuotaConfig => ({ enabled: true, ...(fetcher !== undefined ? { fetcher } : {}) })

  it('手动 id 在册优先（preset 同样命中时让位手动）', () => {
    const r = resolveWatchFetcherId({ quota: quotaCfg('kimi-coding'), providerId: 'my-glm', providerInfo: info({}), fetcherIds: view, presets })
    expect(r).toEqual({ ok: true, fetcherId: 'kimi-coding' })
  })

  it('fetcher 未配置 → preset 按 baseUrl 匹配（zhipu 基线数据）', () => {
    const r = resolveWatchFetcherId({ quota: quotaCfg(), providerId: 'my-glm', providerInfo: info({}), fetcherIds: view, presets })
    expect(r).toEqual({ ok: true, fetcherId: 'zhipu' })
  })

  it('baseUrl 不匹配 → preset 按 name 关键字匹配（词边界）', () => {
    const r = resolveWatchFetcherId({ quota: quotaCfg(), providerId: 'my-glm', providerInfo: { name: 'My Zhipu Plan' }, fetcherIds: view, presets })
    expect(r).toEqual({ ok: true, fetcherId: 'zhipu' })
    expect(resolveWatchFetcherId({ quota: quotaCfg(), providerId: 'p', providerInfo: { name: 'lazyai' }, fetcherIds: view, presets }).ok).toBe(false)
  })

  it('preset 命中但 id 不在册 → ok:false（下线 fetcher 不静默换源，不落第三级）', () => {
    const narrowView = new Set(['e2e-mock-quota'])
    const r = resolveWatchFetcherId({ quota: quotaCfg(), providerId: 'my-glm', providerInfo: info({}), fetcherIds: narrowView, presets })
    expect(r.ok).toBe(false)
  })

  it('手动 id 不在册 → 落 preset 匹配（与 runtime resolveQuotaFetcherId 同序）', () => {
    const r = resolveWatchFetcherId({ quota: quotaCfg('offlined-fetcher'), providerId: 'my-glm', providerInfo: info({}), fetcherIds: view, presets })
    expect(r).toEqual({ ok: true, fetcherId: 'zhipu' })
  })

  it('preset 未命中 → providerId 恰好等于 fetcher id 的第三级兜底', () => {
    const r = resolveWatchFetcherId({ quota: quotaCfg(), providerId: 'e2e-mock-quota', providerInfo: { name: 'Unknown Gateway' }, fetcherIds: view, presets })
    expect(r).toEqual({ ok: true, fetcherId: 'e2e-mock-quota' })
  })

  it('全不命中 / 无 preset 线索且 providerId 非在册 id → ok:false', () => {
    expect(resolveWatchFetcherId({ quota: quotaCfg(), providerId: 'unknown', providerInfo: { name: 'Unknown' }, fetcherIds: view, presets }).ok).toBe(false)
    expect(resolveWatchFetcherId({ quota: null, providerId: 'unknown', providerInfo: undefined, fetcherIds: view, presets }).ok).toBe(false)
  })

  it('matchQuotaPreset 与基线表直连（SSOT 数据自 shared）', () => {
    expect(matchQuotaPreset({ baseUrl: 'https://api.kimi.com/x' }, presets)?.fetcher).toBe('kimi-coding')
  })
})

// ── 可守望 provider 列表 ────────────────────────────────────────────────

describe('listWatchableProviderIds：可守望全集（design「主候选的定义」第 1 步）', () => {
  const presets: readonly QuotaPreset[] = QUOTA_PRESETS
  const view = new Set(['zhipu', 'kimi-coding'])

  it('quota 在册且 fetcher 可解析的 provider 列出（键序 = providers 键序）', () => {
    const quotaTable = {
      'a-glm': { enabled: true, fetcher: 'zhipu' } as ProviderQuotaConfig,
      'b-kimi': { enabled: true } as ProviderQuotaConfig,
      'c-unknown': { enabled: true } as ProviderQuotaConfig,
    }
    const infoTable: Record<string, WatchProviderInfo> = {
      'a-glm': { name: 'Zhipu' },
      'b-kimi': { baseUrl: 'https://api.kimi.com' },
      'c-unknown': { name: 'Unknown' },
    }
    const ids = listWatchableProviderIds({ quotaTable, providerInfoTable: infoTable, fetcherIds: view, presets })
    expect(ids).toEqual(['a-glm', 'b-kimi'])
  })

  it('enabled=false / 无 quota 配置的 provider 排除', () => {
    const quotaTable = {
      'off': { enabled: false, fetcher: 'zhipu' } as ProviderQuotaConfig,
      'no-quota-domain': { enabled: true } as ProviderQuotaConfig,
    }
    const ids = listWatchableProviderIds({ quotaTable, providerInfoTable: { off: { name: 'Zhipu' } }, fetcherIds: view, presets })
    expect(ids).toEqual([])
  })
})

// ── preset 视图 overlay 形态 ────────────────────────────────────────────

describe('overlayPresetsOf：远程 preset 段形态（信封/裸表/畸形）', () => {
  const preset = (fetcher: string): QuotaPreset => ({
    fetcher,
    label: fetcher,
    auth: ['api-key'],
    match: { namePattern: `\\b${fetcher}\\b` },
  })

  it('信封 data.presets 整体替换语义：在场返回该表', () => {
    const overlay = overlayPresetsOf({ version: 1, checkedAt: 1, data: { version: 1, fetchers: {}, presets: [preset('remote-a')] } })
    expect(overlay).toEqual([preset('remote-a')])
  })

  it('裸表 presets（探针 fixture 形态）兼容', () => {
    expect(overlayPresetsOf({ version: 1, presets: [preset('raw-a')] })).toEqual([preset('raw-a')])
  })

  it('段缺席 / 结构损坏 / 元素畸形 → null（回退基线，与 runtime 整体拒用同语义）', () => {
    expect(overlayPresetsOf({ version: 1, checkedAt: 1, data: { version: 1 } })).toBeNull()
    expect(overlayPresetsOf({ version: 1, checkedAt: 1, data: { version: 1, presets: 'x' } })).toBeNull()
    expect(overlayPresetsOf({ version: 1, checkedAt: 1, data: { version: 1, presets: [{ fetcher: 'x' }] } })).toBeNull()
    expect(overlayPresetsOf({ version: 2 })).toBeNull()
    expect(overlayPresetsOf(null)).toBeNull()
  })
})
