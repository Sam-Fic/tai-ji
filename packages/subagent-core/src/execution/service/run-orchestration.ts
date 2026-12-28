// [H3/R4] RunOrchestration 聚合（域 #6/#7/#12/#14/#15：model 解析 + run 域执行入口 +
// await 入口 + 引擎编排 + pool/worktree 资源）——自
// SubagentService 上帝类 strangler 抽取的核心编排聚合（设计
// docs/architecture/subagent-service-decomposition.md §2.1 / §3.3 D2 抽取序末位；成员归属以
// r0-inventory.md 清单① + 域分区为准）。
//
// [G1 超限预授权拆分 / 偏差 D-R4-1] 主 agent 派发预授权：R4 域段体量大（派发估算
// 1200+ 物理行），按内聚边界拆两个文件——本文件（核心编排）+ workflow-dispatch.ts
//（workflow 族独立）。**实测与派发估算不符**：R0 重排后域段实测 1662 物理行 > 两文件
// 容量上限（2×700），本文件物理超限不可避免（偏差登记待主 agent 追认）。两文件零互调
// 零 import（G2 / R1 打样模式 3）：workflow-dispatch 的跨文件协作（acquirePoolOrFinalize /
// settleOneShotTurn / outcomeToAgentResult / releaseTurnResources /
// resolveChatEnginePort）经壳 deps 回调指回本聚合实例方法。
//
// [2026-09-13 design-code-sync 兑现] [G1] 段预留的备选预案（第三文件再拆 Continuation
// 协作范围）落地：本文件折算 845 破 800 零余量锁定线，拆出 chat-turns.ts（chat 域回合
// 编排——Continuation 实例表 + 统一投递入口 + kickOffChatTurn 回合主干 + 回合末收尾协作
// + SP-5 升级 gate + Continuation 生命周期显式接口）。两文件零互调零 import
//（workflow-dispatch 同款形态）：
//   - 本聚合 → chat-turns：executeViaEngine 的首回合派发调用点，经 deps 回调
//     startFirstChatTurn（壳装配闭包指 ChatTurns 实例方法；[modeless 波1] 四象限
//     归并后唯一派发路径，kickOffChatTurn 回调已删）；
//   - chat-turns → 本聚合：taskSpecWithModel / outcomeToAgentResult / settleOneShotTurn
//     / writeBindingForRecord / effectiveMaxConcurrentFor / resolveChatEnginePort 六项
//     编排原语（壳装配闭包指本聚合实例方法）。
//
// 单一职责：run 域执行编排——execute/executeAndAwait 入口（路由 → identity → record
// 创建 → worktree → detached 引擎 run）、引擎死亡分诊（adopt）、终态收尾
//（settleOneShotTurn 含 D7 workflow origin 分支）、pool/worktree 资源装配与回收。
//
// [R1 打样模式——R4 落地]（模式权威定义见 session-baselines.ts 文件头）
// 1. 依赖注入形态：deps 全晚绑定闭包（构造期零求值）——pi/会话基线运行时可变态
//   （execNesting/mainSessionId/streamSink/uiObservability）经壳 getter 现读；
//   #1 留壳共享依赖（store/manifestStore/modelService/notifyHost/pool/worktreeManager）
//   getter 现读同一实例——深绑测试的 FR 替换语义保持。
// 2. 转发壳写法：壳保留同名方法单行转发（execute/executeAndAwait/resolveModel 对外面 +
//   executeWorkflowAgent → WorkflowDispatch / engineSupportsConversation + deliverChatMessage
//   → ChatTurns，2026-09-13 接线）；聚合内部互调（executeViaEngine/
//   settleOneShotTurn 族等）不经壳。
// 3. 跨聚合边收敛（r0-inventory 清单① C-4/C-5）：
//   - C-4（壳 dispose 直调 continuations.clear）：字段所有权随 Continuation 协作范围迁
//     chat-turns.ts，壳经其 clearContinuations() 显式接口（R4 兑现，接线 2026-09-13）。
//   - C-5（onRecordFinalizedCleanup 跨域汇聚点 + abortContinuationTurn 在途回合打断）：
//     本体迁 chat-turns.ts；SubagentLifecycle deps 回调（R3 装配时指壳方法）改指聚合
//     显式接口（R4 兑现，接线 2026-09-13）。
// 4. 只搬不改：方法体除依赖通道替换（this.X → this.deps.getY()）外逐字节保留
//   （审计 /tmp/r4-move-audit.py）；r0-inventory 清单② A 通道直写 14 处（#12 域
//   executeAndAwait 1 处 + #14 域 13 处——任务口径 12 处按「#14 域 adopt 三行并 1」
//   计）原样随迁，H4 收尾。
// 5. 模块常量 SSOT：PRIORITY_BACKGROUND / MS_PER_SECOND / SECONDS_PER_MINUTE 已
//   [R6/D-R4-4] 归一常量叶子文件 service-constants.ts（原两聚合重复声明消除，
//   改 import 消费）。

import { isNoAskActive } from "@zhushanwen/extension-protocol";
import { canCallHostBridge } from "@zhushanwen/extension-protocol/host-bridge";
// [model-tiers B-2 前移] chat 域档位名展开（引擎分支之前，pi / 非 pi 共用一次）：
// 溯源行格式单源在 extension-protocol（与 workflow 成员级同源），合成单源在
// assembly/tier-resolution（壳 expandTierOrFail 同一份）。
import { modelTierTrailLine, isAdjudicableTierMiss } from "@zhushanwen/extension-protocol/model-tiers";
import { expandTierResolution } from "../assembly/tier-resolution.ts";

import type { AgentResult as WorkflowAgentResult, AgentCallOpts } from "../../shared/agent-call-types.ts";
import { mapToWorkflowAgentResult } from "../assembly/agent-result-mapper.ts";
import type { ConcurrencyPool } from "../assembly/concurrency-pool.ts";
import { project, settleWorkflowRecord } from "../persistence/subagent-execution.ts";
import { notifyGateAllowsDelivery } from "../notify/notifier.ts";
// [P1b-1] settle 链收尾单点（settleOneShotTurn workflow origin 分支的终态收尾
// 迁入）。[D1 拆边 Class C] 该单点下沉持久化层（记录级原语：CAS + 委托
// finalizeRecord，零编排语义），上方 import 已直连 persistence。
import { assertTaskShapeSupported } from "../engine/common/capability-gate.ts";
import type { ExecutionNestingContext } from "../engine/common/nesting-guard.ts";
import { resolveHostPiEnginePort } from "../engine/host/pi-host-binding.ts";
import { identityEnvelopeOf } from "../engine/port.ts";
import type { EnginePort, EngineRunContext } from "../engine/port.ts";
import type { SubagentModelSource } from "../domain/subagent-model.ts";
import { settlementFactsOf } from "../domain/subagent-model.ts";
import { resolveEngineModelWithTranslation } from "../engine/model-ref-translation.ts";
import { getLogger } from "../../core/logger.ts";
import { executeOptionsToEngineTaskSpec } from "../engine/host-task-spec.ts";
import { DEFAULT_ENGINE_ID } from "../engine/registry.ts";
import {
  type EngineRouteResult,
  resolveWorkflowWindowEnginePort,
  routeEngineForHost,
} from "../engine/routing.ts";
import type { AgentOutcome } from "../engine/types.ts";
import type { ModelConfigService } from "../assembly/model-config-service.ts";
// [D6 四层优先级] engineDefaults 派发时点直读（u5 readEngineDefaults——不经
// ModelConfigService.globalConfig 进程缓存，settings 保存后活跃 session 派发即可读新值）。
import { readEngineDefaults } from "../assembly/config.ts";
import type { AgentConfig, ModelInfo, ResolvedModel } from "../assembly/model-resolver.ts";
import type { NotifyHost } from "../notify/notify-host.ts";
import type { SubagentStore } from "../persistence/subagent-store.ts";
// [R3] ResolvedIdentity 接口本体在 subagent-access.ts（生产者 resolveIdentity 所属聚合），
// 本聚合单向 type import（D-R3-2 同款非环形态）。
import type { ResolvedIdentity } from "./subagent-access.ts";
import { writeBinding } from "../persistence/state-marker.ts";
// [§3.1.5 binding 载荷单源] 身份域载荷与 settle 全载荷共用同一构造器
// （identityBindingPayload；差异段由 fullBindingPayload 追加）——两处手写的人肉
// 同步拷贝已删（漏拷贝事故先例 H2 S3 / W0 D1）。
import { identityBindingPayload } from "../persistence/subagent-store-terminal.ts";
import type { WorktreeManager } from "../worktree/worktree-manager.ts";
import type { SubagentClosedReason } from "../domain/subagent-types.ts";
import type { SubagentResult, SubagentState } from "../domain/subagent-model.ts";
import type { AgentEvent, WorktreeHandle, ExecuteOptions, ExecutionHandle } from "../assembly/types.ts";
import { DEFAULT_AGENT_NAME } from "../domain/subagent-model.ts";
// [R6/D-R4-4] 跨聚合消费的值语义纯量归一常量叶子文件（聚合→支撑文件方向合法）。
import { PRIORITY_BACKGROUND } from "./service-constants.ts";
import type { AgentStreamSink } from "../../shared/agent-stream.ts";
import type { SubagentTurnSettlementOutcome } from "../persistence/subagent-finalize.ts";
import type { SubagentTurnExpectation, SubagentTurnWriteGate } from "../persistence/subagent-store-turns.ts";

