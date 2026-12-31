/** trellis-case:case-r3-03 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));

import { SubagentStore } from "../persistence/subagent-store.ts";
import { createSubagentState } from "../persistence/subagent-execution.ts";
import type { SubagentState } from "../domain/subagent-model.ts";

function makeRecord(id: string, over: Partial<SubagentState> = {}): SubagentState {
  const base = createSubagentState(id, {
    agent: "worker",
    model: "m",
    task: "t",
    slug: "test",
    startedAt: 1000,
    mainSessionId: "sess-current",
    controller: new AbortController(),
  });
  return { ...base, ...over };
}

let dir: string;
let store: SubagentStore;

beforeEach(async () => {
  vi.clearAllMocks();
  dir = mkdtempSync(join(tmpdir(), "r3-cas-"));
  store = new SubagentStore(() => dir);
  const rec = makeRecord("r1");
  await store.register(rec);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe("case-r3-03: reopen generation/turn 写点 CAS", () => {
  it("① reopen 后（reopenGeneration+1、turn=0）携旧 generation 的 settle/start 被拒（零变化）", () => {
    const rec = store.getMutable("r1")!;
    // 先走一回合：running → idle, turnIndex=1
    expect(store.startTurn("r1")).toBe(true);
    expect(store.settleTurn("r1", { kind: "success", content: "first" })).toBe(true);
    expect(rec.turnIndex).toBe(1);
    // reopen：新 generation、turn 归零
    rec.reopenGeneration = 1;
    rec.turnIndex = 0;
    rec.status = "idle";
    const beforeResult = rec.result;

    // 旧 generation 的 settle 被拒
    const staleSettle = store.settleTurn(
      "r1",
      { kind: "success", content: "stale" },
      { expect: { reopenGeneration: 0, turn: 1 } },
    );
    expect(staleSettle).toBe(false);
    expect(rec.status).toBe("idle");
    expect(rec.turnIndex).toBe(0);
    expect(rec.result).toBe(beforeResult);

    // 旧 generation 的 start 被拒
    const staleStart = store.startTurn("r1", { expect: { reopenGeneration: 0, turn: 0 } });
    expect(staleStart).toBe(false);
    expect(rec.status).toBe("idle");
    expect(rec.turnIndex).toBe(0);
  });

  it("② 旧 turn 的结算被拒、当前 turn 的结算通过", () => {
    const rec = store.getMutable("r1")!;
    rec.reopenGeneration = 1;
    rec.turnIndex = 0;
    expect(store.startTurn("r1", { expect: { reopenGeneration: 1, turn: 0 } })).toBe(true);
    expect(rec.status).toBe("running");
    // 当前 turn=0 通过
    expect(
      store.settleTurn("r1", { kind: "success", content: "ok-0" }, { expect: { reopenGeneration: 1, turn: 0 } }),
    ).toBe(true);
    expect(rec.status).toBe("idle");
    expect(rec.turnIndex).toBe(1);
    expect(rec.result).toBe("ok-0");
    // 下一回合 turn=1：携旧 turn=0 的结算被拒
    expect(store.startTurn("r1", { expect: { reopenGeneration: 1, turn: 1 } })).toBe(true);
    expect(
      store.settleTurn("r1", { kind: "success", content: "stale-0" }, { expect: { reopenGeneration: 1, turn: 0 } }),
    ).toBe(false);
    expect(rec.status).toBe("running");
    expect(rec.turnIndex).toBe(1);
    expect(
      store.settleTurn("r1", { kind: "success", content: "ok-1" }, { expect: { reopenGeneration: 1, turn: 1 } }),
    ).toBe(true);
    expect(rec.turnIndex).toBe(2);
  });

  it("③ 不传 expect 的调用保持现行行为（回归）", () => {
    const rec = store.getMutable("r1")!;
    rec.reopenGeneration = 5;
    rec.turnIndex = 3;
    expect(store.startTurn("r1")).toBe(true);
    expect(rec.status).toBe("running");
    expect(store.settleTurn("r1", { kind: "success", content: "legacy" })).toBe(true);
    expect(rec.status).toBe("idle");
    expect(rec.turnIndex).toBe(4);
  });

  it("④ settleSession('interrupted') 不受世代限制（用户 cancel 仍可收终）", () => {
    const rec = store.getMutable("r1")!;
    rec.reopenGeneration = 2;
    rec.turnIndex = 0;
    rec.status = "running";
    expect(store.settleSession(rec, "interrupted")).toBe(true);
    expect(rec.status).toBe("idle");
  });

  it("endedAt 已冻结 + 陈旧 expect → 仍走既有 throw（throw 语义先于门判定）", () => {
    const rec = store.getMutable("r1")!;
    rec.reopenGeneration = 1;
    rec.turnIndex = 0;
    rec.endedAt = 12345;
    expect(() => store.startTurn("r1", { expect: { reopenGeneration: 0, turn: 0 } })).toThrow(/terminal bookkeeping already frozen/);
    expect(() => store.settleTurn("r1", { kind: "success", content: "x" }, { expect: { reopenGeneration: 0, turn: 0 } })).toThrow(
      /terminal bookkeeping already frozen/,
    );
  });

  it("⑤ 陈旧拒绝留 warn 日志（不抛错，与既有 CAS 拒绝同形）", () => {
    const rec = store.getMutable("r1")!;
    rec.reopenGeneration = 1;
    rec.turnIndex = 0;
    rec.status = "running";
    expect(() =>
      store.settleTurn("r1", { kind: "success", content: "x" }, { expect: { reopenGeneration: 0, turn: 0 } }),
    ).not.toThrow();
    expect(loggerMock.warn).toHaveBeenCalled();
    expect(
      String((loggerMock.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls.at(-1)?.[0]),
    ).toContain("CAS rejected");
  });
});
