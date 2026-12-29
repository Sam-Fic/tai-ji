/**
 * RuntimeServer 可选 handler 装配与中央路由表构建。
 *
 * 从 server.ts 拆出以控制文件行数；装配顺序、条件判断、重复路由 fail-fast 语义
 * 与原 RuntimeServer 内部方法保持严格等价。
 */
import type { WebSocket as WsType } from 'ws'
import type { ClientMessage, ClientMessageType, PendingUiTerminationReason, ServerMessage } from '@taiji/shared'
import type { ISessionService, IExtensionService, IPluginService } from '../interfaces.js'
import type { GitService } from '../services/git-service.js'
import type { FileService } from '../services/file-service.js'
import type { ArtifactService } from '../services/artifact-service.js'
import type { IMessageBus } from '../services/message-bus/message-bus.js'
import type { ExtensionTimeoutManager, PendingUIRequest } from '../services/extension-timeout-manager.js'
import type { MessageHandlerContext } from './message-context.js'
import type { RuntimeServerOptionalServices } from './server.js'
import type { SessionMessageHandler } from './session-message-handler.js'
import type { CanvasMessageHandler } from './canvas-message-handler.js'
import { ExtensionMessageHandler } from './extension-message-handler.js'
import { PluginMessageHandler } from './plugin-message-handler.js'
import { SubagentMessageHandler } from './subagent-message-handler.js'
import { GitMessageHandler } from './git-message-handler.js'
import { FileMessageHandler } from './file-message-handler.js'
import { ArtifactMessageHandler } from './artifact-message-handler.js'
import { ArtifactFeatureMessageHandler } from './artifact-feature-message-handler.js'
import type { ArtifactProviderRegistry } from '../services/artifact/artifact-provider-registry.js'
import type { FileArtifactProvider } from '../services/artifact/providers/file-artifact-provider.js'
import type { CommentService } from '../services/comment/comment-service.js'
import { WorkspaceMessageHandler } from './workspace-message-handler.js'
import { ProjectMessageHandler } from './project-message-handler.js'
import { WorktreeMessageHandler } from './worktree-message-handler.js'
import { TerminalMessageHandler } from './terminal-message-handler.js'
import { QuotaMessageHandler } from './quota-message-handler.js'
import { TtsMessageHandler } from './tts-message-handler.js'
import { UsageMessageHandler } from './usage-message-handler.js'
import { PresetMessageHandler } from './preset-message-handler.js'
import { BtwMessageHandler } from './btw-message-handler.js'

export type RouteHandler = (msg: ClientMessage, ws: WsType) => Promise<unknown> | unknown

type RouteEntry = readonly [ClientMessageType, RouteHandler]

export type RoutableHandlers = {
  extensionHandler: ExtensionMessageHandler
  pluginMessageHandler: PluginMessageHandler
  subagentMessageHandler: SubagentMessageHandler
  gitMessageHandler?: GitMessageHandler
  fileMessageHandler?: FileMessageHandler
  workspaceMessageHandler?: WorkspaceMessageHandler
  projectMessageHandler?: ProjectMessageHandler
  worktreeMessageHandler?: WorktreeMessageHandler
  terminalMessageHandler?: TerminalMessageHandler
  quotaMessageHandler?: QuotaMessageHandler
  ttsMessageHandler?: TtsMessageHandler
  usageMessageHandler: UsageMessageHandler
  presetMessageHandler?: PresetMessageHandler
  btwMessageHandler?: BtwMessageHandler
  artifactMessageHandler?: ArtifactMessageHandler
  artifactFeatureHandler?: ArtifactFeatureMessageHandler
}

export type AssembleRoutableHandlersDeps = {
  messaging: MessageHandlerContext
  optional: RuntimeServerOptionalServices
  sessionService: ISessionService
  extensionService?: IExtensionService
  pluginService?: IPluginService
  gitService?: GitService
  fileService?: FileService
  /** 产物归属服务（remote-host-parity E2/E5）：ArtifactMessageHandler 装配依赖；缺席 = artifact.ticket 落 unknown_type。 */
  artifactService?: ArtifactService
  artifactRegistry?: ArtifactProviderRegistry
  fileArtifactProvider?: FileArtifactProvider
  commentService?: CommentService
  /** ws → 稳定连接标识（server.ts 单点分配；票据绑定/轮换/撤销的索引键）。 */
  artifactConnectionId?: (ws: WsType) => string
  messageBus?: IMessageBus
  extensionTimeoutMgr: ExtensionTimeoutManager
  /** N2 respond 口（pendingUi 四口）：server.clearExtensionTimeout 薄委托（摘除命中才发摘要 upsert）。 */
  clearExtensionTimeout: (requestId: string) => boolean
  /** C1 对话框域：摘除并取回完整 entry（respond 钩子分流回投通道）；server.takePendingUiRequest 薄委托。 */
  takePendingUiRequest: (requestId: string) => PendingUIRequest | undefined
  /** 挂起 UI 请求终结帧发布出口（server.publishUiRequestsResolved 薄委托；只发帧不回投 pi）。 */
  publishUiRequestsResolved: (sessionId: string, requestIds: readonly string[], reason: PendingUiTerminationReason) => void
  nextPushId: () => string
  broadcast: (msg: ServerMessage) => void
  broadcastProviderList: () => void
}

