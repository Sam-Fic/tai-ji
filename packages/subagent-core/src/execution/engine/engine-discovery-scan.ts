// src/execution/engine/engine-discovery-scan.ts
//
// [W4] 引擎发现器：manifest 解析 + 三级搜索路径 + cli descriptor 装载。
// 设计权威源：docs/architecture/subagent-engine-protocolization.md §3.4 发现与注册；
// 实现级规格 impl-plan §2.4。
//
// 自注册模型（G1「新引擎零改 core」）：引擎包在自己的 package.json 里声明
// `taiji.subagentEngine` manifest，发现器扫描三级搜索路径命中即解析 manifest、
// 装配 cli descriptor（portFactory = W2 EngineClient + RemoteEngine）并经
// registerEngineDescriptor 装载进注册表——core 与本文件都不枚举引擎。
//
// 三级路径：
//   L1 宿主发现根 = env `TAIJI_AGENT_ENGINE_ROOTS`（path.delimiter 分隔）+
//     HostServices.discoveryRoots().engines（宿主模块域，pi 壳在 pi-host.ts 提供）；
//   L2 node 解析 = 宿主进程模块解析域的 node_modules（require.resolve 候选目录链的
//     扫描化，见 deriveNodeModuleRoots）；打包态与 zsw vendor 态自然为空（规格明确
//     这两态 L2 无效）；
//   L3 显式配置 = <agentDir>/subagents/config.json 的 engines{} 段（config.ts），
//     最后装载 = 用户/开发态覆盖（A12⑤ enabled:false 不进清单）。
//
// 发现时机（§3.4）：session_start 扫描一次 + 装载（装载结果即缓存——registry
// descriptors）；hasEngine() 未命中走 ensureEngineDiscovered 同步补扫（只读 manifest
// 不握手——portFactory 惰性，扫描绝不 spawn 引擎进程）。引擎清单派生视图（engines.json）
// 归 engine-discovery.ts syncEnginesFile。
//
// 冲突与失败（A12）：manifest 缺必需字段/不可解析 → warn 跳过该包（不阻断其他引擎）；
// 同 id 覆盖 → debug 留痕（core logger 三值无 info 级，debug 落宿主文件日志）；bin
// 不存在/不可执行 → 标记不可用（不装载、不进清单）；protocol 不兼容 → 同不可用。

import * as path from "node:path";

import { GLOBAL_SLOT_KEYS } from "../../shared/global-slots.ts";

import { CONSERVATIVE_CAPABILITIES } from "./engine-manifest.ts";
import {
  canExecute,
  inspectEnginePackage,
  type DiscoveredEngine,
} from "./engine-inspect-package.ts";

import { getLogger } from "../../core/logger.ts";
import {
  ENGINE_ROOTS_ENV,
  deriveNodeModuleRoots,
  parseEngineRootsEnv,
  scanEngineRoot,
} from "./engine-discovery-roots.ts";
import { getHostServices, type DiscoveryRoot } from "../../core/host-services.ts";
import { getEngineDataDir } from "./common/data-dir.ts";
import { readExplicitEngines } from "./config.ts";
import { EngineClient } from "./client/engine-client.ts";
import { RemoteEngine } from "./client/remote-engine.ts";
import {
  getEngineDescriptor,
  hasEngine,
  normalizeEngineId,
  registerEngineDescriptor,
  type CliEngineDescriptor,
} from "./registry.ts";
import type { EngineCapabilities } from "./types.ts";

const logger = getLogger("subagents");

export { ENGINE_ROOTS_ENV, parseEngineRootsEnv, deriveNodeModuleRoots };
export { inspectEnginePackage };
export type { DiscoveredEngine, PackageInspection } from "./engine-inspect-package.ts";

/** 扫描结果（诊断范围：skip/unusable 逐包留痕原因，对应 A12 负面场景）。 */
export interface DiscoveryScanResult {
  discovered: DiscoveredEngine[];
  skipped: Array<{ pkgDir: string; reason: string }>;
  unusable: Array<{ pkgDir: string; id: string | undefined; reason: string }>;
}

