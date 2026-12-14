import { describe, it, expect, vi, beforeEach } from 'vitest'
import { SessionMessageHandler } from '../session-message-handler.js'
import type { SessionHandlerContext } from '../session-message-handler.js'
import { MessageBus } from '../../services/message-bus/message-bus.js'
import type { BusClient } from '../../services/message-bus/types.js'
import type { ClientMessage, ConfirmedEntry, Message, ServerMessage } from '@taiji/shared'
import type { ChatLogSnapshotView, SessionChatLogPort } from '../../services/ports/session-chat-log.js'

/**
 * session.subscribe 装配行为单测（E7 轻量订阅 + 完整订阅零回归，frontend-incremental-impl 20261213 挂点 5）。
 *
 * 覆盖：
 * - includeSnapshot:false：reply 只带空 snapshot + stateSnapshot/lastSeq/gap:false，
 *   不携带 messages/entries/inflight/watermark/pathVersion 等消息体字段；
 *   chatLog.snapshot（文件读装配）与 verifyLeafAfterReply 均跳过；bus.subscribe +
 *   registerSubscriber 照常登记（后续 live publish 直达订阅 ws）；会话存在性门保留。
 * - 缺省 / 显式 includeSnapshot:true：行为与现状完全一致（快照装配查询、entries 装配、
 *   文件即日志头字段、reply 后 leaf 核对、订阅登记）。
 *
 * Mock 边界：SessionHandlerContext 窄替身（reply/sendError 捕获 + chatLog 桩 + 真实
 * MessageBus）；不触真实 sessionService 门面与 pi。运行：
 * cd packages/runtime && npx vitest run src/transport/__tests__/session-message-handler-subscribe.test.ts
 */

const SID = 'sess-subscribe-light'

function makeUserMessage(id: string): Message {
  return { id, role: 'user', content: 'hi', status: 'complete', timestamp: 1 }
}

function makeCut(): ChatLogSnapshotView {
  return {
    watermark: 7,
    pathVersion: { instance: 'inst-1', n: 2 },
    leafEntryId: 'leaf-7',
    windowStartOrdinal: 0,
    truncated: false,
    loadedTurns: 3,
    totalTurnsEstimate: 5,
    messages: [makeUserMessage('m-1')],
    inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
    pending: [],
    notices: [],
    noticeDiagnostics: { droppedCount: 0, droppedBytes: 0, budgetBytes: 0 },
    fileChanges: [],
  }
}

type ReplyFrame = {
  type: string
  payload: Record<string, unknown>
}

function makeCtx(opts: { chatLog?: SessionChatLogPort; exists?: boolean; pendingIds?: ReadonlySet<string> } = {}): {
  handler: SessionMessageHandler
  bus: MessageBus
  replies: ReplyFrame[]
  errors: Array<{ code: string; message: string }>
  sent: ServerMessage[]
  ws: BusClient
  registerSubscriberSpy: ReturnType<typeof vi.fn>
} {
  const bus = new MessageBus()
  const replies: ReplyFrame[] = []
  const errors: Array<{ code: string; message: string }> = []
  const sent: ServerMessage[] = []
  const ws: BusClient = {
    readyState: 1,
    send: (raw: string) => {
      sent.push(JSON.parse(raw) as ServerMessage)
    },
  }
  const registerSubscriberSpy = vi.fn()
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, _id: string | undefined, type: string, payload: Record<string, unknown>) => {
      replies.push({ type, payload })
    }),
    sendError: vi.fn((_ws: unknown, code: string, message: string) => {
      errors.push({ code, message })
    }),
    sessionService: {
      sessionExists: () => opts.exists ?? true,
      ...(opts.chatLog !== undefined ? { chatLog: opts.chatLog } : {}),
    } as unknown as SessionHandlerContext['sessionService'],
    nextPushId: () => 'push-1',
    messageBus: bus,
    // 挂起 UI 请求 id 集（fix-mobile-ask-user）：extension.dialog 回放过滤数据源；未传 = ctx
    // 未注入（最小 mock 形态），此时回放视挂起集为空（无登记即无证据挂起，dialog 帧不回放）
    ...(opts.pendingIds !== undefined ? { extensionPendingRequestIds: () => opts.pendingIds } : {}),
  }
  const handler = new SessionMessageHandler(ctx as unknown as SessionHandlerContext)
  bus.registerSubscriber = registerSubscriberSpy as unknown as MessageBus['registerSubscriber']
  return { handler, bus, replies, errors, sent, ws, registerSubscriberSpy }
}

