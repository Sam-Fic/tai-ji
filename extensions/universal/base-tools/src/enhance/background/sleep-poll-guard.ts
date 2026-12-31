/**
 * sleep 盲等轮询反模式硬拦截（G3-1 第 3 项）——纯函数判定模块。
 *
 * 语义（本文件头注释即 SSOT，与 docs/design/high-time-consume-tasks-optimization-and-guardrails.md
 * §5.3 G3-1 第 3 项对应）：
 *  - 拦截谓词 isSleepPollingPattern = 裸 sleep 命令 ∨ 本会话后台任务轮询循环。
 *    命中且本会话确有可等待的活跃异步工作（hasWaitableActiveWork）时，宿主在
 *    bash 工具 execute 入口直接拒绝执行（零等待返错），指引模型直接结束本轮等
 *    完成通知唤醒——这是「工具入参反模式硬拦截」：零定时器、零判死、零等待，
 *    判定只读当下入参，完全符合 ADR-0190（时间阈值判死/等待机制禁令）。
 *  - 可等待工作两事实源职责正交：
 *    ① 本包 task-store 的活跃任务（Source ①）——当前会话活 bash 任务的唯一裁决源；
 *      命中 FORCE_LONGRUN_PATTERN_ENTRIES 的任务（dev server / tail -f 等无自然退出点）
 *      排除，避免「启着 dev server 就误拦一切」；命中 force-test 组的任务有自然退出点，
 *      照常计入（等待它们正是盲等的高发场景）。
 *    ② session entries 的 pending 差集（Source ②，经硬依赖 @zhushanwen/extension-protocol
 *      的 scanPendingEntries/applyPendingDiff 现算）——覆盖 workflow/subagent/非 lifetime
 *      session 债权；type=bash 跳过（bash 域归 Source ① 唯一裁决，否则 builtin-longrun
 *      会经本源复活触发误拦）；kind=lifetime 跳过（长存会话死亡债权永远在册，不是
 *      「等它完成」的对象）；他会话 sessionId 跳过（fork 继承残留，口径与
 *      pending-notifications state.ts 的 currentSessionId 过滤同源——此处独立实现，
 *      严禁 import 那个可选 peerDependency）。
 *  - Source ② 事实源口径登记（dmg-r1-15，2026-12-13 dev-merge-gates branch-review）：
 *    Source ② 读内存 entries（ctx.sessionManager.getEntries()）而非 session JSONL 落盘
 *    条目，与同域 pending-reconcile 的「判据事实源磁盘化」（A1 幽灵内存 entry 修复）
 *    有意分口径；量化理由与失效条件登记于 docs/architecture/session-readers-census.md
 *    §3 bash-tool.ts:820 读者行「内存源可接受口径」段——本判定面只服务 bash execute
 *    入口的零等待拒收（工具入参反模式拦截，非时间判死），误拦代价有界（agent 多空等
 *    一轮，完成通知仍唤醒；判定方向宁放行），与对账域「幽灵内存误真 → 静默漏补投」
 *    的失效面不同级；幽灵内存 pending register 在本判定面的最坏后果只是有界误拦。
 *    反方向（Source ② 磁盘化）不成立：unregister 落盘失败的幽灵会以磁盘事实跨进程
 *    复活，而 workflow/subagent 债权无 unregister 补写对账通道（pending-reconcile
 *    unsettled 只扫 bt- 前缀），有界误拦会换成长期误拦——内存账在同进程恒为磁盘账
 *    超集（appendEntry 同步入账先于 persist），对「当下是否活跃」判定反而更新鲜，是
 *    本判定面的正确口径。断言的 pi 侧实锚登记 = docs/pi-semantics.json PS-17
 *    （_appendEntry push 后同步 _persist、无 debounce/异步 flush——「同步入账先于
 *    persist」本体）+ PS-97（先内存入账后 persist、persist 失败无回滚——幽灵内存
 *    entry 即「内存有磁盘无」的超集差集成因形态）+ PS-14（首写门前条目只留内存，
 *    磁盘账整体缺位同超集方向）；pi 升级重验项见 PS-17 guard 注记（_appendEntry
 *    是否引入异步 flush/debounce）。失效条件：若本判定面未来升级为不可逆动作的输入，须切换
 *    session JSONL 磁盘读原语（@zhushanwen/pi-notify/delivery-port delivery-log-read）
 *    的磁盘口径（同 pending-reconcile 行）。
 *  - 误伤边界（对抗审计收窄）：判定方向刻意「宁可放行」——漏拦只是 agent 多空等
 *    一轮（完成通知仍会唤醒），误拦是合法命令被拒、打断真实工作。因此：
 *      · 轮询循环的循环头必须是「任务轮询头」（true/纯计数器/引用 background-tasks/
 *        ps/pgrep/jobs/kill -0 的条件），引用了其他对象（nc 端口探测、curl、其他文件）
 *        的就绪等待循环一律放行；
 *      · 循环体每条语句只允许 sleep、读 background-tasks/ 下文件、ps/pgrep/jobs 开头
 *        （允许管道）、中性语句（echo/printf/break/continue/:）；出现任何读取
 *        background-tasks/ 之外文件的语句即整体放行。
 *      · 已知绕过面（诚实登记，不扩谓词——扩面即扩误拦）：`/bin/sleep 30`、`sleep $N`、
 *        `sleep 5 && tail -n 5 background-tasks/x.log`（非循环形态）、`while read -r line`
 *        形态的日志轮询（`-r` 被当作文件测试旗标）。漏拦只是 agent 多空等一轮，完成
 *        通知仍会唤醒。
 *
 * 本模块不持有任何状态、不触碰时钟（无 Date.now/setTimeout）——两次调用同一入参
 * 恒同判定，测试可纯同步覆盖。
 */

