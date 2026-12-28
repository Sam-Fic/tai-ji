/**
 * ConfigService — facade for Provider/Skill/Agent/Preferences CRUD.
 *
 * Delegates Provider CRUD to IConfigStore (injected port; impl wraps pi's
 * models.json), Skill/Agent discovery to discovery.json SSOT + scanners
 * (ADR-0021 §1：强制目录 ∪ discovery 目录，按优先级合并去重).
 * Tool permissions are persisted to ~/.taiji/config.json (taiji own config).
 *
 * 重构说明（Phase 1 拆分）：本文件曾是 Config 域唯一 facade（1059 行，超 ESLint max-lines）。
 * 现已按职责拆到多个 config helper（provider / skill / agent / system-prompt / terminal /
 * app-config-store / worktree-config-helper / rename-session-config / smart-context-config，
 * 后两者与 ext-config-rmw 共享 RMW 基建自 worktree-config-helper 名实拆分迁入），本文件
 * 退化为构造 + appConfig IO + 单行委托桩，
 * 行为 / 签名 / import 路径零变化（复用 worktree-config-helper 验证的 accessors 注入模式）。
 * IConfigService 接口不动，现有测试不改动即全绿（行为零变化的证据）。
 */
import { homedir } from 'node:os'
import {
  type ProviderInfo,
  type BuiltinProviderTemplate,
  type SkillInfo,
  type AgentInfo,
  type ScannedSkillInfo,
  type ScannedAgentInfo,
  type SystemPromptConfig,
  type TerminalConfig,
  type QuotaCallRefreshConfig,
  type SourceDetectResult,
  type ProviderSource,
  type ProviderImportPreview,
  type ProviderImportResult,
  type SkillDirConfig,
  type ProviderId,
  type LlmRetryConfig,
  type RenameMode,
  type RenameStyle,
  type CodemodeEnabledResult,
  type CodemodeSetEnabledResult,
  type NetworkProxyConfig,
  type NetworkProxyStats,
  type NetworkProxyStatsRange,
  type NetworkProxyTestResult,
  type NetworkProxyValidationResult,
  type AggregationRoute,
  type ProviderInstancesCorruption,
  type DiscoveredModelDefinition,
  type ProviderModelRefreshReply,
} from '@taiji/shared'
import type { IConfigService } from '../interfaces.js'
import type { RenamePromptSnapshot } from './rename-session-config.js'
import type { IConfigStore } from './ports/config.js'
import type { AuthStorage, CredentialWriter } from './auth/auth-storage.js'
import type { DirScopes } from './skill-dir-config.js'
import { detectSources as detectSourcesImpl, previewImport as previewImportImpl, applyImport as applyImportImpl } from './migration/index.js'
import {
  getWorktreeRootDir as getWorktreeRootDirImpl,
  setWorktreeRootDir as setWorktreeRootDirImpl,
  getSetupScript as getSetupScriptImpl,
  setSetupScript as setSetupScriptImpl,
  getBareSetupScript as getBareSetupScriptImpl,
  setBareSetupScript as setBareSetupScriptImpl,
  getDefaultBaseBranch as getDefaultBaseBranchImpl,
  setDefaultBaseBranch as setDefaultBaseBranchImpl,
  type AppConfigAccessors,
} from './worktree-config-helper.js'
import {
  getAutoRenameEnabled as getAutoRenameEnabledImpl,
  setAutoRenameEnabled as setAutoRenameEnabledImpl,
  getRenameModel as getRenameModelImpl,
  setRenameModel as setRenameModelImpl,
  getRenameMode as getRenameModeImpl,
  setRenameMode as setRenameModeImpl,
  getRenamePrompt as getRenamePromptImpl,
  setRenamePrompt as setRenamePromptImpl,
  getRenameMaxLength as getRenameMaxLengthImpl,
  setRenameMaxLength as setRenameMaxLengthImpl,
} from './rename-session-config.js'
import {
  getSmartContextConfig as getSmartContextConfigImpl,
  setSmartContextEnabled as setSmartContextEnabledImpl,
  setSmartContextCompactModel as setSmartContextCompactModelImpl,
  setSmartContextThresholds as setSmartContextThresholdsImpl,
  setSmartContextExcludedModels as setSmartContextExcludedModelsImpl,
  setSmartContextAutoCompactThresholdRatio as setSmartContextAutoCompactThresholdRatioImpl,
  type SmartContextConfigSnapshot,
} from './smart-context-config.js'
import {
  getNetworkProxyConfig as getNetworkProxyConfigImpl,
  setNetworkProxyConfig as setNetworkProxyConfigImpl,
  getNetworkProxyStats as getNetworkProxyStatsImpl,
  resetNetworkProxyStats as resetNetworkProxyStatsImpl,
  testNetworkProxyConnection as testNetworkProxyConnectionImpl,
} from './network-proxy-config.js'
import { loadAppConfig as loadAppConfigImpl, saveAppConfig as saveAppConfigImpl, type SaveAppConfigResult } from './app-config-store.js'
import { isModelsStoreCorrupted as isModelsStoreCorruptedImpl } from '../infra/pi/pi-provider-store.js'
import { SETTINGS_CORRUPTED, errorCodeOf, toErrorMessage } from '../utils/errors.js'
import {
  getDefaultModel as getDefaultModelImpl,
  setDefaultModel as setDefaultModelImpl,
  listProviders as listProvidersImpl,
  listBuiltinProviders as listBuiltinProvidersImpl,
  checkEnvVars as checkEnvVarsImpl,
  getProvider as getProviderImpl,
  setProvider as setProviderImpl,
  toggleProviderEnabled as toggleProviderEnabledImpl,
  deleteProvider as deleteProviderImpl,
  removeProviderByKind as removeProviderByKindImpl,
  readAggregationRoutes as readAggregationRoutesImpl,
  type AggregationRoutesReadResult,
  type ProviderExtrasServiceDeps,
  type SetProviderInput,
  type QuotaStateCleaner,
} from './provider-config-helper.js'
import {
  createProviderInstance,
  updateProviderInstance,
  deleteProviderInstance,
  resumeInterruptedDeletes,
  setProviderInstanceEnabled,
  type InterruptedDeleteResumeReport,
  type ProviderInstancesServiceDeps,
  type CreateProviderInstanceInput,
  type UpdateProviderInstanceInput,
  type SetProviderInstanceEnabledResult,
} from './provider-instances-service.js'
import { instanceIdOccupiedError, instanceStoreDegradedError, runAsGenericProviderWrite } from './provider-instances-store.js'
import {
  refreshProviderCatalogs as refreshProviderCatalogsImpl,
  type CatalogRefreshResult,
} from './provider-catalog-refresh.js'
import { syncRemoteProviderModels } from './remote-config/remote-provider-sync.js'
import { refreshDiscoveryTemplateCache, syncCatalogDiscovery, type DiscoveryModelEntry } from './provider-catalog-discovery.js'
import { refreshSingleProviderModels, readDiscoveryCheckedAtMap } from './provider-model-refresh.js'
import { OPENDESIGN_DISCOVERY } from '@taiji/shared/provider-catalog-discovery'
// G-extra 存量刷新：附加段 provider 的 models.json 实例 → 快照模板（⊕ 域 5 远程补丁）同步
// （无新定时器，挂在 refreshRemoteProviders 的既有两个触发点上）。
import { syncBuiltinProviderModels } from './provider-extra-model-sync.js'
import {
  DOMAIN as PROVIDER_METADATA_DOMAIN,
  isProviderModelMetadataConfig,
} from './remote-config/remote-provider-metadata.js'
import { refreshRemoteConfig } from './remote-config/remote-config-fetch.js'
import { syncRetryRulesRemote } from './remote-config/remote-retry-rules.js'
import { isQuotaFetchersRemoteConfig } from './quota-providers/index.js'
import {
  loadSkills as loadSkillsImpl,
  saveSkills as saveSkillsImpl,
  upsertSkill as upsertSkillImpl,
  deleteSkill as deleteSkillImpl,
  scanSkills as scanSkillsImpl,
} from './skill-config-helper.js'
import {
  loadAgents as loadAgentsImpl,
  saveAgents as saveAgentsImpl,
  upsertAgent as upsertAgentImpl,
  deleteAgent as deleteAgentImpl,
  scanAgents as scanAgentsImpl,
} from './agent-config-helper.js'
import {
  getSystemPromptConfig as getSystemPromptConfigImpl,
  setSystemPromptConfig as setSystemPromptConfigImpl,
  getReplaceSystemPrompt as getReplaceSystemPromptImpl,
} from './system-prompt-config-helper.js'
import {
  getTerminalConfig as getTerminalConfigImpl,
  setTerminalConfig as setTerminalConfigImpl,
} from './terminal-config-helper.js'
import {
  getQuotaCallRefreshConfig as getQuotaCallRefreshConfigImpl,
  setQuotaCallRefreshConfig as setQuotaCallRefreshConfigImpl,
} from './quota-call-refresh-config-helper.js'
import type { ILlmRetrySettings, LlmRetryConfigSnapshot } from './ports/llm-retry-settings.js'
import type { ICodemodeSettings } from './ports/codemode-settings.js'
import type { IProviderCredentialResolver } from './ports/provider-credential-resolver.js'

