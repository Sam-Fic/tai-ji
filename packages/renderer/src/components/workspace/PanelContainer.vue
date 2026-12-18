<template>
  <!--
    容器组件 · PanelContainer（workspace/spec.md Panel 挂载点）。
    v2：移除 split 后恒单 Panel（撑满），不再有单/双 panel 状态机。
    active panel 的 sessionId 跟随 session store.activeId（sidebar 选 session → 载入 panel）。

    三卡化（2026-10-04 用户裁决，推翻 D2 一体化生长）+ ui-replica M2 对齐 demo 卡壳：
    对话流 / 右抽屉 / 底抽屉三块内容区各自持卡壳。demo 权威形态两档——对话卡 = bg-surface +
    hairline 边 + 12px 圆角、无阴影（demo .chat-card）；右/底抽屉卡 = bg-surface + border 边 +
    12px 圆角 + shadow-1（demo .drawer-card/.term-card）。PanelHeader 是对话流卡的卡头
    （2026-10-04 二轮裁决：header 只与对话流构成整体，不横跨抽屉卡——右抽屉卡有自己的 L1 栏、
    底抽屉卡有自己的实例切换条）。main 与 drawer 的宽度 handle 即卡缝
    本体（w-1 = 4px 缝，缝内 1px 视觉线，hover/键盘焦点显、drag 染 accent）——drawer 关闭时
    handle 随 v-if 消失，无缝无残线。卡间缝（横缝与纵缝）统一 = 窗口边距 4px（demo 三卡化裁决
    「卡间缝 4px = 窗口边距同值」）。

    Drawer 协调（W4 drawer-shell-integration）：drawer 固定挂本容器（单实例），恒作 flex 子项与
    Panel 各占一半并排（mode='split'），贴右展开（direction='right'）。单 panel 下不再有 overlay
    浮层模式。[U7] subagent/agent call 详情走 drawer tab（SubagentTab），PanelHeader
    不再承载 overlay 返回/标题/JSONL 路径（那套展示层已随 overlay 移除）。本容器渲染跨端共享容器
    DrawerPanel（@taiji/ui/features/drawer，W3 迁移自旧
    SideDrawer.vue），并按 C2 contract 经默认 slot 注入内容面板；内容分派自容器扩展点统一
    U6 起按容器位注册表派生视图驱动（renderer.kind='host' 走内置组件表、'view' 走
    ViewHost 渲染插件推树，原 8 分支 drawerTab 字面量 v-if chain 删除；
    TerminalView 现挂本文件 bottom-drawer 块——display-containers §7.6）。
    git 状态唯一数据源在此层 provide
    （按 panel 的 session），GitPanel 注入共享。

    壳层职责（W3 C3 裁决，旧 SideDrawer 逻辑迁移至此）：AC-13 unread badge（chatStore
    消息数感知，经 DrawerPanel header-extra slot 挂载）。ESC 关闭不在本壳（终态同步更正）：
    已随 display-containers §6.7 W1 并入 key-orchestrator 栈序编排器（唯一属主，见本文件
    script 内 W1 注记；本组件无 window keydown 监听）。[P4 s5 drawer-widget-removal] widget 订阅编排（extension:widget/
    widgetGui/status → core createDrawerBuffers）已删：旧 widget 通道由 PluginViewContainer 承接。
    控制态（isOpen/
    activeTab）读 core drawer 域（useDrawerControl + coordination 公开 API），分区键经
    useSideDrawer 兼容层模块顶层 bindDrawerSessionId 维持（C1：兼容层本 wave 保留）。
    [display-containers §6.6 W0] 选中态五字段迁出（各内容域 selection 分区）；docked 死状态删除。
  -->
  <div class="panel-container flex h-full w-full flex-col overflow-hidden">
    <!-- plan 模式状态带（PlanModeBar）与审批条已随 plan-mode-ux-refactor u-plan-bar 收敛到
         Panel 内 composer 下方一行（设计 §3.3 D1），本容器不再挂载。 -->
    <!-- 对话流 + drawer 动态宽度区（feat-chat-flow-width，手写 flex 替换 reka-ui Splitter）。
         替换原因：① Splitter 单 panel 时强制 flexGrow:1（computePanelFlexBoxStyle），无法实现
         「无 drawer 对话流限宽 3/4」；② SplitterPanel 挂载/卸载瞬时完成 layout 重算，无法做
         开合宽度动画。手写布局能力（ui-signal-density D10 2026-10-06 修订）：无 drawer 时
         main 卡撑满公共容器（width 100% + margin 0），卡内内容列（对话流 + composer，消费
         .content-col 的 max-width: var(--content-max-w)）限宽 2/3 居中——留白在卡内而非卡外；
         2/3 实算低于 720px 下限即撑满（撑满封 720），drawer 挤窄
         后恒撑满（派生单处在 useDrawerSplitWidth；2026-10-14 用户修订 60%→2/3 且比例分支
         摘除 720 cap——宽窗下 720 cap 把对话流钉在约半宽）；
         drawer 打开时 main width 动画到拆分比例、内容列恒撑满；handle 拖动（pointer capture
         跟手，拖动期间 transition:none）+ 键盘微调 + localStorage 持久化。
         drawer wrapper 常驻（width 0 ↔ drawerPct%）承载 width 动画；DrawerPanel 内部 aside
         Transition（淡入右移）走 E5 显隐层独立参数（--duration 分向缓动，见 DrawerPanel style），
         与壳层 width 过渡（--duration-slow）分层各自独立——demo 权威即两层不同时长。
         [HISTORICAL] taiji:splitter-layout 派发已随消费方退役（终态同步 2026-10-03）：
         原「拖动/键盘直发 + 开合动画 rAF 逐帧派发（BrowserPane 侧 33ms 节流）」的消费方
         useBrowserRectSync 已随 BrowserPane 迁浮层视口删除监听（§7.3：不造无人读的事件），
         派发侧一并拆除，仅保留宽度模型。 -->
    <div ref="poolEl" data-testid="vertical-pool" class="flex min-h-0 flex-1 flex-col overflow-hidden">
    <div ref="splitAreaEl" data-testid="split-area" class="relative flex min-h-0 flex-1 overflow-hidden">
      <div
        data-fs-scope="chat"
        class="relative flex h-full min-w-0 flex-col overflow-hidden rounded-[var(--radius-card)] border border-hairline bg-surface"
        :class="splitTransitionClass"
        :style="mainAreaStyle"
        data-testid="main-area"
      >
        <!-- header 是对话流卡的组成部分（2026-10-04 用户裁决：header 只与对话流构成整体，
             不再横跨抽屉卡）——右抽屉卡有自己的 L1 栏，底抽屉卡有自己的实例切换条。
             [shell 域对齐 demo spec §3.5 + 审计 R11] 卡头只显会话级控件：目录/分支次要行
             保持移除（sessionDir/gitBranch 仍供 Panel 消费）；.jsonl 文件名按钮按
             2026-10-14 用户裁决回归（sessionFileOf 供给）。 -->
        <PanelHeader
          :session-label="veil.targetLabel || sessionLabelOf(leaf)"
          :session-id="leaf.sessionId ?? undefined"
          :session-file="sessionFileOf(leaf)"
          :status="statusOf(leaf)"
          @toggle-drawer="onDrawerToggle()"
        />
        <Panel
          :panel-id="leaf.id"
          :session-id="leaf.sessionId"
          :session-dir="sessionDirOf(leaf)"
          :git-branch="gitBranchOf(leaf)"
        />
        <!-- 会话切换幕布（session-switch-veil）：sidebar 点击后切换 settle 前压暗对话流 +
             chip 报目标；定位 top-[40px] 让卡头（h-[40px] 单档，demo N16）带乐观标题保持
             在幕布之上。与 ToastContainer 同锚定层（main-area 内最后挂载，浮层互不重叠——
             toast z-toast 恒高于幕布 z-overlay，错误提示仍可见）。 -->
        <SessionSwitchVeil />
        <!-- Toast 通知锚点（右上角）：锚在 main-area 内——drawer 打开时本区收窄，toast 随宽左移，
             恒不遮 drawer；bottom 区域留给 composer。 -->
        <ToastContainer />
      </div>

      <!-- Drawer：workspace-body 级辅助视图容器。单实例，跟随 panel。
         handle 拖动调整 drawer 宽度（drawerPct 持久化 localStorage）；键盘 ArrowLeft/Right
         微调（separator 角色，对齐原 Splitter 键盘交互）。drawer wrapper 常驻承载 width 动画，
         内容显隐由 DrawerPanel 内部 aside v-if（Transition）承接。git 数据由本容器 provide，
         GitPanel inject。内容区按 activeTab 经默认 slot 注入桌面独占面板（C2 contract：该 tab
         无桌面面板时不注入 → DrawerPanel 空态 fallback 渲染）。 -->
      <!-- 卡缝本体（三卡化 + ui-replica M2 对齐 demo .split-handle）：4px 缝（= 窗口边距同值，
           demo 三卡化裁决「卡间缝 4px = 窗口边距同值」），缝内 1px 视觉线居中（hover/键盘焦点显 /
           drag 染 accent）。width 动画期间 transition:none 的语义保持（splitTransitionClass 不作用于
           本元素——缝宽恒 4px，只有 main/drawer 两侧宽度动）。 -->
      <div
        v-if="drawerOpen"
        role="separator"
        aria-orientation="vertical"
        tabindex="0"
        :aria-valuemin="20"
        :aria-valuemax="60"
        :aria-valuenow="Math.round(drawerPct)"
        class="group relative w-1 shrink-0 cursor-col-resize touch-none select-none [&:focus-visible>div]:bg-border-strong"
        :data-state="isDragging ? 'drag' : undefined"
        data-testid="drawer-resize-handle"
        @pointerdown="onHandlePointerDown"
        @pointermove="onHandlePointerMove"
        @pointerup="onHandlePointerUp"
        @pointercancel="onHandlePointerUp"
        @keydown="onHandleKeydown"
      >
        <div
          class="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-transparent transition-colors duration-[var(--duration-fast)] ease-[var(--ease-out)] group-hover:bg-border-strong hover:bg-border-strong data-[state=drag]:bg-accent"
          :data-state="isDragging ? 'drag' : undefined"
        />
      </div>
      <!-- data-find-surface：表面内查找（find-in-surface）的表面标记——仅在 drawer 开着时
           存在（关态 undefined），使「回退栈序按属性查询」天然只命中开着的表面。
           FindBar 挂 drawer-area 内 absolute 右上（FindBar 根自带定位类）。 -->
      <div
        data-fs-scope="drawer"
        class="relative h-full min-w-0 overflow-hidden"
        :class="[splitTransitionClass, DRAWER_FOCUS_SCOPE]"
        :style="{ width: drawerOpen ? `${drawerPct}%` : '0%' }"
        data-testid="drawer-area"
        :data-find-surface="drawerOpen ? 'right-drawer' : undefined"
      >
        <DrawerPanel
          :is-open="drawerOpen"
          :active-tab="effectiveTab"
          :session-id="panelSessionId"
          @close="onDrawerClose"
          @set-tab="setDrawerTab"
        >
          <!-- 桌面独占内容面板（C2 slot 注入契约）：内容分派按容器位注册表派生视图（容器
               扩展点统一 §6.1/U6，8 分支 drawerTab 字面量条件链已删，机制见
               useDrawerContentDispatch）——生效 tab 的 renderer.kind='host' 走内置组件表
              （组件绑定与注入条件内聚在表项），'view' 走 ViewHost 渲染插件推树。表项
               inject=false 或插件项无会话时 slot 渲染空 → DrawerPanel 空态 fallback
              （bashTask/trace「未选中不注入」语义不变）。
               Git tab → GitPanel（inject GIT_STATUS_KEY，非 git 仓库组件内自隐藏走空态）
               Doc tab → CommandDocPanel（selectedCommandName 由 core 瞬时参数指定）
               Detail tab → DetailPane（W3 多文件 tab：selectFile 同步注入 detail 分区，
               store 响应式自动加载；:key 语义经 v-bind 对象内保留 prop key 承接）
               browser/terminal 已迁出本容器（display-containers §7.6）——terminal 归底抽屉
              （本文件 bottom-drawer 块 TerminalView 挂载点），browser tab 已删除、能力在
               浮层壳复活 -->
          <component
            v-if="activeHostPanel !== null"
            :is="activeHostPanel.component"
            v-bind="activeHostPanel.props"
          />
          <!-- 插件推树 tab：视图归属按声明 scope（会话域跟随 panel 焦点会话；全局域挂载位
               = drawer.tab 族 + 插件维度分区） -->
          <ViewHost
            v-else-if="activePluginView !== null"
            :view-id="activePluginView.viewId"
            :scope="activePluginView.scope"
            :title="activePluginView.title"
          />
          <!-- header-extra：AC-13 unread badge 壳侧挂载点（W4；chatStore 消息数感知，C3 壳层职责） -->
          <template #header-extra>
            <div
              v-if="unreadCount > 0"
              class="flex items-center gap-0.5 rounded-full bg-accent px-1.5 py-0.5"
              data-testid="drawer-unread-badge"
              :title="t('panel.sideDrawer.unreadMessages', { count: unreadCount })"
            >
              <!-- demo G6：未读 dot 静态（pulse 语义 = 运行中，不挪给未读态） -->
              <span class="size-1.5 rounded-full bg-accent-fg" />
              <span class="font-mono text-[length:var(--text-3xs)] text-accent-fg">{{ unreadCount > 9 ? '9+' : unreadCount }}</span>
            </div>
          </template>
        </DrawerPanel>
        <FindBar v-if="drawerOpen" surface-kind="right-drawer" />
      </div>
    </div>
    <!-- 底抽屉（display-containers §6.2/§7.3）：插在 split 行之下，横跨全宽
         （右抽屉开着时同样全宽、右抽屉变矮）；唯一内容 = terminal（TerminalView 挂载点，保留
         defineAsyncComponent + 失败态接线（自动重试已删：装载失败直接进错误态，见下方懒加载块）。
         高度 = pool 百分比（heightPct 默认 35%，开合 0% ↔ displayPct% 纵轴动画）；上沿手柄
         拖拽/键盘调高度（clamp 15%–70% 写侧归 core；显示期 clamp 不写回，S2）。纵轴不派发
         taiji:splitter-layout（§7.3：无消费方，不造无人读的事件）。收合动画期内容保挂载
         （U6 修复：Transition leave 语义，见下方包装层与 style 注释）。 -->
    <div
      data-testid="bottom-drawer"
      class="relative shrink-0 overflow-hidden"
      :class="[bottomTransitionClass, DRAWER_FOCUS_SCOPE]"
      :style="{ height: bottomHeightStyle, marginTop: '4px' }"
      :data-find-surface="bottomOpen ? 'bottom-drawer' : undefined"
    >
      <!-- 上沿手柄（三卡化 + ui-replica MF-1-1 对齐 demo .split-handle.hz）：手柄挂壳内顶部
           （top-0 h-1，demo pane 内 top:0 同构）——壳 overflow-hidden 会裁掉 border box 外的
           盒体，旧 -top-1 外扩形态整个手柄被裁=不可见也不命中。命中区 = 卡顶 4px 内距带
           （demo 明示不做向下外扩：实例条工具钮顶缘在 pane 顶 7px 处，下探外扩劫持按钮点击），
           视觉线保持手柄盒底 bottom-0（贴卡顶边内侧）。卡间缝统一为窗口边距 4px（demo 三卡化
           裁决：卡间缝 = 窗口边距同值），键盘焦点显视觉线（demo .split-handle:focus-visible .shl）。 -->
      <div
        v-if="bottomOpen"
        role="separator"
        aria-orientation="horizontal"
        tabindex="0"
        :aria-valuemin="BOTTOM_DRAWER_HEIGHT_MIN_PCT"
        :aria-valuemax="BOTTOM_DRAWER_HEIGHT_MAX_PCT"
        :aria-valuenow="Math.round(bottomHeightPct)"
        class="group absolute inset-x-0 top-0 z-10 h-1 cursor-row-resize touch-none select-none [&:focus-visible>div]:bg-border-strong"
        :data-state="isBottomDragging ? 'drag' : undefined"
        data-testid="bottom-drawer-resize-handle"
        @pointerdown="onBottomHandlePointerDown"
        @pointermove="onBottomHandlePointerMove"
        @pointerup="onBottomHandlePointerUp"
        @pointercancel="onBottomHandlePointerUp"
        @keydown="onBottomHandleKeydown"
      >
        <div
          class="absolute inset-x-0 bottom-0 h-px bg-transparent transition-colors duration-[var(--duration-fast)] ease-[var(--ease-out)] group-hover:bg-border-strong hover:bg-border-strong data-[state=drag]:bg-accent"
          :data-state="isBottomDragging ? 'drag' : undefined"
        />
      </div>
      <!-- 收合过渡期内容保挂载（U6 修复，§6.2 S1「开合动画平顺」）：壳 height 过渡逐帧收拢
           期间终端不同帧卸载（旧形态动画期空抽屉），卸载时机 = leave 过渡结束（Vue Transition
           事件顺序语义，无定时兜底）。Transition 直接子项用无 key 包装层：retry 的 :key 重挂
           留在内层，chunk 重试换件不经 leave/enter 过渡（chunk 失败占位链断言范围不变）。 -->
      <Transition name="bottom-drawer-content">
        <div v-if="bottomOpen" class="h-full overflow-hidden rounded-[var(--radius-card)] border border-border bg-surface shadow-[var(--shadow-1)]" :class="DRAWER_FOCUS_SCOPE">
          <TerminalView
            :key="terminalRetryKey"
            :session-id="panelSessionId"
          />
        </div>
      </Transition>
      <!-- 挂 Transition 外（Transition 要求单子项）；bottom-drawer 壳已 relative，FindBar
           absolute 右上覆盖在终端卡之上。终端本体经 TerminalView 根的 data-find-skip 排除。 -->
      <FindBar v-if="bottomOpen" surface-kind="bottom-drawer" />
    </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, provide, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { PanelLeaf } from '@taiji/shared'
