/**
 * 单 provider 手动模型列表强制刷新编排（设置页行头「刷新模型」按钮的后端执行体）。
 *
 * 与自动同步 `syncCatalogDiscovery` 的差异与边界：
 * - 不按固定 10 家白名单过滤目标，不按 `checkedAt` 1h 节流——只要该行能解析出可用 API Key
 *   凭据、baseUrl 与模型端点（`resolveModelsEndpoint`）就执行拉取。
 * - 支持实例行（`provider-instances.json` 条目）：
 *   - 凭据与 baseUrl 按实例行 id 经 `resolveCredential` / `resolveBaseUrl` 解析（实例 apiKey
 *     与 base 网关 baseUrl 均走 resolver 唯一通道）；
 *   - base 语义（`instanceOf`）用于查模板 api / 目录 profile / 快照模型 id 过滤与 tier 默认表；
 *   - 新模型落实例自有 `discoveredModels`（完整模型定义，非 models.json override），
 *     由实例注册桥与 `resolveInstanceModels` 共同并入模型集——绕开 `setProvider` 的
 *     `instance_id_occupied` 双向占用守卫与实例行不读 models.json 的结构性差额。
 * - 非实例行（catalog base / custom）沿用 models.json override 写链与 `planProviderDiscovery`
 *   纯规划，与自动同步存储语义一致（pi 原生合并进执行集）。
 * - 事实驱动：仅当拉取、解析、模型落盘全部成功才写 `checkedAt`（lastRefreshAt）；
 *   任一步失败零模型写盘、不更新 checkedAt，返回 `success:false` + 可读 `error` 原因。
 */
import {
  applyExclusions,
  discoveryAuthHeaderFor,
  isUserLocked,
  parseCatalog,
  resolveDiscoveryConfig,
  resolveModelsEndpoint,
  resolveTierMap,
  OPENDESIGN_DISCOVERY,
  type CatalogDiscoveryProfile,
  type DiscoveredModel,
  type ProviderDiscoveryConfig,
} from '@taiji/shared/provider-catalog-discovery'
import type { DiscoveredModelDefinition, ProviderInstance } from '@taiji/shared'
import { join } from 'node:path'
import { getDataDir } from '@taiji/shared/paths'
import {
  defaultFetchCatalog,
  enqueueStateUpdate,
  isRichProfile,
  nodeDiscoveryFileIo,
  planProviderDiscovery,
  readState,
  STATE_FILE,
  type DiscoveryFileIo,
  type DiscoveryModelEntry,
  type FetchCatalogFn,
} from './provider-catalog-discovery.js'
import { getBuiltinTemplateModels, isTaijiExtraProvider } from './provider-catalog-refresh.js'
import type { ResolvedProviderCredential } from './ports/provider-credential-resolver.js'

/** pi modelFromJson 缺省 contextWindow（node_modules dist/core/provider-composer.js `?? 128000` 同源口径）。 */
const FALLBACK_CONTEXT_WINDOW = 128_000
const DEFAULT_INPUT: Array<'text' | 'image'> = ['text']

/** 读取全部 provider 最近一次成功拉取时间（checkedAt）映射：ProviderInfo.modelCatalogRefreshedAt 唯一数据源。 */
export function readDiscoveryCheckedAtMap(
  opts: { fs?: DiscoveryFileIo; dataDir?: string } = {},
): Record<string, number> {
  const fs = opts.fs ?? nodeDiscoveryFileIo
  const dataDir = opts.dataDir ?? getDataDir()
  try {
    const state = readState(fs, join(dataDir, STATE_FILE))
    const out: Record<string, number> = {}
    for (const key of Object.keys(state.providers)) {
      const entry = state.providers[key]
      if (entry) out[key] = entry.checkedAt
    }
    return out
  } catch (e) {
    console.warn('[catalog-discovery] read checkedAt map failed (empty map):', e instanceof Error ? e.message : String(e))
    return {}
  }
}

/** 记录某 provider（行 id，可为实例 id）一次成功拉取的时间戳；内部串行 RMW，写失败只 warn 不否定模型落盘。 */
export function recordDiscoveryCheckedAt(
  providerId: string,
  checkedAt: number,
  opts: { fs?: DiscoveryFileIo; dataDir?: string } = {},
): Promise<void> {
  const fs = opts.fs ?? nodeDiscoveryFileIo
  const dataDir = opts.dataDir ?? getDataDir()
  return enqueueStateUpdate(fs, dataDir, s => ({
    ...s,
    version: 1,
    providers: { ...s.providers, [providerId]: { checkedAt } },
  }))
}

