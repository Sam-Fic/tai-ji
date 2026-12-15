// ============================================================
// workflow 概览解析与渲染（w5 新增 → [D16③] record 流换源）
// ============================================================
//
// 本文件消费 discovery/workflows.ts 的 readRunSnapshot（v1/旧指针档——返 unknown
// 原始快照对象，NEW/OLD 双格式分支）与 record 流文本（[D16③] v2 档——recordPath
// 锚点语义重定义为 record 流路径后的新数据源），把 unknown/事件流行类型化为
// WorkflowOverview，再渲染为人类可读文本。零 IO：parseRunSnapshot /
// parseRunRecordStream / renderWorkflowOverview 喂 mock 即可单测（w5
// TC-wf-core-pure-logic，对齐 session-reader core/* 纯逻辑约定）。
//
// 不 import @zhushanwen/pi-subagent-workflow 的 RunSnapshot 类型——跨包类型耦合会使上游
// 升版连带编译期影响本扩展；且上游类型只描述 NEW，OLD 仍需自处理（TC-wf-snapshot-version-union）。
// session-reader 作为纯读取者，按字段存在性 + v 标记分支做「结构化快照」式解析，与上游解耦。

import { isRecord } from '@zhushanwen/pi-ext-guards'

// ---- 类型检查 helpers ----

/** unknown → string 收窄（非 string → undefined）。快照可选字符串字段的统一入口。 */
function strOr(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

/** 字符串截断（超 max 加省略号）。step 行渲染用。 */
function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max) + '…'
}

/** step 行 call sessionId 显示截断长度（uuid 前缀段，LLM 可读）。 */
const SESSION_ID_PREVIEW_MAX = 12

// ---- 数据模型（对齐 m2 slice DM-WorkflowBudget/DM-WorkflowStep/DM-WorkflowOverview）----

/** wf-state budget 尽力提取（OLD budget 结构可能不全，缺字段 undefined）。 */
export interface WorkflowBudget {
  /** NEW state.budget.usedTokens / OLD budget.usedTokens */
  usedTokens?: number
  /** NEW state.budget.usedCost */
  usedCost?: number
  /** NEW state.budget.totalCallCount */
  totalCallCount?: number
  /** NEW state.budget.maxTokens */
  maxTokens?: number
  /** NEW state.budget.maxCost */
  maxCost?: number
  /** NEW state.budget.maxTimeMs */
  maxTimeMs?: number
}

/** workflow 单步。 */
export interface WorkflowStep {
  /** call 顺序索引 */
  index: number
  /** NEW call.status / OLD 推测（有 sessionFile 或 content → 'done'，否则 'pending'）；journal 读侧另有 'cancelled'（I4：run.settled 终局原子收敛在途步骤，与共享 reduce() 同语义） */
  status: 'pending' | 'running' | 'done' | 'cancelled'
  /** NEW call.opts.description */
  description?: string
  /** NEW call.opts.model */
  model?: string
  /** NEW call.attempts / OLD 无 → undefined */
  attempts?: number
  /** NEW call.result.durationMs / OLD value.result.durationMs */
  durationMs?: number
  /** call.sessionId 或 result.sessionId（LLM 跳 outline/detail 的 id 入口） */
  sessionId?: string
  /** call.sessionFile 或 result.sessionFile（LLM 跳 outline/detail 的绝对路径入口，OLD 多数为 undefined） */
  sessionFile?: string
}

