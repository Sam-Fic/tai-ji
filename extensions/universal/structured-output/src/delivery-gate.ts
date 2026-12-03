/**
 * workflow 交付门禁（G3，subagent-bash-bg delivery-gate）。
 *
 * 契约实质：交付的结构化输出必须建立在已完成的事实上——前台工具调用返回即完成，
 * 后台化把「等待」挪出 turn 后，模型可能在测试未回时交付假结论；引擎只从顶层
 * structured_output 调用的 tool_end 回填 parsedOutput，没有任何事后校验通道。
 * 门禁在交付（workflow 变体 execute）前核对本进程活跃后台任务：未清空 → 拒绝
 * 本次交付并指引 bash_output 收取或 bash_kill 显式放弃后重交。「预算耗尽时测试
 * 未回」由此从静默谎报变为显式失败（对齐 ADR-0122⑧ 失败显式上报）。
 *
 * 形态裁决：
 *  - 拒绝走 isError 结果而非 throw——抛错与参数层校验失败共享异常路径（引擎侧
 *    loop-gate / F-1 归因会把两者混算），isError 结果保持 details 结构可判。
 *    extractParsedOutput 跳过 isError:true 的调用（pi-subagent-cli
 *    output-collector.ts），被拒交付结构上不产生 parsedOutput。
 *  - 槽缺席（bte 未装 / 未 load）→ 放行：无登记任务存在即无门禁对象，fail-closed
 *    会把独立安装组合的 workflow 流程全部打断（设计非功能行）。
 *  - 无绕过参数：交付前清空活跃任务是唯一通过路径（设计裁决）。
 *
 * 数据源 = extension-protocol background-task-query-slot 进程级槽（跨 extension
 * 无依赖边；只读契约——本模块对 bte 单例表零写路径）。
 */

import { getActiveBackgroundTaskQuery } from "@zhushanwen/extension-protocol";

/**
 * 交付前活跃后台任务检查。
 *
 * @returns undefined = 放行（槽缺席或活跃任务已清空）；string = 拒绝文案（含
 * bash_output / bash_kill 指引与活跃任务清单，模型可据此收敛后重交）。
 */
export function checkBackgroundTaskDeliveryGate(): string | undefined {
	const query = getActiveBackgroundTaskQuery();
	// 槽缺席 → 放行（现行流程原样：bte 缺席 = 无本进程登记任务）
	if (query === undefined) return undefined;
	const active = query.listActiveBackgroundTasks();
	// 已清空（收取完成或显式终止）→ 放行（解除动作验证）
	if (active.length === 0) return undefined;
	const rows = active.map((t) => `${t.taskId} (${t.state})`).join(", ");
	return (
		`Delivery blocked: ${active.length} background task(s) still active in this process `
			+ "(running/killing). A structured result must be grounded in completed facts — "
			+ "resolve every active task first, then call this tool again. "
			+ "👉 bash_output — collect a task's result (omit task_id to list all tasks); "
			+ "bash_kill — explicitly terminate a task whose conclusion you are abandoning. "
			+ `Active: ${rows}`
	);
}
