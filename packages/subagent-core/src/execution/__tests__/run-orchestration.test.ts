// src/execution/__tests__/run-orchestration.test.ts
//
// [H3/R5 测试归位] run 域执行编排聚合（execution/service/run-orchestration.ts）的
// 同名域测试文件。本文件用例自 subagent-service.test.ts「execute() worktree 路径」
// 块整块迁入（用例名与断言零改动，纯移动）；壳级生命周期/查询/emit 面用例留在
// subagent-service.test.ts。同域姊妹文件：conversation-continuation.test.ts（Continuation
// 协作范围）/ chat-engine-routing.test.ts（引擎编排分叉）/ execute-nesting.test.ts /
// execute-and-await-worktree.test.ts / delivery-methods.test.ts /
// stream-sink-retirement.test.ts / explicit-agent-ref-guard.test.ts /
// subagent-service-notify-gate.test.ts / workflow-agent-dispatch.test.ts（派发链 × run 域协作范围）。
//
// 覆盖（execute 入口 = RunOrchestration.execute，worktree 与 fork 解耦后）：
//   1. worktree:true + fork:false → 解耦后正常（不抛 requires fork）
//   2. worktree:true + fork:true  → 创建 worktree 路径（不抛 requires fork）
//   3. worktree:false + fork:false → 默认路径（不创建 worktree）
//   4. create-await 竞态检查：create 的 await 窗口内 dispose 抢先 → cleanup 被调 +
//      early-failed 返回（不 kickOff）——「赋值 worktreeHandle → 终态检查 → 轮次
//      kick-off 同一同步段」不变量的回归锚点。
//
// 策略：真实 ModelConfigService 指向 os.tmpdir() 空目录，mock PiLike；本文件不 mock
// spawn（与 subagent-service.test.ts 文件头约定一致——execute 的 spawn 集成测试在
// execute-nesting / execute-integration）。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 集成测试门控（TAIJI_TEST_INTEGRATION）：fork/worktree 组合用例真 spawn（runSpawn
// 未 mock）+ 真 git（worktreeManager.create），本地默认跳过（SSOT =
// test-guard/integration-gate.ts）；create-await 竞态用例与 taskSpecWithModel /
// withWorktreeCwd 组为纯逻辑，留默认组。
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from "../../../../../test-guard/integration-gate.ts";

/** 门控 describe 名后缀（门控关闭时显示 skip 理由，开启时零后缀）。 */
const INTEGRATION_DESCRIBE_SUFFIX = INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : "";

import { ModelConfigService } from "../assembly/model-config-service.ts";
import type { AgentConfig } from "../assembly/model-resolver.ts";
import type { ExecuteOptions } from "../assembly/types.ts";
import type { AgentCallOpts } from "../../shared/agent-call-types.ts";
import {
  RunOrchestration,
  type RunOrchestrationDeps,
  withWorktreeCwd,
} from "../service/run-orchestration.ts";
import { createSubagentState } from "../persistence/subagent-execution.ts";
import { SubagentService } from "../subagent-service.ts";
import type { WorktreeManager } from "../worktree/worktree-manager.ts";
import { makePi } from "./helpers/pi-mock.ts";

// ── 工具:建临时 agentDir + 真实 ModelConfigService（自 subagent-service.test.ts 迁移段自持副本）──

function makeTmpAgentDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-test-"));
  // agentDir/subagents/ 子目录(config 默认路径会用,空即可)
  return dir;
}

function makeModelService(agentDir: string): ModelConfigService {
  return new ModelConfigService({ agentDir, cwd: agentDir });
}

