/**
 * remote-provider-metadata 单测（域 5：附加段 provider 模型元数据补丁）。
 *
 * 红线用例：guard 整域拒（未知键 / 坏 cost / 重复 id / 版本不符）/ 字段级浅覆盖 /
 * cost 与 compat 整对象替换 / 新 id 追加 / removeModels 剔除 / 无数据退化纯快照。
 * 策略同 remote-config-fetch.test.ts（tmp dataDir + resetModules 动态 import）。
 *
 * 末段是 runtime 实现 ↔ provider-live-sync 扩展侧镜像的对拍：pi 子树不能 import runtime
 * 模块，附加段实例的模型源（模板 ⊕ 远程元数据）在扩展侧留了一份镜像实现；镜像的一致性
 * 不靠注释互指，由对拍用例把两侧逐输入比对，单侧漂移即红灯。
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getRemoteConfigCachePath } from '@taiji/shared/provider-store-paths'

// 扩展侧纯函数叶子（零 IO、零运行时依赖）：runtime 包不声明对 provider-live-sync 的
// workspace 依赖，仅为测试 import 而加依赖声明属 phantom dep——跨包源码消费先例 =
// smart-context-config-default-parity.test.ts（同款相对路径 import 扩展侧叶子）。
import * as extraModels from '../../../../../../extensions/universal/provider-live-sync/src/taiji-extra-models.ts'

let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'rpm-test-'))
  vi.stubEnv('TAIJI_AGENT_DATA_DIR', dataDir)
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

async function loadFresh() {
  vi.resetModules()
  return await import('../remote-provider-metadata.js')
}

function writeConfig(data: unknown): void {
  mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
  writeFileSync(
    join(dataDir, 'remote-config', 'provider-model-metadata.json'),
    JSON.stringify({ version: 2, checkedAt: Date.now(), source: 'github', etags: {}, data }),
  )
}

const VALID: import('../remote-provider-metadata.js').ProviderModelMetadataConfig = {
  version: 1,
  providers: [
    {
      id: 'opendesign',
      models: [
        { id: 'deepseek-v4-pro', maxTokens: 64000, reasoning: true },
        { id: 'brand-new-model', name: 'Brand New', contextWindow: 200000, maxTokens: 8000 },
      ],
      removeModels: ['hy4-preview'],
    },
  ],
}

// 首载成本预热（同 remote-config-fetch.test.ts 注释）：首个用例的 1.3s 是模块图首次
// import 的 transform 开销，落在钩子里而非用例里（慢用例门禁按 testcase time 判定）。
// hook 超时显式放宽：装载成本（模块图首次 transform），不是断言盲等。
beforeAll(async () => {
  await loadFresh()
}, 60_000)

describe('isProviderModelMetadataConfig（域 guard，fail-visible）', () => {
  it('合法配置通过', async () => {
    const mod = await loadFresh()
    expect(mod.isProviderModelMetadataConfig(VALID)).toBe(true)
  })

  it('空 providers 数组合法（骨架形态）', async () => {
    const mod = await loadFresh()
    expect(mod.isProviderModelMetadataConfig({ version: 1, providers: [] })).toBe(true)
  })

  it('version 不符 → 拒', async () => {
    const mod = await loadFresh()
    expect(mod.isProviderModelMetadataConfig({ version: 2, providers: [] })).toBe(false)
  })

  it('未知模型字段（拼写错误）→ 整域拒', async () => {
    const mod = await loadFresh()
    expect(
      mod.isProviderModelMetadataConfig({
        version: 1,
        providers: [{ id: 'opendesign', models: [{ id: 'm1', maxToken: 100 }] }],
      }),
    ).toBe(false)
  })

  it('cost 缺字段（pi ModelCostSchema 拒载整表）→ 整域拒', async () => {
    const mod = await loadFresh()
    expect(
      mod.isProviderModelMetadataConfig({
        version: 1,
        providers: [{ id: 'opendesign', models: [{ id: 'm1', cost: { input: 1, output: 2, cacheRead: 0 } }] }],
      }),
    ).toBe(false)
  })

  it('cost 四字段齐全 → 通过', async () => {
    const mod = await loadFresh()
    expect(
      mod.isProviderModelMetadataConfig({
        version: 1,
        providers: [{ id: 'opendesign', models: [{ id: 'm1', cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }] }],
      }),
    ).toBe(true)
  })

  it('同一 provider 内重复模型 id → 拒', async () => {
    const mod = await loadFresh()
    expect(
      mod.isProviderModelMetadataConfig({
        version: 1,
        providers: [{ id: 'opendesign', models: [{ id: 'm1' }, { id: 'm1' }] }],
      }),
    ).toBe(false)
  })

  it('重复 provider id → 拒', async () => {
    const mod = await loadFresh()
    expect(
      mod.isProviderModelMetadataConfig({
        version: 1,
        providers: [{ id: 'a', models: [] }, { id: 'a', models: [] }],
      }),
    ).toBe(false)
  })

  it('thinkingLevelMap 内层 null 合法（该档不支持语义），整体 null 非法', async () => {
    const mod = await loadFresh()
    expect(
      mod.isProviderModelMetadataConfig({
        version: 1,
        providers: [{ id: 'p', models: [{ id: 'm1', thinkingLevelMap: { off: 'off', medium: null } }] }],
      }),
    ).toBe(true)
    expect(
      mod.isProviderModelMetadataConfig({
        version: 1,
        providers: [{ id: 'p', models: [{ id: 'm1', thinkingLevelMap: null }] }],
      }),
    ).toBe(false)
  })
})

describe('applyProviderModelMetadata（合并语义）', () => {
  const template = [
    { id: 'deepseek-v4-pro', name: 'deepseek-v4-pro', maxTokens: 128000, contextWindow: 1048000, reasoning: true },
    { id: 'hy4-preview', name: 'hy4-preview', maxTokens: 32000, contextWindow: 1048000, reasoning: true },
    { id: 'glm-5.3-flash', name: 'glm-5.3-flash', maxTokens: 32000, contextWindow: 1048000, reasoning: true },
  ]

  it('同 id 字段级浅覆盖（未提及的字段保留模板值）', async () => {
    const mod = await loadFresh()
    const out = mod.applyProviderModelMetadata(template, { id: 'opendesign', models: [{ id: 'deepseek-v4-pro', maxTokens: 64000 }] })
    const pro = out.find((m) => m.id === 'deepseek-v4-pro')!
    expect(pro.maxTokens).toBe(64000)
    expect(pro.contextWindow).toBe(1048000) // 模板值保留
    expect(pro.reasoning).toBe(true)
  })

  it('新 id 追加在末尾；模板原有顺序不变', async () => {
    const mod = await loadFresh()
    const out = mod.applyProviderModelMetadata(template, {
      id: 'opendesign',
      models: [{ id: 'new-model', name: 'New', maxTokens: 8000 }],
    })
    expect(out.map((m) => m.id)).toEqual(['deepseek-v4-pro', 'hy4-preview', 'glm-5.3-flash', 'new-model'])
  })

  it('removeModels 从结果剔除（只影响模板条目）', async () => {
    const mod = await loadFresh()
    const out = mod.applyProviderModelMetadata(template, { id: 'opendesign', models: [], removeModels: ['hy4-preview'] })
    expect(out.map((m) => m.id)).not.toContain('hy4-preview')
    expect(out).toHaveLength(2)
  })

  it('cost 整对象替换（不做字段级合并，避免「只改 output 保留旧 input」的意外）', async () => {
    const mod = await loadFresh()
    const tpl = [{ id: 'm1', cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } }]
    const out = mod.applyProviderModelMetadata(tpl, {
      id: 'p',
      models: [{ id: 'm1', cost: { input: 9, output: 9, cacheRead: 9, cacheWrite: 9 } }],
    })
    expect(out[0].cost).toEqual({ input: 9, output: 9, cacheRead: 9, cacheWrite: 9 })
  })

  it('无 entry（无远程数据）→ 模板原样返回', async () => {
    const mod = await loadFresh()
    expect(mod.applyProviderModelMetadata(template, undefined)).toBe(template)
  })

  it('removeModels 命中新追加的 id 时不追加', async () => {
    const mod = await loadFresh()
    const out = mod.applyProviderModelMetadata(template, {
      id: 'opendesign',
      models: [{ id: 'ghost', maxTokens: 100 }],
      removeModels: ['ghost'],
    })
    expect(out.map((m) => m.id)).not.toContain('ghost')
  })
})

describe('loadProviderModelMetadata（读侧）', () => {
  it('无缓存 → undefined（消费方退化为纯快照）', async () => {
    const mod = await loadFresh()
    expect(mod.loadProviderModelMetadata()).toBeUndefined()
  })

  it('合法缓存 → 返回配置', async () => {
    writeConfig(VALID)
    const mod = await loadFresh()
    expect(mod.loadProviderModelMetadata()).toEqual(VALID)
  })

  it('坏缓存（guard 拒）→ undefined，不部分采纳', async () => {
    writeConfig({ version: 1, providers: [{ id: 'p', models: [{ id: 'm1', bogusKey: 1 }] }] })
    const mod = await loadFresh()
    expect(mod.loadProviderModelMetadata()).toBeUndefined()
  })

  it('getProviderMetadataEntry：命中 / 未命中', async () => {
    const mod = await loadFresh()
    expect(mod.getProviderMetadataEntry(VALID, 'opendesign')?.models).toHaveLength(2)
    expect(mod.getProviderMetadataEntry(VALID, 'nope')).toBeUndefined()
    expect(mod.getProviderMetadataEntry(undefined, 'opendesign')).toBeUndefined()
  })
})

describe('runtime 实现 ↔ provider-live-sync 扩展侧镜像对拍（附加段实例模型源）', () => {
  type TemplateModel = Parameters<typeof extraModels.mergeTemplateModels>[0][number]

  /** guard 对拍电池：同时含通过与拒绝，防「两侧恒 false」的空转对拍。 */
  const GUARD_BATTERY: unknown[] = [
    VALID,
    { version: 1, providers: [] },
    { version: 2, providers: [] },
    { version: 1 },
    null,
    [],
    'x',
    { version: 1, providers: [{ id: 'opendesign', models: [{ id: 'm1', maxToken: 100 }] }] },
    { version: 1, providers: [{ id: 'p', models: [{ id: 'm1', cost: { input: 1, output: 2, cacheRead: 0 } }] }] },
    { version: 1, providers: [{ id: 'p', models: [{ id: 'm1', cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }] }] },
    { version: 1, providers: [{ id: 'p', models: [{ id: 'm1' }, { id: 'm1' }] }] },
    { version: 1, providers: [{ id: 'a', models: [] }, { id: 'a', models: [] }] },
    { version: 1, providers: [{ id: 'p', models: [{ id: 'm1', thinkingLevelMap: { off: 'off', medium: null } }] }] },
    { version: 1, providers: [{ id: 'p', models: [{ id: 'm1', thinkingLevelMap: null }] }] },
    { version: 1, providers: [{ id: 'p', models: [{ id: 'm1', thinkingLevelMap: { off: 1 } }] }] },
    { version: 1, providers: [{ id: 'p', models: [{ id: 'm1', maxTokens: 0 }] }] },
    { version: 1, providers: [{ id: 'p', models: [{ id: 'm1', contextWindow: 1.5 }] }] },
    { version: 1, providers: [{ id: 'p', models: [{ id: 'm1', input: ['text', 'video'] }] }] },
    { version: 1, providers: [{ id: 'p', models: [{ id: 'm1', headers: { 'X-A': 1 } }] }] },
    { version: 1, providers: [{ id: 'p', models: [], removeModels: [1] }] },
    { version: 1, providers: [{ id: 'p', models: [], bogus: 1 }] },
    { version: 1, providers: [{ id: '', models: [] }] },
  ]

  const TEMPLATES: Array<Array<Record<string, unknown>>> = [
    [
      { id: 'deepseek-v4-pro', name: 'deepseek-v4-pro', maxTokens: 128000, contextWindow: 1048000, reasoning: true },
      { id: 'hy4-preview', name: 'hy4-preview', maxTokens: 32000, contextWindow: 1048000, reasoning: true, compat: null },
      { id: 'glm-5.3-flash', name: 'glm-5.3-flash', maxTokens: 32000, contextWindow: 1048000, reasoning: true, thinkingLevelMap: null },
    ],
    [],
    [{ id: '', name: 'empty' }, { id: 'ok' }],
  ]

  // 补丁条目按 wire 形态（unknown）书写：两侧类型对 compat 的标注不同（runtime =
  // Record<string, unknown>，扩展 = pi-ai compat 联合），各经自家 guard 收窄后喂给实现。
  const ENTRIES: unknown[] = [
    undefined,
    VALID.providers[0],
    { id: 'opendesign', models: [{ id: 'new-model', name: 'New', maxTokens: 8000 }] },
    { id: 'opendesign', models: [{ id: 'ghost', maxTokens: 100 }], removeModels: ['ghost'] },
    { id: 'opendesign', models: [], removeModels: ['hy4-preview'] },
    { id: 'opendesign', models: [{ id: 'deepseek-v4-pro', cost: { input: 9, output: 9, cacheRead: 9, cacheWrite: 9 } }] },
    {
      id: 'opendesign',
      // 整对象替换 + 内层 null 保留（剥 null 只针对模板自带的 null 字段）
      models: [{ id: 'hy4-preview', compat: { supportsStore: false }, thinkingLevelMap: { off: 'off', medium: null }, headers: { 'X-A': 'b' } }],
    },
  ]

  it('域 guard：两侧逐输入同判', async () => {
    const mod = await loadFresh()
    const verdicts = GUARD_BATTERY.map((payload) => [
      mod.isProviderModelMetadataConfig(payload),
      extraModels.isProviderModelMetadataConfig(payload),
    ])
    expect(verdicts.every(([rt, ext]) => rt === ext)).toBe(true)
    expect(new Set(verdicts.map(([rt]) => rt))).toEqual(new Set([true, false]))
  })

  type RuntimeModule = typeof import('../remote-provider-metadata.js')
  type RuntimeEntry = import('../remote-provider-metadata.js').ProviderModelMetadataEntry

  /** 单条补丁包成域配置经 runtime guard 收窄（夹具被拒 = 夹具写错，直接抛）。 */
  function runtimeEntry(mod: RuntimeModule, entry: unknown): RuntimeEntry | undefined {
    if (entry === undefined) return undefined
    const config = { version: 1, providers: [entry] }
    if (!mod.isProviderModelMetadataConfig(config)) throw new Error(`夹具被 runtime guard 拒：${JSON.stringify(entry)}`)
    return config.providers[0]
  }

  /** 同上，扩展侧 guard 收窄。 */
  function extensionEntry(entry: unknown): Parameters<typeof extraModels.mergeTemplateModels>[1] {
    if (entry === undefined) return undefined
    const config = { version: 1, providers: [entry] }
    if (!extraModels.isProviderModelMetadataConfig(config)) throw new Error(`夹具被扩展侧 guard 拒：${JSON.stringify(entry)}`)
    return config.providers[0]
  }

  it('合并：扩展侧 mergeTemplateModels ≡ runtime applyProviderModelMetadata → 剥 null → 滤空 id', async () => {
    const mod = await loadFresh()
    const sync = await import('../../provider-extra-model-sync.js')
    // runtime 侧三步链原样复刻自 syncTaijiExtraProviderModels（内联表达式，无单一函数可 import）
    const runtimePipeline = (template: Array<Record<string, unknown>>, entry: RuntimeEntry | undefined) =>
      mod
        .applyProviderModelMetadata(template, entry)
        .map(sync.templateModelToDefinition)
        .filter((m) => typeof m.id === 'string' && m.id.trim() !== '')
    for (const template of TEMPLATES) {
      for (const entry of ENTRIES) {
        expect(extraModels.mergeTemplateModels(template as TemplateModel[], extensionEntry(entry))).toEqual(
          runtimePipeline(template, runtimeEntry(mod, entry)),
        )
      }
    }
  })

  it('envelope 解析 + 缓存路径：runtime 读到的域数据与扩展侧解析同判，两侧指向同一文件', async () => {
    const cases: Array<{ label: string; raw: string }> = [
      { label: '合法', raw: JSON.stringify({ version: 1, checkedAt: 1, etags: {}, data: VALID }) },
      { label: 'data 被 guard 拒', raw: JSON.stringify({ version: 1, checkedAt: 1, etags: {}, data: { version: 1, providers: [{ id: 'p', models: [{ id: 'm1', bogusKey: 1 }] }] } }) },
      { label: '非法 JSON', raw: '{ not json' },
      { label: '缺 checkedAt', raw: JSON.stringify({ version: 1, data: VALID }) },
      { label: '顶层非对象', raw: '[]' },
    ]
    for (const { label, raw } of cases) {
      const dir = mkdtempSync(join(tmpdir(), 'rpm-parity-'))
      try {
        vi.stubEnv('TAIJI_AGENT_DATA_DIR', dir)
        const path = getRemoteConfigCachePath(dir, 'provider-model-metadata')
        mkdirSync(join(dir, 'remote-config'), { recursive: true })
        writeFileSync(path, raw, 'utf8')
        const mod = await loadFresh()
        // runtime 视为缺失 / 拒绝的文件，扩展侧一律解析不出域数据；读到即两侧逐字段相等
        const runtimeConfig = mod.loadProviderModelMetadata()
        const parsed = extraModels.parseProviderModelMetadataEnvelope(raw)
        expect(parsed.status === 'ok' ? parsed.config : undefined, label).toEqual(runtimeConfig)
        expect(existsSync(path), label).toBe(true)
      } finally {
        vi.unstubAllEnvs()
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    }
  })
})
