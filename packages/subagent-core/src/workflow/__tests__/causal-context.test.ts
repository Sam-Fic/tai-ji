import { AsyncLocalStorage } from "node:async_hooks";

import { describe, expect, it } from "vitest";

import { translateCausedBy } from "../engine/causal-translate.ts";
import { buildCausalPrelude, readCausalCallIds } from "../sandbox/causal-context.ts";

describe("readCausalCallIds", () => {
  it("没有因果 store 或根哨兵时返回空数组，不虚报上游 callId", () => {
    expect(readCausalCallIds(undefined)).toEqual([]);
    expect(readCausalCallIds({ cause: 0 })).toEqual([]);
  });

  it("已有直接前驱时返回单值前驱 callId", () => {
    expect(readCausalCallIds({ cause: 7 })).toEqual([7]);
  });
});

describe("translateCausedBy", () => {
  it("把可解析 callId 映射为升序去重的 stepIndex，并忽略无法解析项", () => {
    expect(translateCausedBy([3, 1, 3], (callId) => callId - 1)).toEqual([0, 2]);
    const mapping = new Map<number, number>([[5, 3], [2, 1]]);
    expect(translateCausedBy([5, 2, 99, 2], (callId) => mapping.get(callId))).toEqual([1, 3]);
  });

  it("空输入返回空数组；非空输入全部无法解析时返回 undefined", () => {
    expect(translateCausedBy([], (callId) => callId)).toEqual([]);
    expect(translateCausedBy([1, 2], () => undefined)).toBeUndefined();
  });

  it("非法解析结果不作为有效 stepIndex 混入", () => {
    const invalid: Array<number | undefined> = [-1, 1.5, Number.NaN, undefined, 2];
    expect(translateCausedBy([1, 2, 3, 4, 5], (callId) => invalid[callId - 1])).toEqual([2]);
  });
});

describe("buildCausalPrelude", () => {
  it("生成自包含 ALS 代码：根调用读取为空，结算后同一上下文链读到已结算 callId", () => {
    const factory = new Function(
      "require",
      `${buildCausalPrelude(1)}\nreturn { als: __causalAls, begin: __causalBeginCall, settle: __causalSettleCall };`,
    );
    const runtime = factory((id: string) => {
      if (id !== "node:async_hooks") throw new Error(`unexpected module ${id}`);
      return { AsyncLocalStorage };
    }) as {
      als: AsyncLocalStorage<{ cause: number }>;
      begin: () => { store: { cause: number }; causedByCallIds: number[] };
      settle: (store: { cause: number }, callId: number) => void;
    };

    runtime.als.run({ cause: 0 }, () => {
      const rootCall = runtime.begin();
      expect(rootCall.causedByCallIds).toEqual([]);
      expect(runtime.als.getStore()).toBe(rootCall.store);
      runtime.settle(rootCall.store, 11);
      expect(runtime.begin().causedByCallIds).toEqual([11]);
    });
  });
});
