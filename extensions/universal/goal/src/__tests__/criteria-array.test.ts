/**
 * successCriteria string[] 全链测试（schema / adapter / 持久化迁移 / 声明文本单源锁）
 *
 * W1：successCriteria 从单条自由文本 string 结构化为条件数组 string[]
 *（1~8 条、每条单行短条件）。四段覆盖面：
 * A. schema 层：接受 string[]、拒绝空数组/超限/含换行项（Typebox Value.Check 与 pi
 *    生产校验器 Compile(schema).Check 同源）
 * B. adapter 层：handleCreate 接收 string[]，空数组/空串项/脏元素 → throw 含 Correct: 正例
 * C. 持久化层：string → string[] 迁移（按行拆分、trim、去空行、空态归一 undefined）
 *    与新格式 round-trip
 * D. 声明文本单源锁：粒度约束只在 schema description 承载，工具 description 与
 *    promptGuidelines 不复述（回填即红，来源见设计 tool-declaration-slimming.md §3.3 D1）
 *
 * criteria-array-schema/adapter/migration/prompt-guidance 四文件并簇（test-growth
 * cpuSeconds 棘轮，2026-12-14）：隔离环境按测试文件建立，逐文件装载成本 ≈ 0.2s CPU，
 * 同主题用例零改动合并即回收该成本。
 *
 * D 段为什么按源码文本断言而非 import：description / promptGuidelines 内联在
 * registerGoalControlTool、未导出常量；断言按 marker 切片（禁止跨块 [\s\S]*? 全文
 * 穿越，否则删掉某层约束后其余层文本仍能命中，测试假绿）。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { Value } from "typebox/value";

import { GoalControlParams, handleCreate, type GoalControlParamsT } from "../adapters/goal-control-adapter";
import { createGoalState } from "../engine/goal";
import type { GoalRuntimeState } from "../engine/types";
import { deserializeState, makeHistoryEntry, serializeState } from "../persistence";
import type { UiPort } from "../ports";
import type { ServicePorts } from "../service";
import { createGoalSession } from "../session";

// ═══════════════════════════════════════════════════════
// A. schema 层：successCriteria 结构化约束
// ═══════════════════════════════════════════════════════

describe("goal_control schema — successCriteria string[]", () => {
	it("valid: successCriteria 为 string[] → 通过", () => {
		expect(
			Value.Check(GoalControlParams, {
				action: "create",
				objective: "x",
				successCriteria: ["criterion 1", "criterion 2"],
			}),
		).toBe(true);
	});

	it("valid: successCriteria 单项 → 通过", () => {
		expect(
			Value.Check(GoalControlParams, {
				action: "create",
				objective: "x",
				successCriteria: ["single criterion"],
			}),
		).toBe(true);
	});

	it("valid: successCriteria 8 项（上限）→ 通过", () => {
		const criteria = Array.from({ length: 8 }, (_, i) => `criterion ${i + 1}`);
		expect(
			Value.Check(GoalControlParams, {
				action: "create",
				objective: "x",
				successCriteria: criteria,
			}),
		).toBe(true);
	});

	it("invalid: successCriteria 空数组 → 拒绝", () => {
		expect(
			Value.Check(GoalControlParams, {
				action: "create",
				objective: "x",
				successCriteria: [],
			}),
		).toBe(false);
	});

	it("invalid: successCriteria 超过 8 项 → 拒绝", () => {
		const criteria = Array.from({ length: 9 }, (_, i) => `criterion ${i + 1}`);
		expect(
			Value.Check(GoalControlParams, {
				action: "create",
				objective: "x",
				successCriteria: criteria,
			}),
		).toBe(false);
	});

	it("invalid: successCriteria 项含换行符 → 拒绝", () => {
		expect(
			Value.Check(GoalControlParams, {
				action: "create",
				objective: "x",
				successCriteria: ["line1\nline2"],
			}),
		).toBe(false);
	});

	it("invalid: successCriteria 项含孤立 \\r（CR）→ 拒绝（pattern ^[^\\r\\n]+$ 拦截）", () => {
		expect(
			Value.Check(GoalControlParams, {
				action: "create",
				objective: "x",
				successCriteria: ["a\rb"],
			}),
		).toBe(false);
	});

	it("invalid: successCriteria 为空 string（旧格式）→ 拒绝", () => {
		expect(
			Value.Check(GoalControlParams, {
				action: "create",
				objective: "x",
				successCriteria: "single string",
			}),
		).toBe(false);
	});

	it("invalid: successCriteria 项为空 string → 拒绝（schema minLength:1）", () => {
		// schema minLength:1 拒绝空字符串项
		expect(
			Value.Check(GoalControlParams, {
				action: "create",
				objective: "x",
				successCriteria: [""],
			}),
		).toBe(false);
	});
});

// ═══════════════════════════════════════════════════════
// B. adapter 层：handleCreate 接收 string[]
// ═══════════════════════════════════════════════════════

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
			appendState: (s) => { states.push(s); },
			appendHistory: (e) => { history.push(e); },
		},
		ui: {
			setWidget: () => {},
			setStatus: () => {},
			notify: (text, level) => { notifications.push({ text, level }); },
			hasUI: true,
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

describe("handleCreate — successCriteria string[]", () => {
	it("successCriteria string[] → state.successCriteria 为 string[]", () => {
		const session = createGoalSession();
		const ports = makeFakePorts();

		const details = handleCreate(
			{
				action: "create",
				slug: "test-goal",
				objective: "do something",
				successCriteria: ["criterion 1", "criterion 2", "criterion 3"],
			},
			session,
			ports,
		);

		expect(details.action).toBe("create");
		expect(details.status).toBe("active");
		expect(session.state!.successCriteria).toEqual(["criterion 1", "criterion 2", "criterion 3"]);
	});

	it("successCriteria 空数组 → throw", () => {
		const session = createGoalSession();
		const ports = makeFakePorts();

		expect(() =>
			handleCreate(
				{
					action: "create",
					objective: "do something",
					successCriteria: [],
				},
				session,
				ports,
			),
		).toThrow(/successCriteria/);
	});

	it("successCriteria 含空串项 → throw（U6：文案含 Correct: 恢复正例）", () => {
		const session = createGoalSession();
		const ports = makeFakePorts();

		expect(() =>
			handleCreate(
				{
					action: "create",
					objective: "do something",
					successCriteria: ["valid", "  ", "also valid"],
				},
				session,
				ports,
			),
		).toThrow(/successCriteria[\s\S]*Correct:/);
	});

	it.each([
		["LF", ["line1\nline2"]],
		["CRLF", ["a\r\nb"]],
		["孤立 CR", ["a\rb"]],
	])("U7: 条目含换行（%s）→ throw 且文案含「单行」提示与 Correct: 正例", (_label, criteria) => {
		const session = createGoalSession();
		const ports = makeFakePorts();

		expect(() =>
			handleCreate(
				{
					action: "create",
					objective: "do something",
					successCriteria: criteria,
				},
				session,
				ports,
			),
		).toThrow(/successCriteria[\s\S]*single-line[\s\S]*Correct:/);
	});

	it("U28②: 非 string 元素（绕过 schema 直调 handler）→ 业务 throw 含 Correct:，不产生 TypeError", () => {
		const session = createGoalSession();
		const ports = makeFakePorts();

		// 直调 handler 绕过 schema 校验（测试/异常路径可能传入脏元素），断言运行时 typeof 防御
		const dirtyParams = {
			action: "create",
			objective: "do something",
			successCriteria: [1, null, true],
		} as unknown as GoalControlParamsT;

		expect(() => handleCreate(dirtyParams, session, ports)).toThrow(/successCriteria[\s\S]*Correct:/);
		expect(() => handleCreate(dirtyParams, session, ports)).not.toThrow(TypeError);
	});

	it("U5b: 恰 1 条与恰 8 条（含 emoji/中文）→ schema 与 handleCreate 双层均不 throw，state 长度 1/8", () => {
		// 恰 8 条，含 emoji/中文（pattern ^[^\r\n]+$ 不误杀多字节字符）
		const eight = [
			"通过测试✅",
			"条件二：构建成功",
			"tsc --noEmit clean",
			"文件 X 存在且含内容 Y",
			"docs updated 📄",
			"review done",
			"no regressions",
			"ship it 🚀",
		];

		// schema 层：minItems:1 / maxItems:8 边界正值
		expect(
			Value.Check(GoalControlParams, {
				action: "create",
				objective: "do something",
				successCriteria: ["single"],
			}),
		).toBe(true);
		expect(
			Value.Check(GoalControlParams, {
				action: "create",
				objective: "do something",
				successCriteria: eight,
			}),
		).toBe(true);

		// handleCreate 直调层：均不 throw，state 数组长度 1/8
		const session1 = createGoalSession();
		expect(() =>
			handleCreate(
				{ action: "create", objective: "do something", successCriteria: ["single"] },
				session1,
				makeFakePorts(),
			),
		).not.toThrow();
		expect(session1.state!.successCriteria).toHaveLength(1);

		const session8 = createGoalSession();
		expect(() =>
			handleCreate(
				{ action: "create", objective: "do something", successCriteria: eight },
				session8,
				makeFakePorts(),
			),
		).not.toThrow();
		expect(session8.state!.successCriteria).toHaveLength(8);
	});

	it("successCriteria undefined → throw", () => {
		const session = createGoalSession();
		const ports = makeFakePorts();

		expect(() =>
			handleCreate(
				{
					action: "create",
					objective: "do something",
				},
				session,
				ports,
			),
		).toThrow(/successCriteria.*required/);
	});
});

// ═══════════════════════════════════════════════════════
// C. 持久化层：string → string[] 迁移与 round-trip
// ═══════════════════════════════════════════════════════

/** 构造含指定 successCriteria 的旧持久化数据（其余必填字段齐全）。 */
function makeLegacyData(successCriteria: unknown): Record<string, unknown> {
	return {
		goalId: "g1",
		objective: "test",
		status: "active",
		successCriteria,
		tokensUsed: 0,
		timeStartedAt: 1000,
		timeUsedSeconds: 0,
		budget: {},
		budgetLimitSteeringSent: false,
		lastBlockerReason: null,
		tokenWarning70Sent: false,
		tokenWarning90Sent: false,
		lastTurnTokensUsed: 0,
		currentTurnIndex: 0,
	};
}

