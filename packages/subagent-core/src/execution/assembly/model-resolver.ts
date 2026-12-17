// src/core/model-resolver.ts
//
// 模型解析（三层）：
//   1. 用户显式 override（tool 参数 model，平铺在 subagent params 顶层）→ registry lookup + auth
//   2. agent .md frontmatter model（agent 作者指定）→ registry lookup + auth
//   3. 主 agent 当前模型（ctx.model）→ 直接透传，无需 lookup
//
// 设计：默认与主 agent 同模型（零配置）。只有「有人显式指定 model」时才查
// registry 做解析 + 鉴权校验。thinkingLevel 同链路，无指定时 undefined。

// [U1 ModelRef 全等裁决] THINKING_ORDER / ThinkingLevel / strip / 裁决入口收拢到
// shared/model-ref.ts（单一权威），此处 re-export 保持既有 import 路径不变
//（subagent-tool / tool-workflow 的 schema 枚举从本模块派生）。
import {
  THINKING_ORDER,
  assertCanonicalModelRef,
  modelRefFromVerified,
  parseModelSelector,
} from "../../shared/model-ref";
import { getLogger } from "../../core/logger.ts";
import { assertModelWithinScoped } from "../../shared/scoped-models.ts";

const logger = getLogger("model-resolver");

export { THINKING_ORDER };
export type { ThinkingLevel } from "../../shared/model-ref";

/** 解析失败时错误信息列出的可用模型上限（防超长错误信息）。 */
const MODEL_LIST_LIMIT = 20;

/**
 * ModelRegistry 的最小接口（duck-typed，测试可 mock）。
 * 字段结构与 Pi SDK 的 ctx.modelRegistry 对齐。
 */
export interface ModelRegistryLike {
  /** 返回所有已配置鉴权的可用模型。 */
  getAvailable(): ModelInfo[];
  /** 按 (provider, modelId) 查找。 */
  find(provider: string, modelId: string): ModelInfo | undefined;
  /** 校验模型鉴权是否就绪。 */
  hasConfiguredAuth(model: unknown): boolean;
}

/**
 * 模型信息（registry 返回元素 / ctx.model 鸭子类型兼容）。
 * ctx.model（SDK Model<Api>）是此类型的超集，运行时直接当 ModelInfo 用。
 */
export interface ModelInfo {
  id: string;
  name: string;
  provider: string;
  reasoning: boolean;
  thinkingLevelMap?: Record<string, unknown>;
  contextWindow?: number;
}

/** agent .md frontmatter 解析结果。 */
export interface AgentConfig {
  /** agent 名（文件名 basename）。 */
  name: string;
  /** system prompt（markdown 正文）。 */
  systemPrompt: string;
  /** tool allowlist（三层过滤之一）。 */
  tools?: string[];
  /** 默认模型 override（"provider/modelId"）。agent 作者显式指定。 */
  model?: string;
  /** 默认 thinkingLevel override。 */
  thinkingLevel?: string;
  /** 默认 background 模式（true 时无显式 wait 走 background）。 */
  defaultBackground?: boolean;
  /**
   * 执行引擎 id（agent .md frontmatter engine 字段，D9 per-agent 主通道）。
   * 解析期已对注册表校验（未注册 id 在 agent-registry 抛 EngineNotFoundError）；
   * 执行侧（P4 路由层）按 调用参数 > 本字段 > 全局默认 三层取值。
   */
  engine?: string;
}

/** 解析结果（model 实例 + 生效的 thinkingLevel）。 */
export interface ResolvedModel {
  model: ModelInfo;
  thinkingLevel: string | undefined;
}

// ============================================================
// 常量
// ============================================================

// MODEL_LIST_LIMIT 与 THINKING_ORDER 随 suggestSimilarModels/lookupModel 一并迁入
// shared/model-ref.ts（U1 裁决单一入口）。

// ============================================================
// 解析
// ============================================================

