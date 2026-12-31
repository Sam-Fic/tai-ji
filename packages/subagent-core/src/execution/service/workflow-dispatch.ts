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
// 模式 3）：跨文件协作经壳 deps 回调编排（acquirePoolOrFinalize / settleOneShotTurn
// / outcomeToAgentResult / releaseTurnResources / resolveChatEnginePort——
// 壳装配闭包指 run-orchestration 实例方法）。
//
// 单一职责：workflow 脚本 agent() 派发链（H2 W2 八步迁移的 service 侧承接）——
// AgentCallOpts 进站映射、引擎路由 + 预检、origin:"workflow" 子代理注册、事件转发 /
// no-progress 守护 / signal 合流 / spawned-children 治理、D7 成功即终态化。与手动
// subagent 共享的编排原语（池槽 / 终态收尾）经 deps 回调回流 RunOrchestration。
//
// [R1 打样模式——R4 落地]（模式权威定义见 session-baselines.ts 文件头）
// 1. 依赖注入形态：deps 全晚绑定闭包（构造期零求值）——execNesting / streamSink /
//    mainSessionId 等会话基线运行时可变态经壳 getter 现读；modelService 等 #1 留壳
//    共享依赖 getter 现读同一实例。
// 2. 模块常量 SSOT：PRIORITY_BACKGROUND 已 [R6/D-R4-4] 归一常量叶子文件
//    service-constants.ts（原两聚合重复声明消除，改 import 消费）。
// 3. 只搬不改：两方法 + 类外 5 helper 自壳文件迁移，方法体除依赖通道替换
//    （this.X → this.deps.getY()）外逐字节保留（审计 /tmp/r4-move-audit.py）。

import { getLogger } from "../../core/logger.ts";

import { canCallHostBridge } from "@zhushanwen/extension-protocol/host-bridge";
import { isNoAskActive } from "@zhushanwen/extension-protocol";
import {
  isAdjudicableTierMiss,
  modelTierTrailLine,
  tierMissHintLine,
  type TierMissFallthrough,
} from "@zhushanwen/extension-protocol/model-tiers";
import { expandTierResolution } from "../assembly/tier-resolution.ts";

import type { AgentResult as WorkflowAgentResult, AgentCallOpts } from "../../shared/agent-call-types.ts";
import { agentLabelOf, isDegeneratePrompt, outcomeToWorkflowResult, restampRecordModel, workflowCallToExecuteOptions } from "./workflow-dispatch-helpers.ts";
// [D8 派发期对称校验] pi 引擎模型目录分类裁决（创建期同源消费 model-catalog；
// orchestration → shared 叶子方向，无环）。
import { assertModelInCatalog } from "../../shared/model-catalog.ts";
// [D3 协议版 P6] armed 回执登记投递（runId 键入口；observedEvent 消费点）。value
// import 方向 execution/service → orchestration/pump：pump 的传递闭包（persistence/
// assembly/orchestration 内部）不 import execution/service，无循环。
// [U4 → D15/D6 → D1 Class C 第 3 步] scanRunLog 直连持久化层（运行日志目录解析
// 集群随「目录解析是持久化策略」一并迁 execution/persistence/run-event-log.ts），
// 供成员复用绑定的子代理读注入点（MemberReusePoolIo 生产装配）——读侧仍单源，
// 写侧单写者纪律（唯一写者 = orchestration/terminal-actions）不变。本 import 即
// D1 拆边 Class C 消掉的那条 execution → orchestration 值边（terminal-actions 侧
// 曾保留同名 re-export 过渡，收尾已删并改直连持久化层）。
import { scanRunLog } from "../persistence/run-event-log.ts";
// [U4] 成员复用池（决策 4/9/10 的机制本体）。[D1 拆边 Class C 第 4 步] 池本体自
// orchestration 整体下沉 execution/service（依赖范围核查 = 可下沉：值依赖只有
// core/logger，类型依赖只有 run-events 的 WorkflowRunEvent；无编排状态机语义）——
// 本 import 即 D1 拆边 Class C 消掉的第四条 execution → orchestration 值边；编排侧
// 消费方直连本模块（过渡期同名 re-export façade 收尾已删）。
// 池的子代理读经 io 注入（读侧单源），无环。
import {
  clearMemberReusePool,
  lookupMemberSubagentId,
  registerMemberRecord,
  type MemberReusePoolIo,
} from "./member-reuse-pool.ts";
// [U4] 续写回合 resume 锚点构造单点（chat Continuation 与 workflow 成员续写共用；
// assembly 叶子方向，既有 import 先例）。
import { resumeAnchorOf } from "../assembly/conversation-continuation.ts";
import { mapToWorkflowAgentResult } from "../assembly/agent-result-mapper.ts";
import { updateFromEvent } from "../persistence/subagent-execution.ts";
import { RunRepository } from "../../workflow/persistence/run-repository.ts";
import type { ExecutionNestingContext } from "../pi/process/nesting-guard.ts";
import type { AgentOutcome } from "../pi/types.ts";
import type { PiRunnerPort } from "../pi/port.ts";
import { buildSpawnRunParams, buildSpawnRunCallbacks, toAgentOutcome, type PiRunContext } from "../pi/runner/run-task.ts";
import type { ChildBridgeBootstrapCallbacks } from "../pi/runner/host-bridge-bootstrap.ts";
import type { UiRequestHandler } from "../ui/ui-types.ts";
import type { SubagentModelSource } from "../domain/subagent-model.ts";
import type { ModelConfigService } from "../assembly/model-config-service.ts";

