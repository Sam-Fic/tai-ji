/**
 * 远程模型目录 overlay（settings-provider 页进入时按需刷新）。
 *
 * 背景：展示层模型列表来自编译期快照 builtin-providers.json，恒反映打包时刻的
 * pi-ai 内置 catalog，上游新模型（如 glm-5.3）不会出现。pi 官方机制是「内置 catalog
 * baseline + pi.dev 远程目录 overlay」两层（remote-catalog-provider.js），且执行侧
 * pi binary 在 --mode rpc 启动时已自动刷新并经 PI_CODING_AGENT_DIR 落盘到
 * <getPiAgentDir()>/models-store.json。本模块补齐展示侧：
 *
 * - 读：自刷缓存（<getDataDir()>/provider-catalog-overlay.json）⊕ pi 已刷的
 *   models-store.json，按 lastModified 新者胜（同源语义，零网络）。
 * - 刷：进入 Settings Provider 页时由 renderer 触发 config.refreshProviderCatalogs，
 *   对列表内 catalog provider 向 pi.dev 发 ETag 协商请求（304 仅更新 checkedAt，
 *   404/501 视为远程声明无此 provider，永久失效其 overlay）。
 * - 合并语义对齐 pi mergeModels：baseline 在前，overlay 同 id 覆盖、新 id 追加；
 *   lastModified <= 快照 catalogGeneratedAt 的条目忽略（内置数据已更新，保护基准
 *   必须用数据构建时刻而非提取时刻——见 gen-builtin-providers.mjs catalogGeneratedAt）。
 *
 * 铁律：只读 <getPiAgentDir()>（taiji 数据目录内的 pi 隔离区），禁止触碰
 * 用户全局 ~/.pi/agent/。全部 IO fail-safe：文件缺失/损坏/网络失败一律回退快照，
 * 不抛错拖垮 Settings。零新依赖（Node 24 全局 fetch），无 tsup noExternal 改动。
 */
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { readJsonFileSync } from '../utils/json-store.js'
import { atomicWriteAsync } from '../utils/fs-utils.js'
import { tryStatOrNull } from '../utils/stat-or-null.js'
import { getDataDir, getPiAgentDir } from '@taiji/shared/paths'
import builtinData from '../generated/builtin-providers.json'
import { logger } from '../infra/logger.js'

const CATALOG_BASE_URL = 'https://pi.dev'
const REQUEST_TIMEOUT_MS = 4000
const CACHE_VERSION = 1
/** JSON 落盘缩进（全仓 JSON_INDENT = 2 约定）。 */
const JSON_INDENT = 2
// 远程目录协商的状态码语义（对齐 pi remote-catalog-provider，详见 refreshProviderCatalogs 注释）
const HTTP_NOT_MODIFIED = 304
const HTTP_NOT_FOUND = 404
const HTTP_NOT_IMPLEMENTED = 501

// ── taiji 附加段内置 provider 判据（gen 脚本 TAIJI_EXTRA_PROVIDERS 的运行时承载）──
//
// 附加段 provider 不在 pi-ai 上游 catalog / pi.dev 远程目录内：
// - 执行可见性必须落 models.json 实例（runtime setProvider 写路径播种）——不能依赖
//   overlay 投喂链（远程目录 404 即永久失效 overlay、杀死可见性，2026-11-21 route-3 故障根因）；
// - 远程目录刷新对其必须跳过（refreshProviderCatalogs 入口守卫，本文件内消费——
//   判据实现在本层而非 provider-catalog.ts：后者 import 本层，反向 import 会成环）。

/** 附加段 provider id 集合（快照 taijiExtra 标记承载，JSON import 即内存常驻）。 */
const taijiExtraProviderIds = new Set<string>(
  ((builtinData.providers ?? []) as Array<{ id: string; taijiExtra?: boolean }>)
    .filter(p => p.taijiExtra === true)
    .map(p => p.id),
)

/**
 * 判断 providerId 是否为 taiji 附加段内置 provider（pi-ai 上游 catalog 之外、
 * 快照 taijiExtra 标记承载）。fail-safe：快照格式异常时集合为空、恒 false。
 */
export function isTaijiExtraProvider(providerId: string): boolean {
  return taijiExtraProviderIds.has(providerId)
}

/**
 * 附加段 provider 的快照声明 envVars（凭据模板数据源；非附加段 id 返回空数组）。
 */