/**
 * 三层模型解析：
 *
 *   ╔═══════════════════════════════════════════════════════════════╗
//   ║  优先级（高→低）:                                              ║
//   ║    0. userOverride.model   （用户覆盖记账，最高）                ║
//   ║    1. paramOverride.model  （调用方显式指定，tool 参数）         ║
//   ║    2. agentConfig.model    （agent .md frontmatter）            ║
//   ║    3. ctxModel             （主 agent 当前模型，直接透传）       ║
//   ║                                                                ║
//   ║  档位规则（2026-12 用户裁决；三处入口同一张表）：                ║
//   ║    model + thinking → 按指定；该模型不可用 → 最高可用档          ║
//   ║    仅 thinking       → 失败（无显式模型来源时）                 ║
//   ║    仅 model          → 该模型最高可用档                        ║
//   ║    都不给            → 主 agent 模型 + 主 agent 当前档位        ║
//   ║                                                                ║
//   ║  「显式模型来源」= paramOverride.model ∪ agentConfig.model ∪    ║
//   ║  userOverride.model。任一在场，thinking 单独给出即合法。         ║
//   ║  模型不存在 / 无凭据一律抛错（绝不静默换模型）；档位不可用只钳    ║
//   ║  到同一模型的最高可用档——同模型内换档不构成「用 X 实际用 Y」。   ║
//   ╚════════════════════════════════════════════════════════════════╝
 *
 * @param agentConfig     agent .md 解析结果（查 model override + thinkingLevel）
 * @param modelRegistry   registry（仅 override 路径用）
 * @param paramOverride   调用方显式 override
 * @param ctxModel        主 agent 当前模型（兜底，直接透传）
 * @param userOverride    [subagent-model-switch 第 0 层] 用户覆盖记账词形
 *                        （canonical ref + 可选档位）。在场时**直接 lookup 解析
 *                        覆盖值返回**——三层整体短路（不变量 4：解析产物恒等于
 *                        覆盖值解析产物，不存在「覆盖了但下一轮还是旧模型」）。
 *                        缺席时现行三层原样。档位候选链（覆盖路径）：
 *                        paramOverride.thinkingLevel > userOverride.thinkingLevel >
 *                        覆盖串内联后缀 > agentConfig.thinkingLevel > frontmatter
 *                        串内联 > 最高档兜底（§6.2 记账形状）。
 * @param ctxThinking     主 agent 当前档位（session_start 注入 / thinking_level_select
 *                        刷新）。只在「模型来自 ctxModel 且档位无显式请求」时取用；
 *                        经同一档位裁决钳制，模型能力表外收敛到最高档。
 *
 * 档位不可用的裁决（2026-12 用户裁决，替换原「显式指定即抛错」零宽容）：
 * 钳到**同一模型的最高可用档**并留 warning。同模型内换档不构成「用 X 实际用 Y」；
 * 模型本身的错误（不存在 / 无凭据）仍一律抛错，不降级。
 */
/** 取第一个已定义的值（档位优先级展开用；undefined 视为「未指定」）。 */
function firstDefined<T>(...values: readonly (T | undefined)[]): T | undefined {
  for (const value of values) {
    if (value !== undefined) return value;
  }
  return undefined;
}

/** frontmatter 模型串的内联档位后缀（resolveModel 拆出；agentConfig.model 缺席 =
 * undefined——无内联可解析）。 */
function inlineThinkingOfAgentConfig(agentConfig: AgentConfig | undefined): string | undefined {
  return agentConfig?.model !== undefined ? parseModelSelector(agentConfig.model).thinkingLevel : undefined;
}

export function resolveModel(
  agentConfig: AgentConfig | undefined,
  modelRegistry: ModelRegistryLike,
  paramOverride?: { model?: string; thinkingLevel?: string },
  ctxModel?: ModelInfo,
  userOverride?: { model: string; thinkingLevel?: string },
  scopedAllowList?: readonly string[],
  ctxThinking?: string,
): ResolvedModel {
  assertExplicitModelPresent(agentConfig, paramOverride, userOverride);
  if (userOverride !== undefined) {
    return resolveUserOverrideLayer(agentConfig, modelRegistry, paramOverride, userOverride, scopedAllowList);
  }
  if (paramOverride?.model) {
    return resolveParamOverrideLayer(paramOverride.model, paramOverride.thinkingLevel, agentConfig, modelRegistry, scopedAllowList);
  }
  if (agentConfig?.model) {
    return resolveAgentConfigLayer(agentConfig.model, agentConfig.thinkingLevel, paramOverride?.thinkingLevel, modelRegistry, scopedAllowList);
  }
  if (ctxModel) {
    return resolveCtxModelLayer(ctxModel, modelRegistry, agentConfig, paramOverride, ctxThinking);
  }
  throwNoAvailableModel(modelRegistry);
}

