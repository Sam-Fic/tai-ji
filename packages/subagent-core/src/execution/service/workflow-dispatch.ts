// [H3/R4] WorkflowDispatch 聚合（域 #14 的 H2 workflow 族：executeWorkflowAgent +
// runWorkflowEngineTask + 类外派发 helper 整段）——自 SubagentService 上帝类 strangler
// 抽取的第五个聚合文件（设计 docs/architecture/subagent-service-decomposition.md §2.1 域 #14
// 增项 / impl-plan §2 R4 行「H2 workflow 族整段随族迁入」）。
//
// [G1 超限预授权拆分 / 偏差 D-R4-1] 主 agent 派发预授权：R4 域段体量大（派发估算
// 1200+ 物理行），按内聚边界拆两个文件——本文件（workflow 族独立）+ run-orchestration.
// ts（核心编排）。**实测与派发估算不符**：R0 重排后域段实测 1662 物理行 > 两文件容量
// 上限（2×700），run-orchestration.ts 物理超限不可避免（偏差登记待主 agent 追认；
// 备选方案 = 第三文件再拆 Continuation 协作范围）。两文件零互调零 import（G2 / R1 打样
// 模式 3）：跨文件协作经壳 deps 回调编排（acquirePoolOrFinalize / settleOneShotRound
// / outcomeToAgentResult / releaseRoundResources / resolveChatEnginePort——
// 壳装配闭包指 run-orchestration 实例方法）。
//
// 单一职责：workflow 脚本 agent() 派发链（H2 W2 八步迁移的 service 侧承接）——
// AgentCallOpts 进站映射、引擎路由 + 预检、origin:"workflow" record 注册、journal /
// no-progress 守护 / signal 合流 / spawned-children 治理、D7 成功即终态化。与手动
// subagent 共享的编排原语（池槽 / 终态收尾）经 deps 回调回流 RunOrchestration。
//
// [R1 打样模式——R4 落地]（模式权威定义见 session-baselines.ts 文件头）
// 1. 依赖注入形态：deps 全晚绑定闭包（构造期零求值）——execNesting / streamSink /
//    sessionRootId 等会话基线运行时可变态经壳 getter 现读；modelService 等 #1 留壳
//    共享依赖 getter 现读同一实例。
// 2. 模块常量 SSOT：PRIORITY_BACKGROUND 已 [R6/D-R4-4] 归一常量叶子文件
//    service-constants.ts（原两聚合重复声明消除，改 import 消费）。
// 3. 只搬不改：两方法 + 类外 5 helper 自壳文件迁移，方法体除依赖通道替换
//    （this.X → this.deps.getY()）外逐字节保留（审计 /tmp/r4-move-audit.py）。

import { getLogger } from "../../core/logger.ts";

import { SHARED_POOL_KEY } from "@zhushanwen/subagent-engine-sdk";
import { isNoAskActive } from "@zhushanwen/extension-protocol";
import {
  isAdjudicableTierMiss,
  modelTierTrailLine,
  tierMissHintLine,
  type TierMissFallthrough,
} from "@zhushanwen/extension-protocol/model-tiers";
import { expandTierResolution } from "../assembly/tier-resolution.ts";

import type { AgentResult as WorkflowAgentResult, AgentCallOpts } from "../../shared/agent-call-types.ts";
import { SLUG_MAX_LENGTH } from "../../shared/run-vocabulary.ts";
// [D8 派发期对称校验] pi 引擎模型目录分类裁决（创建期同源消费 model-catalog；
// orchestration → shared 叶子方向，无环）。
import { assertModelInCatalog } from "../../shared/model-catalog.ts";
// [D3 协议版 P6] armed 回执登记投递（runId 键入口；observedEvent 消费点）。value
// import 方向 execution/service → orchestration/pump：pump 的传递闭包（persistence/
// assembly/orchestration 内部）不 import execution/service，无循环。
// [U4 → D15/D6 → D1 Class C 第 3 步] scanRunEvents 直连持久化层（journal 目录解析
// 集群随「目录解析是持久化策略」一并迁 execution/persistence/run-event-journal.ts），
// 供成员复用绑定的 record 读注入点（MemberReusePoolIo 生产装配）——读侧仍单源，
// 写侧单写者纪律（唯一写者 = orchestration/terminal-actions）不变。本 import 即
// D1 拆边 Class C 消掉的那条 execution → orchestration 值边（terminal-actions 侧
// 曾保留同名 re-export 过渡，收尾已删并改直连持久化层）。
import { scanRunJournal } from "../persistence/run-event-journal.ts";
// [U4] 成员复用池（决策 4/9/10 的机制本体）。[D1 拆边 Class C 第 4 步] 池本体自
// orchestration 整体下沉 execution/service（依赖范围核查 = 可下沉：值依赖只有
// core/logger，类型依赖只有 run-events 的 WorkflowRunEvent；无编排状态机语义）——
// 本 import 即 D1 拆边 Class C 消掉的第四条 execution → orchestration 值边；编排侧
// 消费方直连本模块（过渡期同名 re-export façade 收尾已删）。
// 池的 record 读经 io 注入（读侧单源），无环。
import {
  lookupMemberRecordId,
  registerMemberRecord,
  type MemberReusePoolIo,
} from "./member-reuse-pool.ts";
// [U4] 续写回合 resume 锚点构造单点（chat Continuation 与 workflow 成员续写共用；
// assembly 叶子方向，既有 import 先例）。
import { resumeAnchorOf } from "../assembly/conversation-continuation.ts";
import { mapToWorkflowAgentResult } from "../assembly/agent-result-mapper.ts";
import { updateFromEvent } from "../persistence/execution-record.ts";
import { assertTaskShapeSupported } from "../engine/common/capability-gate.ts";
import { wireEventJournal } from "../engine/common/event-journal-wiring.ts";
import type { ExecutionNestingContext } from "../engine/common/nesting-guard.ts";
import { identityEnvelopeOf } from "../engine/port.ts";
import type { EnginePort, EngineRunContext } from "../engine/port.ts";
import { DEFAULT_ENGINE_ID } from "../engine/registry.ts";
import {
  type EngineRouteResult,
  resolveWorkflowWindowEnginePort,
  routeEngineForHost,
} from "../engine/routing.ts";
import { resolveEngineModelWithTranslation } from "../engine/model-ref-translation.ts";
import type { AgentOutcome } from "../engine/types.ts";
import type { SubagentModelSource } from "../domain/record-model.ts";
import type { ModelConfigService } from "../assembly/model-config-service.ts";
// [engine-provider-unification D6] engineDefaults 派发时点直读（u5 readEngineDefaults
// ——与 run-orchestration.resolveIdentityForRoute 同源同层序；routeWorkflowEngine 的
// globalDefaultEngine 路由输入只定引擎，模型偏好层在本文件 identity 解析点透传）。
import { readEngineDefaults } from "../assembly/config.ts";
import type { AgentConfig, ModelInfo } from "../assembly/model-resolver.ts";
import type { NotifyHost } from "../notify/notify-host.ts";
// [R3] ResolvedIdentity 接口本体在 record-access.ts（生产者 resolveIdentity 所属聚合），
// 本聚合单向 type import（D-R3-2 同款非环形态）。
import type { ResolvedIdentity } from "./record-access.ts";
import { createBackgroundStream, type StreamSink } from "../assembly/stream-sink.ts";
import type { UiRequestObservability } from "../ui/ui-request-observability.ts";
import { DEFAULT_AGENT_NAME } from "../domain/record-model.ts";
import type { ExecutionMode } from "../domain/record-types.ts";
import type { SubagentSessionResult, SubagentSession } from "../domain/record-model.ts";
import { type AgentEvent, type ExecuteOptions } from "../assembly/types.ts";
// [R6/D-R4-4] 跨两聚合消费的值语义纯量归一常量叶子文件（聚合→支撑文件方向合法）。
import { PRIORITY_BACKGROUND } from "./service-constants.ts";
import type { AgentStreamSink } from "../../shared/agent-stream.ts";
// [subagent-model-switch §6.6] 用户覆盖记录（意图载体形状，domain 叶子类型）+
// 解析产物词形拼接（record.model 盖章词形与解析产物同源单点）。
import type { ModelOverride } from "../domain/record-model.ts";
import { joinEngineModelRef } from "../engine/model-validation.ts";

const logger = getLogger("subagents");

