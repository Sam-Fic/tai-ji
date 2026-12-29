// src/execution/__tests__/conversation-continuation.test.ts
//
// [H1 U2] ConversationContinuation 单测族（§5 U2 验收清单逐项对应用例）+ SubagentService
// 集成测试侧（one-shot 四分支回归 / v13.1 D1 close 四行分流 / 引擎死亡单发通知 /
// stale-child 兜底 / 收割链之外的 chat 编排侧）。
//
// 设计权威源：docs/architecture/subagent-chat-run-unification.md §3.4（伪码即实现契约）/
// §3.3 D4 状态迁移表 / D5 双写点 gate / D7 回合末分流。Continuation 单测 = mock host
//（编排能力全注入，次序断言用 order 记录集）；集成测试侧 = registerFakePiEngine 协议替身
//（与 delivery-methods.test.ts 同源 setup 形态）。
//
// [round5-g 合并产物] 本文件吸收同 mock 形态（logger + spawned-children kill spy）的服务终止语义姊妹件：
// - cancel-close-after-round.test.ts（cancel / disposeAllRecords 立即打断；v13.1 D1 后
//   挂起机制已删，用例收缩为 cancel/dispose 语义 + close 忙拒关系）
// - subagent-service-recovery-bounds.test.ts（回收上界 kill 收敛 + subagent-access 越界）
// 同簇另四件（notify-round-chain / binding /
// run-orchestration-write-lease / run-orchestration-zcode-chat）经复筛否决并入：其
// 共同绑定是服务栈底座而非同一业务模块，详见执行报告。


import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));

const { killChildSpy } = vi.hoisted(() => ({ killChildSpy: vi.fn() }));
vi.mock("../engine/host/spawned-children.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../engine/host/spawned-children.ts")>();
  return { ...actual, killRecordChildWithEscalation: killChildSpy };
});

import { ConversationContinuation } from "../assembly/conversation-continuation.ts";
// [W1/R1] mock host reopenRecord 按 transcriptAnchorOf 派生锚写入（对齐
// markReopenedImpl 写「闭包传入锚」的真实语义）。
import { transcriptAnchorOf } from "../assembly/cold-lookup.ts";
// [W1/R1 U1/U1b] zcode 新锚 binding 键基底（真链 binding 落盘断言用）。
import { zcodeAnchorBasePath, BINDING_SIDECAR_EXT } from "../persistence/state-marker.ts";
import type { AgentCallOpts } from "../../shared/agent-call-types.ts";
import type {
  ContinuationDispatchInput,
  ContinuationHost,
} from "../assembly/conversation-continuation.ts";
import type { SubagentTurnSettlementOutcome } from "../persistence/subagent-finalize.ts";
// [subagent-message-steer] 忙时受理承诺队列（行为级测试族并入本宿主——test-growth
// ratchet 文件数棘轮纪律：同簇测试并入既有主题宿主，不新增文件）。
import {
  ChatDeliveryQueue,
  type ChatDeliveryStorePort,
  type ChatDeliveryStoreRecord,
  type ChatDeliveryTailFs,
} from "../service/chat-delivery-queue.ts";
import { initialDeliveryFacts, projectDeliveryState } from "@zhushanwen/session-core";
import { createNotifier, type BgNotifyRecord } from "../notify/notifier.ts";
import { configureNotifyDomain, resetNotifyDomainForTests, type DeliveryPortHandle } from "../../core/notify-ports.ts";
import type { AgentOutcome, EngineCapabilities, EngineHandle } from "../engine/types.ts";
import type { EnginePort, EngineRunResult, EngineRunContext } from "../engine/port.ts";
import { registerFakePiEngine, FakeRun, type FakePiEnginePort } from "./helpers/fake-engine-port.ts";
import { emptyRegistry } from "./helpers/model-registry-mock.ts";
import { getSubagentRecordsDir } from "../assembly/path-encoding.ts";
import { makePi, type PiMock } from "./helpers/pi-mock.ts";


/** [W1/D3] 读 record 事件文件全部事件行（运行日志落点 = getSubagentRecordsDir——
 *  观察面独立于被测 store；usage-feed 集成块消费）。
 *  [session-store-layout-inversion] 观察点与生产写侧同源：分区键 = initSession sid，
 *  dataDir = 被测 env 注入值（= 生产 store 目录解析的同一取值）。 */
function scanSubagentEventsFor(dataDir: string | undefined, id: string): Array<Record<string, unknown>> {
  const recordsDir = getSubagentRecordsDir("root-session", dataDir);
  try {
    const content = fs.readFileSync(path.join(recordsDir, `${id}.events`), "utf8");
    return content
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => e.type !== "subagent-events");
  } catch {
    return [];
  }
}
import { clearEngines, registerEngine } from "../engine/registry.ts";
import { createSubagentState } from "../persistence/subagent-execution.ts";
import { ModelConfigService } from "../assembly/model-config-service.ts";
import type { SubagentStore } from "../persistence/subagent-store.ts";
import { SubagentService } from "../subagent-service.ts";
import {
  _resetCoreSpawnedChildrenMirrorForTest,
  registerSpawnedChildForRecord,
} from "../engine/host/spawned-children.ts";
import type { SubagentState } from "../domain/subagent-model.ts";
import { SUBAGENT_RECORD_CUSTOM_TYPE, type SubagentEntryV2 } from "../persistence/subagent-entry.ts";

// [U4] 锚可解析性 fixture（模块级——makeRecord 缺省锚消费）：每个用例独立 tmp 文件。
beforeEach(() => {
  fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "cont-anchor-"));
  fixtureFile = path.join(fixtureDir, "anchor.jsonl");
  fs.writeFileSync(fixtureFile, "{}\n", "utf-8");
});
afterEach(() => {
  fs.rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

// ============================================================
// Continuation 单测（mock host）
// ============================================================

interface HostCalls {
  order: string[];
  dispatched: Array<ContinuationDispatchInput & { subagentId: string }>;
  finalized: Array<{ subagentId: string; outcome: SubagentTurnSettlementOutcome }>;
  routed: string[];
  notified: BgNotifyRecord[];
  killStale: string[];
  revived: string[];
  /** [U4 / §3.2.3] reopen 降级原语委托达点（host.reopenRecord → store.markReopened）。 */
  reopened: string[];
  /** [U4] reopenRecord mock 返回值（默认 true；CAS 拒绝场景显式覆盖）。 */
  reopenAllowed: boolean;
  /** [U2b 修复回合/D2] 回合开始簿记委托达点（startTurn host 成员）。 */
  turnStarts: string[];
  closed: string[];
  gateAllows: boolean;
  /** [U5] 收尾归档/重建委托达点。 */
  archived: Array<{ subagentId: string; source: string }>;
  rebuilt: string[];
  conflictNotices: Array<{ subagentId: string; patchFile: string }>;
  /** [subagent-message-steer] 插播预检 mock 缺省值（缺省 false = 排队形态）。 */
  steerAvailable: boolean;
  /** [subagent-message-steer] 插播投递达点记录（文本）。 */
  issuedSteers: string[];
}

/** [U4] 锚可解析性 fixture：正常 resume 路径要求 sessionFile 真实在盘（isAnchorResolvable
 *  = fs.existsSync）——假路径会误触 reopen 降级分支。beforeEach 建 tmp 空文件。 */
let fixtureDir = "";
let fixtureFile = "";

function makeRecord(overrides: Partial<SubagentState> & { id?: string } = {}): SubagentState {
  const { id = "sa-cont", ...rest } = overrides;
  const r = createSubagentState(id, {
    agent: "general-purpose",
    model: "prov/model-1",
    thinkingLevel: "low",
    task: "initial task",
    slug: "cont",
    startedAt: 1000,
    mainSessionId: "root-session",
    controller: new AbortController(),
  });
  Object.assign(r, rest);
  // [U4] 缺省锚 = 真实 tmp fixture（正常 resume 路径）；显式传 undefined 仍可得无锚形态。
  if (!("sessionFile" in rest)) r.sessionFile = fixtureFile;
  return r;
}

function makeHost(record: SubagentState, overrides: Partial<HostCalls> = {}): {
  host: ContinuationHost;
  calls: HostCalls;
} {
  const calls: HostCalls = {
    order: [],
    dispatched: [],
    finalized: [],
    routed: [],
    notified: [],
    killStale: [],
    revived: [],
    reopened: [],
    reopenAllowed: true,
    turnStarts: [],
    closed: [],
    gateAllows: true,
    archived: [],
    rebuilt: [],
    conflictNotices: [],
    steerAvailable: false,
    issuedSteers: [],
    ...overrides,
  };
  const host: ContinuationHost = {
    dispatchChatTurn: (rec, input) => {
      calls.order.push(`dispatch:${rec.id}`);
      calls.dispatched.push({ ...input, subagentId: rec.id });
    },
    finalizeTurnOutcome: async (rec, outcome) => {
      calls.order.push(`finalize:${outcome.kind}`);
      calls.finalized.push({ subagentId: rec.id, outcome });
      // 模拟真实 settleTurnToIdle 的 round+1（dedup key 断言依赖）。
      // 刻意不清 closedReason（真实实现清）——notifyGate 门用例需要构造
      // 「running record + closedReason 残留」的门语义形态（真实链路该形态
      // 由 finalize 清除前的窗口构成，门是防御性第二闸）。
      record.turnIndex = (record.turnIndex ?? 0) + 1;
      return true;
    },
    // [collect 退役] 原 routeRecord（collectCoordinator.route 成功通知路由）收敛为
    // notifyComplete 直通路径；isCollectMember 失败回合分流判据随批机制删除。
    notifyComplete: (rec) => {
      calls.order.push(`route:${rec.id}`);
      calls.routed.push(rec.id);
    },
    notifyRecord: (n) => {
      calls.order.push("notify");
      calls.notified.push(n);
    },
    killStaleChild: async (id) => {
      calls.order.push(`killStale:${id}`);
      calls.killStale.push(id);
    },
    engineSupportsConversation: () => calls.gateAllows,
    resumeClosedRecord: (rec) => {
      calls.revived.push(rec.id);
    },
    reopenRecord: (rec) => {
      // [U4 / §3.2.3] 模拟 store.markReopened 副作用（round 归零 + epoch+1 +
      // stopReason=reopened + transcriptRef = 闭包传入锚）——降级路径的字段断言在
      // 单元面锁定。[W1/R1] 锚按 transcriptAnchorOf 派生写入（pi/zcode 形态各自
      // 对齐 markReopenedImpl「写重开时刻锚」的真实语义：pi = sessionFile 路径锚、
      // zcode = {sessionId, dbPath} 双键锚——正是后续回填点要清空的过渡锚形态）。
      if (!calls.reopenAllowed) return false;
      const anchor = transcriptAnchorOf(rec);
      if (anchor !== undefined) record.transcriptRef = anchor;
      record.turnIndex = 0;
      record.reopenGeneration = (record.reopenGeneration ?? 0) + 1;
      record.stopReason = "reopened";
      calls.reopened.push(rec.id);
      return true;
    },
    startTurn: (rec) => {
      // [U2b 修复回合/D2] mock host 记委托达点；record 实际清除语义由真实 store 链
      // 在集成测试侧验证（下方「回合开始 startTurn 接线」用例）。
      calls.order.push(`roundStart:${rec.id}`);
      calls.turnStarts.push(rec.id);
    },
    // [v13.1 D1] closeAfterRound 归档消费成员已删；worktree 重建 / 冲突提示保留。
    rebuildWorktree: async (rec) => {
      calls.rebuilt.push(rec.id);
      // 缺省 mock = 重建成功（无 handle 的 record 回填假 handle——hadWorktree 用例消费）。
      return {
        kind: "rebuilt",
        handle: Object.freeze({ path: "/tmp/wt-rebuilt", branch: `pi-sub-${rec.id}`, baseCommit: "abc", mainCwd: "/tmp/repo" }),
      };
    },
    notifyWorktreeConflict: (subagentId, patchFile) => {
      calls.conflictNotices.push({ subagentId, patchFile });
    },
    // [subagent-message-steer] 插播通道 mock：预检缺省不可用（排队形态）；steer 用例经
    // overrides.steerAvailable 开启。投递 mock 恒回 issued=true（写入级事实）。
    chatSteerAvailable: () => calls.steerAvailable,
    issueChatSteer: (rec, text, onOutcome) => {
      calls.issuedSteers.push(`${rec.id}:${text}`);
      onOutcome(true);
    },
  };
  return { host, calls };
}

function makeOutcome(partial: Partial<AgentOutcome> = {}): AgentOutcome {
  return { content: "", engineId: "pi", ...partial } as AgentOutcome;
}

describe("ConversationContinuation — [U4 万物可续] idle → running 翻边（revive 格；[modeless 波1] 升级概念消亡）", () => {
  it.each(["disconnected", "parent-shutdown", "user-close", "cancelled", "gc", "parent-fork", "parent-new"] as const)(
    "idle + closedReason=%s（旧终态遗留位）→ revive 翻边 + 续聊回合派发（resume 锚点）",
    async (reason) => {
      const record = makeRecord({ id: `sa-revive-${reason}` });
      record.status = "idle";
      record.closedReason = reason;
      const { host, calls } = makeHost(record);
      const cont = new ConversationContinuation(record, host);

      cont.onMessage("continue please");

      // [modeless 波1] 无升级置位——「模式」不是 record 状态，翻边即续聊。
      expect(record.status).toBe("running");
      expect(record.closedReason).toBeUndefined();
      expect(calls.revived).toEqual([record.id]);
      // [U4 万物可续] 旧终态遗留位（含 deliberately closed 家族）不再是拒绝理由：
      // 七值 × message 全放行（形态枚举 gate 消亡，closedReason 只是展示位）。
      // 续聊回合派发：锚可解析（fixture 在盘）→ 正常 resume 路径（非 reopen 降级）
      expect(calls.reopened).toEqual([]);
      await vi.waitFor(() => expect(calls.dispatched.length).toBe(1), { interval: 1 });
      expect(calls.dispatched[0]!.task).toBe("continue please");
      expect(calls.dispatched[0]!.resume?.sessionRef["sessionFile"]).toBe(fixtureFile);
    },
  );

  it("idle + 引擎 conversation 位不过（unsupported）→ 硬拒 + fork/重派指引（[modeless 波1] message 资格 = 引擎轴，与 record 无关）", async () => {
    const record = makeRecord({ id: "sa-gate-deny", engine: "zcode" });
    record.status = "idle";
    record.closedReason = "disconnected";
    const { host, calls } = makeHost(record, { gateAllows: false });
    const cont = new ConversationContinuation(record, host);

    let gateError: (Error & { recovery?: string }) | undefined;
    try {
      cont.onMessage("hi");
    } catch (err) {
      gateError = err as Error & { recovery?: string };
    }
    // message = 失败原因（capabilities.conversation = 'unsupported' 依据）
    expect(gateError?.message).toContain("cannot continue this subagent by message");
    // recovery = fork/重派指引（引擎轴 gate：避免续聊行为悬空）
    expect(gateError?.recovery).toContain("fork-from");
    expect(gateError?.recovery).toContain("action:'start'");
    expect(record.status).toBe("idle");
    expect(calls.revived).toEqual([]);
    expect(calls.dispatched.length).toBe(0);
  });

  it("idle + gate 放行 → 直接 revive 翻边（[modeless 波1] 无升级分流）", async () => {
    const record = makeRecord({ id: "sa-revive-chat" });
    record.status = "idle";
    record.closedReason = "parent-shutdown";
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);

    cont.onMessage("hello again");

    expect(record.status).toBe("running");
    expect(calls.revived).toEqual([record.id]);
    await vi.waitFor(() => expect(calls.dispatched.length).toBe(1), { interval: 1 });
  });

  it("[U4 / §3.2.3] 锚失效（字段在、文件被回收）→ reopen 降级：markReopened（round 归零 + epoch+1 + stopReason=reopened）+ resume:undefined + 摘要前缀注入", async () => {
    const record = makeRecord({ id: "sa-reopen", turnIndex: 3, result: "prior conclusion", turnCount: 7 });
    record.status = "idle";
    record.closedReason = "disconnected";
    // 删除 fixture 文件 = 锚失效（transcript 被回收）
    fs.rmSync(fixtureFile);
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);

    cont.onMessage("pick it up");

    // markReopened 降级原语触达（host.reopenRecord → store.markReopened）
    expect(calls.reopened).toEqual([record.id]);
    // 世代推进：round 归零 + epoch+1（mock 内模拟真实原语副作用）
    expect(record.turnIndex).toBe(0);
    expect(record.reopenGeneration).toBe(1);
    // [U6/D4 回合开始清点族扩字段] reopened 展示位随清点族退役——markReopened 写入的
    // stopReason='reopened' 被 revive 格同步清（重开信息由摘要 prompt 体感承载）。
    expect(record.stopReason).toBeUndefined();
    // 翻边 + 续聊派发：resume:undefined（引擎开新 session，新锚由 run 应答回填）
    expect(record.status).toBe("running");
    expect(calls.revived).toEqual([record.id]);
    await vi.waitFor(() => expect(calls.dispatched.length).toBe(1), { interval: 1 });
    expect(calls.dispatched[0]!.resume).toBeUndefined();
    // 首回合 prompt = 历史摘要前缀 + 用户消息（buildReopenSummaryPrompt 契约）
    expect(calls.dispatched[0]!.task).toContain("[Session reopened]");
    expect(calls.dispatched[0]!.task).toContain("- Task: initial task");
    expect(calls.dispatched[0]!.task).toContain("- Completed turns: 3");
    expect(calls.dispatched[0]!.task).toContain("prior conclusion");
    expect(calls.dispatched[0]!.task).toContain("pick it up");
  });

  it("[U4] reopen CAS 拒绝（host.reopenRecord false）→ 同步响亮拒绝，不派发", () => {
    // [锚判据收窄] 真实回收形态（跨重启 fold 重建 → turnCount≥1）：turnCount===0 的
    // 「锚不在盘」走「从未开跑」分支不进 reopen（见下方专属用例），CAS 拒绝只可能
    // 发生在有历史回合的 record 上。
    const record = makeRecord({ id: "sa-reopen-cas", turnIndex: 2, turnCount: 2 });
    record.status = "idle";
    fs.rmSync(fixtureFile);
    const { host, calls } = makeHost(record, { reopenAllowed: false });
    const cont = new ConversationContinuation(record, host);

    expect(() => cont.onMessage("hi")).toThrow(/could not be reopened for a fresh transcript/);
    expect(record.status).toBe("idle");
    expect(calls.dispatched.length).toBe(0);
    expect(calls.revived).toEqual([]);
  });

  it("[U4] 锚字段缺失（从未开跑）→ 全新 session 直派（无 markReopened、无世代推进）", async () => {
    const record = makeRecord({ id: "sa-noanchor", sessionFile: undefined });
    record.status = "idle";
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);

    cont.onMessage("first message ever");

    expect(calls.reopened).toEqual([]);
    expect(record.status).toBe("running");
    expect(record.reopenGeneration).toBeUndefined();
    await vi.waitFor(() => expect(calls.dispatched.length).toBe(1), { interval: 1 });
    expect(calls.dispatched[0]!.resume).toBeUndefined();
    // 无锚 = 无历史可摘要，不注入 reopen 摘要前缀
    expect(calls.dispatched[0]!.task).toBe("first message ever");
  });

  it("[锚判据收窄] 首回合 flush 前中止/spawn 失败形态（锚字段在、文件不在盘、turnCount=0）→ 按从未开跑全新派发：零 reopen、零世代推进、零摘要", async () => {
    // record 创建即预写 sessionFile（[sessionFile 发起即已知]），首回合 pi 从未落盘
    //（flush 前中止 / spawn 失败）→ 文件不在盘 ≠ transcript 被回收。误走 reopen 会
    // 推世代 + 注入「transcript no longer available」零值误导摘要——按「从未开跑」
    // 全新 session 直派（与锚字段缺失同判）。turnCount 只在跨重启 fold 重建时从磁盘
    // 恢复：本形态（同进程生命周期内）恒 0。
    const record = makeRecord({ id: "sa-anchor-never-ran" }); // 锚字段在（fixtureFile）
    record.status = "idle";
    fs.rmSync(fixtureFile); // 首回合从未写盘 → 文件不在
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);

    cont.onMessage("retry the work");

    // 零 reopen（不推进世代）：从未开跑无世代可推进
    expect(calls.reopened).toEqual([]);
    expect(record.reopenGeneration).toBeUndefined();
    expect(record.status).toBe("running");
    expect(calls.revived).toEqual([record.id]);
    await vi.waitFor(() => expect(calls.dispatched.length).toBe(1), { interval: 1 });
    // 全新 session 派发（resume:undefined），无 reopen 摘要前缀（用户消息原样）
    expect(calls.dispatched[0]!.resume).toBeUndefined();
    expect(calls.dispatched[0]!.task).toBe("retry the work");
  });

  it("[U3] zcode 锚库派生视图不可解析（dbPath 不存在）→ 不降级：零 reopen + 带锚正常派发", async () => {
    // app-server 对 session 元数据行的入库写入滞后于 session/create 应答（分钟级窗 +
    // 部分行永不入库）——dbPath 不存在即滞后窗形态。锚活性由引擎真实 resume 结果
    // 承担（失败时引擎注入锚失效声明段），宿主侧不得按库派生视图误降级 reopen。
    const dbPath = path.join(fixtureDir, "lagging-window", "db.sqlite");
    const record = makeRecord({
      id: "sa-zcode-anchor-unresolved",
      engine: "zcode",
      sessionFile: undefined,
      engineHandle: { sessionRef: { sessionId: "sess_x", dbPath } },
    });
    record.status = "idle";
    record.closedReason = "disconnected";
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);

    cont.onMessage("continue the work");

    // 零 reopen：zcode 锚不进 markReopened 降级（世代不推进）
    expect(calls.reopened).toEqual([]);
    expect(record.reopenGeneration).toBeUndefined();
    expect(record.status).toBe("running");
    expect(calls.revived).toEqual([record.id]);
    // 续聊回合正常派发：resume 锚携带（zcode cold 形态——引擎侧据此 resume 读历史）
    await vi.waitFor(() => expect(calls.dispatched.length).toBe(1), { interval: 1 });
    expect(calls.dispatched[0]!.resume).toEqual({
      sessionRef: { sessionId: "sess_x", dbPath },
    });
    // 无 reopen 摘要前缀（用户消息原样派发）
    expect(calls.dispatched[0]!.task).toBe("continue the work");
  });
});

