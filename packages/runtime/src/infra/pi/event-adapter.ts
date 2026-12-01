/**
 * EventAdapter — 纯翻译器：pi subprocess RPC 事件 → PiTranslatedEvent[]。
 *
 * [R1 重构] 本文件是 infra 层，只做「翻译」，不做任何业务编排副作用：
 *   ✗ 不调 plugin hook（onBeforeToolCall/onAfterToolResult）
 *   ✗ 不做 file_changes baseline diff（snapshotGitStatus/diffSnapshots）
 *   ✗ 不回写 session 状态（context.update / thinkingLevel 缓存）
 *   ✗ 不路由 status/extension-ui 到 server
 *   ✗ 不持有可变态（currentMessageId/writeContents/diffChain 帧序态全在 interpreter）
 *   ✓ 只产出结构化中间事件（PiTranslatedEvent[]），交由 service 层 EventInterpreter 编排。
 *
 * pi RPC events have this structure:
 * - `message_update` = `{type, assistantMessageEvent, usage?}`（wire 恒无顶层 message——RPC
 *   toJsonEvent 剥离，见 pi-protocol.ts PiMessageUpdateEvent 注释）with nested
 *   `assistantMessageEvent` containing `type`, `delta`, `contentIndex`
 *   - sub-types: text_start, text_delta, text_end, thinking_start, thinking_delta,
 *     thinking_end, toolcall_start, toolcall_delta, toolcall_end（toolCall.id 锚点）, error
 * - `message_start` / `message_end` with `message` containing role, content, usage, stopReason
 * - `agent_start` / `turn_start` / `turn_end` / `agent_end` for lifecycle
 * - `extension_ui_request` for tool approvals etc.
 *
 * Each session gets its own adapter instance. translate() is stateless（一个 pi 事件
 * 产出一组中间事件），可变态由 EventInterpreter 持有。
 */
import type { ServerMessage, ServerMessageType, ExtensionInteractMethod, PiMessageEntry, PiToolCallEntryForm } from '@taiji/shared'
import { EXTENSION_EVENTS, SUBAGENT_DIRECTIVE_CUSTOM_TYPE, parseSubagentDirective, formatTurnErrorPresentation, TRUNCATED_STOP_REASONS, buildNoticeFrame } from '@taiji/shared'
import { GUI_WIDGET_MARKER, ASK_USER_MARKER, SESSION_MANAGER_MARKER, SESSION_MANAGER_ACTIONS, SCHEDULE_CREATE_MARKER, PLAN_REVIEW_MARKER, UI_FORM_MARKER, SUBAGENT_JOURNAL_MARKER, JOURNAL_REPORT_ACK, CANVAS_MARKER, PERMISSION_APPROVAL_TITLE, isCanvasMarkerRequest, isGuiComponent, isGuiRenderResult, isScheduleDraft, isFormQuestion, isSubagentJournalReport } from '@zhushanwen/extension-protocol'
import type { SessionManagerAction } from '@zhushanwen/extension-protocol'
import type { PiEventListener } from '../../services/ports/pi-engine.js'
import type { PiTranslatedEvent } from '../../services/session/types.js'
// [event-push-channel] journal 事件报告路由单例：marker 旁路送达派生视图（同款 module 单例形态）
import { routeJournalReport } from '../../services/session/journal-report-router.js'
import { randomUUID } from 'node:crypto'
import { stripAnsi, normalizePiToolResult } from './normalize-tool-result.js'
import { INTERACTIVE_UI_METHOD_SET } from './pi-protocol.js'
import type {
  PiEvent,
  PiMessageStartEvent,
  PiMessageUpdateEvent,
  PiMessageEndEvent,
  PiTurnStartEvent,
  PiAgentEndEvent,
  PiToolExecutionStartEvent,
  PiToolExecutionUpdateEvent,
  PiToolExecutionEndEvent,
  PiTurnEndEvent,
  PiExtensionUiRequestEvent,
  PiExtensionErrorEvent,
  PiAutoRetryStartEvent,
  PiAutoRetryEndEvent,
  PiSessionInfoChangedEvent,
  PiThinkingLevelChangedEvent,
  PiStatusEvent,
  PiErrorEvent,
  PiCompactionStartEvent,
  PiCompactionEndEvent,
  PiAgentSettledEvent,
  PiEntryAppendedEvent,
  PiAssistantMessageSubEvent,
  PiErrorSubEvent,
  PiToolcallEndSubEvent,
} from './pi-protocol.js'

// ── Sub-handler types ──────────────────────────────────────────────
//
// [ADR-0037] translate() 入参用 pi-protocol.ts 的 PiEvent 联合类型（真契约）。
// 每个 handler 入参窄化为对应的 Pi*Event interface（如 handleToolExecutionEnd →
// PiToolExecutionEndEvent）。pi 升级时若新增事件类型，PiEvent 联合的 exhaustive
// 检查会提示补 handler 或登记到 NULL_EVENTS。
// 对未知事件类型（联合外）translate() 走 default warn + return []（见文件末尾）。

const STOP_REASON_MAP: Record<string, string> = {
  stop: 'end_turn',
  end_turn: 'end_turn',
  length: 'max_tokens',
  max_tokens: 'max_tokens',
  toolUse: 'tool_use',
  tool_use: 'tool_use',
  error: 'error',
  aborted: 'aborted',
  cancelled: 'aborted',
  content_filter: 'content_filter',
}

/**
 * Interactive extension UI dialog methods 词表本体已迁 pi-protocol.ts（INTERACTIVE_UI_METHODS，
 * as const satisfies 编译期穷举形态 + pi 源码锚点随迁；handleExtensionUIRequest 与
 * silence-matrix 两消费方统一查其派生 INTERACTIVE_UI_METHOD_SET）。
 */

/**
 * 扩展交互表面 kind 词表（pi1-disposition-chat-flow D6①，三值）：dialog / notify / widget——
 * 每值物化于一族 WS 消息并驱动前端路由（值值有消费点，无死值；set_editor_text 是
 * runtime/前端内部状态上报，不进本词表、出口与载荷维持现状——见映射表各行归类）。
 * 词表止点：本类型是 kind 词表在仓内的唯一驻留点（合法持有点），taiji 协议侧（WS 载荷、
 * 前端路由）不出现 kind 字段——kind 经下方帧类型映射物化为消息类型本身。
 * 以类型联合驻留而非值常量 + typeof 派生：三出口按 pi method 分发、帧类型经
 * EXTENSION_UI_KIND_FRAME 静态映射，词表无运行时值消费点（type-only 值常量是 lint 红形态）。
 * [HISTORICAL] bridge 通道分支（bridgeEvent/bridgeIntercept 候选值）随 plugin-bridge 整体
 * 退役消失（D7①），终态需求方为零，词表按实有值声明。
 */
type ExtensionUiKind = 'dialog' | 'notify' | 'widget'

/**
 * kind → WS 消息族主帧类型（D6②：三值各对应一族 WS 消息；消费点 = 下方三个翻译出口经本表
 * 取帧类型——dialog 出口 extensionDialogBroadcast / notify 出口 translateNotifyRequest /
 * widget 出口 translateSetWidgetRequest 纯文本分支。widget 族的 widgetGui 分支与 subagent-stream
 * 内部事件是同族细化帧，不占词表值）。Record 键集穷尽：词表新值缺帧类型即编译红。
 */
const EXTENSION_UI_KIND_FRAME: Record<ExtensionUiKind, ServerMessageType> = {
  dialog: EXTENSION_EVENTS.DIALOG as ServerMessageType,
  notify: EXTENSION_EVENTS.NOTIFY as ServerMessageType,
  widget: EXTENSION_EVENTS.WIDGET as ServerMessageType,
}

/**
 * base-tool-enhance 后台任务的 custom 消息类型（权威源：extensions/universal/
 * base-tool-enhance/src/background/notify.ts BACKGROUND_BASH_CUSTOM_TYPE；runtime 侧
 * 不 import extension 源码，字面量 + 注释登记）。exit 边沿 notify（pi.sendMessage
 * customType background-bash）经 message_start 到达。
 */
const BACKGROUND_BASH_CUSTOM_TYPE = 'background-bash'
/** base-tool-enhance override 的 bash 工具名（spawn 路径的 tool_execution_end 锚点）。 */
const BASH_TOOL_NAME = 'bash'

// ── Sub-handlers（纯函数：PiEvent → PiTranslatedEvent[]，无副作用）────────

// [RT-2#2] assistantMessageEvent 的形状以 pi-protocol.ts 的 PiAssistantMessageSubEvent
// 判别联合为单一声明（PiErrorSubEvent.error.errorMessage 承载人类可读错误文本）。
// 曾在此维护摊平的本地 `PiMessageUpdateSub`（含 wire 上不存在的 `content?: string`），
// `as` 转换使声明与 pi 实发形状的失配逃过类型检查——error 变体读 sub.content 恒
// undefined，provider 真错文本（401/限流/上下文溢出）永不显形。

/**
 * contentIndex 可选锚点：undefined 时不产字段（payload 形态稳定）。
 * text/thinking delta 的 contentIndex 透传是 D-2 token coalescing（W12 DeltaBuffer 合帧）
 * 的有序插入锚点。
 */
function contentIndexAnchor(contentIndex: number | undefined): { contentIndex?: number } {
  return contentIndex !== undefined ? { contentIndex } : {}
}

/** text/thinking delta 帧（delta 缺省空串 + contentIndex 锚点，两 case 载荷形态同构） */
function deltaUpdateMessage(
  type: 'message.text_delta' | 'message.thinking_delta',
  sid: string,
  delta: string | undefined,
  contentIndex: number | undefined,
): PiTranslatedEvent[] {
  return [{
    kind: 'message',
    message: { type, payload: { sessionId: sid, delta: delta ?? '', ...contentIndexAnchor(contentIndex) } },
  }]
}

/**
 * message_update.error 子事件翻译（FR-5 / RT-2#2）：streaming error 以 message.stream_error
 * 呈现。payload 形状与 protocol 契约对齐：content（人类可读）+ kind（分类，可选）。
 * wire 真实字段 = {reason:'aborted'|'error', error:{errorMessage?}}（PiErrorSubEvent）：
 * content 读 error.errorMessage（缺失回退 reason），kind 透传 reason（运行时若 pi 新增
 * reason 值仍如实分类）。
 */
function handleStreamErrorSub(sub: PiErrorSubEvent, sid: string): PiTranslatedEvent[] {
  // aborted（用户中止）降级 noop，不产 stream_error 帧：中止不是流错误——pi 对中止的
  // 权威收尾通路是 message_end/agent_end 携带的 stopReason='aborted'（→ 前端
  // message.complete{stopReason:'aborted'}，complete 终态非 error）。此处若产帧，前端
  // finalizeSession('stream_error') 会把主动中止错标为 error 红条，且 errorMessage 缺失时
  // 原始枚举串 'aborted' 经 content 直进用户可见错误文本。
  // [HISTORICAL] 本分支曾硬编码 kind='error'，使 provider 真错文本（401/限流/上下文溢出）
  // 永久不显形——RT-2#2 改读 wire 真实字段后修复。
  if (sub.reason === 'aborted') return [{ kind: 'noop' }]
  // U3/AX5 出站错误结构化映射（凭据缺失形态）：pi 透传的 `No API key` 文本（checkAuth
  // / pi-ai 出站构造，词表见 @taiji/shared PI_CREDENTIAL_MISSING_PREFIX）替换为
  // 含端点名与恢复指引的呈现；非命中文本原样透传（组合单点 formatTurnErrorPresentation，
  // 与 message.complete errorMessage 出口及重放链 reducer 同实现）。
  const rawStreamError = sub.error?.errorMessage ?? sub.reason
  const content = formatTurnErrorPresentation(rawStreamError)
  return [
    { kind: 'message', message: { type: 'message.stream_error', payload: { sessionId: sid, content, kind: sub.reason } } },
    // [chat-log T-b2] stream-error 提示行记录化双发（api.md 登记表 notice 行 / 对账表
    // 「错误气泡与错误文本」行）：错误气泡由 core 的 stream_error handler 承担呈现
    // （无 pi 体的传输层错误 → notice{stream-error} + turn_complete{error}），记录帧是
    // 该事实的日志载体（重同步可得）。投影归 core notice handler 的 kind 映射。
    { kind: 'message', message: buildNoticeFrame(sid, { kind: 'stream-error', text: content }) },
  ]
}

/** message_update — streaming text/thinking deltas and stream errors */
function handleMessageUpdate(event: PiMessageUpdateEvent, sid: string): PiTranslatedEvent[] {
  // wire 帧经 JSON 解析，assistantMessageEvent 运行时可能缺位——保留检查，不用 as 断言
  const sub: PiAssistantMessageSubEvent | undefined = event.assistantMessageEvent
  if (!sub) return [{ kind: 'noop' }]

  // 判别收窄的 const 别名：union 已覆盖全部成员（含 error），default 分支 sub 静态收窄为 never，
  // 直接读 sub.type 触 TS2339——警告日志改引别名（运行时 pi 新增子类型仍落 default 分支）
  const subType = sub.type
  switch (subType) {
    case 'text_delta':
      return deltaUpdateMessage('message.text_delta', sid, sub.delta, sub.contentIndex)
    case 'thinking_start':
      // composer-genstats-ttft（设计 §3.2 首输出结算）：追加 llm-first-output——既有
      // message.thinking_start 帧行为不变（单事件可产多 translated event，同 ask-user
      // extension-ui + broadcast 成对模式）；reasoning 模型 thinking 流常先于 text 流到达。
      return [
        { kind: 'message', message: { type: 'message.thinking_start', payload: { sessionId: sid, ...contentIndexAnchor(sub.contentIndex) } } },
        { kind: 'llm-first-output', sessionId: sid },
      ]
    case 'thinking_delta':
      // 微项 1（wave:perf-w07）：contentIndex 透传对齐 text_delta——为 D-2 token coalescing（W12
      // DeltaBuffer 合帧）保住 thinking 块的有序插入锚点；renderer 现状 handler 未消费该字段，多余字段无害。
      return deltaUpdateMessage('message.thinking_delta', sid, sub.delta, sub.contentIndex)
    case 'thinking_end':
      // [过渡期] legacy 帧保持双发（message.thinking_end 携带 endTime，core 侧闭合标记与
      // 时长派生的现状来源；退役随 perf-batch 枝的 TAIJI_CHAT_LOG_DELTA_MODE 收口）。
      // chat-log T-b1 追加 block-end 中间事件：思考块闭合全量体 → message.block_end 记录帧
      // （pi thinking_end 无 contentIndex——interpreter 按 FIFO 取本回合最早未闭合的思考块）。
      return [
        { kind: 'message', message: { type: 'message.thinking_end', payload: { sessionId: sid } } },
        { kind: 'block-end', blockType: 'thinking', contentIndex: undefined },
      ]
    case 'toolcall_end':
      return handleToolcallEnd(sub)
    case 'text_start':
    case 'toolcall_start':
      // composer-genstats-ttft（设计 §3.2）：原 noop 翻译保留（无前端行为），追加
      // llm-first-output 首输出信号——纯 tool_call 响应无 text_start，toolcall_start 是
      // 该形态下唯一首输出子类型。delta 子类型不产（否决表 E：pi-ai 全族流式实现凡产
      // delta 必先产对应 *_start，interpreter 侧无兜底钩，PS-47 探针检查）。
      return [{ kind: 'noop' }, { kind: 'llm-first-output', sessionId: sid }]
    case 'toolcall_delta': case 'text_end':
      // chat-log T-b1：文本块闭合（pi text_end 带 contentIndex）→ block-end 中间事件，
      // interpreter 合成 message.block_end 记录帧（权威全量体）。
      return [{ kind: 'block-end', blockType: 'text', contentIndex: sub.contentIndex }]
    case 'error':
      return handleStreamErrorSub(sub, sid)
    default:
      console.warn('[EventAdapter] Unhandled message_update sub-type:', subType)
      return [{ kind: 'noop' }]
  }
}