/** workflow run 概览（parseRunSnapshot 输出 / renderWorkflowOverview 输入）。 */
export interface WorkflowOverview {
  /** WorkflowRef.runId 透传（与 family.workflows 对齐，不读 snapshot.runId 避免 OLD 不一致） */
  runId: string
  /** WorkflowRef.stateFile 透传 */
  stateFile: string
  /** NEW state.status / OLD 顶层 status / record 流派生视图（[D2] 三态：running | interrupted | done） */
  status: string
  /** details 格式标记（随 details.runs 透传给程序化消费方，文本渲染不读）。v2 读侧形状与 v1 一致（pi-subagent-workflow 8.x 一次性生命周期） */
  version: 'wf-run-v1' | 'wf-run-v2'
  /** NEW spec.scriptName / spec.name / OLD name */
  script?: string
  /** NEW meta.startedAt / OLD startedAt（统一 string） */
  startedAt?: string
  /** NEW meta.completedAt */
  completedAt?: string
  /** NEW state.reason */
  reason?: string
  /** NEW state.error */
  error?: string
  budget: WorkflowBudget
  steps: WorkflowStep[]
}

// ---- 解析 helpers（call/cache entry → WorkflowStep）----

/** 把 budget 原始对象收窄为 WorkflowBudget（各字段类型校验，非 number → undefined）。 */
function mapBudget(b: Record<string, unknown>): WorkflowBudget {
  return {
    usedTokens: typeof b.usedTokens === 'number' ? b.usedTokens : undefined,
    usedCost: typeof b.usedCost === 'number' ? b.usedCost : undefined,
    totalCallCount: typeof b.totalCallCount === 'number' ? b.totalCallCount : undefined,
    maxTokens: typeof b.maxTokens === 'number' ? b.maxTokens : undefined,
    maxCost: typeof b.maxCost === 'number' ? b.maxCost : undefined,
    maxTimeMs: typeof b.maxTimeMs === 'number' ? b.maxTimeMs : undefined,
  }
}

/** call.status 字符串收窄为合法三态（未知值 → 'pending'）。 */
function normalizeCallStatus(raw: string): WorkflowStep['status'] {
  return raw === 'done' || raw === 'running' || raw === 'pending' ? raw : 'pending'
}

/** 「顶层字段优先、result 回退」的 session 关联字段提取（NEW call 与 OLD value 共用形态）。 */
function pickSessionRefs(
  top: Record<string, unknown>,
  result: Record<string, unknown>,
): Pick<WorkflowStep, 'sessionId' | 'sessionFile'> {
  return {
    sessionId: strOr(top.sessionId) ?? strOr(result.sessionId),
    sessionFile: strOr(top.sessionFile) ?? strOr(result.sessionFile),
  }
}

/** NEW state.calls[] 单项 → WorkflowStep。sessionFile/sessionId 顶层优先回退 result。 */
function mapCallToStep(call: unknown, fallbackIndex: number): WorkflowStep {
  if (!isRecord(call)) return { index: fallbackIndex, status: 'pending' }
  const opts = isRecord(call.opts) ? call.opts : {}
  const result = isRecord(call.result) ? call.result : {}

  const index = typeof call.id === 'number' ? call.id : fallbackIndex
  const status = normalizeCallStatus(strOr(call.status) ?? '')
  const refs = pickSessionRefs(call, result)

  return {
    index,
    status,
    description: strOr(opts.description),
    model: strOr(opts.model),
    attempts: typeof call.attempts === 'number' ? call.attempts : undefined,
    durationMs: typeof result.durationMs === 'number' ? result.durationMs : undefined,
    sessionId: refs.sessionId,
    sessionFile: refs.sessionFile,
  }
}

// ---- parseRunSnapshot（unknown → WorkflowOverview | null）----

/** NEW 格式装配（v=wf-run-v1/v2）：state.* / meta.* / spec.* → WorkflowOverview。 */
function parseNewRunSnapshot(
  snapshot: Record<string, unknown>,
  v: 'wf-run-v1' | 'wf-run-v2',
  runId: string,
  stateFile: string,
): WorkflowOverview {
  const state = isRecord(snapshot.state) ? snapshot.state : {}
  const meta = isRecord(snapshot.meta) ? snapshot.meta : {}
  const spec = isRecord(snapshot.spec) ? snapshot.spec : {}
  const callsRaw = Array.isArray(state.calls) ? state.calls : []
  return {
    runId,
    stateFile,
    status: strOr(state.status) ?? '',
    version: v,
    script: strOr(spec.scriptName) ?? strOr(spec.name),
    startedAt: strOr(meta.startedAt),
    completedAt: strOr(meta.completedAt),
    reason: strOr(state.reason),
    error: strOr(state.error),
    budget: mapBudget(isRecord(state.budget) ? state.budget : {}),
    steps: callsRaw.map((c, i) => mapCallToStep(c, i)),
  }
}

