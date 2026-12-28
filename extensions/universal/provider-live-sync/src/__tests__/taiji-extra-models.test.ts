/**
 * taiji-extra-models 纯逻辑单测（默认单测组：零 mkdtemp、零真进程、零计时）。
 *
 * 被测面 = 附加段 provider 实例的模型源计算：域 guard 与 envelope 解析（runtime
 * remote-provider-metadata 的镜像）/ 模板 ⊕ 远程补丁合并 / 归一为 pi 注册定义（缺省值
 * 填充；实例网关逐条改写随 2026-12-04 设计修订撤除——端点随 provider 定义）/ 实例桥对
 * 附加段实例的注册面映射（toRegistrationPlan 的第二入参用内存源注入——读侧 IO 的用例
 * 在 instances-bridge.test.ts，集成门控组）。
 *
 * 与 runtime 侧的逐输入对拍不在这里：runtime 的 remote-provider-metadata.test.ts 持有对拍
 * 用例（runtime 测试 import 扩展侧纯函数叶子的先例形态），单侧漂移在那边红灯。
 */
import { describe, it, expect } from 'vitest'
import { getBuiltinProviders } from '@earendil-works/pi-ai/providers/all'
import type { ProviderModelConfig } from '@earendil-works/pi-coding-agent'

import { toRegistrationPlan, type ProviderInstance } from '../instances-bridge.ts'
import {
  getProviderMetadataEntry,
  isProviderModelMetadataConfig,
  mergeTemplateModels,
  parseProviderModelMetadataEnvelope,
  resolveTaijiExtraModels,
  toModelDefinition,
  type ProviderModelMetadataEntry,
} from '../taiji-extra-models.ts'
import { TAIJI_EXTRA_TEMPLATES, type TaijiExtraTemplate } from '../taiji-extra-templates.ts'
import { memoryTaijiExtraSource } from './taiji-extra-testkit.ts'

// ── 夹具 ──────────────────────────────────────────────

/** 手工模板：字段形态与快照 summarizeModel 同构，含「未声明写 null」的两种可选字段。 */
const TEMPLATE: TaijiExtraTemplate = {
  id: 'extra-demo',
  name: 'Extra Demo',
  api: 'openai-completions',
  baseUrl: 'https://extra.example.com/v1',
  models: [
    {
      id: 'm-pro',
      name: 'm-pro',
      api: 'openai-completions',
      baseUrl: 'https://extra.example.com/v1',
      reasoning: true,
      input: ['text', 'image'],
      cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
      contextWindow: 200000,
      maxTokens: 64000,
      thinkingLevelMap: { off: 'off', high: 'high' },
      compat: null,
    },
    {
      id: 'm-flash',
      name: 'm-flash',
      api: 'openai-completions',
      baseUrl: 'https://extra.example.com/v1',
      reasoning: false,
      input: ['text'],
      cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 8000,
      thinkingLevelMap: null,
      compat: null,
    },
  ],
}

const VALID_CONFIG = {
  version: 1,
  providers: [
    {
      id: 'extra-demo',
      models: [{ id: 'm-pro', maxTokens: 64000, reasoning: true }],
      removeModels: ['m-flash'],
    },
  ],
}

/** 域缓存 envelope（runtime remote-config-fetch 落盘形态）。 */
function envelope(data: unknown): string {
  return JSON.stringify({ version: 1, checkedAt: 1, source: 'github', etags: {}, data })
}

type OkPlan = Extract<ReturnType<typeof toRegistrationPlan>, { status: 'ok' }>['plan']

function planOrFail(instance: Parameters<typeof toRegistrationPlan>[0], taijiExtra: Parameters<typeof toRegistrationPlan>[1]): OkPlan {
  const result = toRegistrationPlan(instance, taijiExtra)
  if (result.status !== 'ok') throw new Error(`expected a registration plan, got skip: ${result.reason}`)
  return result.plan
}

/** 调用注册面上的 refreshModels 钩子（pi 在每次注册表刷新时调它；context 本桥不消费）。 */
function callHook(plan: OkPlan): Promise<ProviderModelConfig[] | undefined> {
  const hook = plan.config.refreshModels
  if (hook === undefined) throw new Error('expected a refreshModels hook on the plan')
  return hook({} as Parameters<typeof hook>[0])
}

const OPENDESIGN = TAIJI_EXTRA_TEMPLATES[0]
const templateModelIds = (template: TaijiExtraTemplate) => template.models.map((m) => m.id)

