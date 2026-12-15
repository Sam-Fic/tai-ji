/**
 * workflow2 域装配点（workflow-redesign trunk）。
 *
 * 被 src/index.ts 组合根消费（mountWorkflow2Domain）：引擎装配 + 工具/命令注册 +
 * 生命周期挂点一次性挂载。不是独立 extension 入口——包入口（根 index.ts）只指向
 * src/index.ts 单一装配点，本域与包内其余域同进程装配。
 *
 * 注册面：3 工具（workflow_run / subagent_batch / workflow_control）+ 2 命令
 * （/workflows / /subagent-model）+ 5 生命周期挂点（session_start / session_shutdown /
 * session_tree / agent_settled / before_agent_start）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { assembleWorkflow2, bindWorkflow2Factory } from "./engine-assembly.ts";
import { registerWorkflow2Commands } from "./commands.ts";
import { setupWorkflow2Lifecycle } from "./lifecycle.ts";
import { registerSubagentBatchTool, registerWorkflowControlTool, registerWorkflowRunTool } from "./tools.ts";

export function mountWorkflow2Domain(pi: ExtensionAPI): void {
	const engine = assembleWorkflow2(pi);
	bindWorkflow2Factory(pi, engine);

	registerWorkflowRunTool(pi);
	registerSubagentBatchTool(pi);
	registerWorkflowControlTool(pi);
	registerWorkflow2Commands(pi);
	setupWorkflow2Lifecycle(pi);
}
