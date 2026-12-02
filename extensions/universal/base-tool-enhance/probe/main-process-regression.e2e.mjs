/**
 * T3（trunk）：主进程回归——不注入 subagent env，两条后台路径行为与现行一致。
 *
 * 场景（acceptance.md T3）：pi 进程不注入 TAIJI_AGENT_SUBAGENT（主进程形态），
 * 同一会话内先后驱动两条路径：
 *   腿 1  显式 background:true → task_id 立即返回（无 subagent 分支引入的行为差异）；
 *   腿 2  白名单命中（探针自建 agentDir 配置的用户 forceBackgroundPatterns）+ 显式
 *         timeout → Forced to background + task_id。
 * 每条腿断言 registry running 条目，终止后台命令后断言条目转终态（不留活进程）。
 *
 * 本探针是「改动不伤主进程」的实机对照：改动前主进程两路径即此行为，改动后必须
 * 逐字一致（路由判定唯一差异点在 subagent 包裹条件的移除，主进程路径零改动）。
 *
 * 预算护栏：轮次超时 150s × 2 腿；模型不合规
 * 重发上限 2 次尝试/腿。命令为自建 cwd 内短命 sleep，不触碰仓库工作区与真实数据
 * 目录。
 *
 * 用法：node extensions/universal/base-tool-enhance/probe/main-process-regression.e2e.mjs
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
	toolStarts,
	writeBteConfig,
} from "./lib/pi-rpc.mjs";

const MAX_ATTEMPTS = 4; // 真机 LLM 非确定性抖动护栏：2 次预算实测会在门禁轮耗尽（2026-12-02 trunk 轮 T3 leg2 两连 not compliant），断言不变只放宽重试裕量
const PROMPT_TIMEOUT_MS = 150_000;

function buildExplicitPrompt() {
	// 命令不含 sleep 段使其不命中白名单（CMD_ANCHOR 对 ; / && 后的子命令位置同样锚定）——
	// 显式 background:true 的「纯显式」路径必须绕开白名单强转（命中时 Forced 注记在场是
	// 正确行为，见腿 2）
	return (
		'Call the bash tool now with exactly these arguments: {"command": "tail -f /dev/null", "background": true}. ' +
		'The background argument MUST be a JSON boolean true, not the string "true". ' +
		"Do not run any other command and do not use any other tool. After the tool returns, reply with a one-line summary."
	);
}

function buildWhitelistPrompt() {
	return (
		'Call the bash tool now with exactly these arguments: {"command": "sleep 300", "timeout": 120}. ' +
		"Do NOT pass a background argument. Do not run any other command and do not use any other tool. " +
		"After the tool returns, reply with a one-line summary."
	);
}

/** 从本轮事件窗口内找目标 bash 调用（按谓词），并取本窗口内的 bash 结果文本。 */
function legEventSlice(events, sinceCount) {
	return events.slice(sinceCount);
}

