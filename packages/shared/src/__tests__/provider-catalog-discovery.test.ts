/**
 * provider-catalog-discovery 单测（shared 纯语义 SSOT：解析 profile / 排除规则 /
 * 端点推导 / 条目合成 / 合并语义矩阵 / 锁定判定）。
 *
 * fixture 取自 2026-12 真机实测响应形状（设计 D3 profile 表）：
 * - rich-openai = deepseek /models（context_window / effort.supported_levels）
 * - kimi-shape = kimi-coding /models（context_length / think_efforts / modalities）
 * - id-only = zai/minimax/xiaomi 系（data[].id，anthropic 形状兼容 display_name）
 * - opendesign-prices = 公开价格表（data[].model + pricing，免 key）
 * - opendesign-models = /v1/models（metadata.context_limit / architecture.input_modalities）
 */
import { describe, expect, it } from 'vitest'
import {
  applyExclusions,
  buildDiscoveredEntry,
  isExcludedModelId,
  isUserLocked,
  mergeDiscoveryIntoInstance,
  parseCatalog,
  resolveModelsEndpoint,
  type DiscoveredModel,
  type InstanceModelEntryLike,
} from '../provider-catalog-discovery.js'

describe('parseCatalog', () => {
  it('rich-openai（deepseek 实测形状）：context_window/max_output_tokens/input_modalities/effort 全映射', () => {
    const body = {
      data: [
        {
          id: 'deepseek-v4-pro',
          object: 'model',
          owned_by: 'deepseek',
          name: 'deepseek-v4-pro',
          context_window: 1_000_000,
          max_output_tokens: 384_000,
          input_modalities: ['text', 'image'],
          effort: { supported_levels: ['low', 'high', 'max'], default_level: 'high' },
          api_capabilities: { supports_function_call: true },
        },
      ],
    }
    const out = parseCatalog('rich-openai', body)
    expect(out).toEqual([
      {
        id: 'deepseek-v4-pro',
        name: 'deepseek-v4-pro',
        contextWindow: 1_000_000,
        maxTokens: 384_000,
        input: ['text', 'image'],
        // effort.supported_levels → 全七档 null 打底 + low/high/max 显式映射（pi 黑名单语义）+ reasoning true
        thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' },
        reasoning: true,
      },
    ])
  })

  it('kimi-shape（kimi 实测形状）：context_length/think_efforts/modalities/display_name 映射', () => {
    const body = {
      data: [
        {
          id: 'kimi-k3.2-flash',
          display_name: 'Kimi K3.2 Flash',
          context_length: 262_144,
          supports_reasoning: false,
          supports_thinking_type: true,
          think_efforts: { support: true, valid_efforts: ['low', 'high', 'max'], default_effort: 'max' },
          modalities: { input: ['text'], output: ['text'] },
        },
      ],
    }
    const out = parseCatalog('kimi-shape', body)
    expect(out).toEqual([
      {
        id: 'kimi-k3.2-flash',
        name: 'Kimi K3.2 Flash',
        contextWindow: 262_144,
        input: ['text'],
        // supports_reasoning 显式 false 是合法值（官网声明关思考），不得丢失
        reasoning: false,
        thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' },
      },
    ])
  })

  it('id-only（zai/minimax/xiaomi 实测形状）：仅 id；anthropic 形状兼容 display_name', () => {
    const openaiShape = parseCatalog('id-only', {
      data: [{ id: 'glm-5.3', object: 'model', created: 1_700_000_000, owned_by: 'zai' }],
    })
    expect(openaiShape).toEqual([{ id: 'glm-5.3' }])
    const anthropicShape = parseCatalog('id-only', {
      data: [{ id: 'MiniMax-M4', display_name: 'MiniMax M4', type: 'model' }],
    })
    expect(anthropicShape).toEqual([{ id: 'MiniMax-M4', name: 'MiniMax M4' }])
  })

  it('opendesign-prices（免 key 价格表实测形状）：data[].model 即 id，pricing 不进中间形态', () => {
    const body = {
      data: [
        { model: 'deepseek-v4.1-flash-1214', publicModelId: 'dp-flash', apiWalletRate: 1.0, pricing: { input: 0.3 } },
        { model: 'kimi-k3.2', publicModelId: 'kimi', apiWalletRate: 1.0, pricing: null },
      ],
    }
    const out = parseCatalog('opendesign-prices', body)
    expect(out).toEqual([{ id: 'deepseek-v4.1-flash-1214' }, { id: 'kimi-k3.2' }])
  })

  it('opendesign-models（需 key 增强通道）：metadata.context_limit/output_budget/architecture.input_modalities', () => {
    const body = {
      data: [
        {
          id: 'glm-5.3',
          metadata: { context_limit: 200_000, output_budget: 32_000 },
          architecture: { input_modalities: ['text', 'image'] },
          cost: { input: 0.1 },
        },
      ],
    }
    expect(parseCatalog('opendesign-models', body)).toEqual([
      { id: 'glm-5.3', contextWindow: 200_000, maxTokens: 32_000, input: ['text', 'image'] },
    ])
  })

  it('fail-visible：形状不对（无 data/models 数组）或解析为零条目 → throw，绝不半份采纳', () => {
    expect(() => parseCatalog('id-only', { models: 'not-an-array' })).toThrow()
    expect(() => parseCatalog('id-only', {})).toThrow()
    // 全部条目缺 id → 解析为零条目 → throw（防止把空目录当成「成功拉取」落 checkedAt）
    expect(() => parseCatalog('id-only', { data: [{ object: 'model' }] })).toThrow()
  })
})

