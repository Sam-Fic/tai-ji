import { describe, expect, it } from "vitest";

import {
  NODE_EXEC_ENV,
  NODE_EXEC_RUN_AS_NODE_ENV,
  hostKindOf,
  resolveEngineNodeLaunch,
} from "../node-executor.ts";

describe("resolveEngineNodeLaunch 矩阵", () => {
  it("① pi-extension：仅注入 TAIJI_AGENT_NODE_EXEC → 执行成功（经 hostKindOf 识别）", async () => {
    const env = { [NODE_EXEC_ENV]: "/opt/taiji/node", ELECTRON_RUN_AS_NODE: "0" };
    expect(hostKindOf("pi", env)).toBe("pi-extension");
    const launch = await resolveEngineNodeLaunch({
      hostKind: hostKindOf("pi", env),
      entryPath: "/engines/pi/cli.js",
      args: ["--watch"],
      env,
    });
    expect(launch).toEqual({
      command: "/opt/taiji/node",
      args: ["/engines/pi/cli.js", "--watch"],
      electronRunAsNode: false,
    });
  });

  it("①b pi-extension：私有形态标记键置位 → electronRunAsNode=true（宿主 env 无 ELECTRON_RUN_AS_NODE 本体）", async () => {
    const env = { [NODE_EXEC_ENV]: "/electron/TaiJi", [NODE_EXEC_RUN_AS_NODE_ENV]: "1" };
    const launch = await resolveEngineNodeLaunch({
      hostKind: hostKindOf("pi", env),
      entryPath: "/quota/fetcher.js",
      env,
    });
    expect(launch).toEqual({
      command: "/electron/TaiJi",
      args: ["/quota/fetcher.js"],
      electronRunAsNode: true,
    });
  });

  it("①c pi-extension：仅注入执行器路径（无形态标记键）→ electronRunAsNode=false（开发态真 node）", async () => {
    const env = { [NODE_EXEC_ENV]: "/usr/local/bin/node" };
    const launch = await resolveEngineNodeLaunch({
      hostKind: hostKindOf("pi", env),
      entryPath: "/quota/fetcher.js",
      env,
    });
    expect(launch.electronRunAsNode).toBe(false);
  });

  it("② pi-extension：注入键即用（无旧键回退，单键契约）", async () => {
    const launch = await resolveEngineNodeLaunch({
      hostKind: "pi-extension",
      entryPath: "/cli.mjs",
      env: { [NODE_EXEC_ENV]: "/new/node" },
    });
    expect(launch.command).toBe("/new/node");
    expect(hostKindOf("pi", { [NODE_EXEC_ENV]: "/new/node" })).toBe("pi-extension");
  });

  it("③ pi-extension：新旧键均缺 → engine_not_found code 保留 + 中性 node 执行器文案与 recovery", async () => {
    const err = await resolveEngineNodeLaunch({
      hostKind: "pi-extension",
      entryPath: "/engines/pi/index.js",
      env: {},
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    const nodeErr = err as { code: string; message: string; recovery: string };
    expect(nodeErr.code).toBe("engine_not_found");
    expect(nodeErr.message).toContain("node 执行器未注入");
    expect(nodeErr.message).toContain(NODE_EXEC_ENV);
    expect(nodeErr.recovery).toContain(NODE_EXEC_ENV);
    expect(nodeErr.message.split(": ").slice(1).join(": ")).not.toContain("engine");
    expect(nodeErr.recovery.toLowerCase()).not.toContain("engine");
  });

  it("旧键无兼容回退：仅留旧键 TAIJI_AGENT_ENGINE_NODE → engine_not_found（单键契约不降级）", async () => {
    const legacyOnly = await resolveEngineNodeLaunch({
      hostKind: "pi-extension",
      entryPath: "/cli.js",
      env: { TAIJI_AGENT_ENGINE_NODE: "/legacy/node" },
    }).catch((e: unknown) => e);
    expect((legacyOnly as { code?: string }).code).toBe("engine_not_found");
    const whitespaceNew = await resolveEngineNodeLaunch({
      hostKind: "pi-extension",
      entryPath: "/cli.js",
      env: { [NODE_EXEC_ENV]: "  " },
    }).catch((e: unknown) => e);
    expect((whitespaceNew as { code?: string }).code).toBe("engine_not_found");
  });

  it("pi-extension：注入执行器路径原样返回（不探针——执行器好坏由 run 后退出/握手链兜底）", async () => {
    const launch = await resolveEngineNodeLaunch({
      hostKind: "pi-extension",
      entryPath: "/engines/pi/index.js",
      env: { [NODE_EXEC_ENV]: "/nonexistent/node" },
    });
    expect(launch.command).toBe("/nonexistent/node");
    expect(launch.args[0]).toBe("/engines/pi/index.js");
  });

  it("② runtime-sidecar：process.execPath 权威 + isElectronHost 决定 RUN_AS_NODE", async () => {
    const launch = await resolveEngineNodeLaunch({
      hostKind: "runtime-sidecar",
      entryPath: "/engines/demo/index.js",
      execPath: process.execPath,
      isElectronHost: true,
    });
    expect(launch.command).toBe(process.execPath);
    expect(launch.args[0]).toBe("/engines/demo/index.js");
    expect(launch.electronRunAsNode).toBe(true);

    const asNode = await resolveEngineNodeLaunch({
      hostKind: "runtime-sidecar",
      entryPath: "/e.js",
      execPath: process.execPath,
      isElectronHost: false,
    });
    expect(asNode.electronRunAsNode).toBe(false);
  });

  it("③ standalone：PATH node 探针通过 → [node, entry]", async () => {
    const launch = await resolveEngineNodeLaunch({
      hostKind: "standalone",
      entryPath: "/engines/pi/index.js",
    });
    expect(launch.command).toBe("node");
    expect(launch.args).toEqual(["/engines/pi/index.js"]);
  });

  it("Windows + .cmd 入口 → 显式 cmd.exe /c + 参数数组（禁 shell:true 形态）", async () => {
    const launch = await resolveEngineNodeLaunch({
      hostKind: "standalone",
      entryPath: "C:\\engines\\demo\\tool-runner.cmd",
      args: ["--x"],
      platform: "win32",
    });
    expect(launch).toEqual({
      command: "cmd.exe",
      args: ["/c", "C:\\engines\\demo\\tool-runner.cmd", "--x"],
      electronRunAsNode: false,
    });
  });
});

describe("hostKindOf（宿主自由字符串归一）", () => {
  it("runtime* → runtime-sidecar（优先于 node exec env）", () => {
    expect(hostKindOf("runtime", { [NODE_EXEC_ENV]: "/node" })).toBe("runtime-sidecar");
  });

  it("env 带 TAIJI_AGENT_NODE_EXEC → pi-extension（旧键不再识别）", () => {
    expect(hostKindOf("pi", { [NODE_EXEC_ENV]: process.execPath })).toBe("pi-extension");
    expect(hostKindOf("pi", { TAIJI_AGENT_ENGINE_NODE: process.execPath })).toBe("standalone");
  });

  it("其余（standalone pi / zsw，无注入或全空白）→ standalone", () => {
    expect(hostKindOf("pi", {})).toBe("standalone");
    expect(hostKindOf("zsw", { [NODE_EXEC_ENV]: " " })).toBe("standalone");
  });
});
