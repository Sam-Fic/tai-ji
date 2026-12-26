// src/__tests__/active-children.test.ts
//
// 同被测对象合并产物（active-children 注册表两簇，2026-12 growth-gate 并簇）：
//
// ① dispose 全量收割的三分类记账测试（kill-chain-architecture §3.4）：已退注销 →
// finished；SIGKILL 投递成功 → killed；杀链失败（进程仍活）→ leaked（pid/reason
// 如实上报，计数不虚高）。fake child 注入 kill 行为（KillableChild 结构子集），
// 探针路径经 vi.spyOn(process, 'kill') 桩。
//
// ② [subagent-message-steer] steerActiveChild 接线单元：定位活跃子进程（active-children
// 同键空间——runId = record.id）→ prompt 命令（streamingBehavior:'steer'）写入 stdin →
// 写入级事实应答。覆盖：
//   - 无活跃子进程 / 已退出 / stdin 已毁 → delivered:false（宿主按承诺留守处置）；
//   - 活跃子进程 → delivered:true + 帧含 streamingBehavior:'steer'；
//   - EPIPE 写入失败 → delivered:false（不向上炸——宿主 onMessage 链路不中断）。
//   （服务器分发位 capabilities.steer 非 native 的结构化错误帧见 pi-engine-bundle.test.ts）

import { describe, expect, it, vi } from "vitest";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";

import { killAllActiveChildren, registerActiveChild, unregisterActiveChild } from "../active-children.ts";
import { steerActiveChild } from "../control-responses.ts";

function fakeChild(opts: { exited?: boolean; killImpl?: () => boolean } = {}): ChildProcess {
  const emitter = new EventEmitter();
  return {
    pid: 7777,
    exitCode: opts.exited === true ? 0 : null,
    signalCode: null,
    kill: opts.killImpl ?? (() => true),
    on: emitter.on.bind(emitter),
    once: emitter.once.bind(emitter),
  } as unknown as ChildProcess;
}

function epermError(): Error {
  return Object.assign(new Error("kill EPERM"), { code: "EPERM" });
}

describe("killAllActiveChildren 三分类记账", () => {
  it("已退 → finished；SIGKILL 投递成功 → killed；EPERM → leaked（pid/reason）", async () => {
    registerActiveChild("rec-exited", fakeChild({ exited: true }));
    registerActiveChild("rec-killed", fakeChild());
    registerActiveChild(
      "rec-leaked",
      fakeChild({
        killImpl: () => {
          throw epermError();
        },
      }),
    );

    const tally = await killAllActiveChildren();

    expect(tally.killed).toEqual(["rec-killed"]);
    expect(tally.finished).toEqual(["rec-exited"]);
    expect(tally.leaked).toEqual([{ subagentId: "rec-leaked", pid: 7777, reason: "permission-denied" }]);
  });

  it("kill 返回 false + 探针复核确证已死（ESRCH）→ already-dead 落 finished 分类（等价成功）", async () => {
    const probe = vi.spyOn(process, "kill").mockImplementation((() => {
      const err = new Error("probe ESRCH") as NodeJS.ErrnoException;
      err.code = "ESRCH";
      throw err;
    }) as typeof process.kill);
    try {
      registerActiveChild("rec-dead", fakeChild({ killImpl: () => false }));
      const tally = await killAllActiveChildren();
      expect(tally.finished).toEqual(["rec-dead"]);
      expect(tally.killed).toEqual([]);
      expect(tally.leaked).toEqual([]);
    } finally {
      probe.mockRestore();
    }
  });

  it("kill 返回 false + 探针存活 → leaked（undetermined 保守按存活）", async () => {
    // 探针桩不抛 = process.kill(pid, 0) 成功 = 存活（true）
    const probe = vi
      .spyOn(process, "kill")
      .mockImplementation((() => true) as unknown as typeof process.kill);
    try {
      registerActiveChild("rec-undet", fakeChild({ killImpl: () => false }));
      const tally = await killAllActiveChildren();
      expect(tally.leaked).toEqual([{ subagentId: "rec-undet", pid: 7777, reason: "undetermined" }]);
    } finally {
      probe.mockRestore();
    }
  });

  it("单条泄漏不阻断：后续条目照常处理（关停路径逐条 best-effort）", async () => {
    registerActiveChild(
      "rec-leak-first",
      fakeChild({
        killImpl: () => {
          throw epermError();
        },
      }),
    );
    registerActiveChild("rec-killed-after", fakeChild());

    const tally = await killAllActiveChildren();
    expect(tally.leaked.map((l) => l.subagentId)).toEqual(["rec-leak-first"]);
    expect(tally.killed).toEqual(["rec-killed-after"]);
  });
});

