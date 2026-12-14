/**
 * legacy 脚本兼容桥单测（G6 收口件；T004 附条件批准的引擎删减 + 仓外现役产物兼容）。
 *
 * 断言面：
 * ① legacy 片段（registerAskSchemas + agent(n,p).ask 链）在新闭包沙箱 harness（与
 *   worker-script-builder 同款 7 形参 AsyncFunction）完成一次 ask 翻译——mock agent
 *   端口收到新 API 形状 { name, prompt, schema }，脚本拿到解包后的 raw.value；
 *   无 schemaKey 的 .ask(lines) 形态承接；未登记 key 结构化抛 legacy_shim_untranslatable；
 *   失败信封翻译为 reject Error(raw.error.message)；
 * ② 非 legacy 脚本不受影响：源码逐字节透传（零注入零开销），已注入源防重入；
 * ③ 真实 merge.js（仓外现役产物，经仓内 .agents symlink 读盘）源级求值：
 *   无桥 → 顶层 registerAskSchemas 即抛 ReferenceError（缺陷复现锚）；
 *   桥后 → 顶层执行越过 registerAskSchemas 行、在首个 phase() 调用被哨兵截停
 *   （merge.js 主流程在顶层，不能整跑——哨兵证明 L119 前后全部顶层语句干净求值）。
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
	buildLegacyShimPreamble,
	injectLegacyShim,
	installLegacyScriptBridge,
	isLegacyScriptSource,
} from "../legacy-script-bridge.ts";

const nodeRequire = createRequire(import.meta.url);

/** 与 worker-script-builder 同款沙箱 require（仅 Node 内置放行，禁 module/worker_threads）。 */
function sandboxRequire(id: string): unknown {
	const FORBIDDEN = new Set(["bun", "module", "node:module", "worker_threads", "node:worker_threads"]);
	if (typeof id !== "string" || !nodeRequire("node:module").isBuiltin(id) || FORBIDDEN.has(id) || id.startsWith("bun:")) {
		const err = new Error(`sandbox_require_forbidden: ${id}`);
		(err as { code?: string }).code = "sandbox_require_forbidden";
		throw err;
	}
	return nodeRequire(id);
}

/** 与 worker bootstrap 同款 7 形参闭包沙箱（AsyncFunction + $ARGS/$CTX/agent/phase/log/signal/require）。 */
function runInNewClosureSandbox(source: string, opts: {
	args?: Record<string, unknown>;
	ctx?: Record<string, unknown>;
	agent: (o: unknown) => Promise<unknown>;
	phase?: (name: string) => void;
}): Promise<unknown> {
	const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
	const fn = new AsyncFunction("$ARGS", "$CTX", "agent", "phase", "log", "signal", "require", source);
	const logs: string[] = [];
	return fn(
		opts.args ?? {},
		Object.freeze(opts.ctx ?? {}),
		opts.agent,
		opts.phase ?? ((_phase: string) => undefined),
		(message: string) => logs.push(message),
		new AbortController().signal,
		sandboxRequire,
	);
}

/** 现役产物源码定位：仓内 `.agents` symlink → workspace 根共享实体（不写死本机绝对路径）。 */
function workspaceWorkflowsDir(): string {
	const here = dirname(fileURLToPath(import.meta.url));
	// __tests__ → workflow2 → src → subagent-workflow → universal → extensions → 仓根
	const repoRoot = resolve(here, "..", "..", "..", "..", "..", "..");
	return join(repoRoot, ".agents", "workflows");
}

/** 最小 legacy 片段：与 merge.js 同构的注册 + 两字符串 ask 链。 */
function legacySnippet(): string {
	return `
const SCHEMA_BY_KEY = {
	RescueReport: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false },
};
registerAskSchemas(SCHEMA_BY_KEY);
async function main() {
	const a = agent("rescue-1", "兜底修复 agent");
	const v = await a.ask("RescueReport", "请输出救援结论");
	return { v, kind: typeof v };
}
return main();
`;
}