/**
 * 把 readRunSnapshot 返回的原始快照对象类型化为 WorkflowOverview（纯逻辑零 IO）。
 *
 * 分支（C-parserunsnapshot-dualformat，TC-wf-snapshot-version-union）：
 * - 非对象 → null（调用方跳过，ES-wf-snapshot-unparseable）
 * - NEW (snapshot.v === 'wf-run-v1' 或 'wf-run-v2'，读侧形状一致)：state.* / meta.* / spec.*
 * - 既非 NEW 也非 OLD → null（未来版本（如 wf-run-v3）/ 异构内容）
 *
 * runId/stateFile 透传参数（不读 snapshot.runId，保证与 family.workflows 一致，避免 OLD 顶层
 * runId 可信度低的不一致）。零 any（全程 typeof/Array.isArray/isRecord 检查收窄）。
 */
export function parseRunSnapshot(
  snapshot: unknown,
  runId: string,
  stateFile: string,
): WorkflowOverview | null {
  if (!isRecord(snapshot)) return null

  // NEW 格式（v === 'wf-run-v1' || 'wf-run-v2'，v2 读侧形状兼容 v1）
  const v = snapshot.v
  if (v === 'wf-run-v1' || v === 'wf-run-v2') {
    return parseNewRunSnapshot(snapshot, v, runId, stateFile)
  }

  // [cleanup-legacy] OLD 格式（callCache 双轨）分支已删——旧 record 快照随旧引擎
  // 退役，workflow_read 旧格式显式不兼容（对齐 B11④ 口径），返回 null。
  return null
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

/** budget max 段 `/ max=<tokens>tok $<cost> <timeMs>ms`（max 三字段全缺 → undefined 不拼）。 */
function renderBudgetMax(b: WorkflowBudget): string | undefined {
  const hasMax = b.maxTokens !== undefined || b.maxCost !== undefined || b.maxTimeMs !== undefined
  if (!hasMax) return undefined
  const maxParts: string[] = ['/ max=']
  if (b.maxTokens !== undefined) maxParts.push(`${b.maxTokens}tok`)
  if (b.maxCost !== undefined) maxParts.push(`$${b.maxCost}`)
  if (b.maxTimeMs !== undefined) maxParts.push(`${b.maxTimeMs}ms`)
  return maxParts.join('')
}

/** budget 行 `budget: used=<tokens>tok $<cost> calls=<n> / max=...`（缺省字段省略，不输出 undefined 字面量）。 */
function renderBudgetLine(b: WorkflowBudget): string {
  const budgetParts: string[] = ['budget:']
  if (b.usedTokens !== undefined) budgetParts.push(`used=${b.usedTokens}tok`)
  if (b.usedCost !== undefined) budgetParts.push(`$${b.usedCost}`)
  if (b.totalCallCount !== undefined) budgetParts.push(`calls=${b.totalCallCount}`)
  const maxPart = renderBudgetMax(b)
  if (maxPart !== undefined) budgetParts.push(maxPart)
  return budgetParts.join(' ')
}

/** steps 块单行；sessionFile 缺则标 `（无 sessionFile，OLD 格式未持久化）`（TC-wf-step-sessionfile-link）。 */
function renderStepLine(step: WorkflowStep): string {
  const stepParts = [`  #${step.index}`, `[${step.status}]`]
  if (step.description) stepParts.push(step.description)
  const tail: string[] = []
  if (step.model) tail.push(`model=${step.model}`)
  if (step.durationMs !== undefined) tail.push(`${step.durationMs}ms`)
  if (step.attempts !== undefined) tail.push(`attempts=${step.attempts}`)
  if (step.sessionId) tail.push(`call=${truncate(step.sessionId, SESSION_ID_PREVIEW_MAX)}`)
  let line = stepParts.join(' ')
  if (tail.length > 0) line += ' · ' + tail.join(' · ')
  if (step.sessionFile) {
    line += ' ' + step.sessionFile
  } else {
    line += ' （无 sessionFile，OLD 格式未持久化）'
  }
  return line
}

/**
 * 渲染 WorkflowOverview 为人类可读文本（纯逻辑零 IO）。
 *
 * 输出结构（IF-renderWorkflowOverview）：头行 → budget 行 → steps 块每行
 * （`  #<index> [status] <description> · model=<model> · <durationMs>ms · attempts=<n> ·
 * call=<sessionId截断> <sessionFile>`）→ error 行（如有 state.error）。
 *
 * 每个 step 的 call sessionId/sessionFile 是 LLM 跳 outline/detail 的入口（m0 resolveSessionId
 * 三形态：sessionId/绝对路径/sa-id 均可深读）。多 run 场景由 doWorkflow 循环拼接多段（w6）。
 */
export function renderWorkflowOverview(overview: WorkflowOverview): string {
  const lines: string[] = []
  lines.push(renderOverviewHead(overview))
  lines.push(renderBudgetLine(overview.budget))
  for (const step of overview.steps) lines.push(renderStepLine(step))
  if (overview.error) lines.push(`error: ${overview.error}`)
  return lines.join('\n')
}

// ---- parseRunRecordStream（[D16③] record 事件流 → WorkflowOverview）----

/** record 事件流逐行宽容解析后的最小行视图（type 判别 + 载荷按需读）。 */
interface RecordStreamLine {
  type: unknown
  ts?: unknown
  [key: string]: unknown
}

/** 流解析产物：run 装配侧（runId 透传 + stateFile=record 流路径）。 */
interface RecordStreamFold {
  workflowName?: string
  startedAt?: number
  interrupted?: { errorCode?: string; reason?: string; ts: number }
  runSettled?: { outcome?: string; reason?: string; ts: number }
  budgetUsedTokens?: number
  calls: Map<number, RecordStreamCallFold>
}

interface RecordStreamCallFold {
  index: number
  agentName?: string
  phase?: string
  settledOutcome?: string
  durationMs?: number
  sessionFile?: string
  sessionId?: string
}

function parseRecordStreamLine(line: string): RecordStreamLine | undefined {
  const trimmed = line.trim()
  if (trimmed === '') return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (typeof parsed === 'object' && parsed !== null) return parsed as RecordStreamLine
    return undefined
  } catch {
    return undefined // 坏行（截断行）跳过
  }
}

