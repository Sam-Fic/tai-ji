/**
 * Provider 域 config.* message handler（provider CRUD/启停/按体系移除 + 远程目录刷新 +
 * 环境变量检查 + 内置模板与跨 agent 导入迁移 + 源检测 + 凭据回显，12 条 case）。
 *
 * Extracted from settings-message-handler.ts to reduce file size（该文件同类先例：
 * config-preferences-message-handler.ts 同款 class + handle() switch 形态；case 体自
 * 原文件逐一原样迁移，行为保持）。本域共享编排收尾：reconcileDefaultModelAfterProviderChange
 * （defaultModel 对账广播）+ broadcastProviderList（provider 列表变更广播）。
 *
 * handle() 是纯路由器（查表 type → 私有方法，case 体逐一原样迁入 handleXxx 私有
 * 方法，行为保持）——metrics-gate 复杂度治理：派发器零分支链（cyclomatic 2），
 * 各 case 体的分支复杂度留在各自方法内；路由表在构造器内绑定 this，键与
 * Extract 断言逐行对应（无跨行漂移风险）。
 */
import type { WebSocket as WsType } from 'ws'
import type { ClientMessage, DefaultModelSource, ProviderSource, ProviderId } from '@taiji/shared'
import type { IConfigService } from '../interfaces.js'
import type { SettingsHandlerContext } from './settings-message-handler.js'
import { attachSupportedLevelsSafe } from './message-broker.js'
import { listQuotaPresets } from '../services/quota-providers/index.js'
import { REFRESH_MODELS_COMMAND, REFRESH_MODELS_COMMAND_NAME } from '@zhushanwen/extension-protocol'

/**
 * provider 增删后统一维护 defaultModel（design provider-arch-hardening §3.3 D3 / Phase 3）。
 *
 * 二选一：有 newDefault 直接用（不读盘）；无则 getDefaultModel 兜底（内部 findValidDefaultModel +
 * wasFixed:true 时写回 settings.json）。config.defaults 广播收敛在本 helper 内一次，消除 5 handler
 * 各自编排的遗漏根因（applyImportProviders 曾漏维护，commit cd41254ba 局部补）。
 *
 * broadcastProviderList 不在此收尾（决策 D3：语义正交——provider 列表变更 vs defaultModel 对账；
 * 且 applyImport 只成功时广播、其它总广播，留各 handler 更清晰）。
 */
function reconcileDefaultModelAfterProviderChange(
  ctx: SettingsHandlerContext,
  source: DefaultModelSource,
  existingNewDefault?: { provider: ProviderId; modelId: string },
): void {
  const dm = existingNewDefault ?? ctx.configService.getDefaultModel()
  if (!dm) return
  // source 用 shared DefaultModelSource 联合的合法成员，按调用场景映射
  //（provider-updated=增改/启停/导入，provider-deleted=删除），由本参数的类型在调用点
  // 强制校验。ServerMessage 大联合实例化下 type/payload 联动约束仍缺失（broadcast 非
  // 泛型，无法在此固定为单一消息类型），但 source 参数已把非法字面量挡在编译期。
  ctx.broadcast({
    type: 'config.defaults',
    id: ctx.nextPushId(),
    payload: { defaultModel: `${dm.provider}/${dm.modelId}`, source },
  })
}

/** 单条 config.* 消息 case 体处理签名（返回 true = 已处理，false = 不归本域） */
type ProviderCaseHandler = (ws: WsType, msg: ClientMessage) => boolean | Promise<boolean>

export class ProviderMessageHandler {
  private readonly routes: ReadonlyMap<string, ProviderCaseHandler>