describe("GoalRuntimeState.successCriteria — string[] 类型", () => {
	it("createGoalState 返回 string[] 类型的 successCriteria", () => {
		const state = createGoalState("obj", undefined, undefined, ["criterion 1", "criterion 2"]);
		expect(Array.isArray(state.successCriteria)).toBe(true);
		expect(state.successCriteria).toEqual(["criterion 1", "criterion 2"]);
	});

	it("createGoalState 无 successCriteria → undefined", () => {
		const state = createGoalState("obj");
		expect(state.successCriteria).toBeUndefined();
	});
});

describe("serializeState / deserializeState — string[] round-trip", () => {
	it("successCriteria string[] 正确 round-trip", () => {
		const state = createGoalState("obj", undefined, "slug", ["a", "b", "c"]);
		const serialized = serializeState(state);
		const deserialized = deserializeState(serialized as unknown as Record<string, unknown>);
		expect(deserialized.successCriteria).toEqual(["a", "b", "c"]);
	});

	it("successCriteria undefined 正确 round-trip", () => {
		const state = createGoalState("obj");
		const serialized = serializeState(state);
		const deserialized = deserializeState(serialized as unknown as Record<string, unknown>);
		expect(deserialized.successCriteria).toBeUndefined();
	});

	it("makeHistoryEntry 数组 round-trip 深相等（U15b：history 数据数组形态不丢）", () => {
		const state = createGoalState("obj", undefined, "slug", ["a", "b"]);
		const entry = makeHistoryEntry(state);
		// history entry 经 JSON 序列化（appendHistory 落盘）→ 反序列化后仍为同形态数组
		const restored = JSON.parse(JSON.stringify(entry)) as { successCriteria?: string[] };
		expect(restored.successCriteria).toEqual(["a", "b"]);
	});
});