/**
 * 四象限「仅 thinking 失败」守卫：thinking 是模型的从属属性，没有任何显式模型
 * 来源时无法判定该档位属于哪个模型——退回调用方自纠，而不是套在继承模型上猜
 * （2026-12 用户裁决）。“显式来源”含 batch run 级参数合并后的 paramOverride，
 * 以及 agent .md frontmatter（agent 作者的显式声明）。
 */
function assertExplicitModelPresent(
  agentConfig: AgentConfig | undefined,
  paramOverride?: { model?: string; thinkingLevel?: string },
  userOverride?: { model: string; thinkingLevel?: string },
): void {
  if (
    paramOverride?.thinkingLevel !== undefined
    && paramOverride.model === undefined
    && agentConfig?.model === undefined
    && userOverride === undefined
  ) {
    throw new Error(
      `thinkingLevel "${paramOverride.thinkingLevel}" requires an explicit model. ` +
        `Pass model together with thinkingLevel (an agent .md frontmatter model also counts), ` +
        `or omit thinkingLevel to inherit the caller's model and thinking level.`,
    );
  }
}

/**
 * 0. [subagent-model-switch 第 0 层] 用户覆盖记账（最高优先级——用户覆盖赢，
 * 优先于调用参数与 agent frontmatter 显式指定的模型，裁决记录「覆盖优先级」行）。
 * 覆盖在场 → 直接 lookup 解析覆盖值返回，三层整体不触达（不变量 4 的机器核对点）。
 * 覆盖值经同一裁决链（assertCanonicalModelRef 全等 + auth + 档位裁决）——不能把
 * 用户带进一个注定启动失败的模型（不变量 3）。
 */
function resolveUserOverrideLayer(
  agentConfig: AgentConfig | undefined,
  modelRegistry: ModelRegistryLike,
  paramOverride: { model?: string; thinkingLevel?: string } | undefined,
  userOverride: { model: string; thinkingLevel?: string },
  scopedAllowList?: readonly string[],
): ResolvedModel {
  return lookupAndResolve(
    userOverride.model,
    firstDefined(
      paramOverride?.thinkingLevel,
      userOverride.thinkingLevel,
      parseModelSelector(userOverride.model).thinkingLevel,
      agentConfig?.thinkingLevel,
      inlineThinkingOfAgentConfig(agentConfig),
    ),
    modelRegistry,
    "userOverride",
    scopedAllowList,
  );
}

/**
 * 1. paramOverride。显式指定但 lookup/auth 失败 → 直接抛错，
 * 不降级到下层（避免「以为用了 X 实际用 Y」的静默错误）。
 * 档位候选按优先级：调用参数自带字段 > 模型串内联后缀 > frontmatter 字段 >
 * frontmatter 模型串后缀——越靠近「这一次调用」越权威；同层内字段比内联后缀权威。
 */
function resolveParamOverrideLayer(
  paramModel: string,
  paramThinkingLevel: string | undefined,
  agentConfig: AgentConfig | undefined,
  modelRegistry: ModelRegistryLike,
  scopedAllowList?: readonly string[],
): ResolvedModel {
  return lookupAndResolve(
    paramModel,
    firstDefined(
      paramThinkingLevel,
      parseModelSelector(paramModel).thinkingLevel,
      agentConfig?.thinkingLevel,
      inlineThinkingOfAgentConfig(agentConfig),
    ),
    modelRegistry,
    "paramOverride",
    scopedAllowList,
  );
}

/**
 * 2. agentConfig.model（agent 作者指定）。同样显式 → 失败即抛错。
 * thinkingLevel 仍按同一优先级取值（paramOverride.thinkingLevel 最高）——调用方显式
 * 指定档位不因「model 来自 agentConfig」被丢弃（与 1/3 级同序，避免显式目标静默失效）。
 */
function resolveAgentConfigLayer(
  agentModel: string,
  agentThinkingLevel: string | undefined,
  paramThinkingLevel: string | undefined,
  modelRegistry: ModelRegistryLike,
  scopedAllowList?: readonly string[],
): ResolvedModel {
  return lookupAndResolve(
    agentModel,
    firstDefined(
      paramThinkingLevel,
      agentThinkingLevel,
      parseModelSelector(agentModel).thinkingLevel,
    ),
    modelRegistry,
    "agentConfig",
    scopedAllowList,
  );
}

