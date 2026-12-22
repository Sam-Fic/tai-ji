// model-tiers 契约纯函数测试（mock 型纯逻辑，零 IO）。
// 覆盖：id 形态闸 / 写侧九类非法拒绝（B7 语义单源）/ 读侧三态与不回落（B9 语义）
// / expandTierRef 三类失败信封与透传 / 进程级解析槽（C-ext-06 形态）。
// model-ref 判据单源（原 model-ref.test.ts 并簇入本文件——同包纯模块同闸测试面）：
// parseModelRef 白名单后缀剥离 / 多斜杠 id / 非白名单冒号保形（ollama tag）；
// isPureModelRef 四判据（provider 段非空、id 段非空、无空白、无 :level 白名单后缀）。
import { afterEach, describe, expect, it } from 'vitest'

import { isPureModelRef, parseModelRef } from './model-ref'
import {
  MODEL_TIER_ID_PATTERN,
  MODEL_TIERS_VERSION,
  MODEL_TIER_RESOLVER_SLOT_KEY,
  expandTierParam,
  expandTierRef,
  getModelTiersConfigPath,
  modelTierTrailLine,
  parseModelTierTable,
  registerModelTierResolver,
  resolveEffectiveTable,
  resolveModelTierRefSync,
  tierMissHintLine,
  validateModelTiers,
  type ModelTierTableRead,
} from './model-tiers'

const ALLOWED = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

const okTable = (tiers: Array<{ id: string; model: string; thinkingLevel?: string }>) => ({
  version: 1 as const,
  tiers,
})

const okRead = (tiers: Array<{ id: string; model: string; thinkingLevel?: string }>, source: 'session' | 'global' = 'global'): ModelTierTableRead => ({
  status: 'ok',
  source,
  table: okTable(tiers),
})

describe('MODEL_TIER_ID_PATTERN', () => {
  it('合法形态：2-24 字符、小写字母开头、含 _ - 数字', () => {
    expect(MODEL_TIER_ID_PATTERN.test('fast')).toBe(true)
    expect(MODEL_TIER_ID_PATTERN.test('deep-think_2')).toBe(true)
    expect(MODEL_TIER_ID_PATTERN.test('a'.repeat(24))).toBe(true)
  })

  it('非法形态：空串/单字符/大写/含 / 或 : / 25 字符/数字开头', () => {
    expect(MODEL_TIER_ID_PATTERN.test('')).toBe(false)
    expect(MODEL_TIER_ID_PATTERN.test('a')).toBe(false)
    expect(MODEL_TIER_ID_PATTERN.test('Fast')).toBe(false)
    expect(MODEL_TIER_ID_PATTERN.test('a/b')).toBe(false)
    expect(MODEL_TIER_ID_PATTERN.test('a:b')).toBe(false)
    expect(MODEL_TIER_ID_PATTERN.test('a'.repeat(25))).toBe(false)
    expect(MODEL_TIER_ID_PATTERN.test('1fast')).toBe(false)
  })
})

