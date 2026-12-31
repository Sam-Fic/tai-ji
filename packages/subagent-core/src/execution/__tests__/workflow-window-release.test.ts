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