describe("ConversationContinuation — 队列端口缺席的忙时回落（[subagent-message-steer] 后 v13.1 D1 忙拒 = npm 裸消费方回退形态）", () => {
  it("回合在途 message → 显式忙时拒绝（不 abort 在途执行、不派发、不静默丢弃）", async () => {
    const record = makeRecord({});
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);
    cont.startFirstTurn({ task: "round 1", slug: "cont" });
    await vi.waitFor(() => expect(calls.dispatched.length).toBe(1), { interval: 1 });
    const round1Signal = calls.dispatched[0]!.signal;

    // v13.1 D1：忙时拒绝（设计「均不打断在跑执行」+ pi steer 对本通道 unsupported；
    // 队列已删，无第二去处——拒绝即反馈，父 agent 等本回合落定后重发）。
    expect(() => cont.onMessage("interrupt: change angle")).toThrow(/busy with an in-flight execution/);
    expect(round1Signal.aborted).toBe(false); // 不打断在跑执行
    expect(record.status).toBe("running");
    expect(calls.dispatched.length).toBe(1); // 单飞：无二次派发
    expect(cont.hasActiveTurn).toBe(true); // 在途回合保持
  });

  it("拒绝不产生任何状态副作用：record 字段与在途回合标识不变", async () => {
    const record = makeRecord({});
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);
    cont.startFirstTurn({ task: "round 1", slug: "cont" });
    await vi.waitFor(() => expect(calls.dispatched.length).toBe(1), { interval: 1 });
    const snapshot = {
      status: record.status,
      turn: record.turnIndex,
      stopReason: record.stopReason,
      endedAt: record.endedAt,
    };

    expect(() => cont.onMessage("msg")).toThrow();
    expect({
      status: record.status,
      turn: record.turnIndex,
      stopReason: record.stopReason,
      endedAt: record.endedAt,
    }).toEqual(snapshot);
    expect(cont.hasActiveTurn).toBe(true);
  });

  it("record 终态化后 onRunSettled → 整体 early-return：不簿记、不通知（close 抢先）", async () => {
    const record = makeRecord({});
    record.status = "idle";
    record.closedReason = "user-close";
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);

    // 成功形态应答（close 抢先后的迟到应答）
    cont.onRunSettled(makeOutcome({ content: "late" }));
    expect(calls.finalized.length).toBe(0);
    expect(calls.routed.length).toBe(0);
    expect(calls.notified.length).toBe(0);

    // 失败形态应答（迟到）同样 early-return
    cont.onRunSettled(makeOutcome({ content: "", error: "late failure" }));
    expect(calls.finalized.length).toBe(0);
    expect(calls.notified.length).toBe(0);
  });

  it("abortActiveRound → abort 在途回合 + 废弃回合身份（终态化归编排方；无队列可清）", async () => {
    const record = makeRecord({});
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);
    cont.startFirstTurn({ task: "round 1", slug: "cont" });
    await vi.waitFor(() => expect(calls.dispatched.length).toBe(1), { interval: 1 });
    const signal = calls.dispatched[0]!.signal;

    cont.abortActiveTurn();

    expect(signal.aborted).toBe(true);
    expect(cont.hasActiveTurn).toBe(false);
    expect(record.status).toBe("running"); // 终态化归编排方调用
  });
});

describe("ConversationContinuation — [S1 P1] cancel 废弃回合身份 + 迟到回合应答丢弃（回合身份校验）", () => {
  it("cancel（abortActiveRound）废弃回合身份：hasActiveRound=false，后续 message 直接派发新回合", async () => {
    const record = makeRecord({});
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);
    cont.startFirstTurn({ task: "round 1", slug: "cont" });
    await vi.waitFor(() => expect(calls.dispatched.length).toBe(1), { interval: 1 });
    expect(cont.hasActiveTurn).toBe(true);

    // cancel 编排（subagent-lifecycle cancelBackground 的 Continuation 面）：abort 回合 +
    // 回合身份废弃；record settle 为 idle 由调用方承接（此处最小模拟）。
    cont.abortActiveTurn();
    expect(cont.hasActiveTurn).toBe(false);
    record.status = "idle";

    // 旧回合 run 仍在途（未模拟收敛）——message revive 不入队、直接派发新回合
    //（修复前：activeRunId 残留 → 走 D2 打断分支入队，被死回合拖到引擎收敛才 drain）。
    cont.onMessage("after cancel");
    await vi.waitFor(() => expect(calls.dispatched.length).toBe(2), { interval: 1 });
    expect(calls.dispatched[1]!.task).toBe("after cancel");
  });

  it("被取消回合迟到失败/成功应答 → 整体丢弃：零簿记、零通知、不误清新回合在途标记、warn 含双方 runId", async () => {
    const record = makeRecord({ id: "sa-stale-drop" });
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);
    cont.startFirstTurn({ task: "round 1", slug: "cont" });
    await vi.waitFor(() => expect(calls.dispatched.length).toBe(1), { interval: 1 });
    const staleHandlers = calls.dispatched[0]!.handlers;

    // cancel → revive → 新回合已占位（旧回合 run 应答仍未到达——pi 停回合收敛可达 15s）
    cont.abortActiveTurn();
    record.status = "idle";
    cont.onMessage("after cancel");
    await vi.waitFor(() => expect(calls.dispatched.length).toBe(2), { interval: 1 });
    expect(cont.hasActiveTurn).toBe(true); // 新回合在途

    // 旧回合迟到应答（失败形态 = cancel 合成 abortedRunOutcome；成功形态双保险同断）
    staleHandlers.onRejected(new Error("engine_run_failed: run aborted before terminal answer"));
    staleHandlers.onSettled(makeOutcome({ content: "late stale content" }));

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls.finalized.length).toBe(0); // 无簿记（round 不多跳 +1）
    expect(calls.notified.length).toBe(0); // 无失败通知（防双通知 id:N/id:N+1）
    expect(calls.routed.length).toBe(0); // 无成功回注（防旧正文冒充）
    expect(record.turnIndex).toBe(0); // 无簿记 → round 不跳（createSubagentState 初值 0，迟到回合不给 roundNo 位多跳 +1）
    expect(calls.dispatched.length).toBe(2); // 无 drain 派发（迟到应答不带队列语义）
    expect(cont.hasActiveTurn).toBe(true); // 新回合在途标记不被误清
    // warn 留痕：含 record id 与双方 runId（派发序号形态——旧 #r1 vs 新 #r2）
    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.stringContaining("stale round outcome dropped for sa-stale-drop"),
    );
    expect(loggerMock.warn).toHaveBeenCalledWith(expect.stringContaining("#r1"));
    expect(loggerMock.warn).toHaveBeenCalledWith(expect.stringContaining("#r2"));
  });

  it("在途回合 message = 忙时拒绝（不产生迟到应答路径）；该回合应答按回合身份正常收敛", async () => {
    const record = makeRecord({});
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);
    cont.startFirstTurn({ task: "round 1", slug: "cont" });
    await vi.waitFor(() => expect(calls.dispatched.length).toBe(1), { interval: 1 });
    // v13.1 D1：在途执行 = 忙时拒绝（不 abort、不入队）
    expect(() => cont.onMessage("queued msg")).toThrow(/busy with an in-flight execution/);

    // 该回合收敛应答经 handlers 闭包到达（activeRunId 未变）→ 校验放行 → 正常失败簿记
    calls.dispatched[0]!.handlers.onSettled(
      makeOutcome({ content: "", error: "engine_run_failed: run aborted" }),
    );

    await vi.waitFor(() => expect(calls.finalized.length).toBe(1), { interval: 1 });
    expect(calls.finalized).toEqual([
      { subagentId: record.id, outcome: { kind: "failed", reason: "engine_run_failed: run aborted" } },
    ]);
    // 无后续派发（队列语义已删）
    expect(calls.dispatched.length).toBe(1);
  });
});

