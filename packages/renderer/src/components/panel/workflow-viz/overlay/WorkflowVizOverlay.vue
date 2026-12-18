<!--
  WorkflowVizOverlay —— overlay 工作区壳（overlay 重构：两层 tab 信息架构 L1/L2，
  demo-v2.html 骨架对齐：.bar1 54px 三段分段 + 右侧唯一关闭钮、.bar2 48px 二级 tab）。

  props 契约（api.md「消费者替代落点」节）：仅 { open, sessionId }——L1/L2 tab、激活
  run、激活画布全部内部读 core workspace 单一权威（getWorkspaceState，写入只经 core
  转移函数），壳零本地 tab 副本（消除渲染层模块级 tab 状态与 core 开关态双权威）。
  结构（design F1/F3）：
  - L1 一级 tab 条：三段（工作流/定时任务/画布，段集 = deriveOverlayTabSegments 注册表
    派生）+ 右侧唯一关闭钮（tab 兄弟独立可聚焦按钮）。tablist/tab/aria-selected/
    aria-controls + roving tabindex + 方向键/Home/End。
  - L2 二级 tab 条：每 L1 固定列表 tab（不可关闭，恒居首）+ 可关闭 run 实例/画布详情
    tab（状态点 / 同名消歧 resolveRunTabTitle / 关闭钮独立）。关闭激活 tab 回退规则
    （左邻→右邻→固定列表）由 core closeTab 构造性承担；溢出横向滚动 + 激活滚入视野。
  - body 三视图容器（常驻 id 锚供 L1 aria-controls；内容按 L1 挂载/卸载——切走即卸载
    订阅与 tick，资源门控构造性成立）：
      workflow：有激活 run tab 挂 run/WorkflowInstancePage（非激活 run 不挂载），
                否则渲染 pages/WorkflowListPage；
      scheduler：pages/SchedulerPane（ViewHost 承载插件树，empty=placeholder）；
      canvas：有激活画布 tab 挂 pages/CanvasDetailHost（:key 重挂不保活），否则
              pages/CanvasListPage。
  - run 过期清理归壳（design F2）：watch recordsOf(sessionId)——runId 不在 store 记录
    的实例 tab 调 core removeRunTab（tab 与 per-run 状态一并清除并按关闭规则回退）。

  生命周期：ESC 不在本壳监听（唯一属主 = 栈序编排器，直接关 core 开合态）；关闭通道
  两路（L1 行右侧关闭钮 / 点遮罩）→ emit close → Host 调 closeWorkflowVizOverlay
  （core 同步清空 workspace——浮层关闭即卸载清空，v-if 全量挂卸零 DOM 残留）。焦点
  陷阱与焦点契约同 OverlayShell 手法（open → 注册面板 + focus；关闭 → 注销 + 焦点回
  composer）。动效仅 transform/opacity（reduced-motion 由 style.css 全局双通道兜底）。
