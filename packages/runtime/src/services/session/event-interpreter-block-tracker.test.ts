// BlockTextTracker 单测（从 event-interpreter 抽取的自包含协作者——块级全量体簿记）。
//
// 只测 mock 型逻辑（纯内存 Map 状态机，零 IO 零定时器）：delta 累积的偏移锚、
// 闭合查找的消费语义（取出即移除）、thinking FIFO 边界、回合换代引用隔离。
// 消费方契约（event-interpreter.ts）：accumulate 返回 undefined = 无归属消息按缺省形态
// 发帧；close 返回 null = 丢弃记录帧。
import { describe, expect, it } from 'vitest'
import { BlockTextTracker } from './event-interpreter-block-tracker'

describe('BlockTextTracker accumulate', () => {
  it('无归属消息时累积丢弃（返回 undefined，调用方按缺省形态发帧）', () => {
    const tracker = new BlockTextTracker()
    expect(tracker.accumulate('text', 0, 'hello')).toBeUndefined()
    // reset(undefined) 换代到无归属回合同样丢弃
    tracker.reset('m1')
    tracker.reset(undefined)
    expect(tracker.accumulate('text', 0, 'hello')).toBeUndefined()
    expect(tracker.owner).toBeUndefined()
  })

  it('新块首 delta 返回偏移锚 from=0（key = 归属消息 id）', () => {
    const tracker = new BlockTextTracker()
    tracker.reset('msg-1')
    expect(tracker.accumulate('text', 2, 'he')).toEqual({ key: 'msg-1', from: 0, bytes: 2 })
    expect(tracker.owner).toBe('msg-1')
  })

  it('追加 delta 返回块内绝对偏移（from = 累积长度），同 key 续写', () => {
    const tracker = new BlockTextTracker()
    tracker.reset('msg-1')
    tracker.accumulate('text', 0, 'he')
    expect(tracker.accumulate('text', 0, 'llo')).toEqual({ key: 'msg-1', from: 2, bytes: 5 })
    expect(tracker.accumulate('text', 0, '!')).toEqual({ key: 'msg-1', from: 5, bytes: 6 })
  })

  it('bytes = 块内累计 UTF-8 字节数（与 from 的字符偏移独立；thinking-liveness progress 口径）', () => {
    const tracker = new BlockTextTracker()
    tracker.reset('msg-1')
    expect(tracker.accumulate('thinking', 0, '中文')).toEqual({ key: 'msg-1', from: 0, bytes: 6 })
    expect(tracker.accumulate('thinking', 0, 'a')).toEqual({ key: 'msg-1', from: 2, bytes: 7 })
    // 闭合即清：同 slot 重开从 0 起算
    expect(tracker.close('thinking', 0)).toEqual({ contentIndex: 0, text: '中文a' })
    expect(tracker.accumulate('thinking', 0, 'b')).toEqual({ key: 'msg-1', from: 0, bytes: 1 })
  })

  it('contentIndex undefined 归并到 slot 0（不同显式块互不串）', () => {
    const tracker = new BlockTextTracker()
    tracker.reset('msg-1')
    tracker.accumulate('text', undefined, 'a')
    expect(tracker.accumulate('text', 0, 'b')).toEqual({ key: 'msg-1', from: 1, bytes: 2 })
    expect(tracker.accumulate('text', 1, 'c')).toEqual({ key: 'msg-1', from: 0, bytes: 1 })
  })

  it('thinking 新块登记 FIFO 开启序（openThinking）；text 不登记', () => {
    const tracker = new BlockTextTracker()
    tracker.reset('msg-1')
    tracker.accumulate('text', 0, 't')
    tracker.accumulate('thinking', 1, 'th1')
    tracker.accumulate('thinking', 3, 'th3')
    // FIFO：最早开启的 thinking 块先闭合（pi thinking_end 不带 contentIndex）
    expect(tracker.close('thinking', undefined)).toEqual({ contentIndex: 1, text: 'th1' })
    expect(tracker.close('thinking', undefined)).toEqual({ contentIndex: 3, text: 'th3' })
    expect(tracker.close('thinking', undefined)).toBeNull()
  })

  it('不同 contentIndex 块各自独立累积', () => {
    const tracker = new BlockTextTracker()
    tracker.reset('msg-1')
    tracker.accumulate('text', 0, 'one')
    tracker.accumulate('text', 1, 'two')
    expect(tracker.close('text', 1)).toEqual({ contentIndex: 1, text: 'two' })
    expect(tracker.close('text', 0)).toEqual({ contentIndex: 0, text: 'one' })
  })
})

