/**
 * message-bus-bridge.ts —— MessageBusBridge（IF3/TC1）。
 *
 * plugin 系与 extension 系下行消息族 → core InternalEvent 的归一入口（AC8 + FR5）。
 * 构造注入 { source: PluginMessageSource; bus: InternalEventBus }（依赖注入，core 与
 * transport 解耦——不持有任何 ws-client 引用），构造即 subscribe(source)，dispose 时
 * unsubscribe（防 listener 翻倍，项目规则#2）。
 *
 * 映射表（IF3）：
 *   10 个 plugin 系：permissionRequest→plugin-permission-request；crashed→
 *     plugin-crashed；notification→plugin-notification；config→plugin-config-changed；
 *     messageDecoration→plugin-message-decoration；statusChange→plugin-status-change；
 *     uiRequest→ui-request；viewUpdate→extension-widget；
 *     headerActionUpdate→plugin:headerActionUpdate（plugin-header-action-modal-points
 *     点位帧，消费端 = HeaderActionStore 经 InternalEventBus 订阅）；
 *     commandRegistered→plugin-command-registered（命令注册广播，暂无 renderer
 *     消费方，登记转发保证未来可订阅）
 *   1 个 permission 终局帧（remote-use-mobile S5-V3）：permissionRequestResolved→
 *     plugin-permission-request-resolved（消费端 = permission-request-controller 撤窗，
 *     payload 缺 requestId 置空串、消费端回退按 pluginId 匹配）
 *   5 个 extension 系：widget/widgetGui→extension-widget；
 *     notify→extension-notify；ui_request→ui-request（与 plugin:uiRequest 归一）；
 *     requestsInvalidated→requests-invalidated
 *
 * payload 窄化契约（clarify Q1，runtime 实际生产形状逐一核实）：
 * - permissionRequest payload = { pluginId, permissions: string[], requestId }（activator
 *   形状，requestId 每次审批新生成）→ PermissionRequest：permissions 原样透传整个数组、
 *   requestId←payload 真值优先（前端按它精确撤窗），缺失（旧版广播）回退合成 perm_${pluginId}
 * - crashed payload = { pluginId, workerId, error } → { pluginId, error }
 * - notification payload = { pluginId, level, message } → NotificationPayload
 * - config payload = { pluginId, config } → { pluginId, config }
 * - messageDecoration payload 无 runtime 生产方（protocol 占位）→ 宽容窄化：object 且含
 *   messageId 即收，decoration 原样透传
 * - statusChange payload = { pluginId, oldStatus, newStatus }（hot-reload 形状）
 *   → status←newStatus（∈ PluginStatus 才收）
 * - uiRequest payload = { requestId, pluginId, method, ...params } → DialogRequest：
 *   kind←method（select/confirm/input）
 * - extension 系消息 wire 无 pluginId → 统一置 ''；widget viewId←widgetKey、
 *   guiTree←lines（widget）或 [gui]（widgetGui，gui:null 保留清除语义）；
 *   notify message/level 保留
 * - extension.ui_request method 可超界（editor）→ kind 兜底 'input' + 原始 method 经
 *   DialogRequest 索引签名保留（request.method 不丢信息，s4 适配层可恢复）
 *
 * 1 个「已知不归一」型（handler = ignoreFrame，返回 undefined）：plugin:event——消费方在
 *   bridge 之外独立订阅 WS global 通道（settings/transport.ts onPluginEvent），bridge
 *   再转发只会造出无订阅者的死事件或与既有消费方双重处理。登记仅为让它脱离
 *   unknown 路径（source filter 对 plugin:* 前缀全放行，不登记则每次触发打一条
 *   error 噪音），行为 = 安全忽略（不 emit 任何事件）。
 *
 * ERR2（C2 契约）：未知 type → error（'unknown message type: <type>'）；payload 解析
 * 失败 → error（'<type> payload parse failed: ...'）。两条路径都不静默吞。
 */
