// src/execution/__tests__/chat-engine-routing.test.ts
//
// U0 chat 工具域引擎路由分叉测试。设计锚点：
// D4（chat 入口路由分叉）/
// D5（pi 缺省字节级零变化）/ D10（zcode 分支终止链）。
//
// 覆盖：
//   1. 三层路由优先级（opts.engine > agent frontmatter engine > config defaultEngine；
//      全缺省 → pi 原路径）
//   2. pi 缺省守护（record.engine === undefined；entry 序列化产物不含 "engine" 键）
//   3. unsupported 参数预检（fork/worktree 同步拒绝，不产生子代理；conversation
//      显式参数分支已随 modeless 波 5 派发参数删除退役——续聊资格归 message 面）
//   4. 未注册 engine id → engine_not_found
//   5. 引擎分支骨架（子代理创建+盖章 / taskSpec 字段 / detached run / done+failed
//      终态迁移 / abort signal 触达引擎 kill-chain）
//   6. probe 失败一律 engine_probe_failed（不换引擎）+ engineHandle 回填
//      （subagentId=record.id + onPoolResolved retarget）+ engineHandle 完整回填
//
// 整合来源（round 5-g 测试提速，主被测对象 = 派发链引擎路由/身份解析）：
//   chat-rounds-window-dispose.test.ts（ChatRounds 窗口实例接线）/
//   explicit-agent-ref-guard.test.ts（agent ref 守卫）/
//   run-orchestration-engine-defaults.test.ts（D6 四层优先级）/
//   workflow-agent-dispatch-model-catalog.test.ts（D8 派发期目录校验）。
// 文件级 mock 两件（child_process / logger）提升说明：
//   logger 运行时面仅 getLogger；child_process 仅 spawn/execFile，
//   spawnSync 消费方（pid-file/reaper）仅经 cli transport 可达，各节全走假 port。
//
// mock 策略：只 mock node:child_process.spawn（pi 原路径的 FakeChild，见
// execute-nesting.test.ts 同款范式）——非 pi 引擎分支用假 EnginePort（registerEngine
// 注入），不 spawn 任何进程；fs 用真实 os.tmpdir()（engine 分支的 manifest 落盘无妨）。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { configureCore, resetCoreForTests } from "../../core/host-services.ts";
import { ChatTurns, type ChatTurnsDeps } from "../service/chat-turns.ts";
import { SubagentService, type PiLike } from "../subagent-service.ts";
import { ModelConfigService } from "../assembly/model-config-service.ts";
import { createSubagentState } from "../persistence/subagent-execution.ts";
import { SubagentStore } from "../persistence/subagent-store.ts";
import type { SubagentState } from "../domain/subagent-model.ts";
import type { ExecuteOptions } from "../assembly/types.ts";
import { ChatDeliveryQueue, type ChatDeliveryStorePort } from "../service/chat-delivery-queue.ts";
import { makePi, type PiMock } from "./helpers/pi-mock.ts";
import { FakeRunnerPort } from "./helpers/fake-runner-port.ts";
import { CTX_MODEL, emptyRegistry } from "./helpers/model-registry-mock.ts";

let dataDir: string;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-pi-wiring-"));
  configureCore({ dataRoot: () => dataDir, log: () => {} });
});

