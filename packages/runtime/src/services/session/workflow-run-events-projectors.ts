/**
 * workflow record 事件流的 legacy 条目投影族（从 workflow-run-events-reader 拆出——
 * max-lines 上限顶满，events-projection run-line 拆分同款先例）：单字段 UTF-8 字节截断
 * （shared WORKFLOW_RUN_EVENT_TRUNCATE_BYTES 单源 + truncatedFields 标注）与
 * 旧 record 事件 → WorkflowRunEventEntry 的逐成员映射。纯函数零 IO。
 */
import { type WorkflowRunEvent } from '@zhushanwen/subagent-core'
import {
  WORKFLOW_RUN_EVENT_TRUNCATE_BYTES,
  type WorkflowRunEventEntry,
  type WorkflowRunEventTruncatedField,
} from '@taiji/shared'

/**
 * 单字段 UTF-8 字节截断：超限逐 code point 收缩到字节上限内（不切坏多字节字符——
 * 截断值经 WS JSON 传输，非法 UTF-8 序列会在序列化时变 U+FFFD）。阈值 = shared
 * WORKFLOW_RUN_EVENT_TRUNCATE_BYTES 单源（禁另立第二常量）。
 */
function truncateUtf8ByBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false }
  let bytes = 0
  let end = 0
  for (const ch of text) {
    const charBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + charBytes > maxBytes) break
    bytes += charBytes
    end += ch.length
  }
  return { text: text.slice(0, end), truncated: true }
}

/** 截断 + 标注收集：被截断时把字段名记入 truncatedFields（本行标注清单，缺省不造键）。 */
function applyTruncation(
  text: string,
  field: WorkflowRunEventTruncatedField,
  truncatedFields: WorkflowRunEventTruncatedField[],
): string {
  const result = truncateUtf8ByBytes(text, WORKFLOW_RUN_EVENT_TRUNCATE_BYTES)
  if (result.truncated) truncatedFields.push(field)
  return result.text
}

/** 对象载荷 → 截断 JSON 文本（record JSON.parse 产物无循环引用，stringify 失败属异常形态随通道错误上抛）。 */
export function truncateJsonPayload(
  value: Record<string, unknown> | undefined,
  field: WorkflowRunEventTruncatedField,
  truncatedFields: WorkflowRunEventTruncatedField[],
): string | undefined {
  if (value === undefined) return undefined
  return applyTruncation(JSON.stringify(value), field, truncatedFields)
}

/** 文本载荷 → 截断（缺省不造键）。 */
export function truncateTextPayload(
  value: string | undefined,
  field: WorkflowRunEventTruncatedField,
  truncatedFields: WorkflowRunEventTruncatedField[],
): string | undefined {
  if (value === undefined) return undefined
  return applyTruncation(value, field, truncatedFields)
}

/** 事件信封（ts + 可选 seq；旧格式行 seq 缺失放行，消费方不得以 seq 存在性判数据新旧）。 */
function eventEnvelope(event: WorkflowRunEvent): Pick<WorkflowRunEventEntry, 'ts' | 'seq'> {
  return {
    ts: event.ts,
    ...(event.seq !== undefined ? { seq: event.seq } : {}),
  }
}

/** phase-started 条目：phase 透传（无截断面）。 */
function projectPhaseStarted(event: Extract<WorkflowRunEvent, { type: 'phase-started' }>): WorkflowRunEventEntry {
  return { type: 'phase-started', ...eventEnvelope(event), phase: event.phase }
}

/** agent-retrying 条目：重试定位与退避字段透传（无截断面）。 */
function projectAgentRetrying(event: Extract<WorkflowRunEvent, { type: 'agent-retrying' }>): WorkflowRunEventEntry {
  return {
    type: 'agent-retrying',
    ...eventEnvelope(event),
    taskIndex: event.taskIndex,
    attempt: event.attempt,
    backoffMs: event.backoffMs,
    reason: event.reason,
  }
}

/** phase-settled 条目：phase 透传（无截断面）。 */
function projectPhaseSettled(event: Extract<WorkflowRunEvent, { type: 'phase-settled' }>): WorkflowRunEventEntry {
  return { type: 'phase-settled', ...eventEnvelope(event), phase: event.phase }
}

