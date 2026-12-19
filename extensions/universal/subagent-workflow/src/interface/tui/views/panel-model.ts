/**
 * TUI 面板纯模型（workflow-redesign branch-tui-panel，E30/E31 消费侧）。
 *
 * 数据链（api.md「TUI 全屏面板契约」构造性消除断旧 bug）：
 *   journal（E30 onJournalEvent 提交事件）→ 共享 reduce() 折叠视图（引擎已折叠，
 *   本模块不再重放）→ `@zhushanwen/extension-protocol/workflow-canvas` 共享派生
 *   （列/Cycle/卡/扇出/未归属——与 GUI 浮层同一实现，无双卡/窜列/`*` 命名的第二套
 *   解析器）→ 面板文本渲染输入（PanelModel）。
 *
 * 本文件全部纯函数/纯类：零 IO、零定时器、零 pi 依赖，可单测。
 * 脱敏分治：事件携带的视图是引擎内存折叠产物（未脱敏），订阅方必须在 offer 前
 * 过 redactRunViewEcho；statusView 基线本身已是脱敏投影。本模块不重复脱敏，
 * 只约定「进入 JournalViewBuffer 的 view 必须已脱敏」。
 */

import {
	deriveWorkflowCanvas,
	type WorkflowCanvasCard,
	type WorkflowCanvasDerivationInput,
	type WorkflowCanvasResult,
	type WorkflowCanvasStepInput,
} from "@zhushanwen/extension-protocol/workflow-canvas";
import {
	parseCallSiteSkeleton,
	type CallSiteSkeleton,
	type RunLogEntry,
	type Step,
	type WorkflowRun,
	type WorkflowRunEvent,
} from "@zhushanwen/subagent-core/workflow2";

/** 画布卡片（共享派生模型直透；TUI 不复制第二套卡模型）。 */
export type PanelCard = WorkflowCanvasCard;

/** 一个 PhaseOccurrence 列（Cycle 泳道内分段）的 TUI 呈现投影。 */
export interface PanelOccurrence { // oe-exempt:20261214:framework:类型契约先行（ports/wire 形状接口，单实现常态——面板组件/纯模型/命令解析的单一定义面）
	occurrenceIndex: number;
	phase: string;
	cycle: number;
	tokens: number;
	/** 本列静态卡（源码序；转发点按 callerPhases 归列；零实例 = 待触发）。 */
	cards: PanelCard[];
	/** 本列步骤（stepIndex 升序；来自全部卡实例 ∪ 本列未归属实例）。 */
	stepIndices: number[];
	/** 本列声明 branch region（共享骨架直读；armId/armSeq 与 GUI 边派生同源）。 */
	branchLabels: string[];
}

/** 面板模型（单次渲染的完整输入；journal 事件到达后整体重建——无增量脏状态）。 */
export interface PanelModel { // oe-exempt:20261214:framework:类型契约先行（ports/wire 形状接口，单实现常态——面板组件/纯模型/命令解析的单一定义面）
	/** 已脱敏折叠视图（事实源；导出/渲染同源）。 */
	view: WorkflowRun;
	/** 首帧源码静态骨架（scriptSource 冻结产物；不可解析时 parsed:false 透传）。 */
	skeleton: CallSiteSkeleton;
	/** 共享画布派生产物（与 GUI 浮层同一 deriveWorkflowCanvas）。 */
	canvas: WorkflowCanvasResult;
	/** occurrences（列序 = phaseOccurrences 序）。 */
	occurrences: PanelOccurrence[];
	/** 未归属实例（无静态对应；显式分组，永不伪造节点）。 */
	unattributedStepIndices: number[];
	/** stepIndex → 步骤富事实（view.steps 同一引用面）。 */
	stepByIndex: Map<number, Step>;
	/** 整 Run 累计 token。 */
	totalTokens: number;
	/** 已落定步骤数 / 总步骤数。 */
	settledCount: number;
	stepCount: number;
	/** run 起始 epoch ms（首 occurrence enteredAt ∪ 首 step startedAt 的最小值；无则 undefined）。 */
	startedAtMs?: number;
}

/**
 * 首帧源码静态骨架解析（每 run 只解析一次——spec.scriptSource 首帧冻结不可变，
 * 事件推进不重解析；api.md E 节「骨架只解析首帧原生产物」）。零否决权：
 * 不可解析返回 parsed:false 骨架（画布退纯运行态），不抛错。
 */
export function parsePanelSkeleton(view: WorkflowRun): CallSiteSkeleton {
	return parseCallSiteSkeleton(view.spec.scriptSource, view.spec.declaredPhases ?? []);
}

