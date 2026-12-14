/**
 * @zhushanwen/subagent-core — 公共 API barrel（D5 定稿 + post-convergence B-2 扩大范围）
 *
 * 公共 API 面 = 本文件导出 + package.json exports 的语义子入口
 * （./engine/paths、./engine/engine-discovery-scan）+ ./workflows/* 资产子入口。
 * exports 面即 semver 契约（D5）：收窄不放宽——
 * 新增导出走 minor，本文件刻意不使用 `export *`，逐名列出以使 diff 可审。
 * 内部实现细节（error-recovery / execute-agent-call / worker-script-builder 等
 * engine 编排件）不经 barrel 导出；host-surface 扩大范围（zsw 回接 U0，2026-08-30）
 * 后 port 的 Infra 实现与宿主组装件已列入公共部分。
 *
 * 扩大范围判定标准（post-convergence D3）：壳非测试代码实际消费 ≥1 处即进 barrel——
 * 契约范围 = 壳的实际消费方，core 内部移动/重命名文件不再是对壳的隐性 breaking。
 * 未进 barrel 的内部实现细节仍不经此导出；`./*` -> src 开发态通配已随 u-2a/u-2b
 * 从 package.json 删除，深路径归一由消费侧单元（u-2b/u-2c）收尾，barrel 是公共
 * 消费终点。
 *
 * [2026-09-13 barrel 全面收窄] 用户裁决不等跨仓验证直接收窄：零仓内消费导出删除
 * （A 组全死连定义删 / B 组仅定义文件内部使用只摘 barrel 行 / C 组仅测试消费摘
 * barrel 行 + 测试改深路径），298 → 229 符号；外部消费者（zsw 仓）编译报错符号
 * 按 git 历史原样加回 barrel（恢复通道）。弱活保留项：loadWorkflowScriptByPath /
 * normalizeWorkflowRef / cleanupStaleTmpFiles /
 * listStaleTmpFiles / parseAtomicTmpPath（scripts/probe-third-host-integration.mjs
 * 探针消费）、CORE_PACKAGE_VERSION / DEFAULT_DATA_ROOT / routeEngine（版本一致性
 * 检查 + dist 冒烟链消费）。
 *
 * 设计权威源：docs/architecture/subagent-core-package-extraction.md §3.3 D5；
 * docs/design/subagent-core-sink-design.md（已删，git 可追溯）（sink 下沉收尾扩大范围，2026-08-31）；
 * 宿主接入示例见包 README（§3.4 core_host_not_configured 恢复指引的落点）。
 */

// 0.4.0 = 首个公开发布的收敛收尾版本（0.3.0 为 2026-08-30 裁决的跳号占位，永不单独
// 发布；+ minor changeset 收尾范围落本号）；与 package.json version 的一致性由
// src/__tests__/smoke.test.ts 动态守护，改版本须两处同步。
export const CORE_PACKAGE_VERSION = "3.0.0";

// ── 宿主端口接线点（core/）────────────────────────────────────
// HostServices：dataRoot / log / discoveryRoots 端口 + configureCore 注入；
// 未 configureCore 即消费 dataRoot 抛 core_host_not_configured（§3.4 错误规格，
// 恢复指引指向 README 接入示例）。DEFAULT_DATA_ROOT 显式导出供宿主选用——
// 消除「缺省静默漂目录」。getHostServices：core 内统一取用点，宿主 injector
// 消费（resource-list-injector）。
export {
  configureCore,
  getHostServices,
  DEFAULT_DATA_ROOT,
  type DiscoveryRoot,
  type HostServices,
} from "./core/host-services.ts";

// getLogger：facade 代理 logger——每次 log 调用时动态解析当前宿主实现，
// 模块顶层缓存惯例（`const logger = getLogger(...)`）下 configureCore 前后透明切换。
// LogLevel 是 HostServices.log 契约的成员类型（宿主实现必读）。
export { getLogger, type CoreLogger, type LogLevel } from "./core/logger.ts";

// NotifyDomainPorts：通知域窄端口（投递端口槽访问器 getDeliveryPort + pending
// 活跃计数），两成员可选，缺席降级（投递直发 / pending 计零）。
export {
  configureNotifyDomain,
  type NotifyDomainPorts,
} from "./core/notify-ports.ts";

// ── 引擎契约范围（execution/engine）────────────────────────────
// EnginePort：subagent 执行引擎的唯一契约点（capabilities / probe / run / read 四必选
// 面 + listModels / validateModel / dispose 可选扩展；[H1] interact 能力侧已随
// chat-run 统一退役，续聊 = run + resume 锚点——协议线对齐 SDK 9 正向方法集）。
// types.ts：引擎中立类型（宿主与引擎适配器共同消费，宿主不感知具体引擎）。
export type {
  EnginePort,
  EngineRunResult,
  RunContext,
} from "./execution/engine/port.ts";
export type {
  AgentEvent,
  AgentOutcome,
  EngineCapabilities,
  EngineHandle,
  EngineHandleData,
  ProbeReport,
  ReplayedTurn,
  SessionView,
} from "./execution/engine/types.ts";
// RunContext 的成员类型（ctxModel / stream）——类型闭包随 EnginePort 必然公开，
// 显式导出免宿主深路径兜圈；type-only（SubagentStream 是 execution 内部实现，禁 new）。
export type { ModelInfo } from "./execution/assembly/model-resolver.ts";
export type { SubagentStream } from "./execution/assembly/stream-sink.ts";

