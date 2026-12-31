/** @real-impl src/infra/logger.ts, src/services/ports/config.ts, src/services/provider-config-helper.ts, src/services/provider-extra-model-sync.ts, src/services/provider-extras-store.ts, src/services/remote-config/remote-config-fetch.ts, src/services/remote-config/remote-provider-metadata.ts, src/services/remote-config/remote-provider-sync.ts, src/services/remote-config/remote-provider-templates.ts, src/services/remote-config/remote-retry-rules.ts */
/**
 * remote-config 家族合并产物（remote-config-fetch 双源拉取 / remote-provider-metadata
 * 附加段元数据 / remote-provider-sync 清单 sync / remote-retry-rules 域 /
 * provider-extra-model-sync builtin 模板存量刷新——同族模块图，首载只付一次）。
 *
 * 机械合并产物（同目录合并，vi.mock 相对路径不变——本组零 vi.mock）；源文件见各节横幅，
 * 重名顶层标识符（dataDir / loadFresh / makeConfigStore 等）因外层 describe 作用域隔离。
 * provider-extra-model-sync 节自 src/services/__tests__/ 迁入：零 vi.mock，实际 import
 * 相对路径 ../ → ../../ 调整（同模块解析，语义不变）。
 *
 * 运行：cd packages/runtime && TAIJI_TEST_INTEGRATION=1 npx vitest run src/services/remote-config/__tests__/remote-config.real.test.ts
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getRemoteConfigCachePath } from '@taiji/shared/provider-store-paths'
import * as extraModels from '../../../../../../extensions/universal/provider/src/live-sync/taiji-extra-models.ts'
import type { RetryableErrorRule } from '@taiji/shared'
import type { IConfigStore } from '../../ports/config.js'
import type { ProviderExtras } from '../../provider-extras-store.js'
import type { ProviderExtrasAccessors, ProviderExtrasServiceDeps, SetProviderInput } from '../../provider-config-helper.js'
import builtinSnapshot from '../../../generated/builtin-providers.json'

// ======================================================================
// ← src/services/remote-config/__tests__/remote-config-fetch.test.ts
// ======================================================================

/**
 * remote-config-fetch 单测（通用拉取器：节流 / ETag / guard 拒绝回退 / fail-safe 链）。
 *
 * 策略对齐 provider-catalog-refresh.test.ts：TAIJI_AGENT_DATA_DIR stub 到临时目录 +
 * fetch 全局 mock + vi.resetModules 动态 import 隔离模块级 cacheSnapshots。
 */

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('remote-config-fetch', () => {
let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'rcf-test-'))
  vi.stubEnv('TAIJI_AGENT_DATA_DIR', dataDir)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

async function loadFresh() {
  vi.resetModules()
  return await import('../remote-config-fetch.js')
}

const VALID = { version: 1 as const, providers: [{ id: 'taiji-demo', name: 'Demo', models: [{ id: 'm1' }] }] }

function guard(v: unknown): v is typeof VALID {
  return (
    typeof v === 'object' && v !== null && (v as { version?: unknown }).version === 1 &&
    Array.isArray((v as { providers?: unknown }).providers)
  )
}

function mockFetch(status: number, body?: unknown, headers: Record<string, string> = {}) {
  const fn = vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    body: null,
    headers: { get: (k: string): string | null => headers[k.toLowerCase()] ?? null },
  }))
  vi.stubGlobal('fetch', fn)
  return fn as unknown as ReturnType<typeof vi.fn>
}

/**
 * 按 URL 分派的双源 mock（双源改造后的默认形态）。
 *
 * 生产链路并发探测全部候选源，故用例必须能表达「github 失败 / gitcode 成功」这类
 * 分源差异——单一 mock 会让两源拿到同一响应，验不出 fail-forward。
 */
function mockFetchBySource(handlers: Record<string, () => { status: number; body?: unknown; headers?: Record<string, string> }>) {
  const fn = vi.fn(async (input: unknown) => {
    const url = String(input)
    const matched = Object.entries(handlers).find(([host]) => url.includes(host))
    const h = matched?.[1]?.() ?? { status: 0 }
    return {
      ok: h.status >= 200 && h.status < 300,
      status: h.status,
      json: async () => {
        if (h.body === NOT_JSON) throw new Error('bad json')
        return h.body
      },
      body: null,
      headers: { get: (k: string): string | null => (h.headers?.[k.toLowerCase()] ?? null) },
    }
  })
  vi.stubGlobal('fetch', fn)
  return fn as unknown as ReturnType<typeof vi.fn>
}

/** 非 JSON 响应哨兵（模拟 GitCode raw 边缘缓存返回 HTML/占位文案）。 */
const NOT_JSON = Symbol('not-json')

function cachePath(): string {
  return join(dataDir, 'remote-config', 'builtin-providers.json')
}

function writeCache(data: unknown, etag?: string): void {
  mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
  writeFileSync(cachePath(), JSON.stringify({ version: 1, checkedAt: Date.now(), etag, data }))
}

// 首载成本预热：本文件的模块图（remote-config-fetch + shared paths + logger）首次 import 的
// transform 开销会全部记在第一个用例头上（慢用例门禁按 testcase time 判定，阈值 2s）。
// beforeAll 里先加载一次，让那笔成本落在钩子里而不是用例里——不是放宽判据，是把
// 「包级首载」从用例耗时中剥离（同包 history-bundle 等其他文件同因）。
// hook 超时显式放宽：装载成本（模块图首次 transform），不是断言盲等。
beforeAll(async () => {
  await loadFresh()
}, 60_000)

