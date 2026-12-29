/**
 * hot-reload-quota-bundle.test.ts —— provider-aggregation 集成池合并产物（integration-merge
 * batch-small-b）。
 *
 * 共同被测业务模块：providers.json 配置文件的 watched 行为两半边——热重读/删除/停用/损坏
 * 隔离与 route 闭包端到端（index.ts 主图）+ quota-cache.json 种子消费接线（quota-cache-reader）。
 * 两文件 mock 并集为零 vi.mock（仅 vi.spyOn logger + mock pi/ctx 夹具）、时钟逐字同构
 * （同款 NOW fake timers 锚 + T1/T2/T3 mtime 序列）、mkdtemp 同前缀——helper 取 hot-reload 段
 * 为共享底座，quota 段仅保留其独有 helper（writeQuotaCache / quotaRouteRequest /
 * quotaRouteVia / setup，routeRequest→quotaRouteRequest、routeVia→quotaRouteVia 重命名，
 * 两段 route 请求目标路由 id 不同：route-a vs quota-route）。顶层正文按来源文件 describe
 * 纯前缀分节，it 层名零改动；两段原文件级 beforeEach/afterEach（mkdtemp + fake timers）
 * 合并为单一文件级钩子，每用例终态与原各文件独立运行逐项一致。
 *
 * 形态（TEST-STRATEGY 三档判据）：真实 fs 限 os.tmpdir() 白名单内 mkdtemp 自建自删；
 * 确定性同步化——mtime 用 utimesSync 显式错开（不依赖真实时钟精度），求值墙钟用 fake
 * timers 固定；pi 侧用 mock（无真子进程）。全同步无等待窗口。
 *
 * 来源：
 *   - src/__tests__/aggregation-hot-reload.test.ts（33 用例，skip 0）
 *   - src/__tests__/quota-wiring.test.ts（8 用例，skip 0）
 */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext, ExtensionVirtualModel, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, Message, Model } from "@earendil-works/pi-ai";
import { getProcessStartTimeSec } from "@zhushanwen/extension-protocol/background-task";
import { getQuotaWatchDir } from "@zhushanwen/extension-protocol/provider-store-paths";
import { getLogger } from "@zhushanwen/pi-ext-kit/logger";
import { AGGREGATION_PROVIDER_ID, AGGREGATION_QUOTA_FRESHNESS_MS, type AggregationTimeWindowTable } from "@taiji/shared";

import { writeWatchState } from "../../quota-watch/watch-store.ts";

import providerAggregationFactory from "../index.ts";

// ── fixture ──────────────────────────────────────────────────────────────────

/** 固定求值墙钟：2026-11-02（周一）10:00 本地时间（两来源同值，fake timers 锚点）。 */
const NOW = new Date(2026, 10, 2, 10, 0, 0)

/** 显式错开的 mtime 序列（确定性驱动 mtime 门，不依赖真实时钟精度）。 */
const [T1, T2, T3] = [1_000_001, 2_000_002, 3_000_003]

/** boolean[7][48] 时间窗表（涂 true 的 [day, slot] 格）。 */
function windowTable(cells: Array<[day: number, slot: number]>): AggregationTimeWindowTable {
	const table: AggregationTimeWindowTable = Array.from({ length: 7 }, () => Array.from({ length: 48 }, () => false as boolean))
	for (const [day, slot] of cells) table[day][slot] = true
	return table
}

/** 全 false 表（端点任何时刻都在窗外）。 */
const EMPTY_WINDOW = windowTable([])
/** 仅周一 10:00 格可用（NOW 所在格）。 */
const MONDAY_10_WINDOW = windowTable([[0, 20]])

const ROUTE_A = {
	id: "route-a",
	name: "Route A",
	modelId: "route-a",
	enabled: true,
	mode: "advanced",
	members: [
		{ id: "e1", providerId: "zhipu", modelId: "glm", type: "none" },
		{ id: "e2", providerId: "opencode-go", modelId: "zai-glm", type: "none" },
	],
	specials: [],
} as const

const ROUTE_B = {
	id: "route-b",
	name: "Route B",
	modelId: "route-b",
	enabled: true,
	mode: "advanced",
	members: [{ id: "e1", providerId: "zhipu", modelId: "glm", type: "none" }],
	specials: [],
} as const

/** 端点物理模型（contextWindow 故意不齐：zhipu 200k / opencode-go 128k——最小值断言）。 */
const PHYSICAL_MODELS: Array<{ provider: string, id: string, contextWindow: number }> = [
	{ provider: "zhipu", id: "glm", contextWindow: 200_000 },
	{ provider: "opencode-go", id: "zai-glm", contextWindow: 128_000 },
]

function createMockPi() {
	const registered = new Map<string, ExtensionVirtualModel>()
	const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => void | Promise<void>>>()
	const pi = {
		registerVirtualModel: vi.fn((model: ExtensionVirtualModel) => {
			registered.set(`${model.provider}/${model.id}`, model)
		}),
		unregisterVirtualModel: vi.fn((provider: string, id: string) => {
			registered.delete(`${provider}/${id}`)
		}),
		on: vi.fn((event: string, handler: (event: unknown, ctx: ExtensionContext) => void | Promise<void>) => {
			const list = handlers.get(event) ?? []
			list.push(handler)
			handlers.set(event, list)
		}),
		appendEntry: vi.fn(),
		registerCommand: vi.fn(),
		registerTool: vi.fn(),
		sendMessage: vi.fn(),
		getSettings: vi.fn(() => ({ retry: { enabled: true, maxRetries: 3, baseDelayMs: 2000 } })),
	}
	return { pi: pi as unknown as ExtensionAPI, registered, handlers, registerVirtualModel: pi.registerVirtualModel, unregisterVirtualModel: pi.unregisterVirtualModel }
}

function createMockCtx(): ExtensionContext {
	return {
		modelRegistry: {
			find: vi.fn((provider: string, modelId: string) =>
				PHYSICAL_MODELS.find(m => m.provider === provider && m.id === modelId) as unknown as Model | undefined),
		},
		sessionManager: {
			getSessionId: vi.fn(() => "hot-reload-bundle-session"),
		},
	} as unknown as ExtensionContext
}

function routeRequest(overrides?: Partial<ModelRouteRequest>): ModelRouteRequest {
	return {
		model: { provider: AGGREGATION_PROVIDER_ID, id: "route-a" } as unknown as Model,
		thinkingLevel: "off",
		reason: "user",
		messages: [],
		...overrides,
	}
}

// ── 装置 ─────────────────────────────────────────────────────────────────────

let tmpDir: string
let configPath: string
let quotaCachePath: string

beforeEach(() => {
	tmpDir = mkdtempSync(join(tmpdir(), "provider-aggregation-bundle-"))
	configPath = join(tmpDir, "providers.json")
	quotaCachePath = join(tmpDir, "quota-cache.json")
	vi.useFakeTimers({ now: NOW })
})

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
	rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function writeConfig(routes: ReadonlyArray<unknown>, mtimeMs: number): void {
	// providers.json 顶层形态：routes 键值 = { version, routes: [...] }（D2：外层键与内层
	// 集合字段同名）；其余顶层键（version/providers/scopedModels）本扩展不消费，fixture 不写。
	writeFileSync(configPath, JSON.stringify({ version: 1, routes: { version: 1, routes } }), "utf8")
	utimesSync(configPath, new Date(mtimeMs), new Date(mtimeMs))
}

