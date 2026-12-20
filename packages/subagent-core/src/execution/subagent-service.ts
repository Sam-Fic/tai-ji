// 执行编排 + 记录领域 Service（D4 按变化原因拆分后的编排核：execute/executeAndAwait 入口、
// record 生命周期、cancel）。通知簇 → notify-host.ts；回合末分流归 ConversationContinuation
//（[H1 U2] §3.4）；冷路径查询链 → cold-lookup.ts（[H1 U6] 原 cold-resurrect.ts 改名落位）。
// 上游：subagent-tool（execute/query/cancel）、TUI（onChange/collectRecords）。
// session_start 时经 initSession 注入 pi；modelRegistry/entries 归 ModelConfigService.initModel。

import type { AgentResult as WorkflowAgentResult, AgentCallOpts } from "../shared/agent-call-types.ts";
import { type ConcurrencyPool, UnlimitedConcurrencyPool } from "./assembly/concurrency-pool.ts";
// [R4] execution-record 消费（project/updateFromEvent）已随 run 域迁
// service/run-orchestration.ts（+ workflow-dispatch.ts 的 updateFromEvent）——壳内零消费。
// [R4] settleRoundToIdle（finalizeRoundToIdle wrapper）已随 run 域迁
// service/run-orchestration.ts——壳内零消费。
// [R4] ConversationContinuation 装配（continuations 队列 + continuationFor）已随
// Continuation 协作范围迁 service/chat-rounds.ts（2026-09-13 design-code-sync 接线）——
// 壳内零消费（装配侧 = ChatRounds deps）。
// [R1] 转发 getter 返回类型标注（值构造已迁聚合，仅 type 引用）。
import type { ExecutionNestingContext } from "./engine/common/nesting-guard.ts";
// [R4] mergeRunSignals / executeOptionsToEngineTaskSpec / SLUG_MAX_LENGTH / journal 接线 /
// capability 预检等消费已随 R4 域迁 service/run-orchestration.ts +
// service/workflow-dispatch.ts——壳内零消费（机制注释随消费主体迁移）。
import { setHostUiRequestEndpoint } from "./engine/host/host-ui-endpoint.ts";
import { disposeWorkflowWindowEngineState } from "./engine/routing.ts";
// [W6 宿主侧下沉 → W3 纯镜像] killAll / killRecord / register 三函数经
// spawnedChildren 状态镜像公共部分（engine/host/spawned-children.ts）——子进程活在
// 引擎进程内，本模块只做镜像记录（终止意图位），实际终止经协议 interact cancel/close。
// [R4] killRecordChildWithEscalation / registerSpawnedChildForRecord 消费已随 run 域迁
// service/run-orchestration.ts + workflow-dispatch.ts——壳内剩 markAllSpawnedChildrenDead
//（dispose 收割兜底）。
import { markAllSpawnedChildrenDead } from "./engine/host/spawned-children.ts";
// [R4] 引擎路由/registry/model-validation/engine-sdk 消费已随 run 域与 workflow 族迁
// 两个聚合文件——壳内零消费。
import { ManifestStore } from "./persistence/manifest-store.ts";
import { type ModelConfigService } from "./assembly/model-config-service.ts";
import type { AgentConfig, ModelInfo, ResolvedModel } from "./assembly/model-resolver.ts";
import { type NotifyHost, type PiLike, createNotifyHost } from "./notify/notify-host.ts";
import { createGroupTracker, runGroupSessionReconcile as runGroupSessionReconcileIn } from "./notify/group-assembly.ts";
import { sessionArtifactsDir } from "./assembly/session-artifacts-dir.ts";
import {
  isExcludedReconcileRecord,
  isReconcileCandidateRecord,
  NOTIFY_RECONCILE_SCAN_LIMIT,
  readSessionEntriesFromFile,
  resolveReconcileRecordEpoch,
} from "./notify/notify-reconcile.ts";
// [H1 U2] notify 门迁 notifier.ts（Continuation 双闸共用），此处 re-export 保持既有
// import 路径（测试消费方 `from "../subagent-service.ts"` 不变）。
export { notifyGateAllowsDelivery } from "./notify/notifier.ts";
import { getSubagentRecordsDir, getSubagentSessionDir } from "./assembly/path-encoding.ts";
import type { StatusFilter } from "./persistence/record-store.ts";
import { SubagentRecordStore } from "./persistence/record-store.ts";
// 注册表对账 sweep（initSession 挂点；绑定侧在 registry-reconcile/sweep-binding.ts
// ——变化原因独立）。
import { runPendingReconcileSweepForService } from "./registry-reconcile/sweep-binding.ts";
// [§1.4 修复批顺手修] SubagentStream 未使用导入删除（HEAD 既有 lint error，本文件
// 入暂存清单时 pre-commit 会拦）；StreamSink 仍被 streamSink getter 消费保留。
import type { StreamSink } from "./assembly/stream-sink.ts";
// [R4] state-marker（writeRecordBinding）已迁 run-orchestration；EngineSdkError/
// ResumeAnchor（引擎死亡分诊）已迁 run-orchestration。
import type { SubagentClosedReason } from "./domain/record-types.ts";
import type { SubagentSession, ModelOverride } from "./domain/record-model.ts";
import type { AgentEvent, CloseSubagentResult, ExecuteOptions, ExecutionHandle, RecordSnapshot, SubagentRecordView } from "./assembly/types.ts";
// [subagent-model-switch §7.2] setModel 编排（目标 5 壳接线——本体纯函数 + deps 装配）。
import type { ModelRef } from "@zhushanwen/subagent-engine-sdk";
import { SET_MODEL_NOT_ACTIVE_CODE } from "@zhushanwen/subagent-engine-sdk";
import { setModel } from "./service/model-switch.ts";
import type { ModelSwitchTarget, SetModelReply } from "./service/model-switch.ts";
// [subagent-model-switch §7.4 生产接线] run 级全切聚合（runAggregate 通道本体）+ 三
// 通道生产实现（run 非终局判定 / 已受理成员清单 / 成员到引擎的转发——本体在
// model-switch-wiring.ts，壳装配段单行委托）。
import { runModelSwitchAggregate } from "./service/run-model-switch-aggregate.ts";
import {
  assertRunNotTerminalForSwitch,
  assertRunNotRunningForSwitch,
  listAcceptedMemberRunIdsForSwitch,
  persistRunOverrideForSwitch,
  resolveMemberEnginePortForSwitch,
} from "./service/model-switch-wiring.ts";
// [R4] ExecutionMode / ForkDepthExceededError / DEFAULT_AGENT_NAME / WorktreeHandle 消费
// 已随 run 域迁聚合——types import 收窄为转发签名所需类型范围。
// [R1] 转发 getter 返回类型标注（实例已迁聚合，仅 type 引用）。
import type { UiRequestObservability } from "./ui/ui-request-observability.ts";
import { WorktreeManager } from "./worktree/worktree-manager.ts";
// [H3/R6] 聚合范围接口类型声明（queries/chatActions 消费方 + 构造参数）外移支撑文件
// 后经 type-only import 消费（编译后擦除，与 bootstrap→壳的 SubagentService 值边
// 不构成值环）。
import type {
  SubagentChatActions,
  SubagentQueries,
  SubagentServiceInit,
} from "./service/service-bootstrap.ts";
// [H3/R6] ENV_SELF_RECORD_ID 常量 SSOT 归位常量叶子文件（D-R3-2 兑现，原随域 #2
// 聚合声明）——壳 reconcile sweep 装配闭包判据消费。
import { ENV_SELF_RECORD_ID } from "./service/service-constants.ts";
// [H3/R1] 域 #2 聚合（session 注入 + ALS/嵌套身份基线）——壳经转发 getter/方法透传，
// 对外签名零变化。
// [subagent-message-steer] 忙时受理承诺队列（init 端口 → 队列装配单点）。
import { ChatDeliveryQueue, type ChatDeliveryStorePort, type ChatMessageDeliveryForm } from "./service/chat-delivery-queue.ts";
import {
  disposedUiRequestStub,
  SessionBaselines,
  type SubagentServiceSessionInit,
} from "./service/session-baselines.ts";
// [H3/R3] 域 #3/#4/#8/#10/#11/#13/#17/#18 聚合（record 读建两侧 + 终态迁移写侧）——壳经
// 转发方法透传，对外签名零变化。[计划变更 D-R3-1] G1 ≤700 与八域体量（833 物理行）
// 冲突，拆两文件（dev agent 停线报告、主 agent 核验追认）：record-access.ts（#3/#8/#10/#13 读建两侧）+ record-lifecycle.ts
//（#4/#11/#17/#18 终态写侧，D5/H4 落点）；两聚合组间零互调零 import，壳分别装配。
// [R4] ResolvedIdentity 的壳内消费（R3 过渡转发签名）已删——type import 随删转发清零。
import { RecordAccess } from "./service/record-access.ts";
import { RecordLifecycle } from "./service/record-lifecycle.ts";
// [U4 pi-workflow-run-resource-model] WorkflowDispatchDeps.reviveMemberRecord 的装配
// 依赖：冷查重建链（chat message 冷复活同源原语）+ 内存 idle 翻边原语 + 通道产物类型。
import { coldLookupForAction, type ColdLookupDeps } from "./assembly/cold-lookup.ts";
import { resurrectClosed } from "./persistence/execution-record.ts";
import type { MemberReviveOutcome } from "./service/workflow-dispatch.ts";
// [subagent-model-switch §6.2 读取规则 / §7.5 覆盖持久化行（U4b 接线）] workflow 域
// 覆盖的 miss 重建读侧（scanRunEvents）与 run 覆盖事件的折叠单点
// （latestModelOverride）。折叠语义消费方单点（「消费方单点 latestModelOverride」）
// 优先于拆边纪律——手写折叠即双轨；本体与 scanRunEvents 同在
// persistence/run-event-journal.ts（同域读侧折叠原语），直连同址。
import {
  latestModelOverride,
  latestWorkflow2ModelOverride,
  scanRunJournalWithReadStatus,
  wf2RunRootSessionId,
} from "./persistence/run-event-journal.ts";
// [H3/R4] 域 #6/#7/#12/#14/#15 聚合（run 域执行编排）+ [D-R4-1] 拆分的 workflow 族
// 聚合（executeWorkflowAgent 派发链）+ [2026-09-13 design-code-sync] 拆出的 chat 域
// 回合编排聚合（Continuation 协作范围 + kickOffChatRound 族）——聚合组间零互调零
// import（跨文件协作经壳 deps 闭包，G2「经壳编排」形态），壳分别装配、经转发方法
// 透传，对外签名零变化。
import { ChatRounds } from "./service/chat-rounds.ts";
import { RunOrchestration } from "./service/run-orchestration.ts";
import { WorkflowDispatch } from "./service/workflow-dispatch.ts";
import type { AgentStreamSink } from "../shared/agent-stream.ts";

