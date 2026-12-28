/**
 * Settings and model configuration message handler mixin.
 * Extracted from RuntimeServer to reduce file size.
 *
 * 域拆分（源码简化 T6）：本文件保留共享 ctx 契约（SettingsHandlerContext）与 case
 * 路由表；case 体按业务域迁入同目录子 handler（先例：config-preferences-message-handler.ts
 * 同款 class + handle() switch 形态，未命中返回 false）。路由表每条委托到所属域子
 * handler 的 handle()——查表命中即域归属成立。域文件清单：
 *   - config-preferences-message-handler.ts      workspace 偏好组（worktree/streaming idle/基分支，链式先行）
 *   - provider-message-handler.ts                provider CRUD/目录刷新/环境检查/导入迁移/源检测/凭据回显
 *   - oauth-message-handler.ts                   provider OAuth 凭据
 *   - resources-message-handler.ts               skill/agent/extension 资源发现与目录
 *   - model-message-handler.ts                   模型列表/切换/默认值/scoped/thinking 档位/发现
 *   - tool-permissions-message-handler.ts        声明式工具权限
 *   - system-prompt-terminal-message-handler.ts  system prompt / terminal 配置
 *   - retry-config-message-handler.ts            LLM retry 配置
 *   - rename-config-message-handler.ts           会话自动重命名配置
 *   - smart-context-config-message-handler.ts    smart context 配置
 *   - network-proxy-config-message-handler.ts    LLM 网络代理配置（get/set/test/stats/reset）
 *   - aggregation-message-handler.ts             模型路由域（getRouteView/saveRoute/deleteRoute，U9）
 *   - codemode-message-handler.ts                codemode 开关（settings.json defaultTools 域）
 *   - mcp-message-handler.ts                     MCP 服务器管理（pi 用户级 mcp.json 七命令，pi-mcp-management）
 */
import type { WebSocket as WsType } from 'ws'
import type { ClientMessage, ClientMessageType, SkillCacheScope } from '@taiji/shared'
import type { IConfigService, ISessionService, IModelService, IAuthService } from '../interfaces.js'
import type { SkillRegistry } from '../services/skill-registry.js'
import type { MessageHandlerContext } from './message-context.js'
import { ConfigPreferencesMessageHandler } from './config-preferences-message-handler.js'
import { ProviderMessageHandler } from './provider-message-handler.js'
import { OauthMessageHandler } from './oauth-message-handler.js'
import { ResourcesMessageHandler } from './resources-message-handler.js'
import { ModelMessageHandler } from './model-message-handler.js'
import { ToolPermissionsMessageHandler } from './tool-permissions-message-handler.js'
import { SystemPromptTerminalMessageHandler } from './system-prompt-terminal-message-handler.js'
import { RetryConfigMessageHandler } from './retry-config-message-handler.js'
import { RenameConfigMessageHandler } from './rename-config-message-handler.js'
import { SmartContextConfigMessageHandler } from './smart-context-config-message-handler.js'
import { NetworkProxyConfigMessageHandler } from './network-proxy-config-message-handler.js'
import { AggregationMessageHandler } from './aggregation-message-handler.js'
import { RetryRulesConfigMessageHandler } from './retry-rules-config-message-handler.js'
import { ModelTiersConfigMessageHandler } from './model-tiers-message-handler.js'
import { CodemodeMessageHandler } from './codemode-message-handler.js'
import { McpMessageHandler } from './mcp-message-handler.js'
import type { McpServersService } from '../services/mcp-servers-service.js'
import type { IProviderCredentialResolver } from '../services/ports/provider-credential-resolver.js'
import type { IModelConnectionTester } from '../services/ports/model-connection-tester.js'
import type { ProviderConnectionTestService } from '../services/model-service.js'