const logger = getLogger("subagents");

/**
 * SubagentTurnSettlementOutcome 两分支的同构可选字段透传（[§3.3.1 P6] 接管三态 / usage 快照 /
 * 观察事实 / 重试计数 / [§3.3.6 evidence 取证指针] stderrTeePath——SubagentResult 值在
 * 场才携带，两分支消费同构，装配单点）。
 */
function turnReceiptCommonFields(result: SubagentResult): Pick<
  Extract<SubagentTurnSettlementOutcome, { kind: "success" }>,
  "engineStopReason" | "promptDisposition" | "usage" | "retryAttempts" | "observations" | "stderrTeePath"
> {
  return {
    ...(result.engineStopReason !== undefined ? { engineStopReason: result.engineStopReason } : {}),
    ...(result.retryAttempts !== undefined ? { retryAttempts: result.retryAttempts } : {}),
    ...(result.promptDisposition !== undefined ? { promptDisposition: result.promptDisposition } : {}),
    ...(result.usage !== undefined ? { usage: result.usage } : {}),
    ...(result.observations !== undefined ? { observations: result.observations } : {}),
    ...(result.stderrTeePath !== undefined ? { stderrTeePath: result.stderrTeePath } : {}),
  };
}

/**
 * [R1 打样模式 1] 聚合协作 deps——**全部晚绑定闭包，构造期零求值**。
 *
 * 窄结构类型只声明聚合真实消费的通道（不整实例注入）。五类成员：
 * - 断言范围（assertReady）：execute/executeAndAwait 入口就绪门
 *  （本体在 SessionBaselines，壳转发）。
 * - #1 留壳共享依赖 getter（getStore/getModelService/getNotifyHost/
 *   getPool/getWorktreeManager/getCwd）：
 *   getter 现读同一实例（C-6 装配闭包经壳 late-bound）。
 * - 会话基线 getter（getExecNesting/getMainSessionId）：
 *   initSession 注入的运行时可变态现读（SessionBaselines 经壳 getter 透传）。
 * - R3 聚合显式接口（resolveIdentity/resolveIdentityForEngine/createRegisteredRecord/
 *   buildEarlyFailedHandle/finalizeRecord/finalizeFailed/finalizeAborted）：
 *   身份解析/子代理创建/意愿动作收尾的跨聚合协作
 *  （壳装配指 SubagentAccess/SubagentLifecycle 实例方法，聚合间零私有互调——G2）。
 * - ChatTurns 协作回调（startFirstChatTurn/kickOffChatTurn，2026-09-13 design-code-sync
 *   接线）：executeViaEngine 的 chat 域回合派发（本体在 ChatTurns，壳装配闭包指其
 *   实例方法——workflow-dispatch 同款「接口在消费方、实现在聚合」形态）。
 */
export interface RunOrchestrationDeps {
  /** [D4 下沉] assertReady 断言（本体在 SessionBaselines，壳转发）。 */
  readonly assertReady: () => void;
  /** SubagentStore（#1 留壳共享依赖；运行中句柄回填 reportSessionTransition/Continuation
   *  revive register 面）。 */
  readonly getStore: () => SubagentStore;
  /** ModelConfigService（resolveModel 代理 + 路由全局缺省 + FinalizeDeps）。 */
  readonly getModelService: () => ModelConfigService;
  /** 进程 cwd（worktree create 锚点）。 */
  readonly getCwd: () => string;
  /** WorktreeManager（worktree 创建/清理 + FinalizeDeps）。 */
  readonly getWorktreeManager: () => WorktreeManager;
  /** NotifyHost（pending emit + FinalizeDeps 注销侧）。 */
  readonly getNotifyHost: () => NotifyHost;
  /** ConcurrencyPool（DefaultConcurrencyPool 共享池——execute/executeAndAwait/
   *  chat 回合/引擎任务的并发槽）。 */
  readonly getPool: () => ConcurrencyPool;
  /** 根 session id（engine_open 归属键权威源；runCtx 注入）。 */
  readonly getMainSessionId: () => string | null;
  /** 嵌套身份基线（BC-12 嵌套护栏深度检查）。 */
  readonly getExecNesting: () => ExecutionNestingContext;
  /** [R3 SubagentAccess 显式接口] 步骤 1 身份解析（三层：override → agentConfig → 主
   *  agent model；含 pi 未命中跨引擎候选文案）。 */
  readonly resolveIdentity: (
    opts: ExecuteOptions,
    pre?: { agent: string; agentConfig: AgentConfig | undefined },
  ) => Promise<ResolvedIdentity>;
  /** [R3 SubagentAccess 显式接口] 非 pi 引擎的 identity 解析。 */
  readonly resolveIdentityForEngine: (
    engine: EnginePort,
    engineModel: string | undefined,
    agent: string,
    agentConfig: AgentConfig | undefined,
    opts: ExecuteOptions,
  ) => ResolvedIdentity;
  /** [R3 SubagentAccess 显式接口] 按 mode 生成 id + controller，创建子代理并注册。
   *  [U5] 返回 promise（首条事件落盘完成才算创建；失败响亮抛出）。 */
  readonly createRegisteredRecord: (
    identity: ResolvedIdentity,
    opts: ExecuteOptions,
    originFields?: { origin: "workflow"; parentRunId: string },
    groupId?: string,
  ) => Promise<SubagentState>;
  /** [R3 SubagentAccess 显式接口] worktree 前置失败的 early-return handle。 */
  readonly buildEarlyFailedHandle: (record: SubagentState) => ExecutionHandle;
  /** [R3 SubagentLifecycle 显式接口] D-017 时序收尾（doFinalizeRecord 委托）。 */
  readonly finalizeRecord: (
    record: SubagentState,
    result: SubagentResult,
    status: "closed",
    closedReason?: SubagentClosedReason,
  ) => Promise<void>;
  /** [R3 SubagentLifecycle 显式接口] run() 创建期异常的收尾。 */
  readonly finalizeFailed: (record: SubagentState, err: unknown) => Promise<SubagentResult>;
  /** [R3 SubagentLifecycle 显式接口] 排队中被 abort 的收尾（[U5] cancel 语义 settle）。 */
  readonly finalizeAborted: (record: SubagentState) => Promise<SubagentResult>;
  /** [D3-A4 窗口键自管] executeAndAwait（runAndFinalize 独占路径）的 one-shot 窗口
   *  引擎收尾：窗口键 = record.id。chat 域回合 dispose 归
   *  ChatTurns、workflow 域归 finalizeRun（run.runId）——本路径子代理 origin=tool
   *  且不经两者，窗口实例无配对方会永久驻留（孤儿）。fire-and-forget（void），
   *  幂等（重复收尾构造性 no-op）。 */
  readonly disposeWindowEngine: (windowKey: string, reason: string, context: string) => void;
  /** [ChatTurns 协作回调 / 2026-09-13 design-code-sync 接线] 首回合派发
   *  （continuationFor ensure + startFirstTurn——本体在 ChatTurns；executeViaEngine
   *  消费。[modeless 波1] 四象限（isPiRoute × chatMode）归并后的唯一派发路径：
   *  opts/identity 全量透传保 schema/maxTurns 等首回合声明（Continuation 续回合按
   *  子代理最小重建）；kickOffChatTurn 回调随 one-shot 分支消亡删除。 */
  readonly startFirstChatTurn: (
    record: SubagentState,
    opts: ExecuteOptions,
  ) => void;
}