/**
 * message_update.toolcall_end — toolCall 块顺序锚点（§11 检查点 3）。
 *
 * pi 在模型流输出 tool_use 时发 toolcall_*（带 contentIndex），远早于 tool_execution_start
 * （工具执行时，无 contentIndex）。toolCall 块若由 tool_execution_start 驱动，同 turn 内
 * text 在 tool 之后时顺序会错位（text_delta 先到、toolCall 后到）。
 *
 * 提取点 = toolcall_end（W3 修正，非 toolcall_start）：wire 上 toolcall_start 只有
 * {type, contentIndex}——pi-ai AssistantMessageEvent 的 partial（含 content[contentIndex].id）
 * 被 RPC toJsonEvent 剥离（dist/modes/json-event.js:6-10），旧代码从
 * event.message?.content?.[contentIndex]?.id 提取恒 undefined（wire 无顶层 message，
 * 单测 mock 自带该字段故测试绿生产死）。toolcall_end 携带完整 toolCall 对象
 * （{type:'toolCall', id, name, arguments}，pi-ai types.d.ts:405-409 + 244-250，非 partial
 * 字段不被剥离）。实测 0.84.1：toolCall.id 与后续 tool_execution_start.toolCallId 同值；
 * toolcall_end（LLM 流中工具参数输出完成）仍远早于 tool_execution_start（assistant
 * message 完成后才开始执行工具），顺序锚点语义不变。
 * 此处产出 tool-call-index 中间事件（toolCallId + contentIndex），interpreter 缓存后
 * 在 tool-call-start 到达时附到 tool_call_start WS 帧，前端按 contentIndex 有序插入。
 */
function handleToolcallEnd(sub: PiToolcallEndSubEvent): PiTranslatedEvent[] {
  const toolCallId = sub.toolCall?.id
  const contentIndex = sub.contentIndex
  if (toolCallId !== undefined && contentIndex !== undefined) {
    return [{ kind: 'tool-call-index', toolCallId, contentIndex }]
  }
  return [{ kind: 'noop' }]
}

/**
 * tool_execution_start — 重构 toolCall entry 形态（W21）+ 产出 tool-call-start 中间事件。
 * EventInterpreter 据此跑 onBeforeToolCall hook（可阻断 / 改写 input，改写同步回 entry.arguments）
 * 后产出 tool_call_start WS 帧（payload 为 entry 形态）；contentIndex/messageId 锚点由
 * interpreter 从缓存补进 entry（toolcall_start 产出顺序锚点 + currentMessageId 挂载目标）。
 *
 * entry 形态对齐 pi entry schema（字段风格见 shared/pi-entry.ts PiToolCallEntryForm）；
 * turnId 恒缺省（值填充归 fix-chat-flow-order 分组 wave，见 handleMessageEnd 同款注释）。
 * input 平铺字段保留：interpreter 的 hook 上下文消费（HookTransform 契约），WS 帧只发 entry。
 */
function handleToolExecutionStart(event: PiToolExecutionStartEvent, _sid: string): PiTranslatedEvent[] {
  const toolName = event.toolName
  // pi 用 args 是规范字段名（pi 从不发 input，ADR-0037）。
  const input = event.args
  const tsMs = Date.now()
  const entry: PiToolCallEntryForm = {
    type: 'toolCall',
    toolCallId: event.toolCallId,
    toolName,
    arguments: (input ?? {}) as Record<string, unknown>,
    timestamp: new Date(tsMs).toISOString(),
  }
  return [{
    kind: 'tool-call-start',
    toolCallId: event.toolCallId,
    toolName,
    input,
    entry,
  }]
}

/**
 * tool_execution_end — 重构 toolResult message entry 形态（W21）+ 产出 tool-call-end 中间事件。
 * EventInterpreter 据此跑 onAfterToolResult hook（改写 output，改写同步回 entry.message.content）
 * + 触发 file_changes baseline diff 后产出 tool_call_end WS 帧（payload 为 entry 形态）。
 *
 * entry 与 pi 持久化的 toolResult entry 同构（message.role='toolResult'，content 为原始/改写后
 * 的工具产出——归一化归消费方：core reducer / registry 各自 normalizePiToolResult，幂等），
 * 前端可直接喂 applyEntry（toolResult 窗口局部配对回填）。
 *
 * output/outputRaw/details/images 平铺字段保留：interpreter 的 hook 上下文与 subagent/workflow
 * 编排消费（HookTransform 契约），WS 帧只发 entry。
 *
 * [已知限制] pi tool_execution_end 从不发 args（pi types.ts:430 无此字段），故 write 工具的
 * content 无法在此提取。writeContent 提取逻辑已删除（原为恒 undefined 的死代码）。
 * EventInterpreter 的 writeContents Map 因此恒为空——untracked 行数回退当前不生效，
 * 待后续在 tool_execution_start 路径（该事件发 args）补齐后恢复。详见 pi-protocol.ts 相关注释。
 */
function handleToolExecutionEnd(event: PiToolExecutionEndEvent, _sid: string): PiTranslatedEvent[] {
  // pi 用 result 是规范字段名（pi 从不发 output，ADR-0037）。
  // 三态判定 + stripAnsi + images/details 提取统一委托 normalizePiToolResult（W1）。
  const raw = event.result
  const { output, outputRaw, details, images } = normalizePiToolResult(raw)

  const toolCallId = event.toolCallId
  const toolName = event.toolName
  const isError = event.isError
  const tsMs = Date.now()
  // content 归一为 content block 数组——对齐 pi 持久化形态（ToolResultMessage.content 恒为
  // (Text|Image)[]，messages.ts:398）：raw 的 .content 数组透传；string / null / 其他对象
  // 包成 text block（output 是 normalize 后文本，其他对象已 JSON.stringify 化）。
  // live entry 与 reload entry 同构 → 两侧 reducer 的 computeToolCallFill 走同一数组分支。
  const rawObj = raw as { content?: unknown } | null
  const content: unknown[] = Array.isArray(rawObj?.content)
    ? (rawObj.content as unknown[])
    : [{ type: 'text', text: output }]
  const entry: PiMessageEntry = {
    type: 'message',
    parentId: null,
    timestamp: new Date(tsMs).toISOString(),
    message: {
      role: 'toolResult',
      toolCallId,
      toolName,
      content,
      isError,
      ...(details !== undefined && { details }),
      timestamp: tsMs,
    },
  }

  return [{
    kind: 'tool-call-end',
    toolCallId,
    output,
    details,
    images,
    toolName,
    isError,
    outputRaw,
    entry,
  }]
}

/**
 * pi agent_end lastMsg 的运行时扩展字段（超出 PiAgentEndMessage 声明范围——pi 在此还附带
 * responseModel / diagnostics / errorMessage / content 等运行时字段，pi AgentMessage
 * 实际形态比声明的 union 更宽——用 as 提取）。
 */
interface AgentEndRuntimeExtras {
  responseModel?: string
  diagnostics?: Record<string, unknown>
  errorMessage?: string
  content?: unknown
  /** host-internals identity-bind 的 message_end 替换钩子写入消息体的 durable key（user / assistant）。 */
  taijiMsgId?: string
  /** host-internals identity-bind 的 agent_end 钩子按对象身份补齐的 pi entry id（user / assistant / toolResult）。 */
  taijiEntryId?: string
}

/** 读消息体上的非空字符串字段（host-internals identity-bind 钩子产物）。 */
function readIdentityField(message: unknown, field: 'taijiMsgId' | 'taijiEntryId'): string | undefined {
  const v = (message as Record<string, unknown> | undefined)?.[field]
  return typeof v === 'string' && v !== '' ? v : undefined
}

/**
 * `message.bind` 记录帧构造（chat-log identity-bind 枝，api.md「协议帧」表）。
 *
 * 来源 = public `agent_end` 帧 `messages[*]`：host-internals 的 message_end 替换钩子写
 * `taijiMsgId`（durable key）、agent_end 钩子按对象身份补 `taijiEntryId`（pi entry id）。
 * 两者齐备才产一条 bind（key = durableKey，分区内至多一次）。
 *
 * 零命中（有 taijiMsgId 无 taijiEntryId = 身份查找未命中 / 扩展旧版）→ 不产 bind + warn：
 piEntryId 留空到重启前，不按 timestamp / responseId / 正文猜（design.md 契约要点 6）。
 */
function bindFrames(event: PiAgentEndEvent, sid: string): PiTranslatedEvent[] {
  const frames: PiTranslatedEvent[] = []
  for (const message of event.messages) {
    const durableKey = readIdentityField(message, 'taijiMsgId')
    if (durableKey === undefined) continue
    const piEntryId = readIdentityField(message, 'taijiEntryId')
    if (piEntryId === undefined) {
      console.warn(
        `[EventAdapter] agent_end message without taijiEntryId — bind skipped (identity lookup miss) sid=${sid} durableKey=${durableKey}`,
      )
      continue
    }
    frames.push({
      kind: 'message',
      message: {
        type: 'message.bind' as ServerMessageType,
        payload: { sessionId: sid, durableKey, piEntryId, source: 'agent-end' },
      },
    })
  }
  return frames
}

/**
 * agent_end 空 messages 降级（W1）：messages 为空数组 / undefined 时降级为
 * turn-end{stopReason:'error'}，不抛 TypeError。
 * 异常会从 translate() 抛出 → 经 EventAdapter.attach 的整批 try-catch 被吞 →
 * agent_end 整批事件丢失 → isGenerating 永不复位 + message.complete 不送达。
 * messages 可能在 pi 内部异常 / 会话尚未产出任何 assistant 消息时为空。
 * willRetry 透传（U3②）：pi agent_end 恒发 willRetry（agent-session.js 实装），重试
 * 中间帧即使 messages 为空也不是终态——硬编码 false 会把「跳过等待下一轮」的过滤①
 * 击穿（handoff 消费 turn-end 帧的 willRetry 判定，D15.1）。
 */
function emptyMessagesDegradedTurnEnd(sid: string, willRetry: boolean): PiTranslatedEvent[] {
  console.warn(`[EventAdapter] agent_end with empty messages (degraded to turn-end{error}) sid=${sid}`)
  return [{
    kind: 'turn-end',
    message: { type: 'message.complete', payload: { sessionId: sid, stopReason: 'error', willRetry } },
    stopReason: 'error',
  }]
}

/**
 * agent_end 的回合级提示 notice 记录帧（T-b2，api.md 登记表 notice 行 / 对账表
 * 「停止 / 截断提示行」行）：原 core `complete-streaming.ts` 的本地派生插入点
 * （appendTurnNoticeLine）迁为 runtime 产记录——随快照与 records 回放，切回 / 重连可得。
 *
 * - `turn-truncated`：stopReason ∈ {max_tokens, content_filter}（长度上限 / 内容过滤）。
 *   runtime 是 stopReason 的唯一权威源（pi agent_end 帧直传），无条件产。
 * - `turn-stopped`：stopReason === 'aborted'（用户主动停止）。「回复尚未开始」的实体判定
 *   （本回合有无 assistant 气泡）保留在 core 的 notice 投影规则里——那是消费方分区事实，
 *   runtime 无从判定；记录本身无条件产（「本回合被停止」是事实），投影按规则显隐。
 *
 * willRetry=true（attempt 级中间失败）不产任何提示——回合未结束（托管定稿同款分层）。
 */
function agentEndNoticeFrames(
  sid: string,
  stopReason: string | undefined,
  willRetry: boolean,
): PiTranslatedEvent[] {
  if (willRetry) return []
  if (stopReason === 'aborted') {
    return [{ kind: 'message', message: buildNoticeFrame(sid, { kind: 'turn-stopped' }) }]
  }
  if (stopReason !== undefined && TRUNCATED_STOP_REASONS.has(stopReason)) {
    return [{
      kind: 'message',
      message: buildNoticeFrame(sid, {
        kind: 'turn-truncated',
        // details.stopReason 携带具体截断原因（max_tokens / content_filter）——消费方据此映射
        // 提示行文案键（core notice 投影规则）；kind 只到 turn-truncated 一档（api.md 帧表 kind 全集）。
        details: { stopReason },
      }),
    }]
  }
  return []
}

/**
 * 从 lastMsg 提取 stopReason / usage / responseModel / diagnostics / errorMessage。
 * errorMessage 仅在 error / tool_use 两种 stopReason 下透出（pi 契约，其余为 undefined）。
 * errorMessage 出站前经 formatTurnErrorPresentation 结构化映射（U3/AX5）：凭据
 * 缺失文本（No API key 词表 + 虚拟模型路由 routed to 形态）替换为含端点名与恢复指引的
 * 呈现，非命中原样透传。流前 throw（pi resolveModel 凭据拦截）不经 message_update 子
 * 事件——该形态的用户呈现通路就是本出口的 message.complete errorMessage（下方
 * stream_error 出口覆盖不到），映射必须挂在本出口才到达对话流错误呈现；重放链对同一
 * 落盘原文经同一映射函数（core apply-entry-convert），live 与重放文本逐字一致。
 */
function extractAgentEndFields(
  lastMsg: PiAgentEndEvent['messages'][number],
  extras: AgentEndRuntimeExtras,
): {
  rawReason: string
  usage: PiAgentEndEvent['messages'][number]['usage']
  responseModel: string | undefined
  diagnostics: Record<string, unknown> | undefined
  errorMessage: string | undefined
} {
  const rawReason = lastMsg.stopReason ?? 'stop'
  const usage = lastMsg.usage
  const rawErrorMessage = (rawReason === 'error' || rawReason === 'tool_use') ? extras.errorMessage : undefined
  const errorMessage =
    rawErrorMessage === undefined
      ? undefined
      : formatTurnErrorPresentation(rawErrorMessage)
  return {
    rawReason,
    usage,
    responseModel: extras.responseModel,
    diagnostics: extras.diagnostics,
    errorMessage,
  }
}

/**
 * 提取完整文本 content：pi agent_end 携带最终 AssistantMessage，content[] 含 streaming 全部文本。
 * 透传给前端用权威源覆盖客户端累积值，消除末尾 delta 的 async 渲染竞态（如 ** 未配对就不渲染加粗）。abort 路径为空不覆盖。
 * content 在 PiAgentEndMessage 中是 unknown，此处按 pi 运行时形态（content block 数组）提取。
 * text 非 string 的畸形 block（{type:'text',text:123}）整块过滤归 ''——不折 String(拼接)（与
 * handoff 侧历史 S1 防御同口径；U3② 起 handoff 经本函数取最终文本，畸形归一是两消费方共用语义）。
 */
function extractFinalContent(extras: AgentEndRuntimeExtras): string {
  return (Array.isArray(extras.content) ? extras.content : [] as unknown[])
    .filter((c): c is { type: string; text: string } => {
      if (typeof c !== 'object' || c === null) return false
      const obj = c as { type?: unknown; text?: unknown }
      return obj.type === 'text' && typeof obj.text === 'string'
    })
    .map((c) => c.text)
    .join('')
}

