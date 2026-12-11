/**
 * v13.1 D9 失败保留策略 onFailure: 'forget' | 'retain' | 'failed'（语义统一：首败留队
 * + 显式上报，重放接管；词表保留仅作兼容——差异只剩内存态呈现）：
 * - 缺省按载荷类型：custom = retain / text = forget。
 * - retain：失败条目留守 queued，失败回合不主动重投（idle 下立即重投会形成「失败 →
 *   重投 → 失败」同步循环——首败即停红线的对偶面），等下一 settled 边沿 / 外部
 *   flush（事件驱动，无定时器）；不发 onSettled('rejected')（留守非终局）。
 * - forget：与 failed 同形留守（v13.1 D9：原「首败移除 + store.discard」写点退役）
 *   ——failed 终态留守 + onSettled('rejected') 显式上报，承诺恒可被 loadAll() 重放。
 * - failed：受理失败转 failed 终态留守（queued → failed 迁移）——不自动重投、不
 *   discard，等用户 resync 重试 / cancel 撤销或重放接管，与断连 failInFlight 的
 *   failed 同态同出路；onSettled('rejected') 显式上报（send 通路）。
 * - sendChecked 挂起条目的 retain 归一改写已退役（v13.1 D9）：waiter reject 照常
 *  （受理口径通知）+ 条目按申报政策留守，「失败但送达」观测在 at-least-once 语义下
 *   属预期形态。
 * - retain 条目重投成功 → 正常 delivered 终局（onSettled('delivered')）。
 *
 * ADR-0122 不变量：三种策略下内核都无自动重试机制——retain 的重投由外部边沿触发，
 * failed 的重试由用户 resync 驱动或重放接管，非内核定时器（时间平抑红线）。
 */
import { describe, expect, it, vi } from 'vitest'
import { createDelivery } from '../src/delivery.js'
import type { DeliveryMessage } from '../src/types.js'
import { MemoryDeliveryStore, customMsg, makeMockPort, textMsg } from './helpers.js'

const transientReject = { accepted: false as const, reason: 'transient' }
/** 设计内等待拒（F1-13，MF-1-4 判别联合 deferred 字段）：port 合批提交窗 hold（entry 未注入，非失败）。 */
const holdReject = { accepted: false as const, deferred: 'merge-commit-hold' as const }

