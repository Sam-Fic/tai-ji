import { onBeforeUnmount, ref, watch } from 'vue'
import '../process-aggregate/aggregate-motion.css'

/**
 * 回合离开视口后跳过子树布局/绘制，并暂停所有后代动画。
 * 唯一状态源是 IntersectionObserver 的 isIntersecting 事件；无定时器、无滚动位置猜测。
 * 初始可见，避免观察器建立前误暂停；回调只写事实。
 */
export function useTurnViewport() {
  const root = ref<HTMLElement | null>(null)
  const offscreen = ref(false)
  let observer: IntersectionObserver | null = null

  watch(root, (el) => {
    observer?.disconnect()
    observer = null
    offscreen.value = false
    if (!el || typeof IntersectionObserver === 'undefined') return
    observer = new IntersectionObserver((entries) => {
      const entry = entries.find((item) => item.target === el)
      if (entry) offscreen.value = !entry.isIntersecting
    })
    observer.observe(el)
  }, { immediate: true })

  onBeforeUnmount(() => {
    observer?.disconnect()
    observer = null
  })

  return { root, offscreen }
}