// [R6] 聚合范围接口类型声明（SubagentQueries / SubagentChatActions / SubagentServiceInit）
// 已外移支撑文件 service/service-bootstrap.ts——壳经 type-only import 消费（编译后
// 擦除），bootstrap→壳仅存的 SubagentService 值边（构造依赖）
// 不构成值环（壳对 bootstrap 零 re-export）。

// [v4 A-1] EPIPE 连续失败计数器在 stdin-writer.ts（stdin 错误域，避免 session-runner
// 反向 import 本文件 helper 产生循环依赖）。同步路径（PiEngine 热路径投递，D2 协议知识
// 下沉后）与异步路径（session-runner child.stdin.on('error')）共用 stdin-writer 的同一计数器。

// [R1] disposedUiRequestStub（dispose 后 stub UI handler，含背景/降级语义注释）已随
// 域 #2 聚合迁至 service/session-baselines.ts——壳 dispose 应答端替换经顶部 import 消费。

/** UI streaming sink 的最小接口（ctx.ui.setWidget 的 duck-typed 子集）。
 *  session_start 时从 ctx.ui 注入，background 执行期间用于把合并后的 text_delta
 *  通过 setWidget 通道转发到 RPC stdout（不经 sendMessage 的持久化路径）。 */
export type { StreamSink } from "./assembly/stream-sink.ts";

// pi 依赖端口类型 re-export：测试侧 mock PiLike 历来从本模块取（与 StreamSink 同构的门面模式）
export type { PiLike } from "./notify/notify-host.ts";

/** session_start 注入参数（session 级）。
 *  [R1] 接口本体已迁 service/session-baselines.ts（唯一消费者 SessionBaselines.initSession）；
 *  此处类型别名 re-export 保持既有导出符号名侧（外部 `from "./subagent-service.ts"` 消费零改动）。 */
export type { SubagentServiceSessionInit };


// [R1] 跨进程身份贯穿 env 名常量（ENV_ROOT_SESSION_ID / ENV_DEPTH / ENV_ROOT_CWD，
// 含 [MF-3] 注释）SSOT 已随域 #2 聚合迁至 service/session-baselines.ts；[R6/D-R3-2]
// ENV_SELF_RECORD_ID 因跨聚合消费（record-access）归位 service/service-constants.ts
// 常量叶子文件——壳经顶部 import 消费（reconcile sweep 装配闭包的判据）。
// [collect 退役] 原 SETTLED_RESCAN_LIMIT 常量（域 #5 sync 批 settled 有界重扫——
// 唯一消费主体 armSettledRescan）已随批机制整体删除。
// [R3] ResolvedIdentity 接口本体（resolveIdentity 产物）已随读建两侧迁
// service/record-access.ts——壳经顶部 type import 消费（R4 领地 execute/executeAndAwait/
// workflow 派发链的局部类型标注不变）。

/**
 * 执行编排 Service。进程级单例。
 *
 *   session_start:
 *     1. modelService = getModelConfigService() ?? new ModelConfigService({cwd, agentDir})
 *     2. service = getSubagentService() ?? new SubagentService({cwd, modelService})
 *     3. modelService.initModel({modelRegistry, sessionId, entries})
 *     4. service.initSession({pi, sessionId})
 *
 *   session_shutdown:
 *     service.dispose()
 *
 * 第三宿主不经 session_start 流程时改用 `new SubagentService(init)` 参数注入直构
 * （原 createSubagentService 薄包装工厂已随 2026-09-13 barrel 收窄删除，全仓零消费）。
 *
 * @experimental execution 运行时侧（设计 docs/design/subagent-core-sink-design.md（已删，git 可追溯） §3.3 D6）：
 * 一个 minor 周期内允许签名微调，稳定后转常规 semver 承诺。
 */

export class SubagentService {

  // ── 域 #1 依赖装配（壳组合根；R1-R4 抽取后留壳）（R0 重排）──

  private readonly pool: ConcurrencyPool;
  private readonly store: SubagentRecordStore;
  private readonly modelService: ModelConfigService;
  private readonly cwd: string;
  private readonly worktreeManager: WorktreeManager;
  private readonly getMainSessionFile: (() => string | undefined) | undefined;
  /**
   * [subagent-message-steer] 忙时受理承诺存储端口工厂（init 透传；缺席 = busy 回落
   * v13.1 D1 忙时拒绝）。仅 createChatDeliveryQueue 装配点消费。
   */
  private readonly createChatDeliveryStore: ((subagentId: string) => ChatDeliveryStorePort | undefined) | undefined;

  /** [D4-①] 通知簇 host 面（notifyComplete/notifyClosed/pending 注册注销 + notifier
   *  实例封装，原私有通知簇四方法与模块函数的搬移落点——notify-host.ts）。
   *  deps 惰性求值（pi/session 级状态运行时可变），行为与原 constructor 内
   *  createNotifier(this.piAdapter()) 逐字节等价。session_start revive，shutdown dispose。
   *  [collect 退役] 原 toNotifyRecord/notify/notifyBatch 随批路由的 host 导出中
   *  notifyBatch 已删——成功回合完成通知收敛为 notifyComplete 单通道。 */
  private readonly notifyHost: NotifyHost = createNotifyHost({
    getPi: () => this.pi,
    getIsIdle: () => this.isIdleFn,
    // [组交付覆盖位] 本进程派发者身份（组员抑制判据的 G4 比对段）：与下方
    // groupTracker.baselineRecordId 同式同源（execNesting 基线现取，惰性闭包）——
    // 通知漏斗静默与 tracker 边沿入表判据单源，防「组内成员单条通知漏出、对账又
    // 不排除」的通道间漂移。
    getBaselineRecordId: () => this.execNesting.baseline()?.recordId ?? undefined,
    // [u3 通知对账补投事实源装配] NotifyHostDeps.getReconcileSource 生产供给：
    // 全量 record（含终态、includeWorkflow=true——origin 排除位在 notify-reconcile
    // 判据内落位、真值表逐行可测）+ 主 session entries 读取（送达痕迹/投递日志两
    // 事实源）。惰性闭包（session 级状态运行时可变——mainSessionFile initSession
    // 注入；字段初始化器闭包先例 = 上方 getPi）。接线说明与缺席语义见 notify-host.ts
    // 头注与 notify-reconcile.ts 文件头。
    getReconcileSource: () => ({
      listReconcileRecords: () =>
        this.queries.collectRecords(NOTIFY_RECONCILE_SCAN_LIMIT, "all", true).map((r) => {
          // [F1-13 结论 A] 世代透传：补投幂等键 `id[:epoch]` 与主路径同构 +
          // 送达痕迹/投递日志判据按世代匹配的判定输入。生产装配是 ReconcileNotifyRecord
          // 的构建点（SubagentRecordView 公开面不携带 epoch——notify 域自有投影类型承载）。
          // 提取成本收窄：预检同款判据（notify-reconcile 导出的同一纯函数，非第二套
          // 逻辑）先行——非候选 record（running 在途 / 排除位命中，含组交付覆盖位——
          // baseline 现取与漏斗 getBaselineRecordId 同源）零 fs 成本直落；
          // 候选集内存源 getMutable 命中也零 fs，仅磁盘重建候选读一次 `.events` fold
          // （对账低频边沿的毫秒级量级，与编排自身 readSessionEntries 同级）。
          if (!isReconcileCandidateRecord(r) || isExcludedReconcileRecord(r, this.execNesting.baseline()?.recordId ?? undefined)) return r;
          return {
            ...r,
            epoch: resolveReconcileRecordEpoch(r.id, {
              memoryEpochOf: (id) => this.store.getMutable(id)?.reopenGeneration,
              recordsDir: () => this.recordsDir(),
            }),
          };
        }),
      readSessionEntries: () => readSessionEntriesFromFile(this.mainSessionFile),
    }),
  });

  private readonly manifestStore: ManifestStore;

  /**
   * [subagent-domain-redesign §6.3 M2] 组跟踪器（成员表 + due 判定 + 交付触发；装配闭包
   * 本体在 notify/group-assembly.ts——壳行数门禁约束）。边沿入口 = store.setMemberEdgeObserver
   * 六原语发射；对账入口 = session_start。交付全同步（G6/ADR-0190，无队列无定时器）。
   */
  private readonly groupTracker = createGroupTracker({
    baselineRecordId: () => this.execNesting.baseline()?.recordId ?? undefined,
    readLedgerEntries: () => readSessionEntriesFromFile(this.mainSessionFile),
    fullRecordOf: (id) => this.getFullRecord(id),
    artifactsDir: () => sessionArtifactsDir(this.resolveStoreRootSessionId()),
    unregisterPending: (id, reason) => this.notifyHost.emitPendingUnregister(id, reason),
    getPi: () => this.pi,
  });

  /** [F1-18 / §6.2 读取规则] workflow 域覆盖重建负缓存（已扫无覆盖的 runId 集）：
   * 从未被切换过的 run 内存恒 miss，负缓存短路重复的 journal 全量重扫（派发热路径
   * 常态开销），形态先例 = member-reuse-pool loadedRuns（每 run 至多一次 scan 含
   * 空载登记）。只短路 journal 重扫、不遮蔽 setModelOverride 内存写——内存命中查询
   * 在前（getModelOverride 先查内存表），切换后内存表有值、负缓存永不触发。
   * 失效通道：journal model-override 帧落盘使「已扫无覆盖」登记为假——resume 写点
   * 经 applyRunOverrideProjection 写入 journal 记录后作废（F1-18 修复；修复前零失效点，resume
   * 显式 model 被 stale 登记遮蔽至进程重启）。 */
  private readonly overrideRebuildNegativeCache = new Set<string>();