describe('BlockTextTracker close', () => {
  it('无归属消息时闭合查找返回 null', () => {
    const tracker = new BlockTextTracker()
    expect(tracker.close('text', 0)).toBeNull()
    expect(tracker.close('thinking', undefined)).toBeNull()
  })

  it('text 块 contentIndex undefined 不合法（仅 thinking 无锚点）→ null', () => {
    const tracker = new BlockTextTracker()
    tracker.reset('msg-1')
    tracker.accumulate('text', 0, 'abc')
    expect(tracker.close('text', undefined)).toBeNull()
  })

  it('thinking 无锚点但无开启块（FIFO 空）→ null', () => {
    const tracker = new BlockTextTracker()
    tracker.reset('msg-1')
    expect(tracker.close('thinking', undefined)).toBeNull()
  })

  it('该块从未有 delta（查无累积文本）→ null', () => {
    const tracker = new BlockTextTracker()
    tracker.reset('msg-1')
    tracker.accumulate('text', 0, 'abc')
    expect(tracker.close('text', 5)).toBeNull()
  })

  it('闭合即消费：取出全量体后从累积表移除，二次闭合 null（防重复记录帧）', () => {
    const tracker = new BlockTextTracker()
    tracker.reset('msg-1')
    tracker.accumulate('text', 0, 'he')
    tracker.accumulate('text', 0, 'llo')
    expect(tracker.close('text', 0)).toEqual({ contentIndex: 0, text: 'hello' })
    expect(tracker.close('text', 0)).toBeNull()
  })

  it('thinking 闭合同步摘除 FIFO 登记项（splice 分支）——重复无锚点闭合不命中已闭合块', () => {
    const tracker = new BlockTextTracker()
    tracker.reset('msg-1')
    tracker.accumulate('thinking', 2, 'deep')
    expect(tracker.close('thinking', 2)).toEqual({ contentIndex: 2, text: 'deep' })
    // FIFO 登记项已摘除：无锚点闭合不再命中
    expect(tracker.close('thinking', undefined)).toBeNull()
    // 带锚点重查也查无（累积文本已消费）
    expect(tracker.close('thinking', 2)).toBeNull()
  })

  it('thinking 闭合不越权碰 text 块的 FIFO（仅摘除自身登记）', () => {
    const tracker = new BlockTextTracker()
    tracker.reset('msg-1')
    tracker.accumulate('text', 0, 'body')
    tracker.accumulate('thinking', 1, 'thought')
    // thinking 闭合不消耗 text 块
    expect(tracker.close('thinking', undefined)).toEqual({ contentIndex: 1, text: 'thought' })
    expect(tracker.close('text', 0)).toEqual({ contentIndex: 0, text: 'body' })
  })
})

describe('BlockTextTracker reset', () => {
  it('回合换代清空累积与归属（新 Map 非原地 clear）', () => {
    const tracker = new BlockTextTracker()
    tracker.reset('msg-1')
    tracker.accumulate('text', 0, 'old')
    tracker.reset('msg-2')
    expect(tracker.owner).toBe('msg-2')
    expect(tracker.close('text', 0)).toBeNull()
  })

  it('换代后 thinking FIFO 不串回合（上一回合开启块不带入新回合）', () => {
    const tracker = new BlockTextTracker()
    tracker.reset('msg-1')
    tracker.accumulate('thinking', 1, 'last-turn')
    tracker.reset('msg-2')
    expect(tracker.close('thinking', undefined)).toBeNull()
  })

  it('换代后累积新回合数据独立可闭合', () => {
    const tracker = new BlockTextTracker()
    tracker.reset('msg-1')
    tracker.accumulate('text', 0, 'old')
    tracker.reset('msg-2')
    tracker.accumulate('text', 0, 'new')
    expect(tracker.close('text', 0)).toEqual({ contentIndex: 0, text: 'new' })
  })
})

// ── 以下用例自独立测试文件并簇（test-growth files 棘轮；断言内容原样保留，仅包一层 describe 隔离顶层 hooks）──
describe("BlockTextTracker 契约补遗（原 __tests__ 副本并簇）", () => {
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
    expect(t.accumulate('text', undefined, 'abc')).toEqual({ key: 'm1', from: 0, bytes: 3 })
    expect(t.accumulate('text', 0, 'def')).toEqual({ key: 'm1', from: 3, bytes: 6 })
  })

  it('thinking 首块入 FIFO：from 0 且 slot 登记', () => {
    const t = new BlockTextTracker()
    t.reset('m1')
    expect(t.accumulate('thinking', 2, 'th')).toEqual({ key: 'm1', from: 0, bytes: 2 })
    // FIFO 消费验证：contentIndex 缺省 close 取到 slot 2
    expect(t.close('thinking', undefined)).toEqual({ contentIndex: 2, text: 'th' })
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
})
})
