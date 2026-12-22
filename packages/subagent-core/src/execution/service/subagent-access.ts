// [H3/R3] SubagentAccess 聚合（域 #3/#8/#10/#13：孤儿/manifest 恢复 + 查询范围 + action
// 网关 + 身份解析/子代理创建）——自 SubagentService 上帝类 strangler 抽取的第三个
// 聚合的**读建两侧**（设计 docs/architecture/subagent-service-decomposition.md §2.1 / §3.3 D5；
// 成员归属以 r0-inventory.md 清单① + 域分区为准）。
//
// [计划变更 D-R3-1] G1「每聚合 ≤700 行」与 R0 八域体量（分区实测 833 物理行）冲突，
// 拆两文件（dev agent 停线报告、主 agent 核验追认）：本文件（读建两侧 #3/#8/#10/#13）
// + subagent-lifecycle.ts（终态迁移
// 写侧 #4/#11/#17/#18，D5/H4 落点）。两文件组间零互调（已验证），各自独立 deps，
// 壳分别装配——聚合间零 import（G2 / R1 打样模式 3）。
//
// 单一职责：子代理的**获得与可见性**——boot 孤儿自愈（manifest 重落盘 / entry-born
// 恢复）、身份解析与子代理创建注册、内存∪磁盘查询派生视图、message/close action 的
// 归属校验网关（冷查/冷复活经 cold-lookup.ts）。终态迁移写侧（close/cancel/finalize/
// dispose 批量回收）在 subagent-lifecycle.ts——D5「store 与终态迁移入口的唯一宿主」。
//
// [R1 打样模式——R3 落地]（模式权威定义见 session-baselines.ts 文件头）
// 1. 依赖注入形态：deps 全晚绑定闭包（构造期零求值）。基线字段（pi/mainSessionId/
//    sessionId/mainSessionFile/execNesting）运行时可变（initSession 注入 / 复活翻转），
//    断言/调用时经壳 getter 现读；叶子模块实例（store/manifestStore/modelService）为
//    #1 留壳共享依赖，getter 现读同一实例（晚绑定形态统一）——深绑测试的 store 读
//    路径（ServiceInternals）保持生效，断言零改写。
// 2. 转发壳写法：壳保留同名方法（含原可见性）单行转发；本聚合公共部分 = 壳层的转发逻辑，
//    聚合内部互调（recoverOrphanRecords /
//    coldLookupDeps 消费）保持 private。原 private 方法因壳转发需要可见性放宽为
//    public（strangler 必然，非行为变化）。
// 3. 只搬不改：方法体除依赖注入通道替换（this.X → this.deps.getX()）外逐字节保留
//    ——本聚合侧的写点通道（r0-inventory 清单②）：#13 创建期 createSubagentState + store.register
//   （C+B 通道）、#3 manifest 重落盘派生视图（D 通道）原样随迁，不经任何中转。

import { join } from "node:path";

import { getLogger } from "../../core/logger.ts";
import { toErrorMessage } from "../../core/error-message.ts";

import { bestEffort } from "../assembly/best-effort.ts";
import { COLD_LOOKUP_SCAN_LIMIT, coldLookupForAction, type ColdLookupDeps } from "../assembly/cold-lookup.ts";
import { getSubagentSessionDir } from "../assembly/path-encoding.ts";
import { createSubagentState, project, snapshot } from "../persistence/subagent-execution.ts";
import type { ExecutionNestingContext } from "../engine/common/nesting-guard.ts";
import {
  joinEngineModelRef,
  validateModelForEngine,
  withCrossEngineHint,
} from "../engine/model-validation.ts";
import type { EnginePort } from "../engine/port.ts";
import { getEngine, listEngines } from "../engine/registry.ts";
import type { ManifestStore } from "../persistence/manifest-store.ts";
import type { ModelConfigService } from "../assembly/model-config-service.ts";
import type { AgentConfig, ModelInfo, ResolvedModel } from "../assembly/model-resolver.ts";
import type { SubagentStore, StatusFilter } from "../persistence/subagent-store.ts";
// [R6/D-R3-2] 跨进程身份 env 名 ENV_SELF_SUBAGENT_ID 归位常量叶子文件
// service-constants.ts（原 SSOT 在 session-baselines.ts，R3 时的聚合间单向 import
// 合法边随之消除）——聚合→支撑文件方向（import 常量），检查允许。
import { ENV_SELF_SUBAGENT_ID } from "./service-constants.ts";
import { DEFAULT_AGENT_NAME } from "../domain/subagent-model.ts";
import type { SubagentState } from "../domain/subagent-model.ts";
import { type ExecuteOptions, type ExecutionHandle, type RecordSnapshot, type SubagentView } from "../assembly/types.ts";

const logger = getLogger("subagents");

