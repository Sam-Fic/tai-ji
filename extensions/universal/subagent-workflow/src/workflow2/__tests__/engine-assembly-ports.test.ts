/**
 * workflow2 引擎装配的宿主端口闭包（engine-assembly.assembleWorkflow2 内 ports 对象）契约。
 *
 * 端口本体不导出（闭包在装配函数内），用例经 Workflow2Engine 子类捕获构造入参拿到同一
 * ports 引用（装配后的托盘边沿束包装就作用在该对象上——引擎持同一引用），直接驱动：
 * - dispatchStep：SubagentService 缺席 → service_unavailable 失败回执（不抛）；在席 →
 *   AgentResult → StepDispatchResult 映射；每次回执后触发托盘推送钩子（finally）。
 * - assertModelAvailable：缺省模型 / 目录服务缺席 → 跳过；目录在席 → 模型不在目录即拒。
 * - registerPending / unregisterPending：pi.events.emit 发 pending:register/unregister；
 *   pi 句柄缺席或 emit 抛错 → best-effort 留痕不冒泡。
 * - deliverSettlement：投递端口缺席 → 留痕跳过；rejected 立即单次重提，再拒留痕交对账边。
 * - onJournalEvent：E30 提交事件扇出，坏订阅者逐个隔离；订阅跨世代共享同一 Set。
 * - 装配槽守卫：未装配 / 未绑定 rootSessionId 的可操作 fail-fast；旧世代槽形状补齐。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GLOBAL_SLOT_KEYS, type AgentResult } from "@zhushanwen/subagent-core";
import type { StepDispatchResult, Workflow2EnginePorts } from "@zhushanwen/subagent-core/workflow2";
import { PENDING_REGISTER_ENTRY_TYPE, PENDING_UNREGISTER_ENTRY_TYPE } from "@zhushanwen/extension-protocol";

const { capturedPorts, deliveryPort } = vi.hoisted(() => ({
	capturedPorts: [] as Array<Record<string, unknown>>,
	// 投递端口句柄槽（getDeliveryPort 读取面）：真实端口会接内核出站，端口闭包契约只需 deliver 回执形态
	deliveryPort: { current: undefined as undefined | { deliver: (envelope: unknown, opts?: unknown) => { kind: string; reason?: string; id?: string } } },
}));

vi.mock("@zhushanwen/pi-delivery-port", () => ({
	getDeliveryPort: () => deliveryPort.current,
}));

vi.mock("@zhushanwen/subagent-core/workflow2", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@zhushanwen/subagent-core/workflow2")>();
	class CapturingEngine extends actual.Workflow2Engine {
		constructor(ports: ConstructorParameters<typeof actual.Workflow2Engine>[0]) {
			super(ports);
			capturedPorts.push(ports as unknown as Record<string, unknown>);
		}
	}
	return { ...actual, Workflow2Engine: CapturingEngine };
});

import {
	_resetWorkflow2AssemblyForTest,
	assembleWorkflow2,
	bindRootSessionId,
	bindWorkflow2Factory,
	getWorkflow2Assembly,
	requireRootSessionId,
	setWorkflow2HostHooks,
	subscribeWorkflow2JournalEvents,
	toDispatchResult,
} from "../engine-assembly.ts";

const ROOT_SESSION_ID = "01a26ff7-7cba-77c1-b1f8-8fcf7d103167";
const RUN_ID = "wf2-1797174961944-bb57f5fb0c5c";

function fakePi(emit?: (channel: string, data: unknown) => void): ExtensionAPI & { emit: ReturnType<typeof vi.fn> } {
	const emitFn = vi.fn(emit ?? (() => {}));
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
		events: { emit: emitFn, on: () => {} },
		emit: emitFn,
	} as unknown as ExtensionAPI & { emit: ReturnType<typeof vi.fn> };
}

function fakeCtx(): ExtensionContext {
	return { mode: "rpc", sessionManager: { getSessionId: () => ROOT_SESSION_ID } } as unknown as ExtensionContext;
}

type Ports = Workflow2EnginePorts & Record<string, unknown>;

/** 装配并返回 ports（经捕获子类）+ pi。 */
function assemble(pi = fakePi()): { ports: Ports; engine: ReturnType<typeof getWorkflow2Assembly>["engine"] } {
	const engine = assembleWorkflow2(pi);
	bindWorkflow2Factory(pi, engine);
	bindRootSessionId(fakeCtx());
	const ports = capturedPorts[capturedPorts.length - 1] as Ports;
	return { ports, engine };
}

