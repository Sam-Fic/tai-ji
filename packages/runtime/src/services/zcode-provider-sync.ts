/**
 * zcode 引擎 provider 启动同步模块（engine-provider-unification §3.3 D2/D4/D7）。
 *
 * runtime 启动段把 pi 侧 provider 配置映射为一份 zcode 校验源可读的副本（瘦形态，
 * 2026-10-12 D3 换轨后：纯 pi 侧产物载体，不透传真实文件内容——providerRules 仅含
 * pi 映射条目、providerOrder 仅含 pi 追加序；真实条目的合并在读取时由 wrapper fs
 * 拦截 merge 完成，本模块只负责生成侧）。
 *
 * [engine-ref-translation]（2026-10-14 用户裁决；2026-10-16 ADR-0142 修订映射目标）：
 * pi 的 zai-coding-cn（智谱 GLM coding plan 通道）不再映射条目进 zcode——它与 zcode
 * 的 account:bigmodel-individual-coding-plan 是同一通道的两个名字，等价由派发期翻译
 * 承载（zcode-subagent-cli preparer translatePiModelRefToZcode，经
 * EnginePort.translateModelRef 接线）；GLM plan 凭据完全归 zcode 账号体系，零 key
 * 注入。其余 provider 1:1 完全原样映射（id/模型清单直传）。ADR-0132 的 zai 关联
 * 条目（id=zai-coding-plan）及其 2026-10-13 key 来源修订已退役。
 *
 * 实例源（provider-instances 设计 G10 / zcode-mirror 枝）：镜像按 id 1:1 纳入 provider 实例
 * （同一内置 provider 多账号共存，定义与凭据存 `<dataDir>/provider-instances.json`，零 pi 文件
 * 写入）。实例不是 models.json 条目，映射输入由「实例源」段把实例条目合成一份 ProviderConfigView，
 * 喂给与 models.json 条目完全相同的判定链（D2 ①-⑥ 不新增分支；凭据仍走 resolver 单通道——
 * 实例源经 resolver 第三源供数）。
 *
 * 分层（映射纯函数零 IO，编排层收敛全部文件访问）：
 *   - mapPiProvidersToZcodeRules：纯函数（数据进数据出，可字段级断言）
 *   - collectZcodeOccupiedProviderIds：让位判定四源并集（读真实 zcode 文件）
 *   - syncZcodeProviders：编排（resolver 单通道取凭据 → 纯映射 → 幂等落盘）
 *   - deriveZcodeEngineModels：settings 模型清单派生（真实 ∪ 副本 id 级聚合真实优先
 *     ∪ 内建目录 account: 直通家族）
 *
 * 凭据读取红线（C-proc-14）：pi 侧凭据只经 ProviderCredentialResolver 单通道，
 * 禁止自建解析链（检查 scripts/check-provider-credential-reads.mjs）。
 * 凭据形态红线（MF-2）：只有静态 api-key（resolver `kind === 'api_key'`）可映射为副本条目；
 * auth.json 的 oauth 条目（短时 access token，pi 侧自动 refresh）一律 skip=oauth-credential
 * ——复制到 zcode 只会 401，且在副本里残留明文 token（退出登录后仍在）。
 * 跨包红线：runtime 不 import zcode-subagent-cli——zcode-builtin.json 定位逻辑与
 * preparer.ts locateZcodeBuiltinCatalog 同源复制（本文件 locateZcodeBuiltinCatalogSync，
 * 语义对齐 preparer.ts:246-294；漂移防线 = u2b 侧对账）。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ProviderInstance } from '@taiji/shared'
import type { ProviderConfigView, ModelsConfigView } from '../infra/pi/pi-provider-store.js'
import { atomicWrite } from '../utils/fs-utils.js'
import type { IConfigStore } from './ports/config.js'
import type {
  IProviderCredentialResolver,
  ResolvedProviderCredential,
} from './ports/provider-credential-resolver.js'
import { deriveEnabled, isTaijiExtraProvider, resolveInstanceModels, type MergedCatalogView } from './provider-catalog.js'
import builtinData from '../generated/builtin-providers.json'

// ── 类型（副本条目形态：对齐真实 ~/.zcode/v2/provider_config.json 个人条目，锚点 5）──

/** 副本 providerRules 条目（zcode 个人 provider 单条形态）。 */
export interface ZcodeProviderRule { // oe-exempt:20261012:framework:映射链形态/ports 契约,单实现常态(类型契约先行)
  readonly providerId: string
  readonly providerName: string
  readonly config: {
    readonly group: 'standard-personal'
    readonly access: { readonly type: 'api-key'; readonly apiKey: string }
    readonly api: { readonly type: string; readonly baseUrl: string }
    readonly personalModelIds: readonly string[]
    readonly modelOrder: readonly string[]
  }
}

/** 副本 providerModelRules 条目（per-model contextWindow 载体，D2 字段转换表）。 */
export interface ZcodeProviderModelRule { // oe-exempt:20261012:framework:映射链形态/ports 契约,单实现常态(类型契约先行)
  readonly providerId: string
  readonly modelId: string
  readonly config: { readonly properties: { readonly contextWindow: number } }
}

/** 同步副本文件形态（顶层字段与真实 provider_config.json 同构，仅承载 pi 侧产物）。 */
export interface SyncedProviderConfigFile { // oe-exempt:20261012:framework:映射链形态/ports 契约,单实现常态(类型契约先行)
  readonly schemaVersion: 1
  readonly config: {
    readonly providerOrder: readonly string[]
    readonly providerConfigRules: { readonly providerRules: readonly ZcodeProviderRule[] }
    readonly modelConfigRules: { readonly providerModelRules: readonly ZcodeProviderModelRule[] }
  }
}

/** 与 @taiji/shared protocol 的 SubagentEngineModelInfo 同构（shared 为显式 allowlist
 * 出口，该类型尚未登记——u7-rpc 消费时经桥接对齐，字段名 id/name 一致）。 */
export interface ZcodeEngineModelEntry { // oe-exempt:20261012:framework:映射链形态/ports 契约,单实现常态(类型契约先行)
  readonly id: string
  readonly name?: string
}

/** 单条跳过登记（判定分支码 + 可读细节；六条判定对齐 D2 编号）。 */
export interface ProviderSyncSkip { // oe-exempt:20261012:framework:映射链形态/ports 契约,单实现常态(类型契约先行)
  readonly providerId: string
  readonly rule:
    | 'no-credential' // ① 凭据不可得
    | 'unsupported-credential' // ① 凭据形态不支持（command / unresolved-env）
    | 'oauth-credential' // ① 凭据形态为 oauth（短时 access token，不可当静态 api-key 复制）
    | 'provider-disabled' // ② provider 级禁用（enabled:false 或白名单禁用）
    | 'no-base-url' // ③ baseUrl 三链全空
    | 'no-supported-api' // ④ 生效协议无 zcode 对应
    | 'per-model-mismatch' // ⑤ 模型级 api/baseUrl 覆盖与 provider 级生效值不一致
    | 'no-models' // 边界：过滤白名单/禁用后参与模型为空
    | 'yield-to-zcode' // ⑥ 同名让位（zcode 侧保留）
    | 'translation-channel' // [engine-ref-translation] pi GLM plan 通道走派发期翻译，不映射条目
  readonly detail: string
}

/** 同步结果（D7 失败语义的出参载体）。 */
export interface ZcodeProviderSyncOutcome { // oe-exempt:20261012:framework:同步编排结果形态契约,单实现常态(类型契约先行)
  /** written=落盘；skipped-empty=pi 映射条目空（旧副本已删）；aborted=失败中止（保留上次产物） */
  readonly status: 'written' | 'skipped-empty' | 'aborted'
  readonly copyPath: string
  readonly ruleCount: number
  readonly skips: readonly ProviderSyncSkip[]
}

