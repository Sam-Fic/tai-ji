// use-chat-light-subscription.test.ts —— E7 轻量订阅补完（0 消息空分区根因修复）行为锁定。
//
// 真机证据（T8）：session.create 的会话进侧栏后 light 订阅
// （ensureStreamSubscription(sid, ..., { includeSnapshot: false })），pi spawn 的 entry 帧
// 即写入 0 消息空分区（冷启 20 会话 partitionCount=22，验收期望 ≤1）。根因：events handler
// 对 message.* 无条件 applyRecord，未按订阅档位分流。
//
// 本文件锁定四条行为：
//   1. light 档位 message.* 内容帧不入 store（分区不创建、store 水位不推进）——含 RPC
//      在途窗口（意图条目档位闭合时序竞态）；
//   2. session.* 状态帧 light 照常（occupancy 可见——light 订阅的存在目的）；
//   3. light→full 升级：完整请求放行真实 RPC，session.snapshot 回放落分区，升级后帧照常；
//   4. full 档位（缺省请求）行为不变（基线回归保护）。
//
// 纯 mock 逻辑测试：fake 事件 handler（streamSubscribe spy 捕获直调）+ fake transport RPC，
// 零真实进程 / IO / 等待。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { effectScope } from 'vue'
import { createChatStore, type ChatStoreInstance } from '../store'
import type { Message, ServerMessage, ServerMessageUnion } from '@taiji/shared'
import { ensureStreamSubscription, resetChatModuleStateForTest, type EnsureStreamSubDeps } from '../useChat'
import { setSubscriptionPorts, resetSubscriptionStates, getSubscriptionState } from '../../../coordination/subscription-state'
import { createSessionLiveState } from '@taiji/core/domain/session'

type FrameHandler = (msg: ServerMessageUnion) => void
type SessionStoreLike = Parameters<typeof ensureStreamSubscription>[2]

/** 测试夹具形状（oe-assert：type 别名，单实现不立 interface）。 */
type Fixture = {
  chat: ChatStoreInstance
  /** 直调 events handler（streamSubscribe 捕获的订阅回调）模拟帧到达 */
  dispatch: (sid: string, msg: ServerMessageUnion) => void
  /** subscribe RPC spy */
  subscribeRpc: ReturnType<typeof vi.fn>
  /** 预置 subscribe RPC 的逐次 reply */
  setReplies: (replies: Array<Record<string, unknown>>) => void
  ensure: (sid: string, opts?: { includeSnapshot?: boolean }) => void
  dispose: () => void
}

function message(id: string, ordinal: number, overrides: Partial<Message> = {}): Message {
  // ordinal 必带：pathVersion 在场的 filelog 快照替换按 Message.ordinal 落持久层（缺 ordinal
  // 的消息被 reportSnapshotInconsistency 跳过——对齐真实 session.history reply 的形状）。
  return { id, role: 'assistant', content: `body-${id}`, status: 'complete', timestamp: 1, ordinal, ...overrides }
}

function makeFixture(): Fixture {
  const scope = effectScope(true)
  const chat = scope.run(() => createChatStore())!
  const handlers = new Map<string, FrameHandler>()
  const replies: Array<Record<string, unknown>> = []
  const subscribeRpc = vi.fn((_sid: string, _fromSeq?: number, _reason?: string, _opts?: unknown) => {
    const reply = replies.shift() ?? { snapshot: [], stateSnapshot: [], lastSeq: 0 }
    return Promise.resolve(reply)
  })
  setSubscriptionPorts({
    subscribe: subscribeRpc as unknown as Parameters<typeof setSubscriptionPorts>[0]['subscribe'],
    // 订阅回放通道转发到 events handler：对齐生产装配语义（replay dispatcher = routeInbound
    // 共享路由核心的 session 通道分发，session.snapshot 豁免帧最终落在本 handler 消费）。
    replay: (sid: string, msg: ServerMessage) => handlers.get(sid)?.(msg as ServerMessageUnion),
  })
  const deps: EnsureStreamSubDeps = {
    chatApi: {
      streamSubscribe: (sid: string, handler: FrameHandler) => {
        handlers.set(sid, handler)
        return () => handlers.delete(sid)
      },
      getHistory: vi.fn().mockResolvedValue({ messages: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 }),
    },
    liveState: createSessionLiveState(),
    toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn() },
    t: (k: string) => k,
  }
  const sessionStore: SessionStoreLike = { applySnapshot: vi.fn(), revive: vi.fn() }
  return {
    chat,
    dispatch: (sid, msg) => handlers.get(sid)?.(msg),
    subscribeRpc,
    setReplies: (list) => replies.push(...list),
    ensure: (sid, opts) => ensureStreamSubscription(sid, chat, sessionStore, deps, opts),
    dispose: () => scope.stop(),
  }
}

