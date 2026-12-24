// src/execution/assembly/model-config-service.ts
//
// 配置 + 模型解析领域 Service。"给定 agent 名 + 用户参数 + 主 agent 模型，用哪个模型？"
//
// 与 SubagentService（执行/记录/通知域）正交——本 Service 不碰 pool/store/notifier。
// 上游：SubagentService.execute 内部调 resolveModel。
// session_start 时经 initModel 注入 modelRegistry。

import { EngineError } from "../engine/common/errors.ts";
import { getLogger } from "../../core/logger.ts";
import { AgentRegistry } from "./agent-registry.ts";
import {
  DEFAULT_CONFIG,
  readGlobalConfig,
  type GlobalConfigReadResult,
} from "./config.ts";
import { readEffectiveModelTiers } from "./model-tiers.ts";
import { expandTierResolution } from "./tier-resolution.ts";
import { readScopedModels } from "./scoped-models.ts";
import {
  expandTierRef,
  isAdjudicableTierMiss,
  modelTierTrailLine,
  registerModelTierResolver,
  tierMissHintLine,
  type ModelTierResolution,
  type ModelTierTableRead,
  type TierMissFallthrough,
} from "@zhushanwen/extension-protocol/model-tiers";
import {
  type AgentConfig,
  type ModelInfo,
  type ModelRegistryLike,
  type ResolvedModel,
  resolveModel,
} from "./model-resolver.ts";
import type { ModelOverride } from "../domain/subagent-model.ts";
import type { SubagentsGlobalConfig } from "./types.ts";
import { GLOBAL_SLOT_KEYS } from "../../shared/global-slots.ts";

// ============================================================
// notFoundError 标记本地判读（model-validation.ts RefNotFoundMarker 同款本地声明——
// 标记由 shared/model-ref notFoundError 挂载，结构化判读不跨模块引类型）
// ============================================================

interface RefNotFoundLike {
  refNotFound?: boolean;
  refInput?: string;
}

/** 读错误上的 refNotFound 标记（仅「pi registry 未命中」形态有；无标记返回 undefined）。 */
function readRefNotFoundMarker(err: unknown): { refInput: string } | undefined {
  if (!(err instanceof Error)) return undefined;
  const marker = err as Error & RefNotFoundLike;
  if (marker.refNotFound !== true || marker.refInput === undefined) return undefined;
  return { refInput: marker.refInput };
}

// ============================================================
// 类型
// ============================================================

/** Service 构造参数（进程级，跨 session 不变）。 */
export interface ModelConfigServiceInit {
  agentDir: string;
  /** 项目根目录（ctx.cwd，用于推导 workspaceRoot 扫描 project 级资源）。 */
  cwd: string;
}

/** session_start 注入参数（session 级，每次重建）。 */
export interface ModelServiceSessionInit {
  /** 模型注册表（鉴权 + 发现）。null 立即抛错（fail-fast）。 */
  modelRegistry: ModelRegistryLike | null;
  /** 当前 session ID。 */
  sessionId: string;
  /**
   * 主 agent 当前 model（session_start 时注入，model_select 时刷新）。
   *
   * renderCall 阶段的 ToolRenderContext 不含 model 字段（SDK 限制），无法直接拿到
   * 主 agent model。缓存后 renderCall 的 resolveModel 能命中第三层（ctxModel），
   * 让标题行恢复显示 model——即使未显式传 model 也能展示默认 model。
   *
   * [HISTORICAL] 99f20da1e 引入三层 fallback 后，renderCall 因拿不到 ctxModel
   * 而 resolveModel 拗错→降级不显示 model。此缓存修复该降级。
   */
  ctxModel?: ModelInfo;
  /**
   * 主 agent 当前 thinking 档位（session_start 注入，thinking_level_select 刷新）。
   *
   * 消费点 = 四象限「model 与 thinking 都不显式指定」的继承源：主 agent 跑什么档，
   * 派发的 subagent 就继承什么档（而不是固定拉满）。未注入（裸 pi / 旧宿主）→
   * resolver 回落「模型最高可用档」，与既有行为等价。
   */
  ctxThinking?: string;
}

// ============================================================
// ModelConfigService
// ============================================================