/**
 * [U4 pi-workflow-run-resource-model 决策 7] 成员 revive 通道的三分结果（命中路径
 * 的「按 subagentId 取 record + revive 持久化」通道产物，WorkflowDispatchDeps.
 * reviveMemberRecord 的返回判别联合）：
 * - revived：已结束（idle）成员翻回 running 完成并持久化（register + transition
 *   entry 上报；冷重建链内部含翻边与持久化）——调用方直入续写回合；
 * - inFlight：成员原生 running（同名并行派发）——续写回合拒绝（run 内名唯一是 zcode
 *   对齐语义，同 record 并发第二写者 = session 文件双写，fail-fast）；
 * - missing：内存与磁盘均不可达（池命中但 record 消失）——调用方按未命中降级新建。
 */
export type MemberReviveOutcome =
  | { readonly kind: "revived"; readonly record: SubagentSession }
  | { readonly kind: "inFlight"; readonly record: SubagentSession }
  | { readonly kind: "missing" };

/**
 * [R1 打样模式 1] 聚合协作 deps——**全部晚绑定闭包，构造期零求值**。
 *
 * 窄结构类型只声明聚合真实消费的通道（不整实例注入）。四类成员：
 * - 断言侧（assertReady）：入口就绪门（本体在 SessionBaselines）。
 * - 会话基线 getter（getExecNesting / getStreamSink / getUiObservability /
 *   getSessionRootId / getPi 通道外的 NotifyHost 派生视图）：initSession 注入的运行时可变
 *   态现读。
 * - R3 聚合显式接口（resolveIdentity / resolveIdentityForEngine / createRegisteredRecord）
 *   与 #1 留壳共享依赖（getModelService / getNotifyHost）。
 * - 同域跨文件协作回调（经壳编排指 run-orchestration 实例方法，零 import）：
 *   resolveChatEnginePort / acquirePoolOrFinalize / outcomeToAgentResult /
 *   settleOneShotRound / releaseRoundResources；finalizeFailed 指 RecordLifecycle。
 */
export interface WorkflowDispatchDeps {
  /** [D4 下沉] assertReady 断言（本体在 SessionBaselines，壳转发）。 */
  readonly assertReady: () => void;
  /** 嵌套身份基线（BC-12 嵌套护栏深度检查；SessionBaselines 现读）。 */
  readonly getExecNesting: () => ExecutionNestingContext;
  /** ModelConfigService（agentConfig 宽松读取侧读取 + 引擎路由全局缺省）。 */
  readonly getModelService: () => ModelConfigService;
  /** pi 引擎 port 解析（RunOrchestration 组内方法，经壳编排回调）。windowKey =
   *  派发窗口键（workflow 域 = parentRunId）——per-window 引擎经窗口实例解析单点
   *  取用（probe 与 run 同实例），无键 = registry 直取（仅同步只读消费）。 */
  readonly resolveChatEnginePort: (windowKey?: string) => EnginePort;
  /** [R3 RecordAccess 显式接口] pi 链三层身份解析。 */
  readonly resolveIdentity: (opts: ExecuteOptions) => Promise<ResolvedIdentity>;
  /** [R3 RecordAccess 显式接口] 非 pi 引擎的 identity 解析（含 validateModelForEngine）。 */
  readonly resolveIdentityForEngine: (
    engine: EnginePort,
    engineModel: string | undefined,
    agent: string,
    agentConfig: AgentConfig | undefined,
    opts: ExecuteOptions,
  ) => ResolvedIdentity;
  /** [R3 RecordAccess 显式接口] 按 mode 创建 record 并注册（含 workflow originFields
   *  ——[W0 / D1] originFields 可携带 stepIndex，record 写点的唯一通道）。
   *  [U5] 返回 promise（首帧落盘完成才算创建；失败响亮抛出）。 */
  readonly createRegisteredRecord: (
    identity: ResolvedIdentity,
    opts: ExecuteOptions,
    mode: ExecutionMode,
    originFields?: { origin: "workflow"; parentRunId: string; stepIndex?: number },
    groupId?: string,
  ) => Promise<SubagentSession>;
  /**
   * [workflow2 resume 前置核实] 断点成员活态事实读取（记录域唯一事实源）：按 recordId
   * 读内存执行态。findRunningMembers 据此判「仍在收敛」——只判内存（getMutable），
   * 磁盘 stale-running 交派发链冷查的异进程探针裁决，本查询不越权猜测。
   */
  readonly peekMemberMemory: (recordId: string) => SubagentSession | undefined;
  /** NotifyHost（record 级 pending:register 注销侧）。 */
  readonly getNotifyHost: () => NotifyHost;
  /** UI streaming sink（内构 background stream 的 widget 通道；SessionBaselines 现读）。 */
  readonly getStreamSink: () => StreamSink | null;
  /** UI observability（stream 通道形态判据 getMode；SessionBaselines 现读）。 */
  readonly getUiObservability: () => UiRequestObservability;
  /** 根 session id（engine_open 归属键权威源；SessionBaselines 现读）。 */
  readonly getSessionRootId: () => string | null;
  /** [RunOrchestration 协作回调] 池槽获取（失败路径含 S1 cancelled 终态收尾）。 */
  readonly acquirePoolOrFinalize: (
    record: SubagentSession,
    signal: AbortSignal | undefined,
    priority: number,
  ) => Promise<SubagentSessionResult | undefined>;
  /** [RunOrchestration 协作回调] AgentOutcome → execution SubagentSessionResult 单一映射源。 */
  readonly outcomeToAgentResult: (record: SubagentSession, outcome: AgentOutcome) => SubagentSessionResult;
  /** [RunOrchestration 协作回调] one-shot 终态收尾（顶部 D7 origin==="workflow"
   *  CAS 抢锁分支 = 成功即终态化 closed/gc）。 */
  readonly settleOneShotRound: (record: SubagentSession, result: SubagentSessionResult, aborted: boolean) => Promise<void>;
  /** [R3 RecordLifecycle 显式接口] run 创建期异常收尾（catch swallow 分支）。 */
  readonly finalizeFailed: (record: SubagentSession, err: unknown) => Promise<SubagentSessionResult>;
  /** [RunOrchestration 协作回调] 回合资源回收（finally 语义，幂等）。 */
  readonly releaseRoundResources: (
    record: SubagentSession,
    holdSlot: boolean,
    stream: AgentStreamSink | undefined,
  ) => void;
  /**
   * [U4 pi-workflow-run-resource-model 决策 7/10] 成员 revive 通道（命中路径的
   * 「按 subagentId 取 record + revive 持久化」；壳 subagent-service 装配本体
   * reviveWorkflowMemberRecord）：内存 getMutable → 冷查重建链（chat message 冷
   * 复活同源），idle → running 翻边 + 终态遗留位清除 + register/entry 上报持久化。
   * 三分结果见 {@link MemberReviveOutcome}。
   */
  readonly reviveMemberRecord: (subagentId: string) => MemberReviveOutcome;
  /**
   * [subagent-model-switch §6.6②] workflow 域用户覆盖记录读取（键 = parentRunId，
   * 覆盖作用域 = 一个 run 的剩余执行）。生产装配 = ModelConfigService.getModelOverride
   * （内存表 + 同步重建闭包单点）。
   */
  readonly getModelOverride: (key: string) => ModelOverride | undefined;
  /**
   * [C-P8 成员派发锚定] 按 runId 取 run 归属会话 id（run.created 首帧 rootSessionId，
   * 持久化权威字段；装配 = persistence/run-event-journal 的 wf2RunRootSessionId）。
   * 档位展开解析键用：run 在途期间进程切会话（standalone pi /new|/resume 可达）后，
   * 无 sid 直调会解析到新会话的表（快照 Map 与现读都按 sid 分键）——显式传归属 sid
   * 锁定解析回 run 所属会话（applyDispatchOverride 同径：runId 键经 deps 取 run 侧
   * 事实）。undefined = 归属不可知（非 wf2 runId / journal 不可达），调用方回落无
   * sid 形态（既有行为）。
   */
  readonly getRunRootSessionId: (runId: string) => Promise<string | undefined>;
  /**
   * [subagent-model-switch §6.2 读取规则 / §7.4] workflow 域覆盖的 miss 重建通道
   * （主 agent 重启后首次派发：内存表 miss → run 事件流折叠产物，latestModelOverride
   * 单点——U4a journal 覆盖事件的派发侧消费方；resume 不带参数也吃持久化覆盖的
   * 管线终点）。命中后由装配方回填内存表（回填与折叠同点完成，后续派发内存命中
   * 不再读 journal）。异步 = 折叠需读 run 事件流文件。
   */
  readonly rebuildRunOverride: (runId: string) => Promise<ModelOverride | undefined>;
}

/**
 * 域 #14 workflow 族聚合：workflow 脚本 agent() 派发链（R4 自 SubagentService 抽取）。
 * 壳（subagent-service.ts）经 executeWorkflowAgent 单行转发透传，对外签名零变化。
 */
