/**
 * RuntimeServer — 编排层：路由表装配（D1）+ service 编排 + 连接/消息协调。
 *
 * C2 拆分后只保留传输编排职责：
 * - 组合 ConnectionManager（连接生命周期 + 连接池）与 ServerMessageBroker（发送/广播/initial state）。
 * - D1 中央分发表：handler 的 handles 清单 + Map spread → O(N→M) 路由映射（亮点，勿动）。
 * - setServices：四阶段编排（assignServices → createBroker → assembleHandlers → buildRoutes），
 *   装配全部 message handler 并注入各 handler 的 context（messaging + 领域依赖）。
 * - extension timeout 的对外委托入口（event-adapter 经 index.ts 调用）。
 *
 * 业务逻辑在 services，经 handler 调用；本类不含领域计算，只做路由与编排。
 */
import type { WebSocket as WsType } from 'ws'
import type { ClientMessage, ClientMessageType, PendingUiTerminationReason, ServerMessage, ServerMessageType, SkillCacheScope } from '@taiji/shared'
import { EXTENSION_EVENTS, OUTBOUND_FRAME_WARN_BYTES, OUTBOUND_FRAME_TRUNCATE_BYTES, PENDING_UI_TERMINATION_REASONS, isSubagentVirtualId, VID_RPC_REJECTED_CODE, UPDATE_PROGRESS_FRAME_TYPE, UPDATE_ERROR_FRAME_TYPE, UPDATE_INSTALL_FRAME_TYPE, isUpdateErrorSnapshot } from '@taiji/shared'
import type { SessionManagerAction, CanvasMarkerAction } from '@zhushanwen/extension-protocol'
import type { ISessionService, IConfigService, IModelService, IMessageBroker, IExtensionService, IPluginService, IAuthService, SubagentModelSwitchGateway } from '../interfaces.js'

/** authService 未注入时的兜底（组合根必传；防御性空实现防 handler 空指针） */
const noopAuthService: IAuthService = {
  login: () => ({ started: false, error: 'OAuth 不可用（authService 未装配）' }),
  cancel: () => ({ cancelled: false }),
  hasOAuth: async () => false,
  logout: async () => { throw new Error('OAuth 不可用（authService 未装配）') },
  getCredential: async () => undefined,
  saveCredential: async () => { throw new Error('OAuth 不可用（authService 未装配）') },
}
import type { GitService } from '../services/git-service.js'
import type { FileService } from '../services/file-service.js'
import type { SkillRegistry } from '../services/skill-registry.js'
// IMessageBus（wave:perf-w09 接口收敛）：注入到 SessionMessageHandler ctx（subscribe RPC）+
// ConnectionManager.onDisconnect 清理 + changeSetInvalidated 定向发布。
import type { IMessageBus } from '../services/message-bus/message-bus.js'
import { createSessionDeliveryRegistry } from '../services/session/session-delivery-registry.js'
import { createOutboxStore } from '../services/session/outbox-store.js'
import type { SessionDeliveryRegistry } from '../services/session/session-delivery-registry.js'
import type { MessageManageService } from '../services/session/message-manage-service.js'
// notify-once U3：通知债权状态机（组合根 index.ts 构造，经 optional 注入 SessionManagerHandler）
import type { ClaimLedger } from '../services/session/notify-claims.js'
import { ExtensionTimeoutManager } from '../services/extension-timeout-manager.js'
import type { PendingUIRequest, PendingUIRequestResolved } from '../services/extension-timeout-manager.js'
import type { HostDialogBundle, HostDialogQueue } from '../services/host-dialog-queue.js'
import { ConnectionManager, type ConnectionManagerOptions, type ArtifactHttpHandler } from './connection-manager.js'
import type { ArtifactService } from '../services/artifact-service.js'
import type { ArtifactProviderRegistry } from '../services/artifact/artifact-provider-registry.js'
import type { FileArtifactProvider } from '../services/artifact/providers/file-artifact-provider.js'
import type { ArtifactRepository } from '../services/artifact/artifact-repository.js'
import type { CommentService } from '../services/comment/comment-service.js'
import { ServerMessageBroker } from './message-broker.js'
import { SettingsMessageHandler } from './settings-message-handler.js'
import { SessionMessageHandler } from './session-message-handler.js'
import type { WorkflowNextRpcPort } from './session-message-handler.js'
import { SessionManagerHandler } from './session-manager-handler.js'
import { countUndeliveredFromDeliveryLog } from './session-manager-notify-bridge.js'
// problem-solve-canvas U3：canvas 装配（CanvasService 构造封装在 canvas-assembly.ts）
import { assembleCanvas } from './canvas-assembly.js'
import type { CanvasExportPublisher } from '../services/canvas/canvas-service.js'
import type { CanvasMessageHandler } from './canvas-message-handler.js'
import {
  assembleRoutableHandlers,
  buildServerRoutes,
  type RoutableHandlers,
  type RouteHandler,
} from './server-routes.js'
import {
  registerTransportHostBridgeMethods,
  type HostBridgeMethodRegistrar,
} from './host-bridge-methods.js'
// BtwRoutingDeps（btw-question M2-b / B1 授权）：组合根构造 BtwService 后经 optional.btw 注入。
import type { BtwRoutingDeps } from './btw-message-handler.js'
import type { MessageHandlerContext, ErrorDetails } from './message-context.js'
import type { WorkspaceService } from '../services/workspace/workspace-service.js'
import type { ProjectStore } from '../services/project/project-store.js'
import type { IWorktreeService } from '../services/ports/worktree-service.js'
import type { HandoffService } from '../services/handoff-service.js'
import type { ImportService } from '../services/session/import-service.js'
// GenStatsService（composer-gen-stats u3）：session.getGenStats 恢复路径 RPC 路由依赖。
import type { GenStatsService } from '../services/session/gen-stats-service.js'
// ArchiveService（session-archive 设计 D5，u-rpc-wiring）：归档域三 RPC + config.archives +
// config.sessions 帧 archiveCount 的服务核心。type-only：实例由组合根构造（deps 注入 delete
// 活跃分支原语），经 setServices optional.archive 注入三处消费点：broker（archiveCount 角标）、
// sessionHandler ctx（三 RPC）、sessionManagerHandler（archive action 执行体，session-manager-archive-delete U3）。
import type { ArchiveService } from '../services/archive/archive-service.js'
import type { ITerminalService } from '../services/ports/terminal-service.js'
import type { QuotaService } from '../services/quota-service.js'
// 统一升级域 l2（update RPC 门面）：UpdateMessageHandler 在 setServices 链内恒装配
//（handles 进中央分发表），orchestrator 实例由组合根在 update 域装配段（server.start 之后
// 才存在）经 attachUpdateOrchestrator 后置绑定。type-only import services（transport 不以值
// 导入碰 services 模块槽，runtime-layering §2）。
import { UpdateMessageHandler } from './update-message-handler.js'
import type { UpdateOrchestratorApi } from '../services/update/orchestrator.js'
import type { UpdateStateApi } from '../services/update/state/update-state.js'
// AggregationQuotaRefresher（provider-aggregation D3/U4，M2）：额度供给编排实例。
// type-only：实例由组合根构造（deps 注入 quotaService/configService/sessionService），
// 经 setServices optional 注入两处 ctx 钩子触发点（①routes 保存/删除 ②绑定路由）。
import type { AggregationQuotaRefresher } from '../services/aggregation-quota-refresher.js'
import type { SessionSummaryPublisher, SessionRemoveReason } from '../services/session/session-summary-publisher.js'
import type { TtsService } from '../services/tts-service.js'
import type { IProviderCredentialResolver } from '../services/ports/provider-credential-resolver.js'
import type { IModelConnectionTester } from '../services/ports/model-connection-tester.js'
import type { McpServersService } from '../services/mcp-servers-service.js'
import type { PresetService } from '../services/preset-service.js'
import { toErrorMessage } from '../utils/errors.js'
// warn-once（MF-1-8）：invalidatePendingUiRequests 的 bus 缺失分支显形（RT-4#9 同款纪律）。
import { warnOnce } from '../utils/warn-once.js'

/**
 * setServices 的全部可选依赖（PR #189 review：签名从 18 个位置参数收敛为聚合对象，
 * 成员可省略语义与原可选参数一致——漏传不再是「错位静默」，装配侧一目了然）。
 */
