/**
 * streaming-fence-tail（thinking-liveness 后续「机制 1」）：流式期未闭合代码块的尾部视窗纯函数。
 * 契约：取 content 尾部最多 maxLines 行；不足则全量、omitted=0；maxLines ≤ 0 不呈现任何行。
 */
import { describe, expect, it } from 'vitest'
import { MAX_STREAM_LINES, streamTailView } from '../streaming-fence-tail'

const lines = (n: number): string => Array.from({ length: n }, (_, i) => `l${i + 1}`).join('\n')

describe('streamTailView', () => {
  it('空串 / 不足上限 → 全量呈现，omitted = 0', () => {
    expect(streamTailView('', 10)).toEqual({ text: '', omitted: 0 })
    expect(streamTailView('l1\nl2\nl3', 10)).toEqual({ text: 'l1\nl2\nl3', omitted: 0 })
    expect(streamTailView('l1\nl2\nl3', 3)).toEqual({ text: 'l1\nl2\nl3', omitted: 0 })
  })

  it('恰好超一行 → 只省略首行（omitted = 1），视窗从行首起', () => {
    expect(streamTailView('l1\nl2\nl3', 2)).toEqual({ text: 'l2\nl3', omitted: 1 })
    expect(streamTailView('l1\nl2\nl3', 1)).toEqual({ text: 'l3', omitted: 2 })
  })

  it('长代码：视窗 = 最后 maxLines 行（每帧 layout 成本有上界），omitted 为省略行数', () => {
    const content = lines(2000)
    const v = streamTailView(content, MAX_STREAM_LINES)
    expect(v.omitted).toBe(2000 - MAX_STREAM_LINES)
    expect(v.text.split('\n')).toHaveLength(MAX_STREAM_LINES)
    expect(v.text.startsWith(`l${2000 - MAX_STREAM_LINES + 1}\n`)).toBe(true)
    expect(v.text.endsWith('\nl2000')).toBe(true)
    // 视窗是 content 的后缀（零拷贝语义不要求，但内容必须逐字相等）
    expect(content.endsWith(v.text)).toBe(true)
  })

  it('末尾换行视为行边界（流式中文本常以 \\n 结尾）', () => {
    const v = streamTailView('a\nb\n', 1)
    expect(v.text).toBe('')
    expect(v.omitted).toBe(2)
  })

  it('maxLines ≤ 0 → 不呈现任何行，omitted = 总行数', () => {
    expect(streamTailView('a\nb\nc', 0)).toEqual({ text: '', omitted: 3 })
    expect(streamTailView('', 0)).toEqual({ text: '', omitted: 0 })
  })

  it('首行以换行开头（空首行）且行数不足上限 → 全量呈现，omitted = 0', () => {
    expect(streamTailView('\nfoo', 5)).toEqual({ text: '\nfoo', omitted: 0 })
    expect(streamTailView('\n\nfoo', 5)).toEqual({ text: '\n\nfoo', omitted: 0 })
  })
})
