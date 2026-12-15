/**
 * workflow run 投影族（自 events-projection 拆出）：① workflow2 聚合同源投影
 * （projectWorkflow2Run——B11① 后唯一投影点）；② run 详情载荷的模型字段增强
 * （projectSubagentModelDetailIntoRuns——subagent-model-switch transport 行）。
 *
 * （旧 v2 注册/终态条目派生视图 projectV2Workflow 已随 E28 读臂拆除退役——workflow
 * 域持久化收敛 workflow2 单文件 journal，条目通道不再有消费面。）
 */
import {
  outcomeToContractReason,
  type CallSiteSkeleton,
  type WorkflowRun as Workflow2Run,
} from "@zhushanwen/subagent-core/workflow2";
import type {
  SubagentModelOverrideStatus,
  SubagentRecord,
  WorkflowRunRecord,
  WorkflowAgentCall,
  WorkflowRunPhaseFoldEntry,
} from "@taiji/shared";
import type { SessionMetaRef } from "./model-override-query.js";
import { extractRecordEngine } from "./subagent-engine-history.js";

/** ms → ISO（WorkflowAgentCall/WorkflowRunRecord 时间契约是 ISO 字符串）。 */
function toIso(ms: number): string {
  return new Date(ms).toISOString()
}

/**
 * run 详情载荷的模型字段增强（subagent-model-switch §9 transport 行，U1 详情载荷
 * 透传——run 详情侧按成员标识逐成员携带、聚合范围不取单一值）：
 * - **覆盖状态**：run 级覆盖（query.getRunOverride）分发到该 run 全部 agentCall 条目
 *   （run 级全切是 run 作用域意图，各成员条目携带同值；无覆盖不造键）；
 * - **成员标识**：权威成员的 record id 透传到 agentCall.memberRecordId——run 级模型
 *   切换聚合应答的成员标识（listAcceptedMemberRunIdsForSwitch 的 record id）与前端
 *   成员回执显示态键（subagentMemberDisplayKey(runId, memberRecordId)）的单源对齐锚，
 *   读端造键只认本字段（成员回执态键域 = 成员 record id，非 pi session uuid）；
 * - **最近生效值**：成员 SubagentRecord 的增强产物（调用方先经 enhanceSubagentDetails
 *   派生——含 pi session model_change 尾条目读取与「仅 pi 成员」判定）按
 *   (parentRunId, stepIndex) 圈定后透传到对应 agentCall。同族替换可只发生在部分成员，
 *   聚合范围不取单一值；一键多 attempt 的权威成员取与 workflow-step-merge.pickAuthoritativeRecord
 *   同判据（running 优先、startedAt 最新——显示权威一致）；
 * - **盖章模型**：成员 record.model 透传到 agentCall.model（v2 投影骨架行无 model
 *   域——RunAskStepFold 无此字段，本增强是 call.model 在现行投影链上的唯一填充点，
 *   前端展示链五级回退的兜底分支数据面）。透传经注入的显示词汇翻译（引擎原生 ref →
 *   pi 词汇，见 session-records 注入侧注释；未注入 = 原样透传）。
 *
 * 纯函数（无 IO；显示词汇翻译由调用方注入）；输入 runs/subagents 均为已合并派生产物，
 * 无增强项时返回原引用（零拷贝快路径，调用方 getWorkflows 每次读 RPC 消费）。
 * sessionId 是覆盖查询的定位锚首参（query 实装按 session cwd 分片定位记录域文件
 * ——无全局 id 索引）。resolved = 调用方一次解析的 session 定位锚（SessionMetaRef）：
 * 逐 run 的覆盖查询共用同一锚（传入则跳过查询内 scanSessions 全目录扫描，每帧 1 次
 * 扫替代 N 次），缺省 undefined = 各查询自扫（现行为）。
 */