export class WorkflowDispatch {
  private readonly deps: WorkflowDispatchDeps;

  /**
   * [U4 → D6 → D1 Class C] 成员复用绑定的 record 读注入点（本聚合单点装配；scan 经
   * persistence/run-event-journal 的 scanRunEvents 同源解析，不自建 journal 实例）。
   * append 通道随 [D6] 绑定消解删除——绑定随 agent-started 帧写入（pump
   * dispatchAgentCall 链），登记收尾只改内存（member-reuse-pool.registerMemberRecord）。
   */
  private readonly memberReusePoolIo: MemberReusePoolIo = {
    scanEvents: async (runId) => {
      // 按 runId 形态分流（wf2 读 workflow2 journal；旧 runId 保持原 scanRunEvents 语义）。
      const scan = await scanRunJournal(runId);
      return scan.events;
    },
  };

  constructor(deps: WorkflowDispatchDeps) {
    this.deps = deps;
  }

  // [R4 等价形态复刻] sessionRootId 经 getter 转发 deps（属性访问形态保留——TS 对
  // getter 可做 null 收窄，runCtx 条件 spread 的类型推导与壳内原形态一致；函数调用
  // 形态 this.deps.getSessionRootId() 不参与收窄）。
  private get sessionRootId(): string | null {
    return this.deps.getSessionRootId();
  }

  /**
   * [H2 W2] workflow 域统一派发入口（设计 subagent-workflow-record-unification
   * §3.5 / G1 等同语义）：workflow 脚本 agent() 经 pump 薄转调进此（W3 接线；本
   * 单元入口就位，测试直接调用），与手动 subagent 同一 service 编排——共享池
   * （DefaultConcurrencyPool）、record 注册进 store（origin:"workflow" +
   * parentRunId）、journal / no-progress 守护 / spawned-children 治理、终态收尾
   * （D7 成功即终态化）。编排接管自 SAR.run 八步迁移（W4 已掏空 SAR.run 为纯转调
   * ffbe595c5，
   * ctxModel 孪生检查按清单放弃——resolveIdentity 已有 model 解析，禁止双轨）。
   *
   * 顺序红线（D3）：路由/预检/model 校验**先于**池 acquire——失败零池占用；路由
   * 失败/预检命中/嵌套超限同步抛错回脚本且不产生孤儿 record（与 executeViaEngine
   * 「全部同步拒绝发生在 record 创建前」同一不变量）。
   *
   * 错误规格（§3.4）：池排队被 abort → run 域 cancelled 收尾（acquirePoolOrFinalize
   * 同款 S1 分支）；record 创建失败 → 同步抛错；引擎死亡 → catch 合成 failed result
   * 回脚本（swallow 语义，脚本观察到失败结果非异常）+ record 由失败路径立即终态化
   * （adopt 豁免——workflow record 无脚本可回，纳管等待无意义）。
   */
  async executeWorkflowAgent(
    opts: AgentCallOpts,
    parentRunId: string,
    signal?: AbortSignal,
    onEvent?: (event: AgentEvent) => void,
    stream?: AgentStreamSink,
    stepIndex?: number,
    inheritThinkingLevel?: string,
  ): Promise<WorkflowAgentResult> {
    this.deps.assertReady();
    // prompt 卫生 fail-fast（2026-11-25 dev-merge-gates 事故加固层）：空/纯空白 task
    // = 脚本侧构造 bug（壳层 ask 类型标签判别失误、模板漏插值等），派发即空转一回合再
    // 失败——与路由/预检同层同步拒绝（D3 顺序红线：失败零池占用、零孤儿 record）。
    // 注：壳层拼 persona 前缀后的畸形 prompt（如整条只剩 "string"）不在本判据内
    // （非空），那类由壳自身类型标签形态校验拦截（workflow pi 壳 wfAgent.ask）。
    if (isDegeneratePrompt(opts.prompt)) {
      throw new Error(
        `workflow agent dispatch rejected: empty prompt (agent=${agentLabelOf(opts)})`,
      );
    }
    const execOpts = workflowCallToExecuteOptions(opts);

    // ── 八步迁移 ①②③：路由 → 预检 → identity（含非 pi 引擎 model 校验）──
    // 全部先于 record 创建与池 acquire（D3 失败零池占用）。agentConfig 取宽松读取侧
    //（getAgentConfig——路由输入只要 frontmatter engine；显式 ref 解析失败的报错归
    // identity 阶段的 getRequiredAgentConfig，不在路由层重复）。
    const agentConfig = opts.agent ? this.deps.getModelService().getAgentConfig(opts.agent) : undefined;
    const route = await this.routeWorkflowEngine(opts, agentConfig, parentRunId);
    // ② 预检（capability-gate 单点；AgentCallOpts 直传——TaskShapeForGate 是结构子集）
    assertTaskShapeSupported(route.engineId, route.engine.capabilities(), opts);
    // ③ 引擎感知 model 校验（非 pi = validateModelForEngine；pi = D8 派发期对称
    // 校验，详见 resolveWorkflowIdentity）+ identity 解析 +
    // record 引擎留痕盖章（详见 stampWorkflowEngineTrace）。
    // [subagent-model-switch §7.4 派发侧覆写] 用户覆盖在 resolveWorkflowIdentity
    // 之前覆写调用参数 model（详见 applyDispatchOverride）。
    await this.applyDispatchOverride(parentRunId, opts, execOpts);
    const identity = await this.resolveWorkflowIdentity(route, opts, execOpts, agentConfig, parentRunId, inheritThinkingLevel);
    this.stampWorkflowEngineTrace(route, execOpts);

    // ── [U4 pi-workflow-run-resource-model 决策 10] 成员复用入口分岔（record 创建
    //    前——上方路由/预检/identity 的同步拒绝序列原样先行，D3 顺序红线保持）。
    //    复用键 name = opts.description ?? opts.agent（与 pump dispatchAgentCall 的
    //    agentName 同口径，决策 4）；双缺省 = 无身份键，不进复用（每次调用各建成员，
    //    防无名调用塌缩共享同一身份）。命中 → 既有成员 revive 拉起 + Continuation
    //    续写回合（编排层内部直调，不经外部 message 通道——域边界约束 C-ext-28）；
    //    未命中 → 现状新建路径 + 登记。
    const memberName = opts.description ?? opts.agent;
    if (memberName !== undefined) {
      const revivedResult = await this.tryReviveWorkflowMember(
        parentRunId,
        memberName,
        opts,
        identity,
        route,
        signal,
        onEvent,
        stream,
      );
      if (revivedResult !== undefined) return revivedResult;
    }

    // ── record 注册（origin:"workflow" + parentRunId + stepIndex；record 级
    //    pending:register 照旧——与既有派发路径同款）。[U5] await 首帧落盘：写失败
    //    = 本方法 reject——record 未入内存索引、pending 未登记、成员未登记、零 spawn。
    const record = await this.deps.createRegisteredRecord(identity, execOpts, "background", {
      origin: "workflow",
      parentRunId,
      stepIndex,
    });
    this.deps.getNotifyHost().emitPendingRegister(record.id, record.agent, parentRunId);
    // [U4 决策 9] 登记（每个 name 仅首次派发时一次；续聊 revive 复用同一映射不发新
    // 事件）。写入序红线在池内：先 append 登记事件、后改内存池；append 失败 fail-fast
    //（不留无 journal 证据的内存孤项）。
    if (memberName !== undefined) {
      await registerMemberRecord(parentRunId, memberName, record.id, this.memberReusePoolIo);
    }

    const effectiveSignal = signal ?? record.controller?.signal;
    return this.runWorkflowEngineTask(record, opts, identity, route.engine, effectiveSignal, onEvent, stream);
  }

  /**
   * [executeWorkflowAgent 阶段拆分] 派发侧覆盖覆写（[subagent-model-switch §7.4 /
   * §6.6 决策六②]）：用户覆盖在场 → 覆写调用参数 model（覆盖存在时，调用参数中的
   * 显式 model 也被覆盖——用户覆盖赢，§2 目标 3）。覆写发生在 resolveWorkflowIdentity
   * 之前：pi 路径的 paramOverride 与非 pi 路径的 engineModel 两个解析输入源同点
   * 生效，D8 派发期目录校验校验的也是覆盖值。thinkingLevel 在本点不覆写调用参数
   * ——档位由解析链现役候选链裁决（调用参数显式档位 > 覆盖记录档位 > frontmatter，
   * §6.2 记录形态），裁决产物（含档位）在 runWorkflowEngineTask 的 taskSpec 组装点
   * 进执行通道。内存 miss（主 agent 重启后首次派发）经 rebuildRunOverride 从 run
   * 事件流折叠重建（含内存回填）。原位 mutate opts / execOpts。
   */
  private async applyDispatchOverride(
    parentRunId: string,
    opts: AgentCallOpts,
    execOpts: ExecuteOptions,
  ): Promise<void> {
    const dispatchOverride =
      this.deps.getModelOverride(parentRunId) ?? (await this.deps.rebuildRunOverride(parentRunId));
    if (dispatchOverride === undefined) return;
    const overrideRef = `${dispatchOverride.ref.provider}/${dispatchOverride.ref.modelId}`;
    opts.model = overrideRef;
    execOpts.model = overrideRef;
  }

