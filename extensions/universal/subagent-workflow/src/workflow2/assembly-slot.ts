/**
 * workflow2 进程级装配槽访问单点（从 engine-assembly 抽出，断 tray-widget 反向依赖环）。
 *
 * 为什么不能放模块级变量：pi 的 extension loader 用 `createJiti(..., {moduleCache:false})`
 * 且 `reload()` 先 `clearExtensionCache()`——reload 后本模块会被整体重新求值（实测：jiti
 * 对 .ts/.js 均不复用上一世代模块实例，模块级 `let` 归零）。若装配态住模块级，reload 会
 * new 出第二个 Workflow2Engine，而旧引擎的在途 run 只存在于旧实例内存表 → 新控制面 abort
 * 报 `run_already_running`（"running in another process"）、activeRunIds 为空使
 * session_shutdown/session_tree 扫不到它、磁盘路径建第二个写者与旧 seq 相撞 → journal
 * 永久 stream_corrupted 且从 status 列表消失。引擎与 journal 单写者一一对应，因此装配态
 * 必须挂 Symbol.for 槽跨模块世代存活（同一进程只允许一个引擎实例）。
 *
 * 断环说明：engine-assembly（装配/hook 挂载方）与 tray-widget（投影读侧）原先互指成环；
 * 槽访问是无状态工具面，独立成模块后两方向都只指向本文件。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Workflow2Engine } from "@zhushanwen/subagent-core/workflow2";

import { GLOBAL_SLOT_KEYS } from "@zhushanwen/subagent-core";

/** workflow2 会话装配态（pi 句柄 + 引擎单例；reload 随 factory 重跑重建）。 */
export type Workflow2Assembly = {
	engine: Workflow2Engine;
	/** session_start 绑定（resolveMainSessionId 用；未绑定时 fail-fast）。 */
	mainSessionId: string | undefined;
}

/**
 * journal 提交事件订阅者（E30 onJournalEvent 消费侧）。
 *
 * 输入即引擎 publishJournalEvent 的原参数（mainSessionId/runId/journalPath + 事件 +
 * 折叠视图快照）。订阅方自行按 runId/mainSessionId 过滤；view 是引擎内存折叠产物
 * （未脱敏），回显面消费者必须在入口处过 redactRunViewEcho（面板/托盘同约定）。
 */
export type Workflow2JournalSubscriber = (input: {
	mainSessionId: string;
	runId: string;
	journalPath: string;
	event: import("@zhushanwen/subagent-core/workflow2").WorkflowRunEvent;
	view: import("@zhushanwen/subagent-core/workflow2").WorkflowRun;
}) => void;

/**
 * 当前模块世代的宿主钩子（reload 后由新世代覆盖，旧引擎经槽取用）。
 *
 * 端口闭包由创建引擎的那个模块世代持有；reload 后新世代的 `tray-widget` 模块有自己的
 * `trayCtx`/推送实现。经槽转发而不是闭包直取，保证旧引擎的在途事件仍推进新世代的托盘，
 * 不会用已失效的旧 ctx 推送（那会静默停更）。
 */
export type Workflow2HostHooks = {
	scheduleTrayPush: () => void;
};

export type Workflow2ProcessSlot = {
	assembly: Workflow2Assembly | undefined;
	pi: ExtensionAPI | undefined;
	hooks: Workflow2HostHooks | undefined;
	/** E30 提交事件扇出集（跨世代同一 Set 实例；订阅方自过滤 runId）。 */
	journalSubscribers: Set<Workflow2JournalSubscriber>;
};

const PROCESS_SLOT_KEY = Symbol.for(GLOBAL_SLOT_KEYS.workflow2Assembly);

/** 槽形状守卫（跨模块世代读 globalThis 时不做无校验断言）。 */
function isProcessSlot(value: unknown): value is Workflow2ProcessSlot {
	return typeof value === "object" && value !== null && "assembly" in value;
}

export function processSlot(): Workflow2ProcessSlot {
	const existing: unknown = Reflect.get(globalThis, PROCESS_SLOT_KEY);
	if (isProcessSlot(existing)) {
		// 跨世代槽形状补齐（同进程旧世代先建槽、新世代加字段时）：journalSubscribers
		// 必须恒为 Set——ports.onJournalEvent 闭包按 slot.journalSubscribers 动态取用。
		if (!(existing.journalSubscribers instanceof Set)) {
			existing.journalSubscribers = new Set();
		}
		return existing;
	}
	const slot: Workflow2ProcessSlot = {
		assembly: undefined,
		pi: undefined,
		hooks: undefined,
		journalSubscribers: new Set(),
	};
	Reflect.set(globalThis, PROCESS_SLOT_KEY, slot);
	return slot;
}

/** 测试重置（vitest 同进程多用例；生产不得调用）。 */
export function _resetWorkflow2AssemblyForTest(): void {
	Reflect.set(globalThis, PROCESS_SLOT_KEY, undefined);
}

/** 取当前装配（未装配 = 工具/命令不可达，给可操作错误）。 */
export function getWorkflow2Assembly(): Workflow2Assembly {
	const assembly = processSlot().assembly;
	if (assembly === undefined) {
		throw new Error(
			"[workflow2] engine not assembled yet (before session_start). Recovery: wait for session start or restart the extension.",
		);
	}
	return assembly;
}

/** session_shutdown 解绑 mainSessionId：shutdown 后 stale 绑定不得可读（新 session_start 重绑）。 */
export function unbindMainSessionId(): void {
	const assembly = processSlot().assembly;
	if (assembly !== undefined) {
		assembly.mainSessionId = undefined;
	}
}

/** 当前 mainSessionId（未绑定 fail-fast——写侧目录归属纪律）。 */
export function requireMainSessionId(): string {
	const assembly = getWorkflow2Assembly();
	if (assembly.mainSessionId === undefined || assembly.mainSessionId === "") {
		throw new Error("[workflow2] root session id not bound (before session_start). Recovery: retry after the session fully starts.");
	}
	return assembly.mainSessionId;
}
