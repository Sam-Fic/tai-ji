// src/execution/__tests__/workflow-dispatch-pending-register.test.ts
//
// workflow 派发出生登记（notify-once 派发侧 pending:register）的默认档守护：
// executeWorkflowAgent 注册 record 后经 notifyHost.emitPendingRegister(record.id,
// record.agent, parentRunId) 上报——第三参 collectRootId = parentRunId（run 键归属，
// pending-notifications 簇收口的归属键）。复活成员登记用例在
// orchestration/__tests__/pending-revival-register.test.ts（合簇文件），harness 单点
// 在 ./helpers/workflow-dispatch-pending-harness.ts（ duplication 去重）。
//
// 为什么单开默认档文件：行为守护主体 workflow-dispatch-override.test.ts 在 fs 集成
// 池登记表内，默认档覆盖率测量不可见；派发登记行在默认档 lcov 需有触达（增量覆盖
// 率义务）。pi 路由同步短路（routeEngineForHost callEngine='pi' 免探直返）使全链
// 无需真引擎。

import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
  journal: { onEvent: vi.fn(), backfillHandle: vi.fn(), close: vi.fn(async () => {}) },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => mocks.logger }));

// journal 替身：零落盘假体（默认档红线——测试不触真实数据目录）
vi.mock("../engine/common/event-journal-wiring.ts", () => ({
  wireEventJournal: vi.fn((input: { taskId: string }) => ({
    ...mocks.journal,
    path: `<journal:${input.taskId}>`,
  })),
}));

import {
  makeDispatchPendingHarness,
  pendingRegisterOpts,
  PARENT_RUN_ID,
} from "./helpers/workflow-dispatch-pending-harness.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("workflow 派发登记（pending:register 派发侧，默认档守护）", () => {
  it("record 注册后的 pending:register 载荷三参齐：id / agent 名 / collectRootId = parentRunId（run 键归属）", async () => {
    const { deps, dispatch, emitPendingRegister } = makeDispatchPendingHarness();

    const result = await dispatch.executeWorkflowAgent(pendingRegisterOpts(), PARENT_RUN_ID);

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
});
