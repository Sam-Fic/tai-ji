// src/__tests__/session-start-once-guard.test.ts
//
// u-audit-fix 探针实测（subagent-workflow 侧）：判定「必须接入」的跨 session 副作用
// 操作经 oncePerProcess 包装后，双派发
// （factory 二调/handler 累积形态：同一 handler 引用直接调两次）下各执行 1 次；
// 粒度边界豁免（明令不包装）的 ③identity appendEntry / ⑥service.initSession 保持每
// session_start 执行（×2，防误伤反向断言）。[禁嵌套] ③⑥ 随子进程形态分流拆为两个
// 用例：env 注入（子进程）验证 ③identity ×2 + 派发件零装配；无 env（宿主）验证
// ⑥initSession ×2——原「env 注入 + 全装配」组合随分流不再存在。
//
// [B1] recoverCrashedRuns 已移出检查清单（原⑪）：W17 后 loadAll 只读本 session
// entries、save 只写自身 runId 的 state 文件——恢复是 session 级幂等操作，挂进程级
// 检查会让同进程后续 session（/new 后 /resume 崩溃 session）的残留不被收编
// （session-lifecycle.test.ts 的 B1 用例锁定该场景）。双派发下恢复 ×2 是幂等空转
// （第二次 loadAll 全终态、emit 0 条）——本文件 mock 不模拟幂等（每次调用恒 emit），
// 故断言 ×2 / emit 2 条，真实幂等语义由 B1 用例锁定。
//
// 断言与验证点的对应（入口计数 ⟹ 内层副作用 ≤1 的构造性蕴含）：
//   ① syncEnginesFile 写 = 1（engines.json 写发生在函数内部，入口 =1 ⟹ 写 ≤1）
//   ⑧ startEngineJournalGcTimer = 1（确定性触发接线在函数内部：首调即扫 + 24h
//     复扫定时器不属双派发观测点；范围 = 引擎 journal，会话下挂内容回收归级联）
//   ⑨ recoverManifestTmpFiles = 1（promote/unlink 在函数内部）
//   ⑩ WorktreeManager.scan = 1（git/rm 进程操作在方法内部）
//   ⑫ rebuildIndexes = 1（[U4c/G1] manifest 补缺/索引重建写发生在函数内部）
//
// 检查 Map 是模块级状态：本文件静态 import 被测工厂（免付每用例全图重建），检查
// Map 经 ext-guards 测试重置导出在 beforeEach 清空（与 resetModules 重建等价）。

import { beforeEach, describe, expect, it, vi } from "vitest";

import { _resetOncePerProcessForTest } from "@zhushanwen/pi-ext-guards";

// ── mock modules（在 import 前声明；对齐 index-session-start.test.ts 内联 vi.mock 模式） ──

vi.mock("@earendil-works/pi-coding-agent", () => ({
  getAgentDir: () => "/home/user/.pi/agent",
}));
vi.mock("@earendil-works/pi-ai", () => ({
  StringEnum: (values: string[]) => ({ type: "string", enum: values }),
}));
vi.mock("typebox", () => ({
  Type: {
    Object: (props: Record<string, unknown>) => ({ type: "object", properties: props }),
    Optional: (schema: unknown) => ({ ...(schema as object), optional: true }),
    String: () => ({ type: "string" }),
    Boolean: () => ({ type: "boolean" }),
    Number: () => ({ type: "number" }),
    Null: () => ({ type: "null" }),
    Array: (items: unknown) => ({ type: "array", items }),
    Record: (key: unknown, value: unknown) => ({ type: "object", additionalProperties: value, key }),
    Unknown: () => ({ type: "unknown" }),
    Union: (members: unknown[]) => ({ type: "union", members }),
    Literal: (value: unknown) => ({ type: "literal", value }),
  },
}));

// ── hoisted mock 实例：六项包装操作 + 防误伤观察点，全部 hoisted（resetModules 后
//    重新加载被测模块时 factory/断言读同一 spy 实例） ──

const {
  mockSyncEnginesFile,
  mockScan,
  mockStartGcTimer,
  mockRecoverManifestTmpFiles,
  mockRebuildIndexes,
  mockRecoverCrashedRuns,
  mockInitSession,
  mockInitModel,
} = vi.hoisted(() => {
  return {
    // ① engines.json 同步（factory 体内还有一次无检查调用，用例内 clearAllMocks 分离计数）
    mockSyncEnginesFile: vi.fn(),
    // ⑩ worktree reaper 扫描
    mockScan: vi.fn(),
    // ⑧ 引擎 journal GC 定时器（确定性触发接线：启动扫一次 + 24h 复扫）
    mockStartGcTimer: vi.fn(),
    // ⑨ manifest tmp 恢复
    mockRecoverManifestTmpFiles: vi.fn(async () => ({ deleted: 0, recovered: 0 })),
    // ⑫ [U4c/G1] boot 全量索引重建
    mockRebuildIndexes: vi.fn(() => 0),
    // ⑪ 崩溃 run 恢复（onRunRecovered 由用例注入行为，emit 断言经真实 pi.events 链路）
    mockRecoverCrashedRuns: vi.fn(),
    // ④ 通知账本 bind（防误伤：每 session_start 执行）
    // ⑥ service.initSession（防误伤：每 session_start 执行）
    mockInitSession: vi.fn(),
    mockInitModel: vi.fn(),
  };
});