  /** type → case 体路由表（构造器内绑定 this；键与方法内 Extract 断言同行对应） */
  constructor(private ctx: SettingsHandlerContext) {
    this.routes = new Map<string, ProviderCaseHandler>([
      ['config.getProviders', (ws, msg) => this.handleGetProviders(ws, msg as Extract<ClientMessage, { type: 'config.getProviders' }>)],
      ['config.refreshProviderCatalogs', (ws, msg) => this.handleRefreshProviderCatalogs(ws, msg as Extract<ClientMessage, { type: 'config.refreshProviderCatalogs' }>)],
      ['config.refreshProviderModels', (ws, msg) => this.handleRefreshProviderModels(ws, msg as Extract<ClientMessage, { type: 'config.refreshProviderModels' }>)],
      ['config.setProvider', (ws, msg) => this.handleSetProvider(ws, msg as Extract<ClientMessage, { type: 'config.setProvider' }>)],
      ['config.deleteProvider', (ws, msg) => this.handleDeleteProvider(ws, msg as Extract<ClientMessage, { type: 'config.deleteProvider' }>)],
      ['config.toggleProviderEnabled', (ws, msg) => this.handleToggleProviderEnabled(ws, msg as Extract<ClientMessage, { type: 'config.toggleProviderEnabled' }>)],
      ['config.removeProviderByKind', (ws, msg) => this.handleRemoveProviderByKind(ws, msg as Extract<ClientMessage, { type: 'config.removeProviderByKind' }>)],
      ['config.providerInstances.create', (ws, msg) => this.handleCreateProviderInstance(ws, msg as Extract<ClientMessage, { type: 'config.providerInstances.create' }>)],
      ['config.providerInstances.update', (ws, msg) => this.handleUpdateProviderInstance(ws, msg as Extract<ClientMessage, { type: 'config.providerInstances.update' }>)],
      ['config.providerInstances.delete', (ws, msg) => this.handleDeleteProviderInstance(ws, msg as Extract<ClientMessage, { type: 'config.providerInstances.delete' }>)],
      ['config.providerInstances.setEnabled', (ws, msg) => this.handleSetProviderInstanceEnabled(ws, msg as Extract<ClientMessage, { type: 'config.providerInstances.setEnabled' }>)],
      ['config.checkEnvVars', (ws, msg) => this.handleCheckEnvVars(ws, msg as Extract<ClientMessage, { type: 'config.checkEnvVars' }>)],
      ['config.revealProviderApiKey', (ws, msg) => this.handleRevealProviderApiKey(ws, msg as Extract<ClientMessage, { type: 'config.revealProviderApiKey' }>)],
      ['config.detectSources', (ws, msg) => this.handleDetectSources(ws, msg as Extract<ClientMessage, { type: 'config.detectSources' }>)],
      ['config.listBuiltinProviders', (ws, msg) => this.handleListBuiltinProviders(ws, msg as Extract<ClientMessage, { type: 'config.listBuiltinProviders' }>)],
      ['config.listQuotaPresets', (ws, msg) => this.handleListQuotaPresets(ws, msg as Extract<ClientMessage, { type: 'config.listQuotaPresets' }>)],
      ['config.previewImportProviders', (ws, msg) => this.handlePreviewImportProviders(ws, msg as Extract<ClientMessage, { type: 'config.previewImportProviders' }>)],
      ['config.applyImportProviders', (ws, msg) => this.handleApplyImportProviders(ws, msg as Extract<ClientMessage, { type: 'config.applyImportProviders' }>)],
    ])
  }

  /** 处理 provider 域消息；路由表未命中返回 false（由 SettingsMessageHandler 继续路由）。 */
  async handle(msg: ClientMessage, ws: WsType): Promise<boolean> {
    const handler = this.routes.get(msg.type)
    if (!handler) return false
    return handler(ws, msg)
  }

  // ── case 体（自 handle() switch 逐一原样迁移，行为保持）──

