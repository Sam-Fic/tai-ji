// 生命周期挂点单测（fake pi API + fake 引擎 + mkdtemp 真目录承载 run log；零定时器）。
//
// 断言面（lifecycle.ts）：
// - session_start：服务装配 → 绑定 mainSessionId → 目录探活（missing 零动作 /
//   unreadable fail-visible error / running+dead orphan warning / running+alive
//   本进程绑定恢复零通知 / alive 无本进程 writer 提示由持有方管理），全分支零写盘；
// - session_shutdown：reload 只作废 pi 绑定 + 摘 publisher（不中断）；非 reload = dispose →
//   rejectAll → interruptRunningRuns("shutdown") → detach publisher → 解绑（各步围栏）；
// - 不注册 session_tree 中断（有活 run 的导航由 session_before_tree 门拦截）；
// - agent_settled → 终局 run 幂等补投（进程内去重窗：受理成功才标记）；
// - lastEngine 基线：session_start 从装配结果播种、非 reload shutdown 清理；hooks 经 deps 注册进槽并在边沿调度。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const loggerSpies = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@zhushanwen/pi-ext-kit/logger", () => ({
  getLogger: () => loggerSpies,
}));

const coreState = vi.hoisted(() => ({
  service: null as {
    dispose: ReturnType<typeof vi.fn>;
    invalidatePiBinding: ReturnType<typeof vi.fn>;
  } | null,
}));

vi.mock("@zhushanwen/subagent-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@zhushanwen/subagent-core")>();
  return {
    ...actual,
    getSubagentService: () => coreState.service,
  };
});

const dialogState = vi.hoisted(() => ({ rejectAll: vi.fn() }));

const publisherSpies = vi.hoisted(() => ({ attach: vi.fn(), detach: vi.fn() }));

vi.mock("../event-publisher.ts", () => ({
  attachWorkflowNextEventPublisher: publisherSpies.attach,
  detachWorkflowNextEventPublisher: publisherSpies.detach,
}));

vi.mock("../../session-lifecycle.ts", () => ({
  // 默认装配链从不被本测试触达（deps.assembleSession 恒注入）；仅提供 shutdown 消费的
  // dialogQueue fake，避免加载真实 session-lifecycle 的重装配模块图。
  getOrCreateDialogQueue: () => ({ rejectAll: dialogState.rejectAll }),
  setupSessionLifecycle: async () => ({}),
}));

import {
  appendRunLogEvent,
  currentExecutionOwner,
  generateWorkflowRunId,
  workflowRunLogPath,
  workflowRunsDir,
  type WorkflowEngine,
  type WorkflowRunEvent,
} from "@zhushanwen/subagent-core/workflow";

import {
  _resetWorkflowNextAssemblyForTest,
  processSlot,
  requireMainSessionId,
} from "../assembly-slot.ts";
import {
  setupWorkflowNextLifecycle,
  type WorkflowNextLifecycleDeps,
} from "../lifecycle.ts";

const SID = "06b0d1a2-3c4d-4e5f-8a9b-1c2d3e4f5a6b";
/** 不存在的 pid（远超 macOS/Linux pid 上限；kill 判死 → dead）。 */
const DEAD_PID = 999_999_999;

type AnyHandler = (event: Record<string, unknown>, ctx?: ExtensionContext) => Promise<void> | void;

type FakeEngine = {
  hasLiveWriter: ReturnType<typeof vi.fn>;
  interruptRunningRuns: ReturnType<typeof vi.fn>;
  redeliverSettlement: ReturnType<typeof vi.fn>;
};

function makeEngine(overrides: Partial<FakeEngine> = {}): FakeEngine {
  return {
    hasLiveWriter: vi.fn(() => false),
    interruptRunningRuns: vi.fn(async () => [] as string[]),
    redeliverSettlement: vi.fn(async () => false),
    ...overrides,
  };
}

function makeCtx(): { ctx: ExtensionContext; notify: ReturnType<typeof vi.fn> } {
  const notify = vi.fn();
  const ctx = {
    cwd: process.cwd(),
    mode: "rpc",
    sessionManager: { getSessionId: () => SID, getSessionFile: () => undefined, getSessionDir: () => "" },
    ui: { notify },
  } as unknown as ExtensionContext;
  return { ctx, notify };
}