// ── 域 guard（镜像 runtime isProviderModelMetadataConfig）──────────────────────────

describe('isProviderModelMetadataConfig（域 guard，整域拒）', () => {
  it('合法配置 / 空 providers 骨架通过', () => {
    expect(isProviderModelMetadataConfig(VALID_CONFIG)).toBe(true)
    expect(isProviderModelMetadataConfig({ version: 1, providers: [] })).toBe(true)
  })

  it('version 不符 / 非对象 / providers 非数组 → 拒', () => {
    expect(isProviderModelMetadataConfig({ version: 2, providers: [] })).toBe(false)
    expect(isProviderModelMetadataConfig(null)).toBe(false)
    expect(isProviderModelMetadataConfig([])).toBe(false)
    expect(isProviderModelMetadataConfig({ version: 1 })).toBe(false)
  })

  it('未知模型字段（拼写错误）→ 整域拒', () => {
    expect(isProviderModelMetadataConfig({ version: 1, providers: [{ id: 'p', models: [{ id: 'm1', maxToken: 100 }] }] })).toBe(false)
  })

  it('cost 缺字段 → 拒；四字段齐全 → 通过；cost 多出未知键 → 拒', () => {
    expect(isProviderModelMetadataConfig({ version: 1, providers: [{ id: 'p', models: [{ id: 'm1', cost: { input: 1, output: 2, cacheRead: 0 } }] }] })).toBe(false)
    expect(isProviderModelMetadataConfig({ version: 1, providers: [{ id: 'p', models: [{ id: 'm1', cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }] }] })).toBe(true)
    expect(isProviderModelMetadataConfig({ version: 1, providers: [{ id: 'p', models: [{ id: 'm1', cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, tiers: [] } }] }] })).toBe(false)
  })

  it('同一 provider 内重复模型 id / 重复 provider id / 空 id → 拒', () => {
    expect(isProviderModelMetadataConfig({ version: 1, providers: [{ id: 'p', models: [{ id: 'm1' }, { id: 'm1' }] }] })).toBe(false)
    expect(isProviderModelMetadataConfig({ version: 1, providers: [{ id: 'a', models: [] }, { id: 'a', models: [] }] })).toBe(false)
    expect(isProviderModelMetadataConfig({ version: 1, providers: [{ id: '', models: [] }] })).toBe(false)
    expect(isProviderModelMetadataConfig({ version: 1, providers: [{ id: 'p', models: [{ id: '  ' }] }] })).toBe(false)
  })

  it('thinkingLevelMap 内层 null 合法，整体 null / 非法 value → 拒', () => {
    expect(isProviderModelMetadataConfig({ version: 1, providers: [{ id: 'p', models: [{ id: 'm1', thinkingLevelMap: { off: 'off', medium: null } }] }] })).toBe(true)
    expect(isProviderModelMetadataConfig({ version: 1, providers: [{ id: 'p', models: [{ id: 'm1', thinkingLevelMap: null }] }] })).toBe(false)
    expect(isProviderModelMetadataConfig({ version: 1, providers: [{ id: 'p', models: [{ id: 'm1', thinkingLevelMap: { off: 1 } }] }] })).toBe(false)
  })

  it('数值字段非正整数 / input 非法成员 / headers 非字符串 / 段级未知键 → 拒', () => {
    const withModel = (model: Record<string, unknown>) => ({ version: 1, providers: [{ id: 'p', models: [{ id: 'm1', ...model }] }] })
    expect(isProviderModelMetadataConfig(withModel({ maxTokens: 0 }))).toBe(false)
    expect(isProviderModelMetadataConfig(withModel({ contextWindow: 1.5 }))).toBe(false)
    expect(isProviderModelMetadataConfig(withModel({ input: ['text', 'video'] }))).toBe(false)
    expect(isProviderModelMetadataConfig(withModel({ headers: { 'X-A': 1 } }))).toBe(false)
    expect(isProviderModelMetadataConfig({ version: 1, providers: [{ id: 'p', models: [], removeModels: [1] }] })).toBe(false)
    expect(isProviderModelMetadataConfig({ version: 1, providers: [{ id: 'p', models: [], bogus: 1 }] })).toBe(false)
  })
})

// ── envelope 解析 ──────────────────────────────────────────────

