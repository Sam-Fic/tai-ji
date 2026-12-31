// src/__tests__/index-reminder-delivery.test.ts
//
// D4① + D15 装配回归：越档提醒的「nextTurn 投递 + 档位持久化」两条语义在 index.ts 装配点成立。
//
// 现场（2026-09-19 会话 01a0b8b3）：taiji skill-reload 发 `/__taiji_reload__` → pi ctx.reload()
// 重跑 extension factory（jiti moduleCache:false 重新 import）→ firedThresholds 归零，且 reload
// 补发的 session_start reason 是 `startup`（区分不了重载与新会话）→ 同一档被提醒两次；同时
// sendUserMessage(followUp) 恒触发一轮（pi 语义），用户收工后仍被唤醒烧掉一整轮全量上下文。
//
// 本文件锁两件事（2026-11-29 通道三分后口径更新）：
//   ① 投递形态 = **user 行即时送达**（sendSmartContextUserNotice：无 deliverAs，空闲同帧 append，
//      只交结构化 details + 一句原生 TUI 兜底正文）+ **agent 行在 before_agent_start 实时复核后注入**（display:false，
//      返回 { message } 挂本轮 prompt；投递那一刻重读用量，压缩过的档位不再说）——
//      不再用 sendUserMessage，也不再走 nextTurn 队列（2026-11-29 二次收紧：队列本身
//      就是「投递时事实已变」的温床）；
//   ② fired 档位写入 session entries（appendEntry marker），工厂重跑（reload 等价拓扑）后
//      从 entries 重建 → 同档不重复、跨档照常提醒。

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { loggerMock } = vi.hoisted(() => ({
	loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@zhushanwen/pi-ext-kit/logger", () => ({
	getLogger: () => loggerMock,
	createLogger: () => loggerMock,
	setPiHandle: vi.fn(),
}));

// 工具注册短路（本文件只测提醒链路装配；compact 工具装配由 index-generation.test.ts 覆盖）
vi.mock("../tool.js", () => ({
	registerCompactContextTool: vi.fn(),
}));

// 配置冻结：loadSmartContextConfig 走 llm-shared loadConfig（读真实 agentDir 磁盘文件），
// 测试必须确定（不随本机 ~/.taiji 配置漂移）→ 只覆写该函数，pure.js 其余纯函数保持实装。
const TEST_CONFIG = {
	enabled: true,
	compactModel: { type: "ref" as const, ref: "" },
	reminderThresholds: [200_000, 400_000, 600_000],
	excludedModels: [] as string[],
};
/** 当前生效配置（事件回调热读——用例按需改写，beforeEach 复位）。 */
let activeConfig = structuredClone(TEST_CONFIG);
vi.mock("../pure.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../pure.js")>()),
	loadSmartContextConfig: () => structuredClone(activeConfig),
}));

import { FIRED_ENTRY_CUSTOM_TYPE } from "../pure.js";
import { SMART_CONTEXT_NOTICE_CUSTOM_TYPE } from "../notices.js";
import smartContextExtension from "../index.js";

interface MockPi {
	pi: ExtensionAPI
	events: Map<string, (...args: unknown[]) => void>
	sendMessage: ReturnType<typeof vi.fn>
	sendUserMessage: ReturnType<typeof vi.fn>
	appendEntry: ReturnType<typeof vi.fn>
}

/** 最小 fake pi：本文件消费 on / sendMessage / sendUserMessage / appendEntry。 */
function createMockPi(): MockPi {
	const events = new Map<string, (...args: unknown[]) => void>();
	const sendMessage = vi.fn();
	const sendUserMessage = vi.fn();
	const appendEntry = vi.fn();
	const pi = {
		registerTool: vi.fn(), registerCommand: vi.fn(),
		on: (event: string, handler: (...args: unknown[]) => void) => events.set(event, handler),
		sendMessage,
		sendUserMessage,
		appendEntry,
	} as unknown as ExtensionAPI;
	return { pi, events, sendMessage, sendUserMessage, appendEntry };
}

