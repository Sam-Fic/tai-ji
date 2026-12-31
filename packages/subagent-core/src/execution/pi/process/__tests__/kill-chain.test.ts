// kill-chain 单测：SIGTERM+SIGKILL 背靠背杀链 / pid 探针 / abort 编排。
// KillableChild 是结构接口，用 EventEmitter + vi.fn 拼装 fake，零真子进程。

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";

import {
  abortWithFallback,
  killChain,
  killPidChain,
  probePidAlive,
  safeKill,
  type KillableChild,
} from "../kill-chain.ts";

/** KillableChild 的 fake：EventEmitter 承载 exit 事件 + 可控退出态（字段可变供用例编排）。 */
type FakeChild = EventEmitter & {
  exitCode: number | null;
  signalCode: string | null;
  kill: (signal?: NodeJS.Signals | number) => boolean;
};

function fakeChild(overrides: { exitCode?: number | null; signalCode?: string | null } = {}): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.exitCode = overrides.exitCode ?? null;
  child.signalCode = overrides.signalCode ?? null;
  child.kill = vi.fn(() => true);
  return child;
}

describe("killChain", () => {
  it("已自然退出（exitCode 非 null）→ terminated，不发信号", () => {
    const child = fakeChild({ exitCode: 0 });
    expect(killChain(child)).toBe("terminated");
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("已被信号杀死（signalCode 非 null）→ terminated", () => {
    const child = fakeChild({ signalCode: "SIGTERM" });
    expect(killChain(child)).toBe("terminated");
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("存活 → killed：SIGTERM + SIGKILL 背靠背（无升级等待窗）", () => {
    const child = fakeChild();
    expect(killChain(child)).toBe("killed");
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("escalationNote 在场 → 记 warn 后照发杀链（不阻断）", () => {
    const child = fakeChild();
    expect(killChain(child, { escalationNote: "host abort" })).toBe("killed");
    expect(child.kill).toHaveBeenCalledTimes(2);
  });
});

describe("safeKill", () => {
  it("kill 抛错（进程恰在检查与 kill 间自退）→ 幂等吞掉不抛", () => {
    const child = fakeChild();
    child.kill = vi.fn(() => {
      throw new Error("kill ESRCH");
    });
    expect(() => safeKill(child, "SIGTERM")).not.toThrow();
  });

  it("正常路径透传信号", () => {
    const child = fakeChild();
    safeKill(child, "SIGKILL");
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  });
});

describe("probePidAlive", () => {
  const killSpy = vi.spyOn(process, "kill");

  beforeEach(() => {
    killSpy.mockClear();
  });

  afterEach(() => {
    killSpy.mockReset();
  });

  it("探针成功 → true", () => {
    killSpy.mockImplementation(((pid: number, signal?: number) => {
      void pid;
      void signal;
      return true;
    }) as typeof process.kill);
    expect(probePidAlive(123)).toBe(true);
    expect(killSpy).toHaveBeenCalledWith(123, 0);
  });

  it("ESRCH → false（已死）", () => {
    killSpy.mockImplementation(() => {
      const err = new Error("ESRCH") as NodeJS.ErrnoException;
      err.code = "ESRCH";
      throw err;
    });
    expect(probePidAlive(123)).toBe(false);
  });

  it("EPERM / 其他异常 → undefined（不可判定按存活保守处理）", () => {
    killSpy.mockImplementation(() => {
      const err = new Error("EPERM") as NodeJS.ErrnoException;
      err.code = "EPERM";
      throw err;
    });
    expect(probePidAlive(123)).toBeUndefined();
    killSpy.mockImplementation(() => {
      throw new Error("boom");
    });
    expect(probePidAlive(123)).toBeUndefined();
  });
});

describe("killPidChain", () => {
  const killSpy = vi.spyOn(process, "kill");

  beforeEach(() => {
    killSpy.mockClear();
  });

  afterEach(() => {
    killSpy.mockReset();
  });

  it("对 pid 背靠背发 SIGTERM + SIGKILL（只打单 pid）", () => {
    killPidChain(4321);
    expect(killSpy).toHaveBeenCalledWith(4321, "SIGTERM");
    expect(killSpy).toHaveBeenCalledWith(4321, "SIGKILL");
  });

  it("note 在场且进程存活 → warn 留痕后照发；目标死亡（ESRCH 探针）不 warn", () => {
    killSpy.mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
      if (signal === 0) {
        const err = new Error("ESRCH") as NodeJS.ErrnoException;
        err.code = "ESRCH";
        throw err;
      }
      return true;
    }) as typeof process.kill);
    expect(() => killPidChain(9999, { note: "dispose" })).not.toThrow();
    expect(killSpy).toHaveBeenCalledWith(9999, "SIGTERM");
  });

  it("发信号抛错（目标自退）→ 幂等吞掉", () => {
    killSpy.mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
      if (signal !== 0) throw new Error("ESRCH");
      return true;
    }) as typeof process.kill);
    expect(() => killPidChain(1)).not.toThrow();
  });
});

describe("abortWithFallback", () => {
  beforeEach(() => {
    vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
      void pid;
      void signal;
      return true;
    }) as typeof process.kill);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("进程已退出 → 立即 terminated（不挂 promise）", async () => {
    const child = fakeChild({ exitCode: 0 });
    const signal = new AbortController().signal;
    await expect(abortWithFallback(child, signal)).resolves.toBe("terminated");
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("signal 已 aborted → 直接杀链 killed（无原生中断）", async () => {
    const child = fakeChild();
    const ac = new AbortController();
    ac.abort();
    await expect(abortWithFallback(child, ac.signal)).resolves.toBe("killed");
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("abort 边沿触发杀链 + 原生中断先发（成功路径）", async () => {
    const child = fakeChild();
    const ac = new AbortController();
    const nativeInterrupt = vi.fn(async () => {});
    const promise = abortWithFallback(child, ac.signal, nativeInterrupt);
    ac.abort();
    await expect(promise).resolves.toBe("killed");
    expect(nativeInterrupt).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("原生中断抛错（协议错/管道断）→ 落杀链兜底不阻断", async () => {
    const child = fakeChild();
    const ac = new AbortController();
    const nativeInterrupt = vi.fn(async () => {
      throw new Error("pipe broken");
    });
    const promise = abortWithFallback(child, ac.signal, nativeInterrupt);
    ac.abort();
    await expect(promise).resolves.toBe("killed");
  });

  it("进程在 abort 前自然退出 → terminated（事件驱动结算，杀链不发）", async () => {
    const child = fakeChild();
    const ac = new AbortController();
    const promise = abortWithFallback(child, ac.signal);
    child.emit("exit", 0, null);
    await expect(promise).resolves.toBe("terminated");
    expect(child.kill).not.toHaveBeenCalled();
    ac.abort();
  });
});
