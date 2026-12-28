// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { MarkdownSegment } from '../../markdown-types'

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

beforeEach(() => {
  fakeCodeToHtml.mockClear()
})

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
