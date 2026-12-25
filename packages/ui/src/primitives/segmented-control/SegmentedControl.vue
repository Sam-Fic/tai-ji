<script setup lang="ts">
/**
 * SegmentedControl —— 段控（二/三/四选一），双档位：
 * - **移动档（size 缺省 / 'mobile'）**：remote-use-mobile-v2 §6.9 / spec §6.6——
 *   --surface-2 轨道，选中 --bg-elevated + --neutral-fg + shadow-1（「tab 型」选中态，
 *   sidebar SegmentedTab 范式，DESIGN.md §5.3 登记例外）；每段 ≥44px 触控（--m-tap）。
 * - **桌面紧凑档（size='compact'）**：overlay-drawer 方案 C spec §4.1-3——内容内二级段
 *   统一载体（RunDetailContainer / CanvasDetailPanel）：track `bg-bg-input` + `p-[2px]` +
 *   圆角 6px；项 h-7（24.5px）/ 圆角 6px / 13px；选中按 §5.3.1 tab 型基准 =
 *   `bg-surface-hover` + `text-neutral-fg`（旧 bg-elevated 浮起形态不进桌面档）。
 *
 * 段元素 = @taiji/ui Button（variant=ghost 基座）：项目规范禁原生 button；Button 的
 * cva 基类（inline-flex/rounded-md/text-sm/transition）经 tailwind-merge 与段级类
 * 合并，字号/高度等冲突档由本组件类（后写）胜出。
 *
 * a11y：role="tablist" + aria-selected + roving tabindex（选中段 0，无选中落首段）；
 * 桌面档补方向键/Home/End 循环且焦点跟随（对齐浮层 tab 契约，F30 同骨架）。
 * optionAttrs 回调透传逐项属性（testid / id / aria-controls——run-detail-tab-*、
 * canvas-detail-tab-* 登记锚点经此保留）。
 */
import { computed, nextTick, ref } from 'vue'
import { cn } from '../../lib/utils'
import { Button } from '../button'

export interface SegmentedOption {
  value: string
  label: string
}

const props = withDefaults(
  defineProps<{
    modelValue: string
    options: SegmentedOption[]
    /** tablist 的读屏名称（aria-label，必填——段控没有可见标题时读屏唯一锚点） */
    label: string
    /**
     * 档位：mobile（缺省，44px 触控档）/ md（overlay L1 段控档：track p-[3px] 圆角 6px、
     * 项 32px 圆角 7px 13px）/ compact（内容二级段紧凑档：track p-[2px]、项 h-7）。
     * md/compact 均为桌面档（选中态 = §5.3.1 tab 型基准 surface-hover + neutral-fg）。
     */
    size?: 'mobile' | 'md' | 'compact'
    /** 逐项属性回调（testid / id / aria-controls 透传） */
    optionAttrs?: (option: SegmentedOption, index: number) => Record<string, string | undefined>
    /** 根元素 testid 覆盖（消费方登记锚点经此透传，如 canvas-detail-tabs） */
    testId?: string
  }>(),
  { size: 'mobile', optionAttrs: undefined, testId: undefined },
)

const emit = defineEmits<{ (e: 'update:modelValue', value: string): void }>()

/**
 * roving tabindex 锚点段下标：选中段；无选中（非段值形态 modelValue 为空串、四段全不
 * 点亮）落首段——全 -1 会把段控整体键盘锁死（tab 进不去），首段 0 保 tablist 可达。
 */
const anchorIndex = computed(() => {
  const i = props.options.findIndex((o) => o.value === props.modelValue)
  return i >= 0 ? i : 0
})

const isCompact = computed(() => props.size === 'compact')
const isDesktop = computed(() => props.size !== 'mobile')

// ── 桌面档键盘导航（方向键循环 + Home/End，焦点跟随激活位）────────────────────
const rootRef = ref<HTMLElement | null>(null)

function optionElements(): HTMLElement[] {
  const root = rootRef.value
  if (root === null) return []
  return Array.from(root.querySelectorAll<HTMLElement>('[role="tab"]'))
}

function onKeydown(event: KeyboardEvent): void {
  if (!isDesktop.value) return
  const count = props.options.length
  if (count === 0) return
  const current = anchorIndex.value
  let next: number | null = null
  if (event.key === 'ArrowRight') next = (current + 1) % count
  else if (event.key === 'ArrowLeft') next = (current - 1 + count) % count
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = count - 1
  if (next === null) return
  event.preventDefault()
  const target = props.options[next]
  if (target === undefined) return
  emit('update:modelValue', target.value)
  void nextTick(() => {
    optionElements()[next]?.focus()
  })
}
</script>

<template>
  <div
    ref="rootRef"
    class="flex"
    :class="
      props.size === 'md'
        ? 'inline-flex flex-none items-center gap-[3px] rounded-sm bg-bg-input p-[3px]'
        : isCompact
          ? 'inline-flex items-center gap-0.5 rounded-sm bg-bg-input p-[2px]'
          : 'rounded-lg bg-surface-2 p-1'
    "
    role="tablist"
    :aria-label="label"
    :data-testid="testId ?? (props.size === 'md' ? 'segmented-control-md' : isCompact ? 'segmented-control-compact' : 'segmented-control')"
    @keydown="onKeydown"
  >
    <Button
      v-for="(option, index) in options"
      :key="option.value"
      variant="ghost"
      role="tab"
      :aria-selected="option.value === modelValue"
      :tabindex="index === anchorIndex ? 0 : -1"
      :class="
        cn(
          props.size === 'md'
            ? 'h-[32px] flex-none gap-[7px] rounded-[7px] px-4 text-[length:var(--text-sm)] font-medium'
            : isCompact
              ? 'h-7 gap-1 rounded-sm px-2.5 text-[length:var(--text-sm)]'
              : 'min-h-[var(--m-tap)] flex-1 text-[length:var(--m-text-sub)]',
          option.value === modelValue
            ? isDesktop
              ? 'bg-surface-hover font-semibold text-neutral-fg hover:bg-surface-hover'
              : 'bg-bg-elevated font-medium text-neutral-fg shadow-1'
            : isDesktop
              ? 'text-neutral-dim hover:bg-transparent hover:text-neutral-fg'
              : 'text-neutral-mid active:text-neutral-fg',
        )
      "
      :data-testid="`segmented-option-${option.value}`"
      v-bind="optionAttrs ? optionAttrs(option, index) : {}"
      @click="emit('update:modelValue', option.value)"
    >
      <!-- option 槽：桌面段缺省渲 label；overlay L1 等需图标+文案形态经此注入（不破 label 语义） -->
      <slot name="option" :option="option" :index="index">{{ option.label }}</slot>
    </Button>
  </div>
</template>
