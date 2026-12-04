/**
 * 模块级单例任务表（运行时权威，D17 的根基）。
 *
 * 为什么模块级而不是 extension 实例级：pi 同进程 session 替换（/fork、选择器切换、
 * RPC session.*）会重新 load extension 实例，实例级状态随 dispose 消失；模块级 Map
 * 跨替换存活，任务表无需恢复（pending-notifications 的 unsubscribers 列表同范式）。
 *
 * 条目唯一来源 = 本进程 execute 的两条登记路径（registerSpawnedTask 调用点 =
 * spawn-background.ts 的 spawnBackgroundTask 与 bash-tool.ts 的
 * registerConvertedTask——前者 spawn 显式后台/白名单任务，后者登记包装命令转后台，
 * foreground-idle-to-background §4.3）。他进程 / 历史 session 的 running 条目**永不
 * 进表**——零恢复零接管，孤儿处置权统一归收殓侧（u-bte-remove 后 = taiji runtime）
 * 按属主裁决；终态条目可从 registry 读，仅供 bash_output 查历史。
 *
 * 终态条目 LRU 上限 MAX_TERMINAL_TASKS（与 registry 对称），淘汰后 bash_output
 * 回落 registry 查询。
 *
 * 【不变量登记（D6-en，注释级）】extension 对某条目的**每次 registry 写都先经该
 * 条目的内存状态更新**——registry 侧 killing 状态因此恒为内存态的派生视图，runtime
 * 跨进程预写的 killing 不会被 stale 内存态冲回，D6-en intent 读回（exit-collector.ts）
 * 的正确性依赖此约束。全部 7 个 writeRegistryEntry 调用点逐一成立（① 含两处）：
 *   ① spawn-background.ts spawnBackgroundTask：registerSpawnedTask（新条目首登记）
 *     先于 registry 写 running；bash-tool.ts registerConvertedTask（转后台登记，
 *     foreground-idle-to-background）同序——内存先行再写 registry running；
 *     退出口径差异：转后台无 child 句柄、不挂 exit 边沿（终态由 bash_kill / 后台
 *     超时 / 会话重启收殓路径落定），写序约束本身不变；
 *   ② bash-kill-tool.ts：markKillingIntent(taskId,"killed") 先于 registry 写 killing；
 *   ③ spawn-background.ts armBackgroundTimeout：markKillingIntent(taskId,"timeout")
 *     先于 registry 写 killing（pid 已死路径提前 return，不触达写点）；
 *   ④ exit-collector.ts finalizeExitedTask：finalizeTask（内存终态化）先于 registry 写 exited；
 *   ⑤ process-exit-guard.ts reapBackgroundTasksNow：finalizeTask 先于 registry 写
 *     exited(process-exit)（设计枚举 4 点时未列本点，实际同序成立，一并登记）；
 * 未来新增写路径（如 maintenance 类）必须保持该顺序，违反即 intent 可丢失。
 */

import { rmSync } from "node:fs";

import { trimTerminalEntries } from "@zhushanwen/extension-protocol/background-task";
import { toErrorMessage } from "@zhushanwen/pi-ext-guards";
import { getLogger } from "@zhushanwen/pi-extension-logger";

import {
	isActiveState,
	isTerminalState,
	type BackgroundTask,
	type BackgroundTaskEndReason,
	type KillingIntent,
} from "./types.ts";

/** 终态条目 LRU 上限（两层存储分工：单例表与 registry 对称采用 LRU 50）。 */
export const MAX_TERMINAL_TASKS = 50;

const logger = getLogger("base-tool-enhance");

const taskTable = new Map<string, BackgroundTask>();

/**
 * 因容量被淘汰时仍未读的终态条目计数（进程级累计，N4）。
 *
 * 存在的理由：LRU 是内存上限，但它会连带把「跑完了、模型没看过」的结果从门禁视野
 * 里抹掉——淘汰本身不可能避免（否则长会话无界增长），但静默抹掉不行。淘汰那一刻
 * 记 warn，并把累计数经查询槽交给门禁，使「有 N 条未读结果因容量被淘汰」在拒绝
 * 文案里能被模型看到。这是事实记录（发生过几次淘汰）而非时间窗判据（ADR-0122）。
 */
let evictedUnsettledCount = 0;

