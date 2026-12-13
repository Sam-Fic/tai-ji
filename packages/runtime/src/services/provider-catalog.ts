/**
 * Provider catalog 判据工具 + 「快照 ⊕ overlay」合并视图单真相（D4）。
 *
 * 基于 builtin-providers.json 副本（编译期 import）判断 providerId
 * 是否属于 pi 内置 catalog。副本只作判据 + UI 展示，非运行时定义权威。
 *
 * D4（设计 pi-evolution-consistency-and-project-switcher）：「有效模型」此前有两个
 * 独立定义——展示视图 listProviders 内联合并（快照 ⊕ overlay），校验视图
 * pi-provider-store 只查快照索引，两处必然漂移（失败模式 A 的根因）。现合并逻辑
 * 收拢到本模块 getMergedCatalogModels 单点，展示与 base provider 的有效性校验都从它取
 * 合并视图。
 *
 * 实例的「pi 可执行集」另有一条 pi 可见源取数（getPiExecutableCatalogModels）：判「pi 能不能跑
 * 这个模型」只能看 pi 自己落盘的 models-store.json，不能拿合并视图代理——两份源各自刷新，
 * taiji 自刷缓存可以领先（pi 进程不读它），按领先条目放行会让 pi set_model 报
 * Model not found。取数单点 = getInstanceVisibleModels（说明见其头注释）。
 */
import builtinData from '../generated/builtin-providers.json'
import { collectConfigValueEnvNames, isCommandConfigValue } from '@zhushanwen/pi-rpc'
import type { BuiltinProviderTemplate, ProviderInstance } from '@taiji/shared'
import {
  getCatalogOverlayState,
  getPiVisibleOverlayState,
  isTaijiExtraProvider,
  getTaijiExtraTemplateModels,
  getTaijiExtraProviderEnvVars,
  type OverlayModel,
  type CatalogOverlayState,
} from './provider-catalog-refresh.js'
import {
  applyProviderModelMetadata,
  getProviderMetadataEntry,
  loadProviderModelMetadata,
} from './remote-config/remote-provider-metadata.js'

// taiji 附加段判据的对外消费面（实现在本层下游 provider-catalog-refresh——本模块
// import 它，反向成环；判据与刷新守卫共用同一实现，此处 re-export 保持单一 import 点）。
export { isTaijiExtraProvider, getTaijiExtraTemplateModels, getTaijiExtraProviderEnvVars }

/**
 * 快照/合并视图的模型元素类型（= BuiltinModelSummary，shared 未从 index 导出该名，
 * 沿用 provider-config-helper 的 `BuiltinProviderTemplate['models'][number]` 惯用法取同形）。
 */
type CatalogModel = BuiltinProviderTemplate['models'][number]

/**
 * 判断 providerId 是否为 pi 内置 catalog provider。
 * fail-safe：builtinData 格式异常时返回 false + console.warn，不抛错。
 */
export function isCatalogProvider(providerId: string): boolean {
  const providers = builtinData?.providers
  if (!Array.isArray(providers)) {
    console.warn('[provider-catalog] builtin-providers.json malformed (providers is not an array)')
    return false
  }
  return providers.some((p: { id: string }) => p.id === providerId)
}

/**
 * 按 enabledModels 白名单派生 provider 启用状态（DM3 / wave2）。
 *
 * pi 语义：enabledModels 为空/undefined → 全可用（不限制）；非空 → 白名单匹配。
 * 匹配规则：pattern 等于 `<id>/*`（provider 通配）或以 `<id>/` 开头（model 级 pattern
 * 视为该 provider 已启用）。`startsWith('<id>/')` 带斜杠，避免 `openai` vs
 * `openai-compatible` 的前缀碰撞（openai/ 匹配 openai 但不匹配 openai-compatible/）。
 *
 * wave2 listProviders（config-service）+ findValidDefaultModel（pi-provider-store）、
 * wave3 toggleProviderEnabled、wave5 迁移共用此判据，故放本共享模块（CL2）。
 */
export function deriveEnabled(providerId: string, enabledModels: string[] | undefined): boolean {
  if (enabledModels == null || enabledModels.length === 0) return true
  return enabledModels.some(p => p === `${providerId}/*` || p.startsWith(`${providerId}/`))
}

