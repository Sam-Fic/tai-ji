// @vitest-environment happy-dom
/**
 * ArtifactPane 点击定位挂载测试（U-02 / T-02 消费侧回归）。
 *
 * - F49 点击定位：线程卡点击 → 渲染器 expose 的 highlight(selector) 被调
 *   （Media / Markdown 渲染器无桥不 expose → `?.` 结构性 no-op，不另设用例）
 * - T-02：孤儿差集由 Pane 消费侧派生（deriveOrphanFlaggedThreads）——runtime 返回的
 *   线程不带 orphan；孤儿线程必然伴随产物缺失（tombstone 形态），评论面板槽保留且
 *   孤儿线程不进 canLocateIds（光标默认、点击零 highlight）
 *
 * mock 策略：registry 注册 fake 渲染器（expose highlight spy）；分区经 core
 * writableArtifactPartition 直接置数（零真 RPC——transport send 未接线，refresh 失败
 * 被刷新函数自捕获为 listError，不影响断言面）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { defineComponent, h, nextTick, reactive } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import type { AnchorResolveItem, ArtifactKey, ArtifactRef, CommentThread } from '@zhushanwen/extension-protocol'
import { registerArtifactRenderer } from '../registry'
import { writableArtifactPartition } from '@taiji/core/domain/artifact'
import ArtifactPane from '../ArtifactPane.vue'
import MediaArtifactRenderer from '../MediaArtifactRenderer.vue'
import HtmlArtifactRenderer from '../HtmlArtifactRenderer.vue'
import MarkdownArtifactRenderer from '../MarkdownArtifactRenderer.vue'
import { useArtifactBridge } from '../useArtifactBridge'
import {
  setArtifactRendererContentPort,
  setArtifactRendererMediaUrlPort,
  setArtifactRendererUrlPort,
} from '../ports'
import {
  clearMarkdownRenderCacheForSession,
  getCachedMarkdownHtml,
  putCachedMarkdownHtml,
  _resetMarkdownRenderCacheForTest,
} from '../markdown-render-cache'

vi.mock('../../chat/markdown', () => ({
  renderMarkdown: vi.fn(async (content: string) => `<p>${content.trim()}</p>`),
}))

const SID = 'sid-pane-locate-test'
const KEY: ArtifactKey = { sessionId: SID, providerId: 'file', artifactId: `${SID}/index.html` }

const highlightSpy = vi.fn()
const reloadSpy = vi.fn()
const FakeRenderer = defineComponent({
  name: 'FakeRenderer',
  setup(_, { expose }) {
    expose({
      highlight: (...args: unknown[]) => highlightSpy(...args),
      reload: () => reloadSpy(),
    })
    return () => h('div', { 'data-testid': 'fake-renderer' })
  },
})

registerArtifactRenderer({ kind: 'html-locate-fixture', anchorKinds: ['element'], component: FakeRenderer })

function makeThread(threadId: string, overrides: Partial<CommentThread> = {}): CommentThread {
  return {
    ...KEY,
    threadId,
    anchor: { kind: 'element', selector: '#sel' },
    baseRevision: 'r1',
    body: '正文',
    author: 'user',
    state: 'open',
    replies: [],
    deliveries: [],
    activeDeliveryId: null,
    createdAt: 1,
    ...overrides,
  }
}

function seedPartition(opts: { withArtifact: boolean }): void {
  const p = writableArtifactPartition(SID)!
  // fixture kind 注册在 registry 的独立键上（不在 ARTIFACT_KINDS 封闭词表内，测试专属）
  p.artifacts = opts.withArtifact
    ? ([{ ...KEY, kind: 'html-locate-fixture', revision: 'r1' }] as unknown as ArtifactRef[])
    : []
  p.listLoaded = true
  p.threads = [makeThread('th-hit')]
  p.views = { 'th-hit': { badgeKey: 'pending_send', pendingResponse: false, turnEndedAfterDelivery: false, actions: [] } }
}

describe('ArtifactPane 点击定位（F49）', () => {
  it('存在锚点的线程卡点击 → highlight(selector) 被调', async () => {
    highlightSpy.mockClear()
    seedPartition({ withArtifact: true })
    const wrapper = mount(ArtifactPane, { props: { artifactKey: KEY, sessionId: SID } })
    // fake 渲染器已按 kind 命中挂载
    expect(wrapper.find('[data-testid="fake-renderer"]').exists()).toBe(true)

    await wrapper.find('[data-testid="artifact-thread-locate-th-hit"]').trigger('click')
    expect(highlightSpy).toHaveBeenCalledTimes(1)
    expect(highlightSpy).toHaveBeenCalledWith('#sel')
  })

  it('产物缺失（tombstone）：消费侧差派生把线程判孤儿——评论面板槽保留 + 孤儿分组可见 + 点击零 highlight', async () => {
    highlightSpy.mockClear()
    seedPartition({ withArtifact: false })
    const wrapper = mount(ArtifactPane, { props: { artifactKey: KEY, sessionId: SID } })
    // tombstone 形态：渲染器槽不可用，评论面板槽保留（CM9 断言面）
    expect(wrapper.find('[data-testid="artifact-unavailable"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="artifact-comment-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="artifact-thread-group-orphan"]').exists()).toBe(true)
    // 孤儿线程光标默认；点击零 highlight（渲染器未挂载 + 不可定位双保险）
    const card = wrapper.find('[data-testid="artifact-thread-th-hit"]')
    expect(card.classes()).not.toContain('cursor-pointer')
    await card.trigger('click')
    expect(highlightSpy).not.toHaveBeenCalled()
  })
})

describe('ArtifactPane 刷新（BR3 只导航一次）', () => {
  it('refresh 后 revision 未变 → 触发渲染器 reload（清单 / 评论拉取同样发起）', async () => {
    reloadSpy.mockClear()
    seedPartition({ withArtifact: true })
    const wrapper = mount(ArtifactPane, { props: { artifactKey: KEY, sessionId: SID } })
    await flushPromises()
    await wrapper.find('[data-testid="artifact-refresh-button"]').trigger('click')
    await flushPromises()
    expect(reloadSpy).toHaveBeenCalledTimes(1)
    expect(writableArtifactPartition(SID)!.listLoading).toBe(false)
  })
})

// ======================================================================
// ← markdown-render-cache.test.ts（机械合并）
// ======================================================================
const CACHE_SID = 'sid-md-cache'
const CACHE_PROVIDER = 'file'
const CACHE_AID = `${CACHE_SID}/notes.md`
const CACHE_REV = 'd1-abc'

function putCache(html: string, revision = CACHE_REV, artifactId = CACHE_AID, sessionId = CACHE_SID): void {
  putCachedMarkdownHtml(sessionId, CACHE_PROVIDER, artifactId, revision, html)
}
function getCache(revision = CACHE_REV, artifactId = CACHE_AID, sessionId = CACHE_SID): string | undefined {
  return getCachedMarkdownHtml(sessionId, CACHE_PROVIDER, artifactId, revision)
}

describe('markdown 渲染缓存（A11/B5）', () => {
  beforeEach(() => {
    _resetMarkdownRenderCacheForTest()
  })

  it('同键命中复用；revision / artifactId / sessionId 任一变化即 miss', () => {
    putCache('<p>v1</p>')
    expect(getCache()).toBe('<p>v1</p>')
    expect(getCache('d1-other')).toBeUndefined()
    expect(getCache(CACHE_REV, `${CACHE_SID}/other.md`)).toBeUndefined()
    expect(getCache(CACHE_REV, CACHE_AID, 'sid-other')).toBeUndefined()
  })

  it('命中刷新 recency；超预算淘汰最旧未触碰条目', () => {
    const unit = 10 * 1024 * 1024
    const pad = (n: number) => 'x'.repeat(n)
    putCache(pad(unit), 'r1', `${CACHE_SID}/a.md`)
    putCache(pad(unit), 'r2', `${CACHE_SID}/b.md`)
    expect(getCache('r1', `${CACHE_SID}/a.md`)).toBe(pad(unit))
    putCache(pad(unit), 'r3', `${CACHE_SID}/c.md`)
    expect(getCache('r2', `${CACHE_SID}/b.md`)).toBeUndefined()
    expect(getCache('r1', `${CACHE_SID}/a.md`)).toBe(pad(unit))
    expect(getCache('r3', `${CACHE_SID}/c.md`)).toBe(pad(unit))
  })

  it('超预算逐条淘汰直到回到预算内', () => {
    const half = 11 * 1024 * 1024
    putCache('a'.repeat(half), 'r1', `${CACHE_SID}/a.md`)
    putCache('b'.repeat(half), 'r2', `${CACHE_SID}/b.md`)
    expect(getCache('r1', `${CACHE_SID}/a.md`)).toBeUndefined()
    expect(getCache('r2', `${CACHE_SID}/b.md`)).toBe('b'.repeat(half))
    putCache('c'.repeat(half), 'r3', `${CACHE_SID}/c.md`)
    expect(getCache('r2', `${CACHE_SID}/b.md`)).toBeUndefined()
    expect(getCache('r3', `${CACHE_SID}/c.md`)).toBe('c'.repeat(half))
  })

  it('会话清理只清该会话前缀，其它会话条目保留', () => {
    putCache('<p>a</p>', CACHE_REV, CACHE_AID, 'sid-clean')
    putCache('<p>b</p>', CACHE_REV, CACHE_AID, 'sid-keep')
    clearMarkdownRenderCacheForSession('sid-clean')
    expect(getCache(CACHE_REV, CACHE_AID, 'sid-clean')).toBeUndefined()
    expect(getCache(CACHE_REV, CACHE_AID, 'sid-keep')).toBe('<p>b</p>')
  })
})

// ======================================================================
// ← MediaArtifactRenderer.test.ts（机械合并）
// ======================================================================
const MEDIA_SID = 'sid-media-test'

function makeMediaArtifact(overrides: Partial<ArtifactRef> = {}): ArtifactRef {
  return {
    sessionId: MEDIA_SID,
    providerId: 'file',
    artifactId: `${MEDIA_SID}/chart.png`,
    kind: 'image',
    revision: 'd1-r1',
    ...overrides,
  }
}

describe('MediaArtifactRenderer C5 渲染约束', () => {
  afterEach(() => {
    setArtifactRendererMediaUrlPort(null)
  })

  it('img 带 max-h-screen + object-contain + decoding=async；URL 含 revision cache-buster', async () => {
    setArtifactRendererMediaUrlPort(async () => ({ ok: true, url: 'local-file:///cache/chart.png' }))
    const wrapper = mount(MediaArtifactRenderer, { props: { artifact: makeMediaArtifact() } })
    await flushPromises()
    await nextTick()
    const img = wrapper.find('[data-testid="artifact-media-img"]')
    expect(img.exists()).toBe(true)
    expect(img.classes()).toContain('max-h-screen')
    expect(img.classes()).toContain('object-contain')
    expect(img.classes()).toContain('max-w-full')
    expect(img.attributes('decoding')).toBe('async')
    expect(img.attributes('src')).toBe('local-file:///cache/chart.png?r=d1-r1')
  })

  it('desktop target（width=null）宽度逻辑不变：容器 100% 宽，img 仍受高度约束', async () => {
    setArtifactRendererMediaUrlPort(async () => ({ ok: true, url: 'local-file:///cache/chart.png' }))
    const wrapper = mount(MediaArtifactRenderer, { props: { artifact: makeMediaArtifact({ target: 'desktop' }) } })
    await flushPromises()
    await nextTick()
    const container = wrapper.find('[data-testid="artifact-media-scroll"] > div')
    expect(container.attributes('style')).toContain('width: 100%')
    expect(wrapper.find('[data-testid="artifact-media-img"]').classes()).toContain('max-h-screen')
  })
})

// ======================================================================
// ← HtmlArtifactRenderer / MarkdownArtifactRenderer / useArtifactBridge
//    （A8/HS4 多源 getter 去重 + A11 缓存命中 + A9 reactive 载荷纯化）
// ======================================================================
describe('HtmlArtifactRenderer 导航去重（HS4）', () => {
  afterEach(() => {
    setArtifactRendererUrlPort(null)
  })

  it('同 revision 换新 artifact 对象不重导航；revision 变才重新 resolve URL', async () => {
    const urlPort = vi.fn(async () => ({ ok: true as const, url: 'http://127.0.0.1:1/artifact/x?bridge=1' }))
    setArtifactRendererUrlPort(urlPort)
    const base: ArtifactRef = { sessionId: SID, providerId: 'file', artifactId: `${SID}/index.html`, kind: 'html', revision: 'r1' }
    const wrapper = mount(HtmlArtifactRenderer, { props: { artifact: base } })
    await flushPromises()
    await nextTick()
    expect(urlPort).toHaveBeenCalledTimes(1)
    expect(wrapper.find('[data-testid="artifact-renderer-iframe"]').attributes('src')).toBe('http://127.0.0.1:1/artifact/x?bridge=1')

    // 清单刷新换新对象但值未变 → 不多导航（滚动容器不被重置）
    await wrapper.setProps({ artifact: { ...base } })
    await flushPromises()
    expect(urlPort).toHaveBeenCalledTimes(1)

    // revision 真变 → 重新导航
    await wrapper.setProps({ artifact: { ...base, revision: 'r2' } })
    await flushPromises()
    expect(urlPort).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })
})

describe('MarkdownArtifactRenderer 渲染缓存（A11/B5）', () => {
  beforeEach(() => {
    _resetMarkdownRenderCacheForTest()
  })
  afterEach(() => {
    setArtifactRendererContentPort(null)
  })

  it('首挂载 miss → 读内容并渲染入缓存；同 revision 再挂载命中缓存（不重读不重渲染）', async () => {
    const contentPort = vi.fn(async () => ({ ok: true as const, content: 'hello markdown' }))
    setArtifactRendererContentPort(contentPort)
    const artifact: ArtifactRef = { sessionId: SID, providerId: 'file', artifactId: `${SID}/notes.md`, kind: 'markdown', revision: 'r1' }
    const first = mount(MarkdownArtifactRenderer, { props: { artifact } })
    await flushPromises()
    await nextTick()
    expect(first.find('[data-testid="artifact-markdown-body"]').text()).toContain('hello markdown')
    expect(contentPort).toHaveBeenCalledTimes(1)
    first.unmount()

    const second = mount(MarkdownArtifactRenderer, { props: { artifact: { ...artifact } } })
    await flushPromises()
    await nextTick()
    expect(second.find('[data-testid="artifact-markdown-body"]').text()).toContain('hello markdown')
    expect(contentPort).toHaveBeenCalledTimes(1)
    second.unmount()
  })

  it('revision 变 → 缓存 miss 重新读取并重渲染', async () => {
    const contentPort = vi
      .fn()
      .mockResolvedValueOnce({ ok: true as const, content: 'v1' })
      .mockResolvedValueOnce({ ok: true as const, content: 'v2' })
    setArtifactRendererContentPort(contentPort)
    const artifact: ArtifactRef = { sessionId: SID, providerId: 'file', artifactId: `${SID}/notes.md`, kind: 'markdown', revision: 'r1' }
    const wrapper = mount(MarkdownArtifactRenderer, { props: { artifact } })
    await flushPromises()
    await nextTick()
    expect(wrapper.find('[data-testid="artifact-markdown-body"]').text()).toContain('v1')

    await wrapper.setProps({ artifact: { ...artifact, revision: 'r2' } })
    await flushPromises()
    await nextTick()
    expect(contentPort).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-testid="artifact-markdown-body"]').text()).toContain('v2')
    wrapper.unmount()
  })
})

describe('useArtifactBridge 下行载荷纯化（A9）', () => {
  it('hello-ack / render-anchors 经结构化纯化后 postMessage（reactive 代理不泄漏）', () => {
    const posted: unknown[] = []
    const fakeWindow = { postMessage: (msg: unknown) => { posted.push(msg) } }
    const iframe = { contentWindow: fakeWindow } as unknown as HTMLIFrameElement
    const bridge = useArtifactBridge({
      iframe: () => iframe,
      artifactId: () => `${SID}/index.html`,
      revision: () => 'r1',
      loadId: () => 'l1',
    })
    bridge.handleMessage({
      source: fakeWindow,
      data: {
        protocol: 1,
        artifactId: `${SID}/index.html`,
        revision: 'r1',
        loadId: 'l1',
        type: 'hello',
        payload: { capabilities: ['content-size', 'selection', 'anchors'] },
      },
    } as unknown as MessageEvent)
    expect(bridge.status.value).toBe('ready')
    expect(posted[0]).toMatchObject({ type: 'hello-ack', payload: { capabilities: ['content-size', 'selection', 'anchors'] } })

    // reactive items（数组 + 嵌套对象 + 原始值）：toPostable 逐层剥离代理
    const items = reactive<AnchorResolveItem[]>([
      { anchorId: 'th-1', anchor: { kind: 'element', selector: '#a', text: 'hi' }, baseRevision: 'r1' },
    ])
    void bridge.resolveAnchors(items, { currentRevision: 'r1' })
    const last = posted[posted.length - 1] as {
      type: string
      payload: { items: Array<{ anchorId: string; anchor: { kind: string } }> }
    }
    expect(last.type).toBe('render-anchors')
    expect(last.payload.items[0].anchorId).toBe('th-1')
    expect(last.payload.items[0].anchor.kind).toBe('element')
  })
})
