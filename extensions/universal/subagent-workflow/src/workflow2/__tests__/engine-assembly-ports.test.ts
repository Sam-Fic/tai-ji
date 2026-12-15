// engine-assembly-ports.test.ts — workflow2 引擎 pi 侧装配的端口兑现面（mock 型单测）。
//
// 被测单元 = workflow2/engine-assembly.ts assembleWorkflow2 构造的 Workflow2EnginePorts：
// dispatchStep（Service 缺席 fail-closed / 结果映射）/ findRunningMembers / assertModelAvailable /
// registerPending·unregisterPending（pi 事件通道 + best-effort 兜底）/ deliverSettlement
// （delivery-port 三态 × 重提阶梯）/ onJournalEvent（订阅扇出隔离）。
// 端口对象经引擎实例的 ports 字段取用（构造注入面；取用带运行时形状守卫）。
// 双 Service 经 setSubagentService/setModelConfigService 单例槽注入（与 index-session-start
// 同款 seam），delivery-port 经 bindDeliveryPort/_resetDeliveryPortForTest 绑定。
//
// 独立 sid：同 worker 并行文件用不同 sid（测试间无共享状态纪律）。
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	_resetDeliveryPortForTest,
	bindDeliveryPort,
	type DeliveryPortHost,
} from "@zhushanwen/pi-delivery-port";

// logger spy（log 端口三臂断言面；importOriginal 保留 setPiHandle 等其余导出）
const loggerSpy = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn(), debug: vi.fn(), info: vi.fn() }));
vi.mock("@zhushanwen/pi-extension-logger", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@zhushanwen/pi-extension-logger")>();
	return { ...actual, getLogger: () => loggerSpy };
});
import {
	GLOBAL_SLOT_KEYS,
	setModelConfigService,
	setSubagentService,
} from "@zhushanwen/subagent-core";
import {
	PENDING_REGISTER_ENTRY_TYPE,
	PENDING_REVIVE_EPOCH_KEY,
	PENDING_UNREGISTER_ENTRY_TYPE,
} from "@zhushanwen/extension-protocol";
import type { Workflow2EnginePorts } from "@zhushanwen/subagent-core/workflow2";

import { _resetWorkflow2AssemblyForTest, processSlot } from "../assembly-slot.ts";
import {
	assembleWorkflow2,
	bindRootSessionId,
	bindWorkflow2Factory,
	requireRootSessionId,
	subscribeWorkflow2JournalEvents,
} from "../engine-assembly.ts";

const ROOT_SESSION_ID = "06f71ee4-c13b-4cad-b4f6-aa15a3d7e244";
const RUN_ID = "wf2-1797174961944-a1b2c3d4e5f6";

/** 双 Service 单例槽重置（setter 不接受 null，测试清理用 Symbol 直写）。 */
function resetServiceSlots(): void {
	for (const key of [GLOBAL_SLOT_KEYS.service, GLOBAL_SLOT_KEYS.modelService]) {
		const slot = Reflect.get(globalThis, Symbol.for(key)) as { current: unknown } | undefined;
		if (slot) slot.current = null;
	}
}

/** 从引擎实例取 ports（构造注入面；运行时形状守卫替代盲断言）。 */
function portsOf(engine: unknown): Workflow2EnginePorts {
	const ports = (engine as { ports?: unknown }).ports;
	if (typeof ports !== "object" || ports === null) throw new Error("engine ports not accessible");
	const candidate = ports as Partial<Workflow2EnginePorts>;
	if (typeof candidate.dispatchStep !== "function" || typeof candidate.deliverSettlement !== "function") {
		throw new Error("engine ports shape mismatch");
	}
	return candidate as Workflow2EnginePorts;
}

function fakePi(overrides: Record<string, unknown> = {}): ExtensionAPI {
	return {
		on: () => {
			/* no-op */
		},
		appendEntry: () => {
			/* no-op */
		},
		registerTool: () => {
			/* no-op */
		},
		registerCommand: () => {
			/* no-op */
		},
		registerMessageRenderer: () => {
			/* no-op */
		},
		events: { emit: vi.fn(), on: () => {} },
		...overrides,
	} as unknown as ExtensionAPI;
}

