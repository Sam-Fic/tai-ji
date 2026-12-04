/**
 * remote-config 域合并产物（无 mock 纯函数节：探测脚本纯函数 + isRemoteProvidersConfig
 * 形状 guard）。源文件见各节横幅；重名顶层标识符因外层 describe 作用域隔离。
 *
 * 运行：cd packages/runtime && npx vitest run src/services/remote-config/__tests__/remote-config-bundle.test.ts
 */
import { describe, it, expect } from 'vitest'
import { isRemoteProvidersConfig } from '../remote-provider-templates.js'
import {
  ALL_LEVELS,
  COMPAT,
  buildThinkingLevelMap,
  toPiInput,
  diffAgainstSnapshot,
} from '../../../../../../scripts/probe-opendesign-catalog.mjs'

// ======================================================================
// ← src/services/remote-config/__tests__/probe-opendesign-catalog.test.ts
// ======================================================================

describe('probe-opendesign-catalog', () => {
/**
 * probe-opendesign-catalog 单测（纯函数部分：探测结论 → 档位 map / 快照差异补丁）。
 *
 * 不覆盖真网络（探测本体是 CI/手动工具，真机验证走 workflow 手跑）。这里只锁：
 * 档位 map 的三态语义（accepted→identity / rejected·unstable·未探测→null）、
 * input 只留 text/image、差异补丁只带差异字段、下线模型进 removeModels。
 */
// 相对路径从本文件（packages/runtime/src/services/remote-config/__tests__/）回到仓库根 = 6 级。
// 类型由同目录 scripts/probe-opendesign-catalog.d.mts 提供（脚本是无构建步骤的 ESM 手动工具，
// 手写 d.mts 让单测在类型检查下 import 而不必挂豁免标记）。

type Verdict = 'accepted' | 'rejected' | 'unstable'

function verdicts(over: Record<string, Verdict> = {}): Map<string, Verdict> {
  const m = new Map<string, Verdict>()
  for (const l of ALL_LEVELS as string[]) m.set(l, over[l] ?? 'rejected')
  return m
}

describe('buildThinkingLevelMap', () => {
  it('全档接受 → identity 映射（档位名即 reasoning_effort 值）', () => {
    const all = verdicts(Object.fromEntries((ALL_LEVELS as string[]).map((l) => [l, 'accepted' as Verdict])))
    expect(buildThinkingLevelMap(all)).toEqual({
      off: 'off',
      minimal: 'minimal',
      low: 'low',
      medium: 'medium',
      high: 'high',
      xhigh: 'xhigh',
      max: 'max',
    })
  })

  it('被拒 / 不确定 / 未探测的档一律 null（不给会 400 的档）', () => {
    const map = buildThinkingLevelMap(verdicts({ off: 'accepted', high: 'accepted', medium: 'unstable' }))
    expect(map.off).toBe('off')
    expect(map.high).toBe('high')
    expect(map.medium).toBeNull()
    expect(map.minimal).toBeNull()
    expect(map.max).toBeNull()
  })

  it('全 7 档恒出现在 map 里（pi 的 xhigh/max 未显式列出 = 视为不支持，明确的 null 才无歧义）', () => {
    const map = buildThinkingLevelMap(verdicts())
    expect(Object.keys(map).sort()).toEqual([...ALL_LEVELS].sort())
  })
})

describe('toPiInput', () => {
  it('只留 text/image：file/audio/video 丢弃（pi ModelDefinitionSchema 枚举仅此二者）', () => {
    expect(toPiInput({ input_modalities: ['text', 'image', 'file', 'audio', 'video'] })).toEqual(['text', 'image'])
  })

  it('无 image → 仅 text；缺 architecture → 仅 text', () => {
    expect(toPiInput({ input_modalities: ['text'] })).toEqual(['text'])
    expect(toPiInput(undefined)).toEqual(['text'])
  })
})

describe('diffAgainstSnapshot', () => {
  const FIELDS_ALL = { id: 'm1', contextWindow: 1000, maxTokens: 100, reasoning: true, input: ['text'], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, thinkingLevelMap: { off: 'off', high: 'high' }, compat: COMPAT }
  const draft = (models: Array<Record<string, unknown>>) =>
    ({ version: 1 as const, providers: [{ id: 'opendesign', models }] })

  it('与快照完全一致 → 空补丁（远程退化为零覆盖，发版后不回退）', () => {
    const snapshot = new Map([['m1', { ...FIELDS_ALL }]])
    const out = diffAgainstSnapshot(draft([{ ...FIELDS_ALL }]), snapshot)
    expect(out.providers[0].models).toEqual([])
    expect(out.providers[0].removeModels).toBeUndefined()
  })

  it('只带差异字段（id + 变化的那些），不复制未变字段', () => {
    const snapshot = new Map([['m1', { ...FIELDS_ALL }]])
    const out = diffAgainstSnapshot(draft([{ ...FIELDS_ALL, maxTokens: 999 }]), snapshot)
    expect(out.providers[0].models).toEqual([{ id: 'm1', maxTokens: 999 }])
  })

  it('快照没有的模型 → 整条新增（追加语义）', () => {
    const snapshot = new Map<string, Record<string, unknown>>()
    const out = diffAgainstSnapshot(draft([{ ...FIELDS_ALL }]), snapshot)
    expect(out.providers[0].models).toEqual([FIELDS_ALL])
  })

  it('快照有、目录下线 → 进 removeModels', () => {
    const snapshot = new Map([['gone', { ...FIELDS_ALL, id: 'gone' }]])
    const out = diffAgainstSnapshot(draft([]), snapshot)
    expect(out.providers[0].removeModels).toEqual(['gone'])
  })

  it('reasoning 由 true 变 false → 补丁显式带 false（不能靠省略表达）', () => {
    const snapshot = new Map([['m1', { ...FIELDS_ALL }]])
    const out = diffAgainstSnapshot(draft([{ ...FIELDS_ALL, reasoning: false, thinkingLevelMap: undefined, compat: undefined }]), snapshot)
    const patch = out.providers[0].models[0]
    expect(patch.reasoning).toBe(false)
  })

  it('快照不可读 → 退化为全量输出（并 warn）', () => {
    const out = diffAgainstSnapshot(draft([{ ...FIELDS_ALL }]), undefined)
    expect(out.providers[0].models).toEqual([FIELDS_ALL])
  })
})
})

