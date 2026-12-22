// reduce.test.ts — 共享折叠不变量（I4 终局收敛 / I5 步骤归属 / I8 seq 严格与日志硬帽）。
//
// mock 型纯函数测试：reduce/applyEvent 零 IO，事件在测试内构造。

import { describe, expect, it } from "vitest";

import { RunLogCorruptedError, MAX_RUN_LOG_EVENTS, type WorkflowRunEvent } from "../domain/types.ts";
import { applyEvent, reduce } from "../domain/reduce.ts";
import type { PendingEvent } from "../storage/run-log-store.ts";

/** 事件构造器：seq/ts 自动分配（调用方不手填，防测试自身造断档）。 */
class EventFactory {
	private seq = 0;
	constructor(private readonly baseTs = 1_700_000_000_000) {}

	next(partial: PendingEvent): WorkflowRunEvent {
		this.seq += 1;
		return { v: 1, seq: this.seq, ts: this.baseTs + this.seq, ...partial } as WorkflowRunEvent;
	}

	get lastSeq(): number {
		return this.seq;
	}
}

function firstFrame(f: EventFactory): WorkflowRunEvent {
	return f.next({
		type: "run.created",
		runId: "wf2-1700000000000-000000000000",
		mainSessionId: "0f0e0d0c-0b0a-0908-0706-050403020100",
		workflowName: "demo",
		displayScriptPath: "/tmp/demo.js",
		scriptSource: 'phase("p");\nlog("x");',
		declaredPhases: ["p"],
		args: { topic: "t" },
	});
}

function stepStarted(f: EventFactory, index: number, phaseOccurrenceIndex?: number): WorkflowRunEvent {
	return f.next({
		type: "step.started",
		stepIndex: index,
		attempt: 1,
		name: `step-${index}`,
		...(phaseOccurrenceIndex !== undefined ? { phaseOccurrenceIndex } : {}),
		inputHash: `hash-${index}`,
		reuse: false,
	});
}

function stepSettled(f: EventFactory, index: number, outcome: "done" | "failed" = "done"): WorkflowRunEvent {
	return f.next({
		type: "step.settled",
		stepIndex: index,
		attempt: 1,
		outcome,
		result: outcome === "done" ? { ok: true, value: "v", rawText: "", durationMs: 1 } : undefined,
		durationMs: 5,
		...(outcome === "failed" ? { error: "boom" } : {}),
	});
}

