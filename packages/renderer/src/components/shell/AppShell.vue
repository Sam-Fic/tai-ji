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
    <!-- 全屏态菜单栏横条（分歧登记 1.3，custom 分支）：win/linux 无系统菜单栏概念，全屏态
         灯组重现走自绘——鼠标到顶由 usePlatformChrome 的 window mousemove 监听驱动
         isTopEdgeHovered（y<=4 捕获 / y>44 释放；不用全宽触发条元素——absolute 捕获区
         会压住卡头控件点击，branch-review must-fix）。mac 不渲染（fullscreenReveal='native'）：
         titleBarStyle:'hidden' 窗口全屏时系统菜单栏 + titlebar 条下拉自带灯组（OS 级行为，
         层级高于窗口内容），系统按钮可见性由 main 在 enter/leave-full-screen 切换。
         初始 -translate-y-full 整体藏在窗口上缘外（窗口裁剪不可见，常态零遮挡），hover 时
         translate-y-0 滑下（transform 走 GPU 合成零重排，与 AppNavControls 平移同一范式）；
         滑下时的覆盖即菜单栏语义（与原生一致，导航钮同时让位）。h-[24px] = macOS 菜单栏
         标准高（真机截屏实测），bg-surface-2（header 浮起分层档）+ border-b border-hairline
         底部分界线。灯组挂横条内随其滑下（子元素继承横条堆叠上下文，稳定可点），
         TrafficLight 全屏态 top-[5px] = 横条内垂直居中（灯心 y12 = 24px 横条中线）。
         仅「全屏 && custom 平台」渲染（v-if），常态与 mac 全屏均不存在。 -->
    <div
      v-if="isFullscreen && chromeCaps.fullscreenReveal === 'custom'"
      data-testid="fullscreen-menubar"
      class="absolute inset-x-0 top-0 z-[5] flex h-[24px] items-center border-b border-hairline bg-surface-2 transition-transform duration-[var(--duration-slow)] ease-[var(--ease)] -translate-y-full"
      :class="{ 'translate-y-0': isTopEdgeHovered }"
    >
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
    <!-- 远程连接对话框（remote-connect M1）全局单例：开合态 = remote-link store（入口三处
         派发：侧栏空态 CTA / 设置页连接与添加主机 / 错误面板管理项）。Dialog Portal 自带 Teleport。 -->
    <RemoteLinkDialog />
    <!-- workflow-viz overlay 全局单例容器（workflow-visualization U6/D8）：关闭态壳 v-if
         不渲染（DOM 零痕迹，像素轨基线安全）；盖全屏跨双 pane，绑定发起 pane 的 session。 -->
    <WorkflowVizOverlayHost />
    <!-- 托盘「改模型」双下拉浮卡全局单例：Teleport body，关态零 DOM，跨 split mode 只此一份。 -->
    <WorkflowSetModelPopoverHost />
  </div>
</template>

<script setup lang="ts">
import { defineAsyncComponent, defineComponent, h, provide, ref, watch } from 'vue'
import { useKeyOrchestrator } from '@/composables/features/app/key-orchestrator'
import { useNavigationStore } from '@/stores/navigation'
import { useSessionStore } from '@/stores/session'
import { getChromeCaps, usePlatformChrome, useTopEdgeHover } from '@/composables/effects/usePlatformChrome'
import { useSettingsShell } from '@/composables/shell/useSettingsShell'
import { useNarrowWindowCollapse } from '@/composables/shell/useNarrowWindowCollapse'
import { useSidebarNarrowExpandHint } from '@/composables/shell/useSidebarNarrowExpandHint'
import { useSidebar } from '@/composables/features/sidebar/useSidebar'
import { useSettingsErrorEsc } from '@/composables/shell/useSettingsErrorEsc'
import AppNavControls from './AppNavControls.vue'
import TrafficLight from './TrafficLight.vue'
import AsideRegion from './AsideRegion.vue'
import SidebarResizeHandle from './SidebarResizeHandle.vue'
import MainPanel from './MainPanel.vue'
import WorkflowVizOverlayHost from '@/components/panel/workflow-viz/overlay/WorkflowVizOverlayHost.vue'
import WorkflowSetModelPopoverHost from '@/components/panel/workflow-next/WorkflowSetModelPopoverHost.vue'
import RemoteLinkDialog from '@/components/remote-link/RemoteLinkDialog.vue'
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
const { isTopEdgeHovered } = useTopEdgeHover()
const chromeCaps = getChromeCaps()

// Settings 域壳接入（W4）：providePlatform + provideSettingsTransport + core useSettings().init
// （挂常驻订阅 + 同步 system 偏好）+ provide 3 个 ui 注入 key + watch system.theme 挂/卸 matchMedia。
// core 零 DOM；壳持 platform/transport 注入 + DOM 副作用。幂等（core 模块级单例）。
useSettingsShell()

// 窄窗自动折叠（demo shell spec §3.6）：视口宽 ≤ 窄窗阈值（shared NARROW_WINDOW_MAX_WIDTH_PX）
// 进入断点折叠侧栏、离开不强制展开、首屏窄窗同步折叠；折叠态真源与持久化归 sidebar store，
// 本 composable 只写该单键。
useNarrowWindowCollapse()

// 窄窗展开提示（#79）：强制收起态下点展开只记意图、界面不变，这里把 store 的展开请求计数
// 转成 toast 告知拉宽窗口；仅用户点击时触发，进入窄窗不自动弹。
useSidebarNarrowExpandHint()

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