/** SubagentService 槽直写（getSubagentService 的读取面）。 */
function installService(service: unknown): void {
	Reflect.set(globalThis, Symbol.for(GLOBAL_SLOT_KEYS.service), { current: service });
}

beforeEach(() => {
	_resetWorkflow2AssemblyForTest();
	deliveryPort.current = undefined;
	capturedPorts.length = 0;
});

afterEach(() => {
	_resetWorkflow2AssemblyForTest();
	deliveryPort.current = undefined;
	installService(null);
});

describe("装配槽守卫", () => {
	it("未装配 → 可操作错误；绑定前 requireRootSessionId fail-fast；绑定后返回 session id", () => {
		expect(() => getWorkflow2Assembly()).toThrow(/engine not assembled yet/);
		const pi = fakePi();
		const engine = assembleWorkflow2(pi);
		bindWorkflow2Factory(pi, engine);
		expect(() => requireRootSessionId()).toThrow(/root session id not bound/);
		bindRootSessionId(fakeCtx());
		expect(requireRootSessionId()).toBe(ROOT_SESSION_ID);
		// factory 重跑清空绑定（reload 窗口）
		bindWorkflow2Factory(pi, engine);
		expect(getWorkflow2Assembly().rootSessionId).toBeUndefined();
	});

	it("旧世代槽形状（无 journalSubscribers）跨世代补齐为 Set，订阅仍可扇出", () => {
		Reflect.set(globalThis, Symbol.for(GLOBAL_SLOT_KEYS.workflow2Assembly), { assembly: undefined, pi: undefined, hooks: undefined });
		const { ports } = assemble();
		const seen: string[] = [];
		const unsubscribe = subscribeWorkflow2JournalEvents((input) => {
			seen.push(input.runId);
		});
		ports.onJournalEvent?.({ rootSessionId: ROOT_SESSION_ID, runId: RUN_ID, journalPath: "/j.jsonl", event: { type: "run.created" } as never, view: {} as never });
		expect(seen).toEqual([RUN_ID]);
		unsubscribe();
		ports.onJournalEvent?.({ rootSessionId: ROOT_SESSION_ID, runId: RUN_ID, journalPath: "/j.jsonl", event: { type: "run.created" } as never, view: {} as never });
		expect(seen).toEqual([RUN_ID]);
	});
});

describe("dispatchStep", () => {
	it("SubagentService 缺席 → service_unavailable 失败回执（不抛）；每次回执后触发托盘推送钩子", async () => {
		installService(null);
		const { ports } = assemble();
		const scheduleTrayPush = vi.fn();
		setWorkflow2HostHooks({ scheduleTrayPush });
		const result = (await ports.dispatchStep({ runId: RUN_ID, stepIndex: 0, opts: { prompt: "p" } as never, signal: undefined })) as StepDispatchResult;
		expect(result.ok).toBe(false);
		expect((result as { error: { code: string } }).error.code).toBe("service_unavailable");
		expect(scheduleTrayPush).toHaveBeenCalledTimes(1);
	});

	it("Service 在席 → AgentResult 经 toDispatchResult 映射（memberRecordId / durationMs），入参透传 runId / stepIndex", async () => {
		const executeWorkflowAgent = vi.fn(async (): Promise<AgentResult> => ({ content: "ok", durationMs: 7, subagentId: "sa-1", sessionId: "sess-1" } as AgentResult));
		installService({ executeWorkflowAgent });
		const { ports } = assemble();
		const result = (await ports.dispatchStep({ runId: RUN_ID, stepIndex: 3, opts: { prompt: "p", model: "prov/m" } as never, signal: undefined })) as StepDispatchResult;
		expect(result.ok).toBe(true);
		expect((result as { memberRecordId?: string; durationMs?: number }).memberRecordId).toBe("sa-1");
		expect((result as { durationMs?: number }).durationMs).toBe(7);
		// executeWorkflowAgent(opts, runId, signal, _, _, stepIndex)
		const [opts, runId] = executeWorkflowAgent.mock.calls[0]! as [Record<string, unknown>, string];
		expect(runId).toBe(RUN_ID);
		expect(executeWorkflowAgent.mock.calls[0]![5]).toBe(3);
		expect(opts).toMatchObject({ prompt: "p", model: "prov/m" });
	});
});

