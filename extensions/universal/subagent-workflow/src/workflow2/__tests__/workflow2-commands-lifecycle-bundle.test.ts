// workflow2-commands-lifecycle-bundle.test.ts — /workflows 与 /subagent-model 命令面 + workflow2 生命周期挂点（bundle 合并）。
//
// test-growth 文件数棘轮（用户裁决「减量不 accept」）：原 commands-workflows-handler /
// commands-subagent-model-switch / lifecycle-shutdown-sweep 三文件合并为本文件；12-16 扩展的
// commands-completion-order（/workflows 二级补全排序 + RPC/TUI 命令面补支）再并入本文件，
// 用例全集不变。域间隔离靠独立 sid 常量（WF_SID / MS_SID / LC_SID / CO_SID）与独立 tmp 子树。
//
// ── 域 B1（commands-workflows-handler）：/workflows 命令 handler 全分支（mock 型单测）──
// 被测单元 = workflow2/commands.ts 注册的 "workflows" 命令：handler（RPC 共享命令面
// + TUI 面板分派）与 getArgumentCompletions（装配缺席 catch 臂）。引擎边界经装配槽
// 注入 fake；TUI 面板开屏（openWorkflowsRunPanel）mock 掉——本文件只锁「命令层把
// 哪个 runId 交给面板」的分派契约，面板内部渲染归 TUI 渲染族（本轮不测）。
//
// ── 域 B2（commands-subagent-model-switch）：/subagent-model runId 域成功链路补支 ──
// setModel 成功 → workflow-run scope 信封 + 派发侧 override 登记 / override 登记抛错
// 留痕臂 / ui 通知通道缺席兜底臂 / 畸形 JSON 与缺 provider 分流 delegate。引擎边界经
// 装配槽注入 fake；ModelConfigService 经 setModelConfigService 注入。
//
// ── 域 B4（commands-subagent-model）：/subagent-model 单注册点两域分流（原独立文件并入，见文件尾节）──
// ── 域 B3（lifecycle-shutdown-sweep）：workflow2 生命周期挂点分支 ──
// session_start：startupSweep 四态（目录缺失 / 不可读 / 收编 running / 单文件损坏跳过）
// + reload 跳过 + 目录不可解析 markUnhealthy + Service 装配失败降级；session_shutdown：
// reload 保活早退 / 非 reload 全量中断（单条失败继续）；session_tree 同款收尾；
// agent_settled：通知对账（受理成功才入进程内去重窗）。引擎边界经装配槽注入 fake，
// journal 布景走真磁盘（TAIJI_AGENT_DATA_DIR tmp 树）。
//
// ── 域 B4（commands-completion-order）：/workflows 二级补全排序与命令面补支 ──
// api.md 声明：二级补全按 running → interrupted → terminal 分组、组内 createdAt 倒序（引擎
// listSummaries 只承诺 runId 倒序，生命周期分组由命令层补）。覆盖：一级/二级补全排序与边界
// （resume <prefix> / 引擎异常 null / 非动词前缀 null）；RPC 共享命令面（pause 指路 / 空参列表 /
// abort·resume 用法与引擎拒绝 / 未知子命令）；TUI 面板通道（空参 / 单 run 直开 / 多 run select /
// 单 token 解析 / 面板打开失败兜底）。引擎边界经装配槽注入 fake（与域 B1 同一 harness；
// 原文件的 vi.mock engine-assembly 与 B1-B3 的真实模块图不兼容，故改用槽注入，用例与断言不变）。
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getSubagentModelSwitchResultsDir, GLOBAL_SLOT_KEYS, setModelConfigService } from "@zhushanwen/subagent-core";
import { Workflow2Error, resolvePiWorkflowRunsDir } from "@zhushanwen/subagent-core/workflow2";

const { openWorkflowsRunPanel } = vi.hoisted(() => ({
	openWorkflowsRunPanel: vi.fn(async () => {}),
}));

vi.mock("../../interface/tui/views/WorkflowsView.ts", () => ({
	openWorkflowsRunPanel,
}));

import { _resetWorkflow2AssemblyForTest, processSlot } from "../assembly-slot.ts";
import { registerWorkflow2Commands } from "../commands.ts";
import { assembleWorkflow2, bindMainSessionId, bindWorkflow2Factory } from "../engine-assembly.ts";
import { setupWorkflow2Lifecycle } from "../lifecycle.ts";

// ── 域间隔离 sid（同 worker 各域独立 sid；数据面互不触碰）──
const WF_SID = "04d59cc2-af1f-4a8b-b2d4-88f3e1b5c022";
const SMD_SID = "03a1c2f4-5b6d-4e7f-8a9b-0c1d2e3f4a5b";
const MS_SID = "05e60dd3-b02a-4b9c-a3e5-9904f2c6d133";
const LC_SID = "07a82ff5-d24c-4dbe-bc07-bb26b4e8f355";
const LC_OTHER_SID = "07a82ff5-d24c-4dbe-bc07-bb26b4e8f356";
const CO_SID = "01a26ff7-7cba-77c1-b1f8-8fcf7d103167";
const RUN_ID = "wf2-1797174961944-a1b2c3d4e5f6";

/** global-setup 钉好的测试数据根（C-proc-26 白名单内，测试可写）。 */
const dataDir = process.env.TAIJI_AGENT_DATA_DIR ?? "";
const lcRunsDir = join(dataDir, "ext-sessions", LC_SID, "workflow", "runs");
const lcSessionTree = join(dataDir, "ext-sessions", LC_SID);

type NotifyRecord = {
	type: string;
	text: string;
};

// ═══ 域 B1 helpers：/workflows handler ═══

function summaryRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		runId: "wf2-1797174960000-a1b2c3d4e5f6",
		name: "demo",
		lifecycle: "running",
		elapsedMs: 100,
		usage: { input: 1, output: 2, totalTokens: 3 },
		journalPath: "/tmp/journal.jsonl",
		...overrides,
	};
}

/** fake 引擎：默认空 run 集，用例按需覆写。 */
function wfFakeEngine(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		listSummaries: vi.fn(() => [] as unknown[]),
		abortRun: vi.fn(async () => {}),
		resumeRun: vi.fn(async () => ({ runId: "wf2-1797174960000-a1b2c3d4e5f6" })),
		...overrides,
	};
}

type WorkflowCommandsHarness = {
	commands: Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<void>>;
	completions?: (prefix: string) => Completion[] | null;
};

type Completion = { value: string; label: string; description: string };

function captureWorkflowCommands(engine: Record<string, unknown>, mainSessionId: string = WF_SID): WorkflowCommandsHarness {
	const commands = new Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<void>>();
	let completions: ((prefix: string) => Completion[] | null) | undefined;
	const pi = {
		registerCommand: (name: string, opts: { handler?: (args: string, ctx: ExtensionCommandContext) => Promise<void>; getArgumentCompletions?: (prefix: string) => Completion[] | null }) => {
			if (name === "workflows") {
				commands.set(name, opts.handler as (args: string, ctx: ExtensionCommandContext) => Promise<void>);
				completions = opts.getArgumentCompletions;
			}
		},
	} as unknown as ExtensionAPI;
	processSlot().assembly = { engine: engine as never, mainSessionId };
	registerWorkflow2Commands(pi);
	return { commands, completions };
}

function wfFakeCtx(mode: "rpc" | "tui", notify: NotifyRecord[], selectImpl?: (title: string, entries: string[]) => Promise<string | undefined>): ExtensionCommandContext {
	return {
		mode,
		ui: { notify: (text: string, type: string) => notify.push({ type, text }), select: selectImpl },
		sessionManager: { getSessionId: () => WF_SID },
	} as unknown as ExtensionCommandContext;
}

// ═══ 域 B2 helpers：/subagent-model runId 域 ═══

/** 重置模型 Service 单例槽（setter 不接受 null，测试清理用 Symbol 直写）。 */
function resetModelServiceSlot(): void {
	const slot = Reflect.get(globalThis, Symbol.for(GLOBAL_SLOT_KEYS.modelService)) as { current: unknown } | undefined;
	if (slot) slot.current = null;
}

