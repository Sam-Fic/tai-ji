// keyed-shallow-map.test.ts —— frontend-incremental E4 单键隔离容器单测。
// 被测模块：`src/foundation/keyed-shallow-map.ts`。零 mock、零定时器：
// computed 用「run 计数器 + 显式 .value 读」计重算次数（命中缓存不重算），
// watch 用 flush: 'sync' 即时断言（无 nextTick/延时）。
import { describe, it, expect, vi } from 'vitest'
import { computed, watch } from 'vue'
import { isReactive } from 'vue'
import { createKeyedShallowMap } from './keyed-shallow-map'

/** 构造计数 computed：返回 getter 结果与重算次数（每次真重算 runs+1）。 */
function countingComputed<T>(fn: () => T): { value: T; runs: () => number } {
  let runs = 0
  const c = computed(() => {
    runs += 1
    return fn()
  })
  return {
    get value() {
      return c.value
    },
    runs: () => runs,
  }
}

describe('createKeyedShallowMap', () => {
  it('同 key set 触发自身 computed；另一 key 的 computed 重算 0 次', () => {
    const map = createKeyedShallowMap<string>()
    map.set('a', 'v1')
    map.set('b', 'w1')

    const aComp = countingComputed(() => map.get('a'))
    const bComp = countingComputed(() => map.get('b'))
    expect(aComp.value).toBe('v1')
    expect(bComp.value).toBe('w1')
    expect(aComp.runs()).toBe(1)
    expect(bComp.runs()).toBe(1)

    map.set('a', 'v2')
    // 各自读一次：a 重算（1→2），b 命中缓存不重算（恒 1）——单键隔离核心不变量
    expect(aComp.value).toBe('v2')
    expect(bComp.value).toBe('w1')
    expect(aComp.runs()).toBe(2)
    expect(bComp.runs()).toBe(1)
  })

  it('新增 keyB 不触发已有 keyA 的 computed（键集推进不连坐已存在 key）', () => {
    const map = createKeyedShallowMap<string>()
    map.set('a', 'v1')

    const aComp = countingComputed(() => map.get('a'))
    expect(aComp.value).toBe('v1')

    map.set('b', 'w1')
    map.set('b', 'w2')
    expect(aComp.value).toBe('v1')
    expect(aComp.runs()).toBe(1)
    // 新 key 可读、无连坐
    expect(map.get('b')).toBe('w2')
    expect(aComp.runs()).toBe(1)
  })

  it('先读缺席 keyC 得 undefined，后续 set(keyC) 唤醒该 computed（缺席读者通路）', () => {
    const map = createKeyedShallowMap<string>()
    map.set('a', 'v1')

    const cComp = countingComputed(() => map.get('c'))
    expect(cComp.value).toBeUndefined()

    map.set('c', 'late')
    expect(cComp.value).toBe('late')
    expect(cComp.runs()).toBe(2)

    // 对照组：缺席读者只对「自己等的那次新增」敏感——keyA 已存在的读者不受键集推进影响
    const aComp = countingComputed(() => map.get('a'))
    expect(aComp.value).toBe('v1')
    map.set('d', 'other')
    expect(aComp.value).toBe('v1')
    expect(aComp.runs()).toBe(1)
  })

  it('Object.is 同值 set no-op：不触发自身 computed（幂等写零重算）', () => {
    const map = createKeyedShallowMap<{ id: number }>()
    const first = { id: 1 }
    map.set('a', first)

    const aComp = countingComputed(() => map.get('a'))
    expect(aComp.value).toEqual({ id: 1 })
    expect(aComp.runs()).toBe(1)

    const same = aComp.value
    if (same) map.set('a', same)
    expect(aComp.runs()).toBe(1)
  })

  it('delete：唤醒该 key 订阅者回到 undefined，摘除槽位（size/has/keys 收敛），不影响其他 key', () => {
    const map = createKeyedShallowMap<string>()
    map.set('a', 'v1')
    map.set('b', 'w1')

    const aComp = countingComputed(() => map.get('a'))
    const bComp = countingComputed(() => map.get('b'))
    expect(aComp.value).toBe('v1')
    expect(bComp.value).toBe('w1')

    expect(map.delete('a')).toBe(true)
    expect(map.delete('a')).toBe(false) // 重复删除幂等 false

    expect(aComp.value).toBeUndefined()
    expect(aComp.runs()).toBe(2)
    expect(bComp.value).toBe('w1')
    expect(bComp.runs()).toBe(1)

    // 槽位不残留：size/keys/has 收敛，重 set 后作为全新槽位工作
    expect(map.has('a')).toBe(false)
    expect(map.size).toBe(1)
    expect([...map.keys()]).toEqual(['b'])
    map.set('a', 'again')
    expect(aComp.value).toBe('again')
    expect(aComp.runs()).toBe(3)
    expect(bComp.runs()).toBe(1)
  })

  it('clear：唤醒所有订阅者回 undefined，键集清空（size 0 / keys 空）', () => {
    const map = createKeyedShallowMap<string>()
    map.set('a', 'v1')
    map.set('b', 'w1')

    const aComp = countingComputed(() => map.get('a'))
    const bComp = countingComputed(() => map.get('b'))
    expect(aComp.value).toBe('v1')
    expect(bComp.value).toBe('w1')

    map.clear()
    expect(aComp.value).toBeUndefined()
    expect(bComp.value).toBeUndefined()
    expect(aComp.runs()).toBe(2)
    expect(bComp.runs()).toBe(2)
    expect(map.size).toBe(0)
    expect([...map.keys()]).toEqual([])
    expect(map.has('a')).toBe(false)

    // 空 map 上 clear 幂等（零触发）
    map.clear()
    expect(aComp.runs()).toBe(2)
  })

  it('size / keys() / has() 键集响应式准确（增删驱动、同 key 值更新不驱动）', () => {
    const map = createKeyedShallowMap<string>()

    const sizeComp = countingComputed(() => map.size)
    const keysComp = countingComputed(() => [...map.keys()])
    const hasComp = countingComputed(() => map.has('a'))
    expect(sizeComp.value).toBe(0)
    expect(keysComp.value).toEqual([])
    expect(hasComp.value).toBe(false)

    map.set('a', 'v1')
    expect(sizeComp.value).toBe(1)
    expect(keysComp.value).toEqual(['a'])
    expect(hasComp.value).toBe(true)
    expect(sizeComp.runs()).toBe(2)
    expect(keysComp.runs()).toBe(2)
    expect(hasComp.runs()).toBe(2)

    // 同 key 值更新：键集未变，键集读者零重算
    map.set('a', 'v2')
    expect(sizeComp.value).toBe(1)
    expect(sizeComp.runs()).toBe(2)
    expect(keysComp.runs()).toBe(2)
    expect(hasComp.runs()).toBe(2)

    map.delete('a')
    expect(sizeComp.value).toBe(0)
    expect(keysComp.value).toEqual([])
    expect(hasComp.value).toBe(false)
    expect(sizeComp.runs()).toBe(3)
  })

  it('watch 同步订阅端到端：同 key set 触发回调，另一 key 写入不触发', () => {
    const map = createKeyedShallowMap<string>()
    map.set('a', 'v1')
    map.set('b', 'w1')

    const aSeen: (string | undefined)[] = []
    const stopA = watch(
      () => map.get('a'),
      (v) => {
        aSeen.push(v)
      },
      { flush: 'sync' },
    )
    const bSeen: (string | undefined)[] = []
    const stopB = watch(
      () => map.get('b'),
      (v) => {
        bSeen.push(v)
      },
      { flush: 'sync' },
    )

    map.set('a', 'v2')
    map.set('b', 'w2')
    map.delete('b')

    expect(aSeen).toEqual(['v2'])
    expect(bSeen).toEqual(['w2', undefined])

    stopA()
    stopB()
    map.set('a', 'v3')
    expect(aSeen).toEqual(['v2']) // 停止后不再触发
  })

  it('值不被深代理（ADR-0039 浅响应式边界）：V 为对象时 isReactive 为 false', () => {
    const map = createKeyedShallowMap<{ nested: number }>()
    const value = { nested: 1 }
    map.set('obj', value)
    expect(isReactive(map.get('obj'))).toBe(false)
    // 引用同一性保持（非代理副本）
    expect(map.get('obj')).toBe(value)
  })

  it('实例间零共享：两个 map 独立演化互不触发', () => {
    const m1 = createKeyedShallowMap<string>()
    const m2 = createKeyedShallowMap<string>()
    m1.set('a', 'm1')
    const aComp = countingComputed(() => m1.get('a'))
    expect(aComp.value).toBe('m1')

    m2.set('a', 'm2')
    expect(aComp.value).toBe('m1')
    expect(aComp.runs()).toBe(1)
    expect(m1.get('a')).toBe('m1')
    expect(m2.get('a')).toBe('m2')
    expect(m2.size).toBe(1)
    expect(m1.size).toBe(1)
  })
})
