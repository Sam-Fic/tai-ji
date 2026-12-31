import { EventInterpreter } from '../../../services/session/event-interpreter.js';
import { setLogReportSink, LOG_REPORT_NACK } from '../../../services/session/log-report-router.js';
import type { PiTranslatedEvent } from '../../../services/session/types.js';
import { setWorkflowNextServices } from '../../../services/workflow-next/event-ingestion.js';
import { applyEntry, createInitialChatViewState } from '../../../../../core/src/domain/chat/apply-entry.js';
import { EventAdapter, translate, type PiEventClient } from '../event-adapter.js';
import { MethodRouter } from '../../host-bridge/method-router.js';
import { registerSubagentRawStdoutBridgeMethod } from '../../host-bridge/wiring.js';
import { SubagentStreamHub } from '../subagent-tee.js';
import type { BridgeCallContext } from '@zhushanwen/extension-protocol/host-bridge';
import { rebuildHistoryFromEntries } from '../entry-tree-builder.js';
import { stripAnsi } from '../normalize-tool-result.js';
import { PiAgentEndEvent, PiAgentSettledEvent, PiEntryAppendedEvent, PiHistoryMessage, PiMessageEndEvent, PiMessageStartEvent, PiMessageUpdateEvent, PiSessionBranchSummaryEntry, PiSessionCompactionEntry, PiSessionCustomEntry, PiSessionCustomMessageEntry, PiSessionLabelEntry, PiSessionMessageEntry, PiToolExecutionUpdateEvent, PiTurnStartEvent, type PiEvent, type PiExtensionUiRequestEvent, type PiSessionEntry } from '../pi-protocol.js';
import { applyEntryEndTimes, computeActivePathEntries, mapSessionEntries } from '../session-entry-mapper.js';
import { expectCompleteMessage } from './event-adapter-test-helpers';
import { CrashLogWriter, SUBAGENT_DIRECTIVE_CUSTOM_TYPE, parseSubagentDirective, subagentVirtualId, type CrashRunLogEvent, type Message, type PiEntry, type ServerMessage } from '@taiji/shared';
import { ARTIFACT_MARKER, ASK_USER_MARKER, GUI_WIDGET_MARKER, LOG_REPORT_ACK, PERMISSION_APPROVAL_TITLE, PLAN_REVIEW_MARKER, PLAN_SELF_REVIEW_MAX_BYTES, SCHEDULE_CREATE_MARKER, SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE, SUBAGENT_LOG_MARKER, UI_FORM_MARKER, type ScheduleDraft, type SubagentLogReport } from '@zhushanwen/extension-protocol';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// ════════════════ 来源: event-adapter-delta.test.ts ════════════════
// ---- 原文件头注释 ----
// EventAdapter delta 透传测试（wave:perf-w07 微项 1）。
// 锁定：message_update 翻译出的 delta 帧对 contentIndex 的透传契约——
// text_delta / thinking_delta / thinking_start 均透传 pi 的 contentIndex，
// 为 W12（D-2 token coalescing，DeltaBuffer 合帧保留首条 contentIndex）保住
// thinking 块的有序插入锚点。renderer 现状 handler 未消费该字段，多余字段无害。
// translate 是纯函数（event-adapter.ts 头注释），直接调用断言产出消息。
// /

/** 构造 message_update 事件（assistantMessageEvent 子事件形状）。 */
function messageUpdate(sub: Record<string, unknown>): PiMessageUpdateEvent {
  return { type: 'message_update', assistantMessageEvent: sub } as unknown as PiMessageUpdateEvent
}


/** 从 translate 产出中取出唯一 message（断言前收窄 kind 联合）。 */
function soleMessage(events: ReturnType<typeof translate>) {
  expect(events).toHaveLength(1)
  const [ev] = events
  if (!ev || ev.kind !== 'message') {
    throw new Error(`expected single message event, got: ${JSON.stringify(ev)}`)
  }
  return ev.message
}


// ════════════════ 来源: event-adapter-run-log-marker.test.ts ════════════════
// ---- 原文件头注释 ----
// EventAdapter SUBAGENT_LOG_MARKER 旁路测试（event-push-channel）。
// 覆盖（照 plan-review marker 测试形态，全部 mock 零真实 pi）：
// - translate 检查分支：marker 帧恒零产出（不进任何前端广播——第二道防线）；
// - attach 旁路：合法报告 → log-report-router 送达 sink（连接归属 sessionId）
// → 应用成功回 LOG_REPORT_ACK（生效回执 D7）；
// - 路由无消费方（sink 拒绝 / 未注册）→ 帧消费但不 ack（写侧按 D5 失败折叠）；
// - 坏载荷（非 JSON / 形状非法 / sessionId 缺席）→ 帧消费但不 ack，不抛不进翻译；
// - 旁路永不干扰事件流：marker 帧后的普通事件照常 interpret。
// /

const SID_RUN_LOG = 'sess-run-log-1'


function selectEvent(overrides: Partial<PiExtensionUiRequestEvent> = {}): PiExtensionUiRequestEvent {
  return { type: 'extension_ui_request', method: 'select', id: 'req-1', ...overrides }
}


function reportFrame(report: SubagentLogReport, id = 'req-1'): PiExtensionUiRequestEvent {
  return selectEvent({ title: SUBAGENT_LOG_MARKER, id, options: [JSON.stringify(report)] })
}


function validReport(): SubagentLogReport {
  return {
    domain: 'run',
    fileKey: 'wf-1',
    events: [{ type: 'run-created', ts: 1000, seq: 1 }],
    sessionId: SID_RUN_LOG,
    emittedAt: 42,
  }
}


/** 可控 sink（记录路由调用，应答由用例裁决）。 */
function makeSink(result = true) {
  const calls: Array<{ sessionId: string; report: SubagentLogReport }> = []
  setLogReportSink({
    applyLogReport: (sessionId, report) => {
      calls.push({ sessionId, report })
      return result
    },
  })
  return calls
}


/** 构造带可控回包通道的 adapter + client（照 rt2-hardening 形态）。 */
function makeAdapter() {
  const interpret = vi.fn()
  const responses: Array<{ id: string; response: unknown }> = []
  const client: PiEventClient = {
    onEvent: (listener) => {
      ;(client as unknown as { listener: (e: unknown) => void }).listener = listener
      return () => undefined
    },
    sendExtensionUiResponse: (id, response) => {
      responses.push({ id, response })
    },
  }
  const adapter = new EventAdapter(SID_RUN_LOG, interpret)
  adapter.attach(client)
  const emit = (event: unknown): void => (client as unknown as { listener: (e: unknown) => void }).listener(event)
  return { adapter, interpret, responses, emit }
}


// ════════════════ 来源: event-adapter-nested-tool-execution.test.ts ════════════════
// ---- 原文件头注释 ----
// 嵌套工具调用产块事件过滤测试（codemode u5 / 设计 D4，live ≡ reload 对齐）。
// 判据来源（pi 1.0.0 dist 实证；非 codemode 专属逻辑——本注释防止未来被误判为
// codemode 专属而错误放行）：工具经 ctx.executeTool() 发起的嵌套调用，其
// tool_execution_start / tool_execution_update / tool_execution_end 事件一律携带
// parentToolCallId（pi dist/core/nested-tool-calls.js 三处 emit 点，嵌套 id 形态
// `${parentToolCallId}/${n}`），且嵌套调用不落独立 transcript 条目
// （pi dist/core/extensions/types.d.ts executeTool 契约「It does not appear in the
// transcript」——仅外层 result message 的 nestedCalls 保留有界记录）。
// 过滤语义 = 与 transcript 派生视图对齐：reload 后嵌套调用只有外层一个
// 工具块，live 期放行 start/end 会各产独立工具块 → 「live ≡ reload」破缺
// （AGENTS.md 关键规则 9 / codemode 设计 §3.3 D4）。
// 本层（runtime event-adapter）表驱动覆盖：
// - 嵌套 start / 嵌套 end → 过滤（零产出）；
// - 嵌套 update → 豁免（照常映射 message.tool_call_update——它是 subagent 翻译层
// 活性信号载体，U-A6 无进展守护刷新通道，丢弃会复发守护误杀）；
// - 非嵌套 start / end / update → 零影响；
// - parentToolCallId 空串按非嵌套放行（'' 属畸形值：误滤顶层块是数据损失，
// 误放行至多多一个重复块，两害取轻）。
// translate 是纯函数（event-adapter.ts 头注释），直接调用断言产出。
// /

const NESTED_PARENT_ID = 'call_outer_1'


/** 构造 tool_execution_start 事件（parentToolCallId 缺省 = 顶层调用）。 */
function startEvent(parentToolCallId?: string): PiEvent {
  return {
    type: 'tool_execution_start',
    toolCallId: parentToolCallId !== undefined ? `${NESTED_PARENT_ID}/1` : 'call_top',
    toolName: 'bash',
    args: { script: 'await tools.read({ path: "a" })' },
    ...(parentToolCallId !== undefined && { parentToolCallId }),
  }
}


/** 构造 tool_execution_end 事件（result 形态对齐 pi AgentToolResult）。 */
function endEvent(parentToolCallId?: string): PiEvent {
  return {
    type: 'tool_execution_end',
    toolCallId: parentToolCallId !== undefined ? `${NESTED_PARENT_ID}/1` : 'call_top',
    toolName: 'bash',
    result: { content: [{ type: 'text', text: 'ok' }], details: null },
    isError: false,
    ...(parentToolCallId !== undefined && { parentToolCallId }),
  }
}


/** 构造 tool_execution_update 事件（嵌套 id 形态对齐 pi nested-tool-calls.js）。 */
function updateEvent(toolCallId: string, parentToolCallId?: string): PiEvent {
  return {
    type: 'tool_execution_update',
    toolCallId,
    toolName: 'bash',
    partialResult: { content: [{ type: 'text', text: 'partial' }], details: null },
    ...(parentToolCallId !== undefined && { parentToolCallId }),
  }
}


/** 行期望：filtered = 零产出；其余 = 产出的判别形态。 */
type RowExpectation =
  | { out: 'filtered' }
  | { out: 'tool-call-start'; toolCallId: string }
  | { out: 'tool-call-end'; toolCallId: string }
  | { out: 'tool-call-update'; toolCallId: string }


const ROWS: Array<{ name: string; event: PiEvent; expected: RowExpectation }> = [
  {
    name: '嵌套 start（parentToolCallId 在场）→ 过滤，零产出',
    event: startEvent(NESTED_PARENT_ID),
    expected: { out: 'filtered' },
  },
  {
    name: '嵌套 end → 过滤，零产出',
    event: endEvent(NESTED_PARENT_ID),
    expected: { out: 'filtered' },
  },
  {
    name: '嵌套 update → 豁免（不产块事件，照常映射 message.tool_call_update）',
    event: updateEvent(`${NESTED_PARENT_ID}/1`, NESTED_PARENT_ID),
    expected: { out: 'tool-call-update', toolCallId: `${NESTED_PARENT_ID}/1` },
  },
  {
    name: '非嵌套 start → 零影响（tool-call-start 照常产出）',
    event: startEvent(),
    expected: { out: 'tool-call-start', toolCallId: 'call_top' },
  },
  {
    name: '非嵌套 end → 零影响（tool-call-end 照常产出）',
    event: endEvent(),
    expected: { out: 'tool-call-end', toolCallId: 'call_top' },
  },
  {
    name: '非嵌套 update → 零影响（message.tool_call_update 照常产出）',
    event: updateEvent('call_top'),
    expected: { out: 'tool-call-update', toolCallId: 'call_top' },
  },
  {
    name: '边界：parentToolCallId 空串按非嵌套放行（畸形值宁放行不误丢顶层块）',
    event: startEvent(''),
    expected: { out: 'tool-call-start', toolCallId: `${NESTED_PARENT_ID}/1` },
  },
]


// ════════════════ 来源: event-adapter-retry-sound.test.ts ════════════════
// ---- 原文件头注释 ----
// [retry-sound] agent_end → message.complete 的 willRetry 透传回归锁。
// 背景：pi 每个 LLM attempt 失败都结束当次 agent loop 并发 agent_end（重试经
// agent.continue() 续跑），且 agent_end 恒带 willRetry（pi-protocol.ts PiAgentEndEvent，
// W6 A-10 探针验证）。此前 handleAgentEnd 丢弃该字段 → 前端把「中间失败」当终态，
// 完成提示音误响（重试成功双响 / 多次重试连响）。本锁保证 payload.willRetry 不再丢失：
// - willRetry=true（pi 将自动重试）→ 前端静音中间失败（useCompletionNotify 门控）；
// - willRetry=false（终态：成功/重试用尽/不可重试错误）→ 前端正常发声；
// - 空 messages 降级路径 → willRetry=false（拿不到 pi 字段，按不重试终态处理）。
// translate 是纯函数（event-adapter.ts 头注释），直接调用断言产出（同
// event-adapter-trace-trigger.test.ts 范式）。
// /

const SID_RETRY = 's-retry-sound'


/**
 * 构造 agent_end 事件：lastMsg 取 messages 末位（与 handleAgentEnd 取法一致）。
 * errorMessage 是 pi 运行时扩展字段（超出 PiAgentEndMessage 声明，event-adapter 经
 * AgentEndRuntimeExtras as 提取）——测试构造同样以扩展形态传入。
 */
function agentEndEvent(
  willRetry: boolean,
  lastMsg: PiAgentEndEvent['messages'][number] & { errorMessage?: string },
): PiAgentEndEvent {
  return { type: 'agent_end', messages: [lastMsg], willRetry } as PiAgentEndEvent
}


/** 从 translate 产物中取 turn-end 的 message.complete 帧（共享单源，只取 payload）。 */
function completeOf(translated: ReturnType<typeof translate>): { payload: Record<string, unknown> } {
  return expectCompleteMessage(translated)
}


// ════════════════ 来源: event-adapter-tool-update.test.ts ════════════════
// ---- 原文件头注释 ----
// handleToolExecutionUpdate 流式输出归一测试（bash-running-stream-output U1）。
// 锁定设计 §6.1 判别式 + §6.4 D4 两分支截断：
// - 三形态分发：content 数组 → output/outputRaw/detail；string → 仅 detail；
// 无 content 数组对象 → detail = 整个对象、无 output。
// - 尾窗截断不变式：截断后原文 ≤ cap 无例外；当 outputRaw 存在时
// output === stripAnsi(outputRaw)（截断在 stripAnsi 之前的原文上做，同源派生）。
// translate 是纯函数（event-adapter.ts 头注释），直接调用断言产出消息。
// /

const CAP = 8 * 1024


/** 构造 tool_execution_update 事件。 */
function toolUpdate(partialResult: unknown): PiEvent {
  return { type: 'tool_execution_update', toolCallId: 'call-1', partialResult } as unknown as PiEvent
}


/** 从 translate 产出中取出唯一 message（payload 收窄为 Record，运行时 guard）。 */
function soleToolMessage(
  events: ReturnType<typeof translate>,
): { type: string; payload: Record<string, unknown> } {
  expect(events).toHaveLength(1)
  const [ev] = events
  if (!ev || ev.kind !== 'message') {
    throw new Error(`expected single message event, got: ${JSON.stringify(ev)}`)
  }
  if (typeof ev.message.payload !== 'object' || ev.message.payload === null) {
    throw new Error(`expected object payload, got: ${JSON.stringify(ev.message.payload)}`)
  }
  return ev.message as { type: string; payload: Record<string, unknown> }
}


// ════════════════ 来源: event-adapter-trace-trigger.test.ts ════════════════
// ---- 原文件头注释 ----
// withTraceTrigger 组合点回归测试（session-trace A33，round3 review S2 / mutation M4）。
// 锁定：message_end / agent_settled / entry_appended 三事件经 translate() 输出
// 同时**含 main 侧 handler 产物（W21 实时 feed / W1 bash flush / W18 派生缓存失效）
// 与** trace-trigger 中间事件（interpreter 调 onTraceSync 做追赶式 since 拉取），
// 且 main 产物在前、trace-trigger 追加在后。[reload-closeout D2] 起 agent_settled
// 在 trace-trigger 之后**再**追加 record-reconcile-trigger（onRecordReconcile 送达
// 水位对账路径，只挂 agent_settled——run 级联结束边界信号）。
// 回归背景：本 PR merge 曾修「两组 DISPATCHER.set 叠加互相覆盖」bug（Map 后写覆盖
// 前写，丢一组产物）。若退回单 handler 覆盖形态（丢 trace-trigger 追加），本文件
// 用例必须红——session-trace.test.ts 只测 interpreter 消费侧（直接喂构造好的
// trace-trigger 事件），adapter 产出侧此前零锚定。
// translate 是纯函数（event-adapter.ts 头注释），直接调用断言产出。

const SID_TRACE = 's-trace-trigger'


// ════════════════ 来源: event-adapter-ttft-anchors.test.ts ════════════════
// ---- 原文件头注释 ----
// EventAdapter TTFT 锚点翻译测试（composer-genstats-ttft U2，设计 §3.2）。
// 锁定：
// - turn_start 移出 NULL_EVENTS → 翻译为 llm-request-start（TTFT 起算锚点，无前端行为）
// - text_start / thinking_start / toolcall_start 三子类型追加 llm-first-output（首输出信号，
// 单点收）；既有行为不变——text/toolcall 原 noop 保留、message.thinking_start 帧行为保留
// - delta / end / error 子类型不产 llm-first-output（否决表 E：无 delta 兜底钩——adapter 是
// 唯一信号源，delta 路径零新增开销）
// translate 是纯函数（event-adapter.ts 头注释），直接调用断言产出消息。
// /

/** 构造 message_update 事件（assistantMessageEvent 子事件形状）。 */
/** 构造 turn_start 事件（wire 无 payload）。 */
function turnStart(): PiTurnStartEvent {
  return { type: 'turn_start' } as unknown as PiTurnStartEvent
}


/** 取产出中的 llm-first-output 个数。 */
function firstOutputCount(events: ReturnType<typeof translate>): number {
  return events.filter((e) => e.kind === 'llm-first-output').length
}


/** 取产出中的 llm-request-start 个数。 */
function requestStartCount(events: ReturnType<typeof translate>): number {
  return events.filter((e) => e.kind === 'llm-request-start').length
}


// ════════════════ 来源: event-adapter-turn-usage-sum.test.ts ════════════════
// ---- 原文件头注释 ----
// [turn-badge-tokens → chat-flow-consistency D3 规则 5] agent_end 翻译的 usage 语义回归锁。
// [HISTORICAL] payload.usage（message.complete 回合级累计，sumTurnUsage 发端）已随
// chat-flow-consistency D3 规则 5 退役：usage/endedAt 由 message_end(assistant) 逐条载荷
// 唯一承担（core apply-entry-convert usageField 消费，live ≡ reload 同一转换函数）——
// message.complete 回合级覆写与发端 payload.usage 死链同批删除（core 消费端 readUsage 与
// 本发端在终态同步 F1-21/F1-26 清理），本文件不再断言 payload.usage。
// 现存断言：turn-end 顶层 inputTokens/totalTokens（context 占用）= 末次调用 totalTokens
// （calculateContextTokens 同源语义，不随多调用累计变化）。
// /

const SID_USAGE = 's-turn-usage-sum'


function assistantMsg(usage: { input: number; output: number; totalTokens: number } | undefined) {
  return { role: 'assistant', content: [], stopReason: 'stop', ...(usage ? { usage } : {}) }
}