  /**
   * [executeWorkflowAgent 阶段拆分] 成员复用入口分岔（[U4 pi-workflow-run-resource-
   * model 决策 10]）：命中 revive → 续写回合结果；inFlight → fail-fast 抛错；missing
   * / 未命中 → 返回 undefined，调用方走新建路径。调用前提 = 路由/预检/identity 的
   * 同步拒绝序列已在调用方先行完成（D3 顺序红线不受本拆分影响）。
   */
  /**
   * [workflow2 resume 前置核实] 断点成员收敛事实查询：按成员绑定池找 record，再以
   * **内存存活态**判「仍在收敛」——本进程持有的 running record 恒在内存（archive
   * 才移出），磁盘 stale-running（崩溃/异进程残留）交派发链冷查的异进程探针裁决，
   * 本查询不越权猜测（判了就会把可重生的断点永久锁死）。返回仍在收敛的名字子集；
   * 引擎据此 fail-fast 拒 resume（零计时，成员收敛后重发 resume 即可）。
   */
  async findRunningMembers(parentRunId: string, names: readonly string[]): Promise<string[]> {
    const running: string[] = [];
    for (const name of names) {
      const recordId = await lookupMemberRecordId(parentRunId, name, this.memberReusePoolIo);
      if (recordId === undefined) continue;
      const memory = this.deps.peekMemberMemory(recordId);
      if (memory !== undefined && memory.executionPhase === "running") running.push(name);
    }
    return running;
  }

  private async tryReviveWorkflowMember(
    parentRunId: string,
    memberName: string,
    opts: AgentCallOpts,
    identity: ResolvedIdentity,
    route: EngineRouteResult,
    signal: AbortSignal | undefined,
    onEvent?: (event: AgentEvent) => void,
    stream?: AgentStreamSink,
  ): Promise<WorkflowAgentResult | undefined> {
    const memberRecordId = await lookupMemberRecordId(parentRunId, memberName, this.memberReusePoolIo);
    if (memberRecordId === undefined) return undefined;
    const revived = this.deps.reviveMemberRecord(memberRecordId);
    if (revived.kind === "revived") {
      // [subagent-model-switch §6.6 复活重新盖章] 重派视作新一回合启动：复活命中
      // 后、引擎调用前，以最新解析产物（identity——派发侧覆写已把覆盖写进
      // 解析输入，含第 0 层短路语义）重新盖章 model / thinkingLevel。不变量 1
      // 的例外边界（重派 = 新一回合启动的盖章动作）；切换操作本身仍永不改写
      // record.model（不变量 5 不受影响）。interrupted 后 resume 的重派步骤恰是
      // 复活路径高发区——旧盖章值在此被最新解析产物替换，spawn argv 与盖章一致。
      restampRecordModel(revived.record, identity.resolved);
      // [复活登记] 同名成员复用 = 同一 record 重新进入运行态：pending 注册必须补发
      //（reviveEpoch 申报，差集按世代抵消重新计入；collectRootId 取 record 自带的
      // parentRunId，归并口径与首登一致）。发射缝 = 本汇合点（内存翻活与冷查重建
      // 两形态在此收敛，单发射点防双发）；配对注销 = 成员回合终局（settleWorkflowRecord
      // → finalizeRecord 的 emitUnregister）。经 NotifyHost 语义级方法装配载荷
      //（collectRootId 归并约定单点）。
      this.deps.getNotifyHost().emitPendingReviveRegister(revived.record);
      const effectiveSignal = signal ?? revived.record.controller?.signal;
      return this.runWorkflowEngineTask(
        revived.record,
        opts,
        identity,
        route.engine,
        effectiveSignal,
        onEvent,
        stream,
        { recordId: revived.record.id, resume: resumeAnchorOf(revived.record) },
      );
    }
    if (revived.kind === "inFlight") {
      // run 内名唯一（zcode 对齐语义）——同名成员上一代尚未释放前不能开新写者（同一
      // session 文件双写），fail-fast 拒绝（脚本观察到本 call 失败，已飞成员不受影响）。
      // 两种真实成因都写进文案：脚本并行同名调用，或 resume 重派断点步时上一代成员
      // 仍在收敛（正常 resume 流程已在写盘前核实释放，走到这里的多是核实与派发之间
      // 的窄窗）——恢复动作按成因二选一，不再误导为单一「两个 agent() 在飞」。
      throw new Error(
        `workflow member "${memberName}" (record ${memberRecordId}) is still running — a member with the same name must release before a new generation starts (zcode-aligned name uniqueness). ` +
        `If this call is a parallel same-name dispatch, await the in-flight call or use a distinct name (e.g. \`${memberName}-2\`); ` +
        `if it is a resume redispatch of an interrupted step, the previous generation member is still converging: re-issue the resume after it settles.`,
      );
    }
    // missing：池命中但 record 不可达（磁盘被清等实施外损耗）——按未命中降级
    // 新建 + warn 留痕（决策 9「fold 后仍缺项 → 未命中新建 + warn」的落点；
    // 登记的换绑 warn 与本 warn 共同留痕）。
    logger.warn(
      `[subagents] member reuse pool hit for run ${parentRunId} (name "${memberName}" → ` +
      `record ${memberRecordId}) but the record is not recoverable — dispatching a new ` +
      `member instead (conversation history of the old record is lost).`,
    );
    return undefined;
  }

  /** [executeWorkflowAgent 阶段拆分] 八步迁移①：引擎路由（D2 单路——统一经
   *  routeEngineForHost：三层输入 + probe 检查 + pi 同步短路）+ Promise 决议。
   *
   *  [U2 pi-workflow-run-resource-model] probe 通道窗口实例改道：probe 与
   *  getEngineFn 注入同一来源（resolveWorkflowWindowEnginePort，parentRunId = 本 run
   *  的派发窗口键）——per-window 引擎窗口内首触创建登记、后续复用，probe 调用对
   *  其零 registry 触达（getEngine 惰性单例是薄壳跨窗口常驻的根源）；shared-service
   *  引擎透传 registry（现状保形）。probe 与取用必须同实例（probeCache 在实例上，
   *  分叉 = probe 探窗口实例、run 走 registry 单例——窗口收尾 dispose 掉探过的
   *  实例而真正服务 run 的单例反而常驻）。 */
  private async routeWorkflowEngine(
    opts: AgentCallOpts,
    agentConfig: AgentConfig | undefined,
    parentRunId: string,
  ): Promise<EngineRouteResult> {
    const modelService = this.deps.getModelService();
    modelService.assertGlobalConfigReadable();
    const routed = routeEngineForHost({
      routing: {
        callEngine: opts.engine,
        agentEngine: agentConfig?.engine,
        globalDefaultEngine: modelService.getGlobalConfig().defaultEngine,
      },
      // [DC-12] probe 携带 service 层权威根（与 runCtx.sessionRootId 同源）：probe
      // 与 run 命中同一 (socket, root) 共享连接，消「temp 根连接 + rebind」双 spawn。
      probe: (engineId) => resolveWorkflowWindowEnginePort(parentRunId, engineId).probe(
        this.sessionRootId !== null && this.sessionRootId !== ""
          ? { rootSessionId: this.sessionRootId }
          : undefined,
      ),
      // [U2 pi-workflow-run-resource-model] pi 同步短路位的 piEngine 注入同样携带
      // parentRunId 窗口键：pi 请求经 routeEngineForHost 短路返回本 port，是成员任务
      // engine.run 的实际执行体——无窗口键会拿到 registry 只读代理，per-window 引擎
      // 首 run 即 WindowScopeEngineError 拒答（2026-09-27 batch-s4 真机首跑实锤）。
      // 携带后与 probe/getEngineFn 同一窗口实例（probe 与 run 同实例，收尾 dispose
      // 同窗），shared-service 引擎透传 registry 保形。
      piEngine: this.deps.resolveChatEnginePort(parentRunId),
      // [U2] probe 通过后的取用与 fallback 兜底取用（routing.ts:451 注入位）同口径
      // 改道——两通道解析同一窗口实例。
      getEngineFn: (engineId) => resolveWorkflowWindowEnginePort(parentRunId, engineId),
    });
    return routed instanceof Promise ? await routed : routed;
  }