function writeCorruptConfig(mtimeMs: number): void {
	writeFileSync(configPath, "this is not json {", "utf8")
	utimesSync(configPath, new Date(mtimeMs), new Date(mtimeMs))
}

async function runSessionStart(handlers: Map<string, Array<(event: unknown, ctx: ExtensionContext) => void | Promise<void>>>, ctx: ExtensionContext): Promise<void> {
	// pi 同事件多 handler 全执行（extensions/runner.js snapshotEventHandlers）；注册序即执行序
	const list = handlers.get("session_start") ?? []
	expect(list.length).toBeGreaterThan(0)
	for (const handler of list) await handler(undefined, ctx)
}

/** 求值 route-a 闭包（命中端点的物理模型 id + 档位 + router state；闭包 throw 时透传异常）。 */
function routeVia(registered: Map<string, ExtensionVirtualModel>, routeId: string, ctx: ExtensionContext, request?: ModelRouteRequest): { modelId: string, thinkingLevel: string, state: unknown } {
	const definition = registered.get(`${AGGREGATION_PROVIDER_ID}/${routeId}`)
	expect(definition).toBeDefined()
	const result = definition?.route(routeRequest(request), ctx)
	if (result instanceof Promise) throw new Error("route closure must be synchronous for this fixture")
	return { modelId: result.model.id, thinkingLevel: result.thinkingLevel, state: result.state }
}

// ======== 来源：aggregation-hot-reload.test.ts ========

// ── 工厂期注册与 session_start 对账 ──────────────────────────────────────────

describe("工厂期注册（D1 ①）", () => {
	it("配置全集注册为虚拟模型（含 enabled=false 条目——保持注册语义，D9 停用侧）；工厂期无目录不声明 contextWindow", () => {
		writeConfig([ROUTE_A, { ...ROUTE_B, enabled: false }], T1)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		expect(registered.size).toBe(2)
		expect(registered.has(`${AGGREGATION_PROVIDER_ID}/route-a`)).toBe(true)
		expect(registered.has(`${AGGREGATION_PROVIDER_ID}/route-b`)).toBe(true)
		const definition = registered.get(`${AGGREGATION_PROVIDER_ID}/route-a`)
		expect(definition?.name).toBe(ROUTE_A.name)
		expect(definition?.contextWindow).toBeUndefined()
	})

	it("thinkingLevels = 端点档位并集（D7 声明半边）；空并集省略字段", () => {
		writeConfig(
			[
				{
					...ROUTE_A,
					members: [
						{ id: "e1", providerId: "zhipu", modelId: "glm", type: "none", levels: { off: "x", low: "y" } },
						{ id: "e2", providerId: "opencode-go", modelId: "zai-glm", type: "none", levels: { medium: "z" } },
					],
				},
			],
			T1,
		)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		expect(registered.get(`${AGGREGATION_PROVIDER_ID}/route-a`)?.thinkingLevels).toEqual(["off", "low", "medium"])
	})

	it("零配置环境零注册（V8：无 routes 域 = 空集 = 零行为），session_start 正常完成", async () => {
		const { pi, registered, handlers } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		expect(registered.size).toBe(0)
		await expect(runSessionStart(handlers, createMockCtx())).resolves.toBeUndefined()
		expect(registered.size).toBe(0)
	})
})

describe("session_start 对账（D1 ②）", () => {
	it("为全部已注册条目补齐 contextWindow = 各端点 contextWindow 最小值（D7/D4 ⑤）", async () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered, handlers } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		await runSessionStart(handlers, createMockCtx())
		expect(registered.get(`${AGGREGATION_PROVIDER_ID}/route-a`)?.contextWindow).toBe(128_000)
	})

	it("覆盖工厂期之后的新增条目（新 id 在会话加载窗口补注册——D1 ③「下次会话加载可用」后半边）", async () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered, handlers } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		writeConfig([ROUTE_A, ROUTE_B], T2)
		await runSessionStart(handlers, createMockCtx())
		expect(registered.has(`${AGGREGATION_PROVIDER_ID}/route-b`)).toBe(true)
	})
})

// ── mtime 门与求值前重读（RL4 核心断言） ─────────────────────────────────────

describe("route 求值前 mtime 重读（D1 ③）", () => {
	it("mtime 未变化不重读不重注册（无定时器形态：重读只由求值时机驱动）", () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered, registerVirtualModel } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		const callsAfterFactory = registerVirtualModel.mock.calls.length
		routeVia(registered, "route-a", createMockCtx())
		routeVia(registered, "route-a", createMockCtx())
		expect(registerVirtualModel.mock.calls.length).toBe(callsAfterFactory)
	})

	it("同 id 编辑幂等替换：mtime 变化触发重注册，运行中会话下一请求按新定义求值（V5 单测半边）", () => {
		writeConfig(
			[
				{
					...ROUTE_A,
					members: [
						// v1：端点 e1 周一 10:00 可用 → 命中 zhipu/glm
						{ id: "e1", providerId: "zhipu", modelId: "glm", type: "window", window: MONDAY_10_WINDOW },
						{ id: "e2", providerId: "opencode-go", modelId: "zai-glm", type: "none" },
					],
				},
			],
			T1,
		)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		const ctx = createMockCtx()
		expect(routeVia(registered, "route-a", ctx).modelId).toBe("glm")

		// v2 编辑：e1 时间窗涂空（周一 10:00 不可用）→ 命中兜底端点 e2
		writeConfig(
			[
				{
					...ROUTE_A,
					members: [
						{ id: "e1", providerId: "zhipu", modelId: "glm", type: "window", window: EMPTY_WINDOW },
						{ id: "e2", providerId: "opencode-go", modelId: "zai-glm", type: "none" },
					],
				},
			],
			T2,
		)
		expect(routeVia(registered, "route-a", ctx).modelId).toBe("zai-glm")
		expect(registered.size).toBe(1) // 幂等替换：仍是同一条目
	})

	it("求值前重读不新增注册：运行中新建的路由 id 被忽略（D1 ③），session_start 后可用（RL8 单测半边）", async () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered, handlers } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		writeConfig([ROUTE_A, ROUTE_B], T2)
		routeVia(registered, "route-a", createMockCtx()) // 触发求值前重读
		expect(registered.has(`${AGGREGATION_PROVIDER_ID}/route-b`)).toBe(false)
		await runSessionStart(handlers, createMockCtx())
		expect(registered.has(`${AGGREGATION_PROVIDER_ID}/route-b`)).toBe(true)
	})

	it("全部端点窗外 → 闭包 throw no-candidate：逐端点列明落选原因与恢复指引", () => {
		writeConfig(
			[
				{
					...ROUTE_A,
					members: [
						{ id: "e1", providerId: "zhipu", modelId: "glm", type: "window", window: EMPTY_WINDOW },
						{ id: "e2", providerId: "opencode-go", modelId: "zai-glm", type: "window", window: EMPTY_WINDOW },
					],
				},
			],
			T1,
		)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		expect(() => routeVia(registered, "route-a", createMockCtx())).toThrow(/无可用端点/)
		expect(() => routeVia(registered, "route-a", createMockCtx())).toThrow(/时间窗外/)
	})
})

