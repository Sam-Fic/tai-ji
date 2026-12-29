// ============================================================
// workflow 概览解析与渲染（workflow 域重做后 8 事件读面）
// ============================================================
//
// 本文件消费 discovery/workflows.ts 读出的新域 workflow run log（`<runId>.jsonl`，
// 8 类事件：run.created / step.started / step.bound / step.settled / model.overridden /
// run.interrupted / run.resumed / run.settled），把事件流类型化为 WorkflowOverview，
// 再渲染为人类可读文本。零 IO：parseWorkflowRunLogStream / renderWorkflowOverview
// 喂 mock 即可单测（对齐 session-reader core/* 纯逻辑约定）。
//
// 独立只读投影实现（扩展零跨包运行时耦合，不 import @zhushanwen/subagent-core/workflow）：
// status 五值（running / interrupted / completed / failed / cancelled）与事件语义对齐
// 新域状态机；workflowName 从 spec.scriptSource 的 @pi-meta name 解析（失败回落 runId）。

import { isRecord } from '@zhushanwen/pi-ext-kit/guards'

/** 字符串截断（超 max 加省略号）。step 行渲染用。 */
function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max) + '…'
}

/** step 行 call sessionId 显示截断长度（uuid 前缀段，LLM 可读）。 */
const SESSION_ID_PREVIEW_MAX = 12

/** workflow 单步。 */
export interface WorkflowStep {
  /** call 顺序索引 */
  index: number
  /** running（在途）/ done（落定成功）/ failed（落定失败）/ cancelled（终局收敛） */
  status: 'pending' | 'running' | 'done' | 'failed' | 'cancelled'
  /** step.started.name */
  description?: string
  /** step.started.model（provider/modelId[:thinkingLevel]） */
  model?: string
  /** 落定耗时（settledAt − startedAt，ms） */
  durationMs?: number
  /** step.bound / step.settled.subagentId（LLM 跳 outline/detail 的 id 入口） */
  sessionId?: string
  /** 兼容字段（新域 step 事件不携带 sessionFile；恒缺省） */
  sessionFile?: string
}

/** workflow run 概览（parseWorkflowRunLogStream 输出 / renderWorkflowOverview 输入）。 */
export interface WorkflowOverview {
  /** runId 透传 */
  runId: string
  /** run log 文件路径 */
  stateFile: string
  /** 五值状态：running | interrupted | completed | failed | cancelled */
  status: string
  /** details 格式标记（读侧形状沿用 v2） */
  version: 'wf-run-v1' | 'wf-run-v2'
  /** workflow 展示名（spec.scriptSource @pi-meta name；解析失败回落 runId） */
  script?: string
  /** run.created.ts（ISO） */
  startedAt?: string
  /** run.settled.ts（ISO） */
  completedAt?: string
  /** run.settled.outcome（completed / failed / cancelled） */
  reason?: string
  /** run.settled.error（failed 时的错误文本） */
  error?: string
  steps: WorkflowStep[]
}

