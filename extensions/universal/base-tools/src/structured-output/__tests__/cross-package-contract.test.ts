

import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { beforeAll, describe, expect, it, vi } from "vitest";

import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from "../../../../../../test-guard/integration-gate.ts";


const nodeRequire = createRequire(import.meta.url);
const REAL_TYPEBOX = nodeRequire("typebox") as {
  Type: Record<string, (...args: unknown[]) => unknown>;
};
const REAL_TYPEBOX_COMPILE = nodeRequire("typebox/compile") as {
  Compile: (schema: unknown) => { Check: (value: unknown) => boolean; Errors: (value: unknown) => Iterable<{ message: string; instancePath: string }> };
};


async function dynamicImportRelative(spec: string): Promise<unknown> {
	const here = dirname(fileURLToPath(import.meta.url));
	return import(pathToFileURL(join(here, spec)).href);
}


const SW_TOOL_SCHEMA_CANDIDATES = ["../../../../subagent-workflow/src/interface/tool/subagent-tool-schema.ts"];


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
			
		}
	}
	return undefined;
}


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


function expectDescription(props: SchemaView["properties"], key: string): void {
	const desc = props[key]?.description;
	expect(typeof desc === "string" && desc.length > 0, `properties.${key}.description preserved as non-empty string`).toBe(true);
}



describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
	`cross-package contract: SW subagent tool schema（真实 typebox 校验，D3 拆分后）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ""}`,
	() => {
	let mod: Record<string, unknown> | undefined;

	
	beforeAll(async () => {
		mod = await importSwSubagentSchema();
	}, 30_000);

	it("SW 叶子定位 + 真实 typebox 构造形态存活：subagent_start 必填性真实化（required=[task,slug]）", async (ctx) => {
		if (!mod) {
			
			
			ctx.skip();
			return;
		}
		const start = asSchemaView(mod.SubagentStartParams, "SubagentStartParams");

		
		
		expect(start.required, "SubagentStartParams.required = [task, slug]（拆分必填性真实化）").toEqual(["task", "slug"]);

		
		expect(start.properties.skillPath?.pattern, "skillPath.pattern preserved").toBe("^/");
		expect(start.properties.cwd?.pattern, "cwd.pattern preserved").toBe("^/");
		expectDescription(start.properties, "skillPath");
		expectDescription(start.properties, "cwd");

		
		expect(start.properties.slug?.maxLength, "slug.maxLength === SLUG_MAX_LENGTH").toBe(mod.SLUG_MAX_LENGTH);
		expect(mod.SLUG_MAX_LENGTH).toBe(35);
		expectDescription(start.properties, "slug");
		expectDescription(start.properties, "task");

		
		expect(start.properties.thinkingLevel?.enum).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
	});

	it("subagent_manage / subagent_message：action 小枚举 + 嵌套 required 存活（D3 范围裁决）", async (ctx) => {
		if (!mod) mod = await importSwSubagentSchema();
		if (!mod) {
			ctx.skip();
			return;
		}
		const manage = asSchemaView(mod.SubagentManageParams, "SubagentManageParams");
		
		expect(manage.required).toEqual(["action"]);
		expect(manage.properties.action?.enum).toEqual(["list", "cancel", "close"]);
		
		expect((manage.properties.cancelParam as SchemaView | undefined)?.required).toEqual(["subagentId"]);
		expect((manage.properties.closeParam as SchemaView | undefined)?.required).toEqual(["subagentId"]);

		const message = asSchemaView(mod.SubagentMessageParams, "SubagentMessageParams");
		expect(message.required).toEqual(["action"]);
		expect(message.properties.action?.enum).toEqual(["message", "fork-from"]);
		
		expect((message.properties.messageParam as SchemaView | undefined)?.required).toEqual(["subagentId", "text"]);
		expect((message.properties.forkFromParam as SchemaView | undefined)?.required).toEqual(["sourceSubagentId"]);
		
		const messageParamProps = (message.properties.messageParam as SchemaView | undefined)?.properties;
		if (messageParamProps === undefined) throw new Error("messageParam has no properties");
		expectDescription(messageParamProps, "interrupt");
	});

	it("真实 typebox 编译成功 + Check 行为正确（start 缺 slug 被拒 / manage 最小合法 / 非法 action 拒）", async (ctx) => {
		if (!mod) mod = await importSwSubagentSchema();
		if (!mod) {
			ctx.skip();
			return;
		}
		const startCompiled = REAL_TYPEBOX_COMPILE.Compile(mod.SubagentStartParams);
		expect(typeof startCompiled.Check).toBe("function");
		
		expect(startCompiled.Check({ task: "t", slug: "s" })).toBe(true);
		expect(startCompiled.Check({ task: "t" })).toBe(false);
		expect(startCompiled.Check({ slug: "s" })).toBe(false);
		expect(startCompiled.Check({})).toBe(false);
		
		expect(startCompiled.Check({ task: "t", slug: "s", skillPath: "../etc" })).toBe(false);
		expect(startCompiled.Check({ task: "t", slug: "s", skillPath: "/abs/skills/x" })).toBe(true);

		const manageCompiled = REAL_TYPEBOX_COMPILE.Compile(mod.SubagentManageParams);
		
		expect(manageCompiled.Check({ action: "list" })).toBe(true);
		expect(manageCompiled.Check({ action: "bogus" })).toBe(false);
		expect(manageCompiled.Check({})).toBe(false);
	});

	it("对照：SW mock specimen 失真存活 + SO alias 解析位约束保全（防 alias 回落 mock）", async () => {
		
		
		const swMock = (await dynamicImportRelative("../../../../subagent-workflow/mocks/typebox.ts")) as {
			Type: Record<string, (...args: unknown[]) => unknown>;
		};
		const swBuilt = swMock.Type.Object({ action: swMock.Type.String({ description: "op", pattern: "^/" }) }) as SchemaView;
		expect(swBuilt.required, "SW mock specimen loses required").toBeUndefined();
		expect((swBuilt.properties.action as Record<string, unknown> | undefined)?.description, "SW mock specimen drops description option").toBeUndefined();
		expect((swBuilt.properties.action as Record<string, unknown> | undefined)?.pattern, "SW mock specimen drops pattern option").toBeUndefined();

		
		
		const { Type: soRealType } = await import("typebox");
		const soBuilt = soRealType.Object({ action: soRealType.String({ description: "op", pattern: "^/" }) }) as SchemaView;
		expect(soBuilt.required, "SO alias-resolved typebox keeps required").toEqual(["action"]);
		expect((soBuilt.properties.action as Record<string, unknown> | undefined)?.description, "SO alias-resolved typebox keeps description").toBe("op");
		expect((soBuilt.properties.action as Record<string, unknown> | undefined)?.pattern, "SO alias-resolved typebox keeps pattern").toBe("^/");
	});
});


import { validateToolArguments } from "@earendil-works/pi-ai";


describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
	`cross-package contract: pi-ai validateToolArguments 真实 SDK 冒烟（SW schema，D3 拆分后）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ""}`,
	() => {
	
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

});