describe("reduce 折叠不变量", () => {
	it("I4：run.settled 原子收敛 running 步骤为 cancelled 并补齐 settledAt", () => {
		const f = new EventFactory();
		const events = [
			firstFrame(f),
			f.next({ type: "phase.entered", occurrenceIndex: 0, phase: "p" }),
			stepStarted(f, 0, 0),
			stepSettled(f, 0, "done"),
			stepStarted(f, 1, 0), // 在途
		];
		const view = reduce(events);
		expect(view.steps.get(1)?.status).toBe("running");

		const settled = applyEvent(view, f.next({ type: "run.settled", outcome: "done", result: { ok: true } }));
		const inFlight = settled.steps.get(1);
		expect(inFlight?.status).toBe("cancelled");
		expect(inFlight?.settledAt).toBe(settled.lastEventTs);
		expect(settled.lifecycle).toBe("terminal");
		expect(settled.outcome).toBe("done");
		// 已终态步骤不受收敛影响
		expect(settled.steps.get(0)?.status).toBe("done");
	});

	it("I5：stepIndex 严格单调——跳号拒", () => {
		const f = new EventFactory();
		const events = [firstFrame(f), stepStarted(f, 0), stepSettled(f, 0)];
		const view = reduce(events);
		// 下一合法 index = 1；直接发 2 → 拒
		expect(() => applyEvent(view, stepStarted(f, 2))).toThrow(RunLogCorruptedError);
	});

	it("I5：已落定步骤重复 started 拒（stepIndex 复用）", () => {
		const f = new EventFactory();
		const events = [firstFrame(f), stepStarted(f, 0), stepSettled(f, 0)];
		const view = reduce(events);
		expect(() => applyEvent(view, stepStarted(f, 1))).not.toThrow();
	});

	it("I5：phaseOccurrenceIndex 引用不存在的阶段实例拒", () => {
		const f = new EventFactory();
		const events = [firstFrame(f)];
		const view = reduce(events);
		expect(() => applyEvent(view, stepStarted(f, 0, 0))).toThrow(RunLogCorruptedError);
	});

	it("I5：phase 矛盾（step.phase 与归属实例 phase 不一致）拒", () => {
		const f = new EventFactory();
		const events = [firstFrame(f), f.next({ type: "phase.entered", occurrenceIndex: 0, phase: "build" })];
		const view = reduce(events);
		const contradictory = f.next({
			type: "step.started",
			stepIndex: 0,
			attempt: 1,
			name: "s",
			phaseOccurrenceIndex: 0,
			phase: "verify",
			inputHash: "h",
			reuse: false,
		});
		expect(() => applyEvent(view, contradictory)).toThrow(RunLogCorruptedError);
	});

	it("I8：seq 断档检测——内存注入与磁盘读同语义", () => {
		const f = new EventFactory();
		const first = firstFrame(f);
		const view = reduce([first]);
		const gapped = { ...f.next({ type: "run.logged", level: "log", message: "x" }), seq: f.lastSeq + 5 };
		expect(() => applyEvent(view, gapped)).toThrow(RunLogCorruptedError);
	});

	it("I8：首事件 seq 必须为 1", () => {
		const f = new EventFactory();
		const badFirst = { ...firstFrame(f), seq: 2 };
		expect(() => reduce([badFirst])).toThrow(RunLogCorruptedError);
	});

	it("I8：run.logged 200 硬帽——满帽后仅追加 1 条截断标记，后续不再增长", () => {
		const f = new EventFactory();
		let view = reduce([firstFrame(f)]);
		for (let i = 0; i < MAX_RUN_LOG_EVENTS; i++) {
			view = applyEvent(view, f.next({ type: "run.logged", level: "log", message: `m${i}` }));
		}
		expect(view.logs.length).toBe(MAX_RUN_LOG_EVENTS);
		expect(view.logsTruncated).toBe(false);

		// 第 201 条：置截断标记（logs = 200 真实 + 1 标记）
		view = applyEvent(view, f.next({ type: "run.logged", level: "log", message: "overflow-201" }));
		expect(view.logsTruncated).toBe(true);
		const markedLength = view.logs.length;
		const lastEntry = view.logs[view.logs.length - 1];
		expect(lastEntry?.truncated).toBe(true);

		// 第 202 条起：静默丢弃（长度不涨、标记不重复）
		view = applyEvent(view, f.next({ type: "run.logged", level: "warn", message: "overflow-202" }));
		expect(view.logs.length).toBe(markedLength);
		expect(view.logs.filter((l) => l.truncated === true).length).toBe(1);
	});

	it("I8：单条日志消息超长截断（MAX_RUN_LOG_MESSAGE_CHARS）", () => {
		const f = new EventFactory();
		let view = reduce([firstFrame(f)]);
		const longMessage = "x".repeat(3000);
		view = applyEvent(view, f.next({ type: "run.logged", level: "log", message: longMessage }));
		const entry = view.logs[0];
		expect(entry?.message.length).toBeLessThanOrEqual(2001); // 2000 + 截断省略号
		expect(entry?.message.length).toBeLessThan(longMessage.length);
	});

	it("首事件必须 run.created；空流拒", () => {
		const f = new EventFactory();
		expect(() => reduce([])).toThrow(RunLogCorruptedError);
		// 机器先行（errorPolicy: 'throw'）：init 态收 run.logged 表外 → IllegalTransitionError
		const notFirst = f.next({ type: "run.logged", level: "log", message: "m" });
		expect(() => reduce([notFirst])).toThrow();
	});

	it("usage 累加：usageTotal 跨步骤求和，totalTokens = input + output", () => {
		const f = new EventFactory();
		let view = reduce([firstFrame(f)]);
		const usage = (input: number, output: number) => ({ input, output, totalTokens: input + output });
		view = applyEvent(view, f.next({ type: "phase.entered", occurrenceIndex: 0, phase: "p" }));
		view = applyEvent(view, stepStarted(f, 0, 0));
		view = applyEvent(view, f.next({ type: "step.settled", stepIndex: 0, attempt: 1, outcome: "done", result: { ok: true, value: "v", rawText: "", durationMs: 1 }, durationMs: 5, usage: usage(10, 5) }));
		view = applyEvent(view, stepStarted(f, 1, 0));
		view = applyEvent(view, f.next({ type: "step.settled", stepIndex: 1, attempt: 1, outcome: "done", result: { ok: true, value: "w", rawText: "", durationMs: 1 }, durationMs: 5, usage: usage(7, 3) }));
		expect(view.usageTotal.input).toBe(17);
		expect(view.usageTotal.output).toBe(8);
		expect(view.usageTotal.totalTokens).toBe(25);
	});

	it("I8：model.overridden / run.interrupted / run.resumed 推进折叠 seq——中段出现不误判后续断档", () => {
		// 回归（B1 探针暴露）：这三类事件此前不更新 run.seq，流中段出现后
		// 后续任意事件被误判 seq 断档炸掉整条折叠（resume 前置读/statusView 全炸）。
		const f = new EventFactory();
		const events = [
			firstFrame(f),
			f.next({ type: "model.overridden", provider: "p", modelId: "m" }),
			stepStarted(f, 0),
			f.next({ type: "run.interrupted", cause: "shutdown", reason: "paused" }),
			f.next({ type: "run.resumed", host: "pid-1", replayCount: 0 }),
			stepSettled(f, 0),
			f.next({ type: "run.settled", outcome: "done" }),
		];
		const view = reduce(events);
		expect(view.seq).toBe(f.lastSeq);
		expect(view.lifecycle).toBe("terminal");
		expect(view.modelOverride?.modelId).toBe("m");
		expect(view.interruptCause).toBe("shutdown");
	});

	it("I5：同 phase 重入生成独立 PhaseOccurrence（occurrenceIndex 单调、stepIndices 按实例分区）", () => {
		const f = new EventFactory();
		let view = reduce([firstFrame(f)]);
		const enter = (phase: string) => {
			view = applyEvent(view, f.next({ type: "phase.entered", occurrenceIndex: view.phaseOccurrences.length, phase }));
		};
		enter("review");
		view = applyEvent(view, stepStarted(f, 0, 0));
		enter("fix");
		view = applyEvent(view, stepStarted(f, 1, 1));
		enter("review"); // Cycle 2：同名重入 → 独立实例（不合并）
		view = applyEvent(view, stepStarted(f, 2, 2));
		view = applyEvent(view, stepStarted(f, 3, 2));
		expect(view.phaseOccurrences.map((o) => o.phase)).toEqual(["review", "fix", "review"]);
		expect(view.phaseOccurrences.map((o) => o.occurrenceIndex)).toEqual([0, 1, 2]);
		expect(view.phaseOccurrences.map((o) => o.stepIndices)).toEqual([[0], [1], [2, 3]]);
	});
});