/** resolveIdentity 的产物——一次确定、写入子代理后不再变。
 *  [R3] 接口本体自壳文件迁入（唯一生产者 resolveIdentity/resolveIdentityForEngine）；
 *  壳经 type import 消费（execute/executeAndAwait/workflow 派发链的局部类型标注），
 *  对外无导出范围（原模块内私有接口）。
 *  [R4/D6-②] resolved.model 可缺席：undefined = 用户未指定模型（引擎走自身缺省
 *  解析，如 zcode 的 defaultModelSelection）——pi 路径（resolveIdentity 三层解析）
 *  恒有值；引擎路径（resolveIdentityForEngine）在显式 model 缺席且引擎未裁决出
 *  canonical ref 时为 undefined。消费点：ctxModel 透传（EngineRunContext.ctxModel 本就
 *  可选）、record.model 盖章（createRegisteredRecord 条件留空）。 */
export interface ResolvedIdentity {
  agent: string;
  agentConfig: AgentConfig | undefined;
  resolved: { model: ModelInfo | undefined; thinkingLevel: string | undefined };
}

/**
 * [R1 打样模式 1] 聚合协作 deps——**全部晚绑定闭包，构造期零求值**。
 *
 * 窄结构类型只声明聚合真实消费的通道（不整实例注入）。本聚合无跨域编排回调：
 * 读建两侧自足（查询/创建/恢复只依赖 #1 留壳叶子 + #2 基线字段现读）；跨域边只有
 * baselines deps.recoverOrphans 回调（R1 打样时预留）经壳转发指向本聚合的
 * recoverOrphansIfRootProcess（壳装配零改动）。
 */
export interface RecordAccessDeps {
  /** [D4 下沉] assertReady 断言（本体在 SessionBaselines，壳转发）。查询/action
   *  入口的就绪门（findRecord/lookupRecordAnyState/getRecordForAction）。 */
  readonly assertReady: () => void;
  /** SubagentStore（#1 留壳共享依赖；本聚合消费方：恢复扫描/查询派生视图/注册/冷查）。 */
  readonly getStore: () => SubagentStore;
  /** ManifestStore（#1 留壳；tmp 恢复 + 重落盘派生视图写）。 */
  readonly getManifestStore: () => ManifestStore;
  /** ModelConfigService（resolveIdentity 三层解析 + agentConfig 加载）。 */
  readonly getModelService: () => ModelConfigService;
  /** 所属根 session ID（恢复过滤 / 子代理归属盖章 / 查询 root 过滤；#2 基线现读）。 */
  readonly getMainSessionId: () => string | null;
  /** 本进程 pi session ID（查询 root 过滤兜底；#2 基线现读）。 */
  readonly getSessionId: () => string | null;
  /** 主 session 文件（孤儿恢复扫描数据源；initSession 先赋值后恢复——时序就绪）。 */
  readonly getMainSessionFile: () => string | undefined;
  /** 嵌套身份基线 ALS（子代理父链挂接 + action 网关直接父校验；#2 基线现读）。 */
  readonly getExecNesting: () => ExecutionNestingContext;
}

/**
 * 域 #3/#8/#10/#13 聚合：子代理读建两侧（R3 自 SubagentService 抽取）。
 *
 * 字段所有权（r0-inventory 清单①）：#30 coldLookupDeps（唯一消费方 getRecordForAction
 * 冷查分支）。壳零感知其余内部态。
 */
/** [G3 fail-fast] 组只对 tool 来源开放：workflow 成员同时收到 originFields 与 groupId
 * 即 throw（双收 = 契约违反，零子代理副作用）。依据：嵌套结构性不可能（子进程无派发
 * 工具），有派发权的恒为顶层 tool 来源；workflow 域成员不进组（结果由脚本返回值承载，
 * 静默漏斗语义不同族）。 */
function assertGroupOriginInvariant(
  originFields: { origin: "workflow" } | undefined,
  groupId: string | undefined,
): void {
  if (originFields !== undefined && groupId !== undefined) {
    throw new Error(
      "G3 invariant violation: group is only available for tool-origin dispatch — " +
        "workflow members cannot carry a groupId. Dispatch the group member via the tool surface instead.",
    );
  }
}

/** [H2 W2] 来源身份在对象构造点落位（origin/parentRunId 为 readonly，创建期一次性写入
 * ——与 createSubagentState 的 identity 语义同款「创建时确定，不可变」）；[W0 / D1]
 * stepIndex 同族落位（readonly 身份域；undefined 自然缺省）。 */
function buildOriginStampedRecord(
  base: SubagentState,
  originFields: { origin: "workflow"; parentRunId: string; stepIndex?: number } | undefined,
): SubagentState {
  return originFields !== undefined
    ? {
      ...base,
      origin: originFields.origin,
      parentRunId: originFields.parentRunId,
      stepIndex: originFields.stepIndex,
    }
    : base;
}