/**
 * 配置 + 模型解析 Service。进程级单例。
 *
 *   ┌──────────────────────────────────────────────────────┐
 *   │  globalConfig（~/.pi/.../config.json，defaultEngine 等）│
 *   │  agentRegistry（agent .md 发现 + frontmatter）         │
 *   │  modelRegistry（SDK 注入的可用模型）                    │
 *   │                                                      │
 *   │  resolveModel: override → agentConfig → 主 agent model │
 *   └──────────────────────────────────────────────────────┘
 */
export class ModelConfigService {
  private globalConfig: SubagentsGlobalConfig;
  /** 最近一次全局配置三态读取结果（构造与 reload 均记录）——路由链据此区分
   *  「明确缺省」与「读失败」（读失败不得静默按缺省引擎派发）。 */
  private lastGlobalConfigRead: GlobalConfigReadResult;
  private readonly agentRegistry: AgentRegistry;
  private readonly agentRegistryDir: string;
  private modelRegistry: ModelRegistryLike | null = null;
  private _sessionId: string | undefined;
  /** 主 agent 当前 model 缓存（session_start 注入，model_select 刷新）。 */
  private _ctxModel: ModelInfo | undefined;
  /** 主 agent 当前 thinking 档位缓存（session_start 注入，thinking_level_select 刷新）。 */
  private _ctxThinking: string | undefined;
  /**
   * [subagent-model-switch §6.2] chat 域用户覆盖记账内存表（进程内当前意图）。
   * 键 = chat 域 subagent record id（workflow run 级覆盖已随 workflow 域重做移除——
   * run 级模型由新域 run log 的 model.overridden 事件承载，不经本表）。
   * 持久化权威 = chat 域 record.modelOverride 事件，本表是「进程内当前意图」的读侧
   * （设计读取规则：解析第 0 层读宿主内存表；内存 miss 按域重建）——写入点 = setModel
   * 编排步骤③。
   */
  private readonly chatModelOverrides = new Map<string, ModelOverride>();
  /**
   * 当前会话的 run 级档位表快照（E4，「下一条消息生效」的机制本体），单槽承载
   * （dmg-r1-5 生命周期收口：原按会话分键的 Map 只增不删，进程级单例下换会话残留累积
   * 到退出；单槽 = 注入器每 run 发布覆盖写，零累积）：槽带发布时会话 id，解析时仅
   * 当请求 sid 与槽 sid 同会话才采信快照——注入段与派发解析同源（E4，同一份读结果）
   * 只对当前会话成立；显式 sid ≠ 当前会话（C-P8 在途解析锚回原会话）现读该会话
   * 生效表（readEffectiveModelTiers(sid) 即原会话的表，锚定语义不变）。无会话上下文
   * 的直接驱动（探针）以 undefined sid 承载（与 undefined 键同形）。
   */
  private runTierTable: { sid: string | undefined; read: ModelTierTableRead } | undefined;
  /**
   * 内存 miss 的按域重建通道（晚绑定回调，装配注入）：chat 域从执行记录链最新记录的
   * modelOverride 字段重建（subagent-service 装配闭包 → store 查询）。未注入 / 回调返回
   * undefined = 无覆盖。
   */
  private rebuildOverride: ((key: string) => ModelOverride | undefined) | undefined;

  constructor(init: ModelConfigServiceInit) {
    this.agentRegistryDir = init.agentDir;
    // 构造即用三态读取：读失败要留痕（旧 loadGlobalConfig 把「坏 JSON」与「文件不存在」
    // 同判缺省且无日志），状态供路由链在派发前显式拒绝。
    this.lastGlobalConfigRead = readGlobalConfig(init.agentDir);
    // failed 态不携带 config（读失败无值可采信）→ 落内置缺省；断言方法会拦下派发。
    this.globalConfig =
      this.lastGlobalConfigRead.status === "failed" ? { ...DEFAULT_CONFIG } : this.lastGlobalConfigRead.config;
    this.agentRegistry = new AgentRegistry();
  }

  // ── 生命周期（index.ts 调）──────────────────────────────

