// ops 单测——deriveOps 的状态 × owner × 归属矩阵与设计 §10 的纯函数级序列对应。
//
// 断言面 = 纯函数对外行为：
// - 终态三项 → 四操作 already_terminal（与 owner / 归属 / resumability 无关）；
// - interrupted → stop=not_interrupted、discard / setModel=allowed、resume 由 resumability 原样转发；
// - running × { alive, dead, unknown, 缺省 } × ownerIsSelf { true, false }：
//   alive 本进程可 stop/discard/setModel 但 resume 恒拒 owner_alive；alive 非本进程全拒
//   owner_alive；dead 四操作可变更（resume 按 resumability）；unknown / 缺省全拒 owner_unknown
//   （ownerIsSelf=true 也不放行 —— fail-closed）；
// - 转发不重新推导：resume 裁决逐字段等于传入 resumability（含 code 单独 / code+reason 两形）；
// - ops 字段相互独立（共享引用会串改）、入参不被修改；
// - 设计 §10 序列的纯函数级对应（stop→stop、discard、跨进程拒绝、terminal 全拒、dead-owner 可续等）。
//
// 不写真实 IO、不写盲等 / 超时（判定是纯函数，无异步面）。

import { describe, expect, it } from "vitest";

import { deriveOps, type DeriveOpsInput } from "../domain/ops.ts";
import type {
  OwnerLiveness,
  ResumabilityResult,
  RunOpDecision,
  RunOps,
  RunStatus,
} from "../domain/types.ts";
import type { WorkflowOpErrorCode, WorkflowOpErrorReason } from "../application/errors.ts";

const allow = (): RunOpDecision => ({ allowed: true });
const deny = (code: WorkflowOpErrorCode, reason?: WorkflowOpErrorReason): RunOpDecision =>
  reason === undefined ? { allowed: false, code } : { allowed: false, code, reason };

const RESUMABLE: ResumabilityResult = { resumable: true };
const NO_REPLAY: ResumabilityResult = { resumable: false, code: "replay_unavailable" };
const FRONTIER_ACTIVE: ResumabilityResult = { resumable: false, code: "run_already_running", reason: "frontier_active" };
const NO_MODEL: ResumabilityResult = { resumable: false, code: "model_unavailable" };

const TERMINAL: readonly RunStatus[] = ["completed", "failed", "cancelled"];
const LIVENESS_CASES: ReadonlyArray<[string, OwnerLiveness | undefined]> = [
  ["alive", "alive"],
  ["dead", "dead"],
  ["unknown", "unknown"],
  ["缺省", undefined],
];
const RESUMABILITY_CASES: ReadonlyArray<[string, ResumabilityResult]> = [
  ["resumable", RESUMABLE],
  ["replay_unavailable", NO_REPLAY],
  ["frontier_active", FRONTIER_ACTIVE],
  ["model_unavailable", NO_MODEL],
];

const input = (over: Partial<DeriveOpsInput> & Pick<DeriveOpsInput, "status">): DeriveOpsInput => ({
  ownerIsSelf: false,
  resumability: RESUMABLE,
  ...over,
});

describe("终态（completed / failed / cancelled）", () => {
  it("四种 owner / 归属 / resumability 组合下四操作全拒 already_terminal（无 reason）", () => {
    const expected: RunOps = {
      stop: deny("already_terminal"),
      discard: deny("already_terminal"),
      resume: deny("already_terminal"),
      setModel: deny("already_terminal"),
    };
    for (const status of TERMINAL) {
      for (const [, liveness] of LIVENESS_CASES) {
        for (const ownerIsSelf of [true, false]) {
          for (const [, resumability] of RESUMABILITY_CASES) {
            const label = `${status} / liveness=${liveness} / self=${ownerIsSelf}`;
            expect(deriveOps(input({ status, ownerLiveness: liveness, ownerIsSelf, resumability })), label).toStrictEqual(
              expected,
            );
          }
        }
      }
    }
  });
});

