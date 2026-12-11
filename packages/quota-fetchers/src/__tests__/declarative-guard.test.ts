/**
 * 域 guard 收紧 + 引擎查表加固测试（prune card-04-1 / card-04-2 / card-04-3）。
 *
 * 覆盖（断言对外可观察行为：guard 判定值 + 引擎产出 reason）：
 * - card-04-1：isQuotaFetchersRemoteConfig 拒数组 fetchers 段（下标不得成为注册表 id 通道）；
 *   extraHeaders 值须 string 且名值不含 CR/LF/NUL；auth 须非空且元素在 QuotaAuthKind 词表内。
 *   畸形 = 整份拒绝（现有 fail-visible 语义：整体拒用回退基线，不部分采纳）。
 * - card-04-2：bodyCode.map 值域须在失败原因词表内（词表外/非串值 → guard 整体拒用）；
 *   引擎查表走自有键（服务端可控业务码 'constructor' 等不得命中 Object.prototype 继承属性）。
 * - card-04-3：fetch URL 守卫（仅 http/https、host 非空；请求不出发即归 parse）；
 *   单 fetcher 请求条目上界（1 主 + 20 辅），超限 = 配置畸形整体拒用。
 *
 * 运行：cd packages/quota-fetchers && npx vitest run src/__tests__/declarative-guard.test.ts
 */
import { describe, expect, it } from 'vitest'

import { isDeclarativeFetcherConfig, runDeclarativeFetcher, type DeclarativeFetcherConfig } from '../declarative-engine.js'
import { buildQuotaFetcherRegistry, isQuotaFetchersRemoteConfig } from '../index.js'
import type { QuotaFetchFailureReason } from '../types.js'

