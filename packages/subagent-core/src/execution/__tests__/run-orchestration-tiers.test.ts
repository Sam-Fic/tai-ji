// src/execution/__tests__/run-orchestration-tiers.test.ts
//
// [model-tiers B-2 前移] chat 域档位展开前置（run-orchestration.expandTierInChatOpts）
// 的路由分支回归锚：
//   - 非 pi 引擎路由：opts.model 档位名（无 "/"）在进入引擎解析/翻译之前已展开为
//     具体串（此前裸档位名直进引擎翻译层，引擎侧报「模型不存在」，B-2）；档位自带
//     thinkingLevel 合成（调用显式值优先）；
//   - 非 pi 查表未命中（no_tiers / tier_not_found）回退透传：原串交引擎 validateModel
//     裁决（N1 短名回归修复——zcode 等引擎原生支持无斜杠短名，taiji 侧不再以档位
//     信封拒收）；tier_table_invalid 不回退（表坏是真故障，信封保持）；
//   - pi 路由信封保持（no_tiers / tier_not_found 错误码前缀，零派发零引擎 spawn——
//     pi 目录全等匹配无短名语义，N1 不改 pi 分支）；
//   - 含 "/" 具体模型串透传（表不存在也不劫持——expandTierRef 单源判据）；
//   - pi 路由回归：前置展开后 pi 链解析产物与既有形态一致（壳展开点对具体串透传，
//     防双展开——T2/T4 真机探针的 mock 层等价锚）。
//
// 形态：SubagentService 全链（真实 RunOrchestration 接线 + registry 注册假引擎替身 +
// 真实 ModelConfigService 快照播种 setRunTierTable）；零真实 pi 零真 spawn（测试红线
// 同 run-orchestration-zcode-chat.test.ts）。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentCallOpts } from "../../shared/agent-call-types.ts";
import type { EnginePort, EngineRunResult, EngineRunContext } from "../engine/port.ts";
import type {
  AgentOutcome,
  EngineCapabilities,
  ProbeReport,
  SessionView,
} from "../engine/types.ts";
import type { ModelTierTableRead } from "@zhushanwen/extension-protocol/model-tiers";
import { registerFakePiEngine, type FakePiEnginePort } from "./helpers/fake-engine-port.ts";
import { makePi } from "./helpers/pi-mock.ts";
import { clearEngines, registerEngine } from "../engine/registry.ts";
import { ModelConfigService } from "../assembly/model-config-service.ts";
import type { ModelInfo, ModelRegistryLike } from "../assembly/model-resolver.ts";
import { SubagentService } from "../subagent-service.ts";
import { _resetCoreSpawnedChildrenMirrorForTest } from "../engine/host/spawned-children.ts";

// ============================================================
// 非 pi 引擎替身（捕获 run task——展开值的最终消费面）
// ============================================================

class FakeNonPiEngine implements EnginePort {
  readonly id = "fake-nonpi";
  readonly tasks: AgentCallOpts[] = [];

  capabilities(): EngineCapabilities {
    return {
      schemaEnforcement: "emulated",
      steer: "unsupported",
      conversation: "cold",
      personaInjection: "prompt",
      eventGranularity: "coarse",
      sandbox: "none",
      sessionRead: "full",
      resume: "cold",
      interrupt: "kill-only",
      permissionMode: "native",
      maxTurns: false,
    };
  }

  async probe(): Promise<ProbeReport> {
    return { ok: true, engineVersion: "fake-nonpi", checks: [{ name: "bin", ok: true }] };
  }

  async run(task: AgentCallOpts, _ctx: EngineRunContext): Promise<EngineRunResult> {
    this.tasks.push(task);
    const outcome: AgentOutcome = { engineId: this.id, content: "done", durationMs: 1 };
    return {
      handle: {
        data: {
          v: 1,
          engineId: this.id,
          sessionRef: { dbPath: "<db>" },
          adapterVersion: "fake-nonpi",
        },
      },
      outcome,
    };
  }

  async read(): Promise<SessionView> {
    return { engineId: this.id, turns: [], source: "outcome-only" };
  }
}

// ============================================================
// 夹具：tmp agentDir + 真实 ModelConfigService（快照播种）+ 双引擎注册
// ============================================================

function makeModel(id: string): ModelInfo {
  return { id, name: id, provider: "mockllm", reasoning: true };
}

