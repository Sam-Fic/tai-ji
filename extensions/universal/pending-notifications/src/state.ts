/**
 * Pending Notifications State — 数据模型和纯函数。
 *
 * 职责：
 * - PendingEntry: 一个异步操作的完整描述（与 pending:register entry data 对齐）
 * - countActiveFromEntries: register − unregister 差集 = 活跃集合（goal 检查 /
 *   subagent-workflow 后代判定 / 本包 pending_notifications 工具派生视图共用）
 * - hasPendingId / isPendingActive: 写侧落盘前置判断（register 去重 / unregister 活跃判定）
 *
 * 设计要点：
 * - 差集规则本体（register 首见去重 + unregister 世代抵消 + id 非法跳过）单点在
 *   @zhushanwen/extension-protocol 的 pending-entries（与 bte 对账同源消费，
 *   ext-simplify-13 E6）；本文件在其上只保留 pending 产品语义：类型归一 /
 *   opts.types / currentSessionId 过滤与写侧判定
 * - 「活跃」= 该 id 的最新登记世代未被注销覆盖（复活登记——终态翻活续跑的 record /
 *   run id 不变——带 reviveEpoch 申报重新进入差集，见 protocol 文件头「复活」段）
 * - session entries 是唯一状态源，本文件无内存状态（历史的内存 registry、session_start
 *   重建、TTL 与 shutdown 机器已删除）——「落盘了什么」与「查询到什么」共用同一份扫描，
 *   结构上不可分歧
 * - 纯函数，不依赖 Pi 运行时（ExtensionAPI/appendEntry），可独立单元测试
 * - 差集刻意不校验 expiresAt（四类型（workflow/subagent/bash/session）全 process 档，长任务 >1h 仍应视为活跃，
 *   对齐 goal continuation 检查语义）；历史 session 文件中遗留的带 expiresAt 的
 *   register entry 无需迁移——差集语义不读该键
 */
import {
	applyPendingDiff,
	scanPendingEntries,
} from "@zhushanwen/extension-protocol";

/** 异步操作类型（来源：workflow / subagent / bash 后台任务 / session 完成通知债权） */
export type PendingType = "workflow" | "subagent" | "bash" | "session";

/**
 * managed 债权分类标记（pending:register emit 可选字段 kind，session-manager 写侧
 * 申报，result-collect 设计 §3.4）：lifetime = 生命周期死亡债权（create_session 返回的
 * lifetimeNotifyId，仅 session exited/deleted 时兑现、存活期恒活跃）——collect_results
 * 缺省等待集据此排除（排除只在工具侧 computeCollectWaitKeys 做减法，countActiveFromEntries
 * 缺省语义不动：goal/subagent-workflow 消费方仍计 lifetime 为活跃）。
 * 无 kind 缺省 = send 债权（消息完成即兑现，缺省主场景键，不排除）。
 */
export type PendingKind = "lifetime";

/** 异步操作终态/过渡状态。active = 仍在运行；其他都视为已结束 */
/** unknown = 词表外 reason 的解析缺省（fail-visible——§3.3.11④ fail-open=completed 废除，
 *  不可判读时如实标注不产假成功；仍属「已结束」——非 active）。 */
export type PendingStatus = "active" | "completed" | "failed" | "cancelled" | "expired" | "time_limited" | "aborted" | "unknown";

/** 一个异步操作的完整描述（= pending:register entry 的 data 字段） */
export interface PendingEntry {
	/** 操作唯一标识（workflow runId / subagent id / bash 后台任务 id） */
	id: string;
	/** 操作来源类型 */
	type: PendingType;
	/** 可读名称（workflow name / subagent name） */
	name: string;
	/** 注册时状态（恒为 active） */
	status: PendingStatus;
	/** 注册时间戳 ms */
	registeredAt: number;
	/** 注册时的 sessionId（用于跨 session 残留过滤） */
	sessionId: string;
	/** managed 债权分类标记（可选；无标记 = send 债权缺省语义，见 PendingKind） */
	kind?: PendingKind;
	/** collect 收集根（workflow member 归并到 parent run；缺省 = 自身 id） */
	collectRootId?: string;
}

/** countActiveFromEntries 的过滤选项。 */
export interface CountActiveOptions {
	/** 只统计指定类型的活跃 pending；缺省 = 全部类型（subagent + workflow + bash + session） */
	types?: PendingType[];
	/**
	 * [跨 session 残留过滤] 当前 session id（过滤基准）：传入时按「register entry 的
	 * sessionId ≠ 当前 session → 跳过」过滤——fork 继承的父级注册残留（永久留存于子
	 * session 文件，落盘收尾归 core 对账 sweep / bte 对账通道）不进差集计数，检查不幻
	 * defer。缺省（undefined）= 不过滤（向后兼容：既有调用方零改动行为不变）。
	 * entry 缺 sessionId 字段的旧形态条目视为本 session（归一化兜底语义与
	 * normalizeRegisterEntry 一致），不过滤。
	 */
	currentSessionId?: string;
}

