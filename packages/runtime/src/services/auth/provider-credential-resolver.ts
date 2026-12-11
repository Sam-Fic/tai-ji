/**
 * Provider 凭据解析唯一通道（D3 收敛）——接口见 services/ports/provider-credential-resolver.ts。
 *
 * 源优先级单点声明（四种读取形态共享，见本文件 ProviderCredentialResolver 构造器里的 sources 数组，
 * 数组顺序即优先级）：
 *   1. auth.json（经 AuthService / AuthStorage 通道，catalog 凭据所在）
 *   2. provider-instances.json（实例凭据唯一落点，provider-instances 设计；只对实例清单
 *      内的 id 生效——实例源读不到非实例 id）
 *   3. models.json providers[id].apiKey（custom 凭据所在）
 *
 * 实例源位次 2 的理由（簇 1 F-1 定稿）：pi 实际生效序 = stored（auth.json）> 扩展注册
 * apiKey > models.json apiKey，resolver 四消费形态（reveal / hasProviderCredential /
 * listIds / zcode 凭据）须与 pi 生效序同序才能守住「显示 = 生效」；错序在撞名异常态
 * （首实例 id=base id 且 base 为 custom 条目、或手工编辑 R-e）会产生「显示 A、实际用 B」。
 *
 * 构造无 IO：全部读取懒发生（hasProviderCredential / listCredentialBackedProviderIds /
 * resolveProviderCredential / resolveProviderApiKeyRaw / resolveProviderBaseUrl 被调用时才读盘）——这是组合根装配时序的前提：
 * init 注入先于任何 findValidDefaultModel 调用时，装配期触发读取不会有「文件尚未就绪」的时序风险。
 *
 * $ENV_VAR / command 配置值形态（探针 P-cred，设计 §3.6）：
 * - taiji 侧 AuthStorage 不展开配置值（auth-storage.ts:126-128 原样返回 JSON 解析结果，
 *   与 models.json 同）——探针实测见 __tests__/provider-credential-resolver.test.ts。
 * - 故本模块按降级路径自行展开 `$ENV_VAR` / `${ENV_VAR}`，与 pi 实装
 *   dist/core/resolve-config-value.js:123-129 resolveConfigValue 的模板分支同语义
 *   （pi auth-storage.js:213-216 读 auth.json 时经该函数解析）。
 * - command 配置值（`!` 前缀）不支持：**不执行 shell**（执行任意命令是副作用侧），
 *   连同「env 引用未定义」一起返回 { unsupported } 判别结构（RT-7#4）——消费方据此
 *   报「该凭据形态暂不支持」且禁止把形态标记当 key 下发外部请求（原样返回串作
 *   Bearer 是以畸形凭据打外部 API）。命中即不降级低优先源（显式配置错误不掩盖）。
 */
import type { IConfigStore } from '../ports/config.js'
import type { IProviderCredentialResolver, ProviderCredentialKind, ResolvedProviderCredential, UnsupportedCredentialForm } from '../ports/provider-credential-resolver.js'
import type { AuthService } from './auth-service.js'
import type { AuthStorage, Credential } from './auth-storage.js'
import type { ProviderInstance } from '@taiji/shared'
import { parseConfigValueTemplate, resolveConfigValueTemplate } from '@zhushanwen/pi-rpc'
import { isCommandCredentialValue, hasUsableInstanceApiKey, isUsableCredentialValue } from '../provider-catalog.js'
import builtinData from '../../generated/builtin-providers.json'

/** 凭据源标识（与接口返回的 source 同域）。 */
type CredentialSourceId = 'auth.json' | 'instances' | 'models.json'

/**
 * 单个凭据源的四种读取形态。
 * 四种读取形态集中在同一对象上，使「源优先级」只需在 sources 数组里声明一次顺序。
 */