describe('refreshRemoteConfig', () => {
  it('无缓存 + 200 + guard 通过 → 返回数据 + 落盘', async () => {
    const mod = await loadFresh()
    mockFetch(200, VALID, { etag: '"abc"' })
    const out = await mod.refreshRemoteConfig('builtin-providers', guard)
    expect(out.data).toEqual(VALID)
    expect(out.refreshed).toBe(true)
    expect(existsSync(cachePath())).toBe(true)
  })

  it('无缓存 + 网络失败 → data undefined + reason network', async () => {
    const mod = await loadFresh()
    mockFetch(0).mockRejectedValue(new Error('offline'))
    const out = await mod.refreshRemoteConfig('builtin-providers', guard)
    expect(out.data).toBeUndefined()
    expect(out.refreshed).toBe(false)
    expect(out.reason).toBe('network')
  })

  it('节流窗内 → 零网络请求，data 来自缓存', async () => {
    writeCache(VALID)
    const mod = await loadFresh()
    const fn = mockFetch(200, VALID)
    const out = await mod.refreshRemoteConfig('builtin-providers', guard)
    expect(fn).not.toHaveBeenCalled()
    expect(out.data).toEqual(VALID)
    expect(out.reason).toBe('throttled')
  })

  it('304 → data 来自缓存，checkedAt 顺延', async () => {
    writeCache(VALID, '"abc"')
    const mod = await loadFresh()
    // force 绕过节流窗，命中 304 分支
    mockFetch(304)
    const out = await mod.refreshRemoteConfig('builtin-providers', guard, { force: true })
    expect(out.data).toEqual(VALID)
    expect(out.refreshed).toBe(false)
    const persisted = JSON.parse(readFileSync(cachePath(), 'utf-8'))
    expect(persisted.etag).toBe('"abc"')
  })

  it('304 分支 checkedAt 顺延写盘失败 → warn 留痕（与 200 路径同构）且不阻断返回', async () => {
    writeCache(VALID, '"abc"')
    const mod = await loadFresh()
    // loadFresh 已 resetModules，此处拿到的 logger 与被测模块同一实例
    const { logger } = await import('../../../infra/logger.js')
    // tmp 路径换成同名目录：persistCache 的 writeFile(tmp) 抛 EISDIR，命中写盘失败分支
    mkdirSync(`${cachePath()}.tmp`, { recursive: true })
    mockFetch(304)
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    try {
      const out = await mod.refreshRemoteConfig('builtin-providers', guard, { force: true })
      expect(out.data).toEqual(VALID)
      expect(out.refreshed).toBe(false)
      expect(out.reason).toBe('throttled')
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy.mock.calls[0]?.[0]).toBe('[remote-config] persist cache failed')
      const meta = warnSpy.mock.calls[0]?.[1] as { domain?: unknown; error?: unknown } | undefined
      expect(meta?.domain).toBe('builtin-providers')
      expect(String(meta?.error)).toContain('EISDIR')
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('200 内容变化 → refreshed=true + 新数据落盘；内容不变 → refreshed=false', async () => {
    writeCache(VALID)
    const mod = await loadFresh()
    const changed = { ...VALID, providers: [...VALID.providers, { id: 'taiji-x', name: 'X', models: [] }] }
    mockFetch(200, changed)
    const out = await mod.refreshRemoteConfig('builtin-providers', guard, { force: true })
    expect(out.refreshed).toBe(true)
    expect(out.data).toEqual(changed)

    const mod2 = await loadFresh()
    mockFetch(200, changed)
    const out2 = await mod2.refreshRemoteConfig('builtin-providers', guard, { force: true })
    expect(out2.refreshed).toBe(false)
  })

  it('guard 拒绝 → 整体拒用回退缓存，坏数据不落盘', async () => {
    writeCache(VALID)
    const mod = await loadFresh()
    mockFetch(200, { version: 1, providers: 'not-an-array' })
    const out = await mod.refreshRemoteConfig('builtin-providers', guard, { force: true })
    expect(out.data).toEqual(VALID)
    expect(out.reason).toBe('invalid')
    expect(JSON.parse(readFileSync(cachePath(), 'utf-8')).data).toEqual(VALID)
  })

  it('非 JSON 响应 → reason invalid 回退缓存', async () => {
    writeCache(VALID)
    const mod = await loadFresh()
    mockFetch(200, undefined).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => { throw new Error('bad json') },
      body: null,
      headers: { get: () => null },
    })
    const out = await mod.refreshRemoteConfig('builtin-providers', guard, { force: true })
    expect(out.reason).toBe('invalid')
    expect(out.data).toEqual(VALID)
  })
})

describe('双源拉取（GitHub 主源 + GitCode 备源）', () => {
  it('主源成功 → 取主源数据并记录 source；备源结果不参与选优', async () => {
    const mod = await loadFresh()
    const OUT_OF_SYNC = { version: 1, providers: [{ id: 'from-gitcode', name: 'G', models: [{ id: 'm1' }] }] }
    mockFetchBySource({
      'raw.githubusercontent.com': () => ({ status: 200, body: VALID, headers: { etag: '"gh"' } }),
      'raw.gitcode.com': () => ({ status: 200, body: OUT_OF_SYNC, headers: { etag: '"gc"' } }),
    })
    const out = await mod.refreshRemoteConfig('builtin-providers', guard)
    expect(out.data).toEqual(VALID)
    expect(out.source).toBe('github')
    expect(out.refreshed).toBe(true)
  })

  it('主源网络失败 → fail-forward 到备源（GitCode）', async () => {
    const mod = await loadFresh()
    mockFetchBySource({
      'raw.githubusercontent.com': () => ({ status: 0 }),
      'raw.gitcode.com': () => ({ status: 200, body: VALID, headers: { etag: '"gc"' } }),
    })
    const out = await mod.refreshRemoteConfig('builtin-providers', guard)
    expect(out.data).toEqual(VALID)
    expect(out.source).toBe('gitcode')
    expect(out.sourceFailures).toEqual([{ source: 'github', reason: 'network' }])
  })

  it('主源 200 但 body 非 JSON（GitCode 式占位响应）→ 视为该源失败并切换备源', async () => {
    const mod = await loadFresh()
    mockFetchBySource({
      'raw.githubusercontent.com': () => ({ status: 200, body: NOT_JSON }),
      'raw.gitcode.com': () => ({ status: 200, body: VALID }),
    })
    const out = await mod.refreshRemoteConfig('builtin-providers', guard)
    expect(out.data).toEqual(VALID)
    expect(out.source).toBe('gitcode')
  })

  it('主源 guard 拒绝 → 也走换源（坏配置只拒该源该份数据，不阻断备源好数据）', async () => {
    const mod = await loadFresh()
    mockFetchBySource({
      'raw.githubusercontent.com': () => ({ status: 200, body: { version: 99 } }),
      'raw.gitcode.com': () => ({ status: 200, body: VALID }),
    })
    const out = await mod.refreshRemoteConfig('builtin-providers', guard)
    expect(out.data).toEqual(VALID)
    expect(out.source).toBe('gitcode')
  })

  it('两源全失败 → 回退缓存；reason 优先报 invalid（配置源本身有问题）', async () => {
    writeCache(VALID)
    const mod = await loadFresh()
    mockFetchBySource({
      'raw.githubusercontent.com': () => ({ status: 200, body: NOT_JSON }),
      'raw.gitcode.com': () => ({ status: 500 }),
    })
    const out = await mod.refreshRemoteConfig('builtin-providers', guard, { force: true })
    expect(out.data).toEqual(VALID)
    expect(out.reason).toBe('invalid')
    expect(out.sourceFailures).toHaveLength(2)
  })

  it('ETag 按源分存：两源同一轮各自拿到自己的 etag，下一轮各自送 if-none-match', async () => {
    const mod = await loadFresh()
    const seen: Array<Record<string, string | null>> = []
    const fn = vi.fn(async (input: unknown, init?: { headers?: Record<string, string> }) => {
      seen.push(init?.headers ?? {})
      return {
        ok: true,
        status: 200,
        json: async () => VALID,
        body: null,
        headers: { get: (k: string) => (k.toLowerCase() === 'etag' ? '"etag-of-' + String(input).slice(8, 20) + '"' : null) },
      }
    })
    vi.stubGlobal('fetch', fn)
    await mod.refreshRemoteConfig('builtin-providers', guard)
    const envelope = JSON.parse(readFileSync(cachePath(), 'utf-8')) as { etags?: Record<string, string>; source?: string }
    expect(envelope.source).toBe('github')
    expect(envelope.etags?.github).toBeDefined()
    expect(envelope.etags?.gitcode).toBeDefined()
    // 两个源的 etag 不同（按源分存才有意义）
    expect(envelope.etags!.github).not.toBe(envelope.etags!.gitcode)
    // 首轮两源都无条件 GET（无 etag 可送）
    expect(seen.every((h) => h['if-none-match'] === undefined)).toBe(true)

    // 第二轮（force 跨过节流）：各自送自己的 etag
    seen.length = 0
    await mod.refreshRemoteConfig('builtin-providers', guard, { force: true })
    const sent = seen.map((h) => h['if-none-match']).filter(Boolean)
    expect(sent).toHaveLength(2)
    expect(new Set(sent).size).toBe(2)
  })

  it('304 只对发出去的那个源的 etag 生效（命中即顺延 checkedAt，数据取缓存）', async () => {
    writeCache(VALID)
    const mod = await loadFresh()
    mockFetchBySource({
      'raw.githubusercontent.com': () => ({ status: 304 }),
      'raw.gitcode.com': () => ({ status: 304 }),
    })
    const out = await mod.refreshRemoteConfig('builtin-providers', guard, { force: true })
    expect(out.data).toEqual(VALID)
    expect(out.source).toBe('github')
    expect(out.refreshed).toBe(false)
  })

  it('version 1 旧 envelope（单 etag）不迁移写盘，首轮无条件 GET', async () => {
    // writeCache 产出的就是 version 1 + 单 etag 形态
    writeCache(VALID, '"legacy-etag"')
    const mod = await loadFresh()
    const seen: Array<Record<string, string>> = []
    const fn = vi.fn(async (_i: unknown, init?: { headers?: Record<string, string> }) => {
      seen.push(init?.headers ?? {})
      return { ok: true, status: 200, json: async () => VALID, body: null, headers: { get: () => null } }
    })
    vi.stubGlobal('fetch', fn)
    await mod.refreshRemoteConfig('builtin-providers', guard, { force: true })
    expect(seen.every((h) => h['if-none-match'] === undefined)).toBe(true)
  })
})

