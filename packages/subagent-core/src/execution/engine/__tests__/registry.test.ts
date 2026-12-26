// src/execution/engine/__tests__/registry.test.ts
//
// registry 专属测试（P1 验收 4）：注册/获取/listEngines/hasEngine/
// 未注册 id 报 engine_not_found（错误文案含已注册清单——错误规格表第 1 行契约）。
// [R1 D6] 追加：重注册先 dispose 旧单例（D6②）+ disposeEngines 收割遍历（D6③）。
// [W3] 追加：EngineDescriptor 双模（inproc 快捷 / cli portFactory 代理透明——
// cli 形态 EnginePort 实例 = W2 RemoteEngine）+ D4 displayName 稳定序 +
// 全不可用 engine_not_found 文案（「未发现任何引擎包」+ 安装指引）。
// normalizeEngineId 缺省归一直测（undefined/空白 → 'pi'、非 pi 透传）+
// 注册表重建后注入渲染输出不变（渲染无跨重建状态）。
//
// growth gate 文件数义务合并：原 registry-window-model.test.ts（同被测模块
// engine/registry.ts 的 D6 窗口模型 + routing 网关面）已折入本文件（节注释标来源），
// 两节零 vi.mock，用例体逐字保留。

import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EngineClient } from "../client/engine-client.ts";
import { RemoteEngine } from "../client/remote-engine.ts";
import { EngineError } from "../common/errors.ts";
import type { EnginePort, EngineRunContext, EngineRunResult } from "../port.ts";
import {
  clearEngines,
  DEFAULT_ENGINE_ID,
  disposeEngines,
  engineProcessModelOfDescriptor,
  EngineNotFoundError,
  firstAvailableEngineId,
  getEngine,
  getEngineDescriptor,
  hasEngine,
  listEngines,
  listEnginesByDisplayName,
  normalizeEngineId,
  registerEngine,
  registerEngineDescriptor,
  WindowScopeEngineError,
  type CliEngineDescriptor,
  type EngineManifestSnapshot,
} from "../registry.ts";
import {
  disposeWorkflowWindowEngineState,
  resolveEngineRouting,
  resolveWorkflowWindowEnginePort,
  resetWorkflowWindowEngineStatesForTest,
  routeEngine,
  routeEngineForHost,
  workflowWindowEngineState,
  type EngineRouteOptions,
  type EngineRouteResult,
  type HostRouteOptions,
} from "../routing.ts";
import { buildEngineModelsPromptAppend, buildSubagentEngineSection } from "../model-prompt.ts";
import type { AgentOutcome } from "@zhushanwen/subagent-engine-sdk";
import type { EngineCapabilities, ProbeReport, SessionView } from "../types.ts";
import type { AgentCallOpts } from "../../../shared/agent-call-types.ts";

/** 最小可运行假引擎（完整实现 EnginePort 五面——不 cast，防接口漂移失检）。 */
function makeFakeEngine(id: string): EnginePort {
  return {
    id,
    capabilities: () => ({
      schemaEnforcement: "native",
      steer: "unsupported",
      conversation: "unsupported",
      personaInjection: "prompt",
      eventGranularity: "coarse",
      sandbox: "none",
      sessionRead: "outcome-only",
      resume: "unsupported",
      interrupt: "kill-only",
      permissionMode: "fixed",
      maxTurns: false,
    }),
    probe: () =>
      Promise.resolve({ ok: true, engineVersion: "0.0.0-test", checks: [{ name: "stub", ok: true }] }),
    run: (_task: AgentCallOpts, _ctx: EngineRunContext) =>
      Promise.reject(new Error("fake engine: run not implemented")),
    read: (_handle: Parameters<EnginePort["read"]>[0]): Promise<SessionView> =>
      Promise.resolve({ engineId: id, turns: [], source: "outcome-only" }),
  };
}

/** 带模型清单的假引擎（引擎模型段渲染的输入范围；listModels 每次返回新数组实例——渲染必须与实例无关）。 */
function makeFakeEngineWithModels(
  id: string,
  models: Array<{ id: string; name?: string }>,
): EnginePort {
  return { ...makeFakeEngine(id), listModels: () => models.map((m) => ({ ...m })) };
}