function fakeCtx(): Parameters<typeof bindRootSessionId>[1] {
	return { sessionManager: { getSessionId: () => ROOT_SESSION_ID } } as never;
}

/** 最小 fake delivery-port host（受理即出站；appendEntry 可编程失败）。 */
function createPortHost(appendEntryImpl: () => void = () => {}): DeliveryPortHost & {
	sendMessage: ReturnType<typeof vi.fn>;
	appendEntry: ReturnType<typeof vi.fn>;
} {
	return {
		appendEntry: vi.fn(appendEntryImpl),
		readSessionEntries: () => [],
		isIdle: () => true,
		sendMessage: vi.fn(),
		onMessageEnd: vi.fn(() => () => {}),
		onAgentSettled: vi.fn(() => () => {}),
		onSessionBeforeCompact: vi.fn(() => () => {}),
		onSessionCompact: vi.fn(() => () => {}),
		onSessionCompactFailed: vi.fn(() => () => {}),
		logger: { warn: vi.fn(), debug: vi.fn() },
	};
}

/** dispatchStep 输入（引擎侧 7 字段步骤入参）。 */
function dispatchInput(overrides: Record<string, unknown> = {}): Parameters<Workflow2EnginePorts["dispatchStep"]>[0] {
	return {
		runId: RUN_ID,
		stepIndex: 2,
		opts: { prompt: "do it", name: "step-a", agent: "/abs/a.md", model: "p/m", thinkingLevel: "off", schema: { type: "object" }, reuse: true },
		signal: new AbortController().signal,
		...overrides,
	};
}

beforeEach(() => {
	_resetWorkflow2AssemblyForTest();
	_resetDeliveryPortForTest();
	resetServiceSlots();
	loggerSpy.warn.mockClear();
	loggerSpy.error.mockClear();
	loggerSpy.debug.mockClear();
	loggerSpy.info.mockClear();
});

afterEach(() => {
	_resetWorkflow2AssemblyForTest();
	_resetDeliveryPortForTest();
	resetServiceSlots();
});

describe("dispatchStep — SubagentService 委托与结果映射", () => {
	it("Service 缺席 → fail-closed service_unavailable（零派发，恢复指引在 message）", async () => {
		const ports = portsOf(assembleWorkflow2(fakePi()));
		const result = await ports.dispatchStep(dispatchInput());
		expect(result.ok).toBe(false);
		expect(result.error?.code).toBe("service_unavailable");
		expect(result.error?.message).toContain("Recovery:");
		expect(result.durationMs).toBe(0);
	});

	it("成功回执全字段映射：沙箱 7 字段 → AgentCallOpts + 信封原料", async () => {
		const executeWorkflowAgent = vi.fn(async () => ({
			content: "raw answer",
			parsedOutput: { verdict: "ok" },
			sessionId: "sub-session-1",
			sessionFile: "/tmp/sub-session-1.jsonl",
			toolCalls: [{ name: "bash" }, { name: "read" }],
			usage: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, cost: 0.01 },
			durationMs: 4200,
		}));
		setSubagentService({ executeWorkflowAgent } as never);
		const ports = portsOf(assembleWorkflow2(fakePi()));
		const result = await ports.dispatchStep(dispatchInput());

		// 调用形态：mapped opts / runId / signal / stepIndex 逐参透传
		expect(executeWorkflowAgent).toHaveBeenCalledTimes(1);
		const [opts, runId, signal, , , stepIndex] = executeWorkflowAgent.mock.calls[0] as unknown[];
		expect(opts).toEqual({ prompt: "do it", description: "step-a", agent: "/abs/a.md", model: "p/m", thinkingLevel: "off", schema: { type: "object" } });
		expect(runId).toBe(RUN_ID);
		expect(stepIndex).toBe(2);
		expect((signal as AbortSignal).aborted).toBe(false);

		expect(result.ok).toBe(true);
		expect(result.value).toEqual({ verdict: "ok" });
		expect(result.rawText).toBe("raw answer");
		expect(result.sessionId).toBe("sub-session-1");
		expect(result.sessionFile).toBe("/tmp/sub-session-1.jsonl");
		expect(result.toolCallCount).toBe(2);
		expect(result.usage).toEqual({ input: 10, output: 5, totalTokens: 15, cacheRead: 3, cacheWrite: 2, cost: 0.01 });
		expect(result.durationMs).toBe(4200);
	});

	it("失败回执映射：error 通道（failureKind 缺省 step_failed）+ parsedOutput 缺席回落 content", async () => {
		const executeWorkflowAgent = vi.fn(async () => ({
			content: "partial text",
			error: "engine blew up",
			durationMs: undefined,
		}));
		setSubagentService({ executeWorkflowAgent } as never);
		const ports = portsOf(assembleWorkflow2(fakePi()));
		const result = await ports.dispatchStep(dispatchInput({ opts: { prompt: "x", name: "step-b" } as never }));
		expect(result.ok).toBe(false);
		expect(result.error).toEqual({ code: "step_failed", message: "engine blew up" });
		expect(result.value).toBe("partial text");
		expect(result.rawText).toBe("partial text");
		expect(result.durationMs).toBe(0);
		expect(result.usage).toBeUndefined();
		expect(result.toolCallCount).toBeUndefined();
	});

	it("failureKind 在场 → 透传为错误 code（送达错误码前缀分诊契约）", async () => {
		const executeWorkflowAgent = vi.fn(async () => ({
			content: "",
			error: "exit 1",
			failureKind: "unknown",
			durationMs: 10,
		}));
		setSubagentService({ executeWorkflowAgent } as never);
		const ports = portsOf(assembleWorkflow2(fakePi()));
		const result = await ports.dispatchStep(dispatchInput());
		expect(result.error?.code).toBe("unknown");
	});
});