import type { AgentConfig } from "../assembly/model-resolver.ts";
import type { NotifyHost } from "../notify/notify-host.ts";
// [R3] ResolvedIdentity 接口本体在 subagent-access.ts（生产者 resolveIdentity 所属聚合），
// 本聚合单向 type import（D-R3-2 同款非环形态）。
import type { ResolvedIdentity } from "./subagent-access.ts";
import { createBackgroundStream, type StreamSink } from "../assembly/stream-sink.ts";
import type { UiRequestObservability } from "../ui/ui-request-observability.ts";
import type { SubagentResult, SubagentState } from "../domain/subagent-model.ts";
import { type AgentEvent, type ExecuteOptions } from "../assembly/types.ts";
// [R6/D-R4-4] 跨两聚合消费的值语义纯量归一常量叶子文件（聚合→支撑文件方向合法）。
import { PRIORITY_BACKGROUND } from "./service-constants.ts";
import type { AgentStreamSink } from "../../shared/agent-stream.ts";

const logger = getLogger("subagents");

/**
 * 合流外部 run signal 与 record.controller.signal：任一 abort 都 abort 合并信号。
 * 纯事件转发（addEventListener once），cleanup 在 run 终态 finally 摘除监听，零定时器。
 */
function mergeAbortSignals(signals: ReadonlyArray<AbortSignal | undefined>): { signal: AbortSignal; cleanup: () => void } {
  const present = signals.filter((s): s is AbortSignal => s !== undefined);
  const first = present[0];
  if (present.length === 0 || (present.length === 1 && first !== undefined)) {
    return { signal: first ?? new AbortController().signal, cleanup: () => {} };
  }
  const controller = new AbortController();
  const onAbort = (): void => {
    if (!controller.signal.aborted) controller.abort();
  };
  for (const s of present) {
    if (s.aborted) {
      controller.abort();
      break;
    }
    s.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const s of present) s.removeEventListener("abort", onAbort);
    },
  };
}

/**
 * [U4 pi-workflow-run-resource-model 决策 7] 成员 revive 通道的三分结果（命中路径
 * 的「按 subagentId 取子代理 + revive 持久化」通道产物，WorkflowDispatchDeps.
 * reviveMemberRecord 的返回判别联合）：
 * - revived：已结束（idle）成员翻回 running 完成并持久化（register + transition
 *   entry 上报；冷重建链内部含翻边与持久化）——调用方直入续写回合；
 * - inFlight：成员原生 running（同名并行派发）——续写回合拒绝（run 内名唯一是 zcode
 *   对齐语义，同子代理并发第二写者 = session 文件双写，fail-fast）；
 * - missing：内存与磁盘均不可达（池命中但子代理消失）——调用方按未命中降级新建。
 */
export type MemberResumeOutcome =
  | { readonly kind: "resumed"; readonly record: SubagentState }
  | { readonly kind: "inFlight"; readonly record: SubagentState }
  | { readonly kind: "missing" };

/**
 * [R1 打样模式 1] 聚合协作 deps——**全部晚绑定闭包，构造期零求值**。
 *
 * 窄结构类型只声明聚合真实消费的通道（不整实例注入）。四类成员：
 * - 断言侧（assertReady）：入口就绪门（本体在 SessionBaselines）。
 * - 会话基线 getter（getExecNesting / getStreamSink / getUiObservability /
 *   getMainSessionId / getPi 通道外的 NotifyHost 派生视图）：initSession 注入的运行时可变
 *   态现读。
 * - R3 聚合显式接口（resolveIdentity / resolveIdentityForEngine / createRegisteredRecord）
 *   与 #1 留壳共享依赖（getModelService / getNotifyHost）。
 * - 同域跨文件协作回调（经壳编排指 run-orchestration 实例方法，零 import）：
 *   resolveChatEnginePort / acquirePoolOrFinalize / outcomeToAgentResult /
 *   settleOneShotTurn / releaseTurnResources；finalizeFailed 指 SubagentLifecycle。
 */
export interface WorkflowDispatchDeps {
  /** [D4 下沉] assertReady 断言（本体在 SessionBaselines，壳转发）。 */
  readonly assertReady: () => void;
  /** 嵌套身份基线（BC-12 嵌套护栏深度检查；SessionBaselines 现读）。 */
  readonly getExecNesting: () => ExecutionNestingContext;
  /** ModelConfigService（agentConfig 宽松读取侧读取 + 引擎路由全局缺省）。 */
  readonly getModelService: () => ModelConfigService;
  