// ── Service ─────────────────────────────────────────────────────

export class ConfigService implements IConfigService {
  constructor(
    private projectRoot: string,
    private configStore: IConfigStore,
    /**
     * auth.json 存储读取/清理能力（OAuth 路径 B）。
     * 不含 'set'——写入唯一经 credentialWriter（A1-4 收尾）：
     * I9 清理①：setProvider 保存 apiKey 时清 auth.json oauth 凭据（both provider 切换凭据源）；
     * I8：deleteProvider 时同步清 auth.json（防 OAuth token 永久残留）。
     * 可选注入：未注入时两处清理 no-op（测试/无 OAuth 场景）。
     */
    private authStorage?: Pick<AuthStorage, 'remove' | 'hasOAuth' | 'hasOAuthSync' | 'hasCredentialSync' | 'listCredentialIds'>,
    /**
     * providers.json 存储全量能力（A1-5 写侧切换 + A1-3 读源切换 + scoped-model + 删除链）：
     * 写 setProvider 的 authMethod；listProviders 聚合读 authMethod/quota/modelStates（双读
     * 回退：providers.json 优先 + models.json 旧寄生字段兜底）；getScopedModelsSync/
     * modifyScopedModels 支撑顶层 scopedModels 读写；deleteProvider / removeProviderByKind
     * 删除链清 extras 与 scoped 残留（M5-05「清残留」不变式）。
     * 可选注入：未注入时 authMethod 丢弃 + warn（宁丢不写错位），聚合层 extras 恒空
     * （authMethod 退回推断、quota undefined），删除链 extras 清理 no-op，生产恒注入。
     * 能力分域见 provider-config-helper.ts 的 ProviderExtras* 类型注释。
     */
    private providerExtrasStore?: ProviderExtrasServiceDeps,
    /**
     * LLM 重试配置域 port（pi settings.json 的 retry 字段，设计 llm-retry-settings §3.4）。
     * infra 实现 PiRetrySettings 在组合根注入。可选注入：未注入时 get/set 抛错
     * （生产恒注入；既有测试不关心 retry 域可不传）。
     */
    private llmRetrySettings?: ILlmRetrySettings,
    /**
     * Provider 凭据解析唯一通道（D3 收尾，链 5 消费点）：listProviders 的凭据判定经其批量
     * sync 版单次取（auth.json ∪ models.json）。M2fg 删降级后无回退——生产恒注入；参数保持
     * 可选只为不强迫与 provider 无关的测试构造点（terminal-config / streaming-idle 等 46 处）
     * 注入替身，listProviders / toggleProviderEnabled / removeProviderByKind 消费点经
     * resolver() 访问器显式检查锁定恒注入前提（少参构造 + 调这三法 = 带恢复指引的 Error，
     * 属测试构造错误；不用 `!` 断言——那会把 undefined 静默传进必参，深处 TypeError 才暴露）。
     */
    private providerCredentialResolver?: IProviderCredentialResolver,
    /**
     * quota 副产物清理（D12/改动 5）：provider 删除链清 secrets/<pid>-{cookie,apikey}.txt
     * 明文 + 内存失败/节流标记 + 额度缓存条目。只在 extras 条目确认清除后执行（排序约束，
     * 防幽灵标记，见 provider-config-helper.cleanDeleteTail）。
     * 可选注入：未注入时该步 no-op（测试场景），生产恒注入——组合根经 setQuotaStateCleaner
     * 后置回填（QuotaService 依赖 ConfigService，构造期拿不到）。
     */
    private quotaStateCleaner?: QuotaStateCleaner,
    /**
     * codemode 开关域 port（pi settings.json 的 defaultTools 字段，codemode 设计 D1/A1）。
     * 实现 PiCodemodeSettings（infra 层，PiRetrySettings 同款分层）在组合根注入。可选注入：未注入时 get/set 抛错
     * （生产恒注入；既有测试不关心 codemode 域可不传，同 llmRetrySettings 形态）。
     */
    private codemodeSettings?: ICodemodeSettings,
    /**
     * provider-instances.json 唯一读写者（provider-instances 设计）。可选注入：未注入时
     * 实例四 RPC 抛错（生产恒注入；同 resolver() 访问器先例——少参构造 + 调实例方法 =
     * 构造错误，报错指向恢复动作）；listProviders / isInstancesStoreCorrupted 未注入时
     * 降级零实例行 / false（向后兼容，与「未注入 = 零实例」的 listProviders 契约一致）。
     * runIfIdNotInstance（setProvider 的 models.json 落盘点前的锁内占用裁决）缺省 = 该落盘点
     * 不设防，与未注入实例 store 同一降级（只服务只读替身；生产注入的 ProviderInstancesStore
     * 恒有）。凭据写通道的守卫不在此参数上——它在写通道自身（guardCredentialWriter）。
     * corruptionSync（降级态定位信息）缺省 = 帧里只有 instancesCorrupted 布尔标记、设置页
     * 回落不带定位的通用文案（同一类只读替身）。
     */
    private providerInstancesStore?: ProviderInstancesServiceDeps['store'] & {
      isCorruptedSync(): boolean
      corruptionSync?(): ProviderInstancesCorruption | null
      runIfIdNotInstance?<T>(providerId: string, write: () => Promise<T>): Promise<T>
    },
  ) {}

