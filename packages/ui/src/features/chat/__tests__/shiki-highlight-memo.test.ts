// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { HighlighterCore } from 'shiki/core'
import { createHighlightMemo } from '../shiki-highlight-memo'

const fakeHl = {} as HighlighterCore

/** 稳定产物工厂：html 长度可由 options 控制的确定性高亮替身 */
function makeHighlightSpy(defaultLen = 10) {
  return vi.fn((hl: HighlighterCore, code: string, _lang: string) => `H(${defaultLen},${code.length})`.padEnd(defaultLen, 'x'))
}

describe('createHighlightMemo（高亮产物 LRU）', () => {
  it('缺失路径调高亮函数，命中路径零重算（同 code+lang 第二次不再调）', () => {
    const highlight = makeHighlightSpy()
    const memo = createHighlightMemo(highlight)
    const r1 = memo.get(fakeHl, 'const a = 1', 'typescript')
    const r2 = memo.get(fakeHl, 'const a = 1', 'typescript')
    expect(r1).toBe(r2)
    expect(highlight).toHaveBeenCalledTimes(1)
  })

  it('同 code 不同 lang 分别缓存（键含 lang）', () => {
    const highlight = makeHighlightSpy()
    const memo = createHighlightMemo(highlight)
    memo.get(fakeHl, 'x', 'typescript')
    memo.get(fakeHl, 'x', 'json')
    expect(highlight).toHaveBeenCalledTimes(2)
    expect(memo.size()).toBe(2)
  })

  it('LRU touch：命中条目移到迭代序尾部，不被容量淘汰误删', () => {
    const highlight = makeHighlightSpy()
    const memo = createHighlightMemo(highlight, { maxEntries: 2 })
    memo.get(fakeHl, 'a', 'ts') // A
    memo.get(fakeHl, 'b', 'ts') // B
    memo.get(fakeHl, 'a', 'ts') // A 命中（touch 到尾）
    memo.get(fakeHl, 'c', 'ts') // 插入 C 触发淘汰 → 淘汰最旧 = B（非 A）
    expect(memo.size()).toBe(2)
    highlight.mockClear()
    memo.get(fakeHl, 'a', 'ts')
    expect(highlight).not.toHaveBeenCalled() // A 仍在缓存
    memo.get(fakeHl, 'b', 'ts')
    expect(highlight).toHaveBeenCalledTimes(1) // B 已被淘汰重算
  })

  it('字符预算：超预算淘汰最旧直到预算内', () => {
    const highlight = makeHighlightSpy()
    highlight.mockImplementation((_hl, code) => 'y'.repeat(10 + code.length))
    const memo = createHighlightMemo(highlight, { maxChars: 50 })
    // 每条 ~11-13 字符，插 6 条必超 50 → 淘汰最旧
    for (const c of ['a', 'b', 'c', 'd', 'e', 'f']) memo.get(fakeHl, c, 'ts')
    expect(memo.size()).toBeLessThan(6)
    highlight.mockClear()
    memo.get(fakeHl, 'a', 'ts')
    expect(highlight).toHaveBeenCalledTimes(1) // 最旧的 a 已被挤出
  })

  it('单条超半字符预算不入缓存（防巨型条目占满预算）', () => {
    const highlight = makeHighlightSpy()
    highlight.mockImplementation((_hl, code) => 'z'.repeat(code.length))
    const memo = createHighlightMemo(highlight, { maxChars: 100 })
    const big = 'B'.repeat(60) // 60 > 100/2 → 不入缓存
    memo.get(fakeHl, big, 'ts')
    expect(memo.size()).toBe(0)
    highlight.mockClear()
    memo.get(fakeHl, big, 'ts')
    expect(highlight).toHaveBeenCalledTimes(1) // 每次都重算（不入缓存）
  })

  it('空串产物照常入缓存（确定性失败省重试）', () => {
    const highlight = vi.fn(() => '')
    const memo = createHighlightMemo(highlight)
    memo.get(fakeHl, 'bad', 'ts')
    memo.get(fakeHl, 'bad', 'ts')
    expect(highlight).toHaveBeenCalledTimes(1)
  })

  it('clear 清空并复位', () => {
    const highlight = makeHighlightSpy()
    const memo = createHighlightMemo(highlight)
    memo.get(fakeHl, 'a', 'ts')
    memo.clear()
    expect(memo.size()).toBe(0)
    highlight.mockClear()
    memo.get(fakeHl, 'a', 'ts')
    expect(highlight).toHaveBeenCalledTimes(1)
  })
})
