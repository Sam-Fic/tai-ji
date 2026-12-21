// replay-order 单测——历史首次落定序与回放顺序闸（纯 reducer，设计 §6.4）。
//
// 断言面：
// - replaySettleOrder：同一 stepIndex 只出现一次（取首次 step.settled 的 seq）、
//   忽略非 step.settled 事件、空事件 → []、输入乱序也按 seq 归位；
// - createReplayReleaseState / releaseReplayPrefix：按序到达逐个释放、乱序到达
//   缓冲、重复到达幂等、已释放后再到达幂等、不在 order 内（frontier）无操作、
//   全部释放后完成态、状态不可变（入参不被修改）。

import { describe, expect, it } from "vitest";

import type {
  RunCreatedEvent,
  StepSettledEvent,
  StepStartedEvent,
  WorkflowRunEvent,
} from "../domain/events.ts";
import {
  createReplayReleaseState,
  releaseReplayPrefix,
  replaySettleOrder,
} from "../domain/replay-order.ts";

/** step.settled 事件（seq 与 ts 同源递增，ts 只为满足信封形状）。 */
function settled(seq: number, stepIndex: number, attempt = 1): StepSettledEvent {
  return { seq, ts: seq * 10, type: "step.settled", stepIndex, attempt, outcome: "done" };
}

/** step.started 事件（非落定事件，不得进入落定序）。 */
function started(seq: number, stepIndex: number, attempt = 1): StepStartedEvent {
  return {
    seq,
    ts: seq * 10,
    type: "step.started",
    stepIndex,
    kind: "agent",
    attempt,
    name: `step-${stepIndex}`,
    inputHash: "h",
    model: { provider: "p", modelId: "m" },
  };
}

const RUN_CREATED: RunCreatedEvent = {
  seq: 1,
  ts: 10,
  type: "run.created",
  runId: "wf-1",
  mainSessionId: "sess-1",
  owner: { pid: 1 },
  spec: { scriptSource: "", args: {}, workspace: "/ws" },
};

describe("replaySettleOrder", () => {
  it("按首次 step.settled 的 seq 排序（乱序落定）", () => {
    const events: WorkflowRunEvent[] = [
      RUN_CREATED,
      started(2, 0),
      started(3, 1),
      started(4, 2),
      settled(5, 2),
      settled(6, 0),
      settled(7, 1),
    ];
    expect(replaySettleOrder(events)).toEqual([2, 0, 1]);
  });

  it("同一 stepIndex 只出现一次（重复 settle / 新 attempt 不改变首次位置）", () => {
    const events: WorkflowRunEvent[] = [
      started(1, 0, 1),
      settled(2, 0, 1),
      started(3, 1, 1),
      settled(4, 1, 1),
      settled(5, 0, 1),
      started(6, 0, 2),
      settled(7, 0, 2),
    ];
    expect(replaySettleOrder(events)).toEqual([0, 1]);
  });

  it("忽略非 step.settled 事件（run.created / step.started / 其它事件）", () => {
    const events: WorkflowRunEvent[] = [
      RUN_CREATED,
      started(2, 0),
      { seq: 3, ts: 30, type: "model.overridden", model: { provider: "p", modelId: "m2" } },
      { seq: 4, ts: 40, type: "run.interrupted", reason: "user_stop" },
      settled(5, 1),
    ];
    expect(replaySettleOrder(events)).toEqual([1]);
  });

  it("输入乱序也按 seq 归位（取每步最小 seq）", () => {
    const events: WorkflowRunEvent[] = [settled(9, 1), settled(3, 2), settled(5, 1), settled(2, 0)];
    expect(replaySettleOrder(events)).toEqual([0, 2, 1]);
  });

  it("空事件流 → 空序", () => {
    expect(replaySettleOrder([])).toEqual([]);
  });

  it("frontier（只有 step.started 无 settled）不在序内", () => {
    const events: WorkflowRunEvent[] = [started(1, 0), settled(2, 0), started(3, 1)];
    expect(replaySettleOrder(events)).toEqual([0]);
  });
});

