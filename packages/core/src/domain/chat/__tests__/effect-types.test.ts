// effect-types.test.ts —— core C18 簇合并产物（round5-G）。
// 共同被测业务模块：`src/domain/chat/effect-types.ts`。mock 相容：全簇零 vi.mock。
// 顶层正文按来源包 describe 纯前缀分节，it 层名零改动。
//
// 来源：
//   - src/domain/chat/__tests__/bash-effects.test.ts（12 用例，skip 0）
//   - src/domain/chat/__tests__/effects-delivery-receipt.test.ts（20 用例，skip 0）
//   - src/domain/chat/effects/__tests__/user-delivery.test.ts（7 用例，skip 0）

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { type ShallowRef, shallowRef, ref } from 'vue'
import { type Message, type PiEntry, type Segment, type ServerMessage } from '@taiji/shared'
import { bashStartEffect, bashResultEffect, bashAbortedEffect, getExecutingBash, markBashError, findLastStreamingBashIndex } from '../bash-effects'
import { applyEntry, createInitialChatViewState, type PiMessageEntry } from '../apply-entry'
import { commitMessages, type MessagesRef } from '../mutations'
import { type MessageEffectContext, type MessageEffectHandler } from '../effect-types'
import { dispatchMessageEvent } from '../effects/registry'
import { replaceDeliveryProjection, getDeliveryProjectionRef, resetDeliveryProjectionForTest, confirmDeliveryOnMessageEnd } from '../effects/user-delivery'
import { type DeliveryFrameEntry } from '../api-port'
import { userEndFrame } from './helpers/fixtures'