-->
<template>
  <div
    v-if="open"
    class="fixed inset-0 z-[var(--z-dialog)] flex items-center justify-center bg-scrim"
    data-testid="overlay-root"
    @click.self="emit('close')"
    @pointerdown.stop
  >
    <section
      ref="panelRef"
      class="relative flex h-[88%] w-[92%] flex-col overflow-hidden rounded-lg border border-hairline bg-surface shadow-3 outline-none"
      role="dialog"
      aria-modal="true"
      :aria-label="t('panel.workflowViz.overlayTitle')"
      tabindex="-1"
      data-testid="overlay-panel"
      data-find-surface="overlay"
      @click.stop
    >
      <!-- L1 一级 tab 条（demo-v2 .bar1 54px）：三段分段控件 + 右侧唯一关闭钮 -->
      <div class="ov-bar1 flex h-[54px] flex-none items-center justify-between gap-3 pl-4 pr-3" data-testid="overlay-l1-bar">
        <nav
          class="ov-seg flex items-center gap-[3px] rounded-[10px] bg-bg-input p-[3px]"
          role="tablist"
          :aria-label="t('panel.workflowViz.l1TablistAriaLabel')"
          data-testid="overlay-l1-tablist"
          @keydown="onL1Keydown"
        >
          <Button
            v-for="seg in l1Segments"
            :id="`overlay-l1-${seg.l1}`"
            :key="seg.l1"
            type="button"
            role="tab"
            variant="ghost"
            class="ov-seg-btn h-[36px] flex-none gap-[7px] rounded-[7px] px-4 text-[length:var(--text-sm)] font-medium text-neutral-mid hover:bg-transparent hover:text-neutral-fg"
            :class="seg.l1 === l1 ? 'bg-surface-hover font-semibold text-neutral-fg hover:bg-surface-hover' : ''"
            :aria-selected="seg.l1 === l1"
            :aria-controls="`overlay-view-${seg.l1}`"
            :tabindex="seg.l1 === l1 ? 0 : -1"
            :data-testid="`overlay-l1-${seg.l1}`"
            @click="onL1Click(seg.l1)"
          >
            <component :is="seg.icon" class="size-4 shrink-0" :class="seg.l1 === l1 ? 'text-accent' : ''" aria-hidden="true" />
            {{ seg.label }}
          </Button>
        </nav>
        <!-- 唯一关闭钮（L1 tab 兄弟独立可聚焦按钮；遮罩点击是第二通道） -->
        <Button
          variant="ghost"
          size="icon"
          class="size-[34px] flex-none rounded-lg text-neutral-mid hover:text-neutral-fg"
          :aria-label="t('panel.workflowViz.overlayClose')"
          :title="t('panel.workflowViz.overlayClose')"
          data-testid="overlay-close"
          @click="emit('close')"
        >
          <X class="size-[18px]" aria-hidden="true" />
        </Button>
      </div>

      <!-- L2 二级 tab 条（demo-v2 .bar2 48px；高度用 px 直写——html 根字号为 --text-base
           14px，rem 档位（h-12 = 3rem）实际渲染 42px，与 demo 基准漂移）：固定列表 tab +
           可关闭实例/详情 tab；溢出横向滚动（滚动条隐藏类在 scoped），激活 tab 滚入视野 -->
      <div class="flex h-[48px] flex-none items-center gap-3 border-b border-hairline pl-4 pr-3" data-testid="overlay-l2-bar">
        <nav
          ref="l2NavRef"
          class="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          role="tablist"
          :aria-label="t('panel.workflowViz.l2TablistAriaLabel')"
          data-testid="overlay-l2-tablist"
          @keydown="onL2Keydown"
        >
          <div
            v-for="tab in l2Tabs"
            :id="`overlay-l2-tab-${tab.key}`"
            :key="tab.key"
            role="tab"
            class="flex h-[32px] max-w-[260px] flex-none cursor-pointer items-center gap-[2px] rounded border border-transparent text-[length:var(--text-sm)] text-neutral-mid transition-[background-color,color,border-color] duration-[var(--duration-fast)] hover:bg-surface-hover hover:text-neutral-fg"
            :class="tab.key === activeL2Key ? 'border-[color:var(--border-strong)] bg-surface-hover text-neutral-fg' : ''"
            :aria-selected="tab.key === activeL2Key"
            :aria-controls="`overlay-view-${l1}`"
            :tabindex="tab.key === activeL2Key ? 0 : -1"
            :data-testid="`overlay-l2-tab-${tab.key}`"
            :title="tab.title"
            @click="onL2Click(tab)"
          >
            <span class="ov-l2-main flex h-full min-w-0 items-center gap-[7px] pl-[11px]" :class="tab.closable ? 'pr-1' : 'pr-[11px]'">
              <span v-if="tab.dotClass" class="size-1.5 flex-none rounded-full" :class="tab.dotClass" data-testid="overlay-l2-tab-dot" />
              <span class="block min-w-0 max-w-[200px] truncate whitespace-nowrap" :class="tab.key === activeL2Key ? 'font-semibold' : ''">{{ tab.title }}</span>
            </span>
            <!-- 关闭钮：tab 内独立可聚焦按钮（外层 tab 为 div role=tab——避免 button 嵌套
                 禁令；固定列表 tab 不渲染）。canvas 关闭走 renderer 包装（closedByUser
                 打标），run 走 core closeTab -->
            <Button
              v-if="tab.closable"
              variant="ghost"
              size="icon"
              class="ov-l2-close mr-1 size-6 flex-none rounded-[5px] text-neutral-mid hover:bg-danger-soft hover:text-danger"
              :aria-label="t('panel.workflowViz.tabClose', { title: tab.title })"
              :data-testid="`overlay-l2-tab-close-${tab.key}`"
              @click.stop="closeL2Tab(tab)"
            >
              <X class="size-3" aria-hidden="true" />
            </Button>
          </div>
        </nav>
      </div>

      <!-- body：三视图容器（v-show 常驻 id 锚 → L1 tab aria-controls 不悬空；内容 v-if
           按 L1 挂载/卸载——切走即卸载对话订阅与展示 tick，资源门控构造性成立） -->
      <div
        v-show="l1 === 'workflow'"
        id="overlay-view-workflow"
        role="tabpanel"
        :aria-labelledby="`overlay-l1-workflow`"
        class="flex min-h-0 min-w-0 flex-1 flex-col"
        data-testid="overlay-view-workflow"
      >
        <template v-if="l1 === 'workflow'">
          <!-- 实例页（非激活 run 不挂载——切 run = 整页卸载，订阅/滚动/明细状态构造性隔离） -->
          <WorkflowInstancePage
            v-if="activeRunId !== null"
            :session-id="sessionId"
            :run-id="activeRunId"
          />
          <WorkflowListPage v-else :session-id="sessionId" />
        </template>
      </div>
      <div
        v-show="l1 === 'scheduler'"
        id="overlay-view-scheduler"
        role="tabpanel"
        :aria-labelledby="`overlay-l1-scheduler`"
        class="flex min-h-0 min-w-0 flex-1 flex-col"
        data-testid="overlay-view-scheduler"
      >
        <SchedulerPane v-if="l1 === 'scheduler'" :session-id="sessionId" />
      </div>
      <div
        v-show="l1 === 'canvas'"
        id="overlay-view-canvas"
        role="tabpanel"
        :aria-labelledby="`overlay-l1-canvas`"
        class="flex min-h-0 min-w-0 flex-1 flex-col"
        data-testid="overlay-view-canvas"
      >
        <template v-if="l1 === 'canvas'">
          <!-- 画布详情（:key 重挂不保活——重挂重置视口/选中态，构造性取代 KeepAlive） -->
          <CanvasDetailHost
            v-if="activeCanvasId !== null"
            :canvas-id="activeCanvasId"
            :session-id="sessionId"
          />
          <CanvasListPage v-else :session-id="sessionId" />
        </template>
      </div>

      <div
        v-show="l1 === 'artifact'"
        id="overlay-view-artifact"
        role="tabpanel"
        :aria-labelledby="`overlay-l1-artifact`"
        class="flex min-h-0 min-w-0 flex-1 flex-col"
        data-testid="overlay-view-artifact"
      >
        <ArtifactPane
          v-if="l1 === 'artifact'"
          :artifact-key="activeArtifactKey"
          :session-id="sessionId"
        />
      </div>

      <!-- 表面内查找（find-in-surface，与 OverlayShell 同挂法）：关闭清理由 FindBar
           自身卸载兜底承接（壳 v-if 全量挂卸） -->
      <FindBar surface-kind="overlay" />
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { X } from '@lucide/vue'
import type { LucideIcon } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import FindBar from '@/components/find/FindBar.vue'
import WorkflowInstancePage from './run/WorkflowInstancePage.vue'
import WorkflowListPage from './pages/WorkflowListPage.vue'
import SchedulerPane from './pages/SchedulerPane.vue'
import CanvasListPage from './pages/CanvasListPage.vue'
import CanvasDetailHost from './pages/CanvasDetailHost.vue'
import { ArtifactPane } from '@taiji/ui/features/artifact'
import {
  activeArtifactKeyOf,
  activeCanvasIdOf,
  activeRunIdOf,
  deriveOverlayTabSegments,
  getWorkspaceState,
  isCanvasDetailTab,
  isRunTab,
  removeRunTab,
  resolveRunTabTitle,
  shortId,
  switchL1,
  switchL2,
  closeTab,
} from '@taiji/core/domain/overlay'
import { contributionIconComponent } from '@taiji/ui'
import { HOST_PLUGIN_ID } from '@taiji/core/extension-host'
import type { OverlayWorkspaceL1 } from '@taiji/core/domain/overlay'
import { closeCanvasTab as closeCanvasTabRenderer } from '@/composables/use-canvas-sync'
import { useWorkflowStore } from '@/stores/workflow'
import { focusComposer, registerOverlayFocusTrapPanel } from '@/composables/features/app/key-orchestrator'

