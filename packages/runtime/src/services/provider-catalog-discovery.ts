/**
 * Provider 官网目录直拉服务（实例同步通道 + opendesign 免 key 模板发现通道）。
 *
 * 设计全文与覆盖语义矩阵：.tmp/plans/taiji-provider-opendesign-key-/design.md（D2/D5/D8/D10）。
 *
 * ── 端点与凭据（MF-1 / MF-5）─────────────────────────────────────────
 * - catalog provider 在 models.json 中经启动清洗剥除 provider 级 `api` / 未标网关的 `baseUrl`
 *   （pi-provider-store stripCatalogProviderLevelKeys）——绝不从 cfg 读这两个键。
 * - 生效 baseUrl = deps.resolveBaseUrl（生产绑定 IProviderCredentialResolver.resolveProviderBaseUrl，
 *   含用户网关回退与内置快照回退）；api = 快照模板首模型 `api`（模型级 api 是权威归属）。
 * - 凭据 = deps.resolveCredential（生产绑定 resolveProviderCredential，单源优先级与 $ENV 展开）；
 *   只消费 kind==='api_key' 明文 key，OAuth / unsupported 跳过并 log，凭据零写入。
 *
 * ── 物化与退位（MF-2 / MF-3）─────────────────────────────────────────
 * - 直拉只追加「快照没有、实例也没有」的新 id，条目持久落 `discoveredFromCatalog: true`
 *   （models.json 来源标记，与 ProviderInfo 展示层同名标记语义不同：已落盘条目可执行）。
 * - 快照收录退位只删「`discoveredFromCatalog === true` 且未锁定且 id ∈ 快照」的条目；
 *   无标记条目（用户手改 / 域 5 物化）永不退位；isTaijiExtraProvider 整体跳过退位（C-ext-32）。
 *
 * ── 节流、并发与状态（MF-6 / data-gov）────────────────────────────────
 * - 按 provider 维度节流：仅成功拉取的 provider 落 `state.providers[id].checkedAt`，
 *   失败的 provider 下次进页立即重试；模板通道用 `state.templateCheckedAt`。
 * - 状态文件 `{ version: 1, providers, templateCheckedAt? }`（兼容旧无 version 合法文件）；
 *   损坏/数组/非法 checkedAt → warn（含路径）后按空状态重建；写状态失败只 warn，不吞 updatedProviders。
 * - 模块级 in-flight Promise 去重并发触发；网络拉取后重读最新 models 按 id 差量应用，不整表覆盖并发编辑。
 */
import { join } from 'node:path'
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
  type CatalogDiscoveryProfile,
  type DiscoveredModel,
} from '@taiji/shared/provider-catalog-discovery'
import { getDataDir } from '@taiji/shared/paths'
import type { IConfigStore } from './ports/config.js'
import type { SetProviderInput } from './provider-config-helper.js'
import type { ResolvedProviderCredential } from './ports/provider-credential-resolver.js'
import { readJsonFileSync, type JsonFileRead } from '../utils/json-store.js'
import { atomicWriteAsync, ensureDir } from '../utils/fs-utils.js'
import { getBuiltinTemplateModels, isTaijiExtraProvider } from './provider-catalog-refresh.js'

const REQUEST_TIMEOUT_MS = 4000
/** checkedAt 节流窗（拉取节流非判死逻辑，ADR-0190 合规；对齐 remote-config-fetch）。 */
const REFRESH_INTERVAL_MS = 3_600_000
export const STATE_FILE = 'provider-catalog-discovery-state.json'
const TEMPLATE_CACHE_FILE = 'provider-catalog-discovery.json'
const JSON_INDENT = 2

/** models.json 写链入参的模型对象形态（SetProviderInput 直接消费，免整表 cast）。 */
export type DiscoveryModelEntry = Extract<NonNullable<SetProviderInput['models']>[number], { id: string }>
export type FetchCatalogFn = (url: string, headers: Record<string, string>) => Promise<unknown>

