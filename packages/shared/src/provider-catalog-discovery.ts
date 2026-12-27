/**
 * Provider 官网目录直拉域（类型 + per-provider 配置 + 解析/合并纯函数 SSOT）。
 *
 * 为什么需要本域：内置 provider 的模型清单冻结在编译期快照，上游新模型上架要等发版。
 * 本域在运行时从各厂商官网拉取模型目录（进设置 Provider 页触发，checkedAt 节流），
 * 把「官网有、快照/builtin 没有、实例也没有」的新模型按保守默认元数据追加进实例
 * models.json（pi 唯一加载源）。设计全文：.tmp/plans/taiji-provider-opendesign-key-/design.md。
 *
 * 消费方：
 * - runtime provider-catalog-discovery 服务与 provider-catalog 展示合并（子路径与 barrel 导入）；
 *   条目级 `userLocked` / `discoveredFromCatalog` 字段契约经 shared provider 类型被 core/ui 消费。
 *
 * 覆盖语义（合并契约）：
 *   实例无该 id → 追加并持久落来源标记 discoveredFromCatalog: true；
 *   实例已有该 id → 仅 rich profile 按官网显式给出的字段更新（缺省字段不拿本地猜测值回填），
 *   id-only profile 完全跳过；已锁定（userLocked===true）一律跳过。
 *   用户手动编辑永远自由（锁定的对抗方是系统自动写）。
 *
 * 实装依据（pi 1.8.0 model-config.js）：models.json 全部 schema 无 additionalProperties
 * 约束（未知键合法通过 Check）、加载 structuredClone 原对象透传、pi 运行时只读——
 * 条目级 userLocked 私有字段安全。
 */
/** pi 思考档位封闭七值词表（镜像 pi-ai EXTENDED_THINKING_LEVELS；保持本模块零 import 契约，parity 由单测锁定）。 */
const DISCOVERY_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

/** 官网目录响应解析 profile（per-provider 声明，2026-12 真机实测形状）。 */
export type CatalogDiscoveryProfile =
  /** opendesign 公开价格表（免 key）：data[].model = 模型 id，仅 id 集合 */
  | 'opendesign-prices'
  /** opendesign /v1/models（需 key）：metadata.context_limit / output_budget + architecture.input_modalities */
  | 'opendesign-models'
  /** deepseek /models：context_window / max_output_tokens / input_modalities / effort.supported_levels */
  | 'rich-openai'
  /** kimi coding /models：context_length / supports_reasoning / think_efforts.valid_efforts / modalities */
  | 'kimi-shape'
  /** 仅 id 列表（zai 系 / minimax 系 / xiaomi 系；minimax anthropic 形状兼容 data[].display_name） */
  | 'id-only'

/** 官网目录解析出的统一中间形态（元数据齐全度随 profile 而定，全字段可选除 id）。 */
export interface DiscoveredModel { // oe-exempt:20261226:framework:官网目录响应统一中间形态（解析层→合成层→合并层管道数据契约），runtime 同步服务消费
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  input?: Array<'text' | 'image'>
  /** 官网显式声明支持思考时 true；profile 未给能力字段时缺省（合成层落 per-provider 默认） */
  reasoning?: boolean
  /** 富字段 effort 档位（identity 映射）；贫字段 profile 缺省（合成层落档位默认表） */
  thinkingLevelMap?: Record<string, string | null>
}

/** 单 provider 的直拉配置（SSOT 登记，新增 provider 先登记再写代码）。 */
export interface ProviderDiscoveryConfig { // oe-exempt:20261226:framework:per-provider 直拉配置契约（登记表元素形状，SSOT 先行单实现常态）
  /** 快照 provider id（精确匹配实例条目） */
  providerId: string
  profile: CatalogDiscoveryProfile
  /**
   * 模型目录端点覆盖；缺省 = 从实例 baseUrl 推导（resolveModelsEndpoint）。
   * 推导优先——同厂多域名变体目录一致（实测），从实例 baseUrl 推导天然对齐
   * 「key 可见 = 用户可用」边界（跨体系 key 不通用，硬编码清单反而会拉到不可用目录）。
   */
  modelsUrl?: string
  /** 对话模型排除规则（id 的正则源串；官网目录含语音/特化款时过滤，精修可追加不改代码） */
  excludePatterns?: string[]
}

