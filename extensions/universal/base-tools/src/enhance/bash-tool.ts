/**
 * bash 工具同名 override 定义。
 *
 * 前台行为 100% 委托 pi 官方工厂 createBashToolDefinition——override 后工具的全部
 * 行为归本包负责，前台语义必须跟随 pi 版本升级而不是自研复刻（自研 spawn 会与
 * pi 升级双向漂移，截断规则 / shellPath / PI_* env / stdin transport 细节遗漏即回归）。
 * 本模块真正的增量：
 *  1. input schema 新增 background?: boolean（D2：工具名保持 bash，只扩 schema）
 *  2. description 重写——官方文案不含 background 用法，不重写则模型永远发现不了
 *     新参数，「模型主动要求后台」的路径不可达
 *  3. background:true 分支（M2）：spawn 后台任务立即返回 task_id（subagent 与主进程
 *     同语义——原 D14 全量降级已退役，见 background/subagent-guard.ts 文件头事实记录）
 *  4. 白名单强制后台（M4，D3/D13）：命令命中 force-test/force-longrun/用户正则 →
 *     无视 background 参数强制后台，忽略 LLM 显式 timeout；双模式 timeout 配置注入
 *     （前台未填 → foregroundTimeoutSeconds，后台未填 → backgroundTimeoutSeconds）
 *  5. 空闲转后台包装层（foreground-idle-to-background M1，矩阵 A5）：无超时（显式与
 *     配置注入均无）且未命中白名单、非 win32、idleBackgroundSec 非 null 的
 *     前台命令，命令原文写入 cmd.sh 后经包装脚本 taiji-fg-wrap 执行（空闲监控 + 转后
 *     台标记 + 输出落日志抄送，u-wrapper 交付物）；execute 收尾按转换状态文件（pid ×
 *     converted 转换标记位，C04-F1 带外通道——命令 stdout 不作判据；D4-2 该文件路径
 *     对命令不可推导）
 *     判定——还活着（B3 静默转后台 / B5 包装异常）→ registerConvertedTask 登记 + 守
 *     望收尾；已死且无标记行（B2 正常完成）→ 不登记零感知 + 三文件清理；已死但有
 *     标记行 → 照常登记（标记行在 = 通知承诺在 = 必登记，守望首轮 ESRCH 收尾兑现通
 *     知）；官方 execute 抛错且 abort 已置（B4 用户中止）→ 跳过判活直接清理三文件
 *     （组杀后僵尸窗口内 isPidAlive 对将死进程返回 true，判活登记 = 幽灵通知）。
 *     执行本体仍是官方 delegate.execute（包装命令串交官方原样跑），透传等价契约不变
 *     （A5 公理）。
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type {
	AgentToolResult,
	AgentToolUpdateCallback,
	BashToolDetails,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import { getProcessStartTimeSec, isPidAlive } from "@zhushanwen/extension-protocol/background-task";
import { Type } from "typebox";
import { isRecord, extensionPackageDirFromEnv, toErrorMessage } from "@zhushanwen/pi-ext-kit/guards";
import { getLogger } from "@zhushanwen/pi-ext-kit/logger";

import { truncateCommand } from "./background/command-display.ts";
import { redactSecrets } from "./background/redact.ts";
import { attachExitWatch } from "./background/exit-watch.ts";
import { emitPendingRegister } from "./background/notify.ts";
import {
	getRegistryPath,
	readRegistry,
	REGISTRY_WRITE_FAILED_TAG,
	resolveTaijiDataDir,
	taskToRegistryEntry,
	writeRegistryEntry,
} from "./background/registry.ts";
import {
	armBackgroundTimeout,
	generateTaskId,
	resolveBackgroundTimeoutSec,
	spawnBackgroundTask,
} from "./background/spawn-background.ts";
import { getAllTasks, getActiveTasks, registerSpawnedTask } from "./background/task-store.ts";
import { isTerminalState, type BackgroundTask } from "./background/types.ts";
import { loadBaseToolEnhanceConfig, type BaseToolEnhanceConfig } from "./config.ts";
import {
	compileForcePatterns,
	describeForceMatch,
	matchForceBackground,
	type ForcePatternMatch,
} from "./force-patterns.ts";
import {
	isLossyTruncatingPipe,
	reapAgedTaskLogs,
	retainedLogNote,
	shouldRetainForegroundLog,
} from "./background/log-retention.ts";
import { buildSleepPollRejection, hasWaitableActiveWork, isSleepPollingPattern } from "./background/sleep-poll-guard.ts";
import { loadProjectForcePatterns } from "./project-config.ts";

const logger = getLogger("base-tool-enhance");

/**
 * override 后的 bash input schema。
 *
 * 在官方 schema（bash.js bashSchema：command + timeout?）基础上只追加 background。
 * timeout 单位与官方一致 = 秒；background 缺省 false（不传 = 前台，等价官方行为）。
 */
const enhancedBashSchema = Type.Object({
	command: Type.String({ description: "Bash command to execute" }),
	timeout: Type.Optional(
		Type.Number({ description: "Timeout in seconds (optional; if omitted, the configured default timeout applies when set)" }),
	),
	background: Type.Optional(
		Type.Boolean({
			description:
				"Run in background: returns a task_id immediately instead of waiting for the command to finish. Default false.",
		}),
	),
	detached: Type.Optional(
		Type.Boolean({
			description:
				"With background: true: start the task detached — completion is NOT notified and it does not hold the agent round open (the engine will not wait for it before finishing the round). Use for servers/watchers whose completion nobody awaits; check progress on demand with bash_output. Lifecycle: it is killed on graceful host shutdown, but may survive as an orphan if the host is force-killed — it is not a daemon you can rely on. Default false (the task blocks the round until it finishes).",
		}),
	),
});

/**
 * 重写的 bash description（给 LLM 的，英文，风格对齐官方文案 bash.js:233）。
 *
 * description 文案必须覆盖的要点（覆盖要求由本注释直接承载）：
 *  1. background:true 语义（立即返回 task_id，bash_output 查询 / bash_kill 终止）
 *  2. 白名单命中命令自动转后台（即使未要求 background）
 *  3. timeout 单位秒、显式填写会被尊重（唯一例外：白名单强转后台时忽略，D13）
 *  4. 自动通知契约（统一话术 "DO NOT bash sleep"）：任务完成 steer 自动唤醒新
 *     turn（notify.ts），LLM 文案必须传达「不要 sleep 空等」——实测大量 agent
 *     启动后台任务后跑 bash sleep 轮询空等，机制在而契约不在所致
 *  5. 白名单命中两例外（G3-1 ②）：内置 test 条目单文件运行（无 --coverage/--watch）
 *     留前台；白名单命令携带截断管道（| grep/rg/tail/head 且同链无 tee）零执行拒收——
 *     指引去管道重跑、完成后检索 Output file（语义源 = isSingleFileTestRun /
 *     isLossyTruncatingPipe 与 truncatingPipeRefusedReply，文案描述必须随行为同步）
 *
 * bash_output / bash_kill 工具由 M2 单元注册，description 先行提及（D2 要求）。
 */
