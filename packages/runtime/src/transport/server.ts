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
import type { ClientMessage, ClientMessageType, ServerMessage, ServerMessageType, SkillCacheScope } from '@taiji/shared'
import { EXTENSION_EVENTS, OUTBOUND_FRAME_WARN_BYTES, OUTBOUND_FRAME_TRUNCATE_BYTES, isSubagentVirtualId, isAgentCallVirtualId, VID_RPC_REJECTED_CODE } from '@taiji/shared'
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
import type { SessionDeliveryRegistry } from '../services/session/session-delivery-registry.js'
import type { MessageManageService } from '../services/session/message-manage-service.js'
// notify-once U3：通知债权状态机（组合根 index.ts 构造，经 optional 注入 SessionManagerHandler）
import type { ClaimLedger } from '../services/session/notify-claims.js'
import { ExtensionTimeoutManager } from '../services/extension-timeout-manager.js'
import type { PendingUIRequest, PendingUIRequestResolved } from '../services/extension-timeout-manager.js'
import { ConnectionManager, type ConnectionManagerOptions } from './connection-manager.js'
import { ServerMessageBroker } from './message-broker.js'
import { SettingsMessageHandler } from './settings-message-handler.js'
import { SessionMessageHandler } from './session-message-handler.js'
import { ExtensionMessageHandler } from './extension-message-handler.js'
import { PluginMessageHandler } from './plugin-message-handler.js'
import { GitMessageHandler } from './git-message-handler.js'
import { FileMessageHandler } from './file-message-handler.js'
import { WorkspaceMessageHandler } from './workspace-message-handler.js'
import { ProjectMessageHandler } from './project-message-handler.js'
import { WorktreeMessageHandler } from './worktree-message-handler.js'
import { TerminalMessageHandler } from './terminal-message-handler.js'
import { QuotaMessageHandler } from './quota-message-handler.js'
import { TtsMessageHandler } from './tts-message-handler.js'
import { UsageMessageHandler } from './usage-message-handler.js'
import { PresetMessageHandler } from './preset-message-handler.js'
import { SessionManagerHandler } from './session-manager-handler.js'
// problem-solve-canvas U3：canvas 装配（CanvasService 构造封装在 canvas-assembly.ts）
import { assembleCanvas } from './canvas-assembly.js'
import type { CanvasMessageHandler } from './canvas-message-handler.js'
import { BtwMessageHandler } from './btw-message-handler.js'
import { SubagentMessageHandler } from './subagent-message-handler.js'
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
// AggregationQuotaRefresher（provider-aggregation D3/U4，M2）：额度供给编排实例。
// type-only：实例由组合根构造（deps 注入 quotaService/configService/sessionService），
// 经 setServices optional 注入两处 ctx 钩子触发点（①routes 保存/删除 ②绑定路由）。
import type { AggregationQuotaRefresher } from '../services/aggregation-quota-refresher.js'
import type { TtsService } from '../services/tts-service.js'
import type { IProviderCredentialResolver } from '../services/ports/provider-credential-resolver.js'
import type { IModelConnectionTester } from '../services/ports/model-connection-tester.js'
import type { McpServersService } from '../services/mcp-servers-service.js'
import { UsageStatsService } from '../services/usage/usage-stats-service.js'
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
  private settingsHandler!: SettingsMessageHandler
  private sessionHandler!: SessionMessageHandler
  private extensionHandler!: ExtensionMessageHandler
  private pluginMessageHandler!: PluginMessageHandler
  private gitMessageHandler?: GitMessageHandler
  private fileMessageHandler?: FileMessageHandler
  private workspaceMessageHandler!: WorkspaceMessageHandler
  private projectMessageHandler!: ProjectMessageHandler
  private worktreeMessageHandler?: WorktreeMessageHandler
  private terminalMessageHandler?: TerminalMessageHandler
  private quotaMessageHandler!: QuotaMessageHandler
  /** tts 四 RPC handler（ai-voice-tts）：optional.tts 注入时装配（可选批次，btw 同款缺省语义）。 */
  private ttsMessageHandler?: TtsMessageHandler
  private usageMessageHandler!: UsageMessageHandler
  private presetMessageHandler!: PresetMessageHandler
  private sessionManagerHandler!: SessionManagerHandler
  /** problem-solve-canvas U3：canvas transport handler（CanvasService 由 canvas-assembly 构造并被 handler 持有）。 */
  private canvasHandler!: CanvasMessageHandler
  /** btw 两帧 handler（btw-question M2-b；W4b 线枚举帧退役）：optional.btw 注入时装配（可选批次）。 */
  private btwMessageHandler?: BtwMessageHandler

  /** subagent 域 handler（subagent.setModel；gateway 未注入时 case 内回 unwired 错误，恒装配）。 */
  private subagentMessageHandler!: SubagentMessageHandler

  /**
   * D1: 中央分发表。此前是 55 行 switch，每个 case 纯转发、零逻辑。
   * 改成 Map<ClientMessageType, (msg,ws)=>Promise<unknown>> 后：
   * - 加新消息类型只改一个 handler 的 handles 清单，不碰路由（开闭原则）。
   * - ping/file.read 走内联（无对应 handler），settings 走兜底（return false 表示未认领）。
   * 注意：handler 内部的 switch 保留——它们提供编译期类型收窄 + 含真实领域逻辑。
   */
  private routes!: Map<ClientMessageType, (msg: ClientMessage, ws: WsType) => Promise<unknown> | unknown>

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
      onDisconnect: (ws) => this.messageBus?.unsubscribeAll(ws as unknown as import('../services/message-bus/types.js').BusClient),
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
  }

  /** 阶段 1：核心 service 字段装配（含 D6a onSessionDestroyed 汇聚清理注册）。 */
  private assignServices(session: ISessionService, config: IConfigService, model: IModelService, optional: RuntimeServerOptionalServices): void {
    // genStats（composer-gen-stats D4）：恢复路径 RPC 路由依赖（sessionHandler ctx 读
    // this.genStatsService）；其余可选服务由 assembleOptionalHandlers 按域自行解构。
    const { extension, plugin, git, file, skillRegistry, handoff, importService, genStats, zcodeProviderMirrorSync, archive } = optional
    this.zcodeProviderMirrorSync = zcodeProviderMirrorSync
    this.gitService = git
    this.fileService = file
    this.handoffService = handoff
    this.genStatsService = genStats
    this.archiveService = archive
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
      this.invalidatePendingUiRequests(summary.id, 'session-destroyed')
      this.clearExtensionTimeoutsForSession(summary.id)
      // delivery 域（u3a）：解绑该 session 的 session.delivery onChange 订阅（per-session 资源
      // 生命周期）；内核条目本身由组合根的 registry.dispose 清理（同一销毁汇聚点，各自一类资源）。
      this.sessionHandler?.releaseDeliveryTopic(summary.id)
    })
    // P2-2 失效链（MF-1-7 abortPlan 编排下沉）：session.abortPlan prompt 成功后经回调
    // 上抛至此——失效链消费保持 server.ts 单一出口（与 session-destroyed 同点注册）。
    this.sessionService.setOnPlanAborted((sessionId) => {
      this.invalidatePendingUiRequests(sessionId, 'plan-aborted')
    })
    this.configService = config
    this.modelService = model
    this.skillRegistry = skillRegistry
    this.importService = importService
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
    this.assembleOptionalHandlers(messaging, optional)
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
      // wave:runtime-wiring：注入 MessageBus 供 session.subscribe/unsubscribe RPC 用。
      messageBus: this.messageBus,
      nextPushId: () => this.broker.nextPushId(),
      broadcastSessionList: () => this.broker.broadcastSessionList(),
      broadcast: (msg) => this.broker.broadcast(msg),
      invalidatePendingUiRequests: (sid: string, reason: string) => {
        this.invalidatePendingUiRequests(sid, reason)
      },
    })
    this.extensionHandler = new ExtensionMessageHandler({
      ...messaging,
      sessionService: this.sessionService,
      extensionService: this.extensionService,
      extensionTimeoutMgr: this.extensionTimeoutMgr,
    })
    this.pluginMessageHandler = new PluginMessageHandler({
      ...messaging,
      pluginService: this.pluginService ?? null,
    })
    // subagent.setModel（subagent-model-switch §7.1 入口层）：gateway 未注入时恒装配
    // ——case 内回 subagent_model_switch_unwired 可操作错误（错误指向 U2/U5 接线，
    // 不落 unknown_type 的路由失败语义；mock 注入验收见 transport __tests__）。
    this.subagentMessageHandler = new SubagentMessageHandler({
      ...messaging,
      modelSwitchGateway: optional.subagentModelSwitchGateway,
    })
  }

  /**
   * 可选 handler 批：git / file / workspace / project / worktree / terminal / quota /
   * usage / preset——按对应 service 是否注入条件装配，检查条件与原实现一致。
   */
  private assembleOptionalHandlers(messaging: MessageHandlerContext, optional: RuntimeServerOptionalServices): void {
    const { workspace, project, worktree, terminal, quota, preset, btw, tts } = optional
    if (this.gitService) {
      this.gitMessageHandler = new GitMessageHandler({
        ...messaging,
        sessionService: this.sessionService,
        gitService: this.gitService,
        broadcastChangeSetInvalidated: (sessionId, reason) => {
          // wave:perf-w09（R-08 审计发现的清单外 session 级 push 型消息）：原走
          // broker.broadcast 盲广播，收尾为 bus.publish 定向发布（message.changeSetInvalidated
          // 归 stream 类：分配 seq + 入 ring，已订阅该 sid 的连接照常收到，未订阅连接不再被打扰）。
          this.messageBus?.publish(sessionId, {
            type: 'message.changeSetInvalidated',
            id: this.broker.nextPushId(),
            payload: { sessionId, reason },
          })
        },
      })
    }
    if (this.fileService) {
      this.fileMessageHandler = new FileMessageHandler({
        ...messaging,
        fileService: this.fileService,
      })
    }
    if (workspace) {
      this.workspaceMessageHandler = new WorkspaceMessageHandler({
        ...messaging,
        workspaceService: workspace,
        // 打开仓库预热（workspace.record → prefetch 默认远端）：worktree 未注入时跳过，
        // record 主流程不受影响（对齐 worktree/git handler 的可选注入防御形态）
        worktreeService: worktree ?? null,
      })
    }
    if (project) {
      this.projectMessageHandler = new ProjectMessageHandler({
        ...messaging,
        projectStore: project,
        // 命令执行成功后的 project.changed 失效信号广播（connection-datasync-ssot §6.6，
        // broadcastProviderList 同款注入形态）：空负载失效信号——不带状态数据也不带
        // revision（交错判据走命令回执的 revision，M1-1/M1-3 裁决）。
        broadcastProjectChanged: () => {
          this.broker.broadcast({
            type: 'project.changed',
            id: this.broker.nextPushId(),
            payload: {},
          })
        },
      })
    }
    if (worktree) {
      this.worktreeMessageHandler = new WorktreeMessageHandler({
        ...messaging,
        worktreeService: worktree,
        // perf 03 §5 worktree 检查点闭环（2026-08-17）：worktree.create 成功后按 cwd 失效
        // git 状态缓存。与 GitMessageHandler 共享同一 gitService 实例（组合根注入）；
        // git 未注入时为 null，handler 跳过失效（防御，成功 reply 不受影响）。
        gitService: this.gitService ?? null,
      })
    }
    if (terminal) {
      this.terminalMessageHandler = new TerminalMessageHandler({
        ...messaging,
        terminalService: terminal,
      })
    }
    if (quota) {
      this.quotaMessageHandler = new QuotaMessageHandler({
        ...messaging,
        quotaService: quota,
        // quota.configure 成功后广播 provider 列表（renderer providers 快照即时刷新）
        broadcastProviderList: () => this.broker.broadcastProviderList(),
      })
    }
    if (tts) {
      this.ttsMessageHandler = new TtsMessageHandler({
        ...messaging,
        ttsService: tts,
      })
    }
    // UsageStatsService 构造参数有默认值 getSessionsDir()，无需外部注入
    this.usageMessageHandler = new UsageMessageHandler({
      ...messaging,
      usageStatsService: new UsageStatsService(),
    })
    if (preset) {
      this.presetMessageHandler = new PresetMessageHandler({
        ...messaging,
        presetService: preset,
      })
    }
    if (btw) {
      this.btwMessageHandler = new BtwMessageHandler({
        ...messaging,
        btwService: btw.service,
        resolveMain: btw.resolveMain,
      })
    }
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
        }),
      sendExtensionUiResponse: (sessionId, requestId, response, method) => {
        // requestId 只在发起方 pi 进程的 pending 表有效——按 sessionId 直发，
        // 不能遍历找「第一个可用 client」（多 active session 会错发 → 发起方 select 挂到超时）。
        // D7① boolean 传导：rpc-client 返回值透传（true = 已写入发起方 pi 进程 stdin，
        // 非 pi 侧消费确认；语义锚见 session-manager-handler WatchRespondFn JSDoc），
        // `?.` 缺失分支（client 不在）显式归 false 计入 respond 失败（watch 回执 → orphaned）。
        return this.sessionService.getRpcClient(sessionId)?.sendExtensionUiResponse(requestId, response, method) ?? false
      },
      broadcastSessionList: () => {
        this.broker.broadcastSessionList()
      },
      // notify-once U3：债权状态机透传（缺席 = 停用象限，见 SessionManagerHandlerOptions.claims）
      claims,
      // session-manager-archive-delete U3：归档服务透传（archive action 执行体；缺席 =
      // 停用象限报可操作错误，见 SessionManagerHandlerOptions.archiveService）
      archiveService: archive,
      // v13.1 E 档：message_manage 能力层透传（manage action 执行体；缺席 = 停用象限）
      messageManage,
    })
  }

  private assembleCanvasHandler(messaging: MessageHandlerContext): void {
    this.canvasHandler = assembleCanvas({
      messaging,
      sessionService: this.sessionService,
      broadcast: (msg) => this.broker.broadcast(msg),
      nextPushId: () => this.broker.nextPushId(),
    }).canvasHandler
  }

  // ── Build the central dispatch table (D1) ───────────────────────
  // ping 内联（无对应 handler）；file.read 已迁入 fileMessageHandler（W2）；settings 走兜底（见 handleMessage）。
  // git/file handler 可选（取决于 setServices 是否注入对应 service）：捕获到局部变量后判空，
  // 避免 `?.` 在 .map 闭包内类型收窄失效（async 回调里 TS 不保证 this.gitMessageHandler 未变）。
  private buildRoutes(): Map<ClientMessageType, (msg: ClientMessage, ws: WsType) => Promise<unknown> | unknown> {
    const gitHandler = this.gitMessageHandler
    const fileHandler = this.fileMessageHandler
    const workspaceHandler = this.workspaceMessageHandler
    const projectHandler = this.projectMessageHandler
    const worktreeHandler = this.worktreeMessageHandler
    const terminalHandler = this.terminalMessageHandler
    const quotaHandler = this.quotaMessageHandler
    const ttsHandler = this.ttsMessageHandler
    const usageHandler = this.usageMessageHandler
    const presetHandler = this.presetMessageHandler
    const btwHandler = this.btwMessageHandler
    const entries = [
      ['ping', (msg, ws) => this.broker.reply(ws, msg.id, 'pong', {})],
      ['session.compactBackground', (msg, ws) => this.sessionHandler.handleSessionCompactBackground(msg as Extract<ClientMessage, { type: 'session.compactBackground' }>, ws)],
      ...this.sessionHandler.handles.map(t => [t, (msg: ClientMessage, ws: WsType) => this.sessionHandler.handleSessionMessage(msg, ws)] as const),
      ...this.extensionHandler.handles.map(t => [t, (msg: ClientMessage, ws: WsType) => this.extensionHandler.handleExtensionMessage(msg, ws)] as const),
      ...this.canvasHandler.handles.map(t => [t, (msg: ClientMessage, ws: WsType) => this.canvasHandler.handleCanvasMessage(msg, ws)] as const),
      ...this.pluginMessageHandler.handles.map(t => [t, (msg: ClientMessage, ws: WsType) => this.pluginMessageHandler.handlePluginMessage(msg, ws)] as const),
      ...this.subagentMessageHandler.handles.map(t => [t, (msg: ClientMessage, ws: WsType) => this.subagentMessageHandler.handleSubagentMessage(msg, ws)] as const),
      ...(gitHandler ? gitHandler.handles.map(t => [t, (msg: ClientMessage, ws: WsType) => gitHandler.handleGitMessage(msg, ws)] as const) : []),
      ...(fileHandler ? fileHandler.handles.map(t => [t, (msg: ClientMessage, ws: WsType) => fileHandler.handleFileMessage(msg, ws)] as const) : []),
      ...(workspaceHandler ? workspaceHandler.handles.map(t => [t, (msg: ClientMessage, ws: WsType) => workspaceHandler.handleWorkspaceMessage(msg, ws)] as const) : []),
      ...(projectHandler ? projectHandler.handles.map(t => [t, (msg: ClientMessage, ws: WsType) => projectHandler.handleProjectMessage(msg, ws)] as const) : []),
      ...(worktreeHandler ? worktreeHandler.handles.map(t => [t, (msg: ClientMessage, ws: WsType) => worktreeHandler.handleWorktreeMessage(msg, ws)] as const) : []),
      ...(terminalHandler ? terminalHandler.handles.map(t => [t, (msg: ClientMessage, ws: WsType) => terminalHandler.handleTerminalMessage(msg, ws)] as const) : []),
      ...(quotaHandler ? quotaHandler.handles.map(t => [t, (msg: ClientMessage, ws: WsType) => quotaHandler.handleQuotaMessage(msg, ws)] as const) : []),
      ...(ttsHandler ? ttsHandler.handles.map(t => [t, (msg: ClientMessage, ws: WsType) => ttsHandler.handleTtsMessage(msg, ws)] as const) : []),
      ...usageHandler.handles.map(t => [t, (msg: ClientMessage, ws: WsType) => usageHandler.handleUsageMessage(msg, ws)] as const),
      ...(presetHandler ? presetHandler.handles.map(t => [t, (msg: ClientMessage, ws: WsType) => presetHandler.handlePresetMessage(msg, ws)] as const) : []),
      // btw 两帧（btw-question M2-b / D6；W4b 线枚举帧退役）：create/remove → BtwMessageHandler。
      ...(btwHandler ? btwHandler.handles.map(t => [t, (msg: ClientMessage, ws: WsType) => btwHandler.handleBtwMessage(msg, ws)] as const) : []),
    ] as Array<[ClientMessageType, (msg: ClientMessage, ws: WsType) => Promise<unknown> | unknown]>
    // b26-F2：Map 构造对重复 key 后写覆盖——两 handler 的 handles 清单重叠时后者静默接管
    //（错误路由以合法形态运行，编译零信号）。装配期撞键 fail-fast，错误信息列出全部撞键名。
    const seen = new Set<ClientMessageType>()
    const duplicates = entries.map(([type]) => type).filter((type) => {
      if (seen.has(type)) return true
      seen.add(type)
      return false
    })
    if (duplicates.length > 0) {
      throw new Error(`[server] duplicate route registration: ${duplicates.join(', ')} — handler handles lists must be disjoint (check the handles arrays of all message handlers)`)
    }
    return new Map(entries)
  }

  // ── IMessageBroker 委托（index.ts 把 server 当 broker 注入 PluginService/SessionService）──

  send(ws: WsType, msg: ServerMessage): void { this.broker.send(ws, msg) }
  broadcast(msg: ServerMessage): void { this.broker.broadcast(msg) }
  sendError(ws: WsType, code: string, message: string, id?: string, details?: ErrorDetails): void {
    this.broker.sendError(ws, code, message, id, details)
  }
  /**
   * fast-handoff（BLOCKER 2 / WARNING nextPushId）：暴露 broker 的 broadcast helper / push id 生成器，
   * 供 index.ts 注入到 HandoffService（与 session-message-handler 的 create/fork/delete/rename 一致）。
   */
  broadcastSessionList(): void { this.broker.broadcastSessionList() }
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
    // runtime 不在此解析归属（解析职责在 renderer 门 + owner 注册表）——renderer 门正常时
    // 本分支不可达，触达 = 契约违规。
    const vid = (msg.payload as { sessionId?: unknown } | undefined)?.sessionId
    if (typeof vid === 'string' && (isSubagentVirtualId(vid) || isAgentCallVirtualId(vid))) {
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

  registerExtensionTimeout(sessionId: string, requestId: string, method: string, payload: Record<string, unknown>): void {
    // 挂起单表登记（D-B2-2：session 跟踪 + pending 缓存合一 entry，一次登记）：
    // 交互式 UI 请求无超时（2026-07-16 取消），block 等待用户决策，session 结束由
    // clearExtensionTimeoutsForSession 统一清理；缓存的 pending 请求在 session 重新
    // 激活时推送
    this.extensionTimeoutMgr.registerRequest(sessionId, requestId, method, payload)
  }

  clearExtensionTimeout(requestId: string): void {
    this.extensionTimeoutMgr.removeRequest(requestId)
  }

  clearExtensionTimeoutsForSession(sessionId: string): void {
    this.extensionTimeoutMgr.clearForSession(sessionId)
  }

  /**
   * 摘除 session 的全部挂起 UI 请求并推送失效帧（P2-2 失效链单一出口）。
   *
   * 非 respond 方式终结挂起（abort turn / 退出 plan / session 销毁）时调用：
   * 摘除 runtime pending 缓存 + 向发起方 pi 回投 cancelled 应答（deliverCancellationToHostPi，
   * settle pi promise → 宿主 L2 队列 head 释放）+ 发布 extension:requestsInvalidated
   * （renderer 移除本屏对应审批条/表单）。返回被摘清单（空清单两者均不发——常态 abort 无挂起）。
   */
  invalidatePendingUiRequests(sessionId: string, reason: string): PendingUIRequestResolved[] {
    const invalidated = this.extensionTimeoutMgr.invalidatePendingForSession(sessionId)
    if (invalidated.length > 0) {
      // 失效信令闭环（askuser-float 根治）：非 respond 终结时向发起方 pi 回投 cancelled
      // 应答，settle pi 侧 dialog promise。细节见 deliverCancellationToHostPi。
      this.deliverCancellationToHostPi(sessionId, invalidated, reason)
      if (this.messageBus) {
        // wave:perf-w09 纪律收尾（changeSetInvalidated R-08 同族先例）：payload 带 sessionId
        // 的 session 级 push 型消息必须走 bus.publish——broker.broadcast 会触发哨兵误报
        //（message-broker broadcast 的 session-scoped warn）且不占 seq 不入 ring，断连重连/
        // 切回 session 无法回放。TOPIC_TABLE 登记 stream 档：分配 seq + 入 ring（一次性失效
        // 信号、需可靠送达，session.restored 同款理由；renderer removeRequest 幂等，回放
        // 重复帧无副作用）。
        this.messageBus.publish(sessionId, {
          type: EXTENSION_EVENTS.REQUESTS_INVALIDATED as ServerMessageType,
          id: this.broker.nextPushId(),
          payload: { sessionId, requestIds: invalidated.map((r) => r.requestId), reason },
        })
      } else {
        // MF-1-8：bus 缺失 = 失效帧静默丢失，与上注「一次性失效信号、需可靠送达」矛盾且
        // 不可诊断——warn-once 显形（RT-4#9 未知 customType 同款显形纪律）。组合根 index.ts
        // 恒注入 bus，本分支实际不可达，触达即装配顺序回归性破坏；按 sessionId 去重，
        // 波及面可归因（renderer 侧挂起审批条/表单将残留）。
        warnOnce(
          `invalidate-pending-ui-requests:${sessionId}`,
          `[server] extension:requestsInvalidated not delivered: sessionId=${sessionId} invalidated=${invalidated.length} reason=${reason} — message bus not wired, invalidation frame dropped (expected always-injected by composition root; investigate wiring order)`,
        )
      }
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
  private deliverCancellationToHostPi(sessionId: string, invalidated: PendingUIRequestResolved[], reason: string): void {
    const client = this.sessionService.getRpcClient(sessionId)
    if (!client) return
    let undelivered = 0
    for (const req of invalidated) {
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

  // ── Lifecycle ──────────────────────────────────────────────────

  start(): Promise<void> {
    // host 参数化（remote-access D1）：undefined 时 ConnectionManager 默认 127.0.0.1。
    return this.conn.start(this.listenHost)
  }

  async stop(): Promise<void> {
    // A9（b26-F1）：三段清理逐段隔离——单段失败不跳过其余段（pluginService.shutdown 抛错
    // 不得跳过 pi 进程收割与 WS 优雅关闭），逐段留痕后聚合上抛（组合根 shutdown 大 catch
    // 接住，后续 closeCrashJournal/closeLogger 收尾链照走）。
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