  /** [executeWorkflowAgent 阶段拆分] 八步迁移③：引擎感知的 model 校验 + identity 解析。
   *
   * 非 pi 引擎：经 resolveIdentityForEngine 内的 validateModelForEngine（与 chat 域
   * executeViaEngine 同一入口同一文案；model 源 = 显式 opts.model > agent frontmatter
   * ——u-h2 D2-1③ 同款）。model 源非空时同步覆写 execOpts.model（record 留痕 +
   * taskSpec 直传一致）。
   * [engine-provider-unification D6] 非 pi 解析式扩为四层（与 run-orchestration
   * .resolveIdentityForRoute 同层序）：task 显式 > agent frontmatter > settings 用户
   * 偏好（engineDefaults[engineId]，派发时点直读磁盘）> 引擎缺省。偏好补缺值经本
   * 方法尾部的 execOpts.model 覆写与显式指定同形留痕；?? 链惰性求值——前两层任一
   * 在场时不触盘。
   *
   * [D8 派发期对称校验] pi 引擎：对称补齐目录校验——脚本内 agent({model}) 字面量与
   * agent ref 的 frontmatter model 创建期不可静态可得（JS 动态求值），在此 identity
   * 解析处（路由后、record 创建/池 acquire 前）经模型目录分类裁决：查无 → 同步抛错
   * 附可用清单与漂移分类修复指引，该 ask 派发前失败（烧 token 上限 = run 创建开销 +
   * 已完成 ask）。引擎感知在该点天然成立（isPiRoute 分流）；zcode 引擎 run 走
   * validateModelForEngine 域（builtin:* 套餐族模型空间单独立设计），跳过目录校验
   * 不误拒。identity 解析内部 resolveModel → assertCanonicalModelRef 仍是解析权威
   * （孪生检查等全量裁决在彼执行，本层只补分类化前置拒单）。
   * 范围限定（用户裁决 2026-09-21）：仅 pi 引擎（pi 路由不插偏好层——pi 链自有三层
   * 解析，D6 不采用段；下方 declaredModel 只看两层显式声明，与偏好层无关）。 */
  /**
   * [resolveWorkflowIdentity 拆分] 引擎感知 model 解析 + 来源标注判定：pi 路由不进
   * 翻译 helper（modelSource 三层：task 显式 ? explicit : agent frontmatter ?
   * frontmatter : default——S-2，与 run-orchestration.resolveIdentityForRoute 同构）；
   * 非 pi 经 resolveEngineModelWithTranslation 四层解析（?? 链惰性求值——前两层任一
   * 在场时不触盘读偏好），modelSource = resolvedModel?.source ?? "default"。
   * [listModels 异步面 2026-10-25] async：偏好层成员校验可能发协议 listModels 帧
   * （dynamic 引擎活清单 RPC；显式/frontmatter 层与 pi 路由不触清单）。
   */
  private async resolveWorkflowModel(
    route: EngineRouteResult,
    opts: AgentCallOpts,
    agentConfig: AgentConfig | undefined,
  ) {
    const isPiRoute = route.engineId === DEFAULT_ENGINE_ID;
    // [engine-ref-translation D2] 翻译编排与 chat 域同语义同实现（共享 helper
    // resolveEngineModelWithTranslation——显式层翻译失败抛错；偏好层翻译后不在引擎
    // 清单跳过走引擎缺省 + warn，两层失败语义分立见模块头）。?? 链惰性求值保形：
    // 前两层任一在场时不触盘读偏好。pi 路由不进 helper（偏好层不插层 + 无翻译面）。
    // [subagent-detail-model-info] 来源标注与解析同点判定：pi 路由 = task 显式 ?
    // (agent frontmatter ? frontmatter : default)（S-2：pi 链自解析虽不经 taiji 侧
    // helper，但 agent .md 声明的模型同样被 pi 链消费，标注须与事实同构；偏好层
    // 不适用——pi 路由不插 taiji 级偏好，D6 不采用段）。
    const resolvedModel = isPiRoute
      ? undefined
      : await resolveEngineModelWithTranslation(
        route,
        opts.model,
        agentConfig?.model,
        () => readEngineDefaults(this.deps.getModelService().getAgentDir())[route.engineId],
        (message) => logger.warn(message),
        "workflow-dispatch",
      );
    const modelSource: SubagentModelSource = isPiRoute
      ? (opts.model !== undefined
        ? "explicit"
        : (agentConfig?.model !== undefined ? "frontmatter" : "default"))
      : (resolvedModel?.source ?? "default");
    return { engineModel: resolvedModel?.engineModel, modelSource };
  }

  private async resolveWorkflowIdentity(
    route: EngineRouteResult,
    opts: AgentCallOpts,
    execOpts: ExecuteOptions,
    agentConfig: AgentConfig | undefined,
    parentRunId: string,
    inheritThinkingLevel?: string,
  ): Promise<ResolvedIdentity> {
    const isPiRoute = route.engineId === DEFAULT_ENGINE_ID;
    // [C-P1 溯源行] 档位命中留痕（成员级入口）：展开成功后的串在下游门（目录断言 /
    // identity 解析）失败时前置 `tier "<id>" → "<configured model>"`（与壳路径同构，
    // 格式单源 modelTierTrailLine）；透传态无 trail。未命中透传态（miss，pi 路由专属）
    // 在下游 catalog 否决时前置档位语境行（tierMissHintLine——档位清单 + 恢复动作，
    // 既有 Did-you-mean / 跨引擎候选不被档位门截断），见方法尾 catch。
    const { trail: tierTrail, miss: tierMiss } = await this.expandCallTierRef(route, opts, execOpts, parentRunId);
    try {
      if (opts.thinkingLevel === undefined && inheritThinkingLevel !== undefined) {
        opts.thinkingLevel = inheritThinkingLevel;
        execOpts.thinkingLevel = inheritThinkingLevel;
      }
      // [listModels 异步面] await：偏好层成员校验可能发协议 listModels 帧（见
      // resolveWorkflowModel 注释）。
      const { engineModel, modelSource } = await this.resolveWorkflowModel(route, opts, agentConfig);
      // [subagent-detail-model-info] execOpts 盖章 modelSource——createRegisteredRecord
      // 经 opts 读取落 record（与下方 engineModel 覆写同形留痕）。
      execOpts.modelSource = modelSource;
      if (isPiRoute) {
        // [D8 派发期对称校验] 目录断言在档位展开之后（「展开值入引擎」口径）：档位名
        // （无 "/"）不在模型目录，先展开再断言——不展开即被本断言拒绝（A5/A6）。
        const declaredModel = opts.model ?? agentConfig?.model;
        if (declaredModel !== undefined) {
          const modelService = this.deps.getModelService();
          assertModelInCatalog(declaredModel, modelService.getModelRegistry(), {
            source: "workflow agent call",
            scopedAllowList: modelService.getScopedModels(),
          });
        }
      }
      const identity = isPiRoute
        ? await this.deps.resolveIdentity(execOpts)
        : this.deps.resolveIdentityForEngine(
          route.engine,
          engineModel,
          execOpts.agent ?? DEFAULT_AGENT_NAME,
          agentConfig,
          execOpts,
        );
      if (!isPiRoute && engineModel !== undefined) execOpts.model = engineModel;
      return identity;
    } catch (err) {
      // 命中态前置溯源行（C-P1）；未命中透传态前置档位语境行（api.md 错误回执表
      // 第 5 行，两态互斥）；透传/无档位语义原样重抛。
      const reason = err instanceof Error ? err.message : String(err);
      if (tierTrail !== undefined) throw new Error(`${tierTrail}\n${reason}`);
      if (tierMiss !== undefined) {
        throw new Error(`${tierMissHintLine(tierMiss.raw, tierMiss.availableTierIds)}\n${reason}`);
      }
      throw err;
    }
  }