  // scoped-model design §3.3 D7：reply 与广播（message-broker.buildProviderListMsgs）均含 scopedModels。
  // supportedLevels 同样两路同标（U5 接线）：本 ctx 无 appInfo，piVersion 缺省（registry 以
  // 逐模型签名兜底，缓存正确性不依赖该组分——见 model-capability.ts 头注）。
  /**
   * provider 变更成功后的 write-through 镜像触发（ADR-0142 镜像架构：taiji 写自己 provider
   * 配置时同步写 zcode engine 的 provider 配置副本）。fire-and-forget：镜像失败只 warn，
   * 不阻断配置写入应答。
   *
   * 顺序契约不在本 handler：settings 域 mutation 与凭据域 OAuth 事件经组合根同一触发面
   * （zcode-provider-sync-wiring.createZcodeProviderMirrorSync）收敛——同一时刻最多一次
   * runZcodeProviderStartupSync，运行中到达的触发合并为结束后的一次重跑（latest-wins +
   * re-run，触发不丢）。副本收敛于镜像队列清空（最后一次 mutation 的落盘），以顺序契约
   * 保证而非固定时延窗口（ADR-0122）。
   */
  private mirrorAfterMutation(): void {
    try {
      this.ctx.providersMutatedSync?.().catch(err => {
        console.warn('[provider-message-handler] zcode provider mirror sync failed:', err instanceof Error ? err.message : String(err))
      })
    } catch (err) {
      // 同步 throw 同样只 warn 不上抛（S-8 同族）：调用点均已在 reply 之后，异常冒泡
      // 会被 server 层对同一 msg.id 补发 error envelope（成功 + 失败双回复）
      console.warn('[provider-message-handler] zcode provider mirror sync failed:', err instanceof Error ? err.message : String(err))
    }
  }

  private handleGetProviders(ws: WsType, msg: Extract<ClientMessage, { type: 'config.getProviders' }>): boolean {
    this.ctx.reply(ws, msg.id, 'config.providers', {
      providers: attachSupportedLevelsSafe(this.ctx.modelService, this.ctx.configService.listProviders()),
      scopedModels: this.ctx.configService.getScopedModels(),
      // M4/RT-3#4：models.json 损坏降级态透传给 UI（与 broadcast 侧 buildProviderListMsgs 同标）
      corrupted: this.ctx.configService.isModelsStoreCorrupted(),
      // provider-instances 设计 R6：实例文件损坏 fail-visible 标记（与 broadcast 同标；
      // 与 corrupted 语义分界见协议帧注释）
      instancesCorrupted: this.ctx.configService.isInstancesStoreCorrupted(),
      // 降级态定位信息（文件路径 + 原因 + 恢复指引）：设置页提示据此指向要改的文件；
      // 只读替身未实现时缺席，设置页回落通用文案
      instancesCorruption: this.ctx.configService.instancesStoreCorruption?.() ?? undefined,
    })
    return true
  }

  // settings-provider 页进入时触发：远程模型目录 ETag 协商刷新（单请求 4s 超时，
  // 全部 fail-safe），完成后广播新列表（store 常驻订阅自动更新，renderer 零状态管理）。
  // 顺带触发 taiji 远程配置同步（remote-config 域 1 provider 清单 + 域 2 quota-fetchers，
  // checkedAt 节流在 fetch 层）：有 provider 模型合并写盘时再广播一次（无变化不重复广播）。
  // 该同步是 reply 之后的旁路动作，失败必须降级为 warn 留痕、不得上抛——reply 已对同一
  // msg.id 发出成功 envelope，异常冒泡到 server.ts handleMessage 的 catch 会对同一 id 补发
  // error envelope（成功 + 失败双回复）。降级形态与启动路径 index.ts 的 startup refresh
  // 同构（warn 留痕、不阻断、不影响已发 reply 与广播语义）。
  /**
   * 单 provider 手动强制刷新模型列表（设置页行头「刷新」按钮）。
   * 成功：reply 回执 → broadcastProviderList（config.providers + model.list 广播真值）→
   * 旁路通知进程已在运行的会话刷新模型快照（__taiji_refresh_models__ handler 内部同时执行
   * instancesBridge.reconcile，实例新增模型与 models.json 新模型均对运行中 pi 生效）。
   * 领域失败（凭据/端点/HTTP/解析/写盘失败）：按 success:false reply 返回 error，不广播假更新。
   */
  private async handleRefreshProviderModels(
    ws: WsType,
    msg: Extract<ClientMessage, { type: 'config.refreshProviderModels' }>,
  ): Promise<boolean> {
    const providerId = msg.payload?.providerId
    if (typeof providerId !== 'string' || providerId.trim() === '') {
      this.ctx.sendError(ws, 'invalid_payload', 'config.refreshProviderModels requires a non-empty "providerId" string', msg.id)
      return true
    }
    const result = await this.ctx.configService.refreshProviderModels(providerId)
    this.ctx.reply(ws, msg.id, 'config.refreshProviderModels', result)
    if (!result.success) return true
    this.ctx.broadcastProviderList()
    this.mirrorAfterMutation()
    // reply 已发出：旁路同步必须自收容异常，禁止向 server.ts 冒泡补发同 id error envelope。
    void this.refreshRunningPiModelSnapshots().catch(e => {
      console.warn('[provider-message-handler] running pi snapshot refresh failed:', e instanceof Error ? e.message : String(e))
    })
    return true
  }

