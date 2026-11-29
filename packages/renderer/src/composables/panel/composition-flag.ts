import { ref, onBeforeUnmount, type Ref } from 'vue'

/**
 * IME 组合态守卫（ADR-0200 输入统一；原 composition-flag 双保险的合一入口）。
 *
 * 范式来源 contenteditable.ts composing：浮层自身无输入元素、组合发生在输入区，
 * 故 compositionstart/end 监听挂 window capture，才能在 capture 消费 keydown 前
 * 感知组合起止。部分引擎存在 isComposing=false + keyCode 229 先于 compositionend
 * 的乱序面，需与 KeyboardEvent.isComposing 属性双保险——本模块把两道判据合成
 * 单一 `shouldSwallow`，消费方不再各自手拼 `composing.value || e.isComposing`
 * （收敛前两条链各写一遍，新增输入区易漏）。
 *
 * 用法：
 *   const { shouldSwallow } = useCompositionGuard()
 *   onKeyDown(e) { if (shouldSwallow(e)) return; … }
 */
export function useCompositionGuard(): { composing: Ref<boolean>; shouldSwallow: (e: KeyboardEvent) => boolean } {
  const composing = ref(false)

  if (typeof window !== 'undefined') {
    const onCompositionStart = (): void => {
      composing.value = true
    }
    const onCompositionEnd = (): void => {
      composing.value = false
    }
    window.addEventListener('compositionstart', onCompositionStart, true)
    window.addEventListener('compositionend', onCompositionEnd, true)
    onBeforeUnmount(() => {
      window.removeEventListener('compositionstart', onCompositionStart, true)
      window.removeEventListener('compositionend', onCompositionEnd, true)
    })
  }

  /** 按键是否应被输入法组合态吞掉（双保险：窗口级组合标记 + 事件自身 isComposing） */
  function shouldSwallow(e: KeyboardEvent): boolean {
    return composing.value || e.isComposing
  }

  return { composing, shouldSwallow }
}