// ── 协议映射表（D2：zcode api.type 值域未从官方 schema 核实，仅两协议参与，宁缺毋错）──

/** pi api → zcode api.type（其余 KnownApi 8 种与未知串一律跳过）。 */
const ZCODE_API_TYPE_MAP: Readonly<Record<string, string>> = {
  'openai-completions': 'openai-chat-completions',
  'anthropic-messages': 'anthropic-messages',
}

// ── 翻译通道常量（engine-ref-translation，2026-10-14 用户裁决）──

/**
 * pi GLM plan 通道（翻译通道，不进通用映射）：zai-coding-cn 与 zcode 的
 * account:bigmodel-individual-coding-plan 是同一通道的两个名字（ADR-0142 修订映射目标），
 * 等价由派发期翻译
 * 承载（zcode-subagent-cli preparer translatePiModelRefToZcode）；在 zcode 造同义
 * 条目、注入 pi 侧 key 均属退役形态（ADR-0132 zai 关联条目 + 2026-10-13 key 来源
 * 修订，均已删除）。pi 侧 `zai`（国际 API-key provider）按 1:1 通用映射直传。
 * 零写死原则：本集合是全链唯一的 provider id 写死点之外仅有的例外登记（与
 * preparer PI_TO_ZCODE_PROVIDER_MAP 对应），其余任何 provider 禁止出现在代码中。
 * 机器防线（ADR-0142「代码表 + manifest 声明 + 同步 skip 集合三处同源」第三腿）：
 * 本集合与 zcode 包 manifest modelTranslation 声明键集合的锁步由对账单测绑定
 * （__tests__ 按数据文件路径读包 manifest——runtime 禁 import 引擎包；代码表↔manifest
 * 腿已由 preparer.test.ts 锁步用例承载）。
 */
export const TRANSLATION_CHANNEL_PROVIDER_IDS = ['zai-coding-cn'] as const

// ── 依赖注入范围 ─────────────────────────────────────────────────

/** 同步涉及的真实 zcode 文件路径与副本落盘路径（生产缺省由组合根拼装：真实文件在
 *  ~/.zcode 树下，副本路径按 engineDataDir 派生——接线单元实装）。 */
export interface ZcodeProviderSyncPaths { // oe-exempt:20261012:framework:映射链形态/ports 契约,单实现常态(类型契约先行)
  readonly realProviderConfigPath: string
  readonly v2ConfigPath: string
  readonly cliConfigPath: string
  readonly syncedCopyPath: string
}

export interface ZcodeProviderSyncDeps { // oe-exempt:20261012:framework:映射链形态/ports 契约,单实现常态(类型契约先行)
  readonly configStore: Pick<IConfigStore, 'readModels' | 'getEnabledModels'>
  /** pi 凭据唯一通道（C-proc-14）：明文解析（async）+ provider 级 baseUrl 两级解析 +
   *  凭据两源（auth.json/models.json）id 并集枚举（同步候选集的第二源供数——catalog 型
   *  provider 的 key 在 auth.json、models 在 catalog 快照，models.json 无条目〔taiji 附加段
   *  除外：G-extra 改造后附加段实例落 models.json，本源同时供数〕；缺此源
   *  则这类 provider 永不进同步候选，透传翻译对它们失效〔2026-10-16 真机事故根因〕）。 */
  readonly credentialResolver: Pick<
    IProviderCredentialResolver,
    'resolveProviderCredential' | 'resolveProviderBaseUrl' | 'listCredentialBackedProviderIds'
  >
  readonly paths: ZcodeProviderSyncPaths
  /** models.json 损坏降级态判定（D7①：真抛错或损坏态 → 中止保留产物）。 */
  readonly isModelsCorrupted: () => boolean
  /** catalog 合并视图单点（getMergedCatalogModels 直传；纯函数注入便于测试）。 */
  readonly getMergedCatalogModels: (providerId: string) => MergedCatalogView | undefined
  /**
   * provider-instances.json 读通道（provider-instances 设计 G10：zcode 镜像纳入实例）。可选注入：
   * 未注入 = 实例不进同步候选集（向后兼容降级——测试装配不破；生产组合根恒注入）。最小能力
   * 接口结构类型（listProviders instancesReader / resolver instances 同口径），每次调用单次读盘。
   */
  readonly instances?: { listSync(): ProviderInstance[] }
  /**
   * 附加段（taijiExtra）base 的当前模型清单 → 映射模型源（模板快照 ⊕ 远程元数据；pi 侧 =
   * instances-bridge 显式清单同源，api/baseUrl 缺省已回落模板 provider 级值）。可选注入：
   * 未注入时附加段实例退化为合并视图（纯快照模板，远程追加模型缺席）；非附加段 id 返回
   * undefined。生产组合根经 wiring 恒注入缺省实现。
   */
  readonly getTaijiExtraModels?: (baseId: string) => readonly MappingModelSource[] | undefined
  /** 日志通道（缺省 console.warn；skip/让位/中止 warn 全走此处）。 */
  readonly warn?: (message: string) => void
}

// ── 纯函数层：映射（D2 六条判定）──────────────────────────────

export interface ProviderMappingInput { // oe-exempt:20261012:framework:映射链形态/ports 契约,单实现常态(类型契约先行)
  readonly providers: Record<string, ProviderConfigView>
  /** resolver 预解析结果（undefined = 无凭据；编排层单通道取得后传入，纯函数不做 IO）。 */
  readonly credentials: ReadonlyMap<string, ResolvedProviderCredential | undefined>
  /** provider 级生效 baseUrl（resolver.resolveProviderBaseUrl 两级语义直传）。 */
  readonly providerBaseUrlOf: (providerId: string) => string | undefined
  /** catalog 合并视图模型集（getMergedCatalogModels 直传形态）。 */
  readonly catalogModelsOf: (providerId: string) => readonly MappingModelSource[] | undefined
  readonly enabledModels: string[]
  /** 让位判定四源并集（collectZcodeOccupiedProviderIds 产物）。 */
  readonly occupiedProviderIds: ReadonlySet<string>
}

/** 参与模型的最小视图（models.json 模型与 catalog 模型统一到该形态进判定）。 */
export interface MappingModelSource { // oe-exempt:20261012:framework:映射链形态/ports 契约,单实现常态(类型契约先行)
  readonly id: string
  readonly api?: string
  readonly baseUrl?: string
  readonly contextWindow?: number
  readonly enabled?: boolean
}

export interface ProviderMappingResult { // oe-exempt:20261012:framework:映射链形态/ports 契约,单实现常态(类型契约先行)
  readonly rules: ZcodeProviderRule[]
  readonly modelRules: ZcodeProviderModelRule[]
  /** pi 追加序（models.json 声明序；让位条目不进）。 */
  readonly providerOrder: string[]
  readonly skips: ProviderSyncSkip[]
}