function assembleWorkspaceHandlers(deps: AssembleRoutableHandlersDeps) {
  const { messaging, optional, sessionService, gitService, fileService, messageBus } = deps
  const { workspace, project, worktree, terminal } = optional
  return {
    gitMessageHandler: gitService
      ? new GitMessageHandler({
        ...messaging,
        sessionService,
        gitService,
        // realtime-file-refresh E4：git.status 成功路径把 cwd 带进观测（组合根注入，可选）
        observeCwd: deps.optional.observeCwd,
        broadcastChangeSetInvalidated: (sessionId, reason) => {
          messageBus?.publish(sessionId, {
            type: 'message.changeSetInvalidated',
            id: deps.nextPushId(),
            payload: { sessionId, reason },
          })
        },
      })
      : undefined,
    fileMessageHandler: fileService
      ? new FileMessageHandler({ ...messaging, fileService, observeCwd: deps.optional.observeCwd })
      : undefined,
    workspaceMessageHandler: workspace
      ? new WorkspaceMessageHandler({
        ...messaging,
        workspaceService: workspace,
        worktreeService: worktree ?? null,
      })
      : undefined,
    projectMessageHandler: project
      ? new ProjectMessageHandler({
        ...messaging,
        projectStore: project,
        broadcastProjectChanged: () => {
          deps.broadcast({
            type: 'project.changed',
            id: deps.nextPushId(),
            payload: {},
          })
        },
      })
      : undefined,
    worktreeMessageHandler: worktree
      ? new WorktreeMessageHandler({
        ...messaging,
        worktreeService: worktree,
        gitService: gitService ?? null,
      })
      : undefined,
    terminalMessageHandler: terminal
      ? new TerminalMessageHandler({ ...messaging, terminalService: terminal })
      : undefined,
  }
}

function assembleFeatureHandlers(deps: AssembleRoutableHandlersDeps) {
  const { messaging, optional } = deps
  const { quota, preset, btw, tts } = optional
  return {
    quotaMessageHandler: quota
      ? new QuotaMessageHandler({
        ...messaging,
        quotaService: quota,
        broadcastProviderList: deps.broadcastProviderList,
      })
      : undefined,
    ttsMessageHandler: tts
      ? new TtsMessageHandler({ ...messaging, ttsService: tts })
      : undefined,
    usageMessageHandler: new UsageMessageHandler(messaging),
    presetMessageHandler: preset
      ? new PresetMessageHandler({ ...messaging, presetService: preset })
      : undefined,
    btwMessageHandler: btw
      ? new BtwMessageHandler({
        ...messaging,
        btwService: btw.service,
        resolveMain: btw.resolveMain,
      })
      : undefined,
    // 产物票据签发（remote-host-parity E5）：ArtifactService 与 ws 连接标识分配器都就绪
    // 才装配（组合根把两者经 deps 传入；存量测试装配缺省 = unknown_type）。
    artifactMessageHandler:
      deps.artifactService && deps.artifactConnectionId
        ? new ArtifactMessageHandler({
          ...messaging,
          artifactService: deps.artifactService,
          connectionIdOf: deps.artifactConnectionId,
        })
        : undefined,
    // 产物发布唯一写口 artifactRepository 为必填（组合根恒注入与 canvas 导出共用的同一实例；
    // transport 不兜底构造——本地 new 会与共享实例形成双套 reconcile 基线）。
    artifactFeatureHandler:
      optional.artifactRegistry && optional.fileArtifactProvider && optional.commentService && optional.artifactRepository
        ? new ArtifactFeatureMessageHandler({
          ...messaging,
          providerRegistry: optional.artifactRegistry,
          fileProvider: optional.fileArtifactProvider,
          artifactRepository: optional.artifactRepository,
          commentService: optional.commentService,
          sendExtensionUiResponse: (sessionId, requestId, response, method) =>
            deps.sessionService.getRpcClient(sessionId)?.sendExtensionUiResponse(requestId, response, method) ?? false,
          broadcast: deps.broadcast,
          nextPushId: deps.nextPushId,
        })
        : undefined,
  }
}