function setupHarness(options: { deps?: WorkflowNextLifecycleDeps; engine?: FakeEngine } = {}): {
  handlers: Map<string, AnyHandler[]>;
  engine: FakeEngine;
} {
  const handlers = new Map<string, AnyHandler[]>();
  const pi = {
    on: (event: string, handler: AnyHandler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    appendEntry: () => {},
    events: { emit: () => {}, on: () => {} },
  } as unknown as ExtensionAPI;
  const engine = options.engine ?? makeEngine();
  processSlot().assembly = { engine: engine as unknown as WorkflowEngine, mainSessionId: undefined };
  setupWorkflowNextLifecycle(pi, options.deps ?? { assembleSession: async () => undefined });
  return { handlers, engine };
}

async function fire(
  handlers: Map<string, AnyHandler[]>,
  event: string,
  payload: Record<string, unknown>,
  ctx?: ExtensionContext,
): Promise<void> {
  for (const handler of handlers.get(event) ?? []) {
    await handler(payload, ctx);
  }
}

function writeRunCreated(runId: string, owner: { pid: number; pidStartTimeSec?: number }): void {
  mkdirSync(workflowRunsDir(SID), { recursive: true });
  const created: WorkflowRunEvent = {
    seq: 1,
    ts: 1000,
    type: "run.created",
    runId,
    mainSessionId: SID,
    owner,
    spec: { scriptSource: "/* @pi-meta name:'t' description:'d' */", args: {}, workspace: process.cwd() },
  };
  appendRunLogEvent(workflowRunLogPath(SID, runId), created);
}

let tempDir = "";

beforeEach(() => {
  _resetWorkflowNextAssemblyForTest();
  coreState.service = {
    dispose: vi.fn(),
    invalidatePiBinding: vi.fn(),
  };
  tempDir = mkdtempSync(path.join(tmpdir(), "wf-lifecycle-"));
  process.env.TAIJI_AGENT_DATA_DIR = tempDir;
  dialogState.rejectAll.mockClear();
  publisherSpies.attach.mockClear();
  publisherSpies.detach.mockClear();
});

afterEach(() => {
  _resetWorkflowNextAssemblyForTest();
  delete process.env.TAIJI_AGENT_DATA_DIR;
  rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  vi.restoreAllMocks();
});

describe("session_start（装配 + 绑定 + 目录探活）", () => {
  it("装配服务并绑定 mainSessionId（后续 requireMainSessionId 可读）", async () => {
    const assembleSession = vi.fn(async () => undefined);
    const { handlers } = setupHarness({ deps: { assembleSession } });
    const { ctx } = makeCtx();
    await fire(handlers, "session_start", { reason: "start" }, ctx);
    expect(assembleSession).toHaveBeenCalledTimes(1);
    expect(requireMainSessionId()).toBe(SID);
  });

  it("runs 目录缺失 → 零通知（首次会话无 run 是常态）", async () => {
    const { handlers } = setupHarness();
    const { ctx, notify } = makeCtx();
    await fire(handlers, "session_start", { reason: "start" }, ctx);
    expect(notify).not.toHaveBeenCalled();
  });

  it("runs 目录不可读（路径被文件占据）→ fail-visible error 通知，不反噬启动", async () => {
    mkdirSync(path.dirname(workflowRunsDir(SID)), { recursive: true });
    writeFileSync(workflowRunsDir(SID), "not a directory");
    const { handlers } = setupHarness();
    const { ctx, notify } = makeCtx();
    await fire(handlers, "session_start", { reason: "start" }, ctx);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]?.[1]).toBe("error");
    expect(String(notify.mock.calls[0]?.[0])).toContain("Workflow storage is unreadable");
  });

  it("磁盘 running + owner dead → orphan 提示（warning；首个操作收编，本边沿零写盘）", async () => {
    const runId = generateWorkflowRunId();
    writeRunCreated(runId, { pid: DEAD_PID, pidStartTimeSec: 1 });
    const { handlers } = setupHarness();
    const { ctx, notify } = makeCtx();
    await fire(handlers, "session_start", { reason: "start" }, ctx);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(String(notify.mock.calls[0]?.[0])).toContain(`Workflow run ${runId} is orphaned`);
    expect(notify.mock.calls[0]?.[1]).toBe("warning");
  });

  it("磁盘 running + owner alive=本进程 + 槽内 live writer → 绑定恢复（零通知）", async () => {
    const runId = generateWorkflowRunId();
    writeRunCreated(runId, currentExecutionOwner());
    const engine = makeEngine({ hasLiveWriter: vi.fn(() => true) });
    const { handlers } = setupHarness({ engine });
    const { ctx, notify } = makeCtx();
    await fire(handlers, "session_start", { reason: "start" }, ctx);
    expect(engine.hasLiveWriter).toHaveBeenCalledWith(SID, runId);
    expect(notify).not.toHaveBeenCalled();
  });

  it("磁盘 running + owner alive 但无本进程 writer → 提示由持有进程管理（info）", async () => {
    const runId = generateWorkflowRunId();
    writeRunCreated(runId, currentExecutionOwner());
    const { handlers } = setupHarness();
    const { ctx, notify } = makeCtx();
    await fire(handlers, "session_start", { reason: "start" }, ctx);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(String(notify.mock.calls[0]?.[0])).toContain("running in another live process");
    expect(notify.mock.calls[0]?.[1]).toBe("info");
  });

  it("reload 边沿跳过探活（活体接管：在途 run 由槽内 actor 持有）", async () => {
    const runId = generateWorkflowRunId();
    writeRunCreated(runId, { pid: DEAD_PID, pidStartTimeSec: 1 });
    const { handlers } = setupHarness();
    const { ctx, notify } = makeCtx();
    await fire(handlers, "session_start", { reason: "reload" }, ctx);
    expect(notify).not.toHaveBeenCalled();
  });

  it("单 run 折叠失败跳过记错，不阻断启动", async () => {
    mkdirSync(workflowRunsDir(SID), { recursive: true });
    writeFileSync(workflowRunLogPath(SID, "wf-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"), "{corrupted");
    const { handlers } = setupHarness();
    const { ctx, notify } = makeCtx();
    await fire(handlers, "session_start", { reason: "start" }, ctx);
    expect(notify).not.toHaveBeenCalled();
    expect(requireMainSessionId()).toBe(SID);
  });
});