function allLevelsNull(): Record<string, string | null> {
  return Object.fromEntries(DISCOVERY_THINKING_LEVELS.map(level => [level, null]))
}

/**
 * 档位默认表——pi-ai `getSupportedThinkingLevels` 是**黑名单**语义（实装 models.js:717-727）：
 * 仅 `map[level] === null` 剔除档位；off/minimal/low/medium/high 缺键即保留；xhigh/max 需显式映射。
 * 故全部表一律「七档全置 null 打底 + 官方支持档显式 identity 映射」，绝不靠漏写 key 隐藏档位。
 * 官方支持档对照快照 thinkingLevelMap（MiniMax-M3.1-Flash 五档、xiaomi off=off/high）与厂商实测。
 * 新模型落到这些 provider 时套用；代际误判由精修域（provider-model-metadata）按模型级修正。
 */
function tierMap(overrides: Record<string, string | null>): Record<string, string | null> {
  return { ...allLevelsNull(), ...overrides }
}

export const DISCOVERY_TIER_MAPS = {
  /** 支持 low/medium/high/max；off/minimal/xhigh 不支持 */
  deepseek: tierMap({ low: 'low', medium: 'medium', high: 'high', max: 'max' }),
  /** 强制思考（off 400），仅 max/high/low——zai / zai-coding-cn */
  zai: tierMap({ low: 'low', high: 'high', max: 'max' }),
  /** K3 系强制思考、reasoning_effort low/high/max——moonshotai / kimi-coding */
  kimi: tierMap({ low: 'low', high: 'high', max: 'max' }),
  /** M4/M3.1-Flash 强制思考（disabled 400）、五档 effort——minimax / minimax-cn */
  minimax: tierMap({ low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' }),
  /** 唯一例外族：MiMo 档位枚举仅开关，关档官方实收值 = 'off'（快照 xiaomi 同值；'none' 属 zai 非 mimo）——xiaomi 系 */
  mimo: tierMap({ off: 'off', high: 'high' }),
} satisfies Record<string, Record<string, string | null>>

/**
 * 直拉登记表（快照 provider id 全集内可直拉的条目；opendesign 双 profile 见
 * DISCOVERY_OPENDESIGN——免 key 价格表走模板通道，有 key 的 /models 走实例通道）。
 */
export const PROVIDER_CATALOG_DISCOVERY: readonly ProviderDiscoveryConfig[] = [
  { providerId: 'deepseek', profile: 'rich-openai' },
  { providerId: 'kimi-coding', profile: 'kimi-shape' },
  { providerId: 'zai', profile: 'id-only' },
  { providerId: 'zai-coding-cn', profile: 'id-only' },
  { providerId: 'minimax', profile: 'id-only' },
  { providerId: 'minimax-cn', profile: 'id-only' },
  {
    providerId: 'xiaomi',
    profile: 'id-only',
    excludePatterns: ['-asr$', '-tts'],
  },
  {
    providerId: 'xiaomi-token-plan-cn',
    profile: 'id-only',
    excludePatterns: ['-asr$', '-tts'],
  },
  {
    providerId: 'xiaomi-token-plan-sgp',
    profile: 'id-only',
    excludePatterns: ['-asr$', '-tts'],
  },
  {
    providerId: 'xiaomi-token-plan-ams',
    profile: 'id-only',
    excludePatterns: ['-asr$', '-tts'],
  },
  /** opendesign 走 OPENDESIGN_DISCOVERY 双 profile，不在此表 */
]

/** opendesign 双通道配置（唯一免 key 发现源 + 唯一双 profile provider）。 */
export const OPENDESIGN_DISCOVERY = {
  providerId: 'opendesign',
  /** 模板发现通道（免 key）：公开价格表，data[].model = 模型 id */
  pricesUrl: 'https://amr-api.open-design.ai/api/v1/public/model-prices',
  pricesProfile: 'opendesign-prices' as const,
  /** 实例元数据增强通道（需实例 key）：/v1/models */
  modelsProfile: 'opendesign-models' as const,
} as const

/** 档位默认表查询（providerId → map 副本，防跨模型共享引用；未登记 provider 缺省 undefined）。 */
export function resolveTierMap(providerId: string): Record<string, string | null> | undefined {
  let map: Record<string, string | null> | undefined
  if (providerId === 'deepseek') map = DISCOVERY_TIER_MAPS.deepseek
  else if (providerId === 'zai' || providerId === 'zai-coding-cn') map = DISCOVERY_TIER_MAPS.zai
  else if (providerId === 'kimi-coding' || providerId === 'moonshotai' || providerId === 'moonshotai-cn') map = DISCOVERY_TIER_MAPS.kimi
  else if (providerId === 'minimax' || providerId === 'minimax-cn') map = DISCOVERY_TIER_MAPS.minimax
  else if (providerId === 'xiaomi' || providerId.startsWith('xiaomi-token-plan-')) map = DISCOVERY_TIER_MAPS.mimo
  return map ? { ...map } : undefined
}

/** 直拉登记查询（providerId → 配置；未登记 provider 不参与直拉）。 */
export function resolveDiscoveryConfig(providerId: string): ProviderDiscoveryConfig | undefined {
  return PROVIDER_CATALOG_DISCOVERY.find(c => c.providerId === providerId)
}

/** strip 尾斜杠（端点拼接前置规整）。 */
function stripTrailingSlash(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url
}

/**
 * 从实例 baseUrl + api 推导模型目录端点（同厂多域名变体目录一致，实测逐点验证）。
 * - openai-completions：{base}/models——base 含 /v1（zai/bigmodel/moonshot/xiaomi）→ /v1/models；
 *   不含（deepseek）→ /models，两端点实测均 200 同目录。
 * - anthropic-messages：{base}/v1/models——base 含 /anthropic（minimax 系）→ /anthropic/v1/models（实测 200）。
 * - 其他 api / 空 baseUrl → undefined（不拉）。
 */
export function resolveModelsEndpoint(baseUrl: string | undefined, api: string | undefined): string | undefined {
  if (!baseUrl) return undefined
  const base = stripTrailingSlash(baseUrl)
  if (api === 'anthropic-messages') return `${base}/v1/models`
  if (api === 'openai-completions' || api === 'openai-responses') return `${base}/models`
  return undefined
}

/** anthropic-messages 目录端点用 X-Api-Key 头（实测：minimax anthropic 网关 Bearer 401）。 */
export function discoveryAuthHeaderFor(api: string | undefined, apiKey: string): Record<string, string> {
  return api === 'anthropic-messages' ? { 'x-api-key': apiKey } : { authorization: `Bearer ${apiKey}` }
}

/** 单模型排除判定（id 命中任一排除规则 → 非对话模型，滤出目录）。 */
export function isExcludedModelId(id: string, patterns: readonly string[] | undefined): boolean {
  if (!patterns?.length) return false
  return patterns.some(p => {
    try {
      return new RegExp(p).test(id)
    } catch {
      return false // 非法正则不炸目录：按未排除处理（配置错误归精修域可见性）
    }
  })
}

/** 应用排除规则（返回新数组，不改输入）。 */
export function applyExclusions(models: DiscoveredModel[], patterns: readonly string[] | undefined): DiscoveredModel[] {
  return models.filter(m => !isExcludedModelId(m.id, patterns))
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** 从目录响应体取模型数组（OpenAI data[] / anthropic models[] 两形态，实测均为对象包裹）。 */
function extractModelArray(body: unknown): unknown[] {
  if (!isRecord(body)) throw new Error('catalog body is not an object')
  for (const key of ['data', 'models']) {
    const arr = body[key]
    if (Array.isArray(arr)) return arr
  }
  throw new Error('catalog body has no data/models array')
}

function optionalString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined
}

function optionalPositiveNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined
}

/** architecture/`modalities.input` 等输入模态数组 → pi input（只留 text/image）。 */
function parseInputModalities(v: unknown): Array<'text' | 'image'> | undefined {
  if (!Array.isArray(v)) return undefined
  const out: Array<'text' | 'image'> = []
  if (v.includes('text')) out.push('text')
  if (v.includes('image')) out.push('image')
  return out.length > 0 ? out : undefined
}

/**
 * 官网 supported_levels / valid_efforts → identity 档位（黑名单语义：七档全置 null 打底，
 * 仅列表内出现的合法档位显式映射）。空/非数组 → undefined（合成层落 per-provider 档位默认表）。
 */
function tierMapFromLevels(levels: unknown): Record<string, string | null> | undefined {
  if (!Array.isArray(levels)) return undefined
  const map = allLevelsNull()
  let any = false
  for (const l of levels) {
    if (typeof l === 'string' && (DISCOVERY_THINKING_LEVELS as readonly string[]).includes(l)) {
      map[l] = l
      any = true
    }
  }
  return any ? map : undefined
}

/** 剔除值为 undefined 的键（保持精确可选字段语义，输出即干净字面量形态）。 */
function definedFields<T extends { id: string }>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T
}

