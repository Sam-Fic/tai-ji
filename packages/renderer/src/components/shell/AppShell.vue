<template>
  <!--
    L0 Shell · demo Workbench.vue .app 拓扑（ui-replica M2：demo 为唯一视觉权威）。
    base 平铺（bg-bg）+ aside 透明融合 + main 三卡浮起。
    padding 对齐 demo .app { padding: 4px 4px 4px 0 }：上/右/下 4px，左 0（aside 透明融合直接贴窗口左缘，
    侧栏内容边距由 Sidebar 自持）。traffic light 安全区在 AsideRegion 内（padding-top:44px 恒定）。
    根圆角：ADR-0200 全自绘档 + 圆角轮廓 A 后三平台均不渲染——mac 改 frame:false 失系统圆角，
    应用内圆角会在方角窗口里产生四角色差块（Win11 系统圆角 / mac·Win10·Linux 方角 =
    接受 OS 能力，登记见分歧文档）；卡片自带 12px 圆角不受影响。
  -->
  <!-- 侧栏-main 卡缝 = SidebarResizeHandle 本体（4px，侧栏-main 缝 4px 节奏不变）：根容器无 gap——
       缝由 handle 元素承载（可拖动调侧栏宽度），折叠态 handle 与 aside 一起消失，main 自然贴左。 -->
  <div
    class="app-shell relative flex h-screen w-screen overflow-hidden bg-bg py-[4px] pr-[4px]"
    data-testid="app-shell"
  >
    <!-- 全屏态顶部触发条（ADR-0200 分歧登记 1.3）：mac 原生「菜单栏下拉重现红黄绿」的 frameless
         等价物——macOS 不向 frameless 窗口发菜单栏 reveal 事件，Electron 42 亦无对应 API，故以鼠标到顶
         （mouseenter/mouseleave，事件驱动零轮询）为显示意图。44px = 常态拖拽条带高，几何同源。
         z-[5]：高于普通流卡头内容，低于灯组/导航钮（z-10）——鼠标从触发条移到灯组上时仍在
         触发条几何范围内，mouseleave 不触发；no-drag——drag 区会与 macOS 菜单栏 reveal 的
         系统拖拽语义冲突。仅全屏态渲染（v-if），常态不存在。 -->
    <div
      v-if="isFullscreen"
      data-testid="fullscreen-top-trigger"
      class="absolute inset-x-0 top-0 z-[5] h-[44px] [-webkit-app-region:no-drag]"
      @mouseenter="setTopEdgeHovered(true)"
      @mouseleave="setTopEdgeHovered(false)"
    >
      <!-- 全屏态灯组挂触发条内（后代关系保 mouseleave 语义）。absolute 以 AppShell 根 padding box
           外缘为基准 = 窗口顶 y0（真机 CDP 实测 trigger.getBoundingClientRect().y），触发条
           top-0 h-[44px] 与常态条带同高；TrafficLight 以触发条为 offset parent（常态在 aside
           y4），全屏态用 top-[18px] 补回 4px 基准差（组件内按 isFullscreen 判），灯心恒 y25 -->
      <TrafficLight />
    </div>
    <AsideRegion />
    <SidebarResizeHandle v-if="!sidebar.collapsed" />
    <AppNavControls />
    <MainPanel />
    <!-- D-8 懒加载：v-if="settingsOpen" 门控是生效前提——defineAsyncComponent 在 AsyncComponentWrapper
         实例化时立即触发 loader（Vue runtime-core setup 内 load()），SettingsModal 内部 v-if="open"
         挡不住启动期加载；首开设置才拉取设置页树 chunk（首次触发才出现在 Network）。
         装载失败直接进错误态（自动重试已删，见 script 注释）。 -->
    <SettingsModal v-if="settingsOpen" :key="settingsRetryKey" v-model:open="settingsOpen" :initial-section="settingsSection" />
    <!-- workflow-viz overlay 全局单例容器（workflow-visualization U6/D8）：关闭态壳 v-if
         不渲染（DOM 零痕迹，像素轨基线安全）；盖全屏跨双 pane，绑定发起 pane 的 session。 -->
    <WorkflowVizOverlayHost />
  </div>
</template>

<script setup lang="ts">
import { defineAsyncComponent, defineComponent, h, provide, ref, watch } from 'vue'
import { useKeyOrchestrator } from '@/composables/features/app/key-orchestrator'
import { useNavigationStore } from '@/stores/navigation'
import { useSessionStore } from '@/stores/session'
import { usePlatformChrome, useTopEdgeHover } from '@/composables/effects/usePlatformChrome'
import { useSettingsShell } from '@/composables/shell/useSettingsShell'
import { useNarrowWindowCollapse } from '@/composables/shell/useNarrowWindowCollapse'
import { useSidebar } from '@/composables/features/sidebar/useSidebar'
import { useSettingsErrorEsc } from '@/composables/shell/useSettingsErrorEsc'
import AppNavControls from './AppNavControls.vue'
import TrafficLight from './TrafficLight.vue'
import AsideRegion from './AsideRegion.vue'
import SidebarResizeHandle from './SidebarResizeHandle.vue'
import MainPanel from './MainPanel.vue'
import WorkflowVizOverlayHost from '@/components/panel/workflow-viz/overlay/WorkflowVizOverlayHost.vue'
import AsyncErrorFallback from '@/components/ui/AsyncErrorFallback.vue'
import { createLazyChunkRetry } from '@/components/ui/lazy-chunk-retry'
import { useSidebarStore } from '@/stores/sidebar'