describe("assertModelAvailable", () => {
	it("缺省模型跳过；目录服务缺席跳过；目录在席且模型不在目录 → 拒绝（来源 workflow2 model override）", () => {
		const { ports } = assemble();
		expect(() => ports.assertModelAvailable(undefined)).not.toThrow();
		expect(() => ports.assertModelAvailable("prov/unknown")).not.toThrow(); // modelService 槽空
		Reflect.set(globalThis, Symbol.for(GLOBAL_SLOT_KEYS.modelService), {
			current: { getModelRegistry: () => ({ getAvailable: () => [] }) },
		});
		expect(() => ports.assertModelAvailable("prov/unknown")).toThrow();
		Reflect.set(globalThis, Symbol.for(GLOBAL_SLOT_KEYS.modelService), { current: null });
	});
});

describe("pending 登记边沿", () => {
	it("registerPending / unregisterPending 经 pi.events.emit 发 pending:register（reviveEpoch 标记）/ pending:unregister", () => {
		const pi = fakePi();
		const { ports } = assemble(pi);
		ports.registerPending({ id: RUN_ID, name: "flow", reviveEpoch: false });
		ports.registerPending({ id: RUN_ID, name: "flow", reviveEpoch: true });
		ports.unregisterPending(RUN_ID, "completed");
		expect(pi.emit).toHaveBeenCalledTimes(3);
		expect(pi.emit).toHaveBeenNthCalledWith(1, PENDING_REGISTER_ENTRY_TYPE, { id: RUN_ID, type: "workflow", name: "flow" });
		expect(pi.emit).toHaveBeenNthCalledWith(2, PENDING_REGISTER_ENTRY_TYPE, { id: RUN_ID, type: "workflow", name: "flow", reviveEpoch: true });
		expect(pi.emit).toHaveBeenNthCalledWith(3, PENDING_UNREGISTER_ENTRY_TYPE, { id: RUN_ID, reason: "completed" });
	});

	it("pi 句柄缺席 / emit 抛错 → best-effort 留痕，不冒泡", () => {
		const { ports } = assemble();
		Reflect.set(globalThis, Symbol.for(GLOBAL_SLOT_KEYS.workflow2Assembly), { ...getSlot(), pi: undefined });
		expect(() => ports.registerPending({ id: RUN_ID, name: "flow" })).not.toThrow();
		const throwing = fakePi(() => {
			throw new Error("stale pi handle");
		});
		const second = assemble(throwing);
		expect(() => second.ports.unregisterPending(RUN_ID, "completed")).not.toThrow();
	});
});

describe("deliverSettlement", () => {
	const baseDetails = { runId: RUN_ID, name: "flow", status: "done", reason: "completed", traceLength: 0, outcome: "done" };
	const envelope = { runId: RUN_ID, outcome: "done" as const, content: "wf done", details: { ...baseDetails, notifyId: "wf-done:custom" } };

	it("投递端口缺席 → 留痕跳过（不抛）；在席 → 经 deliver 投递（notifyId 幂等键 + collectKey=runId + payload 契约形状）；托盘钩子先于投递触发", () => {
		const { ports } = assemble();
		expect(() => ports.deliverSettlement(envelope)).not.toThrow();

		const deliver = vi.fn(() => ({ kind: "accepted", id: "wf-done:custom" }));
		deliveryPort.current = { deliver };
		const scheduleTrayPush = vi.fn();
		setWorkflow2HostHooks({ scheduleTrayPush });
		ports.deliverSettlement(envelope);
		expect(deliver).toHaveBeenCalledTimes(1);
		const [delivered, opts] = deliver.mock.calls[0]! as [{ id: string; payload: { kind: string; customType: string; content: string; display: boolean; details: unknown } }, { collectKey?: string[] } | undefined];
		expect(delivered.id).toBe("wf-done:custom");
		expect(delivered.payload).toEqual({ kind: "custom", customType: "workflow-result", content: "wf done", display: true, details: { ...baseDetails, notifyId: "wf-done:custom" } });
		expect(opts).toEqual({ collectKey: [RUN_ID] });
		expect(scheduleTrayPush).toHaveBeenCalledTimes(1);
	});

	it("rejected → 立即单次重提；再拒留痕（交通知对账边），不抛；details 无 notifyId / 非串时回退 wf-done:<runId>", () => {
		const deliver = vi.fn(() => ({ kind: "rejected", reason: "persist-failed" }));
		deliveryPort.current = { deliver };
		const { ports } = assemble();
		expect(() => ports.deliverSettlement({ ...envelope, details: baseDetails })).not.toThrow();
		expect(deliver).toHaveBeenCalledTimes(2);
		expect((deliver.mock.calls[0]![0] as { id: string }).id).toBe(`wf-done:${RUN_ID}`);
		// 重提失败不改变回执形态：两次都 rejected，第三次投递（accepted）只投一次
		deliver.mockImplementation(() => ({ kind: "accepted", id: "x" }));
		ports.deliverSettlement({ ...envelope, details: { ...baseDetails, notifyId: 42 as unknown as string } });
		expect(deliver).toHaveBeenCalledTimes(3);
		expect((deliver.mock.calls[2]![0] as { id: string }).id).toBe(`wf-done:${RUN_ID}`);
	});
});