function agentEnd(messages: unknown[], willRetry = false): PiAgentEndEvent {
  return { type: 'agent_end', messages, willRetry } as unknown as PiAgentEndEvent
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('event-adapter', () => {
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('event-adapter', () => {
describe('EventAdapter delta contentIndex 透传（wave:perf-w07 微项 1）', () => {
  it('W07-5: thinking_delta 透传 contentIndex（对齐 text_delta 契约）', () => {
    const msg = soleMessage(
      translate(messageUpdate({ type: 'thinking_delta', delta: '思考中', contentIndex: 2 }), 's1'),
    )
    expect(msg.type).toBe('message.thinking_delta')
    expect(msg.payload).toEqual({ sessionId: 's1', delta: '思考中', contentIndex: 2 })
  })

  it('W07-5b: thinking_delta 无 contentIndex 时省略字段（向后兼容旧 pi）', () => {
    const msg = soleMessage(translate(messageUpdate({ type: 'thinking_delta', delta: 'x' }), 's1'))
    expect(msg.payload).toEqual({ sessionId: 's1', delta: 'x' })
  })

  it('W07-5c: text_delta 对照组——既有 contentIndex 透传不回归', () => {
    const msg = soleMessage(
      translate(messageUpdate({ type: 'text_delta', delta: 'hi', contentIndex: 0 }), 's1'),
    )
    expect(msg.type).toBe('message.text_delta')
    expect(msg.payload).toEqual({ sessionId: 's1', delta: 'hi', contentIndex: 0 })
  })

  // [HISTORICAL] W07-5d「translate 纯函数同输入同输出」用例已删（2026-09 测试舰队审查 r2-22）：
  // 对任意纯函数恒真，不锁任何 delta 特有行为；纯函数性由全文件 toEqual 精确断言隐式承担。
})
afterEach(() => {
  setLogReportSink(null)
})
describe('translate 检查分支（marker 帧恒零产出）', () => {
  it('运行日志 marker 帧零产出（不进任何前端广播）', () => {
    const events = translate(
      selectEvent({ title: SUBAGENT_LOG_MARKER, options: [JSON.stringify(validReport())] }) as unknown as Parameters<typeof translate>[0],
      SID_RUN_LOG,
    )
    expect(events).toHaveLength(0)
  })
})
describe('零翻译事件仍触发 interpret', () => {
  it('bash_execution_update 零产出也调用 interpret([])，保证尾读 tick 执行', () => {
    const { interpret, emit } = makeAdapter()
    emit({ type: 'bash_execution_update', toolCallId: 'bash-1', output: 'partial' })
    expect(interpret).toHaveBeenCalledTimes(1)
    expect(interpret).toHaveBeenCalledWith([])
  })
})
describe('attach 旁路（路由 + 生效回执）', () => {
  it('合法报告 → sink 以连接 sessionId 路由 → 回 LOG_REPORT_ACK（D7 生效回执）', () => {
    const calls = makeSink(true)
    const { interpret, responses, emit } = makeAdapter()

    emit(reportFrame(validReport()))

    expect(calls).toHaveLength(1)
    expect(calls[0]!.sessionId).toBe(SID_RUN_LOG)
    expect(calls[0]!.report.domain).toBe('run')
    expect(calls[0]!.report.fileKey).toBe('wf-1')
    expect(responses).toEqual([{ id: 'req-1', response: LOG_REPORT_ACK }])
    expect(interpret).not.toHaveBeenCalled() // marker 帧不进翻译/编排
  })

  it('sink 拒绝（派生视图未就绪返回 false）→ 帧消费但不 ack（写侧按 D5 失败折叠）', () => {
    makeSink(false)
    const { responses, emit } = makeAdapter()

    emit(reportFrame(validReport()))
    expect(responses).toHaveLength(0)
  })

  it('sink 未注册 → 帧消费但不 ack、不抛', () => {
    setLogReportSink(null)
    const { responses, emit, interpret } = makeAdapter()

    expect(() => emit(reportFrame(validReport()))).not.toThrow()
    expect(responses).toHaveLength(0)
    expect(interpret).not.toHaveBeenCalled()
  })

  it('workflow-next 域：应用成功回 LOG_REPORT_ACK，丢弃/未应用（services 缺失）回非成功 LOG_REPORT_NACK 且不悬挂', () => {
    const oldDomainCalls = makeSink(true)
    const { responses, emit } = makeAdapter()
    const wfRunId = 'wf-1b3dfa01-9c31-4e5f-8e6b-6a2f4d5c7a01'
    const wfFrame = (id: string) => reportFrame({
      domain: 'workflow-next',
      fileKey: wfRunId,
      events: [],
      sessionId: SID_RUN_LOG,
      emittedAt: 42,
    }, id)

    try {
      // 1. services 未装配 → routeLogReport false → 回 LOG_REPORT_NACK（非 LOG_REPORT_ACK）
      setWorkflowNextServices(null)
      emit(wfFrame('req-nack'))
      expect(responses).toHaveLength(1)
      expect(responses[0]).toEqual({ id: 'req-nack', response: LOG_REPORT_NACK })
      expect(responses[0]!.response).not.toBe(LOG_REPORT_ACK)

      // 2. 装配后（events 空批次合法 → 应用成功）→ 回 LOG_REPORT_ACK
      setWorkflowNextServices({
        projection: { applyEvent: () => true } as never,
        queries: {} as never,
        control: {} as never,
        publish: vi.fn(),
      })
      emit(wfFrame('req-ack'))
      expect(responses[1]).toEqual({ id: 'req-ack', response: LOG_REPORT_ACK })
      expect(oldDomainCalls).toHaveLength(0) // workflow-next 域未应用也不落旧域 sink
    } finally {
      setWorkflowNextServices(null)
      setLogReportSink(null)
    }
  })
})
describe('坏载荷防御（不抛不 ack 不进翻译）', () => {
  it('非 JSON payload → 消费（返回即吞掉）但不 ack', () => {
    makeSink(true)
    const { responses, emit } = makeAdapter()

    emit(selectEvent({ title: SUBAGENT_LOG_MARKER, options: ['not-json'] }))
    expect(responses).toHaveLength(0)
  })

  it('形状非法（domain 词表外 / events 缺失）→ 消费但不 ack', () => {
    makeSink(true)
    const { responses, emit } = makeAdapter()

    emit(selectEvent({ title: SUBAGENT_LOG_MARKER, options: [JSON.stringify({ domain: 'bogus', fileKey: 'x', events: [], emittedAt: 1 })] }))
    emit(selectEvent({ title: SUBAGENT_LOG_MARKER, options: [JSON.stringify({ domain: 'run', fileKey: 'wf-1', emittedAt: 1 })] }))
    expect(responses).toHaveLength(0)
  })

  it('sessionId 缺席 → 无法归属，整帧丢弃（消费但不 ack，不路由）', () => {
    const calls = makeSink(true)
    const { responses, emit } = makeAdapter()

    const frame = validReport()
    delete (frame as { sessionId?: string }).sessionId
    emit(reportFrame(frame))
    expect(calls).toHaveLength(0)
    expect(responses).toHaveLength(0)
  })
})
describe('旁路不干扰事件流', () => {
  it('marker 帧后的普通事件照常 interpret（隔离边界内零传染）', () => {
    makeSink(true)
    const { interpret, emit } = makeAdapter()

    emit(reportFrame(validReport()))
    emit({ type: 'agent_start' })

    expect(interpret).toHaveBeenCalledTimes(1)
  })
})
describe('嵌套工具调用产块事件过滤（codemode u5 / D4，表驱动）', () => {
  for (const row of ROWS) {
    it(row.name, () => {
      const events = translate(row.event, 's1')
      if (row.expected.out === 'filtered') {
        expect(events).toEqual([])
        return
      }
      expect(events).toHaveLength(1)
      const ev = events[0]
      switch (row.expected.out) {
        case 'tool-call-start':
          expect(ev?.kind).toBe('tool-call-start')
          expect(ev?.kind === 'tool-call-start' && ev.toolCallId).toBe(row.expected.toolCallId)
          break
        case 'tool-call-end':
          expect(ev?.kind).toBe('tool-call-end')
          expect(ev?.kind === 'tool-call-end' && ev.toolCallId).toBe(row.expected.toolCallId)
          break
        case 'tool-call-update':
          expect(ev?.kind).toBe('message')
          if (ev?.kind === 'message') {
            expect(ev.message.type).toBe('message.tool_call_update')
            expect((ev.message.payload as Record<string, unknown>).toolCallId).toBe(row.expected.toolCallId)
          }
          break
      }
    })
  }

  it('混合序列：外层产块与嵌套过滤逐事件独立——外层两块照常、嵌套零产出', () => {
    const events = [
      ...translate(startEvent(), 's1'),
      ...translate(startEvent(NESTED_PARENT_ID), 's1'),
      ...translate(endEvent(NESTED_PARENT_ID), 's1'),
      ...translate(endEvent(), 's1'),
    ]
    expect(events.map((e) => e.kind)).toEqual(['tool-call-start', 'tool-call-end'])
  })
})
describe('[retry-sound] agent_end willRetry 透传 message.complete payload', () => {
  it('中间失败：willRetry=true + stopReason=error → payload.willRetry=true 透传', () => {
    const message = completeOf(
      translate(
        agentEndEvent(true, {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
          errorMessage: 'Provider 500',
        }),
        SID_RETRY,
      ),
    )
    expect(message.payload.stopReason).toBe('error')
    expect(message.payload.willRetry).toBe(true)
    expect(message.payload.errorMessage).toBe('Provider 500')
  })

  it('重试用尽终态：willRetry=false + stopReason=error → payload.willRetry=false', () => {
    const message = completeOf(
      translate(
        agentEndEvent(false, {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
          errorMessage: 'Provider 500',
        }),
        SID_RETRY,
      ),
    )
    expect(message.payload.stopReason).toBe('error')
    expect(message.payload.willRetry).toBe(false)
  })

  it('成功终态：willRetry=false + stopReason=stop → payload.willRetry=false', () => {
    const message = completeOf(
      translate(
        agentEndEvent(false, {
          role: 'assistant',
          content: [{ type: 'text', text: 'done' }],
          stopReason: 'stop',
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
        }),
        SID_RETRY,
      ),
    )
    expect(message.payload.stopReason).toBe('end_turn')
    expect(message.payload.willRetry).toBe(false)
  })

  it('空 messages 降级路径 → payload.willRetry=false（按不重试终态处理）', () => {
    const message = completeOf(
      translate({ type: 'agent_end', messages: [], willRetry: false } as unknown as PiAgentEndEvent, SID_RETRY),
    )
    expect(message.payload.stopReason).toBe('error')
    expect(message.payload.willRetry).toBe(false)
  })
})

// U3/AX5 出站映射（凭据缺失）在 agent_end errorMessage 出口的接线：流前 throw（pi
// resolveModel 凭据拦截，agg-error-presentation 剧本真机形态）不经 message_update 子
// 事件、无 stream_error 帧——该形态唯一到达对话流错误呈现的通路就是本出口的
// message.complete errorMessage，映射必须在此出口生效（stream_error 出口覆盖不到）。
describe('agent_end errorMessage 凭据缺失结构化映射（虚拟路由 routed to 形态）', () => {
  const ROUTED_CREDENTIAL_ERROR =
    'Virtual model aggregation/agg-err-route routed to mockllm/ep-cred-a, which has no credentials.'

  it('凭据缺失文本 → payload.errorMessage 替换为结构化呈现（端点名 + 恢复指引）', () => {
    const message = completeOf(
      translate(
        agentEndEvent(false, {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
          errorMessage: ROUTED_CREDENTIAL_ERROR,
        }),
        SID_RETRY,
      ),
    )
    expect(message.payload.stopReason).toBe('error')
    expect(message.payload.errorMessage).toContain('mockllm/ep-cred-a')
    expect(message.payload.errorMessage).toContain('设置页')
    expect(message.payload.errorMessage).not.toContain('routed to')
  })

  it('非凭据缺失错误文本原样透传（映射不吞厂商失败形态）', () => {
    const message = completeOf(
      translate(
        agentEndEvent(false, {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
          errorMessage: 'Provider 500',
        }),
        SID_RETRY,
      ),
    )
    expect(message.payload.errorMessage).toBe('Provider 500')
  })
})
describe('handleToolExecutionUpdate 三形态分发（判别式）', () => {
  it('content 数组形态 → detail=details + output + outputRaw（含 ANSI）', () => {
    const partialResult = {
      content: [{ type: 'text', text: '\x1b[32mstep-1\x1b[0m\nstep-2' }],
      details: { truncation: { originalLength: 100 } },
    }
    const msg = soleToolMessage(translate(toolUpdate(partialResult), 's1'))
    expect(msg.type).toBe('message.tool_call_update')
    expect(msg.payload.detail).toEqual({ truncation: { originalLength: 100 } })
    expect(msg.payload.output).toBe('step-1\nstep-2')
    expect(msg.payload.outputRaw).toBe('\x1b[32mstep-1\x1b[0m\nstep-2')
  })

  it('string 形态 → 仅 detail 原样，无 output/outputRaw', () => {
    const msg = soleToolMessage(translate(toolUpdate('running 42%'), 's1'))
    expect(msg.payload).toEqual({ sessionId: 's1', toolCallId: 'call-1', detail: 'running 42%' })
  })

  it('无 content 数组对象形态 → detail = 整个对象，无 output', () => {
    const partialResult = { progress: 0.5, label: 'half' }
    const msg = soleToolMessage(translate(toolUpdate(partialResult), 's1'))
    expect(msg.payload).toEqual({ sessionId: 's1', toolCallId: 'call-1', detail: partialResult })
  })

  it('content 空数组（pi bash 首帧）→ output 为显式空串也下发', () => {
    const partialResult = { content: [] }
    const msg = soleToolMessage(translate(toolUpdate(partialResult), 's1'))
    expect(msg.payload.detail).toEqual({ content: [] }) // 无 details → fallback 整对象
    expect(msg.payload.output).toBe('')
    expect('outputRaw' in msg.payload).toBe(false)
  })
})
describe('D4 尾窗截断两分支', () => {
  it('换行锚分支：超 cap 且截断点后有换行 → 尾窗从首个换行起整行保留', () => {
    const line = 'x'.repeat(100) + '\n'
    const rawText = line.repeat(200) // 20200 chars > cap
    const msg = soleToolMessage(
      translate(toolUpdate({ content: [{ type: 'text', text: rawText }] }), 's1'),
    )
    const output = msg.payload.output as string
    expect(output.length).toBeLessThanOrEqual(CAP)
    expect(output.length).toBeGreaterThan(CAP - 300) // 丢掉的只是不足一行的头部
    expect(rawText.endsWith(output)).toBe(true) // 尾窗 = 原文后缀
    expect(output.startsWith('x')).toBe(true) // 不劈行
  })

  it('硬切分支：无换行单行 → 恰好 cap 尾窗', () => {
    const rawText = 'a'.repeat(2_000_000)
    const msg = soleToolMessage(
      translate(toolUpdate({ content: [{ type: 'text', text: rawText }] }), 's1'),
    )
    expect(msg.payload.output).toBe(rawText.slice(-CAP))
  })

  it('硬切分支：截断点劈开代理对 → 码点边界回退（尾窗首字符是完整码点）', () => {
    // 截断点 = len - cap。构造 emoji 区横跨截断点且截断点落在低代理上（奇数下标）：
    // len = 1000 + 8187 = 9187，cut = 995 < 1000（emoji 区内，奇数 → 孤儿低代理）
    const rawText = '😀'.repeat(500) + 'b'.repeat(8187)
    const msg = soleToolMessage(
      translate(toolUpdate({ content: [{ type: 'text', text: rawText }] }), 's1'),
    )
    const output = msg.payload.output as string
    expect(output.length).toBe(CAP - 1) // 孤儿低代理被跳过
    // 尾窗首码元不是孤儿低代理（不劈开代理对）
    const first = output.charCodeAt(0)
    expect(first >= 0xdc00 && first <= 0xdfff).toBe(false)
    expect(rawText.endsWith(output)).toBe(true)
  })

  it('硬切分支：截断点落在 CSI 序列中段 → ANSI 残片推进到终止字节之后', () => {
    // 构造：无换行长文本，一个参数超长的 CSI 序列（中段全 ';' = 0x3B < 0x40 非终止字节）横跨截断点。
    // len = 100 + 502 + 8092 = 8694，cut = 502 ∈ CSI 区 [100, 602)
    const csi = '\x1b[' + ';'.repeat(500) + 'm'
    const rawText = 'c'.repeat(100) + csi + '\x1b[31mRED\x1b[0m' + 'q'.repeat(8080)
    const msg = soleToolMessage(
      translate(toolUpdate({ content: [{ type: 'text', text: rawText }] }), 's1'),
    )
    const output = msg.payload.output as string
    expect(output.length).toBeLessThanOrEqual(CAP)
    // 尾窗从残缺 CSI 终止字节 'm' 之后起步：不含半截序列，以 RED 开头
    expect(output.startsWith('RED')).toBe(true)
    // 同源派生不变式（outputRaw 存在时）
    const outputRaw = msg.payload.outputRaw as string
    expect(output).toBe(stripAnsi(outputRaw))
    expect(outputRaw.endsWith('RED\x1b[0m' + 'q'.repeat(8080))).toBe(true)
  })

  it('不变式：任意形态下 output 存在时截断后原文 ≤ cap，且 outputRaw 存在时 output === stripAnsi(outputRaw)', () => {
    const cases = [
      '\n'.repeat(50_000),
      'z'.repeat(50_000),
      '\x1b[32mg\x1b[0m'.repeat(10_000) + 'x'.repeat(9_000),
      '😀'.repeat(6_000),
    ]
    for (const rawText of cases) {
      const msg = soleToolMessage(
        translate(toolUpdate({ content: [{ type: 'text', text: rawText }] }), 's1'),
      )
      const output = msg.payload.output as string
      const outputRaw = msg.payload.outputRaw as string | undefined
      const rawSource = outputRaw ?? output
      expect(rawSource.length).toBeLessThanOrEqual(CAP)
      if (outputRaw !== undefined) {
        expect(output).toBe(stripAnsi(outputRaw))
      }
      expect(rawText.endsWith(rawSource)).toBe(true) // 尾部保留语义
    }
  })
})
describe('withTraceTrigger 组合注册不互相覆盖（session-trace A33 回归锁）', () => {
  it('组合注册不互相覆盖：三事件输出 main handler + trace-trigger（agent_settled 另追加 record-reconcile-trigger）', () => {
    // message_end：main = W21 实时 feed（message.message_end entry 帧）
    const messageEnd = translate(
      {
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], timestamp: 1755700000000 },
      } as unknown as PiMessageEndEvent,
      SID_TRACE,
    )
    expect(messageEnd).toHaveLength(2)
    expect(messageEnd[0]).toMatchObject({
      kind: 'message',
      message: {
        type: 'message.message_end',
        payload: {
          sessionId: SID_TRACE,
          entry: { type: 'message', message: { role: 'assistant' } },
        },
      },
    })
    expect(messageEnd[1]).toEqual({ kind: 'trace-trigger', trigger: 'message_end' })

    // agent_settled：main = W1 bash flush 信号（agent-settled 中间事件）+ trace-trigger
    // + record-reconcile-trigger（[reload-closeout D2] 送达水位对账路径第三层组合，只挂
    // agent_settled——run 级联结束边界信号）
    const settled = translate({ type: 'agent_settled' } as PiAgentSettledEvent, SID_TRACE)
    expect(settled).toEqual([
      { kind: 'agent-settled' },
      { kind: 'trace-trigger', trigger: 'agent_settled' },
      { kind: 'record-reconcile-trigger' },
    ])

    // entry_appended：main = W18 派生缓存失效（record-entry-appended）；entry 本体由尾读
    // 确认承载（文件行直通），适配层只产失效信号（filelog-retire 退役 chat-log-entry 记录事件）
    const appended = translate(
      { type: 'entry_appended', entry: { type: 'custom', customType: 'subagent-record' } } as unknown as PiEntryAppendedEvent,
      SID_TRACE,
    )
    expect(appended).toEqual([
      { kind: 'record-entry-appended', customType: 'subagent-record' },
      { kind: 'trace-trigger', trigger: 'entry_appended' },
    ])
  })

    // [auto-retry-aggregate 方案 A] pi 1.8.0 auto-retry 对 context_edit entry 发射
    // entry_appended：产出无 ordinal 的 entry 直通转发帧（legacy 非 filelog 投影分区消费；
    // filelog 模式该 entry 已由尾读确认帧承载），trace-trigger 照常追加
    const ceAppended = translate(
      {
        type: 'entry_appended',
        entry: { type: 'context_edit', id: 'ce-1', parentId: null, targetId: 'E1', replacement: null },
      } as unknown as PiEntryAppendedEvent,
      SID_TRACE,
    )
    expect(ceAppended).toEqual([
      {
        kind: 'message',
        message: {
          type: 'message.entry_appended',
          payload: {
            sessionId: SID_TRACE,
            entryId: 'ce-1',
            entry: { type: 'context_edit', id: 'ce-1', parentId: null, targetId: 'E1', replacement: null },
          },
        },
      },
      { kind: 'trace-trigger', trigger: 'entry_appended' },
    ])

  it('trace 路径独立于 main 路径：entry_appended 非子代理 customType 时 main 产出失效事件，trace-trigger 仍追加在后', () => {
    // 放宽（D5「失效转发的三段链路」①）：任何 custom entry 均产出失效信号，
    // 「避免无关 entry 触发拉取」由派发层订阅者存在性守住（原三字面量过滤删除）。
    // 组合语义不变：main 路径产失效事件不拖累 trace 路径——trace 视图仍需感知
    // extension appendEntry 触发追赶拉取；main 产物在前、trace-trigger 追加在后。
    const events = translate(
      { type: 'entry_appended', entry: { type: 'custom', customType: 'demo:other' } } as unknown as PiEntryAppendedEvent,
      SID_TRACE,
    )
    expect(events).toEqual([
      { kind: 'record-entry-appended', customType: 'demo:other' },
      { kind: 'trace-trigger', trigger: 'entry_appended' },
    ])
  })

  it('放宽：非子代理 customType（如 pi-scheduler:task）产出失效事件且 customType 正确透传', () => {
    const events = translate(
      { type: 'entry_appended', entry: { type: 'custom', customType: 'pi-scheduler:task' } } as unknown as PiEntryAppendedEvent,
      SID_TRACE,
    )
    expect(events[0]).toEqual({ kind: 'record-entry-appended', customType: 'pi-scheduler:task' })
  })

  it('放宽边界：customType 非 string（extension 第三方脏数据）→ main 走 noop，trace-trigger 仍追加', () => {
    const events = translate(
      { type: 'entry_appended', entry: { type: 'custom', customType: 42 } } as unknown as PiEntryAppendedEvent,
      SID_TRACE,
    )
    // customType 非 string = 第三方脏数据：不产失效信号（W18 收窄保留）；
    // entry 本体经尾读确认进投影（文件行直通），适配层不再产记录事件（noop 占位保留）
    expect(events).toEqual([
      { kind: 'noop' },
      { kind: 'trace-trigger', trigger: 'entry_appended' },
    ])
  })

  it('非触发事件不追加 trace-trigger（组合点只注册三事件，检查不扩大）', () => {
    const events = translate(
      {
        type: 'message_end',
        message: { role: 'user', content: 'hi' },
      } as unknown as PiEvent,
      SID_TRACE,
    )
    expect(events).toHaveLength(2)
    // message_end 恒触发；换一个非触发事件对照（status）
    const status = translate({ type: 'status', status: 'busy' } as unknown as PiEvent, SID_TRACE)
    expect(status.every((e) => e.kind !== 'trace-trigger')).toBe(true)
  })

  it('entry_appended 对 workflow-record 同样双产物（W18 两类派生缓存）', () => {
    const events = translate(
      { type: 'entry_appended', entry: { type: 'custom', customType: 'workflow-record' } } as unknown as PiEntryAppendedEvent,
      SID_TRACE,
    )
    expect(events).toEqual([
      { kind: 'record-entry-appended', customType: 'workflow-record' },
      { kind: 'trace-trigger', trigger: 'entry_appended' },
    ])
  })

  it('entry_appended 对 plan-state 同样双产物（plan 模式重设计 D1① 白名单第三员）', () => {
    const events = translate(
      { type: 'entry_appended', entry: { type: 'custom', customType: 'plan-state' } } as unknown as PiEntryAppendedEvent,
      SID_TRACE,
    )
    expect(events).toEqual([
      { kind: 'record-entry-appended', customType: 'plan-state' },
      { kind: 'trace-trigger', trigger: 'entry_appended' },
    ])
  })
})
describe('EventAdapter TTFT 锚点翻译（composer-genstats-ttft U2）', () => {
  it('T1: turn_start → 恰一个 llm-request-start（sessionId 归属，无其他产出）', () => {
    const events = translate(turnStart(), 's1')
    expect(events).toEqual([{ kind: 'llm-request-start', sessionId: 's1' }])
    expect(requestStartCount(events)).toBe(1)
  })

  it('T2: text_start → noop 保留 + 追加 llm-first-output（原 noop 行为不变，仅追加）', () => {
    const events = translate(messageUpdate({ type: 'text_start', contentIndex: 0 }), 's1')
    expect(events).toEqual([
      { kind: 'noop' },
      { kind: 'llm-first-output', sessionId: 's1' },
    ])
  })

  it('T3: toolcall_start → noop 保留 + 追加 llm-first-output（纯 tool_call 响应的唯一首输出子类型）', () => {
    const events = translate(messageUpdate({ type: 'toolcall_start', contentIndex: 3 }), 's1')
    expect(events).toEqual([
      { kind: 'noop' },
      { kind: 'llm-first-output', sessionId: 's1' },
    ])
  })

  it('T4: thinking_start → message.thinking_start 帧行为不变（含 contentIndex 透传）+ 追加 llm-first-output', () => {
    const events = translate(messageUpdate({ type: 'thinking_start', contentIndex: 2 }), 's1')
    expect(events).toEqual([
      {
        kind: 'message',
        message: {
          type: 'message.thinking_start',
          payload: { sessionId: 's1', contentIndex: 2 },
        },
      },
      { kind: 'llm-first-output', sessionId: 's1' },
    ])
  })

  it('T4b: thinking_start 无 contentIndex → payload 省略字段（既有形态不变）', () => {
    const events = translate(messageUpdate({ type: 'thinking_start' }), 's1')
    expect(events[0]).toEqual({
      kind: 'message',
      message: { type: 'message.thinking_start', payload: { sessionId: 's1' } },
    })
    expect(firstOutputCount(events)).toBe(1)
  })

  it('E1 否决表 E 钉：delta 子类型不产 llm-first-output（text/thinking/toolcall delta 零新增）', () => {
    expect(firstOutputCount(translate(messageUpdate({ type: 'text_delta', delta: 'hi' }), 's1'))).toBe(0)
    expect(firstOutputCount(translate(messageUpdate({ type: 'thinking_delta', delta: '思考' }), 's1'))).toBe(0)
    expect(firstOutputCount(translate(messageUpdate({ type: 'toolcall_delta', delta: '{"a"' }), 's1'))).toBe(0)
  })

  it('E2: end 子类型不产 llm-first-output（text_end / thinking_end / toolcall_end）', () => {
    expect(firstOutputCount(translate(messageUpdate({ type: 'text_end' }), 's1'))).toBe(0)
    expect(firstOutputCount(translate(messageUpdate({ type: 'thinking_end' }), 's1'))).toBe(0)
    // toolcall_end 既有产 tool-call-index 顺序锚点行为不变，无 first-output
    const events = translate(
      messageUpdate({ type: 'toolcall_end', contentIndex: 1, toolCall: { id: 'tc-1' } }),
      's1',
    )
    expect(events).toEqual([{ kind: 'tool-call-index', toolCallId: 'tc-1', contentIndex: 1 }])
  })

  it('E3: error 子类型产 message.stream_error 不产 llm-first-output（错误流非输出信号）', () => {
    // wire 真实字段 = {reason, error:{errorMessage}}（PiErrorSubEvent，dev RT-2#2 修复后的读取路径）
    const events = translate(messageUpdate({ type: 'error', reason: 'error', error: { errorMessage: 'boom' } }), 's1')
    // [chat-log T-b2] stream-error 提示行记录化双发：message.stream_error 帧（错误气泡呈现）
    // + message.notice{kind:'stream-error'} 记录帧（该事实的日志载体，重同步可达）
    expect(events).toHaveLength(2)
    expect(events[0]).toEqual({
      kind: 'message',
      message: { type: 'message.stream_error', payload: { sessionId: 's1', content: 'boom', kind: 'error' } },
    })
    expect(events[1]!.kind).toBe('message')
    expect((events[1] as { message: { type: string; payload: Record<string, unknown> } }).message.type).toBe('message.notice')
    expect((events[1] as { message: { payload: Record<string, unknown> } }).message.payload).toMatchObject({
      sessionId: 's1', kind: 'stream-error', text: 'boom',
    })
  })

  it('E4 回归：message_update 子事件缺 assistantMessageEvent 仍 noop（防御分支不变）', () => {
    const events = translate({ type: 'message_update' } as unknown as PiMessageUpdateEvent, 's1')
    expect(events).toEqual([{ kind: 'noop' }])
    expect(firstOutputCount(events)).toBe(0)
  })
})
describe('[turn-badge-tokens] agent_end turn-end context 占用（payload.usage 发端已退役）', () => {
  it('turn-end 顶层 inputTokens/totalTokens（context 占用）仍 = 末次调用 totalTokens，不随累计变化', () => {
    const turnEnd = translate(
      agentEnd([
        assistantMsg({ input: 400, output: 500, totalTokens: 900 }),
        assistantMsg({ input: 50, output: 30, totalTokens: 80 }),
      ]),
      SID_USAGE,
    ).find((e) => e.kind === 'turn-end') as { inputTokens?: number; totalTokens?: number }
    expect(turnEnd.inputTokens).toBe(80)
    expect(turnEnd.totalTokens).toBe(80)
  })

  it('message.complete payload 不再携带 usage（D3 规则 5 逐条载荷唯一承担）', () => {
    const payload = translate(
      agentEnd([assistantMsg({ input: 400, output: 500, totalTokens: 900 })]),
      SID_USAGE,
    ).find((e) => e.kind === 'turn-end') as { message?: { payload?: Record<string, unknown> } }
    expect(payload.message?.payload?.usage).toBeUndefined()
  })
})
});

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('event-adapter-detach', () => {
describe('EventAdapter.detach 转调 onDetach（销毁收尾契约）', () => {
  it('attach 后 detach：unsub 与 onDetach 各被调 1 次', () => {
    const onDetach = vi.fn()
    const adapter = new EventAdapter('sid-1', vi.fn(), undefined, onDetach)
    const unsub = vi.fn()
    adapter.attach({ onEvent: () => unsub })
    adapter.detach()
    expect(unsub).toHaveBeenCalledTimes(1)
    expect(onDetach).toHaveBeenCalledTimes(1)
  })

  it('未 attach 直接 detach：onDetach 仍被转调 1 次（收尾不依赖 attach 前置）', () => {
    const onDetach = vi.fn()
    const adapter = new EventAdapter('sid-1', vi.fn(), undefined, onDetach)
    adapter.detach()
    expect(onDetach).toHaveBeenCalledTimes(1)
  })
})
});
});