/** [sessionFile 发起即已知] pi 引擎的 session 文件绝对路径在创建时由宿主生成并写入子代理
 * （<sessionsDir>/<subagentId>.jsonl）：派发时经协议 ctx.sessionFile 送达 pi 引擎组装
 * `--session <path>`，运行中读取历史 / 抽屉打开不依赖回合末 outcome.sessionFile 回填。
 * zcode 等非 pi 引擎不生成（其锚 = engineHandle.sessionRef，由回合末 handle 回填）。
 * [fork 豁免] fork 派发（fork:true 主 session 继承 / forkFromSessionFile 显式源）不预写：
 * pi 1.8.0 dist/main.js 的 fork 分支先 return，--session 被忽略，实际落盘路径 = pi 自派生
 * （forkFrom 写 <ts>_<newSessionId>.jsonl）——预写路径 pi 永不写，回合中投影会指向不存在
 * 文件。fork 派发回到旧行为：锚由回合末 outcome.sessionFile 回填既有链路兜底（identity
 * tracker header/get_state 派生 → collectOutcome → run 应答回填）；undefined 时 wire ctx
 * 省略该字段，spawn argv 自然只含 --fork 不含 --session。 */
function piSessionFileAnchor(
  opts: ExecuteOptions,
  id: string,
  mainSessionId: string | null,
): string | undefined {
  const isPiEngine = opts.engine === undefined || opts.engine === "pi";
  const isForkDispatch = opts.fork === true || opts.forkFromSessionFile !== undefined;
  if (!isPiEngine || isForkDispatch || mainSessionId === null || mainSessionId === "") return undefined;
  return join(getSubagentSessionDir(mainSessionId), `${id}.jsonl`);
}

export class SubagentAccess {
  private readonly deps: RecordAccessDeps;

  constructor(deps: RecordAccessDeps) {
    this.deps = deps;
  }

  // ── 域 #3 孤儿/manifest 恢复 ──

  /**
   * 孤儿终态恢复（residual-fixes）：session_start 主动触发一次——父扩展死后再无人写
   * 终态 entry 的子代理在此判定落盘（否则侧栏永久 running）。幂等不 throw，失败不
   * 阻断 session_start。
   *
   * [T5① / PS-8] 只有根进程做扫描者：恢复机制假设「单扫描者」，但子进程 mainSessionId
   * 经 env 与父同值（过滤域 = 整树共享的 sessions/子代理目录），env 贯穿让每个子进程
   * 都成了扫描者——递归编排中任一子进程启动时，恰有兄弟记录 marker 缺失或超软超时
   *（hours-long wave 必然命中）→ 活记录被无关进程盖 .finalized sidecar，closed entry
   * 写进别的进程的 session 文件（跨进程互写，无任何锁）。子进程身份判据 = env
   * PI_SUBAGENT_SELF_SUBAGENT_ID（父 spawn 时注入的「子进程自己的子代理 id」，仅子进程
   * 非空）——与 execNesting 基线同源。根进程恢复语义不变。
   */
  recoverOrphansIfRootProcess(): void {
    const isChildProcess = (process.env[ENV_SELF_SUBAGENT_ID] ?? "") !== "";
    if (!isChildProcess) {
      this.recoverOrphanRecords();
    } else if (process.env.TAIJI_AGENT_DEBUG) {
      logger.debug("[subagents] child process detected (PI_SUBAGENT_SELF_SUBAGENT_ID set), skipping orphan recovery scan");
    }
  }

  /** 孤儿终态恢复委托（SubagentStore.recoverOrphanRecords 的唯一调用入口，维持 store
   *  private 封装——与 recoverManifestTmpFiles 同模式；[D4] public 面收窄：唯一调用方
   *  是 initSession，转 private）。判定语义见 store 侧注释。
   *  mainSessionFile 随调用透传（v2 D3 覆写 merge 数据源：主文件末条 entry 的批域
   *  标记与回合结束 result/model；initSession 先赋值后恢复，时序就绪）。
   *  随后跑 entry-born 孤儿恢复（无子文件锚的 register-only record，spawn 窗口期死亡，
   *  E2E 实测缺口）——主 session 文件经 getMainSessionFile 注入（构造期可空）。 */
  private recoverOrphanRecords(): void {
    try {
      this.deps.getStore().recoverOrphanRecords(this.deps.getMainSessionId() ?? undefined, this.deps.getMainSessionFile());
    } catch (err) {
      logger.warn("[subagents] orphan recovery failed", {
        reason: toErrorMessage(err),
      });
    }
    try {
      this.deps.getStore().recoverEntryOnlyOrphans(this.deps.getMainSessionFile(), this.deps.getMainSessionId() ?? undefined);
    } catch (err) {
      logger.warn("[subagents] entry-only orphan recovery failed", {
        reason: toErrorMessage(err),
      });
    }
  }


