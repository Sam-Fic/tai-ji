

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { setPiHandle } from "@zhushanwen/pi-ext-kit/logger";


import { configureCore } from "@zhushanwen/subagent-core";
import { configureNotifyDomain } from "@zhushanwen/subagent-core";
import { createPiHostServices, createPiNotifyDomainPorts } from "./host/pi-host.ts";


import { SUBAGENT_BG_NOTIFY_CUSTOM_TYPE, SUBAGENT_GROUP_NOTIFY_CUSTOM_TYPE } from "@zhushanwen/extension-protocol";
import { registerDeferredMethod } from "@zhushanwen/extension-protocol/host-bridge";
import { WorkflowOpError } from "@zhushanwen/subagent-core/workflow";

import { setupForkNoticeInjector } from "./injectors/fork-notice.ts";
import { setupModelListInjector } from "./injectors/model-list-injector.ts";
import { setupModelTierListInjector } from "./injectors/model-tiers-injector.ts";
import { setupSubagentListInjector } from "./injectors/subagent-list-injector.ts";
import { setupSubagentsCascadeEvents } from "./subagents-events.ts";
import { setupWorkflowListInjector } from "./injectors/workflow-list-injector.ts";
import { setupModelEvents } from "./model-events.ts";
import { renderBgNotifyMessage } from "./interface/gui/bg-notify-render.ts";
import { renderGroupNotifyMessage } from "./interface/gui/group-notify-render.ts";
import { registerSubagentTool } from "./interface/tool/subagent-tool.ts";
import { registerMessageManageTool } from "./interface/tool/message-manage-tool.ts";

import { registerSubagentsCommand } from "./interface/command/subagents.ts";

import {
  assembleWorkflowNext,
  bindWorkflowNextFactory,
  getWorkflowNextService,
  requireMainSessionId,
  resolveWorkflowModelParams,
  setupWorkflowNextLifecycle,
} from "./workflow/index.ts";
import { registerWorkflowNextCommands } from "./workflow/commands.ts";
import {
  CONTROL_ACTIONS,
  registerWorkflowNextTools,
  runWorkflowControlAction,
  type ControlAction,
  type WorkflowNextDomainDeps,
} from "./workflow/tools.ts";
import { attachWorkflowNextTrayLifecycle, scheduleWorkflowNextTrayPush } from "./workflow/tray.ts";
import { attachSubagentTrayLifecycle } from "./interface/gui/tray-widget.ts";

import { isDispatchedChildProcess, setupChildProcessLifecycle } from "./session-lifecycle.ts";

export default function subagentsWorkflowExtension(pi: ExtensionAPI): void {
  
  
  
  setPiHandle(pi);

  
  
  
  if (isDispatchedChildProcess()) {
    setupChildProcessLifecycle(pi);
    return;
  }

  
  
  configureCore(createPiHostServices());
  
  configureNotifyDomain(createPiNotifyDomainPorts());

  
  
  
  
  
  setupModelEvents(pi);

  
  

  
  
  
  registerSubagentTool(pi);
  
  
  registerMessageManageTool(pi);
  registerSubagentsCommand(pi);
  
  
  
  
  
  setupSubagentsCascadeEvents(pi);
  pi.registerMessageRenderer(SUBAGENT_BG_NOTIFY_CUSTOM_TYPE, renderBgNotifyMessage);
  
  pi.registerMessageRenderer(SUBAGENT_GROUP_NOTIFY_CUSTOM_TYPE, renderGroupNotifyMessage);

  
  
  
  
  setupSubagentListInjector(pi);
  setupWorkflowListInjector(pi);
  setupModelListInjector(pi);
  
  
  
  setupModelTierListInjector(pi);
  
  
  
  
  setupForkNoticeInjector(pi);

  
  
  
  
  
  
  mountWorkflowNextDomain(pi);

  
}


function mountWorkflowNextDomain(pi: ExtensionAPI): void {
  const engine = assembleWorkflowNext();
  bindWorkflowNextFactory(pi, engine);
  const deps: WorkflowNextDomainDeps = {
    getService: () => getWorkflowNextService(),
    getMainSessionId: requireMainSessionId,
    resolveModel: resolveWorkflowModelParams,
  };
  registerWorkflowNextTools(pi, deps);
  registerWorkflowNextCommands(pi, deps);
  
  
  
  registerDeferredMethod("workflow-next", "workflow.control", async (params) => {
    const record = typeof params === "object" && params !== null && !Array.isArray(params)
      ? (params as Record<string, unknown>)
      : {};
    const action = record.action;
    if (typeof action !== "string" || !(CONTROL_ACTIONS as readonly string[]).includes(action)) {
      throw new WorkflowOpError("invalid_params", `workflow.control: unknown action ${String(action)}`);
    }
    const result = await runWorkflowControlAction(deps, {
      action: action as ControlAction,
      ...(typeof record.runId === "string" ? { runId: record.runId } : {}),
      ...(typeof record.model === "string" ? { model: record.model } : {}),
      ...(typeof record.thinkingLevel === "string" ? { thinkingLevel: record.thinkingLevel } : {}),
    });
    return result;
  });
  
  
  attachWorkflowNextTrayLifecycle(pi, deps);
  
  
  setupWorkflowNextLifecycle(pi, { hooks: { scheduleTrayPush: scheduleWorkflowNextTrayPush } });
  
  
  
  
  
  attachSubagentTrayLifecycle(pi);
}


