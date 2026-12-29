/**
 * SessionService — Facade(门面)。
 *
 * 组合 lifecycle/dispatcher/scanner 三子模块,实现 ISessionService(对外)与三窄接口
 * ILifecycleSessionOps/IDispatcherSessionOps/IScannerSessionOps(对内,按消费者收窄——
 * 见 session-internal.ts;单一实现即编译期防签名漂移检查)。
 *
 * sessions Map 所有权在 SessionLifecycle(S3 写点归位,设计 D2②:Map 连同写点 3 处
 * registerSession.set/removeEntry.delete/clear 迁入 lifecycle);本 Facade 残余域的
 * Map 读点统一经 lifecycle 的 ISessionRegistry 只读查询范围(get/has/keys/values),
 * 对外查询方法退化为一行委托。写/删操作(removeSessionEntry 级)不经 Registry,由
 * Facade 委托 lifecycle(Map 所有者)。
 *
 * 共享 helper(toSummary/findScannedSession)留 Facade,子模块经各自窄接口调用 ——
 * 打断模块环(子模块 → 窄接口 → Facade implements,单向)。launch 参数组装四方法
 * (getSkillPaths/getExtensionPaths/getReplaceSystemPrompt/getLaunchPresetOptions)S6 迁出
 * launch-params.ts 纯函数族,本 Facade 保留一行委托(窄接口声明不变)。
 * onSessionRegistered 订阅接线在构造器(组装根):S5/S6 后订阅者是 projection/records
 * 域模块自身(设计 D2③「换订阅者」),Facade 仅保留 reconciler 对账订阅;按迁移前
 * initializeManagedSession 体内顺序执行(播种 → 子代理注册 → reconciler)。
 *
 * onSessionExit 回调留构造函数:协调 lifecycle/scanner/broker 多方,不归属任一子模块。
 *
 * removeSessionEntry 销毁收敛链（唯一完成入口,四路删除路径汇聚）:[T8 有限拆分 2026-09]
 * 编排段（D1 运行日志登记 → checkpoint/mirror 摘除 → Map 删 → respawn.cancel → 销毁扇出 → 四域
 * dispose → bus.clearSession 全序列）已行为保持抽取至 session-entry-removal.ts——
 * **removeSessionEntry 顺序约束 SSOT（步骤序列 + 与 lifecycle.delete B5 段「didDestroy
 * 先行 → tombstone → dropPartition → trash」的跨文件顺序 + B5 禁止挂回本汇聚链）在该
 * 文件头**;本文件保留公开 wrapper（调用点与测试锁定侧不变）。
 */
import { existsSync } from 'node:fs'
import { getDataDir } from '@taiji/shared/paths'
import { countRunningWorkflowRuns, hasRunningWorkflowRun } from './workflow-run-facts.js'
import type {
  SessionSummary, SessionGroup, ServerMessage, ServerMessageMap, Subagent, BatchDeleteResult, SegmentsMetadataEntry, ProviderId, PlanStateView, SessionRevokeMessageReply, SendPromptReason, SessionSurface } from '@taiji/shared'
import type { SubagentEngineConfigView } from '@zhushanwen/extension-protocol'
// subagent 流状态只读快照形状（B2 subagent-stream-chunk §4.1）：type-only import——
// services 层不 value import 有状态 IO infra（control server 句柄归组合根 index.ts，
// 经 setSubagentStreamStateSource 晚绑定注入，同 setBtwService 模式），仅借 infra 侧
// 接口类型对齐 wire 契约（与 shared session.getSubagentStreamState reply 逐字段一致）。
import type { SubagentTeeStreamState } from '../../infra/subagent-control/subagent-tee.js'
import type {
  ISessionService, IMessageBroker, SessionCreateOptions,
  IEventAdapter, IExtensionService, IConfigService,
} from '../../interfaces.js'
import type { ILifecycleSessionOps, IDispatcherSessionOps, IScannerSessionOps, ISessionRegisterDeps } from './session-internal.js'
import type { IProcessManager, IPiEngine, PiCommandInfo } from '../ports/pi-engine.js'
import { TraceSync } from './trace-sync.js'
import type { SessionTraceSnapshot } from './trace-sync.js'
import { SessionRecords } from './session-records.js'
import { createModelOverrideQuery } from './model-override-query.js'
import type { OversizeAwareResult } from './session-records.js'
import { SessionModelControl } from './session-model-control.js'
import { isModelInRegistry, isProviderInstance, providerHasCredential } from './session-model-guards.js'
import { SessionHistoryReader } from './history-reader.js'
import type { HistoryFileReadResult, HistoryWindowResult } from '../session-history.js'
// chat-log 会话日志绑定（T-b1）：service 生命周期 + 端口暴露 + 种子/销毁转发的协作者。
import { SessionChatLogBinding, readActivePiEntries, type ChatLogBindingDeps } from './chat-log-binding.js'
import type { SessionChatLogPort } from '../ports/session-chat-log.js'
import { resolveSkillPaths, resolveExtensionPaths, resolveReplaceSystemPrompt, resolveLaunchPresetOptions } from './launch-params.js'
// 行为保持抽取的实现体外移（max-lines 门禁）：summary 派生视图 / projection bus 视图构建，
// Facade 保留一行委托，语义注释见各新模块。
import { buildSessionSummary, type SessionSummaryProjectionExtras } from './session-summary.js'
import type { SessionSummaryPublisher } from './session-summary-publisher.js'
import { createProjectionBusView } from './projection-bus-view.js'
// D1 运行日志登记（crash-forensics §3.3 D1）：crash / deleted 事件的 runtime 侧双写源。
import { clearSessionOutcomeFields } from '../../infra/pi/session-file-utils.js'
import type { SessionOrigin } from '@zhushanwen/session-core'
import { getCrashLog } from '../../infra/crash-log.js'
import { captureMachinePiDigest } from '../../infra/crash-correlation.js'
// crash-forensics 运行日志登记挂点域（D1 detailDigest 格式化 + D3 checkpoint / D5 mirror 的
// attach 预置与 reclaim 摘除，§3.3）：实现迁 crash-forensics-hooks.ts（行为保持抽取，
// max-lines 门禁），本 Facade 保留调用点。
import { buildCrashDetailDigest, registerCrashLedgerAttachHooks } from './crash-forensics-hooks.js'
// main（file-lock-unification reaper 下沉，D2 触发点 A）：removeSessionEntry 汇聚点收殓
// 孤儿后台任务——[T8 有限拆分 2026-09] 调用点随销毁收敛链编排迁入 session-entry-removal.ts
// （模块单例直接 import，语义不变），本 Facade 不再消费。
// 后台任务数据域（background-task-sidebar D1/D2/D3/D8，u-runtime-rpc 组装）：
// registry 读 + mtime 轮询 + kill 矩阵实现在 services/background-task/（u-runtime-svc），
// 本 Facade 只做组装接线（组装点注释见构造器 backgroundTasks 赋值处）。
import { BackgroundTaskService, type BackgroundTaskOutputWatcher } from '../background-task/background-task-service.js'
// backgroundTask:updated 广播组装（自本 Facade 行为保持迁出，max-lines 门禁——先例
// crash-forensics-hooks.ts；组装点一行接线在 assembleSubmodules backgroundTasks 赋值处）。
import { publishBackgroundTasksUpdate } from '../background-task/update-broadcast.js'
// [B5 触发点收窄 2026-09-15] plugin sessionData 清理分发已从本模块迁出——真删除路径
// （lifecycle.delete）侧 import 并调用（见 session-lifecycle.ts delete 内 B5 注释）；本模块
// 的 removeSessionEntry 汇聚点同时收三条 session 存活路径（pi 崩溃 exit / forceQuit /
// restore 清场），不得在此触发插件数据清理。
// [T8 有限拆分 2026-09] getPiAgentDir 仅剩的消费点（reaper 收殓入参）随销毁收敛链迁入
// session-entry-removal.ts，本 Facade 不再消费（下方 B5 注释保留为语义登记）。
import type { IConfigStore } from '../ports/config.js'
import type { ISessionStore, SessionOutcome } from '../ports/session.js'
import type { IGitInfoReader } from '../ports/git-info.js'
import type { ITurnIndexScanner } from '../ports/turn-index-scanner.js'
import type { IManagedSessionView, ScannedSession, SendMessageHook } from './types.js'
import type { DeliverySubmitResult, SessionDeliveryRegistry } from './session-delivery-registry.js'
import type { WorkspaceService } from '../workspace/workspace-service.js'
import { SessionLifecycle } from './session-lifecycle.js'
import { RevokeOrchestrator } from './revoke-orchestrator.js'
import { EditResendOrchestrator } from './edit-resend-orchestrator.js'
import type { EditResendOutcome } from './edit-resend-orchestrator.js'
// B3 ensure 链分支（btw-question M2-b 授权）：ensureActive 对 btw 线转自建附着编排。
// type-only（本文件对 btw-service 零 value 依赖，无环——btw-service 不反向 import 本文件）。
import type { BtwService } from './btw-service.js'
// [T8 有限拆分 2026-09] removeSessionEntry 销毁收敛链编排（顺序约束 SSOT，含文件头收敛
// 说明）——行为保持抽取，本 Facade 保留公开 wrapper（测试 spyOn 锁定侧）。
import { SessionEntryRemovalOrchestrator, runDestroyStepIsolated } from './session-entry-removal.js'
// 空闲回收占座原语（idle-pi-reclamation D6-2，u2）。type-only import：
// Seat 实例由 u3 组合根创建后 setter 注入，本模块不持有创建权（不引入运行时依赖环）。
import { RespawnOrchestrator } from './pi-respawn.js'
import { MessageDispatcher, type SystemCommandOutcome } from './message-dispatcher.js'
import { refreshModelSnapshotViaCommand } from './model-snapshot-refresh.js'
// [A1 接线] skill 注入映射源（skill-reload-nondestructive D7）：records/dispatcher 的
// SkillInjector 共享同一晚绑定占位，组合根在 SkillRegistry 构造后 bind 真源（构造顺序环
// 见 LateBoundSkillSource 注释）。
import { LateBoundSkillSource, SkillInjector, type SkillMappingSource } from './skill-injector.js'
import { applySessionOccupancyTransition, userStoppedGate } from './event-interpreter.js'
// DR-1（card-03-2 收口）：变更中守卫单例（与 lifecycle 聚合删除 / ArchiveService /
// SessionManagerHandler 查询侧共用同一事实源）。
import { sessionMutationGuard } from './session-mutation-guard.js'
import { SessionScanner } from './session-scanner.js'
import { SessionListQueryService } from './session-list-query.js'
import { AttachmentStore } from './attachment-store.js'
import { SessionStateProjection, type SessionReplicatedStates } from './session-state-projection.js'
import { PresetService, type PresetResolution } from '../preset-service.js'
// MessageBus（wave:runtime-wiring）：per-session 消息广播核心。setter 注入（同 setConfigService 模式），
// 未注入时所有 bus 调用 no-op（this.messageBus?.publish）。type-only import 避免运行时环
//（MessageBus 不反向依赖 SessionService）。
import type { IMessageBus } from '../message-bus/message-bus.js'
import { isGeneratingTurn } from './types.js'
import { userStoppedMarkStore } from './user-stopped-mark-store.js'



/**
 * background 任务完成通知补投触发（bg-task-notify-durability 第二触发点）的内部命令。
 * 触发无节流——原 60s per-session 节流窗已随 ADR-0122 防御机制清查退役，高频防护
 * 由扩展侧三判据早退承担。命令名与扩展侧注册（extensions/universal/base-tools
 * src/enhance/index.ts 的 pi.registerCommand）是跨包字符串契约，字面量锤定不 import（先例
 * trace-sync 的 /__taiji_get_system_prompt__）——`/__` 双下划线前缀 = 内部命令（前端
 * internal-command-filter 过滤不显示），两处注释互为指针，改名必须同批。
 */
const BG_RECONCILE_COMMAND = '/__taiji_bg_reconcile__'

/**
 * GUI 手动压缩触发（C2 /compact 后台化）的内部命令。命令名与扩展侧注册
 * （extensions/universal/smart-context src/index.ts 的 pi.registerCommand）是跨包
 * 字符串契约，字面量锤定不 import（BG_RECONCILE_COMMAND 同款）——`/__` 双下划线前缀
 * = 内部命令（前端 internal-command-filter 过滤不显示），两处注释互为指针，改名必须
 * 同批。customInstructions 经 encodeURIComponent 编码后拼在命令名后（percent 编码无
 * 空格/换行，pi args 切分 = 首空格后原样余串，扩展侧 decodeURIComponent 可逆还原）。
 */
const BG_COMPACT_COMMAND = '/__taiji_compact__'

/**
 * 同一命令的注册名形态（无斜杠）：pi getCommands 返回的扩展命令 name = 注册名
 * （invocationName，无 `/` 前缀），sendSystemCommand 的 requireCommand 在册探测按此
 * 形态匹配（与 BG_COMPACT_COMMAND 同一契约的两个形态，改名必须同批）。
 */
const BG_COMPACT_COMMAND_NAME = '__taiji_compact__'

/**
 * subagent 流状态数据源端口（B2 subagent-stream-chunk §4.1，session.getSubagentStreamState
 * RPC 的数据源路由半）：(sessionId, subagentId) → SubagentTee 内存三元组只读派生视图，undefined =
 * 该子代理无在管 tee（未注册 / child exit 已清理 / session 不匹配）。实现由组合根注入
 * （control server 句柄归 index.ts——「services 层不 value import 有状态 IO infra」同款约束）。
 */
export type SubagentStreamStateSource = (sessionId: string, subagentId: string) => SubagentTeeStreamState | undefined

// [pi-stall-detection 拆分兼容出口] 宿主实现搬移至 user-stopped-mark-store.ts（行为零变化），
// 既有 import 路径（index.ts / 测试直断言）经此 re-export 保持。
export { userStoppedMarkStore } from './user-stopped-mark-store.js'

export class SessionService implements ISessionService, ILifecycleSessionOps, IDispatcherSessionOps, IScannerSessionOps {
  /**
   * in-flight 恢复注册表已迁 pi-respawn 编排器（u8，D7-③ join 状态 SSOT——自动恢复与
   * 惰性恢复共享，join 语义见 RespawnOrchestrator.ensureRestored）。
   */
  // H2 后组装字段在 assembleSubmodules/registerSessionExitHandler 内赋值——TS strict
  // 的 readonly/definite-assignment 分析不跨方法，故声明为 `!`（先例 server.ts 同款），
  // 赋值只发生在构造器调用的组装方法内，实例外不可见（private）。
  private lifecycle!: SessionLifecycle
  private dispatcher!: MessageDispatcher
  private scanner!: SessionScanner
  /**
   * session.list 通用查询（W4b，设计 §3.3.1）：侧栏分组 + btw 线条目合成的单一入口。
   * 组装在 scanner 之后（依赖 scanner 实例），deps 全部经晚绑定闭包动态读——btwService
   * 由组合根 setBtwService 后置注入，查询时刻才求值（与 getLine 的 late-bound 闭包同模式）。
   */
  private sessionListQuery!: SessionListQueryService
  /**
   * 消息撤回编排域（message-revoke 设计 §3.3 D2，U4）：revokeMessage 六步编排——
   * revoking hold 置位/释放 + cancel active + 定位 + 信令前校验 + nav 信令 + reply。
   * 构造点在 dispatcher 之后（sendSystemCommand 依赖其实例），见 assembleSubmodules。
   */
  private revokeOrchestrator!: RevokeOrchestrator
  /**
   * 编辑重发编排域（edit-resend 设计要点 1）：editAndResend 编排——revoking hold 临界区内
   * 定位 → __taiji_nav__ <entryId> taiji:edited 回退 → 复核 → 派生态失效 → 经 dispatcher
   * sendMessage 投递。构造点在 dispatcher 之后（信令与投递依赖其实例），与 revoke 编排同一
   * 装配段；树语义纯函数与撤回共享 session-tree-snapshot.ts。
   */
  private editResendOrchestrator!: EditResendOrchestrator
  /**
   * [MF-1-7 装配收编] 后置注入槽（组合根创建晚于本类构造，对齐 setMessageBus 先例）：
   * 原进程内活动槽已删，依赖经本 Facade 流转给 dispatcher 与 revoke 编排；注入前按
   * 「组合根未接线」显式失败（fail-fast 保持）。
   */
  private deliveryRegistry?: SessionDeliveryRegistry
  private revocationSignalNotifier?: (sessionId: string) => void
  /** 附件存储域（S1 迁出，零耦合子模块——无 Facade 状态依赖，故不注入 this） */
  // trash 经 ISessionStore.trash 委托（session-lifecycle :1017 同款通道；C-comm-03 禁 value
  // import infra/trash，组合根装配链 = index.ts → sessionStore → 这里）。
  private readonly attachmentStore = new AttachmentStore({ trashFile: (path: string) => this.sessionStore.trash(path) })
  /**
   * 状态派生视图域（S5 迁出至 session-state-projection.ts）：replicated states 快照派生视图族 +
   * context/usage 副作用域。onSessionRegistered 订阅者 = projection 自身（构造器组装期
   * 先于本 Facade 剩余订阅体注册，播种顺序与迁移前逐一等价）；销毁经 onSessionDisposed
   * 由 removeSessionEntry 第 12 步直调。
   */
  private projection!: SessionStateProjection
  /** trace/system-prompt 同步域（S4 迁出，构造器内组装 deps——见构造器注释） */
  private traceSync!: TraceSync
  /**
   * 模型/思考等级控制域（S6 迁出至 session-model-control.ts）：switchModel /
   * setThinkingLevel 的 RPC + 回执普查 + 实例失效 + 直写双派生视图。销毁无域状态（不持
   * per-session Map），无 onSessionDisposed。
   */
  private modelControl!: SessionModelControl
  /**
   * ConfigService 引用（组合根注入）。getReplaceSystemPrompt 委托用——
   * spawn pi 时透传用户配置的替换系统提示词。经 setter 注入而非构造参数，与
   * setModelContextWindowResolver 同模式，避免破坏 SessionService 的 18+ 测试调用点。
   * 未注入时 getReplaceSystemPrompt 返回 undefined（pi 走默认系统提示词）。
   */
  private configService: IConfigService | null = null
  /**
   * PresetService 引用（组合根注入）。getLaunchPresetOptions 委托用——
   * spawn pi 时按用户选定的 launch preset 构建 extension/skill/tool args。
   * 经 setter 注入（同 setConfigService 模式），未注入时 getLaunchPresetOptions
   * 返回 undefined（调用方 session-lifecycle fallback 到现有 getExtensionPaths/getSkillPaths）。
   * 见 pi-launch-presets 设计文档 §8.1。
   */
  private presetService: PresetService | null = null
  /**
   * BtwService 引用（组合根注入，btw-question B3 裁决 + M2-b）：ensureActive 对 btw 线
   * 转自建附着编排（restore 路径 findScannedSession 只扫 sessions/，btw 线目录不在其扫描范围
   * ——V5 核实结论；D1⑥ 回收后续问的附着入口）。经 setter 注入（同 setConfigService
   * 模式，避免破坏现有测试构造点）；未注入时 btw 线 fall through 既有 restore 链
   *（存量测试零变更，对 btw 线的失败形态与注入前一致）。
   */
  /**
   * btw 能力注入（组合根 setBtwService 晚于构造）。ensureProcess 必选（ensureActive 主链
   * 必经）；getLine 可选（btw 线离线尾读的线文件解析增强——缺失时 historyReader 的
   * resolve 返回 undefined，尾读按异常态 warn 空页，主链不受影响）；listAllLines 可选
   * （session.list 的线条目合成源——缺失时查询只返侧栏口径，线查询返回空组）。
   */
  private btwService: (Pick<BtwService, 'ensureProcess'> & Partial<Pick<BtwService, 'getLine' | 'listAllLines'>>) | null = null
  /**
   * subagent 流状态数据源（B2 subagent-stream-chunk §4.1，组合根晚绑定注入）：实现与
   * 语义见文件头 SubagentStreamStateSource。未注入（存量测试构造 / control 未启用）时
   * getSubagentStreamState 恒返回 found:false 缺省形态（协议合法回执，非错误）。
   */
  private subagentStreamStateSource: SubagentStreamStateSource | null = null
  /**
   * U6：能力对账回调（组合根绑 modelService.reconcileModelCapabilities，附着路径调用）。
   */
  private modelCapabilityReconciler: ((sessionId: string) => Promise<unknown>) | null = null