describe('validateModelTiers（写侧）', () => {
  it('合法表 → ok 且 version 补齐、thinkingLevel 缺席剥离', () => {
    const result = validateModelTiers(
      [{ id: 'fast', model: 'mockllm/mock-fast', thinkingLevel: 'medium' }, { id: 'deep', model: 'mockllm/mock-deep' }],
      { allowedThinkingLevels: ALLOWED },
    )
    expect(result).toEqual({
      ok: true,
      table: okTable([
        { id: 'fast', model: 'mockllm/mock-fast', thinkingLevel: 'medium' },
        { id: 'deep', model: 'mockllm/mock-deep' },
      ]),
    })
  })

  it('七种非法名逐条拒绝（首字符非小写字母/含 / /含 : /大写/25 字符/重名/空串）', () => {
    const invalidNames = ['1fast', 'a/b', 'a:b', 'Fast', 'a'.repeat(25), '', 'x']
    for (const name of invalidNames) {
      const result = validateModelTiers([{ id: name, model: 'mockllm/mock-fast' }], { allowedThinkingLevels: ALLOWED })
      expect(result.ok, `name=${JSON.stringify(name)}`).toBe(false)
    }
    const dup = validateModelTiers(
      [{ id: 'fast', model: 'mockllm/mock-fast' }, { id: 'fast', model: 'mockllm/mock-deep' }],
      { allowedThinkingLevels: ALLOWED },
    )
    expect(dup.ok).toBe(false)
    if (!dup.ok) expect(dup.errors.some((e) => e.includes('duplicated'))).toBe(true)
  })

  it('model 带 :level 后缀 / 缺 provider 段 → 拒绝', () => {
    const withLevel = validateModelTiers([{ id: 'fast', model: 'mockllm/mock-fast:medium' }], { allowedThinkingLevels: ALLOWED })
    expect(withLevel.ok).toBe(false)
    const bare = validateModelTiers([{ id: 'fast', model: 'mock-fast' }], { allowedThinkingLevels: ALLOWED })
    expect(bare.ok).toBe(false)
  })

  it('model 单源判据放行：多斜杠 id 与 ollama tag（B-1：不再拒合法网关型 modelId）', () => {
    expect(
      validateModelTiers([{ id: 'fast', model: 'openrouter/anthropic/claude-x' }], { allowedThinkingLevels: ALLOWED }).ok,
    ).toBe(true)
    expect(validateModelTiers([{ id: 'fast', model: 'ollama/llama3:8b' }], { allowedThinkingLevels: ALLOWED }).ok).toBe(true)
  })

  it('model 拒因分形：:level 后缀拒且文案指后缀；形态不符拒且不误说后缀（B-1 文案）', () => {
    const withLevel = validateModelTiers([{ id: 'fast', model: 'a/b:high' }], { allowedThinkingLevels: ALLOWED })
    expect(withLevel.ok).toBe(false)
    if (!withLevel.ok) expect(withLevel.errors[0]).toContain(':high" suffix')
    for (const bad of ['a/', 'a b/c', 'a/b c', 'no-slash']) {
      const r = validateModelTiers([{ id: 'fast', model: bad }], { allowedThinkingLevels: ALLOWED })
      expect(r.ok, `model=${JSON.stringify(bad)}`).toBe(false)
      if (!r.ok) {
        expect(r.errors[0]).toContain('provider/modelId')
        expect(r.errors[0], `model=${JSON.stringify(bad)} 不应误指 :level 后缀`).not.toContain('suffix')
      }
    }
  })

  it('统一投影：schema 外多余键两侧一致剥除，有 thinkingLevel 也不例外（C-8）', () => {
    const withLevel = validateModelTiers([{ id: 'fast', model: 'a/b', thinkingLevel: 'high', extra: 1 }], {
      allowedThinkingLevels: ALLOWED,
    })
    expect(withLevel.ok).toBe(true)
    if (withLevel.ok) expect(withLevel.table.tiers[0]).toEqual({ id: 'fast', model: 'a/b', thinkingLevel: 'high' })
    const noLevel = validateModelTiers([{ id: 'fast', model: 'a/b', extra: 1 }], { allowedThinkingLevels: ALLOWED })
    expect(noLevel.ok).toBe(true)
    if (noLevel.ok) expect(noLevel.table.tiers[0]).toEqual({ id: 'fast', model: 'a/b' })
  })

  it('thinkingLevel 不在调用方枚举 → 拒绝（枚举由调用方传入）', () => {
    const result = validateModelTiers([{ id: 'fast', model: 'mockllm/mock-fast', thinkingLevel: 'ultra' }], {
      allowedThinkingLevels: ALLOWED,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.errors[0]).toContain('allowed levels')
  })

  it('空表合法（= 清空档位）', () => {
    expect(validateModelTiers([], { allowedThinkingLevels: ALLOWED })).toEqual({ ok: true, table: { version: 1, tiers: [] } })
  })

  it('非数组非 {tiers} 输入 → errors 单条', () => {
    expect(validateModelTiers('nope', { allowedThinkingLevels: ALLOWED }).ok).toBe(false)
    expect(validateModelTiers(null, { allowedThinkingLevels: ALLOWED }).ok).toBe(false)
  })

  it('对象形态 version ≠ 1 → 拒绝；数组形态缺省 version 补 1', () => {
    const bad = validateModelTiers({ version: 2, tiers: [] }, { allowedThinkingLevels: ALLOWED })
    expect(bad.ok).toBe(false)
    const good = validateModelTiers({ tiers: [{ id: 'fast', model: 'p/m' }] }, { allowedThinkingLevels: ALLOWED })
    expect(good.ok).toBe(true)
  })
})

describe('parseModelTierTable（读侧）', () => {
  const opts = { allowedThinkingLevels: ALLOWED }
  it('合法内容 → ok；version ≠ 1 按 invalid 不猜', () => {
    expect(parseModelTierTable(okTable([{ id: 'fast', model: 'p/m' }]), opts).ok).toBe(true)
    const v2 = parseModelTierTable({ version: 2, tiers: [] }, opts)
    expect(v2.ok).toBe(false)
    if (!v2.ok) expect(v2.reason).toContain('unsupported version')
  })

  it('tiers 非数组 / 顶层非对象 → reason', () => {
    expect(parseModelTierTable({ version: 1, tiers: 'x' }, opts).ok).toBe(false)
    expect(parseModelTierTable([1, 2], opts).ok).toBe(false)
  })

  it('损坏条目 → reason 含字段路径；重名 → reason', () => {
    const badId = parseModelTierTable({ version: 1, tiers: [{ id: 'Bad', model: 'p/m' }] }, opts)
    expect(badId.ok).toBe(false)
    if (!badId.ok) expect(badId.reason).toContain('tiers[0].id')
    const dup = parseModelTierTable({ version: 1, tiers: [{ id: 'aa', model: 'p/m' }, { id: 'aa', model: 'p/n' }] }, opts)
    expect(dup.ok).toBe(false)
    if (!dup.ok) expect(dup.reason).toContain('duplicated')
  })

  it('读侧 thinkingLevel 也闸枚举（B-P1：手改文件绕过写侧，非法值整表拒收）', () => {
    const weird = parseModelTierTable({ version: 1, tiers: [{ id: 'fast', model: 'p/m', thinkingLevel: 'ultra' }] }, opts)
    expect(weird.ok).toBe(false)
    if (!weird.ok) {
      expect(weird.reason).toContain('tiers[0].thinkingLevel')
      expect(weird.reason).toContain('ultra')
    }
    // 枚举内值合法；换行/标签原文（不可枚举）同样拒收
    expect(parseModelTierTable(okTable([{ id: 'fast', model: 'p/m', thinkingLevel: 'high' }]), opts).ok).toBe(true)
    const multiline = parseModelTierTable(
      { version: 1, tiers: [{ id: 'fast', model: 'p/m', thinkingLevel: 'high\n<script>' }] },
      opts,
    )
    expect(multiline.ok).toBe(false)
  })

  it('读侧同判：多斜杠 id / ollama tag 放行，:level 后缀拒（B-1 写读同规）', () => {
    expect(
      parseModelTierTable({ version: 1, tiers: [{ id: 'fast', model: 'openrouter/anthropic/claude-x' }] }, opts).ok,
    ).toBe(true)
    expect(parseModelTierTable({ version: 1, tiers: [{ id: 'fast', model: 'ollama/llama3:8b' }] }, opts).ok).toBe(true)
    const bad = parseModelTierTable({ version: 1, tiers: [{ id: 'fast', model: 'a/b:high' }] }, opts)
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.reason).toContain(':high" suffix')
  })

  it('读侧同投影：extra 键无论有无 thinkingLevel 一律剥除（C-8 写读两侧一致）', () => {
    const withLevel = parseModelTierTable(
      { version: 1, tiers: [{ id: 'fast', model: 'p/m', thinkingLevel: 'high', extra: 1 }] },
      opts,
    )
    expect(withLevel.ok).toBe(true)
    if (withLevel.ok) expect(withLevel.table.tiers[0]).toEqual({ id: 'fast', model: 'p/m', thinkingLevel: 'high' })
    const noLevel = parseModelTierTable({ version: 1, tiers: [{ id: 'fast', model: 'p/m', extra: 1 }] }, opts)
    expect(noLevel.ok).toBe(true)
    if (noLevel.ok) expect(noLevel.table.tiers[0]).toEqual({ id: 'fast', model: 'p/m' })
  })
})

