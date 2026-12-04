/**
 * D1-1 断言腿（终态未收取也算未收集）：进程内装配真实 bte + structured-output，
 * 起一个 **exit 1 自然退出** 的短命令（不是 kill，正是攻击报告 gap1 的形态），
 * 等 exit 边沿终态化后：
 *   A) 未收取 → 交付必须被拒（expired: isError + 文案含 finished-but-never-read 标记）；
 *   B) 真实 bash_output 详情读取该任务（收取动作）→ 同 schema 交付放行。
 *
 * 未收取件的构造（N1 后的口径）：**通知送达即算接收**（notify.ts 主路径写
 * resultSettledAt），所以「跑完没读」的现形态 = 通知未被送出（投递拒收 / 通道失效）。
 * 本探针用 notifyUnavailable 把两条投递通道都置为失败，构造生产上真实残存的未读窗口；
 * 「通知已送达就放行」那条腿由 delivery-gate-notified.e2e.mjs 锁定。
 *
 * 判定读对外可观察事实：工具返回错误标记与文案、槽两态计数、registry 终态。
 * 用法：node extensions/universal/structured-output/probe/delivery-gate-finished.e2e.mjs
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
const DELIVERY = { summary: "grounded on the read result" };
const SESSION_ID = "sess-d1-gate-finished";

let exitCode = 0;
const root = makeGateProbeRoot("d1-gate-finished");
let rig = null;
try {
	process.env.TAIJI_AGENT_DATA_DIR = root.dataDir;

	rig = await assembleGateRig({ schemaJson: SCHEMA, notifyUnavailable: true });

	// 失败的自然退出：exit 1，模型从未读它的输出
	const task = rig.spawnTask({
		command: "exit 1",
		cwd: root.cwd,
		dataDir: root.dataDir,
		sessionId: SESSION_ID,
		timeoutSec: undefined,
	});
	if (!task.ok) throw new Error(`spawnBackgroundTask failed: ${task.error}`);
	const { taskId } = task.task;
	console.log(`[d1] spawned failing task taskId=${taskId}`);

	// exit 边沿终态化（事件驱动，条件轮询；非盲等）
	const terminal = await pollUntil(
		() => readRegistryEntries(root.dataDir).find((e) => e.taskId === taskId && isTerminalState(e.state)),
		10_000,
		"registry terminal entry",
	);
	assertCheck(terminal.exitCode === 1, "task exited with code 1 (failed run, not a kill)", String(terminal.exitCode));
	assertCheck(rig.slotQuery().listActiveBackgroundTasks().length === 0, "no active task left (only the finished-unread leg matters)");
	assertCheck(
		rig.slotQuery().listUnsettledCompletedTasks().map((t) => t.taskId).includes(taskId),
		"finished-but-unread task is visible on the unsettled leg",
		taskId,
	);

	// A) 未收取 → 拒绝
	const rejected = await rig.tool.execute("call-d1-premature", { summary: "tests all passed" });
	const rejectedText = resultText(rejected);
	assertCheck(rejected.isError === true, "finished-but-unread task blocks delivery (D1-1)", `taskId=${taskId}`);
	assertCheck(rejectedText.includes("finished but never read"), "rejection names the finished-but-unread leg", rejectedText.slice(0, 200));
	assertCheck(rejectedText.includes(taskId), "rejection lists the task id");
	console.log(`[d1] rejection head: ${rejectedText.slice(0, 200)}...`);

	// B) 真实 bash_output 详情读取（收取）→ 放行
	const output = rig.bashOutput ?? null;
	if (output === null) throw new Error("rig: bash_output tool definition missing");
	const read = await output.execute(
		"call-d1-read",
		{ task_id: taskId },
		undefined,
		undefined,
		{ sessionManager: { getSessionId: () => SESSION_ID } },
	);
	const detail = JSON.parse(resultText(read));
	assertCheck(detail.state === "exited", "bash_output detail read returns the exited task", detail.state);
	assertCheck(rig.slotQuery().listUnsettledCompletedTasks().length === 0, "reading the detail settles the result face");

	const released = await rig.tool.execute("call-d1-release", DELIVERY);
	assertCheck(released.isError !== true, "delivery released after reading the finished task's result");
	assertCheck(JSON.stringify(released.details) === JSON.stringify(DELIVERY), "released details equal the delivered payload");

	console.log("PROBE PASS D1-1 delivery-gate-finished-unread");
} catch (err) {
	exitCode = 1;
	console.error(`PROBE FAIL D1-1 delivery-gate-finished-unread: ${err.message}`);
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