import {
  bindDrawerSessionId,
  useDrawerControl,
  closeDrawer,
  toggleDrawer,
  setDrawerTab,
} from '@taiji/core/domain/drawer'
import {
  bindBottomDrawerSessionId,
  useBottomDrawerControl,
  BOTTOM_DRAWER_HEIGHT_MIN_PCT,
  BOTTOM_DRAWER_HEIGHT_MAX_PCT,
} from '@taiji/core/domain/bottom-drawer'
import { DrawerPanel } from '@taiji/ui/features/drawer'
import { ViewHost } from '@taiji/ui/extension-host'
import { usePanelStore } from '@/stores/panel'
import { useSessionStore } from '@/stores/session'
import { useSessionDerivations } from '@/composables/features/chat/useSessionDerivations'
import { provideGitStatus } from '@/composables/features/file-tree/useGitStatus'
import { setupDrawerCompensationEdge } from '@/composables/features/file-tree/refresh-visible-faces'
import { useDrawerSplitWidth, useBottomDrawerHeight } from '@/composables/features/drawer/useDrawerSplitWidth'
import { useDrawerContentDispatch } from '@/composables/features/drawer/useDrawerContentDispatch'
import { DRAWER_TAB_SWITCH_KEY } from '@/components/panel/model-popover-close'
import { focusComposer } from '@/composables/features/app/key-orchestrator'
import { useFindInSurface } from '@/composables/features/find/useFindInSurface'
import FindBar from '@/components/find/FindBar.vue'
import { usePlanDrawerSync } from '@/composables/use-plan-drawer-sync'
import { useChatStore } from '@/stores/chat'
import Panel from '@/components/panel/Panel.vue'
import PanelHeader from '@/components/panel/PanelHeader.vue'
import SessionSwitchVeil from '@/components/panel/SessionSwitchVeil.vue'
import ToastContainer from '@/components/ui/ToastContainer.vue'
import { useSessionSwitchVeilState } from '@/composables/features/sidebar/useSessionSwitchVeil'
import AsyncErrorFallback from '@/components/ui/AsyncErrorFallback.vue'
import { createLazyChunkRetry } from '@/components/ui/lazy-chunk-retry'