function itemId(raw: Record<string, unknown>): string | undefined {
  return optionalString(raw.id) ?? optionalString(raw.model)
}

function parseRichOpenAiItem(raw: Record<string, unknown>): DiscoveredModel | null {
  const id = itemId(raw)
  if (!id) return null
  const effort = isRecord(raw.effort) ? raw.effort : undefined
  const levels = effort?.supported_levels
  return definedFields({
    id,
    name: optionalString(raw.name) ?? optionalString(raw.display_name),
    contextWindow: optionalPositiveNumber(raw.context_window),
    maxTokens: optionalPositiveNumber(raw.max_output_tokens),
    input: parseInputModalities(raw.input_modalities),
    thinkingLevelMap: tierMapFromLevels(levels),
    reasoning: Array.isArray(levels) ? levels.length > 0 : undefined,
  })
}

function parseKimiShapeItem(raw: Record<string, unknown>): DiscoveredModel | null {
  const id = itemId(raw)
  if (!id) return null
  const efforts = isRecord(raw.think_efforts) ? raw.think_efforts : undefined
  return definedFields({
    id,
    name: optionalString(raw.name) ?? optionalString(raw.display_name),
    contextWindow: optionalPositiveNumber(raw.context_length),
    input: parseInputModalities(isRecord(raw.modalities) ? raw.modalities.input : undefined),
    reasoning: typeof raw.supports_reasoning === 'boolean' ? raw.supports_reasoning : undefined,
    thinkingLevelMap: efforts?.support === true ? tierMapFromLevels(efforts.valid_efforts) : undefined,
  })
}

