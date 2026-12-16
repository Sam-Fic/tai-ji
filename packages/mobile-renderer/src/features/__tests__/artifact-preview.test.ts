// artifact-preview 单测（remote-host-parity F13/E13，MP2 逻辑面 + MP3 deps 形态）。
//
// 锁定契约：
// - rel 派生：ADR-0141 会话树锚点 `ext-sessions/<sid>/artifacts/` 切分；锚外/空 rel = null
//   （不可服务，不猜前缀）；sid 全锚定防跨会话误切；
// - URL 拼接：`<origin>/artifact/<sid>/<ticket>/<rel>?r=<revision>`；rel 逐段编码
//   （空格/中文/#/? 不破坏段结构）；origin 尾斜杠容忍；
// - 票据缓存：同 session 复用（有效期内同票据——MP2 非一次性）、过期重签、in-flight 去重、
//   WS 断开事件清缓存（事件驱动重取，非轮询——ADR-0097/0190）；
// - readArtifact：200 → content；403 → 清缓存重签重试一次（MP2 过期侧）；重试仍 403 →
//   forbidden；404 → not_found；413 → too_large；网络异常 → network；credentials omit；
// - chatArtifactDeps 双形态：旧容器 1 参调用（fallbackSessionId 闭包）/ 新契约 2 参
//   显式参优先。
//
// mock 策略：ArtifactPreviewDeps 注入面（ticketSource/fetcher/originOf/now/onConnectionLost
// 全 fake）——零连接态依赖，纯进程内驱动。
import { describe, expect, it, vi } from 'vitest'
import {
  artifactRelOf,
  artifactUrl,
  chatArtifactDeps,
  createArtifactPreview,
  type ArtifactFetcher,
  type ArtifactPreviewDeps,
} from '../artifact-preview'

const SID = '01a27c2e-e277-7733-b285-0130d559fc86'
const ARTIFACT_ABS = `/data/taiji/ext-sessions/${SID}/artifacts/report.html`
const T0 = 1_000_000

interface TicketCall { // oe-exempt:20261216:test:票据源 fake 的调用记录形状（进程内驱动断言用）
  sessionId: string
}

/** 票据源 fake：按序返回预设票，记录调用 */
function makeTicketSource(receipts: Array<{ ticket: string; expiresAt: number }>) {
  const calls: TicketCall[] = []
  let i = 0
  return {
    calls,
    ticket: vi.fn(async (sessionId: string) => {
      calls.push({ sessionId })
      const r = receipts[Math.min(i, receipts.length - 1)]
      i += 1
      return r
    }),
  }
}

/** fetch fake：按序返回预设响应（status/text），记录 (url, init) */
function makeFetcher(responses: Array<{ status: number; body?: string }>) {
  const requests: Array<{ url: string; init: { credentials: RequestCredentials } }> = []
  let i = 0
  const fn: ArtifactFetcher = vi.fn(async (url, init) => {
    requests.push({ url, init })
    const r = responses[Math.min(i, responses.length - 1)]
    i += 1
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      text: async () => r.body ?? '',
    } as Response
  })
  return { requests, fetcher: fn }
}

function makeDeps(overrides: Partial<ArtifactPreviewDeps> = {}): {
  deps: ArtifactPreviewDeps
  ticketCalls: TicketCall[]
  fetchRequests: Array<{ url: string; init: { credentials: RequestCredentials } }>
} {
  const source = makeTicketSource([{ ticket: 'T1', expiresAt: T0 + 30 * 60 * 1000 }])
  const f = makeFetcher([{ status: 200, body: '<html></html>' }])
  return {
    deps: {
      ticketSource: { ticket: source.ticket },
      fetcher: f.fetcher,
      originOf: () => 'http://192.168.1.10:39321',
      now: () => T0,
      onConnectionLost: () => () => {},
      ...overrides,
    },
    ticketCalls: source.calls,
    fetchRequests: f.requests,
  }
}

describe('artifactRelOf（锚点切分）', () => {
  it('锚内切出产物树内 rel', () => {
    expect(artifactRelOf(SID, ARTIFACT_ABS)).toBe('report.html')
    expect(artifactRelOf(SID, `/data/x/ext-sessions/${SID}/artifacts/a/b/c.css`)).toBe('a/b/c.css')
  })

  it('锚外路径 / 空 rel → null（不可服务，不猜前缀）', () => {
    expect(artifactRelOf(SID, '/data/taiji/ext-sessions/other/artifacts/a.html')).toBeNull()
    expect(artifactRelOf(SID, `/data/taiji/ext-sessions/${SID}/image-cache/pic.png`)).toBeNull()
    expect(artifactRelOf(SID, `/data/taiji/ext-sessions/${SID}/artifacts/`)).toBeNull()
    expect(artifactRelOf(SID, '/random/path.html')).toBeNull()
  })

  it('sid 全锚定：同前缀不同 sid 不误切', () => {
    const other = '01a27c2e-e277-7733-b285-0130d559fc87'
    expect(artifactRelOf(SID, `/d/ext-sessions/${other}/artifacts/a.html`)).toBeNull()
  })
})

