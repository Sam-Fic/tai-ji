import { describe, expect, it } from "vitest";
import { causedByEquals, normalizeCausedBy } from "../domain/causal-edge.ts";

describe("normalizeCausedBy", () => {
  it("undefined 原样返回 undefined（未采集与根步骤区分）", () => {
    expect(normalizeCausedBy(undefined)).toBeUndefined();
  });

  it("空数组返回新空数组而非 undefined（已采集但无上游）", () => {
    const out = normalizeCausedBy([]);
    expect(out).toEqual([]);
    expect(out).not.toBeUndefined();
  });

  it("去重并升序排序，不修改入参数组", () => {
    const input = [5, 1, 3, 1, 0, 5];
    const snapshot = [...input];
    expect(normalizeCausedBy(input)).toEqual([0, 1, 3, 5]);
    expect(input).toEqual(snapshot);
  });

  it("过滤负数、非整数与非有限数；全部非法时仍返回空数组", () => {
    expect(normalizeCausedBy([-2, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2, 0])).toEqual([0, 2]);
    expect(normalizeCausedBy([-1, 2.5])).toEqual([]);
  });
});

describe("causedByEquals", () => {
  it("undefined 只等于 undefined；与空数组不等价", () => {
    expect(causedByEquals(undefined, undefined)).toBe(true);
    expect(causedByEquals(undefined, [])).toBe(false);
    expect(causedByEquals([], undefined)).toBe(false);
    expect(causedByEquals([], [])).toBe(true);
  });

  it("两侧归一化后按元素比较（顺序差异与重复项不影响相等）", () => {
    expect(causedByEquals([3, 1, 3], [1, 3])).toBe(true);
    expect(causedByEquals([1], [1, 2])).toBe(false);
    expect(causedByEquals([1, 4], [1, 3])).toBe(false);
  });
});