function msg(type: string, payload: Record<string, unknown>, id = 'req-1'): ClientMessage {
  return { type, payload, id } as unknown as ClientMessage
}

function lastReplyOf(replies: ReplyFrame[], type: string): Record<string, unknown> | undefined {
  const hits = replies.filter((r) => r.type === type)
  return hits[hits.length - 1]?.payload
}

describe('session.subscribe 轻量订阅（E7 includeSnapshot）', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('includeSnapshot:false：reply 只带空 snapshot + stateSnapshot/lastSeq，不携带消息体字段，跳过文件读装配', async () => {
    const snapshotSpy = vi.fn(() => makeCut())
    const verifySpy = vi.fn()
    const chatLog = { snapshot: snapshotSpy, verifyLeafAfterReply: verifySpy } as unknown as SessionChatLogPort
    const { handler, bus, replies, sent, ws, registerSubscriberSpy } = makeCtx({ chatLog })
    // 预置一条 state 帧（last-value 入 bus 快照）：轻量 reply 的 stateSnapshot 应携带
    bus.publish(SID, { type: 'session.commands', payload: { sessionId: SID, commands: [] }, id: 'push-0' } as ServerMessage)

    await handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID, includeSnapshot: false }), ws as never)

    const reply = lastReplyOf(replies, 'session.subscribe')
    expect(reply).toBeDefined()
    expect(reply?.snapshot).toEqual([])
    expect(reply?.gap).toBe(false)
    expect(typeof reply?.lastSeq).toBe('number')
    expect((reply?.lastSeq as number)).toBeGreaterThan(0)
    const stateSnapshot = (reply?.stateSnapshot ?? []) as ServerMessage[]
    expect(stateSnapshot.some((m) => m.type === 'session.commands')).toBe(true)
    // 消息体与文件日志头字段一律不携带（E7 契约：只订状态/生命周期帧）
    expect(reply).not.toHaveProperty('messages')
    expect(reply).not.toHaveProperty('entries')
    expect(reply).not.toHaveProperty('inflight')
    expect(reply).not.toHaveProperty('watermark')
    expect(reply).not.toHaveProperty('pathVersion')
    expect(reply).not.toHaveProperty('leafEntryId')
    expect(reply).not.toHaveProperty('windowStartOrdinal')
    expect(reply).not.toHaveProperty('pending')
    expect(reply).not.toHaveProperty('notices')
    expect(reply).not.toHaveProperty('fileChanges')
    // 快照装配（文件读）与 reply 后 leaf 核对均跳过
    expect(snapshotSpy).not.toHaveBeenCalled()
    expect(verifySpy).not.toHaveBeenCalled()
    // 订阅登记照常：bus.subscribe + registerSubscriber(lastSeq)
    expect(registerSubscriberSpy).toHaveBeenCalledWith(SID, ws, expect.any(Number))
    // 实时订阅仍生效：后续 publish（state 类帧照常广播 live 订阅者）直达订阅 ws
    sent.length = 0
    bus.publish(SID, { type: 'session.occupancy', payload: { sessionId: SID, turn: 'idle', compacting: false, bash: false, handingOff: false }, id: 'push-live' } as ServerMessage)
    expect(sent.some((m) => m.type === 'session.occupancy')).toBe(true)
  })

  it('includeSnapshot:false 仍走会话存在性门（未知 id → session_not_found，不订阅）', async () => {
    const snapshotSpy = vi.fn(() => makeCut())
    const chatLog = { snapshot: snapshotSpy } as unknown as SessionChatLogPort
    const { handler, replies, errors } = makeCtx({ chatLog, exists: false })

    await handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID, includeSnapshot: false }), 'ws' as never)

    expect(errors).toHaveLength(1)
    expect(errors[0]?.code).toBe('session_not_found')
    expect(lastReplyOf(replies, 'session.subscribe')).toBeUndefined()
    expect(snapshotSpy).not.toHaveBeenCalled()
  })

  it.each([
    ['缺省（不带 includeSnapshot）', {}],
    ['显式 includeSnapshot:true', { includeSnapshot: true }],
  ])('%s：行为与现状一致（快照装配 + entries + 文件日志头字段 + leaf 核对）', async (_name, extra) => {
    const entries: ConfirmedEntry[] = [{ ordinal: 5, entryId: 'e-5' }]
    const snapshotSpy = vi.fn(() => makeCut())
    const entriesSinceSpy = vi.fn(() => entries)
    const verifySpy = vi.fn()
    const chatLog = { snapshot: snapshotSpy, entriesSince: entriesSinceSpy, verifyLeafAfterReply: verifySpy } as unknown as SessionChatLogPort
    const { handler, replies, ws, registerSubscriberSpy } = makeCtx({ chatLog })

    await handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID, ...extra }), ws as never)

    expect(snapshotSpy).toHaveBeenCalledWith(SID, { includeOversizeBodies: false, checkIdentity: true })
    const reply = lastReplyOf(replies, 'session.subscribe')
    expect(reply).toBeDefined()
    // 文件即日志头字段（cut 装配）与 entries 段照常下发
    expect(reply?.watermark).toBe(7)
    expect(reply?.pathVersion).toEqual({ instance: 'inst-1', n: 2 })
    expect(reply?.leafEntryId).toBe('leaf-7')
    expect(reply?.messages).toEqual([makeUserMessage('m-1')])
    expect(reply?.entries).toEqual(entries)
    expect(reply?.inflight).toEqual({ state: 'known-empty', openMessages: [], blocks: [], tools: [] })
    expect(verifySpy).toHaveBeenCalledWith(SID, expect.objectContaining({ watermark: 7 }), undefined)
    expect(registerSubscriberSpy).toHaveBeenCalledWith(SID, ws, expect.any(Number))
  })
})

