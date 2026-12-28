/**
 * Todo 数据模型 — 纯函数，不依赖 Pi 运行时。
 * 三态: pending → in_progress → completed
 */

import {
	type GuiComponent,
	type GuiRenderResult,
	guiComponent,
	guiResult,
	type TreeItem,
	type WidgetMeta,
} from "@zhushanwen/extension-protocol";

// ── 数据模型 ─────────────────────────────────────────

export interface Todo {
	id: number;
	text: string;
	status: "pending" | "in_progress" | "completed";
}

export interface TodoDetails {
	action: "list" | "add" | "update" | "delete";
	todos: Todo[];
	nextId: number;
	/** 收起态一行摘要（execute 恒写入，约定见 docs/extensions/extension-conventions.md
	 *  「Tool result details.summary 约定」）；历史 session 的旧 details 缺失，读侧需 typeof 守卫 */
	summary?: string;
}

export const VALID_STATUSES = ["pending", "in_progress", "completed"] as const;

/** 合法状态三态的推导类型（导出供包内其余模块命名收窄后的类型）。 */
export type ValidStatus = (typeof VALID_STATUSES)[number];

/**
 * status 合法性判据（type guard）：migrate 迁移映射 / tool 单条 update / model 批量
 * update 三处共享的同一校验原语——判定规则单点，错误文案由各调用方按面向对象
 * （迁移降级 / LLM 单条引导 / 批量 id 定位）自行编排，展示层差异不属规则差异。
 */
export function isValidTodoStatus(status: string): status is ValidStatus {
	return (VALID_STATUSES as readonly string[]).includes(status);
}

/**
 * update text 有效性判据（CT5）：trim 后空串 = 非法（不只判 ===），tool 单条与
 * model 批量两条 update 路径共享。
 */
export function isBlankUpdateText(text: string): boolean {
	return text.trim().length === 0;
}

// ── 迁移/兼容 ───────────────────────────────────────

/**
 * 历史状态 → 现态映射（旧格式一次性降级）。
 *
 * 三态化：cancelled → completed 不丢数据，且解除 every(completed) 死锁。
 */
const LEGACY_STATUS: Record<string, ValidStatus> = {
	verifying: "in_progress",
	failed: "pending",
	cancelled: "completed",
};

/** 旧格式迁移：verifying → in_progress，failed → pending，cancelled → completed（历史三态化降级），done:boolean → status */
export function migrateTodo(raw: unknown): Todo {
	// raw 是任意旧格式数据（兼容 done:boolean 等历史结构），以 Record 方式安全访问字段
	// 检查：null/原始类型（typeof null === 'object'，必须显式排除 null）→ 明确报错而非混淆的 TypeError
	if (raw === null || typeof raw !== "object") {
		throw new TypeError(
			`migrateTodo: expected object, got ${raw === null ? "null" : typeof raw}`,
		);
	}
	const record = raw as Record<string, unknown>;
	const rawStatusField = record.status;
	const hasValidStatus = typeof rawStatusField === "string" && isValidTodoStatus(rawStatusField);

	let status: ValidStatus;
	if (hasValidStatus) {
		status = rawStatusField;
	} else {
		// 极旧格式 done: boolean
		const done = typeof record.done === "boolean" ? record.done : undefined;
		status = done === true ? "completed" : "pending";
	}

	// 历史状态映射（查表单点：三条互斥 if → 一张表，不再裸 cast）
	const rawStatus = typeof record.status === "string" ? record.status : undefined;
	const legacyStatus = rawStatus ? LEGACY_STATUS[rawStatus] : undefined;
	if (legacyStatus) status = legacyStatus;

	// id/text 契约校验：脏 id（非 number / NaN）会在 reconstructState 的 Math.max 推导
	// nextId 时产出 NaN 毒化后续 add/update/delete 锚点，脏 text 破坏渲染与 add 的 trim
	// 契约——按「脏数据明确报错 → 调用方单条跳过」契约，与上方 null/primitive 检查同型
	// throw TypeError（调用方 reconstructState 收集降级）。
	const id = record.id;
	if (typeof id !== "number" || Number.isNaN(id)) {
		throw new TypeError(
			`migrateTodo: invalid id (expected number, got ${typeof id}${Number.isNaN(id) ? " NaN" : ""})`,
		);
	}
	if (typeof record.text !== "string") {
		throw new TypeError(`migrateTodo: invalid text (expected string, got ${typeof record.text})`);
	}

	return {
		id,
		text: record.text,
		status,
	};
}

// ── GUI 渲染辅助 ─────────────────────────────────────