describe("ConversationContinuation — 回合末分流（D7）与通知侧", () => {
  it("成功回合：settleTurnToIdle(success) → notifyGate 门 → route（route 晚于簿记——order 断言）", async () => {
    const record = makeRecord({});
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);

    cont.onRunSettled(makeOutcome({ content: "round text" }));

    await vi.waitFor(() => expect(calls.routed.length).toBe(1), { interval: 1 });
    expect(calls.finalized).toEqual([{ subagentId: record.id, outcome: { kind: "success", content: "round text" } }]);
    const finalizeIdx = calls.order.indexOf("finalize:success");
    const routeIdx = calls.order.indexOf(`route:${record.id}`);
    expect(finalizeIdx).toBeGreaterThanOrEqual(0);
    expect(routeIdx).toBeGreaterThan(finalizeIdx); // route 晚于回合结束记录
    expect(calls.notified.length).toBe(0); // 成功通知经 route（record.result 权威），非独立载荷
  });

  it("失败回合：lastError 簿记（failed outcome）+ 回合应答通道失败通知（五分支载体，不经 route）+ round 同样 +1（dedup 分离）", async () => {
    const record = makeRecord({ id: "sa-fail", turnIndex: 1 });
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);

    cont.onRunSettled(makeOutcome({ content: "", error: "engine_crashed: child died" }));

    await vi.waitFor(() => expect(calls.notified.length).toBe(1), { interval: 1 });
    // 失败通知：回合应答载体（[subagent-observability §3.3.7①] status:"running" +
    // lastRound 事实字段 → buildRoundReplyContent 五分支判定）；本用例合成 outcome
    // 无分类事实 → 走 ③' 迁移期回落（error 字段判失败形态），不落 ⑤ completed。
    const notify = calls.notified[0]!;
    expect(notify.status).toBe("running");
    expect(notify.error).toContain("round did not complete: engine_crashed: child died");
    // error 字段 = 失败摘要原文（不嵌恢复指引）——恢复指引由 notifier 五分支正文尾部
    // 单点承载，error 再嵌即成双段指引（双拼防线锚）。
    expect(notify.error).not.toContain("Recovery:");
    expect(notify.error).not.toContain("action:'message'");
    // dedup key = record:round：round 已随簿记 +1 → 失败通知与上一回合成功通知 key 分离
    expect(record.turnIndex).toBe(2);
    expect(notify.turn).toBe(2);
    // 不经 route(record)——其正文恒读 record.result = 前值，直接复用会以旧正文冒充失败通知
    expect(calls.routed.length).toBe(0);
    expect(calls.finalized[0]!.outcome).toEqual({ kind: "failed", reason: "engine_crashed: child died" });
  });

  it("回合落定事实透传（§3.3.1/§3.3.3 settle 调用点）：接管三态 / usage 快照 / 观察性事实随回合结束载荷下传（success/failed 两分支）", async () => {
    // success 分支：被接管回合（promptDisposition=handled）——finalizeRoundOutcome 载荷
    // 携带接管三态 + usage 快照（AgentUsageTotal 词形，total 派生四项和）+ 观察性事实；
    // settleTurn 的 handled 分支（stopReason 不写 + 结清 no_result）由此载荷可达。
    const record = makeRecord({});
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);
    cont.onRunSettled(makeOutcome({
      content: "",
      promptDisposition: "handled",
      usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 4, turns: 0 },
      observations: ["structured output was not invoked"],
    }));
    await vi.waitFor(() => expect(calls.routed.length).toBe(1), { interval: 1 });
    expect(calls.finalized[0]!.outcome).toEqual({
      kind: "success",
      content: "",
      promptDisposition: "handled",
      usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, total: 4 },
      observations: ["structured output was not invoked"],
    });

    // failed 分支：事实字段同点下传（failure 分类 + usage + observations）。
    const failRecord = makeRecord({ id: "sa-facts-fail" });
    const fail = makeHost(failRecord);
    const failCont = new ConversationContinuation(failRecord, fail.host);
    failCont.onRunSettled(makeOutcome({
      content: "",
      error: "engine_boom",
      failure: { class: "provider", kind: "rate_limited", retryable: "conditional", raw: "429" },
      usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 7, turns: 1 },
      observations: ["delivery predicate not satisfied"],
    }));
    await vi.waitFor(() => expect(fail.calls.notified.length).toBe(1), { interval: 1 });
    expect(fail.calls.finalized[0]!.outcome).toEqual({
      kind: "failed",
      reason: "engine_boom",
      failure: { class: "provider", kind: "rate_limited", retryable: "conditional", raw: "429" },
      usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, total: 7 },
      observations: ["delivery predicate not satisfied"],
    });
  });

  it("[U5] 成功分支：编排性关闭（settle idle + 放弃回合标记）后迟到应答被入口 status 检查拦截（不 route）", async () => {
    const record = makeRecord({});
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);
    // [U5] 编排性关闭形态（disposeAllRecords：settle interrupted-by-parent 翻 idle +
    // 在途回合置放弃回合标记）——迟到的在途回合应答在 onRunSettled 入口被 status 检查拦截
    //（迟到簿记若发生会污染 dispose 的 settle 簿记——round 多跳/result 覆盖，整个
    // 丢弃才是正确语义）。[u-arch] gate ① 静默删除后「dispose 后迟到应答不注入」由
    // 三层承接：status 检查（本用例达点）+ 回合身份检查（dispose 的 abortActiveRound
    // 废弃回合身份）+ notifyId 记录集去重；gate ② 标记的命中形态见下方 cancel 防双发用例。
    record.status = "idle";
    record.stopReason = "interrupted-by-parent";
    record.lastAbandonedTurn = { reopenGeneration: 0, turn: 0 };

    cont.onRunSettled(makeOutcome({ content: "late round" }));

    expect(calls.finalized.length).toBe(0); // 检查拦截——迟到簿记不发生
    expect(calls.routed.length).toBe(0); // 不注入可能已切换的 session
  });

  it("[U5] 失败分支 notifyGate 门：cancel 中断回合放弃标记命中不双发（防双发）", async () => {
    const record = makeRecord({});
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);
    // [U5] cancelBackground 已先行（settle interrupted + 放弃回合标记 {epoch 0, round 1}
    // ——失败 settle 的 round 推进（=1）不越过标记回合）→ 迟到失败事件经 gate 标记命中
    // 丢弃（防双发）。
    record.lastAbandonedTurn = { reopenGeneration: 0, turn: 1 };

    cont.onRunSettled(makeOutcome({ content: "", error: "aborted" }));

    await vi.waitFor(() => expect(calls.finalized.length).toBe(1), { interval: 1 });
    expect(calls.notified.length).toBe(0); // gate 阻断——防双发
  });

  it("[U5] 失败分支：编排性关闭（parent-fork）后迟到事件被入口 status 检查拦截（防僵尸回执）", async () => {
    const record = makeRecord({});
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);
    // [U5] disposeAllRecords(parent-fork) 编排性关闭形态（settle interrupted-by-parent
    // 翻 idle + 放弃回合标记）——迟到失败事件在 onRunSettled 入口被 status 检查拦截
    //（v4 A-6 僵尸回执防御的承接面；[u-arch] gate ①删除后防线 = status 检查 +
    // 回合身份检查 + notifyId 记录集）。
    record.status = "idle";
    record.stopReason = "interrupted-by-parent";
    record.lastAbandonedTurn = { reopenGeneration: 0, turn: 0 };

    cont.onRunSettled(makeOutcome({ content: "", error: "boom" }));

    expect(calls.finalized.length).toBe(0);
    expect(calls.notified.length).toBe(0);
    expect(calls.routed.length).toBe(0);
  });

  it("成功分支不写 roundBaseTurnIndex（base 死记录退役——负向断言）", async () => {
    const record = makeRecord({ turnCount: 5 });
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);

    cont.onRunSettled(makeOutcome({ content: "round text" }));

    await vi.waitFor(() => expect(calls.routed.length).toBe(1), { interval: 1 });
    // [H1 U6] base 死记录（roundBaseTurnIndex）已随字段退役——负向断言锚点改为
    // turns 记录不触碰（round 推进不携带 base 副作用）。
    expect(record.turnCount).toBe(5);
  });

  it("stale-child 兜底先于派发（红线②——killStaleChild 在 dispatch 之前的 order 断言）", async () => {
    const record = makeRecord({});
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);

    cont.onMessage("next round");

    await vi.waitFor(() => expect(calls.dispatched.length).toBe(1), { interval: 1 });
    expect(calls.killStale).toEqual([record.id]);
    expect(calls.order.indexOf(`killStale:${record.id}`)).toBeLessThan(
      calls.order.indexOf(`dispatch:${record.id}`),
    );
  });

  it("派发前回合开始簿记（[U2b/D2] 收敛 store.startTurn——host 委托达点先于 dispatch）", async () => {
    const record = makeRecord({ turnIndex: 1 });
    record.result = "上一回合增量";
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);

    cont.onMessage("next");

    await vi.waitFor(() => expect(calls.dispatched.length).toBe(1), { interval: 1 });
    // 回合开始簿记经 host.startTurn 委托 store 原语（status=running + result
    // 清除 + 迁移上报一体——原三行现场写消灭）；record 实际清除语义由
    // 真实 store 链在集成测试侧验证。委托先于 dispatch（spinner 恢复时序锚点）。
    expect(calls.turnStarts).toEqual([record.id]);
    expect(calls.order.indexOf(`roundStart:${record.id}`)).toBeLessThan(
      calls.order.indexOf(`dispatch:${record.id}`),
    );
  });

});

// ============================================================
// SubagentService 集成测试侧（fake engine 协议替身）
// ============================================================

interface ServiceInternals { // oe-exempt:20261027:test:测试夹具接口（合并产物内多节共用的 mock 形状契约）
  store: SubagentStore;
}

function makeService(): {
  agentDir: string;
  service: SubagentService;
  store: SubagentStore;
  pi: PiMock;
  fake: FakePiEnginePort;
} {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "cont-integration-"));
  // 运行日志/records 落盘隔离（同 live-usage describe 先例——测试红线：不触真实数据
  // 目录）。initSession 的通知对账会补投 records 树内的收尾 idle record，数据目录
  // 跨用例共享时前一用例的 record 会被补投进本用例的 pi 计数（对账判据覆盖回合结束
  // 收尾形态后暴露的隔离未结清债权）。
  process.env.TAIJI_AGENT_DATA_DIR = path.join(agentDir, "engine-data");
  clearEngines();
  const fake = registerFakePiEngine();
  const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
  // execute() 路径的 pi 链三层解析需要 registry（首回合派发用例消费）
  modelService.initModel({
    modelRegistry: emptyRegistry(),
    sessionId: "root-session",
    ctxModel: { id: "m", name: "M", provider: "prov", reasoning: false },
  });
  const service = new SubagentService({ cwd: agentDir, modelService });
  const pi = makePi();
  service.initSession({ pi, sessionId: "root-session" });
  const store = (service as unknown as ServiceInternals).store;
  return { agentDir, service, store, pi, fake };
}

/** chatMode 续聊 record（首回合已完成，等待续聊）。 */
function makeChatRecord(id: string, agentDir: string): SubagentState {
  const record = createSubagentState(id, {
    agent: "general-purpose",
    model: "prov/model-1",
    thinkingLevel: "low",
    task: "initial task",
    slug: "cont",
    startedAt: 1000,
    mainSessionId: "root-session",
    controller: new AbortController(),
  });
  record.status = "running";
  record.turnIndex = 1;
  record.sessionFile = path.join(agentDir, `${id}-session.jsonl`);
  fs.writeFileSync(record.sessionFile, "{}\n", "utf-8");
  return record;
}

describe("集成：chat 回合末分流（D7）——成功回合 / 失败回合 / 空正文兜底", () => {
  let agentDir: string;
  let service: SubagentService;
  let store: SubagentStore;
  let pi: PiMock;
  let fake: FakePiEnginePort;

  beforeEach(() => {
    vi.restoreAllMocks();
    killChildSpy.mockClear();
    ({ agentDir, service, store, pi, fake } = makeService());
  });

  afterEach(() => {
    service.dispose();
    clearEngines();
    _resetCoreSpawnedChildrenMirrorForTest();
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("成功回合：round+1 + result = 本回合 content + 完成通知晚于簿记（次序断言）+ record 落 idle（[two-state-convergence U4] 翻边）", async () => {
    const record = makeChatRecord("sa-round-ok", agentDir);
    await store.register(record);
    const routeOrder: string[] = [];
    // [collect 退役] 原 collectCoordinator.route 观察点收敛为 notifyHost.notifyComplete
    //（成功回合完成通知直通路径）。
    const host = (service as unknown as {
      notifyHost: { notifyComplete(r: SubagentState): void };
    }).notifyHost;
    const storeSpy = vi.spyOn(store, "reportSessionTransition");
    const original = host.notifyComplete.bind(host);
    Object.assign(host, {
      notifyComplete: (r: SubagentState) => {
        routeOrder.push(`route:round=${r.turnIndex}`);
        original(r);
      },
    });

    await service.chatActions.deliverChatMessage(record, "round two");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
    fake.runs[0]!.settle({ content: "round two reply" });

    await vi.waitFor(() => expect(record.turnIndex).toBe(2), { interval: 1 });
    // [two-state-convergence U4/D3] 回合结束翻边 idle。
    expect(record.status).toBe("idle");
    expect(record.result).toBe("round two reply");
    // route 晚于回合结束记录（簿记 = reportSessionTransition 携带新 round；route 观察到 round=2）
    expect(storeSpy).toHaveBeenCalled();
    expect(routeOrder).toEqual(["route:round=2"]);
  });

  it("空 content 成功回合 → result 原样空串（[subagent-observability §3.3.3 空正文语义]——无文本输出非异常，占位制造退役），lastError 不混入正文（D7 ⑤）", async () => {
    const record = makeChatRecord("sa-round-empty", agentDir);
    record.lastError = "stale engine_crashed: previous failure";
    await store.register(record);

    await service.chatActions.deliverChatMessage(record, "again");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
    fake.runs[0]!.settle({ content: "" });

    await vi.waitFor(() => expect(record.turnIndex).toBe(2), { interval: 1 });
    expect(record.result).toBe("");
    expect(record.result).not.toContain("stale engine_crashed");
  });

  it("[U2b 修复回合/D2] 回合开始 startTurn 接线（真实 store 链）：派发即清上一回合 result，回合结束 round 累加链不断", async () => {
    const record = makeChatRecord("sa-round-start", agentDir);
    record.result = "round 1 text";
    await store.register(record);

    await service.chatActions.deliverChatMessage(record, "round two");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
    // 回合在途：回合开始簿记（store.startTurn）已清执行态信号——isStreaming 公式
    //（result undefined 才显示 streaming）经收敛原语达成，status 重申 running。
    expect(record.result).toBeUndefined();
    expect(record.status).toBe("running");
    // 回合结束链不断：settleTurn round+1 + 新一回合 result 写入（round 累加链回归锚）
    fake.runs[0]!.settle({ content: "round two reply" });
    await vi.waitFor(() => expect(record.turnIndex).toBe(2), { interval: 1 });
    expect(record.result).toBe("round two reply");
    // [two-state-convergence U4/D3] 回合结束翻边：idle。
    expect(record.status).toBe("idle");
  });

  it("失败回合：round 同样 +1 + result = 前值 ?? 失败摘要 + lastError 写入 + 失败通知单发（正文带失败摘要与恢复指引）", async () => {
    const record = makeChatRecord("sa-round-fail", agentDir);
    record.result = "first round output"; // 前值（有最后成功正文则保留）
    await store.register(record);

    await service.chatActions.deliverChatMessage(record, "round two");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
    fake.runs[0]!.settle({ content: "", error: "engine_round_crashed: child died", exitCode: null });

    await vi.waitFor(() => expect(record.turnIndex).toBe(2), { interval: 1 });
    // D7 失败回合写入规则：result = 前值 ?? 失败摘要。Continuation 主链回合开始已清
    // result（[U2b/D2] startTurn 收敛——isStreaming 语义），前值分支
    // 不可达 → 失败摘要；lastError 写失败原因
    expect(record.result).toBe("round did not complete: engine_round_crashed: child died");
    expect(record.lastError).toBe("engine_round_crashed: child died");
    // [two-state-convergence U4/D3] 失败回合同样翻 idle（万物可续）。
    expect(record.status).toBe("idle");
    // 失败通知：独立载荷（正文 = 失败摘要 + 恢复指引），dedup key = id:2
    await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(1), { interval: 1 });
    const calls = pi.sendMessage.mock.calls;
    const content = calls[0]?.[0]?.content ?? "";
    expect(content).toContain("failed");
    expect(content).toContain("round did not complete: engine_round_crashed: child died");
    expect(content).toContain("Recovery");
    const details = calls[0]?.[0]?.details as { notifyId?: string } | undefined;
    expect(details?.notifyId).toBe(`${record.id}:2`);
    // 失败通知不经 route(record)——route 零调用（防旧正文冒充失败通知）。
    // [H1 U6] roundBaseTurnIndex 负向断言随 base 死记录字段退役删除。
  });

  it("首回合失败（无前值）→ result = 失败摘要（非 undefined——renderer hasRunning 判据保持）", async () => {
    const handle = await service.execute({ task: "first round", slug: "t" });
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
    fake.runs[0]!.fail(new Error("spawn prepare failed: model not available"));

    const record = store.getMutable(handle.subagentId);
    await vi.waitFor(() => expect(record?.status).toBe("idle"), { interval: 1 });
    // [two-state-convergence U4/D3] 失败回合翻 idle。
    expect(record?.result).toBe("round did not complete: spawn prepare failed: model not available");
    expect(record?.result).toBeDefined();
    // 失败通知单发
    await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(1), { interval: 1 });
  });
});