describe("findRunningMembers — 断点成员收敛事实查询", () => {
	it("Service 缺席 → 空集放行（装配失败形态，resume 后续链收口）", async () => {
		const ports = portsOf(assembleWorkflow2(fakePi()));
		expect(ports.findRunningMembers).toBeDefined();
		await expect(ports.findRunningMembers!({ runId: RUN_ID, members: ["a", "b"] })).resolves.toEqual([]);
	});

	it("Service 在场 → 逐参转发", async () => {
		const findRunningWorkflowMembers = vi.fn(async () => ["a"]);
		setSubagentService({ findRunningWorkflowMembers } as never);
		const ports = portsOf(assembleWorkflow2(fakePi()));
		await expect(ports.findRunningMembers!({ runId: RUN_ID, members: ["a", "b"] })).resolves.toEqual(["a"]);
		expect(findRunningWorkflowMembers).toHaveBeenCalledWith(RUN_ID, ["a", "b"]);
	});
});

describe("assertModelAvailable — 模型目录校验", () => {
	it("model 缺席 → no-op（缺省继承主模型）", () => {
		const ports = portsOf(assembleWorkflow2(fakePi()));
		expect(() => ports.assertModelAvailable(undefined)).not.toThrow();
	});

	it("modelService 缺席 → 跳过目录检查（派发期身份解析仍权威）", () => {
		const ports = portsOf(assembleWorkflow2(fakePi()));
		expect(() => ports.assertModelAvailable("p/m")).not.toThrow();
	});

	it("命中放行 / 未命中抛分类化错误", () => {
		setModelConfigService({
			getModelRegistry: () => ({ getAvailable: () => [{ provider: "p1", id: "m1" }] }),
		} as never);
		const ports = portsOf(assembleWorkflow2(fakePi()));
		expect(() => ports.assertModelAvailable("p1/m1")).not.toThrow();
		expect(() => ports.assertModelAvailable("p1/nope")).toThrow(/m1/);
	});
});

