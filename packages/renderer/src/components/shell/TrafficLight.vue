<template>
  <!--
    TrafficLight · 跨平台窗口控制（ADR-0200 全自绘档：三平台同一套自绘红黄绿）。
    - 全平台自绘 3 彩色圆点（原 mac 由 OS 绘制、win/linux 自绘的 mimic_mac 形态已统一）。
      几何（与 chrome 行 / 40px 卡头中线严格共线，余量归零——原 mac 原生灯中心 ≈23.75
      与 chrome 行 25 有约 1-2px 校准余量）：
        直径 14px（h-[14px]）/ 中心距 23px（gap-[9px]）/ 左缘 x8（left-[8px]）/
        中心 y25 = top-[14px]（窗口 inset 4px + 14 + 半径 7）。
      全部 px 定值（禁 rem 类）：app 根字号 14px，rem 类实际 = 名义 × 0.875
      （h-3.5 实测 12.25px、left-2 实测 7px——历史几何文档与实现的漂移根因），
      chrome 几何不随根字号缩放（既有纪律，见 AppNavControls 头注）。
    - hover 整组显符号：×（close）/ −（minimize）/ ⤢（zoom，照 mac 原生字形实测重绘）；
      点击 IPC 控窗口（mac 亦走此路径——原系统按钮不再存在）。
    - 全屏态 isFullscreen=true 时 opacity→0 + pointer-events-none（自绘档全平台一致；
      mac 原「系统 hover 重现」行为随自绘消失，登记见分歧文档）。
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
    class="traffic-light absolute left-[8px] top-[14px] flex gap-[9px] z-10 transition-opacity duration-[var(--duration-slow)] ease-[var(--ease)] group [-webkit-app-region:no-drag]"
    :class="{ 'opacity-0 pointer-events-none': isFullscreen }"
  >
    <Button
      v-for="dot in dots"
      :key="dot.action"
      variant="ghost"
      :aria-label="dot.label"
      :title="dot.label"
      class="tl-dot h-[14px] w-[14px] grid place-items-center rounded-full p-0"
      :class="[dot.bgClass, dot.hoverBgClass]"
      @click="onAction(dot.action)"
    >
      <component
        :is="dot.icon"
        :size="10"
        class="size-[10px] text-black/55 opacity-0 transition-opacity duration-[var(--duration-fast)] group-hover:opacity-100"
      />
    </Button>
  </div>
</template>

<script setup lang="ts">
/**
 * 纯展示 + 窗口控制副作用。
 * 平台判定：无——自绘档三平台同一渲染（ADR-0200），不再读 detectPlatform。
 * 全屏态：usePlatformChrome 单例 isFullscreen ref（onMounted 注册 IPC 监听）。
 * 窗口控制：close / minimize / toggleMaximize 三 IPC（privileged-handlers，平台中立）。
 */
import { h, type FunctionalComponent } from 'vue'
import { X, Minus } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@/components/ui/button'
import { usePlatformChrome } from '@/composables/effects/usePlatformChrome'
import { windowClose, windowMinimize, windowToggleMaximize } from '@/lib/ipc'

type WinAction = 'minimize' | 'toggleMaximize' | 'close'
interface DotDef {
  bgClass: string
  /** 悬停同色 important 覆盖（缺陷 A）：与 bgClass 同源同色，压 ghost 悬停灰底且保住圆点底色 */
  hoverBgClass: string
  action: WinAction
  label: string
  icon: FunctionalComponent<{ size?: number }>
}

/** ⤢ 字形的 viewBox 边长（16 单位网格；stroke 1.9 随圆点 70% 缩放后 ≈1.3px） */
const GLYPH_BOX = 16

/**
 * 全屏箭头字形（⤢，ADR-0200 悬停符号规格）：照 mac 原生交通灯绿钮 hover 符号实测重绘——
 * 对角线 + 两端箭头，16 viewBox / stroke 1.9 / 随圆点 70% 缩放。替换原 lucide Plus
 * （历史自绘形态「+」仅存于现状参照，收敛档起三平台统一为 mac 字形）。
 */
const IconFullscreen: FunctionalComponent<{ size?: number }> = (props) =>
  h(
    'svg',
    {
      width: props.size ?? GLYPH_BOX,
      height: props.size ?? GLYPH_BOX,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 1.9,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': true,
    },
    [h('path', { d: 'M4.9 11.1 11.1 4.9M11.1 4.9H7.6M11.1 4.9v3.6M4.9 11.1h3.5M4.9 11.1V7.6' })],
  )

const { t } = useI18n()
const { isFullscreen } = usePlatformChrome()

// 红=close / 黄=minimize / 绿=zoom（mac 红黄绿标准映射；色值 = mac 系统灯色）
const dots: DotDef[] = [
  { bgClass: 'bg-[#ff5f57]', hoverBgClass: 'hover:!bg-[#ff5f57]', action: 'close', label: t('shell.close'), icon: X },
  { bgClass: 'bg-[#febc2e]', hoverBgClass: 'hover:!bg-[#febc2e]', action: 'minimize', label: t('shell.minimize'), icon: Minus },
  { bgClass: 'bg-[#28c840]', hoverBgClass: 'hover:!bg-[#28c840]', action: 'toggleMaximize', label: t('shell.maximize'), icon: IconFullscreen },
]

function onAction(action: WinAction): void {
  if (action === 'minimize') void windowMinimize()
  else if (action === 'toggleMaximize') void windowToggleMaximize()
  else void windowClose()
}
</script>
