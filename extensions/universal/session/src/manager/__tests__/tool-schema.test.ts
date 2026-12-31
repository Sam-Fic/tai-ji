// tool-schema.test.ts — U5-A3: verify parameter schemas match spec requirements

import { describe, it, expect } from "vitest";
import registerExtension from "../index.ts";

function getRegisteredTools() {
	const registered: Array<Record<string, unknown>> = [];
	const pi = {
		registerTool: (tool: Record<string, unknown>) => registered.push(tool),
		on: () => {},
		getAllTools: () => [],
		setActiveTools: () => {},
	};
	registerExtension(pi as never);
	return registered;
}

function getRegisteredSchemas() {
	return Object.fromEntries(
		getRegisteredTools().map((t) => [t.name, t.parameters]),
	) as Record<string, Record<string, unknown>>;
}

describe("U5-A3 tool-schema", () => {
	const schemas = getRegisteredSchemas();

	describe("create_managed_session", () => {
		// exposure 重划终态锚（C-ext-05，2026-10-23 裁决）：direct 常驻 = 注册时不写
		// exposure 字段（registerSessionTool 条件展开，与 SDK 缺省 direct 等价，
		// pi-semantics PS-91）——对照下方 delete/archive 的 toBe("deferred") 反向锚；
		// 误写 "deferred" 会把创建入口从模型默认可见集收走，此处红。
		it("is registered as direct (exposure 字段缺省 — SDK 缺省 direct)", () => {
			const tool = getRegisteredTools().find((t) => t.name === "create_managed_session");
			expect(tool).toBeDefined();
			expect(tool?.exposure).toBeUndefined();
		});

		it("requires cwd (string)", () => {
			const s = schemas.create_managed_session;
			expect(s.type).toBe("object");
			const props = s.properties as Record<string, unknown>;
			expect(props.cwd).toBeDefined();
			expect((props.cwd as Record<string, unknown>).type).toBe("string");
			const required = s.required as string[];
			expect(required).toContain("cwd");
		});

		it("has optional label (string)", () => {
			const props = schemas.create_managed_session.properties as Record<string, unknown>;
			expect(props.label).toBeDefined();
			expect((props.label as Record<string, unknown>).type).toBe("string");
			const required = schemas.create_managed_session.required as string[];
			expect(required).not.toContain("label");
		});

		it("has optional prompt (string) — sd-u5: create 带 prompt 的工具 schema 暴露", () => {
			const props = schemas.create_managed_session.properties as Record<string, unknown>;
			expect(props.prompt).toBeDefined();
			expect((props.prompt as Record<string, unknown>).type).toBe("string");
			const required = schemas.create_managed_session.required as string[];
			expect(required).not.toContain("prompt");
		});

		it("has optional model (string) — create 指定生效模型", () => {
			const props = schemas.create_managed_session.properties as Record<string, unknown>;
			expect(props.model).toBeDefined();
			expect((props.model as Record<string, unknown>).type).toBe("string");
			const required = schemas.create_managed_session.required as string[];
			expect(required).not.toContain("model");
			// 描述须交代格式 / 大小写敏感 / 缺省语义（LLM 填参的唯一指引面）
			const desc = (props.model as Record<string, unknown>).description as string;
			expect(desc).toContain("provider/modelId");
			expect(desc).toContain("CASE-SENSITIVE");
		});
	});

	describe("send_to_session", () => {
		it("requires sessionId (string) and prompt (string)", () => {
			const s = schemas.send_to_session;
			const props = s.properties as Record<string, unknown>;
			expect(props.sessionId).toBeDefined();
			expect((props.sessionId as Record<string, unknown>).type).toBe("string");
			expect(props.prompt).toBeDefined();
			expect((props.prompt as Record<string, unknown>).type).toBe("string");
			const required = s.required as string[];
			expect(required).toContain("sessionId");
			expect(required).toContain("prompt");
		});
	});

	describe("read_session_history", () => {
		it("requires sessionId (string)", () => {
			const s = schemas.read_session_history;
			const props = s.properties as Record<string, unknown>;
			expect(props.sessionId).toBeDefined();
			expect((props.sessionId as Record<string, unknown>).type).toBe("string");
			const required = s.required as string[];
			expect(required).toContain("sessionId");
		});

		it("has optional tailTurns (number)", () => {
			const props = schemas.read_session_history.properties as Record<string, unknown>;
			expect(props.tailTurns).toBeDefined();
			expect((props.tailTurns as Record<string, unknown>).type).toBe("number");
			const required = schemas.read_session_history.required as string[];
			expect(required).not.toContain("tailTurns");
		});
	});

	describe("list_sessions", () => {
	it("has no required parameters (four nav fields all optional)", () => {
		const s = schemas.list_sessions;
		expect(s.type).toBe("object");
		// TypeBox 对全可选 Object 省略 required 键（探针核实：全字段 Type.Optional 时
		// 无 required 字段）——「无必填参数」语义 =
		// required 缺省或空数组，二者都必须被断言覆盖（原 if 条件断言在缺省形态下
		// 零断言执行，永不失败）
		const required = s.required as string[] | undefined;
		expect(required ?? []).toHaveLength(0);
	});

	it("has the four optional nav fields with correct types (search/includeArchived/limit/offset)", () => {
		const props = schemas.list_sessions.properties as Record<string, Record<string, unknown>>;
		expect(props.search).toMatchObject({ type: "string" });
		expect(props.includeArchived).toMatchObject({ type: "boolean" });
		expect(props.limit).toMatchObject({ type: "number" });
		expect(props.offset).toMatchObject({ type: "number" });
		// 四字段全部可选（分页/检索/归档可见性都是导航便利，不进 required）
		const required = (schemas.list_sessions.required as string[] | undefined) ?? [];
		expect(required).not.toContain("search");
		expect(required).not.toContain("includeArchived");
		expect(required).not.toContain("limit");
		expect(required).not.toContain("offset");
	});
	});

	describe("get_session_status", () => {
		it("requires sessionId (string)", () => {
			const s = schemas.get_session_status;
			const props = s.properties as Record<string, unknown>;
			expect(props.sessionId).toBeDefined();
			expect((props.sessionId as Record<string, unknown>).type).toBe("string");
			const required = s.required as string[];
			expect(required).toContain("sessionId");
		});
	});

	describe("abort_session", () => {
		it("requires sessionId (string)", () => {
			const s = schemas.abort_session;
			const props = s.properties as Record<string, unknown>;
			expect(props.sessionId).toBeDefined();
			expect((props.sessionId as Record<string, unknown>).type).toBe("string");
			const required = s.required as string[];
			expect(required).toContain("sessionId");
		});
	});

	// session-manager-archive-delete U4：两终局工具注册存在 + exposure deferred + schema 必填性
	describe("delete_session", () => {
		it("is registered with exposure deferred", () => {
			const tool = getRegisteredTools().find((t) => t.name === "delete_session");
			expect(tool).toBeDefined();
			expect(tool?.exposure).toBe("deferred");
		});

		it("requires sessionId (string)", () => {
			const s = schemas.delete_session;
			expect(s).toBeDefined();
			expect(s.type).toBe("object");
			const props = s.properties as Record<string, unknown>;
			expect(props.sessionId).toBeDefined();
			expect((props.sessionId as Record<string, unknown>).type).toBe("string");
			const required = s.required as string[];
			expect(required).toContain("sessionId");
		});
	});

	describe("archive_session", () => {
		it("is registered with exposure deferred", () => {
			const tool = getRegisteredTools().find((t) => t.name === "archive_session");
			expect(tool).toBeDefined();
			expect(tool?.exposure).toBe("deferred");
		});

		it("requires sessionId (string)", () => {
			const s = schemas.archive_session;
			expect(s).toBeDefined();
			expect(s.type).toBe("object");
			const props = s.properties as Record<string, unknown>;
			expect(props.sessionId).toBeDefined();
			expect((props.sessionId as Record<string, unknown>).type).toBe("string");
			const required = s.required as string[];
			expect(required).toContain("sessionId");
		});
	});
});
