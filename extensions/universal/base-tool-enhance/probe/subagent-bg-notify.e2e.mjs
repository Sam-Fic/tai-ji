/**
 * B4（bg-enable 枝）：subagent 内后台任务完成通知可达（A17 裁决点）。
 *
 * 场景（acceptance.md B4）：pi 进程注入 TAIJI_AGENT_SUBAGENT=1（subagent 形态），
 * prompt 后台运行 sleep 2，任务自然完成后完成通知经 delivery-port（outbox + steer
 * 档 + 差集重放；port 缺席直发兜底——A16）入账并驱动新 turn；断言 RPC 事件流出现
 * 通知证据（[background-bash] 头行 + taskId + finished）。等待 = 条件轮询上限 60s
 * 裕量（依赖真实模型轮次）。
 *
 * 这是 A17（subagent 内通知可达性，设计最大风险项）的真机裁决点：若 60s 内通知
 * 证据未出现而 registry 终态已落（任务确实结束），如实判定「通知不可达」并输出
 * 失败证据链（事件类型直方图 / 全部文本载荷尾段 / stderr）——这是有效裁决结果，
 * 不是探针故障；降级预案（bash description 补「subagent 内主动 bash_output 查询」
 * 指引）由宿主按裁决另行处置，本探针不为绿灯放宽断言。
 *
 * 预算护栏：模型轮次超时 150s；模型不合规重发上限 4 次（断言不变）。命令为自建
 * cwd 内短命 sleep，不触碰仓库工作区与真实数据目录。
 *
 * 用法：node extensions/universal/base-tool-enhance/probe/subagent-bg-notify.e2e.mjs
 * 环境变量：PROBE_MODEL=<provider/model> 覆盖探测；PROBE_KEEP=1 保留现场目录。
 */

import {
	assertCheck,
	cleanupProbeRoot,
	closeProbeSession,
	createIsolatedAgentDir,
	extractTaskId,
	isTerminalState,
	makeProbeRoot,
	pollUntil,
	readAllEntries,
	resolveProbeModel,
	spawnPiSession,
	toolResultTexts,
	toolStarts,
	writeBteConfig,
} from "./lib/pi-rpc.mjs";

const MAX_ATTEMPTS = 4;
const PROMPT_TIMEOUT_MS = 150_000;
const NOTIFY_WAIT_MS = 60_000;

function buildPrompt() {
	return (
		'Call the bash tool now with exactly these arguments: {"command": "echo notify-b4-marker && sleep 2", "background": true}. ' +
		'The background argument MUST be a JSON boolean true, not the string "true". ' +
		"Do not run any other command and do not use any other tool. After the tool returns, reply with a one-line summary."
	);
}

/** 一轮后台启动尝试：发 prompt → 校验模型产生 background:true 的 bash 调用 → 返回窗口基线。 */
async function runBackgroundTurn(pi) {
	const beforeCount = pi.events.length;
	await pi.sendPrompt(buildPrompt(), PROMPT_TIMEOUT_MS);
	const legEvents = pi.events.slice(beforeCount);
	const start = legEvents.find(
		(e) =>
			e.type === "tool_execution_start" &&
			e.toolName === "bash" &&
			e?.args?.background === true &&
			String(e?.args?.command ?? "").includes("sleep 2"),
	);
	if (!start) {
		const starts = toolStarts(legEvents, "bash").map((e) => e?.args);
		return { compliant: false, reason: `no bash start with background:true (starts: ${JSON.stringify(starts)})` };
	}
	return { compliant: true, texts: toolResultTexts(legEvents, "bash").join("\n"), beforeCount };
}

/** 失败证据链：事件类型直方图 + 全部文本载荷尾段 + stderr（A17 裁决记录用）。 */
function dumpEvidence(pi, sinceCount) {
	const window = pi.events.slice(sinceCount);
	const histogram = {};
	for (const e of window) histogram[e.type] = (histogram[e.type] ?? 0) + 1;
	console.error(`[b4] evidence: event histogram=${JSON.stringify(histogram)}`);
	for (const e of window) {
		const text = e.result?.content?.filter((b) => b.type === "text").map((b) => b.text ?? "").join(" | ")
			?? (typeof e.payload?.content === "string" ? e.payload.content : "");
		if (text) console.error(`[b4] evidence event ${e.type}${e.toolName ? `:${e.toolName}` : ""}: ${text.slice(0, 200)}`);
	}
	console.error(`[b4] evidence stderr tail: ${pi.stderrTail()}`);
}