describe("session_shutdown / session_tree", () => {
  it("非 reload：dispose → rejectAll → interruptRunningRuns(shutdown) → detach publisher → 解绑（中断先于拆通道）", async () => {
    const { handlers, engine } = setupHarness();
    const { ctx } = makeCtx();
    await fire(handlers, "session_start", { reason: "start" }, ctx);
    expect(publisherSpies.attach).toHaveBeenCalledTimes(1);
    await fire(handlers, "session_shutdown", { reason: "exit" }, ctx);
    expect(coreState.service?.dispose).toHaveBeenCalledTimes(1);
    expect(dialogState.rejectAll).toHaveBeenCalledTimes(1);
    expect(engine.interruptRunningRuns).toHaveBeenCalledWith(SID, "shutdown");
    expect(publisherSpies.detach).toHaveBeenCalledTimes(1);
    const interruptOrder = engine.interruptRunningRuns.mock.invocationCallOrder[0] as number;
    const detachOrder = publisherSpies.detach.mock.invocationCallOrder[0] as number;
    expect(interruptOrder).toBeLessThan(detachOrder);
    expect(() => requireMainSessionId()).toThrow(/root session id not bound/);
  });

  it("reload：只作废 pi 绑定 + 摘 publisher（不 dispose / 不 rejectAll / 不中断 / 解绑不动）", async () => {
    const { handlers, engine } = setupHarness();
    const { ctx } = makeCtx();
    await fire(handlers, "session_start", { reason: "start" }, ctx);
    await fire(handlers, "session_shutdown", { reason: "reload" }, ctx);
    expect(coreState.service?.invalidatePiBinding).toHaveBeenCalledTimes(1);
    expect(coreState.service?.dispose).not.toHaveBeenCalled();
    expect(dialogState.rejectAll).not.toHaveBeenCalled();
    expect(engine.interruptRunningRuns).not.toHaveBeenCalled();
    expect(publisherSpies.detach).toHaveBeenCalledTimes(1);
    expect(requireMainSessionId()).toBe(SID);
  });

  it("session_tree 死代码已删：不注册 session_tree handler，触发树事件也不中断 run", async () => {
    const { handlers, engine } = setupHarness();
    const { ctx } = makeCtx();
    await fire(handlers, "session_start", { reason: "start" }, ctx);
    expect(handlers.get("session_tree")).toBeUndefined();
    await fire(handlers, "session_tree", {});
    expect(engine.interruptRunningRuns).not.toHaveBeenCalled();
  });

  it("清理链各步围栏：dispose 抛错不跳过后续中断与解绑", async () => {
    coreState.service = { dispose: vi.fn(() => { throw new Error("dispose exploded"); }), invalidatePiBinding: vi.fn() };
    const { handlers, engine } = setupHarness();
    const { ctx } = makeCtx();
    await fire(handlers, "session_start", { reason: "start" }, ctx);
    await expect(fire(handlers, "session_shutdown", { reason: "exit" }, ctx)).resolves.toBeUndefined();
    expect(engine.interruptRunningRuns).toHaveBeenCalledWith(SID, "shutdown");
    expect(() => requireMainSessionId()).toThrow(/root session id not bound/);
  });
});

