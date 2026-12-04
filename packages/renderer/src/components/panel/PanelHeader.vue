<template>
  <!--
    展示组件 · panel-header（ui-replica M2：demo Workbench.vue .panelhead 40px 档形态）。
    demo 权威值（.app 变量 --hb-*）：卡头高 40（N16 单档终态）、内边距 0 14px、行 gap 8px、
    基色 --mid、字号 14px、底边框 1px --hairline 与对话流分隔（bg 沉底与对话流连成一体）。
    布局（demo shell spec §3.5 卡头构成 + 审计 R11 + 2026-10-14 用户裁决）：状态图标 + 会话名 + ... +
    [jsonl|对话/Trace|终端|drawer]——卡头只留会话级控件。目录/分支次要行按 R11 移除不回归
    （目录/分支在侧栏组头与 hover 卡承载）；.jsonl 文件名按钮按裁决恢复（R11 曾移除并登记
    「复用入口待归详情抽屉/右键菜单」，裁决结果：一键复制 JSONL 绝对路径属高频会话级操作，
    回归卡头右侧按钮组最前）。
    折叠态：收起/←/→ 三钮迁入卡头最左 chrome 槽位（34 宽 × 30 高，demo .pch）+ 新建任务钮（demo .hdr-fold）；
    非全屏 pl-[88px] 让位红黄绿（右缘 60），全屏态 pl-3.5。唤回侧栏靠 ⌘B + chrome 按钮。
    中线几何：main-panel 顶 y4（AppShell 上内边距）+ chat 卡 1px 上边框 = 卡头顶 y5，
    40px 高 → 中线 y25 = 窗口 chrome 行（AppNavControls top 9 + 32/2）与红黄绿（trafficLightPosition y16）共线。
    拖拽区：header 空白 -webkit-app-region:drag，交互元素 no-drag。
    背景 = bg-surface（沉底连体保留）。
  -->
  <header
    class="flex h-[40px] flex-shrink-0 items-center gap-2 border-b border-hairline bg-surface px-3.5 text-[length:var(--text-base)] text-neutral-mid [-webkit-app-region:drag]"
    :class="showChrome && !isFullscreen ? 'pl-[88px]' : 'pl-3.5'"
  >
    <!-- 折叠态 chrome 槽位：收起/←/→ + 新建任务（demo .pch ×3 + .hdr-fold）。
         组内 gap 8px（demo .panelhead gap）；整组 no-drag；flex-shrink:0 让会话名自动右移。 -->
    <div
      v-if="showChrome"
      class="flex shrink-0 items-center gap-2 [-webkit-app-region:no-drag]"
    >
      <Button
        variant="ghost"
        size="icon"
        class="nav-btn h-[30px] w-[34px] rounded-sm text-neutral-dim hover:bg-surface-hover hover:text-neutral-fg"
        :title="sidebarToggleTitle"
        :aria-label="t('panel.header.toggleSidebarAria')"
        data-testid="sidebar-collapse-toggle"
        @click="sidebar.toggleCollapsed()"
      >
        <PanelLeftOpen v-if="sidebar.collapsed" class="size-[17px]" stroke-width="1.6" />
        <PanelLeftClose v-else class="size-[17px]" stroke-width="1.6" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        class="nav-btn h-[30px] w-[34px] rounded-sm text-neutral-dim hover:bg-surface-hover hover:text-neutral-fg disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-neutral-dim"
        :disabled="!navigation.canBack"
        :title="t('panel.header.back')"
        :aria-label="t('panel.header.back')"
        @click="navigation.back()"
      >
        <ArrowLeft class="size-[17px]" stroke-width="1.8" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        class="nav-btn h-[30px] w-[34px] rounded-sm text-neutral-dim hover:bg-surface-hover hover:text-neutral-fg disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-neutral-dim"
        :disabled="!navigation.canForward"
        :title="t('panel.header.forward')"
        :aria-label="t('panel.header.forward')"
        @click="navigation.forward()"
      >
        <ArrowRight class="size-[17px]" stroke-width="1.8" />
      </Button>
      <!-- 新建任务钮（demo .hdr-fold：折叠态卡头唯一新建入口，展开态随组隐藏） -->
      <Button
        variant="ghost"
        size="icon"
        class="h-[30px] w-[30px] rounded-sm text-neutral-dim hover:bg-surface-hover hover:text-neutral-fg"
        :title="t('workspace.newTask')"
        :aria-label="t('workspace.newTask')"
        data-testid="panel-header-new-task"
        @click="onNewTask"
      >
        <Plus class="size-[17px]" stroke-width="1.8" />
      </Button>
    </div>
    <!-- [perf:animation] 2026-11 旋转挂 HTML 包装层而非 lucide svg 根：Chromium 不合成 SVG
         transform，animate-spin 落在 <component :is> 的 svg 根上 = 每帧主线程重绘 13px 矢量
         （实测该形态是「一直有动画在跑」布尔事实的主要来源：dev 消融全停 animate-spin 后
         GPU helper 17.4%→3.2%，单个 14px spinner 即 9.3%/4.2%）。两层：外层 span 挂
         translateZ(0) 提独立合成层，内层 span 挂 animate-spin（旋转重绘被限制在 13px 层内）。
         [必须分层] 同元素时 keyframes 隐式 from = translateZ(0)，两端同为单位矩阵 → 不转
         （分支审查 business-logic 探针实测）。
         形态零变化：span 尺寸 / inline-flex 对齐与原本 svg 一致，testid 仍在 svg 上（
         panel-session-icon 断言面不变）。 -->
    <span class="inline-flex shrink-0 items-center justify-center [transform:translateZ(0)]">
      <span class="inline-flex" :class="iconConfig.animation">
      <component
        :is="ICON_COMPONENTS[iconConfig.icon]"
        data-testid="panel-session-icon"
        :data-icon="iconConfig.icon"
        class="size-[13px] shrink-0"
        :class="iconConfig.color"
      />
      </span>
    </span>
    <!-- 会话名（demo 问题 7 裁决 + 审计 R11：卡头是「当前会话身份位」，只显会话名；
         目录/分支三重重复形态已删——侧栏组头/hover 卡为唯一承载）。长会话名截断优先
         发生于此，绝不盖右侧按钮组（按钮组 ml-auto + shrink-0）。 -->
    <div class="flex min-w-0 shrink items-center [-webkit-app-region:no-drag]">
      <span
        class="truncate"
        data-testid="panel-session-label"
        :title="sessionLabel || t('workspace.newTask')"
      >{{ sessionLabel || t('workspace.newTask') }}</span>
    </div>

    <div class="ml-auto flex items-center gap-2 [-webkit-app-region:no-drag]">
      <!-- session JSONL 文件名（id 前 8 位 + .jsonl）：点击复制磁盘真实绝对路径（2026-10-14
           用户裁决回归，见头注）。路径为空（pi 延迟写入窗口，规则 #6）时不渲染。放右侧按钮组最前。
           [U7] overlay 移除后恒用主 sessionFile（不再有 overlaySessionFile 两态）。 -->
      <Button
        v-if="sessionFile"
        variant="ghost"
        data-testid="panel-session-file"
        class="h-5 shrink-0 gap-1 rounded-sm px-1 font-mono text-[length:var(--text-2xs)] text-neutral-dim hover:bg-surface-hover hover:text-neutral-fg [-webkit-app-region:no-drag]"
        :title="t('panel.header.copySessionFile')"
        @click="copy(sessionFile, 'file')"
      >
        <Check v-if="copied === 'file'" class="size-3 text-accent" />
        <FileText v-else class="size-3 opacity-60" />
        <span>{{ shortFileName }}</span>
      </Button>
      <!-- session-trace（D5a）：「对话 | Trace」SegmentedTab。视图态 per-session 分区（store
           view 字段），切换仅切 main 区渲染分支，不重建数据（A42）。
           landing（无 session）恒渲染但 disabled（demo Workbench.vue 卡头分段
           :disabled="route.name === 'new-task'" 同款——分段是卡头常驻形态，空态不可点）。 -->
      <TraceViewToggle
        :model-value="tracePartition.view"
        :disabled="!sessionId"
        @update:model-value="onTraceViewChange"
      />
      <!-- ExtensionHost panel.header 挂载点（audit §12.1，MountPointRegistry panel.header）。
           plugin 经 views.update 贡献 header action 视图 → ViewHost 渲染。
           empty="hidden"：无贡献时整组件零 DOM，不挤压右侧内置按钮。见 02-extension-host-wiring.md。 -->
      <ViewHost
        v-if="sessionId"
        view-id="panel.header"
        :scope="{ kind: 'session', sessionId }"
        empty="hidden"
      />
      <!-- 终端开关（三卡化 2026-10-04 迁入顶栏：鼠标路径入口与其它容器开关同区，
           位于右侧抽屉开关左边）。恒显（不随折叠态 chrome 迁移、不随 sessionId 消失
           ——landing 态也开终端区）。 -->
      <TerminalToggleButton />
      <!-- SideDrawer toggle（always-visible）。demo 形态：30×30 钮 + 17px 图标（--hb-btn/--hb-icon），
           开态无选中视觉（demo 选中态范式不含卡头开关钮），开关反馈由抽屉面板本身承担。
           折叠态恒显（demo .app.folded 隐藏规则不波及 .tbtn 开关钮）：折叠后侧栏消失，
           本钮是右抽屉唯一鼠标入口，隐藏即鼠标路径无法开右抽屉。 -->
      <Button
        variant="ghost"
        size="icon"
        class="size-[30px] rounded-sm text-neutral-dim hover:bg-surface-hover hover:text-neutral-fg [-webkit-app-region:no-drag]"
        data-testid="drawer-toggle"
        :title="t('panel.sideDrawer.title')"
        @click="emit('toggleDrawer')"
      >
        <PanelRight class="size-[17px]" stroke-width="1.6" />
      </Button>
      <!-- 三点更多 ⋯（G2-005 rename 等）全 DEFERRED，按 G3-002 hide 规则不显示 -->
    </div>
  </header>