type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;

function captureModelSwitchHandler(): CommandHandler {
	const commands = new Map<string, CommandHandler>();
	const pi = {
		registerCommand: (name: string, opts: { handler?: CommandHandler }) => {
			commands.set(name, opts.handler as CommandHandler);
		},
	} as unknown as ExtensionAPI;
	processSlot().assembly = {
		engine: { setModel: vi.fn(async () => {}) } as never,
		mainSessionId: MS_SID,
	};
	registerWorkflow2Commands(pi);
	const handler = commands.get("subagent-model");
	if (handler === undefined) throw new Error("subagent-model handler not registered");
	return handler;
}

function msFakeCtx(notify: (text: string, type: string) => void): ExtensionCommandContext {
	return {
		mode: "rpc",
		ui: { notify },
		sessionManager: { getSessionId: () => MS_SID },
	} as unknown as ExtensionCommandContext;
}

function msResultsDir(): string {
	return getSubagentModelSwitchResultsDir(MS_SID);
}

function readEnvelope(requestId: string): Record<string, unknown> | undefined {
	const path = join(msResultsDir(), `${requestId}.json`);
	if (!existsSync(path)) return undefined;
	return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

// ═══ 域 B3 helpers：生命周期挂点 ═══

type AnyHandler = (...args: never[]) => unknown;

type LifecycleHarness = {
	handlers: Map<string, AnyHandler[]>;
	engine: Record<string, unknown>;
};

/** 可观测 fake 引擎（本域只消费这六个方法）。 */
function lcFakeEngine(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		markHealthy: vi.fn(),
		markUnhealthy: vi.fn(),
		interruptRun: vi.fn(async () => {}),
		activeRunIds: vi.fn(() => [] as string[]),
		redeliverSettlement: vi.fn(() => false),
		listSummaries: vi.fn(() => []),
		...overrides,
	};
}

function setupLifecycle(engine: Record<string, unknown>, mainSessionId: string | null = LC_SID): LifecycleHarness {
	const handlers = new Map<string, AnyHandler[]>();
	const pi = {
		on: (event: string, handler: AnyHandler) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
	} as unknown as ExtensionAPI;
	// null 哨兵 = 未绑定（显式 undefined 会吃掉默认参数）
	processSlot().assembly = { engine: engine as never, mainSessionId: mainSessionId === null ? undefined : mainSessionId };
	setupWorkflow2Lifecycle(pi, { assembleSession: async () => {} });
	return { handlers, engine };
}

function lcFakeCtx(sid: string = LC_SID): ExtensionContext {
	return {
		cwd: dataDir,
		mode: "tui",
		sessionManager: { getSessionId: () => sid },
		ui: { notify: vi.fn(), setWidget: vi.fn() },
	} as unknown as ExtensionContext;
}

/** 派发全部同名 handler（pi 多 handler 并存语义）。 */
async function dispatch(handlers: Map<string, AnyHandler[]>, event: string, ...args: unknown[]): Promise<void> {
	for (const handler of handlers.get(event) ?? []) {
		await (handler as (...a: unknown[]) => unknown)(...args);
	}
}

/** 写一条 journal（events 逐行 JSON）。 */
function seedJournal(runId: string, events: Array<Record<string, unknown>> | string): void {
	mkdirSync(lcRunsDir, { recursive: true });
	const body =
		typeof events === "string"
			? events
			: `${events.map((e) => JSON.stringify({ v: 1, ts: 1700000000000, ...e })).join("\n")}\n`;
	writeFileSync(join(lcRunsDir, `${runId}.jsonl`), body, "utf8");
}

function createdEvent(runId: string): Record<string, unknown> {
	return { seq: 1, type: "run.created", runId, mainSessionId: LC_SID, workflowName: "demo", displayScriptPath: "/tmp/demo.js", scriptSource: "log(1);", args: {} };
}

/** 用例唯一 runId（lifecycle.ts 的 notifiedRunIds 去重窗是模块级 Set，跨用例共享——
 * 各用例必须持独立 id 才能让对账断言有意义）。 */
let runIdSeq = 0;
function uniqueRunId(): string {
	runIdSeq += 1;
	return `wf2-${1797174960000 + runIdSeq}-${runIdSeq.toString(16).padStart(12, "0")}`;
}

/** 收尾微任务（attachWorkflow2Tray 的 queueMicrotask 推送链）。 */
async function flushTrayMicrotask(): Promise<void> {
	await new Promise<void>((resolve) => queueMicrotask(resolve));
}

// ═══ 合并钩子（三域幂等合集；各域测试自带状态装配）═══