describe('parseProviderModelMetadataEnvelope', () => {
  it('合法 envelope + 过 guard 的 data → ok/config；取段命中与未命中', () => {
    const read = parseProviderModelMetadataEnvelope(envelope(VALID_CONFIG))
    expect(read).toEqual({ status: 'ok', config: VALID_CONFIG, rejected: false })
    if (read.status !== 'ok' || read.config === undefined) throw new Error('expected config')
    expect(getProviderMetadataEntry(read.config, 'extra-demo')?.models).toHaveLength(1)
    expect(getProviderMetadataEntry(read.config, 'nope')).toBeUndefined()
    expect(getProviderMetadataEntry(undefined, 'extra-demo')).toBeUndefined()
  })

  it('envelope 合法但 data 被 guard 拒 → ok + undefined（无补丁，不部分采纳）', () => {
    const read = parseProviderModelMetadataEnvelope(envelope({ version: 1, providers: [{ id: 'p', models: [{ id: 'm1', bogusKey: 1 }] }] }))
    expect(read).toEqual({ status: 'ok', config: undefined, rejected: true })
  })

  it('非法 JSON / 顶层非对象 / envelope 缺字段 → corrupt', () => {
    expect(parseProviderModelMetadataEnvelope('{ not json')).toEqual({ status: 'corrupt', reason: 'invalid JSON' })
    expect(parseProviderModelMetadataEnvelope('[]').status).toBe('corrupt')
    expect(parseProviderModelMetadataEnvelope(JSON.stringify({ version: 1, data: VALID_CONFIG })).status).toBe('corrupt')
    expect(parseProviderModelMetadataEnvelope(JSON.stringify({ checkedAt: 1 })).status).toBe('corrupt')
  })
})

// ── 合并（镜像 runtime applyProviderModelMetadata + templateModelToDefinition）──────

describe('mergeTemplateModels', () => {
  it('无补丁 → 模板原样（新数组，内容逐字段相等）', () => {
    const out = mergeTemplateModels(TEMPLATE.models, undefined)
    expect(out.map((m) => m.id)).toEqual(['m-pro', 'm-flash'])
    expect(out[0]).toEqual({ ...TEMPLATE.models[0], compat: undefined })
    expect(out[1]).toEqual({ ...TEMPLATE.models[1], thinkingLevelMap: undefined, compat: undefined })
    expect(out[0]).not.toBe(TEMPLATE.models[0])
  })

  it('同 id 字段级浅覆盖（未提及字段保留模板值）', () => {
    const out = mergeTemplateModels(TEMPLATE.models, { id: 'extra-demo', models: [{ id: 'm-pro', maxTokens: 64000 }] })
    const pro = out.find((m) => m.id === 'm-pro')
    expect(pro?.maxTokens).toBe(64000)
    expect(pro?.contextWindow).toBe(200000)
    expect(pro?.reasoning).toBe(true)
  })

  it('新 id 追加在末尾；模板原有顺序不变', () => {
    const out = mergeTemplateModels(TEMPLATE.models, { id: 'extra-demo', models: [{ id: 'new-model', name: 'New' }] })
    expect(out.map((m) => m.id)).toEqual(['m-pro', 'm-flash', 'new-model'])
  })

  it('removeModels 剔除模板条目，也拦住同段追加的新 id', () => {
    const out = mergeTemplateModels(TEMPLATE.models, { id: 'extra-demo', models: [{ id: 'ghost' }], removeModels: ['m-flash', 'ghost'] })
    expect(out.map((m) => m.id)).toEqual(['m-pro'])
  })

  it('cost 整对象替换（不做字段级合并）', () => {
    const out = mergeTemplateModels(TEMPLATE.models, { id: 'extra-demo', models: [{ id: 'm-pro', cost: { input: 9, output: 9, cacheRead: 9, cacheWrite: 9 } }] })
    expect(out[0].cost).toEqual({ input: 9, output: 9, cacheRead: 9, cacheWrite: 9 })
  })

  it('剥 null 键（pi 可选字段不接受 null）+ 滤空 id 条目', () => {
    const out = mergeTemplateModels(
      [...TEMPLATE.models, { ...TEMPLATE.models[1], id: '' }],
      undefined,
    )
    expect(out.map((m) => m.id)).toEqual(['m-pro', 'm-flash'])
    expect('compat' in out[0]).toBe(false)
    expect('thinkingLevelMap' in out[1]).toBe(false)
    expect(out[0].thinkingLevelMap).toEqual({ off: 'off', high: 'high' })
  })
})

// ── 归一为 pi 注册定义 ──────────────────────────────────────────

