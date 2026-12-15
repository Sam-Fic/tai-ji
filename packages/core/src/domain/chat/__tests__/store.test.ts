/**
 * createChatStore factory 行为单测（core chat/domain store，P3 w4 迁移锁定）。
 *
 * 测试 factory 产物不经 pinia defineStore 的纯行为（在 effectScope 内直接调 createChatStore），
 * 锁定 chat 域 store 层核心迁移范围：
 * - messages 分区（hydrate 检查 / setMessages 覆盖 / appendUser）
 * - isGenerating 派生（streamingSessionIds scan + applyMessageEvent 端到端）
 * - finalizeSession reason→终态映射（normal/error + toolCall 级联）
 * - disposeSession 清理全部 per-session ref
 * - pendingSend 生命周期（add/clear + isActive 派生）
 * - LRU（touchLru + evictIfNeeded 阈值驱逐 + evictVirtualKey）
 *
 * 运行：cd packages/core && npx vitest run src/domain/chat/__tests__/store.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { effectScope, effect } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { createChatStore } from '../store'
import type { ChatStoreInstance } from '../store'
import { textToSegments } from '@taiji/shared'
import type { Message, Segment, ServerMessage, ServerMessageUnion } from '@taiji/shared'
import { ensureStreamSubscription, resetChatModuleStateForTest, type EnsureStreamSubDeps } from '../useChat'
import { setSubscriptionPorts, resetSubscriptionStates, getSubscriptionState } from '../../../coordination/subscription-state'
import { createSessionLiveState } from '@taiji/core/domain/session'
import { replayEntries } from '../apply-entry'
import { provideDevMode, __resetDevModeForTesting } from '../../../platform/dev-mode'
import { resetNaturalTurnEndSeenForTest } from '../effects/registry'
import { msg } from './helpers/fixtures'

/** 构造独立 store 实例（effectScope 包裹 onScopeDispose 注册 + 测试隔离）。返回 store + dispose。 */
function makeStore(): { store: ChatStoreInstance; dispose: () => void } {
  const scope = effectScope(true)
  const store = scope.run(() => createChatStore())!
  return { store, dispose: () => scope.stop() }
}

/** 文件序号分配器（每测试重置；持久层消息必须带 ordinal，filelog 快照按它折叠） */
let ordinalSeq = 0

/** 测试共用的路径版本（filelog 快照基线；合并语义按同 instance 同 n 判「同路径」） */
const PV = { instance: 'test', n: 0 }

/** 构造 complete user 消息（content: string）；ordinal 自动分配 */
function userMsg(id: string, content: string = 'hi'): Message {
  return { id, role: 'user', content, status: 'complete', timestamp: 1, ordinal: ordinalSeq++ }
}

/** 构造 streaming assistant 消息（可选 toolCalls / bashExecution overrides） */
function streamingAssistant(id: string, overrides: Partial<Message> = {}): Message {
  return { id, role: 'assistant', content: '', status: 'streaming', timestamp: 1, ...overrides }
}

/** 构造 complete assistant 消息（基线 / 分区共用形态）；ordinal 自动分配 */
function completeAssistant(id: string, content = '回复'): Message {
  return { id, role: 'assistant', content, status: 'complete', timestamp: 1, ordinal: ordinalSeq++ }
}

/** 构造指定 ordinal 的 user 消息（窗口合并语义测试用：显式控制文件序） */
function userMsgAt(id: string, ordinal: number, content: string = 'hi'): Message {
  return { id, role: 'user', content, status: 'complete', timestamp: 1, ordinal }
}

/** 构造指定 ordinal 的 complete assistant 消息（窗口合并语义测试用） */
function completeAssistantAt(id: string, ordinal: number, content = '回复'): Message {
  return { id, role: 'assistant', content, status: 'complete', timestamp: 1, ordinal }
}

/** 构造指定 ordinal 的基线 user 消息（窗口合并语义测试用） */
function baselineUserAt(entryId: string, ordinal: number, content = 'hi'): Message {
  return { id: entryId, piEntryId: entryId, role: 'user', content, status: 'complete', timestamp: 1, ordinal }
}

/**
 * [steer-bubble u3/D3] 构造基线（文件重放 / getHistory 快照）user 消息：
 * 携带真实 pi entry id（piEntryId + entry 派生 id，uuidv7 空间）。
 */
function baselineUser(entryId: string, content = 'hi'): Message {
  return { id: entryId, piEntryId: entryId, role: 'user', content, status: 'complete', timestamp: 1, ordinal: ordinalSeq++ }
}


