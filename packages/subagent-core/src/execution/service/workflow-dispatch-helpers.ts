/**
 * workflow 域派发 helper（自 workflow-dispatch.ts 抽出：纯映射与盖章单点，无本文件
 * 外的编排依赖）。消费方 = workflow-dispatch.ts（executeWorkflowAgent 专用，M3 语义
 * 逐项复刻）。
 */
import type { AgentResult as WorkflowAgentResult, AgentCallOpts } from "../../shared/agent-call-types.ts";
import { SLUG_MAX_LENGTH } from "../../shared/run-vocabulary.ts";
import type { ModelInfo } from "../assembly/model-resolver.ts";
import type { ExecuteOptions } from "../assembly/types.ts";
import type { SubagentState } from "../domain/subagent-model.ts";
import { joinEngineModelRef } from "../engine/model-validation.ts";
import type { AgentOutcome } from "../engine/types.ts";

// ── [H2 W2] workflow 域派发 helper（executeWorkflowAgent 专用，M3 语义逐项复刻）──

/** SubagentState 去只读视图（盖章写侧的局部合法形态；本文件两处盖章点共用）。 */
export type MutableStampRecord = { -readonly [K in keyof SubagentState]: SubagentState[K] };

/**
 * [subagent-model-switch §6.6] record.model / thinkingLevel 盖章（复活重新盖章与
 * taskSpec 二次咨询重盖章共用单点——「本回合启动前最后取值点定值，启动后不变」）。
 * 解析产物缺席（用户未指定且无任何候选，引擎走自身缺省解析）时保留原盖章——防误清
 * 历史事实（R4/D6-② 条件留空语义的同款取舍）。落盘侧：终态写侧 identityBindingPayload
 * 落 model/thinkingLevel 内存现值，盖章后随终态收尾自然持久化。
 */
export function restampRecordModel(
  record: SubagentState,
  resolved: { model: ModelInfo | undefined; thinkingLevel: string | undefined },
): void {
  if (resolved.model === undefined) return;
  const mutable = record as MutableStampRecord;
  mutable.model = joinEngineModelRef(resolved.model);
  mutable.thinkingLevel = resolved.thinkingLevel;
}

/**
 * AgentOutcome → workflow SubagentResult 直映射（SAR outcomeToRunnerResult 的 service
 * 侧等价物）：保留 usage/sessionFile/worktreePath/failureKind 等引擎层字段——
 * outcomeToAgentResult（execution SubagentResult）不含这些字段，经它中转会丢 workflow
 * 消费方（usage 进预算、sessionFile/worktreePath 进 returnMeta、failureKind 进
 * 失败分诊）依赖的字段。
 */
export function outcomeToWorkflowResult(outcome: AgentOutcome, subagentId: string | undefined): WorkflowAgentResult {
  return {
    content: outcome.content,
    ...(outcome.failureKind !== undefined ? { failureKind: outcome.failureKind } : {}),
    // [subagent-observability §3.3.8] 失败分类透传（AgentOutcome.failure → call.result
    // → run 终局成员交付结算 failedMembers[].cause 点拼数据源）。
    ...(outcome.failure !== undefined ? { failure: outcome.failure } : {}),
    parsedOutput: outcome.parsedOutput,
    usage: outcome.usage,
    durationMs: outcome.durationMs,
    error: outcome.error,
    sessionId: outcome.sessionId,
    sessionFile: outcome.sessionFile,
    // [conformance MF-6] 子代理 id 透传（运行日志 step 事件 memberSubagentId 数据源）。
    ...(subagentId !== undefined ? { subagentId } : {}),
    worktreePath: outcome.worktreePath,
    // [D5 诊断引用登记] 失败伴随的 stderr tee 路径透传（引擎终态应答 → call.result
    // → dispatchAgentSettled 载荷；上报判据见 AgentOutcome.stderrTeePath 注释）。
    ...(outcome.stderrTeePath !== undefined ? { stderrTeePath: outcome.stderrTeePath } : {}),
    // [subagent-observability §3.3.3] 回合结束停因引擎原值透传（call.result → 成员回合落定
    // lastTurn.engineStopReason 数据源，与 one-shot 域同源）。
    ...(outcome.engineStopReason !== undefined ? { engineStopReason: outcome.engineStopReason } : {}),
    ...(outcome.retryAttempts !== undefined ? { retryAttempts: outcome.retryAttempts } : {}),
    // [subagent-observability §3.3.1/§3.3.8 P6] 接管三态透传（call.result → run 终局
    // 成员交付结算：被接管成员判 cancelled + dispatchAgentSettled 跳过事件写入 → resume 落重派集）。
    ...(outcome.promptDisposition !== undefined ? { promptDisposition: outcome.promptDisposition } : {}),
    toolCalls: outcome.toolCalls,
  };
}

