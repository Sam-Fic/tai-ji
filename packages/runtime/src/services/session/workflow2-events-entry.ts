/**
 * workflow2 journal 读侧投影族（从 workflow-run-events-reader 拆出——max-lines 上限
 * 顶满，events-projection run-line 拆分同款先例）：workflow2 事件 → shared 条目的
 * 11 成员词表映射（投影禁第二套状态判定，每条只搬运字段）、首帧 scriptSource 提取、
 * 静态骨架 → 兼容 WorkflowDag 派生视图（旧消费面形状完备面）。纯函数零 IO。
 */
import {
  WORKFLOW_DAG_DEFAULT_PHASE,
  type WorkflowDag,
  type WorkflowDagNode,
  type WorkflowDagPhase,
  type WorkflowRunEventEntry,
  type WorkflowRunEventTruncatedField,
} from '@taiji/shared'
import {
  extractScriptOutcomeTag,
  parseCallSiteSkeleton,
  type CallSiteSkeleton,
  type WorkflowRunEvent as Workflow2Event,
} from '@zhushanwen/subagent-core/workflow2'
import { truncateJsonPayload, truncateTextPayload } from './workflow-run-events-projectors.js'

/** run.created 条目 argsSummary 的截断上限（展示位摘要，原文经 args 字段全量透出）。 */
const WF2_ARGS_SUMMARY_MAX_CHARS = 200
/** 去引号判定的最小长度（成对引号最短形态 "" = 2）。 */
const MIN_QUOTED_LENGTH = 2

/** readDag2 缓存载荷（骨架 + 兼容 dag 一体）。 */
export interface Workflow2DagPayload { // oe-exempt:20261213:framework:readDag2 缓存载荷契约（reader 与派生函数共享的类型面，单实现常态）
  dag: WorkflowDag
  skeleton: CallSiteSkeleton
}

/** workflow2 首帧 run.created 的 scriptSource（无首帧 / 无源码 → undefined——readDag 错误臂归调用方）。 */
export function workflow2FirstFrameSource(events: readonly Workflow2Event[]): string | undefined {
  const created = events.find((event) => event.type === 'run.created')
  if (created === undefined || created.type !== 'run.created') return undefined
  return typeof created.scriptSource === 'string' && created.scriptSource.length > 0 ? created.scriptSource : undefined
}

/** 首帧源码 → 静态骨架（解析失败按零否决权透出 parsed:false）。 */
export function workflow2SkeletonOf(events: readonly Workflow2Event[]): CallSiteSkeleton | undefined {
  const source = workflow2FirstFrameSource(events)
  if (source === undefined) return undefined
  return parseCallSiteSkeleton(source)
}

/**
 * workflow2 事件 → shared 事件流条目（11 成员词表的语义映射，投影禁第二套状态判定——
 * 每条映射只搬运字段）：run.created→run-created、phase.entered→phase-started、
 * step.started→agent-started、step.settled→agent-settled、run.logged→worker-log、
 * model.overridden→model-override、run.interrupted→run-interrupted（cause→errorCode）、
 * run.resumed→run-resumed、run.settled→run-settled（脚本非正常终局标签经 reason 透出
 * ——托盘/浮层头消费位）。大字段按白名单截断标注。
 */
export function projectWorkflow2EventEntry(event: Workflow2Event, skeleton: CallSiteSkeleton | undefined): WorkflowRunEventEntry {
  const envelope: Pick<WorkflowRunEventEntry, 'ts' | 'seq'> = { ts: event.ts, seq: event.seq }
  switch (event.type) {
    case 'run.created': return projectRunCreated(event, envelope)
    case 'phase.entered': return { type: 'phase-started', ...envelope, phase: event.phase }
    case 'step.started': return projectStepStarted(event, skeleton, envelope)
    case 'step.settled': return projectStepSettled(event, envelope)
    case 'run.logged': return projectRunLogged(event, envelope)
    case 'model.overridden': return projectModelOverridden(event, envelope)
    case 'run.interrupted': return projectRunInterrupted(event, envelope)
    case 'run.resumed': return projectRunResumed(event, envelope)
    case 'run.settled': return projectRunSettled(event, envelope)
  }
}