const props = defineProps<{
  /** 浮层开合（core 开合态 SSOT 由 Host 透传；v-if 全量挂卸——关闭态 DOM 零痕迹）。 */
  open: boolean
  /** 工作区归属会话（workspace.sessionId 透传——L1 三视图的数据分区键）。 */
  sessionId: string
}>()

const emit = defineEmits<{
  /** 关闭动作统一出口（L1 行右侧关闭钮 / 点遮罩；ESC 归编排器直接关 core 开合态）。 */
  close: []
}>()

const { t } = useI18n()

// workspace（core 单一权威）直读：L1/L2 tab/激活 run/激活画布零本地副本
const workspace = getWorkspaceState()
const l1 = computed<OverlayWorkspaceL1>(() => workspace.l1)
const activeRunId = computed<string | null>(() => activeRunIdOf(workspace))
const activeCanvasId = computed<string | null>(() => activeCanvasIdOf(workspace))
const activeArtifactKey = computed(() => activeArtifactKeyOf(workspace))
const activeL2Key = computed<string>(() => workspace.l2[l1.value].activeKey)

// ── L1 三段（注册表派生段集；runs 段的 tab 标签键显式覆盖——注册表条目 labelKey 是
//    浮层标题键，L1 段标签独立词条）────────────────────────────────────────────

