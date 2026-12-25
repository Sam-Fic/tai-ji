/**
 * session.history 协议形状契约测试（turn-boundary-index D4 交付后本文件的承载内容）。
 *
 * 文件名沿用原登记路径（dev-flow 测试命令按此路径精确运行）；改写后承载两组断言：
 * ① session.history 读写形状核对（D4 红线：查询协议只删事件不改查询形状——请求
 *    cursor/limitTurns/maxBytes 可选参数与响应 messages/truncated/loadedTurns/
 *    totalTurnsEstimate 契约逐字段锁定）；
 * ② 通知帧退役负向断言——缓存就绪通知帧名不在 ServerMessageType 联合（类型层证明
 *    零生产者协议不回流：帧名回流 = Extract 命中非 never，编译红）。帧名在断言中以
 *    模板字面量类型拼接持有，防本文件被仓库级零回流检索命中（scripts
 *    check-history-read-model.mjs 组 1 同款口径）。
 * 纯契约层验证；runtime 读取编排（history-reader）与 renderer 消费点引用同一类型定义。
 */
import { describe, it, expect, expectTypeOf } from 'vitest'
import { PENDING_UI_TERMINATION_REASONS, UI_RESPONSE_REJECTED_CODES, isPendingUiTerminationReason, isResyncReason, isUiResponseRejectedCode } from '../protocol'
import type { PendingUiTerminationReason, UiResponseRejectedCode } from '../protocol'
import type { ChatLogNoticeDiagnostics, ClientMessageMap, FileChangeRecord, InflightSnapshot, NoticeRecord, PathVersion, ResyncReason, ServerMessage, ServerMessageMap, ServerMessageType } from '../protocol'
// 跨包可达性：index.ts 对 protocol.ts 是显式 allowlist（非 export *），协议联合经包根
// 入口 re-export（ServerMessageType 在 allowlist 内）——下游消费方按同形状导入。
import type { ServerMessageType as ServerMessageTypeFromRoot } from '../index'
import type { Message } from '../message'
import type { SessionSummary } from '../session'

// 退役帧名 = 两段模板字面量类型的拼接（源码零完整字面量，类型层完整）。
const RETIRED_SEGMENTS = ['session.historyCache', 'Ready'] as const
type RetiredFrameName = `${(typeof RETIRED_SEGMENTS)[0]}${(typeof RETIRED_SEGMENTS)[1]}`

describe('session.history 协议形状契约（turn-boundary-index D4 查询形状不变）', () => {
  it('请求形状：cursor/limitTurns/maxBytes/reason 四可选参数 + sessionId 必需（ClientMessageMap 登记逐字段）', () => {
    // 字段集与 optional 性锁定：新增/删除/必填化任一变化即编译红（D4 范围外红线）
    // [chat-log T-c] reason：重同步触发路径（可选，透传供 runtime 写诊断日志）
    expectTypeOf<ClientMessageMap['session.history']>().toEqualTypeOf<{
      sessionId: string
      cursor?: string
      limitTurns?: number
      maxBytes?: number
      reason?: ResyncReason
    }>()
    // 可构造性：全参数帧（游标翻页形态）合法
    const page: ClientMessageMap['session.history'] = { sessionId: 's1', cursor: 'c8d048cb', limitTurns: 5, maxBytes: 64, reason: 'load-more' }
    expect(page.sessionId).toBe('s1')
    expect(page.cursor).toBe('c8d048cb')
    // 缺省帧（最近窗口形态）合法且可选项省略后不可读出
    const recent: ClientMessageMap['session.history'] = { sessionId: 's1' }
    expect(recent.cursor).toBeUndefined()
    expect(recent.limitTurns).toBeUndefined()
    expect(recent.maxBytes).toBeUndefined()
    expect(recent.reason).toBeUndefined()
  })

  it('响应形状：历史窗口必需字段 + 文件序号/pathVersion/在途三态/待确认段（ServerMessageMap 登记逐字段）', () => {
    expectTypeOf<ServerMessageMap['session.history']>().toEqualTypeOf<{
      sessionId: string
      session?: SessionSummary
      messages: Message[]
      lastModel?: { provider: string; modelId: string }
      truncated: boolean
      loadedTurns: number
      totalTurnsEstimate: number
      watermark?: number
      pathVersion?: PathVersion
      leafEntryId?: string | null
      windowStartOrdinal?: number
      inflight?: InflightSnapshot
      pending?: Message[]
      notices?: NoticeRecord[]
      noticeDiagnostics?: ChatLogNoticeDiagnostics
      fileChanges?: FileChangeRecord[]
      prepend?: boolean
    }>()
    // 最小合法响应（最近窗口空页形态——零 turn 兼容分支的协议承载）
    const empty: ServerMessageMap['session.history'] = {
      sessionId: 's1',
      messages: [],
      truncated: false,
      loadedTurns: 0,
      totalTurnsEstimate: 0,
    }
    expect(empty.truncated).toBe(false)
    expect(empty.messages).toHaveLength(0)
    // wire 帧构造（ServerMessage 泛型接口）：reply 型 session.history 帧合法
    const msg: ServerMessage<'session.history'> = {
      type: 'session.history',
      id: 'r1',
      payload: empty,
    }
    expect(msg.type).toBe('session.history')
    expect(msg.payload.totalTurnsEstimate).toBe(0)
  })

  it('退役负向断言：缓存就绪通知帧名不在 ServerMessageType（经包根入口同步核对——回流即 Extract 命中非 never 编译红）', () => {
    expectTypeOf<Extract<ServerMessageType, RetiredFrameName>>().toEqualTypeOf<never>()
    expectTypeOf<Extract<ServerMessageTypeFromRoot, RetiredFrameName>>().toEqualTypeOf<never>()
  })

  it('退役负向断言：bind / epoch / modelSwitch / compactionSummary 帧名不在 ServerMessageType（filelog-retire 退役，回流即编译红）', () => {
    // 帧名以模板字面量类型拼接持有（源码零完整字面量，与上方 RETIRED_SEGMENTS 同口径）
    type RetiredChatFrame =
      | `message.${'bind'}`
      | `message.${'epoch'}`
      | `message.${'modelSwitch'}`
      | `message.${'compactionSummary'}`
    expectTypeOf<Extract<ServerMessageType, RetiredChatFrame>>().toEqualTypeOf<never>()
    expectTypeOf<Extract<ServerMessageTypeFromRoot, RetiredChatFrame>>().toEqualTypeOf<never>()
  })
})