/** agent_end — extract stop reason, usage, responseModel, diagnostics, errorMessage, content */
function handleAgentEnd(event: PiAgentEndEvent, sid: string): PiTranslatedEvent[] {
  // [retry-sound] willRetry 恒读（pi 恒发；degraded 路径同样透传，U3②）
  const willRetry = event.willRetry === true
  if (!event.messages || event.messages.length === 0) {
    return emptyMessagesDegradedTurnEnd(sid, willRetry)
  }
  // pi 事件是强类型契约（ADR-0037）。agent_end.messages 的 usage/stopReason 由 PiAgentEndMessage
  // 覆盖（PiUsage 已镜像 pi 字段名 input/output/cacheRead/cacheWrite）。运行时扩展字段经
  // AgentEndRuntimeExtras（as）提取。
  const lastMsg = event.messages[event.messages.length - 1]
  const extras = lastMsg as unknown as AgentEndRuntimeExtras
  const { rawReason, usage, responseModel, diagnostics, errorMessage } = extractAgentEndFields(lastMsg, extras)
  const finalContent = extractFinalContent(extras)
  const stopReason = STOP_REASON_MAP[rawReason] ?? rawReason
  // [retry-sound] willRetry 透传（pi agent-session.ts 恒发，pi-protocol.ts PiAgentEndEvent.willRetry；
  // 读取点在函数顶——degraded 与正常路径共用，U3②）：
  // pi 每个 LLM attempt 失败都结束当次 agent loop 并发 agent_end，重试经 agent.continue() 续跑——
  // willRetry=true 表示「本次 error 是中间失败，pi 将自动重试」，turn 并未结束。前端完成提示音
  // （useCompletionNotify）据此静音中间失败：只有 willRetry=false 的终态（重试成功 / 重试用尽 /
  // 不可重试错误）才发声。其余消费方（chat 流收尾/错误气泡）不读此字段，行为不变。
  const message: ServerMessage = {
    type: 'message.complete',
    payload: {
      sessionId: sid,
      stopReason,
      willRetry,
      responseModel,
      diagnostics,
      errorMessage,
      ...(finalContent ? { content: finalContent } : {}),
    },
  }

  return [
    {
      kind: 'turn-end',
      message,
      // context 占用 = totalTokens（input+output+cacheRead+cacheWrite），与 pi calculateContextTokens 同源。
      // 不能用 usage.input——那是单 turn 增量 input（不含 cacheRead 的 context 大头），值很小。
      inputTokens: usage?.totalTokens,
      totalTokens: usage?.totalTokens ?? 0,
      stopReason,
      usage,
    },
    // [chat-log T-b2] 回合级提示 notice 记录帧（停止 / 截断）——排在 turn-end 之后，
    // interpreter 先发 message.complete + message.turn_complete 再发本帧，记录序与呈现序一致。
    ...agentEndNoticeFrames(sid, stopReason, willRetry),
    // [chat-log identity-bind] durable key → pi entry id 绑定记录帧（排在 notice 之后：
    // bind 是顺序门控豁免类、按 durableKey 幂等 upsert，可先于其 message_end 记录到达）
    ...bindFrames(event, sid),
  ]
}

/**
 * turn_start — LLM 请求起算锚点（composer-genstats-ttft，设计 §3.2）。
 *
 * pi 实装（agent-loop.js；语义前提登记 PS-46 / PS-47，verifiedWith 以 pi-semantics.json
 * 为准）：每轮 LLM 请求恰发一次 turn_start——首个请求在
 * runAgentLoop / runAgentLoopContinue 入口（agent_start 后），工具循环后续轮在内层 while
 * 的 prepareNextTurn 之后 emit（原生 auto-compaction 运行在 prepareNextTurn 内、先于本
 * 事件，不含在 TTFT 窗口；工具执行亦不含——工具后下一轮 turn_start 重新起算）。
 * [HISTORICAL] 原在 NULL_EVENTS 丢弃（速度窗口 D1 有意不采此锚点，防 TTFT 敏感度进速度
 * 语义）；ttft 指标落地后移出，翻译为 llm-request-start 中间事件 → interpreter 挂
 * LlmWindowSampler.onRequestStart()。语义前提（turn_start 逐请求 emit / *_start 先于
 * delta）登记 PS-46 / PS-47 探针检查（pi bump 门禁复验）。
 */
function handleTurnStart(_event: PiTurnStartEvent, sid: string): PiTranslatedEvent[] {
  return [{ kind: 'llm-request-start', sessionId: sid }]
}

/**
 * turn_end — 单个 turn 结束时提取 usage，产出 turn-usage（只回写用量，不转发 message.complete）。
 *
 * pi 0.80.3 事件模型：1 个 agent 循环 = N 个 turn，每个 turn_end.message.usage 含本 turn 用量。
 * 与 handleAgentEnd（整个循环结束）的区别：本 handler 不产 message/stopReason/file_changes，
 * 避免每 turn 触发前端 message.complete → setStreaming(false) 闪烁。
 * totalTokens 缺失时返回空（纯工具结果 turn 可能无 usage）。
 *
 * composer-gen-stats（D1）：同时透传 gen-stats 扩展字段（output/cacheRead/cacheWrite/input/model/
 * provider，全来自 turn_end.message 的 AssistantMessage 自带结构——结构与通路已锚定 PS-25，
 * 探针 pi-semantics-turn-usage-model）。model/provider 是运行时字段
 * （超出 PiTurnEndMessage 声明范围，同 handleAgentEnd 的 responseModel 提取模式——pi AgentMessage
 * 实际形态比声明的 union 更宽），用 as 提取。字段缺省 → null（无值编码纪律 D4，禁 ?? 0——
 * 0 只允许作为真实测量值出现，null 由 interpreter/service 逐字段判定丢弃语义）。
 * PS-25 已验证（语义登记 PS-25，verifiedWith 以 pi-semantics.json 为准）：message.model = 请求侧 model.id（必填恒有；gen-stats 分桶
 * 裁定采它，不采 responseModel——后者仅 openai-completions 在路由结果 ≠ 请求 id 时才有，
 * 多数 provider 恒缺）；失败 turn 的 failureMessage.usage 为 EMPTY_USAGE（totalTokens=0），
 * 被下方 totalTokens gate 丢弃，不产样本。
 */
function handleTurnEndPi(event: PiTurnEndEvent, sid: string): PiTranslatedEvent[] {
  // pi turn_end 事件把 message 放在顶层 message 字段（ADR-0037 契约，pi 从不发 payload）。
  const message = event.message
  const usage = message?.usage
  if (!usage?.totalTokens) return []
  const msgExtra = message as unknown as { model?: unknown; provider?: unknown }
  return [{
    kind: 'turn-usage',
    sessionId: sid,
    inputTokens: usage.totalTokens,
    totalTokens: usage.totalTokens,
    // gen-stats 扩展字段（pi usage/output 结构 AssistantMessage 自带；缺省 null 禁 ?? 0）
    outputTokens: typeof usage.output === 'number' ? usage.output : null,
    cacheRead: typeof usage.cacheRead === 'number' ? usage.cacheRead : null,
    cacheWrite: typeof usage.cacheWrite === 'number' ? usage.cacheWrite : null,
    input: typeof usage.input === 'number' ? usage.input : null,
    model: typeof msgExtra.model === 'string' && msgExtra.model !== '' ? msgExtra.model : null,
    provider: typeof msgExtra.provider === 'string' && msgExtra.provider !== '' ? msgExtra.provider : null,
  }]
}

/**
 * 从 select 的 options[0] 提取 JSON payload（marker 通道约定：options 单元素、
 * 序列化 JSON）。非合法 JSON 或空 options 返回 undefined，由调用方决定降级路径
 * （session-manager 折叠 __malformed__ 哨兵 / ask-user 降级普通 select）。
 */
function parseSelectOptionsPayload(event: PiExtensionUiRequestEvent): unknown {
  const rawOptions = Array.isArray(event.options) ? event.options : []
  try {
    return rawOptions.length > 0 ? JSON.parse(String(rawOptions[0])) : undefined
  } catch {
    return undefined
  }
}

/**
 * 对话框族帧（kind=dialog，pi1-disposition-chat-flow D6②）：marker 富交互与普通对话框
 * 五个翻译出口共用的前端 WS 广播消息（与内部路由事件成对发出）。
 * pi 词汇止点：帧类型与载荷判别字段（dialogKind）都是 taiji 词表，pi method 不出本文件。
 */
function extensionDialogBroadcast(payload: Record<string, unknown>): PiTranslatedEvent {
  return {
    kind: 'message',
    message: { type: EXTENSION_UI_KIND_FRAME.dialog, payload },
  }
}

/**
 * 对话框请求的统一出站对（marker 富交互与普通对话框五个翻译出口共用）：
 * ① extension-ui kind 事件——EventInterpreter 通知 server 跟踪请求 +
 *   缓存 pending（extension UI 无超时（时间机制删除裁决），block 等待用户响应）；
 * ② extension.dialog WS 广播帧——前端按消息类型路由，渲染对话框/审批条/表单
 * （title 若含 marker 约定串已在本层翻译消化，到前端仅纯展示——D6③）。
 */
function dialogRequestEvents(
  dialogKind: ExtensionInteractMethod,
  requestId: string,
  sid: string,
  requestPayload: Record<string, unknown>,
): PiTranslatedEvent[] {
  return [
    { kind: 'extension-ui', requestId, sessionId: sid, method: dialogKind, payload: requestPayload },
    extensionDialogBroadcast(requestPayload),
  ]
}

/**
 * journal 事件报告帧形状判定（select + title = SUBAGENT_JOURNAL_MARKER，event-push-channel）。
 *
 * translate() 的检查分支与 EventAdapter 监听器旁路（consumeJournalReport）共用本判定，
 * 防「两处标记判定漂移」：translate 侧只保证不广播，旁路侧负责
 * 路由派生视图 + ack。
 */
function isJournalReportFrame(event: PiEvent): boolean {
  const e = event as unknown as { type?: unknown; method?: unknown; title?: unknown }
  return e.type === 'extension_ui_request' && e.method === 'select' && e.title === SUBAGENT_JOURNAL_MARKER
}

/**
 * extension_ui_request{method:'setStatus'} 静默忽略（状态栏底栏已退役）：状态栏 UI 与
 * runtime→前端的内部路由事件与广播帧转发链已整体删除；pi 扩展（goal/todo 等）
 * 的 setStatus 调用在 taiji 内成为无害空操作（pi CLI 独立运行时状态栏仍有意义）。
 * 显式分支放行（不落 RT-2#7 的未知 method warn——setStatus 是宿主有意不实现的已知落点，
 * 与 setTitle 同类，逐条 warn 会刷日志）。
 */
function translateStatusRequest(): PiTranslatedEvent[] {
  return [{ kind: 'noop' }]
}

/**
 * setWidget 的 GUI 协议 marker 检测：单行以 NUL marker 开头 → 结构化 widget。
 * 命中且解码/校验成功返回 WS 事件数组；marker 未命中、形状校验失败或 JSON 解析失败
 * 返回 undefined（调用方降级纯文本 widget 路径），warn 输出与原实现逐字一致。
 */
function tryDecodeWidgetGui(sid: string, widgetKey: string, rawLines: unknown[]): PiTranslatedEvent[] | undefined {
  if (!(rawLines.length === 1 && typeof rawLines[0] === 'string' && (rawLines[0] as string).startsWith(GUI_WIDGET_MARKER))) {
    return undefined
  }
  try {
    const json = (rawLines[0] as string).slice(GUI_WIDGET_MARKER.length)
    const decoded: unknown = JSON.parse(json)
    // v1.1 wire：GuiRenderResult 信封 {v, component, meta?} → 解包 component + meta
    // （meta = widget 宿主元数据，前端托盘 widget 面板渲染统一 head）
    if (isGuiRenderResult(decoded)) {
      return [{
        kind: 'message',
        message: {
          type: EXTENSION_EVENTS.WIDGET_GUI as ServerMessageType,
          payload: {
            sessionId: sid,
            widgetKey,
            gui: decoded.component,
            ...(decoded.meta !== undefined ? { meta: decoded.meta } : {}),
          },
        },
      }]
    }
    // v1 wire（兼容窗口）：裸 GuiComponent（旧版 extension 发出的格式）
    if (isGuiComponent(decoded)) {
      return [{
        kind: 'message',
        message: {
          type: EXTENSION_EVENTS.WIDGET_GUI as ServerMessageType,
          payload: { sessionId: sid, widgetKey, gui: decoded },
        },
      }]
    }
    console.warn('[EventAdapter] widgetGui marker decoded but not a valid GuiComponent, falling back to text widget', decoded)
    return undefined
  } catch (e) {
    // marker 检测命中但 JSON 解析失败 → 降级为纯文本 widget
    console.warn('[EventAdapter] widgetGui marker JSON parse failed, falling back to text widget', e)
    return undefined
  }
}

/** setWidget → WS event（检测 subagent streaming / GUI 协议 marker / 清除语义） */
function translateSetWidgetRequest(event: PiExtensionUiRequestEvent, sid: string): PiTranslatedEvent[] {
  const widgetKey = String(event.widgetKey ?? '')
  const rawLines = Array.isArray(event.widgetLines) ? event.widgetLines as unknown[] : []

  // subagent streaming（路径 A-1）：widgetKey 匹配 subagent-stream-<recordId> 前缀。
  // pi 扩展层合并 text_delta 后用此 key 转发累积全文。短路——不走后续 widget 逻辑。
  const streamMatch = widgetKey.match(/^subagent-stream-(.+)$/)
  if (streamMatch) {
    const recordId = streamMatch[1]
    const lines = rawLines.length > 0 ? rawLines.map((l) => String(l)) : undefined
    return [{ kind: 'subagent-stream', sessionId: sid, recordId, lines }]
  }

  // 清除语义：widgetLines 缺失或空数组 → extension 清除此 widget（guiSetWidget(key, undefined)）。
  // 发 extension:widgetGui 带 gui:null，前端据此删 guiWidgetsByTab 条目 + 清 lines。
  // 不能只发 extension:widget（lines:[]）——前端 widget handler 不触碰 guiWidgetsByTab，
  // 会导致结构化 widget 永驻。
  if (rawLines.length === 0) {
    return [{
      kind: 'message',
      message: {
        type: EXTENSION_EVENTS.WIDGET_GUI as ServerMessageType,
        payload: { sessionId: sid, widgetKey, gui: null },
      },
    }]
  }

  // GUI 协议 marker 检测：命中且解码成功短路返回；未命中/失败 → 降级纯文本 widget。
  const guiEvents = tryDecodeWidgetGui(sid, widgetKey, rawLines)
  if (guiEvents) return guiEvents

  // 原有行为：stripAnsi + string[]
  // marker 命中但校验/解析失败的行包含 NUL + marker 前缀（\x00TAIJI_GUI_WIDGET:...），
  // 直接展示会给用户看乱码——剥离 marker 前缀后显示剩余 JSON 文本（或空行）。
  const widgetPayload = {
    sessionId: sid,
    widgetKey,
    lines: rawLines.map(l => {
      const s = String(l)
      const stripped = s.startsWith(GUI_WIDGET_MARKER) ? s.slice(GUI_WIDGET_MARKER.length) : s
      return stripAnsi(stripped)
    }),
  }
  return [{ kind: 'message', message: { type: EXTENSION_UI_KIND_FRAME.widget, payload: widgetPayload } }]
}

/**
 * notify → extension:notify（fire-and-forget，pi 不等回复）。
 * pi rpc-mode.ts notify 发出 extension_ui_request{method:'notify'} 后不注册 pending、不等 response。
 * 不走 INTERACTIVE_UI_METHODS（不产 extension-ui kind → 不注册 timeout → 不弹模态对话框）。
 * 前端用 toast 渲染（非阻塞）。
 */
function translateNotifyRequest(event: PiExtensionUiRequestEvent, sid: string): PiTranslatedEvent[] {
  const rawType = String(event.notifyType ?? 'info')
  const level: 'info' | 'warn' | 'error' =
    rawType === 'error' ? 'error' : rawType === 'warning' ? 'warn' : 'info'
  return [{
    kind: 'message',
    message: {
      type: EXTENSION_UI_KIND_FRAME.notify,
      payload: {
        sessionId: sid,
        message: String(event.message ?? ''),
        level,
      },
    },
  }]
}