describe('loadRemoteConfig 读侧', () => {
  it('缓存损坏 JSON → undefined 不抛错', async () => {
    mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
    writeFileSync(cachePath(), '[[[')
    const mod = await loadFresh()
    expect(mod.loadRemoteConfig('builtin-providers', guard)).toBeUndefined()
  })

  it('缓存合法 → 返回数据', async () => {
    writeCache(VALID)
    const mod = await loadFresh()
    expect(mod.loadRemoteConfig('builtin-providers', guard)).toEqual(VALID)
  })
})

});

// ======================================================================
// ← src/services/remote-config/__tests__/remote-provider-metadata.test.ts
// ======================================================================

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

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('remote-provider-metadata', () => {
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
    // runtime 侧三步链原样复刻自 syncBuiltinProviderModels（内联表达式，无单一函数可 import）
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

});

// ======================================================================
// ← src/services/remote-config/__tests__/remote-provider-sync.test.ts
// ======================================================================

/**
 * remote-provider-sync 单测（provider 清单域：模板映射 + 合并写盘语义）。
 *
 * 合并语义红线用例：同 id 覆盖 / 新 id 追加 / 不删除本地（含用户手动加的模型）/
 * 远程下线条目不动 / 无 remoteSource 标记不更新 / 无变化 no-op / guard 拒绝不写盘。
 * 策略同 remote-config-fetch.test.ts（tmp dataDir + fetch mock + resetModules）。
 * 模板读侧在 remote-provider-templates.ts（helper ↔ sync 解环拆分），一并覆盖。
 */

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('remote-provider-sync', () => {
let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'rps-test-'))
  vi.stubEnv('TAIJI_AGENT_DATA_DIR', dataDir)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

async function loadFresh() {
  vi.resetModules()
  return {
    sync: await import('../remote-provider-sync.js'),
    templates: await import('../remote-provider-templates.js'),
  }
}

function remoteConfig(providers: Array<Record<string, unknown>>) {
  return { version: 1, providers }
}

function mockFetch200(body: unknown): void {
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => body,
    body: null,
    headers: { get: () => null },
  })))
}

/** 轻量 fake：只实现 sync 链路消费的 IConfigStore 面（getProviderConfig/upsertProvider/
 * getEnabledModels——更新分支不触 ensureProviderInWhitelist 的写侧）。 */
function makeConfigStore(initial: Record<string, Record<string, unknown>>) {
  const providers = new Map(Object.entries(initial))
  const upserts: Array<{ id: string; entry: Record<string, unknown> }> = []
  const store = {
    getProviderConfig: (id: string) => providers.get(id),
    upsertProvider: (id: string, entry: Record<string, unknown>) => {
      providers.set(id, entry)
      upserts.push({ id, entry })
      return {}
    },
    getEnabledModels: () => [],
    setEnabledModels: () => {},
    ensureProviderInWhitelist: () => {},
  }
  return { store: store as unknown as IConfigStore, upserts, providers }
}

function makeExtrasStore(markers: Record<string, { remoteSource?: string; modelStates?: Record<string, { enabled: boolean }> }>): ProviderExtrasAccessors & Pick<ProviderExtrasServiceDeps, 'readAllSync'> {
  const providers: Record<string, ProviderExtras> = { ...markers }
  return {
    readAllSync: () => providers,
    getExtrasSync: (id: string) => providers[id],
    modify: async (id: string, fn: (cur: ProviderExtras | undefined) => ProviderExtras) => {
      providers[id] = fn(providers[id])
      return providers[id]
    },
    cleanScopedModelsResidue: async () => {},
  }
}

/**
 * sync 的写入口替身：直连 setProvider 实现（与生产 ConfigService.setProvider 相比只少实例占用
 * 守卫——无凭据写通道、不传占用裁决），断言面仍是 configStore.upsertProvider 收到的合并结果。
 */
async function passthroughSetProvider(configStore: IConfigStore, extrasStore?: ProviderExtrasAccessors) {
  const { setProvider } = await import('../../provider-config-helper.js')
  return (providerId: string, data: SetProviderInput) => setProvider(configStore, undefined, extrasStore, undefined, providerId, data)
}