export interface RuntimeServerOptionalServices {
  extension?: IExtensionService
  /** provider 变更后的 zcode 镜像同步（write-through，ADR-0142 镜像架构）：settings 域
   *  provider 变更成功后由 provider-message-handler 调用；组合根经
   *  createZcodeProviderMirrorSync 接 runZcodeProviderStartupSync（与启动同步同源同实现
   *  ——同一判定链，镜像天然对账）。缺省 undefined = 不镜像。
   *  命名说明（有意不统一）：本键是装配面服务名，按引擎镜像职责命名（zcode 专属）；
   *  handler ctx 侧同义字段为 providersMutatedSync，按触发语义命名（不绑引擎实现）。 */
  zcodeProviderMirrorSync?: () => Promise<void>
  plugin?: IPluginService
  git?: GitService
  file?: FileService
  /**
   * cwd 观测挂点（realtime-file-refresh 设计实体 E4）：file.tree / file.tree.expand / file.read /
   * git.status 的 handler 把 service 解析出的 cwd 经回调交给本挂点（幂等；组合根直接调 observe，
   * 同一次 RPC 不再二次定位 session→cwd）。可选：缺省 = 不观测（存量测试装配零变化）。watcher 是读路径旁路，
   * 挂点内部不抛（构造失败在 CwdWatcher 内 warn 收窄）。
   */
  observeCwd?: (sessionId: string, cwd: string) => void
  workspace?: WorkspaceService
  appInfo?: { appVersion: string; piVersion: string }
  skillRegistry?: SkillRegistry
  worktree?: IWorktreeService
  terminal?: ITerminalService
  quota?: QuotaService
  /**
   * 额度供给编排（provider-aggregation D3/U4，M2）：事件驱动的按需刷新——触发点①
   * routes 保存/删除（aggregationRoutesMutated ctx 钩子）与触发点② set_model 绑定路由
   * （routeModelBound ctx 钩子）经 assembleCoreHandlers 透传给 SettingsMessageHandler ctx；
   * 触发点③ 回合收尾由组合根 agentSettledListeners 多播直接订阅（不经 server）。
   * 可选：缺省 undefined = 两钩子 no-op（存量测试装配形态，零行为）。
   */
  aggregationQuotaRefresher?: AggregationQuotaRefresher
  /** 语音合成朗读编排服务（ai-voice-tts 设计 §7.4）：tts.getConfig/configure/speak/getCapabilities 路由依赖。可选：未注入时该批 case 落 unknown_type。 */
  tts?: TtsService
  /**
   * 产物归属服务（remote-host-parity E2/E4）：ArtifactService 单实例——三消费面共用：
   * ① ArtifactMessageHandler（artifact.ticket RPC 签发）；② server onDisconnect 的
   * 连接撤销；③ 组合根 createArtifactHttpHandler 的端点鉴权/归属校验。可选（存量测试
   * 装配缺省 = artifact.ticket 落 unknown_type、端点不注入）。
   */
  artifact?: ArtifactService
  /** artifacts + preview + comment 基建：provider 注册表 / file provider / comment service（组合根注入）。 */
  artifactRegistry?: ArtifactProviderRegistry
  fileArtifactProvider?: FileArtifactProvider
  /**
   * 产物发布唯一写口（组合根注入共享实例；与 canvas 导出共用同一实例）。缺席时
   * artifactFeatureHandler 不装配（不再由 transport 本地兜底构造）。
   */
  artifactRepository?: ArtifactRepository
  commentService?: CommentService
  handoff?: HandoffService
  preset?: PresetService
  auth?: IAuthService
  /**
   * Provider 凭据解析唯一通道（D3 收尾，链 2 消费点）。
   * 组合根（index.ts）经本 optional 对象注入，assembleCoreHandlers 透传给
   * SettingsMessageHandler ctx（M2fg 删降级后 ctx 必需——生产恒注入，ctx 装配处断言非空）。
   */
  providerCredentialResolver?: IProviderCredentialResolver
  /**
   * 测试连接 HTTP 适配器（M3a / D-21 端口化）：组合根（index.ts）构造 infra 实现
   * ModelConnectionTester 经本对象注入，assembleCoreHandlers 透传给 SettingsMessageHandler
   * ctx（discoverModels mode=test 路由依赖）。生产恒注入，ctx 装配处断言非空。
   */
  connectionTester?: IModelConnectionTester
  /**
   * MCP 服务器管理域服务（pi-mcp-management）：组合根（index.ts）构造 McpServersService
   * （infra 实现 PiMcpServers 组合 pi-mcp-store + pi-mcp-probe）经本对象注入，
   * assembleCoreHandlers 透传给 SettingsMessageHandler ctx（mcp.* 七命令路由依赖）。
   * 生产恒注入；缺省（存量测试装配）时 mcp.* 落 unknown_type（handler 条件装配）。
   */
  mcpServersService?: McpServersService
  project?: ProjectStore
  delivery?: SessionDeliveryRegistry
  /**
   * notify-once 通知债权状态机（组合根 index.ts 构造后注入）。缺席时 SessionManagerHandler
   * 按停用象限运行（不 arm / willNotify:false / watch fail-closed——测试与退化装配侧）。
   */
  claims?: ClaimLedger
  /** 导入 pi 会话服务（import-session D5/U2）：session.importCandidates / session.import 路由依赖。可选：未注入时该 case 报 unsupported。 */
  importService?: ImportService
  /** 生成指标服务（composer-gen-stats D4）：session.getGenStats 恢复路径路由依赖。可选：未注入时该 case 报 unsupported。 */
  genStats?: GenStatsService
  /**
   * 归档服务（session-archive 设计 D5，u-rpc-wiring）：session.archive / unarchive /
   * purgeArchive 三 RPC + config.archives + config.sessions 帧 archiveCount 角标路由依赖。
   * 可选：未注入时四 case 报 archive_unsupported（组合根恒注入；缺省服务存量测试装配）。
   */
  archive?: ArchiveService
  /**
   * 摘要投影与增量发布单点（E 程序 G2 方案 B）：session.message-handler 触发点
   * （create/restore/fork/delete/deleteByCwd/rename/setProject/import）、session-manager
   * 受理、pendingUi 四口（N2）的 upsert/removed 出口。可选：未注入时各边沿 no-op
   * （测试装配零变化；组合根恒注入）。
   */
  summaryPublisher?: SessionSummaryPublisher
  /**
   * message_manage 能力层（v13.1 E 档，组合根 createMessageManageService 构造后注入）：
   * SessionManagerHandler manage action 的执行体。可选 = 停用象限（缺席时 manage
   * action 报可操作错误，不静默降级——与 archiveService 同式）。
   */
  messageManage?: MessageManageService
  /**
   * reply 通路出站检查的 session 文件路径解析器（u8 与 push 通路对称接线：push 经
   * MessageBus 构造注入，reply 经 broker 构造注入，组合根两处共用同一 resolver 实例）。
   * 可选：未注入时 reply 超限占位文案退化为「（见 runtime 日志）」，阈值仍用默认常量。
   */
  replyGuardResolver?: (sessionId: string) => string | null | undefined
  /**
   * btw 线两帧路由（btw-question M2-b，B1 授权；W4b 线枚举帧退役）：BtwService 窄接口 +
   * 主会话解析。组合根（index.ts）构造 BtwService 后注入，assembleOptionalHandlers 据此
   * 构造 BtwMessageHandler 并在 buildRoutes 展开 handles（缺省 = 不装配，btw.* 落
   * unknown_type——生产组合根恒注入，缺省语义服务存量测试装配）。
   */
  btw?: BtwRoutingDeps
  /**
   * subagent / workflow run 执行模型切换的宿主消费端口（subagent-model-switch §7.1
   * 入口层）：SubagentMessageHandler 路由依赖。可选：未注入时 handler 恒装配、
   * case 内回 subagent_model_switch_unwired 可操作错误（不落 unknown_type——前端
   * 入口已在，错误指向 U2/U5 接线而非路由失败）。
   */
  subagentModelSwitchGateway?: SubagentModelSwitchGateway
  /**
   * workflow-next 域 RPC 端口（session.workflowAction / session.workflowNextList）：组合根
   * index.ts 构造 projection / control / queries 实例后注入（runtime-layering §2：transport
   * 不以值导入碰 services 模块槽，端口由组合根注入）。可选：未注入时两 case 走
   * workflow_next_unsupported 防御分支（存量测试装配缺省）。
   */
  workflowNext?: WorkflowNextRpcPort
  /**
   * C1 对话框域装配件（挂起 UI 单表 + bridge dialog 串行队列，成对实例）：组合根经
   * createHostDialogBundle() 构造后注入（runtime-layering §2：transport 不 value import
   * 状态ful services 类，实例由组合根注入）。缺省 = 不装配 bridge 队列（bridge dialog
   * 编排路径 fail-fast 报错）；生产组合根恒注入。
   */
  hostDialog?: HostDialogBundle
}

/**
 * 远程访问服务形态选项（remote-access U0.1，D1/D2/D3/D9）：组合根经 parseArgs 解析
 * argv 并做完开态判定后注入（S3 拆分：mobileStaticHandler 的挂载裁决在组合根
 * index.ts），全部可选——缺省即现状形态（纯回环 + 单 spawn token + 零静态挂载）。
 *
 * 字段声明 SSOT = ConnectionManagerOptions（S3 收敛：不再逐字段双份声明，本接口
 * extends 后原样透传给 ConnectionManager）；host 是 server 独有字段（start 时传
 * ConnectionManager.start，CM 不在构造期消费）。
 */
export interface RuntimeServerOptions extends ConnectionManagerOptions {
  /** 监听绑定地址（D1）：undefined = ConnectionManager 默认 127.0.0.1；远程开态传 '0.0.0.0'。 */
  host?: string
}

export class RuntimeServer implements IMessageBroker {
  private projectRoot: string
  private conn: ConnectionManager
  /** 监听绑定地址（remote-access D1）：undefined = ConnectionManager 默认（start 时兜底）。 */
  private listenHost: string | undefined
  private broker!: ServerMessageBroker

  private sessionService!: ISessionService
  private configService!: IConfigService
  private modelService!: IModelService
  private extensionService?: IExtensionService
  private pluginService!: IPluginService
  private gitService?: GitService
  private fileService?: FileService
  /** fast-handoff 编排层（session.handoff / session.abortHandoff 路由用）。 */
  private handoffService?: HandoffService
  /** W4：skillRegistry（可选，landing 全局/项目 skill 缓存源） */
  private skillRegistry?: SkillRegistry
  private zcodeProviderMirrorSync?: () => Promise<void>
  /** 导入 pi 会话服务（import-session U2）：可选，setServices 注入后经 sessionHandler ctx 触达。 */
  private importService?: ImportService
  /** 生成指标服务（composer-gen-stats u3）：可选，setServices 注入后经 sessionHandler ctx 触达。 */
  private genStatsService?: GenStatsService
  /** 归档服务（session-archive u-rpc-wiring）：setServices 注入后经三处消费点触达——broker
   * （archiveCount 角标）、sessionHandler ctx（三 RPC）、sessionManagerHandler（archive action
   * 执行体，session-manager-archive-delete U3）。 */
  private archiveService?: ArchiveService
  /** 摘要投影与增量发布单点（E 程序；setServices 注入，各边沿闭包动态读）。 */
  private summaryPublisher?: SessionSummaryPublisher
  /**
   * MessageBus 单例（wave:runtime-wiring）：注入到 SessionMessageHandler ctx，
   * 供 session.subscribe/unsubscribe RPC 注册/取消订阅。ws 断开时 onDisconnect 回调调
   * bus.unsubscribeAll(ws) 清理订阅。经 setMessageBus 注入（组合根在 setServices 前调）。
   */
  private messageBus?: IMessageBus

