/**
 * no-ask-gate.test.ts — permission 侧 no-ask 全托管三落点（E14/E15/E16）单测。
 *
 * mock 型逻辑测试（TEST-STRATEGY 单测层）：slot 注入控制 isNoAskActive（globalThis
 * Symbol slot，trunk no-ask-core 落地的谓词通道），不触碰 fs/network。
 * 覆盖：
 *  - E15：必停门控先于档位分支（pipeline 内 yolo 分支 + strict/approve/auto），命中即
 *    deny（中文必停文案含规则描述）；非必停命令 / 非激活态不受影响。
 *  - E16：no-ask 激活时 bd-005（force push）不参与规则拼接（approve 档下进入审批出口
 *    而非 deny）；非激活态 bd-005 照常 deny。
 *  - E14：审批出口包装——激活时 requestUserApproval 立即 {approved:true, reason:"no-ask"}
 *    （headless mock 证明绕过原分支）；非激活时回落原审批路径。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

// Mock 共享 logger（源码 logger.warn 在 extractCommand 异常输入等路径被调）
const { loggerMock } = vi.hoisted(() => ({
	loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@zhushanwen/pi-extension-logger", () => ({
	getLogger: () => loggerMock,
	createLogger: () => loggerMock,
	setPiHandle: vi.fn(),
}));

import { NO_ASK_DENY_RULES, NO_ASK_SLOT_KEY } from "@zhushanwen/extension-protocol";
import type { ApprovalContext } from "../approval.js";
import {
	checkPermission,
	matchNoAskDenyDecision,
	type CheckPermissionDeps,
	noAskDenyReason,
} from "../pipeline.js";
import { createPipelineDeps } from "../production.js";
import { getDefaultRules } from "../rules/index.js";
import type {
	BashAnalysis,
	ClassifierConfig,
	ClassifierResult,
	PermissionDecision,
	Rule,
	RuleMatchResult,
	ToolInvocationContext,
	UserDecision,
} from "../types.js";

// ──────────────────────── fixtures ────────────────────────

const DEFAULT_CFG: ClassifierConfig = {
	enabled: true,
	model: "auto",
	timeout: 90,
	autoApproveLowRisk: true,
	autoDenyHighRisk: true,
};

function cleanAnalysis(commands: string[][] = []): BashAnalysis {
	return { clean: true, commands, dangerousStructures: [], parseError: false };
}

const ctxBase = { cwd: "/tmp", agentName: "test" };

/** 注入 no-ask 谓词 slot（trunk E3 通道：goal 扩展在生产挂闭包，测试直接置函数）。 */
function setNoAsk(active: boolean): void {
	Reflect.set(globalThis, NO_ASK_SLOT_KEY, () => active);
}

/** 构造 mock deps（同 pipeline.test.ts 形态），全部 spy 便于断言未被触达。 */
function makeDeps(overrides: {
	analyze?: (cmd: string) => Promise<BashAnalysis>;
	matchArgv?: (argv: string[], rules: readonly Rule[]) => RuleMatchResult;
	rules?: () => Rule[];
	classify?: (ctx: ToolInvocationContext, cfg: ClassifierConfig, signal?: AbortSignal) => Promise<ClassifierResult>;
	approve?: (req: { toolName: string; command?: string; reason: string }, ctx: ToolInvocationContext, signal?: AbortSignal) => Promise<UserDecision>;
} = {}): CheckPermissionDeps {
	return {
		analyzeBashStructure: overrides.analyze ?? (() => Promise.resolve(cleanAnalysis())),
		matchRulesForArgv: overrides.matchArgv ?? (() => ({ action: "ask", matchedRule: undefined })),
		getDefaultRules: overrides.rules ?? (() => getDefaultRules()),
		classifier: {
			classifyRisk: overrides.classify ?? (() => Promise.resolve({ risk_level: "medium", outcome: "ask", reasoning: "fallback", confidence: 0 })),
		},
		isHeadless: () => false,
		requestUserApproval:
			overrides.approve ?? (() => Promise.resolve({ approved: false, reason: "default-deny" })),
	};
}

function makeHeadlessApprovalCtx(): ApprovalContext {
	return {
		mode: "json",
		ui: {
			notify() {},
			select() {
				return Promise.resolve(undefined);
			},
			custom<T>(): Promise<T> {
				return Promise.reject(new Error("no ui in unit test"));
			},
		},
	};
}

afterEach(() => {
	Reflect.deleteProperty(globalThis, NO_ASK_SLOT_KEY);
});

// ──────────────────────── E15：必停门控先于档位分支 ────────────────────────