/** run-interrupted 条目：中断错误码与原因可选透传。 */
function projectRunInterrupted(event: Extract<WorkflowRunEvent, { type: 'run-interrupted' }>): WorkflowRunEventEntry {
  return {
    type: 'run-interrupted',
    ...eventEnvelope(event),
    ...(event.errorCode !== undefined ? { errorCode: event.errorCode } : {}),
    ...(event.reason !== undefined ? { reason: event.reason } : {}),
  }
}

/** run-settled 条目：终局载荷透传（错误码/原因可选）。 */
function projectRunSettled(event: Extract<WorkflowRunEvent, { type: 'run-settled' }>): WorkflowRunEventEntry {
  return {
    type: 'run-settled',
    ...eventEnvelope(event),
    outcome: event.outcome,
    ...(event.errorCode !== undefined ? { errorCode: event.errorCode } : {}),
    ...(event.reason !== undefined ? { reason: event.reason } : {}),
    artifactsDir: event.artifactsDir,
  }
}

/**
 * worker-log 条目：诊断行透传，message 按 entryMessage 白名单键截断（无上界 string
 * ——单条可达 MB 级，对齐结构化字段截断口径；截断后经 truncatedFields 标注）。
 */
function projectWorkerLog(event: Extract<WorkflowRunEvent, { type: 'worker-log' }>): WorkflowRunEventEntry {
  const truncatedFields: WorkflowRunEventTruncatedField[] = []
  const message = truncateTextPayload(event.entry.message, 'entryMessage', truncatedFields)
  return {
    type: 'worker-log',
    ...eventEnvelope(event),
    entry: { level: event.entry.level, message: message ?? '' }, // ?? ''：类型收窄残留回退（core 契约 message 必填，undefined 分支不可达）——对齐 shared 必填契约，防序列化丢键渲染字面 undefined
    ...(truncatedFields.length > 0 ? { truncatedFields } : {}),
  }
}

/**
 * core 事件 → shared 条目映射（逐成员载荷透传；input/result/scriptSource/args 与
 * worker-log.entry.message（键 entryMessage）五大字段按白名单截断并标注）。词表/
 * 字段形态跟随 core WorkflowRunEvent 联合与
 * shared WorkflowRunEventEntry u2 冻结契约（两端的覆盖编译锁守漂移）。
 * 本函数只做类型分派；每型字段形态自成一族投影函数，拆开各自演化。
 */
export function projectRunEventEntry(event: WorkflowRunEvent): WorkflowRunEventEntry {
  switch (event.type) {
    case 'run-created':
      return projectRunCreated(event)
    case 'phase-started':
      return projectPhaseStarted(event)
    case 'agent-started':
      return projectAgentStarted(event)
    case 'agent-retrying':
      return projectAgentRetrying(event)
    case 'agent-settled':
      return projectAgentSettled(event)
    case 'phase-settled':
      return projectPhaseSettled(event)
    case 'run-interrupted':
      return projectRunInterrupted(event)
    case 'run-resumed':
      return projectRunResumed(event)
    case 'run-settled':
      return projectRunSettled(event)
    case 'model-override':
      return projectModelOverride(event)
    case 'worker-log':
      return projectWorkerLog(event)
    default:
      return event satisfies never
  }
}

/** run-created 条目：args/scriptSource 两大字段截断 + 可选元字段透传。 */
function projectRunCreated(event: Extract<WorkflowRunEvent, { type: 'run-created' }>): WorkflowRunEventEntry {
  const truncatedFields: WorkflowRunEventTruncatedField[] = []
  const args = truncateJsonPayload(event.args, 'args', truncatedFields)
  const scriptSource = truncateTextPayload(event.scriptSource, 'scriptSource', truncatedFields)
  return {
    type: 'run-created',
    ...eventEnvelope(event),
    runId: event.runId,
    workflowName: event.workflowName,
    // 读侧回退：早于 argsSummary 写侧字段的存量 run-created 行以 undefined 放行
    // （parseWorkflowRunEventFileLine 守卫面不含该字段）——回退空串对齐 shared 必填
    // 契约，防 reply JSON 序列化丢键后 renderer 渲染字面 undefined。
    argsSummary: event.argsSummary ?? '',
    ...(args !== undefined ? { args } : {}),
    ...(event.model !== undefined ? { model: event.model } : {}),
    ...(scriptSource !== undefined ? { scriptSource } : {}),
    ...(event.scriptPath !== undefined ? { scriptPath: event.scriptPath } : {}),
    ...(event.budgetTimeMs !== undefined ? { budgetTimeMs: event.budgetTimeMs } : {}),
    ...(event.budgetTokens !== undefined ? { budgetTokens: event.budgetTokens } : {}),
    ...(truncatedFields.length > 0 ? { truncatedFields } : {}),
  }
}