  readonly getRunnerPort: () => PiRunnerPort;
  
  readonly getUiRequestHandler: () => UiRequestHandler | undefined;
  
  readonly getHostBridgeCallbacks: () => ChildBridgeBootstrapCallbacks;
  
  readonly getSendRawStdout: (subagentId: string) => ((lines: string[]) => void) | undefined;
  
  readonly resolveIdentity: (opts: ExecuteOptions) => Promise<ResolvedIdentity>;
  
  readonly createRegisteredRecord: (
    identity: ResolvedIdentity,
    opts: ExecuteOptions,
    originFields?: { origin: "workflow"; parentRunId: string; stepIndex?: number },
    groupId?: string,
  ) => Promise<SubagentState>;
  /**
   * [resume 前置核实] 断点成员活态事实读取（记录域唯一事实源）：按 subagentId
   * 读内存执行态。findRunningMembers 据此判「仍在收敛」——只判内存（getMutable），
   * 磁盘 stale-running 交派发链冷查的异进程探针裁决，本查询不越权猜测。
   */
  readonly peekMemberMemory: (subagentId: string) => SubagentState | undefined;
  /** 在途终态收尾（doFinalizeRecord 尚未跑完）事实查询：可选以兼容直构窄 deps 的测试。 */
  readonly hasInFlightFinalize?: (subagentId: string) => boolean;
  /** NotifyHost（子代理级 pending:register 注销侧）。 */
  readonly getNotifyHost: () => NotifyHost;
  /** UI streaming sink（内构 background stream 的 widget 通道；SessionBaselines 现读）。 */
  readonly getStreamSink: () => StreamSink | null;
  /** UI observability（stream 通道形态判据 getMode；SessionBaselines 现读）。 */
  readonly getUiObservability: () => UiRequestObservability;
  /** 根 session id（engine_open 归属键权威源；SessionBaselines 现读）。 */
  readonly getMainSessionId: () => string | null;
  /** [RunOrchestration 协作回调] 池槽获取（失败路径含 S1 cancelled 终态收尾）。 */
  readonly acquirePoolOrFinalize: (
    record: SubagentState,
    signal: AbortSignal | undefined,
    priority: number,
  ) => Promise<SubagentResult | undefined>;
  /** [RunOrchestration 协作回调] AgentOutcome → execution SubagentResult 单一映射源。 */
  readonly outcomeToAgentResult: (record: SubagentState, outcome: AgentOutcome) => SubagentResult;
  /** [RunOrchestration 协作回调] one-shot 终态收尾（顶部 D7 origin==="workflow"
   *  CAS 抢锁分支 = 成功即终态化 closed/gc）。 */
  readonly settleOneShotTurn: (
    record: SubagentState,
    result: SubagentResult,
    aborted: boolean,
    expectation?: import("../persistence/subagent-store-turns.ts").SubagentTurnExpectation,
    pendingBashTaskIds?: readonly string[],
  ) => Promise<void>;
  /** [R3 SubagentLifecycle 显式接口] run 创建期异常收尾（catch swallow 分支）。 */
  readonly finalizeFailed: (record: SubagentState, err: unknown) => Promise<SubagentResult>;
  /** [SubagentLifecycle] run 关闭/非 running 阻止本次派发时的 abort 收尾（复用 S1 cancelled 语义）。 */
  readonly finalizeAborted: (record: SubagentState) => Promise<SubagentResult>;
  /** [RunOrchestration 协作回调] 回合资源回收（finally 语义，幂等）。 */
  readonly releaseTurnResources: (
    record: SubagentState,
    holdSlot: boolean,
    stream: AgentStreamSink | undefined,
  ) => void;
  /**
   * [U4 pi-workflow-run-resource-model 决策 7/10] 成员 revive 通道（命中路径的
   * 「按 subagentId 取子代理 + revive 持久化」；壳 subagent-service 装配本体
   * resumeWorkflowMemberRecord）：内存 getMutable → 冷查重建链（chat message 冷
   * 复活同源），idle → running 翻边 + 终态遗留位清除 + register/entry 上报持久化。
   * 三分结果见 {@link MemberResumeOutcome}。
   */
  readonly resumeMemberRecord: (subagentId: string) => MemberResumeOutcome;
  /**
   * 按 runId 取 run 归属会话 id（run.created 首事件 mainSessionId，持久化权威字段）。
   * 仅用于成员档位展开按 run 归属会话查表（防进程切会话后串用新会话档位表）；
   * 与 run 级模型覆盖无关。undefined = 归属不可知，调用方回落当前会话。
   */
  readonly getRunMainSessionId: (runId: string) => Promise<string | undefined>;
}

/**
 * 域 #14 workflow 族聚合：workflow 脚本 agent() 派发链（R4 自 SubagentService 抽取）。
 * 壳（subagent-service.ts）经 executeWorkflowAgent 单行转发透传，对外签名零变化。
 */
