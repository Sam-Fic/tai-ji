// src/__tests__/ext-guards.test.ts
//
// oncePerProcess 单测——验收条款逐条对应（u-guards-pkg ①；失败语义按加固审查裁决
// 修订为「失败不缓存、下次调用可重试」）：
//   a. key 隔离去重：不同 key 互不影响，各自首次调用执行
//   b. 同 key 双调 fn 仅执行一次
//   c. fn 抛错不吞不包装，且不缓存——同 key 再调重新执行（可重试）
//   d. 结果缓存形态：值原样重放（严格同一引用）、Promise 实例重放
//   e. rejected Promise：落定后释放 key，下次调用重新执行
//
// 模块级 Map 是被测状态：测试间共享，每个用例用全文件唯一的 key 隔离。

import { describe, expect, it, vi } from "vitest";

import { oncePerProcess } from "../index.ts";
import {
	isEnoentError,
	isErrnoWithCode,
	isRecord,
	isSubagentProcess,
	isTaijiGuiHost,
	isTaijiHost,
	TAIJI_GUI_HOST_ENV,
} from "../index.ts";

describe("oncePerProcess", () => {
	it("同 key 双调：fn 仅执行一次，两次返回同一结果", () => {
		const fn = vi.fn(() => ({ marker: "result" }));

		const first = oncePerProcess("dedupe:same-key", fn);
		const second = oncePerProcess("dedupe:same-key", fn);

		expect(fn).toHaveBeenCalledTimes(1);
		expect(second).toBe(first);
	});

	it("key 隔离：不同 key 互不影响，各自首次调用执行", () => {
		const fnA = vi.fn(() => "a");
		const fnB = vi.fn(() => "b");

		// 先各消费一次 keyA（含二次调用确认去重），keyB 的首次调用不受影响
		expect(oncePerProcess("dedupe:key-a", fnA)).toBe("a");
		expect(oncePerProcess("dedupe:key-a", fnA)).toBe("a");
		expect(oncePerProcess("dedupe:key-b", fnB)).toBe("b");

		expect(fnA).toHaveBeenCalledTimes(1);
		expect(fnB).toHaveBeenCalledTimes(1);
	});

	it("fn 同步抛错：错误原样上抛（不吞不包装），不写缓存——同 key 再调重新执行（可重试）", () => {
		const boom = new Error("reap failed");
		let attempts = 0;
		const fn = vi.fn(() => {
			attempts += 1;
			if (attempts === 1) throw boom;
			return "recovered";
		});

		expect(() => oncePerProcess("dedupe:throws-retry", fn)).toThrow(boom);
		expect(fn).toHaveBeenCalledTimes(1);

		// 失败不缓存：下次同 key 调用重新执行 fn，成功结果照常缓存
		expect(oncePerProcess("dedupe:throws-retry", fn)).toBe("recovered");
		expect(fn).toHaveBeenCalledTimes(2);
		// 成功后去重恢复：不再执行
		expect(oncePerProcess("dedupe:throws-retry", fn)).toBe("recovered");
		expect(fn).toHaveBeenCalledTimes(2);
	});

	it("async fn 抛错：rejected Promise 落定后释放 key——下次调用重新执行（可重试）", async () => {
		const boom = new Error("async reap failed");
		let attempts = 0;
		const fn = vi.fn(async () => {
			attempts += 1;
			if (attempts === 1) throw boom;
			return "recovered";
		});

		const first = oncePerProcess("dedupe:async-rejected-retry", fn);
		// 先 attach 断言再消费，避免 unhandledRejection
		await expect(first).rejects.toThrow(boom);
		expect(fn).toHaveBeenCalledTimes(1);

		// rejection 已落定、key 已释放：下次调用重新执行 fn
		const second = oncePerProcess("dedupe:async-rejected-retry", fn);
		expect(second).not.toBe(first);
		await expect(second).resolves.toBe("recovered");
		expect(fn).toHaveBeenCalledTimes(2);
	});

	it("async fn：rejection 落定前的同 key 双调仍重放同一实例（落定后释放）", async () => {
		const boom = new Error("async reap failed");
		const fn = vi.fn(async () => {
			throw boom;
		});

		const first = oncePerProcess("dedupe:async-inflight", fn);
		// 落定前第二次调用：同一 Promise 实例（在途去重不双跑）
		const second = oncePerProcess("dedupe:async-inflight", fn);
		expect(second).toBe(first);
		// 先 attach 断言再消费，避免 unhandledRejection
		const firstRejection = expect(first).rejects.toThrow(boom);
		await firstRejection;
		await Promise.resolve(); // 让释放 handler 的微任务走完
		expect(fn).toHaveBeenCalledTimes(1);

		// 落定后第三次调用：key 已释放，fn 重新执行
		const third = oncePerProcess("dedupe:async-inflight", fn);
		expect(third).not.toBe(first);
		await expect(third).rejects.toThrow(boom);
		expect(fn).toHaveBeenCalledTimes(2);
	});

	it("结果缓存形态：对象返回值严格同一引用（重放非重新求值）", () => {
		const shared = { id: 1 };
		const fn = vi.fn(() => shared);

		const first = oncePerProcess("dedupe:object-ref", fn);
		const second = oncePerProcess("dedupe:object-ref", fn);

		expect(first).toBe(shared);
		expect(second).toBe(shared);
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("async fn：resolved Promise 实例重放（同一 toBe 实例）", async () => {
		const fn = vi.fn(async () => "settled");

		const first = oncePerProcess("dedupe:async-resolved", fn);
		const second = oncePerProcess("dedupe:async-resolved", fn);

		expect(second).toBe(first);
		await expect(first).resolves.toBe("settled");
		await expect(second).resolves.toBe("settled");
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("fn 返回 undefined：值仍被缓存（不因 undefined 误判未执行）", () => {
		const fn = vi.fn(() => undefined);

		const first = oncePerProcess("dedupe:undefined-value", fn);
		const second = oncePerProcess("dedupe:undefined-value", fn);

		expect(first).toBeUndefined();
		expect(second).toBeUndefined();
		expect(fn).toHaveBeenCalledTimes(1);
	});
});

// ======== 来源：predicates.test.ts（增长门并簇：isRecord / isEnoentError /
// isErrnoWithCode / isSubagentProcess / isTaijiHost / isTaijiGuiHost 全节原样并入）========

describe("isRecord", () => {
	it("对象 true", () => {
		expect(isRecord({})).toBe(true);
		expect(isRecord({ key: "value" })).toBe(true);
	});

	it("null false", () => {
		expect(isRecord(null)).toBe(false);
	});

	it("undefined false", () => {
		expect(isRecord(undefined)).toBe(false);
	});

	it("数组 false（排数组钉值——Record 语义不含数组）", () => {
		expect(isRecord([])).toBe(false);
		expect(isRecord([{ a: 1 }])).toBe(false);
	});

	it("字符串 false", () => {
		expect(isRecord("text")).toBe(false);
	});
});

describe("isEnoentError", () => {
	it("Error 带 code=ENOENT true（Node fs 错误的构造形态）", () => {
		expect(isEnoentError(Object.assign(new Error("no such file"), { code: "ENOENT" }))).toBe(
			true,
		);
	});

	it("普通 Error false（无 code 属性）", () => {
		expect(isEnoentError(new Error("x"))).toBe(false);
	});

	it("code 为其他值 false", () => {
		expect(isEnoentError(Object.assign(new Error("denied"), { code: "EACCES" }))).toBe(false);
	});

	it("非 Error 对象带 code=ENOENT false（严版：宽版才接受的形态）", () => {
		expect(isEnoentError({ code: "ENOENT" })).toBe(false);
	});

	it("undefined false", () => {
		expect(isEnoentError(undefined)).toBe(false);
	});
});

describe("isErrnoWithCode", () => {
	it("Error 带 code=期望值 true（Node fs 错误的构造形态）", () => {
		expect(isErrnoWithCode(Object.assign(new Error("exists"), { code: "EEXIST" }), "EEXIST")).toBe(
			true,
		);
	});

	it("code 为其他值 false", () => {
		expect(isErrnoWithCode(Object.assign(new Error("exists"), { code: "EEXIST" }), "EACCES")).toBe(
			false,
		);
	});

	it("普通 Error false（无 code 属性）", () => {
		expect(isErrnoWithCode(new Error("x"), "EEXIST")).toBe(false);
	});

	it("非 Error 对象带同名 code false（与 isEnoentError 同一严版口径）", () => {
		expect(isErrnoWithCode({ code: "EEXIST" }, "EEXIST")).toBe(false);
	});

	it("undefined false", () => {
		expect(isErrnoWithCode(undefined, "EEXIST")).toBe(false);
	});
});

describe("isSubagentProcess", () => {
	it("TAIJI_AGENT_SUBAGENT=1 命中（引擎 spawn 链恒注入的现行标记）", () => {
		expect(isSubagentProcess({ TAIJI_AGENT_SUBAGENT: "1" })).toBe(true);
	});

	it("值非 \"1\" 不命中（标记必须是引擎注入的字面 \"1\"）", () => {
		expect(isSubagentProcess({ TAIJI_AGENT_SUBAGENT: "0" })).toBe(false);
		expect(isSubagentProcess({ TAIJI_AGENT_SUBAGENT: "" })).toBe(false);
		expect(isSubagentProcess({ TAIJI_AGENT_SUBAGENT: "true" })).toBe(false);
	});

	it("缺失不命中（顶层会话 → 消费方不降级）", () => {
		expect(isSubagentProcess({})).toBe(false);
	});

	it("env 参数注入隔离：传入的 env 与宿主 process.env 无关（宿主即使带标记，空 env 也不命中）", () => {
		const saved = process.env.TAIJI_AGENT_SUBAGENT;
		try {
			process.env.TAIJI_AGENT_SUBAGENT = "1";
			// 显式传 env：宿主的标记不渗透，判据只看参数
			expect(isSubagentProcess({})).toBe(false);
			expect(isSubagentProcess({ TAIJI_AGENT_SUBAGENT: "1" })).toBe(true);
		} finally {
			if (saved === undefined) delete process.env.TAIJI_AGENT_SUBAGENT;
			else process.env.TAIJI_AGENT_SUBAGENT = saved;
		}
	});

	it("缺省参数读 process.env（不传 env 时以宿主环境为判据）", () => {
		const saved = process.env.TAIJI_AGENT_SUBAGENT;
		try {
			process.env.TAIJI_AGENT_SUBAGENT = "1";
			expect(isSubagentProcess()).toBe(true);
			delete process.env.TAIJI_AGENT_SUBAGENT;
			expect(isSubagentProcess()).toBe(false);
		} finally {
			if (saved === undefined) delete process.env.TAIJI_AGENT_SUBAGENT;
			else process.env.TAIJI_AGENT_SUBAGENT = saved;
		}
	});

	it("旧 PI_SUBAGENT_* 身份键不再命中（[HISTORICAL] D4 重锚前两键任一存在即命中；引擎协议化后无写入方，宁缺勿污）", () => {
		expect(isSubagentProcess({ PI_SUBAGENT_MAIN_SESSION_ID: "s1" })).toBe(false);
		expect(isSubagentProcess({ PI_SUBAGENT_SELF_SUBAGENT_ID: "r1" })).toBe(false);
		expect(isSubagentProcess({ PI_SUBAGENT_MAIN_SESSION_ID: "s1", PI_SUBAGENT_SELF_SUBAGENT_ID: "r1" })).toBe(
			false,
		);
	});
});

describe("isTaijiHost / isTaijiGuiHost", () => {
	// 谓词读活 env（每次调用时取 process.env，不缓存），用 saved/finally 操纵恢复；
	// 键经 TAIJI_GUI_HOST_ENV 常量取值（常量改值时测试自动跟随，防键名漂移）
	function withEnv(value: string | undefined, fn: () => void): void {
		const key = TAIJI_GUI_HOST_ENV;
		const saved = process.env[key];
		try {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
			fn();
		} finally {
			if (saved === undefined) delete process.env[key];
			else process.env[key] = saved;
		}
	}

	it("env 信号缺失 = 非宿主（mode 无关）", () => {
		withEnv(undefined, () => {
			expect(isTaijiHost()).toBe(false);
			expect(isTaijiGuiHost({ mode: "rpc" })).toBe(false);
		});
	});

	it("env=1 但 mode 非 rpc（TUI / json / print）= 非 GUI 宿主（env 泄漏形态，禁入 select）", () => {
		withEnv("1", () => {
			expect(isTaijiHost()).toBe(true);
			expect(isTaijiGuiHost({ mode: "tui" })).toBe(false);
			expect(isTaijiGuiHost({ mode: "json" })).toBe(false);
			expect(isTaijiGuiHost({ mode: "print" })).toBe(false);
		});
	});

	it("env=1 + rpc = taiji GUI 宿主", () => {
		withEnv("1", () => {
			expect(isTaijiGuiHost({ mode: "rpc" })).toBe(true);
		});
	});

	it("env 非 \"1\" 值 = 非宿主（严格等值判定）", () => {
		withEnv("0", () => {
			expect(isTaijiHost()).toBe(false);
		});
	});
});
