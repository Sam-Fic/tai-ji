// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { defineComponent, h, nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { MarkdownRenderer, ChatViewDepsKey } from '@taiji/ui'
import type { ChatViewDeps } from '@taiji/ui'
import MarkdownIt from 'markdown-it'
import { createMockDeps } from '../helpers'
import type { LinkTarget } from '../../links/types'
import { buildMarkdownDocTree } from '../../markdown-doc-tree'
import { createFileReferenceService } from '../../links/file-reference-service'

const fakeCodeToHtml = vi.fn((code: string) => `<pre class="shiki"><code>${code}</code></pre>`)

async function freshModule(): Promise<
  typeof import('../../markdown-incremental') & typeof import('../../markdown')
> {
  vi.resetModules()
  vi.doMock('shiki/core', () => ({
    createHighlighterCore: () =>
      Promise.resolve({
        codeToHtml: fakeCodeToHtml,
        getLoadedLanguages: () => ['typescript', 'javascript', 'vue'],
      }),
  }))
  const [inc, md] = await Promise.all([
    import('../../markdown-incremental'),
    import('../../markdown'),
  ])
  return { ...inc, ...md }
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

const DEFAULT_ENV = {
  filePaths: new Set(['src/a.ts']),
  localFiles: new Set(['a.ts']),
  resourceBaseDir: '/repo',
}

async function createIncrementalDeps(env: Record<string, unknown> = DEFAULT_ENV) {
  const m = await freshModule()
  const renderMarkdownIncremental: ChatViewDeps['renderMarkdownIncremental'] = async (
    source,
    cache,
    _sid,
    opts,
  ) => {
    void _sid
    const c = cache ?? m.createIncrementalRenderCache()
    const result = await m.renderIncremental(source, c, env, opts)
    return { ...result, cache: c }
  }
  const deps = createMockDeps({
    sessionCwdOf: () => '/repo',
    renderMarkdownIncremental,
    renderMarkdown: async (source) => m.renderMarkdownSegments(source, env),
  })
  return { m, deps }
}

function mountMd(props: Record<string, unknown>, deps: ChatViewDeps): VueWrapper {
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

function findLinkTarget(node: unknown, out: LinkTarget[] = []): LinkTarget[] {
  if (!node || typeof node !== 'object') return out
  const n = node as { type?: unknown; target?: unknown; children?: unknown; items?: unknown }
  if (n.type === 'link' && n.target) out.push(n.target as LinkTarget)
  if (Array.isArray(n.children)) for (const c of n.children) findLinkTarget(c, out)
  if (Array.isArray(n.items)) for (const c of n.items) findLinkTarget(c, out)
  return out
}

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
  vi.doUnmock('shiki/core')
})

describe('renderer-integration：静态消息渲染', () => {
  it('静态消息渲染原句 bug 场景（strong 内链接，后文在链接外）', async () => {
    const { deps } = await createIncrementalDeps()
    const wrapper = mountMd(
      { content: '浏览器打开 **http://192.168.1.202:8091/**（NUC5 控制台）' },
      deps,
    )
    await flushRaf()

    expect(wrapper.find('strong').exists()).toBe(true)
    const a = wrapper.find('strong a')
    expect(a.exists()).toBe(true)
    expect(a.text()).toBe('http://192.168.1.202:8091/')
    expect(wrapper.text()).toContain('（NUC5 控制台）')
  })

  it('静态消息里的裸 URL 带全角标点不吞标点', async () => {
    const { deps } = await createIncrementalDeps()
    const wrapper = mountMd({ content: '见 https://example.com/a，下一句' }, deps)
    await flushRaf()
    const a = wrapper.find('a')
    expect(a.exists()).toBe(true)
    expect(a.text()).toBe('https://example.com/a')
    expect(wrapper.text()).toContain('，下一句')
  })
})

describe('renderer-integration：segments 协议保留', () => {
  it('mermaid fence → MermaidRenderer 段', async () => {
    const { deps } = await createIncrementalDeps()
    const wrapper = mountMd({ content: '```mermaid\ngraph LR\nA-->B\n```' }, deps)
    await flushRaf()
    const stub = wrapper.find('[data-testid="mermaid-stub"]')
    expect(stub.exists()).toBe(true)
    expect(stub.attributes('data-source')).toContain('graph LR')
  })

  it('html-preview fence → HtmlPreviewInline 段', async () => {
    const { deps } = await createIncrementalDeps()
    const wrapper = mountMd({ content: '```html-preview\n/tmp/a.html\n```' }, deps)
    await flushRaf()
    const stub = wrapper.find('[data-testid="html-preview-stub"]')
    expect(stub.exists()).toBe(true)
    expect(stub.attributes('data-path') ?? '').toContain('/tmp/a.html')
  })

  it('流式未结束 fence → streaming-fence 占位段', async () => {
    const { deps } = await createIncrementalDeps()
    const wrapper = mountMd({ content: 'intro\n\n```ts\nconst a = 1', streaming: true }, deps)
    await flushRaf()
    const placeholder = wrapper.find('[data-testid="md-streaming-fence"]')
    expect(placeholder.exists()).toBe(true)
    expect(wrapper.find('[data-testid="md-streaming-fence-lang"]').text()).toBe('ts')
  })
})

