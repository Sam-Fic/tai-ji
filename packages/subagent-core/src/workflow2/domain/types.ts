/**
 * Workflow2 领域类型（workflow-redesign trunk）。
 *
 * 六边形分层最内圈：纯 TS 零 IO 零重依赖。本文件是 9 类事件词表与聚合根的唯一
 * 声明处（design.md「领域模型核心摘要」/ api.md「9 类领域事件契约」的代码单源）。
 *
 * 终局词表 WorkflowSettlementOutcome 与 packages/extension-protocol/src/contracts/workflow-result.ts
 * WorkflowResultProducerSchema 的 outcome 枚举同词（done / partially_succeeded /
 * failed / cancelled）——delivery-port.ts:682 强校验，写 succeeded 即
 * CompatContractViolation，禁止第二套词表。
 */

/** 终局词表（与 WorkflowResultContract 同词，零词表翻译）。 */
export const RUN_OUTCOMES = ["done", "partially_succeeded", "failed", "cancelled"] as const;
export type WorkflowSettlementOutcome = (typeof RUN_OUTCOMES)[number];

/** 持久生命周期三态（WORKFLOW_RUN_MACHINE 状态词表持久子集；init 是首事件前的瞬态）。 */
export const LIFECYCLE_STATES = ["running", "interrupted", "terminal"] as const;
export type LifecycleState = (typeof LIFECYCLE_STATES)[number];

/** 单步状态词表。 */
export type StepStatus = "running" | "done" | "failed" | "cancelled";

/** run.logged 级别词表。 */
export type RunLogLevel = "log" | "warn" | "error";

/** 单 run 诊断日志硬帽（api.md 内置运行期常量；超出落 1 条截断标记，写读两侧同源）。 */
export const MAX_RUN_LOG_EVENTS = 200;

/** 单条日志消息截断上限（api.md MAX_RUN_LOG_MESSAGE_CHARS）。 */
export const MAX_RUN_LOG_MESSAGE_CHARS = 2000;

/** 被动中断原因词表。 */
export const INTERRUPT_CAUSES = ["shutdown", "crash", "startup_sweep"] as const;
export type InterruptCause = (typeof INTERRUPT_CAUSES)[number];

/** 步骤用量摘要（与 pi AgentUsage 对齐的最小面）。 */
export type UsageSummary = {
	input: number;
	output: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: number;
	totalTokens: number;
}

/** 诊断日志条目（run.logged 的折叠形态；单 run 硬帽 200 条，见 MAX_RUN_LOG_EVENTS）。 */
export type RunLogEntry = {
	seq: number;
	ts: number;
	level: RunLogLevel;
	message: string;
	phaseOccurrenceIndex?: number;
	phase?: string;
	/** 截断标记条目（第 201 条起不再入流，仅此一条占位）。 */
	truncated?: boolean;
}

/** 步骤单次尝试的记录（聚合内实体）。 */
export type Step = {
	stepIndex: number;
	attempt: number;
	name: string;
	/** 发起时所在阶段实例（I5 强归属；发起前无 phase() 时缺省）。 */
	phaseOccurrenceIndex?: number;
	phase?: string;
	/** 主线程按 I10 三要素绑定的静态调用点序号（无静态对应不写）。 */
	callSiteId?: number;
	/** sha256(canonicalJson({ prompt, name, agent, schema, reuse }))——排除 model/thinkingLevel。 */
	inputHash: string;
	reuse: boolean;
	startedAt: number;
	/** 收敛时间（settled / 终局原子收敛补齐）。 */
	settledAt?: number;
	status: StepStatus;
	/** 值 = subagent 记录 id（sa-<uuid>）；字段名冻结（持久化契约，B0 白名单）——实体义 = subagent，子代理/member 实体词族已退役。 */
	memberSubagentId?: string;
	model?: string;
	thinkingLevel?: string;
	/** 落定结果（去 toolCalls 大数组；>128KB 走 spill，事件流只留 spillRef）。 */
	result?: StepOutcomeEnvelope;
	spillRef?: string;
	sessionFile?: string;
	toolCallCount?: number;
	usage?: UsageSummary;
	durationMs?: number;
	error?: string;
	/** 溢出结果完整性摘要（写侧随 spillRef 同事件落 journal；回放校验的权威判据）。 */
	spillSha256?: string;
}

