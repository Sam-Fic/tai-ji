// pi-host.test.ts —— pi 壳宿主实现与现行为等价（u0-wire 验收①）。
//
// 三视角：①使用者——discoveryRoots 各 kind 的根清单/顺序/source 标签与
// resource-discovery.ts buildScanTargets（user-pi/npm/npm-dev 段）、
// skill-discovery.ts resolveSkillPath（skills 两根）现推导逐项一致；
// ②构建者——dataRoot/log/countActiveFromEntries/getDeliveryPort 四端口桥接形态；
// ③观察者——getAgentDir 每次现取（PI_CODING_AGENT_DIR 实例隔离切换后重取生效，
// 无模块级缓存）。
//
// mock 策略：pi SDK / pi 宿主协作件全部 vi.mock 工厂覆盖（vitest alias 的
// mocks/ 桩只供其他测试族用，本文件需要可控返回值）。pending-notifications
// mock 返回 {count: n} 形状直接验证「适配读 .count」；pi-delivery-port mock
// 验证 getDeliveryPort 槽访问器透传（unified-delivery 波 2——createDelivery 注入
// 随扩展侧内核部署退役，老能力映射 #7）。

import { join, dirname } from "node:path";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

import { afterEach, beforeEach, afterAll, describe, expect, it, vi } from "vitest";

// ── hoisted mocks（vi.mock 工厂 hoisting 不能引用外部 let/const） ──

const piCodingAgentMock = vi.hoisted(() => ({
  // 与实装版 getAgentDir 的 env 契约一致（PI_CODING_AGENT_DIR 实例隔离优先），
  // 使「env 切换后重取生效」可直接断言；缺省值仅作 fallback。
  getAgentDir: vi.fn(() => process.env.PI_CODING_AGENT_DIR ?? "/mock/default/agent-dir"),
}));

const extensionLoggerMock = vi.hoisted(() => ({
  getLogger: vi.fn(),
}));

const pendingNotificationsMock = vi.hoisted(() => ({
  countActiveFromEntries: vi.fn(),
}));

const deliveryPortMock = vi.hoisted(() => ({
  getDeliveryPort: vi.fn(),
}));

vi.mock("@earendil-works/pi-coding-agent", () => piCodingAgentMock);
vi.mock("@zhushanwen/pi-extension-logger", () => extensionLoggerMock);
vi.mock("@zhushanwen/pi-pending-notifications", () => pendingNotificationsMock);
vi.mock("@zhushanwen/pi-delivery-port", () => deliveryPortMock);

// 端到端用例（P5 staged 入扫描范围）隔离真实用户目录：resource-discovery 用 homedir()
// 推导 user-agents 根（~/.agents/workflows），不 mock 会让「内置条目存在/两次一致」
// 断言依赖本机用户资产状态（resource-discovery.test.ts 同款手法）。
const mockHomeDir = vi.hoisted(() => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  return fs.mkdtempSync(path.join(os.tmpdir(), "pihost-p5-home-"));
});
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => mockHomeDir };
});

import { discoverResources } from "@zhushanwen/subagent-core";
// clearFileCache 仅测试消费（barrel 收窄后的范围外）——测试深路径经 vitest alias 正则
// 重写到 core src 物理路径（B-2/D3 既有先例形态；specifier 不含 src/ 段）
import { clearFileCache } from "@zhushanwen/subagent-core/shared/resource-discovery.ts";

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getLogger } from "@zhushanwen/pi-extension-logger";
import { countActiveFromEntries } from "@zhushanwen/pi-pending-notifications";
import { getDeliveryPort } from "@zhushanwen/pi-delivery-port";

import { createPiHostServices, createPiNotifyDomainPorts, DISCOVERY_AGENT_DIRS_ENV, resolveGrandchildExtensionPaths } from "../pi-host.ts";

beforeEach(() => {
  vi.mocked(getAgentDir).mockClear();
  vi.mocked(getLogger).mockReset();
  vi.mocked(countActiveFromEntries).mockReset();
  vi.mocked(getDeliveryPort).mockReset();
  delete process.env.PI_CODING_AGENT_DIR;
  delete process.env[DISCOVERY_AGENT_DIRS_ENV];
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.PI_CODING_AGENT_DIR;
});