// 首载成本预热（同 remote-config-fetch.test.ts 注释）：本文件动态 import 会连带装载
// builtin-providers.json 快照，首次解析约 2-4s，全部记在第一个用例头上（慢用例阈值 2s）。
// hook 超时显式放宽：这是**装载成本**（builtin-providers.json 快照 1546 models 的首次
// 解析），不是断言盲等——9 worker 并行时 transform 挤在钩子里，默认 10s 会被顶满。
beforeAll(async () => {
  await loadFresh()
}, 60_000)

describe('listRemoteProviderTemplates', () => {
  it('合法缓存 → 模板同形映射（authMode api_key + remoteSource 标记 + modelCount）', async () => {
    const { writeFileSync, mkdirSync } = await import('node:fs')
    mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
    writeFileSync(
      join(dataDir, 'remote-config', 'builtin-providers.json'),
      JSON.stringify({ version: 1, checkedAt: Date.now(), data: remoteConfig([
        { id: 'taiji-relay', name: 'Relay', api: 'openai-compatible', baseUrl: 'https://r.example', models: [{ id: 'm1', name: 'M1', contextWindow: 128000 }] },
      ]) }),
    )
    const { templates: mod } = await loadFresh()
    const list = mod.listRemoteProviderTemplates()
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({
      id: 'taiji-relay',
      name: 'Relay',
      api: 'openai-compatible',
      baseUrl: 'https://r.example',
      authMode: 'api_key',
      envVars: [],
      oauthSupported: false,
      modelCount: 1,
      remoteSource: 'taiji-relay',
    })
    expect(list[0].models[0]).toMatchObject({ id: 'm1', name: 'M1', contextWindow: 128000, reasoning: false, input: ['text'] })
  })

  it('无缓存 → 空列表', async () => {
    const { templates: mod } = await loadFresh()
    expect(mod.listRemoteProviderTemplates()).toEqual([])
  })
})

describe('syncRemoteProviderModels 合并写盘', () => {
  const ENTRY = {
    id: 'taiji-relay',
    name: 'Relay',
    baseUrl: 'https://r.example',
    models: [{ id: 'm1', name: 'M1 v2', contextWindow: 256000 }, { id: 'm2', name: 'M2' }],
  }

  it('同 id 覆盖 + 新 id 追加 + 不删除本地（含用户手动模型）', async () => {
    mockFetch200(remoteConfig([ENTRY]))
    const { store, upserts } = makeConfigStore({
      'taiji-relay': { models: [
        { id: 'm1', name: 'M1 v1', contextWindow: 128000 },
        { id: 'manual', name: 'User Added' },
      ] },
    })
    const { sync: mod } = await loadFresh()
    const extrasStore = makeExtrasStore({ 'taiji-relay': { remoteSource: 'taiji-relay' } })
    const result = await mod.syncRemoteProviderModels({
      configStore: store,
      extrasStore,
      setProvider: await passthroughSetProvider(store, extrasStore),
    })
    expect(result.updatedProviders).toEqual(['taiji-relay'])
    expect(upserts).toHaveLength(1)
    const models = upserts[0].entry.models as Array<{ id: string; name?: string; contextWindow?: number }>
    const byId = Object.fromEntries(models.map((m) => [m.id, m]))
    // 同 id 覆盖（远程权威）
    expect(byId['m1'].name).toBe('M1 v2')
    expect(byId['m1'].contextWindow).toBe(256000)
    // 新 id 追加
    expect(byId['m2']).toBeDefined()
    // 本地手动模型保留（不删除语义）
    expect(byId['manual']).toBeDefined()
  })

  it('远程下线条目 → 该 provider 不写盘', async () => {
    mockFetch200(remoteConfig([]))
    const { store, upserts } = makeConfigStore({ 'taiji-relay': { models: [{ id: 'm1' }] } })
    const { sync: mod } = await loadFresh()
    const extrasStore = makeExtrasStore({ 'taiji-relay': { remoteSource: 'taiji-relay' } })
    const result = await mod.syncRemoteProviderModels({
      configStore: store,
      extrasStore,
      setProvider: await passthroughSetProvider(store, extrasStore),
    })
    expect(result.updatedProviders).toEqual([])
    expect(upserts).toHaveLength(0)
  })

  it('无 remoteSource 标记的 provider 不更新（custom 隔离）', async () => {
    mockFetch200(remoteConfig([ENTRY]))
    const { store, upserts } = makeConfigStore({ 'my-custom': { models: [{ id: 'm1' }] } })
    const { sync: mod } = await loadFresh()
    const extrasStore = makeExtrasStore({ 'my-custom': {} })
    const result = await mod.syncRemoteProviderModels({
      configStore: store,
      extrasStore,
      setProvider: await passthroughSetProvider(store, extrasStore),
    })
    expect(result.updatedProviders).toEqual([])
    expect(upserts).toHaveLength(0)
  })

  it('模型无变化 → no-op 不写盘', async () => {
    mockFetch200(remoteConfig([{ id: 'taiji-relay', name: 'Relay', models: [{ id: 'm1', name: 'M1' }] }]))
    const { store, upserts } = makeConfigStore({
      'taiji-relay': { models: [{ id: 'm1', name: 'M1' }] },
    })
    const { sync: mod } = await loadFresh()
    const extrasStore = makeExtrasStore({ 'taiji-relay': { remoteSource: 'taiji-relay' } })
    const result = await mod.syncRemoteProviderModels({
      configStore: store,
      extrasStore,
      setProvider: await passthroughSetProvider(store, extrasStore),
    })
    expect(result.updatedProviders).toEqual([])
    expect(upserts).toHaveLength(0)
  })

  it('QuickSetup 落盘形态（显式 reasoning/input/contextWindow 默认值）+ 远程省略可选字段 → no-op 不写盘', async () => {
    // 回归 dmg-r2-3：QuickSetup 经 remoteModelToSummary 补默认值后落盘，远程条目省略
    // reasoning/input/contextWindow 时裸形态替换会让内容相同的 models.json 每轮重写。
    mockFetch200(remoteConfig([{ id: 'taiji-relay', name: 'Relay', models: [{ id: 'm1', name: 'M1' }] }]))
    const { store, upserts } = makeConfigStore({
      'taiji-relay': { models: [{ id: 'm1', name: 'M1', reasoning: false, input: ['text'], contextWindow: 0 }] },
    })
    const { sync: mod } = await loadFresh()
    const extrasStore = makeExtrasStore({ 'taiji-relay': { remoteSource: 'taiji-relay' } })
    const result = await mod.syncRemoteProviderModels({
      configStore: store,
      extrasStore,
      setProvider: await passthroughSetProvider(store, extrasStore),
    })
    expect(result.updatedProviders).toEqual([])
    expect(upserts).toHaveLength(0)
  })

  it('QuickSetup 落盘形态 + 远程显式改字段 → 写盘（no-op 判据不过度抑制）', async () => {
    mockFetch200(remoteConfig([{ id: 'taiji-relay', name: 'Relay', models: [{ id: 'm1', name: 'M1', reasoning: true }] }]))
    const { store, upserts } = makeConfigStore({
      'taiji-relay': { models: [{ id: 'm1', name: 'M1', reasoning: false, input: ['text'], contextWindow: 0 }] },
    })
    const { sync: mod } = await loadFresh()
    const extrasStore = makeExtrasStore({ 'taiji-relay': { remoteSource: 'taiji-relay' } })
    const result = await mod.syncRemoteProviderModels({
      configStore: store,
      extrasStore,
      setProvider: await passthroughSetProvider(store, extrasStore),
    })
    expect(result.updatedProviders).toEqual(['taiji-relay'])
    expect(upserts).toHaveLength(1)
    const models = upserts[0].entry.models as Array<{ id: string; reasoning?: boolean }>
    expect(models.find((m) => m.id === 'm1')?.reasoning).toBe(true)
  })

  it('guard 拒绝坏配置 → 不写盘 + fetchReason invalid', async () => {
    mockFetch200({ version: 1, providers: 'broken' })
    const { store, upserts } = makeConfigStore({ 'taiji-relay': { models: [{ id: 'm1' }] } })
    const { sync: mod } = await loadFresh()
    const extrasStore = makeExtrasStore({ 'taiji-relay': { remoteSource: 'taiji-relay' } })
    const result = await mod.syncRemoteProviderModels({
      configStore: store,
      extrasStore,
      setProvider: await passthroughSetProvider(store, extrasStore),
    })
    expect(result.updatedProviders).toEqual([])
    expect(result.fetchReason).toBe('invalid')
    expect(upserts).toHaveLength(0)
  })

  it('extrasStore 未注入 → 零同步对象直接返回', async () => {
    mockFetch200(remoteConfig([ENTRY]))
    const { store, upserts } = makeConfigStore({ 'taiji-relay': { models: [{ id: 'm1' }] } })
    const { sync: mod } = await loadFresh()
    const result = await mod.syncRemoteProviderModels({ configStore: store, setProvider: await passthroughSetProvider(store) })
    expect(result.updatedProviders).toEqual([])
    expect(upserts).toHaveLength(0)
  })
})

});

