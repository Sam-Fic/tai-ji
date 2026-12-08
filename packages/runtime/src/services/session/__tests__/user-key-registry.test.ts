import { describe, expect, it } from 'vitest'
import { UserKeyRegistry } from '../user-key-registry.js'

const SID = 'session-a'
const A = 'u-11111111-1111-4111-8111-111111111111'
const B = 'u-22222222-2222-4222-8222-222222222222'

describe('UserKeyRegistry', () => {
  it('重复文本按摘要 FIFO 消费，不跨会话串号', () => {
    const keys = new UserKeyRegistry()
    keys.register(SID, 'same', A)
    keys.register(SID, 'same', B)
    keys.register('session-b', 'same', B)
    expect(keys.take(SID, 'same')).toBe(A)
    expect(keys.take(SID, 'same')).toBe(B)
    expect(keys.take(SID, 'same')).toBeUndefined()
    expect(keys.take('session-b', 'same')).toBe(B)
  })

  it('提交侧与 pi input 同样剥离投递标记并忽略尾部空白', () => {
    const keys = new UserKeyRegistry()
    keys.register(SID, `hello\n<!--taiji:msg:${A}-->`, A)
    expect(keys.take(SID, 'hello')).toBe(A)
    keys.register(SID, `hello  \n<!--taiji:msg:${B}-->`, B)
    expect(keys.take(SID, 'hello')).toBe(B)
  })

  it('取消只移除目标条目，编辑替换摘要，销毁清空本会话', () => {
    const keys = new UserKeyRegistry()
    keys.register(SID, 'same', A)
    keys.register(SID, 'same', B)
    keys.remove(SID, A)
    expect(keys.take(SID, 'same')).toBe(B)
    keys.update(SID, B, 'edited')
    expect(keys.take(SID, 'same')).toBeUndefined()
    expect(keys.take(SID, 'edited')).toBe(B)
    keys.register(SID, 'other', A)
    keys.clear(SID)
    expect(keys.take(SID, 'other')).toBeUndefined()
  })

  it('摘要失配但登记文本是落盘文本前缀时按前缀兜底命中（pi 图片提示追加形态，PS-109）', () => {
    const keys = new UserKeyRegistry()
    keys.register(SID, `describe this screenshot <!--taiji:msg:${A}-->`, A)
    // pi 对大图归一化后把提示文本追加到用户文本尾部（不经 taiji；PS-109 `_normalizePromptImages`）→ 摘要精确匹配必失配
    const persisted = [{ type: 'text', text: 'describe this screenshot\n[Image: original 2400x2400, displayed at 2000x2000.]' }]
    expect(keys.take(SID, persisted)).toBe(A)
    // 命中后弹队：同一登记不可再次消费
    expect(keys.take(SID, persisted)).toBeUndefined()
  })

  it('前缀兜底按队列序取首个命中，不命中时保持队列原样', () => {
    const keys = new UserKeyRegistry()
    keys.register(SID, 'first question', A)
    keys.register(SID, 'second question', B)
    // 同一图片归一化提示追加形态（PS-109）
    const appended = [{ type: 'text', text: 'second question\n[Image: original 4000x3000, displayed at 2000x1500.]' }]
    expect(keys.take(SID, appended)).toBe(B)
    // 未命中（无前缀关系）不动队列
    expect(keys.take(SID, [{ type: 'text', text: 'unrelated text with suffix' }])).toBeUndefined()
    expect(keys.take(SID, 'first question')).toBe(A)
  })
})

describe('[M4] 顺序捕获（/skill: 展开改写的顺序解）', () => {
  const C = 'u-33333333-3333-4333-8333-333333333333'
  const REGISTERED = '/skill:1 整理这个目录'
  const EXPANDED = [{ type: 'text', text: '<skill name="1" location="/abs/SKILL.md">\n整理这个目录\n</skill>' }]

  it('顺序捕获命中：两级摘要未命中且队头已置位 → 弹出队头；同 clientUuid 队列登记一并移除', () => {
    const keys = new UserKeyRegistry()
    keys.register(SID, REGISTERED, C)
    keys.beginPrompt(SID, C)
    // pi 落盘展开文本：摘要与前缀两级必失配（PS-24/PS-27）→ 第三级按序捕获
    expect(keys.take(SID, EXPANDED)).toBe(C)
    // 队列登记同步弹出：同摘要的后续 message_end 不再误命中（另一条真重复消息按现状走）
    keys.register(SID, REGISTERED, A)
    expect(keys.take(SID, REGISTERED)).toBe(A)
    expect(keys.take(SID, REGISTERED)).toBeUndefined()
  })

  it('队头未置位（busy/steer 退回现状）：不捕获，返回 undefined', () => {
    const keys = new UserKeyRegistry()
    keys.register(SID, REGISTERED, C)
    // 未 beginPrompt 直接消费展开文本 → 摘要两级未命中且无队头
    expect(keys.take(SID, EXPANDED)).toBeUndefined()
    // beginPrompt 后被别的会话消费不串号
    keys.beginPrompt(SID, C)
    expect(keys.take('session-b', EXPANDED)).toBeUndefined()
    expect(keys.take(SID, EXPANDED)).toBe(C)
  })

  it('endPrompt（受理抛错 / handled 终局）后不捕获；clear 同点回收', () => {
    const keys = new UserKeyRegistry()
    keys.register(SID, REGISTERED, C)
    keys.beginPrompt(SID, C)
    keys.endPrompt(SID, C)
    expect(keys.take(SID, EXPANDED)).toBeUndefined()
    // 非 当前队头的 endPrompt no-op
    keys.beginPrompt(SID, C)
    keys.endPrompt(SID, A)
    expect(keys.take(SID, EXPANDED)).toBe(C)
    // clear 清空队头
    keys.beginPrompt(SID, C)
    keys.clear(SID)
    expect(keys.take(SID, EXPANDED)).toBeUndefined()
  })
})