export function getTaijiExtraProviderEnvVars(providerId: string): string[] {
  if (!isTaijiExtraProvider(providerId)) return []
  const p = ((builtinData.providers ?? []) as Array<{ id: string; envVars?: string[] }>).find(
    x => x.id === providerId,
  )
  return Array.isArray(p?.envVars) ? p.envVars : []
}

/**
 * 快照 provider 的原始模板模型清单（快照全集：taijiExtra 附加段 ∪ pi catalog；非快照 id
 * 返回空数组）。模板元素即快照 summarizeModel 的 11 键形态，与 models.json 模型条目同构。
 * 消费方：附加段播种（getTaijiExtraTemplateModels 泛化源）+ G-extra 模板同步
 * （provider-extra-model-sync，M4 起圈定扩到快照全集——精修/模板权威对全部 builtin
 * 已存在实例生效，域 5 补丁与快照修正不再只惠及附加段）。
 */
export function getBuiltinTemplateModels(providerId: string): Array<Record<string, unknown>> {
  const p = ((builtinData.providers ?? []) as Array<{ id: string; models?: Array<Record<string, unknown>> }>).find(
    x => x.id === providerId,
  )
  return p?.models ?? []
}

/**
 * 附加段 provider 的快照模板模型清单（实例播种数据源；非附加段 id 返回空数组）。
 */
export function getTaijiExtraTemplateModels(providerId: string): Array<Record<string, unknown>> {
  if (!isTaijiExtraProvider(providerId)) return []
  return getBuiltinTemplateModels(providerId)
}

/** overlay 条目模型（pi.dev 返回形状的宽松子集，仅要求 merge/展示所需字段存在）。 */
export type OverlayModel = {
  id: string
  name?: string
  api?: string
  baseUrl?: string
  reasoning?: boolean
  input?: string[]
  cost?: unknown
  compat?: Record<string, unknown> | null
  contextWindow?: number
  maxTokens?: number | null
  thinkingLevelMap?: Record<string, string | null> | null
  [key: string]: unknown
}

type OverlayEntry = {
  models: OverlayModel[]
  checkedAt: number
  lastModified?: number
  etag?: string
}

type OverlayCache = { version: number; entries: Record<string, OverlayEntry> }

/** 自刷缓存路径（taiji 数据目录，与 pi store 分离：写入方只有本模块）。 */
function overlayCachePath(): string {
  return join(getDataDir(), 'provider-catalog-overlay.json')
}

/** pi store 路径（执行侧 pi binary 经 PI_CODING_AGENT_DIR 落盘，本模块只读）。 */
function piModelsStorePath(): string {
  return join(getPiAgentDir(), 'models-store.json')
}

/** 快照 catalog 数据构建时刻（ms）。旧快照无此字段 → 0（不做 staleness 过滤，override 仍最高优先）。 */
export function getCatalogGeneratedAt(): number {
  const v = (builtinData as { catalogGeneratedAt?: number }).catalogGeneratedAt
  return typeof v === 'number' ? v : 0
}

/** 缓存文件解析结果：corrupt = 文件存在但损坏（JSON/结构非法，fail-safe 回退空 entries）。 */
type ParsedCacheFile = { entries: Record<string, OverlayEntry>; corrupt: boolean }

/** 解析单份缓存文件为 entries。损坏时 warn（RT-7#8：损坏可见——原 `catch { return {} }`
 * 零日志，「缓存损坏」被折叠进 never-seen，丢 D5 三态判据）并标记 corrupt。 */
function parseCacheFile(path: string): ParsedCacheFile {
  const markCorrupt = (): ParsedCacheFile => {
    logger.warn('[provider-catalog-refresh] cache file corrupt, falling back to empty entries', { path })
    return { entries: {}, corrupt: true }
  }
  try {
    const read = readJsonFileSync(path)
    if (read.kind === 'missing') return { entries: {}, corrupt: false }
    if (read.kind === 'corrupt') return markCorrupt()
    const parsed: unknown = read.value
    if (typeof parsed !== 'object' || parsed === null) return markCorrupt()
    // 自刷缓存带 version 包装；pi store 是顶层 providerId 分桶——两者取 entries 语义一致
    const entries = (parsed as { entries?: unknown }).entries ?? parsed
    if (typeof entries !== 'object' || entries === null) return markCorrupt()
    const out: Record<string, OverlayEntry> = {}
    for (const [id, entry] of Object.entries(entries as Record<string, unknown>)) {
      const e = entry as OverlayEntry
      if (Array.isArray(e?.models)) out[id] = { ...e, models: e.models.filter(m => m && typeof m.id === 'string') }
    }
    return { entries: out, corrupt: false }
  } catch {
    return markCorrupt()
  }
}