/** @pi-meta 块 name 解析（`/* @pi-meta ... name: foo ... *\/`）；失败回落 runId。 */
function deriveWorkflowName(scriptSource: unknown, runId: string): string {
  if (typeof scriptSource !== 'string') return runId
  const meta = scriptSource.match(/\/\*\s*@pi-meta([\s\S]*?)\*\//)
  if (meta !== null) {
    const nameMatch = meta[1]!.match(/^\s*name\s*:\s*["']?([^\n"']+?)["']?\s*$/m)
    if (nameMatch !== null && nameMatch[1]!.trim() !== '') return nameMatch[1]!.trim()
  }
  return runId
}

/** 单行 JSON 宽容解析（空行 / 坏行 / 非对象一律 undefined）。 */
function parseRunLogLine(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim()
  if (trimmed === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined // 坏行跳过（撕裂尾宽容）
  }
  if (!isRecord(parsed)) return undefined
  return parsed
}

interface RunLogFoldState {
  workflowName?: string
  startedAt?: number
  interrupted: boolean
  settled?: { outcome?: string; error?: string; ts?: number }
  calls: Map<number, {
    name?: string
    model?: string
    status: 'running' | 'done' | 'failed' | 'cancelled'
    startedAt?: number
    durationMs?: number
    subagentId?: string
  }>
}

function modelRefOf(model: unknown): string | undefined {
  if (!isRecord(model)) return undefined
  const provider = typeof model.provider === 'string' ? model.provider : undefined
  const modelId = typeof model.modelId === 'string' ? model.modelId : undefined
  if (provider === undefined || modelId === undefined) return undefined
  const level = typeof model.thinkingLevel === 'string' ? `:${model.thinkingLevel}` : ''
  return `${provider}/${modelId}${level}`
}

function applyRunCreated(state: RunLogFoldState, rec: Record<string, unknown>, runId: string): void {
  const spec = isRecord(rec.spec) ? rec.spec : undefined
  state.workflowName = deriveWorkflowName(spec?.scriptSource, runId)
  if (typeof rec.ts === 'number') state.startedAt = rec.ts
}

function applyStepStarted(state: RunLogFoldState, rec: Record<string, unknown>): void {
  if (typeof rec.stepIndex !== 'number') return
  state.calls.set(rec.stepIndex, {
    status: 'running',
    ...(typeof rec.name === 'string' ? { name: rec.name } : {}),
    ...(typeof rec.ts === 'number' ? { startedAt: rec.ts } : {}),
    ...(modelRefOf(rec.model) !== undefined ? { model: modelRefOf(rec.model) } : {}),
  })
}

function applyStepBound(state: RunLogFoldState, rec: Record<string, unknown>): void {
  if (typeof rec.stepIndex !== 'number') return
  if (typeof rec.subagentId !== 'string' || rec.subagentId === '') return
  // 成员绑定在 step.bound 落盘（引擎 run 前固化）：运行中步骤即暴露 subagentId，不等落定
  const prev = state.calls.get(rec.stepIndex) ?? { status: 'running' as const }
  state.calls.set(rec.stepIndex, { ...prev, subagentId: rec.subagentId })
}

function applyStepSettled(state: RunLogFoldState, rec: Record<string, unknown>): void {
  if (typeof rec.stepIndex !== 'number') return
  const prev = state.calls.get(rec.stepIndex) ?? { status: 'running' as const }
  const outcome = rec.outcome === 'failed' ? 'failed' : 'done'
  const ts = typeof rec.ts === 'number' ? rec.ts : undefined
  const durationMs =
    prev.startedAt !== undefined && ts !== undefined && ts >= prev.startedAt
      ? ts - prev.startedAt
      : undefined
  state.calls.set(rec.stepIndex, {
    ...prev,
    status: outcome,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(typeof rec.subagentId === 'string' && rec.subagentId !== ''
      ? { subagentId: rec.subagentId }
      : {}),
  })
}

/** 终局原子收敛在途步骤（与状态机 run.settled 语义一致）：零 running 残留。 */
function cancelInFlightCalls(state: RunLogFoldState): void {
  for (const [idx, call] of state.calls) {
    if (call.status === 'running') state.calls.set(idx, { ...call, status: 'cancelled' })
  }
}

function applyRunSettled(state: RunLogFoldState, rec: Record<string, unknown>): void {
  state.settled = {
    ...(typeof rec.outcome === 'string' ? { outcome: rec.outcome } : {}),
    ...(typeof rec.error === 'string' ? { error: rec.error } : {}),
    ...(typeof rec.ts === 'number' ? { ts: rec.ts } : {}),
  }
  cancelInFlightCalls(state)
}

/** 8 类事件词表分派：未知事件宽容跳过（model.overridden 不进概览）。 */
function applyRunLogEvent(state: RunLogFoldState, rec: Record<string, unknown>, runId: string): void {
  switch (rec.type) {
    case 'run.created':
      applyRunCreated(state, rec, runId)
      break
    case 'step.started':
      applyStepStarted(state, rec)
      break
    case 'step.bound':
      applyStepBound(state, rec)
      break
    case 'step.settled':
      applyStepSettled(state, rec)
      break
    case 'run.interrupted':
      state.interrupted = true
      break
    case 'run.resumed':
      state.interrupted = false
      break
    case 'run.settled':
      applyRunSettled(state, rec)
      break
    default:
      break
  }
}

/** 折叠状态 → WorkflowOverview（五值 status + steps 投影）。 */
function projectRunLogOverview(
  state: RunLogFoldState,
  runId: string,
  stateFile: string,
): WorkflowOverview {
  const outcome = state.settled?.outcome
  const status: WorkflowOverview['status'] =
    state.settled !== undefined
      ? outcome === 'failed' || outcome === 'cancelled' || outcome === 'completed'
        ? outcome
        : 'failed'
      : state.interrupted
        ? 'interrupted'
        : 'running'
  const steps: WorkflowStep[] = [...state.calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, call]) => ({
      index,
      status: call.status,
      ...(call.name !== undefined ? { description: call.name } : {}),
      ...(call.model !== undefined ? { model: call.model } : {}),
      ...(call.durationMs !== undefined ? { durationMs: call.durationMs } : {}),
      ...(call.subagentId !== undefined ? { sessionId: call.subagentId } : {}),
    }))

  return {
    runId,
    stateFile,
    status,
    version: 'wf-run-v2',
    ...(state.workflowName !== undefined ? { script: state.workflowName } : {}),
    ...(state.startedAt !== undefined ? { startedAt: new Date(state.startedAt).toISOString() } : {}),
    ...(state.settled?.ts !== undefined ? { completedAt: new Date(state.settled.ts).toISOString() } : {}),
    ...(state.settled?.outcome !== undefined ? { reason: state.settled.outcome } : {}),
    ...(state.settled?.error !== undefined ? { error: state.settled.error } : {}),
    steps,
  }
}

