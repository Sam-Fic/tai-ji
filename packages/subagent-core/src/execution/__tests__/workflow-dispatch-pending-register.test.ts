// src/execution/__tests__/workflow-dispatch-pending-register.test.ts
//
// workflow 派发登记（notify-once 派发侧 pending:register）的默认档守护：executeWorkflowAgent
// 注册 record 后经 notifyHost.emitPendingRegister(record.id, record.agent, parentRunId)
// 上报——第三参 collectRootId = parentRunId（run 键归属，pending-notifications 簇收口的
// 归属键）。
//
// 为什么单开默认档文件：workflow 派发链的行为守护主体 workflow-dispatch-override.test.ts
// 在 fs 集成池登记表内（test-guard/integration-fs-pool.json），默认档覆盖率测量不可见；
// 派发登记行在默认档 lcov 需有触达（增量覆盖率义务）。
//
// 替身形态（2026-12-03 裁决「单测只留 mock 型」）：WorkflowDispatch 直构 + deps 全
// mock + journal 模块替身——零 mkdtemp 零落盘（与 override 测试的 SubagentService 全链
// harness 分野：那里锁编排语义，这里只锁登记上报参数）。pi 路由同步短路
//（routeEngineForHost callEngine='pi' 免探直返，routing.ts:302）使全链无需真引擎。

import { afterEach, describe, expect, it, vi } from "vitest";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));

// journal 替身：wireEventJournal 返回零落盘假体（默认档红线——测试不触真实数据目录）
vi.mock("../engine/common/event-journal-wiring.ts", () => ({
  wireEventJournal: vi.fn((input: { taskId: string }) => ({
    onEvent: vi.fn(),
    backfillHandle: vi.fn(),
    path: `<journal:${input.taskId}>`,
    close: vi.fn(async () => {}),
  })),
}));

// 成员绑定表替身：scanRunEvents 返回一条 agent-started 绑定帧（research-a → sa-revive-1），
// 使成员复用分岔命中复活分支（默认档零落盘——绑定表源与 record 流同源，这里直供帧）。
vi.mock("../persistence/run-event-journal.ts", () => ({
  scanRunEvents: vi.fn(async () => [
    {
      seq: 2,
      ts: 1_770_000_000_000,
      type: "agent-started",
      taskIndex: 0,
      agentName: "research-a",
      attempt: 1,
      memberRecordId: "sa-revive-1",
    },
  ]),
}));

import type { EnginePort, EngineRunResult, RunContext } from "../engine/port.ts";
import { DEFAULT_ENGINE_ID } from "../engine/registry.ts";
import type { AgentOutcome } from "../engine/types.ts";
import { createRecord } from "../persistence/execution-record.ts";
import {
  WorkflowDispatch,
  type WorkflowDispatchDeps,
  type MemberReviveOutcome,
} from "../service/workflow-dispatch.ts";
import type { RecordStore } from "../persistence/record-store.ts";
import type { AgentResult, ExecutionRecord } from "../domain/record-model.ts";
import type { AgentCallOpts } from "../../shared/agent-call-types.ts";
import type { ExecutionNestingContext } from "../engine/common/nesting-guard.ts";
import type { ResolvedIdentity } from "../service/record-access.ts";
import type { NotifyHost } from "../notify/notify-host.ts";
import type { StreamSink } from "../assembly/stream-sink.ts";
import type { UiRequestObservability } from "../ui/ui-request-observability.ts";
import type { MemberReusePoolIo } from "../service/member-reuse-pool.ts";
import type { ModelConfigService } from "../assembly/model-config-service.ts";

const PARENT_RUN_ID = "run-pending-reg";