const ENHANCED_BASH_DESCRIPTION = [
	"Execute a bash command in the current working directory. Returns stdout and stderr.",
	"Output is truncated to last 2000 lines or 50KB (whichever is hit first). If truncated, full output is saved to a temp file.",
	"Optionally provide a timeout in seconds; an explicit timeout is respected, except when a whitelisted long-running command is force-routed to background. If no timeout is given, a configured default timeout applies when set.",
	"",
	"Background mode: set background: true to start the command without waiting for it. The tool returns immediately with a task_id, the pid, and an output file path.",
	"Completion is auto-notified: when the task finishes, a steer message with its output tail wakes your next turn — DO NOT bash sleep (e.g. run `sleep 30` in another bash call) or busy-wait while it runs. Do useful non-overlapping work, otherwise just stop and let the notification arrive. Ending the turn while a background task runs is safe: the agent round stays open and the completion wake resumes it (never abandon the task silently though — if the result no longer matters, bash_kill it first).",
	"detached: true (with background: true) starts the task WITHOUT completion notification and WITHOUT holding the round open — the engine will not wait for it before finishing the round. Use only for servers/watchers whose completion nobody awaits; check progress on demand with bash_output.",
	"bash_output {task_id} is for on-demand progress checks only (omit task_id to list known background tasks); never use it as a wait loop. Terminate a task with bash_kill {task_id}.",
	"",
	"Commands matching the force-background whitelist (test suites, dev servers, watch jobs and similar long-running commands) are automatically routed to background even when background was not requested; the result carries a task_id and completion auto-notifies — the same DO NOT bash sleep rule applies. Two exceptions: a built-in test entry that only runs a single test file (no --coverage/--watch) stays in the foreground; and a whitelisted command with a lossy truncating pipe (`| grep` / `| rg` / `| tail` / `| head` without `tee` in the same chain) is refused before execution — rerun it without the pipe, then grep/tail the returned Output file instead of re-running the command.",
	"",
	"Idle-to-background: when you give NO timeout (explicit or configured default) and the command is not whitelisted, the command runs under an idle monitor — if it produces no output for 600s (configurable), the tool call returns early with a [TAIJI-FG-BG] marker while the command keeps running (its output keeps going to a log file). That marker is NOT completion: there is no exit code yet. Read the captured output in the marker result first, then decide: keep waiting (the completion notification will arrive automatically — DO NOT bash sleep or busy-wait), check progress with bash_output, or terminate with bash_kill. A command that streams output continuously (monitors, tail -f style logs, while loops) never trips the idle threshold — pass an explicit timeout (it then runs natively and is killed at the deadline) or set background: true for such commands.",
].join("\n");

/**
 * spawn 后台任务并拼装立即返回的 tool result（白名单强转与显式 background:true
 * 两分支共用——spawn 入参、失败抛错、返回文案只有这一份，改文案不再有漏改分叉）。
 * extraNotes：分支差异文案（如 force 命中说明），插在 Output file 行与 Poll 指引之间。
 */
function startBackgroundAndReply(
	command: string,
	ctx: ExtensionToolContext,
	config: BaseToolEnhanceConfig,
	timeoutSec: number | undefined,
	extraNotes: string[] = [],
	blocking = true,
) {
	const spawned = spawnBackgroundTask({
		command,
		cwd: ctx.cwd,
		dataDir: resolveTaijiDataDir(),
		sessionId: ctx.sessionManager.getSessionId(),
		timeoutSec,
		// [pending-hold] 阻塞语义由调用分支裁决：显式 detached:true / 白名单 longrun 组
		// → false；缺省 true（显式 background 分支与强制路径都显式传入）
		blocking,
	});
	if (!spawned.ok) {
		throw new Error(spawned.error);
	}
	const { task } = spawned;
	const lines = [
		// F09-1：回执是模型可见面——命令原文落 cmd.sh/registry（取证需要，见 redact.ts
		// 文件头），但回显前脱敏，凭据不进模型上下文
		`Background task started: ${redactSecrets(truncateCommand(task.command))}`,
		`task_id: ${task.taskId}  pid: ${task.pid}`,
		`Output file: ${task.outputFile}`,
		...extraNotes,
		task.blocking === false
			? `Detached task: completion is NOT notified and it does not hold the agent round open. Check progress on demand: bash_output {task_id:"${task.taskId}"}; terminate with bash_kill {task_id:"${task.taskId}"}.`
			: `Completion is auto-notified — DO NOT bash sleep while waiting. On-demand check: bash_output {task_id:"${task.taskId}"} (or omit task_id to list all tasks); terminate with bash_kill {task_id:"${task.taskId}"}.`,
	];
	let isError = false;
	// BG3-02（ADR-0122⑧）：registry 登记写失败显式上报模型（此前静默吞掉，模型以
	// 「task_id 已返回 = 登记已落盘」——bash_output 历史 / 重启记录 / runtime reaper
	// 收殓三通道静默缺失）。任务本体已在跑且内存表已登记（task_id 照常可用），
	// isError 标记失败但指引不重试（重试 spawn 会产生重复任务）
	if (spawned.registryWriteError !== undefined) {
		lines.push(
			`${REGISTRY_WRITE_FAILED_TAG}: the task IS running (task_id above), but persisting its registry entry failed: ${spawned.registryWriteError}. `
				+ "It remains manageable via bash_output/bash_kill, but it will not survive a restart and the runtime reaper cannot collect it. Do NOT spawn it again — manage the existing task.",
		);
		isError = true;
	}
	return {
		content: [{ type: "text" as const, text: lines.join("\n") }],
		details: undefined as undefined,
		...(isError ? { isError: true as const } : {}),
	};
}

/**
 * 白名单命令尾随截断管道的拒绝回执（零执行返错）：文案给一步可执行的替代——去掉
 * 管道原样重跑，完成后检索返回的 Output file，不得为「换个过滤条件」重跑整条命令。
 */
function truncatingPipeRefusedReply(forceMatch: ForcePatternMatch) {
	const text =
		`Refused: commands matching force-background whitelist ${describeForceMatch(forceMatch)} always run in the background with their complete output persisted to the task log. ` +
		"A trailing output-truncating pipe (| grep / | rg / | tail / | head) would leave that log with only the filtered fragment, forcing a full re-run later. " +
		"Re-run the same command WITHOUT the pipe; the result returns a task_id and an Output file — grep/tail that file after completion instead of re-running the command.";
	return {
		content: [{ type: "text" as const, text }],
		details: undefined as undefined,
		isError: true as const,
	};
}

/**
 * 白名单强制后台分支（D3/M4，execute 复杂度拆出）：判定在 execute 内部、不改写
 * input——permission 审批的永远是原始 command/background/timeout（P1 探针结论的
 * 前提）。命中 → 强制走 background，无视 background:false/缺省；D13：忽略 LLM 显式
 * timeout（unified-hooks 时代「跑测试带 timeout」习惯会精确复刻 §2.2 要解决的失败
 * 模式），按「配置默认 → 不限」取值。未命中返回 undefined（execute 继续后续分支）。
 */
