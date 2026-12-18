/**
 * BlockTextTracker 单测（chat-log T-b1 抽取件的块级簿记契约；纯内存 mock 型，main 池）。
 *
 * 覆盖契约（与实现注释一一对应）：
 * - accumulate 无归属消息 → undefined（调用方按缺省形态发帧，不写锚点）；
 * - 新块首 delta → from: 0；thinking 块入 openThinking FIFO；contentIndex 缺省 → slot 0；
 * - 追加 delta → from: prev.length（绝对偏移锚，legacy 逐条帧的 F-2026-11-30-1 根治点）；
 * - close 闭合即消费：取出后从累积表移除（二次闭合 → null，防重复记录帧）；
 * - close contentIndex 缺省仅 thinking 合法（pi thinking_end 无锚点）→ FIFO 取最早未闭合；
 *   text 带 undefined contentIndex → null；无归属 / 无累积 / FIFO 空 → null；
 * - reset 换新 Map（非原地 clear）：上一回合闭包持旧引用不受换代影响。
 *
 * 原 src/services/session/event-interpreter-block-tracker.test.ts（同日双生文件的独有
 * 断言）已并入本文件，test-growth files 棘轮。
 *
 * 运行：cd packages/runtime && npx vitest run src/services/session/__tests__/event-interpreter-block-tracker.test.ts
 */
import { describe, expect, it } from 'vitest'
import { BlockTextTracker } from '../event-interpreter-block-tracker.js'

describe('BlockTextTracker.accumulate', () => {
  it('无归属消息（message_start 未到）返回 undefined，不写锚点', () => {
    const t = new BlockTextTracker()
    t.reset(undefined)
    expect(t.accumulate('text', 0, 'hello')).toBeUndefined()
    expect(t.owner).toBeUndefined()
  })

  it('新块首 delta：from 0；contentIndex 缺省落 slot 0', () => {
    const t = new BlockTextTracker()
    t.reset('m1')
    expect(t.accumulate('text', undefined, 'abc')).toEqual({ key: 'm1', from: 0 })
    expect(t.accumulate('text', 0, 'def')).toEqual({ key: 'm1', from: 3 })
  })

  it('thinking 首块入 FIFO：from 0 且 slot 登记；text 块不登记 FIFO', () => {
    const t = new BlockTextTracker()
    t.reset('m1')
    expect(t.accumulate('thinking', 2, 'th')).toEqual({ key: 'm1', from: 0 })
    // FIFO 消费验证：contentIndex 缺省 close 取到 slot 2
    expect(t.close('thinking', undefined)).toEqual({ contentIndex: 2, text: 'th' })
  })

  it('thinking FIFO 开启序：text 块不进 FIFO，不干扰 thinking 缺省闭合', () => {
    const t = new BlockTextTracker()
    t.reset('m1')
    t.accumulate('text', 0, 't')
    t.accumulate('thinking', 1, 'th1')
    t.accumulate('thinking', 3, 'th3')
    // FIFO：最早开启的 thinking 块先闭合（pi thinking_end 不带 contentIndex）
    expect(t.close('thinking', undefined)).toEqual({ contentIndex: 1, text: 'th1' })
    expect(t.close('thinking', undefined)).toEqual({ contentIndex: 3, text: 'th3' })
    expect(t.close('thinking', undefined)).toBeNull()
  })

  it('不同 contentIndex 各自累积互不串块', () => {
    const t = new BlockTextTracker()
    t.reset('m1')
    t.accumulate('text', 0, 'a')
    t.accumulate('text', 1, 'b')
    t.accumulate('text', 0, 'a2')
    expect(t.close('text', 0)).toEqual({ contentIndex: 0, text: 'aa2' })
    expect(t.close('text', 1)).toEqual({ contentIndex: 1, text: 'b' })
  })
})

describe('BlockTextTracker.close', () => {
  it('无归属消息 → null', () => {
    const t = new BlockTextTracker()
    t.reset(undefined)
    expect(t.close('text', 0)).toBeNull()
  })

  it('text 带 undefined contentIndex 非法 → null（仅 thinking 允许缺省锚点）', () => {
    const t = new BlockTextTracker()
    t.reset('m1')
    t.accumulate('text', 0, 'x')
    expect(t.close('text', undefined)).toBeNull()
  })

  it('thinking FIFO 空（无开启思考块）→ null', () => {
    const t = new BlockTextTracker()
    t.reset('m1')
    expect(t.close('thinking', undefined)).toBeNull()
  })

  it('该块从未有 delta（累积表无此槽）→ null', () => {
    const t = new BlockTextTracker()
    t.reset('m1')
    expect(t.close('text', 5)).toBeNull()
  })

  it('thinking FIFO 按开启顺序取最早未闭合块', () => {
    const t = new BlockTextTracker()
    t.reset('m1')
    t.accumulate('thinking', 1, 'first')
    t.accumulate('thinking', 3, 'second')
    expect(t.close('thinking', undefined)).toEqual({ contentIndex: 1, text: 'first' })
    expect(t.close('thinking', undefined)).toEqual({ contentIndex: 3, text: 'second' })
  })

  it('闭合即消费：取出后移除，同块二次闭合 → null；FIFO 谓词同步摘除', () => {
    const t = new BlockTextTracker()
    t.reset('m1')
    t.accumulate('thinking', 0, 'body')
    expect(t.close('thinking', 0)).toEqual({ contentIndex: 0, text: 'body' })
    expect(t.close('thinking', 0)).toBeNull()
    // FIFO 摘除后再次缺省闭合无残留
    expect(t.close('thinking', undefined)).toBeNull()
  })

  it('显式 contentIndex 闭合 thinking 也摘 FIFO 谓词（splice 路径）', () => {
    const t = new BlockTextTracker()
    t.reset('m1')
    t.accumulate('thinking', 0, 'a')
    t.accumulate('thinking', 1, 'b')
    // 显式闭合后开的后块（乱序闭合）：FIFO 下一次缺省取到 slot 0
    expect(t.close('thinking', 1)).toEqual({ contentIndex: 1, text: 'b' })
    expect(t.close('thinking', undefined)).toEqual({ contentIndex: 0, text: 'a' })
  })

  it('thinking 闭合不越权碰 text 块（仅摘除自身登记）', () => {
    const t = new BlockTextTracker()
    t.reset('m1')
    t.accumulate('text', 0, 'body')
    t.accumulate('thinking', 1, 'thought')
    // thinking 缺省闭合不消耗 text 块
    expect(t.close('thinking', undefined)).toEqual({ contentIndex: 1, text: 'thought' })
    expect(t.close('text', 0)).toEqual({ contentIndex: 0, text: 'body' })
  })
})

describe('BlockTextTracker.reset', () => {
  it('回合换代换新 Map：旧引用数据不受新回合写入影响', () => {
    const t = new BlockTextTracker()
    t.reset('m1')
    t.accumulate('text', 0, 'turn1')
    t.reset('m2')
    expect(t.owner).toBe('m2')
    // 新回合 m2:0 是空槽（换新 Map 非原地 clear——旧 m1 数据不可见）
    expect(t.close('text', 0)).toBeNull()
    t.accumulate('text', 0, 'turn2')
    expect(t.close('text', 0)).toEqual({ contentIndex: 0, text: 'turn2' })
  })

  it('换代后 thinking FIFO 不串回合（上一回合开启块不带入新回合）', () => {
    const t = new BlockTextTracker()
    t.reset('m1')
    t.accumulate('thinking', 1, 'last-turn')
    t.reset('m2')
    expect(t.close('thinking', undefined)).toBeNull()
  })
})