/** 文件 mtime（ms），不存在返回 -1。内存缓存失效检测用。 */
function mtimeOf(path: string): number {
  return tryStatOrNull(path)?.mtimeMs ?? -1
}

type OverlaySourceSnapshot = {
  mtime: number
  entries: Record<string, OverlayEntry>
  /** 该缓存文件损坏（RT-7#8：refresh 结果回传 corrupt 的数据源）。 */
  corrupt: boolean
}

type OverlaySnapshot = {
  own: OverlaySourceSnapshot
  pi: OverlaySourceSnapshot
}

// @data-owner #70（data-source-registry.md）：provider-catalog-overlay 落盘缓存的读侧内存
// 快照（own + pi 两份源，mtime 失效检测），持久权威是磁盘 overlay 文件与 pi models-store
// ——persistOwnCache 落盘后置 null 失效本快照，非第二写方。
let overlaySnapshot: OverlaySnapshot | null = null

/**
 * 读两份落盘 overlay（内存缓存 + mtime 失效检测）。
 * 同 provider 两份都有 → lastModified 新者胜（缺 lastModified 视为最旧）。
 */
function loadOverlay(): OverlaySnapshot {
  const ownPath = overlayCachePath()
  const piPath = piModelsStorePath()
  const ownMtime = mtimeOf(ownPath)
  const piMtime = mtimeOf(piPath)
  if (
    overlaySnapshot &&
    overlaySnapshot.own.mtime === ownMtime &&
    overlaySnapshot.pi.mtime === piMtime
  ) {
    return overlaySnapshot
  }
  const next: OverlaySnapshot = {
    own: { mtime: ownMtime, ...parseCacheFile(ownPath) },
    pi: { mtime: piMtime, ...parseCacheFile(piPath) },
  }
  overlaySnapshot = next
  return next
}

/** 同 provider 两份 overlay 新者胜（缺 lastModified 视为最旧；单边存在时直接取有值一边）。 */
function newerEntry(a?: OverlayEntry, b?: OverlayEntry): OverlayEntry | undefined {
  if (!a) return b
  if (!b) return a
  return (a.lastModified ?? -1) >= (b.lastModified ?? -1) ? a : b
}

/**
 * overlay 对某 provider 的数据状态（D5 三态语义，**展示侧 / base provider 路径判据**）。
 *
 * 旧 getCatalogOverlayModels 把四种情况（无条目/文件损坏/staleness 过滤/空 models）
 * 全折叠成 []，导致「从未见过」与「见过但过期」不可区分——后者是远程的明确否定信号
 * （404 = 远程声明无此目录），允许 auto-fix；前者必须 pass-through 不改写用户配置。
 * 三态正是要把这个歧义拆开：
 *
 * - fresh（见过且新鲜）：lastModified 晚于快照 catalogGeneratedAt（或旧格式无
 *   lastModified 字段，不过滤——展示侧 legacy 口径）→ models 参与「快照 ⊕ overlay」
 *   合并，参与默认模型合法性判定，overlay-only 模型合法
 * - expired（见过但过期）：staleness 过滤（lastModified <= catalogGeneratedAt，
 *   含 404/501 落盘的 lastModified:0）→ 该条目按快照裁定，快照没有则视为无效，
 *   允许 auto-fix 修复
 * - never-seen（从未见过）：own 缓存与 pi store 均无该 provider 条目（或文件损坏）
 *   → pass-through：不改写用户 settings，原值直传 pi 由执行侧自行判定
 *
 * 执行侧（同 id 实例的可执行集）用的是并列的 ExecutableOverlayState：两处必须分开，
 * 「缺 lastModified 视为 fresh」只是展示侧的 legacy 口径，pi 对这类条目恒不并入。
 */
export type CatalogOverlayState =
  | { state: 'fresh'; models: OverlayModel[] }
  | { state: 'expired' }
  | { state: 'never-seen' }

