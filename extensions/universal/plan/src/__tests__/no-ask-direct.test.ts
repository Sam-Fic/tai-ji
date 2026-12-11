// src/__tests__/no-ask-direct.test.ts
//
// plan 侧 no-ask 全托管直通（E19/E20）SDK 契约单测。mock 型逻辑测试（TEST-STRATEGY
// 单测层）：slot 注入控制 isNoAskActive（globalThis Symbol slot；注入形态同 permission
// no-ask-gate.test.ts），不触碰 fs/network。锁三件事：
//  ① submit-review 直通（E19）：激活时落盘后跳过审批 select，直接消费 approve 分支同款
//     executeComplete——reviewing --submit--> reviewing 落盘后 approve → exec_chosen →
//     completed 全链走完，零交互挂起（ui.select 不被触达）；
//  ② resolveCompleteChoice 直通（E20）：激活时执行方式选择不挂表单，pickedBy 取新枚举
//     "no-ask"，结果文案/details.execModeSource 明示自动批准事实；
//  ③ 非激活零变化（计划内不拦点）：审批 select 与执行方式表单照常挂起（PLAN_REVIEW_
//     MARKER / UI_FORM_MARKER 两条 marker 通道可达），直通分支不误触发。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 共享 mock 布景（pi-ai / execution-notice / exec-skills / widget）：
// 首行 import 保证注册先于 ../tool.js 加载
import "./test-setup-mocks";

import {
	NO_ASK_SLOT_KEY,
	UI_FORM_MARKER,
	PLAN_REVIEW_MARKER,
	type PlanDocMeta,
} from "@zhushanwen/extension-protocol";
import { detectExecSkills } from "@zhushanwen/pi-exec-skills";

import { handlePlanComplete } from "../execution-notice.js";
import { createPlanCtx, DEFAULT_PLAN_STATE, type PlanState } from "../state.js";
import { registerPlanTool } from "../tool.js";

/** 注入 no-ask 谓词 slot（goal 扩展在生产挂闭包，测试直接置函数）。 */
function setNoAsk(active: boolean): void {
	Reflect.set(globalThis, NO_ASK_SLOT_KEY, () => active);
}

const ALL_TOOL_NAMES = ["read", "bash", "grep", "find", "ls", "plan", "write", "edit"];

const SELF_REVIEW = "3 requirements covered; 2 assumptions verified; chapters complete.";

/** 已激活、规划中且带一份已登记文档（submit-review 的合法前置：planning --submit--> reviewing） */
function planningStateWithDocs(): PlanState {
	const doc: PlanDocMeta = {
		fileName: "design.md",
		absPath: "/tmp/test-project/.tmp/plans/auth/design.md",
		sourceSkill: "tech-design",
		version: 1,
	};
	return {
		...DEFAULT_PLAN_STATE,
		isActive: true,
		planFilePath: "/tmp/test-project/.tmp/plans/auth/plan.md",
		requirement: "refactor auth",
		skills: ["tech-design"],
		docs: [doc],
		state: "planning",
	};
}

/** 已批准待派发（review_aborted / later 边落点；complete 的合法前置：approved --approve--> dispatching） */
function approvedState(): PlanState {
	return { ...planningStateWithDocs(), state: "approved" };
}

function setup(state?: PlanState) {
	const planCtx = createPlanCtx();
	let executeFn: (id: string, p: Record<string, unknown>, sig?: AbortSignal, upd?: unknown, ctx?: unknown) => Promise<unknown>;
	const pi = {
		registerTool: vi.fn((tool) => { executeFn = tool.execute; }),
		appendEntry: vi.fn(),
		setActiveTools: vi.fn(),
		sendMessage: vi.fn(),
		getCommands: vi.fn(() => []),
		getAllTools: vi.fn(() => ALL_TOOL_NAMES.map((n) => ({ name: n }))),
	} as unknown as Parameters<typeof registerPlanTool>[0];
	registerPlanTool(pi, planCtx);

	const ctx = {
		sessionId: "test-session",
		cwd: "/tmp/test-project",
		hasUI: true,
		mode: "rpc" as const,
		isProjectTrusted: () => true,
		sessionManager: { getSessionId: () => "test-session", getLeafId: () => null, getEntries: () => [] },
		ui: { select: vi.fn(), notify: vi.fn() },
	};

	if (state) planCtx.states.set("test-session", state);

	const exec = (params: Record<string, unknown>, signal?: AbortSignal) =>
		executeFn!("tc0", params, signal, undefined, ctx);
	return { pi, ctx, exec };
}

/** 落盘 entry 序列辅助：全部 plan-state entry 的 data */
function persistedEntries(pi: { appendEntry: unknown }): PlanState[] {
	return (pi.appendEntry as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1] as PlanState);
}

beforeEach(() => {
	// 缺省独立 pi 形态；marker 通道用例内 stubEnv "1" 覆盖
	vi.stubEnv("TAIJI_AGENT_EXT_LOG", "");
});