/** 累计因容量淘汰而未读的终态条目数（门禁文案与排障共用；只增不减，进程级）。 */
export function countEvictedUnsettledTasks(): number {
	return evictedUnsettledCount;
}

/**
 * 登记新任务（条目唯一入口；调用点 = spawn-background.ts 的 spawnBackgroundTask 与
 * bash-tool.ts 的 registerConvertedTask，见文件头「条目唯一来源」）。
 * 同 taskId 已存在 = 编码错误（task_id 含 ts+rand 保证全局唯一），防御性覆盖并保留
 * 日志语义由调用方保证不发生。
 */
export function registerSpawnedTask(task: BackgroundTask): void {
	taskTable.set(task.taskId, task);
}

export function getTask(taskId: string): BackgroundTask | undefined {
	return taskTable.get(taskId);
}

/** 全部条目（running/killing/exited/orphaned），bash_output list 用。 */
export function getAllTasks(): BackgroundTask[] {
	return [...taskTable.values()];
}

/** 活跃条目（running | killing），exit 事件边沿的监护对象。 */
export function getActiveTasks(): BackgroundTask[] {
	return getAllTasks().filter((t) => isActiveState(t.state));
}

/**
 * 已结束但结果面从未被模型处置的条目（终态 ∧ resultSettledAt 缺省）——交付门禁的
 * 第二判据面（D1-1）：任务自然退出（含 exit 1）后输出未被读过时，交付仍建立在不
 * 存在的「已完成事实」上。
 *
 * 视野边界（N4）：条目受终态 LRU（MAX_TERMINAL_TASKS）约束，被淘汰的未读条目不再
 * 出现在这里——淘汰那一刻的 warn 与累计数（countEvictedUnsettledTasks）是该事实的
 * 唯一宿主，消费方必须同时读它，不能把「列表为空」当成「全部已读」。
 */
export function getUnsettledTerminalTasks(): BackgroundTask[] {
	return getAllTasks().filter((t) => isTerminalState(t.state) && t.resultSettledAt === undefined);
}

/**
 * 记录「结果面已处置」事实（`resultSettledAt`）。写点全都是「结果确实到达模型」的
 * 事实：完成通知送达（notify.ts 的 port 受理 / 直发兜底，N1）、bash_output 详情读取
 * （读过了）、bash_kill 显式放弃（明确不要了，含对已终态任务的放弃，N2）。
 * 幂等：已记录 → 不覆盖时刻（保持首次处置语义）；条目不存在（注册表回落的跨进程
 * 条目 / 已被 LRU 淘汰的条目）→ undefined。这是事实记录而非时间窗判据：唯一消费方
 * 是门禁的存在性判定（ADR-0122）。
 */
export function markResultSettled(taskId: string, at: number = Date.now()): BackgroundTask | undefined {
	const task = taskTable.get(taskId);
	if (task === undefined) return undefined;
	if (task.resultSettledAt === undefined) task.resultSettledAt = at;
	return task;
}

export function countActiveTasks(): number {
	return getActiveTasks().length;
}

/** 最老活跃任务（并发上限满时列入错误文案）。 */
export function oldestActiveTask(): BackgroundTask | undefined {
	return getActiveTasks().sort((a, b) => a.startedAt - b.startedAt)[0];
}

/**
 * 标 killing intent（瞬态 running→killing）。bash_kill 与后台 timeout 定时器共用；
 * 调用方负责同步写 registry 侧（两侧一致是查询结果可见性前提；先内存后 registry
 * 的顺序约束见文件头部不变量登记）。
 */
export function markKillingIntent(
	taskId: string,
	reason: KillingIntent["reason"],
): BackgroundTask | undefined {
	const task = taskTable.get(taskId);
	if (task === undefined || !isActiveState(task.state)) return undefined;
	task.state = "killing";
	task.intent = { reason, at: Date.now() };
	return task;
}

export interface FinalizeOutcome {
	exitCode: number | null;
	reason: BackgroundTaskEndReason;
	endedAt: number;
	tailSummary?: string;
}

/**
 * 终态化（exited）：唯一终态写入口。exit 事件边沿（exit-collector）、进程退出收殓
 * 两条路径收敛到这里（bash_kill 不直接写终态——单一终态归属，「bash_kill 终态收尾
 * 的单点归属」原则）。消费 intent、清 timeout 定时器、算 durationMs、回收转换状态
 * 目录（releaseTaskStateDir）、LRU 淘汰溢出终态。
 */