/** Interface for server methods needed by this handler */
export interface SettingsHandlerContext extends MessageHandlerContext {
  configService: IConfigService
  sessionService: ISessionService
  /**
   * modelService（IModelService）。测试连接的 per-model 编排侧（M3a：
   * ProviderConnectionTestService.testProviderConnections）是可选交集——组合根注入的
   * ModelService 实现类具备该方法，测试替身可缺省（handler 走 test_unavailable 防御分支）。
   */
  modelService: IModelService & Partial<ProviderConnectionTestService>
  /** OAuth Login（路径 B）：config.oauthLogin/oauthCancel RPC 路由 + auth.* 事件由 AuthService 推 broadcast */
  authService: IAuthService
  /**
   * Provider 凭据解析唯一通道（D3 收尾，链 2 消费点）。
   * 构造必需（M2fg 收尾）：组合根装配注入（M2c），models.json 直查回退已删除。
   */
  providerCredentialResolver: IProviderCredentialResolver
  /**
   * provider 配置变更后的 zcode 镜像同步（write-through，ADR-0142 镜像架构裁决）。
   * 触发面全清单（经 provider-message-handler.mirrorAfterMutation / oauth-message-handler
   * .mirrorAfterCredentialMutation 两个触发点收敛）：
   * - provider 域（settings-message-handler 子域）：setProvider / deleteProvider /
   *   toggleProviderEnabled / removeProviderByKind / applyImportProviders（成功分支，
   *   导入后目录刷新完成再触发一次）+ refreshProviderCatalogs（目录刷新可能带远程
   *   清单合并写盘，副本须跟随）
   * - 凭据域（oauth-message-handler）：oauthLogin 成功回调 + oauthLogout 成功——
   *   auth.json 凭据域事实变化改变「可映射凭据」判定与 models.json apiKey 状态
   *   （MF-2；OAuth token 本身不进副本，见 zcode-provider-sync 的 oauth-credential skip）
   * 缺省 undefined = 不镜像（存量测试装配形态）。实现内部自捕获错误只 warn（镜像
   * 同步是可用性增强，失败不阻断配置写入应答）。
   */
  providersMutatedSync?: () => Promise<void>
  /**
   * 模型路由 routes 权威保存/删除成功后的额度刷新触发（provider-aggregation D3 触发点①，
   * U4/M2）：aggregation.saveRoute / aggregation.deleteRoute 成功分支调用。可选钩子
   * （providersMutatedSync 同款形态——存量测试装配缺省 no-op）；实现内部自捕获错误
   * fire-and-forget（QuotaService 既有节流内去重），不阻断保存回执。
   */
  aggregationRoutesMutated?: () => void
  /**
   * set_model 绑定模型路由成功后的额度刷新触发（provider-aggregation D3 触发点②，
   * U4/M2）：model.switch 成功回执生效值后按 isAggregationModelRef 判定调用。可选钩子
   * 同上；modelRef = 生效模型复合串（'provider/id'），非路由引用由实现内部短路。
   */
  routeModelBound?: (sessionId: string, modelRef: string) => void
  /**
   * 测试连接 HTTP 适配器（D-21 端口化：接口 SSOT 在 services/ports，infra 实现
   * ModelConnectionTester 由组合根构造注入——transport 不再 value import infra）。
   * 构造必需（恒注入形态，同 providerCredentialResolver）。
   */
  connectionTester: IModelConnectionTester
  /** W4：skillRegistry（全局 + 项目级 skill 缓存，带 watcher）。landing 全局 skill 经此拿 globalCache（FR-5）。 */
  skillRegistry: SkillRegistry
  /**
   * MCP 服务器管理域服务（pi-mcp-management）：mcp.list/add/update/setEnabled/remove/test/testCancel 七命令
   * 路由依赖。组合根构造 McpServersService（IMcpServers port 的 infra 实现 PiMcpServers）
   * 经 setServices 注入（生产恒注入）；测试装配缺省时本域 case 落 unknown_type（构造器
   * 条件装配，tts 批缺省语义同构）。
   */
  mcpServersService: McpServersService
  projectRoot: string
  nextPushId(): string
  broadcast(msg: import('@taiji/shared').ServerMessage): void
  broadcastProviderList(): void
  broadcastSkillList(): void
  /** partial=true：降级补发形态（RT-1#9——rebuildGlobal 失败分支补发 global 失效时标注）。 */
  broadcastSkillCacheInvalidated(scope: SkillCacheScope, cwd?: string, partial?: boolean): void
  broadcastAgentList(): void
  broadcastSkillDirs(): void
  broadcastAgentDirs(): void
  broadcastExtensionDirs(): void
}