// D-8 懒加载（§3.3 边界判据：首屏不渲染 + 重依赖）：TerminalView（xterm + 4 addon）在底抽屉，
// 激活才挂载 → 首次激活才拉 chunk（xterm 移出首屏初始请求集合）。抽屉内容面板的分派与
// DetailPane 懒加载自容器扩展点统一 U6 起归 useDrawerContentDispatch（内容分派是独立变化
// 原因：注册表词表/白名单扩员、组件绑定调整，与壳层布局无关）。
// 错误兜底（§3.5）：界面无重试按钮——装载失败直接进错误态（createLazyChunkRetry 薄层，
// 自动重试已删：时间机制删除裁决；文案给「关闭重开恢复」指引），重开抽屉/浮层即 fresh
// load 重新加载。
const terminalRetryState = createLazyChunkRetry(() => import('@/components/panel/TerminalView.vue'))
const { retryKey: terminalRetryKey } = terminalRetryState
const TerminalView = defineAsyncComponent({
  loader: terminalRetryState.loader,
  loadingComponent: AsyncErrorFallback,
  errorComponent: AsyncErrorFallback,
  delay: 200,
  onError: terminalRetryState.onError,
})

const { t } = useI18n()

// R3 抽屉域焦点收敛（ui-replica MF-1-51，demo drawers.css .rd/.bd「元素级重置收窄到抽屉根」）：
// input 聚焦零框（光标即反馈）。MF-1-71 后全局 Input 聚焦走 outline 通道，抽屉域须双属性
// 同压——shadow-none 压 ring/box-shadow 通道 + outline-none 压 outline 通道（漏一即穿）；
// button 键盘焦点 = inset 1px --border-strong（ring-0 + ring-offset-0 归零 ui Button
// 的 ring 变量；renderer Button 的 shadow 双环被同特异性更高形态整体替换为 inset shadow）。
// 挂载层：drawer-area（右抽屉 FindBar surface）、底抽屉内容区（TerminalView 实例条）、
// bottom-drawer 壳（底抽屉 FindBar surface）；右抽屉内部（L1 栏/关闭钮/BtwPanel/DetailPane）
// 由 DrawerPanel aside 根同款作用域承接。本层不罩 [tabindex]（防误伤底抽屉 handle 与
// xterm 内部可聚焦元素；抽屉内 role=tab 后代由 aside 层覆盖）。
const DRAWER_FOCUS_SCOPE =
  '[&_input:focus-visible]:shadow-none [&_input:focus-visible]:outline-none [&_button:focus-visible]:ring-0 [&_button:focus-visible]:ring-offset-0 [&_button:focus-visible]:shadow-[inset_0_0_0_1px_var(--border-strong)]'