class FakeChild extends EventEmitter {
  stdin: { write: (chunk: string) => boolean; destroyed: boolean } | null;
  pid: number | undefined = 4242;
  exitCode: number | null = null;
  signalCode: string | null = null;
  /** stdin 收到的全部帧（记录式）。 */
  readonly written: string[] = [];

  constructor(opts: { stdinDestroyed?: boolean; epipe?: boolean } = {}) {
    super();
    this.stdin = {
      destroyed: opts.stdinDestroyed === true,
      write: (chunk: string): boolean => {
        if (opts.epipe === true) {
          throw Object.assign(new Error("write EPIPE: broken"), { code: "EPIPE" });
        }
        this.written.push(chunk);
        return true;
      },
    };
  }
}

function withActiveChild<T>(runId: string, child: ChildProcess, fn: () => T): T {
  registerActiveChild(runId, child);
  try {
    return fn();
  } finally {
    unregisterActiveChild(runId, child);
  }
}

describe("steerActiveChild — 写入级事实应答", () => {
  it("无活跃子进程 → delivered:false（承诺留守形态，非错误）", () => {
    const res = steerActiveChild("rec-never-registered", "hello");
    expect(res.delivered).toBe(false);
    expect(res.reason).toMatch(/no active child/);
  });

  it("活跃子进程 → delivered:true，帧含 message 与 streamingBehavior:'steer'", () => {
    const child = new FakeChild();
    withActiveChild("rec-steer", child as unknown as ChildProcess, () => {
      const res = steerActiveChild("rec-steer", "change angle please");
      expect(res.delivered).toBe(true);
      expect(res.requestId).not.toBe("");
      expect(child.written).toHaveLength(1);
      const frame = JSON.parse(child.written[0]!) as { type: string; message: string; streamingBehavior?: string };
      expect(frame.type).toBe("prompt");
      expect(frame.message).toBe("change angle please");
      expect(frame.streamingBehavior).toBe("steer");
    });
  });

  it("定位时已退出（exitCode 已置）→ delivered:false（定位窗口退出）", () => {
    const child = new FakeChild();
    child.exitCode = 0;
    withActiveChild("rec-exited", child as unknown as ChildProcess, () => {
      const res = steerActiveChild("rec-exited", "hello");
      expect(res.delivered).toBe(false);
    });
  });

  it("stdin 已毁 → delivered:false（写入窗口退出，投递判别式）", () => {
    const child = new FakeChild({ stdinDestroyed: true });
    withActiveChild("rec-stdin-dead", child as unknown as ChildProcess, () => {
      const res = steerActiveChild("rec-stdin-dead", "hello");
      expect(res.delivered).toBe(false);
      expect(child.written).toHaveLength(0);
    });
  });

  it("EPIPE 写入失败 → delivered:false（吞错降级，不向上炸）", () => {
    const child = new FakeChild({ epipe: true });
    withActiveChild("rec-epipe", child as unknown as ChildProcess, () => {
      const res = steerActiveChild("rec-epipe", "hello");
      expect(res.delivered).toBe(false);
      expect(res.reason).toMatch(/stdin write failed/);
    });
  });
});
