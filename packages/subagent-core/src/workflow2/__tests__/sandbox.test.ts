// sandbox.test.ts — Worker 沙箱 require 白名单契约（受控放行 / 禁令同步拒止）。
//
// mock 型测试：worker 源码 eval 进 node:worker_threads 线程（零文件零网络零真实
// LLM）；断言「线程内同步抛 sandbox_require_forbidden」经 error 消息回传。
// 直接消费 buildWorkerScript 产物（唯一拼接点），不二次包装宿主。

import { Worker } from "node:worker_threads";

import { describe, expect, it, vi } from "vitest";

import { WorkflowWorkerHost, type WorkerExitInfo } from "../sandbox/worker-host.ts";
import { buildWorkerScript, type WorkerDataPayload } from "../sandbox/worker-script-builder.ts";

/** 跑一段脚本并收集全部出站消息（return/error 即收束；exit/线程异常兜底 resolve）。 */
function runScript(scriptSource: string, timeoutMs = 15_000): Promise<Array<Record<string, unknown>>> {
	const payload: WorkerDataPayload = {
		scriptSource,
		args: { topic: "t" },
		ctx: { runId: "wf2-1700000000000-000000000000", workspace: process.cwd() },
	};
	const messages: Array<Record<string, unknown>> = [];
	return new Promise((resolve, reject) => {
		const worker = new Worker(buildWorkerScript(payload), {
			eval: true,
			// 与 worker-host.ts 同款结构化通道：args/ctx 走 workerData；scriptSource 内联进 eval 源码
			workerData: { args: payload.args, ctx: payload.ctx },
		});
		const timer = setTimeout(() => {
			void worker.terminate();
			reject(new Error(`worker did not settle within ${timeoutMs}ms; messages=${JSON.stringify(messages)}`));
		}, timeoutMs);
		const settle = (): void => {
			clearTimeout(timer);
			void worker.terminate();
			resolve(messages);
		};
		worker.on("message", (raw: unknown) => {
			messages.push(raw as Record<string, unknown>);
			const type = (raw as { type?: string }).type;
			if (type === "return" || type === "error") settle();
		});
		worker.on("error", (err: Error) => {
			// 线程级异常留痕（宿主侧吞事件防 uncaught；测试侧要看见失败原因）
			messages.push({ type: "__thread_error", code: "worker_thread_error", message: err.message });
			settle();
		});
		worker.on("exit", () => settle());
	});
}

const findMessage = (messages: Array<Record<string, unknown>>, type: string): Record<string, unknown> | undefined =>
	messages.find((m) => m.type === type);

