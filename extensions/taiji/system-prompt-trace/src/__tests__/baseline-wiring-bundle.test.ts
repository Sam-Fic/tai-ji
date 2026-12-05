/**
 * baseline-wiring-bundle.test.ts —— system-prompt-trace 集成池合并产物（integration-merge
 * batch-small-b）。
 *
 * 共同被测业务模块：同一扩展的 fs 承载行为两半边——基线跨重启恢复（trace.ts + baseline.ts）
 * 与 index.ts wiring SDK 契约。mock 相容：wiring 段的 @zhushanwen/pi-extension-logger mock
 * （getLogger / createLogger / setPiHandle 三导出）保持文件级——baseline 段经 trace.ts 的
 * logger.error 消费面同样落 mock（该段无 logger 断言，行为不变）。顶层正文按来源文件
 * describe 纯前缀分节，it 层名零改动；两段原文件级 beforeEach/afterEach（mkdtemp 夹具 +
 * vi.resetModules）收进各自 describe，逐用例钩子覆盖面不变。两段各自的本地
 * computePromptHash 同实现，合并为单一模块级定义；P1/P2 prompt 常量两段取值不同，
 * 按段内作用域保留。
 *
 * 来源：
 *   - src/__tests__/baseline.a12.test.ts（11 用例，skip 0）
 *   - src/__tests__/index-wiring.test.ts（11 用例，skip 0）
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { readLastPromptFromSessionFile } from "../baseline.js";
import { createSystemPromptTrace } from "../trace.js";
import type { SystemPromptTrace, TraceContext, TraceEnv } from "../trace.js";
import { isSystemPromptTraceEntryData, PRESET_FALLBACK_ENV_KEYS, SYSTEM_PROMPT_CUSTOM_TYPE } from "../types.js";
import type { SystemPromptTraceEntryData, SwitchStash } from "../types.js";

const { loggerMock, setPiHandleMock } = vi.hoisted(() => {
	const mock = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
	return { loggerMock: mock, setPiHandleMock: vi.fn() };
})
vi.mock("@zhushanwen/pi-extension-logger", () => ({
	getLogger: () => loggerMock,
	createLogger: () => loggerMock,
	setPiHandle: setPiHandleMock,
}))

// trace.ts 的 computePromptHash 已收敛为包内私有（无外部消费方）；测试本地同款实现计算期望值
// （两来源文件各自持有同实现，合并为单一模块级定义）。
const computePromptHash = (text: string): string =>
	createHash("sha256").update(text, "utf-8").digest("hex");

// ======== 来源：baseline.a12.test.ts ========

const P1 = "base prompt\nline-1";
const P2 = "base prompt\nline-1\nline-2-added";

interface FsHarness { // oe-exempt:20261205:framework:测试夹具契约（类型契约先行，单实现常态）
	logic: SystemPromptTrace;
	ctx: TraceContext;
	stash: SwitchStash;
	sessionFile: string;
	entries: SystemPromptTraceEntryData[];
	setPrompt(text: string): void;
	/** 真实链路中 new/fork 的新 session 有全新 id 与全新（未落盘的）文件；切换 ctx 指向并返回新文件路径 */
	openNewSession(id: string): string;
	/** 模拟 extension runtime 重建（switchSession teardown + createRuntime 重跑 factory：新闭包，共享 stash 与文件） */
	newLogic(): SystemPromptTrace;
	/** 读当前 session 文件的非空行（模拟 pi 落盘结果核对） */
	sessionLines(): string[];
}

let rootDir = "";

