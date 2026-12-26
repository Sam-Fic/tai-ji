/** @real-impl src/infra/model-connection-tester.ts */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { ModelConnectionTester } from '../../infra/model-connection-tester.js'

describe('ModelConnectionTester：3 协议最小请求（本地 stub server）', () => {
  let server: Server | undefined
  let captured: Array<{ url: string; headers: Record<string, string | string[] | undefined>; body: string }> = []

  /** 启动 stub：记录请求并回固定响应（默认 200）。 */
  async function startStub(status = 200, responseBody = '{}'): Promise<string> {
    server = createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk) => { raw += chunk })
      req.on('end', () => {
        captured.push({ url: req.url ?? '', headers: req.headers, body: raw })
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(responseBody)
      })
    })
    await new Promise<void>(resolve => { server!.listen(0, '127.0.0.1', resolve) })
    const { port } = server.address() as AddressInfo
    return `http://127.0.0.1:${port}`
  }

  afterEach(async () => {
    captured = []
    vi.unstubAllGlobals()
    if (server) {
      await new Promise<void>(resolve => { server!.close(() => resolve()) })
      server = undefined
    }
  })

  it('anthropic-messages → POST {baseUrl}/v1/messages，x-api-key + anthropic-version + max_tokens:1', async () => {
    const baseUrl = await startStub()
    const result = await new ModelConnectionTester().test({ api: 'anthropic-messages', modelId: 'k3', baseUrl, apiKey: 'sk-a' })
    expect(result.api).toBe('anthropic-messages')
    expect(result.modelId).toBe('k3')
    expect(result.ok).toBe(true)
    expect(result.durationMs).toBeTypeOf('number')
    expect(captured).toHaveLength(1)
    expect(captured[0].url).toBe('/v1/messages')
    expect(captured[0].headers['x-api-key']).toBe('sk-a')
    expect(captured[0].headers['anthropic-version']).toBe('2023-06-01')
    const body = JSON.parse(captured[0].body) as Record<string, unknown>
    expect(body.model).toBe('k3')
    expect(body.max_tokens).toBe(1)
    expect(body.messages).toEqual([{ role: 'user', content: 'ping' }])
  })

  it('openai-completions → POST {baseUrl}/chat/completions，Bearer + max_tokens:1', async () => {
    const baseUrl = await startStub()
    const result = await new ModelConnectionTester().test({ api: 'openai-completions', modelId: 'deepseek-chat', baseUrl: `${baseUrl}/v1`, apiKey: 'sk-b' })
    expect(result.ok).toBe(true)
    expect(captured[0].url).toBe('/v1/chat/completions')
    expect(captured[0].headers.authorization).toBe('Bearer sk-b')
    const body = JSON.parse(captured[0].body) as Record<string, unknown>
    expect(body.model).toBe('deepseek-chat')
    expect(body.max_tokens).toBe(1)
    expect(body.messages).toEqual([{ role: 'user', content: 'ping' }])
  })

  it('openai-responses → POST {baseUrl}/responses，Bearer + max_output_tokens:16（协议下限，P-test-req）', async () => {
    const baseUrl = await startStub()
    const result = await new ModelConnectionTester().test({ api: 'openai-responses', modelId: 'gpt-5.6-luna', baseUrl: `${baseUrl}/v1`, apiKey: 'sk-c' })
    expect(result.ok).toBe(true)
    expect(captured[0].url).toBe('/v1/responses')
    expect(captured[0].headers.authorization).toBe('Bearer sk-c')
    const body = JSON.parse(captured[0].body) as Record<string, unknown>
    expect(body.model).toBe('gpt-5.6-luna')
    // 16 = OpenAI Responses 硬下限（pi-ai api/openai-responses.js:16-17）；用 1 会被 400 拒绝
    expect(body.max_output_tokens).toBe(16)
    expect(body.input).toBe('ping')
  })

  it('baseUrl 末尾斜杠不产生双斜杠（归一化）', async () => {
    const baseUrl = await startStub()
    await new ModelConnectionTester().test({ api: 'openai-completions', modelId: 'm', baseUrl: `${baseUrl}/v1///`, apiKey: 'k' })
    expect(captured[0].url).toBe('/v1/chat/completions')
  })

  it('非 2xx → http_error|<status>|<响应体截断>（如实带回状态码与真实原因）', async () => {
    const baseUrl = await startStub(401, JSON.stringify({ error: { message: 'The API Key appears to be invalid' } }))
    const result = await new ModelConnectionTester().test({ api: 'anthropic-messages', modelId: 'k3', baseUrl, apiKey: 'bad' })
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/^http_error\|401\|/)
    expect(result.error).toContain('The API Key appears to be invalid')
  })

  it('不可达端点 → network_error|<message>（不冒充 HTTP 错误）', async () => {
    const result = await new ModelConnectionTester().test({ api: 'openai-completions', modelId: 'm', baseUrl: 'http://127.0.0.1:1', apiKey: 'k' })
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/^network_error\|/)
  })

  it('未知协议 → unsupported（防御：调用方未按 supports 过滤时也不发包）', async () => {
    const result = await new ModelConnectionTester().test({ api: 'google-generative-ai', modelId: 'm', baseUrl: 'http://127.0.0.1:1' })
    expect(result).toEqual({ api: 'google-generative-ai', modelId: 'm', ok: false, error: 'unsupported' })
  })

  // ── x-opencode-session / x-opencode-client 注入（2026-10-21，与 pi 真实聊天请求同源）──
  // 判定口径与 pi getSessionHeaders 同源（@earendil-works/pi-coding-agent@1.0.0
  // provider-attribution.js:50-59）：provider id ∈ {opencode, opencode-go} 或 hostname
  // 严格 = opencode.ai，双分支。fetch 经 vi.stubGlobal 拦截（不真发外网），断言
  // init.headers 的注入行为。

  /** fetch stub：捕获 (url, init) 后回 200 空体，不产生真实网络请求。 */
  function stubFetch(): Array<{ url: string; headers: Record<string, string> }> {
    const calls: Array<{ url: string; headers: Record<string, string> }> = []
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      calls.push({ url: String(_url), headers: init?.headers ?? {} })
      return new Response('{}', { status: 200 })
    }))
    return calls
  }

  it('opencode 端点（hostname=opencode.ai）→ 注入一次性 x-opencode-session（test- 前缀，两次调用值不同）+ x-opencode-client=pi', async () => {
    const calls = stubFetch()
    const tester = new ModelConnectionTester()
    const req = { api: 'openai-completions' as const, modelId: 'deepseek-v4-flash', apiKey: 'k' }
    await tester.test({ ...req, baseUrl: 'https://opencode.ai/zen/go/v1' })
    await tester.test({ ...req, baseUrl: 'https://opencode.ai/zen/go/v1/' })
    expect(calls).toHaveLength(2)
    const first = calls[0]!.headers['x-opencode-session']
    expect(first).toMatch(/^test-/)
    expect(calls[1]!.headers['x-opencode-session']).toMatch(/^test-/)
    expect(calls[1]!.headers['x-opencode-session']).not.toBe(first)
    // client 头与 pi attribution 层同构（真实聊天同批注入，测试请求等价）
    expect(calls[0]!.headers['x-opencode-client']).toBe('pi')
    expect(calls[0]!.url).toBe('https://opencode.ai/zen/go/v1/chat/completions')
  })

  it('provider-id 命中分支（opencode / opencode-go + 自定义网关 baseUrl）→ 同样注入（与 pi 双分支判定一致）', async () => {
    // 内置 opencode provider 配自定义网关/镜像的形态：真实聊天按 provider id 注入，
    // 测试请求只判 baseUrl 会漏注入 → 测试 400 而聊天可用（脱节）
    const calls = stubFetch()
    const tester = new ModelConnectionTester()
    const req = { api: 'openai-completions' as const, modelId: 'm1', apiKey: 'k', baseUrl: 'https://gw.internal.example.com/v1' }
    await tester.test({ ...req, providerId: 'opencode' })
    await tester.test({ ...req, providerId: 'opencode-go' })
    expect(calls).toHaveLength(2)
    expect(calls[0]!.headers['x-opencode-session']).toMatch(/^test-/)
    expect(calls[0]!.headers['x-opencode-client']).toBe('pi')
    expect(calls[1]!.headers['x-opencode-session']).toMatch(/^test-/)
  })

  it('非 opencode 端点 / 子域（api.opencode.ai）/ 非 opencode 系 providerId → 不注入', async () => {
    const calls = stubFetch()
    const tester = new ModelConnectionTester()
    await tester.test({ api: 'openai-completions', modelId: 'm1', baseUrl: 'https://api.deepseek.com', apiKey: 'k', providerId: 'deepseek' })
    await tester.test({ api: 'openai-completions', modelId: 'm2', baseUrl: 'https://api.opencode.ai/v1', apiKey: 'k' })
    expect(calls).toHaveLength(2)
    expect(calls[0]!.headers['x-opencode-session']).toBeUndefined()
    expect(calls[0]!.headers['x-opencode-client']).toBeUndefined()
    expect(calls[1]!.headers['x-opencode-session']).toBeUndefined()
    vi.unstubAllGlobals()
  })

  it('supports()：三协议 true、其他 false', () => {
    const tester = new ModelConnectionTester()
    expect(tester.supports('anthropic-messages')).toBe(true)
    expect(tester.supports('openai-completions')).toBe(true)
    expect(tester.supports('openai-responses')).toBe(true)
    expect(tester.supports('google-vertex')).toBe(false)
  })
})