// ======================================================================
// ← session-entry-mapper.test.ts
// ======================================================================

// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← a.test.ts
// ======================================================================

// ── factories ──────────────────────────────────────────────────────

function msgEntry(id: string, role: 'user' | 'assistant' = 'user', text = `msg-${id}`): PiSessionMessageEntry {
  const historyMsg: PiHistoryMessage = {
    role,
    content: [{ type: 'text', text }],
    timestamp: 1000,
  }
  return { type: 'message', id, parentId: null, timestamp: '2026-01-01T00:00:00Z', message: historyMsg }
}


function compactionEntry(id: string, summary = `compact-${id}`, tokensBefore = 5000): PiSessionCompactionEntry {
  return { type: 'compaction', id, parentId: null, timestamp: '2026-01-01T00:00:00Z', summary, firstKeptEntryId: 'k1', tokensBefore }
}


function branchSummaryEntry(id: string, fromId = 'f1', summary = `branch-${id}`): PiSessionBranchSummaryEntry {
  return { type: 'branch_summary', id, parentId: null, timestamp: '2026-01-01T00:00:00Z', fromId, summary }
}


function customMessageEntry(
  id: string,
  customType: string,
  opts: { content?: string; display?: boolean; details?: Record<string, unknown> } = {},
): PiSessionCustomMessageEntry {
  return {
    type: 'custom_message',
    id,
    parentId: null,
    timestamp: '2026-01-01T00:00:00Z',
    customType,
    content: opts.content ?? `content-${id}`,
    ...(opts.display !== undefined && { display: opts.display }),
    ...(opts.details !== undefined && { details: opts.details }),
  }
}


function customEntry(id: string, customType: string, data: unknown): PiSessionCustomEntry {
  return { type: 'custom', id, parentId: null, timestamp: '2026-01-01T00:00:00Z', customType, data }
}


function labelEntry(id: string): PiSessionLabelEntry {
  return { type: 'label', id, parentId: null, timestamp: '2026-01-01T00:00:00Z', label: 'bookmark', targetId: 't1' }
}


// ======================================================================
// ← b.test.ts
// ======================================================================

/** 最小 message entry 构造（判定只读 type/message.role/content[].type） */
function msgEntry_m2(role: 'user' | 'assistant' | 'toolResult' | 'system', content: Array<Record<string, unknown>> = []): PiSessionEntry {
  return {
    type: 'message',
    id: `e-${Math.random().toString(36).slice(2, 8)}`,
    parentId: null,
    timestamp: '2026-10-24T00:00:00.000Z',
    message: { role, content, timestamp: 0 },
  } as unknown as PiSessionEntry
}


/** 非回合 entry（custom entry，taiji.client-msg-id 映射形态） */
function customEntry_m2(): PiSessionEntry {
  return {
    type: 'custom',
    id: `c-${Math.random().toString(36).slice(2, 8)}`,
    parentId: null,
    timestamp: '2026-10-24T00:00:00.000Z',
    customType: 'taiji.client-msg-id',
    data: { clientUuid: 'u1', userEntryId: 'e1' },
  } as unknown as PiSessionEntry
}


const assistantText = () => msgEntry_m2('assistant', [{ type: 'text', text: '终稿回复' }])


const assistantToolCall = () => msgEntry_m2('assistant', [
  { type: 'toolCall', id: 'tc1', name: 'read_file', arguments: {} },
])


const toolResult = () => msgEntry_m2('toolResult', [{ type: 'text', text: '工具输出' }])

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-entry-mapper', () => {
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-entry-mapper', () => {
// ── TC1：四类 entry 映射 + custom 分流 + label 跳过 ─────────────────

describe('TC1 四类 entry 映射 + custom 分流', () => {
  it('message/compaction/branch_summary/custom_message 进 messages（顺序保持）；custom 进 customDataEntries；label 跳过', () => {
    const entries: PiSessionEntry[] = [
      msgEntry('e1'),
      compactionEntry('e2'),
      customEntry('e3', 'taiji.client-msg-id', { clientUuid: 'u1' }),
      customMessageEntry('e4', 'status-bar'),
      branchSummaryEntry('e5'),
      labelEntry('e6'), // 应被跳过
    ]

    const { messages, customDataEntries } = mapSessionEntries(entries)

    // messages 含 4 条伪消息（label 跳过、custom 分流，不计入 messages）
    expect(messages).toHaveLength(4)
    // 顺序保持：message → compaction → custom_message → branch_summary
    expect((messages[0] as PiHistoryMessage).role).toBe('user')
    expect((messages[0] as { content: unknown[] }).content[0]).toMatchObject({ type: 'text', text: 'msg-e1' })
    expect((messages[1] as { role: string }).role).toBe('compactionSummary')
    expect((messages[2] as { role: string }).role).toBe('custom')
    expect((messages[3] as { role: string }).role).toBe('branchSummary')

    // custom 进 customDataEntries（不进 messages）
    expect(customDataEntries).toHaveLength(1)
    expect(customDataEntries[0].customType).toBe('taiji.client-msg-id')
    expect(customDataEntries[0].data).toEqual({ clientUuid: 'u1' })
  })

  it('message 透传 message 体（引用相等，不注入 __entryId）', () => {
    const entry = msgEntry('e1', 'assistant', 'hello')
    const { messages } = mapSessionEntries([entry])
    // 透传 = 直接传 message 体引用（浅拷贝不必要，消费侧只读）
    expect(messages[0]).toBe(entry.message)
    // 不注入 __entryId（M1 改用平行 entryIds）
    expect('__entryId' in (messages[0] as object)).toBe(false)
  })

  it('compaction → { role, summary, tokensBefore, timestamp }', () => {
    const { messages } = mapSessionEntries([compactionEntry('e1', '摘要', 9999)])
    const m = messages[0] as { role: string; summary: string; tokensBefore: number; timestamp: number }
    expect(m).toMatchObject({ role: 'compactionSummary', summary: '摘要', tokensBefore: 9999 })
    expect(typeof m.timestamp).toBe('number')
  })

  it('branch_summary → { role, summary, fromId, timestamp }', () => {
    const { messages } = mapSessionEntries([branchSummaryEntry('e1', 'fromX', '分支摘要')])
    const m = messages[0] as { role: string; summary: string; fromId: string; timestamp: number }
    expect(m).toMatchObject({ role: 'branchSummary', summary: '分支摘要', fromId: 'fromX' })
    expect(typeof m.timestamp).toBe('number')
  })

  it('空数组 → 三个产物都为空', () => {
    const result = mapSessionEntries([])
    expect(result.messages).toEqual([])
    expect(result.entryIds).toEqual([])
    expect(result.customDataEntries).toEqual([])
  })
})
// ── TC2：完成通知 custom_message display 覆写 false（方案 Z）────────

describe('TC2 完成通知 custom_message display 覆写 false', () => {
  it('subagent-bg-notify：pi 持久化 display:true → 覆写为 false', () => {
    const { messages } = mapSessionEntries([
      customMessageEntry('e1', 'subagent-bg-notify', { content: 'done', display: true }),
    ])
    expect((messages[0] as { display: boolean }).display).toBe(false)
  })

  it('workflow-result：pi 持久化 display:true → 覆写为 false', () => {
    const { messages } = mapSessionEntries([
      customMessageEntry('e1', 'workflow-result', { content: 'ok', display: true }),
    ])
    expect((messages[0] as { display: boolean }).display).toBe(false)
  })

  it('非完成通知 custom_message：display 不覆写（保留 pi 持久化值）', () => {
    const { messages } = mapSessionEntries([
      customMessageEntry('e1', 'status-bar', { content: 'x', display: true }),
    ])
    expect((messages[0] as { display: boolean }).display).toBe(true)
  })

  it('完成通知无 display 字段时仍覆写为 false（不依赖 pi 持久化值）', () => {
    const { messages } = mapSessionEntries([
      customMessageEntry('e1', 'subagent-bg-notify', { content: 'done' }),
    ])
    expect((messages[0] as { display: boolean }).display).toBe(false)
  })
})
// ── TC3：平行 entryIds 与 messages 对齐 ────────────────────────────

describe('TC3 平行 entryIds 与 messages 对齐', () => {
  it('entryIds[i] = messages[i] 来源 entry 的 id；长度一致', () => {
    const entries: PiSessionEntry[] = [
      msgEntry('m1'),
      compactionEntry('c1'),
      customMessageEntry('cm1', 'status-bar'),
      branchSummaryEntry('b1'),
      msgEntry('m2', 'assistant'),
    ]
    const { messages, entryIds } = mapSessionEntries(entries)

    expect(entryIds).toHaveLength(messages.length)
    expect(entryIds).toEqual(['m1', 'c1', 'cm1', 'b1', 'm2'])
  })

  it('custom/label 不产生 entryId（不进 messages，不对齐）', () => {
    const entries: PiSessionEntry[] = [
      msgEntry('m1'),
      customEntry('d1', 'taiji.client-msg-id', {}),
      labelEntry('l1'),
      compactionEntry('c1'),
    ]
    const { messages, entryIds } = mapSessionEntries(entries)

    expect(messages).toHaveLength(2)
    expect(entryIds).toEqual(['m1', 'c1'])
  })
})
// ── TC4：畸形 data 降级（不抛错）──────────────────────────────────

