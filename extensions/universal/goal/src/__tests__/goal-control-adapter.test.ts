/**
 * goal_control adapter 测试 — handler 用 fake ports
 *
 * 覆盖 #3 验收：
 * - complete: active/paused 检查 + evidence 必填 + finalizeAndPersist（status→complete + history；
 *   paused→complete 为 2026-12 diff-review2 用户裁决补边：paused 下判定已达成可直接终态化）
 * - report_blocked: active 检查 + reason 必填 + tickState + transitionStatus(active→blocked) + persistState
 *
 * 全解耦后不再测 todo 前置检查（checkCompletePrerequisites / buildProgressInput / findIncompleteTodos 已删）。
 * complete 不做 todo 完成硬检查——AI 自行判断（prompt 软建议）。
 *
 * 不 import Pi SDK（handler 接收 ServicePorts，纯逻辑）。
 *
 * goal-control-prompt.test.ts（工具声明文本单源锁）已并入本文件（test-growth
 * cpuSeconds 棘轮，2026-12-14）：同源 adapter 的行为断言与声明文本锁共享同一装载图。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
	handleCancel,
	handleComplete,
	handleResume,
	handleCreate,
	handleReportBlocked,
} from "../adapters/goal-control-adapter";
import { createGoalState } from "../engine/goal";
import type { GoalRuntimeState } from "../engine/types";
import type { UiPort } from "../ports";
import type { ServicePorts } from "../service";
import { createGoalSession } from "../session";

// ── Fake Ports ───────────────────────────────────────

function makeFakePorts(): ServicePorts & {
	states: GoalRuntimeState[];
	history: unknown[];
	notifications: Array<{ text: string; level: string }>;
} {
	const states: GoalRuntimeState[] = [];
	const history: unknown[] = [];
	const notifications: Array<{ text: string; level: string }> = [];
	return {
		states,
		history,
		notifications,
		persistence: {
			appendState: (s) => {
				states.push(s);
			},
			appendHistory: (e) => {
				history.push(e);
			},
		},
		ui: {
			setWidget: () => {},
			setStatus: () => {},
			notify: (text, level) => {
				notifications.push({ text, level });
			},
			hasUI: true,
			// widget 渲染读 UiPort.theme（ports.ts 的 uiPort 同样以 theme 嵌套成员提供）
			theme: {
				fg: (_color: string, text: string) => text,
				bold: (text: string) => text,
			},
		} as UiPort,
		messaging: {
			sendContextMessage: () => {},
		},
		session: {
			getEntries: () => [],
		},
	};
}

const activeState = (overrides: Partial<GoalRuntimeState> = {}): GoalRuntimeState => ({
	...createGoalState("test"),
	...overrides,
});

// ── handleComplete ───────────────────────────────────

describe("handleComplete — active 检查 + evidence + finalizeAndPersist", () => {
	it("active + evidence → status complete + 写 history", () => {
		const session = createGoalSession();
		session.state = activeState();
		const ports = makeFakePorts();

		const details = handleComplete({ action: "complete", evidence: "tests pass" }, session, ports);

		expect(details.action).toBe("complete");
		expect(details.status).toBe("complete");
		expect(session.state!.status).toBe("complete");
		// finalizeAndPersist 写 history（FR-8.7）
		expect(ports.history).toHaveLength(1);
		expect(ports.notifications[0]?.level).toBe("info");
	});

	it("paused + evidence → complete 成功（paused→complete 边）+ history 落盘", () => {
		const session = createGoalSession();
		session.state = activeState({ status: "paused" });
		const ports = makeFakePorts();

		const details = handleComplete(
			{ action: "complete", evidence: "objective already met before pause" },
			session,
			ports,
		);

		expect(details).toMatchObject({ action: "complete", status: "complete" });
		expect(session.state?.status).toBe("complete");
		// finalizeAndPersist：history 落盘（FR-8.7 所有终态写 history）+ 状态落盘
		expect(ports.history).toHaveLength(1);
		expect(ports.states.at(-1)?.status).toBe("complete");
		expect(ports.notifications[0]?.level).toBe("info");
	});

	it("blocked → throw（机器无 blocked→complete 边：阻塞态须先 resume 或 cancel）", () => {
		const session = createGoalSession();
		session.state = activeState({ status: "blocked" });
		expect(() => handleComplete({ action: "complete", evidence: "x" }, session, makeFakePorts())).toThrow(
			/Only an active or paused goal can be completed/,
		);
	});

	it("evidence 空 → throw", () => {
		const session = createGoalSession();
		session.state = activeState();
		expect(() =>
			handleComplete({ action: "complete", evidence: "   " }, session, makeFakePorts()),
		).toThrow(/evidence/);
	});

	it("evidence undefined → throw（schema 降级后 handler 唯一兜底：'required' 错误）", () => {
		const session = createGoalSession();
		session.state = activeState();
		expect(() => handleComplete({ action: "complete" }, session, makeFakePorts())).toThrow(
			/evidence.*required/,
		);
	});
});

// ── handleCreate ─────────────────────────────────────

describe("handleCreate — objective/successCriteria 必填（handler 运行时校验）+ slug 真 optional + 非终态检查 + createGoal", () => {
	it("无旧 goal + slug + objective → status active + slug 写入 + 持久化 + notify", () => {
		const session = createGoalSession();
		const ports = makeFakePorts();

		const details = handleCreate(
			{ action: "create", slug: "ship-feature-x", objective: "ship feature X", successCriteria: ["feature X shipped"] },
			session,
			ports,
		);

		expect(details.action).toBe("create");
		expect(details.status).toBe("active");
		expect(details.slug).toBe("ship-feature-x");
		expect(session.state).not.toBeNull();
		expect(session.state!.objective).toBe("ship feature X");
		expect(session.state!.slug).toBe("ship-feature-x");
		expect(session.state!.successCriteria).toEqual(["feature X shipped"]);
		expect(session.state!.status).toBe("active");
		// createGoal 内部 persistState 写一条 state
		expect(ports.states).toHaveLength(1);
		expect(ports.notifications[0]?.level).toBe("info");
		expect(ports.notifications[0]?.text).toContain("ship feature X");
	});

	it("objective 空 → throw", () => {
		const session = createGoalSession();
		expect(() =>
			handleCreate({ action: "create", slug: "x", objective: "   ", successCriteria: ["done"] }, session, makeFakePorts()),
		).toThrow(/objective/);
	});

	it("objective undefined → throw（schema 降级后 handler 唯一兜底：'required' 错误）", () => {
		const session = createGoalSession();
		expect(() => handleCreate({ action: "create", successCriteria: ["y"] }, session, makeFakePorts())).toThrow(
			/objective.*required/,
		);
	});

	it("successCriteria 空 → throw（即使有 slug + objective）", () => {
		const session = createGoalSession();
		expect(() =>
			handleCreate(
				{ action: "create", slug: "x", objective: "do thing", successCriteria: ["   "] },
				session,
				makeFakePorts(),
			),
		).toThrow(/successCriteria/);
	});

	it("successCriteria undefined → throw（schema 降级后 handler 唯一兜底：'required' 错误）", () => {
		const session = createGoalSession();
		expect(() => handleCreate({ action: "create", objective: "x" }, session, makeFakePorts())).toThrow(
			/successCriteria.*required/,
		);
	});

	const NON_TERMINAL_STATUSES: GoalRuntimeState["status"][] = ["active", "paused", "blocked"];
	it.each(NON_TERMINAL_STATUSES)("已有 %s goal → throw（D25 非终态检查）", (status) => {
		const session = createGoalSession();
		session.state = activeState({ status });
		expect(() =>
			handleCreate(
				{ action: "create", slug: "new", objective: "new obj", successCriteria: ["done"] },
				session,
				makeFakePorts(),
			),
		).toThrow(/already active/i);
	});

	it("已有终态 goal → 覆盖创建（快速路径，goalId 变新，slug 写入）", () => {
		const session = createGoalSession();
		session.state = activeState({ status: "complete" });
		const oldId = session.state!.goalId;
		const ports = makeFakePorts();

		const details = handleCreate(
			{ action: "create", slug: "next-obj", objective: "next obj", successCriteria: ["next done"] },
			session,
			ports,
		);

		expect(details.status).toBe("active");
		expect(session.state!.objective).toBe("next obj");
		expect(session.state!.slug).toBe("next-obj");
		expect(session.state!.goalId).not.toBe(oldId);
	});

	it("schema 已删 tokenBudget（D50）：additionalProperties:false 结构性拒绝携带", () => {
		// 参数词表收缩——tokenBudget 不在 schema 字段集内，pi 生产校验器（Compile.Check）
		// 层拒绝；handler 层无须再校验（resolveCreateBudget 已退役）。
		expect(ADAPTER_SRC).not.toMatch(/tokenBudget/);
	});
});


// ── handleResume / handleCancel（agent 侧 Goal.status 机边）──────────────

describe("handleResume — paused/blocked → active + 清 blocker/noProgressTurns", () => {
	it("paused resume → active，blocker 清空、noProgressTurns 归零、落盘", () => {
		const session = createGoalSession();
		session.state = activeState({ status: "paused", lastBlockerReason: "stuck", noProgressTurns: 2 });
		const ports = makeFakePorts();
		const details = handleResume({ action: "resume" }, session, ports);
		expect(details).toMatchObject({ action: "resume", status: "active" });
		expect(session.state?.lastBlockerReason).toBeNull();
		expect(session.state?.noProgressTurns).toBe(0);
		expect(ports.states.at(-1)?.status).toBe("active");
	});

	it("blocked resume → active（同边对称）", () => {
		const session = createGoalSession();
		session.state = activeState({ status: "blocked", lastBlockerReason: "blocked reason" });
		const details = handleResume({ action: "resume" }, session, makeFakePorts());
		expect(details).toMatchObject({ action: "resume", status: "active" });
	});

	it("resume 清 defer 去重锚（lastDeferredPendingIds=[]，新 episode 首次 defer 必通知——MF-3）", () => {
		const session = createGoalSession();
		session.state = activeState({ status: "paused", lastDeferredPendingIds: ["sa-1", "sa-2"] });
		handleResume({ action: "resume" }, session, makeFakePorts());
		expect(session.state?.lastDeferredPendingIds).toEqual([]);
	});

	it("active 直调 resume 拒绝（机器边外）", () => {
		const session = createGoalSession();
		session.state = activeState({ status: "active" });
		expect(() => handleResume({ action: "resume" }, session, makeFakePorts())).toThrow(/not paused or blocked/);
	});
});

describe("handleCancel — active/paused/blocked → cancelled（终态持久保留，不置空 session）", () => {
	it.each(["active", "paused", "blocked"] as const)("cancel 自 %s → cancelled + history 落盘", (from) => {
		const session = createGoalSession();
		session.state = activeState({ status: from });
		const ports = makeFakePorts();
		const details = handleCancel({ action: "cancel" }, session, ports);
		expect(details).toMatchObject({ action: "cancel", status: "cancelled" });
		expect(session.state?.status).toBe("cancelled"); // 终态持久保留，不置空
		expect(ports.history).toHaveLength(1); // FR-8.7 所有终态写 history
		expect(ports.states.at(-1)?.status).toBe("cancelled");
	});

	it.each(["complete", "cancelled"] as const)("终态 %s 直调 cancel 拒绝", (from) => {
		const session = createGoalSession();
		session.state = activeState({ status: from });
		expect(() => handleCancel({ action: "cancel" }, session, makeFakePorts())).toThrow(/already terminal/);
	});

	it("cancel reason 提供即落盘 cancelReason（不静默丢弃——MF-3）；缺省不落键", () => {
		const session = createGoalSession();
		session.state = activeState({ status: "active" });
		const ports = makeFakePorts();
		handleCancel({ action: "cancel", reason: "用户决定停止" }, session, ports);
		expect(session.state?.cancelReason).toBe("用户决定停止");
		expect(ports.states.at(-1)?.cancelReason).toBe("用户决定停止");

		const session2 = createGoalSession();
		session2.state = activeState({ status: "active" });
		handleCancel({ action: "cancel" }, session2, makeFakePorts());
		expect(session2.state?.cancelReason).toBeUndefined();
	});
});

// ── handleReportBlocked ──────────────────────────────

describe("handleReportBlocked — active 检查 + transition + persist", () => {
	it("active + reason → status blocked + reason 记录", () => {
		const session = createGoalSession();
		session.state = activeState();
		const ports = makeFakePorts();

		const details = handleReportBlocked(
			{ action: "report_blocked", reason: "stuck on X" },
			session,
			ports,
		);

		expect(details.action).toBe("report_blocked");
		expect(details.status).toBe("blocked");
		expect(session.state!.status).toBe("blocked");
		expect(session.state!.lastBlockerReason).toBe("stuck on X");
		// persistState 持久化
		expect(ports.states).toHaveLength(1);
		expect(ports.notifications[0]?.level).toBe("warning");
	});

	it("非 active（complete）→ throw", () => {
		const session = createGoalSession();
		session.state = activeState({ status: "complete" });
		expect(() =>
			handleReportBlocked({ action: "report_blocked", reason: "x" }, session, makeFakePorts()),
		).toThrow(/not active/);
	});

	it("reason 空 → throw", () => {
		const session = createGoalSession();
		session.state = activeState();
		expect(() =>
			handleReportBlocked({ action: "report_blocked", reason: "" }, session, makeFakePorts()),
		).toThrow(/reason/);
	});

	it("reason undefined → throw（schema 降级后 handler 唯一兜底：'required' 错误）", () => {
		const session = createGoalSession();
		session.state = activeState();
		expect(() => handleReportBlocked({ action: "report_blocked" }, session, makeFakePorts())).toThrow(
			/reason.*required/,
		);
	});
});

// ═══════════════════════════════════════════════════════
// 并入自 goal-control-prompt.test.ts（test-growth cpuSeconds 棘轮，2026-12-14）
// 提示词质量回归：goal_control tool 声明按 D1 三层分工单源化后（设计
// tool-declaration-slimming.md §3.3 D1）锁定单源分布——description 只留功能定位 +
// action 枚举 + 控制权归属；promptGuidelines 是使用纪律唯一承载位；runtime 错误文案
// 带 'Correct:' 正例。读源码而非 import，避免 mock 链（adapter 依赖 pi-ai/typebox/
// pi-tui 等值导入）。
// ═══════════════════════════════════════════════════════

const __dirname = dirname(fileURLToPath(import.meta.url));
const ADAPTER_SRC = readFileSync(
	join(__dirname, "../adapters/goal-control-adapter.ts"),
	"utf-8",
);

/** 提取 description: `...` 模板字符串的原始内容。 */
function extractDescription(src: string): string {
	const m = src.match(/description:\s*`([\s\S]*?)`/);
	if (!m) throw new Error("description template literal not found");
	return m[1];
}