const panel = usePanelStore()
const session = useSessionStore()
const chatStore = useChatStore()
const { derivedStatus } = useSessionDerivations()
// 会话切换幕布状态（session-switch-veil）：header 标题乐观切换——过渡期（idle 之外）
// 直接显示目标名（sidebar 点击即变，不等步 7 syncSessionToPanel 才跳）
const veil = useSessionSwitchVeilState()

// sidebar 选 session → panel 载入的编排在 useSidebar.selectSession（代理 core use-session，主路径）
// 与 AppShell watch(navigation.pointer)（⌘[/⌘] 同步），不在此组件 watch：
// 避免空态不渲染→watch 不注册→loadSession 不触发的初始化时序死锁。

/** 唯一 panel leaf（v2：恒单 panel，currentLeaf 即整个 layout） */
const leaf = computed<PanelLeaf>(() => panel.currentLeaf)

function sessionLabelOf(l: PanelLeaf): string {
  return l.sessionId ? session.list.find((s) => s.id === l.sessionId)?.label ?? '' : ''
}
function sessionDirOf(l: PanelLeaf): string {
  return l.sessionId ? session.list.find((s) => s.id === l.sessionId)?.cwd ?? '' : ''
}
function sessionFileOf(l: PanelLeaf): string | undefined {
  return l.sessionId ? session.list.find((s) => s.id === l.sessionId)?.sessionFile : undefined
}
function gitBranchOf(l: PanelLeaf): string | undefined {
  return l.sessionId ? session.list.find((s) => s.id === l.sessionId)?.gitBranch : undefined
}
function statusOf(l: PanelLeaf) {
  return l.sessionId ? derivedStatus(l.sessionId).value : 'done'
}

