/**
 * Provider catalog 判据工具 + 「快照 ⊕ overlay」合并视图单真相（D4）。
 *
 * 基于 builtin-providers.json 副本（编译期 import）判断 providerId
 * 是否属于 pi 内置 catalog。副本只作判据 + UI 展示，非运行时定义权威。
 *
 * D4（设计 pi-evolution-consistency-and-project-switcher）：「有效模型」此前有两个
 * 独立定义——展示视图 listProviders 内联合并（快照 ⊕ overlay），校验视图
 * pi-provider-store 只查快照索引，两处必然漂移（失败模式 A 的根因）。现合并逻辑
 * 收拢到本模块 getMergedCatalogModels 单点，展示与校验都从它取合并视图。
 */
import builtinData from '../generated/builtin-providers.json'
import { collectConfigValueEnvNames, isCommandConfigValue } from '@zhushanwen/pi-rpc'
import type { BuiltinProviderTemplate, ProviderInstance } from '@taiji/shared'
import {
  getCatalogOverlayState,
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
 * 实例是否持有可用凭据：非空字符串且非 command 形态。'' 是 schema 违规值，等同无凭据。
 */
export function hasUsableInstanceApiKey(apiKey: unknown): boolean {
  return typeof apiKey === 'string' && apiKey !== '' && !isCommandCredentialValue(apiKey)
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

// ── 实例凭据引用名（pi 子进程出站 env 的按名放行名单）─────────────────────
//
// 实例 apiKey / headers 可以是 `$ENV_VAR` 模板，由 pi 进程从自己的进程环境展开。pi 子进程
// env 经白名单过滤，模板引用的变量必须由 spawn 装配链按引用名放行才到得了 pi。名单的
// 取数点 = 实例清单读通道（infra/pi/pi-provider-store getProviderInstanceCredentialEnvNames），
// 这里只做「已读出的实例集 → 引用名」的纯派生；模板语法与凭据 resolver 同源（pi-rpc
// config-value-template）——resolver 判「已配置」的变量与放行的变量才不会分叉。

/**
 * 实例清单 → 启用实例的 apiKey 与 headers 值里 `$ENV` 模板引用的环境变量名（去重）。
 * 两者 pi 都按同一套配置值语法解析（apiKey 经 composeApiKeyAuth，headers 经
 * resolveHeadersOrThrow），故两处都取。停用实例不注册进 pi，不取。command 形态
 * （`!` 前缀）不是模板，零引用名。入参是读通道的已校验条目：文件缺失 / 损坏的降级
 * （空清单 + 告警）归 ProviderInstancesStore 读路径。
 */
export function instanceCredentialEnvNames(instances: readonly ProviderInstance[]): Set<string> {
  const names = new Set<string>()
  for (const instance of instances) {
    if (instance.enabled === false) continue
    if (instance.apiKey !== undefined) {
      for (const name of collectConfigValueEnvNames(instance.apiKey)) names.add(name)
    }
    for (const headerValue of Object.values(instance.headers ?? {})) {
      for (const name of collectConfigValueEnvNames(headerValue)) names.add(name)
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
 * 取 provider X 的「快照 ⊕ overlay」合并视图（D4 单点，listProviders 与
 * pi-provider-store 的默认模型有效性判定都从它取，不再各自拼接）。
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

// ── 实例模型集的跟随源（G8：实例模型清单跟随上游动态）──────────────────────

/**
 * base 的当前可见模型集——实例缺省模型集的跟随源，runtime 读侧的取数单点（消费方 =
 * 设置页实例行 / model.list（provider-config-helper buildInstanceProviderInfo）与默认模型
 * 有效性裁定（pi-provider-store adjudicateInstanceDefault）；zcode 镜像的附加段供数同源）。
 * 按 base 分型取数，与另两个视图同一集合：
 * - pi 内置 base：合并视图（快照 ⊕ fresh overlay）——pi 侧是目录投喂 fresh 并集（同 id
 *   实例继承、后缀实例显式携带，instances-bridge currentBaseModels），zcode 镜像取同一个
 *   getMergedCatalogModels；
 * - 附加段 base（taijiExtra）：模板快照 ⊕ 远程元数据补丁——pi 侧实例桥的显式清单
 *   （taiji-extra-models）、zcode 镜像 getTaijiExtraModels 的同一集合。域缓存缺失 / 损坏
 *   = 纯模板（loadRemoteConfig fail-safe）。
 * 为什么必须只有一个取数点：此前 runtime 侧三处取编译期快照、另两个视图取当前可见集，
 * 目录投喂带来 base 的新模型后说法不一——设置页实例行与模型选择器缺该模型、默认模型
 * 指向它时被 auto-fix 改写，而 pi 侧实例已经能用它（展示可见 ≠ 执行可用）。读侧每次现取，
 * 目录刷新后的下一次列表读取即跟上，不需要运行中检测通道（K1/R11 不变）。
 */
export function getBaseVisibleModels(baseId: string): CatalogModel[] {
  if (isTaijiExtraProvider(baseId)) return taijiExtraVisibleModels(baseId)
  return getMergedCatalogModels(baseId)?.models ?? []
}

/** 附加段 base：模板 ⊕ 远程补丁 → 快照模型同形（补丁追加的新模型只要求给 id，缺省字段按 looseModelToCatalogModel 补齐）；空 id 条目剔除。 */
function taijiExtraVisibleModels(baseId: string): CatalogModel[] {
  const entry = getProviderMetadataEntry(loadProviderModelMetadata(), baseId)
  return applyProviderModelMetadata(getTaijiExtraTemplateModels(baseId), entry)
    .filter(m => typeof m.id === 'string' && m.id.trim() !== '')
    .map(looseModelToCatalogModel)
}