// ======== 来源：bash-effects.test.ts ========
describe("bash-effects", () => {
  /** 测试用 ctx：messages ref（渲染 overlay）+ applyEntryFrame（真实 reducer 喂入，镜像 store 实现）。 */
  function createTestCtx() {
    const messages: MessagesRef = shallowRef(new Map<string, ShallowRef<Message[]>>())
    const entryStates = new Map<string, ReturnType<typeof createInitialChatViewState>>()
    const applyEntryFrame = (sid: string, entry: PiEntry): void => {
      entryStates.set(sid, applyEntry(entryStates.get(sid) ?? createInitialChatViewState(), entry))
    }
    const ctx = {
      messages,
      applyEntryFrame,
    } as unknown as MessageEffectContext
    return { ctx, messages, entryStates }
  }

  function dispatch(handler: MessageEffectHandler, ctx: MessageEffectContext, sid: string, payload: Record<string, unknown>): void {
    handler(ctx, sid, payload)
  }

  function bashResultPayload(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      sessionId: 's1',
      command: 'ls -la',
      output: 'file1\nfile2',
      exitCode: 0,
      cancelled: false,
      truncated: false,
      excludeFromContext: false,
      timestamp: 1724000000000,
      ...extra,
    }
  }

  describe('bashStartEffect：ephemeral 执行态（不建消息项）', () => {
    it('bashStart 不创建 messages 数组项，executingBash 置位（命令 + 开始时刻）', () => {
      const { ctx, messages } = createTestCtx()
      dispatch(bashStartEffect, ctx, 's1', { command: 'sleep 1', excludeFromContext: false, timestamp: 1234 })

      expect(messages.value.get('s1')?.value ?? []).toHaveLength(0)
      expect(getExecutingBash('s1')).toEqual({ command: 'sleep 1', startedAt: 1234 })
    })

    it('executingBash 按 session 分区（Map 分区范式：互不串扰）', () => {
      const { ctx } = createTestCtx()
      dispatch(bashStartEffect, ctx, 'sA', { command: 'cmd-a', excludeFromContext: false })
      dispatch(bashStartEffect, ctx, 'sB', { command: 'cmd-b', excludeFromContext: false })

      expect(getExecutingBash('sA')?.command).toBe('cmd-a')
      expect(getExecutingBash('sB')?.command).toBe('cmd-b')
    })
  })

  describe('bashResultEffect：bashExecution entry 化（reducer 唯一入流通道）', () => {
    it('使用者可见：ref 末尾出现 complete 态 bashExecution system 消息（命令/输出/exitCode 正确）', () => {
      const { ctx, messages } = createTestCtx()
      dispatch(bashStartEffect, ctx, 's1', { command: 'ls -la', excludeFromContext: false, timestamp: 1 })
      dispatch(bashResultEffect, ctx, 's1', bashResultPayload())

      const list = messages.value.get('s1')?.value ?? []
      expect(list).toHaveLength(1)
      const m = list[0]
      expect(m.role).toBe('system')
      expect(m.status).toBe('complete')
      expect(m.bashExecution?.command).toBe('ls -la')
      expect(m.bashExecution?.output).toBe('file1\nfile2')
      expect(m.bashExecution?.exitCode).toBe(0)
      expect(m.bashExecution?.timestamp).toBe(1724000000000)
    })

    it('构建者：entry 形态对齐 apply-entry bashExecution case（role/command/exitCode/exclude + ISO timestamp），经 applyEntryFrame 喂 reducer state', () => {
      const { ctx, entryStates } = createTestCtx()
      dispatch(bashResultEffect, ctx, 's1', bashResultPayload({ excludeFromContext: true, fullOutputPath: '/tmp/out.txt' }))

      // reducer state 与 ref 同步产出（applyEntryFrame 喂入 + overlay 派生视图同 entry）
      const state = entryStates.get('s1')
      expect(state).toBeDefined()
      expect(state!.messages).toHaveLength(1)
      const reduced = state!.messages[0]
      expect(reduced.role).toBe('system')
      expect(reduced.bashExecution).toMatchObject({
        command: 'ls -la',
        output: 'file1\nfile2',
        exitCode: 0,
        excludeFromContext: true,
        fullOutputPath: '/tmp/out.txt',
      })
    })

    it('探针①语义：excludeFromContext bash 与普通 bash 同路径 entry 化（不 liveOnly、不丢弃）', () => {
      const { ctx, messages, entryStates } = createTestCtx()
      dispatch(bashResultEffect, ctx, 's1', bashResultPayload({ excludeFromContext: true }))

      const ref = messages.value.get('s1')?.value ?? []
      expect(ref).toHaveLength(1)
      expect(ref[0].bashExecution?.excludeFromContext).toBe(true)
      expect(entryStates.get('s1')!.messages).toHaveLength(1)
    })

    it('executingBash 清除（与 bashStart 置位成对）', () => {
      const { ctx } = createTestCtx()
      dispatch(bashStartEffect, ctx, 's1', { command: 'ls', excludeFromContext: false })
      expect(getExecutingBash('s1')).toBeDefined()
      dispatch(bashResultEffect, ctx, 's1', bashResultPayload())
      expect(getExecutingBash('s1')).toBeUndefined()
    })

    it('bashAborted 帧端到端（abortBash 兜底终态，wire 形态 { sessionId, timestamp }）：只清执行态，不产 entry（UI 中止态，无空命令卡片）', () => {
      const { ctx, messages, entryStates } = createTestCtx()
      dispatch(bashStartEffect, ctx, 's1', { command: 'sleep 999', excludeFromContext: false })
      // wire 载荷与 runtime BashDispatcher.abortBash 广播形态逐字段一致（shared
      // ServerMessageMap['message.bashAborted']）——产生侧锁在 runtime
      // message-dispatcher-bash.test.ts T8/T8b，本侧按同一 shared 契约消费；
      // UI 中止态 = ActivityStrip 瞬时执行行消失（renderer MessageStream-bash.test.ts 锁）。
      dispatch(bashAbortedEffect, ctx, 's1', { sessionId: 's1', timestamp: 1724000000001 })

      expect(messages.value.get('s1')?.value ?? []).toHaveLength(0)
      expect(entryStates.get('s1')).toBeUndefined()
      expect(getExecutingBash('s1')).toBeUndefined()
    })

    it('D4-3 边界：真实 cancelled bashResult（command 非空）照常 entry 化——哨兵形态判别删除后不误吞真实 abort 结果', () => {
      const { ctx, messages } = createTestCtx()
      dispatch(bashStartEffect, ctx, 's1', { command: 'sleep 5', excludeFromContext: false })
      dispatch(bashResultEffect, ctx, 's1', bashResultPayload({ command: 'sleep 5', output: '部分输出', exitCode: null, cancelled: true }))

      const list = messages.value.get('s1')?.value ?? []
      expect(list).toHaveLength(1)
      expect(list[0].bashExecution?.command).toBe('sleep 5')
      expect(list[0].bashExecution?.cancelled).toBe(true)
      expect(getExecutingBash('s1')).toBeUndefined()
    })

    it('错误兜底帧（RPC 失败 "[bash error] ..."，cancelled:false）照常 entry 化', () => {
      const { ctx, messages } = createTestCtx()
      dispatch(bashResultEffect, ctx, 's1', bashResultPayload({ output: '[bash error] timeout', exitCode: null }))

      const list = messages.value.get('s1')?.value ?? []
      expect(list).toHaveLength(1)
      expect(list[0].bashExecution?.output).toBe('[bash error] timeout')
      expect(list[0].bashExecution?.exitCode).toBeNull()
    })

    it('顺序：两次 bashResult 依帧序追加（延迟 flush 与立即发布同一 handler）', () => {
      const { ctx, messages } = createTestCtx()
      dispatch(bashResultEffect, ctx, 's1', bashResultPayload({ command: 'first', timestamp: 1 }))
      dispatch(bashResultEffect, ctx, 's1', bashResultPayload({ command: 'second', output: 'b', timestamp: 2 }))

      const list = messages.value.get('s1')?.value ?? []
      expect(list.map((m) => m.bashExecution?.command)).toEqual(['first', 'second'])
    })
  })

  describe('markBashError：错误路径兜底清执行态', () => {
    it('清 executingBash（abortBash RPC 失败时无 bashResult 帧到达的唯一兜底清点）', () => {
      const { ctx, messages } = createTestCtx()
      dispatch(bashStartEffect, ctx, 's1', { command: 'sleep 999', excludeFromContext: false })
      expect(getExecutingBash('s1')).toBeDefined()

      markBashError(messages, 's1', 'abort failed')
      expect(getExecutingBash('s1')).toBeUndefined()
    })
  })

  describe('findLastStreamingBashIndex（契约保留：markBashError / 手动种子场景）', () => {
    it('命中最后一条 streaming bash，无则 -1', () => {
      const mk = (status: Message['status']): Message => ({
        id: 'bash-x',
        role: 'system',
        content: '',
        status,
        bashExecution: { command: 'c', output: '', exitCode: null, cancelled: false, truncated: false, excludeFromContext: false, timestamp: 0 },
      } as Message)
      expect(findLastStreamingBashIndex([])).toBe(-1)
      expect(findLastStreamingBashIndex([mk('complete')])).toBe(-1)
      expect(findLastStreamingBashIndex([mk('streaming'), mk('complete'), mk('streaming')])).toBe(2)
    })
  })
});

