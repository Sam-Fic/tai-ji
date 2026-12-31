/**
 * workflow 域重做（next）运行契约 SSOT：run 派生视图、事件 / 命令 DTO、错误码与原因词表。
 *
 * 为什么驻留本包（已发布的契约包）：run 派生视图（WorkflowRunView）与控制面命令 DTO 是
 * runtime 只读投影、控制面薄转发与 renderer 新 store / overlay 三侧的单一权威形状（形状
 * 分叉 = 投影多字段或少字段，消费方静默读空）；操作错误码闭集与 detail.reason 词表由 core
 * 应用边界产出、宿主扩展与 UI 消费。这些类型同时出现在 npm 发布包的公共类型面
 * （@zhushanwen/subagent-core 的 `./workflow` 子入口重导出）——发布包 d.ts 不得重导出私有
 * 包（@taiji/shared）类型（npm 消费方 tsc 解析必报 Cannot find module），故契约唯一落点
 * 必须是已发布包；私有包 @taiji/shared/workflow-next 只做转发桶。
 *
 * 字段面纪律（设计 SSOT docs/architecture/workflow-domain-redesign.md §8）：只含 §8.1
 * 存储字段与 §8.2 派生字段。§8.3 已删字段（lifecycle/outcome 双字段、partially_succeeded、
 * event.v、logs/logsTruncated、settlement 副本、interruptCause、host、memberSubagentId、
 * reuse/callSiteId/displayScriptPath/declaredPhases/executionId 等）不得回加；不设任何
 * 硬截断常量（D10/I9：不设条数 / 字符上限，大结果经 spill 无损外置）。
 *
 * 纯类型 / 常量，零依赖（零 node 内置 import、零 workspace 依赖），renderer 可整包 import。
 */

// ── run / step 词表 ──────────────────────────────────────────────────────────

/** run 状态词表（单一状态字段五值；不拆 lifecycle + outcome）。 */
export const RUN_STATUSES = ['running', 'interrupted', 'completed', 'failed', 'cancelled'] as const
export type RunStatus = (typeof RUN_STATUSES)[number]

/** 终态子集（终态吸收：无任何出边）。 */
export const TERMINAL_RUN_STATUSES = ['completed', 'failed', 'cancelled'] as const
export type TerminalRunStatus = (typeof TERMINAL_RUN_STATUSES)[number]

/** run.settled 的 outcome 选择器（与终态词同值；interrupted 只允许 cancelled）。 */
export type RunSettledOutcome = TerminalRunStatus

/** step 两种 kind：agent（agent() 子代理调用）/ effect（effect(name, input) 宿主 effect 注册表执行）。 */
export const STEP_KINDS = ['agent', 'effect'] as const
export type StepKind = (typeof STEP_KINDS)[number]

/** step 状态五值；step.settled 的 outcome 仅 done | failed（cancelled 只由 run.settled 收敛产生）。 */
export const STEP_STATUSES = ['running', 'interrupted', 'done', 'failed', 'cancelled'] as const
export type StepStatus = (typeof STEP_STATUSES)[number]

/** step.settled 的 outcome 子集。 */
export const STEP_SETTLED_OUTCOMES = ['done', 'failed'] as const
export type StepSettledOutcome = (typeof STEP_SETTLED_OUTCOMES)[number]

/** 中断原因稳定 token（run.interrupted.reason / 视图 interruptedReason）。 */
export const INTERRUPT_REASONS = ['user_stop', 'shutdown', 'tree', 'owner_process_exited'] as const
export type InterruptReason = (typeof INTERRUPT_REASONS)[number]

// ── 值对象 ──────────────────────────────────────────────────────────────────

/** 模型选择（不拆 / 不拼字符串、不嵌套；thinkingLevel 用 string 承接宿主档位词表）。 */
export interface ModelSelection { // oe-exempt:20261221:framework:B1 跨层契约类型（单实现常态）
  provider: string
  modelId: string
  thinkingLevel?: string
}

/** 执行归属（只 running 有 owner；interrupted / 终态清空）。 */
export interface ExecutionOwner { // oe-exempt:20261221:framework:B1 跨层契约类型（单实现常态）
  pid: number
  /** 进程启动时刻（秒）；缺失 = 无法证明 owner 已死（活性判定 fail-closed → unknown）。 */
  pidStartTimeSec?: number
}

