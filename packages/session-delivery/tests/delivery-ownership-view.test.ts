/**
 * u1 双视图派生（D9②/D5③）+ onChange 订阅 + TextPayload.images 透传（D9④）+
 * onSettled 口径时点（D9⑤：sendChecked 受理即 resolve，送达确认不阻塞 checked 返回）+
 * depth() 诊断口径。
 *
 * [已不可达用例删除登记] 原「images 合批」用例的 mergeWindowMs 配置前提随合批窗口
 * 删除而不可达，2026-10-23 投递域清理批次删除——images 成批透传改以 deferred
 * 积累形态锁定（内核 doSend 成批路径不变）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDelivery } from '../src/delivery.js'
import { makeMockPort, textMsg } from './helpers.js'
import type { DeliveryEntryState } from '../src/types.js'

/** hold 拒 port（设计内等待）：条目受理前留守 queued 的构造器（warn 由用例自行静音）。 */
function makeHoldPort(hold: () => boolean): ReturnType<typeof makeMockPort> {
  return makeMockPort({
    send: () => (hold() ? { accepted: false as const, deferred: 'merge-commit-hold' as const } : undefined),
  })
}

describe('u1-view 双视图派生（D9②/D5③）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('全量视图：活跃条目完整字段 + 全部 tombstone；派生视图 = 活跃全量 + delivered 最近 N 条', () => {
    const port = makeHoldPort(() => true)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    try {
      // 3 条 delivered（hold 拒留守 queued 后直确认——扩展① rebuild 形态）
      for (const id of ['u-1', 'u-2', 'u-3']) {
        handle.send(textMsg(id), { id })
        handle.confirmDelivered(id)
      }
      // 1 条 queued（hold 拒留守）
      handle.send(textMsg('pending'), { id: 'u-4' })

      // 全量视图（entriesFull）
      const full = handle.entriesFull()
      expect(full.active.map((e) => e.id)).toEqual(['u-4'])
      expect(full.active[0]).toMatchObject({
        id: 'u-4',
        state: 'queued',
        lane: 'direct',
        payload: { kind: 'text', content: 'pending' },
        createdAt: expect.any(Number),
        updatedAt: expect.any(Number),
      })
      expect(full.tombstones.map((t) => t.id)).toEqual(['u-1', 'u-2', 'u-3'])

      // 派生视图（projection）：活跃全量 + delivered 全部（3 < 默认窗口 50）
      const proj = handle.projection()
      expect(proj.entries.map((e) => e.id)).toEqual(['u-4', 'u-1', 'u-2', 'u-3'])
      expect(proj.entries.map((e) => e.state)).toEqual<DeliveryEntryState[]>([
        'queued',
        'delivered',
        'delivered',
        'delivered',
      ])
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })

  it('派生视图窗口恒 50：56 条 delivered 只保留最近 50 条完整条目', () => {
    const port = makeMockPort()
    const handle = createDelivery(port)

    for (let i = 0; i < 56; i++) {
      handle.send(textMsg(`m${i}`), { id: `u-${i}` })
      handle.confirmDelivered(`u-${i}`)
    }

    const proj = handle.projection()
    expect(proj.entries).toHaveLength(50) // 派生视图窗口恒 50（DEFAULT_DELIVERED_WINDOW）
    expect(proj.entries.map((e) => e.id)).toEqual(
      Array.from({ length: 50 }, (_, i) => `u-${i + 6}`), // 最近 50 条：u-6..u-55
    )
    // 全量视图 tombstone 不受窗口影响（判重正确性不依赖展示窗口）
    expect(handle.entriesFull().tombstones).toHaveLength(56)

    handle.dispose()
  })

  it('cancelled 不进派生视图（D5③）；tombstone 全量视图可见', () => {
    const port = makeHoldPort(() => true)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    try {
      handle.send(textMsg('kept'), { id: 'u-1' }) // hold 拒留守 queued
      handle.send(textMsg('revoked'), { id: 'u-2' })
      handle.cancel('u-2')

      const proj = handle.projection()
      expect(proj.entries.map((e) => e.id)).toEqual(['u-1']) // cancelled 不进派生视图
      expect(handle.entriesFull().tombstones.map((t) => t.id)).toEqual(['u-2']) // 判重表可见
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })

  it('快照防御性：修改 entries() 返回对象不影响内核状态', () => {
    const port = makeMockPort()
    const handle = createDelivery(port)

    handle.send(textMsg('m1'), { id: 'u-1' })
    const full = handle.entriesFull()
    ;(full.active[0] as { state: string }).state = 'failed' // 越权改动快照
    expect(handle.entriesFull().active[0]!.state).toBe('delivering') // 内核不受影响（同步受理后的真实态）

    handle.dispose()
  })

  it('派生视图条目为完整条目（delivered 含 payload 全文，D5③「完整条目」）', () => {
    const port = makeMockPort()
    const handle = createDelivery(port)

    handle.send(textMsg('full body', { dedupeKey: 'k1' }), { id: 'u-1' })
    handle.confirmDelivered('u-1')

    const proj = handle.projection()
    expect(proj.entries).toHaveLength(1)
    expect(proj.entries[0]).toMatchObject({
      id: 'u-1',
      state: 'delivered',
      payload: { kind: 'text', content: 'full body' },
    })

    handle.dispose()
  })
})