describe("registerPending / unregisterPending — pending 通知协议通道", () => {
	it("register：events.emit + type workflow + reviveEpoch 标记条件展开", () => {
		const pi = fakePi();
		const engine = assembleWorkflow2(pi);
		bindWorkflow2Factory(pi, engine);
		const ports = portsOf(engine);
		ports.registerPending!({ id: RUN_ID, name: "demo", reviveEpoch: true });
		ports.registerPending!({ id: "wf2-1797174960000-b2c3d4e5f6a1", name: "other" });
		const emit = (pi.events as { emit: ReturnType<typeof vi.fn> }).emit;
		expect(emit).toHaveBeenNthCalledWith(1, PENDING_REGISTER_ENTRY_TYPE, {
			id: RUN_ID,
			type: "workflow",
			name: "demo",
			[PENDING_REVIVE_EPOCH_KEY]: true,
		});
		expect(emit).toHaveBeenNthCalledWith(2, PENDING_REGISTER_ENTRY_TYPE, {
			id: "wf2-1797174960000-b2c3d4e5f6a1",
			type: "workflow",
			name: "other",
		});
	});

	it("unregister：只发事件（落盘归 pending-notifications 监听器，单写者）", () => {
		const pi = fakePi();
		const engine = assembleWorkflow2(pi);
		bindWorkflow2Factory(pi, engine);
		portsOf(engine).unregisterPending!(RUN_ID, "workflow:cancelled");
		const emit = (pi.events as { emit: ReturnType<typeof vi.fn> }).emit;
		expect(emit).toHaveBeenCalledWith(PENDING_UNREGISTER_ENTRY_TYPE, { id: RUN_ID, reason: "workflow:cancelled" });
	});

	it("pi 句柄事件通道抛错 → best-effort 留痕不冒泡（stale ctx 防御）", () => {
		const pi = fakePi({ events: { emit: () => { throw new Error("channel closed"); }, on: () => {} } });
		const engine = assembleWorkflow2(pi);
		bindWorkflow2Factory(pi, engine);
		const ports = portsOf(engine);
		expect(() => ports.registerPending!({ id: RUN_ID, name: "demo" })).not.toThrow();
		expect(() => ports.unregisterPending!(RUN_ID, "workflow:cancelled")).not.toThrow();
	});

	it("pi 句柄缺席（未 bind）→ 同样 no-op 不抛", () => {
		const engine = assembleWorkflow2(fakePi());
		const ports = portsOf(engine);
		expect(() => ports.registerPending!({ id: RUN_ID, name: "demo" })).not.toThrow();
	});
});

describe("deliverSettlement — delivery-port 三态 × 重提阶梯", () => {
	/** 契约合法的 producer details（extension-protocol workflow-result producer schema）。 */
	function contractDetails(overrides: Record<string, unknown> = {}): Record<string, unknown> {
		return {
			runId: RUN_ID,
			name: "demo",
			status: "done",
			reason: "completed",
			traceLength: 3,
			notifyId: `wf-done:${RUN_ID}`,
			outcome: "done",
			...overrides,
		};
	}

	function deliver(ports: Workflow2EnginePorts, overrides: Record<string, unknown> = {}): boolean {
		return ports.deliverSettlement({
			runId: RUN_ID,
			workflowName: "demo",
			outcome: "done",
			content: "settled",
			details: contractDetails(),
			...overrides,
		});
	}

	it("端口缺席 → false（对账边沿按同幂等键补投）", () => {
		const ports = portsOf(assembleWorkflow2(fakePi()));
		expect(deliver(ports)).toBe(false);
	});

	it("受理（accepted）→ true；同幂等键重发（swallowed 判重吞掉）→ true", () => {
		bindDeliveryPort(createPortHost());
		const ports = portsOf(assembleWorkflow2(fakePi()));
		expect(deliver(ports)).toBe(true);
		expect(deliver(ports)).toBe(true);
	});

	it("swallowed 语义锚定 notifyId：同 id 不同 runId 仍判重（缺省键取 details.notifyId）", () => {
		bindDeliveryPort(createPortHost());
		const ports = portsOf(assembleWorkflow2(fakePi()));
		expect(deliver(ports, { runId: "wf2-1797174960000-a1b2c3d4e5f6" })).toBe(true);
		// 另一 runId 携同一 notifyId → 幂等键相同 → swallowed（证明信封 id 源自 details.notifyId）
		expect(deliver(ports, { runId: "wf2-1797174961000-b2c3d4e5f6a1" })).toBe(true);
	});

	it("rejected ×2（persist-failed 双落）→ false，恢复移交对账边沿", () => {
		bindDeliveryPort(createPortHost(() => { throw new Error("append failed"); }));
		const ports = portsOf(assembleWorkflow2(fakePi()));
		expect(deliver(ports)).toBe(false);
	});

	it("rejected → 立即单次重提成功 → true（处置阶梯①）", () => {
		let calls = 0;
		bindDeliveryPort(createPortHost(() => {
			calls += 1;
			if (calls === 1) throw new Error("transient append failure");
		}));
		const ports = portsOf(assembleWorkflow2(fakePi()));
		expect(deliver(ports)).toBe(true);
	});

	it("details.notifyId 缺席 → 幂等键回落 wf-done:<runId>（默认分支；契约随后拒收非法 producer details）", () => {
		bindDeliveryPort(createPortHost());
		const ports = portsOf(assembleWorkflow2(fakePi()));
		const base = { runId: RUN_ID, workflowName: "demo", outcome: "done" as const, content: "settled" };
		// 默认键臂在 envelope 构造前执行；producer 契约（notifyId 必填）在 port.deliver
		// 入口拒收 → 不落盘不投递（机器契约拒收即终态，无部分投递）
		expect(() => ports.deliverSettlement({ ...base, details: {} })).toThrow(/workflow-result/);
	});
});