describe("createPiHostServices.discoveryRoots（与现推导逐项一致）", () => {
  // 基线锚点：resource-discovery.ts buildScanTargets（join(agentDir, kind) /
  // join(agentDir, "npm", "node_modules") / join(agentDir, "extensions")）与
  // skill-discovery.ts resolveSkillPath（join(getAgentDir(), "skills") +
  // join(getAgentDir(), "npm/node_modules")）。根列表按优先级低→高排列（D2）。
  const AGENT_DIR = "/fake/agent-dir";
  const argvSaved = process.argv;

  function stubAgentDir(): void {
    vi.mocked(getAgentDir).mockReturnValue(AGENT_DIR);
  }

  beforeEach(() => {
    // 独立 pi 形态基线（argv 无 --extension）：P5 扫描从根源修复后 npm/npm-dev 根的
    // 指向随形态分流——本 describe 全部锚定独立态推导，runner argv 形态不构成
    // 契约，显式固定防漂移（taiji 态断言见下方专属 describe）。
    process.argv = ["node", "/pi", "--mode", "rpc"];
  });

  afterEach(() => {
    process.argv = argvSaved;
  });

  it("agents 四根：user-pi → npm → npm-dev → core 包父目录（C5⑥，source npm 追加末位；无 discovery env 基线）", () => {
    stubAgentDir();
    const roots = createPiHostServices().discoveryRoots?.().agents;

    // 期望的 core 注入根用与 pi-host.ts 相同的锚点解析（./workflows/* 子入口在
    // workspace 与 npm dist 双形态同径；探针证据见 probe-c5.md P1/P3）
    const require = createRequire(import.meta.url);
    const anchor = require.resolve("@zhushanwen/subagent-core/workflows/README.md");
    const coreParent = dirname(dirname(dirname(anchor)));

    expect(roots).toEqual([
      { dir: join(AGENT_DIR, "agents"), source: "user-pi" },
      { dir: join(AGENT_DIR, "npm", "node_modules"), source: "npm" },
      { dir: join(AGENT_DIR, "extensions"), source: "npm-dev" },
      // C5⑥：core 包一级父目录（npm 槽语义：一级子项 = 包目录，无 pi manifest 扫
      // agents/ 约定目录）；追加在既有 npm 根之后——同标签靠后者胜（新版遮蔽旧残留）
      { dir: coreParent, source: "npm" },
    ]);
  });

  it("agents 第 4 根指向 core 包的父目录（其下 subagent-core/agents/ 存在 10 内置角色）", () => {
    stubAgentDir();
    const roots = createPiHostServices().discoveryRoots?.().agents;
    const coreRoot = roots?.[3];

    expect(coreRoot?.source).toBe("npm");
    // 便捷断言：core 包根（注入 dir 的子目录）下 agents/ 真实存在
    expect(existsSync(join(coreRoot!.dir, "subagent-core", "agents"))).toBe(true);
  });

  it("workflows 四根：与 agents 同构，末级目录名切换为 workflows，第 4 根 core 包父目录（P5 staged 副本入扫描范围）", () => {
    stubAgentDir();
    const roots = createPiHostServices().discoveryRoots?.().workflows;

    const require = createRequire(import.meta.url);
    const anchor = require.resolve("@zhushanwen/subagent-core/workflows/README.md");
    const coreParent = dirname(dirname(dirname(anchor)));

    expect(roots).toEqual([
      { dir: join(AGENT_DIR, "workflows"), source: "user-pi" },
      { dir: join(AGENT_DIR, "npm", "node_modules"), source: "npm" },
      { dir: join(AGENT_DIR, "extensions"), source: "npm-dev" },
      // P5：workflows kind 的「刻意不注入」禁区拆除——内置 workflow 随 core 包入
      // 扫描范围（P-C6 裁决见 pi-host.ts 注释）
      { dir: coreParent, source: "npm" },
    ]);
  });

  it("workflows 第 4 根下 subagent-core/workflows/ 存在内置 workflow 脚本（可派发前提）", () => {
    stubAgentDir();
    const roots = createPiHostServices().discoveryRoots?.().workflows;
    const coreRoot = roots?.[3];

    expect(coreRoot?.source).toBe("npm");
    expect(existsSync(join(coreRoot!.dir, "subagent-core", "workflows"))).toBe(true);
  });

  it("skills 两根：user-pi + npm，无 npm-dev（对齐 skill-discovery 现状）", () => {
    stubAgentDir();
    const roots = createPiHostServices().discoveryRoots?.().skills;

    expect(roots).toEqual([
      { dir: join(AGENT_DIR, "skills"), source: "user-pi" },
      { dir: join(AGENT_DIR, "npm", "node_modules"), source: "npm" },
    ]);
  });

  it("每次调用现取 getAgentDir（agentDir 变更后根列表跟随，不缓存）", () => {
    stubAgentDir();
    const first = createPiHostServices().discoveryRoots?.().agents;
    const secondCallDir = "/another/agent-dir";
    vi.mocked(getAgentDir).mockReturnValue(secondCallDir);
    const second = createPiHostServices().discoveryRoots?.().agents;

    expect(second?.[0].dir).toBe(join(secondCallDir, "agents"));
    expect(first?.[0].dir).not.toBe(second?.[0].dir);
  });
});