describe('u1-view onChange 订阅（state topic 装配）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('条目创建/受理/送达/撤销各触发一次变更，幂等吞不触发，退订后不再触发', () => {
    const port = makeMockPort()
    const handle = createDelivery(port)
    const events: string[] = []
    const unsub = handle.onChange(() => events.push('change'))

    handle.send(textMsg('m1'), { id: 'u-1' }) // 创建 + 同步受理（两次状态变更）
    expect(events).toHaveLength(2)

    handle.send(textMsg('m1'), { id: 'u-1' }) // 幂等吞：不触发
    expect(events).toHaveLength(2)

    handle.confirmDelivered('u-1') // 送达
    expect(events).toHaveLength(3)

    handle.send(textMsg('m2'), { id: 'u-2' }) // 创建 + 受理（累计 5）
    handle.requeue(['u-2']) // 回收重排(#6) + idle 立即重投受理(#7)（累计 7）
    expect(events).toHaveLength(7)

    handle.cancel('u-2') // 撤销（累计 8）
    expect(events).toHaveLength(8)

    unsub()
    handle.send(textMsg('m3'), { id: 'u-3' })
    expect(events).toHaveLength(8) // 退订后不触发（累计保持）

    handle.dispose()
  })

  it('failInFlight failed 终态触发 onChange（创建 + 受理 + 终态）', () => {
    const port = makeMockPort()
    const handle = createDelivery(port)
    let changes = 0
    handle.onChange(() => changes++)

    // 同步链：创建(#1) → 受理转 delivering(#2) → failInFlight failed 终态(#3)
    handle.send(textMsg('m1'), { id: 'u-1' })
    expect(changes).toBe(2)
    expect(handle.failInFlight('pi connection lost')).toBe(1)
    expect(changes).toBe(3)

    handle.dispose()
  })

  it('drain 清空触发一次；dispose 后订阅清空不触发', () => {
    const port = makeHoldPort(() => true)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    let changes = 0
    try {
      handle.onChange(() => changes++)

      handle.send(textMsg('m1'), { id: 'u-1' }) // hold 拒留守：仅创建 1 次
      expect(changes).toBe(1)
      handle.drain()
      expect(changes).toBe(2)

      handle.dispose()
      // dispose 后 handle 不再产生变更（send 短路）
      handle.send(textMsg('m2'), { id: 'u-2' })
      expect(changes).toBe(2)
    } finally {
      warnSpy.mockRestore()
    }
  })
})