/**
 * overlay 对某 provider 在 **pi 执行侧**的数据状态（执行侧判据，与展示侧 CatalogOverlayState
 * 分开——每处差异都有 pi 实装依据，混用会把 pi 未注册的模型当成可执行）：
 *
 * - fresh：条目 lastModified 晚于快照 catalogGeneratedAt → models 并入 pi 可执行集。
 * - stale：条目存在（pi 落过盘）但不并入，两种原因判据不同、后果相同：
 *   `missing-last-modified` = pi 自己的恢复相位 `isNewer` 对 undefined 恒 false
 *   （dist/core/remote-catalog-provider.js:50-52），`remoteModels` 据此把该条目的 overlay
 *   模型全部过滤掉（:53-55）；:96-98 注释明示这类条目「saved by an older pi, or after a
 *   failed first request」会在下次刷新被重取。`older-than-snapshot` = lastModified 不晚于
 *   catalogGeneratedAt（含 404/501 落盘的 0）。
 * - unavailable：无从判定——pi store 文件缺失 / 损坏 / 无该 provider 条目。调用方必须
 *   pass-through（不判失效、不改写 settings，交 pi 执行侧显式报错），与 base 路径的
 *   never-seen 门同语义（data-source-registry #70）。
 */
export type ExecutableOverlayState =
  | { state: 'fresh'; models: OverlayModel[] }
  | { state: 'stale'; reason: 'missing-last-modified' | 'older-than-snapshot' }
  | { state: 'unavailable'; cause: 'never-seen' | 'corrupt' }

/**
 * overlay 条目 → 展示侧三态（own 缓存与 pi store「新者胜」后的合并视图判据）。
 * 执行侧另有 piOverlayStateOf（pi 自己的 isNewer 语义），两者不共用。
 */
function overlayStateOf(entry: OverlayEntry | undefined): CatalogOverlayState {
  if (!entry || !Array.isArray(entry.models)) return { state: 'never-seen' }
  // staleness 保护：远程条目不比内置 catalog 数据新 → 内置已覆盖，忽略（对齐 pi remoteModels）
  const generatedAt = getCatalogGeneratedAt()
  if (entry.lastModified !== undefined && entry.lastModified <= generatedAt) return { state: 'expired' }
  return { state: 'fresh', models: entry.models }
}

/** 取某 provider 的 overlay 三态（判定依据见 CatalogOverlayState 注释）：双缓存新者胜。 */
export function getCatalogOverlayState(providerId: string): CatalogOverlayState {
  const { own, pi } = loadOverlay()
  return overlayStateOf(newerEntry(own.entries[providerId], pi.entries[providerId]))
}

/**
 * overlay 条目 → pi 执行侧状态（判据对齐 pi 实装，逐条见 ExecutableOverlayState 注释）：
 * 缺 lastModified 与 lastModified 不晚于快照时刻都不并入；条目缺失 / 文件损坏 = 无从判定。
 */
function piOverlayStateOf(entry: OverlayEntry | undefined): ExecutableOverlayState {
  if (!entry || !Array.isArray(entry.models)) return { state: 'unavailable', cause: 'never-seen' }
  if (entry.lastModified === undefined) return { state: 'stale', reason: 'missing-last-modified' }
  if (entry.lastModified <= getCatalogGeneratedAt()) return { state: 'stale', reason: 'older-than-snapshot' }
  return { state: 'fresh', models: entry.models }
}

/**
 * 取某 provider 在 **pi 执行侧**的 overlay 状态：只看 pi binary 自己落盘的
 * `<piAgentDir>/models-store.json`，不看本模块的自刷缓存（`provider-catalog-overlay.json`）。
 *
 * 为什么需要这条与 getCatalogOverlayState 并列的通道：两份源各自独立刷新，自刷缓存可以
 * 领先 pi store（进 Provider 页触发 config.refreshProviderCatalogs 落盘时，pi 进程尚未刷新）
 * ——而 pi 进程从不读自刷缓存（pi dist 里 `provider-catalog-overlay` 零命中）。用双缓存合并
 * 视图代理同 id 实例的继承集会把它算进可执行集：默认模型裁定放行 → pi `set_model` 报
 * `Model not found`，且 `__taiji_refresh_models__` 走 `allowNetwork:false` 救不回来（只有 pi
 * 自己的目录刷新能把该条目带进 store）。
 *
 * 取数面限于**实例路径**：base provider 的默认模型裁定沿用合并视图（data-source-registry
 * #70 的既有裁决——自刷缓存领先时同一失效形态，判据与恢复路径同上；收窄或放开该范围属 #70
 * 的登记面，改动须同步该登记）。
 *
 * 自刷缓存领先时的恢复路径：pi 下一次目录刷新（RPC 启动后台刷新 / 重开会话）追上 store，
 * taiji 侧无需动作——领先窗口内该条目只是「taiji 合并视图可见、pi 侧暂不可执行」。
 */
