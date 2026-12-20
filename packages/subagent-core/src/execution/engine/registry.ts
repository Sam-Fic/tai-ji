// src/execution/engine/registry.ts
//
// 引擎注册表（P1；W3 协议化改造）。设计权威源（现行）：
// docs/architecture/subagent-engine-protocolization.md §3.4 发现与注册 / §3.8 D1（EngineDescriptor
// 双模）+ D4（缺省引擎与 fallback 目标）；实现级规格 impl-plan §2.3。
//
// 为什么需要注册表：引擎身份是「spawn 细节的归属边界」——上层（配置路由/agent 解析）
// 按 id 取引擎，不感知实现类；新引擎接入 = 装一个引擎包（manifest 自注册，W4 发现器
// 装载）或登记一行 inproc 工厂（过渡期），不改上层与既有引擎。
//
// 双模 descriptor（D1）：`{kind:"inproc", factory}`（过渡期——内建 pi/zcode，DoD#5 后
// 随 inproc 分支删除）与 `{kind:"cli", command, args, capabilities, portFactory}`（目标——
// 独立引擎 CLI 包，port 由 W2 RemoteEngine 承担）。上层 getEngine(id) 返回代理，两形态
// 透明：cli descriptor 首次使用才经 portFactory 解析（构造同步、缺包/坏包不在构造期
// throw，§3.5.3 代理形态），失败形态 = 首次协议调用的结构化错误。
//
// 依赖方向（贯穿纪律，协议化后不变）：registry 只依赖 port/types 的类型与 SDK 的
// modelCatalog 条目类型，不 import 任何具体引擎或协议客户端（client/）——cli 形态的
// port 装配（RemoteEngine + EngineClient + 宿主侧参数）归 portFactory 注入方（W4 发现器
// 装载 descriptor 时装配），registry 只持类型与惰性代理。（core/logger 是 facade 基础
// 设施非引擎，dispose best-effort 记日志需要它，不违反本纪律。）

import { getLogger } from "../../core/logger.ts";
import type { ModelCatalogEntry } from "@zhushanwen/subagent-engine-sdk";

import type { EngineCapabilities } from "./types.ts";
import { staticModelListOf, type EngineModelSelectorInput, type EnginePort } from "./port.ts";
import type { EngineProcessModel } from "./window-instances.ts";
import { GLOBAL_SLOT_KEYS } from "../../shared/global-slots.ts";

// core log facade（execution 层统一 "subagents" component，模块顶层缓存惯例）。
const logger = getLogger("subagents");

/** 引擎工厂：惰性创建引擎实例（getEngine 首次取用时执行）。 */
export type EngineFactory = () => EnginePort;

/**
 * 引擎包 manifest 注册期快照（session_start 扫描所得，非握手缓存——设计 §3.3「同步
 * 成员清单」单一同步源原则）。descriptor 携带，cli 形态 port（RemoteEngine）的同步
 * 成员（capabilities/listModels/validateModel）直读本快照。
 *
 * 与 client/remote-engine.ts 的 RemoteEngineManifestSnapshot 是结构闭包（后者多出
 * core 中立类型包装；漂移由 protocol-closure 同族结构互证断言检查）。
 */