// routeEngine：三层路由（调用参数 > frontmatter > 全局默认）+ probe fallback 编排
// 的单一权威点（engine-abstraction D9/D7）。宿主按 error.code（engine_* 错误族）
// 判别失败形态，无需导入错误类。
export {
  routeEngine,
  type EngineRouteResult,
} from "./execution/engine/routing.ts";
// [W8 补扫接线点] setEngineDiscoveryRescanOptions：宿主登记 hasEngineWithRescan 的
// 补扫发现参数（与 session_start 发现扫描同源）；壳消费 = runtime
// subagent-engine-history 的 ensureRuntimeEngineWiring。
export { setEngineDiscoveryRescanOptions } from "./execution/engine/routing.ts";

// ── 引擎注册 / 发现与进程面（execution/engine）────────────────
// 组合根 index.ts 接线消费（registerXxx 引擎注册、syncEnginesFile engines 文件同步）。
export { syncEnginesFile } from "./execution/engine/engine-discovery.ts";
// [W11/DoD#5] registerPiEngine（inproc 'pi' 注册）已删；[W3 chat 域收尾] chat 域 inproc
// 引擎（inproc pi 引擎目录）与 SubagentService 自持 DI 实例一并删除——registry 'pi' 由三级发现
// 装载 cli descriptor，chat 回合与 run 域同路经协议客户端发往 pi-subagent-cli 引擎进程
// （G1：pi 引擎单一 CLI 形态，core 壳侧零内建引擎）。
// [W8 D8 薄壳] markAllSpawnedChildrenDead：消费方 = SubagentService.dispose
// （session_shutdown 优雅链内调用）+ zsw runner-core.js（外部仓契约，导出保留的原因）。
// 语义（[F-7 注释纠偏，如实口径]）= **仅镜像记录**——core 侧
// spawnedChildren 镜像整体清空（engine/host/spawned-children.ts 公共部分），
// 不发任何进程信号（命名即语义：mark 镜像置死，非 kill 进程）；
// 子进程活在引擎进程内，其回收链 = ① stdin-EOF 自灭（宿主退出 / EngineClient 销毁
// → 引擎进程 stdin 断源自灭，正常路径）；② disposeEngines()（registry）显式触发全部
// 已实例化引擎 dispose（cli 形态 = RemoteEngine.dispose → EngineClient 有界收尾）——
// 该入口为宿主 shutdown 链预留，现无生产接线。
export { markAllSpawnedChildrenDead } from "./execution/engine/host/spawned-children.ts";

// [W8 D8 兼容公共部分薄壳]（设计 §3.6 D8 表）：registerZcodeEngine 确保cli descriptor
// 注册（vendored 相对定位，失败回退 inproc 过渡）+ engineDataDir 记入；createZcodeEngine
// 返回 RemoteEngine('zcode')（deps → 协议客户端映射，sources 不跨进程）。实现见
// execution/engine/d8-compat.ts——engines/zcode/registration.ts 的同名符号不再经
// barrel 导出（inproc 实现保留至 W11，仅内部测试/过渡消费）。
export {
  createZcodeEngine,
  registerZcodeEngine,
} from "./execution/engine/d8-compat.ts";

// journal 落盘事件出口（event-push-channel W-P1）：run/record 两域落盘提交点经
// notifyJournalAppended 推给壳层 reporter（setJournalAppendListener 注册）——
// 壳层经 select marker 通道带回执推送 runtime，派生视图改推送喂入（watch 族退役）。
export {
  setJournalAppendListener,
  notifyJournalAppended,
} from "./execution/persistence/journal-notify.ts";
// W3 后内核宿主 = engine/host（在途推送迁移点 = Continuation 回合在途翻边与
// EngineClient 反向通道镜像桥接），模块本体不经 engines/pi。
// killRecordChildWithEscalation 为
// 单 record 子进程终止的镜像记录入口（[W3] 实际终止在引擎进程内经协议承载）。
//（maxTurnsToWatchdogMs 弱活保留项已随时间机制清理删除——引擎侧与探针均无消费。）
export {
  killRecordChildWithEscalation,
} from "./execution/engine/host/spawned-children.ts";

// zcode 引擎注册范围（[W8 D8 薄壳] createZcodeEngine 已上移 d8-compat——上方导出）。
// [W11 收尾] ZcodeEngineDeps 与 D8CompatZcodeEngineDeps 合并为别名（zsw 全部调用点的
// deps 形状契约保持）；barrel 不导出引擎错误类（引擎错误归各引擎包自持）。
export type { ZcodeEngineDeps } from "./execution/engine/d8-compat.ts";

// 引擎注册表原语 + 引擎感知提示面：engine-awareness injector 消费。
export {
  DEFAULT_ENGINE_ID,
  normalizeEngineId,
} from "./execution/engine/registry.ts";
export {
  buildEngineModelsPromptAppend,
  buildSubagentEngineSection,
} from "./execution/engine/model-prompt.ts";