  /**
   * 向「当前已有 pi 进程在跑」的会话投递 __taiji_refresh_models__。
   * 先用 getRpcClient 纯查询过滤（pm.getClient 不触发 ensureActive），避免设置页一次刷新
   * 把后台未激活的旧会话重新拉起 pi 子进程。
   */
  private async refreshRunningPiModelSnapshots(): Promise<void> {
    const sids = this.ctx.sessionService.getActiveSessionIds().filter(sid => this.ctx.sessionService.getRpcClient(sid) !== undefined)
    await Promise.allSettled(sids.map(async (sid) => {
      const outcome = await this.ctx.sessionService.sendSystemCommand(
        sid,
        `/${REFRESH_MODELS_COMMAND}`,
        REFRESH_MODELS_COMMAND_NAME,
      )
      if (outcome.kind !== 'sent') {
        console.warn(`[provider-message-handler] pi model refresh sid=${sid} outcome=${outcome.kind}`)
      }
    }))
  }

  private async handleRefreshProviderCatalogs(
    ws: WsType,
    msg: Extract<ClientMessage, { type: 'config.refreshProviderCatalogs' }>,
  ): Promise<boolean> {
    const result = await this.ctx.configService.refreshProviderCatalogs()
    this.ctx.reply(ws, msg.id, 'config.providerCatalogsRefreshed', result)
    this.ctx.broadcastProviderList()
    this.mirrorAfterMutation()
    try {
      const remote = await this.ctx.configService.refreshRemoteProviders()
      if (remote.updatedProviders.length > 0) this.ctx.broadcastProviderList()
    } catch (e) {
      // best-effort 降级：远程同步失败不阻断本 handler（reply 与 catalog 广播已发出，
      // 下次进页面或启动路径会重试），仅 warn 留痕供排查。
      console.warn('[remote-config] refresh remote providers failed:', e instanceof Error ? e.message : String(e))
    }
    return true
  }

  // quota presets 合并视图（基线 ⊕ 远程；前端缓存 + 聊天面板/设置页消费）
  private handleListQuotaPresets(
    ws: WsType,
    msg: Extract<ClientMessage, { type: 'config.listQuotaPresets' }>,
  ): boolean {
    this.ctx.reply(ws, msg.id, 'config.quotaPresets', { presets: listQuotaPresets() })
    return true
  }

  private async handleSetProvider(ws: WsType, msg: Extract<ClientMessage, { type: 'config.setProvider' }>): Promise<boolean> {
    const { providerId, ...data } = msg.payload
    const setResult = await this.ctx.configService.setProvider(providerId, data as Parameters<IConfigService['setProvider']>[1])
    // quotaAutoEnabled（新增即默认同意写成功）随 reply 回传——前端 toast 依据，不实报告禁止
    this.ctx.reply(ws, msg.id, 'config.providerUpdated', {
      providerId,
      ...(setResult.quotaAutoEnabled ? { quotaAutoEnabled: true } : {}),
    })
    this.ctx.broadcastProviderList()
    this.mirrorAfterMutation()
    reconcileDefaultModelAfterProviderChange(this.ctx, 'provider-updated', setResult.newDefault)
    return true
  }

