/**
 * btw-pending-bookkeeping —— btw 线 D8 终态机簿记（纯状态域：零订阅 / 零 transport / 零组件依赖）。
 *
 * 职责（一件事）：badge「待处理」态与挂起请求生命周期的单一数据源——两张模块级 reactive
 * 表（dialog 族渲染载荷 FIFO `dialogReqsBySessionId` / 失效行内提示 `expiredNoticeBySessionId`）
 * + 全部状态转移函数。
 * [W4b 回收提醒退场] 原第三张表 `reclaimReminderSessionIds`（D8 终态机第四行）随 btw.list
 * 退役删除：闲置回收机制已整体退役（ADR-0122），其最后一处 feed = btw.list 帧的
 * reclaimImminent 字段；该帧退役后集合恒空、setter 零调用方——死表不留（删除形态 =
 * 表 + setter + isBtwPending 的第三分量一并落）。
 * 模块级永驻，不依赖任何组件挂载（drawer 关着 badge 也准确）；reactive 形态供 badge/确认条
 * 在 computed/渲染内读取建立依赖。
 *
 * 依赖边界（层级约束：本模块必须保持在 useBtwTabData 之下、可被 store 层直接消费）：
 * 只 import vue / shared·ui 类型 + stores/extension-ui——不 import bus 订阅
 * （getExtensionBus）、dialog 转换（@taiji/ui shell-adapters 的 convertToDialogRequest /
 * createUiResponseTransport）与 stores/chat，上述任何一条依赖都会构成
 * store → composable/壳层 → stores/chat 的环。
 * 订阅壳（bus 事件 → 入账）与 transport 应答（respondBtwDialog——送达才出队）在
 * useBtwTabData；虚拟 key 清理登记（`btwSessionKeysByMain` 族）同在 useBtwTabData
 * （其处置链需要 stores/chat/workflow/subagent）。
 *
 * 入账：bus 'ui-request'（订阅壳 = useBtwTabData.ensureBtwPendingBookkeeping）写 dialog
 * 族渲染载荷（D8 请求范围 SSOT 五类——ask-user 富表单/scheduler 表单/plan 审批为
 * form∪planReview 帧，载荷本体在 extensionUIStore、不经本簿记；权限审批（ctx.ui.select）
 * 与 confirm·input·editor 为 select/confirm/input/editor 简单 dialog 帧，同通道不单设路由；
 * notify 不注册 pending、setStatus/setWidget 不产 ui_request 帧，方法集天然排除）；
 * 五类任一到达同时顶掉既有失效提示（表单重新可达）。
 * 出账（终态机清除支）：
 * - 应答：store 族在 extensionUIStore 出队（useExtensionUI.respond）；dialog 族走
 *   respondBtwDialog（useBtwTabData——送达才出队，未送达保持挂起可重试）；
 * - 失效：事件帧一路单入口 `invalidateBtwRequests`（bus 'requests-invalidated'——runtime
 *   终结广播的单一出口（非 respond 终结与 respond 跨端应答 reason='responded' 同帧型），
 *   订阅壳薄委托）：逐条撤下 dialog 渲染载荷；行内「请求已失效」提示只看非 respond 终结
 *   （reason='responded' 是另一本端已作答，不置失效提示）。
 *   store 族挂起的失效出账在 extensionUIStore（useExtensionUI invalidated 订阅
 *   removeRequest），不经本簿记。失效通道只有事件帧：runtime 单独重启（renderer 存活）时
 *   其 pending 内存表清零、空清单不广播失效帧，dialog 族遗留渲染载荷无失效通道——已接受
 *   形态（遗留确认条可见但应答送达失败保持挂起不误出账，新请求顶掉 / 用户 dismiss /
 *   线重开即消失；代价四要素登记见 plan-mode-audit-remediation 设计 D-B2-3）。
 *   `expiredNoticeBySessionId` 的写方形态：置位 = invalidateBtwRequests 单入口；清除 = 新请求
 *   顶掉（订阅壳入账时 clearBtwExpiredNotice）+ 用户 dismiss（clearBtwExpiredNotice）。
 * badge 待处理态派生公式（isBtwPending）= extensionUIStore 挂起请求非空 ∪ dialog FIFO
 * 非空（store 族与 dialog 族挂起各有其载体，无 id 镜像第二副本）。
 * 无超时语义：本簿记不含任何墙钟（D8——pi 源 dialog 无超时，plugin 超时撤窗契约不套用）。
 */
import { reactive } from 'vue'
import { EXTENSION_INTERACT_METHODS, PENDING_UI_TERMINATION_REASONS } from '@taiji/shared'
import type { InternalEvent } from '@taiji/core'
import type { DialogRequest } from '@taiji/ui/extension-host'
import { useExtensionUIStore } from '@/stores/extension-ui'

// D8 简单 dialog 方法集（权限审批 ctx.ui.select 同通道，不单设路由）——
// 引用 shared 单一源（禁本地手抄数组：shared 扩型时副本静默落后 → 新 dialog 不入账）
const BTW_DIALOG_METHODS: readonly string[] = EXTENSION_INTERACT_METHODS

/** dialog 族渲染载荷 FIFO（requestId dedup；确认条按 receivedAt 与 store 族合并排序） */
// taste:allow-no-data-owner W24-EX（btw-question M3-c 行内豁免，registry §4 ⑧ 已落定（2026-09-22））：dialog 族渲染载荷 FIFO（非 GUI 数据本体——GUI 呈现副本归确认条实例态）
const dialogReqsBySessionId = reactive(new Map<string, DialogRequest[]>())
/** 终态机失效支行内提示（线 session id → reason；展示文案固定 i18n，reason 仅簿记） */
// taste:allow-no-data-owner W24-EX（同上，registry §4 ⑧ 已落定（2026-09-22））：失效行内提示布尔位簿记（文案在 i18n，此处仅标记）
const expiredNoticeBySessionId = reactive(new Map<string, string>())
type UiRequestEvent = Extract<InternalEvent, { kind: 'ui-request' }>

