// src/execution/__tests__/workflow-window-release.test.ts
//
// P1-4 窗口释放安全与 resume 重建验证（纯 mock 网关 / fake port，不拉真实子进程）：
// - service.releaseWorkflowRunEngines(runId, reason) 触发窗口状态摘除 + port.dispose；
// - 释放后再次 resolveWorkflowWindowEnginePort 懒建新窗口 state 与新 port（resume 可用）。

import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { AgentOutcome } from "@zhushanwen/subagent-engine-sdk";

import { ModelConfigService } from "../assembly/model-config-service.ts";
import type { EnginePort, EngineRunContext, EngineRunResult } from "../engine/port.ts";
import {
  resolveWorkflowWindowEnginePort,
  resetWorkflowWindowEngineStatesForTest,
  setWorkflowWindowEngineGateway,
  workflowWindowEngineState,
} from "../engine/routing.ts";
import type { EngineCapabilities, ProbeReport, SessionView } from "../engine/types.ts";
import { SubagentService } from "../subagent-service.ts";

function fakeCapabilities(): EngineCapabilities {
  return {
    schemaEnforcement: "native",
    steer: "unsupported",
    conversation: "native",
    personaInjection: "flag",
    eventGranularity: "stream",
    sandbox: "emulated",
    sessionRead: "full",
    resume: "native",
    interrupt: "kill-only",
    permissionMode: "native",
    maxTurns: true,
  };
}

class FakeWindowPort implements EnginePort {
  readonly id: string;
  disposed = 0;
  constructor(id: string) {
    this.id = id;
  }
  capabilities(): EngineCapabilities {
    return fakeCapabilities();
  }
  async probe(): Promise<ProbeReport> {
    return { ok: true, engineVersion: "fake-1", checks: [{ name: "invocation", ok: true }] };
  }
  run(_task: Parameters<EnginePort["run"]>[0], _ctx: EngineRunContext): Promise<EngineRunResult> {
    const outcome: AgentOutcome = { content: "", engineId: this.id };
    return Promise.resolve({
      handle: { data: { v: 1, engineId: this.id, sessionRef: {}, adapterVersion: "fake" } },
      outcome,
    });
  }
  async read(_handle: Parameters<EnginePort["read"]>[0]): Promise<SessionView> {
    return { engineId: this.id, turns: [], source: "outcome-only" };
  }
  async dispose(): Promise<void> {
    this.disposed += 1;
  }
}

afterEach(() => {
  resetWorkflowWindowEngineStatesForTest();
});

describe("releaseWorkflowRunEngines：run 级窗口释放与 resume 重建", () => {
  it("建过窗口 port 后释放 → 窗口条目删除且 port.dispose 被调；再次解析重建新窗口与新 port", () => {
    // 仅作构造参数路径传入，不创建目录不落盘（构造器全晚绑定闭包零 IO）
    const agentDir = join(tmpdir(), "wf-win-release-virtual");
    const service = new SubagentService({
      cwd: agentDir,
      modelService: new ModelConfigService({ agentDir, cwd: agentDir }),
    });

    const created: FakeWindowPort[] = [];
    setWorkflowWindowEngineGateway({
      processModelOf: () => "per-window",
      createPort: (engineId) => {
        const port = new FakeWindowPort(engineId);
        created.push(port);
        return port;
      },
    });

    const runId = "wf-window-release-1";
    const engineId = "pw";
    resolveWorkflowWindowEnginePort(runId, engineId);
    const firstState = workflowWindowEngineState(runId);
    expect(created).toHaveLength(1);
    const first = created[0];
    expect(firstState.ports.get(engineId)).toBe(first);
    expect(firstState.instances.get(engineId)).toBeDefined();

    service.releaseWorkflowRunEngines(runId, "interrupted");

    // disposeWorkflowWindowEngineState 先同步 states.delete + ports.clear，再进入 disposeAll 首实例调用
    expect(first.disposed).toBe(1);
    expect(firstState.ports.size).toBe(0);
    expect(firstState.instances.get(engineId)).toBeUndefined();
    const rebuiltState = workflowWindowEngineState(runId);
    expect(rebuiltState).not.toBe(firstState);
    expect(rebuiltState.ports.size).toBe(0);

    // resume 重新解析窗口引擎：经网关 createPort 重建新实例并登记进新窗口 state
    const second = resolveWorkflowWindowEnginePort(runId, engineId);
    expect(second).not.toBe(first);
    expect(created).toHaveLength(2);
    expect(second).toBe(created[1]);
    expect(workflowWindowEngineState(runId).ports.get(engineId)).toBe(second);
    expect(resolveWorkflowWindowEnginePort(runId, engineId)).toBe(second);
    expect(created).toHaveLength(2);
  });
});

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