function parseOpendesignModelsItem(raw: Record<string, unknown>): DiscoveredModel | null {
  const id = itemId(raw)
  if (!id) return null
  const md = isRecord(raw.metadata) ? raw.metadata : undefined
  return definedFields({
    id,
    name: optionalString(raw.name) ?? optionalString(raw.display_name),
    contextWindow: optionalPositiveNumber(md?.context_limit),
    maxTokens: optionalPositiveNumber(md?.output_budget),
    input: parseInputModalities(isRecord(raw.architecture) ? raw.architecture.input_modalities : undefined),
  })
}

/** 'opendesign-prices' / 'id-only'：仅 id（+ name），其余字段交合成层默认。 */
function parseIdOnlyItem(raw: Record<string, unknown>): DiscoveredModel | null {
  const id = itemId(raw)
  if (!id) return null
  return definedFields({ id, name: optionalString(raw.name) ?? optionalString(raw.display_name) })
}

const PROFILE_ITEM_PARSERS: Record<CatalogDiscoveryProfile, (raw: Record<string, unknown>) => DiscoveredModel | null> = {
  'rich-openai': parseRichOpenAiItem,
  'kimi-shape': parseKimiShapeItem,
  'opendesign-models': parseOpendesignModelsItem,
  'opendesign-prices': parseIdOnlyItem,
  'id-only': parseIdOnlyItem,
}