  /**
   * session_start 注入。封装 3 步固定时序：
   *   1. reloadGlobalConfig（复用时拿最新 config）
   *   2. injectModelRegistry（fail-fast：null 抛错）
   *   3. setSessionId + ctxModel/ctxThinking
   *   4. 档位域装配：注册进程级解析槽（闭包锚定本次注入的会话 id）
   */
  initModel(init: ModelServiceSessionInit): void {
    // 1. 重载配置（agent 按需 loadByPath，无预热扫描）
    this.reloadGlobalConfig();

    // 2. modelRegistry（fail-fast）
    if (init.modelRegistry === null) {
      throw new Error("modelRegistry is required but got null");
    }
    this.modelRegistry = init.modelRegistry;

    // 3. sessionId + ctxModel/ctxThinking 缓存（model_select / thinking_level_select 刷新）
    this._sessionId = init.sessionId;
    this._ctxModel = init.ctxModel;
    this._ctxThinking = init.ctxThinking;

    // 4. 档位域（model-tiers）：注册进程级解析槽（幂等覆盖）。闭包锚定 init.sessionId
    //   （C-P8：A 会话时代注册的闭包解析 A 的表，不被后续 initModel 的会话切换串扰）；
    //   快照只由注入器每 run 发布（initModel 不播种现读——C-P2：播种读随即被注入器
    //   读覆盖，且把 B22「快照空→现读」路径挤成死路径）。注册面向不依赖本 Service 的
    //   扩展（session-manager 经 extension-protocol 槽 resolveModelTierRefSync 消费
    //   同一快照语义）。
    const anchoredSid = init.sessionId;
    registerModelTierResolver((raw) => this.resolveTierRefFor(anchoredSid, raw));
  }

  /**
   * 将一次三态读取结果提交到路由缓存（纯赋值幂等）。
   *
   * ok/absent 覆盖缓存、failed 保持缓存不动（坏 JSON 不能把好缓存打回缺省）；
   * 返回入参便于链式消费。用途 = 构造性同源：session_start 初始化与 per-turn 引擎
   * 检测各只读一次文件，同一读取结果既刷新路由缓存又充当检测基准，消灭两次独立
   * 读取之间的分叉窗口（两次读值不一致时检测走 unchanged，状态段/路由永停旧值）。
   */
  applyGlobalConfig(read: GlobalConfigReadResult): GlobalConfigReadResult {
    this.lastGlobalConfigRead = read;
    if (read.status !== "failed") {
      this.globalConfig = read.config;
    }
    return read;
  }

  /**
   * 最近一次全局配置读取状态（ok / absent / failed）。
   *
   * 消费方（引擎路由链）：`failed` = 配置文件存在但读不出来，此时「缺省引擎」是未知量，
   * 必须显式拒绝派发而不是按内置缺省 pi 执行——否则用户配置的引擎会被一次坏 JSON
   * 静默替换。`absent`（文件不存在）是合法缺省，按内置缺省执行。
   */
  getGlobalConfigReadStatus(): GlobalConfigReadResult["status"] {
    return this.lastGlobalConfigRead.status;
  }

  /**
   * 派发前断言全局配置可读（引擎路由链的 chokepoint，先于子代理创建与 worker 启动）。
   *
   * 读失败（配置文件存在但读不出来）时「缺省引擎」是未知量——按内置缺省 pi 继续执行
   * 等于用一次坏 JSON 静默替换用户配置的引擎。此处显式拒绝：结构化错误 + 恢复指引。
   * `absent`（配置不存在）是合法缺省，不拦。
   */
  assertGlobalConfigReadable(): void {
    if (this.lastGlobalConfigRead.status !== "failed") return;
    throw new EngineError(
      "engine_config_unreadable",
      `global config (config.json) exists but cannot be read or parsed, so the default engine is unknown` +
        (this.lastGlobalConfigRead.reason !== undefined ? `: ${this.lastGlobalConfigRead.reason}` : ""),
      "Fix or remove the global config file, then retry — the run is rejected instead of silently running on the built-in default engine.",
    );
  }

  /**
   * 三态重读全局配置并提交缓存（幂等可重入），返回本次读取结果供调用方感知。
   *
   * 从 initModel 提取（设计 D2）：引擎感知检测器 per-turn poll 发现 config 变更时
   * 调用本方法，使「system prompt 现值、路由缓存、变更通知」同 turn 对齐——只改注入
   * 不刷新路由缓存，会出现 prompt 说引擎 B、实际派发跑引擎 A（权威信息源说谎）。
   * 幂等性：只做「读文件 → 按三态提交缓存」单向赋值，无时序状态，重复调用收敛到
   * 同一结果。三态语义（failed 保持缓存、静默回落 DEFAULT 是旧缺陷——读失败曾把
   * 好缓存打回缺省且调用方无法感知）：ok/absent 覆盖、failed 保持并携带原因。
   */
  reloadGlobalConfig(): GlobalConfigReadResult {
    return this.applyGlobalConfig(readGlobalConfig(this.agentRegistryDir));
  }