// session-view 归一符号（post-convergence D3）：runtime 读取侧 2 处深路径
// （subagent-extractor / subagent-engine-history）归一 barrel 的前置——不新增
// 子入口（D9：每条子入口 bundle 多一份 host-services 副本）。
// 模型引用串解析单点（runtime / 壳侧消费）：字符串只在入口解析一次，内部传结构体。
export { isModelRef, parseModelSelector, type ParsedModelSelector } from "./shared/model-ref.ts";
// 模型翻译表反向查表（runtime 显示侧消费——record 盖章 ref 翻回 pi 词汇；正向面
// translateModelRef 经 EnginePort/RemoteEngine 承载，不经 barrel）。
export { translateByTableReverse } from "./execution/engine/client/manifest-lookup.ts";
export { parseEngineHandle } from "./execution/engine/common/session-view-types.ts";
export { readSubagentHistoryMessages } from "./execution/engine/common/session-view-service.ts";
// 引擎路由身份域裁决单点（runtime 读链同源消费——本地副本会让「有锚无 engine」的
// 损坏 record 在 runtime 侧先被当成 pi，core 侧检查永不触达）。
export {
  hasNativeEngineAnchor,
  RecordEngineIdentityError,
  resolveEngineRouteId,
} from "./execution/engine/common/session-view-service.ts";
// [W8] registerNativeSessionReader：runtime 成为协议客户端的①级接入点——宿主把
// 「协议 read」注册为引擎原生 reader，core 三级降级链（①协议 read → ②journal →
// ③outcome）自动编排（含派生视图），宿主零派生视图代码。壳消费 = runtime
// subagent-engine-history 的协议 reader 注册。
export { registerNativeSessionReader } from "./execution/engine/common/session-view-service.ts";

// ── 执行域（execution/）──────────────────────────────────────
// types.ts 领域类型族：record / 响应 / 列表项等 subagent 域公共契约（壳消费最高频面，
// tool 面 / interface 渲染层 / bg-notify 共同消费）。CLOSED_REASONS / DEFAULT_AGENT_NAME
// 为值常量，ResurrectDeniedError 为错误类（值 + 类型双形态）。
// stopReason 词表族（NEW_STOP_REASONS 中断+重开 4 值 / ROUND_TERMINAL_STOP_REASONS
// 引擎原值 3 值 / STOP_REASONS 16 值全集——另有 LEGACY_INFERRED_STOP_REASONS 迁移期
// 旧值 2 值未导出）单源在 execution/domain/record-types.ts——runtime workflow-step-merge
// 的步骤状态映射按词表判定（消费方引用常量，勿手抄字面量清单）。
export { CLOSED_REASONS, NEW_STOP_REASONS, ROUND_TERMINAL_STOP_REASONS, STOP_REASONS, ResurrectDeniedError } from "./execution/domain/record-types.ts";
export { DEFAULT_AGENT_NAME } from "./execution/domain/record-model.ts";
export type { AgentEventLogEntry, BgResponse, CancelResponse, CloseResponse, DisplayItem, ForkFromResponse, ListResponse, MessageResponse, SubagentListItem, SubagentRecordView, SubagentToolResult } from "./execution/assembly/types.ts";
export type { SubagentClosedReason, ExecutionMode, SubagentOutcome, SubagentExecutionStatus, ExternalState } from "./execution/domain/record-types.ts";
export type { SubagentSession, ModelOverride } from "./execution/domain/record-model.ts";
// [subagent-model-switch U6] setModel 编排应答契约 type-only 导出：/subagent-model 命令
// handler（extension 壳）消费——壳生产消费纪律禁止深路径 import；type-only 编译期擦除，
// 零运行时情形。形状 SSOT 仍在 service/model-switch.ts。
export type {
  ChatSetModelReply,
  ModelSwitchTarget,
  SetModelReply,
} from "./execution/service/model-switch.ts";
// [subagent-model-switch] 处置表「写记录后回错误应答」分型词表（值导出）：runtime 对账
// 测试消费（与 shared SUBAGENT_SET_MODEL_ACCOUNTED_ERROR_CODES 值级等值断言——词表
// 扩位漏跟即红），语义见 service/model-switch.ts 常量注释。
export { ACCOUNTED_SET_MODEL_ERROR_CODES } from "./execution/service/model-switch.ts";
// [subagent-model-switch] 模型切换 run 级聚合契约（u-foundation 定形，U5 实装）。
export type {
  RunModelSwitchAggregateInput,
  RunSwitchAggregateResult,
  RunSwitchMemberFailure,
  RunSwitchMemberState,
} from "./execution/assembly/types.ts";

// execution-record 派生视图函数族：record → 渲染态派生视图（outcome / elapsed / tool
// calls），interface 渲染层唯一消费入口（live 进度派生视图侧 = SubagentRecordView 派生视图族）。
// rebuildResult = 结果重建单点（D5：全部执行文本按序拼接，settled entry result 同源）。
export {
  computeElapsedSeconds,
  deriveSettlementOutcome,
  getAllToolCalls,
  getFullText,
  projectSettlementOutcome,
  rebuildResult,
} from "./execution/persistence/execution-record.ts";

// SubagentService 聚合范围 + 进程单例访问器（post-convergence D8）：访问器经
// globalThis[Symbol.for] slot 防 jiti 多实例分裂，/resume /fork 复用既有实例
// （SR-3/SR-4 语义）。SubagentServiceInit 为构造依赖参数注入形态（modelService
// 等，无全局查找，@experimental U10 / D6）。
// [H3/R6] 单例访问器 + Init 接口外移支撑文件 service/service-bootstrap.ts，本
// barrel 直接改指向该文件（导出符号名侧不变；壳对 bootstrap 零 re-export——防壳↔
// bootstrap 值环，设计 v4 import 纪律）。对外消费方零感知。
// [2026-09-13 barrel 收窄] createSubagentService（全仓零消费，定义文件内部亦零
// 使用）已连定义删除——第三宿主参数注入构造改走 `new SubagentService(init)`
// （SubagentServiceInit 形状，见 subagent-service.ts 装配）；恢复通道 = git 历史。
export { SubagentService } from "./execution/subagent-service.ts";
export {
  getSubagentService,
  setSubagentService,
  type SubagentServiceInit,
} from "./execution/service/service-bootstrap.ts";
// notifyGateAllowsDelivery：[U5/K11] 回合完成回注的投递门——放弃回合标记命中阻断
// （收尾回合构造性豁免——close 收尾写入 journal 记录挂在通知送达之后且不置标记；
// 跨世代重复帧由 notifyId 投递日志判重承接），判据源已从旧「closedReason 形态枚举」
// 切换为「放弃标记」单维——
// 投递内核与壳侧 notify 链的共同语义锚点（execution 生产域消费，A2a/U5）。
export { notifyGateAllowsDelivery } from "./execution/subagent-service.ts";