// [U7] overlay 展示层（subagentLabel / isViewingSubagent / overlaySessionFile /
// onSubagentBack / agentCallOverlayFile watch）已随 overlay 移除。subagent/agent call 详情
// 走 drawer SubagentTab，PanelHeader 不再承载 overlay 标题/返回/JSONL 路径。
/** Drawer 控制态（§6.3 点5 架构解耦）：workspace-body 单实例。
 *  读 core drawer 域当前分区（isOpen/activeTab）。分区键显式绑定 panel store 的
 *  focusedSessionId（惰性 computed，首次求值 pinia 已 active）——本容器自持绑定，不依赖
 *  useSideDrawer 兼容层的模块顶层 bind 副作用（C1：兼容层保留仅服务残留消费方，新代码直连 core）。
 *  方法委托 core coordination 公开 API（openDrawerTab 等）。
 *  bindDrawerSessionId 幂等：同语义 computed 重复绑定不报错（useSideDrawer 兼容层若已绑则覆盖，
 *  值等价）。 */
bindDrawerSessionId(computed<string | null>(() => usePanelStore().focusedSessionId))
const { isOpen: drawerOpen, activeTab: drawerTab } = useDrawerControl()
// 底抽屉（display-containers §7.1）：开合 = per-session 分区（ADR-0049 范式，本容器自持绑定，
// bindDrawerSessionId 同款时机）；高度全局值归 core bottom-drawer 域，纵轴模型在本文件末。
bindBottomDrawerSessionId(computed<string | null>(() => usePanelStore().focusedSessionId))
const { isOpen: bottomOpen } = useBottomDrawerControl()