export function projectSubagentModelDetailIntoRuns(
  sessionId: string,
  runs: WorkflowRunRecord[],
  subagents: SubagentRecord[],
  query:
    | {
        getRecordOverride(sessionId: string, recordId: string, resolved?: SessionMetaRef): SubagentModelOverrideStatus | undefined
        getRunOverride(sessionId: string, runId: string, resolved?: SessionMetaRef): SubagentModelOverrideStatus | undefined
      }
    | undefined,
  resolved?: SessionMetaRef,
  translateMemberModel?: (engineId: string, rawModelRef: string) => string,
): WorkflowRunRecord[] {
  if (runs.length === 0) return runs
  const { byStep: byRun, byId: byMemberRun } = buildMemberIndexByRun(subagents)
  let result: WorkflowRunRecord[] | null = null
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i]!
    const byStep = byRun.get(run.runId)
    const byMemberId = byMemberRun.get(run.runId)
    const runOverride = query?.getRunOverride(sessionId, run.runId, resolved)
    // 需重建的 run（changed）记入 updated；skip run 保持 undefined（循环尾原样写回）
    let updated: WorkflowRunRecord | undefined
    if (byStep !== undefined || byMemberId !== undefined || runOverride !== undefined) {
      updated = enhanceRunAgentCalls(run, byStep, byMemberId, runOverride, translateMemberModel)
    }
    // 惰性拷贝 + 全索引写（与 session-records.ts enhanceSubagentDetails 已修形态同款，
    // 两处注释互引防第三份手写副本）：result 惰性 slice(0, i) 只覆盖首个 changed 之前
    // 的区间，其后每个索引（含 skip run）必须显式写回——曾为 slice(0, i) + push 追加
    // 式，首个 changed 之后的 skip run 从返回列表整条丢失（dmg-r1-1 同型第二份）。
    if (updated !== undefined && result === null) result = runs.slice(0, i)
    if (result !== null) result[i] = updated ?? run
  }
  return result ?? runs
}

/**
 * [projectSubagentModelDetailIntoRuns 拆分] 成员圈定索引：(parentRunId, stepIndex) →
 * 权威 record（同判据 pickAuthoritativeRecord：running 优先，次取 startedAt 最新）+
 * 并行绑定索引 (parentRunId, record id) → record——后者供成员复用续写行反查（续写
 * call.id 与复用 record.stepIndex 错位，stepIndex 索引对复用行永远 miss，见
 * workflow-step-merge.buildMemberBindingIndex 同型注释）。独立小函数：嵌套循环与
 * undefined 长链是圈复杂度计数大户，主遍历函数保持平铺。
 */
function buildMemberIndexByRun(subagents: SubagentRecord[]): {
  byStep: Map<string, Map<number, SubagentRecord>>
  byId: Map<string, Map<string, SubagentRecord>>
} {
  const byStepRun = new Map<string, Map<number, SubagentRecord>>()
  const byIdRun = new Map<string, Map<string, SubagentRecord>>()
  for (const record of subagents) {
    const runId = record.parentRunId
    if (runId === undefined) continue
    const stepIndex = record.stepIndex
    if (stepIndex !== undefined) {
      let byStep = byStepRun.get(runId)
      if (byStep === undefined) {
        byStep = new Map<number, SubagentRecord>()
        byStepRun.set(runId, byStep)
      }
      const incumbent = byStep.get(stepIndex)
      if (incumbent === undefined || pickAuthoritativeMember(record, incumbent)) byStep.set(stepIndex, record)
    }
    let byId = byIdRun.get(runId)
    if (byId === undefined) {
      byId = new Map<string, SubagentRecord>()
      byIdRun.set(runId, byId)
    }
    if (!byId.has(record.subagentId)) byId.set(record.subagentId, record)
  }
  return { byStep: byStepRun, byId: byIdRun }
}

/**
 * [enhanceRunAgentCalls 拆分] 单 call 的成员增强目标字段（runOverride 优先于成员
 * 自有覆盖——run 级全切是 run 作用域意图，分发到该 run 全部条目）。四字段全缺席 =
 * 无增强项（零拷贝快路径保留条件）。成员标识恒透出（member 在场即携带，不等覆盖/
 * 生效值在场）——它是回执显示态的读取键，切换发生时面板数据源可能尚无任何覆盖载荷
 * （首次切换前两者恒缺席）。subagentId = record 创建事件 identity.id
 * （projectV2Subagent 身份域），与聚合应答成员标识
 * （listAcceptedMemberRunIdsForSwitch 的 RecordExecutionState.id）同源。
 * 盖章模型：member.model 在场即透传（经注入的显示词汇翻译；未注入原样透传）——
 * member 缺席时 call.model 保持原值不触碰。
 */