/**
 * config/model case 路由表类型：每个消息 type 映射到对应 case 处理器，msg 参数按
 * key 窄化（Extract 收窄与 switch narrowing 行为一致——见 shared protocol.ts 的
 * ClientMessage 派生注释）。case 处理器同步返回 boolean 或异步返回 Promise<boolean>。
 * 表驱动取代原 ~50 分支 switch：主函数只留「偏好组先行 + 查表 + 命中调用」，每个
 * case 体迁入所属域子 handler（行为保持提取，源码简化 T6）。
 */
type SettingsCaseRoutes = {
  [K in ClientMessageType]?: (msg: Extract<ClientMessage, { type: K }>, ws: WsType) => boolean | Promise<boolean>
}

export class SettingsMessageHandler {
  /** 域子 handler（构造期装配，全部消费同一 ctx；域清单见文件头注释） */
  private preferencesHandler: ConfigPreferencesMessageHandler
  private providerHandler: ProviderMessageHandler
  private oauthHandler: OauthMessageHandler
  private resourcesHandler: ResourcesMessageHandler
  private modelHandler: ModelMessageHandler
  private toolPermissionsHandler: ToolPermissionsMessageHandler
  private systemPromptTerminalHandler: SystemPromptTerminalMessageHandler
  private retryConfigHandler: RetryConfigMessageHandler
  private renameConfigHandler: RenameConfigMessageHandler
  private smartContextConfigHandler: SmartContextConfigMessageHandler
  private networkProxyConfigHandler: NetworkProxyConfigMessageHandler
  private aggregationHandler: AggregationMessageHandler
  private retryRulesConfigHandler: RetryRulesConfigMessageHandler
  private modelTiersConfigHandler: ModelTiersConfigMessageHandler
  private codemodeHandler: CodemodeMessageHandler
  /** mcp 域子 handler：mcpServersService 缺省（退化测试装配）时不构造，mcp.* 落 unknown_type。 */
  private mcpHandler: McpMessageHandler | null

  constructor(private ctx: SettingsHandlerContext) {
    this.preferencesHandler = new ConfigPreferencesMessageHandler(ctx)
    this.providerHandler = new ProviderMessageHandler(ctx)
    this.oauthHandler = new OauthMessageHandler(ctx)
    this.resourcesHandler = new ResourcesMessageHandler(ctx)
    this.modelHandler = new ModelMessageHandler(ctx)
    this.toolPermissionsHandler = new ToolPermissionsMessageHandler(ctx)
    this.systemPromptTerminalHandler = new SystemPromptTerminalMessageHandler(ctx)
    this.retryConfigHandler = new RetryConfigMessageHandler(ctx)
    this.renameConfigHandler = new RenameConfigMessageHandler(ctx)
    this.smartContextConfigHandler = new SmartContextConfigMessageHandler(ctx)
    this.networkProxyConfigHandler = new NetworkProxyConfigMessageHandler(ctx)
    this.aggregationHandler = new AggregationMessageHandler(ctx)
    this.retryRulesConfigHandler = new RetryRulesConfigMessageHandler(ctx)
    this.modelTiersConfigHandler = new ModelTiersConfigMessageHandler(ctx)
    this.codemodeHandler = new CodemodeMessageHandler(ctx)
    const { mcpServersService } = ctx
    this.mcpHandler = mcpServersService
      ? new McpMessageHandler({ ...ctx, mcpServersService })
      : null
  }