beforeEach(() => {
	if (dataDir === "") throw new Error("test-guard global-setup must pin TAIJI_AGENT_DATA_DIR before this file runs");
	_resetWorkflow2AssemblyForTest();
	resetModelServiceSlot();
	openWorkflowsRunPanel.mockClear();
	rmSync(msResultsDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	rmSync(lcSessionTree, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

afterEach(async () => {
	_resetWorkflow2AssemblyForTest();
	resetModelServiceSlot();
	rmSync(msResultsDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	rmSync(lcSessionTree, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	await flushTrayMicrotask();
});

// ═══ 域 B1 用例：/workflows handler + 补全（原 commands-workflows-handler.test.ts）═══
describe("/workflows handler — RPC 共享命令面", () => {
	it("pause 动词 → 已废弃指路通知（不触引擎）", async () => {
		const engine = wfFakeEngine();
		const { commands } = captureWorkflowCommands(engine);
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("pause", wfFakeCtx("rpc", notify));
		expect(notify[0]?.text).toContain("/workflows pause is removed");
		expect(engine.listSummaries).not.toHaveBeenCalled();
	});

	it("空参 + 空 run 集 → 空态指引", async () => {
		const { commands } = captureWorkflowCommands(wfFakeEngine());
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("", wfFakeCtx("rpc", notify));
		expect(notify[0]?.text).toContain("No workflow runs in this session yet.");
	});

	it("空参 + 有 run → 清单渲染（outcome / scriptOutcomeTag / 用法提示）", async () => {
		const rows = [
			summaryRow({ runId: "wf2-1797174960000-a1b2c3d4e5f6", outcome: "done", scriptOutcomeTag: "partial" }),
			summaryRow({ runId: "wf2-1797174961000-b2c3d4e5f6a1", lifecycle: "interrupted" }),
		];
		const { commands } = captureWorkflowCommands(wfFakeEngine({ listSummaries: vi.fn(() => rows) }));
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("", wfFakeCtx("rpc", notify));
		const text = notify[0]?.text ?? "";
		expect(text).toContain("Workflow runs (2):");
		expect(text).toContain("wf2-1797174960000-a1b2c3d4e5f6 [running/done] demo tokens=3 script:partial");
		expect(text).toContain("wf2-1797174961000-b2c3d4e5f6a1 [interrupted] demo tokens=3");
		expect(text).toContain("Use /workflows abort <runId> or /workflows resume <runId> [model].");
	});

	it("abort：合法 runId → 引擎 abort + settled 通知", async () => {
		const engine = wfFakeEngine();
		const { commands } = captureWorkflowCommands(engine);
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("abort wf2-1797174960000-a1b2c3d4e5f6", wfFakeCtx("rpc", notify));
		expect(engine.abortRun).toHaveBeenCalledWith(WF_SID, "wf2-1797174960000-a1b2c3d4e5f6", "aborted via /workflows abort");
		expect(notify[0]?.text).toContain("settled as cancelled");
	});

	it("abort：runId 缺失 / 非法形态 → usage 通知（不触引擎）", async () => {
		const engine = wfFakeEngine();
		const { commands } = captureWorkflowCommands(engine);
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("abort", wfFakeCtx("rpc", notify));
		expect(notify[0]?.text).toContain("Usage: /workflows abort <runId>");
		expect(notify[0]?.text).toContain("wf2-<ts>-<rand>");
		await commands.get("workflows")!("abort not-a-run-id", wfFakeCtx("rpc", notify));
		expect(notify[1]?.text).toContain("Usage: /workflows abort <runId>");
		expect(engine.abortRun).not.toHaveBeenCalled();
	});

	it("abort：引擎拒绝 → 错误文本原样通知（结构化 message 不丢）", async () => {
		const engine = wfFakeEngine({
			abortRun: vi.fn(async () => {
				throw new Error("[member_still_running] 1 member(s) still running");
			}),
		});
		const { commands } = captureWorkflowCommands(engine);
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("abort wf2-1797174960000-a1b2c3d4e5f6", wfFakeCtx("rpc", notify));
		expect(notify[0]?.text).toContain("[member_still_running]");
	});

	it("resume：runId + 可选 model 透传引擎；缺 runId / 非法 → usage 通知", async () => {
		const engine = wfFakeEngine();
		const { commands } = captureWorkflowCommands(engine);
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("resume wf2-1797174960000-a1b2c3d4e5f6 p/m", wfFakeCtx("rpc", notify));
		expect(engine.resumeRun).toHaveBeenCalledWith({ mainSessionId: WF_SID, runId: "wf2-1797174960000-a1b2c3d4e5f6", model: "p/m" });
		expect(notify[0]?.text).toContain("resumed");

		await commands.get("workflows")!("resume", wfFakeCtx("rpc", notify));
		expect(notify[1]?.text).toContain("Usage: /workflows resume <runId>");
		await commands.get("workflows")!("resume wf2-bad", wfFakeCtx("rpc", notify));
		expect(notify[2]?.text).toContain("Usage: /workflows resume <runId>");
	});

	it("abort：引擎结构化拒绝（Workflow2Error）→ message 原样通知（commandErrorText 结构化臂）", async () => {
		const engine = wfFakeEngine({
			abortRun: vi.fn(async () => {
				throw new Workflow2Error("already_terminal", "run already terminal; nothing to abort");
			}),
		});
		const { commands } = captureWorkflowCommands(engine);
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("abort wf2-1797174960000-a1b2c3d4e5f6", wfFakeCtx("rpc", notify));
		expect(notify[0]?.text).toBe("[already_terminal] run already terminal; nothing to abort");
	});

	it("resume：引擎拒绝 → 错误文本通知；未知动词 → unknown subcommand", async () => {
		const engine = wfFakeEngine({
			resumeRun: vi.fn(async () => {
				throw new Error("[args_mismatch] first-frame args mismatch");
			}),
		});
		const { commands } = captureWorkflowCommands(engine);
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("resume wf2-1797174960000-a1b2c3d4e5f6", wfFakeCtx("rpc", notify));
		expect(notify[0]?.text).toContain("[args_mismatch]");
		await commands.get("workflows")!("bogus", wfFakeCtx("rpc", notify));
		expect(notify[1]?.text).toContain('Unknown subcommand "bogus"');
	});
});

describe("/workflows handler — TUI 面板分派", () => {
	it("无参 + 空 run 集 → 空态通知，不开面板", async () => {
		const { commands } = captureWorkflowCommands(wfFakeEngine());
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("", wfFakeCtx("tui", notify));
		expect(notify[0]?.text).toContain("No workflow runs in this session yet.");
		expect(openWorkflowsRunPanel).not.toHaveBeenCalled();
	});

	it("无参 + 恰 1 run → 直开该 run 面板", async () => {
		const rows = [summaryRow()];
		const { commands } = captureWorkflowCommands(wfFakeEngine({ listSummaries: vi.fn(() => rows) }));
		await commands.get("workflows")!("", wfFakeCtx("tui", []));
		expect(openWorkflowsRunPanel).toHaveBeenCalledTimes(1);
		expect(openWorkflowsRunPanel).toHaveBeenCalledWith(expect.objectContaining({ runId: "wf2-1797174960000-a1b2c3d4e5f6", mainSessionId: WF_SID }));
	});

	it("无参 + 多 run → ctx.ui.select 选择后开面板；取消/无效选择不开", async () => {
		const rows = [summaryRow(), summaryRow({ runId: "wf2-1797174961000-b2c3d4e5f6a1", lifecycle: "interrupted" })];
		const { commands } = captureWorkflowCommands(wfFakeEngine({ listSummaries: vi.fn(() => rows) }));
		const entries: string[] = [];
		const selectImpl = async (_title: string, options: string[]): Promise<string | undefined> => {
			entries.push(...options);
			return options[1];
		};
		await commands.get("workflows")!("", wfFakeCtx("tui", [], selectImpl));
		expect(openWorkflowsRunPanel).toHaveBeenCalledWith(expect.objectContaining({ runId: "wf2-1797174961000-b2c3d4e5f6a1" }));
		// 选择条目按 completionOrder（running 先行）渲染，副文本含 lifecycle 与短 id
		expect(entries[0]).toContain("demo [running]");

		// 取消选择（undefined）→ 不开面板
		openWorkflowsRunPanel.mockClear();
		await commands.get("workflows")!("", wfFakeCtx("tui", [], async () => undefined));
		expect(openWorkflowsRunPanel).not.toHaveBeenCalled();

		// 选择值不在条目集（indexOf -1）→ 不开面板
		await commands.get("workflows")!("", wfFakeCtx("tui", [], async () => "ghost-entry"));
		expect(openWorkflowsRunPanel).not.toHaveBeenCalled();
	});

	it("单 token 精确 runId → 直开；唯一前缀 → 直开", async () => {
		const rows = [summaryRow({ runId: "wf2-1797174960000-a1b2c3d4e5f6" }), summaryRow({ runId: "wf2-1797174961000-b2c3d4e5f6a1" })];
		const { commands } = captureWorkflowCommands(wfFakeEngine({ listSummaries: vi.fn(() => rows) }));
		await commands.get("workflows")!("wf2-1797174961000-b2c3d4e5f6a1", wfFakeCtx("tui", []));
		expect(openWorkflowsRunPanel).toHaveBeenCalledWith(expect.objectContaining({ runId: "wf2-1797174961000-b2c3d4e5f6a1" }));
		await commands.get("workflows")!("wf2-1797174961000", wfFakeCtx("tui", []));
		expect(openWorkflowsRunPanel).toHaveBeenLastCalledWith(expect.objectContaining({ runId: "wf2-1797174961000-b2c3d4e5f6a1" }));
	});

	it("单 token 歧义前缀 → warning 列候选不开面板；零匹配 → warning", async () => {
		const rows = [
			summaryRow({ runId: "wf2-1797174960000-a1b2c3d4e5f6" }),
			summaryRow({ runId: "wf2-1797174960000-ffffffffffff" }),
		];
		const { commands } = captureWorkflowCommands(wfFakeEngine({ listSummaries: vi.fn(() => rows) }));
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("wf2-1797174960000", wfFakeCtx("tui", notify));
		expect(notify[0]?.type).toBe("warning");
		expect(notify[0]?.text).toContain("ambiguous");
		expect(notify[0]?.text).toContain("2 runs share this prefix");
		expect(openWorkflowsRunPanel).not.toHaveBeenCalled();

		await commands.get("workflows")!("wf2-9999999999999", wfFakeCtx("tui", notify));
		expect(notify[1]?.text).toContain("No workflow run matches 'wf2-9999999999999'");
		expect(openWorkflowsRunPanel).not.toHaveBeenCalled();
	});

	it("TUI abort/resume 动词不进面板通道（落共享命令面，RPC/TUI 同语义）", async () => {
		const engine = wfFakeEngine();
		const { commands } = captureWorkflowCommands(engine);
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("abort wf2-1797174960000-a1b2c3d4e5f6", wfFakeCtx("tui", notify));
		expect(openWorkflowsRunPanel).not.toHaveBeenCalled();
		expect(engine.abortRun).toHaveBeenCalledTimes(1);
		expect(notify[0]?.text).toContain("settled as cancelled");
	});

	it("面板打开兜底：openWorkflowsRunPanel 抛错 → error notify（不炸命令通道）", async () => {
		const rows = [summaryRow()];
		const { commands } = captureWorkflowCommands(wfFakeEngine({ listSummaries: vi.fn(() => rows) }));
		openWorkflowsRunPanel.mockRejectedValueOnce(new Error("journal unreadable"));
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("", wfFakeCtx("tui", notify));
		expect(notify[0]?.type).toBe("error");
		expect(notify[0]?.text).toContain("Cannot open workflow panel");
		expect(notify[0]?.text).toContain("journal unreadable");
	});
});

describe("/workflows getArgumentCompletions", () => {
	it("装配缺席 → null（catch 臂；一级动词不弹）", () => {
		const { completions } = captureWorkflowCommands(wfFakeEngine());
		_resetWorkflow2AssemblyForTest();
		expect(completions?.("abort ")).toBeNull();
	});

	it("abort/resume 二级补全按 lifecycle 分组序回引擎 run 集", () => {
		const rows = [
			summaryRow({ runId: "wf2-1797174960000-a1b2c3d4e5f6", lifecycle: "running" }),
			summaryRow({ runId: "wf2-1797174961000-b2c3d4e5f6a1", lifecycle: "terminal" }),
		];
		const { completions } = captureWorkflowCommands(wfFakeEngine({ listSummaries: vi.fn(() => rows) }));
		expect(completions?.("abort ")?.map((c) => c.value)).toEqual([
			"abort wf2-1797174960000-a1b2c3d4e5f6",
			"abort wf2-1797174961000-b2c3d4e5f6a1",
		]);
		const resume = completions?.("resume ");
		expect(resume?.[0]?.description).toBe("resume");
	});

	it("一级动词补全：空前缀全给；部分输入过滤；其余前缀 null", () => {
		const { completions } = captureWorkflowCommands(wfFakeEngine());
		expect(completions?.("")?.map((c) => c.value)).toEqual(["abort ", "resume "]);
		expect(completions?.("ab")?.map((c) => c.value)).toEqual(["abort "]);
		expect(completions?.("resu")?.map((c) => c.value)).toEqual(["resume "]);
		expect(completions?.("xyz")).toBeNull();
		// runId 直输通道：非空前缀返回 null（Enter 直执语义）
		expect(completions?.("wf2-1797174960000-a1b2")).toBeNull();
	});
});

// ═══ 域 B2 用例：/subagent-model runId 域（原 commands-subagent-model-switch.test.ts）═══
describe("/subagent-model runId 域成功链路", () => {
	it("setModel 成功：workflow-run scope 信封 + notify ok 回执 + 引擎 5 参调用", async () => {
		const handler = captureModelSwitchHandler();
		const notifies: string[] = [];
		await handler(
			JSON.stringify({ requestId: "req-model-1", runId: RUN_ID, provider: "p1", modelId: "m1" }),
			msFakeCtx((text, type) => notifies.push(`${type}:${text}`)),
		);

		const engine = processSlot().assembly?.engine as { setModel: ReturnType<typeof vi.fn> };
		expect(engine.setModel).toHaveBeenCalledWith(MS_SID, RUN_ID, "p1", "m1", undefined);

		const envelope = readEnvelope("req-model-1");
		expect(envelope?.scope).toBe("workflow-run");
		const aggregate = envelope?.aggregate as {
			members: Array<{ runId: string; state: string; effectiveModel: { provider: string; modelId: string } }>;
			failures: unknown[];
			summary: string;
		};
		expect(aggregate.members).toHaveLength(1);
		expect(aggregate.members[0]).toMatchObject({
			runId: RUN_ID,
			state: "switched",
			effectiveModel: { provider: "p1", modelId: "m1" },
		});
		expect(aggregate.failures).toEqual([]);
		expect(aggregate.summary).toContain("workflow run");
		expect(notifies).toEqual([`info:Model switch applied (request req-model-1).`]);
	});

	it("thinkingLevel 透传：引擎第 5 参 + 信封 effectiveThinkingLevel", async () => {
		const handler = captureModelSwitchHandler();
		await handler(
			JSON.stringify({ requestId: "req-model-2", runId: RUN_ID, provider: "p1", modelId: "m1", thinkingLevel: "high" }),
			msFakeCtx(() => {}),
		);
		const engine = processSlot().assembly?.engine as { setModel: ReturnType<typeof vi.fn> };
		expect(engine.setModel).toHaveBeenCalledWith(MS_SID, RUN_ID, "p1", "m1", "high");
		const aggregate = (readEnvelope("req-model-2")?.aggregate ?? {}) as {
			members: Array<{ effectiveThinkingLevel?: string }>;
		};
		expect(aggregate.members[0]?.effectiveThinkingLevel).toBe("high");
	});

	it("派发侧 override 登记：ModelConfigService.setModelOverride 收到覆盖值", async () => {
		const handler = captureModelSwitchHandler();
		const setModelOverride = vi.fn();
		setModelConfigService({ setModelOverride } as never);
		await handler(
			JSON.stringify({ requestId: "req-model-3", runId: RUN_ID, provider: "p1", modelId: "m1", thinkingLevel: "low" }),
			msFakeCtx(() => {}),
		);
		expect(setModelOverride).toHaveBeenCalledTimes(1);
		const [runId, override] = setModelOverride.mock.calls[0] as [string, Record<string, unknown>];
		expect(runId).toBe(RUN_ID);
		expect(override.ref).toEqual({ provider: "p1", modelId: "m1" });
		expect(override.thinkingLevel).toBe("low");
		expect(typeof override.setAt).toBe("number");
	});

	it("override 登记抛错 → 留痕不冒泡（切换已记录，信封仍是成功域）", async () => {
		const handler = captureModelSwitchHandler();
		const setModelOverride = vi.fn(() => {
			throw new Error("override registry busy");
		});
		setModelConfigService({ setModelOverride } as never);
		const notifies: string[] = [];
		await handler(
			JSON.stringify({ requestId: "req-model-4", runId: RUN_ID, provider: "p1", modelId: "m1" }),
			msFakeCtx((text, type) => notifies.push(`${type}:${text}`)),
		);
		expect(readEnvelope("req-model-4")?.scope).toBe("workflow-run");
		expect(notifies).toEqual(["info:Model switch applied (request req-model-4)."]);
	});

	it("ui 通知通道缺席（notify 抛错）→ 信封已落盘，留痕不冒泡", async () => {
		const handler = captureModelSwitchHandler();
		await handler(
			JSON.stringify({ requestId: "req-model-5", runId: RUN_ID, provider: "p1", modelId: "m1" }),
			msFakeCtx(() => {
				throw new Error("ui channel gone");
			}),
		);
		expect(readEnvelope("req-model-5")?.scope).toBe("workflow-run");
	});

	it("runId 形态非法 → invalid_params 错误信封（runId 域入口校验，引擎零触碰）", async () => {
		const handler = captureModelSwitchHandler();
		await handler(
			JSON.stringify({ requestId: "req-model-7", runId: "not-a-wf2-id", provider: "p1", modelId: "m1" }),
			msFakeCtx(() => {}),
		);
		const envelope = readEnvelope("req-model-7");
		expect(envelope?.scope).toBe("error");
		expect((envelope?.error as { code?: string }).code).toBe("invalid_params");
		const engine = processSlot().assembly?.engine as { setModel: ReturnType<typeof vi.fn> };
		expect(engine.setModel).not.toHaveBeenCalled();
	});

	it("provider/modelId 缺失 → delegate 分流（record 域单实现自验并落错误信封，引擎零触碰）", async () => {
		const handler = captureModelSwitchHandler();
		await handler(
			JSON.stringify({ requestId: "req-model-8", runId: RUN_ID }),
			msFakeCtx(() => {}),
		);
		const engine = processSlot().assembly?.engine as { setModel: ReturnType<typeof vi.fn> };
		expect(engine.setModel).not.toHaveBeenCalled();
		// delegate 通道的 record 域单实现按自身协议校验（缺 provider → invalid_payload），
		// 信封键同用 requestId——runId 域未介入
		const envelope = readEnvelope("req-model-8");
		expect(envelope?.scope).toBe("error");
		expect((envelope?.error as { code?: string }).code).toBe("invalid_payload");
	});

	it("信箱目录被文件占据 → 信封写失败留痕不冒泡，回执照发", async () => {
		const handler = captureModelSwitchHandler();
		mkdirSync(dirname(msResultsDir()), { recursive: true });
		writeFileSync(msResultsDir(), "occupied");
		const notifies: string[] = [];
		await handler(
			JSON.stringify({ requestId: "req-model-9", runId: RUN_ID, provider: "p1", modelId: "m1" }),
			msFakeCtx((text, type) => notifies.push(`${type}:${text}`)),
		);
		expect(notifies).toEqual(["info:Model switch applied (request req-model-9)."]);
		expect(existsSync(join(msResultsDir(), "req-model-9.json"))).toBe(false);
	});

	it("畸形 JSON 载荷 → delegate 分流（不进 runId 域，引擎零触碰）", async () => {
		const handler = captureModelSwitchHandler();
		await handler("{oops-not-json", msFakeCtx(() => {}));
		// delegate 通道消费畸形载荷（record 域单实现 own 校验）；runId 域未介入：
		// 引擎 setModel 未被调，模型切换信箱也不落 runId 域信封。
		const engine = processSlot().assembly?.engine as { setModel: ReturnType<typeof vi.fn> };
		expect(engine.setModel).not.toHaveBeenCalled();
		expect(readEnvelope(RUN_ID)).toBeUndefined();
	});
});

// ═══ 域 B3 用例：生命周期挂点（原 lifecycle-shutdown-sweep.test.ts）═══
describe("session_start — startupSweep", () => {
	it("runs 目录缺失（从未发起）→ markHealthy，无中断", async () => {
		const engine = lcFakeEngine();
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "session_start", { type: "session_start", reason: "startup" }, lcFakeCtx());
		expect(engine.markHealthy).toHaveBeenCalledTimes(1);
		expect(engine.markUnhealthy).not.toHaveBeenCalled();
		expect(engine.interruptRun).not.toHaveBeenCalled();
		await flushTrayMicrotask();
	});

	it("reload 边沿跳过破坏性扫描（不 markHealthy 不中断）", async () => {
		const engine = lcFakeEngine();
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "session_start", { type: "session_start", reason: "reload" }, lcFakeCtx());
		expect(engine.markHealthy).not.toHaveBeenCalled();
		expect(engine.interruptRun).not.toHaveBeenCalled();
	});

	it("仍 running 的磁盘 run → 收编补写中断（startup_sweep 语义）", async () => {
		const runId = uniqueRunId();
		seedJournal(runId, [createdEvent(runId)]);
		const engine = lcFakeEngine();
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "session_start", { type: "session_start", reason: "startup" }, lcFakeCtx());
		expect(engine.markHealthy).toHaveBeenCalledTimes(1);
		expect(engine.interruptRun).toHaveBeenCalledWith(LC_SID, runId, "startup_sweep", expect.any(String));
	});

	it("单文件损坏 → 跳过记错，其余 run 照常收编", async () => {
		const corruptId = uniqueRunId();
		const goodId = uniqueRunId();
		seedJournal(corruptId, "this is not json at all\n{{{");
		seedJournal(goodId, [createdEvent(goodId)]);
		const engine = lcFakeEngine();
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "session_start", { type: "session_start", reason: "startup" }, lcFakeCtx());
		expect(engine.interruptRun).toHaveBeenCalledTimes(1);
		expect(engine.interruptRun).toHaveBeenCalledWith(LC_SID, goodId, "startup_sweep", expect.any(String));
	});

	it("收编单条抛错 → 记错继续其余（降级行为）", async () => {
		const failId = uniqueRunId();
		const goodId = uniqueRunId();
		seedJournal(failId, [createdEvent(failId)]);
		seedJournal(goodId, [createdEvent(goodId)]);
		const engine = lcFakeEngine({
			interruptRun: vi.fn(async (_sid: string, runId: string) => {
				if (runId === failId) throw new Error("journal locked");
			}),
		});
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "session_start", { type: "session_start", reason: "startup" }, lcFakeCtx());
		expect(engine.interruptRun).toHaveBeenCalledTimes(2);
		expect(engine.interruptRun).toHaveBeenCalledWith(LC_SID, goodId, "startup_sweep", expect.any(String));
	});

	it("runs 目录不可读（路径被文件占据 → ENOTDIR）→ markUnhealthy + error notify", async () => {
		mkdirSync(join(dataDir, "ext-sessions", LC_SID, "workflow"), { recursive: true });
		writeFileSync(lcRunsDir, "occupied", "utf8");
		const engine = lcFakeEngine();
		const { handlers } = setupLifecycle(engine);
		const ctx = lcFakeCtx();
		await dispatch(handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		expect(engine.markUnhealthy).toHaveBeenCalledTimes(1);
		expect(engine.markHealthy).not.toHaveBeenCalled();
		const notify = (ctx.ui as { notify: ReturnType<typeof vi.fn> }).notify;
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("Workflow storage is unreadable"), "error");
	});

	it("runs 目录父路径被文件占据（statSync ENOTDIR，非 ENOENT 臂）→ markUnhealthy + notify", async () => {
		mkdirSync(join(dataDir, "ext-sessions", LC_SID), { recursive: true });
		writeFileSync(join(dataDir, "ext-sessions", LC_SID, "workflow"), "occupied");
		const engine = lcFakeEngine();
		const { handlers } = setupLifecycle(engine);
		const ctx = lcFakeCtx();
		await dispatch(handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		expect(engine.markUnhealthy).toHaveBeenCalledTimes(1);
		expect(engine.markHealthy).not.toHaveBeenCalled();
		const notify = (ctx.ui as { notify: ReturnType<typeof vi.fn> }).notify;
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("Workflow storage is unreadable"), "error");
	});

	it("mainSessionId 非法（目录解析失败）→ markUnhealthy fail-fast", async () => {
		const engine = lcFakeEngine();
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "session_start", { type: "session_start", reason: "startup" }, lcFakeCtx("../evil"));
		expect(engine.markUnhealthy).toHaveBeenCalledTimes(1);
	});
});

