// session-lifecycle-merged.test.ts —— subagent-workflow 集成池合并产物（2026-12-04 集成池合并批次，分析组 G1）。
// 锚载体：session-lifecycle（真装配维护回合域本体）吸收 scenario-orphan-reap（同域场景层）。
// mock 相容（分析 §1.5 孪生 diff）：两来源 14 个 vi.mock 同目标——7 工厂逐字同、7 壳层模块仅形式差，
// 统一取 lifecycle 捕获变量形态（tool-workflow 的 mockRegisterWorkflowTool 被 lifecycle 断言消费，
// orphan 无断言消费——实测零风险）；lifecycle 独有目标 ../interface/command/subagent-model.ts
// 并入后对 orphan 只多一层无效 stub（orphan 不触该命令）。
// 文件级 hook 说明：lifecycle 原文件级 beforeEach/afterEach（clearAllMocks / store 复位 / 单例槽
// 兜底 / oncePerProcess 重置 / unstubAllEnvs）保持文件级——对 orphan 来源用例为纯安全网
// （orphan 用例自带 describe 级 rebind，且不消费任何 mock 调用记录）；orphan 的共享 helper
// （makePi/makeCtx/runMaintenanceRound/OLD）为 orphan 两个 describe 共用，保留在来源分节级
// （原名与 lifecycle helper 无冲突，用例全名不变、零新增层级）。
// fs-pool / e2e-map 登记同步由集成池合并批次统一收口。
//
// 来源：
//   - src/__tests__/session-lifecycle.test.ts（26 用例，skip 0）
//   - src/__tests__/scenario-orphan-reap.test.ts（9 用例，skip 1——root 进程 chmod 不生效门段）

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// ── mock modules（在 import 前声明）──

// getAgentDir 可变锚：兜底维护回合行为断言（组 3）把 agentDir 指进临时目录，其余
// 用例消费缺省假路径（形态不变）。
const { mockAgentDir } = vi.hoisted(() => ({
  mockAgentDir: { current: "/home/user/.pi/agent" },
}));
vi.mock("@earendil-works/pi-coding-agent", () => ({
  getAgentDir: () => mockAgentDir.current,
}));
vi.mock("@zhushanwen/subagent-core/execution/worktree/worktree-manager.ts", () => ({
  WorktreeManager: class {
    scan = vi.fn(async () => {});
    cleanup = vi.fn();
    create = vi.fn();
    collectPatch = vi.fn();
    registerPid = vi.fn();
  },
}));
vi.mock("@zhushanwen/subagent-core/execution/persistence/engine-journal-gc.ts", () => ({
  startEngineJournalGcTimer: vi.fn(),
}));