/**
 * session-manager 请求检测：select title 为 SESSION_MANAGER_MARKER → options[0] 是 JSON payload
 * （session-manager extension 序列化的 { action, params }）。
 * 检测成功后不走前端 UI，由 runtime SessionManagerHandler 直接处理并回写 response。
 * [HISTORICAL] 不发前端广播：曾照抄 ask-user/普通 select 模板附带 extension.ui_request
 * 广播，前端 CompanionBand 按 select 渲染出无 options 的空壳对话框且 pending 泄漏
 * （session-manager 请求由 handler 应答，前端永远无人 respond）——本通道纯 runtime 内部消化。
 */
function translateSessionManagerSelect(
  event: PiExtensionUiRequestEvent,
  sid: string,
  requestId: string,
): PiTranslatedEvent[] {
  const sessionManagerData = parseSelectOptionsPayload(event) as { action?: unknown; params?: unknown } | undefined
  // 集合检查把解析出的 action 收窄为协议联合；非法/缺失值折叠为 '__malformed__'
  // 哨兵（handler 的 malformed 与 default 分支同走 cancelled 回 null）。
  const rawAction = sessionManagerData?.action
  const action = typeof rawAction === 'string' && (SESSION_MANAGER_ACTIONS as readonly string[]).includes(rawAction)
    ? (rawAction as SessionManagerAction)
    : '__malformed__'
  // params 收窄（与 action 侧集合检查同款防线；handler 侧另有逐 action 类型检查）
  const rawParams = sessionManagerData?.params
  const params = typeof rawParams === 'object' && rawParams !== null
    ? (rawParams as Record<string, unknown>)
    : {}

  return [{ kind: 'session-manager-ui', requestId, sessionId: sid, action, params }]
}

/**
 * canvas 请求检测（problem-solve-canvas U3，设计 §3.1(2) 通道）：select title 为
 * CANVAS_MARKER → options[0] 是 {action, params} 嵌套载荷（pi-canvas extension 的
 * callCanvas 序列化形态，session-manager 同构）。契约总守卫 isCanvasMarkerRequest
 * 一次收窄 action + params（内部按 marker 词表逐 action 分派）。
 *
 * 内部服务类 marker：无降级语义（命中即 runtime 内部通道消费，SESSION_MANAGER 同款
 * 不入 MARKER_DIALOG_FALLBACKS）——解析失败 / payload 形状非法折叠 '__malformed__'
 * 哨兵，CanvasHandler 以结构化错误应答回 marker 通道（select value），不降级为用户
 * 可见对话框、不发前端广播帧。
 */
function translateCanvasSelect(
  event: PiExtensionUiRequestEvent,
  sid: string,
  requestId: string,
): PiTranslatedEvent[] {
  const payload = parseSelectOptionsPayload(event)
  // 契约总守卫一次收窄 action + params；params 侧的断言同 session-manager 分支
  // （translateSessionManagerSelect 的 `as Record<string, unknown>`）——中间事件的
  // params 槽是宽 Record，契约 interface 无 index signature，结构守卫后放宽传值。
  if (isCanvasMarkerRequest(payload)) {
    return [{ kind: 'canvas-ui', requestId, sessionId: sid, action: payload.action, params: payload.params as Record<string, unknown> }]
  }
  return [{ kind: 'canvas-ui', requestId, sessionId: sid, action: '__malformed__', params: {} }]
}

/**
 * legacy AskUserQuestion → FormQuestion type 推断映射（ui-presentation-protocol D2 逐项对齐；
 * 归一层自 renderer normalizeFormRequest 上移至此——marker 命中即产出 view-ready 帧）：
 * 有 options → choice（multiSelect → multi 重命名）；无 options → text。
 * 纯形状映射不做验证——非法项原样透传，消费端复核检查（Panel formQuestions 的
 * isFormQuestion 过滤）收窄。
 */
function toFormQuestion(q: unknown): unknown {
  if (typeof q !== 'object' || q === null) return q
  const o = q as Record<string, unknown>
  if (Array.isArray(o.options)) {
    return {
      type: 'choice',
      ...(o.header !== undefined ? { header: o.header } : {}),
      question: o.question,
      ...(o.context !== undefined ? { context: o.context } : {}),
      options: o.options,
      ...(o.multiSelect !== undefined ? { multi: o.multiSelect } : {}),
      ...(o.allowOther !== undefined ? { allowOther: o.allowOther } : {}),
    }
  }
  return {
    type: 'text',
    ...(o.header !== undefined ? { header: o.header } : {}),
    question: o.question,
    ...(o.context !== undefined ? { context: o.context } : {}),
  }
}

/**
 * ask-user 富交互请求检测：select title 为 ASK_USER_MARKER → options[0] 是 JSON payload
 * （旧版 npm ask-user 扩展的 askUserInteract 序列化的 { questions, allowCancel }——本仓
 * helper 已随统一表单协议退役，此分支仅服务版本偏斜窗口的旧扩展）。
 * 检测成功直接产出 form:true 统一表单帧（legacy→form 归一层落点——原 renderer
 * normalizeFormRequest 双挂点上移，同链路两端一处归一），questions 经 toFormQuestion
 * type 推断映射进 formQuestions，前端 FormOverlay 按 questions 源渲染；
 * 检测失败（非合法 JSON / questions 空）返回 undefined，由调用方降级为普通 select。
 */
function tryTranslateAskUserSelect(
  event: PiExtensionUiRequestEvent,
  sid: string,
  requestId: string,
  dialogMethod: ExtensionInteractMethod,
): PiTranslatedEvent[] | undefined {
  const askUserData = parseSelectOptionsPayload(event) as { questions?: unknown; allowCancel?: boolean } | undefined
  if (!(Array.isArray(askUserData?.questions) && askUserData.questions.length > 0)) {
    return undefined
  }
  const requestPayload = {
    sessionId: sid,
    requestId,
    dialogKind: 'select',          // taiji 对话框变体词表（respond 复用同形值回传）
    form: true,                    // 统一表单帧（legacy 归一上移：marker 命中即 view-ready）
    formQuestions: askUserData.questions.map(toFormQuestion), // AskUserQuestion → FormQuestion type 推断
    // [MF-1-14] 运行时 boolean 检查：payload 来自旧版扩展的动态 JSON（parseSelectOptionsPayload
    // 不验证形状），`?? true` 只挡 null/undefined，非 boolean 形态（如字符串）会穿透类型标注
    // 直达 FormOverlay——与 questions 的 Array.isArray 同款入口收窄。
    allowCancel: typeof askUserData.allowCancel === 'boolean' ? askUserData.allowCancel : true,
  }
  return dialogRequestEvents(dialogMethod, requestId, sid, requestPayload)
}

/**
 * scheduler 创建确认请求检测（第 4 marker 分支，设计 scheduler-create-confirm-modal §3.4）：
 * select title 为 SCHEDULE_CREATE_MARKER → options[0] 是 JSON payload
 * （旧版 npm scheduler 扩展的 scheduleCreateInteract 序列化的 ScheduleDraft——本仓
 * helper 已随统一表单协议退役，此分支仅服务版本偏斜窗口的旧扩展）。
 * 检测成功产出 form:true 统一表单帧（legacy 归一上移同 ask-user 分支），
 * scheduleDraft 经 isScheduleDraft 检查收窄透传，scheduleCreate/scheduleDraft 源键
 * 保留——FormOverlay 按挂载源键分流应答形状（draft 源 = 扁平 FormResult JSON）；
 * 检测失败（非合法 JSON / draft 缺字段）返回 undefined，由调用方降级为普通 select
 * （与 ask-user 分支同款兜底，S2）。
 */
function tryTranslateScheduleCreateSelect(
  event: PiExtensionUiRequestEvent,
  sid: string,
  requestId: string,
  dialogMethod: ExtensionInteractMethod,
): PiTranslatedEvent[] | undefined {
  const draft = parseSelectOptionsPayload(event)
  if (!isScheduleDraft(draft)) {
    return undefined
  }
  const requestPayload = {
    sessionId: sid,
    requestId,
    dialogKind: 'select',          // taiji 对话框变体词表（respond 复用同形值回传）
    form: true,                    // 统一表单帧（legacy 归一上移：marker 命中即 view-ready）
    scheduleCreate: true,          // 挂载源分流键（FormOverlay 据此走 draft 源：扁平 FormResult 应答）
    scheduleDraft: draft,          // 检查收窄后的草稿对象透传（前端无需再 JSON.parse）
  }
  return dialogRequestEvents(dialogMethod, requestId, sid, requestPayload)
}

/**
 * plan 审批请求检测（plan 模式重设计 D5 + 状态机显式化 D9③）：select title 为
 * PLAN_REVIEW_MARKER → options[0] 是 PlanReviewRequest JSON（extension-protocol 契约
 * { docs: PlanDocMeta[]; selfReview?: string }）。
 * 检测成功广播 extension.ui_request 带 planReview: true 标记（与 form: true 同构分流——
 * 前端 C4 过滤器识别后路由审批条三键 + 行内评论，不得落入 CompanionBand 渲染 marker
 * 控制符 title）；挂起请求由前端 respond 回传（select 挂起不超时语义同 ask-user 分支注释）。
 * subagent-journal marker 帧经上方检查分支不广播（旁路消费），plan-review 走
 * ask-user 广播家族。检测失败（非合法 JSON / docs 缺失）返回 undefined 降级普通 select，
 * 与 ask-user 降级边界同构；docs 检查只判数组不判非空（extension 侧 E6 检查保证非空才发
 * select，空数组仍可路由审批条——比降级乱码 title 好）。
 */
function tryTranslatePlanReviewSelect(
  event: PiExtensionUiRequestEvent,
  sid: string,
  requestId: string,
  dialogMethod: ExtensionInteractMethod,
): PiTranslatedEvent[] | undefined {
  const planReviewData = parseSelectOptionsPayload(event) as { docs?: unknown; selfReview?: unknown } | undefined
  if (!Array.isArray(planReviewData?.docs)) {
    return undefined
  }
  const requestPayload = {
    sessionId: sid,
    requestId,
    dialogKind: 'select',          // taiji 对话框变体词表（respond 复用同形值回传）
    planReview: true,              // 标记 plan 审批富交互，前端据此路由到审批条（C4 过滤器）
    // docs 不透传进帧：审批条文档清单由 usePlanState 派生视图链（session.planState）唯一承载
    // selfReview 条件落键（D9③，plan 状态机显式化）：docs 不透传纪律保留，仅加这一个
    // 有界字段。截断在扩展写侧（canonical 上限与截断 = packages/extension-protocol/src/extensions/plan/review-contract.ts
    // 的 PLAN_SELF_REVIEW_MAX_BYTES / truncateSelfReview）——本透传层不截不拒（上限已在写侧
    // 达成，超限形态防御式原样过）；非 string（含缺席——旧扩展「自审行不渲染」降级形态）
    // 不落键（帧上永不出现 undefined 值键，与 tryTranslateFormSelect 的 expectTurn
    // 条件落键同纪律）。
    ...(typeof planReviewData.selfReview === 'string' ? { selfReview: planReviewData.selfReview } : {}),
  }
  return dialogRequestEvents(dialogMethod, requestId, sid, requestPayload)
}

/**
 * 统一提问表单请求检测（ui-presentation-protocol D2 末条）：select title 为
 * UI_FORM_MARKER → options[0] 是 JSON payload（uiFormInteract helper 序列化的
 * { formQuestions, allowCancel }）。
 * 检测成功广播 extension.ui_request 带 form: true 标记（与 planReview: true 同构分流——
 * 前端 C4 过滤器识别后路由 FormOverlay 类型渲染器）。
 *
 * 消费端检查失败策略与 ask-user 分支的「整体判否」不同：isFormQuestion **逐项过滤**，
 * 合法项 ≥1 才产 form 帧——混合数组中个别不合法项（extension 侧 bug / 协议错配）只
 * 剔除该项，不废掉整张表单；全不合法（含非 JSON / formQuestions 非数组 / 空数组）返回
 * undefined，由调用方降级普通 select（与既有 marker 检查失败降级一致，对齐 :856-871
 * ask-user/schedule-create 的兜底模式）。
 *
 * expectTurn 源元数据条件落键透传（form-submit-busy-convergence D1 段 3）：本分支是
 * 唯一活跃表单通路的单点；legacy 两分支（ask-user / schedule-create）不透传——见下方落键注释。
 */
function tryTranslateFormSelect(
  event: PiExtensionUiRequestEvent,
  sid: string,
  requestId: string,
  dialogMethod: ExtensionInteractMethod,
): PiTranslatedEvent[] | undefined {
  const formData = parseSelectOptionsPayload(event) as { formQuestions?: unknown; allowCancel?: boolean; expectTurn?: boolean } | undefined
  const rawQuestions = formData?.formQuestions
  if (!Array.isArray(rawQuestions)) {
    return undefined
  }
  const validQuestions = rawQuestions.filter(isFormQuestion)
  if (validQuestions.length === 0) {
    return undefined
  }
  const requestPayload = {
    sessionId: sid,
    requestId,
    dialogKind: 'select',          // taiji 对话框变体词表（respond 复用同形值回传）
    form: true,                    // 标记统一表单富交互，前端据此路由到 FormOverlay（C4 过滤器）
    formQuestions: validQuestions, // 检查过滤后的合法问题集透传（前端复核检查收窄，设计 D2）
    // [MF-1-14] 同 ask-user 分支的运行时 boolean 检查（payload 为动态 JSON，?? 只挡缺席）
    allowCancel: typeof formData?.allowCancel === 'boolean' ? formData.allowCancel : true,
    // expectTurn 条件落键（D1 段 3）：仅显式 false 落 expectTurn:false；undefined/缺省与
    // 显式 true 皆省键（D2 `=== false` 判定下 true≡undefined 同走桥接，语义等价）——帧上
    // 永不出现 undefined 值键，存量逐字段断言测试与 pending `{...r,...r.payload}` 解包无需
    // 适配。严格 `=== false` 兼作类型检查：非 boolean 不入帧（与 renderer 侧
    // toExtensionUIRequest 的 typeof === 'boolean' 检查对齐）。legacy 两分支不透传：旧 npm
    // 扩展结构上不可能携带该键，透传是投机作用域（设计不采用其余方案的理由），单点即唯一活跃通路。
    ...(formData?.expectTurn === false ? { expectTurn: false } : {}),
  }
  return dialogRequestEvents(dialogMethod, requestId, sid, requestPayload)
}

/**
 * 普通 select / confirm / input / editor（无 marker 命中，或任一 marker 分支（ask-user /
 * schedule-create / plan-review / ui-form）检测失败降级到此）。
 * [HISTORICAL] options 透传修复：pi select 严格传 string[]（types.ts select 签名 +
 * rpc-mode.js 原样透传），旧代码把 rawOptions 断言为 Array<{label,value}> 后 .map(o=>o.label)
 * 对 string 元素调 .label 产出 undefined[]——普通 select 在前端是坏的。改为 .map(String) 透传。
 *
 * [chat-flow-consistency U9 / S4] permission 等待判定键：title 首行为
 * PERMISSION_APPROVAL_TITLE（常量单源 @zhushanwen/extension-protocol core/markers；
 * pi-permission 扩展审批 select 的固定 title 首行，extensions/universal/permission
 * approval.ts buildApprovalFieldSet 单点构造——双端 import 同一符号，防文案漂移
 * 静默失联）的 select → payload 附加 permission: true。先例 = planReview 键
 * （runtime 检测 marker 后附加，renderer extension-ui store 消费）——同款机制
 * 不新发明。消费链：renderer
 * hasPendingBlockingOverlay 判定键扩 permission → deriveStatus waiting → 侧栏警示点对
 * 未水合会话（chat 分区无消息、toolCall running 输入不可见）同样生效。
 */

