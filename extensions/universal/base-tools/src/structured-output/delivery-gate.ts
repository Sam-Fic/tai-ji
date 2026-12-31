/**
 * workflow 交付门禁（G3，subagent-bash-bg delivery-gate）。
 *
 * 契约实质：交付的结构化输出必须建立在已完成的事实上——前台工具调用返回即完成，
 * 后台化把「等待」挪出 turn 后，模型可能在测试未回时交付假结论；引擎只从顶层
 * structured_output 调用的 tool_end 回填 parsedOutput，没有任何事后校验通道。
 * 门禁在交付（workflow 变体 execute）前核对本进程后台任务的两态事实：
 *  ① 仍有活跃任务（running/killing）——任务还没回；
 *  ② 有已结束但本进程从未收取的任务——任务回了，但结论没进模型上下文，交付同样
 *     建立在不存在的「已完成事实」上（后台任务最常见的终局是自己跑完而不是被 kill，
 *     模型恰好在这一刻直接交付正是本门禁要堵的通道）。
 * 两态任一非空 → 拒绝本次交付并指引收敛后重交。「预算耗尽时测试未回」由此从静默
 * 谎报变为显式失败（对齐 ADR-0122⑧ 失败显式上报）。
 *
 * 形态裁决：
 *  - 拒绝走 isError 结果而非 throw——抛错与参数层校验失败共享异常路径（引擎侧
 *    loop-gate / F-1 归因会把两者混算），isError 结果保持 details 结构可判。
 *    extractParsedOutput 跳过 isError:true 的调用（pi-subagent-cli
 *    output-collector.ts），被拒交付结构上不产生 parsedOutput。
 *  - 槽缺席（bte 未装 / 未 load）→ 放行：无登记任务存在即无门禁对象，fail-closed
 *    会把独立安装组合的 workflow 流程全部打断（设计非功能行）。
 *  - 无绕过参数：收敛完未收取任务是唯一通过路径（设计裁决）。
 *
 * 解除通道（三条，都写同一个事实 resultSettledAt，缺一不可）：
 *  - **完成通知送达**：任务结束时通知带命令 / 退出码 / 尾部输出直接进模型上下文，
 *    送达即算处置（N1——不写这条，「等通知」这个文案主线会与判据自相矛盾）；
 *  - `bash_output` 详情读取：读过了；
 *  - `bash_kill` 显式放弃：明确不要了，对已结束的任务同样成立（N2）。
 *
 * 容量淘汰的事实（N4）：终态条目受内存上限约束（bte = LRU 50），被淘汰的未读结果
 * 从本模块视野里消失且已不可读。它们不构成继续拒绝的理由（会让模型永远无法收敛），
 * 但也不能静默——有可处置任务时在文案里带上条数，无任务时经 stderr 留痕一次。
 *
 * 指引文案长度（N3）：turn_end steer 回灌按 STEER_ERROR_MAX_CHARS（500）截断，文案
 * 必须整条塞得进——可执行指令在最前、解释性文字砍到零、任务清单封顶 2 条
 * （避免宽表把尾巴顶出去）。`tests/delivery-gate.test.ts` 以字符数断言锁这条。
 *
 * 数据源 = 包内直调 task-store 单例表（W7 合包后 structured-output 与 bte 同包，
 * 不再经 extension-protocol 进程级槽；槽键 BACKGROUND_TASK_QUERY_SLOT_KEY 过渡期
 * 保留在 enhance 装配侧，本模块只读任务表零写路径——「已处置」事实的写入点在
 * enhance：notify.ts / bash-output-tool.ts / bash-kill-tool.ts）。
 */

import {
	countEvictedUnsettledTasks,
	getActiveTasks,
	getUnsettledTerminalTasks,
} from "../enhance/background/task-store.ts";
import type { BackgroundTask } from "../enhance/background/types.ts";

/** 文案里任务清单的最大条目数（N3：超出只报数量，保住可执行指令不被截断）。 */
const MAX_LISTED_TASKS = 2;

