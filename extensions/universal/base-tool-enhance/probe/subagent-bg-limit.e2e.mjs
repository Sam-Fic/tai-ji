/**
 * B5（bg-enable 枝）：subagent 内后台并发上限拒绝与解除（A18）。
 *
 * 场景（acceptance.md B5）：pi 进程注入 TAIJI_AGENT_SUBAGENT=1（subagent 形态），
 * 配置 maxConcurrentBackground=1（最小可行值），三个 turn：
 *   turn 1  后台启 sleep 300（占满池）→ task_id 回执；
 *   turn 2  后台启第二个长命令 → 被拒：错误文案含「limit reached」+ 最老任务
 *           task_id + bash_kill 指引（A18 拒绝文案契约，含最老 task_id 的处置路径）；
 *   解除    探针按 registry pid 进程组补杀 turn 1 任务（bash_kill 为 deferred
 *           exposure，裸 pi CLI 结构性不可达——同 T1 解除通道语义），等 registry
 *           终态；turn 1 终止会触发完成通知 steer（可达时）——先等一个可能的
 *           steer turn 落定（有界 20s，不依赖其到达）再发 turn 3。
 *   turn 3  后台再启 → 成功返回新 task_id（解除后放行）。
 *
 * 预算护栏：模型轮次超时 150s；模型不合规重发上限 4 次/turn（断言不变）。命令为
 * 自建 cwd 内短命 sleep/tail，不触碰仓库工作区与真实数据目录；收尾补杀 running 条目。
 *
 * 用法：node extensions/universal/base-tool-enhance/probe/subagent-bg-limit.e2e.mjs
 * 环境变量：PROBE_MODEL=<provider/model> 覆盖探测；PROBE_KEEP=1 保留现场目录。
 */

