<!--
  DrawerPanel —— 跨端共享 drawer 容器（W3 · p3-strangler-domains::drawer）。

  迁移自 renderer components/panel/SideDrawer.vue 的「跨端共享容器」部分（drawer 域归位
  第三步：W1 控制态/协同进 core、W3 容器组件进 ui 包）。
  桌面独占内容面板（GitPanel/CommandDocPanel/DetailPane/SubagentTab 等）
  留壳 slot 挂载（D5 硬编码占位，不走 contribution 路由）——本组件经默认 slot 接收，
  空态（activeTabMeta 驱动）作为 slot fallback（C2）。
  [display-containers §7.6 迁移终态] TerminalView 现挂 PanelContainer 底抽屉块、
  BrowserPane 现挂浮层壳（BrowserOverlay），均不再是本组件 slot 内容。
  [P4 s5 drawer-widget-removal] 内置 widget 内容区（gui/lines/status footer）已删：
  旧 extension:widget/widgetGui/status 通道由 PluginViewContainer 承接。

  R3 抽屉域焦点收敛（ui-replica MF-1-51，demo drawers.css「元素级重置收窄到抽屉根」）：
  aside 根持容器级 focus-visible 覆盖——input 聚焦零框（光标即反馈，与 composer 同规）。
  MF-1-71 后全局 Input 聚焦走 outline 通道，抽屉域须双属性同压：shadow-none 压
  ring/box-shadow 通道 + outline-none 压 outline 通道（漏一即穿，MF-1-51×MF-1-71
  合流缺口教训）；[tabindex]
  键盘焦点 = inset 1px --border-strong + outline-none 双压（demo drawers.css .rd
  [tabindex]:focus-visible 同款双声明——只压 shadow 通道时 UA 默认 focus 环仍在，
  与 inset 框叠双框；[tabindex] 覆盖 DetailPane 等 role=tab 后代）。button 键盘焦点 =
  inset 1px --border-strong（压掉 ui Button 基类 ring-2 外环——ring-0 + ring-offset-0
  归零 ring 变量后由 inset shadow 承接）。作用域只罩本 aside 后代，不触全局
  Input.vue / button-variants.ts 基类。

  状态/数据契约（IF2 + clarify C1）：
  - props{isOpen, activeTab, sessionId} 为控制态（父组件 PanelContainer 管理），
    本组件只接收 + emit close/set-tab，不持有状态（§6.3 点5 架构解耦）。
    [display-containers §7.6 W0] docked 死状态删除，pin 按钮一并移除（toggle-dock emit 删除）
  - [P4 s5 w2] hasTasksData 条件 tab（tasks store 壳裁剪）已随 tasks 域删除移除

  不纳入（C3 clarify）：ESC 关闭 + AC-13 unread badge（chatStore 壳层状态）——均为壳层
  职责，在 PanelContainer 侧处理（经可选具名 slot header-extra 注入 badge，本组件零
  chatStore 依赖）。[终态同步更正] ESC 已随 display-containers §6.7 W1 并入 key-orchestrator
  栈序编排器（唯一属主），不再是壳层 window keydown 职责（W1 修正注记在 PanelContainer 内）。
