// src/execution/__tests__/workflow-window-release.test.ts
//
// P1-4 窗口释放安全与 resume 重建验证（纯 mock 网关 / fake port，不拉真实子进程）：
// - service.releaseWorkflowRunEngines(runId, reason) 触发窗口状态摘除 + port.dispose；
// - 释放后再次 resolveWorkflowWindowEnginePort 懒建新窗口 state 与新 port（resume 可用）。

import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ModelConfigService } from "../assembly/model-config-service.ts";
import { SubagentService } from "../subagent-service.ts";
import type { PiRunnerPort } from "../pi/port.ts";
import type { SpawnRunParams, SpawnRunResult } from "../pi/runner/spawn-runner.ts";
import {
  _resetCoreSpawnedChildrenMirrorForTest,
  hasLiveProcessHandleCore,
  registerSpawnedChildForRecord,
} from "../pi/process/spawned-children.ts";
import { makeDispatchPendingHarness } from "./helpers/workflow-dispatch-pending-harness.ts";
import type { ChildProcess } from "node:child_process";

vi.mock("../../workflow/persistence/run-repository.ts", () => ({
  RunRepository: { writeStepBound: vi.fn(async () => true) },
}));

describe("clearWorkflowMemberReusePool：run 清理边沿委托 dispatch", () => {
  it("按 runId 调用 workflowDispatch.clearMemberReusePoolForRun", () => {
    const agentDir = join(tmpdir(), "wf-win-release-clear-pool");
    const service = new SubagentService({
      cwd: agentDir,
      modelService: new ModelConfigService({ agentDir, cwd: agentDir }),
    });
    const dispatch = (service as unknown as { workflowDispatch: { clearMemberReusePoolForRun: (runId: string) => void } }).workflowDispatch;
    const spy = vi.spyOn(dispatch, "clearMemberReusePoolForRun").mockImplementation(() => {});
    service.clearWorkflowMemberReusePool("wf-clear-1");
    expect(spy).toHaveBeenCalledWith("wf-clear-1");
  });
});

describe("MF-1-11 runnerPort.dispose / run 级收割 / signal 合流", () => {
  afterEach(() => {
    _resetCoreSpawnedChildrenMirrorForTest();
  });

  it("releaseWorkflowRunEngines 调 runnerPort.cancelRun(runId) 收割本 run 残留子进程，不 dispose 整 port", () => {
    const agentDir = join(tmpdir(), "wf-win-release-cancel-run");
    const cancelRun = vi.fn(async () => {});
    const dispose = vi.fn(async () => {});
    const fakePort = { cancelRun, dispose } as unknown as PiRunnerPort;
    const service = new SubagentService({
      cwd: agentDir,
      modelService: new ModelConfigService({ agentDir, cwd: agentDir }),
      runnerPort: fakePort,
    });
    service.releaseWorkflowRunEngines("wf-run-77", "pending-unregister:interrupted");
    expect(cancelRun).toHaveBeenCalledWith("wf-run-77");
    expect(dispose).not.toHaveBeenCalled();
  });

  it("SubagentService.dispose 调本实例 runnerPort.dispose 且幂等、不提前清子进程镜像、drain 后清 rawStdoutSenders", async () => {
    const agentDir = join(tmpdir(), "wf-dispose-runner-port");
    const dispose = vi.fn(async () => {});
    const fakePort = { dispose } as unknown as PiRunnerPort;
    const service = new SubagentService({
      cwd: agentDir,
      modelService: new ModelConfigService({ agentDir, cwd: agentDir }),
      runnerPort: fakePort,
    });
    service.initSession({
      pi: { events: { on: () => () => {} }, on: () => () => {} } as never,
      sessionId: "sess-dispose-test",
    });

    // 镜像中仍存活的子进程句柄（不经 service 账本）
    registerSpawnedChildForRecord("sa-mirror-live", { pid: 991234, killed: false } as unknown as ChildProcess);
    const drain = vi.fn(async () => {});
    const senders = (service as unknown as { rawStdoutSenders: Map<string, { drain: () => Promise<void> }> }).rawStdoutSenders;
    senders.set("sa-1", { drain });

    service.dispose();
    service.dispose();
    expect(dispose).toHaveBeenCalledTimes(1);
    // 不提前 markAllSpawnedChildrenDead 清镜像：镜像条目仍在，等真实 close unregister
    expect(hasLiveProcessHandleCore("sa-mirror-live")).toBe(true);
    expect(drain).toHaveBeenCalledTimes(1);
    // drain 落定后缓存表清空
    await Promise.resolve();
    await Promise.resolve();
    expect(senders.size).toBe(0);
  });

  it("workflow-dispatch：外部 signal 与 record.controller 任一 abort 都终止子进程 run（外部 signal 不旁路 controller）", async () => {
    for (const abortWhich of ["controller", "external"] as const) {
      const h = makeDispatchPendingHarness();
      h.record.controller = new AbortController();
      const external = new AbortController();
      const runSpy = vi.spyOn(h.deps.getRunnerPort(), "run").mockImplementation((params: SpawnRunParams) => {
        return new Promise<SpawnRunResult>((resolve) => {
          params.signal?.addEventListener("abort", () => {
            resolve({ content: "done", durationMs: 1, toolCalls: [] } as unknown as SpawnRunResult);
          }, { once: true });
        });
      });

      const pending = h.dispatch.executeWorkflowAgent({ prompt: "research task" }, "wf-sig-run", external.signal);
      await vi.waitFor(() => expect(runSpy).toHaveBeenCalledTimes(1), { interval: 1 });
      const passedSignal = runSpy.mock.calls[0]![0].signal;
      expect(passedSignal?.aborted).toBe(false);

      if (abortWhich === "controller") h.record.controller.abort();
      else external.abort();
      expect(passedSignal?.aborted).toBe(true);
      await expect(pending).resolves.toMatchObject({ subagentId: h.record.id });
    }
  });
});
