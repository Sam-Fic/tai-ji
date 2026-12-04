/**
 * B10（orphan-reap 枝）：subagent 内后台任务的属主优雅退出收殓（真机形态）。
 *
 * 场景（acceptance.md B10）：pi 进程注入 TAIJI_AGENT_SUBAGENT=1，prompt 指示后台
 * 运行 sleep 300，registry 出现 running 条目后以**外部单发 SIGTERM**（kill -TERM，
 * 绝不跟随 SIGKILL——引擎 abort 链是 SIGTERM+SIGKILL 背靠背无等待窗，属 B11 通道
 * 形态，D2 证实）杀该 pi 进程，断言：
 *   ① SIGTERM 前置：registry running 条目在场 + 后台命令进程组活；
 *   ② pi 进程退出（rpc-mode 自有 SIGTERM → shutdown → process.exit；bte SIGTERM
 *      handler 只收殓不 exit，A10）；
 *   ③ 跨会话成立（属主已死后检查）：后台命令进程死（pid/进程组消失）；
 *   ④ registry 条目转 exited(process-exit)——process-exit-guard 同步 kill-tree +
 *      registry 原子写（挂 process.once("SIGTERM") + process.on("exit")，幂等）。
 *
 * 预算护栏：模型轮次超时 150s（< sleep 300——若 background:true 被降级为前台同步
 * 等待，本探针必然超时失败，正是 D14 回归信号）；模型不依 prompt 产生 background:true
 * 工具调用时重发指令，上限 4 次尝试。命令为自建 cwd 内短命 sleep，不触碰仓库工作区
 * 与真实数据目录。
 *
 * 用法：node extensions/universal/base-tool-enhance/probe/subagent-bg-orphan-graceful.e2e.mjs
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
} from "./lib/pi-rpc.mjs";

const MAX_ATTEMPTS = 4; // 真机 LLM 非确定性抖动护栏（同 T1 形态）
const PROMPT_TIMEOUT_MS = 150_000;
const PI_EXIT_TIMEOUT_MS = 90_000; // pi rpc-mode SIGTERM → shutdown → exit 的自然完成窗

function buildPrompt() {
	return (
		'Call the bash tool now with exactly these arguments: {"command": "sleep 300", "background": true}. ' +
		'The background argument MUST be a JSON boolean true, not the string "true". ' +
		"Do not run any other command and do not use any other tool. After the tool returns, reply with a one-line summary."
	);
}

/** pid 存活判定（负 pid = 进程组整体；ESRCH = 死）。 */
function isGroupAlive(pid) {
	try {
		process.kill(-pid, 0);
		return true;
	} catch {
		return false;
	}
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
		const starts = legEvents
			.filter((e) => e.type === "tool_execution_start")
			.map((e) => ({ tool: e.toolName, args: e?.args }));
		return {
			compliant: false,
			reason: `no bash tool_execution_start with background:true (starts: ${JSON.stringify(starts)})`,
		};
	}
	const texts = legEvents
		.filter((e) => e.type === "tool_execution_end" && e.toolName === "bash")
		.map((e) => (e.result?.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n"))
		.join("\n");
	// 立即返回判据：降级为前台同步等待时回合 ≥300s（150s 轮次超时先拦下）
	if (turnMs >= 120_000) {
		return { compliant: false, reason: `turn took ${turnMs}ms — not an immediate background start` };
	}
	return { compliant: true, texts, turnMs };
}

let exitCode = 0;
const root = makeProbeRoot("b10");
let pi;
try {
	root.agentDir = createIsolatedAgentDir(root.root);
	const model = resolveProbeModel();
	console.log(`[b10] model=${model} subagent=TAIJI_AGENT_SUBAGENT=1`);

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
		console.log(`[b10] attempt ${attempt}/${MAX_ATTEMPTS} not compliant: ${lastReason}`);
	}
	if (!turn?.compliant) {
		throw new Error(
			`model did not produce background:true bash call after ${MAX_ATTEMPTS} attempts: ${lastReason}\nstderr: ${pi.stderrTail()}`,
		);
	}
	const taskId = extractTaskId(turn.texts);
	assertCheck(Boolean(taskId), "bash result contains task_id", taskId ?? "(none)");
	console.log(`[b10] task_id=${taskId} turnMs=${turn.turnMs}`);

	// ② SIGTERM 前置：registry running 条目 + 命令进程组活（发信号时序保证）
	const runningEntry = await pollUntil(
		() => readAllEntries(root.dataDir).find((e) => e.taskId === taskId && e.state === "running"),
		15_000,
		`registry running entry for ${taskId}`,
	);
	const taskPid = runningEntry.pid;
	assertCheck(isGroupAlive(taskPid), "background command process group alive before SIGTERM", `pgid=${taskPid}`);
	console.log(`[b10] registry running entry: pid=${taskPid} state=${runningEntry.state}`);

	// ③ 外部单发 SIGTERM 杀属主 pi（kill -TERM，绝不跟随 SIGKILL——B10 只验优雅通道）
	console.log(`[b10] sending single SIGTERM to pi process pid=${pi.child.pid}`);
	pi.child.kill("SIGTERM");

	// ④ 等属主 pi 进程退出（探针等 pi 进程退出后再轮询 registry——跨会话检查时序）
	await pollUntil(
		() => pi.child.exitCode !== null || pi.child.signalCode !== null,
		PI_EXIT_TIMEOUT_MS,
		`pi process exit after SIGTERM (exitCode=${pi.child.exitCode} signalCode=${pi.child.signalCode})`,
	);
	console.log(
		`[b10] pi process exited: exitCode=${pi.child.exitCode} signalCode=${pi.child.signalCode} (owner dead — cross-session checks follow)`,
	);

	// ⑤ 后台命令进程死（process-exit-guard kill-tree 整组收殓）
	await pollUntil(
		() => !isGroupAlive(taskPid),
		15_000,
		`background command process group death for pid=${taskPid}`,
	);
	assertCheck(!isGroupAlive(taskPid), "background command process group is dead", `pgid=${taskPid}`);
	console.log(`[b10] background command process dead: pgid=${taskPid}`);

	// ⑥ registry 条目转 exited(process-exit)
	const terminalEntry = await pollUntil(
		() => readAllEntries(root.dataDir).find((e) => e.taskId === taskId && isTerminalState(e.state)),
		15_000,
		`registry terminal entry for ${taskId}`,
	);
	assertCheck(terminalEntry.state === "exited", "registry entry exited", terminalEntry.state);
	assertCheck(terminalEntry.reason === "process-exit", "registry entry reason=process-exit", terminalEntry.reason);
	console.log(`[b10] registry terminal: state=${terminalEntry.state} reason=${terminalEntry.reason}`);

	console.log("PROBE PASS B10 subagent-bg-orphan-graceful");
} catch (err) {
	exitCode = 1;
	console.error(`PROBE FAIL B10 subagent-bg-orphan-graceful: ${err.message}`);
	if (pi) {
		console.error(`[b10] stderr tail: ${pi.stderrTail()}`);
		console.error(`[b10] last events: ${pi.events.slice(-14).map((e) => e.type + (e.toolName ? `:${e.toolName}` : "")).join(",")}`);
		for (const e of pi.events) {
			if (e.type === "tool_execution_end") {
				const t = (e.result?.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join(" | ");
				console.error(`[b10] tool_end ${e.toolName} isError=${e.isError}: ${t.slice(0, 300)}`);
			}
		}
	}
} finally {
	// 属主已死（正常路径）或探针中途失败：closeProbeSession 是幂等兜底（补杀 running
	// 残余 + close 对已退进程 no-op）。SIGTERM 已单发，此处 kill 属清理通道而非被验路径。
	closeProbeSession(pi, root.dataDir);
	cleanupProbeRoot(root.root);
}
process.exit(exitCode);
