/**
 * bash_kill 工具（D9：独立小工具，与 bash_output 权限语义分离；终态收尾单点归属
 * 与跨进程 kill 边界由本文件头注释直接承载，见下）。
 *
 * 职责边界：只负责杀进程树 + kill 前把单例表与 registry **两侧**标 killing intent
 * （查询结果立即可见——kill 返回后 bash_output 即显示 killing，无「已 kill 仍 running」
 * 倒挂窗口）。实际终态（exited, reason:"killed"）由 exit 事件边沿收尾写——
 * bash_kill 不直接写终态（单一终态归属），也不 sendMessage（kill 调用方就在当前
 * turn 内等结果，再发 steer 通知是双发噪音——按 notify.ts 的单点归属规则，kill
 * 路径不 sendMessage，reason:"killed" 只 emit unregister，终态由 handleTaskExit 收尾）。
 *
 * 结果面处置事实（resultSettledAt，交付门禁的第二判据）：kill 语义 = 模型对该任务
 * 结论的显式放弃，**任务已终态时同样成立**——D1-1 扩面后「未处置面」的主体形态恰好
 * 是已退出未读，若终态早退不写这个事实，「显式放弃」这条解除通道就会在最需要它的
 * 形态上死路（N2）。故终态分支也写，并把文案从 `already exited` 改为「已结束、结果
 * 已标记放弃」——不谎报 killed:true（没发 kill 信号），但告知门禁已解除。
 *
 * kill 目标归属：**限定本进程单例表条目**；registry 回落限定终态条目
 * （exited/orphaned → already exited）——registry 中他进程的 running/killing 条目
 * **不可 kill**（跨进程边界：处置权归发起进程；孤儿收殓已下沉那 taiji runtime，
 * u-bte-remove 后由 background-task-reaper 按 ownerPiPid 属主判定处置）。
 * kill 前校验 pid 判活 + start time 匹配（防陈旧条目遇 pid 复用误杀无关进程，
 * 宁不杀勿误杀，收殓侧同原则）。
 */