function makeHarness(initialPrompt: string, opts?: { noSessionFile?: boolean }): FsHarness {
	const dir = join(rootDir, `sess-${Math.random().toString(36).slice(2)}`);
	mkdirSync(dir, { recursive: true });
	const sessionFile = join(dir, "session.jsonl");
	const entries: SystemPromptTraceEntryData[] = [];
	let prompt = initialPrompt;
	let sessionId = "sess-a12";
	// 真实链路中 getSessionFile() 指向当前 session 的文件（首条 assistant 前 pi 未 flush，
	// 文件可能不存在——appendEntry 的 append 模式会自建，与 pi 的延迟落盘行为等价可接受）
	let currentSessionFile: string | undefined = opts?.noSessionFile === true ? undefined : sessionFile;
	const stash: SwitchStash = { pending: null };

	const env: TraceEnv = {
		readLastPromptFromFile: (filePath) => readLastPromptFromSessionFile(filePath),
		// F1b：A12 聚焦基线恢复，不涉回落事实（回落专测在 a11 / wiring）
		getPresetFallback: () => undefined,
	};

	const ctx: TraceContext = {
		getSystemPrompt: () => prompt,
		getSessionId: () => sessionId,
		getSessionFile: () => currentSessionFile,
		appendEntry: (customType, data) => {
			if (!isSystemPromptTraceEntryData(data)) {
				throw new Error(`entry data shape invalid: ${JSON.stringify(data)}`);
			}
			// 纯内存 session（getSessionFile() undefined，pi 首条 assistant 前 _persist 未 flush）：
			// entry 只进内存，不落文件——与 pi appendCustomEntry 内存先行、延迟落盘的行为等价
			if (currentSessionFile !== undefined) {
				// 模拟 pi appendCustomEntry 落盘形状（session-manager.ts）
				appendFileSync(
					currentSessionFile,
					JSON.stringify({
						type: "custom",
						customType,
						data,
						id: `e${entries.length + 1}`,
						parentId: null,
						timestamp: new Date().toISOString(),
					}) + "\n",
				);
			}
			entries.push(data);
		},
	};

	const makeLogic = (): SystemPromptTrace => createSystemPromptTrace(env, stash);

	return {
		logic: makeLogic(),
		ctx,
		stash,
		sessionFile,
		entries,
		setPrompt: (text) => {
			prompt = text;
		},
		openNewSession: (id) => {
			const file = join(dir, `${id}.jsonl`);
			sessionId = id;
			currentSessionFile = file;
			return file;
		},
		newLogic: makeLogic,
		sessionLines: () => {
			if (currentSessionFile === undefined) return [];
			try {
				return readFileSync(currentSessionFile, "utf-8").split("\n").filter((l) => l.trim() !== "");
			} catch {
				return [];
			}
		},
	};
}

