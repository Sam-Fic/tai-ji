/**
 * useAggregateWindows 思考窗跟底单测（尺寸事件驱动）。
 *
 * ResizeObserver 由测试手动投递，布局读写在小型 fixture 上计数；不使用计时器、rAF 或
 * 性能断言。覆盖首挂载初始化、贴底增长、上滚停吸、回底恢复、内容元素替换与作用域清理。
 *
 * 运行：cd packages/ui && npx vitest run src/features/chat/composables/__tests__/useProcessAggregate.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import type { EffectScope } from 'vue'
import type { FlatBlock, ProcessSegment } from '@taiji/core/domain/chat'
import type { ThinkingBlock } from '@taiji/shared'
import { useAggregateWindows } from '../useProcessAggregate'

class MockResizeObserver implements ResizeObserver {
  static instances: MockResizeObserver[] = []
  readonly observed: Element[] = []
  disconnectCalls = 0

  constructor(readonly callback: ResizeObserverCallback) {
    MockResizeObserver.instances.push(this)
  }

  observe(target: Element): void {
    this.observed.push(target)
  }

  unobserve(): void {}

  disconnect(): void {
    this.disconnectCalls++
  }

  emit(): void {
    this.callback([], this)
  }
}

function makeSegment(content = 'thinking'): ProcessSegment {
  const thinking: ThinkingBlock = {
    id: 'thinking-1',
    content,
    collapsed: false,
    startTime: 1,
  }
  const member: FlatBlock = {
    assistantId: 'assistant-1',
    assistantStatus: 'streaming',
    block: { kind: 'thinking', ref: thinking },
    flatIndex: 0,
  }
  return {
    id: 'seg:0',
    members: [member],
    groups: [],
    units: [{ kind: 'member', block: member }],
    counts: {
      categoryCounts: { explore: 0, edit: 0, exec: 0 },
      thinkingCount: 1,
      totalDurationMs: 0,
      failedCount: 0,
    },
    followedByText: false,
  }
}

/** 小型布局 fixture：记录 scrollTop 写入与 scrollHeight 读取，避免依赖真实布局引擎 */
function makeViewport() {
  let top = 0
  let height = 120
  let writes = 0
  let heightReads = 0
  const element = {
    clientHeight: 40,
    get scrollTop() { return top },
    set scrollTop(value: number) { writes++; top = value },
    get scrollHeight() { heightReads++; return height },
  } as unknown as HTMLElement
  return {
    element,
    setTop(value: number) { top = value },
    grow(value: number) { height = value },
    get writes() { return writes },
    get heightReads() { return heightReads },
    resetCounts() { writes = 0; heightReads = 0 },
  }
}

let scope: EffectScope

beforeEach(() => {
  MockResizeObserver.instances = []
  vi.stubGlobal('ResizeObserver', MockResizeObserver)
  scope = effectScope()
})

afterEach(() => {
  scope.stop()
  vi.unstubAllGlobals()
})

async function setup() {
  const segment = ref(makeSegment())
  const windows = scope.run(() => useAggregateWindows(segment))!
  const viewport = makeViewport()
  const content = document.createElement('div')
  windows.thinkViewport.value = viewport.element
  windows.thinkContent.value = content
  await nextTick()
  await nextTick()
  return { segment, windows, viewport, content }
}

describe('useAggregateWindows 思考窗尺寸驱动跟底', () => {
  it('首挂载观察内容元素（非定高视口），nextTick 初始化贴底', async () => {
    const { windows, viewport, content } = await setup()
    const observer = MockResizeObserver.instances[0]!

    expect(MockResizeObserver.instances).toHaveLength(1)
    expect(observer.observed).toEqual([content])
    expect(observer.observed).not.toContain(windows.thinkViewport.value)
    expect(viewport.element.scrollTop).toBe(120)
    expect(windows.thinkAtBottom.value).toBe(true)
  })

  it('token 更新不触发 nextTick 布局；尺寸通知到达才写入并测量', async () => {
    const { segment, viewport } = await setup()
    const observer = MockResizeObserver.instances[0]!
    viewport.resetCounts()

    const thinking = segment.value.members[0]!.block.ref as ThinkingBlock
    thinking.content = 'thinking more'
    await nextTick()

    expect(viewport.writes).toBe(0)
    expect(viewport.heightReads).toBe(0)
    viewport.grow(180)
    observer.emit()
    expect(viewport.element.scrollTop).toBe(180)
    expect(viewport.writes).toBe(1)
    expect(viewport.heightReads).toBeGreaterThan(0)
  })

  it('用户上滚后停吸：尺寸回调不写 scrollTop 也不做布局测量', async () => {
    const { windows, viewport } = await setup()
    const observer = MockResizeObserver.instances[0]!
    viewport.setTop(20)
    windows.onThinkScroll()
    viewport.resetCounts()

    expect(windows.thinkAtBottom.value).toBe(false)
    expect(windows.thinkCanScrollUp.value).toBe(true)
    viewport.grow(240)
    observer.emit()
    expect(viewport.element.scrollTop).toBe(20)
    expect(viewport.writes).toBe(0)
    expect(viewport.heightReads).toBe(0)
  })

  it('用户回底部后，下一次尺寸增长恢复跟底', async () => {
    const { windows, viewport } = await setup()
    const observer = MockResizeObserver.instances[0]!
    viewport.setTop(20)
    windows.onThinkScroll()
    viewport.grow(240)
    observer.emit()
    expect(viewport.element.scrollTop).toBe(20)

    viewport.setTop(200)
    windows.onThinkScroll()
    expect(windows.thinkAtBottom.value).toBe(true)
    viewport.grow(300)
    observer.emit()
    expect(viewport.element.scrollTop).toBe(300)
  })

  it('思考内容元素替换时断开旧 observer，并初始化新元素', async () => {
    const { windows, viewport } = await setup()
    const first = MockResizeObserver.instances[0]!
    const replacement = document.createElement('div')
    windows.thinkContent.value = replacement
    await nextTick()
    await nextTick()

    expect(first.disconnectCalls).toBe(1)
    expect(MockResizeObserver.instances).toHaveLength(2)
    expect(MockResizeObserver.instances[1]!.observed).toEqual([replacement])
    expect(viewport.element.scrollTop).toBe(120)
  })

  it('组件作用域销毁时 disconnect', async () => {
    await setup()
    const observer = MockResizeObserver.instances[0]!
    scope.stop()
    expect(observer.disconnectCalls).toBe(1)
  })
})
