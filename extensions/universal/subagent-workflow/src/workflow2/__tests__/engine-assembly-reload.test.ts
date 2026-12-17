/**
 * workflow2 引擎装配的 reload 语义（card-03-A3）。
 *
 * 断言面 = 对外可观察不变量：同一进程内 factory 重跑（含 pi reload 重求值整个模块，
 * 见 engine-assembly.ts 的 PROCESS_SLOT_KEY 注释）必须复用同一个 Workflow2Engine
 * 实例——引擎与 journal 单写者一一对应，第二个实例会让旧引擎的在途 run 变成
 * 不可中止、不可中断、且与新实例 seq 相撞的僵尸。
 *
 * 本文件只驱动装配 seam（不 mock 被测代码自身）；跨世代重载用 vi.resetModules()
 * 模拟——它让下一次动态 import 重新求值模块图，与 jiti `moduleCache:false` 的
 * reload 形态等价。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	_resetWorkflow2AssemblyForTest,
	assembleWorkflow2,
	bindRootSessionId,
	bindWorkflow2Factory,
	getWorkflow2Assembly,
} from "../engine-assembly.ts";

const ROOT_SESSION_ID = "01a26ff7-7cba-77c1-b1f8-8fcf7d103167";

/** 最小 pi 句柄：装配只持引用，端口在事件发生时才触碰（本用例不触发端口）。 */
function fakePi(tag: string): ExtensionAPI {
	return {
		tag,
		on: () => {
			/* no-op */
		},
		appendEntry: () => {
			/* no-op */
		},
		registerTool: () => {
			/* no-op */
		},
		registerCommand: () => {
			/* no-op */
		},
		registerMessageRenderer: () => {
			/* no-op */
		},
		events: { emit: () => {}, on: () => {} },
	} as unknown as ExtensionAPI;
}

function fakeCtx(): ExtensionContext {
	return {
		mode: "rpc",
		sessionManager: { getSessionId: () => ROOT_SESSION_ID },
	} as unknown as ExtensionContext;
}

beforeEach(() => {
	_resetWorkflow2AssemblyForTest();
});

afterEach(() => {
	_resetWorkflow2AssemblyForTest();
});

describe("workflow2 引擎装配 reload 语义", () => {
	it("同世代 factory 重跑复用既有引擎实例（不产生第二个 journal 写者）", () => {
		const firstPi = fakePi("first");
		const first = assembleWorkflow2(firstPi);
		bindWorkflow2Factory(firstPi, first);
		bindRootSessionId(fakeCtx());
		expect(getWorkflow2Assembly().rootSessionId).toBe(ROOT_SESSION_ID);

		const secondPi = fakePi("reloaded");
		const second = assembleWorkflow2(secondPi);
		bindWorkflow2Factory(secondPi, second);

		expect(second).toBe(first);
		expect(getWorkflow2Assembly().engine).toBe(first);
		// reload 后 rootSessionId 清空，session_start 重绑（此刻即重绑窗口）。
		expect(getWorkflow2Assembly().rootSessionId).toBeUndefined();
		bindRootSessionId(fakeCtx());
		expect(getWorkflow2Assembly().rootSessionId).toBe(ROOT_SESSION_ID);
	});

	it("模块世代重载（jiti 重新求值）仍复用进程槽里的同一引擎实例", async () => {
		const firstPi = fakePi("generation-1");
		const first = assembleWorkflow2(firstPi);
		bindWorkflow2Factory(firstPi, first);

		vi.resetModules();
		// 新一代模块实例：模块级变量归零，只有 globalThis 的 Symbol.for 槽跨世代存活。
		const nextGeneration = await import("../engine-assembly.ts");
		const reloadedPi = fakePi("generation-2");
		const reloaded = nextGeneration.assembleWorkflow2(reloadedPi);
		nextGeneration.bindWorkflow2Factory(reloadedPi, reloaded);

		expect(reloaded).toBe(first);
		expect(nextGeneration.getWorkflow2Assembly().engine).toBe(first);
		nextGeneration.bindRootSessionId(fakeCtx());
		expect(nextGeneration.getWorkflow2Assembly().rootSessionId).toBe(ROOT_SESSION_ID);
	});

	it("槽被清空（新进程语义）后才允许创建新引擎", () => {
		const engine = assembleWorkflow2(fakePi("one"));
		expect(getWorkflow2Assembly().engine).toBe(engine);

		_resetWorkflow2AssemblyForTest();
		expect(() => getWorkflow2Assembly()).toThrow(/engine not assembled yet/);

		const fresh = assembleWorkflow2(fakePi("two"));
		expect(fresh).not.toBe(engine);
	});
});
