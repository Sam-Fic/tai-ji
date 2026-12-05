// src/host/__tests__/discovery-agent-dirs-mock.test.ts
//
// pi-host 的 taiji 设置页两槽（DISCOVERY_AGENT_DIRS_ENV）注入解析的 mock 型单测
// （默认档收集；本体与一阶本地 import 零 mkdtemp——不入 fs 池。真实 pi 进程会话形态
// 由 integration 组 pi-host.test.ts 承担）。
//
// 覆盖面 = discoveryAgentRoots 全分支（env 缺省 / JSON 损坏 / 非数组 / 条目非法丢弃 /
// global→user-discovery 与 project→project-discovery 映射）+ agentDirKindRoots 的
// agents-kind 消费点（workflows-kind 不消费两槽）。
//
// IO 边界 mock：getAgentDir 钉死不存在路径（skillRoots / engineRoots / npm 根探测
// existsSync 恒 false，扫描面只剩注入根与不存在目录——零真实 fs 依赖）。

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

const piMock = vi.hoisted(() => ({ agentDir: "/tmp/pi-host-mock-agent" }));

vi.mock("@earendil-works/pi-coding-agent", () => ({ getAgentDir: () => piMock.agentDir }));

import { createPiHostServices, DISCOVERY_AGENT_DIRS_ENV } from "../pi-host.ts";

const ENV_KEY = DISCOVERY_AGENT_DIRS_ENV;

beforeEach(() => {
  delete process.env[ENV_KEY];
});

afterEach(() => {
  delete process.env[ENV_KEY];
});

describe("pi-host discoveryAgentRoots：TAIJI_AGENT_DISCOVERY_AGENT_DIRS 两槽解析（mock 型）", () => {
  it("env 缺省 → agents discoveryRoots 不含两槽（零注入零扫描）", () => {
    const roots = createPiHostServices().discoveryRoots().agents ?? [];
    expect(roots.some((r) => r.source === "user-discovery" || r.source === "project-discovery")).toBe(false);
  });

  it("合法两槽注入 → global 映射 user-discovery、project 映射 project-discovery，序在 user-pi 之前", () => {
    process.env[ENV_KEY] = JSON.stringify([
      { path: "/discovery/global-a", scope: "global" },
      { path: "/discovery/project-b", scope: "project" },
    ]);
    const roots = createPiHostServices().discoveryRoots().agents ?? [];
    expect(roots[0]).toEqual({ dir: "/discovery/global-a", source: "user-discovery" });
    expect(roots[1]).toEqual({ dir: "/discovery/project-b", source: "project-discovery" });
    // 两槽排最前 = 低优先级端（<agentDir>/agents 强制目录遮蔽语义）
    const userPiIdx = roots.findIndex((r) => r.source === "user-pi");
    expect(userPiIdx).toBeGreaterThan(1);
  });

  it("JSON 损坏 → 整体忽略（warn 后返回空，不抛）", () => {
    process.env[ENV_KEY] = "not-json{{{";
    const roots = createPiHostServices().discoveryRoots().agents ?? [];
    expect(roots.some((r) => r.source === "user-discovery" || r.source === "project-discovery")).toBe(false);
  });

  it("非 JSON 数组 → 整体忽略", () => {
    process.env[ENV_KEY] = JSON.stringify({ path: "/x", scope: "global" });
    const roots = createPiHostServices().discoveryRoots().agents ?? [];
    expect(roots.some((r) => r.source === "user-discovery" || r.source === "project-discovery")).toBe(false);
  });

  it("非法条目丢弃（相对路径 / scope 越界 / path 缺失），合法条目保留", () => {
    process.env[ENV_KEY] = JSON.stringify([
      { path: "relative/path", scope: "global" },
      { path: "/ok/path", scope: "beyond" },
      { scope: "global" },
      { path: "/ok/kept", scope: "global" },
    ]);
    const roots = createPiHostServices().discoveryRoots().agents ?? [];
    const discovery = roots.filter((r) => r.source === "user-discovery" || r.source === "project-discovery");
    expect(discovery).toEqual([{ dir: "/ok/kept", source: "user-discovery" }]);
  });

  it("workflows kind 不消费两槽（env 在场也不进 workflows discoveryRoots）", () => {
    process.env[ENV_KEY] = JSON.stringify([{ path: "/discovery/only-agents", scope: "global" }]);
    const roots = createPiHostServices().discoveryRoots().workflows ?? [];
    expect(roots.some((r) => r.source === "user-discovery" || r.source === "project-discovery")).toBe(false);
  });
});
