/**
 * usePlatformChrome —— 平台 + 全屏态（shell spec §七-3/4）。
 *
 * 职责：
 * - 注入 `<html data-platform="mac|win|linux">`：CSS 平台分支依据
 *   （mac 系统画红黄绿 / win·linux 自绘圆点）
 * - 暴露 module-level 单例 isFullscreen ref：全屏态全局共享
 *   （TrafficLight opacity / AppNavControls left 两态变换消费它，spec §二）
 * - 暴露 isTopEdgeHovered 单例：全屏态鼠标到顶标记（mac 原生菜单栏下拉重现红黄绿的
 *   frameless 等价物，分歧登记 1.3），TrafficLight / AppNavControls 消费
 * - `getChromeCaps()`：窗口外壳能力单一出口（ADR-0200）——组件消费能力位，
 *   不判断平台；能力由 detectPlatform 经 shared `deriveChromeCapabilities` 派生
 *
 * 平台判定：navigator.userAgent 字符串匹配（不新增 IPC，减少 main 改动）。
 * Electron renderer 的 UA 由 Electron 按 OS 设置、不可被应用伪造，与 main
 * `process.platform` 同源；这是全仓唯一平台判定实现（原 7 处已收敛，见
 * docs/architecture/cross-platform-divergences.md 平台判定条目）。
 * web/mock 环境无 electronAPI 时全屏监听优雅降级（isFullscreen 恒 false）。
 *
 * 依赖方向：读全局 window.electronAPI（lib/ipc 同源），无下游。
 */
import { onMounted, ref } from 'vue'
import type { Ref } from 'vue'
import { deriveChromeCapabilities, type ChromeCapabilities } from '@taiji/shared'
import { onFullscreenChanged, windowIsFullscreen } from '@/lib/ipc'

export type Platform = 'mac' | 'win' | 'linux'

/** 从 navigator.userAgent 判定平台（Electron 渲染进程内可用） */
export function detectPlatform(): Platform {
  const ua = navigator.userAgent
  if (ua.includes('Mac')) return 'mac'
  if (ua.includes('Win')) return 'win'
  if (ua.includes('Linux')) return 'linux'
  return 'mac' // fallback：开发机 mac
}

/**
 * 窗口外壳能力（模块级 memo：平台运行期不变）。
 * 消费范式：`const caps = getChromeCaps()` 后读能力位；禁止 `detectPlatform() === 'mac'` 式分支
 * （新增分支须先在分歧登记文档挂条目，pre-commit 门禁拦截未登记项）。
 */
let capsMemo: ChromeCapabilities | undefined
export function getChromeCaps(): ChromeCapabilities {
  if (!capsMemo) capsMemo = deriveChromeCapabilities(detectPlatform())
  return capsMemo
}

/** 测试专用：清空能力 memo（navigator 桩变更后重新派生，测试隔离用）。 */
export function __resetChromeCapsMemoForTest(): void {
  capsMemo = undefined
}

/**
 * 全屏态单例 ref：全应用共享（TrafficLight + AppNavControls 都读它）。
 * 初始 false；首次 usePlatformChrome 调用时注册 IPC 监听同步它。
 */
// taste:allow-no-data-owner W24-EX-B（模块级单例 UI 瞬态，12 类未覆盖存量，登记草稿）：窗口全屏态 renderer 镜像（平台事件回写，12 类未覆盖）
const isFullscreen = ref(false)
let listening = false

// taste:allow-no-data-owner W24-EX-B（模块级单例 UI 瞬态，12 类未覆盖存量，登记草稿）：全屏态顶部 hover 标记 renderer 镜像（鼠标事件回写，12 类未覆盖）
const isTopEdgeHovered = ref(false)

/**
 * 全屏态顶部边缘 hover 标记（mac 原生「菜单栏下拉重现红黄绿」的 frameless 等价物）。
 * 由 AppShell 层的全屏态顶部触发条 mouseenter/mouseleave 驱动（事件驱动，零轮询——
 * macOS 不向 frameless 窗口发菜单栏 reveal 事件，Electron 42 亦无对应 API；鼠标到顶 =
 * 用户意图显示控制钮，与原生交互语义一致）。TrafficLight / AppNavControls 消费它决定
 * 全屏态显隐；退出全屏时由 usePlatformChrome 的 fullscreen 监听归零。
 */
export function useTopEdgeHover(): { isTopEdgeHovered: Ref<boolean>; setTopEdgeHovered: (v: boolean) => void } {
  return { isTopEdgeHovered, setTopEdgeHovered: (v) => { isTopEdgeHovered.value = v } }
}

/** 测试专用：归零顶部 hover 标记（测试隔离用）。 */
export function __resetTopEdgeHoverForTest(): void {
  isTopEdgeHovered.value = false
}

/**
 * 在组件 setup 中调用：注入 data-platform + 绑定全屏监听（单例保护），返回 isFullscreen ref。
 * 必须在带生命周期的组件（AppShell / TrafficLight / AppNavControls）setup 同步调用。
 */
export function usePlatformChrome(): { isFullscreen: Ref<boolean> } {
  onMounted(() => {
    document.documentElement.setAttribute('data-platform', detectPlatform())
    if (!listening) {
      listening = true
      onFullscreenChanged((v) => {
        isFullscreen.value = v
        if (!v) isTopEdgeHovered.value = false
      })
      // 启动同步真实态：reload 时窗口可能已全屏而 FULLSCREEN_CHANGED 不重发，事件镜像会停在 false
      // （ADR-0122 状态判定锚定同步查询）。到达后若与事件态冲突以查询为准（查询是当前真值）。
      void windowIsFullscreen().then((v) => {
        isFullscreen.value = v
        if (!v) isTopEdgeHovered.value = false
      })
    }
  })
  return { isFullscreen }
}
