// batch-template.test.ts — 内置 batch.js 模板路径双候选解析（mock 型单测）。
//
// 被测单元 = workflow2/batch-template.ts builtinBatchTemplatePath：
// ① 源码形态 npm resolve 命中（packages/subagent-core/workflows/batch.js）；
// ② npm resolve 失败（createRequire 抛错）→ staged 兄弟目录候选落空 → 双候选落空
//    throw 且错误信息含 tried 列表（候选构造含 stagedSiblingPath 的 import.meta.url
//    推导，两用例都会实际执行该分支）。
//
// [已知生产缺陷记录 2026-12-15，本轮只测不改产码] staged 候选的两级上跳（"..",
// ".."）在打包/staged 形态解析到错误层级：bundle 后本文件平铺进 <staged>/@zhushanwen/
// pi-subagent-workflow/index.js，dirname 即扩展包根，两级上跳落到 Resources/extensions/
// 而真实 staged 布局是包目录内 workflows/batch.js（bundle-extensions.mjs copyWorkflowDir
// → join(outDir, "workflows")）。实证：对仓内 staged 树复刻实现推导 → candidates 命中
// Resources/extensions/workflows/batch.js（不存在），实际文件在
// apps/electron/resources/extensions/@zhushanwen/pi-subagent-workflow/workflows/batch.js。
// 打包态无 node_modules → npm 候选必败 → 唯一候选 staged 落空 → subagent_batch 恒抛
// "builtin batch.js template not found"（dev 源码形态被 npm-resolve 候选掩盖）。
// 修复落定后补 S1 点名的 staged 形态命中断言（tmp 构造 <staged>/@zhushanwen/
// pi-subagent-workflow/{index.js,workflows/batch.js} 布局 + 断言同包目录命中）——
// 在现实现下该断言恒红，故本文件不写假绿断言。
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { resolveState } = vi.hoisted(() => ({
	resolveState: { fail: false },
}));

// fileURLToPath(import.meta.url) 在 vitest 下不可注入（实现单点无参数化），npm 候选
// 的失败臂经 node:module createRequire 代理模拟（本文件 import 图仅 node 内建 +
// 被测单文件，全局 mock 零外溢）。
vi.mock("node:module", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:module")>();
	return {
		...actual,
		createRequire: (...args: Parameters<typeof actual.createRequire>) => {
			const req = actual.createRequire(...args);
			if (!resolveState.fail) return req;
			return new Proxy(req, {
				get(target, prop) {
					if (prop === "resolve") {
						return () => {
							throw new Error("mocked: module resolution unavailable (staged-form fallback probe)");
						};
					}
					return Reflect.get(target, prop);
				},
			});
		},
	};
});

import { builtinBatchTemplatePath } from "../batch-template.ts";

beforeEach(() => {
	resolveState.fail = false;
});

afterEach(() => {
	resolveState.fail = false;
});

describe("builtinBatchTemplatePath 双候选解析", () => {
	it("源码形态：npm resolve 命中 subagent-core 包内 workflows/batch.js（存在性成立）", () => {
		const resolved = builtinBatchTemplatePath();
		expect(existsSync(resolved)).toBe(true);
		expect(resolved.replaceAll("\\", "/")).toContain("packages/subagent-core/workflows/batch.js");
	});

	it("npm 候选失败 → staged 候选落空 → 双候选落空 throw，错误含 tried 列表", () => {
		resolveState.fail = true;
		let message = "";
		try {
			builtinBatchTemplatePath();
			expect.unreachable("must throw when both candidates miss");
		} catch (err) {
			message = err instanceof Error ? err.message : String(err);
		}
		expect(message).toContain("builtin batch.js template not found");
		expect(message).toContain("tried:");
		// tried 列表含 staged 候选推导路径（src/workflow2 两级上跳 = 扩展包根 + workflows/batch.js）
		expect(message).toMatch(/workflows[/\\]batch\.js/);
		expect(message).toContain("Recovery:");
		// staged 候选推导与实现同形：实现位于 src/workflow2/（两级上跳 = 扩展包根）；
		// 本测试文件在 src/workflow2/__tests__/，推导需三级上跳对齐同一绝对路径
		const stagedCandidate = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "workflows", "batch.js");
		expect(message).toContain(stagedCandidate);
		expect(existsSync(stagedCandidate)).toBe(false);
	});
});
