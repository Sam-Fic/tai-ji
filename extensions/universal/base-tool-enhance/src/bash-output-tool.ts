/**
 * bash_output 工具（D9：独立小工具，查询与 kill 权限语义分离；规格与查询
 * 归属边界由本文件头注释直接承载，见下）。
 *
 * 规格：{task_id?}。
 *  - 省略 = list：单例表与 registry 终态条目合并（同 task_id 以单例表为准——它的
 *    状态更新），返回 {tasks:[...]}，按 startedAt 升序
 *  - 指定 = 详情：{state, exitCode?, reason?, durationMs?, output(tail 2000 行/50KB
 *    截断，同内置规则), outputFile, truncated}；输出文件被删后返回
 *    {output:"<lost>", state} 不崩溃（降级返回占位而非报错）
 *
 * 查询归属边界（跨进程边界）：单例表 = 本进程全部任务（含同进程 session 替换
 * 前发起的）；registry 侧只读当前 sessionId 目录。他进程任务查不到（回发起 session）。
 *
 * 副作用面（唯一）：详情视图读取单例表条目时写 `collectedAt` 事实（task-store
 * markResultSettled，D1-1）——交付门禁据此区分「任务结束了」与「结果被读过了」。
 * 纯事实记录，不改变任何状态机流转，不参与时间判定（ADR-0122）。
 */