describe('createChatStore factory', () => {
  let sut: { store: ChatStoreInstance; dispose: () => void }

  beforeEach(() => {
    vi.useFakeTimers()
    setActivePinia(createPinia())
    ordinalSeq = 0
    sut = makeStore()
  })
  afterEach(() => {
    sut.dispose()
    vi.useRealTimers()
  })

  describe('messages 分区（hydrate / setMessages / appendUser）', () => {
    it('hydrate 注入历史 + isHydrated=true', () => {
      const sid = 's1'
      sut.store.hydrate(sid, [userMsg('m1')], undefined, { pathVersion: PV, watermark: 1_000_000 })
      expect(sut.store.isHydrated(sid)).toBe(true)
      expect(sut.store.getMessages(sid)).toHaveLength(1)
    })

    it('hydrate 幂等检查（重复调用不二次注入）', () => {
      const sid = 's1'
      const history = [userMsgAt('m1', 3)]
      sut.store.hydrate(sid, history, undefined, { pathVersion: PV, watermark: 1_000_000 })
      sut.store.hydrate(sid, history, undefined, { pathVersion: PV, watermark: 1_000_000 })
      expect(sut.store.getMessages(sid)).toHaveLength(1)
    })

    it('setMessages 覆盖（不受 hydrated 检查，subagent 虚拟 session 用）', () => {
      const sid = 's1'
      sut.store.setMessages(sid, [userMsg('m1', 'a')])
      sut.store.setMessages(sid, [userMsg('m2', 'b')])
      const msgs = sut.store.getMessages(sid)
      expect(msgs).toHaveLength(1)
      expect(msgs[0].id).toBe('m2')
    })

    describe('reconcileHistory（后台 session 切入 reconcile，2026-08-22）', () => {
      it('未 hydrate → 等价 hydrate（快照整体替换 + isHydrated 标记）', () => {
        const sid = 's1'
        sut.store.reconcileHistory(sid, [userMsg('m1'), userMsg('m2')], undefined, { pathVersion: PV, watermark: 1_000_000 })
        expect(sut.store.isHydrated(sid)).toBe(true)
        expect(sut.store.getMessages(sid)).toHaveLength(2)
      })

      it('已 hydrate + 无 streaming → 纯刷新到最新 entries（后台完成的 turn 可见）', () => {
        const sid = 's1'
        // 同 ordinal（文件序不变）：刷新只覆盖内容，不产生前缀页保留
        sut.store.hydrate(sid, [userMsgAt('m1', 3, '旧')], undefined, { pathVersion: PV, watermark: 1_000_000 })
        // 后台 turn 完成后 pi entries 新增 m2（getHistory 全量返回）
        sut.store.reconcileHistory(sid, [userMsgAt('m1', 3, '旧'), userMsgAt('m2', 4, 'ls 输出')], undefined, { pathVersion: PV, watermark: 1_000_000 })
        const msgs = sut.store.getMessages(sid)
        expect(msgs).toHaveLength(2)
        expect(msgs[1].content).toBe('ls 输出')
      })

      it('[chat-log T-a1] 已 hydrate + 尾部 streaming 实体 → 快照整体替换（合并启发式已删；在飞实体由快照 inflight 承载，T1）', () => {
        const sid = 's1'
        // 分区：完成 user + live streaming assistant（进行中，pi 无对应 entry）
        sut.store.hydrate(sid, [userMsgAt('m1', 3, 'q')], undefined, { pathVersion: PV, watermark: 1_000_000 })
        sut.store.setMessages(sid, [userMsgAt('m1', 3, 'q'), streamingAssistant('a-live', { content: '部分' })])
        // 快照（pi entries 只到 m1）：整体替换，无第二条合并路径——在飞消息不丢的保证 =
        // 快照携带 inflight（chat-log T1 case）
        sut.store.reconcileHistory(sid, [userMsgAt('m1', 3, 'q')], undefined, { pathVersion: PV, watermark: 1_000_000 })
        const msgs = sut.store.getMessages(sid)
        expect(msgs).toHaveLength(1)
        expect(msgs[0]!.id).toBe('m1')
        expect(msgs.some((m) => m.id === 'a-live')).toBe(false)
        expect(sut.store.isGenerating(sid)).toBe(false)
      })

      it('已 hydrate + streaming 实体不在尾部（后面有完成消息）→ 不保留', () => {
        const sid = 's1'
        sut.store.hydrate(sid, [userMsgAt('m1', 3)], undefined, { pathVersion: PV, watermark: 1_000_000 })
        sut.store.setMessages(sid, [
          streamingAssistant('a-stale'),
          userMsgAt('m2', 4, '后到的完成消息'),
        ])
        sut.store.reconcileHistory(sid, [userMsgAt('m1', 3), userMsgAt('m2', 4, '后到的完成消息')], undefined, { pathVersion: PV, watermark: 1_000_000 })
        // 非尾部 streaming（历史中间态）不保留——entry 基线为准确相
        expect(sut.store.getMessages(sid)).toHaveLength(2)
        expect(sut.store.getMessages(sid)[0].id).toBe('m1')
      })

      it('[u6/A5b 核心回归] 翻页前插更早历史后，窗口 reconcile（truncated=true）不清历史', () => {
        const sid = 's1'
        // 显式文件序：m0@0 < m1@1 < m2@2（窗口合并按 ordinal 判前缀页）
        // 1. hydrate 最近窗口（getHistory 双预算窗口响应；windowStart = 1）
        sut.store.hydrate(sid, [userMsgAt('m1', 1), userMsgAt('m2', 2)], { truncated: true, loadedTurns: 2, totalTurnsEstimate: 5 }, { pathVersion: PV, watermark: 1_000_000 })
        // 2. 「加载更早」游标翻页前插更早历史（runtime 游标页 = 锚点之前的窗口；filelog
        // 前缀页带 ordinal 与 pathVersion，applyFileLogPrepend 收进持久层）
        sut.store.prependHistory(sid, [userMsgAt('m0', 0, '更早')], { pathVersion: PV, watermark: 1_000_000, prepend: true })
        expect(sut.store.getMessages(sid)).toHaveLength(3)
        // 3. 切走切回：reconcile 窗口响应（truncated=true）→ 同 pathVersion 的窗口折叠，
        //    窗口起点之前的已加载前缀页保留（翻页 → 切出 → 切回更早历史仍在）
        sut.store.reconcileHistory(sid, [userMsgAt('m1', 1), userMsgAt('m2', 2)], { truncated: true, loadedTurns: 2, totalTurnsEstimate: 5 }, { pathVersion: PV, watermark: 1_000_000 })
        expect(sut.store.getMessages(sid)).toHaveLength(3)
        expect(sut.store.getMessages(sid).map((m) => m.id)).toEqual(['m0', 'm1', 'm2'])
        expect(sut.store.getMessages(sid)[0]!.content).toBe('更早')
      })

      // ── [session-cold-switch-perf §3.3-3 滚动位置保持]
      //    reconcileHistory 基线替换（整体合并路径）相对当前窗口可能在分区头部插入更早
      //    历史——virtua 仅 shift=true 时对该形态补偿滚动，store 侧记事件计数交 renderer
      //    转一拍 isPrepend。触发面 = 「分区非空 + 变长 + 首条文件侧身份变化」三条件同时
      //    成立，其余刷新形态一律不触发。──
      describe('基线前置替换信号（getBaselinePrependTick）', () => {
        it('全量基线替换头部插入更早历史 → tick 递增', () => {
          const sid = 's1'
          // 基线替换形态：hydrate 窗口（e1@1/e2@2）→ reconcile 基线多出更早 e0@0（窗口
          // 起点 1 之前的前缀页由持久层保留，投影头部插入更早历史）
          sut.store.hydrate(sid, [baselineUserAt('e1', 1), baselineUserAt('e2', 2)], undefined, { pathVersion: PV, watermark: 1_000_000, windowStartOrdinal: 1 })
          expect(sut.store.getBaselinePrependTick(sid)).toBe(0)
          sut.store.reconcileHistory(sid, [baselineUserAt('e0', 0), baselineUserAt('e1', 1), baselineUserAt('e2', 2)], undefined, { pathVersion: PV, watermark: 1_000_000, windowStartOrdinal: 0 })
          expect(sut.store.getBaselinePrependTick(sid)).toBe(1)
          // 分区头部确为插入的更早历史（形态自证：不是等长刷新）
          expect(sut.store.getMessages(sid)[0]!.id).toBe('e0')
        })

        it('hydrate 首次填充 / keptEarlier 窗口合并 / 等长刷新均不触发', () => {
          const sid = 's2'
          // ① 首次 hydrate（分区空 → 非空）：无前置插入语义（列表初次填充，virtua :key=session 重建）
          sut.store.hydrate(sid, [baselineUserAt('e1', 1), baselineUserAt('e2', 2)], undefined, { pathVersion: PV, watermark: 1_000_000 })
          expect(sut.store.getBaselinePrependTick(sid)).toBe(0)
          // ② 翻页前插后窗口 reconcile（truncated=true，keptEarlier 保留路径）：头部原样保留
          sut.store.prependHistory(sid, [baselineUserAt('e0', 0)], { pathVersion: PV, watermark: 1_000_000, prepend: true })
          sut.store.reconcileHistory(sid, [baselineUserAt('e1', 1), baselineUserAt('e2', 2)], { truncated: true, loadedTurns: 2, totalTurnsEstimate: 5 }, { pathVersion: PV, watermark: 1_000_000 })
          expect(sut.store.getBaselinePrependTick(sid)).toBe(0)
          // ③ 等长刷新（重连对账形态：同基线整体合并，长度不变）
          sut.store.reconcileHistory(sid, [baselineUserAt('e0', 0), baselineUserAt('e1', 1), baselineUserAt('e2', 2)], undefined, { pathVersion: PV, watermark: 1_000_000 })
          expect(sut.store.getBaselinePrependTick(sid)).toBe(0)
        })
      })

    })

    it('appendUser 返回 id（u- 前缀）+ 注入 complete user 消息（segments 保留）', () => {
      const sid = 's1'
      const segs: Segment[] = [{ type: 'skill', name: 'code-review' }, { type: 'text', text: 'please review' }]
      const id = sut.store.appendUser(sid, segs)
      expect(id).toMatch(/^u-/)
      const msgs = sut.store.getMessages(sid)
      expect(msgs).toHaveLength(1)
      expect(msgs[0].role).toBe('user')
      expect(msgs[0].status).toBe('complete')
      // entry 化后 overlay 覆写回原 segments（badge 不丢）+ 引用原样透传（FIFO 断言锚定）
      expect(msgs[0].content).toBe(segs)
    })
  })

  // ── [W2 fix-chat-flow-order D6 → 后修 overlay-only] appendUser：entry 形态派生 ref 消息，
  //    reducer 的 user entry 唯一来源 = 真实 message_end(user) 帧（乐观 entry 不喂——双计防护）──
  describe('appendUser entry 化（W2 后修：overlay-only + 权威帧入流）', () => {
    it('overlay-only：ref 消息 id = 返回 id（entry.id 派生）、segments 原样；reducer 不吃乐观 entry（防双计）', () => {
      const sid = 's-w2'
      const id = sut.store.appendUser(sid, textToSegments('hello'))
      // reducer 不喂：user entry 唯一来源 = 真实 message_end(user)（W22 等价性——乐观 entry
      // 与真实帧双喂会双计同一条 user 消息）
      expect(sut.store.testInternals._entryStatesForTest.get(sid)).toBeUndefined()
      // ref 消息（overlay）：id = entry.id 派生——clientUuid 映射链（useChat）消费同一值
      expect(sut.store.getMessages(sid)[0].id).toBe(id)
      expect(sut.store.getMessages(sid)[0].role).toBe('user')
      expect(sut.store.getMessages(sid)[0].content).toEqual([{ type: 'text', text: 'hello' }])
    })

    it('结构化 segments（skill/file/mention/image/text）在消息流原样保留——badge 不丢', () => {
      const sid = 's-w2-badge'
      const segs: Segment[] = [
        { type: 'skill', name: 'code-review' },
        { type: 'file', path: '/a/b.ts', lineRange: [1, 9] },
        { type: 'mention', name: 'dev' },
        { type: 'image', id: 'img1', path: '/tmp/x.png', fileName: 'x.png', displayName: 'x.png' },
        { type: 'text', text: 'please review' },
      ]
      sut.store.appendUser(sid, segs)
      const msgs = sut.store.getMessages(sid)
      expect(msgs).toHaveLength(1)
      expect(msgs[0].content).toBe(segs)
      expect((msgs[0].content as Segment[])[0]).toEqual({ type: 'skill', name: 'code-review' })
    })

    it('clientUuid 形态契约：返回 id 匹配 extension TAG 正则 u-[0-9a-fA-F-]{36}', () => {
      const id = sut.store.appendUser('s-w2-uuid', textToSegments('x'))
      // @zhushanwen/pi-host-internals（msg-id-mapper 模块）TAG_MATCH 锚定该形态——重开 badge 回填链的硬约束
      expect(id).toMatch(/^u-[0-9a-fA-F-]{36}$/)
    })

    it('可选 id 参数：缺省自生成（乐观插入现行为回归）/ 提供则气泡沿用（回执保留原 id）', () => {
      // 缺省：两次调用各自生成新 u-<uuid>（乐观插入路径——useChat.submitNewMessage 不传 id）
      const a = sut.store.appendUser('s-w2-id', textToSegments('a'))
      const b = sut.store.appendUser('s-w2-id', textToSegments('b'))
      expect(a).toMatch(/^u-/)
      expect(b).toMatch(/^u-/)
      expect(a).not.toBe(b)
      // 提供：送达回执重建保留原 id（消息撤回 U8）——entry.id 沿用 → 气泡 id = 传入 id
      const kept = 'u-11111111-2222-3333-4444-555555555555'
      const returned = sut.store.appendUser('s-w2-id', textToSegments('c'), kept)
      expect(returned).toBe(kept)
      expect(sut.store.getMessages('s-w2-id').at(-1)!.id).toBe(kept)
    })

    it('live ≡ reload（user 类型）：appendUser 派生的 ref 派生视图 ≡ 真实 message_end 帧喂入的 reducer 派生视图 ≡ 同形态 entry 重放', () => {
      const sid = 's-w2-equiv'
      // live 乐观（ref 派生视图）+ 提交记账（composer submit 真实时序：乐观气泡 + inflight 记账
      // 同轮发生——帧落 ② 计数抵消，ref 不重复入流；无记账的外来直发形态走 ③ 入流，
      // 见 applyEntryFrame describe 的 W21-user-foreign 用例）
      sut.store.appendUser(sid, textToSegments('same question'))
      sut.store.incrementInflight(sid, 1)
      // live 权威：真实 message_end(user) 帧（adapter 重构形态：无 id）→ registry → reducer
      sut.store.applyMessageEvent(sid, {
        type: 'message.message_end',
        payload: {
          sessionId: sid,
          entry: {
            type: 'message',
            parentId: null,
            timestamp: new Date(0).toISOString(),
            message: { role: 'user', content: 'same question', timestamp: 0 },
          },
        },
      } as ServerMessage)
      // ref：乐观 user 一条（真实帧不 commit ref——与 W21 assistant 同款 overlay 分工）
      expect(sut.store.getMessages(sid)).toHaveLength(1)
      // reducer：真实帧一条（乐观不喂）
      const liveMsgs = sut.store.testInternals._entryStatesForTest.get(sid)!.state.messages
      expect(liveMsgs).toHaveLength(1)
      // 重开侧：同形态 user entry（pi 持久化形态——content 纯文本）重放同一 reducer
      const reloadState = replayEntries([{
        type: 'message',
        id: 'pi-uuidv7-entry',
        parentId: null,
        timestamp: new Date(0).toISOString(),
        message: { role: 'user', content: 'same question', timestamp: 0 },
      }])
      // 剥异源字段（id：位置派生 vs pi uuidv7；piEntryId：entry.id 衍生）后逐字段等价——
      // 权威帧与重放对 user 类型构造性同构（Segment[]/string 归一到同一派生视图）
      const strip = (m: Message) => {
        const { id: _i, piEntryId: _p, ...rest } = m
        return rest
      }
      expect(liveMsgs.map(strip)).toEqual(reloadState.messages.map(strip))
    })

    // [投递所有权内核 u3b / D7] 前身用例「steer 投递（queue_update drain）后 user 气泡进消息流
    // 且 segments 完整（用户可见行为）」已迁移：queue_update 帧降级为内核内部回执，不再直驱
    // 对话流（D7 队列区数据源 = session.delivery 状态帧单一源），其显示链（submit 乐观气泡 →
    // session.delivery 帧 morph → message_end 标记按原段回填）编排在 useChat 层——用户可见
    // 行为断言（skill 段引用恒等 + segmentsToText 保真，原判据原样保留）迁至
    // store-merged-merged.test.ts useChat 合并节「送达回执 → 按序入流」用例；
    // 等价性维度见 apply-entry-merged.test.ts 的 apply-entry-equivalence 合并节 E5a/E5c。
    // 原退役锁断言（构造 queue_update 帧断言不产生 ref 气泡）已删除：u5a/R1-A5 已把
    // message.queue_update 条目从 ServerMessageType 整体删除（shared/protocol.ts），
    // 「防无设计依据地复活该驱动链」现由协议类型删除承担（tsc 层锁，强于运行时断言）。
  })

  // [u6 退役] hydrate 尾窗锚 describe（W5 D5）已随游标翻页改造删除（锚无消费方，
  // hydrateAnchors/getHydrateAnchor 全链退役）——窗口合并语义用例见下方 describe。

  describe('reconcileHistory 窗口合并语义（filelog：同 pathVersion 保留窗口起点前的前缀页）', () => {
    it('同 pathVersion 窗口响应：窗口起点之前的更早历史保留，窗口段被响应刷新', () => {
      const sid = 's1'
      // 已 hydrate（windowStart = m1 的 ordinal）+ 翻页加载了更早历史（m-early）
      sut.store.hydrate(sid, [userMsgAt('m1', 1, '窗口一'), userMsgAt('m2', 2, '窗口二')], { truncated: true, loadedTurns: 2, totalTurnsEstimate: 4 }, { pathVersion: PV, watermark: 1_000_000 })
      sut.store.prependHistory(sid, [userMsgAt('m-early', 0, '更早')], { pathVersion: PV, watermark: 1_000_000, prepend: true })
      // 窗口响应：同 pathVersion、窗口起点 1 → ordinal 0 的前缀页保留，窗口段刷新
      sut.store.reconcileHistory(sid, [userMsgAt('m1', 1, '窗口一刷新'), userMsgAt('m2', 2)], { truncated: true, loadedTurns: 2, totalTurnsEstimate: 4 }, { pathVersion: PV, watermark: 1_000_000 })
      const msgs = sut.store.getMessages(sid)
      // 更早历史保留 + 窗口段刷新
      expect(msgs.map((m) => m.id)).toEqual(['m-early', 'm1', 'm2'])
      expect(msgs[0]!.content).toBe('更早')
      expect(msgs[1]!.content).toBe('窗口一刷新')
    })

    it('pathVersion 变化（路径变更）→ 前缀页丢弃、整体替换', () => {
      const sid = 's1'
      sut.store.hydrate(sid, [userMsgAt('m1', 1), completeAssistantAt('a1', 2)], { truncated: true, loadedTurns: 1, totalTurnsEstimate: 1 }, { pathVersion: PV, watermark: 1_000_000 })
      // 响应窗口全新（如 session 文件被外部改写）：pathVersion.n 递增 → 整体替换
      sut.store.reconcileHistory(sid, [userMsgAt('m9', 0, '全新窗口'), completeAssistantAt('a9', 1)], { truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 }, { pathVersion: { instance: 'test', n: 1 }, watermark: 1_000_000 })
      expect(sut.store.getMessages(sid).map((m) => m.id)).toEqual(['m9', 'a9'])
    })

    it('全量响应含更早历史：分区被响应整体接管', () => {
      const sid = 's1'
      sut.store.hydrate(sid, [userMsgAt('m1', 1)], { truncated: true, loadedTurns: 1, totalTurnsEstimate: 1 }, { pathVersion: PV, watermark: 1_000_000 })
      sut.store.prependHistory(sid, [userMsgAt('m-early', 0, '更早')], { pathVersion: PV, watermark: 1_000_000, prepend: true })
      // 全量响应：分区被响应整体接管（更早历史已在响应内，无需保留旧分区段）
      sut.store.reconcileHistory(sid, [userMsgAt('m-early', 0, '更早'), userMsgAt('m1', 1)], { truncated: false, loadedTurns: 2, totalTurnsEstimate: 2 }, { pathVersion: PV, watermark: 1_000_000, windowStartOrdinal: 0 })
      const msgs = sut.store.getMessages(sid)
      expect(msgs.map((m) => m.id)).toEqual(['m-early', 'm1'])
      expect(msgs[0]!.content).toBe('更早')
      // 窗口状态随响应同步（truncated=false → 顶部条消失）
      expect(sut.store.getHistoryWindow(sid)?.truncated).toBe(false)
    })

    it('disposeSession 清窗口状态 + 分区隔离（A/B session 互不干扰，重建型随 hydrated 同生共死）', () => {
      sut.store.hydrate('sa', [userMsg('a1')], { truncated: true, loadedTurns: 1, totalTurnsEstimate: 1 }, { pathVersion: PV, watermark: 1_000_000 })
      sut.store.hydrate('sb', [userMsg('b1')], { truncated: true, loadedTurns: 1, totalTurnsEstimate: 1 }, { pathVersion: PV, watermark: 1_000_000 })
      expect(sut.store.getHistoryWindow('sa')?.truncated).toBe(true)
      sut.store.disposeSession('sa')
      expect(sut.store.getHistoryWindow('sa')).toBeUndefined()
      expect(sut.store.getHistoryWindow('sb')?.truncated).toBe(true) // B 不受 A 销毁影响
    })
  })

  // [B1 退役] 前身 `pendingBuffer 数据层` describe（TC1/TC2/TC2b/TC3/TC3b 五例：pushPending
  // 暂存 / drainN 计数 FIFO / abortPending 文本匹配）已随计数路径整体删除（设计 §3.1 删除范围）——
  // 分区与四个方法不再是 store 面 API，无方法可测。

  // ── [steer-bubble u0/D2] inflight 投递确认计数契约层：state + 增/减/清零 action 面。
  //    本组只锁 store 层语义；调用方接线（路径 1 消费 +m / send 乐观 ±1 / message_end 确认
  //    −1 / abort 清零）归 u1/u2 单元 ──
  describe('inflight 计数（u0 契约层：已显示待确认的投递数）', () => {
    it('increment/decrement 基本语义：默认步长 1，显式 n 累加（路径 1 实取数 m 形态）', () => {
      const sid = 's1'
      sut.store.incrementInflight(sid) // send 乐观 +1 / 路径 1 消费 1 条
      expect(sut.store.getInflight(sid)).toBe(1)
      sut.store.incrementInflight(sid, 2) // 路径 1 按实取数 +m
      expect(sut.store.getInflight(sid)).toBe(3)
      sut.store.decrementInflight(sid) // message_end 确认 −1
      expect(sut.store.getInflight(sid)).toBe(2)
      expect(sut.store.getInflight('other')).toBe(0) // 无记录 = 0
    })

    it('decrement 归零即删条目（Map 不积累零值）+ 钳制 ≥ 0（不变式，漂移不产生负值）', () => {
      const sid = 's1'
      sut.store.incrementInflight(sid, 2)
      sut.store.decrementInflight(sid, 2)
      expect(sut.store.getInflight(sid)).toBe(0)
      expect(sut.store.inflightCounts.value.has(sid)).toBe(false) // 归零即删
      // 0 上再减（send 失败回滚兜底失效等配额漂移场景）：钳制到 0，不出现负值
      sut.store.decrementInflight(sid)
      expect(sut.store.getInflight(sid)).toBe(0)
    })

    it('n ≤ 0 no-op（drain 实取数为 0 不产生条目）', () => {
      const sid = 's1'
      sut.store.incrementInflight(sid, 0)
      sut.store.decrementInflight(sid, 0)
      expect(sut.store.inflightCounts.value.has(sid)).toBe(false)
    })

    it('clearInflight 清零 + 幂等（abort / disposeSession 挂点语义）', () => {
      const sid = 's1'
      sut.store.incrementInflight(sid, 3)
      sut.store.clearInflight(sid)
      expect(sut.store.getInflight(sid)).toBe(0)
      sut.store.clearInflight(sid) // 幂等：无条目 no-op
      expect(sut.store.getInflight(sid)).toBe(0)
    })

    it('per-session 分区隔离（A/B session 计数互不干扰）', () => {
      sut.store.incrementInflight('sa', 1)
      sut.store.incrementInflight('sb', 2)
      sut.store.decrementInflight('sb', 1)
      expect(sut.store.getInflight('sa')).toBe(1)
      expect(sut.store.getInflight('sb')).toBe(1)
    })

    it('disposeSession 后计数清空（D4：确认基线随分区销毁作废）', () => {
      const sid = 's1'
      sut.store.incrementInflight(sid, 2)
      sut.store.disposeSession(sid)
      expect(sut.store.getInflight(sid)).toBe(0)
      expect(sut.store.inflightCounts.value.has(sid)).toBe(false)
      // 分区隔离：其他 session 不受销毁影响
      sut.store.incrementInflight('sb', 1)
      sut.store.disposeSession(sid)
      expect(sut.store.getInflight('sb')).toBe(1)
    })

    it('LRU 驱逐后计数保留（D4 豁免验证：不可重建状态，刻意不随驱逐清理）', () => {
      // 9 个 session 全部 setMessages + touchLru（时间戳递增），s0 最旧被驱逐
      for (let i = 0; i < 9; i++) {
        const sid = `s${i}`
        sut.store.setMessages(sid, [userMsg(`m${i}`, 'x')])
        sut.store.incrementInflight(sid, 1)
        sut.store.touchLru(sid)
      }
      sut.store.evictIfNeeded()
      expect(sut.store.getMessages('s0')).toHaveLength(0) // 前置：s0 被驱逐（messages 已清）
      // 豁免验证：驱逐刻意不清 inflight（与 disposeSession 全清惯例刻意不一致——segments
      // 与确认基线不可重建，驱逐重进后两路径判定仍依赖）
      expect(sut.store.getInflight('s0')).toBe(1)
      expect(sut.store.getInflight('s8')).toBe(1) // 保留 session 不受影响
    })
  })

  // ── [chat-flow-consistency F1] 提交序号：store 层语义（递增单调 / 分区隔离 / 生命周期）。
  //    调用方接线（submitNewMessage 受理确认单点 +1 / 跟随触发 watch 消费）归 useChat 与
  //    renderer 触发编排测试 ──
  describe('submitSeq 提交序号（F1 契约层：用户主动发送的事实计数器）', () => {
    it('无记录 = 0；bump 单调递增（只增不复位）', () => {
      const sid = 's1'
      expect(sut.store.getSubmitSeq(sid)).toBe(0)
      sut.store.bumpSubmitSeq(sid)
      expect(sut.store.getSubmitSeq(sid)).toBe(1)
      sut.store.bumpSubmitSeq(sid)
      expect(sut.store.getSubmitSeq(sid)).toBe(2)
    })

    it('per-session 分区隔离（A/B session 序号互不干扰）', () => {
      sut.store.bumpSubmitSeq('sa')
      sut.store.bumpSubmitSeq('sa')
      sut.store.bumpSubmitSeq('sb')
      expect(sut.store.getSubmitSeq('sa')).toBe(2)
      expect(sut.store.getSubmitSeq('sb')).toBe(1)
    })

    it('disposeSession 后序号清空；其他 session 不受影响', () => {
      sut.store.bumpSubmitSeq('s1')
      sut.store.bumpSubmitSeq('sb')
      sut.store.disposeSession('s1')
      expect(sut.store.getSubmitSeq('s1')).toBe(0)
      expect(sut.store.getSubmitSeq('sb')).toBe(1)
    })

    it('响应式：getSubmitSeq 读建立依赖，bump 触发下游 effect 重跑（watch 触发源的响应性前提）', () => {
      const sid = 's1'
      let runCount = 0
      let seen = -1
      const scope = effectScope()
      scope.run(() => {
        effect(() => {
          seen = sut.store.getSubmitSeq(sid)
          runCount++
        })
      })
      expect(runCount).toBe(1)
      expect(seen).toBe(0)
      sut.store.bumpSubmitSeq(sid)
      expect(runCount).toBe(2)
      expect(seen).toBe(1)
      scope.stop()
    })
  })

  describe('isGenerating 派生（[chat-log T-a2] 回合级在途改源：turnInFlight SSOT）', () => {
    it('空 session isGenerating=false', () => {
      expect(sut.store.isGenerating('empty')).toBe(false)
    })

    it('message.message_start 经 applyMessageEvent → isGenerating=true + streaming assistant', () => {
      const sid = 's1'
      sut.store.applyMessageEvent(sid, msg(sid, 'message.message_start', { messageId: 'a1' }))
      expect(sut.store.isGenerating(sid)).toBe(true)
      const m = sut.store.getMessages(sid)[0]
      expect(m.role).toBe('assistant')
      expect(m.status).toBe('streaming')
    })

    it('消息级定稿（message_end 权威体）后 isGenerating 仍 true——工具执行窗口回合在途', () => {
      const sid = 's1'
      sut.store.applyMessageEvent(sid, msg(sid, 'message.message_start', { messageId: 'a1' }))
      sut.store.applyMessageEvent(sid, msg(sid, 'message.message_end', {
        key: 'a1',
        messageId: 'a1',
        entry: { type: 'message', id: 'e1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'AB' }], timestamp: 1 } },
      }))
      expect(sut.store.getMessages(sid)[0].status).toBe('complete')
      expect(sut.store.isGenerating(sid)).toBe(true)
    })

    it('message.complete → isGenerating=false + status=complete', () => {
      const sid = 's1'
      sut.store.applyMessageEvent(sid, msg(sid, 'message.message_start', { messageId: 'a1' }))
      sut.store.applyMessageEvent(sid, msg(sid, 'message.complete', { stopReason: 'end_turn' }))
      expect(sut.store.isGenerating(sid)).toBe(false)
      expect(sut.store.getMessages(sid)[0].status).toBe('complete')
    })

    it('bash 消息不计入 isGenerating（B1 PR#116：bash 不阻塞）', () => {
      const sid = 's1'
      // [W1 fix-chat-flow-order] bashStart 只写 ephemeral executingBash 不建消息项，
      // bashResult 经 entry 入流的 bashExecution 消息 status 恒 complete——两种形态都不阻塞。
      sut.store.applyMessageEvent(sid, msg(sid, 'message.bashStart', { command: 'ls' }))
      expect(sut.store.isGenerating(sid)).toBe(false)
    })

    it('P3: A session 置位/复位 turnInFlight 不触发 B 的 isGenerating 派生重算（失效收敛）', () => {
      sut.store.applyMessageEvent('A', msg('A', 'message.message_start', { messageId: 'a1' }))
      expect(sut.store.isGenerating('A')).toBe(true)
      expect(sut.store.isGenerating('B')).toBe(false)

      // effect 订阅 isGenerating('B')：其依赖只有 B 的 turnInFlight Set 分区值
      const spy = vi.fn(() => { sut.store.isGenerating('B') })
      const scope = effectScope(true)
      scope.run(() => { effect(spy) })
      expect(spy).toHaveBeenCalledTimes(1)

      // A 的回合置位/收尾（Set 不可变替换）→ B 派生不重算
      sut.store.applyMessageEvent('A', msg('A', 'message.complete', { stopReason: 'end_turn' }))
      sut.store.applyMessageEvent('A', msg('A', 'message.message_start', { messageId: 'a2' }))
      expect(spy).toHaveBeenCalledTimes(1)

      // B 自己的回合置位 → B 派生重算翻 true
      sut.store.applyMessageEvent('B', msg('B', 'message.message_start', { messageId: 'b1' }))
      expect(spy).toHaveBeenCalledTimes(2)
      expect(sut.store.isGenerating('B')).toBe(true)
      scope.stop()
    })
  })

  describe('[chat-log T-a2] turnInFlight 分区生命周期（与 pendingSend 同范式：dispose/LRU 同点清理）', () => {
    it('LRU 显式驱逐（evictSessionWithVirtual）后在途标记同步清理，其他 session 不受影响', () => {
      sut.store.setMessages('s1', [userMsg('m1')])
      sut.store.setMessages('s2', [userMsg('m2')])
      sut.store.applyMessageEvent('s1', msg('s1', 'message.message_start', { messageId: 'a1' }))
      sut.store.applyMessageEvent('s2', msg('s2', 'message.message_start', { messageId: 'a2' }))
      expect(sut.store.testInternals._turnInFlightForTest.value.has('s1')).toBe(true)
      expect(sut.store.testInternals._turnInFlightForTest.value.has('s2')).toBe(true)

      // s1 finalize 收尾（复位）→ 不再豁免 → 可驱逐；s2 保持
      sut.store.finalizeSession('s1', 'normal')
      sut.store.evictSessionWithVirtual('s1')
      expect(sut.store.getMessages('s1')).toHaveLength(0)
      expect(sut.store.testInternals._turnInFlightForTest.value.has('s1')).toBe(false)
      expect(sut.store.testInternals._turnInFlightForTest.value.has('s2')).toBe(true)

      // s2 在途 → LRU 豁免（isLruExempt 改源生效）；消息 = user + message_start 气泡
      sut.store.touchLru('s2')
      sut.store.evictIfNeeded()
      expect(sut.store.getMessages('s2')).toHaveLength(2)
    })

    it('disposeSession 清在途标记', () => {
      sut.store.setMessages('s1', [userMsg('m1')])
      sut.store.applyMessageEvent('s1', msg('s1', 'message.message_start', { messageId: 'a1' }))
      expect(sut.store.testInternals._turnInFlightForTest.value.has('s1')).toBe(true)

      sut.store.disposeSession('s1')
      expect(sut.store.testInternals._turnInFlightForTest.value.has('s1')).toBe(false)
    })

    it('快照 inflight 非空恢复在途标记；known-empty 快照复位（重算源 = 快照在途段）', () => {
      sut.store.applySnapshot('s1', {
        messages: [],
        pathVersion: { instance: 'test', n: 0 },
        watermark: 0,
        inflight: { state: 'known-present', openMessages: [], blocks: [{ key: 'a1', contentIndex: 0, type: 'text', text: '在飞' }], tools: [] },
      })
      expect(sut.store.testInternals._turnInFlightForTest.value.has('s1')).toBe(true)
      sut.store.applySnapshot('s1', {
        messages: [],
        pathVersion: { instance: 'test', n: 0 },
        watermark: 3,
        inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
      })
      expect(sut.store.testInternals._turnInFlightForTest.value.has('s1')).toBe(false)
    })
  })

  describe('finalizeSession reason→终态映射', () => {
    it('normal → status=complete', () => {
      const sid = 's1'
      sut.store.setMessages(sid, [streamingAssistant('a1', { content: '生成中' })])
      sut.store.finalizeSession(sid, 'normal')
      expect(sut.store.getMessages(sid)[0].status).toBe('complete')
    })

    it('error → status=error + errorText 写 msg.error（content 不动）', () => {
      const sid = 's1'
      sut.store.setMessages(sid, [streamingAssistant('a1', { content: '生成中' })])
      sut.store.finalizeSession(sid, 'error', '报错文本')
      const m = sut.store.getMessages(sid)[0]
      expect(m.status).toBe('error')
      // [M2 error-visibility] 追加形态双通道：content 保持崩溃前正文，errorText 写 msg.error
      expect(m.content).toBe('生成中')
      expect(m.error).toBe('报错文本')
    })

    it('非 streaming entity 不受 finalizeSession 影响（幂等 sealed）', () => {
      const sid = 's1'
      sut.store.setMessages(sid, [{ id: 'a1', role: 'assistant', content: '已完成', status: 'complete', timestamp: 1 }])
      sut.store.finalizeSession(sid, 'error', '报错')
      expect(sut.store.getMessages(sid)[0].status).toBe('complete')
    })

    it('running toolCall 级联终态（error reason → toolCall status=error）', () => {
      const sid = 's1'
      sut.store.setMessages(sid, [streamingAssistant('a1', {
        toolCalls: [{ id: 'tc1', toolName: 'read', input: {}, status: 'running', startTime: 1 }],
      })])
      sut.store.finalizeSession(sid, 'error')
      expect(sut.store.getMessages(sid)[0].toolCalls![0].status).toBe('error')
    })

    it('normal reason → running toolCall 级联 end_not_received（不设 endTime）', () => {
      const sid = 's1'
      sut.store.setMessages(sid, [streamingAssistant('a1', {
        toolCalls: [{ id: 'tc1', toolName: 'read', input: {}, status: 'running', startTime: 1 }],
      })])
      sut.store.finalizeSession(sid, 'normal')
      const tc = sut.store.getMessages(sid)[0].toolCalls![0]
      expect(tc.status).toBe('end_not_received')
      expect(tc.endTime).toBeUndefined()
    })

    it('bash 消息跳过 finalizeSession（bash 收尾链独立域）', () => {
      const sid = 's1'
      sut.store.setMessages(sid, [{
        id: 'b1', role: 'system', content: '', status: 'streaming', timestamp: 1,
        bashExecution: { command: 'ls', output: '', exitCode: null, cancelled: false, truncated: false, timestamp: 1 },
      }])
      sut.store.finalizeSession(sid, 'error')
      // bash 消息不被 finalizeSession 改 status
      expect(sut.store.getMessages(sid)[0].status).toBe('streaming')
    })
  })

  describe('sealStreamingAssistants：user 消息边界封口（steer-turn-seal）', () => {
    it("streaming assistant → complete + endedAt 补写（'normal' 语义，error 不写）", () => {
      const sid = 's1'
      sut.store.setMessages(sid, [streamingAssistant('a1', { content: '旧段输出' })])
      sut.store.sealStreamingAssistants(sid)
      const m = sut.store.getMessages(sid)[0]
      expect(m.status).toBe('complete')
      expect(m.error).toBeUndefined()
      expect(typeof m.endedAt).toBe('number')
    })

    it('running toolCall 级联 end_not_received（与 finalizeSession normal 同映射）', () => {
      const sid = 's1'
      sut.store.setMessages(sid, [streamingAssistant('a1', {
        toolCalls: [{ id: 'tc1', toolName: 'read', input: {}, status: 'running', startTime: 1 }],
      })])
      sut.store.sealStreamingAssistants(sid)
      const tc = sut.store.getMessages(sid)[0].toolCalls![0]
      expect(tc.status).toBe('end_not_received')
      expect(tc.endTime).toBeUndefined()
    })

    it('已终态消息不触碰（幂等；user 消息与 complete assistant 内容原样）', () => {
      const sid = 's1'
      const done = completeAssistant('a1', '已完成')
      const user = userMsg('u1', 'hi')
      sut.store.setMessages(sid, [done, user])
      sut.store.sealStreamingAssistants(sid)
      // 读侧是派生视图（truncateToolOutputBatch 缓存恒新数组），按内容等价断言不触碰
      expect(sut.store.getMessages(sid)).toEqual([done, user])
    })

    it('bash 消息跳过（收尾链独立域，与 finalizeSession 同款边界）', () => {
      const sid = 's1'
      sut.store.setMessages(sid, [{
        id: 'b1', role: 'system', content: '', status: 'streaming', timestamp: 1,
        bashExecution: { command: 'ls', output: '', exitCode: null, cancelled: false, truncated: false, timestamp: 1 },
      }])
      sut.store.sealStreamingAssistants(sid)
      expect(sut.store.getMessages(sid)[0].status).toBe('streaming')
    })

    it('无 streaming assistant（direct 空闲发送形态）幂等 no-op', () => {
      const sid = 's1'
      const done = completeAssistant('a1', '已完成')
      sut.store.setMessages(sid, [done])
      sut.store.sealStreamingAssistants(sid)
      expect(sut.store.getMessages(sid)).toEqual([done])
    })

    it('多 assistant 混合：只翻 streaming 位，终态位内容原样（不可变替换语义）', () => {
      const sid = 's1'
      const done = completeAssistant('a1', '早段')
      sut.store.setMessages(sid, [done, streamingAssistant('a2', { content: '晚段输出' })])
      sut.store.sealStreamingAssistants(sid)
      const msgs = sut.store.getMessages(sid)
      expect(msgs[0]).toEqual(done)
      expect(msgs[1].status).toBe('complete')
    })
  })

  describe('finalizeSession 收尾 warn 的 dev 门（D5）', () => {
    let warnSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
      // 固定非 dev 起点（isDevMode 默认 false；防御同 worker 前序用例泄漏 true）
      __resetDevModeForTesting()
      warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    })
    afterEach(() => {
      warnSpy.mockRestore()
      __resetDevModeForTesting()
    })

    /** 只取 finalizeSession 收尾 warn 行（steer/send 等路径另有 warn，滤除） */
    function finalizeWarnLines(): string[] {
      const allLines: string[] = warnSpy.mock.calls.map((c: unknown[]) => String(c[0]))
      return allLines.filter((s) => s.includes('finalizeSession'))
    }

    // [ADR-0122] 原 timeout reason「非 dev 去门 warn」两用例随 pendingSend 30s 空窗 timer
    // 退役：'timeout' 已从 FinalizeReason 删除，无生产者即无用例形态。

    it('非 dev → 其余异常 reason（error/disconnect）零 warn（其余 reason dev 门保留）', () => {
      sut.store.finalizeSession('s-e', 'error')
      sut.store.finalizeSession('s-d', 'disconnect')
      expect(finalizeWarnLines()).toHaveLength(0)
    })

    it('非 dev → normal/aborted 零 warn（正常路径零噪音不变）', () => {
      sut.store.finalizeSession('s-n', 'normal')
      sut.store.finalizeSession('s-a', 'aborted')
      expect(finalizeWarnLines()).toHaveLength(0)
    })

    it('dev → 其余异常 reason 照旧 warn、normal 不 warn（dev 门行为零变化）', () => {
      provideDevMode(true)
      sut.store.finalizeSession('s-e', 'error')
      expect(finalizeWarnLines()).toHaveLength(1)
      sut.store.finalizeSession('s-n', 'normal')
      expect(finalizeWarnLines()).toHaveLength(1) // normal 仍被排除
    })
  })

  describe('finalizeAllStreaming（断连 / 崩溃兜底收尾，review #1.2）', () => {
    it('disconnect → 全部候选 session 的 streaming 复位（isGenerating false）+ 消息 error 收尾 + 独立瞬态清空', () => {
      const s1 = 's1'
      const s2 = 's2'
      // s1：回合在途（[chat-log T-a2] isGenerating 改源后候选/守卫同源 turnInFlight；
      // message_start 置位 + streaming 气泡在流）
      sut.store.applyMessageEvent(s1, msg(s1, 'message.message_start', { messageId: 'a1' }))
      sut.store.setMessages(s1, [userMsg('u1'), ...sut.store.getMessages(s1)])
      // s2：无消息实体、仅 retry/compacting 瞬态（瞬态 Map 来源的候选——只遍历 messages 会漏）
      sut.store.applyMessageEvent(s2, msg(s2, 'message.auto_retry_start', { attempt: 1 }))
      // [u3b/D7] 原 queue_update 写 queueStates 的候选来源已退役（handler 删除，无生产写方）——
      // 瞬态候选维度由 retryStates + compactingSessions 承担，断言范围不缩水。
      sut.store.setOccupancy(s2, { turn: 'idle', compacting: true, bash: false })
      expect(sut.store.isGenerating(s1)).toBe(true)
      expect(sut.store.getRetryState(s2)).toBeDefined()
      expect(sut.store.isCompacting(s2)).toBe(true)

      sut.store.finalizeAllStreaming('disconnect')

      // streaming 实体收尾为 error（disconnect 属 error 类 reason）→ isGenerating 复位
      expect(sut.store.getMessages(s1)[1].status).toBe('error')
      expect(sut.store.isGenerating(s1)).toBe(false)
      // 独立瞬态（retry/compacting）清空——clearIndependentTransient 断连兜底
      // （queueStates 维度已随 D7 退役，分区/方法收尾归 u5）
      expect(sut.store.getRetryState(s2)).toBeUndefined()
      expect(sut.store.isCompacting(s2)).toBe(false)
    })

    it('幂等：已收尾 session 二次调用 no-op（重连成功后 ring 回放已收尾的场景）', () => {
      const sid = 's1'
      sut.store.applyMessageEvent(sid, msg(sid, 'message.message_start', { messageId: 'a1' }))
      sut.store.finalizeAllStreaming('disconnect')
      expect(sut.store.getMessages(sid)[0].status).toBe('error')
      // 二次调用（如 grace 到期与 IPC 崩溃路径竞态双触发）：sealed 不再改状态
      sut.store.finalizeAllStreaming('disconnect')
      expect(sut.store.getMessages(sid)[0].status).toBe('error')
      expect(sut.store.isGenerating(sid)).toBe(false)
    })

    it('无瞬态 session（全部已 complete）不受影响', () => {
      const sid = 's1'
      sut.store.setMessages(sid, [userMsg('u1'), { id: 'a1', role: 'assistant', content: '已完成', status: 'complete', timestamp: 1 }])
      sut.store.finalizeAllStreaming('disconnect')
      expect(sut.store.getMessages(sid)[1].status).toBe('complete')
    })

    it('[fix-chat-flow-stuck A-3] settling 残留（仅 occupancy turn 维占用、无消息实体）随断连收尾清占用', () => {
      const sid = 's1'
      // settling 形态：turn-end 后断连——实体已定稿（无 streaming 消息）、无 retry/pendingSend，
      // 仅 occupancy turn='settling' 残留（候选集 turn 维 + 守卫 turn 维此前均缺席 → 永久滞留）
      sut.store.setOccupancy(sid, { turn: 'settling', compacting: false, bash: false, handingOff: false })
      expect(sut.store.sessionPhase(sid).turn).toBe('settling')

      sut.store.finalizeAllStreaming('disconnect')

      // occupancy 分区被 clearIndependentTransient 清除 → sessionPhase 派生回落全 idle
      // （发送位/停止按钮形态不再卡「进行中」；重连后 stateSnapshot 回放恢复真实值）
      expect(sut.store.sessionPhase(sid).turn).toBe('idle')
      expect(sut.store.sessionPhase(sid).compacting).toBe(false)
      expect(sut.store.sessionPhase(sid).bash).toBe(false)
    })

    it('[fix-chat-flow-stuck A-3] dispatching / generating 形态同获断连收尾（turn 维全相位覆盖）', () => {
      const s1 = 's1'
      const s2 = 's2'
      sut.store.setOccupancy(s1, { turn: 'dispatching', compacting: false, bash: false, handingOff: false })
      sut.store.setOccupancy(s2, { turn: 'generating', compacting: false, bash: false, handingOff: false })

      sut.store.finalizeAllStreaming('disconnect')

      expect(sut.store.sessionPhase(s1).turn).toBe('idle')
      expect(sut.store.sessionPhase(s2).turn).toBe('idle')
    })
  })

  // [chat-log T-b2] 停止提示行的本地插入点已删除：runtime 在 agent_end 翻译点产
  // `message.notice{kind:'turn-stopped'}` 记录帧，投影（含实体守卫与自然终态竞态守卫）归
  // effects/notice-record.ts。本 describe 断言守卫语义在记录投影侧的等价行为。
  describe('[fix-chat-flow-stuck C-3] notice{turn-stopped} 的自然终态竞态守卫', () => {
    // 标记宿主是 effects/registry 模块级 Set（跨 store 实例存活），逐用例复位防先导用例
    // 置位泄漏进后续用例（sut = makeStore() 重建实例不清模块态）
    beforeEach(() => {
      resetNaturalTurnEndSeenForTest()
    })

    /** 分区中 turn-stopped 提示行的条数（未注入 translator 时文案回退键名原文）。 */
    function stoppedNoticeCount(sid: string): number {
      return sut.store.getMessages(sid).filter(
        (m) => m.role === 'system' && typeof m.content === 'string' && m.content.includes('stoppedBeforeStart'),
      ).length
    }

    /** runtime 产的停止提示记录帧（key = n-<uuid>，投影按 key 幂等）。 */
    const stoppedNotice = (sid: string, key = 'n-stop-1') => msg(sid, 'message.notice', { key, kind: 'turn-stopped' })

    it('自然完成后迟到的 turn-stopped 记录不投影（回复已完整生成，提示与事实相反）', () => {
      const sid = 's1'
      // turn_complete{stop} 先到：自然终态置位标记（记录顺序派生，非本地帧）
      sut.store.applyMessageEvent(sid, msg(sid, 'message.turn_complete', { key: 'a-1', reason: 'stop', stopReason: 'end_turn' }))
      // 迟到的 turn-stopped：中止与自然完成竞态，跳过「已停止：回复尚未开始」提示行
      sut.store.applyMessageEvent(sid, stoppedNotice(sid))

      expect(stoppedNoticeCount(sid)).toBe(0)
    })

    it('无先导自然终态的 dispatching 窗口停止照常投影提示行（正当场景回归保护）', () => {
      const sid = 's1'
      sut.store.applyMessageEvent(sid, stoppedNotice(sid))

      expect(stoppedNoticeCount(sid)).toBe(1)
    })

    it('error 终态同样置位：error 完成后迟到的 turn-stopped 不投影', () => {
      const sid = 's1'
      sut.store.applyMessageEvent(sid, msg(sid, 'message.turn_complete', { key: 'a-1', reason: 'error', stopReason: 'error' }))
      sut.store.applyMessageEvent(sid, stoppedNotice(sid))

      expect(stoppedNoticeCount(sid)).toBe(0)
    })

    it('willRetry 中间失败不置位（attempt 级终态非回合终态）：其后的 turn-stopped 仍投影', () => {
      const sid = 's1'
      sut.store.applyMessageEvent(sid, msg(sid, 'message.turn_complete', { key: 'a-1', reason: 'error', stopReason: 'error', willRetry: true }))
      sut.store.applyMessageEvent(sid, stoppedNotice(sid))

      expect(stoppedNoticeCount(sid)).toBe(1)
    })

    it('新回合帧复位标记：turn_complete{stop} 后 message_end(user)（新回合最早帧）到达，随后的 turn-stopped 恢复投影', () => {
      const sid = 's1'
      sut.store.applyMessageEvent(sid, msg(sid, 'message.turn_complete', { key: 'a-1', reason: 'stop', stopReason: 'end_turn' }))
      // 新回合 user 送达回执（无 inflight 记账、无内核标记 → ③ 外来直发入流）——复位标记
      sut.store.applyMessageEvent(sid, msg(sid, 'message.message_end', {
        entry: { type: 'message', id: 'e-user-1', parentId: null, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'next question', timestamp: 1 } },
      }))
      // 新回合的 turn-stopped（dispatching 窗口停止形态）：正当提示不得被残留标记吞掉
      sut.store.applyMessageEvent(sid, stoppedNotice(sid))

      expect(stoppedNoticeCount(sid)).toBe(1)
    })

    it('disposeSession 清理标记：清除后再来 turn-stopped 恢复投影', () => {
      const sid = 's1'
      sut.store.applyMessageEvent(sid, msg(sid, 'message.turn_complete', { key: 'a-1', reason: 'stop', stopReason: 'end_turn' }))
      sut.store.disposeSession(sid)
      sut.store.applyMessageEvent(sid, stoppedNotice(sid))

      expect(stoppedNoticeCount(sid)).toBe(1)
    })
  })

  describe('isHandingOff（[chat-flow-consistency §6 裁决表「状态机｜交接在途状态归属」行] occupancy 派生读口，顶替退役的 handoff controller Set 语义）', () => {
    it('occupancy 帧带 handingOff:true → isHandingOff true；无记录/缺字段/清分区 → false', () => {
      const sid = 's1'
      // 无记录 = 缺省全 idle（handingOff undefined ≡ false）
      expect(sut.store.isHandingOff(sid)).toBe(false)
      // occupancy 帧（handoff-service 'handingOff-start' 广播形态）置位
      sut.store.setOccupancy(sid, { turn: 'generating', compacting: false, bash: false, handingOff: true })
      expect(sut.store.isHandingOff(sid)).toBe(true)
      // sessionPhase 派生视图同源可读（useQueueRows hint 分档消费形态）
      expect(sut.store.sessionPhase(sid).handingOff).toBe(true)
      // 复位帧（'handingOff-end'，整帧替换）→ false
      sut.store.setOccupancy(sid, { turn: 'idle', compacting: false, bash: false, handingOff: false })
      expect(sut.store.isHandingOff(sid)).toBe(false)
      // 断连收尾清分区 → 回落 false（clearIndependentTransient 覆盖路径）
      sut.store.setOccupancy(sid, { turn: 'idle', compacting: false, bash: false, handingOff: true })
      sut.store.clearOccupancy(sid)
      expect(sut.store.isHandingOff(sid)).toBe(false)
    })
  })

  describe('disposeSession（清理全部 per-session ref）', () => {
    it('清 messages / hydrated / pendingSend / occupancy 分区', () => {
      const sid = 's1'
      sut.store.hydrate(sid, [userMsg('m1')], undefined, { pathVersion: PV, watermark: 1_000_000 })
      sut.store.addPendingSend(sid)
      sut.store.setOccupancy(sid, { turn: 'idle', compacting: true, bash: false })
      expect(sut.store.getMessages(sid)).toHaveLength(1)
      expect(sut.store.isActive(sid)).toBe(true)
      expect(sut.store.isCompacting(sid)).toBe(true)

      sut.store.disposeSession(sid)
      expect(sut.store.getMessages(sid)).toHaveLength(0)
      expect(sut.store.isHydrated(sid)).toBe(false)
      expect(sut.store.isActive(sid)).toBe(false)
      expect(sut.store.isCompacting(sid)).toBe(false)
    })

    // [u3b/D7 裁决] 前身「清 retryStates / queueStates（经 applyMessageEvent 写入后）」的
    // queueStates 维度已删：快照唯一写方（message.queue_update handler）随 D7 退役（队列区
    // 数据源 = session.delivery 状态帧），经 applyMessageEvent 无法再构造该态；分区与方法的
    // 最终退役归 u5（store.ts 不在 u3b 领地）。retryStates 维度保留（其写方 message.auto_retry_*
    // 未退役）。
    it('清 retryStates（经 applyMessageEvent 写入后）', () => {
      const sid = 's1'
      sut.store.applyMessageEvent(sid, msg(sid, 'message.auto_retry_start', { attempt: 1, maxAttempts: 3 }))
      expect(sut.store.getRetryState(sid)).toBeDefined()

      sut.store.disposeSession(sid)
      expect(sut.store.getRetryState(sid)).toBeUndefined()
    })

    // [B1 退役] 前身 TC5「清 pendingBuffer（与 queueStates 对称）」已随分区删除。同点语义
    // （disposeSession 清不可重建的 per-session 记账）由上方 inflight 组「disposeSession 后
    // 计数清空（D4：确认基线随分区销毁作废）」承接，不留空档。
  })

  // [u3b/D7 裁决 → u5a 结清] 前身用例「清指定 session 的 queueStates 快照，其他 session 不受
  // 影响」及「clearQueueState 幂等 no-op」两组已删：快照唯一写方（message.queue_update handler）
  // 随 D7 退役（队列区数据源 = session.delivery 状态帧），u5a 结清分区与 API 本身——
  // getQueueState / clearQueueState 已从 store 删除，无方法可测。

  describe('retryStates 生命周期（auto_retry_start 写 / message_start 提前清 / auto_retry_end 清）', () => {
    it('message.message_start 到达即清 retry 态（重试横幅提前终结：新流开始 = 重试成功）', () => {
      const sid = 's1'
      sut.store.applyMessageEvent(sid, msg(sid, 'message.auto_retry_start', { attempt: 1, maxAttempts: 3, errorMessage: 'timeout' }))
      expect(sut.store.getRetryState(sid)).toBeDefined()

      sut.store.applyMessageEvent(sid, msg(sid, 'message.message_start', { messageId: 'a1' }))

      expect(sut.store.getRetryState(sid)).toBeUndefined()
    })

    it('提前清后 pi 真正的 auto_retry_end 到达幂等 no-op（不复活、不报错）', () => {
      const sid = 's1'
      sut.store.applyMessageEvent(sid, msg(sid, 'message.auto_retry_start', { attempt: 1 }))
      sut.store.applyMessageEvent(sid, msg(sid, 'message.message_start', { messageId: 'a1' }))
      expect(sut.store.getRetryState(sid)).toBeUndefined()

      sut.store.applyMessageEvent(sid, msg(sid, 'message.auto_retry_end', { success: true, attempt: 1 }))

      expect(sut.store.getRetryState(sid)).toBeUndefined()
    })

    it('重试后新流中途再失败 → auto_retry_start（attempt+1）横幅按新 attempt 重现', () => {
      const sid = 's1'
      sut.store.applyMessageEvent(sid, msg(sid, 'message.auto_retry_start', { attempt: 1 }))
      sut.store.applyMessageEvent(sid, msg(sid, 'message.message_start', { messageId: 'a1' }))
      expect(sut.store.getRetryState(sid)).toBeUndefined()

      sut.store.applyMessageEvent(sid, msg(sid, 'message.auto_retry_start', { attempt: 2, maxAttempts: 3, errorMessage: 'rate limit' }))

      expect(sut.store.getRetryState(sid)?.attempt).toBe(2)
    })

    it('session 隔离：s1 的 message_start 只清 s1 的 retry 态', () => {
      sut.store.applyMessageEvent('s1', msg('s1', 'message.auto_retry_start', { attempt: 1 }))
      sut.store.applyMessageEvent('s2', msg('s2', 'message.auto_retry_start', { attempt: 2 }))

      sut.store.applyMessageEvent('s1', msg('s1', 'message.message_start', { messageId: 'a1' }))

      expect(sut.store.getRetryState('s1')).toBeUndefined()
      expect(sut.store.getRetryState('s2')).toBeDefined()
    })

    it('无 retry 态时 message.message_start 到达 no-op（常规流零副作用）', () => {
      const sid = 's1'
      sut.store.applyMessageEvent(sid, msg(sid, 'message.message_start', { messageId: 'a1' }))
      expect(sut.store.getRetryState(sid)).toBeUndefined()
    })
  })

  describe('appendSystemNotice（追加 system 提示行）', () => {
    it('追加 role=system 消息到会话消息流（sys- 前缀 id + complete 状态）', () => {
      const sid = 's1'
      sut.store.hydrate(sid, [userMsg('u1', 'hello')], undefined, { pathVersion: PV, watermark: 1_000_000 })

      sut.store.appendSystemNotice(sid, 'compaction summary')

      const messages = sut.store.getMessages(sid)
      expect(messages).toHaveLength(2)
      const notice = messages[1]
      expect(notice.role).toBe('system')
      expect(notice.content).toBe('compaction summary')
      expect(notice.status).toBe('complete')
      expect(notice.id.startsWith('sys-')).toBe(true)
      expect(typeof notice.timestamp).toBe('number')
    })

    it('空会话追加 system 提示行（prev 为空数组）', () => {
      const sid = 's1'
      sut.store.appendSystemNotice(sid, 'notice on empty')
      const messages = sut.store.getMessages(sid)
      expect(messages).toHaveLength(1)
      expect(messages[0].role).toBe('system')
      expect(messages[0].content).toBe('notice on empty')
    })
  })

  describe('pendingSend 生命周期', () => {
    it('addPendingSend → isActive=true（pendingSend 计入活跃态）', () => {
      sut.store.addPendingSend('s1')
      expect(sut.store.isActive('s1')).toBe(true)
      expect(sut.store.isGenerating('s1')).toBe(false) // pendingSend 与 isGenerating 正交
    })

    it('clearPendingSend → isActive=false', () => {
      sut.store.addPendingSend('s1')
      sut.store.clearPendingSend('s1')
      expect(sut.store.isActive('s1')).toBe(false)
    })

    // [ADR-0122] 原「addPendingSend 挂 30s 超时 timer / clearPendingSend 取消 timer」两用例
    // 随 timer 退役删除：pendingSend 收尾全事件驱动（message_start/finalizeSession/
    // deliveryHandled/delivery morph/occupancy idle 帧/断连收尾），无墙钟兜底可推演。

    it('clearPendingSend 幂等：清不存在的 session 不抛错', () => {
      expect(() => sut.store.clearPendingSend('ghost')).not.toThrow()
      expect(sut.store.isActive('ghost')).toBe(false)
    })
  })

  describe('LRU（touchLru / evictIfNeeded / evictVirtualKey）', () => {
    it('evictIfNeeded 驱逐最久未访问的非豁免 session（阈值 LRU_MAX_SESSIONS=8）', () => {
      // 9 个 session 全部 setMessages + touchLru（时间戳递增），s0 最旧
      for (let i = 0; i < 9; i++) {
        const sid = `s${i}`
        sut.store.setMessages(sid, [userMsg(`m${i}`, 'x')])
        sut.store.touchLru(sid)
      }
      sut.store.evictIfNeeded()
      // s0（最久未访问）被驱逐，s8（最新）保留
      expect(sut.store.getMessages('s0')).toHaveLength(0)
      expect(sut.store.getMessages('s8')).toHaveLength(1)
    })

    it('LRU 驱逐同步清 changeSetStatuses 前缀条目（W19 review Fix-2：与 messages 分区同生共死）', () => {
      // 9 个 session 全部带 ready 变更集状态（经 applyFileChanges 真实入口写入），s0 最旧被驱逐
      for (let i = 0; i < 9; i++) {
        const sid = `s${i}`
        sut.store.setMessages(sid, [{ id: `a${i}`, role: 'assistant', content: '', status: 'complete', timestamp: 1 }])
        sut.store.applyFileChanges(sid, `a${i}`, [], 'ready', true)
        sut.store.touchLru(sid)
      }
      expect(sut.store.getChangeSetStatus('s0', 'a0')).toBe('ready') // 前置：status 已写入

      sut.store.evictIfNeeded()
      expect(sut.store.getMessages('s0')).toHaveLength(0) // 前置：s0 被驱逐
      // 驱逐同步清该 sid 的 changeSetStatuses 条目（此前仅 disposeSession 清理 → map 泄漏）
      expect(sut.store.getChangeSetStatus('s0', 'a0')).toBeUndefined()
      // 保留 session 的条目不受影响
      expect(sut.store.getChangeSetStatus('s8', 'a8')).toBe('ready')
    })

    it('LRU 驱逐同步清基线前置 tick 分区（[session-cold-switch-perf §3.3-3] 与 messages 分区同生共死）', () => {
      // 9 个 session 全部 hydrate（时间戳递增 touch），s0 最旧被驱逐；s0 已产生基线前置 tick。
      // 文件序固定：s0 的响应多出更早 e0-0@0（hydrate 窗口起点 1），同 pathVersion 折叠保留。
      const PVLRU = { instance: 'test', n: 0 }
      for (let i = 0; i < 9; i++) {
        const sid = `s${i}`
        sut.store.hydrate(sid, [baselineUser(`e1-${i}`), baselineUser(`e2-${i}`)], undefined, { pathVersion: PVLRU, watermark: 1_000_000 })
        sut.store.touchLru(sid)
      }
      sut.store.reconcileHistory('s0', [baselineUserAt('e0-0', 0), baselineUserAt('e1-0', 1), baselineUserAt('e2-0', 2)], undefined, { pathVersion: PVLRU, watermark: 1_000_000, windowStartOrdinal: 0 })
      expect(sut.store.getBaselinePrependTick('s0')).toBe(1) // 前置：tick 已写入（头部插入更早 e0-0）

      sut.store.evictIfNeeded()
      expect(sut.store.getMessages('s0')).toHaveLength(0) // 前置：s0 被驱逐
      // 驱逐同步清该 sid 的 tick 分区（微泄漏防线，对齐 changeSetStatuses / historyWindows 清理）
      expect(sut.store.getBaselinePrependTick('s0')).toBe(0)
      // 保留 session 的 tick 不受影响（s8 无 tick 记录，读口缺省 0）
      expect(sut.store.getBaselinePrependTick('s8')).toBe(0)
    })

    it('streaming session 豁免驱逐（isLruExempt；[chat-log T-a2] 改源后豁免源 = turnInFlight）', () => {
      const streaming = 's-streaming'
      sut.store.setMessages(streaming, [streamingAssistant('a1')])
      sut.store.applyMessageEvent(streaming, msg(streaming, 'message.message_start', { messageId: 'a1' }))
      sut.store.touchLru(streaming)
      // 再填 8 个 complete session（均比 streaming 更新）
      for (let i = 0; i < 8; i++) {
        const sid = `s${i}`
        sut.store.setMessages(sid, [userMsg(`m${i}`, 'x')])
        sut.store.touchLru(sid)
      }
      sut.store.evictIfNeeded()
      // streaming session 仍保留（豁免），即使它最旧
      expect(sut.store.getMessages(streaming)).toHaveLength(1)
    })

    it('evictVirtualKey 删除单个虚拟 key（M7：不误删主 session）', () => {
      sut.store.setMessages('subagent:abc', [{ id: 'm1', role: 'assistant', content: 'x', status: 'complete', timestamp: 1 }])
      sut.store.evictVirtualKey('subagent:abc')
      expect(sut.store.getMessages('subagent:abc')).toHaveLength(0)
    })
  })

  describe('applyMessageEvent 经 dispatchMessageEvent 端到端', () => {
    it('tool_call_start 记录 toolCall（contentBlocks 同步挂 toolCall 块）', () => {
      const s = makeStore()
      const sid = 's1'
      s.store.applyMessageEvent(sid, msg(sid, 'message.message_start', { messageId: 'a1' }))
      s.store.applyMessageEvent(sid, msg(sid, 'message.tool_call_start', {
        // [w21] entry 形态 payload（event-adapter 翻译时重构的 toolCall entry）
        entry: { type: 'toolCall', toolCallId: 'tc1', toolName: 'read', arguments: {}, timestamp: new Date(0).toISOString() },
      }))
      const msgs = s.store.getMessages(sid)
      const last = msgs[msgs.length - 1]
      expect(last.toolCalls?.[0]).toMatchObject({ id: 'tc1', toolName: 'read', status: 'running' })
      s.dispose()
    })
  })

  // ── [W21] entry 形态实时 feed 喂 reducer（applyEntryFrame）──
  // 实时路径（message_end / tool_call_end 重构 entry）与文件重放（replayEntries）喂同一个
  // applyEntry reducer；messages ref 走 overlay 路径不受影响（ref 收敛归 W22 对账）。
  describe('applyEntryFrame（w21 实时 feed 喂 reducer）', () => {
    it('message_end（user entry，确认形态：有记账）→ reducer state 累积 user 派生视图；messages ref 不受影响（乐观气泡负责实时渲染）', () => {
      const s = makeStore()
      const sid = 's-w21-user'
      // composer 场景：乐观气泡已记账（submit 时 incrementInflight）→ 帧是回执，不入流
      s.store.incrementInflight(sid, 1)
      s.store.applyMessageEvent(sid, msg(sid, 'message.message_end', {
        entry: {
          type: 'message',
          parentId: null,
          timestamp: new Date(1000).toISOString(),
          message: { role: 'user', content: 'hello', timestamp: 1000 },
        },
      }))
      const state = s.store.testInternals._entryStatesForTest.get(sid)?.state
      expect(state?.messages).toHaveLength(1)
      expect(state?.messages[0]).toMatchObject({ role: 'user', content: [{ type: 'text', text: 'hello' }], status: 'complete' })
      // ref 不动（send 时 appendUser 的乐观消息负责实时渲染；ref 收敛归 W22 对账）
      expect(s.store.getMessages(sid)).toHaveLength(0)
      s.dispose()
    })

    it('message_end（user entry，外来直发形态：无记账无标记）→ reducer 累积 + ref overlay 入流（A3 缺口修复：canvas 回推等 runtime 注入通知实时显示）', () => {
      const s = makeStore()
      const sid = 's-w21-user-foreign'
      s.store.applyMessageEvent(sid, msg(sid, 'message.message_end', {
        entry: {
          type: 'message',
          parentId: null,
          timestamp: new Date(1000).toISOString(),
          message: { role: 'user', content: 'hello', timestamp: 1000 },
        },
      }))
      const state = s.store.testInternals._entryStatesForTest.get(sid)?.state
      expect(state?.messages).toHaveLength(1)
      // ref 入流：overlay 派生视图（applyEntryFrameWithOverlay → commitMessages）
      const refMsgs = s.store.getMessages(sid)
      expect(refMsgs).toHaveLength(1)
      expect(refMsgs[0]).toMatchObject({ role: 'user', content: [{ type: 'text', text: 'hello' }], status: 'complete' })
      s.dispose()
    })

    it('message_end（assistant entry with toolCalls）→ tool_call_end（toolResult entry）→ reducer 回填 output/isError', () => {
      const s = makeStore()
      const sid = 's-w21-tool'
      // pi 时序：assistant message_end（含 toolCalls）先于 tool_execution_end（探针定论，agent-session.ts:545）
      s.store.applyMessageEvent(sid, msg(sid, 'message.message_end', {
        entry: {
          type: 'message',
          parentId: null,
          timestamp: new Date(2000).toISOString(),
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'checking' },
              { type: 'toolCall', id: 'tc-9', name: 'read', arguments: { path: '/x' } },
            ],
            timestamp: 2000,
          },
        },
      }))
      s.store.applyMessageEvent(sid, msg(sid, 'message.tool_call_end', {
        entry: {
          type: 'message',
          parentId: null,
          timestamp: new Date(3000).toISOString(),
          message: { role: 'toolResult', toolCallId: 'tc-9', toolName: 'read', content: [{ type: 'text', text: 'file body' }], isError: true, timestamp: 3000 },
        },
      }))
      const state = s.store.testInternals._entryStatesForTest.get(sid)?.state
      // reducer：assistant 派生视图（toolCalls completed）+ toolResult 窗口局部配对回填（isError → error 态）
      expect(state?.messages).toHaveLength(1)
      const tc = state?.messages[0].toolCalls?.[0]
      expect(tc).toMatchObject({ id: 'tc-9', toolName: 'read', output: 'file body', status: 'error' })
      s.dispose()
    })

    it('message_end 异常帧（entry 非 message type）→ 丢弃不累积', () => {
      const s = makeStore()
      const sid = 's-w21-bad'
      s.store.applyMessageEvent(sid, msg(sid, 'message.message_end', {
        entry: { type: 'compaction', timestamp: new Date(0).toISOString(), summary: 'x' },
      }))
      expect(s.store.testInternals._entryStatesForTest.has(sid)).toBe(false)
      s.dispose()
    })

    it('disposeSession 清 entryStates 分区', () => {
      const s = makeStore()
      const sid = 's-w21-clean'
      s.store.applyMessageEvent(sid, msg(sid, 'message.message_end', {
        entry: { type: 'message', parentId: null, timestamp: new Date(0).toISOString(), message: { role: 'user', content: 'x', timestamp: 0 } },
      }))
      expect(s.store.testInternals._entryStatesForTest.has(sid)).toBe(true)
      s.store.disposeSession(sid)
      expect(s.store.testInternals._entryStatesForTest.has(sid)).toBe(false)
      s.dispose()
    })
  })
})

