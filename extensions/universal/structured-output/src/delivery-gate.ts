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
 * 指引可操作性（D1-3）：本门禁的唯一运行场景是 workflow subagent 进程
 * （PI_WORKFLOW_SCHEMA 只由 subagent 引擎注入），而那里 bash_output / bash_kill 是
 * deferred 工具——不进模型工具表，只能经 codemode 的 `tools.<name>` 调用。文案因此
 * 不能把「直接调 bash_output」写成主线（模型按文案执行会 Tool not found）：
 * 主线指引 = 等完成通知（任务的完成事实以通知形式送达模型，含命令/退出码/尾部输出），
 * 次要行才给 codemode 收取通道。
 *
 * 数据源 = extension-protocol background-task-query-slot 进程级槽（跨 extension
 * 无依赖边；只读契约——本模块对 bte 单例表零写路径，「已收取」事实的写入点在
 * bte 的 bash_output 详情读取）。
 */

import {
	getActiveBackgroundTaskQuery,
	type ActiveBackgroundTaskSummary,
	type UnsettledBackgroundTaskSummary,
} from "@zhushanwen/extension-protocol";

function formatRows(
	active: ActiveBackgroundTaskSummary[],
	uncollected: UnsettledBackgroundTaskSummary[],
): string {
	const rows = [
		...active.map((t) => `${t.taskId} (${t.state})`),
		...uncollected.map((t) => `${t.taskId} (${t.state}, result not collected)`),
	];
	return rows.join(", ");
}

/**
 * 交付前后台任务检查。
 *
 * @returns undefined = 放行（槽缺席，或既无活跃也无未收取任务）；string = 拒绝文案
 * （含未收取任务清单与两条收敛通道指引，模型可据此收敛后重交）。
 */
export function checkBackgroundTaskDeliveryGate(): string | undefined {
	const query = getActiveBackgroundTaskQuery();
	// 槽缺席 → 放行（现行流程原样：bte 缺席 = 无本进程登记任务）
	if (query === undefined) return undefined;
	const active = query.listActiveBackgroundTasks();
	const uncollected = query.listUnsettledCompletedTasks();
	// 两态皆空（全部任务都已结束且结果已读）→ 放行（解除动作验证）
	if (active.length === 0 && uncollected.length === 0) return undefined;
	const total = active.length + uncollected.length;
	return (
		`Delivery blocked: ${total} background task(s) not collected yet `
		+ `(${active.length} still running, ${uncollected.length} finished but never read). `
		+ "A structured result must be grounded in facts you have actually read. "
		+ "👉 When a background task finishes, its result is delivered to you as a notification "
		+ "(command, exit code, output tail) — wait for it and read it before delivering. "
		+ "A finished task is not a fact you own until you have seen its output. "
		+ "If your tool list has bash_output, you can read it directly: "
		+ 'bash_output {task_id:"<id>"} (bash_kill abandons a task you decided to give up). '
		+ "In workflow/subagent sessions those tools are not directly callable — "
		+ 'reach them through codemode: `tools.bash_output({task_id: "<id>"})`. '
		+ `Tasks: ${formatRows(active, uncollected)}`
	);
}