export interface EngineManifestSnapshot {
  /** manifest `capabilities`（同步能力位权威，注册期读，无缓存）。 */
  capabilities: EngineCapabilities;
  /**
   * manifest `modelCatalog` 三态（W4 §2.4：缺省 = 不注入保持 undefined；null 合法等价
   * 省略；`models: []` 仅作者显式声明）。解析器不得把省略填成 `[]`——否则「无枚举情形」
   * 语义不可达。
   */
  modelCatalog?: { dynamic: boolean; models: ModelCatalogEntry[] } | null;
  /**
   * manifest `modelTranslation`（[engine-ref-translation D5]）：静态跨引擎翻译表声明
   * （pi 词汇 provider 段 → 本引擎原生 provider 段）。缺省 undefined = 无翻译面。
   * 进注册期快照 = 两件事同时成立：cli 形态 port（RemoteEngine）构造时据此装配
   * translateModelRef；descriptor 稳定标识比较可见本字段——翻译表单改（bin/
   * capabilities 不变）也必须触发 dispose 换新实例。
   */
  modelTranslation?: Record<string, string>;
  /** manifest `displayName`（可选，缺省 = id；D4 缺省引擎回落序的排序键）。 */
  displayName?: string;
  /**
   * manifest `taiji.subagentEngine.processModel`（U0 / ADR-0079 决策 3）：宿主实例
   * 管理分流判据。缺省 undefined = 解析缺省 'per-window'（见
   * engineProcessModelOfDescriptor 的归一规则）。
   */
  processModel?: EngineProcessModel;
}

/** cli 形态 descriptor（目标形态）：引擎 CLI 启动参数 + manifest 快照 + port 装配器。 */
export interface CliEngineDescriptor {
  kind: "cli";
  /** 引擎 CLI 命令（发现器解析后的绝对路径/可执行名；不依赖 PATH）。 */
  command: string;
  /** 引擎 CLI 参数（不含 command 本身）。 */
  args: readonly string[];
  /** manifest `capabilities`（同步能力位权威——gate 同步消费，无缓存）。 */
  capabilities: EngineCapabilities;
  /**
   * cli 形态 EnginePort 实例装配器（core 侧接线通道，非 manifest 面）。生产 = W4
   * 发现器装载 descriptor 时装配（W2 `RemoteEngine` + `EngineClient` + 宿主侧参数
   * dataDir/hostKind/engineConfig 等——registry 不越权猜宿主形态）。必须构造同步、
   * 不 throw（§3.5.3 代理形态：缺包/坏包的失败推迟到首次协议调用）。
   */
  portFactory: EngineFactory;
  /** manifest 快照余项（modelCatalog/modelTranslation/displayName/processModel；capabilities 已提升为直读字段）。 */
  manifest?: Omit<EngineManifestSnapshot, "capabilities">;
  /**
   * 引擎包版本面（package.json `version`，发现器装配时盖章；L3 显式配置无
   * package.json → 缺省 undefined）。参与稳定标识比较——引擎包升级即使 bin 路径与
   * capabilities 碰巧全同，版本变化也必须触发 dispose 换新实例（否则同进程内旧单例
   * 持续跑旧代码直到进程重启）。两侧均 undefined（L3 显式配置 / 旧 descriptor）视为等价。
   */
  packageVersion?: string;
}

/** inproc 形态 descriptor（过渡期）：内建引擎工厂。DoD#5 后随 inproc 分支删除。 */
export interface InprocEngineDescriptor {
  kind: "inproc";
  factory: EngineFactory;
}

/** D1 双模引擎描述符：inproc（过渡期）/ cli（目标）。上层经 getEngine 拿代理，两形态透明。 */
export type EngineDescriptor = InprocEngineDescriptor | CliEngineDescriptor;

/**
 * 缺省引擎 id（D4 重定义：**配置的缺省引擎 id**——config defaultEngine 未配置时的
 * 归一名，不再表达「内置 pi 永久兜底」）。配置值不在已发现清单 → warn + 回落第一个
 * 可用引擎（manifest displayName 稳定序，D4）；全不可用 → 派发期 engine_not_found
 * （「未发现任何引擎包」+ 安装指引）。
 */
export const DEFAULT_ENGINE_ID = "pi";

/**
 * defaultEngine 缺省归一（单一权威源）：空白 / undefined 归一到缺省引擎（'pi'）。
 * 引擎感知检测 diff 与状态段渲染必须对同一读取结果给出同一引擎 id——若两处各自
 * 内联归一，一致性只靠注释人工耦合，漂移即两处说谎；故收敛到本函数供各处调用。
 * sanitize 保证透传值非空，但可能带首尾空格，故 trim 后再判。
 */
