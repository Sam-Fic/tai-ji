// src/execution/__tests__/helpers/workflow-dispatch-pending-harness.ts
//
// workflow 派发登记用例（出生侧 + 复活侧，均住
// orchestration/__tests__/workflow-dispatch-pending-register.test.ts〔原两文件分立，
// test-growth 棘回合并簇后出生节随迁编排域〕）共享的 mock 型 harness。抽出的动因是
// 去重：两文件的 makeDeps/夹具原为逐字复制（metrics 门 duplication warn 29×2 /
// 24×2 的来源），单点后各自只保留 vi.mock 注册与用例本体。
//
// 替形约束（「单测只留 mock 型」红线）：全部依赖直构 mock，零真实引擎零落盘——
// run-event-log 的 vi.mock 注册留在各测试文件内（vitest
// mock 提升语义限定在单文件注册表，无法跨文件共享）。

import { vi } from "vitest";

import { createSubagentState } from "../../persistence/subagent-execution.ts";
import type { AgentOutcome } from "../../pi/types.ts";
import type { SubagentResult, SubagentState } from "../../domain/subagent-model.ts";
import type { ExecutionNestingContext } from "../../pi/process/nesting-guard.ts";
import { FakeRunnerPort } from "./fake-runner-port.ts";
import type { SpawnRunParams, SpawnRunCallbacks, SpawnRunResult } from "../../pi/runner/spawn-runner.ts";


// workflow harness 形态：run 即落定（原 mock engine.run 立即 resolve 语义）。
class AutoSettleRunnerPort extends FakeRunnerPort {
  override run(params: SpawnRunParams, callbacks: SpawnRunCallbacks): Promise<SpawnRunResult> {
    const promise = super.run(params, callbacks);
    for (const captured of this.runs) captured.settle();
    return promise;
  }
}
import type { NotifyHost } from "../../notify/notify-host.ts";
import type { ResolvedIdentity } from "../../service/subagent-access.ts";
import type { StreamSink } from "../../assembly/stream-sink.ts";
import type { UiRequestObservability } from "../../ui/ui-request-observability.ts";
import type { MemberResumeOutcome } from "../../service/workflow-dispatch.ts";
import { WorkflowDispatch, type WorkflowDispatchDeps } from "../../service/workflow-dispatch.ts";
import type { ModelConfigService } from "../../assembly/model-config-service.ts";
import type { AgentCallOpts } from "../../../shared/agent-call-types.ts";

/** 派发登记用例共用的 run 键（collectRootId 断言锚）。 */
export const PARENT_RUN_ID = "run-pending-reg";

/** workflow 形态子代理（origin + parentRunId 注入；id 前缀由调用方给）。 */
export function makeWorkflowRecord(id: string, parentRunId = PARENT_RUN_ID): SubagentState {
  return {
    ...createSubagentState(id, {
      agent: "general-purpose",
      task: "调研 A",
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
  const outcome: AgentOutcome = { content: "done" };
  const runnerPort = new AutoSettleRunnerPort();
  const record = makeWorkflowRecord("sa-pending-it");

  const emitPendingRegister = vi.fn();
  const emitPendingResumeRegister = vi.fn();
  const notifyHost = { emitPendingRegister, emitPendingResumeRegister } as unknown as NotifyHost;
  const deps: WorkflowDispatchDeps = {
    assertReady: () => {},
    getExecNesting: () => ({ depth: 0 }) as unknown as ExecutionNestingContext,
    getModelService: () =>
      ({ getAgentConfig: () => undefined }) as unknown as ModelConfigService,
    getRunnerPort: () => runnerPort,
    getUiRequestHandler: () => undefined,
    getHostBridgeCallbacks: () => ({}),
    getSendRawStdout: () => undefined,
    resolveIdentity: vi.fn(async () => identity),
    
    createRegisteredRecord: async () => record,
    peekMemberMemory: () => undefined,
    getNotifyHost: () => notifyHost,
    getStreamSink: () => null,
    getUiObservability: () => ({ getMode: () => "tui" }) as UiRequestObservability,
    getMainSessionId: () => "root-sess",
    acquirePoolOrFinalize: vi.fn(async () => undefined),
    outcomeToAgentResult: vi.fn((): SubagentResult => ({ text: "done", turns: 1, durationMs: 1, success: true, sessionId: "sess-1", toolCalls: [] })),
    settleOneShotTurn: vi.fn(async () => {}),
    finalizeFailed: vi.fn(async (): Promise<SubagentResult> => ({ text: "", turns: 0, durationMs: 0, success: false, sessionId: "", toolCalls: [] })),
    finalizeAborted: vi.fn(async (): Promise<SubagentResult> => ({ text: "", turns: 0, durationMs: 0, success: false, error: "cancelled by user", sessionId: "", toolCalls: [] })),
    releaseTurnResources: vi.fn(),
    resumeMemberRecord: vi.fn((): MemberResumeOutcome => ({ kind: "missing" })),
    getRunMainSessionId: vi.fn(async () => undefined),
  };
  return {
    deps,
    dispatch: new WorkflowDispatch(deps),
    record,
    emitPendingRegister,
    emitPendingResumeRegister,
  };
}

/** 默认派发入参（两用例同款 prompt/description 组合）。 */
export function pendingRegisterOpts(prompt = "调研 A"): AgentCallOpts {
  return { prompt, description: "research-a" };
}
