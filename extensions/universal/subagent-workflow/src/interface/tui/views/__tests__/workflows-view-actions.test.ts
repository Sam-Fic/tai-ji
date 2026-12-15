/**
 * 面板动作编排与命令解析单测：
 * - invokeAbortWithNotify：失败显式 notify（不静默），成功零 notify（无乐观改写面）
 * - resolveRunTarget：精确 > 唯一前缀 > 歧义（只报候选）> 零匹配（api.md 命令契约）
 */
import { describe, expect, it, vi } from "vitest";

import { invokeAbortWithNotify } from "../WorkflowsView.ts";
import { resolveRunTarget } from "../../../../workflow2/commands.ts";

describe("invokeAbortWithNotify", () => {
	it("失败路径：notify(error) 携带可操作 message，不静默", async () => {
		const notify = vi.fn();
		invokeAbortWithNotify("wf2-1", async () => {
			throw new Error("run_not_active: already terminal");
		}, notify);
		await vi.waitFor(() => {
			expect(notify).toHaveBeenCalledTimes(1);
		});
		const [message, type] = notify.mock.calls[0] as [string, string];
		expect(message).toContain("Abort failed");
		expect(message).toContain("run_not_active");
		expect(type).toBe("error");
	});

	it("成功路径：零 notify（界面更新交给 run.settled 提交事件）", async () => {
		const notify = vi.fn();
		let resolveAbort: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			resolveAbort = resolve;
		});
		invokeAbortWithNotify("wf2-2", () => gate, notify);
		resolveAbort();
		await vi.waitFor(() => {
			expect(notify).not.toHaveBeenCalled();
		});
	});
});

describe("resolveRunTarget（runId|前缀解析）", () => {
	const rows = [
		{ runId: "wf2-100-alpha", name: "first" },
		{ runId: "wf2-200-beta", name: "second" },
		{ runId: "wf2-300-gamma", name: "third" },
	];

	it("精确匹配优先于前缀", () => {
		const resolved = resolveRunTarget(rows, "wf2-100-alpha");
		expect(resolved).toEqual({ kind: "exact", row: rows[0] });
	});

	it("唯一前缀命中", () => {
		expect(resolveRunTarget(rows, "wf2-200")).toEqual({ kind: "prefix", row: rows[1] });
	});

	it("歧义前缀只报候选集（不擅自选择）", () => {
		const resolved = resolveRunTarget(rows, "wf2-");
		expect(resolved.kind).toBe("ambiguous");
		if (resolved.kind === "ambiguous") expect(resolved.candidates).toHaveLength(3);
	});

	it("零匹配", () => {
		expect(resolveRunTarget(rows, "wf2-999").kind).toBe("missing");
	});
});