afterEach(() => {
	vi.unstubAllEnvs();
	Reflect.deleteProperty(globalThis, NO_ASK_SLOT_KEY);
	// exec-skills 模块 mock 归位空集（同 fsm-consumption.test.ts afterEach）
	(detectExecSkills as ReturnType<typeof vi.fn>).mockReturnValue([]);
});

// ── ① submit-review 直通（E19）────────────────────────

describe("no-ask 激活：submit-review 直通 executeComplete 跳审批 select", () => {
	it("激活 → 不挂审批 select，approve → exec_chosen → completed 全链直通走完", async () => {
		setNoAsk(true);
		const h = setup(planningStateWithDocs());

		const res = await h.exec({ action: "submit-review", selfReview: SELF_REVIEW });

		// 零交互挂起：审批 select 不被触达（无人值守下没有审批主体，挂起即停摆）
		expect(h.ctx.ui.select).not.toHaveBeenCalled();
		// 直通消费 approve 分支同款 executeComplete：goal 桥以 execute 档调用
		expect(handlePlanComplete).toHaveBeenCalledTimes(1);
		expect((handlePlanComplete as ReturnType<typeof vi.fn>).mock.calls[0]?.[3]).toBe("execute");
		// FSM 全边落盘：reviewing（submit）→ dispatching（approve）→ completed（exec_chosen 终局）
		const states = persistedEntries(h.pi).map((e) => e.state);
		expect(states).toContain("reviewing");
		expect(states).toContain("dispatching");
		expect(states.at(-1)).toBe("completed");
		// 结果形状 = complete 终局（execModeSource 锁 no-ask 新枚举）
		expect(res.details).toMatchObject({
			action: "complete",
			execMode: "execute",
			execModeSource: "no-ask",
		});
	});

	it("直通结果文案明示自动批准事实（completeResultText no-ask 档新文案）", async () => {
		setNoAsk(true);
		const h = setup(planningStateWithDocs());

		const res = await h.exec({ action: "submit-review", selfReview: SELF_REVIEW });

		expect(res.content[0].text).toContain("Plan approved. File: .tmp/plans/auth/plan.md");
		expect(res.content[0].text).toContain("no-ask 模式自动批准执行（未弹审批与执行方式表单）");
	});
});

// ── ② resolveCompleteChoice 直通（E20）────────────────

describe("no-ask 激活：complete 执行方式直通（pickedBy no-ask）", () => {
	it("approved 态 + 激活 → 不挂执行方式表单，pickedBy no-ask 直通 execute", async () => {
		setNoAsk(true);
		const h = setup(approvedState());

		const res = await h.exec({ action: "complete" });

		expect(h.ctx.ui.select).not.toHaveBeenCalled();
		expect(res.details).toMatchObject({
			action: "complete",
			execMode: "execute",
			execModeSource: "no-ask",
		});
	});
});

// ── ③ 非激活零变化（计划内不拦点）──────────────────────

describe("no-ask 非激活：审批与执行方式交互照常挂起（fail-open）", () => {
	it("submit-review 非激活 → 审批 select 照常挂起（PLAN_REVIEW_MARKER 通道可达）", async () => {
		setNoAsk(false);
		const h = setup(planningStateWithDocs());
		vi.stubEnv("TAIJI_AGENT_EXT_LOG", "1");
		// 审批应答 dismiss（取消 ≠ 批准，A9）——证明 select 真被挂起且应答进入原分流
		(h.ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify({ decision: "dismiss" }));

		const res = await h.exec({ action: "submit-review", selfReview: SELF_REVIEW });

		const calls = (h.ctx.ui.select as ReturnType<typeof vi.fn>).mock.calls;
		expect(calls[0]?.[0]).toBe(PLAN_REVIEW_MARKER);
		// dismiss 决策走原 dismiss 边分流（reviewing --dismiss--> planning，直通分支未误触发）
		expect(res.details).toMatchObject({ action: "review-dismissed", docsCount: 1 });
	});

	it("complete 非激活（有 plan-exec 技能）→ 执行方式表单照常挂起（UI_FORM_MARKER 通道可达）", async () => {
		setNoAsk(false);
		const h = setup(approvedState());
		vi.stubEnv("TAIJI_AGENT_EXT_LOG", "1");
		(detectExecSkills as ReturnType<typeof vi.fn>).mockReturnValue([
			{ name: "dev-flow", description: "d", skillEntryPath: "/tmp/skills/dev-flow/SKILL.md" },
		]);
		(h.ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValue(
			JSON.stringify({ "Execution method": "Not now" }),
		);

		const res = await h.exec({ action: "complete" });

		const calls = (h.ctx.ui.select as ReturnType<typeof vi.fn>).mock.calls;
		expect(calls[0]?.[0]).toBe(UI_FORM_MARKER);
		// 表单「暂不执行」档走原 later 边（直通分支未误触发）
		expect(res.details).toMatchObject({ action: "complete-later", choice: "Not now" });
	});
});