  // ── Message handlers (extracted) ────────────────────────────────
  // Constructed in setServices() — not at field-init time — so `this` is fully
  // initialized and each handler receives an explicit context object rather than
  // the `as unknown as XxxHandlerContext` cast the field-initializer needed.
  private extensionTimeoutMgr = new ExtensionTimeoutManager()
  /**
   * C1 对话框域注入件（optional.hostDialog）：bridge dialog 串行队列 + 配对的挂起 UI
   * 单表（队列的跨队列互斥数据源 = 同一 manager 实例，故成对注入；注入时覆盖本地
   * 缺省 manager，两者不混用）。
   */
  private hostDialog?: HostDialogBundle
  /**
   * bridge dialog 串行队列（C1 对话框域）：每 rootSessionId 一条；跨队列互斥数据源 =
   * 同一挂起单表（旧链 marker 请求计入），摘除边沿事件驱动解除等待（无轮询）。
   */
  private get dialogQueue(): HostDialogQueue {
    const bundle = this.hostDialog
    if (bundle === undefined) {
      throw new Error(
        'RuntimeServer: C1 对话框域未装配——setServices optional.hostDialog 传 createHostDialogBundle()（transport 不兜底构造 HostDialogQueue）',
      )
    }
    return bundle.dialogQueue
  }
  /** bridge dialog 的 requestId → origin 映射（MF-5 断连收尸按 origin 批量取消）。 */
  private readonly bridgeDialogOrigins = new Map<string, string>()
  // ── MF-10 双向互斥（旧链侧）：旧链 dialog 展示期占位与挂起登记 ──
  /** 旧链已展示 dialog 的占位 release（requestId → release 闭包；摘除口释放）。 */
  private readonly legacyDialogReleases = new Map<string, () => void>()
  /** session 级占位索引（clearForSession / invalidate 批量释放用）。 */
  private readonly legacyDialogReleasesBySession = new Map<string, Set<string>>()
  /** bridge busy 期间挂起的旧链 dialog（等 root 空闲边沿后登记广播；不进挂起单表防互等死锁）。 */
  private readonly deferredLegacyDialogs = new Map<string, Array<{ requestId: string; method: string; payload: Record<string, unknown> }>>()
  /** root-free 订阅句柄（挂起队列空时退订）。 */
  private readonly offRootFreeHandlers = new Map<string, () => void>()
  private settingsHandler!: SettingsMessageHandler
  private sessionHandler!: SessionMessageHandler
  private routableHandlers!: RoutableHandlers
  private sessionManagerHandler!: SessionManagerHandler
  /** problem-solve-canvas U3：canvas transport handler（CanvasService 由 canvas-assembly 构造并被 handler 持有）。 */
  private canvasHandler!: CanvasMessageHandler
  /** 产物归属服务（remote-host-parity E2）：optional.artifact 注入（见 RuntimeServerOptionalServices.artifact）。 */
  private artifactService?: ArtifactService
  /** 产物发布唯一写口：optional.artifactRepository 注入（canvas 导出发布共用）。 */
  private artifactRepository?: ArtifactRepository
  /** 产物端点票据的 ws→连接标识映射（WeakMap：随连接对象消亡，无需显式删）。 */
  private readonly artifactConnectionIds = new WeakMap<WsType, string>()
  /** 产物端点连接标识序号（artifactConnectionIdOf 的分配器）。 */
  private artifactConnectionSeq = 0

  /**
   * D1: 中央分发表。此前是 55 行 switch，每个 case 纯转发、零逻辑。
   * 改成 Map<ClientMessageType, (msg,ws)=>Promise<unknown>> 后：
   * - 加新消息类型只改一个 handler 的 handles 清单，不碰路由（开闭原则）。
   * - ping/file.read 走内联（无对应 handler），settings 走兜底（return false 表示未认领）。
   * 注意：handler 内部的 switch 保留——它们提供编译期类型收窄 + 含真实领域逻辑。
   */
  private routes!: Map<ClientMessageType, RouteHandler>

  /** update 域 RPC 门面（assembleUpdateHandler 装配；orchestrator 后置经 attachUpdateOrchestrator）。 */
  private updateHandler: UpdateMessageHandler | null = null

  constructor(port: number, projectRoot?: string, authToken: string | null = null, options: RuntimeServerOptions = {}) {
    this.projectRoot = projectRoot ?? process.cwd()
    // 远程访问服务形态（remote-access U0.1）：host 存字段供 start() 传入 ConnectionManager
    //（undefined = 其默认 127.0.0.1，与参数化前现状逐字节一致）；其余选项（S3 收敛：
    // remoteTokenProvider / mobileStaticHandler）解构剩余后原样透传——字段声明与语义
    // SSOT 在 ConnectionManagerOptions，本层不逐字段复制。
    const { host, ...cmOptions } = options
    this.listenHost = host
    // ConnectionManager 注入回调：连接通过 auth → broker 推送 initial state；
    // 消息到达（必然 authed）→ server.handleMessage 路由；解析/兜底错误 → broker.sendError；
    // 连接关闭 → bus.unsubscribeAll(ws) 清理该 ws 的所有 session 订阅（wave:runtime-wiring）。
    // authToken 缺省 null = fail-closed（S1-W1：组合根 index.ts 经 resolveRuntimeToken
    // 显式传入 env/文件解析出的 token；直接构造不传 token 的调用方将被拒绝连接）。
    this.conn = new ConnectionManager(port, {
      onConnect: (ws) => this.broker.sendInitialState(ws),
      onMessage: (msg, ws) => this.handleMessage(msg, ws),
      sendError: (ws, code, message, id, details) => this.broker.sendError(ws, code, message, id, details),
      onDisconnect: (ws) => {
        // 产物票据撤销（remote-host-parity E4）：WS 断开即撤销该连接签发的全部票据——
        // ConnectionManager 的 handleClose（authed 分支）→ 本回调，是连接生命周期的
        // 单点收口；票据签发必在 authed 之后，撤销覆盖完整。
        if (this.artifactService) this.artifactService.revokeConnection(this.artifactConnectionIdOf(ws))
        this.messageBus?.unsubscribeAll(ws as unknown as import('../services/message-bus/types.js').BusClient)
      },
    }, authToken, cmOptions)
  }

  /**
   * 注入 MessageBus 单例（wave:runtime-wiring）：供 SessionMessageHandler 的 subscribe/
   * unsubscribe RPC 用 + ConnectionManager.onDisconnect 调 unsubscribeAll。
   * 必须在 setServices 前调（setServices 装配 sessionHandler 时读 this.messageBus）。
   */
  setMessageBus(bus: IMessageBus): void {
    this.messageBus = bus
  }

  /**
   * setServices 主编排（复杂度债清偿 U07）：按「装配服务字段 → 构造 broker → 组装
   * handlers → 建分发表」四阶段提私有 helper，本函数只留阶段顺序。各阶段内部与原
   * 实现逐行等价——赋值顺序、条件检查、context 字面量、事件注册时序均未动。
   */
  setServices(session: ISessionService, config: IConfigService, model: IModelService, optional: RuntimeServerOptionalServices = {}): void {
    this.assignServices(session, config, model, optional)
    this.createBroker(optional.appInfo, optional.replyGuardResolver)
    this.assembleHandlers(optional)
    this.routes = this.buildRoutes()
    this.assembleUpdateHandler()
  }

  /** 阶段 1：核心 service 字段装配（含 D6a onSessionDestroyed 汇聚清理注册）。 */
  private assignServices(session: ISessionService, config: IConfigService, model: IModelService, optional: RuntimeServerOptionalServices): void {
    // genStats（composer-gen-stats D4）：恢复路径 RPC 路由依赖（sessionHandler ctx 读
    // this.genStatsService）；其余可选服务由 assembleOptionalHandlers 按域自行解构。
    const { extension, plugin, git, file, skillRegistry, handoff, importService, genStats, zcodeProviderMirrorSync, archive, summaryPublisher, artifact, artifactRepository, hostDialog } = optional
    // C1 对话框域：成对注入（队列互斥数据源与挂起单表同实例）；未注入时 bridge 队列
    // 路径 fail-fast（见 dialogQueue getter）。
    if (hostDialog !== undefined) {
      this.hostDialog = hostDialog
      this.extensionTimeoutMgr = hostDialog.extensionTimeoutMgr
    }
    this.zcodeProviderMirrorSync = zcodeProviderMirrorSync
    this.gitService = git
    this.fileService = file
    this.handoffService = handoff
    this.genStatsService = genStats
    this.archiveService = archive
    this.summaryPublisher = summaryPublisher
    this.sessionService = session
    // D6a（integrity-hardening §3.6）：挂起 UI 请求的汇聚清理。extensionTimeoutMgr 的
    // per-session 残留（pendingRequests / session 跟踪）此前只在
    // session 删除分支直接清理，pi 意外退出的收敛链（onSessionExit → removeSessionEntry）
    // 不触碰它——挂起的 ask-user 弹窗在 restore 后重弹，作答发给新进程被静默丢弃（M8 幽灵
    // 弹窗）。挂到 onSessionDestroyed（removeSessionEntry 触发，覆盖主动删 / 进程退出 /
    // restore 清场全部销毁路径）成为单一清理入口；session-message-handler 删除分支的
    // 既有直接调用点已随之移除。setOnSessionDestroyed 是追加式注册，PluginService 后续
    // 注册的 didDestroy 投递不受影响。
    this.sessionService.setOnSessionDestroyed((summary) => {
      // P2-2 失效链：摘除 + 广播（原 clearForSession 只清不广播——renderer 屏上的挂起
      // 审批条/表单不知道请求已死）。覆盖主动删 / 进程退出 / restore 清场全部销毁路径。
      this.invalidatePendingUiRequests(summary.id, PENDING_UI_TERMINATION_REASONS.sessionDestroyed)
      this.clearExtensionTimeoutsForSession(summary.id)
      // delivery 域（u3a）：解绑该 session 的 session.delivery onChange 订阅（per-session 资源
      // 生命周期）；内核条目本身由组合根的 registry.dispose 清理（同一销毁汇聚点，各自一类资源）。
      this.sessionHandler?.releaseDeliveryTopic(summary.id)
    })
    // P2-2 失效链（MF-1-7 abortPlan 编排下沉）：session.abortPlan prompt 成功后经回调
    // 上抛至此——失效链消费保持 server.ts 单一出口（与 session-destroyed 同点注册）。
    this.sessionService.setOnPlanAborted((sessionId) => {
      this.invalidatePendingUiRequests(sessionId, PENDING_UI_TERMINATION_REASONS.planAborted)
    })
    this.configService = config
    this.modelService = model
    this.skillRegistry = skillRegistry
    this.importService = importService
    this.artifactService = artifact
    this.artifactRepository = artifactRepository
    if (extension) this.extensionService = extension
    if (plugin) this.pluginService = plugin
    //（wave:perf-w09 接口收敛）plugin.setMessageBus 的 wire 已归位组合根（index.ts，
    // 与 sessionService.setMessageBus 并列）——services 间依赖注入不经 transport 层中转。
    // server 保留的 bus 消费只剩自身 transport 职责：sessionHandler ctx（subscribe RPC）、
    // onDisconnect 清理、changeSetInvalidated 定向发布。
  }