// [u3 通知对账补投] 一次性终态通知补投的公共面（completion-signal-delivery 设计
// D5/D7②）：三入口唯一对账编排 + 判据真值表面 + 幂等键构造单一导出（RL8——补投
// 与主路径共用同一构造）。三入口生产接线（A5 修复后终态）：① session_start 与
// ② agent_settled 由 NotifyHost 装配内自挂（notify-host.ts 头注）；③ 切回补强由
// base-tool-enhance（pi 命令名全局唯一注册方）经进程单例转发——SubagentService.
// runNotifyReconcileMaintenance → NotifyHost.runReconcile → 本编排函数。本导出块
// 是机制公共面，供自装配 NotifyReconcileSource 的宿主（非 pi 宿主 / 测试）直调；
// pi 生产链的补投出口 notifier 在 NotifyHost 内封装，扩展侧不可直构 deps。
export {
  buildNotifyId,
} from "./execution/notify/notifier.ts";
export {
  isExcludedReconcileRecord,
  isReconcileCandidateRecord,
  isReconcileNotifyCandidate,
  NOTIFY_RECONCILE_SCAN_LIMIT,
  runNotifyReconcileMaintenance,
} from "./execution/notify/notify-reconcile.ts";
export type {
  NotifyReconcileResult,
  NotifyReconcileSource,
  ReconcileNotifyFacts,
  ReconcileNotifyRecord,
} from "./execution/notify/notify-reconcile.ts";

// ModelConfigService 聚合范围 + 单例访问器四件中的 model 侧两件（D8）。
// ModelConfigServiceInit 已随 2026-09-13 barrel 收窄出公共范围（定义文件内部
// 类型闭包，形状经 `new ModelConfigService({cwd, agentDir})` 签名约束，
// MF-4 jsdoc 同）。
export {
  ModelConfigService,
  getModelConfigService,
  setModelConfigService,
} from "./execution/assembly/model-config-service.ts";

// ModelCatalog：pi 引擎模型目录（D8 两层挂点的共享裁决范围——workflow tool 创建期
// 拒单 + workflow-dispatch 派发期对称校验同源消费；extensions 源文件只从 barrel
// 消费 core 符号，不进 barrel 无法接线，H4 formatEmptyResourceList 同构先例）。
export {
  assertModelInCatalog,
  type PiRegistryModelEntry,
  type ModelCatalogOptions,
  type ModelCatalogSource,
} from "./shared/model-catalog.ts";

// scoped-models 白名单（taiji 设置域 → 派发校验链）：归一化/断言纯函数单源在
// shared，providers.json 读取（IO）单源在 assembly；runtime 侧
// aggregateModelsWithScoped 的 Map key 归一化同经 scopedModelKey（跨进程单源）。
export {
  scopedModelKey,
  assertModelWithinScoped,
  readScopedModels,
  getScopedModelsPath,
} from "./execution/assembly/scoped-models.ts";

// identity 重建常量与类型：session_start identity custom entry 的写入侧契约。
export {
  IDENTITY_CUSTOM_TYPE,
  type SubagentIdentityData,
} from "./execution/persistence/session-reconstructor.ts";

// 执行域外围件（组合根 / interface 层直接消费的独立单点件）。
export { bestEffort } from "./execution/assembly/best-effort.ts";
// channel-registry 类型闭包（UiChannelRegistry / ChannelHandler）随值符号进 barrel
// （u-2b 主 agent 裁决 2026-09-03）：core 内部消费 + 类型导出（原「壳 index.ts 跨
// 扩展 re-export surface」消费方已收）；type-only，零运行时变化。
export {
  getOrCreateChannelRegistry,
  type UiChannelRegistry,
  type ChannelHandler,
} from "./execution/assembly/channel-registry-access.ts";
export { DialogGlobalQueue } from "./execution/ui/dialog-queue.ts";
export {
  readGlobalConfig,
  type GlobalConfigReadResult,
} from "./execution/assembly/config.ts";
export {
  cleanupExpiredEngineJournals,
  startEngineJournalGcTimer,
} from "./execution/persistence/engine-journal-gc.ts";
export { createUiRequestHandlerForMode } from "./execution/ui/ui-request-handler-factory.ts";
export { WorktreeManager } from "./execution/worktree/worktree-manager.ts";
export {
  createWorktreeCapability,
  type WorktreeCapability,
  type WorktreeCapabilityDeps,
} from "./execution/worktree/worktree-capability.ts";
export { SubprocessAgentRunner } from "./execution/assembly/subprocess-agent-runner.ts";

