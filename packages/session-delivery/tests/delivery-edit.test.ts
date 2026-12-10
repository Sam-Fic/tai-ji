/**
 * edit 原语全行为（chat-flow-consistency D6：原位替换——id 与排队位置均不变）：
 *
 * - queued 替换：payload 换新、位置不动、释放持有后出站文本 = 新内容（保位语义）
 * - delivering 替换：registry 收回路径（clear_queue 收回后、requeue 前）的合法窗口
 * - failed 替换：留守行编辑（E7），替换后由调用方 requeue 重投
 * - 拒绝面：终态（delivered/cancelled）、未知 id、queued 且在出站批**且已申报交接**
 *   （markHandoffStarted——文本可能已进底层通道，双投防御）；未交接的批内挂起（持有窗）
 *   放行（C04-5：替换即新文本出站）、disposed
 * - msg.payload 同步替换（onSettled per-message 契约：消费方拿到替换后内容）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDelivery } from '../src/delivery.js'
import { makeMockPort, textMsg, MemoryDeliveryStore } from './helpers.js'
import type { DeliveryStoreRecord } from '../src/types.js'

/** hold 拒 port（设计内等待）：条目留守 queued 的构造器（warn 由用例自行静音）。 */
function makeHoldPort(): ReturnType<typeof makeMockPort> {
  return makeMockPort({
    send: () => ({ accepted: false as const, deferred: 'merge-commit-hold' as const }),
  })
}

describe('kernel edit 原语（chat-flow-consistency D6）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('queued 替换：payload 换新、id 与位置不变，出站文本 = 新内容', () => {
    const port = makeHoldPort()
    const handle = createDelivery(port)
    handle.send(textMsg('A 原文'), { id: 'u-A', lane: 'steer' })
    handle.send(textMsg('B 原文'), { id: 'u-B', lane: 'steer' })
    expect(handle.depth()).toBe(2)

    // 替换 A：B 保持在 A 之后（位置不动）
    expect(handle.edit('u-A', { kind: 'text', content: "A' 新文" })).toBe(true)
    const active = handle.entriesFull().active
    expect(active.map((e) => e.id)).toEqual(['u-A', 'u-B'])
    expect(active[0]!.payload).toEqual({ kind: 'text', content: "A' 新文" })

    // 释放持有重投：出站顺序不变（A 先出），A 的出站文本 = 新内容、B = 原文
    handle.flush()
    expect(port.sendCalls.length).toBeGreaterThanOrEqual(2)
    expect(port.sendCalls[0]!.msg.payload).toEqual({ kind: 'text', content: "A' 新文" })
    handle.dispose()
  })

  it('delivering 替换（收回路径窗口）：true 且 payload 换新', () => {
    const port = makeMockPort()
    const handle = createDelivery(port)
    handle.send(textMsg('在途原文'), { id: 'u-1', lane: 'steer' })
    // 受理即出站（v3 唯一出站形态）→ delivering
    expect(handle.entriesFull().active[0]!.state).toBe('delivering')
    expect(handle.edit('u-1', { kind: 'text', content: '在途新文' })).toBe(true)
    expect(handle.entriesFull().active[0]!.payload).toEqual({ kind: 'text', content: '在途新文' })
    expect(handle.entriesFull().active[0]!.state).toBe('delivering')
    handle.dispose()
  })

  it('failed 替换（E7 留守行编辑）：true；调用方 requeue 后出站 = 新内容', () => {
    const port = makeMockPort()
    const handle = createDelivery(port)
    handle.send(textMsg('失败原文'), { id: 'u-1', lane: 'steer' })
    expect(handle.failInFlight('pi connection lost')).toBe(1)
    expect(handle.edit('u-1', { kind: 'text', content: '失败新文' })).toBe(true)
    // 编辑即重发（registry failed 分支语义）：requeue 重投，出站文本 = 新内容
    expect(handle.requeue(['u-1'])).toBe(1)
    expect(port.sendCalls.at(-1)!.msg.payload).toEqual({ kind: 'text', content: '失败新文' })
    handle.dispose()
  })

  it('拒绝面：终态 / 未知 id / 出站批内 queued / disposed', () => {
    const port = makeHoldPort()
    const handle = createDelivery(port)
    handle.send(textMsg('m1'), { id: 'u-1' })
    // 终态：delivered
    handle.confirmDelivered('u-1')
    expect(handle.edit('u-1', { kind: 'text', content: 'x' })).toBe(false)
    // 未知 id
    expect(handle.edit('u-none', { kind: 'text', content: 'x' })).toBe(false)
    handle.dispose()

    // 出站批内 queued：分交接前后两态（C01-2/C04-5 忙拒边界）——
    // - 未交接（send 挂起 waitDeliverable 型持有窗）：替换安全（文本尚未进底层通道）→ 放行；
    // - 已交接（markHandoffStarted 申报）：文本可能已进底层通道，替换会双投 → 拒绝。
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const port2 = makeMockPort({
      send: () => gate.then(() => undefined),
    })
    const handle2 = createDelivery(port2)
    handle2.send(textMsg('batch'), { id: 'u-2' })
    // 未交接批内挂起：替换放行（出站交接前以条目当前 payload 为准，替换即新文本出站）
    expect(handle2.edit('u-2', { kind: 'text', content: 'pre-handoff 新文' })).toBe(true)
    // 交接申报后：拒绝（双投防御），且未知 id/非 queued 申报幂等 no-op
    handle2.markHandoffStarted('u-2')
    expect(handle2.hasHandoffStarted('u-2')).toBe(true)
    expect(handle2.edit('u-2', { kind: 'text', content: 'x' })).toBe(false)
    expect(handle2.hasHandoffStarted('u-none')).toBe(false)
    handle2.markHandoffStarted('u-none') // 幂等 no-op（不抛）
    release()
    handle2.dispose()
  })

  it('交接申报生命周期：重新组批自动重置（retain 重投后可再编辑），终态转移后查询不误报', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const port = makeMockPort({
      send: () => gate.then(() => ({ accepted: true as const })),
    })
    const handle = createDelivery(port)
    handle.send(textMsg('m1'), { id: 'u-1' })
    handle.markHandoffStarted('u-1')
    expect(handle.hasHandoffStarted('u-1')).toBe(true)
    release()
    await vi.advanceTimersByTimeAsync(0) // 微任务推进：port.send promise settle → onSendOk 受理转移
    // 受理转 delivering：交接窗结束，申报即清（busy 裁决仅适用 queued 交接窗；此后撤销走
    // delivering 收回路径）
    expect(handle.entriesFull().active.find((e) => e.id === 'u-1')?.state).toBe('delivering')
    expect(handle.hasHandoffStarted('u-1')).toBe(false)
    // confirmDelivered 终态 → 组批重投（下一批）时重置：新 queued 条目重新申报制
    handle.confirmDelivered('u-1')
    handle.send(textMsg('m2'), { id: 'u-2' })
    expect(handle.hasHandoffStarted('u-2')).toBe(false)
    expect(handle.edit('u-2', { kind: 'text', content: 'x' })).toBe(true)
    handle.dispose()
  })

  it('msg.payload 同步替换：onSettled per-message 契约拿到替换后内容', () => {
    const onSettled = vi.fn()
    const port = makeMockPort()
    const handle = createDelivery(port, { onSettled })
    const msg = textMsg('旧内容')
    handle.send(msg, { id: 'u-1' })
    handle.edit('u-1', { kind: 'text', content: '新内容' })
    handle.confirmDelivered('u-1')
    expect(onSettled).toHaveBeenCalledTimes(1)
    expect(onSettled.mock.calls[0]![0].payload).toEqual({ kind: 'text', content: '新内容' })
    handle.dispose()
  })
})