describe('artifactUrl（同源拼接）', () => {
  it('origin 尾斜杠容忍 + revision 参数', () => {
    expect(artifactUrl(SID, 'TKN', 'a.html', 3, 'http://h:1')).toBe(
      `http://h:1/artifact/${SID}/TKN/a.html?r=3`,
    )
    expect(artifactUrl(SID, 'TKN', 'a.html', 0, 'http://h:1/')).toBe(
      `http://h:1/artifact/${SID}/TKN/a.html?r=0`,
    )
  })

  it('rel 逐段编码：空格/中文/#/? 不破坏段结构', () => {
    expect(artifactUrl(SID, 'TKN', 'my report#1.html', 1, 'http://h')).toBe(
      `http://h/artifact/${SID}/TKN/my%20report%231.html?r=1`,
    )
    expect(artifactUrl(SID, 'TKN', '中文/图 片.png', 1, 'http://h')).toBe(
      `http://h/artifact/${SID}/TKN/%E4%B8%AD%E6%96%87/%E5%9B%BE%20%E7%89%87.png?r=1`,
    )
  })
})

describe('票据缓存与重取（MP2 逻辑面）', () => {
  it('有效期内同 session 复用同一票据（非一次性）', async () => {
    const { deps, ticketCalls, fetchRequests } = makeDeps()
    const p = createArtifactPreview(deps)
    const u1 = await p.artifactUrlOf(SID, ARTIFACT_ABS, 0)
    const u2 = await p.artifactUrlOf(SID, ARTIFACT_ABS, 1)
    expect(ticketCalls).toHaveLength(1)
    expect(u1).toBe(`http://192.168.1.10:39321/artifact/${SID}/T1/report.html?r=0`)
    expect(u2).toBe(`http://192.168.1.10:39321/artifact/${SID}/T1/report.html?r=1`)
    expect(fetchRequests).toHaveLength(0) // artifactUrlOf 不 fetch
  })

  it('不同 session 各自签发（per-session 分区）', async () => {
    const { deps, ticketCalls } = makeDeps()
    const p = createArtifactPreview(deps)
    const sid2 = '01a27c2e-e277-7733-b285-0130d559fc99'
    await p.artifactUrlOf(SID, ARTIFACT_ABS, 0)
    await p.artifactUrlOf(sid2, `/d/ext-sessions/${sid2}/artifacts/x.html`, 0)
    expect(ticketCalls.map((c) => c.sessionId).sort()).toEqual([SID, sid2].sort())
  })

  it('懒过期：now 越过 expiresAt 后重签（读时判定，无定时器）', async () => {
    let now = T0
    const { deps, ticketCalls } = makeDeps({ now: () => now })
    const p = createArtifactPreview(deps)
    await p.artifactUrlOf(SID, ARTIFACT_ABS, 0)
    now = T0 + 30 * 60 * 1000 // 恰达过期时刻（now < expiresAt 不再成立）
    await p.artifactUrlOf(SID, ARTIFACT_ABS, 0)
    expect(ticketCalls).toHaveLength(2)
  })

  it('in-flight 去重：并发两次只签一次', async () => {
    const source = makeTicketSource([{ ticket: 'T1', expiresAt: T0 + 1000 }])
    let release!: () => void
    source.ticket = vi.fn(async (sessionId: string) => {
      source.calls.push({ sessionId })
      await new Promise<void>((r) => {
        release = r
      })
      return { ticket: 'T1', expiresAt: T0 + 1000 }
    })
    const p = createArtifactPreview(
      makeDeps({ ticketSource: { ticket: source.ticket } }).deps,
    )
    const [a, b] = [p.artifactUrlOf(SID, ARTIFACT_ABS, 0), p.artifactUrlOf(SID, ARTIFACT_ABS, 0)]
    release()
    await Promise.all([a, b])
    expect(source.calls).toHaveLength(1)
  })

  it('WS 断开事件 → 清缓存 → 下次重签（事件驱动重取）', async () => {
    let lostCb: (() => void) | null = null
    const { deps, ticketCalls } = makeDeps({
      onConnectionLost: (cb) => {
        lostCb = cb
        return () => {}
      },
    })
    const p = createArtifactPreview(deps)
    await p.artifactUrlOf(SID, ARTIFACT_ABS, 0)
    expect(lostCb).toBeTypeOf('function')
    lostCb!()
    await p.artifactUrlOf(SID, ARTIFACT_ABS, 0)
    expect(ticketCalls).toHaveLength(2)
  })
})

