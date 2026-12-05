// src/execution/notify/__tests__/notify-host-pending-payload.test.ts
//
// NotifyHost pending 登记载荷装配的默认档守护（R2 arch F1 行为锁）：出生登记与复活
// 登记的 pending:register 载荷形状——复活申报键 = 协议单源常量 PENDING_REVIVE_EPOCH_KEY
//（漏传 = 差集静默回落全局抵消语义，事故级静默退化通道，故载荷形状须有断言锁）；
// collectRootId = record.parentRunId 的归并约定只在本装配点。
//
// 替身形态：PiLike 直构 mock（events.emit 捕获），零 pi 依赖零落盘。

import { describe, expect, it, vi } from "vitest";
import { PENDING_REVIVE_EPOCH_KEY } from "@zhushanwen/extension-protocol";

import { createNotifyHost, type PiLike } from "../notify-host.ts";
import { createRecord } from "../../persistence/execution-record.ts";
import type { ExecutionRecord } from "../../domain/record-model.ts";

function makePi(): { pi: PiLike; emitted: Array<{ channel: string; data: unknown }> } {
  const emitted: Array<{ channel: string; data: unknown }> = [];
  const pi: PiLike = {
    appendEntry: vi.fn(),
    events: {
      emit: vi.fn((channel: string, data: unknown) => {
        emitted.push({ channel, data });
      }),
    },
    sendMessage: vi.fn(),
  };
  return { pi, emitted };
}

function makeRecord(overrides: Partial<ExecutionRecord> = {}): ExecutionRecord {
  return {
    ...createRecord("sa-payload", {
      agent: "general-purpose",
      mode: "background",
      task: "t",
      slug: "payload",
      startedAt: 0,
    }),
    ...overrides,
  };
}

describe("NotifyHost pending 登记载荷装配（默认档守护）", () => {
  it("出生登记：pending:register 载荷无复活申报键（首登形态不含 reviveEpoch）", () => {
    const { pi, emitted } = makePi();
    const host = createNotifyHost({ getPi: () => pi, getIsIdle: () => undefined });

    host.emitPendingRegister("sa-new", "worker", "run-1");

    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.channel).toBe("pending:register");
    expect(emitted[0]!.data).toMatchObject({ id: "sa-new", type: "subagent", collectRootId: "run-1" });
    expect(PENDING_REVIVE_EPOCH_KEY in (emitted[0]!.data as object)).toBe(false);
  });

  it("复活登记：单条事件携带 reviveEpoch: true 申报 + collectRootId = parentRunId（归并约定单点）", () => {
    const { pi, emitted } = makePi();
    const host = createNotifyHost({ getPi: () => pi, getIsIdle: () => undefined });

    host.emitPendingReviveRegister(makeRecord({ parentRunId: "run-2" }));

    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.channel).toBe("pending:register");
    // 申报必须在登记事件自身上（世代判据按「该 id 第 n 条 register」计数，
    // 拆两条会被 listener 的重复注册门吞掉）
    expect(emitted[0]!.data).toMatchObject({
      id: expect.stringMatching(/^sa-payload/),
      type: "subagent",
      collectRootId: "run-2",
      [PENDING_REVIVE_EPOCH_KEY]: true,
    });
  });

  it("复活登记：无 parentRunId 的 record 不带 collectRootId（直落形态载荷最小化）", () => {
    const { pi, emitted } = makePi();
    const host = createNotifyHost({ getPi: () => pi, getIsIdle: () => undefined });

    host.emitPendingReviveRegister(makeRecord());

    const data = emitted[0]!.data as Record<string, unknown>;
    expect("collectRootId" in data).toBe(false);
    expect(data[PENDING_REVIVE_EPOCH_KEY]).toBe(true);
  });

  it("pi 缺席（session null 窗口）→ 静默跳过不抛错（best-effort 通道）", () => {
    const host = createNotifyHost({ getPi: () => null, getIsIdle: () => undefined });
    expect(() => host.emitPendingReviveRegister(makeRecord())).not.toThrow();
    expect(() => host.emitPendingRegister("sa-x")).not.toThrow();
  });
});