  /**
   * auth.json 凭据写通道（A1-4 收尾）：setProvider 的 catalog apiKey 写入与
   * applyImportProviders 的凭据导入经此（AuthService.saveCredential），不再直接
   * 持有 authStorage.set。setter 注入：AuthService 依赖 configService
   * （listBuiltinProviders 取 oauthConfig），组合根在 AuthService 构造后回填——
   * 回填前无 RPC 处理（server.start 在全部装配后），无窗口期风险。
   * 未注入时 catalog apiKey 丢弃（宁丢不写错位，生产恒注入）。
   * 实例占用守卫在写通道自身：组合根经 guardCredentialWriter 包装一次后交给 AuthService，
   * 本类各消费点拿到的都是已带守卫的同一对象——落盘前在实例文件写锁内裁决 id 是否已被
   * 实例占用（占用或实例文件降级即拒绝、零落盘），不在本类逐消费点各包一层。
   */
  private credentialWriter?: CredentialWriter

  setCredentialWriter(writer: CredentialWriter): void {
    this.credentialWriter = writer
  }

  /**
   * quota 副产物清理回填（D12/改动 5）：QuotaService 依赖 ConfigService（providerExists /
   * readExtrasWithFallback），构造在 configService 之后——组合根在 quotaService 构造后回填
   * （先例 setCredentialWriter）；回填前无 RPC 处理（server.start 在全部装配后），无窗口期。
   * 未注入时删除链的 quota 清理 no-op（可选注入语义）——漏回填不会编译报错而是静默失效。
   */
  setQuotaStateCleaner(cleaner: QuotaStateCleaner): void {
    this.quotaStateCleaner = cleaner
  }

  // ── Provider CRUD（委托 provider-config-helper）─────────────────

  /**
   * resolver 显式检查访问器：可选构造参数 + 消费点统一断言。与 provider 无关的构造点
   * （skill-registry 局部实例只调 loadSkills 等）不经此路径不受影响；调到 provider 三方法
   * 而未注入 = 构造错误，报错指向恢复动作（注入 resolver / 改用 provider 无关实例），
   * 不做 `!` 断言把 undefined 静默传进必参。
   */
  private resolver(): IProviderCredentialResolver {
    if (!this.providerCredentialResolver) {
      throw new Error(
        '[config-service] providerCredentialResolver 未注入：listProviders / toggleProviderEnabled / removeProviderByKind 需要凭据解析唯一通道（D3）。恢复：在组合根构造 ConfigService 时注入 resolver；若调用点与 provider 无关，改用不触这三法的实例',
      )
    }
    return this.providerCredentialResolver
  }

  getDefaultModel(): { provider: ProviderId; modelId: string } | null {
    return getDefaultModelImpl(this.configStore)
  }

  setDefaultModel(provider: ProviderId, modelId: string): void {
    setDefaultModelImpl(this.configStore, provider, modelId)
  }

  listProviders(): ProviderInfo[] {
    // 显式检查 = 恒注入前提（组合根 index.ts 装配序测试锁定；M2fg 删降级后无回退）
    const rows = listProvidersImpl(this.configStore, this.authStorage, this.providerExtrasStore, this.resolver(), this.providerInstancesStore)
    // 模型列表最后成功拉取时间：来自 discovery state 文件 checkedAt 唯一真值源，失败/未拉过不附键
    const refreshedAtMap = readDiscoveryCheckedAtMap()
    return rows.map(row => refreshedAtMap[row.id] !== undefined
      ? { ...row, modelCatalogRefreshedAt: refreshedAtMap[row.id] }
      : row)
  }

  /**
   * 手动刷新的实例通道（provider-instances 域：实例读取与 discoveredModels 写入）。
   * 与 models 通道分体装配——pi-files-hygiene L1/L2 防线按函数粒度断言「实例读取与
   * pi 文件写入入口不同单元」，本方法只触实例域、零 pi 文件写入入口。
   */
  private manualRefreshInstanceChannels() {
    return {
      getInstance: (id: string) => this.providerInstancesStore?.getSync(id),
      writeInstanceDiscoveredModels: async (id: string, models: DiscoveredModelDefinition[]) =>
        this.providerInstancesStore ? this.providerInstancesStore.update(id, { discoveredModels: models }) : false,
    }
  }

  /**
   * 手动刷新的 models.json 通道（非实例行的 override 写链，经 setProvider 既有三道实例
   * 防线落盘）。本方法零实例读取证据——防线要拦的「同一函数既读实例又写 pi 文件」形态
   * 由分体装配结构性排除。
   */
  private manualRefreshModelsChannels() {
    return {
      getModelsJsonConfig: (id: string) => {
        const cfg = this.configStore.getProviderConfig(id)
        return cfg ? { api: cfg.api, models: cfg.models } : undefined
      },
      writeModelsJsonModels: (id: string, models: DiscoveryModelEntry[]) => this.setProvider(id, { models }),
      resolveCredential: (id: string) => this.resolver().resolveProviderCredential(id),
      resolveBaseUrl: (id: string) => this.resolver().resolveProviderBaseUrl(id),
    }
  }

  /**
   * 手动强制刷新单个 provider（行 id，含实例 id）的官网 /models 模型列表。
   * 绕过 checkedAt 节流；成功落盘并记录时间戳后返回真值 modelCount，失败保留旧数据与旧时间戳。
   */
  async refreshProviderModels(providerId: string): Promise<ProviderModelRefreshReply> {
    const core = await refreshSingleProviderModels({
      ...this.manualRefreshInstanceChannels(),
      ...this.manualRefreshModelsChannels(),
    }, providerId)

    const current = this.listProviders().find(p => p.id === providerId)
    const lastRefreshAt = current?.modelCatalogRefreshedAt ?? core.lastRefreshAt
    const reply = {
      providerId,
      modelCount: current?.models.length ?? 0,
      addedCount: core.addedCount,
      addedIds: core.addedIds,
      ...(lastRefreshAt !== undefined ? { lastRefreshAt } : {}),
    }
    if (!core.success) {
      return { ...reply, success: false, addedCount: 0, addedIds: [], error: core.error ?? '模型列表刷新失败' }
    }
    return { ...reply, success: true }
  }

