/**
 * MessageBus 单元测试（wave:bus-core，D5 topic 三分类改造 wave:perf-w06）。
 *
 * 测试框架：vitest（从 vitest 导入 describe/it/expect/vi）。
 * 运行命令：cd packages/runtime && npx vitest run src/services/message-bus/message-bus.test.ts
 *
 * 覆盖 TC1-TC11（5 方法 + 3 错误路径 ES1/ES2/ES4 + 3 不变量）+ D5 分流语义：
 * - TC1：publish 分配 per-session 单调 seq（1→2→3，state/stream 类分配，transient 不分配）。
 * - TC2：publish 广播给所有 OPEN subscribers（三类 topic 共用出口）。
 * - TC3：subscribe 返回 ring snapshot（浅拷贝）+ lastSeq。
 * - TC4：unsubscribe 取消单 session 订阅 + 反查表清理。
 * - TC5：unsubscribeAll 清理 ws 的全部 session 订阅。
 * - TC6：clearSession 删除整个 SessionBusState + 反查表清理。
 * - TC6d：forgetSession 永久删除回收——高水位丢弃重建从 0 起（clearSession 的 TC6c
 *   继承语义不受影响）+ 未知 sid 幂等（ES5，dmg-r1-6）。
 * - TC7：ring 覆盖写——满时淘汰最旧（O(1)），不阻塞 publish。
 * - TC8：双向不变量——sessions[sid].subscribers ↔ wsSubscriptions[ws] 一致。
 * - TC9：publish 到非 OPEN（readyState!==1）ws 不发。
 * - TC10：state topic typeKey 覆盖（同 typeKey 新消息覆盖旧）。
 * - TC11：subscribe 返回 stateSnapshot（state topic last-value，含 D5-2 补全的
 *   session.state_changed 与修正的 session.workflowUpdate）。
 * - D5-1：topicOf 分类表 + miss fallback=stream（R-07）。
 * - D5-1：transient 消息无 seq、不入 ring、不推进 seq 计数。
 * - D5-3/R-03：state+stream 混合 session 正常重连不误报 gap；ring 溢出后 gap=true 全量回放。
 * - ES1：clearSession 对不存在 session no-op（幂等）。
 * - ES2：unsubscribe / unsubscribeAll 对未订阅 ws no-op（幂等）。
 * - ES4：publish 时单个 ws.send 抛错——不影响其它 ws 与 publish。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ServerMessage } from '@taiji/shared'
import { MessageBus, topicOf } from './message-bus.js'
import { DeltaBatchBusAdapter } from './delta-batch-bus.js'
import { DeltaBatchCoalescer } from './delta-batch-coalescer.js'
import { ChatLogBusSink } from './chat-log-record-sink.js'
import type { BusClient } from './types.js'
import { _resetBusObserveStateForTest } from './bus-observe.js'

// bus-observe 观测链走进程级 logger——观测断言只认 mock 面（不触真实日志文件）
vi.mock('../../infra/logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const loggerInfo = vi.mocked((await import('../../infra/logger.js')).logger.info)
const loggerWarn = vi.mocked((await import('../../infra/logger.js')).logger.warn)

// ── mock helpers ─────────────────────────────────────────────

/**
 * 创建 mock BusClient。sent 数组捕获所有 send 调用，便于断言广播内容与次数。
 * readyState 默认 1（OPEN）。
 */
function createMockClient(readyState: number = 1): BusClient & { sent: string[] } {
  const sent: string[] = []
  return {
    readyState,
    send: (data: string) => {
      sent.push(data)
    },
    sent,
  }
}

/**
 * 创建 mock ServerMessage。默认 stream topic（message.message_start——D5 后 text_delta 是
 * transient 不分配 seq，seq 相关测试默认用 stream 类），payload 带 sessionId。
 * state / transient topic 测试用 type 参数覆盖。
 */
function createMockMessage(
  type: string = 'message.message_start',
  payload: Record<string, unknown> = {},
): ServerMessage {
  return {
    type,
    payload: { sessionId: 'test-sid', ...payload },
  } as ServerMessage
}

/**
 * delta 合并批出站 guard 的小阈值（告警 1KB / 截断 8KB——与 outbound-frame-guard.test.ts 同款
 * 阈值参数化：测试注入小阈值走真实分档逻辑，生产路径用 shared 默认 8MB/32MB）。
 */
const DELTA_GUARD_OPTS = { warnBytes: 1024, truncateBytes: 8 * 1024 }

/**
 * 复刻 session-message-handler subscribe case 的 gap 判定表达式（R-03：gap 唯一判定点），
 * 让 bus 层测试可以直接断言 handler 视角的 gap 结论。
 */
function handlerGapFrom(result: { snapshot: ServerMessage[] }, fromSeq: number): boolean {
  const oldestSeq = result.snapshot[0]?.seq ?? 0
  return fromSeq < oldestSeq
}

describe('C7 dead batch interface retirement', () => {
  it('重复记录追加、旧 flush 与零调用进度接口不存在', () => {
    // [chat-log filelog] 记录化接口随日志副本退役：sink 只有观察 / 富化 / 广播三面。
    expect('append' in ChatLogBusSink.prototype).toBe(false)
    expect('appendChatLogRecord' in MessageBus.prototype).toBe(false)
    expect('flushBefore' in DeltaBatchBusAdapter.prototype).toBe(false)
    expect('offerProgress' in DeltaBatchCoalescer.prototype).toBe(false)
    expect('unsubscribeBody' in MessageBus.prototype).toBe(false)
  })
})