function projectRunCreated(event: Extract<Workflow2Event, { type: 'run.created' }>, envelope: Pick<WorkflowRunEventEntry, 'ts' | 'seq'>): WorkflowRunEventEntry {
  const truncatedFields: WorkflowRunEventTruncatedField[] = []
  const args = truncateTextPayload(JSON.stringify(event.args ?? {}), 'args', truncatedFields)
  const scriptSource = truncateTextPayload(event.scriptSource, 'scriptSource', truncatedFields)
  return {
    type: 'run-created',
    ...envelope,
    runId: event.runId,
    workflowName: event.workflowName,
    argsSummary: JSON.stringify(event.args ?? {}).slice(0, WF2_ARGS_SUMMARY_MAX_CHARS),
    ...(args !== undefined ? { args } : {}),
    ...(event.model !== undefined ? { model: event.model } : {}),
    ...(scriptSource !== undefined ? { scriptSource } : {}),
    scriptPath: event.displayScriptPath,
    ...(truncatedFields.length > 0 ? { truncatedFields } : {}),
  }
}

function projectStepStarted(event: Extract<Workflow2Event, { type: 'step.started' }>, skeleton: CallSiteSkeleton | undefined, envelope: Pick<WorkflowRunEventEntry, 'ts' | 'seq'>): WorkflowRunEventEntry {
  const callSite = wf2CallSiteCoordOf(skeleton, event.callSiteId)
  return {
    type: 'agent-started',
    ...envelope,
    taskIndex: event.stepIndex,
    agentName: event.name,
    attempt: event.attempt,
    ...(event.phase !== undefined ? { phase: event.phase } : {}),
    ...(event.memberRecordId !== undefined ? { memberRecordId: event.memberRecordId } : {}),
    ...(callSite !== undefined ? { callSite } : {}),
  }
}

function projectStepSettled(event: Extract<Workflow2Event, { type: 'step.settled' }>, envelope: Pick<WorkflowRunEventEntry, 'ts' | 'seq'>): WorkflowRunEventEntry {
  const truncatedFields: WorkflowRunEventTruncatedField[] = []
  const result = truncateJsonPayload(event.result as Record<string, unknown> | undefined, 'result', truncatedFields)
  return {
    type: 'agent-settled',
    ...envelope,
    taskIndex: event.stepIndex,
    attempt: event.attempt,
    outcome: event.outcome,
    durationMs: event.durationMs,
    ...(event.error !== undefined ? { errorCode: event.error } : {}),
    ...(result !== undefined ? { result } : {}),
    ...(truncatedFields.length > 0 ? { truncatedFields } : {}),
  }
}

function projectRunLogged(event: Extract<Workflow2Event, { type: 'run.logged' }>, envelope: Pick<WorkflowRunEventEntry, 'ts' | 'seq'>): WorkflowRunEventEntry {
  const truncatedFields: WorkflowRunEventTruncatedField[] = []
  const message = truncateTextPayload(event.message, 'entryMessage', truncatedFields)
  return {
    type: 'worker-log',
    ...envelope,
    entry: { level: event.level, message: message ?? '' },
    ...(truncatedFields.length > 0 ? { truncatedFields } : {}),
  }
}

function projectModelOverridden(event: Extract<Workflow2Event, { type: 'model.overridden' }>, envelope: Pick<WorkflowRunEventEntry, 'ts' | 'seq'>): WorkflowRunEventEntry {
  return {
    type: 'model-override',
    ...envelope,
    model: { provider: event.provider, modelId: event.modelId },
    ...(event.thinkingLevel !== undefined ? { thinkingLevel: event.thinkingLevel } : {}),
  }
}

function projectRunInterrupted(event: Extract<Workflow2Event, { type: 'run.interrupted' }>, envelope: Pick<WorkflowRunEventEntry, 'ts' | 'seq'>): WorkflowRunEventEntry {
  return { type: 'run-interrupted', ...envelope, errorCode: event.cause, ...(event.reason !== undefined ? { reason: event.reason } : {}) }
}

