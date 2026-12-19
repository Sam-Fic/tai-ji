// src/execution/__tests__/run-orchestration-zcode-chat.test.ts
//
// [U6b] zcode chatMode record 的 Continuation 宿主侧接线验收（impl-plan §2 U6b 行，
// 设计 subagent-permanent-session-model.md §3.2.6 要点 3/4）：
//   - B-firstround：executeViaEngine 非 pi 分支（zcode conversation:'cold'）走
//     Continuation.startFirstRound
//     ——回合末 settleRound 收口（status 翻 idle [two-state-convergence U4/D3] + round+1 +
//     closedReason 清除），不走 kickOffEngineRun（已删）one-shot 编排（finalizeEngineOutcome（已删）
//     legacy close CAS：status='idle' + closedReason='gc' 且 round 不推进）；
//   - B-routing：会话回合引擎按 record.engine 经 registry 解析——zcode chatMode 回合
//     （首回合与续回合）派发到 zcode port，不再钉死 pi；续回合 resume 锚携带
//     engineHandle.sessionRef 的 zcode cold 形态（引擎侧 resume 读 + 新 session 注入）；
//   - 回合锚回填（handleReady 退役后）：非 pi 会话回合的新 sessionRef 经 run 应答
//     handle.data.sessionRef 回填（覆写语义——cold 续聊每轮换新 session，旧 sessionId
//     必须被替换，否则锚停在旧 session）；pi 锚面 = 派发即确定的 record.sessionFile
//     （ctx.sessionFile 透传 --session）。
//
// 形态：SubagentService 全链集成（真实 RunOrchestration 接线 + registerEngine 假
// zcode 引擎替身 + registerFakePiEngine 协议替身）；锚可解析性 fixture = 真实
// node:sqlite tmp 库（isAnchorResolvable 的 zcode 判据，与 conversation-continuation
// U6 用例同款）。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentCallOpts } from "../../shared/agent-call-types.ts";
import type { EnginePort, EngineRunResult, EngineRunContext } from "../engine/port.ts";
import type {
  AgentEvent,
  EngineCapabilities,
  EngineHandle,
  ProbeReport,
  SessionView,
} from "../engine/types.ts";
import { registerFakePiEngine, type FakePiEnginePort } from "./helpers/fake-engine-port.ts";
import { makePi, type PiMock } from "./helpers/pi-mock.ts";
import { getSubagentRecordsDir } from "../assembly/path-encoding.ts";
import { clearEngines, registerEngine } from "../engine/registry.ts";
import { ModelConfigService } from "../assembly/model-config-service.ts";
import type { ModelRegistryLike } from "../assembly/model-resolver.ts";
import type { SubagentRecordStore } from "../persistence/record-store.ts";
import { SubagentService } from "../subagent-service.ts";
import { _resetCoreSpawnedChildrenMirrorForTest } from "../engine/host/spawned-children.ts";
import type { SubagentSession } from "../domain/record-model.ts";

// ============================================================
// zcode cold 引擎替身（conversation:'cold'——B-firstround 的 capability 判据；
// run 挂起捕获，settle/emitHandleReady/emitEvent 由用例驱动）
// ============================================================

class ZcodeColdRun {
  readonly task: AgentCallOpts;
  readonly ctx: EngineRunContext;
  private resolveRun!: (r: EngineRunResult) => void;
  readonly promise: Promise<EngineRunResult>;

  constructor(task: AgentCallOpts, ctx: EngineRunContext) {
    this.task = task;
    this.ctx = ctx;
    this.promise = new Promise<EngineRunResult>((res) => {
      this.resolveRun = res;
    });
  }

  /** 模拟引擎协议事件（live reducer 喂入路径）。 */
  emitEvent(event: AgentEvent): void {
    this.ctx.onEvent?.(event);
  }

  /** 模拟 run 应答（成功回合——outcome.content = 本回合内容；zcode 会话锚随 run 应答
   *  handle.data.sessionRef 回传）。 */
  settle(content: string, sessionRef: Record<string, string> = { dbPath: "<db>", sessionId: "sess-default" }): void {
    this.resolveRun({
      handle: {
        data: {
          v: 1,
          engineId: "zcode",
          sessionRef,
          adapterVersion: "zcode-cold-fake",
        } satisfies EngineHandle["data"],
      },
      outcome: { content, engineId: "zcode", durationMs: 5 },
    });
  }
}

class ZcodeColdEngine implements EnginePort {
  readonly id = "zcode";
  readonly runs: ZcodeColdRun[] = [];