  /**
   * session 删除回调（组合根注入 terminalService.destroySessionPties）。
   * 主动 delete（lifecycle.delete）和进程异常退出（onSessionExit）均经 removeSessionEntry
   * 汇聚触发，同步销毁该 session 绑定的 PTY。
   */
  private onSessionDelete: ((sessionId: string) => void) | null = null
  /** chat-log 会话日志绑定（T-b1，setChatLog 晚绑定注入；未注入 = 全部能力按「无日志」降级）。 */
  private readonly chatLogBinding = new SessionChatLogBinding()

  /** chat-log 端口（transport handler 经 ctx.sessionService.chatLog 消费；未注入 = 文件直读降级）。 */
  get chatLog(): SessionChatLogPort | undefined { return this.chatLogBinding.port }
  /**
   * S3-W2：session 创建回调（PluginService 注入——session 事件注册表定向投递）。
   * 全部创建入口（lifecycle create/restoreSession/forkSession）经
   * notifySessionCreated 收敛触发。回调异常不外抛（创建主流程优先）。
   */
  private onSessionCreated: ((summary: SessionSummary) => void) | null = null
  /**
   * S3-W2：session 销毁回调（同上）。全部删除路径汇聚于 removeSessionEntry
   * （lifecycle.delete 主动删 / onSessionExit 进程退出 / restore 清场），触发点在彼处。
   *
   * D6a（integrity-hardening §3.6）：升级为回调列表。该槽原是单函数槽且已被
   * PluginService（didDestroy 投递）占用，挂起 UI 请求清理（server 的
   * extensionTimeoutMgr 汇聚清理）无处可挂——单槽语义下后注册者会覆盖前者。
   * 列表语义允许多方注册，既有注入方（PluginService）行为不变，逐个隔离异常。
   */
  private readonly onSessionDestroyedHandlers: Array<(summary: SessionSummary) => void> = []
  /**
   * [plugin-header-action-modal-points AP-4/u5a] session 激活回调列表（relay ②）。触发点 =
   * transport 层 session.switch 成功分支（含自动 restore）经 notifySessionActivated。
   * 追加式列表（D6a 同款）：显式禁单槽——setOnSessionCreated 单槽是反面教材（其注释已写
   * 「二次调用会覆盖」），PluginService 的 didActivate 投递与未来其他消费方互不挤占。
   */
  private readonly onSessionActivatedHandlers: Array<(summary: SessionSummary) => void> = []

  /**
   * plan 退出失效回调（P2-2 失效链；MF-1-7 编排下沉）：abortPlan 发出 '/plan abort'
   * 成功后上抛，transport 层（server.ts setServices 注册）消费——摘除 runtime pending
   * + 广播失效帧。service 层不持有失效链实现（extensionTimeoutMgr 在 transport 编排层），
   * 回调缺失时跳过（仅测试最小构造形态；组合根恒注入）。
   */
  private onPlanAborted: ((sessionId: string) => void) | null = null
  /**
   * MessageBus 引用（组合根注入，wave:runtime-wiring）。
   *
   * session 级消息（带 sessionId payload）单通道走 bus.publish（per-session 单调 seq +
   * ring buffer + 订阅者广播；wave:perf-w09 D1-2 删双写后唯一通道），全局消息（无 sessionId）
   * 仍走 broker.broadcast 盲广播。session 销毁时调 bus.clearSession 彻底清理
   * （removeSessionEntry 触发，所有删除路径汇聚处）。
   *
   * 经 setter 注入（同 setConfigService/setPresetService/setOnSessionDelete 模式），
   * 避免破坏 SessionService 的 25+ 测试构造调用点。未注入时所有 bus 调用 no-op（this.messageBus?.*）。
   */
  private messageBus: IMessageBus | null = null
  /**
   * [A1 接线] skill 注入映射源的晚绑定占位（skill-reload-nondestructive D7 切源）。
   *
   * 为什么是占位而非构造注入：SkillRegistry 与 SessionService 互为依赖（registry 的
   * 变更通知要 sessionService 的活跃表/cwd，sessionService 的注入器要 registry 的扫描），
   * 构造顺序无解——SessionService 构造期持本占位组装 records/dispatcher 的 SkillInjector
   * （两者共享同一实例，bind 后同源），组合根在 SkillRegistry 构造后调
   * bindSkillMappingSource 绑真源（先于 server.start，生产不可达未绑定态；未绑定读取
   * → injector 侧 mapping_unavailable notice，D8 禁止静默）。经 setter 而非构造参数，
   * 同 setMessageBus 模式——避免破坏 SessionService 的 25+ 测试构造调用点。
   */
  private readonly skillSource = new LateBoundSkillSource()
  /**
   * 写 2 挂钩的派生视图专用 bus 视图缓存：getter 每次 publish 都会读，按底层 bus 身份
   * memoize（setMessageBus 晚期注入/替换后自动重建）。
   */
  private projectionBusView: { bus: IMessageBus; wrapped: IMessageBus } | null = null
  /**
   * composer-gen-stats（u3 写 2）：state_changed 发布后置 tap（重登记 sid→modelKey 映射
   * + 推新模型快照帧）。经 setter 注入（组合根绑 GenStatsService.onModelSwitched，
   * 同 setConfigService 模式——GenStatsService 依赖 sessionService，构造注入会成环）。
   * 未注入时挂钩 no-op（既有行为不变）。
   */
  private genStatsModelSwitchTap: ((sessionId: string, modelId: string) => void) | null = null
  /**
   * 后台任务数据域（background-task-sidebar，u-runtime-rpc 组装；实现在 u-runtime-svc）。
   *
   * 公有成员（非 ISessionService 接口侧）：SessionMessageHandler 经 ctx 的结构化可选属性
   * （SessionHandlerContext.sessionService 交叉类型）读取 3 RPC 消费端口——组合根 server.ts
   * 的 ctx 字面量静态类型是 ISessionService，可选属性结构兼容使其零改动通过类型检查。
   *
   * 接线三件事（构造器组装 + removeSessionEntry 退订）：
   * ① onTasksChanged → publishBackgroundTasksUpdate：组装 backgroundTask:updated payload
   *    经 messageBus session 级 publish（单 payload 对象、sessionId 必带，规则 1/7）；
   * ② start()：2s mtime 轮询（D2 触发点①；事件钩子触发点②的组合根接线在 index.ts
   *    adapterFactory——EventAdapter 第三参，非本文件领地）；
   * ③ removeSessionEntry 汇聚点 unwatch（D8③，与 reaper 触发点 A 同挂点）。
   */
  backgroundTasks!: BackgroundTaskService
  /**
   * history 读编排域（S6 迁出、turn-boundary-index 落位于 history-reader.ts）：索引窗口
   * 读取（TurnIndexStore reader 自持 + 单次快照选窗）+ [u6] 游标翻页 + inflight 合并。
   * 销毁经 onSessionDisposed 由 removeSessionEntry 第 12 步直调（与 traceSync/projection/
   * 子代理并列）；真删除专属取消经 onSessionDeleted 转发（u-lifecycle 挂点接线）。
   */
  private historyReader!: SessionHistoryReader
  /**
   * subagent/workflow 记录域（S6/D2③ 迁出至 session-records.ts）：W18 派生缓存族 +
   * 磁盘读侧/动作/引擎配置。onSessionRegistered 订阅者 = 子代理自身（构造器组装期
   * 注册顺序在 projection 之后、reconciler 之前——播种 → 子代理注册 → 对账，与迁移前
   * Facade 订阅体内顺序逐一等价）；销毁经 onSessionDisposed 由 removeSessionEntry
   * 第 12 步直调（与 traceSync/projection 并列）。
   */
  private records!: SessionRecords
  /**
   * E 程序 M2（dead 投影事实源）：本进程内 pi 进程已退出且未 restore 的 session 簿记。
   * 退出收敛链置位（onSessionExit），registerSession（restore 复活）清除；载体选
   * registry 侧集合而非 view 扩展字段——退出链 removeSessionEntry 已删 Map 条目，
   * 字段无处附著。读口：toSummary（注册表路径 dead 投影）+ IScannerSessionOps.
   * isSessionExited（磁盘路径 dead 投影，快照与增量帧同源一致）。
   */
  private readonly exitedSessionIds = new Set<string>()
  /**
   * E 程序：摘要投影与增量发布单点（SessionSummaryPublisher）。组合根后置注入
   * （setSummaryPublisher，与 setBtwService 同型 late-bound setter）；未注入时
   * 各触发点闭包 no-op（测试装配零变化）。
   */
  private summaryPublisher: SessionSummaryPublisher | undefined
  /**
   * E 程序 G4：挂起待答 UI 请求计数源（组合根注入 server.getPendingUiRequests 闭包，
   * late-bound——server 构造早于本 Facade）。toSummary / 快照路径经它填
   * pendingUiRequests；未注入 = 字段缺省（旧投影行为）。
   */
  private pendingUiCountSource: ((sessionId: string) => number) | undefined
  /**
   * pi 崩溃自动恢复编排（crash-resilience §3.3 D7，u8-pi-respawn）。构造器内组装（deps 窄
   * 注入，同 traceSync/子代理形态），三条挂点：
   * - 调度 = 本构造器 pm.onSessionExit 链尾部（该链只对非主动退出通知；forceQuitSession
   *   在 dispatcher 手工编排、exit 事件被双层检查拦截不经此链——挂错会把用户强制退出的
   *   session 自动复活，设计 A7 反向验收）；
   * - 取消 = removeSessionEntry 汇聚点（主动删 / 进程退出 / forceQuit / restore 清场全覆盖，
   *   与 bus.clearSession / reaper 同挂点先例）；
   * - 全量取消 = shutdown 序列（组合根 index.ts，先于 server.stop 内的 destroyAll）。
   * messageBus 经 getter 动态读（setMessageBus 晚期注入语义，同 registerDeps 模式——未注入
   * 时 publish no-op）。
   */
  private respawn!: RespawnOrchestrator
  /**
   * 销毁收敛链编排（T8 有限拆分 2026-09，行为保持抽取）：removeSessionEntry 汇聚链的
   * 编排段（D1 运行日志登记 → checkpoint/mirror 摘除 → … → bus.clearSession 全序列 + 跨文件 B5
   * 顺序约束说明）。顺序约束 SSOT 与 deps 接口（= 销毁扇出合作方清单）见
   * session-entry-removal.ts 文件头；本 Facade 只保留公开 wrapper（四路删除路径的调用点
   * 与测试 spyOn 锁定侧不变）。构造器尾部组装（deps 闭包全部惰性动态读，组装位置仅求
   * 阅读顺序自然）。
   */
  private entryRemoval!: SessionEntryRemovalOrchestrator
  /**
   * per-sid 最近查看时间戳（idle pi reclamation 设计 D2 #6，u1b）。
   *
   * 存储位置固定为 session-service 侧 per-sid Map——形态先例 ActiveSessionResolver
   * （plugin-service/api/session-api.ts）：可注入实例持有状态，收敛模块级可变全局
   * （测试隔离、随实例生命周期生灭）。写方 = session.switch 处理器（不依赖 RPC
   * touch——switch 不必然伴随 RPC 调用）；读方 = 空闲 reaper 的查看豁免判定
   * （u2，30 分钟窗口内不回收）。
   *
   * 不能用 MessageBus 订阅者信号替代：renderer 对侧栏 list 全量订阅
   * （useSessionStreamSync），hasSubscribers(sid) 恒真，reaper 会永不回收（设计 §1.1 事实 4）。
   *
   * 刻意不在本单元做删除清理：清理挂点 = lifecycle.delete（removeSessionEntry 汇聚
   * 点），该领地归 u2 的 session-lifecycle.ts（计划 R4 登记）；回收态保留条目是设计
   * 意图——非候选无害（豁免判定只会多豁免不会误杀），恢复后继续有效；量级每 sid 一个数字。
   */
  private readonly lastViewedAtBySession = new Map<string, number>()

  constructor(
    private readonly pm: IProcessManager,
    private readonly broker: IMessageBroker,
    private readonly adapterFactory: (sessionId: string, send: (msg: ServerMessage) => void, cwd?: string) => IEventAdapter,
    private readonly projectRoot: string,
    private readonly extensionService: IExtensionService,
    private readonly configStore: IConfigStore,
    private readonly sessionStore: ISessionStore,
    private readonly gitInfoReader: IGitInfoReader,
    private readonly workspaceService: WorkspaceService,
    messageBus?: IMessageBus,
    /**
     * turn 边界索引扫描 port（historyReader 索引构建与窗口校验的 infra IO 原语，C-comm-03
     * 须经 port）。可选 = 存量测试构造零波及；infra 实装由组合根 index.ts 装配注入（services
     * 层禁 value import infra 实现），未注入时 history 索引路径 fail-fast（reader.store 的
     * scannerPort 抛错并给恢复动作），尾读兼容分支不受影响。
     */
    private readonly turnIndexScanner?: ITurnIndexScanner,
  ) {
    // 构造器瘦身（H2）：9 子模块组装 + 创建侧订阅接线与 pi 崩溃 exit 编排分离为两个
    // 私有方法（行为零变化——语句顺序逐行保持，时序不变式钉在各方法 JSDoc）。
    this.assembleSubmodules(messageBus)
    this.registerSessionExitHandler()
  }