// ── 闭包失败态（D9/AX5——不静默回落） ───────────────────────────────────────

describe("删除 = 保持注册 + 闭包显式失败（D9 删除侧 / AS22）", () => {
	it("条目消失：不调 unregisterVirtualModel，闭包 throw「已删除」带恢复指引", () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered, unregisterVirtualModel } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		writeConfig([], T2)
		const ctx = createMockCtx()
		expect(() => routeVia(registered, "route-a", ctx)).toThrow(/已删除/)
		expect(unregisterVirtualModel).not.toHaveBeenCalled()
		expect(registered.has(`${AGGREGATION_PROVIDER_ID}/route-a`)).toBe(true)
	})

	it("同一 id 重新创建：下次求值前重读以新定义幂等替换，无需换模型即恢复（D1 ③）", () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		writeConfig([], T2)
		const ctx = createMockCtx()
		expect(() => routeVia(registered, "route-a", ctx)).toThrow(/已删除/)
		writeConfig(
			[{ ...ROUTE_A, members: [{ id: "e1", providerId: "zhipu", modelId: "glm-5-3", type: "none" }] }],
			T3,
		)
		// 目录里补新端点模型（重建后的定义引用不同模型 id——验证「新定义」生效而非旧缓存）
		const rebuiltCtx = {
			modelRegistry: {
				find: vi.fn((provider: string, modelId: string) =>
					modelId === "glm-5-3" ? ({ provider, id: modelId, contextWindow: 100_000 }) as unknown as Model : undefined),
			},
			sessionManager: { getSessionId: () => "hot-reload-bundle-session" },
		} as unknown as ExtensionContext
		expect(routeVia(registered, "route-a", rebuiltCtx).modelId).toBe("glm-5-3")
	})

	it("文件消失（absent）= 全部已注册条目标记删除态，保持注册", () => {
		writeConfig([ROUTE_A, ROUTE_B], T1)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		rmSync(configPath)
		const ctx = createMockCtx()
		expect(() => routeVia(registered, "route-a", ctx)).toThrow(/已删除/)
		expect(() => routeVia(registered, "route-b", ctx)).toThrow(/已删除/)
		expect(registered.size).toBe(2)
	})
})

describe("停用 = 保持注册 + 闭包显式失败（D9 停用侧）", () => {
	it("enabled 翻转为 false：保持注册，闭包 throw「已停用」；重新启用后闭包恢复", () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		const ctx = createMockCtx()
		writeConfig([{ ...ROUTE_A, enabled: false }], T2)
		expect(() => routeVia(registered, "route-a", ctx)).toThrow(/已停用/)
		expect(registered.has(`${AGGREGATION_PROVIDER_ID}/route-a`)).toBe(true)
		writeConfig([ROUTE_A], T3)
		expect(routeVia(registered, "route-a", ctx).modelId).toBe("glm")
	})
})

// ── 损坏隔离（RL4：损坏呈报 + 扩展保持旧注册继续路由） ──────────────────────

describe("配置损坏 = 保持旧注册继续路由", () => {
	it("corrupt：warn 呈报，闭包按上一有效定义求值不失败", () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		const warnSpy = vi.spyOn(getLogger("provider-aggregation"), "warn")
		writeCorruptConfig(T2)
		const ctx = createMockCtx()
		expect(routeVia(registered, "route-a", ctx).modelId).toBe("glm")
		expect(warnSpy).toHaveBeenCalled()
		expect(warnSpy.mock.calls[0]?.[0]).toContain("corrupt")
	})

	it("损坏期间的注册集不随损坏内容漂移（保持旧注册），文件修复后重读恢复", () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		writeCorruptConfig(T2)
		writeConfig([ROUTE_B], T3) // 修复（route-a 被删、route-b 新增）
		const ctx = createMockCtx()
		expect(() => routeVia(registered, "route-a", ctx)).toThrow(/已删除/) // 修复版里无 route-a
		expect(registered.has(`${AGGREGATION_PROVIDER_ID}/route-b`)).toBe(false) // 新增 id 不在求值前路径注册
	})
})

// ── stat 故障 = 保持旧注册继续路由（RL4 读失败族：非 ENOENT stat 故障不入 absent 删除态） ──

describe("stat 故障 = 保持旧注册继续路由", () => {
	it("非 ENOENT stat 故障（自指 symlink → ELOOP）：warn 呈报，闭包按上一有效定义求值，不标删除态；故障持续不重复 warn", () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		const warnSpy = vi.spyOn(getLogger("provider-aggregation"), "warn")
		// 「存在但 stat 失败」的最小确定性构造：configPath 替换为自指 symlink，statSync 抛 ELOOP（非 ENOENT）
		rmSync(configPath)
		symlinkSync(configPath, configPath)
		const ctx = createMockCtx()
		expect(routeVia(registered, "route-a", ctx).modelId).toBe("glm") // 保持旧注册继续路由
		expect(routeVia(registered, "route-a", ctx).modelId).toBe("glm") // 第二次求值：签名 sentinel 去重不重复消费
		expect(warnSpy).toHaveBeenCalledTimes(1)
		expect(warnSpy.mock.calls[0]?.[0]).toContain("stat failed")
	})

	it("stat 恢复后下次求值重读收敛（sentinel 与 mtime 签名必然不同）：按恢复后的新定义路由", () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		rmSync(configPath)
		symlinkSync(configPath, configPath)
		const ctx = createMockCtx()
		expect(routeVia(registered, "route-a", ctx).modelId).toBe("glm")
		unlinkSync(configPath) // stat 故障解除（unlink 不追随 symlink）
		writeConfig(
			[
				{
					...ROUTE_A,
					members: [
						{ id: "e1", providerId: "zhipu", modelId: "glm", type: "window", window: EMPTY_WINDOW },
						{ id: "e2", providerId: "opencode-go", modelId: "zai-glm", type: "none" },
					],
				},
			],
			T3,
		)
		expect(routeVia(registered, "route-a", ctx).modelId).toBe("zai-glm") // 新定义已消费（e1 窗外 → 兜底 e2）
	})
})

// ── route 闭包端到端（物理模型解析 + D7 档位映射 + D6 修订 retry 透传与 failover） ──