const L1_BY_SEGMENT_VALUE: Record<string, OverlayWorkspaceL1> = { runs: 'workflow', scheduler: 'scheduler', canvas: 'canvas', artifact: 'artifact' }

interface L1SegmentView {
  l1: OverlayWorkspaceL1
  label: string
  icon: LucideIcon
}

const l1Segments = computed<L1SegmentView[]>(() => {
  const L1_LABEL_KEY: Record<OverlayWorkspaceL1, string> = {
    workflow: 'panel.workflowViz.overlayL1Workflow',
    scheduler: 'panel.workflowViz.overlayTabScheduler',
    canvas: 'panel.workflowViz.overlayTabCanvas',
    artifact: 'panel.workflowViz.overlayTabArtifact',
  }
  return deriveOverlayTabSegments().map((seg) => {
    const l1Value = L1_BY_SEGMENT_VALUE[seg.value]
    if (l1Value === undefined) return null
    // 段 icon 解析单源（resolveContributionIcon 消费侧，与旧壳 segmentIconComponent 同一
    // 底座；本壳内联——控制器不再持展示工具，拆兼容导出后组件自取）
    return {
      l1: l1Value,
      label: t(L1_LABEL_KEY[l1Value]),
      icon: contributionIconComponent({ pluginId: HOST_PLUGIN_ID, contributionId: seg.value, icon: seg.icon }),
    }
  }).filter((seg): seg is L1SegmentView => seg !== null)
})

function onL1Click(target: OverlayWorkspaceL1): void {
  switchL1(target)
}

// ── run 记录（L2 run tab 标题消歧 / 状态点 / 过期清理的数据源）───────────────────

const records = computed(() => useWorkflowStore().recordsOf(props.sessionId).value)

function recordOf(runId: string) {
  return records.value.find((r) => r.runId === runId) ?? null
}

/** run 状态点（L2 tab 前缀；pill 同源口径：running 强调色 / interrupted+其余中性 / 终态成败）。 */
function runDotClass(status: string, outcome?: string): string {
  if (status === 'running') return 'bg-accent'
  if (outcome === 'done') return 'bg-success'
  if (outcome === 'failed') return 'bg-danger'
  return 'bg-neutral-dim opacity-50'
}

// ── L2 tab 视图模型（当前 L1 段的 tabs → 展示形状；标题消歧单源 resolveRunTabTitle）──

interface L2TabView {
  key: string
  title: string
  /** 固定列表 tab（不可关闭） */
  fixed: boolean
  closable: boolean
  /** 状态点类（run tab；其余 undefined = 不渲染） */
  dotClass?: string
  close?: () => void
}

const l2Tabs = computed<L2TabView[]>(() => {
  const seg = workspace.l2[l1.value]
  const LIST_LABEL_KEY: Record<OverlayWorkspaceL1, string> = {
    workflow: 'panel.workflowViz.overlayTabWorkflowList',
    scheduler: 'panel.workflowViz.overlayTabSchedulerList',
    canvas: 'panel.workflowViz.overlayTabCanvasList',
    artifact: 'panel.workflowViz.overlayTabArtifactList',
  }
  return seg.tabs.map((raw) => {
    if (isRunTab(raw)) {
      const record = recordOf(raw.runId)
      const openRunIds = new Set(seg.tabs.filter(isRunTab).map((tab) => tab.runId))
      const siblings = records.value.filter((r) => openRunIds.has(r.runId))
      return {
        key: raw.key,
        title: record !== null ? resolveRunTabTitle(record, siblings) : shortId(raw.runId),
        fixed: false,
        closable: true,
        dotClass: record !== null ? runDotClass(record.status, record.outcome) : runDotClass(''),
        close: () => closeTab(raw.key),
      }
    }
    if (isCanvasDetailTab(raw)) {
      return {
        key: raw.key,
        title: raw.title,
        fixed: false,
        closable: true,
        close: () => closeCanvasTabRenderer(raw.canvasId),
      }
    }
    return { key: raw.key, title: t(LIST_LABEL_KEY[l1.value]), fixed: true, closable: false }
  })
})