/**
 * 目录响应解析（profile 分派到子解析器，本函数只做骨架）。形状不对或零有效条目 → throw
 * （fail-visible：调用方按 provider 跳过 + warn，绝不半份采纳——与 remote-config 域 guard 同纪律）。
 */
export function parseCatalog(profile: CatalogDiscoveryProfile, body: unknown): DiscoveredModel[] {
  const parseItem = PROFILE_ITEM_PARSERS[profile]
  const out: DiscoveredModel[] = []
  for (const raw of extractModelArray(body)) {
    if (!isRecord(raw)) continue
    const parsed = parseItem(raw)
    if (parsed) out.push(parsed)
  }
  if (out.length === 0) throw new Error(`catalog ${profile} parsed to zero models`)
  return out
}

/** models.json 实例条目的最小视图（避免 shared 依赖 runtime 类型；ConfigModelDefinition 结构兼容）。 */
export interface InstanceModelEntryLike { // oe-exempt:20261226:framework:models.json 实例条目最小视图契约（shared 免依赖 runtime 类型的结构兼容面）
  id: string
  userLocked?: boolean
  [field: string]: unknown
}

/** 锁定判定（唯一判据：条目级 userLocked === true）。 */
export function isUserLocked(entry: { readonly [field: string]: unknown } | undefined): boolean {
  return entry?.userLocked === true
}

/** 合成上下界（contextWindow 缺响应富字段时：同 provider 现有条目最小值 > 跳过）。 */
function resolveContextWindow(
  discovered: DiscoveredModel,
  existingEntries: readonly InstanceModelEntryLike[],
): number | undefined {
  if (discovered.contextWindow !== undefined) return discovered.contextWindow
  const existing = existingEntries
    .map(e => e.contextWindow)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0)
  return existing.length > 0 ? Math.min(...existing) : undefined
}

/**
 * 官网发现条目 → models.json 条目合成（三层叠加的合成半边）：
 * 响应富字段 > 同构继承（api/baseUrl/headers/compat 继承同 provider 现有条目第一顺位）
 * > per-provider 档位默认表 + reasoning 默认 true + contextWindow 保守默认。
 * 返回 null = 无法合成（无 contextWindow 可用且响应也没给——不写半份条目）。
 */
function inheritedEntryFields(inheritFrom: InstanceModelEntryLike | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!inheritFrom) return out
  if (inheritFrom.api !== undefined) out.api = inheritFrom.api
  if (inheritFrom.baseUrl !== undefined) out.baseUrl = inheritFrom.baseUrl
  if (inheritFrom.compat !== undefined) out.compat = inheritFrom.compat
  if (inheritFrom.headers !== undefined) out.headers = inheritFrom.headers
  return out
}

function discoveredOptionalFields(
  discovered: DiscoveredModel,
  input: unknown,
  tierMap: Record<string, string | null> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (discovered.name) out.name = discovered.name
  if (discovered.maxTokens !== undefined) out.maxTokens = discovered.maxTokens
  if (input) out.input = input
  if (tierMap) out.thinkingLevelMap = tierMap
  return out
}

export function buildDiscoveredEntry(
  providerId: string,
  discovered: DiscoveredModel,
  existingEntries: readonly InstanceModelEntryLike[],
): Record<string, unknown> | null {
  const contextWindow = resolveContextWindow(discovered, existingEntries)
  if (contextWindow === undefined) return null
  const inheritFrom = existingEntries[0]
  return {
    id: discovered.id,
    ...inheritedEntryFields(inheritFrom),
    ...discoveredOptionalFields(discovered, discovered.input ?? inheritFrom?.input, discovered.thinkingLevelMap ?? resolveTierMap(providerId)),
    contextWindow,
    reasoning: discovered.reasoning ?? true,
  }
}