  /**
   * 远程模型目录按需刷新（settings-provider 页进入时触发）。
   * 刷新范围 = 当前聚合列表内的 catalog provider（有凭据/已配置的才会出现在列表里）。
   * 完成后调用方（settings-message-handler）负责 reply + broadcastProviderList。
   */
  async refreshProviderCatalogs(): Promise<CatalogRefreshResult> {
    const catalogIds = this.listProviders()
      .filter(p => p.kind === 'catalog')
      .map(p => p.id)
    return refreshProviderCatalogsImpl(catalogIds)
  }

  /**
   * taiji 远程配置拉取 + 三个域同步（remote-config 域 1 provider 清单 + 域 2 quota-fetchers +
   * 域 3 retry-rules，checkedAt 节流在 fetch 层内建）。触发点：进设置 Provider 页
   * （handleRefreshProviderCatalogs 顺带）+ runtime 启动延迟（组合根）。
   *
   * 域 2（quota-fetchers）只有读侧消费方（quota-providers/index.ts 的 loadRemoteConfig），
   * 拉取结果无需任何下游动作——落盘缓存即生效，读侧下次调用自然吃到新数据。故本方法只
   * 负责触发拉取，不消费其 outcome（失败沿用 fetch 层内建 fail-safe 链：回退缓存/基线 +
   * warn，无需额外 try/catch）。
   *
   * 域 3（retry-rules，subagent-observability §3.3.12）消费方在 pi 孙进程 extension
   * （ext-config 文件读侧）——缓存落盘不直达，syncRetryRulesRemote 每次同步无条件
   * 重算并落盘 effectiveRules 派生段（编译期基线 ⊕ 可用远程覆盖 ⊕ 现有 customRules），
   * 与远程命中 / ext-config 文件在场均无关：幂等写、单写方纪律；extension startupConfig
   * 在启动早期建的占位文件（空 effectiveRules）由此被覆盖，基线规则默认生效。
   *
   * 返回实际发生模型合并写盘的 provider 列表供调用方决定是否广播（空 = 拉取失败/无变化/
   * 无同步对象，fail-safe 链内建在 sync 层）。
   */
  async refreshRemoteProviders(): Promise<{ updatedProviders: string[] }> {
    // 两条同步的 models 写路径经 setProvider 入口（与 UI 保存同一通道）：入口快检 + 在途登记 +
    // 落盘前的占用裁决——id 已被实例占用即以 instance_id_occupied 中止本次刷新（两个触发点
    // 都按既有 best-effort 降级 warn 留痕），不往 models.json 写遮蔽实例的同 id 条目。
    const setProvider = (providerId: string, data: SetProviderInput): ReturnType<ConfigService['setProvider']> =>
      this.setProvider(providerId, data)
    const result = await syncRemoteProviderModels({
      configStore: this.configStore,
      extrasStore: this.providerExtrasStore,
      setProvider,
    })
    // 域 2 拉取（与域 1 同触发点；await 保证启动/进页路径在返回前完成落盘，读侧立即可见）
    await refreshRemoteConfig('quota-fetchers', isQuotaFetchersRemoteConfig)
    // 域 3 拉取 + 生效落盘（同触发点；syncRetryRulesRemote 无条件重算落盘——ext-config
    // 缺席即补写基线，不跳过；fail-safe 链内建在拉取层）
    await syncRetryRulesRemote()
    // 域 5 拉取：附加段 provider 模型元数据补丁（免发版修 reasoning / thinkingLevelMap /
    // compat / contextWindow / maxTokens / cost）。必须在下面的实例同步**之前**落写——
    // 同步读侧走 loadRemoteConfig 纯缓存，晚拉一拍会让本次写入用上一轮补丁。
    await refreshRemoteConfig(PROVIDER_METADATA_DOMAIN, isProviderModelMetadataConfig)
    // builtin provider 实例模型模板同步：taijiExtra（如 opendesign）以快照模板 ⊕ 域 5 补丁全量
    // 播种/维护 models.json（不在 pi 上游 catalog，models.json 是唯一执行来源）；非 taijiExtra
    // 的 catalog provider 的 models.json 是 override 层——只物化域 5 补丁覆盖的 id（含 removeModels
    // 移除项），无补丁零物化零写盘，保持 override-only 边界不与快照收录退位反向争写。
    // 同 id 覆盖对锁定条目（userLocked===true）豁免。
    const extraSync = await syncBuiltinProviderModels({
      configStore: this.configStore,
      extrasStore: this.providerExtrasStore,
      setProvider,
    })
    // 官网目录直拉（进设置 Provider 页 / 启动 30s 同批触发；按 provider 维度 checkedAt 1h 节流）：
    // 生效 baseUrl 与凭据均经 resolver 唯一通道（C-proc-14）；只拉 kind==='api_key' 凭据；
    // 新 id 追加带持久 discoveredFromCatalog 来源标记，退位只删带标记且未锁的非附加段条目。
    const discoverySync = await syncCatalogDiscovery({
      configStore: this.configStore,
      setProvider,
      resolveCredential: providerId => this.resolver().resolveProviderCredential(providerId),
      resolveBaseUrl: providerId => this.resolver().resolveProviderBaseUrl(providerId),
    }).catch(e => {
      console.warn(
        '[config-service] catalog discovery sync failed (untouched):',
        e instanceof Error ? e.message : String(e),
      )
      return { updatedProviders: [] as string[] }
    })
    // opendesign 免 key 模板发现缓存（展示层第三路数据源）：best-effort 刷新，缓存 providers
    // 内容变化时把 opendesign 并入 updatedProviders，驱动既有 broadcastProviderList 广播闭环。
    const templateRefresh = await refreshDiscoveryTemplateCache().catch(e => {
      console.warn(
        '[config-service] discovery template cache refresh failed:',
        e instanceof Error ? e.message : String(e),
      )
      return { changed: false }
    })
    return {
      updatedProviders: [
        ...new Set([
          ...result.updatedProviders,
          ...extraSync.updatedProviders,
          ...discoverySync.updatedProviders,
          ...(templateRefresh.changed ? [OPENDESIGN_DISCOVERY.providerId] : []),
        ]),
      ],
    }
  }

  listBuiltinProviders(): BuiltinProviderTemplate[] {
    return listBuiltinProvidersImpl()
  }

  checkEnvVars(names: string[]): Record<string, boolean> {
    return checkEnvVarsImpl(names)
  }

