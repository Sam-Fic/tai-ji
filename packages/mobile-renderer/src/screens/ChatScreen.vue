<script setup lang="ts">
// ChatScreen —— 移动壳聊天屏 v2（remote-use-mobile-v2 §7.1；v1 App.vue chat 段暂留挂载的
// 整段替换落位，v1 视图文件清退归 u-cleanup）。
//
// 构成（自上而下）：
// - 页头：返回（goBackFromChat——popstate 单点回 chatFrom，F12）/ 标题（会话 label）/
//   状态行（回合计时「已观察 MM:SS」+ 步数，§6.21 客户端派生）/ 更多（运行设置 Sheet
//   页头入口——P1-1 §9.2.2-1 恢复，原型 #chat-more 形态）
// - RunBand（运行中子代理带，点击 → subagentList Sheet，§10.6/AC-05；运行设置入口 =
//   页头「更多」按钮——两入口各归其位，P2-4）
// - MobileMessageStream v2（density=mobile + 贴底跟流 + 回到最新 + 加载更早保位）。
// - 输入区固定顺序（§7.1）：QueueStrip → 待回答条（form/planReview/dialog）→ 待授权条
//   （permission）→ 出错条（回合失败 + 重试）→ Composer。表单型 ask 在场时 Composer
//   常驻但锁发送与时机 caret（§9.2.4-2/AC-14，askLock 透传）。
//
// 数据消费分界：待回答/待授权两状态由 App.vue 单点订阅（companion-bridge hooks 含
// reconcile watch，双调用会重复触发对账）经 props 传入；条只做呈现 + openSheet（幂等，
// 单槽覆盖互斥）——条↔Sheet 联动 = D3 验收面。
//
// 出错条（§6.14 / V-3 结论主路径）：回合失败（分区尾 assistant error 消息 ∧ 非活跃）时
// 显示失败条；「重试」= 取最后一条 user 消息 id + segments 经 core editAndResend 重投
// （truncateFrom 截断重发整轮，内部新 clientUuid = 幂等口径二）；成功后插「重试本轮…」
// 动作通知（§6.20）。
//
// 草稿第三条边界（§7.1「返回列表即丢弃」）落位：路由离开 chat（去目的域——返回/侧滑/
// Android 返回键均经 popstate 单点）时清当前会话草稿条目；connect（验身失效）不清——
// 草稿跨断线保留（§7.1 边界一）。
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronLeft, MoreHorizontal } from '@lucide/vue'
import { Button } from '@taiji/ui'
import { normalizeContent } from '@taiji/shared'
import type { Message, Segment } from '@taiji/shared'
import {
  appendActionNotice,
  chatStore,
  sessionList,
  useChatInstance,
} from '../shell/app-runtime'
import { goBackFromChat, shellRoute } from '../shell/route'
import { activeSheet, closeSheet, openSheet } from '../shell/sheet-manager'
import { setDraft } from '../shell/sessions-runtime'
import { useTurnObservation } from '../features/turn-observation'
import RunBand from '../features/RunBand.vue'
import QueueStrip from '../features/QueueStrip.vue'
import Composer from '../features/Composer.vue'
import MobileMessageStream from '../views/MobileMessageStream.vue'

const props = defineProps<{
  sessionId: string
  /** 待回答条显隐：form/planReview/dialog 任一在场（条点击 openSheet('form')） */
  askPending: boolean
  /** Composer askLock 信号：仅 ask-user 表单在场时锁发送与时机 caret（§9.2.4-2/AC-14/裁决
   *  C12：保留 Composer 供起草；planReview/dialog 节与 Composer 并存不锁，互斥面禁扩大） */
  formPending: boolean
  /** 待授权权限请求在场（待授权条显示；Composer 不隐藏——权限条与输入并存） */
  permissionPending: boolean
  /** 待回答条问题摘要（P2-19 §9.2.4-2「问题摘要」段；null = 无摘要段） */
  askSummary?: string | null
  /** 待回答条选项数（§9.2.4-2「选项数」段；null/0 = 不显选项数段） */
  askOptionCount?: number | null
  /** 待授权条权限类型（P2-19 §10.16 概括；空数组 = 无类型段） */
  permissionTypes?: readonly string[]
}>()

const { t } = useI18n()