interface AgentCallEnhancement {
  memberRecordId?: WorkflowAgentCall['memberRecordId']
  modelOverride?: WorkflowAgentCall['modelOverride']
  recentEffectiveModel?: WorkflowAgentCall['recentEffectiveModel']
  model?: WorkflowAgentCall['model']
}

function callEnhancementTarget(
  member: SubagentRecord | undefined,
  runOverride: SubagentModelOverrideStatus | undefined,
  translateMemberModel: ((engineId: string, rawModelRef: string) => string) | undefined,
): AgentCallEnhancement | undefined {
  const memberRecordId = member?.subagentId
  const modelOverride = runOverride ?? member?.modelOverride
  const recentEffectiveModel = member?.recentEffectiveModel
  const model =
    member?.model !== undefined && translateMemberModel !== undefined
      ? translateMemberModel(extractRecordEngine(member), member.model)
      : member?.model
  if (
    memberRecordId === undefined &&
    modelOverride === undefined &&
    recentEffectiveModel === undefined &&
    model === undefined
  ) {
    return undefined
  }
  return { memberRecordId, modelOverride, recentEffectiveModel, ...(model !== undefined ? { model } : {}) }
}

/** 引用相等短路（返回值直进 RPC reply 不缓存，无跨轮幂等消费位；形状级比较不必
 * ——成员增强产物每次读 RPC 重派生）。 */
function agentCallFieldsEqual(call: WorkflowAgentCall, target: AgentCallEnhancement): boolean {
  return (
    call.memberRecordId === target.memberRecordId &&
    call.modelOverride === target.modelOverride &&
    call.recentEffectiveModel === target.recentEffectiveModel &&
    call.model === target.model
  )
}

/** 目标字段条件展开（键缺席语义；展开序 = memberRecordId → modelOverride →
 * recentEffectiveModel → model，与原组装逐字段同构）。 */
function applyAgentCallEnhancement(call: WorkflowAgentCall, target: AgentCallEnhancement): WorkflowAgentCall {
  return {
    ...call,
    ...(target.memberRecordId !== undefined ? { memberRecordId: target.memberRecordId } : {}),
    ...(target.modelOverride !== undefined ? { modelOverride: target.modelOverride } : {}),
    ...(target.recentEffectiveModel !== undefined ? { recentEffectiveModel: target.recentEffectiveModel } : {}),
    ...(target.model !== undefined ? { model: target.model } : {}),
  }
}

/**
 * [projectSubagentModelDetailIntoRuns 拆分] 单 run 的 agentCalls 模型字段增强：
 * 任一 call 变更返回新 run 对象，无变更返回 undefined（skip 信号，主遍历循环尾
 * 原样写回）。变更判定 = 单 call 增强产物与原 call 的引用不等（changed 归并进
 * map 回调，重建判定链拆见 callEnhancementTarget / agentCallFieldsEqual /
 * applyAgentCallEnhancement 三小函数）。代价：getWorkflows 每次读 RPC 对有成员的
 * run 重建 agentCalls 数组（零拷贝快路径仅在成员圈定全 miss 时保留）——成员增强
 * 产物本就每次读 RPC 重派生，重建为浅展开小对象，量级可忽略。
 */