// ======================================================================
// ← src/services/remote-config/__tests__/remote-retry-rules.test.ts
// ======================================================================

/**
 * retry-rules 域单测（remote-config 域 3，subagent-observability §3.3.12）：
 * 内置层合并视图（基线 ⊕ 远程）、ext-config RMW 写侧（customRules 全量替换 +
 * effectiveRules 合并持久段重算）、远程生效落盘、读侧坏文件回落、校验拒绝路径。
 * 策略同 remote-provider-sync.test.ts（tmp dataDir + fetch mock + resetModules）。
 */

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('remote-retry-rules', () => {
let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'rrr-test-'))
  vi.stubEnv('TAIJI_AGENT_DATA_DIR', dataDir)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

const EXT_CONFIG_PATH = () => join(dataDir, 'agent', 'config', 'retry-rules-ext-config.json')

async function loadFresh() {
  vi.resetModules()
  return import('../remote-retry-rules.js')
}

/** mock 远程拉取：body 为远程域 payload；记调用供断言。 */
function mockRemoteFetch(body: unknown): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { etag: '"t1"' } })))
}

function builtinRule(id: string, verdict: RetryableErrorRule['verdict'] = 'retryable'): RetryableErrorRule {
  return {
    id,
    name: `基线 ${id}`,
    verdict,
    match: [{ kind: 'pattern', pattern: `marker-${id}` }],
    class: 'provider',
    source: 'builtin',
  }
}

function writeExtConfig(content: unknown): void {
  mkdirSync(join(dataDir, 'agent', 'config'), { recursive: true })
  writeFileSync(EXT_CONFIG_PATH(), JSON.stringify(content, null, 2), 'utf-8')
}

// 首载成本预热（同 remote-config-fetch.test.ts 注释）：本文件首个用例的 2-3s 是模块图
// 首次 import 的 transform 开销，落在钩子里而非用例里（慢用例门禁按 testcase time 判定）。
// hook 超时显式放宽：装载成本（模块图首次 transform），不是断言盲等。
beforeAll(async () => {
  await loadFresh()
}, 60_000)

describe('getBuiltinRetryRules 合并视图', () => {
  it('无远程缓存 = 编译期基线原样（source 恒 builtin，非空——基线随包在场）', async () => {
    const mod = await loadFresh()
    const rules = mod.getBuiltinRetryRules()
    expect(rules.length).toBeGreaterThan(0)
    expect(rules.every((r: RetryableErrorRule) => r.source === 'builtin')).toBe(true)
  })

  it('远程覆盖：同 id 覆盖（source 归一 remote）+ 新 id 追加到尾部', async () => {
    mockRemoteFetch({
      version: 1,
      rules: [
        { ...builtinRule('generic-429'), verdict: 'conditional', name: '远程修正版' },
        builtinRule('remote-new'),
      ],
    })
    const mod = await loadFresh()
    // 先拉取落缓存（fetch mock）
    await mod.syncRetryRulesRemote()
    const rules = mod.getBuiltinRetryRules()
    const overridden = rules.find((r: RetryableErrorRule) => r.id === 'generic-429')
    expect(overridden?.source).toBe('remote')
    expect(overridden?.verdict).toBe('conditional')
    const appended = rules.find((r: RetryableErrorRule) => r.id === 'remote-new')
    expect(appended?.source).toBe('remote')
    // 基线其余条目保持原位原样
    const untouched = rules.find((r: RetryableErrorRule) => r.id === 'generic-5xx')
    expect(untouched?.source).toBe('builtin')
  })
})

