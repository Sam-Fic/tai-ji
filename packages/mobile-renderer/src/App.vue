<script setup lang="ts">
// App.vue —— mobile 壳 v3 布局（taiji mobile v3 spec §7.1 组件树：唯一目的域 sessions +
// 设置偏好页 + 聊天详情页 + 验身页，四态路由消费；r2-s1 IA 骨架重构：底部导航与独立任务页已物理删除——
// 无底部导航，页面切换靠页头按钮与返回路径）。
//
// 视图分支由路由状态机（shell/route.ts 四态）驱动，连接态（connection-view 四态）经本组件
// watch 段驱动路由转移（connect 域与连接装配域的正交边界在此收口）：
// - token-input / failed → navigateRoute('connect')（验身页：ConnectScreen 三态分流呈现）
// - connected 且当前在 connect → navigateRoute('sessions')（首连进初始目的域）
// 瞬时断连（connected → connecting）不换视图：路由保持挂载，仅顶部插轻量断线条（断连条
// 语义保留——composer 卸载会丢输入草稿；草稿/视图保持语义已由 ChatScreen 落位：草稿分区在
// sessions-runtime（draftOf/setDraft，跨挂载存活），返回列表即丢弃 §7.1）。
//
// 路由内容区分段（spec §7.2 页面层级图）：
// - sessions → SessionsScreen（搜索/未读/长按动作 Sheet；页头设置入口进 settings，
//   新建入口上抛 new-task 走 openSheet('newTask') 通道）
// - settings → SettingsScreen（sessions 偏好子页，关闭经 popstate 回 sessions）
// - chat     → ChatScreen（页头状态行/返回/模型 chip/更多 + 运行带 + 消息流 density=mobile +
//   输入区固定顺序；运行现场并入聊天，spec §9.3；待回答/待授权状态经 props 传入，
//   App 单点订阅 companion-bridge hooks）
//
// companion 区（§6.5 三通道 Sheet 化，本单元呈现出口改造落位）：v1 呈现三件
// （CompanionBand 顶部条 / PermissionRequestDialog / MobileFormCard 聊天内卡片）挂载摘除，
// 统一走 sheet-manager activeSheet 驱动的 Sheet 族（FormSheet 三源三节 / PermissionSheet）；
// 数据源与回传通路零变化（§6.5 回传通道不变——dialog queue 宿主已迁 companion-bridge
// 模块级，无需 provide 注入键）。请求到达自动开 Sheet = 与 u-chat 待回答条并存的常驻
// 呈现出口（ChatScreen 已交付待回答条 :ask-pending，条点击 openSheet 幂等，单槽覆盖
// 语义天然互斥）；条↔Sheet 联动断言归 D3 验收（A6）。
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@taiji/ui'
import { refreshTodayStart } from './shell/grouping'
import {
  mobilePermissionTransport,
  useMobileDialogRequests,
  useFormSubmitSuspended,
  useMobileFormRequests,
  useMobilePermissionRequest,
} from './shell/companion-bridge'
import {
  activeSessionId,
  appendActionNotice,
  loadSessions,
  markConnectedNow,
  refreshHistory,
} from './shell/app-runtime'
import { connectionBannerI18nKey, hasConnectedOnce, shellConnectionState } from './shell/connection-view'
import { navigateRoute, shellRoute } from './shell/route'
import { formQuestionsOf } from './shell/form-protocol'
import {
  activeSheet,
  closeSheet,
  handleSheetCloseAutoFocus,
  openSheet,
  sheetSessionIdOf,
  sheetState,
} from './shell/sheet-manager'
import { useVisualViewport } from './shell/use-visual-viewport'
import ChatScreen from './screens/ChatScreen.vue'
import ConnectScreen from './screens/ConnectScreen.vue'
import FormSheet from './features/FormSheet.vue'
import ModelSheet from './features/ModelSheet.vue'
import InputOverlay from './features/InputOverlay.vue'
import RunSettingsSheet from './features/RunSettingsSheet.vue'
import type { SheetState } from './shell/sheet-manager'
import QueueSheet from './features/QueueSheet.vue'
import NewTaskSheet from './features/NewTaskSheet.vue'
import PermissionSheet from './features/PermissionSheet.vue'
import SessionsScreen from './screens/SessionsScreen.vue'
import SettingsScreen from './screens/SettingsScreen.vue'
import SubagentSheet from './features/SubagentSheet.vue'
import ToolDetailSheet from './features/ToolDetailSheet.vue'
import DiffReviewSheet from './features/DiffReviewSheet.vue'
import ErrorBar from './views/ErrorBar.vue'
import ShellToast from './views/ShellToast.vue'