// ─── 编辑耐久原语（overwriteDurableRecord / reviveDurableRecord：payload 唯一写方，makeHoldPort 复用上方同款构造器）───

/** persist 可编程替身：默认转发 MemoryDeliveryStore，可注入抛错。 */
function makeFaultyStore(failOnce: { fail: boolean }): MemoryDeliveryStore {
  const base = new MemoryDeliveryStore()
  const store = base as MemoryDeliveryStore & { __fail: boolean }
  store.__fail = failOnce.fail
  Object.defineProperty(store, 'persist', {
    value: (record: DeliveryStoreRecord) => {
      store.calls.persist++
      store.persistOrder.push(record.id)
      if (store.__fail) throw new Error('ENOSPC: simulated disk full')
      base.undelivered.set(record.id, record)
    },
  })
  return store
}


describe('overwriteDurableRecord（DG-2 编辑耐久原语：payload 唯一写方）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("happy：'replaced' = 磁盘同 id 覆盖（rev+1）+ 内存替换同帧一致", () => {
    const store = new MemoryDeliveryStore()
    const port = makeHoldPort() // 条目留守 queued（持有窗，替换即新文本出站前的形态）
    const handle = createDelivery(port, { store })
    handle.send(textMsg('原文'), { id: 'u-1' })
    expect(handle.entriesFull().active[0]!.state).toBe('queued')
    expect(store.undelivered.get('u-1')).toBeDefined()

    const outcome = handle.overwriteDurableRecord('u-1', { kind: 'text', content: '新文' })
    expect(outcome).toBe('replaced')
    // 内存（条目 + msg 单一真值）与磁盘同帧换新，无分歧窗
    expect(handle.entriesFull().active[0]!.payload).toEqual({ kind: 'text', content: '新文' })
    const onDisk = store.undelivered.get('u-1')
    expect(onDisk?.payload).toEqual({ kind: 'text', content: '新文' })
    expect(onDisk?.meta?.rev).toBe(1) // 承诺代数递增（editQueued 回执读回源）
    handle.dispose()
  })

  it("persist 抛错 → 'persist-failed'，内存不动（磁盘/内存恒一致旧文，无分歧）", () => {
    const store = makeFaultyStore({ fail: false }) // 受理期不抛（否则条目被拒收，无替换面）
    const port = makeHoldPort()
    const handle = createDelivery(port, { store })
    handle.send(textMsg('原文'), { id: 'u-1' })
    expect(handle.entriesFull().active).toHaveLength(1)
    store.__fail = true // 编辑时点才注入写盘失败（D8：persist 抛错 = 整体拒绝）

    const outcome = handle.overwriteDurableRecord('u-1', { kind: 'text', content: '新文' })
    expect(outcome).toBe('persist-failed')
    expect(handle.entriesFull().active[0]!.payload).toEqual({ kind: 'text', content: '原文' })
    expect(store.undelivered.get('u-1')?.payload).toEqual({ kind: 'text', content: '原文' })
    handle.dispose()
  })

  it("替换前置门拒绝 → 'blocked' 且零落盘（终态 / 未知 id / queued 已交接 / 终局在盘）", () => {
    // 终态（delivered）
    const store1 = new MemoryDeliveryStore()
    const port1 = makeHoldPort()
    const handle1 = createDelivery(port1, { store: store1 })
    handle1.send(textMsg('m'), { id: 'u-t' })
    handle1.confirmDelivered('u-t')
    const persistBefore = store1.calls.persist
    expect(handle1.overwriteDurableRecord('u-t', { kind: 'text', content: 'x' })).toBe('blocked')
    expect(store1.calls.persist).toBe(persistBefore) // 门拒不落盘
    handle1.dispose()

    // 未知 id
    const store2 = new MemoryDeliveryStore()
    const port2 = makeHoldPort()
    const handle2 = createDelivery(port2, { store: store2 })
    handle2.send(textMsg('m'), { id: 'u-2' })
    const persistBefore2 = store2.calls.persist
    expect(handle2.overwriteDurableRecord('u-none', { kind: 'text', content: 'x' })).toBe('blocked')
    expect(store2.calls.persist).toBe(persistBefore2)

    // queued 已交接出站批（双投防御面，edit() 同谓词）——条目先进出站批（gate 挂起
    // send 的未交接批内挂起形态），交接申报后替换拒绝且零落盘
    let release2!: () => void
    const gate2 = new Promise<void>((r) => {
      release2 = r
    })
    const port2b = makeMockPort({
      send: () => gate2.then(() => undefined),
    })
    const store2b = new MemoryDeliveryStore()
    const handle2b = createDelivery(port2b, { store: store2b })
    handle2b.send(textMsg('batch'), { id: 'u-9' })
    handle2b.markHandoffStarted('u-9')
    expect(handle2b.hasHandoffStarted('u-9')).toBe(true)
    const persistBeforeB = store2b.calls.persist
    expect(handle2b.overwriteDurableRecord('u-9', { kind: 'text', content: 'x' })).toBe('blocked')
    expect(store2b.calls.persist).toBe(persistBeforeB)
    release2()
    handle2b.dispose()
    handle2.dispose()

    // 终局在盘（已送达承诺不可改写后重放复活——queuedRecordOf 同谓词收编）
    const store3 = new MemoryDeliveryStore()
    store3.terminals.add('u-3')
    const port3 = makeHoldPort()
    const handle3 = createDelivery(port3, { store: store3 })
    handle3.send(textMsg('m'), { id: 'u-3' })
    const persistBefore3 = store3.calls.persist
    expect(handle3.overwriteDurableRecord('u-3', { kind: 'text', content: 'x' })).toBe('blocked')
    expect(store3.calls.persist).toBe(persistBefore3)
    handle3.dispose()
  })

  it("无 store（内存形态）→ 'replaced'（无可耐久化承诺，内存替换照常）", () => {
    const port = makeMockPort({ isIdle: () => false })
    const handle = createDelivery(port)
    handle.send(textMsg('原文'), { id: 'u-1' })
    expect(handle.overwriteDurableRecord('u-1', { kind: 'text', content: '新文' })).toBe('replaced')
    expect(handle.entriesFull().active[0]!.payload).toEqual({ kind: 'text', content: '新文' })
    handle.dispose()
  })

  it("记录已折叠/缺席（discard 撤销形态）→ 按条目档重建记录行（persistRecord 复活写形）", () => {
    const store = new MemoryDeliveryStore()
    const port = makeHoldPort()
    const handle = createDelivery(port, { store })
    handle.send(textMsg('原文'), { id: 'u-1' })
    store.discard('u-1') // 折叠层移除记录（模拟 persist-failed parked 形态）
    expect(store.undelivered.has('u-1')).toBe(false)

    expect(handle.overwriteDurableRecord('u-1', { kind: 'text', content: '改口新文' })).toBe('replaced')
    // 复活行落盘（撤销语义被编辑覆盖，重放保护恢复）+ 内存换新
    const revived = store.undelivered.get('u-1')
    expect(revived?.payload).toEqual({ kind: 'text', content: '改口新文' })
    expect(handle.entriesFull().active[0]!.payload).toEqual({ kind: 'text', content: '改口新文' })
    handle.dispose()
  })

  it('delivering / failed 形态同门放行（edit() 词表一致）；disposed → blocked', () => {
    const store = new MemoryDeliveryStore()
    const port = makeMockPort()
    const handle = createDelivery(port, { store })
    handle.send(textMsg('在途原文'), { id: 'u-1' })
    // 受理即出站 → delivering（收回路径窗口的合法形态）
    expect(handle.entriesFull().active[0]!.state).toBe('delivering')
    expect(handle.overwriteDurableRecord('u-1', { kind: 'text', content: '在途新文' })).toBe('replaced')
    expect(handle.entriesFull().active[0]!.payload).toEqual({ kind: 'text', content: '在途新文' })

    handle.failInFlight('connection lost')
    expect(handle.overwriteDurableRecord('u-1', { kind: 'text', content: '失败新文' })).toBe('replaced')
    handle.dispose()
    expect(handle.overwriteDurableRecord('u-1', { kind: 'text', content: 'x' })).toBe('blocked')
  })
})