/** owner 活性展示三态（派生，不落盘）；'unknown' = 无法证明 owner 已死（fail-closed）。 */
export type OwnerAlive = true | false | 'unknown'

/** 每步落定的原始 token 计数（只存最细粒度原始计数；totalTokens / cost / run 级合计均派生）。 */
export interface TokenCounters { // oe-exempt:20261221:framework:B1 跨层契约类型（单实现常态）
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
}

/** 大结果溢出指针（ref 相对 artifacts 目录；sha256 内联在事件里，无旁文件）。 */
export interface SpillRef { // oe-exempt:20261221:framework:B1 跨层契约类型（单实现常态）
  ref: string
  sha256: string
}

/** step 结果信封（失败信息只此一处，Step 不另设 error 字段）。 */
export type StepOutcomeEnvelope<T = unknown> =
  | { ok: true; value: T; rawText: string }
  | { ok: false; error: { code: string; message: string } }

// ── 错误词表（core 应用边界产出，扩展 / runtime / renderer 同源消费） ─────────

/** 操作错误码闭集（10 码；细分原因走 detail.reason，不扩码）。 */
export const WORKFLOW_OP_ERROR_CODES = [ // oe-exempt:20261221:wip:B1 契约先行，core 应用边界 B2/B4 消费
  'invalid_params',
  'invalid_script',
  'not_found',
  'already_terminal',
  'run_already_running',
  'not_interrupted',
  'replay_unavailable',
  'model_unavailable',
  'corrupt_run_log',
  'lock_held',
] as const
export type WorkflowOpErrorCode = (typeof WORKFLOW_OP_ERROR_CODES)[number]

/** detail.reason 词表（设计 §7 常用取值；按需扩展，不扩 code）。 */
export const WORKFLOW_OP_ERROR_REASONS = [ // oe-exempt:20261221:wip:B1 契约先行，core 应用边界 B2/B4 消费
  'owner_alive',
  'owner_unknown',
  'frontier_active',
  'replay_mismatch',
  'args_invalid',
  'meta_invalid',
  'static_check_failed',
  'model_unavailable',
  'already_settled',
  'wrong_status',
] as const
export type WorkflowOpErrorReason = (typeof WORKFLOW_OP_ERROR_REASONS)[number]

/** 操作错误细分原因承载位（不为此扩 code）。 */
export interface WorkflowOpErrorDetail { // oe-exempt:20261221:framework:B1 跨层契约类型（单实现常态）
  reason?: WorkflowOpErrorReason
}

/** 操作错误 wire 形状（与 core 的 WorkflowOpError 同形；表外转移在应用边界统一映射成此形）。 */
export interface WorkflowOpErrorPayload { // oe-exempt:20261221:framework:B1 跨层契约类型（单实现常态）
  code: WorkflowOpErrorCode
  message: string
  detail?: WorkflowOpErrorDetail
}

// ── run 派生视图 ─────────────────────────────────────────────────────────────

/** 运行规格（首帧冻结的不可变输入；resume 只认它）。 */
export interface WorkflowRunSpec { // oe-exempt:20261221:framework:B1 跨层契约类型（单实现常态）
  scriptSource: string
  args: Record<string, unknown>
  workspace: string
  initialModel?: ModelSelection
}

/** 步骤视图（Step 存储字段 + 步级派生字段）。 */

// ── 静态 DAG 蓝图（scriptSource 一次性解析产物，随 WorkflowRunView.dag 下发）──

/** 未标注 phase 的调用点落入的缺省分区名（分区清单恒不含它；老 run 名称匹配兼容桶）。 */
export const WORKFLOW_DAG_DEFAULT_PHASE = 'default'

/** 模板名变量段合成标记（字面 U+2026 省略号；解析器产出与展示层剥段共用，禁止两侧手抄第二份）。 */
export const WORKFLOW_DAG_VAR_MARKER = '${…}'

export type WorkflowDagNodeKind = 'agent' | 'effect' | 'runtime'

export type WorkflowDagPhaseCertainty = 'single' | 'multi' | 'dynamic' | 'unphase'