// drawer「计划产物」tab 自动打开接线（plan 模式重设计 u1-drawer-tab）：plan 激活/首份产物
// 边界经 ADR-0053 pendingOpen 语义打开 drawer（消费源 = planStore 焦点分区；focusedSid
// 的注入方自 u-plan-bar 起为 Panel 内 PlanModeBar 的 setup——本容器与 PlanModeBar 共享
// 同一 pinia store 单例，接线读焦点分区不依赖注入宿主同层）。
usePlanDrawerSync()

/** panel 的 session（git 状态数据源；同时是抽屉内容分派的会话透传源） */
const panelSessionId = computed<string | null>(() => leaf.value?.sessionId ?? null)

// ── 抽屉内容分派（容器扩展点统一 §6.1/U6）：数据源 = 容器位注册表派生视图 ──────────
// 生效 tab（分区值失效回退内置默认项，§11.1-1 断言 3）+ host 内置组件表 / view ViewHost
// 分派，机制与组件绑定在 useDrawerContentDispatch（独立变化原因，见该文件头注）。
const { effectiveTab, activeHostPanel, activePluginView } = useDrawerContentDispatch({
  drawerTab,
  panelSessionId,
})

// 一级 tab 切换 → 收起已打开的模型弹层（drawer-restyle F7/E27）：单入口收口，
// 事件驱动（无时间窗）——主 composer 的模型弹层不在抽屉内，不会随面板卸载自动关。
// 信号经 provide 下发给 ModelSelectPopover / ModelThinkingAggregate（消费方 watch 版本）。
const drawerTabSwitchTick = ref(0)
provide(DRAWER_TAB_SWITCH_KEY, drawerTabSwitchTick)
watch(drawerTab, () => {
  drawerTabSwitchTick.value += 1
})

