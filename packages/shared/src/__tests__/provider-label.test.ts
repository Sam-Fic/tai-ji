/**
 * shared provider-label 单测（provider-instance-identity K3 标签原语四态锚）：
 * 唯一名 = 原值 / 同名（全等、大小写敏感）= `name (id)` / 空白名 = id /
 * kind=aggregation 整体排除。消费点禁自拼消歧串——跨表面标签形态由本文件锁定。
 */
import { describe, expect, it } from 'vitest'
import { buildProviderLabelIndex } from '../provider-label.js'
import type { ProviderLabelRow } from '../provider-label.js'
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

  it('非字符串 name（对象 / 数字 / null）：视同空白名，标签 = id，不抛异常（F-G2-1：一条坏条目不打穿消费面）', () => {
    // models.json 手工编辑产物：读侧（deserialize / sanitize）只校验顶层 shape 不逐条校验，
    // 原语必须自己防住，否则 TypeError 打穿设置页/路由页/选择器全部消费面。
    const labels = buildProviderLabelIndex([
      { id: pid('obj'), name: { evil: 1 } },
      { id: pid('num'), name: 123 },
      { id: pid('nul'), name: null },
      p({ id: 'ok', name: 'Ok' }),
    ] as unknown as readonly ProviderLabelRow[])
    expect(labels.get(pid('obj'))).toBe('obj')
    expect(labels.get(pid('num'))).toBe('num')
    expect(labels.get(pid('nul'))).toBe('nul')
    expect(labels.get(pid('ok'))).toBe('Ok')
  })

  it('仅差首尾空格的同名（Anthropic vs "Anthropic "）：trim 归一后碰撞，两条都带消歧后缀（F-G2-2）', () => {
    // 未 trim 的原始键互不相等各计 1 次 → 均无后缀，HTML 折叠空白后视觉完全同名不可辨。
    const labels = buildProviderLabelIndex([
      p({ id: 'a', name: 'Anthropic', kind: 'catalog' }),
      p({ id: 'b', name: 'Anthropic ', kind: 'custom' }),
    ])
    expect(labels.get(pid('a'))).toBe('Anthropic (a)')
    expect(labels.get(pid('b'))).toBe('Anthropic (b)')
  })

  it('首尾空白的唯一名：标签 = trim 后名值（返回标签恒无首尾空白）', () => {
    const labels = buildProviderLabelIndex([
      p({ id: 'solo', name: '  Padded  ' }),
    ])
    expect(labels.get(pid('solo'))).toBe('Padded')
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