/** permission 审批 select 判定：select 方法 + title 首行精确匹配（title 可多行，首行恒为标记串）。 */
function isPermissionApprovalSelect(method: string, title: unknown): boolean {
  return (
    method === 'select' &&
    typeof title === 'string' &&
    (title.split('\n', 1)[0] ?? '') === PERMISSION_APPROVAL_TITLE
  )
}

function translatePlainDialogRequest(
  event: PiExtensionUiRequestEvent,
  sid: string,
  requestId: string,
  dialogMethod: ExtensionInteractMethod,
): PiTranslatedEvent[] {
  const method = event.method
  const rawOptions = Array.isArray(event.options) ? event.options : undefined
  const requestPayload = {
    sessionId: sid,
    requestId,
    // pi method → taiji dialogKind 翻译点（合法持有点）：值同形、权威在 taiji 词表（D6 词汇止点）
    dialogKind: method,
    title: event.title,
    message: event.message,
    options: rawOptions ? rawOptions.map(String) : undefined,
    default: event.default as string | undefined,
    level: event.level as 'info' | 'warn' | 'error' | undefined,
    prefill: method === 'editor' ? (event.prefill as string | undefined) : undefined,
    // [chat-flow-consistency U9 / S4] permission 等待判定键（条件落键——帧上不出现 undefined
    // 值键，planReview expectTurn 同纪律）；非 pi-permission 形态不落键，行为回落现状
    ...(isPermissionApprovalSelect(method, event.title) ? { permission: true } : {}),
  }
  return dialogRequestEvents(dialogMethod, requestId, sid, requestPayload)
}

/**
 * 可降级 marker 对话框分支表（保序 = 降级优先序）：marker 命中 → try 翻译，检测失败
 * （返回 undefined，非合法 JSON / payload 缺字段）→ 落到后续 marker 或普通对话框分支。
 * 各 try 函数的检测语义与检查差异见各自 doc 注释。
 * SESSION_MANAGER / CANVAS 不入表：无降级语义（命中即 runtime 内部通道消费，畸形 payload
 * 以结构化错误应答回各自 marker 通道），在 translateInteractiveRequest 保留显式一段。
 */
const MARKER_DIALOG_FALLBACKS: ReadonlyArray<{
  marker: string
  translate: (event: PiExtensionUiRequestEvent, sid: string, requestId: string, dialogMethod: ExtensionInteractMethod) => PiTranslatedEvent[] | undefined
}> = [
  { marker: ASK_USER_MARKER, translate: tryTranslateAskUserSelect },
  { marker: SCHEDULE_CREATE_MARKER, translate: tryTranslateScheduleCreateSelect },
  { marker: PLAN_REVIEW_MARKER, translate: tryTranslatePlanReviewSelect },
  { marker: UI_FORM_MARKER, translate: tryTranslateFormSelect },
]

/**
 * Interactive dialog methods: confirm, select, input, editor (notify 已在上方独立分支处理)。
 * [HISTORICAL] 旧 bridge 通道的 method.startsWith('bridge:') 前缀分支已删除（设计
 * bridge-rewrite-pi-0.84 §3.3-D6 清理批）；bridge select marker 分支随 plugin-bridge 整体
 * 退役删除（pi1-disposition-chat-flow D7①）。
 */
function translateInteractiveRequest(event: PiExtensionUiRequestEvent, sid: string): PiTranslatedEvent[] {
  // 经 handleExtensionUIRequest 的 INTERACTIVE_UI_METHODS gate 收窄为 dialog 子集后进入
  const dialogMethod = event.method as ExtensionInteractMethod
  const requestId = String(event.id ?? '')

  // runtime 内部通道：识别即消费（不经前端、无降级）
  if (isMarkerSelect(event, SESSION_MANAGER_MARKER)) {
    return translateSessionManagerSelect(event, sid, requestId)
  }
  if (isMarkerSelect(event, CANVAS_MARKER)) {
    return translateCanvasSelect(event, sid, requestId)
  }
  // 可降级 marker 家族（表驱动，保序）：检测失败逐级降级，全不命中 → 普通对话框
  for (const { marker, translate } of MARKER_DIALOG_FALLBACKS) {
    if (isMarkerSelect(event, marker)) {
      const dialogEvents = translate(event, sid, requestId, dialogMethod)
      if (dialogEvents) return dialogEvents
      // 检测失败（非合法 JSON / payload 检查不过）→ 降级后续 marker / 普通 select
    }
  }
  return translatePlainDialogRequest(event, sid, requestId, dialogMethod)
}

/**
 * marker 家族统一检查（六个 title-marker 分支共用）：select 方法 + title 精确匹配。
 * 检测失败时各 marker 分支自行降级普通 select（见 translateInteractiveRequest）。
 */
function isMarkerSelect(event: PiExtensionUiRequestEvent, marker: string): boolean {
  return event.method === 'select' && event.title === marker
}

/** extension_ui_request — route by method (setStatus, setWidget, editor, etc.) */
function handleExtensionUIRequest(event: PiExtensionUiRequestEvent, sid: string): PiTranslatedEvent[] {
  const method = event.method

  if (method === 'setStatus') return translateStatusRequest()

  if (method === 'setWidget') return translateSetWidgetRequest(event, sid)

  // setEditorText → extension:setEditorText
  if (method === 'set_editor_text') {
    return [{ kind: 'message', message: { type: 'extension:setEditorText', payload: { sessionId: sid, text: String(event.text ?? '') } } }]
  }

  if (method === 'notify') return translateNotifyRequest(event, sid)

  if (INTERACTIVE_UI_METHOD_SET.has(method)) {
    return translateInteractiveRequest(event, sid)
  }

  // RT-2#7：未知 method 不再静默 noop——pi 升级新增 method（尤其阻塞式交互）时无痕
  // 丢弃会让 pi 侧 Promise 永挂、对话永无响应；warn 留痕让漂移可诊断（对照
  // handleMessageUpdate default 分支的同款 warn）。已知落点：setTitle（宿主不实现，
  // pi fire-and-forget 无损失，预决策只补类型与 warn）。
  console.warn('[EventAdapter] Unhandled extension_ui_request method:', method)
  return [{ kind: 'noop' }]
}

/**
 * assistant turn 起始块（handleMessageStart 的 `!msg` 分支与无 role 兜底分支共用）：
 * 生成 messageId 供 file_changes 挂载并跟踪到 interpreter 态。
 */
function assistantTurnStart(sid: string): PiTranslatedEvent[] {
  const messageId = `a-${randomUUID()}`
  return [
    { kind: 'turn-start', messageId },
    // chat-log T-b1：message_start 占位记录帧携带 live key（api.md「协议帧」表：
    // `key` = runtime 分配的 a-<uuid>，messageId 旧名保留一版兼容期）。
    { kind: 'message', message: { type: 'message.message_start', payload: { sessionId: sid, messageId, key: messageId } } },
  ]
}

/** message_start — role-based routing for non-assistant messages */
function handleMessageStart(event: PiMessageStartEvent, sid: string): PiTranslatedEvent[] {
  // pi 事件是强类型契约（ADR-0037），但 message_start.message 含 pi 声明之外的运行时字段
  // （summary / tokensBefore / fromId / customType / details / display），且 assistant turn 开始时
  // message 缺省。此处局部放宽为 Record 提取这些超范围字段。
  const msg = event.message as unknown as Record<string, unknown> | undefined
  if (!msg) {
    // assistant turn 开始（无 role）。
    return assistantTurnStart(sid)
  }

  const role = msg.role as string | undefined

  // [HISTORICAL] user role 的 message_start 必须忽略（A-08，W3 时序注释更新）：
  // pi 0.84.1 实态 = **agent 循环开头 + turn 边界注入 pending 时**发射——pi-agent-core
  // agent-loop.js:52-54（runAgentLoop 入口：agent_start → turn_start → 逐 prompt emit
  // message_start/end{role:'user'}，先于首个 assistant 流）与 :95-99（runLoop turn 边界
  // 注入 pending（steering/followUp 转入的 user 消息）时 emit）。实测事件序：
  // agent_start → turn_start → message_start{user} → message_end{user} → message_start{assistant}
  // → message_update*...（旧注释「每个 turn 末尾 emit」描述的是 toolResult role 的 message_start，
  // agent-loop.js:550 emitToolResultMessage——turn 末尾发的是 toolResult，非 user）。
  // 若不过滤 user role，前端会为 user prompt 再建一个空气泡（渲染撕裂、findLastAssistantIndex
  // 错位）。fork 0.75.5 不发此事件；切 upstream 0.80.3（ac83b578）后出现。与 toolResult
  // 同属「内部记账」语义。过滤行为不变。
  if (role === 'user') return [{ kind: 'noop' }]

  // pi 1.0.0 system role（B2）：系统提示词与工具集变更的持久化消息（declareToolChanges
  // 注入的 toolsAdded/toolsRemoved 记录 + system prompt 快照），内部记账语义与 user/toolResult
  // 同族——对话流不显示（原始历史不变），持久化侧经 message_end 落盘由 apply-entry reducer
  // 处理（ PiSessionMessageEntry role 联合已登记 'system'）。start 侧转发会给前端建空气泡，
  // 与 user/toolResult 同理由此跳过。
  if (role === 'system') return [{ kind: 'noop' }]

  // toolResult 是 pi agent-core 工具执行完毕的内部记账（agent-loop.js emitToolResultMessage：
  // executeToolCalls 后 emit message_start/end{role:'toolResult'}）。
  // 前端已通过 tool_execution_end 拿到 output，toolResult message_start 对前端是噪声——
  // 若转发，chat-chunk-processor 会建空 assistant message，干扰 findLastAssistantIndex
  // 导致后续 tool_call_end 匹配错位（toolCall 永久卡 running）。
  // 与历史路径 message-converter.ts:36（toolResult 合并进父 assistant，非独立消息）语义一致。
  if (role === 'toolResult') return [{ kind: 'noop' }]

  // [HISTORICAL] compactionSummary / branchSummary 的 message_start 分支已在 M5 删除——
  // grep 历史 session JSONL 确认 pi 从不 emit message_start{role:compactionSummary|branchSummary}
  //（死分支）。压缩/分支摘要改由 compaction_end 事件（event-interpreter.handleCompactionEnd）
  // 与 entry 树重建（mapSessionEntries → convertPiHistory）两条通路覆盖，不经 message_start。
  // custom message from pi.sendMessage（扩展注入的结构化通知，如 subagent-bg-notify）。
  // 用独立 type 'message.customStart'，与 assistant turn 的 message_start 区分——
  // 前端 message_start handler 默认建 role:'assistant' 气泡，custom 不应走那条路径。
  // subagent-directive 类 custom 消息在此仍走 generic 通路（display:false → 前端不可见），
  // 可见的定向气泡由 message_end 侧附加的 subagent.directive 广播驱动（见 handleMessageEnd），
  // 此处不特判——特判会产生第二条可见通路导致双气泡。
  // customType 字段经 typeof 收窄（type-safety review：来源是 extension 第三方代码，
  // 畸形值不得以谎报类型进 wire 帧）；content/details/display 同款检查缺省。
  if (typeof msg.customType === 'string') {
    const customDetails = typeof msg.details === 'object' && msg.details !== null && !Array.isArray(msg.details)
      ? (msg.details as Record<string, unknown>)
      : undefined
    return [{
      kind: 'message',
      message: {
        type: 'message.customStart',
        payload: {
          sessionId: sid,
          customType: msg.customType,
          content: typeof msg.content === 'string' ? msg.content : undefined,
          details: customDetails,
          display: typeof msg.display === 'boolean' ? msg.display : undefined,
        },
      },
    }]
  }
  // 兜底：assistant turn（有 msg 但无 role）—— 同样生成 messageId 供 file_changes 挂载 + 采 baseline。
  return assistantTurnStart(sid)
}

/**
 * message_end 允许下发的 role 白名单（business-logic review S2 结构防线）。
 *
 * pi 0.84.1 实证（agent-session.js:380「Other message types (bashExecution, compactionSummary,
 * branchSummary) are persisted elsewhere」；recordBashResult :2225 直 appendMessage 不 emit）
 * 这些 role 不经 message_end 事件。但该假设此前只存在于注释——若未来 pi 版本对未建模
 * role 补发 message_end，registry 端会将其喂 applyEntry 的 append 分支，与 bashResultEffect
 * / compactionSummary effect 已各自喂入的一次构成 reducer messages 双计（正是「live ≡ reload」
 * 要消灭的 bug 形态）。此处白名单把协议假设升级为结构防线：未列 role warn + 跳过。
 *
 * custom 判定对齐 handleMessageStart（msg.customType 存在而非 role === 'custom'——pi custom
 * message 的权威标识是 customType 字段）。
 *
 * [chat-log T-b2] system role 从本文件的「静默跳过集」迁出：pi 1.0.0 起 system 是已建模的
 * 合法 role（系统提示词与工具集变更的持久化消息，预期会出现在 message_end，B2），新设计
 * 「message_end{system} 不跳过、入日志为 entry 记录（reducer case 'system' no-op 不显示）」
 * ——export(log) ≡ 文件重放含 system（api.md 记录种类登记表 / C#5）。原
 * MESSAGE_END_SILENT_SKIP_ROLES 常量随之退役（C5 静态扫描断言其不再含 system）。
 */
const MESSAGE_END_ALLOWED_ROLES = new Set(['user', 'assistant', 'toolResult', 'system'])

/**
 * message_end — 重构 message entry 作为实时 feed 载体（W21，D5 单一 reducer 双路喂入的实时侧）。
 *
 * pi 把 message_end 作为 user/assistant/toolResult/custom 四种 message 持久化的唯一触发点
 * （agent-session.ts:545-561：emit message_end → appendMessage/appendCustomMessageEntry），
 * 事件流顺序 ≡ entry 追加顺序——这是 live ≡ reload 的协议层依据（W5 实测）。
 *
 * entry 字段：
 * - id 恒缺省：pi 在 emit **之后**才 appendMessage 分配 uuidv7 entry id，事件上拿不到。
 *   reducer 按 `e<N>` 确定性派生；W22 权威对账（broadcast≡get_state）靠 get_entries。
 * - timestamp = 运行时到达时刻（Date.now()，≈ pi appendMessage 落盘时刻）——与 reload 侧
 *   JSONL entry 级 timestamp 同义（[chat-flow-consistency D3 修正]， rationale 见下方内联
 *   注释：message 级 timestamp 是消息开始时刻，用作 entry timestamp 会致回合定格恒 1s）。
 * - turnId 不填：pi 事件不带 turn 边界信息，值填充归 fix-chat-flow-order 分组 wave（类型契约
 *   字段稳定存在即可，不写投机代码——pi 上游若补 turnId 只改本构造点，reducer 不动）。
 *
 * 与 message_start 的 role 过滤（[HISTORICAL] user/toolResult 记账噪声）不同：message_end 是
 * 权威 entry 流，已建模 role（user/assistant/toolResult/custom，见 MESSAGE_END_ALLOWED_ROLES）
 * 全量下发不过滤——user 消息与 appendUser 的乐观插入、toolResult 与 tool_execution_end 的
 * 回填，去重/合并归 core store 的 reducer 接入层编排。未建模 role（bashExecution 等）由
 * 白名单防线跳过（双计防线）。
 *
 * subagent-directive custom message 在本 handler 附加 subagent.directive 定向广播
 * （composer-symbol-system §3.3.3a live 链路）——挂 message_end 不挂 message_start 的
 * 原因见下方内联注释。
 */