  /** 启动清扫：manifest tmp 残留（崩溃打断的原子写留下的 *.json.tmp.<pid>）静默删除
   *  ——[U4c / D6] tmp 恢复已退役（manifest 是可丢可重建缓存，promote 语义失效）。
   *  幂等，不 throw。ADR-035 启动清扫接线——session_start 每次都调（无残留时
   *  零删）。manifestStore 保持 private 封装，本方法是公开入口。 */
  async recoverManifestTmpFiles(): Promise<{ deleted: number; recovered: number }> {
    try {
      const deleted = await this.deps.getManifestStore().sweepTmpFiles();
      // recovered 恒 0：promote 已随 U4c 退役——公开签名保留 {deleted, recovered}
      // 形态（subagent-service 壳转发 + subagent-workflow session-lifecycle 消费
      // swept.deleted，改签名波及 extension 消费方）。
      return { deleted, recovered: 0 };
    } catch (err) {
      bestEffort(err, "recoverManifestTmpFiles", "error");
      return { deleted: 0, recovered: 0 };
    }
  }

  // ── 域 #13 身份解析/子代理创建 ──

  /** 步骤 1：身份解析。agentConfig → resolveModel（三层：override → agentConfig → 主 agent model）。
   *
   * [u-h2] pi 未命中跨引擎候选（D2-4）：resolveModel 抛 notFoundError（pi registry
   * 全等裁决未命中）时反查其他已注册引擎清单，唯一命中则追加「该 id 属于引擎 X」
   * 候选段（场景 3）；其余裁决失败（孪生歧义/auth）与命中路径原样返回（零回归）。
   * execute() 与 executeAndAwait() 两个派发路径共享本方法，故 chat 与 workflow 域的
   * pi 校验同享场景 3 文案。
   */
  async resolveIdentity(
    opts: ExecuteOptions,
    pre?: { agent: string; agentConfig: AgentConfig | undefined },
  ): Promise<ResolvedIdentity> {
    // agentRef 语义（S2）：agent 参数 = .md 绝对路径；不传 = 不加载 agentConfig，
    // 直接用 override → 主 agent model。DEFAULT_AGENT_NAME 仅作子代理显示名
    // （TUI 层 extractAgentName 共用，保证显示一致）。
    const agent = pre?.agent ?? opts.agent ?? DEFAULT_AGENT_NAME;
    // 显式 agent ref（用户点名）失败必须报错，不静默降级：无 require 的 loadByPath
    // 对相对路径/裸名/文件缺失都返回 undefined → agentConfig undefined → resolveModel
    // 静默回落 override→主 agent model，用户拿到的 subagent 无 systemPrompt/工具白名单
    // 且零反馈。require:true 让失败抛出带 <available_subagents> 指引的错误（对齐
    // workflow name not found 反馈风格）；不传 agent = 默认 general-purpose 语义，
    // agentConfig 保持 undefined（合法缺省，走 override → ctxModel 兜底）。
    // [u-h2 D2-1] execute() 已在路由前解析 agentConfig（pre 通道），此处复用不二次加载。
    const agentConfig = pre
      ? pre.agentConfig
      : opts.agent
        ? this.deps.getModelService().getRequiredAgentConfig(opts.agent)
        : undefined;

    let resolved: ResolvedModel;
    try {
      resolved = this.deps.getModelService().resolveModel(
        opts.agent ?? "",
        { model: opts.model, thinkingLevel: opts.thinkingLevel },
        opts.ctxModel,
        agentConfig,
      );
    } catch (err) {
      throw withCrossEngineHint(err, listEngines(), (id) => {
        try {
          return getEngine(id);
        } catch {
          return undefined; // 清单快照与注册表并发变化的防御：取不到引擎按未注册处理
        }
      });
    }

    return { agent, agentConfig, resolved };
  }