// ── 页头数据（标题 / 模型 chip）────────────────────────────────────────────

const summary = computed(() => sessionList.value.find((s) => s.id === props.sessionId))
const title = computed(() => summary.value?.label ?? t('mobile.chat.untitled'))

/** 已退出（dead）态（§5.2 契约「聊天历史只读、输入条隐藏」）：session.exited → 壳 store
 *  markDead 的客户端进程态标记；恢复动作在会话列表长按菜单「重新打开」，聊天页只读呈现。 */
const sessionDead = computed(() => summary.value?.status === 'dead')

/** 模型 chip 文案：liveState 权威值（切入链 getState 拉取）；缺失 = 显式未知占位（不回退
 *  列表种子字段——W1 状态层契约）；思考档经七值短词表（A-03 教训：值域自 PI_THINKING_LEVELS，
 *  词表外值不标注思考档——runtime 钳制值域扩展时短词缺失显式降级，不硬造文案） */

// ── 回合计时与步数（§6.21 客户端派生；观察形态在 ./features/turn-observation，观察实例
//    唯一——RunBand 的轮次/步数段经 props 下发，禁第二套 tick/轮次计数）──

const isActive = computed(() => chatStore.isActive(props.sessionId))
const { observedDuration, completedSteps, totalSteps, observedRound } = useTurnObservation(computed(() => props.sessionId))

/** 消息分区读（出错条 + 状态行共用；上移自出错条段——P2-10 状态行稳定源引用） */
const messages = computed<Message[]>(() => chatStore.getMessages(props.sessionId))

/** 页头状态行（P2-10 稳定源重写 / §9.2.9 + 裁决 C4 三态）：生成中（模板分段渲染计时/步数）
 *  → 待回答（askPending）→ 已停止（活性消失 ∧ 上轮存在）。stoppedFrozen 下降沿快照退役——
 *  实例 ref 重进即丢（remount 重置）；稳定源 = chatStore 消息分区（模块级单例，跨挂载/
 *  重连重载存活，「有历史 = 有过回合」）。正常完成与手动停止同一终态口径（不细分停止原因）。 */
const statusLine = computed(() => {
  if (isActive.value) return t('mobile.chat.statusRunning')
  if (props.askPending) return t('mobile.chat.statusWaiting')
  if (messages.value.length > 0) return t('mobile.chat.statusStopped')
  return ''
})

/** 状态行可见性（P3-9 顺修）：空闲会话（无活动无历史）不渲染状态行——空 <p> 占行高退役 */
const statusLineVisible = computed(() => statusLine.value !== '')

/** 待回答条文案（P2-19 §9.2.4-2）：基文案 + 问题摘要段 + 选项数段（无段省略） */
const askBarText = computed(() => {
  const parts = [t('mobile.chat.askBar')]
  if (props.askSummary) parts.push(props.askSummary)
  if ((props.askOptionCount ?? 0) > 0) {
    parts.push(t('mobile.chat.askOptionCount', { count: props.askOptionCount }))
  }
  return parts.join(' · ')
})

/** 待授权条文案（P2-19 §10.16）：基文案 + 权限类型概括段（无申请列表时只留基文案） */
const permissionBarText = computed(() => {
  const types = props.permissionTypes ?? []
  if (types.length === 0) return t('mobile.chat.permissionBar')
  return `${t('mobile.chat.permissionBar')} · ${t('mobile.chat.permissionTypes', { types: types.join(', ') })}`
})

// ── 出错条（§6.14；回合失败 = 分区尾 assistant error 消息 ∧ 非生成中）────────────

const turnError = computed(() => {
  const msgs = messages.value
  const last = msgs[msgs.length - 1]
  if (!last || last.role !== 'assistant' || last.status !== 'error' || !last.error) return null
  // 生成中（用户已重发/新回合在跑）不出错条——isActive 时错误消息随重试截断离场或待收敛
  if (chatStore.isActive(props.sessionId)) return null
  return last
})

const retrying = ref(false)

/** 出错回合重试（V-3 结论主路径）：最后一条 user 消息经 core editAndResend 截断重发整轮
 *  （内部新 clientUuid = 幂等口径二，两口径不混用——§7.1）。segments 还原 = user 消息
 *  content（Segment[] 契约）归一兜底（历史回放的纯文本形态降级单 text 段）。 */
