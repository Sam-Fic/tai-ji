/**
 * [DG-2] overwriteDurableRecord 编辑耐久原语（must-fix 批 A）：
 *
 * payload 唯一写方收口——耐久覆盖（store.persist 同 id 新 record 行 + meta.rev 递增）
 * 与内存替换（edit 原语语义）**同一调用**；替换前置门（终态 / 未知 id / queued 已交接
 * 出站批 / 终局在盘）先于落盘裁决，persist 失败整体拒绝（内存不动）。结果三态：
 * 'replaced' / 'blocked' / 'persist-failed'。
 *
 * 回归锚 = DG-2 缺陷形态：适配层「先 persist 后 edit」两步写的分歧窗（磁盘 = 新文 /
 * 内核 = 旧文，旧文照常出站并 ack，回执谎报 edited）在本原语下结构上不可达——
 * 本文件逐形态锁定：门拒不落盘、persist 失败内存不动、成功则磁盘内存同帧一致。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDelivery } from '../src/delivery.js'
import type { DeliveryStoreRecord } from '../src/types.js'
import { MemoryDeliveryStore, makeMockPort, textMsg } from './helpers.js'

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

/** hold 拒 port（设计内等待）：条目留守 queued 的构造器（delivery-edit.test 同款）。 */
function makeHoldPort(): ReturnType<typeof makeMockPort> {
  return makeMockPort({
    send: () => ({ accepted: false as const, deferred: 'merge-commit-hold' as const }),
  })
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