describe("session_start — 装配失败降级", () => {
	it("session Service 装配抛错 → 留痕继续（bindMainSessionId + 扫描照常推进）", async () => {
		const engine = lcFakeEngine();
		const handlers = new Map<string, AnyHandler[]>();
		const pi = {
			on: (event: string, handler: AnyHandler) => {
				handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			},
		} as unknown as ExtensionAPI;
		processSlot().assembly = { engine: engine as never, mainSessionId: undefined };
		setupWorkflow2Lifecycle(pi, {
			assembleSession: async () => {
				throw new Error("service assembly exploded");
			},
		});
		await dispatch(handlers, "session_start", { type: "session_start", reason: "startup" }, lcFakeCtx());
		// 装配失败被吞；后续挂点照常推进：mainSessionId 已重绑 + 扫描已跑（缺失目录 → markHealthy）
		expect(processSlot().assembly?.mainSessionId).toBe(LC_SID);
		expect(engine.markHealthy).toHaveBeenCalledTimes(1);
		await flushTrayMicrotask();
	});
});

describe("session_shutdown / session_tree — 中断收尾", () => {
	it("非 reload 关闭：全部 running 中断（cause=shutdown）；单条失败继续其余", async () => {
		const firstId = uniqueRunId();
		const secondId = uniqueRunId();
		const engine = lcFakeEngine({
			activeRunIds: vi.fn(() => [firstId, secondId]),
			interruptRun: vi.fn(async (_sid: string, runId: string) => {
				if (runId === firstId) throw new Error("already settling");
			}),
		});
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "session_shutdown", { type: "session_shutdown", reason: "exit" });
		expect(engine.interruptRun).toHaveBeenCalledTimes(2);
		expect(engine.interruptRun).toHaveBeenCalledWith(LC_SID, secondId, "shutdown", expect.any(String));
	});

	it("reload 关闭 → 保活早退（零中断）", async () => {
		const engine = lcFakeEngine({ activeRunIds: vi.fn(() => [uniqueRunId()]) });
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "session_shutdown", { type: "session_shutdown", reason: "reload" });
		expect(engine.interruptRun).not.toHaveBeenCalled();
	});

	it("mainSessionId 未绑定 → 早退（reload 后窗口）", async () => {
		const engine = lcFakeEngine();
		const { handlers } = setupLifecycle(engine, null);
		await dispatch(handlers, "session_shutdown", { type: "session_shutdown", reason: "exit" });
		expect(engine.activeRunIds).not.toHaveBeenCalled();
	});

	it("session_tree：与非 reload 关闭同款 interrupted 收尾", async () => {
		const runId = uniqueRunId();
		const engine = lcFakeEngine({ activeRunIds: vi.fn(() => [runId]) });
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "session_tree");
		expect(engine.interruptRun).toHaveBeenCalledWith(LC_SID, runId, "shutdown", expect.any(String));
	});
});