  /**
   * [u-h2 D2-1③] 非 pi 引擎的 identity 解析：跳过 pi registry 三层解析（ctxModel 主
   * agent model 不透传——主 agent 的 pi id 对目标引擎大概率无效，缺省语义归引擎）。
   *
   * 逐层语义（设计 D2-1 归趋表）：
 *   - model 源 = engineModel（调用参数 opts.model > agentConfig.model frontmatter，
 *     agent 作者声明不忽略——配错在 validateModel 同步报错，不落引擎缺省静默续跑）；
 *   - 无显式 model → 校验仍走引擎缺省裁决（validateModel(undefined)），留痕按裁决
 *     结果条件留空（R4/D6-②：裁决缺席/空串 → record.model = undefined，如实映射
 *     「用户未指定」，不伪造 fallback 已选）；
 *   - thinkingLevel 直接透传（引擎中立参数，不涉 registry）。
 *
 * 引擎未实现 validateModel 时 modelRef 原样透传（其 prepare 期校验兜底，现状语义）。
 */
  resolveIdentityForEngine(
    engine: EnginePort,
    engineModel: string | undefined,
    agent: string,
    agentConfig: AgentConfig | undefined,
    opts: ExecuteOptions,
  ): ResolvedIdentity {
    // [⑦ 模型引用三元组化] validateModelForEngine 直接返回裁决产物的三元组
    // （SplitModelRef）：trim 归一缺席、canonical 空白回落显式输入、无斜杠 ref 拆分
    // （provider=""/id=ref/整串进 name）都已在内聚单点完成——本方法只把结构体映射成
    // ModelInfo，不再各自 normalize + splitEngineModelRef 二次裁词形。双缺席（用户未
    // 指定且引擎裁决缺席）→ model undefined = record.model 条件留空（R4/D6-② 禁空串
    // 哨兵，如实映射「用户未指定」，引擎走自身缺省解析如 zcode 的 defaultModelSelection）。
    const split = validateModelForEngine(engine, engineModel);
    return {
      agent,
      agentConfig,
      resolved: {
        model:
          split === undefined
            ? undefined
            : { id: split.id, name: split.name, provider: split.provider, reasoning: false },
        thinkingLevel: opts.thinkingLevel ?? agentConfig?.thinkingLevel,
      },
    };
  }