export function normalizeEngineId(engine: string | undefined): string {
  return engine?.trim() || DEFAULT_ENGINE_ID;
}

/**
 * engine_not_found（错误规格表第 1 行）：请求的引擎 id 无对应注册/发现结果。
 * 错误文案契约：含已注册引擎清单 + 配置文件指引——配置错误前置暴露（agent 解析期），
 * 不留到运行时神秘失败。
 *
 * D4 全不可用文案：清单为空（未发现任何引擎包）时追加安装指引——此时问题不是 id
 * 写错，而是环境里没有任何引擎包可派发，恢复动作 = 装引擎包/配发现根，不是改 typo。
 */
export class EngineNotFoundError extends Error {
  /** 结构化错误码（错误规格表的 code 列，供调用方程序化分流）。 */
  readonly code = "engine_not_found";
  /** 请求的（未注册的）引擎 id。 */
  readonly engineId: string;
  /** 请求时刻的已注册清单快照（防错误对象跨时间读 Map 的失真）。 */
  readonly registered: readonly string[];
  /** 错误来源定位（agent .md 文件路径 / 配置键等；运行期 getEngine 无来源不传）。 */
  readonly source: string | undefined;

  constructor(engineId: string, registered: readonly string[], source?: string) {
    super(
      `engine_not_found: engine '${engineId}' is not registered. ` +
        `Registered engines: ${registered.length > 0 ? registered.join(", ") : "(none)"}. ` +
        (registered.length === 0
          ? `No engine packages were discovered. ` +
            `Recovery: install an engine package (e.g. @zhushanwen/pi-subagent-cli / @zhushanwen/zcode-subagent-cli), ` +
            `or add its location to TAIJI_AGENT_ENGINE_ROOTS / subagents/config.json engines section.`
          : `Recovery: check the engine id in the agent .md frontmatter (engine: field) or the global ` +
            `default engine setting, fix the typo, or install/register the engine first ` +
            `(registered engines are listed above).`) +
        (source !== undefined ? ` Source: ${source}.` : ""),
    );
    this.name = "EngineNotFoundError";
    this.engineId = engineId;
    this.registered = registered;
    this.source = source;
  }
}

/**
 * id → descriptor（注册表本体）+ id → 惰性单例（getEngine 首次取用创建；重复注册
 * 覆盖时丢弃旧实例）。进程级单例状态，用 globalThis[Symbol.for] 持有防 jiti 双路径
 * 加载分裂（development-guide §7.5），不用模块级 const。
 *
 * [D6 改造（ADR-0079）] singletons 只服务 shared-service 引擎（进程级懒加载单例）；
 * per-window 引擎不进 singletons——窗口实例由窗口对象持有（window-instances 表 +
 * routing/chat-turns 的窗口状态），getEngine 对其返回**同步只读代理**（见
 * readOnlyEngineProxy）。readOnlyProxies 是代理的实现缓存（代理无进程无连接，纯
 * manifest 快照读——缓存的是快照读侧，不是活实例；descriptor 覆盖重注册时清掉）。
 */
const ENGINE_REGISTRY_SLOT_KEY = Symbol.for(GLOBAL_SLOT_KEYS.engineRegistry);

/** 注册表槽位形状（同文件唯一写入点，运行时保证）。 */
interface EngineRegistrySlot {
  descriptors: Map<string, EngineDescriptor>;
  singletons: Map<string, EnginePort>;
  readOnlyProxies: Map<string, EnginePort>;
}

function getRegistrySlot(): EngineRegistrySlot {
  // globalThis 无 symbol 索引签名，但运行时支持 symbol 键——用 Reflect 安全读写，
  // 避免双重断言（同 model-config-service.ts 先例）。
  let slot = Reflect.get(globalThis, ENGINE_REGISTRY_SLOT_KEY) as EngineRegistrySlot | undefined;
  if (!slot) {
    slot = { descriptors: new Map(), singletons: new Map(), readOnlyProxies: new Map() };
    Reflect.set(globalThis, ENGINE_REGISTRY_SLOT_KEY, slot);
  }
  return slot;
}

