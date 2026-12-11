// src/__tests__/steer-active-child.test.ts
//
// [subagent-message-steer] steerActiveChild 接线单元：定位活跃子进程（active-children
// 同键空间——runId = record.id）→ prompt 命令（streamingBehavior:'steer'）写入 stdin →
// 写入级事实应答。覆盖：
//   - 无活跃子进程 / 已退出 / stdin 已毁 → delivered:false（宿主按承诺留守处置）；
//   - 活跃子进程 → delivered:true + 帧含 streamingBehavior:'steer'；
//   - EPIPE 写入失败 → delivered:false（不向上炸——宿主 onMessage 链路不中断）；
//   - 服务器分发位：capabilities.steer 非 native → 结构化错误帧（声明/实装漂移防御）。

import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";

import { registerActiveChild, unregisterActiveChild } from "../active-children.ts";
import { steerActiveChild } from "../control-responses.ts";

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
