/**
 * 投递内核收敛版行为用例（createDelivery 最小面）：
 * 受理即出站（一条目一次 send）/ 送达确认三锚（marker / acceptance / details-id）/
 * 首败留队并上报 / deferred 设计内等待 / 在途 id 幂等 / sendChecked 受理口径 /
 * store 承诺序（persist 先于 send、ack 先于内存终态）/ cancel / edit。
 */
import { describe, expect, it, vi } from 'vitest'
import { createDelivery } from '../src/delivery.js'
import { DeliveryAckPersistError, DeliveryPersistFailedError, DeliveryReclaimError } from '../src/errors.js'
import type { SendReceipt } from '../src/types.js'
import { MemoryDeliveryStore, customMsg, makeMockPort, textMsg } from './helpers.js'

function silenceWarn(): void {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
}

describe('createDelivery 受理即出站（一条目一次 send）', () => {
  it('send 受理后立即单条出站，payload/intent 原样透传', () => {
    silenceWarn()
    const port = makeMockPort()
    const handle = createDelivery(port)
    const msg = textMsg('hello', { intent: 'after-run' })

    const result = handle.send(msg)

    expect(result).toEqual({ kind: 'accepted', id: expect.any(String) })
    expect(port.sendCalls).toHaveLength(1)
    expect(port.sendCalls[0]!.msg).toBe(msg)
    expect(port.sendCalls[0]!.intent).toBe('after-run')
  })

  it('合批已退役：多条发送各走一次 port.send，无批次拼接', () => {
    silenceWarn()
    const port = makeMockPort()
    const handle = createDelivery(port)

    handle.send(textMsg('a'))
    handle.send(textMsg('b'))
    handle.flush()

    expect(port.sendCalls).toHaveLength(2)
    expect(port.sendCalls.map((c) => c.msg.payload.content).sort()).toEqual(['a', 'b'])
    for (const call of port.sendCalls) {
      expect(call.msg.payload.kind === 'text' && call.msg.payload.content).not.toContain('---')
    }
  })

  it('在途防重：受理回执未回前不出站下一条', () => {
    silenceWarn()
    const port = makeMockPort()
    // 首条受理挂起（脚本回执不立即给——send 返回 promise 场景用 defer 模拟）
    const handle = createDelivery(port)
    port.send = vi.fn(() => new Promise<void>(() => {})) // 悬挂到本用例显式收尾
    handle.send(textMsg('first'))
    handle.send(textMsg('second'))
    handle.flush()

    expect(port.send).toHaveBeenCalledTimes(1)
  })

  it('disposed 后 send 拒收，port 零调用', () => {
    silenceWarn()
    const port = makeMockPort()
    const handle = createDelivery(port)
    handle.dispose()

    expect(handle.send(textMsg('x'))).toEqual({ kind: 'rejected', reason: 'disposed' })
    expect(port.sendCalls).toHaveLength(0)
  })
})