import type { InternalEvent } from './types'
import type { InternalEventBus } from './internal-event-bus'
import type { PluginMessageSource, IncomingPluginMessage } from './plugin-message-source'
import { COMPOSER_TRAY_PLACEMENT } from './content-slot-registry'
import { PENDING_UI_TERMINATION_REASONS, isPendingUiTerminationReason, pluginViewScopeFromWire } from '@taiji/shared'
import type { PendingUiTerminationReason } from '@taiji/shared'

// ── 窄化工具（模块私有，不 export）────────────────────────────────

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function asString(v: unknown): string | null {
  return typeof v === 'string' ? v : null
}

function asOptionalString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

function asStringArray(v: unknown): string[] | null {
  return Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null
}

/** 事件级 sessionId 传播：msg.sessionId ?? payload.sessionId（string 才收）。 */
function resolveSessionId(msg: IncomingPluginMessage, payload: Record<string, unknown> | null): string | undefined {
  return asOptionalString(msg.sessionId) ?? (payload ? asOptionalString(payload.sessionId) : undefined)
}

const PLUGIN_STATUS_VALUES = new Set(['discovered', 'loaded', 'active', 'inactive', 'crashed'])

// ── plugin:* 窄化检查（返回 InternalEvent | null，null=解析失败；数量以 PLUGIN_HANDLERS 为准）──

function parsePermissionRequest(msg: IncomingPluginMessage): InternalEvent | null {
  const payload = asRecord(msg.payload)
  if (!payload) return null
  const pluginId = asString(payload.pluginId)
  if (pluginId === null) return null
  const permissions = asStringArray(payload.permissions)
  if (permissions === null) return null
  return {
    kind: 'plugin-permission-request',
    sessionId: resolveSessionId(msg, payload),
    request: {
      pluginId,
      permissions,
      // payload 真值优先（runtime 每次审批新生成，前端按它精确撤窗）；缺失（旧版
      // 广播）回退合成 perm_${pluginId}——消费端 expired 匹配对两形态均幂等兼容
      requestId: asOptionalString(payload.requestId) ?? `perm_${pluginId}`,
    },
  }
}

/**
 * plugin:permissionRequestResolved 解析检查（remote-use-mobile S5-V3 审批终局帧）。
 * payload = { pluginId, requestId, approved }（activator 形状，与开窗 request 广播
 * 同源 requestId）。宽容窄化对齐 expired 消费端兼容链：requestId 缺失/非 string 置
 * 空串（消费端空 requestId 回退按 pluginId 匹配，不在此合成伪 id——合成值不匹配任何
 * 挂起弹窗，等价丢弃且掩盖形状缺陷）；approved 非 boolean 时整包拒绝（布尔是唯一
 * 撤窗无关字段，坏形状不值得宽容）。
 */
function parsePermissionRequestResolved(msg: IncomingPluginMessage): InternalEvent | null {
  const payload = asRecord(msg.payload)
  if (!payload) return null
  const pluginId = asString(payload.pluginId)
  const approved = payload.approved
  if (pluginId === null || typeof approved !== 'boolean') return null
  return {
    kind: 'plugin-permission-request-resolved',
    sessionId: resolveSessionId(msg, payload),
    resolved: {
      pluginId,
      requestId: asOptionalString(payload.requestId) ?? '',
      approved,
    },
  }
}

function parseCrashed(msg: IncomingPluginMessage): InternalEvent | null {
  const payload = asRecord(msg.payload)
  if (!payload) return null
  const pluginId = asString(payload.pluginId)
  const error = asOptionalString(payload.error)
  if (pluginId === null) return null
  return { kind: 'plugin-crashed', pluginId, error: error ?? '' }
}

function parseNotification(msg: IncomingPluginMessage): InternalEvent | null {
  const payload = asRecord(msg.payload)
  if (!payload) return null
  const pluginId = asString(payload.pluginId)
  const message = asString(payload.message)
  if (pluginId === null || message === null) return null
  const notification: { pluginId: string; message: string; [key: string]: unknown } = {
    pluginId,
    message,
    ...(asOptionalString(payload.level) !== undefined ? { level: payload.level } : {}),
  }
  return { kind: 'plugin-notification', sessionId: resolveSessionId(msg, payload), notification }
}

