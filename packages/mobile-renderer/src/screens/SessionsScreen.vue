<script setup lang="ts">
// SessionsScreen —— 会话屏（remote-use-mobile-v2 §7.1：搜索/分组/未读/长按 480ms 动作
// Sheet；impl-plan u-sessions 单元主体）。
//
// 数据源：app-runtime 的 sessionList（runtime 组序派生，A13 客户端不重排——组内过滤不重排）
// + 本段落位的分组谓词 groupSessions（§6.19 双源：已订阅走 core 9 态完整派生；未订阅按
// SessionSummary.status 二分，dead 优先「最近」组）+ 未读集合（§6.3 客户端 diff）。
// hasBlockingOverlay 输入经 sessions-runtime 注册口（registerOverlayPendingReader）喂入，
// 分区数据接线已由 companion-bridge 落位（form/planReview 分区 + dialog 计数）——waiting 态可达。
//
// 交互：点击行 → markSessionVisited（点入即清）→ core selectSession 13 步切入链 →
// navigateRoute('chat')（路由状态机单点转移，dead 会话同样可入——F14 已退出历史只读 +
// 动作 Sheet 重新打开链路）；长按 480ms 打开 SessionActionsSheet（移动 >8px 取消），
// contextmenu/Shift+F10 同一 Sheet 入口（§9.1.5/AC-31 长按替代路径）；行上抛 actions 事件
// 与长按共用 openSheet('sessionActions') 槽位；新建入口上抛 new-task 由 App 转
// openSheet('newTask')（现 wiring 即终态：Sheet 槽位统一归 App 的 sheet-manager 单例编排）。
//
// 数据新鲜度（B9）：路由进入本屏挂载即 loadSessions 主动重拉一次（App connected 边沿之外
// 的第二入口）+ 列表体下拉刷新手势（滚到顶时触摸下拉超阈值触发一次重拉；纯事件驱动无
// 定时器——ADR-0190；阈值具名常量）。首次拉取未完成且列表空时呈现骨架行（§9.1.4
// 「加载|骨架行；不显示假数据」/AC-20，纯 CSS 无定时器）。
import { computed, onBeforeUnmount, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { MessageSquare, Plus, Search, SlidersHorizontal } from '@lucide/vue'
import { Button, EmptyState, Input } from '@taiji/ui'
import { hasSessionBackgroundWork } from '@taiji/shared'
import type { MobileGroupingDeps, MobileSessionRowModel } from '../shell/sessions-runtime'
import {
  groupSessions,
  isSessionUnread,
  overlayPendingOf,
  saveSessionsListScroll,
  sessionById,
  sessionExcerptOf,
  sessionsListScrollRestore,
  sessionsQuery,
} from '../shell/sessions-runtime'
import {
  chatStore,
  loadSessions,
  selectSession,
  sessionList,
  sessionStore,
} from '../shell/app-runtime'
import { hasRunningSubagents } from '../shell/subagent-records'
import { groupedList, matchesQuery as matchQuery, projectGroupDisplayName, projectGroupLabel, useSessionGroupMode } from '../shell/grouping'
import { navigateRoute } from '../shell/route'
import { activeSheet, closeSheet, openSheet } from '../shell/sheet-manager'
import { markSessionVisited } from '../shell/sessions-runtime'
import type { SessionSummary } from '@taiji/shared'
import { DEFAULT_PROJECT_ID } from '@taiji/shared'
import SessionRow from '../components/SessionRow.vue'
import SessionActionsSheet from '../features/SessionActionsSheet.vue'

const emit = defineEmits<{
  (e: 'new-task'): void
}>()

const { t } = useI18n()

const loadError = computed(() => sessionStore.listLoadError.value)
const activeId = computed(() => sessionStore.activeId.value)

/** 分组谓词输入束（单例分区读口；overlay 输入经注册口——见 app-runtime 段注释） */
const groupingDeps: MobileGroupingDeps = {
  chat: chatStore,
  isSubscribed: (sid) => chatStore.isHydrated(sid) || chatStore.isActive(sid),
  isActive: (sid) => chatStore.isActive(sid),
  isCompacting: (sid) => chatStore.isCompacting(sid),
  // hasBackgroundWork 双源合成（E13）：summary 计数谓词为主源（shared
  // hasSessionBackgroundWork——未订阅会话由摘要帧点亮，不再依赖分区订阅）；subagent
  // 分区作点开会话时的实时细粒度补充（分区帧先于摘要发布边沿到达，判据同 shared 单源），
  // 两源取并集（任一说有后台工作即亮）。
  hasBackgroundWork: (sid) => {
    const s = sessionById.value.get(sid)
    return (s !== undefined && hasSessionBackgroundWork(s)) || hasRunningSubagents(sid)
  },
  hasBlockingOverlay: (sid) => overlayPendingOf(sid),
  isUnread: (sid) => isSessionUnread(sid),
  // occupancy turn 维（E3）：点开运行中会话行状态即时 streaming，不等 message_start 回放自愈
  occupancyTurn: (sid) => chatStore.sessionPhase(sid).turn,
}

/** 双源分组（computed 体内读 chat 分区/未读集建立响应式依赖——列表 N 小，整表重算） */
const grouped = computed(() => groupSessions(sessionList.value, groupingDeps))

// ── 搜索（§7.1 会话列表「搜索」）──────────────────────────────────────────────

// §6.7「列表滚动位置与搜索词恢复」：屏随路由 v-if 卸载，搜索词直绑 sessions-runtime
// 模块级 ref（跨挂载存活；往返 chat → 列表不清空）
const query = sessionsQuery

/** 三模式聚合 + 三字段搜索（r2-s3 G1-G3）：过滤在聚合后组内应用，不跨组重排（spec §9.1.6） */
const { mode: groupModeRef, setMode: setGroupMode } = useSessionGroupMode()
const groups = computed(() => {
  const all: MobileSessionRowModel[] = [...grouped.value.inProgress, ...grouped.value.recent]
  const filtered = all.filter((m) => matchQuery(m, query.value, excerptOf(m)))
  return groupedList(filtered, groupModeRef.value, groupingDeps)
})

/** 摘要行文本：已订阅 = 末条消息摘录；未订阅/dead = cwd 尾段（口径见 SessionRow 头注） */
function excerptOf(model: MobileSessionRowModel): string {
  if (groupingDeps.isSubscribed(model.summary.id)) {
    return sessionExcerptOf(model.summary.id, chatStore)
  }
  const parts = model.summary.cwd.split('/').filter((p) => p !== '')
  return parts[parts.length - 1] ?? model.summary.cwd
}

// ── 点入会话（点入即清 + 切入链 + 路由转移）────────────────────────────────────

async function onOpenSession(sessionId: string): Promise<void> {
  // 长按弹 Sheet 后的 click 穿透抑制（长按 fire 的那次 press 的伴生 click 才抑制——
  // 按 press 序列对齐，长按后在行外松手不会污染下一次点击）
  if (suppressPressSeq !== 0 && suppressPressSeq === pressSeq) {
    suppressPressSeq = 0
    return
  }
  markSessionVisited(sessionId)
  try {
    await selectSession(sessionId)
  } catch (e) {
    // 降级策略：切入失败不阻断导航（聊天视图呈现失败态可重试）；console 留痕不占用
    // 错误条单槽（对齐 restoreSession 降级口径）
    console.warn('[sessions] selectSession failed:', sessionId, e)
  }
  navigateRoute('chat')
}

// ── 长按手势（480ms 打开 / 移动 >8px 取消；spec A9/V3）──────────────────────────

const LONG_PRESS_MS = 480
const LONG_PRESS_CANCEL_MOVE_PX = 8

/** 动作 Sheet 目标会话（null = 无目标；Sheet 挂载条件见模板） */
const actionTarget = ref<SessionSummary | null>(null)

let pressTimer: ReturnType<typeof setTimeout> | null = null
let pressStart: { x: number; y: number } | null = null
/** 抑制目标（S3-B09：此前是全局布尔，长按后在行外松手也把下一次任意行点击吞掉——
 *  改为绑定「被长按的那一行」的 press 序列：只有同一行的伴生 click 才抑制）。 */
let suppressPressSeq = 0
let pressSeq = 0

function onRowPointerDown(session: SessionSummary, e: PointerEvent): void {
  clearPressTimer()
  pressSeq += 1
  pressStart = { x: e.clientX, y: e.clientY }
  const seq = pressSeq
  pressTimer = setTimeout(() => {
    pressTimer = null
    suppressPressSeq = seq
    actionTarget.value = session
    openSheet('sessionActions')
  }, LONG_PRESS_MS)
}

function onRowPointerMove(e: PointerEvent): void {
  if (pressStart === null) return
  const dx = e.clientX - pressStart.x
  const dy = e.clientY - pressStart.y
  // 移动超阈值 = 滚动/滑动意图，取消长按判定
  if (Math.hypot(dx, dy) > LONG_PRESS_CANCEL_MOVE_PX) clearPressTimer()
}

function onRowPointerEnd(): void {
  clearPressTimer()
}

function clearPressTimer(): void {
  pressStart = null
  if (pressTimer !== null) {
    clearTimeout(pressTimer)
    pressTimer = null
  }
}

// §6.7 列表滚动位置恢复：列表体容器（挂载回填模块级记录、卸载前记录 scrollTop）
const listEl = ref<HTMLElement | null>(null)

// ── 进列表重拉 + 首拉骨架（B9 / §9.1.4 AC-20）──────────────────────────────

/** 首次拉取完成标志（仅本挂载周期；App 边沿可能在挂载前已拉——列表在场则骨架不出现） */
const firstLoadDone = ref(false)

/** 骨架分支判据（加载中 = 尚无错误 + 首拉未完成 + 列表空；不显示假数据，§9.1.4/AC-20） */
const showSkeleton = computed(() => !firstLoadDone.value && !loadError.value && sessionList.value.length === 0)

/** 骨架行条数（§9.1.4 允 3-5 条，取 5；具名常量供测试同源） */
const SKELETON_ROW_COUNT = 5

onMounted(() => {
  if (listEl.value) listEl.value.scrollTop = sessionsListScrollRestore()
  // B9：进入会话列表主动重拉（列表页第二入口；失败落 store.listLoadError → 错误行显因可重试）
  void loadSessions().finally(() => {
    firstLoadDone.value = true
  })
  // [OQ-1 第三拉取时机] 可见性恢复边沿（E 程序用户裁决采纳推荐：列表页可见时拉一次
  // config.sessions 快照，事件驱动非轮询——ADR-0190 禁令不触）：回前台瞬间拉一次，
  // 消除断连窗口内错过的增量边沿陈旧窗。复用 App.vue onVisibilityChange 同款挂法；
  // 屏随路由 v-if 卸载，监听随卸载摘除（非常驻）。
  document.addEventListener('visibilitychange', onVisibilityPull)
})

function onVisibilityPull(): void {
  if (document.visibilityState === 'visible') void loadSessions()
}

// ── 下拉刷新（B9；纯事件驱动无定时器——ADR-0190；仅列表滚到顶时生效防滚动冲突）──

/** 下拉触发阈值 px（具名常量；触摸下拉越过即触发一次重拉，一次触摸序列至多一次） */
const PULL_REFRESH_THRESHOLD_PX = 72

const isRefreshing = ref(false)
let pullStartY: number | null = null
let pullFired = false

async function triggerRefresh(): Promise<void> {
  if (isRefreshing.value) return
  isRefreshing.value = true
  try {
    await loadSessions()
  } finally {
    isRefreshing.value = false
  }
}

function onTouchStart(e: TouchEvent): void {
  pullStartY = e.touches[0]?.clientY ?? null
  pullFired = false
}

function onTouchMove(e: TouchEvent): void {
  if (pullStartY === null || pullFired || isRefreshing.value) return
  const y = e.touches[0]?.clientY ?? 0
  // 仅列表滚到顶（scrollTop <= 0）时累计下拉；未到顶时起点跟随当前触点——
  // 到顶那一刻从零起算增量（P3-3 审查修复：固定起点会把中部分滑的位移误累计成下拉）
  if (listEl.value !== null && listEl.value.scrollTop > 0) {
    pullStartY = y
    return
  }
  const dy = y - pullStartY
  if (dy >= PULL_REFRESH_THRESHOLD_PX) {
    pullFired = true
    void triggerRefresh()
  }
}

function onTouchEnd(): void {
  pullStartY = null
}

// 屏卸载（路由切走）时长按计时器与 actionSheet 槽位不残留（Sheet 生命周期联动 §7.1 的
// 消费方事件点职责——manager 不反向 watch）；滚动位置先于卸载记录（onUnmounted 时
// DOM 已摘除读不到 scrollTop，onBeforeUnmount 仍在）
onBeforeUnmount(() => {
  if (listEl.value) saveSessionsListScroll(listEl.value.scrollTop)
  clearPressTimer()
  // [OQ-1] 屏随路由 v-if 卸载：可见性拉取监听随卸载摘除（非常驻）
  document.removeEventListener('visibilitychange', onVisibilityPull)
})
onUnmounted(() => {
  if (activeSheet.value === 'sessionActions') closeSheet()
})

// Sheet 关闭即清目标（S3-B11：此前 actionTarget 常驻持陈旧 SessionSummary 引用，
//  列表刷新后可能指向已消失的会话）
watch(activeSheet, (next) => {
  if (next !== 'sessionActions') actionTarget.value = null
})

function onRetry(): void {
  void loadSessions()
}

function onClearSearch(): void {
  query.value = ''
}

/** 行上抛 actions（contextmenu/Shift+F10 长按替代路径，§9.1.5/AC-31）→ 与长按同一 Sheet */
function onRowActions(session: SessionSummary): void {
  actionTarget.value = session
  openSheet('sessionActions')
}
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col" data-testid="sessions-screen">
    <!-- 屏头：设置入口（36px 低强调容器钮）+ 屏级标题（§13.2 --m-text-display）+ 分组切换与
         新建入口（44px 触控档）；页头不显示版本号（版本信息只放设置页「关于」） -->
    <div class="flex shrink-0 items-center justify-between px-3 pt-1 pb-1">
      <div class="flex min-w-0 items-center gap-2">
        <!-- spec §9.1.2「36px 低强调圆形按钮」与原型 radius 10px 圆角方形冲突——取原型：
             10px 圆角（§13.3 封闭刻度档）+ --surface 底 + 1px --border；图标 16px 达 ≥16px -->
        <Button
          variant="secondary"
          size="icon-36"
          class="rounded-[10px] bg-surface"
          data-testid="sessions-settings"
          :aria-label="t('mobile.settings.title')"
          :title="t('mobile.settings.title')"
          @click="navigateRoute('settings')"
        >
          <SlidersHorizontal class="size-4" />
        </Button>
        <!-- 屏级标题（spec §13.2 L979：--m-text-display 22px / 700，行高标题档 1.32） -->
        <h1 class="min-w-0 truncate text-[length:var(--m-text-display)] font-bold leading-[var(--m-leading-tight)] text-neutral-fg">{{ t('mobile.tabs.sessions') }}</h1>
      </div>
      <div class="flex items-center gap-1">
        <!-- 分组三段切换（spec §9.1.2-3/L303、§9.1.6 L350：文字标签「按时间 / 按项目 / 按状态」。
             spec「尺寸略小于新建按钮」落型 = 容器热区 44px（--m-tap）+ 视觉字号 --m-text-cap 12px
             （§13.2 11-13px 档，calc 缩放）；互斥 aria-pressed 保留（§9.1.6） -->
        <div class="flex items-center rounded-md border border-neutral-line bg-surface" data-testid="sessions-group-switch" role="group">
          <!-- taste:allow-native-button 分段控件（aria-pressed 互斥语义，@taiji/ui Button 无分段形态——DirSelectPopover 先例同通道） -->
          <button
            v-for="seg in (['time', 'project', 'status'] as const)"
            :key="seg"
            type="button"
            class="flex h-[44px] items-center rounded-md px-2 text-[length:var(--m-text-cap)] font-medium transition-colors"
            :class="groupModeRef === seg ? 'bg-accent-soft text-accent' : 'text-neutral-mid hover:text-neutral-fg'"
            :data-testid="`sessions-group-${seg}`"
            :aria-pressed="groupModeRef === seg"
            @click="setGroupMode(seg)"
          >
            {{ t(`mobile.sessions.groupMode_${seg}`) }}
          </button>
        </div>
        <Button
          variant="ghost"
          size="icon-44"
          data-testid="sessions-new-task"
          :aria-label="t('mobile.sessionList.newTask')"
          :title="t('mobile.sessionList.newTask')"
          @click="emit('new-task')"
        >
          <Plus class="size-5" />
        </Button>
      </div>
    </div>

    <!-- 搜索框（spec §9.1.2-2/§13.3：高 44px、radius 12px、页边距 16px、占位字号 --m-text-callout 15px；
         左侧 18px --dim 放大镜，Input 原语几何经 class 覆写、绝对 px 防 rem 漂移） -->
    <div class="shrink-0 px-4 pb-2">
      <div class="relative">
        <Search
          class="pointer-events-none absolute top-1/2 left-[12px] size-[18px] -translate-y-1/2 text-neutral-dim"
          aria-hidden="true"
          data-testid="sessions-search-icon"
        />
        <Input
          v-model="query"
          :placeholder="t('mobile.sessions.searchPlaceholder')"
          class="h-[44px] rounded-lg pl-[38px] pr-[12px] text-[length:var(--m-text-callout)]"
          data-testid="sessions-search"
        />
      </div>
    </div>

    <!-- 列表体（滚动容器：卸载前记录/挂载回填 scrollTop，§6.7 滚动位置恢复；触摸下拉刷新 B9） -->
    <div
      ref="listEl"
      class="min-h-0 flex-1 overflow-y-auto px-2 pb-2"
      @touchstart="onTouchStart"
      @touchmove="onTouchMove"
      @touchend="onTouchEnd"
      @touchcancel="onTouchEnd"
    >
      <!-- 下拉刷新进行中指示（role=status；无定时器，随 loadSessions promise 生命周期） -->
      <p
        v-if="isRefreshing"
        data-testid="sessions-refreshing"
        role="status"
        class="px-2 py-1 text-center text-xs text-neutral-mid"
      >
        {{ t('mobile.sessions.refreshing') }}
      </p>

      <p
        v-if="loadError"
        data-testid="sessions-error"
        class="cursor-pointer rounded px-2 py-3 text-sm text-danger"
        role="alert"
        @click="onRetry"
      >
        {{ loadError ?? t('mobile.sessionList.loadFailed') }}
      </p>

      <!-- 首拉加载骨架（§9.1.4「加载|骨架行；不显示假数据」/AC-20；纯 CSS pulse 无定时器） -->
      <div
        v-else-if="showSkeleton"
        data-testid="sessions-skeleton"
        class="flex flex-col gap-1"
        aria-hidden="true"
      >
        <div
          v-for="i in SKELETON_ROW_COUNT"
          :key="i"
          class="flex min-h-[72px] items-start rounded-md bg-surface px-2 py-2.5"
          data-testid="sessions-skeleton-row"
        >
          <div class="flex w-full flex-col gap-2">
            <div class="h-4 w-1/3 animate-pulse rounded bg-neutral-line" />
            <div class="h-3 w-2/3 animate-pulse rounded bg-neutral-line" />
          </div>
        </div>
      </div>

      <!-- 全空态（无会话）：三要素空态 + 新建行动 -->
      <EmptyState
        v-else-if="sessionList.length === 0"
        :icon="MessageSquare"
        :title="t('mobile.sessionList.empty')"
        :description="t('mobile.sessions.emptyDescription')"
      >
        <Button data-testid="sessions-empty-new-task" class="h-11" @click="emit('new-task')">
          {{ t('mobile.sessionList.newTask') }}
        </Button>
      </EmptyState>

      <!-- 搜索无匹配：三要素空态 + 清空搜索行动 -->
      <EmptyState
        v-else-if="groups.length === 0"
        :icon="Search"
        :title="t('mobile.sessions.searchEmptyTitle')"
        :description="t('mobile.sessions.searchEmptyDescription', { query })"
      >
        <Button variant="ghost" data-testid="sessions-clear-search" @click="onClearSearch">
          {{ t('mobile.sessions.searchClear') }}
        </Button>
      </EmptyState>

      <template v-else>
        <!-- 三模式分组渲染（空组不渲染——groups 已滤空；组头超长省略 spec §9.1.4） -->
        <section
          v-for="g in groups"
          :key="`${groupModeRef}-${g.key}`"
          :data-testid="`sessions-group-${g.key}`"
          class="pb-2"
        >
          <h2 class="truncate px-2 pb-1 text-xs font-medium text-neutral-mid">
            {{ groupModeRef === 'project' ? `${projectGroupLabel(g.key === DEFAULT_PROJECT_ID ? t('mobile.sessions.groupProjectDefault') : projectGroupDisplayName(g.rows), g.rows)} · ${g.rows.length}` : t(`mobile.sessions.group_${groupModeRef}_${g.key}`, { count: g.rows.length }) }}
          </h2>
          <ul class="flex flex-col gap-1">
            <SessionRow
              v-for="model in g.rows"
              :key="model.summary.id"
              :model="model"
              :active="model.summary.id === activeId"
              :excerpt="excerptOf(model)"
              @open="onOpenSession"
              @actions="onRowActions"
              @pointerdown="onRowPointerDown(model.summary, $event)"
              @pointermove="onRowPointerMove"
              @pointerup="onRowPointerEnd"
              @pointercancel="onRowPointerEnd"
            />
          </ul>
        </section>
      </template>
    </div>

    <!-- 长按动作 Sheet（sheet-manager 单例槽位条件挂载；§6.13/§6.5 浮层纪律） -->
    <SessionActionsSheet
      v-if="activeSheet === 'sessionActions'"
      :session="actionTarget"
    />
  </div>
</template>