  capabilities(): EngineCapabilities {
    // 对齐 zcode-subagent-cli manifest（U6 后）：conversation:'cold' 是本测试族的
    // 前提（capability-gate 判据 === 'unsupported' 才拒，'cold' 放行）。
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
    return { ok: true, engineVersion: "fake-zcode-cold", checks: [{ name: "bin", ok: true }] };
  }

  run(task: AgentCallOpts, ctx: EngineRunContext): Promise<EngineRunResult> {
    const run = new ZcodeColdRun(task, ctx);
    this.runs.push(run);
    return run.promise;
  }

  async read(): Promise<SessionView> {
    return { engineId: this.id, turns: [], source: "outcome-only" };
  }
}

// ============================================================
// 环境：tmp agentDir + sqlite 锚库 + 双引擎注册 + service 装配
// ============================================================

interface ServiceInternals {
  store: SubagentRecordStore;
}

const EMPTY_REGISTRY: ModelRegistryLike = {
  getAvailable: () => [],
  find: () => undefined,
  hasConfiguredAuth: () => true,
};

describe("U6b：zcode chatMode 的 Continuation 接线（B-firstround + B-routing + run 应答锚回填）", () => {
  let agentDir: string;
  let zcodeDir: string;
  let zcodeDb: string;
  let service: SubagentService;
  let store: SubagentRecordStore;
  let zcode: ZcodeColdEngine;
  let piEngine: FakePiEnginePort;
  let pi: PiMock;
  let prevDataDirEnv: string | undefined;

  beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "u6b-zcode-chat-"));
    zcodeDir = fs.mkdtempSync(path.join(os.tmpdir(), "u6b-zcode-db-"));
    zcodeDb = path.join(zcodeDir, "db.sqlite");
    prevDataDirEnv = process.env["TAIJI_AGENT_DATA_DIR"];
    // 测试红线：store/引擎数据面不触真实数据目录
    process.env.TAIJI_AGENT_DATA_DIR = path.join(agentDir, "engine-data");
    clearEngines();
    zcode = new ZcodeColdEngine();
    registerEngine("zcode", () => zcode);
    piEngine = registerFakePiEngine();
    const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
    modelService.initModel({
      modelRegistry: EMPTY_REGISTRY,
      sessionId: "root-session",
      ctxModel: { id: "m", name: "M", provider: "prov", reasoning: false },
    });
    service = new SubagentService({ cwd: agentDir, modelService });
    pi = makePi();
    service.initSession({ pi, sessionId: "root-session" });
    store = (service as unknown as ServiceInternals).store;
  });

  /** [W1/D3] 读 record 事件文件全部事件行（journal 落点 = getSubagentRecordsDir，
   *  与 manifest 同目录——观察面独立于被测 store）。
   *  [session-store-layout-inversion] 观察点与生产写侧同源：分区键 = initSession sid，
   *  dataDir = 被测 env 注入值（= 生产 store 目录解析的同一取值）。 */
  function scanRecordEvents(id: string): Array<Record<string, unknown>> {
    const recordsDir = getSubagentRecordsDir("root-session", process.env["TAIJI_AGENT_DATA_DIR"]);
    const file = path.join(recordsDir, `${id}.events`);
    const content = fs.readFileSync(file, "utf8");
    return content
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => e.type !== "record-journal");
  }

  afterEach(() => {
    service.dispose();
    clearEngines();
    _resetCoreSpawnedChildrenMirrorForTest();
    if (prevDataDirEnv === undefined) delete process.env["TAIJI_AGENT_DATA_DIR"];
    else process.env["TAIJI_AGENT_DATA_DIR"] = prevDataDirEnv;
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    fs.rmSync(zcodeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** 锚可解析性 fixture：向真实 sqlite 库插 session 条目（isAnchorResolvable 的 zcode 判据）。 */
  async function seedZcodeSession(sessionId: string): Promise<void> {
    const { DatabaseSync } = (await import("node:sqlite")) as {
      DatabaseSync: new (p: string) => unknown;
    };
    type Db = {
      exec: (s: string) => void;
      prepare: (s: string) => { run: (...a: unknown[]) => void };
      close: () => void;
    };
    const db = new DatabaseSync(zcodeDb) as unknown as Db;
    db.exec("CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, time_created INTEGER)");
    db.prepare("INSERT OR REPLACE INTO session (id, time_created) VALUES (?, 1)").run(sessionId);
    db.close();
  }

  function recordOf(id: string): SubagentSession {
    const rec = store.getMutable(id);
    expect(rec).toBeDefined();
    return rec!;
  }

  // ============================================================
  // B-firstround：非 pi 分支走 Continuation 首回合（[modeless 波5] conversation
  // 派发参数已删——一切 start 等价，形态由 resume 键承载）
  // ============================================================

  it("[B-firstround] zcode 首回合经 startFirstRound：派发 zcode port、resume={recordId} 无锚、settle 后 settleRound 收口（running-resumable + round+1），非 one-shot 终态化（idle+closedReason='gc'）", async () => {
    const handle = await service.execute({
      taskPrompt: "zcode cold chat",
      slug: "u6b-first",
      engine: "zcode",
    });

    await vi.waitFor(() => expect(zcode.runs.length).toBe(1), { interval: 1 });
    expect(piEngine.runs.length).toBe(0);
    const record = recordOf(handle.subagentId);
    // [modeless 波1] 会话回合协议键恒传（recordId 关联键）；首回合无 resume 锚
    expect(zcode.runs[0]!.ctx.resume).toEqual({ recordId: record.id });
    expect(zcode.runs[0]!.task.prompt).toBe("zcode cold chat");

    // 回合应答 → Continuation 回合末分流（settleRound：status 翻 idle、
    // round+1、closedReason 清除——[two-state-convergence U4/D3]）——与 kickOffEngineRun（已删）one-shot 编排
    // （finalizeEngineOutcome（已删）：status='idle' + closedReason='gc' + round 不推进）
    // 的判别断言
    zcode.runs[0]!.settle("round one done", { sessionId: "sess_cold_1", dbPath: zcodeDb });
    await vi.waitFor(() => expect(record.roundIndex).toBe(1), { interval: 1 });
    expect(record.executionPhase).toBe("idle");
    expect(record.closedReason).toBeUndefined();
    expect(record.result).toBe("round one done");
    expect(record.engineHandle).toMatchObject({
      sessionRef: { sessionId: "sess_cold_1", dbPath: zcodeDb },
    });
    expect(record.engineHandle?.poolKey).toBe("shared");
  });

  it("[B-routing] 续回合 message 派发到 zcode port（非 pi）：resume 锚携带 engineHandle.sessionRef（cold 形态）", async () => {
    await seedZcodeSession("sess_cold_1");
    const handle = await service.execute({
      taskPrompt: "zcode cold chat",
      slug: "u6b-second",
      engine: "zcode",
    });
    await vi.waitFor(() => expect(zcode.runs.length).toBe(1), { interval: 1 });
    const record = recordOf(handle.subagentId);
    // 首回合 run 应答 → handle.data.sessionRef 回填锚（poolKey 恒 'shared' 为持久化
    // 形状成员——SubagentRecordStore engineHandle 断言用 record.engineHandle 自身核对）
    zcode.runs[0]!.settle("round one done", { sessionId: "sess_cold_1", dbPath: zcodeDb });
    await vi.waitFor(() => expect(record.roundIndex).toBe(1), { interval: 1 });
    expect(record.engineHandle).toMatchObject({
      sessionRef: { sessionId: "sess_cold_1", dbPath: zcodeDb },
    });
    expect(record.engineHandle?.poolKey).toBe("shared");

    // 续回合：message → Continuation → kickOffChatRound 按 record.engine 路由
    await service.chatActions.deliverChatMessage(record, "second round");
    await vi.waitFor(() => expect(zcode.runs.length).toBe(2), { interval: 1 });
    expect(piEngine.runs.length).toBe(0);
    // resume 锚 = engineHandle.sessionRef 派生的 zcode cold 形态（引擎侧据此
    // session/resume 读历史 + session/create 新会话注入）
    expect(zcode.runs[1]!.ctx.resume).toEqual({
      recordId: record.id,
      resume: { sessionRef: { sessionId: "sess_cold_1", dbPath: zcodeDb } },
    });
    expect(zcode.runs[1]!.task.prompt).toBe("second round");
  });

  it("[B-routing/回合锚回填] 续回合新 sessionRef 覆写旧锚（cold 每轮换锚）——engineHandle.sessionRef 更新为新一回合 session 且落 entry", async () => {
    await seedZcodeSession("sess_cold_1");
    const handle = await service.execute({
      taskPrompt: "zcode cold chat",
      slug: "u6b-anchor",
      engine: "zcode",
    });
    await vi.waitFor(() => expect(zcode.runs.length).toBe(1), { interval: 1 });
    const record = recordOf(handle.subagentId);
    zcode.runs[0]!.settle("round one done", { sessionId: "sess_cold_1", dbPath: zcodeDb });
    await vi.waitFor(() => expect(record.roundIndex).toBe(1), { interval: 1 });

    await service.chatActions.deliverChatMessage(record, "second round");
    await vi.waitFor(() => expect(zcode.runs.length).toBe(2), { interval: 1 });
    // 第二回合 run 应答 → 新 sessionRef 覆写（补缺语义会把 'sess_cold_1' 残留成锚，
    // 引擎侧下一回合注入的历史就缺最新一回合——本用例锁定覆写）
    zcode.runs[1]!.settle("round two done", { sessionId: "sess_cold_2", dbPath: zcodeDb });
    await vi.waitFor(() => expect(record.roundIndex).toBe(2), { interval: 1 });
    expect(record.engineHandle).toMatchObject({
      sessionRef: { sessionId: "sess_cold_2", dbPath: zcodeDb },
    });
    // 回填经 store.reportSessionTransition 感知落 record-bound 帧（[W1/D2 停写写点]
    // 改写面：engineHandle 过程投影不再落 v1 快照 entry——事件文件是新承载，
    // zcode 运行窗口锚定经 bound manifest 物化（D2 决策 9）对 GUI 可见）。
    const boundEvents = scanRecordEvents(record.id).filter((e) => e.type === "record-bound");
    expect(boundEvents.at(-1)).toMatchObject({
      type: "record-bound",
      engineHandle: { sessionRef: { sessionId: "sess_cold_2", dbPath: zcodeDb }, poolKey: "shared" },
    });
    // 第三回合 resume 锚已推进到新 session（闭环：锚随回合自更新）——seed 新条目对齐
    // 真实形态（库条目在；zcode 锚预检查已退役，seed 与否不再影响派发分流）
    await seedZcodeSession("sess_cold_2");
    await service.chatActions.deliverChatMessage(record, "third round");
    await vi.waitFor(() => expect(zcode.runs.length).toBe(3), { interval: 1 });
    expect(zcode.runs[2]!.ctx.resume).toEqual({
      recordId: record.id,
      resume: { sessionRef: { sessionId: "sess_cold_2", dbPath: zcodeDb } },
    });
  });

  it("[B-routing→modeless] 未注册引擎 id：message 资格引擎轴 fail-closed 拒绝（与 record 无关），不崩宿主", async () => {
    await seedZcodeSession("sess_cold_1");
    const handle = await service.execute({
      taskPrompt: "zcode cold chat",
      slug: "u6b-unreg",
      engine: "zcode",
    });
    await vi.waitFor(() => expect(zcode.runs.length).toBe(1), { interval: 1 });
    const record = recordOf(handle.subagentId);
    zcode.runs[0]!.settle("round one done", { sessionId: "sess_cold_1", dbPath: zcodeDb });
    await vi.waitFor(() => expect(record.roundIndex).toBe(1), { interval: 1 });

    // 引擎从 registry 摘除（模拟宿主重启后引擎包不可达的续回合形态）
    clearEngines();
    // [modeless 波1] 引擎轴 message 资格检查先于派发（getEngine throw →
    // fail-closed false → 硬拒 + fork/重派指引）——不进派发链、不崩宿主。
    await expect(service.chatActions.deliverChatMessage(record, "second round")).rejects.toThrow(
      /cannot continue this subagent by message/,
    );
    // record 不受损（idle 可续，无回合推进）
    expect(record.roundIndex).toBe(1);
    expect(record.executionPhase).toBe("idle");
  });

  // ============================================================
  // pi 派发即知 sessionFile：ctx.sessionFile 透传 --session 显式路径
  // ============================================================

  it("[防御] pi 缺省路由的会话回合：record.sessionFile 创建即生成并随 ctx.sessionFile 透传（发起即知，不依赖回合末回填）", async () => {
    const handle = await service.execute({ taskPrompt: "pi chat", slug: "u6b-pi" });
    await vi.waitFor(() => expect(piEngine.runs.length).toBe(1), { interval: 1 });
    expect(zcode.runs.length).toBe(0);
    const record = recordOf(handle.subagentId);
    expect(record.sessionFile).toBeDefined();
    expect(record.sessionFile!.endsWith(`${record.id}.jsonl`)).toBe(true);
    expect(piEngine.runs[0]!.ctx.sessionFile).toBe(record.sessionFile);
    // pi 会话回合协议键形态保持（recordId 关联键；首回合无锚——[modeless 波1] 恒传）
    expect(piEngine.runs[0]!.ctx.resume).toEqual({ recordId: record.id });
    piEngine.runs[0]!.settle({ content: "pi round done" });
    await vi.waitFor(() => expect(record.roundIndex).toBe(1), { interval: 1 });
    expect(record.executionPhase).toBe("idle");
  });
});