describe('u1-view TextPayload.images 透传（D9④）', () => {
  const images = [
    { data: 'base64-a', mimeType: 'image/png' },
    { data: 'base64-b', mimeType: 'image/jpeg' },
  ]

  it('单条 send：images 原样透传到 port.send', () => {
    const port = makeMockPort()
    const handle = createDelivery(port)

    handle.send({ payload: { kind: 'text', content: 'with image', images } }, { id: 'u-1' })
    expect(port.sendCalls[0]!.msg.payload).toEqual({
      kind: 'text',
      content: 'with image',
      images,
    })

    handle.dispose()
  })

  it('sendChecked：images 透传', async () => {
    const port = makeMockPort()
    const handle = createDelivery(port)

    await handle.sendChecked({ payload: { kind: 'text', content: 'checked img', images } })
    expect(port.sendCalls[0]!.msg.payload).toEqual({
      kind: 'text',
      content: 'checked img',
      images,
    })

    handle.dispose()
  })

  it('多条 text 积累成批：images 各条保序拼接（内核不剥离）', () => {
    let hold = true
    const port = makeHoldPort(() => hold)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    try {
      handle.send({ payload: { kind: 'text', content: 'a', images: [images[0]!] } }, { id: 'u-1' })
      handle.send({ payload: { kind: 'text', content: 'b', images: [images[1]!] } }, { id: 'u-2' })

      // 窗口外触发（外部 flush）：积累队列成批出站
      hold = false
      handle.flush()

      expect(port.sendCalls).toHaveLength(3) // 2 次 hold 拒 + 1 次成批出站
      expect(port.sendCalls[2]!.msg.payload).toEqual({
        kind: 'text',
        content: 'a\n\n---\n\nb',
        images,
      })
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })
})

describe('u1-view D9⑤ 口径时点：sendChecked 受理即 resolve（送达确认不阻塞）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('checked promise 在受理时点 resolve，无需等待 confirmDelivered', async () => {
    let resolved = false
    const port = makeMockPort()
    const handle = createDelivery(port)

    const promise = handle.sendChecked(textMsg('m1'), { id: 'u-1' }).then(() => {
      resolved = true
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(resolved).toBe(true) // 受理成功即 resolve
    // 条目仍 delivering 等送达回执（送达口径的 onSettled 尚未发生）
    expect(handle.entriesFull().active[0]!.state).toBe('delivering')

    await promise
    handle.dispose()
  })

  it('checked 条目的 onSettled("delivered") 同样等 confirmDelivered（口径统一）', async () => {
    const onSettled = vi.fn()
    const port = makeMockPort()
    const handle = createDelivery(port, { onSettled })

    await handle.sendChecked(textMsg('m1'), { id: 'u-1' })
    expect(onSettled).not.toHaveBeenCalled() // 受理不回调（checked 例外只针对 promise resolve）

    handle.confirmDelivered('u-1')
    expect(onSettled).toHaveBeenCalledTimes(1)
    expect(onSettled.mock.calls[0]![1]).toBe('delivered')

    handle.dispose()
  })

  it('送达回执长时间不到：checked 早已返回，条目稳定 delivering（不误报）', async () => {
    const port = makeMockPort()
    const handle = createDelivery(port)

    await handle.sendChecked(textMsg('m1'), { id: 'u-1' })
    vi.advanceTimersByTime(70_000) // 远超任何窗口
    expect(handle.entriesFull().active[0]!.state).toBe('delivering') // 不自动升级 delivered

    handle.dispose()
  })
})

describe('u1-view 机制保持抽查（dispose 短路）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  // [已不可达用例删除登记] 原「30s watchdog：settled 丢失时复核投递」随 watchdog 定时
  // 复核路径退役（ADR-0122——busy 留守归 settled 边沿与外部触发，不建定时兜底）而不可达，
  // 2026-10-05 投递域清理批次删除。

  it('dispose 语义保持：清条目集（含 tombstone），不触发 onSettled，checked reject', async () => {
    const onSettled = vi.fn()
    let sendResolve: (() => void) | undefined
    const port = makeMockPort({
      send: () => new Promise<void>((resolve) => { sendResolve = resolve }),
    })
    const handle = createDelivery(port, { onSettled })

    handle.send(textMsg('m1'), { id: 'u-1' }) // 在途
    handle.send(textMsg('m2'), { id: 'u-2' }) // 队列
    const pending = handle.sendChecked(textMsg('m3'), { id: 'u-3' })

    handle.dispose()
    expect(handle.entriesFull().active).toHaveLength(0)
    expect(handle.entriesFull().tombstones).toHaveLength(0) // 随 handle 释放（D5②）
    expect(onSettled).not.toHaveBeenCalled()
    await expect(pending).rejects.toThrow('delivery handle disposed')
    expect(handle.confirmDelivered('u-1')).toBe(false) // disposed 后 no-op
    expect(handle.drain()).toEqual([])

    sendResolve?.() // 迟到回执不炸
    await vi.advanceTimersByTimeAsync(0)
  })
})

describe('u1-view depth 诊断（v1 口径：未受理条目数）', () => {
  it('反映当前待投队列深度（受理转 delivering 后不计）', () => {
    let hold = true
    const port = makeHoldPort(() => hold)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    try {
      expect(handle.depth()).toBe(0)
      handle.send(textMsg('m1')) // hold 拒留守
      expect(handle.depth()).toBe(1)
      handle.send(textMsg('m2'))
      expect(handle.depth()).toBe(2)

      hold = false
      handle.flush()
      expect(handle.depth()).toBe(0) // 受理转 delivering 后不计
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
    expect(handle.depth()).toBe(0)
  })
})