export class WorkflowDispatch {
  private readonly deps: WorkflowDispatchDeps;

  /**
   * [U4 → D6 → D1 Class C] 成员复用绑定的子代理读注入点（本聚合单点装配；scan 经
   * persistence/run-event-log 的 scanRunLog 同源解析，不自建运行日志实例）。
   * 登记收尾只改内存（member-reuse-pool.registerMemberRecord）；绑定事实从新域 run log
   * 的 step 事件折叠重建（foldMemberBindings）。
   */
  private readonly memberReusePoolIo: MemberReusePoolIo = {
    scanEvents: async (runId) => {
      // 读面 = 新域 workflow run log（统一保守读；非法 runId 回合法空流）。
      const scan = await scanRunLog(runId);
      return scan.events;
    },
  };

  constructor(deps: WorkflowDispatchDeps) {
    this.deps = deps;
  }

  // [R4 等价形态复刻] mainSessionId 经 getter 转发 deps（属性访问形态保留——TS 对
  // getter 可做 null 收窄，runCtx 条件 spread 的类型推导与壳内原形态一致；函数调用
  // 形态 this.deps.getMainSessionId() 不参与收窄）。
  private get mainSessionId(): string | null {
    return this.deps.getMainSessionId();
  }

  /**
   * [H2 W2] workflow 域统一派发入口（设计 subagent-workflow-record-unification
   * §3.5 / G1 等同语义）：workflow 脚本 agent() 经 pump 薄转调进此（W3 接线；本
   * 单元入口就位，测试直接调用），与手动 subagent 同一 service 编排——共享池
   * （DefaultConcurrencyPool）、子代理注册进 store（origin:"workflow" +
   * parentRunId）、事件转发 / spawned-children 治理、终态收尾
   * （D7 成功即终态化）。编排接管自 SAR.run 八步迁移（W4 已掏空 SAR.run 为纯转调
   * ffbe595c5，
   * ctxModel 孪生检查按清单放弃——resolveIdentity 已有 model 解析，禁止双轨）。
   *
   * 顺序红线（D3）：路由/预检/model 校验**先于**池 acquire——失败零池占用；路由
   * 失败/预检命中/嵌套超限同步抛错回脚本且不产生孤儿子代理（与 executeViaEngine
   * 「全部同步拒绝发生在子代理创建前」同一不变量）。
   *
   * 错误规格（§3.4）：池排队被 abort → run 域 cancelled 收尾（acquirePoolOrFinalize
   * 同款 S1 分支）；子代理创建失败 → 同步抛错；引擎死亡 → catch 合成 failed result
   * 回脚本（swallow 语义，脚本观察到失败结果非异常）+ 子代理由失败路径立即终态化
   * （adopt 豁免——workflow 子代理无脚本可回，纳管等待无意义）。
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
    // 失败——与路由/预检同层同步拒绝（D3 顺序红线：失败零池占用、零孤儿子代理）。
    // 注：壳层拼 persona 前缀后的畸形 prompt（如整条只剩 "string"）不在本判据内
    // （非空），那类由壳自身类型标签形态校验拦截（workflow pi 壳 wfAgent.ask）。
    if (isDegeneratePrompt(opts.prompt)) {
      throw new Error(
        `workflow agent dispatch rejected: empty prompt (agent=${agentLabelOf(opts)})`,
      );
    }
    const execOpts = workflowCallToExecuteOptions(opts);

    // ── 八步迁移 ①②③：路由 → 预检 → identity（含非 pi 引擎 model 校验）──
    // 全部先于子代理创建与池 acquire（D3 失败零池占用）。agentConfig 取宽松读取侧
    //（getAgentConfig——路由输入只要 frontmatter engine；显式 ref 解析失败的报错归
    // identity 阶段的 getRequiredAgentConfig，不在路由层重复）。
    const agentConfig = opts.agent ? this.deps.getModelService().getAgentConfig(opts.agent) : undefined;

    const identity = await this.resolveWorkflowIdentity(opts, execOpts, agentConfig, parentRunId, inheritThinkingLevel);

    // ── [U4 pi-workflow-run-resource-model 决策 10] 成员复用入口分岔（子代理创建
    //    前——上方路由/预检/identity 的同步拒绝序列原样先行，D3 顺序红线保持）。
    //    复用键 name = opts.description ?? opts.agent（与 pump dispatchAgentCall 的
    //    agentName 同口径，决策 4）；双缺省 = 无身份键，不进复用（每次调用各建成员，
    //    防无名调用塌缩共享同一身份）。命中 → 既有成员 revive 拉起 + Continuation
    //    续写回合（编排层内部直调，不经外部 message 通道——域边界约束 C-ext-28）；
    //    未命中 → 现状新建路径 + 登记。
    const memberName = opts.description ?? opts.agent;
    if (memberName !== undefined) {
      const revivedResult = await this.tryResumeWorkflowMember(
        parentRunId,
        memberName,
        opts,
        identity,
        signal,
        onEvent,
        stream,
        stepIndex,
      );
      if (revivedResult !== undefined) return revivedResult;
    }

    // ── 子代理注册（origin:"workflow" + parentRunId + stepIndex；子代理级
    //    pending:register 照旧——与既有派发路径同款）。[U5] await 首条事件落盘：写失败
    //    = 本方法 reject——子代理未入内存索引、pending 未登记、成员未登记、零 spawn。
    const record = await this.deps.createRegisteredRecord(identity, execOpts, {
      origin: "workflow",
      parentRunId,
      stepIndex,
    });
    this.deps.getNotifyHost().emitPendingRegister(record.id, record.agent, parentRunId);
    // [U4 决策 9] 登记（每个 name 仅首次派发时一次；续聊 revive 复用同一映射不发新
    // 事件）。写入序红线在池内：先 append 登记事件、后改内存池；append 失败 fail-fast
    //（不留无运行日志证据的内存孤项）。
    if (memberName !== undefined) {
      await registerMemberRecord(parentRunId, memberName, record.id, this.memberReusePoolIo);
    }

    // 拿到 subagentId 后、引擎 run 前固化 step.bound（frontier 恢复折叠事实源）；run 已关闭/非 running 时停止本次派发。
    const bound = await RunRepository.writeStepBound(parentRunId, stepIndex, record.id);
    if (!bound) {
      return mapToWorkflowAgentResult(await this.deps.finalizeAborted(record), record.id);
    }

    // 外部 signal 与 record.controller.signal 在 runWorkflowEngineTask 内合流（两者任一
    // abort 都终止子进程），不再用 signal ?? controller 让外部 signal 旁路 controller。
    return this.runWorkflowEngineTask(record, opts, identity, signal, onEvent, stream);
  }

  /**
   * [resume 前置核实] 断点成员收敛事实查询：按成员绑定池找子代理（不按 stepIndex
   * 过滤——同名跨步续写复用同一绑定），再以**内存存活态**判「仍在收敛」：存活谓词
   * 为域占用判据 `status === "running" && stopReason === undefined`（带停因的 running
   * 是回合落定展示态而非在途；与 resume 链 inFlight 判据同源，但不调用会翻边改写
   * 记录的 resumeClosed，保持纯查询零副作用）。在途 finalize（已置 idle 但终态收尾未跑完）
   * 同样判未释放，防止 finalize IO 窗内 resume 撞上旧 finalize 覆写。本进程持有的在途子代理恒在内存
   *（archive 才移出），磁盘 stale-running（崩溃/异进程残留）交派发链冷查的异进程
   * 探针裁决，本查询不越权猜测（判了就会把可重生的断点永久锁死）。返回仍在收敛的
   * 名字子集；引擎据此 fail-fast 拒 resume（零计时，成员收敛后重发 resume 即可）。
   */
  async findRunningMembers(parentRunId: string, names: readonly string[]): Promise<string[]> {
    const running: string[] = [];
    for (const name of names) {
      const subagentId = await lookupMemberSubagentId(parentRunId, name, this.memberReusePoolIo);
      if (subagentId === undefined) continue;
      const memory = this.deps.peekMemberMemory(subagentId);
      const inFinalize = this.deps.hasInFlightFinalize?.(subagentId) === true;
      if (inFinalize || (memory !== undefined && memory.status === "running" && memory.stopReason === undefined))
        running.push(name);
    }
    return running;
  }