/**
 * record 事件流 → WorkflowOverview（[D16③] 概览链换源；[D2]/[D3]/[D4] 词表）：
 * - run-created：workflowName + startedAt（ISO 换算）；
 * - agent-started：call 行骨架（agentName / phase / 首见生效）；
 * - agent-settled：call 终局（outcome/durationMs + result 全文的 sessionFile/
 *   sessionId——家族链跳转入口）；
 * - run-interrupted：[D2] 中断转移 → status 'interrupted'（非终局）；
 * - run-resumed：[D2] 复活转移 → 清中断标记（status 回 running——lifecycle fold
 *   派生视图语义：run-resumed 是 interrupted → running 的转移证据，跳过会使 resume
 *   续跑期间的概览停在 interrupted 直至终局）；
 * - run-settled：终局帧 → status 'done' + outcome（done/failed/cancelled/time_limited）；
 * - 其余（phase-started / phase-settled）：跳过（状态机转移不进概览文本——phase 分组展示
 *   归 format 域，U3 接线）。
 *
 * 空流/无终局帧 → status 'running'（活跃 run 概览不退化为 skipped——红线）。
 */
/** [parseRunRecordStream 拆分] 单行 fold 归并（rec 已过 parseRecordStreamLine 判形）。 */
function applyRecordStreamLine(fold: RecordStreamFold, rec: RecordStreamLine): void {
  if (rec.type === 'run-created') {
    fold.workflowName = typeof rec.workflowName === 'string' ? rec.workflowName : undefined
    fold.startedAt = typeof rec.ts === 'number' ? rec.ts : undefined
  } else if (rec.type === 'agent-started' && typeof rec.taskIndex === 'number') {
    applyAgentStartedToFold(fold, rec)
  } else if (rec.type === 'agent-settled' && typeof rec.taskIndex === 'number') {
    applyAgentSettledToFold(fold, rec)
  } else if (rec.type === 'run-interrupted' || rec.type === 'run-resumed' || rec.type === 'run-settled') {
    applyRunTransitionLine(fold, rec)
  }
}