function parseConfigChanged(msg: IncomingPluginMessage): InternalEvent | null {
  const payload = asRecord(msg.payload)
  if (!payload) return null
  const pluginId = asString(payload.pluginId)
  if (pluginId === null) return null
  return { kind: 'plugin-config-changed', pluginId, config: payload.config }
}

function parseMessageDecoration(msg: IncomingPluginMessage): InternalEvent | null {
  const payload = asRecord(msg.payload)
  if (!payload) return null
  const messageId = asString(payload.messageId)
  if (messageId === null) return null
  return {
    kind: 'plugin-message-decoration',
    sessionId: resolveSessionId(msg, payload),
    decoration: { messageId, decoration: payload.decoration },
  }
}

function parseStatusChange(msg: IncomingPluginMessage): InternalEvent | null {
  const payload = asRecord(msg.payload)
  if (!payload) return null
  const pluginId = asString(payload.pluginId)
  if (pluginId === null) return null
  const newStatus = asOptionalString(payload.newStatus) ?? asOptionalString(payload.status)
  if (newStatus === undefined || !PLUGIN_STATUS_VALUES.has(newStatus)) return null
  return { kind: 'plugin-status-change', pluginId, status: newStatus as 'discovered' | 'loaded' | 'active' | 'inactive' | 'crashed' }
}

/**
 * plugin:commandRegistered 解析检查（命令注册下行广播，命令注册表每条登记后广播）。
 * payload = CommandRegistration（runtime commands-api 形状）：pluginId / commandId 必带
 * （缺 → null → parse-failed error）；handlerId / workerId / registeredAt 是 runtime
 * 内部簿记字段（通道归属校验、注册时点），窄化时不进 renderer 事件。当前无 renderer
 * 消费方——登记转发保证未来消费方经 InternalEventBus 正常订阅（不登记会落未知类型
 * 路径打 bus error）。
 */
