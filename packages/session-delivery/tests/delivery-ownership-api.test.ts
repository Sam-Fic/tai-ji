/**
 * u1 所有权 API 全行为（D9③/D5②）：confirmDelivered / requeue / cancel / drain
 * 与判重 tombstone。
 *
 * - confirmDelivered：正规路径 / rebuild 直确认 / 幂等 / tombstone 产生
 * - requeue：多条保相对序至队首（D3 own 处置）/ queued 幂等 / 终态拒绝
 * - cancel：queued 全文快照（D-3 草稿恢复）/ delivering 收回失败事实优先 delivered /
 *   checked 挂起 reject
 * - drain：全量取回 + 全记 cancelled tombstone + 后续不投递 + 迟到回执安全
 * - tombstone 判重（D5②）：resync 重报已 delivered/cancelled 的 id 不重投；
 *   tombstone 全量保留不设窗口；未显式传 id 的消息不参与幂等（v1 兼容）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDelivery } from '../src/delivery.js'
import { makeMockPort, textMsg } from './helpers.js'

/** hold 拒 port（设计内等待）：条目受理前留守 queued 的构造器（warn 由用例自行静音）。 */
function makeHoldPort(): ReturnType<typeof makeMockPort> {
  return makeMockPort({
    send: () => ({ accepted: false as const, deferred: 'merge-commit-hold' as const }),
  })
}

describe('u1-api confirmDelivered', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('返回 true 且 tombstone 携带 lane/settledAt；二次调用幂等 false', () => {
    const port = makeMockPort()
    const handle = createDelivery(port)

    handle.send(textMsg('m1'), { id: 'u-1', lane: 'steer' })
    expect(handle.confirmDelivered('u-1')).toBe(true)
    expect(handle.entriesFull().tombstones).toEqual([
      { id: 'u-1', state: 'delivered', lane: 'steer', settledAt: expect.any(Number) },
    ])
    expect(handle.confirmDelivered('u-1')).toBe(false) // 幂等：已终态
    expect(handle.entriesFull().tombstones).toHaveLength(1)

    handle.dispose()
  })

  it('onSettled("delivered") 仅由本调用驱动（D9⑤），msg 为原始消息引用', () => {
    const onSettled = vi.fn()
    const port = makeMockPort()
    const handle = createDelivery(port, { onSettled })

    const msg = textMsg('m1', { dedupeKey: 'k1' })
    handle.send(msg, { id: 'u-1' })
    expect(onSettled).not.toHaveBeenCalled() // 受理不回调

    handle.confirmDelivered('u-1')
    expect(onSettled).toHaveBeenCalledTimes(1)
    expect(onSettled.mock.calls[0]![0]).toBe(msg)
    expect(onSettled.mock.calls[0]![1]).toBe('delivered')

    handle.dispose()
  })
})