/**
 * workflow run log 流解析（新域 8 类事件词表 → WorkflowOverview）。
 *
 * status 五值：首帧缺 = running（活跃 run 概览不退化为 skipped）；run.interrupted 后
 * 未 resumed = interrupted（resumed 清除回 running）；run.settled = outcome
 * （completed / failed / cancelled）。空流 / 坏行宽容跳过。纯逻辑零 IO。
 */
export function parseWorkflowRunLogStream(
  content: string | undefined,
  runId: string,
  stateFile: string,
): WorkflowOverview {
  const state: RunLogFoldState = {
    interrupted: false,
    calls: new Map(),
  }
  for (const line of content?.split('\n') ?? []) {
    const rec = parseRunLogLine(line)
    if (rec === undefined) continue
    applyRunLogEvent(state, rec, runId)
  }
  return projectRunLogOverview(state, runId, stateFile)
}

// ---- renderWorkflowOverview（WorkflowOverview → 人类可读文本）----

/** 头行：`run: <runId> [status] (script?) started=<ISO> completed?=<ISO> reason?`。 */
function renderOverviewHead(overview: WorkflowOverview): string {
  const headParts = [`run: ${overview.runId}`, `[${overview.status}]`]
  if (overview.script) headParts.push(`(${overview.script})`)
  if (overview.startedAt) headParts.push(`started=${overview.startedAt}`)
  if (overview.completedAt) headParts.push(`completed=${overview.completedAt}`)
  if (overview.reason) headParts.push(`reason=${overview.reason}`)
  return headParts.join(' ')
}

/** steps 块单行。 */
function renderStepLine(step: WorkflowStep): string {
  const stepParts = [`  #${step.index}`, `[${step.status}]`]
  if (step.description) stepParts.push(step.description)
  const tail: string[] = []
  if (step.model) tail.push(`model=${step.model}`)
  if (step.durationMs !== undefined) tail.push(`${step.durationMs}ms`)
  if (step.sessionId) tail.push(`call=${truncate(step.sessionId, SESSION_ID_PREVIEW_MAX)}`)
  let line = stepParts.join(' ')
  if (tail.length > 0) line += ' · ' + tail.join(' · ')
  if (step.sessionFile) line += ' ' + step.sessionFile
  return line
}

/**
 * 渲染 WorkflowOverview 为人类可读文本（纯逻辑零 IO）。
 *
 * 输出结构：头行 → steps 块每行 → error 行（如有）。
 */
export function renderWorkflowOverview(overview: WorkflowOverview): string {
  const lines: string[] = []
  lines.push(renderOverviewHead(overview))
  for (const step of overview.steps) lines.push(renderStepLine(step))
  if (overview.error) lines.push(`error: ${overview.error}`)
  return lines.join('\n')
}