describe("route 闭包端到端", () => {
	it("命中端点返回物理模型对象（ctx.modelRegistry.find 解析；AX2：虚拟条目永不出站）", () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		const ctx = createMockCtx()
		const result = routeVia(registered, "route-a", ctx)
		expect(result.modelId).toBe("glm") // 第一个端点无条件命中
		expect(findSpyCalls(ctx)).toContainEqual(["zhipu", "glm"])
	})

	it("D7 档位向上取：所选档端点不支持 → 映射到端点最近支持档（请求层输出）", () => {
		writeConfig(
			[
				{
					...ROUTE_A,
					members: [
						{ id: "e1", providerId: "zhipu", modelId: "glm", type: "none", levels: { medium: "x", high: "y" } },
					],
				},
			],
			T1,
		)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		const ctx = createMockCtx()
		// 用户选 off（pi 缺省/目录声明）而端点最低支持 medium → 落 medium
		expect(routeVia(registered, "route-a", ctx, { thinkingLevel: "off" }).thinkingLevel).toBe("medium")
		// 用户选 low → 向上取 medium
		expect(routeVia(registered, "route-a", ctx, { thinkingLevel: "low" }).thinkingLevel).toBe("medium")
		// 用户选 max（高于端点全部支持档）→ 端点最高 high
		expect(routeVia(registered, "route-a", ctx, { thinkingLevel: "max" }).thinkingLevel).toBe("high")
	})

	it("D6 修订 retry 透传端到端：reason=retry 且 failed 指向第一端点 → 原样返回该端点（不复查条件）", () => {
		writeConfig(
			[
				{
					...ROUTE_A,
					// e1 窗外：透传不复查条件——重试归属在途请求的延续（直连模型同型）
					members: [
						{ id: "e1", providerId: "zhipu", modelId: "glm", type: "window", window: EMPTY_WINDOW },
						{ id: "e2", providerId: "opencode-go", modelId: "zai-glm", type: "none" },
					],
				},
			],
			T1,
		)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		const ctx = createMockCtx()
		const failedMessage = { stopReason: "error", errorMessage: "524 origin timeout" } as unknown as AssistantMessage
		const result = routeVia(registered, "route-a", ctx, {
			reason: "retry",
			failed: {
				model: { provider: "zhipu", id: "glm" } as unknown as Model,
				thinkingLevel: "off",
				message: failedMessage,
			},
		})
		expect(result.modelId).toBe("glm") // 窗外端点仍被透传命中（不换端点、不复查条件）
	})

	it("D6 修订 failover 端到端：链内计数达到 maxRetries 后终局失败 → burnt 并换候选端点", async () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		const ctx = createMockCtx()
		const failedMessage = { stopReason: "error", errorMessage: "524 origin timeout" } as unknown as AssistantMessage
		const failedGlm = {
			model: { provider: "zhipu", id: "glm" } as unknown as Model,
			thinkingLevel: "off",
			message: failedMessage,
		}
		// pi 重试预算 3 次：retry 求值透传 glm 并各计一次失败（maxRetries=3 来自 mock getSettings）
		for (let i = 0; i < 3; i++) {
			expect(routeVia(registered, "route-a", ctx, { reason: "retry", failed: failedGlm }).modelId).toBe("glm")
		}
		// 终局失败后的下一轮求值：messages 带 glm 的终局 error → 预算用尽 → burnt → 换 zai-glm
		const afterFailure = routeVia(registered, "route-a", ctx, {
			reason: "user",
			messages: [{ role: "assistant", provider: "zhipu", model: "glm", stopReason: "error" } as unknown as Message],
		})
		expect(afterFailure.modelId).toBe("zai-glm")
		expect(afterFailure.state).toEqual({ burnt: ["zhipu/glm"] })
		// burnt 经 router state 回传：无观察消息也保持避让
		const nextTurn = routeVia(registered, "route-a", ctx, {
			reason: "user",
			state: afterFailure.state,
		})
		expect(nextTurn.modelId).toBe("zai-glm")
		expect(nextTurn.state).toBeUndefined() // 无变化不落 state 条目
	})

	it("D6 修订 fail-fast 不换端点端到端：终局 error 但无链内计数（pi 没重试）→ 仍选原端点", () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		const ctx = createMockCtx()
		const result = routeVia(registered, "route-a", ctx, {
			reason: "user",
			messages: [{ role: "assistant", provider: "zhipu", model: "glm", stopReason: "error" } as unknown as Message],
		})
		expect(result.modelId).toBe("glm") // 账户类 fail-fast：主端点错误持续可见，不向候选漂移
		expect(result.state).toBeUndefined()
	})

	it("D6 修订 retry 停用端到端：settings.retry.enabled=false → 预算读 0 → 终局 error 即 burnt failover（题面 §3.6 行为后果）", () => {
		writeConfig([ROUTE_A], T1)
		const base = createMockPi()
		const pi = {
			...base.pi,
			getSettings: vi.fn(() => ({ retry: { enabled: false, maxRetries: 3, baseDelayMs: 2000 } })),
		} as unknown as ExtensionAPI
		// mock 的 registerVirtualModel 仍写回 base.registered（展开复制的是同一函数引用）
		providerAggregationFactory(pi, { configPath })
		const ctx = createMockCtx()
		const result = routeVia(base.registered, "route-a", ctx, {
			reason: "user",
			messages: [{ role: "assistant", provider: "zhipu", model: "glm", stopReason: "error" } as unknown as Message],
		})
		expect(result.modelId).toBe("zai-glm") // 停用 = 零次重试：首败即超预算 → burnt → failover
		expect(result.state).toEqual({ burnt: ["zhipu/glm"] })
	})

	it("retry 但 failed 端点已不在配置（链中路过配置被改）→ 落正常选择", () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		const ctx = createMockCtx()
		const result = routeVia(registered, "route-a", ctx, {
			reason: "retry",
			failed: {
				model: { provider: "zhipu", id: "removed-model" } as unknown as Model,
				thinkingLevel: "off",
				message: { stopReason: "error" } as unknown as AssistantMessage,
			},
		})
		expect(result.modelId).toBe("glm") // 正常选择：配置序首个候选
	})

	it("候选端点全部不可解析（悬空端点）→ 闭包显式失败，错误列明端点与恢复指引（AX5 运行时半边）", () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		const emptyCtx = {
			modelRegistry: { find: vi.fn(() => undefined) },
			sessionManager: { getSessionId: () => "hot-reload-bundle-session" },
		} as unknown as ExtensionContext
		expect(() => routeVia(registered, "route-a", emptyCtx)).toThrow(/不在当前模型目录/)
	})

	it("retry 透传边界：failed 端点在配置内但目录不可解析（链中路过 provider 被删）→ 落正常选择", () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		const partialCtx = {
			// zhipu/glm 已不在目录（provider 被删）；opencode-go/zai-glm 仍在
			modelRegistry: { find: vi.fn((provider: string, modelId: string) =>
				(provider === "opencode-go" && modelId === "zai-glm"
					? PHYSICAL_MODELS.find(m => m.provider === provider && m.id === modelId)
					: undefined) as unknown as Model) },
			sessionManager: { getSessionId: () => "hot-reload-bundle-session" },
		} as unknown as ExtensionContext
		const result = routeVia(registered, "route-a", partialCtx, {
			reason: "retry",
			failed: {
				model: { provider: "zhipu", id: "glm" } as unknown as Model,
				thinkingLevel: "off",
				message: { stopReason: "error" } as unknown as AssistantMessage,
			},
		})
		expect(result.modelId).toBe("zai-glm") // 透传目标不可解析 → 正常选择落到下一个候选
	})

	it("预算读取边界：retry.enabled=true 且 maxRetries=0（显式零容限）→ 终局 error 即 burnt", () => {
		writeConfig([ROUTE_A], T1)
		const base = createMockPi()
		const pi = {
			...base.pi,
			getSettings: vi.fn(() => ({ retry: { enabled: true, maxRetries: 0, baseDelayMs: 2000 } })),
		} as unknown as ExtensionAPI
		providerAggregationFactory(pi, { configPath })
		const ctx = createMockCtx()
		const result = routeVia(base.registered, "route-a", ctx, {
			reason: "user",
			messages: [{ role: "assistant", provider: "zhipu", model: "glm", stopReason: "error" } as unknown as Message],
		})
		expect(result.modelId).toBe("zai-glm")
		expect(result.state).toEqual({ burnt: ["zhipu/glm"] })
	})

	// ── 修剪修复（P2）：retry 落到正常选择时，被消耗的重试预算记在被选中端点头上 ──────

	it("修剪修复 P2：失败端点已不在配置（链中改配置）→ 正常选择接替的那次重试也计数，预算不漏记", () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		const ctx = createMockCtx()
		const failedRemoved = {
			model: { provider: "zhipu", id: "removed-model" } as unknown as Model,
			thinkingLevel: "off",
			message: { stopReason: "error" } as unknown as AssistantMessage,
		}
		// 链中配置把 m1 改指向别的模型：第一次 retry 的 failed 不在配置 → 落正常选择（选中 glm）
		expect(routeVia(registered, "route-a", ctx, { reason: "retry", failed: failedRemoved }).modelId).toBe("glm")
		// 后续两次 retry 走透传（failed = glm ∈ 配置）——合计 3 次链内计数
		const failedGlm = {
			model: { provider: "zhipu", id: "glm" } as unknown as Model,
			thinkingLevel: "off",
			message: { stopReason: "error" } as unknown as AssistantMessage,
		}
		expect(routeVia(registered, "route-a", ctx, { reason: "retry", failed: failedGlm }).modelId).toBe("glm")
		expect(routeVia(registered, "route-a", ctx, { reason: "retry", failed: failedGlm }).modelId).toBe("glm")
		// 终局失败后的下一轮：计数 3 ≥ maxRetries 3 → burnt failover（修复前漏记首次 → 计数 2 → 误判 fail-fast）
		const afterFailure = routeVia(registered, "route-a", ctx, {
			reason: "user",
			messages: [{ role: "assistant", provider: "zhipu", model: "glm", stopReason: "error" } as unknown as Message],
		})
		expect(afterFailure.modelId).toBe("zai-glm")
		expect(afterFailure.state).toEqual({ burnt: ["zhipu/glm"] })
	})

	// ── 修剪修复（P4）：state 写回裁剪到当前配置成员（手改/fork 注入的 ref 不放大携带） ──

	it("修剪修复 P4：写回前 burnt 裁剪到配置成员——非配置 ref 不随 burn 写回放大携带", () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		const ctx = createMockCtx()
		// 入参 state 含手改注入的非配置 ref（ghost/evil）与合法 ref
		const result = routeVia(registered, "route-a", ctx, {
			reason: "user",
			state: { burnt: ["ghost/evil", "zhipu/glm"] },
			messages: [{ role: "assistant", provider: "zhipu", model: "glm", stopReason: "error" } as unknown as Message],
		})
		// burn 已发生（入参即 burnt）→ 集合变化来自 ghost 裁剪 → 写回只含配置成员
		expect(result.modelId).toBe("zai-glm")
		expect(result.state).toEqual({ burnt: ["zhipu/glm"] })
	})

	it("修剪修复 P4（无裁剪不写盘）：入参 state 全为配置成员且无 burn 变化 → 不落 state", () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		const ctx = createMockCtx()
		const result = routeVia(registered, "route-a", ctx, {
			reason: "user",
			state: { burnt: ["zhipu/glm"] },
		})
		expect(result.modelId).toBe("zai-glm") // 软避让仍生效
		expect(result.state).toBeUndefined() // 无变化——引用纪律守住，不刷条目
	})
})