/** 最小 fake ctx：提醒链路只消费 model / getContextUsage / sessionManager.getEntries。 */
function makeCtx(tokens: number, entries: ReadonlyArray<unknown> = []): ExtensionContext {
	return {
		model: { provider: "zai", id: "glm" },
		getContextUsage: () => ({ tokens, contextWindow: 1_000_000 }),
		sessionManager: { getEntries: () => entries, getSessionId: () => "s1" },
	} as unknown as ExtensionContext;
}

/** fired marker entry 的持久形态（与 index.ts 写入口径一致）。 */
function markerEntry(tiers: number[], tokens: number) {
	return { type: "custom", customType: FIRED_ENTRY_CUSTOM_TYPE, data: { tiers, tokens } };
}

/** 触发 turn_end(completed)（提醒唯一触发点；领域对齐 S2 迁点）。 */
function settle(pi: MockPi, ctx: ExtensionContext): void {
	pi.events.get("turn_end")!({ type: "turn_end", outcome: "completed" }, ctx);
}

/**
 * 触发 before_agent_start（agent 通道投递点）：返回 pi 期望的 { message }（未投递 → undefined）。
 * 与 settle 不同，这里读的是**投递时刻**的用量——正是「投递时复核」的判据。
 */
function fireBeforeAgentStart(
	mock: MockPi,
	ctx: ExtensionContext,
): { customType: string; content: string; display?: boolean; details?: unknown } | undefined {
	const handler = mock.events.get("before_agent_start");
	if (!handler) return undefined;
	const result = handler({ type: "before_agent_start", prompt: "go" }, ctx) as
		| { message?: { customType: string; content: string; display?: boolean; details?: unknown } }
		| undefined;
	return result?.message;
}

/** 触发 session_start（factory 重跑后的状态装配点）。 */
function fireSessionStart(pi: MockPi, ctx: ExtensionContext): void {
	pi.events.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
}

