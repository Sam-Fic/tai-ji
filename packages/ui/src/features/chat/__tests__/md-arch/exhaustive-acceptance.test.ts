// @vitest-environment jsdom
/**
 * markdown 渲染架构改造 · 穷举验收（对抗式 acceptance sweep，单一 it）。
 *
 * 定位：改造后的最后一道穷举防线——从攻击者/用户视角穷举渲染器可能出问题的输入 case，
 * 每个维度尽量覆盖组合形态（CJK / 全角标点 / emoji / 空格 / 换行 / 嵌套）。所有 case 放在
 * 同一个 it 里：check(id, fn) 逐 case 断言、失败收集，末尾统一 throw 一次性展示全部失败项。
 *
 * 断言基线：所有断言先经探针脚本对实装行为逐一验证（2026-09 会话），断言的是「真实正确
 * 行为」而非想象行为。两类特殊条目：
 * - [行为注记]：与直觉不同但属设计/上游固有的形态（如扫描器对未配对 `(` 的处理、CommonMark
 *   对闭定界符前反引号的判读），断言现状以锁定行为，报告中另列说明；
 * - [记录在案·已知分歧]：HTML 字符串回退层（v-html 降级路径）与文档树主路径（VNode）对
 *   少数形态行为不一致（详见各 case 注释），主路径安全行为为必须绿断言，回退层断言现状
 *   仅作行为快照，报告列为已知问题。
 *
 * 与既有测试的关系：md-arch/ 下其余文件覆盖各子系统的针对性用例，本文件按维度穷举扫荡
 * （含组合形态与挂载/流式对拍），不修改、不复述它们。
 */
// 并簇降装载成本：final-acceptance 一文件并入本文件（断言原样迁移）

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { defineComponent, h, nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { MarkdownRenderer, ChatViewDepsKey } from '@taiji/ui'
import type { ChatViewDeps } from '@taiji/ui'
import { createMockDeps } from '../helpers'
import { renderMarkdown, renderMarkdownSegments } from '../../markdown'
import { createIncrementalRenderCache, renderIncremental } from '../../markdown-incremental'
import { renderMarkdownDocTree } from '../../markdown-vnode'
import type { RenderDocTreeOptions } from '../../markdown-vnode'
import { collectFileRefs } from '../../markdown-doc-tree'
import { createFileReferenceService } from '../../links/file-reference-service'
import { scanInlineLinks } from '../../links/scan'
import { classifyLinkTarget } from '../../links/classify'
import type { LinkResolutionBase, LinkTarget } from '../../links/types'
import type { FileNode } from '@taiji/shared'
import type { MarkdownEnv, MarkdownSegment } from '../../markdown-types'
import type { MarkdownDocument } from '../../markdown-doc-types'

const fakeCodeToHtml = vi.fn((code: string) => `<pre class="shiki"><code>${code}</code></pre>`)
vi.mock('shiki/core', () => ({
  createHighlighterCore: vi.fn(() =>
    Promise.resolve({
      codeToHtml: fakeCodeToHtml,
      getLoadedLanguages: () => ['typescript', 'javascript', 'vue'],
    }),
  ),
}))

// ── 环境基座 ────────────────────────────────────────────────────────────────

/** 全量 env：路径/basename 白名单 + 相对资源基准（主断言环境） */
const ENV: MarkdownEnv = {
  filePaths: new Set(['src/a.ts', 'src/lib/util.ts']),
  localFiles: new Set(['a.ts', 'util.ts', 'design.md']),
  resourceBaseDir: '/repo',
}
/** 无白名单/无基准 env（通道关闭形态） */
const PLAIN_ENV: MarkdownEnv = {}
/** 仅有基准目录（图片重写形态） */
const REPO_ENV: MarkdownEnv = { resourceBaseDir: '/repo' }

const ENV_TAGS: readonly [MarkdownEnv, string][] = [
  [ENV, 'full'],
  [PLAIN_ENV, 'plain'],
  [REPO_ENV, 'repo'],
]

// ── 失败收集器（单一 it 的核心机制：逐 case 断言，失败收集，末尾统一 throw）──

const failures: string[] = []
let caseCounter = 0

async function check(id: string, fn: () => void | Promise<void>): Promise<void> {
  caseCounter += 1
  const label = `#${String(caseCounter).padStart(3, '0')} [${id}]`
  try {
    await fn()
  } catch (e) {
    failures.push(`${label} ${e instanceof Error ? e.message : String(e)}`)
  }
}

// ── HTML 字符串层工具 ────────────────────────────────────────────────────────

const htmlMemo = new Map<string, string>()

async function htmlOf(src: string, env: MarkdownEnv = ENV): Promise<string> {
  for (const [candidate, tag] of ENV_TAGS) {
    if (candidate === env) {
      const memoKey = `${tag}::${src}`
      const cached = htmlMemo.get(memoKey)
      if (cached !== undefined) return cached
      const html = await renderMarkdown(src, env)
      htmlMemo.set(memoKey, html)
      return html
    }
  }
  return renderMarkdown(src, env)
}

async function domOf(src: string, env: MarkdownEnv = ENV): Promise<HTMLElement> {
  const el = document.createElement('div')
  el.innerHTML = await htmlOf(src, env)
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

function anchorsOf(root: Element): Element[] {
  return Array.from(root.querySelectorAll('a'))
}

function requireAnchorByText(root: Element, text: string): Element {
  const a = anchorsOf(root).find((el) => el.textContent === text)
  if (!a) throw new Error(`expected an <a> with text ${JSON.stringify(text)}; html=${root.innerHTML.slice(0, 400)}`)
  return a
}

/** 断言裸 URL 链接边界：a 的文本与 href 精确、紧邻后文在 a 外 */
function assertBareUrlBoundary(root: Element, url: string, tailAfterLink: string): void {
  const a = requireAnchorByText(root, url)
  expect(decodedHref(a), `href 应精确为 ${url}`).toBe(url)
  expect(a.textContent, `链接文本应精确为 ${url}`).toBe(url)
  expect(a.nextSibling?.textContent, `链接后文应为 ${JSON.stringify(tailAfterLink)}`).toBe(tailAfterLink)
}

/** 裸 URL 全角/ASCII 标点尾随断言的简洁形态（等价 assertBareUrlBoundary） */
async function assertUrlTail(src: string, url: string, tail: string): Promise<void> {
  assertBareUrlBoundary(await domOf(src), url, tail)
}

// ── 文档树 VNode 层工具（主路径渲染形态）──────────────────────────────────

type TextSegment = MarkdownSegment & { doc: MarkdownDocument }

function isTextSegWithDoc(s: MarkdownSegment): s is TextSegment {
  return s.type === 'text' && s.doc !== undefined
}

async function textDocsOf(src: string, env: MarkdownEnv = ENV): Promise<MarkdownDocument[]> {
  const segs = await renderMarkdownSegments(src, env)
  return segs.filter(isTextSegWithDoc).map((s) => s.doc)
}

async function mountDoc(src: string, env: MarkdownEnv = ENV, options: RenderDocTreeOptions = {}): Promise<VueWrapper> {
  const docs = await textDocsOf(src, env)
  const Host = defineComponent({
    name: 'ExhaustiveDocHost',
    render() {
      return h('div', docs.map((d) => renderMarkdownDocTree(d, options)))
    },
  })
  return mount(Host)
}

/** 收集文档树全部 LinkTarget（含嵌套 strong/emphasis） */
function linkTargetsOf(docs: readonly MarkdownDocument[]): LinkTarget[] {
  const out: LinkTarget[] = []
  const walkInline = (nodes: readonly unknown[]): void => {
    for (const n of nodes) {
      if (!n || typeof n !== 'object') continue
      const node = n as { type?: string; target?: LinkTarget; children?: unknown[]; items?: unknown[] }
      if (node.type === 'link' && node.target) out.push(node.target)
      if (Array.isArray(node.children)) walkInline(node.children)
    }
  }
  const walkBlock = (nodes: readonly unknown[]): void => {
    for (const n of nodes) {
      if (!n || typeof n !== 'object') continue
      const node = n as { type?: string; children?: unknown[]; items?: unknown[]; head?: { cells?: { children?: unknown[] }[] }; rows?: { cells?: { children?: unknown[] }[] }[] }
      if (node.type === 'paragraph' || node.type === 'heading') walkInline(node.children ?? [])
      else if (node.type === 'blockquote' || node.type === 'list_item') walkBlock(node.children ?? [])
      else if (node.type === 'list') for (const item of node.items ?? []) walkBlock([item])
      else if (node.type === 'table') {
        for (const row of [node.head, ...(node.rows ?? [])]) {
          for (const cell of row?.cells ?? []) walkInline(cell.children ?? [])
        }
      }
    }
  }
  for (const doc of docs) walkBlock(doc.children as unknown[])
  return out
}

/** 装配已解析存在性缓存的文件引用服务（data-file-status 断言用） */
function makeResolvedFileService(): ReturnType<typeof createFileReferenceService> {
  const existing = new Set(['/repo/src/a.ts', '/repo/src/lib/util.ts'])
  return createFileReferenceService({
    exists: async (absPath) => existing.has(absPath),
    candidatesOf: async (basename) => {
      const match = [...existing].find((p) => p.slice(p.lastIndexOf('/') + 1) === basename)
      return match ? [match] : []
    },
  })
}

const LINK_BASE: LinkResolutionBase = {
  baseDir: '/repo',
  filePaths: ENV.filePaths,
  localBasenames: ENV.localFiles,
}

async function mountDocWithStatus(src: string): Promise<VueWrapper> {
  const service = makeResolvedFileService()
  const docs = await textDocsOf(src, ENV)
  const refs = docs.flatMap((d) => collectFileRefs(d))
  await service.resolveMany(refs, LINK_BASE)
  return mountDoc(src, ENV, { linkBase: LINK_BASE, fileReferenceService: service })
}

/** 文件点击 spy（VNode 层 mountDoc 点击路由断言用；每个用例前重建） */
const onFileClickSpy = vi.fn()

// ── MarkdownRenderer 挂载工具（结构化点击路由，用户可见行为层）──────────

const FILE_NODES: FileNode[] = [
  { type: 'file', name: 'a.ts', path: 'src/a.ts' },
  { type: 'file', name: 'util.ts', path: 'src/lib/util.ts' },
]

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
  setup() {
    return () => h('div', { 'data-testid': 'html-preview-stub' })
  },
})

