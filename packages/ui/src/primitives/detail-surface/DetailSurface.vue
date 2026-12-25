<script setup lang="ts">
/**
 * DetailSurface —— overlay 右侧详情与抽屉内容共享布局原语（方案 C 独有增量，spec §4.2/§4.4
 * 阶段 3；简化形态：纯布局容器，不改 tab 导航模型与 core overlay/drawer 状态）。
 *
 * 规格：bg-surface 体 + 左 hairline（与 AgentPane 同一 surface 语言）+ data-surface="detail"
 * 标记（跨容器同标记寻址）+ 头槽（PaneHead / InspectorHead 挂点）+ 体滚动区（可选
 * --panel-pad 内边距）。零状态、零数据感知——头与体全部由消费方注入。
 */
import { computed } from 'vue'

const props = withDefaults(
  defineProps<{
    /** 体滚动区是否消费 --panel-pad 内边距（缺省 false——头行/体贴边布局的面板自管内边距） */
    padded?: boolean
    /** 根元素语义（aside = 独立 landmark；div = 挂进已有布局避免双层 landmark） */
    as?: 'aside' | 'div'
    /** 左 hairline 开关（折叠态（w-0）消费方关边——零宽时边不参与布局） */
    bordered?: boolean
    testId?: string
  }>(),
  { padded: false, as: 'aside', bordered: true, testId: undefined },
)

const tag = computed(() => props.as)
</script>

<template>
  <component
    :is="tag"
    class="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-surface [border-left-color:var(--hairline)]"
    :class="bordered ? 'border-l border-hairline' : ''"
    data-surface="detail"
    :data-testid="testId ?? 'detail-surface'"
  >
    <slot name="head" />
    <div
      class="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto"
      :class="padded ? 'p-[var(--panel-pad)]' : ''"
      data-testid="detail-surface-body"
    >
      <slot />
    </div>
  </component>
</template>