describe('TC4 畸形 data 降级', () => {
  it('custom_message 无 content → content 默认空串，不抛错', () => {
    // 模拟 session JSONL 截断/损坏：custom_message entry 缺 content 字段。
    // 类型契约（PiSessionCustomMessageEntry.content: string）描述 pi 正常输出，
    // mapper 作为系统边界必须对畸形数据降级，故测试用 as 模拟不合规输入。
    const malformed = [
      { type: 'custom_message', id: 'e1', parentId: null, timestamp: '2026-01-01T00:00:00Z', customType: 'status-bar' },
    ] as unknown as PiSessionEntry[]

    const { messages } = mapSessionEntries(malformed)
    const m = messages[0] as { content: string; display?: boolean }
    expect(m.content).toBe('')
    // 非完成通知 + 无 display → display undefined（不覆写）
    expect(m.display).toBeUndefined()
  })

  it('custom_message content 为非字符串（number）→ 默认空串', () => {
    const malformed = [
      { type: 'custom_message', id: 'e1', parentId: null, timestamp: '2026-01-01T00:00:00Z', customType: 'x', content: 123 },
    ] as unknown as PiSessionEntry[]

    const { messages } = mapSessionEntries(malformed)
    expect((messages[0] as { content: string }).content).toBe('')
  })

  it('custom 无 data → 仍进 customDataEntries，不抛错', () => {
    const malformed = [
      { type: 'custom', id: 'e1', parentId: null, timestamp: '2026-01-01T00:00:00Z', customType: 'taiji.client-msg-id' },
    ] as unknown as PiSessionEntry[]

    const { customDataEntries } = mapSessionEntries(malformed)
    expect(customDataEntries).toHaveLength(1)
  })

  it('RT-3#6：compaction 缺 timestamp → 省略 timestamp 字段（不伪造时刻），warn 计数', () => {
    const malformed = [
      { type: 'compaction', id: 'e1', parentId: null, summary: 's', firstKeptEntryId: 'k', tokensBefore: 1 },
    ] as unknown as PiSessionEntry[]

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { messages } = mapSessionEntries(malformed)
      // 旧兜底 Date.now() 已禁（伪造原始时刻不可追溯）：字段省略，消费侧 lift 单点兜底
      expect('timestamp' in (messages[0] as Record<string, unknown>)).toBe(false)
      expect(warnSpy.mock.calls.some(c => String(c[0]).includes('missing or malformed timestamp'))).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('RT-3#6：畸形 timestamp（不可解析串）→ 省略字段（NaN 不入产物，不抛错）', () => {
    const malformed = [
      { type: 'branch_summary', id: 'e1', parentId: null, timestamp: 'not-a-date', fromId: 'f', summary: 's' },
      { type: 'custom_message', id: 'e2', parentId: null, timestamp: '2026-13-45T99:99:99Z', customType: 't', content: 'c' },
    ] as unknown as PiSessionEntry[]

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { messages } = mapSessionEntries(malformed)
      expect('timestamp' in (messages[0] as Record<string, unknown>)).toBe(false)
      expect('timestamp' in (messages[1] as Record<string, unknown>)).toBe(false)
      const warn = warnSpy.mock.calls.map(c => String(c[0])).find(m => m.includes('mapSessionEntries'))
      expect(warn).toBeDefined()
      expect(warn).toContain('2 entry/entries')
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('RT-3#6：合法 timestamp 正常产出（正向对照，字段仍在）', () => {
    const { messages } = mapSessionEntries([compactionEntry('e-ok')])
    expect((messages[0] as { timestamp: number }).timestamp).toBe(new Date('2026-01-01T00:00:00Z').getTime())
  })
})
// ── applyEntryEndTimes：产出结束时刻回填（整个 agent-turn 聚合口径的时间轴右端）──────
//
// 语义：pi 在 appendMessage（message_end 之后）写 entry → entry.timestamp ≈ 该 assistant
// 消息产出结束；body message.timestamp 是其开始。两者差值即生成时长，是「单条 assistant 的
// turn 恒显 1s」修复的数据源。展示字段回填，不进 reducer（保 apply-entry 两路喂入同构）。

describe('applyEntryEndTimes assistant 产出结束时刻回填', () => {
  const ENTRY_TS = '2026-01-01T00:01:00.000Z'
  const ENTRY_MS = new Date(ENTRY_TS).getTime()

  function assistantMsg(over: Partial<Message> = {}): Message {
    return { id: 'm1', role: 'assistant', content: 'hi', status: 'complete', timestamp: ENTRY_MS - 5_000, ...over }
  }

  /** message entry 工厂（entry 时间戳独立于消息体时间戳） */
  function entryWithTs(id: string, role: 'user' | 'assistant'): PiSessionEntry {
    return { type: 'message', id, parentId: null, timestamp: ENTRY_TS, message: { role, content: [], timestamp: ENTRY_MS - 5_000 } as PiHistoryMessage }
  }

  it('assistant 消息按 piEntryId 回填 entry 时间戳（ISO → ms）——同一条消息 live/reload 同一语义', () => {
    const msgs = [assistantMsg({ piEntryId: 'e1' })]
    applyEntryEndTimes(msgs, [entryWithTs('e1', 'assistant')])
    expect(msgs[0].endedAt).toBe(ENTRY_MS)
  })

  it('user 消息不回填（无「产出结束」语义，不得污染「已工作」时长起点/终点）', () => {
    const msgs: Message[] = [{ id: 'u1', piEntryId: 'e1', role: 'user', content: [], status: 'complete', timestamp: ENTRY_MS - 5_000 }]
    applyEntryEndTimes(msgs, [entryWithTs('e1', 'user')])
    expect(msgs[0].endedAt).toBeUndefined()
  })

  it('entry 时间戳早于消息开始（时钟回拨/畸形数据）→ 不回填（消费侧回退 timestamp）', () => {
    const msgs = [assistantMsg({ piEntryId: 'e1', timestamp: ENTRY_MS + 1_000 })]
    applyEntryEndTimes(msgs, [entryWithTs('e1', 'assistant')])
    expect(msgs[0].endedAt).toBeUndefined()
  })

  it('窗口内无对应 entry（截断窗口）/ 无 piEntryId → 不回填（降级 = 修复前行为）', () => {
    const noEntry = [assistantMsg({ piEntryId: 'e-missing' })]
    applyEntryEndTimes(noEntry, [entryWithTs('e1', 'assistant')])
    expect(noEntry[0].endedAt).toBeUndefined()

    const noPiEntryId = [assistantMsg()]
    applyEntryEndTimes(noPiEntryId, [entryWithTs('e1', 'assistant')])
    expect(noPiEntryId[0].endedAt).toBeUndefined()
  })

  it('空 entries → 早退不抛错（空 session / 全非 message entry）', () => {
    const msgs = [assistantMsg({ piEntryId: 'e1' })]
    expect(() => applyEntryEndTimes(msgs, [])).not.toThrow()
    expect(msgs[0].endedAt).toBeUndefined()
  })

  it('RT-3#6：entry timestamp 畸形（不可解析/非字符串）→ 不回填 endedAt（NaN 不得入产物）+ warn', () => {
    const msgs = [assistantMsg({ piEntryId: 'e1' })]
    const badEntries = [
      { type: 'message', id: 'e1', parentId: null, timestamp: 'not-a-date', message: { role: 'assistant', content: [], timestamp: 1 } },
      { type: 'message', id: 'e2', parentId: null, timestamp: 12345, message: { role: 'assistant', content: [], timestamp: 1 } },
    ] as unknown as PiSessionEntry[]
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      applyEntryEndTimes(msgs, badEntries)
      expect(msgs[0].endedAt).toBeUndefined()
      const warn = warnSpy.mock.calls.map(c => String(c[0])).find(m => m.includes('applyEntryEndTimes'))
      expect(warn).toBeDefined()
      expect(warn).toContain('2 entry/entries')
    } finally {
      warnSpy.mockRestore()
    }
  })
})
// ── 活跃路径裁剪（message-revoke U6a）：computeActivePathEntries + mapSessionEntries leafId ──

describe('computeActivePathEntries（活跃路径裁剪纯函数，message-revoke U6a）', () => {
  /**
   * 有分支 fixture（真实 pi 撤回形态，单根链式树）：
   * r(root) → u1 → a1 → [旧分支 m1(被撤消息) → a2(其回复)] / [label(撤回锚，parent=a1) → u2 → a3]
   * leafId = a3（文件尾）；被撤子树 {m1, a2} 按文件序在 label 之前但不在活跃路径上。
   */
  function branchedEntries(): PiSessionEntry[] {
    const withParent = (e: PiSessionEntry, parentId: string | null): PiSessionEntry => ({ ...e, parentId })
    return [
      withParent(msgEntry('r', 'user', 'root'), null),
      withParent(msgEntry('u1', 'user', '第一句'), 'r'),
      withParent(msgEntry('a1', 'assistant', '回复一'), 'u1'),
      // 旧分支（被撤）：撤回 m1 → 叶子回退到其父 a1
      withParent(msgEntry('m1', 'user', '发错的'), 'a1'),
      withParent(msgEntry('a2', 'assistant', '对发错的回复'), 'm1'),
      // label entry（撤回持久化锚，parent = 回退后叶子 a1）+ 新分支
      withParent({ type: 'label', id: 'lbl', timestamp: '2026-01-01T00:00:00Z', label: 'taiji:revoked', targetId: 'm1' } as PiSessionEntry, 'a1'),
      withParent(msgEntry('u2', 'user', '撤回后新消息'), 'lbl'),
      withParent(msgEntry('a3', 'assistant', '新回复'), 'u2'),
    ]
  }

  it('有分支：leafId 沿 parentId 回溯，旧分支条目被滤，输出保持输入（文件）序', () => {
    const out = computeActivePathEntries(branchedEntries(), 'a3')
    expect(out.map((e) => e.id)).toEqual(['r', 'u1', 'a1', 'lbl', 'u2', 'a3'])
    expect(out.some((e) => e.id === 'm1' || e.id === 'a2')).toBe(false)
  })

  it('无分支（链式单根）：leafId 缺省与传「文件尾 entry id」输出逐条一致（回归不变）', () => {
    const linear = [
      { ...msgEntry('e1', 'user'), parentId: null },
      { ...msgEntry('e2', 'assistant'), parentId: 'e1' },
      { ...msgEntry('e3', 'user'), parentId: 'e2' },
    ]
    const untouched = computeActivePathEntries(linear, undefined)
    expect(untouched).toBe(linear) // 缺省 = 原数组原样返回（同一引用）
    expect(computeActivePathEntries(linear, 'e3')).toEqual(linear) // 尾 id = 全链，逐条一致
  })

  it('leafId 指向中间节点：裁剪到该节点为止（leafId 驱动，非文件序）', () => {
    const out = computeActivePathEntries(branchedEntries(), 'a1')
    expect(out.map((e) => e.id)).toEqual(['r', 'u1', 'a1'])
  })

  it('leafId 不在 entries 的 id 集合 → warn 后原样返回（fail-safe，不清空历史）', () => {
    const entries = branchedEntries()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const out = computeActivePathEntries(entries, 'no-such-leaf')
      expect(out).toBe(entries)
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('leafId no-such-leaf not found'))).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('多根病态树（合法 pi 文件恰一个根）→ warn 后原样返回（活跃路径未定义，退回裁剪前行为）', () => {
    const multiRoot = [msgEntry('e1', 'user'), msgEntry('e2', 'user')] // 两条 parentId 均为 null
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const out = computeActivePathEntries(multiRoot, 'e2')
      expect(out).toBe(multiRoot)
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('without parent link'))).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('窗口切片（无根、首条 parent 在集合外）→ 回溯到窗口边界即止，窗口内非链条目被滤', () => {
    // 尾读窗口形态：首条 parent 指向窗口外（rootLikeCount = 0，单根检查不触发）
    const window = [
      { ...msgEntry('x1', 'assistant', '窗口内旧分支残余'), parentId: 'outside' },
      { ...msgEntry('y1', 'user', '活跃路径上的窗口首条'), parentId: 'outside' },
      { ...msgEntry('y2', 'assistant'), parentId: 'y1' },
    ]
    // leafId = 窗口末条 y2：链 y2→y1→outside（边界止）；x1 不在链上被滤
    expect(computeActivePathEntries(window, 'y2').map((e) => e.id)).toEqual(['y1', 'y2'])
  })

  it('环状 parentId（文件损坏）→ 已访问集防御不死循环', () => {
    const cyclic = [
      { ...msgEntry('c1', 'user'), parentId: 'c2' },
      { ...msgEntry('c2', 'user'), parentId: 'c1' },
    ]
    const out = computeActivePathEntries(cyclic, 'c1') // 若无防御此处死循环挂死测试
    expect(out.map((e) => e.id).sort()).toEqual(['c1', 'c2'])
  })
})
describe('mapSessionEntries leafId 参数（活跃路径裁剪接入，message-revoke U6a）', () => {
  function branchedEntriesWithCustom(): PiSessionEntry[] {
    const withParent = (e: PiSessionEntry, parentId: string | null): PiSessionEntry => ({ ...e, parentId })
    return [
      withParent(msgEntry('r', 'user', 'root'), null),
      withParent(msgEntry('m1', 'user', '发错的'), 'r'),
      // 被撤消息的 custom entry（parent = m1，随旧分支同生死）
      withParent({ type: 'custom', customType: 'taiji.client-msg-id', id: 'cus1', timestamp: '2026-01-01T00:00:00Z', data: { clientUuid: 'u-x', userEntryId: 'm1' } } as PiSessionEntry, 'm1'),
      withParent({ type: 'label', id: 'lbl', timestamp: '2026-01-01T00:00:00Z', label: 'taiji:revoked', targetId: 'm1' } as PiSessionEntry, 'r'),
      withParent(msgEntry('u2', 'user', '新消息'), 'lbl'),
    ]
  }

  it('有分支：旧分支的 message 与 custom entry 均被滤（映射失效即正确语义）', () => {
    const { messages, entryIds, customDataEntries } = mapSessionEntries(branchedEntriesWithCustom(), 'u2')
    expect(entryIds).toEqual(['r', 'u2']) // m1 不在 messages；label 走 default 跳过
    expect(messages.map((m) => (m as { role: string }).role)).toEqual(['user', 'user'])
    expect(customDataEntries).toHaveLength(0) // 被撤消息的映射 entry 随分支滤除
  })

  it('无分支回归：leafId 缺省与传文件尾 entry id，三个产物数组逐条一致', () => {
    const linear = [
      { ...msgEntry('e1', 'user'), parentId: null },
      { ...customMessageEntry('e2', 'subagent-bg-notify'), parentId: 'e1' },
      { ...msgEntry('e3', 'assistant'), parentId: 'e2' },
    ]
    const withoutLeaf = mapSessionEntries(linear)
    const withLeaf = mapSessionEntries(linear, 'e3')
    expect(withLeaf.messages).toEqual(withoutLeaf.messages)
    expect(withLeaf.entryIds).toEqual(withoutLeaf.entryIds)
    expect(withLeaf.customDataEntries).toEqual(withoutLeaf.customDataEntries)
  })
})
});
});


// ======================================================================
// coverage: 容器边界翻译 / 旁路异常隔离 / DEBUG 原始事件日志
// ======================================================================
describe('translate 边界分支（toolcall_end 缺锚点 / widget 清除 / error / compaction 生命周期）', () => {
  it('toolcall_end 缺 toolCall.id 或缺 contentIndex → noop（顺序锚点不产出）', () => {
    const noToolCall = translate(
      { type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', contentIndex: 0 } } as unknown as PiEvent,
      'sid-edge',
    )
    expect(noToolCall).toEqual([{ kind: 'noop' }])
    const noIndex = translate(
      { type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', toolCall: { type: 'toolCall', id: 'tc-1' } } } as unknown as PiEvent,
      'sid-edge',
    )
    expect(noIndex).toEqual([{ kind: 'noop' }])
  })

  it('setWidget 空 widgetLines → extension:widgetGui gui:null（清除语义）', () => {
    const events = translate(
      { type: 'extension_ui_request', method: 'setWidget', widgetKey: 'w-clear' } as unknown as PiEvent,
      'sid-widget',
    )
    expect(events).toEqual([
      {
        kind: 'message',
        message: { type: 'extension:widgetGui', payload: { sessionId: 'sid-widget', widgetKey: 'w-clear', gui: null } },
      },
    ])
  })

  it('error 事件透传为 message.error（sessionId + message）', () => {
    const events = translate({ type: 'error', message: 'provider boom' } as unknown as PiEvent, 'sid-err')
    expect(events).toEqual([
      { kind: 'message', message: { type: 'message.error', payload: { sessionId: 'sid-err', message: 'provider boom' } } },
    ])
  })

  it('compaction_start / compaction_end 产出 compaction 生命周期中间事件（errorMessage 可选透传）', () => {
    expect(translate({ type: 'compaction_start', reason: 'manual' } as unknown as PiEvent, 'sid-c')).toEqual([
      { kind: 'compaction-start', reason: 'manual' },
    ])
    const end = translate(
      {
        type: 'compaction_end',
        reason: 'threshold',
        result: { summary: 's', tokensBefore: 10, estimatedTokensAfter: 5 },
        aborted: false,
        errorMessage: 'boom',
      } as unknown as PiEvent,
      'sid-c',
    )
    expect(end).toEqual([
      {
        kind: 'compaction-end',
        reason: 'threshold',
        result: { summary: 's', tokensBefore: 10, estimatedTokensAfter: 5 },
        aborted: false,
        errorMessage: 'boom',
      },
    ])
    const endNoErr = translate(
      { type: 'compaction_end', reason: 'manual', result: undefined, aborted: true } as unknown as PiEvent,
      'sid-c',
    )
    expect(endNoErr).toEqual([{ kind: 'compaction-end', reason: 'manual', result: undefined, aborted: true }])
  })

  it('DEBUG_PI_EVENTS=1 时打印原始事件全貌（含循环引用降级日志）', async () => {
    const prev = process.env.TAIJI_DEBUG_PI_EVENTS
    process.env.TAIJI_DEBUG_PI_EVENTS = '1'
    try {
      vi.resetModules()
      const mod = await import('../event-adapter.js')
      const logs: string[] = []
      const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(' '))
      })
      try {
        mod.translate({ type: 'agent_start' } as unknown as Parameters<typeof mod.translate>[0], 'sid-debug')
        const cyclic: Record<string, unknown> = { type: 'agent_start' }
        cyclic.self = cyclic
        mod.translate(cyclic as unknown as Parameters<typeof mod.translate>[0], 'sid-debug')
      } finally {
        spy.mockRestore()
      }
      expect(logs.some((l) => l.includes('[PiEvent:raw] type=agent_start sid=sid-debug'))).toBe(true)
      expect(logs.some((l) => l.includes('(JSON.stringify failed)'))).toBe(true)
    } finally {
      if (prev === undefined) delete process.env.TAIJI_DEBUG_PI_EVENTS
      else process.env.TAIJI_DEBUG_PI_EVENTS = prev
      vi.resetModules()
    }
  })
})

describe('EventAdapter 旁路与异常隔离（artifact marker / reconcile / background / log-report / interpret）', () => {
  function attachWith(clientOverrides: Partial<PiEventClient> = {}) {
    const interpret = vi.fn()
    let listener: ((e: unknown) => void) | undefined
    const client: PiEventClient = {
      onEvent: (l) => {
        listener = l
        return () => undefined
      },
      ...clientOverrides,
    }
    return {
      interpret,
      client,
      emit: (event: unknown) => listener?.(event),
    }
  }

  it('ARTIFACT_MARKER select 帧旁路：合法 payload 透传 action/params；畸形 payload 归 __malformed__；均不进翻译', () => {
    const requests: Array<{ requestId: string; sessionId: string; action: string; params: Record<string, unknown> }> = []
    const interpret = vi.fn()
    let listener: ((e: unknown) => void) | undefined
    const client: PiEventClient = {
      onEvent: (l) => {
        listener = l
        return () => undefined
      },
    }
    const adapter = new EventAdapter('sid-art', interpret, undefined, undefined, undefined, (requestId, sessionId, action, params) => {
      requests.push({ requestId, sessionId, action, params })
    })
    adapter.attach(client)
    const emit = (e: unknown) => listener?.(e)

    emit({
      type: 'extension_ui_request',
      method: 'select',
      id: 'req-art-1',
      title: ARTIFACT_MARKER,
      options: [JSON.stringify({ action: 'present', params: { key: { providerId: 'file', artifactId: 'index.html' } } })],
    })
    expect(requests).toEqual([
      { requestId: 'req-art-1', sessionId: 'sid-art', action: 'present', params: { key: { providerId: 'file', artifactId: 'index.html' } } },
    ])

    emit({
      type: 'extension_ui_request',
      method: 'select',
      id: 'req-art-2',
      title: ARTIFACT_MARKER,
      options: [JSON.stringify({ action: 'register', params: {} })],
    })
    expect(requests[1]).toEqual({ requestId: 'req-art-2', sessionId: 'sid-art', action: '__malformed__', params: {} })
    expect(interpret).not.toHaveBeenCalled()

    // 非 marker select（其它 title）不进入 artifact marker 旁路 → 照常翻译并进入 interpret
    emit({ type: 'extension_ui_request', method: 'select', id: 'req-other', title: 'other-marker', options: ['x'] })
    expect(requests).toHaveLength(2)
    expect(interpret).toHaveBeenCalledTimes(1)
  })

  it('artifact 对账边沿：tool_execution_end / background-bash message_start 触发 reconcile；检查异常仅 warn', () => {
    const reconcileCalls: string[] = []
    const interpret = vi.fn()
    let listener: ((e: unknown) => void) | undefined
    const client: PiEventClient = {
      onEvent: (l) => {
        listener = l
        return () => undefined
      },
    }
    const adapter = new EventAdapter('sid-rec', interpret, undefined, undefined, (sid) => reconcileCalls.push(sid))
    adapter.attach(client)
    const emit = (e: unknown) => listener?.(e)

    emit({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'read', result: {}, isError: false })
    emit({ type: 'message_start', message: { role: 'custom', customType: 'background-bash', content: 'x' } })
    emit({ type: 'agent_start' })
    expect(reconcileCalls).toEqual(['sid-rec', 'sid-rec'])

    // 边沿检查抛错：warn 留痕且不干扰事件流
    const warns: string[] = []
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warns.push(args.map(String).join(' '))
    })
    let throwOnce = true
    const flaky = {
      get type(): string {
        if (throwOnce) {
          throwOnce = false
          throw new Error('malformed event shape')
        }
        return 'agent_start'
      },
    }
    try {
      expect(() => emit(flaky)).not.toThrow()
    } finally {
      warnSpy.mockRestore()
    }
    expect(warns.some((w) => w.includes('artifact reconcile edge check failed'))).toBe(true)
  })

  it('后台任务旁路检查抛错 → warn 留痕且不干扰事件流', () => {
    const activity = vi.fn()
    const interpret = vi.fn()
    let listener: ((e: unknown) => void) | undefined
    const client: PiEventClient = {
      onEvent: (l) => {
        listener = l
        return () => undefined
      },
    }
    const adapter = new EventAdapter('sid-bg', interpret, activity)
    adapter.attach(client)
    const warns: string[] = []
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warns.push(args.map(String).join(' '))
    })
    let throwOnce = true
    const flaky = {
      get type(): string {
        if (throwOnce) {
          throwOnce = false
          throw new Error('background event shape')
        }
        return 'agent_start'
      },
    }
    try {
      expect(() => listener?.(flaky)).not.toThrow()
    } finally {
      warnSpy.mockRestore()
    }
    expect(warns.some((w) => w.includes('background-task activity bypass check failed'))).toBe(true)
    expect(activity).not.toHaveBeenCalled()
  })

  it('interpret 抛错被隔离（logInterpretFailure 留痕，订阅存活后续事件照常投递）', () => {
    const interpret = vi.fn(() => {
      throw new Error('interpret boom')
    })
    let listener: ((e: unknown) => void) | undefined
    const client: PiEventClient = {
      onEvent: (l) => {
        listener = l
        return () => undefined
      },
    }
    const adapter = new EventAdapter('sid-int', interpret)
    adapter.attach(client)
    const errors: string[] = []
    const errSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '))
    })
    try {
      expect(() => listener?.({ type: 'agent_start' })).not.toThrow()
      expect(() => listener?.({ type: 'agent_start' })).not.toThrow()
    } finally {
      errSpy.mockRestore()
    }
    expect(interpret).toHaveBeenCalledTimes(2)
    expect(errors.some((l) => l.includes('[EventAdapter] interpret error (isolated; stream continues)'))).toBe(true)
  })

  it('log-report 旁路 ack 通道异常 → warn 留痕，帧仍被消费不进翻译', () => {
    makeSink(true)
    const interpret = vi.fn()
    let listener: ((e: unknown) => void) | undefined
    const client: PiEventClient = {
      onEvent: (l) => {
        listener = l
        return () => undefined
      },
      sendExtensionUiResponse: () => {
        throw new Error('ack channel down')
      },
    }
    const adapter = new EventAdapter('sid-log-catch', interpret)
    adapter.attach(client)
    const warns: string[] = []
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warns.push(args.map(String).join(' '))
    })
    try {
      expect(() => listener?.(reportFrame(validReport(), 'req-ack-fail'))).not.toThrow()
    } finally {
      warnSpy.mockRestore()
    }
    expect(warns.some((w) => w.includes('subagent-log bypass failed'))).toBe(true)
    expect(interpret).not.toHaveBeenCalled()
  })
})