export function finalizeTask(taskId: string, outcome: FinalizeOutcome): BackgroundTask | undefined {
	const task = taskTable.get(taskId);
	if (task === undefined || isTerminalState(task.state)) return task;
	if (task.timeoutTimer !== undefined) {
		clearTimeout(task.timeoutTimer);
		task.timeoutTimer = undefined;
	}
	task.state = "exited";
	task.exitCode = outcome.exitCode;
	task.reason = outcome.reason;
	task.endedAt = outcome.endedAt;
	task.durationMs = outcome.endedAt - task.startedAt;
	task.tailSummary = outcome.tailSummary;
	task.intent = undefined;
	task.child = undefined; // 终态后不再需要 exitCode，释放 ChildProcess 引用
	releaseTaskStateDir(task);
	evictTerminalOverflow();
	return task;
}

/**
 * 转换状态目录回收（D4R-3）：转后台任务的 `.fg-wrap-state-<hex>/` 目录在终态后无任何
 * 消费者——判据只在收尾判定那一刻被读（parseStateFile），读毕价值即耗尽。终态是本包
 * 每条任务的唯一终结事实，因此三个终态入口（exit 事件边沿 / 守望 / 进程退出收殓）
 * 都收敛到 finalizeTask，挂这里即全覆盖（事件驱动，无定时器／无保留期——ADR-0190）。
 *
 * 与 `cmd.sh` / 日志不同（那两者留作 bash_output / 通知 tail 的数据源，随会话整树回收），
 * 状态目录形如「每任务一个目录 + 一个 state.json」，留着只会随转换任务数单调增长。
 * 尽力而为：目录已被外部删除 / 权限异常都不影响终态落定（rmSync force + warn 留痕）。
 */
function releaseTaskStateDir(task: BackgroundTask): void {
	if (task.stateDir === undefined) return;
	try {
		rmSync(task.stateDir, { recursive: true, force: true });
	} catch (err) {
		logger.warn("fg-wrap state dir cleanup failed at task finalization", {
			detail: { taskId: task.taskId, stateDir: task.stateDir, err: toErrorMessage(err) },
		});
	}
	task.stateDir = undefined;
}

/**
 * 终态条目超上限时按 endedAt 升序淘汰最老（LRU；endedAt 缺失退 startedAt）。
 * 裁剪纯函数单点在 protocol trimTerminalEntries（ext-simplify-13：与 registry 写侧、
 * runtime registry-write 共用同一实现，本地上限经 MAX_TERMINAL_TASKS 传参）。
 *
 * 淘汰前的可观测义务（N4）：被淘汰且 `resultSettledAt` 缺省的条目 = 「跑完了、结果
 * 从未到手」的事实被内存上限丢弃——逐条 warn（taskId + 累计数 + 上限），并累加
 * evictedUnsettledCount 供门禁文案提示。无定时器、无额外存储（ADR-0190）。
 */
function evictTerminalOverflow(): void {
	const kept = trimTerminalEntries(getAllTasks(), MAX_TERMINAL_TASKS);
	if (kept.length === taskTable.size) return;
	const keptIds = new Set(kept.map((t) => t.taskId));
	for (const id of [...taskTable.keys()]) {
		if (keptIds.has(id)) continue;
		const evicted = taskTable.get(id);
		if (evicted !== undefined && evicted.resultSettledAt === undefined) {
			evictedUnsettledCount += 1;
			logger.warn(
				"finished background task evicted by LRU capacity before its result was read; delivery gate can no longer see it",
				{
					detail: {
						taskId: id,
						limit: MAX_TERMINAL_TASKS,
						evictedUnsettledTotal: evictedUnsettledCount,
					},
				},
			);
		}
		taskTable.delete(id);
	}
}

/** 测试专用：清空单例表（模块级状态跨测试文件存活，必须显式复位）。 */
export function clearTaskStoreForTest(): void {
	for (const task of taskTable.values()) {
		if (task.timeoutTimer !== undefined) clearTimeout(task.timeoutTimer);
	}
	taskTable.clear();
	evictedUnsettledCount = 0;
}