import type { AgentToolResult, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { getProcessStartTimeSec, isPidAlive, killProcessTree } from "@zhushanwen/extension-protocol/background-task";
import { Type } from "typebox";

import { toErrorMessage } from "@zhushanwen/pi-ext-kit/guards";
import { getLogger } from "@zhushanwen/pi-ext-kit/logger";

import { getRegistryPath, readRegistry, resolveTaijiDataDir, taskToRegistryEntry, writeRegistryEntry } from "./background/registry.ts";
import { getAllTasks, markKillingIntent, markResultSettled } from "./background/task-store.ts";
import { isActiveState, isTerminalState, type RegistryEntry } from "./background/types.ts";
import { buildBashKillSummary, renderBashToolResult } from "./render-result.ts";

const bashKillSchema = Type.Object({
	task_id: Type.String({ description: "Task id returned by the background bash tool." }),
});

const BASH_KILL_DESCRIPTION = [
	"Terminate a background bash task by killing its process tree (the task's whole process group).",
	"Returns immediately; poll bash_output {task_id} for the final exited state.",
	"On a task that already finished, it abandons the result instead (delivery gate released).",
].join("\n");

/** JSON 输出缩进（registry.ts 同款）。 */
const JSON_INDENT = 2;

const logger = getLogger("base-tool-enhance");

/** 文本 + 收起态摘要（原 details 为 undefined → 统一 { summary }）。 */
function textResultWithSummary(text: string, summary: string): AgentToolResult<unknown> {
	return { content: [{ type: "text", text }], details: { summary } };
}

function killedFalse(taskId: string, reason: string, hint?: string): AgentToolResult<unknown> {
	const text = JSON.stringify({ killed: false, reason, ...(hint !== undefined ? { hint } : {}) }, null, JSON_INDENT);
	return textResultWithSummary(
		text,
		buildBashKillSummary({ task_id: taskId }, { content: [{ type: "text", text }] }),
	);
}

export function createBashKillToolDefinition() {
	return {
		name: "bash_kill",
		label: "bash_kill",
		// deferred（tool-declaration-slimming D4）：同 bash_output；as const 防宽化为 string
		exposure: "deferred" as const,
		description: BASH_KILL_DESCRIPTION,
		parameters: bashKillSchema,
		async execute(
			_toolCallId: string,
			args: { task_id: string },
			_signal: AbortSignal | undefined,
			_onUpdate: unknown,
			ctx: ExtensionContext,
		): Promise<AgentToolResult<unknown>> {
			const sessionId = ctx.sessionManager.getSessionId();
			// 查找顺序（kill 目标归属，见文件头）：单例表（本进程，kill 权威目标）→ registry
			// 回落（限定终态——他进程 running/killing 条目不可 kill）
			const fromStore = getAllTasks().find((t) => t.taskId === args.task_id);
			if (fromStore === undefined) {
				const entry: RegistryEntry | undefined = readRegistry(getRegistryPath(resolveTaijiDataDir(), sessionId)).get(
					args.task_id,
				);
				if (entry === undefined) {
					return killedFalse(args.task_id, "no such task", "use bash_output to list");
				}
				if (isTerminalState(entry.state)) {
					// registry-only 终态条目 = 他进程 / 历史 session 的任务：本进程单例表无条目，
					// 无 resultSettledAt 可写（事实字段只在单例表），本进程门禁也看不到它
					return killedFalse(
						args.task_id,
						`already finished${entry.exitCode !== undefined && entry.exitCode !== null ? ` (exit ${entry.exitCode})` : ""}; not a task of this process, nothing to abandon`,
					);
				}
				// registry-only 活跃条目 = 他进程任务（本进程活跃任务必在单例表）——跨进程
				// 不可 kill：处置权归发起进程；属主若已死，孤儿由 taiji runtime 在
				// session 销毁时或启动期兜底扫描时收殓（属主判定，u-bte-remove 下沉；
				// 纯 CLI 独立安装无 runtime 收殓兜底，孤儿自然退出或手动杀——E11 已
				// 接受边界，hint 按形态分流，不写死 runtime 承诺）
				return killedFalse(
					args.task_id,
					"cross-process running task owned by another pi process",
					"the task is managed by the pi process that started it (bash_kill from that session); " +
						"if that process is gone, the orphan keeps running until it exits on its own; " +
						"inside the taiji runtime it is collected when the owner's session ends or on app restart; " +
						"standalone pi: kill the process group manually (kill -- -<pgid>; the registered task pid is the pgid) if it lingers",
				);
			}
			if (isTerminalState(fromStore.state)) {
				// 已终态 = 没有进程可杀，但「我不要这个结果了」这个语义照样成立（N2）：
				// 写处置事实解除本进程交付门禁的未处置腿，文案如实说明没发 kill 信号。
				markResultSettled(fromStore.taskId);
				return killedFalse(
					args.task_id,
					`already finished${fromStore.exitCode !== undefined && fromStore.exitCode !== null ? ` (exit ${fromStore.exitCode})` : ""}; result marked as abandoned`,
					"nothing was running, so no kill signal was sent; read it with bash_output if you change your mind",
				);
			}

			// pid 复用防御（宁不杀勿误杀）：
			//  - pid 已死 → 不发 kill，写处置事实后返回（终态由 exit 边沿收尾）
			//  - 有 pidStartTime 字段 → 校验实际进程 start time 匹配；不匹配/读不到 =
			//    复用嫌疑，拒绝 kill 并说明（此时不打处置事实：进程活着，放弃责任未尽）
			//  - 无字段（spawn 时 ps 不可用平台）→ 放行：登记原进程在 spawn 时刻存活，
			//    复用窗口毫秒级；registry 终态条目不会走到这里（上面已终态分支）
			if (!isPidAlive(fromStore.pid)) {
				// pid 已死但条目尚未终态化（exit 边沿未到）：与已终态同语义——也要写处置
				// 事实，否则这个窄窗里门禁的未处置腿同样无法解除
				markResultSettled(fromStore.taskId);
				return killedFalse(
					args.task_id,
					"process already gone; result marked as abandoned (final state will be written on task exit)",
				);
			}
			if (fromStore.pidStartTime !== undefined) {
				const actualStartSec = getProcessStartTimeSec(fromStore.pid);
				if (actualStartSec === undefined) {
					return killedFalse(
						args.task_id,
						"cannot verify process start time; refusing to kill (better safe than sorry)",
						`pid ${fromStore.pid} is alive but its start time is unreadable, so pid reuse cannot be ruled out; ` +
							"poll bash_output for the final state, or kill the process group manually if certain",
					);
				}
				if (actualStartSec !== fromStore.pidStartTime) {
					return killedFalse(
						args.task_id,
						`pid reuse suspected: recorded start time ${fromStore.pidStartTime} but actual ${actualStartSec}; refusing to kill`,
						`pid ${fromStore.pid} likely belongs to an unrelated recycled process now; ` +
							"if you are certain, kill the process group manually (kill -- -<pgid>)",
					);
				}
			}

			// 两侧标 killing intent（单例表内存标记 + registry 同步写盘）→ 再杀进程树。
			// intent 落盘在 kill 信号之前，查询结果无倒挂窗口。markKillingIntent 只查
			// 单例表——可 kill 目标此时必在单例表（registry-only 活跃条目上面已拒绝、
			// registry 终态条目走已终态分支），无另一侧需同步
			const marked = markKillingIntent(fromStore.taskId, "killed");
			if (marked !== undefined) {
				writeRegistryEntry(marked.registryPath, taskToRegistryEntry(marked));
			}
			// 回退路径诊断经 onFallback 注入 logger 适配（ext-simplify-13 D2：进程原语
			// 零日志依赖，协议侧 step 标识符 + 本包落盘通道）
			killProcessTree(fromStore.pid, (step, err) =>
				logger.debug(step, {
					detail: { pid: fromStore.pid, err: toErrorMessage(err) },
				}),
			);
			// 显式放弃 = 模型对该任务结果面的裁决（D1-1 交付门禁的第二个处置写点）：
			// 与 bash_output 详情读取同字段（resultSettledAt）——「我读过了」与「我不要了」
			// 都是模型动作，门禁只问处置过没有。
			markResultSettled(fromStore.taskId);
			// 终态由 exit 事件边沿收尾（exit-collector，事件驱动；无轮询器）
			const text = JSON.stringify(
				{
					killed: true,
					reason: isActiveState(fromStore.state)
						? "kill signal sent; poll bash_output for the final state"
						: "kill signal re-sent; poll bash_output for the final state",
				},
				null,
				JSON_INDENT,
			);
			// 收起态一行摘要：details 由 undefined 改为 { summary }，GUI 收起态与 TUI 折叠态共用
			return textResultWithSummary(
				text,
				buildBashKillSummary(args, { content: [{ type: "text", text }] }),
			);
		},

		renderResult(result: unknown, options: { expanded: boolean }, theme: Theme) {
			return renderBashToolResult(result, options, theme);
		},
	};
}