// 权限审批状态（companion-bridge bus 订阅驱动；§6.18 降级分支 = 恒全局呈现，无归属一等分支）
const permission = useMobilePermissionRequest()

// form/planReview/dialog 三源请求（§6.5 统一「待回答」数据源）：队首请求派生 + 快照对账
// （companion-bridge form 通道 + dialog queue 单例）；作答经 respond 回传既有通路
// （form/planReview → extension.ui_response；dialog → queue 双源路由）。
const {
  currentFormRequest: pendingFormRequest,
  currentPlanReviewRequest: pendingPlanReview,
  respond: respondFormRequest,
  reconcileNow: reconcileFormRequests,
} = useMobileFormRequests(activeSessionId)

const { currentDialogRequest: pendingDialogRequest, respond: respondDialogRequest } = useMobileDialogRequests()

// §6.23 restart 提交挂起（对账完成前 FormSheet 全节禁答；companion-bridge 单例状态）
const submitSuspended = useFormSubmitSuspended()

// 作答回传失败（WS 未送达）的可见反馈：记录失败 requestId，经 prop 传入 FormSheet
// 渲染内联错误行（不静默）；错误行按 requestId 匹配渲染——同请求重试成功或请求被摘除后
// 不再显示，后续新请求不继承旧错误态
const formRespondFailedId = ref<string | null>(null)

/** FormSheet 作答回传（按 requestId 归属路由通道；送达即关 Sheet，未送达留层显错误行） */
function onSheetSubmit(payload: { requestId: string; result: string | boolean }): void {
  const isDialog = pendingDialogRequest.value?.requestId === payload.requestId
  const delivered = isDialog
    ? respondDialogRequest(payload.requestId, payload.result)
    : respondFormRequest(payload.requestId, payload.result)
  formRespondFailedId.value = delivered ? null : payload.requestId
  if (delivered) closeSheet()
  // §6.20「已提交回答」流内通知不在此写：delivered 只证明帧已出站（WS OPEN），不等于
  // runtime 受理（仍可能回 extension_response_unknown_request / _send_failed）——
  // 通知改由成功回执锚点写（companion-bridge：requests-invalidated reason='responded'）。
}

/** FormSheet 取消（回传 result:null——送达即请求终结收层；未送达保留可重试 + 错误行） */
function onSheetCancel(payload: { requestId: string; source: 'form' | 'dialog' }): void {
  const delivered = payload.source === 'dialog'
    ? respondDialogRequest(payload.requestId, null)
    : respondFormRequest(payload.requestId, null)
  formRespondFailedId.value = delivered ? null : payload.requestId
  if (delivered) closeSheet()
}

// §6.20「已允许/已拒绝」流内通知的本端动作标记：transport approve/deny 返回 void，
// 回执成功点 = controller pending 翻 false（RPC 失败保持 true，BM3）。标记区分
// pending 翻 false 的其余来源（expired 超时 / 他端 resolved 撤回——无本端动作不发通知）。
let pendingPermissionAction: 'approve' | 'deny' | null = null

/** PermissionSheet 审批回传（controller transport 既有通路；成败呈现由 controller state 收敛） */
function onPermissionApprove(payload: { pluginId: string; permissions: string[] }): void {
  pendingPermissionAction = 'approve'
  mobilePermissionTransport.approve(payload.pluginId, payload.permissions)
}

function onPermissionDeny(payload: { pluginId: string }): void {
  pendingPermissionAction = 'deny'
  mobilePermissionTransport.deny(payload.pluginId)
}

const { t } = useI18n()