// record 存储侧：SubagentRecordStore 类（ChangeListener / RecordStorePi / INDEX_FILENAME
// 已随 2026-09-13 barrel 收窄出公共范围——前两者为定义文件内部类型闭包、后者仅
// bench/测试深路径消费）；StatusFilter 为状态查询路径的类型闭包
//（@experimental U10 / D6：lookupRecordAnyState 全态查询等签名直接引用）。
export {
  SubagentRecordStore,
  type StatusFilter,
} from "./execution/persistence/record-store.ts";

// record 落盘 entry 契约（登记 §3.3 后 = v2 注册/终态两条小条目；v1 全量快照写点随
// 兼容层删除——写侧自定义条目构造入口见下方 v2 条目契约行段）。
export { SUBAGENT_RECORD_CUSTOM_TYPE } from "./execution/persistence/record-entry.ts";

// ── W1 [D1/D3/D6]：介质归位契约与 tail 原语（U0 新增行段——既有行零改动，
// cap 族导出行的删改归 U7）。两族 v2 条目契约（版本常量/classify）+
// record 事件 journal 读写原语（append 单调分配 seq / scan 宽容解析）+
// 域无关 tail 读取器（offset 续读 / 完整行边界 / 坏行宽容 / watch 目录 +
// 周期复查）。生产消费方（U1 壳写侧 / U2a record 写侧 / U3 runtime 读侧 /
// U5 清理）一律经 barrel 消费。
export {
  SUBAGENT_RECORD_ENTRY_VERSION,
  classifySubagentRecordEntryData,
  type SubagentRecordRegisteredEntryData,
  type SubagentRecordSettledEntryData,
} from "./execution/persistence/record-entry.ts";
export {
  createRecordEventStream,
  foldRecordEvents,
  INITIAL_RECORD_EVENT_FOLD_STATE,
  parseRecordEventFileLine,
  isRecordEventHeaderLine,
  recordEventsPath,
  RECORD_EVENTS_SUFFIX,
  type RecordCreatedEvent,
  type RecordEventStream,
  type RecordEvent,
  type RecordEventInput,
  type RecordEventFoldState,
  type RecordSettledEvent,
  applyRecordEvent,
} from "./execution/persistence/record-events.ts";
// [unified-delivery-semantics 波 7 前置] spawn 链角色标记 sidecar 写点（.agent.json，
// spawnSource/parentAgentSessionId 推导视图的数据源）与 sessionId 解析纯函数。
export {
  parentAgentSessionIdOf,
  sessionIdOfPiSessionFile,
  writeSubagentRoleBinding,
} from "./execution/persistence/agent-binding-sidecar.ts";
// [unified-delivery-semantics D2] status 缓存投影的唯一读入口与一致性核对
// （派生值本体 = RecordEventFoldState.status，applyRecordEvent 是唯一写者）。
export {
  assertStatusProjection,
  checkSubagentStatusProjection,
  deriveSubagentStatusFromEvents,
  type StatusProjectionVerdict,
  type StatusProjectionTarget,
} from "./execution/domain/record-status-projection.ts";
// [event-push-channel W-P3] event-tail 的目录 watch 族已退役——journal 实时性归推送
// 通道，本模块只保留补读与恢复读原语。
export {
  readEventTail,
  splitCompleteLines,
  type EventLineParser,
  type EventTailChunk,
} from "./execution/persistence/event-tail.ts";

// agent-registry 执行消费方：loadByPath 直接加载（@experimental U10 / D6）+
// parseAgentProfile 宽容解析（无 frontmatter 不拒、name 缺省 stem、返回 body 与
// 执行字段全量）——执行消费方单点；与严格注入映射（parseResourceMeta）双轨分离
// 的执行侧统一入口（U2 / D3）。
export { AgentRegistry } from "./execution/assembly/agent-registry.ts";
export { parseAgentProfile } from "./execution/assembly/agent-registry.ts";

// 错误类型族（error-recovery.ts 计划路径实测不存在，实测散布于下列源文件）：
// resurrect/fork-depth/dirty-worktree 为动作层检查抛出点（types.ts）。
export { DirtyWorktreeError, ForkDepthExceededError } from "./execution/assembly/types.ts";

// 动作层领域内核（@experimental U10 / D6）：六 handler 的校验/检查链/归属判定/
// 终态映射，产出领域对象，宿主 adapter 负责包装渲染。
export {
  cancelHandler,
  closeHandler,
  endedMessageGuard,
  forkFromHandler,
  listHandler,
  mapExternalState,
  messageHandler,
  recordToListItem,
  startHandler,
  type CancelHandlerResult,
  type CloseHandlerResult,
  type ForkFromHandlerResult,
  type ListHandlerResult,
  type MessageHandlerResult,
  type StartHandlerResult,
} from "./execution/assembly/subagent-actions-core.ts";

// 进程活性探针（watchdog/孤儿判定共用，agent-ref 契约原语组 U1）。
export { isProcessAlive } from "./execution/persistence/alive-store.ts";

// 并发池工厂（U3/U4 / D7）：queuePolicy 缺省 priority 保 pi 行为，zsw 消费
// strict-fifo——策略差异显式化而非双实现。
// [2026-09-13 barrel 收窄] createConcurrencyPool / CreateConcurrencyPoolOptions /
// QueuePolicy 已出公共部分（定义文件内部零使用，仅测试深路径消费）——池实例经
// zsw 侧装配注入，core 公共部分只留 ConcurrencyPool 契约类型。
export type { ConcurrencyPool } from "./execution/assembly/concurrency-pool.ts";