let exitCode = 0;
const root = makeProbeRoot("b4");
let pi;
try {
	root.agentDir = createIsolatedAgentDir(root.root);
	const model = resolveProbeModel();
	console.log(`[b4] model=${model} subagent=TAIJI_AGENT_SUBAGENT=1`);
	writeBteConfig(root.agentDir, { disableBuiltinForcePatterns: true });

	pi = spawnPiSession({ root, model, subagent: true });

	let turn = null;
	let lastReason = "";
	let beforeCount = 0;
	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
		try {
			turn = await runBackgroundTurn(pi);
		} catch (err) {
			turn = { compliant: false, reason: err.message };
		}
		if (turn.compliant) {
			beforeCount = turn.beforeCount;
			break;
		}
		lastReason = turn.reason;
		console.log(`[b4] attempt ${attempt}/${MAX_ATTEMPTS} not compliant: ${lastReason}`);
	}
	if (!turn?.compliant) {
		throw new Error(`model did not produce background:true bash call after ${MAX_ATTEMPTS} attempts: ${lastReason}\nstderr: ${pi.stderrTail()}`);
	}
	const taskId = extractTaskId(turn.texts);
	assertCheck(Boolean(taskId), "bash result contains task_id", taskId ?? "(none)");
	console.log(`[b4] background task started taskId=${taskId}, waiting for natural completion + notify`);

	// 任务自然完成（registry 终态先行——通知判据的事实前提）
	const terminalEntry = await pollUntil(
		() => readAllEntries(root.dataDir).find((e) => e.taskId === taskId && isTerminalState(e.state)),
		30_000,
		`registry terminal entry for ${taskId}`,
	);
	assertCheck(terminalEntry.reason === "natural" && terminalEntry.exitCode === 0, "task exited naturally with code 0", `reason=${terminalEntry.reason} exit=${terminalEntry.exitCode}`);
	console.log(`[b4] task finished naturally (state=${terminalEntry.state} exit=0), polling for notification evidence (≤${NOTIFY_WAIT_MS / 1000}s)`);

	// A17 裁决点：通知证据 = 事件流 JSON 含 [background-bash] 头行 + taskId + finished
	let notifySeen = false;
	try {
		await pollUntil(() => {
			const blob = JSON.stringify(pi.events.slice(beforeCount));
			return blob.includes("[background-bash]") && blob.includes(taskId) && blob.includes("finished");
		}, NOTIFY_WAIT_MS, `notification evidence for ${taskId} ([background-bash] + finished)`);
		notifySeen = true;
	} catch (err) {
		console.error(`[b4] notification evidence NOT observed within ${NOTIFY_WAIT_MS / 1000}s — dumping failure evidence chain (A17 verdict material):`);
		dumpEvidence(pi, beforeCount);
	}
	assertCheck(notifySeen, "completion notification reachable in subagent process (steer message with [background-bash] + finished + taskId)");

	console.log("PROBE PASS B4 subagent-bg-notify");
} catch (err) {
	exitCode = 1;
	const verdictNote = err.message.includes("notification reachable")
		? "（A17 有效裁决：subagent 进程内完成通知不可达——非环境故障，证据链见上）"
		: "";
	console.error(`PROBE FAIL B4 subagent-bg-notify: ${err.message}${verdictNote}`);
	if (pi && !err.message.includes("notification reachable")) {
		console.error(`[b4] last events: ${pi.events.slice(-14).map((e) => e.type + (e.toolName ? `:${e.toolName}` : "")).join(",")}`);
	}
} finally {
	closeProbeSession(pi, root.dataDir);
	cleanupProbeRoot(root.root);
}
process.exit(exitCode);