interface ProviderModelRefreshDeps { // oe-exempt:20261228:framework:单 provider 刷新 DI 窄端口（生产装配与单测内存桩双实现面，与 DiscoveryFileIo 同型）
  /** 按 provider 行 id 查实例（非实例行返回 undefined）。 */
  getInstance: (providerId: string) => ProviderInstance | undefined
  /** 写实例 `discoveredModels`（生产 = ProviderInstancesStore.update 窄入口）。 */
  writeInstanceDiscoveredModels: (providerId: string, models: DiscoveredModelDefinition[]) => Promise<boolean>
  /** 读 models.json provider 配置（非实例行 override 基线与 custom api/baseUrl 读取）。 */
  getModelsJsonConfig: (providerId: string) => { api?: string; models?: DiscoveryModelEntry[] } | undefined
  /** 非实例行 models 写盘入口（生产 = ConfigService.setProvider `{ models }` 同通道）。 */
  writeModelsJsonModels: (providerId: string, models: DiscoveryModelEntry[]) => Promise<unknown>
  /** 凭据解析唯一通道（生产 = resolver.resolveProviderCredential）。 */
  resolveCredential: (providerId: string) => Promise<ResolvedProviderCredential | undefined>
  /** 生效 baseUrl 解析唯一通道（生产 = resolver.resolveProviderBaseUrl）。 */
  resolveBaseUrl: (providerId: string) => string | undefined
  fetchCatalog?: FetchCatalogFn
  now?: () => number
  fs?: DiscoveryFileIo
  dataDir?: string
}

type ProviderModelRefreshCoreResult = {
  providerId: string
  success: boolean
  addedCount: number
  addedIds: string[]
  lastRefreshAt?: number
  error?: string
}

function failureResult(providerId: string, error: string): ProviderModelRefreshCoreResult {
  return { providerId, success: false, addedCount: 0, addedIds: [], error }
}

/** 拉取/解析错误 → 面向用户可读原因（保留 HTTP 状态码与超时等事实，不含凭据内容）。 */
export function describeModelFetchError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e)
  const name = e instanceof Error ? e.name : ''
  if (name === 'TimeoutError' || name === 'AbortError') return '请求模型端点超时（4s），请检查网络或 baseUrl 后重试'
  if (msg.startsWith('HTTP ')) return `请求模型端点失败（${msg}），请检查 API Key 是否有效及网关地址`
  if (msg.includes('parsed to zero models')) return '模型端点返回了 0 个可识别的对话模型，现有列表保持不变'
  if (msg.includes('no data/models array') || msg.includes('body is not an object')) {
    return '模型端点响应不是标准的模型列表格式（缺少 data/models 数组）'
  }
  return `拉取模型列表失败：${msg}`
}

function minPositiveContextWindow(entries: ReadonlyArray<{ contextWindow?: number }>): number | undefined {
  const values = entries
    .map(e => e.contextWindow)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0)
  return values.length > 0 ? Math.min(...values) : undefined
}

function definedPatch(d: DiscoveredModel): Partial<DiscoveredModelDefinition> {
  return {
    ...(d.name !== undefined ? { name: d.name } : {}),
    ...(d.contextWindow !== undefined ? { contextWindow: d.contextWindow } : {}),
    ...(d.maxTokens !== undefined ? { maxTokens: d.maxTokens } : {}),
    ...(d.input !== undefined ? { input: d.input } : {}),
    ...(d.reasoning !== undefined ? { reasoning: d.reasoning } : {}),
    ...(d.thinkingLevelMap !== undefined ? { thinkingLevelMap: { ...d.thinkingLevelMap } } : {}),
  }
}

/**
 * 实例增量完整模型条目合成：官网响应富字段 > 既有条目/模板同构字段 > 显式解析的 api/baseUrl
 * 与 pi 默认值兜底。保证每条都有 api、baseUrl、contextWindow、input，注册进 pi 不依赖 base 折叠。
 * name 兜底只落自身 id，绝不继承同族其它条目的 name（name 是 per-model 语义，从 references[0]
 * 继承会把整族 discovered 条目改名成第一个条目的显示名——claude-haiku-5.5 事故根因）。
 */
function buildInstanceDiscoveredEntry(
  baseId: string,
  d: DiscoveredModel,
  references: ReadonlyArray<{ name?: string; api?: string; baseUrl?: string; contextWindow?: number; input?: Array<'text' | 'image'>; compat?: Record<string, unknown> }>,
  endpointDefaults: { api: string; baseUrl: string },
): DiscoveredModelDefinition {
  const inheritFrom = references[0]
  const tierMap = d.thinkingLevelMap ?? resolveTierMap(baseId)
  return {
    id: d.id,
    name: d.name ?? d.id,
    api: endpointDefaults.api,
    baseUrl: endpointDefaults.baseUrl,
    contextWindow: d.contextWindow ?? minPositiveContextWindow(references) ?? FALLBACK_CONTEXT_WINDOW,
    reasoning: d.reasoning ?? true,
    input: d.input ?? inheritFrom?.input ?? [...DEFAULT_INPUT],
    ...(d.maxTokens !== undefined ? { maxTokens: d.maxTokens } : {}),
    ...(tierMap ? { thinkingLevelMap: { ...tierMap } } : {}),
    ...(inheritFrom?.compat !== undefined ? { compat: inheritFrom.compat } : {}),
    discoveredFromCatalog: true,
  }
}