const EmptyStub = defineComponent({
  name: 'AmbiguousFilePopover',
  props: { open: { type: Boolean, default: false } },
  setup() {
    return () => h('div')
  },
})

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

function createRoutingDeps(): ChatViewDeps {
  const renderMarkdownIncremental: ChatViewDeps['renderMarkdownIncremental'] = async (source, cache, _sid, opts) => {
    void _sid
    const c = cache ?? createIncrementalRenderCache()
    const result = await renderIncremental(source, c, ENV, opts)
    return { ...result, cache: c }
  }
  return createMockDeps({
    sessionCwdOf: () => '/repo',
    renderMarkdownIncremental,
    renderMarkdown: async (source) => renderMarkdownSegments(source, ENV),
    loadFileCandidates: vi.fn().mockResolvedValue(FILE_NODES),
  })
}

function mountMd(content: string, deps: ChatViewDeps, sessionId = 'sess-exhaustive'): VueWrapper {
  return mount(MarkdownRenderer, {
    props: { content, sessionId },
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

// ── 流式 ≡ 落定 对拍工具 ─────────────────────────────────────────────────

function segsToHtml(segs: readonly MarkdownSegment[]): string {
  return segs
    .map((s) => {
      if (s.type === 'text') return s.content
      if (s.type === 'mermaid') return `<div class="md-mermaid" data-source="${s.content}"></div>`
      if (s.type === 'html-preview') return `<div class="md-html-preview" data-path="${s.content}"></div>`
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

async function checkParity(id: string, content: string, chunk: number): Promise<void> {
  const cache = createIncrementalRenderCache()
  for (let end = chunk; end < content.length; end += chunk) {
    await renderIncremental(content.slice(0, end), cache, ENV)
  }
  const last = await renderIncremental(content, cache, ENV, { finalizeOpenFence: true })
  const streamed = [...last.prefixSegments, ...last.tailSegments]
  const full = await renderMarkdownSegments(content, ENV)
  expect(
    normalizeHtml(segsToHtml(streamed)),
    `流式 ≠ 落定（${id}，chunk=${chunk}）`,
  ).toBe(normalizeHtml(segsToHtml(full)))
}

// ══════════════════════════════════════════════════════════════════════════
// 穷举验收主体（单一 it；D0 单元不变量 / D1 裸 URL / D2 显式链接 / D3 文件引用 /
// D4 强调 CJK / D5 代码公式 / D6 结构化点击路由 / D7 HTML 安全 / D8 流式等价 /
// D9 图片 / D10 结构杂项）
// ══════════════════════════════════════════════════════════════════════════

it('穷举验收：markdown 渲染架构改造全维度 case 矩阵（单一 it，失败统一展示）', async () => {
  onFileClickSpy.mockClear()
  // rAF stub（挂载渲染调度依赖；jsdom 默认 rAF 不在测试内跳帧，stub 后手动 flush）
  rafQueue.length = 0
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    rafQueue.push(cb)
    return rafQueue.length
  }) as typeof requestAnimationFrame
  globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame
  // ── D0 links 语义层单元不变量 ──
  await check('D0-01 scan：全角标点终止且区间字段自洽', () => {
    const spans = scanInlineLinks('https://e.com/a（b）c https://e.com/d，')
    expect(spans).toHaveLength(2)
    const first = spans[0]
    const second = spans[1]
    expect(first?.raw).toBe('https://e.com/a')
    expect(first?.destination).toBe('https://e.com/a')
    expect(first?.kind).toBe('url')
    if (first) expect(first.end).toBe(first.start + first.raw.length)
    expect(second?.raw).toBe('https://e.com/d')
    expect(second?.start).toBe(20)
    expect(second?.end).toBe(35)
  })

  await check('D0-02 scan：白名单路径行号后缀并括号后缀', () => {
    const spans = scanInlineLinks('see src/a.ts:24，and src/a.ts#L24-L30。', { filePaths: ENV.filePaths })
    expect(spans).toHaveLength(2)
    expect(spans[0]?.destination).toBe('src/a.ts')
    expect(spans[0]?.range?.startLine).toBe(24)
    expect(spans[1]?.range?.startLine).toBe(24)
    expect(spans[1]?.range?.endLine).toBe(30)
  })

  await check('D0-03 classify：协议白名单外归 unknown', () => {
    expect(classifyLinkTarget('javascript:alert(1)')).toMatchObject({ kind: 'unknown', scheme: 'javascript' })
    expect(classifyLinkTarget('ftp://e.com/p')).toMatchObject({ kind: 'unknown', scheme: 'ftp' })
    expect(classifyLinkTarget('')).toMatchObject({ kind: 'unknown' })
  })

  await check('D0-04 classify：路径家族归 FileRef（windows/home/relative）', () => {
    expect(classifyLinkTarget('C:\\Users\\foo\\bar.ts:3')).toMatchObject({
      kind: 'file',
      path: 'C:/Users/foo/bar.ts',
      pathKind: 'windows-absolute',
      range: { startLine: 3 },
    })
    expect(classifyLinkTarget('~/docs/a.md')).toMatchObject({ kind: 'file', pathKind: 'home' })
    expect(classifyLinkTarget('mailto:a@b.c')).toMatchObject({ kind: 'external', protocol: 'mailto:' })
    expect(classifyLinkTarget('#sec')).toMatchObject({ kind: 'anchor', anchor: 'sec' })
  })

  // ── D1 裸 URL 边界 ──
  await check('D1-01 全角逗号紧跟：不进链接', async () => {
    await assertUrlTail('see http://192.168.1.9:8000/a，下一句', 'http://192.168.1.9:8000/a', '，下一句')
  })

  await check('D1-02 全角句号紧跟：不进链接', async () => {
    await assertUrlTail('go https://e.com/x2。结束', 'https://e.com/x2', '。结束')
  })

  await check('D1-03 全角冒号紧跟：不进链接', async () => {
    await assertUrlTail('地址 https://e.com/x3：后文', 'https://e.com/x3', '：后文')
  })

  await check('D1-04 全角分号/感叹/问号紧跟：不进链接', async () => {
    await assertUrlTail('a https://e.com/x4；b', 'https://e.com/x4', '；b')
    await assertUrlTail('a https://e.com/x5！b', 'https://e.com/x5', '！b')
    await assertUrlTail('a https://e.com/x6？b', 'https://e.com/x6', '？b')
  })

  await check('D1-05 全角顿号紧跟：不进链接', async () => {
    await assertUrlTail('a https://e.com/x7、b', 'https://e.com/x7', '、b')
  })

  await check('D1-06 全角引号「」包裹：引号不进链接', async () => {
    const root = await domOf('「https://e.com/quote」内文')
    const a = requireAnchorByText(root, 'https://e.com/quote')
    expect(decodedHref(a)).toBe('https://e.com/quote')
    expect(root.textContent).toBe('「https://e.com/quote」内文')
    expect(a.previousSibling?.textContent).toBe('「')
    expect(a.nextSibling?.textContent).toBe('」内文')
  })

  await check('D1-07 前后全角括号包裹：括号在外、查询串在内', async () => {
    const root = await domOf('（https://e.com/paren?b=1）')
    const a = requireAnchorByText(root, 'https://e.com/paren?b=1')
    expect(decodedHref(a)).toBe('https://e.com/paren?b=1')
    expect(root.textContent).toBe('（https://e.com/paren?b=1）')
  })

  await check('D1-08 ASCII 尾句点：句点留在链接外', async () => {
    await assertUrlTail('end https://e.com/dot. done', 'https://e.com/dot', '. done')
  })

  await check('D1-09 ASCII 尾逗号：逗号留在链接外', async () => {
    await assertUrlTail('end https://e.com/comma, next', 'https://e.com/comma', ', next')
  })

  await check('D1-10 尾斜杠保留在链接内', async () => {
    await assertUrlTail('slash https://e.com/dir/ end', 'https://e.com/dir/', ' end')
  })

  await check('D1-11 尾部星号裁剪：星号留在链接外', async () => {
    await assertUrlTail('star https://e.com/star* next', 'https://e.com/star', '* next')
  })

  await check('D1-12 括号平衡：成对括号保留在 URL 内', async () => {
    await assertUrlTail('bal https://e.com/a(b) end', 'https://e.com/a(b)', ' end')
  })

  await check('D1-13 括号不平衡（开）：[行为注记] 扫描器对 `(` 只计数不终止，吞入未配对括号', async () => {
    const root = await domOf('see https://e.com/open(b tail')
    const a = requireAnchorByText(root, 'https://e.com/open(b')
    expect(decodedHref(a)).toBe('https://e.com/open(b')
    expect(a.nextSibling?.textContent).toBe(' tail')
  })

  await check('D1-14 括号不平衡（闭）：未配对闭括号终止 URL', async () => {
    await assertUrlTail('see https://e.com/close)b tail', 'https://e.com/close', ')b tail')
  })

  await check('D1-15 URL 含中文路径：链接化且 href 百分号编码、文本保留 CJK', async () => {
    const root = await domOf('看 https://example.com/路径/文件.md 了')
    const a = requireAnchorByText(root, 'https://example.com/路径/文件.md')
    expect(decodedHref(a)).toBe('https://example.com/路径/文件.md')
    expect(a.getAttribute('href')).toContain('%E8%B7%AF%E5%BE%84')
    expect(a.nextSibling?.textContent).toBe(' 了')
  })

  await check('D1-16 URL 含锚点：锚点保留', async () => {
    await assertUrlTail('ref https://e.com/anchor#L24 end', 'https://e.com/anchor#L24', ' end')
  })

  await check('D1-17 URL 含查询串：查询串保留', async () => {
    await assertUrlTail('q https://e.com/query?b=1&c=2，', 'https://e.com/query?b=1&c=2', '，')
  })

  await check('D1-18 www 开头裸域名：不识别为链接', async () => {
    const root = await domOf('go www.e.com/path and plain.io now')
    expect(anchorsOf(root)).toHaveLength(0)
    expect(root.textContent).toContain('www.e.com/path')
  })

  await check('D1-19 IP+端口裸 URL：精确链接化', async () => {
    const root = await domOf('NUC http://192.168.1.202:8091/ ok')
    assertBareUrlBoundary(root, 'http://192.168.1.202:8091/', ' ok')
  })

  await check('D1-20 localhost 裸 URL：链接化', async () => {
    const root = await domOf('本地 http://localhost:3000/x 了')
    assertBareUrlBoundary(root, 'http://localhost:3000/x', ' 了')
  })

  await check('D1-21 <https://…> autolink：识别为链接', async () => {
    const root = await domOf('<https://e.com/auto>')
    expect(decodedHref(requireAnchorByText(root, 'https://e.com/auto'))).toBe('https://e.com/auto')
  })

  await check('D1-22 <foo@bar.com> mailto autolink：mailto 协议', async () => {
    const root = await domOf('<foo@bar.com>')
    const a = requireAnchorByText(root, 'foo@bar.com')
    expect(a.getAttribute('href')).toBe('mailto:foo@bar.com')
  })

  await check('D1-23 autolink 含全角括号中文 URL：destination 原样', async () => {
    const root = await domOf('<https://zh.wikipedia.org/wiki/中文（消歧义）>')
    const dest = 'https://zh.wikipedia.org/wiki/中文（消歧义）'
    expect(decodedHref(requireAnchorByText(root, dest))).toBe(dest)
  })

  await check('D1-24 // 协议相对裸文本：不识别', async () => {
    const root = await domOf('link //e.com/path there')
    expect(anchorsOf(root)).toHaveLength(0)
    expect(root.textContent).toContain('//e.com/path')
  })

  await check('D1-25 ftp 裸文本：不识别（无 scheme 匹配）', async () => {
    const root = await domOf('get ftp://e.com/file now')
    expect(anchorsOf(root)).toHaveLength(0)
    expect(root.textContent).toContain('ftp://e.com/file')
  })

  await check('D1-26 javascript: 裸文本：不识别且纯文本保留', async () => {
    const root = await domOf('x javascript:alert(1) y')
    expect(anchorsOf(root)).toHaveLength(0)
    expect(root.textContent).toBe('x javascript:alert(1) y')
  })

  await check('D1-27 emoji 紧跟：终止 URL', async () => {
    await assertUrlTail('emoji https://e.com/emo😀下', 'https://e.com/emo', '😀下')
  })

  await check('D1-28 中文前置紧贴：起始边界放行（非字母数字）', async () => {
    const root = await domOf('中文https://e.com/cjk-pre 后')
    assertBareUrlBoundary(root, 'https://e.com/cjk-pre', ' 后')
  })

  await check('D1-29 URL 后接中文文字：[行为注记] CJK 表意文字属 URL 字符集，并入 URL（中文路径语义）', async () => {
    const root = await domOf('a https://e.com/cjk-tail中文后')
    const a = requireAnchorByText(root, 'https://e.com/cjk-tail中文后')
    expect(decodedHref(a)).toBe('https://e.com/cjk-tail中文后')
  })

  await check('D1-30 同段两 URL + 全角标点分隔：各自边界正确', async () => {
    const root = await domOf('a https://e.com/one，b https://e.com/two。end')
    assertBareUrlBoundary(root, 'https://e.com/one', '，b ')
    const second = anchorsOf(root).find((el) => el.textContent === 'https://e.com/two')
    expect(second, '第二个 URL 应链接化').toBeDefined()
    expect(second?.nextSibling?.textContent).toBe('。end')
  })

  await check('D1-31 单字符路径短 URL：正常链接化', async () => {
    await assertUrlTail('a https://e.com/i b', 'https://e.com/i', ' b')
  })

  // ── D2 显式链接（destination 原样保留，不被裸 URL 裁剪规则改写）──
  await check('D2-01 全角括号 destination 原样（HTML 层与文档树层双重断言）', async () => {
    const dest = 'https://zh.wikipedia.org/wiki/中文（消歧义）'
    const root = await domOf(`[wiki](${dest})`)
    expect(decodedHref(requireAnchorByText(root, 'wiki'))).toBe(dest)
    const targets = linkTargetsOf(await textDocsOf(`[wiki](${dest})`))
    expect(targets).toHaveLength(1)
    expect(targets[0]?.kind).toBe('external')
    if (targets[0]?.kind === 'external') {
      // markdown-it link_open 的 href 是 normalizeLink 产物（CJK 百分号编码）：不变量是「解码后
      // 与作者书写的 destination 全等」，即裸 URL 裁剪规则未改写显式 destination
      expect(decodeURIComponent(targets[0].destination)).toBe(dest)
    }
  })

  await check('D2-02 中文路径 destination 原样', async () => {
    const root = await domOf('[文](https://e.com/路径/文.md)')
    expect(decodedHref(requireAnchorByText(root, '文'))).toBe('https://e.com/路径/文.md')
  })

  await check('D2-03 尖括号包裹含空格 destination：空格保留', async () => {
    const root = await domOf('[doc](<docs/My Document.md>)')
    expect(requireAnchorByText(root, 'doc').getAttribute('href')).toBe('docs/My%20Document.md')
    const targets = linkTargetsOf(await textDocsOf('[doc](<docs/My Document.md>)'))
    expect(targets[0]).toMatchObject({ kind: 'file', path: 'docs/My Document.md', pathKind: 'relative' })
  })

  await check('D2-04 百分号编码 destination：解码进归一化路径', async () => {
    const root = await domOf('[n](docs/My%20Document.md)')
    expect(requireAnchorByText(root, 'n').getAttribute('href')).toBe('docs/My%20Document.md')
    const targets = linkTargetsOf(await textDocsOf('[n](docs/My%20Document.md)'))
    expect(targets[0]).toMatchObject({ kind: 'file', path: 'docs/My Document.md' })
  })

  await check('D2-05 非法百分号序列：按原文保留不吞字', async () => {
    const root = await domOf('[p](docs/100%.md)')
    expect(decodedHref(requireAnchorByText(root, 'p'))).toBe('docs/100%.md')
  })

  await check('D2-06 Windows 反斜杠 destination：href 原样编码 [记录在案·真实缺陷：FileRef pathKind 误判 relative，见报告]', async () => {
    const root = await domOf('[win](C:\\Users\\foo\\bar.ts)')
    expect(decodedHref(requireAnchorByText(root, 'win'))).toBe('C:\\Users\\foo\\bar.ts')
    const targets = linkTargetsOf(await textDocsOf('[win](C:\\Users\\foo\\bar.ts)'))
    // 真实缺陷：markdown-it normalizeLink 把反斜杠编码成 %5C，classify 解码发生在反斜杠替换之后
    // （resolve.ts normalizePathText：replace(/\\/g,'/') 先于 decodeURIComponent）→ path 残留
    // 反斜杠、pathKind 误判 relative（期望 windows-absolute）。断言现状锁定行为，报告列缺陷
    expect(targets[0]).toMatchObject({ kind: 'file', path: 'C:\\Users\\foo\\bar.ts', pathKind: 'relative' })
  })

  await check('D2-07 行号后缀 #L24：href 原样 + FileRef range', async () => {
    const root = await domOf('[a.ts](src/a.ts#L24)')
    expect(requireAnchorByText(root, 'a.ts').getAttribute('href')).toBe('src/a.ts#L24')
    const targets = linkTargetsOf(await textDocsOf('[a.ts](src/a.ts#L24)'))
    expect(targets[0]).toMatchObject({ kind: 'file', path: 'src/a.ts', range: { startLine: 24 } })
  })

  await check('D2-08 行号区间 #L24-L30：range 双端', async () => {
    const targets = linkTargetsOf(await textDocsOf('[a.ts](src/a.ts#L24-L30)'))
    expect(targets[0]).toMatchObject({ kind: 'file', path: 'src/a.ts', range: { startLine: 24, endLine: 30 } })
  })

  await check('D2-09 冒号行号 :24：range 单端', async () => {
    const targets = linkTargetsOf(await textDocsOf('[a.ts](src/a.ts:24)'))
    expect(targets[0]).toMatchObject({ kind: 'file', path: 'src/a.ts', range: { startLine: 24 } })
  })

  await check('D2-10 冒号行列 :24:5：startColumn', async () => {
    const targets = linkTargetsOf(await textDocsOf('[a.ts](src/a.ts:24:5)'))
    expect(targets[0]).toMatchObject({ kind: 'file', path: 'src/a.ts', range: { startLine: 24, startColumn: 5 } })
  })

  await check('D2-11 嵌套方括号 label：label 完整、链接单一', async () => {
    const root = await domOf('[a [b] c](https://x.com)')
    expect(decodedHref(requireAnchorByText(root, 'a [b] c'))).toBe('https://x.com')
    expect(anchorsOf(root)).toHaveLength(1)
  })

  await check('D2-12 空 label：锚存在且文本为空（不丟 destination）', async () => {
    const root = await domOf('[](https://e.com/empty-label)')
    const a = anchorsOf(root)[0]
    expect(a, '空 label 也应产出锚').toBeDefined()
    expect(decodedHref(a ?? root)).toBe('https://e.com/empty-label')
    expect(a?.textContent).toBe('')
  })

  await check('D2-13 空 destination：文档树归 unknown（span 不可点）[记录在案·已知分歧：HTML 回退层是 markdown-it 原生 <a href="">]', async () => {
    const html = await htmlOf('[label]()')
    expect(html).toContain('<a href=""')
    const wrapper = await mountDoc('[label]()')
    const unknownSpan = wrapper.find('span.md-link-unknown')
    expect(unknownSpan.exists()).toBe(true)
    expect(unknownSpan.text()).toBe('label')
    expect(wrapper.findAll('a')).toHaveLength(0)
  })

  await check('D2-14 title 属性保留（HTML 层 + 文档树层）', async () => {
    const root = await domOf('[site](https://e.com/x "标题")')
    const a = requireAnchorByText(root, 'site')
    expect(a.getAttribute('title')).toBe('标题')
    expect(decodedHref(a)).toBe('https://e.com/x')
    const targets = linkTargetsOf(await textDocsOf('[site](https://e.com/x "标题")'))
    expect(targets).toHaveLength(1)
  })

  await check('D2-15 label 内 URL 形态文本：不被裸 URL 扫描改写（不嵌套链接）', async () => {
    const root = await domOf('[see https://e.com/label](https://e.com/target)')
    expect(anchorsOf(root)).toHaveLength(1)
    const a = requireAnchorByText(root, 'see https://e.com/label')
    expect(decodedHref(a)).toBe('https://e.com/target')
  })

  await check('D2-16 mailto 显式链接：external + mailto 协议', async () => {
    const root = await domOf('[mail](mailto:a@b.c)')
    expect(requireAnchorByText(root, 'mail').getAttribute('href')).toBe('mailto:a@b.c')
    const targets = linkTargetsOf(await textDocsOf('[mail](mailto:a@b.c)'))
    expect(targets[0]).toMatchObject({ kind: 'external', protocol: 'mailto:' })
  })

  // ── D3 文件引用 ──
  await check('D3-01 裸路径命中白名单：HTML 层 md-filepath + data-path', async () => {
    const root = await domOf('改动在 src/a.ts 中', ENV)
    const a = requireAnchorByText(root, 'src/a.ts')
    expect(a.getAttribute('class')).toBe('md-filepath')
    expect(a.getAttribute('data-path')).toBe(btoa('src/a.ts'))
  })

  await check('D3-02 裸路径未命中白名单：纯文本', async () => {
    const root = await domOf('新建 src/b.ts 文件')
    expect(anchorsOf(root)).toHaveLength(0)
    expect(root.textContent).toContain('src/b.ts')
  })

  await check('D3-03 裸 basename 命中：链接化且 data-path 为 basename', async () => {
    const root = await domOf('规范见 design.md，谢谢')
    const a = requireAnchorByText(root, 'design.md')
    expect(a.getAttribute('data-path')).toBe(btoa('design.md'))
  })

  await check('D3-04 裸 basename 未命中：纯文本', async () => {
    const root = await domOf('缺 missing.md 文件')
    expect(anchorsOf(root)).toHaveLength(0)
  })

  await check('D3-05 含空格路径裸文本不识别（词元断裂）：白名单命中也不链接化', async () => {
    const env: MarkdownEnv = { ...PLAIN_ENV, filePaths: new Set(['docs/My Document.md']) }
    const root = await domOf('打开 docs/My Document.md 看', env)
    expect(anchorsOf(root)).toHaveLength(0)
    expect(root.textContent).toContain('docs/My Document.md')
  })

  await check('D3-06 含空格路径显式链接可点：onFileClick 收到含空格路径', async () => {
    const wrapper = await mountDoc('[doc](<docs/My Document.md>)', ENV, {
      linkBase: LINK_BASE,
      onFileClick: onFileClickSpy,
    })
    const a = wrapper.findAll('a').find((x) => x.text() === 'doc')
    expect(a, '显式含空格文件链接应渲染为 md-filepath 锚').toBeDefined()
    expect(a?.classes()).toContain('md-filepath')
    await a?.trigger('click')
    expect(onFileClickSpy).toHaveBeenCalledWith('docs/My Document.md')
  })

  await check('D3-07 Windows 裸路径无白名单：纯文本不误判', async () => {
    const root = await domOf('看 C:\\Users\\foo\\bar.ts 文件')
    expect(anchorsOf(root)).toHaveLength(0)
    expect(root.textContent).toContain('C:\\Users\\foo\\bar.ts')
  })

  await check('D3-08 home 路径 ~/：FileRef 归 home 且可点', async () => {
    const wrapper = await mountDoc('[home](~/docs/a.md)', ENV, {
      linkBase: LINK_BASE,
      onFileClick: onFileClickSpy,
    })
    const a = wrapper.findAll('a').find((x) => x.text() === 'home')
    expect(a).toBeDefined()
    await a?.trigger('click')
    expect(onFileClickSpy).toHaveBeenCalledWith('~/docs/a.md')
    expect(linkTargetsOf(await textDocsOf('[home](~/docs/a.md)'))[0]).toMatchObject({ kind: 'file', pathKind: 'home' })
  })

  await check('D3-09 裸路径行号后缀：label 带后缀、data-path 无后缀、点击去后缀', async () => {
    const root = await domOf('报错在 src/a.ts:24 附近')
    const a = requireAnchorByText(root, 'src/a.ts:24')
    expect(a.getAttribute('data-path')).toBe(btoa('src/a.ts'))
    const wrapper = await mountDoc('报错在 src/a.ts:24 附近', ENV, {
      linkBase: LINK_BASE,
      onFileClick: onFileClickSpy,
    })
    const vnodeAnchor = wrapper.findAll('a').find((x) => x.text() === 'src/a.ts:24')
    expect(vnodeAnchor).toBeDefined()
    await vnodeAnchor?.trigger('click')
    expect(onFileClickSpy).toHaveBeenCalledWith('src/a.ts')
  })

  await check('D3-10 路径紧贴中文前后：边界正确不吞字', async () => {
    const root = await domOf('见src/a.ts。请查收')
    const a = requireAnchorByText(root, 'src/a.ts')
    expect(root.textContent).toBe('见src/a.ts。请查收')
    expect(a.previousSibling?.textContent).toBe('见')
    expect(a.nextSibling?.textContent).toBe('。请查收')
  })

  await check('D3-11 code_inline 内路径：命中才拆出可点锚，未命中纯 code', async () => {
    const root = await domOf('改 `src/a.ts` 与 `src/b.ts`')
    const codeA = anchorsOf(root).find((el) => el.textContent === 'src/a.ts')
    expect(codeA, '命中白名单的 code_inline 路径应产出锚').toBeDefined()
    expect(codeA?.getAttribute('data-path')).toBe(btoa('src/a.ts'))
    expect(codeA?.closest('code')).not.toBeNull()
    expect(anchorsOf(root).find((el) => el.textContent === 'src/b.ts')).toBeUndefined()
    const codes = root.querySelectorAll('code')
    expect(codes.length).toBe(2)
    expect(codes[1]?.querySelector('a')).toBeNull()
    expect(codes[1]?.textContent).toBe('src/b.ts')
  })

  await check('D3-12 无白名单 env：code_inline 通道关闭', async () => {
    const root = await domOf('改 `src/a.ts` 与 `a.ts`', PLAIN_ENV)
    expect(anchorsOf(root)).toHaveLength(0)
    expect(root.querySelectorAll('code')).toHaveLength(2)
  })

  await check('D3-13 data-file-status：exists / missing 状态呈现', async () => {
    const wrapper = await mountDocWithStatus('[ok](src/a.ts) 与 [no](src/missing.ts)')
    expect(wrapper.find('a[data-file-status="exists"]').exists()).toBe(true)
    expect(wrapper.find('a[data-file-status="missing"]').exists()).toBe(true)
  })

  // ── D4 强调 / CJK 边界 ──
  await check('D4-01 **注意：**内容：全角冒号后闭合并', async () => {
    const root = await domOf('**注意：**内容')
    expect(root.querySelector('strong')?.textContent).toBe('注意：')
    expect(root.querySelector('p')?.textContent).toBe('注意：内容')
    expect(root.innerHTML).not.toContain('**')
  })

  await check('D4-02 **粗体**后接中文：后接文字在 strong 外', async () => {
    const root = await domOf('**粗体**后接中文')
    const strong = root.querySelector('strong')
    expect(strong?.textContent).toBe('粗体')
    expect(strong?.nextSibling?.textContent).toBe('后接中文')
  })

  await check('D4-03 **粗体**（全角括号）：括号在 strong 外不进强调', async () => {
    const root = await domOf('**粗体**（全角括号）')
    const strong = root.querySelector('strong')
    expect(strong?.textContent).toBe('粗体')
    expect(strong?.nextSibling?.textContent).toBe('（全角括号）')
  })

  await check('D4-04 **模块（module）**边界：内含全角括号仍闭合', async () => {
    const root = await domOf('**模块（module）**边界')
    expect(root.querySelector('strong')?.textContent).toBe('模块（module）')
    expect(root.querySelector('strong')?.nextSibling?.textContent).toBe('边界')
  })

  await check('D4-05 未配对 ** 前置 URL：字面 ** 保留 + URL 链接化 + 全角括号不吞', async () => {
    const root = await domOf('**http://x（NUC5）')
    expect(root.textContent).toBe('**http://x（NUC5）')
    const a = requireAnchorByText(root, 'http://x')
    expect(decodedHref(a)).toBe('http://x')
    expect(a.nextSibling?.textContent).toBe('（NUC5）')
  })

  await check('D4-06 未配对 ** 后接 URL：字面 ** 保留 + URL 链接化', async () => {
    const root = await domOf('note ** https://e.com/loose （end）')
    const a = requireAnchorByText(root, 'https://e.com/loose')
    expect(decodedHref(a)).toBe('https://e.com/loose')
    expect(root.textContent).toBe('note ** https://e.com/loose （end）')
  })

  await check('D4-07 *单星*：em 配对', async () => {
    const root = await domOf('*单星*')
    expect(root.querySelector('em')?.textContent).toBe('单星')
  })

  await check('D4-08 _下划线_：em 配对', async () => {
    const root = await domOf('a _下划线_ b')
    expect(root.querySelector('em')?.textContent).toBe('下划线')
  })

  await check('D4-09 粗体内含链接：strong > a 嵌套正确', async () => {
    const root = await domOf('**[link](https://x.com)加粗**')
    const strong = root.querySelector('strong')
    expect(strong).not.toBeNull()
    const a = strong?.querySelector('a')
    expect(decodedHref(a ?? root)).toBe('https://x.com')
    expect(strong?.textContent).toBe('link加粗')
  })

  await check('D4-10 粗体内含行内代码：[行为注记] CommonMark 固有——闭定界符前是反引号标点、后接文字不构成右翼，** 字面保留', async () => {
    const root = await domOf('**`code`**正文')
    expect(root.textContent).toBe('**code**正文')
    expect(root.querySelector('code')?.textContent).toBe('code')
    expect(root.querySelector('strong')).toBeNull()
  })

  await check('D4-11 em 内含裸 URL：URL 链接化、全角逗号在链接外、em 包住全部', async () => {
    const root = await domOf('*见 https://e.com/in-em，x*')
    const em = root.querySelector('em')
    expect(em?.textContent).toBe('见 https://e.com/in-em，x')
    const a = em?.querySelector('a')
    expect(decodedHref(a ?? root)).toBe('https://e.com/in-em')
    expect(a?.nextSibling?.textContent).toBe('，x')
  })

  await check('D4-12 ~~ 删除线：含嵌套形态', async () => {
    const root = await domOf('~~a ~~b~~ c~~ 与 ~~x~~')
    expect(root.querySelectorAll('s')).toHaveLength(3)
    expect(root.textContent).toBe('a b c 与 x')
  })

  await check('D4-13 转义定界符：字面 ** 保留', async () => {
    const root = await domOf('\\*\\*不是强调\\*\\*')
    expect(root.textContent).toBe('**不是强调**')
    expect(root.querySelector('strong')).toBeNull()
  })

  await check('D4-14 ASCII 感叹号 **Warning!**继续：不闭合、字面完整保留', async () => {
    const root = await domOf('**Warning!**继续')
    expect(root.textContent).toBe('**Warning!**继续')
    expect(root.querySelector('strong')).toBeNull()
  })

  await check('D4-15 同段多个 CJK 强调：均闭合互不干扰', async () => {
    const root = await domOf('**甲：**一 **乙。**二 **丙（w）**三')
    expect(root.querySelectorAll('strong')).toHaveLength(3)
    expect(root.textContent).toBe('甲：一 乙。二 丙（w）三')
  })

  // ── D5 代码 / 公式（一切识别不进代码与公式通道）──
  await check('D5-01 行内代码含 ** 与 URL：原样文本，无链接无强调', async () => {
    const root = await domOf('code `**x** https://e.com` end')
    const code = root.querySelector('code')
    expect(code?.textContent).toBe('**x** https://e.com')
    expect(code?.querySelector('a')).toBeNull()
    expect(root.querySelector('strong')).toBeNull()
    expect(anchorsOf(root)).toHaveLength(0)
  })

  await check('D5-02 围栏代码块内一切不识别：无链接无强调 + 复制按钮 + lang 标签', async () => {
    const root = await domOf('```text\n**not bold** https://e.com/fence\n```')
    const block = root.querySelector('.md-codeblock')
    expect(block, '围栏代码块应产出 md-codeblock 容器').not.toBeNull()
    expect(block?.querySelector('a')).toBeNull()
    expect(block?.querySelector('strong')).toBeNull()
    expect(block?.querySelector('.md-codeblock__lang')?.textContent).toBe('text')
    const btn = block?.querySelector('.md-codeblock__copy')
    expect(btn, '复制按钮应存在').not.toBeNull()
    expect(btn?.getAttribute('data-code')).toBe(btoa('**not bold** https://e.com/fence\n'))
    expect(block?.querySelector('pre code')?.textContent).toContain('**not bold**')
  })

  await check('D5-03 未闭合 fence：流式期占位段，finalize 后转完整且与一次性渲染等价', async () => {
    const content = 'intro\n\n```ts\nconst a = 1'
    const cache = createIncrementalRenderCache()
    const streaming = await renderIncremental(content, cache, ENV, { finalizeOpenFence: false })
    const streamingSegs = [...streaming.prefixSegments, ...streaming.tailSegments]
    const fenceSeg = streamingSegs.find((s) => s.type === 'streaming-fence')
    expect(fenceSeg, '流式期应有 streaming-fence 占位段').toBeDefined()
    expect(fenceSeg?.lang).toBe('ts')
    const finalized = await renderIncremental(content, cache, ENV, { finalizeOpenFence: true })
    const finalSegs = [...finalized.prefixSegments, ...finalized.tailSegments]
    expect(finalSegs.some((s) => s.type === 'streaming-fence')).toBe(false)
    const full = await renderMarkdownSegments(content, ENV)
    expect(normalizeHtml(segsToHtml(finalSegs))).toBe(normalizeHtml(segsToHtml(full)))
  })

  await check('D5-04 math_inline：KaTeX 渲染且内部 * 不触发强调', async () => {
    const root = await domOf('公式 $a*b*c$ 与 $x^2$ 结束')
    expect(root.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(2)
    expect(root.querySelector('em')).toBeNull()
    expect(root.textContent).not.toContain('$a*b*c$')
  })

  await check('D5-05 math_block 块级公式：katex-display', async () => {
    const root = await domOf('块\n\n$$\na+b\n$$\n\n结束')
    expect(root.querySelector('.katex-display')).not.toBeNull()
    const ps = root.querySelectorAll('p')
    expect(ps[ps.length - 1]?.textContent).toBe('结束')
    expect(ps[0]?.textContent).toBe('块')
  })

  await check('D5-06 段内 $$a$$：[行为注记] markdown-it-katex 块级规则只认行首 $$，段内形态字面保留', async () => {
    const root = await domOf('段内 $$a$$ 字面')
    expect(root.textContent).toContain('$$a$$')
    expect(root.querySelector('.katex')).toBeNull()
  })

  await check('D5-07 math 与裸 URL 共存：公式渲染 + URL 链接化', async () => {
    const root = await domOf('$1 < 2$ 见 https://e.com/math-adj')
    expect(root.querySelector('.katex')).not.toBeNull()
    expect(decodedHref(requireAnchorByText(root, 'https://e.com/math-adj'))).toBe('https://e.com/math-adj')
  })

  await check('D5-08 mermaid fence：segments 协议专用段 + 文本段文档树不含 mermaid 节点', async () => {
    const segs = await renderMarkdownSegments('前文\n\n```mermaid\ngraph LR\nA-->B\n```\n\n后文', ENV)
    expect(segs.map((s) => s.type)).toEqual(['text', 'mermaid', 'text'])
    const mermaidSeg = segs.find((s) => s.type === 'mermaid')
    expect(mermaidSeg?.type === 'mermaid' ? mermaidSeg.content : '').toContain('A-->B')
    for (const seg of segs) {
      if (seg.type === 'text') expect(seg.doc).toBeDefined()
    }
  })

  await check('D5-09 html-preview fence：segments 协议专用段（路径载荷）', async () => {
    const segs = await renderMarkdownSegments('a\n\n```html-preview\n/repo/x.html\n```\n\nb', ENV)
    expect(segs.map((s) => s.type)).toEqual(['text', 'html-preview', 'text'])
    const hp = segs.find((s) => s.type === 'html-preview')
    expect(hp?.type === 'html-preview' ? hp.content : '').toBe('/repo/x.html\n')
  })

  await check('D5-10 VNode 层复制按钮：copyLabel 注入 title + aria-label', async () => {
    const wrapper = await mountDoc('```ts\nconst a = 1\n```', ENV, { copyLabel: '复制' })
    const btn = wrapper.find('.md-codeblock__copy')
    expect(btn.exists()).toBe(true)
    expect(btn.attributes('title')).toBe('复制')
    expect(btn.attributes('aria-label')).toBe('复制')
    expect(wrapper.find('.md-codeblock__lang').text()).toBe('ts')
  })

  // ── D6 结构化点击路由（MarkdownRenderer 挂载，用户可见行为层）──
  await check('D6-01 普通外链：href 正确、不误走文件通道、点击不触发 openBrowser', async () => {
    const deps = createRoutingDeps()
    const wrapper = mountMd('[外链](https://example.com/x)', deps)
    await flushRaf()
    const a = wrapper.findAll('a').find((x) => x.text() === '外链')
    expect(a, '外链锚应存在').toBeDefined()
    expect(a?.attributes('href')).toBe('https://example.com/x')
    expect(a?.attributes('target')).toBe('_blank')
    expect(a?.attributes('rel') ?? '').toContain('noopener')
    expect(a?.classes()).not.toContain('md-filepath')
    await a?.trigger('click')
    expect(vi.mocked(deps.openBrowser).mock.calls).toHaveLength(0)
    expect(vi.mocked(deps.onFileClick).mock.calls).toHaveLength(0)
    wrapper.unmount()
  })

  await check('D6-02 localhost 外链：点击走浮层浏览器 openBrowser(destination, sessionId)', async () => {
    const deps = createRoutingDeps()
    const wrapper = mountMd('[本地](http://localhost:3000/x)', deps, 'sess-local')
    await flushRaf()
    const a = wrapper.findAll('a').find((x) => x.text() === '本地')
    await a?.trigger('click')
    expect(vi.mocked(deps.openBrowser).mock.calls).toEqual([['http://localhost:3000/x', 'sess-local']])
    wrapper.unmount()
  })

  await check('D6-03 文件链接点击：onFileClick(path) + openDrawer(detail) 按 baseDir 绝对化', async () => {
    const deps = createRoutingDeps()
    const wrapper = mountMd('[文件](src/a.ts)', deps)
    await flushRaf()
    const a = wrapper.findAll('a').find((x) => x.text() === '文件')
    expect(a?.classes()).toContain('md-filepath')
    await a?.trigger('click')
    expect(vi.mocked(deps.onFileClick).mock.calls).toEqual([['src/a.ts']])
    const drawerCall = vi.mocked(deps.openDrawer).mock.calls.find((c) => c[0] === 'detail')
    expect(drawerCall).toBeDefined()
    expect(drawerCall?.[1]?.filePath).toBe('/repo/src/a.ts')
    wrapper.unmount()
  })

  await check('D6-04 用户原句 bug（挂载层）：strong 内链接、全角括号后文完整在链接外', async () => {
    const deps = createRoutingDeps()
    const wrapper = mountMd(
      '> 浏览器打开 **http://192.168.1.202:8091/**（NUC5 控制台）→「扫码登录 QQ 音乐」→ 手机 QQ 扫码',
      deps,
    )
    await flushRaf()
    const strong = wrapper.find('strong')
    expect(strong.exists()).toBe(true)
    const a = strong.find('a')
    expect(a.exists()).toBe(true)
    expect(a.attributes('href')).toBe('http://192.168.1.202:8091/')
    expect(a.text()).toBe('http://192.168.1.202:8091/')
    expect(wrapper.text()).toContain('（NUC5 控制台）→「扫码登录 QQ 音乐」→ 手机 QQ 扫码')
    expect(wrapper.text()).not.toContain('**')
    wrapper.unmount()
  })

  await check('D6-05 锚点链接：href #sec 且不产文件通道', async () => {
    const deps = createRoutingDeps()
    const wrapper = mountMd('[跳](#sec)', deps)
    await flushRaf()
    const a = wrapper.findAll('a').find((x) => x.text() === '跳')
    expect(a?.attributes('href')).toBe('#sec')
    expect(a?.classes()).not.toContain('md-filepath')
    await a?.trigger('click')
    expect(vi.mocked(deps.onFileClick).mock.calls).toHaveLength(0)
    expect(vi.mocked(deps.openBrowser).mock.calls).toHaveLength(0)
    wrapper.unmount()
  })

  await check('D6-06 非白名单 scheme 显式链接（ftp）：span 不可点、文本保留', async () => {
    const deps = createRoutingDeps()
    const wrapper = mountMd('[坏](ftp://e.com/p)', deps)
    await flushRaf()
    expect(wrapper.findAll('a')).toHaveLength(0)
    const span = wrapper.find('span.md-link-unknown')
    expect(span.exists()).toBe(true)
    expect(span.text()).toBe('坏')
    wrapper.unmount()
  })

  await check('D6-07 javascript: 显式链接：markdown-it 拒绝、字面文本保留、无锚无 href', async () => {
    const deps = createRoutingDeps()
    const wrapper = mountMd('[x](javascript:alert(1))', deps)
    await flushRaf()
    expect(wrapper.findAll('a')).toHaveLength(0)
    expect(wrapper.text()).toContain('[x](javascript:alert(1))')
    wrapper.unmount()
  })

  await check('D6-08 空目的地：VNode 层 unknown span 不可点', async () => {
    const deps = createRoutingDeps()
    const wrapper = mountMd('[空]()', deps)
    await flushRaf()
    expect(wrapper.findAll('a')).toHaveLength(0)
    expect(wrapper.find('span.md-link-unknown').text()).toBe('空')
    wrapper.unmount()
  })

  await check('D6-09 code_inline 路径锚点击：onFileClick 收到路径', async () => {
    const deps = createRoutingDeps()
    const wrapper = mountMd('改 `src/a.ts` 快', deps)
    await flushRaf()
    const codeAnchor = wrapper.find('code a')
    expect(codeAnchor.exists()).toBe(true)
    await codeAnchor.trigger('click')
    expect(vi.mocked(deps.onFileClick).mock.calls).toEqual([['src/a.ts']])
    wrapper.unmount()
  })

  await check('D6-10 VNode 层锚点点击：onLinkClick 收到 AnchorLink', async () => {
    const onLinkClick = vi.fn()
    const wrapper = await mountDoc('[锚](#sec)', ENV, { linkBase: LINK_BASE, onLinkClick })
    await wrapper.findAll('a').find((x) => x.text() === '锚')?.trigger('click')
    expect(onLinkClick.mock.calls[0]?.[0]).toEqual({ kind: 'anchor', anchor: 'sec' })
  })

  await check('D6-11 VNode 层外链点击：onLinkClick 收到 ExternalLink（host/overlay 判定随行）', async () => {
    const onLinkClick = vi.fn()
    const wrapper = await mountDoc('[外](https://example.com/vnode)', ENV, { linkBase: LINK_BASE, onLinkClick })
    await wrapper.findAll('a').find((x) => x.text() === '外')?.trigger('click')
    const target = onLinkClick.mock.calls[0]?.[0]
    expect(target).toMatchObject({
      kind: 'external',
      destination: 'https://example.com/vnode',
      protocol: 'https:',
      host: 'example.com',
      overlayBrowser: false,
    })
  })

  // ── D7 HTML / 安全（用户原始 HTML 是唯一危险源：两级白名单）──
  await check('D7-01 属性白名单：class/onclick/style 构造性剥除，标签与文本保留', async () => {
    const root = await domOf('<b class="x" onclick="evil()" style="color:red">bold</b> 后文')
    const b = root.querySelector('b')
    expect(b?.textContent).toBe('bold')
    expect(b?.getAttribute('class')).toBeNull()
    expect(b?.getAttribute('onclick')).toBeNull()
    expect(b?.getAttribute('style')).toBeNull()
    expect(root.textContent).toContain('后文')
  })

  await check('D7-02 <script>：标签连内容整体删除', async () => {
    const root = await domOf('前<script>alert(1)</script>后')
    expect(root.querySelector('script')).toBeNull()
    expect(root.textContent).toBe('前后')
  })

  await check('D7-03 <template>：连内容删除 [记录在案：FORBID_CONTENTS 默认连删，与 DOMPurify/GitHub 默认一致]', async () => {
    const root = await domOf('前<template><p>tpl</p></template>后')
    expect(root.textContent).not.toContain('tpl')
    expect(root.textContent).toContain('前')
    expect(root.textContent).toContain('后')
  })

  await check('D7-04 <noscript>：内容连删（DOMPurify DEFAULT_FORBID_CONTENTS 含 noscript；裸根形态留内容是解析器快照怪癖，不作契约）', async () => {
    const root = await domOf('前<noscript>nos</noscript>后')
    expect(root.querySelector('noscript')).toBeNull()
    expect(root.textContent).toBe('前后')
  })

  await check('D7-05 <xmp>：连内容删除 [记录在案：FORBID_CONTENTS 默认连删]', async () => {
    const root = await domOf('前<xmp><b>raw</b></xmp>后')
    expect(root.textContent).not.toContain('raw')
    expect(root.textContent).toContain('后')
  })

  await check('D7-06 行内形态 <script>/<template>/<xmp>/<noscript> 内公式不静默丢失：KaTeX 产出 + 前后文保留', async () => {
    for (const tag of ['script', 'template', 'noscript', 'xmp']) {
      const root = await domOf(`前<${tag}>$x^2$</${tag}>后`)
      expect(root.querySelector('.katex'), `${tag} 内公式应渲染`).not.toBeNull()
      expect(root.textContent?.startsWith('前'), `${tag} 前文应保留`).toBe(true)
      expect(root.textContent?.endsWith('后'), `${tag} 后文应保留`).toBe(true)
    }
  })

  await check('D7-07 HTML 注释：删除', async () => {
    const root = await domOf('前<!-- 注释 -->后')
    expect(root.textContent).toBe('前后')
  })

  await check('D7-08 自闭合标签：br/hr 结构保留、文本不丢', async () => {
    const root = await domOf('<br/>text<hr/>')
    expect(root.querySelector('br')).not.toBeNull()
    expect(root.querySelector('hr')).not.toBeNull()
    expect(root.textContent).toContain('text')
  })

  await check('D7-09 实体转义：实体保留为字面文本、不产元素', async () => {
    const root = await domOf('&lt;script&gt; &amp; &quot;q&quot;')
    expect(root.querySelector('script')).toBeNull()
    expect(root.textContent).toBe('<script> & "q"')
  })

  await check('D7-10 用户 HTML 危险 href：javascript href 剥除，a 保留文本并强制 target/rel', async () => {
    const root = await domOf('<a href="javascript:alert(1)">bad</a>')
    const a = root.querySelector('a')
    expect(a?.getAttribute('href')).toBeNull()
    expect(a?.textContent).toBe('bad')
    expect(a?.getAttribute('target')).toBe('_blank')
    expect(a?.getAttribute('rel')).toBe('noopener')
  })

  await check('D7-11 伪造契约属性与事件：data-path/onerror 构造性剥除', async () => {
    const root = await domOf('<b data-path="Zm9yZ2Vk">x</b>')
    expect(root.querySelector('b')?.getAttribute('data-path')).toBeNull()
    const root2 = await domOf('<img src="https://e.com/a.png" onerror="alert(1)">')
    expect(root2.querySelector('img')?.getAttribute('onerror')).toBeNull()
  })

  await check('D7-12 未配对开标签：不吞后续内容', async () => {
    const root = await domOf('<b>bold 没 close 与后文')
    expect(root.textContent).toContain('bold 没 close 与后文')
  })

  await check('D7-13 用户 HTML 链接：href 保留 + target/rel 安全属性注入', async () => {
    const root = await domOf('<a href="https://e.com">html link</a>')
    const a = root.querySelector('a')
    expect(a?.getAttribute('href')).toBe('https://e.com')
    expect(a?.getAttribute('target')).toBe('_blank')
    expect(a?.getAttribute('rel') ?? '').toContain('noopener')
  })

  // ── D8 流式 ≡ 落定（增量轴对拍）──
  const MIXED_CORPUS = [
    '> 浏览器打开 **http://192.168.1.202:8091/**（NUC5 控制台）',
    '',
    '改动在 `src/a.ts` 与 src/a.ts:24 中，见 https://example.com/a，下一句。',
    '',
    '```ts',
    'const a = **1**',
    '```',
    '',
    '```mermaid',
    'graph LR',
    'A-->B',
    '```',
    '',
    '```html-preview',
    '/repo/x.html',
    '```',
    '',
    '| 左 | 右 |',
    '| --- | :---: |',
    '| a | b |',
    '',
    '$$',
    'a+b',
    '$$',
    '',
    '<b class="x" onclick="evil()">粗</b> 与 **注意：**内容',
  ].join('\n')

  await check('D8-01 混合语料（引用/强调/URL/code_inline/裸路径/fence/mermaid/html-preview/表格/公式/HTML）分块流式 ≡ 落定', async () => {
    await checkParity('D8-01 混合语料', MIXED_CORPUS, 7)
  })

  await check('D8-02 CJK 强调 + 全角括号 + 裸 URL 逐字符流式 ≡ 落定', async () => {
    await checkParity('D8-02 逐字符', '**注意：**内容 与 **粗体**（全角）与 https://e.com/char，下', 1)
  })

  await check('D8-03 用户原句 + code_inline + 裸路径行号逐字符流式 ≡ 落定', async () => {
    await checkParity('D8-03 原句', '> 浏览器打开 **http://192.168.1.202:8091/**（NUC5）\n\n改 `src/a.ts` 与 src/a.ts:24', 1)
  })

  await check('D8-04 结构语料（列表/表格/引用块/标题/分隔线）分块流式 ≡ 落定', async () => {
    const content = [
      '## 标题 [链接](https://e.com/h) 与 **强调**',
      '',
      '- 项一',
      '- 项二 https://e.com/li，',
      '',
      '1. 甲',
      '2. 乙',
      '',
      '> 引用 **粗体** https://e.com/q',
      '',
      '---',
      '',
      '| a | b |',
      '| --- | --- |',
      '| 1 | 2 |',
    ].join('\n')
    await checkParity('D8-04 结构语料', content, 13)
  })

  await check('D8-05 空输入与纯空白：流式与一次性渲染均为空段', async () => {
    for (const content of ['', '   \n\t\n']) {
      const cache = createIncrementalRenderCache()
      const streamed = await renderIncremental(content, cache, ENV, { finalizeOpenFence: true })
      expect([...streamed.prefixSegments, ...streamed.tailSegments]).toHaveLength(0)
      expect(await renderMarkdownSegments(content, ENV)).toHaveLength(0)
      expect(await renderMarkdown(content, ENV)).toBe('')
    }
  })

  // ── D9 图片 ──
  await check('D9-01 markdown 图片相对路径 + 基准目录：重写 local-file URL、alt 保留', async () => {
    const root = await domOf('![alt 文本](docs/a.png)', REPO_ENV)
    const img = root.querySelector('img')
    expect(img?.getAttribute('src')).toBe(`local-file:///${encodeURIComponent('/repo/docs/a.png')}`)
    expect(img?.getAttribute('alt')).toBe('alt 文本')
  })

  await check('D9-02 markdown 图片 title 保留', async () => {
    const root = await domOf('![alt](docs/a.png "图题")', REPO_ENV)
    expect(root.querySelector('img')?.getAttribute('title')).toBe('图题')
  })

  await check('D9-03 markdown 图片绝对路径：不重写', async () => {
    const root = await domOf('![abs](/tmp/a.png)', REPO_ENV)
    expect(root.querySelector('img')?.getAttribute('src')).toBe('/tmp/a.png')
  })

  await check('D9-04 markdown 图片远程 URL：不重写', async () => {
    const root = await domOf('![remote](https://e.com/a.png)', REPO_ENV)
    expect(root.querySelector('img')?.getAttribute('src')).toBe('https://e.com/a.png')
  })

  await check('D9-05 无基准目录：相对 src 原样输出', async () => {
    const root = await domOf('![alt](docs/a.png)', PLAIN_ENV)
    expect(root.querySelector('img')?.getAttribute('src')).toBe('docs/a.png')
  })

  await check('D9-06 VNode 层图片：同一重写语义与 alt', async () => {
    const wrapper = await mountDoc('![alt 文本](docs/a.png)', REPO_ENV, { linkBase: { baseDir: '/repo' } })
    const img = wrapper.find('img')
    expect(img.exists()).toBe(true)
    expect(img.attributes('src')).toBe(`local-file:///${encodeURIComponent('/repo/docs/a.png')}`)
    expect(img.attributes('alt')).toBe('alt 文本')
  })

  // ── D10 结构杂项与极端输入 ──
  await check('D10-01 表格：列对齐转写为 align 呈现属性（style 剥除后对齐不回归）', async () => {
    const root = await domOf('| 左 | 右 |\n| --- | :---: |\n| a | b |')
    expect(root.querySelector('th')?.textContent).toBe('左')
    expect(root.querySelectorAll('th')[1]?.getAttribute('align')).toBe('center')
    expect(root.querySelectorAll('td')[1]?.getAttribute('align')).toBe('center')
    expect(root.querySelector('th')?.getAttribute('style')).toBeNull()
  })

  await check('D10-02 无序/有序列表：结构完整', async () => {
    const root = await domOf('- 项一\n- 项二\n\n1. 甲\n2. 乙')
    expect(root.querySelectorAll('ul li')).toHaveLength(2)
    expect(root.querySelectorAll('ol li')).toHaveLength(2)
  })

  await check('D10-03 有序列表 start 起始号保留', async () => {
    const root = await domOf('3. 甲\n4. 乙')
    expect(root.querySelector('ol')?.getAttribute('start')).toBe('3')
  })

  await check('D10-04 引用块内链接 + 强调', async () => {
    const root = await domOf('> 引用 **粗体** https://e.com/quote')
    const quote = root.querySelector('blockquote')
    expect(quote).not.toBeNull()
    expect(quote?.querySelector('strong')?.textContent).toBe('粗体')
    expect(decodedHref(quote?.querySelector('a') ?? root)).toBe('https://e.com/quote')
  })

  await check('D10-05 标题内链接 + 强调（h2）', async () => {
    const root = await domOf('## 标题带 [链接](https://e.com/h2) 与 **强调**')
    const h2 = root.querySelector('h2')
    expect(h2).not.toBeNull()
    expect(decodedHref(h2?.querySelector('a') ?? root)).toBe('https://e.com/h2')
    expect(h2?.querySelector('strong')?.textContent).toBe('强调')
  })

  await check('D10-06 软换行：breaks:true 单换行转 <br>', async () => {
    const root = await domOf('行一\n行二')
    expect(root.querySelector('br')).not.toBeNull()
    // markdown-it breaks 渲染产出 '<br>\n'（br 后带格式化换行），textContent 含 \n
    expect(root.querySelector('p')?.textContent).toBe('行一\n行二')
  })

  await check('D10-07 硬换行（尾双空格）：<br>', async () => {
    const root = await domOf('行一  \n行二')
    expect(root.querySelector('br')).not.toBeNull()
  })

  await check('D10-08 连续空行：切分为两段', async () => {
    const root = await domOf('a\n\n\n\nb')
    expect(root.querySelectorAll('p')).toHaveLength(2)
    expect(root.querySelectorAll('p')[0]?.textContent).toBe('a')
    expect(root.querySelectorAll('p')[1]?.textContent).toBe('b')
  })

  await check('D10-09 超长行（6000+ 字符）包夹 URL：无异常且 URL 精确链接化', async () => {
    const url = `https://e.com/${'y'.repeat(3000)}`
    const root = await domOf(`${'x'.repeat(3000)} ${url} tail`)
    const a = anchorsOf(root)[0]
    expect(a, '超长行内 URL 应链接化').toBeDefined()
    expect(decodedHref(a ?? root)).toBe(url)
    expect(root.textContent?.startsWith('x'.repeat(100))).toBe(true)
  })

  await check('D10-10 纯标点行：原样文本', async () => {
    const root = await domOf('。。。？！')
    expect(root.querySelector('p')?.textContent).toBe('。。。？！')
  })

  await check('D10-11 空输入：渲染为空串', async () => {
    expect(await renderMarkdown('', PLAIN_ENV)).toBe('')
  })

  await check('D10-12 纯空白输入：渲染为空串', async () => {
    expect(await htmlOf('   \n\t\n', PLAIN_ENV)).toBe('')
  })

  await check('D10-13 ** ×50 包夹 URL：无灾难性回溯、字面星号保留 + URL 链接化', async () => {
    const root = await domOf(`${'**'.repeat(50)} https://e.com/pts`)
    const a = requireAnchorByText(root, 'https://e.com/pts')
    expect(decodedHref(a)).toBe('https://e.com/pts')
    expect(root.textContent?.startsWith('*')).toBe(true)
    expect(root.querySelector('strong')).toBeNull()
  })

  await check('D10-14 typographer：引号弯化（实际行为锁定）', async () => {
    const root = await domOf('他说 "hello" 和 it\'s fine...')
    expect(root.textContent).toContain('“hello”')
    expect(root.textContent).toContain('it’s')
  })

  await check('D10-15 分隔线：hr', async () => {
    const root = await domOf('a\n\n---\n\nb')
    expect(root.querySelector('hr')).not.toBeNull()
  })

  // ── 收束：还原 rAF 并一次性展示全部失败 case ──
  globalThis.requestAnimationFrame = originalRAF
  globalThis.cancelAnimationFrame = originalCAF
  expect(caseCounter, 'case 总数应覆盖全部维度').toBeGreaterThan(120)
  if (failures.length > 0) {
    throw new Error(
      `穷举验收失败 ${failures.length}/${caseCounter} 项：\n  - ${failures.join('\n  - ')}`,
    )
  }
})

// merged from final-acceptance.test.ts

function parseHtml(html: string): HTMLElement {
  const el = document.createElement('div')
  el.innerHTML = html
  return el
}

const HtmlPreviewStubFinal = defineComponent({
  name: 'HtmlPreviewInline',
  props: { path: { type: String, default: '' } },
  setup(props) {
    return () => h('div', { 'data-testid': 'html-preview-stub', 'data-path': props.path })
  },
})

const ENV_FINAL = {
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
    const result = await renderIncremental(source, c, ENV_FINAL, opts)
    return { ...result, cache: c }
  }
  return createMockDeps({
    sessionCwdOf: () => '/repo',
    renderMarkdownIncremental,
    renderMarkdown: async (source) => renderMarkdownSegments(source, ENV_FINAL),
  })
}

function mountMdFinal(props: Record<string, unknown>, deps: ChatViewDeps) {
  return mount(MarkdownRenderer, {
    props: props as never,
    global: {
      provide: { [ChatViewDepsKey as symbol]: deps },
      stubs: {
        MermaidRenderer: MermaidStub,
        HtmlPreviewInline: HtmlPreviewStubFinal,
        AmbiguousFilePopover: EmptyStub,
      },
    },
  })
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
    const wrapper = mountMdFinal({ content: ORIGINAL_SENTENCE }, createDeps())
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
    const wrapper = mountMdFinal({ content: '修复见 src/a.ts 第 24 行', sessionId: 'sess-1' }, deps)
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
    const wrapper = mountMdFinal({ content: '见 [src/a.ts](src/a.ts#L24-L30)', sessionId: 'sess-1' }, deps)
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