// ── 请求呈现联动（§6.5/§7.1 Sheet 生命周期）──────────────────────────────
// 请求到达自动开对应 Sheet（与 u-chat 待回答条并存的常驻呈现出口；不抢已打开的 Sheet——
// activeSheet 为 null 才开，用户正在操作的浮层不被新请求顶掉，关掉后条仍可再开）；
// form 槽三源全空时收槽（最后一个请求作答/摘除后 Sheet 不留空壳）。
watch([pendingFormRequest, pendingPlanReview], ([f, p]) => {
  if ((f !== undefined || p !== undefined) && activeSheet.value === null) openSheet('form')
})
watch(pendingDialogRequest, (r) => {
  if (r !== undefined && activeSheet.value === null) openSheet('form')
})
watch(() => permission.pending, (p) => {
  if (p && activeSheet.value === null) openSheet('permission')
})
watch([pendingFormRequest, pendingPlanReview, pendingDialogRequest], ([f, p, d]) => {
  if (activeSheet.value === 'form' && f === undefined && p === undefined && d === undefined) closeSheet()
})
// 审批收尾（approve/deny RPC 成功 → controller pending 翻 false；失败 BM3 保持 true 留层重试）
watch(() => permission.pending, (pending) => {
  if (pending) {
    // 新请求覆盖旧弹窗：清旧动作标记（本次弹窗终局若非本端动作不发通知）
    pendingPermissionAction = null
    return
  }
  if (activeSheet.value === 'permission') closeSheet()
  // §6.20「已允许/已拒绝」流内通知（本端动作回执成功点）：审批请求经 §6.18 V-6 探针
  // 恒无会话归属，通知插当前活跃会话分区（动作发生的壳上下文；内存态事实记录）。
  if (pendingPermissionAction !== null) {
    const sid = activeSessionId.value
    const key = pendingPermissionAction === 'approve' ? 'mobile.notices.permissionApproved' : 'mobile.notices.permissionDenied'
    pendingPermissionAction = null
    if (sid) appendActionNotice(sid, t(key))
  }
})
// RPC 失败（error 显形）清动作标记：失败后请求终局（超时/他端撤回）不误发成功通知
watch(() => permission.error, (e) => {
  if (e) pendingPermissionAction = null
})

// P2-19（§9.2.4-2）：待回答条摘要/选项数派生（App 单点订阅侧派生，条只呈现）。
// 来源优先级 = dialog 队首（当前呈现请求）> form 帧（富交互首问 / legacy title）>
// planReview（无摘要，条固定文案）。选项数 = 呈现请求的选项集（dialog options /
// choice 首问 options / legacy options；无选项集 = null，条不显选项数段）。
const askBarDetail = computed<{ summary: string | null; optionCount: number | null }>(() => {
  const dialog = pendingDialogRequest.value
  if (dialog) {
    return { summary: dialog.title ?? dialog.message ?? null, optionCount: dialog.options?.length ?? null }
  }
  const form = pendingFormRequest.value
  if (form) {
    const first = formQuestionsOf(form)[0]
    if (first) {
      const options = first.type === 'choice' ? first.options.length : 0
      return { summary: first.question, optionCount: options > 0 ? options : null }
    }
    const legacyOptions = form.options?.length ?? 0
    return { summary: form.title ?? form.message ?? null, optionCount: legacyOptions > 0 ? legacyOptions : null }
  }
  return { summary: null, optionCount: null }
})

// ── 日界事实源回前台刷新（S3-B14；grouping 零点闹钟的后台节流对冲通道）──────────
// 后台标签页 setTimeout 节流/暂停可使零点闹钟迟到——回前台 visibilitychange 即刷新
// todayStart（RunBand 可见性 gate 同款事件挂法）。闹钟本体武装在 grouping 模块层
// （模块加载即挂，跨屏常驻），本监听只做前台恢复的即时对冲，非轮询非判死（ADR-0190）。
function onVisibilityChange(): void {
  refreshTodayStart()
}
onMounted(() => document.addEventListener('visibilitychange', onVisibilityChange))
onBeforeUnmount(() => document.removeEventListener('visibilitychange', onVisibilityChange))

// ── 消费方关闭·防御层（G16 / spec §8.1 第 6 条，api.md 声明挂点落 App.vue）──────
// 切换会话关闭会话上下文 Sheet（toolDetail / diffReview / runSettings / queue 载荷含
// sessionId，会话上下文消失即失义）。UI 路径切换会话必经路由离开（下方 P1-4 挂点已覆
// 盖），本挂点为声明的防御层：不经路由转移的会话切换形态不残留僵尸 Sheet。判会话上下文
// 槽经 sheetSessionIdOf（无载荷槽恒 null，其余槽行为不变，对齐 sessions-runtime 两挂点）。
watch(activeSessionId, () => {
  // 会话上下文槽：载荷含 sessionId（含 P3-14 后的 queue）经 sheetSessionIdOf 判；
  // inputOverlay 槽挂载即绑定当前会话（App :session-id=activeSessionId），切会话
  // 同样失义（S2-SHEET：缺席会让浮层跨会话残留——草稿串会话）。
  if (sheetSessionIdOf() !== null || activeSheet.value === 'inputOverlay') closeSheet()
})