/** [applyRecordStreamLine 拆分] run 级转移帧归并（interrupted 置位 / resumed 清除 / settled 落终局）。 */
function applyRunTransitionLine(fold: RecordStreamFold, rec: RecordStreamLine): void {
  if (rec.type === 'run-interrupted') {
    fold.interrupted = {
      errorCode: typeof rec.errorCode === 'string' ? rec.errorCode : undefined,
      reason: typeof rec.reason === 'string' ? rec.reason : undefined,
      ts: typeof rec.ts === 'number' ? rec.ts : 0,
    }
  } else if (rec.type === 'run-resumed') {
    fold.interrupted = undefined
  } else if (rec.type === 'run-settled') {
    fold.runSettled = {
      outcome: typeof rec.outcome === 'string' ? rec.outcome : undefined,
      reason: typeof rec.reason === 'string' ? rec.reason : undefined,
      ts: typeof rec.ts === 'number' ? rec.ts : 0,
    }
  }
}

/** [applyRecordStreamLine 拆分] agent-started 归并（已有行不覆盖——首见即权威）。 */
function applyAgentStartedToFold(
  fold: RecordStreamFold,
  rec: RecordStreamLine,
): void {
  const taskIndex = rec.taskIndex
  if (typeof taskIndex !== 'number') return
  if (fold.calls.has(taskIndex)) return
  fold.calls.set(taskIndex, {
    index: taskIndex,
    agentName: typeof rec.agentName === 'string' ? rec.agentName : undefined,
    phase: typeof rec.phase === 'string' ? rec.phase : undefined,
  })
}

/** [applyRecordStreamLine 拆分] agent-settled 归并（终局字段覆盖，session 锚点取 result 载荷、缺席保留既有）。 */
function applyAgentSettledToFold(
  fold: RecordStreamFold,
  rec: RecordStreamLine,
): void {
  const taskIndex = rec.taskIndex
  if (typeof taskIndex !== 'number') return
  const existing = fold.calls.get(taskIndex) ?? { index: taskIndex }
  const result = typeof rec.result === 'object' && rec.result !== null ? (rec.result as Record<string, unknown>) : {}
  fold.calls.set(taskIndex, {
    ...existing,
    settledOutcome: typeof rec.outcome === 'string' ? rec.outcome : undefined,
    durationMs: typeof rec.durationMs === 'number' ? rec.durationMs : undefined,
    sessionFile: typeof result.sessionFile === 'string' ? result.sessionFile : existing.sessionFile,
    sessionId: typeof result.sessionId === 'string' ? result.sessionId : existing.sessionId,
  })
}