  private async handleDeleteProvider(ws: WsType, msg: Extract<ClientMessage, { type: 'config.deleteProvider' }>): Promise<boolean> {
    const delResult = await this.ctx.configService.deleteProvider(msg.payload.providerId)
    this.ctx.reply(ws, msg.id, 'config.providerUpdated', { providerId: msg.payload.providerId, deleted: true })
    this.ctx.broadcastProviderList()
    this.mirrorAfterMutation()
    reconcileDefaultModelAfterProviderChange(this.ctx, 'provider-deleted', delResult.newDefault)
    return true
  }

  // wave4 C1：provider 启用切换走 toggleProviderEnabled（写 enabledModels 白名单），
  // 替代旧 setProvider({enabled})。reply config.providerUpdated + broadcastProviderList
  // （wave2 双源聚合 + deriveEnabled 派生新启用状态）+ newDefault 广播（边界2 default 重选）。
  private handleToggleProviderEnabled(
    ws: WsType,
    msg: Extract<ClientMessage, { type: 'config.toggleProviderEnabled' }>,
  ): boolean {
    const { providerId, enabled } = msg.payload
    const toggleResult = this.ctx.configService.toggleProviderEnabled(providerId, enabled)
    this.ctx.reply(ws, msg.id, 'config.providerUpdated', { providerId })
    this.ctx.broadcastProviderList()
    this.mirrorAfterMutation()
    reconcileDefaultModelAfterProviderChange(this.ctx, 'provider-updated', toggleResult.newDefault)
    return true
  }

  // wave4 IF3：按体系移除 provider。catalog 清凭据/override/残留（不删 pi 定义），
  // custom 删条目 + 清残留。reply config.providerUpdated + broadcastProviderList +
  // newDefault 广播（custom 分支 removeProvider 内 default 重选）。
  private async handleRemoveProviderByKind(
    ws: WsType,
    msg: Extract<ClientMessage, { type: 'config.removeProviderByKind' }>,
  ): Promise<boolean> {
    const { providerId, kind } = msg.payload
    const removeResult = await this.ctx.configService.removeProviderByKind(providerId, kind)
    this.ctx.reply(ws, msg.id, 'config.providerUpdated', { providerId, deleted: true })
    this.ctx.broadcastProviderList()
    this.mirrorAfterMutation()
    reconcileDefaultModelAfterProviderChange(this.ctx, 'provider-deleted', removeResult.newDefault)
    return true
  }

  // ── provider-instances 设计：实例 CRUD 四 RPC（api.md 读写面定稿）──
  // reply 统一复用 config.providerUpdated 帧（与 setProvider/deleteProvider 同型）；
  // create 的 providerId = runtime 三源占用判定生成的实际 id（UI 展示实际结果）。
  // 结构化拒绝（ok:false）→ sendError 透传拒绝原因（拒绝时零文件变更，R2/R10/R12）。
  // 删除链步骤 ⑦（zcode 镜像重同步）= mirrorAfterMutation；步骤 ⑧（广播）=
  // broadcastProviderList + reconcile（与 setProvider/deleteProvider 收尾同型）。
  /** 结构化拒绝时发 error envelope 并返回 false；成功时返回 true（类型谓词窄化 result 供后续 reply 消费）。 */
  private replyInstanceResult(
    ws: WsType,
    msgId: string | undefined,
    result: { ok: true; id: string } | { ok: false; code: string; reason: string },
  ): result is { ok: true; id: string } {
    if (!result.ok) {
      this.ctx.sendError(ws, result.code, result.reason, msgId)
      return false
    }
    return true
  }