// P1-4（§7.1-5「聊天→列表关 form/permission」/ AC-22）：路由离开 chat 关全部 Sheet——
// sessions-runtime 的 shellRoute 挂点只覆盖会话上下文槽（sheetSessionIdOf 非 null），
// form/permission/输入浮层等无载荷槽路由离开不关会跨域残留。closeSheet 幂等（null 态
// no-op），与 sessions-runtime 同源挂点重复触发无害。
watch(shellRoute, (to, from) => {
  if (from === 'chat' && to !== 'chat') closeSheet()
})

// 新建任务入口统一走 openSheet('newTask')（SessionsScreen 上抛 + 聊天空态入口共用）；
// 创建完成关槽 + 切入聊天（u-shell-skeleton 立契的迁移落位）。
function onTaskCreated(): void {
  closeSheet()
  navigateRoute('chat')
}

// 工具详情「查看差异」→ diffReview 槽（同槽替换，mobile-v3 P0 枝 2 G6）。直达不经
// openDrawer('detail') 变更集白名单——工具详情的文件不必在变更集内（design G6 / api.md
// 挂点节）；载荷 sessionId 取槽位现值（替换后 diffReview 归属同一会话）。
function onToolDetailOpenDiff(filePath: string): void {
  const sid = sheetSessionIdOf()
  if (sid !== null) openSheet('diffReview', { sessionId: sid, filePath })
}

// 子代理行直落详情（u-activity 进行中屏上抛）：记直落目标 + 打开 subagentList 槽——
// SubagentSheet 清单拉取后按 initialSubagentId 推进详情态（直落意图单次消费）。
// target 生命周期 = subagentList 槽位打开期间（单槽覆盖关闭不经 @close——watch 槽位
// 统一清，防残留 target 让下次普通打开误直落旧子代理）。
const subagentDetailTarget = ref<string | undefined>(undefined)

watch(activeSheet, (slot) => {
  if (slot !== 'subagentList' && subagentDetailTarget.value !== undefined) {
    subagentDetailTarget.value = undefined
  }
})

// ── 连接态 → 路由转移（connect 域与连接装配域的正交收口，见文件头）────────────
// immediate：挂载时同步路由与连接态（bootstrap 重排后挂载先于连接编排，正常时序挂载点
// 恒 connecting——immediate 分支防挂载时已是终态的重装配形态，对齐 v1 isConnected watch
// immediate 语义）。
watch(shellConnectionState, (s) => {
  if (s === 'token-input' || s === 'failed') {
    navigateRoute('connect')
    return
  }
  if (s === 'connected' && shellRoute.value === 'connect') {
    navigateRoute('sessions')
  }
}, { immediate: true })

// 壳级键盘处理（§6.16）：visualViewport 高度 → --shell-viewport-h，输入条贴可视区下沿
useVisualViewport()

// ── connected 边沿触发动作组（v1 接线保留：connected-reconcile 契约）──────────────
// 连接成功即拉取会话列表 + form/planReview 快照对账 + 当前活跃会话历史对账；同时记录
// 连接建立时刻（§6.11 设置页「已连接时长」派生源，每次重连重算）。
watch(() => shellConnectionState.value === 'connected', (connected) => {
  if (connected) {
    markConnectedNow()
    void loadSessions()
    reconcileFormRequests()
    if (activeSessionId.value) void refreshHistory(activeSessionId.value)
  }
}, { immediate: true })
</script>

