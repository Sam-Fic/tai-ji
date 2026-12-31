/**
 * shared provider 域单测（并簇文件）：① provider.ts 凭据缺失呈现映射（U3/AX5 出站错误结构化
 * 映射的纯函数半边）；② provider-label.ts 标签原语（provider-instance-identity K3 四态锚，
 * 自独立文件并簇——test-growth 文件数门指引，语义与 provider 展示域同簇）。
 *
 * 守护：formatCredentialMissingPresentation 对 pi 凭据缺失文本三变体（形态一「No API key」
 * 前缀）+ 虚拟路由凭据拦截形态（形态二 routed to 尾锚）的提取与公共尾段产出；非命中返回
 * undefined（调用方原样透传）。消费方：runtime session-model-control（切换链分型）与
 * infra event-adapter（出站呈现映射）。pi 文本词表升级时本文件向量同步更新（同受
 * C-proc-08 探针族管辖）。
 */
import { describe, expect, it } from 'vitest'
import { PI_CREDENTIAL_MISSING_PREFIX, PI_VIRTUAL_ROUTE_NO_CREDENTIALS_PATTERN, formatCredentialMissingPresentation } from '../index.js'
import { buildProviderLabelIndex, splitCompositeModelId } from '../provider-label.js'
import { selectModelCandidates } from '../model-candidates.js'
import type { ProviderId, ProviderInfo } from '../provider.js'
import type { ProviderLabelRow } from '../provider-label.js'

/** 测试夹具 id 字面量单点 cast（ProviderId 品牌串，惯例同 ProviderPage.vue NEW_ID）。 */
const pid = (id: string): ProviderId => id as ProviderId

function p(partial: Omit<Partial<ProviderInfo>, 'id'> & { id: string; name: string }): ProviderInfo {
  const { id, ...rest } = partial
  return { apiKeySet: true, status: 'connected', models: [], ...rest, id: pid(id) } as ProviderInfo
}

describe('凭据缺失词表常量', () => {
  it('PI_CREDENTIAL_MISSING_PREFIX = No API key（pi setModel / pi-ai 出站共同前缀）', () => {
    expect(PI_CREDENTIAL_MISSING_PREFIX).toBe('No API key')
  })

  it('PI_VIRTUAL_ROUTE_NO_CREDENTIALS_PATTERN 命中 routed to 与尾锚之间的端点标识', () => {
    const matched = PI_VIRTUAL_ROUTE_NO_CREDENTIALS_PATTERN.exec(
      'Virtual model taiji-aggregate/glm-x routed to openai/gpt-4, which has no credentials.',
    )
    expect(matched?.[1]).toBe('openai/gpt-4')
  })
})

describe('formatCredentialMissingPresentation（形态一：No API key 前缀三变体）', () => {
  it('变体 1「No API key for <p>/<m>」：提取 provider/model 复合串', () => {
    expect(formatCredentialMissingPresentation('No API key for openai/gpt-4')).toBe(
      '模型调用失败：openai/gpt-4 的凭据缺失或已失效，请到设置页 Provider 分区更新该渠道的 API Key',
    )
  })

  it('变体 2「No API key for provider: <p>」：提取 provider 名', () => {
    expect(formatCredentialMissingPresentation('No API key for provider: deepseek')).toBe(
      '模型调用失败：deepseek 的凭据缺失或已失效，请到设置页 Provider 分区更新该渠道的 API Key',
    )
  })

  it('变体 3「No API key provided for provider "<p>"」：提取引号内 provider 名', () => {
    expect(formatCredentialMissingPresentation('No API key provided for provider "anthropic"')).toBe(
      '模型调用失败：anthropic 的凭据缺失或已失效，请到设置页 Provider 分区更新该渠道的 API Key',
    )
  })

  it('前缀命中但端点不可解析：退化为原文尾部（不丢呈现）', () => {
    expect(formatCredentialMissingPresentation('No API key')).toBe(
      '模型调用失败：No API key 的凭据缺失或已失效，请到设置页 Provider 分区更新该渠道的 API Key',
    )
  })
})

describe('formatCredentialMissingPresentation（形态二：虚拟路由凭据拦截）', () => {
  it('routed to 复合串提取：端点标识进入呈现文案（不以 No API key 开头，先行判定）', () => {
    expect(
      formatCredentialMissingPresentation(
        'Virtual model taiji-aggregate/glm-x routed to openai/gpt-4, which has no credentials.',
      ),
    ).toBe(
      '模型调用失败：openai/gpt-4 的凭据缺失或已失效，请到设置页 Provider 分区更新该渠道的 API Key',
    )
  })
})

describe('formatCredentialMissingPresentation（非命中透传）', () => {
  it('无前缀且无 routed to 形态：返回 undefined（调用方原样透传原文）', () => {
    expect(formatCredentialMissingPresentation('HTTP 429 too many requests')).toBeUndefined()
    expect(formatCredentialMissingPresentation('')).toBeUndefined()
  })
})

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

/**
 * 拆段单点语义锚：provider 段不含 `/`、modelId 段可含 `/`——拆点在**第一个**分隔符。
 * 语义反例由下方「modelId 段含 /」用例钉死（按最后一个分隔符拆会把 provider 段污染成
 * `openrouter/anthropic`，下游 providers / models 精确匹配全 miss）。
 */
describe('splitCompositeModelId（provider/modelId 复合串拆段单点）', () => {
  it('两段常规形态：provider + 裸 modelId', () => {
    expect(splitCompositeModelId('zhipu/glm-5.3')).toEqual({ providerId: 'zhipu', modelId: 'glm-5.3' })
  })

  it('modelId 段含 `/`：provider 取第一段，余段整体作 modelId（不是最后一段）', () => {
    expect(splitCompositeModelId('openrouter/anthropic/claude-x')).toEqual({
      providerId: 'openrouter',
      modelId: 'anthropic/claude-x',
    })
  })

  it('裸 modelId（无分隔符）：providerId 缺席', () => {
    expect(splitCompositeModelId('glm-5.3')).toEqual({ modelId: 'glm-5.3' })
    expect(splitCompositeModelId('glm-5.3').providerId).toBeUndefined()
  })

  it('首字符即 `/`（provider 段为空，非法复合串）：整串作 modelId，providerId 缺席', () => {
    expect(splitCompositeModelId('/glm-5.3')).toEqual({ modelId: '/glm-5.3' })
  })

  it('尾随 `/`（modelId 段为空）：拆出空 modelId，由调用方判非法', () => {
    expect(splitCompositeModelId('zhipu/')).toEqual({ providerId: 'zhipu', modelId: '' })
  })
})

/**
 * model-candidates 单测：模型候选过滤/排序单源（runtime aggregateModelsWithScoped 与
 * renderer 模型候选共用）。覆盖两级 enabled 过滤、scopedModels 白名单归一匹配与按序重排、
 * 未命中静默跳过。
 */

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
