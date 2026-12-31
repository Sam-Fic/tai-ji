// ui-request-queue 单测：extension_ui_request 的 FIFO 串行队列 + 转发处理。
// child 用 EventEmitter + fake stdin（回写帧捕获），handler 全内存 fake。

import { describe, expect, it, vi, beforeEach } from "vitest";
import type { ChildProcess } from "node:child_process";

import { createUiRequestQueue, type UiRequestQueueDeps } from "../ui-request-queue.ts";
import { makeFakeChild, writtenFrames, type FakeChild } from "./fake-child.ts";
import type { UiRequest, UiRequestHandler, UiResponse } from "../../../ui/ui-types.ts";
import type { ExtensionUiRequest } from "../spawn-event-adapter.ts";

const fakeChild = (pid: number | undefined = 601): FakeChild => makeFakeChild({ pid });

/** FakeChild → ChildProcess（结构子集双断言，与既有测试同款手法）。 */
function toChild(child: FakeChild): ChildProcess {
  return child as unknown as ChildProcess;
}


async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

const SELECT_REQ: ExtensionUiRequest = { method: "select", title: "Pick one", options: ["a", "b"] };
const NOTIFY_REQ: ExtensionUiRequest = { method: "notify", message: "fyi" };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("createUiRequestQueue", () => {
  it("handler 未设置 → 去重告警 + respond(cancelled)（子进程不永久挂起）", async () => {
    const child = fakeChild();
    const enqueue = createUiRequestQueue(toChild(child), {});
    enqueue("req-1", SELECT_REQ);
    enqueue("req-2", SELECT_REQ);
    await drainMicrotasks();
    const frames = writtenFrames(child);
    expect(frames).toEqual([
      { type: "extension_ui_response", id: "req-1", cancelled: true },
      { type: "extension_ui_response", id: "req-2", cancelled: true },
    ]);
  });

  it("handler 回答 value → 按形状回写 stdin（帧 id 关联）", async () => {
    const child = fakeChild();
    const handler: UiRequestHandler = vi.fn(async () => ({ value: "picked-a" }) as UiResponse);
    const enqueue = createUiRequestQueue(toChild(child), { uiRequestHandler: handler });
    enqueue("req-1", SELECT_REQ);
    await drainMicrotasks();
    expect(handler).toHaveBeenCalledTimes(1);
    const req = (handler as ReturnType<typeof vi.fn>).mock.calls[0][0] as UiRequest;
    expect(req.id).toBe("req-1");
    expect(req.method).toBe("select");
    expect(req.title).toBe("Pick one");
    expect(req.options).toEqual(["a", "b"]);
    expect(req._childPid).toBe(child.pid);
    expect(writtenFrames(child)).toEqual([
      { type: "extension_ui_response", id: "req-1", value: "picked-a" },
    ]);
  });

  it("handler 抛错 → 兜底 respond(cancelled)（R2 降级，不崩进程）", async () => {
    const child = fakeChild();
    const handler: UiRequestHandler = vi.fn(async () => {
      throw new Error("handler blew up");
    });
    const enqueue = createUiRequestQueue(toChild(child), { uiRequestHandler: handler });
    enqueue("req-1", SELECT_REQ);
    await drainMicrotasks();
    expect(writtenFrames(child)).toEqual([
      { type: "extension_ui_response", id: "req-1", cancelled: true },
    ]);
  });

  it("dialog 类 FIFO 串行：首个未决时第二个排队，首个 release 后按序处理", async () => {
    const child = fakeChild();
    const order: string[] = [];
    let releaseFirst: (() => void) | undefined;
    const handler: UiRequestHandler = vi.fn(async (req: UiRequest) => {
      order.push(`start:${req.id}`);
      if (req.id === "req-1") {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      order.push(`end:${req.id}`);
      return { value: "v" } as UiResponse;
    });
    const enqueue = createUiRequestQueue(toChild(child), { uiRequestHandler: handler });
    enqueue("req-1", SELECT_REQ);
    enqueue("req-2", SELECT_REQ);
    await drainMicrotasks();
    // 首个未决：第二个必须排队（不并发）
    expect(handler).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["start:req-1"]);
    releaseFirst?.();
    await drainMicrotasks();
    expect(handler).toHaveBeenCalledTimes(2);
    expect(order).toEqual(["start:req-1", "end:req-1", "start:req-2", "end:req-2"]);
  });

  it("fire-and-forget 类不占串行队首：dialog 未决时 notify 立即处理", async () => {
    const child = fakeChild();
    let releaseDialog: (() => void) | undefined;
    const handled: string[] = [];
    const handler: UiRequestHandler = vi.fn(async (req: UiRequest) => {
      handled.push(req.id);
      if (req.method === "select") {
        await new Promise<void>((resolve) => {
          releaseDialog = resolve;
        });
      }
      return { ack: true } as UiResponse;
    });
    const enqueue = createUiRequestQueue(toChild(child), { uiRequestHandler: handler });
    enqueue("dialog-1", SELECT_REQ);
    enqueue("notify-1", NOTIFY_REQ);
    await drainMicrotasks();
    // notify 绕过 dialog 队列立即执行（不阻塞后续 dialog 的串行队首）
    expect(handled).toEqual(["dialog-1", "notify-1"]);
    releaseDialog?.();
    await drainMicrotasks();
  });

  it("child close → abort pending handler：handler 迟到回答不再写 stdin", async () => {
    const child = fakeChild();
    let resolveHandler: ((r: UiResponse) => void) | undefined;
    const handler: UiRequestHandler = vi.fn(
      (req: UiRequest) =>
        new Promise<UiResponse>((resolve) => {
          resolveHandler = resolve;
        }),
    );
    const enqueue = createUiRequestQueue(toChild(child), { uiRequestHandler: handler });
    enqueue("req-1", SELECT_REQ);
    child.emit("close", 1, null);
    resolveHandler?.({ value: "too-late" });
    await drainMicrotasks();
    expect(writtenFrames(child)).toHaveLength(0);
    // close 后新请求直接忽略
    enqueue("req-2", SELECT_REQ);
    await drainMicrotasks();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("closed 后 enqueue 自弃（幂等不炸）", async () => {
    const child = fakeChild();
    const enqueue = createUiRequestQueue(toChild(child), { uiRequestHandler: vi.fn(async () => ({ ack: true }) as UiResponse) });
    child.emit("error", new Error("spawn fail"));
    expect(() => enqueue("req-1", SELECT_REQ)).not.toThrow();
    await drainMicrotasks();
    expect(writtenFrames(child)).toHaveLength(0);
  });

  it("ack 终局（fire-and-forget）不写 stdin（SR-5）", async () => {
    const child = fakeChild();
    const handler: UiRequestHandler = vi.fn(async () => ({ ack: true }) as UiResponse);
    const enqueue = createUiRequestQueue(toChild(child), { uiRequestHandler: handler });
    enqueue("notify-1", NOTIFY_REQ);
    await drainMicrotasks();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(writtenFrames(child)).toHaveLength(0);
  });

  it("method-specific 字段按规格表复制（guard 验不过不复制）", async () => {
    const child = fakeChild();
    const handler: UiRequestHandler = vi.fn(async () => ({ confirmed: true }) as UiResponse);
    const enqueue = createUiRequestQueue(toChild(child), { uiRequestHandler: handler });
    enqueue("c1", { method: "confirm", title: "Sure?", message: "really" });
    enqueue("c2", { method: "input", title: "Type", placeholder: "..." });
    enqueue("c3", {
      method: "setWidget",
      widgetKey: "w",
      widgetLines: ["l1"],
      widgetPlacement: "aboveEditor",
    });
    await drainMicrotasks();
    // 调用序：c1 dialog 开工 → c3 fire-and-forget 立即 → c2 在 c1 结算后出队
    const calls = (handler as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0] as UiRequest);
    expect(calls[0]).toMatchObject({ method: "confirm", title: "Sure?", message: "really" });
    expect(calls[1]).toMatchObject({ method: "setWidget", widgetKey: "w", widgetPlacement: "aboveEditor" });
    expect(calls[2]).toMatchObject({ method: "input", placeholder: "..." });
  });
});