/** [parseRunRecordStream 拆分] status 三态派生视图（[D2]）：终局帧 > 中断转移 > running（空流也 running——活跃兜底）。 */
function projectRecordStreamStatus(fold: RecordStreamFold): {
  status: string
  reason: string | undefined
  completedAt: string | undefined
  error: string | undefined
} {
  if (fold.runSettled !== undefined) {
    return {
      status: 'done',
      reason: fold.runSettled.outcome,
      completedAt: new Date(fold.runSettled.ts).toISOString(),
      error: fold.runSettled.outcome === 'failed' ? fold.runSettled.reason ?? fold.runSettled.outcome : undefined,
    }
  }
  if (fold.interrupted !== undefined) {
    return { status: 'interrupted', reason: undefined, completedAt: undefined, error: fold.interrupted.reason }
  }
  return { status: 'running', reason: undefined, completedAt: undefined, error: undefined }
}

/** [parseRunRecordStream 拆分] call 行 → 概览 steps（index 升序，条件展开保持键缺席语义）。 */
function foldCallsToOverviewSteps(fold: RecordStreamFold): WorkflowStep[] {
  return [...fold.calls.values()]
    .sort((a, b) => a.index - b.index)
    .map((call) => ({
      index: call.index,
      status: call.settledOutcome === undefined ? 'running' : 'done',
      ...(call.agentName !== undefined ? { description: call.agentName } : {}),
      ...(call.durationMs !== undefined ? { durationMs: call.durationMs } : {}),
      ...(call.sessionId !== undefined ? { sessionId: call.sessionId } : {}),
      ...(call.sessionFile !== undefined ? { sessionFile: call.sessionFile } : {}),
    }))
}

export function parseRunRecordStream(
  content: string | undefined,
  runId: string,
  stateFile: string,
): WorkflowOverview {
  const fold: RecordStreamFold = { calls: new Map() }
  for (const line of content?.split('\n') ?? []) {
    const rec = parseRecordStreamLine(line)
    if (rec === undefined) continue
    applyRecordStreamLine(fold, rec)
  }

  const { status, reason, completedAt, error } = projectRecordStreamStatus(fold)
  const steps = foldCallsToOverviewSteps(fold)

  return {
    runId,
    stateFile,
    status,
    version: 'wf-run-v2',
    ...(fold.workflowName !== undefined ? { script: fold.workflowName } : {}),
    ...(fold.startedAt !== undefined ? { startedAt: new Date(fold.startedAt).toISOString() } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(error !== undefined ? { error } : {}),
    budget: {},
    steps,
  }
}

// ---- [B11④] parseWorkflow2JournalStream（workflow2 `<runId>.jsonl` → WorkflowOverview）----

/**
 * workflow2 journal 流解析（9 类事件词表 → WorkflowOverview；与 renderWorkflowOverview
 * 同一渲染出口——step 的 call sessionId/sessionFile 是 LLM 跳 outline/detail 的入口，
 * sessionFile 取自 step.settled 帧信封两臂同形字段）。纯逻辑零 IO。
 *
 * 读侧定位（F11/E4 口径）：独立只读投影实现（扩展零跨包运行时耦合，不直引共享
 * reduce()），终态语义与 packages/subagent-core/src/workflow2/domain/reduce.ts 等价，
 * 由 workflow-journal 等价性单测在同样本 journal 上锁定。状态机语义逐条对齐：
 * run.interrupted 置位 / run.resumed 清除（续跑转回 running）/
 * run.settled 终局并原子收敛在途步骤为 'cancelled'（I4）。
 *
 * status 三态：首帧缺 = running（活跃 run 概览不退化为 skipped）；run.interrupted 后
 * 未 resumed = interrupted（resumed 清除回 running）；run.settled = done。
 * version 恒 'wf-run-v2'（读侧形状与 v2 一致）。
 */
/** workflow2 journal 折叠状态（9 类事件逐帧累加，投影在收尾统一完成）。 */
interface Workflow2JournalFold {
  workflowName?: string
  startedAt?: number
  interrupted: boolean
  settled?: { outcome?: string; error?: string; ts?: number }
  usedTokens: number
  calls: Map<number, Workflow2CallFold>
}

/** 单步折叠态（step.started 骨架 → step.settled 终局字段覆盖）。 */
interface Workflow2CallFold {
  name?: string
  model?: string
  status: 'running' | 'done' | 'cancelled'
  durationMs?: number
  sessionId?: string
  sessionFile?: string
}

/** journal 行判形（trim / JSON.parse / object 三道；坏行 → undefined 跳过）。 */
function parseJournalLine(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim()
  if (trimmed === '') return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    return parsed as Record<string, unknown>
  } catch {
    return undefined // 坏行跳过（撕裂尾宽容）
  }
}