describe("releaseReplayPrefix", () => {
  const ORDER_EVENTS: WorkflowRunEvent[] = [
    started(1, 0),
    started(2, 1),
    started(3, 2),
    settled(4, 2),
    settled(5, 0),
    settled(6, 1),
  ];

  it("按序到达：每个到达立刻释放自己", () => {
    let state = createReplayReleaseState(ORDER_EVENTS);
    expect(state).toEqual({ order: [2, 0, 1], cursor: 0, arrived: [] });

    const first = releaseReplayPrefix(state, 2);
    expect(first.released).toEqual([2]);
    expect(first.next).toEqual({ order: [2, 0, 1], cursor: 1, arrived: [] });

    state = first.next;
    const second = releaseReplayPrefix(state, 0);
    expect(second.released).toEqual([0]);
    expect(second.next).toEqual({ order: [2, 0, 1], cursor: 2, arrived: [] });

    const third = releaseReplayPrefix(second.next, 1);
    expect(third.released).toEqual([1]);
    expect(third.next).toEqual({ order: [2, 0, 1], cursor: 3, arrived: [] });
  });

  it("乱序到达：先缓冲，前缀补齐后按历史序连续释放", () => {
    let state = createReplayReleaseState(ORDER_EVENTS);

    const arriveLate = releaseReplayPrefix(state, 0);
    expect(arriveLate.released).toEqual([]);
    expect(arriveLate.next).toEqual({ order: [2, 0, 1], cursor: 0, arrived: [0] });
    state = arriveLate.next;

    const arriveTail = releaseReplayPrefix(state, 1);
    expect(arriveTail.released).toEqual([]);
    expect(arriveTail.next).toEqual({ order: [2, 0, 1], cursor: 0, arrived: [0, 1] });
    state = arriveTail.next;

    const arriveHead = releaseReplayPrefix(state, 2);
    expect(arriveHead.released).toEqual([2, 0, 1]);
    expect(arriveHead.next).toEqual({ order: [2, 0, 1], cursor: 3, arrived: [] });
  });

  it("重复到达幂等：不重复释放、不重复缓冲", () => {
    let state = createReplayReleaseState(ORDER_EVENTS);
    const first = releaseReplayPrefix(state, 0);
    expect(first.next.arrived).toEqual([0]);
    state = first.next;

    const dup = releaseReplayPrefix(state, 0);
    expect(dup.released).toEqual([]);
    expect(dup.next).toBe(state);
    expect(dup.next.arrived).toEqual([0]);
  });

  it("已释放后再到达幂等（不重复释放、游标不动）", () => {
    const state = releaseReplayPrefix(createReplayReleaseState(ORDER_EVENTS), 2).next;
    const again = releaseReplayPrefix(state, 2);
    expect(again.released).toEqual([]);
    expect(again.next).toBe(state);
    expect(again.next.cursor).toBe(1);
  });

  it("不在 order 内（frontier / 未知步）无操作", () => {
    const state = createReplayReleaseState(ORDER_EVENTS);
    const result = releaseReplayPrefix(state, 99);
    expect(result.released).toEqual([]);
    expect(result.next).toBe(state);
  });

  it("完成态：全部释放后再到达任何步都不再释放", () => {
    let state = createReplayReleaseState(ORDER_EVENTS);
    for (const stepIndex of [2, 0, 1]) {
      state = releaseReplayPrefix(state, stepIndex).next;
    }
    expect(state.cursor).toBe(3);
    const afterDone = releaseReplayPrefix(state, 2);
    expect(afterDone.released).toEqual([]);
    expect(afterDone.next).toBe(state);
    const unknown = releaseReplayPrefix(state, 0);
    expect(unknown.released).toEqual([]);
  });

  it("空事件流：任何到达都无操作", () => {
    const state = createReplayReleaseState([]);
    expect(state).toEqual({ order: [], cursor: 0, arrived: [] });
    const result = releaseReplayPrefix(state, 0);
    expect(result.released).toEqual([]);
    expect(result.next).toBe(state);
  });

  it("不可变：入参 state 的 cursor / arrived 不被修改", () => {
    const state = createReplayReleaseState(ORDER_EVENTS);
    const snapshot = structuredClone(state);
    releaseReplayPrefix(state, 0);
    releaseReplayPrefix(state, 2);
    expect(state).toEqual(snapshot);
    expect(state.cursor).toBe(0);
    expect(state.arrived).toEqual([]);
  });
});