// ── failures 闭包计数收口（D6 修订：删除态 + session 维度，生命周期 = 活跃重试链） ──

describe("链内失败计数（failures）删除态与 session 维度收口", () => {
	/** 三次 retry 透传把指定路由的 glm 链内计数推到 3（= maxRetries，mock getSettings 缺省）。 */
	function burnChainCounts(registered: Map<string, ExtensionVirtualModel>, ctx: ExtensionContext, routeId: string): void {
		const failedGlm = {
			model: { provider: "zhipu", id: "glm" } as unknown as Model,
			thinkingLevel: "off",
			message: { stopReason: "error", errorMessage: "524 origin timeout" } as unknown as AssistantMessage,
		}
		for (let i = 0; i < 3; i++) {
			expect(routeVia(registered, routeId, ctx, { reason: "retry", failed: failedGlm }).modelId).toBe("glm")
		}
	}

	/** 账户类 fail-fast 终局 error（pi 不重试、本链零计数）——探针：是否被残留计数误判「预算用尽」。 */
	function failFastTurn(): ModelRouteRequest {
		return {
			reason: "user",
			messages: [{ role: "assistant", provider: "zhipu", model: "glm", stopReason: "error" } as unknown as Message],
		}
	}

	it("路由删除（条目从配置消失）：残留计数随删除态退役——同 id 重建后 fail-fast 不误判 burnt", () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		const ctx = createMockCtx()
		burnChainCounts(registered, ctx, "route-a") // 链内计数 3（= maxRetries）
		writeConfig([], T2) // 路由删除
		expect(() => routeVia(registered, "route-a", ctx)).toThrow(/已删除/) // 求值前重读标记删除态（收口点）
		writeConfig([ROUTE_A], T3) // 同 id 重建
		const result = routeVia(registered, "route-a", ctx, failFastTurn())
		expect(result.modelId).toBe("glm") // 无残留计数 → fail-fast 分界：仍选主端点，不向候选漂移
		expect(result.state).toBeUndefined() // 未被误 burnt（修复前：计数 3 残留 → 误判 burnt + failover）
	})

	it("配置文件消失（absent）：全部计数随删除态退役——配置恢复后 fail-fast 不误判 burnt", () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		const ctx = createMockCtx()
		burnChainCounts(registered, ctx, "route-a")
		rmSync(configPath) // absent
		expect(() => routeVia(registered, "route-a", ctx)).toThrow(/已删除/) // 全集 vanished（收口点）
		writeConfig([ROUTE_A], T2) // 配置恢复
		const result = routeVia(registered, "route-a", ctx, failFastTurn())
		expect(result.modelId).toBe("glm")
		expect(result.state).toBeUndefined()
	})

	it("session_start 对账：跨 session 残留计数整表清零——新会话 fail-fast 不误判 burnt", async () => {
		writeConfig([ROUTE_A], T1)
		const { pi, registered, handlers } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		const ctx = createMockCtx()
		burnChainCounts(registered, ctx, "route-a") // 上一会话留下计数 3
		await runSessionStart(handlers, createMockCtx()) // 新 session 对账（收口点）
		const result = routeVia(registered, "route-a", ctx, failFastTurn())
		expect(result.modelId).toBe("glm") // 新会话无活链：账户类 fail-fast 不被旧计数判成「预算用尽」
		expect(result.state).toBeUndefined()
	})

	it("删除态收口只清被删路由的计数：同配置内其他路由的活链计数不受影响（选择性回归）", () => {
		writeConfig([ROUTE_A, ROUTE_B], T1)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath })
		const ctx = createMockCtx()
		burnChainCounts(registered, ctx, "route-a")
		burnChainCounts(registered, ctx, "route-b") // route-b 单端点 glm，同样计数 3
		writeConfig([ROUTE_B], T2) // 只删 route-a
		expect(() => routeVia(registered, "route-a", ctx)).toThrow(/已删除/)
		writeConfig([ROUTE_A, ROUTE_B], T3) // route-a 重建（其计数已随删除态退役）
		const routeAResult = routeVia(registered, "route-a", ctx, failFastTurn())
		expect(routeAResult.modelId).toBe("glm") // route-a 计数已退役 → fail-fast 不 burnt
		expect(routeAResult.state).toBeUndefined()
		const routeBResult = routeVia(registered, "route-b", ctx, failFastTurn())
		expect(routeBResult.state).toEqual({ burnt: ["zhipu/glm"] }) // route-b 计数仍在 → 预算用尽 → burnt（单候选重探）
		expect(routeBResult.modelId).toBe("glm")
	})
})

