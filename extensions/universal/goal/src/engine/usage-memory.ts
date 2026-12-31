/**
 * 会话内存 token 记账 — 纯函数（D50 预算族退役后的存活部分）
 *
 * 零 Pi 依赖。import from "./types" 无关（usage 不进 GoalRuntimeState）。
 *
 * 只做「本轮 token 消耗」判据的记账：累计值与上轮值都是会话内存读数（GoalSession.usage），
 * 不持久化、不参与状态机。消费方 = service.applyEvent（message_end 累加）与
 * agent-end（tokenDelta 空 turn 去抖 / no-progress 计数门）。
 *
 * 加权公式沿用原 accumulateTokens（与 @zhushanwen/pi-subagent-workflow Budget.consume
 * 对齐，ADR-030 token 口径统一）。
 */

// ── 类型 ────────────────────────────────────────────

/** D50 后 Usage 事件载荷形状（端口读数入参，形状随 pi 事件字段集，非抽象预留）。 */
export interface TokenUsage { // oe-exempt:20261228:framework:usage 事件载荷契约形状（D50 从 budget.ts 迁出），形状随 pi 事件字段集而非抽象预留
	input?: number;
	output?: number;
	cacheRead?: number;
	totalTokens?: number;
}

/** 会话内存 usage 读数：cumulative 累计加权 token，lastTurn 上一轮 agent_end 时点快照。 */
export interface SessionUsage { // oe-exempt:20261228:framework:D50 会话内存 usage 读数契约（GoalSession 内存字段形状），随 pi 事件读数演化
	cumulative: number;
	lastTurn: number;
}

/** 加权系数（与 @zhushanwen/pi-subagent-workflow Budget.consume 对齐，ADR-030 token 口径统一） */
const INPUT_WEIGHT = 1;
const CACHE_READ_WEIGHT = 0.02;
const OUTPUT_WEIGHT = 2;

/**
 * 加权累加一轮 usage（input×1 + cacheRead×0.02 + output×2）。
 * input/output 均缺时回退 totalTokens 直加。纯函数：返回新累计值，不改入参。
 */
export function accumulateTokens(currentCumulative: number, usage: TokenUsage): number {
	const input = usage.input ?? 0;
	const output = usage.output ?? 0;
	const cacheRead = usage.cacheRead ?? 0;
	if (input > 0 || output > 0) {
		return currentCumulative + input * INPUT_WEIGHT + cacheRead * CACHE_READ_WEIGHT + output * OUTPUT_WEIGHT;
	}
	return currentCumulative + (usage.totalTokens ?? 0);
}