</template>

<script setup lang="ts">
 
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { PanelLeftOpen, PanelLeftClose, PanelRight, ArrowLeft, ArrowRight, Plus, RefreshCw, ArrowUpCircle, Hourglass, Wrench, Zap, Ban, AlertCircle, FileText, Check, Loader2 } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { useNavigationStore } from '@/stores/navigation'
import { useSidebarStore } from '@/stores/sidebar'
import { useSidebar } from '@/composables/features/sidebar/useSidebar'
import { usePlatformChrome } from '@/composables/effects/usePlatformChrome'
import { useCopy } from '@/composables/useCopy'
import { formatShortSessionFile } from '@/composables/logic/session-file-format'
import TerminalToggleButton from './TerminalToggleButton.vue'
import { useSessionTrace, setTraceView, type TraceMainView } from '@/composables/features/trace/useSessionTrace'
import TraceViewToggle from './trace/TraceViewToggle.vue'
import { ViewHost } from '@taiji/ui/extension-host'
import type { DerivedStatus } from '@/types'
import { STATUS_ICON, type StatusIconName } from '@/composables/logic/sessionStatus'

const props = defineProps<{
  sessionLabel: string
  /** 当前 session id（ExtensionHost panel.header 挂载点 ViewHost 路由键） */
  sessionId?: string
  /** session JSONL 绝对路径（pi 延迟写入窗口可能为空，为空不渲染文件名按钮） */
  sessionFile?: string
  status: DerivedStatus
}>()