/**
 * 实例 `discoveredModels` 纯合并（不覆盖同 id base 快照 id、尊重 userLocked、id-only 不改已有条目）：
 * 与 runtime `resolveInstanceModels` / pi 桥的「base 模型优先、只追加非重复新 id」规则配套。
 */
export function planInstanceDiscoveredModels(
  baseId: string,
  profile: CatalogDiscoveryProfile,
  before: readonly DiscoveredModelDefinition[],
  discovered: readonly DiscoveredModel[],
  endpointDefaults: { api: string; baseUrl: string },
): { next: DiscoveredModelDefinition[]; addedIds: string[] } {
  const templates = getBuiltinTemplateModels(baseId)
  const templateIds = new Set(templates.map(t => String(t.id)))
  const taijiExtra = isTaijiExtraProvider(baseId)
  const candidates = discovered.filter(d => taijiExtra || !templateIds.has(d.id))
  const rich = isRichProfile(profile)
  const references = [...before, ...templates]
  const next = before.map(e => ({ ...e }))
  const indexById = new Map(next.map((e, i) => [e.id, i]))
  const addedIds: string[] = []

  for (const d of candidates) {
    const idx = indexById.get(d.id)
    if (idx === undefined) {
      next.push(buildInstanceDiscoveredEntry(baseId, d, references, endpointDefaults))
      indexById.set(d.id, next.length - 1)
      addedIds.push(d.id)
      continue
    }
    const cur = next[idx]
    if (isUserLocked(cur) || !rich) continue
    // name 归真：discoveredModels 全部系统写入（实例行 UI 只读，无用户手编通道），
    // 官网未给 name 时归位为 id——洗掉继承污染的旧值（同 claude-haiku-5.5 事故）。
    next[idx] = { ...cur, ...definedPatch(d), name: d.name ?? d.id }
  }
  return { next, addedIds }
}

/**
 * opendesign 不在 PROVIDER_CATALOG_DISCOVERY 登记表（双 profile provider，配置在 OPENDESIGN_DISCOVERY），
 * 自动同步 discoveryTargets() 显式追加其 /models profile；手动单 provider 刷新在此对齐同源 profile。
 * 不对齐会缺省落 'rich-openai'，读不到 metadata.context_limit / architecture.input_modalities 富字段。
 */
function resolveManualDiscoveryConfig(baseId: string): ProviderDiscoveryConfig | undefined {
  if (baseId !== OPENDESIGN_DISCOVERY.providerId) return undefined
  return { providerId: OPENDESIGN_DISCOVERY.providerId, profile: OPENDESIGN_DISCOVERY.modelsProfile }
}

function resolveSnapshotApi(baseId: string): string | undefined {
  for (const m of getBuiltinTemplateModels(baseId)) {
    if (typeof m.api === 'string' && m.api !== '') return m.api
  }
  return undefined
}

type CredentialResolution = { ok: true; apiKey: string } | { ok: false; error: string }

async function resolveManualFetchCredential(
  deps: ProviderModelRefreshDeps,
  providerId: string,
): Promise<CredentialResolution> {
  let cred: ResolvedProviderCredential | undefined
  try {
    cred = await deps.resolveCredential(providerId)
  } catch (e) {
    return { ok: false, error: `凭据读取失败：${e instanceof Error ? e.message : String(e)}` }
  }
  if (!cred) return { ok: false, error: '未配置可用的凭据，请先填入 API Key 后再刷新模型列表' }
  if ('unsupported' in cred) {
    return { ok: false, error: `当前凭据无法直接用于拉取（${cred.unsupported}），请检查环境变量是否已在应用中生效` }
  }
  if (cred.kind !== 'api_key') {
    return { ok: false, error: `当前凭据类型为 ${cred.kind}，端点直拉仅支持 API Key 凭据` }
  }
  const apiKey = cred.key.trim()
  if (apiKey === '') return { ok: false, error: 'API Key 为空，无法拉取模型列表' }
  return { ok: true, apiKey }
}

type FetchTargetResolution =
  | { ok: true; endpoint: string; apiKey: string; api: string | undefined; baseUrl: string; profile: CatalogDiscoveryProfile; fetchCatalog: FetchCatalogFn }
  | { ok: false; error: string }

