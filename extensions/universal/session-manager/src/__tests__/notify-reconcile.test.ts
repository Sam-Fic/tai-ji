// notify-reconcile.test.ts — session-manager 域通知对账步（message-domain L5 重写形态：
// 意图先落盘 + port.recover() 差集补投）。
//
// 对账本体 = 差集重放驱动器：唤起端口 recover（outbox 意图 − ack/送达终局 → 重入队 →
// 边沿即投，幂等可重入），零扫描零判据。本文件锁：三入口共用同一驱动器的可重入性 /
// port 缺席降级 warn / 端口异常吞掉留痕（下一对账边沿幂等重查）/ 重放计数透传。
// 写序契约（意图 → 注销）的落点在 watch-coordinator（flushBatch 单栈内相邻），
// 由 watch-orchestration.test.ts 的投递/注销顺序断言承载。

import { describe, expect, it, vi } from "vitest";

import { DELIVERY_PORT_SLOT_KEY } from "@zhushanwen/pi-delivery-port";

const { loggerMock } = vi.hoisted(() => ({
	loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@zhushanwen/pi-extension-logger", () => ({
	getLogger: () => loggerMock,
}));

import { runNotifyReconcileMaintenance } from "../notify-reconcile.ts";

/** 植入/摘除投递端口槽（C-ext-06 进程级槽镜像）。 */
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
		// 首次重放 2 条，二次重入差集已空返回 0（无未终局意图常态）——纯透传契约下由桩表达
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