/** 腿执行器：发 prompt → 校验模型合规 → 断言回执 → registry running → 终止后转终态。 */
async function runLeg(pi, { label, prompt, argsPredicate, expectTexts }) {
	let lastReason = "";
	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
		const beforeCount = pi.events.length;
		const turnStart = Date.now();
		try {
			await pi.sendPrompt(prompt, PROMPT_TIMEOUT_MS);
		} catch (err) {
			lastReason = err.message;
			console.log(`[${label}] attempt ${attempt}/${MAX_ATTEMPTS} failed: ${lastReason}`);
			continue;
		}
		const turnMs = Date.now() - turnStart;
		const legEvents = legEventSlice(pi.events, beforeCount);
		const start = legEvents.find(
			(e) => e.type === "tool_execution_start" && e.toolName === "bash" && argsPredicate(e?.args ?? {}),
		);
		if (!start) {
			lastReason = `no compliant bash tool_execution_start in events[${beforeCount}..]`;
			console.log(`[${label}] attempt ${attempt}/${MAX_ATTEMPTS} not compliant: ${lastReason}`);
			continue;
		}
		const texts = legEvents
			.filter((e) => e.type === "tool_execution_end" && e.toolName === "bash")
			.map((e) => (e.result?.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n"))
			.join("\n");
		if (turnMs >= 120_000) {
			lastReason = `turn took ${turnMs}ms — not an immediate background start`;
			console.log(`[${label}] attempt ${attempt}/${MAX_ATTEMPTS} not compliant: ${lastReason}`);
			continue;
		}
		const taskId = extractTaskId(texts);
		assertCheck(Boolean(taskId), `${label}: bash result contains task_id`, taskId ?? "(none)");
		for (const [needle, wanted] of expectTexts) {
			assertCheck(texts.includes(needle) === wanted, `${label}: ${JSON.stringify(needle)} ${wanted ? "present" : "absent"}`);
		}
		assertCheck(turnMs < 120_000, `${label}: turn returned immediately`, `${turnMs}ms`);

		const runningEntry = await pollUntil(
			() => readAllEntries(pi.dataDir).find((e) => e.taskId === taskId && e.state === "running"),
			15_000,
			`[${label}] registry running entry for ${taskId}`,
		);
		assertCheck(runningEntry.state === "running", `${label}: registry.json has running entry`, `${taskId} state=${runningEntry.state}`);

		// 解除通道：探针按 registry pid 进程组补杀（bash_kill 为 deferred exposure，裸 pi CLI
		// 无 codemode 宿主不可达）→ pi 进程内 exit 边沿收尾写终态
		killTaskEntry(runningEntry);
		const terminalEntry = await pollUntil(
			() => readAllEntries(pi.dataDir).find((e) => e.taskId === taskId && isTerminalState(e.state)),
			30_000,
			`[${label}] registry terminal entry for ${taskId}`,
		);
		assertCheck(isTerminalState(terminalEntry.state), `${label}: registry entry terminal after kill`, `${taskId} state=${terminalEntry.state}`);
		console.log(`[${label}] task_id=${taskId} terminal state=${terminalEntry.state}`);
		return;
	}
	throw new Error(`[${label}] not observed after ${MAX_ATTEMPTS} attempts: ${lastReason}\nstderr: ${pi.stderrTail()}`);
}

let exitCode = 0;
const root = makeProbeRoot("t3");
let pi;
try {
	root.agentDir = createIsolatedAgentDir(root.root);
	const configPath = writeBteConfig(root.agentDir, {
		disableBuiltinForcePatterns: true,
		forceBackgroundPatterns: ["sleep [0-9]+"],
	});
	const model = resolveProbeModel();
	console.log(`[t3] model=${model} subagent=off (main process) config=${configPath}`);

	pi = spawnPiSession({ root, model, subagent: false });
	pi.dataDir = root.dataDir; // 腿执行器经 pi.dataDir 读 registry

	// 腿 1：显式 background:true（主进程现行行为 = task_id 立即返回，无 Forced 注记）
	await runLeg(pi, {
		label: "leg1-explicit-bg",
		prompt: buildExplicitPrompt(),
		argsPredicate: (args) =>
			args.background === true && String(args.command ?? "").includes("tail -f /dev/null"),
		expectTexts: [["Forced to background", false]],
	});

	// 腿 2：白名单命中 + 显式 timeout（主进程现行行为 = Forced to background + 忽略 timeout）
	await runLeg(pi, {
		label: "leg2-whitelist",
		prompt: buildWhitelistPrompt(),
		argsPredicate: (args) =>
			String(args.command ?? "").includes("sleep 300") && args.background === undefined && args.timeout !== undefined,
		expectTexts: [
			["Forced to background", true],
			["Ignored explicit timeout 120s", true],
		],
	});

	console.log("PROBE PASS T3 main-process-regression");
} catch (err) {
	exitCode = 1;
	console.error(`PROBE FAIL T3 main-process-regression: ${err.message}`);
	if (pi) console.error(`[t3] stderr tail: ${pi.stderrTail()}`);
} finally {
	closeProbeSession(pi, root.dataDir);
	cleanupProbeRoot(root.root);
}
process.exit(exitCode);