function forcedBackgroundReply(
	args: { command: string; timeout?: number },
	ctx: ExtensionToolContext,
	config: BaseToolEnhanceConfig,
): ReturnType<typeof startBackgroundAndReply> | undefined {
	const forceMatch = matchForceBackground(
		args.command,
		compileForcePatterns(
			config.forceBackgroundPatterns,
			config.disableBuiltinForcePatterns,
			loadProjectForcePatterns(ctx.cwd),
		),
	);
	if (forceMatch === undefined) return undefined;
	// G3-1 ②：命中白名单的命令恒以后台全量落盘形态执行；尾随截断管道（| grep / | rg /
	// | tail / | head 且无 tee）会让后台日志只剩过滤后的片段，agent 事后检索只能重跑整条重命令
	// （高耗时任务复发的直接形态）。不改写命令串（permission 审批的永远是原串，改写
	// 内部管道还会破坏引号 / 子 shell / 退出码语义），直接拒绝并给一步可执行的替代。
	// 判据排除 `||`（控制符不是管道，拒绝它等于误拒合法命令）
	if (isLossyTruncatingPipe(args.command)) return truncatingPipeRefusedReply(forceMatch);
	const timeoutSec = resolveBackgroundTimeoutSec(
		undefined,
		config.backgroundTimeoutSeconds ?? undefined,
	);
	// [pending-hold] 阻塞分类（与首条命中解耦）：内置 longrun 组（dev server / watch /
	// tail -f——命令语义上无自然退出点，完成无人等）= detached；test 组 = 阻塞。
	// 重叠命中修正（CR F-3）：longrun 先命中但 project/user 正则也命中时，配置方
	// 「要结果」的追加意图优先于内置 detached 分类（合并序只影响命中报告，分类另判）。
	const blocking =
		forceMatch.source !== "builtin-longrun" ||
		matchForceBackground(
			args.command,
			compileForcePatterns(config.forceBackgroundPatterns, true, loadProjectForcePatterns(ctx.cwd)),
		) !== undefined;
	const notes = [
		`Forced to background: command matched force-background whitelist ${describeForceMatch(forceMatch)}.`,
		...(blocking
			? []
			: [
					"Detached (longrun): completion is not notified and does not hold the agent round open — check progress with bash_output.",
				]),
		...(args.timeout !== undefined
			? [
					`Ignored explicit timeout ${args.timeout}s for whitelisted command ` +
						`(background timeout: ${timeoutSec !== undefined ? `${timeoutSec}s (config default)` : "unlimited"}).`,
				]
			: []),
	];
	return startBackgroundAndReply(args.command, ctx, config, timeoutSec, notes, blocking);
}

/**
 * 矩阵 A5 包装执行（execute 复杂度拆出）：包装执行 + 空闲转后台。执行本体仍是官方
 * delegate（包装命令串交官方原样跑，timeout 缺省 = 官方无超时语义；转后台后的超时 =
 * backgroundTimeoutSeconds，由 registerConvertedTask 的 armBackgroundTimeout 接线
 * 承担）。收尾统一读转换状态文件判定命令进程存活性：还活着（B3 静默转后台 / B5 包装
 * 异常）→ 登记；已死（B2 正常完成）→ 不登记零感知 + 三文件清理。
 *
 * B4 用户中止（abort 按进程组整组杀）前置跳过判活收尾：pi 组杀后抛错不等真实命令
 * 被系统收尸，收尾判活 isPidAlive（kill -0 只查 pid 存在性）对僵尸进程返回 true →
 * 误登记转后台任务 → 守望 2s 后 ESRCH 收尾发幽灵「finished」通知唤醒新回合。abort
 * 信号已置即属用户中止形态：直接清理三文件后原样上抛（无登记 = 无守望 = 无通知）。
 */
async function runWrappedForegroundExecute(
	toolCallId: string,
	args: { command: string },
	idleSec: number,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<BashToolDetails | undefined> | undefined,
	ctx: ExtensionToolContext,
	config: BaseToolEnhanceConfig,
	delegate: ReturnType<typeof createBashToolDefinition>,
) {
	const dataDir = resolveTaijiDataDir();
	const sessionId = ctx.sessionManager.getSessionId();
	// G3-1 ②：建新前台日志前按龄清理残留（ADR-0190 白名单 ③；事件驱动，无定时器）。
	// 契约不抛（单文件错误入 errors 并 warn），不影响前台执行链
	reapStaleTaskLogs(dataDir, sessionId);
	const plan = prepareForegroundWrap(args.command, dataDir, sessionId, idleSec);
	try {
		const result = await delegate.execute(
			toolCallId,
			{ command: plan.wrappedCommand, timeout: undefined },
			signal,
			onUpdate,
			ctx,
		);
		// 收尾判据（settleConvertedCommand 注释）：标记行在 = 承诺在 = 必登记——
		// pid 判死也不清理（收尾窗口死亡形态：命令恰在收尾窗口死亡时通知承诺
		// 不落空；矩阵 B4「用户中止」是另一形态，见下方 catch 分支）。
		// C04-F1：判据源 = 状态文件 converted 位（wrapper 写，带外通道），命令 stdout
		// 不再参与判定——输出不可信原则；D4-2：该文件路径对命令不可推导
		const settled = settleConvertedCommand(
			plan,
			dataDir,
			sessionId,
			config.backgroundTimeoutSeconds ?? undefined,
			{ retainTruncatedOutputLog: true },
		);
		if (settled === undefined) return result;
		// G3-1 ② B2 保留：日志 = 官方管道透传输出的未截断副本（管道前片段未捕获），
		// pi 结果截断时附注路径供模型检索日志而不是重跑命令（dmg-r1-1 如实口径）
		if ("retainedLogPath" in settled) return appendTextToResult(result, retainedLogNote(settled.retainedLogPath));
		let out = result;
		// B5 补标记：wrapper 未写转换标记（异常死亡未及打印标记行）时由本层补齐；B3
		// 已写 → 透传不动（登记后结果文本透传原则：标记行已在输出内，模型直接可读）。
		// 判据 = 状态文件 converted 位：wrapper 打印标记行与写转换标记是同一分支的双写
		if (!settled.wrapperMarkerPrinted) {
			out = appendTextToResult(out, buildConvertedMarkerNote(settled.task));
		}
		// BG3-02（ADR-0122⑧）：registry 登记写失败显式上报模型（不静默吞）
		if (settled.registryWriteError !== undefined) {
			out = appendTextToResult(out, buildRegistryWriteFailNote(settled.registryWriteError));
		}
		return out;
	} catch (err) {
		if (signal?.aborted === true) {
			cleanupWrapFiles(plan);
			throw err;
		}
		// 非 abort 的官方 execute 抛错（spawn 失败等形态——命令进程死活未定，
		// 判活收尾仍需执行）→ 收尾判定照走（抛错路径无 stdout 判据，恒按状态文件
		// pid/converted 判定），官方式错误原样上抛（不吞不改写）。不保留截断日志：
		// 抛错路径无回执可附注路径，留下的是无人消费的孤儿文件
		settleConvertedCommand(
			plan,
			dataDir,
			sessionId,
			config.backgroundTimeoutSeconds ?? undefined,
		);
		throw err;
	}
}