/** countActiveFromEntries 的结果。 */
export interface CountActiveResult {
	count: number;
	ids: string[];
	/** 活跃的完整 entry（含类型/名称，供调用方展示或后续判断） */
	entries: PendingEntry[];
}

/**
 * 从持久化 entries 计算活跃 pending 数（register − unregister 差集）。
 *
 * 只做「有没有活跃 pending」的只读判断，不产生任何写入；TTL 刻意不校验
 * （长任务 subagent >1h 仍应视为活跃，对齐 goal agent-end 的 continuation 检查语义）。
 * 调用方：goal（agent_end 时判断是否发 continuation）、subagent-workflow
 * （agent_end 时判断子进程是否有活跃后代，决定是否保持进程等 steer 唤醒）、
 * 本包 pending_notifications 工具派生视图。
 *
 * 跨 session 残留过滤：持有当前 session 概念的调用方应传入 opts.currentSessionId，
 * 使 fork 继承的父级注册残留不进差集（检查不幻 defer）。
 */
export function countActiveFromEntries(
	entries: unknown[],
	opts?: CountActiveOptions,
): CountActiveResult {
	// 差集本体（首见去重 + 抵消 + id 非法跳过，S-10 容错在内）单点委托 protocol；
	// 本层只叠加 pending 产品过滤（normalize / types / currentSessionId，见 filterActiveRegisters）
	const active = filterActiveRegisters(applyPendingDiff(scanPendingEntries(entries)), opts);

	return {
		count: active.length,
		ids: active.map((e) => e.id),
		entries: active,
	};
}

/**
 * collect_results 的缺省等待键集（result-collect 设计 §3.1③）：
 * 当前 session 全部活跃 pending 项（countActiveFromEntries 同口径，currentSessionId
 * 过滤含空串回退）− managed lifetime 死亡债权（kind 标记，本函数工具侧减法——
 * countActiveFromEntries 缺省语义不动，goal/subagent-workflow 消费方零变化）。
 */
export function computeCollectWaitKeys(entries: unknown[], currentSessionId: string): string[] {
	const active = countActiveFromEntries(
		entries,
		currentSessionId ? { currentSessionId } : undefined,
	).entries;
	return resolveCollectRootIds(
		entries,
		active.filter((entry) => entry.kind !== "lifetime").map((entry) => entry.id),
		currentSessionId,
	);
}

/**
 * 显式 collect ids 的收集根归并。register 首见建索引；仅当前 session 的
 * subagent member 可映射到首见存在且同属当前 session 的 workflow 根。
 * 任一校验失败或未命中映射时保留原 id。
 */
export function resolveCollectRootIds(
	entries: unknown[],
	ids: readonly string[],
	currentSessionId: string,
): string[] {
	const firstRegisterById = new Map<string, Record<string, unknown>>();
	for (const { data } of scanPendingEntries(entries).registerEntries) {
		if (typeof data.id !== "string" || firstRegisterById.has(data.id)) continue;
		firstRegisterById.set(data.id, data);
	}

	const belongsToCurrentSession = (data: Record<string, unknown>): boolean =>
		!currentSessionId ||
		data.sessionId === undefined ||
		data.sessionId === currentSessionId;

	return [
		...new Set(
			ids.map((id) => {
				const member = firstRegisterById.get(id);
				if (!member || member.type !== "subagent") return id;
				const rootId = member.collectRootId;
				if (typeof rootId !== "string" || rootId.length === 0) return id;
				if (!belongsToCurrentSession(member)) return id;
				const root = firstRegisterById.get(rootId);
				if (!root || root.type !== "workflow" || !belongsToCurrentSession(root)) return id;
				return rootId;
			}),
		),
	];
}

/**
 * collect 终局回填的字段视图单点在 protocol scanPendingFields（register 首见
 * type + 注销 status 视图 + 注销 reason 事实的结清视图——回填 outcome 读结清视图
 * （§3.3.6 权威通道），与 delivery-port 快照基线同一扫描规则，MF-2-1；回填时序
 * 背景见 index.ts collectResults 回填段）——本文件不持有字段映射实现。
 */

/**
 * 写侧前置判断①：entries 中是否已存在该 id 的 register entry（无论注销与否）。
 * register listener 落盘前去重用（U6 重复注册忽略）。
 *
 * [复活申报例外] 本判断只拦「未申报的重复登记」——复活登记（终态翻活续跑的 record /
 * run id 不变，同一 id 的第二条 register）携带 reviveEpoch 申报时**必须放行**（见
 * index.ts listener 的申报守卫：id 仍活跃时申报视为同世重复广播丢弃、其余落盘），
 * 否则复活登记被吞、差集永久漏计运行中实体。
 */