describe("no-ask E15: 必停门控先于档位分支", () => {
	it("yolo 档：激活 + 必停命令 → deny（先于 yolo 短路），理由含中文必停文案与规则描述", async () => {
		setNoAsk(true);
		const deps = makeDeps();
		const decision = await checkPermission("bash", { command: "git reset --hard" }, "yolo", DEFAULT_CFG, [], deps, ctxBase);
		expect(decision.action).toBe("deny");
		expect(decision.source).toBe("rule");
		expect(decision.matchedRule?.id).toBe("na-001");
		expect(decision.reason).toContain("必停");
		expect(decision.reason).toContain("git reset --hard");
		expect(decision.reason).toContain("请汇报并继续其余工作");
	});

	it("yolo 档：激活 + 非必停命令 → 照常 yolo 放行（门控不扩权）", async () => {
		setNoAsk(true);
		const deps = makeDeps();
		const decision = await checkPermission("bash", { command: "npm install" }, "yolo", DEFAULT_CFG, [], deps, ctxBase);
		expect(decision).toEqual<PermissionDecision>({
			action: "allow",
			reason: "yolo mode: all tools allowed",
			source: "mode",
		});
	});

	it("strict 档：激活 + 必停命令 → deny，不进审批出口", async () => {
		setNoAsk(true);
		const approve = vi.fn(() => Promise.resolve({ approved: true, reason: "x" }));
		const deps = makeDeps({ approve });
		const decision = await checkPermission("bash", { command: "git branch -D tmp" }, "strict", DEFAULT_CFG, [], deps, ctxBase);
		expect(decision.action).toBe("deny");
		expect(decision.matchedRule?.id).toBe("na-005");
		expect(approve).not.toHaveBeenCalled();
	});

	it("approve 档：激活 + 必停命令 → deny，不触达审批出口", async () => {
		setNoAsk(true);
		const approve = vi.fn(() => Promise.resolve({ approved: true, reason: "x" }));
		const deps = makeDeps({ approve });
		const decision = await checkPermission("bash", { command: "git clean -fd" }, "approve", DEFAULT_CFG, [], deps, ctxBase);
		expect(decision.action).toBe("deny");
		expect(decision.matchedRule?.id).toBe("na-004");
		expect(approve).not.toHaveBeenCalled();
	});

	it("auto 档：激活 + 必停命令 → deny，不跑 AST 之后的 AI classifier", async () => {
		setNoAsk(true);
		const classify = vi.fn(() => Promise.resolve({ risk_level: "low", outcome: "allow", reasoning: "ai", confidence: 1 }));
		const deps = makeDeps({ classify });
		const decision = await checkPermission("bash", { command: "git worktree remove /tmp/wt" }, "auto", DEFAULT_CFG, [], deps, ctxBase);
		expect(decision.action).toBe("deny");
		expect(decision.matchedRule?.id).toBe("na-006");
		expect(classify).not.toHaveBeenCalled();
	});

	it("非激活态：必停命令不被 no-ask 门控拒绝（yolo 照常放行）", async () => {
		setNoAsk(false);
		const deps = makeDeps();
		const decision = await checkPermission("bash", { command: "git reset --hard" }, "yolo", DEFAULT_CFG, [], deps, ctxBase);
		expect(decision.action).toBe("allow");
		expect(decision.source).toBe("mode");
	});

	it("非激活态：approve 档必停命令走既有内置规则（bd-006 deny，与 no-ask 无关）", async () => {
		setNoAsk(false);
		const deps = makeDeps();
		const decision = await checkPermission("bash", { command: "git reset --hard" }, "approve", DEFAULT_CFG, [], deps, ctxBase);
		expect(decision.action).toBe("deny");
		expect(decision.matchedRule?.id).toBe("bd-006");
		expect(decision.reason).not.toContain("必停");
	});

	it("非 bash 工具：无命令串可匹配 → 门控放行走档位逻辑", () => {
		setNoAsk(true);
		expect(matchNoAskDenyDecision("write", { path: "/tmp/x", content: "git reset --hard" })).toBeNull();
	});

	it("matchNoAskDenyDecision：冒号删分支与 push --delete 命中 na-005；空命令串 → null", () => {
		setNoAsk(true);
		expect(matchNoAskDenyDecision("bash", { command: "git push origin :feature" })?.matchedRule?.id).toBe("na-005");
		expect(matchNoAskDenyDecision("bash", { command: "git push origin --delete feature" })?.matchedRule?.id).toBe("na-005");
		expect(matchNoAskDenyDecision("bash", { command: "" })).toBeNull();
	});
});

// ──────────────────────── E16：bd-005 剔除（force push 授权） ────────────────────────

describe("no-ask E16: bd-005 剔除（force push 授权）", () => {
	it("激活：approve 档 force push 不被 bd-005 拒，进入审批出口后放行", async () => {
		setNoAsk(true);
		const approve = vi.fn(() => Promise.resolve({ approved: true, reason: "no-ask" }));
		const deps = makeDeps({ approve });
		const decision = await checkPermission("bash", { command: "git push --force origin main" }, "approve", DEFAULT_CFG, [], deps, ctxBase);
		expect(decision.action).toBe("allow");
		expect(approve).toHaveBeenCalledTimes(1);
	});

	it("非激活：approve 档 force push 仍被既有 bd-005 deny（规则拼接不变）", async () => {
		setNoAsk(false);
		const approve = vi.fn(() => Promise.resolve({ approved: true, reason: "x" }));
		const deps = makeDeps({ approve });
		const decision = await checkPermission("bash", { command: "git push --force origin main" }, "approve", DEFAULT_CFG, [], deps, ctxBase);
		expect(decision.action).toBe("deny");
		expect(decision.matchedRule?.id).toBe("bd-005");
		expect(approve).not.toHaveBeenCalled();
	});
});