/**
 * worktree 隔离合流（协议化断链修复）：handle 形态时把任务 cwd 定为 worktree
 * checkout 路径——协议 ctx.cwd 契约语义（RunContextParams.cwd「worktree 隔离时 =
 * worktree 路径」，经 wire 传引擎后决定子进程 spawn cwd）。worktree 优先于显式
 * cwd：文件隔离是安全语义，不允许显式 cwd 把任务拉回主仓（旧 session-runner
 * `worktree?.path ?? cwd` 优先链的协议化承载）。boolean/undefined 形态不动 cwd。
 */
export function withWorktreeCwd(spec: AgentCallOpts): AgentCallOpts {
  if (typeof spec.worktree !== "object") return spec;
  return { ...spec, cwd: spec.worktree.path };
}

/**
 * 域 #6/#7/#12/#14/#15 聚合：run 域执行编排（R4 自 SubagentService 抽取）。
 *
 * 字段所有权（r0-inventory 清单①）：#31 continuations（Continuation 实例表）已随
 * Continuation 协作范围迁 chat-turns.ts（2026-09-13 design-code-sync 接线）——该聚合
 * 唯一写者；壳 dispose 经其 clearContinuations() 显式接口触达（C-4 兑现），字段壳与
 * 本聚合零感知。
 */
export class RunOrchestration {
  private readonly deps: RunOrchestrationDeps;

  constructor(deps: RunOrchestrationDeps) {
    this.deps = deps;
  }

  // [R4 等价形态复刻] mainSessionId 经 getter 转发 deps（属性访问形态保留——TS 对
  // getter 可做 null 收窄，runCtx 条件 spread 的类型推导与壳内原形态一致；函数调用
  // 形态 this.deps.getMainSessionId() 不参与收窄）。
  private get mainSessionId(): string | null {
    return this.deps.getMainSessionId();
  }

  /**
   * 预解析 model（renderCall 标题行用，同步）。代理 modelService.resolveModel。
   * 仅解析 override/agentConfig 路径；ctxModel 缺失时拋错，调用方 catch 降级。
   */
  resolveModel(
    agent: string,
    override?: { model?: string; thinkingLevel?: string },
    ctxModel?: ModelInfo,
    agentConfig?: AgentConfig,
  ): ResolvedModel {
    return this.deps.getModelService().resolveModel(agent, override, ctxModel, agentConfig);
  }

  /**
   * 统一执行入口。mode 固定 background（sync 已删除）。
   * 内部完成：模型解析 → 执行 → 收尾。
   *
   * @param opts.ctxModel  主 agent 当前模型（模型解析第三层兼底）。undefined 时仅依赖 override/agentConfig。
   */
  async execute(opts: ExecuteOptions): Promise<ExecutionHandle> {
    this.deps.assertReady();

    // [Batch B-4] mode 常量随 ExecutionMode 删除退役（唯一形态 background）。

    // ── 1. IDENTITY 前置解析：agentConfig（agent .md 加载）保持在最前 ──
    // [u-h2 D2-1] 路由先行：model 解析从「路由之前」移到「路由之后、按目标引擎分支」
    // （修 F2-A/B 时序根因——曾 :850 先解析 model 再 :867 路由）。agentConfig 是路由
    // 第二层输入（frontmatter engine）必须先解析；显式 agent ref 校验语义不变。
    const agent = opts.agent ?? DEFAULT_AGENT_NAME;
    const agentConfig = opts.agent
      ? this.deps.getModelService().getRequiredAgentConfig(opts.agent)
      : undefined;

    // ── 1.5 引擎路由（D2 单路 + D3-② 路由单点：统一经 routeEngineForHost）──
    // 唯一实现在 engine/routing.ts（pi 同步短路 + registry 注入收敛于此）；本调用点
    // 只装配三层输入与注入件。时机：路由（含 probe）在子代理创建前完成——引擎未
    // 注册 / probe 失败 / 全局配置读不出来都在此 throw，不产生孤儿子代理，也不换
    // 引擎执行。pi 请求路径同步短路（routed 非 Promise，零微任务——首个 await 前完成
    // 路由决策；执行经进程边界，「run 内首个 await 前已触达 executeAndAwait」的旧
    // 时序契约由引擎协议化设计 §3.5.3 作废放宽）。
    // [u-h2 D2-1] 路由先行于 pi 链 model 解析：agentConfig 是路由第二层输入（frontmatter
    // engine）已前置解析；pi 的 resolveModel 移到路由之后、按目标引擎分支执行——非 pi
    // 请求不被 pi registry 解析错误拦截（F2-A/B 时序根因），model 校验归目标引擎（D2-2）。
    const modelService = this.deps.getModelService();
    modelService.assertGlobalConfigReadable();
    const routingInput = {
      callEngine: opts.engine,
      agentEngine: agentConfig?.engine,
      globalDefaultEngine: modelService.getGlobalConfig().defaultEngine,
    };
    const routed = routeEngineForHost({
      routing: routingInput,
      // [U2 pi-workflow-run-resource-model] probe 通道经窗口实例解析单点改道（不再
      // 直连 registry getEngine——惰性单例是薄壳跨窗口常驻的根源）。本入口（GUI 直派
      // 链）的窗口 = chat 子代理回合，其窗口实例挂载归 U3 接线；窗口键 undefined =
      // 解析单点内透传 registry（shared-service 保形 + per-window 引擎不被创建成
      // 无人登记的孤儿实例），U3 接线后改为携带回合窗口键。
      // [2026-10-13 进程形态修复] shared-service 引擎（zcode）已经由 descriptor
      // 装配修复（processModel 同源进 manifest）在透传路径直通单例；本处 U3 接线的
      // 剩余场景 = 未来「每窗口一份」的非 pi 引擎接入 chat 直派时才需要。
      // [DC-12] probe 携带 service 层权威根（与 runCtx.mainSessionId 同源）：probe
      // 与 run 命中同一 (socket, root) 共享连接，消「temp 根连接 + rebind」双 spawn。
      probe: (engineId) => resolveWorkflowWindowEnginePort(undefined, engineId).probe(
        this.mainSessionId !== null && this.mainSessionId !== ""
          ? { mainSessionId: this.mainSessionId }
          : undefined,
      ),
      // [W3] chat 域 pi 路由 = registry cli 形态 port（协议客户端）——inproc DI 实例
      // 随 inproc pi 引擎目录 删除消亡，chat 与 run 域同路（G1 单一 CLI 形态）。
      piEngine: this.resolveChatEnginePort(),
    });
    const route: EngineRouteResult = routed instanceof Promise ? await routed : routed;
    return this.executeViaEngine(opts, { agent, agentConfig }, route);
  }