  /**
   * [D6 #7a] records 目录晚绑定取值（rootSessionId 树内分区，与 manifestStore 同源
   * 同一推导）——屏障失败 warn 带 manifest 文件路径用（ManifestStore.dir 私有，此处
   * 不破封装另存同源值；漂移由构造点同语句闭包保证不发生）。
   */
  private readonly recordsDir: () => string;

  /**
   * [T1/PS-9] subagent sessionDir（getSubagentSessionDir 晚绑定推导，与 store 同源
   * 同一 rootSessionId）。传给 doFinalizeRecord 的 FinalizeDeps.sessionDir——record
   * .sessionFile 缺失时 finalize 用它做磁盘 identity 反查（marker/alive 清理的依据）。
   */
  private readonly sessionsDir: () => string;

  /**
   * store/manifestStore 目录闭包的分区键（rootSessionId）：initSession 绑定（根进程
   * = 本 session id；子进程 = env 贯穿的真 ROOT）。initSession 前目录未定位——该窗口
   * 内无任何读写点可达（写面 assertReady 先拦；读面编排全部排在 initSession 内
   * sessionRootId 建立之后），命中即装配窗口外的异常调用，fail-fast 给恢复指引。
   */
  private resolveStoreRootSessionId(): string {
    const sid = this.sessionRootId ?? this.sessionId;
    if (sid === null) {
      throw new Error(
        "subagent store dir not resolvable: no session bound yet (before initSession). " +
          "Recovery: record writes/reads run only after session_start; check the caller is not invoking the subagent store during extension boot.",
      );
    }
    return sid;
  }

