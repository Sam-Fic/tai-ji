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
 * 被并入节：ArtifactCommentPanel 挂载测试（U-01 / C-02 / U-09 / U-02 修复回归，
 * 徽标与动作 i18n 化 / deliveryReason 渲染 / execute 错误条 / 点击定位 / 孤儿分组）。
 *
 * mock 策略：registry 注册 fake 渲染器（expose highlight spy）；分区经 core
 * writableArtifactPartition 直接置数（零真 RPC——transport send 未接线，refresh 失败
 * 被刷新函数自捕获为 listError，不影响断言面）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { defineComponent, h, nextTick, onMounted, reactive } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import type { AnchorResolveItem, AnchorSelection, ArtifactKey, ArtifactRef, CommentThread, ThreadView } from '@zhushanwen/extension-protocol'
import { registerArtifactRenderer } from '../registry'
import { writableArtifactPartition } from '@taiji/core/domain/artifact'
import ArtifactPane from '../ArtifactPane.vue'
import ArtifactCommentPanel from '../ArtifactCommentPanel.vue'
import MediaArtifactRenderer from '../MediaArtifactRenderer.vue'
import HtmlArtifactRenderer from '../HtmlArtifactRenderer.vue'
import MarkdownArtifactRenderer from '../MarkdownArtifactRenderer.vue'
import { useArtifactBridge } from '../useArtifactBridge'
import {
  setArtifactRendererContentPort,
  setArtifactRendererMediaUrlPort,
  setArtifactRendererUrlPort,
  setArtifactOverlayOpener,
  openArtifactOverlayViaPort,
  setArtifactBenchPathOpener,
  openArtifactBenchFromPath,
} from '../ports'
import { ensureBuiltinArtifactRenderers, resolveArtifactRenderer } from '../index'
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
// 评论模式持续拾取（armPick 循环）+ 激活态视觉 + 失败显式出声
// ======================================================================
const pickSpy = vi.fn()
const cancelPickSpy = vi.fn()
let pickResolvers: Array<(selection: AnchorSelection) => void> = []
let pickRejects: Array<(e: Error) => void> = []
let pickErrorCodes: string[] = []
let pickSeq = 0

const FakePickRenderer = defineComponent({
  name: 'FakePickRenderer',
  emits: ['bridge-ready'],
  setup(_, { emit, expose }) {
    expose({
      pick: (): Promise<AnchorSelection> => {
        pickSpy()
        return new Promise((resolve, reject) => {
          pickResolvers.push(resolve)
          pickRejects.push(reject)
        })
      },
      cancelPick: (): void => cancelPickSpy(),
      highlight: (): void => {},
      reload: (): void => {},
    })
    onMounted(() => emit('bridge-ready', true))
    return () => h('div', { 'data-testid': 'fake-pick-renderer' }, [
      h('button', { 'data-testid': 'fake-bridge-up', onClick: () => emit('bridge-ready', true) }),
      h('button', { 'data-testid': 'fake-bridge-down', onClick: () => emit('bridge-ready', false) }),
      h('button', {
        'data-testid': 'fake-pick-resolve',
        onClick: () => {
          const seq = ++pickSeq
          pickResolvers.shift()?.({ anchorId: `a-${seq}`, anchor: { kind: 'element', selector: `#sel-${seq}` } })
        },
      }),
      h('button', {
        'data-testid': 'fake-pick-reject',
        onClick: () => {
          pickRejects.shift()?.(new Error(pickErrorCodes.shift() ?? 'boom'))
        },
      }),
    ])
  },
})

registerArtifactRenderer({ kind: 'html-pick-fixture', anchorKinds: ['element'], component: FakePickRenderer })

function seedPickPartition(): void {
  const p = writableArtifactPartition(SID)!
  p.artifacts = [{ ...KEY, kind: 'html-pick-fixture', revision: 'r1' }] as unknown as ArtifactRef[]
  p.listLoaded = true
  p.threads = []
  p.viewStates.clear() // 防跨用例草稿恢复（unmount 存槽 → 下次 mount 恢复开态）
}