  /** 阶段 2：broker 构造（依赖 services + 连接池，appInfo 缺省 unknown 占位）。 */
  private createBroker(
    appInfo: RuntimeServerOptionalServices['appInfo'],
    replyGuardResolver?: RuntimeServerOptionalServices['replyGuardResolver'],
  ): void {
    this.broker = new ServerMessageBroker(this.conn, {
      sessionService: this.sessionService,
      configService: this.configService,
      modelService: this.modelService,
      pluginService: this.pluginService,
      extensionService: this.extensionService,
      projectRoot: this.projectRoot,
      appInfo: appInfo ?? { appVersion: 'unknown', piVersion: 'unknown' },
      // archiveCount 角标数据源（session-archive u-rpc-wiring）：未注入时帧内字段缺省。
      archiveService: this.archiveService,
    // u8 对称接线：resolver 存在时传第三参（阈值仍用默认常量）；缺省时不传（broker 构造
    // 默认值——阈值同为默认常量、resolver 为 undefined），测试默认行为不变。
    }, replyGuardResolver !== undefined ? {
      warnBytes: OUTBOUND_FRAME_WARN_BYTES,
      truncateBytes: OUTBOUND_FRAME_TRUNCATE_BYTES,
      resolveSessionFilePath: replyGuardResolver,
    } : undefined)
  }

  /** 阶段 3：handler 组装——messaging 共享实现 + 核心/可选/SessionManager 三批，构造顺序不变。 */
  private assembleHandlers(optional: RuntimeServerOptionalServices): void {
    // ── Assemble handlers with explicit context objects ──────────────
    // Each object literal is structurally checked against its HandlerContext
    // interface at the call site — no `as unknown as`, no relying on private
    // members being visible across class boundaries.
    const messaging = this.createMessaging()
    this.assembleCoreHandlers(messaging, optional)
    this.assembleSessionManagerHandler(optional)
    this.assembleCanvasHandler(messaging)
  }

  /**
   * `messaging` 是 MessageHandlerContext 的共享实现（D7：send/sendError/reply 三方法
   * 逐字相同，此前在 4 个 context 对象里复制了 4 份）。每个 handler 的 context 由
   * `...messaging` 铺底 + 各自的领域依赖组成。
   */
  private createMessaging(): MessageHandlerContext {
    return {
      send: (ws, msg) => this.broker.send(ws, msg),
      sendError: (ws, code, message, id, details) => this.broker.sendError(ws, code, message, id, details),
      reply: (ws, id, type, payload) => this.broker.reply(ws, id, type, payload),
    }
  }

  /** 核心 handler 批：settings / session / extension / plugin（无条件装配）。 */
  private assembleCoreHandlers(messaging: MessageHandlerContext, optional: RuntimeServerOptionalServices): void {
    const { auth, providerCredentialResolver, connectionTester, mcpServersService } = optional
    this.settingsHandler = new SettingsMessageHandler({
      ...messaging,
      configService: this.configService,
      sessionService: this.sessionService,
      modelService: this.modelService,
      authService: auth ?? noopAuthService,
      // D3 链 2（M2c 接线）：discover 凭据回查经组合根注入的唯一通道（M2fg 删降级后无回退，
      // 恒注入前提同上 skillRegistry——组合根 index.ts 保证传入，setServices 编排保证）。
      providerCredentialResolver: providerCredentialResolver!,
      // D-21 端口化：测试连接 HTTP 适配器经组合根注入（恒注入前提同上——
      // 组合根 index.ts 保证传入，setServices 编排保证；transport 不 import infra 实现）。
      connectionTester: connectionTester!,
      // pi-mcp-management：mcp.* 七命令路由依赖。生产恒注入（组合根保证传入）；
      // 缺省（存量测试装配）时 ctx 成员 undefined，SettingsMessageHandler 构造器
      // 条件装配跳过 mcp 域子 handler，mcp.* 落 unknown_type（非空断言同上两行先例）。
      mcpServersService: mcpServersService!,
      // W4：skillRegistry 必须注入（settings-handler 的 config.getGlobalSkills/getProjectSkills 依赖）。
      // 组合根 index.ts 保证传入；此处断言非空（setServices 编排保证）。若未来 skillRegistry 可选，handler 需检查。
      skillRegistry: this.skillRegistry!,
      projectRoot: this.projectRoot,
      nextPushId: () => this.broker.nextPushId(),
      broadcast: (msg) => this.broker.broadcast(msg),
      broadcastProviderList: () => this.broker.broadcastProviderList(),
      providersMutatedSync: this.zcodeProviderMirrorSync
        ? () => this.zcodeProviderMirrorSync!()
        : undefined,
      // 触发点①②（provider-aggregation D3/U4，M2）：routes 保存/删除与绑定路由的额度
      // 按需刷新编排。可选注入（组合根构造 AggregationQuotaRefresher 经 setServices 传入；
      // 缺省 undefined = no-op——存量测试装配零行为）。编排内部自捕获错误 fire-and-forget，
      // 不阻断保存/切换回执；fetchMany 走 QuotaService 非 force 维度（节流内去重）。
      aggregationRoutesMutated: optional.aggregationQuotaRefresher
        ? () => { void optional.aggregationQuotaRefresher!.notifyRoutesChanged() }
        : undefined,
      routeModelBound: optional.aggregationQuotaRefresher
        ? (sessionId: string, modelRef: string) => { void optional.aggregationQuotaRefresher!.notifyRouteBound(modelRef) }
        : undefined,
      broadcastSkillList: () => this.broker.broadcastSkillList(),
      broadcastSkillCacheInvalidated: (scope: SkillCacheScope, cwd?: string, partial?: boolean) => this.broker.broadcastSkillCacheInvalidated(scope, cwd, partial),
      broadcastAgentList: () => this.broker.broadcastAgentList(),
      broadcastSkillDirs: () => this.broker.broadcastSkillDirs(),
      broadcastAgentDirs: () => this.broker.broadcastAgentDirs(),
      broadcastExtensionDirs: () => this.broker.broadcastExtensionDirs(),
    })
    this.sessionHandler = new SessionMessageHandler({
      ...messaging,
      sessionService: this.sessionService,
      handoffService: this.handoffService,
      // 导入 pi 会话（import-session D5/U2）：session.importCandidates / session.import 路由依赖。
      importService: this.importService,
      // composer-gen-stats（u3）：session.getGenStats 恢复路径 RPC 路由依赖。
      genStatsService: this.genStatsService,
      // 投递所有权内核（u3a）：delivery.* 四 RPC + session.delivery state topic 装配。
      // 与 SessionManagerHandler 同一注册表实例（sessionId 单例约束，见 assembleSessionManagerHandler）。
      deliveryRegistry: optional.delivery,
      // 归档域（session-archive u-rpc-wiring）：三 RPC + config.archives + config.sessions
      // 响应 archiveCount 路由依赖；未注入时四 case 走 archive_unsupported 防御分支。
      archiveService: this.archiveService,
      // workflow-next 域（B6/B5）：session.workflowAction / session.workflowNextList 的 RPC
      // 端口（组合根构造 control / queries 后注入；未注入走 workflow_next_unsupported）。
      workflowNext: optional.workflowNext,
      // wave:runtime-wiring：注入 MessageBus 供 session.subscribe/unsubscribe RPC 用。
      messageBus: this.messageBus,
      nextPushId: () => this.broker.nextPushId(),
      // [E 程序 G2] 触发点边沿改走摘要增量通道（publisher 单点投影 + 逐字段 diff 无变化
      // 不发；旧 config.sessions 整表广播面已随 Phase 2 双壳消费就绪退役）。
      notifySessionChanged: (sessionId: string) => {
        this.summaryPublisher?.notifySessionChanged(sessionId, 'structural')
      },
      notifySessionRemoved: (sessionId: string, reason: SessionRemoveReason, archiveCount?: number) => {
        this.summaryPublisher?.notifySessionRemoved(sessionId, reason, archiveCount)
      },
      notifySessionsRemoved: (sessionIds: readonly string[], reason: SessionRemoveReason) => {
        this.summaryPublisher?.notifySessionsRemoved(sessionIds, reason)
      },
      broadcast: (msg) => this.broker.broadcast(msg),
      invalidatePendingUiRequests: (sid: string, reason: PendingUiTerminationReason) => {
        this.invalidatePendingUiRequests(sid, reason)
      },
      // 挂起 UI 请求 requestId 快照（fix-mobile-ask-user）：session.subscribe 回放的 extension.dialog
      // 帧过滤数据源（薄委托 getPendingRequests 非破坏性只读，同 getPendingUiRequests 形态）——
      // 作答只摘挂起表不发已作答帧，回放按挂起表判定 dialog 帧去留（单一事实源）。
      extensionPendingRequestIds: (sid: string) => {
        const ids = new Set<string>()
        for (const req of this.extensionTimeoutMgr.getPendingRequests(sid)) ids.add(req.requestId)
        return ids
      },
    })
    this.routableHandlers = assembleRoutableHandlers({
      messaging,
      optional,
      sessionService: this.sessionService,
      extensionService: this.extensionService,
      pluginService: this.pluginService,
      gitService: this.gitService,
      fileService: this.fileService,
      // 产物域（remote-host-parity E5）：ArtifactService 实例与 ws 连接标识分配器透传
      // assembleFeatureHandlers（ArtifactMessageHandler 装配依赖）。
      artifactService: this.artifactService,
      artifactConnectionId: (ws) => this.artifactConnectionIdOf(ws),
      messageBus: this.messageBus,
      extensionTimeoutMgr: this.extensionTimeoutMgr,
      clearExtensionTimeout: (requestId) => this.clearExtensionTimeout(requestId),
      takePendingUiRequest: (requestId) => this.takePendingUiRequest(requestId),
      publishUiRequestsResolved: (sessionId, requestIds, reason) => this.publishUiRequestsResolved(sessionId, requestIds, reason),
      nextPushId: () => this.broker.nextPushId(),
      broadcast: (msg) => this.broker.broadcast(msg),
      broadcastProviderList: () => this.broker.broadcastProviderList(),
    })
  }