describe("onJournalEvent 扇出", () => {
	it("多订阅者逐个送达；坏订阅者隔离（不影响其余与执行）；退订后不再送达", () => {
		const { ports } = assemble();
		const good: string[] = [];
		const bad = vi.fn(() => {
			throw new Error("subscriber exploded");
		});
		const unsubscribe = subscribeWorkflow2JournalEvents(bad);
		subscribeWorkflow2JournalEvents((input) => {
			good.push(`${input.runId}#${(input.event as { seq: number }).seq}`);
		});
		const input = { rootSessionId: ROOT_SESSION_ID, runId: RUN_ID, journalPath: "/j.jsonl", event: { type: "run.settled", seq: 9 } as never, view: {} as never };
		expect(() => ports.onJournalEvent(input)).not.toThrow();
		expect(bad).toHaveBeenCalledTimes(1);
		expect(good).toEqual([`${RUN_ID}#9`]);
		unsubscribe();
		ports.onJournalEvent(input);
		expect(bad).toHaveBeenCalledTimes(1);
		expect(good).toEqual([`${RUN_ID}#9`, `${RUN_ID}#9`]);
	});
});

function getSlot(): Record<string, unknown> {
	return Reflect.get(globalThis, Symbol.for(GLOBAL_SLOT_KEYS.workflow2Assembly)) as Record<string, unknown>;
}

// ══════════ 来源节：engine-assembly-dispatch（toDispatchResult 映射，纯函数）══════════

// src/workflow2/__tests__/engine-assembly-dispatch.test.ts
//
// [conformance MF-6 / §7 M2 顺带项] toDispatchResult 读取面规格：宿主 AgentResult.subagentId
// → 域面 StepDispatchResult.memberRecordId 的唯一映射点。
//
// 背景：journal step 帧写点（engine.ts step 帧 / envelopeOfDispatch 透传 / reduce）与
// GUI 成员详情入口（SubagentTab / AgentTabContent / WorkflowVizOverlayHost）的消费链
// 均已在位，此前唯独本读取面缺席——AgentResult 不携带 record id，memberRecordId 恒
// undefined（RW §2.1 断链）。修复 = AgentResult 增 subagentId + dispatch 链生产点透传

/** AgentResult 便捷构造（判据子集之外的字段给合法缺省）。 */
function makeResult(over: Partial<AgentResult> = {}): AgentResult {
  return {
    content: "body",
    durationMs: 5,
    ...over,
  };
}

describe("toDispatchResult（AgentResult → StepDispatchResult 映射）", () => {
  it("[MF-6] subagentId 在场 → memberRecordId 映射", () => {
    const r = toDispatchResult(makeResult({ subagentId: "sa-member-1", sessionId: "sess-1" }));
    expect(r.memberRecordId).toBe("sa-member-1");
    expect(r.ok).toBe(true);
    expect(r.sessionId).toBe("sess-1");
  });

  it("subagentId 缺席（旧调用方 / 失败早退形态）→ 键不落（JSON.stringify 零迁移）", () => {
    const r = toDispatchResult(makeResult());
    expect(r.memberRecordId).toBeUndefined();
    expect("memberRecordId" in r).toBe(false);
    expect(JSON.stringify(r)).not.toContain("memberRecordId");
  });

  it("失败结果同样携带 memberRecordId（GUI 对失败成员的详情入口同链）", () => {
    const r = toDispatchResult(
      makeResult({ error: "engine exploded", failureKind: "unknown", subagentId: "sa-member-2" }),
    );
    expect(r.ok).toBe(false);
    expect(r.memberRecordId).toBe("sa-member-2");
    expect(r.error).toMatchObject({ code: "unknown", message: "engine exploded" });
  });
});