/**
 * 鼠标路径关闭/开关的焦点契约包装（§6.7「任一容器关闭后焦点回 composer」，display-containers
 * 终态同步补齐右抽屉鼠标通道——键盘路径已由编排器 stack-order 承接，TerminalToggleButton
 * 是底抽屉同款先例）：关闭分支关后 focusComposer（焦点原落在随即卸载的按钮上，不接续会
 * 流失到 body）；开关的打开分支不抢焦点（内容自取，镜像 TerminalToggleButton.onToggle
 * 的 wasOpen 判定）。
 */
function onDrawerClose(): void {
  closeDrawer()
  focusComposer()
}

function onDrawerToggle(): void {
  const wasOpen = drawerOpen.value
  toggleDrawer()
  if (wasOpen) focusComposer()
}

/** git 状态唯一数据源（panel/spec.md：git 移入抽屉后）。
 *  在 PanelContainer 层按 panel 的 session 持有实例 → GIT_STATUS_KEY provide →
 *  GitPanel（抽屉内）注入。单实例避免双实例 stale（抽屉内 stage 后同步更新）。getter 随 panel 响应。
 *  git 入口按钮已从 PanelHeader 移除（用户裁决 2026-10-06）：仅删顶栏入口，drawer git tab
 *  能力保留（openDrawerTab('git') 通道与 GitPanel 挂载不动，后续可经编程路径再接入口）。 */
provideGitStatus(() => panelSessionId.value)

// 补偿边沿（realtime-file-refresh E17 / F9）：drawer 打开 / 切 tab 是用户动作边沿 → 经统一入口
// 重拉当前 session 可见面各一次（树 / 预览 / git 面板；隐藏窗口与非可见 session 分区无注册面，
// 不刷新）。同 session 内的 drawer 边沿才触发（切 session 的分区控制态跳变归 session 切换边沿，
// 由 useGitStatus 的 sid watcher 经同一入口驱动，避免同一边沿两次重拉）。
setupDrawerCompensationEdge({
  sid: () => panelSessionId.value,
  isOpen: () => drawerOpen.value,
  activeTab: () => drawerTab.value,
})

// ── AC-13：drawer 打开期间 agent 新消息感知（壳层职责，C3；旧 SideDrawer 逻辑迁移）──
// drawer 打开时对话流被遮挡，agent 新消息需非侵入式感知（spec §4.5）。
// 机制：drawer isOpen 时 watch 当前 session 消息数增长，累加 unreadCount；
// 用户关 drawer（回对话流）或切 session 时清零。经 DrawerPanel header-extra slot 注入 badge。
const unreadCount = ref(0)
let prevSid = panelSessionId.value
watch(
  () => [drawerOpen.value, panelSessionId.value] as const,
  ([open, sid], [wasOpen]) => {
    // drawer 关闭时清零（用户回到对话流，角标无意义）
    if (wasOpen && !open) {
      unreadCount.value = 0
    }
    // 切 session 时清零（per-session 计数，不跨 session 累加）
    if (sid !== prevSid) {
      unreadCount.value = 0
      prevSid = sid
    }
  },
)
// 消息数增长时（drawer 打开期间 agent 新消息到达）→ 累加计数
watch(
  () => (panelSessionId.value ? chatStore.getMessages(panelSessionId.value).length : 0),
  (newLen, oldLen) => {
    if (drawerOpen.value && panelSessionId.value && newLen > oldLen) {
      unreadCount.value += newLen - oldLen
    }
  },
)