describe('onFailure 缺省按载荷类型', () => {
  it('custom 条目缺省 retain：首败留守 queued（非移除）', () => {
    const port = makeMockPort({ send: () => transientReject })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    try {
      handle.send(customMsg('subagents:notify', 'n-1'), { id: 'sid-1' })
      const [entry] = handle.entriesFull().active
      expect(entry).toMatchObject({ id: 'sid-1', state: 'queued' }) // 留守非移除
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })

  it('text 条目缺省 forget：首败 failed 留守（v13.1 D9：不再移除，承诺可重放）', () => {
    const port = makeMockPort({ send: () => transientReject })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    try {
      handle.send(textMsg('m-1'), { id: 'sid-1' })
      expect(handle.entriesFull().active[0]).toMatchObject({ id: 'sid-1', state: 'failed' })
      expect(handle.entriesFull().tombstones).toHaveLength(0) // 留守非终局
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })
})

describe('retain：留守与下一边沿重投（事件驱动，无定时器）', () => {
  it('失败回合不主动重投：idle 下 port.send 调用数不增（防同步失败循环）', () => {
    const port = makeMockPort({ send: () => transientReject })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    try {
      handle.send(customMsg('subagents:notify', 'n-1'), { id: 'sid-1' })
      const callsAfterFirstFailure = port.sendCalls.length
      expect(callsAfterFirstFailure).toBeGreaterThan(0)
      // 失败已发生（留守），idle 恒真——若主动重投会同步无限循环；断言本回合收尾
      expect(port.sendCalls.length).toBe(callsAfterFirstFailure)
      expect(handle.depth()).toBe(1) // 留守条目回到待投队列
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })

  it('失败回合不发 onSettled(rejected)（留守非终局）；重投成功后发 delivered', () => {
    const port = makeMockPort({ send: () => transientReject })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const onSettled = vi.fn()
    const handle = createDelivery(port, { onSettled })
    try {
      handle.send(customMsg('subagents:notify', 'n-1'), { id: 'sid-1' })
      expect(onSettled).not.toHaveBeenCalled() // 留守非终局——失败终局通知不发

      // 恢复投递后重投：受理成功（缺省 marker 锚 → delivering 等回执），凭据确认后终局
      ;(port.send as ReturnType<typeof vi.fn>).mockImplementation(() => undefined)
      handle.flush()
      expect(onSettled).not.toHaveBeenCalled() // 受理 ≠ 送达（D9⑤ 送达口径）
      expect(handle.confirmDelivered('sid-1')).toBe(true)
      expect(onSettled).toHaveBeenCalledTimes(1)
      expect(onSettled.mock.calls[0]![1]).toBe('delivered')
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })

  it('下一 settled 边沿驱动重投（受理即出站首拍已发生，边沿触发 flush 重投留守条目）', () => {
    let settledCb: (() => void) | undefined
    const sendMock = vi.fn(() => transientReject)
    const port = makeMockPort({
      send: sendMock,
      subscribeSettled: (cb) => {
        settledCb = cb
        return () => {
          settledCb = undefined
        }
      },
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    try {
      handle.send(customMsg('subagents:notify', 'n-1'), { id: 'sid-1' })
      // 首拍投递失败（retain 留守；受理即出站，无忙闲门禁前置）
      const callsAfterFailure = sendMock.mock.calls.length
      expect(callsAfterFailure).toBeGreaterThan(0)

      // settled 边沿 → flush 重投留守条目（旁路忙闲门禁）
      settledCb!()
      expect(sendMock.mock.calls.length).toBeGreaterThan(callsAfterFailure)

      // 恢复可投 + 再次边沿 → 重投成功（缺省 marker 锚 → delivering）→ 凭据确认终局
      sendMock.mockImplementation(() => undefined)
      settledCb!()
      expect(handle.confirmDelivered('sid-1')).toBe(true)
      expect(handle.entriesFull().active).toHaveLength(0)
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })
})

describe('onFailure 显式覆写', () => {
  it('text + onFailure: retain → 失败留守（覆写缺省 forget）', () => {
    const port = makeMockPort({ send: () => transientReject })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    try {
      handle.send(textMsg('m-1'), { id: 'sid-1', onFailure: 'retain' })
      expect(handle.entriesFull().active[0]).toMatchObject({ id: 'sid-1', state: 'queued' })
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })

  it('custom + onFailure: forget → 首败 failed 留守 + onSettled(rejected)（v13.1 D9：不再移除）', () => {
    const port = makeMockPort({ send: () => transientReject })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const onSettled = vi.fn()
    const handle = createDelivery(port, { onSettled })
    try {
      const msg = customMsg('subagents:notify', 'n-1')
      handle.send(msg, { id: 'sid-1', onFailure: 'forget' })
      expect(handle.entriesFull().active[0]).toMatchObject({ id: 'sid-1', state: 'failed' })
      expect(onSettled).toHaveBeenCalledWith(msg, 'rejected')
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })

  it('混合批：retain 条目留守 queued、forget 条目 failed 留守（逐条内存态呈现分流；承诺均留队）', () => {
    const port = makeMockPort({ send: () => transientReject })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    try {
      // busy 起步同队，翻转后整批出站（同批混合两策略）
      port.idle = false
      handle.send(textMsg('m-1'), { id: 'sid-f', onFailure: 'forget' })
      handle.send(textMsg('m-2'), { id: 'sid-r', onFailure: 'retain' })
      port.idle = true
      handle.flush()
      const active = handle.entriesFull().active
      expect(active).toHaveLength(2)
      const byId = new Map(active.map((e) => [e.id, e.state]))
      expect(byId.get('sid-r')).toBe('queued') // retain：queued 边沿重投
      expect(byId.get('sid-f')).toBe('failed') // forget：failed 留守（D9 同形）
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })
})

describe('sendChecked 挂起条目按申报政策留守（v13.1 D9：归一改写退役）', () => {
  it('checked 条目显式申报 retain → waiter reject + 条目留守 queued（边沿重投，无归一 warn）', async () => {
    const port = makeMockPort({ send: () => transientReject })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    try {
      await expect(
        handle.sendChecked(textMsg('m-1'), { id: 'cid-1', onFailure: 'retain' }),
      ).rejects.toThrow('transient')
      expect(handle.entriesFull().active[0]).toMatchObject({ id: 'cid-1', state: 'queued' })
      expect(handle.entriesFull().tombstones).toHaveLength(0)
      // 归一 warn 已退役：无 onFailure=retain 覆写提示
      expect(warnSpy.mock.calls.filter((c) => String(c[0]).includes('onFailure=retain'))).toHaveLength(0)
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })

  it('checked 缺省（未申报）text = forget：failed 留守（D9：不再移除，承诺可重放）', async () => {
    const port = makeMockPort({ send: () => transientReject })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    try {
      await expect(handle.sendChecked(textMsg('m-1'))).rejects.toThrow('transient')
      expect(handle.entriesFull().active[0]).toMatchObject({ state: 'failed' })
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })
})

describe('retain 留守条目的判重与重复提交', () => {
  it('留守条目 id 再次提交 → 幂等吞（在途一级判重）', () => {
    const port = makeMockPort({ send: () => transientReject })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    try {
      handle.send(customMsg('subagents:notify', 'n-1'), { id: 'sid-1' }) // 失败留守
      const result = handle.send(customMsg('subagents:notify', 'n-1 重复'), { id: 'sid-1' })
      expect(result).toEqual({ kind: 'swallowed', reason: 'already-seen' })
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })

  it('volatile 引用保持：留守条目重投回调收到原始消息引用（per-message 契约）', () => {
    const port = makeMockPort({ send: () => transientReject })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const onSettled = vi.fn()
    const handle = createDelivery(port, { onSettled })
    try {
      const msg: DeliveryMessage = customMsg('subagents:notify', 'n-1')
      handle.send(msg, { id: 'sid-1' }) // 失败留守
      ;(port.send as ReturnType<typeof vi.fn>).mockImplementation(() => undefined)
      handle.flush() // 重投成功 → delivering（缺省 marker 锚）
      handle.confirmDelivered('sid-1')
      expect(onSettled.mock.calls[0]![0]).toBe(msg) // 原始消息引用（非 clone）
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })
})

describe('onFailure: failed 受理失败留守（chat-flow-consistency 第 11 条）', () => {
  it('text + onFailure: failed → 首败转 failed 终态留守（非移除）+ onSettled(rejected) + store 记录保留', () => {
    const port = makeMockPort({ send: () => transientReject })
    const store = new MemoryDeliveryStore()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const onSettled = vi.fn()
    const handle = createDelivery(port, { onSettled, store })
    try {
      handle.send(textMsg('m-1'), { id: 'sid-1', onFailure: 'failed' })
      // queued → failed 迁移（留守活跃集，队列区一行可见）
      expect(handle.entriesFull().active).toHaveLength(1)
      expect(handle.entriesFull().active[0]).toMatchObject({ id: 'sid-1', state: 'failed' })
      // 失败显式上报（与断连 failInFlight 的 rejected 通知同构）
      expect(onSettled).toHaveBeenCalledWith(expect.objectContaining({ payload: { kind: 'text', content: 'm-1' } }), 'rejected')
      // store 记录保留（不 discard——重启经 loadUndelivered 重放，重放带 transcript 判重防线）
      expect(store.calls.discard).toBe(0)
      expect(store.undelivered.has('sid-1')).toBe(true)
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })

  it('failed 留守条目 requeue 可重试：failed → queued → 受理 delivering（用户处置出路）', () => {
    const port = makeMockPort({ send: () => transientReject })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    try {
      handle.send(textMsg('m-1'), { id: 'sid-1', onFailure: 'failed' })
      expect(handle.entriesFull().active[0]).toMatchObject({ state: 'failed' })
      // 用户重试：requeue 恢复 queued 并立即出站（port 已恢复 → 受理转 delivering）
      ;(port.send as ReturnType<typeof vi.fn>).mockImplementation(() => undefined)
      expect(handle.requeue(['sid-1'])).toBe(1)
      expect(handle.entriesFull().active[0]).toMatchObject({ id: 'sid-1', state: 'delivering' })
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })

  it('checked + onFailure: failed → waiter reject 照常（受理口径通知）+ 条目 failed 留守（状态正交）', async () => {
    const port = makeMockPort({ send: () => transientReject })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    try {
      // checked 通路显式申报 failed：不被「恒 forget」归一吞掉（归一只对 retain 生效）
      await expect(
        handle.sendChecked(textMsg('m-1'), { id: 'cid-1', onFailure: 'failed' }),
      ).rejects.toThrow('transient')
      // 条目留守 failed（非 forget 的移除）——调用方已收失败回执，条目同时可见可处置
      expect(handle.entriesFull().active).toHaveLength(1)
      expect(handle.entriesFull().active[0]).toMatchObject({ id: 'cid-1', state: 'failed' })
      // 归一 warn 未触发（failed 放行）
      expect(warnSpy.mock.calls.filter((c) => String(c[0]).includes('onFailure=retain'))).toHaveLength(0)
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })

  it('failed 留守条目 id 再次提交 → 幂等吞（一级判重：failed 在活跃集）', () => {
    const port = makeMockPort({ send: () => transientReject })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    try {
      handle.send(textMsg('m-1'), { id: 'sid-1', onFailure: 'failed' })
      const result = handle.send(textMsg('m-1 重报'), { id: 'sid-1' })
      expect(result).toEqual({ kind: 'swallowed', reason: 'already-seen' })
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })

  it('failed 留守条目收到迟到的送达回执 → delivered（事实优先终结失败猜测）', () => {
    const port = makeMockPort({ send: () => transientReject })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const onSettled = vi.fn()
    const handle = createDelivery(port, { onSettled })
    try {
      handle.send(textMsg('m-1'), { id: 'sid-1', onFailure: 'failed' })
      expect(handle.entriesFull().active[0]).toMatchObject({ state: 'failed' })
      // 受理失败歧义性：文本可能已进 transcript 未及回执——回执到达即确定性送达事实
      expect(handle.confirmDelivered('sid-1')).toBe(true)
      expect(handle.entriesFull().active).toHaveLength(0)
      expect(handle.entriesFull().tombstones[0]).toMatchObject({ id: 'sid-1', state: 'delivered' })
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })
})

describe('设计内等待拒不计首败（F1-13，onSendDeferred）', () => {
  it('forget 条目被 hold 拒：不弃不除不上报，条目留守在册', () => {
    const port = makeMockPort({ send: () => holdReject })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const onSettled = vi.fn()
    const handle = createDelivery(port, { onSettled })
    try {
      handle.send(textMsg('m-1'), { id: 'sid-1', onFailure: 'forget' })
      // 设计内等待（注入未发生）：不计首败——不 discard / 不移除 / 不 onSettled('rejected')
      expect(handle.entriesFull().active).toHaveLength(1)
      expect(handle.entriesFull().active[0]).toMatchObject({ id: 'sid-1', state: 'queued' })
      expect(handle.entriesFull().tombstones).toHaveLength(0)
      expect(onSettled).not.toHaveBeenCalled()
      expect(port.sendCalls.length).toBe(1) // 等待回合不主动重投（防同步 hold 循环）
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })

  it('store 装配下 hold 拒不触发 discard（记录仍是未投递事实）', () => {
    const port = makeMockPort({ send: () => holdReject })
    const store = new MemoryDeliveryStore()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port, { store })
    try {
      handle.send(textMsg('m-1'), { id: 'sid-1' })
      expect(store.calls.discard).toBe(0)
      expect(store.undelivered.has('sid-1')).toBe(true) // persist 记录保留（对照：真首败 forget 会 discard）
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })

  it('compaction-wait 拒同判据：forget 条目留守在册不弃不上报，边沿重提受理成功', () => {
    // port 第二道防线（提交同步链与 compaction 边沿交叠的残余窗口）返回的
    // compaction-wait 与 hold 同为设计内等待（deferred 判别字段承载，MF-1-4）：
    // 当首败处置即静默丢弃（从未注入），违背 P0 fail-fast 契约——deferred 词表
    // 成员资格由本用例锁定
    const port = makeMockPort({ send: () => ({ accepted: false as const, deferred: 'compaction-wait' as const }) })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const onSettled = vi.fn()
    const handle = createDelivery(port, { onSettled })
    try {
      handle.send(textMsg('m-1'), { id: 'sid-1', onFailure: 'forget' })
      expect(handle.entriesFull().active).toHaveLength(1)
      expect(handle.entriesFull().active[0]).toMatchObject({ id: 'sid-1', state: 'queued' })
      expect(handle.entriesFull().tombstones).toHaveLength(0)
      expect(onSettled).not.toHaveBeenCalled()
      expect(port.sendCalls.length).toBe(1) // 等待回合不主动重投（等 compaction 边沿唤醒）
      ;(port.send as ReturnType<typeof vi.fn>).mockImplementation(() => undefined)
      handle.flush() // compaction 边沿唤醒重提（port onCompactionEdge → kernel.flush 同型）
      expect(handle.entriesFull().active[0]).toMatchObject({ id: 'sid-1', state: 'delivering' })
      expect(onSettled).not.toHaveBeenCalled() // 送达终局由 confirmDelivered 驱动，非失败上报
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })

  it('投递端下一边沿重提：受理成功转 delivering，等待回合的失败策略不再影响后续投递', () => {
    const port = makeMockPort({ send: () => holdReject })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createDelivery(port)
    try {
      handle.send(textMsg('m-1'), { id: 'sid-1', onFailure: 'forget' }) // hold 拒 → 留守
      ;(port.send as ReturnType<typeof vi.fn>).mockImplementation(() => undefined)
      handle.flush() // 投递端窗口结束重提（port commitAsBatch 的 kernel.flush 同型）
      const [entry] = handle.entriesFull().active
      expect(entry).toMatchObject({ id: 'sid-1', state: 'delivering' }) // 受理成功（marker 锚等回执）
      expect((port.send as ReturnType<typeof vi.fn>).mock.calls.length).toBe(2)
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })
})

describe('失败 err 进日志前按正文遮蔽（C-P22，D6 同族：日志不回吐正文全文）', () => {
  it('port.send 抛含正文原文的错误 → warn 收到遮蔽文本（[redacted]），不含正文全文', () => {
    const secret = 'sk-proj-ABCDEF0123456789-secret-body'
    const port = makeMockPort({
      send: () => {
        throw new Error(`engine_prompt_rejected: pi rejected the prompt command: ${secret}.`)
      },
    })
    const warnCalls: unknown[][] = []
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnCalls.push(args)
    })
    const handle = createDelivery(port)
    try {
      handle.send(textMsg(secret), { id: 'sid-1' })
      const flattened = warnCalls.map((a) => a.join(' ')).join('\n')
      expect(flattened).not.toContain(secret) // 正文全文不入日志
      expect(flattened).toContain('[redacted]') // 遮蔽标记在场（可诊断：错误类别保留）
      expect(flattened).toContain('engine_prompt_rejected') // 非正文片段保留
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })

  it('错误文本不含正文（普通 fs 错误）→ 原样保留不误伤', () => {
    const port = makeMockPort({ send: () => { throw new Error('EPIPE: broken pipe') } })
    const warnCalls: unknown[][] = []
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnCalls.push(args)
    })
    const handle = createDelivery(port)
    try {
      handle.send(textMsg('a-ordinary-message-body'), { id: 'sid-2' })
      const flattened = warnCalls.map((a) => a.join(' ')).join('\n')
      expect(flattened).toContain('EPIPE: broken pipe')
      expect(flattened).not.toContain('[redacted]')
    } finally {
      warnSpy.mockRestore()
      handle.dispose()
    }
  })
})