  /**
   * 通用 provider 写通道的实例 id 守卫（provider-instances 开关表 R8/R9 的写侧防线）：
   * id 已被实例占用时拒绝——通用通道按 id 往 auth.json / models.json 写同 id 条目，pi 侧
   * stored 凭据优先于实例注册参数，实例文件里的原 key 会静默失效而列表仍显示该实例
   * 已连接。实例字段改走 updateProviderInstance。未注入实例 store = 不设防（与
   * listProviders「未注入 = 零实例」的降级一致；生产恒注入）。
   * 实例文件降级（损坏 / 不可读）同样拒绝，且拒绝在一切写入之前：降级读把实例清单读成
   * 空，证明不了 id 未被占用；等到落盘点的锁内裁决再拒，凭据 / providers.json 已写了一半。
   * 这是入口快检（省掉一次无谓的装配）；权威判定在落盘前——凭据写通道与 models.json 落盘点
   * 经 runIfIdNotInstance 在实例文件写锁内再裁一次（快检通过后实例创建仍可插入）。
   */
  private assertNotInstanceId(providerId: string): void {
    const instancesStore = this.providerInstancesStore
    if (!instancesStore) return
    if (instancesStore.isCorruptedSync()) {
      throw instanceStoreDegradedError(instancesStore.corruptionSync?.() ?? null)
    }
    if (!instancesStore.getSync(providerId)) return
    throw instanceIdOccupiedError(providerId)
  }

  /**
   * 通用 provider 保存（UI 保存 / 远程清单同步 / 附加段模型同步的共同入口）。实例占用的
   * 三道防线（开关表 R8「占用是双向的」）：入口快检（assertNotInstanceId）→ 在途登记
   *（runAsGenericProviderWrite：保存进行中，创建实例把目标 id 视为已占用、顺延到下一序号）
   * → 落盘前的锁内裁决（凭据写通道自带；models.json 落盘点 = 第 7 参，创建先落则本次保存
   * 以 instance_id_occupied 拒绝）。未注入实例 store = 三道都不设防（与入口快检的降级一致）。
   */
  async setProvider(providerId: string, data: SetProviderInput): Promise<{ newDefault?: { provider: ProviderId; modelId: string }; quotaAutoEnabled?: boolean }> {
    this.assertNotInstanceId(providerId)
    const runIfIdNotInstance = this.providerInstancesStore?.runIfIdNotInstance?.bind(this.providerInstancesStore)
    return runAsGenericProviderWrite(providerId, () =>
      setProviderImpl(this.configStore, this.authStorage, this.providerExtrasStore, this.credentialWriter, providerId, data, runIfIdNotInstance))
  }

  toggleProviderEnabled(providerId: string, enabled: boolean): { newDefault?: { provider: ProviderId; modelId: string } } {
    return toggleProviderEnabledImpl(this.configStore, this.authStorage, this.providerExtrasStore, this.resolver(), providerId, enabled, this.providerInstancesStore)
  }

  async deleteProvider(providerId: string): Promise<{ removed: boolean; newDefault?: { provider: ProviderId; modelId: string } }> {
    return deleteProviderImpl(this.configStore, this.authStorage, this.providerExtrasStore, providerId, this.quotaStateCleaner)
  }

  async removeProviderByKind(providerId: string, kind: 'catalog' | 'custom'): Promise<{ removed: boolean; newDefault?: { provider: ProviderId; modelId: string } }> {
    return removeProviderByKindImpl(this.configStore, this.authStorage, this.providerExtrasStore, this.resolver(), providerId, kind, this.quotaStateCleaner)
  }

  // ── Provider 实例（provider-instances 设计，委托 provider-instances-service）────

  /** 实例 store 显式检查访问器（同 resolver() 先例：生产恒注入前提，消费点统一断言）。 */
  private instancesStore(): ProviderInstancesServiceDeps['store'] & { isCorruptedSync(): boolean } {
    if (!this.providerInstancesStore) {
      throw new Error(
        '[config-service] providerInstancesStore 未注入：实例 CRUD 需要实例存储唯一读写者（provider-instances 设计）。恢复：在组合根构造 ConfigService 时注入 ProviderInstancesStore；若调用点与实例无关，改用不触实例方法的实例',
      )
    }
    return this.providerInstancesStore
  }

  /** 实例编排依赖装配（生产组合根单例同源注入；测试构造点按需替换）。 */
  private instancesDeps(): ProviderInstancesServiceDeps {
    return {
      store: this.instancesStore(),
      configStore: this.configStore,
      authStorage: this.authStorage,
      extrasStore: this.providerExtrasStore,
      credentialResolver: this.resolver(),
      quotaStateCleaner: this.quotaStateCleaner,
    }
  }

  async createProviderInstance(input: CreateProviderInstanceInput): Promise<{ ok: true; id: string } | { ok: false; code: string; reason: string }> {
    return createProviderInstance(this.instancesDeps(), input)
  }

  async updateProviderInstance(providerId: string, patch: UpdateProviderInstanceInput): Promise<{ ok: true; id: string } | { ok: false; code: string; reason: string }> {
    return updateProviderInstance(this.instancesDeps(), providerId, patch)
  }

  async deleteProviderInstance(providerId: string): Promise<{ removed: boolean; newDefault?: { provider: ProviderId; modelId: string } }> {
    return deleteProviderInstance(this.instancesDeps(), providerId)
  }

  async setProviderInstanceEnabled(providerId: string, enabled: boolean): Promise<SetProviderInstanceEnabledResult> {
    return setProviderInstanceEnabled(this.instancesDeps(), providerId, enabled)
  }

  isInstancesStoreCorrupted(): boolean {
    return this.providerInstancesStore?.isCorruptedSync() ?? false
  }

  /**
   * 实例文件降级态的定位信息（config.providers 帧 instancesCorruption；设置页损坏提示据此
   * 给出文件路径、原因与恢复指引）。正常态 / 未注入实例 store = null。
   */
  instancesStoreCorruption(): ProviderInstancesCorruption | null {
    return this.providerInstancesStore?.corruptionSync?.() ?? null
  }

  /**
   * 启动期续删上次中断的实例删除（provider-instances 设计「删除中断」）：组合根在 listen 后的
   * 启动后台序列里调用（与其它启动期回收同一家族时点；ADR-0190 不轮询）。单条失败不上抛，
   * 留在回执的 pending 里（登记保留在恢复记录，下次启动再试）。
   */
  resumeInterruptedInstanceDeletes(): Promise<InterruptedDeleteResumeReport> {
    return resumeInterruptedDeletes(this.instancesDeps())
  }

  getProvider(providerId: string): { apiKey?: string; name?: string; type?: string; baseUrl?: string; models?: unknown[]; enabled?: boolean } | undefined {
    return getProviderImpl(this.configStore, providerId)
  }

  /**
   * models.json 是否处于损坏降级态（M4/RT-3#4）：原位文件已被隔离移走、providers
   * 读回空骨架、真实数据在 .corrupt 副本。随 config.providers RPC 下发 UI（字段名
   * corrupted，与 system-prompt / terminal 一致）。直访 pi-provider-store 与
   * quota-service / provider-importer 的 provider 级直访先例同模式（模块级单例存储）。
   */
  isModelsStoreCorrupted(): boolean {
    return isModelsStoreCorruptedImpl()
  }

  // ── Tool permissions (persisted to ~/.taiji/config.json) ───

  getPiAgentDir(): string {
    return this.configStore.getPiAgentDir()
  }

  getConfigDir(): string {
    return this.configStore.getConfigDir()
  }