/**
 * 3. 主 agent model（直接透传）。档位优先级：显式字段 > 模型串内联后缀 > 主 agent
 * 当前档位 > 该模型最高可用档（2026-12 四象限：都不指定 = 继承模型 + 档位）。
 * [U1 D2 豁免口径] ctxModel 是运行时已验证的 ModelInfo 对象，豁免 registry 存在性
 * 复查与 auth 校验；但孪生检查同等适用（registry 含大小写孪生时拒绝放行，modelRefFromVerified）。
 */
function resolveCtxModelLayer(
  ctxModel: ModelInfo,
  modelRegistry: ModelRegistryLike,
  agentConfig: AgentConfig | undefined,
  paramOverride: { model?: string; thinkingLevel?: string } | undefined,
  ctxThinking?: string,
): ResolvedModel {
  modelRefFromVerified(ctxModel, modelRegistry);
  const requested = firstDefined(
    paramOverride?.thinkingLevel,
    agentConfig?.thinkingLevel,
    inlineThinkingOfAgentConfig(agentConfig),
    ctxThinking,
  );
  return {
    model: ctxModel,
    thinkingLevel: requested === undefined
      ? maxThinkingForModel(ctxModel)
      : resolveThinkingLevel(ctxModel, requested),
  };
}

/** 全部不可用 → 列出可用模型辅助调试。 */
function throwNoAvailableModel(modelRegistry: ModelRegistryLike): never {
  const available = modelRegistry.getAvailable().map((m) => `${m.provider}/${m.id}`);
  throw new Error(
    `No available model. Main agent has no active model, and no override was resolved.` +
      (available.length > 0
        ? `\nAvailable models:\n  ${available.slice(0, MODEL_LIST_LIMIT).join("\n  ")}`
        : ""),
  );
}

/**
 * lookup + auth 校验 + thinkingLevel 裁决。模型不可用 → 抛错（不降级）；档位不可用
 * → 钳到同一模型的最高可用档（2026-12 四象限裁决）。
 *
 * [U1 D1] 模型串裁决经 assertCanonicalModelRef 单一入口（strip 后缀 → provider 精确 →
 * 全等匹配 → 孪生检查；未命中同步抛错并附问句式纠错候选）。放行即与 registry 条目全等。
 *
 * 错误信息区分两类模型失败（避免误导排查方向）：
 *   - model 非全等（不存在/大小写不符/孪生歧义）→ assertCanonicalModelRef 的问句式报错
 *   - model 全等命中但 auth 未配置 → 提示在 models.json 配置鉴权
 *
 * 档位来源二态：调用方独立字段（paramOverride/agentConfig.thinkingLevel）与模型串内联
 * 后缀（`provider/id:level`）——两者都在调用点展开成同一个「显式请求」，缺省推导只在
 * 两者全缺席时发生（串里的档位不再被丢弃）。
 */
function lookupAndResolve(
  modelStr: string,
  requestedThinking: string | undefined,
  registry: ModelRegistryLike,
  source: "paramOverride" | "agentConfig" | "userOverride",
  scopedAllowList?: readonly string[],
): ResolvedModel {
  // [scoped-models 白名单] 显式指定路径先过白名单（存在性检查之前——白名单外的
  // 模型无需再查 registry/auth，错误信息点破「校验源是白名单而非 registry」）。
  // ctxModel 继承层不经本函数 = 不拦（2026-11-01 裁决）。空数组 = 未启用全量放行。
  assertModelWithinScoped(modelStr, scopedAllowList ?? [], source);
  const ref = assertCanonicalModelRef(modelStr, registry, { source });
  const model = registry.find(ref.provider, ref.id);
  if (!model) {
    // 裁决已按 getAvailable 全等命中；find 独立实现（duck-typed mock 可能不同源）时的
    // 类型收窄兜底，非预期路径。
    throw new Error(
      `Model "${modelStr}" (${source}) passed the canonical ref check but registry.find missed it ` +
        `(registry snapshot inconsistent). Retry with an exact entry from the available models list.`,
    );
  }
  if (!registry.hasConfiguredAuth(model)) {
    throw new Error(
      `Model "${modelStr}" (${source}) exists but auth is not configured. ` +
        `Configure auth in models.json or switch to an authorized model.`,
    );
  }
  return {
    model,
    // 显式请求（paramOverride / agentConfig.thinkingLevel）经裁决：不可用 → 同一模型
    // 最高可用档；未请求 → 直接缺省最高可用档（不落 pi 默认 medium）。
    thinkingLevel: resolveThinkingLevel(model, requestedThinking),
  };
}