const TIERS: ModelTierTableRead = {
  status: "ok",
  source: "global",
  table: {
    version: 1,
    tiers: [
      { id: "fast", model: "mockllm/mock-fast", thinkingLevel: "high" },
      { id: "deep", model: "mockllm/mock-deep" },
    ],
  },
};

describe("chat 档位展开前置（B-2 非 pi 路由 + pi 回归）", () => {
  let agentDir: string;
  let service: SubagentService;
  let modelService: ModelConfigService;
  let nonPi: FakeNonPiEngine;
  let piEngine: FakePiEnginePort;
  let prevDataDirEnv: string | undefined;

  beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "run-tiers-chat-"));
    prevDataDirEnv = process.env["TAIJI_AGENT_DATA_DIR"];
    // 测试红线：store/引擎数据面不触真实数据目录
    process.env.TAIJI_AGENT_DATA_DIR = path.join(agentDir, "engine-data");
    clearEngines();
    nonPi = new FakeNonPiEngine();
    registerEngine("fake-nonpi", () => nonPi);
    piEngine = registerFakePiEngine();
    modelService = new ModelConfigService({ agentDir, cwd: agentDir });
    modelService.initModel({
      modelRegistry: {
        getAvailable: () => [makeModel("mock-fast"), makeModel("mock-deep")],
        find: (provider, modelId) =>
          provider === "mockllm" && (modelId === "mock-fast" || modelId === "mock-deep")
            ? makeModel(modelId)
            : undefined,
        hasConfiguredAuth: () => true,
      },
      sessionId: "root-session",
      ctxModel: { id: "m", name: "M", provider: "prov", reasoning: false },
    });
    service = new SubagentService({ cwd: agentDir, modelService });
    service.initSession({ pi: makePi(), sessionId: "root-session" });
  });

  afterEach(() => {
    service.dispose();
    clearEngines();
    _resetCoreSpawnedChildrenMirrorForTest();
    if (prevDataDirEnv === undefined) delete process.env["TAIJI_AGENT_DATA_DIR"];
    else process.env["TAIJI_AGENT_DATA_DIR"] = prevDataDirEnv;
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("非 pi 路由：opts.model 档位名进入引擎解析前已展开为具体串，档位自带 thinkingLevel 合成", async () => {
    modelService.setRunTierTable("root-session", TIERS);
    await service.execute({
      taskPrompt: "nonpi tier dispatch",
      slug: "tiers-nonpi",
      engine: "fake-nonpi",
      model: "fast",
    });
    await vi.waitFor(() => expect(nonPi.tasks.length).toBe(1), { interval: 1 });
    // 展开值入引擎口径：引擎收到的是 provider/modelId 具体串（此前裸档位名 "fast"
    // 直进引擎翻译层——B-2 缺陷面）。
    expect(nonPi.tasks[0]!.model).toBe("mockllm/mock-fast");
    // 档位自带 thinkingLevel 合成（调用无显式档位 → 档位缺省）。
    expect(nonPi.tasks[0]!.thinkingLevel).toBe("high");
    expect(piEngine.runs.length).toBe(0);
  });

  it("非 pi 路由：调用显式 thinkingLevel 优先于档位自带值", async () => {
    modelService.setRunTierTable("root-session", TIERS);
    await service.execute({
      taskPrompt: "nonpi explicit level",
      slug: "tiers-nonpi-explicit",
      engine: "fake-nonpi",
      model: "fast",
      thinkingLevel: "low",
    });
    await vi.waitFor(() => expect(nonPi.tasks.length).toBe(1), { interval: 1 });
    expect(nonPi.tasks[0]!.model).toBe("mockllm/mock-fast");
    expect(nonPi.tasks[0]!.thinkingLevel).toBe("low");
  });

  it("非 pi 路由：无表时短名透传引擎裁决（no_tiers 不再拒绝，N1）", async () => {
    // 不播种快照 + agentDir 无全局表 → 生效表 empty → no_tiers：非 pi 路由回退，
    // 原串交引擎 validateModel 裁决（假引擎无翻译/校验面 → 原样到达 run task）。
    await service.execute({
      taskPrompt: "nonpi shortname no table",
      slug: "tiers-nonpi-shortname-nt",
      engine: "fake-nonpi",
      model: "mimo-v2.6-pro",
    });
    await vi.waitFor(() => expect(nonPi.tasks.length).toBe(1), { interval: 1 });
    expect(nonPi.tasks[0]!.model).toBe("mimo-v2.6-pro");
    expect(piEngine.runs.length).toBe(0);
  });

  it("非 pi 路由：有表未命中短名透传引擎裁决（tier_not_found 不再拒绝，N1）", async () => {
    modelService.setRunTierTable("root-session", TIERS);
    await service.execute({
      taskPrompt: "nonpi shortname miss",
      slug: "tiers-nonpi-shortname-miss",
      engine: "fake-nonpi",
      model: "mimo-v2.6-pro",
    });
    await vi.waitFor(() => expect(nonPi.tasks.length).toBe(1), { interval: 1 });
    expect(nonPi.tasks[0]!.model).toBe("mimo-v2.6-pro");
    expect(piEngine.runs.length).toBe(0);
  });

  it("非 pi 路由：tier_table_invalid 不回退（表坏是真故障，信封保持）", async () => {
    modelService.setRunTierTable("root-session", {
      status: "invalid",
      source: "global",
      path: "(unresolved)",
      reason: "tier table read chain failed: invalid sessionId",
    });
    await expect(
      service.execute({
        taskPrompt: "nonpi invalid table",
        slug: "tiers-nonpi-invalid",
        engine: "fake-nonpi",
        model: "mimo-v2.6-pro",
      }),
    ).rejects.toThrow(/^tier_table_invalid: /);
    expect(nonPi.tasks.length).toBe(0);
    expect(piEngine.runs.length).toBe(0);
  });

  it("非 pi 路由：含 / 具体模型串透传（无表也不劫持）", async () => {
    // 不播种快照：具体串不经表（expandTierRef 透传判据），直进引擎。
    await service.execute({
      taskPrompt: "nonpi concrete ref",
      slug: "tiers-nonpi-concrete",
      engine: "fake-nonpi",
      model: "mockllm/mock-fast",
    });
    await vi.waitFor(() => expect(nonPi.tasks.length).toBe(1), { interval: 1 });
    expect(nonPi.tasks[0]!.model).toBe("mockllm/mock-fast");
  });

  it("pi 路由回归：前置展开后 pi 链解析产物一致（壳展开点对具体串透传，防双展开）", async () => {
    modelService.setRunTierTable("root-session", TIERS);
    await service.execute({
      taskPrompt: "pi tier dispatch",
      slug: "tiers-pi",
      model: "fast",
    });
    await vi.waitFor(() => expect(piEngine.runs.length).toBe(1), { interval: 1 });
    // pi 链收到展开后的具体串：解析产物与既有壳展开形态一致（若发生二次查表，
    // 具体串含 "/" 也按透传判据直通——结构性防重，产物不变）。
    expect(piEngine.runs[0]!.task.model).toBe("mockllm/mock-fast");
    expect(piEngine.runs[0]!.task.thinkingLevel).toBe("high");
    expect(nonPi.tasks.length).toBe(0);
  });

  it("pi 路由：档位未命中信封保持（tier_not_found 前缀，N1 不改 pi 分支）", async () => {
    // pi 目录全等匹配无短名语义：查表未命中仍以档位信封拒绝（与 N1 前行为一致），
    // 不透传 pi 链（pi 对裸短名无引擎侧裁决面）。
    modelService.setRunTierTable("root-session", TIERS);
    await expect(
      service.execute({
        taskPrompt: "pi shortname envelope",
        slug: "tiers-pi-shortname",
        model: "mimo-v2.6-pro",
      }),
    ).rejects.toThrow(/^tier_not_found: /);
    expect(piEngine.runs.length).toBe(0);
    expect(nonPi.tasks.length).toBe(0);
  });

  it("pi 路由：无表信封保持（no_tiers 前缀，零派发零引擎 spawn）", async () => {
    // 不播种快照 + agentDir 无全局表 → 生效表 empty → no_tiers：pi 路由不回退。
    await expect(
      service.execute({
        taskPrompt: "pi no tiers",
        slug: "tiers-pi-empty",
        model: "fast",
      }),
    ).rejects.toThrow(/^no_tiers: /);
    expect(piEngine.runs.length).toBe(0);
    expect(nonPi.tasks.length).toBe(0);
  });
});
