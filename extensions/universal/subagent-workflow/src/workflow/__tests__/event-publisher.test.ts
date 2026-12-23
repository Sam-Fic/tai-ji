/**
 * event-publisher.test.ts —— workflow-next 运行事件推送（B5 收口接线）。
 *
 * 三视角：
 *   ①使用者（runtime event-adapter 视角）——帧形状：title=SUBAGENT_LOG_MARKER、
 *     options=[JSON 报告]（domain='workflow-next' / fileKey=runId / events /
 *     sessionId=mainSessionId / emittedAt）、控制通道 timeout=2000；
 *   ②构建者——同 run 批次合并单帧；一次推送在途时新事件入待推缓冲，ack 后继续；
 *     无 ack（或非 ack 回包）→ 未确认事件保留在缓冲、不原地循环重试，下一事件边沿重发；
 *     已成功 ACK 的分组不重发；
 *   ③观察者——publish 同步返回（不阻塞落盘提交点）；非 rpc 模式不挂 ctx（零帧）；
 *     detach 后通道静默且缓冲清空。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const extensionLoggerMock = vi.hoisted(() => ({
  getLogger: vi.fn(() => ({
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  })),
}));

vi.mock("@zhushanwen/pi-extension-logger", () => extensionLoggerMock);

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { LOG_REPORT_ACK, SUBAGENT_LOG_MARKER } from "@zhushanwen/extension-protocol";
import type { RunEventPublisherInput } from "@zhushanwen/subagent-core/workflow";

import {
  WORKFLOW_NEXT_EVENT_DOMAIN,
  attachWorkflowNextEventPublisher,
  detachWorkflowNextEventPublisher,
  publishWorkflowNextEvent,
} from "../event-publisher.ts";

type SelectCall = { title: string; payload: string; timeout: number | undefined };

function makeSelectChannel() {
  const calls: SelectCall[] = [];
  const pending: Array<(v: unknown) => void> = [];
  const select = vi.fn(
    (title: string, options: string[], opts?: { timeout?: number }): Promise<unknown> => {
      calls.push({ title, payload: options[0] ?? "", timeout: opts?.timeout });
      return new Promise((resolve) => pending.push(resolve));
    },
  );
  const channel = {
    select,
    calls,
    settleAll(value: unknown): void {
      while (pending.length > 0) pending.shift()?.(value);
    },
  };
  lastChannel = channel;
  return channel;
}

function makeCtx(channel: ReturnType<typeof makeSelectChannel>, mode: "rpc" | "tui" = "rpc"): ExtensionContext {
  return {
    cwd: "/w",
    mode,
    hasUI: true,
    sessionManager: { getSessionId: () => "sess-main-1" },
    ui: { select: channel.select },
  } as unknown as ExtensionContext;
}

function makeInput(over: Partial<RunEventPublisherInput> = {}): RunEventPublisherInput {
  const event = { seq: 1, ts: 1000, type: "run.created", runId: "wf-1", mainSessionId: "sess-main-1" } as unknown as RunEventPublisherInput["event"];
  return {
    mainSessionId: "sess-main-1",
    runId: "wf-1",
    runLogPath: "/tmp/wf-1.jsonl",
    event,
    run: { runId: "wf-1", mainSessionId: "sess-main-1", seq: 1 } as unknown as RunEventPublisherInput["run"],
    ...over,
  };
}

function parseFrame(call: SelectCall): Record<string, unknown> {
  return JSON.parse(call.payload) as Record<string, unknown>;
}

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await vi.advanceTimersByTimeAsync(0);
}

let lastChannel: ReturnType<typeof makeSelectChannel> | null = null;

/** 结算当前所有在途 select 调用并排空微任务链（flush 循环的后续 await 需要多轮排空）。 */
async function settleAllAndDrain(channel: ReturnType<typeof makeSelectChannel>, value: unknown): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    channel.settleAll(value);
    await advance(0);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  detachWorkflowNextEventPublisher();
});

afterEach(async () => {
  if (lastChannel !== null) {
    lastChannel.settleAll(undefined);
    await advance(0);
  }
  lastChannel = null;
  detachWorkflowNextEventPublisher();
  vi.useRealTimers();
});

