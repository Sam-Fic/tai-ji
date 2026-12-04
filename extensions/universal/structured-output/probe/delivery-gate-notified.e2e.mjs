/**
 * N1 断言腿（通知送达即算处置）：真实 bte + structured-output 进程内装配，起一个
 * 自然退出、结果从未被读的失败任务，等在册通知送达后才调门禁：
 *   A) 通知确实已入队（port 受理 + host.sendMessage 收到含 exit code / tail 的消息）；
 *   B) 槽的未收取面已清空（拒绝文案承诺的主线「等通知」真的能解除门禁）；
 *   C) 同 schema 交付放行。
 *
 * 与 D1-1 探针（delivery-gate-finished.e2e.mjs）的差别：那条只在「未送达 / 未读」
 * 形态断言拒绝，本探针断言「通知到手后同一形态放行」——N1 修复前这条必然红。
 *
 * 用法：node extensions/universal/structured-output/probe/delivery-gate-notified.e2e.mjs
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
const DELIVERY = { summary: "grounded on the completion notification" };
const SESSION_ID = "sess-n1-gate-notified";

let exitCode = 0;
const root = makeGateProbeRoot("n1-gate-notified");
let rig = null;
try {
	process.env.TAIJI_AGENT_DATA_DIR = root.dataDir;

	rig = await assembleGateRig({ schemaJson: SCHEMA });

	const task = rig.spawnTask({
		command: "exit 1",
		cwd: root.cwd,
		dataDir: root.dataDir,
		sessionId: SESSION_ID,
		timeoutSec: undefined,
	});
	if (!task.ok) throw new Error(`spawnBackgroundTask failed: ${task.error}`);
	const { taskId } = task.task;
	console.log(`[n1] spawned failing task taskId=${taskId}`);

	// exit 边沿终态化 + 完成通知入账（事件驱动，条件轮询）
	const terminal = await pollUntil(
		() => readRegistryEntries(root.dataDir).find((e) => e.taskId === taskId && isTerminalState(e.state)),
		10_000,
		"registry terminal entry",
	);
	assertCheck(terminal.exitCode === 1, "task exited with code 1 (failed run, not a kill)", String(terminal.exitCode));

	// A) 通知送达事实：槽的未收取面在该任务上已清空（通知含命令/退出码/tail）
	const settled = await pollUntil(
		() => !rig.slotQuery().listUnsettledCompletedTasks().map((t) => t.taskId).includes(taskId),
		10_000,
		"notification delivery marks the result face as collected",
	);
	assertCheck(settled === true, "delivered completion notification settles the result face (N1)");
	assertCheck(
		rig.slotQuery().listUnsettledCompletedTasks().length === 0,
		"no uncollected result left after the notification",
	);

	// B) 门禁放行（文案承诺的主线真的可执行）
	const released = await rig.tool.execute("call-n1-release", DELIVERY);
	const releasedText = resultText(released);
	assertCheck(
		released.isError !== true,
		"delivery released after the completion notification arrived (no tool call needed)",
		releasedText.slice(0, 200),
	);
	assertCheck(JSON.stringify(released.details) === JSON.stringify(DELIVERY), "released details equal the delivered payload");

	console.log("PROBE PASS N1 delivery-gate-notified");
} catch (err) {
	exitCode = 1;
	console.error(`PROBE FAIL N1 delivery-gate-notified: ${err.message}`);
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