/** completed 计数单一来源：renderStatusText / renderWidgetLines 等消费点共用口径
 * （buildGui 的 tab 计数与段内容改由 openTodos/doneTodos 同源复用，不再经本函数）。 */
export function todoProgress(todos: Todo[]): { completed: number; total: number } {
	return {
		completed: todos.filter((t) => t.status === "completed").length,
		total: todos.length,
	};
}

/** 单段清单：两段共用同一构造（仅过滤条件不同），保住行首序号范式与 status 映射的单一口径。 */
function todoListTree(todos: Todo[]): GuiComponent {
	const items: TreeItem[] = todos.map((t) => ({
		label: t.text,
		status:
			t.status === "in_progress"
				? "running"
				: t.status === "completed"
					? "done"
					: undefined, // pending 无 status
		depth: 0,
	}));
	return guiComponent("list-tree", { numbered: true, items });
}

/**
 * 把 todos 组装为 GuiRenderResult（meta head + tab-bar 双段架构）。
 *
 * - meta（标题/状态/进度/icon/badge）由宿主壳层（widget 面板 head + 托盘）唯一渲染：
 *   进度计数 "N/M" + mini bar 替代 body 内 progress-bar（精简 body），全完成 status=done
 *   （head 绿点 + bar 变绿）；icon 点名 lucide key 'list-checks'（与宿主内置 widgetKey
 *   映射 'todo'→ListChecks 同图标）——宿主映射只是兜底，显式声明后宿主调整自己的映射表
 *   也不会换掉 todo 的图标；badge = 未完成条数（托盘 `[☑ 2]`，宿主超长 truncate）。
 * - 内容根 = tab-bar 双段（tabs/sections 等长 2 段，宿主本地切换、不回传 extension）：
 *   待办段 = 未完成项（pending + in_progress），已完成段 = completed 项——两段互斥且覆盖
 *   全量，tab 标签计数与段内容同源（否则「待办 N」与实际行数成双口径）；分段而非堆叠，
 *   使已完成项不占待办首屏（面板形态裁决，设计 D5）。
 * - 两段同构 numbered list-tree：行首弱化序号（编辑器行号范式，ListTree 渲染），
 *   id 不再烧进 label——update/delete 锚点由模型经 list action 获取，用户引用
 *   「第 N 项」即可；状态由行尾圆点单一表达（无 icon，v6 单一信息源裁决）。
 *   空段 = items 为空的 list-tree（沿用既有空态语义，不加装饰性占位）。
 *
 * status → 圆点映射：
 *   pending      → 无圆点（常态归零）
 *   in_progress  → running（accent）
 *   completed    → done（success + label 弱化）
 */
export function buildGui(todos: Todo[]): GuiRenderResult {
	// 先划分段数组，再复用同一批数组产出标签/内容/badge/inProgress——避免
	// 「total - completed」与「两次 filter」两个口径各自推导同一事实。
	const openTodos = todos.filter((t) => t.status !== "completed");
	const doneTodos = todos.filter((t) => t.status === "completed");
	const total = todos.length;
	const completed = doneTodos.length;
	const open = openTodos.length;
	const inProgress = openTodos.filter((t) => t.status === "in_progress").length;

	const status: WidgetMeta["status"] =
		total > 0 && completed === total ? "done" : inProgress > 0 ? "running" : "idle";

	return guiResult(
		guiComponent("tab-bar", {
			tabs: [
				// 首段带 active：容器化宿主据此建立初始 tab（此后本地切换不被推送重置）
				{ label: `待办 ${open}`, active: true },
				{ label: `已完成 ${completed}` },
			],
			// 段 = 子树（组件数组，与 tabs 等长一一对应；宿主渲染 active 段的全部子组件）
			sections: [
				[todoListTree(openTodos)],
				[todoListTree(doneTodos)],
			],
		}),
		{
			title: "Todo",
			status,
			progress: total > 0 ? { current: completed, total } : undefined,
			icon: "list-checks",
			badge: String(open),
		},
	);
}

// ── Add 逻辑 ─────────────────────────────────────────

/** 建议的单 session todo 数上限（软约束：超限提醒，不硬拒绝） */
export const RECOMMENDED_MAX_TODOS = 10;

interface AddResult {
	newTodos: Todo[];
	newNextId: number;
	resultText: string;
	/** 旧列表非空且全部 completed 时为 true（handleAdd 据此重置完成周期跟踪——只重置 steer 周期，不再清列表/重置编号） */
	autoCleared: boolean;
}

