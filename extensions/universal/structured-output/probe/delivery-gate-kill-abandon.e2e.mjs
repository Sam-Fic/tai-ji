/**
 * N2 断言腿（bash_kill 对已结束任务也算显式放弃）：真实 bte + structured-output 进程内
 * 装配。形态构造刻意绕开完成通知：直驱单例表登记 + 终态化（模拟「通知尚未送达 /
 * 送达失败」的已退出未读窗口），此时未收取面只剩 bash_kill / 详情读取两条解除通道：
 *   A) 退出未读 → 门禁拒绝；
 *   B) bash_kill 返回 killed:false + 「结果已标记放弃」，不谎报发出 kill 信号；
 *   C) 同 schema 交付放行 —— 文案承诺的第二条解除通道在「已退出未读」形态可用。
 *
 * N2 修复前：bash_kill 走 already exited 早退，不写处置事实 → C 必红（门禁仍 BLOCKED）。
 *
 * 用法：node extensions/universal/structured-output/probe/delivery-gate-kill-abandon.e2e.mjs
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
const DELIVERY = { summary: "grounded after abandoning the finished result" };
const SESSION_ID = "sess-n2-kill-abandon";

let exitCode = 0;
const root = makeGateProbeRoot("n2-kill-abandon");
let rig = null;
try {
	process.env.TAIJI_AGENT_DATA_DIR = root.dataDir;

	rig = await assembleGateRig({ schemaJson: SCHEMA, notifyUnavailable: true });

	// 已退出未读的窗口形态：真实 spawn + exit 边沿终态化，但通知通道失效（投递永远
	// 无回执 → resultSettledAt 保持缺省）。N1 修复后「通知送达即收取」，因此未读形态
	// 只能由不送达构造——这也正是 N2 要覆盖的实形态：结果在手但未看。
	const task = rig.spawnTask({
		command: "exit 1",
		cwd: root.cwd,
		dataDir: root.dataDir,
		sessionId: SESSION_ID,
		timeoutSec: undefined,
	});
	if (!task.ok) throw new Error(`spawnBackgroundTask failed: ${task.error}`);
	const { taskId } = task.task;
	console.log(`[n2] spawned failing task taskId=${taskId} (notify channel unavailable)`);

	// exit 边沿终态化（事件驱动，条件轮询）
	await pollUntil(
		() => readRegistryEntries(root.dataDir).find((e) => e.taskId === taskId && isTerminalState(e.state)),
		10_000,
		"registry terminal entry",
	);

	// A) 已结束未读 → 拒绝（未收取面主体形态）
	const blocked = await rig.tool.execute("call-n2-blocked", { summary: "premature" });
	assertCheck(blocked.isError === true, "finished-but-unread task blocks delivery before the kill call");

	// B) bash_kill 显式放弃（不读详情，走唯一另一条解除通道）
	const killCtx = { sessionManager: { getSessionId: () => SESSION_ID } };
	const kill = await rig.bashKill.execute("call-n2-kill", { task_id: taskId }, undefined, undefined, killCtx);
	const killJson = JSON.parse(resultText(kill));
	assertCheck(killJson.killed === false, "no kill signal is claimed on an already-finished task", JSON.stringify(killJson));
	assertCheck(
		String(killJson.reason).includes("result marked as abandoned"),
		"reply states the result was marked abandoned",
		String(killJson.reason),
	);

	// C) 门禁放行
	const released = await rig.tool.execute("call-n2-release", DELIVERY);
	assertCheck(
		released.isError !== true,
		"delivery released after bash_kill abandoned the finished result (N2)",
		resultText(released).slice(0, 200),
	);
	assertCheck(JSON.stringify(released.details) === JSON.stringify(DELIVERY), "released details equal the delivered payload");

	console.log("PROBE PASS N2 delivery-gate-kill-abandon");
} catch (err) {
	exitCode = 1;
	console.error(`PROBE FAIL N2 delivery-gate-kill-abandon: ${err.message}`);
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
