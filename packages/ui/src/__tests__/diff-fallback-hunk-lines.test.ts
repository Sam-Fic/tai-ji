/**
 * [C4] DiffView 未高亮降级行缓存单测（frontend-incremental-impl Stage 3）。
 *
 * 被测：packages/ui/src/features/chat/diff/DiffView.vue 的 createFallbackHunkLineCache
 * （双 script 块导出的工厂；运行时 WeakMap 在组件 setup 闭包内创建，组件实例级非模块级）。
 * 契约：同一 DiffHunk 多次取降级行返回同一数组引用（消除每帧 hunk.lines 全量克隆）；
 * 不同 hunk 各自缓存；实例间隔离。
 *
 * 另含一个挂载行为用例：高亮未就绪（慢 shiki）时降级分支经缓存渲染，多次重渲内容稳定。
 */
import { describe, expect, it, vi, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'
import DiffView, { createFallbackHunkLineCache } from '../features/chat/diff/DiffView.vue'
import { parseDiff } from '../features/chat/diff/parseDiff'
import type { DiffHunk } from '../features/chat/diff/parseDiff'

const mockHighlight = vi.hoisted(() => vi.fn())

vi.mock('../features/chat/markdown', () => ({
  highlightCode: mockHighlight,
}))

afterEach(() => {
  mockHighlight.mockReset()
})

/** 最小 unified diff（1 hunk：头 + context + add） */
function patchOf(contextLine: string, addLine: string): string {
  return `@@ -1,2 +1,3 @@\n ${contextLine}\n+${addLine}`
}

describe('createFallbackHunkLineCache — 同一 DiffHunk 降级行数组引用恒等（C4）', () => {
  it('同一 hunk 多次取行返回同一数组引用；行对象也同引用（零重复克隆）', () => {
    const cache = createFallbackHunkLineCache()
    const { hunks } = parseDiff(patchOf('const kept = 1', 'const added = 2'))
    const hunk: DiffHunk = hunks[0] as DiffHunk

    const first = cache.linesOf(hunk)
    const second = cache.linesOf(hunk)
    const third = cache.linesOf(hunk)

    expect(second).toBe(first)
    expect(third).toBe(first)
    // 数组内容与手写降级形态逐字段等价（html 补空串，行字段原样保留）
    expect(first).toEqual(hunk.lines.map((l) => ({ ...l, html: '' })))
    for (let i = 0; i < hunk.lines.length; i++) {
      expect(first[i]?.html).toBe('')
      expect(first[i]?.content).toBe(hunk.lines[i]?.content)
    }
  })

  it('不同 hunk 各自缓存（引用互不相等）；行数不同的 hunk 互不串缓存', () => {
    const cache = createFallbackHunkLineCache()
    const { hunks } = parseDiff(`@@ -1,2 +1,3 @@\n kept-a\n+added-a\n@@ -10,1 +11,2 @@\n kept-b`)
    expect(hunks.length).toBe(2)

    const linesA = cache.linesOf(hunks[0] as DiffHunk)
    const linesB = cache.linesOf(hunks[1] as DiffHunk)
    expect(linesA).not.toBe(linesB)
    expect(cache.linesOf(hunks[0] as DiffHunk)).toBe(linesA)
    expect(cache.linesOf(hunks[1] as DiffHunk)).toBe(linesB)
  })

  it('每组件实例一份缓存（工厂两次创建互不共享）——非模块级可变量的实例隔离', () => {
    const cacheA = createFallbackHunkLineCache()
    const cacheB = createFallbackHunkLineCache()
    const { hunks } = parseDiff(patchOf('kept', 'added'))
    const hunk = hunks[0] as DiffHunk

    const fromA = cacheA.linesOf(hunk)
    const fromB = cacheB.linesOf(hunk)
    expect(fromA).not.toBe(fromB)
    expect(fromA).toEqual(fromB)
  })
})

describe('DiffView — 高亮未就绪降级路径经缓存渲染（C4 集成行为）', () => {
  it('慢 shiki（highlight 挂起）时降级纯文本渲染，重渲染后内容稳定不闪变', async () => {
    mockHighlight.mockImplementation(() => new Promise<string>(() => {})) // 永不 resolve
    const wrapper = mount(DiffView, {
      props: { patch: patchOf('const kept = 1', 'const added = 2'), path: 'a.ts' },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('const kept = 1')
    expect(wrapper.text()).toContain('const added = 2')

    // 重渲染（props 变化触发重渲循环；高亮仍未就绪 → 降级分支再次命中缓存）
    await wrapper.setProps({ path: 'b.ts' })
    await flushPromises()
    await nextTick()
    expect(wrapper.text()).toContain('const kept = 1')
    expect(wrapper.text()).toContain('const added = 2')
    wrapper.unmount()
  })
})