  /**
   * ws → 稳定连接标识（remote-host-parity E4）：ArtifactMessageHandler 签发时绑定 +
   * onDisconnect 撤销时索引，两侧同 key。WeakMap get-or-create：首次见该 ws 分配序号 id。
   */
  private artifactConnectionIdOf(ws: WsType): string {
    let id = this.artifactConnectionIds.get(ws)
    if (id === undefined) {
      this.artifactConnectionSeq += 1
      id = `artifact-conn-${this.artifactConnectionSeq}`
      this.artifactConnectionIds.set(ws, id)
    }
    return id
  }

  /**
   * 组合根回填产物端点 handler（remote-host-parity E3）：ArtifactService 构造后调用
   *（sessionService 依赖在 RuntimeServer 构造期不可得，注入走 setter；server.start 前
   * 回填完成，无请求处理窗口）。透传 ConnectionManager.setArtifactHandler。
   */
  setArtifactHttpHandler(handler: ArtifactHttpHandler): void {
    this.conn.setArtifactHandler(handler)
  }

  /** SessionManagerHandler：agent-managed session 请求处理（select 通道 + SESSION_MANAGER_MARKER）。 */
  private assembleSessionManagerHandler(optional: RuntimeServerOptionalServices): void {
    const { delivery, workspace, claims, archive, messageManage } = optional
    // 不走 WS 路由表——由 EventInterpreter.onSessionManagerRequest fire-and-forget 调用。
    // sd-u5：delivery（send 排队投递 + create 直投）必注入——组合根装配 sessionId 单例注册表；
    // 缺省时现场构造无 settled 订阅的退化实例（内核自动退化为退避轮询，D8 兜底），仅兜测试装配遗漏。
    // PR #189 review（arch/data-gov）：退化构造必须留痕——静默构造第二个无 settled 订阅的
    // 注册表违反 sessionId 单例约束（design.md §3.4），组合根漏注入时靠本 warn 显形。
    if (!delivery) {
      console.warn('[server] degenerate delivery registry constructed — missing injection?')
    }
    this.sessionManagerHandler = new SessionManagerHandler({
      sessionService: this.sessionService,
      delivery:
        delivery ??
        createSessionDeliveryRegistry({
          getSession: (sid) => this.sessionService.getSession(sid),
          ensureActive: (sid) => this.sessionService.ensureActive(sid),
          subscribeAgentSettled: () => () => {},
          recordWorkspace: (cwd) => workspace?.record(cwd),
          // [A2 D-A2-2] 退化实例无 bus——skill 注入文本处理照常、notice 发布 no-op
          //（与组合根注入的正例形成显式降级，上方 warn 已留痕）。
          getMessageBus: () => null,
          outboxStore: createOutboxStore(),
        }),
      sendExtensionUiResponse: (sessionId, requestId, response, method) => {
        // requestId 只在发起方 pi 进程的 pending 表有效——按 sessionId 直发，
        // 不能遍历找「第一个可用 client」（多 active session 会错发 → 发起方 select 挂到超时）。
        // D7① boolean 传导：rpc-client 返回值透传（true = 已写入发起方 pi 进程 stdin，
        // 非 pi 侧消费确认；语义锚见 session-manager-handler WatchRespondFn JSDoc），
        return this.sessionService.getRpcClient(sessionId)?.sendExtensionUiResponse(requestId, response, method) ?? false
      },
      // [E 程序触发点 #9] agent-managed create 的摘要增量 upsert（publisher diff 无变化零帧；
      // 旧整表广播面已随 Phase 2 双壳消费就绪退役）。失败不阻断 create
      // 结果（推补充通道 best-effort，ADR-0097）。
      notifySessionChanged: (sessionId: string) => {
        try {
          this.summaryPublisher?.notifySessionChanged(sessionId, 'structural')
        } catch (e) {
          // best-effort：摘要广播是推补充通道（ADR-0097），失败仅留痕，不阻断 create 结果。
          console.warn('[session-manager] notifySessionChanged failed:', toErrorMessage(e))
        }
      },
      claims,
      readUndelivered: (parentSessionId, targetSessionId) =>
        countUndeliveredFromDeliveryLog(
          this.sessionService.getSummary(parentSessionId)?.sessionFile ??
            this.sessionService.getSession(parentSessionId)?.sessionFilePath,
          targetSessionId,
        ),
      // session-manager-archive-delete U3：归档服务透传（archive action 执行体；缺席 =
      // 停用象限报可操作错误，见 SessionManagerHandlerOptions.archiveService）
      archiveService: archive,
      // v13.1 E 档：message_manage 能力层透传（manage action 执行体；缺席 = 停用象限）
      messageManage,
    })
  }

  private assembleCanvasHandler(messaging: MessageHandlerContext): void {
    const repo = this.artifactRepository
    const publishArtifact = repo === undefined
      ? undefined
      : async (input: Parameters<CanvasExportPublisher>[0]): ReturnType<CanvasExportPublisher> => {
        const res = await repo.publishArtifact(input)
        return res.ok ? { ok: true, ref: res.ref } : { ok: false, error: res.error }
      }
    this.canvasHandler = assembleCanvas({
      messaging,
      sessionService: this.sessionService,
      broadcast: (msg) => this.broker.broadcast(msg),
      nextPushId: () => this.broker.nextPushId(),
      ...(publishArtifact !== undefined ? { publishArtifact } : {}),
    }).canvasHandler
  }

  // ── Build the central dispatch table (D1) ───────────────────────
  private buildRoutes(): Map<ClientMessageType, RouteHandler> {
    return buildServerRoutes({
      replyPong: (msg, ws) => this.broker.reply(ws, msg.id, 'pong', {}),
      sessionHandler: this.sessionHandler,
      canvasHandler: this.canvasHandler,
      routable: this.routableHandlers,
    })
  }

  /**
   * update 域 RPC 门面装配（统一升级域 l2-update-rpc）：4 条 update.* 路由进中央分发表
   * （handler.handles 展开 + 重复注册 fail-fast，与 buildServerRoutes 同语义）。
   *
   * orchestrator 不经 setServices optional 注入：update 域实例（bridge/state/orchestrator）
   * 在组合根 server.start() 之后的 update 域装配段才创建（B1 通道依赖 process IPC 就绪），
   * optional 注入通道时序不可达。handler 恒装配 + 后置绑定（对齐 subagentModelSwitchGateway
   * 先例：缺席时 case 内回 UPDATE_UNWIRED 可操作错误，不落 unknown_type）；启动窗口（listen
   * 后到组合根 attach 前）内 update.* 同样回 UPDATE_UNWIRED。
   */
  private assembleUpdateHandler(): void {
    const handler = new UpdateMessageHandler(this.createMessaging())
    for (const type of handler.handles) {
      if (this.routes.has(type)) {
        throw new Error(`[server] duplicate route registration: ${type} — handler handles lists must be disjoint`)
      }
      this.routes.set(type, (msg, ws) => handler.handleUpdateMessage(msg, ws))
    }
    this.updateHandler = handler
  }

  /**
   * update 域编排实例后置绑定（统一升级域 l2-update-rpc；组合根 update 域装配段调用）：
   * ① orchestrator 交给 handler（update.* 4 RPC 出口）；② 广播接线——state 域 progress/error
   * 事件订阅 → broker 全员广播（update.progress / update.error 帧，payload 无 sessionId，
   * 桌面 renderer 与移动端是直连 runtime 的平级 WS 客户端，双端同见）。progress 帧透传
   * state 事件实参（与 status 快照下载中阶段同源推进）；error 帧在 onError 边沿重读快照
   * （UpdateErrorSnapshot 需要完整快照形状），快照非 error 态不发帧（UI 跟随事实，不造错误帧）。
   */
  attachUpdateOrchestrator(facility: { orchestrator: UpdateOrchestratorApi; state: UpdateStateApi }): void {
    if (!this.updateHandler) {
      throw new Error('[server] update handler not assembled (setServices must run before attachUpdateOrchestrator)')
    }
    this.updateHandler.attachOrchestrator(facility.orchestrator, (payload) => {
      const msg: ServerMessage = { type: UPDATE_INSTALL_FRAME_TYPE, id: this.broker.nextPushId(), payload }
      this.broker.broadcast(msg)
    })
    facility.state.onProgress((frame) => {
      const msg: ServerMessage = { type: UPDATE_PROGRESS_FRAME_TYPE, id: this.broker.nextPushId(), payload: frame }
      this.broker.broadcast(msg)
    })
    facility.state.onError(() => {
      const snapshot = facility.orchestrator.getSnapshot()
      if (!isUpdateErrorSnapshot(snapshot)) return
      const msg: ServerMessage = { type: UPDATE_ERROR_FRAME_TYPE, id: this.broker.nextPushId(), payload: snapshot }
      this.broker.broadcast(msg)
    })
  }