// ── provider 实例读侧判据（provider-instances 设计）──────────────────────────
//
// 三条判据是写侧（provider-instances-service）与读侧（凭据 resolver / listProviders /
// 默认模型裁定）共用的单点：读侧与写侧各写一份就会在「手改 / 同步落盘的条目」上分叉
// （写侧拒绝的形态读侧照常生效）。pi 侧实例桥不能 import runtime，是它们的字面量镜像。

/**
 * command 形态判定（`!` 前缀）。凭据只许明文或 `$ENV` 模板（开关表 R12）：command 形态
 * 等于向 pi 注入 shell 执行通道，taiji 侧也不执行 shell。形态的定义是 pi 的配置值语法
 * （`!` 前缀 = 待执行命令，不是模板）——判定取 pi-rpc 的镜像单源 isCommandConfigValue，
 * 不另写一份「什么叫 command 形态」。
 */
export function isCommandCredentialValue(apiKey: unknown): boolean {
  return isCommandConfigValue(apiKey)
}

/**
 * 凭据可用性 trim 门共享原语（不含 command 维度）：trim 后非空白的字符串。'' 是 schema
 * 违规值；空白串（'   '，手改文件产物）与 '' 同判不算凭据。
 *
 * 三源同判据的单一实现（RX2-01「显示 ≠ 生效」分叉防线）：resolver.isUsableApiKey（
 * models.json / auth.json 侧）与 helper.hasUsableStoredApiKey（catalog / custom 源
 * apiKeySet 收窄）委托本函数，hasUsableInstanceApiKey 在其上叠 command 维度——一处收紧
 * 三处同收，杜绝「一处收紧另两处忘改」的判据漂移（三源对拍测试锁定同一输入矩阵）。
 * command 维度只属实例注册面（实例桥读侧拒绝，实装锚点见 hasUsableInstanceApiKey），
 * auth.json / models.json / catalog 源不存在该维度，故不并入本原语。
 */
export function isUsableCredentialValue(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * 实例是否持有可用凭据：trim 门（isUsableCredentialValue）且非 command 形态。'' 是 schema
 * 违规值；空白串（'   '，手改文件产物）与 '' 同判不算凭据（与 resolver isUsableApiKey、
 * F-G2-3 的 apiKeySet 收窄同一口径——凭据存在性判定三源同判据）。
 */
export function hasUsableInstanceApiKey(apiKey: unknown): boolean {
  return isUsableCredentialValue(apiKey) && !isCommandCredentialValue(apiKey)
}

/**
 * 实例 models override 的读侧判定（api.md 存储节「存在即整表覆盖该实例模型集」）：
 * 非空数组 = 生效清单；缺失 / 空数组 / 非数组 = undefined（缺省，继承 base 模型集）。
 *
 * 读侧有两处（设置页 provider 列表、默认模型有效性裁定），pi 侧实例桥是第三处——三处
 * 必须同一判定，否则设置页显示 16 个 base 模型而 pi 只认 override 的 1 个（展示可见 ≠
 * 执行可用）。
 */
export function readInstanceModelOverride(
  instance: Pick<ProviderInstance, 'models'>,
): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(instance.models) || instance.models.length === 0) return undefined
  return instance.models
}

// ── 实例模型集的解析单点（runtime 三个读方共用；pi 侧实例桥是字面量镜像）──────────
//
// override 条目是模型选择（id / enabled），不是重新声明一个模型。解析规则（设置页实例行 /
// 默认模型裁定 / zcode 镜像 / pi 注册面同一判定链）：
// - 条目 id 必须能在 base 当前定义里解析到，解析到的条目以 base 完整定义为底折叠——只带
//   {id} 的选择在四个视图里是同一个完整模型（name / reasoning / input / cost 等不丢）；
// - 解析不到的条目丢弃并告警，全部丢弃视同缺省（继承 base 当前可执行集）；
// - 条目不是带非空字符串 id 的对象 = 该实例的 override 畸形，按单实例隔离（不出行、不作
//   默认候选、不进镜像），其余实例与 base 行不受影响。
// 为什么必须只有一个解析函数：各读方各判各的会分叉——runtime 把任意 id 当有效模型展示，
// pi 侧因 api / baseUrl 无从折叠而丢弃并回落继承（设置页显示 1 个模型、pi 注册另一组）。

