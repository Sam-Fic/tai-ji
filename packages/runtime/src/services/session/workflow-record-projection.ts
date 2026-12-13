/**
 * workflow record 派生视图族（自 events-projection 拆出——subagent 域与 workflow 域
 * 是两个变化原因，派生判定各自独立演进；合并仲裁与 sources 持有态留主文件）。
 */
import type {
  RunAskStepFold,
  RunEventFoldCheckpoint,
  RunOutcome,
  RunJournalFold,
  WorkflowRecordRegisteredEntryData,
  WorkflowRecordSettledEntryData,
} from "@zhushanwen/subagent-core";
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
// [subagent-observability §3.3.8 消费链②] 值域对账锚：收窄 Set 改从 shared
// WORKFLOW_DONE_REASON_ALL 单源构造——扩值单点（联合 + 元组 + 本 Set 三处收敛为
// 两处），runtime 双包值级等价断言的对账范围声明覆盖本派生视图收窄点。
import { WORKFLOW_DONE_REASON_ALL } from "@taiji/shared";
import type { SessionMetaRef } from "./model-override-query.js";
import { extractRecordEngine } from "./subagent-engine-history.js";

/** ms → ISO（WorkflowAgentCall/WorkflowRunRecord 时间契约是 ISO 字符串）。 */
function toIso(ms: number): string {
  return new Date(ms).toISOString()
}

/** shared WorkflowDoneReason 词表集合（core DoneReason 收窄用，值级检查；单源 =
 *  shared WORKFLOW_DONE_REASON_ALL 元组——partially_succeeded 扩值随 shared 同步）。 */
const WORKFLOW_DONE_REASON_SET: ReadonlySet<string> = new Set<string>(WORKFLOW_DONE_REASON_ALL)

/** 值级检查（Set.has 无类型窄化能力——显式谓词窄化到 shared 信号侧词表）。 */
function isWorkflowDoneReason(value: string): value is NonNullable<WorkflowRunRecord['reason']> {
  return WORKFLOW_DONE_REASON_SET.has(value)
}

/**
 * [projectV2Workflow 拆分] 三态派生（事件源胜出仲裁的判据面）。
 *
 * [D2] fold 在场 = 事件流 已接线，三态全由 fold 定，条目 status 不参与——条目是
 * append-only last-wins 快照，resume 复活只补写 registered 条目、留存的中断形态
 * 条目不被覆盖，条目值在 fold 在场时会陈旧；resume 后 fold 已回 running，此时按
 * 留存中断条目判 interrupted 会把复活 run 误显示「已中断（可续跑）」直到终局：
 * - fold 在场：runSettled 终帧 → done；状态机停 interrupted 暂停态
 *   （run-interrupted 帧在盘、无终局）→ interrupted（GUI 显示「已中断
 *   （可续跑）」）；其余 → running；
 * - fold 缺席（entry-only 降级派生视图：runJournalDir 缺席或 record 流被外部
 *   清理，条目是唯一来源）：settledEntry 三态自描述（schema 契约见 core
 *   workflow-record-entry），中断 run 不得回落显示「运行中」。
 */
function resolveWorkflowStatus(
  fold: RunEventFoldCheckpoint | undefined,
  runSettled: RunEventFoldCheckpoint['runSettled'],
  settledEntry: WorkflowRecordSettledEntryData | undefined,
): WorkflowRunRecord['status'] {
  if (fold === undefined) {
    if (settledEntry?.status === 'done') return 'done'
    if (settledEntry?.status === 'interrupted') return 'interrupted'
    return 'running'
  }
  if (runSettled !== undefined) return 'done'
  if (fold.state.lifecycle === 'interrupted') return 'interrupted'
  return 'running'
}

/** [projectV2Workflow 拆分] ask 步骤行 → agentCalls（骨架映射，taskIndex 升序）。 */
function projectAskStepsToAgentCalls(fold: RunEventFoldCheckpoint): WorkflowAgentCall[] {
  const agentCalls: WorkflowAgentCall[] = []
  const indexes = Array.from(fold.asks.keys()).sort((a, b) => a - b)
  for (const taskIndex of indexes) {
    const ask = fold.asks.get(taskIndex)!
    agentCalls.push(projectAskStepToAgentCall(ask))
  }
  return agentCalls
}

/**
 * [projectV2Workflow 拆分] 单个 ask 骨架行 → agentCalls 行（骨架映射，taskIndex 升序）。
 *
 * [可视化 U3，设计 §3.1-4] fold 新字段透出（W2 D7 单源——只读骨架行，不自建第二套 fold）：
 * - attempts/lastRetry（agent-retrying 帧驱动）：供 retrying 派生态与 trace attempt 列；
 * - usage 分项 → inputTokens/outputTokens/turns（settled 帧 result.usage 透传——core
 *   AgentUsage = SDK AgentOutcomeUsage 别名，含 turns；contextTokens/cacheRead/
 *   cacheWrite/cost 无 shared 消费位不透出）；attempts/lastRetry 缺省 = 无重试记录不造键。
 */
