/**
 * engine/goal.ts 测试 — Goal 状态机 + createGoalState
 *
 * budget.test.ts 已并入本文件（test-growth files 门并簇，2026-12）：预算判定
 * （accumulateTokens/tick/checkBudget 族/getBudget 族/getTokenUsagePercent +
 * fast-check property）原样搬入文件尾段，test 名与断言零变化（布景函数改名
 * makeBudgetState/BUDGET_RANK 防名冲突）。
 *
 * transitionStatus 完备性两层：fast-check 抽样（不 throw ⟺ (from,to) ∈ 期望合法边表）
 * + (from,target) 6×6 穷举基线（M3 迁移对账矩阵，36 组合全跑）。期望边表硬编码自
 * 领域语义、独立于实现（不 import 实现侧转移表——M3 迁移前后同一期望表对账）。
 * 机器表级另设 generateTableTests 穷举生成组（D5/D6 每步判据第二款）——直测
 * GOAL_MACHINE 全状态×全事件，与包装层基线互为独立防线。
 */
import { describe, expect } from "vitest";
import { it, fc } from "@fast-check/vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { generateTableTests } from "@zhushanwen/state-machine/testing";
import {
	accumulateTokens,
	checkBudgetOnResume,
	checkBudgetOnTurnEnd,
	getBudgetColor,
	getBudgetSeverity,
	getTokenUsagePercent,
	tick,
} from "../budget";
import { GOAL_MACHINE, createGoalState, isActiveStatus, isTerminalStatus, transitionStatus } from "../goal";
import type { GoalRuntimeState, GoalStatus } from "../types";