function enhanceRunAgentCalls(
  run: WorkflowRunRecord,
  byStep: Map<number, SubagentRecord> | undefined,
  byMemberId: Map<string, SubagentRecord> | undefined,
  runOverride: SubagentModelOverrideStatus | undefined,
  translateMemberModel: ((engineId: string, rawModelRef: string) => string) | undefined,
): WorkflowRunRecord | undefined {
  let changed = false
  const agentCalls = run.agentCalls.map((call) => {
    // 复用续写行 stepIndex 圈定 miss 时按绑定键反查被复用 record（同 workflow-step-merge
    // 复用行关联）——否则该行 model/override/回执键增强永久缺失
    const member =
      byStep?.get(call.id) ??
      (call.memberRecordId !== undefined ? byMemberId?.get(call.memberRecordId) : undefined)
    const target = callEnhancementTarget(member, runOverride, translateMemberModel)
    if (target === undefined || agentCallFieldsEqual(call, target)) return call
    changed = true
    return applyAgentCallEnhancement(call, target)
  })
  if (changed) return { ...run, agentCalls }
  return undefined
}

/**
 * 成员权威判据（与 workflow-step-merge.pickAuthoritativeRecord 同判据的二元形式）：
 * running 优先；同态取 startedAt 最新（缺失视为最早）。成员模型字段透传的显示权威
 * 与步骤行权威一致，避免同一 call 两处取不同 attempt 的字段。
 */
function pickAuthoritativeMember(candidate: SubagentRecord, incumbent: SubagentRecord): boolean {
  const candidateRunning = candidate.status === 'running'
  const incumbentRunning = incumbent.status === 'running'
  if (candidateRunning !== incumbentRunning) return candidateRunning
  return (candidate.startedAt ?? Number.NEGATIVE_INFINITY) >= (incumbent.startedAt ?? Number.NEGATIVE_INFINITY)
}

// ═══ [B11① workflow2 同源投影] runFolds（workflow2 聚合）→ WorkflowRunRecord ═══
//
// runtime 托盘/浮层读侧（getWorkflows / 事件流）对 workflow2 run 的唯一投影点：
// 输入 = 共享 reduce()（workflow2 domain）的折叠产物 WorkflowRun 聚合，本函数只做
// 视图映射，零第二套折叠/零状态判定（三态/outcome/usage 全部采信聚合——「同源投影」
// 的字面兑现）。映射词表：lifecycle 三态→WorkflowRunStatus、outcomeToContractReason
// （core 单点）→WorkflowDoneReason、Step→WorkflowAgentCall（callSiteId 经骨架查表
// 回填 callSite 坐标——线契约只认坐标，callSiteId 是聚合内键不进 wire）。

/** argsSummary 上界（折叠行内小摘要，体积有界——与旧 fold created.argsSummary 同口径）。 */
const WF2_ARGS_SUMMARY_MAX_CHARS = 200
/** runId 形态 wf2-<13 位毫秒 ts>-<rand>：内嵌 ts 的切片界（slice 起止，含头尾）。 */
const WF2_RUN_ID_TS_SLICE_START = 4
const WF2_RUN_ID_TS_SLICE_END = 17

/** startedAt 兑底链（created ts 缺席时）：runId 嵌入 ts（wf2-<ms>-<rand>）→ 首阶段 enteredAt → epoch 0。 */
function wf2StartedAtOf(view: Workflow2Run, createdTs: number | undefined): number {
  if (createdTs !== undefined && createdTs > 0) return createdTs
  const embedded = Number(view.spec.runId.slice(WF2_RUN_ID_TS_SLICE_START, WF2_RUN_ID_TS_SLICE_END))
  if (Number.isFinite(embedded) && embedded > 0) return embedded
  return view.phaseOccurrences[0]?.enteredAt ?? 0
}

/** callSiteId → 调用点坐标（骨架查表；未绑定/查不到不造键——callSiteId 是聚合内键）。 */
function wf2CallSiteOf(
  skeleton: CallSiteSkeleton | undefined,
  callSiteId: number | undefined,
): { line: number; column: number } | undefined {
  if (callSiteId === undefined || skeleton?.parsed !== true) return undefined
  const site = skeleton.callSites.find((cs) => cs.callSiteId === callSiteId)
  return site !== undefined ? { line: site.line, column: site.column } : undefined
}

