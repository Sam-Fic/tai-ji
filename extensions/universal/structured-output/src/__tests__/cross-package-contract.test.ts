// 跨包契约测试（MF-6）：structured-output ↔ subagent-workflow
//
// 落点 = src/__tests__/（tool-declaration-slimming U-B1：任务书 testCommand 的字面
// 路径；vitest include 双目录 tests/** + src/__tests__/** 同包覆盖）
//
// 两包是独立 npm 包不能直接 import（发布产物里跨包相对 import 悬空）——env 名 /
// schema 大小上限等契约常量各自保留副本，本文件在测试期动态 import SW 侧源码叶子
// 模块，锁「字节相等」防止任一端静默改名/改值（漂移检查）。
//
// 降级策略：SW 侧叶子模块未就位 / 模块结构不符（import 失败、导出缺失）时，
// 用例 skip，不阻塞本包测试；SW 侧抽出/导出后自动生效。
//
// ② 组背景（mock 失真图谱）：SO 测试环境已把 "typebox" alias 到真实包
//（vitest.config.ts，与 subagent-workflow 同款），SW 叶子的 schema 构造本身已是真实
// 形态；② 组仍保留 vi.doMock 把真实 typebox 注入 "typebox" 解析位作双保险（即使
// alias 回落 mock，本组断言仍在真实 schema 上判定）。③ 组再用真实 pi-ai 的
// validateToolArguments（SO 环境无 pi-ai alias，直连根 node_modules 实装版）对同一
// schema 跑端到端校验路径，构成失真的最小真实面防线。

import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { beforeAll, describe, expect, it, vi } from "vitest";

import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from "../../../../../test-guard/integration-gate.ts";

import { ENV_SCHEMA, SO_SCHEMA_SIZE_WARN_BYTES } from "../../src/index.js";

// 本包 vitest alias 已把 "typebox" 指向真实包；createRequire 走 node 解析拿同一
// 真实模块——保留此通路作双保险（若 alias 回落 mock，注入仍保证本组真实构造）。
const nodeRequire = createRequire(import.meta.url);
const REAL_TYPEBOX = nodeRequire("typebox") as {
  Type: Record<string, (...args: unknown[]) => unknown>;
};
const REAL_TYPEBOX_COMPILE = nodeRequire("typebox/compile") as {
  Compile: (schema: unknown) => { Check: (value: unknown) => boolean; Errors: (value: unknown) => Iterable<{ message: string; instancePath: string }> };
};

/**
 * 动态 import 相对路径（本文件目录为基准）。注：不能用裸相对 specifier——Vite
 * 运行时对变量的相对 specifier 会相对项目根折叠（"../../x" → "/x"，实测）
 * 而非相对本文件；file URL 绝对路径是稳定通路。
 */
async function dynamicImportRelative(spec: string): Promise<unknown> {
	const here = dirname(fileURLToPath(import.meta.url));
	return import(pathToFileURL(join(here, spec)).href);
}

// ── ① schema env 契约（PI_WORKFLOW_SCHEMA / 256KiB 上限）─────────────────

/**
 * 对端叶子模块候选路径（相对本文件）。对端调整叶子布局时在此追加候选。
 * 契约对端迁移史：subagent-workflow 包 → packages/subagent-core shared/schema-env.ts
 *（死副本已删）→ 现 SSOT = packages/pi-subagent-cli/src/constants.ts（零依赖纯常量
 * 叶子；硬拒线消费方为 pi 侧 spawn-args.ts applySchemaEnvToChildEnv）。
 */
const SW_SCHEMA_ENV_CANDIDATES = [
	"../../../../../packages/pi-subagent-cli/src/constants.ts",
];

