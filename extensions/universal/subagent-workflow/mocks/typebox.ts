/**
 * 失真对照样本（非测试桩，不参与运行）：本包 vitest alias 已指向真实 typebox
 * （node_modules），本文件不再是 alias 目标，也不被本包任何代码加载；唯一消费者
 * 是 structured-output 包的 cross-package-contract.test.ts——经相对路径直读本文件，
 * 以「丢约束 mock 形态」（Object 不生成 required、String 丢 options）作失真对照，
 * 防各包 alias 回落到弱 mock 后构造与校验不同源的假绿重新出现。勿改回 alias 目标。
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