async function onRetryTurn(): Promise<void> {
  const sid = props.sessionId
  const failed = turnError.value
  if (!failed || retrying.value) return
  const msgs = chatStore.getMessages(sid)
  const lastUser = [...msgs].reverse().find((m) => m.role === 'user')
  if (!lastUser) return
  const segments: Segment[] = Array.isArray(lastUser.content)
    ? lastUser.content
    : [{ type: 'text', text: normalizeContent(lastUser.content) }]
  retrying.value = true
  try {
    const ok = await useChatInstance.editAndResend(sid, lastUser.id, segments)
    // ok = 提交成功 → 插「重试本轮…」动作通知（§6.20，动作回执成功后）。editAndResend 的
    // isActive guard 早退分支（无事发生也返回 true）在本入口不可达：出错条显隐含
    // !isActive 谓词，生成中重试钮不在 DOM。
    if (ok) {
      appendActionNotice(sid, t('mobile.notices.turnRetried'))
    }
  } finally {
    retrying.value = false
  }
}

// ── 草稿第三条边界（§7.1「返回列表即丢弃」）────────────────────────────────
// 路由离开 chat → 目的域（popstate 单点：返回钮/侧滑/Android 返回键）清当前会话草稿；
// connect 不清（验身失效草稿跨断线保留，§7.1 边界一）。删除会话的草稿清理已挂
// registerSessionCleanup（sessions-runtime 删除级联），不在此重复。

watch(shellRoute, (to, from) => {
  if (from === 'chat' && to !== 'connect') {
    setDraft(props.sessionId, '')
  }
})

// ── 输入浮层收起（P2-15 §9.2.5/AC-29：点对话流（非滚动）收起）──────────────
// InputOverlay 头注释声明的装配点（此前未接）：浮层开启时对话流任意 tap 收起。滚动
// 判别 = pointerdown 锚点与 click 落点位移（> 阈值 = 滚动手势，不收起）——事件驱动
// 零定时器（ADR-0190）。监听经 attrs 透传落在 MobileMessageStream 根元素。

/** tap/滚动位移判别阈值（px；触屏 slop 惯例量级） */
const STREAM_TAP_SLOP_PX = 10
const overlayOpen = computed(() => activeSheet.value === 'inputOverlay')
let streamPointerOrigin: { x: number; y: number } | null = null

function onStreamPointerdown(e: PointerEvent): void {
  streamPointerOrigin = { x: e.clientX, y: e.clientY }
}

function onStreamClick(e: MouseEvent): void {
  if (!overlayOpen.value) return
  const origin = streamPointerOrigin
  streamPointerOrigin = null
  if (origin === null) return
  const dx = e.clientX - origin.x
  const dy = e.clientY - origin.y
  if (Math.hypot(dx, dy) > STREAM_TAP_SLOP_PX) return
  closeSheet()
}

// ── 输入区紧凑模式（P2-14，§14.2「footer 超 app 高度 45% 进入紧凑…消息流至少保留 38%」）──
// 测量体 = 本屏底部 footer 容器（队列条/作答条/出错条 + Composer 所在区域）；高度判定
// ResizeObserver 事件驱动（浏览器几何变化回调，非定时器/非轮询——ADR-0190 合规）+
// visualViewport resize（键盘/地址栏收缩改变 app 高而 footer 高不变的场景，同为事件）。
// app 高真值源 = §6.16 壳级变量 --shell-viewport-h（visualViewport 接管写入），解析失败
// 回退 documentElement.clientHeight。

/** 进入紧凑的 footer 高度占比阈值（§14.2：footer / app > 45%） */
const FOOTER_COMPACT_ENTER_RATIO = 0.45
/** 紧凑态消息流最低保留占比（§14.2：消息流至少 38%）——min-height 钳制承载 */
const MESSAGE_STREAM_MIN_RATIO = 0.38

const inputRegionEl = ref<HTMLElement | null>(null)
const footerCompact = ref(false)
let footerResizeObserver: ResizeObserver | null = null

function shellViewportHeight(): number {
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--shell-viewport-h').trim()
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : document.documentElement.clientHeight
}

