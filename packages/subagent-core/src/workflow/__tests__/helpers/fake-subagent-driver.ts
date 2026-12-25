/**
 * workflow 测试基建：假 subagent / effect 派发驱动（B3 G3-3）。
 *
 * 语义：dispatch 记录调用并返回一个挂起的 Promise<StepOutcomeEnvelope>（callId 单调
 * 递增，reset 也不回收，避免旧 callId 命中新派发）；调用方用 settle / fail 按 callId
 * 结算对应 Promise。waitForPending 是纯事件驱动的 notifier（内部只排 resolve / reject
 * 回调，零 setTimeout / 零轮询 / 零 sleep）：等到在途派发数 >= count（缺省 1）即 resolve。
 *
 * settle / fail 对未知 callId 抛错（fail-visible：结算一个不存在或已结算的派发属于
 * 测试自身接线错误，静默忽略会掩盖断言失配）。fail(callId, error) 解析为
 * { ok:false, error } 信封而不是 reject Promise——StepOutcomeEnvelope 的失败语义就是
 * 信封（与 agent() / effect() 返回值一致）。
 *
 * reset 语义：清空记录与在途项；在途派发以 { ok:false, error:{ code:"aborted",
 * message:"fake driver reset" } } 结算（调用方 await 不会悬挂）；等待中的
 * waitForPending 以 Error reject（被清空的在途项永远无法满足等待条件，拒绝对测试
 * 失败可见）。
 */

import type { StepOutcomeEnvelope } from "../../domain/types.ts";

/** 一次派发请求（agent 或 effect 两条通道）。 */
export type FakeSubagentDispatchRequest =
  | { kind: "agent"; opts: unknown }
  | { kind: "effect"; name: string; input: unknown };

/** 一条已记录的派发（callId + 原始请求）。 */
export type FakeSubagentDispatch = {
  callId: number;
  request: FakeSubagentDispatchRequest;
};

/** 假派发驱动契约（B4 引擎测试消费面；真实实现与假实现同形）。 */
export interface FakeSubagentDriver { // oe-exempt:20261221:framework:B3 测试基建双实现契约（真实/假驱动消费面，单实现常态）
  dispatch(request: FakeSubagentDispatchRequest): Promise<StepOutcomeEnvelope>;
  /** 当前在途派发的 callId（按派发顺序）。 */
  readonly pendingCallIds: readonly number[];
  /** 已记录的全部派发（按派发顺序；reset 清空）。 */
  readonly calls: readonly FakeSubagentDispatch[];
  settle(callId: number, envelope: StepOutcomeEnvelope): void;
  fail(callId: number, error: { code: string; message: string }): void;
  /** 等到在途派发数 >= count（缺省 1）；已满足则立即 resolve。 */
  waitForPending(count?: number): Promise<void>;
  reset(): void;
}

type PendingWaiter = {
  count: number;
  resolve: () => void;
  reject: (error: Error) => void;
};

type PendingDispatch = {
  request: FakeSubagentDispatchRequest;
  resolve: (envelope: StepOutcomeEnvelope) => void;
};

/** 创建假派发驱动（每个测试用例独立实例，无共享状态）。 */
export function createFakeSubagentDriver(): FakeSubagentDriver {
  let nextCallId = 1;
  const pending = new Map<number, PendingDispatch>();
  const dispatched: FakeSubagentDispatch[] = [];
  const waiters: PendingWaiter[] = [];

  const notifyWaiters = (): void => {
    const remaining: PendingWaiter[] = [];
    for (const waiter of waiters) {
      if (pending.size >= waiter.count) waiter.resolve();
      else remaining.push(waiter);
    }
    waiters.length = 0;
    waiters.push(...remaining);
  };

  const settle = (callId: number, envelope: StepOutcomeEnvelope): void => {
    const entry = pending.get(callId);
    if (entry === undefined) {
      throw new Error(`fake-subagent-driver: no pending dispatch for callId ${callId}`);
    }
    pending.delete(callId);
    entry.resolve(envelope);
  };

  return {
    dispatch(request: FakeSubagentDispatchRequest): Promise<StepOutcomeEnvelope> {
      const callId = nextCallId;
      nextCallId += 1;
      const promise = new Promise<StepOutcomeEnvelope>((resolve) => {
        pending.set(callId, { request, resolve });
      });
      dispatched.push({ callId, request });
      notifyWaiters();
      return promise;
    },

    get pendingCallIds(): readonly number[] {
      return [...pending.keys()];
    },

    get calls(): readonly FakeSubagentDispatch[] {
      return dispatched.map((entry) => ({ callId: entry.callId, request: entry.request }));
    },

    settle,

    fail(callId: number, error: { code: string; message: string }): void {
      settle(callId, { ok: false, error: { code: error.code, message: error.message } });
    },

    waitForPending(count = 1): Promise<void> {
      if (pending.size >= count) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        waiters.push({ count, resolve, reject });
      });
    },

    reset(): void {
      const entries = [...pending.values()];
      pending.clear();
      const resetEnvelope: StepOutcomeEnvelope = {
        ok: false,
        error: { code: "aborted", message: "fake driver reset" },
      };
      for (const entry of entries) entry.resolve(resetEnvelope);
      const pendingWaiters = [...waiters];
      waiters.length = 0;
      for (const waiter of pendingWaiters) {
        waiter.reject(new Error("fake-subagent-driver: reset while waiting for pending dispatches"));
      }
      dispatched.length = 0;
    },
  };
}