describe('resolveEffectiveTable（三态 + 不回落）', () => {
  const content = (tiers: unknown, path: string) => ({ kind: 'content' as const, raw: JSON.stringify({ version: 1, tiers }), path })
  const missing = { kind: 'missing' as const } as const

  it('会话覆盖存在 → 整表取代全局（source session）', () => {
    const read = resolveEffectiveTable(
      content([{ id: 'fast', model: 's/m' }], '/session/model-tiers.json'),
      content([{ id: 'fast', model: 'g/m' }], '/global/model-tiers.json'),
      { allowedThinkingLevels: ALLOWED },
    )
    expect(read).toMatchObject({ status: 'ok', source: 'session' })
    if (read.status === 'ok') expect(read.table.tiers[0]?.model).toBe('s/m')
  })

  it('会话缺失 → 全局三态；都缺失 → empty（source none）', () => {
    const fromGlobal = resolveEffectiveTable(missing, content([{ id: 'fast', model: 'g/m' }], '/g.json'), { allowedThinkingLevels: ALLOWED })
    expect(fromGlobal).toMatchObject({ status: 'ok', source: 'global' })
    expect(resolveEffectiveTable(missing, missing, { allowedThinkingLevels: ALLOWED })).toEqual({ status: 'empty', source: 'none' })
  })

  it('会话损坏 → invalid 带路径与原因，不回落全局（B9）', () => {
    const corrupt = { kind: 'content' as const, raw: '{not json', path: '/session/model-tiers.json' }
    const read = resolveEffectiveTable(corrupt, content([{ id: 'fast', model: 'g/m' }], '/g.json'), { allowedThinkingLevels: ALLOWED })
    expect(read).toMatchObject({ status: 'invalid', source: 'session', path: '/session/model-tiers.json' })
    if (read.status === 'invalid') expect(read.reason).toContain('invalid JSON')
  })

  it('会话缺失 + 全局损坏 → invalid（source global）', () => {
    const schemaOut = { kind: 'content' as const, raw: JSON.stringify({ version: 9, tiers: [] }), path: '/g.json' }
    const read = resolveEffectiveTable(missing, schemaOut, { allowedThinkingLevels: ALLOWED })
    expect(read).toMatchObject({ status: 'invalid', source: 'global', path: '/g.json' })
  })
})

