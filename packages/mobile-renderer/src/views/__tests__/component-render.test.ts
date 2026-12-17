import { i18n } from '../../i18n';
import { chatStore } from '../../shell/app-runtime';
import { __testing, errorBarEffects, mobileUiResponseTransport } from '../../shell/companion-bridge';
import ErrorBar from '../ErrorBar.vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import {
  artifactRelOf,
  artifactUrl,
  chatArtifactDeps,
  createArtifactPreview,
  type ArtifactFetcher,
  type ArtifactPreviewDeps,
} from '../../features/artifact-preview';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← error-bar.test.ts
// ======================================================================

const t = i18n.global.t as (key: string, params?: Record<string, unknown>) => string

function mountErrorBar(): VueWrapper {
  return mount(ErrorBar, { global: { plugins: [i18n] } })
}

/** 发一条 bridge 归一后的 dialog 类 ui-request（confirm 形态；mobile-companion-band.spec 同款先例） */
function emitDialogRequest(sessionId: string, requestId: string): void {
  __testing.mobileExtensionBus.emit({
    kind: 'ui-request',
    sessionId,
    request: {
      requestId,
      pluginId: 'tasks',
      kind: 'confirm',
      method: 'confirm',
      title: '确认执行？',
      message: '该操作将应用变更',
    },
  })
}

describe('移动壳轻量错误条（A7/A11）', () => {
  let wrapper: VueWrapper | null = null

  beforeEach(() => {
    __testing.resetErrorBarForTest()
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    __testing.resetErrorBarForTest()
  })

  it('onSessionError：错误条置顶显示请求失败文案 + 流内追加 error 消息（markSessionError 复用）', () => {
    errorBarEffects.onSessionError('sid-a7-session', { message: 'pi client gone' })
    wrapper = mountErrorBar()

    // 用户可见断言：错误条错误行在场，文案 = 桌面同名 key 形态（会话请求失败：{message}）
    const bar = wrapper.find('[data-testid="mobile-error-bar"]')
    expect(bar.exists()).toBe(true)
    expect(bar.attributes('role')).toBe('alert')
    expect(wrapper.find('[data-testid="mobile-error-bar-text"]').text()).toBe(
      t('connection.sessionRequestFailed', { message: 'pi client gone' }),
    )

    // 持久反馈断言：markSessionError 经 chatStore 追加流内 error 消息（切走/关闭错误条后仍可见）
    const messages = chatStore.getMessages('sid-a7-session')
    expect(messages.length).toBe(1)
    expect(messages[0]?.status).toBe('error')
    expect(messages[0]?.error).toContain('pi client gone')
  })

  it('onSessionError：payload 无 message 时文案兜底 Unknown error（对齐桌面形态）', () => {
    errorBarEffects.onSessionError('sid-a7-nomsg', {})
    wrapper = mountErrorBar()

    expect(wrapper.find('[data-testid="mobile-error-bar-text"]').text()).toBe(
      t('connection.sessionRequestFailed', { message: 'Unknown error' }),
    )
  })

  it('onGlobalError：无归属 server error 直显错误条', () => {
    errorBarEffects.onGlobalError('runtime exploded')
    wrapper = mountErrorBar()

    const bar = wrapper.find('[data-testid="mobile-error-bar"]')
    expect(bar.exists()).toBe(true)
    expect(bar.attributes('role')).toBe('alert')
    expect(wrapper.find('[data-testid="mobile-error-bar-text"]').text()).toBe('runtime exploded')
  })

  it('notifyNotDelivered 注入后未送达请求有内联错误行（A11：WS 未送达 → 注入回调 → 错误条）', async () => {
    // 请求先在场（emit 走真实 bus 订阅链，与生产同路）
    emitDialogRequest('sid-a11', 'req-a11-undelivered')
    wrapper = mountErrorBar()
    expect(wrapper.find('[data-testid="mobile-error-bar"]').exists()).toBe(false)

    // 作答未送达（测试环境 WS 未连接 → send 返回 false，真实未送达分支）
    const delivered = mobileUiResponseTransport.sendPiResponse('sid-a11', 'req-a11-undelivered', 'confirm', true)
    expect(delivered).toBe(false)
    await nextTick()

    // 注入回调生效：错误条显示「回复未送达」内联错误行（A11 验收判据）
    const bar = wrapper.find('[data-testid="mobile-error-bar"]')
    expect(bar.exists()).toBe(true)
    expect(bar.attributes('role')).toBe('alert')
    expect(wrapper.find('[data-testid="mobile-error-bar-text"]').text()).toBe(t('mobile.errorBar.responseNotDelivered'))
  })

  it('后到错误覆盖前一条（单槽覆盖式，轻量 v1 形态锚定）', () => {
    errorBarEffects.onGlobalError('first failure')
    errorBarEffects.onGlobalError('second failure')
    wrapper = mountErrorBar()

    const text = wrapper.find('[data-testid="mobile-error-bar-text"]').text()
    expect(text).toBe('second failure')
    // 单槽：整条错误条只有一行错误文本（非累积列表）
    expect(wrapper.findAll('[data-testid="mobile-error-bar-text"]').length).toBe(1)
  })

  it('关闭钮点击后错误条消失（手动 dismiss，无自动消失 timer）', async () => {
    errorBarEffects.onGlobalError('dismissible failure')
    wrapper = mountErrorBar()
    expect(wrapper.find('[data-testid="mobile-error-bar"]').exists()).toBe(true)

    await wrapper.find('[data-testid="mobile-error-bar-dismiss"]').trigger('click')
    expect(wrapper.find('[data-testid="mobile-error-bar"]').exists()).toBe(false)
  })
})

// ======================================================================
// ← artifact-preview.test.ts（features → views 归并：artifact-preview.ts 消费方
//   = MobileMessageStream.vue，纯逻辑 + deps 装配断言随 views 渲染面合并产物收编）
// ======================================================================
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
    const preview: import('../../features/artifact-preview').ArtifactPreview = {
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