// ───────────── 空闲转后台包装层（foreground-idle-to-background，矩阵 A5）─────────────

/**
 * 包装脚本双形态探测（逐字对齐 plan/templates.ts getBuiltinTemplateDir 先例）：
 *  - 源码形态（npm 安装 / dev jiti 直接加载 src/enhance/bash-tool.ts）：本文件在 <pkg>/src/enhance，
 *    脚本在 `../../bin/taiji-fg-wrap`（包根 bin/，随 files 白名单发布）。
 *  - bundle 形态（staged 打包内置，esbuild 把本文件 inline 进包根 index.js）：
 *    __dirname = …/extensions/@zhushanwen/pi-base-tools，脚本由
 *    bundle-extensions.mjs 专项拷贝到同级 `bin/`。若仍按 `../bin` 推导会错位一级
 *    解析到 …/@zhushanwen/bin/taiji-fg-wrap（不存在）→ 打包版每条包装命令串指向
 *    不存在的脚本，全部常规前台命令 exit 127。
 * 探测先 bundle 形态后源码形态：两形态目录互斥（staged 无 src/；源码布局 src/ 下
 * 无 bin/），existsSync 判别即可定位；均缺失时回退源码形态路径（改写层只构造命令串
 * 不依赖脚本已存在——真 wrapper 缺失在执行期 exit 127 显性暴露，fail-fast 可见）。
 */
export function resolveFgWrapScriptPath(): string {
	// env 资源根（Pi-Bolt AOT 烘焙路径 → 运行时资源根 override）：staged scope 根下
	// 本包 bin/taiji-fg-wrap 在场才命中；缺失回退下方双形态探测，语义不变。
	const envPkgDir = extensionPackageDirFromEnv("pi-base-tools");
	if (envPkgDir !== undefined) {
		const envForm = join(envPkgDir, "bin", "taiji-fg-wrap");
		if (existsSync(envForm)) return envForm;
	}
	const bundleForm = fileURLToPath(new URL("./bin/taiji-fg-wrap", import.meta.url));
	if (existsSync(bundleForm)) return bundleForm;
	return fileURLToPath(new URL("../../bin/taiji-fg-wrap", import.meta.url));
}

/**
 * 包装脚本转后台标记行前缀（设计 §5 部件 3 三方契约）：wrapper 标记行与 B5 补标记
 * （buildConvertedMarkerNote）、user-bash 用户向标记行（USER_MARKER_NOTE）共用前缀。
 * 协议字面量单点定义，禁止第二份本地定义（双份字面量 = 协议漂移温床）。
 * C04-F1：标记行文本只是模型可读面，父侧收尾判据源 = 状态文件 converted 位——
 * 命令 stdout 不再作为任何判定输入（D4-2：该文件路径对命令不可推导）。
 */
export const FG_BG_MARKER_TAG = "[TAIJI-FG-BG]";