function projectRunResumed(event: Extract<Workflow2Event, { type: 'run.resumed' }>, envelope: Pick<WorkflowRunEventEntry, 'ts' | 'seq'>): WorkflowRunEventEntry {
  return {
    type: 'run-resumed',
    ...envelope,
    ...(event.host !== undefined ? { host: event.host } : {}),
    ...(event.model !== undefined ? { model: event.model } : {}),
    reason: `replay=${event.replayCount}`,
  }
}

function projectRunSettled(event: Extract<Workflow2Event, { type: 'run.settled' }>, envelope: Pick<WorkflowRunEventEntry, 'ts' | 'seq'>): WorkflowRunEventEntry {
  const tag = extractScriptOutcomeTag(event.result)
  return {
    type: 'run-settled',
    ...envelope,
    outcome: event.outcome,
    ...(event.error !== undefined ? { errorCode: event.error } : {}),
    // 脚本非正常终局标签（[script: <label>] 的原标签）走 reason 摘要位——托盘副标题
    // 与浮层头标签消费位（api.md 通知契约同源函数 extractScriptOutcomeTag）。
    ...(tag !== undefined ? { reason: tag.label } : {}),
    artifactsDir: '',
    ...(event.failedSteps !== undefined
      ? { failedMembers: event.failedSteps.map((s) => ({ taskIndex: s.stepIndex, cause: s.error ?? s.name })) }
      : {}),
  }
}

/** callSiteId → 调用点坐标（骨架查表；未绑定不造键）。 */
function wf2CallSiteCoordOf(skeleton: CallSiteSkeleton | undefined, callSiteId: number | undefined): { line: number; column: number } | undefined {
  if (callSiteId === undefined || skeleton?.parsed !== true) return undefined
  const site = skeleton.callSites.find((cs) => cs.callSiteId === callSiteId)
  return site !== undefined ? { line: site.line, column: site.column } : undefined
}

/**
 * 静态骨架 → 兼容 WorkflowDag（旧 `dag` 字段的派生视图——节点 = agent 类调用点、
 * 边恒空（骨架不含执行序事实，宁缺勿错）、phase 分区 = 静态可见阶段序）。字面量名
 * 去引号进 label；nameExpr 原文进 templateName（渲染层自行裁剪）。
 */
export function workflow2SkeletonToDag(skeleton: CallSiteSkeleton): WorkflowDag {
  const nodes: WorkflowDagNode[] = []
  for (const site of skeleton.callSites) {
    if (site.kind !== 'agent') continue
    nodes.push({
      id: `agent-L${site.line}-C${site.column}`,
      kind: 'agent',
      templateName: site.nameExpr,
      matchPattern: templatePatternOf(site),
      phase: site.phase ?? WORKFLOW_DAG_DEFAULT_PHASE,
      line: site.line,
      col: site.column,
      // 循环体内（跨多阶段）调用点标 dynamic——消费方按该确定性标注渲染 loopNest 语义
      ...(site.loopNest > 0 || site.phase === null
        ? { phaseCertainty: 'dynamic' as const, possiblePhases: [] }
        : { phaseCertainty: 'single' as const, possiblePhases: [site.phase] }),
      ...(site.nameExpr !== '' ? { label: literalDisplayOf(site) } : {}),
    })
  }
  const phases: WorkflowDagPhase[] = skeleton.phases.map((name, order) => ({ name, order }))
  return { nodes, edges: [], phases, parallelGroups: [], loops: [] }
}

/** nameExpr → 实例匹配 pattern（字面量段转义精确、非常量段通配——保守全通配即可，
 * 实例挂接已由引擎 callSiteId 绑定承载，本 pattern 只是兼容视图的形状完备面）。 */
function templatePatternOf(site: { nameExpr: string; dynamicName: boolean }): string {
  if (site.nameExpr === '' || site.dynamicName) return '.*'
  return escapeRegex(site.nameExpr)
}

/** 字面量 nameExpr → 显示名（去引号；模板串保留原文）。 */
function literalDisplayOf(site: { nameExpr: string; dynamicName: boolean }): string {
  if (site.dynamicName) return site.nameExpr
  const raw = site.nameExpr
  if (raw.length >= MIN_QUOTED_LENGTH) {
    const quote = raw[0]
    if ((quote === '"' || quote === "'" || quote === '`') && raw[raw.length - 1] === quote) {
      return raw.slice(1, -1)
    }
  }
  return raw
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
