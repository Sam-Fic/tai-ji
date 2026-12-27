// M2 回归：投递端口归位 pi-notify 后，消费方扩展加载顺序可能先于 notify（pi 按
// --extension 顺序依次 await session_start handler）。bte 的 session_start 在端口
// 未装配时不得判异常 / 跳过启动期 reap 补投，而是登记待办、由 onDeliveryPortReady
// 边沿（notify bindDeliveryPort 成功后同步回调）触发同一条维护链。
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

const { reconcileMock, loggerMock, officialBashFactoryMock } = vi.hoisted(() => ({
	reconcileMock: vi.fn(async () => ({ reconciled: 0, skipped: [], redelivered: [] })),
	loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
	officialBashFactoryMock: vi.fn(),
}));

vi.mock("@earendil-works/pi-coding-agent", () => ({
	createBashToolDefinition: officialBashFactoryMock,
}));
vi.mock("@zhushanwen/pi-ext-kit/logger", () => ({
	getLogger: () => loggerMock,
}));
vi.mock("@zhushanwen/pi-ext-kit/file-lock", () => ({
	withFileLockSync: vi.fn(),
}));
vi.mock("../background/pending-reconcile.ts", () => ({
	reconcilePendingEntries: reconcileMock,
}));

import type { ExtensionAPI, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import {
	_resetDeliveryPortForTest,
	bindDeliveryPort,
	type DeliveryPortHost,
} from "@zhushanwen/pi-notify/delivery-port";

import baseToolEnhanceExtension from "../index.ts";

function createMockPi() {
	return {
		registerTool: vi.fn(),
		registerCommand: vi.fn(),
		on: vi.fn(() => () => {}),
		appendEntry: vi.fn(),
		events: { emit: vi.fn(), on: vi.fn(() => () => {}) },
		sendMessage: vi.fn(),
	};
}

function getSessionStartHandler(pi: ReturnType<typeof createMockPi>) {
	const handler = pi.on.mock.calls.find((call) => call[0] === "session_start")?.[1];
	expect(handler).toBeTypeOf("function");
	return handler as (event: SessionStartEvent, ctx: unknown) => Promise<void> | undefined;
}

function makeCtx() {
	return {
		sessionManager: { getSessionId: () => "sid-order", getEntries: () => [], getSessionFile: () => undefined },
	};
}

function makeHost(): DeliveryPortHost {
	return {
		appendEntry: vi.fn(),
		readSessionEntries: () => [],
		sessionId: () => "sid-order",
		sendMessage: vi.fn(),
		onMessageEnd: () => () => {},
		onAgentSettled: () => () => {},
		onSessionBeforeCompact: () => () => {},
		onSessionCompact: () => () => {},
		onSessionCompactFailed: () => () => {},
		logger: loggerMock,
	};
}

beforeEach(() => {
	_resetDeliveryPortForTest();
	reconcileMock.mockReset();
	loggerMock.debug.mockClear();
	loggerMock.warn.mockClear();
	loggerMock.error.mockClear();
	officialBashFactoryMock.mockReset();
	officialBashFactoryMock.mockReturnValue({
		name: "bash",
		label: "bash",
		description: "official",
		parameters: {},
		execute: vi.fn(),
	});
});

afterEach(() => {
	_resetDeliveryPortForTest();
});

describe("cross-extension init order: session_start before pi-notify binds the delivery port (M2)", () => {
	it("端口未装配时 session_start 不跑维护链、不误告警；端口就绪边沿补跑同一条链", async () => {
		const pi = createMockPi();
		baseToolEnhanceExtension(pi as unknown as ExtensionAPI);
		const handler = getSessionStartHandler(pi);

		// 场景：bte 目录排在 notify 前 → session_start 先到，端口尚未装配
		await handler({ type: "session_start", reason: "startup" }, makeCtx());
		expect(reconcileMock).not.toHaveBeenCalled();
		// 不把「加载顺序导致的暂未装配」当异常（健康路径零误告警）
		expect(loggerMock.warn).not.toHaveBeenCalled();

		// notify 的 session_start 绑定端口 → 就绪边沿同步触发待办维护链
		bindDeliveryPort(makeHost());
		await Promise.resolve();
		expect(reconcileMock).toHaveBeenCalledTimes(1);
		expect(reconcileMock).toHaveBeenCalledWith(
			expect.anything(),
			expect.any(String),
			"sid-order",
			[],
			undefined,
			undefined,
		);
		expect(loggerMock.debug).toHaveBeenCalledWith("reconcile maintenance dispatch", {
			detail: { reason: "startup" },
		});
	});

	it("端口已装配时 session_start 立即跑维护链（不变）；就绪边沿不重复触发", async () => {
		const pi = createMockPi();
		baseToolEnhanceExtension(pi as unknown as ExtensionAPI);
		const handler = getSessionStartHandler(pi);

		bindDeliveryPort(makeHost());
		await handler({ type: "session_start", reason: "resume" }, makeCtx());
		expect(reconcileMock).toHaveBeenCalledTimes(1);

		// 同一 session 重绑（rewire）不重放已消费的启动待办（无 pending）
		bindDeliveryPort(makeHost());
		await Promise.resolve();
		expect(reconcileMock).toHaveBeenCalledTimes(1);
	});

	it("端口就绪边沿只消费最近一次待办（多个 session_start 连发不重复堆叠）", async () => {
		const pi = createMockPi();
		baseToolEnhanceExtension(pi as unknown as ExtensionAPI);
		const handler = getSessionStartHandler(pi);

		await handler({ type: "session_start", reason: "startup" }, makeCtx());
		await handler({ type: "session_start", reason: "resume" }, makeCtx());
		expect(reconcileMock).not.toHaveBeenCalled();

		bindDeliveryPort(makeHost());
		await Promise.resolve();
		expect(reconcileMock).toHaveBeenCalledTimes(1);
		expect(loggerMock.debug).toHaveBeenCalledWith("reconcile maintenance dispatch", {
			detail: { reason: "resume" },
		});
	});
});