describe("A12 hash 基线跨重启恢复", () => {
	beforeEach(() => {
		rootDir = mkdtempSync(join(tmpdir(), "spt-a12-"));
	});

	afterEach(() => {
		rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	});

	it("路径 1（进程内 resume）：targetSessionFile 直读命中且 hash 未变 → 不重写（跨 switch 去重）", () => {
		const h = makeHarness(P1);
		h.logic.onSessionStart("startup", undefined, h.ctx);
		h.logic.onTurnStart(h.ctx); // v1 initial
		expect(h.entries).toHaveLength(1);

		// 旧 runtime 在 before_switch 直读目标文件 → stash
		h.logic.onSessionBeforeSwitch("resume", h.sessionFile);
		expect(h.stash.pending).toMatchObject({ hash: computePromptHash(P1), version: 1 });

		// 新 runtime（switch 后重建）消费 stash；hash 相同 → 不写
		const logic2 = h.newLogic();
		logic2.onSessionStart("resume", undefined, h.ctx);
		logic2.onTurnStart(h.ctx);
		expect(h.entries).toHaveLength(1);
		expect(h.sessionLines()).toHaveLength(1);
	});

	it("路径 1（进程内 resume）：基线 hash 变化 → 写 resume v2（version 自 stash 基线续接）", () => {
		const h = makeHarness(P1);
		h.logic.onSessionStart("startup", undefined, h.ctx);
		h.logic.onTurnStart(h.ctx); // v1 initial
		h.logic.onSessionBeforeSwitch("resume", h.sessionFile);

		h.setPrompt(P2);
		const logic2 = h.newLogic();
		logic2.onSessionStart("resume", undefined, h.ctx);
		logic2.onTurnStart(h.ctx);
		expect(h.entries).toHaveLength(2);
		expect(h.entries[1]).toMatchObject({ version: 2, reason: "resume", hash: computePromptHash(P2) });
	});

	it("直读档（app 重启直 spawn resume）：getSessionFile() 目标文件命中且 hash 未变 → 不写（reason=startup、无 switch 事件）", () => {
		const h = makeHarness(P1);
		h.logic.onSessionStart("startup", undefined, h.ctx);
		h.logic.onTurnStart(h.ctx); // v1 initial（落 sessionFile）
		expect(h.entries).toHaveLength(1);

		// app 重启直启：全新闭包 + 空 stash（无 before_switch 可用）；getSessionFile() 指向同一文件
		//（pi 直启 resume 时 sessionManager open 的目标文件），直读最后留痕命中
		const logic2 = h.newLogic();
		logic2.onSessionStart("startup", undefined, h.ctx);
		logic2.onTurnStart(h.ctx);
		expect(h.entries).toHaveLength(1);
		expect(h.sessionLines()).toHaveLength(1);
	});

	it("直读档（app 重启直 spawn resume）：基线命中但 prompt 已变 → 写 resume v2（版本续接直读基线，非 initial 重新计数）", () => {
		const h = makeHarness(P1);
		h.logic.onSessionStart("startup", undefined, h.ctx);
		h.logic.onTurnStart(h.ctx); // v1

		h.setPrompt(P2);
		const logic2 = h.newLogic();
		logic2.onSessionStart("startup", undefined, h.ctx);
		logic2.onTurnStart(h.ctx);
		expect(h.entries).toHaveLength(2);
		// 基线存在 → 该 session 已有历史版本 → resume（而非 initial 重新计数）
		expect(h.entries[1]).toMatchObject({ version: 2, reason: "resume", hash: computePromptHash(P2) });
	});

	it("路径 4（兜底）：三档基线都读不到（getSessionFile 未落盘返回 undefined）且 reason=resume → 必写一条", () => {
		const h = makeHarness(P1, { noSessionFile: true });
		h.logic.onSessionStart("resume", undefined, h.ctx); // 无 stash、getSessionFile() undefined
		h.logic.onTurnStart(h.ctx);
		expect(h.entries).toHaveLength(1);
		expect(h.entries[0]).toMatchObject({ version: 1, reason: "resume" });
	});

	it("直读档：session 文件损坏 → 视为无基线，resume 必写一条", () => {
		const h = makeHarness(P1);
		writeFileSync(h.sessionFile, "{ not valid json\n");
		h.logic.onSessionStart("resume", undefined, h.ctx); // 无 stash；直读损坏行全部跳过 → null
		h.logic.onTurnStart(h.ctx);
		expect(h.entries).toHaveLength(1);
		expect(h.entries[0]).toMatchObject({ version: 1, reason: "resume" });
	});

	it("目标文件无留痕 entry（旧 session 先于本 extension）→ 无基线 → resume 必写 v1", () => {
		const h = makeHarness(P1);
		appendFileSync(h.sessionFile, JSON.stringify({ type: "message", message: { role: "user" } }) + "\n");
		h.logic.onSessionBeforeSwitch("resume", h.sessionFile);
		expect(h.stash.pending).toBeNull();

		const logic2 = h.newLogic();
		logic2.onSessionStart("resume", undefined, h.ctx);
		logic2.onTurnStart(h.ctx);
		expect(h.entries).toHaveLength(1);
		expect(h.entries[0]).toMatchObject({ version: 1, reason: "resume" });
	});

	it("cancelled switch 的 stash 残留不污染后续 new session（消费但不采用）", () => {
		const h = makeHarness(P1);
		h.logic.onSessionStart("startup", undefined, h.ctx);
		h.logic.onTurnStart(h.ctx); // v1
		h.logic.onSessionBeforeSwitch("resume", h.sessionFile); // switch 随后被取消，无 session_start 消费
		expect(h.stash.pending).not.toBeNull();

		// 之后用户开了全新 session：新 sessionId + 全新未落盘文件 → stash 被消费但不采用，
		// 直读档 miss（新文件不存在），从 v1 重新计数
		const logic2 = h.newLogic();
		h.openNewSession("sess-a12-new");
		logic2.onSessionStart("new", undefined, h.ctx);
		logic2.onTurnStart(h.ctx);
		expect(h.entries).toHaveLength(2);
		expect(h.entries[1]).toMatchObject({ version: 1, reason: "initial" });
	});

	it("fork（设计 D2 v5 定案）：previousSessionFile 直读源文件最后留痕作基线，hash 未变不写", () => {
		const h = makeHarness(P1);
		h.logic.onSessionStart("startup", undefined, h.ctx);
		h.logic.onTurnStart(h.ctx); // v1（落进 h.sessionFile）

		// pi 原生 fork 不经 session_before_switch：基线来自 session_start.previousSessionFile；
		// fork 新 session 是全新 id 与未落盘的新文件（常态 /fork 时点新文件不 flush，M0 探针实证）
		h.openNewSession("sess-a12-fork");
		const logic2 = h.newLogic();
		logic2.onSessionStart("fork", h.sessionFile, h.ctx);
		logic2.onTurnStart(h.ctx);
		expect(h.entries).toHaveLength(1);
	});

	it("fork（V6 第二步）：fork 基线命中确立 current 后配置回变 → 写 change，version 自源留痕续接 +1", () => {
		// 源 session 预置两条留痕：v1（配置 A prompt）→ v2（配置 B prompt）
		const h = makeHarness(P1);
		h.logic.onSessionStart("startup", undefined, h.ctx);
		h.logic.onTurnStart(h.ctx); // v1 initial（A）
		h.setPrompt(P2);
		h.logic.onTurnStart(h.ctx); // v2 change（B）
		expect(h.entries).toHaveLength(2);

		// fork 新 session：新闭包 + 空 stash → fork 档直读源文件最后留痕 v2 作基线
		h.openNewSession("sess-a12-fork-change");
		const logic2 = h.newLogic();
		logic2.onSessionStart("fork", h.sessionFile, h.ctx);
		logic2.onTurnStart(h.ctx); // prompt 仍 B：hash 命中源留痕 → 不写，仅确立 current（沿用上一用例语义）
		expect(h.entries).toHaveLength(2);
		expect(h.sessionLines()).toHaveLength(0); // fork 新文件零留痕

		// 配置回变（B → A）：current 已由 fork 基线命中确立 → 后续 turn 变化走 change 分支
		//（而非 resume——resume 仅用于 session_start 后基线重确立的首 turn）
		h.setPrompt(P1);
		logic2.onTurnStart(h.ctx);
		expect(h.entries).toHaveLength(3);
		expect(h.entries[2]).toMatchObject({
			version: 3, // 源最后留痕 v2 + 1
			reason: "change", // 非 resume / 非 initial
			hash: computePromptHash(P1),
			fullText: P1,
		});
		// fork 新文件恰好落盘这一条留痕
		expect(h.sessionLines()).toHaveLength(1);
	});

	it("readLastPromptFromSessionFile：损坏行跳过、取最后一条有效留痕；文件缺失 → null", () => {
		const scanDir = mkdtempSync(join(rootDir, "scan-"));
		const file = join(scanDir, "s.jsonl");
		const entryV1 = {
			type: "custom",
			customType: SYSTEM_PROMPT_CUSTOM_TYPE,
			data: { version: 1, hash: "hash-v1", reason: "initial", fullText: "old text", charCount: 8 },
		};
		const entryV2 = {
			type: "custom",
			customType: SYSTEM_PROMPT_CUSTOM_TYPE,
			data: { version: 2, hash: "hash-v2", reason: "change", fullText: "new text", charCount: 8 },
		};
		writeFileSync(file, [JSON.stringify(entryV1), "{ broken json", JSON.stringify(entryV2), ""].join("\n"));
	expect(readLastPromptFromSessionFile(file)).toMatchObject({
		hash: "hash-v2",
		version: 2,
	});
		expect(readLastPromptFromSessionFile(join(scanDir, "missing.jsonl"))).toBeNull();
	});
});