function isUsableUrl(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * 参与模型集（override ∪ catalog 去重追加，过滤白名单模型级 pattern 与 enabled:false）。
 * 序 = override 声明序在前、catalog 追加在后（pi-provider-store effectiveModelList 同款）。
 */
function participatingModels(
  providerId: string,
  cfg: ProviderConfigView,
  input: ProviderMappingInput,
): MappingModelSource[] {
  const overrides = (cfg.models ?? []).map(m => ({ ...m }))
  const catalog = input.catalogModelsOf(providerId) ?? []
  const merged = [
    ...overrides,
    ...catalog.filter(cm => !overrides.some(om => om.id === cm.id)),
  ]
  return merged.filter(m => {
    if (m.enabled === false) return false
    if (input.enabledModels.length === 0) return true
    return input.enabledModels.some(p => p === `${providerId}/*` || p === `${providerId}/${m.id}`)
  })
}

/** ③ 每模型生效 baseUrl 集合 = 模型级覆盖 ?? provider 级两级网关（pi provider-composer
 *  `definition.baseUrl ?? config.baseUrl ?? defaults.baseUrl` 三链同构）。 */
function effectiveBaseUrlsOf(
  models: readonly MappingModelSource[],
  providerBaseUrl: string | undefined,
): Set<string> {
  const effectiveBaseUrls = new Set<string>()
  for (const m of models) {
    if (isUsableUrl(m.baseUrl)) effectiveBaseUrls.add(m.baseUrl)
    else if (isUsableUrl(providerBaseUrl)) effectiveBaseUrls.add(providerBaseUrl)
  }
  return effectiveBaseUrls
}

/** ③⑤ baseUrl 判定：集合空 → ③（三链全空）；集合多值 → ⑤（模型级覆盖与 provider 级不一致）。 */
function effectiveBaseUrlOf(
  id: string,
  models: readonly MappingModelSource[],
  providerBaseUrl: string | undefined,
): { readonly skip: ProviderSyncSkip } | { readonly baseUrl: string } {
  const effectiveBaseUrls = effectiveBaseUrlsOf(models, providerBaseUrl)
  if (effectiveBaseUrls.size === 0) {
    return { skip: { providerId: id, rule: 'no-base-url', detail: 'baseUrl 三链全空（模型级/provider 级/catalog 级），跳过 zcode 同步——请在 taiji settings 补全 baseUrl 后重启' } }
  }
  if (effectiveBaseUrls.size > 1) {
    return { skip: { providerId: id, rule: 'per-model-mismatch', detail: `模型级 baseUrl 覆盖与 provider 级生效值不一致（${[...effectiveBaseUrls].join(' vs ')}），zcode providerRule 是 provider 级单值，整条跳过` } }
  }
  return { baseUrl: [...effectiveBaseUrls][0]! }
}

/** ④ 每模型生效协议集合 = m.api ?? cfg.api。 */
function effectiveApisOf(models: readonly MappingModelSource[], cfg: ProviderConfigView): Set<string> {
  const effectiveApis = new Set<string>()
  for (const m of models) {
    if (typeof m.api === 'string' && m.api !== '') effectiveApis.add(m.api)
    else if (typeof cfg.api === 'string' && cfg.api !== '') effectiveApis.add(cfg.api)
  }
  return effectiveApis
}

/** ④⑤ api 判定：集合多值 → ⑤（协议不一致）；一致值无 zcode 映射 → ④；否则返回映射值。 */
function zcodeApiTypeOf(
  id: string,
  models: readonly MappingModelSource[],
  cfg: ProviderConfigView,
): { readonly skip: ProviderSyncSkip } | { readonly apiType: string } {
  const effectiveApis = effectiveApisOf(models, cfg)
  if (effectiveApis.size > 1) {
    return { skip: { providerId: id, rule: 'per-model-mismatch', detail: `模型级协议覆盖与 provider 级不一致（${[...effectiveApis].join(' vs ')}），整条跳过` } }
  }
  const effectiveApi = effectiveApis.size === 1 ? [...effectiveApis][0]! : undefined
  const zcodeApiType = effectiveApi !== undefined ? ZCODE_API_TYPE_MAP[effectiveApi] : undefined
  if (zcodeApiType === undefined) {
    return { skip: { providerId: id, rule: 'no-supported-api', detail: `生效协议 ${effectiveApi ?? '(未声明)'} 无 zcode 对应（仅映射 openai-completions/anthropic-messages），跳过` } }
  }
  return { apiType: zcodeApiType }
}

/** 正条附带的 per-model 规则（contextWindow 正数才产出——D2 字段转换表）。 */
function modelRulesOf(
  providerId: string,
  models: readonly MappingModelSource[],
): ZcodeProviderModelRule[] {
  const modelRules: ZcodeProviderModelRule[] = []
  for (const m of models) {
    if (typeof m.contextWindow === 'number' && m.contextWindow > 0) {
      modelRules.push({ providerId, modelId: m.id, config: { properties: { contextWindow: m.contextWindow } } })
    }
  }
  return modelRules
}

/** 单 provider 映射产物：skip = D2 判定命中；rule = 正向映射条目（含 per-model 规则）。 */
type SingleProviderMapping =
  | { readonly skip: ProviderSyncSkip }
  | { readonly rule: ZcodeProviderRule; readonly modelRules: ZcodeProviderModelRule[] }

/** 单 provider 判定链（D2 判定①-⑥ 逐条，先命中先跳过；分支体判定段见上方各 helper）。 */
function mapSingleProviderToZcodeRule(
  id: string,
  cfg: ProviderConfigView,
  input: ProviderMappingInput,
): SingleProviderMapping {
  if ((TRANSLATION_CHANNEL_PROVIDER_IDS as readonly string[]).includes(id)) {
    return {
      skip: {
        providerId: id,
        rule: 'translation-channel',
        detail: 'pi GLM plan 通道不映射条目——与 zcode account:bigmodel-individual-coding-plan 的等价由派发期翻译承载（ADR-0142）',
      },
    }
  }

  // ① 凭据可得 → 继续（resolver 单通道语义：unsupported 不降级、不映射为 api-key 条目）
  const cred = input.credentials.get(id)
  if (cred === undefined) {
    return { skip: { providerId: id, rule: 'no-credential', detail: 'resolver 两源（auth.json/models.json）均无凭据，跳过 zcode 同步' } }
  }
  if ('unsupported' in cred) {
    return { skip: { providerId: id, rule: 'unsupported-credential', detail: `凭据形态不支持（${cred.unsupported}），不做 api-key 映射，请修正 pi 侧凭据配置` } }
  }
  // ① 凭据形态为 oauth → 不映射。oauth access 是短时 token（pi 侧自动 refresh——pi 实装
  // 锚点 S-6：@earendil-works/pi-coding-agent@1.0.0 dist/core/auth-storage.js load 校验
  // :195-201，oauth 条目 = { access, refresh, expires } 三件套；刷新流程实装在
  // @earendil-works/pi-ai dist/auth/oauth/*），zcode 无法用它做静态 api-key 鉴权：复制
  // 过去只会得到 401，且副本里残留明文 token（退出登录后仍留在副本）。凭据域事实来自
  // resolver 的 kind 判别（readAuthCredentialKey，pi 侧 oauth/未知 type 均判 'oauth'
  // fail-closed），不做 provider id 分支（零写死）。
  if (cred.kind === 'oauth') {
    return { skip: { providerId: id, rule: 'oauth-credential', detail: '凭据类型为 oauth（短时 access token，非静态 api-key），不做 api-key 映射——zcode 侧请使用其自有账号/订阅登录' } }
  }

  // ② provider 级禁用（models.json enabled:false 遗留形态 + enabledModels 白名单派生）→ 整条跳过
  if (cfg.enabled === false || !deriveEnabled(id, input.enabledModels)) {
    return { skip: { providerId: id, rule: 'provider-disabled', detail: 'provider 禁用（enabled:false 或白名单未启用），不同步' } }
  }

  const models = participatingModels(id, cfg, input)
  if (models.length === 0) {
    return { skip: { providerId: id, rule: 'no-models', detail: '过滤白名单/禁用后无参与模型，跳过 zcode 同步' } }
  }

  const baseUrlStep = effectiveBaseUrlOf(id, models, input.providerBaseUrlOf(id))
  if ('skip' in baseUrlStep) return baseUrlStep

  const apiStep = zcodeApiTypeOf(id, models, cfg)
  if ('skip' in apiStep) return apiStep

  // ⑥ 同名让位（zcode 侧保留，pi 映射不进副本——运行时 merge 真实条目优先为第二道防线）
  if (input.occupiedProviderIds.has(id)) {
    return { skip: { providerId: id, rule: 'yield-to-zcode', detail: 'zcode 侧已有同名条目（四源并集命中），pi 映射让位' } }
  }

  const modelIds = models.map(m => m.id)
  return {
    rule: {
      providerId: id,
      providerName: isUsableUrl(cfg.name) ? cfg.name : id,
      config: {
        group: 'standard-personal',
        access: { type: 'api-key', apiKey: cred.key },
        api: { type: apiStep.apiType, baseUrl: baseUrlStep.baseUrl },
        personalModelIds: modelIds,
        modelOrder: modelIds,
      },
    },
    modelRules: modelRulesOf(id, models),
  }
}

/**
 * 通用映射纯函数：pi providers → zcode providerRules（D2 判定①-⑥ 逐条，先命中先跳过；
 * 单 provider 判定链在 mapSingleProviderToZcodeRule）。翻译通道（zai-coding-cn）不进
 * 本函数映射面——等价由派发期翻译承载（engine-ref-translation，2026-10-14 用户裁决）。
 */
export function mapPiProvidersToZcodeRules(input: ProviderMappingInput): ProviderMappingResult {
  const rules: ZcodeProviderRule[] = []
  const modelRules: ZcodeProviderModelRule[] = []
  const providerOrder: string[] = []
  const skips: ProviderSyncSkip[] = []

  for (const [id, cfg] of Object.entries(input.providers)) {
    const mapped = mapSingleProviderToZcodeRule(id, cfg, input)
    if ('skip' in mapped) {
      skips.push(mapped.skip)
      continue
    }
    rules.push(mapped.rule)
    for (const modelRule of mapped.modelRules) modelRules.push(modelRule)
    providerOrder.push(id)
  }

  return { rules, modelRules, providerOrder, skips }
}

// ── 实例源（provider-instances 设计 G10 / zcode-mirror 枝）：实例条目 → 同步候选视图 ──────
//
// 实例 = taiji 自有文件 provider-instances.json 定义的 provider（同一内置 provider 多账号共存，
// runtime ProviderInstancesStore 唯一写方，零 pi models.json / auth.json 写入）。镜像按 id 1:1
// 纳入实例（开放点 5 已裁决：包含）：实例不是 models.json 条目，映射输入取不到 cfg——本节把
// 实例条目合成为一份 ProviderConfigView，喂给与 models.json 条目完全相同的判定链（D2 ①-⑥
// 不新增分支）。合成语义取 api.md 存储 schema 的实例字段语义，字段判定与 pi 侧注册面
// （extensions/universal/provider-live-sync instances-bridge 注册计划）同源（模型集的取数源
// 差异见下一条）：
//   - 模型集经 resolveInstanceModels 单点解析（与设置页实例行、默认模型裁定同一判定链）：
//     缺省 = base（instanceOf）在镜像取数源里的模型集（pi 内置 = catalog 合并视图——zcode 是
//     另一引擎，模型清单只需是该 provider 的真实模型；pi 执行侧的实例注册集按形态分型，
//     同 id 实例 = 继承 base 组合定义（同样含 overlay）、后缀实例 = 内置快照，口径与理由见
//     provider-catalog getInstanceVisibleModels 注释）；实例自带 models 是
//     模型选择——条目按 id 在 base 当前模型集里解析并折叠，解析不到的条目丢弃，全部丢弃
//     视同缺省；含畸形条目（非对象 / id 不是非空字符串）的实例不进镜像（pi 侧同样跳过注册）；
//   - 端点不随实例变（2026-12-04 设计修订：实例不携带端点覆盖，端点永远随 provider 定义）
//     ——视图端点 = base 定义端点（base 快照 provider 级值；provider 级生效值由判定链经
//     providerBaseUrlOf 供数），模型清单按「显式携带」力学透传，条目端点 = base 定义端点；
//   - 协议 = 模型级 api ?? base 快照 provider 级 api；
//   - 展示名 = 实例 name，缺省 base 模板名 + 后缀（provider-config-helper
//     deriveInstanceDisplayName 同款派生——镜像 providerName 进 zcode 引擎模型清单的展示名）；
//   - enabled:false = provider 级禁用（R1 注册层过滤在镜像面的同款语义）。
// 凭据不经本节：仍走 resolver 单通道（auth.json → instances → models.json，与 pi「stored
// credential > 注册 apiKey」生效序同序）。

/** 快照 provider 条目的展示 / 协议 / 端点三字段直读（provider-credential-resolver
 *  readCatalogProviderBaseUrl 同款快照直读先例；反序列化边界判型，缺字段不置键）。 */
export interface CatalogProviderEntry { // oe-exempt:20261203:framework:编译期快照条目的读侧投影形状（三字段字面量类型，单实现常态）
  readonly name?: string
  readonly api?: string
  readonly baseUrl?: string
}

export function readCatalogProviderEntry(providerId: string): CatalogProviderEntry | undefined {
  const providers = (builtinData as { providers?: unknown }).providers
  if (!Array.isArray(providers)) return undefined
  for (const entry of providers) {
    if (entry === null || typeof entry !== 'object') continue
    const record = entry as { id?: unknown; name?: unknown; api?: unknown; baseUrl?: unknown }
    if (record.id !== providerId) continue
    return {
      ...(typeof record.name === 'string' ? { name: record.name } : {}),
      ...(typeof record.api === 'string' ? { api: record.api } : {}),
      ...(isUsableUrl(record.baseUrl) ? { baseUrl: record.baseUrl } : {}),
    }
  }
  return undefined
}

/**
 * 实例的 base 当前定义视图（编排层按实例家族供数，zcode 镜像取数源）：pi 内置 base =
 * getMergedCatalogModels 合并视图（快照 ⊕ overlay，zcode 引擎自己的模型清单）；附加段 base
 * = getTaijiExtraModels（模板快照 ⊕ 远程元数据）。这是**另一引擎的取数源**，不受 pi 注册集
 * 约束（pi 执行侧实例集按形态分型：同 id = 继承 base 组合定义、后缀 = 内置快照，见
 * provider-catalog getInstanceVisibleModels 注释）；zcode 引擎对所有实例都吃合并视图。
 */
export interface InstanceBaseView { // oe-exempt:20261203:framework:实例→候选视图纯函数的入参形状（依赖注入载体，单实现常态）
  /** 该实例的模型清单（编排层经 resolveInstanceModels 解析：继承 = base 当前模型集；选择集 = 按 id 解析折叠的条目）。 */
  readonly models: readonly MappingModelSource[]
  /** base 快照 provider 级协议（模型级 api 缺省回落）。 */
  readonly providerApi?: string
  /** base 快照 provider 级端点（provider 定义层；实例不携带端点覆盖）。 */
  readonly providerBaseUrl?: string
  /** base 模板名（实例展示名缺省派生的前缀）。 */
  readonly baseName?: string
}

/** 实例展示名：实例 name → base 模板名 + 后缀（同 id 首实例无后缀段，恒用 base 模板名）。 */
function instanceDisplayName(instance: ProviderInstance, baseName: string | undefined): string {
  if (isUsableUrl(instance.name)) return instance.name
  const base = isUsableUrl(baseName) ? baseName : instance.instanceOf
  if (instance.id === instance.instanceOf) return base
  const prefix = `${instance.instanceOf}-`
  const suffix = instance.id.startsWith(prefix) ? instance.id.slice(prefix.length) : instance.id
  return `${base}-${suffix}`
}

/**
 * 实例条目 → 同步候选视图（纯函数零 IO）。实例不携带端点覆盖（2026-12-04 设计修订）：
 * 端点 = base 定义端点（base 快照 provider 级值），模型清单按「显式携带」力学透传。
 * 编排层对该 id 的 catalog 源返回 undefined——判定链的「override ∪ catalog」只剩
 * override 槽位，D2 ①-⑥ 对实例与 models.json 条目同一条链。
 */
export function instanceToProviderConfigView(instance: ProviderInstance, base: InstanceBaseView): ProviderConfigView {
  return {
    name: instanceDisplayName(instance, base.baseName),
    api: base.providerApi,
    baseUrl: base.providerBaseUrl,
    ...(instance.enabled === false ? { enabled: false } : {}),
    models: base.models.map(m => ({ ...m })),
  }
}

// ── zcode 侧文件读取（让位四源；ENOENT 与损坏分流见各函数）──────────

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function strArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((m): m is string => typeof m === 'string' && m.trim() !== '') : []
}