  private loadAppConfig(): Record<string, unknown> {
    return loadAppConfigImpl(this.configStore.getConfigDir())
  }

  private saveAppConfig(config: Record<string, unknown>): SaveAppConfigResult {
    return saveAppConfigImpl(this.configStore.getConfigDir(), config)
  }

  updateToolPermissions(permissions: Record<string, string>): SaveAppConfigResult {
    const config = this.loadAppConfig()
    config['toolPermissions'] = permissions
    return this.saveAppConfig(config)
  }

  // ── Worktree / rename-session / smart-context config ──────────────
  // worktree 偏好委托 worktree-config-helper；auto-rename/rename 委托 rename-session-config；
  // smart-context 委托 smart-context-config（P1-7 名实拆分后各归其位）。
  // loadAppConfig / saveAppConfig 仍为 private，通过 appConfig() 暴露 accessors 注入。

  private appConfig(): AppConfigAccessors {
    return {
      load: () => this.loadAppConfig(),
      save: c => this.saveAppConfig(c),
    }
  }

  getWorktreeRootDir(): string {
    return getWorktreeRootDirImpl(this.appConfig())
  }

  setWorktreeRootDir(dir: string): SaveAppConfigResult {
    return setWorktreeRootDirImpl(this.appConfig(), dir)
  }

  getSetupScript(): string {
    return getSetupScriptImpl(this.appConfig())
  }

  setSetupScript(script: string): SaveAppConfigResult {
    return setSetupScriptImpl(this.appConfig(), script)
  }

  getBareSetupScript(): string {
    return getBareSetupScriptImpl(this.appConfig())
  }

  setBareSetupScript(script: string): SaveAppConfigResult {
    return setBareSetupScriptImpl(this.appConfig(), script)
  }

  getDefaultBaseBranch(): string {
    return getDefaultBaseBranchImpl(this.appConfig())
  }

  setDefaultBaseBranch(baseBranch: string): SaveAppConfigResult {
    return setDefaultBaseBranchImpl(this.appConfig(), baseBranch)
  }

  /** 读取 auto-rename 开关（标志文件存在=开，默认 false）。不经 appConfig（独立标志文件，非 config.json 字段）。 */
  getAutoRenameEnabled(): boolean {
    return getAutoRenameEnabledImpl()
  }

  /** 设置 auto-rename 开关（true 创建标志文件 / false 删除）。 */
  setAutoRenameEnabled(enabled: boolean): void {
    setAutoRenameEnabledImpl(enabled)
  }

  /** 读取 rename 标题生成模型（"provider/modelId"，未设置 = 空串；extension 配置文件，非 config.json 字段）。 */
  getRenameModel(): string {
    return getRenameModelImpl()
  }

  /** 设置 rename 标题生成模型（读改写 extension 配置文件的 model 字段，保留其他字段）。 */
  setRenameModel(model: string): void {
    setRenameModelImpl(model)
  }

  /** 读取 rename 触发模式（first-prompt/first-stop/agent-tool；extension 配置文件，缺失/非法回默认 first-stop）。 */
  getRenameMode(): RenameMode {
    return getRenameModeImpl()
  }

  /** 设置 rename 触发模式（读改写 extension 配置文件的 mode 字段，非法值归一默认，保留其他字段）。 */
  setRenameMode(mode: RenameMode): void {
    setRenameModeImpl(mode)
  }

  /** 读取 rename 标题提示词快照（style + 自定义指令 + corrupted；extension 配置文件，字段非法回退默认）。 */
  getRenamePrompt(): RenamePromptSnapshot {
    return getRenamePromptImpl()
  }

  /** 设置 rename 标题提示词（合并覆盖 style + customInstruction 两字段，单次原子 RMW；非法值归一，返回生效值）。 */
  setRenamePrompt(style: RenameStyle, instruction: string): RenamePromptSnapshot {
    return setRenamePromptImpl(style, instruction)
  }

  /** 读取标题最大长度（extension 配置文件 maxTitleLength，缺失/非法回默认 50）。 */
  getRenameMaxLength(): number {
    return getRenameMaxLengthImpl()
  }

  /** 设置标题最大长度（读改写 maxTitleLength 字段；非法值归一默认 50）。 */
  setRenameMaxLength(maxLength: number): void {
    setRenameMaxLengthImpl(maxLength)
  }

  /** 读取智能上下文压缩配置快照（extension 配置文件，字段非法回退默认值）。 */
  getSmartContextConfig(): SmartContextConfigSnapshot {
    return getSmartContextConfigImpl()
  }

  /** 设置智能上下文压缩开关（读改写 extension 配置文件的 enabled 字段，保留其他字段）。 */
  setSmartContextEnabled(enabled: boolean): void {
    setSmartContextEnabledImpl(enabled)
  }

  /** 设置压缩模型（读改写 compactModel 字段；空串 = 跟随当前会话模型）。 */
  setSmartContextCompactModel(model: string): void {
    setSmartContextCompactModelImpl(model)
  }

  /** 设置 3 档提醒阈值（token 绝对数；clamp 升序 3 档，空回退默认）。 */
  setSmartContextThresholds(thresholds: number[]): void {
    setSmartContextThresholdsImpl(thresholds)
  }

  /** 设置排除模型列表（过滤无 "/" 条目去重后写入 excludedModels 字段）。 */
  setSmartContextExcludedModels(models: string[]): void {
    setSmartContextExcludedModelsImpl(models)
  }

  /** 设置后台压缩触发线（读改写 autoCompactThresholdRatio 字段；非有限数归默认 0.9、有限数钳制 [0,1]）。 */
  setSmartContextAutoCompactThresholdRatio(ratio: number): void {
    setSmartContextAutoCompactThresholdRatioImpl(ratio)
  }

  // ── LLM 网络代理配置（llm-network-proxy 设计，单行委托 network-proxy-config）──
  // 独立 ext-config 文件（写入 0600）+ stats 读聚合 + 测试连接两段探测，逻辑在域模块内。

  /** 读取网络代理配置快照（文件缺失/坏 JSON/字段非法回默认值）。 */
  getNetworkProxyConfig(): NetworkProxyConfig {
    return getNetworkProxyConfigImpl()
  }

  /** 写入网络代理配置（校验失败返回错误清单不落盘；成功持锁 RMW 覆盖四字段，mode 0o600）。 */
  setNetworkProxyConfig(config: NetworkProxyConfig): NetworkProxyValidationResult {
    return setNetworkProxyConfigImpl(config)
  }

  /** 测试连接两段探测（TCP 连代理 + 规则非空时经代理探规则首条主机名 443）。 */
  testNetworkProxyConnection(config: NetworkProxyConfig): Promise<NetworkProxyTestResult> {
    return testNetworkProxyConnectionImpl(config)
  }