import { applyPendingDiff, scanPendingEntries } from "@zhushanwen/extension-protocol";

import { isSubagentProcess } from "./subagent-guard.ts";
import { FORCE_LONGRUN_PATTERN_ENTRIES } from "../force-patterns.ts";
import { isBackgroundTaskState, isTerminalState } from "./types.ts";

/** 单条 sleep 语句形态：`sleep 30` / `sleep 1.5` / `sleep 2m`（数字 + 可选小数 + 可选单位）。 */
const SLEEP_STATEMENT = /^sleep\s+\d+(?:\.\d+)?[smhd]?$/;

/** 语句切分点：`;` / `&&` / `||` / 换行。单管道 `|` 不切——管道段属于同一命令语句。 */
const STATEMENT_SEPARATOR = /&&|\|\||;|\n/;

/** 循环关键字（词边界锚定，避免命中 echo 文本里的子串）。 */
const LOOP_KEYWORD = /\b(?:for|while|until)\b/g;
const DO_TOKEN = /\bdo\b/;
const DONE_TOKEN = /\bdone\b/;

/** 「任务轮询头」的可信引用对象：本会话后台任务自身的状态载体。 */
const TRUSTED_POLL_REF = /background-tasks\/|\bps\b|\bpgrep\b|\bjobs\b|\bkill\s+-0\b/;

/** 不可信引用：外部服务/网络探测命令与端口形 token（就绪等待循环的标志）。 */
const NETWORK_OR_PORT_REF = /\b(?:nc|ncat|socat|curl|wget|ssh|scp|ping|telnet)\b|:\d+/;

/** 路径形 token（含 `/` 的连续非空白串）；判定前先摘除可信对象再查残留。 */
const PATH_LIKE = /\S*\/\S*/;

