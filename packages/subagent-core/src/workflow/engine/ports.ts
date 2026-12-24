/**
 * workflow 引擎宿主端口面（六边形端口集合，B4 G4-1 冻结契约）。
 *
 * 领域与引擎核心零宿主依赖；模型目录/凭据校验、子代理派发、effect 注册表执行、
 * pending 登记/注销、终局通知投递、frontier 释放事实查询与 workspace 都经本端口注入。
 * 宿主适配（pi extension）与测试 fake 同形兑现；端口方法失败以 throw 表达，引擎
 * 按操作面错误码映射（resolveModel 不可用 throw WorkflowOpError("model_unavailable")）。
 *
 * pending 注销 reason 词表（与 extension-protocol pending:unregister 映射对齐）：
 * "interrupted"（stop / shutdown / tree / 崩溃收编）、"completed"、"failed"、"cancelled"。
 */

import type {
  ModelSelection,
  SpillRef,
  StepKind,
  StepOutcomeEnvelope,
  TokenCounters,
} from "../domain/types.ts";

/** agent() 步骤入参（清理后传入宿主派发端口；model 可选择对象或 "provider/modelId" 字符串）。 */
export interface AgentStepOpts { // oe-exempt:20261221:framework:B4 引擎宿主端口契约（端口先立，宿主 adapter 与测试 fake 双实现）
  prompt: string;
  name: string;
  agent?: string;
  schema?: unknown;
  model?: ModelSelection | string;
  thinkingLevel?: string;
}

/** 单步 agent 派发请求（生效模型由引擎固化在 step.started，派发链不再读 run 级覆盖）。 */
export interface AgentDispatchInput { // oe-exempt:20261221:framework:B4 引擎宿主端口契约（端口先立，宿主 adapter 与测试 fake 双实现）
  runId: string;
  stepIndex: number;
  attempt: number;
  opts: AgentStepOpts;
  model: ModelSelection;
  signal: AbortSignal;
}

/** 单步 agent 派发结果（信封 + 可选 subagentId / 原始 token 计数）。 */
export interface AgentDispatchResult { // oe-exempt:20261221:framework:B4 引擎宿主端口契约（端口先立，宿主 adapter 与测试 fake 双实现）
  envelope: StepOutcomeEnvelope;
  subagentId?: string;
  usage?: TokenCounters;
}

/** 终局通知投递入参（notifyId 幂等键 = wf-done:<runId>；投递位不在 run log）。 */
export interface SettlementDeliveryInput { // oe-exempt:20261221:framework:B4 引擎宿主端口契约（端口先立，宿主 adapter 与测试 fake 双实现）
  runId: string;
  mainSessionId: string;
  workflowName: string;
  outcome: "completed" | "failed" | "cancelled";
  notifyId: string;
  result?: unknown;
  resultSpill?: SpillRef;
  error?: string;
}

/** workflow 引擎宿主端口集合（唯一实现面 = extension 装配；测试以内存 fake 兑现）。 */
export interface WorkflowPorts { // oe-exempt:20261221:framework:B4 引擎宿主端口集合（端口先立，宿主 adapter 与测试 fake 双实现）
  /** 模型解析（档位展开 + canonical + 目录/凭据校验）；不可用 throw WorkflowOpError("model_unavailable")。 */
  resolveModel(input: { selection?: ModelSelection }): ModelSelection;
  /** 派发单步 agent 子代理；失败以信封表达（throw 由引擎按 dispatch 失败兜底）。 */
  dispatchAgent(input: AgentDispatchInput): Promise<AgentDispatchResult>;
  /** effect 名称是否在宿主 effect 注册表中（未知 effect 在 step.started 前拒绝）。 */
  hasEffect(name: string): boolean;
  /** 执行 effect 步骤（idempotencyKey = runId:stepIndex；handler 失败以信封表达）。 */
  runEffect(input: {
    name: string;
    input: unknown;
    idempotencyKey: string;
    runId: string;
    stepIndex: number;
    attempt: number;
    workspace: string;
    signal: AbortSignal;
  }): Promise<StepOutcomeEnvelope>;
  /** 登记 running pending 债权（resume 登记申报 resumed:true）。 */
  registerPending(input: { id: string; name: string; resumed?: boolean }): void;
  /** 注销 pending（reason ∈ interrupted | completed | failed | cancelled）。 */
  unregisterPending(id: string, reason: string): void;
  /** 终局通知投递（首投 + 补投；返回 false 不抛，交对账边沿重试）。 */
  deliverSettlement(input: SettlementDeliveryInput): boolean;
  /** frontier 前一代子代理 / effect 是否已释放（查询失败按未释放 fail-closed）。 */
  areFrontierStepsReleased(input: {
    runId: string;
    steps: ReadonlyArray<{ stepIndex: number; kind: StepKind; name: string; attempt: number }>;
  }): boolean | Promise<boolean>;
  /** 宿主 workspace（$CTX.workspace 缺省来源）。 */
  workspace(): string;
  /** 诊断日志（引擎事件留痕；不接权威 run log）。 */
  log?(level: "info" | "warn" | "error", message: string, data?: unknown): void;
}