/** override 条目的最小形态判据（与 pi 侧实例桥 isModelOverrideEntry 同一判据）：带非空字符串 id 的对象；返回其 id，畸形返回 undefined。 */
function modelOverrideEntryId(entry: unknown): string | undefined {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined
  const id = (entry as { id?: unknown }).id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/** 存量端点三键：不进折叠结果（条目不携带端点与请求头改写，端点随 provider 定义）。 */
const SELECTION_ENDPOINT_KEYS: ReadonlySet<string> = new Set(['baseUrl', 'headers', 'authHeader'])

/**
 * 选择条目可覆盖的字段及其声明类型。为什么只收同型值：条目是手改文件的第二入口，类型错
 * 的值（如 input: "text"）进了展示映射会让整张 provider 列表抛错，逐条隔离被击穿；类型不符
 * 的条目值在 runtime 读侧忽略，该字段保持 base 定义值（pi 侧由注册期结构校验裁决）。
 */
const SELECTION_FIELD_TYPES: Readonly<Record<string, 'string' | 'boolean' | 'number' | 'array' | 'object'>> = {
  id: 'string',
  name: 'string',
  api: 'string',
  reasoning: 'boolean',
  input: 'array',
  cost: 'object',
  contextWindow: 'number',
  maxTokens: 'number',
  thinkingLevelMap: 'object',
  compat: 'object',
  enabled: 'boolean',
}

function isSelectionFieldValue(field: string, value: unknown): boolean {
  const expected = SELECTION_FIELD_TYPES[field]
  if (expected === undefined) return false
  if (expected === 'array') return Array.isArray(value)
  if (expected === 'object') return typeof value === 'object' && value !== null && !Array.isArray(value)
  return typeof value === expected
}

/** 以 base 定义为底折叠选择条目（与 pi 侧实例桥同一折叠规则）：端点三键不进模型，其余同型字段条目值优先。 */
function foldSelectionEntry<T extends { id: string }>(base: T, entry: Record<string, unknown>): T & { enabled?: boolean } {
  const folded: Record<string, unknown> = { ...base }
  for (const [field, value] of Object.entries(entry)) {
    if (!SELECTION_ENDPOINT_KEYS.has(field) && isSelectionFieldValue(field, value)) folded[field] = value
  }
  return folded as T & { enabled?: boolean }
}

/** 日志内插的文件来源字符串：JSON 转义压平控制字符（换行不能伪造出独立日志行）。 */
function quotedForLog(value: string): string {
  return JSON.stringify(value)
}

/**
 * 实例模型集的解析结果。inherit = 继承「传到 inheritModels 的那个集合」（override 缺省，
 * 或选择集里没有能解析到的条目）；selection = 整表覆盖该实例模型集（顺序 = 选择顺序）；
 * malformed = override 含畸形条目，该实例按单实例隔离。
 */
export type InstanceModelResolution<T extends { id: string }> =
  | { state: 'inherit'; models: T[] }
  | { state: 'selection'; models: Array<T & { enabled?: boolean }> }
  | { state: 'malformed' }

/**
 * 实例模型集解析（纯函数）：override 条目按 id 在 baseModels 里解析并折叠。
 *
 * 两个集合角色不同（pi 侧两种力学各吃一套），且**都必填**：
 * - `baseModels`（折叠集）= **base 定义集（不含 overlay 与 models.json）**：pi 侧
 *   applyModelsOverride 的折叠基准 baseModelDefinitionIndex 就是 currentBaseModels（内置
 *   快照）⊕ 操作模型（dist/core/provider-composer.js:189-196 applyExtension 的带 models
 *   分支按定义逐条折叠；语义登记 PS-116）。override 条目在 pi 侧只在定义里查，查不到即丢弃
 *   + warn。同 id 实例虽然真继承时能看到 pi.dev 独有模型，override 里也选不到它们（选了 pi
 *   侧同样丢）。
 * - `inheritModels` = override 缺省 / 全部丢弃时 pi 侧**真继承**到的可执行集：同 id 实例 =
 *   base 组合定义（内置 ⊕ pi.dev ⊕ models.json）→ 调用方传 getInstanceVisibleModels(instance)；
 *   后缀实例与附加段 = 折叠集本身（pi 侧显式携带同一清单，「全部丢弃视同缺省」在两侧指向
 *   同一个集合），调用方传同一数组。
 *
 * 为什么 `inheritModels` 不给缺省值 = baseModels：缺省会让「继承集 = 折叠集」与「继承集 ≠
 * 折叠集」在调用点不可区分——新增的 pi 侧消费方按两参调用就静默回到「同 id 实例继承集取
 * 定义集」的旧口径（overlay 模型静默消失，无红灯）；而 zcode 镜像这类「折叠集 = 继承集」
 * 的调用点恰好需要相反取数。差异由调用点的引擎语义决定，类型系统区分不了引擎，只能强制
 * 显式声明（zcode 侧传同一数组并注明同源）。附加段 / zcode 镜像的折叠集与继承集同源
 * （模板 ⊕ 远程元数据 / 镜像自己的映射源形态）。
 */
export function resolveInstanceModels<T extends { id: string }>(
  instance: Pick<ProviderInstance, 'id' | 'instanceOf' | 'models'>,
  baseModels: readonly T[],
  inheritModels: readonly T[],
): InstanceModelResolution<T> {
  const entries = readInstanceModelOverride(instance)
  if (entries === undefined) return { state: 'inherit', models: [...inheritModels] }
  const baseById = new Map(baseModels.map(model => [model.id, model]))
  const selected: Array<T & { enabled?: boolean }> = []
  const dropped: string[] = []
  for (const entry of entries) {
    const id = modelOverrideEntryId(entry)
    if (id === undefined) {
      console.warn(
        `[provider-catalog] 实例 ${quotedForLog(instance.id)} 的 models override 含畸形条目（条目不是对象，或 id 不是非空字符串），`
        + '该实例不出行、不作默认候选、不进镜像（pi 侧实例桥同样跳过注册）——修正或删除该条目后恢复',
      )
      return { state: 'malformed' }
    }
    const base = baseById.get(id)
    if (base === undefined) {
      dropped.push(id)
      continue
    }
    selected.push(foldSelectionEntry(base, entry as Record<string, unknown>))
  }
  if (dropped.length > 0) {
    console.warn(
      `[provider-catalog] 实例 ${quotedForLog(instance.id)}（base ${quotedForLog(instance.instanceOf)}）的 models override 丢弃 `
      + `${dropped.length} of ${entries.length} 个条目（id 不在 base 定义集内——内置快照 / 模板 ⊕ 远程元数据，`
      + '不含 pi.dev 目录 overlay 与 models.json；必填字段无从折叠）: '
      + dropped.map(quotedForLog).join(', '),
    )
  }
  return selected.length > 0
    ? { state: 'selection', models: selected }
    : { state: 'inherit', models: [...inheritModels] }
}

// ── 实例凭据引用名（pi 子进程出站 env 的按名放行名单）─────────────────────
//
// 实例 apiKey 可以是 `$ENV_VAR` 模板，由 pi 进程从自己的进程环境展开。pi 子进程
// env 经白名单过滤，模板引用的变量必须由 spawn 装配链按引用名放行才到得了 pi。名单的
// 取数点 = 实例清单读通道（infra/pi/pi-provider-store getProviderInstanceCredentialEnvNames），
// 这里只做「已读出的实例集 → 引用名」的纯派生；模板语法与凭据 resolver 同源（pi-rpc
// config-value-template）——resolver 判「已配置」的变量与放行的变量才不会分叉。
// （实例 headers 字段随 2026-12-04 设计修订移除出实例面，不再有 headers 模板引用名。）

/**
 * 实例清单 → 启用实例的 apiKey 值里 `$ENV` 模板引用的环境变量名（去重）。
 * 停用实例不注册进 pi，不取。command 形态（`!` 前缀）不是模板，零引用名。
 * 入参是读通道的已校验条目：文件缺失 / 损坏的降级（空清单 + 告警）归
 * ProviderInstancesStore 读路径。
 */
export function instanceCredentialEnvNames(instances: readonly ProviderInstance[]): Set<string> {
  const names = new Set<string>()
  for (const instance of instances) {
    if (instance.enabled === false) continue
    if (instance.apiKey !== undefined) {
      for (const name of collectConfigValueEnvNames(instance.apiKey)) names.add(name)
    }
  }
  return names
}

// ── 「快照 ⊕ overlay」合并视图单真相（D4）────────────────────────

/** 快照模型索引（providerId → 快照 models）。JSON import 即内存常驻，构建零 IO。 */
const snapshotModelsById = new Map<string, CatalogModel[]>(
  ((builtinData.providers ?? []) as Array<{ id: string; models: CatalogModel[] }>).map(
    p => [p.id, p.models] as [string, CatalogModel[]],
  ),
)

/**
 * 远程目录 overlay 条目 → 快照模型同形（合并进快照集合前的归一）。
 * pi.dev 条目字段与内置 catalog 同构，缺省字段按展示/校验层安全默认填充。
 * （原 provider-config-helper 内联 overlayToBuiltinShape 搬迁——合并单点拥有归一职责，
 * 消费方不再各自拼接。）
 *
 * D7：`api`/`baseUrl` **不再用空串捏造缺省**——pi 的 OverlayModel 这两字段本就是 optional，
 * 空串是归一化捏造（会被合并视图/派生的消费方当成真实值，也可能经某条写路径进 models.json）。
 * 缺省 = 不置键，消费方按 pi 语义回落（BuiltinModelSummary.api/baseUrl 已 optional）。
 */
function overlayToCatalogModel(m: OverlayModel): CatalogModel {
  return looseModelToCatalogModel(m as unknown as Record<string, unknown>)
}

/**
 * 字段可缺的模型条目 → 快照模型同形（overlay 条目与远程元数据补丁追加的新模型共用：
 * 两者的可选字段都允许缺省，归一规则只有一份——两处各写一份会在缺省值上分叉）。
 */
function looseModelToCatalogModel(m: Record<string, unknown>): CatalogModel {
  const id = String(m.id)
  const { api, baseUrl } = m
  return {
    id,
    name: typeof m.name === 'string' ? m.name : id,
    ...(typeof api === 'string' ? { api } : {}),
    ...(typeof baseUrl === 'string' ? { baseUrl } : {}),
    reasoning: m.reasoning === true,
    input: Array.isArray(m.input) ? (m.input as unknown[]).filter((v): v is 'text' | 'image' => v === 'text' || v === 'image') : ['text'],
    cost: (m.cost ?? null) as CatalogModel['cost'],
    compat: (m.compat ?? null) as CatalogModel['compat'],
    contextWindow: typeof m.contextWindow === 'number' ? m.contextWindow : 0,
    maxTokens: typeof m.maxTokens === 'number' ? m.maxTokens : null,
    thinkingLevelMap: (m.thinkingLevelMap ?? null) as CatalogModel['thinkingLevelMap'],
  }
}

/** 合并视图 = 模型集 + 该 provider 的 overlay 三态（校验层据三态裁决 auto-fix / pass-through）。 */
export type MergedCatalogView = {
  /** 快照打底、仅 fresh 态 overlay 并入（同 id 覆盖 / 新 id 追加，对齐 pi mergeModels）的有效模型集 */
  models: CatalogModel[]
  /** overlay 三态（D5）：expired → models 已退化为纯快照；never-seen → 校验层须 pass-through */
  overlayState: CatalogOverlayState
}

/**
 * 取 provider X 的「快照 ⊕ overlay」合并视图（D4 单点，listProviders 展示与 base provider
 * 的有效性校验都从它取，不再各自拼接）。
 *
 * 不是「pi 可执行集」：overlay 取数含 taiji 自刷缓存（可领先 pi store），同 id 实例的继承 /
 * 有效性集走 getInstanceVisibleModels（pi 可见源）。
 *
 * 返回 undefined = provider 不在快照内（非 catalog provider；D6 维持快照门禁，
 * 快照外 provider 不构成合并视图）。纯同步只读，overlay 读侧自带 mtime 缓存 +
 * fail-safe（文件缺失/损坏按 never-seen 处理），session create 热路径安全。
 */
export function getMergedCatalogModels(providerId: string): MergedCatalogView | undefined {
  const snapshot = snapshotModelsById.get(providerId)
  if (!snapshot) return undefined
  const overlayState = getCatalogOverlayState(providerId)
  const merged = new Map<string, CatalogModel>(snapshot.map(m => [m.id, m]))
  // 仅 fresh 态并入 overlay；expired（staleness 过滤 / 404/501 lastModified:0）与
  // never-seen 时 models == 纯快照——态 2 的「按快照裁定」由此构造性成立
  if (overlayState.state === 'fresh') {
    for (const m of overlayState.models) {
      merged.set(m.id, overlayToCatalogModel(m))
    }
  }
  return { models: [...merged.values()], overlayState }
}

// ── 实例的 pi 执行侧可执行集（G8：实例模型清单跟随 base，按注册形态分型）────────

/**
 * base **定义集**（pi 侧显式注册时携带 / override 折叠的基准清单，**不含 pi.dev overlay 与
 * models.json**）——后缀实例与附加段实例的供数点，同时是实例 override 的折叠基准。
 *
 * 名字里的「定义」= pi 组合链的折叠基准：pi 侧 applyModelsOverride 只在 base 定义里查
 * override 条目，查不到即丢弃；后缀 / 附加段实例在 pi 里没有 base 定义可继承，注册时显式
 * 携带这份清单（instances-bridge `currentBaseModels` = getBuiltinModels，实装锚点
 * dist/core/provider-composer.js:189-196 applyExtension、语义登记 PS-116）。
 *
 * - pi 内置 base：编译期快照（builtin-providers.json，与 pi-ai 内置目录同源）。不能把
 *   overlay / models.json 的模型算进来：多算一个就等于让用户把 pi 侧未注册的模型选成实例
 *   默认，切模型当场 `Model not found`。
 * - 附加段 base（taijiExtra）：模板快照 ⊕ 远程元数据补丁——pi 侧实例桥的显式清单
 *   （taiji-extra-models）的同一集合。域缓存缺失 / 损坏 = 纯模板（loadRemoteConfig fail-safe）。
 *
 * 消费方清单（三处，语义两用，均按「定义集」而非可见集读）：
 * - 折叠集：provider-config-helper buildInstanceProviderInfo、pi-provider-store
 *   adjudicateInstanceDefault（resolveInstanceModels 的 baseModels 入参）；
 * - 供数：getInstanceVisibleModels 的后缀 / 附加段分支、zcode-provider-sync-wiring
 *   defaultTaijiExtraModels（附加段可见集本身 = 定义集，二者相等）。
 * 可见集另有其义：pi 内置 base 的实例可见集 = pi 可见源合并（快照 ⊕ pi models-store
 * overlay，见 getPiExecutableCatalogModels）；本函数只给定义层。把两者当同一集合会让 pi.dev
 * 目录独有模型在选择器消失、并把用户设的合法默认模型判失效改写 settings.json
 * （2026-12-13 回归的根因）。
 */
export function getBaseDefinitionModels(baseId: string): CatalogModel[] {
  if (isTaijiExtraProvider(baseId)) return taijiExtraVisibleModels(baseId)
  return snapshotModelsById.get(baseId) ?? []
}

/**
 * pi 执行侧可见的合并视图（内置 base 专用）：快照 ⊕ **pi store** overlay。
 *
 * 与 getMergedCatalogModels 的差别只有 overlay 取数源：这里只认 pi binary 自己落盘的
 * models-store.json（getPiVisibleOverlayState），不认 taiji 自刷缓存
 * （provider-catalog-overlay.json，pi 进程从不读它）。原因 = 两份源各自刷新，自刷缓存
 * 可以领先 pi store；把领先条目算进可执行集会让同 id 实例的默认模型裁定放行，而 pi 侧
 * `set_model` 报 `Model not found`（且 `__taiji_refresh_models__` 走 allowNetwork:false
 * 救不回来——只有 pi 自己的目录刷新能把条目带进 store）。展示侧的 base 行（无同 id 实例时）
 * 仍用 getMergedCatalogModels，多展示一个 pi 尚未追上的模型是可接受的瞬态（pi 下一次目录
 * 刷新 / 重开会话即追上）；同 id 实例行按本函数取数，选择器上不会出现切不过去的模型。
 * 判「pi 能不能跑」不得拿合并视图代理。
 */
function getPiExecutableCatalogModels(providerId: string): CatalogModel[] | undefined {
  const snapshot = snapshotModelsById.get(providerId)
  if (!snapshot) return undefined
  const overlayState = getPiVisibleOverlayState(providerId)
  const merged = new Map<string, CatalogModel>(snapshot.map(m => [m.id, m]))
  if (overlayState.state === 'fresh') {
    for (const m of overlayState.models) merged.set(m.id, overlayToCatalogModel(m))
  }
  return [...merged.values()]
}

/**
 * 实例在 pi 执行侧的**真实可执行模型集**——实例缺省模型集的跟随源，runtime 读侧取数单点
 * （消费方 = 设置页实例行 model.list（provider-config-helper buildInstanceProviderInfo）与
 * 默认模型有效性裁定（pi-provider-store adjudicateInstanceDefault））。
 *
 * 按 pi 侧实例桥的注册形态分型（pi 实装锚点：dist/core/provider-composer.js:189-196
 * applyExtension——:192-193 的 `!config.models` 分支原样返回，:195 带 models 时按定义整体
 * 替换；base 在 dist/core/model-runtime.js:88-95 逐个套 withRemoteCatalog；语义登记 = PS-116
 * 〔docs/pi-semantics.json〕）：
 *
 * - **同 id 实例**（id === instanceOf，首实例常态）：pi 侧注册省略 models = 真继承，组合
 *   结果 = 内置目录 ⊕ pi.dev 目录 ⊕ models.json。故 runtime 取快照 ⊕ **pi store** overlay
 *   （getPiExecutableCatalogModels）——overlay 只认 pi 自己落盘的 models-store.json
 *   （getPiVisibleOverlayState），不认 taiji 自刷缓存：后者 pi 不读、可以领先，算进可执行集
 *   就会把 pi 侧还没注册的模型判成合法默认（放行即 `set_model` 报 `Model not found`，
 *   allowNetwork:false 的按需刷新救不回来）。三态规则与 pi 自己按 catalogGeneratedAt
 *   过滤 remote 缓存同源。
 * - **后缀实例**（id !== instanceOf）：pi 里没有同 id base 定义可继承，桥显式携带内置快照
 *   （instances-bridge currentBaseModels = getBuiltinModels）→ 取 getBaseDefinitionModels 同一
 *   份快照；多报一个模型就等于让用户把 pi 未注册的模型选成实例默认（切模型 Model not found）。
 * - **附加段实例**（instanceOf 是 taijiExtra 快照成员）：同 id 与后缀同形（pi 里无 base 定义
 *   可继承，桥一律显式携带清单）→ 模板快照 ⊕ 远程元数据，同 getBaseDefinitionModels 附加段分支。
 *
 * 登记差额（同 id 形态，有意不补）：pi 的 applyModelsJson 还会把 models.json 里该 base 的
 * 模型并进继承集，本函数不含 models.json（models.json 读侧在 infra 层，services 层不 value
 * import infra）。两处可见后果 + 恢复路径：
 * - 默认模型：默认指向 models.json 独有条目时 adjudicateInstanceDefault 判失效并 auto-fix
 *   （改写 settings.json，用户需重选该模型）；
 * - 列表可见性：同 id 实例行取代 base 行（provider-config-helper `result.filter(p =>
 *   !instanceIds.has(p.id))`），实例行模型集不含 models.json → 该 provider 一旦有同 id 实例，
 *   其 models.json 自定义模型在设置页与模型选择器整体消失（后缀实例不影响 base 行）。
 * 该差额在目录投喂删除前同样存在（旧口径 = 合并视图，从未含 models.json），不是本分支引入的
 * 回归。并列修复方向（显式 debt）：把 models.json 模型源注入 services 层，两处一并消除。
 *
 * 跨端一致性断言（后缀形态推导集 ⊆ pi 侧注册集；同 id 形态 = pi 真可见集）在
 * extensions/universal/provider-live-sync/src/__tests__/instances-bridge-pi-runtime.test.ts。
 * 为什么必须只有一个取数点：runtime 侧几处各取各的会在同一份实例配置上给出不同可见模型
 * （设置页列出 A、默认模型裁定认 B、zcode 镜像又一套）。
 */
export function getInstanceVisibleModels(
  instance: { readonly id: string; readonly instanceOf: string },
): CatalogModel[] {
  if (isTaijiExtraProvider(instance.instanceOf)) return getBaseDefinitionModels(instance.instanceOf)
  if (instance.id === instance.instanceOf) return getPiExecutableCatalogModels(instance.instanceOf) ?? []
  return getBaseDefinitionModels(instance.instanceOf)
}

/** 附加段 base：模板 ⊕ 远程补丁 → 快照模型同形（补丁追加的新模型只要求给 id，缺省字段按 looseModelToCatalogModel 补齐）；空 id 条目剔除。 */
function taijiExtraVisibleModels(baseId: string): CatalogModel[] {
  const entry = getProviderMetadataEntry(loadProviderModelMetadata(), baseId)
  return applyProviderModelMetadata(getTaijiExtraTemplateModels(baseId), entry)
    .filter(m => typeof m.id === 'string' && m.id.trim() !== '')
    .map(looseModelToCatalogModel)
}