  /**
   * [model-tiers B-2 前移] 脚本 agent({ model }) 档位名展开：先于引擎分支解析
   *（resolveWorkflowModel / resolveIdentityForEngine）——档位表查询是 taiji 侧
   * 会话语义，不随引擎分叉（B-2：非 pi 路由此前以裸档位名直进引擎翻译层，引擎
   * 侧报「模型不存在」）。仅调用参数显式 model 参与（frontmatter 声明不接受档位
   * 名——现有校验显式拒绝；偏离设计 §3.3 的 agentConfig.model 展开，见偏差登记
   * D3）；run 级覆盖（applyDispatchOverride 已
   * 在 resolveWorkflowIdentity 之前覆写为 canonical ref，含 "/"）与具体模型串命中
   * 透传条件不展开。展开产物 = provider/modelId 写回 opts/execOpts（「展开值入引
   * 擎」口径：catalog 断言、identity 解析、record 留痕、spawn 词形全链见展开值；
   * 不带 :level 后缀）。pi 路由防双展开：pi 分支 resolveIdentity → resolveModel
   * 壳（expandTierInOverride）对展开后的具体串按「含 / 透传」直通，无二次查表。
   * thinkingLevel 三层序：脚本显式值 > 档位自带值 > run 级继承（inheritThinkingLevel）
   * ——档位名是脚本对该调用完整模型选择（模型 + 思考档）的点名，档位定义压过
   * run 级继承；run 级继承兜底具体串/无显式模型调用（既有继承语义保持）。
   *
   * 返回 { trail, miss }：trail = C-P1 溯源行（档位命中时）；miss = 档位未命中透传
   * 语境（pi 路由专属——透传后由调用方 catch 在下游 catalog 否决错误上前置
   * tierMissHintLine）。原位 mutate opts/execOpts（展开值写回，含档位自带
   * thinkingLevel 的补位）。
   */
  private async expandCallTierRef(
    route: EngineRouteResult,
    opts: AgentCallOpts,
    execOpts: ExecuteOptions,
    parentRunId: string,
  ): Promise<{ trail?: string; miss?: TierMissFallthrough }> {
    if (opts.model === undefined || opts.model.includes("/")) return {};
    const isPiRoute = route.engineId === DEFAULT_ENGINE_ID;
    // [C-P8 成员派发锚定] 按 run 归属会话解析档位表（R1-N2）：run 在途期间进程
    // 被切会话（standalone pi /new|/resume 可达）后，无 sid 直调 = 解析到新会话
    // 的表——显式传 run.created.rootSessionId 锁定解析回 run 所属会话（快照 Map
    // 与现读同键）。归属不可知（undefined）回落无 sid 形态 = 既有行为。
    const resolution = this.deps.getModelService().resolveTierRef(
      opts.model,
      await this.deps.getRunRootSessionId(parentRunId),
    );
    // [model-tiers N1 回退 + 未命中透传] no_tiers / tier_not_found 不展开不拒
    // （判据与理由单源 isAdjudicableTierMiss——该两码只证「不是本会话档位」，不证
    // 「该串非法」）：非 pi 路由原串透传给引擎 validateModel 裁决（引擎原生支持短
    // 名）——跳过展开写回，opts/execOpts.model 保持原串，thinkingLevel 留给显式值
    // 与 run 级继承既有合成链（与具体串透传同形），无溯源行；pi 路由原串交既有
    // catalog 裁决链终审（D8 目录断言 / resolveModel → assertCanonicalModelRef →
    // notFoundError → withCrossEngineHint），miss 语境供调用方 catch 前置档位语境
    // 行（tierMissHintLine）。tier_table_invalid 两路由均不透传（表坏是真故障，
    // 走 expandTierResolution 终审信封）。
    if (resolution.kind === "error" && isAdjudicableTierMiss(resolution)) {
      if (!isPiRoute) return {};
      return { miss: { raw: opts.model, availableTierIds: resolution.availableTierIds } };
    }
    const expanded = expandTierResolution(resolution, opts.thinkingLevel);
    const tierTrail = resolution.kind === "tier" ? modelTierTrailLine(resolution.id, expanded.model) : undefined;
    opts.model = expanded.model;
    execOpts.model = expanded.model;
    if (opts.thinkingLevel === undefined && expanded.thinkingLevel !== undefined) {
      opts.thinkingLevel = expanded.thinkingLevel;
      execOpts.thinkingLevel = expanded.thinkingLevel;
    }
    return { trail: tierTrail };
  }

  /** [executeWorkflowAgent 阶段拆分] record 引擎留痕（盖章规则：pi 纯缺省不盖键，
   *  非 pi 盖 engineId）。原位 mutate execOpts。 */
  private stampWorkflowEngineTrace(route: EngineRouteResult, execOpts: ExecuteOptions): void {
    if (route.engineId !== DEFAULT_ENGINE_ID) {
      execOpts.engine = route.engineId;
    }
  }

  /**
   * [subagent-model-switch §7.4 P9 窗口封住] taskSpec 组装点的覆盖二次咨询（覆盖
   * 记录表的第二个消费点，非双轨）。命中覆盖时重解析并重盖章，返回生效解析产物
   * （runCtx.ctxModel 源）；未命中原样返回 identity 产物（现状行为零变化）。
   *
   * - pi 路径：resolveModel 第 0 层通道重解析（userOverride 槽）——registry 全等 +
   *   auth 同链复核，档位候选链含覆盖记录档位（调用参数显式档位最高，§6.2）。覆盖
   *   值后来失效（模型下架 / 凭据撤销）在此抛错 → 调用方 catch 合成 failed result
   *   （fail-fast 不降级）。档位不可用不在抛错面内：解析链按四象限钳到同一模型的
   *   最高可用档（2026-12）。
   * - 非 pi 引擎（过渡期混合 run）：覆盖值送达引擎的真实通道 = taskSpec.model
   *   （record.model 重盖章直改 + 下方 taskSpec 组装 `model: record.model` →
   *   引擎 task.model）；引擎校验已在 identity 解析点对覆写后的 engineModel 完成
   *   （覆写先于 resolveWorkflowIdentity）。ctxModel 派生值仅补 EngineRunContext 形状
   *   完备、非 pi 引擎不消费（zcode 出声忽略——zcode-engine warnIgnoredCtxModel，
   *   F16b「ctxModel 是 pi 链路兜底」）；「引擎侧只消费 provider/id 拼词形、name
   *   不参与」的表述仅对 pi 引擎成立（pi-engine buildRunIdentityParams——ctxModel →
   *   spawn model 词形，pi-engine.ts:362-364）。
   *
   * 非本域 record（origin 非 workflow / parentRunId 缺省——runWorkflowEngineTask
   * 被 SAR 直调占位路径复用时的检查）短路原样返回。
   */
  private consultOverrideAtTaskSpec(
    record: SubagentSession,
    identity: ResolvedIdentity,
    opts: AgentCallOpts,
    engine: EnginePort,
  ): { model: ModelInfo | undefined; thinkingLevel: string | undefined } {
    if (record.origin !== "workflow" || record.parentRunId === undefined) {
      return identity.resolved;
    }
    const override = this.deps.getModelOverride(record.parentRunId);
    if (override === undefined) {
      return identity.resolved;
    }
    const overrideRef = `${override.ref.provider}/${override.ref.modelId}`;
    if (engine.id !== DEFAULT_ENGINE_ID) {
      // restamp 经引擎翻译面（S-3）：override.ref 是 pi 词汇，record.model 经
      // buildTaskSpec 直成 taskSpec.model 发引擎——restamp 未经翻译会呈现引擎从未
      // 收到的 ref。翻译面缺席（成员未实装）时恒等透传，幂等。projected（展示用
      // ModelInfo）保留 pi 词汇——UI 消费方以 pi 词汇统一展示，翻译只约束 restamp。
      const engineRef = engine.translateModelRef !== undefined
        ? engine.translateModelRef(overrideRef)
        : overrideRef;
      const projected: ModelInfo = {
        id: override.ref.modelId,
        name: override.ref.modelId,
        provider: override.ref.provider,
        reasoning: false,
      };
      (record as MutableStampRecord).model = engineRef;
      return {
        model: projected,
        thinkingLevel: opts.thinkingLevel ?? identity.resolved.thinkingLevel,
      };
    }
    const resolvedOverride = this.deps.getModelService().resolveModel(
      identity.agent,
      opts.thinkingLevel !== undefined ? { thinkingLevel: opts.thinkingLevel } : undefined,
      undefined,
      identity.agentConfig,
      {
        model: overrideRef,
        ...(override.thinkingLevel !== undefined ? { thinkingLevel: override.thinkingLevel } : {}),
      },
    );
    restampRecordModel(record, resolvedOverride);
    return resolvedOverride;
  }

