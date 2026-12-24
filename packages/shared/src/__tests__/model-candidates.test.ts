/**
 * model-candidates 单测：模型候选过滤/排序单源（runtime aggregateModelsWithScoped 与
 * renderer 模型候选共用）。覆盖两级 enabled 过滤、scopedModels 白名单归一匹配与按序重排、
 * 未命中静默跳过。
 */
import { describe, expect, it } from 'vitest'
import { selectModelCandidates } from '../model-candidates.js'
import type { ProviderId, ProviderInfo } from '../provider.js'

const pid = (id: string): ProviderId => id as ProviderId

function p(partial: Omit<Partial<ProviderInfo>, 'id'> & { id: string; name: string }): ProviderInfo {
  const { id, ...rest } = partial
  return { apiKeySet: true, status: 'connected', models: [], ...rest, id: pid(id) } as ProviderInfo
}

describe('selectModelCandidates', () => {
  it('过滤 provider.enabled=false 与 model.enabled=false，缺省 true 放行并保持 provider/model 原序', () => {
    const providers = [
      p({ id: 'p-off', name: 'off', enabled: false, models: [{ id: 'm1' }] }),
      p({
        id: 'p-a',
        name: 'a',
        models: [{ id: 'm1' }, { id: 'm-off', enabled: false }, { id: 'm2' }],
      }),
      p({ id: 'p-b', name: 'b', enabled: true, models: [{ id: 'm1', enabled: true }] }),
    ]
    expect(selectModelCandidates(providers, undefined).map((c) => c.key)).toEqual(['p-a/m1', 'p-a/m2', 'p-b/m1'])
  })

  it('scopedModels undefined / 空数组全放行（不启用白名单）', () => {
    const providers = [p({ id: 'p-a', name: 'a', models: [{ id: 'm1' }, { id: 'm2' }] })]
    expect(selectModelCandidates(providers, undefined).map((c) => c.key)).toEqual(['p-a/m1', 'p-a/m2'])
    expect(selectModelCandidates(providers, []).map((c) => c.key)).toEqual(['p-a/m1', 'p-a/m2'])
  })

  it('scopedModels 按书写序重排，带 :thinkingLevel 后缀归一匹配，未命中条目静默跳过', () => {
    const providers = [
      p({ id: 'p-a', name: 'a', models: [{ id: 'm1' }, { id: 'm2' }] }),
      p({ id: 'p-b', name: 'b', models: [{ id: 'm1' }] }),
    ]
    const out = selectModelCandidates(providers, ['p-b/m1:high', 'p-a/missing', 'p-a/m2:low', 'p-a/m1'])
    expect(out.map((c) => c.key)).toEqual(['p-b/m1', 'p-a/m2', 'p-a/m1'])
    expect(out[0]?.provider.id).toBe('p-b')
    expect(out[0]?.model.id).toBe('m1')
  })
})