/**
 * descriptor 的进程形态归一（ADR-0079 决策 3 单一权威判定）：
 *   - cli descriptor：manifest 声明值；未声明 = 缺省 'per-window'（轻壳是常态）；
 *   - inproc descriptor（过渡期宿主内建工厂）：'shared-service'——inproc 实例本就是
 *     进程级单例语义，无窗口进程资源可回收，走 registry 单例路径（现状保形）；
 *   - undefined（id 未注册）：'shared-service'——形态判定不引入新错误形态，调用方
 *     随后的 getEngine/createPort 抛既有 EngineNotFoundError（含安装指引）。
 */
export function engineProcessModelOfDescriptor(
  descriptor: EngineDescriptor | undefined,
): EngineProcessModel {
  if (descriptor === undefined || descriptor.kind !== "cli") return "shared-service";
  return descriptor.manifest?.processModel ?? "per-window";
}

/** 按 id 读 descriptor（不实例化——形态判定 / 网关创建通道；未注册返回 undefined）。 */
export function getEngineDescriptor(id: string): EngineDescriptor | undefined {
  return getRegistrySlot().descriptors.get(id);
}

/**
 * per-window 引擎的 getEngine 代理拒答错误（D6 fail-fast）：连接级成员（probe / run /
 * read / dispose）对窗口作用域引擎经 getEngine 取用一律拒答——防漏改调用点静默 spawn
 * 无人收割的薄壳（G1 静默回归）。错误指路窗口实例解析单点（routing.
 * resolveWorkflowWindowEnginePort / chat 轮轮次解析 / pi-host-binding）。
 */
export class WindowScopeEngineError extends Error {
  /** 结构化错误码（registry 本地面，非引擎协议错误码词表成员）。 */
  readonly code = "engine_window_scoped";
  /** 被拒答的引擎 id。 */
  readonly engineId: string;
  /** 被拒答的 EnginePort 成员名。 */
  readonly member: string;

  constructor(engineId: string, member: string) {
    super(
      `engine_window_scoped: engine '${engineId}' is a per-window engine — its connection-level ` +
        `member '${member}()' is not answerable through getEngine (a process spawned here would ` +
        `be a permanently undisposed orphan). Sync read-only members (capabilities / listModels / ` +
        `validateModel) read the manifest snapshot directly. Recovery: resolve the engine through ` +
        `the window-instance resolution point for your dispatch window (workflow run: ` +
        `resolveWorkflowWindowEnginePort; chat round: ChatTurns.resolveRoundEnginePort) or the ` +
        `engine gateway injected at the SAR probe/getEngineFn seam.`,
    );
    this.name = "WindowScopeEngineError";
    this.engineId = engineId;
    this.member = member;
  }
}

/**
 * per-window 引擎的同步只读代理（D6）：构造同步无连接（底层 RemoteEngine 构造不
 * spawn——§3.5.3 代理形态）；同步只读成员（capabilities / listModels / validateModel）
 * 直读 manifest 注册期快照——8 处生产调用点的同步只读 3 处零改动兼容；连接级成员
 * fail-fast（WindowScopeEngineError，指路窗口实例解析）。
 *
 * validateModel 的「catalog 省略 = 成员摘除」形态保形：RemoteEngine 构造器对省略
 * catalog 置 own undefined ——代理同样缺席该成员（消费方 `typeof engine.validateModel
 * !== "function"` 判定照常跳过校验）。
 *
 * [listModels 异步面 2026-10-25] RemoteEngine.listModels 对无静态枚举的 dynamic
 * 引擎改走协议 RPC（连接级）——代理面绑定 staticModelListOf(descriptor.manifest)
 * 纯快照映射（永不触碰连接：经代理 spawn = 无人登记的孤儿连接，正是本代理要拦的
 * 形态；无静态枚举引擎按 null 降级，与快照时代语义保形）。活清单经窗口实例
 * （resolveWorkflowWindowEnginePort / ChatTurns.resolveRoundEnginePort）取。
 */