/** 装配全部除 settings / session / canvas / sessionManager 外的路由型 handler。 */
export function assembleRoutableHandlers(deps: AssembleRoutableHandlersDeps): RoutableHandlers {
  const { messaging, optional, sessionService } = deps
  return {
    extensionHandler: new ExtensionMessageHandler({
      ...messaging,
      sessionService,
      extensionService: deps.extensionService,
      extensionTimeoutMgr: deps.extensionTimeoutMgr,
      clearExtensionTimeout: deps.clearExtensionTimeout,
      takePendingUiRequest: deps.takePendingUiRequest,
      publishUiRequestsResolved: deps.publishUiRequestsResolved,
    }),
    pluginMessageHandler: new PluginMessageHandler({
      ...messaging,
      pluginService: deps.pluginService ?? null,
      publishUiRequestsResolved: deps.publishUiRequestsResolved,
    }),
    subagentMessageHandler: new SubagentMessageHandler({
      ...messaging,
      modelSwitchGateway: optional.subagentModelSwitchGateway,
    }),
    ...assembleWorkspaceHandlers(deps),
    ...assembleFeatureHandlers(deps),
  }
}

function entriesFrom<H extends { readonly handles: readonly ClientMessageType[] }>(
  handler: H | undefined,
  dispatch: (h: H, msg: ClientMessage, ws: WsType) => Promise<unknown> | unknown,
): RouteEntry[] {
  if (!handler) return []
  return handler.handles.map((type) => [type, (msg: ClientMessage, ws: WsType) => dispatch(handler, msg, ws)] as const)
}

/** 构建 D1 中央分发表，并执行装配期重复路由键 fail-fast 检查。 */
export function buildServerRoutes(params: {
  replyPong: RouteHandler
  sessionHandler: SessionMessageHandler
  canvasHandler: CanvasMessageHandler
  routable: RoutableHandlers
}): Map<ClientMessageType, RouteHandler> {
  const { replyPong, sessionHandler, canvasHandler, routable } = params
  const entries: RouteEntry[] = [
    ['ping', replyPong],
    [
      'session.compactBackground',
      (msg, ws) =>
        sessionHandler.handleSessionCompactBackground(
          msg as Extract<ClientMessage, { type: 'session.compactBackground' }>,
          ws,
        ),
    ],
    ...entriesFrom(sessionHandler, (h, msg, ws) => h.handleSessionMessage(msg, ws)),
    ...entriesFrom(routable.extensionHandler, (h, msg, ws) => h.handleExtensionMessage(msg, ws)),
    ...entriesFrom(canvasHandler, (h, msg, ws) => h.handleCanvasMessage(msg, ws)),
    ...entriesFrom(routable.pluginMessageHandler, (h, msg, ws) => h.handlePluginMessage(msg, ws)),
    ...entriesFrom(routable.subagentMessageHandler, (h, msg, ws) => h.handleSubagentMessage(msg, ws)),
    ...entriesFrom(routable.gitMessageHandler, (h, msg, ws) => h.handleGitMessage(msg, ws)),
    ...entriesFrom(routable.fileMessageHandler, (h, msg, ws) => h.handleFileMessage(msg, ws)),
    ...entriesFrom(routable.workspaceMessageHandler, (h, msg, ws) => h.handleWorkspaceMessage(msg, ws)),
    ...entriesFrom(routable.projectMessageHandler, (h, msg, ws) => h.handleProjectMessage(msg, ws)),
    ...entriesFrom(routable.worktreeMessageHandler, (h, msg, ws) => h.handleWorktreeMessage(msg, ws)),
    ...entriesFrom(routable.terminalMessageHandler, (h, msg, ws) => h.handleTerminalMessage(msg, ws)),
    ...entriesFrom(routable.quotaMessageHandler, (h, msg, ws) => h.handleQuotaMessage(msg, ws)),
    ...entriesFrom(routable.ttsMessageHandler, (h, msg, ws) => h.handleTtsMessage(msg, ws)),
    ...entriesFrom(routable.usageMessageHandler, (h, msg, ws) => h.handleUsageMessage(msg, ws)),
    ...entriesFrom(routable.presetMessageHandler, (h, msg, ws) => h.handlePresetMessage(msg, ws)),
    ...entriesFrom(routable.btwMessageHandler, (h, msg, ws) => h.handleBtwMessage(msg, ws)),
    ...entriesFrom(routable.artifactMessageHandler, (h, msg, ws) => h.handleArtifactMessage(msg, ws)),
    ...entriesFrom(routable.artifactFeatureHandler, (h, msg, ws) => h.handleArtifactMessage(msg, ws)),
  ]

  const seen = new Set<ClientMessageType>()
  const duplicates = entries
    .map(([type]) => type)
    .filter((type) => {
      if (seen.has(type)) return true
      seen.add(type)
      return false
    })
  if (duplicates.length > 0) {
    throw new Error(
      `[server] duplicate route registration: ${duplicates.join(', ')} — handler handles lists must be disjoint (check the handles arrays of all message handlers)`,
    )
  }
  return new Map(entries)
}
