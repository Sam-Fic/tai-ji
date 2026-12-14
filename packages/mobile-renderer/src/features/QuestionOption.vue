<script setup lang="ts">
// QuestionOption —— mobile form 选项卡（FormRequestSection 一题一屏 stepper 的选项卡片）。
//
// 呈现按 mobile-redesign-demo §1 方案侧：默认透明底 + hairline 边框 + hover tint；
// 选中 accent-soft 底 + accent 描边（--sel-edge 选中态描边 token）。label
// （16px --m-text-body）一行、description（13px --m-text-sub）排 label 下方
// （C0 塔陷修复形态：说明不参与横向分配）。指示器：单选 = 实心圆 + inset 内环
// （桌面 ChoiceQuestion 同款 shadow-inset 形态，环色 --bg-elevated = Sheet 底）；
// 多选 = 方形 + 选中勾。
//
// 键盘：Enter / Space 切换（IME 组合输入中的 Enter/Space 是候选词确认/选词操作，
// isComposing 时不拦截——与桌面 FormOverlay:181-190 守护同源）。默认 slot = 卡内
// 扩展区（Other 卡选中后在其内部展开输入框；父组件经 col-span-2 占满第二行）。
// testid / role / aria-checked 经 attrs 透传到根卡片（父组件按题型下发）。
import { Check } from '@lucide/vue'

const props = defineProps<{
  /** 多选形态（方形指示器 + 选中勾 + role=checkbox）；缺省单选（圆 + inset 内环 + role=radio） */
  multi?: boolean
  /** 选项主文案 */
  label: string
  /** 选项说明（缺省不渲染；排 label 下方 13px neutral-mid） */
  description?: string
  /** 选中态 */
  selected: boolean
}>()

const emit = defineEmits<{
  /** 点选 / Enter / Space 触发切换（IME 守护在组件内统一处理） */
  toggle: []
}>()

/** IME 组合输入中的 Enter/Space 不触发切换（交给输入法确认候选词） */
function onToggleKey(e: KeyboardEvent): void {
  if (e.isComposing) return
  emit('toggle')
}
</script>

<template>
  <div
    :role="props.multi ? 'checkbox' : 'radio'"
    :aria-checked="props.selected"
    :tabindex="0"
    class="grid min-h-14 cursor-pointer grid-cols-[auto_1fr] items-start gap-x-3 rounded-card border px-3.5 py-3 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-accent"
    :class="props.selected ? 'border-[color:var(--sel-edge)] bg-accent-soft' : 'hover:bg-surface-hover'"
    @click="emit('toggle')"
    @keydown.enter.prevent="onToggleKey"
    @keydown.space.prevent="onToggleKey"
  >
    <!-- 指示器：单选 = 实心圆 + inset 内环（shadow-inset，桌面 ChoiceQuestion 同款）；
         多选 = 方形 + 选中勾 -->
    <span
      class="mt-0.5 grid size-5 shrink-0 place-items-center border-2 transition-colors"
      :class="[
        props.multi ? 'rounded-sm' : 'rounded-full',
        props.selected
          ? props.multi
            ? 'border-accent bg-accent'
            : 'border-accent bg-accent shadow-[inset_0_0_0_2px_var(--bg-elevated)]'
          : 'border-border-strong',
      ]"
    >
      <Check v-if="props.multi && props.selected" class="size-3.5 text-accent-fg" :stroke-width="3" aria-hidden="true" />
    </span>

    <!-- 文本列：label 一行 + 说明排下方（C0 修复形态，说明不参与横向分配） -->
    <span class="flex min-w-0 flex-col gap-0.5">
      <span class="text-[length:var(--m-text-body)] leading-[var(--m-leading-tight)] text-neutral-fg">{{ props.label }}</span>
      <span v-if="props.description" class="text-[length:var(--m-text-sub)] leading-[1.5] text-neutral-mid">{{ props.description }}</span>
    </span>

    <!-- 卡内扩展区（Other 卡选中后的输入框；父组件内容 col-span-2 起第二行） -->
    <slot />
  </div>
</template>