// ======== 来源：index-wiring.test.ts ========

const WIRING_P1 = "wiring prompt\nline-1";
const WIRING_P2 = "wiring prompt\nline-1\nline-2-added";

type RecordedHandler = (event: unknown, ctx: unknown) => Promise<void> | void;

interface RecordedEntry { // oe-exempt:20261205:framework:测试夹具记录结构（类型契约先行，单实现常态）
	customType: string;
	data: unknown;
}

interface WiringHarness { // oe-exempt:20261205:framework:测试夹具 harness 契约（类型契约先行，单实现常态）
	pi: ExtensionAPI;
	handlers: Map<string, RecordedHandler>;
	entries: RecordedEntry[];
}

/** Proxy 假体 pi：捕获 on 注册的 handler 与 appendEntry 落点（其余成员 no-op）。 */
function createWiringHarness(): WiringHarness {
	const handlers = new Map<string, RecordedHandler>();
	const entries: RecordedEntry[] = [];
	const pi = new Proxy<ExtensionAPI>({} as ExtensionAPI, {
		get(_target: unknown, prop: string | symbol): unknown {
			if (prop === "on") {
				return (event: string, handler: RecordedHandler): void => {
					handlers.set(event, handler);
				};
			}
			if (prop === "appendEntry") {
				return (customType: string, data?: unknown): void => {
					entries.push({ customType, data });
				};
			}
			return (): void => undefined;
		},
	});
	return { pi, handlers, entries };
}