/** 取 mock ctx 里 modelRegistry.find 的全部调用参数（物理模型解析轨迹断言用）。 */
function findSpyCalls(ctx: ExtensionContext): Array<[string, string]> {
	return (ctx.modelRegistry.find as ReturnType<typeof vi.fn>).mock.calls as Array<[string, string]>
}

// ======== 来源：quota-wiring.test.ts ========

const PROVIDER = "zhipu"

const ROUTE = {
	id: "quota-route",
	name: "Quota Route",
	modelId: "quota-route",
	enabled: true,
	mode: "advanced",
	members: [
		{ id: "ep-a", providerId: PROVIDER, modelId: "glm", type: "quota", quota: { thresholdPercent: 80 } },
		{ id: "ep-b", providerId: "opencode-go", modelId: "zai-glm", type: "none" },
	],
	specials: [],
} as const

/** quota-cache.json 种子形态（与 runtime QuotaCache 磁盘形态一致——quota-cache-reader.ts 镜像）。 */
function quotaSeed(percent: number, lastFetchAt: number, resetSecs: Array<number | null> = [null, null, null]): string {
	return JSON.stringify({
		providers: {
			[PROVIDER]: {
				data: { label: "seed", wins: resetSecs.map(resetSec => ({ pct: percent, resetSec })) },
				lastFetchAt,
			},
		},
	})
}

function writeQuotaCache(content: string, mtimeMs: number): void {
	writeFileSync(quotaCachePath, content, "utf8")
	utimesSync(quotaCachePath, new Date(mtimeMs), new Date(mtimeMs))
}

/** 求值 route 闭包（命中端点的物理模型 id）。 */
function quotaRouteVia(registered: Map<string, ExtensionVirtualModel>, ctx: ExtensionContext): string {
	const definition = registered.get(`${AGGREGATION_PROVIDER_ID}/${ROUTE.id}`)
	expect(definition).toBeDefined()
	const result = definition?.route(quotaRouteRequest(), ctx)
	if (result instanceof Promise) throw new Error("route closure must be synchronous for this fixture")
	return result.model.id
}

/** quota 段 route 请求（目标路由 = ROUTE.id；与 hot-reload 段 routeRequest 的默认 route-a 不同）。 */
function quotaRouteRequest(): ModelRouteRequest {
	return {
		model: { provider: AGGREGATION_PROVIDER_ID, id: ROUTE.id } as unknown as Model,
		thinkingLevel: "off",
		reason: "user",
		messages: [],
	}
}

/** 装配扩展（config routes + quotaCachePath 注入）。 */
function setup(): Map<string, ExtensionVirtualModel> {
	writeConfig([ROUTE], T1)
	const { pi, registered } = createMockPi()
	providerAggregationFactory(pi, { configPath, quotaCachePath })
	return registered
}

// ── /quota-wait 命令接线（factory 装配 → handler → emitReceipt notify 通道） ──

describe("/quota-wait 命令接线", () => {
	function commandHandler(): { handler: (args: string, ctx: unknown) => Promise<void>, notify: ReturnType<typeof vi.fn> } {
		writeConfig([ROUTE], T1)
		const { pi } = createMockPi()
		providerAggregationFactory(pi, { configPath, quotaCachePath })
		const calls = (pi as unknown as { registerCommand: ReturnType<typeof vi.fn> }).registerCommand.mock.calls as Array<[string, { handler: (args: string, ctx: unknown) => Promise<void> }]>
		const def = calls.find(([name]) => name === "quota-wait")
		expect(def).toBeDefined()
		const notify = vi.fn()
		return { handler: def![1].handler, notify }
	}

	it("参数解析失败 → parse 回执经 notify 透传（rpc 通道），不进 arm", async () => {
		const { handler, notify } = commandHandler()
		const ctx = { mode: "rpc", ui: { notify }, sessionManager: { getSessionId: () => "cmd-sess" } }
		await handler("prov-a not-a-time", ctx)
		expect(notify).toHaveBeenCalledTimes(1)
		expect(String(notify.mock.calls[0]?.[0])).toContain("截止时刻无法识别")
	})

	it("stop 子命令 → service.stop absent 收尾回执经 notify 透传", async () => {
		const { handler, notify } = commandHandler()
		const ctx = { mode: "rpc", ui: { notify }, sessionManager: { getSessionId: () => "cmd-sess" } }
		await handler("stop", ctx)
		expect(notify).toHaveBeenCalledTimes(1)
		expect(String(notify.mock.calls[0]?.[0])).toContain("没有在运行的守望")
	})

	it("agent_settled / input 挂点 → watchService.reconcile settle-edge（对账异常不阻断回合收尾）", async () => {
		writeConfig([ROUTE], T1)
		const { pi, handlers } = createMockPi()
		providerAggregationFactory(pi, { configPath, quotaCachePath })
		const ctx = { sessionManager: { getSessionId: () => "settle-sess" } } as unknown as ExtensionContext
		// 干净目录对账：无状态文件 → plan skip，resolve 正常完成不抛
		await expect((handlers.get("agent_settled") ?? [])[0]?.(undefined, ctx)).resolves.toBeUndefined()
		await expect((handlers.get("input") ?? [])[0]?.(undefined, ctx)).resolves.toBeUndefined()
	})

	it("provider id 形态不合法 → 文法回执经 notify 透传（rpc 通道）", async () => {
		const { handler, notify } = commandHandler()
		const ctx = { mode: "rpc", ui: { notify }, sessionManager: { getSessionId: () => "cmd-sess" } }
		await handler("bad_provider_id! +8s", ctx)
		expect(notify).toHaveBeenCalledTimes(1)
		expect(String(notify.mock.calls[0]?.[0])).toContain("provider id 形态不合法")
	})

	it("arm 执行抛错（ctx 缺 sessionManager）→ catch 兜底经 notify 透传错误文本", async () => {
		const { handler, notify } = commandHandler()
		// mode rpc 且 ctx 无 sessionManager：service.arm 读 sessionId 抛 TypeError → catch 分支
		const ctx = { mode: "rpc", ui: { notify } }
		await handler("prov-a +300d", ctx)
		expect(notify).toHaveBeenCalledTimes(1)
		expect(String(notify.mock.calls[0]?.[0])).toContain("getSessionId")
	})
})