describe('expandTierRef（E2 展开单点）', () => {
  const tiers = [
    { id: 'fast', model: 'mockllm/mock-fast', thinkingLevel: 'medium' },
    { id: 'deep', model: 'mockllm/mock-deep' },
  ]
  const read = okRead(tiers)

  it('含 / → 具体模型串透传（表存在也不劫持）', () => {
    expect(expandTierRef(read, 'mockllm/mock-deep:low')).toEqual({ kind: 'model', ref: 'mockllm/mock-deep:low' })
  })

  it('命中 → 展开为 model + 档位自带 thinkingLevel（缺席省略）', () => {
    expect(expandTierRef(read, 'fast')).toEqual({ kind: 'tier', id: 'fast', model: 'mockllm/mock-fast', thinkingLevel: 'medium' })
    expect(expandTierRef(read, 'deep')).toEqual({ kind: 'tier', id: 'deep', model: 'mockllm/mock-deep' })
  })

  it('未命中 → tier_not_found + 可用档位码点序', () => {
    const err = expandTierRef(okRead([{ id: 'zeta', model: 'p/m' }, { id: 'alpha', model: 'p/n' }]), 'nope')
    expect(err).toMatchObject({ kind: 'error', code: 'tier_not_found', availableTierIds: ['alpha', 'zeta'] })
    if (err.kind === 'error') expect(err.message).toContain('Available tiers: alpha, zeta')
  })

  it('空表 → no_tiers；empty 表 → no_tiers', () => {
    expect(expandTierRef(okRead([]), 'fast')).toMatchObject({ kind: 'error', code: 'no_tiers' })
    expect(expandTierRef({ status: 'empty', source: 'none' }, 'fast')).toMatchObject({ kind: 'error', code: 'no_tiers' })
  })

  it('invalid → tier_table_invalid 带 path + reason + 恢复动作；含 / 仍透传', () => {
    const invalid: ModelTierTableRead = { status: 'invalid', source: 'session', path: '/x/model-tiers.json', reason: 'bad' }
    const err = expandTierRef(invalid, 'fast')
    expect(err).toMatchObject({ kind: 'error', code: 'tier_table_invalid' })
    if (err.kind === 'error') {
      expect(err.message).toContain('/x/model-tiers.json')
      expect(err.message).toContain('No dispatch was performed')
    }
    expect(expandTierRef(invalid, 'p/m')).toEqual({ kind: 'model', ref: 'p/m' })
  })
})