  /**
   * case 路由表：key 集合与原 switch case 一一对应，每条委托所属域子 handler 的
   * handle()（子 handler 内 switch 精确匹配自身 case——查表命中即域归属成立，handle
   * 必然命中返回 true）。未知 type 查表落空返回 false（由 server 发 unknown_type，
   * 同原 switch default 行为）。
   */
  private readonly routes: SettingsCaseRoutes = {
    // ── provider 域（provider-message-handler.ts）──
    'config.getProviders': (msg, ws) => this.providerHandler.handle(msg, ws),
    'config.refreshProviderCatalogs': (msg, ws) => this.providerHandler.handle(msg, ws),
    'config.refreshProviderModels': (msg, ws) => this.providerHandler.handle(msg, ws),
    'config.setProvider': (msg, ws) => this.providerHandler.handle(msg, ws),
    'config.deleteProvider': (msg, ws) => this.providerHandler.handle(msg, ws),
    'config.toggleProviderEnabled': (msg, ws) => this.providerHandler.handle(msg, ws),
    'config.removeProviderByKind': (msg, ws) => this.providerHandler.handle(msg, ws),
    'config.providerInstances.create': (msg, ws) => this.providerHandler.handle(msg, ws),
    'config.providerInstances.update': (msg, ws) => this.providerHandler.handle(msg, ws),
    'config.providerInstances.delete': (msg, ws) => this.providerHandler.handle(msg, ws),
    'config.providerInstances.setEnabled': (msg, ws) => this.providerHandler.handle(msg, ws),
    'config.checkEnvVars': (msg, ws) => this.providerHandler.handle(msg, ws),
    'config.revealProviderApiKey': (msg, ws) => this.providerHandler.handle(msg, ws),
    'config.detectSources': (msg, ws) => this.providerHandler.handle(msg, ws),
    'config.listBuiltinProviders': (msg, ws) => this.providerHandler.handle(msg, ws),
    'config.previewImportProviders': (msg, ws) => this.providerHandler.handle(msg, ws),
    'config.applyImportProviders': (msg, ws) => this.providerHandler.handle(msg, ws),
    'config.listQuotaPresets': (msg, ws) => this.providerHandler.handle(msg, ws),
    // ── OAuth 域（oauth-message-handler.ts）──
    'config.oauthLogin': (msg, ws) => this.oauthHandler.handle(msg, ws),
    'config.oauthCancel': (msg, ws) => this.oauthHandler.handle(msg, ws),
    'config.hasOAuth': (msg, ws) => this.oauthHandler.handle(msg, ws),
    'config.oauthLogout': (msg, ws) => this.oauthHandler.handle(msg, ws),
    // ── 资源发现域（resources-message-handler.ts）──
    'config.scanSkills': (msg, ws) => this.resourcesHandler.handle(msg, ws),
    'config.scanSessionSkills': (msg, ws) => this.resourcesHandler.handle(msg, ws),
    'config.getGlobalSkills': (msg, ws) => this.resourcesHandler.handle(msg, ws),
    'config.getProjectSkills': (msg, ws) => this.resourcesHandler.handle(msg, ws),
    'config.setSkillDirs': (msg, ws) => this.resourcesHandler.handle(msg, ws),
    'config.setSkill': (msg, ws) => this.resourcesHandler.handle(msg, ws),
    'config.deleteSkill': (msg, ws) => this.resourcesHandler.handle(msg, ws),
    'config.scanAgents': (msg, ws) => this.resourcesHandler.handle(msg, ws),
    'config.setAgentDirs': (msg, ws) => this.resourcesHandler.handle(msg, ws),
    'config.setAgent': (msg, ws) => this.resourcesHandler.handle(msg, ws),
    'config.setExtensionDirs': (msg, ws) => this.resourcesHandler.handle(msg, ws),
    'config.deleteAgent': (msg, ws) => this.resourcesHandler.handle(msg, ws),
    // ── 模型域（model-message-handler.ts）──
    'config.discoverModels': (msg, ws) => this.modelHandler.handle(msg, ws),
    'model.list': (msg, ws) => this.modelHandler.handle(msg, ws),
    'model.switch': (msg, ws) => this.modelHandler.handle(msg, ws),
    'config.setDefaultModel': (msg, ws) => this.modelHandler.handle(msg, ws),
    'session.setThinkingLevel': (msg, ws) => this.modelHandler.handle(msg, ws),
    'config.setScopedModels': (msg, ws) => this.modelHandler.handle(msg, ws),
    // ── 工具权限域（tool-permissions-message-handler.ts）──
    'config.setToolPermissions': (msg, ws) => this.toolPermissionsHandler.handle(msg, ws),
    // ── system prompt / terminal / 调用计数刷新阈值 域（system-prompt-terminal-message-handler.ts）──
    'config.getSystemPrompt': (msg, ws) => this.systemPromptTerminalHandler.handle(msg, ws),
    'config.setSystemPrompt': (msg, ws) => this.systemPromptTerminalHandler.handle(msg, ws),
    'config.getTerminalConfig': (msg, ws) => this.systemPromptTerminalHandler.handle(msg, ws),
    'config.setTerminalConfig': (msg, ws) => this.systemPromptTerminalHandler.handle(msg, ws),
    'config.getQuotaCallRefresh': (msg, ws) => this.systemPromptTerminalHandler.handle(msg, ws),
    'config.setQuotaCallRefresh': (msg, ws) => this.systemPromptTerminalHandler.handle(msg, ws),
    // ── LLM retry 域（retry-config-message-handler.ts）──
    'config.getRetryConfig': (msg, ws) => this.retryConfigHandler.handle(msg, ws),
    'config.setRetryConfig': (msg, ws) => this.retryConfigHandler.handle(msg, ws),
    // ── 重试规则域（retry-rules-config-message-handler.ts，subagent-observability §3.3.12）──
    'config.getRetryRules': (msg, ws) => this.retryRulesConfigHandler.handle(msg, ws),
    'config.setRetryRules': (msg, ws) => this.retryRulesConfigHandler.handle(msg, ws),
    // ── 派发模型档位域（model-tiers-config-message-handler → model-tiers-message-handler.ts）──
    'config.getModelTiers': (msg, ws) => this.modelTiersConfigHandler.handle(msg, ws),
    'config.setModelTiers': (msg, ws) => this.modelTiersConfigHandler.handle(msg, ws),
    // ── 重命名配置域（rename-config-message-handler.ts）──
    'config.setAutoRenameEnabled': (msg, ws) => this.renameConfigHandler.handle(msg, ws),
    'config.getAutoRenameEnabled': (msg, ws) => this.renameConfigHandler.handle(msg, ws),
    'config.setRenameModel': (msg, ws) => this.renameConfigHandler.handle(msg, ws),
    'config.getRenameModel': (msg, ws) => this.renameConfigHandler.handle(msg, ws),
    'config.setRenameMode': (msg, ws) => this.renameConfigHandler.handle(msg, ws),
    'config.getRenameMode': (msg, ws) => this.renameConfigHandler.handle(msg, ws),
    'config.setRenamePrompt': (msg, ws) => this.renameConfigHandler.handle(msg, ws),
    'config.getRenamePrompt': (msg, ws) => this.renameConfigHandler.handle(msg, ws),
    'config.setRenameMaxLength': (msg, ws) => this.renameConfigHandler.handle(msg, ws),
    'config.getRenameMaxLength': (msg, ws) => this.renameConfigHandler.handle(msg, ws),
    // ── smart context 域（smart-context-config-message-handler.ts）──
    'config.getSmartContextConfig': (msg, ws) => this.smartContextConfigHandler.handle(msg, ws),
    'config.setSmartContextEnabled': (msg, ws) => this.smartContextConfigHandler.handle(msg, ws),
    'config.setSmartContextCompactModel': (msg, ws) => this.smartContextConfigHandler.handle(msg, ws),
    'config.setSmartContextThresholds': (msg, ws) => this.smartContextConfigHandler.handle(msg, ws),
    'config.setSmartContextExcludedModels': (msg, ws) => this.smartContextConfigHandler.handle(msg, ws),
    'config.setSmartContextAutoCompactThresholdRatio': (msg, ws) => this.smartContextConfigHandler.handle(msg, ws),
    // ── 网络代理域（network-proxy-config-message-handler.ts，llm-network-proxy）──
    'config.getNetworkProxy': (msg, ws) => this.networkProxyConfigHandler.handle(msg, ws),
    'config.setNetworkProxy': (msg, ws) => this.networkProxyConfigHandler.handle(msg, ws),
    'config.testNetworkProxy': (msg, ws) => this.networkProxyConfigHandler.handle(msg, ws),
    'config.getNetworkProxyStats': (msg, ws) => this.networkProxyConfigHandler.handle(msg, ws),
    'config.resetNetworkProxyStats': (msg, ws) => this.networkProxyConfigHandler.handle(msg, ws),
    // ── 模型路由域（aggregation-message-handler.ts，provider-aggregation U9）──
    'aggregation.getRouteView': (msg, ws) => this.aggregationHandler.handle(msg, ws),
    'aggregation.saveRoute': (msg, ws) => this.aggregationHandler.handle(msg, ws),
    'aggregation.deleteRoute': (msg, ws) => this.aggregationHandler.handle(msg, ws),
    // ── codemode 开关域（codemode-message-handler.ts）──
    'config.getCodemodeEnabled': (msg, ws) => this.codemodeHandler.handle(msg, ws),
    'config.setCodemodeEnabled': (msg, ws) => this.codemodeHandler.handle(msg, ws),
    // ── MCP 服务器管理域（mcp-message-handler.ts，pi-mcp-management 七命令）──
    // mcpServersService 缺省（退化测试装配）时委托落空返回 false → unknown_type（同 default）。
    'mcp.list': (msg, ws) => this.mcpHandler?.handle(msg, ws) ?? false,
    'mcp.add': (msg, ws) => this.mcpHandler?.handle(msg, ws) ?? false,
    'mcp.update': (msg, ws) => this.mcpHandler?.handle(msg, ws) ?? false,
    'mcp.setEnabled': (msg, ws) => this.mcpHandler?.handle(msg, ws) ?? false,
    'mcp.remove': (msg, ws) => this.mcpHandler?.handle(msg, ws) ?? false,
    'mcp.test': (msg, ws) => this.mcpHandler?.handle(msg, ws) ?? false,
    'mcp.testCancel': (msg, ws) => this.mcpHandler?.handle(msg, ws) ?? false,
  }

