// src/__tests__/dialog-queue.test.ts
//
// W2 红灯测试：dialog-queue.ts — L2 跨子进程全局 dialog 串行队列。
//
// 测试对象：extensions/universal/subagent-workflow/src/execution/dialog-queue.ts（新建）
// 契约来源：.fix-plans/00-master-summary.md §一 冲突 3（L2 DialogGlobalQueue 设计）
//
// DialogGlobalQueue 设计要点：
//   - 进程单例，跨所有子进程共享，串行所有 dialog 类请求（isDialogMethod===true）
//   - enqueue(req, handler): Promise<UiResponse> — 入队，返回 Promise
//   - FIFO 串行：前一个 handler resolve 后才处理下一个
//   - SR-4：入队项带 child 引用，child close 时把该 child 的 pending dialog 全部
//     reject 为 cancelled（防 Promise 永挂 + 内存泄漏）
//   - handler 抛错兜底：catch → appendEntry "subagent:dialog-handler-failed"
//     → 回 {cancelled:true} → 继续处理下一个（不能让一个失败卡死队列）
//   - 调用方约定只对 dialog 类调 enqueue；fire-and-forget 由调用方（factory 层）
//     直接调 handler 不入队。enqueue 内仍防御性兼容 fire-and-forget（直接调 handler）
//
// 4 个 TC-E4 测试 case：
//   1. 3 个并发 dialog 请求按 FIFO 顺序串行处理
//   2. SR-4: child close 时 pending dialog reject 为 cancelled
//   3. handler 抛错后队列继续处理下一个
//   4. fire-and-forget method 不入队（直接调 handler）
//
// 红灯原因：dialog-queue.ts 尚未创建，import 失败。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));
vi.mock("../../core/logger.ts", () => ({
  getLogger: () => loggerMock,
}));

import {
  DialogGlobalQueue,
  _getActiveDialogQueueForTest,
  notifyChildProcessExited,
  registerActiveDialogQueue,
  type UiRequest,
  type UiResponse,
} from "../ui/dialog-queue.ts";
import {
  _resetCoreSpawnedChildrenMirrorForTest,
  coreSpawnedChildrenMirror,
} from "../engine/host/spawned-children.ts";

// ── 类型助手 ────────────────────────────────────────────────
// UiRequest 最小形状（method + id）。dialog 类：select/confirm/input/editor。
// fire-and-forget 类：notify/setStatus/...。

function dialogReq(id: string, method: "select" | "confirm" | "input" | "editor" = "select"): UiRequest {
  return { method, id, title: `q-${id}` };
}

function fireAndForgetReq(id: string): UiRequest {
  return { method: "notify", id, message: `n-${id}` };
}

// ── 测试 fixture ────────────────────────────────────────────