// [display-containers §6.7] 键盘栈序编排器：AppShell 根 setup **首位**注册（Esc/Tab window
// keydown 监听 + IME 组合态跟踪）——FIFO 同相位下先于任何弹层挂载的监听，保证编排器
// 先执行让位判定、reka DismissableLayer 后行 dismiss（R4 时序前提；移动本行会破坏该顺序）。
useKeyOrchestrator()

// 设置弹窗懒加载（D-8 §3.3 边界判据：首屏不渲染 + 重依赖——设置页树子树）。
// 代价：activeMenu/extensionView 等弹窗内状态随关闭卸载而重置回默认页（此前常驻挂载保留上次页面，
// 设置是低频操作，重置属可接受行为差异）。
// 错误兜底（§3.5）：界面无重试按钮——装载失败直接进错误态（createLazyChunkRetry 薄层，
// 自动重试已删：时间机制删除裁决；overlay 形态文案给「关闭重开恢复」指引），重开设置即
// fresh load 重新加载。
// [W31 review minor-4] loading/error 占位必须 overlay 形态（fixed 全屏遮罩）：本组件挂载点是根
// div `flex gap-3` 的 flex 子项，默认形态占位（h-full w-full、无定位）会参与布局流——error 态
// 永久挤压 MainPanel、loading 超 200ms 短暂挤压。defineAsyncComponent 的 loading/error 组件
// 无法直接传 props（loading 态无 props、error 态只收 error），用薄包装固定传 overlay: true。
const SettingsModalFallback = defineComponent({
  name: 'SettingsModalFallback',
  props: { error: null },
  setup: (fallbackProps) => () => h(AsyncErrorFallback, { error: fallbackProps.error, overlay: true }),
})
const settingsRetry = createLazyChunkRetry(() => import('@/components/settings/SettingsModal.vue'))
const { retryKey: settingsRetryKey } = settingsRetry
const SettingsModal = defineAsyncComponent({
  loader: settingsRetry.loader,
  loadingComponent: SettingsModalFallback,
  errorComponent: SettingsModalFallback,
  delay: 200,
  onError: settingsRetry.onError,
})

const navigation = useNavigationStore()
const session = useSessionStore()
const sidebar = useSidebarStore()
const { syncSessionToPanel } = useSidebar()

/** Settings modal 开关（⌘, / sidebar 用户区触发；带分区参数 = 直达对应 nav 分区，
 *  侧栏底部「远程连接」钮经此开到 remote-access——demo 独立远程 modal 的真实功能等价接线） */
const settingsOpen = ref(false)
const settingsSection = ref<string | undefined>(undefined)
provide('openSettings', (section?: string) => {
  settingsSection.value = section
  settingsOpen.value = true
})

// 设置懒加载错误态的 Esc 退出兜底（必须注册在 useKeyOrchestrator 之后——编排器先行让位、
// 本兜底后行消费）：errorComponent 替换挂载后 SettingsModal 自身的 window Esc 兜底不存在，
// 编排器因占位表面（async-error-fallback-overlay，yieldsEsc）让位 → 无人消费 = Esc 死键。
// failed 由 createLazyChunkRetry 暴露；close 同 v-model:open 关闭路径（卸载，重开 = fresh load）。
useSettingsErrorEsc(
  () => settingsOpen.value,
  () => settingsRetry.failed.value,
  () => { settingsOpen.value = false },
)

// 平台 + 全屏态：data-platform 注入 <html>（usePlatformChrome）；全屏态经 isFullscreen ref 响应式通路消费（TrafficLight opacity / AppNavControls left），不设 data-fullscreen 属性。
const { isFullscreen } = usePlatformChrome()
const { setTopEdgeHovered } = useTopEdgeHover()

// Settings 域壳接入（W4）：providePlatform + provideSettingsTransport + core useSettings().init
// （挂常驻订阅 + 同步 system 偏好）+ provide 3 个 ui 注入 key + watch system.theme 挂/卸 matchMedia。
// core 零 DOM；壳持 platform/transport 注入 + DOM 副作用。幂等（core 模块级单例）。
useSettingsShell()

// 窄窗自动折叠（demo shell spec §3.6）：≤960px 进入断点折叠侧栏、离开不强制展开、
// 首屏窄窗同步折叠；折叠态真源与持久化归 sidebar store，本 composable 只写该单键。
useNarrowWindowCollapse()

// 导航栈指针变化 → 同步 session.activeId + panel 载入（shell spec §八.5 G3-003「历史状态正确恢复」）。
// 覆盖 ⌘[/⌘] 与 AppNavControls 后退/前进：pointer 变后若落在 chat+sessionId 条目，恢复该 session 到 panel。
// settings 条目不动 session（main 区被覆盖，保留上次 chat session 供回退）。
// selectSession 主路径已立即同步，此 watch 兜底导航回退/前进；syncSessionToPanel 幂等，重复调用无副作用。
watch(
  () => navigation.pointer,
  () => {
    const cur = navigation.current
    if (cur.view === 'chat' && cur.sessionId) {
      session.activeId = cur.sessionId
      syncSessionToPanel(cur.sessionId)
    }
  },
)
</script>
