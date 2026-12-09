// input-compactness —— 输入区紧凑模式共享事实源（P2-B 收尾，§14.2「footer 超 app 高 45% → 紧凑」）。
//
// 单一事实源 = 模块级 inputCompact ref（跨挂载存活——groupMode #121 / todayStart #114 同款
// 先例）：测量体随 ChatScreen 挂载（useInputCompactnessMeasurement 接线 ResizeObserver +
// visualViewport resize），InputOverlay 是 App.vue 挂载的 Sheet、不在 ChatScreen 子树，
// 经 useInputCompactness 读同一 ref 完成浮层侧消费（浮层侧零测量零事件，纯读）。
//
// 卸载不重置（跨挂载存活语义）：ChatScreen 卸载 = 离开 chat 屏，此刻 Sheet 结构性全关
// （sheet-manager 单槽），残留值无消费方；重进 chat 首帧 onMounted 立即重评估，值即时
// 校正——无过期值可见窗口。
//
// ADR-0190 合规：ResizeObserver / visualViewport resize 都是浏览器几何变化回调（事件
// 驱动），非定时器非轮询；无超时无判死语义。
import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue'
import { SHELL_VIEWPORT_HEIGHT_VAR } from './use-visual-viewport'

/** 进入紧凑的 footer 高度占比阈值（§14.2：footer / app > 45%） */
export const FOOTER_COMPACT_ENTER_RATIO = 0.45

/**
 * 输入区紧凑态（footer 高度超 app 高度 45% 的壳级派生标记；全局态非会话域）。
 * @data-owner #118 —— mobile 壳输入区紧凑态单值（模块级单例 UI 派生态，无会话域）
 */
const inputCompact = ref(false)

/** 读口（浮层侧等消费方；共享同一模块 ref，只读消费） */
export function useInputCompactness(): Readonly<Ref<boolean>> {
  return inputCompact
}

/** app 高真值源：壳级变量 --shell-viewport-h（use-visual-viewport 接管写入），解析失败回退 documentElement.clientHeight */
function shellViewportHeight(): number {
  const raw = getComputedStyle(document.documentElement).getPropertyValue(SHELL_VIEWPORT_HEIGHT_VAR).trim()
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : document.documentElement.clientHeight
}

/**
 * 测量接线（ChatScreen 专用；setup 期内调用）。观测目标 footer 高度（ResizeObserver）+
 * 视口级变化（键盘弹起/地址栏收缩改 app 高而 footer 高不变，visualViewport resize 补算）；
 * 评估结果写模块级 inputCompact。卸载解绑观察器，不重置 inputCompact（模块头注）。
 */
export function useInputCompactnessMeasurement(target: Ref<HTMLElement | null>): void {
  function evaluate(): void {
    const el = target.value
    if (!el) return
    const appHeight = shellViewportHeight()
    if (appHeight <= 0) return
    inputCompact.value = el.offsetHeight / appHeight > FOOTER_COMPACT_ENTER_RATIO
  }

  let observer: ResizeObserver | null = null
  onMounted(() => {
    evaluate()
    if (typeof ResizeObserver === 'undefined') return
    observer = new ResizeObserver(evaluate)
    if (target.value) observer.observe(target.value)
    window.visualViewport?.addEventListener('resize', evaluate)
  })
  onBeforeUnmount(() => {
    observer?.disconnect()
    observer = null
    window.visualViewport?.removeEventListener('resize', evaluate)
  })
}

/** 测试隔离出口（生产代码禁止消费，对齐 toast __testing 先例） */
export const __testing = {
  resetInputCompactForTest(): void {
    inputCompact.value = false
  },
  /** 测试翻转（InputOverlay 紧凑消费组件测试驱动点——绕过测量链直接置值） */
  setInputCompactForTest(value: boolean): void {
    inputCompact.value = value
  },
}