  constructor(init: SubagentServiceInit) {
    this.cwd = init.cwd;
    this.modelService = init.modelService;
    this.getMainSessionFile = init.getMainSessionFile;
    this.createChatDeliveryStore = init.createChatDeliveryStore;
    // [R1] 域 #2 基线聚合：进程级初值（uiRequestHandler / rootCwd env 推导）在聚合构造期
    // 落位；deps 全晚绑定闭包（构造期零求值——store/notifyHost 等后续才构造的依赖经闭包
    // 现读，形态先例 = D4 late-bound getter 与 notifyHost 装配闭包）。
    this.baselines = new SessionBaselines(
      { cwd: init.cwd, uiRequestHandler: init.uiRequestHandler },
      {
        // [D4 late-bound getter `() => ({pi, disposed, piGeneration})`] assertReady 断言状态现读：
        // pi（initSession 时点注入，经壳 getter 透传聚合，作废窗内聚合读侧降级 null——[§1.4 (a)]）
        // + disposed（壳旗标）+ piGeneration（绑定代际，随 initSession 注入递增）。
        readAssertState: () => ({ pi: this.pi, disposed: this._disposed, piGeneration: this.baselines.piGeneration }),
        // session 复活（initSession 内 revive 步骤回调）——旗标写点留壳（断言范围同源）。
        reviveDisposed: () => {
          this._disposed = false;
        },
        getStore: () => this.store,
        getNotifyHost: () => this.notifyHost,
        // [跨域编排回调] initSession 复活后编排（R3/R4 域方法；抽取后改指聚合显式接口）。
        recoverOrphans: () => this.recoverOrphansIfRootProcess(),
        runPendingReconcileSweep: () =>
          runPendingReconcileSweepForService(
            {
              getStore: () => this.store,
              getPi: () => this.pi,
              getMainSessionFile: () => this.mainSessionFile,
              getRootSessionId: () => this.resolveStoreRootSessionId(),
            },
            (process.env[ENV_SELF_RECORD_ID] ?? "") !== "",
          ),
        // [M2 组对账] session_start 旁挂（§6.3 唯一非边沿入口）——fold 重建 + 同一 due
        // 判定 + 幂等补投；见 groupTracker 字段注释与 runGroupSessionReconcile 实现。
        runGroupSessionReconcile: () => this.runGroupSessionReconcile(),
      },
    );
    // [W6 R3 MF-A] 壳侧应答端登记：cli 形态引擎经 host/askUser 反向请求消费（discovery
    // portFactory 构造 EngineClient 时读取该登记）。
    setHostUiRequestEndpoint(init.uiRequestHandler);
    // 用户裁决：子代理并发不限制（maxConcurrent 配置参数已删除）——池恒立即放行。
    this.pool = new UnlimitedConcurrencyPool();
    this.worktreeManager = new WorktreeManager(this.modelService.getAgentDir());
    // [session-store-layout-inversion D2/D3] 目录分区键 = rootSessionId（session 存储
    // 树 `<root>/<rootSid>/subagents/`，随会话整树回收）。宿主进程构造期尚无
    // sessionId（initSession 才注入），/new /resume 换 session 后目录必须跟随——
    // 两套目录全部晚绑定闭包（store/manifestStore 消费点现取，构造期零求值）；
    // 子进程经 env 贯穿构造期即有 ROOT sid（sessionRootId getter 已同源推导）。
    // sessions 与 records 两套目录同源（同一 rootSessionId），否则同 record 的
    // session 文件与 manifest 分落两棵树，GC/重建互相找不到（不变量由同语句闭包
    // 保证）。
    const sessionsDir = () => getSubagentSessionDir(this.resolveStoreRootSessionId());
    const recordsDir = () => getSubagentRecordsDir(this.resolveStoreRootSessionId());
    this.sessionsDir = sessionsDir;
    this.recordsDir = recordsDir;
    this.manifestStore = new ManifestStore(recordsDir);
    // [U1 偏差 3 收尾 / D8 v7] 第 4 参 manifestDir 接线（与 manifestStore 同源同一
    // recordsDir，构造点同语句保证不漂移）：终态原语（markFinalized/markCancelled）
    // 的 manifest 面走 writeAtomicFileSync 同步落盘——停机窗
    // fire-and-forget 竞态构造性消灭；生产构造点恒传 manifestDir（见下方构造
    // 调用），缺省降级异步分支仅纯内存测试形态可达。
    this.store = new SubagentRecordStore(sessionsDir, this.manifestStore, this.pi ?? undefined, recordsDir);
    // [W4 发射点② / U5 收尾项②] settleRound 簿记⑧的 pending 注销闭包接线（唯一
    // 装配点——回合结束注销由 store 统一发射，调用方薄壳不再双轨重复发）。
    this.store.setPendingUnregister((id, status) => {
      // [M2] 组成员不登记成员级 pending（§6.2）——成员注销跳过（组级 pending 只在组交付
      // 时注销；listener 对未登记 id 的注销本就忽略，省 emit 免噪）。
      if (this.store.getMutable(id)?.groupId !== undefined) return;
      this.notifyHost.emitPendingUnregister(id, status);
    });
    // [复活登记] 回合开始（startRound）的 pending:register 补发接线——回合开始与簿记⑧
    // 的回合结束注销同点成对（回合在飞期间差集恒计入该 record，goal 防线判据有效）。
    // 发射缝选择依据（close / model-switch 冷查不发、防幻影登记）与全仓发射点清单
    // 见 notify-host.emitPendingReviveRegister 的接口注释。listener 侧对「id 仍活跃」
    // 的复活申报去重（同世重复广播），首回合不产生第二条 entry。
    this.store.setPendingReviveRegister((record) => this.notifyHost.emitPendingReviveRegister(record));
    // [subagent-domain-redesign §6.3 M2] 组边沿观察者接线（唯一注入点——六原语各一行
    // 发射；tracker 内部兜错，store 写链不中断）。tracker 的交付面（文件 + 通知 +
    // pending 注销）全同步，见 groupTracker 字段注释。
    this.store.setMemberEdgeObserver((record, edge) => this.groupTracker.onMemberEdge(record, edge));
    // [subagent-model-switch §6.2] 覆盖记录内存表的 miss 重建通道（读取规则：解析
    // 第 0 层读宿主内存表；内存 miss——主 agent 进程重启后首次解析——按域从持久化
    // 权威重建）。本闭包 = chat 域重建（执行记录链最新记录的 modelOverride 字段——
    // 事件流折叠派生视图——scanFile 补派生 + 冷复活水合的读侧）。workflow 域（runId 键）
    // 的 miss 重建 = deps.rebuildRunOverride 独立通道（journal 折叠 latestModelOverride
    // 单点，WorkflowDispatch 装配段注入），由 workflow-dispatch 派发链消费——注意
    // runId 键仍会先经本闭包（ModelConfigService.getModelOverride 对任意 miss 键调
    // rebuildOverride）：getFullRecord(runId) 查无（runId 非 record id，恒 undefined
    // 空手而归）后才由 rebuildRunOverride 走 journal 折叠，闭包被调用、只是对 runId
    // 恒 miss 不产生错值。
    this.modelService.setOverrideRebuild((key) => this.store.getFullRecord(key)?.modelOverride);
    // [R3] 域 #3/#8/#10/#13 聚合（record 读建两侧：孤儿恢复/查询派生视图/action 网关/身份解析
    // 与 record 创建）。deps 全晚绑定闭包（构造期零求值——store/manifestStore/modelService
    // 为 #1 留壳共享依赖经 getter 现读同一实例；sessionRootId/sessionId/mainSessionFile/
    // execNesting 为 #2 基线字段运行时可变态现读壳 getter）；assertReady 经壳转发方法
    // 现读（D4 下沉形态）。与 recordLifecycle 组间零 import（G2），壳分别装配。
    this.recordAccess = new RecordAccess({
      assertReady: () => this.assertReady(),
      getStore: () => this.store,
      getManifestStore: () => this.manifestStore,
      getModelService: () => this.modelService,
      getSessionRootId: () => this.sessionRootId,
      getSessionId: () => this.sessionId,
      getMainSessionFile: () => this.mainSessionFile,
      getExecNesting: () => this.execNesting,
    });
    // [R3] 域 #4/#11/#17/#18 聚合（[U5] 意愿动作写侧：dispose 批量收起/close 归档三路/
    // cancel 中断/finalize 簇——D5「store 与写侧入口的唯一宿主」，H4 落点）。跨聚合边
    // 收敛：C-5（onRecordFinalizedCleanup 汇聚点 + Continuation 队列清空，本体在壳
    // #14 协作范围）经 deps 回调。reconcile sweep 装配闭包调 finalizeRecord 经壳转发
    // 方法 late-bound 读取，装配点零改动。
    this.recordLifecycle = new RecordLifecycle({
      assertReady: () => this.assertReady(),
      getStore: () => this.store,
      getWorktreeManager: () => this.worktreeManager,
      getModelService: () => this.modelService,
      getNotifyHost: () => this.notifyHost,
      getSessionsDir: () => this.sessionsDir(),
      getPi: () => this.pi,
      // [R4 / C-5 兑现 / 2026-09-13 design-code-sync 接线] Continuation 协作范围本体
      //（continuations 队列 + onRecordFinalizedCleanup + abortAndClearQueue）已迁
      // ChatRounds 聚合——R3 装配时指向壳闭包的回调改指聚合显式接口（r0-inventory
      // 清单① C-5 收敛完成；聚合间零直写，G2）。
      onRecordFinalizedCleanup: (id) => this.chatRounds.onRecordFinalizedCleanup(id),
      abortContinuationRound: (id) => {
        this.chatRounds.abortContinuationRound(id);
      },
      // [v13.1 D1] 在途执行查询（close 忙时拒绝 vs 立即归档分流判据——activeRunId 权威）。
      hasActiveContinuationRound: (id) => this.chatRounds.hasActiveContinuationRound(id),
      // [v13.1 D1a] close 回执 pending:N（宿主注入承诺集计数；缺席 = 省略字段）。
      ...(init.countUnsettledDeliveries !== undefined
        ? { countUnsettledDeliveries: init.countUnsettledDeliveries }
        : {}),
      // [subagent-message-steer] close 回执 pending:N 的本通道分量（record.id 键承诺
      // 队列计数；端口缺席 = undefined → 与主通道分量同形省略字段）。
      countQueuedChatMessages: (subagentId) => this.createChatDeliveryQueue(subagentId)?.pendingCount(),
    });
    // [R4] 域 #6/#7/#12/#14/#15 聚合（run 域执行编排 + pool/worktree 资源；
    // [2026-09-13 design-code-sync] Continuation 协作范围已迁 ChatRounds，chat 域回合
    // 派发经下方 deps 回调编排）。deps 全晚绑定闭包（构造期零求值——#1 留壳共享依赖经 getter
    // 现读同一实例；R3 聚合显式接口直指 recordAccess/recordLifecycle，聚合间零私有
    // 互调 G2）。
    this.runOrchestration = new RunOrchestration({
      assertReady: () => this.assertReady(),
      getStore: () => this.store,
      getModelService: () => this.modelService,
      getCwd: () => this.cwd,
      getWorktreeManager: () => this.worktreeManager,
      getNotifyHost: () => this.notifyHost,
      getPool: () => this.pool,
      getSessionRootId: () => this.sessionRootId,
      getExecNesting: () => this.execNesting,
      resolveIdentity: (opts, pre) => this.recordAccess.resolveIdentity(opts, pre),
      resolveIdentityForEngine: (engine, engineModel, agent, agentConfig, opts) =>
        this.recordAccess.resolveIdentityForEngine(engine, engineModel, agent, agentConfig, opts),
      createRegisteredRecord: (identity, opts, mode, originFields, groupId) =>
        this.recordAccess.createRegisteredRecord(identity, opts, mode, originFields, groupId),
      buildEarlyFailedHandle: (record) => this.recordAccess.buildEarlyFailedHandle(record),
      finalizeRecord: (record, result, status, closedReason) =>
        this.recordLifecycle.finalizeRecord(record, result, status, closedReason),
      finalizeFailed: (record, err) => this.recordLifecycle.finalizeFailed(record, err),
      finalizeAborted: (record) => this.recordLifecycle.finalizeAborted(record),
      // [D3-A4 窗口键自管] executeAndAwait one-shot 窗口收尾（runAndFinalize 独占
      // 路径的 dispose 配对方——record origin=tool 不经 finalizeRun/ChatRounds 的
      // 窗口 dispose）。fire-and-forget：收尾释放是异步 best-effort（与 ChatRounds
      // 的 round idle dispose 同款 void 形态），失败留痕不阻塞 record 终态。
      disposeWindowEngine: (windowKey, reason, context) => {
        void disposeWorkflowWindowEngineState(windowKey, reason, context);
      },
      // [2026-09-13 design-code-sync 接线 / modeless 波1 四象限合并退化] 首回合派发回调
      //（本体在 ChatRounds——executeViaEngine 的唯一派发调用点经此编排，G2「经壳
      // 编排」；one-shot 直派回调随分支消亡删除）。
      startFirstChatRound: (record, opts) => this.chatRounds.startFirstChatRound(record, opts),
    });
    // [2026-09-13 design-code-sync 兑现] chat 域回合编排聚合（Continuation 协作范围 +
    // kickOffChatRound 族 + SP-5 升级 gate + Continuation 生命周期显式接口——自
    // RunOrchestration 拆出的第三文件，拆分缘起与边界见 chat-rounds.ts 文件头）。
    // deps 全晚绑定闭包（构造期零求值——#1 留壳共享依赖与 R3 聚合显式接口同
    // RunOrchestration 装配形态；RunOrchestration 协作回调经壳装配闭包指
    // runOrchestration 实例方法，后者构造在先、闭包惰性求值安全，G2「经壳编排」）。
    this.chatRounds = new ChatRounds({
      assertReady: () => this.assertReady(),
      getStore: () => this.store,
      getModelService: () => this.modelService,
      getCwd: () => this.cwd,
      getWorktreeManager: () => this.worktreeManager,
      getNotifyHost: () => this.notifyHost,
      getPool: () => this.pool,
      getPi: () => this.pi,
      // [§1.4 (a)] 回合结束收尾「句柄就绪」现读判定（本体 SessionBaselines.usablePiOrSkip）。
      waitForPiReady: (context) => this.baselines.usablePiOrSkip(context),
      getSessionRootId: () => this.sessionRootId,
      getStreamSink: () => this.streamSink,
      getUiObservability: () => this.uiObservability,
      finalizeFailed: (record, err) => this.recordLifecycle.finalizeFailed(record, err),
      finalizeAborted: (record) => this.recordLifecycle.finalizeAborted(record),
      archiveSubagent: (record, source) => this.recordLifecycle.archiveSubagent(record, source),
      taskSpecWithModel: (opts, model, thinkingLevel) =>
        this.runOrchestration.taskSpecWithModel(opts, model, thinkingLevel),
      outcomeToAgentResult: (record, outcome) =>
        this.runOrchestration.outcomeToAgentResult(record, outcome),
      settleOneShotRound: (record, result, aborted) =>
        this.runOrchestration.settleOneShotRound(record, result, aborted),
      writeBindingForRecord: (record) => this.runOrchestration.writeBindingForRecord(record),
      effectiveMaxConcurrentFor: (record) =>
        this.runOrchestration.effectiveMaxConcurrentFor(record),
      resolveChatEnginePort: () => this.runOrchestration.resolveChatEnginePort(),
      // [subagent-message-steer] 忙时受理承诺队列工厂（宿主注入端口转发；缺席 =
      // undefined → busy 回落 v13.1 D1 忙时拒绝）。
      getChatDeliveryQueue: (subagentId) => this.createChatDeliveryQueue(subagentId),
    });
    // [R4 / D-R4-1 拆分] workflow 族聚合（executeWorkflowAgent + runWorkflowEngineTask
    // + 类外派发 helper）——与 RunOrchestration 组间零互调零 import，跨文件协作
    //（池槽/终态收尾/outcome 映射/资源回收/port 解析/入口校验）经本装配闭包指回
    // runOrchestration 实例方法（G2「经壳编排」形态）。
    this.workflowDispatch = new WorkflowDispatch({
      assertReady: () => this.assertReady(),
      getExecNesting: () => this.execNesting,
      getModelService: () => this.modelService,
      // [U2 pi-workflow-run-resource-model] 窗口键透传——workflow 成员派发的 piEngine
      // 注入位携带 parentRunId（见 WorkflowDispatch.routeWorkflowEngine 注释）。
      resolveChatEnginePort: (windowKey) => this.runOrchestration.resolveChatEnginePort(windowKey),
      resolveIdentity: (opts) => this.recordAccess.resolveIdentity(opts),
      resolveIdentityForEngine: (engine, engineModel, agent, agentConfig, opts) =>
        this.recordAccess.resolveIdentityForEngine(engine, engineModel, agent, agentConfig, opts),
      createRegisteredRecord: (identity, opts, mode, originFields, groupId) =>
        this.recordAccess.createRegisteredRecord(identity, opts, mode, originFields, groupId),
      // [workflow2 resume 前置核实] 断点成员活态事实读取（内存 getMutable；WorkflowDispatch.
      // findRunningMembers 消费）。
      peekMemberMemory: (recordId) => this.store.getMutable(recordId),
      getNotifyHost: () => this.notifyHost,
      getStreamSink: () => this.streamSink,
      getUiObservability: () => this.uiObservability,
      getSessionRootId: () => this.sessionRootId,
      acquirePoolOrFinalize: (record, signal, priority) =>
        this.runOrchestration.acquirePoolOrFinalize(record, signal, priority),
      outcomeToAgentResult: (record, outcome) =>
        this.runOrchestration.outcomeToAgentResult(record, outcome),
      settleOneShotRound: (record, result, aborted) =>
        this.runOrchestration.settleOneShotRound(record, result, aborted),
      finalizeFailed: (record, err) => this.recordLifecycle.finalizeFailed(record, err),
      releaseRoundResources: (record, holdSlot, stream) =>
        this.runOrchestration.releaseRoundResources(record, holdSlot, stream),
      reviveMemberRecord: (subagentId) => this.reviveWorkflowMemberRecord(subagentId),
      // [subagent-model-switch §6.6② / U4b] 覆盖记录表接线（读取当前覆盖值）：
      // workflow 域作用域键 = parentRunId，读取通道 = U2 内存表单点（getModelOverride
      // ——内存命中直返 + chat 域同步重建闭包）。
      getModelOverride: (key) => this.modelService.getModelOverride(key),
      // [C-P8 成员派发锚定 / R1-N2] run 归属会话解析通道：run.created 首帧
      // rootSessionId（持久化权威，两级解析见 wf2RunRootSessionId）——成员派发的档位
      // 展开锚回 run 所属会话，不吃进程级会话切换串扰。
      getRunRootSessionId: (runId) => wf2RunRootSessionId(runId),
      // [§6.2 读取规则 / U4a 事件管线消费] workflow 域 miss 重建（主 agent 重启后
      // 首次派发）：run 事件流折叠产物 latestModelOverride 单点（「最新一条，覆盖旧
      // 覆盖值不叠加」，不变量 2）→ ModelOverride 词形转换 → 回填内存表（与
      // getModelOverride 的 rebuild 回填同语义，后续派发内存命中不再读 journal）。
      // resume 不带参数也吃持久化覆盖的管线终点（journal 覆盖事件 → 本折叠 → 派发
      // 侧覆写 / taskSpec 二次咨询 / 复活重盖章三个消费点）。
      rebuildRunOverride: async (runId) => {
        // [F1-18] 负缓存命中（已扫无覆盖）直接返回空，不再 scanRunEvents 重扫——
        // 从未切换过的 run 每次派发都经此处，重扫是派发热路径的重复 journal I/O。
        // 负缓存只短路 journal 重扫：切换发生时 setModelOverride 写内存表在前，
        // getModelOverride 内存命中先于本函数，负缓存不遮蔽任何内存写。
        if (this.overrideRebuildNegativeCache.has(runId)) return undefined;
        const scan = await scanRunJournalWithReadStatus(runId);
        const folded =
          scan.format === "wf2"
            ? latestWorkflow2ModelOverride(scan.events)
            : latestModelOverride(scan.events);
        if (folded === undefined) {
          // wf2 读失败 ≠ 合法空流（journal 损坏/IO 故障）：不登记负缓存，下次派发
          // 重扫自然重试——防止瞬态读故障把该 run 的覆盖重建永久短路。legacy 分支
          // 读失败直接上抛，同样走不到登记。
          if (!scan.readOk) return undefined;
          // 空载登记（成功读取且确认无覆盖）：后续派发不再重扫该 run 的 journal。
          this.overrideRebuildNegativeCache.add(runId);
          return undefined;
        }
        const override: ModelOverride = {
          ref: { provider: folded.model.provider, modelId: folded.model.modelId },
          ...(folded.thinkingLevel !== undefined ? { thinkingLevel: folded.thinkingLevel } : {}),
          setAt: folded.ts,
        };
        this.modelService.setModelOverride(runId, override);
        return override;
      },
    });
  }