describe('MessageBus', () => {
  // ── TC1：publish 分配 per-session 单调 seq ──────────────────────
  it('TC1: publish assigns per-session monotonic seq (1 -> 2 -> 3)', () => {
    const bus = new MessageBus()
    const sid = 's1'
    // 三次 publish 前 lastSeq 应递增 1→2→3
    let { lastSeq } = bus.subscribe(sid, createMockClient())
    expect(lastSeq).toBe(0) // 订阅时尚无 publish

    bus.publish(sid, createMockMessage())
    ;({ lastSeq } = bus.subscribe(sid, createMockClient()))
    expect(lastSeq).toBe(1)

    bus.publish(sid, createMockMessage())
    bus.publish(sid, createMockMessage())
    ;({ lastSeq } = bus.subscribe(sid, createMockClient()))
    expect(lastSeq).toBe(3)
  })

  it('TC1b: seq is per-session isolated (independent counters)', () => {
    const bus = new MessageBus()
    bus.publish('s1', createMockMessage())
    bus.publish('s1', createMockMessage())
    bus.publish('s2', createMockMessage())
    // s1 seq=2, s2 seq=1，互不影响
    expect(bus.subscribe('s1', createMockClient()).lastSeq).toBe(2)
    expect(bus.subscribe('s2', createMockClient()).lastSeq).toBe(1)
  })

  // ── TC2：publish 广播给所有 OPEN subscribers ──────────────────────
  it('TC2: publish broadcasts to all OPEN subscribers', () => {
    const bus = new MessageBus()
    const sid = 's1'
    const ws1 = createMockClient()
    const ws2 = createMockClient()
    bus.subscribe(sid, ws1)
    bus.subscribe(sid, ws2)

    const msg = createMockMessage()
    bus.publish(sid, msg)

    expect(ws1.sent).toHaveLength(1)
    expect(ws2.sent).toHaveLength(1)
    // 广播内容是 JSON.stringify(message)，现在含 seq
    const received1 = JSON.parse(ws1.sent[0])
    const received2 = JSON.parse(ws2.sent[0])
    expect(received1.seq).toBe(1)
    expect(received1.type).toBe('message.message_start')
    expect(received2.seq).toBe(1)
    expect(received2.type).toBe('message.message_start')
  })

  // ── TC1c：多条 publish 的 seq 递增 ──────────────────────
  it('publish 分配 per-session seq，多条递增', () => {
    const bus = new MessageBus(10)
    const ws = createMockClient()
    bus.subscribe('s1', ws)
    bus.publish('s1', createMockMessage('a'))
    bus.publish('s1', createMockMessage('b'))
    bus.publish('s1', createMockMessage('c'))
    expect(JSON.parse(ws.sent[0]).seq).toBe(1)
    expect(JSON.parse(ws.sent[1]).seq).toBe(2)
    expect(JSON.parse(ws.sent[2]).seq).toBe(3)
  })

  // ── TC1d：不同 session 的 seq 独立递增 ──────────────────────
  it('不同 session 的 seq 独立递增', () => {
    const bus = new MessageBus(10)
    const ws = createMockClient()
    bus.subscribe('a', ws)
    bus.subscribe('b', ws)
    bus.publish('a', createMockMessage('x'))
    bus.publish('b', createMockMessage('y'))
    bus.publish('a', createMockMessage('z'))
    // session-a: seq 1, 2; session-b: seq 1
    // ws.sent[0] = a:x seq1, ws.sent[1] = b:y seq1, ws.sent[2] = a:z seq2
    expect(JSON.parse(ws.sent[0]).seq).toBe(1) // session a, first
    expect(JSON.parse(ws.sent[1]).seq).toBe(1) // session b, first
    expect(JSON.parse(ws.sent[2]).seq).toBe(2) // session a, second
  })

  // ── TC1e：subscribe snapshot 中消息带 seq ──────────────────────
  it('subscribe 返回的 snapshot 中消息带 seq', () => {
    const bus = new MessageBus(10)
    const ws = createMockClient()
    bus.publish('s1', createMockMessage('a'))
    bus.publish('s1', createMockMessage('b'))
    const result = bus.subscribe('s1', ws)
    expect(result.snapshot[0].seq).toBe(1)
    expect(result.snapshot[1].seq).toBe(2)
    expect(result.lastSeq).toBe(2)
  })

  // ── TC3：subscribe 返回 ring snapshot + stateSnapshot + lastSeq ──────────────────────
  it('TC3: subscribe returns ring snapshot (shallow copy) + lastSeq', () => {
    const bus = new MessageBus()
    const sid = 's1'
    const m1 = createMockMessage()
    const m2 = createMockMessage()
    bus.publish(sid, m1)
    bus.publish(sid, m2)

    const { snapshot, lastSeq } = bus.subscribe(sid, createMockClient())
    expect(lastSeq).toBe(2)
    expect(snapshot).toHaveLength(2)
    expect(snapshot[0]).toBe(m1) // ring 内部引用
    expect(snapshot[1]).toBe(m2)
  })

  it('TC3b: subscribe snapshot is a shallow copy (mutating it does not affect ring)', () => {
    const bus = new MessageBus()
    const sid = 's1'
    bus.publish(sid, createMockMessage())
    const { snapshot } = bus.subscribe(sid, createMockClient())
    snapshot.pop() // 外部修改

    // 内部 ring 不受影响：再次 subscribe 仍拿到 1 条
    const { snapshot: snapshot2 } = bus.subscribe(sid, createMockClient())
    expect(snapshot2).toHaveLength(1)
  })

  // ── TC4：unsubscribe 取消单 session 订阅 ──────────────────────
  it('TC4: unsubscribe removes ws from single session subscribers + reverse map', () => {
    const bus = new MessageBus()
    const sid = 's1'
    const ws = createMockClient()
    bus.subscribe(sid, ws)
    bus.publish(sid, createMockMessage())
    expect(ws.sent).toHaveLength(1)

    bus.unsubscribe(sid, ws)
    bus.publish(sid, createMockMessage())

    // 取消订阅后不再收新消息
    expect(ws.sent).toHaveLength(1)
  })

  it('TC4b: unsubscribe keeps ws subscribed to other sessions', () => {
    const bus = new MessageBus()
    const ws = createMockClient()
    bus.subscribe('s1', ws)
    bus.subscribe('s2', ws)

    bus.unsubscribe('s1', ws)
    bus.publish('s2', createMockMessage())

    // s2 订阅仍在，能收到 s2 的广播
    expect(ws.sent).toHaveLength(1)
  })

  // ── TC5：unsubscribeAll 清理 ws 全部 session 订阅 ──────────────────────
  it('TC5: unsubscribeAll removes ws from all sessions', () => {
    const bus = new MessageBus()
    const ws = createMockClient()
    bus.subscribe('s1', ws)
    bus.subscribe('s2', ws)
    bus.subscribe('s3', ws)

    bus.unsubscribeAll(ws)

    bus.publish('s1', createMockMessage())
    bus.publish('s2', createMockMessage())
    bus.publish('s3', createMockMessage())

    // 三个 session 都不再广播给 ws
    expect(ws.sent).toHaveLength(0)
  })

  // ── TC6：clearSession 删除整个 SessionBusState ──────────────────────
  it('TC6: clearSession deletes the whole SessionBusState + cleans reverse map', () => {
    const bus = new MessageBus()
    const sid = 's1'
    const ws1 = createMockClient()
    const ws2 = createMockClient()
    bus.subscribe(sid, ws1)
    bus.subscribe(sid, ws2)
    bus.publish(sid, createMockMessage())
    expect(ws1.sent).toHaveLength(1)

    bus.clearSession(sid)

    // 清除后该 session 不再广播给原订阅者
    bus.publish(sid, createMockMessage())
    expect(ws1.sent).toHaveLength(1)
    expect(ws2.sent).toHaveLength(1)

    // 清除后重新 subscribe 是全新状态：lastSeq 已被新 publish 推进到 1，
    // 但 ring 仅有 1 条（清除前的历史已丢）。验证 clearSession 把旧 ring/seq 清零：
    // 不 publish 直接 subscribe（全新 bus 对照），seqCounter 应为 0。
    const freshBus = new MessageBus()
    const freshSub = freshBus.subscribe(sid, createMockClient())
    expect(freshSub.lastSeq).toBe(0)
    expect(freshSub.snapshot).toHaveLength(0)
    // 原 bus 清除后再 publish 1 条：ring 只有这 1 条新消息（旧 2 条已丢）
    const { snapshot } = bus.subscribe(sid, createMockClient())
    expect(snapshot).toHaveLength(1)
  })

  it('TC6b: clearSession cleans wsSubscriptions reverse map (ws can resubscribe cleanly)', () => {
    const bus = new MessageBus()
    const sid = 's1'
    const ws = createMockClient()
    bus.subscribe(sid, ws)
    bus.clearSession(sid)

    // unsubscribeAll 不应误删（反查表已清，ws entry 不存在）
    expect(() => bus.unsubscribeAll(ws)).not.toThrow()

    // 重新 subscribe 后 unsubscribeAll 能正确清理
    bus.subscribe(sid, ws)
    bus.unsubscribeAll(ws)
    bus.publish(sid, createMockMessage())
    expect(ws.sent).toHaveLength(0)
  })

  // ── TC6c：seq 空间跨 clearSession 延续（A5 第二层缺陷修复）──────────────
  // pi 崩溃销毁链 clearSession 删 entry → renderer 立即重订阅 → 恢复后的帧若从 0 重计 seq，
  // 会被订阅方 lastSeenSeq 基线（exited 前已推进到高水位）全部判重丢弃。高水位继承让 seq
  // 跨 entry 重建单调，订阅方基线与新帧自然衔接（runtime 交付侧 A5 修复的协议配套）。
  it('TC6c: seq space survives clearSession — rebuilt entry inherits high-water seq', () => {
    const bus = new MessageBus()
    const sid = 's1'
    // 计数推进到 3（3 条 stream 帧各占一个 seq）
    bus.publish(sid, createMockMessage('message.message_start', { n: 1 }))
    bus.publish(sid, createMockMessage('message.complete', { n: 2 }))
    bus.publish(sid, createMockMessage('message.status', { n: 3 }))
    bus.clearSession(sid)

    // 重订阅：lastSeq = 高水位（非 0）——订阅方基线衔接旧 seq 空间
    const resub = bus.subscribe(sid, createMockClient())
    expect(resub.lastSeq).toBe(3)

    // 重建后的 publish：seq 延续（4），订阅方 seq 去重（seq > lastSeenSeq）正常放行
    const ws = createMockClient()
    bus.subscribe(sid, ws)
    bus.publish(sid, createMockMessage('message.complete', { n: 4 }))
    expect(ws.sent).toHaveLength(1)
    const frame = JSON.parse(ws.sent[0]!) as { seq?: number }
    expect(frame.seq).toBe(4)
  })

  // ── TC6d：forgetSession 永久删除回收（dmg-r1-6），与 clearSession 销毁语义区分 ──────────
  // clearSession 保留高水位（TC6c：同 id 重建场景的崩溃销毁语义）；forgetSession 是真删除
  //（id 永不复用）的显式回收入口——重建后 seq 从 0 重计，长驻进程 seqHighWater 不随会话
  // 建删循环无界增长。
  it('TC6d: forgetSession drops high-water — rebuilt entry starts seq from 0; clearSession alone keeps inheritance', () => {
    const bus = new MessageBus()
    const sid = 's1'
    bus.publish(sid, createMockMessage('message.message_start', { n: 1 }))
    bus.publish(sid, createMockMessage('message.complete', { n: 2 }))

    // 对照腿：仅 clearSession（崩溃销毁语义）——高水位保留，重建继承（TC6c 锁定语义）
    bus.clearSession(sid)
    expect(bus.subscribe(sid, createMockClient()).lastSeq).toBe(2)

    // 回收腿：真删除链现场（clearSession 先登记高水位 → forgetSession 回收）——重建从 0 起
    bus.clearSession(sid)
    bus.forgetSession(sid)
    expect(bus.subscribe(sid, createMockClient()).lastSeq).toBe(0)
    const ws = createMockClient()
    bus.subscribe(sid, ws)
    bus.publish(sid, createMockMessage('message.complete', { n: 3 }))
    expect(ws.sent).toHaveLength(1)
    const frame = JSON.parse(ws.sent[0]!) as { seq?: number }
    expect(frame.seq).toBe(1)
  })

  it('TC6d: forgetSession is idempotent — unknown sid no-op, repeated calls safe (ES5)', () => {
    const bus = new MessageBus()
    expect(() => bus.forgetSession('never-existed')).not.toThrow()
    bus.forgetSession('never-existed')
    expect(bus.subscribe('never-existed', createMockClient()).lastSeq).toBe(0)
  })

  // ── TC7：ring 覆盖写满时淘汰最旧（D5-3 O(1)）──────────────────────
  it('TC7: ring overwrites oldest when full (O(1) ring buffer), does not block publish', () => {
    const bus = new MessageBus(3) // 小容量便于测试
    const sid = 's1'
    bus.publish(sid, createMockMessage('message.message_start', { n: 1 }))
    bus.publish(sid, createMockMessage('message.complete', { n: 2 }))
    bus.publish(sid, createMockMessage('message.status', { n: 3 }))

    // 容量 3，再 publish 应覆盖最旧（n:1）
    bus.publish(sid, createMockMessage('message.error', { n: 4 }))

    const { snapshot } = bus.subscribe(sid, createMockClient())
    expect(snapshot).toHaveLength(3)
    // 淘汰最旧 n:1，保留 n:2,3,4，且按 seq 顺序导出
    expect((snapshot[0].payload as { n: number }).n).toBe(2)
    expect((snapshot[1].payload as { n: number }).n).toBe(3)
    expect((snapshot[2].payload as { n: number }).n).toBe(4)

    // seq 仍单调递增（publish 不被阻塞）——4 次 publish 后 lastSeq=4
    expect(bus.subscribe(sid, createMockClient()).lastSeq).toBe(4)
  })

  // ── TC8：双向不变量 sessions[sid].subscribers ↔ wsSubscriptions[ws] ──────────────────────
  it('TC8: bidirectional invariant — subscribe/unsubscribe keep both maps consistent', () => {
    const bus = new MessageBus()
    const ws = createMockClient()
    bus.subscribe('s1', ws)
    bus.subscribe('s2', ws)

    // unsubscribe s1 后，ws 仍在 s2 的 subscribers（反查表不误删）
    bus.unsubscribe('s1', ws)
    bus.publish('s2', createMockMessage())
    expect(ws.sent).toHaveLength(1)

    // unsubscribe s2 后反查表 ws entry 应被清空（集合 size=0 时 delete entry）
    bus.unsubscribe('s2', ws)
    // 再次 subscribe 同一 ws 不应有副作用残留
    bus.subscribe('s3', ws)
    bus.unsubscribeAll(ws)
    bus.publish('s3', createMockMessage())
    expect(ws.sent).toHaveLength(1) // 仅 s2 的 1 条，s3 已 unsubscribeAll
  })

  it('TC8b: invariant holds across clearSession + unsubscribeAll interplay', () => {
    const bus = new MessageBus()
    const ws1 = createMockClient()
    const ws2 = createMockClient()
    bus.subscribe('s1', ws1)
    bus.subscribe('s1', ws2)
    bus.subscribe('s2', ws1)

    bus.clearSession('s1')
    // s1 清除后，ws1 仍订阅 s2，ws2 应无任何订阅
    bus.publish('s2', createMockMessage())
    expect(ws1.sent).toHaveLength(1)
    expect(ws2.sent).toHaveLength(0)

    // ws1 可以干净地 unsubscribeAll（只剩 s2）
    expect(() => bus.unsubscribeAll(ws1)).not.toThrow()
    bus.publish('s2', createMockMessage())
    expect(ws1.sent).toHaveLength(1) // 不再增加
  })

  // ── TC9：publish 到非 OPEN ws 不发 ──────────────────────
  it('TC9: publish does not send to non-OPEN (readyState !== 1) ws', () => {
    const bus = new MessageBus()
    const sid = 's1'
    const openWs = createMockClient(1) // OPEN
    const closedWs = createMockClient(3) // CLOSED
    bus.subscribe(sid, openWs)
    bus.subscribe(sid, closedWs)

    bus.publish(sid, createMockMessage())

    expect(openWs.sent).toHaveLength(1)
    expect(closedWs.sent).toHaveLength(0) // 非 OPEN 不发
  })

  // ── TC10：state topic typeKey 覆盖 ──────────────────────
  it('TC10: state topic typeKey overwrites (same typeKey newer message wins)', () => {
    const bus = new MessageBus()
    const sid = 's1'
    // D5-2 映射：session.commands → 'commands'
    const cmd1 = createMockMessage('session.commands', { commands: [{ name: 'a' }] })
    const cmd2 = createMockMessage('session.commands', { commands: [{ name: 'a' }, { name: 'b' }] })
    bus.publish(sid, cmd1)
    bus.publish(sid, cmd2)

    // D5-1：state 类不入 ring——snapshot 不含 state 消息
    const { snapshot, stateSnapshot, lastSeq } = bus.subscribe(sid, createMockClient())
    expect(snapshot).toHaveLength(0)
    expect(lastSeq).toBe(2) // state 类仍分配 seq（统一计数器，R-03）

    // stateSnapshot 覆盖语义：同 typeKey（'commands'）只保留最新（cmd2），
    // 长度 = 已 publish 的不同 typeKey 数（此处仅 'commands' 1 个）。
    expect(stateSnapshot).toHaveLength(1)
    expect(stateSnapshot[0]).toBe(cmd2)

    // 核心：state topic 与 stream topic 混合 publish 都正常工作。
    const ctxMsg = createMockMessage('context.update', { usagePercent: 50 })
    bus.publish(sid, ctxMsg)
    const sub3 = bus.subscribe(sid, createMockClient())
    // state 不入 ring：snapshot 仍为 0
    expect(sub3.snapshot).toHaveLength(0)
    // stateSnapshot 增至 2 个 typeKey（commands + context）
    expect(sub3.stateSnapshot).toHaveLength(2)
    expect(sub3.lastSeq).toBe(3)
  })

  it('TC10b: non-state topics do not enter stateSnapshot (no typeKey match)', () => {
    const bus = new MessageBus()
    const sid = 's1'
    // message.complete 是 stream 类（不在 STATE_TYPE_KEY_MAP）→ stateTypeKey 返回 null
    bus.publish(sid, createMockMessage('message.complete', { text: 'hi' }))
    const { snapshot, stateSnapshot, lastSeq } = bus.subscribe(sid, createMockClient())
    expect(snapshot).toHaveLength(1)
    // 非 state topic 不进 stateSnapshot
    expect(stateSnapshot).toHaveLength(0)
    expect(lastSeq).toBe(1)
  })

  // ── TC11：subscribe 返回 stateSnapshot（wave:remove-bandaids，D5-2 补全修正后）──────────────────────
  it('TC11: subscribe returns stateSnapshot with 5 state topics last-value (independent from snapshot)', () => {
    const bus = new MessageBus()
    const sid = 's1'
    // 5 个 state topic 各 publish 多次（最后值是最新的）+ 一条 stream 消息
    const cmds = createMockMessage('session.commands', { commands: [{ name: 'cmd' }] })
    const ctx = createMockMessage('context.update', { usagePercent: 42 })
    const subs = createMockMessage('session.subagents', { subagents: [{ subagentId: 's1' }] })
    const wfUpdate = createMockMessage('session.workflowUpdate', { runId: 'w1', status: 'running' })
    const stateChanged = createMockMessage('session.state_changed', { modelId: 'm1', thinkingLevel: 'high' })
    const streamMsg = createMockMessage('message.complete', { text: 'stream' })
    bus.publish(sid, createMockMessage('session.commands', { commands: [] })) // 旧 commands，应被覆盖
    bus.publish(sid, cmds)
    bus.publish(sid, ctx)
    bus.publish(sid, subs)
    bus.publish(sid, wfUpdate)
    bus.publish(sid, stateChanged)
    bus.publish(sid, streamMsg)

    const { snapshot, stateSnapshot, lastSeq } = bus.subscribe(sid, createMockClient())

    // snapshot 只含 stream 消息（D5-1：state 类不入 ring）
    expect(snapshot).toHaveLength(1)
    expect(snapshot[0]).toBe(streamMsg)
    // 全部 7 条 publish 都分配 seq（state+stream 统一计数器）
    expect(lastSeq).toBe(7)
    // stateSnapshot 含 5 个 state topic 的最新值（按 typeKey 去重，旧 commands 已被 cmds 覆盖）
    expect(stateSnapshot).toHaveLength(5)
    // 按 type 检索（不依赖数组顺序）
    const findByType = (type: string): ServerMessage =>
      stateSnapshot.find((m) => m.type === type)!
    expect(findByType('session.commands')).toBe(cmds) // 最新 commands
    expect(findByType('context.update')).toBe(ctx)
    expect(findByType('session.subagents')).toBe(subs)
    expect(findByType('session.workflowUpdate')).toBe(wfUpdate)
    expect(findByType('session.state_changed')).toBe(stateChanged)
    // streamMsg 不在 stateSnapshot（非 state topic）
    expect(stateSnapshot.find((m) => m.type === 'message.complete')).toBeUndefined()
  })

  it('TC11b: subscribe stateSnapshot is a shallow copy (mutating it does not affect internal Map)', () => {
    const bus = new MessageBus()
    const sid = 's1'
    bus.publish(sid, createMockMessage('session.commands', { commands: [] }))
    const { stateSnapshot } = bus.subscribe(sid, createMockClient())
    stateSnapshot.pop() // 外部修改

    // 内部 Map 不受影响：再次 subscribe 仍拿到 1 个 typeKey
    const sub2 = bus.subscribe(sid, createMockClient())
    expect(sub2.stateSnapshot).toHaveLength(1)
  })

  it('TC11c: subscribe on never-published session returns empty stateSnapshot', () => {
    const bus = new MessageBus()
    // 从未 publish 的 session：stateSnapshot 为空数组
    const { snapshot, stateSnapshot, lastSeq } = bus.subscribe('fresh', createMockClient())
    expect(snapshot).toHaveLength(0)
    expect(stateSnapshot).toHaveLength(0)
    expect(lastSeq).toBe(0)
  })

  // ── D5-1：topicOf 分类表 + fallback ──────────────────────
  it('D5-1: topicOf classifies known types and falls back to stream on miss (R-07)', () => {
    // state 类
    expect(topicOf('session.commands')).toBe('state')
    expect(topicOf('context.update')).toBe('state')
    expect(topicOf('session.subagents')).toBe('state')
    expect(topicOf('session.workflowUpdate')).toBe('state')
    expect(topicOf('session.state_changed')).toBe('state')
    // stream 类（抽样）
    expect(topicOf('message.message_start')).toBe('stream')
    expect(topicOf('message.complete')).toBe('stream')
    expect(topicOf('message.error')).toBe('stream')
    expect(topicOf('session.exited')).toBe('stream')
    expect(topicOf('terminal.alive')).toBe('stream')
    // extension:* 全族（setEditorText 为 session 级 push 型，W06-M1 补录）
    expect(topicOf('extension:setEditorText')).toBe('stream')
    // transient 类（全量）
    expect(topicOf('message.text_delta')).toBe('transient')
    expect(topicOf('message.thinking_delta')).toBe('transient')
    expect(topicOf('message.thinking_start')).toBe('transient')
    expect(topicOf('message.thinking_end')).toBe('transient')
    expect(topicOf('subagent.stream_delta')).toBe('transient')
    // B2 subagent-stream-chunk：增量内容 chunk 与清除帧同族 transient——不分配 seq、不入 ring、
    // 不写快照，直传订阅者；收敛走失步/接入拉取（session.getSubagentStreamState）
    expect(topicOf('subagent.stream_chunk')).toBe('transient')
    expect(topicOf('terminal.data')).toBe('transient')
    expect(topicOf('message.stream_warn')).toBe('transient')
    expect(topicOf('plugin:viewUpdate')).toBe('transient')
    // 未入表类型 fallback = stream（R-07：与改造前「所有 publish 都入 ring」语义一致，最安全）
    expect(topicOf('message.future_type')).toBe('stream')
    expect(topicOf('whatever.unknown')).toBe('stream')
  })

  it('D5-1/R-07: unknown type behaves as stream — assigns seq and enters ring', () => {
    const bus = new MessageBus(10)
    const sid = 's1'
    bus.publish(sid, createMockMessage('message.future_unknown_type', { n: 1 }))
    const { snapshot, lastSeq } = bus.subscribe(sid, createMockClient())
    // fallback=stream：分配 seq + 入 ring（新增消息类型忘记入表时不产生行为回归）
    expect(lastSeq).toBe(1)
    expect(snapshot).toHaveLength(1)
    expect(snapshot[0].seq).toBe(1)
  })

  // ── D5-1：transient 消息无 seq、不入 ring、不推进 seq 计数 ──────────────────────
  // [chat-log perf-batch] delta 类 transient（text_delta / thinking_delta）在缺省 batch 模式下
  // 被同拍合并成一条 message.delta_batch（拍尾 flush）；其余 transient（terminal.data /
  // plugin:viewUpdate）仍逐条直传。transient 语义（无 seq / 不入 ring / 不推进计数器）不变。
  // [chat-log conflation-ack] 消费方先回水位（client.ack → bus.acknowledge）——未追平记录位置时
  // 批会被扣留合并，故本例在发 delta 前先 ack，验的正是「ack 及时 = 逐批发送、顺序保证不变」。
  it('D5-1: transient publish sends to subscribers without seq, ring size and seq counter unchanged', async () => {
    const bus = new MessageBus(10)
    const sid = 's1'
    const ws = createMockClient()
    bus.subscribe(sid, ws)

    // 先发一条 stream（seq=1）建立基线
    bus.publish(sid, createMockMessage('message.message_start', { n: 'base' }))
    expect(JSON.parse(ws.sent[0]).seq).toBe(1)
    // 消费方回报水位（client.ack）：追平 seq=1 → 后续 delta 批不扣留
    bus.acknowledge(sid, 1)

    // transient：直传订阅者但无 seq 字段。delta 类被同拍合并——下一条非 delta 帧发布前
    // 先冲刷待发批（顺序保证），故批帧落在 terminal.data 之前。
    bus.publish(sid, createMockMessage('message.text_delta', { delta: 'tok' }))
    bus.publish(sid, createMockMessage('terminal.data', { chunk: 'out' }))
    bus.publish(sid, createMockMessage('plugin:viewUpdate', { view: 'v' }))

    expect(ws.sent).toHaveLength(4)
    const batch = JSON.parse(ws.sent[1])
    const t2 = JSON.parse(ws.sent[2])
    const t3 = JSON.parse(ws.sent[3])
    // transient 消息无 seq 字段（routeInbound 对无 seq 消息直接 dispatch，不做 gap 检测）
    expect(batch.seq).toBeUndefined()
    expect(t2.seq).toBeUndefined()
    expect(t3.seq).toBeUndefined()
    expect(batch.type).toBe('message.delta_batch')
    expect(t2.type).toBe('terminal.data')

    // ring 长度不变（transient 不入 ring）、seq 计数不变（transient 不分配）
    const { snapshot, lastSeq } = bus.subscribe(sid, createMockClient())
    expect(snapshot).toHaveLength(1) // 仅基线 stream 消息
    expect(lastSeq).toBe(1) // 3 条 transient 未推进计数器
  })

  // ── [chat-log conflation-ack] ack 滞后时同块 delta 批被扣留合并（K1 的 bus 级形态）──────
  it('conflation-ack: 消费方未回水位时同块 delta 批扣留合并，ack 到达后放行一条', async () => {
    const bus = new MessageBus(10)
    const sid = 's1'
    const ws = createMockClient()
    bus.subscribe(sid, ws)
    // 记录帧建立 seq 锚（legacy 已回报水位 0，后续批判为滞后）
    bus.publish(sid, createMockMessage('message.message_start', { key: 'a-1' }))
    bus.acknowledge(sid, 0)
    bus.publish(sid, createMockMessage('message.text_delta', { key: 'warm', contentIndex: 0, from: 0, delta: 'warmup' }))
    await Promise.resolve()
    const before = ws.sent.length
    // 三个拍各一条同块 delta（拍界只靠微任务排空，无任何定时器）
    bus.publish(sid, createMockMessage('message.text_delta', { key: 'a-1', contentIndex: 0, from: 0, delta: 'he' }))
    await Promise.resolve()
    bus.publish(sid, createMockMessage('message.text_delta', { key: 'a-1', contentIndex: 0, from: 2, delta: 'llo' }))
    await Promise.resolve()
    bus.publish(sid, createMockMessage('message.text_delta', { key: 'a-1', contentIndex: 0, from: 5, delta: '!' }))
    await Promise.resolve()
    // 三批全部扣留：除基线记录帧外零 delta 出站
    expect(ws.sent.length).toBe(before)
    // 消费方追平 → 放行一条，正文 concat
    bus.acknowledge(sid, 1)
    expect(ws.sent.length).toBe(before + 1)
    const frame = JSON.parse(ws.sent[ws.sent.length - 1]!)
    expect(frame.type).toBe('message.delta_batch')
    // 合并粒度 = 帧：三条 delta 逐条保留，文本顺序拼接
    expect(frame.payload.deltas).toEqual([
      { key: 'a-1', contentIndex: 0, type: 'text', from: 0, text: 'he' },
      { key: 'a-1', contentIndex: 0, type: 'text', from: 2, text: 'llo' },
      { key: 'a-1', contentIndex: 0, type: 'text', from: 5, text: '!' },
    ])
  })

  // ── C-comm-14：delta 合并批出站过等价双档判定（dmg-r3-4）───────────────────
  // 逐条 text_delta / thinking_delta 在 publish 中折算进批即提前 return（不是 wire 帧），
  // 合并后的 message.delta_batch 由出站单点（sendTo / broadcastLoggedRecord /
  // broadcastSelective）调用 guardSerializedOutboundFrame 做与 push 主通路同档的字节判定：
  // ≤告警档放行；告警档~截断档放行 + 哨兵 warn；超截断档整条丢弃（批未登记大字段，miss 语义）。
  it('dmg-r3-4: 合并 delta 批超告警档 → 8MB 哨兵 warn 且帧照常送达（per-client sendTo 路径）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const bus = new MessageBus(10, DELTA_GUARD_OPTS)
    const sid = 's1'
    const ws = createMockClient()
    bus.subscribe(sid, ws)
    // 生产 per-client 路径：先回水位建立背压基线（否则批被 conflation 扣留）
    bus.acknowledge(sid, 0, ws)

    bus.publish(sid, createMockMessage('message.text_delta', { key: 'a-1', contentIndex: 0, from: 0, delta: 'y'.repeat(2000) }))
    await Promise.resolve()

    const batch = ws.sent.map((s) => JSON.parse(s) as ServerMessage).find((f) => f.type === 'message.delta_batch')
    expect(batch).toBeDefined()
    expect((batch!.payload as { deltas: Array<{ text: string }> }).deltas[0]!.text).toHaveLength(2000)
    expect(
      warn.mock.calls.some(
        (args) => String(args[0]).includes('[outbound-frame-guard] large outbound push frame (warn)') && String(args[0]).includes('message.delta_batch'),
      ),
    ).toBe(true)
  })

  it('dmg-r3-4: 合并 delta 批超截断档 → 整条丢弃不发送（per-client sendTo 路径）', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const bus = new MessageBus(10, DELTA_GUARD_OPTS)
    const sid = 's1'
    const ws = createMockClient()
    bus.subscribe(sid, ws)
    bus.acknowledge(sid, 0, ws)

    bus.publish(sid, createMockMessage('message.text_delta', { key: 'a-1', contentIndex: 0, from: 0, delta: 'z'.repeat(9000) }))
    await Promise.resolve()

    expect(ws.sent.filter((s) => (JSON.parse(s) as ServerMessage).type === 'message.delta_batch')).toHaveLength(0)
    expect(
      error.mock.calls.some(
        (args) => String(args[0]).includes('dropped oversize outbound push frame') && String(args[0]).includes('message.delta_batch'),
      ),
    ).toBe(true)
  })

  // ── D5-3/R-03：state+stream 混合 session 正常重连不误报 gap ──────────────────────
  it('D5-3/R-03: state+stream mixed session (5 state + 3 stream) — normal resubscribe has no false gap, snapshots complete', () => {
    const bus = new MessageBus()
    const sid = 's1'
    // 5 条 state（5 个不同 type）+ 3 条 stream 交错 publish
    bus.publish(sid, createMockMessage('session.commands', { commands: [] })) // seq 1
    bus.publish(sid, createMockMessage('message.message_start', { n: 1 })) // seq 2
    bus.publish(sid, createMockMessage('context.update', { usagePercent: 50 })) // seq 3
    bus.publish(sid, createMockMessage('message.tool_call_start', { n: 2 })) // seq 4
    bus.publish(sid, createMockMessage('session.subagents', { subagents: [] })) // seq 5
    bus.publish(sid, createMockMessage('message.complete', { n: 3 })) // seq 6
    bus.publish(sid, createMockMessage('session.workflowUpdate', { runId: 'w1' })) // seq 7
    bus.publish(sid, createMockMessage('session.state_changed', { modelId: 'm1' })) // seq 8

    const result = bus.subscribe(sid, createMockClient())

    // 旧死 gauge（seqCounter > streamRing.length）在此场景恒真（8 > 3）会误报 gap；
    // R-03 后 gap 由 handler 的 fromSeq < ring 最旧 seq 判定——正常重连（fromSeq = lastSeq）不误报。
    expect(result.lastSeq).toBe(8) // state+stream 统一计数器
    expect(result.snapshot).toHaveLength(3) // ring 只存 stream 类
    expect(result.stateSnapshot).toHaveLength(5) // 5 个 state typeKey 的 last-value
    // 模拟 handler 判定（session-message-handler subscribe case 的同构表达式）
    expect(handlerGapFrom(result, result.lastSeq)).toBe(false)
    // 快照完整：snapshot 是 3 条 stream（按 seq 顺序），stateSnapshot 是 5 条 state 最新值
    expect(result.snapshot.map((m) => m.seq)).toEqual([2, 4, 6])
    expect(result.snapshot.every((m) => m.type.startsWith('message.'))).toBe(true)
    const stateTypes = result.stateSnapshot.map((m) => m.type).sort()
    expect(stateTypes).toEqual([
      'context.update',
      'session.commands',
      'session.state_changed',
      'session.subagents',
      'session.workflowUpdate',
    ])
  })

  // ── D5-3：ring 溢出后 oldest seq 正确、gap=true 路径触发全量回放 ──────────────────────
  it('D5-3: after ring overflow, oldest seq is correct and gap=true path serves full snapshot', () => {
    const bus = new MessageBus(3)
    const sid = 's1'
    for (let i = 1; i <= 6; i++) {
      bus.publish(sid, createMockMessage('message.status', { n: i })) // seq 1..6
    }

    const result = bus.subscribe(sid, createMockClient())
    // 溢出后 ring 只剩最近 3 条（seq 4,5,6），oldest seq = 4
    expect(result.snapshot).toHaveLength(3)
    expect(result.snapshot.map((m) => m.seq)).toEqual([4, 5, 6])
    expect(result.lastSeq).toBe(6)

    // 长断线重连（fromSeq=1 早于 ring 最旧 seq 4）→ handler 判定 gap=true → 全量回放
    // （snapshot 不做增量过滤，renderer 触发全量重新拉取）
    expect(handlerGapFrom(result, 1)).toBe(true)

    // fromSeq 落在 ring 覆盖范围内（如 4）→ 增量模式不误报
    expect(handlerGapFrom(result, 4)).toBe(false)
    expect(handlerGapFrom(result, result.lastSeq)).toBe(false)
  })

  it('D5-3: ring wraps multiple times and still exports in seq order', () => {
    const bus = new MessageBus(3)
    const sid = 's1'
    for (let i = 1; i <= 10; i++) {
      bus.publish(sid, createMockMessage('message.status', { n: i }))
    }
    const { snapshot } = bus.subscribe(sid, createMockClient())
    // 多轮覆盖后仍按 seq 顺序导出（8,9,10），无重复无空洞
    expect(snapshot.map((m) => (m.payload as { n: number }).n)).toEqual([8, 9, 10])
    expect(snapshot.map((m) => m.seq)).toEqual([8, 9, 10])
  })

  // ── ES1：clearSession 对不存在 session no-op（幂等）──────────────────────
  it('ES1: clearSession on non-existent session is a no-op', () => {
    const bus = new MessageBus()
    expect(() => bus.clearSession('nonexistent')).not.toThrow()
  })

  // ── ES2：unsubscribe / unsubscribeAll 对未订阅 ws no-op（幂等）──────────────────────
  it('ES2: unsubscribe / unsubscribeAll on non-subscribed ws are no-ops', () => {
    const bus = new MessageBus()
    const ws = createMockClient()
    // 未订阅任何 session
    expect(() => bus.unsubscribe('s1', ws)).not.toThrow()
    expect(() => bus.unsubscribeAll(ws)).not.toThrow()

    // 已订阅 s1，unsubscribe s2（ws 未订阅 s2）应 no-op，不影响 s1
    bus.subscribe('s1', ws)
    bus.unsubscribe('s2', ws)
    bus.publish('s1', createMockMessage())
    expect(ws.sent).toHaveLength(1) // s1 订阅仍在
  })

  // ── ES4：publish 时单个 ws.send 抛错不影响其它 ws 与 publish ──────────────────────
  it('ES4: a single ws.send throwing does not affect other ws or publish', () => {
    const bus = new MessageBus()
    const sid = 's1'
    const goodWs = createMockClient()
    const throwingWs: BusClient = {
      readyState: 1,
      send: () => {
        throw new Error('ws closed unexpectedly')
      },
    }
    bus.subscribe(sid, throwingWs)
    bus.subscribe(sid, goodWs)

    // 抑制 console.warn 保持测试输出干净
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(() => bus.publish(sid, createMockMessage())).not.toThrow()
    } finally {
      warnSpy.mockRestore()
    }

    // 抛错的 ws 不阻塞 goodWs 收到广播
    expect(goodWs.sent).toHaveLength(1)
    // publish 主流程继续：seq 递增、ring 写入正常
    expect(bus.subscribe(sid, createMockClient()).lastSeq).toBe(1)
  })

  // ── widget 帧 state 类化（scheduler-widget-push D3）──────────────────────
  // 'extension:widget' / 'extension:widgetGui' 从 stream 类改 state 类：分配 seq、
  // 写 stateSnapshot（typeKey 从 payload.widgetKey 派生）、不入 ring、照常广播 live。

  it('D3-U1: widget 帧 publish 分配 seq、广播 live、不入 ring，同 key 覆盖快照', () => {
    const bus = new MessageBus()
    const sid = 's1'
    const ws = createMockClient()
    bus.subscribe(sid, ws)
    const w1 = createMockMessage('extension:widgetGui', { widgetKey: 'scheduler', gui: { kind: 'list-tree', rows: ['a'] } })
    bus.publish(sid, w1)
    // live 行为不变：广播照常 + seq 分配（state 类不 transient 化）
    expect(ws.sent).toHaveLength(1)
    const live = JSON.parse(ws.sent[0])
    expect(live.seq).toBe(1)
    expect(live.type).toBe('extension:widgetGui')
    // state 类化：不入 ring、写 stateSnapshot
    const sub1 = bus.subscribe(sid, createMockClient())
    expect(sub1.snapshot).toHaveLength(0)
    expect(sub1.stateSnapshot).toHaveLength(1)
    expect(sub1.stateSnapshot[0]).toBe(w1)
    expect(sub1.lastSeq).toBe(1)
    // 同 (type, widgetKey) 第二帧：live 再广播、快照同 key 覆盖（仍 1 条且为新帧）
    const w2 = createMockMessage('extension:widgetGui', { widgetKey: 'scheduler', gui: { kind: 'list-tree', rows: ['a', 'b'] } })
    bus.publish(sid, w2)
    expect(ws.sent).toHaveLength(2)
    const sub2 = bus.subscribe(sid, createMockClient())
    expect(sub2.stateSnapshot).toHaveLength(1)
    expect(sub2.stateSnapshot[0]).toBe(w2)
  })

  it('D3-U2: typeKey 按 (类型前缀, widgetKey) 派生——不同 widget 与不同类型互不覆盖', () => {
    const bus = new MessageBus()
    const sid = 's1'
    const schedText = createMockMessage('extension:widget', { widgetKey: 'scheduler', lines: ['check-build'] })
    const schedGui = createMockMessage('extension:widgetGui', { widgetKey: 'scheduler', gui: { kind: 'list-tree' } })
    const todoGui = createMockMessage('extension:widgetGui', { widgetKey: 'todo', gui: { kind: 'text' } })
    bus.publish(sid, schedText)
    bus.publish(sid, schedGui)
    bus.publish(sid, todoGui)
    const { stateSnapshot } = bus.subscribe(sid, createMockClient())
    // 3 个独立槽位（widget:scheduler / widgetGui:scheduler / widgetGui:todo）——
    // 若派生丢失类型前缀或 widgetKey 维度，槽位数会 < 3（互撞合并）
    expect(stateSnapshot).toHaveLength(3)
    expect(stateSnapshot.find((m) => m.type === 'extension:widget')).toBe(schedText)
    expect(
      stateSnapshot.find((m) => m.type === 'extension:widgetGui' && (m.payload as { widgetKey: string }).widgetKey === 'scheduler'),
    ).toBe(schedGui)
    expect(
      stateSnapshot.find((m) => m.type === 'extension:widgetGui' && (m.payload as { widgetKey: string }).widgetKey === 'todo'),
    ).toBe(todoGui)
  })

  it('D3-U3: 清屏帧 gui:null 作为 last-value 覆盖快照槽位（清屏语义保留）', () => {
    const bus = new MessageBus()
    const sid = 's1'
    bus.publish(sid, createMockMessage('extension:widgetGui', { widgetKey: 'scheduler', gui: { kind: 'list-tree', rows: ['a'] } }))
    const clear = createMockMessage('extension:widgetGui', { widgetKey: 'scheduler', gui: null })
    bus.publish(sid, clear)
    const { stateSnapshot } = bus.subscribe(sid, createMockClient())
    // 清屏帧覆盖原内容槽位：重订阅拿到 gui:null 帧，renderer 据此删条目（不复活）
    expect(stateSnapshot).toHaveLength(1)
    expect(stateSnapshot[0]).toBe(clear)
    expect((stateSnapshot[0].payload as { gui: unknown }).gui).toBeNull()
  })

  it('D3-U4: widgetKey 缺失/空串（falsy）→ 不入快照 + live 广播与 seq 照常', () => {
    const bus = new MessageBus()
    const sid = 's1'
    const ws = createMockClient()
    bus.subscribe(sid, ws)
    // event-adapter 把缺失 widgetKey 翻译为空串（falsy 判定同一回落路径），undefined 直测缺失形态
    bus.publish(sid, createMockMessage('extension:widget', { widgetKey: undefined, lines: ['x'] }))
    bus.publish(sid, createMockMessage('extension:widgetGui', { widgetKey: '', gui: { kind: 'text' } }))
    // live 行为不变：广播照常、seq 照常分配（缺失回落不等价于 transient 化）
    expect(ws.sent).toHaveLength(2)
    expect(JSON.parse(ws.sent[0]).seq).toBe(1)
    expect(JSON.parse(ws.sent[1]).seq).toBe(2)
    // 快照零写入
    const { snapshot, stateSnapshot, lastSeq } = bus.subscribe(sid, createMockClient())
    expect(snapshot).toHaveLength(0)
    expect(stateSnapshot).toHaveLength(0)
    expect(lastSeq).toBe(2)
  })

  it('D3-U5: 派生 key 缺失 warn 每 type 恰一次（模块级 once，resetModules 隔离验证）', async () => {
    vi.resetModules()
    const { MessageBus: FreshBus } = await import('./message-bus.js')
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const bus = new FreshBus()
      const sid = 's1'
      bus.publish(sid, createMockMessage('extension:widget', { widgetKey: '', lines: ['x'] }))
      bus.publish(sid, createMockMessage('extension:widget', { widgetKey: undefined, lines: ['x'] }))
      bus.publish(sid, createMockMessage('extension:widgetGui', { widgetKey: '', gui: { kind: 'text' } }))
      // 同 type 两条缺失帧只 warn 1 次 + 另一 type 1 次 = message-bus warn 共 2 条
      const mbWarns = warnSpy.mock.calls.filter((args) => String(args[0]).startsWith('[message-bus]'))
      expect(mbWarns).toHaveLength(2)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('D3-U6: 忙会话臂——ring 被 stream 帧充满冲刷后重订阅，widget 帧经 stateSnapshot 构造性恢复', () => {
    const bus = new MessageBus(5) // 小容量 ring 缩放：注入数 ≥ 容量即等效触发冲刷（容量无关拓扑）
    const sid = 's1'
    const widget = createMockMessage('extension:widgetGui', { widgetKey: 'scheduler', gui: { kind: 'list-tree', rows: ['a'] } })
    bus.publish(sid, widget)
    // 注入 > 容量的 stream 帧（对话流冲刷 ring）
    for (let i = 0; i < 8; i++) {
      bus.publish(sid, createMockMessage('message.status', { n: i }))
    }
    const { snapshot, stateSnapshot } = bus.subscribe(sid, createMockClient())
    // ring 内无 widget 帧（widget 已退出 ring，容量全部留给对话帧）
    expect(snapshot).toHaveLength(5)
    expect(snapshot.every((m) => m.type === 'message.status')).toBe(true)
    // 恢复不依赖 ring：widget 帧从 stateSnapshot 构造性恢复
    expect(stateSnapshot).toHaveLength(1)
    expect(stateSnapshot[0]).toBe(widget)
  })

  it('D3-U7: clearSession 整删 per-session 态——widget 快照随 session 清除不残留', () => {
    const bus = new MessageBus()
    const sid = 's1'
    bus.publish(sid, createMockMessage('extension:widgetGui', { widgetKey: 'scheduler', gui: { kind: 'list-tree' } }))
    bus.clearSession(sid)
    // 重新 subscribe：ring 与快照清零；seq 不归零——高水位延续（TC6c，订阅方基线协议）
    const { snapshot, stateSnapshot, lastSeq } = bus.subscribe(sid, createMockClient())
    expect(snapshot).toHaveLength(0)
    expect(stateSnapshot).toHaveLength(0)
    expect(lastSeq).toBe(1)
  })

  it('D3-U8: 同 widgetKey 跨 session 各自独立快照（per-session 隔离）', () => {
    const bus = new MessageBus()
    bus.publish('s1', createMockMessage('extension:widgetGui', { widgetKey: 'scheduler', gui: { kind: 'text' } }))
    bus.publish('s2', createMockMessage('extension:widgetGui', { widgetKey: 'scheduler', gui: { kind: 'list' } }))
    const s1 = bus.subscribe('s1', createMockClient())
    const s2 = bus.subscribe('s2', createMockClient())
    expect(s1.stateSnapshot).toHaveLength(1)
    expect(s2.stateSnapshot).toHaveLength(1)
    expect(s1.stateSnapshot[0]).not.toBe(s2.stateSnapshot[0])
  })
})