describe("集成：v13.1 D1 close 四行分流（忙时拒绝 / force abort+归档 / 无在途执行立即归档 / pending 上报）", () => {
  let agentDir: string;
  let service: SubagentService;
  let store: SubagentStore;
  let pi: PiMock;
  let fake: FakePiEnginePort;

  beforeEach(() => {
    vi.restoreAllMocks();
    killChildSpy.mockClear();
    ({ agentDir, service, store, pi, fake } = makeService());
  });

  afterEach(() => {
    service.dispose();
    clearEngines();
    _resetCoreSpawnedChildrenMirrorForTest();
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("D1b：在途执行 close(force:false) → 忙时拒绝（不打断、不归档、零副作用）", async () => {
    const record = makeChatRecord("sa-close-mid", agentDir);
    await store.register(record);
    await service.chatActions.deliverChatMessage(record, "long round");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
    const signal = fake.runs[0]!.ctx.signal!;

    const outcome = await service["closeSubagent"](record, false);

    expect(outcome).toEqual({
      closed: false,
      running: true,
      hint: "wait for execution to settle, or force:true",
    });
    // 零副作用：不打断在跑执行、不归档、record 仍 running 且不在途标记未被清
    expect(signal.aborted).toBe(false);
    expect(record.status).toBe("running");
    expect(record.stopReason).toBeUndefined();
    expect(record.endedAt).toBeUndefined();
    // 归档判定（真实信号）：record 仍在 store 的 running 集合内（settleOut 未执行）
    expect(store.listRunningMutable().some((r) => r.id === record.id)).toBe(true);
    // 在途执行保持可收敛（未被打断）
    fake.runs[0]!.settle({ content: "round done" });
    await vi.waitFor(() => expect(record.status).toBe("idle"), { interval: 1 });
  });

  it("D1a：force:true → abort 当前执行 + 归档 + 回 {closed:true, pending:N}（promise 不取消）", async () => {
    const record = makeChatRecord("sa-close-force", agentDir);
    await store.register(record);
    await service.chatActions.deliverChatMessage(record, "long round");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
    const signal = fake.runs[0]!.ctx.signal!;

    const outcome = await service["closeSubagent"](record, true);

    // abort 当前执行（in-flight round 的回合级 signal 被 abort）
    expect(signal.aborted).toBe(true);
    // 归档 = settleOut（intent archived + `.alive` release）；record 留内存 idle
    expect(outcome).toEqual({ closed: true });
    expect(record.status).toBe("idle");
    expect(store.listRunningMutable().some((r) => r.id === record.id)).toBe(false);
    expect(pi.sendMessage).toHaveBeenCalled(); // 「已收起」提示（归档提示载体）
    // 迟到回合应答不再归档/不通知（回合身份已废弃的迟到丢弃链见 S1 P1 组）
    fake.runs[0]!.settle({ content: "late partial" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(record.status).toBe("idle");
  });

  it("D1c：running 但无在途执行 → 立即归档（不等下一个未来回合结束）", async () => {
    const record = makeChatRecord("sa-close-noround", agentDir);
    // running 但 Continuation 无在途回合（出生/翻边窗口形态）——直接 register 不派发
    await store.register(record);
    expect(record.status).toBe("running");

    const outcome = await service["closeSubagent"](record, false);

    expect(outcome).toEqual({ closed: true });
    // 归档判据 = 归档点补发注销（pending:unregister，reason=completed）——settleOut
    // 不改 status（running + intent=archived 是归档态）；「已收起」提示对 running record
    // 被 toNotifyRecord 的在跑抑制跳过（既有语义，非本用例断言面））
    expect(pi.events.emit).toHaveBeenCalledWith(
      "pending:unregister",
      expect.objectContaining({ id: record.id, reason: "completed" }),
    );
    expect(record.lastAbandonedTurn).toBeUndefined(); // 未 abort（无在途执行）
    expect(fake.runs.length).toBe(0); // 未派发任何执行
  });

  it("D1a 附：宿主注入承诺集计数时回执携带 pending:N（不自动取消承诺）", async () => {
    const record = makeChatRecord("sa-close-pending", agentDir);
    // [AB-01] 计数键 = 目标会话 id（record.sessionFile 派生）：pi 会话文件名
    // `<时间戳>_<sessionId>.jsonl` 形态（sessionIdOfPiSessionFile 解析锚）。
    record.sessionFile = path.join(agentDir, "2026-12-10T00-00-00-000Z_sess-count-1.jsonl");
    fs.writeFileSync(record.sessionFile, "{}\n", "utf-8");
    await store.register(record);
    const counting = new SubagentService({
      cwd: agentDir,
      modelService: (service as unknown as { modelService: ModelConfigService }).modelService,
      countUnsettledDeliveries: (sessionId) => (sessionId === "sess-count-1" ? 1 : 0),
    });
    counting.initSession({ pi, sessionId: "root-session" });
    const countingStore = (counting as unknown as ServiceInternals).store;
    await countingStore.register(record);
    try {
      const outcome = await counting["closeSubagent"](record, false);
      expect(outcome).toEqual({ closed: true, pending: 1 });
    } finally {
      counting.dispose();
    }
  });

  it("D1a 附（AB-01）：计数键 = 目标会话 id，无 sessionFile 省略 pending（不回落 record.id）", async () => {
    const record = makeChatRecord("sa-close-nokey", agentDir);
    record.sessionFile = undefined; // zcode record / pi spawn 窗形态：无会话文件锚
    await store.register(record);
    const consulted: string[] = [];
    const counting = new SubagentService({
      cwd: agentDir,
      modelService: (service as unknown as { modelService: ModelConfigService }).modelService,
      countUnsettledDeliveries: (sessionId) => {
        consulted.push(sessionId);
        return 1;
      },
    });
    counting.initSession({ pi, sessionId: "root-session" });
    const countingStore = (counting as unknown as ServiceInternals).store;
    await countingStore.register(record);
    try {
      const outcome = await counting["closeSubagent"](record, false);
      // 无 sessionFile = pending 不可知 → 回执省略 pending（未知不虚构 0），
      // 且不得以 record.id 回落查询（回落即重犯键空间错位，AB-01 原缺陷形态）。
      expect(outcome).toEqual({ closed: true });
      expect(consulted).toEqual([]);
    } finally {
      counting.dispose();
    }
  });

  it("归档后 message 寻回：revive 派发新回合（close 不终态化）", async () => {
    const record = makeChatRecord("sa-close-revive", agentDir);
    await store.register(record);
    await service["closeSubagent"](record, true);
    expect(record.status).toBe("idle");

    await service.chatActions.deliverChatMessage(record, "after close");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
    expect(record.status).toBe("running");
  });
});

describe("集成：[S1 P1] cancel 后续聊——被取消回合迟到 run 应答丢弃（不串回合/不双通知/不覆盖新回合正文）", () => {
  let agentDir: string;
  let service: SubagentService;
  let store: SubagentStore;
  let pi: PiMock;
  let fake: FakePiEnginePort;

  beforeEach(() => {
    vi.restoreAllMocks();
    killChildSpy.mockClear();
    ({ agentDir, service, store, pi, fake } = makeService());
  });

  afterEach(() => {
    service.dispose();
    clearEngines();
    _resetCoreSpawnedChildrenMirrorForTest();
    fs.rmSync(agentDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    });
  });

  it("round 2 在途 cancel → message revive 派发新回合 → 旧回合迟到 abort 失败应答零副作用 → 新回合成功不被覆盖", async () => {
    const record = makeChatRecord("sa-s1-late", agentDir);
    await store.register(record);

    // round 2 在途（续聊回合）
    await service.chatActions.deliverChatMessage(record, "long round");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });

    // cancel（真链 cancelBackground：abort + kill 镜像 + settle idle/interrupted +
    // 放弃回合标记 + Continuation 回合身份废弃）
    expect(service.cancel(record.id)).toBe(true);
    expect(record.status).toBe("idle");
    expect(record.stopReason).toBe("interrupted");

    // S1 续聊：message revive——新回合直接派发（旧回合 run 仍挂在 fake 上未收敛）
    await service.chatActions.deliverChatMessage(record, "resume after cancel");
    await vi.waitFor(() => expect(fake.runs.length).toBe(2), { interval: 1 });
    expect(record.status).toBe("running");

    // 旧回合（round 2）迟到失败应答：cancel 合成 abortedRunOutcome 的 reject 形态，
    // 到达时 record 已被 revive 翻回 running（status 检查失守）——回合身份校验拦截
    fake.runs[0]!.fail(new Error("engine_run_failed: run sa-s1-late aborted before terminal answer"));
    await new Promise((resolve) => setTimeout(resolve, 30));

    // 迟到零副作用：无失败簿记（round 不多跳到 2）、无失败通知、record 不被标 failed
    expect(record.turnIndex).toBe(1);
    // [U6/D4 回合开始清点族扩字段] 在途期上回合停因不可见（revive 格同步清 stopReason——
    // isOccupied 终态判据依赖；显式裁决代价，two-state-convergence §3.1）。
    expect(record.stopReason).toBeUndefined(); // 未被 failed 覆盖
    expect(record.status).toBe("running");
    expect(pi.sendMessage).not.toHaveBeenCalled();

    // 新回合（round 2 位）成功收敛：round 推进到 2 + 新正文 + 成功通知单发（唯一通知）
    fake.runs[1]!.settle({ content: "resume reply" });
    await vi.waitFor(() => expect(record.turnIndex).toBe(2), { interval: 1 });
    expect(record.stopReason).toBe("completed");
    expect(record.result).toBe("resume reply");
    // [two-state-convergence U4/D3] 新回合结束翻 idle。
    expect(record.status).toBe("idle");
    await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(1), { interval: 1 });
    const calls = pi.sendMessage.mock.calls;
    expect(calls[0]?.[0]?.details).toMatchObject({ notifyId: "sa-s1-late:2" });
  });
});