/**
 * 批量新增 todo。
 * texts 整体 trim；任一项 trim 后为空串则 throw（不再静默 filter 丢弃——
 * 模型应学到传有效项，C1 决策）。
 *
 * 编号永不回退（领域对齐：nextItemNumber 单调）：旧列表全 completed 时**不**清列表、
 * **不**重置 nextId（旧 auto-GC 清空 + startId=1 已退役——自由条目永不自动清理，
 * 编号跨任务单调递增）；autoCleared 仅表示「上一任务全完成、开启新周期」，供
 * handleAdd 重置完成 steer 跟踪。
 */
export function addTodos(
	currentTodos: Todo[],
	currentNextId: number,
	texts: string[],
): AddResult {
	if (!texts || texts.length === 0) {
		throw new Error("add requires texts parameter (non-empty array)");
	}

	const trimmed = texts.map((t) => t.trim());
	// 任一项 trim 后空串 → throw（不静默 filter）
	if (trimmed.some((t) => t.length === 0)) {
		throw new Error("texts must not contain empty or whitespace-only items");
	}

	const autoCleared =
		currentTodos.length > 0 && currentTodos.every((t) => t.status === "completed");
	const baseTodos = currentTodos;
	const startId = currentNextId;

	const newTodos = [...baseTodos];
	let nextId = startId;
	for (let i = 0; i < trimmed.length; i++) {
		newTodos.push({
			id: nextId++,
			text: trimmed[i],
			status: "pending" as const,
		});
	}
	const endId = nextId - 1;

	let resultText = `Added ${trimmed.length} todos (#${startId}-#${endId})`;
	if (autoCleared) {
		resultText += `\nPrevious task's ${currentTodos.length} completed todo(s) kept in the list (ids keep increasing)`;
	}

	// 软上限提醒：总数超过建议值时附加提醒（不拒绝，把决策留给模型）
	if (newTodos.length > RECOMMENDED_MAX_TODOS) {
		resultText += `\nNote: ${newTodos.length} todos exceeds the recommended max of ${RECOMMENDED_MAX_TODOS}. Prefer consolidating fine-grained steps or deleting items no longer needed.`;
	}

	return {
		newTodos,
		newNextId: nextId,
		resultText,
		autoCleared,
	};
}

// ── Update 逻辑 ──────────────────────────────────────

/** updateTodos 成功返回形状；校验失败直接 throw（包内单一错误协议）。 */
interface UpdateResult {
	updatedTodos: Todo[];
	resultText: string;
}

/**
 * 批量更新 todo。校验失败（重复 id / id 不存在 / 无 status 无 text / 非法 status）
 * 直接 throw——与 addTodos / handler 同一 throw 协议，文案不带 "Error: " 前缀
 * （错误形态由 pi 工具错误通道表达）；throw 发生在任何突变之前，state 保持不变。
 */
export function updateTodos(
	currentTodos: Todo[],
	updates: Array<{ id: number; status?: string; text?: string }>,
): UpdateResult {
	// text 校验统一（CT5）：text 存在则 trim，空串 throw（不静默跳过）
	for (const u of updates) {
		if (u.text !== undefined && isBlankUpdateText(u.text)) {
			throw new Error(`update item id ${u.id}: text cannot be empty or whitespace-only`);
		}
	}

	const ids = updates.map((u) => u.id);
	if (new Set(ids).size !== ids.length) {
		throw new Error("duplicate ids in updates");
	}
	// 校验遍同时产出 patch（非法输入在任何突变前 throw，文案不变）；突变遍直接消
	// patch，不再重复判定同一条件（旧实现第二遍 isValidTodoStatus 恒真）
	const patches = new Map<number, { status?: Todo["status"]; text?: string }>();
	for (const u of updates) {
		if (!currentTodos.some((t) => t.id === u.id)) {
			throw new Error(`Todo #${u.id} not found`);
		}
		if (!u.status && !u.text) {
			throw new Error(`update item for id ${u.id} has neither status nor text`);
		}
		const patch: { status?: Todo["status"]; text?: string } = {};
		if (u.status) {
			if (!isValidTodoStatus(u.status)) {
				throw new Error(`invalid status '${u.status}' for update item id ${u.id}`);
			}
			patch.status = u.status;
		}
		if (u.text !== undefined) patch.text = u.text.trim();
		patches.set(u.id, patch);
	}

	const updated = currentTodos.map((t) => {
		const patch = patches.get(t.id);
		return patch ? { ...t, ...patch } : t;
	});
	return {
		updatedTodos: updated,
		resultText: `Updated ${updates.length} todo(s)`,
	};
}

// ── 格式化辅助 ───────────────────────────────────────

export function formatTodoLine(t: Todo): string {
	const mark =
		t.status === "completed"
			? "x"
			: t.status === "in_progress"
				? "~"
				: " "; // pending
	return `[${mark}] #${t.id}: ${t.text}`;
}