  /**
   * workflow 编排层专用：sync-await 接口，内部走 background 管道但返回 Promise<SubagentResult>。
   *
   * 与 execute() 的区别（D-A1）：
   *   1. 返回 workflow SubagentResult（content 字段），非 ExecutionHandle
   *   2. 不经 chat 回合 kick-off（detached 回注）→ 不注入 followUp 完成通知（BC-11，结果直接返回 workflow）
   *   3. T2 删 sync 时 executeAndAwait 不受牵连（独立方法）
   *
   * 共享：runSpawn + ConcurrencyPool + record + pending emit（D-A4）。
   */
  async executeAndAwait(
    opts: ExecuteOptions,
    signal?: AbortSignal,
    onEvent?: (event: AgentEvent) => void,
    stream?: AgentStreamSink,
  ): Promise<WorkflowAgentResult> {
    this.deps.assertReady();

    // ── 步骤 1: IDENTITY 解析 ──
    const identity = await this.deps.resolveIdentity(opts);

    // ── 步骤 2: RECORD 创建（mode="background" 进池）──
    // [U5] await 首条事件落盘：写失败 = 本方法 reject（SAR.run catch 转结果错误）——
    // 子代理未入内存索引、pending 未登记、零引擎 spawn。
    const record = await this.deps.createRegisteredRecord(identity, opts);
    // [M2] pending 登记路由（组成员改走组级——notify-host 单漏斗）。
    this.deps.getNotifyHost().emitPendingRegisterForRecord(record);

    // ── 步骤 2.5: worktree creation (only worktree===true; handle injection is execute()'s path) ──
    // Workflow path receives boolean only (AgentCallOpts.worktree: boolean) — WorktreeHandle is a
    // main-thread non-serializable object that cannot cross worker postMessage, so no object branch
    // here (unlike execute() :445-447 which serves the subagent-tool path).
    // On create failure, finalizeFailed cleans up the record, then
    // throw lets SAR.run() convert it to an SubagentResult.error (not return-handle like execute()).
    let worktreeHandle: WorktreeHandle | undefined;
    if (opts.worktree === true) {
      // [create-await 竞态检查] 与 execute 同款（见其 worktree 分支注释）——差异仅在
      // 失败语义：executeAndAwait 对齐「失败 throw」，SAR.run 的 catch 会转成 SubagentResult.error
      // （cancelled 呈现对齐 cancel 抢先路径）。赋值→终态检查→runAndFinalize 同一同步段。
      // 检查结果经标志位带出 try（检查 throw 不能落在 try 内——会被下方 catch 当作
      // create 失败再走 finalizeFailed，对已 closed 的子代理语义未定义）。
      let cancelledDuringCreate = false;
      try {
        worktreeHandle = await this.deps.getWorktreeManager().create(this.deps.getCwd(), record.id);
        record.worktreeHandle = worktreeHandle;
        // [S5 修复] 创建即置 hadWorktree：close 收尾清句（settleOut）后 entry/binding 的
        // worktree 派生视图与 Continuation 重建检查（hadWorktree && !worktreeHandle）靠本
        // 标志承载——缺置 = 收尾后检查第一条不满足、重建永不触发。
        record.hadWorktree = true;
        // [U5 判据] cancel/dispose 抢先 = 子代理已离 running（settleSession settle 为
        // idle——新语义不写 closedReason，status 单判据即收尾判读；两态状态机下
        // running 才有在途任务）。赋值后同同步段检查：已收尾则主动 cleanup（幂等，
        // 抢先路径的收尾回收覆盖）+ throw cancelled（不进回合——避免子进程白跑）。
        if (record.status !== "running") {
          cancelledDuringCreate = true;
        }
      } catch (err) {
        // finalizeFailed: CAS→finalizeRecord→emitUnregister (record already registered above).
        // throw (not return-handle): executeAndAwait's caller SAR.run() catches and wraps into
        // SubagentResult.error. Diverges from execute() which returns buildEarlyFailedHandle
        // because the two methods have different return types.
        await this.deps.finalizeFailed(record, err);
        throw err;
      }
      if (cancelledDuringCreate) {
        await this.deps.getWorktreeManager().cleanup(worktreeHandle);
        throw new Error(`subagent ${record.id} cancelled during worktree creation`);
      }
    }

    // ── 步骤 3/4 合并（W3）：signal 决议（SessionRunnerContext 已随 inproc 链路删除）──
    const effectiveSignal = signal ?? record.controller?.signal;

    // 步骤 5: runAndFinalize（await，不 detached）。onEvent 独立传，stream 透传。
    const result = await this.runAndFinalize(
      record,
      { ...opts, worktree: worktreeHandle },
      identity,
      effectiveSignal,
      PRIORITY_BACKGROUND,
      onEvent,
      stream,
    );

    // ── 步骤 6: D-A10 SubagentResult 映射 ──
    // [MF-2] 不在此 emit pending:unregister——runAndFinalize 内部已覆盖所有路径：
    //   - CAS 成功（runAndFinalize L629）→ finalizeRecord 末尾 emit（L797）
    //   - CAS 失败（cancel/finalizeFailed/dispose 抢先转终态）→ 那些路径各自已 emit
    //     （cancelBackground L709 / finalizeFailed→finalizeRecord / dispose L240）
    // 旧实现无条件 emit 一次 → CAS 成功分支重复 emit（双注销）。
    const wfResult = mapToWorkflowAgentResult(result, record.id);
    // W2 改动 7：注入 worktreePath（worktree 隔离激活时来自 step 2.5 的 worktreeHandle）。
    // mapToWorkflowAgentResult 不感知 worktree（它只做 subagents SubagentResult → workflow SubagentResult
    // 的 DTO 映射），故在 caller 侧 mutate 刚新建的产物对象（无共享引用，安全）。
    //
    // ⚠️ worktreePath is diagnostic only, may not exist — see SubagentResult.worktreePath JSDoc
    // （orchestration/models/types.ts）。下方诊断标识符语义（not cwd）说明同源。
    //
    // 诊断标识符语义（not cwd）：
    //   - runAndFinalize 内的 finalizeRecord 在 return 前已 cleanup（git worktree remove --force），
    //     worktreePath 指向的目录已被删除，不保证存在。
    //   - worktreePath 仅供日志/trace 关联（如定位某条 session jsonl 的 worktree 来源），无运行时语义。
    //   - **不可作为后续 agent 的 cwd**——目录已删，复用会 ENOENT。
    //   - wave 内 worktree 复用（spec-w §2 "wave 内 8 action 共享 worktree"）在 pi 当前架构下
    //     不可行：worktree 绑定单次 agent() record，每次 executeAndAwait 结束 finalizeRecord
    //     无条件 cleanup，worktree 无法跨 action 存活。wave 改用主 cwd。
    wfResult.worktreePath = record.worktreeHandle?.path;
    return wfResult;
  }

  /**
   * [UF-1] 子代理绑定 sidecar 写（sessionFile 回填点统一入口）。
   *
   * engine-CLI 化后子 session 文件不含身份 entry（旧 PI_SUBAGENT_SELF_SUBAGENT_ID
   * 注入链消失），跨重启后 coldLookupForAction（findLightById + collectRecords）
   * 失去 id→file 映射，message 一律「not found or not owned」（U4 基线 S6 ❌）。
   * 本方法在 record.sessionFile 被回填的代码点落 `<sessionFile>.binding`
   * （id→file + mainSessionId 等身份域），subagent-store 扫描侧据它重建身份。
   *
   * [D3a v8 时机① / U2b] 本方法是 sessionFile 回填族（run 应答回填 ×3 站点）的
   * 单一收尾点——锚点确立即 acquireWriteLease 声明跨进程写权（fresh spawn 全程
   * 声明，缺口 1 补全；「宿主开始往 session 文件写即声明写权」）。acquire 失败
   * 原样上抛（双写风险敞口必须响亮，D3c——禁止 best-effort 吞错续跑），由各回填
   * 站点所在的 run 收敛 catch 按 run 失败收尾；绑定写维持 best-effort（记录侧）。
   * sessionFile 未回填（undefined）时静默跳过（绑定无从谈起、亦无写权可声明）。
   */
  writeBindingForRecord(record: SubagentState): void {
    const sessionFile = record.sessionFile;
    if (!sessionFile) return;
    this.deps.getStore().acquireWriteLease(sessionFile, record.id);
    // 身份域载荷经单源构造器（identityBindingPayload，登记 §3.1.5）——本处不再逐字段
    // 手写：新增身份字段只改构造器一处，settle/reopen 全载荷路径自动同步。
    // [H2 S3] 来源身份随绑定落盘：引擎子文件身份侧（binding sidecar）是磁盘重建
    // origin 的唯一现行载体，漏写则收尾/重启后 workflow 子代理逃过 D1 派生视图过滤。
    // [W0 / D1] stepIndex 同族随绑定落盘——漏写则 identityFromBinding 重建路径
    // 恢复不出步骤索引（run 视图关联键静默缺失）。
    writeBinding(sessionFile, identityBindingPayload(record));
  }