describe("帧形状（使用者契约）", () => {
  it("publish → domain=workflow-next / fileKey=runId / events / sessionId / emittedAt / timeout", async () => {
    const channel = makeSelectChannel();
    attachWorkflowNextEventPublisher(makeCtx(channel));

    publishWorkflowNextEvent(makeInput());
    await advance(0);

    expect(channel.calls).toHaveLength(1);
    expect(channel.calls[0]?.title).toBe(SUBAGENT_LOG_MARKER);
    expect(channel.calls[0]?.timeout).toBe(2_000);
    const frame = parseFrame(channel.calls[0] as SelectCall);
    expect(frame.domain).toBe(WORKFLOW_NEXT_EVENT_DOMAIN);
    expect(frame.domain).toBe("workflow-next");
    expect(frame.fileKey).toBe("wf-1");
    expect(frame.sessionId).toBe("sess-main-1");
    expect(Array.isArray(frame.events)).toBe(true);
    expect((frame.events as unknown[]).length).toBe(1);
    expect(typeof frame.emittedAt).toBe("number");

    await settleAllAndDrain(channel, LOG_REPORT_ACK);
  });
});

describe("构建者语义（合并 / 在途缓冲 / 失败保留未 ACK 项）", () => {
  it("在途期间同 run 的后续事件并入缓冲，ack 后按 run 分组合并一帧发出", async () => {
    const channel = makeSelectChannel();
    attachWorkflowNextEventPublisher(makeCtx(channel));

    publishWorkflowNextEvent(makeInput());
    publishWorkflowNextEvent(makeInput({ runId: "wf-2", runLogPath: "/tmp/wf-2.jsonl" }));
    publishWorkflowNextEvent(makeInput());
    await advance(0);

    // 首个 flush 取走当时缓冲的 2 条（含首条）；在途期间新到达的留在缓冲。
    expect(channel.calls.length).toBeGreaterThanOrEqual(1);
    await settleAllAndDrain(channel, LOG_REPORT_ACK);
    // 全部 ack 后：所有调用都是合法帧（domain/fileKey 正确），且总事件数覆盖 3 条。
    const totalEvents = channel.calls.reduce((acc, call) => {
      const frame = parseFrame(call);
      return acc + (frame.events as unknown[]).length;
    }, 0);
    expect(totalEvents).toBe(3);
    for (const call of channel.calls) {
      expect(parseFrame(call).domain).toBe("workflow-next");
    }
  });

  it("无 ack：未确认事件保留缓冲且不原地重试；后续新事件边沿触发重发（含留存 seq 1 + 新 seq 2）", async () => {
    const channel = makeSelectChannel();
    attachWorkflowNextEventPublisher(makeCtx(channel));

    publishWorkflowNextEvent(makeInput());
    await advance(0);
    expect(channel.calls).toHaveLength(1);

    // 无 ack（undefined）→ 保留缓冲；原地不循环重试（calls 不增长）。
    await settleAllAndDrain(channel, undefined);
    expect(channel.calls).toHaveLength(1);

    // 后续新事件 → 触发 flush 把留存 seq 1 与新 seq 2 一起重发。
    publishWorkflowNextEvent(makeInput({ event: { seq: 2, ts: 2000, type: "run.settled" } as unknown as RunEventPublisherInput["event"] }));
    await advance(0);
    expect(channel.calls).toHaveLength(2);
    const frame = parseFrame(channel.calls[1] as SelectCall);
    expect((frame.events as Array<{ seq: number }>).map((e) => e.seq)).toEqual([1, 2]);
    await settleAllAndDrain(channel, LOG_REPORT_ACK);

    // ACK 成功清除缓冲：再发 seq 3 时不再携带 seq 1/2。
    publishWorkflowNextEvent(makeInput({ event: { seq: 3, ts: 3000, type: "run.settled" } as unknown as RunEventPublisherInput["event"] }));
    await advance(0);
    expect(channel.calls).toHaveLength(3);
    expect((parseFrame(channel.calls[2] as SelectCall).events as Array<{ seq: number }>).map((e) => e.seq)).toEqual([3]);
    await settleAllAndDrain(channel, LOG_REPORT_ACK);
  });

  it("非 ack 回包（{ack:false}）→ 保留缓冲不原地重试；重新 attach 边沿触发补推", async () => {
    const channel = makeSelectChannel();
    const ctx = makeCtx(channel);
    attachWorkflowNextEventPublisher(ctx);

    publishWorkflowNextEvent(makeInput());
    await advance(0);
    await settleAllAndDrain(channel, '{"ack":false}');
    expect(channel.calls).toHaveLength(1);

    // attach 边沿（事件驱动，非定时器）触发留存事件补推。
    attachWorkflowNextEventPublisher(ctx);
    await advance(0);
    expect(channel.calls).toHaveLength(2);
    expect((parseFrame(channel.calls[1] as SelectCall).events as Array<{ seq: number }>).map((e) => e.seq)).toEqual([1]);
    await settleAllAndDrain(channel, LOG_REPORT_ACK);
  });

  it("组 0 NACK 不饿死组 1：本轮继续发健康组 B 并收其 ACK，失败组 A 留待下一边沿单独重发", async () => {
    const channel = makeSelectChannel();
    attachWorkflowNextEventPublisher(makeCtx(channel));

    // 暖场帧挂在途：在途期间 publish 的 A、B 都留在缓冲，下一轮取批才进入同一批多组。
    publishWorkflowNextEvent(makeInput({ runId: "wf-warm", runLogPath: "/tmp/wf-warm.jsonl" }));
    await advance(0);
    expect(channel.calls).toHaveLength(1);
    publishWorkflowNextEvent(makeInput({ runId: "wf-a" }));
    publishWorkflowNextEvent(makeInput({ runId: "wf-b", runLogPath: "/tmp/wf-b.jsonl" }));
    await advance(0);
    expect(channel.calls).toHaveLength(1);

    // 暖场 ACK → flush 取下一批（含 A、B 两组）先发组 A。
    channel.settleAll(LOG_REPORT_ACK);
    await advance(0);
    expect(channel.calls).toHaveLength(2);
    expect(parseFrame(channel.calls[1] as SelectCall).fileKey).toBe("wf-a");

    // 组 0（wf-a）NACK → 不在本轮原地重发 wf-a，而是继续发同批的 wf-b。
    await settleAllAndDrain(channel, '{"ack":false}');
    expect(channel.calls).toHaveLength(3);
    expect(parseFrame(channel.calls[2] as SelectCall).fileKey).toBe("wf-b");

    // wf-b ACK → 本轮收尾退出，不自动循环重发 wf-a。
    await settleAllAndDrain(channel, LOG_REPORT_ACK);
    expect(channel.calls).toHaveLength(3);

    // 下一边沿（新事件触发）：重发 wf-a（留存 seq 1 + 新 seq 2 同 run 有序合并），不重发已 ACK 的 wf-b。
    publishWorkflowNextEvent(
      makeInput({
        runId: "wf-a",
        event: { seq: 2, ts: 2000, type: "step.started" } as unknown as RunEventPublisherInput["event"],
      }),
    );
    await advance(0);
    expect(channel.calls.length).toBeGreaterThanOrEqual(4);
    const keysAfterEdge = channel.calls.slice(3).map((c) => parseFrame(c).fileKey);
    expect(keysAfterEdge).not.toContain("wf-b");
    expect(keysAfterEdge[0]).toBe("wf-a");
    expect((parseFrame(channel.calls[3] as SelectCall).events as Array<{ seq: number }>).map((e) => e.seq)).toEqual([1, 2]);
    await settleAllAndDrain(channel, LOG_REPORT_ACK);
  });

  it("跨 detach/attach 世代隔离：旧在途 select 挂起不堵新会话首发，迟到 NACK 不回插旧事件污染新会话缓冲", async () => {
    const oldChannel = makeSelectChannel();
    const newChannel = makeSelectChannel();
    attachWorkflowNextEventPublisher(makeCtx(oldChannel));

    publishWorkflowNextEvent(makeInput({ runId: "wf-old" }));
    await advance(0);
    expect(oldChannel.calls).toHaveLength(1);

    // 旧 select 仍在途未回包时 detach 并 attach 新会话 ctx → 新会话事件可立即发出。
    detachWorkflowNextEventPublisher();
    attachWorkflowNextEventPublisher(makeCtx(newChannel, "rpc"));
    publishWorkflowNextEvent(makeInput({ runId: "wf-new", mainSessionId: "sess-main-2", runLogPath: "/tmp/wf-new.jsonl" }));
    await advance(0);
    expect(newChannel.calls).toHaveLength(1);
    expect(parseFrame(newChannel.calls[0] as SelectCall).fileKey).toBe("wf-new");
    expect(parseFrame(newChannel.calls[0] as SelectCall).sessionId).toBe("sess-main-2");

    // 旧 select 迟到失败（非 ACK）→ 旧世代已失效，不得把旧事件塞回新会话 pending。
    oldChannel.settleAll('{"ack":false}');
    await settleAllAndDrain(oldChannel, '{"ack":false}');
    newChannel.settleAll(LOG_REPORT_ACK);
    await settleAllAndDrain(newChannel, LOG_REPORT_ACK);

    // 新会话再发后续事件：发出的帧只属新会话，绝无旧 run wf-old 死信。
    publishWorkflowNextEvent(makeInput({ runId: "wf-new", mainSessionId: "sess-main-2", runLogPath: "/tmp/wf-new.jsonl" }));
    await advance(0);
    for (const call of newChannel.calls) {
      expect(parseFrame(call).fileKey).toBe("wf-new");
      expect(parseFrame(call).sessionId).toBe("sess-main-2");
    }
    await settleAllAndDrain(newChannel, LOG_REPORT_ACK);
  });

  it("多 run 分组：已收成功 ACK 的 run 不重发，未 ACK 的 run 保留待下一边沿重发", async () => {
    const channel = makeSelectChannel();
    attachWorkflowNextEventPublisher(makeCtx(channel));

    publishWorkflowNextEvent(makeInput({ runId: "wf-a" }));
    publishWorkflowNextEvent(makeInput({ runId: "wf-b", runLogPath: "/tmp/wf-b.jsonl" }));
    await advance(0);
    expect(channel.calls).toHaveLength(1);
    expect(parseFrame(channel.calls[0] as SelectCall).fileKey).toBe("wf-a");

    // wf-a ACK 成功 → flush 继续发 wf-b；wf-b 回非 ack → 仅 wf-b 留存。
    channel.settleAll(LOG_REPORT_ACK);
    await advance(0);
    expect(channel.calls).toHaveLength(2);
    expect(parseFrame(channel.calls[1] as SelectCall).fileKey).toBe("wf-b");
    await settleAllAndDrain(channel, '{"ack":false}');
    expect(channel.calls).toHaveLength(2);

    // 触发新边沿：只重发 wf-b，不重发已确认的 wf-a。
    publishWorkflowNextEvent(makeInput({ runId: "wf-c", runLogPath: "/tmp/wf-c.jsonl" }));
    await advance(0);
    const resentKeys = channel.calls.slice(2).map((c) => parseFrame(c).fileKey);
    expect(resentKeys).not.toContain("wf-a");
    expect(resentKeys).toContain("wf-b");
    await settleAllAndDrain(channel, LOG_REPORT_ACK);
  });
});