describe("reduce 错误分支锚（fold/apply 各 apply* 的拒绝路径）", () => {
	it("I5：phase.entered occurrenceIndex 非单调（跳号/回退）拒", () => {
		const f = new EventFactory();
		const view = reduce([firstFrame(f)]);
		// 当前实例数 0，合法 occurrenceIndex 只能等长；直接发 3 → 拒
		expect(() =>
			applyEvent(view, f.next({ type: "phase.entered", occurrenceIndex: 3, phase: "p" })),
		).toThrow(RunLogCorruptedError);
	});

	it("I5：step.settled 引用未知 stepIndex 拒", () => {
		const f = new EventFactory();
		const view = reduce([firstFrame(f)]);
		expect(() => applyEvent(view, stepSettled(f, 0))).toThrow(RunLogCorruptedError);
	});

	it("I5：已落定步骤重复 settle 拒（status ≠ running）", () => {
		const f = new EventFactory();
		const view = reduce([firstFrame(f), stepStarted(f, 0), stepSettled(f, 0)]);
		expect(() => applyEvent(view, stepSettled(f, 0))).toThrow(RunLogCorruptedError);
	});

	it("I5：settle attempt 与 start 不一致拒", () => {
		const f = new EventFactory();
		const view = reduce([firstFrame(f), stepStarted(f, 0)]);
		const mismatched = { ...stepSettled(f, 0), attempt: 2 };
		expect(() => applyEvent(view, mismatched)).toThrow(RunLogCorruptedError);
	});
});