  private async handleCreateProviderInstance(
    ws: WsType,
    msg: Extract<ClientMessage, { type: 'config.providerInstances.create' }>,
  ): Promise<boolean> {
    const payload = msg.payload as { instanceOf?: unknown } | undefined
    if (typeof payload?.instanceOf !== 'string' || payload.instanceOf === '') {
      this.ctx.sendError(ws, 'invalid_payload', 'config.providerInstances.create requires a non-empty "instanceOf" string', msg.id)
      return true
    }
    const result = await this.ctx.configService.createProviderInstance(payload as unknown as Parameters<IConfigService['createProviderInstance']>[0])
    if (!this.replyInstanceResult(ws, msg.id, result)) return true
    this.ctx.reply(ws, msg.id, 'config.providerUpdated', { providerId: result.id })
    this.ctx.broadcastProviderList()
    this.mirrorAfterMutation()
    reconcileDefaultModelAfterProviderChange(this.ctx, 'provider-updated')
    return true
  }

  private async handleUpdateProviderInstance(
    ws: WsType,
    msg: Extract<ClientMessage, { type: 'config.providerInstances.update' }>,
  ): Promise<boolean> {
    const payload = msg.payload as { providerId?: unknown } | undefined
    if (typeof payload?.providerId !== 'string' || payload.providerId === '') {
      this.ctx.sendError(ws, 'invalid_payload', 'config.providerInstances.update requires a non-empty "providerId" string', msg.id)
      return true
    }
    const { providerId, ...patch } = payload as { providerId: string } & Parameters<IConfigService['updateProviderInstance']>[1]
    const result = await this.ctx.configService.updateProviderInstance(providerId, patch)
    if (!this.replyInstanceResult(ws, msg.id, result)) return true
    this.ctx.reply(ws, msg.id, 'config.providerUpdated', { providerId })
    this.ctx.broadcastProviderList()
    this.mirrorAfterMutation()
    reconcileDefaultModelAfterProviderChange(this.ctx, 'provider-updated')
    return true
  }

  private async handleDeleteProviderInstance(
    ws: WsType,
    msg: Extract<ClientMessage, { type: 'config.providerInstances.delete' }>,
  ): Promise<boolean> {
    const providerId = (msg.payload as { providerId?: unknown } | undefined)?.providerId
    if (typeof providerId !== 'string' || providerId === '') {
      this.ctx.sendError(ws, 'invalid_payload', 'config.providerInstances.delete requires a non-empty "providerId" string', msg.id)
      return true
    }
    // 删除链单点编排（api.md ①→⑧）：①-⑥ 在 service，⑦ 镜像 + ⑧ 广播在本收尾。
    const delResult = await this.ctx.configService.deleteProviderInstance(providerId)
    this.ctx.reply(ws, msg.id, 'config.providerUpdated', { providerId, deleted: true })
    this.ctx.broadcastProviderList()
    this.mirrorAfterMutation()
    reconcileDefaultModelAfterProviderChange(this.ctx, 'provider-deleted', delResult.newDefault)
    return true
  }

  private async handleSetProviderInstanceEnabled(
    ws: WsType,
    msg: Extract<ClientMessage, { type: 'config.providerInstances.setEnabled' }>,
  ): Promise<boolean> {
    const payload = msg.payload as { providerId?: unknown; enabled?: unknown } | undefined
    if (typeof payload?.providerId !== 'string' || payload.providerId === '' || typeof payload.enabled !== 'boolean') {
      this.ctx.sendError(ws, 'invalid_payload', 'config.providerInstances.setEnabled requires "providerId" string and "enabled" boolean', msg.id)
      return true
    }
    const result = await this.ctx.configService.setProviderInstanceEnabled(payload.providerId, payload.enabled)
    if (!this.replyInstanceResult(ws, msg.id, result)) return true
    // R1：停用不删定义与凭据。default 承载被停用实例时 service 已显式重选并写回
    // settings.json，newDefault 直接进广播（不读盘）；无重选（实例不是承载者 / 无候选）
    // 时回落 getDefaultModel 兜底。
    this.ctx.reply(ws, msg.id, 'config.providerUpdated', { providerId: payload.providerId })
    this.ctx.broadcastProviderList()
    this.mirrorAfterMutation()
    reconcileDefaultModelAfterProviderChange(this.ctx, 'provider-updated', result.newDefault)
    return true
  }