describe("createPiHostServices.discoveryRoots（agent-dir-bridge：taiji 设置页 agent 扫描目录注入）", () => {
  const AGENT_DIR = "/fake/agent-dir";
  const argvSaved = process.argv;

  function stubAgentDir(): void {
    vi.mocked(getAgentDir).mockReturnValue(AGENT_DIR);
  }

  beforeEach(() => {
    process.argv = ["node", "/pi", "--mode", "rpc"];
    stubAgentDir();
  });

  afterEach(() => {
    process.argv = argvSaved;
    delete process.env[DISCOVERY_AGENT_DIRS_ENV];
  });

  it("env 两条（global+project）→ agents 六根：user-discovery → project-discovery 在最前（低优先级端，强制目录遮蔽 discovery 目录），原四根序不变", () => {
    process.env[DISCOVERY_AGENT_DIRS_ENV] = JSON.stringify([
      { path: "/custom/global-agents", scope: "global" },
      { path: "/proj/.claude/agents", scope: "project" },
    ]);

    const roots = createPiHostServices().discoveryRoots?.().agents;

    const require = createRequire(import.meta.url);
    const anchor = require.resolve("@zhushanwen/subagent-core/workflows/README.md");
    const coreParent = dirname(dirname(dirname(anchor)));

    expect(roots).toEqual([
      { dir: "/custom/global-agents", source: "user-discovery" },
      { dir: "/proj/.claude/agents", source: "project-discovery" },
      { dir: join(AGENT_DIR, "agents"), source: "user-pi" },
      { dir: join(AGENT_DIR, "npm", "node_modules"), source: "npm" },
      { dir: join(AGENT_DIR, "extensions"), source: "npm-dev" },
      { dir: coreParent, source: "npm" },
    ]);
  });

  it("env 内序透传不重排：global 段在前、project 段在后（runtime 已按设置页 LWW 逆序反转，壳只映射标签）", () => {
    process.env[DISCOVERY_AGENT_DIRS_ENV] = JSON.stringify([
      { path: "/g/second", scope: "global" },
      { path: "/g/first", scope: "global" },
      { path: "/p/second", scope: "project" },
      { path: "/p/first", scope: "project" },
    ]);

    const roots = createPiHostServices().discoveryRoots?.().agents ?? [];

    expect(roots.slice(0, 4).map((r) => r.dir)).toEqual(["/g/second", "/g/first", "/p/second", "/p/first"]);
  });

  it("env 只影响 agents kind：workflows 仍四根（env 名即 AGENT_DIRS，workflows 无设置页目录语义）", () => {
    process.env[DISCOVERY_AGENT_DIRS_ENV] = JSON.stringify([{ path: "/custom/global-agents", scope: "global" }]);

    const roots = createPiHostServices().discoveryRoots?.().workflows ?? [];

    expect(roots.map((r) => r.source)).toEqual(["user-pi", "npm", "npm-dev", "npm"]);
  });

  it("坏值防御：非 JSON / 非 JSON 数组整体忽略（warn + 空），非法条目逐条丢弃、合法条目保留", () => {
    const warnFn = vi.fn();
    vi.mocked(getLogger).mockReturnValue({ warn: warnFn, error: vi.fn(), debug: vi.fn() });

    // 非 JSON
    process.env[DISCOVERY_AGENT_DIRS_ENV] = "not-json{";
    expect(createPiHostServices().discoveryRoots?.().agents?.[0].source).toBe("user-pi");

    // 非 JSON 数组
    process.env[DISCOVERY_AGENT_DIRS_ENV] = JSON.stringify({ path: "/x", scope: "global" });
    expect(createPiHostServices().discoveryRoots?.().agents?.[0].source).toBe("user-pi");

    // 非法条目（相对路径 / scope 非法 / path 非字符串）丢弃，合法条目保留
    process.env[DISCOVERY_AGENT_DIRS_ENV] = JSON.stringify([
      { path: "relative/path", scope: "global" },
      { path: "/abs/ok", scope: "galaxy" },
      { path: 42, scope: "global" },
      { path: "/abs/kept", scope: "project" },
    ]);
    const roots = createPiHostServices().discoveryRoots?.().agents ?? [];
    expect(roots.slice(0, 1)).toEqual([{ dir: "/abs/kept", source: "project-discovery" }]);
    expect(warnFn).toHaveBeenCalled();
  });

  it("用户目录不存在也照注入（runtime 已做存在性过滤，壳不二次预检——扫描器对不存在目录静默跳过）", () => {
    process.env[DISCOVERY_AGENT_DIRS_ENV] = JSON.stringify([{ path: "/definitely/missing/dir", scope: "global" }]);

    const roots = createPiHostServices().discoveryRoots?.().agents ?? [];

    expect(roots[0]).toEqual({ dir: "/definitely/missing/dir", source: "user-discovery" });
  });
});

