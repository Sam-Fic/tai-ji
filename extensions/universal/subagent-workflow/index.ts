/**
 * subagent-workflow Extension — 入口分流（workflow-redesign branch-host-projection）。
 *
 * 并存过渡形态（trunk 登记）：workflow2 独立入口（src/workflow2/index.ts）与旧域装配
 * （src/index.ts 的 LauncherDeps）互斥——同进程双载会双注册 workflow_run /
 * workflow_control / subagent_batch 工具名。本入口按 env 分流：
 *
 * - `TAIJI_WORKFLOW2=1` → workflow2 入口（三工具两命令 + workflow2 托盘件）；
 * - 其余 → 旧域入口（现状不变，切换收口归 branch-cleanup-legacy 删除旧臂）。
 *
 * 分流理由：B11/B12 真机探针经 dev 实例（桌面装配链装载本扩展 staged bundle）驱动
 * workflow2 run——桌面无法传 `pi --extension`，env 是唯一可控切换面（verify-taiji
 * createInstance extraEnv 注入）；旧域默认保持，非探针用户零行为变化。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import workflow2Extension from "./src/workflow2/index.ts";
import legacyExtension from "./src/index.ts";

export default function subagentsWorkflowExtension(pi: ExtensionAPI): void {
	if (process.env.TAIJI_WORKFLOW2 === "1") {
		workflow2Extension(pi);
		return;
	}
	legacyExtension(pi);
}