// ─── reviveDurableRecord（[DR2-2] persist-failed parked 重试/改口受理的持久复活写点）───

describe('reviveDurableRecord（撤销语义改写的持久复活）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('无 store 装配 → true（无可耐久化承诺，受理照常）', () => {
    const handle = createDelivery(makeHoldPort())
    expect(handle.reviveDurableRecord('u-1')).toBe(true)
    handle.dispose()
  })

  it('未知 id → true（条目缺席 = 无可耐久化承诺）', () => {
    const handle = createDelivery(makeHoldPort(), { store: new MemoryDeliveryStore() })
    expect(handle.reviveDurableRecord('u-none')).toBe(true)
    handle.dispose()
  })

  it('终态条目（已离活跃集）→ true 与未知 id 同形（防复活由终局在盘判重 + 重放权威承担）', () => {
    const handle = createDelivery(makeHoldPort(), { store: new MemoryDeliveryStore() })
    handle.send(textMsg('m'), { id: 'u-t' })
    handle.confirmDelivered('u-t')
    expect(handle.entriesFull().active.some((e) => e.id === 'u-t')).toBe(false) // 终态出表
    expect(handle.reviveDurableRecord('u-t')).toBe(true)
    handle.dispose()
  })

  it('queued 条目复活成功 → true 且 store.persist 以当前 payload 写同 id 新行', () => {
    const store = new MemoryDeliveryStore()
    const handle = createDelivery(makeHoldPort(), { store })
    handle.send(textMsg('原文'), { id: 'u-1' })
    const persistBefore = store.calls.persist
    expect(handle.reviveDurableRecord('u-1')).toBe(true)
    expect(store.calls.persist).toBe(persistBefore + 1)
    expect(store.undelivered.get('u-1')?.payload).toEqual({ kind: 'text', content: '原文' })
    handle.dispose()
  })

  it('payloadOverride = 改口新正文随复活行落盘', () => {
    const store = new MemoryDeliveryStore()
    const handle = createDelivery(makeHoldPort(), { store })
    handle.send(textMsg('原文'), { id: 'u-1' })
    expect(handle.reviveDurableRecord('u-1', { kind: 'text', content: '新文' })).toBe(true)
    expect(store.undelivered.get('u-1')?.payload).toEqual({ kind: 'text', content: '新文' })
    handle.dispose()
  })

  it('persist 抛错 → false（D8：调用方不受理、回执 persist-failed）', () => {
    const store = makeFaultyStore({ fail: false }) // 受理期不抛
    const handle = createDelivery(makeHoldPort(), { store })
    handle.send(textMsg('原文'), { id: 'u-1' })
    store.__fail = true // 复活时点才注入写盘失败
    expect(handle.reviveDurableRecord('u-1')).toBe(false)
    handle.dispose()
  })
})
