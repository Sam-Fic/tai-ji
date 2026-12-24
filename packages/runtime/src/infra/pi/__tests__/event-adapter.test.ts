import { setLogReportSink, LOG_REPORT_NACK } from '../../../services/session/log-report-router.js';
import { setWorkflowNextServices } from '../../../services/workflow-next/event-ingestion.js';
import { EventAdapter, translate, type PiEventClient } from '../event-adapter.js';
import { stripAnsi } from '../normalize-tool-result.js';
import { PiAgentEndEvent, PiAgentSettledEvent, PiEntryAppendedEvent, PiHistoryMessage, PiMessageEndEvent, PiMessageUpdateEvent, PiSessionBranchSummaryEntry, PiSessionCompactionEntry, PiSessionCustomEntry, PiSessionCustomMessageEntry, PiSessionLabelEntry, PiSessionMessageEntry, PiTurnStartEvent, type PiEvent, type PiExtensionUiRequestEvent, type PiSessionEntry } from '../pi-protocol.js';
import { applyEntryEndTimes, computeActivePathEntries, mapSessionEntries } from '../session-entry-mapper.js';
import { expectCompleteMessage } from './event-adapter-test-helpers';
import type { Message } from '@taiji/shared';
import { ARTIFACT_MARKER, LOG_REPORT_ACK, SUBAGENT_LOG_MARKER, type SubagentLogReport } from '@zhushanwen/extension-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