beforeEach(() => {
  vi.useFakeTimers();
  loggerMock.debug.mockClear();
  loggerMock.info.mockClear();
  loggerMock.warn.mockClear();
  loggerMock.error.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("DialogGlobalQueue — FIFO 串行（TC-E4 case 1）", () => {
  it("3 个并发 dialog 请求按 FIFO 顺序串行处理（前一个 resolve 后才处理下一个）", async () => {
    const queue = new DialogGlobalQueue();
    const callOrder: string[] = [];
    // 每个请求返回独立的可控 Promise，模拟 handler 延迟
    const resolvers: Array<(v: UiResponse) => void> = [];

    const handler = vi.fn((req: UiRequest): Promise<UiResponse> => {
      callOrder.push(req.id);
      return new Promise<UiResponse>((resolve) => {
        resolvers.push(resolve);
      });
    });

    // 并发入队 3 个 dialog 请求
    const p1 = queue.enqueue(dialogReq("r1"), handler);
    const p2 = queue.enqueue(dialogReq("r2"), handler);
    const p3 = queue.enqueue(dialogReq("r3"), handler);

    // 只有第一个立即被处理
    expect(handler).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(["r1"]);

    // resolve 第一个 → 第二个开始
    resolvers[0]({ value: "a1" });
    await vi.advanceTimersByTimeAsync(0);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(callOrder).toEqual(["r1", "r2"]);

    // resolve 第二个 → 第三个开始
    resolvers[1]({ value: "a2" });
    await vi.advanceTimersByTimeAsync(0);
    expect(handler).toHaveBeenCalledTimes(3);
    expect(callOrder).toEqual(["r1", "r2", "r3"]);

    // resolve 第三个 → 全部 settle
    resolvers[2]({ value: "a3" });
    await vi.advanceTimersByTimeAsync(0);

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toEqual({ value: "a1" });
    expect(r2).toEqual({ value: "a2" });
    expect(r3).toEqual({ value: "a3" });
  });
});

describe("DialogGlobalQueue — SR-4 child close reject（TC-E4 case 2）", () => {
  it("child close 时该 child 的 pending dialog reject 为 cancelled（防 Promise 永挂）", async () => {
    const queue = new DialogGlobalQueue();
    const child = { pid: 20001 };

    const handler = vi.fn(
      (): Promise<UiResponse> => new Promise<UiResponse>(() => {}),
    );

    // 入队一个永远不 resolve 的 dialog，绑定 child
    const pending = queue.enqueue(dialogReq("r1"), handler, { child });

    // 模拟 child close —— pending 必须被 reject 为 cancelled
    queue.rejectChildDialogs(child);

    await expect(pending).resolves.toEqual({ cancelled: true });
  });

  it("child close 不影响其他 child 的 pending dialog", async () => {
    const queue = new DialogGlobalQueue();
    const childA = { pid: 30001 };
    const childB = { pid: 30002 };

    const handler = vi.fn(
      (): Promise<UiResponse> => new Promise<UiResponse>(() => {}),
    );

    const pendingA = queue.enqueue(dialogReq("a1"), handler, { child: childA });
    const pendingB = queue.enqueue(dialogReq("b1"), handler, { child: childB });

    // close childA —— 只有 pendingA 被 reject，pendingB 仍 pending
    queue.rejectChildDialogs(childA);

    await expect(pendingA).resolves.toEqual({ cancelled: true });
    // pendingB 不被 reject（仍 pending）—— 用 race + real timer 验证它没 settle。
    // fake timer 下 setTimeout 不自动跑，临时切 real timer 做 10ms 超时探测。
    vi.useRealTimers();
    const settled = await Promise.race([
      pendingB.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10)),
    ]);
    expect(settled).toBe(false);
    vi.useFakeTimers();
  });
});

describe("DialogGlobalQueue — handler 抛错兜底（TC-E4 case 3）", () => {
  it("handler 第一次抛错 → 回 cancelled → 队列继续处理下一个（不卡死）", async () => {
    const queue = new DialogGlobalQueue();
    const callOrder: string[] = [];

    const handler = vi.fn((req: UiRequest): Promise<UiResponse> => {
      callOrder.push(req.id);
      if (req.id === "r1") {
        return Promise.reject(new Error("handler boom"));
      }
      return Promise.resolve<UiResponse>({ value: "ok-" + req.id });
    });

    const p1 = queue.enqueue(dialogReq("r1"), handler);
    const p2 = queue.enqueue(dialogReq("r2"), handler);

    await vi.advanceTimersByTimeAsync(0);

    // r1 抛错兜底回 cancelled（不向上抛）
    await expect(p1).resolves.toEqual({ cancelled: true });
    // r2 正常处理
    await expect(p2).resolves.toEqual({ value: "ok-r2" });

    expect(callOrder).toEqual(["r1", "r2"]);
  });
});

describe("DialogGlobalQueue — fire-and-forget 防御性兼容（TC-E4 case 4）", () => {
  it("fire-and-forget method（notify）防御性直接调 handler，不串行等待（调用方约定不传此类）", async () => {
    const queue = new DialogGlobalQueue();
    const callOrder: string[] = [];

    // 第一个 dialog 请求永不 resolve（占住队列）
    const blockingHandler = vi.fn(
      (): Promise<UiResponse> => new Promise<UiResponse>(() => {}),
    );
    const ffHandler = vi.fn((req: UiRequest): Promise<UiResponse> => {
      callOrder.push(req.id);
      return Promise.resolve<UiResponse>({ ack: true });
    });

    // 入队一个 blocking dialog（占住队列）
    queue.enqueue(dialogReq("d1"), blockingHandler);
    // fire-and-forget 必须立即被调用，不等 d1 resolve
    const ffResult = await queue.enqueue(fireAndForgetReq("f1"), ffHandler);

    expect(ffHandler).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(["f1"]);
    expect(ffResult).toEqual({ ack: true });
    // blocking dialog 的 handler 仍只调用一次，ff 没有插入队列等待
    expect(blockingHandler).toHaveBeenCalledTimes(1);
  });
});