/** [parseWorkflow2JournalStream 拆分] 单帧归并（9 类事件 switch 派发 + usage 累加）。 */
function applyWorkflow2JournalEvent(fold: Workflow2JournalFold, rec: Record<string, unknown>): void {
  switch (rec.type) {
    case 'run.created':
      applyWorkflow2RunCreated(fold, rec)
      break
    case 'step.started':
      applyWorkflow2StepStarted(fold, rec)
      break
    case 'step.settled':
      applyWorkflow2StepSettled(fold, rec)
      break
    case 'run.logged':
      break // 截断标记不入预算（读侧预算行不走本通路）
    case 'run.interrupted':
      fold.interrupted = true
      break
    case 'run.resumed':
      // 中断 → 续跑转回 running（与 WORKFLOW_RUN_MACHINE interrupted→running 同边；
      // 漏处理会让续跑中的运行被读侧误报 interrupted）
      fold.interrupted = false
      break
    case 'run.settled':
      applyWorkflow2RunSettled(fold, rec)
      break
    default:
      break
  }
  accumulateWorkflow2Usage(fold, rec)
}

/** [applyWorkflow2JournalEvent 拆分] run.created 归并（workflowName + startedAt，类型守卫逐字段）。 */
function applyWorkflow2RunCreated(fold: Workflow2JournalFold, rec: Record<string, unknown>): void {
  if (typeof rec.workflowName === 'string') fold.workflowName = rec.workflowName
  if (typeof rec.ts === 'number') fold.startedAt = rec.ts
}

/** [applyWorkflow2JournalEvent 拆分] step.started 归并（骨架行，首见生效）。 */
function applyWorkflow2StepStarted(fold: Workflow2JournalFold, rec: Record<string, unknown>): void {
  if (typeof rec.stepIndex !== 'number') return
  fold.calls.set(rec.stepIndex, {
    status: 'running',
    ...(typeof rec.name === 'string' ? { name: rec.name } : {}),
    ...(typeof rec.model === 'string' ? { model: rec.model } : {}),
  })
}

/** [applyWorkflow2StepSettled 拆分] 信封字段抽取（result 载荷 sessionId / 两臂同形 sessionFile）。 */
function settledEnvelopeFieldsOf(rec: Record<string, unknown>): { sessionId?: string; sessionFile?: string } {
  const result = typeof rec.result === 'object' && rec.result !== null
    ? (rec.result as Record<string, unknown>)
    : undefined
  const sessionId = typeof result?.sessionId === 'string' ? result.sessionId : undefined
  const sessionFile = typeof result?.sessionFile === 'string' ? result.sessionFile
    : typeof rec.sessionFile === 'string' ? rec.sessionFile : undefined
  return { sessionId, sessionFile }
}