function evaluateFooterCompact(): void {
  const footer = inputRegionEl.value
  if (!footer) return
  const appHeight = shellViewportHeight()
  if (appHeight <= 0) return
  footerCompact.value = footer.offsetHeight / appHeight > FOOTER_COMPACT_ENTER_RATIO
}

onMounted(() => {
  evaluateFooterCompact()
  if (typeof ResizeObserver === 'undefined') return
  footerResizeObserver = new ResizeObserver(evaluateFooterCompact)
  if (inputRegionEl.value) footerResizeObserver.observe(inputRegionEl.value)
  // 视口级变化（键盘弹起/地址栏收缩）不改 footer 自身高度，经 visualViewport resize 补算
  window.visualViewport?.addEventListener('resize', evaluateFooterCompact)
})

onBeforeUnmount(() => {
  footerResizeObserver?.disconnect()
  footerResizeObserver = null
  window.visualViewport?.removeEventListener('resize', evaluateFooterCompact)
})

/** 消息流容器紧凑钳制（§14.2 下界）：footer 压缩后仍超 62% 时保流 ≥38%，
 *  footer 超出部分被裁剪（流保全优先于 footer 完整可见——阅读面不动摇） */
const streamCompactClass = computed(() =>
  footerCompact.value ? `min-h-[calc(var(--shell-viewport-h,100dvh)*${MESSAGE_STREAM_MIN_RATIO})]` : '',
)
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col" data-testid="chat-screen">
    <!-- 页头：返回 / 标题+状态行 / 模型 chip / 更多 -->
    <header
      class="flex shrink-0 items-center gap-1 border-b border-[var(--border)] px-1 py-1.5"
      data-testid="chat-header"
    >
      <Button
        variant="ghost"
        size="icon"
        class="size-11 shrink-0"
        data-testid="chat-back"
        :aria-label="t('mobile.back')"
        @click="goBackFromChat()"
      >
        <ChevronLeft class="size-5" />
      </Button>
      <div class="min-w-0 flex-1">
        <p class="truncate text-sm font-medium text-neutral-fg" data-testid="chat-title">{{ title }}</p>
        <!-- 状态行（spec §9.3.2 三态：生成中/待回答/已停止；P2-10 稳定源）：运行中分段渲染
             （前缀 + 已观察 + 步数，段带 testid 供断言）；非运行态单文本；空闲不渲染
             （P3-9：空 <p> 占行高退役）。已观察措辞 = 本端观察时长非回合真实耗时 -->
        <p v-if="statusLineVisible" class="truncate text-xs tabular-nums text-neutral-mid" data-testid="chat-status-line">
          <template v-if="isActive && observedDuration">
            <span data-testid="chat-status-running">{{ t('mobile.chat.statusRunning') }}</span>
            <span data-testid="chat-observed-timer"> · {{ t('mobile.chat.observed', { duration: observedDuration }) }}</span>
            <span v-if="totalSteps > 0"> · <span data-testid="chat-step-count">{{ t('mobile.chat.stepsProgress', { completed: completedSteps, total: totalSteps }) }}</span></span>
          </template>
          <template v-else>{{ statusLine }}</template>
        </p>
      </div>
      <!-- 模型 chip 已移 Composer meta 行（r2-s2 G3：spec §9.2.2「模型 chip 不进页头，固定在
           输入区 meta 行」——mobile-composer-model-chip 承接，ModelSheet 槽位不变） -->
      <!-- 更多（P1-1 §9.2.2-1/§10.5：运行设置 Sheet 页头入口恢复——原型 #chat-more 形态，
           44px 热区；与 RunBand 子代理清单入口（P2-4 §10.6/AC-05）各归其位） -->
      <Button
        variant="ghost"
        size="icon"
        class="size-11 shrink-0"
        data-testid="chat-more"
        :aria-label="t('mobile.runSettings.title')"
        @click="openSheet('runSettings', { sessionId })"
      >
        <MoreHorizontal class="size-5" />
      </Button>
    </header>

    <RunBand
      :session-id="sessionId"
      :running="isActive"
      :observed-round="observedRound"
      :completed-steps="completedSteps"
      :total-steps="totalSteps"
    />

    <!-- 消息流（P2-15：pointerdown/click 经 attrs 透传落流根——浮层开启时点对话流
         （非滚动）收起，位移判别在 ChatScreen 侧） -->
    <MobileMessageStream
      :session-id="sessionId"
      :class="streamCompactClass"
      @pointerdown="onStreamPointerdown"
      @click="onStreamClick"
    />

    <!-- 输入区 footer 容器（P2-14 紧凑模式测量体：ResizeObserver 事件驱动测高，
         §14.2 footer 超 app 高 45% → 紧凑；紧凑消费面 = 本容器间距收窄 + 消息流
         min-height 钳制（streamCompactClass）。InputOverlay 把手区收窄/候选区折叠的
         样式接线归浮层 owner，锚点 = 本容器 data-compact/input-region-compact） -->
    <footer
      ref="inputRegionEl"
      class="flex shrink-0 flex-col"
      :class="footerCompact ? 'input-region-compact gap-1 px-1.5 pt-1' : 'gap-1.5 px-2 pt-1.5'"
      :data-compact="footerCompact"
      data-testid="chat-input-region"
    >
      <QueueStrip :session-id="sessionId" />

      <!-- 待回答条（form/planReview/dialog；§6.5 呈现出口：条点击 openSheet 幂等） -->
      <div
        v-if="askPending"
        role="button"
        tabindex="0"
        class="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border border-[var(--warning-border,--border)] bg-[var(--accent-soft)] px-3 text-sm text-accent outline-none active:opacity-80 focus-visible:ring-2 focus-visible:ring-accent"
        data-testid="chat-ask-bar"
        :aria-label="askBarText"
        @click="openSheet('form')"
        @keydown.enter="openSheet('form')"
      >
        <span class="min-w-0 flex-1 truncate">{{ askBarText }}</span>
        <ChevronLeft class="size-4 rotate-180 shrink-0" aria-hidden="true" />
      </div>

      <!-- 待授权条（§6.18 消费半；条点击 openSheet，无归属/归属呈现分流在 PermissionSheet） -->
      <div
        v-if="permissionPending"
        role="button"
        tabindex="0"
        class="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border border-[var(--border)] bg-bg-input px-3 text-sm text-neutral-fg outline-none active:opacity-80 focus-visible:ring-2 focus-visible:ring-accent"
        data-testid="chat-permission-bar"
        :aria-label="permissionBarText"
        @click="openSheet('permission')"
        @keydown.enter="openSheet('permission')"
      >
        <span class="min-w-0 flex-1 truncate">{{ permissionBarText }}</span>
        <ChevronLeft class="size-4 rotate-180 shrink-0" aria-hidden="true" />
      </div>

      <!-- 出错条（§6.14：失败条 + 重试；重试 = editAndResend 最后一条 user 消息） -->
      <div
        v-if="turnError"
        class="flex min-h-11 items-center gap-2 rounded-lg border border-[var(--border)] bg-bg-input px-3"
        data-testid="chat-turn-error-bar"
      >
        <span class="min-w-0 flex-1 truncate text-xs text-neutral-fg" data-testid="chat-turn-error-text">
          {{ turnError.error }}
        </span>
        <Button
          variant="secondary"
          size="sm"
          class="shrink-0"
          data-testid="chat-turn-retry"
          :disabled="retrying"
          :aria-label="t('mobile.chat.retryTurn')"
          @click="onRetryTurn"
        >
          {{ t('mobile.chat.retryTurn') }}
        </Button>
      </div>

      <!-- dead 态只读提示条（§5.2「聊天历史只读、输入条隐藏」）：占输入区位的静态说明行，
           恢复指引指向会话列表长按菜单（restore 编排在列表动作 Sheet，聊天页不重复入口） -->
    <p
      v-if="sessionDead"
      class="flex min-h-11 items-center justify-center px-3 text-center text-xs text-neutral-mid"
      data-testid="chat-dead-readonly"
    >
      {{ t('mobile.chat.deadReadOnly') }}
    </p>
    <!-- Composer 常驻（§9.2.4-2/AC-14/裁决 C12：表单型 ask 保留 Composer 供起草，发送钮与
         投递时机 caret 禁用 = askLock 传入 formPending；dead 态仍隐藏——契约字面「输入条
         隐藏」；planReview/dialog 并存不锁） -->
    <Composer v-else :session-id="sessionId" :ask-lock="formPending" />
    </footer>
  </div>
</template>
