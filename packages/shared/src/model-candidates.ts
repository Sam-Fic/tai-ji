/**
 * 模型候选（provider × model 扁平条目）过滤与排序 —— runtime 与 renderer 的唯一实现。
 *
 * 口径（原先两处各写一份：runtime `model-service.ts aggregateModelsWithScoped` 与
 * renderer `lib/model-candidates.ts filterModelCandidates`——后者漏了 scopedModels
 * 序重排，两轨即漂移源，故收编于此、两侧同调一份）：
 * - provider.enabled !== false 且 model.enabled !== false（缺省/true 视为启用）；
 * - scopedModels 非空（长度 > 0）= 白名单启用：按 `provider/modelId` 精确匹配
 *   （白名单条目先经 parseModelRef 剥 `:thinkingLevel` 后缀归一——写入侧放行带后缀
 *   条目落盘，无归一的直接全等比对会让这类条目永久 miss），并按 scopedModels 的
 *   书写序输出（跨 provider 交错序保留）；解析不到模型的条目静默跳过；
 * - scopedModels 空数组 / undefined = 未启用白名单，按 providers 原序全放行。
 *
 * 纯数据变换零 IO，barrel 安全（runtime services 与 renderer 均可 import）。
 */
import { parseModelRef } from '@zhushanwen/extension-protocol/model-ref'
import { PI_THINKING_LEVELS } from './pi-preset'
import type { ProviderInfo } from './provider'

export type ModelCandidate = {
  /** `${providerId}/${modelId}`（与 scopedModels 归一后的比对键同形） */
  key: string
  provider: ProviderInfo
  model: ProviderInfo['models'][number]
}

/** 白名单条目（可带 `:thinkingLevel` 后缀）→ 归一比对键 */
function scopedCandidateKey(ref: string): string {
  return parseModelRef(ref, { allowedThinkingLevels: PI_THINKING_LEVELS }).ref
}

export function selectModelCandidates(
  providers: readonly ProviderInfo[],
  scopedModels?: readonly string[],
): ModelCandidate[] {
  const all: ModelCandidate[] = []
  for (const provider of providers) {
    if (provider.enabled === false) continue
    for (const model of provider.models) {
      if (model.enabled === false) continue
      // 官网目录直拉发现条目（D8 模板发现通道）不进候选：它只是设置页展示层增量，
      // 未写进 models.json / pi 执行配置——列进选择器会造出「选中即 Model not found」的死项。
      // 单条添加（预填手动表单→落盘）后才具候选资格。
      if (model.discoveredFromCatalog === true) continue
      all.push({ key: `${provider.id}/${model.id}`, provider, model })
    }
  }
  if (!scopedModels || scopedModels.length === 0) return all

  const index = new Map<string, ModelCandidate>()
  for (const candidate of all) index.set(candidate.key, candidate)

  const result: ModelCandidate[] = []
  for (const scoped of scopedModels) {
    const hit = index.get(scopedCandidateKey(scoped))
    if (hit) result.push(hit)
  }
  return result
}