// ① [U7] engines.json 同步
vi.mock("@zhushanwen/subagent-core/execution/engine/engine-discovery.ts", () => ({
  syncEnginesFile: mockSyncEnginesFile,
}));

// ⑩ worktree reaper
vi.mock("@zhushanwen/subagent-core/execution/worktree/worktree-manager.ts", () => ({
  WorktreeManager: class {
    constructor(_agentDir: string) {
      /* mock */
    }
    scan = mockScan;
    cleanup = vi.fn();
    create = vi.fn();
    collectPatch = vi.fn();
    registerPid = vi.fn();
  },
}));

// ⑧ 引擎 journal GC 定时器（会话下挂内容回收已归删主会话级联，2026-10-12 裁决）
vi.mock("@zhushanwen/subagent-core/execution/persistence/engine-journal-gc.ts", () => ({
  startEngineJournalGcTimer: mockStartGcTimer,
}));

// [④ 通知账本 bind 随波 2 账本退役] session_start 的账本装配/恢复钩子已删除——
// 投递归 pi-delivery-port 恒装配于 base-tool-enhance（unified-delivery §3.7）。

// ⑪ lifecycle：仅替换 recoverCrashedRuns，其余导出（scheduleTimeBudget/
// terminateRunningRuns 等）经 importOriginal 保留真实实现。
vi.mock("@zhushanwen/subagent-core/orchestration/lifecycle.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@zhushanwen/subagent-core/orchestration/lifecycle.ts")>();
  return { ...actual, recoverCrashedRuns: mockRecoverCrashedRuns };
});

// ⑨⑥ SubagentService mock：方法全部挂 hoisted spy（跨实例聚合计数）。
// [H3/R6 连带] SubagentService 类仍从壳导出（壳 mock 保留）；单例访问器族外移
// service/service-bootstrap.ts，经 importOriginal 只替换 get/set（同 session-lifecycle）。
vi.mock("@zhushanwen/subagent-core/execution/subagent-service.ts", () => ({
  SubagentService: class {
    initSession = mockInitSession;
    setUiRequestHandler = vi.fn();
    recoverManifestTmpFiles = mockRecoverManifestTmpFiles;
    rebuildIndexes = mockRebuildIndexes;
    getStreamSink = () => null;
    dispose = vi.fn();
  },
}));
vi.mock(
  "@zhushanwen/subagent-core/execution/service/service-bootstrap.ts",
  async (importOriginal) => {
    const actual =
      await importOriginal<typeof import("@zhushanwen/subagent-core/execution/service/service-bootstrap.ts")>();
    return { ...actual, getSubagentService: () => null, setSubagentService: vi.fn() };
  },
);

vi.mock("@zhushanwen/subagent-core/execution/assembly/model-config-service.ts", () => ({
  ModelConfigService: class {
    initModel = mockInitModel;
    // session_start 的 lastEngine 基线读取经本方法（构造性同源）
    reloadGlobalConfig = vi.fn(() => ({ status: "absent", config: { version: 1, maxConcurrent: 6 } }));
  },
  getModelConfigService: () => null,
  setModelConfigService: vi.fn(),
}));

// JsonlRunStore mock：recoverCrashedRuns 已替换，loadAll 不会被触发；防御性补齐
// dispose/flushPendingSaves（session_shutdown handler 会调 state.store.dispose()）。
vi.mock("../jsonl-run-store.ts", () => ({
  JsonlRunStore: class {
    loadAll = vi.fn(async () => []);
    save = vi.fn(async () => {});
    dispose = vi.fn(async () => {});
    flushPendingSaves = vi.fn(async () => {});
  },
}));

// interface 层 mock：避免触发真实 pi.registerTool（pi 是 Proxy）。
vi.mock("../interface/tool/subagent-tool.ts", () => ({
  registerSubagentTool: vi.fn(),
}));
vi.mock("../interface/command/subagents.ts", () => ({
  registerSubagentsCommand: vi.fn(),
}));
vi.mock("../interface/gui/bg-notify-render.ts", () => ({
  renderBgNotifyMessage: vi.fn(),
}));
vi.mock("../interface/tool/tool-workflow.ts", () => ({
  registerWorkflowTool: vi.fn(),
}));
vi.mock("../interface/tool/tool-workflow-script.ts", () => ({
  registerWorkflowScriptTool: vi.fn(),
}));
vi.mock("../interface/command/commands.ts", () => ({
  registerWorkflowsCommand: vi.fn(),
}));