/** D8 请求范围判定（调用方已保证 sid 是 btw 线 session id）。
 *  判别字段双源兼容（pi1-disposition-chat-flow D6）：bus request 的对话框判别字段
 *  dialogKind（pi 源——extension.dialog 帧经 bridge parseExtensionUiRequest 归一，
 *  pi method 止点于 event-adapter、帧与归一产物均无 method）?? method（plugin 源——
 *  plugin:uiRequest 归一产物保留的 plugin 协议自有字段）。 */
export function isBtwDialogRequest(e: UiRequestEvent): boolean {
  const r = e.request as { form?: unknown; planReview?: unknown; dialogKind?: unknown; method?: unknown }
  if (r.form === true || r.planReview === true) return true
  const kind = typeof r.dialogKind === 'string' ? r.dialogKind : r.method
  return typeof kind === 'string' && BTW_DIALOG_METHODS.includes(kind)
}

/** dialog 族渲染载荷入队（requestId dedup——实时帧到达时入账，订阅壳调用） */
export function enqueueBtwDialogReq(sessionId: string, req: DialogRequest): void {
  const list = dialogReqsBySessionId.get(sessionId) ?? []
  if (list.some((d) => d.requestId === req.requestId)) return
  dialogReqsBySessionId.set(sessionId, [...list, req])
}

/** dialog 族队首读取（并发排序的 dialog 侧候选；useBtwInteraction 消费） */
export function firstBtwDialogReq(sessionId: string): DialogRequest | undefined {
  return dialogReqsBySessionId.get(sessionId)?.[0]
}

/** dialog 族按 id 查找（respondBtwDialog 送达判定的目标定位） */
export function findBtwDialogReq(sessionId: string, requestId: string): DialogRequest | undefined {
  return (dialogReqsBySessionId.get(sessionId) ?? []).find((d) => d.requestId === requestId)
}

/** 出队写回共用支：余量为 0 删键（不留空数组残留） */
function setBtwDialogReqs(sessionId: string, next: DialogRequest[]): void {
  if (next.length > 0) dialogReqsBySessionId.set(sessionId, next)
  else dialogReqsBySessionId.delete(sessionId)
}

/** dialog 族按 id 出队（respondBtwDialog 送达后调；幂等） */
export function removeBtwDialogReq(sessionId: string, requestId: string): void {
  const list = dialogReqsBySessionId.get(sessionId)
  if (!list) return
  setBtwDialogReqs(sessionId, list.filter((d) => d.requestId !== requestId))
}

/**
 * 失效支单入口（事件帧失效路唯一写入点，`expiredNoticeBySessionId` 单状态）：bus
 * 'requests-invalidated' 订阅壳薄委托至此——撤下 dialog 渲染载荷 + 行内提示置位。
 * `stale` 检查：requestIds 与本线 FIFO 载荷无交集时零副作用（重复帧 / 无关线失效帧均
 * no-op，防噪声提示）。store 族挂起（form/planReview）不在本簿记——其失效出账在
 * extensionUIStore（useExtensionUI invalidated 订阅），见文件头「已接受形态」。
 */
export function invalidateBtwRequests(
  sessionId: string,
  requestIds: readonly string[],
  reason: string,
): void {
  const stale = new Set(requestIds)
  const list = dialogReqsBySessionId.get(sessionId)
  if (!list?.some((d) => stale.has(d.requestId))) return
  setBtwDialogReqs(sessionId, list.filter((d) => !stale.has(d.requestId)))
  // 跨端应答（responded）不是失效：只撤载荷不置「请求已失效」提示（与移动壳 reason 分流同口径）；
  // 其余 reason（turn-aborted / plan-aborted / session-destroyed / unspecified）保留失效提示。
  if (reason !== PENDING_UI_TERMINATION_REASONS.responded) expiredNoticeBySessionId.set(sessionId, reason)
}

/** 该 btw 线是否「待处理」（badge 待处理态派生公式两分量，D8 SSOT） */
export function isBtwPending(sessionId: string): boolean {
  // dialog 族挂起经 FIFO 分量计入（载荷即挂起事实，无第二副本）
  if ((dialogReqsBySessionId.get(sessionId)?.length ?? 0) > 0) return true
  // store 族挂起（载荷本体在 extensionUIStore；读 store 建立响应依赖）
  return useExtensionUIStore().getRequestsBySession(sessionId).length > 0
}

/** 失效行内提示读取（线 session id → 非空 reason；无提示 null） */
export function btwExpiredNoticeOf(sessionId: string): string | null {
  return expiredNoticeBySessionId.get(sessionId) ?? null
}

/** 失效提示关闭（清除支单入口：用户 dismiss / 新请求顶掉共用；不回灌待处理） */
export function clearBtwExpiredNotice(sessionId: string): void {
  expiredNoticeBySessionId.delete(sessionId)
}

/** 测试隔离：清空模块级簿记表（订阅退订归 useBtwTabData 的 __resetBtwPendingBookkeepingForTest） */
export function __resetBtwPendingLedgerForTest(): void {
  dialogReqsBySessionId.clear()
  expiredNoticeBySessionId.clear()
}
