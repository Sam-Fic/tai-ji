/**
 * W4 host-bridge 合包工具面回归（case-h-host-bridge-tool-surface-01）：
 * - 根工厂（子开关全开）：artifact 4 个 deferred 工具经 ARTIFACT_MARKER 注册；内部命令与
 *   system-prompt 注入 hook 恒在
 * - artifact 关 → 4 工具不注册，内部命令与 system-prompt 注入仍在
 * - trace 关 → trace 专属事件订阅（turn_start / session_before_switch）不注册，其余仍在
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

const featureState = { trace: true, artifact: true };

vi.mock("@zhushanwen/pi-ext-kit/config", () => ({
  isFeatureEnabled: (pkg: string, id: string, defaultEnabled: boolean) => {
    if (pkg !== "@zhushanwen/pi-host-bridge") return defaultEnabled;
    const v = (featureState as Record<string, boolean>)[id];
    return typeof v === "boolean" ? v : defaultEnabled;
  },
}));

import piHostBridgeExtension from "../../index.ts";

interface CapturedTool {
  name: string;
  exposure?: string;
}

function makePi() {
  const tools = new Map<string, CapturedTool>();
  const commands = new Set<string>();
  const events = new Set<string>();
  const pi = {
    registerTool: (tool: CapturedTool) => {
      tools.set(tool.name, tool);
    },
    registerCommand: (name: string) => {
      commands.add(name);
    },
    registerMessageRenderer: () => {},
    on: (event: string) => {
      events.add(event);
    },
    appendEntry: () => {},
    sendMessage: () => {},
    getCommands: () => [],
    getAllTools: () => [],
    getActiveTools: () => [],
    setActiveTools: () => {},
  } as unknown as ExtensionAPI;
  return { pi, tools, commands, events };
}

describe("W4 pi-host-bridge 合并包工具面", () => {
  it("子开关全开：4 个 artifact_* deferred 工具 + 4 个内部命令（含 Host Bridge bootstrap） + 恒在 hook", () => {
    featureState.trace = true;
    featureState.artifact = true;
    const { pi, tools, commands, events } = makePi();
    piHostBridgeExtension(pi);

    expect(Object.fromEntries([...tools].map(([name, t]) => [name, t.exposure ?? "direct"]))).toEqual({
      artifact_register: "deferred",
      artifact_present: "deferred",
      artifact_comments_list: "deferred",
      artifact_comment_respond: "deferred",
    });
    expect([...commands].sort()).toEqual([
      "__taiji_cross_session_send__",
      "__taiji_get_system_prompt__",
      "__taiji_host_bridge_bootstrap__",
      "__taiji_nav__",
    ]);
    expect(commands.has("__taiji_compact__")).toBe(false);
    expect(events.has("before_agent_start")).toBe(true);
    expect(events.has("context")).toBe(true);
    expect(events.has("session_start")).toBe(true);
    expect(events.has("turn_start")).toBe(true);
    expect(events.has("session_before_switch")).toBe(true);
  });

  it("artifact 关：4 工具不注册，内部命令与 system-prompt 注入仍在", () => {
    featureState.trace = true;
    featureState.artifact = false;
    const { pi, tools, commands, events } = makePi();
    piHostBridgeExtension(pi);

    expect(tools.size).toBe(0);
    expect(commands.has("__taiji_get_system_prompt__")).toBe(true);
    expect(events.has("before_agent_start")).toBe(true);
    expect(events.has("context")).toBe(true);
    expect(events.has("turn_start")).toBe(true);
  });

  it("trace 关：trace 专属事件订阅不注册，artifact 工具与内部命令仍在", () => {
    featureState.trace = false;
    featureState.artifact = true;
    const { pi, tools, commands, events } = makePi();
    piHostBridgeExtension(pi);

    expect(events.has("session_before_switch")).toBe(false);
    expect(events.has("turn_start")).toBe(false);
    expect(tools.size).toBe(4);
    expect(commands.has("__taiji_get_system_prompt__")).toBe(true);
    expect(events.has("before_agent_start")).toBe(true);
  });
});
