/**
 * B3（bg-enable 枝）：subagent 内后台任务的 bash_kill 终止（轻量形态）。
 *
 * 场景（acceptance.md B3）：bash_kill 为 exposure:"deferred" 工具（模型不可直调，
 * taiji 桌面经 codemode 宿主可达），裸 pi RPC 结构性不可达——轻量替代 = 进程内驱动
 * 真实工具定义 execute（jiti 装载真实 TS 源码，零 mock），判定读 registry.json 终态
 * 与 pid 死亡。真机路径（后台任务生命周期）由 T1/T2 覆盖。
 *
 * 步骤（subagent 形态 env 注入，与 T1 真机同值）：
 *   ① 真实 spawnBackgroundTask 起 sleep 300 长任务；
 *   ② bash_kill {task_id} → 断言返回 killed=true（kill 语义 = 整进程组）；
 *   ③ registry.json 条目转终态（exited，reason=killed——exit 边沿收尾单点）；
 *   ④ 命令进程组死（kill(-pgid, 0) ESRCH）。
 *
 * 用法：node extensions/universal/base-tool-enhance/probe/subagent-bg-kill.e2e.mjs
 * 环境变量：PROBE_KEEP=1 保留现场目录。
 */

import { createJiti } from "jiti";

import {
	assertCheck,
	cleanupProbeRoot,
	isTerminalState,
	makeProbeRoot,
	pollUntil,
	readAllEntries,
} from "./lib/pi-rpc.mjs";

const jiti = createJiti(import.meta.url);
const { spawnBackgroundTask } = await jiti.import("../src/background/spawn-background.ts");
const { createBashKillToolDefinition } = await jiti.import("../src/bash-kill-tool.ts");
const { clearTaskStoreForTest } = await jiti.import("../src/background/task-store.ts");

const SESSION_ID = "sess-b3-kill";

/** pid 存活判定（负 pid = 进程组整体；ESRCH = 死）。 */
function isGroupAlive(pid) {
	try {
		process.kill(-pid, 0);
		return true;
	} catch {
		return false;
	}
}

let exitCode = 0;
const root = makeProbeRoot("b3");
try {
	process.env.TAIJI_AGENT_SUBAGENT = "1";
	process.env.TAIJI_AGENT_DATA_DIR = root.dataDir;

	const spawned = spawnBackgroundTask({
		command: "sleep 300",
		cwd: root.cwd,
		dataDir: root.dataDir,
		sessionId: SESSION_ID,
		timeoutSec: undefined,
		maxConcurrent: 8,
	});
	if (!spawned.ok) throw new Error(`spawnBackgroundTask failed: ${spawned.error}`);
	const { taskId, pid } = spawned.task;
	console.log(`[b3] spawned sleep 300 task taskId=${taskId} pid=${pid} (subagent env injected)`);

	// bash_kill 真实 execute（kill 前置校验链全真：pid 判活 + pidStartTime 匹配）
	const tool = createBashKillToolDefinition();
	const ctx = { sessionManager: { getSessionId: () => SESSION_ID } };
	const killResult = await tool.execute("call-kill", { task_id: taskId }, undefined, undefined, ctx);
	const killText = killResult.content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");
	const killReceipt = JSON.parse(killText);
	assertCheck(killReceipt.killed === true, "bash_kill returns killed=true", killText.slice(0, 160));
	console.log(`[b3] bash_kill receipt: killed=true reason=${JSON.stringify(killReceipt.reason)}`);

	// registry 终态（exited，reason=killed——exit 边沿收尾单点归属，kill 不直写终态）
	const terminalEntry = await pollUntil(
		() => readAllEntries(root.dataDir).find((e) => e.taskId === taskId && isTerminalState(e.state)),
		30_000,
		`registry terminal entry for ${taskId}`,
	);
	assertCheck(terminalEntry.state === "exited", "registry entry exited", terminalEntry.state);
	assertCheck(terminalEntry.reason === "killed", "registry entry reason=killed", terminalEntry.reason);
	console.log(`[b3] registry terminal: state=${terminalEntry.state} reason=${terminalEntry.reason}`);

	// 命令进程组死（kill 语义 = 整进程组）
	assertCheck(!isGroupAlive(pid), "command process group is dead", `pgid=${pid}`);

	console.log("PROBE PASS B3 subagent-bg-kill");
} catch (err) {
	exitCode = 1;
	console.error(`PROBE FAIL B3 subagent-bg-kill: ${err.message}`);
} finally {
	try {
		clearTaskStoreForTest?.();
	} catch {
		/* 已清 */
	}
	cleanupProbeRoot(root.root);
}
process.exit(exitCode);