import {
	assertCheck,
	cleanupProbeRoot,
	closeProbeSession,
	createIsolatedAgentDir,
	extractTaskId,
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
const STEER_DRAIN_MS = 20_000;

function buildBackgroundPrompt(command) {
	return (
		`Call the bash tool now with exactly these arguments: {"command": "${command}", "background": true}. ` +
		'The background argument MUST be a JSON boolean true, not the string "true". ' +
		"Do not run any other command and do not use any other tool. After the tool returns, reply with a one-line summary."
	);
}

/** 一轮后台启动尝试：发 prompt → 校验模型产生 background:true 的 bash 调用 → 返回窗口结果文本。 */
async function runBackgroundTurn(pi, command) {
	const beforeCount = pi.events.length;
	await pi.sendPrompt(buildBackgroundPrompt(command), PROMPT_TIMEOUT_MS);
	const legEvents = pi.events.slice(beforeCount);
	const start = legEvents.find(
		(e) =>
			e.type === "tool_execution_start" &&
			e.toolName === "bash" &&
			e?.args?.background === true &&
			String(e?.args?.command ?? "").includes(command),
	);
	if (!start) {
		const starts = toolStarts(legEvents, "bash").map((e) => e?.args);
		return { compliant: false, reason: `no bash start with background:true (starts: ${JSON.stringify(starts)})` };
	}
	return { compliant: true, texts: toolResultTexts(legEvents, "bash").join("\n"), beforeCount };
}

async function runCompliantTurn(pi, command, label) {
	let last = null;
	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
		try {
			last = await runBackgroundTurn(pi, command);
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

/** 有界等一个 settle（解除通道补杀触发的 steer turn，通知可达时出现；不可达则超时放行）。 */
async function drainPossibleSteerTurn(pi, baselineSettledCount) {
	try {
		await pollUntil(
			() => pi.events.filter((e) => e.type === "agent_settled").length > baselineSettledCount,
			STEER_DRAIN_MS,
			"possible steer turn after kill",
		);
		console.log("[b5] steer turn settled after kill (notification reachable)");
	} catch {
		console.log("[b5] no steer turn within drain window (notification may be unreachable — B4 is the verdict point); proceeding");
	}
}

let exitCode = 0;
const root = makeProbeRoot("b5");
let pi;
try {
	root.agentDir = createIsolatedAgentDir(root.root);
	const model = resolveProbeModel();
	console.log(`[b5] model=${model} subagent=TAIJI_AGENT_SUBAGENT=1 maxConcurrentBackground=1`);
	writeBteConfig(root.agentDir, { maxConcurrentBackground: 1, disableBuiltinForcePatterns: true });

	pi = spawnPiSession({ root, model, subagent: true });

	// turn 1：占满池
	const turn1 = await runCompliantTurn(pi, "sleep 300", "turn1-first-bg");
	const taskId1 = extractTaskId(turn1.texts);
	assertCheck(Boolean(taskId1), "turn1: background start returned task_id", taskId1 ?? "(none)");
	const running1 = await pollUntil(
		() => readAllEntries(root.dataDir).find((e) => e.taskId === taskId1 && e.state === "running"),
		15_000,
		`registry running entry for ${taskId1}`,
	);
	console.log(`[b5] turn1: taskId=${taskId1} running (pid=${running1.pid}), pool now full (max=1)`);

	// turn 2：第二个后台启动被拒（A18 拒绝文案：limit reached + 最老 task_id + bash_kill 指引）
	const turn2 = await runCompliantTurn(pi, "tail -f /dev/null", "turn2-second-bg");
	assertCheck(turn2.texts.includes("limit reached"), "turn2: second background spawn rejected (limit reached)");
	assertCheck(turn2.texts.includes(taskId1), "turn2: rejection names the oldest task id", taskId1);
	assertCheck(turn2.texts.includes("bash_kill"), "turn2: rejection carries bash_kill guidance");
	// 断言语义：turn2 不得签发新 task_id——先删除已知旧 id 的全部出现（任意引号/空格形态，
	// 模型复述拒绝文案的形态不可控），再查剩余文本里是否还有别的 task_id 签发
	const withoutOldId = turn2.texts.split(taskId1).join("");
	assertCheck(!/task_id[:=]\s*"?bt-\d+-[a-z0-9]{6}/.test(withoutOldId), "turn2: no new task_id issued");
	console.log(`[b5] turn2: rejected with oldest=${taskId1} + bash_kill guidance`);

	// 解除：补杀 turn 1 任务 → 终态；排空可能的 steer turn（有界）
	killTaskEntry(running1);
	const terminal1 = await pollUntil(
		() => readAllEntries(root.dataDir).find((e) => e.taskId === taskId1 && isTerminalState(e.state)),
		30_000,
		`registry terminal entry for ${taskId1}`,
	);
	assertCheck(isTerminalState(terminal1.state), "first task terminated (release channel)", `${taskId1} state=${terminal1.state}`);
	const settledBefore = pi.events.filter((e) => e.type === "agent_settled").length;
	await drainPossibleSteerTurn(pi, settledBefore);

	// turn 3：解除后再启成功
	const turn3 = await runCompliantTurn(pi, "sleep 300", "turn3-after-release");
	const taskId3 = extractTaskId(turn3.texts);
	assertCheck(Boolean(taskId3), "turn3: background start succeeded after release", taskId3 ?? "(none)");
	assertCheck(taskId3 !== taskId1, "turn3: new task id issued");
	const running3 = await pollUntil(
		() => readAllEntries(root.dataDir).find((e) => e.taskId === taskId3 && e.state === "running"),
		15_000,
		`registry running entry for ${taskId3}`,
	);
	assertCheck(running3.state === "running", "turn3: new task registered running", `${taskId3} pid=${running3.pid}`);
	console.log(`[b5] turn3: new taskId=${taskId3} running after release`);

	console.log("PROBE PASS B5 subagent-bg-limit");
} catch (err) {
	exitCode = 1;
	console.error(`PROBE FAIL B5 subagent-bg-limit: ${err.message}`);
	if (pi) {
		console.error(`[b5] stderr tail: ${pi.stderrTail()}`);
		console.error(`[b5] last events: ${pi.events.slice(-14).map((e) => e.type + (e.toolName ? `:${e.toolName}` : "")).join(",")}`);
		for (const e of pi.events) {
			if (e.type === "tool_execution_end") {
				const t = (e.result?.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join(" | ");
				console.error(`[b5] tool_end ${e.toolName} isError=${e.isError}: ${t.slice(0, 300)}`);
			}
		}
	}
} finally {
	closeProbeSession(pi, root.dataDir);
	cleanupProbeRoot(root.root);
}
process.exit(exitCode);