// ======== 来源：effects-delivery-receipt.test.ts ========
describe("effects-delivery-receipt", () => {
  // getDeliveryProjection 快照读口已随过度设计审计候选 1 删除——测试断言经响应式读口组装同款快照。
  const getDeliveryProjection = (sid: string): readonly DeliveryFrameEntry[] =>
    getDeliveryProjectionRef().value.get(sid) ?? []

  const SID = 's-delivery'
  const UUID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301'
  const CLIENT_UUID = `u-${UUID}`

  /** appendUser 模拟 store 契约真实落流（气泡 id = 入参 id 原样）——确认链「有则消费」幂等臂依赖 messages 分区可观察。 */
  function makeCtx(localMessages: Message[] = []): MessageEffectContext {
    const messages = ref(new Map([[SID, shallowRef(localMessages)]]))
    return {
      messages,
      retryStates: ref(new Map()),
      applyFileChanges: vi.fn(),
      markChangeSetsSuperseded: vi.fn(),
      finalizeSession: vi.fn(),
      clearPendingSend: vi.fn(),
      sealStreamingAssistants: vi.fn(),
      appendUser: vi.fn((targetSid: string, segments: Segment[], id: string) => {
        const bucket = messages.value.get(targetSid)
        if (bucket) bucket.value = [...bucket.value, { id, role: 'user' as const, content: segments, status: 'complete' as const, timestamp: 0 }]
        return id
      }),
      applyEntryFrame: vi.fn(),
      setTurnInFlight: vi.fn(),
    }
  }

  /** 发送端本地气泡（appendUser 契约：气泡 id = runtime 签发 messageId）。 */
  function localBubble(id: string): Message {
    return { id, role: 'user', content: [{ type: 'text', text: '本地乐观气泡' }], status: 'complete', timestamp: 0 }
  }

  function entry(over: Partial<DeliveryFrameEntry> = {}): DeliveryFrameEntry {
    return { messageId: UUID, preview: 'hi', state: 'delivering', lane: 'steer', ...over }
  }

  beforeEach(() => {
    resetDeliveryProjectionForTest()
  })

  describe('session.delivery 派生视图生命周期（D7 单一数据源）', () => {
    it('replaceDeliveryProjection 整体替换（last-value）+ 空帧删键（不积累空形态）', () => {
      replaceDeliveryProjection(SID, [entry()])
      expect(getDeliveryProjection(SID)).toHaveLength(1)
      replaceDeliveryProjection(SID, [entry({ messageId: 'runtime-other', state: 'queued', lane: 'queued' })])
      expect(getDeliveryProjection(SID).map((e) => e.messageId)).toEqual(['runtime-other'])
      // 空帧（cancelled 全退场 / 队列清空形态）→ 删键
      replaceDeliveryProjection(SID, [])
      expect(getDeliveryProjection(SID)).toHaveLength(0)
    })
  })

  describe('message_end(user) 送达回执（消息域重构：messageId 单一确认行为）', () => {
    it('AC1: 标记命中条目 → 条目转 delivered + 剥标记入流（气泡 id = 裸 messageId）+ 帧消费终止', () => {
      const segs: Segment[] = [{ type: 'text', text: '排队消息' }]
      replaceDeliveryProjection(SID, [entry()])
      const ctx = makeCtx()

      dispatchMessageEvent(ctx, SID, userEndFrame(SID, '排队消息', UUID))

      // 派生视图转 delivered（队列区随帧隐去；u3c 渲染消费）
      expect(getDeliveryProjection(SID)[0]?.state).toBe('delivered')
      // 无本地气泡 → 确认链「无气泡则 append」臂：气泡 id = marker 提取的裸 messageId
      expect(ctx.appendUser).toHaveBeenCalledTimes(1)
      expect(ctx.appendUser).toHaveBeenCalledWith(SID, segs, UUID)
      // 帧消费终止：权威 reducer 喂入（consumed=true 只喂不 overlay）
      expect(ctx.applyEntryFrame).toHaveBeenCalledTimes(1)
    })

    it('AC2: u-<uuid> 原文形态标记同样命中（legacy 只读兼容；提取归一为裸 uuid）', () => {
      replaceDeliveryProjection(SID, [entry()])
      const ctx = makeCtx()

      dispatchMessageEvent(ctx, SID, userEndFrame(SID, 'hi', CLIENT_UUID))

      expect(getDeliveryProjection(SID)[0]?.state).toBe('delivered')
      expect(ctx.appendUser).toHaveBeenCalledWith(SID, [{ type: 'text', text: 'hi' }], UUID)
    })

    it('AC3: 本地已有同 id 气泡 → 不重复入流（「有则消费」臂，气泡原位保持）+ 条目照常转 delivered', () => {
      replaceDeliveryProjection(SID, [entry({ lane: 'direct' })])
      const ctx = makeCtx([localBubble(UUID)])

      dispatchMessageEvent(ctx, SID, userEndFrame(SID, 'hi', UUID))

      expect(getDeliveryProjection(SID)[0]?.state).toBe('delivered')
      expect(ctx.appendUser).not.toHaveBeenCalled()
    })

    it('AC3b: 派生视图无条目 + 本地同 id 气泡 → 只消费不重复入流（投影 miss 不影响消费判定）', () => {
      const ctx = makeCtx([localBubble(UUID)])

      dispatchMessageEvent(ctx, SID, userEndFrame(SID, '直发消息', UUID))

      expect(ctx.appendUser).not.toHaveBeenCalled()
      expect(ctx.applyEntryFrame).toHaveBeenCalledTimes(1)
    })

    it('AC4: 无标记帧（外来直发）→ 调用方 overlay 入流（ref 增补 + reducer 喂入），派生视图不动', () => {
      replaceDeliveryProjection(SID, [entry()])
      const ctx = makeCtx()

      dispatchMessageEvent(ctx, SID, userEndFrame(SID, 'plain text'))

      expect(getDeliveryProjection(SID)[0]?.state).toBe('delivering')
      expect(ctx.appendUser).not.toHaveBeenCalled()
      expect(ctx.applyEntryFrame).toHaveBeenCalledTimes(1)
      const list = ctx.messages.value.get(SID)?.value ?? []
      expect(list).toHaveLength(1)
      expect(list[0]).toMatchObject({ role: 'user', content: [{ type: 'text', text: 'plain text' }] })
    })

    it('AC5: 标记不命中派生视图（帧缺失/异 session 形态）→ 条目不误配 + 剥标记入流挂标记 id', () => {
      replaceDeliveryProjection(SID, [entry({ messageId: 'runtime-other' })])
      const ctx = makeCtx()

      dispatchMessageEvent(ctx, SID, userEndFrame(SID, 'hi', UUID))

      expect(getDeliveryProjection(SID)[0]).toMatchObject({ messageId: 'runtime-other', state: 'delivering' })
      expect(ctx.appendUser).toHaveBeenCalledWith(SID, [{ type: 'text', text: 'hi' }], UUID)
    })

    it('AC6: 幂等——首帧入流后同 id 重复回执走「有则消费」臂（不双插）', () => {
      replaceDeliveryProjection(SID, [entry()])
      const ctx = makeCtx()

      dispatchMessageEvent(ctx, SID, userEndFrame(SID, '排队消息', UUID))
      // 第二次同标记帧（pi 重复事件 / 帧重放形态）：首帧气泡已入流 → 有则消费，无二次 append
      dispatchMessageEvent(ctx, SID, userEndFrame(SID, '排队消息', UUID))

      expect(ctx.appendUser).toHaveBeenCalledTimes(1)
    })

    it('AC7: 无标记帧 → 外来直发入流（overlay 投影：canvas 回推等 runtime 注入通知的实时显示）', () => {
      replaceDeliveryProjection(SID, [entry()])
      const ctx = makeCtx()

      dispatchMessageEvent(ctx, SID, userEndFrame(SID, '[画布事件通知] 用户选定方案'))

      // 入流：messages 新增 user 消息（overlay 投影；修前该形态静默丢弃、仅切回会话重放可见）
      const list = ctx.messages.value.get(SID)?.value ?? []
      expect(list).toHaveLength(1)
      expect(list[0]?.role).toBe('user')
      // 权威喂入：reducer buffer 收到同一 entry（applyEntryFrameWithOverlay 内部）
      expect(ctx.applyEntryFrame).toHaveBeenCalledTimes(1)
      // 不走 appendUser（appendUser 是确认链「无气泡则 append」臂的通道；无标记帧由调用方 overlay 入流）
      expect(ctx.appendUser).not.toHaveBeenCalled()
    })

    it('AC-seal: user 帧到达即封口流内 streaming assistant（steer-turn-seal——旧 turn 随送达事实收尾，确认与外来直发两条入流子路径共用边界）', () => {
      // 带标记回执形态（命中）——封口在子路径分派前，任何形态（含 AC7 无标记外来直发）都应触发
      replaceDeliveryProjection(SID, [entry()])
      const ctx = makeCtx()

      dispatchMessageEvent(ctx, SID, userEndFrame(SID, '排队消息', UUID))

      expect(ctx.sealStreamingAssistants).toHaveBeenCalledTimes(1)
      expect(ctx.sealStreamingAssistants).toHaveBeenCalledWith(SID)
    })

    it('AC-seal-b: 无标记外来直发形态（overlay 入流）同样封口（同一 user entry 写入事实）', () => {
      const ctx = makeCtx()

      dispatchMessageEvent(ctx, SID, userEndFrame(SID, '[画布事件通知] 用户选定方案'))

      expect(ctx.sealStreamingAssistants).toHaveBeenCalledWith(SID)
    })

    it('AC-seal-c: assistant role 帧不封口（边界只锚 user entry 写入）', () => {
      const ctx = makeCtx()

      dispatchMessageEvent(ctx, SID, {
        type: 'message.message_end',
        payload: {
          sessionId: SID,
          messageId: 'a-pi-1',
          entry: {
            type: 'message',
            parentId: null,
            timestamp: new Date(0).toISOString(),
            message: { role: 'assistant', content: [{ type: 'text', text: '输出' }], timestamp: 0 },
          },
        },
      } as ServerMessage)

      expect(ctx.sealStreamingAssistants).not.toHaveBeenCalled()
    })
  })

  // ── 多标记帧（历史合批残留/粘贴形态）：确认链单一行为——提取取首、整帧一次入流 ──

  /**
 * 多标记帧（历史合批残留/正文粘贴形态）：BATCH_SEP（'\n\n---\n\n'）连接文本 + 各自尾标记。
 * entry 形态与 helpers.userEndFrame 同构（多标记变体本地构造——helpers 头注释「本地版有语义
 * 差异时保留各文件实现」纪律，不动共享 fixture）。
 */
  function composedEndFrame(sid: string, parts: { text: string; marker: string }[]): ServerMessage {
    const fullText = parts
      .map(({ text, marker }) => `${text}\n<!--taiji:msg:${marker}-->`)
      .join('\n\n---\n\n')
    return {
      type: 'message.message_end',
      payload: {
        sessionId: sid,
        entry: {
          type: 'message',
          parentId: null,
          timestamp: new Date(0).toISOString(),
          message: { role: 'user', content: [{ type: 'text', text: fullText }], timestamp: 0 },
        },
      },
    } as ServerMessage
  }

  const UUID_B = '6e9f8a3c-1b25-4d6e-8c47-a9f0d2b35e18'

  describe('多标记帧（历史合批残留/粘贴形态）→ 首标记单一消费', () => {
    it('AC8: 首标记条目转 delivered + 整帧剥标记文本一次入流（挂首 id），其余条目不误转', () => {
      replaceDeliveryProjection(SID, [entry(), entry({ messageId: UUID_B })])
      const ctx = makeCtx()

      dispatchMessageEvent(ctx, SID, composedEndFrame(SID, [
        { text: '排队消息 A', marker: UUID },
        { text: '排队消息 B', marker: UUID_B },
      ]))

      // 确认链只消费提取到的首个 marker id：整帧剥标记文本一次入流（条目式逐段入流随 morph 机制退役）
      expect(ctx.appendUser).toHaveBeenCalledTimes(1)
      expect(ctx.appendUser).toHaveBeenCalledWith(
        SID,
        [{ type: 'text', text: '排队消息 A\n\n---\n\n排队消息 B' }],
        UUID,
      )
      // 只有首标记条目转态；其余条目等下一帧或 drain 全量回收
      expect(getDeliveryProjection(SID).map((e) => e.state)).toEqual(['delivered', 'delivering'])
    })

    it('AC11: 同帧重复同 id 标记拒重——提取取首，单次消费不重复入流', () => {
      replaceDeliveryProjection(SID, [entry()])
      const ctx = makeCtx()

      dispatchMessageEvent(ctx, SID, composedEndFrame(SID, [
        { text: 'hi', marker: UUID },
        { text: '再次提及', marker: UUID },
      ]))

      expect(ctx.appendUser).toHaveBeenCalledTimes(1)
      expect(getDeliveryProjection(SID).map((e) => e.state)).toEqual(['delivered'])
    })
  })

  // ── [消息撤回 U8] 回执入流保留原 id（两分支重建气泡沿用原 id）──────────────────────

  describe('确认链入流 id（messageId 单一源）', () => {
    it('无本地气泡的条目 → appendUser 挂裸 messageId（原 id 语义 = messageId）', () => {
      replaceDeliveryProjection(SID, [entry()])
      const ctx = makeCtx()

      dispatchMessageEvent(ctx, SID, userEndFrame(SID, '外来消息', UUID))

      expect(ctx.appendUser).toHaveBeenCalledTimes(1)
      // 气泡 id = marker 提取的裸 messageId（撤回/编辑 target 同源——见 store.appendUser 注释）
      expect(ctx.appendUser).toHaveBeenCalledWith(SID, [{ type: 'text', text: '外来消息' }], UUID)
      expect(getDeliveryProjection(SID)[0]?.state).toBe('delivered')
    })

    it('条目为内核裸 uuid 形态：照保原 id（保留原 id 语义优先于形态约束）', () => {
      const bareUuid = '5b1a6c2e-8d34-4f07-b1c5-92d7e83c4402'
      replaceDeliveryProjection(SID, [entry({ messageId: bareUuid })])
      const ctx = makeCtx()

      dispatchMessageEvent(ctx, SID, userEndFrame(SID, '裸 uuid 条目', bareUuid))

      expect(ctx.appendUser).toHaveBeenCalledWith(
        SID,
        [{ type: 'text', text: '裸 uuid 条目' }],
        bareUuid,
      )
    })
  })

  // ── ③ 守卫降级（rpc-direct-send-user-bubble：标记未命中派生视图 + 无记账的显示承接）──

  describe('派生视图缺条目的 message_end(user) 显示承接（确认链不误伤无投影形态）', () => {
    it('AC-D1: 协议直发形态（派生视图无条目）→ 剥标记入流原文（修前静默消费 = live 缺失）', () => {
      // 派生视图刻意不置条目（订阅 sync 早退窗口 / 补齐时序缺口形态）；确认链
      //「无气泡则 append」臂直接承接显示（乐观气泡等价形态，status complete 由 appendUser 契约产出）
      const ctx = makeCtx()

      dispatchMessageEvent(ctx, SID, userEndFrame(SID, '直发消息', UUID))

      expect(ctx.appendUser).toHaveBeenCalledTimes(1)
      expect(ctx.appendUser).toHaveBeenCalledWith(SID, [{ type: 'text', text: '直发消息' }], UUID)
      // 权威喂 reducer 照常（consumed=true 只喂不 overlay）
      expect(ctx.applyEntryFrame).toHaveBeenCalledTimes(1)
    })
  })
});