  /**
   * 子模块组装 + 创建侧订阅接线（H2 从构造器抽取，行为零变化——语句顺序逐行保持）。
   *
   * 本方法体内语句顺序 = 装配时序契约，重排前逐条核对：
   * - lifecycle 先于 dispatcher 构造：lifecycle 的 forceQuitFallback 闭包引用
   *   this.dispatcher，惰性求值（restore 发生在全部组装后，dispatcher 已就绪）；
   *   projection / 子代理实例必须先构造后 subscribe。
   * - onSessionRegistered 订阅顺序（组装根，S3 seam→S5/S6 换订阅者，设计 D2②）：
   *   projection（W7 播种）→ records（W18 缓存注册）→ reconciler（U6 对账，
   *   fire-and-forget）→ checkpoint（D3）旁路订阅（原 D5 mirror 订阅已随
   *   inflight-mirror 模块删除）——「播种 → 子代理注册 → 对账」顺序与迁移前
   *   Facade 订阅体内顺序逐一等价，不得重排。
   */
  private assembleSubmodules(messageBus?: IMessageBus): void {
    // 子模块注入 this(Facade 半构造时仅存引用,其方法在 Facade 完全构造后才被调用)。
    // registerDeps(S3/D2②):registerSession 装配依赖窄注入——send 闭包对晚期注入状态
    // (messageBus)经 getter 每次调用动态读,与原 Facade 内联闭包捕获 this 的语义逐字等价。
    const registerDeps: ISessionRegisterDeps = {
      adapterFactory: this.adapterFactory,
      getMessageBus: () => this.messageBus,
      broadcastGlobal: (msg) => this.broker.broadcast(msg),
    }
    this.lifecycle = new SessionLifecycle(this, this.pm, this.configStore, this.sessionStore, this.workspaceService, registerDeps, {
      // D4：restore-abort 失败（abort RPC 超时/断链）的强杀收敛兜底——复用 dispatcher.forceQuit
      // （幂等：进程已死时成功返回；进程活着时走 forceQuitSession 完整收敛链 = K 语义日志 +
      // 置标记 + 全复位广播）。闭包惰性求值：lifecycle 先于 dispatcher 构造，调用发生在
      // restore 时（dispatcher 已就绪）。
      forceQuitFallback: (sessionId) => this.dispatcher.forceQuit(sessionId),
    })
    // userStopped 拦截链接线：宿主 Map 存取（上方 store）+ abort 能力（dispatcher.abort
    // 完整链——成功收尾广播 / 失败超时强杀收敛）。gate 未 configure 时全部 no-op/抛错，
    // 本构造器是生产唯一接线点（测试可经 resetForTest + 局部 configure 替换）。
    // [U2 修复] source='convergence'：agent_start 挂点掐的是 runtime 自动拦截的旁路
    // turn（非用户操作），终态 reason 写 'Convergence abort (auto)' 与用户 abort 可区分
    //（日志/终态不得谎报用户语义；aborted 完成帧广播保持不变——前端 no-op）。
    userStoppedGate.configure({
      marks: userStoppedMarkStore,
      abortSession: (sessionId) => this.dispatcher.abort(sessionId, 'convergence'),
    })
    // trace/system-prompt 同步域（S4 迁出至 trace-sync.ts）：deps 窄注入——session 查询经
    // lifecycle（Map 所有者）只读侧，messageBus 经 getter 每次调用动态读（setter 晚期注入
    // 语义与原 Facade 字段直读逐字等价，未注入时广播 no-op）。
    this.traceSync = new TraceSync({
      pm: this.pm,
      sessionStore: this.sessionStore,
      getSession: (sessionId) => this.lifecycle.get(sessionId),
      getMessageBus: () => this.messageBus,
    })
    // 模型控制域（S6 迁出至 session-model-control.ts）：deps 窄注入——session 定位经
    // lifecycle 只读侧、实例失效经 projection、trace 补充拉取经 traceSync（全部既有公有面）。
    this.modelControl = new SessionModelControl({
      getSession: (sessionId) => this.lifecycle.get(sessionId),
      getReplicatedStates: (sessionId) => this.projection.getReplicatedStates(sessionId),
      syncTraceEntries: (sessionId, trigger) => this.traceSync.syncTraceEntries(sessionId, trigger),
      // U2：停止态/回收态切换先经 ensureActive 拉活或 join 同一 in-flight。
      ensureActive: (sessionId) => this.ensureActive(sessionId),
      // `Model not found` 三型分型的两判（configService 晚期注入 → 闭包内每次调用动态读；
      // 未注入 / listProviders 抛错时 fail-open，宁可落双因文案也不误报更「确定」的码）。
      isModelRegistered: (provider, modelId) => isModelInRegistry(this.configService, provider, modelId),
      hasProviderCredential: (provider) => providerHasCredential(this.configService, provider),
      // provider-instances K1：实例分型（注册表命中但 pi 进程在会话加载时才注册实例）。
      isProviderInstance: (provider) => isProviderInstance(this.configService, provider),
      // U3/D9 ②：路由条目分支的扩展装载态查询（extensionService 构造注入，闭包动态读
      // disabled-packages.json；未注入 extensionService 的测试构造按 fail-open 返 true）。
      isRouteExtensionLoadable: () => !(this.extensionService?.isRouteExtensionDisabled() ?? false),
      // 按需重载 pi 模型快照（自愈链唯一刷新入口）：编排见 model-snapshot-refresh.ts。
      // 晚绑定——dispatcher 在 assembleSubmodules 中晚于本构造赋值。Host Bridge 直发
      //（C2 命令式控制）：callPiBridge 缺席（端口未实装）→ {ok:false} 走旧命令链。
      refreshModelSnapshot: (sessionId) => refreshModelSnapshotViaCommand(
        this.dispatcher ? (sid, line, req) => this.dispatcher.sendSystemCommand(sid, line, req) : undefined,
        sessionId,
        (sid, method, params) => this.pm.callPiBridge?.(sid, method, params) ?? Promise.resolve({ ok: false as const }),
      ),
    })
    // history 读编排域（S6 迁出、turn-boundary-index 落位 history-reader.ts）：deps 窄注入——pm（在场性
    // 查询 + 兼容链）与 sessionStore（定位/转换链）。[组合接线裁定] 构造点签名冻结：TurnIndexStore
    // 由 reader 构造时自持，删除挂点经 reader.onSessionDeleted 转发（u-lifecycle），不在本文件
    // 重复实例化 store。
    // [btw-question 重载链修复] resolveBtwThreadFile：btw 线历史读取的线文件解析，查
    // BtwService 注册表（rebuildFromDisk 启动重建的内存派生视图）。late-bound 闭包——btwService
    // 在组合根晚于本构造（setBtwService 注入），未注入（存量测试构造）时 resolve 返回
    // undefined → btw 判别 miss 走主会话定位，主会话路径零影响。
    // [C-comm-03] scanner：turn 边界扫描 port 从本 Facade 构造参透传（组合根 index.ts 装配
    // infra 实装——services 层禁 value import infra 实现，无缺省绑定；未注入走索引路径 fail-fast）。
    this.historyReader = new SessionHistoryReader({
      pm: this.pm,
      sessionStore: this.sessionStore,
      resolveBtwThreadFile: (sessionId) => this.btwService?.getLine?.(sessionId)?.sessionFilePath,
      scanner: this.turnIndexScanner,
    })
    // 状态派生视图域（S5 迁出至 session-state-projection.ts）：deps 窄注入——session 查询经
    // lifecycle（Map 所有者）只读侧，messageBus 经 getter 每次调用动态读（setter 晚期注入
    // 语义与原 Facade 字段直读逐字等价）；fetchContext / persistSessionOutcome /
    // tryPersistProjectBinding 留 Facade（ISessionService 契约 / dispatcher 窄接口单一实现 /
    // 私有 helper），经回调闭包注入（registerDeps 同款模式）。
    this.projection = new SessionStateProjection({
      pm: this.pm,
      getSession: (sessionId) => this.lifecycle.get(sessionId),
      hasSession: (sessionId) => this.lifecycle.has(sessionId),
      // composer-gen-stats（u3 写 2）：派生视图用带 state_changed 后置 tap 的 bus 视图（其余
      // 消费方 registerDeps/traceSync/子代理保持裸 bus——tap 只需挂在真汇聚点上）
      getMessageBus: () => this.getProjectionBusWithGenStatsTap(),
      fetchContext: (sessionId) => this.fetchContext(sessionId),
      persistSessionOutcome: (sessionId, outcome, reason) => this.persistSessionOutcome(sessionId, outcome, reason),
      tryPersistProjectBinding: (session) => this.tryPersistProjectBinding(session),
      // [E 程序 T2] 回合终态写点改走摘要增量通道：persistSessionOutcome 后经 publisher
      // 单会话 upsert（无变化零帧；diff 恒发帧频度契约 = 每回合终态恰好一帧 upsert，
      // 护栏测试 broadcast-session-list-fanout.test.ts 钉住）。publisher 未注入（测试装配）
      // = no-op。
      notifyTurnEndUpsert: (sessionId) => this.summaryPublisher?.notifySessionChanged(sessionId, 'turn-end'),
    })
    // subagent/workflow 记录域（S6 迁出至 session-records.ts）：deps 窄注入——session 存在性
    // 经 lifecycle（Map 所有者）只读侧，messageBus 经 getter 每次调用动态读（setter 晚期注入
    // 语义与原 Facade 字段直读逐字等价）。
    // [W8] deprecated 死键 getExtensionPaths 已删除（W4 冷启动回退源单源化为
    // readDiscoveredEnginesFallback 后无消费方，构造点随 W8 宿主接线同批收尾）。
    this.records = new SessionRecords({
      pm: this.pm,
      sessionStore: this.sessionStore,
      hasSession: (sessionId) => this.lifecycle.has(sessionId),
      // [A1 接线] subagentAction 的 skill 注入 project 扫描基准（与 getSessionCwd 同源）
      getSessionCwd: (sessionId) => this.getSessionCwd(sessionId),
      getMessageBus: () => this.messageBus,
      // [subagent-model-switch U2 接线] 详情载荷覆盖状态查询的生产后端（磁盘派生视图查询，
      // model-override-query.ts）：session 域内部装配（deps 依赖本域 sessionStore——
      // 与 traceSync/子代理等域内构造同范式）；测试经 deps.modelOverrideQuery 显式
      // mock 覆盖（U1「端口缺席 = 载荷不造键」语义不受影响）。
      modelOverrideQuery: createModelOverrideQuery({}),
      // [E 程序 N1] 派生视图发布后同拍计数回调（publishRecordChanges 尾部，帧命中即调）。
      notifyCountsChanged: (sessionId) => this.summaryPublisher?.notifySessionChanged(sessionId, 'counts'),
    }, new SkillInjector(this.skillSource))
    // pi 崩溃自动恢复编排组装（u8，D7）：restore = 恢复执行内核（唯一执行点，join 注册表内
    // 运行）——lifecycle.restoreSession 全流程（附着自动走 u4c 预算化 restore 路径——⑤档超
    // 阈值走逆序分块最小规范化（流式 strip + 首行 cwd fallback，
    // 见 restore-seeding.normalizeLargeSessionFileMinimal））+ 恢复成功出口（onRestoreSuccess
    // 随内核执行恰一次，join 方不重复发布）。全部恢复入口（惰性 ensureActive / 手动
    // session.restore RPC / startup-reattach）经 facade.restoreSession（ensureRestored join
    // 包装）收敛到本内核 [switch-race-window 修复]：原 reattach 与手动 RPC 直连 facade 绕过
    // 注册表，恢复窗口内并发的 ensureActive 快路径拿到半成品 client 误报切换失败。
    //
    // [chat-log filelog] 无种子步骤：文件即日志，恢复不搬移日志——尾读器游标从文件长度
    // 重新得到，消费方重连后取快照（instance 必变，规则 1 自然接受并整体替换）。
    // 崩溃恢复横幅等提示记录照常经 message-bus 发布，随快照在途段与提示段可得。
    this.respawn = new RespawnOrchestrator({
      // isActive 检查走可选调用：挂点在崩溃收敛链（onSessionExit）内，任何异常都会打断
      // exitCallbacks 多播——检查是 best-effort 优化（attemptRespawn 触发时还有复查 +
      // restore 失败链兜底），port 缺失时按「不活跃」继续，不让检查本身成为新故障源。
      isActive: (sessionId) => this.pm.hasClient?.(sessionId) ?? false,
      restore: async (sessionId) => {
        const summary = await this.lifecycle.restoreSession(sessionId)
        this.onRestoreSuccess(sessionId)
        // [消息域 L3] outbox 启动校验边沿：restore 完成边沿恰一次——本内核是全部恢复
        // 入口（startup-reattach / 手动 session.restore RPC / 惰性 ensureActive / 崩溃
        // respawn）的 join 单飞唯一执行点，尾部调用天然满足「每条恢复路径一次」且并发
        // join 不双跑。pi 进程（重）获取后对 outbox pending 与 lastDelivered 单槽按 pi
        // entries 存在性裁决（重发同 id / 清槽 / deferred）。fire-and-forget：校验不阻塞
        // 恢复返回，失败留痕不上抛（恢复成功不因校验翻车；内部 pi 不可用走 deferred 等
        // 事件边沿，无时间窗）。agent_settled 边沿对 deferred 项的重查归 registry 内部。
        void this.deliveryRegistry?.verifyOutboxOnStartup(sessionId).catch((e: unknown) => {
          console.warn(`[session-service] outbox startup verify failed (re-check at next restore/agent_settled edge, sessionId=${sessionId}):`, e)
        })
        return summary
      },
      publish: (sessionId, msg) => this.messageBus?.publish(sessionId, msg),
    })

    // 创建侧订阅接线(组装根,S3 seam→S5/S6 换订阅者,设计 D2②):onSessionRegistered 同步直发按
    // 订阅顺序执行——projection 先订阅(W7 播种,registerReplicatedStates)→ 子代理订阅
    // (ensureRecordEntriesCache(W18))→ reconciler 对账(U6,fire-and-forget .catch 降级——现状
    // 如此)。订阅扇出不设异常隔离、异常直接传播(与迁移前 Facade 订阅体内顺序调用等价)。
    this.projection.subscribe(this.lifecycle)
    this.records.subscribe(this.lifecycle)
    // [E 程序 M2] restore 复活清 dead 簿记：registerSession（create/restore/fork 三入口
    // 汇聚点）即退出集合摘除——restore 后回正常投影（dead 防穿越由客户端 store 继承，
    // runtime 侧事实源在此归零）。
    this.lifecycle.onSessionRegistered((sessionId) => {
      this.exitedSessionIds.delete(sessionId)
    })
    this.lifecycle.onSessionRegistered((sessionId) => {
      // U6（D2②）：session 附着触发能力对账（getAvailableModels vs 配置聚合，drift 经
      // setCapabilityDriftSink 上报 + runtime 日志）。一次调用，fire-and-forget——对账是
      // 纯旁路诊断，失败绝不阻断附着（内部已降级，catch 双保险）。
      if (this.modelCapabilityReconciler) {
        // 降级不吞错（harden b23-3）：对账是纯旁路诊断，失败绝不阻断附着主链，但必须留痕可归因
        // （能力漂移对账长期静默失败 = 防御机制失效）。
        this.modelCapabilityReconciler(sessionId).catch((e: unknown) => console.error(`[session-service] capability reconcile failed (sessionId=${sessionId}):`, e))
      }
    })
    // D3 checkpoint 的 attach 挂点（crash-forensics §3.3）：订阅体迁
    // crash-forensics-hooks.ts（行为保持抽取，语义注释见该模块；原 D5 mirror 订阅
    // 已随 inflight-mirror 模块删除）。注册位置/时序不变：排在 reconciler 订阅
    // 之后，与迁移前订阅的注册位置等价（上方「播种 → 子代理注册 → 对账」顺序契约
    // 不受影响）。
    registerCrashLedgerAttachHooks(this.lifecycle, {
      getSession: (sessionId) => this.lifecycle.get(sessionId),
      activityAt: (sessionId) => this.pm.getClient(sessionId)?.lastActivityAt,
      viewedAt: (sessionId) => this.getSessionLastViewedAt(sessionId),
    })
    // [u2 内核化] dispatcher 不持有注入器（skill 注入在 delivery registry 投递路径）——
    // registry 构造点（runtime/src/index.ts）传 sessionService.skillMappingSource 共源。
    this.dispatcher = new MessageDispatcher(this, this.pm, this.workspaceService, messageBus)
    this.scanner = new SessionScanner(this, this.sessionStore, this.gitInfoReader)
    // session.list 通用查询（W4b）：deps 经晚绑定闭包动态读（btwService/lifecycle 均可后置注入）
    this.sessionListQuery = new SessionListQueryService({
      listSidebarGroups: () => this.scanner.listPersistedSessions(),
      listBtwLines: () => this.btwService?.listAllLines?.() ?? [],
      // [chat-flow-consistency D1 合并修正] 派生布尔 isGenerating 已删，忙闲读口 = occupancy
      // 派生（isGeneratingTurn 单点定义）；registry 未命中保持 undefined（与原 ?. 链同形）。
      isLineGenerating: (sessionId) => {
        const s = this.lifecycle.get(sessionId)
        return s ? isGeneratingTurn(s.occupancy?.turn) : undefined
      },
    })

    // 消息撤回编排域（message-revoke D2，U4）：deps 窄注入——occupancy 经 lifecycle 只读侧、
    // workflow 检查经子代理磁盘扫描（W17 workflow-record entry，run 启动冷路径立即落盘）、
    // 信令经 dispatcher.sendSystemCommand 旁路。
    this.revokeOrchestrator = new RevokeOrchestrator({
      getSession: (sessionId) => this.lifecycle.get(sessionId),
      ensureActive: (sessionId) => this.ensureActive(sessionId),
      hasRunningWorkflow: async (sessionId) => hasRunningWorkflowRun(sessionId, getDataDir()),
      // [message-revoke U6d] 撤回派生态失效：SessionRecords 丢 cursor + forceFullRebuild
      // 强制全量重建（plan 路径接 leafId 裁剪、subagent/workflow 照实保留）——复审 F2 拆边
      // 窄接口已接线（U4 曾以 no-op 占位，U6d 交付后核销；session 无激活缓存条目时
      // SessionRecords 侧内部 no-op，冷启动路径已各自接裁剪）。
      invalidateDerivedState: (sessionId) => this.records.invalidateDerivedState(sessionId),
      // [MF-1-7] 撤回信号广播路径：后置注入槽动态读（未注入时 no-op——对齐原活动槽 null 取值语义）。
      notifyEntryInvalidation: (sessionId) => this.revocationSignalNotifier?.(sessionId),
      // [MF-1-7] 投递注册表：后置注入槽动态读（getter 延迟解析——注册表晚于本类构造）。
      registry: () => this.deliveryRegistry,
      sendSystemCommand: (sid, cmd, req) => this.dispatcher.sendSystemCommand(sid, cmd, req),
    })

    // 编辑重发编排域（edit-resend 设计要点 1）：deps 与撤回编排同源七件 + sendMessage 投递
    // 入口（dispatcher.sendMessage = BeforeSend hook + submitToKernel，与 delivery.submit
    // 同一受理面；经本 Facade 的 sendMessage 走同一组合点）。信令 label 固定 taiji:edited
    //（LabelEntry 审计锚，runtime 侧引用 shared TAIJI_NAV_LABEL_EDITED，编排内构造）。
    this.editResendOrchestrator = new EditResendOrchestrator({
      getSession: (sessionId) => this.lifecycle.get(sessionId),
      ensureActive: (sessionId) => this.ensureActive(sessionId),
      hasRunningWorkflow: async (sessionId) => hasRunningWorkflowRun(sessionId, getDataDir()),
      invalidateDerivedState: (sessionId) => this.records.invalidateDerivedState(sessionId),
      notifyEntryInvalidation: (sessionId) => this.revocationSignalNotifier?.(sessionId),
      registry: () => this.deliveryRegistry,
      sendSystemCommand: (sid, cmd, req) => this.dispatcher.sendSystemCommand(sid, cmd, req),
      // Host Bridge 直发（C1 命令式控制）：callPiBridge 缺席（端口未实装）→ {ok:false} 走旧命令链。
      callPiBridge: (sid, method, params) => this.pm.callPiBridge?.(sid, method, params) ?? Promise.resolve({ ok: false as const }),
      sendMessage: (sid, content, images, clientUuid) =>
        this.sendMessage(sid, content, images, clientUuid),
    })

    // 后台任务域组装（u-runtime-rpc①②）：广播回调经 this.messageBus 动态读（getter 语义，
    // 与 registerDeps/traceSync 的晚期注入同款——setMessageBus 后置注入前触发时 publish
    // no-op）。piAgentDir 用默认 getPiAgentDir() 动态推导（生产正确；测试经 vi.mock
    // pi-paths 指向 tmp）。
    this.backgroundTasks = new BackgroundTaskService({
      // 广播组装迁 background-task/update-broadcast.ts（行为保持抽取，max-lines 门禁）；
      // 闭包内 backgroundTasks/messageBus 均调用时刻动态读（getter 语义不变）。
      onTasksChanged: (sessionId) => publishBackgroundTasksUpdate(this.backgroundTasks, this.messageBus, sessionId),
    })

    // 销毁收敛链编排组装（T8 有限拆分）：deps 窄注入 = 销毁扇出合作方清单（逐项语义见
    // SessionEntryRemovalDeps docstring）。晚期注入状态（messageBus / onSessionDelete /
    // onSessionDestroyedHandlers）经闭包每次调用动态读——setter 后置注入语义与原字段直读
    // 逐字等价；模块单例（crash log / checkpoint / mirror / gate / reaper）由编排器
    // 直接 import，不经本组装面。
    this.entryRemoval = new SessionEntryRemovalOrchestrator({
      getSession: (sessionId) => this.lifecycle.get(sessionId),
      removeEntry: (sessionId) => this.lifecycle.removeEntry(sessionId),
      toSummary: (session) => this.toSummary(session),
      cancelRespawn: (sessionId) => this.respawn.cancel(sessionId),
      clearSessionViewed: (sessionId) => this.clearSessionViewed(sessionId),
      fireOnSessionDelete: (sessionId) => this.onSessionDelete?.(sessionId),
      getOnSessionDestroyedHandlers: () => this.onSessionDestroyedHandlers,
      unwatchBackgroundTasks: (sessionId) => this.backgroundTasks.unwatch(sessionId),
      disposeHistoryReader: (sessionId) => this.historyReader.onSessionDisposed(sessionId),
      disposeTraceSync: (sessionId) => this.traceSync.onSessionDisposed(sessionId),
      disposeProjection: (sessionId) => this.projection.onSessionDisposed(sessionId),
      disposeRecords: (sessionId) => this.records.onSessionDisposed(sessionId),
      clearMessageBusSession: (sessionId) => this.messageBus?.clearSession(sessionId),
      disposeFileLogState: (sessionId) => this.chatLogBinding.dispose(sessionId),
    })

  }