describe("Worker 沙箱 require 白名单", () => {
	it("受控 require：内置白名单模块放行（node:fs 读到函数）", async () => {
		const messages = await runScript(`
			const fs = require("node:fs");
			return { hasStat: typeof fs.statSync === "function" };
		`);
		const ret = findMessage(messages, "return");
		expect(ret).toBeDefined();
		expect((ret as { value: { hasStat: boolean } }).value.hasStat).toBe(true);
	});

	it("相对路径 require 同步拒止（sandbox_require_forbidden）", async () => {
		const messages = await runScript(`
			require("./sibling.js");
			return "unreachable";
		`);
		const err = findMessage(messages, "error");
		expect(err).toBeDefined();
		expect(err?.code).toBe("sandbox_require_forbidden");
		expect(String(err?.message)).toContain("sibling.js");
	});

	it("bun:* 前缀 require 同步拒止", async () => {
		const messages = await runScript(`
			require("bun:ffi");
			return "unreachable";
		`);
		expect(findMessage(messages, "error")?.code).toBe("sandbox_require_forbidden");
	});

	it("module / node:module require 同步拒止", async () => {
		for (const id of ["module", "node:module"]) {
			const messages = await runScript(`
				require(${JSON.stringify(id)});
				return "unreachable";
			`);
			expect(findMessage(messages, "error")?.code).toBe("sandbox_require_forbidden");
		}
	});

	it("worker_threads / node:worker_threads require 同步拒止", async () => {
		for (const id of ["worker_threads", "node:worker_threads"]) {
			const messages = await runScript(`
				require(${JSON.stringify(id)});
				return "unreachable";
			`);
			expect(findMessage(messages, "error")?.code).toBe("sandbox_require_forbidden");
		}
	});

	it("globalThis.require 被冻结覆写为沙箱 require（逃逸通道封死）", async () => {
		const messages = await runScript(`
			const viaGlobal = globalThis.require;
			let code = "";
			try {
				viaGlobal("node:worker_threads");
			} catch (err) {
				code = err.code ?? "";
			}
			return { frozen: Object.getOwnPropertyDescriptor(globalThis, "require").writable === false, code };
		`);
		const ret = findMessage(messages, "return");
		expect(ret).toBeDefined();
		const value = ret?.value as { frozen: boolean; code: string };
		expect(value.frozen).toBe(true);
		expect(value.code).toBe("sandbox_require_forbidden");
	});

	it("$ARGS / $CTX 只读通道：args 与 ctx（runId/workspace）可达", async () => {
		const messages = await runScript(`
			return { topic: $ARGS.topic, runId: $CTX.runId, workspace: typeof $CTX.workspace };
		`);
		const ret = findMessage(messages, "return");
		const value = ret?.value as { topic: string; runId: string; workspace: string };
		expect(value.topic).toBe("t");
		expect(value.runId).toBe("wf2-1700000000000-000000000000");
		expect(value.workspace).toBe("string");
	});

	it("脚本 throw → error 消息（code=script_error；非禁令错误不冒充 sandbox_require_forbidden）", async () => {
		const messages = await runScript(`
			throw new Error("user script boom");
		`);
		const err = findMessage(messages, "error");
		expect(err?.code).toBe("script_error");
		expect(String(err?.message)).toContain("user script boom");
	});

	it("$ARGS / $CTX 只读：worker 侧重冻结（workerData 克隆丢 frozen 位，构建器在 worker 侧补冻结）", async () => {
		const messages = await runScript(`
			let ctxWrite = "no-throw";
			try {
				"use strict";
				$CTX.runId = "tampered";
				ctxWrite = "wrote";
			} catch (e) {
				ctxWrite = "threw";
			}
			return {
				ctxFrozen: Object.isFrozen($CTX),
				argsFrozen: Object.isFrozen($ARGS),
				ctxWrite,
				runIdUnchanged: $CTX.runId === "wf2-1700000000000-000000000000",
			};
		`);
		const ret = findMessage(messages, "return");
		const value = ret?.value as { ctxFrozen: boolean; argsFrozen: boolean; ctxWrite: string; runIdUnchanged: boolean };
		expect(value.ctxFrozen).toBe(true);
		expect(value.argsFrozen).toBe(true);
		expect(value.runIdUnchanged).toBe(true);
	});

	it("并发两次 agent()：第二次 step-call 携 pendingIndexes=[0,1]（I7 同名互斥的并发事实锚）", async () => {
		const payload: WorkerDataPayload = {
			scriptSource: `
				const a = agent({ prompt: "p1", name: "x", reuse: true });
				const b = agent({ prompt: "p2", name: "x", reuse: true });
				return await Promise.all([a, b]);
			`,
			args: { topic: "t" },
			ctx: { runId: "wf2-1700000000000-000000000000", workspace: process.cwd() },
		};
		const calls: Array<Record<string, unknown>> = [];
		const done = await new Promise<Array<Record<string, unknown>>>((resolve) => {
			const worker = new Worker(buildWorkerScript(payload), {
				eval: true,
				workerData: { args: payload.args, ctx: payload.ctx },
			});
			const timer = setTimeout(() => {
				void worker.terminate();
				resolve(calls);
			}, 5_000);
			worker.on("message", (raw: unknown) => {
				const msg = raw as Record<string, unknown>;
				if (msg.type === "step-call") {
					calls.push(msg);
					if (calls.length >= 2) {
						clearTimeout(timer);
						void worker.terminate();
						resolve(calls);
					}
				}
			});
			worker.on("error", () => {
				clearTimeout(timer);
				resolve(calls);
			});
			worker.on("exit", () => {
				clearTimeout(timer);
				resolve(calls);
			});
		});
		expect(done.length).toBe(2);
		const first = done[0] as { stepIndex: number; pendingIndexes?: number[] };
		const second = done[1] as { stepIndex: number; pendingIndexes?: number[] };
		expect(first.stepIndex).toBe(0);
		expect(first.pendingIndexes).toEqual([0]);
		expect(second.stepIndex).toBe(1);
		expect(second.pendingIndexes).toEqual([0, 1]);
	});
});