// ── A4+C12：rejectAll + #19 单一推进点 + child close 集成语义 ──

describe("DialogGlobalQueue — rejectAll settle 全部 pending + 清状态（#10/session_shutdown）", () => {
  it("rejectAll 把 current + 队列所有 pending settle 为 cancelled，并清空 queue/current/processing", async () => {
    const queue = new DialogGlobalQueue();
    const child = { pid: 50001 };
    const blocking = vi.fn((): Promise<UiResponse> => new Promise<UiResponse>(() => {}));

    // r1 占 current（永不 settle）；r2/r3 在队列等（含跨 child 的 r3）
    const p1 = queue.enqueue(dialogReq("r1"), blocking, { child });
    const p2 = queue.enqueue(dialogReq("r2"), blocking, { child });
    const p3 = queue.enqueue(dialogReq("r3"), blocking);
    expect(queue.size).toBe(2);

    queue.rejectAll();

    // 全部 settle 为 cancelled（Promise 不永挂）
    await expect(p1).resolves.toEqual({ cancelled: true });
    await expect(p2).resolves.toEqual({ cancelled: true });
    await expect(p3).resolves.toEqual({ cancelled: true });
    // 状态清空
    expect(queue.size).toBe(0);
  });

  it("rejectAll 幂等：重复调用不抛错，状态保持清空，已 settle 的 Promise 不重复 resolve", async () => {
    const queue = new DialogGlobalQueue();
    const blocking = vi.fn((): Promise<UiResponse> => new Promise<UiResponse>(() => {}));
    const p1 = queue.enqueue(dialogReq("r1"), blocking);

    queue.rejectAll();
    await expect(p1).resolves.toEqual({ cancelled: true });

    // 再次调用——幂等（settled 标志保证只 settle 一次），不抛错
    expect(() => queue.rejectAll()).not.toThrow();
    expect(queue.size).toBe(0);
    // p1 仍是 cancelled（防重复 resolve）
    await expect(p1).resolves.toEqual({ cancelled: true });
  });

  it("rejectAll 后队列仍可正常 enqueue 新请求（状态完全重置，processing 不残留）", async () => {
    const queue = new DialogGlobalQueue();
    const blocking = vi.fn((): Promise<UiResponse> => new Promise<UiResponse>(() => {}));
    queue.enqueue(dialogReq("r1"), blocking);
    queue.rejectAll();

    // rejectAll 后 enqueue 新 dialog，能正常处理（processing 已重置为 false）
    const okHandler = vi.fn(async (): Promise<UiResponse> => ({ value: "new" }));
    const p = queue.enqueue(dialogReq("after"), okHandler);
    await vi.advanceTimersByTimeAsync(0);
    await expect(p).resolves.toEqual({ value: "new" });
    expect(okHandler).toHaveBeenCalledTimes(1);
  });
});