  // [D4-①] 通知簇四方法（notifyComplete / notifyClosed / piAdapter / toNotifyRecord）
  // 与 emitPendingRegister / emitPendingUnregister 模块函数已整体搬移至 notify-host.ts
  //（本类经 this.notifyHost 消费；行为逐字节等价，搬移 + 依赖注入）。

  // ── 对外聚合范围（域 #0，壳终态保留 D3）（R0 重排）──

  /** [D4 查询范围聚合] 读模型消费方（壳 interface/ 视图与 tool 查询经此访问；
   *  纯委托——方法本体保留 private 实现不重写，行为逐字节等价）。 */
  readonly queries: SubagentQueries = {
    findRecord: (id) => this.findRecord(id),
    lookupRecordAnyState: (id) => this.lookupRecordAnyState(id),
    collectRecords: (limit, statusFilter, includeWorkflow) =>
      this.collectRecords(limit, statusFilter, includeWorkflow),
    // [H2 W1] parentRunId 查询入口：rootSessionFilter 口径与 private collectRecords 一致
    //（sessionRootId → sessionId → undefined 兜底），委托 store（不过滤 origin）。
    collectRecordsByParentRunId: (parentRunId, limit) =>
      this.store.collectRecordsByParentRunId(
        parentRunId,
        limit,
        this.sessionRootId ?? this.sessionId ?? undefined,
      ),
    getFullRecord: (id) => this.getFullRecord(id),
    onChange: (listener) => this.onChange(listener),
  };

  /** [D4 对话 action 面聚合] chat 域 message/close 消费方（壳 subagent-actions 经此访问；
   *  纯委托同上。引擎不经此——引擎边界走协议 converse，不回调宿主编排侧）。 */
  readonly chatActions: SubagentChatActions = {
    getRecordForAction: (id, opts) => this.getRecordForAction(id, opts),
    closeSubagent: (record, force) => this.closeSubagent(record, force),
    deliverChatMessage: (record, text, clientUuid) => this.deliverChatMessage(record, text, clientUuid),
  };

  /**
   * [subagent-message-steer] 忙时受理承诺队列工厂（init.createChatDeliveryStore →
   * ChatDeliveryQueue 装配单点）。每调用新实例——实例由 Continuation / 重放扫描
   * 持有，偏移表生命周期归属持有方（队列本体无共享内存态，重建安全）。
   */
  private createChatDeliveryQueue(subagentId: string): ChatDeliveryQueue | undefined {
    const store = this.createChatDeliveryStore?.(subagentId);
    return store === undefined ? undefined : new ChatDeliveryQueue(subagentId, store);
  }

  // ── 域 #2 SessionBaselines 聚合转发（R1 抽取；本体 execution/service/session-baselines.ts）──

  /** [R1] 域 #2 聚合实例：session 级基线状态（pi / session 身份 / fork ALS / 嵌套 ALS /
   *  UI handler 面）的唯一宿主与唯一写者（r0-inventory 清单① #13-#25 共 13 字段）。
   *  deps 全晚绑定闭包（装配见构造器），壳经下方 getter/方法透传，对外签名零变化。 */
  private readonly baselines: SessionBaselines;

  // 基线字段读路径透传（R1 打样模式 2·strangler 转发壳）：壳内既有 this.X 引用点零改动；
  // 写点已收敛聚合方法（D1 单写者），只 getter 无 setter = 壳侧只读。
  private get pi(): PiLike | null { return this.baselines.pi; }
  private get sessionId(): string | null { return this.baselines.sessionId; }
  private get mainSessionFile(): string | undefined { return this.baselines.mainSessionFile; }
  private get sessionRootId(): string | null { return this.baselines.sessionRootId; }
  private get streamSink(): StreamSink | null { return this.baselines.streamSink; }
  private get isIdleFn(): (() => boolean) | undefined { return this.baselines.isIdleFn; }
  private get execNesting(): ExecutionNestingContext { return this.baselines.execNesting; }
  private get rootCwd(): string { return this.baselines.rootCwd; }
  private get uiObservability(): UiRequestObservability { return this.baselines.uiObservability; }

  /** session_start 注入 pi + revive（modelRegistry/entries 归 ModelConfigService.initModel）。
   *  本体已迁 SessionBaselines.initSession（fork/exec 嵌套基线建立、复活与跨域编排时序
   *  逐行等价随迁）；壳纯转发，对外签名不变。 */
  initSession(init: SubagentServiceSessionInit): void {
    this.baselines.initSession(init);
  }

  /**
   * [§1.4 (a)] 显式作废 pi 句柄绑定（本体 SessionBaselines.invalidatePiBinding）。
   * 消费方 = reload / session 替换的 extension 事件分支（workflow-events.ts）：会话
   * 替换后旧句柄已失效（PS-30），reload 分支有意跳过 dispose（在途 run 交给 reload
   * 后 adoption 接管），但句柄可用性判定必须作废——杜绝替换窗内的回合结束收尾把失效
   * 句柄传进 pi 调用。不抛错。
   */
  invalidatePiBinding(reason: string): void {
    this.baselines.invalidatePiBinding(reason);
  }

  /**
   * [completion-signal-delivery V4b 入口③（A5 product-bug 修复）] 切回补强边沿对
   * subagent 域对账补投的转发入口：消费方 = base-tool-enhance 的
   * `__taiji_bg_reconcile__` handler（pi 命令名全局唯一，扩展侧经进程单例
   * getSubagentService() 判空调用）。转发到已装配的 NotifyHost 对账闭包——对账
   * 事实源（records 全量 + 主 session entries）与补投出口（notifier 投递管道）均
   * 在 host 内装配（NotifyHostDeps.getReconcileSource，u3 装配先例），扩展侧无法
   * 直构 deps，这是裁决允许的「装配实例转发」通道。单例缺席（session_start 前进程
   * 形态 / 无 subagent 域宿主）由调用方判空早退 = 对账不挂（缺席语义，非错误）；
   * 入口① session_start 与入口② agent_settled 在服务内自挂（revive / 订阅），不经
   * 本方法——扩展侧若对那两边沿转发会造成同边沿双派发。
   */
  runNotifyReconcileMaintenance(reason: string): void {
    this.notifyHost.runReconcile(reason);
  }

  /** [M2] 组对账（session_start 唯一非边沿入口；细节与错误处置见 group-assembly）。 */
  private runGroupSessionReconcile(): void {
    runGroupSessionReconcileIn(this.groupTracker, {
      recordsDir: () => this.recordsDir(),
      baselineRecordId: () => this.execNesting.baseline()?.recordId ?? undefined,
    });
  }

  /** [M2] 组快照只读访问（startHandler 回执 + 派发前上限校验读数；含已出册成员）。 */
  groupStats(groupId: string): { size: number; running: number } {
    return this.groupTracker.groupStats(groupId);
  }

  /**
   * [F6] 当前根 session id 的只读访问——引擎接线方（SAR 等）构造 EngineRunContext 注入
   * `ctx.sessionRootId`（pi 引擎 engine_open 归属键权威源）。initSession 后有值
   * （根进程 = 本 session id；嵌套 = env 贯穿的真 ROOT）。[D3+] 壳终态保留范围。
   */
  getSessionRootId(): string | null {
    return this.baselines.getSessionRootId();
  }