  /** 读取请求统计（按时间范围聚合；all 档超限截断时附 truncatedNote）。 */
  getNetworkProxyStats(range: NetworkProxyStatsRange): { stats: NetworkProxyStats[]; truncatedNote?: string } {
    return getNetworkProxyStatsImpl(range)
  }

  /** 追加重置水位行（读侧只累计最后一个水位之后的行，效果 = 清零）。 */
  resetNetworkProxyStats(): void {
    resetNetworkProxyStatsImpl()
  }

  // ── Scoped Models（委托 provider-extras-store）──

  /**
   * 显式检查 = 恒注入前提（组合根 index.ts 恒注入；构造参数非后置回填，无窗口期）。
   * 三个消费点（model-service / provider-message-handler / message-broker）全经组合根
   * 实例；与 provider 无关的局部实例（skill-registry）不触此法。静默返回 [] 会把
   * 「装配错误」伪装成「白名单为空」的合法状态广播出去，与 write 侧 modifyScopedModels
   * 的抛错语义也不对称——未注入即构造错误，报错指向恢复动作（同 resolver() 模式）。
   */
  getScopedModels(): string[] {
    if (!this.providerExtrasStore) {
      throw new Error(
        '[config-service] providerExtrasStore 未注入：getScopedModels 需要 providers.json 存储能力（scoped models 读）。恢复：在组合根构造 ConfigService 时注入 providerExtrasStore；若调用点与 provider 无关，改用不触此法的实例',
      )
    }
    return this.providerExtrasStore.getScopedModelsSync()
  }

  async modifyScopedModels(fn: (current: string[]) => string[]): Promise<string[]> {
    if (!this.providerExtrasStore) {
      throw new Error('[config-service] providerExtrasStore not available (scoped models write)')
    }
    return this.providerExtrasStore.modifyScopedModels(fn)
  }

  // ── Aggregation routes（模型路由域，provider-aggregation U9——与 Scoped Models 同为
  //    providers.json 顶层域，暴露形态对称）──

  /**
   * routes 域读取（U1 读取入口转发：routes/scopedModels/悬空端点/失效引用/隔离呈报一次带出）。
   * 恒注入前提检查同 getScopedModels（providerExtrasStore 缺席 = 构造错误，fail-fast 指向恢复动作）。
   */
  readAggregationRoutes(): AggregationRoutesReadResult {
    if (!this.providerExtrasStore) {
      throw new Error(
        '[config-service] providerExtrasStore 未注入：readAggregationRoutes 需要 providers.json 存储能力（routes 读）。恢复：在组合根构造 ConfigService 时注入 providerExtrasStore；若调用点与 provider 无关，改用不触此法的实例',
      )
    }
    return readAggregationRoutesImpl(this.configStore, this.providerExtrasStore, { authStorage: this.authStorage })
  }

  /** routes 域 RMW（锁内重读 → fn(current) → 原子写回；aggregation.saveRoute/deleteRoute 写入口）。 */
  async modifyAggregationRoutes(fn: (current: AggregationRoute[]) => AggregationRoute[]): Promise<AggregationRoute[]> {
    if (!this.providerExtrasStore) {
      throw new Error('[config-service] providerExtrasStore not available (aggregation routes write)')
    }
    return this.providerExtrasStore.modifyAggregationRoutes(fn)
  }

  // ── Skill CRUD（委托 skill-config-helper）─────────────────────────

  loadSkills(projectRoot: string): SkillInfo[] {
    return loadSkillsImpl(this.configStore, projectRoot)
  }

  /** No-op: skills are discovered from discovery.json + forced dirs, not independently persisted. */
  saveSkills(projectRoot: string, skills: SkillInfo[]): void {
    saveSkillsImpl(projectRoot, skills)
  }

  /** @deprecated ADR-0021 §5 目录级管道：文件级注册已废弃，保留兼容期。新代码用 setSkillDirs。 */
  upsertSkill(skill: SkillInfo): void {
    upsertSkillImpl(this.configStore, skill)
  }

  /** @deprecated ADR-0021 §5 目录级管道：文件级删除已废弃，保留兼容期。新代码用 setSkillDirs。 */
  deleteSkill(skillId: string): void {
    deleteSkillImpl(this.configStore, this.projectRoot, skillId)
  }

  // ── Skill 加载路径（ADR-0021 §1 discovery.json v2 SSOT，单行委托 configStore）──

  setSkillDirs(dirs: SkillDirConfig[]): void {
    this.configStore.setSkillPaths(dirs)
  }

  getSkillDirs(): string[] {
    return this.configStore.getSkillPaths()
  }

  getSkillPathScopes(): DirScopes {
    return this.configStore.getSkillPathScopes()
  }

  getAgentDirs(): string[] {
    return this.configStore.getAgentDirs()
  }

  getAgentPathScopes(): DirScopes {
    return this.configStore.getAgentPathScopes()
  }

  setAgentDirs(dirs: SkillDirConfig[]): void {
    this.configStore.setAgentDirs(dirs)
  }

  getExtensionDirs(): string[] {
    return this.configStore.getExtensionDirs()
  }

  getExtensionPathScopes(): DirScopes {
    return this.configStore.getExtensionPathScopes()
  }

  setExtensionDirs(dirs: SkillDirConfig[]): void {
    this.configStore.setExtensionDirs(dirs)
  }

  migrateSettingsSkillsToDiscovery(): void {
    // 启动路径（组合根 listen 前同步段调用）：settings.json 损坏时读侧统一阻断抛
    // settings_corrupted（错误码判别，见 utils/errors errorCodeOf；类识别属 infra 层
    // 内部消费方形态）——显式捕获呈结构化告警（message 单一来源组装于错误类构造处，
    // 含路径与修复指引），不阻塞启动（ES1，沿 cleanLeakedPackages /
    // runCodemodeStartupMigration 同款；迁移幂等，修复文件后重启自动补跑）。
    // 非损坏错误不吞，维持上抛。
    try {
      this.configStore.migrateSettingsSkillsToDiscovery()
    } catch (e) {
      if (errorCodeOf(e) === SETTINGS_CORRUPTED) {
        console.warn(
          `[config-service] skills 启动迁移跳过（不阻塞启动，修复后重启自动补跑）。${toErrorMessage(e)}`,
        )
        return
      }
      throw e
    }
  }

  // ── Agent CRUD（委托 agent-config-helper）────────────────────────

  loadAgents(projectRoot: string): AgentInfo[] {
    return loadAgentsImpl(this.configStore, projectRoot)
  }

  /** No-op: agents are discovered from discovery.json + forced dirs, not independently persisted. */
  saveAgents(projectRoot: string, agents: AgentInfo[]): void {
    saveAgentsImpl(projectRoot, agents)
  }

  /** @deprecated ADR-0021 §5 目录级管道：文件级写入已废弃，保留兼容期。新代码用 setAgentDirs。 */
  upsertAgent(agent: AgentInfo): void {
    upsertAgentImpl(this.configStore, agent)
  }

