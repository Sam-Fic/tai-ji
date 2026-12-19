<script setup lang="ts">
/**
 * PaneHead —— 面板头行统一原语（overlay-drawer 方案 C，spec §4.1-4）。
 *
 * 规格：高 44px（--panel-head-h，与 overlay L1 栏 / 实例页页头同档）、左右 --panel-pad
 * （16px）、底 hairline；标题 13px/600、meta 12px mono dim。
 *
 * 九种头行统一承载（消费方）：抽屉面板 phead（BackgroundTaskDetailPanel）/ 画布详情头
 * （CanvasPane）/ 文件预览头（DetailPane）/ 命令文档头（CommandDocPanel）/ 计划 meta
 * （PlanDocsPanel）/ FrontmatterBlock 头 / GitPanel 补头 / 浮层壳标题栏（BrowserOverlay
 * 与插件浮层壳 OverlayShell）。
 *
 * 结构：[leading 槽] [title] [默认槽（头行中部内容：徽标/路径/chip）] [flex-1] [meta] [actions 槽]。
 * 纯展示：零状态、零 i18n 依赖（文案由消费方传入，双壳通用）； DrawerPanel（@taiji/ui）与
 * renderer 共同消费，故落 ui 包（renderer → ui 单向依赖）。
 */
withDefaults(
  defineProps<{
    /** 头行标题（13px/600；长名截断，title 由消费方经插槽自带时可空） */
    title?: string
    /** 头行 meta（12px mono dim，右簇前） */
    meta?: string
    /** 根元素 testid 覆盖（缺省 pane-head；消费方登记锚点 testid 经此透传，如 detail-head） */
    testId?: string
    /** 根元素语义（缺省 div；浮层壳标题栏用 header 保 landmark 语义） */
    as?: 'div' | 'header'
  }>(),
  { title: undefined, meta: undefined, testId: undefined, as: 'div' },
)
</script>

<template>
  <component
    :is="as"
    :data-testid="testId ?? 'pane-head'"
    class="flex h-[var(--panel-head-h)] shrink-0 items-center gap-2 border-b border-hairline px-[var(--panel-pad)]"
  >
    <slot name="leading" />
    <span v-if="title" class="min-w-0 truncate text-[length:var(--text-sm)] font-semibold text-neutral-fg">{{ title }}</span>
    <slot />
    <span class="min-w-0 flex-1" />
    <span v-if="meta" class="shrink-0 font-mono text-[length:var(--text-xs)] text-neutral-mid">{{ meta }}</span>
    <slot name="actions" />
  </component>
</template>