  /** 步骤 2：按 mode 生成 id + controller，创建子代理并注册。
   *  [U5] async：首事件落盘（register promise）完成才返回——写失败响亮抛出。
   *  [L-1] ExecutionMode 类型固定 "background"（sync 已删除），id/controller 分支简化。
   *  [H2 W2] originFields：workflow 域派发（executeWorkflowAgent）的来源身份——
   *  origin:"workflow" + parentRunId 进子代理（D1）；缺省不传 = tool 来源（存量零迁移）。
   *  [W0 / D1] stepIndex（可选）：origin="workflow" 时在 run 内的步骤索引（pump
   *  dispatch 的 callId 单源），run 视图按 (parentRunId, stepIndex) 关联子代理；
   *  undefined（SAR 直调占位路径 / 旧调用方）经 JSON.stringify 自然缺省零迁移。
   *  [M1] groupId（可选）：组身份入 identity 参数面——随创建进 SubagentState.groupId
   *  并透传进 subagent-created 事件（buildCreatedEventPayload 单点）；缺省 undefined =
   *  不成组（旧语义零迁移）。行为面（M2 已落）：组交付族全链路消费（tracker 组判定 /
   *  成员级通知静默漏斗 / list group 过滤；消费点登记表 =
   *  scripts/check-subagent-group-contract.mjs）。 */
  async createRegisteredRecord(
    identity: ResolvedIdentity,
    opts: ExecuteOptions,
    originFields?: { origin: "workflow"; parentRunId: string; stepIndex?: number },
    groupId?: string,
  ): Promise<SubagentState> {
    // [Batch B-4] mode 参数随 ExecutionMode 删除退役（唯一值 background）。
    // FR-1: record id 用全局 UUID，不依赖 transcript/PID
    const id = `sa-${crypto.randomUUID()}`;
    const controller = new AbortController();

    assertGroupOriginInvariant(originFields, groupId);

    // 从 async 调用链读父执行上下文：主 session 链上无 store → 顶层子代理；
    // B run() 期间包了嵌套上下文，B 内创建 C 时读到 B → C.parentSubagentId=B.id, C.depth=B.depth+1。
    // depth 语义：顶层（无父）=0；有父=父 depth+1。靠 subagentId 是否存在区分，不用负数魔数。
    // [ALS 断裂修复] current() 内含基线兜底——本进程的身份在 initSession 已确定（env 注入），
    // 任何上下文下都能正确挂父链。
    const parentCtx = this.deps.getExecNesting().current();
    const parentSubagentId = parentCtx?.subagentId;
    const depth = parentCtx ? parentCtx.depth + 1 : 0;

    const base = createSubagentState(id, {
      agent: identity.agent,
      // model 留痕词形与拆分同源（joinEngineModelRef）：provider 为空串只写 id——
      // 契约变更④的无斜杠 ref（provider=""/id=ref）不得落成 "/ref" 或 "ref/" 畸形；
      // 续聊回读侧 splitEngineModelRef 对无斜杠串还原 provider=""/id=ref，往返自洽。
      // [R4/D6-②] 条件盖章：resolved.model 缺席（用户未指定）不落 model 键——
      // record.model = undefined 如实映射，禁空串哨兵。
      ...(identity.resolved.model !== undefined
        ? { model: joinEngineModelRef(identity.resolved.model) }
        : {}),
      // [subagent-detail-model-info] 派发期来源标注（opts.modelSource 由路由层
      // resolveIdentityForRoute/resolveWorkflowIdentity 四层解析产物写入；缺席 =
      // 未标注——存量调用方与 pi 路由未指定形态零迁移）。
      ...(opts.modelSource !== undefined ? { modelSource: opts.modelSource } : {}),
      thinkingLevel: identity.resolved.thinkingLevel,
      task: opts.task,
      slug: opts.slug,
      startedAt: Date.now(),
      mainSessionId: this.deps.getMainSessionId() ?? undefined,
      parentSubagentId,
      depth,
      // [M1] 组身份入 identity 参数面（缺省 undefined = 不成组，旧语义零迁移）。
      // G3（originFields × groupId 互斥 fail-fast）已在本方法头部执行（双收 throw、
      // 零子代理副作用）——本行只做身份落位。
      ...(groupId !== undefined ? { groupId } : {}),
      // [modeless] chatMode 不落子代理（「模式」不是子代理状态——万物可续，
      // conversation 派发参数已随波 5 删除）。
      // P4 引擎留痕（D9①）：opts.engine 由引擎适配层写入（PiEngine.run
      // 从 EngineRunContext 回填；缺省视为 pi，存量调用方零感知）
      engine: opts.engine,
      // [collect 退役] collect 路由选项不在子代理落值（原 sync 成员由
      // executeViaEngine 派发时点登记进协调器，随批机制删除——collect 值从未入子代理）。
      controller,
    });
    // [H2 W2] 来源身份在对象构造点落位（origin/parentRunId 为 readonly，创建期一次性
    // 写入——与 createSubagentState 的 identity 语义同款「创建时确定，不可变」）。
    // [W0 / D1] stepIndex 同族落位（readonly 身份域；undefined 自然缺省）。
    const record: SubagentState = buildOriginStampedRecord(base, originFields);

    // [sessionFile 发起即已知] pi 引擎的 session 文件绝对路径在创建时由宿主生成并
    // 写入子代理（<sessionsDir>/<subagentId>.jsonl）：派发时经协议 ctx.sessionFile 送达
    // pi 引擎组装 `--session <path>`（路径不存在时 pi 新建并保留显式路径），运行中
    // 读取历史 / 抽屉打开不再依赖回合末 outcome.sessionFile 回填。zcode 等非 pi 引擎
    // 不生成（其锚 = engineHandle.sessionRef，由回合末 handle 回填）。
    // [fork 豁免 / 主 session 缺席豁免] 判定链收拢在 piSessionFileAnchor 单点（注释随迁）。
    const mainSessionId = this.deps.getMainSessionId() ?? this.deps.getSessionId();
    const sessionFile = piSessionFileAnchor(opts, id, mainSessionId);
    if (sessionFile !== undefined) {
      record.sessionFile = sessionFile;
    }

    // [U5] 首事件落盘成功才算创建完成（await register promise）：写失败原样抛出
    // ——subagent_start / workflow 派发链收失败 = 零内存登记、零 pending 登记、
    // 零引擎 spawn（「内存有 ⟺ 磁盘有创建事件」构造性成立，不再有幽灵子代理）。
    await this.deps.getStore().register(record);
    // 创建期已知锚（sessionFile 上方赋值先于 register）已随 created 事件落盘；
    // 此处 reportSessionTransition 只物化锚定 manifest（running 投影——运行中
    // getSubagents 即带 sessionFile，抽屉历史读取可用）。
    if (record.sessionFile !== undefined) {
      this.deps.getStore().reportSessionTransition(record);
    }
    return record;
  }

  /** [MF#R4] worktree 前置失败的 early-return handle。
   *  子代理已被 finalizeFailed 收尾为 failed、detached promise 从未启动。 */
  buildEarlyFailedHandle(record: SubagentState): ExecutionHandle {
    const details = project(record);
    return { subagentId: record.id, sessionFile: record.sessionFile, details };
  }

  // ── 域 #8 查询范围 ──

  /**
   * 按 id 查内存 running 子代理的只读快照（G3-002 修复）。
   * 不从 session.jsonl 重建（cancel/list 单点查询只关心内存 running record）。
   * 供 tool 层 cancelHandler 翻译 throw 用（id 不存在 / mode / 终态三种错误）。
   * 不存在返回 undefined。
   */
  findRecord(id: string): RecordSnapshot | undefined {
    this.deps.assertReady();
    const record = this.deps.getStore().getMutable(id);
    return record ? snapshot(record) : undefined;
  }

