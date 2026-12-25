/**
 * 回放落定顺序闸（设计 §6.4「已落定步骤按首次落定顺序回放」）。
 *
 * 为什么存在：resume 期 worker 会按脚本执行序重新发起全部 step-call（含并发
 * Promise.all 分支），而历史落定序与再次派发序无关——回放结果必须按历史「首次
 * step.settled」序释放，否则下游观察到的完成顺序与首次执行错位（并发分支的
 * 下游汇总顺序会变）。宿主命中缓存但不立即回发，等历史序头部到达后按序连续弹出。
 *
 * 形态：纯函数 + 不可变 reducer 状态（无 class、无内部可变表），每次释放返回新
 * state——调用方自行持有状态，重复 / 乱序到达由 state 的 cursor 与 arrived 判定。
 */

import type { WorkflowRunEvent } from "./events.ts";

/**
 * 历史已落定步的首次落定序（stepIndex 序列；同一 stepIndex 只出现一次，按该步
 * 首次 step.settled 事件的 seq 升序）。frontier（未落定）不在内。
 */
export function replaySettleOrder(events: readonly WorkflowRunEvent[]): readonly number[] {
  const firstSeqByStep = new Map<number, number>();
  for (const event of events) {
    if (event.type !== "step.settled") continue;
    const prev = firstSeqByStep.get(event.stepIndex);
    if (prev === undefined || event.seq < prev) {
      firstSeqByStep.set(event.stepIndex, event.seq);
    }
  }
  return [...firstSeqByStep.entries()]
    .sort((a, b) => a[1] - b[1])
    .map(([stepIndex]) => stepIndex);
}

/** 顺序闸不可变状态：历史序 order、已释放游标 cursor、已到达待释放的 stepIndex 列表。 */
export interface ReplayReleaseState { // oe-exempt:20261221:framework:reducer 状态契约（跨层消费类型，单实现常态）
  readonly order: readonly number[];
  readonly cursor: number;
  readonly arrived: readonly number[];
}

/** 从事件流建立顺序闸初始态（order 取首次落定序，cursor=0，arrived 空）。 */
export function createReplayReleaseState(events: readonly WorkflowRunEvent[]): ReplayReleaseState {
  return { order: replaySettleOrder(events), cursor: 0, arrived: [] };
}

/**
 * 记录一次回放 step-call 到达并连续释放可释放前缀。
 *
 * 行为：
 * - 不在 order 内（frontier / 非已落定步）→ 无操作；
 * - 已释放过（位置在 cursor 之前）→ 幂等无操作，不重复释放；
 * - 已在 arrived 缓冲中（重复到达）→ 幂等无操作（前次已 drain 到最大前缀）；
 * - 否则记入 arrived 缓冲，从 cursor 起沿 order 连续弹出「已到达」的头部成员——
 *   乱序到达的成员留在 arrived 里，等历史序前缀补齐后一并按序释放。
 */
export function releaseReplayPrefix(
  state: ReplayReleaseState,
  arrivedStepIndex: number,
): { released: readonly number[]; next: ReplayReleaseState } {
  const position = state.order.indexOf(arrivedStepIndex);
  if (position === -1) return { released: [], next: state };
  if (position < state.cursor) return { released: [], next: state };
  if (state.arrived.includes(arrivedStepIndex)) return { released: [], next: state };

  const arrived = [...state.arrived, arrivedStepIndex];
  const released: number[] = [];
  let cursor = state.cursor;
  while (cursor < state.order.length && arrived.includes(state.order[cursor])) {
    released.push(state.order[cursor]);
    cursor += 1;
  }
  const releasedSet = new Set(released);
  const next: ReplayReleaseState = {
    order: state.order,
    cursor,
    arrived: arrived.filter((stepIndex) => !releasedSet.has(stepIndex)),
  };
  return { released, next };
}