  /**
   * EngineRunContext 组装（[D4] 身份信封 + [H2 W3] stream 缺省继承 + 会话根/run resume
   * 可选键——条件展开收拢单点，执行核只管编排）。
   */
  private buildRunContext(
    record: SubagentSession,
    signal: AbortSignal,
    effectiveResolved: ResolvedIdentity["resolved"],
    observedEvent: (event: AgentEvent) => void,
    effectiveStream: AgentStreamSink | undefined,
    resume: EngineRunContext["resume"] | undefined,
  ): EngineRunContext {
    return {
      taskId: record.id,
      // [D4] record 身份信封（引擎写进任务子进程身份 env；构造单点 = identityEnvelopeOf）
      identity: identityEnvelopeOf(record),
      // [no-ask 孙进程快照] 派发时刻现读（构造即快照；false 不上 wire，孙进程
      // env 缺失 = 谓词 fail-open 不拦截）。
      ...(isNoAskActive() ? { noAsk: true } : {}),
      signal,
      ctxModel: effectiveResolved.model,
      onEvent: observedEvent,
      ...(effectiveStream !== undefined ? { stream: effectiveStream } : {}),
      ...(this.sessionRootId !== null && this.sessionRootId !== ""
        ? { sessionRootId: this.sessionRootId }
        : {}),
      // [U4 成员复用] 会话形态 resume 键（命中路径携带锚点续写原 session；现状
      // 路径 undefined 不上 wire——一次性回合契约保形）。
      ...(resume !== undefined ? { resume } : {}),
    };
  }

  /**
   * 任务声明组装：opts 直传（D6 合流——AgentCallOpts 即 EnginePort 任务形状，SAR 同款
   * 零映射），model 覆写为 record 留痕词形（resolveIdentity 解析产物，与
   * runAndFinalize 的 taskSpecWithModel 同源权威；二次咨询命中时 = 重盖章后的
   * 覆盖词形）。[F1-17] pi 路径同步携带解析链最终产物档位（§6.2「跨回合档位以
   * 解析链为准」的执行通道落地——此前档位只进盖章留痕，argv 无档位 = 执行用
   * 引擎自身缺省，与「用户覆盖赢」总则相悖）：调用参数未显式带档位时用解析产物
   * 值，显式档位优先（候选链最高层语义保持）。zcode 路径不动（引擎自治）。
   */
  private buildTaskSpec(
    opts: AgentCallOpts,
    engine: EnginePort,
    record: SubagentSession,
    effectiveResolved: ResolvedIdentity["resolved"],
  ): AgentCallOpts {
    return {
      ...opts,
      ...(record.model !== undefined ? { model: record.model } : {}),
      ...(engine.id === DEFAULT_ENGINE_ID &&
      effectiveResolved.thinkingLevel !== undefined &&
      opts.thinkingLevel === undefined
        ? { thinkingLevel: effectiveResolved.thinkingLevel }
        : {}),
    };
  }

  /**
   * executeWorkflowAgent 的执行核（acquire 后主体 + finally 回收）。八步迁移 ④⑤⑥⑦
   * 的落点：
   *   ④ journal 接线（wireEventJournal 单点；taskId = record.id——真实 record 在
   *      store，不再用 SAR 的占位 id）；
   *   ⑤ run 级 signal 直通（原 mergeRunSignals 的 timeoutMs 墙钟合流已删）；
   *   ⑥ spawned-children 注册（dispose killAll 收割兜底，键 = record.id——dispose
   *      通道按进程组终止整组的语义保留，宿主停机/引擎退役场景触发）。
   * 池 = DefaultConcurrencyPool 共享（acquirePoolOrFinalize 同链，D3）；成功收尾 =
   * settleOneShotRound 顶部 D7 origin 分支（closed/gc 立即终态化）。stream 实参
   * 缺省时自构 createBackgroundStream（设计 D2「streaming 由 service 派发路径既有
   * 通道承载」——widget 通道收敛点，kickOffChatRound 同款策略，见函数体注释）。
   */
  async runWorkflowEngineTask(
    record: SubagentSession,
    opts: AgentCallOpts,
    identity: ResolvedIdentity,
    engine: EnginePort,
    signal: AbortSignal | undefined,
    onEvent?: (event: AgentEvent) => void,
    stream?: AgentStreamSink,
    /**
     * [U4 pi-workflow-run-resource-model] 会话形态 resume 键（EngineRunContext.resume 契约
     * 位——recordId 关联键 + 续聊锚点）。现状路径（首次派发）不传，wire 上不出现该键
     * （「一次性回合不传」的既有契约保形）；成员复用命中路径经 resumeAnchorOf 携带锚点
     * （pi 续写原 session 文件 / zcode 新 session 注入历史），无锚（首回合从未回填即
     * 不可达的降级形态）时锚点缺省 = 引擎开新 session。
     */
    resume?: EngineRunContext["resume"],
  ): Promise<WorkflowAgentResult> {
    // [H2 W3 must-fix] stream 实参缺省时自构 background stream——设计 D2「streaming
    // 由 service 派发路径既有通道承载」的实体落点：W3 切换后 pump 不再构造
    // SubagentStream（旁路 record 族退役），workflow agent 的 text_delta widget 通道
    // 在 service 侧收敛，与 kickOffChatRound 的 createBackgroundStream 完全同款
    //（含 H1 widget 退役策略：GUI+control 激活停发私货 / TUI·未激活原样创建 / sink
    // 未注入降级 undefined——照单继承 chat 域现行策略，非行为变化）。显式传 stream
    // 时用传入值（测试注入点保留）。创建先于池 acquire（kickOffChatRound 同序：
    // acquire 失败早退时 stream 尚未 onDelta，无 widget/timer 副作用可泄漏）。
    const effectiveStream =
      stream ?? createBackgroundStream(record.id, this.deps.getStreamSink(), this.deps.getUiObservability().getMode(), process.env);
    const pooled = record.mode === "background";
    let acquired = false;
    if (pooled) {
      const acquireFailure = await this.deps.acquirePoolOrFinalize(record, signal, PRIORITY_BACKGROUND);
      // [conformance MF-6] 失败早退路径同样透传 record id（本调用 record 已创建在册）。
      if (acquireFailure !== undefined) return mapToWorkflowAgentResult(acquireFailure, record.id);
      acquired = true;
    }

    const journal = wireEventJournal({ engineId: engine.id, taskId: record.id, forwardEvents: onEvent });
    // run 级 signal 直通（原 mergeRunSignals 的 timeoutMs 墙钟合流已随 run 域墙钟
    // 机制删除——外部 signal 是唯一 abort 源；缺省恒新 controller 零信号）。
    const runSignalSignal = signal ?? new AbortController().signal;
    try {
      const journalOnEvent = journal.onEvent;
      const observedEvent = (event: AgentEvent): void => {
        // [D5] armed 回执的登记消费点已随占位事件删除（占位形态协议版落地前无
        // 生产写入方——词表无死成员裁决；宿主等待门 remote-engine 的消费方不受
        // 影响，journal 取证通道不再接收回执）。
        // [H2 A3 修复] live reducer 喂入恢复：W3 删 inproc pi 引擎时，原
        // engines/pi/session-runner.ts agentEvent 出口的 updateFromEvent(record, event)
        // 一并消失，协议化 service 侧未重建——record.turns/totalTokens 在 live 通路
        // 零喂入，终态 entry 落盘同为 0（Gate B A3：workflow agent 实际消耗 LLM 而
        // record 恒 0）。此处恢复 workflow 域喂入：reducer 与 journal-replay /
        // session-view-service 重放路径同源（C5 守护），live ≡ replay 构造性成立；
        // 事件序 = 引擎协议事件序，message_end(usage) 携带 token 增量。
        updateFromEvent(record, event);
        journalOnEvent(event);
      };

      // [subagent-model-switch §7.4 P9 窗口封住] taskSpec 组装点二次咨询覆盖记录：
      // 身份解析到引擎启动之间存在「调用已受理但引擎任务未启动」的异步窗口（含上方
      // 池排队等待），窗口内的 run 级切换不漏切该调用（前提 P9）——spawn 前最后时刻
      // 取到最新覆盖，取值与盖章单点完成（§6.6：覆盖值与已盖章值不一致时同步更新
      // 盖章，不存在「盖章 ≠ 实际启动」的窗口）。命中覆盖时本点同步重盖章
      // record.model / thinkingLevel（盖章时点定界：「本回合启动前最后取值点定值，
      // 启动后不变」），ctxModel 与 taskSpec.model 随盖章值同源。
      const effectiveResolved = this.consultOverrideAtTaskSpec(record, identity, opts, engine);
      const runCtx = this.buildRunContext(
        record,
        runSignalSignal,
        effectiveResolved,
        observedEvent,
        effectiveStream,
        resume,
      );
      const taskSpec = this.buildTaskSpec(opts, engine, record, effectiveResolved);
      const { handle, outcome } = await engine.run(taskSpec, runCtx);
      journal.backfillHandle(handle);
      record.engineHandle = {
        sessionRef: handle.data.sessionRef,
        // 持久化形状保留字段（record-store 读侧检查要求非空）；恒 'shared'——
        // [池抽象降级 2026-09-13] 协议范围 poolKey 已删，无引擎侧实际值。
        poolKey: SHARED_POOL_KEY,
        eventsPath: journal.path,
      };
      const result = this.deps.outcomeToAgentResult(record, outcome);
      // D7 收尾（origin 分支在 settleOneShotRound 函数顶部；aborted 判外部 signal）。
      await this.deps.settleOneShotRound(record, result, signal?.aborted === true);
      // [conformance MF-6] record id 随结果透传（journal step 帧 memberRecordId 的数据源）。
      const wfResult = outcomeToWorkflowResult(outcome, record.id);
      return wfResult;
    } catch (err) {
      // swallow（不 re-throw）：脚本观察到合成 failed result 而非异常（引擎死亡
      // engine_crashed 同路）；record 由失败路径立即终态化（finalizeFailed CAS →
      // finalizeRecord），不保持 running 态。
      // [P1b-1] 静默吞失败路径的终态写入已经 transition 体系收敛：deps.finalizeFailed
      // 内部改调 worker-message-pump 的 settleWorkflowRecord 单点（原直写对删除），
      // agent-settled 事件流由 pump call 完成链投递——失败不再绕过状态机体系无痕。
      const failed = await this.deps.finalizeFailed(record, err);
      // [conformance MF-6] 失败路径同样透传 record id（GUI 对失败成员的详情入口同链）。
      return mapToWorkflowAgentResult(failed, record.id);
    } finally {
      // 归还池槽与 journal 收尾（SAR 同序）。内构 stream 的 widget
      // 清除（dispose）同经 releaseRoundResources 回收。
      this.deps.releaseRoundResources(record, pooled && acquired, effectiveStream);
      await journal.close();
    }
  }
}