export function hasPendingId(entries: unknown[], id: string): boolean {
	return scanPendingEntries(entries).registerEntries.some(({ data }) => data.id === id);
}

/**
 * 写侧前置判断②：id 是否活跃（最新登记世代未被注销覆盖；复活登记后早世注销
 * 不抵消最新世——世代抵消口径，与差集本体同源）。
 * unregister listener 落盘前判断用（U8 未知/已注销 id 忽略）；构造性一致：
 * bte 对账直接 appendEntry 的注销与事件落盘的注销落在同一份 entries 上，
 * 任一发送方重复 unregister 均被本前置判断拦截，天然不重复落盘。
 */
export function isPendingActive(entries: unknown[], id: string): boolean {
	// 判据与差集本体同源（世代抵消）：注销可能只覆盖早世代，复活登记仍在册——
	// 直接读 countActive 的差集产物，避免两处各自实现抵消判定而漂移。
	return countActiveFromEntries(entries).entries.some((entry) => entry.id === id);
}

/** pending 特有过滤层：normalize 归一 + opts.types 过滤 + 跨 session 残留过滤。
 *  差集本体（首见去重 / 抵消 / id 非法跳过）已由 protocol applyPendingDiff 单点
 *  完成——本函数不做任何差集判定，只消费其活跃结果。 */
function filterActiveRegisters(
	activeRegisters: Array<{ data: Record<string, unknown> }>,
	opts?: CountActiveOptions,
): PendingEntry[] {
	const active: PendingEntry[] = [];
	for (const { data } of activeRegisters) {
		const entry = normalizeRegisterEntry(data, "");
		if (opts?.types && !opts.types.includes(entry.type)) continue;
		// 跨 session 残留跳过（基准 = opts.currentSessionId）。判据读原始 data.sessionId
		// 而非归一化值：entry 缺 sessionId 的旧形态条目（归一化兜底为 ""）视为本
		// session——不过滤，与 normalizeRegisterEntry 的容错语义对齐（检查漏计的危害
		// 方向是幻 defer，宁放行不误杀活跃计数）。
		if (
			opts?.currentSessionId !== undefined &&
			typeof data.sessionId === "string" &&
			data.sessionId !== opts.currentSessionId
		) {
			continue;
		}
		active.push(entry);
	}
	return active;
}

/**
 * type 归一化：subagent/bash/session 原样保留，其余（含缺失/未知值）归 workflow。
 * state.ts 与 index.ts 两处归一化共用本函数，防止「写入侧直通、读取侧归并」漂移。
 *
 * [偏好显式化] 缺失/未知 type 默认归 workflow = 宁挂着不处理也不失明：未知类型照常进差集
 * （检查不因类型畸形失明），收尾通道按类型分流——workflow / 畸形条目由 core 注册
 * 对账 sweep 收尾（查 WorkflowRun store：终态 ∪ state 文件不存在 → 补注销）；bash 无
 * record/store 可查——注册随进程退出注销，进程死亡窗口的丢失无补发通道，属显式
 * 边界（每孤儿 bash 注册至多 1 条静态虚报，熔断限损）；session（notify-once D6
 * 词表真身在此——否则写侧归一成 workflow 展示错标）由 watch 应答 unregister 与
 * extension session_start 重启收尾路径（D7③）收尾，reconcile-sweep 对该 raw type
 * 显式 skip（不入 workflow run-state 判据，防误销活跃 claim）。
 */
export function normalizePendingType(raw: unknown): PendingType {
	if (raw === "subagent") return "subagent";
	if (raw === "bash") return "bash";
	if (raw === "session") return "session";
	return "workflow";
}

/** 从 entry data 归一化为 PendingEntry（补默认值，容错缺失字段）。
 *  id 的 string 合法性已由差集层（applyPendingDiff）判定，此处直接窄化。
 *  kind 白名单构造透传（result-collect 设计 §3.4：现状白名单只取 id/type/name/
 *  registeredAt/sessionId，额外字段被丢弃——不改则工具侧拿不到 kind、lifetime
 *  排除静默失效；仅认得 "lifetime" 一个值，未知值不透传）。 */
function normalizeRegisterEntry(data: Record<string, unknown>, currentSessionId: string): PendingEntry {
	const registeredAt = typeof data.registeredAt === "number" ? data.registeredAt : Date.now();
	const entry: PendingEntry = {
		id: data.id as string,
		type: normalizePendingType(data.type),
		name: typeof data.name === "string" ? data.name : (data.id as string),
		status: "active",
		registeredAt,
		sessionId: typeof data.sessionId === "string" ? data.sessionId : currentSessionId,
	};
	if (data.kind === "lifetime") entry.kind = "lifetime";
	if (typeof data.collectRootId === "string" && data.collectRootId.length > 0) {
		entry.collectRootId = data.collectRootId;
	}
	return entry;
}