describe("execute() worktree 路径（worktree 与 fork 解耦）", () => {
  let agentDir: string;
  let modelService: ModelConfigService;

  beforeEach(() => {
    agentDir = makeTmpAgentDir();
    modelService = makeModelService(agentDir);
  });

  afterEach(() => {
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  // ============================================================
  // worktree（文件隔离）与 fork（上下文继承）已解耦：worktree:true 可独立于 fork 工作
  // （worktreeManager.create 只看 opts.worktree，不读 fork）。此组验证三种 fork/worktree
  // 组合下 worktree 路径的行为（均不应抛 'requires fork'——该 guard 已移除）：
  //   1. worktree:true + fork:false → 解耦后正常（创建 worktree 路径，不抛 requires fork）
  //   2. worktree:true + fork:true  → 创建 worktree 路径（测试环境 git 失败，抛非 requires fork 错）
  //   3. worktree:false + fork:false → 默认路径（不创建 worktree）
  //
  // 本文件不 mock spawn（保持与源文件头声明一致——execute 集成测试在 execute-nesting /
  // run-spawn-integration），因此 case 验证「不抛 requires fork」而非「执行完成」：
  // 执行越过 worktree 创建后在后续步骤（worktreeManager.create 调 git / runSpawn 调
  // spawn）抛与 fork/worktree 无关的错。用 try/catch 断言抛出的不是 requires fork。
  // 真进程依赖（真 spawn / 真 git）→ 挂集成门控（TAIJI_TEST_INTEGRATION）。
  // ============================================================

  /** 构造已就绪的 service（initSession + initModel 注入 ctxModel，使 resolveIdentity 不因 model 拗错）。 */
  function makeReadyService(): SubagentService {
    const service = new SubagentService({ cwd: agentDir, modelService });
    service.initSession({ pi: makePi(), sessionId: "s1" });
    // 注入 modelRegistry + ctxModel：让 resolveIdentity 越过 resolveModel，
    // 使 guard 之后的失败点稳定在 worktreeManager.create（git）或 runSpawn（spawn），
    // 而非 modelService.resolveModel——避免与 guard 无关的 model 错误掩盖被测点。
    modelService.initModel({
      modelRegistry: {
        getAvailable: () => [],
        find: () => undefined,
        hasConfiguredAuth: () => false,
      },
      sessionId: "s1",
      ctxModel: { id: "ctx-model", name: "Ctx", provider: "p", reasoning: false },
    });
    return service;
  }

  describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`fork/worktree 组合真执行（真 spawn / 真 git）${INTEGRATION_DESCRIBE_SUFFIX}`, () => {
  it("worktree:true + fork:false → 解耦后不抛 'requires fork'（worktree 独立于 fork）", async () => {
    const service = makeReadyService();
    // 解耦后 worktree:true+fork:false 不再 throw requires fork（worktreeManager.create 只看 worktree）
    try {
      await service.execute({
        task: "worktree without fork (decoupled)",
        slug: "test",
        worktree: true,
        fork: false,
        ctxModel: { id: "ctx-model", name: "Ctx", provider: "p", reasoning: false },
      });
    } catch (err) {
      // 解耦后绝不抛 requires fork（执行继续到 worktreeManager.create/spawn 才可能抛其他错）
      expect((err as Error).message).not.toMatch(/requires fork/);
    }
  });

  it("worktree:true + fork:true → 创建 worktree 路径（不抛 'requires fork'）", async () => {
    const service = makeReadyService();
    // 执行继续：先创建子代理，然后 worktreeManager.create 调 git（测试环境无 repo → 抛与 fork 无关的错）
    try {
      await service.execute({
        task: "worktree with fork",
        slug: "test",
        worktree: true,
        fork: true,
        ctxModel: { id: "ctx-model", name: "Ctx", provider: "p", reasoning: false },
      });
      // 若未抛（理论上 worktreeManager.create 在某些环境成功）也 OK——重点是没命中 guard
    } catch (err) {
      // guard 放行：抛出的错误绝不能是 "requires fork"
      expect((err as Error).message).not.toMatch(/requires fork/);
    }
  });

  it("worktree:false + fork:false → 默认路径（不创建 worktree，不抛 'requires fork'）", async () => {
    const service = makeReadyService();
    // 默认路径：runSpawn 调 child_process.spawn（测试环境无真实 pi → 抛与 fork 无关的错）
    try {
      await service.execute({
        task: "default path",
        slug: "test",
        worktree: false,
        fork: false,
        ctxModel: { id: "ctx-model", name: "Ctx", provider: "p", reasoning: false },
      });
    } catch (err) {
      // guard 放行：抛出的错误绝不能是 "requires fork"
      expect((err as Error).message).not.toMatch(/requires fork/);
    }
  });
  });

  // ============================================================
  // create-await 竞态检查（Phase 2）：create 的 await 窗口内 dispose/cancel
  // 可把子代理 CAS 成 closed——检查须主动 cleanup + early-failed 返回，不 kickOff。
  // 实现约束固化：「赋值 record.worktreeHandle → 终态检查 → 轮次 kick-off」
  // 必须同一同步段（中间禁止 await），本用例即该不变量的回归锚点。
  // ============================================================
  it("检查：create await 窗口内 dispose 抢先 → cleanup 被调 + early-failed 返回（不 kickOff）", async () => {
    const service = makeReadyService();
    const wtm = Reflect.get(service, "worktreeManager") as WorktreeManager;
    const handle = Object.freeze({
      path: "/tmp/wt-guard",
      branch: "pi-sub-guard",
      baseCommit: "abc123",
      mainCwd: "/repo",
    }) as Parameters<WorktreeManager["cleanup"]>[0];
    let resolveCreate!: (h: unknown) => void;
    vi.spyOn(wtm, "create").mockImplementation(
      () => new Promise<unknown>((r) => { resolveCreate = r; }) as ReturnType<WorktreeManager["create"]>,
    );
    const cleanupSpy = vi.spyOn(wtm, "cleanup").mockResolvedValue(undefined);

    const execP = service.execute({
      task: "guard test",
      slug: "test",
      worktree: true,
      fork: false,
      ctxModel: { id: "ctx-model", name: "Ctx", provider: "p", reasoning: false },
    });
    // 微任务推进：子代理已建 + execute 挂在 pending create 上
    await new Promise((r) => { setTimeout(r, 0); });
    // dispose 抢先（无需子代理 id）：CAS running → closed，此时 worktreeHandle 仍
    // undefined（dispose 的 fire-and-forget cleanup 跳过）——检查是唯一的清理点
    service.disposeAllRecords("parent-shutdown");
    resolveCreate(handle);

    const ret = await execP;
    // 检查生效：handle 被主动清理（不等 60s reaper）
    expect(cleanupSpy).toHaveBeenCalledWith(handle);
    // 返回 early-failed 形态（details.status 已 closed），而非 kickOff 的 running 形态
    // [Batch B-4] subagentId = 真实子代理 id（sa-<uuid>）——handle.mode 恒 'background'
    // 的旧形态随 ExecutionMode 删除退役
    expect(ret.subagentId).toMatch(/^sa-/);
    expect(ret.details).toMatchObject({ status: "idle" });
  });
});

// ── withWorktreeCwd：worktree 隔离合流（taskSpecWithModel 的协议化断链修复）──

describe("withWorktreeCwd（worktree handle → task.cwd 合流）", () => {
  const handle = { path: "/tmp/wt/pi-sub-r1", branch: "pi-sub-r1", baseCommit: "abc", mainCwd: "/repo" };

  it("handle 形态 → cwd = handle.path（协议 ctx.cwd 契约：worktree 隔离时 = worktree 路径）", () => {
    expect(withWorktreeCwd({ prompt: "t", worktree: handle })).toEqual({ prompt: "t", worktree: handle, cwd: handle.path });
  });

  it("handle 优先于显式 cwd（文件隔离是安全语义，不允许显式 cwd 拉回主仓）", () => {
    expect(withWorktreeCwd({ prompt: "t", worktree: handle, cwd: "/repo" }).cwd).toBe(handle.path);
  });

  it("boolean true / false / undefined 形态不动 cwd（创建时序在 taskSpec 装配前完成，handle 必已解析）", () => {
    expect(withWorktreeCwd({ prompt: "t", worktree: true })).toEqual({ prompt: "t", worktree: true });
    expect(withWorktreeCwd({ prompt: "t", worktree: false })).toEqual({ prompt: "t", worktree: false });
    expect(withWorktreeCwd({ prompt: "t" })).toEqual({ prompt: "t" });
    // 显式 cwd 无 worktree 时原样保留（正交参数语义不变）
    expect(withWorktreeCwd({ prompt: "t", cwd: "/repo" }).cwd).toBe("/repo");
  });
});

// ── taskSpecWithModel：thinkingLevel 携带（F1-17 chat 域同形态——D5 裁决）──
// 携带的是解析链最终产物（= 子代理盖章值；§6.2「跨轮档位以解析链为准」的执行通道
// 落地）：调用参数显式档位优先（候选链最高层语义保持），无解析档位不动原值。

describe("taskSpecWithModel（thinkingLevel 携带：解析产物进执行通道）", () => {
  let agentDir: string;
  let modelService: ModelConfigService;

  beforeEach(() => {
    agentDir = makeTmpAgentDir();
    modelService = makeModelService(agentDir);
  });

  afterEach(() => {
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** taskSpecWithModel 是纯装配（不触 deps）——经壳内 runOrchestration 实例直调。 */
  function specOf(opts: ExecuteOptions, model: string | undefined, thinkingLevel: string | undefined): AgentCallOpts {
    const service = new SubagentService({ cwd: agentDir, modelService });
    const orchestration = Reflect.get(service, "runOrchestration") as {
      taskSpecWithModel: (opts: ExecuteOptions, model: string | undefined, thinkingLevel: string | undefined) => AgentCallOpts;
    };
    return orchestration.taskSpecWithModel(opts, model, thinkingLevel);
  }

  it("解析档位在场 + 调用无显式档位 → taskSpec.thinkingLevel = 解析产物（子代理盖章值进 argv）", () => {
    const spec = specOf({ task: "t", slug: "s" }, "p/m", "high");
    expect(spec.model).toBe("p/m");
    expect(spec.thinkingLevel).toBe("high");
  });

  it("调用显式档位优先于解析产物（候选链最高层语义保持，不覆写）", () => {
    const spec = specOf({ task: "t", slug: "s", thinkingLevel: "low" }, "p/m", "high");
    expect(spec.thinkingLevel).toBe("low");
  });

  it("无解析档位 → 不携带键（不动原值——引擎走自身缺省解析）", () => {
    const spec = specOf({ task: "t", slug: "s" }, "p/m", undefined);
    expect("thinkingLevel" in spec).toBe(false);
  });
});

// ── stampModelSourceOnRecordOpts：chat 直派 modelSource 盖章（explicit > frontmatter > default）──
// 经 executeViaEngine 公开路径直测（private 盖章方法的唯一消费点），判据与 workflow 域
// resolveWorkflowModelSource 同构：agentConfig.model 在场时 resolveModel 三层解析把
// frontmatter 模型写进 record.model，来源标注不得降级 default。盖章产物经
// createRegisteredRecord 的 recordOpts 捕获断言（下游链路全 stub，零 spawn 零落盘）。

describe("executeViaEngine modelSource 盖章（chat 直派 explicit > frontmatter > default）", () => {
  function orchCapturingRecordOpts(): { orch: RunOrchestration; captured: { value?: ExecuteOptions } } {
    const record = createSubagentState("sa-stamp-src", {
      agent: "general-purpose",
      task: "stamp source",
      slug: "stamp-source",
      startedAt: Date.now(),
      depth: 0,
      controller: new AbortController(),
    });
    const captured: { value?: ExecuteOptions } = {};
    const deps: RunOrchestrationDeps = {
      assertReady: () => {},
      getStore: () => ({}) as never,
      getModelService: () => ({}) as never,
      getCwd: () => "/tmp/stamp-src",
      getWorktreeManager: () => ({}) as never,
      getNotifyHost: () => ({ emitPendingRegisterForRecord: () => {} }) as never,
      getPool: () => ({}) as never,
      getMainSessionId: () => null,
      getExecNesting: () => ({ current: () => undefined }) as never,
      resolveIdentity: async (_opts, pre) => ({
        agent: pre?.agent ?? "general-purpose",
        agentConfig: pre?.agentConfig,
        resolved: { model: undefined, thinkingLevel: undefined },
      }),
      getRunnerPort: () => ({}) as never,
      getUiRequestHandler: () => undefined,
      getHostBridgeCallbacks: () => ({}) as never,
      getSendRawStdout: () => undefined,
      createRegisteredRecord: async (_identity, opts) => {
        captured.value = opts;
        return record;
      },
      buildEarlyFailedHandle: (rec) => ({ subagentId: rec.id }) as never,
      finalizeRecord: async () => {},
      finalizeFailed: async () => ({}) as never,
      finalizeAborted: async () => ({}) as never,
      startFirstChatTurn: () => {},
    };
    return { orch: new RunOrchestration(deps), captured };
  }

  async function stampedSource(
    opts: ExecuteOptions,
    agentConfig?: AgentConfig,
  ): Promise<string | undefined> {
    const { orch, captured } = orchCapturingRecordOpts();
    await orch.executeViaEngine(opts, { agent: "general-purpose", agentConfig });
    return captured.value?.modelSource;
  }

  it("agentConfig.model 在场 + 调用无显式 model → frontmatter（不降级 default）", async () => {
    expect(await stampedSource({ task: "t", slug: "s" }, { name: "stamp-src", systemPrompt: "", model: "p/front-m" })).toBe("frontmatter");
  });

  it("调用显式 model → explicit（优先于 agentConfig.model）", async () => {
    expect(await stampedSource({ task: "t", slug: "s", model: "p/explicit-m" }, { name: "stamp-src", systemPrompt: "", model: "p/front-m" })).toBe("explicit");
  });

  it("两者皆缺 → default", async () => {
    expect(await stampedSource({ task: "t", slug: "s" }, undefined)).toBe("default");
  });

  it("opts 已带 modelSource（上游标注）→ 原样保留不覆写", async () => {
    expect(await stampedSource({ task: "t", slug: "s", modelSource: "preference" }, { name: "stamp-src", systemPrompt: "", model: "p/front-m" })).toBe("preference");
  });
});