// ── import 被测工厂（静态 import——检查 Map 经 _resetOncePerProcessForTest 重置，
//    免付每用例 resetModules 全图重建） ──

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// [W2/V4 D6] 直落断言消费的 status 映射单点（与生产直落同一函数）
import { mapReasonToStatus } from "@zhushanwen/extension-protocol";

import { IDENTITY_CUSTOM_TYPE } from "@zhushanwen/subagent-core/execution/persistence/session-reconstructor.ts";

import subagentsExtension from "../index.ts";

beforeEach(() => {
  vi.clearAllMocks();
  _resetOncePerProcessForTest();
});

// ── helpers（对齐 session-lifecycle.test.ts 形态） ──

/** 创建可观察 eventBus.emit / appendEntry / 工具与命令注册的 mock ExtensionAPI，捕获 session_start handler。 */
function createMockPi(): {
  pi: ExtensionAPI;
  emits: Array<{ channel: string; data: unknown }>;
  appendEntryCalls: Array<{ customType: string; data: unknown }>;
  toolRegistrations: string[];
  commandRegistrations: string[];
  getSessionStartHandler: () => ((event: unknown, ctx: unknown) => Promise<void>) | undefined;
} {
  let sessionStartHandler: ((event: unknown, ctx: unknown) => Promise<void>) | undefined;
  const emits: Array<{ channel: string; data: unknown }> = [];
  const appendEntryCalls: Array<{ customType: string; data: unknown }> = [];
  const toolRegistrations: string[] = [];
  const commandRegistrations: string[] = [];
  const events = {
    emit(channel: string, data: unknown): void {
      emits.push({ channel, data });
    },
  };
  const noop = (): void => {
    /* mock */
  };
  const pi = new Proxy<ExtensionAPI>({} as ExtensionAPI, {
    get(_target, prop: string | symbol): unknown {
      if (prop === "on") {
        return (event: string, handler: (...args: unknown[]) => unknown) => {
          if (event === "session_start") {
            sessionStartHandler = handler as (event: unknown, ctx: unknown) => Promise<void>;
          }
        };
      }
      if (prop === "events") return events;
      if (prop === "appendEntry") {
        return (customType: string, data: unknown) => {
          appendEntryCalls.push({ customType, data });
        };
      }
      if (prop === "registerTool") {
        return (tool: { name?: string }) => {
          toolRegistrations.push(tool?.name ?? "<anonymous>");
        };
      }
      if (prop === "registerCommand") {
        return (cmd: { name?: string }) => {
          commandRegistrations.push(cmd?.name ?? "<anonymous>");
        };
      }
      if (prop === "sendMessage") return noop;
      if (prop === "registerMessageRenderer") return noop;
      return noop;
    },
  });
  return {
    pi,
    emits,
    appendEntryCalls,
    toolRegistrations,
    commandRegistrations,
    getSessionStartHandler: () => sessionStartHandler,
  };
}

/** 最小 ExtensionContext mock。 */
function createMockCtx(): Record<string, unknown> {
  return {
    cwd: "/home/user/project",
    mode: "tui",
    modelRegistry: {
      getAvailable: () => [],
      find: () => undefined,
      hasConfiguredAuth: () => false,
    },
    model: undefined,
    sessionManager: {
      getSessionId: () => "session-once-1",
      getSessionFile: () => "/home/user/.pi/agent/sessions/session-once-1.jsonl",
      getSessionDir: () => "/home/user/.pi/agent/sessions",
      getCwd: () => "/home/user/project",
      getEntries: () => [],
      getBranch: () => [],
      getLeafId: () => null,
      getLeafEntry: () => undefined,
      getEntry: () => undefined,
      getHeader: () => null,
      getTree: () => [],
      getSessionName: () => undefined,
    },
    isIdle: () => true,
  };
}

// ── tests ──