describe("DialogGlobalQueue — #19 单一推进点 + child close 集成语义", () => {
  it("#19 单一推进点：rejectChildDialogs 取消占住 current 的永不 settle dialog 后，队列下一个 item 被推进处理（不卡死）", async () => {
    const queue = new DialogGlobalQueue();
    const childA = { pid: 60001 };
    const blockingHandler = vi.fn((): Promise<UiResponse> => new Promise<UiResponse>(() => {}));
    const r2Handler = vi.fn(async (): Promise<UiResponse> => ({ value: "r2-ok" }));

    // r1 占 current（永不 settle，模拟等用户输入卡死）；r2（另一 child）排队等待
    const p1 = queue.enqueue(dialogReq("r1"), blockingHandler, { child: childA });
    const p2 = queue.enqueue(dialogReq("r2"), r2Handler);
    expect(blockingHandler).toHaveBeenCalledTimes(1);
    expect(r2Handler).toHaveBeenCalledTimes(0); // r2 还在等 r1 settle

    // childA close → rejectChildDialogs settle r1；#19：settleItem 内唯一 processNext 推进 r2
    queue.rejectChildDialogs(childA);
    await vi.advanceTimersByTimeAsync(0);

    await expect(p1).resolves.toEqual({ cancelled: true });
    // 关键：r2 被推进（队列没卡死在永不 settle 的 r1）
    expect(r2Handler).toHaveBeenCalledTimes(1);
    await expect(p2).resolves.toEqual({ value: "r2-ok" });
  });

  it("child close 集成语义：queue 中同一 child 的多个 pending 被 rejectChildDialogs 一次全部 settle cancelled", async () => {
    // 模拟子进程退出事件 → dialogQueue.rejectChildDialogs(child) 清理路径。
    // 生产绑定点 = 宿主侧引擎镜像层（SpawnedChildrenMirror → notifyChildProcessExited，
    // 见 mirror.test.ts 的接线用例）；本用例聚焦 rejectChildDialogs 本身的批量语义。
    // 用 blocker 占 current（另一 child）使被测 child 的项全排队，聚焦验证 queue 批量 cancel。
    const queue = new DialogGlobalQueue();
    const blocker = { pid: 70000 };
    const child = { pid: 70001 };
    const blocking = vi.fn((): Promise<UiResponse> => new Promise<UiResponse>(() => {}));

    // blocker 占 current（永不 settle），让 child 的项都进队列
    queue.enqueue(dialogReq("blk"), blocking, { child: blocker });
    const p1 = queue.enqueue(dialogReq("c1"), blocking, { child });
    const p2 = queue.enqueue(dialogReq("c2"), blocking, { child });
    const p3 = queue.enqueue(dialogReq("c3"), blocking, { child });
    expect(queue.size).toBe(3);

    queue.rejectChildDialogs(child);

    await expect(p1).resolves.toEqual({ cancelled: true });
    await expect(p2).resolves.toEqual({ cancelled: true });
    await expect(p3).resolves.toEqual({ cancelled: true });
    expect(queue.size).toBe(0);
  });
});

// ── LC-3/T2⑦：dialog 超时上界（有意的行为变更：「等用户无限久」→ 默认 30min 有界）──
// 设计权威源：docs/architecture/crash-forensics-and-watchdog.md 附录 E §7.2 T2 措施⑦。
// 覆盖：①传 timeout 按传值 settle（错误消息含恢复指引与已等待时长）②未传挂 30min 默认上界
// ③超时后队列继续（L2 processing 释放，不全局卡死）④handler 与队列级竞态 settle 恰一次。

describe("DialogGlobalQueue — 活跃队列登记 + 子进程退出通知（SR-4 接线）", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    registerActiveDialogQueue(undefined);
    vi.useRealTimers();
  });

  it("notifyChildProcessExited：取消该 pid 的当前项与排队项（该 pid 的 pending 全 settle cancelled）", async () => {
    const queue = new DialogGlobalQueue();
    registerActiveDialogQueue(queue);
    const handler = vi.fn((): Promise<UiResponse> => new Promise<UiResponse>(() => {}));

    // 同 pid：1 项占住 current（永不 settle）+ 1 项排队
    const current = queue.enqueue(dialogReq("r1"), handler, { child: { pid: 20001 } });
    const queued = queue.enqueue(dialogReq("r2"), handler, { child: { pid: 20001 } });
    expect(queue.size).toBe(1); // r2 仍在排队（enqueue 同步入队，current 立即置位）

    notifyChildProcessExited(20001);

    await expect(current).resolves.toEqual({ cancelled: true });
    await expect(queued).resolves.toEqual({ cancelled: true });
    expect(queue.size).toBe(0);
  });

  it("notifyChildProcessExited：不影响其他 pid 的挂起项", async () => {
    const queue = new DialogGlobalQueue();
    registerActiveDialogQueue(queue);
    const handler = vi.fn((): Promise<UiResponse> => new Promise<UiResponse>(() => {}));

    const other = queue.enqueue(dialogReq("r1"), handler, { child: { pid: 30001 } });

    notifyChildProcessExited(30002); // 另一个 pid 退出

    let settled = false;
    void other.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    expect(queue.size).toBe(0); // 该项仍是 current，未被动过
  });

  it("未登记队列时 notifyChildProcessExited 为 no-op（不抛）", () => {
    expect(_getActiveDialogQueueForTest()).toBeUndefined();
    expect(() => notifyChildProcessExited(40001)).not.toThrow();
  });

  it("登记后 _getActiveDialogQueueForTest 可读；注销后回落 undefined", () => {
    const queue = new DialogGlobalQueue();
    registerActiveDialogQueue(queue);
    expect(_getActiveDialogQueueForTest()).toBe(queue);
    registerActiveDialogQueue(undefined);
    expect(_getActiveDialogQueueForTest()).toBeUndefined();
  });
});