  /** @deprecated ADR-0021 §5 目录级管道：文件级删除已废弃，保留兼容期。新代码用 setAgentDirs。 */
  deleteAgent(agentId: string): void {
    deleteAgentImpl(this.configStore, agentId)
  }

  // ── Scanning（委托 scanner）──────────────────────────────────────

  scanSkills(sources: string[], existingIds: Set<string>): ScannedSkillInfo[] {
    return scanSkillsImpl(sources, existingIds)
  }

  scanAgents(sources: string[], existingIds: Set<string>): ScannedAgentInfo[] {
    return scanAgentsImpl(sources, existingIds)
  }

  // ── 迁移源检测（W1，cw-2026-07-26-migration-other-agents）──
  // 只读检测本机其他 agent（Claude/Codex/Pi/ZCode）的 skill/agent 配置目录，
  // 返回每个源的安装状态 + 资源计数（不读文件内容）。详见 services/migration/source-detector.ts。
  detectSources(): SourceDetectResult[] {
    return detectSourcesImpl(process.env.HOME || homedir())
  }

  // ── Provider 导入（W2，cw-2026-07-26-migration-other-agents）──
  // preview→apply 两步数据流 + 内存缓存。安全红线（DM1）：apiKey 明文不进前端。
  // preview 返回脱敏数据（只 apiKeyExtracted 布尔），完整配置暂存 preview-cache（5min TTL）。
  // 实现委托 services/migration/provider-importer（与 detectSources 同模式：纯函数 + 直接读 pi-provider-store，
  // 对齐 quota-service 的 provider 级直访先例，不经 IConfigStore port）。
  // 冲突跳过集并入实例 id（api.md 导入链挂点）：首实例的 id 就是 base id，导入不判重会把
  // 凭据直接写进 auth.json 遮蔽实例 key。未注入实例 store = 空集（与 listProviders 降级一致）。

  /** 实例清单里的全部 id（导入冲突跳过集的实例源）。 */
  private instanceIds(): string[] {
    return this.providerInstancesStore?.listSync().map(instance => instance.id) ?? []
  }

  previewImportProviders(source: ProviderSource): { importId: string; preview: ProviderImportPreview } | { error: { code: string; message: string } } {
    return previewImportImpl(source, process.env.HOME || homedir(), this.instanceIds())
  }

  async applyImportProviders(importId: string, selectedIds: string[]): Promise<{ result: ProviderImportResult } | { error: { code: string; message: string } }> {
    // 第 4 参：providers.json 写通道——导入即默认同意的 coding-plan 额度显示自动开启
    // （api-key 类 preset + 明文 key 才写 quota.enabled；条件与写入语义见
    // services/quota-auto-enable.ts，与 setProvider 新增分支共用）。未注入（部分测试）时 importer 跳过写入。
    // 第 5 参：已占用的实例 id（冲突跳过集的实例源）。
    // 凭据写通道自带实例占用守卫：冲突集取值之后实例才落盘的竞态由落盘前的锁内裁决兜住，
    // importer 把 instance_id_occupied 归入 skipped/duplicate（与冲突集同一呈现）。
    return applyImportImpl(importId, selectedIds, this.credentialWriter, this.providerExtrasStore, this.instanceIds())
  }

  // ── System prompt config（FR-6/FR-7，ADR-0044，委托 system-prompt-config-helper）──
  // 独立文件 system-prompt.json（不复用 config.json）：replace/append 两段提示词配置，
  // 插件读此文件热生效（replace 启动期注入、append 每轮 before_agent_start 注入）。

  getSystemPromptConfig(): { config: SystemPromptConfig; corrupted: boolean } {
    return getSystemPromptConfigImpl(this.configStore.getConfigDir())
  }

  setSystemPromptConfig(config: SystemPromptConfig): { ok: boolean; error?: string } {
    return setSystemPromptConfigImpl(this.configStore.getConfigDir(), config)
  }

  getReplaceSystemPrompt(): string | undefined {
    return getReplaceSystemPromptImpl(this.configStore.getConfigDir())
  }

  // ── Terminal config（Phase 6 settings，委托 terminal-config-helper）──
  // 独立文件 terminal.json（不复用 config.json）：shell/字体/scrollback 等终端偏好。
  // 仅对新 spawn 的 PTY 生效（已启动的 PTY 不动态切换 shell），由 TerminalService.resolveShell 读取。

  getTerminalConfig(): { config: TerminalConfig; corrupted: boolean } {
    return getTerminalConfigImpl(this.configStore.getConfigDir())
  }

  setTerminalConfig(config: TerminalConfig): { ok: boolean; error?: string } {
    return setTerminalConfigImpl(this.configStore.getConfigDir(), config)
  }

  // ── 调用计数刷新阈值（quota-call-refresh §G4，委托 quota-call-refresh-config-helper）──
  // 独立文件 quota-call-refresh.json（不复用 config.json）：每 N 次 provider 调用触发一次
  // 额度查询的阈值。renderer monitor 每次计数事件现读该值，runtime 侧零计数状态。

  getQuotaCallRefreshConfig(): { config: QuotaCallRefreshConfig; corrupted: boolean } {
    return getQuotaCallRefreshConfigImpl(this.configStore.getConfigDir())
  }

  setQuotaCallRefreshConfig(config: QuotaCallRefreshConfig): { ok: boolean; error?: string } {
    return setQuotaCallRefreshConfigImpl(this.configStore.getConfigDir(), config)
  }

  // ── LLM retry config（llm-retry-settings 设计，单行委托注入 port）──
  // pi settings.json 的 retry 域：读写/校验/D3 merge 逻辑在 port 实现（PiRetrySettings）。

  getRetryConfig(): LlmRetryConfigSnapshot {
    if (!this.llmRetrySettings) {
      throw new Error('[config-service] llmRetrySettings not available (getRetryConfig)')
    }
    return this.llmRetrySettings.getRetryConfig()
  }

  setRetryConfig(config: LlmRetryConfig): { ok: boolean; error?: string } {
    if (!this.llmRetrySettings) {
      throw new Error('[config-service] llmRetrySettings not available (setRetryConfig)')
    }
    return this.llmRetrySettings.setRetryConfig(config)
  }

  // ── Codemode 开关（codemode 设计 D1/A1，单行委托注入 port）──
  // pi settings.json 的 defaultTools 域：损坏检查/错误态映射/增量条目写入逻辑在
  // PiCodemodeSettings（infra，组合本模块字段域函数 + getSettingsCorruption 单点）。

  getCodemodeEnabled(): CodemodeEnabledResult {
    if (!this.codemodeSettings) {
      throw new Error('[config-service] codemodeSettings not available (getCodemodeEnabled)')
    }
    return this.codemodeSettings.getEnabled()
  }

  setCodemodeEnabled(enabled: boolean): CodemodeSetEnabledResult {
    if (!this.codemodeSettings) {
      throw new Error('[config-service] codemodeSettings not available (setCodemodeEnabled)')
    }
    return this.codemodeSettings.setEnabled(enabled)
  }
}