describe("agent_settled — 通知对账", () => {
	it("终局 run：redeliver 受理成功 → 入去重窗（下一边沿跳过）", async () => {
		const runId = uniqueRunId();
		seedJournal(runId, [createdEvent(runId), { seq: 2, type: "run.settled", outcome: "done" }]);
		const engine = lcFakeEngine({ redeliverSettlement: vi.fn(() => true) });
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "agent_settled");
		await dispatch(handlers, "agent_settled");
		expect(engine.redeliverSettlement).toHaveBeenCalledTimes(1);
	});

	it("redeliver 失败 → 保持候选（下一对账边沿幂等重查）", async () => {
		const runId = uniqueRunId();
		seedJournal(runId, [createdEvent(runId), { seq: 2, type: "run.settled", outcome: "done" }]);
		const engine = lcFakeEngine({ redeliverSettlement: vi.fn(() => false) });
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "agent_settled");
		await dispatch(handlers, "agent_settled");
		expect(engine.redeliverSettlement).toHaveBeenCalledTimes(2);
	});

	it("非终局 run / 目录缺失 / 未绑定 sid → 零 redeliver", async () => {
		const runId = uniqueRunId();
		seedJournal(runId, [createdEvent(runId)]);
		const engine = lcFakeEngine();
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "agent_settled");
		expect(engine.redeliverSettlement).not.toHaveBeenCalled();

		const missing = setupLifecycle(lcFakeEngine(), LC_OTHER_SID);
		await dispatch(missing.handlers, "agent_settled");
		expect(missing.engine.redeliverSettlement).not.toHaveBeenCalled();

		const unbound = setupLifecycle(lcFakeEngine(), null);
		await dispatch(unbound.handlers, "agent_settled");
		expect(unbound.engine.redeliverSettlement).not.toHaveBeenCalled();
	});

	it("runs 目录异常（文件占据）→ 对账整体 catch 留痕不冒泡", async () => {
		mkdirSync(join(dataDir, "ext-sessions", LC_SID, "workflow"), { recursive: true });
		writeFileSync(lcRunsDir, "occupied", "utf8");
		const engine = lcFakeEngine();
		const { handlers } = setupLifecycle(engine);
		await expect(dispatch(handlers, "agent_settled")).resolves.toBeUndefined();
		expect(engine.redeliverSettlement).not.toHaveBeenCalled();
	});

	it("seed 的 runs 目录与 resolvePiWorkflowRunsDir 同源（布景自检）", () => {
		const runId = uniqueRunId();
		seedJournal(runId, [createdEvent(runId)]);
		expect(statSync(resolvePiWorkflowRunsDir(LC_SID)).isDirectory()).toBe(true);
	});
});