  /** UI streaming sink 只读访问（workflow 域消费）。[D3+] 壳终态保留范围。 */
  getStreamSink(): StreamSink | null { return this.baselines.getStreamSink(); }

  /** [D4 下沉] 就绪断言本体已迁聚合（late-bound getter 现读 pi/disposed，错误文案不变）；
   *  壳 9 个调用点经此转发。 */
  private assertReady(): void {
    this.baselines.assertReady();
  }

  // [collect 退役] 原域 #5 SyncCollectDomain 聚合（sync 批缓冲/E9 dispose 转移/
  // collectSync 配置读取/collectCoordinator 转发侧，含 recoverSyncCollectBatch 与
  // pendingSyncMemberCount/getCollectSyncDefault）已整体删除——批机制不再存在，
  // start 派发统一走 async 逐条通知路径。

  // ── 域 #3/#4/#8/#10/#11/#13/#17/#18 RecordAccess + RecordLifecycle 聚合转发（R3 抽取；
  // 本体 execution/service/record-access.ts + record-lifecycle.ts）──

  /** [R3] 读建两侧聚合实例（域 #3 孤儿恢复 / #8 查询范围 / #10 action 网关 / #13 身份解析与
   *  record 创建的唯一宿主）。deps 全晚绑定闭包（装配见构造器），壳经下方同名方法
   *  透传，对外签名零变化。[D-R3-1] 与 RecordLifecycle 拆分的计划变更见聚合文件头。 */
  private readonly recordAccess: RecordAccess;

  /** [R3] 终态迁移写侧聚合实例（域 #4 回收侧 / #11 close 三路 / #17 cancel / #18
   *  finalize 簇的唯一宿主——D5「store 与终态迁移入口的唯一宿主」，H4 落点）。
   *  deps 全晚绑定闭包（装配见构造器；C-5 跨域汇聚经回调），壳经下方同名方法透传，
   *  对外签名零变化。 */
  private readonly recordLifecycle: RecordLifecycle;

  // ── 域 #3 孤儿/manifest 恢复 聚合转发（R3 抽取；本体 execution/service/record-access.ts）──

  /** [R3] 孤儿终态恢复编排入口（baselines deps.recoverOrphans 回调消费点——initSession
   *  复活后编排，时序逐行等价随迁读建两侧）；壳纯转发，签名不变。 */
  private recoverOrphansIfRootProcess(): void {
    this.recordAccess.recoverOrphansIfRootProcess();
  }

  /** 启动恢复：manifest tmp 残留清扫（ADR-035；index.ts session_start 每次都调）。
   *  [U4c / D6] tmp 恢复已退役为**静默删除**——manifest 现为可丢可重建缓存（权威
   *  = `.state`，重建 = rebuildIndexes），promote 半写 tmp 的恢复语义失效；本入口
   *  只清残留（含 0 字节/半写形态）。本体已迁 RecordAccess（行为随 ManifestStore
   * 退役语义）；壳纯转发，对外签名不变。 */
  async recoverManifestTmpFiles(): Promise<{ deleted: number; recovered: number }> {
    return this.recordAccess.recoverManifestTmpFiles();
  }

  /**
   * [U4c / G1] 缓存降级重建通道（boot 全量路径）：manifest 与 sessions-index 均为
   * 可丢缓存，本入口在 boot revive 完成后（initSession 的孤儿恢复/重物化已收敛
   * 磁盘态）全量重建——幂等补缺（幸存 manifest 不覆写），失败静默降级不抛。
   * 语义细节见 SubagentRecordStore.rebuildIndexes（D5 三要素）。壳纯转发。
   */
  rebuildIndexes(): number {
    return this.store.rebuildIndexes();
  }

  // ── 域 #4 回收侧 聚合转发（R3 抽取；本体 execution/service/record-lifecycle.ts）──
  // [不采用其余方案的理由 #3] 回收清单显式归 RecordLifecycle——disposeAllRecords/onParentFork/
  // onParentNew 编排性关闭随终态写侧迁移；壳只保留时序编排（检查点③：
  // dispose 调用顺序与现状逐行等价，E9 先于批量 archive）。promoteSessionFileFromEngine
  // Handle（A 通道写点，清单②#1）为聚合内部互调成员，壳内零
  // 消费 → 零转发（R2 打样模式 2）。

  /** SP-4: 关闭所有活跃 record（dispose 编排 parent-shutdown 路径 + D3 对外面）。
   *  本体已迁 RecordLifecycle（三条回收路径 + manifest 补写 + 锚点提升时序逐行等价随迁）；
   *  壳纯转发，对外签名不变。 */
  disposeAllRecords(reason: SubagentClosedReason): number {
    return this.recordLifecycle.disposeAllRecords(reason);
  }

  /** SP-4: /fork 新 session 时清理旧 record（index.ts session_before_fork handler 触发）。
   *  本体已迁 RecordLifecycle；壳纯转发，对外签名不变。 */
  onParentFork(): number {
    return this.recordLifecycle.onParentFork();
  }

  /** SP-4: /new 创建全新 session 时清理旧 record（index.ts session_before_switch 触发）。
   *  本体已迁 RecordLifecycle；壳纯转发，对外签名不变。 */
  onParentNew(): number {
    return this.recordLifecycle.onParentNew();
  }

  // ── 域 #13 身份解析/record 创建（R3 抽取；本体 execution/service/record-access.ts）──
  // [R4] resolveIdentity / resolveIdentityForEngine / createRegisteredRecord /
  // buildEarlyFailedHandle 四转发已删（R3 过渡期消费方 = R4 域派发链，已随域迁
  // RunOrchestration/WorkflowDispatch，经 deps 装配闭包直指 recordAccess 聚合——
  // 壳内与全仓零剩余消费，删转发判据满足）。

  // ── 域 #8 查询范围 聚合转发（R3 抽取；本体 execution/service/record-access.ts）──
  // 消费方 = queries 聚合范围（D3 壳保留）+ Continuation handlers（R4 领地），壳保留
  // 转发方法 → 调用点零改动。

  /** 按 id 查内存 running record 的只读快照（G3-002 修复）。本体已迁 RecordAccess
   *  （assertReady 就绪门经 deps 现读）；壳纯转发，签名不变。 */
  private findRecord(id: string): RecordSnapshot | undefined {
    return this.recordAccess.findRecord(id);
  }

  /** [v8.5 A1/B] 全态查找（message 拒绝文案分流 + fork-from 源解析共用）。本体已迁
   *  RecordAccess；壳纯转发。 */
  private lookupRecordAnyState(id: string): SubagentRecordView | undefined {
    return this.recordAccess.lookupRecordAnyState(id);
  }

  /** 订阅 store 变更（widget/list requestRender）。本体已迁 RecordAccess；壳纯转发。 */
  private onChange(listener: () => void): () => void {
    return this.recordAccess.onChange(listener);
  }

  // [D4] listRunning 已删除：零生产调用方（TUI 计数经 collectRecords / notify-host 的
  // piAdapter 直调 store.listRunning 覆盖），唯一消费是初始空态单测——保留 store 层方法。

  /** 合并内存 + 磁盘 record（/subagents list + tool list 消费，按 rootSessionId 过滤）。
   *  本体已迁 RecordAccess；壳纯转发（默认参数在聚合侧保持同值）。 */
  private collectRecords(
    limit: number,
    statusFilter: StatusFilter = "all",
    includeWorkflow: boolean = false,
  ): SubagentRecordView[] {
    return this.recordAccess.collectRecords(limit, statusFilter, includeWorkflow);
  }

  /** [perf] 单 record 详情懒加载。本体已迁 RecordAccess；壳纯转发。 */
  private getFullRecord(id: string): SubagentRecordView | undefined {
    return this.recordAccess.getFullRecord(id);
  }

  // ── 域 #10 action 网关 聚合转发（R3 抽取；本体 execution/service/record-access.ts）──
  // coldLookupDeps 字段（清单① #30，唯一消费方 getRecordForAction 冷查分支）为聚合
  // 内部成员，壳内零消费 → 零转发；壳只保留 getRecordForAction 转发（chatActions 面 +
  // Continuation handlers 消费点）。

  /**
   * 按 id 查 record 并做归属校验（message/close action 的统一入口；含 SP-2 冷查复活
   * 与 v4 A-5 直接父校验）。本体已迁 RecordAccess；壳纯转发，签名不变。
   */
  private getRecordForAction(id: string, opts?: { allowReconnect?: boolean }): SubagentSession {
    return this.recordAccess.getRecordForAction(id, opts);
  }

  // ── 域 #11 close 三路 聚合转发（R3 抽取；本体 execution/service/record-lifecycle.ts）──
  // 消费点：closeSubagent（chatActions 面 + Continuation
  // handlers 装配回调）。cancelBackground / closeChatIdle 为聚合内部互调成员或已随
  // R4 域迁走（closeChatIdle 的 R3 过渡转发已删——消费方 continuationFor closeNow
  // 回调随域迁 RunOrchestration，经 deps 直指 recordLifecycle；壳内与全仓零剩余
  // 消费，删转发判据满足）。

  /**
   * close action 的统一行为分流（v13.1 D1：忙时拒绝 / force abort+归档 / 立即归档）。
   * 本体已迁 RecordLifecycle；壳纯转发，签名不变。
   */
  private closeSubagent(record: SubagentSession, force: boolean): Promise<CloseSubagentResult> {
    return this.recordLifecycle.closeSubagent(record, force);
  }

  // [v13.1 D1] closeAfterRound 挂起机制已整体退役：close 在途执行 = 忙时拒绝
  // （父重试 / force:true），无「回合结束再归档」消费点。

  // ── 域 #17 取消 聚合转发（R3 抽取；本体 execution/service/record-lifecycle.ts）──

  /** 取消 background record（[U5] cancel = 中断当前回合 settle，语义见 RecordLifecycle）。
   *  本体已迁 RecordLifecycle；壳纯转发，对外签名不变（D3 壳终态保留范围）。 */
  cancel(id: string): boolean {
    return this.recordLifecycle.cancel(id);
  }

