/**
 * B2（bg-enable 枝）：subagent 内后台任务的 bash_output 管理（轻量形态）。
 *
 * 场景（acceptance.md B2）：bash_output 为 exposure:"deferred" 工具（模型不可直调，
 * taiji 桌面经 codemode 宿主可达），裸 pi RPC 结构性不可达——轻量替代 = 进程内驱动
 * 真实工具定义 execute（jiti 装载真实 TS 源码，零 mock），判定读 registry.json 与
 * 对外可观察事实。真机路径（后台任务生命周期、task_id 回执）由 T1 真机覆盖。
 *
 * 步骤：
 *   ① 真实 spawnBackgroundTask 起一个先产出后静默的后台任务（echo 标记 → sleep），
 *      subagent 形态语义由「登记/spawn 链不区分进程形态」承载（本探针进程按 subagent
 *      形态注入 TAIJI_AGENT_SUBAGENT=1——与 T1 真机同值，覆盖进程内全链）。
 *   ② bash_output {task_id} → 断言详情 state=running + output tail 含任务产出标记。
 *   ③ bash_output 省略 task_id（list）→ 断言 {tasks:[...]} 含该任务且 state=running。
 *   ④ registry.json 磁盘条目 running（判定权威源，A8）。
 *   收尾：按 registry pid 进程组补杀 + 终态轮询（exit 边沿收尾同 T1 解除通道）。
 *
 * 用法：node extensions/universal/base-tool-enhance/probe/subagent-bg-output.e2e.mjs
 * 环境变量：PROBE_KEEP=1 保留现场目录。
 */

import { createJiti } from "jiti";
import { readFileSync } from "node:fs";

import {
	assertCheck,
	cleanupProbeRoot,
	isTerminalState,
	killTaskEntry,
	makeProbeRoot,
	pollUntil,
	readAllEntries,
} from "./lib/pi-rpc.mjs";

const jiti = createJiti(import.meta.url);
const { spawnBackgroundTask } = await jiti.import("../src/background/spawn-background.ts");
const { createBashOutputToolDefinition } = await jiti.import("../src/bash-output-tool.ts");
const { clearTaskStoreForTest } = await jiti.import("../src/background/task-store.ts");

const SESSION_ID = "sess-b2-output";
const OUTPUT_MARKER = "hello-b2-probe-output";

let exitCode = 0;
const root = makeProbeRoot("b2");
try {
	// subagent 形态（引擎链同值；进程内全链与真机 T1 同语义）
	process.env.TAIJI_AGENT_SUBAGENT = "1";
	process.env.TAIJI_AGENT_DATA_DIR = root.dataDir;

	const task = spawnBackgroundTask({
		command: `echo ${OUTPUT_MARKER} && sleep 120`,
		cwd: root.cwd,
		dataDir: root.dataDir,
		sessionId: SESSION_ID,
		timeoutSec: undefined,
		maxConcurrent: 8,
	});
	if (!task.ok) throw new Error(`spawnBackgroundTask failed: ${task.error}`);
	const { taskId, pid } = task.task;
	console.log(`[b2] spawned background task taskId=${taskId} pid=${pid} (subagent env injected)`);

	const tool = createBashOutputToolDefinition();
	const ctx = { sessionManager: { getSessionId: () => SESSION_ID } };

	// ② 详情视图：state=running + output tail
	// 先等 echo 产出落盘（条件轮询，确定性信号 = 日志文件含标记），再驱动工具
	const outputFile = task.task.outputFile;
	await pollUntil(
		() => {
			try {
				return readFileSync(outputFile, "utf8").includes(OUTPUT_MARKER);
			} catch {
				return false;
			}
		},
		5_000,
		`task log contains ${OUTPUT_MARKER}`,
	);
	const detailResult = await tool.execute("call-detail", { task_id: taskId }, undefined, undefined, ctx);
	const detailText = detailResult.content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");
	const detail = JSON.parse(detailText);
	assertCheck(detail.state === "running", "bash_output detail state=running", detail.state);
	assertCheck(typeof detail.output === "string", "bash_output detail carries output tail field");
	assertCheck(detail.output.includes(OUTPUT_MARKER), "output tail contains command output", detail.output.slice(0, 120));
	assertCheck(detail.outputFile.endsWith(`${taskId}.log`), "detail outputFile points at task log", detail.outputFile);
	console.log(`[b2] detail: state=${detail.state} output tail ok (${detail.output.trim().split("\n").length} lines)`);

	// ③ list 视图（省略 task_id）：{tasks:[...]} 含该任务
	const listResult = await tool.execute("call-list", {}, undefined, undefined, ctx);
	const listText = listResult.content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");
	const list = JSON.parse(listText);
	assertCheck(Array.isArray(list.tasks) && list.tasks.length > 0, "bash_output list returns tasks array", `${list.tasks?.length} tasks`);
	const row = list.tasks.find((t) => t.task_id === taskId);
	assertCheck(row !== undefined, "list contains the spawned task");
	assertCheck(row.state === "running", "list row state=running", row.state);
	assertCheck(row.command.includes(OUTPUT_MARKER), "list row echoes the command", row.command);
	console.log(`[b2] list: ${list.tasks.length} task(s), target present with state=running`);

	// ④ registry.json 磁盘条目（判定权威源）
	const entry = await pollUntil(
		() => readAllEntries(root.dataDir).find((e) => e.taskId === taskId && e.state === "running"),
		10_000,
		`registry running entry for ${taskId}`,
	);
	assertCheck(entry.pid === pid, "registry entry pid matches spawn receipt", `${entry.pid} vs ${pid}`);
	console.log(`[b2] registry.json running entry confirmed (pid=${entry.pid})`);

	// 收尾：进程组补杀 → 终态轮询（exit 边沿收尾写侧，同 T1 解除通道语义）
	killTaskEntry(entry);
	const terminalEntry = await pollUntil(
		() => readAllEntries(root.dataDir).find((e) => e.taskId === taskId && isTerminalState(e.state)),
		30_000,
		`registry terminal entry for ${taskId}`,
	);
	assertCheck(isTerminalState(terminalEntry.state), "task reached terminal state after kill", `${taskId} state=${terminalEntry.state}`);

	console.log("PROBE PASS B2 subagent-bg-output");
} catch (err) {
	exitCode = 1;
	console.error(`PROBE FAIL B2 subagent-bg-output: ${err.message}`);
	console.error(err.stack);
} finally {
	// 进程内单例表复位（探针进程退出即清，显式调用防 PROBE_KEEP 复跑漂移）
	try {
		clearTaskStoreForTest?.();
	} catch {
		/* 已清 */
	}
	cleanupProbeRoot(root.root);
}
process.exit(exitCode);