-->
<template>
    <Transition name="drawer-slide-right">
    <aside
      v-if="isOpen"
      class="relative flex h-full min-w-0 flex-col rounded-[var(--radius-card)] border border-border bg-surface shadow-[var(--shadow-1)] [&_input:focus-visible]:shadow-none [&_input:focus-visible]:outline-none [&_button:focus-visible]:ring-0 [&_button:focus-visible]:ring-offset-0 [&_button:focus-visible]:shadow-[inset_0_0_0_1px_var(--border-strong)] [&_[tabindex]:focus-visible]:shadow-[inset_0_0_0_1px_var(--border-strong)] [&_[tabindex]:focus-visible]:outline-none"
      :aria-label="t('panel.sideDrawer.title')"
      data-testid="drawer-panel"
    >
      <!-- L1 tab 栏（drawer-restyle G2/G3/F3-F6 → overlay-drawer 方案 C L1 统一）：
           栏高 44px（--panel-head-h，与 overlay L1 栏 / 面板 phead 同档；〔2026-12-20〕
           旧「对齐 PanelHeader 40px 卡头底线」契约随 L1 升高退役）；左右内边距消费 --panel-pad。
           一级 tab = 图标+文案页签（32px / 13px / 圆角 8px；选中 --surface-hover + border-border + 600
           （§5.3.1 tab 型基准，旧 --surface-2 退役），未选 --neutral-mid；图标 16px 描边 1.75）；
           roving tabindex + ArrowLeft/Right 循环 + Home/End + Enter/Space 激活（移动即激活）；
           tabpanel 用 aria-label 不接 labelledby。
           tab 列可横滚 + 12px 双侧渐隐 mask；关闭钮 28×28 为 tablist 兄弟元素（不嵌在 tab 内），
           unread badge 经 header-extra slot 挂载保留。mask 颜色段仅取 alpha 语义
           （rgba(0,0,0,1)=不透明显示），非颜色令牌消费，不随主题变化，故用 rgba 形式。 -->
      <div class="flex h-[var(--panel-head-h)] shrink-0 items-center gap-1 border-b border-hairline px-[var(--panel-pad)]">
        <div
          ref="tablistRef"
          role="tablist"
          :aria-label="t('panel.sideDrawer.title')"
          class="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [mask-image:linear-gradient(90deg,transparent,rgba(0,0,0,1)_12px,rgba(0,0,0,1)_calc(100%_-_12px),transparent)]"
        >
          <Button
            v-for="(tab, index) in tabs"
            :key="tab.key"
            variant="ghost"
            role="tab"
            :id="`drawer-tab-${tab.key}`"
            :aria-selected="activeTabMeta.key === tab.key"
            :aria-controls="activeTabMeta.key === tab.key ? `drawer-tabpanel-${activeTabMeta.key}` : undefined"
            :tabindex="activeIndex === index ? 0 : -1"
            class="h-[32px] shrink-0 gap-1.5 rounded-[var(--radius)] border px-2.5 py-0 text-[length:var(--text-sm)] font-normal"
            :class="
              activeTabMeta.key === tab.key
                ? 'border-border bg-surface-hover font-semibold text-neutral-fg hover:bg-surface-hover'
                : 'border-transparent text-neutral-mid hover:bg-surface-hover hover:text-neutral-fg'
            "
            :title="tab.label"
            :data-testid="`drawer-tab-${tab.key}`"
            @click="activateTab(tab.key)"
            @keydown="onTabKeydown($event, index)"
          >
            <component :is="tab.icon" class="size-[16px] shrink-0" stroke-width="1.75" />
            <span>{{ tab.label }}</span>
          </Button>
        </div>

        <!-- header-extra：壳层注入点（W4）——unread badge 等桌面形态壳状态经此挂载（C3：壳层职责）。
             可选具名 slot，无默认内容；ui 容器零 chatStore 感知（D3 纯净性）。 -->
        <slot name="header-extra" />
        <!-- 容器级关闭钮：28×28（--ctl-h-sm / h-7 w-7），tablist 兄弟元素（不嵌在 tab 内）；
             恒在容器右缘最右（2026-10-04 裁决）。12px 图标 stroke 1.8。 -->
        <Button
          variant="ghost"
          class="size-[var(--ctl-h-sm)] shrink-0 rounded-[var(--radius-sm)] p-0 text-neutral-fg hover:text-neutral-fg"
          :title="t('panel.sideDrawer.close')"
          data-testid="drawer-close"
          @click="emit('close')"
        >
          <X class="size-3" stroke-width="1.8" />
        </Button>
      </div>

      <!-- 内容区：shell 按 tab 经默认 slot 注入桌面独占面板；tabpanel 用 aria-label 标识
           （不接 aria-labelledby），id 与当前选中 tab 的 aria-controls 配对。 -->
      <div
        :id="`drawer-tabpanel-${activeTabMeta.key}`"
        role="tabpanel"
        :aria-label="activeTabMeta.label"
        class="min-h-0 flex-1 overflow-auto bg-surface [border-left-color:var(--hairline)]"
        data-surface="detail"
        data-testid="drawer-content"
      >
        <!-- [HISTORICAL] 内容区曾用 <Transition mode="out-in">做 tab 切换淡入（4f8399cac），
             2026-08 移除：Vue 3.5.39 下 Transition out-in leave 完成后 enter 不触发（调度 bug），
             内容区永久空白死锁（dev app 实测 8/8 复现）。同构踩坑已 3 处
             （本处 / Sidebar workflow / SettingsModal）。vue_rules_checker.py 已加规则禁止该写法。
             tab 切换改瞬时 v-if/v-else，稳定性优先。
             [P4 s5 drawer-widget-removal] 原 gui→lines→空态三支已删（widget 通道移除），仅剩空态。
             面板方向滑入（demo drawers.css 裁决 10B / spec §3.3）：CSS animation 形态（非 Vue
             Transition，不触 out-in 调度 bug）——新面板按目标 tab 相对当前位置自左/右 10px 滑入 +
             淡入；wrapper :key=activeTab 使每次 tab 切换重放动画（v-if chain 换面板本就重建，
             key 仅保证动画类复挂时也重放）；slideDir 初始空 = 抽屉首次打开不叠面板动画（壳层
             已有开合入场，避免双层叠加，spec §3.3）。 -->
        <div
          v-if="hasDesktopPanelContent()"
          :key="activeTab"
          class="h-full min-h-0"
          :class="slideAnimClass"
          data-testid="drawer-panel-slot"
        >
          <slot />
        </div>
        <!-- active tab 无内容面板 → 空态占位（StateBlock page 档，方案 C G8：
             图标 24px dim 40% + 标题 13px mid + 说明 12px dim） -->
        <EmptyState
          v-else
          :icon="activeTabMeta.icon"
          :title="activeTabMeta.emptyText"
          :description="activeTabMeta.emptyHint"
          variant="page"
          test-id="drawer-widget-empty"
        />
      </div>
    </aside>
  </Transition>