// ======================================================================
// 合并来源：src-infra-pi-__tests__-extra1.test.ts
// ======================================================================
{
// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ← src/infra/pi/__tests__/event-adapter-markers.test.ts
// ======================================================================

// ════════════════ 来源: event-adapter-permission-title.test.ts ════════════════
// ---- 原文件头注释 ----
// EventAdapter permission 审批 title 判定测试（chat-flow-consistency U9 / S4；常量单源化对拍）。
// 覆盖（照 plan-review-marker 检测测试形态，全部 mock 零真实 pi）：
// - title 首行 = PERMISSION_APPROVAL_TITLE 的 select → extension-ui kind + 广播帧双落
// permission: true 键（侧栏等待可见性判定键，planReview: true 同构先例）
// - 多行 title 首行命中 → 仍命中（判定按首行精确匹配，title 可多行——与 pi-permission
// approval.ts formatTitle 多行构造对拍）
// - 普通 select（非 permission title）不带 permission 标记（plain dialog 形态不变）
// - title 仅含 PERMISSION_APPROVAL_TITLE 子串但首行不等 → 不命中（精确匹配，非子串匹配）
// 对拍纪律：本测试与 extensions/universal/permission approval.test.ts 引用同一符号
// PERMISSION_APPROVAL_TITLE（值锁定在 extension-protocol markers.test.ts）——写侧改
// 文案而读侧未同步时，本测试红灯（修复前是双端手抄，静默失联零报错）。
// /

const SID_PERM = 'sess-permission-title-1'


function selectEvent(overrides: Partial<PiExtensionUiRequestEvent> = {}): PiExtensionUiRequestEvent {
  return { type: 'extension_ui_request', method: 'select', id: 'req-1', ...overrides }
}


/** 从 translate 结果取 message kind 事件的 payload（extension.ui_request 广播帧）。 */
function broadcastPayload(events: PiTranslatedEvent[]): Record<string, unknown> | undefined {
  const frame = events.find((e) => e.kind === 'message')
  if (!frame || frame.kind !== 'message') return undefined
  return frame.message.payload as Record<string, unknown>
}


// ════════════════ 来源: event-adapter-plan-review-marker.test.ts ════════════════
// ---- 原文件头注释 ----
// EventAdapter PLAN_REVIEW_MARKER 检测路由测试（plan 模式重设计 D5，u1-rpc 领地补配项）。
// 覆盖（照 ask-user 检测测试形态，全部 mock 零真实 pi）：
// - title=PLAN_REVIEW_MARKER 的 select 事件 → 成对产出 extension-ui kind + extension.ui_request
// 广播帧，payload 含 planReview: true 标记（与 askUser: true 同构分流）；docs 不透传进帧
// （审批条文档清单由 usePlanState 派生视图链 session.planState 承载，死字段 planReviewDocs 已删）
// - 普通 select（无 marker）不带 planReview 标记（plain dialog 分支形态不变）
// - marker 命中但 payload 非法（非 JSON）→ 降级普通 select（payload 无 planReview，
// 与 ask-user 检测失败降级同构边界）
// - selfReview 透传（D9③）：marker select 帧携带 selfReview（仅这一个有界字段加员，docs
// 不透传纪律保留）；边界形态：缺席/非 string 不落键、空串原样过、超限不截不拒（截断在
// 扩展写侧——canonical = packages/extension-protocol/src/extensions/plan/review-contract.ts 的 truncateSelfReview）
// - 既有 marker 路由无回归：ASK_USER_MARKER 富交互分流照常（form:true 统一表单帧）
// /

const SID_PLAN = 'sess-plan-review-1'


// ════════════════ 来源: event-adapter-rt2-hardening.test.ts ════════════════
// ---- 原文件头注释 ----
// EventAdapter RT-2 批次加固测试（code-harden 审计批次 4 Wave 1，RT-2 组 #3a/#7）。
// 锁定：
// - #3a translate 隔离：attach 内 translate 与 interpret 同处隔离边界——pi 字段漂移致
// handler 直读炸掉（tool_execution_update.partialResult.content 数组形态缺位：条目为
// null/undefined，normalizeWithTailCap 直读 c.type 抛 TypeError）时，失败在 adapter 内
// 显形为 message.stream_warn（MF-1-13：非终结性 system 提示，前端不调 finalizeSession、
// session 保持 streaming——pi 流继续，turn 可能照常成功；stream_error 会被
// registry 无条件归为 error 终态）并留 [ADAPTER-FAIL] 日志，流继续（后续好帧
// 照常翻译）。修复前 translate 在 try 外：异常逃逸进 rpc-client 的 stdout parse
// catch 被误记「parse error」，本帧对第二 listener 整帧丢失且无用户可见失败。
// 同一失败原因只显形一次（漂移按帧复发，逐帧提示刷屏）。
// - #7 未知 extension_ui_request method：不再静默 noop——console.warn 留痕（pi 升级
// 新增 method 尤其阻塞式时无痕丢弃会让 pi 侧 Promise 永挂）。已知落点 setTitle
// （宿主不实现的 fire-and-forget，预决策只补类型与 warn）。
// 失败载体 = 活体 handler tool_execution_update（event-adapter attach 注释点名的漂移
// 炸点；原载体 queue_update 已退役为 NULL_EVENTS no-op，不再经过任何 handler）。
// translate 是纯函数（event-adapter.ts 头注释），直接调用断言产出消息；attach 路径用
// 最小 fake client（onEvent 捕获 listener）驱动。
// /

/** 最小 fake client：捕获 attach 注册的 listener，测试经 emit 驱动。 */
function fakeClient() {
  let listener: ((event: unknown) => void) | null = null
  return {
    onEvent: vi.fn((cb: (event: unknown) => void) => {
      listener = cb
      return () => { listener = null }
    }),
    emit(event: unknown): void {
      if (!listener) throw new Error('listener not attached')
      listener(event)
    },
  }
}


/** 从 interpret 收到的批次中取出唯一 message（断言前收窄 kind 联合）。 */
function soleMessage(events: PiTranslatedEvent[]): { type: string; payload: Record<string, unknown> } {
  expect(events).toHaveLength(1)
  const [ev] = events
  if (!ev || ev.kind !== 'message') {
    throw new Error(`expected single message event, got: ${JSON.stringify(ev)}`)
  }
  return ev.message as { type: string; payload: Record<string, unknown> }
}


/** 坏帧构造：partialResult.content 数组内条目形态漂移（normalizeWithTailCap 直读炸点）。 */
function updateEvent(contentItems: unknown[]): PiToolExecutionUpdateEvent {
  return {
    type: 'tool_execution_update',
    toolCallId: 't1',
    toolName: 'bash',
    partialResult: { content: contentItems },
  }
}


// ════════════════ 来源: event-adapter-ui-form-marker.test.ts ════════════════
// ---- 原文件头注释 ----
// EventAdapter UI_FORM_MARKER 检测路由测试（ui-presentation-protocol u2）。
// 覆盖（照 plan-review / ask-user 检测测试形态，全部 mock 零真实 pi）：
// - title=UI_FORM_MARKER 的 select 事件 → 成对产出 extension-ui kind + extension.dialog
// 广播帧，payload 含 form:true 标记 + formQuestions（检查过滤后的合法项）+ allowCancel
// - 消费端检查失败策略（设计 D2 末条，与 ask-user 整体判否不同）：isFormQuestion 逐项过滤，
// 混合数组仅保留合法项；全不合法 / 非 JSON / formQuestions 非数组 → 降级普通 select
// - kind 双事件断言：extension-ui kind（server 跟踪 + pending 缓存的编排
// 入口，interpreter 路由 onExtensionUIRequest）+ message kind（前端广播帧）成对且字段一致
// - 既有 marker 分支无回归（legacy 归一上移：ASK_USER / SCHEDULE_CREATE 分支同样产出
// form:true 统一表单帧——askUser 源 type 推断映射、scheduleCreate 源保留键分流应答形状）
// - expectTurn 条件落键（form-submit-busy-convergence D1 段 3 单点透传）：options 显式
// false → 帧含 expectTurn:false；缺省 / 非 boolean → 帧无该键（类型检查）
// /

const SID_UIFORM = 'sess-ui-form-1'


/** 从 translate 结果取 message kind 事件的 payload（extension.ui_request 广播帧）。 */
/** 三类型合法问题集（choice / text / schedule 各一，全可选字段覆盖验证保真） */
function makeValidQuestions(): unknown[] {
  return [
    { type: 'choice', header: 'db', question: '选哪个数据库?', context: '迁移目标', options: [{ label: 'PG', description: '成熟' }, { label: 'MySQL' }], multi: true, allowOther: false },
    { type: 'text', header: 'note', question: '备注什么?' },
    { type: 'schedule', header: 'task', question: '确认定时任务', initial: { kind: 'once', schedule: '0 30 9 20 9 *', prompt: '跑一次备份', models: ['glm-5'] } },
  ]
}


// ════════════════ 来源: subagent-directive.test.ts ════════════════
// ---- 原文件头注释 ----
// subagent-directive 双链路测试（composer-symbol-system §3.3.3a，U2c-runtime）。
// 锁定三条不变量：
// 1. live 链路：pi message_end{role:'custom', customType:'subagent-directive'} → 附加
// subagent.directive 广播（字段齐全、带 sessionId）；message_start 不产（pi sendMessage
// 对同一 message 双发 start+end，挂 start 会双广播）；非 directive custom 消息零影响（回归）。
// 2. reload 链路：JSONL 含 subagent-directive custom_message entry → rebuildHistoryFromEntries
// 产出的聊天流含定向消息项（custom system message + display:true 覆写）；旧 session 零变化。
// 3. live ≡ reload（关键规则 9）：同一 entry 数据喂两条链路，广播 payload 字段与 reload
// 消息项经 parseSubagentDirective 解析的字段相等（共享构造单点）。
// translate / rebuildHistoryFromEntries 均为纯函数，直接调用断言。
// /

const SID_DIRECTIVE = 'sess-directive-1'


/** 定向消息的权威 entry 数据（extension 经 pi.sendMessage 落盘形态，commit 21578c74f 实测）。 */
const DIRECTIVE_MESSAGE = {
  role: 'custom',
  customType: SUBAGENT_DIRECTIVE_CUSTOM_TYPE,
  content: '刚才的测试结果再展开讲讲',
  display: false,
  details: { subagentId: 'sub-abc-1', slug: 'build-api', direction: 'user' },
  timestamp: 1755900000000,
}


/** 构造 pi message_end 事件（message 体可定制，模拟 pi emit 的 wire 形态）。 */
function messageEnd(message: Record<string, unknown>): PiMessageEndEvent {
  return { type: 'message_end', message } as unknown as PiMessageEndEvent
}


/** 构造 pi message_start 事件。 */
function messageStart(message: Record<string, unknown>): PiMessageStartEvent {
  return { type: 'message_start', message } as unknown as PiMessageStartEvent
}


/** 从 translate 产出中筛出 WS 消息（剥掉 trace-trigger 等非 message 中间事件）。 */
function wireMessages(events: PiTranslatedEvent[]): ServerMessage[] {
  return events.filter((e): e is Extract<PiTranslatedEvent, { kind: 'message' }> => e.kind === 'message')
    .map((e) => e.message)
}


/** 构造 subagent-directive custom_message entry（pi session JSONL 持久化形态）。 */
function makeDirectiveEntry(overrides?: { details?: unknown; content?: unknown }): PiSessionCustomMessageEntry {
  return {
    type: 'custom_message',
    id: 'dir00001',
    parentId: null,
    timestamp: '2026-08-24T10:00:00.000Z',
    customType: SUBAGENT_DIRECTIVE_CUSTOM_TYPE,
    content: (overrides?.content ?? DIRECTIVE_MESSAGE.content) as string,
    display: false,
    details: (overrides?.details ?? DIRECTIVE_MESSAGE.details) as Record<string, unknown>,
  }
}


// 显式引用 PiEvent 联合（translate 入参契约——与 event-adapter-delta.test.ts 同款收窄用法）
type _PiEventCheck = PiEvent


// ════════════════ 来源: event-adapter-gui.test.ts ════════════════
// ---- 原文件头注释 ----
// Extension GUI 协议 — event-adapter 测试
// 验证：
// - setWidget marker 检测：NUL marker 编码的 GuiComponent JSON 解码为 extension:widgetGui 帧
// - handleToolExecutionUpdate：提取 partialResult.details 而非整体对象
// - handleToolExecutionEnd：outputRaw 提取（含 ANSI 不经 stripAnsi）
// /

// ── 辅助：构造 pi setWidget 事件 ──
function makeSetWidgetEvent(widgetKey: string, widgetLines: unknown[]): PiEvent {
  return {
    type: 'extension_ui_request',
    method: 'setWidget',
    widgetKey,
    widgetLines,
  } as PiEvent
}


// ── 辅助：构造 pi tool_execution_update 事件 ──
function makeToolUpdateEvent(toolCallId: string, partialResult: unknown): PiEvent {
  return {
    type: 'tool_execution_update',
    toolCallId,
    toolName: 'test_tool',
    partialResult,
  } as PiEvent
}


// ── 辅助：构造 pi tool_execution_end 事件 ──
function makeToolEndEvent(toolCallId: string, result: unknown): PiEvent {
  return {
    type: 'tool_execution_end',
    toolCallId,
    toolName: 'test_tool',
    result,
    isError: false,
  } as PiEvent
}


// ── 富交互：guiInteract marker 检测 + 普通 select options 透传（U6-U8）──

/** 辅助：构造 pi extension_ui_request{method:'select'} 事件 */
function makeSelectEvent(title: string, options: unknown[], id = 'req-x'): PiEvent {
  return {
    type: 'extension_ui_request',
    method: 'select',
    id,
    title,
    options,
  } as PiEvent
}


/** 辅助：从 translate 结果中提取 message 事件 */
function findMessage(results: PiTranslatedEvent[]):
  { kind: 'message'; message: { type: string; payload: Record<string, unknown> } } | undefined {
  return results.find(r => r.kind === 'message') as
    { kind: 'message'; message: { type: string; payload: Record<string, unknown> } } | undefined
}


/** 辅助：从 translate 结果中提取 extension-ui kind 事件 */
function findExtensionUi(results: PiTranslatedEvent[]): PiTranslatedEvent | undefined {
  return results.find(r => r.kind === 'extension-ui')
}


// ── W2 特征锚定补充（自 event-adapter-widget-notify.test.ts 并入）──────────────
// setWidget 的 subagent-stream 前缀短路、notify level 映射（error/缺省 info）、
// 未知 method → noop 兜底——handleExtensionUIRequest 按 method 分发提取后此前无覆盖的分支。

/** 构造 pi extension_ui_request 事件（wire 局部形态，测试只需 type + method 字段） */
function makeUiRequest(fields: Record<string, unknown>): PiEvent {
  return { type: 'extension_ui_request', ...fields } as PiEvent
}


// ════════════════ 来源: event-adapter-schedule-create.test.ts ════════════════
// ---- 原文件头注释 ----
// event-adapter 第 4 marker 分支：schedule 创建确认（SCHEDULE_CREATE_MARKER）翻译测试。
// 设计 scheduler-create-confirm-modal §3.4 / U5 验收：
// - 合法 draft → 翻译为 extension.dialog 帧（scheduleCreate: true + scheduleDraft 字段保真）
// + extension-ui kind 事件（pending 跟踪，S4）
// - 检测失败（非合法 JSON / draft 缺字段）→ 降级普通 select（S2 同款兜底）
// 既有 marker 分支（SESSION_MANAGER / BRIDGE / ASK_USER）的覆盖：
// - SESSION_MANAGER → src/__tests__/session-manager-e2e-probe.test.ts（marker 翻译 + 枚举检查）
// - BRIDGE → test/bridge-marker-channel.test.ts（四 method it.each + malformed 三态）
// - ASK_USER → test/event-adapter-gui.test.ts（U6 合法表单 + U8 降级）
// /

/** 辅助：构造合法 ScheduleDraft（含全部可选字段，验证字段保真） */
function makeFullDraft(): ScheduleDraft {
  return {
    kind: 'recurring',
    schedule: '0 9 * * 1-5',
    model: 'deepseek-flash',
    prompt: '总结昨天的工作进展',
    name: 'daily-summary',
    expires: '7d',
    models: ['deepseek-flash', 'glm-5'],
    currentModel: 'glm-5',
  }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('event-adapter-markers', () => {
describe('EventAdapter permission 审批 title 判定（常量单源化对拍）', () => {
  it('title 首行 = PERMISSION_APPROVAL_TITLE → extension-ui + 广播帧双落 permission:true', () => {
    const events = translate(
      selectEvent({ title: PERMISSION_APPROVAL_TITLE, options: ['Approve (once)', 'Deny'] }),
      SID_PERM,
    )

    expect(events).toHaveLength(2)
    const uiEvent = events[0]
    if (uiEvent.kind !== 'extension-ui') throw new Error(`expected extension-ui kind, got ${String((uiEvent as { kind?: string }).kind)}`)
    expect(uiEvent.method).toBe('select')
    expect(uiEvent.payload['permission']).toBe(true)

    const payload = broadcastPayload(events)
    expect(payload).toBeDefined()
    expect(payload?.['permission']).toBe(true)
    expect(payload?.['sessionId']).toBe(SID_PERM)
    expect(payload?.['requestId']).toBe('req-1')
  })

  it('多行 title 首行命中 → 仍落 permission:true（判定按首行，与 formatTitle 多行构造对拍）', () => {
    const multiLineTitle = `${PERMISSION_APPROVAL_TITLE}\nTool: bash\nCommand: rm -rf /tmp\nReason: no allow rule`
    const payload = broadcastPayload(
      translate(selectEvent({ title: multiLineTitle, options: ['Approve (once)', 'Deny'] }), SID_PERM),
    )
    expect(payload?.['permission']).toBe(true)
  })

  it('普通 select（非 permission title）不带 permission 标记（plain dialog 形态不变）', () => {
    const payload = broadcastPayload(translate(selectEvent({ title: 'Pick one', options: ['a', 'b'] }), SID_PERM))
    expect(payload).toBeDefined()
    expect(payload).not.toHaveProperty('permission')
    expect(payload?.['title']).toBe('Pick one')
  })

  it('title 首行含 PERMISSION_APPROVAL_TITLE 子串但不等 → 不命中（精确匹配，非子串匹配）', () => {
    const payload = broadcastPayload(
      translate(
        selectEvent({ title: `prefix ${PERMISSION_APPROVAL_TITLE}`, options: ['a', 'b'] }),
        SID_PERM,
      ),
    )
    expect(payload).not.toHaveProperty('permission')
  })
})
/** 从 translate 结果取 message kind 事件的 payload（extension.ui_request 广播帧）。 */
describe('EventAdapter PLAN_REVIEW_MARKER 检测路由（D5）', () => {
  it('title=PLAN_REVIEW_MARKER + docs payload → 广播 extension.ui_request 含 planReview:true；docs 不透传（planState 派生视图链承载）', () => {
    const docs = [{ fileName: 'design.md', absPath: '/repo/.taiji-harness/slug/design.md', sourceSkill: 'tech-design', version: 1 }]
    const events = translate(
      selectEvent({ title: PLAN_REVIEW_MARKER, options: [JSON.stringify({ docs })] }),
      SID_PLAN,
    )

    // 成对产出：extension-ui kind（interpreter 挂起跟踪）+ message kind（前端广播帧）
    expect(events).toHaveLength(2)
    const uiEvent = events[0]
    if (uiEvent.kind !== 'extension-ui') throw new Error(`expected extension-ui kind, got ${String((uiEvent as { kind?: string }).kind)}`)
    expect(uiEvent.method).toBe('select')
    expect(uiEvent.requestId).toBe('req-1')
    expect(uiEvent.sessionId).toBe(SID_PLAN)
    expect(uiEvent.payload['planReview']).toBe(true)

    const payload = broadcastPayload(events)
    expect(payload).toBeDefined()
    expect(payload?.['planReview']).toBe(true)
    // 死字段已删：帧不携带 docs（前端审批条文档清单读 session.planState，不读本帧）
    expect(payload).not.toHaveProperty('planReviewDocs')
    expect(payload?.['sessionId']).toBe(SID_PLAN)
    expect(payload?.['requestId']).toBe('req-1')
  })

  it('普通 select（无 marker）不带 planReview 标记（plain dialog 分支形态不变）', () => {
    const events = translate(selectEvent({ title: 'Pick one', options: ['a', 'b'] }), SID_PLAN)
    const payload = broadcastPayload(events)
    expect(payload).toBeDefined()
    expect(payload?.['planReview']).toBeUndefined()
    expect(payload?.['askUser']).toBeUndefined()
    // plain dialog 形态：title/options 原样透传
    expect(payload?.['title']).toBe('Pick one')
    expect(payload?.['options']).toEqual(['a', 'b'])
  })

  it('marker 命中但 payload 非法（非 JSON）→ 降级普通 select，payload 无 planReview', () => {
    const events = translate(selectEvent({ title: PLAN_REVIEW_MARKER, options: ['not-json'] }), SID_PLAN)
    const payload = broadcastPayload(events)
    expect(payload).toBeDefined()
    expect(payload?.['planReview']).toBeUndefined()
    // 降级 = plain dialog 形态（title 透传原样，前端 C4 未识别 marker title 是检测失败的
    // 边界场景——与 ask-user 检测失败降级同构）
    expect(payload?.['title']).toBe(PLAN_REVIEW_MARKER)
  })

  it('docs 缺失（合法 JSON 但无 docs 字段）→ 降级普通 select', () => {
    const events = translate(selectEvent({ title: PLAN_REVIEW_MARKER, options: [JSON.stringify({ other: 1 })] }), SID_PLAN)
    const payload = broadcastPayload(events)
    expect(payload?.['planReview']).toBeUndefined()
  })

  it('selfReview 透传（D9③）：marker select 帧携带 selfReview（extension-ui + 广播帧双落键，docs 仍不透传）', () => {
    const docs = [{ fileName: 'design.md', absPath: '/repo/.taiji-harness/slug/design.md', sourceSkill: 'tech-design', version: 1 }]
    const selfReview = '已对照需求逐条核对：覆盖 3/3，无未验证假设。'
    const events = translate(
      selectEvent({ title: PLAN_REVIEW_MARKER, options: [JSON.stringify({ docs, selfReview })] }),
      SID_PLAN,
    )
    expect(events).toHaveLength(2)
    const uiEvent = events[0]
    if (uiEvent.kind !== 'extension-ui') throw new Error(`expected extension-ui kind, got ${String((uiEvent as { kind?: string }).kind)}`)
    expect(uiEvent.payload['selfReview']).toBe(selfReview)
    const payload = broadcastPayload(events)
    expect(payload?.['selfReview']).toBe(selfReview)
    // docs 不透传纪律保留（仅 selfReview 一个字段加员）
    expect(payload).not.toHaveProperty('docs')
    expect(payload).not.toHaveProperty('planReviewDocs')
  })

  it('selfReview 边界（缺席/非 string/空串）：缺席（旧扩展）与非 string 不落键；空串原样透传（非空硬门在扩展 tool 层）', () => {
    const docs: unknown[] = []
    const absent = broadcastPayload(translate(
      selectEvent({ title: PLAN_REVIEW_MARKER, options: [JSON.stringify({ docs })] }),
      SID_PLAN,
    ))
    expect(absent).toBeDefined()
    expect(absent).not.toHaveProperty('selfReview')
    // 协议错配防御式不落键（帧上永不出现非法类型值，同 expectTurn 严格 typeof 检查纪律）
    const nonString = broadcastPayload(translate(
      selectEvent({ title: PLAN_REVIEW_MARKER, options: [JSON.stringify({ docs, selfReview: 42 })] }),
      SID_PLAN,
    ))
    expect(nonString).not.toHaveProperty('selfReview')
    // 空串在 string 值域内：透传层不判语义，原样过（防照抄/非空门在扩展写侧）
    const empty = broadcastPayload(translate(
      selectEvent({ title: PLAN_REVIEW_MARKER, options: [JSON.stringify({ docs, selfReview: '' })] }),
      SID_PLAN,
    ))
    expect(empty?.['selfReview']).toBe('')
  })

  it('selfReview 超限（> PLAN_SELF_REVIEW_MAX_BYTES）：透传层不截不拒原样过（有界性由写侧单点截断保证，D9③）', () => {
    const overLimit = 'x'.repeat(PLAN_SELF_REVIEW_MAX_BYTES + 1)
    const payload = broadcastPayload(translate(
      selectEvent({ title: PLAN_REVIEW_MARKER, options: [JSON.stringify({ docs: [], selfReview: overLimit })] }),
      SID_PLAN,
    ))
    expect(payload?.['selfReview']).toBe(overLimit)
  })
})
describe('EventAdapter 既有 marker 路由无回归（plan-review 加员后）', () => {
  it('ASK_USER_MARKER 富交互分流照常（form:true 统一表单帧 + type 推断映射，无 planReview 串扰）', () => {
    const questions = [{ question: '选择方案?', options: ['A', 'B'] }]
    const events = translate(
      selectEvent({ title: ASK_USER_MARKER, options: [JSON.stringify({ questions, allowCancel: true })] }),
      SID_PLAN,
    )
    const payload = broadcastPayload(events)
    expect(payload?.['form']).toBe(true)
    expect(payload?.['formQuestions']).toEqual([
      { type: 'choice', question: '选择方案?', options: ['A', 'B'] },
    ])
    expect(payload?.['planReview']).toBeUndefined()
  })
})
describe('EventAdapter RT-2 加固：translate 隔离显形（#3a）', () => {
  it('translate 抛错 → [ADAPTER-FAIL] 日志 + message.stream_warn 非终结显形（MF-1-13）', () => {
    const interpret = vi.fn()
    const adapter = new EventAdapter('s1', interpret)
    const client = fakeClient()
    adapter.attach(client)

    // 注意：断言须在 mockRestore 之前（restore 清空 mock.calls——先例 fs-guard.test.ts 同款时序）
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let adapterFailLogged = false
    try {
      // 触发点：handleToolExecutionUpdate → normalizeWithTailCap 的 content 条目直读
      //（pi 字段漂移致数组内混入 null 条目）
      // 修复前此 emit 同步抛出（translate 在 try 外），interpret 收不到任何事件
      client.emit(updateEvent([null]))
      adapterFailLogged = errSpy.mock.calls.some((c) => String(c[0]).includes('[ADAPTER-FAIL]'))
    } finally {
      errSpy.mockRestore()
    }

    expect(interpret).toHaveBeenCalledTimes(1)
    // MF-1-13 锁定：非终结 stream_warn（不是 stream_error——registry 对后者无条件
    // finalizeSession，会把 pi 实际成功的 turn 收成 error 终态），payload 无 kind 字段。
    // [chat-log T-b2] 双发：stream_warn 帧 + notice{stream-warn} 记录帧（投影归 core
    // notice-子代理；同原因去重语义不变——两帧同批产出/同批静默）。
    const batch = interpret.mock.calls[0][0] as PiTranslatedEvent[]
    expect(batch).toHaveLength(2)
    const msg = soleMessage([batch[0]!])
    expect(msg.type).toBe('message.stream_warn')
    expect(msg.payload.sessionId).toBe('s1')
    expect('kind' in msg.payload).toBe(false)
    expect(String(msg.payload.content)).toContain('事件翻译失败')
    const notice = soleMessage([batch[1]!])
    expect(notice.type).toBe('message.notice')
    expect(notice.payload.kind).toBe('stream-warn')
    expect(adapterFailLogged).toBe(true)
  })

  it('坏帧后流继续：后续合法帧照常翻译（订阅存活）', () => {
    const interpret = vi.fn()
    const adapter = new EventAdapter('s1', interpret)
    const client = fakeClient()
    adapter.attach(client)

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    client.emit(updateEvent([null]))
    errSpy.mockRestore()

    // 第二帧（合法）正常产出 tool_execution_update 广播帧
    client.emit({
      type: 'tool_execution_update',
      toolCallId: 't2',
      toolName: 'bash',
      partialResult: { content: [{ type: 'text', text: 'hi' }] },
    })

    expect(interpret).toHaveBeenCalledTimes(2)
    const msg = soleMessage(interpret.mock.calls[1][0] as PiTranslatedEvent[])
    expect(msg.type).toBe('message.tool_call_update')
    expect(msg.payload.toolCallId).toBe('t2')
    expect(msg.payload.output).toBe('hi')
  })

  it('同一失败原因去重显形一次，相异原因各显形一次（MF-1-13）', () => {
    const interpret = vi.fn()
    const adapter = new EventAdapter('s1', interpret)
    const client = fakeClient()
    adapter.attach(client)

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      // 同一原因连发两帧（漂移按帧复发的真实形态）：只显形一次
      client.emit(updateEvent([null]))
      client.emit(updateEvent([null]))
      // 相异原因：undefined 条目（与 null 条目的 TypeError 文本不同，去重按错误文本分键）
      client.emit(updateEvent([undefined]))
    } finally {
      errSpy.mockRestore()
    }

    // 两帧同因 → 第二帧以空批次进入 interpret（不重复显形）；第三帧异因 → 新 stream_warn + notice 双帧
    expect(interpret).toHaveBeenCalledTimes(3)
    const firstBatch = interpret.mock.calls[0][0] as PiTranslatedEvent[]
    const duplicateBatch = interpret.mock.calls[1][0] as PiTranslatedEvent[]
    const secondBatch = interpret.mock.calls[2][0] as PiTranslatedEvent[]
    expect(firstBatch).toHaveLength(2)
    expect(duplicateBatch).toHaveLength(0)
    expect(secondBatch).toHaveLength(2)
    const first = soleMessage([firstBatch[0]!])
    const second = soleMessage([secondBatch[0]!])
    expect(first.type).toBe('message.stream_warn')
    expect(second.type).toBe('message.stream_warn')
    expect(String(first.payload.content)).not.toBe(String(second.payload.content))
  })
})
describe('EventAdapter RT-2 加固：未知 ui method warn（#7）', () => {
  it('setTitle（宿主不实现的 fire-and-forget）→ warn 留痕 + noop，不抛错', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let events: PiTranslatedEvent[]
    try {
      events = translate(
        { type: 'extension_ui_request', id: 'r1', method: 'setTitle', title: 'T' } as unknown as PiExtensionUiRequestEvent,
        's1',
      )
      // 断言在 mockRestore 之前（restore 清空 mock.calls）
      expect(warnSpy).toHaveBeenCalledWith('[EventAdapter] Unhandled extension_ui_request method:', 'setTitle')
    } finally {
      warnSpy.mockRestore()
    }
    expect(events).toEqual([{ kind: 'noop' }])
  })

  it('union 内方法（set_editor_text）不走 unknown 分支（穷举修复的运行时对照）', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const events = translate(
        { type: 'extension_ui_request', id: 'r2', method: 'set_editor_text', text: 'abc' } as unknown as PiExtensionUiRequestEvent,
        's1',
      )
      const msg = soleMessage(events)
      expect(msg.type).toBe('extension:setEditorText')
      expect(msg.payload).toEqual({ sessionId: 's1', text: 'abc' })
      expect(
        warnSpy.mock.calls.some((c) => String(c[0]).includes('Unhandled extension_ui_request')),
      ).toBe(false)
    } finally {
      warnSpy.mockRestore()
    }
  })
})
describe('EventAdapter UI_FORM_MARKER 检测路由（u2）', () => {
  it('合法 formQuestions → 双事件：extension-ui kind + 广播帧，form:true + 合法项透传 + allowCancel 保真', () => {
    const questions = makeValidQuestions()
    const events = translate(
      selectEvent({ id: 'req-form', title: UI_FORM_MARKER, options: [JSON.stringify({ formQuestions: questions, allowCancel: false })] }),
      SID_UIFORM,
    )

    // 成对产出：extension-ui kind（interpreter 挂起跟踪 + pending 缓存编排入口）+ message kind（前端广播帧）
    expect(events).toHaveLength(2)
    const uiEvent = events[0]
    if (uiEvent.kind !== 'extension-ui') throw new Error(`expected extension-ui kind, got ${String((uiEvent as { kind?: string }).kind)}`)
    expect(uiEvent.method).toBe('select')
    expect(uiEvent.requestId).toBe('req-form')
    expect(uiEvent.sessionId).toBe(SID_UIFORM)
    expect(uiEvent.payload['form']).toBe(true)
    expect(uiEvent.payload['formQuestions']).toEqual(questions)
    expect(uiEvent.payload['allowCancel']).toBe(false)

    const payload = broadcastPayload(events)
    expect(payload).toBeDefined()
    expect(payload?.['form']).toBe(true)
    expect(payload?.['formQuestions']).toEqual(questions)
    expect(payload?.['allowCancel']).toBe(false)
    expect(payload?.['sessionId']).toBe(SID_UIFORM)
    expect(payload?.['requestId']).toBe('req-form')
    expect(payload?.['dialogKind']).toBe('select')
    // 与 ask-user 分支同构：不传 title/options（避免前端把 JSON payload 当下拉选项/标题）
    expect(payload?.['title']).toBeUndefined()
    expect(payload?.['options']).toBeUndefined()
    // 与既有富交互字段互不串扰
    expect(payload?.['askUser']).toBeUndefined()
    expect(payload?.['askUserQuestions']).toBeUndefined()
    expect(payload?.['scheduleCreate']).toBeUndefined()
    expect(payload?.['scheduleDraft']).toBeUndefined()
  })

  it('allowCancel 缺省 → 默认 true（与 askUserInteract 现状一致）', () => {
    const events = translate(
      selectEvent({ title: UI_FORM_MARKER, options: [JSON.stringify({ formQuestions: [{ type: 'text', question: 'q' }] })] }),
      SID_UIFORM,
    )
    const payload = broadcastPayload(events)
    expect(payload?.['allowCancel']).toBe(true)
  })

  it('expectTurn 显式 false → 条件落键：extension-ui kind 与广播帧 payload 均含 expectTurn:false', () => {
    const events = translate(
      selectEvent({ id: 'req-et-false', title: UI_FORM_MARKER, options: [JSON.stringify({ formQuestions: [{ type: 'text', question: 'q' }], expectTurn: false })] }),
      SID_UIFORM,
    )
    // 双事件一致（沿既有逐字段断言形态）：extension-ui kind 与前端广播帧同键
    expect(events).toHaveLength(2)
    const uiEvent = events[0]
    if (uiEvent.kind !== 'extension-ui') throw new Error(`expected extension-ui kind, got ${String((uiEvent as { kind?: string }).kind)}`)
    expect(uiEvent.payload['expectTurn']).toBe(false)

    const payload = broadcastPayload(events)
    expect(payload?.['form']).toBe(true)
    expect(payload?.['expectTurn']).toBe(false)
    // 与既有键互不串扰
    expect(payload?.['allowCancel']).toBe(true)
    expect(payload?.['formQuestions']).toEqual([{ type: 'text', question: 'q' }])
  })

  it('expectTurn 缺省 → 帧 payload 无该键（undefined 省键：存量断言与 pending {...r,...r.payload} 解包无需适配）', () => {
    const payload = broadcastPayload(selectTranslate(JSON.stringify({ formQuestions: [{ type: 'text', question: 'q' }] })))
    expect(payload).toBeDefined()
    expect(payload).not.toHaveProperty('expectTurn')
  })

  it('expectTurn 非 boolean（字符串 "false"）→ 不入帧（类型检查，与 renderer 侧 typeof === "boolean" 检查对齐）', () => {
    const payload = broadcastPayload(
      selectTranslate(JSON.stringify({ formQuestions: [{ type: 'text', question: 'q' }], expectTurn: 'false' })),
    )
    // form 帧照常产出，仅该键被检查拦截
    expect(payload?.['form']).toBe(true)
    expect(payload).not.toHaveProperty('expectTurn')
  })

  it('混合数组仅保留合法项（逐项过滤，不合法项剔除且合法项顺序保持）', () => {
    const validChoice = { type: 'choice', question: '合法单选', options: [{ label: 'A' }] }
    const invalidNoQuestion = { type: 'choice', options: [{ label: 'B' }] } // 缺 question
    const validText = { type: 'text', question: '合法文本' }
    const invalidBadOptions = { type: 'choice', question: 'options 非法', options: 'not-array' }
    const events = translate(
      selectEvent({
        title: UI_FORM_MARKER,
        options: [JSON.stringify({ formQuestions: [validChoice, invalidNoQuestion, validText, invalidBadOptions] })],
      }),
      SID_UIFORM,
    )

    const payload = broadcastPayload(events)
    expect(payload?.['form']).toBe(true)
    // 仅两项合法项保留，顺序与原数组一致
    expect(payload?.['formQuestions']).toEqual([validChoice, validText])
  })

  it('全不合法（合法 JSON 但每项都过不了 isFormQuestion）→ 降级普通 select', () => {
    const badPayload = JSON.stringify({ formQuestions: [{ type: 'choice', question: 'x', options: 42 }, 'not-a-question'] })
    const events = selectTranslate(badPayload)

    const payload = broadcastPayload(events)
    expect(payload).toBeDefined()
    expect(payload?.['form']).toBeUndefined()
    expect(payload?.['formQuestions']).toBeUndefined()
    // 降级 = plain dialog 形态：title/options 原样透传（options 经 .map(String)，前端 band 渲染）
    expect(payload?.['title']).toBe(UI_FORM_MARKER)
    expect(payload?.['options']).toEqual([badPayload])
    // 降级路径仍产 extension-ui kind（plain dialog 路径同款，select 挂起语义不丢）
    const uiEvent = events.find((e) => e.kind === 'extension-ui')
    expect(uiEvent).toBeDefined()
  })

  it('非 JSON payload → 降级普通 select', () => {
    const events = translate(selectEvent({ title: UI_FORM_MARKER, options: ['not-json{'] }), SID_UIFORM)

    const payload = broadcastPayload(events)
    expect(payload).toBeDefined()
    expect(payload?.['form']).toBeUndefined()
    expect(payload?.['options']).toEqual(['not-json{'])
  })

  it('formQuestions 非数组（合法 JSON 但字段形态错）→ 降级普通 select', () => {
    const events = selectTranslate(JSON.stringify({ formQuestions: { type: 'text', question: 'q' } }))
    expect(broadcastPayload(events)?.['form']).toBeUndefined()
  })

  it('formQuestions 空数组 → 降级普通 select（逐项过滤后合法项为 0）', () => {
    const events = selectTranslate(JSON.stringify({ formQuestions: [] }))
    expect(broadcastPayload(events)?.['form']).toBeUndefined()
  })

  it('confirm + title 碰巧是 marker（method≠select）→ 不进 marker 分支', () => {
    const events = translate(
      {
        type: 'extension_ui_request',
        method: 'confirm',
        id: 'req-confirm',
        title: UI_FORM_MARKER,
        message: 'sure?',
        options: [JSON.stringify({ formQuestions: makeValidQuestions() })],
      } as PiExtensionUiRequestEvent,
      SID_UIFORM,
    )

    const payload = broadcastPayload(events)
    expect(payload).toBeDefined()
    expect(payload?.['dialogKind']).toBe('confirm')
    expect(payload?.['form']).toBeUndefined()
  })

  it('普通 select（title 非 marker）→ 无 form 字段（不误伤普通下拉）', () => {
    const events = translate(selectEvent({ title: 'Pick a color', options: ['red', 'green'] }), SID_UIFORM)
    const payload = broadcastPayload(events)
    expect(payload?.['form']).toBeUndefined()
    expect(payload?.['options']).toEqual(['red', 'green'])
  })

  /** 辅助：marker title + 指定 payload 字符串翻译 */
  function selectTranslate(payloadJson: string): PiTranslatedEvent[] {
    return translate(selectEvent({ title: UI_FORM_MARKER, options: [payloadJson] }), SID_UIFORM)
  }
})
describe('EventAdapter form 帧的 pending 缓存编排入口（interpreter 路由）', () => {
  let sent: ServerMessage[]
  let send: (msg: ServerMessage) => void

  beforeEach(() => {
    sent = []
    send = (msg) => { sent.push(msg) }
  })

  it('extension-ui kind 经 interpreter 路由 onExtensionUIRequest（server 跟踪 + pending 缓存的编排入口）', () => {
    const onExtensionUIRequest = vi.fn()
    const interpreter = new EventInterpreter(SID_UIFORM, { send, onExtensionUIRequest })

    const questions = makeValidQuestions()
    const events = translate(
      selectEvent({ id: 'req-pending', title: UI_FORM_MARKER, options: [JSON.stringify({ formQuestions: questions })] }),
      SID_UIFORM,
    )
    interpreter.interpret(events)

    // onExtensionUIRequest 是 server 侧 trackRequest + pending 缓存的编排入口：
    // 携带完整 form payload（form/formQuestions/allowCancel），切回 session 后可经
    // extension.getPendingRequests 恢复
    expect(onExtensionUIRequest).toHaveBeenCalledTimes(1)
    const [requestId, sessionId, method, payload] = onExtensionUIRequest.mock.calls[0]
    expect(requestId).toBe('req-pending')
    expect(sessionId).toBe(SID_UIFORM)
    expect(method).toBe('select')
    expect(payload).toMatchObject({ form: true, allowCancel: true })
    expect(payload.formQuestions).toEqual(questions)

    // 广播帧同步送出（message kind 经 interpreter send）
    expect(sent).toHaveLength(1)
    expect(sent[0].type).toBe('extension.dialog')
  })
})
// ── 既有 marker 分支回归（legacy→form 归一上移 runtime：marker 命中即产 form 帧）──────────