describe('ArtifactPane 评论模式持续拾取（armPick 循环）', () => {
  beforeEach(() => {
    pickSpy.mockClear()
    cancelPickSpy.mockClear()
    pickResolvers = []
    pickRejects = []
    pickErrorCodes = []
    pickSeq = 0
    seedPickPartition()
  })

  async function mountPickPane() {
    const wrapper = mount(ArtifactPane, { props: { artifactKey: KEY, sessionId: SID } })
    await flushPromises()
    return wrapper
  }

  it('拾取成功后自动重新武装：第二次 resolve 直接替换草稿，无需再点按钮', async () => {
    const wrapper = await mountPickPane()
    const btn = () => wrapper.find('[data-testid="artifact-comment-mode"]')
    await btn().trigger('click')
    expect(pickSpy).toHaveBeenCalledTimes(1)
    // 激活态 = accent 实底（与 ghost 的 hover 态视觉可辨，替代旧 bg-surface-hover 同色混淆）
    expect(btn().classes()).toContain('bg-accent')
    // 第一次拾取成功 → 草稿出现 + 立即重新武装（循环继续，模式不变）
    await wrapper.find('[data-testid="fake-pick-resolve"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="artifact-comment-draft"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="artifact-comment-draft-anchor"]').text()).toContain('#sel-1')
    expect(pickSpy).toHaveBeenCalledTimes(2)
    // 第二次拾取（点组件 #2）→ 草稿替换为新锚点 + 再次重新武装
    await wrapper.find('[data-testid="fake-pick-resolve"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="artifact-comment-draft-anchor"]').text()).toContain('#sel-2')
    expect(pickSpy).toHaveBeenCalledTimes(3)
    // 切 OFF：取消拾取、不再武装、激活态回落
    await btn().trigger('click')
    expect(cancelPickSpy).toHaveBeenCalledTimes(1)
    expect(btn().classes()).not.toContain('bg-accent')
    wrapper.unmount()
  })

  it('取消草稿关断桥端拾取态：cancelPick 被调、草稿消失、激活态回落（must-fix 回归锁定）', async () => {
    const wrapper = await mountPickPane()
    await wrapper.find('[data-testid="artifact-comment-mode"]').trigger('click')
    await wrapper.find('[data-testid="fake-pick-resolve"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="artifact-comment-draft"]').exists()).toBe(true)
    expect(pickSpy).toHaveBeenCalledTimes(2) // 持续拾取已在途（重武装）
    await wrapper.find('[data-testid="artifact-comment-draft-cancel"]').trigger('click')
    await flushPromises()
    // 取消草稿与 submitDraft 对称关断：不调 cancelPick 则桥端 crosshair/吞点击残留
    expect(cancelPickSpy).toHaveBeenCalledTimes(1)
    expect(wrapper.find('[data-testid="artifact-comment-draft"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="artifact-comment-mode"]').classes()).not.toContain('bg-accent')
    wrapper.unmount()
  })

  it('未知拾取失败显式出声：错误条渲染原因码 + 模式退出（失败显式上报原则）', async () => {
    const wrapper = await mountPickPane()
    await wrapper.find('[data-testid="artifact-comment-mode"]').trigger('click')
    pickErrorCodes.push('boom')
    await wrapper.find('[data-testid="fake-pick-reject"]').trigger('click')
    await flushPromises()
    const strip = wrapper.find('[data-testid="artifact-pick-error"]')
    expect(strip.exists()).toBe(true)
    expect(strip.text()).toContain('boom')
    expect(wrapper.find('[data-testid="artifact-comment-mode"]').classes()).not.toContain('bg-accent')
    wrapper.unmount()
  })

  it('控制流拒绝（bridge_reset）静默：模式保持，桥恢复后 watch 自动补武装', async () => {
    const wrapper = await mountPickPane()
    await wrapper.find('[data-testid="artifact-comment-mode"]').trigger('click')
    expect(pickSpy).toHaveBeenCalledTimes(1)
    pickErrorCodes.push('bridge_reset')
    await wrapper.find('[data-testid="fake-pick-reject"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="artifact-pick-error"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="artifact-comment-mode"]').classes()).toContain('bg-accent')
    // 桥下行（reset 边沿）→ 恢复（hello 再协商）：bridgeReady watch 补武装
    await wrapper.find('[data-testid="fake-bridge-down"]').trigger('click')
    await wrapper.find('[data-testid="fake-bridge-up"]').trigger('click')
    await flushPromises()
    expect(pickSpy).toHaveBeenCalledTimes(2)
    wrapper.unmount()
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

// ── ArtifactCommentPanel 面板形态（自同目录 ArtifactCommentPanel.test.ts 并簇：面板不 import chat/markdown，本文件 markdown stub 不触达；重名顶层标识符加 _m1）──
const SID_m1 = 'sid-panel-test'


describe('useArtifactBridge 控制器状态机与校验矩阵', () => {
  const AID = `${SID}/index.html`

  function makeBridge(opts: { failPost?: boolean } = {}) {
    const posted: Array<Record<string, unknown>> = []
    const fakeWindow = {
      postMessage: (msg: Record<string, unknown>) => {
        if (opts.failPost) throw new Error('post failed')
        posted.push(msg)
      },
    }
    const iframe = { contentWindow: fakeWindow } as unknown as HTMLIFrameElement
    const onHello = vi.fn()
    const bridge = useArtifactBridge({
      iframe: () => iframe,
      artifactId: () => AID,
      revision: () => 'r1',
      loadId: () => 'l1',
      onHello,
    })
    const send = (data: Record<string, unknown>, source: unknown = fakeWindow) =>
      bridge.handleMessage({ source, data } as unknown as MessageEvent)
    const base = { protocol: 1, artifactId: AID, revision: 'r1', loadId: 'l1' }
    return { bridge, posted, fakeWindow, iframe, onHello, send, base }
  }

  it('消息校验：source/protocol/artifactId/revision/loadId 不匹配均丢弃并 warn', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { bridge, send, base } = makeBridge()
    send({ ...base, type: 'hello', payload: {} }, { other: true })
    bridge.handleMessage({ source: null, data: {} } as unknown as MessageEvent)
    send(null as unknown as Record<string, unknown>)
    send({ ...base, type: 'hello', payload: {}, protocol: 2 })
    expect(bridge.status.value).toBe('unnegotiated')
    send({ ...base, artifactId: 'other', type: 'hello', payload: {} })
    send({ ...base, revision: 'r2', type: 'hello', payload: {} })
    send({ ...base, loadId: 'l2', type: 'hello', payload: {} })
    expect(bridge.status.value).toBe('unnegotiated')
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('未握手：content-size / element-picked 丢弃；pick / resolveAnchors / highlight 行为', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { bridge, send, posted, base } = makeBridge()
    send({ ...base, type: 'content-size', payload: { height: 200 } })
    send({ ...base, type: 'element-picked', payload: { selection: { anchorId: 'a1', anchor: { kind: 'element', selector: '#x' } } } })
    expect(bridge.height.value).toBe(480)
    await expect(bridge.pick()).rejects.toThrow('bridge_unnegotiated')
    expect(await bridge.resolveAnchors([{ anchorId: 'a1', anchor: { kind: 'element', selector: '#x' }, baseRevision: 'r1' }], { currentRevision: 'r1' })).toEqual([
      { anchorId: 'a1', match: 'lost' },
    ])
    bridge.highlight('#x')
    expect(posted).toHaveLength(0)
    warn.mockRestore()
  })

  it('握手后：hello-ack / content-size 高度 / 无 pending 的 pick 与 anchors-resolved 丢弃 / bridge-error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { bridge, send, posted, onHello, base } = makeBridge()
    send({ ...base, type: 'hello', payload: { capabilities: ['content-size', 'selection'] } })
    expect(bridge.negotiated.value).toBe(true)
    expect(bridge.capabilities.value).toEqual(['content-size', 'selection'])
    expect(onHello).toHaveBeenCalledTimes(1)
    expect(posted[0]).toMatchObject({ type: 'hello-ack' })
    send({ ...base, type: 'content-size', payload: { height: 321 } })
    expect(bridge.height.value).toBe(321)
    send({ ...base, type: 'element-picked', payload: { selection: { anchorId: 'a1', anchor: { kind: 'element', selector: '#x' } } } })
    send({ ...base, type: 'anchors-resolved', payload: { results: [] } })
    send({ ...base, type: 'bridge-error', payload: { code: 'E1', message: 'boom' } })
    warn.mockRestore()

    // pick 成功路径 + 重复 pick 拒绝 + cancelPick
    const p = bridge.pick()
    expect(posted.some((m) => m.type === 'pick-mode' && (m.payload as { enabled: boolean }).enabled)).toBe(true)
    await expect(bridge.pick()).rejects.toThrow('pick_already_pending')
    send({ ...base, type: 'element-picked', payload: { selection: { anchorId: 'a1', anchor: { kind: 'element', selector: '#x' } } } })
    await expect(p).resolves.toMatchObject({ anchorId: 'a1' })
    const p2 = bridge.pick()
    bridge.cancelPick()
    await expect(p2).rejects.toThrow('pick_cancelled')

    // resolveAnchors 往返 + 异常 match 归一 lost
    const pending = bridge.resolveAnchors(
      [{ anchorId: 'a1', anchor: { kind: 'element', selector: '#x' }, baseRevision: 'r1' }],
      { currentRevision: 'r1' },
    )
    const req = posted.find((m) => m.type === 'render-anchors') as { id: string }
    send({
      ...base,
      type: 'anchors-resolved',
      inReplyTo: req.id,
      payload: { results: [{ anchorId: 'a1', match: 'anchored', matchedSelector: '#x', rect: { x: 1, y: 2, width: 3, height: 4 } }] },
    })
    expect(await pending).toEqual([{ anchorId: 'a1', match: 'anchored', matchedSelector: '#x', rect: { x: 1, y: 2, width: 3, height: 4 } }])
    bridge.highlight('#x')
    expect(posted.some((m) => m.type === 'highlight')).toBe(true)
  })

  it('reset 拒绝在途 pick；postMessage 抛错被 warn 吞掉', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { bridge, send, base } = makeBridge({ failPost: true })
    send({ ...base, type: 'hello', payload: {} })
    const pending = bridge.pick()
    bridge.reset()
    await expect(pending).rejects.toThrow('bridge_reset')
    expect(bridge.status.value).toBe('unnegotiated')
    bridge.highlight('#x')
    send({ ...base, type: 'hello', payload: {} })
    bridge.highlight('#x')
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('artifact ports 与 index 内置注册', () => {
  afterEach(() => {
    setArtifactOverlayOpener(null)
    setArtifactBenchPathOpener(null)
  })

  it('overlay / bench 端口注入后转发；清空后调用 no-op', () => {
    const overlay = vi.fn()
    setArtifactOverlayOpener(overlay)
    openArtifactOverlayViaPort(KEY, SID)
    expect(overlay).toHaveBeenCalledWith(KEY, SID)
    setArtifactOverlayOpener(undefined)
    expect(() => openArtifactOverlayViaPort(KEY, SID)).not.toThrow()
    const bench = vi.fn()
    setArtifactBenchPathOpener(bench)
    openArtifactBenchFromPath(SID, '/tmp/a.html')
    expect(bench).toHaveBeenCalledWith(SID, '/tmp/a.html')
    setArtifactBenchPathOpener(undefined)
    expect(() => openArtifactBenchFromPath(SID, '/tmp/a.html')).not.toThrow()
  })

  it('ensureBuiltinArtifactRenderers 幂等注册 html/deck/markdown/svg/image', () => {
    ensureBuiltinArtifactRenderers()
    ensureBuiltinArtifactRenderers()
    for (const kind of ['html', 'deck', 'markdown', 'svg', 'image']) {
      expect(resolveArtifactRenderer(kind), `kind=${kind}`).not.toBeNull()
    }
    expect(resolveArtifactRenderer('html')?.component).toBe(resolveArtifactRenderer('deck')?.component)
  })
})

describe('MediaArtifactRenderer 错误/滚动状态分支', () => {
  afterEach(() => {
    setArtifactRendererMediaUrlPort(null)
  })

  it('解析失败 → 错误态；img error → load_failed；reload / saveView / restoreScroll expose 可调', async () => {
    setArtifactRendererMediaUrlPort(async () => ({ ok: false, reason: 'missing' }))
    const wrapper = mount(MediaArtifactRenderer, { props: { artifact: makeMediaArtifact() } })
    await flushPromises()
    expect(wrapper.find('[data-testid="artifact-renderer-error"]').text()).toContain('missing')
    const vm = wrapper.vm as unknown as { reload: () => void; saveView: () => void; restoreScroll: () => void }
    vm.saveView()
    vm.restoreScroll()

    setArtifactRendererMediaUrlPort(async () => ({ ok: true, url: 'local-file:///cache/chart.png?x=1' }))
    vm.reload()
    await flushPromises()
    const img = wrapper.find('[data-testid="artifact-media-img"]')
    expect(img.attributes('src')).toBe('local-file:///cache/chart.png?x=1&r=d1-r1')
    await img.trigger('error')
    expect(wrapper.find('[data-testid="artifact-renderer-error"]').text()).toContain('load_failed')
    const scroll = wrapper.find('[data-testid="artifact-media-scroll"]')
    if (scroll.exists()) {
      ;(scroll.element as HTMLElement).scrollTop = 12
      await scroll.trigger('scroll')
    await img.trigger('load')
    }
    wrapper.unmount()
  })
})


/** 与组件 defineProps 对齐的显式 props 类型（组件未导出 props 类型，测试本地镜像） */
type PanelProps = {
  threads: Array<CommentThread & { orphan: boolean | 'unknown' }>
  views: Record<string, ThreadView>
  commentError: { code: string; recover: string } | null
  executeError: { code: string; recover: string; at: number; seq: number } | null
  pickError: string | null
  draftSelection: AnchorSelection | null
  draftBody: string
  anchorBadges: Record<string, string>
  canLocateIds: string[]
}

function makeThread_m1(threadId: string, overrides: Partial<CommentThread & { orphan: boolean | 'unknown' }> = {}): CommentThread & { orphan: boolean | 'unknown' } {
  return {
    sessionId: SID_m1,
    providerId: 'file',
    artifactId: `${SID_m1}/index.html`,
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
    orphan: false,
    ...overrides,
  }
}

function makeView(overrides: Partial<ThreadView> = {}): ThreadView {  return { badgeKey: 'pending_send', pendingResponse: false, turnEndedAfterDelivery: false, actions: [], ...overrides }
}

function mountPanel(overrides: Partial<PanelProps> = {}): ReturnType<typeof mount> {
  const props: PanelProps = {
    threads: [makeThread_m1('th-1')],
    views: { 'th-1': makeView() } as Record<string, ThreadView>,    commentError: null,
    executeError: null,
    pickError: null,
    draftSelection: null,
    draftBody: '',
    anchorBadges: {},
    canLocateIds: ['th-1'],
    ...overrides,
  }
  return mount(ArtifactCommentPanel, { props })
}

describe('U-01 徽标 / 动作 i18n 化', () => {
  it('徽标渲染 panel.artifact.badge.<badgeKey>（不再渲染中文字面量）', () => {
    const wrapper = mountPanel({ views: { 'th-1': makeView({ badgeKey: 'delivering' }) } })
    const badge = wrapper.find('[data-testid="artifact-thread-badge-th-1"]')
    expect(badge.exists()).toBe(true)
    expect(badge.text()).toBe('panel.artifact.badge.delivering')
  })

  it('动作按钮渲染 panel.artifact.action.<id>（不再渲染裸 id）', () => {
    const wrapper = mountPanel({
      views: { 'th-1': makeView({ badgeKey: 'awaiting_response', actions: [{ id: 'resend' }, { id: 'resolve' }] }) },    })
    expect(wrapper.find('[data-testid="artifact-thread-action-resend-th-1"]').text()).toBe('panel.artifact.action.resend')
    expect(wrapper.find('[data-testid="artifact-thread-action-resolve-th-1"]').text()).toBe('panel.artifact.action.resolve')
  })
})

describe('C-02 deliveryReason 渲染', () => {
  it('非空时徽标旁渲染（i18n 键 + 原因值）', () => {
    const wrapper = mountPanel({
      views: { 'th-1': makeView({ badgeKey: 'delivery_rejected', deliveryReason: 'send_unconfirmed' }) },    })
    const reason = wrapper.find('[data-testid="artifact-thread-reason-th-1"]')
    expect(reason.exists()).toBe(true)
    expect(reason.text()).toContain('panel.artifact.deliveryReason')
    expect(reason.text()).toContain('send_unconfirmed')
  })

  it('无 reason 不渲染', () => {
    const wrapper = mountPanel()
    expect(wrapper.find('[data-testid="artifact-thread-reason-th-1"]').exists()).toBe(false)
  })
})

describe('U-09 execute 错误条', () => {
  it('executeError 非空渲染 code + recover；null 不渲染', () => {
    const withError = mountPanel({
      executeError: { code: 'deliver_in_progress', recover: '等待回执后重试', at: 1, seq: 1 },
    })
    const bar = withError.find('[data-testid="artifact-execute-error"]')
    expect(bar.exists()).toBe(true)
    expect(bar.text()).toContain('deliver_in_progress')
    expect(bar.text()).toContain('等待回执后重试')
    const withoutError = mountPanel()
    expect(withoutError.find('[data-testid="artifact-execute-error"]').exists()).toBe(false)
  })
})

describe('U-02 点击定位', () => {
  it('可定位线程卡点击 emit locate（单 payload：thread + element 锚 selector）+ cursor-pointer', async () => {
    const wrapper = mountPanel({ canLocateIds: ['th-1'] })
    const card = wrapper.find('[data-testid="artifact-thread-th-1"]')
    expect(card.classes()).toContain('cursor-pointer')
    await card.trigger('click')
    expect(wrapper.emitted('locate')).toHaveLength(1)
    const payload = wrapper.emitted('locate')![0]![0] as { thread: CommentThread; selector: string }
    expect(payload.thread.threadId).toBe('th-1')
    expect(payload.selector).toBe('#sel')
  })

  it('不可定位线程（孤儿）不 emit、光标默认；lost 线程（不在 canLocateIds）同口径', async () => {
    const wrapper = mountPanel({
      threads: [makeThread_m1('th-orph', { orphan: true }), makeThread_m1('th-lost', { threadId: 'th-lost' })],      canLocateIds: [],
    })
    expect(wrapper.find('[data-testid="artifact-thread-th-orph"]').classes()).not.toContain('cursor-pointer')
    await wrapper.find('[data-testid="artifact-thread-th-orph"]').trigger('click')
    await wrapper.find('[data-testid="artifact-thread-th-lost"]').trigger('click')
    expect(wrapper.emitted('locate')).toBeUndefined()
  })

  it('locate 专用 testid 存在（artifact-thread-locate-<threadId>）', () => {
    const wrapper = mountPanel()
    expect(wrapper.find('[data-testid="artifact-thread-locate-th-1"]').exists()).toBe(true)
  })
})

describe('孤儿分组 UI 形态保持（CM9 断言面）', () => {
  it('orphan / unknown 线程进各自分组头，正常线程不进', () => {
    const wrapper = mountPanel({
      threads: [
        makeThread_m1('th-n'),
        makeThread_m1('th-o', { orphan: true }),
        makeThread_m1('th-u', { orphan: 'unknown' }),      ],
      canLocateIds: [],
    })
    expect(wrapper.find('[data-testid="artifact-thread-group-orphan"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="artifact-thread-group-unknown"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="artifact-thread-th-n"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="artifact-thread-th-o"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="artifact-thread-th-u"]').exists()).toBe(true)
  })
})