function onL2Click(tab: L2TabView): void {
  switchL2(tab.key)
}

/** 关闭编排：run 走 core closeTab（当前段内回退规则），canvas 走 renderer 包装
 *  （core closeCanvasTab 转移 + closedByUser 打标——core headless 不 import store）。 */
function closeL2Tab(tab: L2TabView): void {
  tab.close?.()
}

// ── run 过期清理（design F2：run 从 store 消失 → tab 移除并按关闭规则回退）────────
// watch recordsOf(sessionId)：过期 run 的 tab 与 per-run 状态由 core removeRunTab 一并
// 清除；重复清理（竞态窗口）在 core 是 no-op，合法。

watch(records, (list) => {
  const seg = workspace.l2.workflow
  for (const tab of [...seg.tabs]) {
    if (isRunTab(tab) && !list.some((r) => r.runId === tab.runId)) removeRunTab(tab.runId)
  }
})

// ── 激活 L2 tab 滚入视野（溢出横向滚动容器；切 tab / 关闭回退 / 跨会话重建均生效）──

const l2NavRef = ref<HTMLElement | null>(null)

watch(activeL2Key, (key) => {
  void nextTick(() => {
    l2NavRef.value
      ?.querySelector(`[data-testid="overlay-l2-tab-${key}"]`)
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  })
}, { immediate: true })

// ── roving tabindex 键盘导航（L1/L2 tablist 共用骨架：方向键循环 / Home / End；
//    焦点跟随激活位——aria-selected tab 持 tabindex=0 的模式推荐形态）──────────────

function onTablistKeydown(
  e: KeyboardEvent,
  tabIds: readonly string[],
  currentIndex: number,
  activate: (index: number) => void,
): void {
  const count = tabIds.length
  if (count === 0) return
  let next: number | null = null
  if (e.key === 'ArrowRight') next = (currentIndex + 1) % count
  else if (e.key === 'ArrowLeft') next = (currentIndex + count - 1) % count
  else if (e.key === 'Home') next = 0
  else if (e.key === 'End') next = count - 1
  if (next === null) return
  e.preventDefault()
  activate(next)
  void nextTick(() => {
    // roving：焦点移到新激活位（testid 属性选择器；键集为段名/tab 键，无选择器特殊字符冲突）
    document.querySelector<HTMLElement>(`[data-testid="${tabIds[next]}"]`)?.focus()
  })
}

function onL1Keydown(e: KeyboardEvent): void {
  const order = l1Segments.value.map((seg) => seg.l1)
  const testids = l1Segments.value.map((seg) => `overlay-l1-${seg.l1}`)
  const index = Math.max(0, order.indexOf(l1.value))
  onTablistKeydown(e, testids, index, (i) => switchL1(order[i]))
}

function onL2Keydown(e: KeyboardEvent): void {
  const order = l2Tabs.value.map((tab) => tab.key)
  const testids = l2Tabs.value.map((tab) => `overlay-l2-tab-${tab.key}`)
  const idx = order.indexOf(activeL2Key.value)
  onTablistKeydown(e, testids, idx === -1 ? 0 : idx, (i) => switchL2(order[i]))
}

// ── 焦点陷阱注册 + 焦点契约（OverlayShell 同手法：open → 注册面板 + focus 面板；
//    关闭 → 注销 + 焦点回 composer；Tab 事件本体归编排器浮层分支）────────────────

const panelRef = ref<HTMLElement | null>(null)
let wasOpen = false

watch(() => props.open, (isOpen) => {
  if (isOpen) {
    void nextTick(() => {
      panelRef.value?.focus()
      registerOverlayFocusTrapPanel(panelRef.value)
    })
  } else {
    registerOverlayFocusTrapPanel(null)
    if (wasOpen) focusComposer()
  }
  wasOpen = isOpen
}, { immediate: true })

onUnmounted(() => {
  registerOverlayFocusTrapPanel(null)
})
</script>

