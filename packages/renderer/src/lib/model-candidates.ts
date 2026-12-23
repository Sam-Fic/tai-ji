/**
 * 模型候选扁平过滤（renderer 内多处自建候选下拉共用）——与 runtime
 * `model-service.ts aggregateModelsWithScoped` 的过滤口径逐项对齐：
 * - provider.enabled !== false 且 model.enabled !== false（缺省/true 视为启用）；
 * - scopedModels 非空（长度 > 0）= 白名单启用：按 `provider/modelId`（经 parseModelRef
 *   剥 `:thinkingLevel` 白名单后缀）精确匹配，空数组 / undefined = 未启用白名单全放行。
 */
import { PI_THINKING_LEVELS, type ProviderInfo } from '@taiji/shared'
import { parseModelRef } from '@zhushanwen/extension-protocol/model-ref'

export type ModelCandidate = {
  /** `${providerId}/${modelId}`（与 scopedModels 归一后的比对键同形） */
  key: string
  provider: ProviderInfo
  model: ProviderInfo['models'][number]
}

export function filterModelCandidates(
  providers: ProviderInfo[],
  scopedModels?: string[],
): ModelCandidate[] {
  const allowed = scopedModels && scopedModels.length > 0
    ? new Set(scopedModels.map((s) => parseModelRef(s, { allowedThinkingLevels: PI_THINKING_LEVELS }).ref))
    : null
  const result: ModelCandidate[] = []
  for (const provider of providers) {
    if (provider.enabled === false) continue
    for (const model of provider.models) {
      if (model.enabled === false) continue
      const key = `${provider.id}/${model.id}`
      if (allowed !== null && !allowed.has(key)) continue
      result.push({ key, provider, model })
    }
  }
  return result
}