describe("createPiHostServices.discoveryRoots（P5 D4-2 扫描从根源修复：taiji 态形态感知）", () => {
  const AGENT_DIR = "/fake/data-dir/agent";
  const argvSaved = process.argv;

  function stubAgentDir(): void {
    vi.mocked(getAgentDir).mockReturnValue(AGENT_DIR);
  }

  afterEach(() => {
    process.argv = argvSaved;
  });

  /** taiji 宿主注入态 argv（runtime spawn 主 pi 恒带 --extension staged 全量集）。 */
  function withTaijiArgv(fn: () => void): void {
    process.argv = [
      "node", "/pi",
      "--mode", "rpc",
      "--extension", "/staged/resources/extensions/@zhushanwen/pi-subagent-workflow",
    ];
    fn();
  }

  it("taiji 态：npm/npm-dev 根改指 agentDir 父目录（= dataDir，实际安装目录）", () => {
    stubAgentDir();
    withTaijiArgv(() => {
      const roots = createPiHostServices().discoveryRoots?.();
      const installBase = dirname(AGENT_DIR); // /fake/data-dir

      // agents kind
      expect(roots?.agents).toEqual([
        { dir: join(AGENT_DIR, "agents"), source: "user-pi" },
        { dir: join(installBase, "npm", "node_modules"), source: "npm" },
        { dir: join(installBase, "extensions"), source: "npm-dev" },
        expect.objectContaining({ source: "npm" }), // core 根（锚点解析，见独立态用例）
      ]);
      // workflows kind（core 根注入同理）
      expect(roots?.workflows?.slice(0, 3)).toEqual([
        { dir: join(AGENT_DIR, "workflows"), source: "user-pi" },
        { dir: join(installBase, "npm", "node_modules"), source: "npm" },
        { dir: join(installBase, "extensions"), source: "npm-dev" },
      ]);
    });
  });

  it("独立态：npm/npm-dev 根保留 getAgentDir() 派生的 pi 语义根（现状不变）", () => {
    stubAgentDir();
    process.argv = ["node", "/pi", "--mode", "rpc"];
    const roots = createPiHostServices().discoveryRoots?.();

    expect(roots?.agents?.slice(0, 3)).toEqual([
      { dir: join(AGENT_DIR, "agents"), source: "user-pi" },
      { dir: join(AGENT_DIR, "npm", "node_modules"), source: "npm" },
      { dir: join(AGENT_DIR, "extensions"), source: "npm-dev" },
    ]);
    expect(roots?.workflows?.slice(0, 3)).toEqual([
      { dir: join(AGENT_DIR, "workflows"), source: "user-pi" },
      { dir: join(AGENT_DIR, "npm", "node_modules"), source: "npm" },
      { dir: join(AGENT_DIR, "extensions"), source: "npm-dev" },
    ]);
  });

  it("user-pi 根两形态同指 agentDir（taiji 态布局迁移不动 user 级语义）", () => {
    stubAgentDir();
    withTaijiArgv(() => {
      expect(createPiHostServices().discoveryRoots?.().workflows?.[0]).toEqual({
        dir: join(AGENT_DIR, "workflows"),
        source: "user-pi",
      });
    });
  });
});

describe("createPiHostServices.dataRoot（每次现取 getAgentDir）", () => {
  it("返回 getAgentDir() 本身（env 覆盖段与 warn-once 留 core data-dir）", () => {
    vi.mocked(getAgentDir).mockReturnValue("/data/root");
    expect(createPiHostServices().dataRoot()).toBe("/data/root");
  });

  it("PI_CODING_AGENT_DIR 切换后重取生效（实例隔离，无模块级缓存）", () => {
    // 恢复 mock 工厂的 env 语义实现（其他用例的 mockReturnValue 会覆盖它）
    vi.mocked(getAgentDir).mockImplementation(
      () => process.env.PI_CODING_AGENT_DIR ?? "/mock/default/agent-dir",
    );
    process.env.PI_CODING_AGENT_DIR = "/instance-a";
    const host = createPiHostServices();
    expect(host.dataRoot()).toBe("/instance-a");

    process.env.PI_CODING_AGENT_DIR = "/instance-b";
    expect(host.dataRoot()).toBe("/instance-b");
  });

  it("透传 getAgentDir 调用（不缓存结果、不吞调用）", () => {
    vi.mocked(getAgentDir).mockReturnValue("/d1");
    const host = createPiHostServices();
    host.dataRoot();
    host.dataRoot();
    expect(vi.mocked(getAgentDir)).toHaveBeenCalledTimes(2);
  });
});

describe("createPiHostServices.log（桥接 pi-extension-logger）", () => {
  function stubLogger(): { debug: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> } {
    const fake = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    vi.mocked(getLogger).mockReturnValue(fake);
    return fake;
  }

  it("debug level → logger.debug，(message, data) 透传", () => {
    const fake = stubLogger();
    createPiHostServices().log("debug", "subagents", "d-msg", { k: 1 });

    expect(vi.mocked(getLogger)).toHaveBeenCalledWith("subagents");
    expect(fake.debug).toHaveBeenCalledWith("d-msg", { k: 1 });
    expect(fake.warn).not.toHaveBeenCalled();
    expect(fake.error).not.toHaveBeenCalled();
  });

  it("warn level → logger.warn；error level → logger.error", () => {
    const fake = stubLogger();
    const host = createPiHostServices();

    host.log("warn", "comp-a", "w-msg");
    host.log("error", "comp-b", "e-msg", { reason: "x" });

    expect(fake.warn).toHaveBeenCalledWith("w-msg", undefined);
    expect(fake.error).toHaveBeenCalledWith("e-msg", { reason: "x" });
    expect(vi.mocked(getLogger)).toHaveBeenNthCalledWith(1, "comp-a");
    expect(vi.mocked(getLogger)).toHaveBeenNthCalledWith(2, "comp-b");
  });
});