// ── 接线断言 ─────────────────────────────────────────────────────────────────

describe("额度快照接线（D3/SC5 M2）", () => {
	it("新鲜种子（pct=20 即剩余 80）+ 阈值 80 → 剩余换算 ≥ threshold 判满足，命中额度端点（矩阵行 4）", () => {
		const registered = setup()
		writeQuotaCache(quotaSeed(20, NOW.getTime() - 1_000), T1)
		expect(quotaRouteVia(registered, createMockCtx())).toBe("glm")
	})

	it("剩余 80 < 阈值 100 → 额度端点落选切换兜底端点（矩阵行 5，V3 恒耗尽技巧单测半边）", () => {
		const registered = setup()
		writeQuotaCache(quotaSeed(20, NOW.getTime() - 1_000), T1)
		const ctx = createMockCtx()
		expect(quotaRouteVia(registered, ctx)).toBe("glm")
		// 编辑阈值 100（mtime 错开）：下一请求按新定义求值 → 剩余 80 < 100 落选 → 兜底 ep-b
		writeConfig([{ ...ROUTE, members: [{ id: "ep-a", providerId: PROVIDER, modelId: "glm", type: "quota", quota: { thresholdPercent: 100 } }, { id: "ep-b", providerId: "opencode-go", modelId: "zai-glm", type: "none" }] }], T2)
		expect(quotaRouteVia(registered, ctx)).toBe("zai-glm")
	})

	it("数据不新鲜（超 AGGREGATION_QUOTA_FRESHNESS_MS）→ 快照不含该 provider → fail-open 命中（矩阵行 6）", () => {
		const registered = setup()
		writeQuotaCache(quotaSeed(90, NOW.getTime() - AGGREGATION_QUOTA_FRESHNESS_MS - 1), T1)
		// 已用 90 → 剩余 10 < 阈值 80（若数据新鲜会落选），但数据过期判未知 → 该端点不因额度落选
		expect(quotaRouteVia(registered, createMockCtx())).toBe("glm")
	})

	it("resetSec 跨窗（重置点已过）→ 快照判未知 → fail-open 命中（RL3 联合判定）", () => {
		const registered = setup()
		// lastFetchAt 60s 前（仍在 600s 新鲜窗内），resetSec=30 → 重置点（取数后 30s）已过
		// → 快照描述已结束周期的余量 → 判未知（pct=90 若新鲜会按剩余 10 < 80 落选）
		writeQuotaCache(quotaSeed(90, NOW.getTime() - 60_000, [30, null, null]), T1)
		expect(quotaRouteVia(registered, createMockCtx())).toBe("glm")
	})

	it("文件缺失 → 快照空 → fail-open 命中（fail-open 语义保持）", () => {
		const registered = setup()
		expect(quotaRouteVia(registered, createMockCtx())).toBe("glm")
	})

	it("文件损坏（非 JSON）→ 快照空 fail-open + warn 呈报一次（签名消费不重复报）", () => {
		const registered = setup()
		const warnSpy = vi.spyOn(getLogger("provider-aggregation"), "warn")
		writeQuotaCache("this is not json {", T1)
		const ctx = createMockCtx()
		expect(quotaRouteVia(registered, ctx)).toBe("glm")
		expect(quotaRouteVia(registered, ctx)).toBe("glm")
		const quotaWarns = warnSpy.mock.calls.filter(([msg]) => String(msg).includes("quota cache"))
		expect(quotaWarns).toHaveLength(1)
	})

	it("mtime 门：内容变而 mtime 未变 → 不重读，上一快照继续生效（SI3 信号与目标同源）", () => {
		const registered = setup()
		writeQuotaCache(quotaSeed(20, NOW.getTime() - 1_000), T1)
		const ctx = createMockCtx()
		expect(quotaRouteVia(registered, ctx)).toBe("glm")
		// 覆写内容（pct 90 即剩余 10，若重读会落选）但 mtime 拨回 T1——写侧原子写必然更新
		// mtime，此形态只在测试里构造：门未触发 = 不重读 = 快照仍是 pct 20 → 继续命中 ep-a。
		writeQuotaCache(quotaSeed(90, NOW.getTime() - 1_000), T1)
		expect(quotaRouteVia(registered, ctx)).toBe("glm")
		// mtime 真变化（T3）→ 重读 pct 90（剩余 10 < 80）→ 落选切兜底
		writeQuotaCache(quotaSeed(90, NOW.getTime() - 1_000), T3)
		expect(quotaRouteVia(registered, ctx)).toBe("zai-glm")
	})

	it("pct 非有限数值（null = 无限/未订阅）→ 不投影 = 未知 fail-open 命中", () => {
		const registered = setup()
		writeFileSync(quotaCachePath, JSON.stringify({
			providers: { [PROVIDER]: { data: { label: "seed", wins: [{ pct: null, resetSec: null }] }, lastFetchAt: NOW.getTime() - 1_000 } },
		}), "utf8")
		utimesSync(quotaCachePath, new Date(T1), new Date(T1))
		expect(quotaRouteVia(registered, createMockCtx())).toBe("glm")
	})
})

// ── 可守望提醒注入接线（B-detect：route 求值检测点 → pi.sendMessage 静默直发） ──

/** 被挡布局种子：pct=90（剩余 10 < 阈值 80）→ ep-a 落选、ep-b 兜底命中 = 部分回落。 */
function seedBlockedQuota(): void {
	writeQuotaCache(quotaSeed(90, NOW.getTime() - 1_000), T1)
}

