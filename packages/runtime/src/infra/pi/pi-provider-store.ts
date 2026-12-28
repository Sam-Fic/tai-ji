/**
 * Pi Provider/Model/Settings Store — pi 配置文件读写层。
 *
 * 重构说明（Phase 1 拆分）：本文件曾 883 行超 ESLint max-lines(500)，现按职责拆到
 * pi-maintenance / pi-enabled-models / pi-skill-paths / pi-provider-repair。本文件保留
 * models.json 读写 + provider CRUD + defaultModel 校验 + refresh + sanitizeInvalidProviders
 *（依赖 modelsStore 模块级缓存）+ barrel re-export 保 import 路径不变，行为/签名零变化。
 */

// builtin provider catalog（QuickSetup 模板源）：sanitizeInvalidProviders 对 catalog 已知的
// 空壳 provider 合并 models 修复而非删除（对齐 config-service 的 builtinModelsById 先例）。
import builtinData from '../../generated/builtin-providers.json'
import { deriveEnabled, getBaseDefinitionModels, getMergedCatalogModels, hasUsableInstanceApiKey, instanceCredentialEnvNames, isCatalogProvider, resolveInstanceExecutableModels, resolveInstanceModels } from '../../services/provider-catalog.js'
// U6③：id 规则与写侧共享同一谓词单点（分层说明见 provider-model-item.ts 头注释；
// 检查白名单登记同 provider-catalog 纯函数先例）
import { normalizeModelIdOrReject } from '../../services/provider-model-item.js'
// 链 3（凭据读路径收尾，D3）：infra 层只 type-only import 接口，不 value import 实现
// （C-comm-03；实现在 services/auth，由组合根经模块级 init setter 注入）。
import type { IProviderCredentialResolver } from '../../services/ports/provider-credential-resolver.js'
import { existsSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { JsonStore, quarantineCorruptFile } from '../../utils/json-store.js'
import { getModelsPath } from './pi-paths.js'
// settings.json 的唯一读写层（D17 收尾）：readSettings/updateSettingsFields/PiSettings/缓存/
// 跨进程锁/原子写都收敛到 pi-settings-store，model 域（本文件）与 extension 域共享同一
// 所有者 + 缓存 + 锁。
import {
  readSettings,
  updateSettingsFields,
  invalidateSettingsCache,
} from './pi-settings-store.js'
// enabledModels 白名单读写（Phase 1 拆出到 pi-enabled-models）：本文件的 pickFirstModelProvider /
// findValidDefaultModel 经 getEnabledModels 派生启用状态，不直接碰 settings.enabledModels。
import { getEnabledModels } from './pi-enabled-models.js'
// provider 有效性校验（Phase 1 拆出到 pi-provider-repair）：sanitizeInvalidProviders 启动时
// 剔除空壳 provider 用。isInvalidProvider 是纯函数，不碰 modelsStore。
import { isInvalidProvider } from './pi-provider-repair.js'
import type { ProviderId, ProviderInstance } from '@taiji/shared'
import { AGGREGATION_PROVIDER_ID } from '@taiji/shared'

// 类型定义抽至 pi-provider-model-types.ts（本文件行数预算）；原路径 re-export 保持
// import 路径不变（消费方零改动）。
import type { PiModelDefinition, PiModelsConfig, PiProviderConfig } from './pi-provider-model-types.js'
export type { ModelsConfigView, PiModelDefinition, PiModelsConfig, PiProviderConfig, ProviderConfigView } from './pi-provider-model-types.js'

export type { PiSettings } from './pi-settings-store.js'

// ── 缓存 ─────────────────────────────────────────────────────
// 注：settings.json 的缓存 + readSettings/writeSettings 收敛到 pi-settings-store（D17）。
// 此处 models.json 的 read-through 缓存 + 原子读写收敛到 JsonStore（P0-1）。

/**
 * models.json 路径。生产用 getModelsPath()（= <dataDir>/agent/models.json）。
 * 测试可经 setModelsPath() 指向临时目录，与 setSettingsPath 对称。
 */
let modelsFilePath: string = getModelsPath()

/** models.json 存储：read-through（revision 指纹校验 + ENOENT 容错）+ atomicWrite。 */
let modelsStore = createModelsStore(modelsFilePath)

/** 诊断日志里的损坏内容截断长度（对齐 provider-extras-store 的 SCHEMA_SNIPPET_MAX 家族形态）。 */
const SCHEMA_SNIPPET_MAX = 120

/**
 * models.json 损坏降级态错误（M4/RT-3#4）：schema 不匹配已隔离后，writeModels 拒绝
 * 以空骨架覆写时抛出。code 经 server.ts handleMessage 的 catch 透传为 error envelope。
 */
export class ModelsStoreCorruptedError extends Error {
  readonly code = 'models_store_corrupted'
  constructor(modelsPath: string, quarantineCopies: string[]) {
    const copyRef = quarantineCopies[0] ?? `${modelsPath}.corrupt-<ts>`
    super(`models.json 已损坏并被隔离（副本：${copyRef}），已拒绝写入以防空配置覆写。恢复指引：对比 .corrupt 副本找回配置写回后重试`)
    this.name = 'ModelsStoreCorruptedError'
  }
}

/**
 * 列出 models.json 的隔离取证副本（`models.json.corrupt-<ts>` 家族）。目录不可读返回 []。
 * 降级态判定 = 磁盘真值（见 isModelsStoreCorrupted）——JsonStore 的隔离是 rename 语义，
 * 两条隔离路径（本文件 deserialize 的 schema 不匹配 + JsonStore readFromDisk 的
 * JSON.parse 失败）殊途同归到同一磁盘后态，内存标志反而会漏记后者。
 */
function findQuarantinedModelsCopies(): string[] {
  try {
    const dir = dirname(modelsFilePath)
    const prefix = `${basename(modelsFilePath)}.corrupt-`
    return readdirSync(dir).filter(name => name.startsWith(prefix)).map(name => join(dir, name))
  } catch {
    return []
  }
}

/**
 * models.json 是否处于损坏降级态（原位文件已被隔离移走、providers 读回空骨架、
 * 真实数据只在 .corrupt 副本）。随 config.providers RPC 下发 UI（字段名 corrupted，
 * 与 system-prompt / terminal 两处一致）。自愈：副本内容写回原位 → false；
 * 保守方向：副本尚在 + 原位被整体删除（未恢复）时保持 true，写侧拒绝、强制显式恢复。
 */
export function isModelsStoreCorrupted(): boolean {
  return findQuarantinedModelsCopies().length > 0 && !existsSync(modelsFilePath)
}

function createModelsStore(path: string): JsonStore<PiModelsConfig> {
  return new JsonStore<PiModelsConfig>(path, { providers: {} }, {
    deserialize: (raw): PiModelsConfig => {
      const providers = (raw as PiModelsConfig | null | undefined)?.providers
      const schemaOk = !!raw && typeof raw === 'object' && providers !== null
        && providers !== undefined && typeof providers === 'object' && !Array.isArray(providers)
      if (!schemaOk) {
        // schema 不匹配 = 损坏（M4/RT-3#4）：隔离保现场后回空骨架，不再只 warn——
        // 否则下一次 writeModels 会以 {providers:{}} 全量覆写，用户全部 provider 配置
        // （含明文 apiKey）不可逆丢失。providers 为 null/数组是穿透原 typeof 检查的
        // 隐患形态，一并按损坏处置。
        quarantineCorruptFile(path, {
          tag: 'provider-store',
          reason: 'schema mismatch (expect { providers: {} })',
          cause: new Error(`unexpected shape: ${JSON.stringify(raw)?.slice(0, SCHEMA_SNIPPET_MAX)}`),
        })
        return { providers: {} }
      }
      return raw as PiModelsConfig
    },
  })
}

/**
 * 覆盖 models.json 路径（仅测试用）。生产不应调用。
 * 重建 store 实例并清空缓存，确保后续读拿到新路径的文件。
 */
export function setModelsPath(path: string): void {
  modelsFilePath = path
  modelsStore = createModelsStore(path)
}

// ── Models.json 操作 ──────────────────────────────────────────

export function readModels(): PiModelsConfig {
  return modelsStore.read()
}

/**
 * 全量覆写 models.json。[M4/RT-3#4] 损坏降级态下拒绝写入（readModels 回的空骨架 +
 * 本次变更会把用户其余 provider 含明文 apiKey 全部静默清空），抛带 code 的
 * ModelsStoreCorruptedError 上抛到 server catch 转 error envelope。
 */
export function writeModels(config: PiModelsConfig): void {
  if (isModelsStoreCorrupted()) {
    throw new ModelsStoreCorruptedError(modelsFilePath, findQuarantinedModelsCopies())
  }
  modelsStore.write(config)
}

export function getProviderNames(): string[] {
  return Object.keys(readModels().providers)
}

export function getProviderConfig(providerId: string): PiProviderConfig | undefined {
  const config = readModels().providers[providerId]
  return config ? JSON.parse(JSON.stringify(config)) : undefined
}

/**
 * 扫描 providers，返回第一个含 model 的 provider 及其第一个 model id（D10）。
 *
 * upsertProvider / removeProvider 在 default 失效时各内联了一遍同样的「找第一个有
 * models 的 provider」循环。返回 undefined 表示无可用 provider。
 */
function pickFirstModelProvider(
  providers: Record<string, PiProviderConfig>,
): { provider: ProviderId; modelId: string } | undefined {
  // A8：跳过被 enabledModels 禁用的 provider（与 findValidDefaultModel 主路径检查一致），
  // 避免 removeProvider/upsertProvider 重选与 findValidDefaultModel fallback 选到用户已禁用的 provider。
  // enabledModels 空（全启用）时 deriveEnabled 恒 true，行为不变。重选场景 enabledModels 不变，
  // 实时读 getEnabledModels 安全（无 updateSettingsFields 回调内 stale 风险）。
  const enabledModels = getEnabledModels()
  for (const [pid, pcfg] of Object.entries(providers)) {
    if (!deriveEnabled(pid, enabledModels)) continue
    if (pcfg.models && pcfg.models.length > 0) {
      // pid 来自 models.json 磁盘 key（反序列化边界，design D5）→ as ProviderId
      return { provider: pid as ProviderId, modelId: pcfg.models[0].id }
    }
  }
  return undefined
}

/**
 * Provider 凭据解析唯一通道（D3 链 3 消费方）：模块级 init 注入（检查点 5 首选形态）。
 *
 * 为什么是模块级 setter 而非构造参数：本模块的消费点（findValidDefaultModel / getDefaultModel）
 * 是模块级函数，调用方（rpc-client spawn / session 激活 / PiConfigStore 委托）到不了构造参数。
 * 组合根（index.ts）在装配期调用 initProviderCredentialResolver，且**必须先于任何
 * findValidDefaultModel 调用**——本模块在未注入时的降级是「视为无凭据」（安全、不抛错），
 * 旧的私有裸读（直读 agentDir/auth.json）已随本单元删除——这正是要消灭的第 3 条解析链。
 * resolver 构造无 IO、读取懒发生（auth.json 经 AuthStorage 同步原语 + models.json 经 configStore）。
 */
let credentialResolver: IProviderCredentialResolver | undefined

/** RT-3#5：未注入一次性 warn 状态（(re)注入时重置——再次未注入可再报）。 */
let warnedResolverMissing = false

/**
 * 取 resolver；未注入打一次性 warn（RT-3#5）：`resolver?.… ?? false` 使「未注入」与
 * 「确无凭据」同值，装配序漂移会全量判无凭据且零告警。返回语义不变（组合根契约）。
 */
function credentialResolverOrWarn(context: string): IProviderCredentialResolver | undefined {
  if (credentialResolver) return credentialResolver
  if (!warnedResolverMissing) {
    warnedResolverMissing = true
    console.warn(`[provider-store] credential resolver not injected (context: ${context}) — all providers treated as credential-less, no default model will be resolved. Composition root must call initProviderCredentialResolver before any model lookup.`)
  }
  return undefined
}

/**
 * 注入凭据 resolver（生产 = 组合根装配期调用；测试可传 undefined 清空注入，用于断言
 * 「未注入 → 视为无凭据」的安全降级行为与装配序契约）。
 */
export function initProviderCredentialResolver(resolver: IProviderCredentialResolver | undefined): void {
  credentialResolver = resolver
  warnedResolverMissing = false
}

/**
 * 聚合路由默认可用性判定注入点（U3/D4 ④，模块级 setter——同 initProviderCredentialResolver
 * 先例：消费点 findValidDefaultModel 是模块级函数，调用方到不了构造参数）。
 *
 * 判定语义由组合根装配（routes 条目存在且 enabled 且路由扩展装载）；未注入时的降级 =
 * 视为可用（pass-through，不 auto-fix）——与 guards fail-open 同保守方向：auto-fix 改写
 * 用户默认配置的代价高于保留原值（改写会把合法路由默认静默换成物理模型）。
 */
let aggregationRouteAvailability: ((routeId: string) => boolean) | undefined

/** 注入聚合路由可用性判定（生产 = 组合根装配期调用；测试传 undefined 恢复 pass-through 缺省）。 */
export function initAggregationRouteAvailabilityCheck(
  check: ((routeId: string) => boolean) | undefined,
): void {
  aggregationRouteAvailability = check
}

/**
 * 实例清单读注入点（provider-instances 设计；模块级 setter——同 initProviderCredentialResolver
 * 先例：消费点 findValidDefaultModel 是模块级函数，调用方到不了构造参数）。
 * 未注入时的降级 = 视为无实例（实例 id 走既有「models.json 无条目」路径——实例默认会被
 * 误判失效 auto-fix 改写，生产组合根必须注入；装配序同 resolver：早于任何
 * findValidDefaultModel 调用）。
 */
let providerInstancesReader: { listSync(): ProviderInstance[] } | undefined

/** 注入实例清单读通道（生产 = 组合根装配期调用；测试传 undefined 恢复无实例缺省）。 */
export function initProviderInstancesReader(reader: { listSync(): ProviderInstance[] } | undefined): void {
  providerInstancesReader = reader
}

/**
 * 实例凭据 `$ENV` 模板引用的环境变量名（pi 子进程出站 env 按名放行的名单源）。
 * 经注入的实例清单读通道现取（生产 = ProviderInstancesStore.listSync：每次调用读盘，
 * 损坏 / 不可读降级空清单 + 告警，不抛）——spawn 装配链每次 start 调用，实例增删后的
 * 新会话即生效。未注入读通道 = 无实例 = 空集。
 */
export function getProviderInstanceCredentialEnvNames(): Set<string> {
  return instanceCredentialEnvNames(providerInstancesReader?.listSync() ?? [])
}

/**
 * 更新 provider 配置并同步校验 defaultModel。
 * 全程同步（无 await），避免竞态窗口。
 */
export function upsertProvider(providerId: string, config: PiProviderConfig): {
  newDefault?: { provider: ProviderId; modelId: string }
} {
  const models: PiModelsConfig = JSON.parse(JSON.stringify(readModels()))
  models.providers[providerId] = config
  writeModels(models)

  // 同步校验 defaultModel：经 updateSettingsFields('model') 单次锁内 RMW。
  // 结果通过外层变量捕获（mutator 不返回值）。
  let outcome: { newDefault?: { provider: ProviderId; modelId: string } } = {}
  updateSettingsFields('model', s => {
    if (s.defaultProvider !== providerId) { outcome = {}; return }

    // models 未参与本次更新（partial upsert：clearApiKey 剥离 apiKey / quota 覆写 /
    // QuickSetup 保存不携带 models）时跳过 default 校验——builtin override-only provider
    // 的 models.json 条目本无 models 数组，把 undefined 视作「模型被清空」会把
    // defaultProvider/defaultModel 静默删除并回退到别的 provider（用户默认模型在 OAuth
    // 授权成功瞬间被改写，spec §8 未授权该副作用）。显式传 models（含空数组）仍走校验。
    if (config.models === undefined) { outcome = {}; return }

    const newModelList = config.models
    // catalog provider 的 models.json 条目只承载用户 override（B-2 前端保存只回传
    // override 条目，无 override 时为 []），builtin 模型不在列表内——default 校验必须以
    // 「override ∪ catalog」为有效模型列表，否则 catalog 默认 provider 保存
    // override-only 条目时 builtin 默认模型被误判失效：models:[] 会删除 default 回退到
    // 其他 provider、models:[override] 会把 defaultModel 静默改写为 override 首项
    //（round 1 review must-fix #1）。非 catalog provider catalog 集为空，行为不变。
    // D4：catalog 集改从合并视图取（fresh overlay 并入，expired/never-seen == 快照），
    // overlay-only 模型在保存校验中同样合法。
    const catalogModels = getMergedCatalogModels(providerId)?.models ?? []
    const effectiveModelList = [
      ...newModelList,
      ...catalogModels.filter(bm => !newModelList.some(m => m.id === bm.id)),
    ]
    if (effectiveModelList.length === 0) {
      delete s.defaultProvider
      delete s.defaultModel
      const fallback = pickFirstModelProvider(models.providers)
      if (fallback) {
        s.defaultProvider = fallback.provider
        s.defaultModel = fallback.modelId
      }
      outcome = s.defaultProvider
        ? { newDefault: { provider: s.defaultProvider as ProviderId, modelId: s.defaultModel! } }
        : {}
      return
    }

    const currentModelId = s.defaultModel
    if (currentModelId && !effectiveModelList.find(m => m.id === currentModelId)) {
      s.defaultModel = effectiveModelList[0].id
      console.warn(`[provider-store] defaultModel "${currentModelId}" no longer in provider "${providerId}" (overrides ∪ builtin), falling back to "${effectiveModelList[0].id}"`)
    }
    outcome = { newDefault: { provider: providerId as ProviderId, modelId: s.defaultModel! } }
  })
  return outcome
}

/**
 * 删除 provider 并同步清理 defaultProvider/defaultModel。
 * 全程同步（无 await），避免竞态窗口。
 */
export function removeProvider(providerId: string): {
  removed: boolean
  newDefault?: { provider: ProviderId; modelId: string }
} {
  const models: PiModelsConfig = JSON.parse(JSON.stringify(readModels()))
  if (!(providerId in models.providers)) return { removed: false }
  delete models.providers[providerId]
  writeModels(models)

  // 同步清理 defaultProvider/defaultModel：经 updateSettingsFields('model') 单次锁内 RMW。
  let outcome: { removed: boolean; newDefault?: { provider: ProviderId; modelId: string } } = { removed: true }
  updateSettingsFields('model', s => {
    if (s.defaultProvider !== providerId) { outcome = { removed: true }; return }
    delete s.defaultProvider
    delete s.defaultModel
    const fallback = pickFirstModelProvider(models.providers)
    if (fallback) {
      s.defaultProvider = fallback.provider
      s.defaultModel = fallback.modelId
    }
    outcome = s.defaultProvider
      ? { removed: true, newDefault: { provider: s.defaultProvider as ProviderId, modelId: s.defaultModel! } }
      : { removed: true }
  })
  return outcome
}

/**
 * 清除 provider 的 models.json apiKey（I9 both 清理②：OAuth 授权成功后清另一种凭据）。
 *
 * 语义契约（纯删键 RMW）：条目存在且含 apiKey 键时，以「去掉 apiKey 的 rest」重新 upsert——
 * 盘上结果是键被删除，**绝不写空串**（空串是 pi schema 违规值：minLength:1，会让 pi 拒绝
 * 整个 models.json）。models 未参与本次更新时 upsertProvider 的 default 校验自动跳过。
 *
 * 从组合根闭包提取为具名函数：index.ts 不可 import（import 即执行 main()），提取后 I9
 * 清理②的落盘语义（删键而非空串）可在单测中直接断言。
 */
export function clearProviderApiKey(providerId: string): void {
  const existing = getProviderConfig(providerId)
  if (!existing || !('apiKey' in existing)) return
  const { apiKey: _removed, ...rest } = existing
  upsertProvider(providerId, rest)
}

export function getAllModels(): Array<PiModelDefinition & { providerId: string }> {
  const result: Array<PiModelDefinition & { providerId: string }> = []
  const models = readModels()
  for (const [providerId, providerConfig] of Object.entries(models.providers)) {
    for (const model of providerConfig.models ?? []) {
      result.push({ ...model, providerId })
    }
  }
  return result
}

// ── Settings.json 操作 ───────────────────────────────────────
// readSettings/writeSettings/setSettingsPath 收敛到 pi-settings-store（D17 唯一读写层）；
// updateSettingsFields 不在此 re-export（零外部消费者，直接从 pi-settings-store import）。
export { readSettings, writeSettings, setSettingsPath } from './pi-settings-store.js'

/** findValidDefaultModel 主路径：defaultProvider 有 models.json override 且未被禁用时的裁定。null = 未裁定，走 fallback。 */
function adjudicateOverrideDefault(
  defaultProvider: string,
  defaultModel: string,
  providerConfig: { models?: Array<{ id: string }> },
  isEnabled: boolean,
): { result: { provider: ProviderId; modelId: string } | null; wasFixed: boolean } | null {
  if (!providerConfig?.models?.length || !isEnabled) return null
  const found = providerConfig.models.find(m => m.id === defaultModel)
  if (found) {
    // defaultProvider 来自 settings.json 磁盘读（反序列化边界，design D5）→ as ProviderId
    return { result: { provider: defaultProvider as ProviderId, modelId: defaultModel }, wasFixed: false }
  }
  // D4/D5：catalog provider 的有效模型集不止 models.json override（builtin ⊕ overlay
  // 恒在，B-2 语义）——override 未命中时以合并视图继续裁定；非 catalog provider
  // （合并视图 undefined）维持旧语义（override 即全集）。
  const mergedCatalog = getMergedCatalogModels(defaultProvider)
  if (mergedCatalog) {
    // D5 态 3（never-seen，overlay 从未见过该 provider）：pass-through——不判定有效性、
    // 不触发 auto-fix，原值直传 pi 由执行侧解析。态 3 的常态是「该 provider 从未经过
    // overlay 通道」而非「配置有误」，静默改写合法配置（失败模式 A）比让错误显式暴露更糟。
    if (mergedCatalog.overlayState.state === 'never-seen') {
      return { result: { provider: defaultProvider as ProviderId, modelId: defaultModel }, wasFixed: false }
    }
    // D5 态 1/态 2：合并视图裁定。态 2 时 overlay 已被过滤，合并视图 == 快照 → 快照裁定。
    // 附带修复：用户在 UI 选的非 override 模型（builtin/overlay 模型）不再被误判失效改写。
    if (mergedCatalog.models.some(m => m.id === defaultModel)) {
      return { result: { provider: defaultProvider as ProviderId, modelId: defaultModel }, wasFixed: false }
    }
  }
  console.warn(`[provider-store] defaultModel "${defaultModel}" not found in provider "${defaultProvider}", falling back to "${providerConfig.models[0].id}"`)
  return { result: { provider: defaultProvider as ProviderId, modelId: providerConfig.models[0].id }, wasFixed: true }
}

/**
 * findValidDefaultModel 副路径：实例 id（provider-instances 设计）无 models.json 条目
 * 时的裁定（同 adjudicateCatalogOnlyDefault 形态——不另起第二 auto-fix 链）。null =
 * 未裁定（实例不在册 / 无凭据 / 被停用 / override 含畸形条目 / 有效模型集为空），走 fallback。
 *
 * 有效模型集与设置页实例行、zcode 镜像、pi 侧实例桥同一判定链（resolveInstanceModels）：
 * 显式 models override 是模型选择——条目按 id 在 base 定义集里解析，解析不到的条目丢弃
 * （条目是模型选择，端点与协议只能从定义折叠；taiji 两侧同一策略），全部丢弃视同缺省
 * 继承；缺省 = 该实例在 pi 执行侧的可执行集（G8 跟随源单点 resolveInstanceExecutableModels，
 * 按注册形态分型）：**同 id 实例**（id === instanceOf，首实例常态）在 pi 里省略 models =
 * 真继承 base 组合定义（内置目录 ⊕ pi.dev 目录 ⊕ models.json），故取快照 ⊕ **pi
 * models-store overlay**（口径 = pi 侧真能跑什么，不取 taiji 自刷缓存：自刷缓存 pi 不读、
 * 可领先，按它放行会让 set_model 报 Model not found）——在此判快照而拒 overlay 会把 pi
 * 侧真能跑的默认模型判失效并改写 settings.json（2026-12-13 回归）；**后缀实例**在 pi 里
 * 没有 base 定义可继承，桥只注册内置快照，故取纯快照——在此判有效会让用户设成默认的
 * overlay / models.json 模型切模型即 `Model not found`（本分支删除目录投喂要修的就是这一类）。
 * 为什么不能各判各的：任意 override id 都当有效默认时，默认模型指向 pi 侧并未注册的模型
 * （显示 ≠ 生效）。凭据判定 = 实例「可用凭据」
 * 直判（空串与 command 形态不算凭据；实例凭据唯一落点，构造性不依赖 resolver 注入）；
 * enabled 合成实例 enabled 字段（R1）。
 *
 * 无从判定（pi store 缺失 / 损坏 / 无该 base 条目）时 pass-through：不改写 settings，原值
 * 直传 pi 由执行侧报错——与 base 路径的 never-seen 门同语义（data-source-registry #70）。
 */
function adjudicateInstanceDefault(
  instance: ProviderInstance,
  defaultModel: string,
  isEnabled: boolean,
): { result: { provider: ProviderId; modelId: string }; wasFixed: boolean } | null {
  if (instance.enabled === false || !isEnabled || !hasUsableInstanceApiKey(instance.apiKey)) return null
  // 两个集合角色的区分见 provider-catalog resolveInstanceModels：override 折叠吃 base 定义集
  // （条目是模型选择，查不到 id 即丢弃）；缺省继承吃 pi 执行侧可执行集（同 id = 快照 ⊕
  // pi models-store overlay，后缀 / 附加段 = 内置定义集）。继承集不可知时借定义集占位，
  // 只用于拿到 resolveInstanceModels 的 state——inherit 分支在消费该集合前已按状态分流。
  const baseModels = getBaseDefinitionModels(instance.instanceOf)
  const executable = resolveInstanceExecutableModels(instance)
  const resolved = resolveInstanceModels(instance, baseModels, executable.state === 'resolved' ? executable.models : baseModels)
  if (resolved.state === 'malformed') return null
  // 显式选择集是自足判定材料（pi 侧注册的就是这份清单），不依赖 pi store
  const models = resolved.state === 'selection' ? resolved.models : executable.state === 'resolved' ? executable.models : null
  // 无从判定（pi store 缺失 / 损坏 / 无该 base 条目）：pass-through 不改写 settings——pi 没刷新过目录 ≠ 用户选的模型不存在
  if (models === null) return { result: { provider: instance.id as ProviderId, modelId: defaultModel }, wasFixed: false }
  const effectiveModels = [...new Set([...models.map(m => m.id), ...(instance.discoveredModels ?? []).map(d => d.id)])]
  if (effectiveModels.length === 0) return null
  const found = effectiveModels.includes(defaultModel)
  if (found) {
    // instance.id 来自 provider-instances.json 磁盘读（反序列化边界，design D5）→ as ProviderId
    return { result: { provider: instance.id as ProviderId, modelId: defaultModel }, wasFixed: false }
  }
  // defaultModel 不在有效集（真无效），用有效集第一个
  console.warn(`[provider-store] defaultModel "${defaultModel}" not found in instance "${instance.id}" (base: ${instance.instanceOf}), falling back to "${effectiveModels[0]}"`)
  return { result: { provider: instance.id as ProviderId, modelId: effectiveModels[0] }, wasFixed: true }
}

/**
 * findValidDefaultModel 副路径：auth.json-only catalog provider（OAuth 形态）无
 * models.json 条目时的裁定。null = 未裁定（无合并视图或无凭据或被禁用），走 fallback。
 * D5：有效集从纯快照升级为合并视图，并按 overlay 三态区分行为——
 * 态 1（fresh）合并视图判定，overlay-only 模型合法不 auto-fix；
 * 态 2（expired，含 404/501 落盘的 lastModified:0）合并视图已退化为快照 → 快照裁定，
 * 允许 auto-fix（远程明确声明过时/不存在是明确信号，快照是更权威基线）；
 * 态 3（never-seen）pass-through 不改写（见下方分支注释）。
 */
function adjudicateCatalogOnlyDefault(
  defaultProvider: string,
  defaultModel: string,
  isEnabled: boolean,
): { result: { provider: ProviderId; modelId: string } | null; wasFixed: boolean } | null {
  const mergedCatalog = getMergedCatalogModels(defaultProvider)
  if (!mergedCatalog || mergedCatalog.models.length === 0) return null
  // 链 3（D3 收尾）：凭据判定经唯一通道 sync 布尔版（auth.json → models.json 双源），
  // 未注入视为无凭据（安全降级，RT-3#5 warn 显形）。
  const hasCredential = credentialResolverOrWarn('adjudicateCatalogOnlyDefault')?.hasProviderCredential(defaultProvider) ?? false
  if (!hasCredential || !isEnabled) return null
  // D5 态 3（never-seen）：pass-through——不判定有效性、不触发 auto-fix、不改写
  // settings.json，`--model` 直传 pi 由执行侧解析（模型确实不存在时 pi 报
  // model-not-found，错误 surfaced 给用户而非 taiji 静默改写；垃圾模型名的 auto-fix
  // 「救回」被有意放弃，见设计 D5 态 3 trade-off）。
  if (mergedCatalog.overlayState.state === 'never-seen') {
    return { result: { provider: defaultProvider as ProviderId, modelId: defaultModel }, wasFixed: false }
  }
  // D5 态 1/态 2：合并视图判定（态 2 == 快照裁定）
  const foundInCatalog = mergedCatalog.models.find(m => m.id === defaultModel)
  if (foundInCatalog) {
    return { result: { provider: defaultProvider as ProviderId, modelId: defaultModel }, wasFixed: false }
  }
  // defaultModel 不在有效集（真无效），用有效集第一个（快照打底，[0] 恒为快照首模型）
  return { result: { provider: defaultProvider as ProviderId, modelId: mergedCatalog.models[0].id }, wasFixed: true }
}

/**
 * catalog 兜底：models.json 无可用 provider 时，查 builtin-providers 副本找
 * 「凭据可解析」的 catalog provider 作默认候选（决策 4：校验 auth.json credential /
 * models.json apiKey 任一）。遍历而非取排序第一个——amazon-bedrock 等 ambient 认证
 * provider 无凭据时不可用，不能作为默认。
 * wasFixed=false：兜底是临时展示，不是配置修复——写回 settings.json 会污染用户配置
 * （曾踩坑：兜底结果经 updateSettingsFields 覆盖用户默认 provider，见 2026-08-09 回归）。
 */
function pickCredentialBackedCatalogProvider(): {
  result: { provider: ProviderId; modelId: string } | null
  wasFixed: boolean
} { // eslint-disable-line indent -- standard TS function signature with multi-line return type
  const builtinProviders = (builtinData.providers ?? []) as Array<{
    id: string
    models?: Array<{ id: string }>
  }>
  // 链 3（D3 收尾）：遍历 39 个 builtin 候选用**批量形态**——auth.json / models.json 各单次
  // 读盘（B3 先例：消除 N+1）。未注入视为无凭据（安全降级，RT-3#5 warn 显形）。
  const credentialBackedIds = credentialResolverOrWarn('pickCredentialBackedCatalogProvider')?.listCredentialBackedProviderIds() ?? new Set<string>()
  // 实例启停只写实例记录的 enabled 字段，凭据仍留在文件里（resolver 的实例源照常把它算作
  // 有凭据）：同 id 首实例被停用后不注册进 pi，不能被这里重选为默认。
  const instances = providerInstancesReader?.listSync() ?? []
  const disabledInstanceIds = new Set(instances.filter(i => i.enabled === false).map(i => i.id))
  for (const bp of builtinProviders) {
    if (disabledInstanceIds.has(bp.id)) continue
    const hasCredential = credentialBackedIds.has(bp.id)
    // ES3：被 enabledModels 禁用的 catalog provider 不作 default 候选（避免返回用户已禁用的 provider）。
    // deriveEnabled 复用 listProviders 的启用判定（DM3），保持「可用 provider」语义一致。
    if (hasCredential && deriveEnabled(bp.id, getEnabledModels()) && bp.models && bp.models.length > 0) {
      return {
        // bp.id 来自 builtin-providers.json 磁盘读（反序列化边界，design D5）→ as ProviderId
        result: { provider: bp.id as ProviderId, modelId: bp.models[0].id },
        wasFixed: false,
      }
    }
  }
  // 后缀实例的 id 不在内置快照里，上面的循环看不到它们：启用且凭据可解析的实例同样是兜底
  // 候选（否则默认模型悬空指向已停用实例时，带凭据的兄弟实例永远不被选中）。有效性交给
  // adjudicateInstanceDefault 同一裁定（停用 / 无凭据 / 模型集为空返回 null）；传入 base 首
  // 模型只为取得该实例有效模型集里的一个模型，命中与否返回的都是有效结果。
  // base 首模型查不到或为空串（instanceOf 不在编译期快照：手改 / 旧版实例文件 / pi 升级删
  // provider）= 该实例没有可裁定材料，跳过：pass-through 会把空串当 modelId 返回，消费端
  // 拼出 `<instanceId>/`（兜底候选必须有可用模型，与旧语义一致）。
  const enabledModels = getEnabledModels()
  for (const instance of instances) {
    const firstBaseModel = builtinProviders.find(p => p.id === instance.instanceOf)?.models?.[0]?.id
    if (!firstBaseModel) continue
    const outcome = adjudicateInstanceDefault(instance, firstBaseModel, deriveEnabled(instance.id, enabledModels))
    if (outcome) return { result: outcome.result, wasFixed: false }
  }
  return { result: null, wasFixed: false }
}

/**
 * 纯校验：检查 defaultProvider/defaultModel 在 models.json 中是否有效。
 * 无副作用，不修改任何文件。
 */
export function findValidDefaultModel(): {
  result: { provider: ProviderId; modelId: string } | null
  wasFixed: boolean
} { // eslint-disable-line indent -- standard TS function signature with multi-line return type
  const settings = readSettings()
  const models = readModels()
  const { defaultProvider, defaultModel } = settings

  if (defaultProvider && defaultModel) {
    // U3/D4 ④ 聚合分支（主路径之前）：default 承载路由条目（聚合保留 id）时不在
    // models.json/catalog 判定源内（物理源判定会把路由默认误判失效并 auto-fix 改写）——
    // 经注入判定 pass-through（可用）或 fall-through（不可用 → fallback 重选首个可用
    // 物理模型，D9 ③：路由删除/停用或路由扩展禁用时默认不悬空指向路由条目）。
    // 两触发点同规则：初始广播（config.defaults 经 getDefaultModel）与 spawn --model。
    if (defaultProvider === AGGREGATION_PROVIDER_ID) {
      const routeAvailable = aggregationRouteAvailability
        ? aggregationRouteAvailability(defaultModel)
        : true // 未注入（早期装配/测试）→ pass-through，不误改写用户默认配置
      if (routeAvailable) {
        return { result: { provider: defaultProvider as ProviderId, modelId: defaultModel }, wasFixed: false }
      }
      console.warn(`[provider-store] aggregation default route "${defaultModel}" unavailable (deleted/disabled or route extension disabled), falling back to first available physical model`)
    } else {
      // provider-instances 设计：default 承载实例 id 时按实例模型集裁定（api.md 定稿：
      // 主函数取 models.providers 判定处叠加实例模型集查询，同 catalogOnly 副路径形态，
      // 不另起第二 auto-fix 链）——否则用户选实例模型为默认会被静默改写进 settings.json
      //（T5 防回归面）。实例在册但不可用（无凭据/被停用）→ 静默 fall through 到 fallback
      //（同被禁用 provider 形态，不 warn 误导）。
      const instanceEntry = providerInstancesReader?.listSync().find(i => i.id === defaultProvider)
      if (instanceEntry) {
        const instanceOutcome = adjudicateInstanceDefault(instanceEntry, defaultModel, deriveEnabled(defaultProvider, getEnabledModels()))
        if (instanceOutcome) return instanceOutcome
      } else {
        // A8：被 enabledModels 禁用的 default provider 不走主路径，fall through 到 fallback 重选
        // （主路径原只校验 provider/model 有效，未过滤 enabledModels，被禁用的 default 会直接返回）。
        const isEnabled = deriveEnabled(defaultProvider, getEnabledModels())
        const providerConfig = models.providers[defaultProvider]
        const overrideOutcome = adjudicateOverrideDefault(defaultProvider, defaultModel, providerConfig, isEnabled)
        if (overrideOutcome) return overrideOutcome
        if (!providerConfig?.models?.length) {
          // D3 修复：auth.json-only catalog provider（OAuth 形态）无 models.json 条目时，
          // 校验 defaultModel ∈ 该 provider 的有效模型集，通过则不 fallback 不写回。
          const catalogOnlyOutcome = adjudicateCatalogOnlyDefault(defaultProvider, defaultModel, isEnabled)
          if (catalogOnlyOutcome) return catalogOnlyOutcome
          console.warn(`[provider-store] defaultProvider "${defaultProvider}" not found in models.json`)
        }
        // isEnabled===false：default provider 被禁用，静默 fall through 到 fallback（不 warn 误导）
      }
    }
  }

  const fallback = pickFirstModelProvider(models.providers)
  if (fallback) {
    return { result: { provider: fallback.provider, modelId: fallback.modelId }, wasFixed: true }
  }

  return pickCredentialBackedCatalogProvider()
}

/**
 * 获取默认模型，带有效性校验和自动修复。
 */
export function getDefaultModel(): { provider: ProviderId; modelId: string } | null {
  const { result, wasFixed } = findValidDefaultModel()
  if (wasFixed && result) {
    updateSettingsFields('model', s => {
      s.defaultProvider = result.provider
      s.defaultModel = result.modelId
    })
    // warn 非 log：auto-fix 是对用户配置的改写，必须显著可见（G2/D5——态 2 唯一例外
    // 伴随 console.warn；验收 A9 以「日志有 auto-fix 记录」为通过标准之一）
    console.warn(`[provider-store] auto-fixed defaultModel: ${result.provider}/${result.modelId}`)
  }
  return result
}

export function setDefaultModel(provider: ProviderId, modelId: string): void {
  updateSettingsFields('model', s => {
    s.defaultProvider = provider
    s.defaultModel = modelId
  })
}

export function getDefaultThinkingLevel(): string {
  return readSettings().defaultThinkingLevel ?? 'high'
}

export function setDefaultThinkingLevel(level: string): void {
  updateSettingsFields('model', s => { s.defaultThinkingLevel = level })
}

// ── models.json 无效 provider 清理（重装后 "Model not found" 自愈）──────
//
// 背景见下 sanitizeInvalidProviders JSDoc（bundled pi 0.80.3 严格校验空壳 provider 致整个 models.json 加载失败）。
//
// MF-5（R3 review）：catalog 已知内置 provider 的空壳不删除——QuickSetup 保存 baseUrl
// 为空串模板（amazon-bedrock/azure-openai-responses/cloudflare-*/google-vertex/opencode* 等
// 7 个）时条目五字段全缺，旧实现重启即删除（用户刚保存的 apiKey/authMethod 静默丢失）。
// 这类空壳从 catalog 合并 models 修复（模型级 baseUrl 由 catalog 提供），保留用户数据且
// 仍满足 bundled pi 严格校验；非 catalog 的空壳（外部脚本 fixture）维持删除语义。
// [W1b 语义变更] 无效判定已对齐 pi 0.84.1 八字段（isInvalidProvider，锚点见
// pi-provider-repair.ts）：QuickSetup 条目通常含 apiKey → 直接合法，不再进修复路径；
// 修复路径仅剩八字段全缺（连 apiKey 都无）的 catalog 空壳。曾被旧五字段判定误删的
// 配置不追溯恢复（known-issue，见 pi-provider-repair.ts）。
// MF-6（R4 review）：修复前提是 catalog models 每个模型都有可用 baseUrl（见下）。
// azure-openai-responses 的 38 个 catalog models 全为空串 baseUrl，合并即毒化 pi 组合，
// 排除出修复名单（维持删除语义）——目录中不存在任何可用 baseUrl 数据。

/**
 * 快照 catalog 索引（provider id → 快照 models），仅剩 sanitizeInvalidProviders 空壳
 * 修复在用（MF-5）。
 *
 * 为什么修复路径不用合并视图（D4；[D7 前提更新]）：修复是**写盘动作**，其输入必须是
 * 与运行期缓存状态无关的确定性数据源——MF-6 检查要求 catalog models 每个模型都有真实
 * baseUrl（every(m => !!m.baseUrl)），编译期快照（构建期权威）满足该要求；合并视图不满足：
 * overlay never-seen/expired 时它退化为快照、fresh 时混入远程模型，修复名单随运行期缓存
 * 漂移（同一份 models.json 在不同启动时刻可能得到「修复」与「删除」两种处置），用户数据
 * 丢失风险正来自这种不确定性。故修复数据源固定为编译期快照。
 *
 * [HISTORICAL] 本注释原论证前提是「overlay 条目归一化时 baseUrl 缺省填 ''，混入合并视图会
 * 让 every(!!baseUrl) 误判」——该前提随设计 D7（overlayToCatalogModel 不再产空串）失效。
 * 判据换成「数据源的确定性 + 构建期权威」，不依赖 overlay 会不会填空串这一会漂移的细节。
 *
 * 默认模型有效性判定（upsertProvider / findValidDefaultModel）已改走
 * getMergedCatalogModels 合并视图单点（D4/D5），不再消费本索引。
 */
const snapshotCatalogModelsById = new Map<string, PiModelDefinition[]>(
  (builtinData.providers ?? []).map(p => [p.id, p.models] as [string, PiModelDefinition[]]),
)

/**
 * 清洗段的 providers.json 标记读取注入点（设计 D2 分层约束，审查 R3-3）。
 *
 * providers.json 的唯一读写者是 services 层 TaijiProviderStore（C-comm-03）——本层（infra/pi）
 * 不得 value import 其实现，标记读取经调用方注入的同步原语（与 TaijiProviderStore.getExtrasSync
 * 同形）。判定语义 = **仅存在性**（键在不在），禁按值比对（标记值 stale 不影响判定）。
 */
export interface SanitizeProviderMarkerReader {
  getExtrasSync: (providerId: string) => { gatewayBaseUrl?: string } | undefined
}

/** sanitizeInvalidProviders 结果（removed/repaired 为既有语义，新增待清标记清单）。 */
export interface SanitizeInvalidProvidersOutcome {
  /** 被剔除（非 catalog 空壳 / catalog 无可修复模型）的 provider id。 */
  removed: string[]
  /** 被修复（合并快照 catalog models）的 catalog 空壳 provider id。 */
  repaired: string[]
  /**
   * 待清 extras 网关标记清单（设计 D2② 写读错位）：extras 有 gatewayBaseUrl 标记、但
   * models.json 条目无 baseUrl 键（写序契约「先写标记、后写 models.json」的崩溃中间态）。
   * 清标记是 **async 锁内写**，不在同步清洗段执行——由调用方（组合根启动流程）编排
   * `extrasStore.modify`。
   */
  staleGatewayMarkers: string[]
}

/**
 * pi schema 的 `minLength: 1` 字段集（node_modules 实装 model-config.js:137-140 模型级 /
 * :170-173 provider 级）——这些字段写入空串会让 pi TypeBox 校验拒绝**整个** models.json（P-poison 实测）。
 * 模型级 `id` 是必需字段（不在「删键」组，见 stripEmptyStringSchemaKeys）。
 */
const EMPTY_STRING_PROVIDER_KEYS = ['name', 'baseUrl', 'apiKey', 'api'] as const
const EMPTY_STRING_MODEL_KEYS = ['name', 'api', 'baseUrl'] as const

/**
 * D2① 空串键剥除（幂等）：pi minLength:1 全集字段值为空串（trim 后同视——拦纯空白串）
 * 即删该键。模型级 `id` 例外：空 id 的模型无有效标识，整条丢弃（只删键会留下无 id 条目，
 * 同样过不了 pi 校验；与 M1b 写侧防线 translateModelSchemaFields 同口径）。
 *
 * 就地改写 cfg，返回被剥除的键路径（诊断日志用，形如 `baseUrl` / `models[0].api`；
 * 空数组 = 无剥除 = 不触发写盘）。
 */
function stripEmptyStringSchemaKeys(cfg: PiProviderConfig): string[] {
  const raw = cfg as Record<string, unknown>
  const stripped: string[] = []
  for (const key of EMPTY_STRING_PROVIDER_KEYS) {
    const value = raw[key]
    if (typeof value === 'string' && value.trim() === '') {
      delete raw[key]
      stripped.push(key)
    }
  }
  if (Array.isArray(raw.models)) {
    const kept: unknown[] = []
    raw.models.forEach((model, index) => {
      if (!model || typeof model !== 'object' || Array.isArray(model)) {
        kept.push(model) // 非对象模型不归本清洗段管（pi schema 层拒绝）
        return
      }
      const m = model as Record<string, unknown>
      // U6③（id 类毒化收尾·存量自愈）：id 规则与写侧 translateModelSchemaFields 共用同一
      // 谓词——旧实现只在「id 是 string 且 trim 空」时丢弃，**id 缺失（undefined/null/
      // non-string）会原样保留** → 盘上存量条目对 pi 永久 `Invalid schema`（整文件拒载、
      // 全部 provider 一起失效）且无任何自愈路径。改为同口径「可强转则强转、不可用才丢」。
      const idCheck = normalizeModelIdOrReject(m)
      if (!idCheck.ok) {
        stripped.push(`models[${index}].${idCheck.reason === 'empty-string id' ? 'id' : 'id (missing/non-string)'}`)
        return // 非法 id 模型整条丢弃（与写侧同口径）
      }
      if (idCheck.coerced) {
        // 强转（number → string）也是写侧同口径的一部分：必须记变更，否则 hasSanitizeChanges
        // 判无变化 → 不落盘（盘上留 non-string id，pi 仍会整文件拒载）。
        stripped.push(`models[${index}].id (coerced)`)
      }
      for (const key of EMPTY_STRING_MODEL_KEYS) {
        const value = m[key]
        if (typeof value === 'string' && value.trim() === '') {
          delete m[key]
          stripped.push(`models[${index}].${key}`)
        }
      }
      kept.push(m)
    })
    raw.models = kept
  }
  const overrides = raw.modelOverrides
  if (overrides && typeof overrides === 'object' && !Array.isArray(overrides)) {
    for (const [modelId, override] of Object.entries(overrides as Record<string, unknown>)) {
      if (!override || typeof override !== 'object' || Array.isArray(override)) continue
      const o = override as Record<string, unknown>
      if (typeof o.name === 'string' && o.name.trim() === '') {
        delete o.name
        stripped.push(`modelOverrides.${modelId}.name`)
      }
    }
  }
  return stripped
}

/**
 * D2② catalog 条目的 provider 级键处置（设计 D2，判定锚 = extras 的 gatewayBaseUrl 标记，
 * **仅存在性判定**）：
 * - `api` 键一律剥除——taiji 对 catalog 的 provider 级 api 无合法写入通道（编辑体撤输入框 /
 *   QuickSetup 死键清理 / importer 走写入策略后不写），保留只会成为「pi 消费（override 模型
 *   协议缺省）但 taiji 不展示」的不可见生效配置；
 * - `baseUrl` 键：有标记 = 用户网关 → 保留；无标记 = 冻结 artifact / 模板默认值 → 剥除。
 *
 * 就地改写 cfg，返回被剥除的 provider 级键（诊断日志用）。
 */
function stripCatalogProviderLevelKeys(cfg: PiProviderConfig, hasGatewayMarker: boolean): string[] {
  const raw = cfg as Record<string, unknown>
  const stripped: string[] = []
  if (raw.api !== undefined) {
    delete raw.api
    stripped.push('api')
  }
  if (raw.baseUrl !== undefined && !hasGatewayMarker) {
    delete raw.baseUrl
    stripped.push('baseUrl')
  }
  return stripped
}

// ── 启动清洗 · 条目级处理段（从 sanitizeInvalidProviders 提取；执行顺序契约见主函数）──

/**
 * 单条目清洗结果累积器（sanitizeInvalidProviders 拆分后的状态载体）：前三个数组即返回值字段，
 * strippedAny = 本条目有键剥除（触发写盘）。
 */
interface SanitizeAccumulator {
  removed: string[]
  repaired: string[]
  staleGatewayMarkers: string[]
  strippedAny: boolean
}

/**
 * cfg 是可写对象判定（非 null / 非数组）——原内联句 `cfg && typeof cfg === 'object' &&
 * !Array.isArray(cfg)` 的命名谓词，判定不变（JSON.parse 结果的实际形状不可信，故保留运行时检查）。
 */
function isPlainProviderRecord(cfg: unknown): cfg is PiProviderConfig {
  return !!cfg && typeof cfg === 'object' && !Array.isArray(cfg)
}

/**
 * D2① 空串键剥除（顺序契约第一步）：pi minLength:1 字段集空串键删键 + 模型级空 id 整条丢弃
 * （见 stripEmptyStringSchemaKeys），命中才记日志并置写盘标记。
 */
function stripEmptyStringKeysForEntry(id: string, cfg: PiProviderConfig, acc: SanitizeAccumulator): void {
  const strippedKeys = stripEmptyStringSchemaKeys(cfg)
  if (strippedKeys.length === 0) return
  acc.strippedAny = true
  console.log(`[provider-repair] stripped empty-string schema keys on "${id}": ${strippedKeys.join(', ')}`)
}

/**
 * D2② catalog 条目的 provider 级键处置（顺序契约第二步，均先于既有空壳判定）：判定锚 = extras
 * 的 gatewayBaseUrl 标记（仅存在性判定，禁按值比对）；api 一律剥除 / baseUrl 按标记保留。
 *
 * 写读错位（写序契约崩溃中间态：标记在、models.json 无 baseUrl 键）→ 待清清单；清标记的 async
 * 锁内写归调用方（本段同步，不在此写 extras）。
 */
function stripCatalogEntryKeys(
  id: string,
  cfg: PiProviderConfig,
  deps: SanitizeProviderMarkerReader | undefined,
  acc: SanitizeAccumulator,
): void {
  if (!isCatalogProvider(id)) return
  const hasGatewayMarker = deps?.getExtrasSync(id)?.gatewayBaseUrl !== undefined
  const strippedProviderKeys = stripCatalogProviderLevelKeys(cfg, hasGatewayMarker)
  if (strippedProviderKeys.length > 0) {
    acc.strippedAny = true
    console.log(`[provider-repair] stripped unmarked provider-level keys on "${id}": ${strippedProviderKeys.join(', ')}`)
  }
  if (hasGatewayMarker && (cfg as Record<string, unknown>).baseUrl === undefined) {
    acc.staleGatewayMarkers.push(id)
  }
}

/**
 * 既有空壳判定 + 修复/删除（顺序契约第三步，MF-5 语义不变）：catalog 已知内置 provider 的空壳
 * → 合并 catalog models 修复（保留 name/authMethod 等既有字段；[W1b 语义变更] 含 apiKey 的
 * 条目直接合法，不进此分支）。
 *
 * MF-6（R4 review）：catalog models 含空 baseUrl 的 provider 不可修复——pi modelFromJson
 * 对每个自定义模型强制非空 baseUrl（空串非 nullish，`??` 不跳过 → 直接 throw），任一空
 * baseUrl 模型即毒化整个 provider 组合（composeModelProvider 抛错 → pi 回退 builtin base，
 * 用户 apiKey 静默失效且条目 isInvalidProvider===false 无自愈路径）。这类 provider
 * （azure-openai-responses 38/38 模型空 baseUrl）维持删除语义；过滤空 baseUrl 模型会退回
 * models:[] 八字段全缺态再次被删（transient 非法态），合成 baseUrl 不可接受（catalog 无数据）。
 */
function repairOrRemoveInvalidEntry(
  id: string,
  cfg: PiProviderConfig,
  draft: PiModelsConfig,
  acc: SanitizeAccumulator,
): void {
  if (!isInvalidProvider(cfg)) return
  const catalogModels = snapshotCatalogModelsById.get(id)
  if (catalogModels && catalogModels.length > 0 && catalogModels.every(m => !!m.baseUrl)) {
    draft.providers[id] = { ...cfg, models: catalogModels }
    acc.repaired.push(id)
    return
  }
  delete draft.providers[id]
  acc.removed.push(id)
}

/** 写盘检查：有删除/修复/剥除才触发出盘；无变化 = 不写（幂等）。 */
function hasSanitizeChanges(acc: SanitizeAccumulator): boolean {
  return acc.removed.length > 0 || acc.repaired.length > 0 || acc.strippedAny
}

/** 清洗结果日志：removed/repaired 各自非空才打（文案与顺序不变，均在 writeModels 之后）。 */
function logSanitizeOutcome(acc: SanitizeAccumulator): void {
  if (acc.removed.length > 0) {
    console.log('[provider-store] sanitized invalid providers:', acc.removed)
  }
  if (acc.repaired.length > 0) {
    console.log('[provider-store] repaired catalog-known invalid providers (merged builtin models):', acc.repaired)
  }
}

/**
 * 启动时清理 models.json 里的无效 provider（八字段全缺的空壳，判定 = isInvalidProvider，
 * 对齐 pi 0.84.1 applyModelsJson 抛错条件，锚点与 known-issue 见 pi-provider-repair.ts）。
 *
 * 注：本函数的 `isInvalidProvider` 判定与 services 层防线载体的 `hasSubstantiveProviderFields`
 * （provider-config-helper.ts，八字段任一在场即非空壳）是**双份本地复刻**——C-comm-03 分层约束
 * 下 services 不可 value import 本层，两侧必须保持同口径，任一改动须同步另一侧。
 *
 * 修复根因（历史）：空壳 provider（如仅 {name}，八字段全缺）导致 bundled pi 0.80.3
 * 严格校验时整个 models.json 加载失败。系统 pi 0.83 对此容错但 bundled 0.80.3 不容错，
 * 重装后切换 bundled pi 必现 "Model not found"。本函数让 taiji 自愈这种脏数据。
 *
 * [W1b 语义变更] 0.84.1 判定放宽为八字段（apiKey/oauth/authHeader 在场即合法）：
 * 只配 apiKey 的合法 provider 不再被删（旧五字段判定的误删是数据丢失级 bug，审计 A-02；
 * 被误删数据不追溯恢复——known-issue 见 pi-provider-repair.ts）。
 *
 * MF-5：catalog 已知内置 provider 的空壳不删除，合并 catalog models 修复（条目合法化，
 * name/authMethod 等既有字段保留，模型级 baseUrl 由 catalog 提供）。[W1b 语义变更]
 * QuickSetup 保存的条目含 apiKey 时直接合法、不进修复路径；修复路径仅剩无 apiKey 的
 * catalog 空壳。非 catalog 空壳维持删除语义（外部 fixture 不留存）。
 * MF-6：修复前提是 catalog models 每个模型均有非空 baseUrl（pi modelFromJson 对空 baseUrl
 * 直接 throw，毒化整个 provider 组合且无自愈路径）。catalog models 含空 baseUrl 的 provider
 * （azure-openai-responses）排除出修复名单，维持删除语义；catalog 未来补全 baseUrl 后自动恢复修复。
 *
 * [D2 新增] 清洗顺序契约（设计 catalog-provider-field-authority v3.3 §3.3 D2）：先 ① 空串键剥除、
 * 再 ② catalog 条目的 provider 级键处置（api 一律剥除 / baseUrl 按 extras 网关标记），最后做
 * **既有**空壳判定/修复（MF-5 语义不变）——剥完只剩 name 的条目由既有修复分支接管，不新增第三套
 * 空壳语义。② 的判定锚 = providers.json extras 的 gatewayBaseUrl 标记（仅存在性），标记读取经
 * deps 注入；「清多余标记」是 async 锁内写，本函数只产出 staleGatewayMarkers 清单由调用方编排。
 *
 * 启动时一次性调用（index.ts cleanLeakedPackages 之后）。幂等：无剥除/无效 provider 时不触发写。
 * 永不抛错：失败仅 warn 不阻塞启动（对齐 cleanLeakedPackages ES1 风格）。
 *
 * @param deps 注入的 providers.json 标记读取原语（见 SanitizeProviderMarkerReader）；缺省 = 无标记
 */
export function sanitizeInvalidProviders(
  deps?: SanitizeProviderMarkerReader,
): SanitizeInvalidProvidersOutcome {
  try {
    modelsStore.invalidate()
    const draft: PiModelsConfig = JSON.parse(JSON.stringify(readModels()))
    const acc: SanitizeAccumulator = { removed: [], repaired: [], staleGatewayMarkers: [], strippedAny: false }
    for (const [id, cfg] of Object.entries(draft.providers)) {
      // ① 空串键剥除 + ② catalog provider 级键处置（顺序契约：均先于下方既有空壳判定）
      if (isPlainProviderRecord(cfg)) {
        stripEmptyStringKeysForEntry(id, cfg, acc)
        stripCatalogEntryKeys(id, cfg, deps, acc)
      }
      repairOrRemoveInvalidEntry(id, cfg, draft, acc)
    }
    if (hasSanitizeChanges(acc)) {
      writeModels(draft)
      logSanitizeOutcome(acc)
    }
    return { removed: acc.removed, repaired: acc.repaired, staleGatewayMarkers: acc.staleGatewayMarkers }
  } catch (e) {
    // best-effort 降级：models.json 异常不阻塞启动（pi 自身加载时也会容错或报错）
    console.warn('[provider-store] sanitizeInvalidProviders failed:', e)
    return { removed: [], repaired: [], staleGatewayMarkers: [] }
  }
}

// ── 缓存控制 ─────────────────────────────────────────────────

export function refreshModels(): void {
  modelsStore.invalidate()
}

export function refreshSettings(): void {
  // settings.json 缓存归属 pi-settings-store（D17），这里委托失效。
  invalidateSettingsCache()
}

export function refreshAll(): void {
  refreshModels()
  refreshSettings()
}

// ── Barrel re-export（Phase 1 拆分：保 import 路径不变）──────────────────
// 以下函数已拆到 pi-maintenance / pi-enabled-models / pi-skill-paths / pi-provider-repair，
// re-export 保 import 路径不变（现有测试零改动即全绿 = 行为零变化证据）。
export { isLeakedPackage, cleanLeakedPackages } from './pi-maintenance.js'
export {
  getEnabledModels,
  setEnabledModels,
  clearEnabledModels,
  ensureProviderInWhitelist,
  cleanEnabledModelsResidue,
} from './pi-enabled-models.js'
export {
  getSkillPaths,
  getSkillPathScopes,
  setSkillPaths,
  addSkillPath,
  removeSkillPath,
  migrateSettingsSkillsToDiscovery,
} from './pi-skill-paths.js'
export { isInvalidProvider }