describe('EventAdapter 既有 marker 分支回归（legacy 归一上移后）', () => {
  it('ASK_USER_MARKER → form:true 统一表单帧：questions 经 type 推断映射（有 options → choice、multiSelect → multi）', () => {
    const questions = [
      { header: 'db', question: '选哪个?', multiSelect: true, options: [{ label: 'PG' }] },
      { header: 'note', question: '备注?', context: 'ctx' },
    ]
    const events = translate(
      selectEvent({ title: ASK_USER_MARKER, options: [JSON.stringify({ questions, allowCancel: true })] }),
      SID_UIFORM,
    )
    const payload = broadcastPayload(events)
    expect(payload?.['form']).toBe(true)
    expect(payload?.['formQuestions']).toEqual([
      { type: 'choice', header: 'db', question: '选哪个?', options: [{ label: 'PG' }], multi: true },
      { type: 'text', header: 'note', question: '备注?', context: 'ctx' },
    ])
    // legacy 键不再透传（归一在 runtime 单点完成，renderer 只消费 view-ready 帧）
    expect(payload?.['askUser']).toBeUndefined()
    expect(payload?.['askUserQuestions']).toBeUndefined()
    expect(payload?.['allowCancel']).toBe(true)
  })

  it('ASK_USER_MARKER 非 boolean allowCancel（MF-1-14）→ 收窄回 true，不穿透类型标注', () => {
    const questions = [{ question: '备注?' }]
    // 旧版扩展序列化出字符串形态（?? 只挡 null/undefined，挡不住非 boolean 串）
    const events = translate(
      selectEvent({ title: ASK_USER_MARKER, options: [JSON.stringify({ questions, allowCancel: 'no' })] }),
      SID_UIFORM,
    )
    const payload = broadcastPayload(events)
    expect(payload?.['allowCancel']).toBe(true)
  })

  it('UI_FORM_MARKER 非 boolean allowCancel（MF-1-14）→ 收窄回 true（与 ask-user 分支同款检查）', () => {
    const questions = [{ type: 'text', question: '备注?' }]
    const events = translate(
      selectEvent({ title: UI_FORM_MARKER, options: [JSON.stringify({ formQuestions: questions, allowCancel: 0 })] }),
      SID_UIFORM,
    )
    const payload = broadcastPayload(events)
    expect(payload?.['allowCancel']).toBe(true)
  })

  it('SCHEDULE_CREATE_MARKER → form:true + 源键保留（scheduleCreate/scheduleDraft——FormOverlay 按挂载源分流应答形状）', () => {
    const draft = { kind: 'once', schedule: '0 0 9 19 9 *', prompt: '提醒我喝水', models: ['m1'] }
    const events = translate(
      selectEvent({ title: SCHEDULE_CREATE_MARKER, options: [JSON.stringify(draft)] }),
      SID_UIFORM,
    )
    const payload = broadcastPayload(events)
    expect(payload?.['form']).toBe(true)
    expect(payload?.['scheduleCreate']).toBe(true)
    expect(payload?.['scheduleDraft']).toEqual(draft)
    // scheduler 源不走 questions 面（FormOverlay 按 draft 分流）
    expect(payload?.['formQuestions']).toBeUndefined()
  })
})
// ── 1. live 链路（event-adapter）──────────────────────────────────────

