// src/execution/__tests__/record-status-projection.test.ts
//
// [unified-delivery-semantics D2] status 是投影的契约测试（纯函数，无 FS）：
//   - 事件流逐点的派生值（唯一派生点 = RecordEventFoldState.status / applyRecordEvent）；
//   - 正常数据「缓存值 == 派生值」；
//   - 构造不一致 → 一致性检查报红（ok=false / 断言抛错），不是静默通过；
//   - 记账帧不改状态、增量 fold 续接投影、空流 = 出生 running。
//
// 内存 record.status 的直写点核对（真实写点逐点核对）在轻量探针 UDS-D2 覆盖。

import { describe, expect, it } from "vitest";

import {
  assertStatusProjection,
  checkStatusProjection,
  deriveStatusFromEvents,
} from "../domain/record-status-projection.ts";
import { foldRecordEvents, type RecordEvent } from "../persistence/record-events.ts";

function created(seq = 1): RecordEvent {
  return {
    type: "record-created",
    seq,
    ts: 1_780_000_000_000,
    id: "sa-d2",
    agent: "worker",
    task: "project status",
    slug: "worker",
    origin: "tool",
    rootSessionId: "root-d2",
    depth: 0,
    mode: "background",
    startedAt: 1_780_000_000_000,
  };
}

function roundStarted(seq: number, round: number): RecordEvent {
  return { type: "record-round-started", seq, ts: 1_780_000_000_000 + seq, round, epoch: 0 };
}

function roundIdle(seq: number, round: number): RecordEvent {
  return {
    type: "record-round-idle",
    seq,
    ts: 1_780_000_000_000 + seq,
    round,
    stopReason: "completed",
    turns: 1,
    totalTokens: 10,
  };
}

function settled(seq: number): RecordEvent {
  return {
    type: "record-settled",
    seq,
    ts: 1_780_000_000_000 + seq,
    stopReason: "completed",
    endedAt: 1_780_000_000_000 + seq,
    turns: 1,
    totalTokens: 10,
  };
}

function reopened(seq: number): RecordEvent {
  return { type: "record-reopened", seq, ts: 1_780_000_000_000 + seq, epoch: 1, round: 0 };
}

function modelOverride(seq: number): RecordEvent {
  return {
    type: "record-model-override",
    seq,
    ts: 1_780_000_000_000 + seq,
    ref: { provider: "p", modelId: "m" },
    setAt: 1_780_000_000_000 + seq,
  };
}

/** 一轮完整生命周期的帧序列（带 seq 单调）。 */
function lifecycle(): RecordEvent[] {
  return [
    created(1),
    roundStarted(2, 1),
    roundIdle(3, 1),
    roundStarted(4, 2),
    roundIdle(5, 2),
    settled(6),
    reopened(7),
  ];
}

describe("deriveStatusFromEvents：状态承载帧决定投影", () => {
  it("逐点派生：created=running / round-started=running / round-idle=idle / settled=idle / reopened=idle", () => {
    const events = lifecycle();
    const expected = ["running", "running", "idle", "running", "idle", "idle", "idle"];
    for (let i = 0; i < events.length; i += 1) {
      expect(deriveStatusFromEvents(events.slice(0, i + 1))).toBe(expected[i]);
    }
  });

  it("记账帧（record-bound / record-model-override）不改投影", () => {
    const base = [created(1), roundStarted(2, 1)];
    const withAccounting: RecordEvent[] = [
      ...base,
      modelOverride(3),
      {
        type: "record-bound",
        seq: 4,
        ts: 1_780_000_000_004,
        sessionFile: "/tmp/sa-d2.jsonl",
        engine: "pi",
        engineHandle: { sessionRef: {}, poolKey: "shared" },
        epoch: 0,
      },
    ];
    expect(deriveStatusFromEvents(withAccounting)).toBe("running");
  });

  it("空流 = 出生 running（createRecord 同源）；全坏行/残文件形态同语义", () => {
    expect(deriveStatusFromEvents([])).toBe("running");
  });

  it("增量 fold 续接投影：以既有 state 为初值，续读记账帧后仍保持 idle", () => {
    const throughIdle = lifecycle().slice(0, 3);
    const initial = foldRecordEvents(throughIdle);
    expect(initial.status).toBe("idle");
    expect(deriveStatusFromEvents([modelOverride(4)], initial)).toBe("idle");
  });
});

describe("checkStatusProjection / assertStatusProjection：正常相等、不一致报红", () => {
  const throughSecondRoundStarted = lifecycle().slice(0, 4);

  it("正常数据相等（真实写点的缓存值 == 事件流派生值）", () => {
    const idleVerdict = checkStatusProjection({ id: "sa-d2", status: "idle" }, lifecycle().slice(0, 3));
    expect(idleVerdict).toEqual({ ok: true, actual: "idle", expected: "idle", lastEventType: "record-round-idle" });

    const runningVerdict = checkStatusProjection({ status: "running" }, throughSecondRoundStarted);
    expect(runningVerdict.ok).toBe(true);
    expect(runningVerdict.expected).toBe("running");
    expect(runningVerdict.lastEventType).toBe("record-round-started");
  });

  it("构造不一致（events 说 idle、record 说 running）→ 报红，不静默通过", () => {
    const verdict = checkStatusProjection({ id: "sa-d2", status: "running" }, lifecycle().slice(0, 3));
    expect(verdict.ok).toBe(false);
    expect(verdict.actual).toBe("running");
    expect(verdict.expected).toBe("idle");
    expect(verdict.lastEventType).toBe("record-round-idle");
  });

  it("构造反向不一致（events 说 running、record 说 idle）→ 报红", () => {
    const verdict = checkStatusProjection({ id: "sa-d2", status: "idle" }, throughSecondRoundStarted);
    expect(verdict.ok).toBe(false);
    expect(verdict.expected).toBe("running");
  });

  it("空事件流 + record idle → 报红（出生即 running）", () => {
    expect(checkStatusProjection({ status: "idle" }, []).ok).toBe(false);
  });

  it("assertStatusProjection：一致放行，不一致抛错（报红带恢复动作）", () => {
    expect(() => assertStatusProjection({ id: "sa-d2", status: "idle" }, lifecycle().slice(0, 3))).not.toThrow();
    expect(() => assertStatusProjection({ id: "sa-d2", status: "running" }, lifecycle().slice(0, 3))).toThrow(
      /status projection mismatch \(sa-d2\): record\.status=running, events fold=idle.*Fix: status is a cache/,
    );
  });
});
