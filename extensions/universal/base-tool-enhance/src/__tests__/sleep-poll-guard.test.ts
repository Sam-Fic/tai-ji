// src/__tests__/sleep-poll-guard.test.ts —— G3-1 第 3 项 sleep 盲等轮询拦截谓词矩阵。
// 全部为档①同步逻辑（纯函数进出，零 fs / 零定时器 / 零进程）。
// 拒绝矩阵与放行矩阵逐条对应设计文档 §5.3 G3-1「误伤边界收窄」的合法/非法形态表。
import { describe, expect, it } from "vitest";

import {
	buildSleepPollRejection,
	hasWaitableActiveWork,
	isBareSleepCommand,
	isBackgroundTaskPollLoop,
	isSleepPollingPattern,
	type WaitableWorkInput,
} from "../background/sleep-poll-guard.ts";

/** Source ① 任务投影工厂（只填判定所需字段）。 */
function task(overrides: Partial<{ taskId: string; command: string; sessionId: string; state: string }> = {}) {
	return {
		taskId: overrides.taskId ?? "bt-1",
		command: overrides.command ?? "npx vitest run",
		sessionId: overrides.sessionId ?? "sess-1",
		state: overrides.state ?? "running",
	};
}

/** pending:register entry 构造（落盘形态：customType + data，与 emit 契约一致）。 */
function registerEntry(data: {
	id: string;
	type?: string;
	name?: string;
	sessionId?: string;
	kind?: string;
}) {
	return {
		customType: "pending:register",
		data: {
			id: data.id,
			type: data.type ?? "subagent",
			name: data.name ?? data.id,
			status: "active",
			registeredAt: 1700000000000,
			sessionId: data.sessionId ?? "sess-1",
			...(data.kind !== undefined ? { kind: data.kind } : {}),
		},
	};
}

/** pending:unregister entry 构造（注销落盘，抵消同 id register）。 */
function unregisterEntry(id: string) {
	return {
		customType: "pending:unregister",
		data: { id, reason: "completed" },
	};
}

function input(overrides: Partial<WaitableWorkInput> = {}): WaitableWorkInput {
	return {
		tasks: overrides.tasks ?? [],
		entries: overrides.entries ?? [],
		currentSessionId: overrides.currentSessionId ?? "sess-1",
	};
}

describe("拒绝矩阵：isSleepPollingPattern 为真（裸 sleep + 后台任务轮询循环）", () => {
	const cases: Array<[string, string]> = [
		["sleep 30", "裸 sleep"],
		["sleep 5; sleep 5", "连续裸 sleep"],
		["while true; do sleep 10; done", "true 头 + 纯 sleep 体"],
		["for i in $(seq 60); do sleep 5; tail -n 5 background-tasks/bt-1.log; done", "计数器头 + 读 bg 日志"],
		["while true; do sleep 2; ps aux | grep node; done", "true 头 + ps 管道"],
		["until [ -f background-tasks/done ]; do sleep 3; ls background-tasks/*.log; done", "bg 条件头 + ls bg"],
		[
			"while true; do sleep 5; if grep -q DONE background-tasks/bt-1.log; then break; fi; done",
			"体内 if/fi + grep bg",
		],
		["while kill -0 12345; do sleep 1; jobs; done", "kill -0 头 + jobs"],
	];
	for (const [command, label] of cases) {
		it(`${label}: ${command}`, () => {
			expect(isSleepPollingPattern(command)).toBe(true);
		});
	}
});

describe("放行矩阵：isSleepPollingPattern 为假（就绪等待 / 真实业务脚本 / 非轮询形态）", () => {
	const cases: Array<[string, string]> = [
		[
			"for i in $(seq 30); do sleep 1; grep -q READY /tmp/srv.log && break; done",
			"读非 bg 文件的就绪循环（误伤边界收窄的标志性形态）",
		],
		["sleep 2 && cat /tmp/probe.out", "短 sleep + 读探针输出（非裸 sleep）"],
		["while ! nc -z localhost 8080; do sleep 1; done", "端口就绪循环"],
		["while ! curl -sf localhost:8080/health > /dev/null; do sleep 1; done", "HTTP 健康检查循环"],
		["for f in a b c; do sleep 1; cat /etc/hosts; done", "计数器头 + 读系统文件"],
		["node scripts/wait-for-it.mjs", "真实等待脚本（无 sleep 字面量）"],
		["", "空命令"],
		["sleep 1 && npm run build && npx vitest run --coverage", "真实业务脚本链"],
	];
	for (const [command, label] of cases) {
		it(`${label}: ${command}`, () => {
			expect(isSleepPollingPattern(command)).toBe(false);
		});
	}
});

describe("isBareSleepCommand 细分语义", () => {
	it("纯 sleep 带1秒单位小数形态", () => {
		expect(isBareSleepCommand("sleep 1.5")).toBe(true);
		expect(isBareSleepCommand("sleep 2m")).toBe(true);
	});
	it("含任一非 sleep 语句即假", () => {
		expect(isBareSleepCommand("sleep 5; cat background-tasks/bt-1.log")).toBe(false);
	});
	it("空串/纯分隔符为假（空命令不归本拦截）", () => {
		expect(isBareSleepCommand("")).toBe(false);
		expect(isBareSleepCommand(";;")).toBe(false);
	});
});