  // ── 域 #6/#7/#12/#14/#15 RunOrchestration + WorkflowDispatch + ChatRounds 聚合转发
  //（R4 抽取 + 2026-09-13 design-code-sync 第三文件接线；本体 execution/service/
  // run-orchestration.ts + workflow-dispatch.ts + chat-rounds.ts，[D-R4-1] 拆分边界与
  // 偏差登记见聚合文件头）──

  /**
   * [U4 pi-workflow-run-resource-model 决策 7] workflow 成员 revive 通道
   * （WorkflowDispatchDeps.reviveMemberRecord 的壳装配本体，命中路径的「按 subagentId
   * 取 record + revive 持久化」）：
   * - 内存 getMutable 命中：原生 running（同名并行派发）= inFlight；idle（终态写
   *   失败等降级形态）经 resurrectClosed 翻回 running（翻边 + 终态遗留位清除单点）
   *   + register + transition entry 上报持久化；
   * - 内存 miss（D7 收尾即 archive 出内存的主形态）：冷查重建链 coldLookupForAction
   *   （chat message 冷复活同源——候选谓词 idle 覆盖归档成员，准入检查 = worktree
   *   丢失拒绝 + 异进程活实例探针 + 归属/直接父校验，防线零分叉）；rebuild 链内部
   *   含 markResurrected 翻边、register 与 entry 上报。
   * 归属校验语义与 message 冷复活一致：workflow 成员与 chat record 同一父链挂接
   * （createRegisteredRecord 同源），跨树/跨层成员本就不可达。
   */
  private reviveWorkflowMemberRecord(subagentId: string): MemberReviveOutcome {
    const memory = this.store.getMutable(subagentId);
    if (memory !== undefined) {
      if (memory.executionPhase === "running" || !resurrectClosed(memory)) {
        return { kind: "inFlight", record: memory };
      }
      this.store.register(memory);
      this.store.reportSessionTransition(memory);
      // [复活登记] 不在此发射——成员复用两形态（内存翻活 / 冷查重建）在调用方
      // tryReviveWorkflowMember 汇合后统一补发（见 workflow-dispatch 的复活登记注释），
      // 单发射点防双发。
      return { kind: "revived", record: memory };
    }
    const rebuilt = coldLookupForAction(this.memberColdLookupDeps, subagentId, true);
    if (rebuilt === undefined) return { kind: "missing" };
    return { kind: "revived", record: rebuilt };
  }

  /** [U4] 冷查重建链依赖（record-access.coldLookupDeps 的壳侧等价装配——聚合私有
   *  字段不可跨文件 import，晚绑定闭包同款形态；includeWorkflow:true 与冷查治理
   *  口径一致，防 workflow 成员被 origin 过滤滤掉）。 */
  private readonly memberColdLookupDeps: ColdLookupDeps = {
    findLightById: (id) => this.store.findLightById(id),
    collectRecords: (limit, statusFilter, rootFilter) =>
      this.store.collectRecords(limit, statusFilter, rootFilter, true),
    register: (record) => this.store.register(record),
    reportSessionTransition: (record) => this.store.reportSessionTransition(record),
    markResurrected: (record, wasClosed) => this.store.markResurrected(record, wasClosed),
    getSessionRootId: () => this.sessionRootId,
    getBaselineRecordId: () => this.execNesting.baseline()?.recordId ?? undefined,
  };


  /** [R4] 域 #6-#15 核心编排聚合实例：run 域执行编排（execute/executeAndAwait 入口、
   *  引擎编排 + adopt 分诊、settleOneShotRound 终态收尾、pool/worktree 资源）。
   *  deps 全晚绑定闭包（装配见构造器），壳经下方同名方法透传，对外签名零变化。
   *  [2026-09-13 design-code-sync] Continuation 协作范围 + continuations 队列（C-4/C-5
   *  宿主）已迁下方 chatRounds 聚合。 */
  private readonly runOrchestration: RunOrchestration;

  /** [R4 / D-R4-1] workflow 族聚合实例（executeWorkflowAgent 派发链 + 类外 helper）。
   *  与 runOrchestration 组间零互调零 import（跨文件协作经壳 deps 闭包）。 */
  private readonly workflowDispatch: WorkflowDispatch;

  /** [2026-09-13 design-code-sync] chat 域回合编排聚合实例（Continuation 协作范围 +
   *  kickOffChatRound 族 + SP-5 升级 gate + Continuation 生命周期显式接口）。与
   *  runOrchestration 组间零互调零 import（跨文件协作经壳 deps 闭包双向编排）。 */
  private readonly chatRounds: ChatRounds;

  /**
   * 预解析 model（renderCall 标题行用，同步）。本体已迁 RunOrchestration；壳纯转发，
   * 对外签名不变（subagent-actions-core 消费）。
   */
  resolveModel(
    agent: string,
    override?: { model?: string; thinkingLevel?: string },
    ctxModel?: ModelInfo,
    agentConfig?: AgentConfig,
  ): ResolvedModel {
    return this.runOrchestration.resolveModel(agent, override, ctxModel, agentConfig);
  }

  /**
   * [subagent-model-switch §7.2] setModel 编排入口（目标 5 壳接线）。本体 =
   * service/model-switch.ts 的纯函数编排（单一时序三步——校验 → 按状态分流 →
   * 写持久化意图），deps 在本方法内装配（闭包现读壳共享依赖：modelService /
   * store / chatRounds；跨聚合零 import，G2「经壳编排」形态）。
   *
   * 生产接线（§7.2 步骤②「按状态分流 → 引擎转发」/ §7.4「run 级全切」的真实通道）：
   *   - engineSetModel：EnginePort.setModel 协议转发（引擎按 manifest
   *     capabilities.setModel = 'native' 条件挂方法——native 位与方法缺席的组合 =
   *     装配损坏，fail-fast 由转发通道检查承接；非 native 引擎在编排步骤②预检即转
   *     记录路径，不可达本通道）。
   *   - isEngineNotActiveError：SDK SET_MODEL_NOT_ACTIVE_CODE 判别——引擎转发期间
   *     子进程退出（§7.3 全部竞态窗口）按「无活进程」形态转纯记录路径。
   *   - runAggregate：runModelSwitchAggregate（U5 聚合函数）+ resolveMemberPort
   *     成员引擎解析（{@link resolveMemberEnginePortForSwitch}）。run 级意图写入由
   *     编排层在聚合返回后统一执行（步骤③——聚合层只做转发与分派）。
   *   - assertRunNotTerminal / listAcceptedMemberRunIds：run registry fold 终局判定
   *     （record fold 唯一权威）与已受理成员清单（{@link listAcceptedMemberRunIdsForSwitch}）。
   *
   * 覆盖表重建回调（进程内意图表 miss → 记录链重建）：chat 域 = store.getFullRecord
   * 的 modelOverride 字段（v2 fold 派生视图——scanFile 补派生 + 冷复活水合）；workflow
   * 域的 run 事件流折叠重建已接 rebuildRunOverride（WorkflowDispatch 装配段）。
   */
  setModel(
    target: ModelSwitchTarget,
    model: ModelRef,
    thinkingLevel?: string,
  ): Promise<SetModelReply> {
    return setModel(
      {
        getModelService: () => this.modelService,
        markModelOverride: (record, override) => this.store.markModelOverride(record, override),
        resolveEnginePort: (record) => this.chatRounds.resolveEnginePortForSwitch(record),
        engineSetModel: (port, params) => {
          if (port.setModel === undefined) {
            throw new Error(
              `engine '${port.id}' declares capabilities.setModel=native (precheck passed) ` +
                `but exposes no setModel method — integration bug, report this`,
            );
          }
          return port.setModel(params);
        },
        isEngineNotActiveError: (err: unknown): boolean =>
          err instanceof Error &&
          (err as { code?: unknown }).code === SET_MODEL_NOT_ACTIVE_CODE,
        runAggregate: (input) =>
          runModelSwitchAggregate({
            ...input,
            resolveMemberPort: (memberRunId) =>
              resolveMemberEnginePortForSwitch(
                this.store,
                (windowKey) => this.runOrchestration.resolveChatEnginePort(windowKey),
                memberRunId,
              ),
          }),
        assertRunNotTerminal: (runId) => assertRunNotTerminalForSwitch(runId),
        // [dmg-r2-2] running 态步骤①前置拒绝（零转发零写）：确定性可判条件不上提到
        // 写门竞态位——写门 run_already_running 只作 ①③ 间竞态兜底。
        assertRunNotRunning: (runId) => assertRunNotRunningForSwitch(runId),
        listAcceptedMemberRunIds: (runId) =>
          listAcceptedMemberRunIdsForSwitch(
            this.store,
            this.sessionRootId ?? this.sessionId ?? undefined,
            runId,
          ),
        // [U4a 事件管线消费 / U4b 接线] run 级覆盖意图持久化：run 事件流追加
        // `model-override` 记录帧（事件类型/词表/fold 均为 U4a 产物，本接线复用既有
        // journal 写入口——非新持久化载体）。写侧说明（[F1-17] 裁决修正）：不走
        // dispatchRunTrigger 的真因是 model-override 为非转移记录事件（不占
        // RUN_MACHINE 表行），appendTransition 首行 transition() 对无转移表行
        // 事件必抛 IllegalTransitionError——结构上进不了转移裁决链；RunDispatchSource
        // = { runId, journalDir? } 对 interrupted 态 run（中断后补切的合法场景，验收
        // 场景 3）本可达，不可达的是转移通道而非 run 本身。同款直写先例 =
        // appendRunDiagnosticEvent 的 worker-log 直写（terminal-actions）。改走
        // journal 单点 append（同实例 keyed 缓存 + seq 单调分配，W1 seq 契约；与
        // 转移事件的 seq 交错合法）。失败上抛 → setModel 报错应答（§7.5 覆盖持久化
        // 行：内存覆盖仍生效——内存写先于本调用）。
        persistRunOverride: (runId, override) => persistRunOverrideForSwitch(runId, override),
      },
      target,
      model,
      thinkingLevel,
    );
  }

  /**
   * 统一执行入口。mode 固定 background（sync 已删除）。本体已迁 RunOrchestration
   *  （路由 → identity → record 创建 → worktree → 引擎 run 编排逐行等价随迁）；
   *  壳纯转发，对外签名不变（subagent-tool / subagent-actions 消费）。 */
  async execute(opts: ExecuteOptions): Promise<ExecutionHandle> {
    return this.runOrchestration.execute(opts);
  }

