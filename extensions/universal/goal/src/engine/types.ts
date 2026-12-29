/**
 * Goal 运行时组合状态类型 — engine 层共享类型定义
 *
 * 零 Pi 依赖。
 *
 * D50：预算族（token/time 记账与预警 flag）整体退役——消耗记账改会话内存
 *（engine/usage-memory.ts，不持久化），持久化状态只承载方向与进度语义。
 */

// ── Goal 状态枚举 ────────────────────────────────────

export type GoalStatus =
	| "active"
	| "paused"
	| "blocked"
	| "complete"
	| "cancelled";

export const TERMINAL_GOAL_STATUSES: ReadonlySet<GoalStatus> = new Set([
	"complete",
	"cancelled",
]);

// ── 运行时状态（也是持久化格式）─────────────────────

export interface GoalRuntimeState {
	goalId: string;
	objective: string;
	/**
	 * 成功标准——如何验证 objective 已达成。与 objective 成对存储、注入、展示。
	 *
	 * 由 goal_control create 时 AI 自行推导（思考真实目标后定义可检查的完成条件），
	 * 非用户手写。complete 的 evidence 必须对照本字段逐条验证。
	 *
	 * 结构化为条件数组 string[]（1~8 条、每条单行短条件）。
	 * 旧持久化数据可能为 string（单条自由文本），deserialize 自动迁移为 string[]。
	 * optional：旧持久化数据无此字段，向后兼容（deserialize 可选解析，prompt 缺失时省略段）。
	 */
	successCriteria?: string[];
	/**
	 * AI 生成的短标识（kebab-case 风格），仅用于 widget 状态栏标题与 history。
	 * 不注入 prompt（prompt 仍读 objective，保证方向感）。
	 * 由 goal_control create 时 AI 提供；/goal 命令路径走提示词触发器由 AI toolcall 生成。
	 * optional：旧持久化数据无此字段，widget fallback 到 objective 截断。
	 */
	slug?: string;
	status: GoalStatus;
	lastBlockerReason: string | null;
	currentTurnIndex: number;
	// ── defer 记账（随 state 持久化）──
	/** defer 通知去重锚：最近一次 defer 时的活跃 pending id 集合（排序后快照）。 */
	lastDeferredPendingIds: string[];
	/**
	 * no-ask 全托管标记（托管依附 goal——R4/C2/C3）。true = 用户经 /no-ask on 托管本 goal：
	 * agent 不向用户提问（拦截点、提醒注入、审批全允许的统一开关，谓词单点
	 * extension-protocol isNoAskActive()）。
	 *
	 * optional：新建 goal 不设置（缺省不托管，C3）；旧持久化数据无此字段 → deserialize
	 * 解析为 undefined（按未托管处理，向后兼容）。生效谓词 =
	 * deriveNoAskEffective(status, noAsk)——status 非 active（paused/blocked/终态）即
	 * 自动熄灭，零清理代码（C3）；跨重启/fork/树回退随 entry 重建恢复。
	 */
	noAsk?: boolean;
	/**
	 * 连续无进展轮数（thresholds 枝，C4 双阈值）：无进展判据 = 本轮 assistant 消息零
	 * toolCall 内容块（事实计数，非墙钟——ADR-0190 红线，这是计数触达后的显式停止，
	 * 收终归人）。仅 no-ask 生效（status active 且 noAsk）时参与计数：有 toolCall 的轮
	 * 重置为 0，零 toolCall 轮 +1；达 NO_PROGRESS_SOFT_LIMIT 后 continuation 换升级
	 * 文案，达 NO_PROGRESS_HARD_LIMIT 自动转 blocked 停发 continuation（可 resume）。
	 *
	 * optional：新建 goal 不设置；旧持久化数据无此字段 → deserialize 可选解析为
	 * undefined（按 0 处理，保守方向不误停）。跨重启/fork/树回退随 entry 重建恢复
	 * （与现有 goal 字段同款语义）；resume / 进入托管时重置（新一轮计数 episode）。
	 */
	noProgressTurns?: number;
	/**
	 * 取消原因（agent goal_control cancel 或用户命令提供时落盘；模型 4.18「可选 reason
	 * 落盘」）。optional：旧持久化数据无此字段 → deserialize 可选解析 undefined；持久
	 * 承载为扁平可选字段（不等 link.reasons 嵌套结构——阶段 9 MF-3 裁决：一个可选字符串
	 * 不应被未物化的嵌套值对象图绑架）。
	 */
	cancelReason?: string;
}