const STATUS_VALUES: GoalStatus[] = ["active", "paused", "blocked", "complete", "budget_limited", "cancelled"];
const statusArb = fc.constantFrom(...STATUS_VALUES);
// 独立于实现的终态集合（交叉校验，非循环）
const TERMINAL: ReadonlySet<GoalStatus> = new Set(["complete", "budget_limited", "cancelled"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 期望合法边表（M3 迁移基线 oracle）：9 条合法边硬编码自领域语义——
// 用户 pause/resume/cancel、agent report_blocked/complete、token 预算耗尽。
const EXPECTED_LEGAL_EDGES: ReadonlyArray<readonly [GoalStatus, GoalStatus]> = [
	["active", "paused"],
	["active", "blocked"],
	["active", "complete"],
	["active", "budget_limited"],
	["active", "cancelled"],
	["paused", "active"],
	["paused", "cancelled"],
	["blocked", "active"],
	["blocked", "cancelled"],
];
const expectedLegalEdge = new Set(EXPECTED_LEGAL_EDGES.map(([from, to]) => `${from}→${to}`));

describe("isTerminalStatus", () => {
	it.prop([statusArb])("⟺ 在 {complete, budget_limited, cancelled} 内", (s) => isTerminalStatus(s) === TERMINAL.has(s));
});

describe("isActiveStatus", () => {
	it.prop([statusArb])("⟺ status === active", (s) => isActiveStatus(s) === (s === "active"));
});

describe("transitionStatus", () => {
	// ⭐ 完备性（抽样）：不 throw ⟺ (from, to) ∈ 期望合法边表（独立 oracle，非循环）
	it.prop([statusArb, statusArb])("完备性：不 throw ⟺ (from,to) ∈ 期望合法边表", (from, to) => {
		const inTable = expectedLegalEdge.has(`${from}→${to}`);
		let threw = false;
		try {
			transitionStatus(from, to);
		} catch {
			threw = true;
		}
		return threw === !inTable;
	});

	it("smoke：active → paused 合法，返回 to", () => {
		expect(transitionStatus("active", "paused")).toBe("paused");
	});
	it("smoke：终态 complete → active 非法 throw（不可逆）", () => {
		expect(() => transitionStatus("complete", "active")).toThrow();
	});
});

// ── M3 迁移基线（V7 对账矩阵）：(from,target) 6×6 穷举 ──────────────
// 迁移前测存量邻接表实现（基线），迁移后测机器包装（to 等价 + throw 形态）；
// 期望合法边表（expectedLegalEdge，文件顶部）迁移前后同一份。

describe("transitionStatus (from,target) 6×6 穷举基线（V7 对账矩阵）", () => {
	for (const from of STATUS_VALUES) {
		for (const target of STATUS_VALUES) {
			const legal = expectedLegalEdge.has(`${from}→${target}`);
			it(`${from} → ${target}：${legal ? `合法，返回 ${target}` : "非法，throw"}`, () => {
				if (legal) {
					expect(transitionStatus(from, target)).toBe(target);
				} else {
					expect(() => transitionStatus(from, target)).toThrow();
				}
			});
		}
	}
});

// ── 机器级穷举生成组（D5/D6 每步判据第二款）：全状态 × 全事件 ──────────
// generateTableTests(GOAL_MACHINE) 直测机器表（词表/表行误改、terminal
// 拒绝语义），与上方包装层 6×6（transitionStatus 行为对账）互为独立防线。
// 必须在收集阶段（模块顶层）调用——describe/it 不能在测试回调内注册。
const generatedCases = generateTableTests(GOAL_MACHINE);

describe("GOAL_MACHINE 穷举覆盖对账", () => {
	it("全组合 36（6 态 × 6 事件）= 合法 9 + 表外 27 + 不变量破坏 0", () => {
		// 合法 9 ⟺ 上方 EXPECTED_LEGAL_EDGES 的 9 条 (from,to) 边（本表
		// from×event→to 单射，两维度同源对账）；覆盖数对账防生成器静默漏覆盖。
		expect(generatedCases).toHaveLength(36);
		expect(generatedCases.filter((c) => c.expectation === "transition")).toHaveLength(9);
		expect(generatedCases.filter((c) => c.expectation === "rejected")).toHaveLength(27);
		expect(generatedCases.filter((c) => c.expectation === "invariant-broken")).toHaveLength(0);
	});
});

describe("createGoalState", () => {
	it("默认值：status active + 计数器清零 + 预警 flag false", () => {
		expect(createGoalState("my obj")).toMatchObject({
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			currentTurnIndex: 0,
			lastTurnTokensUsed: 0,
			budgetLimitSteeringSent: false,
			tokenWarning70Sent: false,
			tokenWarning90Sent: false,
		});
	});

	it("objective 透传", () => {
		expect(createGoalState("my obj").objective).toBe("my obj");
	});

	it("goalId 符合 UUID v4 格式", () => {
		expect(createGoalState("obj").goalId).toMatch(UUID_RE);
	});

	it("两次调用生成不同 goalId（唯一性）", () => {
		expect(createGoalState("obj").goalId).not.toBe(createGoalState("obj").goalId);
	});

	describe("budget 合并", () => {
		it("无 overrides → DEFAULT_BUDGET（{}）", () => {
			expect(createGoalState("obj").budget).toEqual({});
		});
		it("tokenBudget override 生效", () => {
			expect(createGoalState("obj", { tokenBudget: 10000 }).budget.tokenBudget).toBe(10000);
		});
	});
});

// ── E1 检查：状态变更唯一执行点（.status 裸赋值扫描）──

describe("E1 检查：src 内禁止 .status 裸赋值（必须走 transitionStatus 查表）", () => {
	it("扫描 src/**/*.ts（排除 __tests__）：0 命中", () => {
		// 正则逐字来自设计定稿，不得自行修改：
		// (?![=>]) 排除 ==/===/=>（比较与箭头函数形态）；(?!\s*transitionStatus\b) 放行白名单查表赋值。
		// 扫描粒度 = 整文件内容（非逐行）：\s* 必须能跨行吃换行，才能排除
		// `state.status =\n transitionStatus(...)` 这类跨行白名单赋值形态，逐行实现会误报。
		const re = /\.status\s*=(?![=>])(?!\s*transitionStatus\b)/g;
		const srcDir = fileURLToPath(new URL("../../", import.meta.url));
		// W3 合包后同目录并存 plan / todo / scheduler 子扩展（各自独立上下文：todo 刻意
		// 无状态机、plan 走自己的 8 态机、scheduler 无 goal 状态机）——本扫描只覆盖
		// goal 自身（engine/adapters/service/projection 等），跳过三个子扩展目录
		const SKIP_DIRS = new Set(["__tests__", "plan", "todo", "scheduler"]);
		const offenders: string[] = [];
		const walk = (dir: string): void => {
			for (const dirent of readdirSync(dir, { withFileTypes: true })) {
				if (SKIP_DIRS.has(dirent.name)) continue;
				const abs = join(dir, dirent.name);
				if (dirent.isDirectory()) {
					walk(abs);
				} else if (dirent.isFile() && dirent.name.endsWith(".ts")) {
					const content = readFileSync(abs, "utf8");
					let match: RegExpExecArray | null;
					while ((match = re.exec(content)) !== null) {
						// 行号 = 命中起点之前的换行数 + 1
						const line = content.slice(0, match.index).split("\n").length;
						offenders.push(`${abs}:${line}`);
					}
				}
			}
		};
		walk(srcDir);
		expect(
			offenders,
			`检测到 ${offenders.length} 处 .status 裸赋值（状态变更必须走 transitionStatus 查表，见设计 §5.4 E1 / goal 状态机声明 engine/goal.ts）:\n`
				+ offenders.join("\n"),
		).toEqual([]);
	});
});

// ── engine/budget.ts（原 budget.test.ts，test-growth files 门并簇 2026-12；
// ── 预算判定与 fast-check property 原样搬入，test 名与断言零变化）──

// 复用 createGoalState 作合法 state 工厂，checkBudget 测试只覆盖预算相关字段
const makeBudgetState = (overrides: Partial<GoalRuntimeState> = {}): GoalRuntimeState => ({
	...createGoalState("test"),
	timeStartedAt: 1000,
	...overrides,
});

const BUDGET_RANK: Record<"ok" | "warn" | "danger", number> = { ok: 0, warn: 1, danger: 2 };
const f64 = (min: number, max: number) =>
	fc.double({ min, max, noNaN: true, noDefaultInfinity: true });
const ratioArb = f64(0, 1);

// ── accumulateTokens（FR-8.6）─────────────────────────

describe("accumulateTokens", () => {
	it("input/output 有 → 加权 input×1 + cacheRead×0.02 + output×2", () => {
		expect(accumulateTokens(1000, { input: 100, output: 50, cacheRead: 20 })).toBe(1200.4);
	});
	it("input=0 output=0 → fallback totalTokens", () => {
		expect(accumulateTokens(1000, { totalTokens: 200 })).toBe(1200);
	});
	it("全空 → 不累加", () => {
		expect(accumulateTokens(1000, {})).toBe(1000);
	});
});

// ── tick（FR-6.5 纯函数）──────────────────────────────

describe("tick", () => {
	it("isRunning=true → 累加 (now-start)/1000 并叠加已有 timeUsedSeconds", () => {
		expect(tick(1000000, 100, 1600000, true)).toEqual({ timeUsedSeconds: 700, timeStartedAt: 1600000 });
	});
	it("isRunning=false → 不累加，重置 timeStartedAt=now", () => {
		expect(tick(1000000, 500, 2000000, false)).toEqual({ timeUsedSeconds: 500, timeStartedAt: 2000000 });
	});
});

// ── checkBudgetOnTurnEnd（仅 token 维度）──────────────

describe("checkBudgetOnTurnEnd — 无预算", () => {
	it("无 token budget → ok（无 terminal/warnings/steering）", () => {
		const r = checkBudgetOnTurnEnd(makeBudgetState());
		expect(r.terminal).toBeNull();
		expect(r.warnings).toEqual([]);
		expect(r.shouldSendSteering).toBe(false);
	});
});

describe("checkBudgetOnTurnEnd — token 阈值", () => {
	it("token < 70% → 无预警", () => {
		expect(checkBudgetOnTurnEnd(makeBudgetState({ tokensUsed: 600, budget: { tokenBudget: 1000 } })).warnings).toEqual([]);
	});
	it("token >= 70% 未发 → warning70", () => {
		const s = makeBudgetState({ tokensUsed: 700, budget: { tokenBudget: 1000 } });
		expect(checkBudgetOnTurnEnd(s).warnings).toContainEqual({ type: "warning70" });
	});
	it("token >= 70% 已发 → 不重复", () => {
		const s = makeBudgetState({ tokensUsed: 750, tokenWarning70Sent: true, budget: { tokenBudget: 1000 } });
		expect(checkBudgetOnTurnEnd(s).warnings).not.toContainEqual({ type: "warning70" });
	});
	it("token >= 90% 未发 steering → shouldSendSteering", () => {
		const s = makeBudgetState({ tokensUsed: 950, budget: { tokenBudget: 1000 } });
		expect(checkBudgetOnTurnEnd(s).shouldSendSteering).toBe(true);
	});
	it("token >= 100% 已发 steering → terminal exceeded", () => {
		const s = makeBudgetState({ tokensUsed: 1000, budgetLimitSteeringSent: true, budget: { tokenBudget: 1000 } });
		expect(checkBudgetOnTurnEnd(s).terminal).toEqual({ type: "exceeded" });
	});
});

// ── checkBudgetOnResume ──────────────────────────────

describe("checkBudgetOnResume", () => {
	// 注意：用 @fast-check/vitest 的 it 时普通断言须用块体（表达式体返回 matcher 结果会被 fast-check 当 property predicate 判 false）
	it("无预算 → null", () => {
		expect(checkBudgetOnResume(makeBudgetState())).toBeNull();
	});
	it("token 超额 → exceeded", () => {
		const s = makeBudgetState({ tokensUsed: 1000, budget: { tokenBudget: 1000 } });
		expect(checkBudgetOnResume(s)).toEqual({ type: "exceeded" });
	});
	it("未超额 → null", () => {
		const s = makeBudgetState({ tokensUsed: 500, budget: { tokenBudget: 1000 } });
		expect(checkBudgetOnResume(s)).toBeNull();
	});
});

// ── 百分比 ────────────────────────────────────────

describe("getTokenUsagePercent", () => {
	it("无 tokenBudget → 0", () => {
		expect(getTokenUsagePercent(makeBudgetState())).toBe(0);
	});
	it("50% token", () => {
		expect(getTokenUsagePercent(makeBudgetState({ tokensUsed: 500, budget: { tokenBudget: 1000 } }))).toBe(50);
	});
});

// ── getBudgetSeverity（H4 阈值单源）──────────────

describe("getBudgetSeverity", () => {
	// 单调非递减：比率越大严重度不降（不硬编码阈值，捕捉排序 bug）
	it.prop([ratioArb, ratioArb])("单调非递减：r1 ≤ r2 ⟹ rank(severity(r1)) ≤ rank(severity(r2))", (a, b) => {
		const [r1, r2] = a <= b ? [a, b] : [b, a];
		return BUDGET_RANK[getBudgetSeverity(r1)] <= BUDGET_RANK[getBudgetSeverity(r2)];
	});
	// 三分区 property 固定阈值边界（捕捉 0.9/0.7 被改）
	it.prop([f64(0.9, 1)])("r ≥ 0.9 → danger", (r) => getBudgetSeverity(r) === "danger");
	it.prop([f64(0.7, 0.9).filter((r) => r < 0.9)])("0.7 ≤ r < 0.9 → warn", (r) => getBudgetSeverity(r) === "warn");
	it.prop([f64(0, 0.7).filter((r) => r < 0.7)])("r < 0.7 → ok", (r) => getBudgetSeverity(r) === "ok");
});

// ── getBudgetColor（复用 severity 阈值，映射 ThemeColor）──

describe("getBudgetColor", () => {
	it("severity → color 映射（danger→error / warn→warning / ok→muted）", () => {
		expect(getBudgetColor(95)).toBe("error");
		expect(getBudgetColor(75)).toBe("warning");
		expect(getBudgetColor(50)).toBe("muted");
	});
});