  /**
   * pi 崩溃 exit 编排（H2 从构造器抽取，行为零变化——回调体语句顺序逐行保持）。
   *
   * 🔒 时序不变式（SSOT 钉在此处，重排前逐条核对）：
   * - session.exited 的 messageBus.publish 必须先于 removeSessionEntry——后者内部调
   *   bus.clearSession 清订阅者集合，clearSession 之后再 publish 等于送空集合，订阅
   *   renderer 一条也收不到（wave:perf-w07/w09：进程退出标记 dead + toast 丢失）。
   * - occupancy 'full-reset' 行同样必须在 removeSessionEntry（内部 bus.clearSession）
   *   之前发布——同因 clearSession 断流，重连 renderer 会回放出永久占用派生视图
   *   （session-dead-structural-fixes D2 挂点，u3b）。
   * - W4 stopped 终态写在 removeSessionEntry 之后：session 是 delete 前缓存的引用，
   *   persistSessionOutcome 的内部 get 在条目删除后返回 undefined，不能走它（首终态
   *   优先语义见回调体内注释）。
   * - respawn.crashExit 收尾是设计裁决：本链天然不含 forceQuitSession（dispatcher 手工
   *   编排 + exit 事件双层检查拦截）与 intentional destroy（process-manager 拦截）——
   *   用户手动强杀的 session 结构性不触发崩溃上报（crash-resilience D7，A7 反向验收）；
   *   上报前检查（active / in-flight restore）在 crashExit 内。
   *   （原 5s 延迟自动恢复调度已随 ADR-0122 防御机制清查退役——崩溃显式上报，恢复
   *   决策归用户。）
   */
  private registerSessionExitHandler(): void {
    // 进程崩溃清理:协调 adapter detach / Map 删 / 列表刷新 / session.exited 广播
    this.pm.onSessionExit((sessionId, code, stderr) => {
      const session = this.lifecycle.get(sessionId)
      if (!session) return
      // [code-harden RT-4#1] 本回调体改为「前置段 try + 终态段 finally 必达」结构：
      // 运行日志登记/detach 等前置步失败只降级日志；三步终态（session.exited 广播 / full-reset /
      // removeEntry）与 stopped 终态 / config.sessions / respawn.schedule 收尾在 finally
      // 中继续收敛——任一步异常不再让终态记录/列表广播/自动恢复承诺丢失、异常上抛成
      // uncaughtException 连坐全 runtime。逐步隔离复用 runDestroyStepIsolated（与
      // removeSessionEntry 编排链同一范式：日志 + crash log 登记 reason=destroy-chain-step-failed）。
      // D1 运行日志登记（crash-forensics §3.3 D1 写入点矩阵「pi crash」行）：onSessionExit 链是 pi
      // 意外死亡的唯一通知路径（intentional destroy 被 process-manager 进程表检查拦截不经
      // 此链），在此记 crash 与既有 session.exited 推送同点双写。stderr 为 rpc-client 透传的
      // 尾部 10 行摘要（getStderrTail 同源形态）；exitCode=null 表达信号致死（回调链不携带
      // signal 名，digest 兜底行注明形态）。fire-and-forget，不阻塞死亡清理链。
      runDestroyStepIsolated('crash-log.crash', sessionId, () => {
        getCrashLog().append({
          layer: 'pi',
          event: 'crash',
          sessionId,
          exitCode: code,
          detailDigest: buildCrashDetailDigest(code, stderr),
          // D10（crash-correlation）：崩溃时刻的机器检查侧 taiji 家族 pi 幸存者摘要——跨实例
          // 连坐归因的 ledger 视图（2026-09-20 连坐崩溃实证：本 session 四次 SIGTERM 死亡
          // 均为机器级扫杀连坐，runtime 侧 exit code 143 无从归因，机器检查侧快照是关键证据）。
          // best-effort：ps 失败返回空串（字段全可空语义），不阻塞死亡清理链。
          machinePiDigest: captureMachinePiDigest(),
        })
      })
      runDestroyStepIsolated('adapter.detach', sessionId, () => {
        session.adapter.detach()
      })
      // [消息域 L3] pi 断连 → 投递域收尾（语义已变）：旧 D10 批量回排队 + heldForVerdict
      // 裁决抑制已随两态内核退役；现在的 onPiDisconnected 只做两件——close 的 abort 等待
      // 在进程死亡边沿收敛（closeDisconnectHandlers，必须有触发点）+ attempted 条目逐条
      // 「结果未知」上报。断连不当未送达：outbox pending 记录保留（attempted 已置真），
      // 不终态化不重投；重投裁决归 pi 进程（重）获取的 restore 完成边沿
      // （verifyOutboxOnStartup 单槽校验），不在此做任何裁决。
      runDestroyStepIsolated('delivery.onPiDisconnected', sessionId, () => {
        this.deliveryRegistry?.onPiDisconnected(sessionId)
      })

      // 构建人类可读的退出原因（含 stderr 尾部，诊断价值 > 敏感性风险，本地工具场景）
      const reason = stderr
        ? `Session process exited (code: ${code})\n\n${stderr}`
        : `Session process exited (code: ${code})`

      // wave:perf-w07（D1-1）：session.exited 补 bus publish（stream 类：分配 seq 入 ring）。
      // 顺序约束：必须在 removeSessionEntry 之前——它内部调 bus.clearSession 清订阅者集合，
      // clearSession 之后再 publish 等于送空集合，订阅 renderer 一条也收不到（进程退出标记
      // dead + toast 丢失）。wave:perf-w09（D1-2）：broadcast 路径已删，publish 是唯一通道
      //（renderer 全量订阅覆盖 list 内全部 session，见 useSessionStreamSync）。
      // occupancy #10（session-dead-structural-fixes D2 挂点迁移，u3b；失败路径进程异常退出路径）：
      // 占用中 pi 死亡时 agent_settled / compaction_end 永不会发出（二者只从 pi run/compact
      // finally 触发），'full-reset' 行兜底——四维全复位（turn 机器 idle 行 + compacting/bash/
      // handingOff 布尔维全 false patch，结构上不再有「只复位一边」），否则重连 renderer 经
      // stateSnapshot 回放恢复的是永久的占用派生视图。须在 removeSessionEntry（内部
      // bus.clearSession）之前。
      // 注意：此处 session 是 delete 前缓存的引用，removeSessionEntry 后 Map 条目已删除
      // 统一经 removeSessionEntry（触发 onSessionDelete 清 pendingReload 等残留）
      try {
        const exitedMsg: ServerMessage = { type: 'session.exited', payload: { sessionId, code, reason } }
        this.messageBus?.publish(sessionId, exitedMsg)
        applySessionOccupancyTransition(session, this.messageBus, 'full-reset')
      } catch (e: unknown) {
        // 广播/occupancy 复位失败不得拦截 removeEntry 及后续收敛（终态必达，RT-4#1）
        console.error(`[session-service] onSessionExit terminal broadcast failed (sessionId=${sessionId}):`, e)
      }

      try {
        this.removeSessionEntry(sessionId)

        // W4：进程异常退出写 stopped 终态（在 Map 条目删除后，直接用已取的 session 对象，
        // 不走 persistSessionOutcome 的内部 get——删除后 get 返回 undefined）
        if (session.sessionFilePath) {
          // W2-5/W8：已有任意终态（done/error/stopped）则不覆盖。
          // 正常 turn 完成时 handleTurnEndSideEffects 已写 'done'；随后 pi 进程正常退出触发本回调，
          // 此处若再写 'stopped' 会覆盖已写入的 'done'。进程退出是正常结束的副作用，非用户中止。
          // W8：abort 路径 dispatcher 已写 'stopped' + 原始 abort reason，随后进程退出触发本回调时，
          // 若再次用「Process exited (code: N)」覆盖，会丢失 dispatcher 写入的原始 abort reason——
          // 第一个终态优先（abort 是用户主动行为，reason 比 process exit 更具诊断价值）。
          const existingOutcome = this.sessionStore.extractSessionOutcome(session.sessionFilePath)
          if (existingOutcome !== 'done' && existingOutcome !== 'error' && existingOutcome !== 'stopped') {
            this.sessionStore.persistSessionEnd(
              session.sessionFilePath,
              'stopped',
              `Process exited (code: ${code})`,
            )
          }
        }

        // [E 程序 M1/M2] 退出收敛改走摘要增量通道（原 config.sessions 直调已删——整表
        // 广播面收敛到 publisher 单点 [过渡] 通道）：置位 dead 簿记后经 publisher 发
        // status='dead' 的 upsert（removed 帧会把它从列表抹掉，破坏 dead 语义的置灰 /
        // 「重新打开」入口）。publisher 对 scanned 形态（注册表条目已删）+ exited 簿记
        // 投影 dead；快照路径（scanner）同源一致（isSessionExited 读同一集合）。
        // [E 程序 Phase 2] 列表刷新 = session.summary 增量帧（双壳 store upsert 消费）。
        // publisher 未注入（测试装配）= no-op。
        this.exitedSessionIds.add(sessionId)
        this.summaryPublisher?.notifySessionChanged(sessionId, 'terminal')
        // session.exited（独立事件，区别于 message.error 的「单次消息失败」语义）：
        // 前端据此标记 session dead 态 + 插入 error 消息 + toast 提示。
        //（wave:perf-w09：exitedMsg 的 broadcast 路径已删——session 级单通道，上方 publish 唯一出口。）

        // u8（crash-resilience D7-①）挂点沿用：非主动退出 → 崩溃显式上报（ADR-0122——
        // 原 5s 延迟自动恢复已退役）。挂在本链（而非 session.exited 消息生产点）是设计
        // 裁决：本链天然不含 forceQuitSession（dispatcher 手工编排 + exit 事件双层检查
        // 拦截）与 intentional destroy（process-manager 按 processes.has 拦截）——用户
        // 手动强制退出的 session 结构性不触发崩溃上报（A7 反向验收）。
        // 上报前检查（active / restoringSessions in-flight）在 crashExit 内。
        this.respawn.crashExit(sessionId)
      } catch (e: unknown) {
        // 收敛尾段（removeEntry / stopped 终态 / 列表广播 / respawn 承诺）失败显形：
        // 不得静默吞掉，也不得沿 pm 回调多播上抛（RT-4#1）。
        console.error(`[session-service] onSessionExit convergence tail failed (sessionId=${sessionId}):`, e)
      }
    })
  }

  /**
   * 注入摘要投影与增量发布单点（E 程序，组合根在 SessionService 构造后调用）。setter
   * 注入同 setConfigService/setBtwService 惯例（避免破坏现有测试构造点）；未注入时
   * 各触发点闭包 no-op（测试装配零变化）。
   */
  setSummaryPublisher(publisher: SessionSummaryPublisher): void {
    this.summaryPublisher = publisher
  }

  /**
   * 注入挂起待答 UI 请求计数源（E 程序 G4；组合根传 server.getPendingUiRequests 长度
   * 闭包——server 构造早于本 Facade，闭包动态解析）。
   */
  setPendingUiCountSource(source: (sessionId: string) => number): void {
    this.pendingUiCountSource = source
  }

  /**
   * E 程序 M2：pi 进程已退出且未 restore 的簿记查询（退出收敛链置位，registerSession
   * 复活清除）。IScannerSessionOps.isSessionExited 的实现——磁盘扫描路径经它报 dead
   * 投影（SessionScanner 以本 Facade 作 svc 注入，成员需公开可见以满足窄接口）。
   */
  isSessionExited(sessionId: string): boolean {
    return this.exitedSessionIds.has(sessionId)
  }

  /**
   * E 程序 flushAll 读源（git 边沿全表 diff）：侧栏全量 summary 平铺。与
   * listPersistedSessions 同源（scanner.listGrouped），仅形态差异（扁平 vs 分组）。
   */
  listAllSidebarSummaries(): SessionSummary[] {
    return this.listPersistedSessions().flatMap((g) => g.sessions)
  }

  /**
   * 注入 ConfigService（组合根在所有服务构造后调用）。
   * getReplaceSystemPrompt 委托用——spawn pi 时透传用户配置的替换系统提示词。
   */
  setConfigService(configService: IConfigService): void {
    this.configService = configService
  }

  /**
   * 注入 PresetService（组合根在所有服务构造后调用）。
   * getLaunchPresetOptions 委托用——spawn pi 时按 launch preset 构建 args。
   * 与 setConfigService 同模式（setter 注入，避免破坏现有测试构造点）。
   */
  setPresetService(presetService: PresetService): void {
    this.presetService = presetService
  }

  /**
   * 注入 BtwService（组合根在 BtwService 构造后、server.start 前调用，M2-b/B2 授权接线）。
   * ensureActive 的 btw 分支依赖——窄接口只取 ensureProcess（alive → ensureProcess 直返；
   * 进程死亡 → spawn→switch→附着断言 reattach）。
   */
  setBtwService(btwService: Pick<BtwService, 'ensureProcess'> & Partial<Pick<BtwService, 'getLine'>>): void {
    this.btwService = btwService
  }

  /**
   * 注入 subagent 流状态数据源（B2 subagent-stream-chunk §4.1；组合根在
   * initControlServer 后接线）。消费方按调用时刻解析（闭包内 getActiveControlServer
   * 延迟取实例），注入时机无需先于 control server 激活。
   */
  setSubagentStreamStateSource(source: SubagentStreamStateSource): void {
    this.subagentStreamStateSource = source
  }