/** outcome → status 查表：call 级 outcome 值域 = done/failed/cancelled（run-events
 * RunAskStepFold.settled 契约）——cancelled 是「未交付且非失败」的中性档（run 终局
 * 收尾成员），不得冒充 failed（§3.3.8 closeOutInFlightCalls call 枚举补 cancelled）。 */
const OUTCOME_STATUS: Partial<Record<RunOutcome, WorkflowAgentCall['status']>> = {
  done: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
}

function statusOfAsk(ask: RunAskStepFold): WorkflowAgentCall['status'] {
  if (ask.settled === undefined) return 'running'
  // 未知 outcome（time_limited / partially_succeeded 等扩展档）回落 failed——原嵌套三元
  // 语义（只认 done/cancelled 两显式分支）
  return OUTCOME_STATUS[ask.settled.outcome] ?? 'failed'
}

/** [D6 绑定透传] 续写复用行的绑定 record id + 事实字段族：fold 骨架行透传（键缺席语义——
 * 旧 journal 帧与首派缺省不造键）。 */
function bindFieldsOf(ask: RunAskStepFold): Partial<WorkflowAgentCall> {
  return {
    ...(ask.memberRecordId !== undefined ? { memberRecordId: ask.memberRecordId } : {}),
    ...(ask.callSite !== undefined ? { callSite: ask.callSite } : {}),
    ...(ask.dispatchChain !== undefined ? { dispatchChain: ask.dispatchChain } : {}),
    ...(ask.agentRef !== undefined ? { agentRef: ask.agentRef } : {}),
  }
}

/** settled 派生字段族（completedAt/durationMs/error）。 */
function settledFieldsOf(ask: RunAskStepFold): Partial<WorkflowAgentCall> {
  const settled = ask.settled
  if (settled === undefined) return {}
  return {
    completedAt: toIso(settled.ts),
    ...(settled.durationMs !== undefined ? { durationMs: settled.durationMs } : {}),
    ...(settled.errorCode !== undefined ? { error: settled.errorCode } : {}),
  }
}

/** attempts/lastRetry/usage 字段族。 */
function attemptFieldsOf(ask: RunAskStepFold): Partial<WorkflowAgentCall> {
  return {
    ...(ask.attempts !== undefined ? { attempts: ask.attempts } : {}),
    ...(ask.lastRetry !== undefined ? { lastRetry: ask.lastRetry } : {}),
    ...(ask.usage !== undefined
      ? { inputTokens: ask.usage.input, outputTokens: ask.usage.output, turns: ask.usage.turns }
      : {}),
  }
}

function projectAskStepToAgentCall(ask: RunAskStepFold): WorkflowAgentCall {
  return {
    id: ask.taskIndex,
    agent: ask.agentName,
    ...(ask.phase !== undefined ? { phase: ask.phase } : {}),
    status: statusOfAsk(ask),
    ...bindFieldsOf(ask),
    startedAt: toIso(ask.startedAt),
    ...settledFieldsOf(ask),
    lastProgressAt: ask.lastProgressAt,
    ...attemptFieldsOf(ask),
  }
}

/**
 * [可视化 U3] phase 折叠行映射（last-wins 单行快照透传；settledBy 是 fold 内部
 * 翻回裁决标记，协议不透出——shared WorkflowRunPhaseFoldEntry u2 冻结注释）。
 * 展示消费位 = 对话流 block chips（Gantt 色带/头卡经事件流 RPC 按轮分段，禁消费本字段）。
 */
function projectPhaseFolds(phases: RunJournalFold['phases']): WorkflowRunPhaseFoldEntry[] {
  const entries: WorkflowRunPhaseFoldEntry[] = []
  for (const row of phases.values()) {
    entries.push({
      phase: row.phase,
      startedAt: row.startedAt,
      ...(row.settledAt !== undefined ? { settledAt: row.settledAt } : {}),
    })
  }
  return entries
}

/**
 * [projectV2Workflow 拆分] fold 骨架兜底链（created 元数据半边）：scriptName/startedAt
 * 取注册条目，缺省回落 fold.created（run journal 重建的 run 名与起始时间），再缺省恒
 * ('(unknown)' / epoch 0)。独立小函数：`?.`/`??` 长链是圈复杂度计数大户，主归并函数保持平铺。
 */
function resolveWorkflowOrigin(
  registered: WorkflowRecordRegisteredEntryData | undefined,
  fold: RunEventFoldCheckpoint | undefined,
): Pick<WorkflowRunRecord, 'scriptName' | 'startedAt'> {
  return {
    scriptName: registered?.scriptName ?? fold?.created?.workflowName ?? '(unknown)',
    startedAt: toIso(registered?.startedAt ?? fold?.created?.ts ?? 0),
  }
}