function handleMessageEnd(event: PiMessageEndEvent, sid: string): PiTranslatedEvent[] {
  const msg = event.message as unknown as Record<string, unknown> | undefined
  if (msg === undefined || typeof msg.role !== 'string') {
    // 防御：message_end 恒带 message（pi 契约），缺失/畸形时降级丢弃（warn 可观测，不中断事件流）
    console.warn(`[EventAdapter] message_end without message or role, skipping sid=${sid}`)
    return [{ kind: 'noop' }]
  }
  const isCustom = typeof msg.customType === 'string'
  if (!isCustom && !MESSAGE_END_ALLOWED_ROLES.has(msg.role)) {
    // 未建模 role 防线：pi 当前不经 message_end 发这些 role，命中说明 pi 行为漂移——
    // warn 可观测 + 跳过（防 registry 端与既有 effect 双计），不中断事件流。
    console.warn(
      `[EventAdapter] message_end with unmodeled role '${msg.role}', skipping (dual-count guard, sid=${sid})`,
    )
    return [{ kind: 'noop' }]
  }
  // [chat-log T-b2] pi 1.0.0 system role（系统提示词 / 工具集变更的持久化消息）：入日志为
  // entry 记录，不下发 live 帧（reducer case 'system' no-op，对话流不显示；下发只会让消费方
  // 多走一次空派发）。export(log) ≡ 文件重放由此含 system（api.md 登记表 / C#5）。
  const isSystemSilent = !isCustom && msg.role === 'system'
  if (isSystemSilent) {
    const tsMs = Date.now()
    return [{
      kind: 'chat-log-entry',
      entry: { type: 'message', parentId: null, timestamp: new Date(tsMs).toISOString(), message: msg },
    }]
  }
  // [chat-flow-consistency D3 修正] 合成 entry.timestamp = 到达时刻（≈ pi appendMessage 落盘
  // 时刻），不用 msg.timestamp——pi 的 message 级 timestamp 是消息开始时刻（faux 更早：播种
  // 即预创建），而 JSONL entry 级 timestamp 是追加时刻（≈ 产出结束，session-entry-mapper
  // applyEntryEndTimes 的 reload 回填语义）。live 帧自称落盘 entry 镜像，timestamp 必须与
  // 持久化 entry 同义，否则定稿重建写出的 endedAt ≈ 开始时刻（回合定格恒 1s + 区间倒挂，
  // A1b 验收判定项 4 实证）——live ≡ reload 的同源对齐由此恢复。
  const tsMs = Date.now()
  const entry: PiMessageEntry = {
    type: 'message',
    parentId: null,
    timestamp: new Date(tsMs).toISOString(),
    message: msg as PiMessageEntry['message'],
  }
  // [chat-log identity-bind] durable key = host-internals message_end 替换钩子写进消息体的
  // `taijiMsgId`（随 entry 持久化，api.md「消息体字段」节）：user = clientUuid（`u-<36hex>`
  // 带标记 / `m-<uuid>` 无标记）、assistant = `a-<uuid>`。顶层冗余字段便于消费方读取
  // （core bind 分支按它回填 piEntryId），同时作为 user 记录的 key（live key 同值——
  // user 帧原本不带 key，记录键为空；assistant 的 live key 由 interpreter 的 messageId 携带）。
  // 缺省（旧版 / 扩展未装）= 该消息未绑定，消费方 warn 一次后按 live key 处理，不猜。
  const durableKey = readIdentityField(msg, 'taijiMsgId')
  const events: PiTranslatedEvent[] = [{
    kind: 'message',
    message: {
      type: 'message.message_end' as ServerMessageType,
      payload: {
        sessionId: sid,
        entry,
        ...(durableKey !== undefined ? { key: durableKey, durableKey } : {}),
      },
    },
  }]
  // subagent-directive：附加定向广播（renderer U2b 聊天流插定向气泡的 live 信号）。
  // 为什么挂 message_end 而非 message_start：pi sendMessage（无 triggerTurn）对同一 custom
  // message 双发 message_start + message_end（0.84.1 dist agent-session.js:1093-1096，append
  // 后连发两事件），挂 start 会双广播；message_end 是持久化锚定事件（上方 W21 注释：live ≡
  // reload 的协议层依据），定向广播数据源即持久化 entry。payload 字段经
  // shared.parseSubagentDirective 单点解析（与 reload 链路 mapSessionEntries 同一解析器，
  // 字段一致性构造性成立）；details 畸形 → 不广播（降级为不可见 generic custom 消息，
  // 与 reload 侧 display 透传不覆写的降级行为对称）。
  if (isCustom && msg.customType === SUBAGENT_DIRECTIVE_CUSTOM_TYPE) {
    const directive = parseSubagentDirective(msg.content, msg.details)
    if (directive) {
      events.push({
        kind: 'message',
        message: {
          type: 'subagent.directive',
          payload: {
            sessionId: sid,
            subagentId: directive.subagentId,
            slug: directive.slug,
            direction: directive.direction,
            text: directive.text,
          },
        },
      })
    }
  }
  return events
}

/**
 * update 帧流式输出尾窗上限（设计 bash-running-stream-output §6.4 D4）：
 * message.tool_call_update 是 stream 类消息入 WS replay ring（1000 帧），不截断则
 * 单帧 output/outputRaw 双字段可至 pi 快照 50KB 量级 → ring 满载 ≈100MB 常驻。
 */
const STREAM_OUTPUT_CAP_BYTES = 8192

/** ANSI CSI 序列终止字节区间下界（ESC 序列以 0x40 收尾） */
const ANSI_TERMINATOR_MIN = 0x40
/** ANSI CSI 序列终止字节区间上界（ESC 序列以 0x7E 收尾） */
const ANSI_TERMINATOR_MAX = 0x7e
/** '[' 的 ASCII 码：CSI 引导字节，虽落在终止区间但判定时须排除（见 tailWindow 注释） */
const CSI_INTRODUCER = 0x5b
/** Unicode 低代理区下界（孤儿低代理 = 劈开代理对，起点前移一位） */
const LOW_SURROGATE_MIN = 0xdc00
/** Unicode 低代理区上界 */
const LOW_SURROGATE_MAX = 0xdfff

/** CSI 序列终止字节区间（ANSI ESC 序列以 0x40-0x7E 收尾，仅对 CSI 充分——OSC/DCS 残段按字面渲染为已接受代价）。 */
function isAnsiTerminator(code: number): boolean {
  return code >= ANSI_TERMINATOR_MIN && code <= ANSI_TERMINATOR_MAX
}

/**
 * 尾部保留截断（D4 两分支，不变式「截断后 ≤ cap 无例外」）：
 * - 换行锚分支：截断点（len - cap）之后存在换行 → 从首个换行起保留尾窗（整行起步，长度 < cap）；
 * - 硬切回退分支（三步管线）：① 在截断点硬切 → ② ANSI 残片推进（截断点落在 CSI 序列中段——
 *   向前最近 \x1b 到截断点无终止字节——则起点推进到残缺序列的 CSI 终止字节 +1）→
 *   ③ 码点边界回退（起点为孤儿低代理——前一码元是高代理 0xD800-0xDBFF——则前移一位，不劈开代理对）。
 * 步骤 ②③ 只会推进起点（丢弃更多），截断结果恒 ≤ cap。
 */
function tailWindow(text: string, cap: number): string {
  if (text.length <= cap) return text
  const cut = text.length - cap
  const newlineIdx = text.indexOf('\n', cut)
  if (newlineIdx !== -1) return text.slice(newlineIdx + 1)
  let start = cut
  // ANSI 残片推进：判定截断点是否落在残缺 CSI 序列内。
  // 注意：'['（0x5B）虽在终止字节区间，但它是 CSI 引导字节——判定时排除紧随 ESC 的 '['，
  // 否则任何 CSI 序列都被立即判“已终止”，中段检测永不可达（设计 D4 要求覆盖 CSI 中段用例）。
  const escIdx = text.lastIndexOf('\x1b', cut - 1)
  if (escIdx !== -1) {
    let terminated = false
    for (let i = escIdx + 1; i < cut; i++) {
      if (i === escIdx + 1 && text.charCodeAt(i) === CSI_INTRODUCER) continue
      if (isAnsiTerminator(text.charCodeAt(i))) {
        terminated = true
        break
      }
    }
    if (!terminated) {
      for (let i = start; i < text.length; i++) {
        if (isAnsiTerminator(text.charCodeAt(i))) {
          start = i + 1
          break
        }
      }
    }
  }
  // 码点边界回退：起点落在低代理区 = 前一高代理被劈开，前移一位
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start)
    if (code >= LOW_SURROGATE_MIN && code <= LOW_SURROGATE_MAX) start += 1
  }
  return text.slice(start)
}

/**
 * content 数组形态（AgentToolResult 规范形态）partialResult → 流式文本归一 + 尾窗截断。
 * 截断发生在 stripAnsi 之前的原文上；截断后的原文重新包装走 normalizePiToolResult，
 * output（stripAnsi）/ outputRaw（含 ANSI 时）由构造同源派生——不变式
 * 「当 outputRaw 存在时 output === stripAnsi(outputRaw)」成立。images running 态不消费。
 */
function normalizeWithTailCap(raw: Record<string, unknown>): { output: string; outputRaw?: string } {
  const rawText = (raw.content as Array<Record<string, unknown>>)
    .filter((c) => c.type === 'text')
    .map((c) => (c.text as string) ?? '')
    .join('\n')
  const tail = tailWindow(rawText, STREAM_OUTPUT_CAP_BYTES)
  const { output, outputRaw } = normalizePiToolResult({ content: [{ type: 'text', text: tail }] })
  return outputRaw !== undefined ? { output, outputRaw } : { output }
}

/** tool_execution_update — forward detail (partialResult is unknown: string or object, extract details if present) */
function handleToolExecutionUpdate(event: PiToolExecutionUpdateEvent, sid: string): PiTranslatedEvent[] {
  // partialResult 是 unknown（pi 声明 any，运行时形态不定）。按 typeof 分流：
  //   object → 提取 .details（含 __gui__），无 details 时 fallback 用整个对象（兼容 subagent 扁平 progress）。
  //   string → 原样作 detail。
  const partialResult = event.partialResult
  const detail: string | Record<string, unknown> | undefined =
    partialResult != null && typeof partialResult === 'object'
      ? ((partialResult as Record<string, unknown>).details as Record<string, unknown> | undefined)
        ?? (partialResult as Record<string, unknown>)
      : (partialResult as string | undefined)
  // content 数组形态（pi bash 快照）→ 归一流式文本并尾窗截断；其余形态不产出 output（判别式防非规范形态污染）
  const normalized =
    partialResult != null &&
    typeof partialResult === 'object' &&
    Array.isArray((partialResult as Record<string, unknown>).content)
      ? normalizeWithTailCap(partialResult as Record<string, unknown>)
      : undefined
  return [{
    kind: 'message',
    message: {
      type: 'message.tool_call_update',
      payload: {
        sessionId: sid,
        toolCallId: event.toolCallId,
        detail,
        ...(normalized?.output !== undefined && { output: normalized.output }),
        ...(normalized?.outputRaw !== undefined && { outputRaw: normalized.outputRaw }),
      },
    },
  }]
}

/** extension_error — field rename extensionPath → extensionName + errorEvent */
function handleExtensionError(event: PiExtensionErrorEvent, sid: string): PiTranslatedEvent[] {
  return [{
    kind: 'message',
    message: {
      type: 'extension.error',
      payload: {
        sessionId: sid,
        extensionName: event.extensionPath,
        error: event.error,
        errorEvent: event.event,
      },
    },
  }]
}

/** auto_retry_start → message.auto_retry_start */
function handleAutoRetryStart(event: PiAutoRetryStartEvent, sid: string): PiTranslatedEvent[] {
  return [{
    kind: 'message',
    message: {
      type: 'message.auto_retry_start',
      payload: {
        sessionId: sid,
        attempt: event.attempt,
        maxAttempts: event.maxAttempts,
        delayMs: event.delayMs,
        errorMessage: event.errorMessage,
      },
    },
  }]
}

/** auto_retry_end → message.auto_retry_end */
function handleAutoRetryEnd(event: PiAutoRetryEndEvent, sid: string): PiTranslatedEvent[] {
  return [{
    kind: 'message',
    message: {
      type: 'message.auto_retry_end',
      payload: {
        sessionId: sid,
        success: event.success,
        attempt: event.attempt,
        finalError: event.finalError,
      },
    },
  }]
}

/** session_info_changed → session.renamed + 内存态 label 回写（interpreter 编排）
 * + chat-log `entry` 记录（T-b2，api.md 登记表 session_info 行：reducer no-op，登记防漂移） */
function handleSessionInfoChanged(event: PiSessionInfoChangedEvent, sid: string): PiTranslatedEvent[] {
  return [
    // 回写 session.label 内存态（interpreter 调 sessionService.setLabelCache——事件路径
    // 唯一写方，PR #185 MF1；label ReplicatedState 实例已撤销，无失效接线）
    { kind: 'session-renamed', name: event.name },
    {
      kind: 'message',
      message: {
        type: 'session.renamed',
        payload: { sessionId: sid, name: event.name },
      },
    },
    // 记录形态镜像 pi 落盘的 session_info entry（session-manager appendSessionInfo：
    // {type:'session_info', id, parentId, timestamp, name}）——reducer default no-op 不显示。
    { kind: 'chat-log-entry', entry: { type: 'session_info', parentId: null, timestamp: new Date().toISOString(), name: event.name } },
  ]
}

/** thinking_level_changed → session.thinkingLevelSet + thinkingLevel 实例失效（interpreter 编排）
 * + chat-log `entry` 记录（T-b2，api.md 登记表 thinking_level_change 行：reducer no-op，登记防漂移） */
function handleThinkingLevelChanged(event: PiThinkingLevelChangedEvent, sid: string): PiTranslatedEvent[] {
  const level = event.level
  return [
    // thinkingLevel 实例失效（interpreter 调 thinkingLevelState()?.markDirty()，事件只做
    // 失效不回写）——session.thinkingLevel 的写方是 setThinkingLevel RPC 命令路径，
    // 事件路径不触碰该缓存；前端即时更新走下方 session.thinkingLevelSet 帧
    { kind: 'thinking-level', level },
    { kind: 'message', message: { type: 'session.thinkingLevelSet', payload: { sessionId: sid, level } } },
    // 记录形态镜像 pi 落盘的 thinking_level_change entry（agent-session.js:2026-2028 仅在
    // 变化时 append + emit）——reducer default no-op 不显示。
    { kind: 'chat-log-entry', entry: { type: 'thinking_level_change', parentId: null, timestamp: new Date().toISOString(), level } },
  ]
}

/** status → message.status passthrough */
function handleStatus(event: PiStatusEvent, sid: string): PiTranslatedEvent[] {
  return [{
    kind: 'message',
    message: {
      type: 'message.status',
      payload: { sessionId: sid, status: event.status, detail: event.detail },
    },
  }]
}

/** error → message.error passthrough */
function handleError(event: PiErrorEvent, sid: string): PiTranslatedEvent[] {
  return [{
    kind: 'message',
    message: {
      type: 'message.error',
      payload: { sessionId: sid, message: event.message },
    },
  }]
}

/**
 * compaction_start → compaction-start 中间事件（interpreter 编排 compaction 生命周期，M4 事件驱动）。
 *
 * pi 手动/自动 compact 都发此事件（agent-session.js:1370 手动 reason:'manual' / :1608 自动
 * reason:'threshold'|'overflow'）。reason 原样透传，interpreter 据此广播 session.compacting{reason}
 * 并驱动前端文案区分手动/自动。
 */
function handleCompactionStart(event: PiCompactionStartEvent, _sid: string): PiTranslatedEvent[] {
  return [{ kind: 'compaction-start', reason: event.reason }]
}