/** ctx 最小形状（index.ts 实际消费：getSystemPrompt + sessionManager 的 getSessionId/getSessionFile；cwd 是 SDK 契约字段）。
 * getSessionFile 缺省 undefined（新 session 未落盘）；需要指向真实文件时传 getSessionFileOverride。 */
function createCtx(
	getPrompt: () => string,
	sessionId: string,
	getSessionFileOverride?: () => string | undefined,
): Record<string, unknown> {
	return {
		cwd: "/home/user/project",
		getSystemPrompt: getPrompt,
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: getSessionFileOverride ?? ((): string | undefined => undefined),
		},
	};
}

/** 以 SDK 双参契约 (event, ctx) 驱动已注册 handler。 */
async function emit(h: WiringHarness, event: string, payload: unknown, ctx: unknown): Promise<void> {
	const handler = h.handlers.get(event);
	if (handler === undefined) throw new Error(`handler for "${event}" not registered`);
	await handler(payload, ctx);
}

/** 模拟 pi 落盘形状的留痕 entry（供 previousSessionFile / targetSessionFile 直读路径）。 */
function writeSessionEntry(filePath: string, data: SystemPromptTraceEntryData): void {
	writeFileSync(
		filePath,
		JSON.stringify({ type: "custom", customType: SYSTEM_PROMPT_CUSTOM_TYPE, data }) + "\n",
	);
}

/** resetModules 后重新加载 index.ts；同 it 内二次调用拿同一模块实例（switchStash 共享）。 */
async function loadExtension(): Promise<(pi: ExtensionAPI) => void> {
	const mod = await import("../index.js");
	return mod.default;
}

/** 取第 index 条 entry data（运行时 guard，拒绝 wiring 产出畸形 entry）。 */
function entryData(h: WiringHarness, index: number): SystemPromptTraceEntryData {
	const data = h.entries[index]?.data;
	if (!isSystemPromptTraceEntryData(data)) {
		throw new Error(`entry data shape invalid: ${JSON.stringify(data)}`);
	}
	return data;
}

let wiringRootDir = "";

