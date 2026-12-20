// src/execution/__tests__/helpers/workflow-dispatch-pending-harness.ts
//
// workflow 派发登记用例（出生侧 + 复活侧，均住
// orchestration/__tests__/workflow-dispatch-pending-register.test.ts〔原两文件分立，
// test-growth 棘回合并簇后出生节随迁编排域〕）共享的 mock 型 harness。抽出的动因是
// 去重：两文件的 makeDeps/夹具原为逐字复制（metrics 门 duplication warn 29×2 /
// 24×2 的来源），单点后各自只保留 vi.mock 注册与用例本体。
//
// 替形约束（「单测只留 mock 型」红线）：全部依赖直构 mock，零真实引擎零落盘——
// wireEventJournal / run-event-journal 的 vi.mock 注册留在各测试文件内（vitest
// mock 提升语义限定在单文件注册表，无法跨文件共享）。

import { vi } from "vitest";

import { DEFAULT_ENGINE_ID } from "../../engine/registry.ts";
import type { EnginePort, EngineRunResult } from "../../engine/port.ts";
import type { AgentOutcome } from "../../engine/types.ts";
import { createSubagentSession } from "../../persistence/execution-record.ts";
import type { SubagentSessionResult, SubagentSession } from "../../domain/record-model.ts";
import type { ExecutionNestingContext } from "../../engine/common/nesting-guard.ts";
import type { NotifyHost } from "../../notify/notify-host.ts";
import type { ResolvedIdentity } from "../../service/record-access.ts";
import type { StreamSink } from "../../assembly/stream-sink.ts";
import type { UiRequestObservability } from "../../ui/ui-request-observability.ts";
import type { MemberReviveOutcome } from "../../service/workflow-dispatch.ts";
import { WorkflowDispatch, type WorkflowDispatchDeps } from "../../service/workflow-dispatch.ts";
import type { ModelConfigService } from "../../assembly/model-config-service.ts";
import type { AgentCallOpts } from "../../../shared/agent-call-types.ts";

/** 派发登记用例共用的 run 键（collectRootId 断言锚）。 */
export const PARENT_RUN_ID = "run-pending-reg";

/** workflow 形态 record（origin + parentRunId 注入；id 前缀由调用方给）。 */
export function makeWorkflowRecord(id: string, parentRunId = PARENT_RUN_ID): SubagentSession {
  return {
    ...createSubagentSession(id, {
      agent: "general-purpose",
      mode: "background",
      taskPrompt: "调研 A",
      slug: "research-a",
      startedAt: 0,
    }),
    origin: "workflow",
    parentRunId,
  };
}

/** 出生/复活两用例共用的 WorkflowDispatch 直构夹具（行为零变化的原两份 makeDeps）。
 *  返回形状由实现推断（deps / dispatch / record / 两个登记捕获桩），消费方只解构。 */
export function makeDispatchPendingHarness() {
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

  const record = makeWorkflowRecord("sa-pending-it");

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
    // [U5] async：await 首帧落盘 promise（真实链 register 落盘完成后才返 record）。
    createRegisteredRecord: async () => record,
    peekMemberMemory: () => undefined,
    getNotifyHost: () => notifyHost,
    getStreamSink: () => null,
    getUiObservability: () => ({ getMode: () => "tui" }) as UiRequestObservability,
    getSessionRootId: () => null,
    acquirePoolOrFinalize: vi.fn(async () => undefined),
    outcomeToAgentResult: vi.fn((): SubagentSessionResult => ({ text: "done", turns: 1, durationMs: 1, success: true, sessionId: "sess-1", toolCalls: [] })),
    settleOneShotRound: vi.fn(async () => {}),
    finalizeFailed: vi.fn(async (): Promise<SubagentSessionResult> => ({ text: "", turns: 0, durationMs: 0, success: false, sessionId: "", toolCalls: [] })),
    releaseRoundResources: vi.fn(),
    reviveMemberRecord: vi.fn((): MemberReviveOutcome => ({ kind: "missing" })),
    getModelOverride: vi.fn(() => undefined),
    rebuildRunOverride: vi.fn(async () => undefined),
    // [C-P8 成员派发锚定] 机械同步：deps 新增必填通道的 fixture 缺省（归属不可知 →
    // 无 sid 回落形态；生产行为归 subagent-service 装配，本 fixture 不测档位域）。
    getRunRootSessionId: vi.fn(async () => undefined),
  };
  return {
    deps,
    dispatch: new WorkflowDispatch(deps),
    record,
    emitPendingRegister,
    emitPendingReviveRegister,
  };
}

/** 默认派发入参（两用例同款 prompt/description 组合）。 */
export function pendingRegisterOpts(prompt = "调研 A"): AgentCallOpts {
  return { prompt, description: "research-a" };
}