/** 读 JSON 文件的三态：ENOENT = 'absent'；读取/解析失败 = 'unreadable'（D7④分流依据）。 */
type JsonReadOutcome<T> = { readonly state: 'ok'; readonly value: T } | { readonly state: 'absent' } | { readonly state: 'unreadable' }

function readJsonFile<T = unknown>(absPath: string): JsonReadOutcome<T> {
  let raw: string
  try {
    raw = readFileSync(absPath, 'utf-8')
  } catch (err) {
    if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { state: 'absent' }
    }
    return { state: 'unreadable' }
  }
  try {
    return { state: 'ok', value: JSON.parse(raw) as T }
  } catch {
    return { state: 'unreadable' }
  }
}

/** 让位四源并集（D2⑥，谓词逐源对齐 wrapper 实装 appserver-launcher.ts:79-160）。 */
export interface ZcodeOccupiedIds { // oe-exempt:20261012:framework:映射链形态/ports 契约,单实现常态(类型契约先行)
  readonly all: Set<string>
  /** 源①② 真实 provider_config.json（providerRules 键存在即算 + providerOrder 成员）。 */
  readonly personalConfig: Set<string>
  /** 源③ v2 config.json provider 字典（带 key 才算——wrapper hasKey 判定）。 */
  readonly v2WithKey: Set<string>
  /** 源④ cli config.json provider 字典（键存在即算、不看 key——wrapper realProviders 形态）。 */
  readonly cliAny: Set<string>
}

