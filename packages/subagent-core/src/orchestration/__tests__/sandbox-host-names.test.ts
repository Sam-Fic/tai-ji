// sandbox-host-names.test.ts — 沙箱保留名清单单源对账锁。
//
// WORKER_SANDBOX_HOST_NAMES（workflow2/sandbox/worker-script-builder.ts，唯一权威）与
// WORKER_IIFE_HOST_DECLARED_NAMES（orchestration/script-syntax.ts，仓外构建器语法闸
// 读取的对账镜像）必须逐项相等且同序；镜像漂移 = 语法闸放行真机会红的产物。
// 另锁 builder 生成的 AsyncFunction 形参表与清单同源（形参增删忘改清单在本测试红）。

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { WORKER_IIFE_HOST_DECLARED_NAMES } from "../script-syntax.ts";
import { WORKER_SANDBOX_HOST_NAMES, buildWorkerScript, type WorkerDataPayload } from "../../workflow2/sandbox/worker-script-builder.ts";

const BUILDER_SRC = readFileSync(join(import.meta.dirname, "..", "..", "workflow2", "sandbox", "worker-script-builder.ts"), "utf8");

describe("沙箱保留名清单单源对账", () => {
	it("镜像清单与权威清单逐项相等且同序（含 branch）", () => {
		expect([...WORKER_IIFE_HOST_DECLARED_NAMES]).toEqual([...WORKER_SANDBOX_HOST_NAMES]);
	});

	it("权威清单恰为 8 名且含 branch（api.md §2 终态形态）", () => {
		expect(WORKER_SANDBOX_HOST_NAMES).toHaveLength(8);
		expect(WORKER_SANDBOX_HOST_NAMES).toContain("branch");
	});

	it("builder 生成的 AsyncFunction 形参表与权威清单逐字一致", () => {
		const payload: WorkerDataPayload = { scriptSource: "return 1;", args: {}, ctx: { runId: "r" } };
		const src = buildWorkerScript(payload);
		const m = src.match(/new _AsyncFunction\(\n([\s\S]*?)\n/);
		expect(m).not.toBeNull();
		const params = [...(m?.[1] ?? "").matchAll(/"([\w$]+)"/g)].map((x) => x[1]);
		expect(params).toEqual([...WORKER_SANDBOX_HOST_NAMES]);
	});

	it("builder 源码形参拼接行不含清单外的宿主名（防旁路新增形参）", () => {
		expect(BUILDER_SRC).toContain('"$ARGS", "$CTX", "agent", "phase", "log", "signal", "require", "branch",');
	});
});
