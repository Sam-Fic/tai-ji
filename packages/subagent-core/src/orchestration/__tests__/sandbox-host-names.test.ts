// sandbox-host-names.test.ts — 沙箱保留名清单单源对账锁。
//
// WORKFLOW_FACADE_NAMES（workflow/sandbox/facade-names.ts，唯一权威）与
// WORKER_IIFE_HOST_DECLARED_NAMES（orchestration/script-syntax.ts，仓外构建器语法闸
// 读取的对账镜像）必须逐项相等且同序；镜像漂移 = 语法闸放行真机会红的产物。
// 另锁 worker 构建器生成的 AsyncFunction 形参表与清单同源（形参增删忘改清单在本测试红）。

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { WORKER_IIFE_HOST_DECLARED_NAMES } from "../script-syntax.ts";
import { WORKFLOW_FACADE_NAMES } from "../../workflow/sandbox/facade-names.ts";
import { buildWorkerScript, type WorkerPayload } from "../../workflow/sandbox/worker-script-builder.ts";

const BUILDER_SRC = readFileSync(
	join(import.meta.dirname, "..", "..", "workflow", "sandbox", "worker-script-builder.ts"),
	"utf8",
);
const FACADE_NAMES_SRC = readFileSync(
	join(import.meta.dirname, "..", "..", "workflow", "sandbox", "facade-names.ts"),
	"utf8",
);

const BUILDER_FACADE_IMPORT = 'import { WORKFLOW_FACADE_NAMES } from "./facade-names.ts"';

describe("沙箱保留名清单单源对账", () => {
	it("镜像清单与权威清单逐项相等且同序（含只读 fs/os/path 读通道）", () => {
		expect([...WORKER_IIFE_HOST_DECLARED_NAMES]).toEqual([...WORKFLOW_FACADE_NAMES]);
	});

	it("权威清单恰为 10 名（脚本顶层可见的宿主注入标识符面）", () => {
		expect(WORKFLOW_FACADE_NAMES).toHaveLength(10);
		for (const name of ["$ARGS", "$CTX", "agent", "effect", "phase", "log", "signal", "fs", "os", "path"]) {
			expect(WORKFLOW_FACADE_NAMES).toContain(name);
		}
	});

	it("builder 生成的 AsyncFunction 形参表与权威清单逐字一致", () => {
		const payload: WorkerPayload = { scriptSource: "return 1;", args: {}, ctx: { runId: "r", createdAt: 1, workspace: "/tmp" } };
		const src = buildWorkerScript(payload);
		expect(src).toContain(`const __FACADE_NAMES = ${JSON.stringify([...WORKFLOW_FACADE_NAMES])}`);
		expect(src).toContain("new __AsyncFunction(...__FACADE_NAMES, __body)");
	});

	it("builder 源码以 WORKFLOW_FACADE_NAMES 为唯一形参单源（无手抄第二份名单）", () => {
		expect(BUILDER_SRC).toContain(BUILDER_FACADE_IMPORT);
		expect(BUILDER_SRC).toContain("JSON.stringify([...WORKFLOW_FACADE_NAMES])");
	});

	it("权威清单声明形态稳定（仓外语法闸按字面数组提取镜像）", () => {
		expect(FACADE_NAMES_SRC).toMatch(/WORKFLOW_FACADE_NAMES = \[[\s\S]*?\] as const/);
	});
});