  /**
   * settings 兜底认领全集（偏好组 claimedTypes + 域路由表 keys，均从既有结构派生的
   * 单一事实源）——runtime 路由对账测试消费（plugin.listVersions 漏登记 handles 事故
   * 后立的门禁）。getter 惰性求值：preferencesHandler 在构造器体内创建，字段初始化器
   * 时序上不可用。
   */
  get claimedTypes(): readonly ClientMessageType[] {
    return [...this.preferencesHandler.claimedTypes, ...Object.keys(this.routes)] as ClientMessageType[]
  }

  async handleSettingsMessage(msg: ClientMessage, ws: WsType): Promise<boolean> {
    // 偏好组先行（子 handler 未命中返回 false 继续本 switch——精确匹配无顺序依赖，行为等价）
    if (await this.preferencesHandler.handle(msg, ws)) return true
    // tool.approve / tool.deny / tool.always_allow：已删除的 no-op 占位。
    // 这些 type 此前只是 `return true` 以避免 unknown_type，但工具审批的实际路径是
    // pi 的 extension_ui_request（method:'confirm'）→ extension.ui_request/ui_response 流
    // （event-adapter 翻译，见 infra/pi/event-adapter.ts），「总是允许」由 config.setToolPermissions
    // 声明式 toolPermissions 配置覆盖。renderer 从不发送 tool.approve/deny/always_allow，
    // 无真实 handler。现在这些消息会落入下方查表落空 → return false → server 发 unknown_type，
    // 即对真正未知 type 的正确兜底行为。
    const handler = this.routes[msg.type]
    if (!handler) return false
    // 路由表 key 与 msg.type 字面量同源（上方 routes 逐 key 登记），查表命中即类型匹配；
    // TS 无法静态关联索引访问与 key（correlated types，microsoft/TypeScript#30581），
    // `as never` 是该不变式下的类型层收尾，运行时分发行为与原 switch 完全一致
    //（未知 type 落空 → return false，同原 default 分支）。
    return handler(msg as never, ws)
  }
}