// ═══ 域 B4 helpers：/workflows 二级补全与命令面补支（原 commands-completion-order.test.ts）═══

type CoCompletion = { value: string; label: string; description: string };

/** 捕获 /workflows 的 getArgumentCompletions（假 pi 只留补全消费面）。 */
function coCompletions(engine: Record<string, unknown>): (prefix: string) => CoCompletion[] | null {
	const { completions } = captureWorkflowCommands(engine, CO_SID);
	if (completions === undefined) throw new Error("/workflows getArgumentCompletions not registered");
	return completions;
}

type CoHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;

function coHandler(engine: Record<string, unknown>): CoHandler {
	const { commands } = captureWorkflowCommands(engine, CO_SID);
	const handler = commands.get("workflows");
	if (handler === undefined) throw new Error("/workflows handler not registered");
	return handler;
}

type CoNotify = { text: string; type: string };

function coRpcCtx(): { ctx: ExtensionCommandContext; notifies: CoNotify[] } {
	const notifies: CoNotify[] = [];
	const ctx = {
		mode: "rpc",
		ui: { notify: (text: string, type: string) => notifies.push({ text, type }) },
		sessionManager: { getSessionId: () => CO_SID },
	} as unknown as ExtensionCommandContext;
	return { ctx, notifies };
}

function coTuiCtx(select?: (title: string, entries: string[]) => Promise<string | undefined>): { ctx: ExtensionCommandContext; notifies: CoNotify[] } {
	const notifies: CoNotify[] = [];
	const ctx = {
		mode: "tui",
		ui: { notify: (text: string, type: string) => notifies.push({ text, type }), ...(select ? { select } : {}) },
		sessionManager: { getSessionId: () => CO_SID },
	} as unknown as ExtensionCommandContext;
	return { ctx, notifies };
}

const row = (over: Record<string, unknown> = {}) => ({
	runId: "wf2-1797174961944-bb57f5fb0c5c",
	lifecycle: "running",
	name: "review-fix-loop",
	usage: { totalTokens: 321 },
	...over,
});

// ═══ 域 B4 用例：/workflows 二级补全排序（原 commands-completion-order.test.ts）═══
describe("/workflows 二级补全排序", () => {
	it("running → interrupted → terminal 分组，组内 createdAt（runId 内嵌时间戳）倒序", () => {
		const listSummaries = vi.fn(() => [
			{ runId: "wf2-1797174960000-oldterminal", lifecycle: "terminal", name: "old-terminal" },
			{ runId: "wf2-1797174962000-interrupted", lifecycle: "interrupted", name: "mid" },
			{ runId: "wf2-1797174961000-running", lifecycle: "running", name: "live" },
			{ runId: "wf2-1797174963000-newterminal", lifecycle: "terminal", name: "new-terminal" },
		]);

		const completions = coCompletions(wfFakeEngine({ listSummaries }))("abort ");
		expect(completions).not.toBeNull();
		expect(completions!.map((c) => c.value)).toEqual([
			"abort wf2-1797174961000-running",
			"abort wf2-1797174962000-interrupted",
			"abort wf2-1797174963000-newterminal",
			"abort wf2-1797174960000-oldterminal",
		]);
	});

	it("一级补全仍是 abort / resume（无前缀时才提供）", () => {
		const completions = coCompletions(wfFakeEngine());
		expect(completions("")?.map((c) => c.value)).toEqual(["abort ", "resume "]);
	});
});

// ── /workflows 命令面：RPC 共享命令面 + TUI 面板通道（api.md 命令契约）──────────