// ── [chat-log] 出站口装配 + body 订阅选择性出站（perf-batch P4，增量覆盖率补齐） ──
describe('[chat-log] chatLog 出站口与 body 订阅', () => {
  it('setChatLogFrameObserver / setChatLogFrameEnricher 注入生效：notice 帧经观察口与富化口', () => {
    const bus = new MessageBus()
    const observer = vi.fn()
    const enricher = vi.fn()
    bus.setChatLogFrameObserver(observer)
    bus.setChatLogFrameEnricher(enricher)

    bus.publish('sid-log', createMockMessage('message.notice', { key: 'n-1', kind: 'turn-stopped' }))

    expect(observer).toHaveBeenCalledWith('sid-log', expect.objectContaining({ type: 'message.notice' }))
    expect(enricher).toHaveBeenCalledWith('sid-log', expect.objectContaining({ type: 'message.notice' }))
  })

  it('subscribeBody 后 thinking delta 按连接选择性出站（批帧携带订阅块；transient 不占 seq）', async () => {
    const bus = new MessageBus()
    const client = createMockClient()
    bus.subscribe('sid-body', client)
    bus.subscribeBody('sid-body', client, 'msg-1', 3)
    // 引导位（ADR-0206 ③）：从未 ack 的连接按扣留处理——本例验的是 body 订阅分化，先回水位放行
    bus.acknowledge('sid-body', 0, client)

    bus.publish('sid-body', createMockMessage('message.thinking_delta', { key: 'msg-1', contentIndex: 3, delta: '思' }))
    await Promise.resolve()

    expect(client.sent).toHaveLength(1)
    const frame = JSON.parse(client.sent[0]!) as ServerMessage
    expect(frame.type).toBe('message.delta_batch')
    expect((frame.payload as { deltas?: unknown[] }).deltas).toHaveLength(1)
    expect(bus.lastSeq('sid-body')).toBe(0)
  })
})