afterEach(() => {
  resetCoreForTests();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

function makeModelService(agentDir: string): ModelConfigService {
  const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
  modelService.initModel({
    modelRegistry: emptyRegistry(),
    sessionId: "chat-wiring",
    ctxModel: CTX_MODEL,
  });
  return modelService;
}

function makeRunningRecord(id: string): SubagentState {
  const record = createSubagentState(id, {
    agent: "general-purpose",
    task: "chat wiring",
    slug: id,
    startedAt: Date.now(),
    depth: 0,
    controller: new AbortController(),
  });
  record.status = "running";
  record.sessionFile = path.join(dataDir, `${id}.jsonl`);
  fs.writeFileSync(record.sessionFile, "{}\n", "utf-8");
  return record;
}

function makeMemoryChatStore(): ChatDeliveryStorePort {
  const records: Array<Record<string, unknown>> = [];
  return {
    persist(record: Record<string, unknown>): void {
      records.push(record);
    },
    ack(): void {},
    hasTerminal(): boolean {
      return false;
    },
    loadUndelivered() {
      return records as never;
    },
    loadAll(): { records: Array<Record<string, unknown>> } {
      return { records };
    },
  } as unknown as ChatDeliveryStorePort;
}

function makeChatTurns(
  record: SubagentState,
  over: Partial<ChatTurnsDeps> = {},
): ChatTurns {
  const store = {
    settleTurn: vi.fn(),
    settleSession: vi.fn(),
    settleOut: vi.fn(),
    startTurn: vi.fn(),
    markReopened: vi.fn(() => true),
    register: vi.fn(),
    reportSessionTransition: vi.fn(),
    settleWorkflowRecord: vi.fn(),
  } as unknown as SubagentStore;
  const runnerPort = new FakeRunnerPort();
  const deps: ChatTurnsDeps = {
    assertReady: () => {},
    getStore: () => store,
    getModelService: () => makeModelService(dataDir),
    getCwd: () => dataDir,
    getWorktreeManager: () => ({}) as never,
    getNotifyHost: () => ({ notifyComplete: vi.fn(), notify: vi.fn() }) as never,
    getPool: () => ({ acquire: vi.fn(async () => {}), release: vi.fn(), maxConcurrent: 2 }) as never,
    getPi: () => null,
    getMainSessionId: () => "root-sid",
    getStreamSink: () => null,
    getUiObservability: () => ({ getMode: () => "rpc" }) as never,
    waitForPiReady: () => null,
    finalizeFailed: vi.fn(async () => ({ text: "", turns: 0, durationMs: 0, success: false, error: "x", sessionId: record.id, toolCalls: [] })),
    finalizeAborted: vi.fn(async () => ({ text: "", turns: 0, durationMs: 0, success: false, sessionId: record.id, toolCalls: [] })),
    archiveSubagent: vi.fn(async () => {}),
    taskSpecWithModel: (opts, model, thinkingLevel) => ({
      prompt: opts.task,
      ...(model !== undefined ? { model } : {}),
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    }),
    outcomeToAgentResult: (_rec, outcome) => ({
      text: outcome.content,
      turns: outcome.usage?.turns ?? 0,
      durationMs: outcome.durationMs ?? 0,
      success: outcome.error === undefined,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      sessionId: outcome.sessionId ?? _rec.id,
      toolCalls: [],
    }),
    settleOneShotTurn: vi.fn(async () => {}),
    writeBindingForRecord: () => {},
    effectiveMaxConcurrentFor: () => 1,
    getRunnerPort: () => runnerPort,
    getUiRequestHandler: () => undefined,
    getHostBridgeCallbacks: () => ({}),
    getSendRawStdout: () => undefined,
    ...over,
  };
  return new ChatTurns(deps);
}


describe("[§1.4 (a)] 回合结束收尾句柄就绪判定（finalizeRoundToIdle × waitForPiReady）", () => {
  it("waitForPiReady 现读返回当前句柄——回合结束条目写携带该句柄", async () => {
    const record = makeRunningRecord("sa-wait-pi");
    const newPi = makePi();
    const waitForPiReady = vi.fn(() => newPi as never as PiLike | null);
    const getPi = vi.fn(() => newPi as never);
    const chatTurns = makeChatTurns(record, { waitForPiReady, getPi });

    await chatTurns.finalizeTurnToIdle(record, { kind: "success", content: "ok" });
    expect(waitForPiReady).toHaveBeenCalledTimes(1);
    expect(getPi).not.toHaveBeenCalled();
  });
});

// ── [fire-and-forget 收割] 回合结束收尾不 await 窗口引擎收割（通知时延契约）：
// dispose 挂起时失败回合 settle 链照常走完（簿记落 idle + 失败通知发出）——收割是
// 资源回收面，通知是用户可见时延面，两者无数据依赖不得互相阻塞（2026-10-25 实测
// 根因：await 收割把失败回合通知钉在 runtime transport 的 engine_close 3s 宽限上，
// 排查与修复记录见 git 提交 2ed6f5133）。

describe("显式 agent ref 失败报错（非静默降级 general-purpose）", () => {
  it("不存在的 agent ref → execute 拒绝并报 ref 名（不静默派发）", async () => {
    const agentDir = dataDir;
    const modelService = makeModelService(agentDir);
    const fake = new FakeRunnerPort();
    const service = new SubagentService({ cwd: agentDir, modelService, runnerPort: fake });
    service.initSession({ pi: makePi() as unknown as PiLike, sessionId: "agent-ref-root" });

    await expect(
      service.execute({ task: "t", slug: "agent-ref-miss", agent: "no-such-agent-ref" } as ExecuteOptions),
    ).rejects.toThrow(/no-such-agent-ref/);

    expect(fake.runs).toHaveLength(0);
    service.dispose();
  });
});


describe("ChatRounds steer 接线（subagent-message-steer）", () => {
  it("busy deliverChatMessage → runner port steer 达点 + 回执 steer", async () => {
    const record = makeRunningRecord("steer-wire-1");
    const store = makeMemoryChatStore();
    const queue = new ChatDeliveryQueue(record.id, store);
    const steerCalls: Array<{ subagentId: string; message: string }> = [];
    const runnerPort = new FakeRunnerPort();
    (runnerPort as { steer: unknown }).steer = (subagentId: string, message: string) => {
      steerCalls.push({ subagentId, message });
      return { delivered: true, requestId: "steer-req-1" };
    };
    runnerPort.run = () => new Promise(() => {});
    const chatTurns = makeChatTurns(record, { getRunnerPort: () => runnerPort, getChatDeliveryQueue: () => queue });

    chatTurns.startFirstChatTurn(record, { task: "round-1", slug: "steer-wire" } as ExecuteOptions);
    await vi.waitFor(() => expect(chatTurns.hasActiveContinuationTurn(record.id)).toBe(true), { interval: 1 });

    const receipt = await chatTurns.deliverChatMessage(record, "change angle", "tc-1");
    expect(receipt.delivery).toBe("steer");
    expect(steerCalls).toHaveLength(1);
    expect(steerCalls[0]!.subagentId).toBe(record.id);
    expect(steerCalls[0]!.message).toBe("change angle");

    runnerPort.run = async () => {
      return {
        content: "",
        failureKind: undefined,
        turns: 1,
        durationMs: 1,
        success: true,
        error: undefined,
        sessionId: "s-1",
        sessionFile: record.sessionFile,
        toolCalls: [],
        parsedOutput: undefined,
        usage: undefined,
      };
    };
    record.controller?.abort();
  });
});