/** Step → WorkflowAgentCall（单行映射，禁第二套状态判定）。 */
function wf2StepToAgentCall(
  skeleton: CallSiteSkeleton | undefined,
  step: Workflow2Run['steps'] extends Map<number, infer S> ? S : never,
): WorkflowAgentCall {
  const usage = step.usage
  const result = step.result
  const sessionId = result === undefined ? undefined : result.sessionId
  const callSite = wf2CallSiteOf(skeleton, step.callSiteId)
  return {
    id: step.stepIndex,
    agent: step.name,
    ...(step.phase !== undefined ? { phase: step.phase } : {}),
    status: step.status,
    ...(step.model !== undefined ? { model: step.model } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    startedAt: toIso(step.startedAt),
    ...(step.settledAt !== undefined ? { completedAt: toIso(step.settledAt) } : {}),
    ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
    ...(usage !== undefined
      ? { inputTokens: usage.input, outputTokens: usage.output }
      : {}),
    ...(step.error !== undefined ? { error: step.error } : {}),
    lastProgressAt: step.settledAt ?? step.startedAt,
    ...(step.memberRecordId !== undefined ? { memberRecordId: step.memberRecordId } : {}),
    ...(callSite !== undefined ? { callSite } : {}),
  }
}

/** phaseOccurrence → 折叠行（每实例一行——多轮泳道的列划分事实源；不再 last-wins）。 */
function wf2PhaseEntries(view: Workflow2Run): WorkflowRunPhaseFoldEntry[] {
  return view.phaseOccurrences.map((occurrence) => {
    const steps = occurrence.stepIndices
      .map((i) => view.steps.get(i))
      .filter((s): s is NonNullable<typeof s> => s !== undefined)
    const allSettled = steps.length > 0 && steps.every((s) => s.settledAt !== undefined)
    const lastSettled = allSettled ? Math.max(...steps.map((s) => s.settledAt ?? 0)) : undefined
    return {
      phase: occurrence.phase,
      startedAt: occurrence.enteredAt,
      ...(lastSettled !== undefined ? { settledAt: lastSettled } : {}),
    }
  })
}

/**
 * workflow2 run 聚合 → WorkflowRunRecord（B11① 同源投影唯一映射点；随 event-merge
 * 每次重算调用——纯函数零 IO；skeletonOf 由调用方注入（投影实例按 runId 记忆化，
 * mergeEventProjection 纯函数本体不持缓存）。
 */
export function projectWorkflow2Run(
  view: Workflow2Run,
  opts: { createdTs?: number; journalPath?: string; skeleton?: CallSiteSkeleton },
): WorkflowRunRecord {
  const status: WorkflowRunRecord['status'] =
    view.lifecycle === 'terminal' ? 'done' : view.lifecycle
  const startedMs = wf2StartedAtOf(view, opts.createdTs)
  const settlement = view.settlement
  const steps = [...view.steps.values()].sort((a, b) => a.stepIndex - b.stepIndex)
  return {
    runId: view.spec.runId,
    scriptName: view.spec.workflowName,
    ...(view.spec.slug !== undefined ? { slug: view.spec.slug } : {}),
    scriptPath: view.spec.displayScriptPath,
    status,
    ...(settlement !== undefined
      ? { reason: outcomeToContractReason(settlement.outcome) }
      : {}),
    startedAt: toIso(startedMs),
    ...(settlement !== undefined ? { completedAt: toIso(settlement.settledAt) } : {}),
    usedTokens: view.usageTotal.totalTokens,
    totalCallCount: view.steps.size,
    agentCalls: steps.map((step) => wf2StepToAgentCall(opts.skeleton, step)),
    stateFilePath: opts.journalPath ?? '',
    ...(settlement !== undefined ? { outcome: settlement.outcome } : {}),
    ...(settlement?.error !== undefined ? { errorCode: settlement.error } : {}),
    ...(view.phaseOccurrences.length > 0 ? { phases: wf2PhaseEntries(view) } : {}),
    ...(Object.keys(view.spec.args ?? {}).length > 0
      ? { argsSummary: JSON.stringify(view.spec.args ?? {}).slice(0, WF2_ARGS_SUMMARY_MAX_CHARS) }
      : {}),
  }
}