/** 合法声明式配置（基线 zhipu 条目等价最小形态，过 isDeclarativeFetcherConfig）。 */
function validConfig(overrides: Partial<DeclarativeFetcherConfig> = {}): DeclarativeFetcherConfig {
  return {
    label: 'Guard Probe',
    auth: ['api-key'],
    credential: 'raw',
    requests: [{ name: 'main', url: 'https://quota.test/x' }],
    windows: [{ slot: 'fiveHour', pct: { path: 'data.pct', via: 'direct' } }],
    ...overrides,
  }
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

async function fetchMustNotHappen(config: DeclarativeFetcherConfig): Promise<{ ok: boolean; reason?: string }> {
  return runDeclarativeFetcher(config, 'credential', undefined, async () => {
    throw new Error('must not fetch: request should be rejected before reaching the transport')
  })
}

// ── card-04-1 ①：fetchers 段拒数组（plain object 才收） ──────────────────────

describe('isQuotaFetchersRemoteConfig · fetchers 段形状（card-04-1）', () => {
  const entry = { zhipuProbe: validConfig() }

  it('数组 fetchers（空数组 / 单元素 / 多元素）→ 整份拒绝', () => {
    expect(isQuotaFetchersRemoteConfig({ version: 1, fetchers: [] })).toBe(false)
    expect(isQuotaFetchersRemoteConfig({ version: 1, fetchers: [validConfig()] })).toBe(false)
    expect(isQuotaFetchersRemoteConfig({ version: 1, fetchers: [validConfig(), validConfig()] })).toBe(false)
  })

  it('数组 overlay 被 guard 拒绝后，消费方按覆盖缺席回退（下标 id 通道不存在于注册表）', () => {
    // 注册表入参契约是「已过 guard 的 overlay」（QuotaFetchersRemoteConfig）；guard 拒绝
    // 数组形态后，runtime / 守望的消费路径只会以 null（覆盖缺席）构建注册表
    const registry = buildQuotaFetcherRegistry(null)
    expect(registry.has('0')).toBe(false)
    expect(registry.has('1')).toBe(false)
  })

  it('plain object fetchers 照常放行（既有语义保持）', () => {
    expect(isQuotaFetchersRemoteConfig({ version: 1, fetchers: entry })).toBe(true)
  })
})

// ── card-04-1 ②③：extraHeaders 值域 + auth 词表 ─────────────────────────────

describe('isDeclarativeFetcherConfig · extraHeaders / auth（card-04-1）', () => {
  it.each([
    ['值是对象（会被静默字符串化成 [object Object]）', { 'x-probe': { nested: 1 } }],
    ['值含 CR LF（fetch 抛错被误归 network + 请求头注入面）', { 'x-probe': 'a\r\nx-forged: 1' }],
    ['值含 NUL', { 'x-probe': 'a\0b' }],
    ['头名含 CR LF', { 'x\r\ny': 'v' }],
    ['extraHeaders 为数组', [{ 'x-probe': 'v' }]],
  ])('extraHeaders %s → false', (_name, extraHeaders) => {
    expect(isDeclarativeFetcherConfig(validConfig({ extraHeaders: extraHeaders as DeclarativeFetcherConfig['extraHeaders'] }))).toBe(false)
  })

  it('extraHeaders 合法（plain object + string 值）→ true', () => {
    expect(isDeclarativeFetcherConfig(validConfig({ extraHeaders: { 'x-timezone': 'UTC' } }))).toBe(true)
  })

  it.each([
    ['空数组（provider 被列进可守望清单而 arm 永远取不到凭据）', []],
    ['词表外元素', ['bogus-kind']],
    ['混合词表外元素', ['api-key', 'nope']],
    ['非字符串元素', ['api-key', 42]],
  ])('auth %s → false', (_name, auth) => {
    expect(isDeclarativeFetcherConfig(validConfig({ auth: auth as DeclarativeFetcherConfig['auth'] }))).toBe(false)
  })

  it('auth 非空且元素全在 QuotaAuthKind 词表内 → true', () => {
    expect(isDeclarativeFetcherConfig(validConfig({ auth: ['api-key', 'oauth', 'cookie'] }))).toBe(true)
  })
})

// ── card-04-2：bodyCode.map 值域 + 引擎自有键查表 ────────────────────────────

describe('isDeclarativeFetcherConfig · bodyCode.map 值域（card-04-2）', () => {
  /** 类型系统层面词表外 map 值不可构造（map?: Record<string, QuotaFetchFailureReason>）——
   *  wire 形态来自 overlay JSON，测试经 unknown 旁路构造畸形值。 */
  const bodyCodeWithMap = (map: unknown): DeclarativeFetcherConfig['bodyCode'] =>
    ({ path: 'code', success: 0, map }) as unknown as DeclarativeFetcherConfig['bodyCode']

  it.each([
    ['词表外字符串值', { 1: 'bogus-reason' }],
    ['数值形态值', { 1: 404 }],
    ['map 为数组', ['unauthorized']],
  ])('map %s → false', (_name, map) => {
    expect(isDeclarativeFetcherConfig(validConfig({ bodyCode: bodyCodeWithMap(map) }))).toBe(false)
  })

  it('map 合法（值全在失败原因词表内）→ true；空 map 合法', () => {
    expect(isDeclarativeFetcherConfig(validConfig({ bodyCode: { path: 'code', success: 0, map: { 401: 'unauthorized', 403: 'unauthorized' } } }))).toBe(true)
    expect(isDeclarativeFetcherConfig(validConfig({ bodyCode: { path: 'code', success: 0, map: {} } }))).toBe(true)
  })

  it('overlay 中任一条目的 map 值词表外 → 整份 overlay 拒绝', () => {
    expect(
      isQuotaFetchersRemoteConfig({ version: 1, fetchers: { x: validConfig({ bodyCode: bodyCodeWithMap({ 1: 'bogus-reason' }) }) } }),
    ).toBe(false)
  })
})

describe('runDeclarativeFetcher · bodyCode 查表自有键（card-04-2）', () => {
  const config = (map: Record<string, QuotaFetchFailureReason>): DeclarativeFetcherConfig =>
    validConfig({ bodyCode: { path: 'code', success: ['OK'], map } })

  it.each(['constructor', 'toString', 'hasOwnProperty', '__proto__'])(
    '空 map + 服务端业务码 %s → 走 else（不命中 Object.prototype 继承属性）',
    async (code) => {
      const out = await runDeclarativeFetcher(config({}), 'credential', undefined, async () => jsonResponse({ code }))
      expect(out).toEqual({ ok: false, reason: 'no-subscription' })
    },
  )

  it('map 有命中键但值非法的防御由 guard 承担后，查表只认自有键（401 键与 toString 码互不串扰）', async () => {
    const out = await runDeclarativeFetcher(config({ 401: 'unauthorized' }), 'credential', undefined, async () =>
      jsonResponse({ code: 'toString' }))
    expect(out).toEqual({ ok: false, reason: 'no-subscription' })
    const hit = await runDeclarativeFetcher(config({ E1: 'parse' }), 'credential', undefined, async () =>
      jsonResponse({ code: 'E1' }))
    expect(hit).toEqual({ ok: false, reason: 'parse' })
  })
})

// ── card-04-3：fetch URL 守卫 + 请求条目上界 ────────────────────────────────

describe('runDeclarativeFetcher · fetch URL 守卫（card-04-3）', () => {
  it.each([
    ['file scheme', 'file:///etc/passwd'],
    ['data scheme', 'data:text/plain,hello'],
    ['无法解析的地址', 'not a url at all'],
    ['javascript scheme', 'javascript:alert(1)'],
  ])('requests[].url = %s → 请求不出发，归 parse', async (_name, url) => {
    const out = await fetchMustNotHappen(validConfig({ requests: [{ name: 'main', url }] }))
    expect(out).toEqual({ ok: false, reason: 'parse' })
  })

  it('辅助请求 URL 非法 → 该辅助请求独立降级（主数据保留，resetSec 折 null）', async () => {
    const config = validConfig({
      requests: [
        { name: 'main', url: 'https://quota.test/main' },
        { name: 'detail', url: 'file:///etc/passwd', role: 'auxiliary' },
      ],
      windows: [
        { slot: 'fiveHour', pct: { path: 'data.pct', via: 'direct' }, resetSec: { path: 'detail.resetMs', mode: 'relativeMs', fromRequest: 'detail' } },
      ],
    })
    let fetched: string[] = []
    const out = await runDeclarativeFetcher(config, 'credential', undefined, async (url) => {
      fetched.push(url)
      return jsonResponse({ data: { pct: 50 }, detail: { resetMs: 600000 } })
    })
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(fetched).toEqual(['https://quota.test/main'])
    expect(out.data.wins[0]).toEqual({ pct: 50, resetSec: null })
  })

  it('空 authority 形态被 WHATWG 归一化（http:///x → host "x"）——http/https 解析后不存在空 host 形态，守卫 host 检查为防御性边界', async () => {
    const out = await runDeclarativeFetcher(
      validConfig({ requests: [{ name: 'main', url: 'http:///quota' }] }),
      'credential',
      undefined,
      async () => jsonResponse({ data: { pct: 1 } }),
    )
    expect(out.ok).toBe(true)
  })

  it('http/https 且 host 非空 → 照常发出（守卫不误伤合法目标）', async () => {
    const out = await runDeclarativeFetcher(
      validConfig({ requests: [{ name: 'main', url: 'http://127.0.0.1:9/quota' }] }),
      'credential',
      undefined,
      async () => jsonResponse({ data: { pct: 10 } }),
    )
    expect(out).toEqual({ ok: true, data: { label: 'Guard Probe', wins: [{ pct: 10, resetSec: null }, { pct: null, resetSec: null }, { pct: null, resetSec: null }] } })
  })
})

describe('isDeclarativeFetcherConfig · 请求条目上界（card-04-3）', () => {
  const requestsOf = (n: number): DeclarativeFetcherConfig['requests'] =>
    Array.from({ length: n }, (_, i) => (i === 0 ? { name: 'main', url: 'https://quota.test/x' } : { name: `aux${i}`, url: `https://quota.test/aux${i}`, role: 'auxiliary' as const }))

  it('1 主 + 20 辅助（上界内）→ true', () => {
    expect(isDeclarativeFetcherConfig(validConfig({ requests: requestsOf(21) }))).toBe(true)
  })

  it('1 主 + 21 辅助（超界）→ false（配置畸形整体拒用）', () => {
    expect(isDeclarativeFetcherConfig(validConfig({ requests: requestsOf(22) }))).toBe(false)
  })
})