describe("legacy-script-bridge", () => {
	it("① legacy 片段在沙箱 harness 完成一次 ask 翻译（agent port 用 mock）", async () => {
		const received: Array<Record<string, unknown>> = [];
		const agentPort = async (o: unknown) => {
			received.push(o as Record<string, unknown>);
			return { ok: true, value: { ok: true, note: "rescued" }, rawText: "rescued", durationMs: 5 };
		};
		const result = (await runInNewClosureSandbox(injectLegacyShim(legacySnippet()), { agent: agentPort })) as {
			v: { ok: boolean; note: string };
			kind: string;
		};
		// 翻译形态：新 API 恒信封入参（schema 来自 registerAskSchemas 捕获表）
		expect(received).toHaveLength(1);
		expect(received[0]).toMatchObject({ name: "rescue-1", prompt: "请输出救援结论" });
		expect(received[0].schema).toEqual({ type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false });
		// 旧 .ask() 契约：直接拿到返回值（解包 raw.value），非信封
		expect(result.v).toEqual({ ok: true, note: "rescued" });
		expect(result.kind).toBe("object");
	});

	it("①b 未登记 schemaKey 结构化报错；无 schemaKey 的 .ask(lines) 形态承接（数组 join 单 prompt）", async () => {
		const snippet = `
registerAskSchemas({});
async function main() {
	const a = agent("x", "persona");
	const results = [];
	try { await a.ask("Missing", "p"); } catch (e) { results.push(["missing-key", e.code, /no registered schema/.test(e.message)]); }
	try { results.push(["lines-form", null, await a.ask(["line1", "line2"])]); } catch (e) { results.push(["lines-form", e.code ?? null, e.message]); }
	return results;
}
return main();
`;
		const seen: Array<Record<string, unknown>> = [];
		const results = (await runInNewClosureSandbox(injectLegacyShim(snippet), {
			agent: async (o: unknown) => {
				seen.push(o as Record<string, unknown>);
				return { ok: true, value: "done", rawText: "done", durationMs: 1 };
			},
		})) as Array<[string, string | null, string | boolean]>;
		// 未登记 key：结构化错误（legacy_shim_untranslatable + 可操作指路），零派发
		expect(results[0]).toEqual(["missing-key", "legacy_shim_untranslatable", true]);
		// .ask(lines) 无 schema 形态：翻译成功（数组 join 成单 prompt，不带 schema，拿到解包值）
		expect(results[1][0]).toBe("lines-form");
		expect(results[1][1]).toBeNull();
		expect(results[1][2]).toBe("done");
		expect(seen).toHaveLength(1);
		expect(seen[0]).toEqual({ name: "x", prompt: "line1\nline2" });
	});

	it("①c 失败信封翻译为 reject Error(raw.error.message)", async () => {
		const snippet = `
registerAskSchemas({ K: { type: "object" } });
return agent("n", "p").ask("K", "go");
`;
		await expect(
			runInNewClosureSandbox(injectLegacyShim(snippet), {
				agent: async () => ({ ok: false, error: { code: "step_failed", message: "member exploded" }, durationMs: 2 }),
			}),
		).rejects.toThrow(/step failed \(step_failed\): member exploded/);
	});

	it("② 非 legacy 脚本不受影响：源码逐字节透传，已注入源防重入", () => {
		const modern = `
// 新 API 形态：单对象恒信封调用
const r = await agent({ name: "reviewer", prompt: "review it", schema: { type: "object" } });
return r;
`;
		expect(isLegacyScriptSource(modern)).toBe(false);
		expect(injectLegacyShim(modern)).toBe(modern);
		expect(injectLegacyShim("")).toBe("");
		expect(isLegacyScriptSource(buildLegacyShimPreamble() + legacySnippet())).toBe(false);
	});

	it("③ 真实 merge.js 源求值：无桥即 ReferenceError（缺陷复现锚），桥后顶层干净越过注册行", async (ctx) => {
		const mergePath = join(workspaceWorkflowsDir(), "merge.js");
		if (!existsSync(mergePath)) {
			// workspace `.agents` symlink 缺席的环境（如 CI 裸 checkout）：显式出声跳过——
			// 本用例断言对象是仓外现役产物，缺席时无对象可断言（vitest skip 机制，非静默 return）。
			ctx.skip();
			return;
		}
		const source = readFileSync(mergePath, "utf8");
		expect(isLegacyScriptSource(source)).toBe(true);

		// 哨兵：merge.js 主流程在顶层（首个 phase() 调用才是业务执行起点），整跑会执行发布
		// 流程——phase 桩在首个调用抛哨兵截停。越过哨兵 = 顶层全部语句（含 L119
		// registerAskSchemas）已干净求值。
		const SENTINEL = "BAIL_AT_FIRST_PHASE";
		const bail = () => {
			throw new Error(SENTINEL);
		};

		// 负对照（无桥）：顶层 registerAskSchemas 调用即 ReferenceError（用户兼容核实条件的原始缺陷）
		await expect(runInNewClosureSandbox(source, { agent: async () => undefined, phase: bail })).rejects.toThrow(
			/registerAskSchemas is not defined/,
		);

		// 桥后：哨兵截停而非 ReferenceError——注册行干净执行
		await expect(runInNewClosureSandbox(injectLegacyShim(source), { agent: async () => undefined, phase: bail })).rejects.toThrow(
			new RegExp(SENTINEL),
		);
	});

	it("④ installLegacyScriptBridge：legacy 源走改写副本、modern 源原路径直通（实例级幂等）", async () => {
		const { mkdtempSync, writeFileSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const dir = mkdtempSync(join(tmpdir(), "wf2-bridge-test-"));
		try {
			const legacyPath = join(dir, "legacy-wf.js");
			writeFileSync(legacyPath, legacySnippet(), "utf8");
			const modernPath = join(dir, "modern-wf.js");
			writeFileSync(modernPath, "return $ARGS.v;", "utf8");

			const dispatches: Array<{ path: string; args: Record<string, unknown> }> = [];
			const seenSchema: Array<unknown> = [];
			const fakeEngine = {
				async startRun(input: { scriptPath: string; args: Record<string, unknown>; rootSessionId: string }) {
					// 模拟引擎对脚本源的消费：读入并执行（legacy 副本应含 shim；modern 原样）
					const src = readFileSync(input.scriptPath, "utf8");
					const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
					const fn = new AsyncFunction("$ARGS", "$CTX", "agent", "phase", "log", "signal", "require", src);
					const value = await fn(
						input.args,
						Object.freeze({ runId: "wf-bridge-test", workspace: dir }),
						async (o: unknown) => {
							seenSchema.push((o as { schema?: unknown }).schema);
							return { ok: true, value: "ok", rawText: "ok", durationMs: 1 };
						},
						() => undefined,
						() => undefined,
						new AbortController().signal,
						sandboxRequire,
					);
					dispatches.push({ path: input.scriptPath, args: input.args });
					return { runId: "wf-bridge-test", journalPath: join(dir, "j.jsonl"), workflowName: "t", value };
				},
			};
			installLegacyScriptBridge(fakeEngine as unknown as Parameters<typeof installLegacyScriptBridge>[0]);
			// 幂等：二次安装不重复包装
			installLegacyScriptBridge(fakeEngine as unknown as Parameters<typeof installLegacyScriptBridge>[0]);

			const legacyResult = (await fakeEngine.startRun({ rootSessionId: "s", scriptPath: legacyPath, args: {} })) as { value: { v: string } };
			expect(legacyResult.value.v).toBe("ok"); // .ask 解包值经 shim 翻译拿到
			expect(dispatches[0].path).not.toBe(legacyPath); // legacy 走改写临时副本
			expect(dispatches[0].path).toContain("wf2-legacy-");
			expect(seenSchema[0]).toMatchObject({ properties: { ok: { type: "boolean" } } });

			const modernResult = (await fakeEngine.startRun({ rootSessionId: "s", scriptPath: modernPath, args: { v: 42 } })) as { value: number };
			expect(modernResult.value).toBe(42);
			expect(dispatches[1].path).toBe(modernPath); // modern 原路径直通零改写
			expect(dispatches).toHaveLength(2);

			// 临时副本已回收（startRun 返回后 finally 清理）
			expect(existsSync(dispatches[0].path)).toBe(false);
		} finally {
			const { rmSync } = await import("node:fs");
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); // teardown 递归删除补 maxRetries：与在途异步写竞争时 ENOTEMPTY 满载 flake
		}
	});
});
