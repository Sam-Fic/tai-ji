/**
 * 前台截断输出日志保留判据 + 按龄清理器（设计 §5.3 G3-1 第 2 项）。
 *
 * 职责边界：本模块只提供**纯判定与纯清理原语**——不改写命令、不碰 wrapper、不持任何
 * 状态。调用时机由宿主（bash-tool.ts / index.ts 的 session_start）决定：
 *  - `shouldRetainForegroundLog`：前台包装命令正常退出（B2 分支）时决定是否保留
 *    `<taskId>.log`（替代无条件 rmSync）；
 *  - `reapAgedTaskLogs`：`session_start` 与每次创建新前台日志之前事件驱动调用，
 *    清理超龄且不被活跃任务引用的残留 `.log`——ADR-0190 白名单 ③（残留文件/日志
 *    按龄清理），非主动调用不运行，模块内零定时器零轮询；
 *  - `retainedLogNote`：保留发生时拼进工具结果的可读提示行。
 *
 * 时间纪律（ADR-0190）：`now` 一律由调用方传入（Date.now() 只允许出现在调用点的
 * 事件边沿上），模块内禁止 setTimeout/setInterval/Date.now() 作为任何判据。
 */

import { lstatSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";

import { isEnoentError, toErrorMessage } from "@zhushanwen/pi-ext-guards";

/**
 * 管道截断过滤形态：命令把官方管道透传的输出经 grep/rg/tail/head 过滤后才呈现给模型。
 * 不锚定分隔符（`|` 字面即管道语义；`||` 分支位紧邻 grep 属保守误保留——保留只是多留
 * 一个日志文件，漏判则是输出真丢失，两侧不对称取保守侧）。
 */
const OUTPUT_TRUNCATION_PIPE_PATTERN = /\|\s*(?:grep|rg|tail|head)\b/;

/**
 * `tee` 作为命令词出现（锚定命令位：命令开头 / `;` / `&&` / `||` / `|` / 换行之后，
 * 允许空白间隔）。`tee -a`（追加）与 `tee`（覆盖）都算已落盘——全量输出已在磁盘上，
 * agent 随后可直接检索该文件，无需依赖本扩展保留日志。
 * 不匹配 `xtee` / `output.txt` 之类词中片段：锚定后的 `\b` 只放行独立命令词。
 */
const TEE_COMMAND_ANCHOR = /(?:^|;|&&|\|\||\||\n)\s*tee\b/;

/**
 * 命令含管道截断过滤（完整输出会在管道中被丢弃，官方管道只透传过滤后的部分）。
 * 仅判据原语，保留决策见 shouldRetainForegroundLog。
 */
export function hasOutputTruncationPipe(command: string): boolean {
	return OUTPUT_TRUNCATION_PIPE_PATTERN.test(command);
}

/** `tee` 已在命令内显式落盘（全量输出已有消费者）。 */
export function hasTeePersist(command: string): boolean {
	return TEE_COMMAND_ANCHOR.test(command);
}

/**
 * 拒绝路径专用判据（G3-1 ② 强制后台入口）：与 hasOutputTruncationPipe 的区别是排除 `||`
 * 邻接——`a || grep x` 不是管道，a 的 stdout 经官方管道完整透传，拒绝它会让合法命令被拒
 * 且「去掉管道重跑」的指引丢掉回退分支语义。
 */
const TRUNCATING_OUTPUT_PIPE_RE = /(?<!\|)\|(?!\|)\s*(?:grep|rg|tail|head)\b/;

/** 命令含会把后台日志截成片段的真管道（排除 `||` 控制符）。 */
export function hasTruncatingOutputPipe(command: string): boolean {
	return TRUNCATING_OUTPUT_PIPE_RE.test(command);
}

/**
 * 语句分隔（`;` / `&&` / `||` / 换行）切出管道链：单条 `|` 是链内阶段分隔不切。引号不
 * 识别——谓词用途是「不丢输出」，切错了只会多保留或多拒，方向安全。
 */
const PIPELINE_CHAIN_SPLIT_RE = /\|\||&&|[\n;]/;

/**
 * 有损截断：某条管道链里出现真管道截断且该链内没有 `tee`。tee 必须与截断同链才算已
 * 落盘——`pnpm test | grep FAIL; echo z | tee x.log` 的 tee 只存了 echo，测试全量输出仍丢。
 * 前台保留与强制后台拒绝共用本判据：两侧判的是同一事实「完整输出会丢」。
 */
export function isLossyTruncatingPipe(command: string): boolean {
	return command.split(PIPELINE_CHAIN_SPLIT_RE).some((chain) => TRUNCATING_OUTPUT_PIPE_RE.test(chain) && !TEE_COMMAND_ANCHOR.test(chain));
}

/**
 * 前台日志保留判据（唯一确定性事实）：命令含截断管道且该管道链内未显式 `tee` 落盘 →
 * 保留 `<taskId>.log`。截断管道让完整输出在管道中丢失，agent 之后要检索只能重跑整条
 * （可能昂贵的）命令；`tee` 已把全量写到磁盘则无此问题，日志无保留价值（正常
 * B2 清理即可）。与强制后台拒绝判据同源（isLossyTruncatingPipe）——两侧判的是同一事实。
 * 判据只看命令文本这一份确定性事实，零时间窗零猜测（ADR-0122）。
 */
export function shouldRetainForegroundLog(command: string): boolean {
	return isLossyTruncatingPipe(command);
}

/**
 * 残留前台日志保留期 7 天。
 *
 * 归 ADR-0190 白名单 ③「残留文件/日志按龄清理」：清理对象是**终态残留文件**（写它的
 * 进程已死、无消费者），按龄清理只是磁盘回收，不涉及任何存活判定/任务终止/自动恢复
 * ——7 天是保留期，不是判死阈值；未到期文件一个不碰，到期且仍被活跃任务引用的
 * 也不碰（见 reapAgedTaskLogs）。窗口起点 = 文件 mtime（最后写入时刻的确定性事实）。
 */
const MS_PER_DAY = 86_400_000;
const LOG_RETENTION_DAYS = 7;
export const LOG_MAX_AGE_MS = LOG_RETENTION_DAYS * MS_PER_DAY;

export type ReapAgedTaskLogsOptions = {
	/** 当前时刻（调用方在事件边沿传入，模块内不取墙钟——ADR-0190 时间纪律）。 */
	now: number;
	/**
	 * 活跃后台任务的 outputFile 绝对路径集合（宿主按「非终态任务」现算，见
	 * task-store getAllTasks + isTerminalState）。集合内路径即使超龄也不删。
	 */
	activeOutputFiles: ReadonlySet<string>;
};

export type ReapAgedTaskLogsResult = {
	/** 实际删除的日志文件绝对路径。 */
	removed: string[];
	/** 单文件 stat/unlink 失败明细（不抛出，尽力而为清理其余文件）。 */
	errors: Array<{ path: string; error: string }>;
};

/**
 * 按龄清理 tasksDir 下的残留前台/后台任务日志。
 *
 * 只处理扩展名 `.log` 的普通文件：`registry.json` / `*.sh`（命令脚本）被扩展名过滤
 * 结构性排除，`.fg-wrap-state-*` 状态目录被「普通文件」检查排除——三层保护物零误删
 * 风险，无需额外名单。符号链接一律跳过（不跟随、不删除链接本身，删除用户链接不在
 * 本职责内）。mtime 超过 LOG_MAX_AGE_MS 且绝对规范化路径不在 activeOutputFiles 中
 * → unlink。目录不存在 → 空结果（幂等，首个任务前调用合法）。单个文件的 lstat/stat/
 * unlink 失败记入 errors 并继续处理其余文件（best-effort 清理，失败显式可见不静默）。
 *
 * 调用时机由宿主决定（`session_start` 与每次创建新前台日志之前，事件驱动，无定时器）。
 */
export function reapAgedTaskLogs(tasksDir: string, opts: ReapAgedTaskLogsOptions): ReapAgedTaskLogsResult {
	const removed: string[] = [];
	const errors: Array<{ path: string; error: string }> = [];
	// 活跃集合先规范化为绝对路径再比对：调用方给的 outputFile 形态（含相对/多余分隔符）
	// 不影响判定，比对基准统一
	const activeResolved = new Set([...opts.activeOutputFiles].map((p) => resolve(p)));

	let entries: string[];
	try {
		entries = readdirSync(tasksDir);
	} catch (err) {
		// 目录不存在 = 无残留可清（空结果非错误，幂等）；其他读目录失败（权限等）
		// 显式入 errors——静默返回空会伪装成「已清理完毕」，违反失败显式上报
		if (isEnoentError(err)) return { removed, errors };
		errors.push({ path: tasksDir, error: toErrorMessage(err) });
		return { removed, errors };
	}

	for (const name of entries) {
		if (!name.endsWith(".log")) continue;
		const path = join(tasksDir, name);
		try {
			// lstat 判形态（不跟随链接）：符号链接与目录（含 .fg-wrap-state-*）跳过
			if (!lstatSync(path).isFile()) continue;
			const mtimeMs = statSync(path).mtimeMs;
			if (opts.now - mtimeMs <= LOG_MAX_AGE_MS) continue;
			if (activeResolved.has(resolve(path))) continue;
			unlinkSync(path);
			removed.push(path);
		} catch (err) {
			errors.push({ path, error: toErrorMessage(err) });
		}
	}
	return { removed, errors };
}

/**
 * 保留日志时附在工具结果末尾的可读提示行：告诉模型完整输出在哪、直接检索即可，
 * 不要重跑命令（重跑昂贵命令正是本护栏要消除的浪费）。单行英文，路径内嵌可复制。
 */
export function retainedLogNote(logPath: string): string {
	return `Output log retained: ${logPath}. The complete output is in this file — grep/tail it directly instead of re-running the command.`;
}