describe("WorkflowWorkerHost 线程级 error 载荷（run.settled.error 可操作化）", () => {
	it("线程级异常（eval 源码顶层 throw）→ onExit 携带 error 载荷（此前被空 catch 吞掉）", async () => {
		const exits: WorkerExitInfo[] = [];
		const host = new WorkflowWorkerHost({
			payload: { scriptSource: "return 1;", args: {}, ctx: {} },
			onMessage: () => {},
			onExit: (info) => exits.push(info),
			// 线程级故障注入：生成源码本身顶层 throw（脚本语法错误位置在载荷里）
			buildSource: () => 'throw new Error("worker thread boom at script.js:1:1");',
		});
		host.start();
		await vi.waitUntil(() => host.isExited, { timeout: 2_000, interval: 20 });
		expect(exits).toHaveLength(1);
		expect(exits[0]?.exitCode).not.toBe(0);
		expect(exits[0]?.error).toContain("worker thread boom");
	});

	it("正常退出（无 error 事件）→ onExit 不携带 error 字段", async () => {
		const exits: WorkerExitInfo[] = [];
		const host = new WorkflowWorkerHost({
			payload: { scriptSource: "return 1;", args: {}, ctx: {} },
			onMessage: () => {},
			onExit: (info) => exits.push(info),
			buildSource: () => "setTimeout(() => {}, 5);",
		});
		host.start();
		await vi.waitUntil(() => host.isExited, { timeout: 2_000, interval: 20 });
		expect(exits).toHaveLength(1);
		expect(exits[0]?.error).toBeUndefined();
	});
});

describe("Worker return 值 JSON 归一（BL-MF1 回归锚：BigInt 曾在宿主侧落盘时炸结算）", () => {
	it("BigInt 载荷 → 归一为 \"<digits>n\" 字符串，宿主侧 JSON.stringify 不再抛", async () => {
		const messages = await runScript(`
			return { n: 10n, plain: "x" };
		`);
		const ret = findMessage(messages, "return");
		expect(ret).toBeDefined();
		const value = (ret as { value: { n: string; plain: string } }).value;
		expect(value.n).toBe("10n");
		expect(value.plain).toBe("x");
		expect(() => JSON.stringify(value)).not.toThrow();
	});

	it("循环引用 → [Circular] 标记（结构化克隆放行、JSON.stringify 抛错的另一族）", async () => {
		const messages = await runScript(`
			const node = { name: "a" };
			node.self = node;
			return node;
		`);
		const ret = findMessage(messages, "return");
		expect(ret).toBeDefined();
		const value = (ret as { value: { name: string; self: string } }).value;
		expect(value.name).toBe("a");
		expect(value.self).toBe("[Circular]");
		expect(() => JSON.stringify(value)).not.toThrow();
	});

	it("JSON 原生可序列化 return 原样直通（Date 本体保留，不被归一 walk 摊平）", async () => {
		const messages = await runScript(`
			return { at: new Date(0), m: "ok" };
		`);
		const ret = findMessage(messages, "return");
		expect(ret).toBeDefined();
		const value = (ret as { value: { at: unknown; m: string } }).value;
		expect(value.m).toBe("ok");
		// 直通证据：结构化克隆保 Date 本体；若误走归一 walk，Date 会被 Object.entries 摊平成 {}
		expect(value.at instanceof Date).toBe(true);
		expect(JSON.stringify(value)).toContain("1970-01-01");
	});
});