function resolveManualFetchTarget(
  deps: ProviderModelRefreshDeps,
  providerId: string,
  baseId: string,
  apiKey: string,
): FetchTargetResolution {
  const instance = deps.getInstance(providerId)
  const discoveryCfg = resolveDiscoveryConfig(baseId) ?? resolveManualDiscoveryConfig(baseId)
  const baseUrl = deps.resolveBaseUrl(providerId)
  if (!baseUrl) return { ok: false, error: '未能解析该 provider 的 baseUrl，无法推导模型端点' }

  const cfg = deps.getModelsJsonConfig(providerId)
  const api = cfg?.api ?? resolveSnapshotApi(baseId) ?? instance?.discoveredModels?.[0]?.api
  const endpoint = discoveryCfg?.modelsUrl ?? resolveModelsEndpoint(baseUrl, api)
  if (!endpoint) return { ok: false, error: '无法从当前 baseUrl 与协议推导 /models 端点，请检查接口类型设置' }

  return {
    ok: true,
    endpoint,
    apiKey,
    api,
    baseUrl,
    profile: discoveryCfg?.profile ?? 'rich-openai',
    fetchCatalog: deps.fetchCatalog ?? defaultFetchCatalog,
  }
}

type PersistResolution =
  | { ok: true; addedIds: string[]; persistedAt: number | undefined }
  | { ok: false; error: string }

async function persistManualRefreshModels(
  deps: ProviderModelRefreshDeps,
  providerId: string,
  profile: CatalogDiscoveryProfile,
  discovered: DiscoveredModel[],
  target: { api: string | undefined; baseUrl: string; baseId: string; isInstance: boolean },
): Promise<PersistResolution> {
  let addedIds: string[]
  if (target.isInstance) {
    // 网络拉取完成后重读最新实例增量基线（不拿拉取前快照覆盖拉取窗口内的并发改动）
    const latestDiscovered = deps.getInstance(providerId)?.discoveredModels ?? []
    const plan = planInstanceDiscoveredModels(
      target.baseId,
      profile,
      latestDiscovered,
      discovered,
      { api: target.api ?? 'openai-completions', baseUrl: target.baseUrl },
    )
    const written = await deps.writeInstanceDiscoveredModels(providerId, plan.next)
    if (!written) return { ok: false, error: '实例配置已不存在或写入失败，未保存刷新结果' }
    addedIds = plan.addedIds
  } else {
    const before = deps.getModelsJsonConfig(providerId)?.models ?? []
    const plan = planProviderDiscovery(providerId, profile, before, discovered)
    await deps.writeModelsJsonModels(providerId, plan.next)
    addedIds = plan.addedIds
  }

  const fetchedAt = (deps.now ?? Date.now)()
  await recordDiscoveryCheckedAt(providerId, fetchedAt, { fs: deps.fs, dataDir: deps.dataDir })
  const persistedAt = readDiscoveryCheckedAtMap({ fs: deps.fs, dataDir: deps.dataDir })[providerId]
  return { ok: true, addedIds, persistedAt }
}

/**
 * 执行一次单 provider 强制拉取（调用方负责广播 provider 列表与触发运行中 pi 会话快照刷新）。
 * 并发双击防重由前端按钮 loading 态 + handler 侧调用方守卫承担；本函数每次调用独立拉取（手动语义）。
 */
export async function refreshSingleProviderModels(
  deps: ProviderModelRefreshDeps,
  providerId: string,
): Promise<ProviderModelRefreshCoreResult> {
  const instance = deps.getInstance(providerId)
  const baseId = instance?.instanceOf ?? providerId
  const discoveryCfg = resolveDiscoveryConfig(baseId)

  const cred = await resolveManualFetchCredential(deps, providerId)
  if (!cred.ok) return failureResult(providerId, cred.error)

  const target = resolveManualFetchTarget(deps, providerId, baseId, cred.apiKey)
  if (!target.ok) return failureResult(providerId, target.error)

  let discovered: DiscoveredModel[]
  try {
    const body = await target.fetchCatalog(target.endpoint, discoveryAuthHeaderFor(target.api, target.apiKey))
    discovered = applyExclusions(parseCatalog(target.profile, body), discoveryCfg?.excludePatterns)
  } catch (e) {
    return failureResult(providerId, describeModelFetchError(e))
  }

  try {
    const persisted = await persistManualRefreshModels(deps, providerId, target.profile, discovered, {
      api: target.api,
      baseUrl: target.baseUrl,
      baseId,
      isInstance: instance !== undefined,
    })
    if (!persisted.ok) return failureResult(providerId, persisted.error)
    return {
      providerId,
      success: true,
      addedCount: persisted.addedIds.length,
      addedIds: persisted.addedIds,
      ...(persisted.persistedAt !== undefined ? { lastRefreshAt: persisted.persistedAt } : {}),
    }
  } catch (e) {
    return failureResult(providerId, `模型列表写盘失败：${e instanceof Error ? e.message : String(e)}`)
  }
}