// 模型引用切分原语（U1 契约范围批件）：provider/model 引用切分（两宿主
// maxTurns/model 换算同源）。[W11/H2] 实现体随 engines/zcode 删除迁至
// shared/zcode-model-ref.ts（宿主侧原语，与引擎包各自单源）。[2026-09-29 account
// 体系迁移同步] DEFAULT_PROVIDER_ID / ZCODE_FALLBACK_DEFAULT_MODEL / hasApiKey
// 删除——plan 家族 id 经 entitlement 门控后宿主侧无消费场景（引擎侧模型源已切换
// provider_config.json，见 zcode-subagent-cli preparer.ts）。
export { splitZcodeModelRef } from "./shared/zcode-model-ref.ts";

// 组装层（U2 装配）：discoverAgents 发现→宽容解析→去重→码点序（workflow 侧
// discoverWorkflows 对称范围，第三宿主「列 agents」入口）。
export { discoverAgents } from "./execution/assembly/agents-assembly.ts";

// ── workflow 编排（[cleanup-legacy] 旧引擎编排面退役；workflow2 见下方 workflow2 段）──
// [cleanup-legacy] 共享域类型出口保留（消费方：renderer/runtime/扩展壳的 run 视图与
// port 契约）——定义文件在 shared/，经本 barrel 维持既有导入路径。
export type {
  AgentCallOpts,
  AgentResult,
  ExecutionTraceNode,
  ToolCallEntry,
  WorkerLogEntry,
} from "./shared/agent-call-types.ts";
export { SLUG_MAX_LENGTH } from "./shared/run-vocabulary.ts";

// [兼容读窗口] legacy `.record.jsonl` 读侧常量与词表：run 域持久化已收敛到 workflow2
// 单文件 journal，但存量 v1 盘上记录仍有读侧消费（runtime 事件流读取与模型目标解析的
// 回落分支）——只导出读侧符号，写侧构造器全域禁写（R3 锁）。
export {
  ALL_RUN_OUTCOMES,
  RUN_EVENT_TYPES,
  RUN_EVENTS_SUFFIX,
  type RunOutcome,
} from "./shared/run-vocabulary.ts";
export { type WorkflowRunEvent } from "./shared/run-event-contracts.ts";

// workflow 脚本资产面：registry 契约 + 实现（[cleanup-legacy] lintScript /
// workflow-files / skill-discovery 随 workflow_script 工具退役——runtime 侧新格式
// DAG 静态蓝图由 workflow2 parseCallSiteSkeleton 承接）。
// [规格冲突消解] parseWorkflowDag + script-analysis 方言文件族保留：runtime
// （本枝禁触）的旧 record 读侧 readDag 经 barrel 消费该解析器——删除导出即
// runtime 编译崩。方言硬闸的独立消费面（lintScript / script-generate /
// workflow_script 工具 / 前端蓝图）已全部删除，解析器本体只余 runtime 兼容读
// 一个消费者；其退役随 runtime 旧 record 读侧消亡（30 天保留期清空后成死码）。
export { parseWorkflowDag, WORKFLOW_DAG_DEFAULT_PHASE } from "./shared/workflow-dag-parser.ts";
export type {
  WorkflowDag,
  WorkflowDagEdge,
  WorkflowDagEdgeKind,
  WorkflowDagFindingSummary,
  WorkflowDagLoop,
  WorkflowDagNode,
  WorkflowDagNodeKind,
  WorkflowDagParseResult,
  WorkflowDagPhase,
  WorkflowDagPhaseCertainty,
  WorkflowDagParallelGroup,
} from "./shared/workflow-dag-parser.ts";
export type { WorkflowScriptRegistry } from "./orchestration/models/workflow-script-registry.ts";
export { WorkflowScriptRegistryImpl } from "./orchestration/workflow-script-registry-impl.ts";
// WorkflowScript 实体与按路径加载工厂（第三宿主零复刻脚本加载，G3/S5）。
export {
  loadWorkflowScriptByPath,
  WorkflowScript,
} from "./orchestration/workflow-script-registry-impl.ts";
// workflow 发现/加载（ADR-031 统一资源发现）：discoverWorkflows 为 registry 构造
// 消费（workflow-script-registry-impl）；宿主 list 入口走 loadWorkflows；
// invalidateCache 供宿主在写脚本后主动失效 mtime 缓存。
export {
  discoverWorkflows,
  getWorkflow,
  getWorkflowByPath,
  invalidateCache,
  loadWorkflows,
} from "./orchestration/config-loader.ts";
export type {
  CachedWorkflowMeta,
  WorkflowMeta,
  WorkflowScanConfig,
  WorkflowSource,
} from "./orchestration/config-loader.ts";

// ── workflow-record entry 读侧契约（[规格冲突消解] runtime 禁触面的消费锚）──
// runtime events-projection / workflow-record-projection 的存量条目派生视图消费
// classify + v2 类型族——写点构造器（buildWorkflowRecord*EntryData）的调用方已随
// 旧引擎编排面退役（写点清零，check-record-write-surface R3 全域禁写），本文件
// 只余读侧分类与类型；其退役随 runtime 旧 record 读侧消亡。
export {
  WORKFLOW_RECORD_CUSTOM_TYPE,
  WORKFLOW_STATE_LINK_CUSTOM_TYPE,
  WORKFLOW_RECORD_ENTRY_VERSION,
  classifyWorkflowRecordEntryData,
} from "./orchestration/workflow-record-entry.ts";
export {
  type WorkflowRecordRegisteredEntryData,
  type WorkflowRecordSettledEntryData,
} from "./orchestration/workflow-record-entry.ts";