describe('setRetryRulesCustom 写侧（唯一写方）', () => {
  it('合法保存：customRules 全量落盘 + effectiveRules = 内置层 ⊕ custom（source 归一）', async () => {
    const mod = await loadFresh()
    const custom: RetryableErrorRule = { ...builtinRule('my-rule'), source: 'custom' }
    const result = mod.setRetryRulesCustom([custom])
    expect(result).toEqual({ ok: true })
    const raw = JSON.parse(readFileSync(EXT_CONFIG_PATH(), 'utf-8'))
    expect(raw.customRules).toHaveLength(1)
    expect(raw.customRules[0].source).toBe('custom')
    const ids = raw.effectiveRules.map((r: RetryableErrorRule) => `${r.id}:${r.source}`)
    expect(ids).toContain('my-rule:custom')
    expect(ids.some((s: string) => s.startsWith('generic-429:builtin'))).toBe(true)
  })

  it('校验失败不写盘（verdict 词表外）', async () => {
    const mod = await loadFresh()
    const result = mod.setRetryRulesCustom([{ ...builtinRule('bad'), verdict: 'bogus' as never, source: 'custom' }])
    expect(result.ok).toBe(false)
    expect(existsSync(EXT_CONFIG_PATH())).toBe(false)
  })

  it('kind 词表外值拒绝不写盘（per-class 闭合值域——分类侧消费域的写入侧防线）', async () => {
    const mod = await loadFresh()
    const badKind = mod.setRetryRulesCustom([{ ...builtinRule('bad-kind'), kind: 'turn_budget_exhausted', source: 'custom' }])
    expect(badKind.ok).toBe(false)
    if (!badKind.ok) expect(badKind.errors.join(';')).toContain('rate_limited / protocol_unsupported')
    expect(existsSync(EXT_CONFIG_PATH())).toBe(false)
    // 合法 kind 放行
    const goodKind = mod.setRetryRulesCustom([{ ...builtinRule('good-kind'), kind: 'rate_limited', source: 'custom' }])
    expect(goodKind).toEqual({ ok: true })
  })

  it('远程 payload kind 词表外 → guard 整体拒用（停留在基线，坏远程配置最坏后果不落盘）', async () => {
    mockRemoteFetch({
      version: 1,
      rules: [{ ...builtinRule('remote-bad-kind'), kind: 'no_such_kind' }],
    })
    const mod = await loadFresh()
    const result = await mod.syncRetryRulesRemote()
    // 拉取失败（guard 拒用）不阻断同步：effectiveRules 仍落基线（无 remote-bad-kind）
    expect(result.refreshed).toBe(false)
    const raw = JSON.parse(readFileSync(EXT_CONFIG_PATH(), 'utf-8'))
    expect(raw.effectiveRules.map((r: RetryableErrorRule) => r.id)).not.toContain('remote-bad-kind')
  })

  it('自定义 id 与内置层重叠拒绝（错误信息含恢复动作）', async () => {
    const mod = await loadFresh()
    const result = mod.setRetryRulesCustom([{ ...builtinRule('generic-429'), source: 'custom' }])
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.errors.join(';')).toContain('内置预设')
  })

  it('保存合并远程覆盖层：远程缓存有内容时 effectiveRules 含 remote 条目', async () => {
    mockRemoteFetch({ version: 1, rules: [builtinRule('remote-only')] })
    const mod = await loadFresh()
    await mod.syncRetryRulesRemote()
    mod.setRetryRulesCustom([])
    const raw = JSON.parse(readFileSync(EXT_CONFIG_PATH(), 'utf-8'))
    expect(raw.effectiveRules.map((r: RetryableErrorRule) => r.id)).toContain('remote-only')
  })
})

describe('syncRetryRulesRemote 远程生效落盘', () => {
  it('ext-config 不在场：补写基线落盘（§3.3.12 G1 基线默认生效——缺席不等于功能缺席）', async () => {
    mockRemoteFetch({ version: 1, rules: [builtinRule('remote-a')] })
    const mod = await loadFresh()
    const result = await mod.syncRetryRulesRemote()
    expect(result.refreshed).toBe(true)
    expect(existsSync(EXT_CONFIG_PATH())).toBe(true)
    const raw = JSON.parse(readFileSync(EXT_CONFIG_PATH(), 'utf-8'))
    expect(raw.customRules).toEqual([])
    // 基线规则在场（编译期基线 ⊕ 本次远程覆盖）
    expect(raw.effectiveRules.length).toBeGreaterThan(0)
    expect(raw.effectiveRules.map((r: RetryableErrorRule) => r.id)).toContain('remote-a')
  })

  it('[G1b] extension startupConfig 占位文件（空 effectiveRules）→ 同步无条件重算补基线', async () => {
    // 真实启动顺序：extension taiji.startupConfig 在 t<2s 先建占位（空 effectiveRules）
    writeExtConfig({ version: 1, customRules: [], effectiveRules: [] })
    mockRemoteFetch({ version: 1, rules: [builtinRule('remote-b')] })
    const mod = await loadFresh()
    await mod.syncRetryRulesRemote()
    const raw = JSON.parse(readFileSync(EXT_CONFIG_PATH(), 'utf-8'))
    expect(raw.customRules).toEqual([])
    expect(raw.effectiveRules.length).toBeGreaterThan(0) // 占位被派生段覆盖
    expect(raw.effectiveRules.map((r: RetryableErrorRule) => r.id)).toContain('remote-b')
  })

  it('ext-config 在场：refreshed 时 effectiveRules 重算落盘，customRules 保留', async () => {
    writeExtConfig({
      version: 1,
      customRules: [{ ...builtinRule('keep-me'), source: 'custom' }],
      effectiveRules: [{ ...builtinRule('stale') }],
    })
    mockRemoteFetch({ version: 1, rules: [builtinRule('fresh-remote')] })
    const mod = await loadFresh()
    const result = await mod.syncRetryRulesRemote()
    expect(result.refreshed).toBe(true)
    const raw = JSON.parse(readFileSync(EXT_CONFIG_PATH(), 'utf-8'))
    expect(raw.customRules.map((r: RetryableErrorRule) => r.id)).toEqual(['keep-me'])
    expect(raw.effectiveRules.map((r: RetryableErrorRule) => r.id)).toContain('fresh-remote')
    expect(raw.effectiveRules.map((r: RetryableErrorRule) => r.id)).not.toContain('stale')
  })
})

describe('readRetryRulesExtConfig 读侧', () => {
  it('缺失回落空集', async () => {
    const mod = await loadFresh()
    expect(mod.readRetryRulesExtConfig()).toEqual({ version: 1, customRules: [], effectiveRules: [] })
  })

  it('坏 JSON / 形状非法回落空集（不抛错）', async () => {
    mkdirSync(join(dataDir, 'agent', 'config'), { recursive: true })
    writeFileSync(EXT_CONFIG_PATH(), '{not json', 'utf-8')
    const mod = await loadFresh()
    expect(mod.readRetryRulesExtConfig()).toEqual({ version: 1, customRules: [], effectiveRules: [] })
    writeFileSync(EXT_CONFIG_PATH(), JSON.stringify({ version: 2 }), 'utf-8')
    expect(mod.readRetryRulesExtConfig()).toEqual({ version: 1, customRules: [], effectiveRules: [] })
  })
})

});

// ======================================================================
// ← src/services/__tests__/provider-extra-model-sync.test.ts（自 src/services/__tests__/ 迁入，import 相对路径 ../ → ../../ 调整）
// ======================================================================