function makeDeps(): {
  deps: WorkflowDispatchDeps;
  emitPendingRegister: ReturnType<typeof vi.fn>;
  emitPendingReviveRegister: ReturnType<typeof vi.fn>;
} {
  const identity: ResolvedIdentity = {
    agent: "general-purpose",
    agentConfig: undefined,
    resolved: { model: undefined, thinkingLevel: undefined },
  };
  const outcome: AgentOutcome = { engineId: DEFAULT_ENGINE_ID, content: "done" };
  const engineRunResult = { handle: { data: { sessionRef: "sess-1" } }, outcome } as unknown as EngineRunResult;
  const engine = {
    id: DEFAULT_ENGINE_ID,
    capabilities: () => ({}),
    run: vi.fn(async () => engineRunResult),
  } as unknown as EnginePort;

  const record: ExecutionRecord = {
    ...createRecord("sa-pending-it", {
      agent: "general-purpose",
      mode: "background",
      task: "调研 A",
      slug: "research-a",
      startedAt: 0,
    }),
    origin: "workflow",
    parentRunId: PARENT_RUN_ID,
  };

  const emitPendingRegister = vi.fn();
  const emitPendingReviveRegister = vi.fn();
  const notifyHost = { emitPendingRegister, emitPendingReviveRegister } as unknown as NotifyHost;
  const deps: WorkflowDispatchDeps = {
    assertReady: () => {},
    getExecNesting: () => ({ depth: 0 }) as unknown as ExecutionNestingContext,
    getModelService: () =>
      ({ assertGlobalConfigReadable: () => {}, getAgentConfig: () => undefined, getGlobalConfig: () => ({ defaultEngine: "pi" }) }) as unknown as ModelConfigService,
    resolveChatEnginePort: () => engine,
    resolveIdentity: vi.fn(async () => identity),
    resolveIdentityForEngine: vi.fn(() => identity),
    createRecordForMode: () => record,
    getNotifyHost: () => notifyHost,
    getStreamSink: () => null,
    getUiObservability: () => ({ getMode: () => "tui" }) as UiRequestObservability,
    getSessionRootId: () => null,
    acquirePoolOrFinalize: vi.fn(async () => undefined),
    outcomeToAgentResult: vi.fn((): AgentResult => ({ text: "done", turns: 1, durationMs: 1, success: true, sessionId: "sess-1", toolCalls: [] })),
    settleOneShotOutcome: vi.fn(async () => {}),
    finalizeFailed: vi.fn(async (): Promise<AgentResult> => ({ text: "", turns: 0, durationMs: 0, success: false, sessionId: "", toolCalls: [] })),
    releaseRoundResources: vi.fn(),
    reviveMemberRecord: vi.fn((): MemberReviveOutcome => ({ kind: "missing" })),
    getModelOverride: vi.fn(() => undefined),
    rebuildRunOverride: vi.fn(async () => undefined),
  };
  return { deps, emitPendingRegister, emitPendingReviveRegister };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("workflow 派发登记（pending:register 派发侧，默认档守护）", () => {
  it("record 注册后的 pending:register 载荷三参齐：id / agent 名 / collectRootId = parentRunId（run 键归属）", async () => {
    const { deps, emitPendingRegister } = makeDeps();
    const dispatch = new WorkflowDispatch(deps);

    const opts: AgentCallOpts = { prompt: "调研 A", description: "research-a" };
    const result = await dispatch.executeWorkflowAgent(opts, PARENT_RUN_ID);

    // 派发成功走通（引擎 outcome 直映射 WorkflowAgentResult），失败分支未触发
    expect(result.content).toBe("done");
    expect(emitPendingRegister).toHaveBeenCalledTimes(1);
    expect(emitPendingRegister).toHaveBeenCalledWith(
      expect.stringMatching(/^sa-pending-it/),
      "general-purpose",
      PARENT_RUN_ID,
    );
    // 失败收尾未触发（无孤儿 record、零 finalizeFailed）
    expect(deps.finalizeFailed).not.toHaveBeenCalled();
  });

  it("复活成员（同名续写命中绑定表）：emitPendingReviveRegister 携 record 补发申报登记，出生登记不触发", async () => {
    const { deps, emitPendingRegister, emitPendingReviveRegister } = makeDeps();
    // 复活命中：reviveMemberRecord 返回既有 record（终态翻活续跑的实体）
    const revivedRecord = {
      ...createRecord("sa-revive-1", {
        agent: "general-purpose",
        mode: "background",
        task: "调研 A",
        slug: "research-a",
        startedAt: 0,
      }),
      origin: "workflow",
      parentRunId: PARENT_RUN_ID,
    };
    (deps.reviveMemberRecord as ReturnType<typeof vi.fn>).mockReturnValue({
      kind: "revived",
      record: revivedRecord,
    });
    const dispatch = new WorkflowDispatch(deps);

    const opts: AgentCallOpts = { prompt: "继续调研", description: "research-a" };
    const result = await dispatch.executeWorkflowAgent(opts, PARENT_RUN_ID);

    // 复活分支走通（引擎 outcome 直映射），登记语义：revive 补发（reviveEpoch 申报
    // 由 NotifyHost 载荷装配单点承载——这里锁「调了语义级方法且传的是复活 record」），
    // 出生登记不触发（同一 id 的第二世不走首登通道）。
    expect(result.content).toBe("done");
    expect(emitPendingReviveRegister).toHaveBeenCalledTimes(1);
    expect(emitPendingReviveRegister).toHaveBeenCalledWith(revivedRecord);
    expect(emitPendingRegister).not.toHaveBeenCalled();
  });
});