/** 文件存取端口（生产绑现有 utils 原子写/三态读；测试注入内存实现，默认单测不触 fs）。 */
export interface DiscoveryFileIo { // oe-exempt:20261226:framework:直拉状态与缓存文件存取窄端口（C-comm-03 DI 面）
  readJson: (filePath: string) => JsonFileRead
  writeJsonAtomic: (filePath: string, content: string) => Promise<void>
  ensureDir: (dirPath: string) => void
}

export const nodeDiscoveryFileIo: DiscoveryFileIo = {
  readJson: readJsonFileSync,
  writeJsonAtomic: (filePath, content) => atomicWriteAsync(filePath, content),
  ensureDir: dirPath => ensureDir(dirPath),
}

export const defaultFetchCatalog: FetchCatalogFn = async (url, headers) => {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

export interface CatalogDiscoverySyncDeps { // oe-exempt:20261226:framework:直拉同步依赖注入面（编排与 IO/时钟/凭据解耦）
  configStore: IConfigStore
  /** provider 保存入口（生产 = ConfigService.setProvider：实例占用守卫随入口带入）。 */
  setProvider: (providerId: string, data: SetProviderInput) => Promise<unknown>
  /** 凭据解析唯一通道（生产 = providerCredentialResolver.resolveProviderCredential）。 */
  resolveCredential: (providerId: string) => Promise<ResolvedProviderCredential | undefined>
  /** 生效 baseUrl 解析（生产 = providerCredentialResolver.resolveProviderBaseUrl，含网关回退）。 */
  resolveBaseUrl: (providerId: string) => string | undefined
  fetchCatalog?: FetchCatalogFn
  now?: () => number
  fs?: DiscoveryFileIo
  dataDir?: string
}

export interface CatalogDiscoveryResult { // oe-exempt:20261226:framework:同族返回形状（RemoteProviderSyncResult 对齐，调用方统一消费 updatedProviders）
  updatedProviders: string[]
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isNonNegativeFinite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0
}

function isModelInputEntry(v: unknown): v is DiscoveryModelEntry {
  return isRecord(v) && typeof v.id === 'string' && v.id.trim() !== ''
}

function toModelInputEntries(entries: readonly Record<string, unknown>[]): DiscoveryModelEntry[] {
  return entries.filter(isModelInputEntry)
}

// ── 节流状态（version:1 envelope，按 provider 维度 checkedAt）────────────────────

export interface DiscoveryState { // oe-exempt:20261226:framework:节流状态文件持久化契约
  version: 1
  /** 各实例 provider 最近一次成功拉取时间戳（ms）；失败的 provider 不落 → 下次进页立即重试 */
  providers: Record<string, { checkedAt: number }>
  /** opendesign 免 key 模板发现通道最近一次成功拉取（ms） */
  templateCheckedAt?: number
}

function emptyDiscoveryState(): DiscoveryState {
  return { version: 1, providers: {} }
}

/** 纯校验：非法 version / 数组 / 非对象 / 非法时间戳 → error 文案（调用方 warn 后重建空状态）。 */
export function validateDiscoveryState(value: unknown): { state: DiscoveryState; error?: string } {
  if (!isRecord(value)) return { state: emptyDiscoveryState(), error: 'root is not a plain object' }
  if (value.version !== undefined && value.version !== 1) {
    return { state: emptyDiscoveryState(), error: `unsupported version: ${String(value.version)}` }
  }
  const rawProviders = value.providers
  if (rawProviders !== undefined && !isRecord(rawProviders)) {
    return { state: emptyDiscoveryState(), error: 'providers is not an object' }
  }
  const providers: Record<string, { checkedAt: number }> = {}
  for (const [id, entry] of Object.entries(rawProviders ?? {})) {
    if (!isRecord(entry) || !isNonNegativeFinite(entry.checkedAt)) {
      return { state: emptyDiscoveryState(), error: `invalid providers.${id}.checkedAt` }
    }
    providers[id] = { checkedAt: entry.checkedAt }
  }
  if (value.templateCheckedAt !== undefined && !isNonNegativeFinite(value.templateCheckedAt)) {
    return { state: emptyDiscoveryState(), error: 'invalid templateCheckedAt' }
  }
  return {
    state: {
      version: 1,
      providers,
      ...(value.templateCheckedAt !== undefined ? { templateCheckedAt: value.templateCheckedAt } : {}),
    },
  }
}

export function readState(fs: DiscoveryFileIo, path: string): DiscoveryState {
  const res = fs.readJson(path)
  if (res.kind === 'missing') return emptyDiscoveryState()
  if (res.kind === 'corrupt') {
    console.warn('[catalog-discovery] state file unreadable/corrupt, rebuilding empty state:', path, String(res.cause))
    return emptyDiscoveryState()
  }
  const checked = validateDiscoveryState(res.value)
  if (checked.error) {
    console.warn('[catalog-discovery] state shape invalid, rebuilding empty state:', path, checked.error)
  }
  return checked.state
}

function isThrottled(checkedAt: number | undefined, now: number): boolean {
  return checkedAt !== undefined && now - checkedAt < REFRESH_INTERVAL_MS
}

// 模块内 Promise 串行链：状态 RMW（读整文件→改字段→原子重写）不并发交错丢字段；失败只 warn 不上抛。
let stateWriteChain: Promise<void> = Promise.resolve()

export function enqueueStateUpdate(
  fs: DiscoveryFileIo,
  dataDir: string,
  mutate: (state: DiscoveryState) => DiscoveryState,
): Promise<void> {
  const run = stateWriteChain.then(async () => {
    try {
      const next = mutate(readState(fs, join(dataDir, STATE_FILE)))
      fs.ensureDir(dataDir)
      await fs.writeJsonAtomic(join(dataDir, STATE_FILE), JSON.stringify(next, null, JSON_INDENT))
    } catch (e) {
      // 降级策略：节流状态只是拉取节流簿记，写失败仅意味着下次多拉一次——不否定已落盘的模型/缓存结果
      console.warn(
        '[catalog-discovery] state write failed (ignored; model/cache results kept):',
        e instanceof Error ? e.message : String(e),
      )
    }
  })
  stateWriteChain = run.catch(() => undefined)
  return run
}

// ── 纯规划函数（退位 / 差量）────────────────────────────────────────

function snapshotModelIds(providerId: string): Set<string> {
  return new Set(getBuiltinTemplateModels(providerId).map(m => String(m.id)))
}

function snapshotApi(providerId: string): string | undefined {
  const api = getBuiltinTemplateModels(providerId)[0]?.api
  return typeof api === 'string' && api !== '' ? api : undefined
}

/**
 * 快照收录退位（纯）：只删「discoveredFromCatalog === true 且未锁定且 id ∈ 快照」的条目；
 * taijiExtra provider 整体跳过（不在 pi 上游 catalog，models.json 是其唯一执行来源，C-ext-32）。
 */
export function retireDiscoveredSnapshotEntries(
  current: readonly DiscoveryModelEntry[],
  providerId: string,
): { retained: DiscoveryModelEntry[]; retiredIds: string[] } {
  if (isTaijiExtraProvider(providerId)) return { retained: current.map(e => ({ ...e })), retiredIds: [] }
  const snapIds = snapshotModelIds(providerId)
  const retained: DiscoveryModelEntry[] = []
  const retiredIds: string[] = []
  for (const entry of current) {
    if (entry.discoveredFromCatalog === true && !isUserLocked(entry) && snapIds.has(entry.id)) {
      retiredIds.push(entry.id)
      continue
    }
    retained.push({ ...entry })
  }
  return { retained, retiredIds }
}

export interface DiscoveryDelta { // oe-exempt:20261226:framework:按 id 差量（写盘前应用到最新 models，不整表覆盖并发编辑）
  removedIds: string[]
  upserts: Array<{ id: string; entry: DiscoveryModelEntry; base: DiscoveryModelEntry | undefined }>
}

/** 对比规划前后数组产出按 id 差量（纯）。 */
export function computeDiscoveryDelta(
  before: readonly DiscoveryModelEntry[],
  after: readonly DiscoveryModelEntry[],
): DiscoveryDelta {
  const beforeById = new Map(before.map(e => [e.id, e]))
  const afterIds = new Set(after.map(e => e.id))
  const removedIds = before.filter(e => !afterIds.has(e.id)).map(e => e.id)
  const upserts: DiscoveryDelta['upserts'] = []
  for (const entry of after) {
    const base = beforeById.get(entry.id)
    if (base === undefined || JSON.stringify(base) !== JSON.stringify(entry)) upserts.push({ id: entry.id, entry, base })
  }
  return { removedIds, upserts }
}

function mergeUpsertOntoLatest(latest: DiscoveryModelEntry, upsert: DiscoveryDelta['upserts'][number]): DiscoveryModelEntry {
  if (isUserLocked(latest)) return latest // 并发窗口内用户刚锁定 → 尊重锁定不覆盖
  if (!upsert.base) return { ...upsert.entry }
  const patch: Record<string, unknown> = {}
  const baseRecord: Record<string, unknown> = { ...upsert.base }
  for (const [k, v] of Object.entries(upsert.entry)) {
    if (k === 'userLocked' || k === 'discoveredFromCatalog') continue
    if (JSON.stringify(baseRecord[k]) !== JSON.stringify(v)) patch[k] = v
  }
  return Object.assign({}, latest, patch)
}

/** 把差量按 id 应用到写盘前重读的最新 models 数组（纯：不动他人并发增删/锁定）。 */
export function applyDiscoveryDeltaToLatest(
  latest: readonly DiscoveryModelEntry[],
  delta: DiscoveryDelta,
): DiscoveryModelEntry[] {
  const removedSet = new Set(delta.removedIds)
  const out: DiscoveryModelEntry[] = []
  for (const entry of latest) {
    if (removedSet.has(entry.id) && entry.discoveredFromCatalog === true && !isUserLocked(entry)) continue
    out.push({ ...entry })
  }
  const byId = new Map(out.map((e, i) => [e.id, i]))
  for (const upsert of delta.upserts) {
    const idx = byId.get(upsert.id)
    if (idx === undefined) {
      if (!removedSet.has(upsert.id)) {
        byId.set(upsert.id, out.length)
        out.push({ ...upsert.entry })
      }
      continue
    }
    out[idx] = mergeUpsertOntoLatest(out[idx], upsert)
  }
  return out
}

export function isRichProfile(profile: CatalogDiscoveryProfile): boolean {
  return profile !== 'id-only' && profile !== 'opendesign-prices'
}

export interface ProviderDiscoveryPlan { // oe-exempt:20261226:framework:单 provider 纯规划结果（差量与写盘判定消费）
  next: DiscoveryModelEntry[]
  addedIds: string[]
  updatedIds: string[]
  retiredIds: string[]
  skippedLockedIds: string[]
}

/** 纯规划：退位直拉旧条目 → 过滤快照内 id（taijiExtra 除外）→ 合并官网发现。 */
export function planProviderDiscovery(
  providerId: string,
  profile: CatalogDiscoveryProfile,
  before: readonly DiscoveryModelEntry[],
  discovered: readonly DiscoveredModel[],
): ProviderDiscoveryPlan {
  const { retained, retiredIds } = retireDiscoveredSnapshotEntries(before, providerId)
  const taijiExtra = isTaijiExtraProvider(providerId)
  const snapIds = snapshotModelIds(providerId)
  const candidates = discovered.filter(d => taijiExtra || !snapIds.has(d.id))
  const templates = getBuiltinTemplateModels(providerId).filter(isModelInputEntry)
  const merged = mergeDiscoveryIntoInstance(
    retained,
    candidates,
    (d, existing) => buildDiscoveredEntry(providerId, d, existing.length > 0 ? existing : templates),
    { richProfile: isRichProfile(profile) },
  )
  const next = toModelInputEntries(merged.entries)
  return {
    next,
    addedIds: merged.addedIds,
    updatedIds: merged.updatedIds,
    retiredIds,
    skippedLockedIds: merged.skippedLockedIds,
  }
}

// ── 主入口：实例同步通道（模块级 in-flight 去重）────────────────────

interface DiscoveryTarget { // oe-exempt:20261226:framework:直拉目标运行时形状（登记表 + opendesign 双通道归一）
  providerId: string
  profile: CatalogDiscoveryProfile
  excludePatterns?: string[]
  modelsUrl?: string
}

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

let inFlightSync: Promise<CatalogDiscoveryResult> | null = null

export function syncCatalogDiscovery(deps: CatalogDiscoverySyncDeps): Promise<CatalogDiscoveryResult> {
  if (inFlightSync) return inFlightSync
  const run = runCatalogDiscoverySync(deps).finally(() => {
    if (inFlightSync === run) inFlightSync = null
  })
  inFlightSync = run
  return run
}

/** 提取明文 api_key；OAuth / unsupported 跳过并 log（不拿 token / command 串打官网）。 */
async function resolvePlainApiKey(deps: CatalogDiscoverySyncDeps, providerId: string): Promise<string | undefined> {
  const cred = await deps.resolveCredential(providerId)
  if (!cred) return undefined
  if ('unsupported' in cred) {
    console.log(`[catalog-discovery] ${providerId}: skip unsupported credential (${cred.unsupported})`)
    return undefined
  }
  if (cred.kind !== 'api_key') {
    console.log(`[catalog-discovery] ${providerId}: skip non-api_key credential (${cred.kind})`)
    return undefined
  }
  return cred.key.trim() !== '' ? cred.key : undefined
}

type ResolvedSyncDeps = Omit<CatalogDiscoverySyncDeps, 'fs' | 'now' | 'fetchCatalog' | 'dataDir'> & {
  fs: DiscoveryFileIo
  now: () => number
  fetchCatalog: FetchCatalogFn
  dataDir: string
}

function resolveSyncDeps(deps: CatalogDiscoverySyncDeps): ResolvedSyncDeps {
  return {
    ...deps,
    fs: deps.fs ?? nodeDiscoveryFileIo,
    now: deps.now ?? Date.now,
    fetchCatalog: deps.fetchCatalog ?? defaultFetchCatalog,
    dataDir: deps.dataDir ?? getDataDir(),
  }
}

function resolveTargetEndpoint(
  ctx: ResolvedSyncDeps,
  target: DiscoveryTarget,
): { url: string; api: string | undefined } | undefined {
  const api = snapshotApi(target.providerId)
  const url = target.modelsUrl ?? resolveModelsEndpoint(ctx.resolveBaseUrl(target.providerId), api)
  if (!url) {
    console.warn(`[catalog-discovery] ${target.providerId}: no derivable models endpoint, skipped`)
    return undefined
  }
  return { url, api }
}

function excludePatternsFor(target: DiscoveryTarget): string[] | undefined {
  return target.excludePatterns ?? resolveDiscoveryConfig(target.providerId)?.excludePatterns
}

async function fetchTargetModels(
  ctx: ResolvedSyncDeps,
  target: DiscoveryTarget,
  ep: { url: string; api: string | undefined },
  apiKey: string,
): Promise<DiscoveredModel[]> {
  const body = await ctx.fetchCatalog(ep.url, discoveryAuthHeaderFor(ep.api, apiKey))
  return applyExclusions(parseCatalog(target.profile, body), excludePatternsFor(target))
}

/** 写盘前重读最新 models 并把差量按 id 应用（不整表覆盖拉取窗口内的并发编辑）。 */
function mergeOntoLatestModels(
  ctx: ResolvedSyncDeps,
  providerId: string,
  profile: CatalogDiscoveryProfile,
  before: DiscoveryModelEntry[],
  discovered: readonly DiscoveredModel[],
): { next: DiscoveryModelEntry[]; latest: DiscoveryModelEntry[]; plan: ProviderDiscoveryPlan } {
  const plan = planProviderDiscovery(providerId, profile, before, discovered)
  const latestCfg = ctx.configStore.getProviderConfig(providerId)
  const latest: DiscoveryModelEntry[] = latestCfg?.models ?? []
  const next = applyDiscoveryDeltaToLatest(latest, computeDiscoveryDelta(before, plan.next))
  return { next, latest, plan }
}

async function commitIfChanged(
  ctx: ResolvedSyncDeps,
  providerId: string,
  merged: { next: DiscoveryModelEntry[]; latest: DiscoveryModelEntry[]; plan: ProviderDiscoveryPlan },
  fetchedAt: number,
): Promise<{ updated: boolean; checkedAt?: number }> {
  if (JSON.stringify(merged.next) === JSON.stringify(merged.latest)) return { updated: false, checkedAt: fetchedAt }
  await ctx.setProvider(providerId, { models: merged.next })
  const { plan } = merged
  console.log(
    `[catalog-discovery] ${providerId}: +${plan.addedIds.length} new, ~${plan.updatedIds.length} updated, ` +
      `${plan.skippedLockedIds.length} locked-skipped, ${plan.retiredIds.length} retired-to-builtin` +
      (plan.addedIds.length > 0 ? ` (added: ${plan.addedIds.join(', ')})` : ''),
  )
  return { updated: true, checkedAt: fetchedAt }
}

async function syncOneProvider(
  ctx: ResolvedSyncDeps,
  target: DiscoveryTarget,
  checkedAtForTarget: number | undefined,
  nowMs: number,
): Promise<{ updated: boolean; checkedAt?: number }> {
  const { providerId } = target
  if (isThrottled(checkedAtForTarget, nowMs)) return { updated: false }
  const cfg = ctx.configStore.getProviderConfig(providerId)
  if (!cfg) return { updated: false } // 未添加实例：跳过（opendesign 展示由模板发现通道覆盖）
  const apiKey = await resolvePlainApiKey(ctx, providerId)
  if (!apiKey) return { updated: false }
  const ep = resolveTargetEndpoint(ctx, target)
  if (!ep) return { updated: false }
  const discovered = await fetchTargetModels(ctx, target, ep, apiKey)
  const merged = mergeOntoLatestModels(ctx, providerId, target.profile, cfg.models ?? [], discovered)
  return commitIfChanged(ctx, providerId, merged, ctx.now())
}

interface TargetSyncOutcome { // oe-exempt:20261226:framework:单目标安全执行结果（节流记录与写盘信号聚合用）
  providerId: string
  updated: boolean
  checkedAt?: number
}

async function syncTargetSafely(
  ctx: ResolvedSyncDeps,
  target: DiscoveryTarget,
  checkedAtForTarget: number | undefined,
): Promise<TargetSyncOutcome> {
  try {
    const r = await syncOneProvider(ctx, target, checkedAtForTarget, ctx.now())
    return { providerId: target.providerId, updated: r.updated, ...(r.checkedAt !== undefined ? { checkedAt: r.checkedAt } : {}) }
  } catch (e) {
    // 降级策略：单 provider 拉取/解析/写盘失败仅 warn 跳过（零写盘回退，且不落该 provider checkedAt），不阻断其余目标
    console.warn(
      `[catalog-discovery] ${target.providerId} sync failed (untouched):`,
      e instanceof Error ? e.message : String(e),
    )
    return { providerId: target.providerId, updated: false }
  }
}

async function runCatalogDiscoverySync(deps: CatalogDiscoverySyncDeps): Promise<CatalogDiscoveryResult> {
  const ctx = resolveSyncDeps(deps)
  const initialState = readState(ctx.fs, join(ctx.dataDir, STATE_FILE))
  const outcomes: TargetSyncOutcome[] = []
  for (const target of discoveryTargets()) {
    outcomes.push(await syncTargetSafely(ctx, target, initialState.providers[target.providerId]?.checkedAt))
  }
  const checkedAtUpdates: Record<string, { checkedAt: number }> = {}
  for (const o of outcomes) {
    if (o.checkedAt !== undefined) checkedAtUpdates[o.providerId] = { checkedAt: o.checkedAt }
  }
  if (Object.keys(checkedAtUpdates).length > 0) {
    await enqueueStateUpdate(ctx.fs, ctx.dataDir, s => ({ ...s, version: 1, providers: { ...s.providers, ...checkedAtUpdates } }))
  }
  return { updatedProviders: outcomes.filter(o => o.updated).map(o => o.providerId) }
}

// ── opendesign 模板发现通道（免 key，展示层第三路消费）──────────────────

export interface DiscoveryTemplateCache { // oe-exempt:20261226:framework:免 key 发现缓存落盘形状（展示层第三路消费契约）
  version: 1
  checkedAt: number
  providers: Record<string, { discoveredAt: number; models: DiscoveredModel[] }>
}

function isTemplateCacheValid(v: unknown): v is DiscoveryTemplateCache {
  if (!isRecord(v) || v.version !== 1 || !isNonNegativeFinite(v.checkedAt) || !isRecord(v.providers)) return false
  return Object.values(v.providers).every(
    e => isRecord(e) && isNonNegativeFinite(e.discoveredAt) && Array.isArray(e.models),
  )
}

export function loadDiscoveryTemplateCache(
  fs: DiscoveryFileIo = nodeDiscoveryFileIo,
  dataDir?: string,
): DiscoveryTemplateCache | undefined {
  const path = join(dataDir ?? getDataDir(), TEMPLATE_CACHE_FILE)
  const res = fs.readJson(path)
  if (res.kind === 'missing') return undefined
  if (res.kind === 'corrupt') {
    console.warn('[catalog-discovery] template cache unreadable/corrupt, ignored:', path, String(res.cause))
    return undefined
  }
  if (!isTemplateCacheValid(res.value)) {
    console.warn('[catalog-discovery] template cache shape/version invalid, ignored:', path)
    return undefined
  }
  return res.value
}

export interface RefreshTemplateCacheResult { // oe-exempt:20261226:framework:模板刷新结果（changed 供 refreshRemoteProviders 决定是否触发广播）
  cache?: DiscoveryTemplateCache
  changed: boolean
}

async function fetchOpendesignPrices(
  fetchCatalog: FetchCatalogFn,
  nowMs: number,
  prev: DiscoveryTemplateCache | undefined,
): Promise<{ cache: DiscoveryTemplateCache; changed: boolean }> {
  const body = await fetchCatalog(OPENDESIGN_DISCOVERY.pricesUrl, {})
  const discovered = parseCatalog(OPENDESIGN_DISCOVERY.pricesProfile, body)
  const next: DiscoveryTemplateCache = {
    version: 1,
    checkedAt: nowMs,
    providers: {
      [OPENDESIGN_DISCOVERY.providerId]: { discoveredAt: nowMs, models: discovered },
    },
  }
  // 只比模型内容（不比 discoveredAt 时间戳——时间戳每轮必变，内容未变不应触发列表广播）
  const prevModels = prev?.providers[OPENDESIGN_DISCOVERY.providerId]?.models
  const changed = JSON.stringify(prevModels ?? null) !== JSON.stringify(discovered)
  return { cache: next, changed }
}

export async function refreshDiscoveryTemplateCache(
  deps: Pick<CatalogDiscoverySyncDeps, 'fetchCatalog' | 'now' | 'fs' | 'dataDir'> = {},
): Promise<RefreshTemplateCacheResult> {
  const fs = deps.fs ?? nodeDiscoveryFileIo
  const dataDir = deps.dataDir ?? getDataDir()
  const nowFn = deps.now ?? Date.now
  const nowMs = nowFn()
  const prev = loadDiscoveryTemplateCache(fs, dataDir)
  if (isThrottled(readState(fs, join(dataDir, STATE_FILE)).templateCheckedAt, nowMs)) {
    return { cache: prev, changed: false }
  }
  try {
    const { cache, changed } = await fetchOpendesignPrices(deps.fetchCatalog ?? defaultFetchCatalog, nowMs, prev)
    // 缓存先落盘，再落节流时间戳（两步各自容错；任一步失败结果与磁盘事实一致，不打误导日志）
    if (!prev || changed) {
      fs.ensureDir(dataDir)
      await fs.writeJsonAtomic(join(dataDir, TEMPLATE_CACHE_FILE), JSON.stringify(cache, null, JSON_INDENT))
    }
    await enqueueStateUpdate(fs, dataDir, s => ({ ...s, version: 1, templateCheckedAt: nowMs }))
    console.log(`[catalog-discovery] template cache: opendesign ${cache.providers['opendesign'].models.length} models`)
    return { cache, changed }
  } catch (e) {
    // 降级策略：拉取/落缓存失败保留上次缓存并回读真值返回，不写节流时间戳以便下次重试（失败不动）
    console.warn(
      '[catalog-discovery] opendesign template fetch/persist failed (previous cache kept):',
      e instanceof Error ? e.message : String(e),
    )
    return { cache: loadDiscoveryTemplateCache(fs, dataDir), changed: false }
  }
}
