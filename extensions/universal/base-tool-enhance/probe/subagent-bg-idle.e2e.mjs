/**
 * B1（bg-enable 枝）：subagent 进程内 idle 转后台兜底（G2 idle 半句）。
 *
 * 场景（acceptance.md B1）：pi 进程注入 TAIJI_AGENT_SUBAGENT=1（引擎 spawn 链同值，
 * ext-guards isSubagentProcess 等价命中——fact-check A1），配置 idleBackgroundSec=1
 * （最小可行值），prompt 前台运行静默命令 sleep 20（无 timeout、无 background），
 * 断言：
 *   ① bash 工具结果（RPC 事件流 tool_execution_end）含 [TAIJI-FG-BG] 标记与日志路径；
 *   ② 命令进程仍存活（pi 进程未退出、registry running 条目在场）；
 *   ③ registry.json 出现该 taskId 的 running 条目（登记链 = registerConvertedTask
 *      三步 + attachExitWatch 守望——A9）。
 *   解除通道（对照行）：idleBackgroundSec:null 配置（热重载读时生效）下同命令形态
 *   前台完成返回（短 sleep 3 + echo 断言输出在、无标记）——opt-out 在 subagent 形态
 *   被尊重，不因进程形态失效（开关表「idleBackgroundSec」行）。
 *
 * 回归信号：本探针若红 = idle 包装层仍把 subagent 排除在外（G2 未落地）或包装层
 * 回归（标记/登记/守望任一断裂）。
 *
 * 预算护栏：模型轮次超时 150s；模型不依 prompt 产生目标 bash 调用时重发指令，
 * 上限 4 次尝试（断言不变，只放宽重试裕量）。命令为自建 cwd 内短命 sleep，
 * 不触碰仓库工作区与真实数据目录；探针收尾补杀 running 条目 pid（进程组）。
 *
 * 用法：node extensions/universal/base-tool-enhance/probe/subagent-bg-idle.e2e.mjs
 * 环境变量：PROBE_MODEL=<provider/model> 覆盖探测；PROBE_KEEP=1 保留现场目录。
 */

import {
	assertCheck,
	cleanupProbeRoot,
	closeProbeSession,
	createIsolatedAgentDir,
	killTaskEntry,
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

function buildForegroundPrompt(command) {
	return (
		`Call the bash tool now with exactly these arguments: {"command": "${command}"}. ` +
		"Do NOT pass a timeout argument and do NOT pass a background argument. " +
		"Do not run any other command and do not use any other tool. After the tool returns, reply with a one-line summary."
	);
}

/** 一轮前台 bash 尝试：发 prompt → 校验模型产生了合规调用（无显式 timeout、非显式 background）→ 返回窗口事件。 */
async function runForegroundTurn(pi, command) {
	const beforeCount = pi.events.length;
	await pi.sendPrompt(buildForegroundPrompt(command), PROMPT_TIMEOUT_MS);
	const legEvents = pi.events.slice(beforeCount);
	const start = legEvents.find(
		(e) =>
			e.type === "tool_execution_start" &&
			e.toolName === "bash" &&
			String(e?.args?.command ?? "").includes(command) &&
			// 模型可能显式发 timeout:null / background:false（schema 可选键的序列化形态）——
			// 路由侧与省略同义（实测 null/false 均落前台无超时路径），判定收在语义而非字面
			(e?.args?.timeout === undefined || e?.args?.timeout === null) &&
			(e?.args?.background === undefined || e?.args?.background === false),
	);
	if (!start) {
		const starts = toolStarts(legEvents, "bash").map((e) => e?.args);
		return { compliant: false, reason: `no compliant foreground bash start (starts: ${JSON.stringify(starts)})` };
	}
	return { compliant: true, texts: toolResultTexts(legEvents, "bash").join("\n") };
}

async function runCompliantTurn(pi, command, label) {
	let last = null;
	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
		try {
			last = await runForegroundTurn(pi, command);
		} catch (err) {
			last = { compliant: false, reason: err.message };
		}
		if (last.compliant) return last;
		console.log(`[${label}] attempt ${attempt}/${MAX_ATTEMPTS} not compliant: ${last.reason}`);
	}
	throw new Error(
		`[${label}] model did not produce compliant bash call after ${MAX_ATTEMPTS} attempts: ${last?.reason}\nstderr: ${pi.stderrTail()}`,
	);
}

