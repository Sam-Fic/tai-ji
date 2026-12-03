/**
 * Mock for typebox (typebox)
 *
 * 契约层（packages/extension-protocol/src/contracts）经包聚合导出后，任何 import
 * @zhushanwen/extension-protocol 的扩展都会加载它，因此本 mock 必须覆盖契约用到的
 * 全部 Type 构造器（Literal / Union / Null / Boolean / Array / Optional / Object /
 * String / Number）。缺一个就在加载期 TypeError——真实校验仍由 Pi 运行时提供，
 * 这里只保证 schema 形状可序列化。
 */
export const Type = {
	Object: (properties: Record<string, unknown>, options?: Record<string, unknown>) =>
		({ type: "object", properties, ...options }),
	String: (_options?: Record<string, unknown>) => ({ type: "string" }),
	Number: (_options?: Record<string, unknown>) => ({ type: "number" }),
	Boolean: (_options?: Record<string, unknown>) => ({ type: "boolean" }),
	Null: (_options?: Record<string, unknown>) => ({ type: "null" }),
	Optional: (schema: unknown) => schema,
	Array: (items: unknown, _options?: Record<string, unknown>) => ({ type: "array", items }),
	Record: (_key: unknown, _value: unknown) => ({ type: "object" }),
	Unknown: (_options?: Record<string, unknown>) => ({ type: "unknown" }),
	Literal: (value: unknown) => ({ const: value }),
	Union: (members: unknown[], _options?: Record<string, unknown>) => ({ anyOf: members }),
	Unsafe: <T>(schema: T) => schema,
};

export type Static<_T> = unknown;