describe("deserializeState — 旧数据迁移 string → string[]（按行拆分）", () => {
	it("U10: 单行 string → 单元素数组", () => {
		const state = deserializeState(makeLegacyData("tests pass"));
		expect(state.successCriteria).toEqual(["tests pass"]);
	});

	it("U11: 多行 string（含空白与空行）→ 逐条 trim、去空行", () => {
		const state = deserializeState(makeLegacyData("a\n b \n\nc"));
		expect(state.successCriteria).toEqual(["a", "b", "c"]);
	});

	it("U11b: CRLF 与混合换行均正确拆分（无 \\r 残留）", () => {
		expect(deserializeState(makeLegacyData("cond-1\r\ncond-2\r\ncond-3")).successCriteria).toEqual([
			"cond-1",
			"cond-2",
			"cond-3",
		]);
		expect(deserializeState(makeLegacyData("a\nb\r\nc\rd")).successCriteria).toEqual(["a", "b", "c", "d"]);
	});

	it("U11c: 纯分隔符（\\r\\n / \\r / \\n）→ undefined（空态归一）", () => {
		expect(deserializeState(makeLegacyData("\r\n")).successCriteria).toBeUndefined();
		expect(deserializeState(makeLegacyData("\r")).successCriteria).toBeUndefined();
		expect(deserializeState(makeLegacyData("\n")).successCriteria).toBeUndefined();
	});

	it("U12: 新格式 string[] → 原样保留（不二次拆分、不 trim）", () => {
		const state = deserializeState(makeLegacyData(["item a", "item b"]));
		expect(state.successCriteria).toEqual(["item a", "item b"]);
	});

	it("U12: 缺 successCriteria 字段 → undefined", () => {
		const data = makeLegacyData(undefined);
		delete data.successCriteria;
		expect(deserializeState(data).successCriteria).toBeUndefined();
	});

	it("U13: 旧 string 拆分后 10 条 → 全部保留不截断（迁移不丢数据）", () => {
		const tenLines = Array.from({ length: 10 }, (_, i) => `cond ${i + 1}`).join("\n");
		const state = deserializeState(makeLegacyData(tenLines));
		expect(state.successCriteria).toHaveLength(10);
		expect(state.successCriteria).toEqual(Array.from({ length: 10 }, (_, i) => `cond ${i + 1}`));
	});

	it("U14: 全空白 string（含空串）→ undefined（空态归一）", () => {
		expect(deserializeState(makeLegacyData(" \n ")).successCriteria).toBeUndefined();
		expect(deserializeState(makeLegacyData("   ")).successCriteria).toBeUndefined();
		expect(deserializeState(makeLegacyData("")).successCriteria).toBeUndefined();
	});

	it("U14b: 脏数据类型 → 防御性丢弃为 undefined（不 throw）", () => {
		for (const dirty of [42, null, true, ["a", ["b", "c"]], ["a", null]]) {
			const state = deserializeState(makeLegacyData(dirty));
			expect(state.successCriteria).toBeUndefined();
		}
	});
});