  /**
   * 刷新主 agent model 缓存。model_select 事件时调用。
   * renderCall 的 resolveModel 读此缓存以显示标题行 model。
   */
  setCtxModel(model: ModelInfo | undefined): void {
    this._ctxModel = model;
    if (model === undefined) this._ctxThinking = undefined;
  }

  /**
   * 刷新主 agent thinking 档位缓存。thinking_level_select 事件时调用。
   * 消费点 = 四象限「model 与 thinking 都不显式指定」的继承档位。
   */
  setCtxThinking(level: string | undefined): void {
    this._ctxThinking = level;
  }

  // ── 模型解析（SubagentService.execute 内部调）──────────────

  /**
   * 解析 agent 的模型（第 0 层用户覆盖短路 + 三层：override → agentConfig → 主 agent model）。
   *
   * @param agentRef     agent 引用（.md 绝对路径；查 agentConfig 的 model override）
   * @param override     调用方显式 override
   * @param ctxModel     主 agent 当前模型（兜底，直接透传）
   * @param agentConfig  已解析的 agent 配置（调用方已加载时复用，避免同一 agentRef 二次 loadByPath）
   * @param userOverride [subagent-model-switch 第 0 层] 用户覆盖记账词形（在场时三层
   *                     整体短路，resolveModel 纯函数同名参数直传——语义见其 doc）。
   */
  resolveModel(
    agentRef: string,
    override?: { model?: string; thinkingLevel?: string },
    ctxModel?: ModelInfo,
    /** 已解析的 agent 配置（调用方已加载时复用，避免同一 agentRef 二次 loadByPath）。 */
    agentConfig?: AgentConfig,
    userOverride?: { model: string; thinkingLevel?: string },
  ): ResolvedModel {
    this.assertReady();
    const config = agentConfig ?? (agentRef ? this.agentRegistry.loadByPath(agentRef) : undefined);
    // 档位展开（E11）先于纯函数：override.model / userOverride.model 命中档位名
    // （无 "/" 且在本会话生效表）时展开为 provider/modelId + 档位自带 thinkingLevel
    // （工具显式 thinkingLevel 优先；档位档不可用钳最高档由纯函数
    // resolveThinkingLevel 兑底）；含 "/" 的具体模型串原样透传走既有四道门
    // （scoped / catalog / auth / thinking 钳制）。失败即 throw（校验型失败，零派发）。
    // [B6 取证] 展开命中的档位留痕（tier id → 展开值）：展开后的串在下游门失败时，
    // 错误原文指向的是展开值（mockllm/ghost-model），不含档位名——归因链断裂。前置
    // 行把「哪个档位解析到了哪个配置值」钉回错误头部（api.md 错误回执表第 4 行）。
    const tierTrail: string[] = [];
    // 未命中透传语境：未命中裸串原样进纯函数裁决，被 catalog 否决（refNotFound）时
    // 在错误前置档位语境行（见下方 catch）。
    const tierMisses: TierMissFallthrough[] = [];
    const expandedOverride = this.expandTierInOverride(override, tierTrail, tierMisses);
    const expandedUserOverride = this.expandTierInUserOverride(userOverride, tierTrail, tierMisses);
    // ctxModel 优先用显式传入（execute 路径），其次用 session 缓存（renderCall 路径）。
    // ctxThinking 恒读 session 缓存（"都不指定"象限的继承源，无 per-call 语义）。
    // scopedAllowList 现读 providers.json（文件即真相，无快照陈旧；空数组 = 未启用）。
    try {
      return resolveModel(
        config,
        this.modelRegistry!,
        expandedOverride,
        ctxModel ?? this._ctxModel,
        expandedUserOverride,
        readScopedModels(this.agentRegistryDir),
        this._ctxThinking,
      );
    } catch (err) {
      // 档位命中的展开值失败 → 前置档位溯源行（每命中一条一行，保持错误原文在后续行——
      // 分类化文案与恢复动作完整保留，B5/B9 的错误码前缀取证字样不动）。展开零命中
      // （tierTrail 空）→ 原样重抛，零行为变化。
      // 未命中透传串被 catalog 否决（notFoundError 的 refNotFound/refInput 结构化标记，
      // shared/model-ref 单源挂载）→ 前置档位语境行（tierMissHintLine：可用档位清单
      // + 恢复动作）；标记保留到包装错误——下游 withCrossEngineHint（subagent-access
      // 既有链）依赖该标记追加跨引擎候选段。其余错误（非未命中裁决形态）不附加。
      const marker = readRefNotFoundMarker(err);
      const missLines = marker !== undefined
        ? tierMisses.map((m) => tierMissHintLine(m.raw, m.availableTierIds))
        : [];
      if (tierTrail.length === 0 && missLines.length === 0) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      const prefix = [...tierTrail, ...missLines].join("\n");
      const wrapped = new Error(`${prefix}\n${reason}`) as Error & {
        refNotFound?: boolean;
        refInput?: string;
      };
      if (marker !== undefined) {
        wrapped.refNotFound = true;
        wrapped.refInput = marker.refInput;
      }
      throw wrapped;
    }
  }