  /**
   * run 非 running 边沿释放成员复用内存缓存（纯内存释放；权威绑定在 run log 事件流，
   * 后续 resume 首次 lookup 会经 ensureLoaded fold 重建，不丢续写绑定）。
   */
  clearMemberReusePoolForRun(parentRunId: string): void {
    void clearMemberReusePool(parentRunId, this.memberReusePoolIo);
  }

  private async tryResumeWorkflowMember(
    parentRunId: string,
    memberName: string,
    opts: AgentCallOpts,
    identity: ResolvedIdentity,
    signal: AbortSignal | undefined,
    onEvent?: (event: AgentEvent) => void,
    stream?: AgentStreamSink,
    stepIndex?: number,
  ): Promise<WorkflowAgentResult | undefined> {
    const memberSubagentId = await lookupMemberSubagentId(parentRunId, memberName, this.memberReusePoolIo);
    if (memberSubagentId === undefined) return undefined;
    const resumed = this.deps.resumeMemberRecord(memberSubagentId);
    if (resumed.kind === "resumed") {
      // 复用路径同样先把成员绑定写进当前 attempt 的 step.bound 再调引擎 run（在 resume register 前裁决可否跑）。
      const bound = await RunRepository.writeStepBound(parentRunId, stepIndex, resumed.record.id);
      if (!bound) {
        return mapToWorkflowAgentResult(await this.deps.finalizeAborted(resumed.record), resumed.record.id);
      }
      // [subagent-model-switch §6.6 复活重新盖章] 重派视作新一回合启动：复活命中
      // 后、引擎调用前，以最新解析产物（identity——派发侧覆写已把覆盖写进
      // 解析输入，含第 0 层短路语义）重新盖章 model / thinkingLevel。不变量 1
      // 的例外边界（重派 = 新一回合启动的盖章动作）；切换操作本身仍永不改写
      // record.model（不变量 5 不受影响）。interrupted 后 resume 的重派步骤恰是
      // 复活路径高发区——旧盖章值在此被最新解析产物替换，spawn argv 与盖章一致。
      restampRecordModel(resumed.record, identity.resolved);
      // [复活登记] 同名成员复用 = 同一子代理重新进入运行态：pending 注册必须补发
      //（resumed 申报，差集按世代抵消重新计入；collectRootId 取子代理自带的
      // parentRunId，归并口径与首登一致）。发射缝 = 本汇合点（内存翻活与冷查重建
      // 两形态在此收敛，单发射点防双发）；配对注销 = 成员回合终局（settleWorkflowRecord
      // → finalizeRecord 的 emitUnregister）。经 NotifyHost 语义级方法装配载荷
      //（collectRootId 归并约定单点）。
      this.deps.getNotifyHost().emitPendingResumeRegister(resumed.record);
      const effectiveSignal = signal ?? resumed.record.controller?.signal;
      return this.runWorkflowEngineTask(
        resumed.record,
        opts,
        identity,
        effectiveSignal,
        onEvent,
        stream,
        { subagentId: resumed.record.id, resume: resumeAnchorOf(resumed.record) },
      );
    }
    if (resumed.kind === "inFlight") {
      // run 内名唯一（zcode 对齐语义）——同名成员上一代尚未释放前不能开新写者（同一
      // session 文件双写），fail-fast 拒绝（脚本观察到本 call 失败，已飞成员不受影响）。
      // 两种真实成因都写进文案：脚本并行同名调用，或 resume 重派断点步时上一代成员
      // 仍在收敛（正常 resume 流程已在写盘前核实释放，走到这里的多是核实与派发之间
      // 的窄窗）——恢复动作按成因二选一，不再误导为单一「两个 agent() 在飞」。
      throw new Error(
        `workflow member "${memberName}" (record ${memberSubagentId}) is still running — a member with the same name must release before a new generation starts (zcode-aligned name uniqueness). ` +
        `If this call is a parallel same-name dispatch, await the in-flight call or use a distinct name (e.g. \`${memberName}-2\`); ` +
        `if it is a resume redispatch of an interrupted step, the previous generation member is still converging: re-issue the resume after it settles.`,
      );
    }
    // missing：池命中但子代理不可达（磁盘被清等实施外损耗）——按未命中降级
    // 新建 + warn 留痕（决策 9「fold 后仍缺项 → 未命中新建 + warn」的落点；
    // 登记的换绑 warn 与本 warn 共同留痕）。
    logger.warn(
      `[subagents] member reuse pool hit for run ${parentRunId} (name "${memberName}" → ` +
      `record ${memberSubagentId}) but the record is not recoverable — dispatching a new ` +
      `member instead (conversation history of the old record is lost).`,
    );
    return undefined;
  }

  

  
  