export function getPiVisibleOverlayState(providerId: string): ExecutableOverlayState {
  const { pi } = loadOverlay()
  // 文件损坏 = 整体不可读（parseCacheFile 折叠成空 entries），必须与「无该 provider 条目」
  // 分型上报：两者都让调用方 pass-through，但恢复动作不同（重开 pi / 等 pi 刷新）。
  if (pi.corrupt) return { state: 'unavailable', cause: 'corrupt' }
  return piOverlayStateOf(pi.entries[providerId])
}

/**
 * 取某 provider 的有效 overlay 模型（已做 staleness 过滤与新者胜合并）。
 * 三态的展平视图（fresh → models；expired/never-seen → []）。需要区分「过期」与
 * 「从未见过」的消费方（合并视图单点 provider-catalog）应改用 getCatalogOverlayState，
 * 展平会丢失 auto-fix / pass-through 的裁决材料。
 */
export function getCatalogOverlayModels(providerId: string): OverlayModel[] {
  const state = getCatalogOverlayState(providerId)
  return state.state === 'fresh' ? state.models : []
}

/** 刷新结果（config.refreshProviderCatalogs reply 载荷）。 */
export type CatalogRefreshResult = {
  refreshed: string[]
  failed: Array<{ providerId: string; reason: string }>
  /**
   * RT-7#8：读到的损坏缓存源（'own' = 自刷缓存 / 'pi' = pi models-store）。损坏文件
   * fail-safe 回退空 entries（三态判据退化为 never-seen），本字段使其单独可见而非
   * 折叠进「从未见过」（丢 D5 三态判据）。空数组 = 无损坏。
   */
  corrupt: Array<'own' | 'pi'>
  /**
   * RT-7#8：本次刷新结果落盘失败（仅 warn 不再零回执——内存有效、下次进入页面重刷，
   * UI 可提示持久化异常）。缺省 = 落盘成功或无落盘内容。
   */
  persistFailed?: boolean
}

/** 写自刷缓存（tmp + rename 原子替换；目录不存在则创建）。 */
async function persistOwnCache(entries: Record<string, OverlayEntry>): Promise<void> {
  const path = overlayCachePath()
  await mkdir(dirname(path), { recursive: true })
  const payload: OverlayCache = { version: CACHE_VERSION, entries }
  await atomicWriteAsync(path, JSON.stringify(payload, null, JSON_INDENT), { fixedTmpSuffix: '.tmp' })
}

/** 解析远程目录响应体（pi.dev 现用 id-keyed object map；parseCatalog 同款容错：数组 / {models:[...]} / map）。 */
function parseCatalogBody(body: unknown): OverlayModel[] {
  if (Array.isArray(body)) {
    return body as OverlayModel[]
  }
  if (typeof body === 'object' && body !== null) {
    if (Array.isArray((body as { models?: unknown }).models)) {
      return (body as { models: OverlayModel[] }).models
    }
    return Object.values(body) as OverlayModel[]
  }
  return []
}

/** 由 200 响应构造 overlay 条目。last-modified 缺失/非法时置 0（stale）——与 pi
 * 1.0.0 实装（core/remote-catalog-provider.js：`Date.parse(...) ?? ""` →
 * `Number.isNaN(lastModified) ? 0 : lastModified`）逐字对齐：pi 侧 0 视为 stale、
 * 执行期忽略该 entry，若此处用 Date.now() 兜底会把 pi 判 stale 的 entry 标成
 * fresh，重演「展示可用 ≠ 执行可用」漂移。 */
function buildEntryFromResponse(res: globalThis.Response, body: unknown): OverlayEntry {
  const models = parseCatalogBody(body).filter(m => m && typeof m.id === 'string')
  const lastModified = Date.parse(res.headers.get('last-modified') ?? '')
  return {
    models,
    checkedAt: Date.now(),
    lastModified: Number.isNaN(lastModified) ? 0 : lastModified,
    etag: res.headers.get('etag') ?? undefined,
  }
}