/** 源①②：真实 provider_config.json 的让位 id（providerRules 键存在即算 + providerOrder 成员；
 *  ENOENT = 空集继续 D7③，其余读取异常抛错由编排层按 D7④中止）。 */
function readPersonalConfigOccupiedIds(absPath: string): Set<string> {
  const personalConfig = new Set<string>()
  const providerConfig = readJsonFile(absPath)
  if (providerConfig.state === 'unreadable') {
    throw new Error(`[zcode-provider-sync] 真实 provider_config.json 读取异常（${absPath}），同步中止保留上次产物`)
  }
  if (providerConfig.state === 'ok' && isRecord(providerConfig.value)) {
    const config = providerConfig.value['config']
    if (isRecord(config)) {
      // 源①：providerRules 键存在即算（不看 apiKey——校验链按条目在册判 model_not_available）
      const rules = isRecord(config['providerConfigRules']) ? config['providerConfigRules']['providerRules'] : undefined
      if (Array.isArray(rules)) {
        for (const rule of rules) {
          if (isRecord(rule) && typeof rule['providerId'] === 'string' && rule['providerId'] !== '') {
            personalConfig.add(rule['providerId'])
          }
        }
      }
      // 源②：providerOrder 成员
      for (const id of strArray(config['providerOrder'])) personalConfig.add(id)
    }
  }
  return personalConfig
}

/** 源③：v2 config.json provider 字典带 key 才算（wrapper injectable 判定 hasKey = options.apiKey 非空）。 */
function readV2ProviderIdsWithKey(absPath: string): Set<string> {
  const v2WithKey = new Set<string>()
  const v2 = readJsonFile(absPath)
  if (v2.state === 'unreadable') {
    throw new Error(`[zcode-provider-sync] v2 config.json 读取异常（${absPath}），同步中止保留上次产物`)
  }
  if (v2.state === 'ok' && isRecord(v2.value) && isRecord(v2.value['provider'])) {
    for (const [id, entry] of Object.entries(v2.value['provider'])) {
      if (!isRecord(entry)) continue
      const options = entry['options']
      if (isRecord(options) && typeof options['apiKey'] === 'string' && options['apiKey'] !== '') {
        v2WithKey.add(id)
      }
    }
  }
  return v2WithKey
}

/** 源④：cli config.json provider 字典键存在即算、不看 key（GUI-only 宿主可能从未写过，ENOENT = 空集）。 */
function readCliProviderIds(absPath: string): Set<string> {
  const cliAny = new Set<string>()
  const cli = readJsonFile(absPath)
  if (cli.state === 'unreadable') {
    throw new Error(`[zcode-provider-sync] cli config.json 读取异常（${absPath}），同步中止保留上次产物`)
  }
  if (cli.state === 'ok' && isRecord(cli.value) && isRecord(cli.value['provider'])) {
    for (const id of Object.keys(cli.value['provider'])) cliAny.add(id)
  }
  return cliAny
}

/**
 * 让位四源并集（同步侧）。provider_config ENOENT = 空集继续（D7③）；任何源读取异常
 * （非 ENOENT / JSON 损坏）抛错由编排层按 D7④中止——让位判定缺任何一源都会造成
 * 「校验链放行 × CLI 拒载」视图分叉（2026-08-25 事故同形态），中止保留旧副本更安全。
 */
export function collectZcodeOccupiedProviderIds(paths: Pick<ZcodeProviderSyncPaths, 'realProviderConfigPath' | 'v2ConfigPath' | 'cliConfigPath'>): ZcodeOccupiedIds {
  const personalConfig = readPersonalConfigOccupiedIds(paths.realProviderConfigPath)
  const v2WithKey = readV2ProviderIdsWithKey(paths.v2ConfigPath)
  const cliAny = readCliProviderIds(paths.cliConfigPath)
  const all = new Set<string>([...personalConfig, ...v2WithKey, ...cliAny])
  return { all, personalConfig, v2WithKey, cliAny }
}

// ── zcode-builtin.json 定位（与 preparer.ts locateZcodeBuiltinCatalog 同源复制，跨包红线）──

/** semver 数值比较覆盖的版本段数（major.minor.patch，同源 preparer SEMVER_SEGMENTS）。 */
const SEMVER_SEGMENTS = 3

/** 副本 JSON 缩进（对齐真实 provider_config.json 的 2 空格形态）。 */
const COPY_JSON_INDENT = 2

/**
 * 副本文件权限 = 0600（MF-1-3）：副本含明文 provider apiKey（`access.apiKey`），
 * 禁 group/other 读——对齐同族凭据文件（auth.json / tts-*-apikey.txt / remote-access.json）。
 */
const SYNCED_COPY_MODE = 0o600

/** 权限位掩码：stat.mode 高位含文件类型，只比较低 9 位权限位。 */
const PERMISSION_BITS = 0o777

/**
 * 内建 provider 目录定位：ZCODE_BUILTIN_PROVIDER_CONFIG_FILE env > `~/.zcode/v2/runtime/provider`
 * 平台目录 × semver 最大 × endpoint-* 扫描（语义同源复制自 zcode-subagent-cli preparer.ts
 * locateZcodeBuiltinCatalog:246-294——runtime 不 import 该包；漂移由 u2b 对账锁步）。
 * 找不到返回 undefined（zai 关联条目不生成 + warn）。
 */
