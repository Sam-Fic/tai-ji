/**
 * 命令文案在错误消息 / 通知中的展示净化（单份实现）。
 *
 * 为什么独立成叶子模块：truncateCommand 曾在 spawn-background.ts 与 notify.ts 各留
 * 一份同构定义——notify 被 spawn-background import（emitPendingRegister），反向 import
 * 会成环，两份只能靠数值对齐隐式同步。抽到双方共同依赖的叶子模块后环消失，展示口径
 * （单行压平 + 80 字符截断）单源。
 *
 * C04-F2（prune-attacks card04 P3a/P4）：展示位承载的是「单行协议文案的片段」——
 * 「Background task started:」行、通知 head 行、Last lines 行。多行命令的换行不压平
 * 时，第二行起原样展开为独立行，攻击者构造的多行命令可把伪造协议行（如
 * `task_id: bt-FAKE  pid: 99999`）混排进返回文本/通知，与真协议行无法结构区分。
 * 压平（换行 → 空格）在截断前执行，所有消费方（spawn 返回文本、通知 head、
 * Last lines、bash_output 列表、并发上限错误文案、pending register name）单点受益。
 */

/** 命令在错误文案中的展示长度上限。 */
export const COMMAND_DISPLAY_LIMIT = 80;

/**
 * 单行压平：换行（含 CR/CRLF 与行首尾空白）替换为单个空格——协议行结构不再被
 * 命令内容拆行；内容可读性保留（词间以空格承接）。
 */
export function flattenToSingleLine(text: string): string {
	return text.replace(/\s*\r?\n[\s\r]*/g, " ");
}

/** 净化 + 截断：先压平（换行→空格）再取前 80 字符 + 省略号；等长/短命令原样返回。 */
export function truncateCommand(command: string): string {
	const singleLine = flattenToSingleLine(command);
	return singleLine.length > COMMAND_DISPLAY_LIMIT
		? `${singleLine.slice(0, COMMAND_DISPLAY_LIMIT)}…`
		: singleLine;
}