describe("makeHistoryEntry — 数组形态透传", () => {
	it("state.successCriteria 数组透传到 entry（类型链不变形）", () => {
		const state = createGoalState("obj", undefined, "slug", ["x", "y"]) as GoalRuntimeState;
		expect(makeHistoryEntry(state).successCriteria).toEqual(["x", "y"]);
	});
});

// ═══════════════════════════════════════════════════════
// D. 声明文本单源锁：粒度约束只在 schema description 承载
// ═══════════════════════════════════════════════════════

const __dirname = dirname(fileURLToPath(import.meta.url));
const ADAPTER_SRC = readFileSync(
	join(__dirname, "../adapters/goal-control-adapter.ts"),
	"utf-8",
);

/** 按 marker 切片（含 start，不含 end）。marker 缺失时抛可定位错误，防切片静默错位。 */
function sliceBetween(src: string, startMarker: string, endMarker: string): string {
	const start = src.indexOf(startMarker);
	if (start === -1) {
		throw new Error(`start marker not found in goal-control-adapter.ts: ${startMarker}`);
	}
	const end = src.indexOf(endMarker, start + startMarker.length);
	if (end === -1) {
		throw new Error(`end marker "${endMarker}" not found after "${startMarker}" in goal-control-adapter.ts`);
	}
	return src.slice(start, end);
}

// ── 第 1 层切片：参数 schema（从模块导出直读，非文本匹配）──────

const successCriteriaSchema = GoalControlParams.properties.successCriteria;
const PARAM_DESCRIPTION =
	typeof successCriteriaSchema.description === "string" ? successCriteriaSchema.description : "";

// ── 第 2 层切片：工具 description 模板字面量（"description: `" 到结束反引号）──

const TOOL_DESCRIPTION = sliceBetween(ADAPTER_SRC, "description: `", "`");

// ── 第 3 层切片：promptGuidelines 赋值块 ─────────────────────
// 结束 "]" 不能用 indexOf 找——块内 guideline 文本自身含 "string[]" 的 "]"，
// 故按行扫描 trim() === "]," 的行作块尾（缩进无关）。