/**
 * provider-extra-model-sync 单测（G-extra 存量刷新半边的合并写盘语义）。
 *
 * 红线用例：同 id 覆盖 / 新 id 追加 / 不删除本地（含用户手动加的模型）/ 非 taijiExtra
 * provider 不触碰 / models.json 无该 provider 条目时不创建 / 无变化 no-op（零写盘）。
 * 策略同 remote-provider-sync.test.ts（tmp dataDir + resetModules 动态 import）。
 *
 * 模板数据源是编译期快照（builtin-providers.json 的 taijiExtra 段），不 mock——用真实
 * opendesign 模板断言「快照里 reasoning 全 true」这类内容口径，快照改坏时这里会红。
 */

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('provider-extra-model-sync', () => {
let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'pems-test-'))
  vi.stubEnv('TAIJI_AGENT_DATA_DIR', dataDir)
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

async function loadFresh() {
  vi.resetModules()
  return await import('../../provider-extra-model-sync.js')
}

/**
 * 轻量 fake：只实现 sync 链路消费的 IConfigStore 面。upsertProvider 记录调用（写盘断言）
 * 并把结果回写内存（供「幂等重跑 no-op」断言用）。
 */
function makeConfigStore(initial: Record<string, Record<string, unknown>>) {
  const providers = new Map<string, Record<string, unknown>>(
    Object.entries(initial).map(([id, cfg]) => [id, structuredClone(cfg)]),
  )
  const upserts: Array<{ id: string; entry: Record<string, unknown> }> = []
  const store = {
    readModels: () => ({ providers: Object.fromEntries(providers) }),
    getProviderConfig: (id: string) => providers.get(id),
    upsertProvider: (id: string, entry: Record<string, unknown>) => {
      providers.set(id, structuredClone(entry))
      upserts.push({ id, entry })
      return {}
    },
    getEnabledModels: () => [],
    setEnabledModels: () => {},
    ensureProviderInWhitelist: () => {},
  }
  return { store: store as unknown as IConfigStore, upserts, providers }
}

function makeExtrasStore(): ProviderExtrasAccessors {
  const providers: Record<string, ProviderExtras> = {}
  return {
    getExtrasSync: (id: string) => providers[id],
    modify: async (id: string, fn: (cur: ProviderExtras | undefined) => ProviderExtras) => {
      providers[id] = fn(providers[id])
      return providers[id]
    },
    cleanScopedModelsResidue: async () => {},
  }
}

/**
 * sync 的写入口替身：直连 setProvider 实现（与生产 ConfigService.setProvider 相比只少实例占用
 * 守卫——无凭据写通道、不传占用裁决），断言面仍是 configStore.upsertProvider 收到的合并结果。
 * 每次调用一份新的 extrasStore（与改造前各调用点各建一份的形态一致）。
 */
async function syncViaSetProvider(
  mod: typeof import('../../provider-extra-model-sync.js'),
  configStore: IConfigStore,
  metadata?: import('../remote-provider-metadata.js').ProviderModelMetadataConfig,
) {
  const extrasStore = makeExtrasStore()
  const { setProvider } = await import('../../provider-config-helper.js')
  const passthrough = (providerId: string, data: SetProviderInput) => setProvider(configStore, undefined, extrasStore, undefined, providerId, data)
  return mod.syncBuiltinProviderModels({ configStore, extrasStore, setProvider: passthrough, ...(metadata ? { loadMetadata: () => metadata } : {}) })
}

// 首载成本预热（同 remote-config 家族测试注释）：本模块经 provider-catalog 连带装载
// builtin-providers.json 快照（1546 models），首次 import 的 transform/解析开销约 3-8s，
// 全部记在第一个用例头上（慢用例门禁按 testcase time 判定，阈值 2s）。钩子里先加载一次，
// 把那笔包级成本从用例耗时中剥离——不是放宽判据。
// hook 超时显式放宽：装载成本（快照 1546 models 首次解析），不是断言盲等。
beforeAll(async () => {
  await loadFresh()
}, 60_000)