</template>

<script setup lang="ts">
import { Comment, computed, ref, useSlots, watch } from 'vue'
import type { Component } from 'vue'
import { useI18n } from 'vue-i18n'
import { X } from '@lucide/vue'
import { Button, EmptyState } from '@taiji/ui'
import { drawerTabViews } from '@taiji/core/domain/drawer'
import type { RightDrawerTab } from '@taiji/core/domain/drawer'
import { contributionIconComponent } from '../../lib/contribution-icons'

const slots = useSlots()

/**
 * 默认 slot 是否有有效内容（非注释节点）。
 * C2 契约：桌面壳按 tab 经默认 slot 注入独占面板（Git/Doc/Detail/Subagent 等），
 * 无匹配面板时（如未选中后台任务时 bashTask 不注入）不注入 → 应回退空态占位。但 Vue `<slot>` 的
 * fallback 只在「父组件未提供 slot 函数」时生效——PanelContainer 的 v-if chain 使 slot 函数
 * 始终存在（运行时渲染为空/注释节点），故需在此显式判断渲染结果，空则走空态。
 * 非 computed：slots.default() 返回的 VNode 无响应式依赖，computed 缓存不失效；
 * 模板表达式每次渲染求值才能反映 tab 切换后的 slot 内容。
 */
function hasDesktopPanelContent(): boolean {
  const children = slots.default?.() ?? []
  return children.some((v) => v && (v.type as unknown) !== Comment)
}

const props = withDefaults(
  defineProps<{
    isOpen: boolean
    activeTab: RightDrawerTab
    /** 订阅的 session 标识（壳层透传） */
    sessionId: string | null
  }>(),
  {},
)

const emit = defineEmits<{
  close: []
  'set-tab': [tab: RightDrawerTab]
}>()

const { t } = useI18n()

interface TabMeta {
  key: RightDrawerTab
  label: string
  icon: Component
  emptyText: string
  emptyHint: string
}

/** tab 元信息（图标经 §6.13 单一解析函数（contributionIconComponent：resolveContributionIcon
 *  + 共享组件表）解析——归一化/白名单/错名 warn 全在 core 单函数，未声明/错名落统一兜底，
 *  本组件零本地映射表；标签/空态文案的 i18n key 由注册表条目携带）。 */

/** L1 tab 列表 = 容器位注册表派生视图（单一数据源，容器扩展点统一 §6.1/U6：内置 8 项 ∪
 *  插件声明项；RIGHT_DRAWER_REGISTRY 直读已由 core domain 消费侧投影取代——直读是
 *  「core 派生集、界面渲染集」双权威的根源）。文案二态（§6.16④）：插件项用声明原文
 *  label/emptyState，内置项查 labelKey/empty*Key i18n。各 tab 的桌面内容面板仍由壳层
 *  （PanelContainer）注入（C2），本组件不感知面板归属与 renderer 分派；空态/未读徽章不变。 */
const tabs = computed<TabMeta[]>(() =>
  drawerTabViews().map((view) => ({
    key: view.key,
    label: view.label ?? (view.labelKey !== undefined ? t(view.labelKey) : view.key),
    icon: contributionIconComponent({ pluginId: view.pluginId, contributionId: view.key, icon: view.icon }),
    emptyText: view.emptyState?.text ?? (view.emptyTextKey !== undefined ? t(view.emptyTextKey) : ''),
    emptyHint: view.emptyState?.hint ?? (view.emptyHintKey !== undefined ? t(view.emptyHintKey) : ''),
  })),
)

const activeTabMeta = computed<TabMeta>(() => tabs.value.find((tab) => tab.key === props.activeTab) ?? tabs.value[0])

// ── L1 键盘 / ARIA（drawer-restyle F5）：roving tabindex + 方向键循环 + Home/End + Enter/Space。
// 激活跟随焦点（spec §3.1）：方向键/Home/End 在 emit set-tab 的同时把真实焦点移到目标 tab。
const tablistRef = ref<HTMLElement | null>(null)
const activeIndex = computed(() => {
  const index = tabs.value.findIndex((tab) => tab.key === activeTabMeta.value.key)
  return index >= 0 ? index : 0
})

