// session-lifecycle-merged.test.ts —— subagent-workflow 集成池载体（setupSessionLifecycle
// bootstrap seam 真装配 + 进程级维护回合行为）。
//
// 覆盖面（现行契约）：deps 注入直测（worktreeManager / createServices）、默认装配 new
// 分支、identity custom entry 子进程注入、维护步骤抛错不阻断 session_start、mainSessionFile
// 直传、streamSink 按 ctx.mode 注入、session_start 兜底触发的统一保留维护回合（子代理域）。
//
// [B13/B14 legacy surface removal] 旧 workflow 域随本分支退役，其生命周期用例随退役面删除：
//   - run store（JsonlRunStore.loadAll / storeHealthy 回传 / crash recovery / kill-9 中断
//     收编）：新格式 workflow run log 的启动收编（startup_sweep）与回放归
//     subagent-core workflow 域引擎测试，壳层不再装配 run store；
//   - registerWorkflowTool 的 lazyDeps 检查出口（store unavailable / Session not initialized）：
//     工具随旧域退役；
//   - 孤儿 run 对账清理场景层（orphan-run-reap：终局化移除 + 引用解析 + 宽限窗删五件）：
//     对账链已删，workflow run log 落 session 存储树（ADR-0141），回收 = 删会话整树。
//
// fs-pool / e2e-map 登记同步由集成池合并批次统一收口。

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
vi.mock("@zhushanwen/subagent-core/execution/persistence/engine-artifact-gc.ts", () => ({
  startEngineArtifactGcTimer: vi.fn(),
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

// ── import 被测模块（模块图静态加载一次，beforeEach 显式重置模块级状态） ──
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { _resetOncePerProcessForTest } from "@zhushanwen/pi-ext-kit/guards";
import { IDENTITY_CUSTOM_TYPE } from "@zhushanwen/subagent-core";
import { getSubagentRecordsDir, resolvePiWorkflowRunsDir } from "@zhushanwen/subagent-core";
// 保留窗口 env 通道仅测试消费，深路径直取（对齐 retention 测试先例）
import { STATE_TTL_MS_ENV } from "@zhushanwen/subagent-core/execution/persistence/run-state-evidence.ts";
// engine event log gc 抛错条的观测点：深路径直取 mock 实例（文件顶部 vi.mock 同路径——
// 同一 mock 实例，被测 barrel import 归一到同一物理模块）
import { startEngineArtifactGcTimer } from "@zhushanwen/subagent-core/execution/persistence/engine-artifact-gc.ts";
import type { SessionLifecycleDeps } from "../session-lifecycle.ts";
import { setupSessionLifecycle } from "../session-lifecycle.ts";
// 组 1「new 分支」/ 组 3 观测点：单例访问器 + 双 Service 假类（mock 实例，与被测
// 装配消费同一模块图——模块图单实例后静态引用即被测引用）。
import {
  GLOBAL_SLOT_KEYS,
  ModelConfigService,
  setModelConfigService,
  setSubagentService,
  SubagentService,
} from "@zhushanwen/subagent-core";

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

// [组 5a 瘦身] 模块图静态加载一次（文件顶部 import），beforeEach 显式重置全部被
// 用例消费的模块级状态，与旧「resetModules + 动态 import 全图重求值」等价：
//   ① oncePerProcess 检查 Map（ext-guards 模块级）——session_start 的六项跨 session
//      副作用（worktree-scan / retention-maintenance-round 等）都经它单次放行；不清则
//      首个装配用例消费 key 后，后续用例的 scan 断言 / 组 4 维护回合静默旁路。
//   ③ 双 Service 单例槽（globalThis Symbol）——resetLifecycleSlots 兜底清空。
//   ④ mock 调用记录——vi.clearAllMocks()（mock 工厂仅创建一次，调用记录逐用例清）。
// 生产代码的模块级可变状态核对结论：cachedMainSessionFile（session-lifecycle.ts）
// 每次 session_start 无条件刷新，无重置必要；workflow 域 sessionState/lsRef 等为
// per-factory 闭包状态，随每次 mount 新建，无跨用例泄漏面。
beforeEach(() => {
  vi.clearAllMocks();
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
    // 装配结果回传：sessionId/lastEngine（absent → 归一 'pi'）+ SAR 委托目标在场
    expect(result.sessionId).toBe("session-svc-1");
    expect("lastEngine" in result).toBe(false);
    expect(result.runner).toBeDefined();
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

  it("子进程 env 注入：identity custom entry 落 appendEntry，11 字段与 env 全量映射（唯一子进程正例；不含 chatMode——modeless 波5 停写）", async () => {
    // 吸收自 index-session-start-identity.test.ts（11 字段全量映射为其唯一子进程正例）
    vi.stubEnv("PI_SUBAGENT_SELF_SUBAGENT_ID", "rec-seam-1");
    vi.stubEnv("PI_SUBAGENT_AGENT", "worker");
    vi.stubEnv("PI_SUBAGENT_MODE", "background");
    vi.stubEnv("PI_SUBAGENT_TASK", "fix the bug");
    vi.stubEnv("PI_SUBAGENT_SLUG", "fix-bug");
    vi.stubEnv("PI_SUBAGENT_STARTED_AT", "1700000000000");
    vi.stubEnv("PI_SUBAGENT_MAIN_SESSION_ID", "root-session-9");
    vi.stubEnv("PI_SUBAGENT_PARENT_SUBAGENT_ID", "rec-parent-0");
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
      task: "fix the bug",
      slug: "fix-bug",
      startedAt: 1700000000000,
      mainSessionId: "root-session-9",
      parentSubagentId: "rec-parent-0",
      depth: 2,
      forkDepth: 1,
      // [review round2] worktree 隔离标志经 env 贯穿写入 identity entry（跨重启重建
      // 拒绝续聊的数据源）
      worktree: true,
    });
    // [Batch B/C 改名] ExecutionMode/mode 字段已删除（modeless 后唯一值 background
 // 无信息量）——identity entry 不再携 mode 键（旧存量条目残留键读侧自然忽略）。
    expect(Object.keys(identityEntry!.data as object)).not.toContain("chatMode");
    expect(Object.keys(identityEntry!.data as object)).not.toContain("mode");
  });

  it("fork 派发形态：fork 链 env 注入 → identity entry 照常写入（record id 匹配键完整——宿主 B2 identity 反查回填的命中依据）", async () => {
    // [B2 identity 反查回填] fork 派发不预写 record.sessionFile（pi fork 分支忽略
    // --session），宿主读取链按 identity custom entry 的子代理 id 反查闭合空窗——
    // 本用例锁定 fork 派发与普通派发同走 appendSubagentIdentityEntry 写入链（判据
    // isDispatchedChildProcess 只看 SELF_SUBAGENT_ID 非空，fork 派发同链注入），
    // forkDepth 越链贯穿（record.id 匹配键 = PI_SUBAGENT_SELF_SUBAGENT_ID）。
    vi.stubEnv("PI_SUBAGENT_SELF_SUBAGENT_ID", "rec-fork-child-1");
    vi.stubEnv("PI_SUBAGENT_AGENT", "explorer");
    vi.stubEnv("PI_SUBAGENT_TASK", "forked continuation");
    vi.stubEnv("PI_SUBAGENT_SLUG", "fork-cont");
    vi.stubEnv("PI_SUBAGENT_STARTED_AT", "1700000000003");
    vi.stubEnv("PI_SUBAGENT_MAIN_SESSION_ID", "root-fork-1");
    vi.stubEnv("PI_SUBAGENT_DEPTH", "1");
    vi.stubEnv("PI_SUBAGENT_FORK_DEPTH", "1");
    const { pi, entries } = createFakePi();

    await setupSessionLifecycle(pi, createFakeCtx(), {});

    const identityEntry = entries.find((e) => e.customType === IDENTITY_CUSTOM_TYPE);
    expect(identityEntry).toBeDefined();
    // 子代理 id 匹配键（宿主反查 data.id === record.id 的命中依据）
    expect((identityEntry!.data as Record<string, unknown>).id).toBe("rec-fork-child-1");
    expect(identityEntry!.data).toMatchObject({
      agent: "explorer",
      task: "forked continuation",
      slug: "fork-cont",
      mainSessionId: "root-fork-1",
      depth: 1,
      forkDepth: 1, // fork 链深度随 env 贯穿（session-runner 注入 parentForkDepth+1）
    });
  });

  it("可选字段缺失（slug/parentSubagentId/forkDepth/worktree 未注入）：identity 仍写入，可选字段为默认", async () => {
    // 吸收自 index-session-start-identity.test.ts；stubEnv(key, undefined) = 删除
    // 语义（vitest 4 实装核实），显式保证可选键缺席，不依赖外层环境。
    vi.stubEnv("PI_SUBAGENT_SELF_SUBAGENT_ID", "rec-seam-2");
    vi.stubEnv("PI_SUBAGENT_AGENT", "explorer");
    vi.stubEnv("PI_SUBAGENT_MODE", "background");
    vi.stubEnv("PI_SUBAGENT_TASK", "scan code");
    vi.stubEnv("PI_SUBAGENT_STARTED_AT", "1700000000002");
    vi.stubEnv("PI_SUBAGENT_MAIN_SESSION_ID", "root-9");
    vi.stubEnv("PI_SUBAGENT_DEPTH", "1");
    vi.stubEnv("PI_SUBAGENT_SLUG", undefined);
    vi.stubEnv("PI_SUBAGENT_PARENT_SUBAGENT_ID", undefined);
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
    expect(data.startedAt).toBe(1700000000002);
    // 可选字段缺失 → undefined / false（chatMode 已随 modeless 波1 停写；[Batch B/C]
    // mode/ExecutionMode 字段删除——env PI_SUBAGENT_MODE 不再映射进 entry，键不存在）
    expect(Object.keys(data)).not.toContain("chatMode");
    expect(Object.keys(data)).not.toContain("mode");
    expect(data.slug).toBeUndefined();
    expect(data.parentSubagentId).toBeUndefined();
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
    // 装配结果回传面：sessionId 回显（scan 抛错不吞装配结果）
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

  it("engine event log gc 抛错不阻断 session_start（catch 记日志，manifest tmp sweep 等后续维护仍执行）", async () => {
    // 进程级维护首段（engine event log gc 接线）的失败语义侧：startEngineArtifactGcTimer
    // 同步抛错 → runProcessLevelMaintenance 首段 catch 吞掉（失败记日志不阻断），
    // 后续维护（manifest tmp sweep / rebuildIndexes / worktree scan）与装配回传照常。
    const gcMock = vi.mocked(startEngineArtifactGcTimer);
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

  it("主进程（无 PI_SUBAGENT_SELF_SUBAGENT_ID）不写 identity custom entry", async () => {
    // [S5] 用例隐含依赖「测试进程 env 无 PI_SUBAGENT_SELF_SUBAGENT_ID」——在 pi subagent
    // 进程内跑测试（该 env 已注入）必红。显式 stub 隔离，不依赖外层环境。
    vi.stubEnv("PI_SUBAGENT_SELF_SUBAGENT_ID", "");
    const { pi, entries } = createFakePi();

    await setupSessionLifecycle(pi, createFakeCtx(), {});

    expect(entries.find((e) => e.customType === IDENTITY_CUSTOM_TYPE)).toBeUndefined();
    vi.unstubAllEnvs();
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
// 以双域目录锚调 core runRetentionMaintenanceSweep——[session-store-layout-inversion
// D2/D3] 两域分区键同为 mainSessionId：run 域 = resolvePiWorkflowRunsDir(sid)
// （`<root>/<sid>/workflow/runs/`）+ 子代理域 = getSubagentRecordsDir(sid)
// （`<root>/<sid>/subagents/records/`）；oncePerProcess 守卫保证单进程只跑一回合。

/** 「N 天前」的 epoch ms（维护回合资格判据锚 = 运行日志帧 ts）。 */
function daysAgoMs(days: number): number {
  return Date.now() - days * 86_400_000;
}

/** 预置 run 域终态磁盘足迹（运行日志帧 + state 文件 + 终局 manifest；帧格式与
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

/** 预置子代理域终态事件文件（头行 + created + settled 帧；帧格式与 subagent-events
 *  词表同源）+ manifest（<sa-id>.json 不触碰——清理归删主会话级联）。 */
function seedTerminalRecordFootprint(
  recordsDir: string,
  id: string,
  createdDaysAgo: number,
  settledDaysAgo: number,
): void {
  fs.mkdirSync(recordsDir, { recursive: true });
  fs.writeFileSync(path.join(recordsDir, `${id}.events`), [
    JSON.stringify({ type: "record-run-log", id }),
    JSON.stringify({ type: "subagent-created", seq: 1, ts: daysAgoMs(createdDaysAgo), id, agent: "worker", task: "t", slug: "s", origin: "tool", mainSessionId: "root-1", depth: 0, mode: "background", startedAt: daysAgoMs(createdDaysAgo) }),
    JSON.stringify({ type: "subagent-settled", seq: 2, ts: daysAgoMs(settledDaysAgo), stopReason: "completed", outcome: "completed", endedAt: daysAgoMs(settledDaysAgo), turns: 1, totalTokens: 0 }),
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

  it("session_start 装配触发维护回合：子代理域窗外终态裁剪；run 域不接线（足迹不动），窗内与 manifest 保护", async () => {
    process.env[STATE_TTL_MS_ENV] = String(30 * 86_400_000);
    const { stateDir, recordsDir } = resolveDomainAnchors("session-maint-1");

    seedTerminalRunFootprint(stateDir, "wf-maint-expired", 40, 35);
    seedTerminalRunFootprint(stateDir, "wf-maint-inwindow", 10, 5);
    seedTerminalRecordFootprint(recordsDir, "sa-maint-expired", 40, 35);
    seedTerminalRecordFootprint(recordsDir, "sa-maint-inwindow", 10, 5);

    const { pi } = createFakePi();
    await setupSessionLifecycle(pi, createFakeCtx("session-maint-1"), {});

    // run 域：壳层维护回合不再接线 run 域（workflow run log 落 session 存储树，回收 =
    // 删会话整树，ADR-0141）——盘上旧 run 足迹在本回合「不读不写不主动删」。
    expect(fs.existsSync(path.join(stateDir, "wf-maint-expired.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, "wf-maint-expired.events.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, "wf-maint-expired.json"))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, "wf-maint-inwindow.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, "wf-maint-inwindow.events.jsonl"))).toBe(true);
    // 子代理域：窗外终态事件文件裁；窗内保留；manifest 不触碰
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

    // 第一派发：兜底触发点执行首回合（子代理域足迹被裁 = 触发真实发生；run 域
    // 不接线——见上一用例）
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

// ── 组 7：session_before_tree 运行态门（branch-sandbox-resume B7②）────────────────
//
// 断言面 = 门的对外行为：本会话存在 running run 时树导航被取消（{ cancel: true }）；
// 无 run / 全部非 running / 运行日志不可读 / 旧 wf2- runId → 放行（undefined）。运行态判定锚 = 新域
// run log 经 replayRun 重放的 status === 'running'，不读内存。注册幂等（模块级标志），
// 本组经 vi.resetModules + 动态 import 取新世代的 session-lifecycle 模块（放在文件末尾：
// resetModules 后 mock 工厂重跑，文件顶部静态绑定仍是旧实例，不影响前面各组）。

describe("session_before_tree 运行态门（B7②）", () => {
  const TREE_SID = "01a26ff7-7cba-77c1-b1f8-8fcf7d103167";
  const RUNNING_ID = "wf-17971749-6194-4a00-8000-000000000001";
  const SETTLED_ID = "wf-17971749-6200-4a00-8000-000000000002";
  const OLD_WF2_ID = "wf2-1797174963000-cccccccccccc";
  let dataDir: string;
  let runsDir: string;

  function runLog(runId: string, frames: Array<Record<string, unknown>>): string {
    const created = {
      type: "run.created", seq: 1, ts: 1000, runId, mainSessionId: TREE_SID,
      // owner 用本进程存活 pid（无 pidStartTimeSec → isOwnerAlive 判 unknown ≠ dead，仍阻断）；
      // 勿写 pid:1 + pidStartTimeSec:1（startTime 不符会被判 dead 而放行）。
      owner: { pid: process.pid },
      spec: { scriptSource: 'await agent({ prompt: "x", name: "a" })', args: {}, workspace: "/p" },
    };
    return [created, ...frames.map((f, i) => ({ seq: i + 2, ts: 1010 + i, ...f }))].map((l) => JSON.stringify(l)).join("\n") + "\n";
  }

  async function mountGate(): Promise<{ gate: (event: unknown, ctx: unknown) => Promise<unknown>; registered: number }> {
    vi.resetModules();
    const fresh = await import("../session-lifecycle.ts");
    const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
    let registered = 0;
    const pi = {
      appendEntry: () => {
        /* fake */
      },
      events: { emit: () => {
        /* fake */
      } },
      on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => {
        if (event === "session_before_tree") registered += 1;
        handlers.set(event, handler);
      },
      sendMessage: () => {
        /* fake */
      },
      registerTool: () => {
        /* fake */
      },
    } as unknown as ExtensionAPI;
    const deps: SessionLifecycleDeps = {
      worktreeManager: { scan: vi.fn(async () => {}) },
      createServices: vi.fn(() => ({
        service: { initSession: vi.fn(), recoverManifestTmpFiles: vi.fn(async () => ({ deleted: 0, recovered: 0 })), rebuildIndexes: vi.fn(() => 0) },
        modelService: { initModel: vi.fn(), reloadGlobalConfig: vi.fn(() => ({ status: "absent", config: { version: 1, maxConcurrent: 6 } })) },
        reused: false,
      })) as unknown as SessionLifecycleDeps["createServices"],
    };
    await fresh.setupSessionLifecycle(pi, createFakeCtx(TREE_SID), deps);
    // 注册幂等：同世代第二次装配不再注册 session_before_tree
    await fresh.setupSessionLifecycle(pi, createFakeCtx(TREE_SID), deps);
    const gate = handlers.get("session_before_tree");
    if (gate === undefined) throw new Error("session_before_tree handler not registered");
    return { gate, registered };
  }

  const treeCtx = (sid: string = TREE_SID, notify?: ReturnType<typeof vi.fn>) => ({
    sessionManager: { getSessionId: () => sid },
    ...(notify !== undefined ? { ui: { notify } } : {}),
  });

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-tree-gate-"));
    runsDir = path.join(dataDir, "ext-sessions", TREE_SID, "workflow", "runs");
    vi.stubEnv("TAIJI_AGENT_DATA_DIR", dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("runs 目录缺席 / 非法 sid → 放行（undefined）；注册幂等（同世代恰一次）", async () => {
    const { gate, registered } = await mountGate();
    expect(registered).toBe(1);
    expect(await gate({}, treeCtx())).toBeUndefined();
    expect(await gate({}, treeCtx("../../escape"))).toBeUndefined();
  });

  it("running run 在场 → 取消树导航（cancel:true）；interrupted / 终态 / 损坏日志 / 旧 wf2- runId → 放行", async () => {
    fs.mkdirSync(runsDir, { recursive: true });
    const { gate } = await mountGate();
    fs.writeFileSync(
      path.join(runsDir, `${RUNNING_ID}.jsonl`),
      runLog(RUNNING_ID, [
        { type: "step.started", stepIndex: 0, kind: "agent", attempt: 1, name: "a", inputHash: "h", model: { provider: "p", modelId: "m" } },
      ]),
    );
    fs.writeFileSync(path.join(runsDir, `${SETTLED_ID}.jsonl`), runLog(SETTLED_ID, [{ type: "run.settled", outcome: "completed" }]));
    fs.writeFileSync(path.join(runsDir, `${OLD_WF2_ID}.jsonl`), runLog(OLD_WF2_ID, []));
    fs.writeFileSync(path.join(runsDir, "wf-17971749-6300-4a00-8000-000000000003.jsonl"), "not-json\n");
    const notify = vi.fn();
    expect(await gate({}, treeCtx(TREE_SID, notify))).toEqual({ cancel: true });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(String(notify.mock.calls[0]?.[0])).toContain(RUNNING_ID);

    const logPath = path.join(runsDir, `${RUNNING_ID}.jsonl`);
    // stop（interrupted）→ 放行；resume → 再次拦截；discard（cancelled）→ 放行
    fs.appendFileSync(logPath, `${JSON.stringify({ type: "run.interrupted", seq: 3, ts: 2000, reason: "user_stop" })}\n`);
    expect(await gate({}, treeCtx())).toBeUndefined();
    fs.appendFileSync(logPath, `${JSON.stringify({ type: "run.resumed", seq: 4, ts: 2100, owner: { pid: process.pid } })}\n`);
    expect(await gate({}, treeCtx())).toEqual({ cancel: true });
    fs.appendFileSync(logPath, `${JSON.stringify({ type: "run.settled", seq: 5, ts: 2200, outcome: "cancelled" })}\n`);
    expect(await gate({}, treeCtx())).toBeUndefined();
  });

  it("owner 已死的残留 running run 不拦截（与删除门 ownerAlive !== dead 口径一致）；ctx.ui 缺席时拦截也不抛", async () => {
    fs.mkdirSync(runsDir, { recursive: true });
    const deadOwnerId = "wf-17971749-6400-4a00-8000-000000000004";
    const orphanLog = [
      JSON.stringify({
        type: "run.created", seq: 1, ts: 1000, runId: deadOwnerId, mainSessionId: TREE_SID,
        owner: { pid: 999_999_999, pidStartTimeSec: 1 },
        spec: { scriptSource: "log(1);", args: {}, workspace: "/p" },
      }),
    ].join("\n") + "\n";
    fs.writeFileSync(path.join(runsDir, `${deadOwnerId}.jsonl`), orphanLog);
    const { gate } = await mountGate();
    expect(await gate({}, treeCtx())).toBeUndefined();

    // 再加入一个存活 running run 且 ctx.ui 缺席 → 仍 cancel:true 且不抛 notify 错。
    fs.writeFileSync(path.join(runsDir, `${RUNNING_ID}.jsonl`), runLog(RUNNING_ID, []));
    expect(await gate({}, treeCtx())).toEqual({ cancel: true });
  });

  it("旧格式 .record.jsonl 不计入运行态（裁决 2=A 列表不混入旧格式）", async () => {
    fs.mkdirSync(runsDir, { recursive: true });
    const { gate } = await mountGate();
    fs.writeFileSync(path.join(runsDir, `${RUNNING_ID}.record.jsonl`), runLog(RUNNING_ID, []));
    expect(await gate({}, treeCtx())).toBeUndefined();
  });
});