export interface DiscoverEnginesOptions {
  /** 宿主种类（EngineClient pidfile 实例维度命名段：pi 壳 'pi'、runtime 'runtime'）。 */
  hostKind: string;
  /** L3 显式配置目录（<dir>/subagents/config.json 的 engines 段）。缺省 = 无 L3。 */
  agentDir?: string;
  /** 引擎数据根（EngineClient dataDir；缺省 portFactory 执行期 getEngineDataDir 解析）。 */
  dataDir?: string;
  /** env 覆盖（L1 根读取；缺省 process.env——测试注入隔离宿主 env）。 */
  env?: NodeJS.ProcessEnv;
  /** L2 覆盖（测试注入；缺省 = 宿主入口上溯 node_modules 链）。 */
  nodeModuleRoots?: string[];
  /** 附加发现根（调用方/测试追加的 L1 根，语义同 HostServices.engines）。 */
  extraRoots?: DiscoveryRoot[];
}

// ============================================================
// 扫描与装载
// ============================================================

/** 纯扫描（不装载注册表）。装载序 = L1 env → L1 宿主/附加根 → L2 → L3（后者覆盖前者）。 */
export function scanEngines(opts: DiscoverEnginesOptions): DiscoveryScanResult {
  const env = opts.env ?? process.env;
  const result: DiscoveryScanResult = { discovered: [], skipped: [], unusable: [] };
  const present = (entry: DiscoveredEngine): void => {
    const idx = result.discovered.findIndex((d) => d.id === entry.id);
    if (idx >= 0) {
      logger.debug(
        `[engine-discovery] engine id '${entry.id}' from '${entry.source}' overrides earlier ` +
          `discovery from '${result.discovered[idx].source}' — same-id override`,
      );
      result.discovered[idx] = entry;
      return;
    }
    result.discovered.push(entry);
  };

  const visitManifestPackage = (pkgDir: string, source: string): void => {
    const inspection = inspectEnginePackage(pkgDir, source, opts.hostKind, env);
    if (inspection.status === "skip") {
      // 非引擎包（无 manifest 段）的静默 skip 不留痕——扫描常态；其余 skip warn。
      if (!inspection.reason.includes("not an engine package")) {
        logger.warn(`[engine-discovery] skipping ${pkgDir} (${source}): ${inspection.reason}`);
        result.skipped.push({ pkgDir, reason: inspection.reason });
      }
      return;
    }
    if (inspection.status === "unusable") {
      logger.warn(`[engine-discovery] engine unavailable: ${inspection.reason}`);
      result.unusable.push({ pkgDir, id: inspection.id, reason: inspection.reason });
      return;
    }
    present(inspection.entry);
  };

  // L1：env 宿主发现根（打包态主通道，W9 注入）
  for (const dir of parseEngineRootsEnv(env)) {
    scanEngineRoot(dir, (pkgDir) => visitManifestPackage(pkgDir, ENGINE_ROOTS_ENV));
  }
  // L1：宿主发现根第二通道（HostServices.engines）+ 调用方附加根
  const hostRoots = [
    ...(getHostServices().discoveryRoots?.().engines ?? []),
    ...(opts.extraRoots ?? []),
  ];
  for (const root of hostRoots) {
    scanEngineRoot(root.dir, (pkgDir) => visitManifestPackage(pkgDir, root.source));
  }
  // L2：宿主 node_modules（node 解析域；opts.nodeModuleRoots 测试覆盖）
  const nodeRoots = opts.nodeModuleRoots ?? deriveNodeModuleRoots();
  for (const dir of nodeRoots) {
    scanEngineRoot(dir, (pkgDir) => visitManifestPackage(pkgDir, "node-modules"));
  }
  // L3：显式配置（最后装载 = 用户/开发态覆盖）
  if (opts.agentDir !== undefined) {
    for (const [id, entry] of Object.entries(readExplicitEngines(opts.agentDir))) {
      const command = resolveExplicitCommand(entry.command, env);
      if (command === undefined) {
        const reason =
          `engine '${id}' (config.json engines.${id}): command '${entry.command}' not found or not executable`;
        logger.warn(`[engine-discovery] ${reason} — not registering`);
        result.unusable.push({ pkgDir: `config.json engines.${id}`, id, reason });
        continue;
      }
      present(buildExplicitDescriptor(id, command, entry, opts));
    }
  }
  return result;
}