export function locateZcodeBuiltinCatalogSync(explicitPath?: string): string | undefined {
  if (explicitPath !== undefined) return explicitPath
  const fromEnv = process.env['ZCODE_BUILTIN_PROVIDER_CONFIG_FILE']?.trim()
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv
  try {
    const providerRoot = join(homedir(), '.zcode', 'v2', 'runtime', 'provider')
    const prefix = `${process.platform}-`
    const platDirs = readdirSync(providerRoot, { withFileTypes: true })
      .filter(d => d.isDirectory() && d.name.startsWith(prefix))
      .map(d => d.name)
    const byVerDesc = (a: string, b: string): number => {
      const pa = a.split('.')
      const pb = b.split('.')
      for (let i = 0; i < SEMVER_SEGMENTS; i++) {
        const na = Number.parseInt(pa[i] ?? '', 10) || 0
        const nb = Number.parseInt(pb[i] ?? '', 10) || 0
        if (na !== nb) return nb - na
      }
      return 0
    }
    for (const plat of platDirs) {
      const rtRoot = join(providerRoot, plat)
      let versions: string[] = []
      try {
        versions = readdirSync(rtRoot).filter(v => /^\d+\.\d+/.test(v)).sort(byVerDesc)
      } catch {
        continue
      }
      for (const ver of versions) {
        const verDir = join(rtRoot, ver)
        let endpoints: string[] = []
        try {
          endpoints = readdirSync(verDir).filter(e => e.startsWith('endpoint-')).sort()
        } catch {
          continue
        }
        for (const ep of endpoints) {
          const candidate = join(verDir, ep, 'zcode-builtin.json')
          if (existsSync(candidate)) return candidate
        }
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

/** v2 config JSON → providerRules 数组（缺键/形变 → undefined）。 */
function providerRulesOf(value: Record<string, unknown>): readonly unknown[] | undefined {
  const config = value['config']
  const rules = isRecord(config) && isRecord(config['providerConfigRules'])
    ? config['providerConfigRules']['providerRules']
    : undefined
  return Array.isArray(rules) ? rules : undefined
}

// ── 编排层：启动同步（D1 时机由组合根接线；D7 失败语义）────────

/** catalog 合并视图 → 纯函数模型源视图（MappingModelSource 的桥接形态）。 */
export function catalogViewToModelSources(view: MergedCatalogView | undefined): readonly MappingModelSource[] | undefined {
  return view?.models.map(m => ({
    id: m.id,
    api: typeof m.api === 'string' ? m.api : undefined,
    baseUrl: typeof m.baseUrl === 'string' ? m.baseUrl : undefined,
    contextWindow: typeof m.contextWindow === 'number' ? m.contextWindow : undefined,
  }))
}

/** 编排步骤 helper 的两态产物：aborted = D7 中止 outcome（保留上次产物）；data = 继续编排。 */
type SyncStep<T> = { readonly aborted: ZcodeProviderSyncOutcome } | { readonly data: T }

/** 编排中止出口（闭包形态由 syncZcodeProviders 提供，helper 只产出 outcome）。 */
type SyncAbort = (reason: string) => ZcodeProviderSyncOutcome

/** D7① 步：readModels 真抛错（IO 异常）或损坏态 → 中止保留产物（ENOENT 是 readModels
 *  内建容错返回空骨架，不在此列——按零配置继续）。 */
function readModelsForSync(
  deps: ZcodeProviderSyncDeps,
  abort: SyncAbort,
): SyncStep<ModelsConfigView> {
  let models: ModelsConfigView
  try {
    models = deps.configStore.readModels()
  } catch (err) {
    return { aborted: abort(`readModels 抛错：${err instanceof Error ? err.message : String(err)}`) }
  }
  if (deps.isModelsCorrupted()) return { aborted: abort('models.json 处于损坏降级态（已隔离）') }
  return { data: models }
}

/** 让位四源步（D7③④：ENOENT 容错空集；其余读取异常在此捕获 → 中止）。 */
function collectOccupiedForSync(
  deps: ZcodeProviderSyncDeps,
  abort: SyncAbort,
): SyncStep<ZcodeOccupiedIds> {
  let occupied: ZcodeOccupiedIds
  try {
    occupied = collectZcodeOccupiedProviderIds(deps.paths)
  } catch (err) {
    return { aborted: abort(err instanceof Error ? err.message : String(err)) }
  }
  return { data: occupied }
}

/**
 * v2 config.json 可读性检查（编排前置 warn，非同步输入——engine-ref-translation 后本模块
 * 不再读 v2 token/目录条目，副本内容与 v2 无关）。v2 缺失 = wrapper 凭据注入整体不安装
 * （appserver-launcher injectedConfigText 对 ENOENT 返回 null），副本条目仅进校验链不进
 * Registry——显式 warn 不静默（防该环境失败时无信号可归因）；不可读同 warn（wrapper
 * 侧 hasKey 判定同样失败，后果同形态）。
 */
function checkV2ConfigForSync(deps: ZcodeProviderSyncDeps, warn: (message: string) => void): void {
  const outcome = readJsonFile(deps.paths.v2ConfigPath)
  if (outcome.state === 'absent' || outcome.state === 'unreadable') {
    warn(`[zcode-provider-sync] v2 config.json ${outcome.state === 'absent' ? '缺失' : '不可读'}（${deps.paths.v2ConfigPath}）——wrapper 凭据注入不安装，同步副本条目仅进校验链不进 Registry；ZCode 桌面端完成设置后重启 taiji 生效`)
  }
}

/** 凭据单通道解析步（只解析通用映射候选；翻译通道条目不映射、无凭据需求）。 */
async function resolveCredentialsForSync(
  deps: ZcodeProviderSyncDeps,
  providers: Record<string, ProviderConfigView>,
): Promise<Map<string, ResolvedProviderCredential | undefined>> {
  const credentials = new Map<string, ResolvedProviderCredential | undefined>()
  for (const id of Object.keys(providers)) {
    if ((TRANSLATION_CHANNEL_PROVIDER_IDS as readonly string[]).includes(id)) continue
    credentials.set(id, await deps.credentialResolver.resolveProviderCredential(id))
  }
  return credentials
}

/**
 * 实例源候选视图步（G10）：provider-instances.json 每条实例 → 合成 ProviderConfigView（见
 * 「实例源」段）。base 模型清单按实例家族取数——pi 内置 = catalog 合并视图单点（zcode 引擎的
 * 模型清单，不受 pi 注册集约束）；附加段 = getTaijiExtraModels（模板快照 ⊕ 远程元数据；
 * 未注入退化为合并视图 = 纯快照模板）。同一 base 的多实例共用一次取数（附加段源读域缓存，
 * 按 baseId 本次运行内去重——无跨运行状态）。
 * 实例 models override 经 resolveInstanceModels 单点解析（与设置页实例行、默认模型裁定同一
 * 判定链）：含畸形条目的实例不进镜像（pi 侧同样跳过注册），该 id 的 models.json 条目照常进
 * 候选——两个视图同一结论。
 * 文件损坏 / 缺失由 store 读侧收敛为空清单（fail-visible 归 config.providers 帧
 * instancesCorrupted，不在镜像面重复告警）。
 */
function instanceProviderConfigViews(deps: ZcodeProviderSyncDeps, warn: (message: string) => void): Map<string, ProviderConfigView> {
  const views = new Map<string, ProviderConfigView>()
  const baseModelsByBaseId = new Map<string, readonly MappingModelSource[]>()
  for (const instance of deps.instances?.listSync() ?? []) {
    const baseId = instance.instanceOf
    let baseModels = baseModelsByBaseId.get(baseId)
    if (baseModels === undefined) {
      const merged = catalogViewToModelSources(deps.getMergedCatalogModels(baseId)) ?? []
      baseModels = isTaijiExtraProvider(baseId) ? deps.getTaijiExtraModels?.(baseId) ?? merged : merged
      baseModelsByBaseId.set(baseId, baseModels)
    }
    // zcode 是另一引擎：镜像的模型清单不受 pi 注册集约束，折叠集与继承集同源（都取本层
    // 算好的 base 清单）——两个入参必须显式传同一数组（resolveInstanceModels 第三参无缺省）
    const resolved = resolveInstanceModels(instance, baseModels, baseModels)
    if (resolved.state === 'malformed') {
      warn(`[zcode-provider-sync] 实例 ${JSON.stringify(instance.id)} 的 models override 含畸形条目，不进镜像（pi 侧实例桥同样跳过注册）`)
      continue
    }
    const entry = readCatalogProviderEntry(baseId)
    views.set(instance.id, instanceToProviderConfigView(instance, {
      models: resolved.models.map((m): MappingModelSource => ({
        id: m.id,
        api: m.api,
        baseUrl: m.baseUrl,
        contextWindow: m.contextWindow,
        ...(m.enabled !== undefined ? { enabled: m.enabled } : {}),
      })),
      providerApi: entry?.api,
      providerBaseUrl: entry?.baseUrl,
      baseName: entry?.name,
    }))
  }
  return views
}

/** 落盘载荷（纯映射产物四数组；skips 随 outcome 出参）。 */
interface SyncedCopyPayload { // oe-exempt:20261012:framework:映射链形态/ports 契约,单实现常态(类型契约先行)
  readonly rules: ZcodeProviderRule[]
  readonly modelRules: ZcodeProviderModelRule[]
  readonly providerOrder: string[]
  readonly skips: ProviderSyncSkip[]
}

/** 落盘载荷组装（映射产物直通 + skips 全量 warn——warn 通道同一出口）。 */
function buildSyncPayload(mapping: ProviderMappingResult, warn: (message: string) => void): SyncedCopyPayload {
  for (const skip of mapping.skips) {
    warn(`[zcode-provider-sync] provider "${skip.providerId}" ${skip.rule}：${skip.detail}`)
  }
  return {
    rules: [...mapping.rules],
    modelRules: [...mapping.modelRules],
    providerOrder: [...mapping.providerOrder],
    skips: mapping.skips,
  }
}

/** 落盘条件步（D7）：pi 映射条目（含 zai 关联）空 → 删旧副本回落真实文件并返回
 *  skipped-empty；非空返回 null 继续落盘。 */
function removeStaleCopyOrOutcome(
  deps: ZcodeProviderSyncDeps,
  payload: SyncedCopyPayload,
  abort: SyncAbort,
): ZcodeProviderSyncOutcome | null {
  if (payload.rules.length !== 0) return null
  if (existsSync(deps.paths.syncedCopyPath)) {
    try {
      rmSync(deps.paths.syncedCopyPath)
    } catch (err) {
      return abort(`旧副本删除失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return { status: 'skipped-empty', copyPath: deps.paths.syncedCopyPath, ruleCount: 0, skips: payload.skips }
}

/** 落盘步：幂等 = 同字节跳写 + tmp+rename 原子替换（任何失败经 abort 保留上次产物）；
 * 权限 = 0600（副本含明文 apiKey，同字节跳写路径对存量低权限副本做 chmod 自愈）。 */
function writeSyncedCopy(
  deps: ZcodeProviderSyncDeps,
  payload: SyncedCopyPayload,
  abort: SyncAbort,
): ZcodeProviderSyncOutcome {
  const file: SyncedProviderConfigFile = {
    schemaVersion: 1,
    config: {
      providerOrder: payload.providerOrder,
      providerConfigRules: { providerRules: payload.rules },
      modelConfigRules: { providerModelRules: payload.modelRules },
    },
  }
  const text = `${JSON.stringify(file, null, COPY_JSON_INDENT)}\n`
  try {
    // atomicWrite 不自建父目录（JsonStore 的 mkdirSync 职责在各自 store）——副本目录
    // 首次落盘时可能不存在（engines/zcode/），此处补建
    mkdirSync(dirname(deps.paths.syncedCopyPath), { recursive: true })
    if (existsSync(deps.paths.syncedCopyPath) && readFileSync(deps.paths.syncedCopyPath, 'utf-8') === text) {
      // 权限自愈：本策略落地前写出的副本是 umask 默认（实测 0644，明文 apiKey 世界可读），
      // 同字节跳写不会重写文件、atomicWrite 的 mode 也只在新建 tmp 时生效——故在此显式对齐。
      if ((statSync(deps.paths.syncedCopyPath).mode & PERMISSION_BITS) !== SYNCED_COPY_MODE) {
        chmodSync(deps.paths.syncedCopyPath, SYNCED_COPY_MODE)
      }
      return { status: 'written', copyPath: deps.paths.syncedCopyPath, ruleCount: payload.rules.length, skips: payload.skips }
    }
    atomicWrite(deps.paths.syncedCopyPath, text, undefined, SYNCED_COPY_MODE)
  } catch (err) {
    return abort(`副本落盘失败：${err instanceof Error ? err.message : String(err)}`)
  }
  return { status: 'written', copyPath: deps.paths.syncedCopyPath, ruleCount: payload.rules.length, skips: payload.skips }
}

/**
 * 启动同步编排（async：凭据明文经 resolver 单通道 async 解析）。
 * D7：任何失败中止都保留上次产物（不删不写）；落盘条件 = pi 映射条目非空，
 * 空则删旧副本回落真实文件；幂等 = 同字节跳写 + tmp+rename 原子替换。
 * 编排段拆分为上方 *ForSync helpers——调用顺序即原编排时序，中止点逐段保形。
 */
export async function syncZcodeProviders(deps: ZcodeProviderSyncDeps): Promise<ZcodeProviderSyncOutcome> {
  const warn = deps.warn ?? ((msg: string) => console.warn(msg))
  const abort = (reason: string): ZcodeProviderSyncOutcome => {
    warn(`[zcode-provider-sync] 同步中止（保留上次产物）：${reason}`)
    return { status: 'aborted', copyPath: deps.paths.syncedCopyPath, ruleCount: 0, skips: [] }
  }

  const modelsStep = readModelsForSync(deps, abort)
  if ('aborted' in modelsStep) return modelsStep.aborted
  const models = modelsStep.data

  const occupiedStep = collectOccupiedForSync(deps, abort)
  if ('aborted' in occupiedStep) return occupiedStep.aborted
  const occupied = occupiedStep.data

  checkV2ConfigForSync(deps, warn)

  // 候选集 = models.json 条目 ∪ 凭据源 id 并集（auth.json 型 catalog provider：
  // key 在 auth.json、models/baseUrl 在 catalog 快照，models.json 无条目）。合成最小
  // 视图（空 cfg：enabled 缺省 true、models 空 → catalog 供数、baseUrl 走 resolver
  // 两级回退）。零写死原则：并集是数据驱动，无任何 provider id 分支。
  // 注：并集含 oauth 型 auth.json 条目 → 映射链按 resolver 的 kind 判别 skip=oauth-credential
  // （候选入集只为登记「为何不同步」，短时 token 永不落盘——MF-2）。
  const credentialBackedIds = deps.credentialResolver.listCredentialBackedProviderIds()
  const providers: Record<string, ProviderConfigView> = { ...models.providers }
  for (const id of credentialBackedIds) {
    // own-property 判定（不用 `in`）：auth.json 里名为 toString/constructor 的 provider id
    // 会命中 Object.prototype 继承键而被误判「已在 models.json」→ 该 provider 永不进候选（SUG-3）。
    // 赋值经 defineProperty 而非 `providers[id] = {}`：id='__proto__' 时后者会触发
    // Object.prototype 的 setter（只改原型、不建自有属性）→ 该 provider 从枚举中消失（SUG-17）。
    if (!Object.hasOwn(providers, id)) {
      Object.defineProperty(providers, id, { value: {}, enumerable: true, configurable: true, writable: true })
    }
  }

  // 实例源（G10）：全部实例进候选集（无凭据 / 停用实例照常入集——映射链登记 skip「为何不同步」，
  // 与上方 oauth 型条目同款）；实例视图**覆盖**同 id 的 models.json 条目——手工编辑态下两者
  // 可同 id 双定义（R-e），pi 注册层合成优先级 = 扩展注册覆盖 models.json，实例是生效定义
  // （listProviders 同款裁决：目录只呈现实例行）。赋值同走 defineProperty（理由同上）。
  // 被隔离的实例（override 含畸形条目）不产出视图：其 id 的 models.json 条目照常进候选。
  const instanceViews = instanceProviderConfigViews(deps, warn)
  for (const [id, view] of instanceViews) {
    Object.defineProperty(providers, id, { value: view, enumerable: true, configurable: true, writable: true })
  }

  const credentials = await resolveCredentialsForSync(deps, providers)

  const enabledModels = deps.configStore.getEnabledModels()
  const mapping = mapPiProvidersToZcodeRules({
    providers,
    credentials,
    // 实例 id：provider 级端点只取实例视图（base 快照 provider 级端点——实例不携带端点覆盖），
    // 不走 resolver 两级回退——后缀实例不在 models.json / 快照内；同 id 首实例也不继承 base 的
    // models.json 网关（pi 侧实例注册面与 models.json 条目的网关是两个独立配置）。
    providerBaseUrlOf: id => (instanceViews.has(id) ? instanceViews.get(id)?.baseUrl : deps.credentialResolver.resolveProviderBaseUrl(id)),
    // 实例 id 的 catalog 源为空：实例模型清单已整体落在视图的 override 槽位。
    catalogModelsOf: id => (instanceViews.has(id) ? undefined : catalogViewToModelSources(deps.getMergedCatalogModels(id))),
    enabledModels,
    occupiedProviderIds: occupied.all,
  })

  const payload = buildSyncPayload(mapping, warn)

  const emptyOutcome = removeStaleCopyOrOutcome(deps, payload, abort)
  if (emptyOutcome !== null) return emptyOutcome

  return writeSyncedCopy(deps, payload, abort)
}

// ── settings 清单派生（D5：真实 ∪ 副本 id 级聚合，真实优先；u7-rpc 复用）──────

/** 个人条目的清单派生最小视图（真实与副本统一形态）。 */
interface ModelListEntry { // oe-exempt:20261012:framework:清单派生内部聚合形态,单实现常态
  readonly providerId: string
  readonly providerName?: string
  readonly apiKey?: string
  readonly models: readonly string[]
}

function toModelListEntry(rule: unknown): ModelListEntry | undefined {
  if (!isRecord(rule)) return undefined
  const providerId = rule['providerId']
  if (typeof providerId !== 'string' || providerId.trim() === '') return undefined
  const cfg = isRecord(rule['config']) ? rule['config'] : {}
  const access = isRecord(cfg['access']) ? cfg['access'] : {}
  const personal = strArray(cfg['personalModelIds'])
  return {
    providerId,
    providerName: typeof rule['providerName'] === 'string' ? rule['providerName'] : undefined,
    apiKey: typeof access['apiKey'] === 'string' && access['apiKey'] !== '' ? access['apiKey'] : undefined,
    models: personal.length > 0 ? personal : strArray(cfg['modelOrder']),
  }
}

function readPersonalRules(absPath: string): ModelListEntry[] {
  const outcome = readJsonFile(absPath)
  if (outcome.state !== 'ok' || !isRecord(outcome.value)) return []
  const rules = providerRulesOf(outcome.value)
  if (!rules) return []
  const entries: ModelListEntry[] = []
  for (const rule of rules) {
    const entry = toModelListEntry(rule)
    if (entry !== undefined) entries.push(entry)
  }
  return entries
}

/**
 * settings 模型清单派生路径（个人双源 + 内建目录；deps 注入优先，缺省同源拼装）。
 */
export interface ZcodeModelListPaths extends Pick<ZcodeProviderSyncPaths, 'realProviderConfigPath' | 'syncedCopyPath'> { // oe-exempt:20261012:framework:清单派生路径契约,单实现常态(类型契约先行)
  /** 内建目录路径（缺省 = locateZcodeBuiltinCatalogSync 现场定位；测试注入 fixture）。 */
  readonly builtinCatalogPath?: string
}

/**
 * settings per-engine 模型清单派生：真实 provider_config.json 条目 ∪ 副本条目，
 * id 级聚合真实优先（同名时真实条目整条胜出——与 D3 merge 视图同语义）；个人条目仅
 * 聚合带 apiKey 的（与 zcode 校验链 listZcodeModels 同判据）；∪ 内建目录 account:
 * 直通家族（[engine-ref-translation D3] 2026-10-13/14 用户裁决——account 条目凭据走
 * zcode CLI 账号体系不经个人 provider 表，无 apiKey 过滤；与 preparer listZcodeModels
 * 的 account 段对账锁步，跨包红线：runtime 不 import zcode-subagent-cli）。account
 * 段并入按**模型级**去重（S-1 统一判据，同 id 个人源胜出），清单判据（builtin 在位
 * 即用/缺键回落）见 readAccountFamilyRules 注释。任一源不可读按空集继续（查询环节
 * 失败安全，非同步环节）。
 */
export function deriveZcodeEngineModels(paths: ZcodeModelListPaths): ZcodeEngineModelEntry[] {
  const byId = new Map<string, ModelListEntry>()
  for (const entry of readPersonalRules(paths.realProviderConfigPath)) byId.set(entry.providerId, entry)
  for (const entry of readPersonalRules(paths.syncedCopyPath)) {
    if (!byId.has(entry.providerId)) byId.set(entry.providerId, entry)
  }
  const out: ZcodeEngineModelEntry[] = []
  // 去重粒度 = 模型级（id = `${providerId}/${model}`，S-1 统一判据）：与引擎侧
  // preparer listZcodeModels 的 seen 语义一致（先个人源后 account 家族，同 id 个人胜）。
  // 个人源聚合作者仍是 providerId 级真实优先（读侧合并语义，与 push 去重正交）。
  const pushedIds = new Set<string>()
  const push = (entry: ModelListEntry): void => {
    const providerName = entry.providerName !== undefined && entry.providerName.trim() !== ''
      ? entry.providerName.trim()
      : undefined
    for (const model of entry.models) {
      const id = `${entry.providerId}/${model}`
      if (pushedIds.has(id)) continue
      pushedIds.add(id)
      out.push({
        id,
        ...(providerName !== undefined ? { name: `${providerName} · ${model}` } : {}),
      })
    }
  }
  for (const entry of byId.values()) {
    if (entry.apiKey === undefined) continue
    push(entry)
  }
  for (const entry of readAccountFamilyRules(paths.builtinCatalogPath)) {
    push(entry)
  }
  return out
}

/**
 * 内建目录 account: 直通家族规则（与 preparer resolveAccountModelRef 同源判据；失败安全空集）。
 *
 * 模型清单判据（S-1 统一，2026-10-23）：`builtinModelIds` **数组在位即用（含空数组），
 * 缺键才回落 `personalModelIds`**——与本包 deriveZcodeEngineModels 的消费端去重（模型级）
 * 一并与引擎侧对齐：`packages/zcode-subagent-cli/src/preparer.ts` 的
 * pushAccountFamilyRuleModels / listAccountFamilyModels（引擎 listModels 供数）。
 * 此前形态「builtin 非空才用、否则回落 personal」与引擎侧 `Array.isArray` 在位判定
 * 语义相反（空 builtin 数组时两侧可产出不同集合，偏好层成员校验有缝隙）。
 */
function readAccountFamilyRules(builtinCatalogPath?: string): ModelListEntry[] {
  const catalogPath = builtinCatalogPath ?? locateZcodeBuiltinCatalogSync()
  if (catalogPath === undefined) return []
  const outcome = readJsonFile(catalogPath)
  if (outcome.state !== 'ok' || !isRecord(outcome.value)) return []
  const rules = providerRulesOf(outcome.value)
  if (!rules) return []
  const entries: ModelListEntry[] = []
  for (const rule of rules) {
    if (!isRecord(rule)) continue
    const providerId = rule['providerId']
    if (typeof providerId !== 'string' || !providerId.startsWith('account:')) continue
    const cfg = isRecord(rule['config']) ? rule['config'] : {}
    const builtinIds = cfg['builtinModelIds']
    entries.push({
      providerId,
      providerName: typeof rule['providerName'] === 'string' ? rule['providerName'] : undefined,
      models: Array.isArray(builtinIds) ? strArray(builtinIds) : strArray(cfg['personalModelIds']),
    })
  }
  return entries
}