/**
 * compaction_end → compaction-end 中间事件（interpreter 唯一驱动 compaction 终态，M4 事件驱动）。
 *
 * result/aborted/errorMessage 原样透传，失败判据由 interpreter 以 errorMessage 真值为准
 * （非 aborted 字段——pi 三种 aborted:true 形态在 errorMessage 真值层面一致，都 falsy）。
 * result 类型已收紧为 PiCompactionResult（M5，S5），interpreter 运行时读 summary/tokensBefore/estimatedTokensAfter。
 */
function handleCompactionEnd(event: PiCompactionEndEvent, _sid: string): PiTranslatedEvent[] {
  const result = event.result
  return [
    {
      kind: 'compaction-end',
      reason: event.reason,
      result: event.result,
      aborted: event.aborted,
      ...(event.errorMessage !== undefined ? { errorMessage: event.errorMessage } : {}),
    },
    {
      kind: 'chat-log-entry',
      entry: {
        type: 'compaction',
        parentId: null,
        timestamp: new Date().toISOString(),
        ...(result?.summary !== undefined ? { summary: result.summary } : {}),
        ...(result?.firstKeptEntryId !== undefined ? { firstKeptEntryId: result.firstKeptEntryId } : {}),
        ...(result?.tokensBefore !== undefined ? { tokensBefore: result.tokensBefore } : {}),
        ...(result?.details !== undefined ? { details: result.details } : {}),
      },
    },
  ]
}

/**
 * entry_appended → record-entry-appended 失效信号（W18，D4；customType 放宽为任意 string）。
 *
 * pi 只对 extension appendEntry 发射本事件（agent-session.ts appendEntry 回调唯一发射点，
 * message entry 不发射——W25 契约测试固化）。历史形态只对 subagent-record /
 * workflow-record / plan-state 三族产出失效信号；放宽（D5「失效转发的三段链路」①）后
 * 任何 type==='custom' 且 customType 为 string 的 entry 一律产出失效信号（customType
 * 透传）——「避免无关 entry 触发拉取」的既有约束改由派发层订阅者存在性守住（无订阅者
 * no-op）；record 三族消费方 invalidateRecordEntries 的内部 customType 早退门保留，
 * 非三族 customType 到达即早退，三族既有行为不变（每加一个镜像消费者不再改适配点）。
 *
 * 事件 payload（entry 对象）不进任何数据缓存：失效信号只携带 customType，数据本体由
 * get_entries 权威拉取获得（ReplicatedState「事件只做失效」核心不变量）。
 */
function handleEntryAppended(event: PiEntryAppendedEvent, _sid: string): PiTranslatedEvent[] {
  const entry = event.entry as { type?: unknown; customType?: unknown } | null
  // 记录化先于 customType 收窄：任何形态完好的 entry 都入日志（customType typeof 收窄只
  // 约束下方失效信号——来源是 extension 第三方代码，对齐 handleMessageStart 先例）。
  const events: PiTranslatedEvent[] = entry === null || typeof entry !== 'object'
    ? []
    : [{ kind: 'chat-log-entry', entry }]
  if (!entry || entry.type !== 'custom' || typeof entry.customType !== 'string') return events.length > 0 ? events : [{ kind: 'noop' }]
  events.push({ kind: 'record-entry-appended', customType: entry.customType })
  return events
}

/**
 * agent_settled —— run 级联结束信号（W1 fix-chat-flow-order，探针 ②）。
 *
 * pi 侧时序（0.84.1 dist 实测锚点）：_runAgentPrompt 的 finally 先
 * _flushPendingBashMessages()（agent-session.js:754，streaming 期间缓存的 bash entry
 * 此刻统一落盘）再 await _emitAgentSettled()（:755 → :327-336 emit agent_settled）。
 * 故本事件到达时，pi session 文件内 bash entry 已就位——dispatcher 据此 flush
 * per-session bash 待落列（message-dispatcher.flushPendingBashResults），taiji live
 * 入流位置构造性对齐 pi 落盘位置（级联末）。与 agent_end 的区别：followUp drain
 * 续跑发生在 _runAgentPrompt 内部 while 循环（同一次 settled 级联），agent_end 每
 * agent loop 迭代都发，不是级联边界。
 */
function handleAgentSettled(_event: PiAgentSettledEvent, _sid: string): PiTranslatedEvent[] {
  return [{ kind: 'agent-settled' }]
}

// ── Null-event types (lifecycle events not forwarded to frontend) ──
// 注意：turn_end 不在此列——它经 handleTurnEndPi 提取 usage 触发 context.update（见 DISPATCHER）。
// [composer-genstats-ttft] turn_start 已移出此列（原丢弃）——LLM 请求起算锚点，经
// handleTurnStart 翻译为 llm-request-start（采样锚点，无前端行为）。
// [W1 fix-chat-flow-order] agent_settled 移出此列（原「taiji 不消费——显式登记忽略」）：
// bash entry 化（conversation-turn-attribution D2）需要它作「run 级联结束」信号——pi 在
// _runAgentPrompt 的 finally 先 _flushPendingBashMessages()（agent-session.js:744-756）再
// _emitAgentSettled()（:327-336），故 agent_settled 是唯一保证晚于 bash 落盘 flush 的可观测
// 信号（agent_end 不行：followUp drain 级联中每轮 agent loop 都发，非级联边界）。
// compaction_start/compaction_end 在 M4 移出此列（改事件驱动，interpreter 唯一编排 compaction 生命周期）。
// agent_start 在 M5 移出此列——其 hook 分支在 translate() 内单独消费（onPiEvent/agent_start hook，
// 消费方是插件 executeHooks，S1）。若放回 NULL_EVENTS 会被此处 short-circuit，hook 分支不可达。
// [W18] entry_appended 移出此列——产出失效信号（handleEntryAppended：record 三族派生缓存
// markDirty → 防抖 get_entries 增量重新拉取；customType 已从三字面量放宽为任意 string——D5
// 「失效转发的三段链路」①，「避免无关 entry 触发拉取」由派发层订阅者存在性守住，
// record 三族消费方 invalidateRecordEntries 内部早退门保留）。
// （W21 TODO(W18) 锚点在此兑现；message entry 不发射本事件，W25 契约）。
// [W21] message_end 移出此列——重构 message entry 喂前端 reducer（handleMessageEnd，实时 feed
// 权威载体）。pi 上游未来若为常规 message append 补发射 entry_appended：只换喂入源头
// （entry_appended → entry 构造），reducer 不动。
// [session-trace A33] agent_settled / message_end / entry_appended 同时追加 trace-trigger 输出
// （interpreter 调 onTraceSync 做追赶式 since 拉取）——与 W1/W18/W21 的 handler 经
// withTraceTrigger 组合注册，互不取代（见 DISPATCHER）。
// bash_execution_update / queue_update / summarization_retry_*：pi 侧恒发但 taiji 零消费
// 的事件，登记为已知 no-op（不落 default warn）——bash 流 chunk 无呈现消费；queue_update
// 帧已随协议条目整链退役（队列深度展示归 session.delivery 快照帧）；摘要重试退避由
// compaction 主链路覆盖。
const NULL_EVENTS = new Set([
  'extension_config', 'extension_ui_response', 'response',
  'bash_execution_update', 'queue_update',
  'summarization_retry_attempt_start',
  'summarization_retry_finished',
])

/**
 * trace 增量路径触发事件（session-trace design D4 / A33）→ trace-trigger 中间事件。
 *
 * pi 无「每次 append 都广播」的 entry 事件（entry_appended 全仓唯一 emit 点在 extension
 * appendEntry 回调，agent-session.ts:2517），message / compaction / bash 的 append 均无
 * entry 级事件。改用三类现存事件作触发信号：message_end（每条消息 append 后）、
 * agent_settled（稳态兜底）、entry_appended（extension appendEntry）。payload 不需要——
 * interpreter 据此调 onTraceSync（get_entries(since) 追赶式拉取，pi 侧才是权威）。
 *
 * 这三类事件同时是 main 侧 W21（实时 feed）/ W1（bash flush）/ W18（派生缓存失效）的
 * 载体——DISPATCHER 单 handler 契约下用 withTraceTrigger 组合注册：原 handler 输出在前、
 * trace-trigger 追加在后，互不取代（曾因两组 DISPATCHER.set 叠加导致 Map 后写覆盖前写）。
 */
function withTraceTrigger(base: Handler): Handler {
  return (event, sid) => {
    const out = base(event, sid)
    // 运行时检查收窄 trigger 字面量（组合点只注册这三个事件，检查防未来误用扩大）
    return TRACE_TRIGGER_SOURCES.has(event.type)
      ? [...out, { kind: 'trace-trigger', trigger: event.type as 'message_end' | 'agent_settled' | 'entry_appended' }]
      : out
  }
}

const TRACE_TRIGGER_SOURCES = new Set(['message_end', 'agent_settled', 'entry_appended'])

/**
 * [reload-closeout D2] agent_settled 追加 record-reconcile-trigger 输出——interpreter 调
 * onRecordReconcile（送达水位对账路径：重跑同一条 fetch→merge→publish 管线，发布门 = 已
 * 发布快照水位，diff 非空补发）。组合注册形态照抄 withTraceTrigger（DISPATCHER 单
 * handler 契约下「原 handler 输出在前、追加在后」，互不取代）；只挂 agent_settled——
 * run 级联结束、晚于 pi 落盘 flush 的唯一边界信号（Q3 查证，见 handleAgentSettled 注释）。
 */
function withRecordReconcileTrigger(base: Handler): Handler {
  return (event, sid) => {
    const out = base(event, sid)
    return event.type === 'agent_settled' ? [...out, { kind: 'record-reconcile-trigger' }] : out
  }
}

// ── Dispatcher map ─────────────────────────────────────────────────
// handler 入参是窄类型（PiMessageUpdateEvent 等），DISPATCHER value 是联合入参签名。
// TS 逆变：窄入参 handler 不能直接赋给联合入参函数类型，注册处用 as 断言（运行时 event
// 已由 translate 按 type 分派，handler 只会收到匹配类型的 event）。
type Handler = (event: PiEvent, sid: string) => PiTranslatedEvent[]
const DISPATCHER = new Map<string, Handler>()
;(function registerHandlers() {
  DISPATCHER.set('message_update', handleMessageUpdate as Handler)
  DISPATCHER.set('tool_execution_start', handleToolExecutionStart as Handler)
  DISPATCHER.set('tool_execution_end', handleToolExecutionEnd as Handler)
  DISPATCHER.set('agent_end', handleAgentEnd as Handler)
  // [composer-genstats-ttft] turn_start：移出 NULL_EVENTS 后在此注册——采样锚点（无前端行为）
  DISPATCHER.set('turn_start', handleTurnStart as Handler)
  DISPATCHER.set('turn_end', handleTurnEndPi as Handler)
  DISPATCHER.set('extension_ui_request', handleExtensionUIRequest as Handler)
  DISPATCHER.set('message_start', handleMessageStart as Handler)
  // [W21] message_end：移出 NULL_EVENTS 后在此注册——重构 message entry 喂前端 reducer；
  // [session-trace A33] 组合追加 trace-trigger（interpreter onTraceSync 补充拉取）
  DISPATCHER.set('message_end', withTraceTrigger(handleMessageEnd as Handler))
  DISPATCHER.set('tool_execution_update', handleToolExecutionUpdate as Handler)
  DISPATCHER.set('extension_error', handleExtensionError as Handler)
  DISPATCHER.set('auto_retry_start', handleAutoRetryStart as Handler)
  DISPATCHER.set('auto_retry_end', handleAutoRetryEnd as Handler)
  DISPATCHER.set('session_info_changed', handleSessionInfoChanged as Handler)
  DISPATCHER.set('thinking_level_changed', handleThinkingLevelChanged as Handler)
  // Simple passthrough handlers
  DISPATCHER.set('status', handleStatus as Handler)
  DISPATCHER.set('error', handleError as Handler)
  DISPATCHER.set('compaction_start', handleCompactionStart as Handler)
  DISPATCHER.set('compaction_end', handleCompactionEnd as Handler)
  // [W18] entry_appended：移出 NULL_EVENTS 后在此注册——custom entry 失效信号
  // （handleEntryAppended，任意 string customType 透传）；[session-trace A33] 组合追加 trace-trigger
  DISPATCHER.set('entry_appended', withTraceTrigger(handleEntryAppended as Handler))
  // [W1 fix-chat-flow-order] agent_settled：run 级联结束信号（bash 待落列 flush 触发点，
  // 见 handleAgentSettled 注释）；[session-trace A33] 组合追加 trace-trigger；
  // [reload-closeout D2] 组合追加 record-reconcile-trigger（送达水位对账路径）
  DISPATCHER.set('agent_settled', withRecordReconcileTrigger(withTraceTrigger(handleAgentSettled as Handler)))
})()

/**
 * 诊断日志开关：`TAIJI_DEBUG_PI_EVENTS=1` 时打印每个 pi 原始事件。
 *
 * 用途：定位「pi 卡死/坏 session」类问题（handoff 2026-07-04 P1）。坏 session 的特征
 * 是 JSONL 只有 session + session_info 两行、零 message——pi 接收了 prompt 创建了
 * session 但 LLM 调用从未成功产出 assistant 回复。开启此开关可观察坏 session 产生时
 * pi 到底发了什么事件（或什么都没发），从而区分：
 *   - 情况 A：pi 子进程静默卡死（无任何事件）→ pi 侧问题
 *   - 情况 B：pi 发了异常事件流（被 adapter 误吞/误译）→ adapter 逻辑修复
 *
 * 默认关闭，生产无噪声。复现步骤：dev 模式启动前 `export TAIJI_DEBUG_PI_EVENTS=1`，
 * 复现坏 session 后查 runtime stdout 中该 sessionId 的事件序列。
 */
const DEBUG_PI_EVENTS = process.env.TAIJI_DEBUG_PI_EVENTS === '1'

/**
 * 嵌套工具调用产块事件过滤（codemode u5 / 设计 D4，live ≡ reload 对齐）。
 *
 * 判据来源（pi 1.0.0 dist 实证，非 codemode 专属逻辑）：工具经 ctx.executeTool() 发起的
 * 嵌套调用，其 tool_execution_start / tool_execution_update / tool_execution_end 事件一律
 * 携带 parentToolCallId（dist/core/nested-tool-calls.js 三处 emit 点），且嵌套调用不落
 * 独立 transcript 条目（dist/core/extensions/types.d.ts executeTool 契约「It does not
 * appear in the transcript」——仅外层 result message 的 nestedCalls 保留有界记录）。
 * 过滤语义 = 与 transcript 派生视图对齐：reload 后嵌套调用只有
 * 外层一个工具块，live 期放行 start/end 会各产独立工具块 → 派生视图不一致。未来任何
 * ctx.executeTool 调用源自动被本过滤覆盖（现役唯一发射源为 codemode 脚本）。
 *
 * tool_execution_update 豁免（判据不含 update）：嵌套 update 不产工具块、不落 transcript，
 * 丢弃无等价性收益；且它是 subagent 翻译层的活性信号载体（U-A6 无进展守护刷新通道，嵌套
 * 执行窗口内唯一在途刷新源），丢弃会复发守护误杀。
 *
 * 空串按非嵌套放行：pi 实发恒为真实父 id，'' 属畸形值——误滤顶层事件会丢用户可见工具块
 * （数据损失），误放行嵌套事件至多多一个重复块（表观噪声），两害取轻。
 */
function isNestedToolExecutionBlockEvent(event: PiEvent): boolean {
  if (event.type !== 'tool_execution_start' && event.type !== 'tool_execution_end') return false
  const parentToolCallId = event.parentToolCallId
  return typeof parentToolCallId === 'string' && parentToolCallId !== ''
}