describe('subagent-directive live 链路（event-adapter）', () => {
  it('message_end{custom, subagent-directive} → 附加 subagent.directive 广播（字段齐全 + sessionId）', () => {
    const messages = wireMessages(translate(messageEnd(DIRECTIVE_MESSAGE), SID_DIRECTIVE))

    // 既有 message.message_end 帧保持不变（generic 通路，customStart 已喂 reducer，此帧被
    // registry 端 custom 去双计跳过——不因新增广播改变）
    expect(messages.filter((m) => m.type === 'message.message_end')).toHaveLength(1)
    // ★ 新增定向广播
    const directive = messages.filter((m) => m.type === 'subagent.directive')
    expect(directive).toHaveLength(1)
    expect(directive[0]!.payload).toEqual({
      sessionId: SID_DIRECTIVE,
      subagentId: 'sub-abc-1',
      slug: 'build-api',
      direction: 'user',
      text: '刚才的测试结果再展开讲讲',
    })
  })

  it('message_start{custom, subagent-directive} → 仅 message.customStart，不产 subagent.directive（pi 双发防双广播）', () => {
    const messages = wireMessages(translate(messageStart(DIRECTIVE_MESSAGE), SID_DIRECTIVE))

    // generic customStart 通路不变（display:false → 前端不可见，可见气泡归 message_end 侧广播）
    const customStart = messages.filter((m) => m.type === 'message.customStart')
    expect(customStart).toHaveLength(1)
    // ★ 定向广播唯一产出点是 message_end——start 侧产出即为双广播 bug
    expect(messages.filter((m) => m.type === 'subagent.directive')).toHaveLength(0)
  })

  it('message_end{custom, 非 subagent-directive} → 无 subagent.directive（现状行为回归）', () => {
    const messages = wireMessages(translate(messageEnd({
      role: 'custom',
      customType: 'subagent-bg-notify',
      content: 'Subagent done',
      display: true,
      details: { id: 'job-1', status: 'done', agent: 'coder', startedAt: 1000 },
      timestamp: 1755900000000,
    }), SID_DIRECTIVE))

    expect(messages.filter((m) => m.type === 'message.message_end')).toHaveLength(1)
    expect(messages.filter((m) => m.type === 'subagent.directive')).toHaveLength(0)
  })

  it('message_end{subagent-directive, details 畸形} → 降级不广播（generic 通路不受影响）', () => {
    const cases: Array<{ name: string; details: unknown }> = [
      { name: '缺 slug', details: { subagentId: 'sub-1', direction: 'user' } },
      { name: 'direction 非 user', details: { subagentId: 'sub-1', slug: 's', direction: 'assistant' } },
      { name: 'subagentId 类型错', details: { subagentId: 123, slug: 's', direction: 'user' } },
      { name: 'details 为 null', details: null },
    ]
    for (const c of cases) {
      const messages = wireMessages(translate(messageEnd({
        ...DIRECTIVE_MESSAGE,
        details: c.details,
      }), SID_DIRECTIVE))
      expect(messages.filter((m) => m.type === 'subagent.directive'), c.name).toHaveLength(0)
      expect(messages.filter((m) => m.type === 'message.message_end'), c.name).toHaveLength(1)
    }
  })
})
// ── 2. reload 链路（entry-tree-builder ← mapSessionEntries）──────────

describe('subagent-directive reload 链路（rebuildHistoryFromEntries）', () => {
  it('JSONL 含 subagent-directive entry → 聊天流含定向消息项（形态 + 顺序 + display 覆写）', () => {
    const entries: PiSessionEntry[] = [
      {
        type: 'message', id: 'm1', parentId: null, timestamp: '2026-08-24T09:59:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: '派个 subagent' }], timestamp: 1755899940000 },
      },
      makeDirectiveEntry(),
      {
        type: 'message', id: 'm2', parentId: null, timestamp: '2026-08-24T10:01:00.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: '好的' }], timestamp: 1755900060000 },
      },
    ]

    const { messages } = rebuildHistoryFromEntries(entries, null)

    // user + system(定向) + assistant，顺序保留（关键规则 9：重开后定向气泡仍在原位）
    expect(messages.map((m) => m.role)).toEqual(['user', 'system', 'assistant'])
    const directive = messages[1]!
    // ★ U2b 渲染契约：custom system message 承载定向数据（customType 判别 + content=text +
    // details={subagentId,slug,direction} + display:true 覆写——false 是 pi TUI 语义）
    expect(directive.customType).toBe(SUBAGENT_DIRECTIVE_CUSTOM_TYPE)
    expect(directive.content).toBe('刚才的测试结果再展开讲讲')
    expect(directive.details).toEqual({ subagentId: 'sub-abc-1', slug: 'build-api', direction: 'user' })
    expect(directive.display).toBe(true)
    expect(directive.status).toBe('complete')
  })

  it('旧 session（无 subagent-directive entry）→ 零变化（bg-notify display 覆写不受影响）', () => {
    const entries: PiSessionEntry[] = [
      {
        type: 'message', id: 'm1', parentId: null, timestamp: '2026-08-24T09:59:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: '跑个后台任务' }], timestamp: 1755899940000 },
      },
      {
        type: 'custom_message', id: 'cm1', parentId: null, timestamp: '2026-08-24T10:00:00.000Z',
        customType: 'subagent-bg-notify',
        content: 'Subagent done',
        display: true, // pi 可能持久化 true——完成通知类覆写 false（既有行为）
        details: { id: 'job-1', status: 'done', agent: 'coder', startedAt: 1000 },
      },
    ]

    const { messages } = rebuildHistoryFromEntries(entries, null)

    expect(messages).toHaveLength(2)
    expect(messages.map((m) => m.role)).toEqual(['user', 'system'])
    // 完成通知类 display 覆写 false（既有 SSOT 行为不回归）
    expect(messages[1]!.customType).toBe('subagent-bg-notify')
    expect(messages[1]!.display).toBe(false)
  })

  it('details 畸形的 subagent-directive entry → display 透传不覆写（隐藏，与 live 降级对称），不崩溃', () => {
    const entries: PiSessionEntry[] = [makeDirectiveEntry({ details: { subagentId: 'sub-1' } })]

    const { messages } = rebuildHistoryFromEntries(entries, null)

    expect(messages).toHaveLength(1)
    expect(messages[0]!.customType).toBe(SUBAGENT_DIRECTIVE_CUSTOM_TYPE)
    // 畸形 → 不覆写，extension 落的 false 透传 → 前端隐藏（两链路对畸形数据一致不可见）
    expect(messages[0]!.display).toBe(false)
  })
})
// ── 3. live ≡ reload 双链路一致性（关键规则 9）───────────────────────

describe('subagent-directive live ≡ reload 字段一致性', () => {
  it('同一 entry 数据喂两条链路 → 广播 payload 与 reload 消息项 parse 结果字段相等', () => {
    // live：pi message_end 事件（extension sendMessage 后 pi emit 的 wire 形态）
    const liveMessages = wireMessages(translate(messageEnd(DIRECTIVE_MESSAGE), SID_DIRECTIVE))
    // 类型谓词收窄到 ServerMessage<'subagent.directive'>——payload 字段编译期即受
    // ServerMessageMap 契约校验（D5 收益），无需运行时字段存在性防御
    const broadcast = liveMessages.find(
      (m): m is ServerMessage<'subagent.directive'> => m.type === 'subagent.directive',
    )

    // reload：同一条消息在 session JSONL 的持久化形态（custom_message entry）
    const { messages } = rebuildHistoryFromEntries([makeDirectiveEntry()], null)
    const directiveMsg = messages.find((m) => m.customType === SUBAGENT_DIRECTIVE_CUSTOM_TYPE)

    expect(broadcast).toBeDefined()
    expect(directiveMsg).toBeDefined()
    const { subagentId, slug, direction, text, sessionId } = broadcast!.payload
    // ★ reload 消息项（content + details）经同一解析器还原出的定向数据 = 广播去掉 sessionId 的字段
    const reloadParsed = parseSubagentDirective(directiveMsg!.content, directiveMsg!.details)
    expect(reloadParsed).toEqual({ subagentId, slug, direction, text })
    // 广播必带 sessionId（架构约定 #7）
    expect(sessionId).toBe(SID_DIRECTIVE)
  })

  it('pi sendMessage 时序模拟：message_start → message_end 只产一次定向广播', () => {
    // pi sendMessage 无 triggerTurn 的真实事件序（0.84.1 dist agent-session.js:1093-1096）：
    // append entry 后连发 message_start + message_end（同一 message 对象）
    const startMessages = wireMessages(translate(messageStart(DIRECTIVE_MESSAGE), SID_DIRECTIVE))
    const endMessages = wireMessages(translate(messageEnd(DIRECTIVE_MESSAGE), SID_DIRECTIVE))

    const total = [...startMessages, ...endMessages].filter((m) => m.type === 'subagent.directive')
    // ★ 全事件流恰好一条定向广播（挂 message_end 单点 + start 不产，双发源头防双计）
    expect(total).toHaveLength(1)
  })
})
describe('event-adapter: setWidget GUI marker 检测', () => {
  it('NUL marker 编码的 GuiComponent → extension:widgetGui 帧', () => {
    const guiComponent = { type: 'stats-line', props: { items: [{ value: '3 turns' }] } }
    const encoded = [GUI_WIDGET_MARKER + JSON.stringify(guiComponent)]
    const event = makeSetWidgetEvent('todo', encoded)

    const results = translate(event, 'sess-1')

    const msg = results.find(r => r.kind === 'message') as
      { kind: 'message'; message: { type: string; payload: Record<string, unknown> } } | undefined

    expect(msg).toBeDefined()
    expect(msg!.message.type).toBe('extension:widgetGui')
    expect(msg!.message.payload.widgetKey).toBe('todo')
    // gui 字段应是解析后的 GuiComponent 对象
    const gui = msg!.message.payload.gui as { type: string; props: { items: unknown[] } }
    expect(gui.type).toBe('stats-line')
    expect(gui.props.items).toHaveLength(1)
  })

  it('v1.1 信封（GuiRenderResult：v + component + meta）→ 解包 gui + meta 透传', () => {
    const envelope = {
      v: 1,
      component: { type: 'list-tree', props: { numbered: true, items: [{ label: 'a', depth: 0 }] } },
      meta: { title: 'Todo', status: 'running', progress: { current: 1, total: 3 } },
    }
    const event = makeSetWidgetEvent('todo', [GUI_WIDGET_MARKER + JSON.stringify(envelope)])

    const results = translate(event, 'sess-1')

    const msg = results.find(r => r.kind === 'message') as
      { kind: 'message'; message: { type: string; payload: Record<string, unknown> } } | undefined

    expect(msg).toBeDefined()
    expect(msg!.message.type).toBe('extension:widgetGui')
    const gui = msg!.message.payload.gui as { type: string }
    // gui 是解包后的 component（非信封本身）
    expect(gui.type).toBe('list-tree')
    expect(msg!.message.payload.meta).toEqual({
      title: 'Todo',
      status: 'running',
      progress: { current: 1, total: 3 },
    })
  })

  it('v1.1 信封无 meta → payload 不带 meta 键', () => {
    const envelope = { v: 1, component: { type: 'stats-line', props: { items: [] } } }
    const event = makeSetWidgetEvent('goal', [GUI_WIDGET_MARKER + JSON.stringify(envelope)])
    const results = translate(event, 'sess-1')
    const msg = results.find(r => r.kind === 'message') as
      { kind: 'message'; message: { type: string; payload: Record<string, unknown> } } | undefined
    expect(msg).toBeDefined()
    expect('meta' in msg!.message.payload).toBe(false)
  })

  it('普通文本 widgetLines → 走原 stripAnsi 路径 extension:widget', () => {
    const event = makeSetWidgetEvent('todo', ['\x1b[32mDone\x1b[0m', 'Next: work'])

    const results = translate(event, 'sess-1')

    const msg = results.find(r => r.kind === 'message') as
      { kind: 'message'; message: { type: string; payload: Record<string, unknown> } } | undefined

    expect(msg).toBeDefined()
    expect(msg!.message.type).toBe('extension:widget')
    expect(msg!.message.payload.widgetKey).toBe('todo')
    // stripAnsi 后的纯文本行
    expect(msg!.message.payload.lines).toEqual(['Done', 'Next: work'])
  })

  it('marker 但 JSON 解析失败 → 降级 stripAnsi 路径', () => {
    const badJson = [GUI_WIDGET_MARKER + '{invalid json}']
    const event = makeSetWidgetEvent('todo', badJson)

    const results = translate(event, 'sess-1')

    const msg = results.find(r => r.kind === 'message') as
      { kind: 'message'; message: { type: string; payload: Record<string, unknown> } } | undefined

    expect(msg).toBeDefined()
    // 降级到普通 widget（不崩溃）
    expect(msg!.message.type).toBe('extension:widget')
  })

  it('marker JSON 合法但非 GuiComponent 形状（缺 type/props）→ 降级 stripAnsi 路径', () => {
    // 合法 JSON 但不是 GuiComponent（无 type 字符串 + props 对象）
    const badShape = [GUI_WIDGET_MARKER + JSON.stringify({ foo: 'bar', type: 42 })]
    const event = makeSetWidgetEvent('todo', badShape)

    const results = translate(event, 'sess-1')

    const msg = results.find(r => r.kind === 'message') as
      { kind: 'message'; message: { type: string; payload: Record<string, unknown> } } | undefined

    expect(msg).toBeDefined()
    expect(msg!.message.type).toBe('extension:widget')
  })
})
describe('event-adapter: handleToolExecutionUpdate details 提取', () => {
  it('partialResult 含 details.__gui__ → detail 提取 details 内容', () => {
    const partialResult = {
      details: {
        __gui__: { v: 1, component: { type: 'card', props: { body: [] } } },
        progress: 50,
      },
      content: 'working...',
    }
    const event = makeToolUpdateEvent('tc-1', partialResult)

    const results = translate(event, 'sess-1')

    const msg = results.find(r => r.kind === 'message') as
      { kind: 'message'; message: { type: string; payload: Record<string, unknown> } } | undefined

    expect(msg).toBeDefined()
    expect(msg!.message.type).toBe('message.tool_call_update')
    const detail = msg!.message.payload.detail as Record<string, unknown>
    // detail 应该提取了 partialResult.details（含 __gui__），而非整个 partialResult
    expect(detail.__gui__).toBeDefined()
    expect(detail.progress).toBe(50)
    // detail 不应包含 content（那是 partialResult 顶层的字段）
    expect(detail.content).toBeUndefined()
  })

  it('partialResult 无 details → fallback 用整个对象', () => {
    // subagent 的 progress 形态：partialResult 本身就是扁平的进度对象
    const partialResult = { currentTool: 'bash', turnCount: 3 }
    const event = makeToolUpdateEvent('tc-1', partialResult)

    const results = translate(event, 'sess-1')

    const msg = results.find(r => r.kind === 'message') as
      { kind: 'message'; message: { type: string; payload: Record<string, unknown> } } | undefined

    expect(msg).toBeDefined()
    const detail = msg!.message.payload.detail as Record<string, unknown>
    expect(detail.currentTool).toBe('bash')
    expect(detail.turnCount).toBe(3)
  })

  it('partialResult 为字符串 → detail 为字符串', () => {
    const event = makeToolUpdateEvent('tc-1', 'loading...')

    const results = translate(event, 'sess-1')

    const msg = results.find(r => r.kind === 'message') as
      { kind: 'message'; message: { type: string; payload: Record<string, unknown> } } | undefined

    expect(msg).toBeDefined()
    expect(msg!.message.payload.detail).toBe('loading...')
  })
})
describe('event-adapter: handleToolExecutionEnd outputRaw', () => {
  it('result.content 含 ANSI → outputRaw 保留原始 ANSI', () => {
    const result = {
      content: [{ type: 'text', text: '\x1b[32msuccess\x1b[0m' }],
      details: { __gui__: { v: 1, component: { type: 'stats-line', props: { items: [] } } } },
    }
    const event = makeToolEndEvent('tc-1', result)

    const results = translate(event, 'sess-1')

    const tcEnd = results.find(r => r.kind === 'tool-call-end') as
      PiTranslatedEvent & { kind: 'tool-call-end'; output: string; outputRaw?: string; details?: Record<string, unknown> }

    expect(tcEnd).toBeDefined()
    // output 已 stripAnsi
    expect(tcEnd.output).toBe('success')
    // outputRaw 保留原始 ANSI
    expect(tcEnd.outputRaw).toBe('\x1b[32msuccess\x1b[0m')
    // details 透传
    expect(tcEnd.details?.__gui__).toBeDefined()
  })
})
describe('event-adapter: ask-user ASK_USER_MARKER 检测 (U6-U8)', () => {
  it('U6: title=marker + options[0] 合法 JSON → form 统一表单帧（type 推断映射）+ extension-ui kind 事件', () => {
    const questions = [{ header: 'db', question: '选哪个?', options: [{ label: 'PG' }] }]
    const payload = JSON.stringify({ questions, allowCancel: false })
    const event = makeSelectEvent(ASK_USER_MARKER, [payload], 'req-askuser')

    const results = translate(event, 'sess-1')

    // extension-ui kind 事件必须存在（timeout-manager 据此注册 5min 超时）
    const extUi = findExtensionUi(results)
    expect(extUi).toBeDefined()

    // message 帧：extension.dialog + form=true + formQuestions（legacy 归一上移 runtime）
    const msg = findMessage(results)
    expect(msg).toBeDefined()
    expect(msg!.message.type).toBe('extension.dialog')
    expect(msg!.message.payload.form).toBe(true)
    expect(msg!.message.payload.dialogKind).toBe('select')
    expect(msg!.message.payload.requestId).toBe('req-askuser')
    expect(msg!.message.payload.formQuestions).toEqual([
      { type: 'choice', header: 'db', question: '选哪个?', options: [{ label: 'PG' }] },
    ])
    expect(msg!.message.payload.allowCancel).toBe(false)
    // ask-user 分支不传 options（避免前端把 JSON payload 当下拉选项）
    expect(msg!.message.payload.options).toBeUndefined()
    // legacy 键不再透传（归一在 runtime 单点完成）
    expect(msg!.message.payload.askUser).toBeUndefined()
    expect(msg!.message.payload.askUserQuestions).toBeUndefined()
    // 与 schedule-create 源键互不串扰
    expect(msg!.message.payload.scheduleCreate).toBeUndefined()
    expect(msg!.message.payload.scheduleDraft).toBeUndefined()
  })

  it('U7: 普通 select（title≠marker）→ options 透传 string[]（.map(String)，不拍扁）', () => {
    // pi select 真实格式：string[]，不是 {label,value} 对象数组
    const event = makeSelectEvent('Pick a color', ['red', 'green', 'blue'], 'req-normal')

    const results = translate(event, 'sess-1')

    const msg = findMessage(results)
    expect(msg).toBeDefined()
    expect(msg!.message.type).toBe('extension.dialog')
    expect(msg!.message.payload.dialogKind).toBe('select')
    expect(msg!.message.payload.title).toBe('Pick a color')
    // options 透传 string[]，不是 undefined[]（旧 .map(o=>o.label) bug）
    expect(msg!.message.payload.options).toEqual(['red', 'green', 'blue'])
    // 非 marker → 无 askUser 字段
    expect(msg!.message.payload.askUser).toBeUndefined()
  })

  it.each([
    ['options[0] 非法 JSON', ['not-valid-json{'], 'req-bad'],
    ['options 为空数组', [], 'req-empty'],
  ] as Array<[string, unknown[], string]>)('U8: title=marker 但 %s → 降级普通 select', (_desc, options, requestId) => {
    const event = makeSelectEvent(ASK_USER_MARKER, options, requestId)

    const results = translate(event, 'sess-1')

    const msg = findMessage(results)
    expect(msg).toBeDefined()
    expect(msg!.message.type).toBe('extension.dialog')
    expect(msg!.message.payload.dialogKind).toBe('select')
    // 降级为普通 select（无 askUser/askUserQuestions 字段）
    expect(msg!.message.payload.askUser).toBeUndefined()
    // 与 schedule-create 源键互不串扰
    expect(msg!.message.payload.scheduleCreate).toBeUndefined()
    // options 经 .map(String) 透传（空数组 → []）
    expect(msg!.message.payload.options).toEqual(options)
  })

  it('U8: title=marker 且 JSON 合法但 questions 为空数组 → 降级普通 select', () => {
    // S1 加固：空数组 [] 是 truthy，旧代码 if(questions) 会透传空 questions。
    // 修复后要求 .length > 0，否则降级。
    const payload = JSON.stringify({ questions: [], allowCancel: true })
    const event = makeSelectEvent(ASK_USER_MARKER, [payload], 'req-empty-q')

    const results = translate(event, 'sess-1')

    const msg = findMessage(results)
    expect(msg).toBeDefined()
    expect(msg!.message.payload.askUser).toBeUndefined()
  })

  it('U6: confirm/input/editor 不受 marker 检测影响（method≠select 不进 marker 分支）', () => {
    const event = {
      type: 'extension_ui_request',
      method: 'confirm',
      id: 'req-confirm',
      title: ASK_USER_MARKER,  // title 碰巧是 marker，但 method 不是 select
      message: 'sure?',
    } as PiEvent

    const results = translate(event, 'sess-1')

    const msg = findMessage(results)
    expect(msg).toBeDefined()
    expect(msg!.message.payload.dialogKind).toBe('confirm')
    expect(msg!.message.payload.askUser).toBeUndefined()
  })
})
describe('event-adapter: setWidget subagent-stream 前缀短路（路径 A-1）', () => {
  it('widgetKey=subagent-stream-<subagentId> → kind:subagent-stream + lines 全 String 化', () => {
    const event = makeUiRequest({
      method: 'setWidget',
      widgetKey: 'subagent-stream-rec-42',
      widgetLines: ['line one', 2],
    })

    const results = translate(event, 'sess-1')

    expect(results).toHaveLength(1)
    const stream = results[0] as Extract<PiTranslatedEvent, { kind: 'subagent-stream' }>
    expect(stream.kind).toBe('subagent-stream')
    expect(stream.sessionId).toBe('sess-1')
    expect(stream.subagentId).toBe('rec-42')
    expect(stream.lines).toEqual(['line one', '2'])
  })

  it('widgetLines 空 → lines 为 undefined（非空数组才映射）', () => {
    const event = makeUiRequest({
      method: 'setWidget',
      widgetKey: 'subagent-stream-rec-7',
      widgetLines: [],
    })

    const results = translate(event, 'sess-1')

    expect(results).toHaveLength(1)
    const stream = results[0] as Extract<PiTranslatedEvent, { kind: 'subagent-stream' }>
    expect(stream.subagentId).toBe('rec-7')
    expect(stream.lines).toBeUndefined()
  })
})
describe('event-adapter: notify level 映射补全（error / 缺省 info）', () => {
  it('notifyType=error → level:error', () => {
    const event = makeUiRequest({ method: 'notify', message: 'boom', notifyType: 'error' })
    const results = translate(event, 'sess-1')

    expect(results).toHaveLength(1)
    const msg = results[0] as Extract<PiTranslatedEvent, { kind: 'message' }>
    expect(msg.message.type).toBe('extension:notify')
    expect(msg.message.payload).toEqual({ sessionId: 'sess-1', message: 'boom', level: 'error' })
  })

  it('notifyType 缺省 → level:info；message 缺省 → 空串', () => {
    const event = makeUiRequest({ method: 'notify' })
    const results = translate(event, 'sess-1')

    const msg = results[0] as Extract<PiTranslatedEvent, { kind: 'message' }>
    expect(msg.message.payload).toEqual({ sessionId: 'sess-1', message: '', level: 'info' })
  })
})
describe('event-adapter: extension_ui_request 未知 method → noop 兜底', () => {
  it('method 不在已知集合且非 interactive → 单个 noop，无任何 WS 帧', () => {
    const results = translate(makeUiRequest({ method: 'totally_unknown' }), 'sess-1')

    expect(results).toHaveLength(1)
    expect(results[0]).toEqual({ kind: 'noop' })
  })
})
describe('event-adapter: schedule-create SCHEDULE_CREATE_MARKER 检测（第 4 marker 分支）', () => {
  it('合法 draft → 帧 scheduleCreate=true + scheduleDraft 字段保真 + extension-ui kind 事件', () => {
    const draft = makeFullDraft()
    const event = makeSelectEvent(SCHEDULE_CREATE_MARKER, [JSON.stringify(draft)], 'req-sched')

    const results = translate(event, 'sess-1')

    // extension-ui kind 事件必须存在（EventInterpreter pending 跟踪，S4）
    const extUi = findExtensionUi(results)
    expect(extUi).toBeDefined()

    // message 帧：extension.dialog + form=true（legacy 归一上移）+ scheduleCreate=true + scheduleDraft 透传
    const msg = findMessage(results)
    expect(msg).toBeDefined()
    expect(msg!.message.type).toBe('extension.dialog')
    expect(msg!.message.payload.form).toBe(true)
    expect(msg!.message.payload.scheduleCreate).toBe(true)
    expect(msg!.message.payload.dialogKind).toBe('select')
    expect(msg!.message.payload.requestId).toBe('req-sched')
    expect(msg!.message.payload.sessionId).toBe('sess-1')
    // scheduleDraft 字段保真（深比较全字段，含可选字段）
    expect(msg!.message.payload.scheduleDraft).toEqual(draft)
    // 与 ask-user 分支同构：不传 title/options（避免前端把 JSON payload 当下拉选项/标题）
    expect(msg!.message.payload.options).toBeUndefined()
    expect(msg!.message.payload.title).toBeUndefined()
    // 与 ask-user 字段互不串扰
    expect(msg!.message.payload.askUser).toBeUndefined()
    expect(msg!.message.payload.askUserQuestions).toBeUndefined()
  })

  it('最小合法 draft（仅必填字段）→ 翻译成功，可选字段缺省透传 undefined 不在场', () => {
    const draft: ScheduleDraft = { kind: 'once', schedule: '0 0 9 19 9 *', prompt: '提醒我喝水', models: ['m1'] }
    const event = makeSelectEvent(SCHEDULE_CREATE_MARKER, [JSON.stringify(draft)], 'req-min')

    const results = translate(event, 'sess-1')

    const msg = findMessage(results)
    expect(msg).toBeDefined()
    expect(msg!.message.payload.scheduleCreate).toBe(true)
    expect(msg!.message.payload.scheduleDraft).toEqual(draft)
  })

  it('once 模式 draft（schedule 为折叠 cron）→ 字段保真透传', () => {
    const draft: ScheduleDraft = {
      kind: 'once',
      schedule: '30 14 20 9 *',
      prompt: '跑一次数据备份',
      models: ['glm-5'],
      currentModel: 'glm-5',
    }
    const event = makeSelectEvent(SCHEDULE_CREATE_MARKER, [JSON.stringify(draft)], 'req-once')

    const results = translate(event, 'sess-1')

    const msg = findMessage(results)
    expect(msg).toBeDefined()
    expect(msg!.message.payload.scheduleDraft).toEqual(draft)
  })

  it('title=marker 但 options[0] 非法 JSON → 降级普通 select（无 scheduleCreate/scheduleDraft）', () => {
    const event = makeSelectEvent(SCHEDULE_CREATE_MARKER, ['not-valid-json{'], 'req-bad')

    const results = translate(event, 'sess-1')

    const msg = findMessage(results)
    expect(msg).toBeDefined()
    expect(msg!.message.type).toBe('extension.dialog')
    expect(msg!.message.payload.dialogKind).toBe('select')
    // 降级为普通 select（无 schedule-create 专有字段）
    expect(msg!.message.payload.scheduleCreate).toBeUndefined()
    expect(msg!.message.payload.scheduleDraft).toBeUndefined()
    // options 经 .map(String) 透传（普通 select 路径行为）
    expect(msg!.message.payload.options).toEqual(['not-valid-json{'])
    // 降级路径不产 extension-ui kind 差异：普通 select 同样产 extension-ui kind（plain dialog 路径）
    expect(findExtensionUi(results)).toBeDefined()
  })

  it('JSON 合法但 draft 缺必填字段（缺 prompt）→ 降级普通 select', () => {
    const badDraft = JSON.stringify({ kind: 'recurring', schedule: '0 9 * * *', models: ['m1'] })
    const event = makeSelectEvent(SCHEDULE_CREATE_MARKER, [badDraft], 'req-missing')

    const results = translate(event, 'sess-1')

    const msg = findMessage(results)
    expect(msg).toBeDefined()
    expect(msg!.message.payload.scheduleCreate).toBeUndefined()
    expect(msg!.message.payload.scheduleDraft).toBeUndefined()
    expect(msg!.message.payload.options).toEqual([badDraft])
  })

  it('JSON 合法但 draft models 非字符串数组 → 降级普通 select', () => {
    const badDraft = JSON.stringify({ kind: 'once', schedule: '0 0 9 19 9 *', prompt: 'x', models: 'glm-5' })
    const event = makeSelectEvent(SCHEDULE_CREATE_MARKER, [badDraft], 'req-bad-models')

    const results = translate(event, 'sess-1')

    const msg = findMessage(results)
    expect(msg).toBeDefined()
    expect(msg!.message.payload.scheduleCreate).toBeUndefined()
  })

  it('JSON 合法但 draft kind 非法值 → 降级普通 select', () => {
    const badDraft = JSON.stringify({ kind: 'daily', schedule: '0 9 * * *', prompt: 'x', models: [] })
    const event = makeSelectEvent(SCHEDULE_CREATE_MARKER, [badDraft], 'req-bad-kind')

    const results = translate(event, 'sess-1')

    const msg = findMessage(results)
    expect(msg).toBeDefined()
    expect(msg!.message.payload.scheduleCreate).toBeUndefined()
  })

  it('title=marker 但 options 为空数组 → 降级普通 select', () => {
    const event = makeSelectEvent(SCHEDULE_CREATE_MARKER, [], 'req-empty')

    const results = translate(event, 'sess-1')

    const msg = findMessage(results)
    expect(msg).toBeDefined()
    expect(msg!.message.payload.scheduleCreate).toBeUndefined()
    expect(msg!.message.payload.scheduleDraft).toBeUndefined()
  })

  it('confirm + title 碰巧是 marker（method≠select）→ 不进 marker 分支', () => {
    const event = {
      type: 'extension_ui_request',
      method: 'confirm',
      id: 'req-confirm',
      title: SCHEDULE_CREATE_MARKER,
      message: 'sure?',
    } as PiEvent

    const results = translate(event, 'sess-1')

    const msg = findMessage(results)
    expect(msg).toBeDefined()
    expect(msg!.message.payload.dialogKind).toBe('confirm')
    expect(msg!.message.payload.scheduleCreate).toBeUndefined()
  })

  it('普通 select（title 非 marker）→ 无 scheduleCreate 字段（不误伤普通下拉）', () => {
    const event = makeSelectEvent('Pick a color', ['red', 'green'], 'req-plain')

    const results = translate(event, 'sess-1')

    const msg = findMessage(results)
    expect(msg).toBeDefined()
    expect(msg!.message.payload.options).toEqual(['red', 'green'])
    expect(msg!.message.payload.scheduleCreate).toBeUndefined()
    expect(msg!.message.payload.scheduleDraft).toBeUndefined()
  })
})
});