/** 阶段实例（每次 phase.entered 生成独立实例，杜绝跨阶段窜列与多轮混叠）。 */
export type PhaseOccurrence = {
	occurrenceIndex: number;
	phase: string;
	enteredAt: number;
	/** 归属本实例的 stepIndex 列表（升序，I5 强归属）。 */
	stepIndices: number[];
}

/** run.created 载荷（首事件冻结的运行规格）。 */
export type WorkflowRunSpec = {
	runId: string;
	mainSessionId: string;
	workflowName: string;
	slug?: string;
	/** 纯展示路径，绝不作加载锚（I3：加载只认首事件 scriptSource）。 */
	displayScriptPath: string;
	/** 完整单文件可执行源码快照（首事件冻结，不可变）。 */
	scriptSource: string;
	/** @pi-meta phases（浮层待进入阶段占位）。 */
	declaredPhases?: string[];
	args: Record<string, unknown>;
	model?: string;
	thinkingLevel?: string;
}

/** 沙箱步骤统一信封：成功恒 ok:true，失败恒 ok:false——单步失败不抛异常炸脚本。 */
export type StepOutcomeEnvelope<T = unknown> =
	| {
			ok: true;
			value: T;
			rawText: string;
			sessionId?: string;
			memberSubagentId?: string;
			sessionFile?: string;
			toolCallCount?: number;
			usage?: UsageSummary;
			durationMs: number;
	  }
	| {
			ok: false;
			error: { code: string; message: string };
			sessionId?: string;
			memberSubagentId?: string;
			sessionFile?: string;
			toolCallCount?: number;
			usage?: UsageSummary;
			durationMs: number;
	  };

// ── 9 类领域事件（统一信封 { v: 1, seq, ts, type, ... }；seq 从 1 起严格 +1）────

/** 事件信封公共头。 */
export type WorkflowEventBase = {
	/** 格式版本（信封 v: 1；旧 .record.jsonl 一刀切拒读）。 */
	v: 1;
	seq: number;
	ts: number;
	type: WorkflowEventType;
}

export type WorkflowEventType =
	| "run.created"
	| "phase.entered"
	| "step.started"
	| "step.settled"
	| "run.logged"
	| "model.overridden"
	| "run.interrupted"
	| "run.resumed"
	| "run.settled";

/** 9 类事件判别联合（api.md「9 类领域事件契约」的代码单源）。 */
export type WorkflowRunEvent = WorkflowEventBase &
	(
		| ({ type: "run.created"; /** 创建宿主标记（`pid-<pid>`；跨进程写门归属判活的磁盘事实）。 */ host?: string } & WorkflowRunSpec)
		| { type: "phase.entered"; occurrenceIndex: number; phase: string }
		| {
				type: "step.started";
				stepIndex: number;
				attempt: number;
				name: string;
				phaseOccurrenceIndex?: number;
				phase?: string;
				callSiteId?: number;
				inputHash: string;
				reuse: boolean;
				memberSubagentId?: string;
				model?: string;
				thinkingLevel?: string;
		  }
		| {
				type: "step.settled";
				stepIndex: number;
				attempt: number;
				outcome: Exclude<StepStatus, "running">;
				/** 严禁含 toolCalls 大数组（I8；>128KB 溢出 artifacts/ 留 spillRef）。 */
				result?: StepOutcomeEnvelope;
				spillRef?: string;
				/** spillRef 指向内容的 sha256（journal 内摘要 = 回放校验权威判据）。 */
				spillSha256?: string;
				memberSubagentId?: string;
				sessionFile?: string;
				toolCallCount?: number;
				usage?: UsageSummary;
				durationMs: number;
				error?: string;
		  }
		| {
				type: "run.logged";
				level: RunLogLevel;
				message: string;
				phaseOccurrenceIndex?: number;
				phase?: string;
				truncated?: boolean;
		  }
		| { type: "model.overridden"; provider: string; modelId: string; thinkingLevel?: string }
		| { type: "run.interrupted"; cause: InterruptCause; reason: string }
		| { type: "run.resumed"; host: string; replayCount: number; model?: string }
		| {
				type: "run.settled";
				outcome: WorkflowSettlementOutcome;
				result?: unknown;
				spillRef?: string;
				/** spillRef 指向内容的 sha256（journal 内摘要 = 回放校验权威判据）。 */
				spillSha256?: string;
				error?: string;
				/** 失败步骤明细（partially_succeeded / failed 附）。 */
				failedSteps?: Array<{ stepIndex: number; name: string; error?: string }>;
		  }
	);