  /** session 删除回调注入（组合根绑 terminalService.destroySessionPties）。 */
  setOnSessionDelete(handler: (sessionId: string) => void): void {
    this.onSessionDelete = handler
  }

  /** 注入 chat-log 绑定（文件即日志）：尾读器注册表所有权在组合根，本 Facade 只转发。 */
  setChatLog(deps: ChatLogBindingDeps): void {
    this.chatLogBinding.bind(deps)
  }

  /** S3-W2：注入 session 创建回调（PluginService 绑 session 事件注册表投递）。 */
  setOnSessionCreated(handler: (summary: SessionSummary) => void): void {
    this.onSessionCreated = handler
  }

  /**
   * S3-W2：注入 session 销毁回调（触发点 removeSessionEntry）。
   * D6a：追加式注册（非覆盖）——回调列表语义，PluginService 的 didDestroy 投递与
   * transport 层的挂起 UI 请求清理（server.ts setServices 注册）互不挤占。
   */
  setOnSessionDestroyed(handler: (summary: SessionSummary) => void): void {
    this.onSessionDestroyedHandlers.push(handler)
  }

  /**
   * [plugin-header-action-modal-points AP-4/u5a] 注入 session 激活回调（relay ③ 注册侧）。
   * 追加式注册（D6a 同款，非覆盖）——禁改写为 setOnSessionCreated 式单槽。
   */
  onSessionActivated(handler: (summary: SessionSummary) => void): void {
    this.onSessionActivatedHandlers.push(handler)
  }

  /**
   * [plugin-header-action-modal-points AP-4/u5a] session 激活通知（relay ②，唯一触发点 =
   * session-message-handler 的 session.switch 成功分支，含自动 restore）。回调逐个隔离
   * 异常（notifySessionCreated 同款 best-effort 降级），不阻断 switch 主流程。
   */
  notifySessionActivated(summary: SessionSummary): void {
    for (const handler of this.onSessionActivatedHandlers) {
      try {
        handler(summary)
      } catch (e: unknown) {
        // 降级策略（best-effort）：激活投递异常不阻断 switch 主流程，仅落日志供排查。
        console.error(`[session-service] onSessionActivated listener error (sessionId=${summary.id}):`, e)
      }
    }
  }

  /**
   * 注入 plan 退出失效回调（组合根 server.ts setServices 注册，与 setOnSessionDestroyed
   * 同点同形态）：abortPlan prompt 成功后上抛 sessionId，transport 层消费失效链。
   */
  setOnPlanAborted(handler: (sessionId: string) => void): void {
    this.onPlanAborted = handler
  }

  /**
   * U6（D2② 在线对账）：注入能力对账回调（组合根绑 modelService.reconcileModelCapabilities）。
   * session 附着路径（registerSession 的 onSessionRegistered 订阅,S3 前为 initializeManagedSession
   * 体内调用）fire-and-forget 调用——失败不阻断附着（内部降级：引擎不可用 / RPC 失败一律
   * 返回空）。窄回调签名避免 SessionService 反向持有 ModelService 引用（modelService 依赖
   * sessionService，构造注入会成环）。
   */
  setModelCapabilityReconciler(reconciler: (sessionId: string) => Promise<unknown>): void {
    this.modelCapabilityReconciler = reconciler
  }

  /**
   * 注入 MessageBus 单例（组合根在所有服务构造后调用，wave:runtime-wiring）。
   *
   * session 级消息（带 sessionId payload）单通道走 bus.publish（wave:perf-w09 D1-2 删双写后
   * 唯一通道）；session 销毁时 removeSessionEntry 调 bus.clearSession。未注入时所有 bus 调用
   * no-op，与 setConfigService/setOnMessageComplete 同模式（nullable 注入，不破坏现有测试构造点）。
   *
   * bus 有两条注入通道：①构造参数（index.ts 构造 SessionService 时传入，经构造器传导给
   * dispatcher）；②本 setter（后置注入）。走 ② 时 dispatcher 已在构造器中创建（持有旧 bus
   * 或 undefined），故此处必须同步回填 dispatcher.setMessageBus——否则 dispatcher 的全部
   * session 级发布静默 no-op（null-safe 但消息丢失）。组合根两条通道都走（幂等：回填同一
   * 引用无副作用）。
   */
  setMessageBus(bus: IMessageBus): void {
    this.messageBus = bus
    this.dispatcher.setMessageBus(bus)
  }

  /**
   * 注入输出文件观测器（realtime-file-refresh E14，组合根在 sessionService 构造后调用）：
   * 转发 BackgroundTaskService（订阅表与 refCount 归 service，fs.watch IO 归 infra）。
   * 与 setMessageBus / setConfigService 同模式（setter 注入，避免破坏现有测试构造点）。
   */
  setOutputFileWatcher(watcher: BackgroundTaskOutputWatcher): void {
    this.backgroundTasks.setOutputFileWatcher(watcher)
  }

  /**
   * [MF-1-7 装配收编] 后置注入投递注册表（组合根创建后调用）：转发 dispatcher + 存槽
   * 供 revoke 编排 getter 动态读；幂等。
   */
  setDeliveryRegistry(registry: SessionDeliveryRegistry): void {
    this.deliveryRegistry = registry
    this.dispatcher.setDeliveryRegistry(registry)
  }

  /**
   * [MF-1-7 装配收编] 后置注入撤回信号广播路径（组合根在 pluginService 就绪后调用）；
   * 未注入时广播路径 no-op（与原活动槽未注册语义一致）。
   */
  setRevocationSignalNotifier(notifier: (sessionId: string) => void): void {
    this.revocationSignalNotifier = notifier
  }

  /**
   * [A1 接线] 绑定 skill 注入映射源真源（组合根在 SkillRegistry 构造后调用一次，
   * skill-reload-nondestructive D7）。records/dispatcher 的 SkillInjector 构造期已持
   * skillSource 占位，bind 后共享同源。getter 供组合根为 delivery registry 组装
   * 同源 injector（三个注入挂点一份映射源，单权威）。
   */
  bindSkillMappingSource(source: SkillMappingSource): void {
    this.skillSource.bind(source)
  }

  /** [A1 接线] skillSource 占位的对外只读侧（组合根 delivery registry 组装用）。 */
  get skillMappingSource(): SkillMappingSource {
    return this.skillSource
  }

  /**
   * composer-gen-stats（u3 写 2，MF9 固定帧序）：注入「state_changed 发布后置 tap」。
   * 派生视图每次 publish session.state_changed 后同步调 tap(sid, modelId)——tap 内重登记
   * GenStatsService 的 sid→modelKey 映射并推新模型快照帧。帧序构造性成立：bus.publish
   * 同步完成 WS 送达后才进 tap（单 WS 连接有序送达：先 state_changed → 后 stats_update），
   * 插件路径 renderer 的 modelId 先由 state_changed 帧更新，快照帧不会被前端校验误丢。
   */
  setGenStatsModelSwitchTap(tap: (sessionId: string, modelId: string) => void): void {
    this.genStatsModelSwitchTap = tap
  }

  /**
   * 派生视图专用 bus 视图：透传全部 IMessageBus 方法，仅在 publish session.state_changed
   * 后同步触发写 2 tap（重登记+推快照帧）。全 runtime 唯一 state_changed 生产点 =
   * 派生视图的 publishStateChangedFromSnapshot（publish 前有同值 diff 抑制），故「bus 边界
   * 拦截该 type」≡「在 state_changed 广播处挂接」——不触碰 session-state-projection.ts
   * 即可拿到真汇聚点（composer-gen-stats 设计 D4 写 2 挂接点的实装核实结论）。
   */
  private getProjectionBusWithGenStatsTap(): IMessageBus | null {
    if (!this.messageBus) return null
    if (this.projectionBusView?.bus !== this.messageBus) {
      const bus = this.messageBus
      // wrapped 构建迁 projection-bus-view.ts（createProjectionBusView，行为保持抽取）；
      // tap 闭包保留动态读 this.genStatsModelSwitchTap（晚期注入语义与原内联逐字等价）。
      this.projectionBusView = {
        bus,
        wrapped: createProjectionBusView(
          bus,
          (sessionId, modelId) => this.genStatsModelSwitchTap?.(sessionId, modelId),
        ),
      }
    }
    return this.projectionBusView.wrapped
  }

  // ── ISessionService:纯委托(lifecycle / dispatcher / scanner)─────

  async create(cwd?: string, label?: string, options?: SessionCreateOptions): Promise<SessionSummary> { return this.lifecycle.create(cwd, label, options) }
  /**
   * DR-1（card-03-2 同构收口）：变更中守卫登记上移到服务门面——GUI session.delete 与 agent
   * delete_session 两入口同经本委托，await 窗口（死亡收尾 fireDeathDisposition 先于「目标不可寻址」
   * 落地）内 agent send/watch 在存在性门口被拒、claim 零入账（watch 长挂根因在两类入口同构关闭）。
   * 聚合删除（deleteByCwd）的逐项窗口在 lifecycle 内部、不经本方法——由 lifecycle.deleteByCwd
   * 循环内直接登记；同 id 与本方法并发 acquire 由守卫引用计数对称释放。
   */
  async delete(sessionId: string): Promise<void> {
    sessionMutationGuard.acquire(sessionId)
    try {
      return await this.lifecycle.delete(sessionId)
    } finally {
      sessionMutationGuard.release(sessionId)
    }
  }
  async deleteByCwd(cwd: string): Promise<BatchDeleteResult> { return this.lifecycle.deleteByCwd(cwd) }
  /**
   * 系统信令入口公开委托（revoke-orchestrator 走 dispatcher deps 同一实现）。旁路契约
   * （不经 hook / 不经内核）见 MessageDispatcher.sendSystemCommand。
   */
  async sendSystemCommand(sessionId: string, commandLine: string, requireCommand?: string): Promise<SystemCommandOutcome> {
    return this.dispatcher.sendSystemCommand(sessionId, commandLine, requireCommand)
  }
  async renameSession(sessionId: string, newName: string): Promise<void> { return this.lifecycle.renameSession(sessionId, newName) }
  /**
   * 恢复入口（join 内建）：全部恢复调用方（惰性 ensureActive / 手动 session.restore RPC /
   * startup-reattach）经本 facade 收敛进 in-flight 注册表——恢复全程单次执行
   * （P-respawn-join），并发第二调用方 join（等待同一 Promise），不报错不双跑。
   *
   * [switch-race-window 修复] 原 facade 直连 lifecycle.restoreSession，reattach 与手动 RPC
   * 绕过注册表：恢复窗口内（spawn 已登记 client、registerSession 未落 sessions Map，典型
   * ~700ms）并发的 ensureActive 快路径拿到半成品 client、getSummary 落空，session.switch
   * 误报「切换失败但实际能进」；窗口内手动 restore 还会清场杀掉在途 pi 重开。收进注册表后
   * ensureActive 对任意来源的在途恢复 join。
   */
  async restoreSession(sessionId: string): Promise<SessionSummary> {
    await this.respawn.ensureRestored(sessionId)
    const summary = this.getSummary(sessionId)
    if (!summary) {
      throw new Error(`Session ${sessionId} restored but summary unavailable`)
    }
    return summary
  }

  /**
   * [D3] 恢复成功出口（判别 → 发布 session.restored → 核销崩溃登记），委托 respawn
   * 编排器（崩溃登记状态全在其内）。生产唯一调用点 = restoreSession facade 成功尾部；
   * 组装级测试的 restoreSession 替身（spy 掉 lifecycle 的 FS/spawn 链）按同一契约
   * 在成功尾部调用本方法，保证发布判别链与生产一致。
   */
  onRestoreSuccess(sessionId: string): void {
    this.respawn.onRestoreSuccess(sessionId)
  }
  async forkSession(
    srcSessionId: string,
    fromPiEntryId: string | undefined,
    includeFrom: boolean,
    label?: string,
    opts?: {
      fromMessageTimestamp?: number
      fromMessageRole?: string
      /** Staging Mode（ADR-0056）：composer 暂存的模型覆盖，优先于源 preset.modelOverride。 */
      modelOverride?: string
      /** Staging Mode（ADR-0056）：composer 暂存的思考等级覆盖，优先于源 preset.thinkingLevel。 */
      thinkingOverride?: string
    },
  ): Promise<SessionSummary> {
    // 编排半截（find 合并 + timestamp 解析）S6 迁入 lifecycle.forkSession（始与终同模块，
    // 失败模式 B 消除）；本委托透传原始参数，语义详见 session-lifecycle.ts。
    return this.lifecycle.forkSession(srcSessionId, fromPiEntryId, includeFrom, label, opts)
  }