// ── card-09-2 §5：cross-session-send 的 live ≡ reload 构造性等价 ───────────
// 同一条 custom_message entry：live 经 core applyEntry（channel='live'），reload 经
// mapSessionEntries（channel='reload'）→ lift → 同一 reducer。resolveNoticeDisplay 对本
// customType 不读 channel（非 result / 非 dualReader），两链逐字段同值。

describe('cross-session-send live ≡ reload 字段一致性（card-09-2 §5）', () => {
  const CROSS_DETAILS = {
    schemaVersion: 1,
    kind: 'agent-cross-session-send',
    sourceSessionId: 'source-session-1',
    sourceLabel: '需求梳理会话',
    sourceKind: 'agent',
    targetSessionId: 'target-session-1',
    deliveryId: 'delivery-1',
    sentAt: '2026-12-08T10:00:00.000Z',
  }

  function crossSendEntry(): PiSessionCustomMessageEntry {
    return {
      type: 'custom_message',
      id: 'cm-cross-equiv-1',
      parentId: null,
      timestamp: '2026-12-08T10:00:00.000Z',
      customType: SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE,
      content: '请把这段需求展开讲讲',
      display: false, // pi 持久化值；登记表覆写为 true（两链路同值）
      details: CROSS_DETAILS,
    }
  }

  it('同一 entry：reload 派生与 live 全字段相等（role/customType/details/display/content）', () => {
    const entry = crossSendEntry()
    // live：单条喂 core reducer（message.customStart / message_end 回声同入口）
    const live = applyEntry(createInitialChatViewState(), entry as unknown as PiEntry).messages[0]!
    // reload：JSONL → mapSessionEntries → convertPiHistory(lift + replayEntries)
    const reloaded = rebuildHistoryFromEntries([entry], null).messages[0]!

    for (const key of ['role', 'customType', 'details', 'display', 'content'] as const) {
      expect(reloaded[key], key).toEqual(live[key])
    }
    // 防「两边同归于空 / 同归于隐藏」的假等价：显式断言可见性与载荷非空原样
    expect(reloaded.role).toBe('system')
    expect(reloaded.customType).toBe(SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE)
    expect(reloaded.display).toBe(true)
    expect(reloaded.details).toEqual(CROSS_DETAILS)
    expect(reloaded.content).toBe('请把这段需求展开讲讲')
    // 完整 Message 亦同构（id/timestamp/status 均从同一 entry 派生）
    expect(reloaded).toEqual(live)
  })
})
}



const MAIN_SID = 'main-route-1'
const REC_ID = 'rec-route-1'

function bridgeCtx(overrides: Partial<BridgeCallContext> = {}): BridgeCallContext {
  return {
    principal: { kind: 'main', processInstanceId: 'p1', runtimeEpoch: 'e' },
    processInstanceId: 'p1',
    ownerSessionId: MAIN_SID,
    callerSessionId: MAIN_SID,
    actor: { kind: 'main' },
    signal: new AbortController().signal,
    features: ['commands'],
    ...overrides,
  }
}

function assistantBatch(): { lines: string[]; message: Record<string, unknown> } {
  const message = { role: 'assistant', content: [{ type: 'text', text: 'hi' }], stopReason: 'end_turn', timestamp: 2 }
  return {
    lines: [
      JSON.stringify({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: 1 } }),
      JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hi' } }),
      JSON.stringify({ type: 'message_end', message }),
    ],
    message,
  }
}

describe('subagent raw stdout × host-bridge 直喂 tee（替代 EventAdapter custom message 双帧路由）', () => {
  const hubs: SubagentStreamHub[] = []

  afterEach(() => {
    for (const hub of hubs.splice(0)) hub.disposeAll()
  })

  function makeHub(published: Array<{ sid: string; msg: ServerMessage }>, mirrorWrites: Buffer[]): SubagentStreamHub {
    const hub = new SubagentStreamHub({
      publish: (sid, msg) => published.push({ sid, msg }),
      createLog: () => ({
        write: (buf) => mirrorWrites.push(Buffer.from(buf)),
        end: () => {},
      }),
      warn: () => {},
    })
    hubs.push(hub)
    return hub
  }

  it('bridge 一批行只喂 tee 1 次（chunk / entry / 镜像各恰好一次），经显式注入 hub 落位', async () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const mirrorWrites: Buffer[] = []
    const hub = makeHub(published, mirrorWrites)
    const router = new MethodRouter()
    registerSubagentRawStdoutBridgeMethod(router, (sid, payload) => hub.feed(sid, payload))

    const batch = assistantBatch()
    const outcome = await router.dispatch('subagent.raw_stdout', { subagentId: REC_ID, mainSessionId: MAIN_SID, lines: batch.lines }, bridgeCtx())
    expect(outcome).toEqual({ ok: true, value: { ok: true } })

    const chunks = published.filter((p) => p.msg.type === 'subagent.stream_chunk')
    expect(chunks).toHaveLength(1)
    expect(chunks[0].msg.payload).toEqual({
      sessionId: subagentVirtualId(MAIN_SID, REC_ID),
      subagentId: REC_ID,
      msgSeq: 1,
      deltaSeq: 0,
      delta: 'hi',
    })
    const appended = published.filter((p) => p.msg.type === 'session.subagentEntriesAppended')
    expect(appended).toHaveLength(1)
    expect(mirrorWrites).toHaveLength(3)
    expect(hub.recordCount).toBe(1)
  })

  it('tee feed 后 session.subagentEntriesAppended 与 stream_delta 广播 wire 逐字段不变', async () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const hub = makeHub(published, [])
    const router = new MethodRouter()
    registerSubagentRawStdoutBridgeMethod(router, (sid, payload) => hub.feed(sid, payload))

    const batch = assistantBatch()
    const outcome = await router.dispatch('subagent.raw_stdout', { subagentId: REC_ID, mainSessionId: MAIN_SID, lines: batch.lines }, bridgeCtx())
    expect(outcome.ok).toBe(true)

    const appendedMsg = published.find((p) => p.msg.type === 'session.subagentEntriesAppended')?.msg
    expect(appendedMsg).toBeDefined()
    expect(Object.keys(appendedMsg!)).toEqual(['type', 'payload'])
    const payload = appendedMsg!.payload as Record<string, unknown>
    expect(Object.keys(payload).sort()).toEqual(['entries', 'sessionId', 'subagentId'])
    expect(payload.sessionId).toBe(MAIN_SID)
    expect(payload.subagentId).toBe(REC_ID)
    const entries = payload.entries as Array<Record<string, unknown>>
    expect(entries).toHaveLength(1)
    expect(Object.keys(entries[0]).sort()).toEqual(['message', 'parentId', 'timestamp', 'type'])
    expect(entries[0].type).toBe('message')
    expect(entries[0].parentId).toBeNull()
    expect(typeof entries[0].timestamp).toBe('string')
    expect(entries[0].message).toEqual(batch.message)
    expect(published.find((p) => p.msg.type === 'session.subagentEntriesAppended')?.sid).toBe(MAIN_SID)

    const clearMsg = published.find((p) => p.msg.type === 'subagent.stream_delta')?.msg
    expect(clearMsg?.payload).toEqual({
      sessionId: subagentVirtualId(MAIN_SID, REC_ID),
      subagentId: REC_ID,
      lines: undefined,
      msgSeq: 1,
    })
  })

  it('畸形载荷 → invalid_params 且不建 tee；空 lines → 成功且不建 tee', async () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const hub = makeHub(published, [])
    const router = new MethodRouter()
    registerSubagentRawStdoutBridgeMethod(router, (sid, payload) => hub.feed(sid, payload))

    const malformed: unknown[] = [
      undefined,
      null,
      'x',
      {},
      { subagentId: '', lines: ['a'] },
      { subagentId: REC_ID },
      { subagentId: REC_ID, lines: 'a' },
      { subagentId: REC_ID, lines: [1, 2] },
    ]
    for (const params of malformed) {
      const outcome = await router.dispatch('subagent.raw_stdout', params, bridgeCtx())
      expect(outcome.ok).toBe(false)
      if (!outcome.ok) expect(outcome.error.code).toBe('invalid_params')
    }
    expect(hub.recordCount).toBe(0)

    const missingMain = await router.dispatch('subagent.raw_stdout', { subagentId: REC_ID, lines: [] }, bridgeCtx())
    expect(missingMain.ok).toBe(false)
    if (!missingMain.ok) expect(missingMain.error.code).toBe('not_authorized')
    const empty = await router.dispatch('subagent.raw_stdout', { subagentId: REC_ID, mainSessionId: MAIN_SID, lines: [] }, bridgeCtx())
    expect(empty).toEqual({ ok: true, value: { ok: true } })
    expect(hub.recordCount).toBe(0)
    expect(published).toHaveLength(0)
  })

  it('EventAdapter 不再旁路 subagent-raw-stdout custom 帧：message_start/message_end 均不喂 tee', () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const hub = makeHub(published, [])
    const interpret = vi.fn()
    const adapter = new EventAdapter(MAIN_SID, interpret)

    adapter.attach({
      onEvent(listener): () => void {
        listener({
          type: 'message_start',
          message: { role: 'user', customType: 'subagent-raw-stdout', content: '', details: { subagentId: REC_ID, lines: assistantBatch().lines } },
        })
        listener({
          type: 'message_end',
          message: { role: 'user', customType: 'subagent-raw-stdout', content: '', details: { subagentId: REC_ID, lines: assistantBatch().lines } },
        })
        return () => {}
      },
    })

    expect(published).toHaveLength(0)
    expect(hub.recordCount).toBe(0)
    expect(interpret).toHaveBeenCalled()
  })
})
