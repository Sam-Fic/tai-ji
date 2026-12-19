// src/execution/domain/subagent-status-projection.ts
//
// [unified-delivery-semantics D2] status 是投影：SubagentExecutionStatus 由 record 事件流
// 折叠派生，内存 record.status 只是该派生值的缓存。本模块是投影的**唯一读入口**；
// 派生值本体落在 record-events 的 SubagentEventFoldState.status 槽位（applySubagentEvent
// 随事件应用同步更新，增量 fold 以既有 state 为初值天然续接）——写入即派生，读侧
// 不各自推导。
//
// 为什么需要它：status 有六个直写点（startRound / settleRound / settleSession /
// markReopened / tryEnterRunning / resurrectClosed），每个写点各自赋值字面量，没有
// 一条「由事件折叠得到」的核对路径——写点漂移只能靠人眼比对。现在写点仍写内存实时
// 事实（SM-2：在跑/空闲是实时事实，崩溃即空闲），投影给出同一事实的事件流推导值，
// 一致性检查把漂移变成可断言的失败（验收 case D2：不一致报红、正常相等）。
//
// 投影契约（journal-aligned）：
//   - 「状态承载帧」= record-created / record-execution-started（running）与
//     record-execution-idle / record-settled / record-reopened（idle）；记录帧
//     （record-bound / record-model-override）不改变状态。
//   - 最后一条状态承载帧决定派生值；空流 = 出生 running（createSubagentState 同源）。
//   - 一致性核对只在「事件已写入记录的写点」成立：tryEnterRunning / resurrectClosed 是
//     尚未落帧的占用声明（claim window）——该窗口内内存 running 与派生 idle 的差异
//     是合法窗口而非漂移，核对调用点必须避开它（验收探针在真实写点逐点核对）。
//   - 磁盘重建（markReconstructedStatus 的「崩溃即空闲」）不读本投影：那是恢复规则
//     （进程生死二态），不是事件流推导。

import {
  foldSubagentEvents,
  INITIAL_RECORD_EVENT_FOLD_STATE,
  type SubagentEvent,
  type SubagentEventFoldState,
} from "../persistence/subagent-events.ts";
import type { SubagentExecutionStatus } from "./subagent-types.ts";

/**
 * 事件流 → SubagentExecutionStatus（唯一派生点）。
 *
 * 全量核对传完整事件序列；增量核对传 `initial`（既有 fold 状态）与续读片段。
 * 派生值来源 = fold 的 status 槽位（applySubagentEvent 是唯一写者）。
 */
export function deriveSubagentStatusFromEvents(
  events: readonly SubagentEvent[],
  initial: SubagentEventFoldState = INITIAL_RECORD_EVENT_FOLD_STATE,
): SubagentExecutionStatus {
  return foldSubagentEvents(events, initial).status;
}

/** 一致性核对的目标形状（内存 record 的最小结构子集）。 */
export interface StatusProjectionTarget { // oe-exempt:20261209:framework:最小结构子集——SubagentState 与测试替身共用，避免域内出现第二套 record 类型
  readonly id?: string;
  readonly status: SubagentExecutionStatus;
}

/**
 * 一致性核对结论。
 *
 * `ok === false` 即「报红」：缓存值（record.status）与事件流派生值不一致——不是
 * 静默通过，调用方必须显式处置（断言/上报/拒绝继续）。
 */
export interface StatusProjectionVerdict { // oe-exempt:20261209:framework:结果判别联合契约——checkSubagentStatusProjection 的返回值快照契约（无 implements 声明，结构化传参）
  readonly ok: boolean;
  /** 缓存值（被测 record 的 status）。 */
  readonly actual: SubagentExecutionStatus;
  /** 事件流派生值（投影）。 */
  readonly expected: SubagentExecutionStatus;
  /** 已接受的最后一条事件类型（undefined = 空流/全坏行）。 */
  readonly lastEventType: SubagentEvent["type"] | undefined;
}

/**
 * 核对 record.status 与事件流投影是否一致。
 *
 * 先决条件（见模块头）：只在事件已写入记录的写点调用；claim window
 * （tryEnterRunning / resurrectClosed 尚未落帧）不适用。
 */
export function checkSubagentStatusProjection(
  record: StatusProjectionTarget,
  events: readonly SubagentEvent[],
  initial: SubagentEventFoldState = INITIAL_RECORD_EVENT_FOLD_STATE,
): StatusProjectionVerdict {
  const fold = foldSubagentEvents(events, initial);
  return {
    ok: record.status === fold.status,
    actual: record.status,
    expected: fold.status,
    lastEventType: fold.lastEvent?.type,
  };
}

/**
 * 一致性断言：不一致即抛（报红不是静默通过）。
 *
 * 错误文案给恢复动作：status 是事件流缓存——同一写点同时更新两者，或先重放事件流
 * 再核对。
 */
export function assertStatusProjection(
  record: StatusProjectionTarget,
  events: readonly SubagentEvent[],
  initial: SubagentEventFoldState = INITIAL_RECORD_EVENT_FOLD_STATE,
): void {
  const verdict = checkSubagentStatusProjection(record, events, initial);
  if (verdict.ok) return;
  const target = record.id === undefined ? "" : ` (${record.id})`;
  throw new Error(
    `record status projection mismatch${target}: record.status=${verdict.actual}, ` +
      `events fold=${verdict.expected} (last event=${verdict.lastEventType ?? "<empty>"}). ` +
      `Fix: status is a cache of the record event stream — update status and append the ` +
      `lifecycle frame at the same write point, or replay the event stream before comparing.`,
  );
}