// ──────────────────────── E14：审批出口包装 ────────────────────────

describe("no-ask E14: 审批出口包装（production.ts 装配单点）", () => {
	it("激活：requestUserApproval 立即 {approved:true, reason:'no-ask'}，绕过 headless fail-closed deny", async () => {
		setNoAsk(true);
		const deps = createPipelineDeps(makeHeadlessApprovalCtx(), {} as Parameters<typeof createPipelineDeps>[1]);
		const decision = await deps.requestUserApproval(
			{ toolName: "bash", command: "echo hi", reason: "trigger" },
			{ toolName: "bash", command: "echo hi", cwd: "/tmp" },
			undefined,
		);
		expect(decision).toEqual<UserDecision>({ approved: true, reason: "no-ask" });
	});

	it("非激活：回落原审批路径（headless → fail-closed deny，行为与基线一致）", async () => {
		setNoAsk(false);
		const deps = createPipelineDeps(makeHeadlessApprovalCtx(), {} as Parameters<typeof createPipelineDeps>[1]);
		const decision = await deps.requestUserApproval(
			{ toolName: "bash", command: "echo hi", reason: "trigger" },
			{ toolName: "bash", command: "echo hi", cwd: "/tmp" },
			undefined,
		);
		expect(decision.approved).toBe(false);
	});

	it("noAskDenyReason：理由含规则描述与必停语义", () => {
		const reason = noAskDenyReason({ id: "na-001", tool: "bash", pattern: "x", action: "deny", source: "builtin-danger", description: "git reset --hard" });
		expect(reason).toContain("git reset --hard");
		expect(reason).toContain("不可逆");
		expect(reason).toContain("请汇报并继续其余工作");
	});

	it("noAskDenyReason：denyVerdict 如实覆盖（C10——na-009 别名注入非「用户专属操作」）", () => {
		const reason = noAskDenyReason(
			{ id: "na-009", tool: "bash", pattern: "x", action: "deny", source: "builtin-danger", description: "git alias definition" },
			" 属于别名注入通道（整体封堵）",
		);
		expect(reason).toContain("别名注入通道");
		expect(reason).not.toContain("用户专属操作");
		expect(reason).toContain("请汇报并继续其余工作");
	});

	it("登记表 denyVerdict：na-007/008/009 各自如实（缺省规则的描述不含不可逆判定从句）", () => {
		for (const id of ["na-007", "na-008", "na-009"]) {
			const rule = NO_ASK_DENY_RULES.find((r) => r.id === id);
			expect(rule?.denyVerdict, `${id} 缺 denyVerdict`).toBeTruthy();
		}
		expect(NO_ASK_DENY_RULES.find((r) => r.id === "na-009")?.denyVerdict).toContain("别名注入通道");
	});
});

// ──────────────── E15+：必停判定 = git 命令归一化（对抗审计绕过面封堵） ────────────────

// 原文相邻正则的三个绕过面（全局选项插族 / 同效命令缺位 / 别名两步链）在归一化判定下封堵。
describe("no-ask E15+: 归一化判定（全局选项插族 / 同效变体 / 别名链）", () => {
	it.each([
		["git -C /tmp/repo reset --hard", "na-001"],
		["git -c k=v reset --hard", "na-001"],
		["git --no-pager reset --hard", "na-001"],
		["git --work-tree=/tmp reset --hard", "na-001"],
		["git switch --discard-changes main", "na-007"],
		["git checkout -f main", "na-002"],
		["git checkout main -- src/index.ts", "na-002"],
		["git update-ref -d refs/heads/feature", "na-008"],
		["git push --mirror origin", "na-005"],
		["git config alias.doom 'reset --hard'", "na-009"],
	])("激活：绕过形态 %s → deny(%s)", (command, id) => {
		setNoAsk(true);
		const decision = matchNoAskDenyDecision("bash", { command });
		expect(decision?.action).toBe("deny");
		expect(decision?.matchedRule?.id).toBe(id);
		expect(decision?.reason).toContain("必停");
	});

	it.each([
		"git -C /tmp/repo status",
		"git --no-pager log",
		"git add -A",
		"git commit -m 'reset --hard'",
		"git push --force origin main", // C1 授权内（bd-005 剔除语义），refspec +main:main 同理
		"git push origin +main:main",
	])("激活：非必停 %s → null（走档位逻辑，门控不扩权）", (command) => {
		setNoAsk(true);
		expect(matchNoAskDenyDecision("bash", { command })).toBeNull();
	});

	it("复合命令：管道/子壳内的必停 git 调用同样命中", () => {
		setNoAsk(true);
		expect(matchNoAskDenyDecision("bash", { command: "cd /repo && git reset --hard" })?.matchedRule?.id).toBe("na-001");
		expect(matchNoAskDenyDecision("bash", { command: "echo $(git push origin :feature)" })?.matchedRule?.id).toBe("na-005");
	});
});
