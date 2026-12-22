/**
 * 引擎宿主端口（workflow-redesign trunk，六边形端口面）。
 *
 * 领域核心零 IO；一切宿主能力（子代理派发、模型目录校验、pending 登记、通知投递）
 * 经本端口注入。pi 侧适配在 extensions/universal/subagent-workflow/src/workflow2/
 * engine-assembly.ts（委托 SubagentService.executeWorkflowAgent / delivery-port /
 * pending-notifications 协议）。
 */

import type { StepOutcomeEnvelope, UsageSummary, WorkflowRunEvent } from "../domain/types.ts";

/** 沙箱专属 7 字段步骤入参（与 Subagent 域 19 字段 AgentCallOpts 严格隔离，不共用类型）。 */
export interface AgentStepOpts { // oe-exempt:20261212:framework:沙箱↔宿主步骤入参端口契约（与 Subagent 域 19 字段 AgentCallOpts 严格隔离的独立类型面，禁止共用类型）
	prompt: string;
	name: string;
	agent?: string;
	model?: string;
	thinkingLevel?: string;
	schema?: Record<string, unknown>;
	/** 显式同名成员复用（仅 reuse: true 按 name 续接同 run 历史 memberSubagentId）。 */
	reuse?: boolean;
}

/** 派发结果（引擎组装 StepOutcomeEnvelope 的原料）。 */
export type StepDispatchResult = {
	ok: boolean;
	value?: unknown;
	rawText?: string;
	error?: { code: string; message: string };
	sessionId?: string;
	memberSubagentId?: string;
	sessionFile?: string;
	toolCallCount?: number;
	usage?: UsageSummary;
	durationMs: number;
}

/** 引擎宿主端口集合（pi 侧装配的唯一实现面；测试以内存 fake 兑现）。 */
export interface Workflow2EnginePorts { // oe-exempt:20261212:framework:引擎宿主端口集合（六边形端口面，pi 侧 adapter 与测试 fake 双实现即将接入）
	/**
	 * 派发单步子代理（origin: "workflow" 成员；宿主 adapter 委托
	 * SubagentService.executeWorkflowAgent）。失败以返回值表达（ok:false），
	 * 不 reject（单步失败不炸脚本契约的宿主半边）。
	 */
	dispatchStep(input: {
		runId: string;
		stepIndex: number;
		opts: AgentStepOpts;
		/**
		 * [model-tiers E13] run 级档位继承缺省（脚本 opts.thinkingLevel 缺席时的生效
		 * 值，run.created.thinkingLevel / model.overridden.thinkingLevel 折叠源）。
		 * 独立通道不进 opts：opts.thinkingLevel 位 = 派发链候选链的「调用参数显式档位」
		 * （最高位），预注入会让 run 级继承压过档位自带值（见 engine.dispatchViaPorts
		 * 注释）。合成序（脚本显式 > 档位自带 > 本字段）由宿主 adapter 承担。
		 */
		inheritThinkingLevel?: string;
		signal: AbortSignal;
	}): Promise<StepDispatchResult>;

	/** 模型目录校验（run 级初始模型 / resume 显式模型；非法 throw 含恢复指引）。 */
	assertModelAvailable(model: string | undefined): void;

	/** pending 登记（type: "workflow"；resumed 申报 resume 登记，[Batch C-6] 原键 reviveEpoch）。 */
	registerPending(input: { id: string; name: string; resumed?: boolean }): void;

	/** pending 注销（终局配对；进程内 emit + 权威 appendEntry 由 adapter 内聚）。 */
	unregisterPending(id: string, reason: string): void;

	/**
	 * 终局通知投递（adapter 走 delivery-port，notifyId 幂等键 = wf-done:<runId>）。
	 * 返回受理结果：true = 已交付（受理或幂等判重吞掉——通知已出站或此前已出站）；
	 * false = 未受理（投递拒绝 / 端口缺席），恢复交对账边沿（session_start /
	 * agent_settled / 切回）按同幂等键补投。
	 */
	deliverSettlement(input: {
		runId: string;
		workflowName: string;
		outcome: "done" | "partially_succeeded" | "failed" | "cancelled";
		content: string;
		details: Record<string, unknown>;
	}): boolean;

	/**
	 * 断点成员收敛事实查询（resume 校验期；宿主以成员绑定池 + 记录域活态回答，
	 * 引擎裁决）：返回仍在收敛中的名字子集。缺席端口 = 查询能力未装配（跳过核实，
	 * 派发期 inFlight 拒绝仍在）。
	 */
	findRunningMembers?(input: { runId: string; members: string[] }): Promise<string[]>;

	/**
	 * 运行日志提交事件端口（E30 唯一提交事件口，无轮询/无文件 watcher 的数据通道）：
	 * 引擎只在 writer.append 成功且 applyEvent 更新内存视图后调用，覆盖首帧 run.created、
	 * 活跃 appendAndSync 与非活跃 editRunLog（resume 临界区同形提交点一并覆盖）；订阅方
	 * 时序 = 先订阅目标 run → 再 engine.statusView 事实读 → 订阅与读取之间到达的事件按
	 * event.seq 排队去重（取 seq 较新的 view）。订阅器异常仅记日志，不反向改变执行。
	 */
	onRunLogEvent?(input: {
		mainSessionId: string;
		runId: string;
		runLogPath: string;
		event: WorkflowRunEvent;
		view: WorkflowRunViewAlias;
	}): void;

	/** 宿主 workspace（$CTX.workspace；缺省 process.cwd()）。 */
	workspace: string;

	/** 诊断日志（引擎事件留痕；adapter 接 extension-logger）。 */
	log?(level: "info" | "warn" | "error", message: string, data?: unknown): void;
}

/** workflow_control status 的 run 摘要行。 */
export type RunSummaryRow = {
	runId: string;
	name: string;
	lifecycle: string;
	outcome?: string;
	scriptOutcomeTag?: string;
	elapsedMs: number;
	usage: { input: number; output: number; totalTokens: number };
	runLogPath: string;
}

/** status（带 runId）的步骤明细行（api.md：stepIndex / status / name / model / duration / tokens / error）。 */
export type StepDetailRow = {
	stepIndex: number;
	status: string;
	name: string;
	model?: string;
	durationMs?: number;
	tokens?: number;
	error?: string;
}

/** 折叠视图的类型别名（对外语义名；视图本体 = domain WorkflowRun）。 */
export type WorkflowRunViewAlias = import("../domain/types.ts").WorkflowRun;

/** 从派发结果组装统一信封（成功/失败恒信封，不抛异常）。 */
export function envelopeOfDispatch(result: StepDispatchResult): StepOutcomeEnvelope {
  const shared = {
    ...(result.sessionId !== undefined ? { sessionId: result.sessionId } : {}),
    ...(result.memberSubagentId !== undefined ? { memberSubagentId: result.memberSubagentId } : {}),
    ...(result.sessionFile !== undefined ? { sessionFile: result.sessionFile } : {}),
    ...(result.toolCallCount !== undefined ? { toolCallCount: result.toolCallCount } : {}),
    ...(result.usage !== undefined ? { usage: result.usage } : {}),
    durationMs: result.durationMs,
  };
  if (result.ok) {
    return {
      ok: true,
      value: result.value,
      rawText: result.rawText ?? "",
      ...shared,
    };
  }
  return {
    ok: false,
    error: result.error ?? { code: "unknown", message: "step dispatch failed without error detail" },
    ...shared,
  };
}