  // ── 派发模型档位（model-tiers：会话分键快照 + 展开单点）────────────────────

  /**
   * 档位引用展开单点（五个派发入口共用）：以当前会话 sid 查快照（未发布回落现读，
   * B22——不回写快照）；可传显式 sessionId 锚定解析（进程级槽闭包在 initModel 锚定
   * 注册时会话——同进程切会话后在途闭包仍解析回原会话的表，C-P8；派发链如需按
   * run 归属会话解析也走本形参）。含 "/" 的具体模型串由 expandTierRef 直接透传，
   * 不经表。
   */
  resolveTierRef(raw: string, sessionId?: string): ModelTierResolution {
    return this.resolveTierRefFor(sessionId ?? this._sessionId, raw);
  }

  /** 按指定会话 sid 解析（槽闭包锚定点；当前会话路径走无参 resolveTierRef）。 */
  private resolveTierRefFor(sid: string | undefined, raw: string): ModelTierResolution {
    // 单槽快照仅在同会话请求时采信（槽带发布时会话 id，dmg-r1-5）；异会话/未发布现读
    // （B22：「快照空 = 本进程尚无 run」是生产可达形态；C-P8 在途锚定由现读该会话
    // 生效表承担）。
    const snap = this.runTierTable;
    const read = snap !== undefined && snap.sid === sid ? snap.read : this.readTierTableNow(sid);
    return expandTierRef(read, raw);
  }

  /** 直写当前会话的 run 级快照（注入器 before_agent_start 现读后按事件会话发布——注入段与解析同源）。 */
  setRunTierTable(sessionId: string | undefined, read: ModelTierTableRead): void {
    this.runTierTable = { sid: sessionId, read };
  }

  /** 当前会话的 run 级快照（undefined = 未发布或槽已被其他会话的发布覆盖）。 */
  getRunTierTable(): ModelTierTableRead | undefined {
    const snap = this.runTierTable;
    return snap !== undefined && snap.sid === this._sessionId ? snap.read : undefined;
  }

  /** 快照未发布时的现读通道（B22；不回写快照）。 */
  private readTierTableNow(sid: string | undefined): ModelTierTableRead {
    try {
      return readEffectiveModelTiers(sid, this.agentRegistryDir);
    } catch (err) {
      // 读链失败（路径推导/宿主配置类异常；readEffectiveModelTiers 内部已把 IO 与
      // 解析失败归 invalid，能抛到这里只剩 sid 形态断言 / store base 解析失败）折成
      // invalid 不折成 empty（B4/C4，ADR-0122 ⑧失败显式上报）：empty = 「本会话没配
      // 档位」的可操作空态，读链坏了不是空态——报 no_tiers 会把用户引去配档位而非修
      // 读链（core_host_not_configured 被报成「未配置档位」是同族误导）。信封字段
      // 以 ModelTierTableRead 为准；path 在任何文件路径成功推导之前即失败，不可知，
      // 以显式标记占位（expandTierRef 的 tier_table_invalid 文案拼 path + reason，
      // 归因语义由 reason 承载）。
      const reason = err instanceof Error ? err.message : String(err);
      getLogger("model-config").warn("[model-tiers] tier table read chain failed; reporting invalid (fail-visible, not empty)", {
        sessionId: sid,
        reason,
      });
      return {
        status: "invalid",
        source: "global",
        path: "(unresolved)",
        reason: `tier table read chain failed: ${reason}`,
      };
    }
  }

