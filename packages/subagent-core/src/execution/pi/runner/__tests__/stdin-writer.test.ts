// stdin-writer 单测：rpc 子进程 stdin 命令帧裸写（背压 / EPIPE / 判别式送达）。
// child 用 EventEmitter + fake stdin（write 行为可编程），零真子进程、零真管道。

import { describe, expect, it, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";

import {
  respond,
  sendGetCommandsCommand,
  sendGetStateCommand,
  sendHostBridgeBootstrapCommand,
  sendPromptCommand,
  sendSetModelCommand,
} from "../stdin-writer.ts";

type FakeStdin = {
  write: ReturnType<typeof vi.fn<(chunk: string) => boolean>>;
  destroyed: boolean;
  end: ReturnType<typeof vi.fn<() => void>>;
};

type FakeChild = EventEmitter & {
  pid: number | undefined;
  exitCode: number | null;
  signalCode: string | null;
  stdin: FakeStdin | null;
};

function fakeStdin(writeImpl: (chunk: string) => boolean = () => true): FakeStdin {
  return { write: vi.fn(writeImpl), destroyed: false, end: vi.fn() };
}

function fakeChild(stdin: FakeStdin | null = fakeStdin(), pid: number | undefined = 4242): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = stdin;
  return child;
}

/** FakeChild → ChildProcess（结构子集双断言，与既有测试同款手法）。 */
function toChild(child: FakeChild): ChildProcess {
  return child as unknown as ChildProcess;
}

function writtenLines(child: FakeChild): string[] {
  if (child.stdin === null) return [];
  return child.stdin.write.mock.calls.map((args) => String(args[0]));
}

function parsedLines(child: FakeChild): Array<Record<string, unknown>> {
  return writtenLines(child).map((l) => JSON.parse(l.replace(/\n$/, "")) as Record<string, unknown>);
}

function errWithCode(code: string): Error {
  const err = new Error(`boom ${code}`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("respond", () => {
  it("signal 已 aborted → 不写 stdin", () => {
    const ac = new AbortController();
    ac.abort();
    const child = fakeChild();
    respond(toChild(child), "req-1", { value: "answer" }, ac.signal);
    expect(writtenLines(child)).toHaveLength(0);
  });

  it("ack（fire-and-forget）→ 不写 stdin（SR-5）", () => {
    const child = fakeChild();
    respond(toChild(child), "req-1", { ack: true });
    expect(writtenLines(child)).toHaveLength(0);
  });

  it("value / confirmed / cancelled 三形状各按对应字段写帧", () => {
    const child = fakeChild();
    respond(toChild(child), "r1", { value: "answer" });
    respond(toChild(child), "r2", { confirmed: true });
    respond(toChild(child), "r3", { cancelled: true });
    const frames = parsedLines(child);
    expect(frames).toHaveLength(3);
    expect(frames[0]).toMatchObject({ type: "extension_ui_response", id: "r1", value: "answer" });
    expect(frames[1]).toMatchObject({ type: "extension_ui_response", id: "r2", confirmed: true });
    expect(frames[2]).toMatchObject({ type: "extension_ui_response", id: "r3", cancelled: true });
  });

  it("序列化失败（循环引用 value）→ 出声后降级 cancelled 帧（不崩进程）", () => {
    const child = fakeChild();
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    respond(toChild(child), "r1", { value: cyclic as unknown as string });
    const frames = parsedLines(child);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ type: "extension_ui_response", id: "r1", cancelled: true });
  });
});

describe("sendPromptCommand", () => {
  it("stdin 缺失 / 已销毁 → delivered:false，不登记 requestId（无悬挂计时）", () => {
    const onRequestId = vi.fn();
    const noStdin = fakeChild(null);
    expect(sendPromptCommand(toChild(noStdin), "task", { onRequestId })).toMatchObject({ delivered: false });
    expect(onRequestId).not.toHaveBeenCalled();

    const destroyed = fakeChild(fakeStdin());
    destroyed.stdin!.destroyed = true;
    const result = sendPromptCommand(toChild(destroyed), "task", { onRequestId });
    expect(result.delivered).toBe(false);
    expect(result.reason).toContain("destroyed");
    expect(onRequestId).not.toHaveBeenCalled();
  });

  it("送达成功 → delivered:true；登记先于写入；字节计数含补的换行", () => {
    const child = fakeChild();
    const order: string[] = [];
    const onRequestId = vi.fn((id: string) => order.push(`register:${id}`));
    const onBytesWritten = vi.fn((n: number) => order.push(`bytes:${n}`));
    const result = sendPromptCommand(toChild(child), "hello", { onRequestId, onBytesWritten });
    expect(result.delivered).toBe(true);
    const frames = parsedLines(child);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ type: "prompt", message: "hello", id: result.requestId });
    // 登记先于写入（D3：response 先到竞态消除）
    expect(order[0]).toBe(`register:${result.requestId}`);
    expect(order[1]).toBe(`bytes:${Buffer.byteLength(frames[0] ? JSON.stringify(frames[0]) : "", "utf8") + 1}`);
  });

  it("streamingBehavior 在场 → 帧携带该键（续聊热路径统一投递）", () => {
    const child = fakeChild();
    sendPromptCommand(toChild(child), "next", { streamingBehavior: "steer" });
    expect(parsedLines(child)[0]).toMatchObject({ type: "prompt", streamingBehavior: "steer" });
  });

  it("write 抛 EPIPE → throw 含 EPIPE 关键词（驱动冷恢复路径）", () => {
    const child = fakeChild(fakeStdin(() => {
      throw errWithCode("EPIPE");
    }));
    expect(() => sendPromptCommand(toChild(child), "task")).toThrow(/EPIPE/);
  });
});

