/**
 * B8（delivery-gate 枝）：workflow 交付门禁——活跃后台任务未清空时拒绝交付。
 *
 * 场景（acceptance.md B8）：进程内装配真实 bte + structured-output（PI_WORKFLOW_SCHEMA
 * 注入权威 schema，参照 src/index.ts 的 env 消费形态经真实 default(pi) 装配），
 * 真实 spawnBackgroundTask 起一个短 sleep（单例表活跃条目经进程级槽可达），调
 * structured_output workflow 变体 execute 交付 → 断言被拒（错误标记 + 文案含
 * bash_output 收取指引与 bash_kill 终止指引 + 活跃任务 taskId 清单在场）。
 *
 * 判定读对外可观察事实：工具返回的错误标记与文案内容（模型可见面）+ 槽查询计数。
 * 真机路径（pi RPC 会话内模型驱动）由真机 case 承担；本探针锁门禁机制本体。
 *
 * 用法：node extensions/universal/structured-output/probe/delivery-gate-reject.e2e.mjs
 * 环境变量：PROBE_KEEP=1 保留现场目录。
 * acceptance 预期：exit:0;contains:bash_output
 */

import {
	assembleGateRig,
	assertCheck,
	cleanupGateProbeRoot,
	isTerminalState,
	killEntryByPid,
	makeGateProbeRoot,
	pollUntil,
	readRegistryEntries,
	resultText,
} from "./lib/gate-rig.mjs";

const SCHEMA = JSON.stringify({
	type: "object",
	properties: { summary: { type: "string" } },
	required: ["summary"],
});
const SESSION_ID = "sess-b8-gate-reject";

let exitCode = 0;
const root = makeGateProbeRoot("b8-gate-reject");
let rig = null;
try {
	// 探针自建 dataDir（registry 树隔离；本进程即真实执行进程）
	process.env.TAIJI_AGENT_DATA_DIR = root.dataDir;

	rig = await assembleGateRig({ schemaJson: SCHEMA });
	console.log("[b8] rig assembled: bte slot mounted + structured_output workflow variant registered");

	// 真实后台任务（短 sleep）：单例表活跃条目 → 槽查询可达
	const task = rig.spawnTask({
		command: "sleep 30",
		cwd: root.cwd,
		dataDir: root.dataDir,
		sessionId: SESSION_ID,
		timeoutSec: undefined,
	});
	if (!task.ok) throw new Error(`spawnBackgroundTask failed: ${task.error}`);
	const { taskId, pid } = task.task;
	console.log(`[b8] spawned background task taskId=${taskId} pid=${pid}`);

	await pollUntil(
		() => rig.slotQuery().listActiveBackgroundTasks().length === 1,
		5_000,
		"slot query sees 1 active task",
	);
	assertCheck(
		rig.slotQuery().listActiveBackgroundTasks()[0]?.taskId === taskId,
		"slot lists the spawned task (bte assembly → singleton table → slot)",
		taskId,
	);

	// 交付：活跃任务在场 → 拒绝
	const reject = await rig.tool.execute("call-b8-deliver", { summary: "premature conclusion" });
	const rejectText = resultText(reject);
	assertCheck(reject.isError === true, "delivery rejected while background task active", `taskId=${taskId}`);
	assertCheck(rejectText.includes("bash_output"), "guidance names bash_output (collect leg)", rejectText.slice(0, 160));
	assertCheck(rejectText.includes("bash_kill"), "guidance names bash_kill (explicit-abandon leg)");
	assertCheck(rejectText.includes(taskId), "rejection lists the active task id", taskId);
	assertCheck(
		reject.details === undefined,
		"rejected delivery carries no structured details (not consumable as parsed output)",
	);
	console.log(`[b8] rejection text head: ${rejectText.slice(0, 140)}...`);

	// registry.json 活跃条目（判定权威源在场）
	await pollUntil(
		() => readRegistryEntries(root.dataDir).some((e) => e.taskId === taskId && e.state === "running"),
		10_000,
		"registry running entry",
	);
	console.log("[b8] registry.json running entry confirmed");

	console.log("PROBE PASS B8 delivery-gate-reject");
} catch (err) {
	exitCode = 1;
	console.error(`PROBE FAIL B8 delivery-gate-reject: ${err.message}`);
	console.error(err.stack);
} finally {
	// 收尾：活跃任务补杀（进程组）→ 终态轮询（exit 边沿写侧）→ 单例表复位 → 现场清理
	try {
		for (const entry of readRegistryEntries(root.dataDir)) {
			if (!isTerminalState(entry.state)) killEntryByPid(entry.pid);
		}
		await pollUntil(
			() => readRegistryEntries(root.dataDir).every((e) => isTerminalState(e.state)),
			30_000,
			"all registry entries terminal",
		);
	} catch (err) {
		console.log(`[b8] cleanup poll: ${err.message}`);
	}
	try {
		rig?.clearTaskStore?.();
	} catch {
		/* rig 可能未装配成功 */
	}
	cleanupGateProbeRoot(root.root);
}
process.exit(exitCode);