describe("isBackgroundTaskPollLoop 细分语义", () => {
	it("无循环为假", () => {
		expect(isBackgroundTaskPollLoop("sleep 30")).toBe(false);
	});
	it("残缺循环（缺 done）为假——交 shell 报错", () => {
		expect(isBackgroundTaskPollLoop("while true; do sleep 1;")).toBe(false);
	});
	it("循环体出现非允许语句（读非 bg 文件）为假", () => {
		expect(isBackgroundTaskPollLoop("while true; do sleep 1; cat /etc/hosts; done")).toBe(false);
	});
	it("中性体（echo 进度 + break）仍算轮询体", () => {
		expect(isBackgroundTaskPollLoop("while true; do sleep 5; echo waiting; break; done")).toBe(true);
	});
});

describe("hasWaitableActiveWork：Source ①（本包 task-store 活跃任务）", () => {
	it("本会话活跃 bash 任务 → 真，收集 taskId", () => {
		const result = hasWaitableActiveWork(input({ tasks: [task()] }));
		expect(result.waitable).toBe(true);
		expect(result.taskIds).toEqual(["bt-1"]);
	});
	it("他会话任务 → 假", () => {
		expect(hasWaitableActiveWork(input({ tasks: [task({ sessionId: "sess-2" })] })).waitable).toBe(false);
	});
	it("终态任务（exited）→ 假", () => {
		expect(hasWaitableActiveWork(input({ tasks: [task({ state: "exited" })] })).waitable).toBe(false);
	});
	it("终态任务（orphaned）→ 假", () => {
		expect(hasWaitableActiveWork(input({ tasks: [task({ state: "orphaned" })] })).waitable).toBe(false);
	});
	it("命中 force-longrun 的命令（pnpm dev）→ 假（dev server 无自然退出点，不当等待对象）", () => {
		expect(
			hasWaitableActiveWork(input({ tasks: [task({ command: "pnpm dev", taskId: "bt-dev" })] })).waitable,
		).toBe(false);
	});
	it("命中 force-test 的命令照常计入（有自然退出点，正是盲等高发场景）", () => {
		expect(
			hasWaitableActiveWork(input({ tasks: [task({ command: "npx vitest run", taskId: "bt-t" })] })).waitable,
		).toBe(true);
	});
	it("未知状态串按非终态处理（无法证明已结束就不当已结束）", () => {
		expect(hasWaitableActiveWork(input({ tasks: [task({ state: "???" })] })).waitable).toBe(true);
	});
});

describe("hasWaitableActiveWork：Source ②（session entries pending 差集）", () => {
	it("本会话活跃 subagent 登记 → 真", () => {
		expect(
			hasWaitableActiveWork(input({ entries: [registerEntry({ id: "sa-1", type: "subagent" })] })).waitable,
		).toBe(true);
	});
	it("type=bash 跳过（bash 域归 Source ① 唯一裁决）", () => {
		expect(
			hasWaitableActiveWork(input({ entries: [registerEntry({ id: "bt-9", type: "bash" })] })).waitable,
		).toBe(false);
	});
	it("kind=lifetime 跳过（长存会话死亡债权非等待对象）", () => {
		expect(
			hasWaitableActiveWork(
				input({ entries: [registerEntry({ id: "life-1", type: "session", kind: "lifetime" })] }),
			).waitable,
		).toBe(false);
	});
	it("他会话 sessionId 跳过（fork 继承残留）", () => {
		expect(
			hasWaitableActiveWork(
				input({ entries: [registerEntry({ id: "sa-2", sessionId: "parent-sess" })] }),
			).waitable,
		).toBe(false);
	});
	it("register 被 pending:unregister 抵消 → 假", () => {
		expect(
			hasWaitableActiveWork(
				input({
					entries: [registerEntry({ id: "sa-3" }), unregisterEntry("sa-3")],
				}),
			).waitable,
		).toBe(false);
	});
	it("缺 type 视为可等待", () => {
		const entry = {
			customType: "pending:register",
			data: {
				id: "odd-1",
				name: "odd-1",
				status: "active",
				registeredAt: 1700000000000,
				sessionId: "sess-1",
			},
		};
		expect(hasWaitableActiveWork(input({ entries: [entry] })).waitable).toBe(true);
	});
});

describe("hasWaitableActiveWork：两源合集语义", () => {
	it("两源皆空 → 假", () => {
		const result = hasWaitableActiveWork(input());
		expect(result.waitable).toBe(false);
		expect(result.taskIds).toEqual([]);
	});
	it("任一来源非空 → 真", () => {
		expect(
			hasWaitableActiveWork(
				input({ entries: [registerEntry({ id: "sa-4" })], tasks: [task({ sessionId: "other" })] }),
			).waitable,
		).toBe(true);
	});
});

describe("buildSleepPollRejection：文案契约", () => {
	it("含任务 id（最多 3 个）与 collect_results 指引", () => {
		const text = buildSleepPollRejection(["bt-a", "bt-b", "bt-c", "bt-d"]);
		expect(text).toContain("bt-a");
		expect(text).toContain("bash_output {task_id:\"<id>\"}");
		expect(text).toContain("collect_results");
		// 只列前 3 个 id
		expect(text).not.toContain("bt-d");
	});
	it("含直接结束本轮等唤醒的一步替代，无「稍后重试」类措辞", () => {
		const text = buildSleepPollRejection(["bt-a"]);
		expect(text).toContain("End this turn now");
		expect(text).toContain("completion notification");
		expect(/retry later|wait and retry|re-?sleep/i.test(text)).toBe(false);
	});
	it("空 id 列表（仅 Source ② 命中）退化为无 id 文案", () => {
		const text = buildSleepPollRejection([]);
		expect(text).toContain("collect_results");
		expect(text).not.toContain("task_id");
	});
});
