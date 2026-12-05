/**
 * B9（delivery-gate 枝）：交付门禁解除——活跃后台任务显式终止后交付放行。
 *
 * 场景（acceptance.md B9）：与 B8 同一进程内装配形态（真实 bte + structured-output
 * workflow 变体 + 真实 spawnBackgroundTask）。先交付被拒（门禁在场前置验证），再经
 * 真实 bash_kill execute 显式终止该任务（模型可见的管理动作，非进程内私杀），活跃
 * 清单清空（exit 边沿终态化，registry.json exited(reason=killed) 判定权威源）后
 * 同 schema 再次交付 → 放行（非错误结果 + details 承载交付数据本体）。
 *
 * 判定读对外可观察事实：工具返回的错误标记/详情、bash_kill 回执 JSON、registry
 * 终态、槽查询计数。输出文案避开门禁错误标记字面（acceptance 判据 not-contains）。
 *
 * 用法：node extensions/universal/structured-output/probe/delivery-gate-release.e2e.mjs
 * 环境变量：PROBE_KEEP=1 保留现场目录。
 * acceptance 预期：exit:0;not-contains:isError
 */

import {
	assembleGateRig,
	assertCheck,
	cleanupGateProbeRoot,
	isTerminalState,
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
const DELIVERY = { summary: "grounded on collected facts" };
const SESSION_ID = "sess-b9-gate-release";

let exitCode = 0;
const root = makeGateProbeRoot("b9-gate-release");
let rig = null;
try {
	process.env.TAIJI_AGENT_DATA_DIR = root.dataDir;

	rig = await assembleGateRig({ schemaJson: SCHEMA });
	console.log("[b9] rig assembled: bte slot mounted + structured_output workflow variant registered");

	const task = rig.spawnTask({
		command: "sleep 30",
		cwd: root.cwd,
		dataDir: root.dataDir,
		sessionId: SESSION_ID,
		timeoutSec: undefined,
	});
	if (!task.ok) throw new Error(`spawnBackgroundTask failed: ${task.error}`);
	const { taskId, pid } = task.task;
	console.log(`[b9] spawned background task taskId=${taskId} pid=${pid}`);

	await pollUntil(
		() => rig.slotQuery().listActiveBackgroundTasks().length === 1,
		5_000,
		"slot query sees 1 active task",
	);

	// 前置验证：活跃任务在场 → 交付被拒（门禁在场）
	const rejected = await rig.tool.execute("call-b9-premature", { summary: "premature" });
	assertCheck(rejected.isError === true, "gate rejects delivery while task active", `taskId=${taskId}`);
	assertCheck(resultText(rejected).includes("bash_kill"), "rejection carries bash_kill guidance (release leg uses it)");

	// 显式终止：真实 bash_kill execute（模型可见管理动作；ctx 按 pi 真实形状传 sessionManager）
	const killCtx = { sessionManager: { getSessionId: () => SESSION_ID } };
	const kill = await rig.bashKill.execute("call-b9-kill", { task_id: taskId }, undefined, undefined, killCtx);
	const killReceipt = JSON.parse(resultText(kill));
	assertCheck(killReceipt.killed === true, "bash_kill receipt killed=true", resultText(kill).slice(0, 120));
	console.log(`[b9] bash_kill receipt: ${resultText(kill).slice(0, 120)}`);

	// 活跃清单清空（exit 边沿终态化写侧）+ registry 终态（判定权威源，killed）
	await pollUntil(
		() => rig.slotQuery().listActiveBackgroundTasks().length === 0,
		30_000,
		"slot active count drains to 0",
	);
	const terminal = await pollUntil(
		() => readRegistryEntries(root.dataDir).find((e) => e.taskId === taskId && isTerminalState(e.state)),
		30_000,
		"registry terminal entry",
	);
	assertCheck(terminal.reason === "killed", "registry terminal reason=killed", terminal.state);

	// 解除后交付：同 schema 放行，details 承载交付数据本体
	const released = await rig.tool.execute("call-b9-release", DELIVERY);
	assertCheck(released.isError !== true, "delivery released after active tasks cleared (no error flag)");
	assertCheck(resultText(released).includes("Structured output recorded successfully"), "success receipt text present");
	const releasedJson = JSON.stringify(released.details);
	assertCheck(
		releasedJson === JSON.stringify(DELIVERY),
		"released details equal the delivered payload (grounded output recorded)",
		releasedJson ?? "undefined",
	);
	console.log(`[b9] released delivery details: ${releasedJson}`);

	console.log("PROBE PASS B9 delivery-gate-release");
} catch (err) {
	exitCode = 1;
	console.error(`PROBE FAIL B9 delivery-gate-release: ${err.message}`);
	console.error(err.stack);
} finally {
	try {
		rig?.clearTaskStore?.();
	} catch {
		/* rig 可能未装配成功 */
	}
	cleanupGateProbeRoot(root.root);
}
process.exit(exitCode);