/**
 * steer 回灌截断上限（与 text-primitives.ts 的 STEER_ERROR_MAX_CHARS 同值）。
 *
 * 本包独立 npm 包不 import pi-subagent 侧的常量，取值口径由 tests/delivery-gate.test.ts
 * 的字符数断言锁住（文案超限即测试红）。门禁文案是确定性短文本，不需要长文案截断逻辑。
 */
export const STEER_SAFE_MESSAGE_CHARS = 500;

/**
 * 已留痕的淘汰累计数：只在计数再增长时补一条 stderr。
 *
 * 用计数而不是布尔位，因为淘汰是持续事件——首次留痕后就永久静默会让「后来又多丢了
 * 20 条」不可见。记的是已报告过的事实量，不是时间窗口（ADR-0190）。
 */
let evictionReportedCount = 0;

/** 测试专用：复位留痕量（模块级状态跨测试文件存活）。 */
export function _resetEvictionWarningForTest(): void {
	evictionReportedCount = 0;
}

interface GateTaskSummary { // oe-exempt:20261227:framework:门禁展示投影（task-store BackgroundTask 的 taskId/state 两字段视图）
	taskId: string;
	state: BackgroundTask["state"];
}

function formatRows(
	active: GateTaskSummary[],
	uncollected: GateTaskSummary[],
): string {
	const rows = [
		...active.map((t) => `${t.taskId} (${t.state})`),
		...uncollected.map((t) => `${t.taskId} (${t.state}, result not collected)`),
	];
	const listed = rows.slice(0, MAX_LISTED_TASKS).join(", ");
	return rows.length > MAX_LISTED_TASKS ? `${listed}, +${rows.length - MAX_LISTED_TASKS} more` : listed;
}

/**
 * 交付前后台任务检查。
 *
 * @returns undefined = 放行（槽缺席，或既无活跃也无未收取任务）；string = 拒绝文案
 * （可执行指令在最前 + 任务清单，整条 ≤ STEER_SAFE_MESSAGE_CHARS，模型可据此收敛后重交）。
 */
export function checkBackgroundTaskDeliveryGate(): string | undefined {
	const active: GateTaskSummary[] = getActiveTasks().map((t) => ({ taskId: t.taskId, state: t.state }));
	const uncollected: GateTaskSummary[] = getUnsettledTerminalTasks().map((t) => ({ taskId: t.taskId, state: t.state }));
	const evictedUnsettled = countEvictedUnsettledTasks();
	const total = active.length + uncollected.length;
	// 两态皆空（全部任务都已结束且结果已处置）→ 放行（解除动作验证）
	if (total === 0) {
		// 淘汰事实的可见性下限（N4）：这些结果已不可读，不能靠拒绝传达（模型无从收敛），
		// 但静默放行等于把「有结论丢过」抹掉——累计数比上次报告的多就补一条 stderr
		// （计数不增长则不再刷），供排障与门禁审计看见。
		if (evictedUnsettled > evictionReportedCount) {
			evictionReportedCount = evictedUnsettled;
			process.stderr.write(
				`[structured-output] delivery gate: ${evictedUnsettled} finished background result(s) were evicted from memory before being read (terminal LRU capacity); they can no longer be collected\n`,
			);
		}
		return undefined;
	}
	const evictedNote = evictedUnsettled > 0
		? ` Also ${evictedUnsettled} unread result(s) evicted from memory (unrecoverable).`
		: "";
	return (
		`Delivery blocked: ${total} background task(s) uncollected `
		+ `(${active.length} still running, ${uncollected.length} finished but never read). `
		+ "Wait for the completion notification (command, exit code, output tail) — a delivered notification counts as collected. "
		+ "Or via codemode: tools.bash_output({task_id}) / tools.bash_kill({task_id})."
		+ evictedNote
		+ ` Tasks: ${formatRows(active, uncollected)}`
	);
}