describe("interrupted", () => {
  it("stop=not_interrupted（无 reason）、discard / setModel=allowed，与 owner 事实无关", () => {
    for (const [, liveness] of LIVENESS_CASES) {
      for (const ownerIsSelf of [true, false]) {
        const ops = deriveOps(input({ status: "interrupted", ownerLiveness: liveness, ownerIsSelf }));
        expect(ops.stop).toStrictEqual(deny("not_interrupted"));
        expect(ops.discard).toStrictEqual(allow());
        expect(ops.setModel).toStrictEqual(allow());
      }
    }
  });

  it.each<[string, ResumabilityResult, RunOpDecision]>([
    ["resumable → allowed", RESUMABLE, allow()],
    ["replay_unavailable 原样转发", NO_REPLAY, deny("replay_unavailable")],
    ["frontier_active 原样转发（带 reason）", FRONTIER_ACTIVE, deny("run_already_running", "frontier_active")],
    ["model_unavailable 原样转发", NO_MODEL, deny("model_unavailable")],
  ])("resume 转发 resumability：%s", (_label, resumability, expected) => {
    expect(deriveOps(input({ status: "interrupted", resumability })).resume).toStrictEqual(expected);
  });

  it("resume 转发逐字段等值（不换码、不补 reason）", () => {
    const resumability: ResumabilityResult = { resumable: false, code: "replay_unavailable" };
    const ops = deriveOps(input({ status: "interrupted", resumability }));
    expect(ops.resume).toStrictEqual({ allowed: false, code: "replay_unavailable" });
    expect(Object.keys(ops.resume)).toEqual(["allowed", "code"]);
  });
});

describe("running × owner 活性 × ownerIsSelf", () => {
  const runningCases: ReadonlyArray<[string, OwnerLiveness | undefined, boolean, RunOps]> = [
    // alive + 本进程：可 stop / discard / setModel；resume 恒拒（运行中不可 resume，本进程也一样）。
    [
      "alive + ownerIsSelf=true",
      "alive",
      true,
      {
        stop: allow(),
        discard: allow(),
        resume: deny("run_already_running", "owner_alive"),
        setModel: allow(),
      },
    ],
    // alive + 非本进程：四项全拒 owner_alive。
    [
      "alive + ownerIsSelf=false",
      "alive",
      false,
      {
        stop: deny("run_already_running", "owner_alive"),
        discard: deny("run_already_running", "owner_alive"),
        resume: deny("run_already_running", "owner_alive"),
        setModel: deny("run_already_running", "owner_alive"),
      },
    ],
    // dead：调用方事务内先收编；四操作可变更（resume 按 resumability，此处给 resumable）。
    [
      "dead + ownerIsSelf=true",
      "dead",
      true,
      { stop: allow(), discard: allow(), resume: allow(), setModel: allow() },
    ],
    [
      "dead + ownerIsSelf=false",
      "dead",
      false,
      { stop: allow(), discard: allow(), resume: allow(), setModel: allow() },
    ],
    // unknown / 缺省：fail-closed，四项全拒 owner_unknown（ownerIsSelf=true 也不放行）。
    [
      "unknown + ownerIsSelf=true",
      "unknown",
      true,
      {
        stop: deny("run_already_running", "owner_unknown"),
        discard: deny("run_already_running", "owner_unknown"),
        resume: deny("run_already_running", "owner_unknown"),
        setModel: deny("run_already_running", "owner_unknown"),
      },
    ],
    [
      "unknown + ownerIsSelf=false",
      "unknown",
      false,
      {
        stop: deny("run_already_running", "owner_unknown"),
        discard: deny("run_already_running", "owner_unknown"),
        resume: deny("run_already_running", "owner_unknown"),
        setModel: deny("run_already_running", "owner_unknown"),
      },
    ],
    [
      "ownerLiveness 缺省 + ownerIsSelf=true",
      undefined,
      true,
      {
        stop: deny("run_already_running", "owner_unknown"),
        discard: deny("run_already_running", "owner_unknown"),
        resume: deny("run_already_running", "owner_unknown"),
        setModel: deny("run_already_running", "owner_unknown"),
      },
    ],
    [
      "ownerLiveness 缺省 + ownerIsSelf=false",
      undefined,
      false,
      {
        stop: deny("run_already_running", "owner_unknown"),
        discard: deny("run_already_running", "owner_unknown"),
        resume: deny("run_already_running", "owner_unknown"),
        setModel: deny("run_already_running", "owner_unknown"),
      },
    ],
  ];

  it.each(runningCases)("running + %s → 四操作裁决", (_label, ownerLiveness, ownerIsSelf, expected) => {
    expect(deriveOps(input({ status: "running", ownerLiveness, ownerIsSelf }))).toStrictEqual(expected);
  });

  it("running + alive：resume 恒拒 owner_alive（无论传入 resumability 为何值）", () => {
    for (const ownerIsSelf of [true, false]) {
      for (const [, resumability] of RESUMABILITY_CASES) {
        expect(
          deriveOps(input({ status: "running", ownerLiveness: "alive", ownerIsSelf, resumability })).resume,
        ).toStrictEqual(deny("run_already_running", "owner_alive"));
      }
    }
  });

  it("running + dead：resume 按 resumability 转发（各失败码 / 原因原样）", () => {
    for (const ownerIsSelf of [true, false]) {
      expect(
        deriveOps(input({ status: "running", ownerLiveness: "dead", ownerIsSelf, resumability: RESUMABLE })).resume,
      ).toStrictEqual(allow());
      expect(
        deriveOps(input({ status: "running", ownerLiveness: "dead", ownerIsSelf, resumability: NO_REPLAY })).resume,
      ).toStrictEqual(deny("replay_unavailable"));
      expect(
        deriveOps(input({ status: "running", ownerLiveness: "dead", ownerIsSelf, resumability: FRONTIER_ACTIVE })).resume,
      ).toStrictEqual(deny("run_already_running", "frontier_active"));
      expect(
        deriveOps(input({ status: "running", ownerLiveness: "dead", ownerIsSelf, resumability: NO_MODEL })).resume,
      ).toStrictEqual(deny("model_unavailable"));
    }
  });

  it("running + unknown / 缺省：resumability 不影响（全拒 owner_unknown）", () => {
    for (const [, liveness] of [
      ["unknown", "unknown"],
      ["缺省", undefined],
    ] as ReadonlyArray<[string, OwnerLiveness | undefined]>) {
      for (const [, resumability] of RESUMABILITY_CASES) {
        const ops = deriveOps(input({ status: "running", ownerLiveness: liveness, ownerIsSelf: true, resumability }));
        expect(ops).toStrictEqual({
          stop: deny("run_already_running", "owner_unknown"),
          discard: deny("run_already_running", "owner_unknown"),
          resume: deny("run_already_running", "owner_unknown"),
          setModel: deny("run_already_running", "owner_unknown"),
        });
      }
    }
  });
});

