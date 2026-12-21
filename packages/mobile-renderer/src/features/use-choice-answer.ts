// use-choice-answer —— FormRequestSection 的 choice 作答交互（一题一屏 stepper 拆出）。
//
// 桌面 ChoiceQuestion 同语义：单选互斥（再点取消）、多选 toggle、选普通选项清 Other
// 文本、选 Other 不自动前进（用户要输入文本）转聚焦卡内输入框、单选普通选项选中即
// 上抛 advance（无人工延迟）。states 壳由 FormRequestSection 持有（reactive record）
// 经参数注入，本模块只做交互编排，不持有答案状态。
import { nextTick, ref } from 'vue'
import type { FormQuestion } from '@zhushanwen/extension-protocol'
import { OTHER_VALUE, questionKey, type QuestionState } from '@taiji/ui/form-protocol'

export function useChoiceAnswer(
  states: Record<string, QuestionState>,
  /** 单选普通选项选中后的前进回调（壳切换 activeIdx；末题停留由回调自行钳制） */
  advance: () => void,
) {
  function isOptionSelected(q: FormQuestion, label: string): boolean {
    return q.type === 'choice' && (states[questionKey(q)]?.selectedValues.includes(label) ?? false)
  }

  function toggleOption(q: FormQuestion, label: string): void {
    if (q.type !== 'choice') return
    const key = questionKey(q)
    const st = states[key]
    if (!st) return
    if (q.multi) {
      const selected = st.selectedValues.includes(label)
        ? st.selectedValues.filter((v) => v !== label)
        : [...st.selectedValues, label]
      states[key] = {
        selectedValues: selected,
        // 取消 Other 选中时清其文本；普通选项与 Other 文本多选场景可并存
        otherText: label === OTHER_VALUE && !selected.includes(OTHER_VALUE) ? '' : st.otherText,
      }
      if (label === OTHER_VALUE && selected.includes(OTHER_VALUE)) focusOtherInput()
      return
    }
    const deselect = st.selectedValues[0] === label
    // 选普通选项清 Other 文本（互斥）；Other 选中保留其文本（展开输入框）
    const otherText = !deselect && label !== OTHER_VALUE ? '' : st.otherText
    states[key] = { selectedValues: deselect ? [] : [label], otherText }
    if (deselect) return
    if (label === OTHER_VALUE) {
      focusOtherInput() // 选 Other 不自动前进（用户要输入文本）
      return
    }
    advance() // 单选普通选项：自动前进（无人工延迟；末题停留）
  }

  /** Other 合成选项卡显隐（对齐桌面 ChoiceQuestion.showOther：有 options 且 allowOther !== false；
   *  无 options 退化 choice 不合成，自由文本走 Textarea 分支） */
  function showOtherTab(q: FormQuestion): boolean {
    return q.type === 'choice' && q.options.length > 0 && q.allowOther !== false
  }

  /** Other 输入框显隐（绑定 Other 选中态——选中即在卡内展开） */
  function showOtherInput(q: FormQuestion): boolean {
    return showOtherTab(q) && isOptionSelected(q, OTHER_VALUE)
  }

  /** Other 输入框组件实例引用（选中展开后自动聚焦） */
  const otherInputComp = ref<{ $el: HTMLInputElement } | null>(null)

  function focusOtherInput(): void {
    void nextTick(() => {
      otherInputComp.value?.$el?.focus()
    })
  }

  return { isOptionSelected, toggleOption, showOtherTab, showOtherInput, otherInputComp }
}