  private resolveWorkflowModelSource(
    opts: AgentCallOpts,
    agentConfig: AgentConfig | undefined,
  ): SubagentModelSource {
    return opts.model !== undefined
      ? "explicit"
      : (agentConfig?.model !== undefined ? "frontmatter" : "default");
  }

  private async resolveWorkflowIdentity(
    opts: AgentCallOpts,
    execOpts: ExecuteOptions,
    agentConfig: AgentConfig | undefined,
    parentRunId: string,
    inheritThinkingLevel?: string,
  ): Promise<ResolvedIdentity> {
    const { trail: tierTrail, miss: tierMiss } = await this.expandCallTierRef(opts, execOpts, parentRunId);
    try {
      if (opts.thinkingLevel === undefined && inheritThinkingLevel !== undefined) {
        opts.thinkingLevel = inheritThinkingLevel;
        execOpts.thinkingLevel = inheritThinkingLevel;
      }
      execOpts.modelSource = this.resolveWorkflowModelSource(opts, agentConfig);
      const declaredModel = opts.model ?? agentConfig?.model;
      if (declaredModel !== undefined) {
        const modelService = this.deps.getModelService();
        assertModelInCatalog(declaredModel, modelService.getModelRegistry(), {
          source: "workflow agent call",
          scopedAllowList: modelService.getScopedModels(),
        });
      }
      return await this.deps.resolveIdentity(execOpts);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (tierTrail !== undefined) throw new Error(`${tierTrail}\n${reason}`);
      if (tierMiss !== undefined) {
        throw new Error(`${tierMissHintLine(tierMiss.raw, tierMiss.availableTierIds)}\n${reason}`);
      }
      throw err;
    }
  }

