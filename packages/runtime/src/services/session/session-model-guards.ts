/**
 * 会话/模型错误分型的两判助手（U2，从 session-service 抽出——该文件超 max-lines 上限，
 * 正面提取而非 disable）。
 *
 * 用途：`Model not found` 三型分型（设计 §3.4）——pi 的错误文本只说明「引擎快照里没这个模型」，
 * 三种成因由 taiji 侧两判分开：
 *   ① 模型不在注册表 → `MODEL_NOT_FOUND`（真已不存在）；
 *   ② 在注册表但 provider 无凭据 → `PROVIDER_CREDENTIAL_MISSING`；
 *   ③ 在注册表且凭据齐备 → `ENGINE_MODEL_MISSING`（快照未同步 or 配置含坏内容，双因文案 D11）；
 *     其中模型属于 provider 实例时先落 `PROVIDER_INSTANCE_NOT_IN_SESSION`（运行中新增实例窗口，
 *     恢复路径 = 新建会话，provider-instances 设计 K1）。
 *
 * 共同的保守方向 = **fail-open**：无法判定时不误报更「确定」的码（未注入 configService /
 * listProviders 抛错 → 视为「在注册表 / 有凭据」→ 落双因文案，用户仍有可行动作）。
 */
import { toErrorMessage } from '../../utils/errors.js'
import type { IConfigService } from '../../interfaces.js'
import { AGGREGATION_PROVIDER_ID, type ProviderInfo } from '@taiji/shared'
import type { ModelSelection } from '@taiji/shared/workflow-next'
import { scopedModelKey } from '@zhushanwen/subagent-core'

/**
 * 模型是否在 taiji 注册表派生视图里（`listProviders()` = catalog 合并集 + models.json override，
 * 与 composer 模型列表同源）。configService 未注入 → true（fail-open）。
 */
export function isModelInRegistry(
  configService: IConfigService | null,
  provider: string,
  modelId: string,
): boolean {
  if (!configService) return true
  try {
    const info = configService.listProviders().find((p) => p.id === provider)
    if (!info) return false
    // 排除未落盘纯展示发现条目（discoveredFromCatalog）：未写进 models.json 不可执行，不算已注册
    return info.models.some((m) => m.id === modelId && m.discoveredFromCatalog !== true)
  } catch (e) {
    console.warn(`[session-service] model registry check failed (fail-open): ${provider}/${modelId}, ${toErrorMessage(e)}`)
    return true
  }
}

/**
 * provider 是否凭据齐备：apiKey 落盘（含 catalog 在 auth.json 的凭据）/ OAuth / ambient /
 * env_var 引用四种形态任一成立即算齐备。
 *
 * 聚合 provider 豁免（U3/D4，AS9）：虚拟 provider 零凭据是设计内形态（pi 在注册时播种
 * 合成凭据 {type:'api_key', source:'virtual'} 绕过鉴权检查，AS2/UD5），无豁免会对路由
 * 条目误报 PROVIDER_CREDENTIAL_MISSING——切换链凭据分型对聚合 provider 恒判齐备。
 *
 * 保守方向（避免误报 `PROVIDER_CREDENTIAL_MISSING`）：`apiKeySet` 为 false 但 authMethod 是
 * ambient/env_var 时仍算齐备——这类凭据由 pi 运行时解析（env 引用），taiji 侧看不到值。
 */
/**
 * provider 是否为 provider 实例（`listProviders()` 的 kind='instance' 行，与 composer 模型列表同源）。
 * 用于 `Model not found` 的实例分型：taiji 注册表是实例文件的磁盘派生（立即可见），pi 进程
 * 在会话加载时才注册实例（provider-instances 设计 K1），本会话尚未注册。
 * configService 未注入 / listProviders 抛错 → false（fail-open：落通用双因文案，不误报实例）。
 */
export function isProviderInstance(configService: IConfigService | null, provider: string): boolean {
  if (!configService) return false
  try {
    return configService.listProviders().find((p) => p.id === provider)?.kind === 'instance'
  } catch (e) {
    console.warn(`[session-service] provider kind check failed (fail-open): ${provider}, ${toErrorMessage(e)}`)
    return false
  }
}

export function providerHasCredential(configService: IConfigService | null, provider: string): boolean {
  if (provider === AGGREGATION_PROVIDER_ID) return true
  if (!configService) return true
  try {
    const info = configService.listProviders().find((p) => p.id === provider)
    if (!info) return false
    if (info.apiKeySet) return true
    return info.authMethod === 'ambient' || info.authMethod === 'env_var'
  } catch (e) {
    console.warn(`[session-service] credential check failed (fail-open): ${provider}, ${toErrorMessage(e)}`)
    return true
  }
}

/** workflow 续跑模型可用性单轮快照（组合根每轮 listViews 读取一次往下传，避免逐 run 重读磁盘）。 */
export type WorkflowModelAvailabilitySnapshot = {
  providers: readonly ProviderInfo[]
  scopedModels: readonly string[]
  /** ProviderCredentialResolver.listCredentialBackedProviderIds() 批量凭据并集（auth.json ∪ instances ∪ models.json）。 */
  credentialIds: ReadonlySet<string>
}

/**
 * workflow-next Resume 的模型可用判据（对齐引擎派发可用性口径，纯函数零 IO）：
 * - 目录：provider 与 model 均存在且 `enabled !== false`；`scopedModels` 非空时 model 经
 *   `scopedModelKey`（剥 `:thinkingLevel` 后缀）归一命中白名单（与 model-service 同口径）；
 * - 凭据：认批量凭据集 `credentialIds`（覆盖 custom provider 凭据只在 auth.json 而 apiKeySet=false
 *   的形态），保留 apiKeySet 与 ambient/env_var 兼容；聚合虚拟 provider 豁免凭据（仍受目录/scoped 约束）。
 */
export function isWorkflowModelAvailable(
  model: ModelSelection,
  snapshot: WorkflowModelAvailabilitySnapshot,
): boolean {
  const provider = snapshot.providers.find((p) => p.id === model.provider)
  if (!provider || provider.enabled === false) return false
  // 排除未落盘纯展示发现条目（discoveredFromCatalog）：workflow 预检不得放行未写入执行配置的模型
  const entry = provider.models.find((m) => m.id === model.modelId && m.discoveredFromCatalog !== true)
  if (!entry || entry.enabled === false) return false
  if (snapshot.scopedModels.length > 0) {
    const key = scopedModelKey(`${model.provider}/${model.modelId}`)
    if (!snapshot.scopedModels.some((scoped) => scopedModelKey(scoped) === key)) return false
  }
  if (provider.kind === 'aggregation' || model.provider === AGGREGATION_PROVIDER_ID) return true
  if (snapshot.credentialIds.has(model.provider)) return true
  if (provider.apiKeySet) return true
  return provider.authMethod === 'ambient' || provider.authMethod === 'env_var'
}