// 终局证据判定核与保留期维护（workflow-run-store-convergence U3+U4：自
// orchestration/file-run-store.ts 迁入 execution/persistence/，RunStore 写实现
// 身份已退役——生产唯一实现 = pi 壳 JsonlRunStore）。
// [退役 2026-10-18] 原 [C3 常量上收] STATE_DIR_NAME（"workflow-state"）随
// session-store-layout-inversion 布局反转整体退役：run journal 新落点 =
// `<root>/<sid>/workflow/runs/`（runs 目录分量单源 = shared/paths.ts
// getSessionWorkflowRunsDir），旧 `<sessionDir>/workflow-state` 布局与其全部
// 防漂移消费关系消失，全仓零消费点——死导出删除。

// [W1 / D5] 统一保留维护回合入口：run journal prune + record 事件文件 prune 同回合
// 幂等扫描 + 判据②候选数日志。三触发点（新 run 首写 / 新 record 事件文件首写 /
// session_start 兜底）都经此单入口消费——壳生产消费必须走 barrel（深路径仅
// 测试侧 vitest alias 可解析，barrel 先例同上）。
export { runRetentionMaintenanceRound } from "./execution/persistence/run-state-evidence.ts";

// [W1 / D5] session_start 兜底触发点的 record 域目录锚（与 SubagentService 构造点
// 同源同式推导）：getSubagentRecordsDir 给出 records 目录布局，ENV_ROOT_CWD 是
// rootCwd 贯穿 env 名单源（根进程无 env → ctx.cwd 兜底，与 SessionBaselines 推导
// 同式——壳侧复制推导式时经此常量锚定 env 名防漂移）。壳生产消费必须走 barrel。
export { ENV_ROOT_CWD } from "./execution/service/session-baselines.ts";
// [session-store-layout-inversion D2/D3] rootSessionId 贯穿 env 名单源（分区键：workflow
// runs 目录 / subagent 记录目录同键）。壳侧解析分区键时经此常量锚定 env 名防漂移。
export { ENV_ROOT_SESSION_ID } from "./execution/service/session-baselines.ts";
export { getSubagentRecordsDir, getSubagentModelSwitchResultsDir, getSubagentMessageResultsDir } from "./execution/assembly/path-encoding.ts";

// resolvePiWorkflowRunsDir：workflow 域 run 状态目录（`<root>/<rootSid>/workflow/runs/`，
// <root> = shared getSessionStoreDir）的单一权威源——[session-store-layout-inversion
// D2/D3] 分区键 = rootSessionId（run 创建记录字段），record 随 session 整树回收。
// 无参形态锚进程级当前 rootSessionId（setPiWorkflowRootSessionId 绑定，绑定点 =
// SessionBaselines.initSession）；pi 壳 session-lifecycle 以显式 sid 薄消费同一
// 单源（壳侧按 core 同式规则解析 env 贯穿值 → 本 session id）。
export {
  resolvePiWorkflowRunsDir,
  listWorkflowRunsDirs,
  setPiWorkflowRootSessionId,
  clearPiWorkflowRootSessionId,
  hasPiWorkflowRootSessionId,
} from "./execution/assembly/workflow-state-root.ts";

// createPiHostRunEnumeration：pi 宿主 workflow run 的读侧枚举 store（数据根活源
// + session 存储树一级 sid 目录的 workflow/runs/）。消费方 = startupSweep 的枚举
// 注入（runtime 启动扫描；原 pi 壳定时器装配点已随机制退役）——跨包消费，需
// barrel 面；见 pi-host-run-store.ts 头注的分层边界。
export { createPiHostRunEnumeration } from "./execution/assembly/pi-host-run-store.ts";

// [Q2/D9-1] run 注册表（D5 状态机派生视图范围）。[D9]（workflow-run-resume-revision）
// abandon 放弃窗终局化（abandonElapsedInterruptedRuns 及常量/env 通道）已随功能
// 整体移除——「数天后回来仍可 resume」的 run 不再被判死，无主 run 磁盘清理归裁决
// 点 7 对账清理（persistence/run-state-evidence 维护回合族）。中断收编原语 adoptInterruptedRun 与
// 派生视图函数族消费全在 core 内部（收编链 u1b 接线）——按 D3 判定标准不进 barrel。