describe('送达确认三锚', () => {
  it("marker 锚：受理后条目保持 pending（attempted），confirmDelivered 转 delivered + onSettled('delivered')", () => {
    silenceWarn()
    const port = makeMockPort()
    const onSettled = vi.fn()
    const handle = createDelivery(port, { onSettled })
    const msg = textMsg('hello')
    const { id } = handle.send(msg, { id: 'm-1' }) as { kind: 'accepted'; id: string }

    let entry = handle.entriesFull().active.find((e) => e.id === 'm-1')
    expect(entry?.state).toBe('pending')
    expect(entry?.attempted).toBe(true)
    expect(onSettled).not.toHaveBeenCalled()

    expect(handle.confirmDelivered(id)).toBe(true)
    entry = handle.entriesFull().active.find((e) => e.id === 'm-1')
    expect(entry).toBeUndefined()
    expect(onSettled).toHaveBeenCalledTimes(1)
    expect(onSettled.mock.calls[0]![1]).toBe('delivered')
    // delivered 进派生投影（内存投影，最近 50 条）
    expect(handle.projection().entries.some((e) => e.id === 'm-1' && e.state === 'delivered')).toBe(true)
  })

  it("acceptance 锚：受理成功即 delivered（受理 = 送达），无需回执", () => {
    silenceWarn()
    const port = makeMockPort()
    const onSettled = vi.fn()
    const handle = createDelivery(port, { onSettled })

    handle.send(customMsg('t.custom', 'ping'), { id: 'a-1', receiptAnchor: 'acceptance' })

    expect(onSettled).toHaveBeenCalledTimes(1)
    expect(onSettled.mock.calls[0]![1]).toBe('delivered')
    expect(handle.entriesFull().active.some((e) => e.id === 'a-1')).toBe(false)
  })

  it('details-id 锚：proofCheck 命中经 confirmDeliveredByProof 终局；未注入 proofCheck 留守', () => {
    silenceWarn()
    const port = makeMockPort()
    const onSettled = vi.fn()
    const handle = createDelivery(port, { onSettled, proofCheck: (id) => id === 'd-1' })

    handle.send(customMsg('t.notify', 'n'), { id: 'd-1', receiptAnchor: 'details-id' })
    handle.send(customMsg('t.notify', 'n2'), { id: 'd-2', receiptAnchor: 'details-id' })

    // 未确认：留守
    expect(onSettled).not.toHaveBeenCalled()
    // 凭据分派：marker 锚条目误走 proof 通道被拒（误确认结构不可达）
    const markerId = (handle.send(textMsg('plain'), { id: 'k-1' }) as { id: string }).id
    expect(handle.confirmDeliveredByProof(markerId)).toBe(false)
    expect(handle.confirmDeliveredByProof('d-2')).toBe(false)
    expect(handle.confirmDeliveredByProof('d-1')).toBe(true)
    expect(onSettled).toHaveBeenCalledTimes(1)
    expect(onSettled.mock.calls[0]![1]).toBe('delivered')
  })

  it('confirmDelivered 幂等：未知 id / 已终态 no-op', () => {
    silenceWarn()
    const port = makeMockPort()
    const handle = createDelivery(port)
    const { id } = handle.send(textMsg('x')) as { id: string }

    expect(handle.confirmDelivered(id)).toBe(true)
    expect(handle.confirmDelivered(id)).toBe(false)
    expect(handle.confirmDelivered('unknown')).toBe(false)
  })
})