describe('[chat-log] legacy 会话级 ack + body 订阅选择性广播', () => {
  it('ack 追平后 legacy 批走按连接挑帧广播（broadcastSelective）', async () => {
    const bus = new MessageBus()
    const client = createMockClient()
    bus.subscribe('sid-legacy', client)
    bus.subscribeBody('sid-legacy', client, 'msg-7', 1)
    // 会话级 ack（无 client）= legacy 背压簿记：everAcked 置位，拍尾不再扣留
    bus.acknowledge('sid-legacy', 100)

    bus.publish('sid-legacy', createMockMessage('message.thinking_delta', { key: 'msg-7', contentIndex: 1, delta: '想' }))
    await Promise.resolve()

    expect(client.sent).toHaveLength(1)
    const frame = JSON.parse(client.sent[0]!) as ServerMessage
    expect(frame.type).toBe('message.delta_batch')
    expect((frame.payload as { deltas?: Array<{ text?: string }> }).deltas?.map((d) => d.text)).toEqual(['想'])
  })

  it('dmg-r3-4: legacy 全量广播段（broadcastLoggedRecord）同样过双档判定——超截断档不发', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const bus = new MessageBus(10, DELTA_GUARD_OPTS)
    const client = createMockClient()
    bus.subscribe('sid-legacy-drop', client)
    // 会话级 ack（无 client）= legacy 全量广播路径（chat-log-record-sink.broadcastLoggedRecord）
    bus.acknowledge('sid-legacy-drop', 0)

    bus.publish('sid-legacy-drop', createMockMessage('message.text_delta', { key: 'msg-9', contentIndex: 0, from: 0, delta: 'z'.repeat(9000) }))
    await Promise.resolve()

    expect(client.sent.filter((s) => (JSON.parse(s) as ServerMessage).type === 'message.delta_batch')).toHaveLength(0)
  })

  it('dmg-r3-4: legacy body 订阅分化路径（broadcastSelective）同样过双档判定——超截断档不发给该连接', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const bus = new MessageBus(10, DELTA_GUARD_OPTS)
    const client = createMockClient()
    bus.subscribe('sid-legacy-selective', client)
    bus.subscribeBody('sid-legacy-selective', client, 'msg-8', 0)
    bus.acknowledge('sid-legacy-selective', 0)

    bus.publish('sid-legacy-selective', createMockMessage('message.thinking_delta', { key: 'msg-8', contentIndex: 0, from: 0, delta: 'w'.repeat(9000) }))
    await Promise.resolve()

    expect(client.sent.filter((s) => (JSON.parse(s) as ServerMessage).type === 'message.delta_batch')).toHaveLength(0)
  })
})

