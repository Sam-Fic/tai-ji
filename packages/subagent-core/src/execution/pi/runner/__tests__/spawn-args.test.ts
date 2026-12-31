// spawn-args 纯函数段单测：schema env 注入（大小校验 fail-fast）+ SdkEvent 翻译纯函数。
// 零子进程：buildEnvBlock 的 git 探针不在本文件范围（真进程形态归集成档）。

import { describe, expect, it } from "vitest";

import { SCHEMA_ENV_MAX_BYTES, SCHEMA_ENV_VAR } from "../constants.ts";
import {
  applySchemaEnvToChildEnv,
  mapAssistantMessageDelta,
  resolveToolEndArgs,
} from "../spawn-args.ts";

describe("applySchemaEnvToChildEnv", () => {
  it("schemaJson 在场 → 注入 PI_WORKFLOW_SCHEMA", () => {
    const childEnv: Record<string, string> = {};
    applySchemaEnvToChildEnv(childEnv, '{"type":"object"}');
    expect(childEnv[SCHEMA_ENV_VAR]).toBe('{"type":"object"}');
  });

  it("schemaJson 缺席/空串 → 不注入不覆盖", () => {
    const childEnv: Record<string, string> = { KEEP: "1" };
    applySchemaEnvToChildEnv(childEnv, undefined);
    applySchemaEnvToChildEnv(childEnv, "");
    expect(childEnv).toEqual({ KEEP: "1" });
    expect(childEnv[SCHEMA_ENV_VAR]).toBeUndefined();
  });

  it("超 SCHEMA_ENV_MAX_BYTES → fail-fast 抛错（E2BIG 防线，指引精简 schema）", () => {
    const childEnv: Record<string, string> = {};
    const oversized = "x".repeat(SCHEMA_ENV_MAX_BYTES + 1);
    expect(() => applySchemaEnvToChildEnv(childEnv, oversized)).toThrow(/schema env too large/);
    expect(childEnv[SCHEMA_ENV_VAR]).toBeUndefined();
  });

  it("恰好等于上限 → 放行（边界不误伤）", () => {
    const childEnv: Record<string, string> = {};
    const exact = "x".repeat(SCHEMA_ENV_MAX_BYTES);
    expect(() => applySchemaEnvToChildEnv(childEnv, exact)).not.toThrow();
    expect(childEnv[SCHEMA_ENV_VAR]).toHaveLength(SCHEMA_ENV_MAX_BYTES);
  });
});

describe("mapAssistantMessageDelta（SdkEvent 翻译纯函数）", () => {
  it("text_delta / thinking_delta 分流；delta 缺省补空串", () => {
    expect(mapAssistantMessageDelta({ type: "text_delta", delta: "abc" })).toEqual({ type: "text_delta", delta: "abc" });
    expect(mapAssistantMessageDelta({ type: "thinking_delta" })).toEqual({ type: "thinking_delta", delta: "" });
  });

  it("toolcall_delta 等其他事件不混入 text stream → null", () => {
    expect(mapAssistantMessageDelta({ type: "toolcall_delta", delta: "x" })).toBeNull();
    expect(mapAssistantMessageDelta({})).toBeNull();
  });

  it("text_delta 无 delta → 不产事件（undefined 不可达 delta 通道）", () => {
    expect(mapAssistantMessageDelta({ type: "text_delta" })).toBeNull();
  });
});

describe("resolveToolEndArgs（tool_end args 回填）", () => {
  it("tool_end 缺 args → 用 tool_start 寄存的 args 回填并消费（delete 语义）", () => {
    const pendingTools = new Map<string, { toolName: string; args?: unknown }>([
      ["call-1", { toolName: "bash", args: { cmd: "ls" } }],
    ]);
    expect(resolveToolEndArgs({ type: "tool_execution_end", toolCallId: "call-1" }, pendingTools)).toEqual({ cmd: "ls" });
    expect(pendingTools.has("call-1")).toBe(false);
  });

  it("tool_end 自带 args → 优先自带；寄存表照常消费", () => {
    const pendingTools = new Map<string, { toolName: string; args?: unknown }>([
      ["call-1", { toolName: "bash", args: { stale: true } }],
    ]);
    expect(resolveToolEndArgs({ type: "tool_execution_end", toolCallId: "call-1", args: { fresh: true } }, pendingTools)).toEqual({ fresh: true });
    expect(pendingTools.has("call-1")).toBe(false);
  });

  it("未登记的 toolCallId → undefined（无寄存可回填）；无 toolCallId 时原样透传 args", () => {
    expect(resolveToolEndArgs({ type: "tool_execution_end", toolCallId: "ghost" }, new Map())).toBeUndefined();
    expect(resolveToolEndArgs({ type: "tool_execution_end", args: { direct: 1 } }, new Map())).toEqual({ direct: 1 });
  });
});