describe("/workflows RPC 共享命令面", () => {
	it("pause 已废弃：指路 abort/resume，不触碰引擎", async () => {
		const engine = wfFakeEngine();
		const { ctx, notifies } = coRpcCtx();
		await coHandler(engine)("pause wf2-1797174961944-bb57f5fb0c5c", ctx);
		expect(notifies).toHaveLength(1);
		expect(notifies[0]!.text).toContain("/workflows pause is removed");
		expect(engine.abortRun).not.toHaveBeenCalled();
	});

	it("空参：零 run 提示 / 多 run 列表行（lifecycle/outcome、tokens、script 标签）+ 用法尾注", async () => {
		const listSummaries = vi.fn();
		const engine = wfFakeEngine({ listSummaries });
		const handler = coHandler(engine);
		let { ctx, notifies } = coRpcCtx();
		listSummaries.mockReturnValueOnce([]);
		await handler("", ctx);
		expect(notifies[0]!.text).toBe("No workflow runs in this session yet. Start one with workflow_run.");

		({ ctx, notifies } = coRpcCtx());
		listSummaries.mockReturnValueOnce([
			row(),
			row({ runId: "wf2-1797174962000-aaaaaaaaaaaa", lifecycle: "terminal", outcome: "failed", scriptOutcomeTag: "status=error" }),
		]);
		await handler("   ", ctx);
		expect(notifies[0]!.text).toContain("Workflow runs (2):");
		expect(notifies[0]!.text).toContain("wf2-1797174961944-bb57f5fb0c5c [running] review-fix-loop tokens=321");
		expect(notifies[0]!.text).toContain("wf2-1797174962000-aaaaaaaaaaaa [terminal/failed] review-fix-loop tokens=321 script:status=error");
		expect(notifies[0]!.text).toContain("Use /workflows abort <runId> or /workflows resume <runId> [model].");
	});

	it("abort：缺 runId / 非 wf2 id → usage；成功 → cancelled 文案 + 引擎入参；引擎拒绝 → 错误原文", async () => {
		const abortRun = vi.fn(async (..._args: unknown[]) => {});
		const engine = wfFakeEngine({ abortRun });
		const handler = coHandler(engine);
		let { ctx, notifies } = coRpcCtx();
		await handler("abort", ctx);
		expect(notifies[0]!.text).toContain("Usage: /workflows abort <runId>");
		({ ctx, notifies } = coRpcCtx());
		await handler("abort not-a-wf2", ctx);
		expect(notifies[0]!.text).toContain("run ids look like wf2-<ts>-<rand>");

		({ ctx, notifies } = coRpcCtx());
		await handler("abort wf2-1797174961944-bb57f5fb0c5c", ctx);
		expect(notifies[0]!.text).toBe("Run wf2-1797174961944-bb57f5fb0c5c settled as cancelled (in-flight steps converged).");
		expect(abortRun).toHaveBeenCalledWith(CO_SID, "wf2-1797174961944-bb57f5fb0c5c", "aborted via /workflows abort");

		abortRun.mockImplementationOnce(async () => {
			throw new Workflow2Error("run_not_active", "already terminal");
		});
		({ ctx, notifies } = coRpcCtx());
		await handler("abort wf2-1797174961944-bb57f5fb0c5c", ctx);
		expect(notifies[0]!.text).toBe("[run_not_active] already terminal");
	});

	it("resume：缺 runId → usage；成功（可选 model 透传）→ 文案 + 引擎入参；引擎拒绝 → 错误原文", async () => {
		const resumeRun = vi.fn(async (..._args: unknown[]) => {});
		const engine = wfFakeEngine({ resumeRun });
		const handler = coHandler(engine);
		let { ctx, notifies } = coRpcCtx();
		await handler("resume", ctx);
		expect(notifies[0]!.text).toContain("Usage: /workflows resume <runId> [model]");

		({ ctx, notifies } = coRpcCtx());
		await handler("resume wf2-1797174961944-bb57f5fb0c5c p/m2", ctx);
		expect(notifies[0]!.text).toContain("resumed (settled steps replay from cache, the frontier re-dispatches)");
		expect(resumeRun).toHaveBeenCalledWith({ mainSessionId: CO_SID, runId: "wf2-1797174961944-bb57f5fb0c5c", model: "p/m2" });

		resumeRun.mockImplementationOnce(async () => {
			throw new Error("journal corrupted");
		});
		({ ctx, notifies } = coRpcCtx());
		await handler("resume wf2-1797174961944-bb57f5fb0c5c", ctx);
		expect(notifies[0]!.text).toBe("journal corrupted");
	});

	it("未知子命令 → usage", async () => {
		const { ctx, notifies } = coRpcCtx();
		await coHandler(wfFakeEngine())("frobnicate", ctx);
		expect(notifies[0]!.text).toContain('Unknown subcommand "frobnicate"');
	});
});

describe("/workflows 补全边界", () => {
	it("resume <prefix> 二级补全同样按 lifecycle 分组；引擎异常 → null；非动词前缀 → null", () => {
		const listSummaries = vi.fn();
		const completions = coCompletions(wfFakeEngine({ listSummaries }));
		listSummaries.mockReturnValueOnce([row({ runId: "wf2-1797174962000-b", lifecycle: "interrupted" }), row({ runId: "wf2-1797174961000-a" })]);
		expect(completions("resume ")!.map((c) => c.value)).toEqual(["resume wf2-1797174961000-a", "resume wf2-1797174962000-b"]);

		listSummaries.mockImplementationOnce(() => {
			throw new Error("engine not assembled");
		});
		expect(completions("abort ")).toBeNull();
		listSummaries.mockReturnValue([]);

		expect(completions("res")).toEqual([expect.objectContaining({ value: "resume " })]);
		expect(completions("ab")).toEqual([expect.objectContaining({ value: "abort " })]);
		expect(completions("wf2-1797")).toBeNull();
	});
});