describe("log 端口 — 引擎诊断日志桥接", () => {
	it("三级别桥接 extension-logger：error/warn 直透，其余级别归 debug（消息带域前缀）", () => {
		const ports = portsOf(assembleWorkflow2(fakePi()));
		ports.log!("error", "journal write failed", { runId: RUN_ID });
		ports.log!("warn", "status scan skipped", { runId: RUN_ID });
		ports.log!("info", "worker stopped");
		expect(loggerSpy.error).toHaveBeenCalledWith("[workflow2] journal write failed", { runId: RUN_ID });
		expect(loggerSpy.warn).toHaveBeenCalledWith("[workflow2] status scan skipped", { runId: RUN_ID });
		expect(loggerSpy.debug).toHaveBeenCalledWith("[workflow2] worker stopped", undefined);
	});
});

describe("onJournalEvent — E30 提交事件扇出", () => {
	it("订阅者扇出 + 坏订阅者隔离（不吞其余订阅方）", () => {
		const ports = portsOf(assembleWorkflow2(fakePi()));
		const seen: string[] = [];
		const unsubscribe = subscribeWorkflow2JournalEvents((input) => {
			seen.push(input.runId);
		});
		subscribeWorkflow2JournalEvents(() => {
			throw new Error("bad subscriber");
		});
		const input = {
			rootSessionId: ROOT_SESSION_ID,
			runId: RUN_ID,
			journalPath: "/tmp/journal.jsonl",
			event: { seq: 1 } as never,
			view: {} as never,
		};
		expect(() => ports.onJournalEvent!(input)).not.toThrow();
		expect(seen).toEqual([RUN_ID]);

		unsubscribe();
		ports.onJournalEvent!(input);
		expect(seen).toEqual([RUN_ID]);
	});
});

describe("装配槽访问面", () => {
	it("跨世代槽形状补齐：journalSubscribers 非 Set 时修复为 Set（同槽实例原地修复）", () => {
		const slot = processSlot();
		(slot as { journalSubscribers: unknown }).journalSubscribers = "corrupted-generations";
		const repaired = processSlot();
		expect(repaired).toBe(slot);
		expect(repaired.journalSubscribers).toBeInstanceOf(Set);
	});

	it("bindRootSessionId 在槽未装配时 no-op；rootSessionId 空串同样 fail-fast", () => {
		expect(() => bindRootSessionId(fakeCtx())).not.toThrow();
		const engine = assembleWorkflow2(fakePi());
		bindWorkflow2Factory(fakePi(), engine);
		// bind 用另一个 pi 也不影响：绑定走槽内 assembly
		bindRootSessionId(fakeCtx());
		expect(requireRootSessionId()).toBe(ROOT_SESSION_ID);
		// 空串形态：bindWorkflow2Factory 清空后 requireRootSessionId 抛
		bindWorkflow2Factory(fakePi(), engine);
		expect(() => requireRootSessionId()).toThrow(/root session id not bound/);
	});
});