  /**
   * chat 域统一执行入口（D2 单路：全引擎——含 pi——经此进入 EnginePort）。路由
   *（routeEngineForHost：三层 + pi 同步短路 + probe/检查）已由 execute 完成——这里
   * 只剩 unsupported 预检 → identity（pi 链解析 / 非 pi 按目标引擎校验，
   * [u-h2 D2-1/D2-2]）→ 子代理创建+盖章 → worktree → detached 引擎 run。
   * 全部同步拒绝发生在子代理创建前（不产生孤儿子代理）。
   */
  async executeViaEngine(
    opts: ExecuteOptions,
    preIdentity: { agent: string; agentConfig: AgentConfig | undefined },
    route: EngineRouteResult,
  ): Promise<ExecutionHandle> {
    // [Batch B-4] mode 形参随 ExecutionMode 删除退役。
    const engine = route.engine;
    // [D3-④ 预检 capabilities 化] 唯一实现 = common/capability-gate（capabilities
    // 驱动，含 maxTurns 扩位）。检查点固定为：execute/executeViaEngine 同步段、record
    // 创建前（engine.capabilities() 同步可得）——承接「全部同步拒绝发生在子代理
    // 创建前、不产生孤儿子代理」不变量（其后的 startFirstChatTurn 派发链是
    // fire-and-forget，检查若只落在 engine.run 内则拒绝异步化为「派发成功 +
    // 静默失败子代理」）。
    // [W3 契约变更③补注（协议化能力位方向判定）] 同步拒只覆盖「manifest 少声明」
    // 方向；**manifest 多声明**（声明支持而引擎实际不支持）由首个 run 的协议握手
    // `initialize` 发现 → engine_capability_mismatch 该 run 失败 + 子代理标 failed，
    // 并**清理 run 前已建的前置副作用**（worktree 经 finalizeFailed → finalizeRecord
    // Step 3b cleanupWorktreeIfBound 清理）。非 gate 位不一致（无论强弱）一律
    // warn 留痕不阻断（诊断范围归 EngineClient，设计 §3.3 能力位段）。
    assertTaskShapeSupported(engine.id, engine.capabilities(), opts);

    // 沿既有拆解方向：identity 分支构造 → resolveIdentityForRoute、子代理盖章 →
    // stampEngineOnRecordOpts（[modeless 波1] 派发分流四象限已归并为
    // startFirstChatTurn 单路径）。worktree 段保持内联：[create-await 竞态检查]
    // 的「赋值 → 收尾检查 → kick-off 同一同步段」实现约束禁止在检查与 kick-off 间
    // 插入 await，不宣 extract。
    // [model-tiers B-2 前移] 档位名展开先于 identity 分支构造（pi / 非 pi 路由共用
    // 一次；sid 锚定 / 防双展开 / 错误信封语义见 expandTierInChatOpts）。命中时下游
    // 模型门（pi 三层解析 / 非 pi 引擎翻译与校验）失败前置溯源行——与 workflow 成员
    // 级 resolveWorkflowIdentity 同构；只包 identity 段（record 创建及其后的失败与
    // 既有 pi 行为同界，不扩溯源面）。未命中透传态无溯源行（pi 路由的档位语境行由
    // 壳展开点 expandTierOrFail 前置，见其 catch）。
    const tierTrail = this.expandTierInChatOpts(opts);
    let routedIdentity: {
      isPiRoute: boolean;
      engineModel: string | undefined;
      modelSource: SubagentModelSource;
      identity: ResolvedIdentity;
    };
    try {
      routedIdentity = await this.resolveIdentityForRoute(opts, preIdentity, route);
    } catch (err) {
      if (tierTrail === undefined) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`${tierTrail}\n${reason}`);
    }
    const { isPiRoute, engineModel, modelSource, identity } = routedIdentity;
    const recordOpts: ExecuteOptions = this.stampEngineOnRecordOpts(opts, route, engineModel, modelSource, isPiRoute);
    // [U5] await 首条事件落盘：写失败 = 本方法 reject（工具链收失败）——子代理未入内存
    // 索引、pending 未登记、零引擎 spawn、零 worktree（后续段不可达）。
    // [M2] opts.groupId 透传（§6.1：subagent_start group 参数进 identity；G3 在
    // createRegisteredRecord 内 fail-fast——workflow 域双收即 throw）。
    const record = await this.deps.createRegisteredRecord(identity, recordOpts, undefined, recordOpts.groupId);
    // [collect 退役] 原 sync 路由派发落点（recordOpts.collect === "sync" 时登记进
    // 协调器）已随批机制删除——完成通知恒为逐条 async 投递。
    // [M2] pending 登记路由（组成员改走组级——notify-host 单漏斗）。
    this.deps.getNotifyHost().emitPendingRegisterForRecord(record);

    // ── worktree 创建（仅 worktree===true 或已传入 handle 时）──
    // 子代理先创建，worktree 失败时可 finalizeFailed（子代理已在 store 中）。
    // worktree 必须显式开启：worktree===true 创建新 worktree；worktree===undefined/false 不创建。
    // fork 不隐含 worktree（UC-1 fork 可独立使用，fork 仅继承上下文，在 parent cwd 跑）。
    // 带 worktree 的任务经上方预检 gate 过滤（caps.sandbox='none' 同步拒绝），此段
    // 仅 sandbox 声明非 none 的引擎可达（现行 pi/zcode 均为 'emulated'——worktree
    // 创建/patch/回收执行者是下方 core 层 worktree-manager，引擎侧只消费 task.cwd）。
    if (typeof opts.worktree === "object") {
      // [外部契约范围登记] 对象形态 worktree（复用外部已创建的 WorktreeHandle）是
      // ExecuteOptions.worktree 公共 API 契约的合法成员：本仓零调用，外仓（workflow
      // 脚本 / 独立引擎消费方）可能消费，分支本体保留。当前实现 handle 注入后**不回填**
      // record.worktreeHandle、不置 hadWorktree（与下方 true 分支不同）——外仓依赖
      // record.worktreeHandle 派生视图（Continuation 隔离 / 收尾清理）前须先补回填。
    } else if (opts.worktree === true) {
      // worktree===true（显式要求）——创建新 worktree。与 fork 正交（worktree 文件隔离不依赖 fork 上下文继承）。
      try {
        const worktreeHandle = await this.deps.getWorktreeManager().create(this.deps.getCwd(), record.id);
        record.worktreeHandle = worktreeHandle;
        // [S5 修复] 创建即置 hadWorktree（与 executeAndAwait 步骤 2.5 同款）：close 收尾清句
        //（settleOut）后 worktree 派生视图与 Continuation 重建检查靠本标志承载。
        record.hadWorktree = true;
        // [create-await 竞态检查] create 的 await 窗口内 cancel/dispose 可把子代理
        // settle 成已收尾态（[U5 判据] status 离 running 即已收尾——cancel/dispose
        // 抢先 settle 时读到的 worktreeHandle 可能仍是 undefined（收尾回收被跳过）。
        // 赋值后同同步段检查：已收尾则主动 cleanup（幂等，抢先的 fire-and-forget
        // 清理无害）+ early-failed 返回，不进回合 kick-off（避免子进程白跑）。
        // 实现约束：赋值 → 收尾检查 → kick-off 必须在同一同步段，中间禁止插入 await。
        if (record.status !== "running") {
          await this.deps.getWorktreeManager().cleanup(worktreeHandle);
          return this.deps.buildEarlyFailedHandle(record);
        }
      } catch (err) {
        // create 失败→不进入 run，finalizeFailed 统一收尾（含 emitPendingUnregister failed）
        const _result = await this.deps.finalizeFailed(record, err);
        return this.deps.buildEarlyFailedHandle(record);
      }
    }

