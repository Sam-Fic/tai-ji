// batch-template.test.ts — 内置 batch.js 模板纯函数段契约（subagent_batch 固定执行体）。
//
// mock 型测试：模板是 pi worker 顶层脚本（不可 ES module import），按
// batch-script.test.ts 先例用 AsyncFunction 直载「纯函数段」——planBatch（
// maxConcurrency 1..20 边界归一）/ runPool（固定窗口并发池）/ summarize（终局汇总）。
// 执行段（$ARGS 解包 + phase/log/agent）不进 loader。

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const WORKFLOWS_DIR = join(__dirname, "..", "..", "..", "workflows");
const BATCH_SOURCE = readFileSync(join(WORKFLOWS_DIR, "batch.js"), "utf8");

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
	...params: string[]
) => (...args: unknown[]) => Promise<{ planBatch: (tasks: unknown, maxConcurrency: unknown) => { count: number; limit: number }; runPool: <T>(items: T[], limit: number, worker: (item: T, index: number) => Promise<unknown>) => Promise<unknown[]>; summarize: (outcomes: unknown[], tasks: unknown[], limit: number) => { status: string; limit: number; total: number; succeeded: number; failed: Array<{ taskIndex: number; cause: string }> } }>;

/** 纯函数段 = 第一个顶层函数声明到文件尾（执行段零参与）。 */
const PURE_SECTION = BATCH_SOURCE.slice(BATCH_SOURCE.indexOf("function planBatch"));

const loadPure = async () => {
	const loader = new AsyncFunction("$ARGS", `${PURE_SECTION}\n; return { planBatch, runPool, summarize };`);
	return await loader({});
};

describe("batch.js planBatch：maxConcurrency 1..20 边界归一", () => {
	it("缺省回落 tasks.length（不高于任务数）", async () => {
		const { planBatch } = await loadPure();
		expect(planBatch([{}, {}, {}], undefined)).toEqual({ count: 3, limit: 3 });
	});

	it("1..20 合法区间原样采用", async () => {
		const { planBatch } = await loadPure();
		expect(planBatch([{}, {}, {}, {}], 1)).toEqual({ count: 4, limit: 1 });
		expect(planBatch([{}, {}, {}, {}], 20)).toEqual({ count: 4, limit: 4 });
		expect(planBatch(Array.from({ length: 25 }, () => ({})), 20)).toEqual({ count: 25, limit: 20 });
	});

	it("下界越界（0 / 负数）夹取到 1", async () => {
		const { planBatch } = await loadPure();
		expect(planBatch([{}, {}], 0).limit).toBe(1);
		expect(planBatch([{}, {}], -5).limit).toBe(1);
	});

	it("上界越界（>20）夹取到 20", async () => {
		const { planBatch } = await loadPure();
		expect(planBatch(Array.from({ length: 30 }, () => ({})), 21).limit).toBe(20);
		expect(planBatch(Array.from({ length: 30 }, () => ({})), 999).limit).toBe(20);
	});

	it("limit 不高于 count（任务少时并发上限收缩到任务数）", async () => {
		const { planBatch } = await loadPure();
		expect(planBatch([{}], 20).limit).toBe(1);
		expect(planBatch([{}, {}], 10).limit).toBe(2);
	});

	it("非整数 / 非数字形态回落 tasks.length（缺省语义）", async () => {
		const { planBatch } = await loadPure();
		expect(planBatch([{}, {}, {}], 2.5).limit).toBe(3);
		expect(planBatch([{}, {}, {}], "8").limit).toBe(3);
		expect(planBatch([{}, {}, {}], null).limit).toBe(3);
	});

	it("空任务表：count=0、limit=1（不产生除零/负 lane）", async () => {
		const { planBatch } = await loadPure();
		expect(planBatch([], undefined)).toEqual({ count: 0, limit: 1 });
	});
});

describe("batch.js runPool：固定窗口并发池", () => {
	it("任意时刻在途 ≤ limit；结果按入参序收集", async () => {
		const { runPool } = await loadPure();
		let inFlight = 0;
		let peak = 0;
		const order: number[] = [];
		// delay 严格递增：完成时刻单调度序确定性（10/20/40/60/90ms 互不重叠竞态）
		const results = (await runPool(
			[10, 20, 30, 40, 50],
			2,
			async (delay: number, index: number) => {
				inFlight += 1;
				peak = Math.max(peak, inFlight);
				await new Promise((r) => setTimeout(r, delay));
				order.push(index);
				inFlight -= 1;
				return index * 10;
			},
		)) as number[];
		expect(peak).toBeLessThanOrEqual(2);
		expect(results).toEqual([0, 10, 20, 30, 40]); // 入参序，非完成序
		expect(order).toEqual([0, 1, 2, 3, 4]); // 完成序确定性（delay 递增 + 单调调度）
	});

	it("成员失败不炸池：reject 按 worker 语义传播给调用方（信封化在 agent 层）", async () => {
		const { runPool } = await loadPure();
		await expect(
			runPool([1, 2], 2, async (_item: number, index: number) => {
				if (index === 1) throw new Error("boom");
				return "ok";
			}),
		).rejects.toThrow("boom");
	});
});

describe("batch.js summarize：终局汇总词表", () => {
	it("全成功 → status done", async () => {
		const { summarize } = await loadPure();
		const outcomes = [{ ok: true, value: "a" }, { ok: true, value: "b" }];
		const summary = summarize(outcomes, [{}, {}], 2);
		expect(summary.status).toBe("done");
		expect(summary.succeeded).toBe(2);
		expect(summary.failed).toEqual([]);
		expect(summary.total).toBe(2);
	});

	it("部分失败 → partially_succeeded + failed 明细（taskIndex/cause）", async () => {
		const { summarize } = await loadPure();
		const outcomes = [
			{ ok: true, value: "a" },
			{ ok: false, error: { code: "step_failed", message: "boom" } },
		];
		const summary = summarize(outcomes, [{}, {}], 2);
		expect(summary.status).toBe("partially_succeeded");
		expect(summary.succeeded).toBe(1);
		expect(summary.failed).toEqual([{ taskIndex: 1, cause: "step_failed: boom" }]);
	});

	it("全失败 → status failed", async () => {
		const { summarize } = await loadPure();
		const outcomes = [
			{ ok: false, error: { code: "x", message: "1" } },
			{ ok: false, error: { code: "y", message: "2" } },
		];
		expect(summarize(outcomes, [{}, {}], 2).status).toBe("failed");
	});

	it("畸形信封（null / 缺 error）→ unknown failure 兜底", async () => {
		const { summarize } = await loadPure();
		const summary = summarize([null, { ok: true, value: 1 }], [{}, {}], 2);
		expect(summary.status).toBe("partially_succeeded");
		expect(summary.failed[0]?.cause).toBe("unknown failure");
	});
});
