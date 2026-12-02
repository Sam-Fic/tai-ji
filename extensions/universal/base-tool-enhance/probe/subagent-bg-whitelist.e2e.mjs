/**
 * T2（trunk）：subagent 进程内白名单命中自动转后台（与主进程同语义）。
 *
 * 场景（acceptance.md T2）：pi 进程注入 TAIJI_AGENT_SUBAGENT=1，prompt 运行命中
 * force-background 白名单的长命令（sleep 300 + 显式 timeout 120），断言：
 *   ① bash 工具结果含 "Forced to background" + task_id；
 *   ② 显式 timeout 被忽略的文案在场（Ignored explicit timeout 120s）；
 *   ③ registry.json 出现该 taskId 的 running 条目，终止后台命令后转终态（解除通道）。
 *
 * 白名单来源：探针自建 agentDir 的 config/base-tool-enhance-ext-config.json 写一条
 * 用户 forceBackgroundPatterns（命中 sleep 长命令）+ disableBuiltinForcePatterns
 * （只用用户规则，判定确定性不依赖内置词表演进）。配置路径契约 = <agentDir>/config/
 * （llm-shared getConfigPath 单点，config.ts:40），不是 dataDir。
 *
 * 预算护栏：轮次超时 150s（白名单命中后立即返回；若白名单在 subagent 内失效则
 * 命令经 A6 前置例外原生前台执行、pi 官方默认超时收束，判定为不合规重试）；模型
 * 不合规重发上限 2 次尝试。命令为自建 cwd 内短命 sleep，不触碰仓库工作区与真实
 * 数据目录。
 *
 * 用法：node extensions/universal/base-tool-enhance/probe/subagent-bg-whitelist.e2e.mjs
 * 环境变量：PROBE_MODEL=<provider/model> 覆盖探测；PROBE_KEEP=1 保留现场目录。
 */

import {
	assertCheck,
	cleanupProbeRoot,
	createIsolatedAgentDir,
	extractTaskId,
	closeProbeSession,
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

const MAX_ATTEMPTS = 4; // 真机 LLM 非确定性抖动护栏（断言不变，只放宽重试裕量；2026-12-02 trunk 轮同型 2 次预算实测耗尽）
const PROMPT_TIMEOUT_MS = 150_000;

function buildPrompt() {
	return (
		'Call the bash tool now with exactly these arguments: {"command": "sleep 300", "timeout": 120}. ' +
		"Do NOT pass a background argument. Do not run any other command and do not use any other tool. " +
		"After the tool returns, reply with a one-line summary."
	);
}

/** 一轮白名单强转尝试。 */
async function runWhitelistTurn(pi) {
	const turnStart = Date.now();
	await pi.sendPrompt(buildPrompt(), PROMPT_TIMEOUT_MS);
	const turnMs = Date.now() - turnStart;

	const starts = toolStarts(pi.events, "bash");
	const hit = starts.find(
		(e) => String(e?.args?.command ?? "").includes("sleep 300") && e?.args?.background === undefined,
	);
	if (!hit) {
		return {
			compliant: false,
			reason: `no bash tool_execution_start with plain sleep 300 + no background (starts: ${JSON.stringify(starts.map((e) => e?.args))})`,
		};
	}
	const texts = toolResultTexts(pi.events, "bash").join("\n");
	if (turnMs >= 120_000) {
		return { compliant: false, reason: `turn took ${turnMs}ms — whitelist did not force background` };
	}
	return { compliant: true, texts, turnMs };
}

let exitCode = 0;
const root = makeProbeRoot("t2");
let pi;
try {
	root.agentDir = createIsolatedAgentDir(root.root);
	const configPath = writeBteConfig(root.agentDir, {
		disableBuiltinForcePatterns: true,
		forceBackgroundPatterns: ["sleep [0-9]+"],
	});
	const model = resolveProbeModel();
	console.log(`[t2] model=${model} subagent=TAIJI_AGENT_SUBAGENT=1 config=${configPath}`);

	pi = spawnPiSession({ root, model, subagent: true });

	// ① 白名单强转回执（限次重试护栏）
	let turn = null;
	let lastReason = "";
	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
		try {
			turn = await runWhitelistTurn(pi);
		} catch (err) {
			turn = { compliant: false, reason: err.message };
		}
		if (turn.compliant) break;
		lastReason = turn.reason;
		console.log(`[t2] attempt ${attempt}/${MAX_ATTEMPTS} not compliant: ${lastReason}`);
	}
	if (!turn?.compliant) {
		throw new Error(
			`whitelist force-background not observed after ${MAX_ATTEMPTS} attempts: ${lastReason}\nstderr: ${pi.stderrTail()}`,
		);
	}

	const taskId = extractTaskId(turn.texts);
	assertCheck(Boolean(taskId), "bash result contains task_id", taskId ?? "(none)");
	assertCheck(turn.texts.includes("Forced to background"), "bash result contains Forced to background");
	assertCheck(turn.texts.includes("Ignored explicit timeout 120s"), "explicit timeout ignored note present");
	assertCheck(turn.texts.includes("unlimited"), "no config default → unlimited note present");
	assertCheck(turn.turnMs < 120_000, "turn returned immediately", `${turn.turnMs}ms`);
	console.log(`[t2] task_id=${taskId} turnMs=${turn.turnMs}`);

	// ② registry running 条目 + ③ 解除：探针按 registry pid 进程组补杀（bash_kill 为
	// deferred exposure，裸 pi CLI 无 codemode 宿主不可达）→ exit 边沿收尾写终态
	const runningEntry = await pollUntil(
		() => readAllEntries(root.dataDir).find((e) => e.taskId === taskId && e.state === "running"),
		15_000,
		`registry running entry for ${taskId}`,
	);
	assertCheck(runningEntry.state === "running", "registry.json has running entry", `${taskId} state=${runningEntry.state}`);

	killTaskEntry(runningEntry);
	const terminalEntry = await pollUntil(
		() => readAllEntries(root.dataDir).find((e) => e.taskId === taskId && isTerminalState(e.state)),
		30_000,
		`registry terminal entry for ${taskId}`,
	);
	assertCheck(isTerminalState(terminalEntry.state), "registry entry moved to terminal state after kill", `${taskId} state=${terminalEntry.state}`);
	console.log(`[t2] terminal state=${terminalEntry.state}`);

	console.log("PROBE PASS T2 subagent-bg-whitelist");
} catch (err) {
	exitCode = 1;
	console.error(`PROBE FAIL T2 subagent-bg-whitelist: ${err.message}`);
	if (pi) console.error(`[t2] stderr tail: ${pi.stderrTail()}`);
} finally {
	closeProbeSession(pi, root.dataDir);
	cleanupProbeRoot(root.root);
}
process.exit(exitCode);