let exitCode = 0;
const root = makeProbeRoot("b1");
let pi;
try {
	root.agentDir = createIsolatedAgentDir(root.root);
	const model = resolveProbeModel();
	console.log(`[b1] model=${model} subagent=TAIJI_AGENT_SUBAGENT=1 idleBackgroundSec=1`);
	writeBteConfig(root.agentDir, { idleBackgroundSec: 1, disableBuiltinForcePatterns: true });

	pi = spawnPiSession({ root, model, subagent: true });

	// ── 腿 1：静默命令满 idleSec 转 [TAIJI-FG-BG] ──
	const leg1 = await runCompliantTurn(pi, "sleep 20", "leg1-idle-convert");
	assertCheck(leg1.texts.includes("[TAIJI-FG-BG]"), "bash result contains [TAIJI-FG-BG] marker");
	assertCheck(/Full log: \S+/.test(leg1.texts), "bash result contains log path");
	const taskMatch = /task_id:"(bt-\d+-[a-z0-9]{6})"/.exec(leg1.texts);
	assertCheck(Boolean(taskMatch), "marker carries structured task_id segment", taskMatch?.[1] ?? "(none)");
	const taskId = taskMatch[1];
	console.log(`[b1] leg1 converted taskId=${taskId}`);

	// 登记链：registry running 条目（registerConvertedTask 三步——A9）
	const runningEntry = await pollUntil(
		() => readAllEntries(root.dataDir).find((e) => e.taskId === taskId && e.state === "running"),
		15_000,
		`registry running entry for ${taskId}`,
	);
	assertCheck(runningEntry.state === "running", "registry.json has running entry (converted task)", `${taskId} pid=${runningEntry.pid}`);
	// 命令进程仍存活：pi 进程未退出（idle 转后台 = 解除阻塞而非杀命令）
	assertCheck(pi.child.exitCode === null && !pi.child.killed, "pi process still alive after idle conversion");
	console.log(`[b1] leg1 registry pid=${runningEntry.pid} state=running, pi alive`);

	// ── 腿 2（解除通道对照）：idleBackgroundSec=null 热重载 → 前台完成返回 ──
	writeBteConfig(root.agentDir, { idleBackgroundSec: null, disableBuiltinForcePatterns: true });
	console.log("[b1] leg2 config rewritten: idleBackgroundSec=null (hot reload on next execute)");
	const leg2 = await runCompliantTurn(pi, "echo done-sleep3 && sleep 3", "leg2-optout");
	assertCheck(!leg2.texts.includes("[TAIJI-FG-BG]"), "opt-out leg: no idle marker (native foreground)");
	assertCheck(leg2.texts.includes("done-sleep3"), "opt-out leg: foreground command completed with output");
	console.log("[b1] leg2 foreground completed natively (opt-out respected in subagent form)");

	// 腿 1 的 sleep 20 补杀（closeProbeSession 统一兜底；此处显式走一遍拿终态证据）
	killTaskEntry(runningEntry);
	const terminalEntry = await pollUntil(
		() => readAllEntries(root.dataDir).find((e) => e.taskId === taskId && isTerminalState(e.state)),
		30_000,
		`registry terminal entry for ${taskId}`,
	);
	assertCheck(isTerminalState(terminalEntry.state), "converted task reached terminal state after kill", `${taskId} state=${terminalEntry.state}`);

	console.log("PROBE PASS B1 subagent-bg-idle");
} catch (err) {
	exitCode = 1;
	console.error(`PROBE FAIL B1 subagent-bg-idle: ${err.message}`);
	if (pi) {
		console.error(`[b1] stderr tail: ${pi.stderrTail()}`);
		console.error(`[b1] last events: ${pi.events.slice(-14).map((e) => e.type + (e.toolName ? `:${e.toolName}` : "")).join(",")}`);
		for (const e of pi.events) {
			if (e.type === "tool_execution_end") {
				const t = (e.result?.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join(" | ");
				console.error(`[b1] tool_end ${e.toolName} isError=${e.isError}: ${t.slice(0, 300)}`);
			}
		}
	}
} finally {
	closeProbeSession(pi, root.dataDir);
	cleanupProbeRoot(root.root);
}
process.exit(exitCode);