describe("裁决对象独立性与入参不变", () => {
  it("四项裁决互不共享引用（改写一项不串改其他项）", () => {
    const ops = deriveOps(input({ status: "running", ownerLiveness: "alive", ownerIsSelf: true }));
    ops.stop.allowed = false;
    ops.stop.code = "lock_held";
    expect(ops.discard).toStrictEqual(allow());
    expect(ops.setModel).toStrictEqual(allow());
  });

  it("不修改入参（同一输入多次调用结果恒等）", () => {
    const args = input({ status: "interrupted", ownerLiveness: "dead", ownerIsSelf: true, resumability: NO_MODEL });
    const snapshot = { ...args };
    const first = deriveOps(args);
    const second = deriveOps(args);
    expect(first).toStrictEqual(second);
    expect(args).toStrictEqual(snapshot);
  });
});

// ── 设计 §10 操作顺序关键序列（纯函数级对应） ────────────────────────────────
// 状态推进（start 的 run.created / run.interrupted / run.resumed）归 G2-1 apply，此处只验证
// 「给定该时刻的状态与事实，ops 裁决与 §10 的期望一致」。

describe("设计 §10 序列对应（纯函数级）", () => {
  it("start → stop：running（本进程存活）stop 允许", () => {
    expect(deriveOps(input({ status: "running", ownerLiveness: "alive", ownerIsSelf: true })).stop).toStrictEqual(
      allow(),
    );
  });

  it("start → stop → stop：第二次 not_interrupted（interrupted 不允许 stop）", () => {
    expect(deriveOps(input({ status: "interrupted" })).stop).toStrictEqual(deny("not_interrupted"));
  });

  it("start → stop → discard：interrupted 上 discard 允许", () => {
    expect(deriveOps(input({ status: "interrupted" })).discard).toStrictEqual(allow());
  });

  it("start → discard（running）：本进程 running 上 discard 允许", () => {
    expect(
      deriveOps(input({ status: "running", ownerLiveness: "alive", ownerIsSelf: true })).discard,
    ).toStrictEqual(allow());
  });

  it("start → stop → resume：interrupted 且可续 → resume 允许", () => {
    expect(deriveOps(input({ status: "interrupted", resumability: RESUMABLE })).resume).toStrictEqual(allow());
  });

  it("start → stop → resume → resume：第二次 run_already_running(owner_alive)", () => {
    // 第一次 resume 后 status=running 且 owner=本进程（alive）。
    const ops = deriveOps(input({ status: "running", ownerLiveness: "alive", ownerIsSelf: true }));
    expect(ops.resume).toStrictEqual(deny("run_already_running", "owner_alive"));
  });

  it("running 中 resume → run_already_running(owner_alive)（本进程 / 跨进程一致）", () => {
    for (const ownerIsSelf of [true, false]) {
      expect(
        deriveOps(input({ status: "running", ownerLiveness: "alive", ownerIsSelf })).resume,
      ).toStrictEqual(deny("run_already_running", "owner_alive"));
    }
  });

  it("跨进程对 running（owner 活）发 discard / setModel / stop → run_already_running(owner_alive)", () => {
    const ops = deriveOps(input({ status: "running", ownerLiveness: "alive", ownerIsSelf: false }));
    expect(ops.stop).toStrictEqual(deny("run_already_running", "owner_alive"));
    expect(ops.discard).toStrictEqual(deny("run_already_running", "owner_alive"));
    expect(ops.setModel).toStrictEqual(deny("run_already_running", "owner_alive"));
  });

  it("stop 后 setModel（interrupted 上 setModel 合法；模型不可用只影响 resume）", () => {
    const ops = deriveOps(input({ status: "interrupted", resumability: { resumable: false, code: "model_unavailable" } }));
    expect(ops.setModel).toStrictEqual(allow());
    expect(ops.resume).toStrictEqual(deny("model_unavailable"));
  });

  it("terminal → stop / discard / resume / setModel 全为 already_terminal", () => {
    for (const status of TERMINAL) {
      const ops = deriveOps(input({ status, ownerLiveness: "dead", ownerIsSelf: true, resumability: RESUMABLE }));
      expect(ops).toStrictEqual({
        stop: deny("already_terminal"),
        discard: deny("already_terminal"),
        resume: deny("already_terminal"),
        setModel: deny("already_terminal"),
      });
    }
  });

  it("崩溃后（磁盘 running + owner dead）→ 四操作均可变更；resume 按可续判定", () => {
    const ops = deriveOps(input({ status: "running", ownerLiveness: "dead", ownerIsSelf: false, resumability: RESUMABLE }));
    expect(ops).toStrictEqual({ stop: allow(), discard: allow(), resume: allow(), setModel: allow() });
  });

  it("崩溃后 owner 活性 unknown → 任何变更 op 为 run_already_running(owner_unknown)", () => {
    const ops = deriveOps(input({ status: "running", ownerLiveness: "unknown", ownerIsSelf: true, resumability: RESUMABLE }));
    expect(ops).toStrictEqual({
      stop: deny("run_already_running", "owner_unknown"),
      discard: deny("run_already_running", "owner_unknown"),
      resume: deny("run_already_running", "owner_unknown"),
      setModel: deny("run_already_running", "owner_unknown"),
    });
  });

  it.each<[string, ResumabilityResult, RunOpDecision]>([
    ["frontier 未释放", FRONTIER_ACTIVE, deny("run_already_running", "frontier_active")],
    ["回放依据缺失", NO_REPLAY, deny("replay_unavailable")],
    ["模型不可用", NO_MODEL, deny("model_unavailable")],
  ])("resume 被拒（%s）时：仅 resume 拒，状态不变下 stop / discard / setModel 仍合法", (_label, resumability, expectedResume) => {
    const ops = deriveOps(input({ status: "interrupted", resumability }));
    expect(ops.resume).toStrictEqual(expectedResume);
    expect(ops.stop).toStrictEqual(deny("not_interrupted"));
    expect(ops.discard).toStrictEqual(allow());
    expect(ops.setModel).toStrictEqual(allow());
  });
});
