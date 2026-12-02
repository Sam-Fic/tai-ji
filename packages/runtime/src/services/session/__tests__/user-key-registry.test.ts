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
})