// 表面内查找（find-in-surface）：切 session = 两个 drawer 的内容 DOM 全量换血，旧命中
// 区间全部失效——搜索状态不持久化（设计留档 §2），直接关。关闭路径同时清高亮。
const findInSurface = useFindInSurface()
watch(panelSessionId, () => {
  if (findInSurface.isOpen.value) findInSurface.close()
})

/**
 * [display-containers §6.7 W1] ESC 关抽屉已并入键盘栈序编排器（key-orchestrator 唯一属主）：
 * 旧壳层 window keydown 监听已拆除——双监听双触发（一次 Esc 连剥两层），且 Esc 需按焦点
 * 所有权分派 + 固定层级序 + 模态/局部消费方让位检查，非本壳单点可判。用户可感知行为由
 * 编排器承接（含终端聚焦态让位）。
 */

// ── 动态宽度（feat-chat-flow-width）：drawer 开合动画 + 可拖动宽度 ──
// 宽度模型/拖动/键盘/持久化均在 useDrawerSplitWidth（含替换 reka-ui Splitter 的原因、
// 内容列 2/3 + 720px 下限撑满的派生；2026-10-14 修订 60%→2/3、比例分支摘除 720 cap）；模板绑定 splitAreaEl + mainAreaStyle（width + margin +
// --content-max-w 内容列令牌）+ drawer 侧 width style + handle 事件。
const splitAreaEl = ref<HTMLElement | null>(null)
const {
  drawerPct,
  isDragging,
  splitTransitionClass,
  mainAreaStyle,
  onHandlePointerDown,
  onHandlePointerMove,
  onHandlePointerUp,
  onHandleKeydown,
} = useDrawerSplitWidth(splitAreaEl, drawerOpen)

// ── 纵轴：底抽屉高度（§7.3）——pool = split 行 + 底抽屉共享容器（拖拽数学与显示期 clamp 基准）──
const poolEl = ref<HTMLElement | null>(null)
const {
  heightPct: bottomHeightPct,
  bottomHeightStyle,
  isBottomDragging,
  bottomTransitionClass,
  onBottomHandlePointerDown,
  onBottomHandlePointerMove,
  onBottomHandlePointerUp,
  onBottomHandleKeydown,
} = useBottomDrawerHeight(poolEl, bottomOpen)
</script>

<style scoped>
/*
 * 底抽屉内容显隐过渡（display-containers §6.2 S1「开合动画平顺」；demo drawers.css .bd
 * 显隐层语义，与壳层 height 过渡 --duration-slow 分层各自独立——demo 两层时长本就不同）：
 * - 开（enter）：opacity 0→1 + translateY(16px→0) 上浮淡入，E5 显隐层开方向 ease-out；
 * - 关（leave）：收合过渡期内容保挂载（U6）——壳 height 过渡收拢期间内容不同帧消失，
 *   leave 期保持挂载并随壳淡出，卸载时机 = leave 过渡结束（Vue Transition 事件顺序语义，
 *   无定时兜底）；leave-active 加 absolute inset-0：收拢中的离场内容不占文档流（leave
 *   未完即重开时新旧内容不叠流）；淡出 = opacity + translateY(16px) 下沉成对（demo
 *   .bd.is-closed 同构成对声明，ui-replica MF-1-7），E5 显隐层关方向 ease-in；
 * - 时长 = demo --dur-base，消费令牌层既有 --duration（值 200ms 与 demo --dur-base 同值，
 *   MF-2-17 收编，不新增 --duration-base 重复令牌）；
 * - reduced-motion 全局兜底（style.css）：transform 移出过渡属性位移瞬切，opacity 保留
 *   温和过渡（「更少更温和」非零裁决）。
 */
.bottom-drawer-content-enter-active {
  transition:
    opacity var(--duration) var(--ease-out),
    transform var(--duration) var(--ease-out);
}

.bottom-drawer-content-enter-from {
  opacity: 0;
  transform: translateY(16px);
}

.bottom-drawer-content-leave-active {
  position: absolute;
  inset: 0;
  transition:
    opacity var(--duration) var(--ease-in),
    transform var(--duration) var(--ease-in);
}

.bottom-drawer-content-leave-from {
  opacity: 1;
}

.bottom-drawer-content-leave-to {
  opacity: 0;
  transform: translateY(16px);
}
</style>