describe('applyExclusions / isExcludedModelId', () => {
  const XIAOMI_PATTERNS = ['-asr$', '-tts']

  it('xiaomi 语音模型（*-asr / *-tts*）排除，其余保留；返回新数组不改输入', () => {
    const models: DiscoveredModel[] = [
      { id: 'mimo-v2.6-flash' },
      { id: 'mimo-v2.6-asr' },
      { id: 'mimo-tts-ambient' },
      { id: 'mimo-v2.6-pro-ultraspeed' },
    ]
    const out = applyExclusions(models, XIAOMI_PATTERNS)
    expect(out.map(m => m.id)).toEqual(['mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed'])
    // 输入不被改动（调用方可能复用原数组）
    expect(models).toHaveLength(4)
  })

  it('缺模式 / 非法正则不炸目录：非法模式按未排除处理', () => {
    expect(applyExclusions([{ id: 'm1' }], undefined)).toEqual([{ id: 'm1' }])
    expect(applyExclusions([{ id: 'm1' }], [])).toEqual([{ id: 'm1' }])
    expect(isExcludedModelId('m1', ['[invalid'])).toBe(false)
    expect(isExcludedModelId('m1', ['m1', '[invalid'])).toBe(true)
  })
})

describe('resolveModelsEndpoint', () => {
  it('openai 系：base 含 /v1 → /v1/models；不含 → /models；尾斜杠规整', () => {
    expect(resolveModelsEndpoint('https://api.deepseek.com', 'openai-completions')).toBe('https://api.deepseek.com/models')
    expect(resolveModelsEndpoint('https://api.deepseek.com/', 'openai-completions')).toBe('https://api.deepseek.com/models')
    expect(resolveModelsEndpoint('https://api.z.ai/api/paas/v4/v1/', 'openai-completions')).toBe('https://api.z.ai/api/paas/v4/v1/models')
  })

  it('anthropic-messages：{base}/v1/models（minimax 系 /anthropic 网关实测 200 形态）', () => {
    expect(resolveModelsEndpoint('https://api.minimaxi.com/anthropic', 'anthropic-messages')).toBe('https://api.minimaxi.com/anthropic/v1/models')
    expect(resolveModelsEndpoint('https://api.minimaxi.com/anthropic/', 'anthropic-messages')).toBe('https://api.minimaxi.com/anthropic/v1/models')
  })

  it('其他 api / 空 baseUrl → undefined（不拉）', () => {
    expect(resolveModelsEndpoint('https://x.example', 'google-generative-ai')).toBeUndefined()
    expect(resolveModelsEndpoint(undefined, 'openai-completions')).toBeUndefined()
    expect(resolveModelsEndpoint('', 'openai-completions')).toBeUndefined()
  })
})