/**
 * 纯翻译：把单个 pi 事件翻译为 0~N 个中间事件。
 *
 * 无副作用、无可变态、不 import services 域类型。组合根负责把 translate 的结果
 * 喂给 EventInterpreter 做业务编排。
 */
export function translate(event: PiEvent, sessionId: string): PiTranslatedEvent[] {
  const eventType = event.type as string

  if (DEBUG_PI_EVENTS) {
    // 抓 pi 原始事件全貌：type + sessionId + 完整 JSON。安全起见不截断（复现场景事件量可控）。
    // JSON.stringify 对含循环引用的 pi 事件会 throw，降级打印对象本身（诊断目的已达成）。
    let serialized: string
    try {
      serialized = JSON.stringify(event)
    } catch {
      serialized = '(JSON.stringify failed)'
    }
    console.log(`[PiEvent:raw] type=${eventType} sid=${sessionId} ${serialized}`, serialized === '(JSON.stringify failed)' ? event : '')
  }

  // journal 事件报告帧检查（event-push-channel）：marker 帧恒被
  // 旁路消费，直调 translate 路径零产出。
  if (isJournalReportFrame(event)) return []

  // Lifecycle events that produce no output
  if (NULL_EVENTS.has(eventType)) return []

  // [codemode u5 / D4] 嵌套工具调用产块事件过滤——start 与 end 同点同判（update 豁免，
  // 判据来源与豁免依据见 isNestedToolExecutionBlockEvent 注释）
  if (isNestedToolExecutionBlockEvent(event)) return []

  // agent_start — 仅产 hook 事件（interpreter 触发 onPiEvent/agent_start hook）
  if (eventType === 'agent_start') {
    return [{ kind: 'hook', eventType: 'agent_start', data: {} }]
  }

  // Dispatch to registered handler
  const handler = DISPATCHER.get(eventType)
  if (handler) return handler(event, sessionId)

  console.warn('[EventAdapter] Unhandled pi event type:', eventType)
  return []
}

/**
 * handoff 专用的 turn-end 窄帧派生视图（pi1-disposition-chat-flow U3②，D5②/D15.1）。
 *
 * 入参 unknown（pi 原始事件 JSON，PiEventListener 的动态形态）→ 经 translate() 全量翻译 →
 * 取 turn-end 帧（pi agent_end 的内部翻译形态）映射为 handoff 判定所需的最小字段。
 * 目的：handoff-service（services 层）不再直听 pi 原始 agent_end（L2 泄漏点归零）——
 * pi 词汇（事件名字面量 / 类型名）止步本函数，handoff 只消费结构化窄帧。
 *
 * 返回 undefined = 本事件不产 turn-end 帧（含 NULL_EVENTS / 翻译为其他 kind），调用方
 * 直接忽略。translate() 无副作用（纯翻译，见文件头），handoff 旁路复用它不产生重复
 * 广播 / hook 副作用——副作用全部在 interpreter 侧，本函数不接 interpreter。
 */
export interface HandoffTurnEndFrame {
  /** pi 将自动重试（中间失败帧）——handoff 据此跳过等待下一轮（D15.1 ①）。 */
  willRetry: boolean
  /** 翻译后的 stopReason（STOP_REASON_MAP 归一；'error' = run 失败终态，D15.1 ②拒绝判据）。 */
  stopReason: string | undefined
  /** 最终 assistant 文本（text blocks join；无 content 或空数组 → undefined）。 */
  content: string | undefined
}

export function projectHandoffTurnEnd(event: unknown, sessionId: string): HandoffTurnEndFrame | undefined {
  const events = translate(event as unknown as PiEvent, sessionId)
  for (const ev of events) {
    if (ev.kind !== 'turn-end') continue
    const message = ev.message as { type: string; payload?: Record<string, unknown> }
    const payload = message.payload ?? {}
    const content = payload.content
    return {
      willRetry: payload.willRetry === true,
      stopReason: ev.stopReason,
      content: typeof content === 'string' && content !== '' ? content : undefined,
    }
  }
  return undefined
}

/**
 * 记录 interpret 隔离失败：单批翻译事件的编排（hook/diff/WS 转发）抛错时调用。
 *
 * 设计决策——为何此处只记录而不 re-throw / 不向用户广播：
 * - 不 re-throw：listener 跑在 pi 事件订阅回调里，re-throw 会让后续事件
 *   （含 agent_end / 最终消息）无法投递，单条坏事件炸掉整条事件流。
 * - 不在此广播 error 事件给用户：EventAdapter 是 infra 纯翻译器，按设计不持有
 *   WS send 句柄（副作用收敛在 service 层 EventInterpreter）。用户可感知的错误
 *   反馈应由 interpreter 在其自身 try 边界内负责，而非本层。
 * 故此处仅做诊断日志 + 隔离（订阅保持存活，后续事件照常处理）。
 */
function logInterpretFailure(sessionId: string, eventCount: number, err: unknown): void {
  console.error(
    `[EventAdapter] interpret error (isolated; stream continues) sid=${sessionId} events=${eventCount}:`,
    err,
  )
}

// ── EventAdapter class ─────────────────────────────────────────────

export type WsSender = (msg: ServerMessage) => void

/**
 * pi 事件订阅端的最小能力侧（EventAdapter.attach 入参，结构窄化）。
 *
 * sendExtensionUiResponse 可选（IPiEngine / RpcClient 天然满足）：仅 subagent 在途上报的
 * ack 回包用（u7b）；缺省时在途帧仍写镜像，仅不回 ack（reporter 按既有折叠重试）。
 */
export interface PiEventClient {
  onEvent(listener: PiEventListener): () => void
  sendExtensionUiResponse?(id: string, response: unknown, method?: string): void
}

/**
 * 绑定一个 pi session 的事件适配器：订阅事件 → 翻译 → 经 interpreter 回调消费。
 *
 * 纯订阅器：不持有业务态（currentMessageId/writeContents/diffChain 帧序态全部移到 interpreter），
 * 不直接 send —— 把翻译结果交给注入的 interpreter 回调（interpreter 决定副作用：转发/hook/diff/回写）。
 *
 * [u-runtime-svc] 第三个可选参数：后台任务变更检测的事件旁路（D2 触发点②）。customType
 * background-bash 消息（exit 边沿）与 bash 工具调用结束（spawn 路径）到达时，旁路回调
 * 被触发对 BackgroundTaskService 的 watched 集合跑一次变更检测（u-runtime-rpc 组合根
 * 接线到 service.checkForChanges）。旁路不进翻译输出（PiTranslatedEvent 零改动、纯旁路
 * 不改既有翻译），且消费端与 2s 轮询共享同一 last-seen mtime 状态——不是第二广播源，
 * 同一变化至多广播一次。
 */
export class EventAdapter {
  private unsub: (() => void) | null = null
  /**
   * [MF-1-13] 已向用户显形过的 translate 失败原因（stream_warn 去重）。pi 字段漂移通常
   * 按帧复发（同一畸形事件类型每次出现都炸），逐帧追加提示会刷屏；[ADAPTER-FAIL] 日志
   * 每帧照记不受此去重影响。生命周期同 adapter（session 绑定期），条目数受限于相异
   * 失败原因数（个位数级）。
   */
  private readonly notifiedTranslateFailures = new Set<string>()

  constructor(
    private sessionId: string,
    private interpret: (events: PiTranslatedEvent[]) => void,
    private onBackgroundTaskActivity?: (sessionId: string) => void,
    /** [定向复审缺陷 2] detach 转调（组合根传 interpreter.dispose）——销毁时清 interpreter 在途 timer + 置短路标志。 */
    private onDetach?: () => void,
  ) {}

  /** Start listening to events from a RpcClient. */
  attach(client: PiEventClient): void {
    this.unsub = client.onEvent((event) => {
      // [u-runtime-svc] 后台任务事件旁路：先于翻译独立判定（不改翻译输出），失败不干扰事件流
      this.notifyBackgroundTaskActivity(event)
      // [event-push-channel] journal 事件报告旁路：marker 帧就地消费（路由派生视图 +
      // ack），识别即吞掉（同款不进翻译；translate 的检查分支为第二道防线）。
      if (this.consumeJournalReport(event, client)) return
      // RT-2#3：translate 与 interpret 同处隔离边界。此前 translate 在 try 外——pi 字段
      // 漂移致 handler 直读炸掉（如 tool_execution_update
      // partialResult.content 数组形态缺位）时异常逃逸进 rpc-client 的 stdout parse catch，
      // 被误记「parse error」，且 listener 循环无隔离使本帧对后续 listener（handoff 的
      // agent_end 探测）整帧丢失、无用户可见失败。现失败在 adapter 内非终结显形（见
      // catch 内注释），流继续。
      let events: PiTranslatedEvent[]
      try {
        // PiEventListener 的 event 是 unknown（pi 动态 JSON），断言为 PiEvent 联合翻译。
        events = translate(event as unknown as PiEvent, this.sessionId)
      } catch (err) {
        console.error(`[ADAPTER-FAIL] translate error (isolated; stream continues) sid=${this.sessionId}:`, err)
        // [MF-1-13] 单帧翻译失败是非终结事件——pi 流继续，本 turn 可能照常成功。不产
        // message.stream_error（registry handler 对其无条件 finalizeSession('stream_error')
        // 收尾，会把实际成功的 turn 永久标红 + 内容截断，live ≠ reload），改沿 B1
        // stream_warn 形态显形：前端仅追加 system 提示消息、不调 finalizeSession，
        // session 保持 streaming 态。同一失败原因只提示一次（去重理由见字段注释）。
        const reason = err instanceof Error ? err.message : String(err)
        if (this.notifiedTranslateFailures.has(reason)) {
          events = []
        } else {
          this.notifiedTranslateFailures.add(reason)
          // [chat-log T-b2] stream_warn 的 notice 记录化双发（api.md 登记表 notice 行）：
          // 原 message.stream_warn 帧（core liveOnly system 直插）与 message.notice{stream-warn}
          // 记录帧同发——前者随 perf-batch / 后续枝退役，后者是提示行的持久载体（随快照与
          // records 回放，切回 / 重连可得）。同 seq 段、同一失败原因只提示一次（去重不变）。
          events = [
            {
              kind: 'message',
              message: {
                type: 'message.stream_warn',
                payload: {
                  sessionId: this.sessionId,
                  content: `事件翻译失败，本帧已跳过：${reason}`,
                },
              },
            },
            {
              kind: 'message',
              message: buildNoticeFrame(this.sessionId, { kind: 'stream-warn', text: `事件翻译失败，本帧已跳过：${reason}` }),
            },
          ]
        }
      }
      // 空产出也可能是尾读触发点（例如 bash_execution_update/end）：仍进入 interpret，
      // 让 EventInterpreter 在批次末尾执行 afterChatTick。journal 旁路已在上面提前返回。
      // interpret 同步执行（message/status WS 帧即时送出）；
      // 仅 tool-call-* 的 hook 改写异步（handler 内部 await），不阻塞本回调。
      try {
        this.interpret(events)
      } catch (err: unknown) {
        // 单批事件编排失败被隔离——订阅保持存活，后续事件（含 agent_end）照常投递。
        logInterpretFailure(this.sessionId, events.length, err)
      }
    })
  }

  /**
   * 后台任务旁路判定（D2 触发点②）：raw pi 事件形态直读（翻译层不动）——
   * ① customType background-bash 消息（exit 边沿，notify.ts → message_start custom）；
   * ② bash 工具调用结束（spawn 路径，tool_execution_end.toolName === 'bash'）。
   * spawn/exit 均先写 registry 后发事件（spawn-background.ts/exit-collector.ts 时序），钩子
   * 触发的变更检测读到的已是终值，无双读竞态。未注入回调时零开销。
   */
  private notifyBackgroundTaskActivity(event: unknown): void {
    if (!this.onBackgroundTaskActivity) return
    try {
      const e = event as { type?: unknown; message?: { customType?: unknown }; toolName?: unknown }
      const isBashExitNotice = e.type === 'message_start' && e.message?.customType === BACKGROUND_BASH_CUSTOM_TYPE
      const isBashToolEnd = e.type === 'tool_execution_end' && e.toolName === BASH_TOOL_NAME
      if (isBashExitNotice || isBashToolEnd) this.onBackgroundTaskActivity(this.sessionId)
    } catch (err) {
      // 旁路永不干扰翻译/事件流（畸形事件形态/未知异常仅留诊断）。warn 起步：
      // prod info 级过滤下 debug 不落盘（logger 级别过滤），在途镜像读数异常必须留痕可排障。
      console.warn('[EventAdapter] background-task activity bypass check failed:', err instanceof Error ? err.message : err)
    }
  }

  /**
   * journal 事件报告旁路（event-push-channel，设计 §3.2/§3.3）：识别 select +
   * SUBAGENT_JOURNAL_MARKER → 解析 → 经 journal-report-router 送达该 session 的
   * 事件派生视图（同步应用 = fold + 缺口补读）→ 应用成功回 JOURNAL_REPORT_ACK
   * （生效回执，D7）。返回 true = 本帧已消费（调用方跳过翻译）。
   *
   * 坏帧 / 未知 schema → 静默丢弃（仍返回 true，不抛不 ack）：不 ack 使写侧按 D5
   * 首败 warn 折叠，问题可感知。路由无消费方（sink 未注册 / 派生视图未就绪）→ 不 ack
   * （同上折叠），事件不丢——派生视图创建时 attach() 冷读从磁盘收敛。永不向调用方抛错。
   */
  private consumeJournalReport(event: unknown, client: PiEventClient): boolean {
    if (!isJournalReportFrame(event as PiEvent)) return false
    try {
      const report = parseSelectOptionsPayload(event as PiExtensionUiRequestEvent)
      if (!isSubagentJournalReport(report)) {
        console.warn('[EventAdapter] subagent-journal frame dropped: malformed payload')
        return true
      }
      if (typeof report.sessionId !== 'string' || report.sessionId === '') {
        // 契约（extension-protocol subagent-journal/types.ts）：sessionId 缺席 =
        // 无法归属 → 丢弃整帧（不 fold 不 ack；pi 延迟写入窗口过后 reporter 后续
        // 帧自然归属）。不视为协议错误。
        return true
      }
      // 归属用 adapter 的 sessionId（帧来自本 pi 进程，与 session-manager
      // 同口径）；report.sessionId 只作在场性判据，不比对——pi session id 与 runtime
      // 会话键是两个 id 空间。
      const applied = routeJournalReport(this.sessionId, report)
      if (!applied) return true // 无消费方：不 ack（写侧失败折叠），冷读兜底收敛
      const requestId = String((event as PiExtensionUiRequestEvent).id ?? '')
      // 生效回执（D7）：routeJournalReport 内同步完成 fold 应用（含缺口补读的同步
      // 文件读），resolve 即「已应用」。
      if (requestId !== '') client.sendExtensionUiResponse?.(requestId, JOURNAL_REPORT_ACK, 'select')
    } catch (err) {
      // 旁路永不干扰翻译/事件流（畸形帧形态 / ack 通道异常仅留诊断）。warn 起步：
      // prod info 级过滤下 debug 不落盘，推送链故障必须可直接排障。
      console.warn('[EventAdapter] subagent-journal bypass failed:', err instanceof Error ? err.message : err)
    }
    return true
  }

  /** Stop listening. */
  detach(): void {
    if (this.unsub) {
      this.unsub()
      this.unsub = null
    }
    // [定向复审缺陷 2] 转调宿主清理（interpreter.dispose）：detach 是全部销毁路径的收尾
    // （forceQuit/exit/delete/restore 清场均经 adapter.detach），interpreter 的在途
    // settling 延迟 timer 与 disposed 短路在此一并收尾。
    this.onDetach?.()
  }
}
