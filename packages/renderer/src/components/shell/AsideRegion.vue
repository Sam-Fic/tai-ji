<template>
  <!--
    展示组件 · 透明布局槽。
    无 background，继承 app-shell 的 bg-bg，视觉上与窗口底色融合（spec §一）。
    traffic light 绝对定位在此组件顶部安全区（spec §六 z-index:10）；
    app-nav-controls 已提升至 AppShell 层避免折叠态 overflow:hidden 裁剪。
    Wave 3：在此挂载 Sidebar 容器（FG3），padding-top:44px(pt-11) 安全区让出 traffic light（红黄绿原生 y=8~20），并拉开 trafficlight 行（nav 按钮 bottom y27）与 LOGO 行视觉间距（约 12px）。
  -->
  <aside
    class="relative flex flex-col overflow-hidden pt-[44px]"
    :style="{
      flexBasis: sidebar.collapsed ? '0px' : `${sidebar.widthPx}px`,
      flexGrow: '0',
      flexShrink: '0',
      minWidth: '0px',
    }"
    data-testid="app-shell-aside"
  >
    <!-- 顶部拖拽条带（ADR-0207 全自绘档：三平台渲染，替代 mac 原系统拖拽）：44px 高条带
         承载按住拖动窗口；双击条带 = 最大化/还原，是 -webkit-app-region:drag 的平台原生
         行为，无需代码（真机验收 S2 双击路径覆盖）。命中范围：圆点组（TrafficLight z-10）与
         导航按钮（AppNavControls z-10，AppShell 层）均在本条带之上，且父链无 drag 声明，
         点击不受影响。
         折叠态分叉（已接受，登记见分歧文档）：aside 折叠 = flexBasis:0 + overflow-hidden，
         条带随折叠被裁剪、拖拽面缩回主面板 PanelHeader 的 40px 标题栏（不随折叠消失），
         与圆点组折叠态隐藏的既有行为一致；备选「条带提升 AppShell 层」（AppNavControls 先例）
         留档，S2 真机验收判定折叠态拖拽面不足用时随该项重开。 -->
    <div
      data-testid="aside-drag-strip"
      class="absolute inset-x-0 top-0 h-[44px] [-webkit-app-region:drag]"
    />
    <!-- 灯组挂此（aside 安全区原位）。全屏分流（分歧登记 1.3）：custom（win/linux）迁入
         AppShell 菜单栏横条内（成为触发条后代，鼠标从触发条移到灯组上不触发 mouseleave，
         重现态稳定可点）；native（mac）保留原位恒 hidden——mac 全屏灯组由系统菜单栏下拉
         自带（系统按钮 main 侧切可见），自绘灯组 opacity-0 不渲染视觉，保留实例零成本 -->
    <TrafficLight v-if="!(isFullscreen && chromeCaps.fullscreenReveal === 'custom')" />
    <Sidebar />
  </aside>
</template>

<script setup lang="ts">
// aside flex-basis 联动 sidebar.collapsed（spec §收起态：折叠 width→0，main 占满全宽；
// 展开宽度 = sidebar store widthPx（SidebarResizeHandle 拖写，SSOT 归 store）；
// pt-11(44px) traffic light 安全区：AppShell py-1 使 aside 顶在窗口 y=4，红黄绿原生 y=8~20，安全区让出；
// position:relative 为 traffic-light 的 offset parent；
// app-nav-controls 已提升至 AppShell 层（避免折叠态 overflow:hidden 裁剪）。
// isMac 已随全自绘档删除（ADR-0207）：拖拽条带三平台渲染，平台判定收敛至
// usePlatformChrome 单一事实源（消费方读 ChromeCapabilities，不再各自 detectPlatform）。
// flex-basis（非 width）：flex 子 width:0 被 min-content 撑开，必须显式 flex-basis:0 才能真正归零。
// 不挂 transition：CDP 测试环境（Electron 42/Chrome 148）下 flex 子的 flex-basis/max-width transition
// 锁死 declared value（动画不触发且阻止最终值生效），opacity transition 亦不触发——环境性问题，非代码缺陷。
// 320ms 时长配置已在 .sidebar scoped + app-nav-controls 中保留（未改），spec 时长约束未破；
// 真实环境若 transition 可用，可在此 class 补 transition-[flex-basis] duration-[var(--duration-slow)] ease-[var(--ease)]。
import Sidebar from '@/components/sidebar/Sidebar.vue'
import { getChromeCaps, usePlatformChrome } from '@/composables/effects/usePlatformChrome'

const { isFullscreen } = usePlatformChrome()
const chromeCaps = getChromeCaps()
import { useSidebarStore } from '@/stores/sidebar'
import TrafficLight from './TrafficLight.vue'

const sidebar = useSidebarStore()
</script>