describe("终局通知对账（agent_settled / session_start 边沿）", () => {
  it("终局 run 幂等补投：受理成功才入去重窗（第二次边沿不再补投）", async () => {
    const runId = generateWorkflowRunId();
    mkdirSync(workflowRunsDir(SID), { recursive: true });
    const created: WorkflowRunEvent = {
      seq: 1,
      ts: 1000,
      type: "run.created",
      runId,
      mainSessionId: SID,
      owner: currentExecutionOwner(),
      spec: { scriptSource: "/* @pi-meta name:'t' description:'d' */", args: {}, workspace: process.cwd() },
    };
    const settled: WorkflowRunEvent = { seq: 2, ts: 2000, type: "run.settled", outcome: "completed" };
    appendRunLogEvent(workflowRunLogPath(SID, runId), created);
    appendRunLogEvent(workflowRunLogPath(SID, runId), settled);
    const engine = makeEngine({ redeliverSettlement: vi.fn(async () => true) });
    const { handlers } = setupHarness({ engine });
    const { ctx } = makeCtx();
    await fire(handlers, "session_start", { reason: "start" }, ctx);
    expect(engine.redeliverSettlement).toHaveBeenCalledWith(SID, runId);

    // 受理成功已入去重窗：后续 agent_settled 边沿不再补投（幂等键判重由窗承接）。
    await fire(handlers, "agent_settled", {});
    await fire(handlers, "agent_settled", {});
    expect(engine.redeliverSettlement).toHaveBeenCalledTimes(1);
  });

  it("running run 不补投（非终局无通知债权）", async () => {
    const runId = generateWorkflowRunId();
    writeRunCreated(runId, currentExecutionOwner());
    const engine = makeEngine({ redeliverSettlement: vi.fn(async () => true) });
    const { handlers } = setupHarness({ engine });
    const { ctx } = makeCtx();
    await fire(handlers, "session_start", { reason: "start" }, ctx);
    expect(engine.redeliverSettlement).not.toHaveBeenCalled();
  });

  it("补投失败保持候选（下一边沿幂等重查）", async () => {
    const runId = generateWorkflowRunId();
    mkdirSync(workflowRunsDir(SID), { recursive: true });
    appendRunLogEvent(workflowRunLogPath(SID, runId), {
      seq: 1,
      ts: 1000,
      type: "run.created",
      runId,
      mainSessionId: SID,
      owner: currentExecutionOwner(),
      spec: { scriptSource: "/* @pi-meta name:'t' description:'d' */", args: {}, workspace: process.cwd() },
    });
    appendRunLogEvent(workflowRunLogPath(SID, runId), { seq: 2, ts: 2000, type: "run.settled", outcome: "failed" });
    const engine = makeEngine({ redeliverSettlement: vi.fn(async () => false) });
    const { handlers } = setupHarness({ engine });
    const { ctx } = makeCtx();
    await fire(handlers, "session_start", { reason: "start" }, ctx);
    await fire(handlers, "agent_settled", {});
    await fire(handlers, "agent_settled", {});
    expect(engine.redeliverSettlement).toHaveBeenCalledTimes(3);
  });
});

