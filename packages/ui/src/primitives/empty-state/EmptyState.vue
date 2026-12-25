<script setup lang="ts">
/**
 * EmptyState —— 空态三要素容器（remote-use-mobile-v2 §6.9 / spec §6.7）+ StateBlock 契约
 * （overlay-drawer 方案 C，spec §4.1-6：variant page/compact 两档 + kind empty/error/loading）。
 *
 * 双契约并存（E9/E10：合并既有 empty-state，不另起文件与名字族）：
 * - **移动档（variant 缺省）**：既有规格不变——图标（20px 线性）+ 一句说明 + 一个主行动，
 *   三要素缺一不可——icon/title 必填，主行动经默认插槽由消费方放 Button。
 * - **桌面 StateBlock 档（variant 传入）**：
 *   - `page`：居中，icon 24px opacity-40，标题 13px，说明 12px，动作 secondary sm；
 *   - `compact`：面板内区块，icon 20px，标题 12px，说明 11px，p-4；
 *   - kind：`error` 时图标 danger 60%、标题 neutral-fg（其余档标题 neutral-mid），
 *     `loading` 同 empty 配色（旋转动画由消费方经 iconClass/icon 传入）。
 *   - 根元素带 `data-state-block="<variant>"` 标记（跨容器 StateBlock 消费寻址锚）。
 * 禁止纯「暂无数据」式空态（DESIGN.md §5.13 同律）。
 */
import { computed } from 'vue'
import type { Component } from 'vue'

const props = withDefaults(
  defineProps<{
    /** 空态图标（@lucide/vue 组件；移动档 20px 渲染，桌面 page 档 24px / compact 档 20px） */
    icon: Component
    /** 一句说明（主文案） */
    title: string
    /** 补充说明（可选次行） */
    description?: string
    /** StateBlock 档位（缺省 = 移动档既有形态；传入即桌面契约） */
    variant?: 'page' | 'compact'
    /** 状态种类（error 换 danger 图标 + fg 标题；缺省 empty） */
    kind?: 'empty' | 'error' | 'loading'
    /** 图标覆盖类（如 loading 旋转 animate-spin；缺省按 kind 派生） */
    iconClass?: string
    /** 根元素 testid 覆盖（消费方登记锚点经此透传，如 workflow-list-empty） */
    testId?: string
  }>(),
  { description: undefined, variant: undefined, kind: 'empty', iconClass: undefined, testId: undefined },
)

const isDesktop = computed(() => props.variant !== undefined)

// 类名全字面（Tailwind JIT 只认源码完整字面类名，动态拼接不生成规则）
const ICON_SIZE: Record<'page' | 'compact', string> = { page: 'size-6', compact: 'size-5' }
const TITLE: Record<'page' | 'compact', Record<'error' | 'other', string>> = {
  page: { error: 'text-[length:var(--text-sm)] text-neutral-fg', other: 'text-[length:var(--text-sm)] text-neutral-mid' },
  compact: { error: 'text-[length:var(--text-xs)] text-neutral-fg', other: 'text-[length:var(--text-xs)] text-neutral-mid' },
}
const DESCRIPTION: Record<'page' | 'compact', string> = {
  page: 'text-[length:var(--text-xs)] text-neutral-dim',
  compact: 'text-[length:var(--text-2xs)] text-neutral-dim',
}

const iconSizeClass = computed(() => (props.variant === undefined ? '' : ICON_SIZE[props.variant]))

const iconColorClass = computed(() => {
  if (props.iconClass !== undefined) return props.iconClass
  return props.kind === 'error' ? 'text-danger opacity-60' : 'text-neutral-dim opacity-40'
})

const titleClass = computed(() => {
  if (!isDesktop.value || props.variant === undefined) {
    return 'font-semibold text-[length:var(--m-text-callout)] leading-[var(--m-leading-ui)] text-neutral-fg'
  }
  return TITLE[props.variant][props.kind === 'error' ? 'error' : 'other']
})

const descriptionClass = computed(() => {
  if (!isDesktop.value || props.variant === undefined) {
    return 'text-pretty text-[length:var(--m-text-sub)] leading-[var(--m-leading-ui)] text-neutral-mid'
  }
  return DESCRIPTION[props.variant]
})
</script>

<template>
  <div
    :data-testid="testId ?? 'empty-state'"
    :data-state-block="variant"
    class="flex flex-col items-center justify-center text-center"
    :class="isDesktop ? (variant === 'compact' ? 'gap-2 p-4' : 'flex-1 gap-2 p-6') : 'gap-3 px-8 py-14'"
  >
    <!-- 移动档保留圆形底容器（既有形态）；桌面档图标裸置（StateBlock 语言） -->
    <span
      v-if="!isDesktop"
      class="flex size-12 items-center justify-center rounded-full bg-surface text-neutral-mid"
      aria-hidden="true"
    >
      <component :is="icon" class="size-5" :stroke-width="1.7" />
    </span>
    <component
      v-else
      :is="icon"
      class="shrink-0"
      :class="[iconSizeClass, iconColorClass]"
      :stroke-width="1.6"
      aria-hidden="true"
    />
    <div class="flex flex-col gap-1">
      <p :class="titleClass" data-testid="empty-state-title">{{ title }}</p>
      <p v-if="description" :class="descriptionClass" data-testid="empty-state-description">{{ description }}</p>
    </div>
    <div v-if="$slots.default" class="pt-1" data-testid="empty-state-action">
      <slot />
    </div>
  </div>
</template>
