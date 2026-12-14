/**
 * workflow2 独立扩展入口（workflow-redesign trunk）。
 *
 * trunk 并存过渡形态：本入口作为**独立 pi extension** 装载（`pi --extension <本文件>`
 *），与旧 workflow 域（src/index.ts 的 LauncherDeps 装配）互斥加载——同进程双载会双
 * 注册 workflow_run / workflow_control / subagent_batch 工具名，因此探针与过渡期
 * 用户只挂本入口，旧域挂旧入口。合入后的切换（旧 index.ts 按 env 分流）归
 * branch-cleanup-legacy。
 *
 * 注册面：3 工具（workflow_run / subagent_batch / workflow_control）+ 2 命令
 * （/workflows / /subagent-model）+ 5 生命周期挂点（session_start / session_shutdown /
 * session_tree / agent_settled / before_agent_start）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { assembleWorkflow2, bindWorkflow2Factory } from "./engine-assembly.ts";
import { installLegacyScriptBridge } from "./legacy-script-bridge.ts";
import { registerWorkflow2Commands } from "./commands.ts";
import { setupWorkflow2Lifecycle } from "./lifecycle.ts";
import { registerSubagentBatchTool, registerWorkflowControlTool, registerWorkflowRunTool } from "./tools.ts";

export default function workflow2Extension(pi: ExtensionAPI): void {
	const engine = assembleWorkflow2(pi);
	// legacy 兼容桥（G6）：仓外现役产物（merge.js / dev-merge-gates.js / pr-lifecycle.js）
	// 仍用 registerAskSchemas + agent(n,p).ask 链式，桥在实例上单点包装 startRun（幂等）；
	// 非 legacy 脚本零注入零开销。详见 legacy-script-bridge.ts。
	installLegacyScriptBridge(engine);
	bindWorkflow2Factory(pi, engine);

	registerWorkflowRunTool(pi);
	registerSubagentBatchTool(pi);
	registerWorkflowControlTool(pi);
	registerWorkflow2Commands(pi);
	setupWorkflow2Lifecycle(pi);
}