/**
 * AgentCallOpts → ExecuteOptions 的最小正向映射（子代理创建 + identity 解析消费方；
 * host-task-spec.executeOptionsToEngineTaskSpec 的逆映射）。slug 推导 = 唯一规则
 * （description ?? agent ?? "unknown"，超长按 SLUG_MAX_LENGTH 截断；原 pump
 * dispatchAgentCall trace 命名同源规则随 [H2 W3] 删除）。returnMeta/scene 等
 * worker 层/引擎层独有字段不入子代理
 * 消费方（taskSpec 装配走 opts 原样直传，不经本映射）。
 */
/**
 * 字段存在性映射（条件 spread 的查表化承载）：value 非 undefined 时经 project 产出
 * 键值片段，否则空对象——语义等价 `...(x !== undefined ? { key: x } : {})`（仅查
 * undefined，falsy 值照常透传），把逐字段条件分支的复杂度堆叠收敛到单点。
 */
export function present<T>(
  value: T | undefined,
  project: (value: T) => Partial<ExecuteOptions>,
): Partial<ExecuteOptions> {
  return value === undefined ? {} : project(value);
}

/** prompt 卫生判定（非字符串 / 空串 / 纯空白 → true）。派发前 fail-fast 的判据单点
 *  （2026-11-25 dev-merge-gates 事故加固：壳层 ask 类型标签失误曾派出空转 agent 回合）。 */
export function isDegeneratePrompt(prompt: unknown): boolean {
  return typeof prompt !== "string" || prompt.trim() === "";
}

/** 调用方标签（record slug / 报错归因同一口径：description ?? agent ?? unknown）。 */
export function agentLabelOf(opts: AgentCallOpts): string {
  return opts.description ?? opts.agent ?? "unknown";
}

export function workflowCallToExecuteOptions(opts: AgentCallOpts): ExecuteOptions {
  const agentName = agentLabelOf(opts);
  const slug = agentName.length > SLUG_MAX_LENGTH ? agentName.slice(0, SLUG_MAX_LENGTH) : agentName;
  return {
    task: opts.prompt,
    slug,
    ...present(opts.agent, (agent) => ({ agent })),
    ...present(opts.model, (model) => ({ model })),
    ...present(opts.thinkingLevel, (thinkingLevel) => ({ thinkingLevel })),
    ...present(opts.skillPath, (skillPath) => ({ skillPath })),
    ...present(opts.appendSystemPrompt, (appendSystemPrompt) => ({ appendSystemPrompt })),
    ...present(opts.schema, (schema) => ({ schema })),
    ...present(opts.maxTurns, (maxTurns) => ({ maxTurns })),
    ...present(opts.graceTurns, (graceTurns) => ({ graceTurns })),
    ...present(opts.fork, (fork) => ({ fork })),
    // forkSource → forkFromSessionFile：两 DTO 键名不同源的显式映射。
    ...present(opts.forkSource, (forkSource) => ({ forkFromSessionFile: forkSource })),
    ...present(opts.worktree, (worktree) => ({ worktree })),
    ...present(opts.cwd, (cwd) => ({ cwd })),
  };
}