const DESCRIPTION = extractDescription(ADAPTER_SRC);

describe("goal_control description — 功能定位 + action 枚举 + 控制权归属", () => {
	it("含管理目标总述 + 五动作枚举（create/complete/report_blocked/resume/cancel）", () => {
		expect(DESCRIPTION).toContain("管理当前会话的目标");
		expect(DESCRIPTION).toContain("create（创建）| complete（完成）| report_blocked（阻塞报告）");
		expect(DESCRIPTION).toContain("resume（恢复 paused/blocked 目标）");
		expect(DESCRIPTION).toContain("cancel（取消目标）");
	});

	it("pause 归用户 + agent resume/cancel 共存；报告预算纪律不复述（D50：budget 面整体退役）", () => {
		expect(DESCRIPTION).toContain("pause 由用户经 /goal 命令控制");
		expect(DESCRIPTION).toContain("resume/cancel 你也可以经本工具调用");
		expect(DESCRIPTION).not.toContain("报告最终 token 用量");
	});

	it("不含 Examples JSON 正例段 + 不含 Don't 段", () => {
		// Examples 段已删，description 不再含裸 JSON 正例
		expect(DESCRIPTION).not.toContain('{"action":"create"');
		expect(DESCRIPTION).not.toMatch(/Don't/);
	});
});

describe("goal_control description — D1 单源化（不复述纪律与字段语义）", () => {
	it("不再复述各 action 触发纪律（纪律单源在 promptGuidelines）", () => {
		// create/complete/report_blocked 的触发条件只在 guidelines；
		// 完成门槛（successCriteria 逐条满足）只在 schema successCriteria 说明
		expect(DESCRIPTION).not.toContain("琐碎的单步任务");
		expect(DESCRIPTION).not.toContain("仅在穷尽替代方案后使用");
		expect(DESCRIPTION).not.toContain("满足每条 successCriteria 条件");
	});

	it("不再复述预算策略段（D50：tokenBudget 参数与 budget 纪律已随预算族退役）", () => {
		expect(DESCRIPTION).not.toContain("默认不设 tokenBudget");
		expect(DESCRIPTION).not.toContain("切勿自行决定");
		expect(DESCRIPTION).not.toContain("budget");
	});
});

describe("goal_control promptGuidelines — 使用纪律唯一承载位（锚词保留清单）", () => {
	it("含 promptGuidelines 字段 + create 主动触发纪律（复杂多步骤才建 + 已有目标不建）", () => {
		expect(ADAPTER_SRC).toMatch(/promptGuidelines:\s*\[/);
		expect(ADAPTER_SRC).toMatch(
			/create: proactively start a goal for complex, multi-step work/s,
		);
		expect(ADAPTER_SRC).toContain("goal_control(resume)"); // 恢复对 agent 开放（MF-3 与 description 对齐）
		expect(ADAPTER_SRC).toContain("/goal clear to reset"); // clear 仍归用户
	});

	it("含 complete 主动触发纪律（objective 实际达成 + evidence 对照每条 successCriteria）", () => {
		expect(ADAPTER_SRC).toMatch(/complete:.*proactively call.*objective is actually achieved/s);
		expect(ADAPTER_SRC).toContain("Evidence must meet every successCriteria condition");
		// D50：报告预算纪律已随预算族退役
		expect(ADAPTER_SRC).not.toContain("report the final token usage in your summary");
	});

	it("含 report_blocked 主动触发纪律（穷尽方案 + 不反复报告）", () => {
		expect(ADAPTER_SRC).toMatch(/report_blocked:.*proactively call.*≥3 distinct alternative approaches/s);
		expect(ADAPTER_SRC).toContain("do not repeatedly report the same blocker");
	});
});

describe("goal_control schema — 扁平 Type.Object（OpenAI 兼容）+ handler 运行时校验", () => {
	it("字段级 Type.Union + additionalProperties:false + 无 timeBudgetMinutes", () => {
		expect(ADAPTER_SRC).toMatch(/Type\.Union\(/);
		expect(ADAPTER_SRC).toContain("additionalProperties: false");
		expect(ADAPTER_SRC).not.toMatch(/timeBudgetMinutes/);
	});
});

describe("goal_control runtime 错误文案 — 含 'Correct:' 纠正正例", () => {
	it("≥4 处 'Correct:'（4 条空串 throw 各一带正例）+ objective/evidence 报错带正例", () => {
		// objective/successCriteria/evidence/reason 四条空串 throw 各应带完整 JSON 正例，
		// 让弱模型在报错后无需猜测即可纠正。读整份源码统计出现次数。
		const matches = ADAPTER_SRC.match(/Correct:/g) || [];
		expect(matches.length).toBeGreaterThanOrEqual(4);
		expect(ADAPTER_SRC).toMatch(/'objective' must not be empty[\s\S]*?Correct:/);
		expect(ADAPTER_SRC).toMatch(/'evidence' must not be empty[\s\S]*?Correct:/);
	});
});

describe("goal_control 描述修正（A1/slug optional）", () => {
	it("无 'at least 3 approaches' + reason throw 含 'what you tried' + slug 真 optional", () => {
		// A1: reason schema desc/throw 已删强制 ≥3 声明
		expect(ADAPTER_SRC).not.toMatch(/at least 3 approaches/);
		expect(ADAPTER_SRC).toMatch(/'reason' must not be empty[\s\S]*?what you tried/);
		expect(ADAPTER_SRC).toContain("可选。");
		expect(ADAPTER_SRC).not.toMatch(/'slug' is required/);
	});
});

describe("goal_control budget 面 — D50 整体退役（负断言防线）", () => {
	// D50：tokenBudget 参数、budget guidelines 条、预算策略文案全链路退役。
	// 任一形式回潮（参数/纪律/字段说明）= 越出 D50 终态，本组负断言红灯。
	it("源码不含 tokenBudget 参数与 budget 纪律锚词", () => {
		expect(ADAPTER_SRC).not.toContain("never set tokenBudget on your own initiative");
		expect(ADAPTER_SRC).not.toContain("ask the user before creating the goal");
		expect(ADAPTER_SRC).not.toMatch(/tokenBudget:/);
	});

	it("description 不含预算策略段", () => {
		expect(DESCRIPTION).not.toContain("仅在用户明确要求");
		expect(DESCRIPTION).not.toContain("获得明确同意");
	});
});