function activateTab(key: RightDrawerTab): void {
  emit('set-tab', key)
}

function onTabKeydown(event: KeyboardEvent, index: number): void {
  const count = tabs.value.length
  if (count === 0) return
  let next = -1
  if (event.key === 'ArrowRight') next = (index + 1) % count
  else if (event.key === 'ArrowLeft') next = (index - 1 + count) % count
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = count - 1
  else if (event.key === 'Enter' || event.key === ' ') next = index
  else return
  event.preventDefault()
  const target = tabs.value[next]
  if (target === undefined) return
  activateTab(target.key)
  if (next !== index) {
    const el = tablistRef.value?.querySelectorAll<HTMLElement>('[role="tab"]')[next]
    el?.focus()
  }
}

// ── 面板方向滑入（demo drawers.css 裁决 10B，spec §3.3）────────────────────
// 目标 tab 在当前 tab 右侧 → 新面板自右 10px 滑入（from-r），反之自左（from-l）。
// slideDir 初始空：抽屉首次打开不叠面板动画（壳层 wrapper width 过渡 + aside 显隐过渡
// 已是两层，面板再加一层 = 三层叠加，spec §3.3 明示排除）；仅在 tab 变化后才有值。
// 方向查表用注册表序（tabs computed，与 L1 栏渲染序同源，不另立 tab 序）。
type SlideDir = '' | 'from-r' | 'from-l'
const slideDir = ref<SlideDir>('')
watch(
  () => props.activeTab,
  (nv, ov) => {
    const ni = tabs.value.findIndex((tab) => tab.key === nv)
    const oi = tabs.value.findIndex((tab) => tab.key === ov)
    slideDir.value = ni < 0 || oi < 0 || ni === oi ? '' : ni > oi ? 'from-r' : 'from-l'
  },
)
const slideAnimClass = computed(() =>
  slideDir.value === 'from-r' ? 'drawer-panel-slide-r' : slideDir.value === 'from-l' ? 'drawer-panel-slide-l' : '',
)
</script>

<style scoped>

/* 抽屉从右缘滑入/滑回（panel/spec.md v2 + chat-flow-polish P1-1）。
   语义「从右缘来、回右缘去」（Spatial consistency）：opacity 淡入 + translateX(16px→0) 位移。
   transform 不触发布局（drawer 是 SplitterPanel，避免 width 动画引起 main reflow）。
   escape hatch：Vue Transition 类无法用 Tailwind 表达（需 enter-from/leave-to 同时设 transform）。
   E5 方向缓动（demo drawers.css .rd）：开 = ease-out（快起缓停，跟手）、关 = ease-in（缓起快走，
   利落）；时长 = demo --dur-base（显隐层专属档，与壳层 width 过渡 --duration-slow 分层
   各自独立——demo 两层时长本就不同），消费令牌层既有 --duration（值 200ms 与 demo
   --dur-base 同值，MF-2-17 收编，不新增 --duration-base 重复令牌）。 */
.drawer-slide-right-enter-from,
.drawer-slide-right-leave-to {
  opacity: 0;
  transform: translateX(16px);
}
.drawer-slide-right-enter-active {
  transition:
    opacity var(--duration) var(--ease-out),
    transform var(--duration) var(--ease-out);
}
.drawer-slide-right-leave-active {
  transition:
    opacity var(--duration) var(--ease-in),
    transform var(--duration) var(--ease-in);
}

/* 一级面板切换方向滑入（demo drawers.css 裁决 10B）：按目标 tab 相对位置自左/右 10px + 淡入。
   形态 = CSS animation（进场上映一次即止，非 Vue Transition——out-in 调度 bug 见上方模板
   HISTORICAL 注记）；时长消费 --duration-slow（面板形变档 320ms，demo 同场景 300ms 字面值
   归档到 real 三档制的慢档，差 20ms 不可感知）+ --ease-out-soft（demo 动效纪律「入场统一
   软缓出」，令牌注释已登记本场景为预期消费方）。no-preference 包裹 = reduce 环境动画整体
   不定义（比全局 reduce 兜底的「温和过渡」更彻底，同 demo drawers.css reduce 块约定）。 */
@media (prefers-reduced-motion: no-preference) {
  .drawer-panel-slide-r {
    animation: drawer-panel-slide-r var(--duration-slow) var(--ease-out-soft);
  }
  .drawer-panel-slide-l {
    animation: drawer-panel-slide-l var(--duration-slow) var(--ease-out-soft);
  }
}
@keyframes drawer-panel-slide-r {
  from {
    opacity: 0;
    transform: translateX(10px);
  }
}
@keyframes drawer-panel-slide-l {
  from {
    opacity: 0;
    transform: translateX(-10px);
  }
}
</style>