describe("session_start 双派发幂等检查（oncePerProcess，u-audit-fix）", () => {
  it("双派发下五项跨 session 副作用操作各执行 1 次（recoverCrashedRuns 已移出检查，B1）", async () => {
    // ⑪ 模拟恢复一个 run：onRunRecovered 回调 → [W2/V4 D6] pi.appendEntry 直落
    //（真实链路观察点——注销不经 emit）
    mockRecoverCrashedRuns.mockImplementation(async (
      _store: unknown,
      _runs: unknown,
      _reason: string,
      opts?: { onRunRecovered?: (payload: unknown) => void },
    ) => {
      opts?.onRunRecovered?.({ id: "wf-recover-1", reason: "failed" });
    });

    const { pi, appendEntryCalls, getSessionStartHandler } = createMockPi();
    subagentsExtension(pi);
    // factory 体内有一次无检查的 syncEnginesFile（U7b，模块加载期兜底，u-audit 范围外）
    // ——清计数后只观察 handler 双派发窗口。
    vi.clearAllMocks();

    const handler = getSessionStartHandler();
    expect(handler).toBeDefined();
    const ctx = createMockCtx();
    await handler!({ type: "session_start", reason: "startup" }, ctx);
    await handler!({ type: "session_start", reason: "resume" }, ctx);

    // 探针 a：handler 体执行 2 次（防误伤项证明双派发真实发生，见下一用例的 ×2 断言）
    // + 五项包装操作各执行 1 次
    expect(mockSyncEnginesFile).toHaveBeenCalledTimes(1);
    expect(mockStartGcTimer).toHaveBeenCalledTimes(1);
    expect(mockRecoverManifestTmpFiles).toHaveBeenCalledTimes(1);
    expect(mockRebuildIndexes).toHaveBeenCalledTimes(1);
    expect(mockScan).toHaveBeenCalledTimes(1);
    // [B1] recoverCrashedRuns 不再挂进程级检查：每 session_start 各跑一次（×2）——
    // 双派发是幂等空转（第二次 loadAll 全终态）。mock 恒回调故 unregister = 2；
    // 真实幂等语义（第二次直落 0 条）由 session-lifecycle.test.ts 的 B1 用例锁定。
    expect(mockRecoverCrashedRuns).toHaveBeenCalledTimes(2);
    expect(mockRecoverCrashedRuns.mock.calls[0]?.[2]).toBe("Process killed (kill-9 or crash recovery)");
    // [W2/V4 D6] 注销直落 appendEntry：每派发恰一条（reason/status 与生产同构）
    const unregister = appendEntryCalls.filter((c) => c.customType === "pending:unregister");
    expect(unregister).toHaveLength(2);
    expect(unregister[0]!.data).toEqual({
      id: "wf-recover-1",
      reason: "failed",
      status: mapReasonToStatus("failed"),
    });
  });

  it("防误伤（子进程形态）：③identity appendEntry 每 session_start 执行（双派发 ×2）且不装配派发件", async () => {
    // ③ identity 只在子进程 env 注入时写（主进程跳过）——注入后双派发应 ×2
    process.env.PI_SUBAGENT_SELF_RECORD_ID = "rec-once-1";
    process.env.PI_SUBAGENT_AGENT = "reviewer";
    try {
      const { pi, appendEntryCalls, toolRegistrations, commandRegistrations, getSessionStartHandler } =
        createMockPi();
      subagentsExtension(pi);
      vi.clearAllMocks();

      const handler = getSessionStartHandler();
      expect(handler).toBeDefined();
      const ctx = createMockCtx();
      await handler!({ type: "session_start", reason: "startup" }, ctx);
      await handler!({ type: "session_start", reason: "resume" }, ctx);

      // ③ 本 session entry：每派发一次（进程级 flag 会杀掉后续 session 的 identity 写入）
      const identityEntries = appendEntryCalls.filter((c) => c.customType === IDENTITY_CUSTOM_TYPE);
      expect(identityEntries).toHaveLength(2);
      // [禁嵌套] 子进程形态不装配派发件：工具 / 命令零注册、service 不装配——
      // 嵌套派发从能力上不存在（宿主形态的 ⑥ 断言见下一用例）
      expect(toolRegistrations).toHaveLength(0);
      expect(commandRegistrations).toHaveLength(0);
      expect(mockInitSession).not.toHaveBeenCalled();
      expect(mockInitModel).not.toHaveBeenCalled();
    } finally {
      delete process.env.PI_SUBAGENT_SELF_RECORD_ID;
      delete process.env.PI_SUBAGENT_AGENT;
    }
  });

  it("防误伤（宿主形态）：⑥initSession 每 session_start 执行（双派发 ×2）", async () => {
    // 宿主形态（无子进程 env）下 service 覆盖式注入的防误伤语义保持：SR-3 要求每
    // session_start 重新注入——原「env 注入 + 全装配」组合验证随禁嵌套分流拆出本用例
    //（env 注入即子进程精简装配，见上一用例）。
    const { pi, getSessionStartHandler } = createMockPi();
    subagentsExtension(pi);
    vi.clearAllMocks();

    const handler = getSessionStartHandler();
    expect(handler).toBeDefined();
    const ctx = createMockCtx();
    await handler!({ type: "session_start", reason: "startup" }, ctx);
    await handler!({ type: "session_start", reason: "resume" }, ctx);

    expect(mockInitSession).toHaveBeenCalledTimes(2);
    expect(mockInitModel).toHaveBeenCalledTimes(2);
  });
});