/** run.settled 终局附加信息的折叠形态。 */
export type WorkflowRunSettlement = {
	outcome: WorkflowSettlementOutcome;
	settledAt: number;
	result?: unknown;
	spillRef?: string;
	/** journal 内摘要（回放校验权威判据；旁文件 .sha256 降级为诊断）。 */
	spillSha256?: string;
	error?: string;
	failedSteps?: Array<{ stepIndex: number; name: string; error?: string }>;
}

/** 聚合根 WorkflowRun（唯一承载运行规格、生命周期、结果与轨迹）。 */
export type WorkflowRun = {
	spec: WorkflowRunSpec;
	lifecycle: LifecycleState;
	outcome?: WorkflowSettlementOutcome;
	settlement?: WorkflowRunSettlement;
	interruptCause?: InterruptCause;
	interruptReason?: string;
	/** 归属宿主标记（`pid-<pid>`；最后一条 run.created / run.resumed 的 host，折叠产物）。 */
	host?: string;
	/** 后写覆盖前写的整 run 模型覆盖（running / interrupted 态均可写）。 */
	modelOverride?: { provider: string; modelId: string; thinkingLevel?: string };
	phaseOccurrences: PhaseOccurrence[];
	/** 步骤集合（键 = stepIndex，单调 0,1,2...）。 */
	steps: Map<number, Step>;
	/** 诊断日志（单 run 硬帽 200 条 + 截断标记）。 */
	logs: RunLogEntry[];
	/** 日志是否已触发截断标记。 */
	logsTruncated: boolean;
	usageTotal: UsageSummary;
	/** 已折叠的最高 seq（严格 +1 校验锚）。 */
	seq: number;
	lastEventTs: number;
}

/** 事件流损坏错误（中段损坏 / seq 断档 / 首事件缺失；code 恒 stream_corrupted）。 */
export class JournalCorruptedError extends Error {
  readonly code = "stream_corrupted";
  constructor(message: string) {
    super(`stream_corrupted: ${message}`);
    this.name = "JournalCorruptedError";
  }
}

/** 旧格式拒读错误（仅存 .record.jsonl 的旧 run；一刀切不兼容，裁决 2=A）。 */
export class LegacyFormatError extends Error {
  readonly code = "legacy_format_unsupported";
  constructor(message: string) {
    super(`legacy_format_unsupported: ${message}`);
    this.name = "LegacyFormatError";
  }
}

/** 状态机表外转移错误（吸收态不可逆 / 暂停态受限出边）：词表与错误类型单源
 * @zhushanwen/state-machine 的 IllegalTransitionError，本域不再自建第二类。 */
export { IllegalTransitionError } from "@zhushanwen/state-machine";

/** 事件谓词窄化 helper（判别联合按 type 收窄，禁 as 断言）。 */
export function isEventType<E extends WorkflowEventType>(
  event: WorkflowRunEvent,
  type: E,
): event is Extract<WorkflowRunEvent, { type: E }> {
  return event.type === type;
}
