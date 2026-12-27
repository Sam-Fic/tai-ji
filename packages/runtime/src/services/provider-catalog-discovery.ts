/**
 * Provider 官网目录直拉服务（实例同步通道 + opendesign 模板发现通道）。
 *
 * 为什么需要本服务：内置 provider 的模型清单冻结在编译期快照，上游新模型上架要等发版。
 * 本服务进设置 Provider 页 / 启动 30s（refreshRemoteProviders 既有触发点）时从各厂商
 * 官网拉取模型目录，把「官网有、快照/builtin 没有、实例也没有」的新模型按保守默认元数据
 * 追加进实例 models.json。设计全文与覆盖语义矩阵：
 * .tmp/plans/taiji-provider-opendesign-key-/design.md（D8/D10），纯语义 SSOT 在
 * @taiji/shared/provider-catalog-discovery。
 *
 * ── 纪律 ────────────────────────────────────────────────────────────
 * - 失败不动（ADR-0190 白名单①远程网络超时）：拉取/解析/写盘任一失败 → 该 provider
 *   跳过 + warn 留痕，零写盘回退；不阻断编排（best-effort 形态与既有域同步一致）。
 * - 节流：checkedAt 窗（1h）内直接返回；成功拉取才落 checkedAt（失败下次进页立即重试，
 *   对齐 remote-config-fetch「304 仅顺延」语义）。
 * - 锁定豁免：条目级 userLocked === true 的模型对一切系统自动写（直拉覆盖 / 快照收录
 *   退位）豁免；用户手动编辑永远自由。
 * - 快照收录退位：实例条目的 id 已进编译期快照（builtin 接管）且未锁定 → 删除实例条目
 *   让位 builtin 精修元数据（直拉条目定位 = 临时桥）。
 * - 凭据只读：实例 apiKey 字面（非 $env 形态——直拉无 env 注入上下文）或 auth.json
 *   存量 key；本服务对凭据零写入。
 */
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  applyExclusions,
  buildDiscoveredEntry,
  discoveryAuthHeaderFor,
  isUserLocked,
  mergeDiscoveryIntoInstance,
  OPENDESIGN_DISCOVERY,
  parseCatalog,
  PROVIDER_CATALOG_DISCOVERY,
  resolveDiscoveryConfig,
  resolveModelsEndpoint,
  type DiscoveredModel,
  type InstanceModelEntryLike,
} from '@taiji/shared/provider-catalog-discovery'
import { getDataDir } from '@taiji/shared/paths'
import type { IConfigStore } from './ports/config.js'
import type { SetProviderInput } from './provider-config-helper.js'
import { readJsonFileSync } from '../utils/json-store.js'
import { atomicWriteAsync } from '../utils/fs-utils.js'
import builtinData from '../generated/builtin-providers.json'

/** 单请求超时（对齐 provider-catalog-refresh；远程网络超时属 ADR-0190 白名单①）。 */
const REQUEST_TIMEOUT_MS = 4000
/** checkedAt 节流窗（对齐 remote-config-fetch REFRESH_INTERVAL_MS）。 */
const REFRESH_INTERVAL_MS = 3_600_000
/** 节流状态文件（<getDataDir>/ 下；仅时间戳，非配置）。 */
const STATE_FILE = 'provider-catalog-discovery-state.json'
/** opendesign 模板发现缓存（<getDataDir>/ 下；免 key 展示层缓存，非执行配置）。 */
const TEMPLATE_CACHE_FILE = 'provider-catalog-discovery.json'
/** JSON 落盘缩进（全仓 JSON_INDENT = 2 约定）。 */
const JSON_INDENT = 2

export interface CatalogDiscoverySyncDeps { // oe-exempt:20261226:framework:与 RemoteProviderSyncDeps 同族依赖注入面——接口先立单实现常态，写入口收拢为注入的 setProvider
  configStore: IConfigStore
  /** provider 保存入口（生产 = ConfigService.setProvider：实例占用守卫随入口带入）。 */
  setProvider: (providerId: string, data: SetProviderInput) => Promise<unknown>
  /**
   * auth.json 凭据读通道（生产 = ConfigService.authStorage.get 窄包装；注入便于测试）。
   * 返回 ApiKeyCredential.key（oauth 凭据 → undefined——oauth 凭据不可用于目录拉取）。
   */
  readAuthKey: (providerId: string) => Promise<string | undefined>
}

export interface CatalogDiscoveryResult { // oe-exempt:20261226:framework:同族返回形状（RemoteProviderSyncResult 对齐，调用方统一消费 updatedProviders）
  updatedProviders: string[]
}

// ── 节流状态（仅时间戳，非配置）──────────────────────────────────────

interface DiscoveryState { // oe-exempt:20261226:framework:节流状态文件形状（仅时间戳持久化契约，与 remote-config 域状态文件同族单实现常态）
  /** 实例同步通道最近一次成功拉取（ms） */
  checkedAt?: number
  /** opendesign 模板发现通道最近一次成功拉取（ms） */
  templateCheckedAt?: number
}