describe('u1-api requeue', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('多条保相对序至队首：[B,A] 重排后重投序为 B、A、C（D3 保持原相对序）', () => {
    // hold 拒积累 A、B 入队；窗口结束 flush 整队成批投出受理
    let hold = true
    const port = makeMockPort({
      send: () => (hold ? { accepted: false as const, deferred: 'merge-commit-hold' as const } : undefined),
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    try {
      handle.send(textMsg('A'), { id: 'u-a' }) // hold 拒留守
      handle.send(textMsg('B'), { id: 'u-b' })

      // 窗口结束 → flush 整队成批 → A、B 双双受理 delivering（滞留形态）
      hold = false
      handle.flush()
      expect(handle.entriesFull().active.map((e) => e.state)).toEqual(['delivering', 'delivering'])

      // C 在 A、B 滞留期间入队（hold 拒留守）
      hold = true
      handle.send(textMsg('C'), { id: 'u-c' })

      // 对账回收：clear_queue 全收 → own 集 [B, A] 重排至队首（保 ids 相对序）→
      // 受理即出站下重排后立即整队成批重投，composed 顺序 = 队列序 = B、A、C
      hold = false
      expect(handle.requeue(['u-b', 'u-a'])).toBe(2)
      expect(port.sendCalls.at(-1)!.msg.payload.content).toBe('B\n\n---\n\nA\n\n---\n\nC')
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })

  it('queued 条目幂等跳过（已在队列），混合集只重排合法条目', () => {
    const port = makeHoldPort()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    try {
      handle.send(textMsg('A'), { id: 'u-a' }) // hold 拒留守 queued
      handle.send(textMsg('B'), { id: 'u-b' })

      // u-a 在队列（跳过）、u-x 未知（跳过）→ 重排数 0
      expect(handle.requeue(['u-a', 'u-x'])).toBe(0)
      // 队列序不变：A 仍在 B 前
      expect(handle.entriesFull().active.map((e) => e.id)).toEqual(['u-a', 'u-b'])
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })

  // [已不可达用例删除登记] 原「requeue 后 busy 时经 gate 排队，settled 边沿再投（不绕
  // gate 强发）」用例随忙闲门禁删除而不可达（受理即出站下重排后立即重投，无 gate 可绕），
  // 2026-10-23 投递域清理批次删除。

  it('撤销待收回条目拒绝重排：返回数不含它，留守原态且撤销标记不清（dmg-r1-2）', () => {
    let idle = true
    const port = makeMockPort({ isIdle: () => idle })
    const handle = createDelivery(port)

    handle.send(textMsg('A'), { id: 'u-a' }) // idle 立即投 → 受理 delivering
    expect(handle.entriesFull().active[0]!.state).toBe('delivering')
    expect(handle.cancel('u-a').kind).toBe('reclaim-requested') // 标记待收回

    // 对账器回收重排：待收回条目被拒（重排会清撤销标记复活消息）
    idle = false
    expect(handle.requeue(['u-a'])).toBe(0)
    expect(handle.entriesFull().active).toMatchObject([{ id: 'u-a', state: 'delivering' }])

    // 意图留守下撤销仍可兑现：收回确认（再次 cancel）终态
    idle = true
    expect(handle.cancel('u-a').kind).toBe('cancelled')
    expect(handle.entriesFull().active).toHaveLength(0)
    expect(handle.entriesFull().tombstones).toMatchObject([{ id: 'u-a', state: 'cancelled' }])

    handle.dispose()
  })
})

describe('u1-api cancel', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('cancelled 快照含 payload 全文（D-3：草稿恢复依赖全文）', () => {
    const port = makeHoldPort()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    try {
      handle.send(textMsg('full text to restore', { dedupeKey: 'k1' }), { id: 'u-1' }) // hold 拒留守
      const result = handle.cancel('u-1')

      expect(result.kind).toBe('cancelled')
      if (result.kind === 'cancelled') {
        expect(result.entry.payload).toEqual({ kind: 'text', content: 'full text to restore' })
        expect(result.entry.settledAt).toBeTypeOf('number')
      }
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })

  it('delivering 撤销后文本实际进 transcript：confirmDelivered 事实优先转 delivered', () => {
    const onSettled = vi.fn()
    const port = makeMockPort()
    const handle = createDelivery(port, { onSettled })

    handle.send(textMsg('m1'), { id: 'u-1' })
    expect(handle.cancel('u-1').kind).toBe('reclaim-requested') // 标记待收回

    // 收回失败但 message_end 到达（文本已进 transcript）→ delivered 事实 > cancel 意图
    expect(handle.confirmDelivered('u-1')).toBe(true)
    expect(handle.entriesFull().active).toHaveLength(0)
    expect(handle.entriesFull().tombstones[0]).toMatchObject({ id: 'u-1', state: 'delivered' })
    expect(onSettled).toHaveBeenCalledWith(expect.anything(), 'delivered')

    handle.dispose()
  })

  it('checked 条目 cancel：挂起 promise reject（不留悬挂）', async () => {
    let sendResolve: (() => void) | undefined
    const port = makeMockPort({
      send: () => new Promise<void>((resolve) => { sendResolve = resolve }),
    })
    const handle = createDelivery(port)

    const promise = handle.sendChecked(textMsg('m1'), { id: 'u-1' })
    // 出站在途（queued）即撤：本地移除 + waiter reject
    expect(handle.cancel('u-1').kind).toBe('cancelled')
    await expect(promise).rejects.toThrow('delivery cancelled: u-1')
    expect(handle.entriesFull().active).toHaveLength(0)

    // 迟到的受理回执不炸（条目已不在册）
    sendResolve!()
    await vi.advanceTimersByTimeAsync(0)

    handle.dispose()
  })

  it('出站批次中 cancel 后，迟到受理回执不转移（在册检查）', async () => {
    const resolvers: (() => void)[] = []
    const port = makeMockPort({
      send: () => new Promise<void>((resolve) => { resolvers.push(resolve) }),
    })
    const handle = createDelivery(port)

    handle.send(textMsg('m1'), { id: 'u-1' })
    handle.send(textMsg('m2'), { id: 'u-2' })
    // u-1 在第 1 批出站在途；撤第 1 条（本地移除），u-2 留队
    expect(handle.cancel('u-1').kind).toBe('cancelled')

    resolvers[0]!() // 第 1 批（u-1）的受理回执迟到到达
    await vi.advanceTimersByTimeAsync(0)
    // 第 1 条已 cancelled 不转移复活；u-2 经 pump 走第 2 批出站在途
    expect(handle.entriesFull().active.map((e) => e.id)).toEqual(['u-2'])
    expect(handle.entriesFull().active[0]!.state).toBe('queued')

    resolvers[1]!() // u-2 受理
    await vi.advanceTimersByTimeAsync(0)
    expect(handle.entriesFull().active[0]!.state).toBe('delivering')

    handle.dispose()
  })

  // [已不可达用例删除登记] 原「出站批次错误重试窗口内 cancel：backoff 到期重试不重发
  // 已取消条目（dmg-r1-1）」与「出站批次重试窗口内 cancel 唯一条目：backoff 到期按空
  // 收尾」两用例随 backoff 重试链退役而不可达（无重试窗口；dmg-r1-1 的终态同步摘批
  // 防线由「出站批次中 cancel 后，迟到受理回执不转移（在册检查）」用例继续锁定），
  // 2026-10-05 投递域清理批次删除。
})

describe('u1-api confirmAccepted（分段受理登记，dmg-r1-4）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('批内 queued 条目受理登记：转 delivering + 出批 + checked waiter 受理口径 resolve', async () => {
    let sendResolve: (() => void) | undefined
    const port = makeMockPort({
      send: () => new Promise<void>((resolve) => { sendResolve = resolve }),
    })
    const handle = createDelivery(port)

    const promise = handle.sendChecked(textMsg('m1'), { id: 'u-1' })
    expect(handle.entriesFull().active[0]!.state).toBe('queued')
    expect(handle.confirmAccepted('u-1')).toBe(true)
    expect(handle.entriesFull().active[0]!.state).toBe('delivering')
    await expect(promise).resolves.toBeUndefined() // 受理口径 settle（D9⑤）

    // 迟到的批次受理回执：已登记条目不二次转移、不炸
    sendResolve!()
    await vi.advanceTimersByTimeAsync(0)
    expect(handle.entriesFull().active[0]!.state).toBe('delivering')

    // 送达回执照常驱动 delivered（受理 ≠ 送达，两阶段第二阶段不变）
    expect(handle.confirmDelivered('u-1')).toBe(true)
    expect(handle.entriesFull().tombstones).toMatchObject([{ id: 'u-1', state: 'delivered' }])

    handle.dispose()
  })

  it('非出站批成员（在途防重挂起）与未知 id 登记拒绝：不转移不 settle', async () => {
    // 在途防重挂起的 queued 条目未触达底层通道，登记即虚报受理（拒）
    let sendResolve: (() => void) | undefined
    const port = makeMockPort({
      send: () => new Promise<void>((resolve) => { sendResolve = resolve }),
    })
    const handle = createDelivery(port)
    try {
      const p1 = handle.sendChecked(textMsg('m0'), { id: 'u-0' }) // 第 1 条出站在途（批成员）
      handle.send(textMsg('m1'), { id: 'u-1' }) // 在途防重：挂起 queued，不在出站批内
      expect(handle.confirmAccepted('u-1')).toBe(false)
      expect(handle.confirmAccepted('u-unknown')).toBe(false)
      expect(handle.entriesFull().active.find((e) => e.id === 'u-1')!.state).toBe('queued')

      sendResolve!()
      await vi.advanceTimersByTimeAsync(0)
      await p1
    } finally {
      handle.dispose()
    }
  })
})