/** POSIX shell 单引号引用（包装命令串中路径段防空格/特殊字符；win32 不走本层——矩阵 A7）。 */
function shQuote(pathSegment: string): string {
	return `'${pathSegment.replace(/'/g, `'\\''`)}'`;
}

/** 包装命令执行的三文件（与任务日志同目录 = registry.json 同目录）。 */
interface ForegroundWrapPlan {
	taskId: string;
	/** 原始命令全文（登记条目的 command 字段） */
	command: string;
	cmdShPath: string;
	logFile: string;
	/** 转换状态文件路径（wrapper 写、改写层读；目录随机，见 prepareWrapFiles）。 */
	statePath: string;
	/** 转换状态文件所在目录（每任务随机名，清理时整目录删除）。 */
	stateDir: string;
	wrappedCommand: string;
	idleSec: number;
}

/** 三文件路径组（包装格协议载体——agent 侧 A5 格与 user_bash 格共享，见 prepareWrapFiles）。 */
export interface WrapFiles {
	taskId: string;
	cmdShPath: string;
	logFile: string;
	/** 转换状态文件（pid × converted 位）路径：**对命令不可推导**（D4-2，见 prepareWrapFiles）。 */
	statePath: string;
	/** 状态文件所在随机名目录：wrapper 只写此目录下的 statePath，父侧只读它就定了。 */
	stateDir: string;
}

/** 状态目录名前缀（可读标识；与命令可从 $0 推出的名字无关）。 */
const FG_WRAP_STATE_DIR_PREFIX = ".fg-wrap-state-";
/** 状态文件名（固定名 + 随机目录 = 路径不可推导；固定名对读侧友好）。 */
const FG_WRAP_STATE_FILE_NAME = "state.json";
/** 状态目录名随机段字节数（8 字节 = 64 bit 熵）。 */
const FG_WRAP_STATE_DIR_ENTROPY_BYTES = 8;

/**
 * 三文件构造（协议单点，两格共用）：taskId 预生成（--task-id 传包装脚本，--log 路径与
 * （可能的）登记条目共用同一 id——登记发生在收尾，包装脚本的标记行在退出时打印，id 必须
 * 事前已定）；命令原文写 cmd.sh（零转义、零长度限制——bash 直接解释文件，无注入面）。
 *
 * D4-2：转换状态文件（pid × converted 位，父侧收尾判据源）**不落在命令可推导的路径上**。
 * 修前它是 `<tasksDir>/<taskId>.pid`——命令的 $0 就是 `<tasksDir>/<taskId>.sh`，一条
 * `${0%.sh}.pid` 零成本算术就得到判据文件并可直接覆写成 `{pid:<活>"converted":true}`
 * 伪造转换承诺（幽灵任务 + 交付门禁持续拒绝，D4-2 实锤）。现落地：
 *   - 目录名 = `.fg-wrap-state-<16 hex>`（crypto 随机，与 taskId / cmd.sh 无任何推导关系）；
 *   - 文件名 = 固定 `state.json`（读侧友好；不可推导性由目录名提供）；
 *   - 路径经 --state-file argv 显式传给 wrapper（wrapper 不自己拼），父侧判据只读此路径。
 * 残余（已接受边界，ADR-0122⑩ 信任边界内不设防）：同 uid 对手可 readdir 本会话的
 * background-tasks 目录枚举出 `.fg-wrap-state-*`（或 `ps -o args= -p $PPID` 读 wrapper
 * argv）仍能拿到路径并覆写。本修复的目标是**断开零成本 $0 映射**（一条 printf 基于自身
 * $0 即可伪造），不是同 uid 沙箱——后者超出进程模型能力。
 *
 * 定义协议字面量时勿引入第二份拼装点：两格（agent A5 / user_bash）已共用本函数，
 * 路径组任何字段的新增/改名必须同步 user-bash-interceptor 的 plan 与 wrapper 参数面。
 */
export function prepareWrapFiles(command: string, dataDir: string, sessionId: string): WrapFiles {
	const taskId = generateTaskId();
	const tasksDir = dirname(getRegistryPath(dataDir, sessionId));
	const cmdShPath = join(tasksDir, `${taskId}.sh`);
	const logFile = join(tasksDir, `${taskId}.log`);
	const stateDir = join(
		tasksDir,
		`${FG_WRAP_STATE_DIR_PREFIX}${randomBytes(FG_WRAP_STATE_DIR_ENTROPY_BYTES).toString("hex")}`,
	);
	const statePath = join(stateDir, FG_WRAP_STATE_FILE_NAME);
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(tasksDir, { recursive: true });
	writeFileSync(cmdShPath, command.endsWith("\n") ? command : `${command}\n`, "utf8");
	return { taskId, cmdShPath, logFile, statePath, stateDir };
}

/**
 * A5 改写：命令原文写 cmd.sh（prepareWrapFiles 单点）并构造包装命令串交官方 execute。
 */
function prepareForegroundWrap(
	command: string,
	dataDir: string,
	sessionId: string,
	idleSec: number,
): ForegroundWrapPlan {
	const files = prepareWrapFiles(command, dataDir, sessionId);
	const wrappedCommand = [
		shQuote(resolveFgWrapScriptPath()),
		"--idle",
		String(idleSec),
		"--task-id",
		files.taskId,
		"--log",
		shQuote(files.logFile),
		"--state-file",
		shQuote(files.statePath),
		"--",
		shQuote(files.cmdShPath),
	].join(" ");
	return { ...files, command, wrappedCommand, idleSec };
}

/**
 * 转换状态文件读取（wrapper 写、改写层读的协议载体，bin/taiji-fg-wrap 实装对齐）：单行
 * JSON `{"pid":<n>,"pidStartTimeSec":<epoch秒>}`（转换分支追加 `"converted":true`），
 * 读侧只消费 pid 与 converted。pidStartTimeSec 不作为登记值（它是 wrapper spawn 后的
 * 墙钟近似，跨秒边界可比真实启动秒大 1；身份校验消费方与 getProcessStartTimeSec 严格
 * 相等比对无容差，采信近似值会恒失配 → 守望首轮误判 pid 复用、假终态+假完成通知——
 * 见 registerConvertedTask 同源直读）。解析防御：文件缺失 / JSON 损坏 / 字段非法 →
 * pid undefined（不崩溃、不误判活）。
 *
 * 状态文件缺失 = wrapper 在 spawn 与写状态文件的毫秒窗口内被杀（设计 §5 部件 1 已接受
 * 形态：B5 兜底对该次失效，命令进程可能残留，与 pi 原生执行中宿主崩溃的残留同级）→
 * 不登记（无 pid 可管），cmd.sh 尽力清理。
 *
 * converted（C04-F1 带外通道）：wrapper 打印转后台标记行的同一分支同步写进状态文件的
 * 转换事件位（true = 转换承诺在）——父侧收尾判据源，命令 stdout 不再参与判定（输出
 * 不可信原则：命令可从 $0 自提 taskId 伪造标记行文本）。D4-2：该文件路径对命令不可
 * 推导（prepareWrapFiles 的随机名目录），修前 `$0 → ${0%.sh}.pid` 的零成本映射已断开；
 * 残余（同 uid 对手 readdir/ps 枚举路径）属信任边界内已接受形态，登记见 prepareWrapFiles。
 */
export function parseStateFile(statePath: string): { pid?: number; converted?: boolean } {
	let raw: string;
	try {
		raw = readFileSync(statePath, "utf8").trim();
	} catch {
		return {};
	}
	const toPid = (value: unknown): number | undefined => {
		const n = typeof value === "number" ? value : Number.parseInt(String(value), 10);
		return Number.isInteger(n) && n > 0 ? n : undefined;
	};
	// JSON 单一契约（wrapper 写侧自首个交付起只写 {"pid",...} 形态，无旧文本格式）；
	// 缺失 / 损坏 / 字段非法 → {}（不崩溃、不误判活）
	if (!raw.startsWith("{")) return {};
	try {
		const parsed: unknown = JSON.parse(raw);
		if (isRecord(parsed)) {
			const pid = toPid(parsed.pid);
			const converted = parsed.converted === true ? true : undefined;
			if (pid !== undefined) return { pid, ...(converted !== undefined ? { converted } : {}) };
		}
	} catch (err) {
		// JSON 损坏 → {}（协议防御路径）；warn 留痕（taste/no-silent-catch）
		logger.warn(`[bash-tool] fg-wrap marker 解析失败，按缺失处理: ${String(err)}`)
	}
	return {};
}

/**
 * 转后台登记（只登记不 spawn）：包装命令 execute 返回、收尾判定命令进程还活着
 * （B3 静默转后台 / B5 包装异常兜底）时的登记入口。三步对齐 spawnBackgroundTask 登记
 * 链路（spawn-background.ts 范式）：
 *   ① registerSpawnedTask（内存单例表，运行时权威）
 *   ② writeRegistryEntry（registry 落盘 running 条目；失败经返回值 registryWriteError
 *     带出，BG3-02——登记失败显式上报模型，不静默）
 *   ③ emitPendingRegister（pending:register emit——session_start 差集对账前提）
 * 不挂 attachExitCollector（转后台命令非本进程 child，无 exit 事件边沿）——退出感知
 * 由 exit-watch.ts 的 pid 守望承载（attachExitWatch，部件 5）。
 * 超时启用接线（矩阵 C2）：backgroundTimeoutSeconds 经 armBackgroundTimeout（自
 * spawn-background.ts 导出）挂 task.timeoutTimer——漏接则转后台任务不受后台超时约束。
 * 并发语义：**无并发上限**（用户裁决：删除 maxConcurrentBackground，后台 bash 不限制
 * 并发）——登记进表即为 running 条目、计入 countActiveTasks，从不拒绝。
 */
export function registerConvertedTask(opts: {
	taskId: string;
	pid: number;
	command: string;
	dataDir: string;
	sessionId: string;
	timeoutSec?: number;
	/**
	 * wrapper 转换状态文件的随机名目录（prepareWrapFiles 产出）。传入后条目携带它，
	 * 终态化时由 task-store 整目录删除（D4R-3 回收路径）；缺省 = 调用方自行负责。
	 */
	stateDir?: string;
}): { task: BackgroundTask; registryWriteError?: string } {
	const registryPath = getRegistryPath(opts.dataDir, opts.sessionId);
	const outputFile = join(dirname(registryPath), `${opts.taskId}.log`);
	// pidStartTime（pid 复用防御，spawn-background M3 补写同款）：登记时同源直读
	// getProcessStartTimeSec——与全部身份校验消费方（守望 / bash_kill / 后台超时 /
	// reaper）同经 ps lstart，严格相等比对（pidStartMatchesRegistered 无容差）才能
	// 成立。状态文件的 pidStartTimeSec 是 wrapper 墙钟近似（跨秒边界可比真实值大
	// 1），采信它会让守望首轮误判 pid 复用 → 对在跑任务假终态+假完成通知。登记时
	// 进程刚经 isPidAlive 验活（改写层收尾判定），直读几乎必成；读不到省略（消费方
	// 降级 startedAt 秒级校验兜底——floor 单调性零误跳，优于回退墙钟近似值）
	const pidStartTime = getProcessStartTimeSec(opts.pid);
	const task: BackgroundTask = {
		taskId: opts.taskId,
		pid: opts.pid,
		command: opts.command,
		outputFile,
		registryPath,
		startedAt: Date.now(),
		state: "running",
		ownerPiPid: process.pid,
		sessionId: opts.sessionId,
		...(pidStartTime !== undefined ? { pidStartTime } : {}),
		// 终态回收目标（task-store finalizeTask → releaseTaskStateDir）：转后台任务的
		// 状态目录在收尾判定读毕后无消费者，不带走就会每任务留一个目录
		...(opts.stateDir !== undefined ? { stateDir: opts.stateDir } : {}),
		// child 缺省：转后台命令非本进程 spawn，无 ChildProcess 句柄（exit 感知归守望）
	};
	if (opts.timeoutSec !== undefined) {
		armBackgroundTimeout(task, opts.timeoutSec);
	}
	registerSpawnedTask(task);
	// BG3-02：registry 写失败不阻断登记链（内存表 + 守望 + pending emit 照走——任务
	// 已接管），但失败显式带出（返回值 registryWriteError），由调用方拼进模型可见
	// 结果（ADR-0122⑧；不重试——时间平抑红线）
	const registryWrite = writeRegistryEntry(registryPath, taskToRegistryEntry(task));
	emitPendingRegister(task);
	// 退出感知守望（部件 5）：2s 轮询 pid，ESRCH / pid 复用 → finalize 链收尾
	attachExitWatch(task);
	return {
		task,
		...(registryWrite.success ? {} : { registryWriteError: registryWrite.error }),
	};
}

/**
 * 三文件清理（cmd.sh / 日志 / 转换状态文件所在随机目录）。B2 无登记条目则文件无消费方，
 * 输出已经官方管道完整透传；防「调用频次 × 会话寿命」的单调累积）。对中途异常尽力而为
 * （rmSync force，缺哪个删哪个）。导出供 user-bash-interceptor 复用（两格同一协议、
 * 同一清理动作单点）。
 *
 * 状态文件目录整体递归删（D4-2）：目录名随机、内容只有 state.json（接管/转化后可能残留），
 * 整目录删是唯一完整清理面（只删本任务自己创建的目录）。目录已被外部删除时静默忽略。
 *
 * 「清理后来才发生」的路径（登记了的任务）：本函数只服务「不登记」三条路（B2 正常完成 /
 * 判死无转换标记 / abort / spawn 失败）。登记成功时日志要留作 bash_output 与通知 tail 的
 * 数据源，不能就地删；状态目录随条目带走（registerConvertedTask 的 stateDir），由
 * task-store 在任务终态化时整目录回收（finalizeTask → releaseTaskStateDir）——三条终态
 * 入口（exit 边沿 / 守望 / 进程退出收殓）全覆盖，无定时器无保留期。
 */
export function cleanupWrapFiles(
	files: Pick<WrapFiles, "cmdShPath" | "logFile" | "stateDir">,
	opts?: { retainLog?: boolean },
): void {
	// retainLog = B2 截断保留（G3-1 ②）：cmd.sh 与状态目录照删，只豁免日志——完整输出
	// 只存在于该文件，删除会迫使 agent 重跑整条命令。缺省不保留，user-bash-interceptor
	// 复用点零影响
	for (const path of [files.cmdShPath, ...(opts?.retainLog === true ? [] : [files.logFile])]) {
		try {
			rmSync(path, { force: true });
		} catch (err) {
			logger.debug("fg-wrap cleanup failed (best-effort)", {
				detail: { path, err: toErrorMessage(err) },
			});
		}
	}
	try {
		rmSync(files.stateDir, { recursive: true, force: true });
	} catch (err) {
		logger.debug("fg-wrap state dir cleanup failed (best-effort)", {
			detail: { stateDir: files.stateDir, err: toErrorMessage(err) },
		});
	}
}

/**
 * execute 收尾统一判定（§4.3 登记判据 = pid 存活性 × 转换标记位，B2/B3/B5 与收尾窗口
 * 死亡形态收口；矩阵 B4「用户中止」不经此——调用方 catch 分支 abort 前置跳过判活）：
 *  - 状态文件可读且 pid 活 → 登记为后台任务（返回条目，调用方按需补标记行）
 *  - 判死且无转换标记（converted 非 true）→ 不登记零感知 + 删除本次三文件（B2 正常
 *    完成：输出已经官方管道完整透传，无登记条目则文件无消费方）；G3-1 ② 例外：命令
 *    含截断管道且未 tee 落盘（shouldRetainForegroundLog）且调用方声明会附注路径
 *    （retainTruncatedOutputLog）→ 保留 <taskId>.log 并返回 retainedLogPath，其余两件
 *    照删
 *  - 判死但有转换标记（收尾窗口死亡形态）→ 照常登记：标记在 = 承诺在（"It will notify on
 *    completion"）= 必登记——无登记无守望则通知永不到来，且三文件清理会让标记行引用
 *    的日志路径落空。登记后 attachExitWatch 首轮（≤2s）ESRCH 收尾、通知兑现，退出码
 *    如实报 unknown（转后台任务退出码结构性不可得，notify.ts 已登记形态）。
 *  - 状态文件不可读（pid undefined）→ 不登记 + 尽力清理（spawn 毫秒窗口被杀的设计已
 *    接受代价；「标记在 + 状态文件缺失」真实序列不可达——转换标记写在监控循环内，
 *    前提是状态文件早已写毕，防御侧仍走清理：无 pid 可管，登记无载体）。
 * 转换标记位（C04-F1）= 状态文件的 converted 位（wrapper 打印标记行的同一分支写入，
 * 带外通道；D4-2 已让该文件路径对命令不可推导）：返回值 wrapperMarkerPrinted 与调用方
 * 「登记后不重复补标记」逻辑形成同一判据双向闭合：标记在 = 承诺在 = 必登记；登记成功
 * 且标记未写 = 必补标记（B5）。
 */
type SettleRegistered = { task: BackgroundTask; wrapperMarkerPrinted: boolean; registryWriteError?: string };
/** 收尾判定结果：登记为后台任务 / B2 保留了截断日志（无登记条目，调用方附注路径）/ undefined。 */
type SettleOutcome = SettleRegistered | { retainedLogPath: string };

function settleConvertedCommand(
	plan: ForegroundWrapPlan,
	dataDir: string,
	sessionId: string,
	backgroundTimeoutSec: number | undefined,
	opts?: { retainTruncatedOutputLog?: boolean },
): SettleOutcome | undefined {
	const { pid, converted } = parseStateFile(plan.statePath);
	if (pid === undefined || (!isPidAlive(pid) && converted !== true)) {
		// B2 保留仅限「状态文件可读 + pid 已死 + 无转换标记」形态——状态文件不可读
		// （pid undefined）的毫秒窗死亡形态无有效日志可留，照旧全清
		const retainLog = pid !== undefined && opts?.retainTruncatedOutputLog === true && shouldRetainForegroundLog(plan.command);
		cleanupWrapFiles(plan, { retainLog });
		return retainLog ? { retainedLogPath: plan.logFile } : undefined;
	}
	const { task, registryWriteError } = registerConvertedTask({
		taskId: plan.taskId,
		pid,
		command: plan.command,
		dataDir,
		sessionId,
		timeoutSec: backgroundTimeoutSec,
		stateDir: plan.stateDir,
	});
	return {
		task,
		wrapperMarkerPrinted: converted === true,
		...(registryWriteError !== undefined ? { registryWriteError } : {}),
	};
}

/** B5 补标记（设计 §3.2 失败路径）：wrapper 异常死亡未及打印标记行时，由改写层在结果尾部补齐（命令仍在跑、日志路径、查询/终止用法）。 */
function buildConvertedMarkerNote(task: BackgroundTask): string {
	return [
		`${FG_BG_MARKER_TAG} Command moved to background (the wrapper exited without printing its marker) — still running, NOT finished (no exit code yet).`,
		`Full log: ${task.outputFile}`,
		`Check: bash_output {task_id:"${task.taskId}"}; terminate: bash_kill {task_id:"${task.taskId}"}.`,
		"It will notify on completion — DO NOT bash sleep while waiting.",
	].join("\n");
}

/** 首个 text 块尾部追加（无 text 块则追加一块；content 类型面 = pi AgentToolResult 判别联合，窄化零断言）。 */
function appendTextToResult<T extends AgentToolResult<unknown>>(result: T, note: string): T {
	for (const block of result.content) {
		if (block.type === "text") {
			block.text = `${block.text}\n${note}`;
			return result;
		}
	}
	result.content.push({ type: "text", text: note });
	return result;
}

/**
 * BG3-02（ADR-0122⑧）：registry 登记写失败的可读上报行——登记失败显式上报模型，
 * 不再静默吞 {success:false}；任务本体已在跑（bash_output/bash_kill 全程可用），
 * 文案如实告知持久化缺失的后果面（重启丢失 / reaper 不可收殓）。
 */
function buildRegistryWriteFailNote(error: string): string {
	return `${REGISTRY_WRITE_FAILED_TAG}: the conversion was registered in-process, but persisting its registry entry failed: ${error}. `
		+ "The task stays manageable via bash_output/bash_kill in this session, but it will not survive a restart and the runtime reaper cannot collect it.";
}

/**
 * 转后台标记行的结构化判定 → 已删（C04-F1）：父侧收尾判据不再解析命令 stdout 的
 * 标记行文本——标记行文本对命令输出不可信（命令可从 $0 自提 taskId 伪造
 * `[TAIJI-FG-BG] …{task_id:"<id>"}…` 双子串行，已死命令谎报承诺 → 幽灵任务 + 幽灵
 * 完成通知，攻击探针 card04 P1 实测复现）。转换判据源 = wrapper 写进转换状态文件的
 * converted 位（带外通道，见 parseStateFile；D4-2 该文件路径对命令不可推导）；标记行
 * 文本仍由 wrapper 打印给模型读（三方协议的可读面），但不再是任何判定的输入。
 */

/**
 * 残留日志按龄清理（G3-1 ②）：活跃（非终态）任务的 outputFile 快照作保护集，交
 * reapAgedTaskLogs 删超龄 .log。两个事件边沿调用：每次建新前台日志前（本文件
 * runWrappedForegroundExecute）与 session_start（index.ts）——无定时器无轮询，时间只经
 * Date.now() 作保留期窗口起点进入（ADR-0190 白名单 ③「残留文件/日志按龄清理」）。
 * 导出供 index.ts 复用同一构造（保护集口径单点）。
 */
export function reapStaleTaskLogs(dataDir: string, sessionId: string): void {
	const registryPath = getRegistryPath(dataDir, sessionId);
	const activeOutputFiles = new Set(
		getAllTasks().filter((task) => !isTerminalState(task.state)).map((task) => task.outputFile),
	);
	// 跨进程保护：本进程内存表只含本进程 spawn 的条目，同 session 目录还有其他 pi 进程
	// （桌面端附着进程）的 running 条目——不并入则它们静默超 7 天的日志会被本进程误删。
	// readRegistry 对 EACCES / 被置换为 FIFO 或目录等形态显式上抛（协议登记的攻击面）：
	// 保护集立不起来就不删，warn 后跳过本次清理，维持本函数「不抛」契约
	let registryEntries;
	try {
		registryEntries = readRegistry(registryPath);
	} catch (err) {
		logger.warn(`Stale task log cleanup skipped: background task registry unreadable: ${toErrorMessage(err)}`);
		return;
	}
	for (const entry of registryEntries.values()) {
		if (!isTerminalState(entry.state)) activeOutputFiles.add(entry.outputFile);
	}
	const { errors } = reapAgedTaskLogs(dirname(registryPath), {
		now: Date.now(),
		activeOutputFiles,
	});
	for (const { path, error } of errors) {
		logger.warn(`Stale task log cleanup failed for ${path}: ${error}`);
	}
}

/**
 * 构建 bash override 的 ToolDefinition。
 *
 * cwd 处理：官方工厂在调用时固化 cwd（execute 闭包捕获），而 extension load 时机
 * 早于会话 cwd 确定。因此以 execute 时 ctx.cwd 为权威：cwd 变化（cd / session 切换）
 * 就地重建 delegate；同 cwd 复用（工厂是纯函数，重建仅多创建 ops 闭包，单槽缓存
 * 防止每次工具调用重复构建）。promptSnippet / promptGuidelines / renderCall /
 * renderResult 等未覆盖字段从官方 delegate 展开透传——override 掉整个 definition
 * 后不透传会丢掉系统提示里的工具片段（types.d.ts ToolDefinition：无 promptSnippet
 * 的 custom tool 会被 Available tools 段省略）与 TUI 渲染（pi 0.84.1 bash 实装的
 * renderCall 命令格式化 / renderResult elapsed 计时与富结果组件）。
 */
export function createBashOverrideToolDefinition() {
	let cachedCwd: string | undefined;
	// 官方工厂返回值的形状 = ToolDefinition（bash.js createBashToolDefinition），
	// 类型交由 pi 公开导出推断，不在本地重复声明（防与 pi 升级漂移）。
	type OfficialBashTool = ReturnType<typeof createBashToolDefinition>;
	let cachedDelegate: OfficialBashTool | undefined;

	const getDelegate = (cwd: string): OfficialBashTool => {
		if (cachedDelegate === undefined || cachedCwd !== cwd) {
			cachedDelegate = createBashToolDefinition(cwd);
			cachedCwd = cwd;
		}
		return cachedDelegate;
	};

	// registerTool 发生在 extension load 时（无 execute ctx），初始 delegate 用
	// 进程 cwd 建立——name/label/promptSnippet/renderCall/renderResult 等静态字段与
	// cwd 无关，execute 路径会被 getDelegate(ctx.cwd) 纠正。
	const initial = getDelegate(process.cwd());

	return {
		// 官方 delegate 展开透传（render 面委托）：pi 0.84.1 bash definition 实装带
		// renderCall（命令格式化）/ renderResult（elapsed 计时、富结果组件），独立
		// pi TUI 用户安装本包后渲染不降级为通用组件——凡未在下方显式覆盖的字段
		// （label/promptSnippet/promptGuidelines/renderCall/renderResult 等）全部随
		// delegate 透传，cwd 重建 delegate 时静态闭包引用不变（render 闭包与 cwd 无关）
		...initial,
		// D2（禁止改名）：桌面侧六处按工具 key 'bash' 硬编码（truncate-tool-output、
		// useToolMeta、block-icon、pi-preset BUILTIN_TOOLS 与 deniedTools、permission
		// extractCommand）——改名后这些消费方全部失配，审批退化为逐次弹窗、渲染错位
		name: initial.name, // "bash"：同名覆盖内置工具（agent-session _refreshToolRegistry 后注册者胜）
		description: ENHANCED_BASH_DESCRIPTION,
		parameters: enhancedBashSchema,
		async execute(
			toolCallId: string,
			args: { command: string; timeout?: number; background?: boolean; detached?: boolean },
			signal: AbortSignal | undefined,
			// 与官方 delegate 同型（展开透传后泛型 TDetails=BashToolDetails|undefined
			// 随 render 面传入，execute 签名必须对齐，否则 registerTool 赋值检查不过）
			onUpdate: AgentToolUpdateCallback<BashToolDetails | undefined> | undefined,
			// pi 1.0.0：ToolDefinition.execute 第 5 参 ctx 收窄为 ExtensionToolContext
			// （ExtensionContext + tools/executeTool，嵌套工具调用点）
			ctx: ExtensionToolContext,
		) {
			// 配置每次 execute 读时加载（热重载契约：禁止上层缓存，同进程改配置文件
			// 不重启即生效）。全部路径不区分进程形态：白名单 / background / idle 转后台
			// 在 subagent 与主进程同语义（subagent-bash-bg 裁决：D14 全量降级退役，
			// 事实记录见 background/subagent-guard.ts 文件头）
			const config = loadBaseToolEnhanceConfig();

			// G3-1 ③：sleep 盲等轮询反模式硬拦截（工具入参反模式，零定时器零判死）。必须
			// 先于 forcedBackgroundReply：轮询循环体可能含 tail -f 等白名单片段，先白名单会
			// 把轮询循环本体转成后台任务（自指轮询）。拒绝发生在任何执行之前，permission
			// 审批原串不变式不受影响；无可等待活跃工作时放行，继续后续分支
			if (isSleepPollingPattern(args.command)) {
				const work = hasWaitableActiveWork({
					tasks: getActiveTasks(),
					entries: ctx.sessionManager.getEntries?.() ?? [],
					currentSessionId: ctx.sessionManager.getSessionId(),
				});
				if (work.waitable) {
					return {
						content: [{ type: "text" as const, text: buildSleepPollRejection(work.taskIds) }],
						details: undefined as undefined,
						isError: true as const,
					};
				}
			}

			// 白名单强制后台（D3/M4）：判定在 execute 内部、不改写 input——permission
			// 审批的永远是原始 command/background/timeout（P1 探针结论的前提）。命中 →
			// 强制走 background，无视 background:false/缺省（分支本体见 forcedBackgroundReply）。
			// subagent 与主进程同语义
			const forced = forcedBackgroundReply(args, ctx, config);
			if (forced !== undefined) return forced;

			// background 分支（M2）：显式 background:true（subagent 与主进程同语义）。
			// abort/interrupt
			// 不传播到后台任务（D15）：本分支不接触 signal，立即返回
			if (args.background === true) {
				// timeout 优先级：LLM 显式值 > 配置默认 > 不限；无效显式值沿用
				// pi 内置文案抛错（注入只发生在「LLM 未填 && 配置了默认」，D4）
				const timeoutSec = resolveBackgroundTimeoutSec(args.timeout, config.backgroundTimeoutSeconds ?? undefined);
				// [pending-hold] detached:true → 不阻塞回合收割（无完成通知，见 schema 文案）
				return startBackgroundAndReply(args.command, ctx, config, timeoutSec, [], args.detached !== true);
			}
			const delegate = getDelegate(ctx.cwd);
			// 前台路径：只转发官方 schema 已识别的字段（command/timeout），background
			// 是本包增量，官方 execute 不认识（其解构也只取这两个键，显式构造让
			// 「本层转发侧」在代码上自解释）。background 缺省/false（主进程与 subagent
			// 同）都落到这条路径。
			//
			// 前台 timeout 注入（M4/G3）：LLM 未填 && foregroundTimeoutSeconds 配置了
			// 默认 → 注入；默认 null 不注入。注入与进程形态正交（主进程/subagent 同一
			// 逻辑）——前台默认超时是全局挂死保护
			const foregroundTimeout =
				args.timeout !== undefined ? args.timeout : (config.foregroundTimeoutSeconds ?? undefined);

			// 矩阵 A3/A4（§4.4 timeout 与转后台互斥分工，A 级）：超时存在（显式或配置
			// 注入）= 模型/用户已选定「到点杀」处置策略，命令原样交官方——不包装、无
			// 转后台。两机制互斥，无并存武装。
			if (foregroundTimeout !== undefined) {
				return delegate.execute(
					toolCallId,
					{ command: args.command, timeout: foregroundTimeout },
					signal,
					onUpdate,
					ctx,
				);
			}

			// 矩阵 A5 前置例外（全部回落官方原生；原 A6 子代理排除项已随 D14 降级一并
			// 退役——subagent-bash-bg 裁决，subagent 与主进程同走包装层）：
			//  - A7：win32 回落（包装脚本暂不支持 Windows，差距 G7，M3 波次消除）
			//  - N3：idleBackgroundSec=null（用户显式关闭机制，opt-out 语义）
			const idleSec = config.idleBackgroundSec;
			if (process.platform === "win32" || idleSec === null) {
				return delegate.execute(
					toolCallId,
					{ command: args.command, timeout: undefined },
					signal,
					onUpdate,
					ctx,
				);
			}

			// 矩阵 A5：包装执行 + 空闲转后台（执行本体见 runWrappedForegroundExecute）。
			return runWrappedForegroundExecute(
				toolCallId,
				args,
				idleSec,
				signal,
				onUpdate,
				ctx,
				config,
				delegate,
			);
		},
	};
}
