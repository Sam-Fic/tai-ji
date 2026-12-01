<template>
  <!--
    TrafficLight · 跨平台窗口控制（ADR-0207 全自绘档：三平台同一套自绘红黄绿）。
    - 全平台自绘 3 彩色圆点（原 mac 由 OS 绘制、win/linux 自绘的 mimic_mac 形态已统一）。
      几何（与 chrome 行 / 40px 卡头中线严格共线，余量归零——原 mac 原生灯中心 ≈23.75
      与 chrome 行 25 有约 1-2px 校准余量）：
        直径 14px（h-[14px]）/ 中心距 22px（gap-[8px]，mac 原生实测 16 物理 px）/ 左缘 x8（left-[8px]）/
        中心 y25 = top-[14px]（常态 offset parent = aside，aside 顶在窗口 y4：4 + 14 + 半径 7）。
        全屏态挂 AppShell 顶部触发条内（触发条 -top-[4px] 贴窗口顶 y0 以捕获到顶鼠标），
        全屏态分平台（caps.fullscreenReveal）：custom（win/linux）挂 AppShell 菜单栏横条内
        （24px 横条随下拉滑出）→ top-[5px]（灯心 y12 = 横条中线）；native（mac）自绘灯组
        恒隐藏（mac 无触发条 isTopEdgeHovered 恒 false → hidden），系统菜单栏下拉自带灯组。
      全部 px 定值（禁 rem 类）：app 根字号 14px，rem 类实际 = 名义 × 0.875
      （h-3.5 实测 12.25px、left-2 实测 7px——历史几何文档与实现的漂移根因），
      chrome 几何不随根字号缩放（既有纪律，见 AppNavControls 头注）。
    - hover 整组显符号：×（close）/ −（minimize）/ ⤢（zoom）——三个字形全部照 mac 原生 2× 截图
      逐像素实测重绘（内联 SVG，14 viewBox 1 单位 = 1 CSS px；lucide 图标缩到 10px 后 stroke 仅
      0.83px、黄杠宽 5.8px，与原生 stroke 1.5-2 / 杠宽 8 差一倍——真机对照用户截图抓出）；
      绿钮 = 两个实心三角（NW/SE 斜带）+ 细对角线，非线箭头。
      点击 IPC 控窗口（mac 亦走此路径——原系统按钮不再存在）。
    - 全屏态（isFullscreen）默认 opacity→0 + pointer-events-none；鼠标移到窗口顶部
      （isTopEdgeHovered，AppShell 全屏态顶部触发条驱动）重现灯组——mac 原生「菜单栏下拉
      重现红黄绿」的 frameless 等价物（macOS 不向 frameless 窗口发菜单栏 reveal 事件，
      Electron 42 无对应 API；事件驱动零轮询）。重现时黄钮置灰禁用（原生语义：全屏下最小化
      不可用），红 = 关闭、绿 = 退出全屏（greenButtonAction）。
    [review MF-1] pointer-events-none 必须与 opacity-0 成对：仅隐藏视觉时，隐形圆点组
    （absolute z-10）仍可被点击（折叠+全屏下悬浮在 PanelHeader chrome 之上），点击静默触发
    最小化/最大化。opacity 只管视觉，pointer-events 管命中。
    [issue #24] 容器 no-drag：圆点组叠在侧栏顶部拖拽条带（U2 drag 区）之上，显式 no-drag
    保住点击命中（与 PanelHeader 交互元素防误拖语义对齐）。
    [issue #24 缺陷A] 悬停同色 important 覆盖：hover:bg-transparent 本意压 ghost 灰底，
    却把圆点自身底色一并透明化（悬停即消失）。逐点同色 hover:!bg-<色>，important 必须：
    ghost 变体 hover:bg-surface-hover 与覆盖类同特异性，源码顺序不可靠（先例 AppShell !gap-0）。
    [issue #24 缺陷B] 图标锁 size-[10px]：lucide :size 属性会被任何 CSS 规则覆盖
    （属性优先级最低），svg 上普通 size-[10px] 类压住属性即可（Button 基类图标默认规则
    已零特异性，不与使用方类竞争）。14px 圆点 × 70% ≈ 9.8px，取 10px。
  -->
  <div
    class="traffic-light absolute left-[8px] flex gap-[8px] z-10 transition-opacity duration-[var(--duration-slow)] ease-[var(--ease)] group [-webkit-app-region:no-drag]"
    :class="[isFullscreen ? 'top-[5px]' : 'top-[14px]', { 'opacity-0 pointer-events-none': hidden }]"
    data-testid="traffic-light"
  >
    <Button
      v-for="dot in dots"
      :key="dot.action"
      variant="ghost"
      :aria-label="dot.label"
      :title="dot.label"
      class="tl-dot h-[14px] w-[14px] grid place-items-center rounded-full p-0"
      :class="dotClass(dot)"
      :aria-disabled="dot.action === 'minimize' && fullscreenRevealed"
      @click="onAction(dot.action)"
    >
      <component
        :is="dot.icon"
        class="size-[14px] text-black/50 opacity-0 transition-opacity duration-[var(--duration-fast)] group-hover:opacity-100"
      />
    </Button>
  </div>
</template>

<script setup lang="ts">
/**
 * 纯展示 + 窗口控制副作用。
 * 平台判定：无——自绘档三平台同一渲染（ADR-0207），不再读 detectPlatform。
 * 全屏态：usePlatformChrome 单例 isFullscreen ref（onMounted 注册 IPC 监听）。
 * 窗口控制：close / minimize / toggleMaximize 三 IPC（privileged-handlers，平台中立）。
 */
import { computed, h, type FunctionalComponent, type VNode } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@/components/ui/button'
import { getChromeCaps, usePlatformChrome, useTopEdgeHover } from '@/composables/effects/usePlatformChrome'
import { windowClose, windowMinimize, windowToggleFullscreen, windowToggleMaximize } from '@/lib/ipc'

type WinAction = 'minimize' | 'zoom' | 'close'
interface DotDef {
  bgClass: string
  /** 悬停同色 important 覆盖（缺陷 A）：与 bgClass 同源同色，压 ghost 悬停灰底且保住圆点底色 */
  hoverBgClass: string
  action: WinAction
  label: string
  icon: FunctionalComponent
}

/**
 * 符号 viewBox：14 单位 = 14 CSS px（与圆点同尺寸、圆心 (7,7)），几何数字直接取自
 * mac 原生交通灯 2× Retina 截图的像素实测（/2 换算 CSS px），不再经 lucide 24→10 缩放
 * （缩放后 stroke 0.83px / 杠宽 5.8px，与原生差一倍——真机对照抓出）。
 */
const GLYPH_BOX = 14

function glyph(children: VNode[], extra: Record<string, unknown> = {}): VNode {
  return h(
    'svg',
    {
      viewBox: `0 0 ${GLYPH_BOX} ${GLYPH_BOX}`,
      fill: 'none',
      stroke: 'currentColor',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': true,
      ...extra,
    },
    children,
  )
}

/** × 关闭：外接框 3.5→10（6.5 宽），对角臂粗 1.5（原生中心行每臂 3 物理 px） */
const IconClose: FunctionalComponent = () =>
  glyph([h('path', { d: 'M4.25 4.25l5.5 5.5M9.75 4.25l-5.5 5.5', 'stroke-width': 1.5 })])

/** − 最小化：总宽 8 × 粗 2（原生 16×4 物理 px，圆头含在 8 内 → 轴线长 6），中心 (7,7) */
const IconMinimize: FunctionalComponent = () =>
  glyph([h('path', { d: 'M4 7h6', 'stroke-width': 2 })])

/**
 * ⤢ 全屏/缩放：mac 原生字形 = 两个等腰直角三角形 + 中间细对角线。
 * NW 三角直角顶点在左上 (4,4)，两直角边沿顶边到 (8.5,4)、沿左边到 (4,8.5)（原生逐行
 * 像素：每行宽自 4 递减、斜边斜率 1）；SE 三角以圆心 (7,7) 点对称，直角在右下 (10,10)。
 * 对角线连两斜边中点 (9.5,5.5)→(6.5,8.5)，0.5 粗（原生 1 物理 px）。
 * 照原生 2× 截图逐行像素实测拟合（圆内坐标，1 单位 = 1 CSS px）。
 */
const IconZoom: FunctionalComponent = () =>
  glyph(
    [
      h('path', { d: 'M4 4h4.5L4 8.5Z', fill: 'currentColor', stroke: 'none' }),
      h('path', { d: 'M10 10H5.5L10 5.5Z', fill: 'currentColor', stroke: 'none' }),
      h('path', { d: 'M9.5 5.5l-3 3', 'stroke-width': 0.5 }),
    ],
  )

const { t } = useI18n()
const { isFullscreen } = usePlatformChrome()
const { isTopEdgeHovered } = useTopEdgeHover()
/** 全屏重现态：全屏 + 鼠标在顶部（黄钮置灰禁用，原生语义） */
const fullscreenRevealed = computed(() => isFullscreen.value && isTopEdgeHovered.value)
/** 隐藏 = 全屏且顶部未 hover（MF-1：与 pointer-events-none 成对） */
const hidden = computed(() => isFullscreen.value && !isTopEdgeHovered.value)

// 红=close / 黄=minimize / 绿=zoom。色值 = mac 原生 2× 截图圆心实测（yellow 旧值 #febc2e 偏橙）
const dots: DotDef[] = [
  { bgClass: 'bg-[#f55056]', hoverBgClass: 'hover:!bg-[#f55056]', action: 'close', label: t('shell.close'), icon: IconClose },
  { bgClass: 'bg-[#fac800]', hoverBgClass: 'hover:!bg-[#fac800]', action: 'minimize', label: t('shell.minimize'), icon: IconMinimize },
  { bgClass: 'bg-[#2bc14e]', hoverBgClass: 'hover:!bg-[#2bc14e]', action: 'zoom', label: t('shell.maximize'), icon: IconZoom },
]

/** 全屏重现态黄钮置灰（原生语义：全屏下最小化不可用；灰 = mac 原生失活灯色 (74,73,72) 截图实测） */
const MINIMIZE_DISABLED_BG = ['bg-[#4a4948]', 'hover:!bg-[#4a4948]']

function dotClass(dot: DotDef): string[] {
  if (dot.action === 'minimize' && fullscreenRevealed.value) return MINIMIZE_DISABLED_BG
  return [dot.bgClass, dot.hoverBgClass]
}

function onAction(action: WinAction): void {
  // 全屏重现态黄钮置灰：aria-disabled + 此守卫（不用 disabled 属性——Button 基类 disabled:opacity-50
  // 会把灰底透明化到与背景同色，原生是实色失活灯）
  if (action === 'minimize') {
    if (fullscreenRevealed.value) return
    void windowMinimize()
  }
  else if (action === 'zoom') {
    // 绿钮语义按能力位分流：mac = 全屏（原生 toggleFullScreen，独立 Space）；win/linux = 最大化。
    // 真变异平台约定，不可统一（分歧登记 os-convention）。
    if (getChromeCaps().greenButtonAction === 'fullscreen') void windowToggleFullscreen()
    else void windowToggleMaximize()
  } else void windowClose()
}
</script>