  private async expandCallTierRef(
    opts: AgentCallOpts,
    execOpts: ExecuteOptions,
    parentRunId: string,
  ): Promise<{ trail?: string; miss?: TierMissFallthrough }> {
    if (opts.model === undefined || opts.model.includes("/")) return {};
    const resolution = this.deps.getModelService().resolveTierRef(
      opts.model,
      await this.deps.getRunMainSessionId(parentRunId),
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

  

  /**
   * EngineRunContext 组装（[D4] 身份信封 + [H2 W3] stream 缺省继承 + 会话根/run resume
   * 可选键——条件展开收拢单点，执行核只管编排）。
   */
  private buildRunContext(
    record: SubagentState,
    signal: AbortSignal,
    effectiveResolved: ResolvedIdentity["resolved"],
    observedEvent: (event: AgentEvent) => void,
    effectiveStream: AgentStreamSink | undefined,
    resume: PiRunContext["resume"] | undefined,
  ): PiRunContext {
    return {
      subagentId: record.id,
      ...(record.slug !== "" ? { identity: { slug: record.slug, startedAt: record.startedAt } } : { identity: { startedAt: record.startedAt } }),
      ...(isNoAskActive() ? { noAsk: true } : {}),
      ...(canCallHostBridge("child-bootstrap") ? { hostBridgeRequired: true } : {}),
      signal,
      ctxModel: effectiveResolved.model,
      onEvent: observedEvent,
      ...(effectiveStream !== undefined ? { stream: effectiveStream } : {}),
      ...(this.mainSessionId !== null && this.mainSessionId !== ""
        ? { mainSessionId: this.mainSessionId }
        : {}),
      ...(record.sessionFile !== undefined ? { sessionFile: record.sessionFile } : {}),
      ...(resume !== undefined ? { resume } : {}),
      askUser: this.deps.getUiRequestHandler(),
      hostBridge: this.deps.getHostBridgeCallbacks(),
      sendRawStdout: this.deps.getSendRawStdout(record.id),
    };
  }

  /**
   * 任务声明组装：opts 直传（D6 合流——AgentCallOpts 即 EnginePort 任务形状，SAR 同款
   * 零映射），model 覆写为子代理留痕词形（resolveIdentity 解析产物，与
   * runAndFinalize 的 taskSpecWithModel 同源权威；二次咨询命中时 = 重盖章后的
   * 覆盖词形）。[F1-17] pi 路径同步携带解析链最终产物档位（§6.2「跨回合档位以
   * 解析链为准」的执行通道落地——此前档位只进盖章留痕，argv 无档位 = 执行用
   * 引擎自身缺省，与「用户覆盖赢」总则相悖）：调用参数未显式带档位时用解析产物
   * 值，显式档位优先（候选链最高层语义保持）。zcode 路径不动（引擎自治）。
   */
  private buildTaskSpec(
    opts: AgentCallOpts,
    record: SubagentState,
    effectiveResolved: ResolvedIdentity["resolved"],
  ): AgentCallOpts {
    return {
      ...opts,
      ...(record.model !== undefined ? { model: record.model } : {}),
      ...(effectiveResolved.thinkingLevel !== undefined &&
      opts.thinkingLevel === undefined
        ? { thinkingLevel: effectiveResolved.thinkingLevel }
        : {}),
    };
  }

  /**
   * executeWorkflowAgent 的执行核（acquire 后主体 + finally 回收）。八步迁移 ④⑤⑥⑦
   * 的落点：
   *   ④ 事件转发（observedEvent 单点；subagentId = record.id——真实子代理在 store）；
   *   ⑤ run 级 signal 直通（原 mergeRunSignals 的 timeoutMs 墙钟合流已删）；
   *   ⑥ spawned-children 注册（dispose killAll 收割兜底，键 = record.id——dispose
   *      通道按进程组终止整组的语义保留，宿主停机/引擎退役场景触发）。
   * 池 = DefaultConcurrencyPool 共享（acquirePoolOrFinalize 同链，D3）；成功收尾 =
   * settleOneShotTurn 顶部 D7 origin 分支（closed/gc 立即终态化）。stream 实参
   * 缺省时自构 createBackgroundStream（设计 D2「streaming 由 service 派发路径既有
   * 通道承载」——widget 通道收敛点，kickOffChatTurn 同款策略，见函数体注释）。
   */
  async runWorkflowEngineTask(
    record: SubagentState,
    opts: AgentCallOpts,
    identity: ResolvedIdentity,
    signal: AbortSignal | undefined,
    onEvent?: (event: AgentEvent) => void,
    stream?: AgentStreamSink,
    
    resume?: PiRunContext["resume"],
  ): Promise<WorkflowAgentResult> {
    // [H2 W3 must-fix] stream 实参缺省时自构 background stream——设计 D2「streaming
    // 由 service 派发路径既有通道承载」的实体落点：W3 切换后 pump 不再构造
    // SubagentStream（旁路子代理族退役），workflow agent 的 text_delta widget 通道
    // 在 service 侧收敛，与 kickOffChatTurn 的 createBackgroundStream 完全同款
    //（含 H1 widget 退役策略：GUI+control 激活停发私货 / TUI·未激活原样创建 / sink
    // 未注入降级 undefined——照单继承 chat 域现行策略，非行为变化）。显式传 stream
    // 时用传入值（测试注入点保留）。创建先于池 acquire（kickOffChatTurn 同序：
    // acquire 失败早退时 stream 尚未 onDelta，无 widget/timer 副作用可泄漏）。
    const effectiveStream =
      stream ?? createBackgroundStream(record.id, this.deps.getStreamSink(), this.deps.getUiObservability().getMode());
    // 外部 signal 与 record.controller.signal 合流：外部 signal 在场时不再旁路
    // record.controller（dispose 的 abortRunningControllers / cancel 经 controller 生效）。
    const mergedRunSignal = mergeAbortSignals([signal, record.controller?.signal]);
    const runSignalSignal = mergedRunSignal.signal;
    const pooled = true; 
    let acquired = false;
    if (pooled) {
      const acquireFailure = await this.deps.acquirePoolOrFinalize(record, runSignalSignal, PRIORITY_BACKGROUND);
      // [conformance MF-6] 失败早退路径同样透传子代理 id（本调用子代理已创建在册）。
      if (acquireFailure !== undefined) {
        mergedRunSignal.cleanup();
        return mapToWorkflowAgentResult(acquireFailure, record.id);
      }
      acquired = true;
    }
    // [R3 写点 CAS] 派发期捕获回合期望元组（与结算透传同一元组）。
    const turnExpectation = {
      reopenGeneration: record.reopenGeneration ?? 0,
      turn: record.turnIndex ?? 0,
    };
    try {
      const observedEvent = (event: AgentEvent): void => {
        // [H2 A3 修复] live reducer 喂入恢复：W3 删 inproc pi 引擎时，原
        // engines/pi/session-runner.ts agentEvent 出口的 updateFromEvent(record, event)
        // 一并消失，协议化 service 侧未重建——record.turns/totalTokens 在 live 通路
        // 零喂入，终态 entry 落盘同为 0（Gate B A3：workflow agent 实际消耗 LLM 而
        // 子代理恒 0）。此处恢复 workflow 域喂入：reducer 与 SDK agent-event-reducer 的
        // updateFromEvent 同源，live ≡ replay 构造性成立；事件序 = 引擎协议事件序，
        // message_end(usage) 携带 token 增量。
        updateFromEvent(record, event);
        onEvent?.(event);
      };

      // 生效解析产物由 identity 单源给出（run 级覆盖已归新域引擎，派发侧不再二次咨询）。
      const effectiveResolved = identity.resolved;
      const runCtx = this.buildRunContext(
        record,
        runSignalSignal,
        effectiveResolved,
        observedEvent,
        effectiveStream,
        resume,
      );
      const taskSpec = this.buildTaskSpec(opts, record, effectiveResolved);
      const spawnParams = buildSpawnRunParams(taskSpec, runCtx);
      const outcome = toAgentOutcome(
        await this.deps.getRunnerPort().run(
          {
            ...spawnParams,
            ...(record.parentRunId !== undefined ? { parentRunId: record.parentRunId } : {}),
          },
          buildSpawnRunCallbacks(runCtx),
        ),
      );
      const result = this.deps.outcomeToAgentResult(record, outcome);
      // D7 收尾（aborted 判合并后 signal——外部 signal 或 controller 任一 abort 均为真）。
      // [R3 A10] 透传期望元组与引擎回报的本次回合 pending ids。
      await this.deps.settleOneShotTurn(record, result, runSignalSignal.aborted === true, turnExpectation, outcome.bashPendingTaskIds);
      // [conformance MF-6] 子代理 id 随结果透传（运行日志 step 事件 memberSubagentId 的数据源）。
      const wfResult = outcomeToWorkflowResult(outcome, record.id);
      return wfResult;
    } catch (err) {
      // swallow（不 re-throw）：脚本观察到合成 failed result 而非异常（引擎死亡
      // engine_crashed 同路）；子代理由失败路径立即终态化（finalizeFailed CAS →
      // finalizeRecord），不保持 running 态。
      // [P1b-1] 静默吞失败路径的终态写入已经 transition 体系收敛：deps.finalizeFailed
      // 内部改调 worker-message-pump 的 settleWorkflowRecord 单点（原直写对删除），
      // agent-settled 事件流由 pump call 完成链投递——失败不再绕过状态机体系无痕。
      const failed = await this.deps.finalizeFailed(record, err);
      // [conformance MF-6] 失败路径同样透传子代理 id（GUI 对失败成员的详情入口同链）。
      return mapToWorkflowAgentResult(failed, record.id);
    } finally {
      mergedRunSignal.cleanup();
      // 归还池槽（SAR 同序）。内构 stream 的 widget 清除（dispose）同经
      // releaseTurnResources 回收。
      this.deps.releaseTurnResources(record, pooled && acquired, effectiveStream);
    }
  }
}