describe('首败留队并上报（DeliveryFailurePolicy 收敛单语义）', () => {
  it('受理失败：条目保持 pending 留队 + lastError + onSettled(rejected)，记录不删除', () => {
    silenceWarn()
    const port = makeMockPort()
    port.receipts.push({ accepted: false, reason: 'pi busy' })
    const onSettled = vi.fn()
    const store = new MemoryDeliveryStore()
    const handle = createDelivery(port, { onSettled, store })

    handle.send(textMsg('payload-content-long-enough'), { id: 'f-1' })

    const entry = handle.entriesFull().active.find((e) => e.id === 'f-1')
    expect(entry?.state).toBe('pending')
    expect(entry?.lastError).toContain('pi busy')
    expect(onSettled).toHaveBeenCalledTimes(1)
    expect(onSettled.mock.calls[0]![1]).toBe('rejected')
    // 承诺记录保留（恒可重报）
    expect(store.records.has('f-1')).toBe(true)
    expect(store.terminals.has('f-1')).toBe(false)
  })

  it('留队条目经 settled 边沿重投（事件驱动），重投受理成功后清 lastError', () => {
    silenceWarn()
    const port = makeMockPort()
    port.receipts.push({ accepted: false, reason: 'boom' })
    const handle = createDelivery(port)
    handle.send(textMsg('retry-me'), { id: 'r-1' })
    expect(port.sendCalls).toHaveLength(1)

    port.receipts.push(undefined) // 第二次受理成功
    expect(port.settleEdges).toHaveLength(1)
    port.settleEdges[0]!() // settled 边沿 → flush → 重投
    expect(port.sendCalls).toHaveLength(2)

    const entry = handle.entriesFull().active.find((e) => e.id === 'r-1')
    expect(entry?.attempted).toBe(true)
    expect(entry?.lastError).toBeUndefined()
  })

  it('失败回合不主动重投（防同步失败循环）：重投必须等下一边沿', () => {
    silenceWarn()
    const port = makeMockPort()
    port.receipts.push({ accepted: false, reason: 'boom' })
    const handle = createDelivery(port)
    handle.send(textMsg('a'), { id: 'a1' })
    expect(port.sendCalls).toHaveLength(1)
    // 失败收尾后内核未自动重投（零额外 sendCalls）——下一 settled 边沿驱动重投
    port.receipts.push(undefined)
    port.settleEdges[0]!()
    expect(port.sendCalls).toHaveLength(2)
  })

  it('deferred（设计内等待）：不计首败、条目留队、checked waiter resolve 不挂死', async () => {
    silenceWarn()
    const port = makeMockPort()
    port.receipts.push({ accepted: false, deferred: 'merge-commit-hold' })
    const onSettled = vi.fn()
    const handle = createDelivery(port, { onSettled })

    await expect(handle.sendChecked(textMsg('deferred'), { id: 'dd-1' })).resolves.toBeUndefined()
    expect(onSettled).not.toHaveBeenCalled()
    const entry = handle.entriesFull().active.find((e) => e.id === 'dd-1')
    expect(entry?.state).toBe('pending')
    // 边沿重提成功
    port.receipts.push(undefined)
    handle.flush()
    expect(port.sendCalls).toHaveLength(2)
  })

  it('deferred 保持队列位：后提交条目不得在释放边沿插队（提交序 FIFO）', async () => {
    silenceWarn()
    const port = makeMockPort()
    const handle = createDelivery(port)
    // 首条受理悬挂（异步出站形态：回执未回期间后提交条目不出站）
    let releaseA: (receipt: SendReceipt) => void = () => {}
    port.receipts.push(
      new Promise<SendReceipt>((resolve) => {
        releaseA = resolve
      }),
    )
    handle.send(textMsg('a'), { id: 'a' })
    handle.send(textMsg('b'), { id: 'b' })
    expect(port.sendCalls.map((c) => c.msg.payload.content)).toEqual(['a'])

    // a deferred（通道整体关闭的设计内等待）：条目保持队首位，不 demote
    releaseA({ accepted: false, deferred: 'compaction-wait' })
    // 微任务排空（悬挂回执的 then 链；深度 1，双 await 余量）
    await Promise.resolve()
    await Promise.resolve()

    // 释放边沿（窗口结束 flush）：按提交序重提 a → b；旧实现 demote 会给出 b 先于 a
    port.receipts.push(undefined, undefined)
    handle.flush()
    expect(port.sendCalls.map((c) => c.msg.payload.content)).toEqual(['a', 'a', 'b'])
  })
})

