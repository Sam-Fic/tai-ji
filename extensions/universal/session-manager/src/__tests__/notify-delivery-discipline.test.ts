// notify-delivery-discipline.test.ts — recordManagedNotify 的投递接入纪律
// （unified-delivery 波 2：投递路径切 pi 半区投递端口后的消费纪律锁；message-domain
// L5 缩减形态——单次重提链随 bind 幂等改造退役，失败处置 = 首败即停 + warn）。
//
// 覆盖：契约违例穿透（CompatContractViolation 不转 failed 不重试）；消费点经
// getDeliveryPort() 动态查槽（禁缓存实例引用）；通道 = managed-session-notify
// 外部通道（payload.customType，port 批组隔离恒逐条不合批）；槽空降级（port 缺席
// → warn + false，STANDARDS §11.1）；port rejected（persist-failed）→ 首败即停
// false + warn（意图条目未落、无差集可重放——恢复通道缺口见 notify-delivery 文件头）。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLoggerModuleMock, getLoggerMock } from "./helpers/logger-mock.ts";

vi.mock("@zhushanwen/pi-extension-logger", () => createLoggerModuleMock());

const loggerMock = getLoggerMock();

import { recordManagedNotify } from "../notify-delivery.ts";
import type { ManagedNotifyDetails } from "../notify-content.ts";
import { CompatContractViolation } from "@zhushanwen/extension-protocol/contracts";
import { DELIVERY_PORT_SLOT_KEY } from "@zhushanwen/pi-delivery-port";

// pi-delivery-port 进程级槽（C-ext-06；recordManagedNotify 的消费入口）。
const PORT_SLOT_KEY = DELIVERY_PORT_SLOT_KEY;

/** recordManagedNotify 的最小合法 details（ManagedNotifyDetails 收紧后的测试桩形状）。 */
function makeDetails(notifyId: string): ManagedNotifyDetails {
	return { notifyId, sessionId: "s-test", reason: "completed", fulfills: 1, label: "test" };
}

type DeliverCall = {
	id: string | undefined;
	customType: string;
	content: string;
	details: unknown;
	collectKey: string[] | undefined;
};

/** 恒受理桩（calls 只收受理调用）。 */
function plantPort(): Array<DeliverCall> {
	const calls: Array<DeliverCall> = [];
	Reflect.set(globalThis, PORT_SLOT_KEY, {
		proxy: {
			deliver: (
				envelope: {
					id?: string;
					payload: { customType: string; content: string; details?: unknown };
				},
				opts?: { collectKey?: string[] },
			) => {
				calls.push({
					id: envelope.id,
					customType: envelope.payload.customType,
					content: envelope.payload.content,
					details: envelope.payload.details,
					collectKey: opts?.collectKey,
				});
				return { kind: "accepted", id: envelope.id ?? "gen-id" };
			},
			flush: () => {},
		},
	});
	return calls;
}

beforeEach(() => {
	loggerMock.warn.mockClear();
});

afterEach(() => {
	Reflect.deleteProperty(globalThis, PORT_SLOT_KEY);
});

describe("managed contract violations are never retried", () => {
	it("propagates the violation even when the port would fail", () => {
		const deliver = vi.fn(() => { throw new Error("port failure"); });
		Reflect.set(globalThis, PORT_SLOT_KEY, { proxy: { deliver, flush: () => {} } });
		expect(() => recordManagedNotify("n", "body", { ...makeDetails("n"), notifyId: "" }, ["n"])).toThrowError(CompatContractViolation);
		expect(deliver).not.toHaveBeenCalled();
	});

	it("does not convert a port contract violation into failed", () => {
		const violation = new CompatContractViolation("COMPAT_PRODUCER_SCHEMA_VIOLATION", "managed-session-notify");
		const deliver = vi.fn(() => { throw violation; });
		Reflect.set(globalThis, PORT_SLOT_KEY, { proxy: { deliver, flush: () => {} } });
		expect(() => recordManagedNotify("n", "body", makeDetails("n"), ["n"])).toThrow(violation);
		expect(deliver).toHaveBeenCalledTimes(1);
	});
});


describe("recordManagedNotify 投递接入纪律（unified-delivery 波 2：port 消费方）", () => {
	it("槽空（port 未装配）→ 降级 false + warn 留痕（通知类接入点降级，非静默吞）", () => {
		Reflect.deleteProperty(globalThis, PORT_SLOT_KEY);
		expect(recordManagedNotify("sm-x", "content", makeDetails("sm-x"), ["sm-x"])).toBe(false);
		expect(loggerMock.warn).toHaveBeenCalledWith(
			expect.stringContaining("delivery port not bound"),
			expect.objectContaining({ notifyId: "sm-x" }),
		);
	});

	it("port 在 → 动态查槽投递：id = notifyId、payload.customType = managed-session-notify（外部通道）、details 原样、collectKey 键集透传", () => {
		const delivered = plantPort();
		const details = makeDetails("sm-a");
		expect(recordManagedNotify("sm-a", "hello", details, ["sm-a", "sm-b"])).toBe(true);
		expect(delivered).toHaveLength(1);
		expect(delivered[0]!.id).toBe("sm-a");
		expect(delivered[0]!.customType).toBe("managed-session-notify");
		expect(delivered[0]!.content).toBe("hello");
		expect(delivered[0]!.details).toBe(details);
		// collectKey 债权键集申报（result-collect 设计 §3.4）：批内全部债权键原样透传
		expect(delivered[0]!.collectKey).toEqual(["sm-a", "sm-b"]);
	});

	it("port rejected（persist-failed）→ 首败即停：deliver 被调恰 1（单次重提链已退役）、false + warn（无意图条目无差集可重放）", () => {
		const deliver = vi.fn(() => ({ kind: "rejected" as const, reason: "persist-failed (fake)" }));
		Reflect.set(globalThis, PORT_SLOT_KEY, { proxy: { deliver, flush: () => {} } });
		expect(recordManagedNotify("sm-rej", "content", makeDetails("sm-rej"), ["sm-rej"])).toBe(false);
		expect(deliver).toHaveBeenCalledTimes(1);
		expect(loggerMock.warn).toHaveBeenCalledWith(
			expect.stringContaining("delivery port rejected notification"),
			expect.objectContaining({ notifyId: "sm-rej" }),
		);
	});

	it("投递异常（port.deliver 抛错）→ warn 留痕不外抛（不拖垮 watch 应答编排，unregister 照常）", () => {
		Reflect.set(globalThis, PORT_SLOT_KEY, {
			proxy: {
				deliver: () => {
					throw new Error("session context is no longer active (assertActive)");
				},
				flush: () => {},
			},
		});
		expect(() => recordManagedNotify("sm-throw", "content", makeDetails("sm-throw"), ["sm-throw"])).not.toThrow();
		expect(recordManagedNotify("sm-throw-2", "content", makeDetails("sm-throw-2"), ["sm-throw-2"])).toBe(false);
		expect(loggerMock.warn).toHaveBeenCalledWith(
			expect.stringContaining("notify delivery failed"),
			expect.objectContaining({ notifyId: "sm-throw-2" }),
		);
	});
});