describe('readArtifact（同源 fetch + 失败语义）', () => {
  it('200 → content；credentials omit；revision=0', async () => {
    const f = makeFetcher([{ status: 200, body: '<b>hi</b>' }])
    const { deps } = makeDeps({ fetcher: f.fetcher })
    const p = createArtifactPreview(deps)
    const r = await p.readArtifact(SID, ARTIFACT_ABS)
    expect(r).toEqual({ content: '<b>hi</b>' })
    expect(f.requests[0].init.credentials).toBe('omit')
    expect(f.requests[0].url).toBe(`http://192.168.1.10:39321/artifact/${SID}/T1/report.html?r=0`)
  })

  it('403 → 清缓存重签 → 重试一次成功（MP2 过期侧解除）', async () => {
    const source = makeTicketSource([
      { ticket: 'OLD', expiresAt: T0 + 30 * 60 * 1000 },
      { ticket: 'NEW', expiresAt: T0 + 30 * 60 * 1000 },
    ])
    const f = makeFetcher([
      { status: 403 },
      { status: 200, body: '<html>ok</html>' },
    ])
    const { deps } = makeDeps({ ticketSource: { ticket: source.ticket }, fetcher: f.fetcher })
    const p = createArtifactPreview(deps)
    const r = await p.readArtifact(SID, ARTIFACT_ABS)
    expect(r).toEqual({ content: '<html>ok</html>' })
    expect(source.calls).toHaveLength(2)
    expect(f.requests[0].url).toContain('/OLD/')
    expect(f.requests[1].url).toContain('/NEW/')
  })

  it('重试仍 403 → reject reason=forbidden', async () => {
    const source = makeTicketSource([
      { ticket: 'A', expiresAt: T0 + 1000 },
      { ticket: 'B', expiresAt: T0 + 1000 },
    ])
    const f = makeFetcher([{ status: 403 }, { status: 403 }])
    const { deps } = makeDeps({ ticketSource: { ticket: source.ticket }, fetcher: f.fetcher })
    const p = createArtifactPreview(deps)
    await expect(p.readArtifact(SID, ARTIFACT_ABS)).rejects.toMatchObject({ reason: 'forbidden' })
  })

  it('状态码映射：404 → not_found；413 → too_large；500 → network', async () => {
    for (const [status, reason] of [
      [404, 'not_found'],
      [413, 'too_large'],
      [500, 'network'],
    ] as const) {
      const { deps } = makeDeps({ fetcher: makeFetcher([{ status }]).fetcher })
      const p = createArtifactPreview(deps)
      await expect(p.readArtifact(SID, ARTIFACT_ABS)).rejects.toMatchObject({ reason })
    }
  })

  it('fetch 抛错（断连/DNS）→ reject reason=network', async () => {
    const fetcher: ArtifactFetcher = vi.fn(async () => {
      throw new TypeError('fetch failed')
    })
    const { deps } = makeDeps({ fetcher })
    const p = createArtifactPreview(deps)
    await expect(p.readArtifact(SID, ARTIFACT_ABS)).rejects.toMatchObject({ reason: 'network' })
  })
})

describe('chatArtifactDeps（ChatViewDeps 装配形态）', () => {
  it('双形态：2 参显式 sid 优先；1 参走 fallbackSessionId 闭包', async () => {
    const seen: string[] = []
    const preview: import('../artifact-preview').ArtifactPreview = {
      artifactUrlOf: async (sessionId) => {
        seen.push(`url:${sessionId}`)
        return 'u'
      },
      readArtifact: async (sessionId) => {
        seen.push(`read:${sessionId}`)
        return { content: '' }
      },
      invalidateTickets: () => {},
    }
    const deps = chatArtifactDeps(preview, () => 'closed-sid')
    await deps.readArtifact(SID, ARTIFACT_ABS)
    await deps.readArtifact(ARTIFACT_ABS)
    await deps.artifactUrlOf(SID, ARTIFACT_ABS, 2)
    expect(seen).toEqual([`read:${SID}`, 'read:closed-sid', `url:${SID}`])
    expect(deps.artifactUrlOf).toBeTypeOf('function')
    expect(deps.readArtifact).toBeTypeOf('function')
  })

  it('锚外路径 artifactUrlOf reject reason=not_found（不猜前缀）', async () => {
    const { deps } = makeDeps()
    const p = createArtifactPreview(deps)
    await expect(p.artifactUrlOf(SID, '/outside/preview.html', 0)).rejects.toMatchObject({
      reason: 'not_found',
    })
  })
})