async function tryImportSwSchemaEnv(): Promise<Record<string, unknown> | undefined> {
	for (const spec of SW_SCHEMA_ENV_CANDIDATES) {
		try {
			const mod = (await dynamicImportRelative(spec)) as Record<string, unknown>;
			if (mod && typeof mod.SCHEMA_ENV_VAR === "string") return mod;
		} catch {
			// 模块不存在 / 依赖链断裂 → 下一候选（SW 侧叶子未就位时用例 skip）
		}
	}
	return undefined;
}

describe("cross-package contract: schema env（structured-output ↔ pi-subagent-cli）", () => {
	it("SW SCHEMA_ENV_VAR 与 SO ENV_SCHEMA 字节相等（env 名漂移检查）", async (ctx) => {
		const mod = await tryImportSwSchemaEnv();
		if (!mod) {
			// SW 侧叶子模块未就位（schema-env.ts 被移动/改名）时的降级 skip；
			// 期间两侧常量靠各自 [跨包契约 SSOT] 注释人工对齐。
			ctx.skip();
			return;
		}
		expect(mod.SCHEMA_ENV_VAR).toBe(ENV_SCHEMA);
	});

	it("SW SCHEMA_ENV_MAX_BYTES 与 SO SO_SCHEMA_SIZE_WARN_BYTES 字节相等（SO 提示线 = SW 硬拒线，SO-DATA-4）", async (ctx) => {
		const mod = await tryImportSwSchemaEnv();
		if (!mod || typeof mod.SCHEMA_ENV_MAX_BYTES !== "number") {
			ctx.skip(); // 降级 skip，同上
			return;
		}
		expect(mod.SCHEMA_ENV_MAX_BYTES).toBe(SO_SCHEMA_SIZE_WARN_BYTES);
	});
});

// ── ② SW tool schema 常量校验（真实 typebox 构造 + 编译，mock 失真对照基准）────────────

/** SW 侧 schema 叶子候选路径（相对本文件）。SW 侧调整叶子布局时在此追加候选。 */
const SW_TOOL_SCHEMA_CANDIDATES = ["../../../subagent-workflow/src/interface/tool/subagent-tool-schema.ts"];

/**
 * 动态 import SW schema 叶子，拿真实 typebox 构造的 Subagent*Params（D3 拆分三 schema）。
 *
 * 关键通路：SW 叶子经 `import { Type } from "typebox"` 构造 schema。本包 vitest
 * alias 已指向真实包，叶子默认即真实构造；vi.doMock 再把真实 typebox 注入
 * "typebox" 解析位（doMock 注册在 alias 解析后的 resolved id 上，与叶子 import
 * 命中同一 id）作双保险——alias 回落 mock 时本组断言仍在真实 schema 上判定。
 * 加载后立即 doUnmock，不影响本包其他测试。
 */
async function importSwSubagentSchema(): Promise<Record<string, unknown> | undefined> {
	for (const spec of SW_TOOL_SCHEMA_CANDIDATES) {
		try {
			vi.doMock("typebox", () => REAL_TYPEBOX);
			try {
				const mod = (await dynamicImportRelative(spec)) as Record<string, unknown>;
				const schema = mod.SubagentStartParams;
				if (schema !== null && typeof schema === "object" && "properties" in schema) return mod;
			} finally {
				vi.doUnmock("typebox");
			}
		} catch {
			// SW 叶子未就位 / 依赖链在 SO 环境不可解析 → 下一候选（降级 skip）
		}
	}
	return undefined;
}

/** schema 上的关键字段视图（局部结构类型，禁止 any）。 */
interface SchemaView {
	properties: Record<string, Record<string, unknown>>;
	required?: unknown;
}

function asSchemaView(schema: unknown, label: string): SchemaView {
	if (schema === null || typeof schema !== "object") {
		throw new Error(`SW ${label} is not an object schema`);
	}
	const rec = schema as Record<string, unknown>;
	if (rec.properties === null || typeof rec.properties !== "object") {
		throw new Error(`SW ${label} has no properties`);
	}
	return { properties: rec.properties as SchemaView["properties"], required: rec.required };
}