  // I3 契约：names 必须是字符串数组，非法 payload → sendError invalid_payload（对齐 D10 错误 envelope）
  private handleCheckEnvVars(ws: WsType, msg: Extract<ClientMessage, { type: 'config.checkEnvVars' }>): boolean {
    const names = msg.payload.names
    if (!Array.isArray(names) || names.some(n => typeof n !== 'string')) {
      this.ctx.sendError(ws, 'invalid_payload', 'names 必须是字符串数组')
      return true
    }
    const results = this.ctx.configService.checkEnvVars(names)
    this.ctx.reply(ws, msg.id, 'config.envVarsChecked', { results })
    return true
  }

  /**
   * 回显 provider 已存 API Key（2026-10-18，编辑体眼睛按钮按需拉取）。
   *
   * 安全红线：只对 api_key 形态生效——auth.json 里 type !== 'api_key'（OAuth）的凭据
   * **绝不回显**，OAuth token 永不出协议（与 config.hasOAuth 同红线）。本 RPC 为用户
   * 显式点击触发的单次读取，不随 provider 列表/广播下发（避免密钥常驻前端）。
   *
   * 读取走 resolver 唯一通道的 raw 形态（C-proc-14，禁在 handler 里自建第二套源优先级链）：
   * - 源优先级与常规解析一致（auth.json → models.json），由 resolver 的 sources 数组单点声明；
   * - **原值回显**：`$ENV` 引用不解析成明文（回显即所存值，直接保存不会把引用改成明文）；
   * - auth.json 是 oauth 时限下不可回显且不回落（不显示 models.json 的历史残留值）。
   * 无凭据则 available:false（UI 以 toast 反馈，不写保存条）；读取异常交给 server 层统一错误包。
   *
   * 明文凭据 carve-out 与其可达性裁决（remote token 持有者可调用，已接受）见 ADR-0144；
   * 行为红线（oauth 不回落 / `$ENV` 原值）见 resolver 单测。
   */
  private async handleRevealProviderApiKey(
    ws: WsType,
    msg: Extract<ClientMessage, { type: 'config.revealProviderApiKey' }>,
  ): Promise<boolean> {
    // 先于解引用判 payload 存在性（畸形帧 payload: undefined/null 走 invalid_payload，
    // 而不是抛 TypeError 落 handler_error）——SS-8。
    const providerId = (msg.payload as { providerId?: unknown } | undefined)?.providerId
    // 入站校验（对齐 handleCheckEnvVars 的 invalid_payload 先例）：providerId 直入
    // resolver 的 auth.json 查表，非法值不静默吞。
    if (typeof providerId !== 'string' || providerId === '') {
      this.ctx.sendError(ws, 'invalid_payload', 'providerId 必须是非空字符串', msg.id)
      return true
    }
    const revealed = await this.ctx.providerCredentialResolver.resolveProviderApiKeyRaw(providerId)
    this.ctx.reply(ws, msg.id, 'config.providerApiKeyRevealed', revealed
      ? { available: true, apiKey: revealed.apiKey, source: revealed.source }
      : { available: false })
    return true
  }

  // W1 迁移功能：检测本机其他 agent（Claude/Codex/Pi/ZCode）的 skill/agent 配置目录。
  // 只读检测（不读文件内容），reply 检测结果数组。无副作用，无需广播。
  private handleDetectSources(ws: WsType, msg: Extract<ClientMessage, { type: 'config.detectSources' }>): boolean {
    const sources = this.ctx.configService.detectSources()
    this.ctx.reply(ws, msg.id, 'config.sourcesDetected', { sources })
    return true
  }