// ── delta-batch-coalescer（并入自 src/services/message-bus/__tests__/delta-batch-coalescer.test.ts）──
//
// delta 同拍合并器单测（chat-log perf-batch 枝 design.md 契约要点 5 + conflation-ack 枝 K1）。
// test-growth files 棘轮并簇并入（宿主 = MessageBus 单元文件：合并器是 message-bus 出站层
// 组件，DeltaBatchCoalescer 本就由本文件 import）。零 vi.mock / 零 hook / 零 env 直写，
// 无互斥冲突；重名顶层标识符按 _mN 惯例加 coalescer 前缀。
//
// 覆盖（↔ 实现位置）：
// - 同拍多条 delta 合成一帧（`from` = 块内绝对偏移；一批 = 一帧）
// - flush 由 queueMicrotask 驱动（同步段内不发送；无任何 timer）
// - `flushBefore` 顺序保证：非 delta 帧发布前先冲刷待发批
// - 多块 / 多消息在一帧内各成一个 delta 条目
// - body 订阅分化：无订阅 → 单 payload；有订阅 → 订阅者收全量、未订阅者只收 text + progress
// - 空 delta 不成帧（无内容可送）
// - dispose 丢弃待发批
// - [conflation-ack] ack 滞后时同块多批合并为一帧；ack 追平即放行；ack 及时逐批发送
// - [conflation-ack] 引导位：从未 ack 的消费方扣留、首条 ack 到达即放行（生产连接与 legacy 同口径）
// - [conflation-ack] 权威体（block_end / message_end）超前时扣留批作废

interface CoalescerRecorder { // oe-exempt:20261130:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  broadcast: string[]
  selective: Array<{ pick: (c: object) => ServerMessage }>
  targeted: Array<{ client: object; frame: ServerMessage }>
  observed: string[]
  /** 最近一次经 broadcast 出站的帧（progress 累计口径断言用） */
  lastFrame?: ServerMessage
}
const batchPayload = (f?: ServerMessage) => (f?.payload ?? {}) as { deltas?: unknown[]; progress?: unknown[] }

function makeCoalescerHost(epoch = 3, seq = 0) {
  const rec: CoalescerRecorder = { broadcast: [], selective: [], targeted: [], observed: [], lastFrame: undefined }
  const host = {
    broadcast: (sid: string, frame: ServerMessage) => { rec.broadcast.push(frame.type); rec.lastFrame = frame },
    broadcastSelective: (sid: string, pick: (c: object) => ServerMessage) => { rec.selective.push({ pick }) },
    sendTo: (_sid: string, client: object, frame: ServerMessage) => { rec.targeted.push({ client, frame }) },
    observe: (sid: string, frame: ServerMessage) => { rec.observed.push(frame.type) },
    subscribersOf: () => [] as object[],
    seqOf: () => seq,
  }
  return { host, rec }
}

/** 微任务排空（同拍合并的 flush 时机；不用 timer）。 */
const drainCoalescer = async () => { for (let i = 0; i < 4; i++) await Promise.resolve() }

function coalescerTextDelta(key: string, from: number, text: string) {
  return { key, contentIndex: 0, type: 'text' as const, from, text }
}

describe('DeltaBatchCoalescer 同拍合并', () => {
  it('同拍多条 delta 合成一帧，from = 块内绝对偏移', async () => {
    const { host, rec } = makeCoalescerHost()
    const c = new DeltaBatchCoalescer(host)
    c.offer('s1', coalescerTextDelta('a-1', 0, 'he'))
    c.offer('s1', coalescerTextDelta('a-1', 2, 'llo'))
    // 同步段内不出站（拍尾才 flush）
    expect(rec.broadcast).toEqual([])
    await drainCoalescer()
    expect(rec.broadcast).toEqual(['message.delta_batch'])
    expect(rec.observed).toEqual(['message.delta_batch'])
  })

  it('flushBefore 顺序保证：非 delta 帧前先冲刷', async () => {
    const { host, rec } = makeCoalescerHost()
    const c = new DeltaBatchCoalescer(host)
    c.offer('s1', coalescerTextDelta('a-1', 0, 'x'))
    c.flushBefore('s1')
    expect(rec.broadcast).toEqual(['message.delta_batch'])
    await drainCoalescer()
    // 已冲刷：拍尾不再重复发
    expect(rec.broadcast).toEqual(['message.delta_batch'])
  })

  it('空 delta 不成帧', async () => {
    const { host, rec } = makeCoalescerHost()
    const c = new DeltaBatchCoalescer(host)
    c.offer('s1', coalescerTextDelta('a-1', 0, ''))
    await drainCoalescer()
    expect(rec.broadcast).toEqual([])
  })

  it('dispose 丢弃待发批', async () => {
    const { host, rec } = makeCoalescerHost()
    const c = new DeltaBatchCoalescer(host)
    c.offer('s1', coalescerTextDelta('a-1', 0, 'x'))
    c.dispose('s1')
    await drainCoalescer()
    expect(rec.broadcast).toEqual([])
  })

  it('thinking 块带 progress chip；body 订阅分化 payload', async () => {
    const wsA = { id: 'ws-a' }
    const wsB = { id: 'ws-b' }
    const subscribers = new Set<object>([wsA, wsB])
    const rec = { broadcast: [] as string[], selective: [] as Array<{ pick: (c: object) => ServerMessage }>, targeted: [] as Array<{ client: object; frame: ServerMessage }>, observed: [] as string[] }
    const host = {
      broadcast: () => { rec.broadcast.push('single') },
      broadcastSelective: (_sid: string, pick: (c: object) => ServerMessage) => { rec.selective.push({ pick }) },
      sendTo: (_sid: string, client: object, frame: ServerMessage) => { rec.targeted.push({ client, frame }) },
      observe: () => { rec.observed.push('observed') },
      subscribersOf: () => subscribers,
      seqOf: () => 0,
    }
    const c = new DeltaBatchCoalescer(host)
    c.subscribeBody('s1', wsA, 'a-1', 0)
    // 两个连接各自建立并回报订阅基线；本验证的是 body 订阅分化（未 ack 连接按引导位扣留）。
    c.registerSubscriber('s1', wsA, 0)
    c.registerSubscriber('s1', wsB, 0)
    c.acknowledge('s1', 0, wsA)
    c.acknowledge('s1', 0, wsB)
    c.offer('s1', { key: 'a-1', contentIndex: 0, type: 'thinking', from: 0, text: 'think' })
    c.offer('s1', coalescerTextDelta('a-1', 5, 'say'))
    await drainCoalescer()
    // 每连接只收到自己的帧，body 过滤仍按目标连接计算。
    expect(rec.broadcast).toEqual([])
    expect(rec.selective).toEqual([])
    expect(rec.targeted).toHaveLength(2)
    const forSubscriber = rec.targeted.find((t) => t.client === wsA)!.frame as { payload: { deltas?: unknown[]; progress?: unknown[] } }
    const forOther = rec.targeted.find((t) => t.client === wsB)!.frame as { payload: { deltas?: unknown[]; progress?: unknown[] } }
    expect(forSubscriber.payload.deltas).toHaveLength(2)
    expect(forOther.payload.deltas).toHaveLength(1)
    expect(forOther.payload.deltas?.[0]).toMatchObject({ type: 'text' })
    // 两侧都带进度 chip（思考块的 chars）
    expect(forSubscriber.payload.progress).toEqual([{ key: 'a-1', contentIndex: 0, bytes: 5, chars: 5 }])
    expect(forSubscriber.payload.deltas).toEqual([
      { key: 'a-1', contentIndex: 0, type: 'thinking', from: 0, text: 'think' },
      { key: 'a-1', contentIndex: 0, type: 'text', from: 5, text: 'say' },
    ])
    expect(forOther.payload.progress).toHaveLength(1)
  })

  it('不同 key 不共享 body 订阅', async () => {
    const wsA = { id: 'ws-a' }
    const subscribers = new Set<object>([wsA])
    const rec = { broadcast: [] as string[], selective: [] as unknown[], targeted: [] as ServerMessage[], observed: [] as string[] }
    const host = {
      broadcast: () => { rec.broadcast.push('single') },
      broadcastSelective: (_sid: string, pick: (client: object) => ServerMessage) => { rec.selective.push(pick(wsA)) },
      sendTo: (_sid: string, _client: object, frame: ServerMessage) => { rec.targeted.push(frame) },
      observe: () => {},
      subscribersOf: () => subscribers,
      seqOf: () => 0,
    }
    // 阈值关闭：本例验证 body 订阅按 key 隔离，不验证 progress 字数阈值延迟
    const c = new DeltaBatchCoalescer(host, 0)
    c.subscribeBody('s1', wsA, 'a-1', 0)
    c.registerSubscriber('s1', wsA, 0)
    c.acknowledge('s1', 0, wsA)
    c.offer('s1', { key: 'a-2', contentIndex: 0, type: 'thinking', from: 0, text: 't' })
    await drainCoalescer()
    expect(rec.targeted).toHaveLength(1)
    expect(rec.targeted[0]!.payload).not.toHaveProperty('deltas')
  })

  it('无 body subscription 时所有连接收到完整 thinking delta', async () => {
    const a = { id: 'a' }; const b = { id: 'b' }
    const targeted: Array<{ client: object; frame: ServerMessage }> = []
    const host = {
      broadcast: () => { throw new Error('per-client path must not broadcast') },
      sendTo: (_sid: string, client: object, frame: ServerMessage) => { targeted.push({ client, frame }) },
      broadcastSelective: () => { throw new Error('selective path not expected') },
      observe: () => {}, subscribersOf: () => [a, b], seqOf: () => 0,
    }
    // 阈值关闭：本例验证无订阅时全量 thinking delta 出站，不验证字数阈值延迟
    const c = new DeltaBatchCoalescer(host, 0)
    c.registerSubscriber('s1', a, 0)
    c.registerSubscriber('s1', b, 0)
    c.acknowledge('s1', 0, a)
    c.acknowledge('s1', 0, b)
    c.offer('s1', { key: 'a-1', contentIndex: 0, type: 'thinking', from: 0, text: 'think' })
    await drainCoalescer()
    for (const client of [a, b]) {
      const frames = targeted.filter((t) => t.client === client).map((t) => t.frame)
      expect(coalescerBatchDeltas(frames)).toEqual([{ key: 'a-1', contentIndex: 0, type: 'thinking', from: 0, text: 'think' }])
    }
  })

  it('无订阅时单 payload 快路（w09 TC-V1：一帧一次 stringify）', async () => {
    const { host, rec } = makeCoalescerHost()
    // 阈值关闭：本例验证 stringify 次数，不验证字数阈值延迟
    const c = new DeltaBatchCoalescer(host, 0)
    c.offer('s1', { key: 'a-1', contentIndex: 0, type: 'thinking', from: 0, text: 't' })
    await drainCoalescer()
    expect(rec.broadcast).toEqual(['message.delta_batch'])
    expect(rec.selective).toEqual([])
  })
})