/** 把整张列表格式化为多行文本，每行复用 formatTodoLine（T3）。 */
export function formatTodoList(todos: Todo[]): string {
	return todos.map((t) => formatTodoLine(t)).join("\n");
}

// ── 收起态一行摘要（details.summary，TUI 折叠渲染与 taiji GUI ToolRow 读链共用同源文本）──

/**
 * summary 计算的 params 子集（结构化声明，避免 model → tool 的 schema 类型依赖成环；
 * TodoParamsT 结构兼容可直接传入）。
 */
export interface TodoSummaryParams {
	action: string;
	texts?: string[];
	id?: number;
	ids?: number[];
	status?: string;
	text?: string;
	updates?: Array<{ id: number; status?: string; text?: string }>;
}

/** update text 进摘要的保留长度（码点安全截断 + 省略号） */
const SUMMARY_TEXT_MAX_CHARS = 40;

/** 多行文本 → 单行摘要文本（换行与连续空白折叠为单空格；plan tool.ts 同模式）。
 *  details.summary 单行契约见 extension-conventions.md「Tool result details.summary 约定」
 *  （自由文本 text 可含 \n，截断前先归一）。 */
function toSingleLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** 逐 status 计数（list 摘要行用；completed 口径与 todoProgress 同源） */
function countByStatus(todos: readonly Todo[]): Record<Todo["status"], number> {
	const counts: Record<Todo["status"], number> = { pending: 0, in_progress: 0, completed: 0 };
	for (const t of todos) counts[t.status]++;
	return counts;
}

/** 单条 update 的摘要片段：status 优先（`#1 → completed`）；纯 text 更新显示归一单行后截断的文本 */
function todoUpdatePart(u: { id: number; status?: string; text?: string }): string {
	if (u.status !== undefined) return `#${u.id} → ${u.status}`;
	const chars = Array.from(toSingleLine(u.text ?? ""));
	const shown = chars.length > SUMMARY_TEXT_MAX_CHARS
		? chars.slice(0, SUMMARY_TEXT_MAX_CHARS).join("") + "…"
		: chars.join("");
	return `#${u.id} → "${shown}"`;
}

/**
 * 收起态一行摘要（纯函数，英文一行、描述动作 + 数量/目标；与各 handler 的 resultText
 * 风格同源）。todos 传突变后的最终列表；拿不到的数据省略后缀（如 add 起止 id 相同只显单 id）。
 * 各 action 独立小函数（圈复杂度门禁：单函数 ≤15；曾全内联 4-action 分支 + 分支内判断达 18）。
 */
export function buildTodoSummary(params: TodoSummaryParams, todos: readonly Todo[]): string {
	switch (params.action) {
		case "list":
			return todoListSummary(todos);
		case "add":
			return todoAddSummary(params, todos);
		case "update":
			return todoUpdateSummary(params);
		case "delete":
			return todoDeleteSummary(params);
		default:
			return "";
	}
}

/** list 摘要：逐 status 计数（completed 口径与 todoProgress 同源） */
function todoListSummary(todos: readonly Todo[]): string {
	if (todos.length === 0) return "No todos";
	const c = countByStatus(todos);
	return `${todos.length} todos: ${c.completed} completed, ${c.in_progress} in_progress, ${c.pending} pending`;
}

/** add 摘要：新增项 = 突变后列表末尾 n 条（addTodos 尾插；auto-GC 清理后同样尾插） */
function todoAddSummary(params: TodoSummaryParams, todos: readonly Todo[]): string {
	const n = params.texts?.length ?? 0;
	if (n <= 0) return "";
	const added = todos.slice(-n);
	const first = added[0]?.id;
	const last = added[added.length - 1]?.id;
	return n === 1 ? `Added 1 todo (#${first})` : `Added ${n} todos (#${first}-#${last})`;
}

/** update 摘要：批量 updates 优先，回退单条 id/status/text */
function todoUpdateSummary(params: TodoSummaryParams): string {
	if (params.updates && params.updates.length > 0) {
		return `Updated ${params.updates.map(todoUpdatePart).join("; ")}`;
	}
	return `Updated ${todoUpdatePart({ id: params.id ?? 0, status: params.status, text: params.text })}`;
}

/** delete 摘要：单 id 与多 id 两种形态；ids 先去重（同条目重复触发不重复列出，S-2） */
function todoDeleteSummary(params: TodoSummaryParams): string {
	const ids = [...new Set(params.ids ?? [])];
	if (ids.length === 0) return "";
	return ids.length === 1
		? `Deleted #${ids[0]}`
		: `Deleted ${ids.map((id) => `#${id}`).join(", ")}`;
}