describe('buildDiscoveredEntry', () => {
  const inherited: InstanceModelEntryLike[] = [
    { id: 'existing-a', api: 'openai-completions', baseUrl: 'https://api.deepseek.com', compat: { supportsStore: false } },
    { id: 'existing-b', contextWindow: 262_144 },
  ]

  it('同构继承：api/baseUrl/compat/headers 取现有条目第一顺位；响应富字段优先', () => {
    const entry = buildDiscoveredEntry('deepseek', { id: 'brand-new', contextWindow: 500_000, maxTokens: 8_000 }, inherited)
    expect(entry).toMatchObject({
      id: 'brand-new',
      api: 'openai-completions',
      baseUrl: 'https://api.deepseek.com',
      compat: { supportsStore: false },
      contextWindow: 500_000,
      maxTokens: 8_000,
    })
  })

  it('档位默认表 per-provider（deepseek identity / xiaomi off+high），响应富 thinkingLevelMap 优先', () => {
    const fromTable = buildDiscoveredEntry('deepseek', { id: 'n1', contextWindow: 1000 }, inherited)
    expect(fromTable?.thinkingLevelMap).toEqual({ off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: 'max' })
    const mimo = buildDiscoveredEntry('xiaomi', { id: 'n2', contextWindow: 1000 }, [
      { id: 'old', contextWindow: 1000 },
    ])
    expect(mimo?.thinkingLevelMap).toEqual({ off: 'off', minimal: null, low: null, medium: null, high: 'high', xhigh: null, max: null })
    const fromResponse = buildDiscoveredEntry('minimax', { id: 'n3', contextWindow: 1000, thinkingLevelMap: { low: 'low' } }, [
      { id: 'old', contextWindow: 1000 },
    ])
    expect(fromResponse?.thinkingLevelMap).toEqual({ low: 'low' })
    // 未登记 provider 不落档位（opendesign 关档保守，D5）
    const unregistered = buildDiscoveredEntry('opendesign', { id: 'n4', contextWindow: 1000 }, [
      { id: 'old', contextWindow: 1000 },
    ])
    expect(unregistered).not.toHaveProperty('thinkingLevelMap')
  })

  it('contextWindow 保守默认：无响应富字段时取同 provider 现有条目最小值；reasoning 缺省 true', () => {
    const entry = buildDiscoveredEntry('deepseek', { id: 'n1' }, inherited)
    expect(entry?.contextWindow).toBe(262_144)
    expect(entry?.reasoning).toBe(true)
  })

  it('无现有条目且响应无 contextWindow → 返回 null（不写半份条目）', () => {
    expect(buildDiscoveredEntry('deepseek', { id: 'n1' }, [])).toBeNull()
    // 现有条目的 contextWindow 非正数/缺失不参与最小值
    expect(buildDiscoveredEntry('deepseek', { id: 'n1' }, [{ id: 'old' }, { id: 'old2', contextWindow: 0 }])).toBeNull()
  })
})