describe('sendChecked 受理口径', () => {
  it('受理成功即 resolve（受理 ≠ 送达）；送达仍由 confirmDelivered 驱动 onSettled', async () => {
    silenceWarn()
    const port = makeMockPort()
    const onSettled = vi.fn()
    const handle = createDelivery(port, { onSettled })

    const pending = handle.sendChecked(textMsg('checked'), { id: 'c-1' })
    await expect(pending).resolves.toBeUndefined()
    expect(onSettled).not.toHaveBeenCalled() // 受理不回调（送达口径）

    handle.confirmDelivered('c-1')
    expect(onSettled).toHaveBeenCalledTimes(1)
    expect(onSettled.mock.calls[0]![1]).toBe('delivered')
  })

  it('受理失败 reject 且条目留队（留队并上报）', async () => {
    silenceWarn()
    const port = makeMockPort()
    port.receipts.push(new Error('transport down'))
    const handle = createDelivery(port)

    await expect(handle.sendChecked(textMsg('c'), { id: 'c-2' })).rejects.toThrow('transport down')
    expect(handle.entriesFull().active.some((e) => e.id === 'c-2')).toBe(true)
  })

  it('受理前 store.persist 抛错：reject DeliveryPersistFailedError，条目回滚', async () => {
    silenceWarn()
    const port = makeMockPort()
    const store = new MemoryDeliveryStore()
    vi.spyOn(store, 'persist').mockImplementation(() => { throw new Error('disk full') })
    const handle = createDelivery(port, { store })

    await expect(handle.sendChecked(textMsg('c'), { id: 'pf-1' })).rejects.toBeInstanceOf(DeliveryPersistFailedError)
    expect(handle.entriesFull().active.some((e) => e.id === 'pf-1')).toBe(false)
    expect(port.sendCalls).toHaveLength(0)
  })
})

describe('store 承诺序', () => {
  it('persist 先于投递流程：受理前记录已在 store；delivered 终局 ack 落持久', () => {
    silenceWarn()
    const port = makeMockPort()
    const store = new MemoryDeliveryStore()
    const handle = createDelivery(port, { store })
    const { id } = handle.send(textMsg('s1')) as { id: string }

    expect(store.calls.persist).toBe(1)
    expect(store.persistOrder).toEqual([id])
    expect(store.records.has(id)).toBe(true)

    handle.confirmDelivered(id)
    expect(store.calls.ack).toBe(1)
    expect(store.terminals.has(id)).toBe(true)
    expect(store.loadUndelivered().some((r) => r.id === id)).toBe(false)
  })

  it('store.ack 写盘失败：delivered 终局不登记（条目留守 pending）', () => {
    silenceWarn()
    const port = makeMockPort()
    const store = new MemoryDeliveryStore()
    vi.spyOn(store, 'ack').mockImplementation(() => { throw new Error('ack disk full') })
    const handle = createDelivery(port, { store })
    const { id } = handle.send(textMsg('s2')) as { id: string }

    expect(handle.confirmDelivered(id)).toBe(false)
    const entry = handle.entriesFull().active.find((e) => e.id === id)
    expect(entry?.state).toBe('pending')
    expect(store.terminals.has(id)).toBe(false)
    // 写盘恢复后同一调用补落终局
    vi.mocked(store.ack).mockRestore()
    expect(handle.confirmDelivered(id)).toBe(true)
  })
})

describe('在途 id 幂等判重（收敛一级）', () => {
  it('同 id 在途重提交被吞（swallowed already-seen）', () => {
    silenceWarn()
    const port = makeMockPort()
    const handle = createDelivery(port)
    handle.send(textMsg('a'), { id: 'same-1' })

    expect(handle.send(textMsg('b'), { id: 'same-1' })).toEqual({ kind: 'swallowed', reason: 'already-seen' })
    expect(port.sendCalls).toHaveLength(1)
  })

  it('sendChecked 同 id 在途重提交 resolve（与 send 吞同语义）', async () => {
    silenceWarn()
    const port = makeMockPort()
    const handle = createDelivery(port)
    handle.send(textMsg('a'), { id: 'same-2' })
    await expect(handle.sendChecked(textMsg('b'), { id: 'same-2' })).resolves.toBeUndefined()
    expect(port.sendCalls).toHaveLength(1)
  })
})

