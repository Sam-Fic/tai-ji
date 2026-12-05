// typebox alias 保真守卫（dmg-r1-24 假绿向量回归防线）
//
// 历史形态：本包 vitest 把 "typebox" alias 到丢约束的本地 mock——契约 schema 构造
// 丢 minLength / 不生成 required，而契约层 assert.ts 用真实 Value 校验这批降级
// schema，空串 notifyId 等违规不触发 COMPAT_PRODUCER_SCHEMA_VIOLATION，真机才
// fail-fast（「测试绿、真机红」）。修复后 alias 指向真实包（与 subagent-workflow
// 同款）；本文件锁两件事：① 本包解析位的 Type 构造保真；② 经聚合导出加载的契约
// schema 携带真实约束且断言通路真拒违规载荷。alias 若回落 mock，此处即红。
import { describe, expect, it } from "vitest";

// CONTRACTS / assertContractPayload 是全量层符号（./contracts-index）：全索引审计测试
// 单文件付费全索引冷载，可接受
import { assertContractPayload, CONTRACTS } from "@zhushanwen/extension-protocol/contracts-index";
import { CompatContractViolation } from "@zhushanwen/extension-protocol/contracts";

describe("typebox alias 保真（构造与校验同源真包）", () => {
	it("本包解析位的 Type 构造保留约束选项与 required 语义", async () => {
		const { Type } = await import("typebox");
		const str = Type.String({ minLength: 1, description: "id" }) as Record<string, unknown>;
		expect(str.minLength, "Type.String options 不得被丢弃").toBe(1);
		expect(str.description).toBe("id");
		const obj = Type.Object({ a: Type.String(), b: Type.Optional(Type.String()) }) as {
			required?: string[];
		};
		expect(obj.required, "非 Optional 属性必须进 required").toEqual(["a"]);
	});

	it("delivery-port-ack 契约 schema 带真实约束：空 id 被 assertContractPayload 拒（COMPAT_PRODUCER_SCHEMA_VIOLATION）", () => {
		// 证据向量本体：mock 形态下 Type.String({minLength:1}) 丢 minLength，
		// 空 id 违规静默放行；真实形态下必须在测试进程内即抛
		expect(() =>
			assertContractPayload({ customType: "delivery-port-ack", data: { v: 2, id: "", outcome: "delivered" } }),
		).toThrowError(expect.objectContaining({ code: "COMPAT_PRODUCER_SCHEMA_VIOLATION" }));
		expect(() =>
			assertContractPayload({ customType: "delivery-port-ack", data: { v: 2, id: "ok" } }),
		).not.toThrow();
		// schema 形态保真：producerSchema 的 id 字段声明 minLength:1（alias 回落 mock 时丢）
		const ackSchema = CONTRACTS["delivery-port-ack"].producerSchema as {
			properties?: Record<string, Record<string, unknown>>;
		};
		expect(ackSchema.properties?.id?.minLength).toBe(1);
		expect(CompatContractViolation).toBeTypeOf("function");
	});
});
