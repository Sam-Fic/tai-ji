// extension mock 域 toggleFeature 单测（W0 子开关 mock 面）：
// - fixture 写入 features[].enabled + 权威快照 reply + onExtensions 广播；
// - 扩展/feature 未命中：不抛、不变更（mock 与 runtime reply 同形态）。
//
// fixture 是模块级共享状态：本文件对 features 的临时写入在用例内自恢复，
// 不污染其他 mock 域用例的 fixture 读取。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { extension, setMockTiming, resetMockTiming } from '../index'
import { type Timing } from '../run-send-stream'
import { fixtureExtensions } from '../settings-data.js'

const FAST_TIMING: Timing = {
  ack: 1, startGap: 1, chunk: 1, done: 1, switchCmd: 1, thinkingGap: 1,
  toolGap: 1, fileChangesGap: 1, retryGap: 1, bashDelay: 1,
}

beforeEach(() => {
  setMockTiming(FAST_TIMING)
})

afterEach(() => {
  resetMockTiming()
})

describe('extension mock — toggleFeature（W0 子开关）', () => {
  it('命中 feature：写 fixture enabled + reply 快照携带新值 + onExtensions 广播', async () => {
    const target = fixtureExtensions.find((e) => e.name === 'filesystem')!
    const restored = target.features
    target.features = [
      { id: 'plan', label: 'Plan', enabled: true },
      { id: 'todo', label: 'Todo', enabled: true },
    ]
    const broadcasts: number[] = []
    const un = extension.onExtensions(() => broadcasts.push(1))
    try {
      const reply = await extension.toggleFeature('filesystem', 'plan', false)
      const fs = reply.extensions.find((e) => e.name === 'filesystem')
      expect(fs?.features?.find((f) => f.id === 'plan')?.enabled).toBe(false)
      // 未动同扩展其他 feature
      expect(fs?.features?.find((f) => f.id === 'todo')?.enabled).toBe(true)
      // fixture 本体已写（权威快照 = fixture 投影）
      expect(target.features.find((f) => f.id === 'plan')?.enabled).toBe(false)
      // toggle 前的 onExtensions 注册在调用时已收到初始广播，toggle 后再广播一次
      expect(broadcasts.length).toBeGreaterThanOrEqual(2)
    } finally {
      target.features = restored
      un()
    }
  })

  it('扩展或 feature 未命中：resolve 快照（不抛、零变更）', async () => {
    const before = JSON.stringify(fixtureExtensions)
    const missExt = await extension.toggleFeature('no-such-ext', 'plan', false)
    expect(missExt.extensions.length).toBe(fixtureExtensions.length)
    const missFeature = await extension.toggleFeature('filesystem', 'no-such-feature', false)
    expect(missFeature.extensions.every((e) => typeof e.name === 'string')).toBe(true)
    expect(JSON.stringify(fixtureExtensions)).toBe(before)
  })
})
