/**
 * B6（bg-enable 枝）：主进程 idle 转后台回归（不注入 subagent env）。
 *
 * 场景（acceptance.md B6）：pi 进程不注入 TAIJI_AGENT_SUBAGENT（主进程形态），
 * 配置 idleBackgroundSec=1（最小可行值），prompt 前台运行静默命令 sleep 20，
 * 断言现行 [TAIJI-FG-BG] 行为不变（防排除项删除伤及主进程语义——改动前主进程
 * idle 路径即此行为，改动后必须逐字一致）。
 *
 * 断言：
 *   ① bash 结果含 [TAIJI-FG-BG] 标记与日志路径（含结构化 task_id 段）；
 *   ② registry.json running 条目（登记链 + 守望——A9）；
 *   ③ 解除通道：按 registry pid 进程组补杀 → 条目转终态（不留活进程）。
 *
 * 预算护栏：模型轮次超时 150s；模型不合规重发上限 4 次（断言不变）。命令为自建
 * cwd 内短命 sleep，不触碰仓库工作区与真实数据目录。
 *
 * 用法：node extensions/universal/base-tool-enhance/probe/main-process-idle-regression.e2e.mjs
 * 环境变量：PROBE_MODEL=<provider/model> 覆盖探测；PROBE_KEEP=1 保留现场目录。
 */

import {
	assertCheck,
	cleanupProbeRoot,
	closeProbeSession,
	createIsolatedAgentDir,
	isTerminalState,
	killTaskEntry,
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

function buildPrompt() {
	return (
		'Call the bash tool now with exactly these arguments: {"command": "sleep 20"}. ' +
		"Do NOT pass a timeout argument and do NOT pass a background argument. " +
		"Do not run any other command and do not use any other tool. After the tool returns, reply with a one-line summary."
	);
}

let exitCode = 0;
const root = makeProbeRoot("b6");
let pi;
try {
	root.agentDir = createIsolatedAgentDir(root.root);
	const model = resolveProbeModel();
	console.log(`[b6] model=${model} subagent=off (main process) idleBackgroundSec=1`);
	writeBteConfig(root.agentDir, { idleBackgroundSec: 1, disableBuiltinForcePatterns: true });

	pi = spawnPiSession({ root, model, subagent: false });

	let texts = "";
	let lastReason = "";
	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
		const beforeCount = pi.events.length;
		try {
			await pi.sendPrompt(buildPrompt(), PROMPT_TIMEOUT_MS);
		} catch (err) {
			lastReason = err.message;
			console.log(`[b6] attempt ${attempt}/${MAX_ATTEMPTS} failed: ${lastReason}`);
			continue;
		}
		const legEvents = pi.events.slice(beforeCount);
		const start = legEvents.find(
			(e) =>
				e.type === "tool_execution_start" &&
				e.toolName === "bash" &&
				String(e?.args?.command ?? "").includes("sleep 20") &&
				// 模型可能显式发 timeout:null / background:false（与省略同义，见 B1 同注）
				(e?.args?.timeout === undefined || e?.args?.timeout === null) &&
				(e?.args?.background === undefined || e?.args?.background === false),
		);
		if (!start) {
			const starts = toolStarts(legEvents, "bash").map((e) => e?.args);
			lastReason = `no compliant foreground bash start (starts: ${JSON.stringify(starts)})`;
			console.log(`[b6] attempt ${attempt}/${MAX_ATTEMPTS} not compliant: ${lastReason}`);
			continue;
		}
		texts = toolResultTexts(legEvents, "bash").join("\n");
		break;
	}
	if (!texts) {
		throw new Error(`model did not produce compliant bash call after ${MAX_ATTEMPTS} attempts: ${lastReason}\nstderr: ${pi.stderrTail()}`);
	}

	assertCheck(texts.includes("[TAIJI-FG-BG]"), "bash result contains [TAIJI-FG-BG] marker (main-process behavior unchanged)");
	assertCheck(/Full log: \S+/.test(texts), "bash result contains log path");
	const taskMatch = /task_id:"(bt-\d+-[a-z0-9]{6})"/.exec(texts);
	assertCheck(Boolean(taskMatch), "marker carries structured task_id segment", taskMatch?.[1] ?? "(none)");
	const taskId = taskMatch[1];
	console.log(`[b6] converted taskId=${taskId}`);

	const runningEntry = await pollUntil(
		() => readAllEntries(root.dataDir).find((e) => e.taskId === taskId && e.state === "running"),
		15_000,
		`registry running entry for ${taskId}`,
	);
	assertCheck(runningEntry.state === "running", "registry.json has running entry", `${taskId} pid=${runningEntry.pid}`);
	assertCheck(pi.child.exitCode === null && !pi.child.killed, "pi process still alive after idle conversion");

	killTaskEntry(runningEntry);
	const terminalEntry = await pollUntil(
		() => readAllEntries(root.dataDir).find((e) => e.taskId === taskId && isTerminalState(e.state)),
		30_000,
		`registry terminal entry for ${taskId}`,
	);
	assertCheck(isTerminalState(terminalEntry.state), "converted task reached terminal state after kill", `${taskId} state=${terminalEntry.state}`);

	console.log("PROBE PASS B6 main-process-idle-regression");
} catch (err) {
	exitCode = 1;
	console.error(`PROBE FAIL B6 main-process-idle-regression: ${err.message}`);
	if (pi) {
		console.error(`[b6] stderr tail: ${pi.stderrTail()}`);
		console.error(`[b6] last events: ${pi.events.slice(-14).map((e) => e.type + (e.toolName ? `:${e.toolName}` : "")).join(",")}`);
		for (const e of pi.events) {
			if (e.type === "tool_execution_end") {
				const t = (e.result?.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join(" | ");
				console.error(`[b6] tool_end ${e.toolName} isError=${e.isError}: ${t.slice(0, 300)}`);
			}
		}
	}
} finally {
	closeProbeSession(pi, root.dataDir);
	cleanupProbeRoot(root.root);
}
process.exit(exitCode);
