// @vitest-environment jsdom
// 并簇降装载成本：cjk-emphasis / streaming-parity 两文件并入本文件（断言原样迁移）

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import MarkdownIt from 'markdown-it'
import markdownItKatex from 'markdown-it-katex'
import { defineComponent, h, nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { MarkdownRenderer, ChatViewDepsKey } from '@taiji/ui'
import type { ChatViewDeps } from '@taiji/ui'
import { createMockDeps } from '../helpers'
import { cjkEmphasisPlugin } from '../../markdown-cjk-emphasis'
import type { CjkEmphasisOptions } from '../../markdown-cjk-emphasis'
import type { LinkTarget } from '../../links/types'
import { buildMarkdownDocTree } from '../../markdown-doc-tree'
import { createFileReferenceService } from '../../links/file-reference-service'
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

import { renderMarkdown } from '../../markdown'

function makeMd(options?: CjkEmphasisOptions): MarkdownIt {
  const md = new MarkdownIt({ html: true, linkify: false })
  md.use(cjkEmphasisPlugin, options)
  return md
}

function parseHtml(html: string): HTMLElement {
  const el = document.createElement('div')
  el.innerHTML = html
  return el
}

describe('cjkEmphasisPlugin：全角/CJK 标点前闭合', () => {
  it('**注意：**内容 → strong 闭合', () => {
    expect(makeMd().render('**注意：**内容').trim()).toBe('<p><strong>注意：</strong>内容</p>')
  })

  it('**事件中间件（waterfall）**实现 → strong 闭合', () => {
    expect(makeMd().render('**事件中间件（waterfall）**实现').trim()).toBe(
      '<p><strong>事件中间件（waterfall）</strong>实现</p>',
    )
  })

  it('**句号。**后续 → strong 闭合', () => {
    expect(makeMd().render('**句号。**后续').trim()).toBe('<p><strong>句号。</strong>后续</p>')
  })

  it('同段多个 CJK 强调均闭合', () => {
    const html = makeMd().render('**第一：**甲 **第二：**乙')
    expect(html).toContain('<strong>第一：</strong>')
    expect(html).toContain('<strong>第二：</strong>')
  })
})

describe('cjkEmphasisPlugin：ASCII 标点不误触发', () => {
  it('**Warning!**继续 → 不闭合（保持字面）', () => {
    const html = makeMd().render('**Warning!**继续')
    expect(html).not.toContain('<strong>')
    expect(html).toContain('**Warning!**继续')
  })

  it('**warning.**继续 → 不闭合（ASCII 句号不在集合）', () => {
    expect(makeMd().render('**warning.**继续')).not.toContain('<strong>')
  })

  it('自定义 closingPrecedingPunctuation 可解除该约束', () => {
    const md = makeMd({ closingPrecedingPunctuation: new Set(['!']) })
    expect(md.render('**Warning!**继续')).toContain('<strong>Warning!</strong>')
  })
})

describe('cjkEmphasisPlugin：代码 / 转义 / 数学内不误触发', () => {
  it('行内代码内保持字面', () => {
    const html = makeMd().render('`**注意：**内容`')
    expect(html).not.toContain('<strong>')
    expect(html).toContain('<code>**注意：**内容</code>')
  })

  it('转义定界符保持字面', () => {
    expect(makeMd().render('\\*\\*注意：\\*\\*内容')).not.toContain('<strong>')
  })

  it('数学块与行内公式内不触发强调', () => {
    const md = new MarkdownIt({ html: true, linkify: false }).use(markdownItKatex)
    md.use(cjkEmphasisPlugin)
    expect(md.render('$a **注意：** b$')).not.toContain('<strong>')
    expect(md.render('$$\n**注意：**\n$$')).not.toContain('<strong>')
  })
})

describe('cjkEmphasisPlugin：普通强调与链接边界不回归', () => {
  it('**url**（说明）→ strong + 全角括号在 strong 外', () => {
    const html = makeMd().render('**https://example.com/a**（说明）').trim()
    expect(html).toBe('<p><strong>https://example.com/a</strong>（说明）</p>')
  })

  it('普通 ASCII 边界强调（**bold**text）仍正常', () => {
    expect(makeMd().render('**bold**text')).toContain('<strong>bold</strong>')
  })
})

describe('markdown.ts 注册 CJK 强调后的端到端渲染', () => {
  it('**注意：**内容 → strong 闭合', async () => {
    expect(await renderMarkdown('**注意：**内容')).toContain('<strong>注意：</strong>内容')
  })

  it('CJK 强调与裸 URL 链接共存', async () => {
    const root = parseHtml(await renderMarkdown('见 **注意：**内容 与 https://example.com/a'))
    const strong = root.querySelector('strong')
    expect(strong?.textContent).toBe('注意：')
    const a = root.querySelector('a')
    expect(a?.textContent).toBe('https://example.com/a')
  })

  it('**https://example.com/a**（说明）→ strong 内链接，全角括号在外', async () => {
    const root = parseHtml(await renderMarkdown('**https://example.com/a**（说明）'))
    const strong = root.querySelector('strong')
    expect(strong?.querySelector('a')?.textContent).toBe('https://example.com/a')
    expect(strong?.nextSibling?.textContent).toBe('（说明）')
  })

  it('**事件中间件（waterfall）**实现 → strong 闭合', async () => {
    const root = parseHtml(await renderMarkdown('**事件中间件（waterfall）**实现'))
    const strong = root.querySelector('strong')
    expect(strong?.textContent).toBe('事件中间件（waterfall）')
    expect(strong?.nextSibling?.textContent).toBe('实现')
  })
})

// merged from streaming-parity.test.ts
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

async function streamToEnd(
  m: typeof import('../../markdown-incremental'),
  content: string,
  chunkSize: number,
): Promise<MarkdownSegment[]> {
  const cache = m.createIncrementalRenderCache()
  for (let end = chunkSize; end < content.length; end += chunkSize) {
    await m.renderIncremental(content.slice(0, end), cache)
  }
  const last = await m.renderIncremental(content, cache, undefined, { finalizeOpenFence: true })
  return [...last.prefixSegments, ...last.tailSegments]
}

async function expectStreamingParity(content: string, chunkSize: number): Promise<void> {
  const m = await freshModule()
  const streamed = await streamToEnd(m, content, chunkSize)
  const full = await m.renderMarkdownSegments(content)
  expect(normalizeHtml(segsToHtml(streamed)), content).toBe(normalizeHtml(segsToHtml(full)))
}

describe('streaming-parity：流式最终结果 ≡ 一次性渲染', () => {
  it('强调 + 裸 URL + 全角标点（逐字符流式）', async () => {
    await expectStreamingParity('**粗体**与 **注意：**内容 和 https://example.com/a，下一句', 1)
  })

  it('CJK 强调边界（逐字符流式）', async () => {
    await expectStreamingParity('**句号。**后续 与 **事件中间件（waterfall）**实现', 1)
  })

  it('链接 + 列表 + 表格 + 代码块（分块流式）', async () => {
    const content = [
      '段落 https://example.com/a',
      '',
      '- 项一',
      '- 项二',
      '',
      '| a | b |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      '```ts',
      'const a = 1',
      '```',
      '',
      '结尾 **粗体**',
    ].join('\n')
    await expectStreamingParity(content, 5)
  })

  it('mermaid 段在流式与一次性渲染中一致', async () => {
    await expectStreamingParity('intro\n\n```mermaid\ngraph LR\nA-->B\n```', 3)
  })

  it('流式未结束 fence 的最终渲染与一次性渲染一致', async () => {
    await expectStreamingParity('intro\n\n```ts\nconst a = 1', 4)
  })
})

describe('streaming-parity：streaming-fence 占位与 finalize', () => {
  it('未结束代码 fence：流式期占位段，finalize 后转完整代码块且与一次性渲染等价', async () => {
    const m = await freshModule()
    const content = 'intro\n\n```ts\nconst a = 1'
    const cache = m.createIncrementalRenderCache()

    const streaming = await m.renderIncremental(content, cache, undefined, {
      finalizeOpenFence: false,
    })
    const streamingSegs = [...streaming.prefixSegments, ...streaming.tailSegments]
    const fenceSeg = streamingSegs.find((s) => s.type === 'streaming-fence')
    expect(fenceSeg).toBeDefined()
    expect(fenceSeg?.lang).toBe('ts')
    expect(fenceSeg?.mermaid).toBe(false)

    const finalized = await m.renderIncremental(content, cache, undefined, {
      finalizeOpenFence: true,
    })
    const finalSegs = [...finalized.prefixSegments, ...finalized.tailSegments]
    expect(finalSegs.some((s) => s.type === 'streaming-fence')).toBe(false)

    const full = await m.renderMarkdownSegments(content)
    expect(normalizeHtml(segsToHtml(finalSegs))).toBe(normalizeHtml(segsToHtml(full)))
  })

  it('未结束 mermaid fence：占位段标记 mermaid=true', async () => {
    const m = await freshModule()
    const cache = m.createIncrementalRenderCache()
    const result = await m.renderIncremental('intro\n\n```mermaid\ngraph LR', cache, undefined, {
      finalizeOpenFence: false,
    })
    const segs = [...result.prefixSegments, ...result.tailSegments]
    const fenceSeg = segs.find((s) => s.type === 'streaming-fence')
    expect(fenceSeg).toBeDefined()
    expect(fenceSeg?.lang).toBe('mermaid')
    expect(fenceSeg?.mermaid).toBe(true)
  })
})

describe('streaming-parity：增量轴保留', () => {
  it('findStableBoundary 仍按已完成块判定稳定边界', async () => {
    const m = await freshModule()
    expect(m.findStableBoundary('para one.\n\npara two')).toBe(11)
  })
})

// merged from renderer-integration.test.ts（原 renderer-integration 主体）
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
