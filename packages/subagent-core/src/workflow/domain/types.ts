

import type {
  ExecutionOwner,
  InterruptReason,
  ModelSelection,
  RunStatus,
  SpillRef,
  StepKind,
  StepOutcomeEnvelope,
  StepStatus,
  TokenCounters,
  WorkflowDispatchFrame,
  WorkflowOpErrorCode,
  WorkflowOpErrorReason,
  WorkflowRunSpec,
} from "@zhushanwen/extension-protocol/workflow-contract";


export {
  RUN_STATUSES,
  TERMINAL_RUN_STATUSES,
  STEP_KINDS,
  STEP_STATUSES,
  STEP_SETTLED_OUTCOMES,
  INTERRUPT_REASONS,
} from "@zhushanwen/extension-protocol/workflow-contract";
export type {
  RunStatus,
  TerminalRunStatus,
  RunSettledOutcome,
  StepKind,
  StepStatus,
  StepSettledOutcome,
  InterruptReason,
  ModelSelection,
  ExecutionOwner,
  OwnerAlive,
  TokenCounters,
  SpillRef,
  StepOutcomeEnvelope,
  WorkflowDispatchFrame,
  WorkflowStaticDag,
  WorkflowRunSpec,
} from "@zhushanwen/extension-protocol/workflow-contract";


export type OwnerLiveness = "alive" | "dead" | "unknown";


export interface Step { // oe-exempt:20261221:framework:B1 跨层契约类型（单实现常态）
  stepIndex: number;
  kind: StepKind;
  attempt: number;
  name: string;
  phase?: string;
  inputHash: string;
  status: StepStatus;
  startedAt: number;
  settledAt?: number;
  
  model: ModelSelection;
  
  subagentId?: string;
  result?: StepOutcomeEnvelope;
  spill?: SpillRef;
  usage?: TokenCounters;
  /** @type {number[]} */
  causedBy?: number[];
  /** worker 栈帧捕获的脚本坐标链（内→外；静态蓝图挂接唯一事实源；老事件无此字段）。 */
  dispatchChain?: WorkflowDispatchFrame[];
}


export interface WorkflowRun { // oe-exempt:20261221:framework:B1 跨层契约类型（单实现常态）
  runId: string;
  mainSessionId: string;
  spec: WorkflowRunSpec;
  status: RunStatus;
  owner?: ExecutionOwner;
  
  modelOverride?: ModelSelection;
  
  interruptedReason?: InterruptReason;
  
  steps: Step[];
  result?: unknown;
  resultSpill?: SpillRef;
  
  error?: string;
  
  seq: number;
  
  lastEventTs: number;
}


export interface RunOpDecision { // oe-exempt:20261221:framework:B1 跨层契约类型（单实现常态）
  allowed: boolean;
  code?: WorkflowOpErrorCode;
  reason?: WorkflowOpErrorReason;
}


export interface RunOps { // oe-exempt:20261221:framework:B1 跨层契约类型（单实现常态）
  stop: RunOpDecision;
  discard: RunOpDecision;
  resume: RunOpDecision;
  setModel: RunOpDecision;
}


export type ResumabilityResult =
  | { resumable: true }
  | { resumable: false; code: WorkflowOpErrorCode; reason?: WorkflowOpErrorReason };
