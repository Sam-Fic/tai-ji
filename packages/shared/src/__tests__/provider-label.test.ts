/**
 * shared provider-label 单测（provider-instance-identity K3 标签原语四态锚）：
 * 唯一名 = 原值 / 同名（全等、大小写敏感）= `name (id)` / 空白名 = id /
 * kind=aggregation 整体排除。消费点禁自拼消歧串——跨表面标签形态由本文件锁定。
 */
import { describe, expect, it } from 'vitest'
import { buildProviderLabelIndex } from '../provider-label.js'
import type { ProviderId, ProviderInfo } from '../provider.js'

/** 测试夹具 id 字面量单点 cast（ProviderId 品牌串，惯例同 ProviderPage.vue NEW_ID）。 */
const pid = (id: string): ProviderId => id as ProviderId

function p(partial: Omit<Partial<ProviderInfo>, 'id'> & { id: string; name: string }): ProviderInfo {
  const { id, ...rest } = partial
  return { apiKeySet: true, status: 'connected', models: [], ...rest, id: pid(id) } as ProviderInfo
}

describe('buildProviderLabelIndex（同名消歧标签单点）', () => {
  it('唯一名：标签 = name 原值（无 id 后缀）', () => {
    const labels = buildProviderLabelIndex([
      p({ id: 'anthropic-2', name: 'Anthropic-2', kind: 'instance' }),
    ])
    expect(labels.get(pid('anthropic-2'))).toBe('Anthropic-2')
  })

  it('同名（name 全等）：≥2 行各带自己的 id 后缀（instance 与 custom 混合同判）', () => {
    const labels = buildProviderLabelIndex([
      p({ id: 'anthropic', name: 'Anthropic', kind: 'instance' }),
      p({ id: 'anthropic-2', name: 'Anthropic-2', kind: 'instance' }),
      p({ id: 'pinst-id-custom', name: 'Anthropic', kind: 'custom' }),
    ])
    expect(labels.get(pid('anthropic'))).toBe('Anthropic (anthropic)')
    expect(labels.get(pid('pinst-id-custom'))).toBe('Anthropic (pinst-id-custom)')
    expect(labels.get(pid('anthropic-2'))).toBe('Anthropic-2')
  })

  it('大小写不同不算同名（case-sensitive 全等锚）', () => {
    const labels = buildProviderLabelIndex([
      p({ id: 'a', name: 'OpenDesign' }),
      p({ id: 'b', name: 'opendesign' }),
    ])
    expect(labels.get(pid('a'))).toBe('OpenDesign')
    expect(labels.get(pid('b'))).toBe('opendesign')
  })

  it('空白名（空串 / 纯空格）：标签 = id，且不参与他人碰撞计数', () => {
    const labels = buildProviderLabelIndex([
      p({ id: 'blank-a', name: '' }),
      p({ id: 'blank-b', name: '   ' }),
      p({ id: 'solo', name: 'Solo' }),
    ])
    expect(labels.get(pid('blank-a'))).toBe('blank-a')
    expect(labels.get(pid('blank-b'))).toBe('blank-b')
    expect(labels.get(pid('solo'))).toBe('Solo')
  })

  it('kind=aggregation 整体排除：不产出标签，也不计入他人同名判定', () => {
    const labels = buildProviderLabelIndex([
      p({ id: 'agg-route', name: 'Anthropic', kind: 'aggregation' }),
      p({ id: 'anthropic', name: 'Anthropic', kind: 'instance' }),
    ])
    expect(labels.has(pid('agg-route'))).toBe(false)
    expect(labels.get(pid('anthropic'))).toBe('Anthropic')
  })

  it('空列表 → 空 Map', () => {
    expect(buildProviderLabelIndex([]).size).toBe(0)
  })
})
