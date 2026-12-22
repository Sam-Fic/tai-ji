<!--
  ListPageScaffold —— overlay 列表页标题壳统一原语（方案 C G7/E16，spec §4.1-4/§4.1-12）。

  结构：页面标题（15px/600）+ 说明（13px mid）+ 动作槽 + 默认槽（四态 / 行列表）。
  外框 padding = px --panel-pad / pt-[20px] / pb-[28px]（4px 栅格字面，替代旧 px-4 pt-5 pb-7
  隐性 rem 缩放）；消费方：WorkflowListPage / CanvasListPage / SchedulerPane（外框，
  插件树内部字号登记例外——spec §4.5）。
-->
<script setup lang="ts">
withDefaults(
  defineProps<{
    title: string
    desc?: string
    /** 标题 testid（消费方登记锚点经此透传，如 workflow-list-title） */
    titleTestId?: string
    /** 根元素 testid 覆盖 */
    testId?: string
  }>(),
  { desc: undefined, titleTestId: undefined, testId: undefined },
)
</script>

<template>
  <div
    :data-testid="testId ?? 'list-page'"
    class="flex min-h-0 flex-1 flex-col overflow-y-auto px-[var(--panel-pad)] pb-[28px] pt-[20px]"
  >
    <span class="text-[length:var(--text-md)] font-semibold text-neutral-fg" :data-testid="titleTestId">{{ title }}</span>
    <span v-if="desc" class="mt-1 block text-[length:var(--text-sm)] text-neutral-mid">{{ desc }}</span>
    <slot name="actions" />
    <slot />
  </div>
</template>