describe('mergeDiscoveryIntoInstance（覆盖语义矩阵 D8）', () => {
  const build = (d: DiscoveredModel): Record<string, unknown> => ({ id: d.id, name: d.name ?? d.id, contextWindow: 1000 })

  it('实例无该 id → 追加（addedIds）并持久写入 discoveredFromCatalog: true 来源标记', () => {
    const r = mergeDiscoveryIntoInstance([{ id: 'old', contextWindow: 1000 }], [{ id: 'new-1' }, { id: 'new-2' }], build)
    expect(r.addedIds).toEqual(['new-1', 'new-2'])
    expect(r.updatedIds).toEqual([])
    expect(r.entries.map(e => e.id)).toEqual(['old', 'new-1', 'new-2'])
    expect(r.entries[1]).toMatchObject({ discoveredFromCatalog: true })
    expect(r.entries[2]).toMatchObject({ discoveredFromCatalog: true })
    expect(r.entries[0]).not.toHaveProperty('discoveredFromCatalog')
  })

  it('F7 id-only（richProfile 缺省/false）：实例已有 id 未锁也完全跳过（不拿保守合成值覆盖）', () => {
    const r = mergeDiscoveryIntoInstance(
      [{ id: 'm1', name: 'stale-name', contextWindow: 1000, myExtra: 'user-field' }],
      [{ id: 'm1', name: 'fresh' }],
      build,
    )
    expect(r.updatedIds).toEqual([])
    expect(r.entries[0]).toEqual({ id: 'm1', name: 'stale-name', contextWindow: 1000, myExtra: 'user-field' })
  })

  it('F7 rich profile（richProfile:true）：只更新官网显式给出的字段，保留其余字段且不盖来源标记', () => {
    const r = mergeDiscoveryIntoInstance(
      [{ id: 'm1', name: 'user-name', contextWindow: 1000, reasoning: false, customField: 'keep', userLocked: false }],
      [{ id: 'm1', contextWindow: 5000 }],
      build,
      { richProfile: true },
    )
    expect(r.updatedIds).toEqual(['m1'])
    expect(r.entries[0]).toEqual({ id: 'm1', name: 'user-name', contextWindow: 5000, reasoning: false, customField: 'keep', userLocked: false })
    expect(r.entries[0]).not.toHaveProperty('discoveredFromCatalog')
  })

  it('有该 id 已锁定（userLocked:true）→ 跳过，永不覆盖（skippedLockedIds）', () => {
    const r = mergeDiscoveryIntoInstance(
      [{ id: 'm1', name: 'mine', contextWindow: 1000, userLocked: true }],
      [{ id: 'm1', name: 'fresh' }],
      build,
      { richProfile: true },
    )
    expect(r.skippedLockedIds).toEqual(['m1'])
    expect(r.updatedIds).toEqual([])
    expect(r.entries[0]).toMatchObject({ id: 'm1', name: 'mine', userLocked: true })
  })

  it('no-op 不标记 updated：rich 显式字段与现值一致 → entries 保持现值、零差异', () => {
    const current = [{ id: 'm1', name: 'same', contextWindow: 1000, extraField: 'preserved' }]
    const r = mergeDiscoveryIntoInstance(current, [{ id: 'm1', name: 'same' }], build, { richProfile: true })
    expect(r.updatedIds).toEqual([])
    expect(r.addedIds).toEqual([])
    expect(r.entries[0]).toMatchObject({ id: 'm1', name: 'same', contextWindow: 1000, extraField: 'preserved' })
  })

  it('buildEntry 返回 null（无法合成）→ 该条跳过不计 added/updated', () => {
    const r = mergeDiscoveryIntoInstance([{ id: 'old', contextWindow: 1000 }], [{ id: 'bad' }], () => null)
    expect(r.addedIds).toEqual([])
    expect(r.updatedIds).toEqual([])
    expect(r.entries.map(e => e.id)).toEqual(['old'])
  })

  it('输入不被改动（纯函数：current 数组与元素对象保持原样）', () => {
    const current = [{ id: 'm1', name: 'x', contextWindow: 1000 }]
    mergeDiscoveryIntoInstance(current, [{ id: 'm1', name: 'y' }], build)
    expect(current[0]).toMatchObject({ id: 'm1', name: 'x' })
    expect(current).toHaveLength(1)
  })
})

describe('isUserLocked', () => {
  it('唯一判据 userLocked === true：缺键/false/undefined/非布尔均未锁定', () => {
    expect(isUserLocked({ id: 'a', userLocked: true })).toBe(true)
    expect(isUserLocked({ id: 'a', userLocked: false })).toBe(false)
    expect(isUserLocked({ id: 'a' })).toBe(false)
    expect(isUserLocked(undefined)).toBe(false)
  })
})