/**
 * extension.dialog 回放过滤（fix-mobile-ask-user）：单一事实源 = 挂起单表。
 *
 * 根因链：作答只摘挂起表（handleExtensionUiResponse → removeRequest）、不发「已作答」帧，
 * ring 中的历史请求帧永不清除；mobile 重载首次订阅不带 fromSeq → 全量回放原样重发已作答帧，
 * 经 core 回放管线（route-inbound crossSession + companion-bridge 无条件 ingest）→ 已作答
 * 卡片复弹。修复 = subscribedWindow 回放窗口按当前挂起表判定 dialog 帧去留（与 seq 无关，
 * 增量/全量两模式同样适用）。Mock 边界：真实 MessageBus（内存 ring）+ chatLog 桩，同步逻辑
 * 断言，无真进程 / 真 IO / timer。
 */
describe('session.subscribe 回放过滤（extension.dialog 按挂起表判定，fix-mobile-ask-user）', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  function publishDialog(bus: MessageBus, requestId: string): void {
    bus.publish(SID, {
      type: 'extension.dialog',
      payload: { sessionId: SID, requestId, dialogKind: 'select', title: `dialog-${requestId}` },
      id: `push-${requestId}`,
    } as ServerMessage)
  }

  function publishStatus(bus: MessageBus, text: string): void {
    bus.publish(SID, { type: 'message.status', payload: { sessionId: SID, status: text }, id: `push-${text}` } as ServerMessage)
  }

  function snapshotOf(reply: Record<string, unknown> | undefined): ServerMessage[] {
    return (reply?.snapshot ?? []) as ServerMessage[]
  }

  it('无 fromSeq 全量回放：ring 含已作答+挂起两条 dialog 帧，只回放挂起那条', async () => {
    const chatLog = { snapshot: vi.fn(() => makeCut()), entriesSince: vi.fn(() => []), verifyLeafAfterReply: vi.fn() } as unknown as SessionChatLogPort
    const { handler, bus, replies, ws } = makeCtx({ chatLog, pendingIds: new Set(['r-pending']) })
    publishDialog(bus, 'r-answered')
    publishDialog(bus, 'r-pending')
    publishStatus(bus, 'streaming')

    await handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID }), ws as never)

    const snapshot = snapshotOf(lastReplyOf(replies, 'session.subscribe'))
    const dialogRequestIds = snapshot
      .filter((m) => m.type === 'extension.dialog')
      .map((m) => (m.payload as { requestId: string }).requestId)
    // 已作答帧剔除、挂起帧保留
    expect(dialogRequestIds).toEqual(['r-pending'])
    expect(snapshot.map((m) => m.type)).toEqual(['extension.dialog', 'message.status'])
  })

  it('fromSeq 增量模式同样按挂起表过滤（seq > fromSeq 的已作答 dialog 帧被剔除）', async () => {
    const chatLog = { snapshot: vi.fn(() => makeCut()), entriesSince: vi.fn(() => []), verifyLeafAfterReply: vi.fn() } as unknown as SessionChatLogPort
    const { handler, bus, replies, ws } = makeCtx({ chatLog, pendingIds: new Set(['r-pending']) })
    publishDialog(bus, 'r-answered-1') // seq 1（fromSeq 基准）
    publishDialog(bus, 'r-answered-2') // seq 2：seq 过滤后仍在候选集，靠挂起表过滤剔除
    publishDialog(bus, 'r-pending') // seq 3
    publishStatus(bus, 'streaming') // seq 4

    // fromSeq = 1：seq 过滤只剔除 seq 1，已作答 seq 2 帧必须由挂起表过滤剔除
    await handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID, fromSeq: 1 }), ws as never)

    const snapshot = snapshotOf(lastReplyOf(replies, 'session.subscribe'))
    const dialogRequestIds = snapshot
      .filter((m) => m.type === 'extension.dialog')
      .map((m) => (m.payload as { requestId: string }).requestId)
    expect(dialogRequestIds).toEqual(['r-pending'])
    expect(snapshot.map((m) => m.type)).toEqual(['extension.dialog', 'message.status'])
  })

  it('非 dialog 帧不受挂起集影响（挂起集为空时非 dialog 帧仍全量回放）', async () => {
    const chatLog = { snapshot: vi.fn(() => makeCut()), entriesSince: vi.fn(() => []), verifyLeafAfterReply: vi.fn() } as unknown as SessionChatLogPort
    const { handler, bus, replies, ws } = makeCtx({ chatLog, pendingIds: new Set<string>() })
    publishDialog(bus, 'r-stale')
    publishStatus(bus, 'streaming')
    bus.publish(SID, { type: 'session.restored', payload: { sessionId: SID }, id: 'push-restored' } as ServerMessage)

    await handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID }), ws as never)

    const snapshot = snapshotOf(lastReplyOf(replies, 'session.subscribe'))
    // dialog 帧无登记不回放；非 dialog stream 帧全部保留
    expect(snapshot.map((m) => m.type)).toEqual(['message.status', 'session.restored'])
  })

  it('挂起集含该 requestId 时 dialog 帧保留', async () => {
    const chatLog = { snapshot: vi.fn(() => makeCut()), entriesSince: vi.fn(() => []), verifyLeafAfterReply: vi.fn() } as unknown as SessionChatLogPort
    const { handler, bus, replies, ws } = makeCtx({ chatLog, pendingIds: new Set(['r-kept']) })
    publishDialog(bus, 'r-kept')

    await handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID }), ws as never)

    const snapshot = snapshotOf(lastReplyOf(replies, 'session.subscribe'))
    expect(snapshot).toHaveLength(1)
    expect(snapshot[0]?.type).toBe('extension.dialog')
    expect((snapshot[0]?.payload as { requestId: string }).requestId).toBe('r-kept')
  })
})