interface CredentialSource {
  readonly id: CredentialSourceId
  /** 同步存在性判定（单 provider）。 */
  hasSync(providerId: string): boolean
  /** 同步批量列出该源的 providerId（实现须单次读盘）。 */
  listIdsSync(): Set<string>
  /**
   * 异步取生效凭据：{ key, kind } = 明文 + 形态判别；{ unsupported } = 条目存在但形态不支持
   * （对象判别——UnsupportedCredentialForm 若用裸字符串字面量会是 string 子类型，
   * typeof 判别失效，'command' 会被当明文 key 透传）；undefined = 未命中。
   */
  readKey(providerId: string): Promise<{ key: string; kind: ProviderCredentialKind } | { unsupported: UnsupportedCredentialForm } | undefined>
  /**
   * 回显用 api_key 原值（不展开模板、不返回 oauth 的 access）。
   * undefined = 该源无条目；{ notRevealable } = 该源有凭据但形态不可回显（oauth），
   * 消费方据此**停止向低优先源回落**（见 resolver 类注释）。
   */
  readRawApiKey(providerId: string): Promise<{ key: string } | { notRevealable: true } | undefined>
}

/**
 * 实现依赖：auth.json 读通道（async 经 AuthService 收敛通道 + sync 经 AuthStorage 同步原语）
 * 与 models.json 读通道（IConfigStore port，不直接碰文件）。
 * 注意：这里取的都不是「裸读文件」实例，而是既有通道——本模块存在的意义正是消灭裸读。
 */
export interface ProviderCredentialResolverDeps {
  /** auth.json 异步读（AuthService 收敛通道，OAuth 刷新写回后能立即读到新值） */
  authService: Pick<AuthService, 'getCredential'>
  /** auth.json 同步原语（getAllSync：条目内容级同步读——同步存在性判定经条目内容走
   * isUsableAuthCredential trim 门，与异步读取同判据，RX2-01 收口） */
  authStorage: Pick<AuthStorage, 'getAllSync'>
  /** models.json 读（readModels 批量单次读 / getProviderConfig 单点） */
  configStore: Pick<IConfigStore, 'readModels' | 'getProviderConfig'>
  /**
   * provider-instances.json 读通道（provider-instances 设计，第三源位次 2）。可选注入：
   * 未注入 = 无实例源（向后兼容降级——测试装配不破；生产组合根恒注入）。最小能力面
   * 结构类型，读路径每次单次读盘（B3 同口径）。
   */
  instances?: { listSync(): ProviderInstance[] }
}

/**
 * 单点环境变量取值（与 pi resolve-config-value.js resolveEnvConfigValue 同语义）：
 * credential.env 优先，其次 process.env，都没有返回 undefined。
 */
function resolveEnvValue(name: string, env?: Record<string, string>): string | undefined {
  return env?.[name] || process.env[name] || undefined
}

/**
 * `$ENV_VAR` / `${ENV_VAR}` 模板展开（pi resolve-config-value.js resolveTemplate 同语义）：
 * `$$` 转义字面 `$`、`$!` 转义字面 `!`、任一引用未定义则整值 undefined（pi 同：凭据不可用）。
 * 语法解析与展开算法取自 @zhushanwen/pi-rpc config-value-template（pi resolve-config-value.js
 * 的镜像单源）——spawn 出站 env 的实例凭据引用名收集用同一份解析，两侧语法不会漂移。
 */
function resolveTemplate(template: string, env?: Record<string, string>): string | undefined {
  return resolveConfigValueTemplate(parseConfigValueTemplate(template), name => resolveEnvValue(name, env))
}

/**
 * 配置值解析（pi resolve-config-value.js:123-129 resolveConfigValue 的简化版）：
 * command（`!`）不执行、返 { unsupported: 'command' }（RT-7#4：不再原样返回——原样串作
 * key 下发外部请求是消费方缺陷的温床，对象判别结构让类型系统强制分流）；模板展开
 * undefined（任一 env 引用未定义）→ { unsupported: 'unresolved-env' }。其余返回明文。
 */
