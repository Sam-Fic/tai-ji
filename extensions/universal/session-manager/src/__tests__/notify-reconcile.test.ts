//

import { describe, expect, it, vi } from "vitest";

import { DELIVERY_PORT_SLOT_KEY } from "@zhushanwen/pi-notify/delivery-port";

const { loggerMock } = vi.hoisted(() => ({
	loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@zhushanwen/pi-ext-kit/logger", () => ({
	getLogger: () => loggerMock,
}));

import { runNotifyReconcileMaintenance } from "../notify-reconcile.ts";

function plantPort(recover: () => number): { current: unknown } | undefined {
	const slot = { proxy: { recover } };
	Reflect.set(globalThis, DELIVERY_PORT_SLOT_KEY, slot);
	return slot;
}
function clearPort(): void {
	Reflect.deleteProperty(globalThis, DELIVERY_PORT_SLOT_KEY);
}

describe("对账步：port.recover() 差集重放驱动器", () => {
	it("端口在册：recover 返回重放计数透传，幂等重入（0 = 无未终局意图常态）", () => {
		const recover = vi.fn().mockReturnValueOnce(2).mockReturnValue(0);
		plantPort(recover);
		try {
			expect(runNotifyReconcileMaintenance({ reason: "session_start" })).toEqual({
				replayed: 2,
				portAbsent: false,
			});
			expect(runNotifyReconcileMaintenance({ reason: "agent_settled" })).toEqual({
				replayed: 0,
				portAbsent: false,
			});
			expect(recover).toHaveBeenCalledTimes(2);
			expect(loggerMock.warn).not.toHaveBeenCalled();
		} finally {
			clearPort();
		}
	});

	it("端口缺席：warn 降级 + portAbsent 标记（装配异常窗，不抛）", () => {
		clearPort();
		expect(runNotifyReconcileMaintenance({ reason: "resume" })).toEqual({
			replayed: 0,
			portAbsent: true,
		});
		expect(loggerMock.warn).toHaveBeenCalledWith(
			"notify reconcile skipped: delivery port not bound (assembly missing)",
			expect.objectContaining({ detail: { reason: "resume" } }),
		);
	});

	it("端口异常吞掉留痕：下一对账边沿幂等重查，不向调用方传播", () => {
		plantPort(() => {
			throw new Error("scan failed");
		});
		try {
			expect(runNotifyReconcileMaintenance({ reason: "session_start" })).toEqual({
				replayed: 0,
				portAbsent: false,
			});
			expect(loggerMock.warn).toHaveBeenCalledWith(
				"managed notify reconcile failed; intents retried at next reconcile edge",
				expect.objectContaining({ detail: expect.objectContaining({ reason: "session_start" }) }),
			);
		} finally {
			clearPort();
		}
	});
});