/**
 * 对单个 catalog provider 发起远程刷新并写入 entries/refreshed/failed（共享可变状态
 * 由 refreshProviderCatalogs 持有，语义见其注释）。单点失败记入 failed 不抛出。
 */
async function refreshOneProvider(
  providerId: string,
  entries: Record<string, OverlayEntry>,
  refreshed: string[],
  failed: CatalogRefreshResult['failed'],
): Promise<void> {
  try {
    const prev = entries[providerId]
    const url = `${CATALOG_BASE_URL}/api/models/providers/${encodeURIComponent(providerId)}`
    const headers: Record<string, string> = { accept: 'application/json' }
    // 仅当缓存有 body 时才带 validator，避免 304 落在空缓存上得到空 overlay
    if (prev?.etag && prev.models.length > 0) headers['if-none-match'] = prev.etag
    const res = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (res.status === HTTP_NOT_MODIFIED && prev) {
      entries[providerId] = { ...prev, checkedAt: Date.now() }
      refreshed.push(providerId)
      return
    }
    if (res.status === HTTP_NOT_FOUND || res.status === HTTP_NOT_IMPLEMENTED) {
      // 远程声明无此 provider 目录：永久失效 overlay（回纯快照），直到远程恢复
      entries[providerId] = { models: [], checkedAt: Date.now(), lastModified: 0 }
      refreshed.push(providerId)
      return
    }
    if (!res.ok) {
      failed.push({ providerId, reason: `HTTP ${res.status}` })
      return
    }
    const body: unknown = await res.json()
    entries[providerId] = buildEntryFromResponse(res, body)
    refreshed.push(providerId)
  } catch (err) {
    failed.push({ providerId, reason: err instanceof Error ? err.message : String(err) })
  }
}

/**
 * 对指定 catalog provider 集合发起远程目录刷新（ETag 协商，单请求 4s 超时）。
 *
 * 状态码语义对齐 pi remote-catalog-provider：200 全量替换 + 记录 etag/lastModified；
 * 304 仅顺延 checkedAt（4h 窗口语义的承载点）；404/501 持久化 lastModified:0
 * （远程声明无此 provider 的目录，永久失效其 overlay 直到远程恢复）。任何单点失败
 * 不影响其他 provider（allSettled），失败方保留原缓存条目。
 */
export async function refreshProviderCatalogs(providerIds: string[]): Promise<CatalogRefreshResult> {
  // 附加段守卫：taiji-extra provider 在 pi.dev 无远程目录，刷新必然落 404 分支的
  // 「永久失效 overlay」否定信号（{models:[],lastModified:0}）——执行可见性由 models.json
  // 实例承载（见 isTaijiExtraProvider 段注释），目录刷新对其无意义且有害，直接剔除。
  const refreshableIds = providerIds.filter(id => !isTaijiExtraProvider(id))
  const { own, pi } = loadOverlay()
  const entries: Record<string, OverlayEntry> = { ...own.entries }
  const refreshed: string[] = []
  const failed: CatalogRefreshResult['failed'] = []
  // RT-7#8：损坏缓存源单独回传（不折叠进 never-seen）
  const corrupt: CatalogRefreshResult['corrupt'] = [
    ...(own.corrupt ? ['own' as const] : []),
    ...(pi.corrupt ? ['pi' as const] : []),
  ]

  await Promise.allSettled(
    refreshableIds.map(providerId => refreshOneProvider(providerId, entries, refreshed, failed)),
  )

  let persistFailed: boolean | undefined
  if (refreshed.length > 0) {
    try {
      await persistOwnCache(entries)
    } catch (e) {
      // 落盘失败不阻断 reply：本次内存外无持久化，下次进入页面重刷（RT-7#8：仅 warn →
      // 同时经结果 persistFailed 回传，消费方可提示持久化异常）
      logger.warn('[provider-catalog-refresh] persist overlay cache failed', {
        error: e instanceof Error ? e.message : String(e),
      })
      persistFailed = true
    }
    overlaySnapshot = null // 失效内存缓存，合并展示立即读到新数据
  }
  return { refreshed, failed, corrupt, persistFailed }
}
