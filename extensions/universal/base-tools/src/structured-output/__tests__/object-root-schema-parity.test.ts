
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { isObjectRootSchema } from "../execute.js";


type AgentOptsResolverLeaf = {
	formatSchemaInstruction: (schema: Record<string, unknown>) => string;
}


const CORE_LEAF = "../../../../../../packages/subagent-core/src/orchestration/agent-opts-resolver.ts";


async function dynamicImportRelative(spec: string): Promise<unknown> {
	const here = dirname(fileURLToPath(import.meta.url));
	return import(pathToFileURL(join(here, spec)).href);
}


async function importOrThrow<T>(spec: string, what: string): Promise<T> {
	try {
		return (await dynamicImportRelative(spec)) as T;
	} catch (cause) {
		throw new Error(
			`[object-root-schema-parity] ${what} 不可达（${spec}）。`
			+ "跨包对拍经 workspace 相对路径动态 import 源码叶子，不经过包名解析，仅在完整"
			+ " workspace 内成立：请在完整 workspace 内重试；workspace 内不可达 = 对端叶子"
			+ "布局漂移，请把新路径追加进本文件候选路径。"
			+ `底层原因：${cause instanceof Error ? cause.message : String(cause)}`,
		);
	}
}

const agentOptsResolver = await importOrThrow<AgentOptsResolverLeaf>(CORE_LEAF, "subagent-core agent-opts-resolver 叶子");



const OBJECT_ARGS_LINE = "Your call arguments ARE the result data itself";
const WRAPPER_ARGS_LINE = "The tool's single argument must be an object `{value: <data>}`";
const OBJECT_RULES_LINE = "with your result data as its arguments";
const WRAPPER_RULES_LINE = "with `{value: <your result data>}`";



const ROOT_MATRIX: { label: string; schema: unknown; expected: boolean }[] = [
	
	{ label: "type: object 裸形态", schema: { type: "object" }, expected: true },
	{ label: "type: object + properties", schema: { type: "object", properties: { name: { type: "string" } } }, expected: true },
	{ label: "type 数组含 object（nullable object）", schema: { type: ["object", "null"] }, expected: true },
	{ label: "type 数组含 object（混合序）", schema: { type: ["string", "object"] }, expected: true },
	
	{ label: "properties（无 type）", schema: { properties: { name: { type: "string" } } }, expected: true },
	{ label: "required", schema: { required: ["name"] }, expected: true },
	{ label: "patternProperties", schema: { patternProperties: { "^x": { type: "string" } } }, expected: true },
	{ label: "additionalProperties: false（最小 object-only schema，常见真实形态）", schema: { additionalProperties: false }, expected: true },
	{ label: "minProperties", schema: { minProperties: 1 }, expected: true },
	{ label: "maxProperties", schema: { maxProperties: 10 }, expected: true },
	{ label: "dependencies", schema: { dependencies: { a: ["b"] } }, expected: true },
	{ label: "dependentRequired", schema: { dependentRequired: { a: ["b"] } }, expected: true },
	{ label: "propertyNames", schema: { propertyNames: { pattern: "^x" } }, expected: true },
	
	{ label: "type: string", schema: { type: "string" }, expected: false },
	{ label: "type: number", schema: { type: "number" }, expected: false },
	{ label: "type: integer", schema: { type: "integer" }, expected: false },
	{ label: "type: boolean", schema: { type: "boolean" }, expected: false },
	{ label: "type: array + items", schema: { type: "array", items: { type: "string" } }, expected: false },
	{ label: "type 数组不含 object", schema: { type: ["string", "number"] }, expected: false },
	{ label: "type 大小写敏感（\"OBJECT\" 不识别）", schema: { type: "OBJECT" }, expected: false },
	
	{ label: "anyOf 组合根", schema: { anyOf: [{ type: "string" }, { type: "number" }] }, expected: false },
	{ label: "oneOf 组合根", schema: { oneOf: [{ type: "string" }, { type: "object" }] }, expected: false },
	{ label: "allOf 组合根", schema: { allOf: [{ type: "object" }, { minProperties: 1 }] }, expected: false },
	{ label: "$ref 根", schema: { $ref: "#/definitions/output" }, expected: false },
	{ label: "enum 根", schema: { enum: ["a", "b"] }, expected: false },
	
	{ label: "items（无 type 的 array-only 形态）", schema: { items: { type: "string" } }, expected: false },
	{ label: "minItems / maxItems（array-only）", schema: { minItems: 1, maxItems: 5 }, expected: false },
	{ label: "minLength（string-only）", schema: { minLength: 1 }, expected: false },
	{ label: "纯注解关键字（description）", schema: { description: "output shape" }, expected: false },
	{ label: "空对象（无识别关键字）", schema: {}, expected: false },
	
	{ label: "boolean schema 根（true）", schema: true, expected: false },
	{ label: "boolean schema 根（false）", schema: false, expected: false },
	{ label: "number 字面量", schema: 42, expected: false },
	{ label: "string 字面量", schema: "not-a-schema", expected: false },
	{ label: "array 字面量", schema: [1, 2, 3], expected: false },
];

describe("isObjectRootSchema 本侧真值锚定（矩阵期望判定即现行为快照）", () => {
	it("矩阵逐条：本侧判定 === 期望", () => {
		for (const { label, schema, expected } of ROOT_MATRIX) {
			expect(isObjectRootSchema(schema), `[${label}]`).toBe(expected);
		}
	});

	it("null 根判非 object（formatSchemaInstruction 契约收 Record，null 非其消费形态，仅本侧断言）", () => {
		expect(isObjectRootSchema(null)).toBe(false);
	});
});

describe("双副本对拍：本侧判定 ↔ subagent-core ASP 契约文案选行（行为一致）", () => {
	it("矩阵逐条：object 根出「arguments 即 data」行、非 object 根出「{value} 包装」行（args 与 rules 两处文案同选）", () => {
		for (const { label, schema, expected } of ROOT_MATRIX) {
			const instruction = agentOptsResolver.formatSchemaInstruction(schema as Record<string, unknown>);
			expect(instruction.includes(OBJECT_ARGS_LINE), `[${label}] args 契约行应${expected ? "" : "不"}为 object 直传形态`).toBe(expected);
			expect(instruction.includes(WRAPPER_ARGS_LINE), `[${label}] args 契约行应${expected ? "不" : ""}为 {value} 包装形态`).toBe(!expected);
			expect(instruction.includes(OBJECT_RULES_LINE), `[${label}] rules 调用行应${expected ? "" : "不"}为 object 直传形态`).toBe(expected);
			expect(instruction.includes(WRAPPER_RULES_LINE), `[${label}] rules 调用行应${expected ? "不" : ""}为 {value} 包装形态`).toBe(!expected);
		}
	});

	it("schema 全文按原样嵌入 ASP（对端文案携带的 schema 与判定输入同一份）", () => {
		const schema = { type: "object", properties: { name: { type: "string" } } };
		const instruction = agentOptsResolver.formatSchemaInstruction(schema);
		expect(instruction).toContain(JSON.stringify(schema));
	});
});