<template>
  <!-- 壳根吃顶部 + 横向 + 底部 safe-area（r2-s1 IA 骨架：底部导航删除后无贴底 chrome，
       底部 inset 由壳根统一避让——各屏内容自然让开 Home indicator，无双倍扣除）；
       高度走 --shell-viewport-h（visualViewport 接管，§6.16——静态满屏高在 iOS 不可靠）；
       relative = 停靠式浮层（InputOverlay absolute inset-0）的定位祖先（壳根内贴底） -->
  <div
    class="mobile-shell relative flex flex-col bg-bg pt-[var(--safe-area-top)] pr-[var(--safe-area-right)] pb-[var(--safe-area-bottom)] pl-[var(--safe-area-left)]"
    data-testid="mobile-shell"
    :style="{ height: 'var(--shell-viewport-h, 100dvh)' }"
  >
    <!-- 全局错误条（A7/U14）：三条驱动链经 bootstrap effects + companion-bridge 单例状态
         驱动，壳顶部细行呈现，路由态无关常驻根级 -->
    <ErrorBar />

    <!-- Toast 通道（§17.4 低风险成功反馈；shell/toast 单槽驱动，views 呈现） -->
    <ShellToast />

    <!-- 瞬时断连条：已连接过且当前断连、且不在验身页（token-input/failed 已由路由进
         connect，全屏指引优先，不叠断线条） -->
    <div
      v-if="hasConnectedOnce && shellRoute !== 'connect' && shellConnectionState !== 'connected'"
      role="status"
      data-testid="shell-reconnecting-banner"
      class="shrink-0 px-3 py-1.5 text-xs text-neutral-mid text-center"
    >
      {{ t(connectionBannerI18nKey) }}
    </div>

    <!-- 验身页（connect 路由态）：骨架/连接中/验身入口/失败指引三态分流在屏内 -->
    <ConnectScreen v-if="shellRoute === 'connect'" />

    <!-- 三目的域 + 聊天详情页（路由态内容区） -->
    <template v-else>
      <!-- sessions：u-sessions SessionsScreen（W3 交付接线；搜索/分组/未读/长按动作 Sheet） -->
      <section
        v-if="shellRoute === 'sessions'"
        class="flex min-h-0 flex-1 flex-col"
        data-testid="screen-sessions"
      >
        <SessionsScreen @new-task="openSheet('newTask')" />
      </section>

      <!-- settings：本单元交付 -->
      <SettingsScreen v-else-if="shellRoute === 'settings'" />

      <!-- chat：u-chat ChatScreen（W3 整段替换落位）：页头（返回/标题/已观察计时/模型
           chip/更多）+ RunBand + 消息流 density=mobile + 输入区固定顺序（§7.1）。待回答/
           待授权状态经 props 传入（companion-bridge hooks 含 reconcile watch，App 单点
           订阅不重复触发对账）；返回语义 = popstate 单点回 chatFrom（ChatScreen 内聚） -->
      <ChatScreen
        v-else-if="shellRoute === 'chat' && activeSessionId"
        :session-id="activeSessionId"
        :ask-pending="pendingFormRequest !== undefined || pendingPlanReview !== undefined || pendingDialogRequest !== undefined"
        :form-pending="pendingFormRequest !== undefined"
        :permission-pending="permission.pending"
        :ask-summary="askBarDetail.summary"
        :ask-option-count="askBarDetail.optionCount"
        :permission-types="permission.permissions"
      />

      <!-- 聊天视图空态：无激活 session 时给新建入口（G1 新建链路） -->
      <div
        v-else-if="shellRoute === 'chat'"
        class="flex min-h-0 flex-1 flex-col items-center justify-center gap-3"
        data-testid="screen-chat"
      >
        <p class="text-sm text-neutral-mid">{{ t('mobile.chat.empty') }}</p>
        <Button variant="default" data-testid="mobile-chat-empty-new" @click="openSheet('newTask')">
          {{ t('mobile.chat.start') }}
        </Button>
      </div>

    </template>

    <!-- ── Sheet 族挂载段（§6.5/§6.13：activeSheet 单槽驱动，路由态无关常驻根级）────── -->
    <!-- 待回答（form/planReview/dialog 三源三节；§6.23 提交挂起直通） -->
    <FormSheet
      :open="activeSheet === 'form'"
      :request="pendingFormRequest"
      :plan-review="pendingPlanReview"
      :dialog="pendingDialogRequest"
      :submit-failed-id="formRespondFailedId"
      :submit-suspended="submitSuspended"
      @submit="onSheetSubmit"
      @cancel="onSheetCancel"
      @close="closeSheet()"
      @close-auto-focus="handleSheetCloseAutoFocus"
    />
    <!-- 权限审批（无归属一等分支：恒全局呈现，§6.18 降级分支） -->
    <PermissionSheet
      :open="activeSheet === 'permission'"
      :plugin-id="permission.pluginId"
      :permissions="permission.permissions"
      :pending="permission.pending"
      :error="permission.error"
      @approve="onPermissionApprove"
      @deny="onPermissionDeny"
      @close="closeSheet()"
      @close-auto-focus="handleSheetCloseAutoFocus"
    />
    <!-- 新建任务（§6.12 项目 chip 主路径 + 手输兜底） -->
    <NewTaskSheet :open="activeSheet === 'newTask'" @close="closeSheet()" @created="onTaskCreated" @close-auto-focus="handleSheetCloseAutoFocus" />
    <!-- 模型与思考档切换（§7.2 七值四段映射） -->
    <ModelSheet
      v-if="activeSessionId"
      :open="activeSheet === 'model'"
      :session-id="activeSessionId"
      @close="closeSheet()"
      @close-auto-focus="handleSheetCloseAutoFocus"
    />
    <!-- 半屏输入浮层（r2-s2 G4：内联预览点开；sheet-manager 单槽互斥沿 §11.8） -->
    <InputOverlay
      v-if="activeSheet === 'inputOverlay'"
      :session-id="activeSessionId ?? ''"
      :ask-lock="pendingFormRequest !== undefined"
    />
    <!-- 运行设置 Sheet（r2-s3 G4；W4 起引用载荷，数值经观察分区读口现查） -->
    <RunSettingsSheet
      v-if="activeSheet === 'runSettings'"
      :session-id="(sheetState as Extract<SheetState, { name: 'runSettings' }>).payload.sessionId"
      :payload="(sheetState as Extract<SheetState, { name: 'runSettings' }>).payload"
    />
    <!-- 队列 Sheet（r2-s2 G7：摘要条点击开；P3-14 起载荷 sessionId，现查投递分区；动作编排 = 取消/编辑/重试） -->
    <QueueSheet
      :open="activeSheet === 'queue'"
      :session-id="sheetState?.name === 'queue' ? sheetState.payload.sessionId : (activeSessionId ?? '')"
      @close="closeSheet()"
    />
    <!-- 子代理两级（列表态/详情态同 key 内部推进，§6.13；直落目标经 subagentDetailTarget 注入） -->
    <SubagentSheet
      v-if="activeSessionId"
      :open="activeSheet === 'subagentList'"
      :session-id="activeSessionId"
      :initial-subagent-id="subagentDetailTarget"
      @close="closeSheet()"
      @close-auto-focus="handleSheetCloseAutoFocus"
    />

    <!-- 工具详情（mobile-v3 P0 枝 2：真实组件替换占位；载荷取自 sheetState 名匹配时非空）。
         变更集审查 Sheet 已由枝 3 diff-review-sheet 落地。close-auto-focus 三分支守卫
         统一经 sheet-manager 出口——槽位已被新 Sheet 占据只拦不聚焦 / 全关归还起点 /
         无起点 reka 缺省。@open-diff 直达 diffReview 槽（不经变更集白名单——工具详情
         「查看差异」的文件不必在变更集内，design G6）。 -->
    <ToolDetailSheet
      :open="activeSheet === 'toolDetail'"
      :session-id="sheetState?.name === 'toolDetail' ? sheetState.payload.sessionId : ''"
      :tool-call-id="sheetState?.name === 'toolDetail' ? sheetState.payload.toolCallId : ''"
      :tool-call-sibling-ids="sheetState?.name === 'toolDetail' ? sheetState.payload.toolCallSiblingIds : []"
      @close="closeSheet()"
      @open-diff="onToolDetailOpenDiff"
      @close-auto-focus="handleSheetCloseAutoFocus"
    />
    <!-- 变更集审查（mobile-v3 P0 枝 3：真组件替换占位；载荷取自 sheetState 名匹配时非空）。
         只读承接物：footer 仅关闭，无采纳/写回动作（G9）；数据面 git.diff/file.read 双查询
         RPC（G8，loader 状态机内收敛）；@close 直达 closeSheet（与 toolDetail 同范式）。 -->
    <DiffReviewSheet
      :open="activeSheet === 'diffReview'"
      :session-id="sheetState?.name === 'diffReview' ? sheetState.payload.sessionId : ''"
      :file-path="sheetState?.name === 'diffReview' ? sheetState.payload.filePath : undefined"
      @close="closeSheet()"
      @close-auto-focus="handleSheetCloseAutoFocus"
    />
  </div>
</template>

<style>
/* Wave-A P2 遮罩对比度（C-21）壳级覆盖：ui Sheet 原语遮罩色 --m-scrim =
   color-mix(--scrim(0.8) 66%, transparent) → 实际 alpha ≈ 0.53，真机压暗不足
   （Sheet 身后内容过透、操作区分辨率下降）。spec 定值 0.66；原语桌面共用零改动
   （桌面快照字节不变），本规则仅移动壳生效——Portal 落 body、.sheet-overlay 为
   原语模板类，变量级覆盖保持原语消费点（bg-[var(--m-scrim)]）不变；rgba 直写
   顺带消除 color-mix 在旧 WebView 不支持时遮罩整体失效的面。 */
.sheet-overlay {
  --m-scrim: rgba(0, 0, 0, 0.66);
}
</style>