/** 断言 properties[key] 声明了非空 string description（转换链路丢 description = 模型理解被削弱）。 */
function expectDescription(props: SchemaView["properties"], key: string): void {
	const desc = props[key]?.description;
	expect(typeof desc === "string" && desc.length > 0, `properties.${key}.description preserved as non-empty string`).toBe(true);
}

// 首次动态 import SW 叶子 + 真实 typebox/pi-ai 依赖链的 transform 成本随宿主负载
// 波动无确定上界（冷 transform 9.6s / 暖缓存 510ms，超 2s 慢用例判据）——同
// E2E-INTEG-79「非用例本身慢」族，挂 TAIJI_TEST_INTEGRATION 门控移出默认组，
// CI 设 env 真跑（E2E-INTEG-81 登记；门控 SSOT = test-guard/integration-gate.ts）。
//
// 首载预热（判据「重组件首载移 beforeAll 预热共享」）：transform 是 setup 成本
// 不是用例语义——移入 beforeAll 后各用例只跑纯逻辑断言；hook 保留 30s 预算作
// CI 冷缓存余量。beforeAll 置于门控 describe 内部：skip 态零执行（首载成本不
// 回流默认组）。

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
	`cross-package contract: SW subagent tool schema（真实 typebox 校验，D3 拆分后）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ""}`,
	() => {
	let mod: Record<string, unknown> | undefined;

	// 首载预热：transform 是 setup 成本不是用例语义；skip 态本 describe 整体不
	// 执行，首载成本不回流默认组。30s 预算作 CI 冷缓存余量。
	beforeAll(async () => {
		mod = await importSwSubagentSchema();
	}, 30_000);

	it("SW 叶子定位 + 真实 typebox 构造形态存活：subagent_start 必填性真实化（required=[task,slug]）", async (ctx) => {
		if (!mod) {
			// SW 侧叶子未就位（subagent-tool-schema.ts 被移动/改名）时的降级 skip；
			// 期间 schema 回归由 SW 包自身测试覆盖（但那侧是 mock typebox，无此防线）。
			ctx.skip();
			return;
		}
		const start = asSchemaView(mod.SubagentStartParams, "SubagentStartParams");

		// required 存活（D3 拆分收益本体）：task/slug 是真实必填（原单工具 21 可选拍平
		// 下 schema 表达不了）。精确断言：改必填集必须同时改本断言。
		expect(start.required, "SubagentStartParams.required = [task, slug]（拆分必填性真实化）").toEqual(["task", "slug"]);

		// start 路径类参数：pattern ^/（R6 加入的绝对路径约束）+ description
		expect(start.properties.skillPath?.pattern, "skillPath.pattern preserved").toBe("^/");
		expect(start.properties.cwd?.pattern, "cwd.pattern preserved").toBe("^/");
		expectDescription(start.properties, "skillPath");
		expectDescription(start.properties, "cwd");

		// slug maxLength 与 SW 侧 SLUG_MAX_LENGTH 常量联动（抽叶子后同址）
		expect(start.properties.slug?.maxLength, "slug.maxLength === SLUG_MAX_LENGTH").toBe(mod.SLUG_MAX_LENGTH);
		expect(mod.SLUG_MAX_LENGTH).toBe(35);
		expectDescription(start.properties, "slug");
		expectDescription(start.properties, "task");

		// thinkingLevel 枚举 = THINKING_ORDER SSOT（叶子从 shared/model-ref 派生）
		expect(start.properties.thinkingLevel?.enum).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
	});

	it("subagent_manage / subagent_message：action 小枚举 + 嵌套 required 存活（D3 范围裁决）", async (ctx) => {
		if (!mod) mod = await importSwSubagentSchema();
		if (!mod) {
			ctx.skip();
			return;
		}
		const manage = asSchemaView(mod.SubagentManageParams, "SubagentManageParams");
		// manage 顶层唯一必填是 action（小枚举保留是 D3 范围裁决：参数同构、条件必填失真可忽略）
		expect(manage.required).toEqual(["action"]);
		expect(manage.properties.action?.enum).toEqual(["list", "cancel", "close"]);
		// 嵌套对象 required 存活：cancelParam.subagentId / closeParam.subagentId 非 Optional
		expect((manage.properties.cancelParam as SchemaView | undefined)?.required).toEqual(["subagentId"]);
		expect((manage.properties.closeParam as SchemaView | undefined)?.required).toEqual(["subagentId"]);

		const message = asSchemaView(mod.SubagentMessageParams, "SubagentMessageParams");
		expect(message.required).toEqual(["action"]);
		expect(message.properties.action?.enum).toEqual(["message", "fork-from"]);
		// messageParam.subagentId/text 非 Optional → 嵌套 required
		expect((message.properties.messageParam as SchemaView | undefined)?.required).toEqual(["subagentId", "text"]);
		expect((message.properties.forkFromParam as SchemaView | undefined)?.required).toEqual(["sourceSubagentId"]);
		// interrupt 退役参数兼容语义（存量调用防 schema 报错）保留
		const messageParamProps = (message.properties.messageParam as SchemaView | undefined)?.properties;
		if (messageParamProps === undefined) throw new Error("messageParam has no properties");
		expectDescription(messageParamProps, "interrupt");
	});

	it("subagents 批量：成员对象 required=[task] + agent pattern ^/ + THINKING_ORDER 枚举（批量终态）", async (ctx) => {
		if (!mod) mod = await importSwSubagentSchema();
		if (!mod) {
			ctx.skip();
			return;
		}
		const batch = asSchemaView(mod.SubagentsParams, "SubagentsParams");
		// 顶层唯一必填是 tasks（成员对象数组）；旧 agents/aggregate 键已删除
		expect(batch.required, "SubagentsParams.required = [tasks]").toEqual(["tasks"]);
		expect(Object.keys(batch.properties)).not.toContain("agents");
		expect(Object.keys(batch.properties)).not.toContain("aggregate");

		// tasks 数组：minItems 1 + maxItems 20（与 fan-out 模板 @pi-meta 同值，声明与执行同源）+ items 为成员对象
		expect(batch.properties.tasks?.minItems, "tasks.minItems = 1").toBe(1);
		expect(batch.properties.tasks?.maxItems, "tasks.maxItems = 20（与 fan-out 模板 @pi-meta 同源）").toBe(20);
		const memberRaw: unknown = batch.properties.tasks?.items;
		if (memberRaw === null || typeof memberRaw !== "object") throw new Error("tasks.items is not an object schema");
		const member = memberRaw as SchemaView;
		// 成员对象必填性（批量终态本体）：task 必填 + minLength 1（空白串由工具入口 trim 检查补足）
		expect(member.required, "member.required = [task]").toEqual(["task"]);
		const memberProps = member.properties;
		expect(memberProps.task?.minLength, "task.minLength preserved").toBe(1);
		expectDescription(memberProps, "task");

		// 成员级与运行级 agent 同约束：绝对路径 pattern ^/
		expect(memberProps.agent?.pattern, "member agent.pattern preserved").toBe("^/");
		expect(batch.properties.agent?.pattern, "run-level agent.pattern preserved").toBe("^/");

		// thinkingLevel 枚举与运行级同源（THINKING_ORDER SSOT）
		const THINKING_ORDER_ENUM = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
		expect(memberProps.thinkingLevel?.enum).toEqual(THINKING_ORDER_ENUM);
		expect(batch.properties.thinkingLevel?.enum).toEqual(THINKING_ORDER_ENUM);
	});

	it("subagents 批量：真实 typebox Check 行为（成员对象合法 / 缺 task 拒 / 空 tasks 拒 / 字符串元素拒）", async (ctx) => {
		if (!mod) mod = await importSwSubagentSchema();
		if (!mod) {
			ctx.skip();
			return;
		}
		const batchCompiled = REAL_TYPEBOX_COMPILE.Compile(mod.SubagentsParams);
		// 成员对象合法形态（含全部成员级覆盖字段）+ 运行级 agent 缺省执行者
		expect(batchCompiled.Check({ tasks: [{ task: "t" }] })).toBe(true);
		expect(batchCompiled.Check({ tasks: [{ task: "t", agent: "/abs/a.md", model: "p/m", thinkingLevel: "max" }] })).toBe(true);
		expect(batchCompiled.Check({ tasks: [{ task: "t" }], agent: "/abs/default.md" })).toBe(true);
		// 破坏性变更的拒单面：旧写法在 schema 层即拒（pi 参数校验第一道关卡）
		expect(batchCompiled.Check({ tasks: [] })).toBe(false);
		// maxItems 上界（与 fan-out 模板 @pi-meta 同值 = 20）：20 成员合法、21 在工具声明面即拒
		const twenty = Array.from({ length: 20 }, (_, i) => ({ task: `t${i}` }));
		expect(batchCompiled.Check({ tasks: twenty })).toBe(true);
		expect(batchCompiled.Check({ tasks: [...twenty, { task: "t20" }] })).toBe(false);
		expect(batchCompiled.Check({ tasks: [{ agent: "/a.md" }] })).toBe(false);
		expect(batchCompiled.Check({ tasks: ["legacy string element"] })).toBe(false);
		expect(batchCompiled.Check({ tasks: [{ task: "t", agent: "relative/a.md" }] })).toBe(false);
		expect(batchCompiled.Check({ tasks: [{ task: "" }] })).toBe(false);
		expect(batchCompiled.Check({})).toBe(false);
	});

	it("真实 typebox 编译成功 + Check 行为正确（start 缺 slug 被拒 / manage 最小合法 / 非法 action 拒）", async (ctx) => {
		if (!mod) mod = await importSwSubagentSchema();
		if (!mod) {
			ctx.skip();
			return;
		}
		const startCompiled = REAL_TYPEBOX_COMPILE.Compile(mod.SubagentStartParams);
		expect(typeof startCompiled.Check).toBe("function");
		// 拆分收益的行为范围：task/slug 缺一即拒（原单工具 schema 下 {"task":"..."} 可过校验）
		expect(startCompiled.Check({ task: "t", slug: "s" })).toBe(true);
		expect(startCompiled.Check({ task: "t" })).toBe(false);
		expect(startCompiled.Check({ slug: "s" })).toBe(false);
		expect(startCompiled.Check({})).toBe(false);
		// skillPath 相对穿越被 pattern ^/ 拒绝；绝对路径通过
		expect(startCompiled.Check({ task: "t", slug: "s", skillPath: "../etc" })).toBe(false);
		expect(startCompiled.Check({ task: "t", slug: "s", skillPath: "/abs/skills/x" })).toBe(true);

		const manageCompiled = REAL_TYPEBOX_COMPILE.Compile(mod.SubagentManageParams);
		// 合法最小 args 通过（action:"list" 无必填 param）
		expect(manageCompiled.Check({ action: "list" })).toBe(true);
		expect(manageCompiled.Check({ action: "bogus" })).toBe(false);
		expect(manageCompiled.Check({})).toBe(false);
	});

	it("对照：SW mock specimen 失真存活 + SO alias 解析位约束保全（防 alias 回落 mock）", async () => {
		// SW 包内 mock specimen（包根 mocks/typebox.ts，SW 自身 vitest alias 已指真包，
		// 本文件直读文件作失真样本）：Type.String 丢 options、Object 不生成 required
		const swMock = (await dynamicImportRelative("../../../subagent-workflow/mocks/typebox.ts")) as {
			Type: Record<string, (...args: unknown[]) => unknown>;
		};
		const swBuilt = swMock.Type.Object({ action: swMock.Type.String({ description: "op", pattern: "^/" }) }) as SchemaView;
		expect(swBuilt.required, "SW mock specimen loses required").toBeUndefined();
		expect((swBuilt.properties.action as Record<string, unknown> | undefined)?.description, "SW mock specimen drops description option").toBeUndefined();
		expect((swBuilt.properties.action as Record<string, unknown> | undefined)?.pattern, "SW mock specimen drops pattern option").toBeUndefined();

		// SO 解析位走本包 alias（已指真实 typebox）：约束必须保全——若有人把 alias
		// 回落到丢约束的 mock，此处变红（构造与校验不同源的假绿向量重新出现）。
		const { Type: soRealType } = await import("typebox");
		const soBuilt = soRealType.Object({ action: soRealType.String({ description: "op", pattern: "^/" }) }) as SchemaView;
		expect(soBuilt.required, "SO alias-resolved typebox keeps required").toEqual(["action"]);
		expect((soBuilt.properties.action as Record<string, unknown> | undefined)?.description, "SO alias-resolved typebox keeps description").toBe("op");
		expect((soBuilt.properties.action as Record<string, unknown> | undefined)?.pattern, "SO alias-resolved typebox keeps pattern").toBe("^/");
	});
});