  /**
   * [v8.5 A1/B] 全态查找：任意状态（running/closed）× 任意归属（含异 root session）的
   * record 快照。供 message 拒绝文案分流（A1）与 fork-from 源解析（B）共用。
   *
   * 与 getRecordForAction 的差异：不做归属/直接父校验、不重建可变子代理入内存，
   * 只读快照（light 形态可能缺详情重数据，身份/sidecar 状态字段齐全）。查询顺序与
   * getRecordForAction 冷路径同款（idToFile 索引直查 → collectRecords 全扫兜底），
   * 不限 status——终态（sidecar closed）记录也能查到。
   *
   * 返回 undefined：id 在内存与磁盘均不存在。
   */
  lookupRecordAnyState(id: string): SubagentView | undefined {
    try {
      this.deps.assertReady();
    } catch {
      return undefined; // 未初始化/disposed 时按「不存在」处理（文案分流无需区分）
    }
    const direct = this.deps.getStore().findLightById(id);
    if (direct) return direct;
    // [S2] 全扫兜底传 includeWorkflow:true：错误文案指引「add includeWorkflow:true」
    // 意味着本查询必须能找到 workflow record，否则文案与查询能力不一致（治理/全态语义）。
    return this.deps.getStore().collectRecords(COLD_LOOKUP_SCAN_LIMIT, "all", undefined, true).find((r) => r.id === id);
  }

  /** 订阅 store 变更（widget/list requestRender）。返回取消订阅。 */
  onChange(listener: () => void): () => void {
    return this.deps.getStore().onChange(listener);
  }

  // [D4] listRunning 已删除：零生产调用方（TUI 计数经 collectRecords / notify-host 的
  // piAdapter 直调 store.listRunning 覆盖），唯一消费是初始空态单测——保留 store 层方法。

  /** 合并内存(running) + 磁盘(session.jsonl 重建) record（/subagents list + tool list 消费）。
   *  按 mainSessionId 过滤：根进程=本 session（mainSessionId===sessionId）；
   *  子进程=env 贯穿的真 ROOT（mainSessionId≠sessionId）→ 看到整棵 ROOT 树（决策 3）。
   *  [perf] 磁盘源为 light（头部 identity + 状态，无 eventLog/result/turns 等重数据）
   *  ——列表/补全/hasRunning 够用；详情场景调 getFullRecord(id) 懒加载补齐。 */
  collectRecords(
    limit: number,
    statusFilter: StatusFilter = "all",
    includeWorkflow: boolean = false,
  ): SubagentView[] {
    return this.deps.getStore().collectRecords(limit, statusFilter, this.deps.getMainSessionId() ?? this.deps.getSessionId() ?? undefined, includeWorkflow);
  }

  /** [perf] 单子代理详情懒加载（全量：eventLog/displayItems/result/turns/tokens）。
   *  内存 running 子代理直接派生；磁盘子代理全量重建（per-file 缓存，stat 戳校验）。
   *  返回 undefined：id 不存在于内存与磁盘。 */
  getFullRecord(id: string): SubagentView | undefined {
    return this.deps.getStore().getFullRecord(id);
  }

  // ── 域 #10 action 网关 ──

  /** [D4-③] 冷路径查询依赖（cold-lookup.ts；deps 闭包惰性求值：mainSessionId /
   *  execNesting 基线运行时可变）。[R3] 初始化器内的箭头函数体运行时才解引用
   *  this.deps（构造器体先于任何调用完成），晚绑定语义与原壳字段一致。 */
  private readonly coldLookupDeps: ColdLookupDeps = {
    findLightById: (id) => this.deps.getStore().findLightById(id),
    collectRecords: (limit, statusFilter, rootFilter) =>
      // [a3rv 归因修复] 冷查兜底全扫必须 includeWorkflow:true——冷查是「按 id 定位
      // action 候选」的治理语义，不是 list 展示消费方；[H2 W1] origin 展示过滤若在
      // 此生效，归档出内存的 workflow 子代理会被滤掉 → 候选 undefined → 上转
      // 「not found or not owned」→ endedMessageGuard 误分流为「different session
      // tree」（同树也误报，a3rv 重验实测）。messageHandler 的 D7 workflow-origin
      // 域边界检查依赖冷查能定位到 workflow record；与 lookupRecordAnyState 的 [S2]
      // 「查询能力必须与文案指引一致」同款论证。
      this.deps.getStore().collectRecords(limit, statusFilter, rootFilter, true),
    register: (record) => this.deps.getStore().register(record),
    reportSessionTransition: (record) => this.deps.getStore().reportSessionTransition(record),
    // [U2a/B4] 透明重生回边原语（store.markResumed）——ColdLookupDeps 新增字段的
    // 机械装配行（接口装配点不在 U2a 领地清单内的连带接线）。
    markResumed: (record, wasClosed) => this.deps.getStore().markResumed(record, wasClosed),
    getMainSessionId: () => this.deps.getMainSessionId(),
    getBaselineSubagentId: () => this.deps.getExecNesting().baseline()?.subagentId ?? undefined,
  };