/** shell 测试旗标 + 非空参数（-f/-e/-d 等跟随的不是 `]`，说明在测一个具体文件）。 */
const TEST_FLAG_WITH_ARG = /(?:^|[\s(\[])-(?:f|e|d|s|r|w|x)\s+[^\s\]]/;

/** 循环体允许的读文件命令词（读取对象必须落在 background-tasks/ 下）。 */
const READ_VERBS: ReadonlySet<string> = new Set([
	"cat",
	"tail",
	"head",
	"grep",
	"egrep",
	"rg",
	"ls",
	"wc",
	"sed",
	"awk",
	"less",
	"more",
]);

/** 循环体允许的进程查询命令词（开头即可，允许后续管道如 `ps aux | grep node`）。 */
const POLL_PROCS: ReadonlySet<string> = new Set(["ps", "pgrep", "jobs"]);

/** 循环体允许的中性语句首词（echo/printf 输出进度、break/continue 控制流）。 */
const NEUTRAL_WORDS: ReadonlySet<string> = new Set(["echo", "printf", "break", "continue"]);

/** 拒绝文案里展示的任务 id 数量上限（防长列表撑爆上下文）。 */
const MAX_LISTED_TASK_IDS = 3;

export type WaitableWorkInput = {
	/** Source ①：本包 task-store 活跃任务投影（getActiveTasks() 的必要字段子集）。 */
	tasks: ReadonlyArray<{
		taskId: string;
		command: string;
		sessionId: string;
		state: string;
		/** [pending-hold] detached 分类（blocking:false 不计入可等待——无通知不持回合）；缺省 true */
		blocking?: boolean;
	}>;
	/** Source ②：ctx.sessionManager.getEntries() 的原始 entry 流（内存账口径——理由与失效条件见文件头「Source ② 事实源口径登记」）。 */
	entries: readonly unknown[];
	/** 当前会话 id（两源的归属过滤基准）。 */
	currentSessionId: string;
};

export type WaitableWorkResult = {
	/** 任一来源非空 = 当前会话存在「可等待的活跃异步工作」。 */
	waitable: boolean;
	/** Source ① 计入的活跃任务 id（拒绝文案展示用；Source ② 无稳定 id 列表语义）。 */
	taskIds: string[];
};

/**
 * 切分命令为顶层语句段（`;`/`&&`/`||`/换行）；产出不含空段（分隔符尾随产生的
 * 空段不是语句，跳过——`sleep 5;` 仍是纯 sleep）。
 */
function splitStatements(command: string): string[] {
	return command
		.split(STATEMENT_SEPARATOR)
		.map((piece) => piece.trim())
		.filter((piece) => piece !== "");
}

/**
 * 裸 sleep 命令判定：整条命令的每一条语句都是 `sleep <N>`。`sleep 30`、
 * `sleep 5; sleep 5` 为真；`sleep 2 && cat /tmp/probe.out` 为假（第二段不是 sleep）。
 * 零语句段（空串/纯分隔符）为假——空命令交给官方工具自然报错，不归本拦截。
 */
export function isBareSleepCommand(command: string): boolean {
	const statements = splitStatements(command);
	if (statements.length === 0) return false;
	return statements.every((statement) => SLEEP_STATEMENT.test(statement));
}

type ShellLoop = {
	keyword: "for" | "while" | "until";
	head: string;
	body: string;
};

/**
 * 逐关键字扫描提取循环候选（头 = 关键字到首个 `do`，体 = `do` 到首个 `done`）。
 * 手工 indexOf 式扫描而非整串贪婪正则：头/体内可再嵌 `do`/`done`/关键字，贪婪或
 * 嵌套量词正则在这类串上有回溯放大风险；顺序扫描天然线性。残缺循环（缺 do/done）
 * 不产出候选——残缺形态交 shell 报错，不归本拦截。嵌套内层循环会作为独立候选再次
 * 产出，由「全部候选都须是轮询循环」的合取语义兜底（任一非轮询循环即整体放行，
 * 偏安全侧）。
 */
function extractLoops(command: string): ShellLoop[] {
	const loops: ShellLoop[] = [];
	const keywordRe = new RegExp(LOOP_KEYWORD.source, "g");
	let match: RegExpExecArray | null;
	while ((match = keywordRe.exec(command)) !== null) {
		const keyword = match[0] as ShellLoop["keyword"];
		const afterKeyword = match.index + match[0].length;
		const doMatch = DO_TOKEN.exec(command.slice(afterKeyword));
		if (doMatch === null) continue;
		const headStart = afterKeyword;
		const headEnd = afterKeyword + doMatch.index;
		const bodyStart = headEnd + doMatch[0].length;
		const doneMatch = DONE_TOKEN.exec(command.slice(bodyStart));
		if (doneMatch === null) continue;
		loops.push({
			keyword,
			head: command.slice(headStart, headEnd),
			body: command.slice(bodyStart, bodyStart + doneMatch.index),
		});
	}
	return loops;
}

/** 摘除可信/中性 token 后检查头部是否残留不可信引用（网络/端口/非 bg 路径/测文件旗标）。 */
function headHasUntrustedRef(head: string): boolean {
	const stripped = head
		.replace(/background-tasks\/\S*/g, " ")
		// /dev/null 与 2>&1 是写黑洞，不构成「读其他文件」的事实
		.replace(/\/dev\/null/g, " ")
		.replace(/2>&1/g, " ");
	return NETWORK_OR_PORT_REF.test(stripped) || PATH_LIKE.test(stripped) || TEST_FLAG_WITH_ARG.test(stripped);
}

/**
 * 循环头是否「任务轮询头」。三档可信形态：
 *  - 字面 `true` / `:`（无限轮询骨架，裁决权全在循环体）；
 *  - 引用了可信轮询对象（background-tasks/ / ps / pgrep / jobs / kill -0）且无不可信
 *    引用（严格口径：同时引用可信对象之外的东西 = 就绪等待，放行）；
 *  - 纯计数器：for 头在排除不可信引用后只剩字面量/变量列表（$(seq N)、{1..N}、
 *    `in a b c`、$@）；while/until 头只认条件形态开头（[ [[ test (( $(((——以外部命令
 *    词开头（git/nc/make 等）= 就绪等待，放行）。
 */
function isPollHead(loop: ShellLoop): boolean {
	const head = loop.head.trim().replace(/[;\s]+$/, "").replace(/^!\s*/, "");
	if (head === "true" || head === ":") return true;
	if (headHasUntrustedRef(head)) return false;
	if (TRUSTED_POLL_REF.test(head)) return true;
	if (loop.keyword === "for") return true;
	// while/until 纯计数器条件形态：[ … ] / [[ … ]] / test … / (( … )) / $(( … )) 开头；
	// 以外部命令词开头（git/nc/make 等）= 就绪等待，放行
	return /^(\[\[?|test\b|\(\(|\$\(\()/.test(head);
}

/**
 * 语句去前导控制关键字（if/then/elif/else/fi/!，可叠多重如 `if ! grep …`）；
 * 剥空 = 原语句只是结构性残片（then/fi/else 单独成段），视作中性。
 */
function stripLeadingControlKeywords(statement: string): string {
	let current = statement.trim();
	for (;;) {
		const next = current
			.replace(/^(?:if|then|elif|else|fi)\b\s*/, "")
			.replace(/^!\s*/, "")
			.trim();
		if (next === current || next === "") return next;
		current = next;
	}
}

/**
 * 循环体单条语句是否属于轮询体允许集。未知的读/执行语句一律 false——整体放行
 * （宁可放行：任何「拿不准」的循环体都意味着这条命令可能在做别的事）。
 */
function isPollBodyStatement(rawStatement: string): boolean {
	const statement = stripLeadingControlKeywords(rawStatement);
	if (statement === "") return true;
	if (SLEEP_STATEMENT.test(statement)) return true;
	const firstWord = statement.match(/^\S+/)?.[0] ?? "";
	if (POLL_PROCS.has(firstWord)) return true;
	if (NEUTRAL_WORDS.has(firstWord)) return true;
	if (statement === ":") return true;
	if (READ_VERBS.has(firstWord) && statement.includes("background-tasks/")) {
		// 收窄：语句不得同时触碰 background-tasks/ 之外的文件/服务（如
		// `grep X background-tasks/a.log /tmp/other`）——出现即整条循环放行
		const stripped = statement
			.replace(/background-tasks\/\S*/g, " ")
			.replace(/\/dev\/null/g, " ")
			.replace(/2>&1/g, " ");
		if (!PATH_LIKE.test(stripped) && !NETWORK_OR_PORT_REF.test(stripped)) return true;
	}
	return false;
}

/**
 * 本会话后台任务轮询循环判定：命令含 for/while/until 循环，且每个候选循环都满足
 * 「轮询头 + 轮询体」。无循环、残缺循环、任一循环头/体不在允许集 → false（放行）。
 */
export function isBackgroundTaskPollLoop(command: string): boolean {
	const loops = extractLoops(command);
	if (loops.length === 0) return false;
	return loops.every(
		(loop) => isPollHead(loop) && splitStatements(loop.body).every(isPollBodyStatement),
	);
}

/** 拦截谓词：裸 sleep 命令 ∨ 本会话后台任务轮询循环。 */
export function isSleepPollingPattern(command: string): boolean {
	return isBareSleepCommand(command) || isBackgroundTaskPollLoop(command);
}

/**
 * 终态判定：先经协议总窄化守卫 isBackgroundTaskState 收窄（词表单源 = 协议
 * BACKGROUND_TASK_STATES，本文件不再持四态字面量拷贝——词表演进由协议侧单点承载，
 * 对账锁 = background-task.test.ts 守卫全集断言），终态本体仍委托协议
 * isTerminalState 单点。未知状态串 → 非终态（按可等待处理，与「缺 type 视为
 * 可等待」同方向：无法证明已结束就不当已结束）。
 */
function isTerminalTaskState(state: string): boolean {
	return isBackgroundTaskState(state) && isTerminalState(state);
}

/** Source ① 排除项：任务命令命中内置 force-longrun（dev server / watch / tail -f——无自然退出点，永远「在跑」，拿它们当等待对象会误拦一切）。 */
function isLongrunCommand(command: string): boolean {
	return FORCE_LONGRUN_PATTERN_ENTRIES.some((entry) => entry.pattern.test(command));
}

/** Source ② 判定：pending 差集里是否存在本会话可等待的活跃项。 */
function hasWaitablePendingEntries(entries: readonly unknown[], currentSessionId: string): boolean {
	for (const { data } of applyPendingDiff(scanPendingEntries(entries))) {
		// bash 域归 Source ① 唯一裁决（否则 builtin-longrun 后台任务经本源复活误拦）
		if (data.type === "bash") continue;
		// lifetime = 长存会话死亡债权，存活期恒在册，不是「等它完成」的对象
		if (data.kind === "lifetime") continue;
		// fork 继承的父会话登记残留（按 pending-notifications 同口径：仅 string 形态参与过滤）
		if (typeof data.sessionId === "string" && data.sessionId !== currentSessionId) continue;
		// 缺 type 视为可等待（未知形态宁可判忙——拒绝只发生在真有活跃工作时）
		return true;
	}
	return false;
}

/**
 * 当前会话是否存在「可等待的活跃异步工作」（两事实源合集，职责正交见文件头）。
 * 纯读判定：不写 task-store、不触碰 entries。
 */
export function hasWaitableActiveWork(input: WaitableWorkInput): WaitableWorkResult {
	const taskIds: string[] = [];
	for (const task of input.tasks) {
		if (task.sessionId !== input.currentSessionId) continue;
		if (isTerminalTaskState(task.state)) continue;
		// [pending-hold] detached 任务（blocking:false）不在可等待集合：不注册 pending、
		// 无完成通知、引擎收割门不计数——下面的释放指引（等唤醒 / collect_results）对它
		// 三句皆假，且它不持回合（结束 turn 不需要它完成）。权威判据是 blocking 字段；
		// isLongrunCommand 命令正则保留为旧数据的双保险（字段缺席 = blocking 缺省）。
		if (task.blocking === false) continue;
		if (isLongrunCommand(task.command)) continue;
		taskIds.push(task.taskId);
	}
	const waitable = taskIds.length > 0 || hasWaitablePendingEntries(input.entries, input.currentSessionId);
	return { waitable, taskIds };
}

/**
 * 拒绝文案（英文，模型可读）：给结论 + 一步可执行的替代，不给「稍后重试」类
 * 措辞（那会诱发模型再睡一轮——正是本拦截要掐灭的盲等循环）。
 *
 * 释放指引按宿主语境分流（[pending-hold] 配套）：交互式主会话进程常驻，结束 turn
 * 等完成通知是标准姿势；子代理会话在引擎收割门（pi-subagent-cli：agent_settled ∧
 * bash 在册集合已清）下结束 turn 同样安全——回合保持开放、完成事件唤醒下一轮。
 * 子代理额外提示 collect_results 可原地等（不想多一轮时）。
 */
export function buildSleepPollRejection(taskIds: readonly string[]): string {
	const count = taskIds.length;
	const headline =
		count > 0
			? `Rejected: ${count} background task${count === 1 ? "" : "s"} still running in this session — bash sleep polling is blocked.`
			: "Rejected: background work is still pending in this session — bash sleep polling is blocked.";
	// [pending-hold] 宿主语境判定：走包内判据单点（ext-guards isSubagentProcess——
	// 引擎 spawn 子代理时显式注入 TAIJI_AGENT_SUBAGENT=1，键演化时单点跟随）
	const inSubagent = isSubagentProcess();
	const lines = [
		headline,
		inSubagent
			? "End this turn now; the agent round stays open until pending background tasks finish, and the completion notification will wake you automatically. If you need the results before doing anything else, wait inline with collect_results instead."
			: "End this turn now; the completion notification will wake you automatically.",
	];
	if (count > 0) {
		const examples = taskIds.slice(0, MAX_LISTED_TASK_IDS).map((id) => `"${id}"`).join(", ");
		lines.push(`On-demand check: bash_output {task_id:"<id>"} (e.g. ${examples}).`);
	}
	lines.push("Batch-collect finished results with collect_results if available.");
	return lines.join("\n");
}