function readState(): DiscoveryState {
  try {
    const res = readJsonFileSync(join(getDataDir(), STATE_FILE))
    return res.kind === 'ok' && typeof res.value === 'object' && res.value !== null
      ? (res.value as DiscoveryState)
      : {}
  } catch {
    return {} // 状态损坏 = 无节流（多拉一次），不阻断
  }
}

async function writeStateField(field: 'checkedAt' | 'templateCheckedAt', at: number): Promise<void> {
  const path = join(getDataDir(), STATE_FILE)
  await mkdir(dirname(path), { recursive: true })
  const state = readState()
  state[field] = at
  await atomicWriteAsync(path, JSON.stringify(state, null, JSON_INDENT))
}

// ── 拉取薄壳 ─────────────────────────────────────────────────────────

async function fetchCatalogBody(url: string, headers: Record<string, string>): Promise<unknown> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

// ── 凭据解析（只读）──────────────────────────────────────────────────

/**
 * 实例凭据解析：apiKey 字面（非 $env 形态——直拉无 env 注入上下文，$ 开头跳过）
 * → auth.json 存量 key。command（!）形态不算凭据（hasUsableInstanceApiKey 同口径）。
 */
async function resolveInstanceApiKey(
  providerId: string,
  apiKey: unknown,
  readAuthKey: CatalogDiscoverySyncDeps['readAuthKey'],
): Promise<string | undefined> {
  if (typeof apiKey === 'string' && apiKey.trim() !== '' && !apiKey.startsWith('!') && !apiKey.startsWith('$')) {
    return apiKey.trim()
  }
  return readAuthKey(providerId)
}

// ── 快照收录退位 ─────────────────────────────────────────────────────

/** 编译期快照的 provider 模型 id 集合（退位判定：id 进快照 = builtin 接管）。 */
function snapshotModelIds(providerId: string): Set<string> {
  const p = (builtinData.providers ?? []).find(x => x.id === providerId)
  return new Set((p?.models ?? []).map(m => String(m.id)))
}

/**
 * 快照收录退位（锁定为唯一判据）：实例条目 id ∈ 快照集合且未锁定 → 删除
 * （builtin 接管精修元数据）；已锁定 → 保留。返回保留数组与退位 id。
 */
function retireSnapshottedEntries(
  current: readonly InstanceModelEntryLike[],
  snapIds: ReadonlySet<string>,
): { retained: InstanceModelEntryLike[]; retiredIds: string[] } {
  const retained: InstanceModelEntryLike[] = []
  const retiredIds: string[] = []
  for (const entry of current) {
    const id = String(entry.id)
    if (snapIds.has(id) && !isUserLocked(entry)) {
      retiredIds.push(id)
      continue
    }
    retained.push({ ...entry })
  }
  return { retained, retiredIds }
}

// ── 主入口：实例同步通道 ─────────────────────────────────────────────

interface DiscoveryTarget { // oe-exempt:20261226:framework:直拉目标运行时形状（登记表 + opendesign 双通道归一的拉取循环元素契约）
  providerId: string
  profile: Parameters<typeof parseCatalog>[0]
  excludePatterns?: string[]
  modelsUrl?: string
}

/** 直拉目标全集：登记表 + opendesign（/v1/models 增强通道）。 */
function discoveryTargets(): DiscoveryTarget[] {
  const targets: DiscoveryTarget[] = PROVIDER_CATALOG_DISCOVERY.map(c => ({
    providerId: c.providerId,
    profile: c.profile,
    excludePatterns: c.excludePatterns,
    modelsUrl: c.modelsUrl,
  }))
  targets.push({
    providerId: OPENDESIGN_DISCOVERY.providerId,
    profile: OPENDESIGN_DISCOVERY.modelsProfile,
  })
  return targets
}