const emit = defineEmits<{
  /** 切换 SideDrawer 开关（always-visible 按钮） */
  toggleDrawer: []
}>()

const { t } = useI18n()
const navigation = useNavigationStore()
const sidebar = useSidebarStore()
const { newSession } = useSidebar()
const { isFullscreen } = usePlatformChrome()
// session-trace：视图态读 store 当前分区（分区键 focusedSessionId == props.sessionId，单 panel 恒真）
const { partition: tracePartition } = useSessionTrace()

/** trace 切换接收点：仅在有 session 时写入仓库（landing 态分段已 disabled，此处是类型范围检查冗余）。 */
function onTraceViewChange(view: TraceMainView): void {
  if (props.sessionId) setTraceView(props.sessionId, view)
}

/** 折叠态新建任务钮（demo .hdr-fold）：复用 sidebar 新建任务流（landing/会话创建统一入口）。 */
async function onNewTask(): Promise<void> {
  await newSession()
}

/**
 * 折叠态 chrome 槽位判据：sidebar 折叠 → 收起/←/→ + 新建任务迁入此 header（demo .app.folded
 * .panelhead .pch { display:inline-flex } 同语义）。v2：单 panel 恒 P1，不再需要 isFirstPanel 判据。
 * 安全区 padding 由 template 的 `showChrome && !isFullscreen` 二级判断：
 * 非全屏留 pl-[88px] 让位 traffic-light（红黄绿 x8~60）；全屏红黄绿 OS 隐藏，header pl-3.5 不让位。
 */
const showChrome = computed(() => sidebar.collapsed)

/**
 * 侧栏开关钮悬停文案：窄窗强制收起态下说明原因与恢复方法（此时点击只记展开意图，
 * 另由 useSidebarNarrowExpandHint 弹提示，#79）；其余按当前形态取展开/收起。
 */
const sidebarToggleTitle = computed(() => {
  if (sidebar.viewportNarrow) return t('panel.header.sidebarNarrowTooltip')
  return sidebar.collapsed ? t('panel.header.toggleSidebarExpand') : t('panel.header.toggleSidebarCollapse')
})

/** 当前状态对应的语义图标配置（icon / color / animation） */
const iconConfig = computed(() => STATUS_ICON[props.status])

/** session JSONL 短文件名（id 前 8 位 + .jsonl）；sessionFile 为空时返回空串 */
const shortFileName = computed(() => (props.sessionFile ? formatShortSessionFile(props.sessionFile) : ''))

/** 复制反馈（点击文件名后 1.2s 显示 Check 图标） */
const { copied, copy } = useCopy()

/** lucide 图标名 → 组件映射 */
// 键集 = STATUS_ICON 全部 icon 名（类型层强制：漏登记某个 icon 名即编译错——2026-11 分支审查
// M3 把 working 改 Loader2 后漏登记，<component :is=undefined> 静默不渲染，working 态图标消失）
const ICON_COMPONENTS: Record<StatusIconName, unknown> = {
  RefreshCw,
  ArrowUpCircle,
  Hourglass,
  Loader2,
  Wrench,
  Zap,
  Check,
  Ban,
  AlertCircle,
}
</script>