describe("观察者行为（非 rpc / detach / 同步返回）", () => {
  it("非 rpc ctx：attach no-op，publish 不产生帧", async () => {
    const channel = makeSelectChannel();
    attachWorkflowNextEventPublisher(makeCtx(channel, "tui"));

    publishWorkflowNextEvent(makeInput());
    await advance(0);
    expect(channel.calls).toHaveLength(0);
  });

  it("未 attach：publish 不抛不产生帧", async () => {
    const channel = makeSelectChannel();
    expect(() => publishWorkflowNextEvent(makeInput())).not.toThrow();
    await advance(0);
    expect(channel.calls).toHaveLength(0);
  });

  it("detach 清空待推缓冲：在途 ack 后不再发后续帧", async () => {
    const channel = makeSelectChannel();
    attachWorkflowNextEventPublisher(makeCtx(channel));

    publishWorkflowNextEvent(makeInput());
    publishWorkflowNextEvent(makeInput());
    await advance(0);
    expect(channel.calls).toHaveLength(1);

    detachWorkflowNextEventPublisher();
    await settleAllAndDrain(channel, LOG_REPORT_ACK);
    // 在途帧结束后不再继续推（缓冲已清空 + ctx 已摘）。
    expect(channel.calls).toHaveLength(1);
  });
});

describe("reload 世代交接（发布器世代态住进程级槽）", () => {
  it("generation1 持有的 publish 闭包在 reload（resetModules）后仍能向 generation2 的 ctx 出帧", async () => {
    // generation 1：旧模块实例（pi reload 前半活的引擎持有它的 publish 闭包）。
    vi.resetModules();
    const gen1 = await import("../event-publisher.ts");
    const gen1EnginePublish = gen1.publishWorkflowNextEvent;

    // reload：extension loader 整体重新求值（新模块世代 = 新 attach 写入方）。
    vi.resetModules();
    const gen2 = await import("../event-publisher.ts");
    const channel = makeSelectChannel();
    gen2.attachWorkflowNextEventPublisher(makeCtx(channel));

    // 旧引擎的在途 run 经旧世代闭包发布事件 → 必须经槽读到新世代 ctx 并出帧。
    gen1EnginePublish(makeInput());
    await advance(0);
    expect(channel.calls).toHaveLength(1);
    expect(parseFrame(channel.calls[0] as SelectCall).fileKey).toBe("wf-1");
    await settleAllAndDrain(channel, LOG_REPORT_ACK);
  });
});