describe('isResyncReason 值域判别（chat-log T-c：runtime 归一入口）', () => {
  it('七值词表成员逐一放行（与 ResyncReason 类型值域一一对应，少放行 = 合法路径被归一 unspecified）', () => {
    const members: readonly ResyncReason[] = ['switch-back', 'switch-in', 'reconnect', 'runtime-restart', 'load-more', 'revoke', 'unspecified']
    for (const value of members) expect(isResyncReason(value)).toBe(true)
  })

  it('词表外字符串 / 非串 → false（runtime 归一 unspecified，不透传不拒帧）', () => {
    expect(isResyncReason('reconnect ')).toBe(false)
    expect(isResyncReason('RECONNECT')).toBe(false)
    expect(isResyncReason('')).toBe(false)
    expect(isResyncReason(42)).toBe(false)
    expect(isResyncReason(null)).toBe(false)
    expect(isResyncReason(undefined)).toBe(false)
  })
})

describe('isPendingUiTerminationReason 值域判别（挂起 UI 请求终结原因封闭词表）', () => {
  it('词表成员逐一放行（含 unspecified 归一落点）', () => {
    const members: readonly PendingUiTerminationReason[] = [
      PENDING_UI_TERMINATION_REASONS.turnAborted,
      PENDING_UI_TERMINATION_REASONS.planAborted,
      PENDING_UI_TERMINATION_REASONS.sessionDestroyed,
      PENDING_UI_TERMINATION_REASONS.responded,
      PENDING_UI_TERMINATION_REASONS.respondUndelivered,
      PENDING_UI_TERMINATION_REASONS.unspecified,
    ]
    for (const value of members) expect(isPendingUiTerminationReason(value)).toBe(true)
    expect(isPendingUiTerminationReason('unspecified')).toBe(true)
  })

  it('词表外字符串 / 非串 → false（caller 归一 unspecified）', () => {
    expect(isPendingUiTerminationReason('unknown')).toBe(false)
    expect(isPendingUiTerminationReason('session-closed')).toBe(false)
    expect(isPendingUiTerminationReason('TURN-ABORTED')).toBe(false)
    expect(isPendingUiTerminationReason('')).toBe(false)
    expect(isPendingUiTerminationReason(42)).toBe(false)
    expect(isPendingUiTerminationReason(null)).toBe(false)
    expect(isPendingUiTerminationReason(undefined)).toBe(false)
  })
})

describe('isUiResponseRejectedCode 值域判别（extension.ui_response 受理失败归因词表）', () => {
  it('词表两码字面量与放行', () => {
    expect(UI_RESPONSE_REJECTED_CODES.unknownRequest).toBe('extension_response_unknown_request')
    expect(UI_RESPONSE_REJECTED_CODES.sendFailed).toBe('extension_response_send_failed')
    const members: readonly UiResponseRejectedCode[] = [
      'extension_response_unknown_request',
      'extension_response_send_failed',
    ]
    for (const value of members) expect(isUiResponseRejectedCode(value)).toBe(true)
  })

  it('词表外字符串 / 非串 → false（防自由字符串误判）', () => {
    expect(isUiResponseRejectedCode('handler_error')).toBe(false)
    expect(isUiResponseRejectedCode('')).toBe(false)
    expect(isUiResponseRejectedCode(42)).toBe(false)
    expect(isUiResponseRejectedCode(null)).toBe(false)
    expect(isUiResponseRejectedCode(undefined)).toBe(false)
  })
})