describe("D4①: 越档提醒 nextTurn 投递（不自起 run，随下次 prompt 注入）", () => {
	it("命中档位 → user 行即时可见（结构化 details）；agent 行延到下一次 prompt 开头实时复核后注入", () => {
		const mock = createMockPi();
		smartContextExtension(mock.pi);
		fireSessionStart(mock, makeCtx(0));
		settle(mock, makeCtx(250_000));

		expect(mock.sendUserMessage).not.toHaveBeenCalled();
		// 只有一条投递发生在 settle 时点：user 行（agent 侧此刻只记账，不入队）
		expect(mock.sendMessage).toHaveBeenCalledTimes(1);
		const [userMessage, userOptions] = mock.sendMessage.mock.calls[0]!;
		expect(userOptions).toEqual({ triggerTurn: false });
		expect(userMessage).toMatchObject({
			customType: SMART_CONTEXT_NOTICE_CUSTOM_TYPE,
			display: true,
			// content 是独立 pi TUI 的兜底正文（S-22：原生 TUI 不读 details，空串会渲染空框）；
			// taiji 侧 details 命中即忽略它，短语由 ui 按 i18n 组装
			content: "上下文接近上限",
			details: {
				source: "threshold-reminder",
				tokens: 250_000,
				contextWindow: 1_000_000,
				percent: 25,
				crossedTiers: [200_000],
				tierCount: 3,
			},
		});

		// 下一次 prompt 开头：复核通过 → 返回 message 挂本轮（display:false，不进对话流）
		const delivered = fireBeforeAgentStart(mock, makeCtx(260_000));
		expect(delivered).toMatchObject({
			customType: SMART_CONTEXT_NOTICE_CUSTOM_TYPE,
			display: false,
			details: { source: "agent-threshold-reminder" },
		});
		expect(String(delivered?.content)).toContain("[smart-context]");
		expect(String(delivered?.content)).not.toContain("260K");
	});

	it("agent 行投递时复核：期间已压缩（用量掉到档位以下）→ 不注入（这句话此刻是假的）", () => {
		const mock = createMockPi();
		smartContextExtension(mock.pi);
		fireSessionStart(mock, makeCtx(0));
		settle(mock, makeCtx(250_000));
		// 触发后压缩落到 100K（低于 200K 首档）：pending 档位作废
		const delivered = fireBeforeAgentStart(mock, makeCtx(100_000));
		expect(delivered).toBeUndefined();
		expect(mock.sendMessage).toHaveBeenCalledTimes(1); // 仍只有 settle 时的那条 user 行
	});

	it("agent 行投递时复核：用量未知（压缩后首响应前）→ 不注入（宁缺勿污）", () => {
		const mock = createMockPi();
		smartContextExtension(mock.pi);
		fireSessionStart(mock, makeCtx(0));
		settle(mock, makeCtx(250_000));
		const unknownUsageCtx = {
			model: { provider: "zai", id: "glm" },
			getContextUsage: () => ({ tokens: null, contextWindow: 1_000_000 }),
			sessionManager: { getEntries: () => [], getSessionId: () => "s1" },
		} as unknown as ExtensionContext;
		expect(fireBeforeAgentStart(mock, unknownUsageCtx)).toBeUndefined();
	});

	it("agent 行投递只带此刻仍成立的档位（跨两档但已回落一档）", () => {
		const mock = createMockPi();
		smartContextExtension(mock.pi);
		fireSessionStart(mock, makeCtx(0));
		settle(mock, makeCtx(250_000));
		settle(mock, makeCtx(450_000)); // 又越 400K → pending = {200K, 400K}
		const delivered = fireBeforeAgentStart(mock, makeCtx(410_000)); // 仍越两档
		expect(String(delivered?.content)).toContain("200K");
		expect(String(delivered?.content)).toContain("400K");
	});

	it("命中档位 → 先写 fired marker（session entries 持久化）", () => {
		const mock = createMockPi();
		smartContextExtension(mock.pi);
		fireSessionStart(mock, makeCtx(0));
		settle(mock, makeCtx(250_000));

		expect(mock.appendEntry).toHaveBeenCalledTimes(1);
		expect(mock.appendEntry.mock.calls[0]![0]).toBe(FIRED_ENTRY_CUSTOM_TYPE);
		expect(mock.appendEntry.mock.calls[0]![1]).toEqual({ tiers: [200_000], tokens: 250_000 });
	});

	it("未达首档 → 不投递不写 marker", () => {
		const mock = createMockPi();
		smartContextExtension(mock.pi);
		fireSessionStart(mock, makeCtx(0));
		settle(mock, makeCtx(150_000));

		expect(mock.sendMessage).not.toHaveBeenCalled();
		expect(mock.appendEntry).not.toHaveBeenCalled();
	});

	it("同档二次 settle 不重复投递；跨下一档只带新增档位", () => {
		const mock = createMockPi();
		smartContextExtension(mock.pi);
		fireSessionStart(mock, makeCtx(0));

		settle(mock, makeCtx(250_000));
		settle(mock, makeCtx(260_000)); // 同档 → 静默
		expect(mock.sendMessage).toHaveBeenCalledTimes(1); // 每次越档只投 user 一行（agent 侧记账）

		settle(mock, makeCtx(450_000)); // 跨 400K → 只报新档
		expect(mock.sendMessage).toHaveBeenCalledTimes(2);
		expect(mock.appendEntry.mock.calls[1]![1]).toEqual({ tiers: [400_000], tokens: 450_000 });
	});
});