describe('DeltaBatchCoalescer progress-only 字数阈值延迟（thinking-liveness）', () => {
  const think = (from: number, text: string, bytes?: number) => ({ key: 'a-1', contentIndex: 0, type: 'thinking' as const, from, text, ...(bytes !== undefined ? { bytes } : {}) })

  it('未达阈值不出站；跨拍累加到阈值出一帧，progress.chars / bytes 为块内累计值', async () => {
    const { host, rec } = makeCoalescerHost()
    const c = new DeltaBatchCoalescer(host, 32)
    c.offer('s1', think(0, '中文'))
    await drainCoalescer()
    expect(rec.broadcast).toEqual([])
    c.offer('s1', think(2, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaa')) // 累计 31 字
    await drainCoalescer()
    expect(rec.broadcast).toEqual([])
    c.offer('s1', think(31, 'bb')) // 累计 33 字 ≥ 32
    await drainCoalescer()
    expect(rec.broadcast).toEqual(['message.delta_batch'])
    const frame = batchPayload(rec.lastFrame)
    // bytes 回退口径 = 本批文本字节数（'中文' 6 + 29 + 2），三拍并成一批故等于块累计
    expect(frame.progress).toEqual([{ key: 'a-1', contentIndex: 0, chars: 33, bytes: 37 }])
    // 三条 delta 全在这一帧里（偏移锚连续）
    expect(frame.deltas).toHaveLength(3)
  })

  it('批内出现 text delta 立即出站（正文流式不能等）', async () => {
    const { host, rec } = makeCoalescerHost()
    const c = new DeltaBatchCoalescer(host, 32)
    c.offer('s1', think(0, 't'))
    c.offer('s1', coalescerTextDelta('a-1', 0, 'x'))
    await drainCoalescer()
    expect(rec.broadcast).toEqual(['message.delta_batch'])
  })

  it('有人订阅该块正文（用户在读）→ 不延迟，按拍出站', async () => {
    const wsA = { id: 'ws-a' }
    const { host, rec } = makeCoalescerHost()
    host.subscribersOf = () => [wsA]
    const c = new DeltaBatchCoalescer(host, 32)
    c.subscribeBody('s1', wsA, 'a-1', 0)
    c.registerSubscriber('s1', wsA, 0)
    c.acknowledge('s1', 0, wsA)
    c.offer('s1', think(0, 't'))
    await drainCoalescer()
    expect(rec.targeted).toHaveLength(1)
    expect(batchPayload(rec.targeted[0]!.frame).deltas).toHaveLength(1)
  })

  it('flushBefore 强刷不足阈值的 progress-only 批（非 delta 帧前顺序保证不变）', async () => {
    const { host, rec } = makeCoalescerHost()
    const c = new DeltaBatchCoalescer(host, 32)
    c.offer('s1', think(0, 'tt'))
    c.flushBefore('s1')
    expect(rec.broadcast).toEqual(['message.delta_batch'])
    await drainCoalescer()
    expect(rec.broadcast).toEqual(['message.delta_batch'])
  })

  it('阈值 0 = 每拍出站（旧行为）；dispose 丢弃延迟中的批', async () => {
    const off = makeCoalescerHost()
    new DeltaBatchCoalescer(off.host, 0).offer('s1', think(0, 't'))
    await drainCoalescer()
    expect(off.rec.broadcast).toEqual(['message.delta_batch'])
    const { host, rec } = makeCoalescerHost()
    const c = new DeltaBatchCoalescer(host, 32)
    c.offer('s1', think(0, 't'))
    c.dispose('s1')
    c.flushBefore('s1')
    await drainCoalescer()
    expect(rec.broadcast).toEqual([])
  })

  it('bytes 取自 PendingDelta.bytes（tracker 累计口径），缺省回退本批字节数', async () => {
    const withBytes = makeCoalescerHost()
    const c1 = new DeltaBatchCoalescer(withBytes.host, 0)
    c1.offer('s1', think(0, '中文', 6))
    c1.offer('s1', think(2, 'a', 7))
    await drainCoalescer()
    expect(batchPayload(withBytes.rec.lastFrame).progress).toEqual([{ key: 'a-1', contentIndex: 0, chars: 3, bytes: 7 }])
    const noBytes = makeCoalescerHost()
    const c2 = new DeltaBatchCoalescer(noBytes.host, 0)
    c2.offer('s1', think(0, '中文'))
    await drainCoalescer()
    expect(batchPayload(noBytes.rec.lastFrame).progress).toEqual([{ key: 'a-1', contentIndex: 0, chars: 2, bytes: 6 }])
  })

  it('默认阈值 10 字（与收端心跳衰减窗 HEARTBEAT_MS 同源约束）：9 字不出站，累计 10 字出站', async () => {
    const { host, rec } = makeCoalescerHost()
    const c = new DeltaBatchCoalescer(host)
    c.offer('s1', think(0, '123456789'))
    await drainCoalescer()
    expect(rec.broadcast).toEqual([])
    c.offer('s1', think(9, '0'))
    await drainCoalescer()
    expect(rec.broadcast).toEqual(['message.delta_batch'])
  })

  it('扣留放行保留块内累计 bytes（不落到本批字节回退，progress 不重复）', async () => {
    const { host, rec, primeLegacy } = makeConflationHost(1)
    const c = new DeltaBatchCoalescer(host, 0)
    primeLegacy(c)
    // 前文已有 6 字节时 tracker 给的累计 bytes = 8，而本拍文本 'ab' 只有 2 字节。
    c.offer('s1', think(2, 'ab', 8))
    await drainCoalescer()
    expect(rec.frames).toEqual([])
    c.acknowledge('s1', 1)
    expect(rec.frames).toHaveLength(1)
    expect(batchPayload(rec.frames[0]!).progress).toEqual([{ key: 'a-1', contentIndex: 0, chars: 4, bytes: 8 }])
  })
})

// ═══ [thinking-time-fix PF-card07-4] delta_batch 出站盖章（buildBatchFrame 单点）═══
//
// 合并帧不经 interpreter.send（拍尾 flush 后 host.broadcast / sendTo 直发），
// interpreter 的 stampOutboundTimestamp 够不到它——盖章唯一落点是 buildBatchFrame
// （协议契约 = protocol.ts 'message.delta_batch' 的 timestamp 注释：拍尾 flush 时刻，
// 词表帧族 TIMESTAMPED_FRAME_TYPES 同口径；消费方读同一值，不回退当前时刻）。
// 断言三条出站路径（legacy broadcast / per-client sendTo / ack 扣留放行）都带有限数
// timestamp 且值 = 出站拍尾时刻；摘掉盖章行即全红。

describe('DeltaBatchCoalescer 出站盖章（PF-card07-4）', () => {
  /** 记帧本体的宿主（不复用 makeConflationHost：其 primeLegacy 会预置 warmup 帧） */
  function frameCapturingHost(subscribers: object[] = []) {
    const frames: ServerMessage[] = []
    const host = {
      broadcast: (_sid: string, frame: ServerMessage) => { frames.push(frame) },
      sendTo: (_sid: string, _client: object, frame: ServerMessage) => { frames.push(frame) },
      broadcastSelective: (_sid: string, pick: (client: object) => ServerMessage) => { frames.push(pick(subscribers[0]!)) },
      observe: () => {},
      subscribersOf: () => subscribers,
      seqOf: () => 0,
    }
    return { host, frames }
  }

  const stampOf = (frame: ServerMessage): unknown => (frame.payload as { timestamp?: unknown }).timestamp

  function expectFiniteStamp(frame: ServerMessage): void {
    expect(typeof stampOf(frame)).toBe('number')
    expect(Number.isFinite(stampOf(frame))).toBe(true)
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('legacy broadcast：拍尾 flush 时刻盖章（非首条 delta 时刻）', async () => {
    const { host, frames } = frameCapturingHost()
    const c = new DeltaBatchCoalescer(host)
    vi.setSystemTime(1000)
    c.offer('s1', coalescerTextDelta('a-1', 0, 'x'))
    // 首条 delta 之后、拍尾 flush 之前推进时钟：盖章锚 flush 拍尾，不锚首条 delta
    vi.setSystemTime(1500)
    await drainCoalescer()
    expect(frames).toHaveLength(1)
    expect(frames[0]!.type).toBe('message.delta_batch')
    expectFiniteStamp(frames[0]!)
    expect(stampOf(frames[0]!)).toBe(1500)
  })

  it('per-client sendTo：定向帧同盖（frameFor 组帧路径）', async () => {
    const ws = { id: 'ws-stamp' }
    const { host, frames } = frameCapturingHost([ws])
    const c = new DeltaBatchCoalescer(host)
    c.registerSubscriber('s1', ws, 0)
    c.acknowledge('s1', 0, ws)
    vi.setSystemTime(2000)
    c.offer('s1', coalescerTextDelta('a-1', 0, 'y'))
    await drainCoalescer()
    expect(frames).toHaveLength(1)
    expect(frames[0]!.type).toBe('message.delta_batch')
    expectFiniteStamp(frames[0]!)
    expect(stampOf(frames[0]!)).toBe(2000)
  })

  it('ack 扣留批放行：放行出站同样盖章（releaseIfAcknowledged → 同一 buildBatchFrame）', async () => {
    const ws = { id: 'ws-held' }
    const { host, frames } = frameCapturingHost([ws])
    const c = new DeltaBatchCoalescer(host)
    // 从未实际 ack 的连接按引导位扣留：flush 不出站
    c.registerSubscriber('s1', ws, 0)
    c.offer('s1', coalescerTextDelta('a-1', 0, 'held'))
    await drainCoalescer()
    expect(frames).toHaveLength(0)
    // 首条 ack 到达即放行：放行帧在放行时刻盖章
    vi.setSystemTime(3000)
    c.acknowledge('s1', 0, ws)
    expect(frames).toHaveLength(1)
    expect(frames[0]!.type).toBe('message.delta_batch')
    expectFiniteStamp(frames[0]!)
    expect(stampOf(frames[0]!)).toBe(3000)
  })

  it('相邻两拍各自盖章：时间推进后下一拍不沿用上一拍值', async () => {
    const { host, frames } = frameCapturingHost()
    const c = new DeltaBatchCoalescer(host)
    vi.setSystemTime(1000)
    c.offer('s1', coalescerTextDelta('a-1', 0, 'p1'))
    await drainCoalescer()
    vi.setSystemTime(7000)
    c.offer('s1', coalescerTextDelta('a-1', 2, 'p2'))
    await drainCoalescer()
    expect(frames).toHaveLength(2)
    expect(stampOf(frames[0]!)).toBe(1000)
    expect(stampOf(frames[1]!)).toBe(7000)
  })
})

// ── [chat-log conflation-ack] ack 滞后合并（K1）────────────────────────────
//
// 判据 = ack 事实（`ackedWatermark < seqAt`），零定时器：合并的发起是「新批产生而消费方
// 未追平」，解除是「ack 到达」。用例里三次 offer 之间只 await 微任务排空（同拍合并的拍界），
// 不引入任何时钟等待。

/** 扣留用例的宿主：记帧本体（不止类型），恒有一个订阅者（无订阅者时无合并对象）。 */
function makeConflationHost(seq = 1) {
  const ws = { id: 'ws-conflation' }
  const rec = { frames: [] as ServerMessage[] }
  const host = {
    broadcast: (_sid: string, frame: ServerMessage) => { rec.frames.push(frame) },
    sendTo: (_sid: string, _client: object, frame: ServerMessage) => { rec.frames.push(frame) },
    broadcastSelective: (_sid: string, pick: (client: object) => ServerMessage) => { rec.frames.push(pick(ws)) },
    observe: () => {},
    subscribersOf: () => [ws],
    seqOf: () => seq,
  }
  const primeLegacy = (c: DeltaBatchCoalescer) => {
    c.acknowledge('s1', 0)
    c.offer('s1', coalescerTextDelta('warm', 0, 'warmup'))
    c.flush('s1')
    rec.frames.length = 0
  }
  return { host, rec, ws, primeLegacy }
}

/** 取出发过的 delta_batch 帧的 deltas 段（wire 形状）。 */
function coalescerBatchDeltas(frames: readonly ServerMessage[]): Array<{ key: string; contentIndex: number; type: string; from: number; text: string }> {
  const out: Array<{ key: string; contentIndex: number; type: string; from: number; text: string }> = []
  for (const frame of frames) {
    if (frame.type !== 'message.delta_batch') continue
    for (const d of (frame.payload as { deltas?: unknown[] }).deltas ?? []) {
      out.push(d as { key: string; contentIndex: number; type: string; from: number; text: string })
    }
  }
  return out
}

describe('C8 connection-scoped ack', () => {
  function harness(seq = 1) {
    const a = { id: 'a' }; const b = { id: 'b' }
    const subscribers = new Set<object>([a, b])
    const targeted: Array<{ client: object; frame: ServerMessage }> = []
    const broadcast: ServerMessage[] = []
    const host = {
      broadcast: (_sid: string, frame: ServerMessage) => { broadcast.push(frame) },
      sendTo: (_sid: string, client: object, frame: ServerMessage) => { targeted.push({ client, frame }) },
      broadcastSelective: () => { throw new Error('per-client path must not broadcast') },
      observe: () => {}, subscribersOf: () => subscribers, seqOf: () => seq,
    }
    const c = new DeltaBatchCoalescer(host)
    const forClient = (client: object) => targeted.filter((t) => t.client === client).map((t) => t.frame)
    return { a, b, subscribers, targeted, broadcast, host, c, forClient }
  }

  it('引导位：B 从未 ack 时扣留、首条 ack 到达即放行；A 的 ack 不改变 B 的交付', async () => {
    const h = harness()
    h.c.registerSubscriber('s1', h.a, 0)
    h.c.registerSubscriber('s1', h.b, 0)
    h.c.acknowledge('s1', 1, h.a)
    h.c.offer('s1', coalescerTextDelta('a-1', 0, 'A'))
    await drainCoalescer()
    expect(coalescerBatchDeltas(h.forClient(h.a)).map((d) => d.text)).toEqual(['A'])
    // B 从未实际 ack = 无证据表明它在跟（注册基线只记水位，不冒充 ack）→ 引导位扣留。
    expect(h.forClient(h.b)).toEqual([])
    h.c.acknowledge('s1', 1, h.a)
    expect(h.forClient(h.b)).toEqual([])
    // B 首条 ack 追平扣留起点（seqAt 1）→ 放行扣留批。
    h.c.acknowledge('s1', 1, h.b)
    expect(coalescerBatchDeltas(h.forClient(h.b)).map((d) => d.text)).toEqual(['A'])
    h.c.offer('s1', coalescerTextDelta('a-1', 1, 'B'))
    await drainCoalescer()
    expect(coalescerBatchDeltas(h.forClient(h.a)).map((d) => d.text)).toEqual(['A', 'B'])
    expect(coalescerBatchDeltas(h.forClient(h.b)).map((d) => d.text)).toEqual(['A', 'B'])
    expect(h.broadcast).toEqual([])
  })

  it('B 首次 ack 后只按自己的滞后水位扣留，并由自己的后续 ack 释放', async () => {
    const h = harness()
    h.c.registerSubscriber('s1', h.a, 0)
    h.c.registerSubscriber('s1', h.b, 0)
    // 先建立各自 ack 基线（B 停在 0）：warmup 实时出站，后续批才进入「B 滞后」判据。
    h.c.acknowledge('s1', 1, h.a)
    h.c.acknowledge('s1', 0, h.b)
    h.c.offer('s1', coalescerTextDelta('a-1', 0, 'warmup'))
    await drainCoalescer()
    h.targeted.length = 0
    h.c.offer('s1', coalescerTextDelta('a-1', 0, 'held-B'))
    await drainCoalescer()
    expect(coalescerBatchDeltas(h.forClient(h.a)).map((d) => d.text)).toEqual(['held-B'])
    expect(h.forClient(h.b)).toEqual([])
    h.c.acknowledge('s1', 1, h.a)
    expect(h.forClient(h.b)).toEqual([])
    h.c.acknowledge('s1', 1, h.b)
    expect(coalescerBatchDeltas(h.forClient(h.b)).map((d) => d.text)).toEqual(['held-B'])
  })

  it('B 退订只删除 B 的 held，A 后续无 held 且不滞后时立即收批', async () => {
    const h = harness()
    h.c.registerSubscriber('s1', h.a, 0)
    h.c.registerSubscriber('s1', h.b, 0)
    h.c.acknowledge('s1', 1, h.a)
    h.c.acknowledge('s1', 0, h.b)
    h.c.offer('s1', coalescerTextDelta('a-1', 0, 'warmup'))
    await drainCoalescer()
    h.targeted.length = 0
    h.c.offer('s1', coalescerTextDelta('a-1', 0, 'held-B'))
    await drainCoalescer()
    h.c.acknowledge('s1', 1, h.a)
    h.subscribers.delete(h.b)
    h.c.subscribersChanged('s1')
    expect(h.forClient(h.b)).toEqual([])
    h.c.offer('s1', coalescerTextDelta('a-1', 7, 'live-A'))
    await drainCoalescer()
    expect(coalescerBatchDeltas(h.forClient(h.a)).map((d) => d.text)).toEqual(['held-B', 'live-A'])
  })


  it('4096 条上限按连接计：B 的积压不得挤占 A 的实时出站', async () => {
    const h = harness()
    h.c.registerSubscriber('s1', h.a, 0)
    h.c.registerSubscriber('s1', h.b, 0)
    h.c.acknowledge('s1', 1, h.a)
    h.c.acknowledge('s1', 0, h.b)
    h.c.offer('s1', coalescerTextDelta('warm', 0, 'warmup'))
    await drainCoalescer()
    h.targeted.length = 0
    for (let i = 0; i < 4097; i += 1) h.c.offer('s1', coalescerTextDelta('b-1', i, 'x'))
    h.c.offer('s1', coalescerTextDelta('b-2', 0, 'newest'))
    await drainCoalescer()
    expect(coalescerBatchDeltas(h.forClient(h.a))).toHaveLength(4098)
    const stateOf = (client: object) => (h.c as unknown as {
      conflation: Map<string, Map<object, { held?: { entryCount: number } }>>
    }).conflation.get('s1')!.get(client)!
    expect(stateOf(h.a).held).toBeUndefined()
    expect(stateOf(h.b).held?.entryCount).toBe(1)
  })

  it('权威体只按对应连接的水位回收 held', async () => {
    const h = harness()
    h.c.registerSubscriber('s1', h.a, 0)
    h.c.registerSubscriber('s1', h.b, 0)
    h.c.acknowledge('s1', 0, h.a)
    h.c.acknowledge('s1', 0, h.b)
    h.c.offer('s1', coalescerTextDelta('warm', 0, 'warmup'))
    await drainCoalescer()
    h.targeted.length = 0
    h.c.offer('s1', coalescerTextDelta('a-1', 0, 'A'))
    h.c.offer('s1', coalescerTextDelta('b-1', 0, 'B'))
    await drainCoalescer()
    h.c.reclaimAuthoritative('s1', { type: 'message.block_end', seq: 1, payload: { sessionId: 's1', key: 'a-1', contentIndex: 0, type: 'text' } } as ServerMessage)
    h.c.acknowledge('s1', 1, h.a)
    expect(coalescerBatchDeltas(h.forClient(h.a))).toEqual([{ key: 'b-1', contentIndex: 0, type: 'text', from: 0, text: 'B' }])
    expect(h.forClient(h.b)).toEqual([])
    h.c.acknowledge('s1', 1, h.b)
    expect(coalescerBatchDeltas(h.forClient(h.b))).toEqual([{ key: 'b-1', contentIndex: 0, type: 'text', from: 0, text: 'B' }])
  })
})

describe('DeltaBatchCoalescer ack 滞后合并', () => {
  it('ack 滞后：同块 3 批合并为 1 帧，各条 from 保持、文本顺序拼接', async () => {
    const { host, rec, primeLegacy } = makeConflationHost(1)
    const c = new DeltaBatchCoalescer(host)
    primeLegacy(c)
    c.offer('s1', coalescerTextDelta('a-1', 0, 'he'))
    await drainCoalescer()
    c.offer('s1', coalescerTextDelta('a-1', 2, 'llo'))
    await drainCoalescer()
    c.offer('s1', coalescerTextDelta('a-1', 5, '!'))
    await drainCoalescer()
    // 消费方未回水位（ackedWatermark 0 < seqAt 1）→ 三批全部扣留，零出站
    expect(rec.frames).toEqual([])
    c.acknowledge('s1', 1)
    // 追平扣留起点 → 放行一帧；帧内三条 delta 逐条保留（合并粒度 = 帧，见 HeldBatch 注释）
    expect(rec.frames).toHaveLength(1)
    expect(rec.frames[0]!.type).toBe('message.delta_batch')
    expect(coalescerBatchDeltas(rec.frames)).toEqual([
      { key: 'a-1', contentIndex: 0, type: 'text', from: 0, text: 'he' },
      { key: 'a-1', contentIndex: 0, type: 'text', from: 2, text: 'llo' },
      { key: 'a-1', contentIndex: 0, type: 'text', from: 5, text: '!' },
    ])
    // 文本顺序拼接与逐批到达逐字相等（消费方按 block.len === from 门控落地）
    expect(coalescerBatchDeltas(rec.frames).map((d) => d.text).join('')).toBe('hello!')
  })

  it('ack 部分追平不放行：水位仍低于扣留起点时继续扣留', async () => {
    const { host, rec, primeLegacy } = makeConflationHost(5)
    const c = new DeltaBatchCoalescer(host)
    primeLegacy(c)
    c.offer('s1', coalescerTextDelta('a-1', 0, 'x'))
    await drainCoalescer()
    c.acknowledge('s1', 4)
    expect(rec.frames).toEqual([])
    c.acknowledge('s1', 5)
    expect(coalescerBatchDeltas(rec.frames)).toEqual([{ key: 'a-1', contentIndex: 0, type: 'text', from: 0, text: 'x' }])
  })

  it('ack 及时：每批追平后逐批发送，不合块', async () => {
    const { host, rec } = makeConflationHost(1)
    const c = new DeltaBatchCoalescer(host)
    c.offer('s1', coalescerTextDelta('a-1', 0, 'he'))
    c.acknowledge('s1', 1)
    await drainCoalescer()
    c.offer('s1', coalescerTextDelta('a-1', 2, 'llo'))
    c.acknowledge('s1', 1)
    await drainCoalescer()
    expect(rec.frames).toHaveLength(2)
    expect(coalescerBatchDeltas(rec.frames)).toEqual([
      { key: 'a-1', contentIndex: 0, type: 'text', from: 0, text: 'he' },
      { key: 'a-1', contentIndex: 0, type: 'text', from: 2, text: 'llo' },
    ])
  })

  it('水位未变（纯文本流式期）不扣留：seqAt ≤ ackedWatermark 即逐批发送', async () => {
    const { host, rec } = makeConflationHost(1)
    const c = new DeltaBatchCoalescer(host)
    c.acknowledge('s1', 1)
    c.offer('s1', coalescerTextDelta('a-1', 0, 'a'))
    await drainCoalescer()
    c.offer('s1', coalescerTextDelta('a-1', 1, 'b'))
    await drainCoalescer()
    expect(rec.frames).toHaveLength(2)
  })

  it('扣留期间记录帧即时出站：合并不延迟记录，放行后 delta 批紧随其后', async () => {
    const { host, rec, primeLegacy } = makeConflationHost(1)
    const c = new DeltaBatchCoalescer(host)
    primeLegacy(c)
    c.offer('s1', coalescerTextDelta('a-1', 0, 'he'))
    await drainCoalescer()
    expect(rec.frames).toEqual([])
    // 记录帧（block_end）在扣留期间照常出站——不参与合并、不被延迟
    host.broadcast('s1', { type: 'message.block_end', payload: { sessionId: 's1' } } as ServerMessage)
    expect(rec.frames.map((f) => f.type)).toEqual(['message.block_end'])
    // ack 到达后放行：迟到的 delta 批由消费方块闭合门丢弃（不丢字、不重复）
    c.acknowledge('s1', 1)
    expect(rec.frames.map((f) => f.type)).toEqual(['message.block_end', 'message.delta_batch'])
    expect(coalescerBatchDeltas(rec.frames)).toEqual([{ key: 'a-1', contentIndex: 0, type: 'text', from: 0, text: 'he' }])
  })

  it('已 ack 过且上一条批已 ack → 逐批发送（健康消费方不被回路延迟误判）', async () => {
    // P1 真机形态：消费方已回报到 seq 8，随后 message_start 占 seq 9、整回合 delta 同拍倾泻。
    // 若判据看「当前批 seqAt > acked」，健康消费方也会因 ack 回路未到被逐拍扣留、整回合合成
    // 一两条（P1 实测 refAssignmentsPer100Deltas 1.4 → 50）。精确判据看「上一条批是否已 ack」。
    let seq = 8
    const ws = { id: 'ws-conflation' }
    const rec = { frames: [] as ServerMessage[] }
    const host = {
      broadcast: (_sid: string, frame: ServerMessage) => { rec.frames.push(frame) },
      sendTo: (_sid: string, _client: object, frame: ServerMessage) => { rec.frames.push(frame) },
      broadcastSelective: () => { throw new Error('selective path not expected') },
      observe: () => {},
      subscribersOf: () => [ws],
      seqOf: () => seq,
    }
    const c = new DeltaBatchCoalescer(host)
    c.acknowledge('s1', 8) // 订阅收敛点的基线回报
    seq = 9
    c.offer('s1', coalescerTextDelta('a-1', 0, 'think'))
    await drainCoalescer()
    expect(rec.frames).toHaveLength(1) // 上一条批不存在 → 不扣留
    seq = 10 // 期间发布了 block_end 记录（seq 10），消费方还没轮到回报它
    c.offer('s1', coalescerTextDelta('a-1', 0, 'say'))
    await drainCoalescer()
    expect(rec.frames).toHaveLength(1) // 上一条批（seq 9）已被 ack(8)? 否——9 > 8 → 扣留
    c.acknowledge('s1', 9)
    expect(rec.frames).toHaveLength(1) // 水位 9 < 扣留起点 10 → 继续扣留
    c.acknowledge('s1', 10)
    expect(rec.frames).toHaveLength(2) // 追平 → 放行一条
    expect(coalescerBatchDeltas(rec.frames)).toEqual([
      { key: 'a-1', contentIndex: 0, type: 'text', from: 0, text: 'think' },
      { key: 'a-1', contentIndex: 0, type: 'text', from: 0, text: 'say' },
    ])
  })

  it('同块多条被扣留后放行成一帧（≥2 条未发即合并；条目逐条保留）', async () => {
    const { host, rec, primeLegacy } = makeConflationHost(1)
    const c = new DeltaBatchCoalescer(host)
    primeLegacy(c)
    // legacy 已回报水位 0，上一条批 seq 1 未追平 → 后续批扣留。
    c.offer('s1', coalescerTextDelta('a-1', 0, 'he'))
    await drainCoalescer()
    c.offer('s1', coalescerTextDelta('a-1', 2, 'llo'))
    await drainCoalescer()
    c.offer('s1', coalescerTextDelta('a-1', 5, '!'))
    await drainCoalescer()
    expect(rec.frames).toEqual([])
    c.acknowledge('s1', 1)
    expect(rec.frames).toHaveLength(1)
    expect(coalescerBatchDeltas(rec.frames).map((d) => d.text).join('')).toBe('hello!')
  })


  it('dispose 丢弃扣留批（session 清场）', async () => {
    const { host, rec, primeLegacy } = makeConflationHost(1)
    const c = new DeltaBatchCoalescer(host)
    primeLegacy(c)
    c.offer('s1', coalescerTextDelta('a-1', 0, 'x'))
    await drainCoalescer()
    c.dispose('s1')
    c.acknowledge('s1', 1)
    expect(rec.frames).toEqual([])
  })

  it('多块扣留放行成一帧：各块一条 concat delta', async () => {
    const { host, rec, ws, primeLegacy } = makeConflationHost(1)
    const c = new DeltaBatchCoalescer(host)
    primeLegacy(c)
    c.subscribeBody('s1', ws, 'a-1', 0)
    c.offer('s1', { key: 'a-1', contentIndex: 0, type: 'thinking', from: 0, text: 'th1' })
    c.offer('s1', coalescerTextDelta('a-1', 0, 'tx1'))
    await drainCoalescer()
    c.offer('s1', { key: 'a-1', contentIndex: 0, type: 'thinking', from: 3, text: 'th2' })
    c.offer('s1', coalescerTextDelta('a-1', 3, 'tx2'))
    await drainCoalescer()
    c.acknowledge('s1', 1)
    expect(rec.frames).toHaveLength(1)
    expect(coalescerBatchDeltas(rec.frames)).toEqual([
      { key: 'a-1', contentIndex: 0, type: 'thinking', from: 0, text: 'th1' },
      { key: 'a-1', contentIndex: 0, type: 'thinking', from: 3, text: 'th2' },
      { key: 'a-1', contentIndex: 0, type: 'text', from: 0, text: 'tx1' },
      { key: 'a-1', contentIndex: 0, type: 'text', from: 3, text: 'tx2' },
    ])
  })
})

// ── 以下用例自独立测试文件并簇（test-growth files 棘轮；断言内容原样保留，仅包一层 describe 隔离顶层 hooks）──
describe('bus-observe 观测（原独立文件并簇）', () => {
/** deliver-dropped 观测行提取（meta 形态见 bus-observe.ts）。 */
function deliverDrops(): Array<Record<string, unknown>> {
  return loggerInfo.mock.calls
    .filter(([message]) => message === '[bus-observe] deliver-dropped')
    .map(([, meta]) => meta as Record<string, unknown>)
}

/** 全部 bus-observe 观测行（message 前缀匹配）。 */
function observeEvents(): Array<[string, Record<string, unknown> | undefined]> {
  return loggerInfo.mock.calls.filter(([message]) => String(message).startsWith('[bus-observe]')) as Array<[string, Record<string, unknown> | undefined]>
}

function mockClient(readyState = 1): BusClient & { sent: string[] } {
  const sent: string[] = []
  return { readyState, send: (data: string) => { sent.push(data) }, sent }
}

function stateMessage(type: string, payload: Record<string, unknown> = {}): ServerMessage {
  return { type, payload: { sessionId: 's1', ...payload } } as ServerMessage
}

beforeEach(() => {
  vi.clearAllMocks()
  _resetBusObserveStateForTest()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('投递失败观测（deliver-dropped）', () => {
  it('派生视图族无订阅者投递逐条：planState 零订阅者发布 → 观测行带域键/原因/耗时', () => {
    const bus = new MessageBus()
    const started = Date.now()
    bus.publish('s1', stateMessage('session.planState', { planState: { isActive: false } }))

    const drops = deliverDrops()
    expect(drops).toHaveLength(1)
    expect(drops[0]).toMatchObject({ sessionId: 's1', type: 'session.planState', reason: 'no-subscriber', subscribers: 0 })
    const elapsed = drops[0]!.elapsedMs as number
    expect(elapsed).toBeGreaterThanOrEqual(0)
    expect(Date.now() - started).toBeGreaterThanOrEqual(elapsed) // 耗时字段与真实时钟同源
  })

  it('派生视图族「订了但不在线」形态：readyState!==1 → reason=undelivered', () => {
    const bus = new MessageBus()
    bus.subscribe('s1', mockClient(3)) // CLOSED
    bus.publish('s1', stateMessage('session.subagents', { subagents: [] }))

    expect(deliverDrops()).toHaveLength(1)
    expect(deliverDrops()[0]).toMatchObject({ type: 'session.subagents', reason: 'undelivered', subscribers: 1 })
  })

  it('非派生视图族 state 帧无订阅者投递限频：窗口内第二条不落日志；窗口翻落后聚合行带 suppressed 计数', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-26T00:00:00Z'))
    const bus = new MessageBus()
    // occupancy（非派生视图族 state）：窗口内首条落 + 第二条抑制
    bus.publish('s1', stateMessage('session.occupancy'))
    vi.setSystemTime(new Date('2026-09-26T00:00:10Z'))
    bus.publish('s1', stateMessage('session.occupancy'))
    let drops = deliverDrops().filter((d) => d.type === 'session.occupancy')
    expect(drops).toHaveLength(1)

    // 窗口翻落（>60s）后再次无订阅者投递：新窗口首条落，携带上一窗口抑制计数
    vi.setSystemTime(new Date('2026-09-26T00:01:30Z'))
    bus.publish('s1', stateMessage('session.occupancy'))
    drops = deliverDrops().filter((d) => d.type === 'session.occupancy')
    expect(drops).toHaveLength(2)
    expect(drops[1]).toMatchObject({ type: 'session.occupancy', suppressedInLastWindow: 1 })
  })

  it('stream / transient 无订阅者投递不观测（ring 回放补上 / 设计内可丢）', () => {
    const bus = new MessageBus()
    bus.publish('s1', stateMessage('message.message_start')) // stream（fallback 类）
    bus.publish('s1', stateMessage('message.text_delta')) // transient
    bus.publish('s1', stateMessage('terminal.data')) // transient（表内登记）
    expect(deliverDrops()).toHaveLength(0)
  })

  it('正常路径零日志：live 订阅者送达成功不产生任何 bus-observe 事件', async () => {
    const bus = new MessageBus()
    const ws = mockClient()
    bus.subscribe('s1', ws)
    bus.publish('s1', stateMessage('session.planState', { planState: { isActive: false } }))
    bus.publish('s1', stateMessage('session.occupancy'))
    bus.publish('s1', stateMessage('message.text_delta', { delta: 'tok' }))
    // [chat-log conflation-ack] 消费方先回水位（未追平记录位置时段会被扣留合并）
    bus.acknowledge('s1', 2)

    // [chat-log perf-batch] delta 类 transient 走同拍合并：冲刷在微任务 checkpoint，
    // 同步断言只看到两条 state 帧；排空后批帧到场（仍是 3 帧、零观测事件）。
    expect(ws.sent).toHaveLength(2)
    await Promise.resolve()
    expect(ws.sent).toHaveLength(3)
    expect(JSON.parse(ws.sent[2]!).type).toBe('message.delta_batch')
    expect(deliverDrops()).toHaveLength(0)
    // 只有 subscribe 一条生命周期事件，无投递失败事件
    expect(observeEvents().map(([m]) => m)).toEqual(['[bus-observe] subscribe'])
    expect(loggerWarn).not.toHaveBeenCalled()
  })
})

describe('订阅生命周期观测', () => {
  it('subscribe 观测携带 stateSnapshot 键集（6c3 排障第一问：快照里有没有 plan 帧）', () => {
    const bus = new MessageBus()
    bus.publish('s1', stateMessage('session.planState', { planState: { isActive: true } })) // 无订阅者发布建快照
    loggerInfo.mockClear()
    bus.subscribe('s1', mockClient())

    const events = observeEvents()
    expect(events).toHaveLength(1)
    const [, meta] = events[0]!
    expect(meta).toMatchObject({ sessionId: 's1', ringSize: 0, lastSeq: 1, subscribers: 1 })
    expect(meta!.stateKeys).toEqual(['plan'])
  })

  it('unsubscribe 真实移除落事件；幂等重入不落', () => {
    const bus = new MessageBus()
    const ws = mockClient()
    bus.subscribe('s1', ws)
    loggerInfo.mockClear()

    bus.unsubscribe('s1', ws)
    expect(observeEvents().map(([m]) => m)).toEqual(['[bus-observe] unsubscribe'])
    expect(observeEvents()[0]![1]).toMatchObject({ sessionId: 's1', subscribersLeft: 0 })

    loggerInfo.mockClear()
    bus.unsubscribe('s1', ws) // ES2 幂等 no-op
    bus.unsubscribe('s-unknown', ws)
    expect(observeEvents()).toHaveLength(0)
  })

  it('unsubscribeAll / clearSession 落事件；clearSession 清限频窗口', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-26T00:00:00Z'))
    const bus = new MessageBus()
    const ws = mockClient()
    bus.subscribe('s1', ws)
    bus.publish('s1', stateMessage('session.occupancy')) // 建限频键（无订阅者首条）
    loggerInfo.mockClear()

    bus.unsubscribeAll(ws)
    const names = observeEvents().map(([m]) => m)
    expect(names).toContain('[bus-observe] unsubscribe-all')
    expect(observeEvents().find(([m]) => m === '[bus-observe] unsubscribe-all')![1]).toMatchObject({ sessionCount: 1, sessionIds: ['s1'] })

    bus.clearSession('s1')
    expect(observeEvents().map(([m]) => m)).toContain('[bus-observe] clear-session')

    // 限频窗口已清：窗口中段再次无订阅者投递 occupancy 视为新窗口首条（无 suppressed 字段）
    vi.setSystemTime(new Date('2026-09-26T00:00:30Z'))
    bus.publish('s1', stateMessage('session.occupancy'))
    const drops = deliverDrops()
    expect(drops).toHaveLength(1)
    expect(drops[0]).not.toHaveProperty('suppressedInLastWindow')
  })
})
})