describe('syncBuiltinProviderModels', () => {
  it('存量条目 reasoning:false → 用快照模板覆盖为 reasoning:true 且带 thinkingLevelMap/compat/cost', async () => {
    const { store, upserts } = makeConfigStore({
      opendesign: {
        models: [
          // 旧快照形态：非思考 + cost 缺键
          { id: 'deepseek-v4-pro', name: 'deepseek-v4-pro', api: 'openai-completions', reasoning: false, input: ['text'], contextWindow: 1048000, maxTokens: 32000 },
          // 用户自行追加的模型（模板里没有）→ 必须保留
          { id: 'my-local-model', name: 'My Local', api: 'openai-completions', reasoning: false, input: ['text'], contextWindow: 8000, maxTokens: 1000 },
        ],
      },
    })
    const mod = await loadFresh()
    const result = await syncViaSetProvider(mod, store)

    expect(result.updatedProviders).toEqual(['opendesign'])
    expect(upserts).toHaveLength(1)
    const models = upserts[0].entry.models as Array<Record<string, unknown>>

    const pro = models.find((m) => m.id === 'deepseek-v4-pro')
    expect(pro).toBeDefined()
    expect(pro!.reasoning).toBe(true)
    expect(pro!.thinkingLevelMap).toMatchObject({ off: 'off', high: 'high', max: 'max' })
    expect(pro!.compat).toMatchObject({ thinkingFormat: 'deepseek', supportsReasoningEffort: true })
    expect(pro!.cost).toMatchObject({ input: 1.32, output: 3.96 })
    // 2026-12-27 裁决：deepseek 系 maxTokens 统一收敛 32k（端点 output_budget 报 128k，
    // 但慢渠道下超大单轮输出会长时间爬行直至断连；快照源头与远程补丁双通道同步）。
    expect(pro!.maxTokens).toBe(32000)

    // 用户自定义模型保留（不删除本地）
    expect(models.some((m) => m.id === 'my-local-model')).toBe(true)
    // 模板新增的模型被追加（14 个模板 id 全在）
    expect(models.length).toBe(new Set([...models.map((m) => String(m.id))]).size)
    for (const id of ['deepseek-v4.1-flash-eco', 'minimax-m3.1-flash']) {
      expect(models.some((m) => m.id === id), `模板模型 ${id} 应被追加`).toBe(true)
    }
  })

  it('模板 null 值键不落盘（thinkingLevelMap 里的 null 档保留，其余字段不写 null）', async () => {
    const { store, upserts } = makeConfigStore({ opendesign: { models: [] } })
    const mod = await loadFresh()
    await syncViaSetProvider(mod, store)
    const models = upserts[0].entry.models as Array<Record<string, unknown>>

    // glm-5.3-flashx 的 medium 档为 null（端点显式拒绝）→ thinkingLevelMap 内层 null 保留
    const flashx = models.find((m) => m.id === 'glm-5.3-flashx')!
    expect((flashx.thinkingLevelMap as Record<string, string | null>).medium).toBeNull()
    // 顶层字段不出现 null（pi models.json 对象字段 null 会拒载整表）
    for (const m of models) {
      for (const [k, v] of Object.entries(m)) {
        expect(v, `${m.id} 的字段 ${k} 不应为 null`).not.toBeNull()
      }
    }
  })

  it('快照外 provider 不触碰（用户自建 custom provider 的模型原样保留、零写盘）', async () => {
    const { store, upserts } = makeConfigStore({
      'my-custom': { models: [{ id: 'x', name: 'X', api: 'openai-completions', reasoning: false, input: ['text'], contextWindow: 1000, maxTokens: 100 }] },
    })
    const mod = await loadFresh()
    const result = await syncViaSetProvider(mod, store)
    expect(result.updatedProviders).toEqual([])
    expect(upserts).toHaveLength(0)
  })

  it('锁定条目（userLocked:true）不被模板覆盖且 log 留痕，未锁定条目照常覆盖（D10）', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const { store, upserts } = makeConfigStore({
      opendesign: {
        models: [
          // 锁定：字段与模板不同 → 必须保留现场值（模板对 deepseek-v4-pro 的 reasoning/name/contextWindow 均不同）
          { id: 'deepseek-v4-pro', name: 'My Tuned', reasoning: false, contextWindow: 500, userLocked: true },
          // 未锁定：reasoning 与模板（true）不同 → 覆盖为模板值
          { id: 'glm-5.3-flashx', reasoning: false },
        ],
      },
    })
    const mod = await loadFresh()
    const result = await syncViaSetProvider(mod, store)

    expect(result.updatedProviders).toEqual(['opendesign'])
    const models = upserts[0].entry.models as Array<Record<string, unknown>>
    const locked = models.find((m) => m.id === 'deepseek-v4-pro')!
    expect(locked.userLocked).toBe(true)
    expect(locked.name).toBe('My Tuned')
    expect(locked.reasoning).toBe(false)
    expect(locked.contextWindow).toBe(500)
    // 未锁定条目跟随模板权威维护（32k 案例同形态：默认未锁定 → 域 5 修正照常下发）
    const refreshed = models.find((m) => m.id === 'glm-5.3-flashx')!
    expect(refreshed.reasoning).toBe(true)
    // 锁定跳过 log 留痕（排障通道）
    expect(logSpy.mock.calls.some((args) => String(args[0]).includes('locked model(s) skipped'))).toBe(true)
    logSpy.mockRestore()
  })

  it('锁定条目豁免不触发无谓写盘：唯一差异是锁定条目时零写盘（no-op 判定含锁定豁免）', async () => {
    const snapshot = (builtinSnapshot as { providers: Array<{ id: string; models: Array<Record<string, unknown>> }> })
      .providers.find((p) => p.id === 'opendesign')!
    const template = snapshot.models
    const current = template.map((m, i) => ({
      ...structuredClone(m),
      userLocked: true,
      // 唯一与模板不同的字段（锁定条目上）——旧行为（不判锁定）会因此写盘
      ...(i === 0 ? { contextWindow: 42 } : {}),
    }))
    const { store, upserts } = makeConfigStore({ opendesign: { models: current } })
    const mod = await loadFresh()
    const result = await syncViaSetProvider(mod, store)
    expect(result.updatedProviders).toEqual([])
    expect(upserts).toHaveLength(0)
  })

  it('快照内非附加段 provider（deepseek）：无域 5 补丁零物化（保持 override-only）；有补丁只物化补丁 id（F2）', async () => {
    const mod = await loadFresh()
    const noPatchStore = makeConfigStore({
      deepseek: { models: [{ id: 'deepseek-flash', reasoning: false, contextWindow: 1000 }] },
    })
    const noPatch = await syncViaSetProvider(mod, noPatchStore.store, { version: 1, providers: [] })
    expect(noPatch.updatedProviders).toEqual([])
    expect(noPatchStore.upserts).toHaveLength(0)

    const store = makeConfigStore({
      deepseek: { models: [{ id: 'deepseek-flash', reasoning: false, contextWindow: 1000, userLocked: true }] },
    })
    const metadata = {
      version: 1 as const,
      providers: [{ id: 'deepseek', models: [{ id: 'deepseek-flash', maxTokens: 32_000 }, { id: 'patch-only-id', contextWindow: 64_000 }] }],
    }
    const result = await syncViaSetProvider(mod, store.store, metadata)

    expect(result.updatedProviders).toEqual(['deepseek'])
    const models = store.upserts[0].entry.models as Array<Record<string, unknown>>
    const flash = models.find((m) => m.id === 'deepseek-flash')!
    // 锁定条目不被补丁覆盖；非补丁的快照模型（deepseek-v4-pro 等）不灌入 override 层
    expect(flash.userLocked).toBe(true)
    expect(models.some((m) => m.id === 'patch-only-id')).toBe(true)
    expect(models.some((m) => m.id === 'deepseek-v4-pro')).toBe(false)
  })

  it('models.json 无该 provider 条目 → 不创建（未添加的 provider 不出现在 pi 加载源）', async () => {
    const { store, upserts } = makeConfigStore({})
    const mod = await loadFresh()
    const result = await syncViaSetProvider(mod, store)
    expect(result.updatedProviders).toEqual([])
    expect(upserts).toHaveLength(0)
  })

  it('幂等：同步写盘后再跑一次 → 无变化 no-op（零写盘，防 mtime 抖动触发广播）', async () => {
    const { store, upserts } = makeConfigStore({ opendesign: { models: [] } })
    const mod = await loadFresh()
    await syncViaSetProvider(mod, store)
    expect(upserts).toHaveLength(1)

    const second = await syncViaSetProvider(mod, store)
    expect(second.updatedProviders).toEqual([])
    expect(upserts).toHaveLength(1)
  })
})

describe('templateModelToDefinition', () => {
  it('剥除顶层 null 键，保留嵌套 null（thinkingLevelMap 内层语义）', async () => {
    const mod = await loadFresh()
    const out = mod.templateModelToDefinition({
      id: 'm1',
      cost: null,
      compat: null,
      thinkingLevelMap: { off: 'off', medium: null },
      maxTokens: 1000,
    })
    expect(out).not.toHaveProperty('cost')
    expect(out).not.toHaveProperty('compat')
    expect(out.thinkingLevelMap).toEqual({ off: 'off', medium: null })
    expect(out.maxTokens).toBe(1000)
  })
})

});