/**
 * 折叠视图 + 骨架 → 面板模型（确定性派生；同一输入恒同一输出）。
 *
 * 步骤归属列直接消费共享派生的实例分布（强归属键 → 时间窗 → phase 名首配，与
 * GUI 同判据），不在 TUI 侧再造第二套归属规则——旧「开跑前空列/运行后另一套图」
 * 的根因就是两套解析器并存。
 */
export function buildPanelModel(view: WorkflowRun, skeleton: CallSiteSkeleton): PanelModel {
	const canvasSteps: WorkflowCanvasStepInput[] = [...view.steps.values()]
		.slice()
		.sort((a, b) => a.stepIndex - b.stepIndex)
		.map((step) => canvasStepInputOf(step));
	const input: WorkflowCanvasDerivationInput = {
		skeleton: {
			parsed: skeleton.parsed,
			...(skeleton.parseError !== undefined ? { parseError: skeleton.parseError } : {}),
			phases: skeleton.phases,
			declaredPhases: skeleton.declaredPhases,
			callSites: skeleton.callSites.map((site) => ({
				callSiteId: site.callSiteId,
				nameExpr: site.nameExpr,
				matchKind: site.matchKind,
				...(site.literalValue !== undefined ? { literalValue: site.literalValue } : {}),
				...(site.patternSegments !== undefined ? { patternSegments: [...site.patternSegments] } : {}),
				...(site.helperOf !== undefined ? { helperOf: site.helperOf } : {}),
				phase: site.phase,
				callerPhases: [...site.callerPhases],
				loopNest: site.loopNest,
			})),
			branchRegions: skeleton.branchRegions.map((region) => ({
				branchId: region.branchId,
				label: region.label,
				phase: region.phase,
				...(region.parentBranchId !== undefined ? { parentBranchId: region.parentBranchId } : {}),
				loopNest: region.loopNest,
				...(region.entrySiteId !== undefined ? { entrySiteId: region.entrySiteId } : {}),
				arms: region.arms.map((arm) => ({
					armId: arm.armId,
					armSeq: arm.armSeq,
					callSiteIds: [...arm.callSiteIds],
				})),
				...(region.joinSiteId !== undefined ? { joinSiteId: region.joinSiteId } : {}),
				...(region.unsupportedReason !== undefined ? { unsupportedReason: region.unsupportedReason } : {}),
			})),
		},
		phaseOccurrences: view.phaseOccurrences.map((occ, index) => ({
			phase: occ.phase,
			occurrenceIndex: index,
			startedSeq: index + 1,
			startedAtMs: occ.enteredAt,
		})),
		steps: canvasSteps,
		totalTokens: view.usageTotal.totalTokens,
	};
	const canvas = deriveWorkflowCanvas(input);

	// 列装配：实例 stepIndex 按 column.occurrenceIndex 归组（共享派生唯一判据）。
	const stepIndicesByOccurrence = new Map<number, number[]>();
	const addStep = (occurrenceIndex: number, stepIndex: number): void => {
		const list = stepIndicesByOccurrence.get(occurrenceIndex);
		if (list === undefined) stepIndicesByOccurrence.set(occurrenceIndex, [stepIndex]);
		else if (!list.includes(stepIndex)) list.push(stepIndex);
	};
	for (const cycle of canvas.cycles) {
		for (const column of cycle.columns) {
			for (const card of column.cards) {
				for (const instance of card.instances) addStep(column.occurrenceIndex, instance.stepIndex);
			}
		}
	}
	const occurrences: PanelOccurrence[] = canvas.cycles.flatMap((cycle) =>
		cycle.columns.map((column) => ({
			occurrenceIndex: column.occurrenceIndex,
			phase: column.phase,
			cycle: column.cycle,
			tokens: column.tokens,
			cards: column.cards,
			stepIndices: [...(stepIndicesByOccurrence.get(column.occurrenceIndex) ?? [])].sort((a, b) => a - b),
			branchLabels: skeleton.branchRegions
				.filter((region) => region.phase === column.phase)
				.map((region) => `${region.label} · ${region.arms.map((arm) => String(arm.armId)).join("/")}`),
		})),
	);

	const unattributedIndices = canvas.unattributed.map((instance) => instance.stepIndex).sort((a, b) => a - b);
	if (unattributedIndices.length > 0) {
		// 未归属实例显式分组（虚拟 occurrence；永不伪造静态卡，仅列实例）。
		occurrences.push({
			occurrenceIndex: -1,
			phase: "(unattributed)",
			cycle: 1,
			tokens: 0,
			cards: [],
			stepIndices: unattributedIndices,
			branchLabels: [],
		});
	}

	let startedAtMs: number | undefined;
	for (const occ of view.phaseOccurrences) {
		if (startedAtMs === undefined || occ.enteredAt < startedAtMs) startedAtMs = occ.enteredAt;
	}
	for (const step of view.steps.values()) {
		if (startedAtMs === undefined || step.startedAt < startedAtMs) startedAtMs = step.startedAt;
	}
	const stepByIndex = view.steps;
	const settled = [...view.steps.values()].filter((s) => s.status !== "running").length;

	return {
		view,
		skeleton,
		canvas,
		occurrences,
		unattributedStepIndices: canvas.unattributed.map((instance) => instance.stepIndex).sort((a, b) => a - b),
		stepByIndex,
		totalTokens: canvas.totalTokens,
		settledCount: settled,
		stepCount: view.steps.size,
		startedAtMs,
	};
}