// ── 共享原语（shared/）───────────────────────────────────────
// agent 展示名归一（渲染层 7 处消费的 SSOT）+ meta 解析 / XML 注入 / 资源发现 /
// thinking 档位序（THINKING_ORDER 定义源 shared/model-ref，model-resolver 为转发）。
export { displayAgentName, displayWorkflowName } from "./shared/agent-ref.ts";
export {
  parseResourceMeta,
  parseResourceMetaDetailed,
} from "./shared/meta-parser.ts";
export { THINKING_ORDER } from "./shared/model-ref.ts";
// [§2.6] 进程级全局槽键单一声明处（壳侧托管槽 dialogQueue/workflowDomainState 同源消费）。
export { GLOBAL_SLOT_KEYS, type GlobalSlotName } from "./shared/global-slots.ts";
// 入口态 fail-fast 断言（tokens 负值、slug 长度）：两个 tool 入口
// 共用的同一份实现（findings g11a-F2；schema 第一道关卡之外，副作用链之前的运行时
// 第二道）。（assertEntryTimeBudget 已随 workflow run 级时间预算机制删除。）
export {
  assertEntryTokenBudget,
  assertSlugWithinLimit,
} from "./shared/entry-guards.ts";
// 资源发现侧（W2③）：discoverResources——agent .md / workflow .js 的多源统一发现
// （ADR-031）——多源扫描 + stem last-writer-wins 合并 + realpath 去重。宿主（zsw
// 回接）经 ScanConfig.hostRoots 注入发现根（source 标签即 ResourceSource 槽位键）；
// 深路径消费在 npm/vendored 发布形态不可达（exports 无
// 深路径通配），故出 barrel。发现链辅助（C5b）：findWorkspaceRoot（project 源根
// 定位）、getCachedParsed/getCachedFileContent（mtime 缓存读取）——getCachedFileContent
// 生产消费在 core 内部 3 处（agents-assembly / config-loader / workflow-script-registry-impl）；
// 壳侧测试 mock 引用不计，深路径同样不可达。conventionRootDirs（约定根路径
// 集合，buildScanTargets 硬编码槽同源单推导）：壳 resource-list-injector 空态
// roots 提示清单消费，杜绝壳侧复刻 join 字面。
export {
  conventionRootDirs,
  discoverResources,
  findWorkspaceRoot,
  getCachedFileContent,
  getCachedParsed,
  isTargetFile,
} from "./shared/resource-discovery.ts";
export type {
  DiscoveredResource,
  ResourceKind,
  ResourceSource,
  ScanConfig,
} from "./shared/resource-discovery.ts";
export { escapeXml, renderXmlSection } from "./shared/xml-injection.ts";
export { collapseToSingleLine } from "./shared/text-safety.ts";

// ── agent-ref 面（契约原语，U1）────────────────────────────────
// agent 引用规范化（normalizeRef 含 `..` 段拒绝——G4 声明的唯一行为收紧，
// ⛔2 样本集验证）+ 引用扩展名常量。
// [2026-09-13 barrel 收窄] invalidAgentRefMessage / InvalidAgentRefMessageOptions
// 已出公共部分（报错文案工厂仅测试深路径消费，报错文案由 normalizeRef 自带）。
export {
  AGENT_REF_EXT,
  normalizeRef,
  WORKFLOW_REF_EXT,
} from "./shared/agent-ref.ts";

// ── workflow 契约范围（U1）──────────────────────────────────────
// workflow 引用规范化（名/路径二分 + 保留字裁决，knownNames 宿主注入——内置
// workflow 名不 core 硬编码）。
// [2026-09-13 barrel 收窄] WORKFLOW_REF_RESERVED_NAMES / NormalizeWorkflowRefOptions /
// NormalizedWorkflowRef / WorkflowRefInvalidReason 已出公共范围（定义文件内部
// 类型闭包 + 常量，保留字裁决行为随 normalizeWorkflowRef 本体）。
export { normalizeWorkflowRef } from "./shared/agent-ref.ts";

// ── 注入渲染路径（shared/injection-render，W3）───────────────────
// 三段 XML（<available_subagents>/<available_workflows>/<available_provider_models>）
// 的 format 纯函数 + Entry 接口从 pi-sw 插件层下沉（D-3）：ModelEntry 并集口径
// （除 id/name 外全字段 optional，红线 5 检查不抛不渲垃圾）、分段条目预算
// （码点序排 + 截尾 + 宿主注入兜底指引；models 段无预算永不截，红线 7）、
// guide 文案宿主注入（core 不内嵌平台文案）。summarizeDescription 随
// WorkflowEntry 链导出（zsw 侧同口径消费）。formatEmptyResourceList 为
// subagents/workflows 两段的空发现态渲染（D4-2 空注入显式化）。
export {
  formatAgentList,
  formatEmptyResourceList,
  formatModelList,
  formatWorkflowList,
  sortByCodepoint,
  summarizeDescription,
} from "./shared/injection-render.ts";
export type {
  AgentEntry,
  InvalidResource,
  ModelEntry,
  WorkflowEntry,
} from "./shared/injection-render.ts";
// [2026-09-13 barrel 收窄] ListFormatOptions / ModelListFormatOptions
// 已出公共部分（定义文件内部类型闭包或仅测试深路径消费）。
// InvalidResource 随 P5 D4-3 入公共部分（workflow-list-injector 经 barrel 消费——
// extensions 源文件只从 barrel 消费 core 符号，H4 formatEmptyResourceList 同款先例）。

// ── 原语（U6a）────────────────────────────────────────────────
// atomic-write：tmp+rename 原子写单一实现（统一 tmp 命名 `.tmp.<pid>.<seq>-<rand>`、
// 失败清理、崩溃残留扫描/清理入口）——core 内部全部写点已收敛于此（U6b）；
// sync/async 两档耐久语义见模块头。bounded-serialize：预算内 JSON 序列化
// （自 pi-sw helpers 平移，输出逐字节一致）。
// [2026-09-13 barrel 收窄] atomicTmpPathFor 与本组类型族（AtomicTmpRef /
// AtomicWriteFileOptions / AtomicWriteOptions / CleanupStaleTmpOptions /
// CleanupStaleTmpResult）已出公共部分（类型为定义文件内部闭包，tmp 命名仅测试
// 深路径消费）；cleanupStaleTmpFiles / listStaleTmpFiles / parseAtomicTmpPath
// 为弱活保留项（scripts/probe-third-host-integration.mjs 探针消费）。
export {
  cleanupStaleTmpFiles,
  listStaleTmpFiles,
  parseAtomicTmpPath,
  writeAtomicFile,
  writeAtomicFileSync,
} from "./shared/atomic-write.ts";
export { boundedPrettySerialize } from "./shared/bounded-serialize.ts";
