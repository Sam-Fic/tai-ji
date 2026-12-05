/**
 * T1（trunk）：subagent 进程内显式 background:true 生效（与主进程同语义）。
 *
 * 场景（acceptance.md T1）：pi 进程注入 TAIJI_AGENT_SUBAGENT=1（引擎 spawn 链同值，
 * ext-guards isSubagentProcess 等价命中——fact-check A1），prompt 指示后台运行
 * sleep 300，断言：
 *   ① bash 工具结果（RPC 事件流 tool_execution_end）含 task_id / pid / 输出文件路径
 *      且立即返回（回合总时长 « 300s——不等待命令完成）；
 *   ② 自建 dataDir 的 ext-sessions/<sessionId>/background-tasks/registry.json 出现
 *      该 taskId 的 running 条目；
 *   ③ 解除通道：终止后台命令→ registry 条目转终态（exited/orphaned）。bash_kill 工具为
 *      deferred exposure（模型不可直调，taiji 桌面经 codemode 宿主可达），裸 pi CLI 形态下探针以
 *      同语义进程组信号驱动同一被验事实（running 条目 → 终态转移）。
 *
 * 预算护栏：模型轮次超时 240s（< sleep 300——若 background:true 被静默降级为前台
 * 同步等待，本探针必然超时失败，正是要拦截的回归形态）；模型不依 prompt 产生
 * background:true 工具调用时重发指令，上限 3 次尝试。命令为自建 cwd 内短命
 * sleep，不触碰仓库工作区与真实数据目录。
 *
 * 用法：node extensions/universal/base-tool-enhance/probe/subagent-bg-explicit.e2e.mjs
 * 环境变量：PROBE_MODEL=<provider/model> 覆盖探测；PROBE_KEEP=1 保留现场目录。
 */

import {
	assertCheck,
	cleanupProbeRoot,
	createIsolatedAgentDir,
	extractTaskId,
	closeProbeSession,
	killTaskEntry,
	isTerminalState,
	makeProbeRoot,
	pollUntil,
	readAllEntries,
	resolveProbeModel,
	spawnPiSession,
} from "./lib/pi-rpc.mjs";

const MAX_ATTEMPTS = 4; // 真机 LLM 非确定性抖动护栏（断言不变，只放宽重试裕量；2026-12-02 trunk 轮同型 2 次预算实测耗尽）
const PROMPT_TIMEOUT_MS = 150_000;

function buildPrompt() {
	return (
		'Call the bash tool now with exactly these arguments: {"command": "sleep 300", "background": true}. ' +
		'The background argument MUST be a JSON boolean true, not the string "true". ' +
		"Do not run any other command and do not use any other tool. After the tool returns, reply with a one-line summary."
	);
}