describe("可守望提醒注入接线（quota-watch hint sendMessage 直发）", () => {
	it("部分回落 → display:false + triggerTurn:false 静默注入；持续被挡边沿去重；session_start 清本会话键后再挡再提醒", () => {
		writeConfig([ROUTE], T1)
		const { pi, registered, handlers } = createMockPi()
		providerAggregationFactory(pi, { configPath, quotaCachePath })
		seedBlockedQuota()
		const ctx = createMockCtx()
		expect(quotaRouteVia(registered, ctx)).toBe("zai-glm")
		expect(pi.sendMessage).toHaveBeenCalledTimes(1)
		const [message, options] = (pi.sendMessage as ReturnType<typeof vi.fn>).mock.calls[0] as [{ customType: string, display: boolean, content: string, details: { routeId: string, providerIds: string[] } }, unknown]
		expect(message.customType).toBe("quota-watch:hint")
		expect(message.display).toBe(false) // 不进对话流（静默注入）
		expect(message.details.routeId).toBe(ROUTE.id)
		expect(message.details.providerIds).toEqual([PROVIDER])
		expect(options).toEqual({ triggerTurn: false }) // 不触发回合
		// 持续被挡：边沿去重不重发
		expect(quotaRouteVia(registered, ctx)).toBe("zai-glm")
		expect(pi.sendMessage).toHaveBeenCalledTimes(1)
	})

	it("session_start 收口：只清本会话前缀键，清键后同局面按新边沿再注入", async () => {
		writeConfig([ROUTE], T1)
		const { pi, registered, handlers } = createMockPi()
		providerAggregationFactory(pi, { configPath, quotaCachePath })
		seedBlockedQuota()
		const ctx = createMockCtx()
		expect(quotaRouteVia(registered, ctx)).toBe("zai-glm")
		expect(pi.sendMessage).toHaveBeenCalledTimes(1)
		await runSessionStart(handlers, ctx)
		expect(quotaRouteVia(registered, ctx)).toBe("zai-glm")
		expect(pi.sendMessage).toHaveBeenCalledTimes(2)
	})

	it("守望占用剔除：被挡端点已有本会话守望在运行 → 不注入也不消耗提醒机会，解除后下一次求值仍按首次被挡提醒", () => {
		writeConfig([ROUTE], T1)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath, quotaCachePath })
		// 守望占用面：本进程 pid + 真实启动时刻（身份匹配）→ isWatchRunningFor true。
		// env 只在本用例内改写并在 finally 恢复（global-setup 预设的测试数据目录是全文件
		// 共享面，文件级钩子删除会污染后续用例——quota-watch-store 同款恢复纪律）。
		const dataDir = join(tmpDir, "hint-watch-data")
		const prevDataDir = process.env.TAIJI_AGENT_DATA_DIR
		process.env.TAIJI_AGENT_DATA_DIR = dataDir
		try {
			const sessionId = "hot-reload-bundle-session" // createMockCtx 的固定 session id
			const runningState = {
				version: 1 as const,
				sessionId,
				status: "running" as const,
				providerId: PROVIDER,
				target: { kind: "explicit" as const },
				pid: process.pid,
				pidStartTimeSec: getProcessStartTimeSec(process.pid),
				startedAtMs: Date.now(),
				untilMs: null,
				delivered: false,
				updatedAtMs: Date.now(),
			}
			mkdirSync(getQuotaWatchDir(dataDir, sessionId), { recursive: true })
			writeWatchState(dataDir, sessionId, runningState)
			seedBlockedQuota()
			const ctx = createMockCtx()
			// 占用剔除：ep-a 被挡但被剔除 → 不注入（也不落边沿状态 = 不消耗提醒机会）
			expect(quotaRouteVia(registered, ctx)).toBe("zai-glm")
			expect(pi.sendMessage).not.toHaveBeenCalled()
			// 解除占用（守望终态收口）：下一次求值仍按首次被挡注入
			writeWatchState(dataDir, sessionId, { ...runningState, status: "failed" as const })
			expect(quotaRouteVia(registered, ctx)).toBe("zai-glm")
			expect(pi.sendMessage).toHaveBeenCalledTimes(1)
		} finally {
			if (prevDataDir === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
			else process.env.TAIJI_AGENT_DATA_DIR = prevDataDir
		}
	})
})

// ── quotaWatch 子开关关闭（W6 gating 回归：整个守望用户面缺席） ─────────────

/** 两 provider 均被额度挡下的种子（无候选场景：全部端点因 quota 落选）。 */
function seedAllQuotaBlocked(): void {
	const blockedProvider = (percent: number) => ({
		data: { label: "seed", wins: [{ pct: percent, resetSec: null }, { pct: percent, resetSec: null }, { pct: percent, resetSec: null }] },
		lastFetchAt: NOW.getTime() - 1_000,
	})
	writeFileSync(quotaCachePath, JSON.stringify({
		providers: { zhipu: blockedProvider(90), "opencode-go": blockedProvider(90) },
	}), "utf8")
	utimesSync(quotaCachePath, new Date(T1), new Date(T1))
}

const ROUTE_ALL_QUOTA_BLOCKED = {
	id: "quota-route",
	name: "Quota Route",
	modelId: "quota-route",
	enabled: true,
	mode: "advanced",
	members: [
		{ id: "ep-a", providerId: "zhipu", modelId: "glm", type: "quota", quota: { thresholdPercent: 80 } },
		{ id: "ep-b", providerId: "opencode-go", modelId: "zai-glm", type: "quota", quota: { thresholdPercent: 80 } },
	],
	specials: [],
} as const

describe("quotaWatch 子开关关闭（W6 gating 回归）", () => {
	it("quotaWatch=false：不注册 /quota-wait 命令与 quota_wait_arm 工具，部分回落不注入 quota-watch:hint", () => {
		writeConfig([ROUTE], T1)
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath, quotaCachePath, quotaWatch: false })
		seedBlockedQuota()
		const ctx = createMockCtx()
		expect(quotaRouteVia(registered, ctx)).toBe("zai-glm")
		expect(quotaRouteVia(registered, ctx)).toBe("zai-glm")
		expect(pi.sendMessage).not.toHaveBeenCalled()
		const commands = (pi as unknown as { registerCommand: ReturnType<typeof vi.fn> }).registerCommand.mock.calls.map(([name]) => name)
		expect(commands).not.toContain("quota-wait")
		const tools = (pi as unknown as { registerTool: ReturnType<typeof vi.fn> }).registerTool.mock.calls.map(([tool]) => (tool as { name: string }).name)
		expect(tools).not.toContain("quota_wait_arm")
	})

	it("quotaWatch=false：无候选错误文案不追加 /quota-wait 指引（命令与工具未注册）", () => {
		writeConfig([ROUTE_ALL_QUOTA_BLOCKED], T1)
		seedAllQuotaBlocked()
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath, quotaCachePath, quotaWatch: false })
		const ctx = createMockCtx()
		let message = ""
		try {
			quotaRouteVia(registered, ctx)
		} catch (err) {
			message = err instanceof Error ? err.message : String(err)
		}
		expect(message).toContain("当前无可用端点")
		expect(message).not.toContain("/quota-wait")
		expect(message).not.toContain("quota_wait_arm")
	})

	it("正对照 quotaWatch 默认开：同局面无候选错误带 /quota-wait 指引（证明前例非恒真）", () => {
		writeConfig([ROUTE_ALL_QUOTA_BLOCKED], T1)
		seedAllQuotaBlocked()
		const { pi, registered } = createMockPi()
		providerAggregationFactory(pi, { configPath, quotaCachePath })
		const ctx = createMockCtx()
		let message = ""
		try {
			quotaRouteVia(registered, ctx)
		} catch (err) {
			message = err instanceof Error ? err.message : String(err)
		}
		expect(message).toContain("当前无可用端点")
		expect(message).toContain("/quota-wait")
	})
})