describe("hooks 与 session_start 装配边沿", () => {
  it("deps.hooks 注册进槽；agent_settled 边沿调度表面重推", async () => {
    const scheduleTrayPush = vi.fn();
    const { handlers } = setupHarness({ deps: { assembleSession: async () => undefined, hooks: { scheduleTrayPush } } });
    expect(processSlot().hooks?.scheduleTrayPush).toBe(scheduleTrayPush);
    const { ctx } = makeCtx();
    await fire(handlers, "agent_settled", {}, ctx);
    expect(scheduleTrayPush).toHaveBeenCalled();
  });

  it("session_start 绑定 mainSessionId 之后才调度托盘首推（调度时绑定已可读）", async () => {
    const boundAtPush: string[] = [];
    const scheduleTrayPush = vi.fn(() => {
      boundAtPush.push(requireMainSessionId());
    });
    const { handlers } = setupHarness({
      deps: {
        assembleSession: async () => {
          await Promise.resolve();
          return undefined;
        },
        hooks: { scheduleTrayPush },
      },
    });
    const { ctx } = makeCtx();
    await fire(handlers, "session_start", { reason: "start" }, ctx);
    expect(scheduleTrayPush).toHaveBeenCalled();
    expect(boundAtPush[0]).toBe(SID);
  });

  it("session_start 绑定 mainSessionId 取自 ctx.sessionManager 而非装配结果 sessionId（单引擎不维护引擎基线）", async () => {
    const { ctx } = makeCtx();
    const scheduleTrayPush = vi.fn();
    const assembleSession = vi.fn(async () => ({ sessionId: "other-session", ctx }) as never);
    const { handlers } = setupHarness({ deps: { assembleSession, hooks: { scheduleTrayPush } } });

    await fire(handlers, "session_start", { reason: "start" }, ctx);
    expect(assembleSession).toHaveBeenCalledWith(expect.anything(), ctx, "start");
    expect(requireMainSessionId()).toBe(SID);
    expect(scheduleTrayPush).toHaveBeenCalledTimes(1);
    expect(publisherSpies.attach).toHaveBeenCalledWith(ctx);

    await fire(handlers, "session_shutdown", { reason: "exit" }, ctx);
    expect(() => requireMainSessionId()).toThrow(/root session id not bound/);
  });

  it("装配抛错 → 记 warn 并继续绑定 mainSessionId 与挂 publisher，但跳过 runs 目录探活", async () => {
    const runId = generateWorkflowRunId();
    writeRunCreated(runId, { pid: DEAD_PID, pidStartTimeSec: 1 });
    const scheduleTrayPush = vi.fn();
    const assembleSession = vi.fn(async () => {
      throw new Error("assemble boom");
    });
    const { handlers } = setupHarness({ deps: { assembleSession, hooks: { scheduleTrayPush } } });
    const { ctx, notify } = makeCtx();

    await fire(handlers, "session_start", { reason: "start" }, ctx);
    expect(loggerSpies.warn).toHaveBeenCalledWith(
      expect.stringContaining("session service assembly failed"),
      expect.objectContaining({ reason: "assemble boom" }),
    );
    expect(requireMainSessionId()).toBe(SID);
    expect(scheduleTrayPush).toHaveBeenCalledTimes(1);
    expect(publisherSpies.attach).toHaveBeenCalledWith(ctx);
    expect(notify).not.toHaveBeenCalled();
  });
});