  // ── IMessageBroker 委托（index.ts 把 server 当 broker 注入 PluginService/SessionService）──

  send(ws: WsType, msg: ServerMessage): void { this.broker.send(ws, msg) }
  broadcast(msg: ServerMessage): void { this.broker.broadcast(msg) }
  sendError(ws: WsType, code: string, message: string, id?: string, details?: ErrorDetails): void {
    this.broker.sendError(ws, code, message, id, details)
  }
  /** remote-config 域 1（provider 模型合并写盘）变化广播，组合根启动拉取消费。 */
  broadcastProviderList(): void { this.broker.broadcastProviderList() }
  /**
   * D8-2：暴露 broker 的 app.info 广播，供 index.ts 在 piVersion 探测完成后补发
   * （版本标签先显示应用版本，探测完成后自动更新）。
   */
  broadcastAppInfo(): void { this.broker.broadcastAppInfo() }
  /**
   * W2：暴露 broker 的 skill 缓存失效广播，供 index.ts 的 skillRegistry.onChange 回调调用
   * （skill 变动 → 广播 config.skillCacheInvalidated 让 landing composable 失效缓存重新拉取）。
   * partial 透传（RT-1#9 降级补发标注）。
   */
  broadcastSkillCacheInvalidated(scope: SkillCacheScope, cwd?: string, partial?: boolean): void { this.broker.broadcastSkillCacheInvalidated(scope, cwd, partial) }
  nextPushId(): string { return this.broker.nextPushId() }

  /**
   * 通用全局广播暴露（u5b 打回接线，mcp:testResult 首个消费方）：组合根把 PiMcpServers 的
   * onTestResult 回调接到本方法完成 probe 终态回填（`mcp.test` 异步句柄的完成侧通道）。
   * 仅承接 payload 无 sessionId 的纯全局帧（broker.broadcast 契约；带 sid 消息必须走
   * IMessageBus.publish，见 broker 侧误用哨兵）。
   */
  broadcastServerMessage(msg: ServerMessage): void { this.broker.broadcast(msg) }

  // ── Message routing ───────────────────────────────────────────

  private async handleMessage(msg: ClientMessage, ws: WsType): Promise<void> {
    // vid 兜底（shared vid 契约，防复发守卫）：renderer 侧 command 入口的 vid 门被绕过
    //（直连 ws send 等旁路）时，vid 以 payload.sessionId 形态到达 runtime，表现为模糊的
    // session_not_found / not active（与「会话真的已删除」不可区分，会被降级逻辑吞成噪音）。
    // 此处按 shared 谓词识别 vid，命中即返回专用错误码（与 renderer 门同 code，调用方可归因）。
    // runtime 不在此解析归属（解析职责在 renderer 门）——renderer 门正常时
    // 本分支不可达，触达 = 契约违规。
    const vid = (msg.payload as { sessionId?: unknown } | undefined)?.sessionId
    if (typeof vid === 'string' && isSubagentVirtualId(vid)) {
      // S-1 同款：error envelope 只达当前 ws（关闭/刷新即丢），runtime 日志是唯一持久取证侧
      console.warn(`[server] vid reached runtime unhandled: type=${msg.type} sessionId=${vid} — 检查 renderer 侧 vid 门（core command 入口 / shared VID_RESOLVABLE_RPC）`)
      this.broker.sendError(
        ws,
        VID_RPC_REJECTED_CODE,
        `RPC ${msg.type} 的虚拟会话 id（${vid}）未解析即到达 runtime——runtime 全部 RPC 零方法认 vid，检查 renderer 侧 vid 门（core command 入口 / shared vid-rpc-gate）`,
        msg.id,
        { sessionId: vid },
      )
      return
    }
    try {
      const route = this.routes.get(msg.type)
      if (route) {
        await route(msg, ws)
        return
      }
      // Settings 是兜底 handler：它内部 switch 命中返回 true，未命中返回 false（→ unknown_type）。
      if (!await this.settingsHandler.handleSettingsMessage(msg, ws)) {
        const rawMsg = msg as { type: string; payload?: { sessionId?: string } }
        this.broker.sendError(ws, 'unknown_type', `Unknown message type: ${rawMsg.type}`, msg.id, { sessionId: rawMsg.payload?.sessionId })
      }
    } catch (e) {
      // S-1（b22）：服务端留痕——error envelope 只达当前 ws（关闭/刷新即丢），runtime
      // 落盘日志是唯一持久取证侧；一行覆盖全部裸跑 handler 异常族（对照同文件
      // steer/follow_up 局部 console.error 先例）。
      console.error(`[server] handler error: type=${msg.type} id=${msg.id}:`, e)
      const message = toErrorMessage(e)
      // RT-1#3：payload 可能缺省/为原始值（畸形帧已过 JSON.parse 层）——`'sessionId' in msg.payload`
      // 在 undefined 上抛 TypeError，会替换掉原 handler 异常（catch 内二次抛）。可选链消除二次抛。
      const sessionId = (msg.payload as { sessionId?: string } | undefined)?.sessionId
      // L4 增强：error 自带 code（如 MODEL_NOT_CONFIGURED）时透传，前端据此差异化引导；否则回退 handler_error。
      const code = (e as Error & { code?: string }).code ?? 'handler_error'
      try {
        this.broker.sendError(ws, code, message, msg.id, sessionId ? { sessionId } : undefined)
      } catch (envelopeError) {
        // error envelope 发送自身失败（ws TOCTOU 已关闭等）：原 handler 异常不能随之丢失——
        // 以 cause 保留上抛（Error options cause，仓内既有范式），由 connection-manager 兜底
        // 漏斗打印 + 补发 sessionId 信封。
        throw new Error(
          `handler error envelope send failed (original: ${message}; envelope error: ${toErrorMessage(envelopeError)})`,
          { cause: e },
        )
      }
    }
  }

  // ── Extension UI request lifecycle delegation ─────────────────────
  //
  // [E 程序 N2] 挂起表四写口尾部挂摘要增量 upsert（pendingUiRequests 计数边沿——修后台
  // 会话权限待答不亮，G4）：registerRequest(0→1) / removeRequest(→0) / clearForSession(→0)
  // / invalidatePendingForSession(→0)。publisher 内建逐字段 diff：计数不变的边沿零帧；
  // per-notify 异常隔离在 publisher 内，不影响挂起表本体语义。publisher 未注入（测试装
  // 配）= no-op。

  registerExtensionTimeout(sessionId: string, requestId: string, method: string, payload: Record<string, unknown>): boolean {
    // MF-10 双向互斥：bridge busy（current / 待弹项 / 外部占位）→ 旧链 dialog 挂起，
    // 不广播不登记（防同 root 双框），返回 true 供 interpreter 跳过 adapter 帧。
    // 挂起项不进挂起单表——进了会被 pendingCountOf 挡住 bridge pump，而挂起项自身又
    // 在等 bridge 空闲，双方互等死锁；改在 server 内 root 级队列等待，onRootFree 边沿
    //（事件驱动，无 timer）后登记 + 补投帧。
    if (this.dialogQueue.busyOf(sessionId)) {
      this.deferLegacyDialog(sessionId, { requestId, method, payload })
      return true
    }
    this.doRegisterLegacyDialog(sessionId, requestId, method, payload)
    return false
  }

  /**
   * 旧链 dialog 登记 + 占位（互斥闸内的登记点；帧发布分两路：正常路径帧由 event-adapter
   * 的 dialogRequestEvents ② 发（本函数不 publish）；挂起补投路径帧由本函数 publish）。
   */
  private doRegisterLegacyDialog(sessionId: string, requestId: string, method: string, payload: Record<string, unknown>, options?: { publish?: boolean }): void {
    // 原子占位先于登记：bridge pump 的 current 判定含外部占位，占位后 bridge 不会在旧链
    // 展示期 pop 新项（对称不变量：同一 root 的已展示集合大小 ≤ 1，不分来源）。
    const release = this.dialogQueue.occupyExternal(sessionId, requestId)
    this.legacyDialogReleases.set(requestId, release)
    let ids = this.legacyDialogReleasesBySession.get(sessionId)
    if (ids === undefined) {
      ids = new Set()
      this.legacyDialogReleasesBySession.set(sessionId, ids)
    }
    ids.add(requestId)
    // 挂起单表登记（D-B2-2：session 跟踪 + pending 缓存合一 entry，一次登记）：
    // 交互式 UI 请求无超时（2026-07-16 取消），block 等待用户决策，session 结束由
    // clearExtensionTimeoutsForSession 统一清理；缓存的 pending 请求在 session 重新
    // 激活时推送
    this.extensionTimeoutMgr.registerRequest(sessionId, requestId, method, payload)
    this.summaryPublisher?.notifySessionChanged(sessionId, 'pending-ui')
    if (options?.publish === true && this.messageBus) {
      this.messageBus.publish(sessionId, {
        type: 'extension.dialog' as ServerMessageType,
        id: this.broker.nextPushId(),
        payload: payload as never,
      })
    }
  }

  /** 旧链 dialog 挂起登记（bridge busy 期间；onRootFree 边沿驱动补投）。 */
  private deferLegacyDialog(
    sessionId: string,
    entry: { requestId: string; method: string; payload: Record<string, unknown> },
  ): void {
    let queue = this.deferredLegacyDialogs.get(sessionId)
    if (queue === undefined) {
      queue = []
      this.deferredLegacyDialogs.set(sessionId, queue)
    }
    queue.push(entry)
    if (!this.offRootFreeHandlers.has(sessionId)) {
      const off = this.dialogQueue.onRootFree(sessionId, () => this.flushDeferredLegacyDialogs(sessionId))
      this.offRootFreeHandlers.set(sessionId, off)
    }
  }