describe("集成：one-shot（非 chatMode）settleOneShotTurn 四分支零变化回归（G3）", () => {
  let agentDir: string;
  let service: SubagentService;
  let store: SubagentStore;

  beforeEach(() => {
    ({ agentDir, service, store } = makeService());
  });

  afterEach(() => {
    service.dispose();
    clearEngines();
    _resetCoreSpawnedChildrenMirrorForTest();
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  async function makeOneShotRecord(id: string): Promise<SubagentState>{
    const record = createSubagentState(id, {
      agent: "general-purpose",
      model: "prov/model-1",
      task: "t",
      slug: "oneshot",
      startedAt: 1000,
      mainSessionId: "root-session",
      controller: new AbortController(),
    });
    await store.register(record);
    return record;
  }

  async function settleOneShot(
    record: SubagentState,
    result: { text: string; success: boolean; error?: string },
    aborted: boolean,
  ): Promise<void> {
    // [R4 深绑改写] settleOneShotTurn 本体已迁 RunOrchestration 聚合（顶部
    // D7 origin==="workflow" CAS 抢锁分支原样随迁）——bracket 调用改经聚合实例。
    await (
      service as unknown as {
        runOrchestration: {
          settleOneShotTurn: (
            r: SubagentState,
            result: { text: string; success: boolean; error?: string },
            aborted: boolean,
          ) => Promise<void>;
        };
      }
    ).runOrchestration.settleOneShotTurn(record, result as never, aborted);
  }

  it("分支①：成功（无挂起）→ settleTurnToIdle 落 idle（SP-5——成功回合不终态化；[two-state-convergence U4/D3] 翻边 idle）", async () => {
    const record = await makeOneShotRecord("sa-oneshot-ok");
    await settleOneShot(record, { text: "done text", success: true }, false);
    expect(record.status).toBe("idle");
    expect(record.result).toBe("done text");
    expect(record.closedReason).toBeUndefined();
  });

  it("分支②：成功回合 settle 幂等（重复 settle 不重复簿记——v13.1 D1 后无 closeAfterRound 消费）", async () => {
    const record = await makeOneShotRecord("sa-oneshot-close");
    await settleOneShot(record, { text: "done", success: true }, false);
    expect(record.status).toBe("idle");
    expect(record.result).toBe("done");
    expect(record.closedReason).toBeUndefined();
    // 重复 settle 幂等（record 非 running → CAS 前置直接返回）
    await settleOneShot(record, { text: "done again", success: true }, false);
    expect(record.result).toBe("done");
  });

  it("分支③：失败回合 settle（落 idle 可续聊；v13.1 D1 后无 closeAfterRound 消费）", async () => {
    const record = await makeOneShotRecord("sa-oneshot-fail-close");
    await settleOneShot(record, { text: "", success: false, error: "boom" }, false);
    expect(record.status).toBe("idle");
    expect(record.lastError).toBe("boom");
    expect(record.closedReason).toBeUndefined();
  });

  it("分支④：失败（无挂起）→ settle failed 不终态化（[U5] 万物可续——失败回合可续聊；[two-state-convergence U4] 落 idle）", async () => {
    const record = await makeOneShotRecord("sa-oneshot-fail");
    await settleOneShot(record, { text: "", success: false, error: "boom" }, false);
    expect(record.status).toBe("idle");
    expect(record.closedReason).toBeUndefined();
    expect(record.lastError).toBe("boom");
  });

  it("分支⑤：aborted → [U5] cancel 语义 settle interrupted + 放弃回合标记（不终态化）", async () => {
    const record = await makeOneShotRecord("sa-oneshot-abort");
    await settleOneShot(record, { text: "partial", success: true }, true);
    expect(record.status).toBe("idle");
    expect(record.stopReason).toBe("interrupted");
    expect(record.closedReason).toBeUndefined();
    expect(record.lastAbandonedTurn).toEqual({ reopenGeneration: 0, turn: 0 });
  });
});

describe("集成：引擎死亡 → Continuation 单发失败通知（D8 监督豁免维持回归）", () => {
  let agentDir: string;
  let service: SubagentService;
  let store: SubagentStore;
  let pi: PiMock;
  let fake: FakePiEnginePort;

  beforeEach(() => {
    vi.restoreAllMocks();
    killChildSpy.mockClear();
    ({ agentDir, service, store, pi, fake } = makeService());
  });

  afterEach(() => {
    service.dispose();
    clearEngines();
    _resetCoreSpawnedChildrenMirrorForTest();
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("chatMode 回合 run reject（engine_crashed）→ 失败通知单发 + record 落 idle 可续聊", async () => {
    const record = makeChatRecord("sa-engine-death", agentDir);
    await store.register(record);

    await service.chatActions.deliverChatMessage(record, "risky round");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
    fake.runs[0]!.fail(
      Object.assign(new Error("engine process exited unexpectedly: signal SIGKILL"), {
        name: "EngineSdkError",
      }),
    );

    // MF-6：record 回合结束落 idle 可续聊（容器不被销毁——用户再 message 自动 resume；
    // [two-state-convergence U4/D3] 翻边后 idle 即 resumable）
    await vi.waitFor(() => expect(record.status).toBe("idle"), { interval: 1 });
    // 单发：Continuation 失败通知恰一条
    await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(1), { interval: 1 });
    const calls = pi.sendMessage.mock.calls;
    expect(calls[0]?.[0]?.content).toContain("engine process exited unexpectedly");
  });
});

describe("集成：stale-child 派发前兜底（红线②）", () => {
  let agentDir: string;
  let service: SubagentService;
  let store: SubagentStore;
  let pi: PiMock;
  let fake: FakePiEnginePort;

  beforeEach(() => {
    vi.restoreAllMocks();
    killChildSpy.mockClear();
    ({ agentDir, service, store, pi, fake } = makeService());
  });

  afterEach(() => {
    service.dispose();
    clearEngines();
    vi.useRealTimers();
    _resetCoreSpawnedChildrenMirrorForTest();
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("镜像在途子进程活着 → kill 记录 + 协议 cancel + 有界退出窗后派发（无活项 = 直接派发）", async () => {
    const record = makeChatRecord("sa-stale-child", agentDir);
    await store.register(record);
    // 模拟上一轮子进程滞留（引擎存活期状态错配——Continuation 无在途 run 但镜像有活项）
    registerSpawnedChildForRecord(record.id, { pid: 999999, killed: false } as never);

    await service.chatActions.deliverChatMessage(record, "next round");

    // kill 记录（镜像置死——[H1 U6] 协议 cancel 事件随 interact 面退役，真实杀链 =
    // 回合级 abort signal → cancel 事件 + 引擎回合末收割）
    expect(killChildSpy).toHaveBeenCalledWith(record.id, "stale-child guard (dispatch)");
    // 有界退出窗（STALE_CHILD_EXIT_WAIT_MS=300ms）后派发——双写窗收敛
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
    expect(fake.runs[0]!.task.prompt).toBe("next round");
  });

  it("镜像无活项 → 派发不经兜底窗（无 kill、无 cancel）", async () => {
    const record = makeChatRecord("sa-no-stale", agentDir);
    await store.register(record);

    await service.chatActions.deliverChatMessage(record, "next round");

    expect(killChildSpy).not.toHaveBeenCalledWith(record.id, "stale-child guard (dispatch)");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
  });
});

describe("集成：[A5] message 资格引擎轴判定本体直测（engineSupportsConversation——此前仅被 mock；[modeless 波1] 记录级升级门删除）", () => {
  let agentDir: string;
  let service: SubagentService;

  beforeEach(() => {
    ({ agentDir, service } = makeService());
  });

  afterEach(() => {
    service.dispose();
    clearEngines();
    _resetCoreSpawnedChildrenMirrorForTest();
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("registry 注册 engine capabilities.conversation='unsupported' 的 stub → false", () => {
    const fake = registerFakePiEngine();
    const caps = { ...fake.capabilities(), conversation: "unsupported" as const };
    registerEngine("stub-unsupported", () => ({ id: "stub-unsupported", capabilities: () => caps }) as never);

    expect(service.engineSupportsConversation({ engine: "stub-unsupported" })).toBe(false);
  });

  it("引擎未注册 → fail-closed false（catch 分支）；engine 缺省 → 默认引擎（pi conversation=native）放行", () => {
    expect(service.engineSupportsConversation({ engine: "no-such-engine" })).toBe(false);
    expect(service.engineSupportsConversation({})).toBe(true);
  });
});

// ============================================================
// 集成：live usage 喂入（H2 Gate B 修复）——chat 回合 / pi one-shot / 非 pi 引擎
// ============================================================
//
// [H2 Gate B] W3 删 inproc pi 引擎（session-runner.ts agentEvent 出口）时，协议化
// service 侧 chat 回合与 tool one-shot 的 live reducer 喂入（updateFromEvent）一并断链
// ——record.turns/totalTokens 恒 0，而 agent-event-reducer / session-view-service 重放路径
// 保真（live 落后于 replay 的倒挂）。修复 = runWorkflowEngineTask observedEvent 同款
// 喂入恢复（reducer 与重放同源，C5 守护）。本组用例锁三形态：
//   1. chat 回合（kickOffChatRound chatMode 分支）：实时累积 + 回合结束 entry 保真 + 跨回合持续
//      （Continuation 回合之间共用同一 record 实例）+ close 终态 entry 保真；
//   2. pi one-shot（kickOffChatRound 非 chatMode 分支——修复前连 onEvent 都不传）：
//      实时累积 + outcome 写入不重置（completeLegacyClosed 只读不重置契约）；
//   3. 非 pi 引擎（one-shot 派发——修复前事件只喂运行日志）：
//      实时累积 + 终态 entry 保真（非 pi one-shot 一次 run 即终态化）。
// 红锚：任一形态喂入行移除即转红（totalTokens 恒 0）。

/** 非 pi 引擎替身（run 挂起捕获；settle 由用例驱动——observedEvent 喂入用例专用）。 */
class FeedCaptureEngine implements EnginePort {
  readonly id = "zcode";
  readonly runs: Array<{
    ctx: EngineRunContext;
    emitEvent: (event: unknown) => void;
    settle: (content: string) => void;
  }> = [];

  capabilities(): EngineCapabilities {
    return {
      schemaEnforcement: "emulated",
      steer: "unsupported",
      conversation: "unsupported",
      personaInjection: "prompt",
      eventGranularity: "stream",
      sandbox: "none",
      sessionRead: "full",
      resume: "cold",
      interrupt: "kill-only",
      permissionMode: "native",
      maxTurns: false,
    };
  }

  async probe(): Promise<{ ok: true; engineVersion: string; checks: Array<{ name: string; ok: true }> }> {
    return { ok: true, engineVersion: "fake-zcode", checks: [{ name: "bin", ok: true }] };
  }

  run(_task: unknown, ctx: EngineRunContext): Promise<EngineRunResult> {
    return new Promise<EngineRunResult>((resolve) => {
      this.runs.push({
        ctx,
        emitEvent: (event) => ctx.onEvent?.(event as never),
        settle: (content) =>
          resolve({
            handle: {
              data: {
                v: 1,
                engineId: this.id,
                sessionRef: { subagentId: ctx.subagentId },
                adapterVersion: "feed-capture-engine",
              } satisfies EngineHandle["data"],
            },
            outcome: { content, engineId: this.id },
          }),
      });
    });
  }

  async read(): Promise<{ engineId: string; turns: never[]; source: "outcome-only" }> {
    return { engineId: this.id, turns: [], source: "outcome-only" };
  }
}

describe("集成：live usage 喂入（H2 Gate B）——chat 回合 / pi one-shot / 非 pi 引擎", () => {
  let agentDir: string;
  let service: SubagentService;
  let store: SubagentStore;
  let pi: PiMock;
  let fake: FakePiEnginePort;
  let entries: SubagentEntryV2[];
  let prevDataDirEnv: string | undefined;

  beforeEach(() => {
    vi.restoreAllMocks();
    killChildSpy.mockClear();
    prevDataDirEnv = process.env["TAIJI_AGENT_DATA_DIR"];
    // 引擎数据目录隔离（测试红线：不触真实数据目录）
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "cont-usage-feed-"));
    process.env.TAIJI_AGENT_DATA_DIR = path.join(agentDir, "engine-data");
    clearEngines();
    fake = registerFakePiEngine();
    const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
    modelService.initModel({
      modelRegistry: emptyRegistry(),
      sessionId: "root-session",
      ctxModel: { id: "m", name: "M", provider: "prov", reasoning: false },
    });
    service = new SubagentService({ cwd: agentDir, modelService });
    pi = makePi();
    entries = [];
    pi.appendEntry.mockImplementation(
      (customType: string, data: unknown) => {
        if (customType === SUBAGENT_RECORD_CUSTOM_TYPE) entries.push(data as SubagentEntryV2);
      },
    );
    service.initSession({ pi, sessionId: "root-session" });
    store = (service as unknown as ServiceInternals).store;
  });

  afterEach(() => {
    service.dispose();
    clearEngines();
    _resetCoreSpawnedChildrenMirrorForTest();
    if (prevDataDirEnv === undefined) delete process.env["TAIJI_AGENT_DATA_DIR"];
    else process.env["TAIJI_AGENT_DATA_DIR"] = prevDataDirEnv;
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** 本 record 的 entry 序列（appendEntry 捕获派生视图）。 */
  function entriesFor(id: string): SubagentEntryV2[] {
    // id 是 v2 两族（registered / settled）共有字段，无需按 kind 窄化。
    return entries.filter((e) => e.id === id);
  }

  it("chat 回合：message_end(usage) → totalTokens/turnCount 实时累积；回合结束 entry 保真；跨回合持续；close 终态 entry 保真", async () => {
    const record = makeChatRecord("sa-usage-chat", agentDir);
    await store.register(record);

    await service.chatActions.deliverChatMessage(record, "round one");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });

    // 引擎协议事件（pi-subagent-cli spawn-event-translator 的协议产物形态）
    fake.runs[0]!.emitEvent({
      type: "message_end",
      usage: { input: 100, output: 50, cacheRead: 20, cacheWrite: 10, cost: 0.5 },
    });
    fake.runs[0]!.emitEvent({ type: "text_delta", delta: "working" });
    fake.runs[0]!.emitEvent({ type: "turn_end" });
    fake.runs[0]!.emitEvent({ type: "message_end", usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0 } });

    // live record 实时累积（修复前：回合实际消耗 LLM 而 record 恒 0）
    expect(record.totalTokens).toBe(190); // (100+50+20+10) + (7+3)
    expect(record.turnCount).toBe(1);

    // 回合结束 settle → [W1/D3 表行 4] subagent-turn-ended 事件携带非零回合统计快照（chat 域
    // 回合结束不终态——终态 = close；v1 回合结束 entry 过程面已停写）。
    fake.runs[0]!.settle({ content: "round one reply" });
    await vi.waitFor(() => expect(record.turnIndex).toBe(2), { interval: 1 });
    expect(record.totalTokens).toBe(190);
    await vi.waitFor(() => {
      const idleEvents = scanSubagentEventsFor(process.env["TAIJI_AGENT_DATA_DIR"], record.id).filter(
        (e) => e.type === "subagent-turn-ended",
      );
      expect(idleEvents.at(-1)).toMatchObject({ stopReason: "completed", totalTokens: 190 });
    }, { interval: 1 });

    // 跨回合持续：Continuation 回合之间共用同一 record 实例，第二回合继续累积
    await service.chatActions.deliverChatMessage(record, "round two");
    await vi.waitFor(() => expect(fake.runs.length).toBe(2), { interval: 1 });
    fake.runs[1]!.emitEvent({
      type: "message_end",
      usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0 },
    });
    fake.runs[1]!.emitEvent({ type: "turn_end" });
    expect(record.totalTokens).toBe(200);

    // [U5] close 收尾 → 收尾写入运行日志记录 entry totalTokens/turns 保真（list /
    // 重启重建源读到的形态；record 不终态化——settleTurn 落 idle（
    // [two-state-convergence U4/D3] 翻边），entry status 派生视图随之）
    fake.runs[1]!.settle({ content: "round two reply" });
    await vi.waitFor(() => expect(record.turnIndex).toBe(3), { interval: 1 });
    await service["closeSubagent"](record, false);
    // idle record close = 立即收尾写入运行日志记录（同步完成）。[W1/D3] close 收尾（settleOut
    // ——release + manifest 派生视图）不在 D3 事件表（record 未终局，message 可续）：
    // 统计终值的持久化锚 = 第二回合 round-idle 事件（200/2），close 本身零新增事件行。
    const eventsAfterClose = scanSubagentEventsFor(process.env["TAIJI_AGENT_DATA_DIR"], record.id);
    expect(eventsAfterClose.filter((e) => e.type === "subagent-turn-ended").at(-1)).toMatchObject({
      stopReason: "completed",
      totalTokens: 200,
      turns: 2,
    });
    expect(eventsAfterClose.some((e) => e.type === "subagent-settled")).toBe(false);
  });

  it("pi one-shot：message_end(usage) → totalTokens/turnCount 实时累积；outcome 写入不重置", async () => {
    const handle = await service.execute({ task: "oneshot usage", slug: "oneshot-usage" });
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });

    fake.runs[0]!.emitEvent({
      type: "message_end",
      usage: { input: 100, output: 50, cacheRead: 20, cacheWrite: 10, cost: 0.5 },
    });
    fake.runs[0]!.emitEvent({ type: "turn_end" });

    const record = store.getMutable(handle.subagentId);
    expect(record).toBeDefined();
    expect(record!.totalTokens).toBe(180);
    expect(record!.turnCount).toBe(1);

    // settle → outcome 字段写入不重置 turns/totalTokens（completeLegacyClosed 只读契约）
    fake.runs[0]!.settle({ content: "done" });
    await vi.waitFor(() => expect(record!.result).toBe("done"), { interval: 1 });
    expect(record!.totalTokens).toBe(180);
    expect(record!.turnCount).toBe(1);
  });

  it("非 pi 引擎 one-shot：message_end(usage) → totalTokens 实时累积；终态 entry 保真", async () => {
    const zcode = new FeedCaptureEngine();
    registerEngine("zcode", () => zcode);

    const handle = await service.execute({ task: "zcode usage", slug: "zc-usage", engine: "zcode" });
    await vi.waitFor(() => expect(zcode.runs.length).toBe(1), { interval: 1 });

    zcode.runs[0]!.emitEvent({
      type: "message_end",
      usage: { input: 30, output: 12, cacheRead: 0, cacheWrite: 0, cost: 0 },
    });
    const record = store.getMutable(handle.subagentId);
    expect(record).toBeDefined();
    expect(record!.totalTokens).toBe(42); // 修复前：事件只喂运行日志，record 恒 0

    // 非 pi one-shot 一次 run 即回合末收尾（Continuation settleTurn：idle 翻边；
    // [W1/D3 表行 4] round-idle 事件承载统计快照——旧 finalizeEngineOutcome closed/gc
    // 终态化已删，v1 回合结束 entry 过程面停写）。
    zcode.runs[0]!.settle("done");
    await vi.waitFor(() => expect(record!.status).toBe("idle"), { interval: 1 });
    await vi.waitFor(() => {
      expect(
        scanSubagentEventsFor(process.env["TAIJI_AGENT_DATA_DIR"], record!.id).filter((e) => e.type === "subagent-turn-ended").at(-1),
      ).toMatchObject({ stopReason: "completed", totalTokens: 42 });
    }, { interval: 1 });
  });
});

// ============================================================
// [U6 / §3.2.6] zcode record 的 Continuation 续聊派发：resumeAnchor 引擎分派
//（zcode 锚 {sessionId, dbPath} → 引擎侧 resume 读 + 新 session 注入）+ 锚缺失/
// 失效分支。[U3] zcode 锚不进 reopen 降级（库派生预检查退役——见
// conversation-continuation.ts reviveOrThrow 注），失效形态锁定零 reopen 带锚派发。
// fixture：真实 node:sqlite 建 tmp 库（锚可解析形态）。
// ============================================================

describe("ConversationContinuation — [U6] zcode 锚分派与续聊派发", () => {
  let zcodeDir: string;
  let zcodeDb: string;

  beforeEach(() => {
    zcodeDir = fs.mkdtempSync(path.join(os.tmpdir(), "cont-zcode-"));
    zcodeDb = path.join(zcodeDir, "db.sqlite");
  });

  afterEach(() => {
    fs.rmSync(zcodeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** zcode record（sessionFile 恒 undefined；锚 = engineHandle.sessionRef）。 */
  function makeZcodeRecord(over: {
    sessionId?: string;
    dbPath?: string;
    turn?: number;
  }): SubagentState {
    return makeRecord({
      id: "sa-zcode",
      engine: "zcode",
      sessionFile: undefined,
      turnIndex: over.turn ?? 2,
      engineHandle: {
        sessionRef: {
          sessionId: over.sessionId ?? "sess_z_anchor",
          dbPath: over.dbPath ?? zcodeDb,
        },
      },
    });
    // 注：engineHandle.poolKey 是持久化 record 形状成员（读侧检查要求非空，值恒 'shared'），
    // 不随 [池抽象降级] 协议范围退役删除——resume 锚（ResumeAnchor）才不再携带 poolKey。
  }

  async function seedZcodeDb(): Promise<void> {
    const { DatabaseSync } = (await import("node:sqlite")) as { DatabaseSync: new (p: string) => unknown };
    type Db = { exec: (s: string) => void; prepare: (s: string) => { run: (...a: unknown[]) => void }; close: () => void };
    const db = new DatabaseSync(zcodeDb) as unknown as Db;
    db.exec("CREATE TABLE session (id TEXT PRIMARY KEY, time_created INTEGER)");
    db.prepare("INSERT INTO session (id, time_created) VALUES ('sess_z_anchor', 1)").run();
    db.close();
  }

  it("锚可解析（库条目在）→ resume 锚携带 zcode 形态（sessionRef={sessionId,dbPath}），无摘要前缀", async () => {
    await seedZcodeDb();
    const record = makeZcodeRecord({});
    record.status = "idle";
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);

    cont.onMessage("继续看导出接口");

    expect(record.status).toBe("running");
    expect(calls.reopened).toEqual([]);
    await vi.waitFor(() => expect(calls.dispatched.length).toBe(1), { interval: 1 });
    // resume 锚 = zcode 形态（引擎侧据此走 session/resume 读 + 新 session 注入）
    expect(calls.dispatched[0]!.resume).toEqual({
      sessionRef: { sessionId: "sess_z_anchor", dbPath: zcodeDb },
    });
    // 锚在 → 不注入 reopen 摘要（历史由引擎侧结构化注入，非宿主摘要）
    expect(calls.dispatched[0]!.task).toBe("继续看导出接口");
  });

  it("[U3] zcode 锚库派生视图不可解析（dbPath 不存在）→ 不降级：零 reopen + 带锚正常派发", async () => {
    // dbPath 指向不存在文件 = 库派生视图不可解析（app-server 入库滞后于 create 应答的
    // 分钟级窗 / TTL 清的形态）。[U3] zcode 锚不进 reopen 降级：库派生预检查系统性
    // 误判（滞后窗内恒 false，会丢有效锚的 resume 通道），锚活性由引擎真实 resume
    // 结果承担（失败时引擎注入锚失效声明段）——宿主侧带锚派发、不动世代。
    const record = makeZcodeRecord({ dbPath: path.join(zcodeDir, "swept.sqlite"), turn: 4 });
    record.status = "idle";
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);

    cont.onMessage("继续");

    // 零 reopen：不触 markReopened 原语（host.reopenRecord 分派达点零调用）
    expect(calls.reopened).toEqual([]);
    // 世代不动：round 保持、epoch 不推进、无过渡死锚写入
    expect(record.turnIndex).toBe(4);
    expect(record.reopenGeneration).toBeUndefined();
    expect(record.transcriptRef).toBeUndefined();
    expect(record.stopReason).toBeUndefined();
    expect(record.status).toBe("running");
    expect(calls.revived).toEqual([record.id]);
    await vi.waitFor(() => expect(calls.dispatched.length).toBe(1), { interval: 1 });
    // 带锚正常派发：resume 锚携带旧 session（引擎侧据此 resume 读历史）
    expect(calls.dispatched[0]!.resume).toEqual({
      sessionRef: { sessionId: "sess_z_anchor", dbPath: path.join(zcodeDir, "swept.sqlite") },
    });
    // 无 reopen 摘要前缀（用户消息原样派发）
    expect(calls.dispatched[0]!.task).toBe("继续");
  });

  it("[U3] zcode 锚不可解析 + reopenAllowed=false → reopen 原语不可达：仍带锚正常派发", async () => {
    const record = makeZcodeRecord({ dbPath: path.join(zcodeDir, "swept.sqlite"), turn: 4 });
    record.status = "idle";
    // [U3] zcode 锚不进 reopen 分支——reopenRecord 的 false 形态（binding 写失败 /
    // CAS 拒绝注入）对 zcode 不可达：锚库派生视图不可解析不再触发 reopen 原语，派发
    // 不受 reopenAllowed 影响（pi 侧的同构响亮抛错用例另行保留）。
    const { host, calls } = makeHost(record, { reopenAllowed: false });
    const cont = new ConversationContinuation(record, host);

    cont.onMessage("继续");

    expect(calls.reopened).toEqual([]);
    expect(record.status).toBe("running");
    expect(calls.revived).toEqual([record.id]);
    await vi.waitFor(() => expect(calls.dispatched.length).toBe(1), { interval: 1 });
    expect(calls.dispatched[0]!.resume).toEqual({
      sessionRef: { sessionId: "sess_z_anchor", dbPath: path.join(zcodeDir, "swept.sqlite") },
    });
  });

  it("锚缺失（zcode record 无 engineHandle——从未开跑）→ 全新 session 直派（resume:undefined、无摘要）", async () => {
    const record = makeZcodeRecord({});
    record.engineHandle = undefined;
    record.status = "idle";
    const { host, calls } = makeHost(record);
    const cont = new ConversationContinuation(record, host);

    cont.onMessage("first contact");

    expect(record.status).toBe("running");
    await vi.waitFor(() => expect(calls.dispatched.length).toBe(1), { interval: 1 });
    expect(calls.dispatched[0]!.resume).toBeUndefined();
    expect(calls.dispatched[0]!.task).toBe("first contact");
  });
});

// ============================================================
// 集成：锚失效处置的真链断言——pi 侧 reopen 链（U1 binding 落
// `${dbPath}.${sessionId}` / pi 同构）+ U1b 循环专防（D1b：两处新回合
// 锚确立点清空 transcriptRef，第二条消息判锚走派生键不再重开）+ D1b 边界③根治
// （zcode 回填点补写新锚 binding）。[U3] zcode 侧预检查退役：库派生视图不可解析不再
// 触发 reopen（带锚正常派发，锚活性归引擎真实 resume 结果），zcode 用例翻转锁定
// 零 reopen 闭环。引擎替身：pi = registerFakePiEngine、zcode =
// ZcodeChatEngine（FakeRun 组装，conversation 能力放行 message 资格 gate）。
// ============================================================

/** zcode 会话形态回合替身（run 捕获挂 FakeRun；settle 的 handle.sessionRef 由用例驱动）。 */
class ZcodeChatEngine implements EnginePort {
  readonly id = "zcode";
  readonly runs: FakeRun[] = [];

  capabilities(): EngineCapabilities {
    // conversation 非 unsupported——message 资格引擎轴 gate 放行（真实 zcode 引擎
    // capabilities.conversation = "cold" 同族语义；替身取放行值即可）。
    return {
      schemaEnforcement: "emulated",
      steer: "unsupported",
      conversation: "native",
      personaInjection: "prompt",
      eventGranularity: "stream",
      sandbox: "none",
      sessionRead: "full",
      resume: "cold",
      interrupt: "kill-only",
      permissionMode: "native",
      maxTurns: false,
    };
  }

  async probe(): Promise<{ ok: true; engineVersion: string; checks: Array<{ name: string; ok: true }> }> {
    return { ok: true, engineVersion: "fake-zcode-chat", checks: [{ name: "bin", ok: true }] };
  }

  run(task: AgentCallOpts, ctx: EngineRunContext): Promise<EngineRunResult> {
    const captured = new FakeRun(task, ctx);
    this.runs.push(captured);
    return captured.promise;
  }

  async read(): Promise<{ engineId: string; turns: never[]; source: "outcome-only" }> {
    return { engineId: this.id, turns: [], source: "outcome-only" };
  }
}

describe("集成：锚失效处置真链（pi reopen 链 + U1b 循环专防 + D1b 边界③ 新锚 binding 补写；[U3] zcode 零 reopen 闭环）", () => {
  let agentDir: string;
  let service: SubagentService;
  let store: SubagentStore;
  let pi: PiMock;
  let fake: FakePiEnginePort;
  let zcodeDir: string;
  let zcodeDb: string;
  let zcode: ZcodeChatEngine;

  beforeEach(() => {
    vi.restoreAllMocks();
    killChildSpy.mockClear();
    ({ agentDir, service, store, pi, fake } = makeService());
    zcodeDir = fs.mkdtempSync(path.join(os.tmpdir(), "cont-zcode-reopen-"));
    zcodeDb = path.join(zcodeDir, "db.sqlite");
    zcode = new ZcodeChatEngine();
    registerEngine("zcode", () => zcode);
  });

  afterEach(() => {
    service.dispose();
    clearEngines();
    _resetCoreSpawnedChildrenMirrorForTest();
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    fs.rmSync(zcodeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** zcode record（idle、sessionFile 恒 undefined、锚 = engineHandle.sessionRef）。
   *  engine 走 makeRecord overrides 通道（SubagentState.engine readonly——创建期
   *  确定不可变，测试经 Object.assign 注入替身值）。model 缺省 undefined = [U4/R4]
   *  用户未指定形态（显式 undefined 经 Object.assign 覆盖 makeRecord 的默认留痕）。 */
  function makeZcodeChatRecord(id: string, sessionId: string, model?: string | undefined): SubagentState {
    return makeRecord({
      id,
      engine: "zcode",
      model,
      status: "idle",
      turnIndex: 1,
      sessionFile: undefined,
      engineHandle: {
        sessionRef: { sessionId, dbPath: zcodeDb },
      },
    });
  }

  /** 真实 node:sqlite 建隔离库 + seed 条目（空 entries = 全部条目已被 TTL 清）。 */
  async function seedZcodeSessionDb(entries: Array<{ id: string }>): Promise<void> {
    const { DatabaseSync } = (await import("node:sqlite")) as { DatabaseSync: new (p: string) => unknown };
    type Db = { exec: (s: string) => void; prepare: (s: string) => { run: (...a: unknown[]) => void }; close: () => void };
    const db = new DatabaseSync(zcodeDb) as unknown as Db;
    db.exec("CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, time_created INTEGER)");
    for (const e of entries) {
      db.prepare("INSERT INTO session (id, time_created) VALUES (?, 1)").run(e.id);
    }
    db.close();
  }

  it("[U3] zcode 锚库派生视图不可解析（库条目无）→ 零 markReopened：世代不动 + 带锚派发（无摘要）", async () => {
    await seedZcodeSessionDb([]); // 库在、条目无 = 库派生视图不可解析（入库滞后窗形态）
    const record = makeZcodeChatRecord("sa-z-reopen", "sess_z_anchor");
    await store.register(record);
    const markReopenedSpy = vi.spyOn(store, "markReopened");

    await service.chatActions.deliverChatMessage(record, "继续");
    await vi.waitFor(() => expect(zcode.runs.length).toBe(1), { interval: 1 });

    // [U3] 库派生预检查退役：zcode 锚不触发 markReopened（真链零调用、世代零推进）
    expect(markReopenedSpy).not.toHaveBeenCalled();
    expect(record.turnIndex).toBe(1);
    expect(record.reopenGeneration).toBeUndefined();
    // 带锚正常派发：resume 锚携带旧 session（引擎侧 resume 读真失败时由引擎注入
    // 锚失效声明段——活性判据归引擎，宿主不预判）
    expect(zcode.runs[0]!.ctx.resume?.resume).toEqual({
      sessionRef: { sessionId: "sess_z_anchor", dbPath: zcodeDb },
    });
    // 无 reopen 摘要前缀（用户消息原样派发）
    expect(zcode.runs[0]!.task.prompt).toBe("继续");
  });

  it("[U3] zcode 锚不可解析续聊闭环：零 reopen + 回填点清空 transcriptRef + 新锚 binding 补写 → 第二条消息活锚续聊", async () => {
    await seedZcodeSessionDb([]);
    const record = makeZcodeChatRecord("sa-z-loop", "sess_z_anchor");
    await store.register(record);

    // 第一条消息：库派生视图不可解析 → 不降级，带锚正常派发（世代零推进——round 连续）
    await service.chatActions.deliverChatMessage(record, "第一条");
    await vi.waitFor(() => expect(zcode.runs.length).toBe(1), { interval: 1 });
    expect(record.reopenGeneration).toBeUndefined();

    // 新回合回填：引擎回传新 sessionRef（每回合 session/create 新会话）——run 应答
    // handle.data.sessionRef 权威整替分支
    zcode.runs[0]!.settle({ content: "第一回合回复" }, { sessionId: "sess_new", dbPath: zcodeDb });
    await vi.waitFor(() => expect(record.turnIndex).toBe(2), { interval: 1 });
    expect(record.status).toBe("idle");

    // D1b ①：transcriptRef 清空照常（死锚/过渡锚残留会让后续消息拿错 resume 锚——
    // 该回填行为与是否 reopen 无关）
    expect(record.transcriptRef).toBeUndefined();
    expect(record.engineHandle?.sessionRef["sessionId"]).toBe("sess_new");
    // D1b ②：新锚 binding 补写照常（身份记录；非 reopen 回合世代未推进，无 epoch 可记）
    const newBindingPath = `${zcodeAnchorBasePath({ sessionId: "sess_new", dbPath: zcodeDb })}${BINDING_SIDECAR_EXT}`;
    const newBinding = JSON.parse(fs.readFileSync(newBindingPath, "utf-8")) as { subagentId: string; reopenGeneration?: number };
    expect(newBinding.subagentId).toBe(record.id);
    expect(newBinding.reopenGeneration).toBeUndefined();

    // 第二条消息：seed 新锚条目（活锚）→ 正常续聊、零 reopen
    await seedZcodeSessionDb([{ id: "sess_new" }]);
    const markReopenedSpy = vi.spyOn(store, "markReopened");
    await service.chatActions.deliverChatMessage(record, "第二条");
    await vi.waitFor(() => expect(zcode.runs.length).toBe(2), { interval: 1 });
    expect(markReopenedSpy).not.toHaveBeenCalled();
    expect(record.reopenGeneration).toBeUndefined(); // 世代恒不推进（零 reopen）
    // resume 锚 = 派生键新锚（引擎侧 session/resume 读 sess_new 历史）
    expect(zcode.runs[1]!.ctx.resume?.resume).toEqual({
      sessionRef: { sessionId: "sess_new", dbPath: zcodeDb },
    });
    // 活锚续聊：无 reopen 摘要注入
    expect(zcode.runs[1]!.task.prompt).toBe("第二条");
  });

  it("[U1b] pi 循环专防：sessionFile 回填点清空 transcriptRef → 第二条消息走派生键活锚不再重开（与 zcode 同构）", async () => {
    const record = makeChatRecord("sa-pi-loop", agentDir);
    // [锚判据收窄] 真实回收形态 = 跨重启 fold 重建产物（30 天 TTL GC 只在启动扫描，
    // 运行中文件不被删）→ turnCount 从磁盘 stats 恢复 ≥1；内存态 record turnCount
    // 恒 0、文件不在盘 = 首回合从未落盘形态（走「从未开跑」，不进 reopen）。本用例
    // 测「有历史回合的锚被回收」的循环专防，按 fold 恢复形态补 turnCount。
    record.turnCount = 1;
    record.status = "idle";
    await store.register(record);
    // 锚失效：session 文件被回收
    fs.rmSync(record.sessionFile!);

    // 第一条消息：锚失效 → reopen（真链 markReopened）→ 回合派发
    const markReopenedSpy = vi.spyOn(store, "markReopened");
    await service.chatActions.deliverChatMessage(record, "第一条");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
    expect(markReopenedSpy).toHaveBeenCalledTimes(1);
    expect(record.reopenGeneration).toBe(1);
    // 重开时刻过渡死锚写入 transcriptRef（markReopened 真实语义）
    expect(record.transcriptRef).toEqual({ engine: "pi", sessionFile: record.sessionFile });

    // 新回合回填：run 应答回填新 sessionFile → D1b 清空 transcriptRef + binding 落盘
    //（round 断言：reopen 已把初值 1 归零，重开世代第一回合完成 = 1）
    const newFile = path.join(agentDir, "sa-pi-loop-new.jsonl");
    fs.writeFileSync(newFile, "{}\n", "utf-8");
    fake.runs[0]!.settle({ content: "第一回合回复", sessionFile: newFile });
    await vi.waitFor(() => expect(record.turnIndex).toBe(1), { interval: 1 });
    expect(record.sessionFile).toBe(newFile);
    expect(record.transcriptRef).toBeUndefined();
    expect(fs.existsSync(`${newFile}${BINDING_SIDECAR_EXT}`)).toBe(true);

    // 第二条消息：新文件在盘（活锚）→ 判锚走派生键 → 正常续聊、无第二次 reopen
    await service.chatActions.deliverChatMessage(record, "第二条");
    await vi.waitFor(() => expect(fake.runs.length).toBe(2), { interval: 1 });
    expect(markReopenedSpy).toHaveBeenCalledTimes(1); // 不再重开
    expect(record.reopenGeneration).toBe(1);
    // resume 锚 = 派生键新 sessionFile（续写新文件）
    expect(fake.runs[1]!.ctx.resume?.resume).toEqual({
      sessionRef: { subagentId: record.id, sessionFile: newFile },
    });
    expect(fake.runs[1]!.task.prompt).toBe("第二条");
  });

  // ── [U4/R4-G3] model 可选化辐射回归（缺席 = undefined 非空串）──

  it("[U4/R4] 首回合 zcode 派发不指定模型 → record.model === undefined（非空串，缺席不盖章）+ taskSpec 无 model 键", async () => {
    const handle = await service.execute({ task: "首回合无模型", slug: "nomodel", engine: "zcode" });
    await vi.waitFor(() => expect(zcode.runs.length).toBe(1), { interval: 1 });
    const record = store.getMutable(handle.subagentId);
    // 写侧三处（D6-②）生效：validateModel 链缺席 → resolved.model undefined →
    // record.model 留空（旧实现扁平化 ""）
    expect(record?.model).toBeUndefined();
    // 宿主 taskSpec 条件携带：record.model 缺席 → engine.run 的 task 不带 model 键
    //（引擎侧 create 事件无 model 键的断言在 zcode-subagent-cli 侧 U4 用例）
    expect("model" in zcode.runs[0]!.task).toBe(false);
  });

  it("[U4/R4] record.model undefined → 续聊回合 identity 重建判空不炸（D6-④）+ 任务不带 model", async () => {
    await seedZcodeSessionDb([{ id: "sess_z_anchor" }]); // 活锚 = 正常 resume 路径
    const record = makeZcodeChatRecord("sa-z-nomodel", "sess_z_anchor", undefined);
    await store.register(record);
    expect(record.model).toBeUndefined();

    // 旧实现在 dispatchChatRoundForContinuation 对 undefined 调 splitEngineModelRef
    // 直接 TypeError——判空跳过后回合派发正常
    await service.chatActions.deliverChatMessage(record, "无模型续聊");
    await vi.waitFor(() => expect(zcode.runs.length).toBe(1), { interval: 1 });
    expect(zcode.runs[0]!.task.prompt).toBe("无模型续聊");
    // 与首回合同语义：任务不带 model 键（缺席交 zcode 自身缺省解析）
    expect("model" in zcode.runs[0]!.task).toBe(false);
  });
});

// ============================================================
// [§1.4 (c)] 回合结束链断头保护：链上异常降级 error 留痕，不升格为未处理 promise 拒绝
// （pi rpc 模式无未处理拒绝处理器 → Node 默认 exit 1——登记 §1.4 死亡通道；成因不限
// stale pi 一种）。vitest 对未处理拒绝默认判红 = 本组用例的隐式断言范围。
// ============================================================

describe("[§1.4 (c)] 回合结束链断头保护（voidRoundFinalChain）", () => {
  it("onRunSettled 成功形态：finalizeRoundOutcome 抛错（stale pi 文案）→ error 留痕，不崩、不通知、不 drain", async () => {
    loggerMock.error.mockClear();
    const record = makeRecord({});
    const { host, calls } = makeHost(record);
    host.finalizeTurnOutcome = async () => {
      throw new Error("This extension ctx is stale after session replacement or reload.");
    };
    const cont = new ConversationContinuation(record, host);

    cont.onRunSettled(makeOutcome({ content: "ok" }));

    await vi.waitFor(() => expect(loggerMock.error).toHaveBeenCalled(), { interval: 1 });
    const [msg, detail] = loggerMock.error.mock.calls.at(-1)! as [string, { detail: unknown }];
    expect(msg).toContain("settleTurnSuccess (onRunSettled) (round-final chain)");
    expect(String(detail.detail)).toContain("stale after session replacement");
    // 链在簿记步降级：通知不达、后续 drain 不执行。
    expect(calls.routed).toEqual([]);
    expect(calls.dispatched).toEqual([]);
  });

  it("onRunSettled 失败形态与 onRoundRejected：settleTurnFailed 抛错同样降级留痕", async () => {
    loggerMock.error.mockClear();
    const record = makeRecord({ id: "sa-cont-fail" });
    const { host } = makeHost(record);
    host.finalizeTurnOutcome = async () => {
      throw new Error("bookkeeping exploded");
    };
    const cont = new ConversationContinuation(record, host);

    cont.onRunSettled(makeOutcome({ content: "", error: "engine_run_failed" }));
    await vi.waitFor(() => expect(loggerMock.error).toHaveBeenCalled(), { interval: 1 });
    expect(String(loggerMock.error.mock.calls.at(-1)?.[0])).toContain(
      "settleTurnFailed (onRunSettled) (round-final chain)",
    );

    const record2 = makeRecord({ id: "sa-cont-reject" });
    const host2 = makeHost(record2).host;
    host2.finalizeTurnOutcome = async () => {
      throw new Error("bookkeeping exploded 2");
    };
    const cont2 = new ConversationContinuation(record2, host2);
    cont2.onTurnRejected(new Error("prepare failed"));
    await vi.waitFor(() =>
      expect(String(loggerMock.error.mock.calls.at(-1)?.[0])).toContain(
        "settleTurnFailed (onTurnRejected) (round-final chain)",
      ), { interval: 1 },
    );
  });

  it("dispatchRoundAsync：主干同步段之外（startTurn）抛错 → error 留痕，不升格未处理拒绝", async () => {
    loggerMock.error.mockClear();
    const record = makeRecord({ id: "sa-cont-dispatch" });
    const { host } = makeHost(record);
    host.startTurn = () => {
      throw new Error("round-start bookkeeping exploded");
    };
    const cont = new ConversationContinuation(record, host);

    cont.onMessage("hello");

    await vi.waitFor(() => expect(loggerMock.error).toHaveBeenCalled(), { interval: 1 });
    const [msg, detail] = loggerMock.error.mock.calls.at(-1)! as [string, { detail: unknown }];
    expect(msg).toContain("dispatchTurnAsync (round-final chain)");
    expect(String(detail.detail)).toContain("round-start bookkeeping exploded");
  });
});

// ══════ 来源: cancel-close-after-round.test.ts ══════

describe("集成：v13.1 D1 close 忙拒与 cancel/dispose 的关系（无挂起机制）", () => {
  let agentDir: string;
  let service: SubagentService;
  let store: SubagentStore;
  let pi: PiMock;
  let fake: FakePiEnginePort;

  beforeEach(() => {
    vi.restoreAllMocks();
    killChildSpy.mockClear();
    ({ agentDir, service, store, pi, fake } = makeService());
  });

  afterEach(() => {
    service.dispose();
    clearEngines();
    _resetCoreSpawnedChildrenMirrorForTest();
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("忙时 close 拒绝后 cancel 照常中断（close 未留下任何收尾意愿，回合结束不意外归档）", async () => {
    const record = makeChatRecord("sa-cancel-close", agentDir);
    await store.register(record);
    await service.chatActions.deliverChatMessage(record, "long round");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });

    // 忙时拒绝（不打断、不置意愿）
    const rejected = await service["closeSubagent"](record, false);
    expect(rejected.closed).toBe(false);

    // cancel 中止这一回合：settle interrupted + 放弃回合标记
    const cancelled = service.cancel(record.id);
    expect(cancelled).toBe(true);
    expect(record.status).toBe("idle");
    expect(record.stopReason).toBe("interrupted");

    // 迟到回合应答被 status 检查拦截；后续 message 正常续聊（无残留收尾）
    fake.runs[0]!.settle({ content: "interrupted round partial" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await service.chatActions.deliverChatMessage(record, "new round after cancel");
    await vi.waitFor(() => expect(fake.runs.length).toBe(2), { interval: 1 });
    fake.runs[1]!.settle({ content: "continuation reply" });
    await vi.waitFor(() => expect(record.result).toBe("continuation reply"), { interval: 1 });
    expect(record.turnIndex).toBe(2);
    expect(record.status).toBe("idle");
  });

  it("disposeAllRecords（编排性关闭）与 close 独立：立即打断 + settle interrupted-by-parent", async () => {
    const record = makeChatRecord("sa-dispose-close", agentDir);
    await store.register(record);
    await service.chatActions.deliverChatMessage(record, "long round");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });

    const count = service.disposeAllRecords("parent-fork");

    expect(count).toBe(1);
    expect(record.status).toBe("idle");
    expect(record.stopReason).toBe("interrupted-by-parent");
    expect(record.hadWorktree === true || record.worktreeHandle === undefined).toBe(true);
  });
});

// ══════ 来源: subagent-service-recovery-bounds.test.ts ══════

function makeTmpAgentDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "svc-recovery-bounds-"));
}

function makeRecoveryRecord(overrides: Partial<SubagentState> & { id?: string } = {}): SubagentState {
  const { id = "sa-test", ...rest } = overrides;
  const r = createSubagentState(id, {
    agent: "general-purpose",
    model: "test/model",
    task: "test",
    slug: "test",
    startedAt: 1000,
    mainSessionId: "root-session",
    controller: new AbortController(),
  });
  Object.assign(r, rest);
  return r;
}

type MockPi = PiMock;

function setup(): { agentDir: string; service: SubagentService; store: SubagentStore; pi: MockPi; fake: FakePiEnginePort } {
  const agentDir = makeTmpAgentDir();
  // 运行日志/records 落盘隔离（同 makeService 先例——initSession 对账会读 records 树）。
  process.env.TAIJI_AGENT_DATA_DIR = path.join(agentDir, "engine-data");
  clearEngines();
  const fake = registerFakePiEngine();
  const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
  const service = new SubagentService({ cwd: agentDir, modelService });
  const pi = makePi();
  service.initSession({ pi, sessionId: "root-session" });
  const store = (service as unknown as ServiceInternals).store;
  return { agentDir, service, store, pi, fake };
}

/** bracket 调 private 方法（ServiceInternals cast 先例的扩展形态）。 */
function privateFn<K extends string>(service: SubagentService, key: K): (...args: never[]) => unknown {
  return (service as unknown as Record<string, (...args: never[]) => unknown>)[key];
}

/**
 * message 投递入口（[H1 U6] Continuation 编排：deliverChatMessage → onMessage →
 * 新 run + resume 锚点）。
 */
async function deliverChat(
  service: SubagentService,
  record: SubagentState,
  text: string,
): Promise<void> {
  return (
    privateFn(service, "deliverChatMessage") as (
      this: SubagentService,
      r: SubagentState,
      t: string,
    ) => Promise<void>
  ).call(service, record, text);
}

describe("T2④ service-side kill convergence", () => {
  let agentDir: string;
  let service: SubagentService;
  let store: SubagentStore;
  let pi: MockPi;
  let fake: FakePiEnginePort;

  beforeEach(() => {
    vi.restoreAllMocks();
    killChildSpy.mockClear();
    ({ agentDir, service, store, pi, fake } = setup());
  });

  afterEach(() => {
    service.dispose();
    clearEngines();
    _resetCoreSpawnedChildrenMirrorForTest();
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("cancelBackground (via cancel) routes through killRecordChildWithEscalation + [U5] settle interrupted + 放弃回合标记", async () => {
    const record = makeRecoveryRecord({ id: "sa-cancel" });
    await store.register(record);
    const ok = service.cancel(record.id);
    expect(ok).toBe(true);
    expect(killChildSpy).toHaveBeenCalledWith(record.id, "cancelBackground");
    // [H1 U6] 在途 run 的实际终止经 controller.abort → 回合级 signal（cancel 事件 + 杀链）；
    // 旧 interact cancel 受理断言随 interact 面退役。
    // [U5] cancel 新语义：settle idle + interrupted + 放弃回合标记——不终态化
    //（无 closedReason；worktree 不动）。
    expect(record.status).toBe("idle");
    expect(record.stopReason).toBe("interrupted");
    expect(record.closedReason).toBeUndefined();
    expect(record.lastAbandonedTurn).toEqual({ reopenGeneration: 0, turn: 0 });
    expect(record.hadWorktree).toBeUndefined(); // cancel ≠ 收尾
  });

  it("archiveIdleRecord (via closeSubagent force:false on idle) routes through killRecordChildWithEscalation", async () => {
    const record = makeRecoveryRecord({ id: "sa-close-idle", status: "idle" });
    await store.register(record);
    await service["closeSubagent"](record, false);
    // [U5] close = 收尾写入运行日志记录（archiveIdleRecord——kill 链保留；不终态化）。
    expect(killChildSpy).toHaveBeenCalledWith(record.id, "archiveIdleRecord");
    expect(record.status).toBe("idle");
    // [H1 U6] 旧引擎侧 close force 受理断言随 interact 面退役（无在跑回合无需进程回收，
    // 保活进程由镜像记录 + reaper 兜底回收）。
  });

  it("disposeAllRecords applies all recovery surfaces: abort + escalation kill", async () => {
    const running = makeRecoveryRecord({ id: "sa-dispose-run" });
    const idle = makeRecoveryRecord({ id: "sa-dispose-idle" });
    await store.register(running);
    await store.register(idle);

    const count = service.disposeAllRecords("parent-new");

    expect(count).toBe(2);
    // 回收侧 i：controller.abort
    expect(running.controller?.signal.aborted).toBe(true);
    expect(idle.controller?.signal.aborted).toBe(true);
    // 回收侧 ii：kill 收敛到 escalation 入口
    expect(killChildSpy).toHaveBeenCalledWith(running.id, "disposeAllRecords (parent-new)");
    expect(killChildSpy).toHaveBeenCalledWith(idle.id, "disposeAllRecords (parent-new)");
    // [U5] 编排性关闭：settle idle + interrupted-by-parent + 收尾写入运行日志记录（不终态化
    // ——closedReason 恒 undefined，stopReason 承载展示位）；在途回合置放弃回合标记。
    expect(running.status).toBe("idle");
    expect(idle.status).toBe("idle");
    expect(running.closedReason).toBeUndefined();
    expect(running.stopReason).toBe("interrupted-by-parent");
    expect(running.lastAbandonedTurn).toEqual({ reopenGeneration: 0, turn: 0 });
    expect(running.worktreeHandle).toBeUndefined(); // 收尾写入运行日志记录 worktreeHandle 清句（S5）
  });
});

describe("subagent-access 越界检查（S11）", () => {
  let agentDir: string;
  let service: SubagentService;

  beforeEach(() => {
    vi.restoreAllMocks();
    killChildSpy.mockClear();
    ({ agentDir, service } = setup());
  });

  afterEach(() => {
    service.dispose();
    clearEngines();
    _resetCoreSpawnedChildrenMirrorForTest();
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  // [S11] subagent-access 越界检查（review batch 回填）：disposed 后读侧返回 undefined 不抛。
  it("subagent-access 越界检查：disposed 后 lookupRecordAnyState → undefined（不抛）", async () => {
    service.dispose();
    const record = service.queries.lookupRecordAnyState("any-id");
    expect(record).toBeUndefined();
  });
});

// ============================================================
// [subagent-message-steer] 忙时受理行为级测试族（chat-delivery-queue 宿主并入）
// ============================================================

interface MemoryStore extends ChatDeliveryStorePort {
  /** 全部 persist 行（受理顺序）。 */
  lines: ChatDeliveryStoreRecord[];
  /** ack 过的 id 集。 */
  acked: Set<string>;
  /** persist 抛错注入位（下一笔 persist 抛出）。 */
  failNextPersist: Error | undefined;
}

function makeMemoryStore(): MemoryStore {
  const store: MemoryStore = {
    lines: [],
    acked: new Set<string>(),
    failNextPersist: undefined,
    persist(record) {
      if (store.failNextPersist !== undefined) {
        const err = store.failNextPersist;
        store.failNextPersist = undefined;
        throw err;
      }
      store.lines.push(record);
    },
    ack(id) {
      store.acked.add(id);
    },
    hasTerminal(id) {
      return store.acked.has(id);
    },
    loadUndelivered() {
      return store.lines.filter((r) => !store.acked.has(r.id));
    },
    loadAll() {
      return { records: [...store.lines], okIds: [], corruptLines: 0 };
    },
  };
  return store;
}

// ============================================================
// A. 承诺队列单元
// ============================================================

describe("ChatDeliveryQueue — 先承诺后受理 + 幂等", () => {
  it("enqueue 先 persist 后返回（受理即持久；persist 行含文本与幂等键）", () => {
    const store = makeMemoryStore();
    const q = new ChatDeliveryQueue("sa-1", store);
    const { id, deduped } = q.enqueue("hello", "tc-1");
    expect(deduped).toBe(false);
    expect(store.lines).toHaveLength(1);
    expect(store.lines[0]).toMatchObject({
      id,
      lane: "queued",
      intent: "interrupt-at-turn-boundary",
      payload: { kind: "text", content: "hello" },
      meta: { clientUuid: "tc-1" },
    });
    expect(q.pendingCount()).toBe(1);
  });

  it("persist 抛错 = 受理拒绝（异常上抛、零承诺产生——先承诺后受理）", () => {
    const store = makeMemoryStore();
    store.failNextPersist = new Error("disk full");
    const q = new ChatDeliveryQueue("sa-1", store);
    expect(() => q.enqueue("hello")).toThrow(/disk full/);
    expect(store.lines).toHaveLength(0);
    expect(q.pendingCount()).toBe(0);
  });

  it("同 clientUuid 重复受理只投一次（deduped=true，不落第二笔承诺）", () => {
    const store = makeMemoryStore();
    const q = new ChatDeliveryQueue("sa-1", store);
    const first = q.enqueue("hello", "tc-1");
    const second = q.enqueue("hello", "tc-1");
    expect(second.deduped).toBe(true);
    expect(second.id).toBe(first.id);
    expect(store.lines).toHaveLength(1);
    // 已终局承诺的同键重发同样判重（不复活已投递消息）。
    q.markDelivered(first.id);
    const third = q.enqueue("hello", "tc-1");
    expect(third.deduped).toBe(true);
    expect(store.lines).toHaveLength(1);
  });

  it("无 clientUuid 受理各自新承诺（不判重）", () => {
    const store = makeMemoryStore();
    const q = new ChatDeliveryQueue("sa-1", store);
    const a = q.enqueue("hello");
    const b = q.enqueue("hello");
    expect(a.deduped).toBe(false);
    expect(b.deduped).toBe(false);
    expect(a.id).not.toBe(b.id);
    expect(store.lines).toHaveLength(2);
  });
});

describe("ChatDeliveryQueue — verdict 裁决（只认会话记录）", () => {
  let dir = "";
  let file = "";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-delivery-verdict-"));
    file = path.join(dir, "session.jsonl");
    fs.writeFileSync(file, '{"type":"message","message":{"role":"user","content":"original task"}}\n', "utf8");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** 真实 fs 的 tail 面（readTail 按 fromOffset 切片）。 */
  const realFs: ChatDeliveryTailFs = {
    readTail: (p, from) => fs.readFileSync(p, "utf8").slice(from),
    sizeOf: (p) => {
      try {
        return fs.statSync(p).size;
      } catch {
        return undefined;
      }
    },
  };

  it("verdict：steer 后 transcript 追加该消息 → 落定边沿兑现（ack）", () => {
    const store = makeMemoryStore();
    const q = new ChatDeliveryQueue("sa-1", store, { fs: realFs });
    const offset = fs.statSync(file).size;
    const { id } = q.enqueue("please continue");
    q.markSteered(id, offset);
    // 模拟 pi 消费 steer：user entry 追加进 transcript。
    fs.appendFileSync(file, '{"type":"message","message":{"role":"user","content":"please continue"}}\n', "utf8");
    q.settleVerdict(file);
    expect(store.acked.has(id)).toBe(true);
    expect(q.pendingCount()).toBe(0);
  });

  it("verdict：未消费（回合失败 / pi 未注入）→ 承诺留守（不兑现）", () => {
    const store = makeMemoryStore();
    const q = new ChatDeliveryQueue("sa-1", store, { fs: realFs });
    const offset = fs.statSync(file).size;
    const { id } = q.enqueue("please continue");
    q.markSteered(id, offset);
    // transcript 无追加（steer 写入后子进程死于消费前）。
    q.settleVerdict(file);
    expect(store.acked.has(id)).toBe(false);
    expect(q.pendingCount()).toBe(1);
  });

  it("verdict：偏移量锚点封堵历史文本误判（steer 前已在 transcript 的同文不参与裁决）", () => {
    const store = makeMemoryStore();
    const q = new ChatDeliveryQueue("sa-1", store, { fs: realFs });
    const offset = fs.statSync(file).size;
    const { id } = q.enqueue("original task"); // 与 steer 前的历史行同文
    q.markSteered(id, offset);
    // 不追加任何内容——历史行在基座之前，tail 为空。
    q.settleVerdict(file);
    expect(store.acked.has(id)).toBe(false);
  });

  it("verdict：无锚（sessionFile 缺席）→ 全部降级留守（保守向）", () => {
    const store = makeMemoryStore();
    const q = new ChatDeliveryQueue("sa-1", store, { fs: realFs });
    const { id } = q.enqueue("please continue");
    q.markSteered(id, 0);
    expect(() => q.settleVerdict(undefined)).not.toThrow();
    expect(store.acked.has(id)).toBe(false);
    expect(q.pendingCount()).toBe(1);
  });

  it("verdict：读失败 → 保守降级留守 + 留痕（不抛）", () => {
    const store = makeMemoryStore();
    const q = new ChatDeliveryQueue("sa-1", store, {
      fs: {
        readTail: () => {
          throw new Error("EIO");
        },
        sizeOf: () => 100,
      },
    });
    const { id } = q.enqueue("please continue");
    q.markSteered(id, 0);
    expect(() => q.settleVerdict(file)).not.toThrow();
    expect(store.acked.has(id)).toBe(false);
    expect(q.pendingCount()).toBe(1);
  });

  it("markDelivered：ack 抛错留痕不抛（承诺留守，at-least-once）", () => {
    const store = makeMemoryStore();
    const q = new ChatDeliveryQueue("sa-1", store);
    const { id } = q.enqueue("hello");
    store.ack = () => {
      throw new Error("ack write failed");
    };
    expect(() => q.markDelivered(id)).not.toThrow();
    expect(q.pendingCount()).toBe(1);
  });
});

describe("ChatDeliveryQueue — 统一投递状态机（facts 转移，与主会话 outbox 同一台机）", () => {
  it("enqueue → queued；markSteered → delivering；demoteSteered（deferral）不回退到 queued", () => {
    const store = makeMemoryStore();
    const q = new ChatDeliveryQueue("sa-1", store);
    const { id } = q.enqueue("hello");
    expect(q.stateOf(id)).toBe("queued");
    expect(q.stateOf(id)).toBe(projectDeliveryState({ ...initialDeliveryFacts(), present: true }));
    q.markSteered(id, 10);
    expect(q.stateOf(id)).toBe("delivering");
    // steer 落空 / verdict 未消费 / 无锚 / 读失败 = deferral（恒等）：attempted 已登记 → 仍 delivering
    q.demoteSteered(id);
    expect(q.stateOf(id)).toBe("delivering");
    // 重复 deferral 也不回退
    q.demoteSteered(id);
    expect(q.stateOf(id)).toBe("delivering");
  });

  it("steer 落空（未 markSteered 前的 demote）不产 failed（该通道无 reason 事实）", () => {
    const store = makeMemoryStore();
    const q = new ChatDeliveryQueue("sa-1", store);
    const { id } = q.enqueue("hello");
    q.demoteSteered(id);
    expect(q.stateOf(id)).toBe("queued");
  });

  it("ack 抛错不伪 delivered：保留已登记 attempted 事实（仍 delivering）", () => {
    const store = makeMemoryStore();
    const q = new ChatDeliveryQueue("sa-1", store);
    const { id } = q.enqueue("hello");
    q.markSteered(id, 0);
    store.ack = () => {
      throw new Error("ack write failed");
    };
    q.markDelivered(id);
    expect(q.stateOf(id)).toBe("delivering");
  });

  it("ack 成功 → delivered（唯一终局）；重载新实例：终局 = delivered，非终局回 queued（at-least-once 重投）", () => {
    const store = makeMemoryStore();
    const q = new ChatDeliveryQueue("sa-1", store);
    const a = q.enqueue("delivered one");
    const b = q.enqueue("pending one");
    q.markSteered(a.id, 0);
    q.markDelivered(a.id);
    expect(q.stateOf(a.id)).toBe("delivered");
    expect(q.stateOf(b.id)).toBe("queued");
    // S-1-1 终态驱逐：兑现后内存 facts 不持该 id（终局事实由 store.hasTerminal 兜底）
    const facts = (q as unknown as { facts: Map<string, unknown> }).facts;
    expect(facts.has(a.id)).toBe(false);
    expect(facts.has(b.id)).toBe(true);
    // 重载（宿主重启后的新实例，无内存事实）——终局事实取持久终局集，attempted 不落盘
    const reloaded = new ChatDeliveryQueue("sa-1", store);
    expect(reloaded.stateOf(a.id)).toBe("delivered");
    expect(reloaded.stateOf(b.id)).toBe("queued");
  });
});

// ============================================================
// B/C/D. Continuation 行为（mock host + 内存承诺存储）
// ============================================================

interface SteerCalls {
  issued: Array<{ subagentId: string; text: string }>;
  steerAvailable: boolean;
  /** issueChatSteer 回流给 queue 的写入级事实（true = 已写入 stdin）。 */
  issuedOutcome: boolean;
}

function makeDqSteerHost(record: SubagentState, steer: SteerCalls): {
  host: ContinuationHost;
  dispatched: Array<{ task: string; resume: unknown; subagentId: string }>;
  /** 模拟回合落定（泛化派发主干应答回流 onRunSettled）。 */
  settleTurn: (outcome?: Partial<AgentOutcome>) => void;
} {
  const dispatched: Array<{ task: string; resume: unknown; subagentId: string }> = [];
  let roundHandlers: import("../assembly/conversation-continuation.ts").ContinuationTurnHandlers | undefined;
  const host: ContinuationHost = {
    dispatchChatTurn: (rec, input) => {
      dispatched.push({ task: input.task, resume: input.resume, subagentId: rec.id });
      roundHandlers = input.handlers;
    },
    finalizeTurnOutcome: async () => {
      record.turnIndex = (record.turnIndex ?? 0) + 1;
      return true;
    },
    notifyComplete: () => {},
    notifyRecord: () => {},
    killStaleChild: async () => {},
    engineSupportsConversation: () => true,
    resumeClosedRecord: () => {},
    reopenRecord: () => true,
    startTurn: () => {},
    rebuildWorktree: async () => ({
      kind: "rebuilt",
      handle: Object.freeze({ path: "/tmp/wt", branch: "b", baseCommit: "abc", mainCwd: "/repo" }),
    }),
    notifyWorktreeConflict: () => {},
    chatSteerAvailable: () => steer.steerAvailable,
    issueChatSteer: (rec, text, onOutcome) => {
      steer.issued.push({ subagentId: rec.id, text });
      onOutcome(steer.issuedOutcome);
    },
  };
  return {
    host,
    dispatched,
    settleTurn: (outcome = {}) => {
      roundHandlers?.onSettled(makeOutcome(outcome));
    },
  };
}

function makeDqRecord(overrides: Partial<SubagentState> & { id?: string } = {}): SubagentState {
  const { id = "sa-dq", ...rest } = overrides;
  const r = createSubagentState(id, {
    agent: "general-purpose",
    model: "prov/model-1",
    thinkingLevel: "low",
    task: "initial task",
    slug: "dq",
    startedAt: 1000,
    mainSessionId: "root-session",
    controller: new AbortController(),
  });
  Object.assign(r, rest);
  return r;
}

describe("Continuation busy 受理（subagent-message-steer）", () => {
  let dir = "";
  let sessionFile = "";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-delivery-cont-"));
    sessionFile = path.join(dir, "session.jsonl");
    fs.writeFileSync(sessionFile, '{"type":"message","message":{"role":"user","content":"round 1 task"}}\n', "utf8");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  function startBusyTurn(steer: SteerCalls, queue?: ChatDeliveryQueue): {
    record: SubagentState;
    dispatched: Array<{ task: string; resume: unknown; subagentId: string }>;
    settleTurn: (outcome?: Partial<AgentOutcome>) => void;
    cont: ConversationContinuation;
  } {
    const record = makeDqRecord({ sessionFile });
    const { host, dispatched, settleTurn } = makeDqSteerHost(record, steer);
    const cont = new ConversationContinuation(record, host, queue);
    cont.startFirstTurn({ task: "round 1", slug: "dq" });
    return { record, dispatched, settleTurn, cont };
  }

  it("busy + 队列 + steer 可用 → 受理不 throw，回执 steer，投递记录落盘，插播达点", async () => {
    const store = makeMemoryStore();
    const queue = new ChatDeliveryQueue("sa-dq", store);
    const steer: SteerCalls = { issued: [], steerAvailable: true, issuedOutcome: true };
    const { cont, dispatched } = startBusyTurn(steer, queue);
    await vi.waitFor(() => expect(dispatched.length).toBe(1), { interval: 1 });

    const receipt = cont.onMessage("change angle please", "tc-9");
    expect(receipt).toEqual({ delivery: "steer", deduped: false });
    expect(store.lines).toHaveLength(1); // 投递记录落盘（受理即持久）
    expect(store.lines[0]?.payload.content).toBe("change angle please");
    expect(steer.issued[0]).toMatchObject({ subagentId: "sa-dq", text: "change angle please" });
  });

  it("busy + steer 可用 + 引擎落空（写入失败）→ 承诺留守（不丢，不兑现）", async () => {
    const store = makeMemoryStore();
    const queue = new ChatDeliveryQueue("sa-dq", store);
    const steer: SteerCalls = { issued: [], steerAvailable: true, issuedOutcome: false };
    const { cont, settleTurn } = startBusyTurn(steer, queue);
    await vi.waitFor(() => expect(cont.hasActiveTurn).toBe(true), { interval: 1 });

    const receipt = cont.onMessage("msg", "tc-1");
    expect(receipt.delivery).toBe("steer");
    expect(store.lines).toHaveLength(1);
    // 落定边沿（handlers 已注册——wait dispatched）：落空未登记偏移 → 不兑现。
    settleTurn();
    expect(store.acked.size).toBe(0);
    expect(queue.pendingCount()).toBe(1);
  });

  it("busy + steer 不可用（zcode）→ 回执 queued（承诺留守，不发插播）", async () => {
    const store = makeMemoryStore();
    const queue = new ChatDeliveryQueue("sa-dq", store);
    const steer: SteerCalls = { issued: [], steerAvailable: false, issuedOutcome: true };
    const { cont } = startBusyTurn(steer, queue);
    await vi.waitFor(() => expect(cont.hasActiveTurn).toBe(true), { interval: 1 });

    const receipt = cont.onMessage("msg zcode");
    expect(receipt).toEqual({ delivery: "queued", deduped: false });
    expect(steer.issued).toHaveLength(0);
    expect(store.lines).toHaveLength(1);
  });

  it("落定边沿 verdict：steer 已消费（transcript 追加）→ 兑现；同 clientUuid 重发 deduped", async () => {
    const store = makeMemoryStore();
    const queue = new ChatDeliveryQueue("sa-dq", store, {
      fs: {
        readTail: (p, from) => fs.readFileSync(p, "utf8").slice(from),
        sizeOf: (p) => fs.statSync(p).size,
      },
    });
    const steer: SteerCalls = { issued: [], steerAvailable: true, issuedOutcome: true };
    const { cont, settleTurn, dispatched } = startBusyTurn(steer, queue);
    // 等派发注册完成（handlers 已捕获；activeRunId 同步占位在先，不可作时点判据）。
    await vi.waitFor(() => expect(dispatched.length).toBe(1), { interval: 1 });

    const first = cont.onMessage("please wrap up", "tc-7");
    expect(first.delivery).toBe("steer");
    // 模拟 pi 消费 steer：user entry 追加进 transcript。
    fs.appendFileSync(
      sessionFile,
      '{"type":"message","message":{"role":"user","content":"please wrap up"}}\n',
      "utf8",
    );
    // 回合落定 → onRunSettled 落定边沿 verdict 兑现。
    settleTurn();
    await vi.waitFor(() => expect(store.acked.size).toBe(1), { interval: 1 });
    expect(queue.pendingCount()).toBe(0);

    // 同 clientUuid 重发 → deduped=true（不落第二笔承诺）。
    // 注意：回合已落定（idle），onMessage 走直派路径；此处只验承诺幂等。
    const second = queue.enqueue("please wrap up", "tc-7");
    expect(second.deduped).toBe(true);
    expect(store.lines).toHaveLength(1);
  });

  it("落定边沿 verdict：未消费 → 承诺留守，下一回合边界补投（drain 先于新消息）", async () => {
    const store = makeMemoryStore();
    const queue = new ChatDeliveryQueue("sa-dq", store);
    const steer: SteerCalls = { issued: [], steerAvailable: true, issuedOutcome: false };
    const { record, cont, settleTurn, dispatched } = startBusyTurn(steer, queue);
    await vi.waitFor(() => expect(dispatched.length).toBe(1), { interval: 1 });

    cont.onMessage("queued message", "tc-2");
    // 首回合落定（未消费，落空未登记偏移）→ 承诺留守。
    settleTurn();
    await vi.waitFor(() => expect(cont.hasActiveTurn).toBe(false), { interval: 1 });
    expect(queue.pendingCount()).toBe(1);

    // 下一条消息：先兑付承诺（聚合派发），再派发新文本。
    const receipt = cont.onMessage("new instruction");
    expect(receipt.delivery).toBe("dispatched");
    await vi.waitFor(() => expect(dispatched.length).toBe(2), { interval: 1 });
    // 聚合载荷 = [承诺文本, 新文本]（FIFO，\n\n join——composeRoundTask 聚合契约）。
    expect(dispatched[1]!.task).toBe("queued message\n\nnew instruction");
    expect(queue.pendingCount()).toBe(0); // 派发即兑现
    expect(record.status).toBe("running");
  });

  it("busy + 同 clientUuid 重复受理 → deduped 回执且不重复插播（不双份注入）", async () => {
    const store = makeMemoryStore();
    const queue = new ChatDeliveryQueue("sa-dq", store);
    const steer: SteerCalls = { issued: [], steerAvailable: true, issuedOutcome: true };
    const { cont, dispatched } = startBusyTurn(steer, queue);
    await vi.waitFor(() => expect(dispatched.length).toBe(1), { interval: 1 });

    const first = cont.onMessage("same text", "tc-5");
    expect(first).toEqual({ delivery: "steer", deduped: false });
    const second = cont.onMessage("same text", "tc-5");
    expect(second).toEqual({ delivery: "queued", deduped: true });
    // 插播只发一次（第二次受理不重复 issueChatSteer——双份注入防线）。
    expect(steer.issued).toHaveLength(1);
    expect(store.lines).toHaveLength(1);
  });

  it("busy + 已兑现承诺同 clientUuid 重发 → 回执 dispatched+deduped（不误报 queued）", async () => {
    const store = makeMemoryStore();
    const queue = new ChatDeliveryQueue("sa-dq", store);
    const steer: SteerCalls = { issued: [], steerAvailable: true, issuedOutcome: true };
    const { cont, dispatched } = startBusyTurn(steer, queue);
    await vi.waitFor(() => expect(dispatched.length).toBe(1), { interval: 1 });

    const first = cont.onMessage("same text", "tc-6");
    expect(first).toEqual({ delivery: "steer", deduped: false });
    // 承诺已兑现（终局）：投影态 delivered 由 store.hasTerminal 兜底（facts 已驱逐）。
    queue.markDelivered(store.lines[0]!.id);
    const second = cont.onMessage("same text", "tc-6");
    expect(second).toEqual({ delivery: "dispatched", deduped: true });
    expect(steer.issued).toHaveLength(1);
    expect(store.lines).toHaveLength(1);
  });

  it("队列缺席（端口未注入）→ busy 回落 v13.1 D1 忙时拒绝（不静默丢）", async () => {
    const steer: SteerCalls = { issued: [], steerAvailable: true, issuedOutcome: true };
    const { cont } = startBusyTurn(steer, undefined);
    await vi.waitFor(() => expect(cont.hasActiveTurn).toBe(true), { interval: 1 });
    expect(() => cont.onMessage("msg")).toThrow(/busy with an in-flight execution/);
  });
});

describe("启动重放（drainQueuedForReplay）", () => {
  it("idle record + 未结清承诺 → revive + 聚合补投 + 兑现", async () => {
    const store = makeMemoryStore();
    const queue = new ChatDeliveryQueue("sa-dq", store);
    queue.enqueue("missed msg", "tc-3");
    const record = makeDqRecord({ sessionFile: undefined, status: "idle" });
    const steer: SteerCalls = { issued: [], steerAvailable: false, issuedOutcome: true };
    const { host, dispatched } = makeDqSteerHost(record, steer);
    const cont = new ConversationContinuation(record, host, queue);
    expect(cont.drainQueuedForReplay()).toBe(true);
    await vi.waitFor(() => expect(dispatched.length).toBe(1), { interval: 1 });
    expect(dispatched[0]!.task).toBe("missed msg"); // 补投载荷 = 承诺文本
    expect(record.status).toBe("running"); // revive 翻边
    expect(store.acked.size).toBe(1); // 补投即兑现
    expect(queue.pendingCount()).toBe(0);
  });

  it("archived record（closedReason 在册）→ 跳过（承诺随 record 死信，不复活）", () => {
    const store = makeMemoryStore();
    const queue = new ChatDeliveryQueue("sa-dq", store);
    queue.enqueue("missed msg");
    const record = makeDqRecord({ sessionFile: undefined, status: "idle" });
    record.closedReason = "user-close";
    const steer: SteerCalls = { issued: [], steerAvailable: false, issuedOutcome: true };
    const { host } = makeDqSteerHost(record, steer);
    const cont = new ConversationContinuation(record, host, queue);
    expect(cont.drainQueuedForReplay()).toBe(false);
    expect(store.acked.size).toBe(0);
  });

  it("在途回合 → 不竞争写权（跳过）", async () => {
    const store = makeMemoryStore();
    const queue = new ChatDeliveryQueue("sa-dq", store);
    queue.enqueue("missed msg");
    const record = makeDqRecord({});
    const steer: SteerCalls = { issued: [], steerAvailable: false, issuedOutcome: true };
    const { host } = makeDqSteerHost(record, steer);
    const cont = new ConversationContinuation(record, host, queue);
    cont.startFirstTurn({ task: "round 1", slug: "dq" });
    await vi.waitFor(() => expect(cont.hasActiveTurn).toBe(true), { interval: 1 });
    expect(cont.drainQueuedForReplay()).toBe(false);
    expect(store.acked.size).toBe(0);
  });
});