  /**
   * 按 id 查子代理并做归属校验（message/close action 的统一入口）。
   *
   * 设计决策 3（归属检查）：校验 record.mainSessionId 必须等于当前 session 的根 id
   *（this.mainSessionId）。不匹配 / 不存在统一抛「not found or not owned」——不区分
   * 两种失败，防信息泄露（无法通过错误消息探测其他 session 的 subagent id）。
   *
   * 同进程内 running + idle 子代理都在内存（getMutable）；终态子代理已 archive。
   * 跨重启（SP-2）内存空时，从磁盘 collectRecords 重建 idle 子代理并 register 进内存。
   *
   * [用户裁决 2026-12-11] 跨会话树的子代理不可寻址：会话间自由对话限于父会话（顶层会话）
   * 之间；子代理会话属其父会话的内部执行体，不对外开放。保留 mainSessionId 归属门。
   * reconstructAll 已将跨重启子代理（无 sidecar marker + pid 死）标记为 running（v4 B-1 跨重启可续聊语义，subagent-store buildRecord 分支 4），
   * collectRecords 返回的 SubagentView 可直接转为可变 SubagentState 供续操作。
   *
   * @param id subagent record id
   * @param opts.allowReconnect [U4 退役保留] 两态万物可续下 idle 全候选（冷查无把门
   *   语义，见 cold-lookup.coldLookupForAction 注）——参数只为调用方签名兼容保留，值
   *   不参与判定。
   * @returns 可变 SubagentState（message/close handler 直接操作）
   * @throws Error 子代理不存在 / 非本 session 所有（含恢复指引）
   * @throws ReopenDeniedError 命中可重连集但被 worktree/异进程活实例检查拦截（自带完整行动语言）
   */
  getRecordForAction(id: string, opts?: { allowReconnect?: boolean }): SubagentState {
    this.deps.assertReady();
    let record = this.deps.getStore().getMutable(id);
    // SP-2 跨重启恢复：内存未命中时，从磁盘 collectRecords 重建 idle record。
    // reconstructAll 已将跨重启子代理（无 sidecar + pid 死）标记为 running（v4 B-1 可续聊语义，非 crashed），
    // 直接转为可变 SubagentState register 进内存，供 message/close action 续操作。
    if (!record) {
      // [D4-③] 冷查/复活链在 cold-lookup.ts（[H1 U6] 原 cold-resurrect.ts 改名落位）。
      record = coldLookupForAction(this.coldLookupDeps, id, opts?.allowReconnect === true);
    }
    if (!record || record.mainSessionId !== this.deps.getMainSessionId()) {
      throw new Error(
        `subagent not found or not owned by this session: ${id}. Recovery: use action:'list' to confirm the id; ` +
        `only subagents owned by the current session can be operated on.`,
      );
    }
    // [v4 A-5 / P7] 直接父校验：mainSessionId 已确认子代理属于本 session 树，但递归场景下
    // 孙级子代理（parentSubagentId = 某子进程的 self subagentId）的子进程句柄只存在于其直接父
    // 进程内存。主进程（基线 null）若仅凭 mainSessionId 通过就 message 孙级，会走
    // 冷路径重新 spawn → 双写同一 session 文件（P7 双写者窗口）。统一用 baseline subagentId 校验：
    //   - 主进程 baseline=undefined → 只能操作 parentSubagentId=undefined 的根层子代理
    //   - 子进程 baseline="sa-X"    → 只能操作 parentSubagentId="sa-X" 的直接孩子
    // record.parentSubagentId===undefined 视作根层，仅主进程可操作（身份缺省的旧/异常子代理归此）。
    const baselineSubagentId = this.deps.getExecNesting().baseline()?.subagentId ?? undefined;
    if (record.parentSubagentId !== baselineSubagentId) {
      throw new Error(
        `subagent ${id} is owned by its direct parent; message it through that parent ` +
        `(see /subagents list, parent=${record.parentSubagentId ?? "(root layer)"}). [v4 A-5] cross-layer ` +
        `ownership guard: this process's baseline=${baselineSubagentId ?? "(root)"} is not the direct parent of ${id}; ` +
        `operating here would race the owning child process's handle and double-write the session file.`,
      );
    }
    return record;
  }

  // [D4-③] 冷路径查询链（findColdLookupCandidate / assertReconnectAllowed /
  // resumeColdRecord / coldLookupForAction + isReconnectableClosed 判定）落位
  // cold-lookup.ts（本聚合经 coldLookupDeps 注入）。
  // SP-2 冷路径 [perf] 语义不变：idToFile 索引直查 → collectRecords 全扫兜底。
}
