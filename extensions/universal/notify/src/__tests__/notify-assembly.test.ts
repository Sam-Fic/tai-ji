// trellis-case:case-b-notify-bind-01
// pi-notify session_start 装配统一投递端口：装配后经进程级槽可达（同槽键）+ 活的投递通路；
// base-tool-enhance 不再装配（源码锁定）；消费方经 @zhushanwen/pi-notify/delivery-port 取同一槽。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { _resetDeliveryPortForTest, getDeliveryPort, onDeliveryPortReady } from "../delivery-port/index.ts";
import notifyExtension from "../index.ts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../../../..");

function createMockPi(entries: unknown[] = []) {
	return {
		registerTool: vi.fn(),
		registerCommand: vi.fn(),
		// pi 1.0.0 契约：on 返回退订函数
		on: vi.fn(() => () => {}),
		// appendEntry 落 entries（真 pi 持久化 session JSONL 的 mock 对应——重放扫描读它）
		appendEntry: vi.fn((customType: string, data: unknown) => {
			entries.push({ type: "custom", customType, data });
		}),
		events: { emit: vi.fn(), on: vi.fn(() => () => {}) },
		sendMessage: vi.fn(),
	};
}

function createMockCtx(entries: unknown[]): ExtensionContext {
	return {
		mode: "rpc",
		sessionManager: {
			getSessionId: () => "sess-1",
			getEntries: () => entries,
		},
		isIdle: () => true,
	} as unknown as ExtensionContext;
}

/** 从 mock pi 提取 session_start handler 并触发（startup reason）。 */
function fireSessionStart(pi: ReturnType<typeof createMockPi>, ctx: ExtensionContext): void {
	const call = pi.on.mock.calls.find((c) => c[0] === "session_start");
	expect(call).toBeDefined();
	(call![1] as (event: unknown, ctx: ExtensionContext) => unknown)(
		{ type: "session_start", reason: "startup" },
		ctx,
	);
}

describe("pi-notify session_start 装配统一投递端口（W2 归位：原 base-tool-enhance 装配点）", () => {
	it("session_start 后端口经进程级槽可达（同一槽键）", () => {
		const pi = createMockPi();
		notifyExtension(pi as unknown as ExtensionAPI);
		expect(getDeliveryPort()).toBeUndefined(); // 装配前缺席

		fireSessionStart(pi, createMockCtx([]));
		expect(getDeliveryPort()).toBeDefined(); // 装配后可达
		_resetDeliveryPortForTest();
	});

	it("装配的端口是活的投递通路：deliver 落 outbox + sendMessage 直达唯一队列", () => {
		const pi = createMockPi();
		notifyExtension(pi as unknown as ExtensionAPI);
		fireSessionStart(pi, createMockCtx([]));

		const port = getDeliveryPort()!;
		const receipt = port.deliver({
			id: "task-1:0",
			payload: {
				kind: "custom",
				customType: "workflow-result",
				content: "workflow done",
				display: true,
				details: {
					runId: "r-1",
					name: "wf",
					status: "done",
					reason: "completed",
					traceLength: 1,
					notifyId: "n-1",
					outcome: "done",
				},
			},
		});
		expect(receipt).toEqual({ kind: "accepted", id: "task-1:0" });
		expect(pi.appendEntry).toHaveBeenCalledWith(
			"delivery-port-outbox",
			expect.objectContaining({ v: 2, id: "task-1:0", timing: "steer" }),
		);
		expect(pi.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				customType: "workflow-result",
				details: expect.objectContaining({ deliveryId: "task-1:0" }),
			}),
			{ deliverAs: "steer", triggerTurn: true },
		);
		_resetDeliveryPortForTest();
	});

	it("重复 session_start 重绑：幂等复用同一代理（状态零重建），已受理 id 判重不重投", () => {
		const entries: unknown[] = [];
		const pi = createMockPi(entries);
		notifyExtension(pi as unknown as ExtensionAPI);
		fireSessionStart(pi, createMockCtx(entries));

		const first = getDeliveryPort()!;
		const lifecycleDetails = {
			runId: "r-1",
			name: "wf",
			status: "done",
			reason: "completed",
			traceLength: 1,
			notifyId: "n-1",
			outcome: "done",
		};
		first.deliver({ id: "w-1", payload: { kind: "custom", customType: "workflow-result", content: "x", display: true, details: lifecycleDetails } });
		(pi.sendMessage as ReturnType<typeof vi.fn>).mockClear();

		fireSessionStart(pi, createMockCtx(entries));
		const second = getDeliveryPort()!;
		expect(second).toBe(first);
		expect(first.deliver({ id: "w-1", payload: { kind: "custom", customType: "workflow-result", content: "x", display: true, details: lifecycleDetails } }).kind).toBe("swallowed");
		expect(first.deliver({ id: "w-2", payload: { kind: "custom", customType: "workflow-result", content: "y", display: true, details: lifecycleDetails } }).kind).toBe("accepted");
		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
		_resetDeliveryPortForTest();
	});

	it("base-tool-enhance 不再装配（无 bindDeliveryPort / createPiDeliveryPortHost 调用）", () => {
		const source = readFileSync(join(REPO_ROOT, "extensions/universal/base-tools/src/enhance/index.ts"), "utf-8");
		expect(source).not.toContain("bindDeliveryPort(");
		expect(source).not.toContain("createPiDeliveryPortHost");
		// 保留 dispatchResumeReconcile 消费点（切回边沿槽派发）
		expect(source).toContain("dispatchResumeReconcile");
	});

	it("onDeliveryPortReady：订阅先于装配 → bind 时同步回调；已装配 → 立即回调；退订生效", () => {
		const pi = createMockPi();
		notifyExtension(pi as unknown as ExtensionAPI);
		const fire = (): void => fireSessionStart(pi, createMockCtx([]));

		// 先订阅后装配（消费方扩展先于 notify 加载的场景）
		const calls: string[] = [];
		const unsubscribe = onDeliveryPortReady(() => calls.push("ready"));
		expect(calls).toEqual([]);
		fire();
		expect(calls).toEqual(["ready"]);
		unsubscribe();

		// 已装配时订阅 → 立即回调一次（不保留订阅）
		const immediate: string[] = [];
		onDeliveryPortReady(() => immediate.push("now"));
		expect(immediate).toEqual(["now"]);
		_resetDeliveryPortForTest();
	});

	it("消费方经 @zhushanwen/pi-notify/delivery-port 取到同一槽（包 exports ./delivery-port 指向实现）", () => {
		const pkg = JSON.parse(
			readFileSync(join(REPO_ROOT, "extensions/universal/notify/package.json"), "utf-8"),
		) as { exports: Record<string, { import: string }> };
		expect(pkg.exports["./delivery-port"]?.import).toBe("./src/delivery-port/index.ts");
		const consumer = readFileSync(
			join(REPO_ROOT, "extensions/universal/session/src/manager/notify-delivery.ts"),
			"utf-8",
		);
		expect(consumer).toContain('from "@zhushanwen/pi-notify/delivery-port"');
	});
});

afterEach(() => {
	_resetDeliveryPortForTest();
});