  /** 壳展开：override 词形（model 可选）。返回原引用当无档位语义（透传零拷贝）。 */
  private expandTierInOverride(
    override?: { model?: string; thinkingLevel?: string },
    tierTrail?: string[],
    tierMisses?: TierMissFallthrough[],
  ): { model?: string; thinkingLevel?: string } | undefined {
    if (override === undefined || override.model === undefined || override.model.includes("/")) {
      return override;
    }
    const expanded = this.expandTierOrFail(override.model, override.thinkingLevel, tierTrail, tierMisses);
    return { ...override, model: expanded.model, thinkingLevel: expanded.thinkingLevel };
  }

  /** 壳展开：userOverride 词形（model 必填）。 */
  private expandTierInUserOverride(
    userOverride?: { model: string; thinkingLevel?: string },
    tierTrail?: string[],
    tierMisses?: TierMissFallthrough[],
  ): { model: string; thinkingLevel?: string } | undefined {
    if (userOverride === undefined || userOverride.model.includes("/")) {
      return userOverride;
    }
    const expanded = this.expandTierOrFail(userOverride.model, userOverride.thinkingLevel, tierTrail, tierMisses);
    return { ...userOverride, model: expanded.model, thinkingLevel: expanded.thinkingLevel };
  }

  /**
   * 档位命中展开：工具显式 thinkingLevel 优先于档位自带值。命中时向 tierTrail 追加一行
   * 溯源（`tier "<id>" → "<展开值>"`，B6 前置行单源；收集与抛错分立——trail 只在
   * 「展开成功、下游门失败」路径消费）。
   * 未命中（no_tiers / tier_not_found，isAdjudicableTierMiss）不终审：原串原样返回
   * （透传，零改写），交 resolveModel 纯函数既有 catalog 裁决链（assertCanonicalModelRef
   * → notFoundError → 上游 withCrossEngineHint）终审——Did-you-mean 与跨引擎提示不被
   * 档位门截断；miss 语境收集供 resolveModel catch 在 catalog 否决错误上前置
   * tierMissHintLine 档位语境行。tier_table_invalid 仍 throw（表坏是真故障，透传 =
   * 掩盖）。
   */
  private expandTierOrFail(
    raw: string,
    explicitThinkingLevel: string | undefined,
    tierTrail?: string[],
    tierMisses?: TierMissFallthrough[],
  ): { model: string; thinkingLevel?: string } {
    const resolution = this.resolveTierRef(raw);
    if (resolution.kind === "error") {
      if (isAdjudicableTierMiss(resolution)) {
        tierMisses?.push({ raw, availableTierIds: resolution.availableTierIds });
        return { model: raw, thinkingLevel: explicitThinkingLevel };
      }
      throw new Error(`${resolution.code}: ${resolution.message}`);
    }
    if (resolution.kind === "tier" && tierTrail !== undefined) {
      tierTrail.push(modelTierTrailLine(resolution.id, resolution.model));
    }
    return expandTierResolution(resolution, explicitThinkingLevel);
  }

  /**
   * scoped-models 白名单（现读 `<agentDir>/config/providers.json`；读取与归一化
   * 单源见 assembly/scoped-models.ts）。消费方 = catalog 断言调用方（workflow
   * 创建期 / 派发期 / resume）与模型清单注入器。
   */
  getScopedModels(): string[] {
    return readScopedModels(this.agentRegistryDir);
  }

  /** 查询 agent 配置（SubagentService 内部判定 defaultBackground 用）。
   *  undefined = 合法缺省语义（未点名 / 默认 general-purpose 形态）。 */
  getAgentConfig(agentRef?: string): AgentConfig | undefined {
    return agentRef ? this.agentRegistry.loadByPath(agentRef) : undefined;
  }

  /**
   * 查询 agent 配置——显式 ref 失败即 throw（SubagentService.resolveIdentity 用）。
   *
   * 与 getAgentConfig 的语义分界（「用户显式点名」vs「默认 general-purpose」）：
   * 用户显式点名的 agentRef（工具 agent 参数 / workflow agent({agent}) opts）解析
   * 失败 = 配置错误，必须显式报错——错误文案含 <available_subagents> 恢复指引
   * （对齐 workflow name not found 反馈风格），不允许静默降级为无配置
   * general-purpose 形态（systemPrompt/工具白名单全丢且零反馈）。默认形态
   * （不传 agent）走 getAgentConfig：undefined = 合法缺省，走 override → ctxModel 兜底。
   */
  getRequiredAgentConfig(agentRef: string): AgentConfig {
    return this.agentRegistry.loadByPath(agentRef, true);
  }