describe('toModelDefinition / resolveTaijiExtraModels', () => {
  it('远程追加的残缺条目按 pi models.json 路径缺省值补齐', () => {
    const def = toModelDefinition({ id: 'brand-new' }, TEMPLATE)
    expect(def).toEqual({
      id: 'brand-new',
      name: 'brand-new',
      api: 'openai-completions',
      baseUrl: 'https://extra.example.com/v1',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 16384,
    })
  })

  it('模板全字段条目原样保留（剥 null 后不多出键）', () => {
    const [pro, flash] = resolveTaijiExtraModels(TEMPLATE, undefined)
    expect(pro).toEqual({ ...TEMPLATE.models[0], compat: undefined })
    expect(flash).toEqual({ ...TEMPLATE.models[1], thinkingLevelMap: undefined, compat: undefined })
  })

  it('模型级 api / baseUrl 优先；缺省回落模板 provider 级值（端点随 provider 定义，实例侧无覆盖——2026-12-04 设计修订撤除实例网关参数）', () => {
    const [custom, fallback] = resolveTaijiExtraModels(
      { ...TEMPLATE, models: [{ id: 'a', api: 'anthropic-messages', baseUrl: 'https://a.example.com' }, { id: 'b' }] },
      undefined,
    )
    expect(custom.api).toBe('anthropic-messages')
    expect(custom.baseUrl).toBe('https://a.example.com')
    expect(fallback.api).toBe(TEMPLATE.api)
    expect(fallback.baseUrl).toBe(TEMPLATE.baseUrl)
  })

  it('真实模板（opendesign）：14 条、id 序 = 快照序；补丁叠加后同步生效', () => {
    expect(templateModelIds(OPENDESIGN)).toHaveLength(14)
    const patched = resolveTaijiExtraModels(
      OPENDESIGN,
      { id: OPENDESIGN.id, models: [{ id: OPENDESIGN.models[0].id, maxTokens: 1000 }, { id: 'remote-only-model' }], removeModels: [OPENDESIGN.models[1].id] },
    )
    expect(patched.map((m) => m.id)).toEqual([
      OPENDESIGN.models[0].id,
      ...templateModelIds(OPENDESIGN).slice(2),
      'remote-only-model',
    ])
    expect(patched[0].maxTokens).toBe(1000)
    expect(patched.at(-1)?.baseUrl).toBe(OPENDESIGN.baseUrl)
  })
})

// ── 实例桥注册面映射（附加段分型）──────────────────────────────