describe('进程级解析槽（C-ext-06 形态）', () => {
  afterEach(() => {
    registerModelTierResolver(undefined)
  })

  it('槽键是 Symbol.for 字面量（跨 jiti 多实例同槽）', () => {
    expect(MODEL_TIER_RESOLVER_SLOT_KEY).toBe(Symbol.for('@zhushanwen/extension-protocol.modelTierResolver'))
  })

  it('未注册 → resolveModelTierRefSync no_tiers 信封（槽读取器不外暴，消费只经槽展开单点）', () => {
    registerModelTierResolver(undefined)
    const result = resolveModelTierRefSync('fast')
    expect(result).toMatchObject({ kind: 'error', code: 'no_tiers' })
    if (result.kind === 'error') expect(result.message).toContain('resolver')
  })

  it('注册后经槽消费同一决议；拆除后回落未注册语义', () => {
    registerModelTierResolver((raw) => expandTierRef(okRead([{ id: 'fast', model: 'p/f', thinkingLevel: 'low' }]), raw))
    expect(resolveModelTierRefSync('fast')).toMatchObject({ kind: 'tier', model: 'p/f', thinkingLevel: 'low' })
    registerModelTierResolver(undefined)
    expect(resolveModelTierRefSync('fast').kind).toBe('error')
  })

  it('版本常量 = 1（文件唯一合法版本）', () => {
    expect(MODEL_TIERS_VERSION).toBe(1)
  })

  it('全局表路径公式：agentDir/config/model-tiers.json', () => {
    expect(getModelTiersConfigPath('/home/u/.taiji/agent')).toBe('/home/u/.taiji/agent/config/model-tiers.json')
  })
})

describe('modelTierTrailLine（溯源行单源，C-P1）', () => {
  it('格式：tier "<id>" → "<configured model>"（与壳路径/三入口同一份）', () => {
    expect(modelTierTrailLine('fast', 'mockllm/mock-fast')).toBe('tier "fast" → "mockllm/mock-fast"')
  })
})

describe('expandTierParam（结构体形入口共用合成，E13 run 级 / E14 managed session）', () => {
  afterEach(() => {
    registerModelTierResolver(undefined)
  })

  const installResolver = () =>
    registerModelTierResolver((raw) =>
      expandTierRef(
        okRead([
          { id: 'fast', model: 'p/fast', thinkingLevel: 'medium' },
          { id: 'deep', model: 'p/deep' },
        ]),
        raw,
      ),
    )

  it('档位名命中 → model 回写 provider/modelId + thinkingLevel 缺省注入 + 返回溯源行（C-P1）', () => {
    installResolver()
    const params: { model?: string; thinkingLevel?: string } = { model: 'fast' }
    const outcome = expandTierParam(params)
    expect(outcome).toEqual({ kind: 'expanded', trail: 'tier "fast" → "p/fast"' })
    expect(params.model).toBe('p/fast')
    expect(params.thinkingLevel).toBe('medium')
  })

  it('调用方显式 thinkingLevel 优先于档位自带值', () => {
    installResolver()
    const params: { model?: string; thinkingLevel?: string } = { model: 'fast', thinkingLevel: 'low' }
    expandTierParam(params)
    expect(params.model).toBe('p/fast')
    expect(params.thinkingLevel).toBe('low')
  })

  it('档位无自带 thinkingLevel → 不注入（缺省语义归下游模型裁决）', () => {
    installResolver()
    const params: { model?: string; thinkingLevel?: string } = { model: 'deep' }
    expandTierParam(params)
    expect(params.model).toBe('p/deep')
    expect('thinkingLevel' in params ? params.thinkingLevel : undefined).toBeUndefined()
  })

  it('含 "/" 具体模型串透传（不重建对象，thinkingLevel 不被触碰；返回 none）', () => {
    installResolver()
    const params: { model?: string; thinkingLevel?: string } = { model: 'p/other:low', thinkingLevel: 'high' }
    expect(expandTierParam(params)).toEqual({ kind: 'none' })
    expect(params.model).toBe('p/other:low')
    expect(params.thinkingLevel).toBe('high')
  })

  it('无 model 字段 / undefined → 直接返回（九工具共用骨架短路）', () => {
    installResolver()
    const params: { model?: string; thinkingLevel?: string } = {}
    expandTierParam(params)
    expect(params.model).toBeUndefined()
  })

  it('未定义档位名 → miss 透传（params 零改动，携带 raw + 可用档位清单供下游前置语境行）', () => {
    // 档位门不终审（错误链不截断裁决）：miss 态由调用方交下游 concrete-ref 裁决链终审。
    installResolver()
    const params: { model?: string; thinkingLevel?: string } = { model: 'nope', thinkingLevel: 'low' }
    expect(expandTierParam(params)).toEqual({
      kind: 'miss',
      miss: { raw: 'nope', availableTierIds: ['deep', 'fast'] },
    })
    expect(params.model).toBe('nope')
    expect(params.thinkingLevel).toBe('low')
  })

  it('tierMissHintLine（错误回执表第 5 行单源）：有档位/无档位两形', () => {
    expect(tierMissHintLine('nope', ['deep', 'fast'])).toContain('Available tiers: deep, fast')
    expect(tierMissHintLine('fast', [])).toContain('this session has no model tiers configured')
  })

  it('tier_table_invalid → 仍 throw 前缀（表坏是真故障，不透传）', () => {
    registerModelTierResolver((raw) =>
      expandTierRef({ status: 'invalid', source: 'global', path: '/x/t.json', reason: 'boom' }, raw),
    )
    expect(() => expandTierParam({ model: 'fast' })).toThrow(/^tier_table_invalid: /)
  })

  it('槽未注册 → throw no_tiers 前缀（显式不当空表）', () => {
    registerModelTierResolver(undefined)
    const params: { model?: string; thinkingLevel?: string } = { model: 'fast' }
    expect(() => expandTierParam(params)).toThrow(/^no_tiers: /)
  })
})

