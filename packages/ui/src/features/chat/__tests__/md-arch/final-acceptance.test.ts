// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { defineComponent, h, nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import { MarkdownRenderer, ChatViewDepsKey } from '@taiji/ui'
import type { ChatViewDeps } from '@taiji/ui'
import { createMockDeps } from '../helpers'
import type { MarkdownSegment } from '../../markdown-types'

const fakeCodeToHtml = vi.fn((code: string) => `<pre class="shiki"><code>${code}</code></pre>`)
vi.mock('shiki/core', () => ({
  createHighlighterCore: vi.fn(() =>
    Promise.resolve({
      codeToHtml: fakeCodeToHtml,
      getLoadedLanguages: () => ['typescript', 'javascript', 'vue'],
    }),
  ),
}))

import { renderMarkdown, renderMarkdownSegments } from '../../markdown'
import { createIncrementalRenderCache, renderIncremental } from '../../markdown-incremental'

function parseHtml(html: string): HTMLElement {
  const el = document.createElement('div')
  el.innerHTML = html
  return el
}

function decodedHref(a: Element): string {
  const raw = a.getAttribute('href') ?? ''
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

const rafQueue: FrameRequestCallback[] = []
const originalRAF = globalThis.requestAnimationFrame
const originalCAF = globalThis.cancelAnimationFrame
const realSetTimeout: typeof setTimeout = globalThis.setTimeout.bind(globalThis)

async function flushRaf(): Promise<void> {
  for (let i = 0; i < 20 && rafQueue.length > 0; i++) {
    const cbs = [...rafQueue]
    rafQueue.length = 0
    for (const cb of cbs) cb(0)
    await new Promise((r) => realSetTimeout(r, 0))
  }
  await new Promise((r) => realSetTimeout(r, 0))
  await nextTick()
}

const MermaidStub = defineComponent({
  name: 'MermaidRenderer',
  props: { source: { type: String, default: '' } },
  setup(props) {
    return () => h('div', { 'data-testid': 'mermaid-stub', 'data-source': props.source })
  },
})

const HtmlPreviewStub = defineComponent({
  name: 'HtmlPreviewInline',
  props: { path: { type: String, default: '' } },
  setup(props) {
    return () => h('div', { 'data-testid': 'html-preview-stub', 'data-path': props.path })
  },
})

const EmptyStub = defineComponent({
  name: 'AmbiguousFilePopover',
  props: { open: { type: Boolean, default: false } },
  setup() {
    return () => h('div')
  },
})

const ENV = {
  filePaths: new Set(['src/a.ts']),
  localFiles: new Set(['a.ts']),
  resourceBaseDir: '/repo',
}

function createDeps(): ChatViewDeps {
  const renderMarkdownIncremental: ChatViewDeps['renderMarkdownIncremental'] = async (
    source,
    cache,
    _sid,
    opts,
  ) => {
    void _sid
    const c = cache ?? createIncrementalRenderCache()
    const result = await renderIncremental(source, c, ENV, opts)
    return { ...result, cache: c }
  }
  return createMockDeps({
    sessionCwdOf: () => '/repo',
    renderMarkdownIncremental,
    renderMarkdown: async (source) => renderMarkdownSegments(source, ENV),
  })
}

function mountMd(props: Record<string, unknown>, deps: ChatViewDeps) {
  return mount(MarkdownRenderer, {
    props: props as never,
    global: {
      provide: { [ChatViewDepsKey as symbol]: deps },
      stubs: {
        MermaidRenderer: MermaidStub,
        HtmlPreviewInline: HtmlPreviewStub,
        AmbiguousFilePopover: EmptyStub,
      },
    },
  })
}

function segsToHtml(segs: readonly MarkdownSegment[]): string {
  return segs
    .map((s) => {
      if (s.type === 'text') return s.content
      if (s.type === 'mermaid') return `<div class="md-mermaid" data-source="${s.content}"></div>`
      if (s.type === 'html-preview') {
        return `<div class="md-html-preview" data-path="${s.content}"></div>`
      }
      return `<div class="md-streaming-fence" data-lang="${s.lang ?? ''}"></div>`
    })
    .join('')
}

function normalizeHtml(html: string): string {
  return html
    .replace(/>\s+</g, '><')
    .replace(/\n+</g, '<')
    .trim()
}

const ORIGINAL_SENTENCE =
  '> 浏览器打开 **http://192.168.1.202:8091/**（NUC5 控制台）→「扫码登录 QQ 音乐」→ 手机 QQ 扫码'

beforeEach(() => {
  fakeCodeToHtml.mockClear()
  rafQueue.length = 0
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    rafQueue.push(cb)
    return rafQueue.length
  }) as typeof requestAnimationFrame
  globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame
})