describe("index.ts wiring SDK 契约", () => {
	beforeEach(() => {
		wiringRootDir = mkdtempSync(join(tmpdir(), "spt-wiring-"));
		vi.resetModules();
	});

	afterEach(() => {
		rmSync(wiringRootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	});

	it("注册恰好三个事件 handler（session_start / session_before_switch / turn_start）", async () => {
		const ext = await loadExtension();
		const h = createWiringHarness();
		ext(h.pi);
		expect([...h.handlers.keys()].sort()).toEqual([
			"session_before_switch",
			"session_start",
			"turn_start",
		]);
	});

	it("factory 调用 setPiHandle(pi) 注入日志通道（缺注入时 logger.error 的 appendEntry 通道是 no-op，生产完全静默）", async () => {
		const ext = await loadExtension();
		const h = createWiringHarness();
		// hoisted mock 不随 resetModules 清调用历史，先清再驱动，隔离其他用例的累计调用
		setPiHandleMock.mockClear();
		ext(h.pi);
		expect(setPiHandleMock).toHaveBeenCalledTimes(1);
		// pi 是 Proxy 假体，深度相等比较不可靠，用引用相等断言
		const injected = setPiHandleMock.mock.calls[0]?.[0];
		expect(injected).toBe(h.pi);
	});

	it("startup（无 previousSessionFile、session 未落盘）→ 首 turn 写 initial v1（appendEntry 形状）；prompt 变化写 change v2", async () => {
		const ext = await loadExtension();
		const h = createWiringHarness();
		ext(h.pi);
		let prompt = WIRING_P1;
		const ctx = createCtx(() => prompt, "sess-w1");

		await emit(h, "session_start", { type: "session_start", reason: "startup" }, ctx);
		await emit(h, "turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, ctx);
		expect(h.entries).toHaveLength(1);
		expect(h.entries[0]?.customType).toBe(SYSTEM_PROMPT_CUSTOM_TYPE);
		expect(entryData(h, 0)).toMatchObject({
			version: 1,
			reason: "initial",
			fullText: WIRING_P1,
			charCount: WIRING_P1.length,
			hash: computePromptHash(WIRING_P1),
		});
		// 自持久化基线小文件已随 persisted 子系统删除（设计目标 2）：无 agentDir 写盘位置，仅 session JSONL

		prompt = WIRING_P2;
		await emit(h, "turn_start", { type: "turn_start", turnIndex: 1, timestamp: 0 }, ctx);
		expect(h.entries).toHaveLength(2);
		const change = entryData(h, 1);
		expect(change).toMatchObject({ version: 2, reason: "change", hash: computePromptHash(WIRING_P2) });
	});

	it("fork（previousSessionFile 为 string）→ 直读该文件最后留痕作基线（D2 v5 定案）；hash 未变不写", async () => {
		const prevFile = join(wiringRootDir, "prev-session.jsonl");
		writeSessionEntry(prevFile, {
			version: 3,
			hash: computePromptHash(WIRING_P1),
			reason: "change",
			fullText: WIRING_P1,
			charCount: WIRING_P1.length,
		});

		const ext = await loadExtension();
		const h = createWiringHarness();
		ext(h.pi);
		const ctx = createCtx(() => WIRING_P1, "sess-w-fork");
		await emit(
			h,
			"session_start",
			{ type: "session_start", reason: "fork", previousSessionFile: prevFile },
			ctx,
		);
		await emit(h, "turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, ctx);

		expect(h.entries).toHaveLength(0);
	});

	it("fork 的 previousSessionFile 三态防御：字段缺失 / 源文件未落盘 / 读取失败 → 基线 null → resume v1 兜底", async () => {
		const ext = await loadExtension();
		const h = createWiringHarness();
		ext(h.pi);
		// 态 1 判据强化（R5-F2）：getSessionFile() 可读且带留痕（version 5，hash = P1）——
		// 若 fork 缺失 previousSessionFile 时 fall-through 直读档，基线命中 P1 → 首 turn
		// 不写 entry（下方三 entry 断言即失败）；D2 语义（fork 只认 previousSessionFile，
		// 缺失即 null，不落直读档）下必写 resume v1。
		const readableFile = join(wiringRootDir, "readable-session.jsonl");
		writeSessionEntry(readableFile, {
			version: 5,
			hash: computePromptHash(WIRING_P1),
			reason: "change",
			fullText: WIRING_P1,
			charCount: WIRING_P1.length,
		});
		const ctxFallbackReadable = createCtx(() => WIRING_P1, "sess-w-fork-def", () => readableFile);
		const ctx = createCtx(() => WIRING_P1, "sess-w-fork-def");

		// 态 1：字段缺失（in-memory fork 且源 sessionFile 为 undefined）——即便
		// getSessionFile() 可读带留痕，fork 档也不落直读档
		await emit(h, "session_start", { type: "session_start", reason: "fork" }, ctxFallbackReadable);
		await emit(h, "turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, ctxFallbackReadable);
		// 态 2：源文件未落盘（源会话尚无 assistant 即 fork，首条 assistant 前 pi _persist 不落盘）
		await emit(
			h,
			"session_start",
			{ type: "session_start", reason: "fork", previousSessionFile: join(wiringRootDir, "not-flushed.jsonl") },
			ctx,
		);
		await emit(h, "turn_start", { type: "turn_start", turnIndex: 1, timestamp: 0 }, ctx);
		// 态 3：读取失败（路径指向目录，readFileSync EISDIR）
		await emit(
			h,
			"session_start",
			{ type: "session_start", reason: "fork", previousSessionFile: wiringRootDir },
			ctx,
		);
		await emit(h, "turn_start", { type: "turn_start", turnIndex: 2, timestamp: 0 }, ctx);

		expect(h.entries).toHaveLength(3);
		expect(entryData(h, 0)).toMatchObject({ version: 1, reason: "resume", hash: computePromptHash(WIRING_P1) });
		expect(entryData(h, 1)).toMatchObject({ version: 1, reason: "resume" });
		expect(entryData(h, 2)).toMatchObject({ version: 1, reason: "resume" });
	});

	it("session_before_switch（targetSessionFile 为 string）→ 模块级 stash 跨 runtime 传递；新 runtime resume + hash 未变 → 不写", async () => {
		const targetFile = join(wiringRootDir, "target-session.jsonl");
		writeSessionEntry(targetFile, {
			version: 2,
			hash: computePromptHash(WIRING_P1),
			reason: "resume",
			fullText: WIRING_P1,
			charCount: WIRING_P1.length,
		});

		// 旧 runtime：before_switch 直读目标文件 → stash（该 handler 只消费 event）
		const oldExt = await loadExtension();
		const oldH = createWiringHarness();
		oldExt(oldH.pi);
		await emit(
			oldH,
			"session_before_switch",
			{ type: "session_before_switch", reason: "resume", targetSessionFile: targetFile },
			undefined,
		);

		// switch 重建 runtime：同进程模块缓存延续 → switchStash 传递基线
		const newExt = await loadExtension();
		const newH = createWiringHarness();
		newExt(newH.pi);
		const ctx = createCtx(() => WIRING_P1, "sess-w-switch");
		await emit(newH, "session_start", { type: "session_start", reason: "resume" }, ctx);
		await emit(newH, "turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, ctx);
		expect(newH.entries).toHaveLength(0);
	});

	it("stash 基线 hash 与当前不同 → 新 runtime 写 resume 续接版本（version 自目标文件留痕 +1）", async () => {
		const targetFile = join(wiringRootDir, "target-session.jsonl");
		writeSessionEntry(targetFile, {
			version: 2,
			hash: computePromptHash(WIRING_P1),
			reason: "resume",
			fullText: WIRING_P1,
			charCount: WIRING_P1.length,
		});

		const oldExt = await loadExtension();
		const oldH = createWiringHarness();
		oldExt(oldH.pi);
		await emit(
			oldH,
			"session_before_switch",
			{ type: "session_before_switch", reason: "resume", targetSessionFile: targetFile },
			undefined,
		);

		const newExt = await loadExtension();
		const newH = createWiringHarness();
		newExt(newH.pi);
		const ctx = createCtx(() => WIRING_P2, "sess-w-switch2");
		await emit(newH, "session_start", { type: "session_start", reason: "resume" }, ctx);
		await emit(newH, "turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, ctx);

		expect(newH.entries).toHaveLength(1);
		const entry = entryData(newH, 0);
		expect(entry).toMatchObject({ version: 3, reason: "resume", hash: computePromptHash(WIRING_P2) });
	});

	it("session_before_switch 无 targetSessionFile → 不读文件；resume 兜底必写 v1", async () => {
		const ext = await loadExtension();
		const h = createWiringHarness();
		ext(h.pi);
		await emit(h, "session_before_switch", { type: "session_before_switch", reason: "new" }, undefined);
		const ctx = createCtx(() => WIRING_P1, "sess-w6");
		await emit(h, "session_start", { type: "session_start", reason: "resume" }, ctx);
		await emit(h, "turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, ctx);

		expect(h.entries).toHaveLength(1);
		expect(entryData(h, 0)).toMatchObject({
			version: 1,
			reason: "resume",
			hash: computePromptHash(WIRING_P1),
		});
	});

	it("F1b wiring：process.env 两键齐备 → entry 带 presetFallback（from/to）；既有字段不削弱", async () => {
		const ext = await loadExtension();
		const h = createWiringHarness();
		process.env[PRESET_FALLBACK_ENV_KEYS.FROM] = "custom:gone-uuid";
		process.env[PRESET_FALLBACK_ENV_KEYS.TO] = "builtin:full";
		try {
			ext(h.pi);
			const ctx = createCtx(() => WIRING_P1, "sess-w-fb");
			await emit(h, "session_start", { type: "session_start", reason: "startup" }, ctx);
			await emit(h, "turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, ctx);
		} finally {
			delete process.env[PRESET_FALLBACK_ENV_KEYS.FROM];
			delete process.env[PRESET_FALLBACK_ENV_KEYS.TO];
		}
		expect(h.entries).toHaveLength(1);
		expect(entryData(h, 0).presetFallback).toEqual({ from: "custom:gone-uuid", to: "builtin:full" });
		expect(entryData(h, 0)).toMatchObject({
			version: 1,
			reason: "initial",
			fullText: WIRING_P1,
			charCount: WIRING_P1.length,
			hash: computePromptHash(WIRING_P1),
		});
	});

	it("F1b wiring：env 未注入 / 两键为空串（runtime 显式清除）→ entry 不含 presetFallback（无假披露）", async () => {
		const ext = await loadExtension();
		// 态 1：未注入
		delete process.env[PRESET_FALLBACK_ENV_KEYS.FROM];
		delete process.env[PRESET_FALLBACK_ENV_KEYS.TO];
		const hAbsent = createWiringHarness();
		ext(hAbsent.pi);
		const ctxAbsent = createCtx(() => WIRING_P1, "sess-w-fb-absent");
		await emit(hAbsent, "session_start", { type: "session_start", reason: "startup" }, ctxAbsent);
		await emit(hAbsent, "turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, ctxAbsent);
		expect(hAbsent.entries).toHaveLength(1);
		expect(Object.prototype.hasOwnProperty.call(entryData(hAbsent, 0), "presetFallback")).toBe(false);

		// 态 2：空串（runtime 未回落时写空串显式清除继承值）——不得当回落事实
		process.env[PRESET_FALLBACK_ENV_KEYS.FROM] = "";
		process.env[PRESET_FALLBACK_ENV_KEYS.TO] = "";
		const hEmpty = createWiringHarness();
		try {
			ext(hEmpty.pi);
			const ctxEmpty = createCtx(() => WIRING_P1, "sess-w-fb-empty");
			await emit(hEmpty, "session_start", { type: "session_start", reason: "startup" }, ctxEmpty);
			await emit(hEmpty, "turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, ctxEmpty);
		} finally {
			delete process.env[PRESET_FALLBACK_ENV_KEYS.FROM];
			delete process.env[PRESET_FALLBACK_ENV_KEYS.TO];
		}
		expect(hEmpty.entries).toHaveLength(1);
		expect(Object.prototype.hasOwnProperty.call(entryData(hEmpty, 0), "presetFallback")).toBe(false);
	});

	it("getSystemPrompt 抛错 → handler 吞掉不写 entry（留痕是诊断旁路，不影响 agent 主流程）", async () => {
		const ext = await loadExtension();
		const h = createWiringHarness();
		ext(h.pi);
		const boomCtx = createCtx(() => {
			throw new Error("prompt boom");
		}, "sess-w7");

		loggerMock.error.mockClear();
		try {
			await emit(h, "session_start", { type: "session_start", reason: "startup" }, boomCtx);
			await emit(h, "turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, boomCtx);
		} finally {
			// no-op: cleanup handled after assertions
		}
		expect(h.entries).toHaveLength(0);
		expect(loggerMock.error).toHaveBeenCalledTimes(1);
		loggerMock.error.mockClear();
	});
});