// ---- model-ref 判据单源（原 model-ref.test.ts 并簇）------------------------

const REF_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const refOpts = { allowedThinkingLevels: REF_LEVELS }

describe('parseModelRef（语法单点，无损）', () => {
  it('两段引用：provider/id 切分', () => {
    expect(parseModelRef('mockllm/mock-fast', refOpts)).toEqual({
      input: 'mockllm/mock-fast',
      ref: 'mockllm/mock-fast',
      provider: 'mockllm',
      id: 'mock-fast',
    })
  })

  it('多斜杠 id：第一个 / 切分，其余属 id（网关型 modelId 放行，B-1）', () => {
    const parsed = parseModelRef('openrouter/anthropic/claude-x', refOpts)
    expect(parsed).toMatchObject({ ref: 'openrouter/anthropic/claude-x', provider: 'openrouter', id: 'anthropic/claude-x' })
    expect(parsed.thinkingLevel).toBeUndefined()
  })

  it('白名单 :level 后缀剥离并随串返回；非白名单冒号仍属 id（ollama tag）', () => {
    expect(parseModelRef('a/b:high', refOpts)).toMatchObject({ ref: 'a/b', thinkingLevel: 'high' })
    expect(parseModelRef('ollama/llama3:8b', refOpts)).toMatchObject({ ref: 'ollama/llama3:8b', id: 'llama3:8b' })
  })

  it('无斜杠 / 首位斜杠 → provider/id 均空串（不切分；形态判定交给 isPureModelRef）', () => {
    expect(parseModelRef('m', refOpts)).toMatchObject({ provider: '', id: '' })
    expect(parseModelRef('/m', refOpts)).toMatchObject({ provider: '', id: '' })
  })

  it('空白名单不退化成「剥掉末尾冒号」', () => {
    const parsed = parseModelRef('a/b:', { allowedThinkingLevels: [] })
    expect(parsed).toMatchObject({ ref: 'a/b:', id: 'b:' })
    expect(parsed.thinkingLevel).toBeUndefined()
  })
})

describe('isPureModelRef（纯 provider/modelId 引用判据，无 :level 后缀）', () => {
  it('放行：两段 / 多斜杠 id / ollama tag / 尾部非白名单冒号', () => {
    expect(isPureModelRef('p/m', refOpts)).toBe(true)
    expect(isPureModelRef('openrouter/anthropic/claude-x', refOpts)).toBe(true)
    expect(isPureModelRef('ollama/llama3:8b', refOpts)).toBe(true)
    expect(isPureModelRef('a/b:high:not-a-level', refOpts)).toBe(true)
  })

  it('拒绝：:level 白名单后缀 / 缺 provider 段 / 空 id 段 / 无斜杠 / 含空白', () => {
    expect(isPureModelRef('a/b:high', refOpts)).toBe(false)
    expect(isPureModelRef('/m', refOpts)).toBe(false)
    expect(isPureModelRef('a/', refOpts)).toBe(false)
    expect(isPureModelRef('m', refOpts)).toBe(false)
    expect(isPureModelRef('a b/c', refOpts)).toBe(false)
    expect(isPureModelRef('a/b c', refOpts)).toBe(false)
    expect(isPureModelRef(' a/b', refOpts)).toBe(false)
    expect(isPureModelRef('a/b\n', refOpts)).toBe(false)
    expect(isPureModelRef('', refOpts)).toBe(false)
  })
})
