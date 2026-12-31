// toErrorMessage 单测：错误文本归一的各形态（Error / 对象 / 循环引用 / 标量）。

import { describe, expect, it } from "vitest";

import { toErrorMessage } from "../error-message.ts";
import {
  AGENT_EVENT_TYPE_NAMES,
  FAILURE_CAUSE_CLOSED_KINDS,
  FAILURE_CAUSE_KINDS_BY_CLASS,
} from "../../execution/pi/types.ts";

describe("toErrorMessage", () => {
  it("Error 实例 → message", () => {
    expect(toErrorMessage(new Error("boom"))).toBe("boom");
  });

  it("字符串 → 原样", () => {
    expect(toErrorMessage("plain")).toBe("plain");
  });

  it("number / boolean / undefined / null → String 化", () => {
    expect(toErrorMessage(42)).toBe("42");
    expect(toErrorMessage(true)).toBe("true");
    expect(toErrorMessage(undefined)).toBe("undefined");
    expect(toErrorMessage(null)).toBe("null");
  });

  it("普通对象 → JSON.stringify", () => {
    expect(toErrorMessage({ code: "EACCES" })).toBe('{"code":"EACCES"}');
  });

  it("循环引用对象 → JSON 失败降级 String(e)", () => {
    const circular: Record<string, unknown> = { name: "cyclic" };
    circular["self"] = circular;
    expect(toErrorMessage(circular)).toBe("[object Object]");
  });
});

// 事件与失败因词表锁单测：AGENT_EVENT_TYPE_NAMES / FAILURE_CAUSE 闭集词表的完整性
// （词表常量是协议可观测面——新增事件类型漏登记词表即消费方断链，这里锁守恒）。

describe("AgentEvent 类型词表", () => {
  it("AGENT_EVENT_TYPE_NAMES 闭集登记（与 AgentEvent 联合成员一一对应）", () => {
    expect(AGENT_EVENT_TYPE_NAMES).toEqual([
      "tool_start",
      "tool_end",
      "text_delta",
      "thinking_delta",
      "turn_end",
      "message_end",
      "compaction",
      "activity",
      "error",
      "armed",
      "auto_retry",
    ]);
  });
});

describe("FailureCause kind 词表", () => {
  it("closed kinds 封闭集（engine_* 开放族除外）", () => {
    expect(FAILURE_CAUSE_CLOSED_KINDS).toEqual([
      "rate_limited",
      "protocol_unsupported",
      "turn_budget_exhausted",
      "timeout",
      "no_deliverable",
      "cancelled",
    ]);
  });

  it("按 class 分组的 kinds 与封闭集守恒（并集相等，无遗漏无重复）", () => {
    const grouped = Object.values(FAILURE_CAUSE_KINDS_BY_CLASS).flat();
    expect(grouped).toHaveLength(FAILURE_CAUSE_CLOSED_KINDS.length);
    expect([...grouped].sort()).toEqual([...FAILURE_CAUSE_CLOSED_KINDS].sort());
  });

  it("四个 class 分组齐全（provider/harness/agent/user）", () => {
    expect(Object.keys(FAILURE_CAUSE_KINDS_BY_CLASS).sort()).toEqual(["agent", "harness", "provider", "user"]);
  });
});