  /** root 空闲边沿：逐条补投挂起旧链 dialog（每条补投即重新占位；余项由摘除边沿驱动）。 */
  private flushDeferredLegacyDialogs(sessionId: string): void {
    const queue = this.deferredLegacyDialogs.get(sessionId)
    if (queue === undefined || queue.length === 0) return
    const entry = queue.shift()
    if (entry === undefined) return
    if (queue.length === 0) this.deferredLegacyDialogs.delete(sessionId)
    // 补投 = 登记 + 占位 + 帧发布（正常路径的 adapter 帧已跳过，见 registerExtensionTimeout 返回值）。
    this.doRegisterLegacyDialog(sessionId, entry.requestId, entry.method, entry.payload, { publish: true })
    if (queue.length === 0) {
      this.offRootFreeHandlers.get(sessionId)?.()
      this.offRootFreeHandlers.delete(sessionId)
    }
  }

  /** 摘除口的占位释放（幂等；未知 requestId no-op——bridge 登记无占位）。 */
  private releaseLegacyDialogHold(sessionId: string | undefined, requestId: string): void {
    const release = this.legacyDialogReleases.get(requestId)
    if (release === undefined) return
    this.legacyDialogReleases.delete(requestId)
    release()
    if (sessionId !== undefined) {
      this.legacyDialogReleasesBySession.get(sessionId)?.delete(requestId)
    }
  }

  /** 摘除命中与否（挂起表 miss = false）——respond 路径据此判「未知/已终结 requestId」。 */
  clearExtensionTimeout(requestId: string): boolean {
    const removed = this.extensionTimeoutMgr.removeRequest(requestId)
    // N2 respond 口：摘除命中才发（miss = 幂等重复应答，计数未变）。
    if (removed !== undefined) {
      this.releaseLegacyDialogHold(removed.sessionId, requestId)
      this.summaryPublisher?.notifySessionChanged(removed.sessionId, 'pending-ui')
    }
    return removed !== undefined
  }

  /**
   * 摘除挂起请求并取回完整 entry（C1 对话框域）：respond 路径据 respond 钩子分流回投
   * 通道（钩子在 = bridge 登记回填，无钩子 = stdin 通道 sendExtensionUiResponse）。
   * miss = undefined（handler 据此回 unknownRequest 错）。
   */
  takePendingUiRequest(requestId: string): PendingUIRequest | undefined {
    const removed = this.extensionTimeoutMgr.removeRequest(requestId)
    if (removed !== undefined) {
      this.releaseLegacyDialogHold(removed.sessionId, requestId)
      this.summaryPublisher?.notifySessionChanged(removed.sessionId, 'pending-ui')
    }
    return removed
  }

  /**
   * 按 requestId 取消 bridge dialog（MF-5：队列 current 取消 / 断连收尸的统一结算口）：
   * 摘挂起单表 → respond(null)（bridge call 取消语义回填）→ 失效帧（两壳同步收起）→
   * 摘要计数同步。miss（已应答/已终结）= false 幂等。
   */
  cancelBridgeDialogById(requestId: string): boolean {
    const removed = this.extensionTimeoutMgr.removeRequest(requestId)
    this.bridgeDialogOrigins.delete(requestId)
    if (removed === undefined) return false
    if (typeof removed.respond === 'function') removed.respond(null)
    this.publishUiRequestsResolved(removed.sessionId, [requestId], PENDING_UI_TERMINATION_REASONS.turnAborted)
    this.summaryPublisher?.notifySessionChanged(removed.sessionId, 'pending-ui')
    return true
  }

  /**
   * 按来源批量取消 bridge dialog（MF-5 断连收尸）：连接断开/撤销时收尸该来源的全部
   * 挂起 bridge dialog（current/queued 均由队列与挂起表联动结算），并推进队列。
   */
  cancelBridgeDialogsByOrigin(origin: string): number {
    const ids = [...this.bridgeDialogOrigins.entries()].filter(([, o]) => o === origin).map(([id]) => id)
    // 顺序契约：先经队列 cancelItem（current 项走 onCurrentCancelled → settle reject——
    // 队列 promise 以 cancelled 结算），再对剩余挂起表项补 respond(null)。若先 respond
    // 会把 present() 的 promise resolve(null)（成功形态）抢在 reject 之前——调用方收到
    // 「取消被当成功」的错误终态。
    this.dialogQueue.cancelByOrigin(origin)
    let cancelled = 0
    for (const id of ids) {
      if (this.cancelBridgeDialogById(id)) cancelled += 1
    }
    return cancelled
  }

  /**
   * Host Bridge dialog 请求登记 + dialog 帧广播（C1 对话框域）：与 marker 通道同一挂起
   * 单表（不形成第二套 pending 表）；respond 钩子由 bridge 侧封装传入（作答/终结均经
   * 钩子回填 bridge call）。登记后广播 extension.dialog 帧（前端渲染对话框/审批条/表单，
   * payload = 变体键 + 方法参数，形状契约见 shared protocol extension.dialog）。
   */
  registerBridgeDialog(
    sessionId: string,
    requestId: string,
    method: string,
    payload: Record<string, unknown>,
    respond: (value: unknown) => void,
    origin?: string,
  ): void {
    this.extensionTimeoutMgr.registerRequest(sessionId, requestId, method, payload, respond)
    if (origin !== undefined) this.bridgeDialogOrigins.set(requestId, origin)
    this.summaryPublisher?.notifySessionChanged(sessionId, 'pending-ui')
    if (this.messageBus) {
      this.messageBus.publish(sessionId, {
        type: 'extension.dialog' as ServerMessageType,
        id: this.broker.nextPushId(),
        payload: payload as never,
      })
    }
  }

  clearExtensionTimeoutsForSession(sessionId: string): void {
    this.extensionTimeoutMgr.clearForSession(sessionId)
    this.releaseLegacyDialogHoldsForSession(sessionId)
    this.dropDeferredLegacyDialogs(sessionId)
    this.summaryPublisher?.notifySessionChanged(sessionId, 'pending-ui')
  }

  /** session 级占位批量释放（clearForSession 不返回清单，按 server 侧索引释放）。 */
  private releaseLegacyDialogHoldsForSession(sessionId: string): void {
    const ids = this.legacyDialogReleasesBySession.get(sessionId)
    if (ids === undefined) return
    for (const id of [...ids]) {
      const release = this.legacyDialogReleases.get(id)
      this.legacyDialogReleases.delete(id)
      release?.()
    }
    this.legacyDialogReleasesBySession.delete(sessionId)
  }

  /**
   * 挂起中的旧链 dialog 随 session 终结丢弃（从未广播无帧可发；pi 侧 promise 已随
   * turn/session 事实收敛）。
   */
  private dropDeferredLegacyDialogs(sessionId: string): void {
    this.deferredLegacyDialogs.delete(sessionId)
    this.offRootFreeHandlers.get(sessionId)?.()
    this.offRootFreeHandlers.delete(sessionId)
  }

  /**
   * 挂起 UI 请求终结帧的单一发布出口（只发帧，不回投 pi、不动挂起表）。
   *
   * 两类调用方：
   * - invalidatePendingUiRequests：非 respond 终结（abort turn / 退出 plan / session 销毁），
   *   reason 携带终结原因；
   * - handleExtensionUiResponse：respond 终结（挂起表摘除即发）——reason='responded'（答案
   *   送达 pi）或 'respond-undelivered'（无活跃 client / sendRaw 失败，请求同样已终结）。
   *   桌面 renderer 与移动端 mobile-renderer 是直连 runtime WS 的平级独立客户端，应答方的
   *   「已作答」只在本地分区摘除，另一侧壳收不到任何帧、表单悬挂（双侧表单不同步根修）。
   *   终结帧让另一侧按同一失效链摘除本地表单（单数据源 = 挂起表，表摘除即广播）。
   *
   * 帧型复用 extension:requestsInvalidated（reason 区分终结原因，值域 = shared
   * PENDING_UI_TERMINATION_REASONS 封闭词表）：core bridge 解析器把 reason 透传为 string
   * （防御式解析，畸形帧归一），两壳订阅只按 requestIds 摘除、对 reason 无分支差异，
   * 不新增第二帧类型。走 messageBus.publish（wave:perf-w09 纪律：payload 带 sessionId 的
   * session 级 push 型消息必须入 ring 占 seq——断连重连可回放；session-message-handler
   * subscribedWindow 的回放过滤器按挂起表剔除已终结 dialog 请求帧，responded 终结帧回放
   * 安全：帧到达时 requestId 已摘出挂起表，历史 dialog 帧不会再重放成活卡片）。两壳
   * removeRequest 幂等，应答方自收本帧（removed=0）为 no-op。
   */
  publishUiRequestsResolved(sessionId: string, requestIds: readonly string[], reason: PendingUiTerminationReason): void {
    if (this.messageBus) {
      this.messageBus.publish(sessionId, {
        type: EXTENSION_EVENTS.REQUESTS_INVALIDATED as ServerMessageType,
        id: this.broker.nextPushId(),
        payload: { sessionId, requestIds: [...requestIds], reason },
      })
    } else {
      // MF-1-8：bus 缺失 = 终结帧静默丢失，与「一次性失效信号、需可靠送达」矛盾且不可
      // 诊断——warn-once 显形（RT-4#9 同款纪律）。组合根 index.ts 恒注入 bus，本分支实际
      // 不可达，触达即装配顺序回归性破坏；按 sessionId 去重，波及面可归因（两壳侧挂起
      // 审批条/表单将残留）。
      warnOnce(
        `ui-requests-resolved:${sessionId}`,
        `[server] extension:requestsInvalidated not delivered: sessionId=${sessionId} requestIds=${requestIds.length} reason=${reason} — message bus not wired, frame dropped (expected always-injected by composition root; investigate wiring order)`,
      )
    }
  }