describe("D15: 档位持久化跨 factory 重跑（reload 等价拓扑）", () => {
	it("marker 已在 entries → 新实例同档不重复提醒，跨下一档仍提醒", () => {
		// 第一代：命中 200K 档并落 marker
		const first = createMockPi();
		smartContextExtension(first.pi);
		fireSessionStart(first, makeCtx(0));
		settle(first, makeCtx(250_000));
		expect(first.sendMessage).toHaveBeenCalledTimes(1);

		// 第二代（reload 等价：factory 重跑 + 新模块态 + session_start）——entries 里带着 marker
		const entries = [markerEntry([200_000], 250_000)];
		const second = createMockPi();
		smartContextExtension(second.pi);
		fireSessionStart(second, makeCtx(250_000, entries));

		settle(second, makeCtx(255_000, entries)); // 同档 → 不重复
		expect(second.sendMessage).not.toHaveBeenCalled();
		expect(second.appendEntry).not.toHaveBeenCalled();

		settle(second, makeCtx(450_000, entries)); // 跨 400K → 照常提醒
		expect(second.sendMessage).toHaveBeenCalledTimes(1);
		expect(second.appendEntry.mock.calls[0]![1]).toEqual({ tiers: [400_000], tokens: 450_000 });
	});

	it("session_start 未送达新实例时，首次 settle 兜底 seed（reload 先 settle 后 start 的窗口）", () => {
		const entries = [markerEntry([200_000, 400_000], 450_000)];
		const mock = createMockPi();
		smartContextExtension(mock.pi); // 只重跑 factory，不 fire session_start
		settle(mock, makeCtx(460_000, entries));

		expect(mock.sendMessage).not.toHaveBeenCalled();
	});

	it("compaction entry 之后档位重置（同档再次提醒）", () => {
		const entries = [markerEntry([200_000], 250_000), { type: "compaction" }];
		const mock = createMockPi();
		smartContextExtension(mock.pi);
		fireSessionStart(mock, makeCtx(0, entries));
		settle(mock, makeCtx(250_000, entries));

		expect(mock.sendMessage).toHaveBeenCalledTimes(1);
		expect(mock.appendEntry.mock.calls[0]![1]).toEqual({ tiers: [200_000], tokens: 250_000 });
	});

	it("session_compact 事件清空内存档位（D3 既有契约不回退）", () => {
		const mock = createMockPi();
		smartContextExtension(mock.pi);
		fireSessionStart(mock, makeCtx(0));
		settle(mock, makeCtx(250_000));
		expect(mock.sendMessage).toHaveBeenCalledTimes(1);

		mock.events.get("session_compact")!({ type: "session_compact" }, makeCtx(250_000));
		settle(mock, makeCtx(255_000));
		expect(mock.sendMessage).toHaveBeenCalledTimes(2);
	});
});