describe("sendGetStateCommand / sendGetCommandsCommand / sendHostBridgeBootstrapCommand", () => {
  it("get_state：写帧并返回请求 id（FR-4 RPC 握手）", () => {
    const child = fakeChild();
    const id = sendGetStateCommand(toChild(child));
    expect(parsedLines(child)).toEqual([{ id, type: "get_state" }]);
  });

  it("get_commands：写帧并返回 id（bootstrap 前置校验通道）", () => {
    const child = fakeChild();
    const id = sendGetCommandsCommand(toChild(child));
    expect(parsedLines(child)).toEqual([{ id, type: "get_commands" }]);
  });

  it("host bridge bootstrap：走 prompt 帧携带命令行（票据不入日志）", () => {
    const child = fakeChild();
    const id = sendHostBridgeBootstrapCommand(toChild(child), "/bridge_bootstrap <payload>");
    expect(parsedLines(child)).toEqual([
      { id, type: "prompt", message: "/bridge_bootstrap <payload>" },
    ]);
  });
});

describe("sendSetModelCommand", () => {
  it("送达成功 → delivered:true 携带请求 id；帧形状对齐 pi set_model 成员", () => {
    const child = fakeChild();
    const result = sendSetModelCommand(toChild(child), { provider: "prov", modelId: "m1" });
    expect(result.delivered).toBe(true);
    if (!result.delivered) throw new Error("unreachable");
    expect(parsedLines(child)).toEqual([
      { id: result.requestId, type: "set_model", provider: "prov", modelId: "m1" },
    ]);
  });

  it("backpressure（write 返回 false）→ 照常 delivered:true（warn 不阻塞）", () => {
    const child = fakeChild(fakeStdin(() => false));
    const result = sendSetModelCommand(toChild(child), { provider: "prov", modelId: "m1" });
    expect(result.delivered).toBe(true);
  });

  it("stdin 缺失 / 已销毁 → delivered:false（无活进程形态）", () => {
    expect(sendSetModelCommand(toChild(fakeChild(null)), { provider: "p", modelId: "m" }).delivered).toBe(false);
    const destroyed = fakeChild(fakeStdin());
    destroyed.stdin!.destroyed = true;
    expect(sendSetModelCommand(toChild(destroyed), { provider: "p", modelId: "m" }).delivered).toBe(false);
  });

  it("write 抛 EPIPE → delivered:false 判别式上浮（不 throw 不静默悬挂）", () => {
    const child = fakeChild(fakeStdin(() => {
      throw errWithCode("EPIPE");
    }));
    expect(sendSetModelCommand(toChild(child), { provider: "p", modelId: "m" }).delivered).toBe(false);
  });

  it("write 抛非断管错误 → warn 降级后同判 delivered:false", () => {
    const child = fakeChild(fakeStdin(() => {
      throw errWithCode("EINVAL");
    }));
    expect(sendSetModelCommand(toChild(child), { provider: "p", modelId: "m" }).delivered).toBe(false);
  });
});

describe("writeStdinLine 背压与错误策略（经 sendPromptCommand 观测）", () => {
  it("背压（write 返回 false）→ warn 不阻塞，帧照写", () => {
    const child = fakeChild(fakeStdin(() => false));
    const result = sendPromptCommand(toChild(child), "task");
    expect(result.delivered).toBe(true);
    expect(writtenLines(child)).toHaveLength(1);
    expect(writtenLines(child)[0]?.endsWith("\n")).toBe(true);
  });

  it("非 EPIPE 写错误 → 降级 warn 不崩（prompt 通道）", () => {
    const child = fakeChild(fakeStdin(() => {
      throw errWithCode("ERR_UNKNOWN");
    }));
    // prompt 路径对非 EPIPE 走 warn 降级（静默返回）——与 EPIPE throw 区分
    expect(() => sendPromptCommand(toChild(child), "task")).not.toThrow();
  });
});