  /**
   * 摘除 session 的全部挂起 UI 请求并推送失效帧（P2-2 失效链单一入口；终结帧发布归
   * publishUiRequestsResolved 单一出口）。
   *
   * 非 respond 方式终结挂起（abort turn / 退出 plan / session 销毁）时调用：
   * 摘除 runtime pending 缓存 + 向发起方 pi 回投 cancelled 应答（deliverCancellationToHostPi，
   * settle pi promise → 宿主 L2 队列 head 释放）+ 发布 extension:requestsInvalidated
   * （两壳移除本屏对应审批条/表单）。返回被摘清单（空清单两者均不发——常态 abort 无挂起）。
   */
  invalidatePendingUiRequests(sessionId: string, reason: PendingUiTerminationReason): PendingUIRequestResolved[] {
    // MF-10：会话级失效时丢弃互斥挂起的旧链 dialog（deferred 补投语义只服务于
    // 「等待展示」，root 被终结 = 挂起项作废，失效后不再补投弹框）。
    this.deferredLegacyDialogs.delete(sessionId)
    this.offRootFreeHandlers.get(sessionId)?.()
    this.offRootFreeHandlers.delete(sessionId)
    const invalidated = this.extensionTimeoutMgr.invalidatePendingForSession(sessionId)
    if (invalidated.length > 0) {
      // 旧链占位释放（MF-10 双向互斥）：挂起表摘除即旧链展示终结，root 让位给 bridge 队列。
      this.releaseLegacyDialogHoldsForSession(sessionId)
      // 失效信令闭环（askuser-float 根治）：非 respond 终结时向发起方 pi 回投 cancelled
      // 应答，settle pi 侧 dialog promise。细节见 deliverCancellationToHostPi。
      this.deliverCancellationToHostPi(sessionId, invalidated, reason)
      // 终结帧发布走单一出口（respond 路径同款 ring/seq 语义，见 publishUiRequestsResolved）。
      this.publishUiRequestsResolved(sessionId, invalidated.map((r) => r.requestId), reason)
    }
    // [E 程序 N2 第四口] 失效边沿的摘要增量 upsert（挂起表已清 → 计数回落 0；空清单
    // 不发——publisher diff 也恒空，显式跳过省一次 build）。
    if (invalidated.length > 0) {
      this.summaryPublisher?.notifySessionChanged(sessionId, 'pending-ui')
    }
    return invalidated
  }

  /**
   * 失效信令闭环：向发起方 pi 逐条回投 cancelled 应答，settle pi 侧 dialog promise。
   *
   * 根因（askuser-float 诊断环 3）：pi rpc-mode 的 dialog promise（createDialogPromise）
   * 只有三个 settle 通道——stdin 应答 / opts.signal abort / opts.timeout。扩展侧 ask-user
   * 与 ui_form 转发都不传 signal/timeout，turn abort 也不清 pi 的 pendingExtensionRequests，
   * 因此「摘 runtime pending 表 + 广播 renderer」之后 pi 侧 promise 永挂。宿主 pi 内
   * subagent-core L2 DialogGlobalQueue 的 head 正由该 promise 驱动（channel handler /
   * defaultDialogForward await 它），promise 永挂 = L2 head 僵尸 = 后续全部 subagent
   * dialog 排队不转发（帧不产生，弹框不出现）。
   *
   * 语义：sendExtensionUiResponse(requestId, null, method) → wire
   * {type:'extension_ui_response', id, cancelled:true} → pi select/confirm/input/editor
   * promise 以取消缺省值 resolve → 调用链自然释放（channel handler 折 {cancelled:true}
   * → L2 settleItem → 队列推进）。事件驱动零时间机制（ADR-0190 红线内）。
   *
   * 幂等：用户并发应答先到时 pi 已摘 entry，cancel 帧落在未知 id 被 pi 静默忽略。
   * pi 进程不在（client 缺席）→ 静默跳过（进程死亡已终结其全部 promise，非错误形态）；
   * client 在场但 stdin 写失败 → 单行 warn 留痕（pi 垂死形态，promises 已随进程退出收敛）。
   */
  private deliverCancellationToHostPi(sessionId: string, invalidated: PendingUIRequestResolved[], reason: PendingUiTerminationReason): void {
    const client = this.sessionService.getRpcClient(sessionId)
    let undelivered = 0
    for (const req of invalidated) {
      // C1 对话框域回投分流：respond 钩子在 = bridge 登记的 dialog（作答/终结均经钩子
      // 回填 bridge call result，value=null = 取消缺省语义，pi 侧工具按取消处理）；
      // 无钩子 = stdin 通道请求，走既有 sendExtensionUiResponse。
      if (typeof req.respond === 'function') {
        req.respond(null)
        continue
      }
      // client 缺席 = 进程已死（promise 已随进程终结），非错误形态：静默跳过不 warn
      //（原契约不变；bridge 钩子回填不依赖 client 在场）。
      if (!client) continue
      if (!client.sendExtensionUiResponse(req.requestId, null, req.method)) undelivered++
    }
    if (undelivered > 0) {
      console.warn(
        `[server] invalidation cancel response partially undelivered: sessionId=${sessionId} reason=${reason} total=${invalidated.length} undelivered=${undelivered} (pi process gone or stdin write failed — promises already settled by process exit)`,
      )
    }
  }

  /**
   * 只读拉取该 session 的挂起 UI 请求快照（reaper-only，v6 第四案挂起表单豁免）。
   *
   * 与上方三个写口同族的薄委托（不暴露 manager 本体，不提供任何变更能力）；内部调
   * ExtensionTimeoutManager.getPendingRequests——该方法本就是非破坏性只读快照
   * （不消费/不移除），故 reaper 判定不会影响 pending 生命周期，也不影响 busy 预检。
   * scope = 全扩展（confirm/select/input/editor 全在内，不按扩展过滤）。
   */
  getPendingUiRequests(sessionId: string): PendingUIRequest[] {
    return this.extensionTimeoutMgr.getPendingRequests(sessionId)
  }

  /**
  /**
   * session-manager 请求处理入口。由 EventInterpreter.onSessionManagerRequest fire-and-forget 调用。
   * 委托给 SessionManagerHandler.handle() 异步处理。
   */
  handleSessionManagerRequest(requestId: string, sessionId: string, action: SessionManagerAction | '__malformed__', params: Record<string, unknown>): void {
    this.sessionManagerHandler.handle(requestId, sessionId, action, params)
      .catch((e) => {
        console.error('[server] session-manager request failed:', toErrorMessage(e))
      })
  }

  handleCanvasRequest(requestId: string, sessionId: string, action: CanvasMarkerAction | '__malformed__', params: Record<string, unknown>): void {
    this.canvasHandler.handle(requestId, sessionId, action, params)
  }

  /**
   * Host Bridge 方法登记（C1 分域迁移）：把 transport 层 handler 接到 runtime 的
   * MethodRouter（组合根在 setServices 之后调用；返回整批反登记函数）。
   */
  registerHostBridgeMethods(registrar: HostBridgeMethodRegistrar): () => void {
    return registerTransportHostBridgeMethods(registrar, {
      ...(this.routableHandlers?.artifactFeatureHandler !== undefined
        ? { artifactFeatureHandler: this.routableHandlers.artifactFeatureHandler }
        : {}),
      ...(this.canvasHandler !== undefined ? { canvasHandler: this.canvasHandler } : {}),
      ...(this.sessionManagerHandler !== undefined ? { sessionManagerHandler: this.sessionManagerHandler } : {}),
      registerBridgeDialog: (sessionId, requestId, method, payload, respond, origin) =>
        this.registerBridgeDialog(sessionId, requestId, method, payload, respond, origin),
      dialogQueue: this.dialogQueue,
      cancelBridgeDialog: (requestId) => this.cancelBridgeDialogById(requestId),
    })
  }

  /** artifact marker 请求处理入口（由 EventAdapter 旁路 fire-and-forget 调）。 */
  handleArtifactMarkerRequest(requestId: string, sessionId: string, action: string, params: Record<string, unknown>): void {
    const handler = this.routableHandlers?.artifactFeatureHandler
    if (!handler) return
    void handler.handleMarker(requestId, sessionId, action as never, params).catch((e) => {
      console.error('[server] artifact marker request failed:', toErrorMessage(e))
    })
  }

  // ── Lifecycle ──────────────────────────────────────────────────

  /**
   * 实际监听端口（start() 后有效；listen(0) 时由内核分配，address() 是唯一真值）。
   * 尚未 listen 时回退构造传入的端口。
   */
  get listeningPort(): number {
    return this.conn.listeningPort
  }

  start(): Promise<void> {
    // host 参数化（remote-access D1）：undefined 时 ConnectionManager 默认 127.0.0.1。
    return this.conn.start(this.listenHost)
  }

  async stop(): Promise<void> {
    // A9（b26-F1）：三段清理逐段隔离——单段失败不跳过其余段（pluginService.shutdown 抛错
    // 不得跳过 pi 进程收割与 WS 优雅关闭），逐段留痕后聚合上抛（组合根 shutdown 大 catch
    // 接住，后续 closeCrashLog/closeLogger 收尾链照走）。
    const failures: unknown[] = []
    if (this.pluginService) {
      try {
        await this.pluginService.shutdown()
      } catch (e) {
        failures.push(e)
        console.error('[server] stop: pluginService.shutdown failed:', e)
      }
    }
    try {
      await this.sessionService.destroyAll()
    } catch (e) {
      failures.push(e)
      console.error('[server] stop: sessionService.destroyAll failed:', e)
    }
    try {
      await this.conn.stop()
    } catch (e) {
      failures.push(e)
      console.error('[server] stop: conn.stop failed:', e)
    }
    if (failures.length > 0) {
      throw new Error(
        `[server] stop completed with ${failures.length} failure(s): ${failures.map((f) => toErrorMessage(f)).join('; ')}`,
        { cause: failures[0] },
      )
    }
  }
}