describe("engine registry", () => {
  beforeEach(() => {
    // 测试隔离：registry 是进程级全局状态，防用例间工厂/单例泄漏串扰
    clearEngines();
  });

  it("registerEngine + getEngine：按 id 取回引擎实例", () => {
    registerEngine("fake", () => makeFakeEngine("fake"));
    const engine = getEngine("fake");
    expect(engine.id).toBe("fake");
  });

  it("getEngine 惰性单例：同一 id 重复获取返回同一实例（§3.3.1 registry 持 per-engine 单例）", () => {
    let created = 0;
    registerEngine("fake", () => {
      created++;
      return makeFakeEngine("fake");
    });
    const a = getEngine("fake");
    const b = getEngine("fake");
    expect(a).toBe(b);
    expect(created).toBe(1);
  });

  it("registerEngine 覆盖同 id：丢弃旧单例，下次 getEngine 用新工厂重建（幂等重注册）", () => {
    registerEngine("fake", () => makeFakeEngine("fake"));
    const first = getEngine("fake");
    registerEngine("fake", () => makeFakeEngine("fake-v2"));
    const second = getEngine("fake");
    expect(second).not.toBe(first);
    expect(second.id).toBe("fake-v2");
  });

  it("listEngines 返回注册序清单，hasEngine 判注册态（不触发工厂副作用）", () => {
    let created = 0;
    registerEngine("alpha", () => {
      created++;
      return makeFakeEngine("alpha");
    });
    registerEngine("beta", () => makeFakeEngine("beta"));
    expect(listEngines()).toEqual(["alpha", "beta"]);
    expect(hasEngine("alpha")).toBe(true);
    expect(hasEngine("gamma")).toBe(false);
    // hasEngine 不取实例——工厂未执行
    expect(created).toBe(0);
  });

  it("未注册 id → EngineNotFoundError（code=engine_not_found，文案含已注册清单）", () => {
    registerEngine("pi", () => makeFakeEngine("pi"));
    let caught: unknown;
    try {
      getEngine("zcode");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EngineNotFoundError);
    if (!(caught instanceof EngineNotFoundError)) throw new Error("unreachable");
    expect(caught.code).toBe("engine_not_found");
    expect(caught.engineId).toBe("zcode");
    // 错误规格表第 1 行契约：指向注册表清单 + 配置文件路径
    expect(caught.message).toContain("engine_not_found");
    expect(caught.message).toContain("'zcode'");
    expect(caught.message).toContain("pi");
    expect(caught.message).toContain("frontmatter");
  });

  it("空注册表时未注册 id 错误不崩（清单为 none）", () => {
    expect(() => getEngine("anything")).toThrow(EngineNotFoundError);
    expect(() => getEngine("anything")).toThrow(/\(none\)/);
  });

  it("DEFAULT_ENGINE_ID 缺省为 'pi'（D9：回填期零风险默认）", () => {
    expect(DEFAULT_ENGINE_ID).toBe("pi");
  });

  // ── normalizeEngineId（缺省归一单一权威源）────────────────────────────

  it("normalizeEngineId：undefined 缺省归一到 'pi'", () => {
    expect(normalizeEngineId(undefined)).toBe("pi");
  });

  it("normalizeEngineId：空白字符串归一到 'pi'（sanitize 拦非字符串，防御空白透传）", () => {
    expect(normalizeEngineId("   ")).toBe("pi");
  });

  it("normalizeEngineId：非 pi 引擎 id 透传", () => {
    expect(normalizeEngineId("zcode")).toBe("zcode");
  });

  it("注册表重建（clearEngines + 同 id 同清单重注册）后注入渲染输出不变（渲染无跨重建状态）", () => {
    const models = [
      { id: "builtin:bigmodel-coding-plan/GLM-5.3", name: "GLM-5.3" },
      { id: "builtin:bigmodel-coding-plan/GLM-5.3-Flash" },
    ];
    registerEngine("zcode", () => makeFakeEngineWithModels("zcode", models));
    const firstSection = buildSubagentEngineSection("zcode");
    const firstAppend = buildEngineModelsPromptAppend("zcode");

    clearEngines();
    registerEngine("zcode", () => makeFakeEngineWithModels("zcode", models));

    expect(buildSubagentEngineSection("zcode")).toBe(firstSection);
    expect(buildEngineModelsPromptAppend("zcode")).toBe(firstAppend);
  });

  // ── [R1 D6②] 重注册同名：先 dispose 已实例化的旧单例（防常驻资源泄漏）──

  it("重注册同名：已实例化的旧单例 dispose 被调用一次，新工厂实例生效", () => {
    const dispose = vi.fn(() => Promise.resolve());
    registerEngine("fake", () => ({ ...makeFakeEngine("fake"), dispose }));
    getEngine("fake"); // 实例化旧引擎（未实例化 = 无常驻资源可回收）
    registerEngine("fake", () => makeFakeEngine("fake-v2"));
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(getEngine("fake").id).toBe("fake-v2");
  });

  it("重注册同名：旧实例 dispose 同步 throw 不阻断替换（best-effort）", () => {
    const dispose = vi.fn(() => {
      throw new Error("dispose boom");
    });
    registerEngine("fake", () => ({ ...makeFakeEngine("fake"), dispose }));
    getEngine("fake");
    expect(() => registerEngine("fake", () => makeFakeEngine("fake-v2"))).not.toThrow();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(getEngine("fake").id).toBe("fake-v2");
  });

  it("重注册同名：旧实例 dispose 异步 reject 不阻断替换、不产生 unhandledRejection", async () => {
    const dispose = vi.fn(() => Promise.reject(new Error("dispose async boom")));
    registerEngine("fake", () => ({ ...makeFakeEngine("fake"), dispose }));
    getEngine("fake");
    expect(() => registerEngine("fake", () => makeFakeEngine("fake-v2"))).not.toThrow();
    expect(getEngine("fake").id).toBe("fake-v2");
    // flush macrotask：reject 必须已被 registry 侧 catch 吞掉——否则 vitest 以
    // unhandledRejection 判本文件失败，用例即失效
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it("重注册同名：旧引擎仅注册工厂未实例化时不触发 dispose（惰性单例无资源）", () => {
    const dispose = vi.fn(() => Promise.resolve());
    registerEngine("fake", () => ({ ...makeFakeEngine("fake"), dispose }));
    // 不 getEngine——singletons 无记录
    registerEngine("fake", () => makeFakeEngine("fake-v2"));
    expect(dispose).not.toHaveBeenCalled();
  });

  it("重注册同名：旧实例未实现 dispose（可选成员）时直接替换不抛", () => {
    registerEngine("fake", () => makeFakeEngine("fake"));
    getEngine("fake");
    expect(() => registerEngine("fake", () => makeFakeEngine("fake-v2"))).not.toThrow();
  });

  // ── [R1 D6③] disposeEngines：宿主收割（markAllSpawnedChildrenDead）前的触发遍历 ──

  describe("disposeEngines（D6③）", () => {
    it("只对已实例化的引擎触发 dispose（绝不实例化未用引擎）", () => {
      const instantiated = vi.fn(() => Promise.resolve());
      const neverInstantiated = vi.fn(() => Promise.resolve());
      registerEngine("used", () => ({ ...makeFakeEngine("used"), dispose: instantiated }));
      registerEngine("unused", () => ({ ...makeFakeEngine("unused"), dispose: neverInstantiated }));
      getEngine("used");
      disposeEngines();
      expect(instantiated).toHaveBeenCalledTimes(1);
      expect(neverInstantiated).not.toHaveBeenCalled();
    });

    it("未实现 dispose 的引擎（可选能力部分）跳过不抛", () => {
      registerEngine("plain", () => makeFakeEngine("plain"));
      getEngine("plain");
      expect(() => disposeEngines()).not.toThrow();
    });

    it("dispose 幂等（实现承诺）：disposeEngines 重复调用不抛、逐次触发", async () => {
      const dispose = vi.fn(() => Promise.resolve());
      registerEngine("fake", () => ({ ...makeFakeEngine("fake"), dispose }));
      getEngine("fake");
      expect(() => disposeEngines()).not.toThrow();
      expect(() => disposeEngines()).not.toThrow();
      // 幂等语义由引擎实现承诺（不变量 4），本断言只验证 registry 重复触发不抛
      expect(dispose).toHaveBeenCalledTimes(2);
      await new Promise<void>((resolve) => setImmediate(resolve));
    });

    it("dispose 后单例保留（run 自动重建归引擎承诺，registry 不删——不变量 4 边界）", () => {
      const dispose = vi.fn(() => Promise.resolve());
      registerEngine("fake", () => ({ ...makeFakeEngine("fake"), dispose }));
      const engine = getEngine("fake");
      disposeEngines();
      expect(getEngine("fake")).toBe(engine);
    });
  });
});

// ============================================================
// [W3] EngineDescriptor 双模 + manifest 快照 + D4（impl-plan §2.3）
// ============================================================

/** cli 形态 manifest 快照样本（与 RemoteEngineManifestSnapshot 结构闭包的运行时互证载体）。 */
function makeManifestSnapshot(displayName?: string): EngineManifestSnapshot {
  return {
    capabilities: {
      schemaEnforcement: "emulated",
      steer: "unsupported",
      conversation: "unsupported",
      personaInjection: "prompt",
      eventGranularity: "stream",
      sandbox: "emulated",
      sessionRead: "full",
      resume: "cold",
      interrupt: "kill-only",
      permissionMode: "fixed",
      maxTurns: false,
    },
    modelCatalog: { dynamic: true, models: [{ id: "glm-4.6", canonicalRef: "zai/glm-4.6" }] },
    // [u5 D6] 本文件用例锁定 registry 单例语义（D2b/双模透明/收割可达）——声明
    // shared-service 使 descriptor 走单例路径；per-window 代理语义由
    // registry-window-model.test.ts 承载。
    processModel: "shared-service",
    ...(displayName !== undefined ? { displayName } : {}),
  };
}

/** W2 真实 cli 形态 port 装配（构造同步、不 spawn——ensureConnected 才 spawn）。 */
function makeRemoteEngine(id: string, manifest: EngineManifestSnapshot): RemoteEngine {
  const client = new EngineClient({
    engineId: id,
    command: process.execPath,
    args: ["-e", ""],
    hostKind: "test",
    dataDir: join(tmpdir(), `registry-w3-${id}`),
    manifestDiagnostics: { capabilities: manifest.capabilities, models: manifest.modelCatalog?.models ?? null },
  });
  return new RemoteEngine({
    engineId: id,
    client,
    manifest: { capabilities: manifest.capabilities, modelCatalog: manifest.modelCatalog },
    dataDir: join(tmpdir(), `registry-w3-${id}`),
    hostKind: "test",
  });
}

describe("EngineDescriptor 双模（W3 D1）", () => {
  beforeEach(() => {
    clearEngines();
  });

  it("registerEngine = inproc 快捷：descriptor kind=inproc，getEngine 透明（既有工厂语义不变）", () => {
    registerEngine("fake", () => makeFakeEngine("fake"));
    const engine = getEngine("fake");
    expect(engine.id).toBe("fake");
    expect(hasEngine("fake")).toBe(true);
    expect(listEngines()).toEqual(["fake"]);
  });

  it("cli descriptor：getEngine 返回 portFactory 产物，两形态透明（cli 形态实例 = W2 RemoteEngine）", () => {
    const manifest = makeManifestSnapshot();
    const port = makeRemoteEngine("zcode-cli", manifest);
    const portFactory = vi.fn(() => port as EnginePort);
    registerEngineDescriptor("zcode-cli", {
      kind: "cli",
      command: process.execPath,
      args: ["-e", ""],
      capabilities: manifest.capabilities,
      portFactory,
      manifest: {
        modelCatalog: manifest.modelCatalog,
        displayName: manifest.displayName,
        processModel: manifest.processModel,
      },
    });
    const engine = getEngine("zcode-cli");
    // 两形态透明：上层拿到的是同一个 EnginePort 面；cli 实例 = W2 RemoteEngine
    expect(portFactory).toHaveBeenCalledTimes(1);
    expect(engine).toBe(port);
    expect(engine).toBeInstanceOf(RemoteEngine);
    expect(engine.id).toBe("zcode-cli");
    // 同步成员直读 manifest 快照（W2 形态映射经 registry descriptor 快照成立）
    expect(engine.capabilities()).toBe(manifest.capabilities);
  });

  it("cli descriptor 惰性单例：portFactory 首次取用才执行，重复 getEngine 同实例", () => {
    const manifest = makeManifestSnapshot();
    const portFactory = vi.fn(() => makeRemoteEngine("lazy", manifest) as EnginePort);
    registerEngineDescriptor("lazy", {
      kind: "cli",
      command: process.execPath,
      args: [],
      capabilities: manifest.capabilities,
      portFactory,
      manifest: { processModel: manifest.processModel },
    });
    // 注册本身不触发 portFactory（descriptor 首次使用才解析——§3.5.3 代理形态）
    expect(portFactory).not.toHaveBeenCalled();
    expect(hasEngine("lazy")).toBe(true);
    const a = getEngine("lazy");
    const b = getEngine("lazy");
    expect(a).toBe(b);
    expect(portFactory).toHaveBeenCalledTimes(1);
  });

  it("cli descriptor 覆盖同 id（标识变化）：旧单例 dispose 触发 + 新 portFactory 重建", () => {
    const manifest = makeManifestSnapshot();
    const dispose = vi.fn(() => Promise.resolve());
    const oldPort = makeRemoteEngine("overwrite", manifest);
    (oldPort as unknown as { dispose: typeof dispose }).dispose = dispose;
    registerEngineDescriptor("overwrite", {
      kind: "cli",
      command: process.execPath,
      args: [],
      capabilities: manifest.capabilities,
      portFactory: () => oldPort as EnginePort,
      manifest: { processModel: manifest.processModel },
    });
    getEngine("overwrite");
    const newPort = makeRemoteEngine("overwrite", manifest);
    // capabilities 变化 = 稳定标识不等价（引擎包升级改能力侧的最小形态）——D2b 下
    // 只有标识变化才走 dispose 分支，等价重注册见 D2b 专属 describe。
    registerEngineDescriptor("overwrite", {
      kind: "cli",
      command: process.execPath,
      args: [],
      capabilities: { ...manifest.capabilities, maxTurns: true },
      portFactory: () => newPort as EnginePort,
      manifest: { processModel: manifest.processModel },
    });
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(getEngine("overwrite")).toBe(newPort);
  });
});

// ============================================================
// D2b：同稳定标识重注册幂等（不 dispose 已实例化单例）
// ============================================================

describe("D2b：同稳定标识重注册幂等（cli 单例跨 reload 存活）", () => {
  beforeEach(() => {
    clearEngines();
  });

  /** 同稳定标识的第二次注册（portFactory 是新闭包——模拟 discovery 重扫/jiti 重载后 factory 重跑）。 */
  function reregisterEquivalent(
    id: string,
    manifest: EngineManifestSnapshot,
    portFactory: () => EnginePort,
  ): void {
    registerEngineDescriptor(id, {
      kind: "cli",
      command: process.execPath,
      args: [],
      capabilities: manifest.capabilities,
      portFactory,
      ...(manifest.modelCatalog !== undefined || manifest.modelTranslation !== undefined
          || manifest.displayName !== undefined || manifest.processModel !== undefined
        ? {
          manifest: {
            modelCatalog: manifest.modelCatalog,
            modelTranslation: manifest.modelTranslation,
            displayName: manifest.displayName,
            processModel: manifest.processModel,
          },
        }
        : {}),
    });
  }

  it("同标识重注册：singleton 引用不变、无 dispose 帧、新 portFactory 不被调用", () => {
    const manifest = makeManifestSnapshot("Stable");
    const dispose = vi.fn(() => Promise.resolve());
    const oldPort = makeRemoteEngine("stable", manifest);
    (oldPort as unknown as { dispose: typeof dispose }).dispose = dispose;
    const firstFactory = vi.fn(() => oldPort as EnginePort);
    reregisterEquivalent("stable", manifest, firstFactory);
    const singleton = getEngine("stable");
    expect(firstFactory).toHaveBeenCalledTimes(1);

    // 重注册：portFactory 是全新闭包（discovery 重扫的常态），稳定标识字段全同
    const secondFactory = vi.fn(() => makeRemoteEngine("stable", manifest) as EnginePort);
    reregisterEquivalent("stable", manifest, secondFactory);

    expect(getEngine("stable")).toBe(singleton); // 单例保留——reload 存活即此语义
    expect(dispose).not.toHaveBeenCalled(); // 无 dispose 帧（杀令 B 已拆）
    expect(secondFactory).not.toHaveBeenCalled(); // 单例在场，新 portFactory 不生效
  });

  it("同标识重注册但 capabilities 变化：触发 dispose（真换引擎，防泄漏语义保留）", () => {
    const manifest = makeManifestSnapshot();
    const dispose = vi.fn(() => Promise.resolve());
    const oldPort = makeRemoteEngine("caps-change", manifest);
    (oldPort as unknown as { dispose: typeof dispose }).dispose = dispose;
    reregisterEquivalent("caps-change", manifest, () => oldPort as EnginePort);
    getEngine("caps-change");

    reregisterEquivalent(
      "caps-change",
      { ...manifest, capabilities: { ...manifest.capabilities, interrupt: "native" } },
      () => makeRemoteEngine("caps-change", manifest) as EnginePort,
    );
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(getEngine("caps-change")).not.toBe(oldPort);
  });

  it("同标识重注册但 command 变化：触发 dispose", () => {
    const manifest = makeManifestSnapshot();
    const dispose = vi.fn(() => Promise.resolve());
    const oldPort = makeRemoteEngine("cmd-change", manifest);
    (oldPort as unknown as { dispose: typeof dispose }).dispose = dispose;
    reregisterEquivalent("cmd-change", manifest, () => oldPort as EnginePort);
    getEngine("cmd-change");

    registerEngineDescriptor("cmd-change", {
      kind: "cli",
      command: "/usr/bin/definitely-another-bin",
      args: [],
      capabilities: manifest.capabilities,
      portFactory: () => makeRemoteEngine("cmd-change", manifest) as EnginePort,
      manifest: { processModel: manifest.processModel },
    });
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(getEngine("cmd-change")).not.toBe(oldPort);
  });

  it("同标识重注册但 args 变化：触发 dispose", () => {
    const manifest = makeManifestSnapshot();
    const dispose = vi.fn(() => Promise.resolve());
    const oldPort = makeRemoteEngine("args-change", manifest);
    (oldPort as unknown as { dispose: typeof dispose }).dispose = dispose;
    reregisterEquivalent("args-change", manifest, () => oldPort as EnginePort);
    getEngine("args-change");

    registerEngineDescriptor("args-change", {
      kind: "cli",
      command: process.execPath,
      args: ["--changed"],
      capabilities: manifest.capabilities,
      portFactory: () => makeRemoteEngine("args-change", manifest) as EnginePort,
      manifest: { processModel: manifest.processModel },
    });
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(getEngine("args-change")).not.toBe(oldPort);
  });

  it("同标识重注册但 manifest 版本面变化（modelCatalog）：触发 dispose", () => {
    const manifest = makeManifestSnapshot("Versioned");
    const dispose = vi.fn(() => Promise.resolve());
    const oldPort = makeRemoteEngine("catalog-change", manifest);
    (oldPort as unknown as { dispose: typeof dispose }).dispose = dispose;
    reregisterEquivalent("catalog-change", manifest, () => oldPort as EnginePort);
    getEngine("catalog-change");

    const upgraded: EngineManifestSnapshot = {
      ...manifest,
      modelCatalog: {
        dynamic: true,
        models: [
          { id: "glm-4.6", canonicalRef: "zai/glm-4.6" },
          { id: "glm-5", canonicalRef: "zai/glm-5" }, // 引擎包升级后的新枚举侧
        ],
      },
    };
    reregisterEquivalent("catalog-change", upgraded, () => makeRemoteEngine("catalog-change", upgraded) as EnginePort);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(getEngine("catalog-change")).not.toBe(oldPort);
  });

  it("同标识重注册但 manifest 版本面变化（displayName）：触发 dispose", () => {
    const manifest = makeManifestSnapshot("Renamed");
    const dispose = vi.fn(() => Promise.resolve());
    const oldPort = makeRemoteEngine("displayname-change", manifest);
    (oldPort as unknown as { dispose: typeof dispose }).dispose = dispose;
    reregisterEquivalent("displayname-change", manifest, () => oldPort as EnginePort);
    getEngine("displayname-change");

    // 仅 displayName 单字段变化，其余字段全同——与 modelCatalog 同一比较式
    // （stableDescriptorKey(manifest)），独立断言防未来比较式拆分时漏防 displayName
    const renamed: EngineManifestSnapshot = {
      ...manifest,
      displayName: "Renamed-v2",
    };
    reregisterEquivalent("displayname-change", renamed, () => makeRemoteEngine("displayname-change", renamed) as EnginePort);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(getEngine("displayname-change")).not.toBe(oldPort);
  });

  it("同标识重注册但 manifest 版本面变化（modelTranslation）：触发 dispose", () => {
    const manifest = makeManifestSnapshot("Translated");
    const dispose = vi.fn(() => Promise.resolve());
    const oldPort = makeRemoteEngine("translation-change", manifest);
    (oldPort as unknown as { dispose: typeof dispose }).dispose = dispose;
    reregisterEquivalent("translation-change", manifest, () => oldPort as EnginePort);
    getEngine("translation-change");

    // 仅翻译表单字段变化（bin/capabilities/packageVersion 全同）：翻译面属于部署形态
    // 语义，旧单例必须被换掉，否则继续跑旧翻译表。
    const translated: EngineManifestSnapshot = {
      ...manifest,
      modelTranslation: { "zai-coding-cn": "account:bigmodel-individual-coding-plan" },
    };
    reregisterEquivalent("translation-change", translated, () =>
      makeRemoteEngine("translation-change", translated) as EnginePort,
    );
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(getEngine("translation-change")).not.toBe(oldPort);
  });

  it("同标识重注册但 kind 变化（inproc → cli）：触发 dispose", () => {
    const manifest = makeManifestSnapshot();
    const dispose = vi.fn(() => Promise.resolve());
    registerEngine("kind-change", () => ({ ...makeFakeEngine("kind-change"), dispose }));
    const inprocSingleton = getEngine("kind-change");

    registerEngineDescriptor("kind-change", {
      kind: "cli",
      command: process.execPath,
      args: [],
      capabilities: manifest.capabilities,
      portFactory: () => makeRemoteEngine("kind-change", manifest) as EnginePort,
      manifest: { processModel: manifest.processModel },
    });
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(getEngine("kind-change")).not.toBe(inprocSingleton);
  });

  // ── O2 版本面（packageVersion 比较字段）──────────────────────────────

  it("同 packageVersion 重注册（其余标识字段全同）：幂等——singleton 保留、无 dispose", () => {
    const manifest = makeManifestSnapshot("Versioned");
    const dispose = vi.fn(() => Promise.resolve());
    const oldPort = makeRemoteEngine("ver-same", manifest);
    (oldPort as unknown as { dispose: typeof dispose }).dispose = dispose;
    registerEngineDescriptor("ver-same", {
      kind: "cli",
      command: process.execPath,
      args: [],
      capabilities: manifest.capabilities,
      packageVersion: "1.2.3",
      portFactory: () => oldPort as EnginePort,
      manifest: { processModel: manifest.processModel },
    });
    const singleton = getEngine("ver-same");

    const secondFactory = vi.fn(() => makeRemoteEngine("ver-same", manifest) as EnginePort);
    registerEngineDescriptor("ver-same", {
      kind: "cli",
      command: process.execPath,
      args: [],
      capabilities: manifest.capabilities,
      packageVersion: "1.2.3",
      portFactory: secondFactory,
      manifest: { processModel: manifest.processModel },
    });
    expect(getEngine("ver-same")).toBe(singleton);
    expect(dispose).not.toHaveBeenCalled();
    expect(secondFactory).not.toHaveBeenCalled();
  });

  it("packageVersion 变化（bin/capabilities/manifest 碰巧全同）：触发 dispose 换新实例", () => {
    const manifest = makeManifestSnapshot("Versioned");
    const dispose = vi.fn(() => Promise.resolve());
    const oldPort = makeRemoteEngine("ver-change", manifest);
    (oldPort as unknown as { dispose: typeof dispose }).dispose = dispose;
    registerEngineDescriptor("ver-change", {
      kind: "cli",
      command: process.execPath,
      args: [],
      capabilities: manifest.capabilities,
      packageVersion: "1.2.3",
      portFactory: () => oldPort as EnginePort,
      manifest: { processModel: manifest.processModel },
    });
    getEngine("ver-change");

    // 引擎包升级形态：bin 未变、能力侧碰巧未变，只有版本号前进——旧实现
    //（版本不在比较面）会误判等价保留旧单例，同进程内持续跑旧代码直到重启
    const newPort = makeRemoteEngine("ver-change", manifest);
    registerEngineDescriptor("ver-change", {
      kind: "cli",
      command: process.execPath,
      args: [],
      capabilities: manifest.capabilities,
      packageVersion: "1.3.0",
      portFactory: () => newPort as EnginePort,
      manifest: { processModel: manifest.processModel },
    });
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(getEngine("ver-change")).toBe(newPort);
  });

  it("packageVersion 两侧均缺省（L3 显式配置形态）：视为等价（undefined === undefined）", () => {
    const manifest = makeManifestSnapshot("Explicit");
    const dispose = vi.fn(() => Promise.resolve());
    const oldPort = makeRemoteEngine("ver-absent", manifest);
    (oldPort as unknown as { dispose: typeof dispose }).dispose = dispose;
    reregisterEquivalent("ver-absent", manifest, () => oldPort as EnginePort);
    const singleton = getEngine("ver-absent");

    reregisterEquivalent("ver-absent", manifest, () => makeRemoteEngine("ver-absent", manifest) as EnginePort);
    expect(getEngine("ver-absent")).toBe(singleton);
    expect(dispose).not.toHaveBeenCalled();
  });

  it("inproc → inproc 重注册：恒判不等价（工厂闭包捕获宿主模块图状态，不可跨 reload 存活）", () => {
    const dispose = vi.fn(() => Promise.resolve());
    registerEngine("inproc-again", () => ({ ...makeFakeEngine("inproc-again"), dispose }));
    getEngine("inproc-again");
    registerEngine("inproc-again", () => makeFakeEngine("inproc-again-v2"));
    expect(dispose).toHaveBeenCalledTimes(1); // 现状语义保留
    expect(getEngine("inproc-again").id).toBe("inproc-again-v2");
  });

  it("等价重注册后宿主收割仍可达：disposeEngines 照常 dispose 存活单例", () => {
    const manifest = makeManifestSnapshot("Harvest");
    const dispose = vi.fn(() => Promise.resolve());
    const port = makeRemoteEngine("harvest", manifest);
    (port as unknown as { dispose: typeof dispose }).dispose = dispose;
    reregisterEquivalent("harvest", manifest, () => port as EnginePort);
    getEngine("harvest");
    reregisterEquivalent("harvest", manifest, () => port as EnginePort); // 等价重注册
    disposeEngines(); // 宿主停机收割不受 D2b 影响（D6③ 语义不变）
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});

describe("D4：displayName 稳定序与首个可用引擎（W3）", () => {
  beforeEach(() => {
    clearEngines();
  });

  it("listEnginesByDisplayName：displayName 排序（码点序），缺省 = id，displayName 相同按 id 决胜", () => {
    // 注册序故意与 displayName 序不同——排序键是 manifest displayName 而非注册序
    registerEngineDescriptor("beta", {
      kind: "cli",
      command: process.execPath,
      args: [],
      capabilities: makeManifestSnapshot("Zulu").capabilities,
      portFactory: () => makeFakeEngine("beta"),
      manifest: { displayName: "Zulu" },
    });
    registerEngine("alpha", () => makeFakeEngine("alpha")); // inproc 无 manifest → displayName = id
    registerEngineDescriptor("gamma", {
      kind: "cli",
      command: process.execPath,
      args: [],
      capabilities: makeManifestSnapshot().capabilities,
      portFactory: () => makeFakeEngine("gamma"),
      // 无 displayName → 缺省 = id
    });
    registerEngineDescriptor("delta", {
      kind: "cli",
      command: process.execPath,
      args: [],
      capabilities: makeManifestSnapshot("Zulu").capabilities,
      portFactory: () => makeFakeEngine("delta"),
      manifest: { displayName: "Zulu" },
    });
    // 码点序：'Z'(0x5A) < 'a'(0x61) —— displayName "Zulu" 组（beta/delta，组内按 id
    // 决胜 beta < delta）排在 "alpha"/"gamma" 之前
    expect(listEnginesByDisplayName()).toEqual(["beta", "delta", "alpha", "gamma"]);
  });

  it("firstAvailableEngineId：清单第一项；空注册表 undefined（调用方转 engine_not_found）", () => {
    expect(firstAvailableEngineId()).toBeUndefined();
    registerEngineDescriptor("zcode", {
      kind: "cli",
      command: process.execPath,
      args: [],
      capabilities: makeManifestSnapshot("ZCode").capabilities,
      portFactory: () => makeFakeEngine("zcode"),
      manifest: { displayName: "ZCode" },
    });
    registerEngine("pi", () => makeFakeEngine("pi"));
    // 码点序："ZCode"(Z=0x5A) < "pi"(p=0x70)——displayName 序与 id 序不同向正是本用例点
    expect(firstAvailableEngineId()).toBe("zcode");
  });
});

describe("engine_not_found 空清单文案（W3 D4：未发现任何引擎包）", () => {
  it("registered 为空：文案含「No engine packages were discovered」+ 安装指引", () => {
    const err = new EngineNotFoundError("pi", []);
    expect(err.code).toBe("engine_not_found");
    expect(err.message).toContain("No engine packages were discovered");
    expect(err.message).toContain("TAIJI_AGENT_ENGINE_ROOTS");
    expect(err.message).toContain("(none)");
  });

  it("registered 非空：维持既有恢复指引（frontmatter / 默认引擎设置修 typo）", () => {
    const err = new EngineNotFoundError("ghost", ["pi", "zcode"]);
    expect(err.message).toContain("frontmatter");
    expect(err.message).not.toContain("No engine packages were discovered");
  });
});


// ═══ 来源节（原 registry-window-model.test.ts）：registry D6 窗口模型 + routing 网关真实化 ═══
//
// [U5 pi-workflow-run-resource-model] registry D6 改造 + routing 网关真实化单测
//（impl-plan u5 验收 3/4；fake port，不拉真实进程）：
//   1. per-window 引擎不进 singletons：getEngine 返回同步只读代理（capabilities /
//      listModels / validateModel 直读 manifest 注册期快照——同步只读 3 处调用点零改动
//      兼容）；连接级成员（probe/run/read/dispose）fail-fast 抛 WindowScopeEngineError
//      并指路窗口实例解析；
//   2. validateModel 的「catalog 省略 = 成员摘除」形态经代理保形；
//   3. registry 覆盖重注册（引擎包升级换新代码）→ 活窗口旧实例 dispose + 窗口后续
//      解析用新 descriptor 重建实例（D6 末句待实施要求）；等价重注册不触发；
//   4. 网关真实化：processModelOf 读 descriptor manifest 声明（缺省 per-window /
//      inproc 与未注册 → shared-service）；per-window 解析经生产网关创建登记窗口
//      实例、窗口内复用、收尾释放后 respawn。
// 权威源：技术设计 §3.3 决策 6（D6）+ §5 U5 + ADR-0079。
// 整合来源（round 5-g 测试提速）：routing.test.ts（路由三层 + 探针编排单测，
// 纯注入件不触全局 registry，与本体零 mock 冲突）。
// growth gate 文件数义务合并（2026-12-25）：同被测模块 engine/registry.ts，用例体逐字
// 保留；其路由节局部 makeFakeEngine 改名 makeProbeFakeEngine 防与本体同名冲突。

// ── 替身 ─────────────────────────────────────────────────────

function fakeCapabilities(): EngineCapabilities {
  return {
    schemaEnforcement: "native",
    steer: "unsupported",
    conversation: "native",
    personaInjection: "flag",
    eventGranularity: "stream",
    sandbox: "emulated",
    sessionRead: "full",
    resume: "native",
    interrupt: "kill-only",
    permissionMode: "native",
    maxTurns: true,
  };
}

/** 带 dispose 计数的窗口实例替身（网关 createPort / portFactory 产物）。 */
class FakeWindowEnginePort implements EnginePort {
  readonly id: string;
  disposed = 0;
  /** listModels 返回值（注入——同步只读成员转发断言的数据源）。 */
  models: Array<{ id: string }> | null = null;
  constructor(
    id: string,
    opts: { omitValidateModel?: boolean } = {},
  ) {
    this.id = id;
    if (opts.omitValidateModel === true) {
      // 对齐 RemoteEngine 构造器「catalog 省略 → own undefined 遮蔽」的摘除形态
      (this as unknown as { validateModel?: unknown }).validateModel = undefined;
    }
  }
  capabilities(): EngineCapabilities {
    return fakeCapabilities();
  }
  async probe(): Promise<ProbeReport> {
    return { ok: true, engineVersion: "fake-1", checks: [{ name: "invocation", ok: true }] };
  }
  run(_task: Parameters<EnginePort["run"]>[0], _ctx: EngineRunContext): Promise<EngineRunResult> {
    const outcome: AgentOutcome = { content: "", engineId: this.id };
    return Promise.resolve({
      handle: { data: { v: 1, engineId: this.id, sessionRef: {}, adapterVersion: "fake" } },
      outcome,
    });
  }
  async read(_handle: Parameters<EnginePort["read"]>[0]): Promise<SessionView> {
    return { engineId: this.id, turns: [], source: "outcome-only" };
  }
  async dispose(): Promise<void> {
    this.disposed += 1;
  }
  // 可选同步只读成员（对齐 RemoteEngine 面——代理转发条件判定依赖成员存在性）
  listModels(): Array<{ id: string }> | null {
    return this.models;
  }
  validateModel(modelRef: string | undefined): { canonicalRef: string } {
    return { canonicalRef: modelRef ?? "" };
  }
}

/** cli descriptor 构造（portFactory 产出可计数替身；command 变化造「不同引擎」覆盖）。 */
function makeCliDescriptor(
  id: string,
  opts: {
    command?: string;
    packageVersion?: string;
    processModel?: "per-window" | "shared-service";
    modelCatalog?: { dynamic: boolean; models: Array<{ id: string }> } | null;
    ports?: FakeWindowEnginePort[];
    omitValidateModel?: boolean;
  } = {},
): CliEngineDescriptor {
  return {
    kind: "cli",
    command: opts.command ?? `/bin/fake-${id}`,
    args: [],
    capabilities: fakeCapabilities(),
    portFactory: () => {
      const port = new FakeWindowEnginePort(id, { omitValidateModel: opts.omitValidateModel });
      port.models = opts.modelCatalog?.models ?? null;
      opts.ports?.push(port);
      return port;
    },
    manifest: {
      ...(opts.processModel !== undefined ? { processModel: opts.processModel } : {}),
      ...(opts.modelCatalog !== undefined ? { modelCatalog: opts.modelCatalog } : {}),
    },
    packageVersion: opts.packageVersion ?? "1.0.0",
  };
}

// ── D6：getEngine 二分 ──────────────────────────────────────

describe("registry D6：per-window 引擎不进 singletons，getEngine 返回同步只读代理", () => {

  beforeEach(() => {
    resetWorkflowWindowEngineStatesForTest();
    clearEngines();
  });

  afterEach(() => {
    resetWorkflowWindowEngineStatesForTest();
    clearEngines();
    vi.restoreAllMocks();
  });
  it("验收④a：per-window 引擎 getEngine → 代理同步只读直答（capabilities/listModels/validateModel 转发底层快照侧），不抛不连", () => {
    registerEngineDescriptor("pw", makeCliDescriptor("pw", {
      modelCatalog: { dynamic: false, models: [{ id: "only-model" }] },
    }));
    const engine = getEngine("pw");
    expect(engine.capabilities().conversation).toBe("native");
    // 「直读 manifest 快照」的成员实现语义由 remote-engine.test.ts 同步成员形态映射
    // describe 承载；本用例锁定代理对同步只读成员的转发透明性（调用点零改动兼容）。
    expect(engine.listModels!()).toEqual([{ id: "only-model" }]);
    expect(engine.validateModel!("only-model")).toEqual({ canonicalRef: "only-model" });
  });

  it("验收④b：连接级成员 fail-fast → WindowScopeEngineError（错误消息指路窗口实例解析）", () => {
    registerEngineDescriptor("pw", makeCliDescriptor("pw"));
    const engine = getEngine("pw");
    expect(() => engine.probe()).toThrowError(WindowScopeEngineError);
    expect(() => engine.run({ prompt: "p" }, { subagentId: "t" })).toThrowError(WindowScopeEngineError);
    expect(() => engine.read({ data: { v: 1, engineId: "pw", sessionRef: {}, adapterVersion: "x" } }))
      .toThrowError(WindowScopeEngineError);
    expect(() => engine.dispose?.()).toThrowError(WindowScopeEngineError);
    try {
      engine.run({ prompt: "p" }, { subagentId: "t" });
    } catch (err) {
      const e = err as WindowScopeEngineError;
      expect(e.code).toBe("engine_window_scoped");
      expect(e.engineId).toBe("pw");
      expect(e.member).toBe("run");
      expect(e.message).toContain("per-window");
      expect(e.message).toContain("window-instance");
    }
  });

  it("验收④c：validateModel 摘除形态经代理保形（底层成员缺席 → 代理缺席该成员）", () => {
    registerEngineDescriptor("pw-omitted", makeCliDescriptor("pw-omitted", {
      modelCatalog: undefined,
      omitValidateModel: true,
    }));
    const engine = getEngine("pw-omitted");
    expect(typeof (engine as unknown as { validateModel?: unknown }).validateModel).toBe("undefined");
    // 消费方判定形态（model-validation.ts）：typeof !== "function" → 跳过校验恒放行
    expect(typeof engine.validateModel).not.toBe("function");
  });

  it("验收④d：per-window 代理不进 singletons（重复 getEngine 返回同一缓存代理）；shared-service 声明引擎走单例路径", () => {
    registerEngineDescriptor("pw", makeCliDescriptor("pw"));
    const a = getEngine("pw");
    const b = getEngine("pw");
    expect(a).toBe(b); // 代理实现缓存（纯快照读侧）

    const sharedPort = new FakeWindowEnginePort("shared");
    registerEngineDescriptor("zcode-like", makeCliDescriptor("zcode-like", { processModel: "shared-service" }));
    // 覆写 portFactory 换替身单例（descriptor 已注册——重建 descriptor 保持声明）
    registerEngineDescriptor("zcode-like", {
      kind: "cli",
      command: "/bin/fake-zcode-like",
      args: [],
      capabilities: fakeCapabilities(),
      portFactory: () => sharedPort,
      manifest: { processModel: "shared-service" },
      packageVersion: "1.0.0",
    });
    const s1 = getEngine("zcode-like");
    const s2 = getEngine("zcode-like");
    expect(s1).toBe(sharedPort);
    expect(s2).toBe(sharedPort); // shared-service：进程级单例路径（现状保形）
  });

  it("inproc 形态（过渡期宿主内建工厂）判 shared-service：getEngine 单例路径现状保形", () => {
    const port = new FakeWindowEnginePort("inproc-engine");
    registerEngine("inproc-engine", () => port);
    expect(getEngine("inproc-engine")).toBe(port);
    expect(getEngine("inproc-engine")).toBe(port);
  });
});

// ── D6：覆盖重注册触发活窗口 dispose ─────────────────────────

describe("registry D6：覆盖重注册 → 活窗口旧实例 dispose + 后续任务用新代码实例", () => {

  beforeEach(() => {
    resetWorkflowWindowEngineStatesForTest();
    clearEngines();
  });

  afterEach(() => {
    resetWorkflowWindowEngineStatesForTest();
    clearEngines();
    vi.restoreAllMocks();
  });
  it("验收③：覆盖重注册（同 id 不同 command）→ 活窗口实例被 dispose；窗口重新解析 respawn 新实例（新 portFactory 产物）", async () => {
    const portsV1: FakeWindowEnginePort[] = [];
    const portsV2: FakeWindowEnginePort[] = [];
    registerEngineDescriptor("pw", makeCliDescriptor("pw", { command: "/bin/fake-pw-v1", ports: portsV1 }));

    // 窗口创建：per-window 解析（生产网关真实化链路）产出实例并登记
    const runId = "wf-rereg-1";
    const active = resolveWorkflowWindowEnginePort(runId, "pw");
    expect(portsV1).toHaveLength(1);
    expect(workflowWindowEngineState(runId).instances.get("pw")).toBeDefined();

    // 引擎包升级换新代码（command 变化 = 稳定标识不等价 → 覆盖重注册）
    registerEngineDescriptor("pw", makeCliDescriptor("pw", { command: "/bin/fake-pw-v2", ports: portsV2 }));

    // 活窗口旧实例被 dispose（触发不等待——waitFor 收敛）
    await vi.waitFor(() => expect(portsV1[0]!.disposed).toBe(1), { interval: 1 });

    // 窗口状态已被清（触发侧先摘后放）：后续解析 = 新 descriptor 重建（respawn 用新代码）
    const revived = resolveWorkflowWindowEnginePort(runId, "pw");
    expect(revived).not.toBe(active);
    expect(portsV2).toHaveLength(1);
    expect(revived).toBe(portsV2[0]);
  });

  it("等价重注册（同 command/args/version/manifest——发现器重扫常态）不触发活窗口 dispose", async () => {
    const ports: FakeWindowEnginePort[] = [];
    registerEngineDescriptor("pw", makeCliDescriptor("pw", { command: "/bin/fake-pw", ports }));
    const runId = "wf-rereg-equiv";
    resolveWorkflowWindowEnginePort(runId, "pw");
    expect(ports).toHaveLength(1);

    // 同磁盘 manifest 重扫 = 全等 descriptor（新函数实例、同标识字段）
    registerEngineDescriptor("pw", makeCliDescriptor("pw", { command: "/bin/fake-pw", ports: [] }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ports[0]!.disposed).toBe(0); // 幂等重注册零破坏（杀令 B）
  });
});

// ── 网关真实化：processModelOf 读 manifest 注册期快照 ─────────

describe("routing 网关真实化：processModel 读 manifest 注册期快照", () => {

  beforeEach(() => {
    resetWorkflowWindowEngineStatesForTest();
    clearEngines();
  });

  afterEach(() => {
    resetWorkflowWindowEngineStatesForTest();
    clearEngines();
    vi.restoreAllMocks();
  });
  it("归一规则：cli 声明值优先；cli 未声明缺省 per-window；inproc / 未注册 → shared-service", () => {
    expect(engineProcessModelOfDescriptor(makeCliDescriptor("a", { processModel: "shared-service" })))
      .toBe("shared-service");
    expect(engineProcessModelOfDescriptor(makeCliDescriptor("b", { processModel: "per-window" })))
      .toBe("per-window");
    expect(engineProcessModelOfDescriptor(makeCliDescriptor("c"))).toBe("per-window"); // 缺省
    expect(engineProcessModelOfDescriptor(undefined)).toBe("shared-service"); // 未注册
  });

  it("真实网关下 per-window 引擎解析走窗口实例（创建登记 + 窗口内复用），收尾释放后 respawn", () => {
    const ports: FakeWindowEnginePort[] = [];
    registerEngineDescriptor("pw", makeCliDescriptor("pw", { ports }));
    const runId = "wf-gateway-real";
    // processModelOf（生产网关）读 descriptor 快照 → per-window → createPort 创建登记
    const first = resolveWorkflowWindowEnginePort(runId, "pw");
    const second = resolveWorkflowWindowEnginePort(runId, "pw");
    expect(first).toBe(second);
    expect(ports).toHaveLength(1); // 窗口内恰一次创建（复用，零 registry singletons 触达）
    expect(workflowWindowEngineState(runId).ports.get("pw")).toBe(first);

    // 窗口收尾 dispose 后再解析 = respawn（新实例，新代码通道同构）
    return disposeWorkflowWindowEngineState(runId, "test", "gateway-real").then(async () => {
      expect(ports[0]!.disposed).toBe(1);
      const respawned = resolveWorkflowWindowEnginePort(runId, "pw");
      expect(respawned).not.toBe(first);
      expect(ports).toHaveLength(2);
    });
  });

  it("真实网关下 shared-service 声明引擎透传 registry 单例（zcode 保形）；未注册 id → EngineNotFoundError", () => {
    const sharedPort = new FakeWindowEnginePort("zcode-like");
    registerEngineDescriptor("zcode-like", {
      kind: "cli",
      command: "/bin/fake-zcode-like",
      args: [],
      capabilities: fakeCapabilities(),
      portFactory: () => sharedPort,
      manifest: { processModel: "shared-service" },
      packageVersion: "1.0.0",
    });
    const runId = "wf-gateway-shared";
    expect(resolveWorkflowWindowEnginePort(runId, "zcode-like")).toBe(sharedPort);
    expect(resolveWorkflowWindowEnginePort(runId, "zcode-like")).toBe(sharedPort);
    // shared-service 不进窗口表（登记 no-op）
    expect(workflowWindowEngineState(runId).instances.get("zcode-like")).toBeUndefined();

    expect(hasEngine("ghost")).toBe(false);
    expect(getEngineDescriptor("ghost")).toBeUndefined();
    expect(() => resolveWorkflowWindowEnginePort(runId, "ghost")).toThrowError(/engine_not_found/);
  });
});
// routing.test.ts —— 配置路由三层 + 探针编排的单测（fake probe/getEngine 注入，
// 不依赖真机引擎与真实探针）。核心口径：三层任一指定了引擎就按它执行，不可用即
// 结构化错误失败——不换引擎。

/** 最小可运行假引擎（probe 结果可注入）。 */
function makeProbeFakeEngine(id: string, probeOk: boolean): EnginePort {
  return {
    id,
    capabilities: () => ({
      schemaEnforcement: "emulated",
      steer: "unsupported",
      conversation: "unsupported",
      personaInjection: "prompt",
      eventGranularity: "coarse",
      sandbox: "none",
      sessionRead: "outcome-only",
      resume: "cold",
      interrupt: "kill-only",
      permissionMode: "native",
      maxTurns: false,
    }),
    probe: () =>
      Promise.resolve(
        probeOk
          ? { ok: true, engineVersion: "1.0.0", checks: [{ name: "stub", ok: true }] }
          : {
              ok: false,
              engineVersion: "",
              checks: [{ name: "binary", ok: false, detail: "missing" }],
              error: { code: "engine_probe_failed", recovery: "reinstall the engine binary and retry the probe" },
            } satisfies ProbeReport,
      ),
    run: (_t: AgentCallOpts, _c: EngineRunContext) => Promise.reject(new Error("fake: run not implemented")),
    read: (_h: Parameters<EnginePort["read"]>[0]): Promise<SessionView> =>
      Promise.resolve({ engineId: id, turns: [], source: "outcome-only" }),
  };
}

/** routeEngine 的装配器：注册 {pi:ok, zcode:probeOk} 两引擎。 */
function makeRoute(overrides?: {
  zcodeProbeOk?: boolean;
  routing?: Partial<EngineRouteOptions["routing"]>;
}) {
  const engines = new Map<string, EnginePort>();
  engines.set(DEFAULT_ENGINE_ID, makeProbeFakeEngine("pi", true));
  engines.set("zcode", makeProbeFakeEngine("zcode", overrides?.zcodeProbeOk ?? true));
  const probeCalls: string[] = [];
  const opts: EngineRouteOptions = {
    routing: overrides?.routing ?? {},
    probe: (id) => {
      probeCalls.push(id);
      return engines.get(id)!.probe();
    },
    getEngineFn: (id) => {
      const e = engines.get(id);
      if (e === undefined) throw new EngineNotFoundError(id, [...engines.keys()]);
      return e;
    },
    hasEngineFn: (id) => engines.has(id),
    listEnginesFn: () => [...engines.keys()],
  };
  return { opts, probeCalls, engines };
}

// ── 三层优先级（验收 1）──

describe("resolveEngineRouting：三层优先级", () => {
  it("无任何指定 → 全局缺省 'pi'", () => {
    expect(resolveEngineRouting({})).toEqual({ engineId: "pi", source: "default" });
  });

  it("全局默认引擎指定（config defaultEngine=zcode）→ zcode", () => {
    expect(resolveEngineRouting({ globalDefaultEngine: "zcode" })).toEqual({ engineId: "zcode", source: "default" });
  });

  it("frontmatter 指定 > 全局默认", () => {
    expect(resolveEngineRouting({ agentEngine: "zcode", globalDefaultEngine: "pi" })).toEqual({
      engineId: "zcode",
      source: "frontmatter",
    });
  });

  it("调用参数 > frontmatter > 全局默认（三层全设时调用参数胜）", () => {
    expect(
      resolveEngineRouting({ callEngine: "pi", agentEngine: "zcode", globalDefaultEngine: "zcode" }),
    ).toEqual({ engineId: "pi", source: "call" });
  });

  it("空串视为未指定（AgentCallOpts.engine='' 落下一层）", () => {
    expect(resolveEngineRouting({ callEngine: "", agentEngine: "zcode" })).toEqual({
      engineId: "zcode",
      source: "frontmatter",
    });
  });
});

describe("routeEngine：路由 + 探针编排（不可用即失败，不换引擎）", () => {
  it("缺省 pi：免探（零行为变化口径）直接返回引擎", async () => {
    const { opts, probeCalls, engines } = makeRoute();
    const result = await routeEngine(opts);
    expect(result.engine).toBe(engines.get("pi"));
    expect(result.engineId).toBe("pi");
    expect(probeCalls).toEqual([]); // pi 缺省路径不探（D7 轻量口径）
  });

  it("frontmatter 指定 zcode + probe ok：返回 zcode 引擎（探针恰好一次）", async () => {
    const { opts, probeCalls, engines } = makeRoute({ routing: { agentEngine: "zcode" } });
    const result = await routeEngine(opts);
    expect(result.engine).toBe(engines.get("zcode"));
    expect(result.engineId).toBe("zcode");
    expect(result.source).toBe("frontmatter");
    expect(probeCalls).toEqual(["zcode"]);
  });

  it("调用参数指定 zcode：覆盖 frontmatter 的 pi（透传链 A7）", async () => {
    const { opts } = makeRoute({ routing: { callEngine: "zcode", agentEngine: "pi" } });
    const result = await routeEngine(opts);
    expect(result.engineId).toBe("zcode");
    expect(result.source).toBe("call");
  });

  it("未注册 id（调用参数层）：engine_not_found，文案含注册清单（前置暴露）", async () => {
    const { opts } = makeRoute({ routing: { callEngine: "nonexistent" } });
    await expect(routeEngine(opts)).rejects.toThrowError(EngineNotFoundError);
    await expect(routeEngine(opts)).rejects.toThrowError(/Registered engines: pi, zcode/);
  });

  it("未注册 id（frontmatter 层）：同前置暴露，带上 agent frontmatter 来源定位", async () => {
    const { opts } = makeRoute({ routing: { agentEngine: "gone" } });
    const err = await routeEngine(opts).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineNotFoundError);
    expect((err as Error).message).toContain("frontmatter");
  });

  // ── 探针失败：一律结构化失败（无换引擎分支）──

  it("frontmatter 指定 zcode + probe 失败 → engine_probe_failed（不换引擎、不探第二个引擎）", async () => {
    const { opts, probeCalls } = makeRoute({ zcodeProbeOk: false, routing: { agentEngine: "zcode" } });
    const err = await routeEngine(opts).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect((err as EngineError).code).toBe("engine_probe_failed");
    expect((err as EngineError).message).toContain("engine 'zcode'");
    expect(probeCalls).toEqual(["zcode"]); // 不试其他引擎
  });

  it("调用参数显式指定 + probe 失败 → engine_probe_failed（显式意图不被改写）", async () => {
    const { opts } = makeRoute({ zcodeProbeOk: false, routing: { callEngine: "zcode" } });
    const err = await routeEngine(opts).catch((e: unknown) => e);
    expect((err as EngineError).code).toBe("engine_probe_failed");
  });

  it("全局默认引擎 probe 失败（defaultEngine=zcode）→ engine_probe_failed（不回落内置 pi）", async () => {
    const { opts } = makeRoute({ zcodeProbeOk: false, routing: { globalDefaultEngine: "zcode" } });
    const err = await routeEngine(opts).catch((e: unknown) => e);
    expect((err as EngineError).code).toBe("engine_probe_failed");
    expect((err as EngineError).message).toContain("engine 'zcode'");
  });

  it("未注册的缺省引擎（已卸载）→ engine_not_found（不回落首个可用引擎）", async () => {
    const { opts } = makeRoute({ routing: { globalDefaultEngine: "gone" } });
    const err = await routeEngine(opts).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineNotFoundError);
    expect((err as Error).message).toContain("gone");
  });

  it("失败文案带逐项检查摘要，恢复指引含「显式换引擎」的出口", async () => {
    const { opts } = makeRoute({ zcodeProbeOk: false, routing: { callEngine: "zcode" } });
    const err = (await routeEngine(opts).catch((e: unknown) => e)) as EngineError;
    expect(err.message).toContain("checks: [binary:FAIL]");
    expect(err.message).toContain("未自动切换引擎");
    expect(err.recovery).toContain("retry the probe");
    expect(err.recovery).toContain("engine:'<id>'");
  });

  it("显式 model 不再改变判定：probe 失败仍是 engine_probe_failed", async () => {
    const { opts } = makeRoute({ zcodeProbeOk: false, routing: { callEngine: "zcode" } });
    const err = await routeEngine(opts).catch((e: unknown) => e);
    expect((err as EngineError).code).toBe("engine_probe_failed");
  });
});

describe("routeEngineForHost：宿主统一路由", () => {
  /** 本地 pi 引擎实例替身（chat 域 = chatPiEngine / workflow 域 = SAR per-session DI）。 */
  function makeLocalPi(): EnginePort {
    return makeProbeFakeEngine("local-pi", true);
  }

  /** 装配 host 路由参数（registry 面复用 makeRoute 的注入件）。 */
  function makeHostRoute(overrides?: Parameters<typeof makeRoute>[0]): {
    hostOpts: HostRouteOptions;
    probeCalls: string[];
    engines: Map<string, EnginePort>;
    piEngine: EnginePort;
  } {
    const { opts, probeCalls, engines } = makeRoute(overrides);
    const piEngine = makeLocalPi();
    const { routing, ...rest } = opts;
    return { hostOpts: { ...rest, routing: routing ?? {}, piEngine }, probeCalls, engines, piEngine };
  }

  it("pi 请求（缺省）：同步短路——返回值不是 Promise（零微任务）且免探", () => {
    const { hostOpts, piEngine, probeCalls } = makeHostRoute();
    const routed = routeEngineForHost(hostOpts);
    expect(routed).not.toBeInstanceOf(Promise);
    const route = routed as EngineRouteResult;
    expect(route.engine).toBe(piEngine); // 本地 pi 实例接管，不经 registry
    expect(route.engineId).toBe("pi");
    expect(route.source).toBe("default");
    expect(probeCalls).toEqual([]);
  });

  it("显式 engine='pi'：同步短路同形（call source 留痕）", () => {
    const { hostOpts, piEngine } = makeHostRoute({ routing: { callEngine: "pi" } });
    const routed = routeEngineForHost(hostOpts);
    expect(routed).not.toBeInstanceOf(Promise);
    const route = routed as EngineRouteResult;
    expect(route.engine).toBe(piEngine);
    expect(route.source).toBe("call");
  });

  it("非 pi 请求（frontmatter zcode + probe ok）：返回 Promise，resolve 经注入获取引擎", async () => {
    const { hostOpts, engines } = makeHostRoute({ routing: { agentEngine: "zcode" } });
    const routed = routeEngineForHost(hostOpts);
    expect(routed).toBeInstanceOf(Promise);
    const route = await routed;
    expect(route.engine).toBe(engines.get("zcode"));
    expect(route.engineId).toBe("zcode");
  });

  it("非 pi 请求 + probe 失败：reject engine_probe_failed（本地 pi 不接管）", async () => {
    const { hostOpts } = makeHostRoute({ zcodeProbeOk: false, routing: { agentEngine: "zcode" } });
    const err = await (routeEngineForHost(hostOpts) as Promise<EngineRouteResult>).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect((err as EngineError).code).toBe("engine_probe_failed");
  });
});