// ======== 来源：user-delivery.test.ts ========
describe("user-delivery", () => {
  const SID = 's-d4'
  const UUID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301'

  const getDeliveryProjection = (sid: string): readonly DeliveryFrameEntry[] =>
    getDeliveryProjectionRef().value.get(sid) ?? []

/** appendUser 模拟 store 契约真实落流（气泡 id = 入参 id 原样）——「有则消费」幂等臂依赖 messages 分区可观察。 */
  function makeCtx(localMessages: Message[] = []): MessageEffectContext {
    const messages = ref(new Map([[SID, shallowRef(localMessages)]]))
    return {
      messages,
      retryStates: ref(new Map()),
      applyFileChanges: vi.fn(),
      markChangeSetsSuperseded: vi.fn(),
      finalizeSession: vi.fn(),
      clearPendingSend: vi.fn(),
      sealStreamingAssistants: vi.fn(),
      appendUser: vi.fn((targetSid: string, segments: Segment[], id: string) => {
        const bucket = messages.value.get(targetSid)
        if (bucket) bucket.value = [...bucket.value, { id, role: 'user' as const, content: segments, status: 'complete' as const, timestamp: 0 }]
        return id
      }),
      applyEntryFrame: vi.fn(),
      setTurnInFlight: vi.fn(),
    }
  }

  function entry(over: Partial<DeliveryFrameEntry> = {}): DeliveryFrameEntry {
    return { messageId: UUID, preview: 'hi', state: 'delivering', lane: 'direct', ...over }
  }

  /** 发送端本地乐观气泡（appendUser 契约：气泡 id = runtime 签发 messageId，hasLocalBubble 按 id 匹配）。 */
  function localBubble(id: string): Message {
    return { id, role: 'user', content: [{ type: 'text', text: '本地乐观气泡' }], status: 'complete', timestamp: 0 }
  }

  /** message_end(user) 帧 entry（形态同 helpers.userEndFrame 的 payload.entry，本地版直接喂函数）。 */
  function userEndEntry(text: string, marker: string): PiMessageEntry {
    return {
      type: 'message',
      id: 'e1',
      parentId: null,
      timestamp: new Date(0).toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: `${text}\n<!--taiji:msg:${marker}-->` }], timestamp: 0 },
    }
  }

  beforeEach(() => {
    resetDeliveryProjectionForTest()
  })

  describe('D4 外来注入按普通入流（确认链单一行为：有则消费 / 无则剥标记入流）', () => {
    it('D4-AC1: 观看端无本地气泡的 direct 条目 → 剥标记入流挂裸 messageId（显示承接不丢）', () => {
      // 场景：双端同看会话，A 端 direct 投递路径发消息（session_manager 注入同形态），B 端
      // 无本地乐观气泡 → 确认链「无气泡则 append」臂承接显示（挂裸 messageId，不静默丢显示）
      replaceDeliveryProjection(SID, [entry({ lane: 'direct' })])
      const ctx = makeCtx()

      const consumed = confirmDeliveryOnMessageEnd(ctx, SID, userEndEntry('外来消息', UUID))

      expect(consumed).toBe(true)
      const expected: Segment[] = [{ type: 'text', text: '外来消息' }]
      expect(ctx.appendUser).toHaveBeenCalledTimes(1)
      expect(ctx.appendUser).toHaveBeenCalledWith(SID, expected, UUID)
      // 回执消费照常：派生视图转 delivered（与入流判定正交）
      expect(getDeliveryProjection(SID)[0]?.state).toBe('delivered')
    })

    it('D4-AC2: steer 条目同行为（lane 与入流判定正交，V16 不变项）', () => {
      replaceDeliveryProjection(SID, [entry({ lane: 'steer' })])
      const ctx = makeCtx()

      const consumed = confirmDeliveryOnMessageEnd(ctx, SID, userEndEntry('外来消息', UUID))

      expect(consumed).toBe(true)
      expect(ctx.appendUser).toHaveBeenCalledWith(SID, [{ type: 'text', text: '外来消息' }], UUID)
      expect(getDeliveryProjection(SID)[0]?.state).toBe('delivered')
    })

    it('D4-AC3: 发送端本地同 id 气泡 → 不入流（防双插语义不变，气泡原位保持）', () => {
      // hasLocalBubble 命中 → 「有则消费」臂（同 id 精确匹配，与 lane 无关）
      replaceDeliveryProjection(SID, [entry({ lane: 'direct' })])
      const ctx = makeCtx([localBubble(UUID)])

      const consumed = confirmDeliveryOnMessageEnd(ctx, SID, userEndEntry('hi', UUID))

      expect(consumed).toBe(true)
      expect(ctx.appendUser).not.toHaveBeenCalled()
      expect(getDeliveryProjection(SID)[0]?.state).toBe('delivered')
    })

    it('D4-AC4: 两端行为分叉对拍——同帧形态，观看端入流补显 vs 发送端不入流', () => {
      const watcher = makeCtx([]) // 观看端：无本地气泡
      const sender = makeCtx([localBubble(UUID)]) // 发送端：乐观气泡已入流

      // 派生视图是模块级单例：两次调用各自重置条目（watcher 消费会转 delivered，sender
      // 若共用已转态条目则回执不命中、分叉对拍退化为消费 miss——须重置后再投同形态帧）
      replaceDeliveryProjection(SID, [entry({ lane: 'direct' })])
      const watcherConsumed = confirmDeliveryOnMessageEnd(watcher, SID, userEndEntry('外来消息', UUID))
      replaceDeliveryProjection(SID, [entry({ lane: 'direct' })])
      const senderConsumed = confirmDeliveryOnMessageEnd(sender, SID, userEndEntry('外来消息', UUID))

      // 帧消费终止判定两端一致（回执命中），分叉只在入流
      expect(watcherConsumed).toBe(true)
      expect(senderConsumed).toBe(true)
      expect(watcher.appendUser).toHaveBeenCalledTimes(1)
      expect(watcher.appendUser).toHaveBeenCalledWith(SID, [{ type: 'text', text: '外来消息' }], UUID)
      expect(sender.appendUser).not.toHaveBeenCalled()
    })

    it('D4-AC5: 分区有气泡但 id 不同 → 仍入流（hasLocalBubble 按同 id 精确匹配，非「分区非空即发送端」）', () => {
      replaceDeliveryProjection(SID, [entry({ lane: 'direct' })])
      const ctx = makeCtx([localBubble('runtime-some-other-id')])

      const consumed = confirmDeliveryOnMessageEnd(ctx, SID, userEndEntry('外来消息', UUID))

      expect(consumed).toBe(true)
      expect(ctx.appendUser).toHaveBeenCalledTimes(1)
      expect(ctx.appendUser).toHaveBeenCalledWith(SID, [{ type: 'text', text: '外来消息' }], UUID)
    })

    it('D4-AC7: m- 收养形态标记不再命中确认链（收养机制退役）→ consumed=false，显示承接归调用方 overlay 入流', () => {
      // 旧场景：外部 message.send 不带 clientUuid → registry 收养生成 m-<token>-<n> 回显标记。
      // 新契约下消息身份由 runtime 签发（无收养面），m- 形态不在提取词表（shared 只认裸/legacy
      // u- uuid）：extractMessageId miss → consumed=false → 调用方 overlay 入流承接显示
      //（剥标记由 reducer 共用 stripMarkers 承担，历史会话显示不回退）。
      const ADOPTED = 'm-mustgqln-3'
      const ctx = makeCtx()

      const consumed = confirmDeliveryOnMessageEnd(ctx, SID, userEndEntry('外部注入消息', ADOPTED))

      expect(consumed).toBe(false)
      expect(ctx.appendUser).not.toHaveBeenCalled()
    })
  })
});