export async function syncCatalogDiscovery(deps: CatalogDiscoverySyncDeps): Promise<CatalogDiscoveryResult> {
  const result: CatalogDiscoveryResult = { updatedProviders: [] }
  const now = Date.now()
  const { checkedAt } = readState()
  if (checkedAt !== undefined && now - checkedAt < REFRESH_INTERVAL_MS) {
    return result // 节流窗内：直接返回（零网络零写盘）
  }

  let anyFetched = false
  for (const target of discoveryTargets()) {
    const { providerId } = target
    try {
      const cfg = deps.configStore.getProviderConfig(providerId)
      if (!cfg) continue // 未添加实例：无可见性问题，跳过（模板发现通道覆盖 opendesign 展示）
      const config = resolveDiscoveryConfig(providerId)
      const excludePatterns = target.excludePatterns ?? config?.excludePatterns
      const apiKey = await resolveInstanceApiKey(providerId, cfg.apiKey, deps.readAuthKey)
      if (!apiKey) continue // 无可用凭据：跳过（key 可见 = 用户可用边界）
      const url = target.modelsUrl ?? resolveModelsEndpoint(cfg.baseUrl, cfg.api)
      if (!url) continue

      const body = await fetchCatalogBody(url, discoveryAuthHeaderFor(cfg.api, apiKey))
      const discovered = applyExclusions(parseCatalog(target.profile, body), excludePatterns)
      anyFetched = true

      const current = (cfg.models ?? []) as unknown as InstanceModelEntryLike[]
      const { retained, retiredIds } = retireSnapshottedEntries(current, snapshotModelIds(providerId))
      // 本轮退位的 id 不再由直拉追加：官网目录常仍含这些 id，若照常追加会把直拉保守条目
      // 写回 models.json，以 override 优先级重新遮蔽 builtin 精修——退位在同轮内自我抵消，
      // 违背 D10「直拉条目定位 = 临时桥，builtin 收录后自然退位」。退位 id 的执行可见性
      // 由 pi 内置目录承担（锁定条目不退位，不受此过滤影响）。
      const retiredSet = new Set(retiredIds)
      const merged = mergeDiscoveryIntoInstance(
        retained,
        discovered.filter(d => !retiredSet.has(d.id)),
        (d, existing) => buildDiscoveredEntry(providerId, d, existing),
      )
      if (merged.addedIds.length === 0 && merged.updatedIds.length === 0 && retiredIds.length === 0) continue

      await deps.setProvider(providerId, { models: merged.entries as NonNullable<SetProviderInput['models']> })
      result.updatedProviders.push(providerId)
      console.log(
        `[catalog-discovery] ${providerId}: +${merged.addedIds.length} new, ~${merged.updatedIds.length} updated, ` +
          `${merged.skippedLockedIds.length} locked-skipped, ${retiredIds.length} retired-to-builtin` +
          (merged.addedIds.length > 0 ? ` (added: ${merged.addedIds.join(', ')})` : ''),
      )
    } catch (e) {
      // fail-safe：单 provider 失败跳过 + warn，零写盘回退，不阻断其余 provider
      console.warn(
        `[catalog-discovery] ${providerId} sync failed (untouched):`,
        e instanceof Error ? e.message : String(e),
      )
    }
  }
  if (anyFetched) await writeStateField('checkedAt', now)
  return result
}

// ── opendesign 模板发现通道（免 key，M3 展示层消费）──────────────────

/** 模板发现缓存（展示层可选列表增量；非执行配置——用户添加后才进 models.json）。 */
export interface DiscoveryTemplateCache { // oe-exempt:20261226:framework:免 key 发现缓存落盘形状（展示层第三路消费契约，M3 合并视图单实现常态）
  version: 1
  checkedAt: number
  providers: Record<string, { discoveredAt: number; models: DiscoveredModel[] }>
}

export function loadDiscoveryTemplateCache(): DiscoveryTemplateCache | undefined {
  try {
    const res = readJsonFileSync(join(getDataDir(), TEMPLATE_CACHE_FILE))
    if (res.kind !== 'ok' || typeof res.value !== 'object' || res.value === null) return undefined
    const cache = res.value as DiscoveryTemplateCache
    return cache.version === 1 && typeof cache.checkedAt === 'number' && typeof cache.providers === 'object'
      ? cache
      : undefined
  } catch {
    return undefined
  }
}

async function writeTemplateCache(cache: DiscoveryTemplateCache): Promise<void> {
  const path = join(getDataDir(), TEMPLATE_CACHE_FILE)
  await mkdir(dirname(path), { recursive: true })
  await atomicWriteAsync(path, JSON.stringify(cache, null, JSON_INDENT))
}

/**
 * opendesign 免 key 模板发现：公开价格表 → 模型 id 集合 diff 快照 → 缓存落盘。
 * 失败返回 undefined（旧缓存原样保留，展示层回退快照——失败不动）。
 * 仅处理 opendesign（唯一免 key 目录源；其余 provider 的模板层增量走 pi.dev overlay + 精修域）。
 */
export async function refreshDiscoveryTemplateCache(): Promise<DiscoveryTemplateCache | undefined> {
  const now = Date.now()
  const { templateCheckedAt } = readState()
  if (templateCheckedAt !== undefined && now - templateCheckedAt < REFRESH_INTERVAL_MS) {
    return loadDiscoveryTemplateCache() // 节流窗内：返回现有缓存
  }
  try {
    const body = await fetchCatalogBody(OPENDESIGN_DISCOVERY.pricesUrl, {})
    const discovered = parseCatalog(OPENDESIGN_DISCOVERY.pricesProfile, body)
    const cache: DiscoveryTemplateCache = {
      version: 1,
      checkedAt: now,
      providers: {
        [OPENDESIGN_DISCOVERY.providerId]: { discoveredAt: now, models: discovered },
      },
    }
    await writeTemplateCache(cache)
    await writeStateField('templateCheckedAt', now)
    console.log(`[catalog-discovery] template cache: opendesign ${discovered.length} models`)
    return cache
  } catch (e) {
    console.warn(
      '[catalog-discovery] opendesign template fetch failed (cache untouched):',
      e instanceof Error ? e.message : String(e),
    )
    return undefined
  }
}