export interface WorkflowDispatchFrame { // oe-exempt:20261230:framework:跨层契约类型（worker 栈帧坐标，dispatchChain 单源形状）
  /** 脚本相对行号（1-based，与 acorn loc.line 同基）。 */
  line: number
  /** 脚本相对列号（1-based，callee 起始列 = acorn col0 + 1）。 */
  column: number
}

export interface WorkflowDagNode { // oe-exempt:20261230:framework:跨层契约类型（静态蓝图节点，core 解析器为定义源，单实现常态）
  /** 节点 id（`agent-L<行>-C<列>` / `effect-L<行>-C<列>`；'runtime' 派生节点 = `rt-L<行>-C<列>`）。 */
  id: string
  kind: WorkflowDagNodeKind
  /** 模板名（字面段原样 + `${…}` 变量段；非静态表达式整段 `*`）——老 run 名称匹配。 */
  templateName: string
  /** 实例匹配正则源（锚定 `^…$`；new RegExp 可编译）——老 run 名称匹配。 */
  matchPattern: string
  /** legacy 展示桶：single 时 = 唯一可达 phase；其余态落缺省分区名。 */
  phase: string
  /** 调用点行号（1-based，与 dispatchChain 帧同基）。 */
  line: number
  /** 调用点列号（1-based，与 dispatchChain 帧同基）。 */
  col?: number
  /** 显示名（名字表达式源文本形态：字面量去引号、模板保留原文）。 */
  label?: string
  phaseCertainty?: WorkflowDagPhaseCertainty
  /** 静态可达 phase 字面量集合（按分区序）。 */
  possiblePhases?: string[]
}

export type WorkflowDagEdgeKind = 'sequence' | 'conditional' | 'dataflow'

export interface WorkflowDagEdge { // oe-exempt:20261230:framework:跨层契约类型（静态蓝图边，宁缺勿错口径）
  id: string
  from: string
  to: string
  kind: WorkflowDagEdgeKind
  /** 条件边触发谓词原文（kind='conditional' 时携带）。 */
  predicate?: string
}

export interface WorkflowDagPhase { // oe-exempt:20261230:framework:跨层契约类型（静态分区声明）
  name: string
  order: number
}

/** scriptSource 的静态蓝图（纯 JSON 可序列化；`WorkflowRunView.dag` 载荷，core 解析器为定义源）。 */
export interface WorkflowStaticDag { // oe-exempt:20261230:framework:跨层契约类型（静态蓝图单源，core 解析器 + renderer 布局双侧消费）
  nodes: WorkflowDagNode[]
  edges: WorkflowDagEdge[]
  phases: WorkflowDagPhase[]
  /** parallel() 直呼实参子树内调用点节点 id 的分组（语法事实，与 phase 无关）。 */
  parallelGroups: string[][]
}


export interface WorkflowStepView { // oe-exempt:20261221:framework:B1 跨层契约类型（单实现常态）
  stepIndex: number
  kind: StepKind
  attempt: number
  name: string
  phase?: string
  inputHash: string
  status: StepStatus
  startedAt: number
  settledAt?: number
  model: ModelSelection
  subagentId?: string
  result?: StepOutcomeEnvelope
  spill?: SpillRef
  usage?: TokenCounters
  /** @type {number[]} */
  causedBy?: number[]
  /** worker 栈帧捕获的脚本相对坐标链（内→外；静态蓝图挂接唯一事实源；老日志无此字段）。 */
  dispatchChain?: WorkflowDispatchFrame[]
  /** 派生（§8.2）：settledAt − startedAt（未落定缺省）。 */
  durationMs?: number
  /** 派生（§8.2）：input + output + (cacheRead?) + (cacheWrite?)（无 usage 缺省）。 */
  totalTokens?: number
  /** 派生（§8.2）：模型定价 × 原始计数（无 usage / 无定价缺省）。 */
  cost?: number
}

/** 单个变更操作的裁决（allowed=false 时带拒绝 code 与 detail.reason）。 */
export interface WorkflowOpDecision { // oe-exempt:20261221:framework:B1 跨层契约类型（单实现常态）
  allowed: boolean
  code?: WorkflowOpErrorCode
  reason?: WorkflowOpErrorReason
}