/** 一轮后台启动尝试：发 prompt → 校验模型产生了 background:true 的 bash 调用 → 返回判据。 */
async function runBackgroundTurn(pi) {
	const beforeCount = pi.events.length;
	const turnStart = Date.now();
	await pi.sendPrompt(buildPrompt(), PROMPT_TIMEOUT_MS);
	const turnMs = Date.now() - turnStart;

	const legEvents = pi.events.slice(beforeCount);
	const bgStart = legEvents.find(
		(e) =>
			e.type === "tool_execution_start" &&
			e.toolName === "bash" &&
			e?.args?.background === true &&
			String(e?.args?.command ?? "").includes("sleep 300"),
	);
	if (!bgStart) {
		const starts = legEvents.filter((e) => e.type === "tool_execution_start").map((e) => ({ tool: e.toolName, args: e?.args }));
		return {
			compliant: false,
			reason: `no bash tool_execution_start with background:true (starts: ${JSON.stringify(starts)})`,
		};
	}
	const texts = legEvents
		.filter((e) => e.type === "tool_execution_end" && e.toolName === "bash")
		.map((e) => (e.result?.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n"))
		.join("\n");
	// 立即返回判据：回合总时长 « 300s（降级为前台同步等待时 ≥300s，150s 轮次超时
	// 会先拦下；120s 断言覆盖「未超时但显著变慢」的中间形态）
	if (turnMs >= 120_000) {
		return { compliant: false, reason: `turn took ${turnMs}ms — not an immediate background start` };
	}
	return { compliant: true, texts, turnMs };
}

let exitCode = 0;
const root = makeProbeRoot("t1");
let pi;
try {
	root.agentDir = createIsolatedAgentDir(root.root);
	const model = resolveProbeModel();
	console.log(`[t1] model=${model} subagent=TAIJI_AGENT_SUBAGENT=1`);

	pi = spawnPiSession({ root, model, subagent: true });

	// ① 后台启动回执（限次重试护栏）
	let turn = null;
	let lastReason = "";
	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
		try {
			turn = await runBackgroundTurn(pi);
		} catch (err) {
			turn = { compliant: false, reason: err.message };
		}
		if (turn.compliant) break;
		lastReason = turn.reason;
		console.log(`[t1] attempt ${attempt}/${MAX_ATTEMPTS} not compliant: ${lastReason}`);
	}
	if (!turn?.compliant) {
		throw new Error(
			`model did not produce background:true bash call after ${MAX_ATTEMPTS} attempts: ${lastReason}\nstderr: ${pi.stderrTail()}`,
		);
	}

	const taskId = extractTaskId(turn.texts);
	assertCheck(Boolean(taskId), "bash result contains task_id", taskId ?? "(none)");
	assertCheck(/pid:\s*\d+/.test(turn.texts), "bash result contains pid");
	assertCheck(/Output file:/.test(turn.texts), "bash result contains output file path");
	assertCheck(turn.turnMs < 120_000, "turn returned immediately (not waiting sleep 300)", `${turn.turnMs}ms`);
	console.log(`[t1] task_id=${taskId} turnMs=${turn.turnMs}`);

	// ② registry running 条目
	const runningEntry = await pollUntil(
		() => readAllEntries(root.dataDir).find((e) => e.taskId === taskId && e.state === "running"),
		15_000,
		`registry running entry for ${taskId}`,
	);
	assertCheck(runningEntry.state === "running", "registry.json has running entry", `${taskId} state=${runningEntry.state}`);
	console.log(`[t1] registry entry: pid=${runningEntry.pid} state=${runningEntry.state}`);

	// ③ 解除通道：探针按 registry pid 进程组补杀（bash_kill 为 deferred exposure，裸 pi CLI 无 codemode 宿主不可达）
	// → pi 进程内 exit 边沿收尾写终态
	killTaskEntry(runningEntry);
	const terminalEntry = await pollUntil(
		() => readAllEntries(root.dataDir).find((e) => e.taskId === taskId && isTerminalState(e.state)),
		30_000,
		`registry terminal entry for ${taskId}`,
	);
	assertCheck(isTerminalState(terminalEntry.state), "registry entry moved to terminal state after kill", `${taskId} state=${terminalEntry.state}`);
	console.log(`[t1] terminal state=${terminalEntry.state}`);

	console.log("PROBE PASS T1 subagent-bg-explicit");
} catch (err) {
	exitCode = 1;
	console.error(`PROBE FAIL T1 subagent-bg-explicit: ${err.message}`);
	if (pi) {
		console.error(`[t1] stderr tail: ${pi.stderrTail()}`);
		// 失败归因诊断：末段事件类型序 + 全部工具结果文本（区分模型不合规 / 工具报错）
		console.error(`[t1] last events: ${pi.events.slice(-14).map((e) => e.type + (e.toolName ? `:${e.toolName}` : "")).join(",")}`);
		for (const e of pi.events) {
			if (e.type === "tool_execution_end") {
				const t = (e.result?.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join(" | ");
				console.error(`[t1] tool_end ${e.toolName} isError=${e.isError}: ${t.slice(0, 300)}`);
			}
		}
	}
} finally {
	closeProbeSession(pi, root.dataDir);
	cleanupProbeRoot(root.root);
}
process.exit(exitCode);