// seam 组（第 1 组 describe）直接 import session-lifecycle——它消费的默认实现走
// 下列 mock；seam 用例全部经 deps 注入 fake，mock 仅作默认实现的安全网。
vi.mock("@zhushanwen/subagent-core/execution/assembly/model-config-service.ts", () => ({
  ModelConfigService: class {
    initModel = vi.fn();
    reloadGlobalConfig = vi.fn(() => ({ status: "absent", config: { version: 1, maxConcurrent: 6 } }));
  },
  getModelConfigService: () => null,
  setModelConfigService: vi.fn(),
}));
// [H3/R6 连带] R6 把单例访问器族外移 service/service-bootstrap.ts（barrel 改从 bootstrap
// re-export），SubagentService 类仍从壳直接导出——mock 必须按 barrel 实际取符号的两条
// 路径分开挂：壳 mock 留 SubagentService 假类（拦 new 分支构造），bootstrap mock 经
// importOriginal 只替换单例访问器（拦槽读写；真实装配逻辑保留——其内部
// new 的是模块图中已被 mock 的假壳类，行为等价 R6 前；原 createSubagentService
// 工厂已随 2026-09-13 barrel 收窄删除）。
vi.mock("@zhushanwen/subagent-core/execution/subagent-service.ts", () => ({
  SubagentService: class {
    initSession = vi.fn();
    recoverManifestTmpFiles = vi.fn(async () => ({ deleted: 0, recovered: 0 }));
    // [U4c/G1] boot 全量重建钩子（runProcessLevelMaintenance 消费方）
    rebuildIndexes = vi.fn(() => 0);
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

// 检查组（挂载 index.ts）的 store 可控点：index.ts 走默认 createRunStore（真实
// JsonlRunStore 类经 mock 替换），loadAll 行为由 mountWithLoadAll 注入。
const { mockStoreLoadAll } = vi.hoisted(() => ({
  mockStoreLoadAll: vi.fn(async () => []),
}));
vi.mock("../jsonl-run-store.ts", () => ({
  JsonlRunStore: class {
    loadAll = mockStoreLoadAll;
    save = vi.fn(async () => {});
    dispose = vi.fn(async () => {});
    flushPendingSaves = vi.fn(async () => {});
  },
}));

// 检查组（第 2 组 describe）挂载 index.ts 所需的 interface 层 mock（防真实
// registerTool 打在 Proxy pi 上）；registerWorkflowTool 捕获 lazyDeps 供断言。
const { mockRegisterWorkflowTool } = vi.hoisted(() => ({
  mockRegisterWorkflowTool: vi.fn(),
}));
vi.mock("../interface/tool/subagent-tool.ts", () => ({
  registerSubagentTool: vi.fn(),
}));
vi.mock("../interface/command/subagents.ts", () => ({
  registerSubagentsCommand: vi.fn(),
}));
vi.mock("../interface/command/subagent-model.ts", () => ({
  registerSubagentModelCommand: vi.fn(),
}));
vi.mock("../interface/gui/bg-notify-render.ts", () => ({
  renderBgNotifyMessage: vi.fn(),
}));
vi.mock("../interface/tool/tool-workflow.ts", () => ({
  registerWorkflowTool: mockRegisterWorkflowTool,
}));
// subagents 批量 tool（u2）：与其余注册调用同一处理——本文件的 fake pi 无
// registerTool（挂载用例只需 factory 跑到 session 生命周期装配）。
vi.mock("../interface/tool/tool-subagents.ts", () => ({
  registerSubagentsTool: vi.fn(),
}));
vi.mock("../interface/tool/tool-workflow-script.ts", () => ({
  registerWorkflowScriptTool: vi.fn(),
}));
vi.mock("../interface/command/commands.ts", () => ({
  registerWorkflowsCommand: vi.fn(),
}));

// ── import 被测模块（模块图静态加载一次，beforeEach 显式重置模块级状态） ──
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// [W2/V4 D6] 直落断言消费的 protocol SSOT（customType 常量 + status 映射单点）
import { mapReasonToStatus, PENDING_UNREGISTER_ENTRY_TYPE } from "@zhushanwen/extension-protocol";
import { STALE_CTX_MARKER, _resetOncePerProcessForTest } from "@zhushanwen/pi-ext-guards";
import { IDENTITY_CUSTOM_TYPE, isRunSettled, noteRebuiltSettlement } from "@zhushanwen/subagent-core";
import { getSubagentRecordsDir, resolvePiWorkflowRunsDir } from "@zhushanwen/subagent-core";
import type { WorkflowRun as WorkflowRunType } from "@zhushanwen/subagent-core/orchestration/models/workflow-run.ts";
// 保留窗口 env 通道仅测试消费，深路径直取（对齐 retention 测试先例）
import { ORPHAN_RUN_GRACE_WINDOW_MS_ENV, STATE_TTL_MS_ENV } from "@zhushanwen/subagent-core/execution/persistence/run-state-evidence.ts";
// engine journal gc 抛错条的观测点：深路径直取 mock 实例（文件顶部 vi.mock 同路径——
// 同一 mock 实例，被测 barrel import 归一到同一物理模块）
import { startEngineJournalGcTimer } from "@zhushanwen/subagent-core/execution/persistence/engine-journal-gc.ts";
// 通知记录集重置导出（beforeEach 显式清空，对齐 index-session-start 先例）
import { WorkflowRun } from "@zhushanwen/subagent-core";
import { Budget } from "@zhushanwen/subagent-core";
import { Trace } from "@zhushanwen/subagent-core";
import type { SessionLifecycleDeps } from "../session-lifecycle.ts";
import { setupSessionLifecycle } from "../session-lifecycle.ts";
import subagentsExtension from "../index.ts";
// 组 6 域隔离条的调用断言范围；vi.mock 已在文件顶部拦截同路径（同一 mock 实例）。
import { registerSubagentTool } from "../interface/tool/subagent-tool.ts";
// 组 1「new 分支」/ 组 3 观测点：单例访问器 + 双 Service 假类（mock 实例，与被测
// 装配消费同一模块图——模块图单实例后静态引用即被测引用）。
import {
  GLOBAL_SLOT_KEYS,
  ModelConfigService,
  setModelConfigService,
  setSubagentService,
  SubagentService,
} from "@zhushanwen/subagent-core";

// factory 体内的 process 信号 hook（SIGTERM/SIGINT/beforeExit 收割防线）按 factory
// 调用叠加注册——本文件 5 次 factory 调用（组 2×3 + 组 6×2）计 15 个 listener，超
// Node 默认阈值 10 触发误报警告，抬高上限（生产单 factory 恒 3 个 listener）。
process.setMaxListeners(50);

// ── helpers ──

/** 重置双 Service 单例槽（本文件访问器已被 mock 拦截，槽位正常路径不写入；重置是
 *  防线外兜底——防真实 service-bootstrap 经其他导入侧写槽后跨用例泄漏，与
 *  index-session-start 先例同款）。 */
function resetLifecycleSlots(): void {
  for (const key of [GLOBAL_SLOT_KEYS.service, GLOBAL_SLOT_KEYS.modelService]) {
    const slot = Reflect.get(globalThis, Symbol.for(key)) as { current: unknown } | undefined;
    if (slot) slot.current = null;
  }
}

interface EntryRecord {
  customType: string;
  data: unknown;
}

/** 最小 typed fake pi：appendEntry/events.emit/on/sendMessage 四成员（设计 §3.1 fake 形态）。 */
function createFakePi(): {
  pi: ExtensionAPI;
  entries: EntryRecord[];
  emits: Array<{ channel: string; data: unknown }>;
} {
  const entries: EntryRecord[] = [];
  const emits: Array<{ channel: string; data: unknown }> = [];
  const noop = (): void => { /* fake */ };
  const pi = {
    appendEntry: (customType: string, data: unknown) => {
      entries.push({ customType, data });
    },
    events: {
      emit: (channel: string, data: unknown) => {
        emits.push({ channel, data });
      },
    },
    on: noop,
    sendMessage: noop,
    registerTool: noop,
  } as unknown as ExtensionAPI;
  return { pi, entries, emits };
}

/** 最小 ExtensionContext fake。mode/ui 可选注入（streamSink 检查观测点：rpc 下 ui.setWidget）。 */
function createFakeCtx(
  sessionId = "session-seam-1",
  mode: "tui" | "rpc" | "json" | "print" = "tui",
): ExtensionContext & { ui?: { setWidget: ReturnType<typeof vi.fn> } | undefined } {
  return {
    cwd: "/home/user/project",
    mode,
    modelRegistry: { getAvailable: () => [], find: () => undefined, hasConfiguredAuth: () => false },
    model: undefined,
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => "/home/user/.pi/agent/sessions/seam.jsonl",
      getEntries: () => [],
    },
    ui: mode === "rpc" ? { setWidget: vi.fn() } : undefined,
  } as unknown as ExtensionContext & { ui?: { setWidget: ReturnType<typeof vi.fn> } | undefined };
}

/** 构造可重新加载进内存的 WorkflowRun（reconstruct 跳过 I1 校验）。 */
function makeRun(runId: string, status: "running" | "done"): WorkflowRunType {
  const run = WorkflowRun.reconstruct(
    runId,
    { scriptSource: "async function execute() {}", args: {}, scriptName: "test", scriptPath: "/fake/test.js" },
    {
      // [D6(a) 第 3 步] 聚合快照不持生命周期轴：done 形态的终局事实由下方注册表
      // 条目承载（生产 = 壳重建点 noteRebuiltSettlement 注入）。
      ...(status === "done" ? { reason: "completed" as const } : {}),
      budget: new Budget({ maxTokens: 1000 }),
      calls: new Map(),
      trace: new Trace(),
      errorLogs: [],
    },
    { startedAt: new Date().toISOString() },
  );
  if (status === "done") {
    noteRebuiltSettlement(runId, { outcome: "done", settledAt: Date.now() });
  }
  return run;
}

/** 构造可控 fake store（注入 deps.createRunStore）。 */
function makeFakeStore(loadAll: () => Promise<WorkflowRunType[]>): {
  loadAll: () => Promise<WorkflowRunType[]>;
  save: (run: WorkflowRunType) => Promise<void>;
  dispose: () => Promise<void>;
} {
  return {
    loadAll,
    save: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
  };
}

/** 挂载 index.ts 并跑一次 session_start（loadAll 行为可配），返回检查/恢复观测点：
 *  pi / appendEntry entries / lazyDeps。检查组（组 2）与 crash-recovery 吸收组
 *  （组 6）共用本挂载 harness（仅此一份）。 */
async function mountWithLoadAll(loadAll: () => Promise<WorkflowRunType[]>): Promise<{
  pi: ExtensionAPI;
  entries: EntryRecord[];
  lazyDeps: { store: unknown };
}> {
  mockStoreLoadAll.mockImplementation(loadAll);
  let sessionStartHandler: ((event: unknown, ctx: unknown) => Promise<void>) | undefined;
  const entries: EntryRecord[] = [];
  const noop = (): void => { /* fake */ };
  const pi = {
    appendEntry: (customType: string, data: unknown) => {
      entries.push({ customType, data });
    },
    events: { emit: noop },
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      if (event === "session_start") {
        sessionStartHandler = handler as (event: unknown, ctx: unknown) => Promise<void>;
      }
    },
    sendMessage: noop,
    registerMessageRenderer: noop,
    registerTool: noop,
  } as unknown as ExtensionAPI;

  subagentsExtension(pi);

  const handler = sessionStartHandler!;
  await handler({ type: "session_start" }, createFakeCtx("session-guard-1"));

  // registerWorkflowTool 第二参 = lazyDeps（LauncherDeps getter 形态，u-5b 领地改写）
  const lazyDeps = mockRegisterWorkflowTool.mock.calls[0]?.[1] as { store: unknown };
  return { pi, entries, lazyDeps };
}

// [组 5a 瘦身] 模块图静态加载一次（文件顶部 import），beforeEach 显式重置全部被
// 用例消费的模块级状态，与旧「resetModules + 动态 import 全图重求值」等价：
//   ① oncePerProcess 检查 Map（ext-guards 模块级）——session_start 的六项跨 session
//      副作用（worktree-scan / retention-maintenance-round 等）都经它单次放行；不清则
//      首个挂载/装配用例消费 key 后，后续用例的 scan 断言 / 组 4 维护回合 / kill-9 恢复
//      链静默旁路（storeHealthy 恒 true 等断言失真）。
//   ③ 双 Service 单例槽（globalThis Symbol）——resetLifecycleSlots 兜底清空。
//   ④ mock 调用记录——vi.clearAllMocks()（mock 工厂仅创建一次，调用记录逐用例清）。
// 生产代码的模块级可变状态核对结论：cachedMainSessionFile（session-lifecycle.ts）
// 每次 session_start 无条件刷新，无重置必要；workflow 域 sessionState/lsRef 等为
// per-factory 闭包状态，随每次 mount 新建，无跨用例泄漏面。
beforeEach(() => {
  vi.clearAllMocks();
  mockStoreLoadAll.mockResolvedValue([]);
  resetLifecycleSlots();
  _resetOncePerProcessForTest();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// ── 组 1：bootstrap seam（deps 注入直测） ────────────────────────────────────────

describe("setupSessionLifecycle — bootstrap seam（设计 §3.1）", () => {
  it("deps.worktreeManager 注入 fake：session_start 恰好 scan 一次（ADR-035 reaper 一行行为一个注入点）", async () => {
    const { pi } = createFakePi();
    const fakeWtm = { scan: vi.fn(async () => {}) };
    const deps: SessionLifecycleDeps = { worktreeManager: fakeWtm };

    await setupSessionLifecycle(pi, createFakeCtx(), deps);

    expect(fakeWtm.scan).toHaveBeenCalledTimes(1);
    expect(fakeWtm.scan).toHaveBeenCalledWith();
  });

  it("deps.createServices 注入 fake：装配走注入工厂，其 service 供 manifest 恢复与 SAR 委托", async () => {
    const { pi } = createFakePi();
    const fakeService = {
      recoverManifestTmpFiles: vi.fn(async () => ({ deleted: 0, recovered: 0 })),
      rebuildIndexes: vi.fn(() => 0),
    };
    const fakeModelService = {
      reloadGlobalConfig: vi.fn(() => ({ status: "absent", config: { version: 1, maxConcurrent: 6 } })),
    };
    const createServices = vi.fn(() => ({
      service: fakeService,
      modelService: fakeModelService,
      reused: false,
    }));
    const deps: SessionLifecycleDeps = {
      createServices: createServices as unknown as SessionLifecycleDeps["createServices"],
    };

    const result = await setupSessionLifecycle(pi, createFakeCtx("session-svc-1"), deps);

    expect(createServices).toHaveBeenCalledTimes(1);
    expect(fakeService.recoverManifestTmpFiles).toHaveBeenCalledTimes(1);
    // 装配结果回传：sessionId/storeHealthy/lastEngine（absent → 归一 'pi'）
    expect(result.sessionId).toBe("session-svc-1");
    expect(result.storeHealthy).toBe(true);
    expect(result.lastEngine).toBe("pi");
  });

  it("默认 createServices（访问器槽为 null）→ new 分支：双 Service 构造 + 双 set 各恰一次 + init 无条件执行（D8）", async () => {
    // createServices（访问器槽为 null）→ 走默认 createOrReuseServices 的 new 半边
    // （existing-??-new）。设计 §3.1「单例语义保持」+ §3.6 D8：仅 !existing 时
    // set；initModel/initSession 无条件执行——existingService === null ⟹
    // reused === false（createOrReuseServices 的 reused 仅由 existing 派生，无
    // 任何「跳过 init」分支），故构造 + 双 set 即 reused=false 的构造性证据。
    const { pi } = createFakePi();

    await setupSessionLifecycle(pi, createFakeCtx("session-new-1"), {});

    // 双 set 各恰一次，写入的是新构造实例（mock 类被实例化 = new 分支发生）。
    // 断言目标 = 静态导入的 mock 实例（与被测 setupSessionLifecycle 消费同一模块
    // 图——模块图单实例后静态引用即被测引用，vi.mock 子路径解析归一到 barrel
    // re-export 的同一物理模块）。
    const setSubagentCalls = vi.mocked(setSubagentService).mock.calls;
    const setModelCalls = vi.mocked(setModelConfigService).mock.calls;
    expect(setSubagentCalls).toHaveLength(1);
    expect(setModelCalls).toHaveLength(1);
    const svc = setSubagentCalls[0]?.[0];
    const modelSvc = setModelCalls[0]?.[0];
    expect(svc).toBeInstanceOf(SubagentService);
    expect(modelSvc).toBeInstanceOf(ModelConfigService);
    // init 无条件执行（D8）：new 实例的 initModel/initSession 仍被调（与
    // existing 分支共用同一行接线代码）
    expect(svc?.initSession).toHaveBeenCalledTimes(1);
    expect(modelSvc?.initModel).toHaveBeenCalledTimes(1);
  });

  it("deps.createRunStore 注入 fake：loadAll 成功 → storeHealthy=true，runs 重新加载进内存", async () => {
    const { pi } = createFakePi();
    const doneRun = makeRun("wf-seam-done", "done");
    const fakeStore = makeFakeStore(vi.fn(async () => [doneRun]));
    const deps: SessionLifecycleDeps = {
      createRunStore: vi.fn(() => fakeStore as never),
    };

    const result = await setupSessionLifecycle(pi, createFakeCtx(), deps);

    expect(result.storeHealthy).toBe(true);
    expect(result.runs.has("wf-seam-done")).toBe(true);
    expect(result.store).toBe(fakeStore);
  });

  it("store.loadAll 失败 → result.storeHealthy=false（MF-1 fail-fast 语义经 result 回传）", async () => {
    const { pi } = createFakePi();
    const fakeStore = makeFakeStore(vi.fn(async () => {
      throw new Error("disk corruption");
    }));
    const deps: SessionLifecycleDeps = { createRunStore: () => fakeStore as never };

    const result = await setupSessionLifecycle(pi, createFakeCtx(), deps);

    expect(result.storeHealthy).toBe(false);
  });

  it("kill-9 恢复（[D2]/[D15] 中断收编）：running run 落 run-interrupted + pending:unregister 直落（reason interrupted）+ 零 save", async () => {
    const { pi, entries, emits } = createFakePi();
    // 通知发送侧 spy 化：检查「中断 run 不产生 workflow-result 完成通知」（[W2 场景 4]
    // 断言——收编路径无通知回调，构造性成立；若未来壳侧装配误把 onRunDone 接进恢复
    // 链，此断言红灯）
    const sendMessage = vi.fn();
    pi.sendMessage = sendMessage;
    const runningRun = makeRun("wf-seam-k9", "running");
    const save = vi.fn(async () => {});
    const fakeStore = makeFakeStore(vi.fn(async () => [runningRun]));
    fakeStore.save = save;
    const deps: SessionLifecycleDeps = { createRunStore: () => fakeStore as never };

    const result = await setupSessionLifecycle(pi, createFakeCtx(), deps);

    // [D2] 中断非终局：内存可观测的 status 维持 running（活体写点停更——终局判据归
    // record fold）；state.error 承载 kill 文本
    expect(isRunSettled(runningRun)).toBe(false);
    expect(runningRun.state.error).toContain("Process killed");
    // [W2/V4 D6] 注销直写权威部分：appendEntry 直接落盘（emit 链在 reload 转换窗
    // 失效——[reload-closeout D4] 定案在恢复链同样适用）。data 形状与 finalizeRun
    // 直落 / reconcile-sweep 补注销同构（status 经 protocol mapReasonToStatus 单点）。
    const unregister = entries.find((e) => e.customType === PENDING_UNREGISTER_ENTRY_TYPE);
    // [D15] 中断路径不经 finalizeRun（终局 coda 专属）——register/unregister 的
    // 直落与保存语义随中断收编收敛：零 save（v1 尾段删除——[D1] 无覆盖写）
    expect(save).toHaveBeenCalledTimes(0);
    // 零 emit：pending:unregister 不再经事件通道（验落定款：壳侧 emit 0）
    expect(emits.find((e) => e.channel === "pending:unregister")).toBeUndefined();
    // 零完成通知：恢复链无通知回调（场景 4 断言环——收编 run 不发 workflow-result）
    expect(sendMessage).not.toHaveBeenCalled();
    expect(result.storeHealthy).toBe(true);
  });

  it("子进程 env 注入：identity custom entry 落 appendEntry，11 字段与 env 全量映射（唯一子进程正例；不含 chatMode——modeless 波5 停写）", async () => {
    // 吸收自 index-session-start-identity.test.ts（11 字段全量映射为其唯一子进程正例）
    vi.stubEnv("PI_SUBAGENT_SELF_RECORD_ID", "rec-seam-1");
    vi.stubEnv("PI_SUBAGENT_AGENT", "worker");
    vi.stubEnv("PI_SUBAGENT_MODE", "background");
    vi.stubEnv("PI_SUBAGENT_TASK", "fix the bug");
    vi.stubEnv("PI_SUBAGENT_SLUG", "fix-bug");
    vi.stubEnv("PI_SUBAGENT_STARTED_AT", "1700000000000");
    vi.stubEnv("PI_SUBAGENT_ROOT_SESSION_ID", "root-session-9");
    vi.stubEnv("PI_SUBAGENT_PARENT_RECORD_ID", "rec-parent-0");
    vi.stubEnv("PI_SUBAGENT_DEPTH", "2");
    vi.stubEnv("PI_SUBAGENT_FORK_DEPTH", "1");
    vi.stubEnv("PI_SUBAGENT_WORKTREE", "true");
    const { pi, entries } = createFakePi();

    await setupSessionLifecycle(pi, createFakeCtx(), {});

    const identityEntry = entries.find((e) => e.customType === IDENTITY_CUSTOM_TYPE);
    expect(identityEntry).toBeDefined();
    expect(identityEntry!.data).toMatchObject({
      id: "rec-seam-1",
      agent: "worker",
      mode: "background",
      task: "fix the bug",
      slug: "fix-bug",
      startedAt: 1700000000000,
      rootSessionId: "root-session-9",
      parentRecordId: "rec-parent-0",
      depth: 2,
      forkDepth: 1,
      // [review round2] worktree 隔离标志经 env 贯穿写入 identity entry（跨重启重建
      // 拒绝续聊的数据源）
      worktree: true,
    });
    expect(Object.keys(identityEntry!.data as object)).not.toContain("chatMode");
  });

  it("可选字段缺失（slug/parentRecordId/forkDepth/worktree 未注入）：identity 仍写入，可选字段为默认", async () => {
    // 吸收自 index-session-start-identity.test.ts；stubEnv(key, undefined) = 删除
    // 语义（vitest 4 实装核实），显式保证可选键缺席，不依赖外层环境。
    vi.stubEnv("PI_SUBAGENT_SELF_RECORD_ID", "rec-seam-2");
    vi.stubEnv("PI_SUBAGENT_AGENT", "explorer");
    vi.stubEnv("PI_SUBAGENT_MODE", "background");
    vi.stubEnv("PI_SUBAGENT_TASK", "scan code");
    vi.stubEnv("PI_SUBAGENT_STARTED_AT", "1700000000002");
    vi.stubEnv("PI_SUBAGENT_ROOT_SESSION_ID", "root-9");
    vi.stubEnv("PI_SUBAGENT_DEPTH", "1");
    vi.stubEnv("PI_SUBAGENT_SLUG", undefined);
    vi.stubEnv("PI_SUBAGENT_PARENT_RECORD_ID", undefined);
    vi.stubEnv("PI_SUBAGENT_FORK_DEPTH", undefined);
    vi.stubEnv("PI_SUBAGENT_WORKTREE", undefined);
    const { pi, entries } = createFakePi();

    await setupSessionLifecycle(pi, createFakeCtx(), {});

    const identityEntry = entries.find((e) => e.customType === IDENTITY_CUSTOM_TYPE);
    expect(identityEntry).toBeDefined();
    const data = identityEntry!.data as Record<string, unknown>;
    // 必填字段正常
    expect(data.id).toBe("rec-seam-2");
    expect(data.agent).toBe("explorer");
    expect(data.mode).toBe("background");
    expect(data.startedAt).toBe(1700000000002);
    // 可选字段缺失 → undefined / false（chatMode 已随 modeless 波1 停写，键不存在）
    expect(Object.keys(data)).not.toContain("chatMode");
    expect(data.slug).toBeUndefined();
    expect(data.parentRecordId).toBeUndefined();
    expect(data.forkDepth).toBeUndefined();
    expect(data.worktree).toBe(false);
  });

  it("worktree scan 抛错不阻断 session_start（装配后续步骤仍执行）", async () => {
    // 吸收自 session-start-reaper.test.ts；阻断观察 = 装配后续步骤（ADR-035
    // manifest 恢复接线）仍执行——scan 抛错被「失败记日志不阻断」兜住。
    const { pi } = createFakePi();
    const fakeService = {
      initSession: vi.fn(),
      recoverManifestTmpFiles: vi.fn(async () => ({ deleted: 0, recovered: 0 })),
      rebuildIndexes: vi.fn(() => 0),
    };
    const fakeModelService = {
      initModel: vi.fn(),
      reloadGlobalConfig: vi.fn(() => ({ status: "absent", config: { version: 1, maxConcurrent: 6 } })),
    };
    const deps: SessionLifecycleDeps = {
      worktreeManager: {
        scan: (): Promise<void> => {
          throw new Error("git not found");
        },
      },
      createServices: vi.fn(() => ({
        service: fakeService,
        modelService: fakeModelService,
        reused: false,
      })) as unknown as SessionLifecycleDeps["createServices"],
    };

    const result = await setupSessionLifecycle(pi, createFakeCtx(), deps);
    // 装配结果回传面：storeHealthy 默认真 + sessionId 回显（scan 抛错不吞装配结果）
    expect(result.storeHealthy).toBe(true);
    expect(result.sessionId).toBe("session-seam-1");

    expect(fakeService.recoverManifestTmpFiles).toHaveBeenCalledTimes(1);
  });

  it("mainSessionFile 解析值直传 initSession（按 sessionId 解析 miss → 回退 getSessionFile）", async () => {
    // 吸收自 session-start-reaper.test.ts（形态适配：旧观测点 = 整类 mock 构造
    // 参数，现行生产 = initSession.mainSessionFile 值直传，断言意图不变）。
    // initSession 接线住默认 createOrReuseServices（deps.createServices 注入会绕过
    // 它）——走默认装配 + barrel set 调用观察（组 1「new 分支」用例同款手法）。
    const { pi } = createFakePi();

    await setupSessionLifecycle(pi, createFakeCtx("session-mf-1"), {});

    // stub agentDir 下按 sessionId 解析未命中 → 回退 ctx.sessionManager.getSessionFile()
    const svc = vi.mocked(setSubagentService).mock.calls[0]?.[0] as
      | { initSession: ReturnType<typeof vi.fn> }
      | undefined;

    // stub agentDir 下按 sessionId 解析未命中 → 回退 ctx.sessionManager.getSessionFile()
    expect(svc!.initSession).toHaveBeenCalledTimes(1);
    const initArg = svc!.initSession.mock.calls[0]?.[0] as { mainSessionFile?: string | undefined };
    expect(initArg.mainSessionFile).toBe("/home/user/.pi/agent/sessions/seam.jsonl");
  });

  it("engine journal gc 抛错不阻断 session_start（catch 记日志，manifest tmp sweep 等后续维护仍执行）", async () => {
    // 进程级维护首段（engine journal gc 接线）的失败语义侧：startEngineJournalGcTimer
    // 同步抛错 → runProcessLevelMaintenance 首段 catch 吞掉（失败记日志不阻断），
    // 后续维护（manifest tmp sweep / rebuildIndexes / worktree scan）与装配回传照常。
    const gcMock = vi.mocked(startEngineJournalGcTimer);
    gcMock.mockImplementation(() => {
      throw new Error("gc timer boom");
    });
    try {
      const { pi } = createFakePi();
      const fakeService = {
        initSession: vi.fn(),
        recoverManifestTmpFiles: vi.fn(async () => ({ deleted: 0, recovered: 0 })),
        rebuildIndexes: vi.fn(() => 0),
      };
      const result = await setupSessionLifecycle(pi, createFakeCtx("session-gc-fail-1"), {
        worktreeManager: { scan: vi.fn(async () => {}) },
        createServices: vi.fn(() => ({
          service: fakeService,
          modelService: {
            initModel: vi.fn(),
            reloadGlobalConfig: vi.fn(() => ({ status: "absent", config: { version: 1, maxConcurrent: 6 } })),
          },
          reused: false,
        })) as unknown as SessionLifecycleDeps["createServices"],
      });

      // catch 不阻断：装配结果照常回传 + 后续维护接线仍执行
      expect(result.storeHealthy).toBe(true);
      expect(result.sessionId).toBe("session-gc-fail-1");
      expect(fakeService.recoverManifestTmpFiles).toHaveBeenCalledTimes(1);
      expect(fakeService.rebuildIndexes).toHaveBeenCalledTimes(1);
    } finally {
      // 恢复无实现形态（vi.clearAllMocks 只清调用记录不清 implementation，须显式还原）
      gcMock.mockReset();
    }
  });

  it("mainSessionFile 真布局按 id 解析命中：sessions/<encoded-cwd>/<ts>_<sessionId>.jsonl（U20——不再扫 agentDir 上级与目录根）", async () => {
    // pi 实装布局（config.js getSessionsDir + session-manager.js newSession）：
    // session 文件落 <agentDir>/sessions/<encoded-cwd>/ 子目录，文件名
    // `<ts>_<sessionId>.jsonl`。夹具复刻该层级（含一个同 id 前缀干扰目录），断言
    // 解析命中真实文件而非回退 getSessionFile——修复前扫 <agentDir>/../sessions 且
    // 在目录根直接 readdir，恒 miss。
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-mf-resolve-"));
    try {
      const agentDir = path.join(tmpDir, "agent");
      const slugDir = path.join(agentDir, "sessions", "--home-user-project--");
      fs.mkdirSync(slugDir, { recursive: true });
      // 干扰形态：目录根的同名文件（旧 bug 版本会在这一层找——修复后子目录枚举不触达）
      fs.writeFileSync(path.join(agentDir, "sessions", `1700000000_session-real-1.jsonl`), "", "utf8");
      // 真布局文件 + 同前缀不同 id 的邻文件（后缀段匹配的判别面）
      fs.writeFileSync(path.join(slugDir, "1700000000_session-real-1.jsonl"), "", "utf8");
      fs.writeFileSync(path.join(slugDir, "1700000001_session-real-12.jsonl"), "", "utf8");
      mockAgentDir.current = agentDir;

      const { pi } = createFakePi();
      await setupSessionLifecycle(pi, createFakeCtx("session-real-1"), {});

      const svc = vi.mocked(setSubagentService).mock.calls[0]?.[0] as
        | { initSession: ReturnType<typeof vi.fn> }
        | undefined;
      const initArg = svc!.initSession.mock.calls[0]?.[0] as { mainSessionFile?: string | undefined };
      expect(initArg.mainSessionFile).toBe(path.join(slugDir, "1700000000_session-real-1.jsonl"));
    } finally {
      mockAgentDir.current = "/home/user/.pi/agent";
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  it("主进程（无 PI_SUBAGENT_SELF_RECORD_ID）不写 identity custom entry", async () => {
    // [S5] 用例隐含依赖「测试进程 env 无 PI_SUBAGENT_SELF_RECORD_ID」——在 pi subagent
    // 进程内跑测试（该 env 已注入）必红。显式 stub 隔离，不依赖外层环境。
    vi.stubEnv("PI_SUBAGENT_SELF_RECORD_ID", "");
    const { pi, entries } = createFakePi();

    await setupSessionLifecycle(pi, createFakeCtx(), {});

    expect(entries.find((e) => e.customType === IDENTITY_CUSTOM_TYPE)).toBeUndefined();
    vi.unstubAllEnvs();
  });
});

// ── 组 2：deps 检查单一出口（u-4 行为变更点，检查收敛为 lazyDeps 单出口） ────

describe("deps 检查单一出口（lazyDeps 属性访问触发）", () => {
  it("session 未初始化：lazyDeps getter throw 'Session not initialized'", async () => {
    // 新 factory 实例，不触发 session_start——sessionState 为空。
    const noop = (): void => { /* fake */ };
    const rawPi = {
      appendEntry: noop,
      events: { emit: noop },
      on: noop,
      sendMessage: noop,
      registerMessageRenderer: noop,
      registerTool: noop,
    } as unknown as ExtensionAPI;
    subagentsExtension(rawPi);
    const rawLazyDeps = mockRegisterWorkflowTool.mock.calls[mockRegisterWorkflowTool.mock.calls.length - 1]?.[1] as { store: unknown };

    expect(() => rawLazyDeps.store).toThrowError("Session not initialized");
  });

  it("store 不健康：检查出口 throw 含 store unavailable / loadAll failed 子串（fail-fast）", async () => {
    const { lazyDeps } = await mountWithLoadAll(async () => {
      throw new Error("disk corruption");
    });

    expect(() => lazyDeps.store).toThrowError(/store unavailable[\s\S]*loadAll failed/);
  });
});

// ── 组 3：streamSink ctx.mode 检查（吸收自 stream-sink-guard.test.ts）──────────
//
// 断言契约来源：session-lifecycle.ts createOrReuseServices 内 streamSink 三元
// ——tui/json/print 下 undefined（无 widget 噪音）；rpc 下注入包装 ctx.ui.setWidget
// 的 sink 对象。接线住默认装配路径（createOrReuseServices），不走 deps.createServices。

describe("streamSink ctx.mode 检查 — 运行时行为（FR-1/FR-2/AC-1/AC-2）", () => {
  /** 默认装配跑一次 session_start，返回 initSession spy 与 ctx（rpc 观测点）。 */
  async function runDefaultAssembly(mode: "tui" | "rpc" | "json" | "print"): Promise<{
    mockInitSession: ReturnType<typeof vi.fn>;
    ctx: ExtensionContext & { ui?: { setWidget: ReturnType<typeof vi.fn> } | undefined };
  }> {
    const { pi } = createFakePi();
    const ctx = createFakeCtx("session-stream-1", mode);
    await setupSessionLifecycle(pi, ctx, {
      worktreeManager: { scan: vi.fn(async () => {}) },
    });
    // initSession 参数观测点：module mock 的 SubagentService 假类实例（访问器槽被
    // mock 恒 null → new 分支），取静态导入的 barrel set 调用（与被测装配同一 mock
    // 实例）。
    const svc = vi.mocked(setSubagentService).mock.calls[0]?.[0] as
      | { initSession: ReturnType<typeof vi.fn> }
      | undefined;
    return { mockInitSession: svc!.initSession, ctx };
  }

  it.each(["tui", "json", "print"] as const)(
    "streamSink 检查：%s mode → initSession 收到 streamSink === undefined（无 widget 噪音）",
    async (mode) => {
      const { mockInitSession } = await runDefaultAssembly(mode);

      expect(mockInitSession).toHaveBeenCalledTimes(1);
      const initArg = mockInitSession.mock.calls[0]?.[0] as { streamSink: unknown };
      // 检查真的产出 undefined（不是源码里有就够）
      expect(initArg.streamSink).toBeUndefined();
    },
  );

  it("rpc mode（GUI/taiji）：initSession 收到 streamSink 是 { setWidget } 对象（检查放行）", async () => {
    const { mockInitSession } = await runDefaultAssembly("rpc");

    const initArg = mockInitSession.mock.calls[0]?.[0] as { streamSink: unknown };
    expect(initArg.streamSink).toEqual({ setWidget: expect.any(Function) });
  });

  it("rpc mode：streamSink.setWidget 转发到 ctx.ui.setWidget（绑定真实方法）", async () => {
    const { mockInitSession, ctx } = await runDefaultAssembly("rpc");

    const initArg = mockInitSession.mock.calls[0]?.[0] as {
      streamSink: { setWidget: (key: string, lines: string[]) => void };
    };
    initArg.streamSink.setWidget("key1", ["line-a"]);
    expect(ctx.ui?.setWidget).toHaveBeenCalledWith("key1", ["line-a"]);
  });
});

// ── 组 4：session_start 兜底触发统一保留维护回合（[W1 / D5 触发点③]，组 2 移交项）──
//
// 原 retention grep 形态接线断言升级为行为断言：session_start 装配链内的兜底触发点
// 以双域目录锚调 core runRetentionMaintenanceRound——[session-store-layout-inversion
// D2/D3] 两域分区键同为 rootSessionId：run 域 = resolvePiWorkflowRunsDir(sid)
// （`<root>/<sid>/workflow/runs/`）+ record 域 = getSubagentRecordsDir(sid)
// （`<root>/<sid>/subagents/records/`）；oncePerProcess 守卫保证单进程只跑一回合。

/** 「N 天前」的 epoch ms（维护回合资格判据锚 = journal 帧 ts）。 */
function daysAgoMs(days: number): number {
  return Date.now() - days * 86_400_000;
}

/** 预置 run 域终态磁盘足迹（journal 帧 + state 文件 + 终局 manifest；帧格式与
 *  retention 测试 seedTerminalRun 同源）。 */
function seedTerminalRunFootprint(
  stateDir: string,
  runId: string,
  createdDaysAgo: number,
  settledDaysAgo: number,
): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, `${runId}.events.jsonl`), [
    JSON.stringify({ type: "run-created", ts: daysAgoMs(createdDaysAgo), runId, workflowName: "t", argsSummary: "{}" }),
    JSON.stringify({ type: "run-settled", ts: daysAgoMs(settledDaysAgo), outcome: "completed", artifactsDir: "/tmp/artifacts" }),
  ].join("\n") + "\n", "utf8");
  fs.writeFileSync(path.join(stateDir, `${runId}.jsonl`), `{"runId":"${runId}","stub":true}\n`, "utf8");
  // 终局 manifest（<runId>.json）：维护回合永不随裁（终局持久权威）
  fs.writeFileSync(path.join(stateDir, `${runId}.json`), JSON.stringify({ runId, outcome: "completed" }), "utf8");
}

/** 预置 record 域终态事件文件（头行 + created + settled 帧；帧格式与 record-events
 *  词表同源）+ manifest（<sa-id>.json 不触碰——清理归删主会话级联）。 */
function seedTerminalRecordFootprint(
  recordsDir: string,
  id: string,
  createdDaysAgo: number,
  settledDaysAgo: number,
): void {
  fs.mkdirSync(recordsDir, { recursive: true });
  fs.writeFileSync(path.join(recordsDir, `${id}.events`), [
    JSON.stringify({ type: "record-journal", id }),
    JSON.stringify({ type: "record-created", seq: 1, ts: daysAgoMs(createdDaysAgo), id, agent: "worker", task: "t", slug: "s", origin: "tool", rootSessionId: "root-1", depth: 0, mode: "background", startedAt: daysAgoMs(createdDaysAgo) }),
    JSON.stringify({ type: "record-settled", seq: 2, ts: daysAgoMs(settledDaysAgo), stopReason: "completed", outcome: "completed", endedAt: daysAgoMs(settledDaysAgo), turns: 1, totalTokens: 0 }),
  ].join("\n") + "\n", "utf8");
  fs.writeFileSync(path.join(recordsDir, `${id}.json`), JSON.stringify({ runId: id, outcome: "completed" }), "utf8");
}

describe("session_start 兜底触发统一保留维护回合（[W1 / D5 触发点③] 行为断言）", () => {
  let tmpDir: string;
  let agentDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-lifecycle-maint-"));
    // [session-store-layout-inversion D2/D3] 数据根经 env 注入（生产链同形态）——两域
    // 目录锚都由它派生。
    vi.stubEnv("TAIJI_AGENT_DATA_DIR", tmpDir);
    agentDir = path.join(tmpDir, "agent");
    mockAgentDir.current = agentDir;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    mockAgentDir.current = "/home/user/.pi/agent";
    delete process.env[STATE_TTL_MS_ENV];
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** 双域目录锚（与生产触发点同源同式推导：分区键 = 当前会话 sid）。 */
  function resolveDomainAnchors(sessionId: string): { stateDir: string; recordsDir: string } {
    return {
      // run 域：`<root>/<sid>/workflow/runs/`
      stateDir: resolvePiWorkflowRunsDir(sessionId),
      // record 域：`<root>/<sid>/subagents/records/`
      recordsDir: getSubagentRecordsDir(sessionId),
    };
  }

  it("session_start 装配触发维护回合：record 域窗外终态裁剪；run 域旧双源不获裁剪资格（[D1] 中间态），窗内与 manifest 保护", async () => {
    process.env[STATE_TTL_MS_ENV] = String(30 * 86_400_000);
    const { stateDir, recordsDir } = resolveDomainAnchors("session-maint-1");

    seedTerminalRunFootprint(stateDir, "wf-maint-expired", 40, 35);
    seedTerminalRunFootprint(stateDir, "wf-maint-inwindow", 10, 5);
    seedTerminalRecordFootprint(recordsDir, "sa-maint-expired", 40, 35);
    seedTerminalRecordFootprint(recordsDir, "sa-maint-inwindow", 10, 5);

    const { pi } = createFakePi();
    await setupSessionLifecycle(pi, createFakeCtx("session-maint-1"), {});

    // run 域：[D1] 中间态锚——prune 资格 = journal run-settled fold，journal 读经
    // record 后缀单源后旧双源不进判定路径（空流 = 非终态 = 不获资格）；候选枚举
    // 换源（快照行 → record fold）归 u1a prune 判据适配，届时本断言随批反转。
    // 旧两件套「不读不写不主动删」（D1 历史数据处置）在保留通道的自然成立形态。
    expect(fs.existsSync(path.join(stateDir, "wf-maint-expired.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, "wf-maint-expired.events.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, "wf-maint-expired.json"))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, "wf-maint-inwindow.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, "wf-maint-inwindow.events.jsonl"))).toBe(true);
    // record 域：窗外终态事件文件裁；窗内保留；manifest 不触碰
    expect(fs.existsSync(path.join(recordsDir, "sa-maint-expired.events"))).toBe(false);
    expect(fs.existsSync(path.join(recordsDir, "sa-maint-expired.json"))).toBe(true);
    expect(fs.existsSync(path.join(recordsDir, "sa-maint-inwindow.events"))).toBe(true);
  });

  it("维护回合经 oncePerProcess 检查防双跑：首回合后新落的窗外终态不被二次裁（单进程只跑一回合）", async () => {
    process.env[STATE_TTL_MS_ENV] = String(30 * 86_400_000);
    const { stateDir, recordsDir } = resolveDomainAnchors("session-maint-2");

    seedTerminalRunFootprint(stateDir, "wf-maint-first", 40, 35);
    seedTerminalRecordFootprint(recordsDir, "sa-maint-first", 40, 35);

    const { pi } = createFakePi();

    // 第一派发：兜底触发点执行首回合（record 域足迹被裁 = 触发真实发生；run 域旧
    // 双源因 [D1] journal 判据换源不获资格——见上一用例中间态锚）
    await setupSessionLifecycle(pi, createFakeCtx("session-maint-2"), {});
    expect(fs.existsSync(path.join(recordsDir, "sa-maint-first.events"))).toBe(false);
    expect(fs.existsSync(path.join(stateDir, "wf-maint-first.jsonl"))).toBe(true);

    // 首回合之后新落的窗外终态：第二派发重放首回合 Promise，不重扫 → 存活
    seedTerminalRunFootprint(stateDir, "wf-maint-second", 40, 35);
    seedTerminalRecordFootprint(recordsDir, "sa-maint-second", 40, 35);
    await setupSessionLifecycle(pi, createFakeCtx("session-maint-3"), {});
    expect(fs.existsSync(path.join(stateDir, "wf-maint-second.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(recordsDir, "sa-maint-second.events"))).toBe(true);
  });
});

// ── [组 5 随波 2 记录集退役] sendDelivery stale ctx 检查（原 bindLedgerHostAndRecover
// 装配 seam）——被测装配 seam 已删除。port 形态的对位锁面：注入类 throw（含 stale
// assertActive）→ 内核 retain 保留记录由 pi-delivery-port 套件「注入 throw → retain 保留记录 +
// settled 边沿重投」锁定；workflow 降级直发分支的 guardStaleCtx 同判在
// workflow-notify.test.ts 保留。

// ── 组 6：session_start crash recovery — store.loadAll 路径（吸收自 crash-recovery.test.ts）──
//
// loadAll 四分支的归属现状：成功+running（transition + appendEntry 直落 + 不经 emit）
// 与失败 fail-fast（storeHealthy=false）两分支与组 1 seam 条同契约，以组 1 既有条为准
// 不重复设条；「store unavailable / loadAll failed」错误范围由组 2 检查条锁定。本组保留
// crash-recovery 独有断言范围：B1 第二 session 恢复、已终态直 set、域隔离。观测点迁移
// 两处（断言意图不变）：已终态条的 entries 经挂载 harness 的 appendEntry 捕获（原文件
// 同形）；域隔离条的注册观察从 pi.registerTool 捕获 "subagent" 改为 interface mock 的
// registerSubagentTool 调用断言（本文件 interface 层 module mock 下真实注册不达 pi）。

describe("session_start crash recovery — store.loadAll 路径（吸收自 crash-recovery）", () => {
  it("B1: 同进程第二个 session 的恢复不被跳过（/new 后 /resume 崩溃 session 场景）", async () => {
    // [B1 回归] 恢复曾挂 oncePerProcess（进程级单次），同进程第二个 session_start
    // 重放首次 Promise、跳过 loadAll——被 /resume 的崩溃 session 残留 run 不被收编。
    // 修复后恢复是 session 级幂等操作：同一模块实例连续两次装配，第二次照常收编。
    const mkDeps = (runs: WorkflowRunType[]): SessionLifecycleDeps => ({
      createServices: (() => ({
        service: {
          initSession: vi.fn(),
          recoverManifestTmpFiles: vi.fn(async () => ({ deleted: 0, recovered: 0 })),
        },
        modelService: {
          initModel: vi.fn(),
          reloadGlobalConfig: vi.fn(() => ({ status: "absent", config: { version: 1, maxConcurrent: 6 } })),
        },
        reused: false,
      })) as never,
      worktreeManager: { scan: vi.fn(async () => {}) },
      createRunStore: () =>
        ({
          loadAll: vi.fn(async () => runs),
          save: vi.fn(async () => {}),
          dispose: vi.fn(async () => {}),
        }) as never,
    });

    // 第一次 session_start（session-a）：无残留，恢复空转
    const first = await setupSessionLifecycle(createFakePi().pi, createFakeCtx(), mkDeps([]));
    expect(first.storeHealthy).toBe(true);

    // 第二次 session_start（session-b，同进程 /resume 上次崩溃的 session）：其
    // running 残留必须被收编（不被首次调用旁路）
    const runningRun = makeRun("wf-crash-2", "running");
    const { pi: pi2, entries: entries2 } = createFakePi();
    const second = await setupSessionLifecycle(pi2, createFakeCtx(), mkDeps([runningRun]));
    expect(second.storeHealthy).toBe(true);
    // [D2] 中断收编：内存可观测的状态维持 running（终局判据归 record fold）
    expect(isRunSettled(runningRun)).toBe(false);
    expect(runningRun.state.error).toContain("crash");
  });

  it("loadAll 成功 + 已终态 run：直接 set 到 runs Map，不 transition", async () => {
    const doneRun = makeRun("wf-done-1", "done");
    const originalCompletedAt = doneRun.meta.completedAt;
    const { entries, lazyDeps } = await mountWithLoadAll(async () => [doneRun]);

    // 状态不变（仍 done/completed），不重新 transition（completedAt 不变）
    expect(isRunSettled(doneRun)).toBe(true);
    expect(doneRun.state.reason).toBe("completed");
    expect(doneRun.meta.completedAt).toBe(originalCompletedAt);

    // 终态 run 不触发 pending:unregister（恢复路径只处理 status==="running"；
    // [W2/V4 D6] 注销侧 = appendEntry 直落 entries，零断言走该通道）
    const unregister = entries.filter((e) => e.customType === PENDING_UNREGISTER_ENTRY_TYPE);
    expect(unregister).toHaveLength(0);

    // run 已被 set 到 runs Map —— storeHealthy=true 时检查出口放行（不 throw）
    expect(() => lazyDeps.store).not.toThrow();
  });

  it("loadAll 失败后 subagent 域不受影响：registerSubagentTool 仍被调用", async () => {
    await mountWithLoadAll(async () => {
      throw new Error("disk corruption");
    });

    // 域隔离：subagent tool 注册在 factory 入口（session_start 之外），与 store
    // 健康无关。观测点迁移：本文件 interface 层 module mock 下断言 mock 调用
    //（原文件无 interface mock、以 pi.registerTool 捕获 "subagent"），断言意图
    // 不变：store 不健康时 factory 入口的 subagent 域注册仍执行。
    expect(vi.mocked(registerSubagentTool)).toHaveBeenCalled();
  });
});

// ── 组 7：[W1 / D4] kill-9 收编 fixture（吸收自 crash-recovery.test.ts）────────
//
// 真实链路夹具（非 mock store）：真实 JsonlRunStore（经 importActual 绕开本文件
// 顶部的 JsonlRunStore module mock——mock 面服务挂载类用例的 store 可控点）+ 真实
// run journal（core 写者写入 journal 记录）+ setRunEventJournalDirForTest 注入 fixture 目录
// （真实 dispatchFinalRunSettle 链：状态机裁决 + journal run-settled 写入 journal 记录 + manifest
// 物化）。验收断言（设计场景 3 的 fixture 化）：
//   ① journal 尾部有收编 run-settled（failed）；
//   ② 主 session 条目恰两条（注册 + 终态，v2 形态）；
//   ③ manifest 物化（outcome=failed，prune 资格单源锚定）；
//   ④ 双重启不重复追加（幂等：第二次装配 journal 仍一条 run-settled、零条目写）。

describe("[W1 / D4] kill-9 收编 fixture：journal 终态 + 条目恰两条 + manifest 物化", () => {
  it("crashed run（有注册无终态）经恢复链收编；双重启零重复追加", async () => {
    // 真实 store（绕开文件顶部 module mock）+ core journal 写者 + pump journal 目录注入
    const { JsonlRunStore: RealJsonlRunStore } =
      await vi.importActual<typeof import("../jsonl-run-store.ts")>("../jsonl-run-store.ts");
    const { setRunEventJournalDirForTest } = await import(
      "@zhushanwen/subagent-core/orchestration/terminal-actions.ts"
    );
    const { createRunEventJournal, RUN_EVENTS_SUFFIX, WORKFLOW_RECORD_CUSTOM_TYPE, WORKFLOW_RECORD_ENTRY_VERSION } =
      await import("@zhushanwen/subagent-core");
    type CustomEntry = { type: string; customType?: string; data?: unknown; id: string; parentId: null; timestamp: string };

    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-kill9-"));
    setRunEventJournalDirForTest(fixtureDir);
    try {
      const runId = "wf-kill9-1";
      const recordPath = path.join(fixtureDir, `${runId}${RUN_EVENTS_SUFFIX}`);
      // 崩溃形态 journal：run-created + ask 帧，无 run-settled（进程被 kill-9 的磁盘形态）
      const journal = createRunEventJournal(fixtureDir);
      await journal.append(runId, { type: "run-created", runId, workflowName: "kill9", argsSummary: "{}", ts: Date.now() - 60_000 });
      await journal.append(runId, { type: "agent-started", taskIndex: 0, agentName: "a", attempt: 1, ts: Date.now() - 30_000 });

      // 主 session 面只落注册条目（v2 形态——终态条目缺失即收编补写对象）
      const entries: CustomEntry[] = [
        {
          type: "custom",
          customType: WORKFLOW_RECORD_CUSTOM_TYPE,
          data: {
            v: WORKFLOW_RECORD_ENTRY_VERSION,
            kind: "registered",
            runId,
            workflowName: "kill9",
            scriptName: "kill9",
            slug: "kill9",
            startedAt: Date.now() - 60_000,
            recordPath,
          },
          id: "seed-reg",
          parentId: null,
          timestamp: new Date().toISOString(),
        },
      ];

      // fake pi：appendEntry 模拟 session JSONL append（捕获 + 落 entries——pi.appendEntry
      // 的真实语义）。[W2/V4 D6] 恢复链注销走 appendEntry 直落，appended 是注销观测点。
      const appended: Array<{ t: string; d: unknown }> = [];
      const { pi: piBase, emits } = createFakePi();
      const appendEntry = vi.fn((t: string, d: unknown) => {
        appended.push({ t, d });
        entries.push({ type: "custom", customType: t, data: d, id: `entry-${entries.length}`, parentId: null, timestamp: new Date().toISOString() });
      });
      const pi = Object.assign(piBase, { appendEntry });
      const baseCtx = createFakeCtx();
      const ctx = {
        ...baseCtx,
        sessionManager: {
          ...baseCtx.sessionManager,
          getEntries: () => [...entries],
        },
      } as ExtensionContext;

      const mkDeps = (): SessionLifecycleDeps => ({
        createServices: (() => ({
          service: {
            initSession: vi.fn(),
            recoverManifestTmpFiles: vi.fn(async () => ({ deleted: 0, recovered: 0 })),
          },
          modelService: {
            initModel: vi.fn(),
            reloadGlobalConfig: vi.fn(() => ({ status: "absent", config: { version: 1, maxConcurrent: 6 } })),
          },
          reused: false,
        })) as never,
        worktreeManager: { scan: vi.fn(async () => {}) },
        createRunStore: () => new RealJsonlRunStore({ runsDir: fixtureDir, pi, ctx }),
      });

      // 第一次启动（kill-9 后重启）：running 收编（[D2]/[D15] 中断转移——非终局帧）
      const first = await setupSessionLifecycle(pi, ctx, mkDeps());
      const run = first.runs.get(runId);
      // [D2] 中断非终局：loadAll 重建产物 status 维持 running（fold 停在 interrupted
      // 是状态机相——聚合结果无终局），无 reason
      expect(isRunSettled(run!)).toBe(false);
      expect(run?.state.reason).toBeUndefined();
      expect(emits.find((e) => e.channel === "pending:unregister")).toBeUndefined();

      // ① record 尾部有收编 run-interrupted（[D2] 中断转移帧；errorCode=crashed）
      const lines = fs.readFileSync(recordPath, "utf8").split("\n").filter((l) => l.trim());
      const lastFrame = JSON.parse(lines[lines.length - 1]!) as { type: string; errorCode?: string };
      expect(lastFrame.type).toBe("run-interrupted");
      expect(lastFrame.errorCode).toBe("crashed");
      // [D2] 中断非终局：零 manifest 物化（派生缓存是终局专属）
      expect(fs.existsSync(path.join(fixtureDir, `${runId}.json`))).toBe(false);

      // ② 主 session 条目恰两条：注册（seed）+ 中断（收编补写 status 'interrupted'）
      const wfEntries = entries.filter((e) => e.customType === WORKFLOW_RECORD_CUSTOM_TYPE);
      expect(wfEntries).toHaveLength(2);
      expect((wfEntries[0]!.data as { kind?: string }).kind).toBe("registered");
      expect((wfEntries[1]!.data as { kind?: string; status?: string }).status).toBe("interrupted");

      // ④ 双重启：record 已中断 → loadAll 直读（fold interrupted 非终局→重建
      // running），幂等让位零重复追加、零条目写
      appended.length = 0;
      await setupSessionLifecycle(pi, ctx, mkDeps());
      const interruptedFrames = fs
        .readFileSync(recordPath, "utf8")
        .split("\n")
        .filter((l) => l.trim() && (JSON.parse(l) as { type: string }).type === "run-interrupted");
      expect(interruptedFrames).toHaveLength(1);
      expect(appended.filter((a) => a.t === WORKFLOW_RECORD_CUSTOM_TYPE)).toHaveLength(0);
    } finally {
      // 清 journal 目录注入（恢复 vitest 防线 no-op 形态——防其他测试误写真目录）
      const { setRunEventJournalDirForTest } = await import(
        "@zhushanwen/subagent-core/orchestration/terminal-actions.ts"
      );
      setRunEventJournalDirForTest(undefined);
      fs.rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });
});

// ======== 来源：scenario-orphan-reap.test.ts（C04 簇合并产物，吸收进本载体）========
// scenario-orphan-reap.test.ts —— C04 簇合并产物（round5-F）：孤儿 run 对账
// 清理场景层（真装配维护回合 + 壳侧 v2 引用解析）。两个来源的 14 个 vi.mock 为
// 同目标同工厂孪生形态，合并为文件级一份；各来源原有文件级 hook 与私有 helper
// 下沉进各自唯一的顶层 describe（用例全名不变、零新增层级）。
//
// 来源文件：
//   - scenario-08-orphan-reap.test.ts（场景 8，修订设计 §4，D9 + 裁决点 7：
//     终局化移除 + 对账清理——构造孤儿 run 确认不再被自动终局化；删引用 session
//     后触发维护回合（宽限调零/不调零对照，含老 mtime 存量组））
//   - scenario-19-orphan-reap-legacy.test.ts（场景 19，裁决点 7：对账清理存量
//     形态与接管保护——旧格式条目不产生引用（v2-only）；A 建 run → 删 A →
//     B resume 接管在跑 → 维护回合）
//
// 分层：core reapOrphanRuns 单测层在 subagent-core orphan-reap.test（u1b，注入
// 集合模拟引用）。本文件是场景层——经 setupSessionLifecycle 真装配触发维护回合
// （session_start 挂点），引用集走壳侧 v2 解析真实实现（collectAliveWorkflowRun
// References 全池 session 文件扫描——u1b deviations 登记的壳侧缺口在此补）。
// mock 栈抄自 session-lifecycle.test.ts（同款安全网）。
// 簇内共享 helpers（orphan 两 describe 共用；原文件级原样保留在本分节）
// ── 簇内共享 helpers（两来源同款合一） ──

/** 最小 fake pi/ctx（session_start 装配载体）。 */
function makePi(): ExtensionAPI {
  const noop = (): void => {};
  return {
    appendEntry: noop,
    events: { emit: noop },
    on: noop,
    sendMessage: noop,
    registerTool: noop,
  } as unknown as ExtensionAPI;
}

function makeCtx(sessionId: string): ExtensionContext {
  return {
    cwd: "/home/user/project",
    mode: "tui",
    modelRegistry: { getAvailable: () => [], find: () => undefined, hasConfiguredAuth: () => false },
    model: undefined,
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => "/home/user/.pi/agent/sessions/x.jsonl",
      getEntries: () => [],
    },
  } as unknown as ExtensionContext;
}

/** 触发一回合维护回合（reset 进程级守卫 + session_start 装配）。 */
async function runMaintenanceRound(sessionId: string): Promise<void> {
  _resetOncePerProcessForTest();
  await setupSessionLifecycle(makePi(), makeCtx(sessionId), {});
}

const OLD = Date.now() - 30 * 86_400_000; // 老 mtime 存量组锚（「不采用锚 mtime」判别）
// ══════════════════════════════════════════════════════════════
// 来源：scenario-08-orphan-reap.test.ts —— 场景 8
// ══════════════════════════════════════════════════════════════

describe("场景 8：终局化移除 + 对账清理（真装配维护回合 + 壳侧 v2 引用解析）", () => {
  let tmpDir: string;
  let agentDir: string;
  let stateDir: string;
  let sessionsRoot: string;
  /** 夹具 sid（stateDir 的分区键——布局反转后 runs 目录按 sid 分区）。 */
  const FIXTURE_SID = "sess-fixture";
  /** 另一 sid（多目录触发面对照组的分区键）。 */
  const OTHER_SID = "sess-other";

  /** runs 目录（`<root>/<sid>/workflow/runs/`；root = beforeEach 注入的数据根）。 */
  function runsDirFor(sessionId: string): string {
    return resolvePiWorkflowRunsDir(sessionId);
  }

  /** 全件形态 run 足迹（record 流 + manifest + 旧双源两件 + 残锁；ts 可控 mtime）。 */
  function seedRunFootprint(runId: string, workflowName = "reap-flow"): void {
    fs.writeFileSync(
      path.join(stateDir, `${runId}.record.jsonl`),
      `${JSON.stringify({ type: "run-created", runId, workflowName, argsSummary: "{}", ts: 1_000 })}\n`,
      "utf8",
    );
    fs.writeFileSync(path.join(stateDir, `${runId}.json`), JSON.stringify({ outcome: "done" }), "utf8");
    fs.writeFileSync(path.join(stateDir, `${runId}.jsonl`), '{"v":"wf-run-v2","fixture":true}\n', "utf8");
    fs.writeFileSync(path.join(stateDir, `${runId}.events.jsonl`), '{"type":"run-created"}\n', "utf8");
    fs.writeFileSync(path.join(stateDir, `${runId}.resume.lock`), "{}", "utf8");
  }

  function footprintExists(runId: string): boolean {
    return fs.existsSync(path.join(stateDir, `${runId}.record.jsonl`));
  }

  /** mtime 拨到指定时刻（注入时钟下须显式对齐——与门第二臂输入）。 */
  function ageFootprint(runId: string, at: number): void {
    const t = new Date(at);
    for (const suffix of [".record.jsonl", ".json", ".jsonl", ".events.jsonl", ".resume.lock"]) {
      try {
        fs.utimesSync(path.join(stateDir, `${runId}${suffix}`), t, t);
      } catch {
        /* ENOENT 忽略 */
      }
    }
  }

  /** 存活 session 文件（slug 子目录）写入 v2 workflow-record 注册条目行。 */
  function seedSessionWithV2Reference(slug: string, sessionId: string, runId: string): string {
    const dir = path.join(sessionsRoot, slug);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${sessionId}.jsonl`);
    fs.writeFileSync(
      file,
      [
        JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-09-28T00:00:00.000Z", cwd: "/tmp" }),
        JSON.stringify({
          type: "custom",
          customType: "workflow-record",
          data: { v: 2, kind: "registered", runId, workflowName: "reap-flow", scriptName: "reap-flow", slug: "reap-flow", startedAt: 1_000, recordPath: path.join(stateDir, `${runId}.record.jsonl`) },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    return file;
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-s8-reap-"));
    // [session-store-layout-inversion D2/D3] 数据根经 env 注入（生产链同形态）——
    // 维护回合的 stateDir 与 stateDirs 枚举都由它派生。
    vi.stubEnv("TAIJI_AGENT_DATA_DIR", tmpDir);
    agentDir = path.join(tmpDir, "agent");
    stateDir = runsDirFor(FIXTURE_SID);
    fs.mkdirSync(stateDir, { recursive: true });
    // 夹具布局与 pi 实装同构（锚定不改层级）：sessions 根 = <agentDir>/sessions
    // （pi config.js getSessionsDir = join(getAgentDir(), "sessions")），session 文件
    // 落其下 encoded-cwd 子目录（session-manager.js `--<cwd>--` 形态）——层级错位
    // 会让引用集扫描恒空集，场景 8 的对照组结论失真。
    sessionsRoot = path.join(agentDir, "sessions");
    expect(sessionsRoot.startsWith(agentDir)).toBe(true);
    mockAgentDir.current = agentDir;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    mockAgentDir.current = "/home/user/.pi/agent";
    delete process.env[ORPHAN_RUN_GRACE_WINDOW_MS_ENV];
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("存活引用 run 不受影响：v2 条目引用的 run 足迹五件保留（宽限调零也不删）", async () => {
    process.env[ORPHAN_RUN_GRACE_WINDOW_MS_ENV] = "0";
    seedRunFootprint("wf-s8-referenced");
    seedSessionWithV2Reference("proj", "sess-a", "wf-s8-referenced");
    ageFootprint("wf-s8-referenced", OLD);

    await runMaintenanceRound("sess-a-1");
    expect(footprintExists("wf-s8-referenced")).toBe(true);
  });

  it("不调零组不删（首判时刻锚定——老 mtime 存量组首回合只登记不删）", async () => {
    // 缺省 7 天宽限；run 足迹 mtime 是 30 天前（老存量形态——若锚 mtime 首回合即删，
    // 宽限保护为零，正是裁决点 7「不采用锚 mtime」要防的）
    seedRunFootprint("wf-s8-grace");
    ageFootprint("wf-s8-grace", OLD);
    // 该 run 无任何引用（孤儿）——首回合判无主、登记首判时刻
    await runMaintenanceRound("sess-grace-1");
    expect(footprintExists("wf-s8-grace")).toBe(true); // 首回合不删（宽限窗内）
    // 登记状态文件在场（首判时刻已登记）
    const registry = JSON.parse(fs.readFileSync(path.join(stateDir, "orphan-run-reap.json"), "utf8")) as Record<string, number>;
    expect(registry["wf-s8-grace"]).toBeDefined();
  });

  it("删引用 session 后 + 宽限调零 → 维护回合删五件 + 清登记（唯一磁盘清理通道）", async () => {
    process.env[ORPHAN_RUN_GRACE_WINDOW_MS_ENV] = "0";
    seedRunFootprint("wf-s8-doomed");
    const refFile = seedSessionWithV2Reference("proj", "sess-doomed", "wf-s8-doomed");
    ageFootprint("wf-s8-doomed", OLD);

    await runMaintenanceRound("sess-doomed-1"); // 引用在：不删
    expect(footprintExists("wf-s8-doomed")).toBe(true);

    // 删引用 session（孤儿化）
    fs.rmSync(refFile);
    await runMaintenanceRound("sess-doomed-2");

    // 删三件 + 残锁 + 清登记
    for (const suffix of [".record.jsonl", ".json", ".jsonl", ".events.jsonl", ".resume.lock"]) {
      expect(fs.existsSync(path.join(stateDir, `wf-s8-doomed${suffix}`))).toBe(false);
    }
    const registry = JSON.parse(fs.readFileSync(path.join(stateDir, "orphan-run-reap.json"), "utf8")) as Record<string, number>;
    expect(registry["wf-s8-doomed"]).toBeUndefined();
  });

  it("D9 终局化移除回归钉：维护回合不写任何事件帧（无主 run 不再被自动终局化）", async () => {
    // 缺省 7 天宽限（不调零）：run 在观察期内不被删除，帧零追加可断言
    seedRunFootprint("wf-s8-noevents");
    const before = fs.readFileSync(path.join(stateDir, "wf-s8-noevents.record.jsonl"), "utf8");
    await runMaintenanceRound("sess-noev-1");
    await runMaintenanceRound("sess-noev-2");
    // run 侧帧零追加（reap 只登记/删除，不落 run-settled / run-interrupted）
    expect(fs.readFileSync(path.join(stateDir, "wf-s8-noevents.record.jsonl"), "utf8")).toBe(before);
  });

  it("多目录触发面：引用 session 已删的其他 slug 目录残留 run 同回合回收（本 session 锚定目录覆盖不回归）", async () => {
    // docError5 接线（维护回合全目录枚举 reapOrphanRuns，对齐 core pi-host-run-store
    // 枚举口径）：单目录触发面下「其他 sid 目录」的残留 run 结构性不可达——本用例
    // 构造两个 sid 目录各一个孤儿 run（宽限调零 + 老化 mtime），一回合维护后两处都被
    // 回收。
    process.env[ORPHAN_RUN_GRACE_WINDOW_MS_ENV] = "0";
    // 目录 A：本 session 锚定目录（夹具形态 = resolvePiSessionScopedDir 回退的
    // agentDir 根）——既有覆盖不回归
    seedRunFootprint("wf-s8-local");
    ageFootprint("wf-s8-local", OLD);
    // 目录 B：其他 sid 的 runs 目录（引用 session 已删的残留形态）
    const otherStateDir = runsDirFor(OTHER_SID);
    fs.mkdirSync(otherStateDir, { recursive: true });
    const suffixes = [".record.jsonl", ".json", ".jsonl", ".events.jsonl", ".resume.lock"];
    for (const suffix of suffixes) {
      fs.writeFileSync(path.join(otherStateDir, `wf-s8-cross${suffix}`), '{"fixture":true}\n', "utf8");
    }
    const aged = new Date(OLD);
    for (const suffix of suffixes) {
      fs.utimesSync(path.join(otherStateDir, `wf-s8-cross${suffix}`), aged, aged);
    }

    await runMaintenanceRound("sess-multi-1");

    expect(footprintExists("wf-s8-local")).toBe(false);
    for (const suffix of suffixes) {
      expect(fs.existsSync(path.join(otherStateDir, `wf-s8-cross${suffix}`))).toBe(false);
    }
    // B 目录登记条目随删除清空（core 写回空对象登记文件——条目级判定，与
    // 上方「删引用 session 后」用例同口径）
    const otherRegistry = JSON.parse(
      fs.readFileSync(path.join(otherStateDir, "orphan-run-reap.json"), "utf8"),
    ) as Record<string, number>;
    expect(otherRegistry["wf-s8-cross"]).toBeUndefined();
  });
});

// ══════════════════════════════════════════════════════════════
// 来源：scenario-19-orphan-reap-legacy.test.ts —— 场景 19
// ══════════════════════════════════════════════════════════════

describe("场景 19：对账清理存量形态与接管保护", () => {
  /** 夹具 sid（stateDir 的分区键——布局反转后 runs 目录按 sid 分区）。 */
  const FIXTURE_SID = "sess-fixture";

  let tmpDir: string;
  let agentDir: string;
  let stateDir: string;
  let sessionsRoot: string;

  /** 旧双源形态存量 run 足迹（无 record 流——[D1] 前写入方产物）。 */
  function seedLegacyFootprint(runId: string): void {
    fs.writeFileSync(path.join(stateDir, `${runId}.jsonl`), '{"v":"wf-run-v1","fixture":true}\n', "utf8");
    fs.writeFileSync(path.join(stateDir, `${runId}.events.jsonl`), '{"type":"run-created"}\n', "utf8");
  }

  function seedRecordFootprint(runId: string): void {
    fs.writeFileSync(
      path.join(stateDir, `${runId}.record.jsonl`),
      `${JSON.stringify({ type: "run-created", runId, workflowName: "legacy-flow", argsSummary: "{}", ts: 1_000 })}\n`,
      "utf8",
    );
    fs.writeFileSync(path.join(stateDir, `${runId}.json`), JSON.stringify({ outcome: "done" }), "utf8");
  }

  function legacyExists(runId: string): boolean {
    return fs.existsSync(path.join(stateDir, `${runId}.jsonl`)) && fs.existsSync(path.join(stateDir, `${runId}.events.jsonl`));
  }

  function ageRun(runId: string, at: number): void {
    const t = new Date(at);
    for (const suffix of [".record.jsonl", ".json", ".jsonl", ".events.jsonl", ".resume.lock"]) {
      try {
        fs.utimesSync(path.join(stateDir, `${runId}${suffix}`), t, t);
      } catch {
        /* ENOENT 忽略 */
      }
    }
  }

  /** session 文件写入条目行（v2 注册 / v1 快照 / link 指针各形态夹具）。 */
  function seedSessionEntry(slug: string, sessionId: string, entryLine: Record<string, unknown>): string {
    const dir = path.join(sessionsRoot, slug);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${sessionId}.jsonl`);
    fs.writeFileSync(
      file,
      [
        JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-09-28T00:00:00.000Z", cwd: "/tmp" }),
        JSON.stringify(entryLine),
      ].join("\n") + "\n",
      "utf8",
    );
    return file;
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-s19-legacy-"));
    // [session-store-layout-inversion D2/D3] 数据根经 env 注入（生产链同形态）——维护回合
    // 的 stateDir 与 stateDirs 枚举都由它派生。
    vi.stubEnv("TAIJI_AGENT_DATA_DIR", tmpDir);
    agentDir = path.join(tmpDir, "agent");
    stateDir = resolvePiWorkflowRunsDir(FIXTURE_SID);
    fs.mkdirSync(stateDir, { recursive: true });
    // 夹具布局与 pi 实装同构（对齐 U5 修复后采集路径）：sessions 根 = <agentDir>/sessions
    // （pi config.js getSessionsDir = join(getAgentDir(), "sessions")），session 文件
    // 在 encoded-cwd 子目录下——旧写法（tmpDir/sessions）与生产采集目录不同树，
    // 引用集恒空 → 存量 run 被误判无主删除，本场景「不删」断言全红。
    sessionsRoot = path.join(agentDir, "sessions");
    expect(sessionsRoot.startsWith(agentDir)).toBe(true);
    mockAgentDir.current = agentDir;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    mockAgentDir.current = "/home/user/.pi/agent";
    delete process.env[ORPHAN_RUN_GRACE_WINDOW_MS_ENV];
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("v1 快照条目不再产生引用（v2-only）：仅旧格式条目「引用」的 run 判无主，宽限调零后删除", async () => {
    process.env[ORPHAN_RUN_GRACE_WINDOW_MS_ENV] = "0";
    seedLegacyFootprint("wf-s19-v1");
    ageRun("wf-s19-v1", OLD);
    // v1 快照条目行（data.v === 1 + snapshot.runId）——v2-only 解析下不产生引用
    //（用户 2026-10-30 裁决无 v1/link 存量数据，该形态生产不可达；本用例锁
    // 解析面回归：旧格式识别分支不得回流）
    seedSessionEntry("legacy", "sess-v1", {
      type: "custom",
      customType: "workflow-record",
      data: { v: 1, snapshot: { runId: "wf-s19-v1", status: "running" } },
    });

    await runMaintenanceRound("sess-v1-round");
    expect(legacyExists("wf-s19-v1")).toBe(false);
  });

  it("A 建 run → 删 A → B resume 接管（v2 条目已补）→ 维护回合：三件不删（接管已补注册）", async () => {
    process.env[ORPHAN_RUN_GRACE_WINDOW_MS_ENV] = "0";
    seedRecordFootprint("wf-s19-takeover");
    ageRun("wf-s19-takeover", OLD);

    // A 的注册条目（建 run 时落 A 的 session 文件）
    const refA = seedSessionEntry("proj", "sess-a", {
      type: "custom",
      customType: "workflow-record",
      data: { v: 2, kind: "registered", runId: "wf-s19-takeover", workflowName: "legacy-flow", scriptName: "legacy-flow", startedAt: 1_000, recordPath: path.join(stateDir, "wf-s19-takeover.record.jsonl") },
    });

    // 删 A（session 文件删除）
    fs.rmSync(refA);

    // B resume 接管：锁段内先于复活事件补写 v2 条目（落 B 的 session 文件——
    // pi appendEntry 的落盘产物形态；接管编排本体见场景 1/12）
    seedSessionEntry("proj", "sess-b", {
      type: "custom",
      customType: "workflow-record",
      data: { v: 2, kind: "registered", runId: "wf-s19-takeover", workflowName: "legacy-flow", scriptName: "legacy-flow", startedAt: 1_000, recordPath: path.join(stateDir, "wf-s19-takeover.record.jsonl") },
    });

    await runMaintenanceRound("sess-b-round");
    // 三件不删（B 的接管引用保护）
    expect(fs.existsSync(path.join(stateDir, "wf-s19-takeover.record.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, "wf-s19-takeover.json"))).toBe(true);
  });

  it("pre-W17 link 指针条目不再产生引用（v2-only）：仅旧格式条目「引用」的 run 判无主，宽限调零后五件删除", async () => {
    process.env[ORPHAN_RUN_GRACE_WINDOW_MS_ENV] = "0";
    seedRecordFootprint("wf-s19-link");
    fs.writeFileSync(path.join(stateDir, "wf-s19-link.jsonl"), '{"v":"wf-run-v1","fixture":true}\n', "utf8");
    fs.writeFileSync(path.join(stateDir, "wf-s19-link.events.jsonl"), '{"type":"run-created"}\n', "utf8");
    fs.writeFileSync(path.join(stateDir, "wf-s19-link.resume.lock"), "{}", "utf8");
    ageRun("wf-s19-link", OLD);
    // pre-W17 指针形态：workflow-state-link custom entry → data.runId——v2-only
    // 解析下不产生引用（用户 2026-10-30 裁决无 v1/link 存量数据，该形态生产
    // 不可达；锁解析面回归）
    seedSessionEntry("legacy", "sess-link", {
      type: "custom",
      customType: "workflow-state-link",
      data: { runId: "wf-s19-link", path: path.join(stateDir, "wf-s19-link.jsonl") },
    });

    await runMaintenanceRound("sess-link-round");
    // 五件全删（record 流 + manifest + 旧双源 + 残锁——link 引用不再保护）
    for (const suffix of [".record.jsonl", ".json", ".jsonl", ".events.jsonl", ".resume.lock"]) {
      expect(fs.existsSync(path.join(stateDir, `wf-s19-link${suffix}`))).toBe(false);
    }
  });

  // 真实采集器经读错分通道上抛（root 进程 chmod 不生效，跳过）
  it.skipIf(process.getuid?.() === 0)(
    "sessions 根真 IO 故障（EACCES）→ 采集失败整回合跳过：无引用 run 不删、无登记写达（core 宁保留防御经真实采集器可达）",
    async () => {
      process.env[ORPHAN_RUN_GRACE_WINDOW_MS_ENV] = "0";
      seedRecordFootprint("wf-s19-iofail");
      ageRun("wf-s19-iofail", OLD);
      // 存活 session 在场（chmod 前 seed，证明「跳过」不是空集的正常路径）
      seedSessionEntry("proj", "sess-io", {
        type: "custom",
        customType: "workflow-record",
        data: { v: 2, kind: "registered", runId: "wf-s19-io", workflowName: "legacy-flow", scriptName: "legacy-flow", startedAt: 1_000, recordPath: path.join(stateDir, "wf-s19-io.record.jsonl") },
      });
      fs.chmodSync(sessionsRoot, 0o000);

      try {
        await runMaintenanceRound("sess-io-round");
      } finally {
        fs.chmodSync(sessionsRoot, 0o755);
      }
      // 采集失败 = 引用状态不可知 → 整回合跳过：候选 run 五件不删 + 无登记写达
      expect(fs.existsSync(path.join(stateDir, "wf-s19-iofail.record.jsonl"))).toBe(true);
      expect(fs.existsSync(path.join(stateDir, "orphan-run-reap.json"))).toBe(false);
    },
  );
});