afterEach(() => {
  globalThis.requestAnimationFrame = originalRAF
  globalThis.cancelAnimationFrame = originalCAF
})

describe('final-acceptance：原句 bug 场景全链路', () => {
  it('renderMarkdown：strong 内链接，全角括号与后文完整在链接外', async () => {
    const html = await renderMarkdown(ORIGINAL_SENTENCE)
    expect(html).not.toContain('**<a')

    const root = parseHtml(html)
    const strong = root.querySelector('strong')
    if (!strong) throw new Error('expected <strong>')
    const a = strong.querySelector('a')
    if (!a) throw new Error('expected <a> inside <strong>')
    expect(a.getAttribute('href') ?? '').not.toContain('%EF%BC%88')
    expect(decodedHref(a)).toBe('http://192.168.1.202:8091/')
    expect(strong.textContent).toBe('http://192.168.1.202:8091/')
    expect(strong.nextSibling?.textContent).toBe('（NUC5 控制台）→「扫码登录 QQ 音乐」→ 手机 QQ 扫码')
  })

  it('MarkdownRenderer 挂载后 DOM 等价（strong 内链接 + 后文在链接外）', async () => {
    const wrapper = mountMd({ content: ORIGINAL_SENTENCE }, createDeps())
    await flushRaf()
    const strong = wrapper.find('strong')
    expect(strong.exists()).toBe(true)
    expect(strong.text()).toBe('http://192.168.1.202:8091/')
    const a = strong.find('a')
    expect(a.exists()).toBe(true)
    expect(a.text()).toBe('http://192.168.1.202:8091/')
    expect(wrapper.text()).toContain('（NUC5 控制台）→「扫码登录 QQ 音乐」→ 手机 QQ 扫码')
  })
})

describe('final-acceptance：文件链接行号点击', () => {
  it('裸路径文件链接点击 → onFileClick + openDrawer(detail)', async () => {
    const deps = createDeps()
    const wrapper = mountMd({ content: '修复见 src/a.ts 第 24 行', sessionId: 'sess-1' }, deps)
    await flushRaf()

    const anchor = wrapper.findAll('a').find((a) => a.text() === 'src/a.ts')
    if (!anchor) throw new Error('expected a file link anchor')
    await anchor.trigger('click')

    expect(deps.onFileClick).toHaveBeenCalledWith('src/a.ts')
    const drawerCall = vi.mocked(deps.openDrawer).mock.calls.find((c) => c[0] === 'detail')
    expect(drawerCall).toBeDefined()
    expect(String(drawerCall?.[1]?.filePath ?? '')).toContain('src/a.ts')
  })

  it('显式文件链接带行号点击 → openDrawer(detail)', async () => {
    const deps = createDeps()
    const wrapper = mountMd({ content: '见 [src/a.ts](src/a.ts#L24-L30)', sessionId: 'sess-1' }, deps)
    await flushRaf()

    const anchor = wrapper.findAll('a').find((a) => a.text() === 'src/a.ts')
    if (!anchor) throw new Error('expected explicit file link anchor')
    await anchor.trigger('click')

    const drawerCall = vi.mocked(deps.openDrawer).mock.calls.find((c) => c[0] === 'detail')
    expect(drawerCall).toBeDefined()
    expect(String(drawerCall?.[1]?.filePath ?? '')).toContain('src/a.ts')
  })
})

describe('final-acceptance：CJK 强调与链接共存', () => {
  it('renderMarkdown：**注意：**内容 闭合且与裸 URL 链接共存', async () => {
    const root = parseHtml(await renderMarkdown('见 **注意：**内容 与 https://example.com/a'))
    expect(root.querySelector('strong')?.textContent).toBe('注意：')
    expect(root.querySelector('a')?.textContent).toBe('https://example.com/a')
  })
})

describe('final-acceptance：流式 ≡ 落定', () => {
  it('原句 + CJK 强调 + 裸 URL 流式渲染最终结果与一次性渲染等价', async () => {
    const content = `${ORIGINAL_SENTENCE}\n\n**注意：**内容 与 https://example.com/a，下一句`
    const cache = createIncrementalRenderCache()
    for (let end = 2; end < content.length; end += 2) {
      await renderIncremental(content.slice(0, end), cache)
    }
    const last = await renderIncremental(content, cache, undefined, { finalizeOpenFence: true })
    const streamed = [...last.prefixSegments, ...last.tailSegments]
    const full = await renderMarkdownSegments(content)
    expect(normalizeHtml(segsToHtml(streamed))).toBe(normalizeHtml(segsToHtml(full)))
  })
})