    // [modeless 波1·四象限归并] isPiRoute × chatMode 分派分支消亡——全子代理首回合
    // 经 ChatTurns Continuation 编排（chat 语义：resume 键恒置、回合结束 settleTurn
    // 留守、失败 MF-6 落 idle 可恢复）。opts/identity 全量透传保 schema/maxTurns 等
    // 首回合声明（Continuation 续回合按子代理最小重建）。worktree===true 分支已回填
    // record.worktreeHandle，Continuation 派发时经 record.worktreeHandle 读取；对象形态
    // 注入不回填（见上方外部契约范围登记）。
    void engine;
    void isPiRoute;
    this.deps.startFirstChatTurn(record, recordOpts);
    return { subagentId: record.id, sessionFile: record.sessionFile, details: project(record) };
  }

  /**
   * [model-tiers B-2 前移] chat 域档位名展开前置（引擎分支之前，pi / 非 pi 路由共用
   * 一次）：档位表查询是 taiji 侧会话语义，不随引擎分叉——pi 路由此前经 resolveModel
   * 壳展开（expandTierInOverride），非 pi 路由漏展开（裸档位名直进引擎翻译层，引擎侧
   * 报「模型不存在」，B-2）。判据与语义同 workflow 成员级：不含 "/" 才查表
   * （expandTierRef 单源——含 "/" 具体串透传，表存在也不劫持）；仅调用参数显式 model
   * 参与（frontmatter 声明不接受档位名——现有校验显式拒绝；偏离设计 §3.3 的
   * agentConfig.model 展开，见偏差登记 D3）；产物写回 opts.model / opts.thinkingLevel
   * （调用显式 thinkingLevel 优先于档位自带值）。
   * pi 路由防双展开：resolveIdentity → resolveModel 壳展开点拿到展开后的具体串，按
   * 「含 / 透传」直通，无二次查表（结构性保证，非标志位）。
   * sid 锚定 = 无参 resolveTierRef（ModelConfigService 会话锚 init.sessionId——与 pi
   * 壳路径既有锚定同源，chat 域零回归；成员级的 run 归属锚定不适用本域）。
   * 返回档位命中溯源行（C-P1/B6：展开成功、下游模型门失败时前置归因行）；透传/未
   * 命中返回 undefined。tier_table_invalid throw 带错误码前缀的 Error——信封形态与
   * 壳路径既有形态一致（校验型失败，零派发）。
   * [model-tiers N1 回退 + 未命中透传] no_tiers / tier_not_found 不 throw（判据与理由
   * 单源 isAdjudicableTierMiss——该两码只证「不是本会话档位」，不证「该串非法」）：
   * pi 路由原串交既有 catalog 裁决链终审（resolveIdentity → resolveModel →
   * assertCanonicalModelRef → notFoundError → withCrossEngineHint，Did-you-mean 与
   * D2-4 跨引擎提示不被档位门截断；未命中错误由壳展开点前置 tierMissHintLine 档位
   * 语境行），非 pi 路由原串交引擎 validateModel 裁决（引擎原生支持短名）；
   * tier_table_invalid 两路由均不透传（表坏是真故障）。
   */
  private expandTierInChatOpts(opts: ExecuteOptions): string | undefined {
    if (opts.model === undefined || opts.model.includes("/")) return undefined;
    const resolution = this.deps.getModelService().resolveTierRef(opts.model);
    if (resolution.kind === "error" && isAdjudicableTierMiss(resolution)) return undefined;
    const expanded = expandTierResolution(resolution, opts.thinkingLevel);
    const trail = resolution.kind === "tier" ? modelTierTrailLine(resolution.id, expanded.model) : undefined;
    opts.model = expanded.model;
    if (opts.thinkingLevel === undefined && expanded.thinkingLevel !== undefined) {
      opts.thinkingLevel = expanded.thinkingLevel;
    }
    return trail;
  }

  /**
   * [metrics-gate cyclo 偿还·第二回合 / 行为保持] executeViaEngine 的 identity 分支构造
   * 原样提取（判据与解析调用逐字节等价）：
   * [model-tiers B-2 前移] 进入本方法前 opts.model 已完成档位展开（expandTierInChatOpts）
   * ——pi 壳展开点对具体串透传（防双展开），非 pi 分支收到的 taskModel 必为具体串。
   *   - pi：pi 链三层解析在路由后执行（现状三层解析链行为零变化；含 resolveModel
   *     失败的跨引擎候选提示，D2-4；档位展开已前置，本分支对展开值零重复解析）；
   *   - 非 pi：跳过 pi registry，model 按目标引擎校验（同步期 throw，子代理创建前
   *     ——场景 2 错误；ctxModel 不透传，缺省语义归引擎，D2-1③）。
   * [u-h2 D2-1③] 非 pi 的 model 源 = 调用参数 > agent .md frontmatter（作者显式声明不
   * 忽略）——frontmatter 声明须真正透传给引擎（taskSpec.model 消费 opts.model），
   * 不能只进子代理留痕；无显式 model 时引擎落自身缺省（validateModel(undefined) 裁决）。
   * [engine-provider-unification D6] 非 pi 解析式扩为四层：task 显式 > agent frontmatter
   * > settings 用户偏好（engineDefaults[engineId]，派发时点直读磁盘）> 引擎缺省（全
   * 缺席 → undefined，create 事件省略 model 键，引擎自解析）。偏好层排在 frontmatter 之后
   * （作者显式声明不被全局偏好压掉——既有层序保持）；偏好补缺值经 stampEngineOnRecordOpts
   * 写入 record.opts.model 后与显式指定同形（子代理消费方只关心「用了哪个模型」）。
   * [engine-ref-translation D2] 四层产物再经引擎翻译侧（EnginePort.translateModelRef）
   * 改写为引擎原生 ref（zai-coding-cn ↔ account:bigmodel-individual-coding-plan，
   * 2026-10-14 用户裁决）；显式层翻译失败抛错、偏好层翻译后不在引擎清单则跳过——
   * 见方法内注释。
   */
  private async resolveIdentityForRoute(
    opts: ExecuteOptions,
    preIdentity: { agent: string; agentConfig: AgentConfig | undefined },
    route: EngineRouteResult,
  ): Promise<{ isPiRoute: boolean; engineModel: string | undefined; modelSource: SubagentModelSource; identity: ResolvedIdentity }> {
    const isPiRoute = route.engineId === DEFAULT_ENGINE_ID;
    // pi 路由恒 undefined（pi 链自有三层解析，taiji 级偏好无意义——D6 不采用段）；
    // ?? 链惰性求值：前两层任一在场时不触盘（直读仅服务偏好补缺场景）。
    // [engine-ref-translation D2] 四层产物经引擎翻译侧改写为引擎原生 ref（共享 helper
    // resolveEngineModelWithTranslation——与 workflow 域同语义；两层失败语义分立见模块头）。
    // [subagent-detail-model-info] 来源标注与解析同点判定：pi 路由 = task 显式 ?
    // (agent frontmatter ? frontmatter : default)（S-2：pi 链自解析虽不经 taiji 侧
    // helper，但 agent .md 声明的模型同样被 pi 链消费，标注须与事实同构；偏好层
    // 不适用——pi 路由不插 taiji 级偏好，D6 不采用段）。
    const resolvedModel = isPiRoute
      ? undefined
      // [listModels 异步面] await：偏好层成员校验可能发协议 listModels 帧（dynamic
      // 引擎活清单 RPC；显式/frontmatter 层不触清单，pi 路由不进本 helper）。
      : await resolveEngineModelWithTranslation(
        route,
        opts.model,
        preIdentity.agentConfig?.model,
        () => readEngineDefaults(this.deps.getModelService().getAgentDir())[route.engineId],
        (message) => logger.warn(message),
        "run-orchestration",
      );
    const engineModel = resolvedModel?.engineModel;
    const modelSource: SubagentModelSource = isPiRoute
      ? (opts.model !== undefined
        ? "explicit"
        : (preIdentity.agentConfig?.model !== undefined ? "frontmatter" : "default"))
      : (resolvedModel?.source ?? "default");
    const identity = isPiRoute
      ? await this.deps.resolveIdentity(opts, preIdentity)
      : this.deps.resolveIdentityForEngine(
        route.engine,
        engineModel,
        preIdentity.agent,
        preIdentity.agentConfig,
        opts,
      );
    return { isPiRoute, engineModel, modelSource, identity };
  }

  /**
   * [metrics-gate cyclo 偿还·第二回合 / 行为保持] executeViaEngine 的子代理盖章路由
   * 结果提取（D5 字节级守护的执行侧落点；嵌套三元改早返回，判据与产物逐字节等价）：
   *   - pi 纯缺省/显式 pi：不盖 engine 键（pi record entry 序列化产物不得新增 engine
   *     键，undefined 经 JSON 省略）——与旧 pi 主路径 piOpts 剥离语义逐字节一致；
   *   - 非 pi：engine=route.engineId 显式盖章 + model 覆写（frontmatter 声明透传，
   *     u-h2 D2-1③）。路由不换引擎，故 route.engineId 恒等于三层指定的那个 id。
   *   - [subagent-detail-model-info] 两分支同盖 modelSource（派发期来源标注与 model
   *     同源同形——record.modelSource 消费方 = 详情页「派发时是指定还是缺省」标注；
   *     additive 键，与 D5 的 engine 键禁令不冲突）。
   */
  private stampEngineOnRecordOpts(
    opts: ExecuteOptions,
    route: EngineRouteResult,
    engineModel: string | undefined,
    modelSource: SubagentModelSource,
    isPiRoute: boolean,
  ): ExecuteOptions {
    if (!isPiRoute) {
      return {
        ...opts,
        ...(engineModel !== undefined ? { model: engineModel } : {}),
        modelSource,
        engine: route.engineId,
      };
    }
    if (opts.engine === undefined) return { ...opts, modelSource };
    return { ...opts, modelSource, engine: undefined };
  }

  /**
   * workflow 域"干活 + 收尾"（sync await；[W3] 执行叶 = 协议 engine.run——原 inproc
   * runSpawn 链随 inproc pi 引擎目录 删除消亡，事件转发 / 子代理终态迁移语义保持）。
   * 编排分段保持「装配（池槽/worktree）→ 执行 → 回收（finally）→ 错误收尾 → 终态收尾」。
   */
  async runAndFinalize(
    record: SubagentState,
    opts: ExecuteOptions,
    identity: ResolvedIdentity,
    signal: AbortSignal | undefined,
    priority: number,
    onEvent?: (event: AgentEvent) => void,
    stream?: AgentStreamSink,
  ): Promise<SubagentResult> {
    const pooled = true; // [Batch B-4] 原 record.mode === "background" 恒真（唯一形态），常量化。
    // [R3 写点 CAS] 派发期捕获回合期望元组（与结算透传同一元组）。
    const turnExpectation: SubagentTurnExpectation = {
      reopenGeneration: record.reopenGeneration ?? 0,
      turn: record.turnIndex ?? 0,
    };
    let acquired = false;
    if (pooled) {
      const acquireFailure = await this.acquirePoolOrFinalize(record, signal, priority);
      if (acquireFailure !== undefined) return acquireFailure;
      acquired = true;
    }

    // worktree 句柄经 executeOptionsToEngineTaskSpec(opts).worktree 直传引擎
    //（AgentCallOpts.worktree 接受 WorktreeHandle——原 runSpawn 显式传参的协议形态）；
    // checkout 路径经 taskSpecWithModel 的 withWorktreeCwd 合流进 cwd → wire ctx.cwd
    // → 引擎子进程 spawn cwd（隔离生效的承载链）。
    // [D3-A4] 窗口键 = record.id：executeAndAwait 的 one-shot 窗口。缺省路径（registry 直取）的合法用途仅限同步只读消费（execute 路由的
    // piEngine probe 输入）——per-window 引擎（pi manifest processModel='per-window'）
    // 经缺省路径只返回 readOnlyEngineProxy，engine.run() 抛 WindowScopeEngineError
    // （D3-A4 实证：canvas reviewer 派发断链）；带键路径 = 窗口实例解析单点
    // get-or-create，probe 与 run 同实例。execute/executeWorkflowAgent 不经本方法
    // （前者回合内解析、后者调用方传入 route.engine），本方法是 executeAndAwait 独占。
    const engine = this.resolveChatEnginePort(record.id);

    let result: SubagentResult;
    // [R3 A10] 引擎回报的本次回合 pending ids（旧引擎无该事实 = undefined → store 回退读盘）。
    let enginePendingBashTaskIds: readonly string[] | undefined;
    try {
      const runCtx: EngineRunContext = {
        subagentId: record.id,
        // [D4] 子代理身份信封（引擎写进任务子进程身份 env；构造单点 = identityEnvelopeOf）
        identity: identityEnvelopeOf(record),
        // [no-ask 孙进程快照] 派发时刻现读（构造即快照；false 不上 wire，孙进程
        // env 缺失 = 谓词 fail-open 不拦截）。
        ...(isNoAskActive() ? { noAsk: true } : {}),
        // [Host Bridge 全量迁移] required 模式：主 pi 通道 READY 且协商 child-bootstrap
        // → 孙 pi 必须 READY 后才发任务 prompt（旧宿主/未协商不置位 = legacy 降级）。
        ...(canCallHostBridge("child-bootstrap") ? { hostBridgeRequired: true } : {}),
        signal,
        ctxModel: identity.resolved.model,
        ...(onEvent !== undefined ? { onEvent } : {}),
        ...(stream !== undefined ? { stream } : {}),
        // [F6] 根 session id 注入（engine_open 归属键权威源；null/空串不上 wire）
        ...(this.mainSessionId !== null && this.mainSessionId !== ""
          ? { mainSessionId: this.mainSessionId }
          : {}),
        // 宿主派发即确定的 session 文件路径（fresh run --session 显式路径）
        ...(record.sessionFile !== undefined ? { sessionFile: record.sessionFile } : {}),
      };
      const { handle, outcome } = await engine.run(
        this.taskSpecWithModel(opts, record.model, record.thinkingLevel),
        runCtx,
      );
      record.engineHandle = {
        sessionRef: handle.data.sessionRef,
      };
      result = this.outcomeToAgentResult(record, outcome);
      enginePendingBashTaskIds = outcome.bashPendingTaskIds;
    } catch (err) {
      // [D3-A4] 失败路径同样收窗口：run 前 reject（含 WindowScopeEngineError 等）时
      // 窗口实例可能已由解析单点 get-or-create 建出，不收即孤儿。
      this.deps.disposeWindowEngine(record.id, "one-shot-failed", "executeAndAwait runAndFinalize failure cleanup");
      // engine.run prepare 期 reject（进程创建前）→ 合成 failed result + 收尾。
      // swallow（不 re-throw）：sync 调用方拿到合成 failed result，避免异常逃逸到
      // tool 层 + 子代理卡 running。（[H1 U6] 旧 chatMode 分支 finalizeChatSpawnFailure
      // 已随 resumeColdTurn/旧 chat 载体退役——回合不经 runAndFinalize，
      // Continuation 回合收尾归 onTurnRejected/onRunSettled。）
      return this.deps.finalizeFailed(record, err);
    } finally {
      this.releaseTurnResources(record, pooled && acquired, stream);
    }

    // v4 B-1: status 恒为 closed。cancelled 折入 closed（closedReason='cancelled'）。
    await this.settleOneShotTurn(record, result, signal?.aborted === true, turnExpectation, enginePendingBashTaskIds);
    // [D3-A4] one-shot 窗口收尾（record.id 键）：executeAndAwait 语义 = 单次执行等
    // 结果、无续聊对端（结果直接返回调用方，不经 chat kick-off）——子代理终态后窗口
    // 引擎无消费方，与 ChatTurns 的「round idle dispose」同款（续聊经窗口解析单点
    // 重建实例）。origin=tool 的子代理不经 finalizeRun（按 run.runId dispose）与
    // ChatTurns（按 record.id dispose 但只辖 chat 域回合）——本方法是该窗口的唯一
    // 配对方。
    this.deps.disposeWindowEngine(record.id, "one-shot-settled", "executeAndAwait runAndFinalize settle cleanup");
    return result;
  }

  /** engine.run taskSpec 装配单一来源（runAndFinalize 与 kickOffChatTurn 共用）：
   *  executeOptions 协议映射 + worktree 隔离合流（withWorktreeCwd）+ model = record
   *  留痕词形（resolved 解析产物，joinEngineModelRef 规范形）覆盖——原 identity.resolved
   *  经 runSpawn --model 兜底的协议等价承载。[F1-17] thinkingLevel 同形携带解析链
   *  最终产物（= 子代理盖章值；§6.2「跨回合档位以解析链为准」的执行通道落地）——
   *  调用参数显式档位优先（候选链最高层语义保持），无解析档位不动原值。 */
  taskSpecWithModel(
    opts: ExecuteOptions,
    model: string | undefined,
    thinkingLevel: string | undefined,
  ): AgentCallOpts {
    return withWorktreeCwd({
      ...executeOptionsToEngineTaskSpec(opts),
      ...(model !== undefined ? { model } : {}),
      ...(opts.thinkingLevel === undefined && thinkingLevel !== undefined ? { thinkingLevel } : {}),
    });
  }

  /**
   * one-shot 回合结束收尾（[U5 / §3.2.2 事件表 settle 行] 终态化退役；[modeless 波1]
   * 消费方只剩 workflow 域 runAndFinalize——chat 域全子代理改经 Continuation 回合结束
   * 簿记）：成功/失败回合 settle（settleTurn——落 idle 等续聊 [two-state-convergence
   * U4/D3]，万物可续 G1）；被 abort 的回合走 cancel 语义（interrupted + 放弃回合标记）。
   * CAS 前置检查失败（cancel/dispose 抢先 settle）静默跳过。[v13.1 D1] closeAfterRound
   * 挂起机制已删——close 在途执行改为忙时拒绝，本路径无收尾回合归档消费。
   */
  async settleOneShotTurn(
    record: SubagentState,
    result: SubagentResult,
    aborted: boolean,
    expectation?: SubagentTurnExpectation,
    pendingBashTaskIds?: readonly string[],
  ): Promise<void> {
    // [H2 W2 / D7 例外族维持现状（§1.4 out-of-scope）] workflow origin 成功 = 立即
    // 终态化（closed/"gc"）；aborted/失败 = closed+cancelled/gc——workflow agent 结果
    // 由脚本返回值承载、无 message 对端，留内存 idle 会绑架 hasRunning / 被误升级
    // 为对话容器 / goal defer 恒挂（设计 D7 连带理由）。自带 CAS
    // 抢锁（承接现状「cancel/dispose 抢先 → 静默跳过」检查语义）。
    // [P1b-1] 直写通道删除：closed/cancelled 终态判定不再在本方法直写——收敛至
    // worker-message-pump 的 settleWorkflowRecord 单点（D7 例外族 CAS + finalize 对
    // 的唯一剩余处）；agent-settled/run-settled 事件流由同文件状态机接线段承载。
    if (record.origin === "workflow") {
      await settleWorkflowRecord(record, result, aborted ? "cancelled" : "gc", {
        finalizeRecord: (r, closedReason) => this.deps.finalizeRecord(record, r, "closed", closedReason),
      });
      return;
    }
    // CAS 前置 + 簿记之间无 await（单线程同步段原子——cancel/dispose 抢先判定可靠）。
    if (record.status !== "running") return;
    if (aborted) {
      // [U5] cancel 语义（abort 到达本收尾 = cancel/dispose 未及处理的竞态补位）：
      // settle interrupted + 放弃回合标记（与 cancelBackground 同构——经 store.settleSession
      // CAS，竞态抢先时静默跳过）。
      record.lastAbandonedTurn = { reopenGeneration: record.reopenGeneration ?? 0, turn: record.turnIndex ?? 0 };
      this.deps.getStore().settleSession(record, "interrupted");
      return;
    }
    // [R3 A10] 调用方传入本次回合 ids 为权威（引擎回报值）；缺省不传 → store 回退读盘。
    const writeGate: SubagentTurnWriteGate = {
      ...(expectation !== undefined ? { expect: expectation } : {}),
      ...(pendingBashTaskIds !== undefined ? { pendingBashTaskIds } : {}),
    };
    let settled = false;
    if (result.success) {
      // [SP-5] one-shot 成功完成 → 落 idle 等待 message 触发升级
      //（[two-state-convergence U4/D3] 翻边后 idle 即 resumable，SP-5 寻址/升级链不查 status）。
      // [U2b] 回合结束记录①-⑪归属 store.settleTurn（`.alive` 跨回合保留；[W4 发射点②]
      // pending 注销已随 store 簿记⑧统一发射；⑩⑪ A-lite stopReason 展示位 +
      // `.state` 落定/binding 快照——正常回合结束后宿主崩溃 revive 水合不归零）。
      settled = this.deps.getStore().settleTurn(record.id, {
        kind: "success",
        content: result.text,
        // [§3.3.3] 引擎停因原值随回合落定落盘（正常收尾派生判据的事实输入）。
        ...turnReceiptCommonFields(result),
      }, writeGate);
    } else {
      // [U5] 失败回合 settle（不终态化——旧一次性销毁退役，失败回合同样可续聊）。
      // [§3.3.3] 失败分类与引擎停因原值随回合落定落盘（判定链事实不再止步于 reason
      // 串——list lastTurn.failure / 通知文案点拼消费方的数据源）。
      settled = this.deps.getStore().settleTurn(record.id, {
        kind: "failed",
        reason: result.error ?? "round failed",
        ...(result.failure !== undefined ? { failure: result.failure } : {}),
        ...turnReceiptCommonFields(result),
      }, writeGate);
    }
    // [R3 MF-3] 未落定（CAS 拒绝 / held 挂起）不发完成通知。
    if (!settled) return;
    // [subagent-observability §3.3.7② one-shot 通道放行] 非 workflow origin 的一次性
    // 成员（executeAndAwait 域——G9 核实的现役调用点 canvas reviewer 等）回合结束后发
    // 回合应答（UC-4：正常回合收单条回合应答；该域无 run，runSettledEffects 的 wf-done 不
    // 适用——构造性不双发）。gate 两步判定与 Continuation 调用点同形（notifyGate
    // 消费方注释登记的「泛化派发主干尾部 one-shot 回注」位）；workflow origin 分支
    // 维持 origin gate 静默（结果由脚本返回值承载，批量工作流成员放行判据缺口另案裁决
    // ——u4 deviations 登记）。
    if (notifyGateAllowsDelivery(record)) {
      this.deps.getNotifyHost().notifyComplete(record);
    }
  }

  /** AgentOutcome → execution SubagentResult 单一映射源（workflow run 域映射；
   *  exitCode null = 被信号杀死的合成终态，error 如实透传）。 */
  outcomeToAgentResult(record: SubagentState, outcome: AgentOutcome): SubagentResult {
    if (outcome.sessionFile !== undefined) {
      record.sessionFile = outcome.sessionFile;
      // [D3a 时机①] 统一入口 writeBindingForRecord 内 acquire 写权声明（U2b）。
      this.writeBindingForRecord(record);
    }
    return {
      text: outcome.content,
      turns: outcome.usage?.turns ?? 0,
      durationMs: outcome.durationMs ?? Date.now() - record.startedAt,
      success: outcome.error === undefined,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      sessionId: outcome.sessionId ?? record.id,
      toolCalls: [],
      ...(outcome.parsedOutput !== undefined ? { parsedOutput: outcome.parsedOutput } : {}),
      // [subagent-observability §3.3.1/§3.3.3/§3.3.10] 收尾边沿事实透传（failure/
      // engineStopReason/retryAttempts/接管三态/usage 快照/观察性事实——单一构造器
      // settlementFactsOf）→ settleOneShotTurn → 回合落定 rec.lastTurn——one-shot
      // 域与 workflow 域同源，判定分类与「正常收尾」派生判据不因执行域丢失。
      ...settlementFactsOf(outcome),
    };
  }


  /** [W3] pi 引擎 port 解析（execute 路由 / runAndFinalize 派发 / ChatTurns 协作回调
   *  三面共用——chat 域经壳装配闭包消费）：registry cli 形态 port，
   *  未注册 = 不可用 stub（engine_not_found，见 pi-host-binding）。
   *  [U2 pi-workflow-run-resource-model] windowKey（workflow 成员派发 = parentRunId）
   *  非 undefined 时经窗口实例解析单点取用（per-window 引擎窗口内 get-or-create、
   *  probe 与 run 同实例、随窗口收尾 dispose）；缺省 = registry 直取（调用方仅同步
   *  只读消费的既有面保形）。 */
  resolveChatEnginePort(windowKey?: string): EnginePort {
    return resolveHostPiEnginePort(() => null, windowKey);
  }

  /**
   * 分层并发配额：depth 越深可用配额越少（下限 1）。fork 深度护栏在池维度的映射，
   * 公式约定以 concurrency-pool.ts 注释为登记处、此处为唯一代码锚点。
   * 注：并发上限已按用户裁决删除（UnlimitedConcurrencyPool.maxConcurrent = Infinity），
   * 本公式恒返 Infinity（保留以维持执行编排 deps 契约）。
   */
  effectiveMaxConcurrentFor(record: SubagentState): number {
    return Math.max(1, this.deps.getPool().maxConcurrent - record.depth);
  }

  /** [U04 提取·装配] 池槽获取：pooled（background）子代理排队 acquire。成功返回 undefined
   *  继续执行；失败返回终态 result 供调用方 early-return（该路径在 try/finally 之前，
   *  不触发回合资源回收——与原控制流逐字节一致）。 */
  async acquirePoolOrFinalize(
    record: SubagentState,
    signal: AbortSignal | undefined,
    priority: number,
  ): Promise<SubagentResult | undefined> {
    try {
      await this.deps.getPool().acquire(priority, this.effectiveMaxConcurrentFor(record), signal);
    } catch (err) {
      // S1: 排队中被 abort（signal.aborted）走 cancelled，与已运行被 abort 一致；
      // 非 abort 的池内故障透传原始 err——改写为 new Error("aborted") 会把池内真实
      // 故障（如池 dispose / 内部异常）误标为 aborted，误导排障方向。
      if (signal?.aborted) return this.deps.finalizeAborted(record);
      return this.deps.finalizeFailed(record, err);
    }
    return undefined;
  }


  /** [U04 提取·回收] 回合资源回收（finally 语义，幂等）：池槽归还（仅 pooled 且 acquire
   *  成功）、streaming widget 清除。 */
  releaseTurnResources(
    _record: SubagentState,
    holdSlot: boolean,
    stream: AgentStreamSink | undefined,
  ): void {
    if (holdSlot) this.deps.getPool().release();
    // 清除 streaming widget（subagent 终态，幂等）
    stream?.dispose();
  }

}