  // wave 2：列出内置 provider 模板（import generated JSON，无参只读）。reply config.builtinProviders。
  private handleListBuiltinProviders(
    ws: WsType,
    msg: Extract<ClientMessage, { type: 'config.listBuiltinProviders' }>,
  ): boolean {
    this.ctx.reply(ws, msg.id, 'config.builtinProviders', { providers: this.ctx.configService.listBuiltinProviders() })
    return true
  }

  // W2 迁移：Step1 预览从其他 agent 源导入的 provider 列表（脱敏，apiKey 不进前端）。
  // result 可能是 { importId, preview }（成功）或 { error }（源未安装等），reply 原样转发。
  // 前端按有无 error 字段判断成败。无广播（按需 RPC，apply 后才广播 provider 列表）。
  // W1：payload 字段校验——source 必须是已知 ProviderSource，否则 sendError。
  private handlePreviewImportProviders(
    ws: WsType,
    msg: Extract<ClientMessage, { type: 'config.previewImportProviders' }>,
  ): boolean {
    const source = msg.payload?.source
    const VALID_SOURCES: ProviderSource[] = ['pi', 'zcode', 'codex', 'claude']
    if (typeof source !== 'string' || !VALID_SOURCES.includes(source as ProviderSource)) {
      this.ctx.sendError(ws, 'invalid_payload', 'config.previewImportProviders requires a valid "source" (pi|zcode|codex|claude)', msg.id)
      return true
    }
    const result = this.ctx.configService.previewImportProviders(source as ProviderSource)
    this.ctx.reply(ws, msg.id, 'config.providersPreviewed', result)
    return true
  }

  // W2 迁移：Step2 应用导入（写 models.json）。result 可能是 { result }（成功）或 { error }（缓存过期等）。
  // apply 成功后广播 provider 列表（与 setProvider/deleteProvider 对称，让所有 panel 同步新增的 provider）。
  // W1：payload 字段校验——importId 必须是字符串，selectedIds 必须是字符串数组，否则 sendError。
  private async handleApplyImportProviders(
    ws: WsType,
    msg: Extract<ClientMessage, { type: 'config.applyImportProviders' }>,
  ): Promise<boolean> {
    const importId = msg.payload?.importId
    const selectedIds = msg.payload?.selectedIds
    if (typeof importId !== 'string' || !importId.trim() ||
        !Array.isArray(selectedIds) || !selectedIds.every((id: unknown) => typeof id === 'string')) {
      this.ctx.sendError(ws, 'invalid_payload', 'config.applyImportProviders requires a non-empty "importId" string and "selectedIds" string array', msg.id)
      return true
    }
    const result = await this.ctx.configService.applyImportProviders(importId, selectedIds as string[])
    this.ctx.reply(ws, msg.id, 'config.providersImported', result)
    // 仅成功时广播（result 有 result 字段 = 成功；有 error 字段 = 失败，不广播）
    if ('result' in result) {
      this.ctx.broadcastProviderList()
      this.mirrorAfterMutation()
      // 导入后重选 defaultModel：不传 newDefault → reconcile 自动走 getDefaultModel 兜底
      //（内部 findValidDefaultModel + wasFixed:true 时写回 settings.json）。
      reconcileDefaultModelAfterProviderChange(this.ctx, 'provider-updated')
      // D9（pi-evolution-consistency-and-project-switcher §3.3）：导入成功后 fire-and-forget
      // 刷新远程模型目录（overlay 通道）——导入的 catalog provider 此刻才进 listProviders，
      // 不刷则其模型列表停留在快照（「导入后模型列表不新鲜」的原始场景）。完成后广播新列表
      //（与 config.refreshProviderCatalogs case 的 refresh→broadcast 模式同构）；不阻塞导入
      // reply，失败仅日志（refresh 自身 4s 超时 fail-safe，导入主语义已成功，失败可重进页面重试）。
      void this.ctx.configService.refreshProviderCatalogs()
        .then(() => { this.ctx.broadcastProviderList()
          this.mirrorAfterMutation() })
        .catch((e: unknown) => {
          console.warn('[settings-handler] applyImportProviders: provider catalog refresh failed:', e)
        })
    }
    return true
  }
}