/** 等 fire-and-forget subscribeSession 收敛：await 全部已发起 RPC 的 promise + 排空微任务
 *  （settle 即 subscribeSession 同步续体——写订阅档位——已在微任务队列跑完；不依赖 timer）。 */
const flushSubscribes = async (subscribeRpc: ReturnType<typeof vi.fn>): Promise<void> => {
  for (const r of subscribeRpc.mock.results) {
    await Promise.race([r.value, Promise.resolve()])
  }
  await Promise.resolve()
  await Promise.resolve()
}

describe('E7 轻量订阅补完：light 档位 message.* 帧不入 chat store', () => {
  let f: Fixture

  beforeEach(() => {
    resetChatModuleStateForTest()
    resetSubscriptionStates()
    f = makeFixture()
  })

  afterEach(() => {
    f.dispose()
  })

  it('light 订阅 RPC 在途窗口：message_start/delta/complete 到达分区不创建（意图条目档位闭合时序）', () => {
    // ensureStreamSubscription 同步注册 handler，此刻 subscribe RPC 在途、reply 未 commit。
    // 意图条目已在 factory 同步段携带 snapshotMode:'light'（createInflightDedup.run 同步执行
    // fn 至首个 await），首帧即可正确分流——修复前该窗口缺省 ≡ full，首帧漏写分区。
    f.ensure('s-light', { includeSnapshot: false })
    expect(f.subscribeRpc).toHaveBeenCalledTimes(1)
    expect(f.subscribeRpc.mock.calls[0]).toEqual(['s-light', undefined, undefined, { includeSnapshot: false }])
    expect(getSubscriptionState('s-light')?.snapshotMode).toBe('light')

    f.dispatch('s-light', { type: 'message.message_start', payload: { sessionId: 's-light', messageId: 'm1' } } as unknown as ServerMessageUnion)
    f.dispatch('s-light', { type: 'message.delta', payload: { sessionId: 's-light', messageId: 'm1', delta: 'hello' } } as unknown as ServerMessageUnion)
    f.dispatch('s-light', { type: 'message.complete', payload: { sessionId: 's-light', messageId: 'm1' } } as unknown as ServerMessageUnion)

    expect(f.chat.getMessages('s-light')).toHaveLength(0)
    expect(f.chat.messages.value.has('s-light')).toBe(false)
  })

  it('light 订阅已 commit：entry 确认帧（message_end+ordinal / entry_appended）分区不创建、store 水位不推进', async () => {
    f.ensure('s-light', { includeSnapshot: false })
    await flushSubscribes(f.subscribeRpc)
    expect(getSubscriptionState('s-light')?.subscribed).toBe(true)

    f.dispatch('s-light', {
      type: 'message.message_end',
      payload: { sessionId: 's-light', ordinal: 1, entry: { type: 'message', id: 'e1', role: 'assistant', content: [], timestamp: 1 } },
    } as unknown as ServerMessageUnion)
    f.dispatch('s-light', {
      type: 'message.entry_appended',
      payload: { sessionId: 's-light', ordinal: 2, entry: { type: 'message', id: 'e2', role: 'user', content: [], timestamp: 2 } },
    } as unknown as ServerMessageUnion)

    expect(f.chat.getMessages('s-light')).toHaveLength(0)
    expect(f.chat.messages.value.has('s-light')).toBe(false)
    // store 水位不推进 → 升级判定 fromOrdinal undefined（走全量快照路径的前提）
    expect(f.chat.getFileLogWatermark('s-light')).toBeUndefined()
  })

  it('session.* 状态帧 light 照常处理：occupancy 写入派生视图（侧栏状态可见性），且不产生消息分区', async () => {
    f.ensure('s-light', { includeSnapshot: false })
    await flushSubscribes(f.subscribeRpc)

    f.dispatch('s-light', {
      type: 'session.occupancy',
      payload: { sessionId: 's-light', turn: 'generating', compacting: false, bash: false },
    } as ServerMessageUnion)

    expect(f.chat.sessionPhase('s-light').turn).toBe('generating')
    expect(f.chat.messages.value.has('s-light')).toBe(false)
  })

  it('light→full 升级：完整请求放行真实 RPC，session.snapshot 回放落分区，升级后内容帧照常写入', async () => {
    // 1) light 订阅 + 内容帧丢弃（分区不存在）
    f.ensure('s-light', { includeSnapshot: false })
    f.dispatch('s-light', { type: 'message.message_start', payload: { sessionId: 's-light', messageId: 'm1' } } as ServerMessageUnion)
    expect(f.chat.messages.value.has('s-light')).toBe(false)

    // 2) 预置升级 reply（全量快照：pathVersion + messages 段，filelog full reply 契约形态）
    f.setReplies([
      {
        snapshot: [],
        stateSnapshot: [],
        lastSeq: 10,
        gap: false,
        pathVersion: { instance: 'i1', n: 1 },
        watermark: 2,
        truncated: false,
        loadedTurns: 1,
        totalTurnsEstimate: 1,
        leafEntryId: 'e2',
        messages: [message('e1', 0), message('e2', 1, { role: 'user' })],
        inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
        pending: [],
        notices: [],
        fileChanges: [],
      },
    ])

    // 3) 完整请求（打开会话路径：缺省 opts）→ E7 升级分支放行真实 RPC
    f.ensure('s-light')
    await flushSubscribes(f.subscribeRpc)
    expect(f.subscribeRpc).toHaveBeenCalledTimes(2)
    // 升级请求不带 opts（全量订阅，请求体与既有完整订阅字节一致）
    expect(f.subscribeRpc.mock.calls[1]).toEqual(['s-light', undefined, undefined])

    // 4) 快照经 replay 的 session.snapshot 豁免帧（bypassesSeqGate，不被 light 期间推进的
    //    lastSeenSeq 拦截）整体替换落分区；档位切 full（字段删除 = 缺省 full）
    expect(getSubscriptionState('s-light')?.snapshotMode).toBeUndefined()
    const msgs = f.chat.getMessages('s-light')
    expect(msgs).toHaveLength(2)
    expect(msgs.map((m) => m.id)).toEqual(['e1', 'e2'])

    // 5) 升级后 live 内容帧照常写入（full 行为恢复：message_start 置位回合在飞）
    f.dispatch('s-light', { type: 'message.message_start', payload: { sessionId: 's-light', messageId: 'm2' } } as ServerMessageUnion)
    expect(f.chat.isGenerating('s-light')).toBe(true)
  })

  it('full 档位（缺省请求）行为不变：请求体不带 opts，message_start 照常置位 isGenerating', async () => {
    f.ensure('s-full')
    await flushSubscribes(f.subscribeRpc)
    expect(f.subscribeRpc.mock.calls[0]).toEqual(['s-full', undefined, undefined])
    expect(getSubscriptionState('s-full')?.snapshotMode).toBeUndefined()

    f.dispatch('s-full', { type: 'message.message_start', payload: { sessionId: 's-full', messageId: 'm1' } } as ServerMessageUnion)
    expect(f.chat.isGenerating('s-full')).toBe(true)
  })
})