/** 变更操作裁决集（只覆盖变更操作；status 是只读查询，不属 ops）。 */
export interface WorkflowRunOps { // oe-exempt:20261221:framework:B1 跨层契约类型（单实现常态）
  stop: WorkflowOpDecision
  discard: WorkflowOpDecision
  resume: WorkflowOpDecision
  setModel: WorkflowOpDecision
}

/** 可续判定结果（inspectResumability 单函数产出，随视图下发，消费方不自行推导）。 */
export type WorkflowResumability =
  | { resumable: true }
  | { resumable: false; code: WorkflowOpErrorCode; reason?: WorkflowOpErrorReason }

/**
 * 步骤键单源：`${stepIndex}:${attempt}`（resume 重派 attempt 变化即 key 变化）。
 * 实例归属视图（WorkflowInstanceAttribution）与 renderer 选中态共用同一键形态——
 * 键格式在契约单源，两侧禁自拼第二份。
 */
export function workflowStepKeyOf(step: Pick<WorkflowStepView, 'stepIndex' | 'attempt'>): string {
  return `${step.stepIndex}:${step.attempt}`
}

/**
 * 实例归属视图（runtime view-ready 投影：静态蓝图 × 运行实例的匹配只算一次，随
 * WorkflowRunView.instanceAttribution 下发，renderer 只消费不重算）。纯 JSON 可序列化
 * （wire 形态：Map 降为 Record/数组，步骤以 workflowStepKeyOf 键引用 view.steps）。
 */
export interface WorkflowInstanceAttribution { // oe-exempt:20261230:framework:跨层契约类型（实例归属 view-ready 投影，subagent-core instance-attribution 为定义源）
  /** nodeId → 挂接步骤键数组（workflowStepKeyOf 形态；stepIndex 升序——trace 步序）。 */
  byNode: Record<string, string[]>
  /** tier 0 未命中的运行时派生节点 + legacy 未匹配 phase 派生桶（首现序）。 */
  derivedNodes: WorkflowDagNode[]
  /** legacy 未匹配实例（事件流序；仅无 dispatchChain 的老 run 产生；hitCount/ambiguous 派生桶诊断面）。 */
  unmatched: Array<{ stepKey: string; hitCount: number; ambiguous: boolean }>
}

/** run 派生视图（runtime 只读投影 / 命令回执 / renderer 消费的统一形状）。 */
export interface WorkflowRunView { // oe-exempt:20261221:framework:B1 跨层契约类型（单实现常态）
  runId: string
  mainSessionId: string
  /** 派生：由持久化实体的 spec.scriptSource 解析 @pi-meta，解析失败回落 runId（view 不携带 scriptSource）。 */
  workflowName: string
  /** 对外视图 spec 剥离 scriptSource（脚本源码正文只留在持久化实体与 resume 内部，避免工具/RPC 全量下发膨胀上下文）。 */
  spec: Omit<WorkflowRunSpec, 'scriptSource'>
  /** spill 文件所在目录绝对路径（resultSpill.ref 为相对本目录的纯基名）。 */
  artifactsDir: string
  /** run log 绝对路径（终局诊断与手动定位入口）。 */
  runLogPath: string
  status: RunStatus
  owner?: ExecutionOwner
  /** 派生：owner 活性展示三态（无 owner 时按无主处理，由投影给出）。 */
  ownerAlive: OwnerAlive
  modelOverride?: ModelSelection
  interruptedReason?: InterruptReason
  steps: WorkflowStepView[]
  result?: unknown
  resultSpill?: SpillRef
  error?: string
  seq: number
  /** run.created 的 ts（elapsed 派生锚）。 */
  createdAt: number
  lastEventTs: number
  /** 派生：run.created.ts → lastEventTs（终态时 lastEventTs 即 run.settled 的 ts）。 */
  elapsed: number
  /** 派生：status ∈ 终态子集。 */
  terminal: boolean
  resumable: WorkflowResumability
  ops: WorkflowRunOps
  /** 派生：Σ 所有 step.settled.usage（含历史 attempt；由事件流重放累计，非扁平 steps 求和）。 */
  usageTotal: TokenCounters
  /** scriptSource 静态蓝图（解析失败/零节点/无 scriptSource 时缺席——视图回落列表的判据）。 */
  dag?: WorkflowStaticDag
  /**
   * 实例归属视图（view-ready 投影；dag 在场时恒携带，与 dag 同生命周期）。匹配语义
   * SSOT = subagent-core instance-attribution（tier0 dispatchChain 帧坐标精确挂接 +
   * legacy 两级名称匹配）；renderer 只消费本字段，禁止重算第二套匹配。
   */
  instanceAttribution?: WorkflowInstanceAttribution
}