  async sendMessage(
    sessionId: string,
    content: string,
    images?: Array<{ data: string; mimeType: string }>,
    clientUuid?: string,
    requireCommand?: string,
    intent?: 'interrupt-at-turn-boundary' | 'after-run',
  ): Promise<{ blocked: boolean; rejected?: boolean; receipt?: DeliverySubmitResult; reason?: SendPromptReason }> {
    return this.dispatcher.sendMessage(sessionId, content, images, clientUuid, requireCommand, intent)
  }
  // [HISTORICAL] sendSubagentMessage（marker 半成品通道）已删除（composer 四符号设计 D2）：
  // base64 隐藏注释前缀在 extension 侧零消费方，且经主 agent 转发违背
  // 「直达 subagent」目标——定向消息改走 subagentAction(message/start)。
  // [pi-stall-detection U4] source：session_manager abort 工具通路的机器分型传参（'agent'）——
  // agent 发起的 abort 不是用户操作，终态写区分性文案（transport 层唯一非缺省调用点）。
  async abort(sessionId: string, source?: 'agent'): Promise<void> { return this.dispatcher.abort(sessionId, source) }
  /** 输出速率判卡自动中断编排转发（output-stall-guard；检测器在 session-lifecycle attach 点接线）。 */
  abortForOutputStall(sessionId: string, opts?: { stallCount: number }): Promise<void> { return this.dispatcher.abortForOutputStall(sessionId, opts) }
  /** 强制退出卡死 session（sidebar 右键入口，杀 pi 进程 + stopped 收敛）。 */
  async forceQuit(sessionId: string): Promise<void> { return this.dispatcher.forceQuit(sessionId) }
  /** bash 投递回执（started/settled/rejected + 可选失败原因），1:1 透传 dispatcher（翻译层在 transport）。 */
  async sendBash(sessionId: string, command: string, excludeFromContext?: boolean): Promise<{ status: 'started' | 'settled' | 'rejected'; error?: string }> {
    return this.dispatcher.sendBash(sessionId, command, excludeFromContext)
  }
  async abortBash(sessionId: string): Promise<{ sent: boolean }> { return this.dispatcher.abortBash(sessionId) }
  /**
   * W1（fix-chat-flow-order 探针 ②）：run 级联结束（pi agent_settled，晚于 pi finally 的
   * bash 落盘 flush）→ dispatcher 按序发布 per-session bash 待落列（D2 双分支延迟的 flush 路径）。
   * 经 EventInterpreter.onAgentSettled 回调注入（组合根 index.ts）。
   */
  flushPendingBashResults(sessionId: string): void { this.dispatcher.flushPendingBashResults(sessionId) }
  /**
   * 手动触发后台压缩（C2 /compact 后台化，接口契约见 interfaces.ts）：经 sendSystemCommand
   * 旁路通道送达 smart-context 扩展后台管理器（requireCommand = 命令在册校验）。
   *
   * 投递前校验（C2 复审）：`__taiji_compact__` 命令未注册（smart-context 扩展未加载）时
   * pi 会把 `/__taiji_compact__ ...` 原文当用户消息直投 LLM——requireCommand 探测
   * （client.getCommands 实时查询）fail-closed 拦截该形态，命令串永不进模型（E14 结构性
   * 防线）。旁路通道自带 ensureActive 交接（pi 被空闲回收时先拉活）+ touchActivity。
   *
   * 执行形态：await 命令执行（内部命令同步跑、不进模型、无 turn，命令 handler 只做启动
   * 判定不等待压缩全程——毫秒级）后 reply，受理语义保持。非 'sent' 终态（extension-missing /
   * pi-reclaimed / error）抛错 → RPC reject → renderer useChat.compactBackground catch 后
   * toast compactStartFailed 兜底（受理≠成功，扩展侧启动失败的独立通知在 smart-context
   * 侧即时投递，两回执链互补）。
   *
   * Host Bridge 直发（C2 命令式控制）：通道 READY → `context.compact` 反向方法（pi 侧
   * handler 与 `__taiji_compact__` 命令同一执行体；params 直传解码后原文——旧链的
   * percent 编码是命令 args 通道的传输形态，桥接 params 无此环节）。ok:true = 受理
   *（与旧链 'sent' 等价；busy / 启动失败的独立可见仍走扩展侧即时通知回执链，受理语义
   * 不变）；未 READY（{ok:false}）或端口未实装 → 旧 sendSystemCommand 链（仅未发帧前
   * 回退，保留 requireCommand 探测）；已发帧后失败 throw = 明确失败不回退（禁止双发）。
   */
  async compactBackground(sessionId: string, customInstructions?: string): Promise<void> {
    const callPiBridge = this.pm.callPiBridge?.bind(this.pm)
    if (callPiBridge !== undefined) {
      try {
        const bridged = await callPiBridge(
          sessionId,
          'context.compact',
          customInstructions !== undefined ? { customInstructions } : {},
        )
        if (bridged.ok) return
      } catch (err) {
        throw new Error(
          `后台压缩未启动：Host Bridge 调用失败（压缩指令可能已在引擎侧受理，请检查压缩状态后重试）：${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
    const args = customInstructions !== undefined ? ` ${encodeURIComponent(customInstructions)}` : ''
    const outcome = await this.sendSystemCommand(sessionId, `${BG_COMPACT_COMMAND}${args}`, BG_COMPACT_COMMAND_NAME)
    if (outcome.kind === 'sent') return
    // 三终态各自的恢复动作：extension-missing 查扩展启用状态；pi-reclaimed 重试或重启会话；error 看传输错误详情
    const detail = outcome.kind === 'extension-missing' ? '压缩扩展（smart-context）未加载或命令未注册，命令未发送。请检查扩展是否启用后重试。' : outcome.kind === 'pi-reclaimed' ? '会话引擎无法激活（pi 进程拉起失败），命令未发送。请稍后重试或重启会话。' : `命令投递失败：${outcome.message ?? '未知错误'}`
    throw new Error(`后台压缩未启动：${detail}`)
  }
  setSendMessageHook(hook: SendMessageHook): void { this.dispatcher.setSendMessageHook(hook) }
  listPersistedSessions(): SessionGroup[] { return this.scanner.listPersistedSessions() }

  /**
   * E 程序：单会话磁盘路径 summary 构造（SessionSummaryPublisher scanned 路径读口——
   * 收割/冷会话 upsert 用；scanner.summaryOf 薄转发）。查无条目返回 undefined。
   */
  findScannedSummary(sessionId: string): SessionSummary | undefined {
    return this.scanner.summaryOf(sessionId)
  }
  /**
   * session.list 通用查询（W4b，设计 §3.3.1/§5-W4b）：按 surface / mainSessionId 派生分组
   * 列表——btw 线进通用列表的 runtime 侧入口（取代 renderer 侧 btw.list 拉取）。与
   * listPersistedSessions（config.sessions 广播/查询同源）的分工：后者恒为侧栏全量口径
   * （广播语义不可带过滤参数），本方法承载过滤维度。条目合成规则见 session-list-query.ts。
   */
  listSessions(query: { surface?: SessionSurface; mainSessionId?: string }): SessionGroup[] {
    return this.sessionListQuery.list(query)
  }

  // ── ISessionService:Facade 直接实现(查 sessions / 经 rpc,轻量)─────

  /** 切换模型（实现迁 session-model-control.ts：set RPC + 回执普查 + 三实例失效 + 直写）。 */
  async switchModel(sessionId: string, provider: ProviderId, modelId: string): Promise<string> { return this.modelControl.switchModel(sessionId, provider, modelId) }
  /** 设置思考档并返回 pi 生效值（实现迁 session-model-control.ts：钳制读回 + 直写）。 */
  async setThinkingLevel(sessionId: string, level: string): Promise<string> { return this.modelControl.setThinkingLevel(sessionId, level) }

  /**
   * 更新活跃 session 的 label（内存态）——session_info_changed 事件路径的唯一写方（PR #185 MF1）。
   *
   * 调用方：pi session_info_changed 事件到达时（pi extension auto-rename，经组合根
   * onSessionRenamed 回调）。另一写方 = renameSession 活跃分支（set_session_name RPC
   * 成功后直写 session.label，见 session-lifecycle.ts，两者写点同源 pi 权威）。
   * 不持久化——pi 侧已写 session_info，此处只同步内存态（toSummary/config.sessions
   * 的即时数据源）。label 的 ReplicatedState 实例已撤销（.get() 零消费、拉取纯浪费
   * RPC，见 SessionReplicatedStates 注释 [HISTORICAL] 段）。
   */
  setLabelCache(sessionId: string, label: string): void {
    const session = this.lifecycle.get(sessionId)
    if (session) session.label = label
  }

  hasActiveSession(sessionId: string): boolean { return this.pm.hasClient(sessionId) }

  /**
   * 会话在场判定（[prune A1-3][RV2-7]）：内存 lifecycle 注册表在册 ∨ 磁盘扫描可发现（离线
   * 主会话）∨ btw 域登记在案。session.history / session.subscribe / session.logDump 入口
   * 据此拦截未知 / 已销毁 id——不 ensure 尾读器，注册表不留下永不 dispose 的 reader。
   * btw 线在 runtime 重启后只由 BtwService.rebuildFromDisk() 进注册表（不 registerSession、
   * 不在 sessions/ 扫描范围），用户续问重新附着之前 lifecycle 与 scanSessions 都查不到——
   * 旧判定对持久化过的 btw 线恒 false，选中线时的 session.subscribe / session.history 被
   * 存在性门误拦（session_not_found），线的历史与 live 流都拿不到。btw 注册表条目由磁盘
   * 扫描建立（线文件在盘即登记），登记在案 ≡ 磁盘上有该会话文件；尾读器对未知路径有安全
   * 语义（读失败降级），放行 ensure 不会为占位 id 建立持久状态。
   */
  sessionExists(sessionId: string): boolean {
    return this.lifecycle.has(sessionId)
      || this.findScannedSession(sessionId) !== undefined
      || this.btwService?.getLine?.(sessionId) !== undefined // PRUNE5-RV2-7-BTW-EXISTS
  }

  /** 活跃 session id 列表（含公共 session，供 SkillRegistry 计算 skill 变更广播范围）。 */
  getActiveSessionIds(): string[] {
    return Array.from(this.lifecycle.keys())
  }

  /** 取 session cwd（未激活/不存在返回 undefined，供 SkillRegistry 按项目 skill 变更定位受影响 session）。 */
  getSessionCwd(sessionId: string): string | undefined {
    return this.lifecycle.get(sessionId)?.cwd
  }

  /**
   * 可能返回已死 client（exited=true），业务入口（prompt / subagent / auto-restore）
   * 应走 ensureActive（死 client 视同无 client 走 restore）；直接调用方需自行处理 exited
   * （handoff-service 等依赖裸 client 观察 exited，故本方法不改语义只标注契约）。
   */
  getRpcClient(sessionId: string): IPiEngine | undefined { return this.pm.getClient(sessionId) }

  /**
   * 指定 subagentId 集合是否有运行中子代理（workflow-next 投影 frontierReleased 按绑定 id 精确
   * 查询的 isSubagentRunning 事实；纯内存读，不触发扫描）。
   */
  hasRunningSubagentIds(sessionId: string, subagentIds: readonly string[]): boolean {
    return this.records.hasRunningSubagentIds(sessionId, subagentIds)
  }

  /** 指定 run 下精确 slug 集合是否有运行中子代理（无绑定 id 的保守兜底，不匹配 agent 类型名；纯内存读）。 */
  hasRunningWorkflowSlugs(sessionId: string, runId: string, slugs: readonly string[]): boolean {
    return this.records.hasRunningWorkflowSlugs(sessionId, runId, slugs)
  }

  getPiEntries(sessionId: string, since?: string): Promise<{ entries: unknown[]; leafId: string | null } | undefined> { return readActivePiEntries(this.pm, sessionId, since) }

  /**
   * W7/W8：per-session 实例组访问器。消费方：
   * - 组合根（index.ts）：interpreter 的失效回调延迟解析（markDirty，thinkingLevel）；
   * - session-service 自身（W8）：usage / commands 失效接线（applyContextUpdate /
   *   getCommands）；
   * - 测试：断言 switchModel 后 modelId 实例 markDirty、事件路径写点后 usage/commands markDirty。
   * session 未注册（非活跃 / 已销毁）返回 undefined，调用方安全跳过。
   * 方法名沿用 W7 的 ScalarReplicatedStates 语义（index.ts 组合根接线稳定，四实例后为
   * 全量实例组访问器——结构收窄不破坏既有消费方）。
   */
  getScalarReplicatedStates(sessionId: string): SessionReplicatedStates | undefined {
    return this.projection.getReplicatedStates(sessionId)
  }

  // ── lastViewedAt 查看时间戳（idle pi reclamation D2 #6，u1b；存储语义见字段注释）──

  /** 记录一次查看（session.switch 处理器调用；时间戳 = 记录时刻）。 */
  markSessionViewed(sessionId: string): void {
    this.lastViewedAtBySession.set(sessionId, Date.now())
  }

  /**
   * 查询最近查看时间戳。未记录的 sid 返回 undefined——reaper 豁免判定侧语义为
   * 「从未被查看」（等同长期空闲），不是 0（0 是合法的 epoch 时间戳，误用会豁免全部 session）。
   */
  getSessionLastViewedAt(sessionId: string): number | undefined {
    return this.lastViewedAtBySession.get(sessionId)
  }

  /**
   * 删除查看时间戳条目（R4 清理挂点：removeSessionEntry 汇聚点调用）。真删除时清条目。
   */
  clearSessionViewed(sessionId: string): void {
    this.lastViewedAtBySession.delete(sessionId)
  }

  // ── W18：record entry 派生缓存（S6 迁出至 session-records.ts；interpreter 经组合根
  // index.ts:406 经本委托到达——u-s5 同款形态）──

  /** W18：record entry 失效信号入口（实现迁 session-records.ts，防抖与 cursor 三路径详见该模块）。 */
  invalidateRecordEntries(sessionId: string, customType: string): void {
    return this.records.invalidateRecordEntries(sessionId, customType)
  }

  /** [reload-closeout D2] 送达水位对账入口（实现与扫描域门见 session-records同名方法）。 */
  reconcileRecordEntries(sessionId: string): void {
    return this.records.reconcileRecordEntries(sessionId)
  }

  /** [U1 检查点·同 id 复活布防] 导入落地派生缓存失效委托（实现见 session-records同名方法）。 */
  invalidateProjectionAfterImport(sessionId: string): void { return this.records.invalidateProjectionAfterImport(sessionId) }

  /**
   * 确保会话活跃;不存在则自动 restore。返回时该会话必已完整注册（sessions Map 条目在）——
   * 快路径只在「client 存活 + Map 条目在」时直返；恢复窗口内（spawn 已登记 client、
   * registerSession 未落 Map）条目缺失一律经 ensureRestored join 等注册完成，不直返半成品
   * client（半成品会让调用方随后的 getSummary 等派生读点全部落空）。
   *
   * 并发语义（crash-resilience D7-③，u8 join 改造）：[HISTORICAL] 原对并发调用直接
   * throw「already being restored」——自动恢复落地后恢复窗口内用户发消息是常态路径
   * （T4：恢复进行中用户发消息 → 等待恢复完成后继续，不报错不双跑）。现改为 join：
   * 并发调用等待同一 in-flight Promise（只 spawn 一个 pi）；实现随 in-flight 注册表
   * 迁入 pi-respawn 编排器（ensureRestored，join 状态单一所有者）。
   *
   * [chat-log T-f F6] 慢路径经 facade.restoreSession 而非直连 ensureRestored：facade 是恢复
   * 入口的收敛点（本 docstring 既定契约），chat-log 种子挂在恢复内核成功尾部、翻转原因经
   * facade 透传——直连 ensureRestored 会绕过翻转原因传参，惰性恢复路径因此永不种子
   * （T2 段 3.5「notice{skill} 0 条」的根因）。
   */
  async ensureActive(sessionId: string): Promise<IPiEngine> {
    // [btw-question B3 裁决] btw 线的 ensure 链走自建附着编排：alive → ensureProcess 直返；
    // 进程死亡 → spawn→switch→附着断言 reattach（D1⑥ 回收后续问）。restore 路径
    //（findScannedSession 只扫 sessions/）对 btw 线构造性失败（V5 核实结论），故分支
    // 先于既有 getClient/restore 链。附着失败 BtwError 原样上抛——message.send 路径由
    // dispatcher.ensureActiveOrBroadcast 收尾为 message.error（错误文案含恢复指引），
    // 不静默。未注入 btwService（存量测试构造）→ fall through 零变更。
    // W4a 判别器 = registry 成员查询（getLine，键 = 线 session id = piSessionId）——
    // 旧 isBtwVirtualId 前缀判别对 piId 形态恒 false，随键切换同批替换（§3.3.6 迁移表）。
    if (this.btwService !== null && this.btwService.getLine?.(sessionId) !== undefined) {
      return await this.btwService.ensureProcess(sessionId)
    }
    const existing = this.pm.getClient(sessionId)
    // 纵深防御（pi-exit-notification-and-respawn §6.6）：上游清理（onSessionExit）出现竞态时
    // processes Map 可能残留已死 client——视同无 client 走下方 ensureRestored（restore 内核
    // 对 existing sessions 条目已有 detach + safeDestroy + removeSessionEntry 清场），
    // 不把死 client 交给 prompt。
    //
    // 快路径前提 = 完整注册态（client 存活 + sessions Map 条目在）[switch-race-window 修复]：
    // 只看进程存活会在恢复窗口内直返半成品 client——「切换失败但实际能进」竞态的根因。
    // 条目缺失 → 下方经 facade.restoreSession 收敛（ensureRestored join 在途恢复，
    // restoreSession 全入口已收进注册表）；无在途（异常残留半成品）→ 全量恢复自愈
    // （restore 内核清场重开）。
    if (existing && !existing.exited && this.lifecycle.get(sessionId)) return existing
    await this.restoreSession(sessionId)
    const client = this.pm.getClient(sessionId)
    if (!client) throw new Error('Restore succeeded but client not available')
    return client
  }

  // ── history 读编排域（S6 迁出、turn-boundary-index 落位 history-reader.ts；索引窗口编排/inflight 合并/兼容分支详见该模块）──

  /**
   * 拉取 session 历史（索引窗口读取 + 双预算选窗，实现迁 history-reader.ts）。
   * [u6] query 透传游标翻页参数（cursor/limitTurns/maxBytes，crash-resilience §3.3 D4 中期）。
   * [u6] getFullHistory 全量通路已退役（「加载更早」改走本方法的游标翻页，游标翻页完全替代）。
   */
  async getHistory(sessionId: string, query?: { cursor?: string; limitTurns?: number; maxBytes?: number }): Promise<HistoryWindowResult> {
    // chat-log 尾读状态兜底建立：create / fork 等不经 restoreSession 的激活形态，尾读器在
    // 首次 history 时建立（快照随本请求立即走文件装配，无半态窗口）。
    if (this.lifecycle.get(sessionId) !== undefined) this.chatLogBinding.ensure(sessionId)
    return this.historyReader.getHistory(sessionId, query)
  }

  /**
   * 真删除专属挂点（turn-boundary-index D5）：转发 historyReader.onSessionDeleted 到
   * reader 自持的同一 TurnIndexStore 实例（组合接线裁定：不在本文件重复实例化 store）。
   * 消费方 = 三个真删除入口在整树删除前的显式调用——lifecycle.delete 主会话分支（经
   * ILifecycleSessionOps 可选成员）、btw closeLine（经 BtwServiceDeps 注入）、archive
   * purgeArchive（经 ArchiveServiceDeps 注入）。普通销毁路径（pi 进程退出 / 强杀 /
   * restore 清场）不经本方法——那四路走 removeSessionEntry 第 12 步的 onSessionDisposed
   * （只清内存索引，不取消文件读取）。
   */
  onSessionDeleted(sessionId: string): void { this.historyReader.onSessionDeleted(sessionId) }

  /**
   * 消息撤回编排入口（message-revoke D2，U4）：六步编排全在 RevokeOrchestrator，reply
   * 形状见 shared SessionRevokeMessageReply（D8 错误规格表 SSOT）。领域回执（六码）不走
   * error envelope；编排 throw（装配缺失类）由 transport handler 收尾。
   */
  async revokeMessage(sessionId: string, targetId: string): Promise<SessionRevokeMessageReply> {
    const reply = await this.revokeOrchestrator.revokeMessage(sessionId, targetId)
    // 撤回成功 = 活跃路径改变 + label entry 落文件尾；pathVersion 由尾读检测 parentId 断链
    // 时递增，随后的 label 行确认经文件序号回放可得，无需额外编排。
    return reply
  }

  /**
   * 编辑重发编排入口（edit-resend 设计）：编排全在 EditResendOrchestrator，终态见
   * EditResendOutcome（ok 臂 = 内核受理回执；error 臂 = 撤回六码闭集 + blocked /
   * kernel-unwired 内部标记码——handler 映射 envelope）。编排 throw（装配缺失类）由
   * transport handler 收尾。
   */
  editAndResend(
    sessionId: string,
    targetId: string,
    content: string,
    clientUuid: string,
  ): Promise<EditResendOutcome> {
    return this.editResendOrchestrator.editAndResend(sessionId, targetId, content, clientUuid)
  }

  // ── subagent/workflow 记录域（S6 迁出至 session-records.ts；磁盘扫描/引擎配置/动作详见该模块）──

  /** subagent 列表（冷启动磁盘扫描，实现迁 session-records.ts）。 */
  async getSubagents(sessionId: string): Promise<OversizeAwareResult<Subagent>> { return this.records.getSubagents(sessionId) }
  /** subagent 对话流历史（records.sessionFile 直读 + 非 pi 引擎降级链，实现迁 session-records.ts）。 */
  async getSubagentHistory(sessionId: string, subagentId: string): Promise<HistoryFileReadResult> { return this.records.getSubagentHistory(sessionId, subagentId) }
  /**
   * 运行中 subagent 流状态只读快照（B2 subagent-stream-chunk §4.1，session.getSubagentStreamState
   * RPC 后端）：单次同步读（数据源 = SubagentTee 内存三元组，与 feed 同一事件循环串行，无锁——
   * 执行结构本身保证一致）。数据源未注入或源报告无该子代理条目 → found:false 缺省形态
   * （协议注释：无进行中流 = 合法回执非错误，msgSeq/lastDeltaSeq 恒 0、lines 恒空）。
   */
  getSubagentStreamState(sessionId: string, subagentId: string): ServerMessageMap['session.getSubagentStreamState'] {
    const state = this.subagentStreamStateSource?.(sessionId, subagentId)
    return state ?? { found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] }
  }
  /** [U7] 引擎配置视图（engines.json + config.json，实现迁 session-records.ts）。 */
  async getSubagentEngineConfig(): Promise<SubagentEngineConfigView> { return this.records.getSubagentEngineConfig() }
  /** [U7] 设置默认引擎（带跨进程锁的 RMW + 原子写，实现迁 session-records.ts）。 */
  async setSubagentDefaultEngine(engineId: string): Promise<void> { return this.records.setSubagentDefaultEngine(engineId) }
  /** engine-provider-unification D5：per-engine 默认模型偏好写入（同锁 RMW，实现迁 session-records.ts）。 */
  async setSubagentEngineDefaultModel(engineId: string, modelRef: string): Promise<void> { return this.records.setSubagentEngineDefaultModel(engineId, modelRef) }
  /**
   * plan 模式状态派生视图（plan 模式重设计 D1⑥ 冷路径，u1-rpc 补接线）：对称 getSubagents
   * 转发形态，实现迁 session-records.ts（磁盘 JSONL → scanPlanStateEntries 派生，
   * 与 live 派生视图同一份派生代码）。
   */
  async getPlanState(sessionId: string): Promise<PlanStateView> { return this.records.getPlanState(sessionId) }

  /**
   * 会话消息条数（悬停详情卡消息计数，通道 2）：对称 getPlanState 转发形态，实现迁
   * session-records.ts（路径解析 + session-message-count 流式计数）。
   */
  async getMessageCount(sessionId: string): Promise<number> { return this.records.getMessageCount(sessionId) }

  /**
   * session-trace 条目清单全量拉取（RPC 混合路由 → 文件降级 → empty 空态）。
   * 实现在 trace-sync.ts（S4 迁出），路由与失败路径详见该模块。
   */
  async getTraceEntries(sessionId: string): Promise<SessionTraceSnapshot> {
    return this.traceSync.getTraceEntries(sessionId)
  }

  /**
   * session-trace 增量路径补充拉取（触发事件/lifecycle RPC 成功后 since 拉取 + 广播）。
   * 实现在 trace-sync.ts（S4 迁出）：无基线 no-op、串行链防 burst，详见该模块。
   */
  syncTraceEntries(sessionId: string, trigger: string): void {
    this.traceSync.syncTraceEntries(sessionId, trigger)
  }

  /**
   * 现取当前 system prompt（常驻扩展通道：prompt 命令 → 轮询 get_entries 命中 custom entry）。
   * 实现在 trace-sync.ts（S4 迁出），busy 预检与轮询时序详见该模块。
   */
  async fetchCurrentSystemPrompt(sessionId: string): Promise<ServerMessageMap['session.currentSystemPrompt']> {
    return this.traceSync.fetchCurrentSystemPrompt(sessionId)
  }

  /** subagent 生命周期/定向消息操作（encodeDirectiveText 编码，实现迁 session-records.ts）。 */
  async subagentAction(
    sessionId: string,
    action: 'cancel' | 'message' | 'start',
    params: { subagentId?: string; text?: string; slug?: string; task?: string },
  ): Promise<void> { return this.records.subagentAction(sessionId, action, params) }

  /**
   * 退出 plan 模式（D5/E9/E10：PlanModeBar 确认 Popover 后；MF-1-7 编排自 transport
   * handler 下沉至此，形态对齐 subagentAction 的命令编排区）。
   *
   * ① ensureActive 自动恢复 pi（join 语义，本类 ensureActive——崩溃恢复后懒重生未发生
   * 的窗口一步到位，不要求用户先发消息；恢复失败向上抛，由 handler 转 error envelope，
   * 前端呈现 E9 恢复指引）。② client.prompt('/plan abort') 直发：`/` 前缀 prompt 被
   * pi 先行执行为 extension command、不产用户消息、streaming 中可用（主审 R2 复核实证）；
   * pi 实装锚点（语义登记 PS-49，verifiedWith 以 pi-semantics.json 为准）：prompt 对 `/`
   * 前缀先行尝试 extension command（源码注释明言 execute immediately, even during
   * streaming），handled 即 return 不产用户消息；命令解析 _tryExecuteExtensionCommand。本断言
   * 双承重：此写入路径 + .githooks/check_prompt_outposts.py 豁免条目的依据。刻意绕过
   * dispatcher busy 预检——照 subagentAction（session-records.ts subagentAction）先例，
   * 审批挂起期 busy defer 会吞掉退出命令（E10 卡死链的入口），直发让 extension 侧
   * abort handler（先 controller.abort 再 resetPlanState）落地。
   * ③ 失效链经 onPlanAborted 回调上抛（P2-2：/plan abort → extension controller.abort()
   * 解散挂起审批 select，响应永不可达——摘除 runtime pending + 广播失效帧，审批挂起中
   * 退出后重进 plan，僵尸 ready 审批条不再出现）；回调缺失跳过（仅测试最小构造形态）。
   * 退出结果经派生视图链 session.planState 广播推回（isActive=false），不在此处回包——
   * reply 由 transport handler 负责。
   *
   * Host Bridge 直发（C2 命令式控制）：通道 READY → `plan.abort` 反向方法（pi 侧
   * handler 与 /plan abort 命令同一执行体 runPlanAbort，退出结果 notify 与命令路一致；
   * params = {} 无参数）。ok:true → 失效链回调上抛后返回；未 READY（{ok:false}）或
   * 端口未实装 → 旧 prompt 链（ensureActive + prompt 语义原样保留，仅未发帧前回退）；
   * 已发帧后失败 throw = 明确失败不回退（禁止双发）——上抛给 transport handler 的
   * catch 转 abort_plan_failed error envelope（与旧链 ensureActive/prompt 失败同一传导形态）。
   */
  async abortPlan(sessionId: string): Promise<void> {
    const callPiBridge = this.pm.callPiBridge?.bind(this.pm)
    if (callPiBridge !== undefined) {
      try {
        const bridged = await callPiBridge(sessionId, 'plan.abort', {})
        if (bridged.ok) {
          this.onPlanAborted?.(sessionId)
          return
        }
      } catch (err) {
        throw new Error(
          `plan 退出未确认：Host Bridge 调用失败（退出命令可能已在引擎侧受理，请核对 plan 状态后重试）：${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
    const client = await this.ensureActive(sessionId)
    await client.prompt('/plan abort')
    this.onPlanAborted?.(sessionId)
  }

  getSummary(sessionId: string): SessionSummary | undefined {
    const session = this.lifecycle.get(sessionId)
    return session ? this.toSummary(session) : undefined
  }

  /**
   * W10：inputTokens 读点唯一化——usage 实例快照派生（fetch get_session_stats 写入的唯一
   * 数据源）。旧 session.inputTokens 缓存直写（applyContextUpdate / fetchContext 回写，
   * 及已删除的外部 setter）已删，sessions Map 内字段退化为恒 0 的派生基线（types 必填
   * 字段，读点全部走本方法）。
   *
   * [RT-4#7] 无快照返回 null（原 `?? 0` 把「无快照/陈旧」折成数值 0，与「上下文真空」
   * 不可区分）。null 语义对齐 context.update 无值占位帧（publishContextNoValuePlaceholder，
   * 字段缺失 = 无值而非 0 基线）；0 仅表真值。
   */
  getInputTokens(sessionId: string): number | null {
    return this.projection.getReplicatedStates(sessionId)?.usage.get()?.inputTokens ?? null
  }

  /**
   * 处理 context.update（事件只失效 usage 实例，发布归快照挂钩——语义注释随实现迁
   * session-state-projection.ts）。组合根 index.ts onContextUpdate 经本委托消费。
   */
  applyContextUpdate(sessionId: string, inputTokens: number, totalTokens?: number): void {
    this.projection.applyContextUpdate(sessionId, inputTokens, totalTokens)
  }

  /**
   * 压缩事实点的上下文估算登记（语义与两个事实源见 session-state-projection
   * .applyCompactionContextEstimate；组合根经 EventInterpreterOptions.onCompactionContextEstimate
   * 注入消费）。压缩后无新 turn 窗口内 context.update 服务估算值而非无值占位帧
   * （否则前端 composer 上下文用量「已用」显示 0）。
   */
  applyCompactionContextEstimate(sessionId: string, estimatedTokens: number): void {
    this.projection.applyCompactionContextEstimate(sessionId, estimatedTokens)
  }

  /** turn_end 单 turn 副作用（project sidecar 兜底；语义注释随实现迁 session-state-projection.ts）。 */
  handleTurnUsageSideEffects(sessionId: string): void {
    this.projection.handleTurnUsageSideEffects(sessionId)
  }

  /** agent_end 副作用（settling 转移 + sidecar 兜底 + session_end 终态，willRetry 中间失败跳终态；语义注释随实现迁 session-state-projection.ts）。 */
  handleTurnEndSideEffects(sessionId: string, stopReason?: string, willRetry?: boolean): void {
    this.projection.handleTurnEndSideEffects(sessionId, stopReason, willRetry)
  }

  /**
   * agent_settled 副作用（run 级联结束 → occupancy 'idle' 转移，isGeneratingTurn 派生自然翻
   * false；session-dead 2026-09-10 补丁，语义注释随实现迁 session-state-projection.ts）。
   * 组合根 index.ts onAgentSettled 经本委托消费。
   */
  handleAgentSettledSideEffects(sessionId: string): void {
    this.projection.handleAgentSettledSideEffects(sessionId)
  }

  /**
   * 写 session_end 终态 entry（W4，ADR 0042）。
   * 3 个终态点复用：正常完成（handleTurnEndSideEffects）/ abort（message-dispatcher）/ 进程崩溃（onSessionExit）。
   * sessionFilePath 不存在时静默跳过（首 turn 前崩溃 / pi 延迟写入窗口）。
   *
   * [chat-flow-consistency 第一终态优先下沉（design-turn-statemachine 缺陷 2 方案 2）]
   * 写入前检查已有终态（done/error/stopped 任一在侧）则跳过——三个终态写点统一继承该纪律，
   * 进程退出链（onSessionExit）保留既有内联检查（条目已删不能走内部 get，语义同构双实现）。
   * 该检查的射程是**同一回合**的终态写入竞态（abort 与 pi 自发 agent_end 并发，stopped/done
   * 写入顺序不定）：先写者赢——done 先写则 abort 跳过（回合自然完成）；stopped 先写则 done
   * 跳过（对齐进程退出链既有裁决「abort reason 更具诊断价值」）。跨回合的新终态不归本检查
   * 管：新回合受理入口（message-dispatcher.runAcceptance）先经 clearSessionOutcome 清旧
   * sidecar（对齐 restore/fork 的「新周期清终态」惯例，V3 核实点同源），新周期终态可正常
   * 写入——否则用户 abort 后继续对话，新回合正常完成的 done 被上一回合的 stopped 永久拦截，
   * 重启后侧栏状态失真（scanner 按 outcome ?? 'idle' 派生最近状态）。
   */
  persistSessionOutcome(sessionId: string, outcome: SessionOutcome, reason?: string): void {
    const session = this.lifecycle.get(sessionId)
    if (!session?.sessionFilePath) return
    const existing = this.sessionStore.extractSessionOutcome(session.sessionFilePath)
    if (existing === 'done' || existing === 'error' || existing === 'stopped') return
    this.sessionStore.persistSessionEnd(session.sessionFilePath, outcome, reason)
  }

  /**
   * 清除 session 终态 sidecar（persistSessionOutcome 的对称操作）：新回合受理成功后调用，
   * 使跨回合新终态不被上一回合的第一终态优先检查拦截。受理点两处：message-dispatcher
   * .runAcceptance（GUI 通路）与 session-manager-handler handleSend（agent send_to_session
   * 通路，session-manager-send-sidecar-stale 登记的对齐修复）。
   *
   * [dmg-r1-1 跨回合终态放行] 第一终态优先的射程限定为同回合写入竞态（见
   * persistSessionOutcome 注释）；用户在终态后继续对话 = 开启新周期，旧终态的历史使命
   * 随新回合受理结束——删除 `.meta.json` sidecar（对齐 session-lifecycle attachRestoreFile /
   * fork 链在 switchSession 成功后 `unlinkSync(filePath + '.meta.json')` 的「新周期清终态」
   * 惯例）。同回合并发竞态保护不受影响：abort（RPC）与 pi 自发 agent_end（事件）两条写点
   * 均不经新回合受理，检查原样生效。
   *
   * 缓存纪律与 persistSessionEnd 写点对称：sessionMetaCache 键只含 JSONL 的 (mtimeMs, size)，
   * 删 sidecar 不改 JSONL stat，不失效则 scanner 命中缓存继续返回旧 outcome——先删缓存条目
   * 再失效目录级 TTL（与 persistSessionEnd 写后失效同一对原语）。
   * sessionFilePath 缺失（pi 延迟写入窗口 / 条目无文件）静默跳过；sidecar 不存在是常态
   *（无终态的进行中会话），unlink 失败静默吞（对齐 lifecycle 两处同型 unlink）。
   */
  clearSessionOutcome(sessionId: string): void {
    const session = this.lifecycle.get(sessionId)
    if (!session?.sessionFilePath) return
    // R2 W6：只清终态键（type/outcome/reason/timestamp），origin 与未知键逐字节保留；
    // 原语内部负责 meta/scan 双层缓存失效（与 persistSessionEnd 写后失效同源）。
    clearSessionOutcomeFields(session.sessionFilePath)
  }

  /**
   * W10：取 session 当前 usagePercent——usage 实例快照派生（pi 权威 percent 派生视图）。
   * 旧实现按「缓存 inputTokens + resolver 窗口」本地重算（computeUsage），W10 起快照
   * 已持有 pi 侧按当前模型窗口算出的权威 percent，读点直接派生；dirty 期间返回上次
   * 快照（核心不变量 2 的 UI 语义）。
   *
   * [RT-4#7] 无快照返回 null（原 `?? 0` 折叠「无值」与「真 0%」；语义对齐 getInputTokens）。
   */
  getUsagePercent(sessionId: string): number | null {
    return this.projection.getReplicatedStates(sessionId)?.usage.get()?.usagePercent ?? null
  }

  async destroyAll(): Promise<void> {
    // 逐步隔离（code-harden RT-4#1，对齐 runDestroyStepIsolated 范式）：shutdown 收敛链
    // 任一步失败不阻断后续清理（detach 扇出 → pm.destroyAll 进程收割 → 内存态清空），
    // 失败逐步留痕（detach 步进运行日志登记 reason=destroy-chain-step-failed 可归因）。
    for (const session of this.lifecycle.values()) {
      runDestroyStepIsolated('destroyAll.adapter.detach', session.id, () => session.adapter.detach())
    }
    // pm.destroyAll 是异步整体调用，runDestroyStepIsolated（同步 fn）不直接适用——等价
    // .catch 留痕：单进程收割失败不阻断 shutdown 收敛，其余清理继续。
    await this.pm.destroyAll().catch((e: unknown) => {
      console.error('[session-service] destroyAll: pm.destroyAll failed (continuing shutdown):', e)
    })
    // shutdown 路径：只清 sessions Map（Map 所有者执行），刻意不触发 dispose/销毁通知
    // ——进程将亡，缓存随进程同灭（迁移前行为保持，设计 D2②）。
    this.lifecycle.clear()
    // D4 清理路径：shutdown 全量清 userStopped 标记 + 停全部收敛环定时器（与 sessions Map
    // 同因——进程将亡，内存态随进程消亡；显式清防测试环境单例跨实例残留）。
    userStoppedGate.disposeAll()
  }

  /**
   * 取消全部 pending 自动恢复 timer（crash-resilience D7-② shutdown 取消语义；组合根
   * index.ts 的 shutdown 序列专用（核销崩溃登记；先于 server.stop 内的 destroyAll 调用）。
   */
  cancelAllPendingRespawns(): void {
    this.respawn.cancelAll()
  }

  // ── 内部协议（lifecycle/dispatcher/scanner 窄接口 + 过渡宽接口）:子模块经此访问 sessions / 共享 helper ──

  /** 有效 skill 路径（实现迁 launch-params.ts：cwd resolve + existsSync 过滤 + expandHome）。 */
  getSkillPaths(cwd: string): string[] { return resolveSkillPaths(this.configStore, cwd) }
  /** 有效 extension 路径（实现迁 launch-params.ts：断链 fail-fast + 其余降级空列表）。 */
  async getExtensionPaths(cwd?: string): Promise<string[]> { return resolveExtensionPaths(this.extensionService, cwd) }
  /** 替换系统提示词（实现迁 launch-params.ts；未注入 ConfigService 时 undefined）。 */
  getReplaceSystemPrompt(): string | undefined { return resolveReplaceSystemPrompt(this.configService) }
  /** launch preset 解析（实现迁 launch-params.ts：builtin:full fallback 语义详见该模块）。 */
  async getLaunchPresetOptions(presetId: string, cwd: string): Promise<PresetResolution | undefined> { return resolveLaunchPresetOptions(this.presetService, presetId, cwd) }

  findScannedSession(sessionId: string): ScannedSession | undefined {
    // wave:perf-w26（D9-1 消费方分层，plan M-3）：本方法的全部消费方（rename/delete/restore/
    // fork 的源文件解析、setProject 的 sidecar 写入）都是单 session 路径解析——统一 force
    // 旁路 TTL，刚落盘 session 在窗口内也能解析到。
    return this.sessionStore.scanSessions({ force: true }).find(s => s.id === sessionId)
  }

  /**
   * 手动归类（D14 语义修正，2026-08-04）：写 session 归属 project 到 `.project.json` sidecar。
   *
   * active session 同步内存态（toSummary 从内存透传，广播后 summary 立即携带新归属）；
   * 磁盘 session 经扫描拿 filePath 写 sidecar（scanner 下次扫描读到）。
   * 空 projectId = 归回默认项目（等价删除绑定，persistProjectBinding 空值检查跳过）。
   * session 不存在/文件未落盘（延迟写入窗口）→ 静默跳过（不阻断归类流程，下次 create 兜底）。
   */
  async setProject(sessionId: string, projectId: string): Promise<void> {
    const active = this.lifecycle.get(sessionId)
    if (active) {
      active.projectId = projectId || undefined
      if (active.sessionFilePath) {
        this.sessionStore.persistProjectBinding(active.sessionFilePath, projectId)
      }
      return
    }
    const scanned = this.findScannedSession(sessionId)
    if (scanned?.filePath) {
      this.sessionStore.persistProjectBinding(scanned.filePath, projectId)
    }
  }

  toSummary(s: IManagedSessionView): SessionSummary {
    // 实现迁 session-summary.ts（buildSessionSummary，行为保持抽取）：纯派生视图不依赖
    // Facade 其余状态，gitInfoReader 读点参数化后模块级化。W3 起三状态字段（modelId /
    // thinkingLevel / tokenCount）已从 SessionSummary 删除，replicated states 读点
    // （原 tokenCount 派生）随形参一并退役。
    // E 程序 G1/G4/M2：扩展投影事实源——sidecar 终态尾读（O(1) 缓存读）+ dead 簿记 +
    // 派生视图计数 + 挂起表计数（pendingUiCountSource 未注入时字段缺省）。
    const counts = this.records.getRunningCounts(s.id)
    const extras: SessionSummaryProjectionExtras = {
      outcome: s.sessionFilePath ? this.sessionStore.extractSessionOutcome(s.sessionFilePath) ?? undefined : undefined,
      exited: this.exitedSessionIds.has(s.id),
      runningSubagents: counts.runningSubagents,
      runningWorkflows: countRunningWorkflowRuns(s.id, getDataDir()),
      ...(this.pendingUiCountSource !== undefined ? { pendingUiRequests: this.pendingUiCountSource(s.id) } : {}),
    }
    return buildSessionSummary(s, this.gitInfoReader, extras)
  }

  getSession(sessionId: string): IManagedSessionView | undefined { return this.lifecycle.get(sessionId) }

  /**
   * M3：标记源 session 已交接给新 session。
   *
   * 把 handedOffTo 的写入（内存 + 磁盘 handoff_marker）收归 SessionService（拥有 sessions Map
   * 与 sessionFilePath），避免 handoff-service 直接改内部对象（srcSession.handedOffTo = newId）
   * 绕过所有权——getSession 未来若返回防御性副本会让外部直接写入静默失效。
   *
   * 仅处理 active session（sessions Map 命中）：内存写 handedOffTo（toSummary 透传到
   * SessionSummary，活跃态立即生效不等 scanner 重扫）+ 磁盘写 handoff_marker（scanner
   * 读后填 SessionSummary.handedOffTo，前端跳转/标记用）。
   *
   * handoff 编排保证源 session 在交接时仍 active（由前端触发跳转前 pi turn 已结束、进程未退出），
   * 故非 active 路径（已被删 / 纯 RPC）按 no-op 处理。若未来需支持非 active 源 session 交接，
   * 此处应通过 findScannedSession(srcSessionId)?.filePath 解析路径后补写磁盘。
   */
  markHandedOff(srcSessionId: string, newSessionId: string): void {
    const session = this.lifecycle.get(srcSessionId)
    if (session) {
      session.handedOffTo = newSessionId
    }
    if (session?.sessionFilePath) {
      this.sessionStore.persistHandoffSidecar(session.sessionFilePath, newSessionId)
    }
  }
  /**
   * S3-W2：session 创建通知（lifecycle 全部创建入口收敛点：create / restoreSession /
   * forkSession 三处 spawn 路径的 return 前调用）。触发 onSessionCreated →
   * PluginService session 事件注册表定向投递插件 didCreate。回调异常不外抛。
   */
  notifySessionCreated(summary: SessionSummary): void {
    try {
      this.onSessionCreated?.(summary)
      // catch 内有 console.error（非 silent catch），无需 no-silent-catch 豁免。
    } catch (e: unknown) {
      // 降级策略（best-effort）：插件回调异常不阻断创建主流程，仅落日志供排查
      console.error(`[session-service] onSessionCreated listener error (sessionId=${summary.id}):`, e)
    }
  }

  /**
   * 销毁收敛链唯一完成入口（四路删除路径汇聚：lifecycle.delete 主动删 / onSessionExit
   * 进程退出 / forceQuit / restore 清场）。[T8 有限拆分 2026-09] 编排段（步骤序列 + 全部
   * 旁路设施挂点 + 销毁扇出）已整体迁入 session-entry-removal.ts——**顺序约束 SSOT 与
   * 收敛说明（含与 lifecycle.delete B5 段的跨文件顺序、B5 禁止挂回）在该文件头**。
   * 本 wrapper 只保留公开签名：四路调用点与测试 vi.spyOn 锁定侧在此，行为 = 一行委托。
   */
  removeSessionEntry(sessionId: string): void {
    this.entryRemoval.remove(sessionId)
  }

  getSessionByClient(client: IPiEngine): IManagedSessionView | undefined {
    const id = this.pm.getSessionIdByClient(client)
    return id ? this.lifecycle.get(id) : undefined
  }

  detachSession(sessionId: string): void {
    const session = this.lifecycle.get(sessionId)
    if (!session) return
    session.adapter.detach()
  }

  getActiveSummaries(): SessionSummary[] {
    return Array.from(this.lifecycle.values()).map(s => this.toSummary(s))
  }

  getActiveFilePaths(): Set<string> {
    const filePaths = new Set<string>()
    for (const s of this.lifecycle.values()) {
      if (s.sessionFilePath) filePaths.add(s.sessionFilePath)
    }
    return filePaths
  }

  /**
   * 初始化 ManagedSession（S3/D2② 迁入 lifecycle.registerSession 后的兼容委托——
   * 生产注册路径 = lifecycle create/restore/fork 内部直调 this.registerSession；
   * 本方法保留给测试/历史调用点，行为与迁移前等价：session 构造 + sessions Map 写入 +
   * onSessionRegistered 同步直发（订阅者 = 本 Facade 构造器接线的各域注册）。
   *
   * W3 surface 落地：尾部追加 surface 形参（btw 直注册链第三处签名——BtwService dep
   * 类型 → 组合根 adapter → 本方法三处同批扩参，两条注册路径显式传 'btw'）。
   */
  async initializeManagedSession(
    id: string, client: IPiEngine, cwd: string, label: string, sessionFilePath?: string,
    parentSession?: string, forkEntryId?: string, modelOverride?: string,
    metaOverride?: { modelId?: string; thinkingLevel?: string },
    spawnExtensionPaths?: readonly string[],
    surface?: SessionSurface,
    origin?: SessionOrigin,
  ): Promise<IManagedSessionView> {
    return this.lifecycle.registerSession(id, client, cwd, label, sessionFilePath, parentSession, forkEntryId, modelOverride, metaOverride, spawnExtensionPaths, surface, origin)
  }

  // ── 私有协作者 ────────────────────────────────────────────────

  /**
   * 归属 project sidecar 延迟写入兜底（D14 语义修正，2026-08-04）。
   *
   * [V9-④ 从根源修复后] create 路径 persistProjectBinding 已传 skipJsonlExistsGuard 放行
   * 检查直接落盘，本补偿退化为异常时序兜底：仅 sessionFilePath 缺失（pi 异常未返回
   * 路径，create 写点无从落盘）等场景，在 turn_end（主路径）/ agent_end（兜底）时
   * 补写——此时文件存在（或仍不存在 → 跳过，下次兜底）。无归属（undefined）跳过。
   *
   * 用 projectBindingPersisted 标记防重复写（session 级运行时标记，不进 toSummary）。
   */
  private tryPersistProjectBinding(s: IManagedSessionView): void {
    const projectId = s.projectId
    const persisted = s.projectBindingPersisted
    if (persisted || !projectId || !s.sessionFilePath || !existsSync(s.sessionFilePath)) return
    this.sessionStore.persistProjectBinding(s.sessionFilePath, projectId)
    s.projectBindingPersisted = true
  }

  /**
   * 查询 session 的扩展命令（pi getCommands）。纯查询，无副作用。
   * 用于 renderer 切 session 后主动拉取（修复 broadcast 与订阅时序竞争）。
   *
   * W8 commands 失效接线：本方法是 commands 失效信号的全部汇聚点（W12 起激活发布路径
   * 已删——播种 fetch 经 fetchCommandsSnapshot 挂钩发布，仅剩 renderer 的 session.getCommands
   * RPC 查询路径经此）——查询即失效，markDirty 触发 commands 实例防抖重新拉取 get_commands
   * 快照（实例唯一数据写路径），重新拉取完成后经挂钩刷新 session.commands last-value，
   * RPC 响应本身不直写实例数据、也不直接 publish。
   *
   * @throws session 未激活或 pi getCommands 失败时抛（调用方 try-catch）
   */
  async getCommands(sessionId: string): Promise<PiCommandInfo[]> {
    // W8：对齐现有发布路径的事件源全集（激活发布 + 主动查询），失效信号在 RPC 调用前发。
    this.projection.getReplicatedStates(sessionId)?.commands.markDirty()
    const client = this.pm.getClient(sessionId)
    if (!client) throw new Error(`session ${sessionId} not active`)
    this.maybeTriggerBgReconcile(sessionId, client)
    return client.getCommands()
  }

  /**
   * background 任务完成通知补投的 runtime 触发（bg-task-notify-durability 第二触发点）。
   *
   * 背景：桌面「切走会话再切回」是同进程重新挂接——pi 进程存活、不重发 session_start
   * （真机实证；pi 1.0.0 实装锚点：session_start 事件 per AgentSession 只发一次——
   * dist/core/agent-session.js 构造时赋值 _sessionStartEvent、bindExtensions 内唯一正常
   * emit、reload 场景显式 reason="reload"；切回 = runtime 重新挂接同一存活进程，
   * 不经 AgentSession 构造），扩展侧挂在 session_start 上的维护链在「投递失败但
   * 进程存活」场景（设计 G2 核心场景）永不触发。getCommands 是切回后 renderer
   * 主动拉取的必经查询（broadcast 与订阅时序竞争的既有补偿点），在此补触发
   * （fire-and-forget，无节流——退役登记见下）。
   *
   * 执行形态：fire-and-forget——不 await（getCommands 延迟敏感，补投结果不阻塞查询）、
   * 失败只 console.warn（补投失败无害：扩展侧三判据幂等，下次触发重查）。
   * maintenance 维护豁免口（SendCommandOptions）已随 ADR-0122 防御机制清查退役；
   * 60s 触发节流（BG_RECONCILE_TRIGGER_THROTTLE_MS 抑制窗）同批退役——无待补任务时
   * 扩展侧三判据早退，零输出零 turn。
   *
   * Host Bridge 直发（C2 命令式控制）：通道 READY → `background.reconcile` 反向方法
   * （pi 侧 handler 与 `__taiji_bg_reconcile__` 命令共用同一条三域对账编排）；未 READY
   * （{ok:false}）或端口未实装 → 旧 prompt 链（仅未发帧前回退）；已发帧后失败 throw →
   * warn 留痕不回退（fire-and-forget 语义保持：不炸 getCommands 调用方，且禁止双发）。
   */
  private maybeTriggerBgReconcile(sessionId: string, client: IPiEngine): void {
    const triggerViaCommand = (): void => {
      // fire-and-forget：void 前缀表达「不消费结果」，.catch 防 unhandled rejection
      void client.prompt(BG_RECONCILE_COMMAND).catch((err) => {
        console.warn(`[session-service] bg reconcile trigger failed (sessionId=${sessionId}):`, err)
      })
    }
    const callPiBridge = this.pm.callPiBridge?.bind(this.pm)
    if (callPiBridge === undefined) {
      triggerViaCommand()
      return
    }
    void callPiBridge(sessionId, 'background.reconcile', {})
      .then((bridged) => {
        if (bridged.ok) return
        triggerViaCommand()
      })
      .catch((err) => {
        console.warn(
          `[session-service] bg reconcile bridge call failed (post-send failure, no fallback, sessionId=${sessionId}):`,
          err,
        )
      })
  }

  /**
   * 查询 pi 当前上下文占用（get_session_stats.contextUsage），返回 context.update payload。
   * 用于 session 恢复后拉取用量——pi 从历史估算，重启后旧 session 也能显示当前占用。
   * 复用 context.update 契约（inputTokens/contextLimit/usagePercent）。
   * contextUsage.tokens=null（compaction 后未跑新 turn）时返回压缩估算合成 payload
   * （有估算则推算值，无则 null）；session 未激活时抛。
   * usagePercent 可选（[RT-4#7] 无值纪律：pi percent=null 时字段缺省不折 0——「未知」
   * 与「真 0%」不可混淆；wire 契约 context.update 的 usagePercent 本就可选，字段缺失 = 无值）。
   * @throws session 未激活或 pi rpc 失败时抛（调用方 try-catch）
   */
  async fetchContext(sessionId: string): Promise<{
    inputTokens: number; contextLimit: number; usagePercent?: number
  } | null> {
    const client = this.pm.getClient(sessionId)
    if (!client) throw new Error(`session ${sessionId} not active`)
    const stats = await client.getSessionStats()
    const cu = stats.contextUsage
    // pi 的 contextUsage 在 compact 后无新 turn 时返回 tokens=null（保守设计：
    // compact 前 last assistant usage 反映压缩前 context size，不可信；只有 compact 后
    // 产生新 assistant usage 才能算出真实 context 占用）。
    // 此时不应 fallback 到 tokens.total——那是 session 全生命周期的 token 累加
    // （含 cacheRead），远大于当前 context 占用，会显示荒谬的百分比（如 compact 后 978%）。
    // null 分支的兜底序：压缩估算（compaction 落盘现场的推算值，见 projection
    // resolveFetchContextFallback）> null（前端显无值，等用户发消息后 turn_end 刷成精确值）。
    if (cu && cu.tokens != null) {
      // pi 真值到达：压缩估算（若有）失效——服务序「pi 真值 > 压缩估算 > 无值」（估算语义
      // 见 session-state-projection.compactionContextEstimates）。
      this.projection.clearCompactionContextEstimate(sessionId)
      // W10：restore 拉取写点 = usage 失效源（session 激活后 context 权威值可能已变——markDirty
      // 防抖重新拉取 get_session_stats 快照刷新 usage 实例，快照是 inputTokens 唯一数据源）。
      // 旧外部 setter 缓存回写已删：switchModel → broadcastSessionState 读实例快照，
      // 注册播种（registerReplicatedStates refetch）已保证快照非空，不再依赖本方法回写。
      this.projection.getReplicatedStates(sessionId)?.usage.markDirty()
      return {
        inputTokens: cu.tokens,
        contextLimit: cu.contextWindow,
        usagePercent: cu.percent != null ? Math.round(cu.percent) : undefined,
      }
    }
    // tokens=null（压缩后无新 turn）：压缩估算在场则合成推算 payload（「已用」显示压缩后
    // 推算值而非无值——前端把无值渲染成 used=0）；无估算维持 null 语义。与广播路径的
    // 估算帧同源同值（同一条估算事实，两路不各算各的，合成逻辑单点在 projection）。
    return this.projection.resolveFetchContextFallback(sessionId, cu)
  }

  /**
   * 拉取上下文用量并触发广播（restoreSession / forkSession 兜底用；语义注释随实现迁
   * session-state-projection.ts）。ILifecycleSessionOps 声明保持，单一实现 = 本委托。
   */
  async fetchAndBroadcastContext(sessionId: string): Promise<void> {
    return this.projection.fetchAndBroadcastContext(sessionId)
  }

  // ── 附件存储（S1 迁出至 attachment-store.ts；安全校验语义 TC3 零削弱，回归见该模块头注释）──
  async writeImage(
    sessionId: string,
    base64: string,
    mimeType: string,
    name: string,
  ): Promise<{ path: string; fileName: string; displayName: string; id: string; persisted: boolean }> {
    return this.attachmentStore.writeImage(sessionId, base64, mimeType, name)
  }

  async migrateImage(
    fromPath: string,
    sessionId: string,
    fileName: string,
  ): Promise<{ path: string }> {
    return this.attachmentStore.migrateImage(fromPath, sessionId, fileName)
  }

  async writeSegmentsMetadata(sessionId: string, entry: SegmentsMetadataEntry): Promise<{ evicted: number }> {
    return this.attachmentStore.writeSegmentsMetadata(sessionId, entry)
  }

  async removeAttachment(
    sessionId: string,
    fileName: string,
  ): Promise<{ removed: boolean; reason?: 'referenced' | 'not_found' | 'unverifiable' }> {
    return this.attachmentStore.removeAttachment(sessionId, fileName)
  }
}