/** agent-started 条目：input 大字段截断 + 定位字段透传（含 callSite / dispatchChain / agentRef 运行时事实字段原值透传）。 */
function projectAgentStarted(event: Extract<WorkflowRunEvent, { type: 'agent-started' }>): WorkflowRunEventEntry {
  const truncatedFields: WorkflowRunEventTruncatedField[] = []
  const input = truncateTextPayload(event.input, 'input', truncatedFields)
  return {
    type: 'agent-started',
    ...eventEnvelope(event),
    taskIndex: event.taskIndex,
    agentName: event.agentName,
    attempt: event.attempt,
    ...(event.phase !== undefined ? { phase: event.phase } : {}),
    ...(event.memberRecordId !== undefined ? { memberRecordId: event.memberRecordId } : {}),
    // [运行时事实字段] 调用点坐标 / 派发链 / agent 模板路径：短结构化数据原值透传，不进截断白名单
    ...(event.callSite !== undefined ? { callSite: event.callSite } : {}),
    ...(event.dispatchChain !== undefined ? { dispatchChain: event.dispatchChain } : {}),
    ...(event.agentRef !== undefined ? { agentRef: event.agentRef } : {}),
    ...(input !== undefined ? { input } : {}),
    ...(truncatedFields.length > 0 ? { truncatedFields } : {}),
  }
}

/** agent-settled 条目：result 大字段截断 + outcome/duration 透传。 */
function projectAgentSettled(event: Extract<WorkflowRunEvent, { type: 'agent-settled' }>): WorkflowRunEventEntry {
  const truncatedFields: WorkflowRunEventTruncatedField[] = []
  const result = truncateJsonPayload(event.result as unknown as Record<string, unknown> | undefined, 'result', truncatedFields)
  return {
    type: 'agent-settled',
    ...eventEnvelope(event),
    taskIndex: event.taskIndex,
    attempt: event.attempt,
    outcome: event.outcome,
    ...(event.errorCode !== undefined ? { errorCode: event.errorCode } : {}),
    durationMs: event.durationMs,
    ...(event.stderrTeePath !== undefined ? { stderrTeePath: event.stderrTeePath } : {}),
    ...(result !== undefined ? { result } : {}),
    ...(truncatedFields.length > 0 ? { truncatedFields } : {}),
  }
}

/** run-resumed 条目：恢复上下文可选字段透传。 */
function projectRunResumed(event: Extract<WorkflowRunEvent, { type: 'run-resumed' }>): WorkflowRunEventEntry {
  return {
    type: 'run-resumed',
    ...eventEnvelope(event),
    ...(event.reason !== undefined ? { reason: event.reason } : {}),
    ...(event.host !== undefined ? { host: event.host } : {}),
    ...(event.budgetTimeMs !== undefined ? { budgetTimeMs: event.budgetTimeMs } : {}),
    ...(event.budgetTokens !== undefined ? { budgetTokens: event.budgetTokens } : {}),
    ...(event.model !== undefined ? { model: event.model } : {}),
  }
}

/** model-override 条目：覆盖记账载荷透传（小载荷无截断面）。 */
function projectModelOverride(event: Extract<WorkflowRunEvent, { type: 'model-override' }>): WorkflowRunEventEntry {
  return {
    type: 'model-override',
    ...eventEnvelope(event),
    model: event.model,
    ...(event.thinkingLevel !== undefined ? { thinkingLevel: event.thinkingLevel } : {}),
  }
}

/**
 * record 读侧投影服务（SessionRecords 单实例持有——DAG 成功缓存随服务实例生命周期、
 * LRU 上界 5，runId → WorkflowDag 仅缓存成功结果）。sessionId 经参数透传进 reply 两臂
 * （协议恒带——C-comm-05 会话隔离），会话定界本身归 SessionRecords 的路径发现。
 */