function resolveCredentialValue(config: string, env?: Record<string, string>): string | { unsupported: UnsupportedCredentialForm } {
  if (isCommandCredentialValue(config)) return { unsupported: 'command' }
  const resolved = resolveTemplate(config, env)
  return resolved === undefined ? { unsupported: 'unresolved-env' } : resolved
}

/**
 * auth.json 条目 → 生效明文 + 凭据形态（api_key 走配置值解析；oauth 取 access，pi 对 oauth
 * 不做配置值解析）。pi 实装锚点（S-6，断言权威源 = node_modules 实装版）：
 * @earendil-works/pi-coding-agent@1.0.0 `dist/core/auth-storage.js`
 * `ReadableFileAuthStorageBackend.read`（:207-217）——仅 `type === 'api_key'` 且 key
 * 非空且非 command 形态才 `resolveConfigValue` 配置值解析；其余条目（含 oauth 及未知
 * type）`structuredClone` 原样返回（access 不展开）。同文件 load 校验（:195-201）
 * 锁定 oauth 条目形态 = `{ access, refresh, expires }` 三件套（expires + refresh 配对
 * = 短时 token + 刷新凭据；刷新流程在 @earendil-works/pi-ai `dist/auth/oauth/*`）。
 * kind 是凭据域事实：oauth 的 access 是短时 token，消费方（如 zcode provider
 * 同步）必须据此拒绝把 token 当静态 api-key 复制到外部通道。
 */
function readAuthCredentialKey(credential: Credential): { key: string; kind: ProviderCredentialKind } | { unsupported: UnsupportedCredentialForm } | undefined {
  // 空白串不算凭据（trim 判定，与 apiKeySet 收窄同语义）：手改 auth.json 落出 '   ' 形态
  // 的 key/access 与缺失同判——存在性判定（hasSync / 批量清单，isUsableAuthCredential）
  // 与读取同走此门，不下发外部请求。taiji 侧判据比 pi 的「key 非空」严一档（pi 只拒
  // ''），空白串作 Bearer 同样是畸形凭据。pi 断言实装锚点（ADR-0063 I4）：
  // @earendil-works/pi-coding-agent@1.8.0 dist/core/provider-composer.js:265（check 内
  // `if (input.credential.key)` truthy 判定只拒 falsy，空白串通过）——升级 pi 时随实装版重验。
  if (credential.type === 'api_key') {
    if (!isUsableApiKey(credential.key)) return undefined
    return toReadKeyOutcome(resolveCredentialValue(credential.key, credential.env))
  }
  const access = credential.access
  // 非 api_key 条目（oauth；auth.json 被外部改写时也可能是未知 type）一律按 'oauth' 处置。
  // 本分支是 taiji 侧独立的 fail-closed 保守判定（非 pi 语义——pi 的 read 对未知 type
  // 条目同样原样返回、交消费方处置；taiji 不把未知形态的 access 当静态 key 下发外部通道）。
  // pi 断言实装锚点（ADR-0063 I4）：@earendil-works/pi-coding-agent@1.8.0
  // dist/core/auth-storage.js:431-439（readStoredCredential 对 data[providerId] 无 type
  // 判别原样返回，catch 归 undefined）——升级 pi 时随实装版重验。
  // trim 门与 isUsableAuthCredential 的 oauth 分支同一表达式（该函数返回 boolean 无法
  // 收窄 access 类型，此处保留内联形态，两处由测试锁定同判）。
  return typeof access === 'string' && access.trim() !== '' ? { key: access, kind: 'oauth' } : undefined
}

/**
 * models.json / 实例 apiKey 是否是可用凭据（trim 后非空白的字符串）。'' 是 schema 违规值；
 * 空白串（'   '，手改文件产物）与 '' 同判——空白串不算凭据（与 F-G2-3 的 apiKeySet 收窄、
 * hasUsableInstanceApiKey 实例侧判定同一口径，三源同判据）。实现委托共享原语
 * isUsableCredentialValue（provider-catalog 单源），三源对拍测试锁定同一输入矩阵。
 */
