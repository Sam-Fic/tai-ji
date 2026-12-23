import { describe, expect, it } from 'vitest'
import { MAX_STREAM_LINES, streamTailView } from '../streaming-fence-tail'
import { createPrefixReusingTurnFlatten } from '../composables/use-turn-trace'
import { flattenTurnBlocks } from '@taiji/core/domain/chat'
import type { Message } from '@taiji/shared'
/**
 * streaming-fence-tail（thinking-liveness 后续「机制 1」）：流式期未闭合代码块的尾部视窗纯函数。
 * 契约：取 content 尾部最多 maxLines 行；不足则全量、omitted=0；maxLines ≤ 0 不呈现任何行。
 */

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

// ===== 并入自 turn-trace-prefix-reuse.test.ts（机械合并：test-growth 文件数棘轮）=====
describe("merged:turn-trace-prefix-reuse.test.ts", () => {
/**
 * [H6/F16] 巨型单轮 turn 内前缀复用单测（frontend-incremental-impl Stage 3，G4/T15 锚）。
 *
 * 被测：packages/ui/src/features/chat/composables/use-turn-trace.ts 的
 * createPrefixReusingTurnFlatten —— 巨轮（297 assistant 同 turn）流式期间每 delta 帧
 * 只重算变化尾部，前缀 FlatBlock 引用 100% 复用（引用恒等范式）；普通短轮与完全替换
 * 时与 core flattenTurnBlocks 全量重算逐字段等价。
 *
 * 纯逻辑测试（不挂载组件）：工厂闭包状态随实例创建，无模块级可变量、无定时器。
 */

/** assistant 消息 fixture（content + toolCalls → 多块展开） */
function assistant(id: string, overrides: Partial<Message> = {}): Message {
  return {
    id,
    role: 'assistant',
    content: `text of ${id}`,
    status: 'complete',
    timestamp: 1,
    toolCalls: [
      { id: `tc-${id}`, toolName: 'read', input: {}, status: 'completed' as const, startTime: 1 },
      { id: `tc2-${id}`, toolName: 'bash', input: {}, status: 'completed' as const, startTime: 2 },
    ],
    ...overrides,
  }
}

/** 巨轮定稿前缀（296 条，引用稳定——流式期间已完成 assistant 引用不变，ADR-0039） */
function giantTurnPrefix(): Message[] {
  return Array.from({ length: 296 }, (_, i) => assistant(`a-${i}`))
}

/** 流式末条（每 delta 帧不可变替换 → 新引用） */
function streamingTail(content: string): Message {
  return assistant('a-296', { status: 'streaming', content })
}

/** 首个属于 tailId 的块下标（= 前缀块数） */
function firstIndexOfId(blocks: ReturnType<typeof flattenTurnBlocks>, assistantId: string): number {
  const idx = blocks.findIndex((fb) => fb.assistantId === assistantId)
  expect(idx).toBeGreaterThan(0)
  return idx
}

describe('createPrefixReusingTurnFlatten — 巨轮末条变化前缀 100% 复用（H6）', () => {
  it('297 assistant 巨轮流式推进（末条引用替换）：前缀 FlatBlock 引用全等，仅尾部重建', () => {
    const flatten = createPrefixReusingTurnFlatten()
    const prefix = giantTurnPrefix()
    const before = flatten.flatten([...prefix, streamingTail('delta 1')])
    const after = flatten.flatten([...prefix, streamingTail('delta 1 longertext')])

    expect(before.length).toBe(after.length)
    // 前缀块引用 100% 复用（末条 assistant 之前的全部块对象同引用）
    const prefixBlockCount = firstIndexOfId(before, 'a-296')
    for (let i = 0; i < prefixBlockCount; i++) {
      expect(after[i]).toBe(before[i])
    }
    // 尾部（末条 assistant 的块）为新对象但 flatIndex / 归属字段等价
    for (let i = prefixBlockCount; i < before.length; i++) {
      expect(after[i]).not.toBe(before[i])
      expect(after[i]?.flatIndex).toBe(before[i]?.flatIndex)
      expect(after[i]?.assistantId).toBe(before[i]?.assistantId)
    }
    // 与 core 全量拍平逐字段等价
    expect(after).toEqual(flattenTurnBlocks([...prefix, streamingTail('delta 1 longertext')]))
  })

  it('尾部追加（数组变长）：既有块引用不变，新增块 flatIndex 连续递增', () => {
    const flatten = createPrefixReusingTurnFlatten()
    const base = Array.from({ length: 10 }, (_, i) => assistant(`a-${i}`))
    const before = flatten.flatten(base)
    const grown = flatten.flatten([...base, assistant('a-10', { status: 'streaming' })])

    for (let i = 0; i < before.length; i++) {
      expect(grown[i]).toBe(before[i])
    }
    expect(grown.length).toBe(before.length + 3)
    expect(grown[before.length]?.flatIndex).toBe(before.length)
    expect(grown.at(-1)?.flatIndex).toBe(grown.length - 1)
    expect(grown).toEqual(flattenTurnBlocks([...base, assistant('a-10', { status: 'streaming' })]))
  })

  it('输入引用序列完全不变：返回上次数组本身（下游增量切段全短路）', () => {
    const flatten = createPrefixReusingTurnFlatten()
    const assistants = [...giantTurnPrefix(), streamingTail('delta')]
    const first = flatten.flatten(assistants)
    const second = flatten.flatten(assistants)
    expect(second).toBe(first)
  })

  it('完全替换（前缀零公共）：与全量拍平逐字段等价（引用恒等不破坏正确性）', () => {
    const flatten = createPrefixReusingTurnFlatten()
    const first = flatten.flatten([assistant('x-0'), assistant('x-1')])
    const replaced = flatten.flatten([assistant('y-0'), assistant('y-1'), assistant('y-2')])

    expect(replaced).toEqual(flattenTurnBlocks([assistant('y-0'), assistant('y-1'), assistant('y-2')]))
    // 参考形状：每 assistant 块数一致（text + 2 toolCall）
    expect(replaced.length).toBe(first.length + 3)
  })

  it('普通短轮反复流式推进 / 收缩：多次前缀复用后结果仍与全量拍平等价', () => {
    const flatten = createPrefixReusingTurnFlatten()
    let current: Message[] = [assistant('s-0', { status: 'streaming', content: 'a' })]
    let out = flatten.flatten(current)
    for (const delta of ['ab', 'abc', 'abcd']) {
      current = [assistant('s-0', { status: 'streaming', content: delta })]
      out = flatten.flatten(current)
    }
    current = [...current, assistant('s-1', { status: 'complete' })]
    out = flatten.flatten(current)
    expect(out).toEqual(flattenTurnBlocks(current))

    // 收缩（turn 整表替换为更短序列）后仍等价
    const shrunk = flatten.flatten([assistant('z-0')])
    expect(shrunk).toEqual(flattenTurnBlocks([assistant('z-0')]))
    expect(out.length).toBeGreaterThan(shrunk.length)
  })
})
})