// ============================================================
// 失效信令闭环 — head 僵尸形态锚 + 释放链锚（askuser-float 根治）
//
// 跨层背景：宿主 pi 的 dialog promise（ctx.ui.select 等）在「渲染层失效但 pi 侧未
// 收到应答」时永挂（pi createDialogPromise 仅 stdin 应答 / opts.signal / opts.timeout
// 三路可 settle；turn abort 不清 pi 的 pendingExtensionRequests）。该 promise 是 L2
// head 的 handler 完成条件——永挂 = head 僵尸 = 后续全部 subagent dialog 排队不转发。
// 根修在 runtime 单一出口（invalidatePendingUiRequests 回投 cancelled 应答 → pi
// resolve(undefined)）；本组测试锚定 L2 链路的释放语义（行为级回归锚）。
// ============================================================

describe("DialogGlobalQueue — 失效信令闭环（head 僵尸锚 + 释放链锚）", () => {
  /** 模拟宿主 pi select 通道 + ask-user channel handler 语义的最小链：
   *  - selectPromise 由 stdin 应答驱动（runtime cancel 帧 → pi parseResponse → undefined）
   *  - channel handler await 它；undefined 折 {cancelled:true}（callMarkerRpc →
   *    uiFormInteract → channel-handler 的真实折叠语义） */
  function makeFakeHostSelectChain() {
    let resolveSelect!: (v: string | undefined) => void;
    const selectPromise = new Promise<string | undefined>((resolve) => {
      resolveSelect = resolve;
    });
    const channelHandler = async (): Promise<UiResponse> => {
      const v = await selectPromise;
      return v === undefined ? { cancelled: true } : { value: v };
    };
    return {
      channelHandler,
      /** runtime {type:'extension_ui_response', id, cancelled:true} 在 pi 侧的净效果 */
      deliverCancelledResponse: () => resolveSelect(undefined),
    };
  }

  it("head 的 pi select promise 收到 cancelled 应答（resolve undefined）后 L2 head 释放，后续 dialog 恢复转发", async () => {
    const queue = new DialogGlobalQueue();
    const chain = makeFakeHostSelectChain();
    const handler = vi.fn((req: UiRequest): Promise<UiResponse> => (req.id === "r-head" ? chain.channelHandler() : Promise.resolve({ value: "b" })));

    const headPromise = queue.enqueue(dialogReq("r-head"), handler);
    const nextPromise = queue.enqueue(dialogReq("r-next"), handler);
    await vi.advanceTimersByTimeAsync(0);

    // 僵尸形态：head 的 handler 挂在 pi select promise 上，后续项不启动
    expect(handler).toHaveBeenCalledTimes(1);

    // 失效信令到达：runtime 回投 cancelled → pi resolve(undefined) → 链路自然释放
    chain.deliverCancelledResponse();
    await vi.advanceTimersByTimeAsync(0);

    await expect(headPromise).resolves.toEqual({ cancelled: true });
    // head 释放后下一个 item 立即被推进处理（队列不卡死）
    expect(handler).toHaveBeenCalledTimes(2);
    await expect(nextPromise).resolves.toEqual({ value: "b" });
    expect(loggerMock.info.mock.calls.some(([msg]) => msg === "dialog queue head start")).toBe(true);
  });

  it("无失效信令时 head 永占（僵尸形态本体锚定——pi promise 不 settle 则队列不推进）", async () => {
    const queue = new DialogGlobalQueue();
    const chain = makeFakeHostSelectChain();
    const handler = vi.fn((req: UiRequest): Promise<UiResponse> => (req.id === "r-head" ? chain.channelHandler() : Promise.resolve({ value: "b" })));

    void queue.enqueue(dialogReq("r-head"), handler);
    void queue.enqueue(dialogReq("r-next"), handler);
    await vi.advanceTimersByTimeAsync(0);
    expect(handler).toHaveBeenCalledTimes(1);

    // 时间流逝不产生任何推进（无时间判死，ADR-0190）——只有信令能解
    await vi.advanceTimersByTimeAsync(60_000);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(queue.size).toBe(1);
  });

  it("dialog 全族同构：confirm/input/editor 的 forwarder 对 cancel resolve(undefined) 同折 cancelled，head 同样释放", async () => {
    // forwarder 折叠语义（ui-request-handler-factory defaultDialogForward）：
    // select/input/editor → undefined 折 {cancelled:true}；confirm → boolean（false 即取消语义）
    const queue = new DialogGlobalQueue();
    const cases: Array<{ id: string; method: "select" | "confirm" | "input" | "editor"; resolveValue: string | undefined; expected: UiResponse }> = [
      { id: "r-confirm", method: "confirm", resolveValue: undefined, expected: { confirmed: false } },
      { id: "r-input", method: "input", resolveValue: undefined, expected: { cancelled: true } },
      { id: "r-editor", method: "editor", resolveValue: undefined, expected: { cancelled: true } },
    ];
    for (const c of cases) {
      let resolveFn!: (v: string | undefined) => void;
      const p = new Promise<string | undefined>((r) => {
        resolveFn = r;
      });
      const handler = vi.fn((req: UiRequest): Promise<UiResponse> =>
        p.then((v): UiResponse => (v === undefined ? (c.method === "confirm" ? { confirmed: false } : { cancelled: true }) : { value: v })),
      );
      const reqPromise = queue.enqueue(dialogReq(c.id, c.method), handler);
      await vi.advanceTimersByTimeAsync(0);
      resolveFn(c.resolveValue);
      await vi.advanceTimersByTimeAsync(0);
      await expect(reqPromise).resolves.toEqual(c.expected);
    }
    // 三例逐个 settle 后队列清空（每例 head 都被 cancel resolve 释放，无残留）
    expect(queue.size).toBe(0);
  });
});