describe('cancel / edit', () => {
  it('cancel：条目移除 + store.ack 持久终局；幂等 not-found', () => {
    silenceWarn()
    const port = makeMockPort()
    const store = new MemoryDeliveryStore()
    const handle = createDelivery(port, { store })
    handle.send(textMsg('victim'), { id: 'cx-1' })

    const result = handle.cancel('cx-1')

    expect(result.kind).toBe('cancelled')
    expect((result as { entry: { payload: { content: string } } }).entry.payload).toEqual({ kind: 'text', content: 'victim' })
    expect(handle.entriesFull().active.some((e) => e.id === 'cx-1')).toBe(false)
    expect(store.terminals.has('cx-1')).toBe(true)
    expect(handle.cancel('cx-1').kind).toBe('not-found')
  })

  it('cancel 对挂起 sendChecked waiter：reject DeliveryReclaimError（撤销不是投递失败）', async () => {
    silenceWarn()
    const port = makeMockPort()
    port.send = vi.fn(() => new Promise<void>(() => {})) // 在途悬挂
    const handle = createDelivery(port)
    const waiter = handle.sendChecked(textMsg('pending-checked'), { id: 'cx-2' })

    expect(handle.cancel('cx-2').kind).toBe('cancelled')
    await expect(waiter).rejects.toBeInstanceOf(DeliveryReclaimError)
  })

  it('cancel 后 attempted 条目不随 pump 复活重投', () => {
    silenceWarn()
    const port = makeMockPort()
    let release!: () => void
    const first = new Promise<void>((r) => { release = r })
    port.receipts.push(first)
    const handle = createDelivery(port)
    handle.send(textMsg('a'), { id: 'ca-1' }) // 在途悬挂
    handle.send(textMsg('b'), { id: 'ca-2' }) // 排队
    handle.cancel('ca-2')
    expect(port.sendCalls).toHaveLength(1)
    release()
  })

  it('edit：排队（未交通道）条目原位替换；在途条目拒绝', async () => {
    silenceWarn()
    const port = makeMockPort()
    let release!: () => void
    port.send = vi.fn(() => new Promise<void>((r) => { release = r }))
    const handle = createDelivery(port)
    handle.send(textMsg('inflight'), { id: 'e-0' })
    handle.send(textMsg('old'), { id: 'e-1' })
    // e-1 排队未投：可编辑（id 与位置不变）
    expect(handle.edit('e-1', { kind: 'text', content: 'new' })).toBe(true)
    expect((handle.entriesFull().active.find((e) => e.id === 'e-1')?.payload as { content: string }).content).toBe('new')
    // 在途条目拒绝（文本可能已进底层通道）
    expect(handle.edit('e-0', { kind: 'text', content: 'x' })).toBe(false)
    release()
    await Promise.resolve()
  })

  it('edit：已交通道（attempted）条目拒绝——防与在途文本双投', () => {
    silenceWarn()
    const port = makeMockPort()
    const handle = createDelivery(port)
    handle.send(textMsg('old2'), { id: 'e-2' })
    expect(handle.edit('e-2', { kind: 'text', content: 'new2' })).toBe(false)
  })
})

describe('深度与视图', () => {
  it('depth 口径 = 尚未交通道的 pending 条目数', () => {
    silenceWarn()
    const port = makeMockPort()
    const handle = createDelivery(port)
    expect(handle.depth()).toBe(0)
    handle.send(textMsg('a'), { id: 'dp-1' })
    handle.send(textMsg('b'), { id: 'dp-2' })
    expect(handle.depth()).toBe(0) // 两条均已受理出站（attempted）
    expect(handle.entriesFull().active).toHaveLength(2)
    expect(handle.projection().entries).toHaveLength(2)
  })

  it('onChange 触发于条目创建与终态；退订生效', () => {
    silenceWarn()
    const port = makeMockPort()
    const handle = createDelivery(port)
    const cb = vi.fn()
    const unsub = handle.onChange(cb)
    const { id } = handle.send(textMsg('x')) as { id: string }
    handle.confirmDelivered(id)
    const callsAfterTerminal = cb.mock.calls.length
    expect(callsAfterTerminal).toBeGreaterThanOrEqual(2)
    unsub()
    handle.send(textMsg('y'))
    expect(cb.mock.calls.length).toBe(callsAfterTerminal)
  })
})