describe('toRegistrationPlan：附加段实例（instanceOf = taijiExtra 模板）', () => {
  it('前提：opendesign 不在 pi 内置目录（模型源只可能是模板，非 getBuiltinModels 路）', () => {
    expect(OPENDESIGN.id).toBe('opendesign')
    expect((getBuiltinProviders() as string[])).not.toContain(OPENDESIGN.id)
  })

  it('同 id 首实例：显式携带模板清单 + 模板 provider 级 api/baseUrl + 模板名 + 钩子', () => {
    const { source, calls } = memoryTaijiExtraSource()
    const plan = planOrFail({ id: OPENDESIGN.id, instanceOf: OPENDESIGN.id, apiKey: 'sk-first' }, source)
    expect(plan.config).toMatchObject({
      name: OPENDESIGN.name,
      baseUrl: OPENDESIGN.baseUrl,
      api: OPENDESIGN.api,
      apiKey: 'sk-first',
    })
    expect(plan.config.models?.map((m) => m.id)).toEqual(templateModelIds(OPENDESIGN))
    expect(typeof plan.config.refreshModels).toBe('function')
    expect(calls).toEqual([{ templateId: OPENDESIGN.id }])
  })

  it('后缀实例：清单同模板，name 省略（pi 落回 providerId），凭据按实例独立透传', () => {
    const plan = planOrFail({ id: `${OPENDESIGN.id}-2`, instanceOf: OPENDESIGN.id, apiKey: 'sk-second' }, memoryTaijiExtraSource().source)
    expect(plan.config.name).toBeUndefined()
    expect(plan.config.apiKey).toBe('sk-second')
    expect(plan.config.baseUrl).toBe(OPENDESIGN.baseUrl)
    expect(plan.config.models?.map((m) => m.id)).toEqual(templateModelIds(OPENDESIGN))
    expect(typeof plan.config.refreshModels).toBe('function')
  })

  it('实例显式 name 优先于模板名；$ENV 模板凭据原样透传', () => {
    const plan = planOrFail({ id: OPENDESIGN.id, instanceOf: OPENDESIGN.id, name: '工作号', apiKey: '$TEAM_KEY' }, memoryTaijiExtraSource().source)
    expect(plan.config.name).toBe('工作号')
    expect(plan.config.apiKey).toBe('$TEAM_KEY')
  })

  it('实例带存量 baseUrl 键（含全空白）：读侧剥除——provider 级回落模板端点，模型级 = 模板定义值（实例侧无端点改写，2026-12-04 设计修订）', () => {
    for (const baseUrl of ['https://gw.example.com/v1', '   ']) {
      const plan = planOrFail(
        { id: `${OPENDESIGN.id}-2`, instanceOf: OPENDESIGN.id, baseUrl } as Parameters<typeof planOrFail>[0],
        memoryTaijiExtraSource().source,
      )
      expect(plan.config.baseUrl).toBe(OPENDESIGN.baseUrl)
      expect(new Set(plan.config.models?.map((m) => m.baseUrl))).toEqual(new Set([OPENDESIGN.baseUrl]))
    }
  })

  it('远程元数据在注册清单生效：同 id 覆盖 + 新 id 追加 + removeModels 剔除', () => {
    const first = OPENDESIGN.models[0].id
    const second = OPENDESIGN.models[1].id
    const { source } = memoryTaijiExtraSource({ entry: { id: OPENDESIGN.id, models: [{ id: first, maxTokens: 1000 }, { id: 'remote-only' }], removeModels: [second] } })
    const plan = planOrFail({ id: `${OPENDESIGN.id}-2`, instanceOf: OPENDESIGN.id }, source)
    expect(plan.config.models?.map((m) => m.id)).toEqual([first, ...templateModelIds(OPENDESIGN).slice(2), 'remote-only'])
    expect(plan.config.models?.[0].maxTokens).toBe(1000)
  })

  it('钩子每次调用重算：域缓存两次读之间被重写 → 返回新清单', async () => {
    const { source, state } = memoryTaijiExtraSource()
    const plan = planOrFail({ id: `${OPENDESIGN.id}-2`, instanceOf: OPENDESIGN.id }, source)
    expect((await callHook(plan))?.map((m) => m.id)).toEqual(templateModelIds(OPENDESIGN))
    state.entry = { id: OPENDESIGN.id, models: [{ id: 'remote-only' }], removeModels: [OPENDESIGN.models[0].id] }
    expect((await callHook(plan))?.map((m) => m.id)).toEqual([...templateModelIds(OPENDESIGN).slice(1), 'remote-only'])
  })

  it('源读失败（degraded）：注册清单降级纯模板，钩子返回 undefined（pi 保留当前注入）', async () => {
    const { source, state } = memoryTaijiExtraSource({ entry: { id: OPENDESIGN.id, models: [{ id: 'remote-only' }] } })
    state.status = 'degraded'
    const plan = planOrFail({ id: `${OPENDESIGN.id}-2`, instanceOf: OPENDESIGN.id }, source)
    expect(plan.config.models?.map((m) => m.id)).toEqual(templateModelIds(OPENDESIGN))
    expect(await callHook(plan)).toBeUndefined()
  })

  it('源缺席（null）：按无补丁的纯模板注册，不挂钩子', () => {
    const plan = planOrFail({ id: OPENDESIGN.id, instanceOf: OPENDESIGN.id }, null)
    expect(plan.config.models?.map((m) => m.id)).toEqual(templateModelIds(OPENDESIGN))
    expect(plan.config.refreshModels).toBeUndefined()
  })

  it('显式 models override 优先于模板清单且不挂钩子：必填字段按模板清单折叠，存量 baseUrl 键剥除，查无 id 的条目丢弃 + warn', () => {
    const templateModel = OPENDESIGN.models.find((m) => typeof m.id === 'string' && m.id !== '')!
    const override = [
      {
        id: templateModel.id as string,
        name: 'Clipped',
        contextWindow: 123456,
        baseUrl: 'https://gw.example.com',
        api: 'anthropic-messages',
      },
      { id: 'not-in-template', api: 'openai-completions' },
    ]
    const { source } = memoryTaijiExtraSource({ entry: { id: OPENDESIGN.id, models: [{ id: 'remote-only' }] } })
    const plan = planOrFail({ id: `${OPENDESIGN.id}-3`, instanceOf: OPENDESIGN.id, models: override }, source)
    // 折叠源 = 模板 ⊕ 远程元数据合并集：查得到的条目按模板定义兜底 api/baseUrl；查不到的丢弃
    const templateModels = resolveTaijiExtraModels(OPENDESIGN, { id: OPENDESIGN.id, models: [{ id: 'remote-only' }] })
    const base = templateModels.find((m) => m.id === templateModel.id)!
    // 选择条目以 base 完整定义为底折叠（元数据 compat / cost / reasoning 等不丢），条目同型字段值优先；
    // 存量端点键（baseUrl）由读侧剥除，条目带的 gw.example 不进折叠结果
    expect(plan.config.models).toEqual([
      { ...base, name: 'Clipped', contextWindow: 123456, api: 'anthropic-messages' },
    ])
    expect(plan.config.refreshModels).toBeUndefined()
    expect(plan.config.api).toBe(OPENDESIGN.api)
  })

  it('instanceOf 既非 pi 内置也非附加段模板 → 跳过（无模型源可注册）', () => {
    const result = toRegistrationPlan({ id: 'no-such-base', instanceOf: 'no-such-base', apiKey: 'k' }, memoryTaijiExtraSource().source)
    expect(result).toEqual({
      status: 'skipped',
      level: 'warn',
      reason: 'instanceOf "no-such-base" is neither a pi builtin catalog member nor a taijiExtra template — there is no base model set to register',
    })
  })
})