// ============================================================
// 镜像对账（抗队头阻塞，ask_user 生产静默挂起批次）
//
// 事实源 = 注入的 child 死亡谓词（生产缺省读 core 镜像 coreSpawnedChildrenMirror）。
// 覆盖：① enqueue 时对账僵尸 current 释放；② 死子进程队首不调 handler 直 settle；
// ③ 镜像无记录不动（fail-open）；④ childPid 缺失不参与对账；⑤ info 观测档日志。
// 两个对账点的推进都归 settleItem（#19 单一推进点语义不变）。
// ============================================================

describe("DialogGlobalQueue — 镜像对账（抗队头阻塞）", () => {
  it("enqueue 时 current 的 childPid 在镜像已置死 → settle cancelled 释放，新请求立即推进", async () => {
    // 事实演化建模：z1 入队时 child 还活着（dialog 已转发、handler 挂在等用户输入），
    // 随后镜像置死（宿主侧 killRecordChildWithEscalation 不经 notifyChildProcessExited——
    // SR-4 事件通道未触发清理，z1 成僵尸），下一个入队触发对账释放。
    const exited = new Set<number>();
    const queue = new DialogGlobalQueue((pid) => exited.has(pid));
    const zombieHandler = vi.fn((): Promise<UiResponse> => new Promise<UiResponse>(() => {}));
    const liveHandler = vi.fn(async (): Promise<UiResponse> => ({ value: "live" }));

    const pZombie = queue.enqueue(dialogReq("z1"), zombieHandler, { child: { pid: 42001 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(zombieHandler).toHaveBeenCalledTimes(1);

    exited.add(42001); // 镜像置死（迟到的死亡事实）

    // 新请求入队触发对账：僵尸 current 被释放，l1 立即上队首
    const pLive = queue.enqueue(dialogReq("l1"), liveHandler, { child: { pid: 42002 } });

    await expect(pZombie).resolves.toEqual({ cancelled: true });
    await vi.advanceTimersByTimeAsync(0);
    await expect(pLive).resolves.toEqual({ value: "live" });
    expect(liveHandler).toHaveBeenCalledTimes(1);
  });

  it("队首项的 childPid 在镜像已置死 → 不调 handler 直接 settle cancelled（死了的子进程的 dialog 不弹给人）", async () => {
    const deadPid = 43001;
    const queue = new DialogGlobalQueue((pid) => pid === deadPid);
    const handler = vi.fn(async (): Promise<UiResponse> => ({ value: "x" }));

    const p = queue.enqueue(dialogReq("d1"), handler, { child: { pid: deadPid } });
    await vi.advanceTimersByTimeAsync(0);

    expect(handler).not.toHaveBeenCalled();
    await expect(p).resolves.toEqual({ cancelled: true });
    expect(queue.size).toBe(0);
  });

  it("镜像无该 pid 记录 → 不动（fail-open 不猜）：僵尸 current 不被释放，新请求仍排队等待", async () => {
    const queue = new DialogGlobalQueue(() => false);
    const zombieHandler = vi.fn((): Promise<UiResponse> => new Promise<UiResponse>(() => {}));
    const nextHandler = vi.fn(async (): Promise<UiResponse> => ({ value: "next" }));

    void queue.enqueue(dialogReq("z1"), zombieHandler, { child: { pid: 44001 } });
    const pNext = queue.enqueue(dialogReq("n1"), nextHandler, { child: { pid: 44002 } });
    await vi.advanceTimersByTimeAsync(0);

    expect(zombieHandler).toHaveBeenCalledTimes(1);
    expect(nextHandler).not.toHaveBeenCalled();
    // 时间流逝不产生推进（无时间判死，ADR-0190）——对账只在入队/取队首两个事实点
    await vi.advanceTimersByTimeAsync(60_000);
    expect(nextHandler).not.toHaveBeenCalled();

    queue.rejectAll(); // 收尾清理，不永挂
    await expect(pNext).resolves.toEqual({ cancelled: true });
  });

  it("pid 复用：同 pid 一死一活（死项先入表）→ 不判死，活子进程的 dialog 照常弹给人", async () => {
    // 镜像按 subagentId 建键、已死条目永久留存，pid 只是可复用的诊断字段：
    // OS 复用 pid 后同一 pid 同时对上旧死条目与复用它的活条目——不能取首个命中判死。
    try {
      coreSpawnedChildrenMirror().register("sa-old", { pid: 47_001, killed: true });
      coreSpawnedChildrenMirror().register("sa-new", { pid: 47_001, killed: false });
      const queue = new DialogGlobalQueue(); // 缺省谓词 = 生产 core 镜像
      const handler = vi.fn(async (): Promise<UiResponse> => ({ value: "alive" }));

      const p = queue.enqueue(dialogReq("reuse"), handler, { child: { pid: 47_001 } });

      await expect(p).resolves.toEqual({ value: "alive" });
      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      _resetCoreSpawnedChildrenMirrorForTest();
    }
  });

  it("childPid 缺失的项不参与对账（查询恒真也不拦）", async () => {
    const queue = new DialogGlobalQueue(() => true);
    const handler = vi.fn(async (): Promise<UiResponse> => ({ value: "x" }));

    const p = queue.enqueue(dialogReq("no-pid"), handler);
    await vi.advanceTimersByTimeAsync(0);

    expect(handler).toHaveBeenCalledTimes(1);
    await expect(p).resolves.toEqual({ value: "x" });
  });

  it("观测档日志：enqueue / head start / settle 走 info（人机交互事件，低频必落），payload 含 id/childPid/outcome", async () => {
    const queue = new DialogGlobalQueue();
    const handler = vi.fn(async (): Promise<UiResponse> => ({ value: "ok" }));

    const p = queue.enqueue(dialogReq("r1"), handler, { child: { pid: 45001 } });
    await vi.advanceTimersByTimeAsync(0);
    await expect(p).resolves.toEqual({ value: "ok" });

    const infoMsgs = loggerMock.info.mock.calls.map((c) => c[0]);
    expect(infoMsgs).toContain("dialog queue enqueue");
    expect(infoMsgs).toContain("dialog queue head start");
    expect(infoMsgs).toContain("dialog queue settle");
    const settleCall = loggerMock.info.mock.calls.find((c) => c[0] === "dialog queue settle");
    expect(settleCall?.[1]?.detail).toMatchObject({ id: "r1", childPid: 45001, outcome: "value" });
    // mirror 释放的对账 settle 带 reason 标记（区分用户取消与对账取消）
    const deadQueue = new DialogGlobalQueue((pid) => pid === 46001);
    const deadHandler = vi.fn(async (): Promise<UiResponse> => ({ value: "x" }));
    await expect(
      deadQueue.enqueue(dialogReq("d1"), deadHandler, { child: { pid: 46001 } }),
    ).resolves.toEqual({ cancelled: true });
    const skippedCall = loggerMock.info.mock.calls.find((c) => c[0] === "dialog queue head skipped (child exited by mirror)");
    expect(skippedCall).toBeDefined();
    const skippedSettle = loggerMock.info.mock.calls.filter((c) => c[0] === "dialog queue settle").at(-1);
    expect(skippedSettle?.[1]?.detail).toMatchObject({ reason: "child-exited-by-mirror", outcome: "cancelled" });
  });
});