// ======================================================================
// ← src/services/remote-config/__tests__/remote-provider-templates.test.ts
// ======================================================================

describe('remote-provider-templates', () => {
/**
 * remote-provider-templates 单测（isRemoteProvidersConfig 形状 guard：字段级类型校验）。
 *
 * guard 是远程清单进内存/写盘链前的唯一类型拦截点（写盘链 applyValidatedModelFields 只校验
 * reasoning/maxTokens/cost/headers，其余字段直写 models.json——坏值触发 pi schema 整表拒载），
 * 逐字段畸形必须整体拒绝（loadRemoteConfig / refreshRemoteConfig 拒后回退缓存）。
 */

/** 合法最小配置（providers 空 = 现行 configs/remote/builtin-providers.json 骨架形态）。 */
const EMPTY: unknown = { version: 1, providers: [] }

/** 合法全字段模型条目（RemoteProviderModel 全部可选字段取合法值）。 */
function fullModel(): unknown {
  return {
    id: 'm1',
    name: 'Model One',
    contextWindow: 200000,
    maxTokens: 8192,
    reasoning: true,
    input: ['text', 'image'],
    thinkingLevelMap: { high: 'high', off: null },
  }
}

function fullConfig(): unknown {
  return {
    version: 1,
    providers: [
      {
        id: 'taiji-demo',
        name: 'Demo',
        api: 'openai-completions',
        baseUrl: 'https://example.com/v1',
        helpUrl: 'https://example.com/help',
        helpText: 'demo',
        models: [fullModel()],
      },
    ],
  }
}

/** 深拷贝合法配置后按 path 改写单个字段（畸形注入用）。 */
function withModel(overrides: Record<string, unknown>): unknown {
  const config = fullConfig() as { providers: Array<{ models: Array<Record<string, unknown>> }> }
  config.providers[0].models[0] = { ...config.providers[0].models[0], ...overrides }
  return config
}

describe('isRemoteProvidersConfig 合法基线', () => {
  it('空骨架（providers: []）通过', () => {
    expect(isRemoteProvidersConfig(EMPTY)).toBe(true)
  })

  it('全字段合法配置通过', () => {
    expect(isRemoteProvidersConfig(fullConfig())).toBe(true)
  })

  it('模型仅 id（全可选字段缺省）通过', () => {
    const config = fullConfig() as { providers: Array<{ models: Array<Record<string, unknown>> }> }
    config.providers[0].models[0] = { id: 'm1' }
    expect(isRemoteProvidersConfig(config)).toBe(true)
  })

  it('顶层畸形：非对象 / version 非 1 / providers 非数组 拒绝', () => {
    expect(isRemoteProvidersConfig(null)).toBe(false)
    expect(isRemoteProvidersConfig('nope')).toBe(false)
    expect(isRemoteProvidersConfig({ version: 2, providers: [] })).toBe(false)
    expect(isRemoteProvidersConfig({ version: 1, providers: 'not-an-array' })).toBe(false)
  })
})

describe('isRemoteProvidersConfig models 元素逐字段畸形拒绝', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['id 空串', { id: '' }],
    ['name 非 string', { name: 123 }],
    ['contextWindow 非 number（数值串）', { contextWindow: '200000' }],
    ['contextWindow boolean', { contextWindow: true }],
    ['maxTokens 数值串', { maxTokens: '8192' }],
    ['maxTokens 负数（写盘链同口径非法）', { maxTokens: -5 }],
    ['maxTokens 非整数（写盘链同口径非法）', { maxTokens: 1.5 }],
    ['maxTokens 零（写盘链同口径非法）', { maxTokens: 0 }],
    ['reasoning 数值串', { reasoning: 'true' }],
    ['input 非数组', { input: 'text' }],
    ['input 元素非法类型', { input: ['text', 3] }],
    ['input 元素枚举外', { input: ['video'] }],
    ['thinkingLevelMap 显式 null（接口不含 null）', { thinkingLevelMap: null }],
    ['thinkingLevelMap 数组冒充 Record', { thinkingLevelMap: ['high'] }],
    ['thinkingLevelMap 值非法类型', { thinkingLevelMap: { high: 3 } }],
  ]

  for (const [label, overrides] of cases) {
    it(`${label} → 整体拒绝`, () => {
      expect(isRemoteProvidersConfig(withModel(overrides))).toBe(false)
    })
  }
})

describe('isRemoteProvidersConfig provider 级字段（既有行为防回归）', () => {
  it('provider id 空串 / name 非 string 拒绝', () => {
    const badId = fullConfig() as { providers: Array<Record<string, unknown>> }
    badId.providers[0].id = ''
    expect(isRemoteProvidersConfig(badId)).toBe(false)

    const badName = fullConfig() as { providers: Array<Record<string, unknown>> }
    badName.providers[0].name = 42
    expect(isRemoteProvidersConfig(badName)).toBe(false)
  })

  it('provider 可选标量字段类型漂移拒绝', () => {
    const badApi = fullConfig() as { providers: Array<Record<string, unknown>> }
    badApi.providers[0].api = 123
    expect(isRemoteProvidersConfig(badApi)).toBe(false)
  })

  it('models 非数组 / 元素非对象拒绝', () => {
    const badModels = fullConfig() as { providers: Array<Record<string, unknown>> }
    badModels.providers[0].models = 'm1'
    expect(isRemoteProvidersConfig(badModels)).toBe(false)

    const badElement = fullConfig() as { providers: Array<{ models: unknown[] }> }
    badElement.providers[0].models[0] = 'm1'
    expect(isRemoteProvidersConfig(badElement)).toBe(false)
  })
})
})