describe('renderer-integration：点击路由结构化', () => {
  it('文件链接点击 → onFileClick + openDrawer(detail)', async () => {
    const { deps } = await createIncrementalDeps()
    const wrapper = mountMd({ content: '改动在 src/a.ts 中', sessionId: 'sess-1' }, deps)
    await flushRaf()

    const anchor = wrapper.findAll('a').find((a) => a.text() === 'src/a.ts')
    if (!anchor) throw new Error('expected a file link anchor for src/a.ts')
    await anchor.trigger('click')

    expect(deps.onFileClick).toHaveBeenCalledWith('src/a.ts')
    const drawerCall = vi
      .mocked(deps.openDrawer)
      .mock.calls.find((call) => call[0] === 'detail')
    expect(drawerCall).toBeDefined()
    expect(String(drawerCall?.[1]?.filePath ?? '')).toContain('src/a.ts')
  })

  it('localhost 外链点击 → openBrowser（浮层浏览器分流）', async () => {
    const { deps } = await createIncrementalDeps()
    const wrapper = mountMd(
      { content: '打开 [console](http://127.0.0.1:8091/)', sessionId: 'sess-1' },
      deps,
    )
    await flushRaf()

    const anchor = wrapper.find('a')
    expect(anchor.exists()).toBe(true)
    await anchor.trigger('click')
    expect(deps.openBrowser).toHaveBeenCalledWith('http://127.0.0.1:8091/', 'sess-1')
  })

  it('普通外链保留 href 且不误走文件打开通道', async () => {
    const { deps } = await createIncrementalDeps()
    const wrapper = mountMd({ content: '[site](https://example.com/x)', sessionId: 'sess-1' }, deps)
    await flushRaf()
    const a = wrapper.find('a')
    expect(a.exists()).toBe(true)
    expect(decodeURIComponent(a.attributes('href') ?? '')).toBe('https://example.com/x')
    await a.trigger('click')
    expect(deps.onFileClick).not.toHaveBeenCalled()
    expect(deps.openBrowser).not.toHaveBeenCalled()
  })
})

describe('renderer-integration：文件列表变化不触发整篇重解析', () => {
  it('FileReferenceService.invalidate 只失效存在性缓存，文档树与链接目标不变', async () => {
    const md = new MarkdownIt({ html: true, linkify: false })
    const doc = buildMarkdownDocTree(md.parse('见 src/a.ts 完', {}), {
      linkBase: { filePaths: new Set(['src/a.ts']) },
    })
    const targets = findLinkTarget(doc)
    expect(targets).toHaveLength(1)
    const target = targets[0]
    if (target.kind !== 'file') throw new Error(`expected file target, got ${target.kind}`)

    const exists = vi.fn(async (p: string) => p === '/repo/src/a.ts')
    const candidatesOf = vi.fn(async () => [])
    const service = createFileReferenceService({ exists, candidatesOf })
    const base = { baseDir: '/repo' }

    const first = await service.resolve(target, base)
    expect(first.status).toBe('exists')
    expect(exists).toHaveBeenCalledTimes(1)

    service.invalidate()
    expect(service.peek(target, base)).toBeUndefined()

    const second = await service.resolve(target, base)
    expect(second.status).toBe('exists')
    expect(exists).toHaveBeenCalledTimes(2)

    // 文档树与解析产物未受影响：同一目标的再次读取返回同一语义
    const reread = findLinkTarget(doc)
    expect(reread).toHaveLength(1)
    expect(reread[0]).toEqual(target)
    expect(Object.keys(target)).not.toContain('status')
  })
})

describe('renderer-integration：旧机制已移除（结构断言）', () => {
  it('markdown-sanitize.ts 不再包含 nonce 哨兵摘出-回填', async () => {
    const { readFileSync } = await import('node:fs')
    const { resolve } = await import('node:path')
    const src = readFileSync(resolve(__dirname, '../../markdown-sanitize.ts'), 'utf8')
    expect(src).not.toMatch(/stashTrusted|resetTrustSlot|sanitizeAndRestore/)
  })

  it('MarkdownRenderer.vue / markdown-vnode.ts 不再用 DOM closest 链接路由或 data-path base64', async () => {
    const { readFileSync } = await import('node:fs')
    const { resolve } = await import('node:path')
    const renderer = readFileSync(resolve(__dirname, '../../MarkdownRenderer.vue'), 'utf8')
    const vnode = readFileSync(resolve(__dirname, '../../markdown-vnode.ts'), 'utf8')
    expect(renderer).not.toMatch(/closest\([^)]*md-filepath/)
    expect(renderer).not.toMatch(/closest\([^)]*md-ambiguous/)
    expect(vnode).not.toMatch(/data-path=|encodeBase64\(path\)/)
  })
})