// ── 实例 discoveredModels 注册面映射 ─────────────────

const DISCOVERED_EXTRA_MODEL = {
  id: 'ds-extra-fresh-1',
  name: 'DS Extra Fresh 1',
  api: 'openai-completions',
  baseUrl: 'https://api.deepseek.com',
  contextWindow: 500_000,
  reasoning: true,
  input: ['text'],
  userLocked: true,
  discoveredFromCatalog: true,
}

describe('toRegistrationPlan 并入实例 discoveredModels', () => {
  it('后缀实例：并入初始 config.models 与 refreshModels 钩子结果，保留模型级 baseUrl 且不泄存储标记', async () => {
    const inst: ProviderInstance = { id: 'deepseek-2', instanceOf: 'deepseek', apiKey: 'sk-x', discoveredModels: [DISCOVERED_EXTRA_MODEL] }
    const r = toRegistrationPlan(inst, null)
    expect(r.status).toBe('ok')
    if (r.status !== 'ok') return
    const models = r.plan.config.models ?? []
    expect(models.some(m => m.id === DISCOVERED_EXTRA_MODEL.id)).toBe(true)
    const found = models.find(m => m.id === DISCOVERED_EXTRA_MODEL.id)
    expect(found?.baseUrl).toBe('https://api.deepseek.com')
    expect(found && 'userLocked' in found).toBe(false)
    expect(found && 'discoveredFromCatalog' in found).toBe(false)
    // 原有 base 模型未被顶掉
    expect(models.some(m => m.id === 'deepseek-v4-pro')).toBe(true)

    const hook = r.plan.config.refreshModels
    expect(hook).toBeTypeOf('function')
    if (hook) {
      const refreshed = await hook({} as Parameters<typeof hook>[0])
      expect(refreshed?.some(m => m.id === DISCOVERED_EXTRA_MODEL.id)).toBe(true)
    }
  })

  it('同 id 实例：discoveredModels 非空时转显式清单（base 模型保留），同 id 冲突 base 定义优先', () => {
    const inst: ProviderInstance = {
      id: 'deepseek',
      instanceOf: 'deepseek',
      apiKey: 'sk-x',
      discoveredModels: [
        DISCOVERED_EXTRA_MODEL,
        { ...DISCOVERED_EXTRA_MODEL, id: 'deepseek-v4-pro', name: 'SHOULD_NOT_OVERWRITE_BASE' },
      ],
    }
    const r = toRegistrationPlan(inst, null)
    expect(r.status).toBe('ok')
    if (r.status !== 'ok') return
    const models = r.plan.config.models ?? []
    expect(models.some(m => m.id === DISCOVERED_EXTRA_MODEL.id)).toBe(true)
    const collided = models.find(m => m.id === 'deepseek-v4-pro')
    expect(collided?.name).not.toBe('SHOULD_NOT_OVERWRITE_BASE')
  })

  it('未携带 discoveredModels 的同 id 实例保持原继承语义（config.models 仍为 undefined 省略）', () => {
    const inst: ProviderInstance = { id: 'deepseek', instanceOf: 'deepseek', apiKey: 'sk-x' }
    const r = toRegistrationPlan(inst, null)
    expect(r.status).toBe('ok')
    if (r.status !== 'ok') return
    expect(r.plan.config.models).toBeUndefined()
  })
})