/**
 * [projectV2Workflow 拆分] 身份半边归并：runId/scriptName/slug/scriptPath/startedAt 的
 * 注册条目 → fold 骨架兜底链（stateFilePath = 注册条目 recordPath 承载，v2 无
 * state 文件锚；v1 快照路径恒 '' 由 workflow-extractor 对空串隐藏）。
 * scriptPath：注册条目带 scriptPath（新 run）；旧条目/ v1 缺省 ''（消费侧按缺省
 * 处理，不回落猜路径）。
 */
function resolveWorkflowIdentity(
  registered: WorkflowRecordRegisteredEntryData | undefined,
  settledEntry: WorkflowRecordSettledEntryData,
  fold: RunEventFoldCheckpoint | undefined,
): Pick<WorkflowRunRecord, 'runId' | 'scriptName' | 'slug' | 'scriptPath' | 'startedAt' | 'stateFilePath'> {
  const origin = resolveWorkflowOrigin(registered, fold)
  return {
    runId: registered?.runId ?? settledEntry.runId,
    scriptName: origin.scriptName,
    slug: registered?.slug,
    scriptPath: registered?.scriptPath ?? '',
    startedAt: origin.startedAt,
    stateFilePath: registered?.recordPath ?? '',
  }
}

/**
 * [projectV2Workflow 拆分] 终局半边归并：统计摘要（条目独有）+ outcome/errorCode
 * （事件终帧优先、条目兜底）；条件展开保持「键缺席」语义（与原组装逐字节同构）。
 */
function resolveWorkflowSettlement(
  settledEntry: WorkflowRecordSettledEntryData | undefined,
  runSettled: RunEventFoldCheckpoint['runSettled'],
): Partial<Pick<WorkflowRunRecord, 'completedAt' | 'usedTokens' | 'totalCallCount' | 'outcome' | 'errorCode'>> {
  const outcome: WorkflowRunRecord['outcome'] | undefined =
    runSettled?.outcome ?? settledEntry?.outcome
  const errorCode: string | undefined = runSettled?.errorCode ?? settledEntry?.errorCode
  return {
    ...(settledEntry !== undefined ? { completedAt: toIso(settledEntry.settledAt) } : {}),
    ...(settledEntry !== undefined ? { usedTokens: settledEntry.usedTokens } : {}),
    ...(settledEntry !== undefined ? { totalCallCount: settledEntry.callCount } : {}),
    ...(outcome !== undefined ? { outcome } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
  }
}

/**
 * v2 workflow 实体的合并派生视图：事件 fold 供骨架（ask 步骤行）与终局，注册/
 * 终态条目供 scriptName/slug/reason 词表与统计摘要。
 *
 * 定界（run 域的 session 归属）：注册或终态条目缺席 = 该 run 非本会话实体
 * （workflow-state 目录按 cwd 共享，其他会话的 run 只存在于 run journal——不进派生视图）。
 */
export function projectV2Workflow(
  registered: WorkflowRecordRegisteredEntryData | undefined,
  settledEntry: WorkflowRecordSettledEntryData | undefined,
  fold: RunEventFoldCheckpoint | undefined,
): WorkflowRunRecord | null {
  if (registered === undefined && settledEntry === undefined) return null
  const runSettled = fold?.runSettled
  const status = resolveWorkflowStatus(fold, runSettled, settledEntry)
  // reason 词表收窄：core DoneReason ⊃ shared WorkflowDoneReason（core 另含
  // invalid_args 等扩展值，shared 信号侧不认——词表外按缺省归一，不硬透传）
  const reason =
    settledEntry?.reason !== undefined && isWorkflowDoneReason(settledEntry.reason)
      ? settledEntry.reason
      : undefined
  const identity = resolveWorkflowIdentity(registered, settledEntry!, fold)
  const settlement = resolveWorkflowSettlement(settledEntry, runSettled)
  return {
    ...identity,
    status,
    reason,
    agentCalls: fold !== undefined ? projectAskStepsToAgentCalls(fold) : [],
    ...settlement,
    // [可视化 U3，设计 §3.1-4] phases 折叠透出（last-wins 单行快照，消费位 = block
    // chips）+ run args 摘要（fold created 行透传）。fold 缺席（entry-only 降级派生视图）
    // 或无 phases 行不造键——缺省语义 = 旧派生视图无此字段。
    ...(fold !== undefined && fold.phases.size > 0 ? { phases: projectPhaseFolds(fold.phases) } : {}),
    ...(fold?.created?.argsSummary !== undefined ? { argsSummary: fold.created.argsSummary } : {}),
  }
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
 * undefined 长链是圈复杂度计数大户，主遍历函数保持平铺（与 resolveWorkflowOrigin
 * 同款取向）。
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