// ── ③ 真实 SDK 冒烟：pi-ai validateToolArguments 对 SW schema 的校验路径（A4）──────
//
// SO 测试环境无 pi-ai alias → 直连根 node_modules 实装版（@earendil-works/pi-ai
// 0.84.1，dist/utils/validation.js：Value.Convert :249 + typebox/compile Compile :210
// + Check :265，失败 throw `Validation failed for tool "<name>"` :272-273；登记 PS-20）。
// 这是 SW schema 在
// 真实消费链（pi 对 tool-call args 的运行时校验器）下的最小真实面：mock typebox
// 失真再重，也影响不到这里的端到端判定。
import { validateToolArguments } from "@earendil-works/pi-ai";

// 同首载 transform 链（缓存随 SW schema describe 关闭而失效，本组首用例成为冷
// 载体）——同批挂门控（E2E-INTEG-81）。
describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
	`cross-package contract: pi-ai validateToolArguments 真实 SDK 冒烟（SW schema，D3 拆分后）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ""}`,
	() => {
	/** pi-ai Tool 形态的最小 stub（只需 name/parameters 参与校验）。 */
	function swTool(mod: Record<string, unknown>, name: string, params: unknown): { name: string; description: string; parameters: unknown } {
		return { name, description: "cross-package contract probe", parameters: params };
	}
	function toolCall(args: Record<string, unknown>, name: string): { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> } {
		return { type: "toolCall", id: "probe-1", name, arguments: args };
	}

	it("subagent_start 合法 args 通过（task+slug+绝对 skillPath）", async (ctx) => {
		const mod = await importSwSubagentSchema();
		if (!mod) {
			ctx.skip();
			return;
		}
		const tool = swTool(mod, "subagent_start", mod.SubagentStartParams);
		expect(validateToolArguments(tool, toolCall({ task: "t", slug: "s" }, "subagent_start"))).toEqual({ task: "t", slug: "s" });
		expect(
			validateToolArguments(tool, toolCall({ task: "t", slug: "s", skillPath: "/abs/skills/x" }, "subagent_start")),
		).toEqual({ task: "t", slug: "s", skillPath: "/abs/skills/x" });
	});

	it("subagent_start 缺 slug 被拒（拆分必填性在 pi 层校验器下生效——原单工具放行的形态）", async (ctx) => {
		const mod = await importSwSubagentSchema();
		if (!mod) {
			ctx.skip();
			return;
		}
		let message = "";
		try {
			validateToolArguments(swTool(mod, "subagent_start", mod.SubagentStartParams), toolCall({ task: "t" }, "subagent_start"));
			expect.unreachable("missing slug must be rejected");
		} catch (err) {
			message = err instanceof Error ? err.message : String(err);
		}
		expect(message).toMatch(/^Validation failed for tool "subagent_start"/);
		expect(message).toContain("slug");
	});

	it("subagent_start skillPath 相对穿越被拒（R6 pattern ^/ 在真实 typebox + pi-ai 校验器下生效）", async (ctx) => {
		const mod = await importSwSubagentSchema();
		if (!mod) {
			ctx.skip();
			return;
		}
		let message = "";
		try {
			validateToolArguments(
				swTool(mod, "subagent_start", mod.SubagentStartParams),
				toolCall({ task: "t", slug: "s", skillPath: "../etc/passwd" }, "subagent_start"),
			);
			expect.unreachable("traversal skillPath must be rejected");
		} catch (err) {
			message = err instanceof Error ? err.message : String(err);
		}
		expect(message).toMatch(/^Validation failed for tool "subagent_start"/);
		expect(message).toContain("skillPath");
	});

	it("subagent_manage / subagent_message 最小合法形态通过 + 非法 action 被拒", async (ctx) => {
		const mod = await importSwSubagentSchema();
		if (!mod) {
			ctx.skip();
			return;
		}
		const manageTool = swTool(mod, "subagent_manage", mod.SubagentManageParams);
		expect(validateToolArguments(manageTool, toolCall({ action: "list" }, "subagent_manage"))).toEqual({ action: "list" });

		const messageTool = swTool(mod, "subagent_message", mod.SubagentMessageParams);
		expect(
			validateToolArguments(messageTool, toolCall({ action: "message", messageParam: { subagentId: "sa-1", text: "go" } }, "subagent_message")),
		).toEqual({ action: "message", messageParam: { subagentId: "sa-1", text: "go" } });

		let message = "";
		try {
			validateToolArguments(messageTool, toolCall({ action: "start" }, "subagent_message"));
			expect.unreachable("illegal action must be rejected");
		} catch (err) {
			message = err instanceof Error ? err.message : String(err);
		}
		expect(message).toMatch(/^Validation failed for tool "subagent_message"/);
		expect(message).toContain("action");
	});

	it("subagents 批量成员对象：合法形态通过真实校验器，旧字符串元素写法被拒（pi 消费链端到端）", async (ctx) => {
		const mod = await importSwSubagentSchema();
		if (!mod) {
			ctx.skip();
			return;
		}
		const batchTool = swTool(mod, "subagent_batch", mod.SubagentsParams);
		expect(
			validateToolArguments(batchTool, toolCall({ tasks: [{ task: "t", agent: "/abs/a.md" }] }, "subagent_batch")),
		).toEqual({ tasks: [{ task: "t", agent: "/abs/a.md" }] });

		let message = "";
		try {
			validateToolArguments(batchTool, toolCall({ tasks: ["legacy string element"] }, "subagent_batch"));
			expect.unreachable("legacy string element must be rejected");
		} catch (err) {
			message = err instanceof Error ? err.message : String(err);
		}
		expect(message).toMatch(/^Validation failed for tool "subagent_batch"/);

		// maxItems = 20（与 fan-out 模板 @pi-meta 同值）在 pi 消费链端到端生效：
		// 21 个成员在工具声明面即拒，不再漏到 runWorkflow 入口才被 ajv 拒（少一轮可避免的重试）
		let overflowMessage = "";
		try {
			validateToolArguments(
				batchTool,
				toolCall({ tasks: Array.from({ length: 21 }, (_, i) => ({ task: `t${i}` })) }, "subagent_batch"),
			);
			expect.unreachable("21 members must be rejected by the tool declaration (maxItems = 20)");
		} catch (err) {
			overflowMessage = err instanceof Error ? err.message : String(err);
		}
		expect(overflowMessage).toMatch(/^Validation failed for tool "subagent_batch"/);
	});
});