// ══════════ 来源节：engine-assembly-reload（reload 语义；reset 钩子复用本文件顶层）══════════

/**
 * 来源节：engine-assembly-reload（原文件并入本文件）——workflow2 引擎装配的 reload 语义（card-03-A3）。
 *
 * 断言面 = 对外可观察不变量：同一进程内 factory 重跑（含 pi reload 重求值整个模块，
 * 见 engine-assembly.ts 的 PROCESS_SLOT_KEY 注释）必须复用同一个 Workflow2Engine
 * 实例——引擎与 journal 单写者一一对应，第二个实例会让旧引擎的在途 run 变成
 * 不可中止、不可中断、且与新实例 seq 相撞的僵尸。
 *
 * 本文件只驱动装配 seam（不 mock 被测代码自身）；跨世代重载用 vi.resetModules()
 * 模拟——它让下一次动态 import 重新求值模块图，与 jiti `moduleCache:false` 的
 * reload 形态等价。
 */

/** 最小 pi 句柄：装配只持引用，端口在事件发生时才触碰（本用例不触发端口）。 */
function reloadFakePi(tag: string): ExtensionAPI {
	return {
		tag,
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
		events: { emit: () => {}, on: () => {} },
	} as unknown as ExtensionAPI;
}

describe("workflow2 引擎装配 reload 语义", () => {
	it("同世代 factory 重跑复用既有引擎实例（不产生第二个 journal 写者）", () => {
		const firstPi = reloadFakePi("first");
		const first = assembleWorkflow2(firstPi);
		bindWorkflow2Factory(firstPi, first);
		bindRootSessionId(fakeCtx());
		expect(getWorkflow2Assembly().rootSessionId).toBe(ROOT_SESSION_ID);

		const secondPi = reloadFakePi("reloaded");
		const second = assembleWorkflow2(secondPi);
		bindWorkflow2Factory(secondPi, second);

		expect(second).toBe(first);
		expect(getWorkflow2Assembly().engine).toBe(first);
		// reload 后 rootSessionId 清空，session_start 重绑（此刻即重绑窗口）。
		expect(getWorkflow2Assembly().rootSessionId).toBeUndefined();
		bindRootSessionId(fakeCtx());
		expect(getWorkflow2Assembly().rootSessionId).toBe(ROOT_SESSION_ID);
	});

	it("模块世代重载（jiti 重新求值）仍复用进程槽里的同一引擎实例", async () => {
		const firstPi = reloadFakePi("generation-1");
		const first = assembleWorkflow2(firstPi);
		bindWorkflow2Factory(firstPi, first);

		vi.resetModules();
		// 新一代模块实例：模块级变量归零，只有 globalThis 的 Symbol.for 槽跨世代存活。
		const nextGeneration = await import("../engine-assembly.ts");
		const reloadedPi = reloadFakePi("generation-2");
		const reloaded = nextGeneration.assembleWorkflow2(reloadedPi);
		nextGeneration.bindWorkflow2Factory(reloadedPi, reloaded);

		expect(reloaded).toBe(first);
		expect(nextGeneration.getWorkflow2Assembly().engine).toBe(first);
		nextGeneration.bindRootSessionId(fakeCtx());
		expect(nextGeneration.getWorkflow2Assembly().rootSessionId).toBe(ROOT_SESSION_ID);
	});

	it("槽被清空（新进程语义）后才允许创建新引擎", () => {
		const engine = assembleWorkflow2(reloadFakePi("one"));
		expect(getWorkflow2Assembly().engine).toBe(engine);

		_resetWorkflow2AssemblyForTest();
		expect(() => getWorkflow2Assembly()).toThrow(/engine not assembled yet/);

		const fresh = assembleWorkflow2(reloadFakePi("two"));
		expect(fresh).not.toBe(engine);
	});
});