  // ── 用户覆盖记账（subagent-model-switch §6.2；setModel 编排 + 解析第 0 层消费）──

  /**
   * 写入/替换覆盖记账（进程内当前意图）。同一键再次写入 = 覆盖旧覆盖值（不变量 2
   * ——至多一个覆盖值，不叠加；无清除操作，覆盖只能被下一次切换替换）。
   * 持久化写入不在本方法（编排层经 store.markModelOverride / U4 事件写点落盘）。
   */
  setModelOverride(key: string, override: ModelOverride): void {
    this.chatModelOverrides.set(key, override);
  }

  /**
   * 读取覆盖记账：内存命中直返；miss 经重建回调按域从持久化权威恢复（chat 域 =
   * 执行记录链最新记录的 modelOverride 字段）并回填内存（主 agent 重启后首次解析
   * 的重建形态，§6.2 读取规则）。双 miss = undefined（从未覆盖）。
   */
  getModelOverride(key: string): ModelOverride | undefined {
    const hit = this.chatModelOverrides.get(key);
    if (hit !== undefined) return hit;
    const rebuilt = this.rebuildOverride?.(key);
    if (rebuilt !== undefined) {
      this.chatModelOverrides.set(key, rebuilt);
    }
    return rebuilt;
  }

  /**
   * 注入内存 miss 的按域重建通道（晚绑定，装配点 = SubagentService 构造——store
   * 查询闭包）。传 undefined = 拆除（测试隔离用）。
   */
  setOverrideRebuild(fn: ((key: string) => ModelOverride | undefined) | undefined): void {
    this.rebuildOverride = fn;
  }

  // ── 配置读取（subagent-service 调）────────────────────────

  /** 全局配置深拷贝（调用方拿到副本，改不影响 Service 内部）。 */
  getGlobalConfig(): SubagentsGlobalConfig {
    return structuredClone(this.globalConfig);
  }

  /** 内部：session id 缓存（initModel 注入；当前无消费者，保留供未来 session 作用域需求）。 */
  get sessionId(): string | undefined {
    return this._sessionId;
  }

  /** agent 配置目录（SubagentService 构造 store/SessionRunnerContext 时读）。 */
  getAgentDir(): string {
    return this.agentRegistryDir;
  }

  /** modelRegistry（SubagentService 构造 factoryCtx 时读）。已注入保证非 null。 */
  getModelRegistry(): ModelRegistryLike {
    if (this.modelRegistry === null) {
      throw new Error("modelRegistry not injected (initModel not called?)");
    }
    return this.modelRegistry;
  }

  // ── 内部 ────────────────────────────────────────────────

  /** 校验 modelRegistry 已注入。 */
  private assertReady(): void {
    if (this.modelRegistry === null) {
      throw new Error("modelRegistry not injected (initModel not called?)");
    }
  }
}

// ============================================================
// 进程单例访问器
// ============================================================

// 用 globalThis[Symbol.for] 持有进程单例，避免 jiti 因路径字符串不同加载多份模块
// 导致单例分裂（详见 docs/STANDARDS.md §7.5）。
const MODEL_SERVICE_SLOT_KEY = Symbol.for(GLOBAL_SLOT_KEYS.modelService);

type ModelServiceSlot = { current: ModelConfigService | null };

function getModelServiceSlot(): ModelServiceSlot {
  // globalThis 无 symbol 索引签名，但运行时支持 symbol 键——用 Reflect 安全读写，
  // 避免双重断言。ModelServiceSlot 是运行时保证的固定形状（同文件唯一写入点）。
  let slot = Reflect.get(globalThis, MODEL_SERVICE_SLOT_KEY) as ModelServiceSlot | undefined;
  if (!slot) {
    slot = { current: null };
    Reflect.set(globalThis, MODEL_SERVICE_SLOT_KEY, slot);
  }
  return slot;
}

/** 获取进程单例。session_start 前为 null。 */
export function getModelConfigService(): ModelConfigService | null {
  return getModelServiceSlot().current;
}

/** 设置进程单例（session_start 首次创建时）。 */
export function setModelConfigService(service: ModelConfigService): void {
  getModelServiceSlot().current = service;
}