describe("resolveGrandchildExtensionPaths / createPiHostServices.extensionPaths（[D2] 白名单注入源）", () => {
  const argvSaved = process.argv;

  function withArgv(argv: string[], fn: () => void): void {
    process.argv = argv;
    try {
      fn();
    } finally {
      process.argv = argvSaved;
    }
  }

  it("宿主形态：受管三根内的扩展继承（白名单池），剔除名单照常剔除", () => {
    // taiji 宿主形态：runtime spawn 主 pi 时 --extension = 受管集（staged 三根内）+ discovery 外挂混排。
    // [白名单] 孙进程只继承受管池内的扩展，再剔除「需人裁决 / 无生命周期 / 主 agent 专属」的包；
    // discovery 外挂（~/.pi/agent/extensions/...）不在三根 → 不继承（2026-10-21/22 外挂事故回归锚点）。
    const argv = [
      "node", "/pi",
      "--mode", "rpc", "--no-extensions", "--approve",
      "--extension", "/app/TaiJi.app/Contents/Resources/extensions/@zhushanwen/pi-subagent-workflow",
      "--extension=/app/TaiJi.app/Contents/Resources/extensions/@zhushanwen/pi-structured-output",
      "--extension", "/app/TaiJi.app/Contents/Resources/extensions/@zhushanwen/pi-goal",
      "--extension", "/app/TaiJi.app/Contents/Resources/extensions/@zhushanwen/pi-session-manager",
      "--extension", "/app/TaiJi.app/Contents/Resources/extensions/@zhushanwen/pi-network-proxy",
      "--extension", "/app/TaiJi.app/Contents/Resources/extensions/@zhushanwen/pi-plan",
      "--extension", "/app/TaiJi.app/Contents/Resources/extensions/@zhushanwen/pi-canvas",
      "--extension", "/app/TaiJi.app/Contents/Resources/extensions/@zhushanwen/pi-scheduler",
      "--extension", "/Users/u/.pi/agent/extensions/opendesign-ipv4",
      "--extension", "/Users/u/.pi/agent/extensions/sample-discovery-stub.ts",
    ];
    expect(resolveGrandchildExtensionPaths(argv, () => undefined)).toEqual([
      "/app/TaiJi.app/Contents/Resources/extensions/@zhushanwen/pi-subagent-workflow",
      "/app/TaiJi.app/Contents/Resources/extensions/@zhushanwen/pi-structured-output",
      "/app/TaiJi.app/Contents/Resources/extensions/@zhushanwen/pi-network-proxy",
    ]);
  });

  it("宿主形态 dev 源码布局：受管池继承 + 剔除 dev 分组形态的交互/会话管理/调度包", () => {
    // dev 下 runtime extension-service 下发的是源码目录（extensions/<group>/<pkg>，②-b 根）。
    const argv = [
      "node", "/pi",
      "--mode", "rpc", "--no-extensions", "--approve",
      "--extension", "/repo/extensions/universal/subagent-workflow",
      "--extension", "/repo/extensions/universal/structured-output",
      "--extension", "/repo/extensions/universal/network-proxy",
      "--extension", "/repo/extensions/universal/plan",
      "--extension", "/repo/extensions/taiji/canvas",
      "--extension", "/repo/extensions/universal/goal",
      "--extension", "/repo/extensions/universal/scheduler",
      "--extension", "/repo/extensions/universal/session-manager",
      "--extension", "/repo/extensions/taiji/system-prompt",
    ];
    expect(resolveGrandchildExtensionPaths(argv, () => undefined)).toEqual([
      "/repo/extensions/universal/subagent-workflow",
      "/repo/extensions/universal/structured-output",
      "/repo/extensions/universal/network-proxy",
      "/repo/extensions/taiji/system-prompt",
    ]);
  });

  it("受管池覆盖三根全部形态：打包根 / dev staged 产物 / settings 安装（dataDir extensions 与 npm）", () => {
    const dataDir = "/home/u/.taiji";
    const argv = [
      "node", "/pi",
      "--mode", "rpc",
      "--extension", "/app/TaiJi.app/Contents/Resources/extensions/@zhushanwen/pi-structured-output",
      "--extension", "/repo/apps/electron/resources/extensions/@zhushanwen/pi-network-proxy",
      "--extension", `${dataDir}/extensions/@zhushanwen/pi-ext-from-settings`,
      "--extension", `${dataDir}/npm/node_modules/@zhushanwen/pi-npm-installed`,
    ];
    expect(
      resolveGrandchildExtensionPaths(argv, () => undefined, () => undefined, dataDir),
    ).toEqual([
      "/app/TaiJi.app/Contents/Resources/extensions/@zhushanwen/pi-structured-output",
      "/repo/apps/electron/resources/extensions/@zhushanwen/pi-network-proxy",
      `${dataDir}/extensions/@zhushanwen/pi-ext-from-settings`,
      `${dataDir}/npm/node_modules/@zhushanwen/pi-npm-installed`,
    ]);
  });

  it("白名单缺省方向：非受管路径（discovery 外挂 / 相对路径 / 用户目录杂项）不继承", () => {
    const argv = [
      "node", "/pi",
      "--mode", "rpc",
      "--extension", "/Users/u/.pi/agent/extensions/opendesign-ipv4",
      "--extension", "relative/path/extension",
      "--extension", "/Users/u/ somewhere/extensions/universal/plan",
      "--extension", "/repo/extensions/universal/structured-output",
    ];
    expect(resolveGrandchildExtensionPaths(argv, () => undefined)).toEqual([
      "/repo/extensions/universal/structured-output",
    ]);
  });

  it("剔除名单点边界：受管池内前缀相似的包名不误剔（plan-lookalike / other 分组 plan）", () => {
    const argv = [
      "node", "/pi",
      "--mode", "rpc",
      "--extension", "/repo/extensions/universal/plan-lookalike",
      "--extension", "/repo/extensions/other/plan",
      "--extension", "/repo/extensions/universal/plan-extra/index.js",
    ];
    // 尾段 / 分组段不匹配剔除段集 → 全部继承（`other/plan` 不命中 `universal/plan` 两段集）
    expect(resolveGrandchildExtensionPaths(argv, () => undefined)).toEqual([
      "/repo/extensions/universal/plan-lookalike",
      "/repo/extensions/other/plan",
      "/repo/extensions/universal/plan-extra/index.js",
    ]);
  });

  it("宿主形态解析不误吃其他 flag 值（--skill 值被跳过、真 flag 不吃值、单 - 开头绝对路径是值）", () => {
    const argv = [
      "node", "/pi",
      "--mode", "rpc",
      "--skill", "@zhushanwen/pi-plan-skill-lookalike",
      "--extension", "--approve", // 后跟真 flag 不吃值
      "--extension", "/-weird-dir/extensions/universal/structured-output", // 单 - 开头路径是值（原 MF-7a），命中 ②-b 受管
      "some positional prompt",
    ];
    expect(resolveGrandchildExtensionPaths(argv, () => undefined)).toEqual([
      "/-weird-dir/extensions/universal/structured-output",
    ]);
  });

  it("独立形态：argv 无 --extension → optional peerDep sibling 解析回退（resolvePeer 命中）", () => {
    expect(resolveGrandchildExtensionPaths(["node", "/pi", "--mode", "rpc"], () => "/npm/node_modules/@zhushanwen/pi-structured-output")).toEqual([
      "/npm/node_modules/@zhushanwen/pi-structured-output",
    ]);
  });

  it("独立形态真实解析链：workspace 布局下 peerDep sibling 可解析（createRequire 实测命中包根）", () => {
    withArgv(["node", "/pi", "--mode", "rpc"], () => {
      const paths = createPiHostServices().extensionPaths?.();
      expect(paths).toHaveLength(1);
      // workspace 布局下 pnpm symlink 解析到源目录（目录名 structured-output，
      // 无 @zhushanwen 段——npm 安装形态则命中 node_modules/@zhushanwen/… 布局）
      expect(paths![0]).toMatch(/structured-output$/);
    });
  });

  it("双源皆空（argv 无 --extension + peerDep 未安装）→ 空数组不炸", () => {
    expect(resolveGrandchildExtensionPaths(["node", "/pi", "--mode", "rpc"], () => undefined)).toEqual([]);
  });

  // e2e 门（faux 层装配）：TAIJI_E2E=1 且 <agentDir>/extensions/faux-llm-ext.ts 在盘
  // 时追加进孙进程显式 --extension 集；非 e2e 环境该路径恒被收窄（生产语义不变）。
  describe("e2e 门：faux-llm-ext 放行（TAIJI_E2E=1）", () => {
    let fauxAgentDir: string;

    beforeEach(() => {
      fauxAgentDir = mkdtempSync(join(tmpdir(), "pihost-e2e-faux-"));
    });

    afterEach(() => {
      rmSync(fauxAgentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      vi.unstubAllEnvs();
    });

    function seedFauxExt(): string {
      const extDir = join(fauxAgentDir, "extensions");
      mkdirSync(extDir, { recursive: true });
      const p = join(extDir, "faux-llm-ext.ts");
      writeFileSync(p, "// faux provider stub\n");
      return p;
    }

    it("TAIJI_E2E=1 + faux-llm-ext.ts 在盘 → 追加进继承集末尾", () => {
      const fauxPath = seedFauxExt();
      vi.mocked(getAgentDir).mockReturnValue(fauxAgentDir);
      vi.stubEnv("TAIJI_E2E", "1");
      const argv = [
        "node", "/pi", "--mode", "rpc",
        "--extension", "/staged/resources/extensions/@zhushanwen/pi-structured-output",
      ];
      expect(resolveGrandchildExtensionPaths(argv, () => undefined)).toEqual([
        "/staged/resources/extensions/@zhushanwen/pi-structured-output",
        fauxPath,
      ]);
    });

    it("非 e2e（env 缺失）不追加；argv 显式携带的 faux-llm-ext 属 discovery 形态不入白名单池", () => {
      seedFauxExt();
      vi.mocked(getAgentDir).mockReturnValue(fauxAgentDir);
      vi.stubEnv("TAIJI_E2E", "");
      const fauxArgvPath = join(fauxAgentDir, "extensions", "faux-llm-ext.ts");
      const argv = [
        "node", "/pi", "--mode", "rpc",
        "--extension", "/repo/extensions/universal/structured-output",
        "--extension", fauxArgvPath,
      ];
      // 白名单语义：非 e2e 下不做「主动追加」；argv 里的 faux 路径在 <agentDir>/extensions
      // （discovery 形态，非受管三根）→ 不继承；受管池内的 structured-output 照常继承。
      expect(resolveGrandchildExtensionPaths(argv, () => undefined)).toEqual([
        "/repo/extensions/universal/structured-output",
      ]);
    });

    it("TAIJI_E2E=1 但 faux-llm-ext.ts 不在盘 → 不追加（非 faux e2e 用例行为不变）", () => {
      vi.mocked(getAgentDir).mockReturnValue(fauxAgentDir);
      vi.stubEnv("TAIJI_E2E", "1");
      const argv = [
        "node", "/pi", "--mode", "rpc",
        "--extension", "/staged/resources/extensions/@zhushanwen/pi-structured-output",
      ];
      expect(resolveGrandchildExtensionPaths(argv, () => undefined)).toEqual([
        "/staged/resources/extensions/@zhushanwen/pi-structured-output",
      ]);
    });
  });

  it("惰性求值：每次调用现解析（argv 变更后结果跟随，configureCore 只挂函数引用）", () => {
    const host = createPiHostServices();
    withArgv(["node", "/pi", "--mode", "rpc"], () => {
      expect(host.extensionPaths?.()).not.toContain("/staged/x");
    });
    withArgv(["node", "/pi", "--extension", "/repo/extensions/universal/structured-output"], () => {
      expect(host.extensionPaths?.()).toEqual(["/repo/extensions/universal/structured-output"]);
    });
  });
});

describe("createPiNotifyDomainPorts.countActiveFromEntries（适配读 .count）", () => {
	it("拆 CountActiveResult.count 为 number（core 端口契约），entries 透传（缺省过滤基准 undefined = 不过滤）", () => {
		const entries: unknown[] = [{ customType: "pending:register" }];
		vi.mocked(countActiveFromEntries).mockReturnValue({ count: 3, ids: ["a", "b", "c"], entries: [] });

		const result = createPiNotifyDomainPorts().countActiveFromEntries?.(entries);

		expect(result).toBe(3);
		// [W4 读侧过滤②] 端口适配恒透传过滤基准 opts（缺省 undefined = 不过滤，
		// 既有调用方零改动行为不变）。
		expect(vi.mocked(countActiveFromEntries)).toHaveBeenCalledWith(entries, { currentSessionId: undefined });
	});

	it("[W4 读侧过滤② / F1] 调用时传 currentSessionId（per-call 基准）→ 透传差集过滤基准", () => {
		const entries: unknown[] = [{ customType: "pending:register" }];
		vi.mocked(countActiveFromEntries).mockReturnValue({ count: 1, ids: ["a"], entries: [] });

		createPiNotifyDomainPorts().countActiveFromEntries?.(entries, { currentSessionId: "sess-child" });

		expect(vi.mocked(countActiveFromEntries)).toHaveBeenCalledWith(entries, { currentSessionId: "sess-child" });
	});

	it("零活跃返回 0（{count: 0} 形状）", () => {
		vi.mocked(countActiveFromEntries).mockReturnValue({ count: 0, ids: [], entries: [] });
		expect(createPiNotifyDomainPorts().countActiveFromEntries?.([])).toBe(0);
	});

	// ── 读侧过滤②（per-call 基准）装配冒烟（自 src/__tests__/pi-host-notify-ports.test.ts 迁入）──
	// [W4 读侧过滤② / F1] countActiveFromEntries 第二参（core 端口契约 CountActivePortOptions）
	// 透传 pending-notifications 的 currentSessionId——传入时按「register entry 的
	// sessionId ≠ 基准 → 跳过」过滤（fork 继承的父级注册残留不进后代判定差集）；
	// 缺省不过滤（向后兼容）。差集语义权威在 pending-notifications 包自身，这两条用
	// 真实实现（importActual，文件级 mock 面内恢复）验证 createPiNotifyDomainPorts
	// 装配贯通 + per-call 基准形态（本 describe 前三条的 mockReturnValue 在用例体内
	// 后置覆盖，与该钩子不冲突）。基准来源 [F1]：core 读侧按「被读 entries 所属
	// session」提供——本装配在扩展启动时一次定型，factory 定型表达不了 per-call 基准。
	beforeEach(async () => {
		const actual = await vi.importActual<typeof import("@zhushanwen/pi-pending-notifications")>(
			"@zhushanwen/pi-pending-notifications",
		);
		vi.mocked(countActiveFromEntries).mockImplementation(actual.countActiveFromEntries);
	});

	/** pending:register entry 最小夹具（真实 countActiveFromEntries 可消费的形状）。 */
	function registerEntry(id: string, type: string, sessionId: string): unknown {
		return {
			type: "custom",
			customType: "pending:register",
			data: { id, type, name: id, registeredAt: 1, sessionId },
		};
	}

	it("调用时传 currentSessionId → 跨 session 残留不进后代判定差集", () => {
		const entries = [
			registerEntry("bg-parent", "subagent", "sess-parent"),
			registerEntry("wf-parent", "workflow", "sess-parent"),
			registerEntry("bg-own", "subagent", "sess-child"),
		];
		const ports = createPiNotifyDomainPorts();
		expect(ports.countActiveFromEntries?.(entries, { currentSessionId: "sess-child" })).toBe(1);
	});

	it("调用时不传基准 → 不过滤（向后兼容：无基准调用方零改动）", () => {
		const entries = [
			registerEntry("bg-parent", "subagent", "sess-parent"),
			registerEntry("wf-parent", "workflow", "sess-parent"),
			registerEntry("bg-own", "subagent", "sess-child"),
		];
		const ports = createPiNotifyDomainPorts();
		expect(ports.countActiveFromEntries?.(entries)).toBe(3);
	});
});

describe("createPiNotifyDomainPorts.getDeliveryPort（透传 pi-delivery-port 槽访问器）", () => {
  it("访问器本体直传（不经包装），每次消费即到即读返回当前槽值", () => {
    const fakeHandle = { deliver: () => ({ kind: "accepted", id: "x" }), flush: () => {} };
    vi.mocked(getDeliveryPort).mockReturnValue(fakeHandle as never);

    const result = createPiNotifyDomainPorts().getDeliveryPort?.();

    expect(vi.mocked(getDeliveryPort)).toHaveBeenCalledTimes(1);
    expect(result).toBe(fakeHandle);
  });
});

// ──────────────────────────────────────────────────────────────
// P5 staged workflows 入扫描范围（端到端）：taiji 态 roots → discoverResources
// 验收条款 b：location 可派发（<location> = 真实存在的脚本路径）+ 同环境两次
// 扫描 location 形态确定（P-C6 裁决「实际路径直渲染」的稳定性构造性证据）。
// ──────────────────────────────────────────────────────────────

describe("P5 staged workflows 入扫描范围（端到端）", () => {
  const AGENT_DIR = "/fake/data-dir/agent";
  const argvSaved = process.argv;
  let ws: string;

  function taijiWorkflowsRoots(): ReturnType<NonNullable<ReturnType<typeof createPiHostServices>["discoveryRoots"]>["workflows"]> {
    vi.mocked(getAgentDir).mockReturnValue(AGENT_DIR);
    process.argv = [
      "node", "/pi",
      "--mode", "rpc",
      "--extension", "/staged/resources/extensions/@zhushanwen/pi-subagent-workflow",
    ];
    return createPiHostServices().discoveryRoots?.().workflows ?? [];
  }

  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), "pihost-p5-ws-"));
  });

  afterEach(() => {
    process.argv = argvSaved;
    rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    clearFileCache();
  });

  it("内置 workflow 条目被发现且 path 指向真实存在的脚本（location 可派发）", async () => {
    const discovered = await discoverResources({
      kind: "workflows",
      workspaceRoot: ws,
      hostRoots: taijiWorkflowsRoots(),
      includeTmp: true,
    });

    const builtin = discovered.filter((r) => r.path.includes("subagent-core/workflows"));
    expect(builtin.length).toBeGreaterThan(0);
    for (const r of builtin) {
      expect(r.available).toBe(true);
      // <location> 渲染源 = r.path——可派发 = 文件真实存在
      expect(existsSync(r.path)).toBe(true);
      expect(r.path.endsWith(".js")).toBe(true);
    }
    // 内置代表脚本（review-fix-loop = workflow 域核心脚本）在扫描范围内
    expect(builtin.some((r) => r.path.endsWith("review-fix-loop.js"))).toBe(true);
  });

  it("同环境两次扫描（含缓存清空重建）location 形态确定（字节稳定断言）", async () => {
    const scan = (): Promise<ReturnType<typeof discoverResources>> =>
      discoverResources({
        kind: "workflows",
        workspaceRoot: ws,
        hostRoots: taijiWorkflowsRoots(),
        includeTmp: true,
      });

    const first = await scan();
    clearFileCache(); // 强制重建（不走 mtime/workspaceRoot 缓存——重建路径也确定）
    const second = await scan();

    // readdir 枚举序无契约（discoverResources 返回按扫描插入序）——确定性断言
    // 以 path 排序派生视图比较（条目集合与形态稳定，序不在契约内）
    const sorted = (rs: Awaited<ReturnType<typeof discoverResources>>) =>
      rs.map((r) => ({ path: r.path, source: r.source, available: r.available })).sort((a, b) => (a.path < b.path ? -1 : 1));
    expect(sorted(second)).toEqual(sorted(first));
    const builtinPaths = first
      .filter((r) => r.path.includes("subagent-core/workflows"))
      .map((r) => r.path)
      .sort();
    // 同环境两次扫描的 <location> 渲染源逐字节一致（staged 路径在 session 内不变——
    // KV-cache 契约的构造性证据，P-C6 裁决「实际路径直渲染」的稳定性前提）
    expect(
      second.filter((r) => r.path.includes("subagent-core/workflows")).map((r) => r.path).sort(),
    ).toEqual(builtinPaths);
  });
});

afterAll(() => {
  rmSync(mockHomeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