describe('u1-api drain', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('混合队列全量取回：queued + delivering + failed 全返回，条目清空 + 全记 cancelled tombstone', () => {
    // 构造：A 受理 delivering；B、C hold 拒留守 queued；failInFlight 将 A 转 failed
    const port = makeMockPort({
      send: (m) => {
        if (m.payload.kind === 'text' && m.payload.content === 'A') return undefined
        return { accepted: false as const, deferred: 'merge-commit-hold' as const }
      },
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    try {
      handle.send(textMsg('A'), { id: 'u-a' }) // 受理即出站 → delivering
      expect(handle.entriesFull().active[0]!.state).toBe('delivering')

      handle.send(textMsg('B'), { id: 'u-b' }) // hold 拒留守 queued
      handle.send(textMsg('C'), { id: 'u-c' })
      // 断连终局：A 在途转 failed（failed 唯一产生方 = failInFlight，ADR-0122）；
      // queued 条目不触碰（B/C 留守队列）
      expect(handle.failInFlight('pi connection lost')).toBe(1)
      expect(handle.entriesFull().active.map((e) => e.state)).toEqual(['failed', 'queued', 'queued'])

      const drained = handle.drain()
      expect(drained.map((d) => d.id)).toEqual(['u-a', 'u-b', 'u-c'])
      expect(drained.map((d) => (d.payload.kind === 'text' ? d.payload.content : ''))).toEqual([
        'A',
        'B',
        'C',
      ])
      expect(handle.entriesFull().active).toHaveLength(0)
      expect(handle.entriesFull().tombstones.map((t) => t.state)).toEqual([
        'cancelled',
        'cancelled',
        'cancelled',
      ])
      expect(handle.depth()).toBe(0)
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })

  it('drain 后无后续投递（port.send 不再被调），同 id 重报被 tombstone 吞', () => {
    const port = makeHoldPort()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    try {
      handle.send(textMsg('A'), { id: 'u-a' }) // hold 拒留守
      handle.send(textMsg('B'), { id: 'u-b' })
      expect(port.sendCalls).toHaveLength(2) // hold 拒尝试

      expect(handle.drain()).toHaveLength(2)
      const callsAfterDrain = port.sendCalls.length

      // drain 后外部 flush / 定时推进均不投（ADR-0122：零周期 timer）
      handle.flush()
      vi.advanceTimersByTime(60_000)
      expect(port.sendCalls).toHaveLength(callsAfterDrain)

      // resync 重报同 id：cancelled tombstone 去重
      handle.send(textMsg('A'), { id: 'u-a' })
      expect(port.sendCalls).toHaveLength(callsAfterDrain)
      expect(handle.entriesFull().active).toHaveLength(0)
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })

  it('drain 时挂起 checked reject；出站批迟到回执安全吸收', async () => {
    let sendResolve: (() => void) | undefined
    const port = makeMockPort({
      send: () => new Promise<void>((resolve) => { sendResolve = resolve }),
    })
    const handle = createDelivery(port)

    const promise = handle.sendChecked(textMsg('m1'), { id: 'u-1' })
    const drained = handle.drain()
    expect(drained).toHaveLength(1)
    await expect(promise).rejects.toThrow('delivery drained')

    // 迟到受理：条目已不在册，无转移无炸
    sendResolve!()
    await vi.advanceTimersByTimeAsync(0)
    expect(handle.entriesFull().active).toHaveLength(0)
    expect(handle.entriesFull().tombstones[0]).toMatchObject({ id: 'u-1', state: 'cancelled' })

    handle.dispose()
  })

  it('空 drain 返回空数组（幂等安全）', () => {
    const port = makeMockPort()
    const handle = createDelivery(port)

    expect(handle.drain()).toEqual([])
    expect(handle.drain()).toEqual([]) // 二次 drain 幂等

    handle.dispose()
  })
})

describe('u1-api tombstone 判重（D5②）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('resync 重报已 delivered 的 id：吞掉不重投（tombstone 去重）', () => {
    const port = makeMockPort()
    const handle = createDelivery(port)

    handle.send(textMsg('m1'), { id: 'u-1' })
    handle.confirmDelivered('u-1')
    expect(port.sendCalls).toHaveLength(1)

    // 断连重连后 renderer resync 重报同 clientUuid
    handle.send(textMsg('m1'), { id: 'u-1' })
    expect(port.sendCalls).toHaveLength(1) // 不重投
    expect(handle.entriesFull().active).toHaveLength(0)
    expect(handle.entriesFull().tombstones).toHaveLength(1)

    handle.dispose()
  })

  it('resync 重报活跃集中的 id：吞掉不重复入队（重放风暴去重）', () => {
    const port = makeMockPort({ isIdle: () => false })
    const handle = createDelivery(port)

    handle.send(textMsg('m1'), { id: 'u-1' })
    handle.send(textMsg('m1'), { id: 'u-1' }) // 同 id 重报（活跃条目在册）
    expect(handle.entriesFull().active).toHaveLength(1)

    handle.dispose()
  })

  it('cancelled tombstone 防复活：cancel 确认帧丢失窗口内 resync 重报不重投', () => {
    const port = makeMockPort()
    const handle = createDelivery(port)

    handle.send(textMsg('m1'), { id: 'u-1' }) // 受理即出站 → delivering
    handle.cancel('u-1') // 两段式首调：标记待收回
    handle.cancel('u-1') // 收回确认 → cancelled tombstone

    handle.send(textMsg('m1'), { id: 'u-1' }) // resync 重报已撤销消息
    expect(port.sendCalls).toHaveLength(1) // 重报被吞（仅首拍一次）
    expect(handle.entriesFull().active).toHaveLength(0)

    handle.dispose()
  })

  it('sendChecked 同 id 重报：幂等 resolve（不 reject 不重投）', async () => {
    const port = makeMockPort()
    const handle = createDelivery(port)

    await expect(handle.sendChecked(textMsg('m1'), { id: 'u-1' })).resolves.toBeUndefined()
    handle.confirmDelivered('u-1')

    // 二次重报：已见 tombstone → 静默 resolve
    await expect(handle.sendChecked(textMsg('m1'), { id: 'u-1' })).resolves.toBeUndefined()
    expect(port.sendCalls).toHaveLength(1)

    handle.dispose()
  })

  it('未显式传 id 的消息不参与幂等判重（v1「无 dedupe 配置不去重」语义保持）', () => {
    const port = makeMockPort()
    const handle = createDelivery(port)

    // 申报 acceptance（受理即落地）：焦点是判重语义，避免首条 delivering 挂住 gate
    handle.send(textMsg('same'), { receiptAnchor: 'acceptance' })
    handle.send(textMsg('same'), { receiptAnchor: 'acceptance' }) // 同内容、无 id、无 dedupe 配置 → 都投
    expect(port.sendCalls).toHaveLength(2)

    handle.dispose()
  })

  it('tombstone 全量保留不设窗口：>50 条 delivered 后判重锚不丢（D5② 正确性不依赖派生视图窗口）', () => {
    const port = makeMockPort()
    const handle = createDelivery(port)

    for (let i = 0; i < 60; i++) {
      handle.send(textMsg(`m${i}`), { id: `u-${i}` })
      handle.confirmDelivered(`u-${i}`)
    }

    // 判重表 60 条全量（含最早 10 条——派生视图窗口只留 50 条完整条目）
    expect(handle.entriesFull().tombstones).toHaveLength(60)
    handle.send(textMsg('m0'), { id: 'u-0' }) // 最早的 id 重报仍被吞
    expect(port.sendCalls).toHaveLength(60)

    handle.dispose()
  })
})