function readOnlyEngineProxy(id: string, descriptor: CliEngineDescriptor): EnginePort {
  const engine = descriptor.portFactory();
  const refuse = (member: string): never => {
    throw new WindowScopeEngineError(id, member);
  };
  return {
    id: engine.id,
    capabilities: () => engine.capabilities(),
    probe: () => refuse("probe"),
    run: () => refuse("run"),
    read: () => refuse("read"),
    ...(engine.listModels !== undefined
      ? { listModels: () => staticModelListOf(descriptor.manifest?.modelCatalog) }
      : {}),
    ...(engine.validateModel !== undefined
      ? { validateModel: (modelRef: EngineModelSelectorInput) => engine.validateModel!(modelRef) }
      : {}),
    ...(engine.translateModelRef !== undefined
      ? { translateModelRef: (modelRef: string) => engine.translateModelRef!(modelRef) }
      : {}),
    dispose: () => refuse("dispose"),
  };
}

/** descriptor → port 装配器（两形态透明收敛点：inproc = factory，cli = portFactory）。 */
function portFactoryOf(descriptor: EngineDescriptor): EngineFactory {
  return descriptor.kind === "inproc" ? descriptor.factory : descriptor.portFactory;
}

/**
 * [R1 D6] 触发引擎 dispose：同步调用拿 Promise 不 await（「触发不等待」，D6①——
 * dispose 的同步部分〔fire close 帧 + 同步 SIGTERM〕由引擎实现保证在返回 Promise 前
 * 完成，registry 不等待异步段）。同步 throw 与异步 reject 均记日志吞掉，绝不外溢
 * 阻断调用方——重注册替换（D6②）与宿主收割（D6③）都是 best-effort 面，且 reject
 * 无人接会成为 unhandledRejection 崩宿主。两条 dispose 路径共用本函数。
 */