/**
 * 历史发现装载的引擎 id 集（globalThis 槽；供 syncEnginesFile 派生视图生成时从注册表快照剔除
 * 历史装载——跨 dist 主/子入口 bundle 共享同一集合，避免装载写在一侧、派生读在另一侧）。
 */
type LoadedDiscoverySlot = { ids: Set<string> };
const LOADED_DISCOVERY_SLOT_KEY = Symbol.for(GLOBAL_SLOT_KEYS.engineDiscoveryLoadedIds);

function getLoadedDiscoverySlot(): LoadedDiscoverySlot {
  let slot = Reflect.get(globalThis, LOADED_DISCOVERY_SLOT_KEY) as LoadedDiscoverySlot | undefined;
  if (!slot) {
    slot = { ids: new Set<string>() };
    Reflect.set(globalThis, LOADED_DISCOVERY_SLOT_KEY, slot);
  }
  return slot;
}

/**
 * 扫描 + 装载：descriptor 经 registerEngineDescriptor 进注册表（幂等覆盖——重复扫描
 * 安全）。装载覆盖既有注册（含过渡期 inproc pi/zcode——auto 模式下 cli descriptor
 * 胜出即设计 D3 语义）时 debug 留痕。
 */
export function discoverAndRegisterEngines(opts: DiscoverEnginesOptions): DiscoveryScanResult {
  const result = scanEngines(opts);
  for (const entry of result.discovered) {
    const existed = hasEngine(entry.id);
    registerEngineDescriptor(entry.id, entry.descriptor);
    getLoadedDiscoverySlot().ids.add(entry.id);
    if (existed) {
      logger.debug(
        `[engine-discovery] engine '${entry.id}' descriptor overwritten in registry ` +
          `(source '${entry.source}') — same-id override`,
      );
    }
  }
  return result;
}

/**
 * 历史发现装载的引擎 id 快照（派生视图源计算消费方，见 engine-discovery.ts）。
 */
export function loadedDiscoveryIds(): string[] {
  return [...getLoadedDiscoverySlot().ids];
}

/**
 * hasEngine 的补扫面（§3.4 发现时机：快照未命中触发一次同步补扫，只读 manifest
 * 不握手）。消费方 = agent 解析期/路由期的存在性校验接线（宿主侧注入 hasEngineFn
 * 时用本函数替代裸 hasEngine）——「装了包 → 下次解析即可用」。
 */
export function ensureEngineDiscovered(id: string, opts: DiscoverEnginesOptions): boolean {
  if (hasEngine(id)) return true;
  discoverAndRegisterEngines(opts);
  return hasEngine(id);
}

/**
 * 引擎续聊（conversation）能力派生——「这个引擎的子代理能否接收 GUI composer 输入」
 * 的单一判据。GUI 侧 composer 可见性按本派生位出（subagent-composer），不按引擎 id
 * 硬编码；宿主编排 message 资格门（engineSupportsConversation）消费同一能力轴，
 * 两侧判据同源（manifest capabilities），不产生声明漂移。
 *
 * 判定：descriptor.cli 的 manifest capabilities.conversation 非 'unsupported'（native
 * / cold 均可续）→ true；inproc descriptor（过渡形态，无 manifest 面）/ 未发现引擎 /
 * 引擎 id 缺省归一后仍无 descriptor → 保守值（CONSERVATIVE_CAPABILITIES.conversation
 * = 'unsupported'）→ false——未知引擎不渲染输入面。
 */
export function engineConversationCapable(engineId: string | undefined): boolean {
  const descriptor = getEngineDescriptor(normalizeEngineId(engineId));
  const caps = descriptor?.kind === "cli" ? descriptor.capabilities : undefined;
  return (caps ?? CONSERVATIVE_CAPABILITIES).conversation !== "unsupported";
}

