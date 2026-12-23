// src/__tests__/ui-interaction-model.test.ts
//
// W1 红灯测试：ui-interaction-model.ts — method 交互模型分类。
//
// 测试对象：extensions/universal/subagent-workflow/src/execution/ui-interaction-model.ts（新建）
// 契约来源：.fix-plans/00-master-summary.md §一 冲突 2「维度 1：透传判定规则」
//
// isDialogMethod(method):
//   - dialog（占输入焦点，等响应，需透传+排队）：select / confirm / input / editor → true
//   - fire-and-forget（纯展示/写入，不等响应）：notify / setStatus / setWidget /
//     setTitle / set_editor_text / 未知 method → false
//
// 红灯原因：ui-interaction-model.ts 尚未创建，import 失败。

import { describe, expect, it } from "vitest";

import { DIALOG_METHODS as SDK_DIALOG_METHODS } from "@zhushanwen/subagent-engine-sdk";
import { EXTENSION_INTERACT_METHODS } from "@taiji/shared";

import { isDialogMethod } from "../ui/ui-interaction-model.ts";

describe("isDialogMethod — dialog 类 method（占输入焦点）", () => {
  it("select → true（含 ask_user channel 借道 select）", () => {
    expect(isDialogMethod("select")).toBe(true);
  });

  it("confirm → true", () => {
    expect(isDialogMethod("confirm")).toBe(true);
  });

  it("input → true", () => {
    expect(isDialogMethod("input")).toBe(true);
  });

  it("editor → true", () => {
    expect(isDialogMethod("editor")).toBe(true);
  });
});

describe("isDialogMethod — fire-and-forget 类 method（纯展示/写入）", () => {
  it("notify → false", () => {
    expect(isDialogMethod("notify")).toBe(false);
  });

  it("setStatus → false", () => {
    expect(isDialogMethod("setStatus")).toBe(false);
  });

  it("setWidget → false（含 gui_widget channel 借道 setWidget）", () => {
    expect(isDialogMethod("setWidget")).toBe(false);
  });

  it("setTitle → false", () => {
    expect(isDialogMethod("setTitle")).toBe(false);
  });

  it("set_editor_text → false", () => {
    expect(isDialogMethod("set_editor_text")).toBe(false);
  });
});

describe("isDialogMethod — 未知 method 默认 fire-and-forget", () => {
  it("未知 method 名 → false（未来 Pi 新增 method 不误判为 dialog）", () => {
    expect(isDialogMethod("some_future_method")).toBe(false);
  });

  it("空字符串 → false", () => {
    expect(isDialogMethod("")).toBe(false);
  });
});

// 跨包 SSOT 对拍锁（dmg-r1-15）：SDK 的 DIALOG_METHODS（host/askUser ack 分岔与 L1/L2
// 排队判据）与 shared EXTENSION_INTERACT_METHODS（ExtensionInteractMethod 类型载体、
// 移动壳 dialog 词表来源）必须是同一集合——shared 扩型（新增第 5 个 dialog method）
// 而 SDK 漏同步时，SDK 侧会静默把它归入 fire-and-forget（不发第一段 ack、不串行排队）。
describe("DIALOG_METHODS 跨包 SSOT 对拍（SDK ui-types ↔ shared ExtensionInteractMethod）", () => {
  it("两侧 dialog method 集合逐项一致（shared 扩型时 SDK 必须同批同步）", () => {
    expect([...SDK_DIALOG_METHODS].sort()).toEqual([...EXTENSION_INTERACT_METHODS].sort());
  });

  it("isDialogMethod 对 shared 全集为 true、对非 dialog method 为 false", () => {
    for (const m of EXTENSION_INTERACT_METHODS) {
      expect(isDialogMethod(m)).toBe(true);
    }
    for (const m of ["notify", "setStatus", "setWidget", "setTitle", "set_editor_text", "wizard"]) {
      expect(isDialogMethod(m)).toBe(false);
    }
  });
});
