/**
 * chat 域测试共享 fixture（范式同 transport / domain/settings 的 __tests__/helpers 先例）。
 *
 * 收敛各测试文件逐字重复的构造器（质量审查 C-2 测试脚手架重复收敛批）：
 * - ServerMessage 构造 msg（原 store / useChat / delta-coalescer / effects / entry-truncate 五处本地版）
 * - MessageEffectContext 构造 makeCtx（原 effects / entry-truncate 两处同构版：全 vi.fn 回调；形态随投递所有权内核 u3b 后的 MessageEffectContext 终态——drainN/reconcilePending/queueStates 已退役摘除，premature-timeout 两方法随上游移除同步摘除）
 * - PiMessageEntry 构造 msgEntry（原 apply-entry / apply-entry-convert /
 *   apply-entry-fold-equivalence 三处本地版）
 * - message_end(user) 帧工厂 userEndFrame（原 useChat.test 的 userEnd / userEndMarked、
 *   effects-delivery-receipt.test 的 userEnd 三处本地版——payload 逐字同构收敛；
 *   marker 参数覆盖「内核裸标记 / 无标记（落 ② 纯计数兜底）」双形态）
 *
 * 有意不收敛（本地版有语义差异，保留各文件实现；此处登记差异防误合并）：
 * - __tests__/effect-types.test.ts（effects-delivery-receipt 合并节）makeCtx：inflight 键是
 *   真实计数语义（读写真实 Map，非 vi.fn）且返回类型扩展 inflightOf()/addInflight()——
 *   命中回收断言读数值而非调用记录
 * - Message 实体构造器（store.test.ts 的 userMsg/streamingAssistant/completeAssistant/
 *   baselineUser、chunk-processor.test.ts 的 msg(role)、truncate-tool-output.test.ts 的
 *   makeMessage）：各文件默认值不同（timestamp 0/1/1000、随机 id、toolCalls 预置），
 *   默认值参与断言语义，不强合并
 */
import { ref, shallowRef } from 'vue'
import { vi } from 'vitest'
import type { Message, ServerMessage } from '@taiji/shared'
import type { MessageEffectContext } from '../../effect-types'
import type { PiMessageEntry } from '../../apply-entry'

/** 构造 ServerMessage（payload 默认带 sessionId——各原本地版逐字同构）。 */
export function msg(sid: string, type: string, payload: Record<string, unknown> = {}): ServerMessage {
  return { type, payload: { sessionId: sid, ...payload } } as ServerMessage
}

/**
 * 构造 ctx：真实 vue ref + 回调 mock（D-1 容器：分区值为 ShallowRef<Message[]>）。
 * 默认 sid 's-test'（原 effects.test.ts 文件常量同值）；全回调 vi.fn 供调用断言。
 */
export function makeCtx(initial: Message[] = [], sid = 's-test'): MessageEffectContext {
  return {
    messages: ref(new Map([[sid, shallowRef(initial)]])),
    retryStates: ref(new Map()),
    applyFileChanges: vi.fn(),
    markChangeSetsSuperseded: vi.fn(),
    finalizeSession: vi.fn(),
    clearPendingSend: vi.fn(),
    // [steer-turn-seal] user 边界封口（message_end user 分支消费；mock 断言调用即可）
    sealStreamingAssistants: vi.fn(),
    appendUser: vi.fn(),
    // w21：entry 载体帧喂 reducer 的接入点（store.applyEntryFrame 注入）
    applyEntryFrame: vi.fn(),
    // 模型切换帧读会话模型基线（store.getLastModel 注入；mock 无基线）
    getLastModel: vi.fn(),
    // steer-bubble u1/D2：inflight 确认计数（message_end 纯计数兜底裁决输入，store 注入；
    // 增量入口 incrementInflight 已收敛到 store 方法侧，ctx 只暴露读/减/清三操作）
    getInflight: vi.fn(() => 0),
    decrementInflight: vi.fn(),
    clearInflight: vi.fn(),
    // [chat-log T-a2] 回合级在途置位（message_start 消费；mock 断言调用即可）
    setTurnInFlight: vi.fn(),
  }
}

/**
 * 构造 PiMessageEntry（真实形态：ISO timestamp / parentId 链——原 apply-entry 族三处
 * 本地版逐字同构；默认 timestamp 取 apply-entry / fold 版 '2026-08-19T10:00:00.000Z'，
 * convert 版的 '2026-09-13' 默认值未被任何调用触达——其全部调用显式传 overrides）。
 */
export function msgEntry(
  id: string,
  body: Record<string, unknown>,
  overrides?: { parentId?: string | null; timestamp?: string },
): PiMessageEntry {
  return {
    type: 'message',
    id,
    parentId: overrides?.parentId ?? null,
    timestamp: overrides?.timestamp ?? '2026-08-19T10:00:00.000Z',
    message: body,
  }
}

/**
 * 构造 message_end(user) 帧（content 落盘形态）。marker 缺省 = 无标记形态（送达回执落
 * ② 纯计数兜底）；传 marker 时拼接 `<!--taiji:msg:<marker>-->` 内核标记（裸 uuid 或
 * u-<uuid> 原文均命中——u3b 契约桥双形态，提取正则 SSOT = @taiji/shared MSG_ID_TAG_RE）。
 */
export function userEndFrame(sid: string, text: string, marker?: string): ServerMessage {
  const fullText = marker === undefined ? text : `${text}\n<!--taiji:msg:${marker}-->`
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