function extractPromptGuidelinesBlock(src: string): string {
	const startMarker = "promptGuidelines: [";
	const start = src.indexOf(startMarker);
	if (start === -1) {
		throw new Error(`start marker not found in goal-control-adapter.ts: ${startMarker}`);
	}
	const blockLines: string[] = [];
	for (const line of src.slice(start).split("\n")) {
		blockLines.push(line);
		if (line.trim() === "],") return blockLines.join("\n");
	}
	throw new Error('promptGuidelines block closing "]," line not found in goal-control-adapter.ts');
}

const PROMPT_GUIDELINES_BLOCK = extractPromptGuidelinesBlock(ADAPTER_SRC);
// create 条目：块内以 `"create:` 开头的单行 guideline（源码中每条 guideline 独占一行）
const CREATE_GUIDELINE_LINE = PROMPT_GUIDELINES_BLOCK.split("\n").find((line) =>
	line.trim().startsWith('"create:'),
);
if (CREATE_GUIDELINE_LINE === undefined) {
	throw new Error('create guideline line not found in promptGuidelines block of goal-control-adapter.ts');
}

describe("第 1 层：successCriteria 参数 schema description（粒度约束唯一承载位）", () => {
	it("schema 结构为 string[]（type: array + items type: string）", () => {
		expect(successCriteriaSchema.type).toBe("array");
		expect(successCriteriaSchema.items.type).toBe("string");
	});

	it("description 含条数区间语义（1~8 条，与 minItems/maxItems 对齐）", () => {
		expect(PARAM_DESCRIPTION).toMatch(/1~8\s*条/);
	});

	it("description 含每条单行短条件语义", () => {
		expect(PARAM_DESCRIPTION).toContain("单行");
	});

	it("description 含数组语义（完成条件数组）", () => {
		expect(PARAM_DESCRIPTION).toContain("完成条件数组");
	});

	it("description 含高层终态条件语义（非愿景、非细粒度清单）", () => {
		expect(PARAM_DESCRIPTION).toContain("高层终态条件");
		expect(PARAM_DESCRIPTION).toContain("不是愿景");
	});

	it("description 含只引用不复制 + 禁止倾倒完整规格语义", () => {
		expect(PARAM_DESCRIPTION).toContain("细粒度检查清单放 todo/plan");
		expect(PARAM_DESCRIPTION).toContain("只引用不复制");
		expect(PARAM_DESCRIPTION).toContain("禁止倾倒完整规格");
	});
});

describe("第 2 层：工具 description（单源化：枚举 + 指向，不复述）", () => {
	it("description 含 action 枚举与 schema 字段说明指向", () => {
		expect(TOOL_DESCRIPTION).toContain("create（创建）| complete（完成）| report_blocked（阻塞报告）");
		expect(TOOL_DESCRIPTION).toContain("见 schema 字段说明");
	});

	it("description 不复述粒度约束（负断言：回填即红）", () => {
		expect(TOOL_DESCRIPTION).not.toMatch(/3~8\s*条/);
		expect(TOOL_DESCRIPTION).not.toContain("细粒度检查清单放 todo/plan");
		expect(TOOL_DESCRIPTION).not.toContain("只引用不复制");
		expect(TOOL_DESCRIPTION).not.toContain("禁止倾倒完整规格");
	});
});

describe("第 3 层：promptGuidelines create 条目（触发纪律，不复述粒度约束）", () => {
	it("create 条目含主动触发纪律（复杂多步骤工作 + 值得追踪自查）", () => {
		expect(CREATE_GUIDELINE_LINE).toMatch(/proactively start a goal for complex, multi-step work/);
		expect(CREATE_GUIDELINE_LINE).toContain("is this worth tracking to completion with verification?");
	});

	it("create 条目含禁止场景纪律（琐碎任务/已有目标不建 + 恢复指引）", () => {
		expect(CREATE_GUIDELINE_LINE).toContain("trivial single-step tasks");
		expect(CREATE_GUIDELINE_LINE).toContain("/goal resume or /goal clear");
	});

	it("create 条目不复述粒度约束（负断言：回填即红）", () => {
		expect(CREATE_GUIDELINE_LINE).not.toMatch(/3~8 high-level terminal conditions as string\[\]/);
		expect(CREATE_GUIDELINE_LINE).not.toContain("Fine-grained checklists belong in todo/plan");
		expect(CREATE_GUIDELINE_LINE).not.toContain("Do NOT dump full specs into successCriteria");
	});
});