function triggerEngineDispose(engine: EnginePort, source: string): void {
  if (typeof engine.dispose !== "function") return;
  try {
    engine.dispose().then(undefined, (err: unknown) => {
      logger.warn(
        `[engine-registry] engine '${engine.id}' dispose rejected (${source}, best-effort continue): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
  } catch (err) {
    logger.warn(
      `[engine-registry] engine '${engine.id}' dispose threw synchronously (${source}, best-effort continue): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/**
 * 登记引擎工厂（inproc 快捷形态，等价 registerEngineDescriptor(id, {kind:"inproc", factory})）。
 * 重复注册同一 id = 覆盖（组合根可能多次执行，如每次 session_start 重跑 registerPiEngine
 * ——幂等覆盖保证不炸也不堆积），覆盖时丢弃缓存的旧单例，让下一次 getEngine 用新
 * descriptor 重建。inproc 覆盖恒走 dispose 分支（见 isStableEquivalentDescriptor——
 * inproc 无磁盘来源的稳定标识字段，等价性无从证明）。
 *
 * [R1 D6②] 覆盖前对已实例化的旧单例触发 dispose（防泄漏——旧实例可能持有常驻进程/
 * 长连接）；触发不等待 + 失败不阻断（见 triggerEngineDispose），幂等覆盖语义不变。
 */
export function registerEngine(id: string, factory: EngineFactory): void {
  registerEngineDescriptor(id, { kind: "inproc", factory });
}

/**
 * [D2b] 稳定标识比较的键序规范化 stringify：对象键排序后序列化，数组序保留
 * （modelCatalog.models 的枚举序有语义）。直接 JSON.stringify 依赖键序——L3 保守
 * capabilities（spread 构造）与 manifest 解析路径（解析器固定序）同内容不同键序会
 * 误判不等价，故比较前规范化。
 */
function stableDescriptorKey(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableDescriptorKey).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableDescriptorKey(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

/**
 * [D2b/D6] 稳定标识等价判定：同 id 重注册时新旧 descriptor 是否「同一引擎」。
 *
 * 稳定标识字段集（实施期对照 discovery 写入 CliEngineDescriptor 的实际字段集核定，
 * = 除 portFactory 外的全部字段）：
 *   - kind（cli / inproc 实现形态不同 = 不同引擎）
 *   - command + args（spawn 面：bin 路径与启动参数）
 *   - capabilities（能力位——引擎包升级改能力侧时标识必须变化，触发 dispose 换新
 *     实例，否则与「真换引擎」场景自相矛盾）
 *   - manifest 余项（modelCatalog + modelTranslation + displayName + processModel——manifest
 *     派生版本面）
 *   - packageVersion（package.json version——包版本面：升级即使 bin/capabilities
 *     碰巧全同也要换新实例，防旧单例跑旧代码）
 * portFactory 闭包不参与比较：每次 discovery 重跑都是新函数实例，但等价标识下其
 * 产物行为等价；闭包内捕获的 engineConfig（L3 显式配置）与 entry.cwd（config.json
 * 显式登记的引擎工作目录，同经 buildExplicitDescriptor 的 portFactory 闭包消费）
 * 同理不在比较面——改 config.json 的 engineConfig / cwd 都不会触发换实例，属既定
 * 接受面（command/args 变化会）。
 *
 * inproc 形态恒判不等价：仅有 factory 闭包、无磁盘来源字段，等价性无从证明；且
 * inproc 工厂闭包捕获宿主模块图状态（ctx 等），物理上不可跨 reload 存活——保留
 * 现状 dispose 是唯一安全语义。cli 形态（独立引擎进程 + host-ui-endpoint 槽现读）
 * 才具备跨 reload 存活前提。
 */
function isStableEquivalentDescriptor(
  previous: EngineDescriptor | undefined,
  next: EngineDescriptor,
): boolean {
  if (previous === undefined || previous.kind !== "cli" || next.kind !== "cli") {
    return false;
  }
  if (previous.command !== next.command || previous.args.length !== next.args.length) {
    return false;
  }
  for (let i = 0; i < previous.args.length; i += 1) {
    if (previous.args[i] !== next.args[i]) return false;
  }
  return (
    previous.packageVersion === next.packageVersion &&
    stableDescriptorKey(previous.capabilities) === stableDescriptorKey(next.capabilities) &&
    stableDescriptorKey(previous.manifest) === stableDescriptorKey(next.manifest)
  );
}

/**
 * 活跃窗口实例 dispose 的广播槽（D6 覆盖重注册触发的反向通知通道）：窗口实例分散
 * 在各窗口对象上（workflow run / chat 轮次各自的窗口状态），registry 不反向依赖
 * 窗口挂载模块（会成环——routing import registry）——窗口状态段（routing.ts）在
 * 首个窗口创建时把「dispose 全部活窗口实例」经本槽登记，registry 覆盖重注册时
 * 触发。globalThis[Symbol.for] 槽位纪律（registry 同款）。
 */
const ACTIVE_WINDOW_DISPOSER_SLOT_KEY = Symbol.for(GLOBAL_SLOT_KEYS.activeWindowEngineDisposer);

/** 窗口状态段接线口：登记「dispose 全部活窗口引擎实例」的执行体（重复登记覆盖）。 */
export function setActiveWindowEngineDisposer(
  disposer: () => Promise<void> | void,
): void {
  Reflect.set(globalThis, ACTIVE_WINDOW_DISPOSER_SLOT_KEY, { current: disposer });
}

/** 触发活窗口实例 dispose（fire-and-forget；异常留痕不阻断注册链）。 */
function triggerActiveWindowEngineDispose(source: string): void {
  const slot = Reflect.get(globalThis, ACTIVE_WINDOW_DISPOSER_SLOT_KEY) as
    | { current?: () => Promise<void> | void }
    | undefined;
  const disposer = slot?.current;
  if (disposer === undefined) return;
  try {
    Promise.resolve(disposer()).then(undefined, (err: unknown) => {
      logger.warn(
        `[engine-registry] active-window engine dispose rejected (${source}, best-effort continue): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
  } catch (err) {
    logger.warn(
      `[engine-registry] active-window engine dispose threw synchronously (${source}, best-effort continue): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/**
 * 登记引擎 descriptor（D1 双模注册入口）。inproc（过渡期内建引擎）与 cli（引擎包，
 * portFactory 由发现器装配）两形态。
 *
 * [D2b] 覆盖语义二分：
 *   - 稳定标识等价（见 isStableEquivalentDescriptor）→ **幂等重注册**：保留已实例化
 *     单例不 dispose（descriptor 替换、singleton 不删——新 portFactory 生效于单例
 *     缺席的下次 getEngine）。这是 reload / jiti 模块重载后 factory 重跑、
 *     discoverAndRegisterEngines 对同一磁盘 manifest 重扫的常态：等价重注册 dispose
 *     一个持有在途 run 的引擎去换一个行为等价的引擎，是零收益纯破坏（杀令 B）。
 *   - 标识不等价 → 现状 dispose + 删单例（防泄漏语义保留——旧实例可能与新
 *     descriptor 不兼容，如引擎包升级后 bin 相同但能力侧变化）。
 */
export function registerEngineDescriptor(id: string, descriptor: EngineDescriptor): void {
  const slot = getRegistrySlot();
  if (isStableEquivalentDescriptor(slot.descriptors.get(id), descriptor)) {
    slot.descriptors.set(id, descriptor);
    return;
  }
  const previous = slot.singletons.get(id);
  if (previous) triggerEngineDispose(previous, `registerEngineDescriptor('${id}') overwrite`);
  // per-window 代理缓存随 descriptor 替换失效（新 descriptor 的新 manifest 快照）。
  slot.readOnlyProxies.delete(id);
  // [D6 待实施要求（ADR-0079）] 覆盖重注册（引擎包升级换新代码）对还活着的窗口实例
  // 同样触发 dispose，不等窗口收尾——per-window 实例不进 singletons，单例触达不了；
  // 「升级即换新代码」由本触发 + 窗口后续任务经窗口解析单点按新 descriptor 重建
  // 共同兑现。触发不等待 + 失败留痕不阻断（同 triggerEngineDispose 纪律）。
  triggerActiveWindowEngineDispose(`registerEngineDescriptor('${id}') overwrite`);
  slot.descriptors.set(id, descriptor);
  slot.singletons.delete(id);
}

/**
 * [R1 D6③] 对已实例化的引擎单例触发 dispose（触发不等待）。宿主唯一收割入口
 * （session-runner markAllSpawnedChildrenDead）在杀 per-record children 之前调用——
 * 常驻进程的回收归引擎 dispose，本函数只负责按序触发。
 *
 * 只遍历 singletons（[D6 改造] = shared-service 引擎；per-window 引擎不进
 * singletons——其窗口实例的停机回收由 stdin EOF 自灭链承载：宿主退出 → pi 宿主死 →
 * 薄壳 stdin EOF → 自灭防御机制杀进程组连带孙进程，构造性覆盖全部窗口实例）。
 * 已实例化才可能持有常驻资源，绝不经 getEngine 实例化未用引擎（停机路径反向创建
 * 资源违背停机语义）。dispose 后不删单例——幂等与「dispose 后首个 run 自动重建」
 * 由引擎实现承诺（§3.4 不变量 4），registry 不越权管理引擎内部生命周期。
 */
export function disposeEngines(): void {
  for (const engine of getRegistrySlot().singletons.values()) {
    triggerEngineDispose(engine, "disposeEngines()");
  }
}

/**
 * 按 id 取引擎代理（两形态透明；[D6 改造] 按进程形态二分）：
 *   - shared-service 引擎（含 inproc 过渡形态）：惰性单例（descriptor 首次使用才
 *     解析——构造同步、缺包/坏包不在本函数期 throw，§3.5.3 代理形态；cli 形态实例
 *     = W2 RemoteEngine，失败形态是首次协议调用的结构化错误）；
 *   - per-window 引擎：**不进 singletons**（窗口实例由窗口对象持有——workflow run /
 *     chat 轮次的窗口状态，取用走窗口实例解析单点），本函数返回同步只读代理
 *     （readOnlyEngineProxy：同步成员直答 manifest 快照、连接级成员 fail-fast——
 *     防漏改调用点静默 spawn 无人收割的薄壳 = G1 静默回归）。代理按 id 缓存
 *     （纯快照读侧，无进程资源；descriptor 覆盖重注册时失效重建）。
 */
export function getEngine(id: string): EnginePort {
  const slot = getRegistrySlot();
  const cached = slot.singletons.get(id);
  if (cached) return cached;
  const descriptor = slot.descriptors.get(id);
  if (!descriptor) {
    throw new EngineNotFoundError(id, listEngines());
  }
  // per-window 判定恒含 cli（engineProcessModelOfDescriptor 对 inproc 恒
  // shared-service）——此处的 kind 窄化是类型层面冗余、语义层面恒真。
  if (descriptor.kind === "cli" && engineProcessModelOfDescriptor(descriptor) === "per-window") {
    const proxy = slot.readOnlyProxies.get(id);
    if (proxy) return proxy;
    const created = readOnlyEngineProxy(id, descriptor);
    slot.readOnlyProxies.set(id, created);
    return created;
  }
  const engine = portFactoryOf(descriptor)();
  slot.singletons.set(id, engine);
  return engine;
}

/** id 是否已注册（agent 解析期的配置校验入口——不取实例、不触发 port 装配副作用）。 */
export function hasEngine(id: string): boolean {
  return getRegistrySlot().descriptors.has(id);
}

/** 已注册引擎 id 清单（稳定序 = 注册序；错误文案与 GUI 引擎选择器共用）。 */
export function listEngines(): string[] {
  return [...getRegistrySlot().descriptors.keys()];
}

/**
 * 已发现引擎按 manifest `displayName` 稳定序排序（D4 缺省引擎回落序的单一权威）。
 * displayName 缺省 = id（inproc 形态无 manifest 恒用 id）；排序 = 码点序（不用
 * localeCompare——跨环境字节稳定，同 model-prompt.ts 字节稳定先例）；displayName
 * 相同按 id 决胜，保证全序确定。
 */
export function listEnginesByDisplayName(): string[] {
  const slot = getRegistrySlot();
  const keyed = [...slot.descriptors.entries()].map(([id, descriptor]) => {
    const displayName =
      descriptor.kind === "cli" ? (descriptor.manifest?.displayName ?? id) : id;
    return { id, displayName };
  });
  keyed.sort((a, b) =>
    a.displayName !== b.displayName
      ? a.displayName < b.displayName ? -1 : 1
      : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  return keyed.map((k) => k.id);
}

/**
 * 第一个可用引擎 id（D4 回落目标：缺省引擎不在清单 / fallback 目标的「首个可用」）。
 * 空注册表返回 undefined——调用方按 D4 转 engine_not_found（「未发现任何引擎包」+
 * 安装指引），不静默。
 */
export function firstAvailableEngineId(): string | undefined {
  return listEnginesByDisplayName()[0];
}

/**
 * 清空注册表（测试隔离专用：防止用例间 descriptor/单例泄漏串扰）。
 * 生产代码禁用——进程内注册表是全局状态，清空会让已获取的引擎句柄与新注册表脱钩。
 */
export function clearEngines(): void {
  const slot = getRegistrySlot();
  slot.descriptors.clear();
  slot.singletons.clear();
  slot.readOnlyProxies.clear();
}