describe("D5: 模型切换通知改记 pending，下一次 prompt 开头复核后投递", () => {
	beforeEach(() => {
		activeConfig = structuredClone(TEST_CONFIG);
	});

	/** 触发 model_select。 */
	const fireModelSelect = (
		mock: MockPi,
		model: { provider: string; id: string; contextWindow?: number },
		previousModel: { provider: string; id: string; contextWindow?: number },
		tokens: number,
	): void => {
		mock.events.get("model_select")!({ type: "model_select", model, previousModel }, makeCtx(tokens));
	};

	it("跨越排除边界（切到 excludedModels 内模型）→ 记 pending，下一次 prompt 复核仍成立才投", () => {
		activeConfig.excludedModels = ["prov/small"];
		const mock = createMockPi();
		smartContextExtension(mock.pi);
		fireModelSelect(mock, { provider: "prov", id: "small" }, { provider: "prov", id: "big" }, 0);

		// 切换事件本身不投递（不再入 nextTurn 队列）
		expect(mock.sendUserMessage).not.toHaveBeenCalled();
		expect(mock.sendMessage).not.toHaveBeenCalled();

		// 下一次 prompt 开头：当前模型仍是触发时那个 → 投递（display:false，不进对话流）
		const switchCtx = {
			model: { provider: "prov", id: "small" },
			getContextUsage: () => ({ tokens: 0, contextWindow: 1_000_000 }),
			sessionManager: { getEntries: () => [], getSessionId: () => "s1" },
		} as unknown as ExtensionContext;
		const delivered = fireBeforeAgentStart(mock, switchCtx);
		expect(delivered).toMatchObject({
			customType: SMART_CONTEXT_NOTICE_CUSTOM_TYPE,
			display: false,
			details: { source: "model-switch" },
		});
		expect(String(delivered?.content)).toContain("当前不可用");
	});

	it("切换后又切回（投递时模型已不是触发时那个）→ 丢弃（那句话此刻是假的）", () => {
		activeConfig.excludedModels = ["prov/small"];
		const mock = createMockPi();
		smartContextExtension(mock.pi);
		fireModelSelect(mock, { provider: "prov", id: "small" }, { provider: "prov", id: "big" }, 0);
		// 投递时上下文里的模型已是 prov/big（期间切回）
		const backCtx = {
			model: { provider: "prov", id: "big" },
			getContextUsage: () => ({ tokens: 0, contextWindow: 1_000_000 }),
			sessionManager: { getEntries: () => [], getSessionId: () => "s1" },
		} as unknown as ExtensionContext;
		expect(fireBeforeAgentStart(mock, backCtx)).toBeUndefined();
	});

	it("同边界内切换（双方都未排除）且未触线 → 静默不投递", () => {
		const mock = createMockPi();
		smartContextExtension(mock.pi);
		fireModelSelect(
			mock,
			{ provider: "prov", id: "a", contextWindow: 1_000_000 },
			{ provider: "prov", id: "b", contextWindow: 1_000_000 },
			100,
		);

		expect(mock.sendMessage).not.toHaveBeenCalled();
	});

	it("切到更小窗口且 tokens 将触线 → 记 pending，投递时仍越触线才投", () => {
		const mock = createMockPi();
		smartContextExtension(mock.pi);
		// 旧窗口 1M → 新窗口 200K；触线 = 200K − pi 内建 reserve 16_384 = 183_616，tokens 190K 已过线
		fireModelSelect(
			mock,
			{ provider: "prov", id: "small", contextWindow: 200_000 },
			{ provider: "prov", id: "big", contextWindow: 1_000_000 },
			190_000,
		);
		expect(mock.sendMessage).not.toHaveBeenCalled();

		const downCtx = {
			model: { provider: "prov", id: "small" },
			getContextUsage: () => ({ tokens: 190_000, contextWindow: 200_000 }),
			sessionManager: { getEntries: () => [], getSessionId: () => "s1" },
		} as unknown as ExtensionContext;
		const delivered = fireBeforeAgentStart(mock, downCtx);
		expect(delivered).toMatchObject({
			customType: SMART_CONTEXT_NOTICE_CUSTOM_TYPE,
			display: false,
			details: { source: "model-downshift" },
		});
		expect(String(delivered?.content)).toContain("自动压缩触线");
	});

	it("downshift 投递时用量已回落到触线以下（期间压缩）→ 丢弃", () => {
		const mock = createMockPi();
		smartContextExtension(mock.pi);
		fireModelSelect(
			mock,
			{ provider: "prov", id: "small", contextWindow: 200_000 },
			{ provider: "prov", id: "big", contextWindow: 1_000_000 },
			190_000,
		);
		const afterCompactCtx = {
			model: { provider: "prov", id: "small" },
			getContextUsage: () => ({ tokens: 60_000, contextWindow: 200_000 }),
			sessionManager: { getEntries: () => [], getSessionId: () => "s1" },
		} as unknown as ExtensionContext;
		expect(fireBeforeAgentStart(mock, afterCompactCtx)).toBeUndefined();
	});
});

describe("D15: entries 读取异常降级（不阻断提醒链路）", () => {
	beforeEach(() => {
		loggerMock.debug.mockClear();
	});

	it("getEntries 抛错 → seed 降级为空集，提醒照常投递", () => {
		const mock = createMockPi();
		smartContextExtension(mock.pi);
		const brokenCtx = {
			model: { provider: "zai", id: "glm" },
			getContextUsage: () => ({ tokens: 250_000, contextWindow: 1_000_000 }),
			sessionManager: {
				getEntries: () => {
					throw new Error("boom");
				},
			},
		} as unknown as ExtensionContext;

		fireSessionStart(mock, brokenCtx);
		settle(mock, brokenCtx);

		expect(mock.sendMessage).toHaveBeenCalledTimes(1);
	});
});