/** 合并结果（编排层消费：addedIds/updatedIds 空数组 = 零写盘 no-op 判据之一）。 */
export interface DiscoveryMergeResult { // oe-exempt:20261226:framework:合并结果编排契约（覆盖语义矩阵执行半边的返回形状，与 RemoteProviderSyncResult 同族单实现常态）
  /** 合并后的完整实例 models 数组（顺序 = 原顺序，新增追加尾部） */
  entries: Array<Record<string, unknown>>
  addedIds: string[]
  updatedIds: string[]
  /** 锁定跳过（log 留痕用） */
  skippedLockedIds: string[]
}

function explicitRichPatch(d: DiscoveredModel): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (d.name !== undefined) out.name = d.name
  if (d.contextWindow !== undefined) out.contextWindow = d.contextWindow
  if (d.maxTokens !== undefined) out.maxTokens = d.maxTokens
  if (d.input !== undefined) out.input = d.input
  if (d.reasoning !== undefined) out.reasoning = d.reasoning
  if (d.thinkingLevelMap !== undefined) out.thinkingLevelMap = { ...d.thinkingLevelMap }
  return out
}

function hasChangedFields(cur: Record<string, unknown>, patch: Record<string, unknown>): boolean {
  return Object.entries(patch).some(([k, v]) => JSON.stringify(cur[k]) !== JSON.stringify(v))
}

function mergeExistingDiscovered(
  existing: Record<string, unknown>,
  d: DiscoveredModel,
  richProfile: boolean,
): { next: Record<string, unknown> | null; skippedLocked: boolean } {
  if (isUserLocked(existing)) return { next: null, skippedLocked: true }
  // F7（BL-5）：id-only profile 完全跳过已有 id（不拿本地保守合成值覆盖现值）；rich profile
  // 也只覆盖官网响应显式给出的字段，并保留条目既有其余字段与来源标记（不改成直拉来源）。
  if (!richProfile) return { next: null, skippedLocked: false }
  const patch = explicitRichPatch(d)
  return hasChangedFields(existing, patch) ? { next: { ...existing, ...patch }, skippedLocked: false } : { next: null, skippedLocked: false }
}

/**
 * 官网发现合并进实例 models 数组：
 * - 实例无该 id → buildEntry 合成追加，并持久写入来源标记 `discoveredFromCatalog: true`；
 * - 实例已有该 id → 锁定跳过；未锁且 `richProfile` 为 true 时只更新官网显式给出的富字段，
 *   id-only（richProfile 缺省/false）完全不动已有条目。
 * 纯函数，无 IO；输入数组与元素不被改动。
 */
export function mergeDiscoveryIntoInstance(
  currentEntries: readonly InstanceModelEntryLike[],
  discovered: readonly DiscoveredModel[],
  buildEntry: (d: DiscoveredModel, existing: readonly InstanceModelEntryLike[]) => Record<string, unknown> | null,
  options?: { richProfile?: boolean },
): DiscoveryMergeResult {
  const entries: Array<Record<string, unknown>> = currentEntries.map(e => ({ ...e }))
  const addedIds: string[] = []
  const updatedIds: string[] = []
  const skippedLockedIds: string[] = []
  const byId = new Map(entries.map((e, i) => [String(e.id), i]))
  const richProfile = options?.richProfile === true
  for (const d of discovered) {
    const idx = byId.get(d.id)
    if (idx === undefined) {
      const built = buildEntry(d, currentEntries)
      if (!built) continue
      entries.push({ ...built, discoveredFromCatalog: true })
      addedIds.push(d.id)
      continue
    }
    const merged = mergeExistingDiscovered(entries[idx], d, richProfile)
    if (merged.skippedLocked) skippedLockedIds.push(d.id)
    if (merged.next) {
      entries[idx] = merged.next
      updatedIds.push(d.id)
    }
  }
  return { entries, addedIds, updatedIds, skippedLockedIds }
}
