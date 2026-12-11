/**
 * opendesign workspaceUrl 守卫与日志脱敏测试（prune card-09-2）。
 *
 * 覆盖（断言对外可观察行为：outcome reason、fetch 调用、warn 出口内容）：
 * - 非法 workspaceUrl（解析失败 / 非 http/https scheme）→ parse（配置侧归因，不再落
 *   network），不发请求，参数原文不出现在 warn 出口（watch.log 通道）——守卫是唯一
 *   回吐防线（单点载荷，请求出发前整串拦截）；
 * - 合法目标的真实网络异常（undici「fetch failed」形态，消息不内嵌 URL）→ network
 *   归因保持。
 *
 * 运行：cd packages/quota-fetchers && npx vitest run src/__tests__/opendesign-url-guard.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { opendesignFetcher } from '../opendesign.js'
import { setQuotaEngineWarnSink } from '../types.js'

const TOKEN = 'URLTOKEN9876543210'
/** 合法目标（带查询串——脱敏断言用）。 */
const WORKSPACE_URL = `https://amr-api.open-design.ai/api/v1/workspaces/ws01/billing/coding-plan-usage?token=${TOKEN}`

const warnings: string[] = []
const fetchMock = vi.fn()

beforeEach(() => {
  warnings.length = 0
  setQuotaEngineWarnSink((message, details) => {
    warnings.push(details !== undefined ? `${message} ${JSON.stringify(details)}` : message)
  })
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  setQuotaEngineWarnSink(() => {})
  vi.unstubAllGlobals()
})

async function fetchWith(url: string): Promise<{ ok: boolean; reason?: string }> {
  return opendesignFetcher.fetchQuota('a=1', 'cookie', { quotaParams: { workspaceUrl: url } }) as Promise<{ ok: boolean; reason?: string }>
}

describe('workspaceUrl 守卫（card-09-2）', () => {
  it.each([
    ['解析失败（含查询串标记）', `not a url at all ?token=${TOKEN}`],
    ['file scheme', 'file:///etc/passwd'],
    ['data scheme', 'data:text/plain,hello'],
  ])('%s → parse（配置侧归因，不再 network），请求不出发，原文不进 warn 出口', async (_name, url) => {
    const out = await fetchWith(url)
    expect(out).toEqual({ ok: false, reason: 'parse' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(warnings.join('\n')).not.toContain(TOKEN)
  })

  it('合法 http/https 目标照常发出（守卫不误伤）', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ windows: [] }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const out = await fetchWith('https://amr-api.open-design.ai/api/v1/workspaces/ws01/billing/coding-plan-usage')
    expect(out).toEqual({ ok: false, reason: 'no-subscription' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://amr-api.open-design.ai/api/v1/workspaces/ws01/billing/coding-plan-usage')
  })
})

describe('workspaceUrl 守卫：内嵌用户名口令（rr-7 / card-09-2 同族）', () => {
  it.each([
    ['仅用户名', `https://user@amr-api.open-design.ai/api/v1/workspaces/ws01?token=${TOKEN}`],
    ['仅口令', `https://:URLPASS9876543210@amr-api.open-design.ai/api/v1/workspaces/ws01?token=${TOKEN}`],
    ['用户名 + 口令', `https://user:URLPASS9876543210@amr-api.open-design.ai/api/v1/workspaces/ws01?token=${TOKEN}`],
  ])('%s → parse（配置侧归因），请求不出发，URL 整串（含凭据）不进 warn 出口', async (_name, url) => {
    const out = await fetchWith(url)
    expect(out).toEqual({ ok: false, reason: 'parse' })
    expect(fetchMock).not.toHaveBeenCalled()
    const warnText = warnings.join('\n')
    expect(warnText).not.toContain(TOKEN)
    expect(warnText).not.toContain('URLPASS9876543210')
    expect(warnText).not.toContain('user@amr-api')
  })
})

describe('合法目标的真实网络异常（card-09-2 归因边界）', () => {
  it('undici 形态的 fetch failed（消息不内嵌 URL）→ network 归因保持，查询串不落 warn 出口', async () => {
    fetchMock.mockRejectedValue(new Error('fetch failed'))
    const out = await fetchWith(WORKSPACE_URL)
    expect(out).toEqual({ ok: false, reason: 'network' })
    expect(warnings.join('\n')).not.toContain(TOKEN)
  })
})
