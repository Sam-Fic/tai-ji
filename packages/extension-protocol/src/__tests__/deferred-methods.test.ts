/**
 * Host Bridge 延迟方法登记表单测（file-gate 补测：deferred-methods.ts 全分支）。
 * 纯内存模块：跨 bundle 槽（Symbol.for）、幂等覆盖、flush 计数与版本守卫。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  installDeferredMethods,
  registerDeferredMethod,
} from '../core/host-bridge/deferred-methods.js'

type RegistryShape = { version: number; entries: Map<string, unknown> }

function rawSlot(): RegistryShape | undefined {
  const slot: unknown = Reflect.get(globalThis as Record<symbol, unknown>, Symbol.for('taiji.pi-bridge.deferred-methods'))
  if (typeof slot !== 'object' || slot === null) return undefined
  return slot as RegistryShape
}

afterEach(() => {
  // 槽是进程级单例：每个用例后清空，防跨用例串扰（无清理 API，直接摘槽）
  Reflect.set(globalThis as Record<symbol, unknown>, Symbol.for('taiji.pi-bridge.deferred-methods'), undefined)
  vi.restoreAllMocks()
})

function makeChannel() {
  const registered: Array<{ owner: string; method: string; handler: DeferredHandler }> = []
  type DeferredHandler = (params: unknown, signal: AbortSignal) => Promise<unknown> | unknown
  return {
    registered,
    registerMethod(owner: string, method: string, handler: DeferredHandler): () => void {
      registered.push({ owner, method, handler })
      return () => {}
    },
  }
}

describe('deferred-methods registry', () => {
  it('registerDeferredMethod：登记进进程级槽（owner+method 复合键）', () => {
    const handler = (params: unknown) => params
    registerDeferredMethod('subagent-workflow', 'subagent.batch', handler)
    const slot = rawSlot()
    expect(slot).toBeDefined()
    expect(slot?.version).toBe(1)
    expect(slot?.entries.has('subagent-workflow\u0000subagent.batch')).toBe(true)
  })

  it('同 owner+method 重复登记幂等覆盖（后写胜出，不产生重复条目）', () => {
    const first = (params: unknown) => params
    const second = (params: unknown) => `v2:${String(params)}`
    registerDeferredMethod('canvas', 'canvas.enter', first)
    registerDeferredMethod('canvas', 'canvas.enter', second)
    const slot = rawSlot()
    expect(slot?.entries.size).toBe(1)
  })

  it('不同 owner 同方法名是两个独立条目（复合键区分）', () => {
    registerDeferredMethod('a', 'shared.method', (p) => p)
    registerDeferredMethod('b', 'shared.method', (p) => p)
    expect(rawSlot()?.entries.size).toBe(2)
  })

  it('installDeferredMethods：空登记表返回 0 且不触碰通道', () => {
    const ch = makeChannel()
    expect(installDeferredMethods(ch)).toBe(0)
    expect(ch.registered).toEqual([])
  })

  it('installDeferredMethods：全量 flush 并返回安装数量（handler 引用透传）', () => {
    const h1 = (params: unknown) => params
    const h2 = async (params: unknown) => params
    registerDeferredMethod('goal', 'plan.enter', h1)
    registerDeferredMethod('notify', 'collect.run', h2)
    const ch = makeChannel()
    const installed = installDeferredMethods(ch)
    expect(installed).toBe(2)
    expect(ch.registered.map((r) => `${r.owner}/${r.method}`).sort()).toEqual([
      'goal/plan.enter',
      'notify/collect.run',
    ])
    expect(ch.registered.find((r) => r.owner === 'goal')?.handler).toBe(h1)
    expect(ch.registered.find((r) => r.owner === 'notify')?.handler).toBe(h2)
  })

  it('重复 flush 幂等无害（再次安装返回同数量，语义对齐 channel.registerMethod 覆盖）', () => {
    registerDeferredMethod('goal', 'plan.enter', (p) => p)
    const ch = makeChannel()
    expect(installDeferredMethods(ch)).toBe(1)
    expect(installDeferredMethods(ch)).toBe(1)
    expect(ch.registered.length).toBe(2)
  })

  it('槽形态守卫：version 不匹配或 entries 非 Map 的旧槽被忽略重建（防御跨世代 bundle）', () => {
    // 伪造旧世代槽：version 漂移
    Reflect.set(globalThis as Record<symbol, unknown>, Symbol.for('taiji.pi-bridge.deferred-methods'), {
      version: 0,
      entries: 'not-a-map',
    })
    const ch = makeChannel()
    registerDeferredMethod('fresh', 'm', (p) => p)
    expect(installDeferredMethods(ch)).toBe(1)
    // 旧槽已被 fresh 覆盖为 version 1
    expect(rawSlot()?.version).toBe(1)
  })
})
