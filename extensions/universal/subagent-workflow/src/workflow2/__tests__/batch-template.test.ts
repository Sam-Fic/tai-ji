// batch-template.test.ts — 内置 batch.js 模板路径双候选解析（mock 型单测）。
//
// 被测单元 = workflow2/batch-template.ts builtinBatchTemplatePath：
// ① 源码形态 npm resolve 命中（packages/subagent-core/workflows/batch.js）；
// ② npm resolve 失败（createRequire 抛错）→ staged 兄弟目录候选落空 → 双候选落空
//    throw 且错误信息含 tried 列表（候选构造含 stagedSiblingPath 的 import.meta.url
//    推导，两用例都会实际执行该分支）。
//
// [生产缺陷修复记录 2026-12-15] staged 候选曾用两级上跳（"..", ".."）——bundle 后
// 本文件平铺进 <staged>/@zhushanwen/pi-subagent-workflow/index.js，dirname 即扩展包根，
// 两级上跳落到 Resources/extensions/ 而真实 staged 布局是包目录内 workflows/batch.js
// （bundle-extensions.mjs copyWorkflowDir → join(outDir, "workflows")）。打包态无
// node_modules → npm 候选必败 → 唯一候选落空 → subagent_batch 恒抛（dev 源码形态被
// npm-resolve 候选掩盖，electron-build/extension-api 审查 C1 同点）。已修为零上跳；
// 下方 staged 公式防回归断言锁定该形态。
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
		// tried 列表含 staged 候选推导路径（bundle 平铺单文件 → dirname 即包根 → 零上跳）
		expect(message).toMatch(/workflows[/\\]batch\.js/);
		expect(message).toContain("Recovery:");
		// staged 候选推导与实现同形（零上跳）：vitest 下实现的 import.meta.url =
		// src/workflow2/batch-template.ts → dirname = src/workflow2/ → 候选 =
		// src/workflow2/workflows/batch.js；本测试文件在 __tests__/，上跳一级对齐实现目录
		const stagedCandidate = join(dirname(dirname(fileURLToPath(import.meta.url))), "workflows", "batch.js");
		expect(message).toContain(stagedCandidate);
		expect(existsSync(stagedCandidate)).toBe(false);
	});
});

// S1 防回归（electron-build/extension-api 审查 C1）：staged 候选必须解析到包目录内
// workflows/batch.js。bundle 单文件平铺 → dirname 即包根 → 零上跳；源码形态不落此候选
// （走 npm resolve），故以「实现源码公式 + 仓内 staged 真树布局」双锚锁定。
it("staged 候选公式 = 包目录内 workflows/batch.js（零上跳，防两级上跳回归）", async () => {
	const { readFileSync } = await import("node:fs");
	const src = readFileSync(new URL("../batch-template.ts", import.meta.url), "utf8");
	expect(src).toContain('"workflows", "batch.js"');
	// 两级上跳形态（曾致打包态 subagent_batch 恒炸）不得回归
	expect(src).not.toMatch(/join\(dirname\([^)]*\),\s*"\.\.",\s*"\.\."/);
	// 仓内 staged 真树锚（bundle-extensions 产物在盘时）：包目录内布局成立
	const pkgRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url)))); // → <pkg>
	const repoRoot = join(pkgRoot, "..", "..", "..");
	const stagedPkg = join(repoRoot, "apps", "electron", "resources", "extensions", "@zhushanwen", "pi-subagent-workflow");
	if (existsSync(join(stagedPkg, "index.js"))) {
		expect(existsSync(join(stagedPkg, "workflows", "batch.js"))).toBe(true);
	}
});