function isUsableApiKey(apiKey: unknown): apiKey is string {
  return isUsableCredentialValue(apiKey)
}

/**
 * auth.json 条目是否有可用凭据（api_key key / oauth access 同走 trim 非空门）。
 * RX2-01 收口：此前同步存在性判定（hasSync / listIdsSync）只看条目存在
 * （hasCredentialSync / listCredentialIds），「条目存在但 key/access 空白」的手改产物
 * 在设置页判已配置/已连接、K8 门控放行，而异步解析返回 undefined（同步/异步口径分叉）。
 * 现在四种读取形态同走本判定，与 models.json / 实例源的 trim 门同一口径。
 */
function isUsableAuthCredential(credential: Credential): boolean {
  if (credential.type === 'api_key') return isUsableApiKey(credential.key)
  return typeof credential.access === 'string' && credential.access.trim() !== ''
}

/**
 * 网关值是否可用（trim 后非空白串）：空白串同视「未设置」（对齐 provider-config-helper
 * resolveCatalogDisplayFields 的既有口径——空白串不是合法网关，catalog 快照的
 * `provider.baseUrl: ""` 形态（ambient 类 provider）也不得当生效值返回）。
 */
function isUsableBaseUrl(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * 内置 catalog（generated/builtin-providers.json 编译期 import，与 provider-catalog /
 * provider-config-helper / pi-provider-store 同款先例）该 provider 的 provider 级 baseUrl。
 * 反序列化边界判型：格式异常（providers 非数组 / 条目缺形）返回 undefined 不抛。
 */
function readCatalogProviderBaseUrl(providerId: string): string | undefined {
  const providers = (builtinData as { providers?: unknown }).providers
  if (!Array.isArray(providers)) return undefined
  for (const entry of providers) {
    if (entry === null || typeof entry !== 'object') continue
    const record = entry as { id?: unknown; baseUrl?: unknown }
    if (record.id !== providerId) continue
    return isUsableBaseUrl(record.baseUrl) ? record.baseUrl : undefined
  }
  return undefined
}

function createAuthJsonSource(deps: ProviderCredentialResolverDeps): CredentialSource {
  return {
    id: 'auth.json',
    // 同步形态与异步 readKey / readRawApiKey 同走 isUsableAuthCredential（RX2-01 收口）：
    // 条目存在但 key/access 空白 = 无凭据，与「条目不存在」同判；批量清单只列凭据
    // 可用的 id（设置页行 apiKeySet / status / K8 门控与解析语义一致）。
    hasSync: (providerId) => {
      const credential = deps.authStorage.getAllSync()[providerId]
      return credential !== undefined && isUsableAuthCredential(credential)
    },
    listIdsSync: () => {
      const ids = new Set<string>()
      for (const [providerId, credential] of Object.entries(deps.authStorage.getAllSync())) {
        if (isUsableAuthCredential(credential)) ids.add(providerId)
      }
      return ids
    },
    readKey: async (providerId) => {
      const credential = await deps.authService.getCredential(providerId)
      return credential ? readAuthCredentialKey(credential) : undefined
    },
    readRawApiKey: async (providerId) => {
      const credential = await deps.authService.getCredential(providerId)
      if (!credential) return undefined
      // oauth 条目 = 高优先源存在但不可回显：返回判别结构阻止向低优先源回落（models.json
      // 的 apiKey 可能是历史残留，回显它会让用户把非生效值当成自己的 key）。
      if (credential.type !== 'api_key') return { notRevealable: true as const }
      return isUsableApiKey(credential.key) ? { key: credential.key } : undefined
    },
  }
}

/** 明文串 → readKey 出参形态（{ key, kind } 包装；unsupported 透传）。models.json 的 apiKey
 * 恒为静态密钥（kind='api_key'——oauth token 只可能来自 auth.json）。 */
function toReadKeyOutcome(
  value: string | { unsupported: UnsupportedCredentialForm },
): { key: string; kind: ProviderCredentialKind } | { unsupported: UnsupportedCredentialForm } {
  return typeof value === 'string' ? { key: value, kind: 'api_key' } : value
}

/**
 * 实例凭据第三源（provider-instances 设计；位次 2，理由见文件头 sources 声明段）。
 * 只对实例清单内的 id 生效：实例源读不到非实例 id（清单判定的结构性边界，api.md
 * 「实例源只对 kind='instance' 的 id 生效」的读侧形态）。
 * `$ENV` 展开与 models.json 源同语义（resolveCredentialValue：不执行 shell、未定义
 * env 引用返 unsupported 不降级低优先源）。
 *
 * command 形态（`!` 前缀）在实例源是**非法凭据**而非「暂不支持」：R12 只许明文与
 * `$ENV` 模板，写侧拒绝创建；读侧（手改 / 同步落盘的条目）同一不变量——同步存在性
 * 判定与批量清单都不把它算作凭据（设置页不显示已配置、不作默认模型候选、zcode 镜像
 * 不取），与 pi 侧实例桥的读侧拒绝（不注册）同一判定。回显仍返回原值，用户能在设置页
 * 看到问题字段；保存时被写侧拒绝并给出原因。
 */
function createInstancesSource(deps: ProviderCredentialResolverDeps): CredentialSource {
  return {
    id: 'instances',
    hasSync: (providerId) => deps.instances?.listSync().some(i => i.id === providerId && hasUsableInstanceApiKey(i.apiKey)) ?? false,
    listIdsSync: () => {
      // 批量形态单次读（B3 先例：N 个 provider 不做 N 次读盘）
      const ids = new Set<string>()
      for (const instance of deps.instances?.listSync() ?? []) {
        if (hasUsableInstanceApiKey(instance.apiKey)) ids.add(instance.id)
      }
      return ids
    },
    readKey: async (providerId) => {
      const apiKey = deps.instances?.listSync().find(i => i.id === providerId)?.apiKey
      return isUsableApiKey(apiKey) ? toReadKeyOutcome(resolveCredentialValue(apiKey)) : undefined
    },
    readRawApiKey: async (providerId) => {
      const apiKey = deps.instances?.listSync().find(i => i.id === providerId)?.apiKey
      return isUsableApiKey(apiKey) ? { key: apiKey } : undefined
    },
  }
}

function createModelsJsonSource(deps: ProviderCredentialResolverDeps): CredentialSource {
  return {
    id: 'models.json',
    hasSync: (providerId) => isUsableApiKey(deps.configStore.getProviderConfig(providerId)?.apiKey),
    listIdsSync: () => {
      // 批量形态单次读（B3 先例：N 个 provider 不做 N 次读盘）
      const providers = deps.configStore.readModels().providers
      const ids = new Set<string>()
      for (const [providerId, config] of Object.entries(providers)) {
        if (isUsableApiKey(config.apiKey)) ids.add(providerId)
      }
      return ids
    },
    readKey: async (providerId) => {
      const apiKey = deps.configStore.getProviderConfig(providerId)?.apiKey
      return isUsableApiKey(apiKey) ? toReadKeyOutcome(resolveCredentialValue(apiKey)) : undefined
    },
    readRawApiKey: async (providerId) => {
      const apiKey = deps.configStore.getProviderConfig(providerId)?.apiKey
      return isUsableApiKey(apiKey) ? { key: apiKey } : undefined
    },
  }
}

export class ProviderCredentialResolver implements IProviderCredentialResolver {
  /**
   * 源优先级单点声明：数组顺序即解析优先级，async 明文 / sync 布尔 / 批量 / 回显原值四种读取形态共用本数组。
   * 禁止在别处再写一遍链（这是读路径收敛的全部意义）。
   */
  private readonly sources: readonly CredentialSource[]

  /** resolveProviderBaseUrl 的 models.json 读取通道（与 sources 共享同一份 deps，懒读不缓存）。 */
  private readonly deps: ProviderCredentialResolverDeps

  constructor(deps: ProviderCredentialResolverDeps) {
    this.deps = deps
    // 源优先级单点声明（api.md 定稿）：auth.json → instances（位次 2）→ models.json。
    this.sources = [createAuthJsonSource(deps), createInstancesSource(deps), createModelsJsonSource(deps)]
  }

  hasProviderCredential(providerId: string): boolean {
    return this.sources.some((source) => source.hasSync(providerId))
  }

  listCredentialBackedProviderIds(): Set<string> {
    const ids = new Set<string>()
    for (const source of this.sources) {
      for (const id of source.listIdsSync()) ids.add(id)
    }
    return ids
  }

  async resolveProviderCredential(
    providerId: string,
  ): Promise<ResolvedProviderCredential | undefined> {
    for (const source of this.sources) {
      const outcome = await source.readKey(providerId)
      if (outcome === undefined) continue
      // 形态不支持（command / unresolved-env）：立即返回判别结构，不降级读低优先源——
      // 高优先源的显式配置错误（用户写了 !cmd / 引用未定义 env）若被低优先源静默接住，
      // 用户以为生效的凭据与实际使用的凭据背离（D 类「显示 A、实际用 B」）。报错让
      // 用户修配置比静默换源诚实。
      if ('unsupported' in outcome) return outcome
      return { key: outcome.key, source: source.id, kind: outcome.kind }
    }
    return undefined
  }

  /**
   * 回显用 api_key 原值（2026-10-18，设置页眼睛按钮）：只取 api_key 形态、不展开配置值。
   * 源优先级与 resolveProviderCredential 共用 sources 数组（单点声明，不另写一遍链）；
   * auth.json 的 oauth 条目被 readRawApiKey 结构性跳过（token 永不出协议）。
   */
  async resolveProviderApiKeyRaw(
    providerId: string,
  ): Promise<{ apiKey: string; source: CredentialSourceId } | undefined> {
    for (const source of this.sources) {
      const outcome = await source.readRawApiKey(providerId)
      if (outcome === undefined) continue
      // 高优先源是 oauth 形态：不可回显且**不回落**（回落会显示低优先源的历史残留值）
      if ('notRevealable' in outcome) return undefined
      return { apiKey: outcome.key, source: source.id }
    }
    return undefined
  }

  /**
   * provider 实际生效的 baseUrl（语义见 port 接口注释）。只读 provider 定义层
   * （2026-12-04 设计修订：实例不携带端点覆盖，同 provider 的多实例共享同一端点）：
   * ① models.json provider 级网关值（strip 归一化后仅用户显式配网关时保留，读到即用户
   *    网关实际值）→ ② 内置 catalog provider 级 baseUrl（未配网关的内置 provider 此值即
   *    pi 实际生效值——pi 行为锚点：1.0.0 dist/core/provider-composer.js
   *    `config.baseUrl ?? model.baseUrl`）→ ③ 皆无 undefined。
   * 实例 id（后缀形态）不在定义层时经 instanceOf 一跳映射到 base，再走同一两级——
   * 「Key 若从实例源命中，端点 = base 定义端点」（api.md 端点解析节修订文本）；实例只
   * 贡献指向，端点值恒来自定义层，不随实例变。
   */
  resolveProviderBaseUrl(providerId: string): string | undefined {
    const direct = this.definedBaseUrlOf(providerId)
    if (direct !== undefined) return direct
    const baseId = this.deps.instances?.listSync().find(i => i.id === providerId)?.instanceOf
    return baseId === undefined ? undefined : this.definedBaseUrlOf(baseId)
  }

  /** 定义层两级解析（models.json 网关 → 内置 catalog），同 id 直查单点。 */
  private definedBaseUrlOf(providerId: string): string | undefined {
    const gateway = this.deps.configStore.getProviderConfig(providerId)?.baseUrl
    if (isUsableBaseUrl(gateway)) return gateway
    return readCatalogProviderBaseUrl(providerId)
  }
}