// ======== 来源：use-chat-light-subscription.test.ts（E7 轻量订阅补完，0 消息空分区根因修复） ========
// 并入理由：同测 chat store 分区面、零 vi.mock 冲突（纯 fake 事件 handler + fake RPC），
// it 层名与断言语义零改动。真机证据（T8）：session.create 的会话进侧栏后 light 订阅
// （ensureStreamSubscription(sid, ..., { includeSnapshot: false })），pi spawn 的 entry 帧
// 即写入 0 消息空分区（冷启 20 会话 partitionCount=22，验收期望 ≤1）。根因：events handler
// 对 message.* 无条件 applyRecord，未按订阅档位分流。
//
// 本段锁定四条行为：
//   1. light 档位 message.* 内容帧不入 store（分区不创建、store 水位不推进）——含 RPC
//      在途窗口（意图条目档位闭合时序竞态）；
//   2. session.* 状态帧 light 照常（occupancy 可见——light 订阅的存在目的）；
//   3. light→full 升级：完整请求放行真实 RPC，session.snapshot 回放落分区，升级后帧照常；
//   4. full 档位（缺省请求）行为不变（基线回归保护）。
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

function lightMessage(id: string, ordinal: number, overrides: Partial<Message> = {}): Message {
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
        messages: [lightMessage('e1', 0), lightMessage('e2', 1, { role: 'user' })],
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
});