/**
 * 引擎模型翻译表读侧（[engine-ref-translation D5] 声明表的宿主投影辅助，与
 * engineConversationCapable 同族的 descriptor 派生位）：manifest `modelTranslation`
 * 声明（pi 词汇 provider 段 → 本引擎原生 provider 段）原样透出，供宿主侧做反向
 * 显示翻译（引擎原生 ref → pi 词汇——子代理盖章值是翻译后 ref，展示链全程 pi
 * 词汇，消费方 = runtime run 详情增强的注入侧）。
 *
 * 判定：descriptor.cli 的 manifest 快照表原样返回（引用透传，表不可变约定与
 * 快照同源）；inproc descriptor（无 manifest 面）/ 未发现引擎 → undefined =
 * 无翻译面（消费方按恒等透传处理，与派发期 translateModelRef 缺席语义对齐）。
 */
export function engineModelTranslationTable(engineId: string | undefined): Record<string, string> | undefined {
  const descriptor = getEngineDescriptor(normalizeEngineId(engineId));
  return descriptor?.kind === "cli" ? descriptor.manifest?.modelTranslation : undefined;
}

/** L3 显式命令解析：含路径分隔符 → 按路径验证；裸命令名 → PATH 查找。失败 = 不可用。 */
function resolveExplicitCommand(command: string, env: NodeJS.ProcessEnv): string | undefined {
  if (command.includes("/") || command.includes("\\")) {
    const p = path.isAbsolute(command) ? command : path.resolve(command);
    return canExecute(p) ? p : undefined;
  }
  const pathVar = env["PATH"] ?? env["Path"] ?? "";
  for (const dir of pathVar.split(path.delimiter)) {
    if (dir === "") continue;
    const p = path.join(dir, command);
    if (canExecute(p)) return p;
  }
  return undefined;
}

/**
 * L3 显式配置的 descriptor：无 manifest 面（用户手工配置 command）→ capabilities 取
 * 全保守值 + warn（gate 同步拦生成，运行期不踩未声明能力）；无 modelCatalog / 无
 * displayName（= id）。无 packageVersion（config.json 引擎无 package.json 版本面——
 * 稳定标识不因版本变化，command/args 变化已覆盖换实例判据）。engineConfig 经
 * initialize.engineConfig 透传。
 */
function buildExplicitDescriptor(
  id: string,
  command: string,
  entry: { args: string[]; config?: Record<string, string>; cwd?: string },
  opts: DiscoverEnginesOptions,
): DiscoveredEngine {
  const env = opts.env ?? process.env;
  logger.debug(
    `[engine-discovery] engine '${id}' registered from config.json engines section with conservative capabilities (no manifest)`,
  );
  const caps: EngineCapabilities = { ...CONSERVATIVE_CAPABILITIES };
  const descriptor: CliEngineDescriptor = {
    kind: "cli",
    command,
    args: entry.args,
    capabilities: caps,
    portFactory: () => {
      // 惰性求值理由同 manifest descriptor portFactory（扫描期早于 configureCore）。
      const dataDir = opts.dataDir ?? getEngineDataDir(env);
      const client = new EngineClient({
        engineId: id,
        command,
        args: entry.args,
        ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
        hostKind: opts.hostKind,
        dataDir,
        envPrefixes: [],
        // [W6 R3 MF-A] host/askUser 应答端不经构造参数注入——reverse-router 消费时
        // 经 host-ui-endpoint 槽现读（D3），本构造点无固化面。
        ...(entry.config !== undefined ? { engineConfig: entry.config } : {}),
        manifestDiagnostics: { capabilities: caps, models: null },
      });
      return new RemoteEngine({
        engineId: id,
        client,
        manifest: { capabilities: caps },
        dataDir,
        hostKind: opts.hostKind,
        ...(entry.config !== undefined ? { engineConfig: entry.config } : {}),
      });
    },
  };
  return {
    id,
    source: "config.json",
    // L3 显式配置无 manifest 段 → processModel 按缺省归一值（'per-window'），与
    // manifest 发现路径的解析产物同形（宿主实例管理分流不因发现源分叉）。
    processModel: "per-window",
    ...(entry.config !== undefined ? { engineConfig: entry.config } : {}),
    descriptor,
  };
}