// ── [H2 W2] workflow 域派发 helper（executeWorkflowAgent 专用，M3 语义逐项复刻）──

/** SubagentSession 去只读视图（盖章写侧的局部合法形态；本文件两处盖章点共用）。 */
type MutableStampRecord = { -readonly [K in keyof SubagentSession]: SubagentSession[K] };

/**
 * [subagent-model-switch §6.6] record.model / thinkingLevel 盖章（复活重新盖章与
 * taskSpec 二次咨询重盖章共用单点——「本回合启动前最后取值点定值，启动后不变」）。
 * 解析产物缺席（用户未指定且无任何候选，引擎走自身缺省解析）时保留原盖章——防误清
 * 历史事实（R4/D6-② 条件留空语义的同款取舍）。落盘侧：终态写侧 identityBindingPayload
 * 落 model/thinkingLevel 内存现值，盖章后随终态收尾自然持久化。
 */
function restampRecordModel(
  record: SubagentSession,
  resolved: { model: ModelInfo | undefined; thinkingLevel: string | undefined },
): void {
  if (resolved.model === undefined) return;
  const mutable = record as MutableStampRecord;
  mutable.model = joinEngineModelRef(resolved.model);
  mutable.thinkingLevel = resolved.thinkingLevel;
}

/**
 * AgentOutcome → workflow SubagentSessionResult 直映射（SAR outcomeToRunnerResult 的 service
 * 侧等价物）：保留 usage/sessionFile/worktreePath/failureKind 等引擎层字段——
 * outcomeToAgentResult（execution SubagentSessionResult）不含这些字段，经它中转会丢 workflow
 * 消费方（usage 进预算、sessionFile/worktreePath 进 returnMeta、failureKind 进
 * 失败分诊）依赖的字段。
 */
function outcomeToWorkflowResult(outcome: AgentOutcome, subagentId: string | undefined): WorkflowAgentResult {
  return {
    content: outcome.content,
    ...(outcome.failureKind !== undefined ? { failureKind: outcome.failureKind } : {}),
    // [subagent-observability §3.3.8] 失败分类透传（AgentOutcome.failure → call.result
    // → run 终局成员交付结算 failedMembers[].cause 点拼数据源）。
    ...(outcome.failure !== undefined ? { failure: outcome.failure } : {}),
    parsedOutput: outcome.parsedOutput,
    usage: outcome.usage,
    durationMs: outcome.durationMs,
    error: outcome.error,
    sessionId: outcome.sessionId,
    sessionFile: outcome.sessionFile,
    // [conformance MF-6] record id 透传（journal step 帧 memberRecordId 数据源）。
    ...(subagentId !== undefined ? { subagentId } : {}),
    worktreePath: outcome.worktreePath,
    // [D5 诊断引用登记] 失败伴随的 stderr tee 路径透传（引擎终态应答 → call.result
    // → dispatchAgentSettled 载荷；上报判据见 AgentOutcome.stderrTeePath 注释）。
    ...(outcome.stderrTeePath !== undefined ? { stderrTeePath: outcome.stderrTeePath } : {}),
    // [subagent-observability §3.3.3] 回合结束停因引擎原值透传（call.result → 成员回合落定
    // lastRound.engineStopReason 数据源，与 one-shot 域同源）。
    ...(outcome.engineStopReason !== undefined ? { engineStopReason: outcome.engineStopReason } : {}),
    ...(outcome.retryAttempts !== undefined ? { retryAttempts: outcome.retryAttempts } : {}),
    // [subagent-observability §3.3.1/§3.3.8 P6] 接管三态透传（call.result → run 终局
    // 成员交付结算：被接管成员判 cancelled + dispatchAgentSettled 跳帧 → resume 落重派集）。
    ...(outcome.promptDisposition !== undefined ? { promptDisposition: outcome.promptDisposition } : {}),
    toolCalls: outcome.toolCalls,
  };
}

/**
 * AgentCallOpts → ExecuteOptions 的最小正向映射（record 创建 + identity 解析消费方；
 * host-task-spec.executeOptionsToEngineTaskSpec 的逆映射）。slug 推导 = 唯一规则
 * （description ?? agent ?? "unknown"，超长按 SLUG_MAX_LENGTH 截断；原 pump
 * dispatchAgentCall trace 命名同源规则随 [H2 W3] 删除）。returnMeta/scene 等
 * worker 层/引擎层独有字段不入 record
 * 消费方（taskSpec 装配走 opts 原样直传，不经本映射）。
 */
/**
 * 字段存在性映射（条件 spread 的查表化承载）：value 非 undefined 时经 project 产出
 * 键值片段，否则空对象——语义等价 `...(x !== undefined ? { key: x } : {})`（仅查
 * undefined，falsy 值照常透传），把逐字段条件分支的复杂度堆叠收敛到单点。
 */
function present<T>(
  value: T | undefined,
  project: (value: T) => Partial<ExecuteOptions>,
): Partial<ExecuteOptions> {
  return value === undefined ? {} : project(value);
}

/** prompt 卫生判定（非字符串 / 空串 / 纯空白 → true）。派发前 fail-fast 的判据单点
 *  （2026-11-25 dev-merge-gates 事故加固：壳层 ask 类型标签失误曾派出空转 agent 回合）。 */
function isDegeneratePrompt(prompt: unknown): boolean {
  return typeof prompt !== "string" || prompt.trim() === "";
}

/** 调用方标签（record slug / 报错归因同一口径：description ?? agent ?? unknown）。 */
function agentLabelOf(opts: AgentCallOpts): string {
  return opts.description ?? opts.agent ?? "unknown";
}

function workflowCallToExecuteOptions(opts: AgentCallOpts): ExecuteOptions {
  const agentName = agentLabelOf(opts);
  const slug = agentName.length > SLUG_MAX_LENGTH ? agentName.slice(0, SLUG_MAX_LENGTH) : agentName;
  return {
    taskPrompt: opts.prompt,
    slug,
    ...present(opts.agent, (agent) => ({ agent })),
    ...present(opts.model, (model) => ({ model })),
    ...present(opts.thinkingLevel, (thinkingLevel) => ({ thinkingLevel })),
    ...present(opts.skillPath, (skillPath) => ({ skillPath })),
    ...present(opts.appendSystemPrompt, (appendSystemPrompt) => ({ appendSystemPrompt })),
    ...present(opts.schema, (schema) => ({ schema })),
    ...present(opts.maxTurns, (maxTurns) => ({ maxTurns })),
    ...present(opts.graceTurns, (graceTurns) => ({ graceTurns })),
    ...present(opts.fork, (fork) => ({ fork })),
    // forkSource → forkFromSessionFile：两 DTO 键名不同源的显式映射。
    ...present(opts.forkSource, (forkSource) => ({ forkFromSessionFile: forkSource })),
    ...present(opts.worktree, (worktree) => ({ worktree })),
    ...present(opts.cwd, (cwd) => ({ cwd })),
  };
}