/** [applyWorkflow2JournalEvent 拆分] step.settled 归并（终局字段覆盖，已有行字段保留）。 */
function applyWorkflow2StepSettled(fold: Workflow2JournalFold, rec: Record<string, unknown>): void {
  if (typeof rec.stepIndex !== 'number') return
  const prev = fold.calls.get(rec.stepIndex) ?? { status: 'running' as const }
  const { sessionId, sessionFile } = settledEnvelopeFieldsOf(rec)
  fold.calls.set(rec.stepIndex, {
    ...prev,
    status: 'done',
    ...(typeof rec.durationMs === 'number' ? { durationMs: rec.durationMs } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(sessionFile !== undefined ? { sessionFile } : {}),
  })
}

/** [applyWorkflow2JournalEvent 拆分] run.settled 归并（终局字段 + I4 在途步收敛）。 */
function applyWorkflow2RunSettled(fold: Workflow2JournalFold, rec: Record<string, unknown>): void {
  fold.settled = {
    ...(typeof rec.outcome === 'string' ? { outcome: rec.outcome } : {}),
    ...(typeof rec.error === 'string' ? { error: rec.error } : {}),
    ...(typeof rec.ts === 'number' ? { ts: rec.ts } : {}),
  }
  // I4 终局原子收敛在途步骤（与共享 reduce() applyRunSettled 同语义）：
  // run.settled 应用时仍未 settle 的步骤标 'cancelled'，零 running 残留。
  for (const [idx, call] of fold.calls) {
    if (call.status === 'running') fold.calls.set(idx, { ...call, status: 'cancelled' })
  }
}

/** [applyWorkflow2JournalEvent 拆分] usage 累加（step.settled.usage.totalTokens；读侧预算行显示用）。 */
function accumulateWorkflow2Usage(fold: Workflow2JournalFold, rec: Record<string, unknown>): void {
  if (rec.type !== 'step.settled' || typeof rec.usage !== 'object' || rec.usage === null) return
  const usage = rec.usage as Record<string, unknown>
  if (typeof usage.totalTokens === 'number') fold.usedTokens += usage.totalTokens
}

/** [parseWorkflow2JournalStream 拆分] status 投影（settled > interrupted > running）。 */
function workflow2StatusOf(fold: Workflow2JournalFold): WorkflowOverview['status'] {
  if (fold.settled !== undefined) return 'done'
  return fold.interrupted ? 'interrupted' : 'running'
}

/** [parseWorkflow2JournalStream 拆分] 步骤投影（stepIndex 升序 + 可选字段透传）。 */
function workflow2StepsOf(fold: Workflow2JournalFold): WorkflowStep[] {
  return [...fold.calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, call]) => ({
      index,
      status: call.status,
      ...(call.name !== undefined ? { description: call.name } : {}),
      ...(call.model !== undefined ? { model: call.model } : {}),
      ...(call.durationMs !== undefined ? { durationMs: call.durationMs } : {}),
      ...(call.sessionId !== undefined ? { sessionId: call.sessionId } : {}),
      ...(call.sessionFile !== undefined ? { sessionFile: call.sessionFile } : {}),
    }))
}

export function parseWorkflow2JournalStream(
  content: string | undefined,
  runId: string,
  stateFile: string,
): WorkflowOverview {
  const fold: Workflow2JournalFold = { interrupted: false, usedTokens: 0, calls: new Map() }
  for (const line of content?.split('\n') ?? []) {
    const rec = parseJournalLine(line)
    if (rec !== undefined) applyWorkflow2JournalEvent(fold, rec)
  }

  const status = workflow2StatusOf(fold)
  const steps = workflow2StepsOf(fold)

  return {
    runId,
    stateFile,
    status,
    version: 'wf-run-v2',
    ...(fold.workflowName !== undefined ? { script: fold.workflowName } : {}),
    ...(fold.startedAt !== undefined ? { startedAt: new Date(fold.startedAt).toISOString() } : {}),
    ...(fold.settled?.ts !== undefined ? { completedAt: new Date(fold.settled.ts).toISOString() } : {}),
    ...(fold.settled?.outcome !== undefined ? { reason: fold.settled.outcome } : {}),
    ...(fold.settled?.error !== undefined ? { error: fold.settled.error } : {}),
    budget: fold.usedTokens > 0 ? { usedTokens: fold.usedTokens, totalCallCount: steps.length } : {},
    steps,
  }
}