function parseCommandRegistered(msg: IncomingPluginMessage): InternalEvent | null {
  const payload = asRecord(msg.payload)
  if (!payload) return null
  const pluginId = asString(payload.pluginId)
  const commandId = asString(payload.commandId)
  if (pluginId === null || commandId === null) return null
  const title = asOptionalString(payload.title)
  const category = asOptionalString(payload.category)
  const keybinding = asOptionalString(payload.keybinding)
  const when = asOptionalString(payload.when)
  const timeoutMs = typeof payload.timeoutMs === 'number' ? payload.timeoutMs : undefined
  return {
    kind: 'plugin-command-registered',
    command: {
      pluginId,
      commandId,
      ...(title !== undefined ? { title } : {}),
      ...(category !== undefined ? { category } : {}),
      ...(keybinding !== undefined ? { keybinding } : {}),
      ...(when !== undefined ? { when } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    },
  }
}

const DIALOG_KINDS = new Set(['select', 'confirm', 'input'])

function parseUiRequest(msg: IncomingPluginMessage): InternalEvent | null {
  const payload = asRecord(msg.payload)
  if (!payload) return null
  const requestId = asString(payload.requestId)
  const pluginId = asOptionalString(payload.pluginId) ?? ''
  if (requestId === null) return null
  const method = asOptionalString(payload.method) ?? 'input'
  const kind = DIALOG_KINDS.has(method) ? (method as 'select' | 'confirm' | 'input') : 'input'
  // method 超界（如 editor）时 kind 兜底 'input'，原始 method 经索引签名保留（s4 适配层可恢复）。
  const request: { requestId: string; pluginId: string; kind: 'select' | 'confirm' | 'input'; title?: string; [key: string]: unknown } = {
    ...payload,
    requestId,
    pluginId,
    kind,
    title: asOptionalString(payload.title),
    method,
  }
  return { kind: 'ui-request', sessionId: resolveSessionId(msg, payload), request }
}

/**
 * plugin:viewUpdate 窄化检查（s3 链路，MF-1 修复；U2 scope 形态检查）。
 *
 * runtime plugin-rpc-setup.ts handleViewUpdate 广播 payload 形状：
 * { sessionId | mountId, viewId, pluginId, guiTree, updatedAt, generation, placement?, meta? }
 * （guiTree 为 GuiComponent[]；归属二选一，形态检查复用 shared pluginViewScopeFromWire——
 * 都缺或都给 / 字段非 string → null，parse-failed error 事件，ERR2 不静默吞）。
 * 与 extension:widget 同事件（extension-widget）：ViewHostStore 消费按 scope 分区更新，
 * guiTree 结构化数组直存（窄化规则同 widgetGui——isGuiComponent 校验 + string 行包装）。
 * placement/meta 透传（composer-tray-protocol D1/D7）：章由 runtime views-api 按插件清单
 * 声明盖印随帧携带（存储资格制的产物），本层无声明知识、只透传；meta 形状由渲染端窄化。
 */
function parseViewUpdate(msg: IncomingPluginMessage): InternalEvent | null {
  const payload = asRecord(msg.payload)
  if (!payload) return null
  const viewId = asString(payload.viewId)
  const pluginId = asOptionalString(payload.pluginId) ?? ''
  const guiTree = Array.isArray(payload.guiTree) ? payload.guiTree : null
  const scope = pluginViewScopeFromWire(payload)
  if (viewId === null || guiTree === null || scope === null) return null
  const generation = typeof payload.generation === 'number' ? payload.generation : undefined
  const placement = asOptionalString(payload.placement)
  return {
    kind: 'extension-widget',
    ...(scope.kind === 'session' ? { sessionId: scope.sessionId } : { mountId: scope.mountId }),
    widget: {
      viewId,
      pluginId,
      guiTree,
      ...(generation !== undefined ? { generation } : {}),
      ...(placement !== undefined ? { placement } : {}),
      ...(payload.meta !== undefined ? { meta: payload.meta } : {}),
    },
  }
}

// ── plugin-header-action-modal-points 帧检查（AP-1）────────────────────

/**
 * plugin:headerActionUpdate 解析检查（AP-1 徽标更新帧）。
 * payload = { pluginId, headerActionId, sessionId, badge?, tooltip?, disabled?, hidden? }。
 * sessionId 必带（AP-1 契约：渲染端按 (sessionId, headerActionId) 写会话分区；
 * 缺 → null 检查失败丢弃 + error）。badge ≤4 字符的截断由渲染端承担，检查存原文。
 */
export function parseHeaderActionUpdate(msg: IncomingPluginMessage): InternalEvent | null {
  const payload = asRecord(msg.payload)
  if (!payload) return null
  const pluginId = asString(payload.pluginId)
  const headerActionId = asString(payload.headerActionId)
  const sessionId = asString(payload.sessionId)
  if (pluginId === null || headerActionId === null || sessionId === null) return null
  return {
    kind: 'plugin:headerActionUpdate',
    headerAction: {
      pluginId,
      headerActionId,
      sessionId,
      badge: asOptionalString(payload.badge),
      tooltip: asOptionalString(payload.tooltip),
      disabled: typeof payload.disabled === 'boolean' ? payload.disabled : undefined,
      hidden: typeof payload.hidden === 'boolean' ? payload.hidden : undefined,
    },
  }
}

// ── 5 个 extension:* 窄化检查（pluginId 一律 ''，wire 无该字段）──────

/**
 * extension:widget / extension:widgetGui 窄化检查。
 *
 * placement 盖印（composer-tray-protocol D1）：扩展 setWidget 写入点统一盖印
 * 'composer.tray'（COMPOSER_TRAY_PLACEMENT）——API 即声明（扩展无清单，setWidget 即
 * 托盘位声明）。本函数是标记通道（extension:widget/widgetGui）到 ViewHostStore 的
 * 桥接层唯一入口，两分支（纯文本 widget / 结构化 widgetGui）同盖一枚章；插件通道
 * （plugin:viewUpdate）的章由 runtime 按清单声明盖印（parseViewUpdate 透传），两通道
 * 盖印各归其源，本层不区分 viewId 归属。
 */
function parseExtensionWidget(msg: IncomingPluginMessage): InternalEvent | null {
  const payload = asRecord(msg.payload)
  if (!payload) return null
  const widgetKey = asString(payload.widgetKey)
  if (widgetKey === null) return null
  if (msg.type === 'extension:widget') {
    const lines = asStringArray(payload.lines)
    if (lines === null) return null
    return {
      kind: 'extension-widget',
      sessionId: resolveSessionId(msg, payload),
      widget: { viewId: widgetKey, pluginId: '', guiTree: lines, placement: COMPOSER_TRAY_PLACEMENT },
    }
  }
  // extension:widgetGui —— gui 为 null 时保留清除语义（[null] 进 guiTree，消费端据此删条目）。
  // meta（v1.1 wire 的 widget 宿主元数据）透传，ViewHostStore 窄化后供托盘 widget 面板 head 渲染。
  if (!('gui' in payload)) return null
  return {
    kind: 'extension-widget',
    sessionId: resolveSessionId(msg, payload),
    widget: { viewId: widgetKey, pluginId: '', guiTree: [payload.gui], meta: payload.meta, placement: COMPOSER_TRAY_PLACEMENT },
  }
}

function parseExtensionNotify(msg: IncomingPluginMessage): InternalEvent | null {
  const payload = asRecord(msg.payload)
  if (!payload) return null
  const message = asString(payload.message)
  if (message === null) return null
  const notification: { pluginId: string; message: string; [key: string]: unknown } = {
    pluginId: '',
    message,
    ...(asOptionalString(payload.level) !== undefined ? { level: payload.level } : {}),
  }
  return { kind: 'extension-notify', sessionId: resolveSessionId(msg, payload), notification }
}

/** extension:requestsInvalidated —— 挂起 UI 请求失效广播（P2-2 失效链：requestIds 逐条移除） */
function parseExtensionRequestsInvalidated(msg: IncomingPluginMessage): InternalEvent | null {
  const payload = asRecord(msg.payload)
  if (!payload) return null
  const requestIds = asStringArray(payload.requestIds)
  if (requestIds === null) return null
  // 值域守卫归一（对齐 isResyncReason 先例）：词表外/缺省不猜原因、不造词表外字面量，
  // 显式降级到 'unspecified' 并 warn 留痕（invalidate 本体只看 requestIds，不受影响）。
  const rawReason = payload.reason
  let reason: PendingUiTerminationReason
  if (isPendingUiTerminationReason(rawReason)) {
    reason = rawReason
  } else {
    reason = PENDING_UI_TERMINATION_REASONS.unspecified
    console.warn(`[message-bus-bridge] extension:requestsInvalidated reason out of vocabulary (${String(rawReason)}) → normalized to '${reason}'`)
  }
  return {
    kind: 'requests-invalidated',
    sessionId: resolveSessionId(msg, payload),
    requestIds,
    reason,
  }
}

function parseExtensionUiRequest(msg: IncomingPluginMessage): InternalEvent | null {
  const payload = asRecord(msg.payload)
  if (!payload) return null
  const requestId = asString(payload.requestId)
  if (requestId === null) return null
  // pi1-disposition-chat-flow D6③：extension.dialog 帧的判别字段 = dialogKind（taiji 词表，
  // event-adapter 翻译点已消化 pi method）；原始字段透传（索引签名），kind 归一规则保持
  // （select/confirm/input 之外如 editor → 兜底 'input'）。
  const dialogKind = asOptionalString(payload.dialogKind) ?? 'input'
  const kind = DIALOG_KINDS.has(dialogKind) ? (dialogKind as 'select' | 'confirm' | 'input') : 'input'
  const request: { requestId: string; pluginId: string; kind: 'select' | 'confirm' | 'input'; title?: string; [key: string]: unknown } = {
    ...payload,
    requestId,
    pluginId: '',
    kind,
    title: asOptionalString(payload.title),
    dialogKind,
  }
  return { kind: 'ui-request', sessionId: resolveSessionId(msg, payload), request }
}

// ── MessageBusBridge ───────────────────────────────────────────────

/**
 * 「已知不归一」帧的安全忽略（返回 undefined，与 null 的 parse-failed 语义区分）。
 * 三型消费方均在 bridge 之外独立订阅 WS global 通道（见文件头「已知不归一」节），
 * payload 校验/消费归那些订阅点，bridge 不做第二次解释。
 */
function ignoreFrame(_msg: IncomingPluginMessage): undefined {
  return undefined
}

const PLUGIN_HANDLERS: Record<string, (msg: IncomingPluginMessage) => InternalEvent | null | undefined> = {
  'plugin:permissionRequest': parsePermissionRequest,
  'plugin:permissionRequestResolved': parsePermissionRequestResolved,
  'plugin:crashed': parseCrashed,
  'plugin:notification': parseNotification,
  'plugin:config': parseConfigChanged,
  'plugin:messageDecoration': parseMessageDecoration,
  'plugin:statusChange': parseStatusChange,
  'plugin:uiRequest': parseUiRequest,
  'plugin:viewUpdate': parseViewUpdate,
  'plugin:headerActionUpdate': parseHeaderActionUpdate,
  'plugin:commandRegistered': parseCommandRegistered,
  // 「已知不归一」型（见 ignoreFrame）：登记脱离 unknown 路径，bridge 侧不转发
  'plugin:event': ignoreFrame,
}

const EXTENSION_HANDLERS: Record<string, (msg: IncomingPluginMessage) => InternalEvent | null> = {
  'extension:widget': parseExtensionWidget,
  'extension:widgetGui': parseExtensionWidget,
  'extension:notify': parseExtensionNotify,
  'extension:requestsInvalidated': parseExtensionRequestsInvalidated,
  'extension.dialog': parseExtensionUiRequest,
}

/**
 * extension:* 下行进 bridge 的精确白名单（renderer-deepening D10② SSOT）。
 * 从 EXTENSION_HANDLERS keys 派生——新增 handler 自动进白名单，壳的 source filter
 * import 同一份（此前壳持手抄数组靠注释对齐，双写必漂移）。plugin:* 前缀全放行、
 * 其余 extension:* 由 source filter 静默丢弃的职责边界不变（见壳 useExtensionHostBridge）。
 */
export const EXTENSION_BRIDGE_TYPES: readonly string[] = Object.keys(EXTENSION_HANDLERS)

/**
 * plugin 系 bridge 消费类型清单（PLUGIN_HANDLERS keys 派生，导出形态对齐
 * EXTENSION_BRIDGE_TYPES）。消费方 = plugin-downlink-contract 对账测试：断言
 * @taiji/shared 的 PLUGIN_DOWNLINK_TYPES（wire SSOT 全集）每个类型被本表登记
 * （或在测试内登记的专用消费方豁免清单内）——runtime 新增下行广播类型而 bridge
 * 漏登记时测试红（曾漏形态：帧落未知类型 error 路径打 bus error）。
 */
export const PLUGIN_BRIDGE_TYPES: readonly string[] = Object.keys(PLUGIN_HANDLERS)

export class MessageBusBridge {
  private readonly bus: InternalEventBus
  private unsubscribe: (() => void) | null = null

  constructor(deps: { source: PluginMessageSource; bus: InternalEventBus }) {
    this.bus = deps.bus
    this.unsubscribe = deps.source.subscribe((msg) => this.handleMessage(msg))
  }

  /** 归一分发一条下行消息。未知 type / payload 解析失败 → error 事件（ERR2，不静默吞）；
   *  handler 返回 undefined（「已知不归一」型）→ 安全忽略，不 emit 任何事件。 */
  private handleMessage(msg: IncomingPluginMessage): void {
    const handler = PLUGIN_HANDLERS[msg.type] ?? EXTENSION_HANDLERS[msg.type]
    if (!handler) {
      this.bus.emit({ kind: 'error', source: msg.type, message: `unknown message type: ${msg.type}` })
      return
    }
    const event = handler(msg)
    if (event === undefined) return
    if (event === null) {
      this.bus.emit({ kind: 'error', source: msg.type, message: `${msg.type} payload parse failed: unparseable shape` })
      return
    }
    this.bus.emit(event)
  }

  /** 停止接收消息并解除订阅。幂等（重复调用安全）。 */
  dispose(): void {
    this.unsubscribe?.()
    this.unsubscribe = null
  }
}