import type { AgentToolResult, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { readOutputTail } from "@zhushanwen/extension-protocol/background-task";
import { Type } from "typebox";

import { truncateCommand } from "./background/command-display.ts";
import { redactSecrets } from "./background/redact.ts";
import { TAIL_MAX_BYTES, TAIL_MAX_LINES } from "./background/output-tail.ts";
import { getRegistryPath, readRegistry, resolveTaijiDataDir } from "./background/registry.ts";
import { getAllTasks, markResultSettled } from "./background/task-store.ts";
import { isTerminalState, type BackgroundTask, type RegistryEntry } from "./background/types.ts";
import { buildBashOutputSummary, renderBashToolResult } from "./render-result.ts";

const bashOutputSchema = Type.Object({
	task_id: Type.Optional(Type.String({ description: "Task id returned by the background bash tool. Omit to list all background tasks." })),
});

/** JSON 输出缩进（registry.ts 同款）。 */
const JSON_INDENT = 2;

const BASH_OUTPUT_DESCRIPTION = [
	"Fetch output and status of a background bash task started with bash {background:true}.",
	"On-demand checks only: completion is auto-notified (steer wakes your next turn), so DO NOT bash sleep or call this tool in a wait loop.",
	"Provide task_id to get task detail: state (running|killing|exited|orphaned), exitCode, reason, duration and tail output (last 2000 lines / 50KB).",
	'reason "killed" means the task was terminated by the user from the UI — do not restart the command unless explicitly asked.',
	'reason "orphaned" means the owner process died before the task finished — the task is no longer supervised.',
	"Omit task_id to list known background tasks (process-wide; may include tasks started under earlier sessions).",
].join("\n");

/** list 视图条目（command 前 80 字符截断，同内置 list 口径；回显前脱敏——见 redact.ts 文件头）。 */
function toListRow(source: BackgroundTask | RegistryEntry) {
	return {
		task_id: source.taskId,
		command: redactSecrets(truncateCommand(source.command)),
		state: source.state,
		...(source.exitCode !== undefined ? { exitCode: source.exitCode } : {}),
		...(source.reason !== undefined ? { reason: source.reason } : {}),
		startedAt: source.startedAt,
		...(source.durationMs !== undefined ? { durationMs: source.durationMs } : {}),
	};
}

/** 文本 + 收起态摘要（原 details 为 undefined → 统一 { summary }）。 */
function textResultWithSummary(text: string, summary: string): AgentToolResult<unknown> {
	return { content: [{ type: "text", text }], details: { summary } };
}

/**
 * list 视图：单例表优先，registry 终态条目补差（同 id 已在单例表则跳过）。
 * registry 侧只并入终态（exited/orphaned）——running/killing 条目属他进程
 * 任务（本进程活跃任务必在单例表），并入会显示幻影 running 行。
 */
function listTasksText(registry: Map<string, RegistryEntry>): string {
	const rows = new Map<string, ReturnType<typeof toListRow>>();
	for (const task of getAllTasks()) rows.set(task.taskId, toListRow(task));
	for (const entry of registry.values()) {
		if (!isTerminalState(entry.state)) continue;
		if (!rows.has(entry.taskId)) rows.set(entry.taskId, toListRow(entry));
	}
	const tasks = [...rows.values()].sort((a, b) => a.startedAt - b.startedAt);
	return JSON.stringify({ tasks }, null, JSON_INDENT);
}

/**
 * 按 taskId 定位任务：单例表 → 当前 session registry（回落限定终态条目——
 * 他进程 running 条目不可查，同头注释跨进程边界）。
 */
function findTask(
	taskId: string,
	registry: Map<string, RegistryEntry>,
): BackgroundTask | RegistryEntry | undefined {
	const registryEntry = registry.get(taskId);
	return (
		getAllTasks().find((t) => t.taskId === taskId) ??
		(registryEntry !== undefined && isTerminalState(registryEntry.state) ? registryEntry : undefined)
	);
}

/** 详情视图：tail 输出（丢失时 "<lost>" 降级占位）+ 终态字段按存在性展开。 */
function taskDetailText(task: BackgroundTask | RegistryEntry): string {
	// protocol 原语返回 {text, truncated}；50KB/2000 行口径（本包产品决策）在此传参。
	// 返回 JSON 的 `output` 字段名是 LLM 可见契约（工具 schema/描述零变化），仅在
	// 此处从原语的 text 映射，ext-simplify-13 D2 有意内部变化
	const tail = readOutputTail(task.outputFile, { maxBytes: TAIL_MAX_BYTES, maxLines: TAIL_MAX_LINES });
	const detail = {
		task_id: task.taskId,
		state: task.state,
		...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
		...(task.reason !== undefined ? { reason: task.reason } : {}),
		startedAt: task.startedAt,
		...(task.durationMs !== undefined ? { durationMs: task.durationMs } : {}),
		// F09-1：output 是回显面（详情视图）——.log 原文不动（取证源），只在此遮蔽
		output: redactSecrets(tail?.text ?? "<lost>"),
		truncated: tail?.truncated ?? false,
		outputFile: task.outputFile,
	};
	return JSON.stringify(detail, null, JSON_INDENT);
}

export function createBashOutputToolDefinition() {
	return {
		name: "bash_output",
		label: "bash_output",
		// deferred（tool-declaration-slimming D4）：不常驻声明，tool_search 命中即激活；
		// 迁移写入的 +tool_search 条目（runtime pi-codemode-settings）承载检索入口。
		// as const：函数返回宽类型对象字面量，防 exposure 宽化为 string
		exposure: "deferred" as const,
		description: BASH_OUTPUT_DESCRIPTION,
		parameters: bashOutputSchema,
		async execute(
			_toolCallId: string,
			args: { task_id?: string },
			_signal: AbortSignal | undefined,
			_onUpdate: unknown,
			ctx: ExtensionContext,
		): Promise<AgentToolResult<unknown>> {
			const sessionId = ctx.sessionManager.getSessionId();
			const registry = readRegistry(getRegistryPath(resolveTaijiDataDir(), sessionId));

			if (args.task_id === undefined) {
				const text = listTasksText(registry);
				// 收起态一行摘要：details 由 undefined 改为 { summary }，GUI 收起态与 TUI 折叠态共用
				return textResultWithSummary(text, buildBashOutputSummary(args, { content: [{ type: "text", text }] }));
			}

			const task = findTask(args.task_id, registry);
			if (task === undefined) {
				throw new Error(
					`No such task: ${args.task_id}. Use bash_output without task_id to list known background tasks.`,
				);
			}
			const text = taskDetailText(task);
			// 收取事实（D1-1 交付门禁判据）：只有详情视图（= 模型真拿到了结果）算收取，
			// list 视图只回 task_id/state 不算——否则「看一眼列表」就能解除门禁。写点
			// 落在本工具的详情分支，事实源是 bte 单例表条目（registry 回落条目无此事实，
			// 跨进程任务本条模型本就无法交付，无需门禁）。
			markResultSettled(task.taskId);
			return textResultWithSummary(text, buildBashOutputSummary(args, { content: [{ type: "text", text }] }));
		},

		renderResult(result: unknown, options: { expanded: boolean }, theme: Theme) {
			return renderBashToolResult(result, options, theme);
		},
	};
}