describe("/workflows TUI 面板通道", () => {
	it("空参：零 run 提示不打开；恰 1 run 直开；多 run 经 select 选择后打开（取消/无效选择不打开）", async () => {
		const listSummaries = vi.fn();
		const handler = coHandler(wfFakeEngine({ listSummaries }));
		let { ctx, notifies } = coTuiCtx();
		listSummaries.mockReturnValueOnce([]);
		await handler("", ctx);
		expect(notifies[0]!.text).toContain("No workflow runs in this session yet");
		expect(openWorkflowsRunPanel).not.toHaveBeenCalled();

		({ ctx, notifies } = coTuiCtx());
		listSummaries.mockReturnValueOnce([row()]);
		await handler("", ctx);
		expect(openWorkflowsRunPanel).toHaveBeenCalledTimes(1);
		expect(openWorkflowsRunPanel).toHaveBeenCalledWith(expect.objectContaining({ runId: "wf2-1797174961944-bb57f5fb0c5c", mainSessionId: CO_SID, engine: expect.objectContaining({ listSummaries }), subscribeJournal: expect.any(Function), ctx }));

		openWorkflowsRunPanel.mockClear();
		const older = row({ runId: "wf2-1797174961000-aaaaaaaaaaaa", lifecycle: "terminal", outcome: "done", usage: { totalTokens: 10 } });
		listSummaries.mockReturnValue([row(), older]);
		({ ctx, notifies } = coTuiCtx(async (title, entries) => {
			expect(title).toBe("Select workflow:");
			expect(entries[1]).toBe("review-fix-loop [terminal/done] · 10 tok · (wf2-17971749)");
			return entries[1]!;
		}));
		await handler("", ctx);
		expect(openWorkflowsRunPanel).toHaveBeenCalledWith(expect.objectContaining({ runId: "wf2-1797174961000-aaaaaaaaaaaa" }));

		openWorkflowsRunPanel.mockClear();
		({ ctx } = coTuiCtx(async () => undefined));
		await handler("", ctx);
		expect(openWorkflowsRunPanel).not.toHaveBeenCalled();
		({ ctx } = coTuiCtx(async () => "not-an-entry"));
		await handler("", ctx);
		expect(openWorkflowsRunPanel).not.toHaveBeenCalled();
	});

	it("单 token：精确 / 唯一前缀直开；歧义只报候选；零匹配只提示", async () => {
		const a = row({ runId: "wf2-1797174961000-aaaaaaaaaaaa" });
		const b = row({ runId: "wf2-1797174962000-bbbbbbbbbbbb", name: "second" });
		const listSummaries = vi.fn(() => [b, a]);
		const handler = coHandler(wfFakeEngine({ listSummaries }));

		let { ctx, notifies } = coTuiCtx();
		await handler("wf2-1797174962000-bbbbbbbbbbbb", ctx);
		expect(openWorkflowsRunPanel).toHaveBeenCalledWith(expect.objectContaining({ runId: b.runId }));

		({ ctx } = coTuiCtx());
		await handler("wf2-1797174961000", ctx);
		expect(openWorkflowsRunPanel).toHaveBeenCalledWith(expect.objectContaining({ runId: a.runId }));

		({ ctx, notifies } = coTuiCtx());
		await handler("wf2-179717496", ctx);
		expect(openWorkflowsRunPanel).toHaveBeenCalledTimes(2);
		expect(notifies[0]!.text).toContain("is ambiguous — 2 runs share this prefix");
		expect(notifies[0]!.text).toContain("(candidates: wf2-17971749, wf2-17971749). Use the full runId.");
		expect(notifies[0]!.type).toBe("warning");

		({ ctx, notifies } = coTuiCtx());
		await handler("wf2-9999999999999-zzzzzzzzzzzz", ctx);
		expect(notifies[0]!.text).toBe("No workflow run matches 'wf2-9999999999999-zzzzzzzzzzzz'.");
	});

	it("面板打开失败（journal 不可读）→ 可操作 error notify，不冒泡炸命令通道", async () => {
		const listSummaries = vi.fn(() => [row()]);
		openWorkflowsRunPanel.mockImplementationOnce(async () => {
			throw new Workflow2Error("journal_corrupted", "stream_corrupted: seq gap");
		});
		const { ctx, notifies } = coTuiCtx();
		await coHandler(wfFakeEngine({ listSummaries }))("wf2-1797174961944-bb57f5fb0c5c", ctx);
		expect(notifies[0]!.text).toBe("Cannot open workflow panel for wf2-1797174961944-bb57f5fb0c5c: [journal_corrupted] stream_corrupted: seq gap");
		expect(notifies[0]!.type).toBe("error");
	});

	it("TUI 下 abort/resume 动词不走面板，落共享命令面", async () => {
		const abortRun = vi.fn(async (..._args: unknown[]) => {});
		const listSummaries = vi.fn(() => [row()]);
		const handler = coHandler(wfFakeEngine({ listSummaries, abortRun }));
		const { ctx, notifies } = coTuiCtx();
		await handler("abort wf2-1797174961944-bb57f5fb0c5c", ctx);
		expect(openWorkflowsRunPanel).not.toHaveBeenCalled();
		expect(abortRun).toHaveBeenCalledWith(CO_SID, "wf2-1797174961944-bb57f5fb0c5c", "aborted via /workflows abort");
		expect(notifies[0]!.text).toContain("settled as cancelled");
	});
});
// ── 以下用例自独立测试文件并簇（test-growth files 棘轮；断言内容原样保留，仅包一层 describe 隔离顶层 hooks）──
describe("/subagent-model 单注册点两域分流（原独立文件并簇）", () => {
// 独立 sid（数据面隔离，同 lifecycle-notify-reconcile 的先例）：全量并行跑时同 worker 外的
// lifecycle-session-start 会 rmSync 自己的 session 树——共用旧 sid 会被并发清掉结果文件，表现为读回 envelope 偶发红
const ROOT_SESSION_ID = "03a9c4e1-5b7d-4f82-9c60-d1e2f3a4b5c6";

type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;

/** 捕获 registerCommand 的 fake pi（loader 语义：同名后写覆盖，故 Map 即生效面）。 */
function captureCommands(): { pi: ExtensionAPI; commands: Map<string, CommandHandler> } {
	const commands = new Map<string, CommandHandler>();
	const pi = {
		registerCommand: (name: string, opts: { handler: CommandHandler }) => {
			commands.set(name, opts.handler);
		},
		on: () => {
			/* no-op */
		},
		appendEntry: () => {
			/* no-op */
		},
		events: { emit: () => {}, on: () => {} },
	} as unknown as ExtensionAPI;
	return { pi, commands };
}

function fakeCtx(mode: "rpc" | "tui", notify: (text: string, type: string) => void): ExtensionCommandContext {
	return {
		mode,
		ui: { notify },
		sessionManager: { getSessionId: () => ROOT_SESSION_ID },
	} as unknown as ExtensionCommandContext;
}

function resultsDir(): string {
	return getSubagentModelSwitchResultsDir(ROOT_SESSION_ID);
}

function readEnvelope(requestId: string): Record<string, unknown> | undefined {
	const path = join(resultsDir(), `${requestId}.json`);
	if (!existsSync(path)) return undefined;
	return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

beforeEach(() => {
	_resetWorkflow2AssemblyForTest();
	rmSync(resultsDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

afterEach(() => {
	_resetWorkflow2AssemblyForTest();
	rmSync(resultsDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe("/subagent-model 单注册点两域分流", () => {
	it("subagentId（聊天域）载荷委托 record 域单实现并落结果文件（不再被当畸形丢弃）", async () => {
		const { pi, commands } = captureCommands();
		registerWorkflow2Commands(pi);
		const handler = commands.get("subagent-model");
		expect(handler).toBeDefined();

		const notifies: string[] = [];
		await handler!(
			JSON.stringify({ requestId: "req-record-1", subagentId: "rec-1", provider: "p", modelId: "m" }),
			fakeCtx("rpc", (text, type) => notifies.push(`${type}:${text}`)),
		);

		const envelope = readEnvelope("req-record-1");
		expect(envelope).toBeDefined();
		// 未装配 Service → record 域单实现的 fail-closed 回执（而不是 invalid JSON 误判）。
		expect(envelope?.scope).toBe("error");
		expect((envelope?.error as { code?: string }).code).toBe("subagent_runtime_not_ready");

		// runId 分支未介入：没有 engine not assembled / root session id not bound 文案。
		const message = String((envelope?.error as { message?: string }).message ?? "");
		expect(message).not.toMatch(/root session id not bound/);
	});

	it("非 rpc 模式保持 GUI 通道守卫（TUI 手敲只给指引提示，不落回执）", async () => {
		const { pi, commands } = captureCommands();
		registerWorkflow2Commands(pi);
		const handler = commands.get("subagent-model")!;

		const notifies: string[] = [];
		await handler(
			JSON.stringify({ requestId: "req-tui-1", subagentId: "rec-1", provider: "p", modelId: "m" }),
			fakeCtx("tui", (text, type) => notifies.push(`${type}:${text}`)),
		);

		expect(notifies.some((n) => n.startsWith("warning:") && n.includes("internal taiji GUI channel"))).toBe(true);
		expect(readEnvelope("req-tui-1")).toBeUndefined();
	});

	it("runId 载荷在引擎装配前也写出错误信封（回执不依赖引擎可用性）", async () => {
		const { pi, commands } = captureCommands();
		registerWorkflow2Commands(pi);

		await commands.get("subagent-model")!(
			JSON.stringify({ requestId: "req-run-preassembly", runId: "wf2-1797174961944-bb57f5fb0c5c", provider: "p", modelId: "m" }),
			fakeCtx("rpc", () => {}),
		);

		const envelope = readEnvelope("req-run-preassembly");
		expect(envelope?.scope).toBe("error");
		// 注册即装配引擎，但 mainSessionId 要等 session_start——错误面来自引擎未就绪。
		expect(String((envelope?.error as { message?: string }).message ?? "")).toMatch(/root session id not bound|engine not assembled yet/);
	});

	it("runId 载荷由 workflow2 分支本地处理（错误 envelope 来自引擎，不落 record 域）", async () => {
		const { pi, commands } = captureCommands();
		const engine = assembleWorkflow2(pi);
		bindWorkflow2Factory(pi, engine);
		bindMainSessionId(fakeCtx("rpc", () => {}));
		registerWorkflow2Commands(pi);

		const notifies: string[] = [];
		await commands.get("subagent-model")!(
			JSON.stringify({ requestId: "req-run-1", runId: "wf2-1797174961944-bb57f5fb0c5c", provider: "p", modelId: "m" }),
			fakeCtx("rpc", (text, type) => notifies.push(`${type}:${text}`)),
		);

		const envelope = readEnvelope("req-run-1");
		expect(envelope?.scope).toBe("error");
		const code = (envelope?.error as { code?: string }).code;
		// 引擎侧拒绝（未知名 run），而不是 record 域的 subagent_runtime_not_ready。
		expect(code).toBeDefined();
		expect(code).not.toBe("subagent_runtime_not_ready");
		expect(notifies.some((n) => n.startsWith("error:"))).toBe(true);
	});
});
})