/** 领域 Step → 中立画布步输入（面板侧唯一适配点；字段语义与 GUI 适配层一致）。 */
function canvasStepInputOf(step: Step): WorkflowCanvasStepInput {
	return {
		stepIndex: step.stepIndex,
		stepName: step.name,
		status: step.status,
		...(step.phase !== undefined ? { phase: step.phase } : {}),
		...(step.phaseOccurrenceIndex !== undefined ? { phaseOccurrenceIndex: step.phaseOccurrenceIndex } : {}),
		...(step.callSiteId !== undefined ? { callSiteId: step.callSiteId } : {}),
		tokens: step.usage?.totalTokens ?? 0,
		...(step.memberSubagentId !== undefined ? { memberSubagentId: step.memberSubagentId } : {}),
		...(step.sessionFile !== undefined ? { sessionFile: step.sessionFile } : {}),
		startedAtMs: step.startedAt,
		...(step.settledAt !== undefined ? { settledAtMs: step.settledAt } : {}),
	};
}

// ── 订阅先于读：seq 去重缓冲（api.md 数据通道第 1-3 条的机械承载）────────────

/** 单条提交事件（订阅方已按 runId 过滤、view 已过 redactRunViewEcho）。 */
export interface BufferedJournalEvent { // oe-exempt:20261214:framework:类型契约先行（ports/wire 形状接口，单实现常态——面板组件/纯模型/命令解析的单一定义面）
	event: WorkflowRunEvent;
	view: WorkflowRun;
}

/**
 * seq 去重缓冲：先订阅（offer 入队）后事实读（takeBaseline），缓冲中 seq 更新的
 * 折叠视图胜出；此后每次提交 drain 取最新。语义与 api.md「订阅与读取之间到达的
 * 事件按 event.seq 排队去重，采用 seq 较新的 view」逐条对应。
 */
export class JournalViewBuffer {
	private appliedSeq = 0;
	private readonly pending = new Map<number, BufferedJournalEvent>();

	/** 入队（按 seq 去重：同 seq 后到覆盖先到；已应用 seq 的迟到事件丢弃）。 */
	offer(buffered: BufferedJournalEvent): void {
		if (buffered.event.seq <= this.appliedSeq) return;
		this.pending.set(buffered.event.seq, buffered);
	}

	/**
	 * statusView 事实读基线：缓冲中存在 seq 更大的折叠视图时采用之（订阅与读取
	 * 之间已发生提交），否则采用事实读视图。清空缓冲。
	 */
	takeBaseline(readView: WorkflowRun): WorkflowRun {
		let best = readView;
		let bestSeq = readView.seq;
		for (const buffered of this.pending.values()) {
			if (buffered.event.seq > bestSeq) {
				best = buffered.view;
				bestSeq = buffered.event.seq;
			}
		}
		this.appliedSeq = Math.max(this.appliedSeq, bestSeq);
		this.pending.clear();
		return best;
	}

	/** 后续提交：取缓冲中 seq 最新的折叠视图；无新事件返回 undefined。 */
	drain(): WorkflowRun | undefined {
		let best: WorkflowRun | undefined;
		let bestSeq = this.appliedSeq;
		for (const buffered of this.pending.values()) {
			if (buffered.event.seq > bestSeq) {
				best = buffered.view;
				bestSeq = buffered.event.seq;
			}
		}
		if (best === undefined) return undefined;
		this.appliedSeq = bestSeq;
		this.pending.clear();
		return best;
	}
}

/** run.logged 条目的 seq 排序视图（导出用；logs 已按追加序 = seq 升序，防御性再排）。 */
export function seqOrderedLogs(view: WorkflowRun): RunLogEntry[] {
	return [...view.logs].sort((a, b) => a.seq - b.seq);
}