  /**
   * workflow 编排层专用 sync-await 接口（D-A1）。本体已迁 RunOrchestration；壳纯转发
   *  （SAR 消费）。 */
  async executeAndAwait(
    opts: ExecuteOptions,
    signal?: AbortSignal,
    onEvent?: (event: AgentEvent) => void,
    stream?: AgentStreamSink,
  ): Promise<WorkflowAgentResult> {
    return this.runOrchestration.executeAndAwait(opts, signal, onEvent, stream);
  }

  /**
   * [H2 W2] workflow 域统一派发入口。本体已迁 WorkflowDispatch（[D-R4-1] workflow 族
   * 独立聚合）；壳纯转发，对外签名不变（SAR / pump 消费）。 */
  async executeWorkflowAgent(
    opts: AgentCallOpts,
    parentRunId: string,
    signal?: AbortSignal,
    onEvent?: (event: AgentEvent) => void,
    stream?: AgentStreamSink,
    stepIndex?: number,
    inheritThinkingLevel?: string,
  ): Promise<WorkflowAgentResult> {
    return this.workflowDispatch.executeWorkflowAgent(opts, parentRunId, signal, onEvent, stream, stepIndex, inheritThinkingLevel);
  }

  /**
   * [workflow2 resume 前置核实] 断点成员收敛事实查询（Workflow2EnginePorts.
   * findRunningMembers 的宿主半边）：workflow2 引擎在 resume 写盘前查询断点步骤成员
   * 是否仍在本进程收敛中（成员绑定池 + 记录域内存活态），仍在收敛即拒 resume——
   * 避免重派撞派发链 inFlight fail-fast 把断点步打永久 failed。纯事实查询，零副作用
   * 零计时（不翻边不注册；回收收敛后重发 resume 即可）。
   */
  findRunningWorkflowMembers(parentRunId: string, names: readonly string[]): Promise<string[]> {
    return this.workflowDispatch.findRunningMembers(parentRunId, names);
  }

  /**
   * [F1-18 修复] workflow run 覆盖记录的宿主派生视图同步（resume 写点的写入 journal 记录后半边）。
   *
   * journal model-override 帧落盘后宿主两个派生视图必须同步，否则进程存活期内
   * 重派被旧派生视图遮蔽（resume 显式 model 静默丢失）：
   * ① 覆盖记录内存表写值——若该 run 曾有覆盖，getModelOverride 内存命中旧值；
   *    写入后重派走内存命中（与 setModel 写点的双写形态对齐）。
   * ② 重建负缓存作废——「已扫无覆盖」登记在 journal append 后为假（stale 登记
   *    会短路 rebuildRunOverride 的 journal 重扫，空载 run 首派即登记）。
   *
   * 生产调用链 = extension makeDeps 注入 LifecycleDeps.onResumeModelOverrideCommitted
   * （resume-run appendResumeModelOverride 写入 journal 记录后回调）→ 本方法。载荷结构类型与
   * ports.RunOverrideProjection 同构（orchestration → execution 经回调参数传递，
   * 不反向 import）。
   */
  applyRunOverrideProjection(
    runId: string,
    override: { provider: string; modelId: string; thinkingLevel?: string; ts: number },
  ): void {
    const projected: ModelOverride = {
      ref: { provider: override.provider, modelId: override.modelId },
      ...(override.thinkingLevel !== undefined ? { thinkingLevel: override.thinkingLevel } : {}),
      setAt: override.ts,
    };
    this.modelService.setModelOverride(runId, projected);
    this.overrideRebuildNegativeCache.delete(runId);
  }

  /**
   * [modeless 波1] message 资格的引擎能力轴检查（conversation 位——与 record 无关）。
   *  本体在 ChatRounds；壳纯转发（subagent-actions-core 消费）。
   */
  engineSupportsConversation(record: Pick<SubagentSession, "engine">): boolean {
    return this.chatRounds.engineSupportsConversation(record);
  }

  /**
   * [V2 决策 3 → H1 U2 改写 / U6 定形 → subagent-message-steer 受理入队] message
   *  统一投递入口（modeless：全 record）。本体已迁 ChatRounds；壳纯转发
   * （chatActions 聚合范围消费）。 */
  private async deliverChatMessage(
    record: SubagentSession,
    text: string,
    clientUuid?: string,
  ): Promise<{ delivery: ChatMessageDeliveryForm; deduped: boolean }> {
    return this.chatRounds.deliverChatMessage(record, text, clientUuid);
  }

  /**
   * [subagent-message-steer] 启动重放：扫描内存 record 集，对持有未结清 chat 投递
   *  承诺的 record 逐个补投（drainQueuedForReplay 收窄闸内）。消费方 = 宿主
   * （subagent-workflow 壳）在 session_start 服务创建后的 fire-and-forget 边沿——
   * 零定时器零轮询（ADR-0190），承诺无人在场时持久在盘。失败逐 record 留痕不抛。
   */
  replayQueuedChatDeliveries(): void {
    this.chatRounds.replayQueuedChatDeliveries();
  }

  // 域 #18 finalize 簇壳转发（本体 execution/service/record-lifecycle.ts，H4 落点 D5）
  // 已全部删除：finalizeFailed / finalizeAborted 消费方随 R4 域派发链迁聚合 deps 直指
  // recordLifecycle；finalizeRecord 的最后消费方（reconcile sweep 装配闭包的
  // finalizeClosed 委托）随回合活性监督器清退删除——sweep 实装只消费
  // getStore/getPi/getMainSessionFile 三通道，壳侧零剩余消费。

  /** [D4 聚合连带] 原引擎服务侧适配器（piEngineServiceAdapter + asEngineService getter）
   *  已删除：SAR 构造 resolveHostPiEnginePort 的 getService 兼容位消费随 W8 收尾消失，
   *  全仓零调用（2026-09 死代码清扫）。引擎经协议 converse，不再回调宿主编排侧。 */

  // ── 壳生命周期编排与断言（dispose 时序留壳 = R3 检查点③；D4 断言范围）（R0 重排）──

  private _disposed = false;
  // [B-7 已清] _seq 死字段（全文件零消费）按 r0-inventory 清单①登记于 R1 删除。

  /** session 结束清理（清定时器，丢弃 pending 通知）。幂等。
   *
   * [M-7] dispose 顺序假设：pending:unregister emit 依赖 pending-notifications 扩展的
   * listener 仍然存活。若 pending-notifications 先于本扩展执行 session_shutdown（后注册
   * 先执行的语义下会如此），listener 已注销，unregister 事件被静默丢弃。这是可接受的
   * 退化——进程退出后两侧状态本就不保证一致，下次 session_start 的 crash recovery 会修正。 */

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    // [dispose stub] 第一时间换 stub，防 trailing ui_request 调到 stale handler 闭包
    // （仍持有 disposed session 的 ctx）产生误导性 console.error。stub 干净降级为 cancelled。
    // 必须在 emit/abort 之前——这些步骤可能同步触发 trailing pump。
    // [D4-④] 原 setUiRequestHandler 方法已删（initSession 参数为唯一注入入口）。
    // [R1/C-3] 原直写聚合字段两行（handler 换 stub + 缺失告警去重重置）收敛为显式接口
    // 方法 disposeSessionUi()——字段所有权在聚合（时序契约注释随迁）。
    this.baselines.disposeSessionUi();
    // [W6 R3 MF-A] dispose 后壳侧应答端同步换 stub（trailing host/askUser 干净降级为
    // cancelled，与 inproc inproc UI 请求队列（已删） 的 trailing 语义同构）。
    setHostUiRequestEndpoint(disposedUiRequestStub);
    // [R0/C1 孤儿进程修复] 先 abort running controllers + kill spawned children，再 dispose 资源。
    // abortRunningControllers 需要在 disposeAllRecords archive 之前执行（archive 后 store 找不到 record）。
    this.store.abortRunningControllers();
    markAllSpawnedChildrenDead();
    // [H1 U2/U6] Continuation 实例全量清理（路由注销侧已随 interact 面退役）——
    // dispose 后容器不应再收 message。
    // [R4 / C-4 兑现 / 2026-09-13 接线] 原直调 this.continuations.clear() 的跨聚合写边
    // 收敛为聚合显式接口（字段所有权随 Continuation 协作范围迁 ChatRounds）。
    this.chatRounds.clearContinuations();
    // [collect 退役] 原 E9 批缓冲 dispose 转移（convertPendingSyncBufferToAsync）已随
    // sync 批机制整体删除——无批缓冲可转移，仍在跑成员由 disposeAllRecords 关闭。
    // SP-4: 级联关闭所有活跃 record（parent-shutdown reason）
    // 在 abort/kill 之后执行：先终止子进程，再清理 record 状态。
    this.disposeAllRecords("parent-shutdown");
    // [review MF1] 在途 resume 检查清空（正常由回合收尾 finally 清除；此处兜底
    // abort/kill 后仍挂着的条目，防跨 session 复活时残留）
    // flush 待发通知（session_shutdown 尽力投递一次）。
    this.notifyHost.flushPendingNotifications();

    this.store.dispose();
    // [§1.4 (a)] dispose 收尾显式作废 pi 句柄绑定（flush/persist 链之后的最后一步——
    // 排在其前的关停投递链保留对旧句柄的最后一次尽力写；此后 late-bound 读侧统一
    // 降级 null，下一次 initSession 注入新代际句柄恢复）。与 reload 分支的显式作废
    // 同机制（本体 SessionBaselines.invalidatePiBinding）。
    this.baselines.invalidatePiBinding("service dispose (session ended)");
  }

}

// [R6] 进程单例访问器族（SERVICE_SLOT_KEY / getServiceSlot / getSubagentService /
// setSubagentService）已外移 service/service-bootstrap.ts
//（globalThis[Symbol.for] slot 防 jiti 多实例分裂，机制注释随迁）；barrel
// packages/subagent-core/src/index.ts 直接改指向该文件，壳不做 re-export（防壳↔
// bootstrap 值环——设计 v4 import 纪律）。