/**
 * subagent 缺省 thinking：模型最高可用档。语义与 pi 的 getSupportedThinkingLevels
 * 对齐（node_modules/@earendil-works/pi-ai/dist/models.js）：
 *
 *   - 非 reasoning → "off"（pi 对非 reasoning 模型的支持集恒为 ["off"]）
 *   - reasoning 无 map → "high"（xhigh/max 必须由 map 显式声明）
 *   - reasoning 有 map → map 中非 null 的最高档（可能含 xhigh / max）
 */
function maxThinkingForModel(
  model: { reasoning: boolean; thinkingLevelMap?: Record<string, unknown> },
): string {
  const levels = availableThinkingLevels(model);
  return levels[levels.length - 1] ?? "off";
}

/**
 * thinkingLevel 裁决（显式请求 / 缺省推导两态分治）：
 *
 *   - requestedExplicit 有值（调用方 paramOverride / agent .md frontmatter / 继承档位）
 *     → 模型可用档位含该值则原样采纳；不包含（含非法枚举串，例如 "turbo"）→ **该模型
 *     最高可用档** + warning 留痕（2026-12 四象限裁决：同模型内换档不构成
 *     「用 X 实际用 Y」，且一次调用只提交一个模型选择）；
 *   - requestedExplicit 缺省 → 收敛到模型最高可用档（见 maxThinkingForModel），
 *     并留 debug 痕迹（缺省推导结果可追溯，不静默）。
 */
function resolveThinkingLevel(
  model: { id?: string; reasoning: boolean; thinkingLevelMap?: Record<string, unknown> },
  requestedExplicit: string | undefined,
): string {
  const levels = availableThinkingLevels(model);
  if (requestedExplicit === undefined) {
    const derived = maxThinkingForModel(model);
    logger.debug(
      `[model-resolver] no explicit thinkingLevel for model '${model.id ?? "(unknown)"}' — ` +
        `derived highest available level '${derived}'`,
    );
    return derived;
  }
  if (levels.includes(requestedExplicit)) return requestedExplicit;
  const fallback = maxThinkingForModel(model);
  logger.warn(
    `[model-resolver] thinkingLevel '${requestedExplicit}' is not available for model ` +
      `'${model.id ?? "(unknown)"}' (available: ${levels.join(", ")}) — ` +
      `using the highest available level '${fallback}'`,
  );
  return fallback;
}

/**
 * 列出 model 实际支持的 thinking level（升序）。与 pi 的 getSupportedThinkingLevels
 * 逐字同义（node_modules/@earendil-works/pi-ai/dist/models.js）：
 *
 *   - model.reasoning === false → ["off"]（pi 对非 reasoning 模型的支持集）
 *   - 无 thinkingLevelMap → off..high（xhigh / max 必须由 map 显式声明）
 *   - 有 map → THINKING_ORDER 中 map[lvl] !== null 的子集；xhigh / max 额外要求
 *     map[lvl] !== undefined（缺席即不支持）
 *
 * 为什么不用「map[lvl] != null」统一判定：pi 对 off..high 只把显式 null 当不支持，
 * 缺席视为支持；对 xhigh/max 反过来（缺席即不支持）。两套语义不同，照抄 pi 才能
 * 保证「最高可用档」与引擎实际生效值一致。
 */
export function availableThinkingLevels(
  model: { reasoning: boolean; thinkingLevelMap?: Record<string, unknown> },
): readonly string[] {
  if (!model.reasoning) return ["off"];
  const map = model.thinkingLevelMap;
  if (!map) return ["off", "minimal", "low", "medium", "high"];
  return THINKING_ORDER.filter((lvl) => {
    const mapped = map[lvl];
    if (mapped === null) return false;
    if (lvl === "xhigh" || lvl === "max") return mapped !== undefined;
    return true;
  });
}