// ── 领域事件 DTO（8 类；信封无格式版本字段 v，seq 从 1 严格 +1） ──────────────

export const WORKFLOW_EVENT_TYPES = [
  'run.created',
  'step.started',
  'step.bound',
  'step.settled',
  'model.overridden',
  'run.interrupted',
  'run.resumed',
  'run.settled',
] as const
export type WorkflowEventType = (typeof WORKFLOW_EVENT_TYPES)[number]

/** 事件信封公共头（无 v；seq 从 1 严格 +1）。 */
export interface WorkflowEventEnvelope { // oe-exempt:20261221:framework:B1 跨层契约类型（单实现常态）
  seq: number
  ts: number
}

/** 8 类领域事件判别联合（设计 §3.2 的 wire 形状 + step.bound 成员绑定事件）。 */
export type WorkflowEvent =
  | (WorkflowEventEnvelope & {
      type: 'run.created'
      runId: string
      mainSessionId: string
      owner: ExecutionOwner
      spec: WorkflowRunSpec
    })
  | (WorkflowEventEnvelope & {
      type: 'step.started'
      stepIndex: number
      kind: StepKind
      attempt: number
      name: string
      phase?: string
      inputHash: string
      model: ModelSelection
      /** @type {number[]} */
      causedBy?: number[]
      /** worker 栈帧捕获链（内→外；老日志无此字段）。 */
      dispatchChain?: WorkflowDispatchFrame[]
    })
  | (WorkflowEventEnvelope & {
      type: 'step.bound'
      stepIndex: number
      attempt: number
      subagentId: string
    })
  | (WorkflowEventEnvelope & {
      type: 'step.settled'
      stepIndex: number
      attempt: number
      outcome: StepSettledOutcome
      result?: StepOutcomeEnvelope
      spill?: SpillRef
      subagentId?: string
      usage?: TokenCounters
    })
  | (WorkflowEventEnvelope & { type: 'model.overridden'; model: ModelSelection })
  | (WorkflowEventEnvelope & { type: 'run.interrupted'; reason: InterruptReason })
  | (WorkflowEventEnvelope & { type: 'run.resumed'; owner: ExecutionOwner })
  | (WorkflowEventEnvelope & {
      type: 'run.settled'
      outcome: RunSettledOutcome
      result?: unknown
      resultSpill?: SpillRef
      error?: string
    })

// ── 命令 DTO（控制面变更操作；status / list 为只读查询） ─────────────────────

/** 变更操作词表（ops 四操作；与 WorkflowRunOps 的键集一一对应；protocol WorkflowActionVerb 复用本类型）。 */
export const WORKFLOW_RUN_ACTIONS = ['stop', 'discard', 'resume', 'setModel'] as const // oe-exempt:20261221:framework:变更操作词表单源（protocol WorkflowActionVerb / runtime control 消费）
export type WorkflowRunAction = (typeof WORKFLOW_RUN_ACTIONS)[number]

/**
 * 控制面变更命令结果回执（/workflows --__req 结果文件回执与 runtime control.action 同形）：
 * 成功 `{ ok: true }`（扩展侧文件回执可附带 view 字段，runtime 只消费 ok 判别）；失败带
 * `{ code, message }`，由 runtime 抛带 code 的 Error 经 WS error envelope 让 core API reject。
 */
export type WorkflowRunActionReply =
  | { ok: true }
  | { ok: false; error: { code: string; message: string } }

/** 统一读侧引用（Slice A）：只读引用 workflow run，不含实现细节。 */
export interface WorkflowRunRef {
  runId: string
  mainSessionId: string
}

/** 从 run 派生视图提取读侧引用（纯函数，不改实现）。 */
export function workflowRunRefOf(view: Pick<WorkflowRunView, 'runId' | 'mainSessionId'>): WorkflowRunRef {
  return { runId: view.runId, mainSessionId: view.mainSessionId }
}
