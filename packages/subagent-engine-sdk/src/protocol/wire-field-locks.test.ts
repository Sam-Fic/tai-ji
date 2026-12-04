// src/protocol/wire-field-locks.test.ts
//
// U3 双写禁令类型锁（wire-field-locks.ts）的模块装载测试。
//
// 背景：2026-12-03 裁决把原 src/__tests__ 同名测试迁入 src（类型锁归 typecheck 面），
// 原文件唯一的运行时用例（自比较恒真断言）被裁掉——本文件不是它的复活：断言面收敛为
// 「模块可装载且锁常量为 true」，作用 = ① 模块级 `export const` 在测试装载期求值（类型
// 断言在编译期已由 tsc --noEmit 承担，这里只钉运行时出口形状）；② 覆盖率门对该文件唯一
// 可执行行（常量初始化）的测量需要一次真实模块求值。

import { describe, expect, it } from "vitest";

import { _assertNoDoubleWrite } from "./wire-field-locks.ts";

describe("wire-field-locks：U3 类型锁出口", () => {
  it("锁常量可装载且为 true（类型断言本体由 tsc --noEmit 承担）", () => {
    expect(_assertNoDoubleWrite).toBe(true);
  });
});
