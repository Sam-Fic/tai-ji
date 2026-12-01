<!--
  聚合块 · 段内单步行（chat-flow-process-aggregate U2）：展开平铺与聚合条共用的工具行。
  形态（任务书硬约束）：工具名 + 参数（超宽 min(420px,52%) 省略；窄屏 11px）+ diff 摘要 + 耗时 +
  失败标记；失败行不染红、不描边、不动画，仅在行尾显示 7px danger 圆点；bash 可解析退出码时
  追加中性 exit N 标签（AX6：失败是段的正式成员，不做可见性剔除）；重试标记不渲染
  （无结构判定源，D4 裁决——demo 数据里的重试标记不进生产口径）。
  详情通道分工（D4）：悬停 → 浮层摘要（本组件内显隐）；点击 / Enter / Space → emit
  open-detail（右侧抽屉由 U4 接线；点击同时收浮层 = 「开抽屉时消失」路径之一）。
  行可聚焦（role=button + tabindex=0）：键盘可达 + 鼠标点击持焦点——抽屉壳在 open 时刻
  读 activeElement 当触发行、关闭归还到它（GL6「焦点归还触发行」前提，ToolRow 文件 chip
  同款可聚焦行形态）。
  行内不展开输出（行内展开已随 D4 退役——输出不再挤占对话流）。
-->
<template>
  <div
    class="agg-tool-row group/aggrow relative -mx-2 flex min-w-0 cursor-pointer select-none items-baseline gap-[8px] rounded-[var(--radius-xs)] px-2 py-0.5 hover:bg-[color:var(--hover-tint)]"
    role="button"
    tabindex="0"
    data-testid="agg-tool-row"
    @mouseenter="showCard"
    @mouseleave="hideCard"
    @click="onRowClick"
    @keydown.enter.stop.prevent="onRowClick"
    @keydown.space.stop.prevent="onRowClick"
  >
    <!-- running 态 loader（呼吸弧 + accent），其余状态静态图标；失败不切 icon、不染红。 -->
    <RunningBlockIcon v-if="isRunning" kind="tool-other" />
    <component :is="headerIcon" v-else :class="[BLOCK_ICON_CLASS, 'self-center']" />
    <span class="shrink-0 text-neutral-mid">{{ tool.toolName }}</span>
    <!-- 参数摘要：超宽 min(420px,52%) 省略（任务书硬约束；完整参数走浮层/抽屉）；
         窄屏 11px = --text-2xs 令牌（chat 语境 11px 基准，D4 采用栏 demo 规格），判定源 =
         视口 ≤420px 断点（D7 双窗降档 max-[420px]: 同款机制——spec §9 表把单步行参数 11px
         与思考窗/聚合窗降档绑同一断点，桌面窗口缩到 390px 时 V6 走查同样生效） -->
    <span
      v-if="paramText"
      class="min-w-0 max-w-[min(420px,52%)] truncate font-mono text-neutral-dim max-[420px]:text-[length:var(--text-2xs)]"
      data-testid="agg-tool-param"
    >{{ paramText }}</span>
    <!-- diff 摘要（edit 工具增删行数，core diffStat 口径；write/历史会话缺省不渲染） -->
    <span
      v-if="tool.diffStat"
      class="shrink-0 font-mono text-[length:var(--text-2xs)] tabular-nums text-neutral-dim"
      data-testid="agg-tool-diffstat"
    >+{{ tool.diffStat.additions }} −{{ tool.diffStat.deletions }}</span>
    <!-- 失败只作低显著度扫读锚点：7px danger 圆点；bash 有确定退出码时追加中性 exit N。 -->
    <span v-if="isFailed || duration" class="ml-auto flex shrink-0 items-center gap-[6px]">
      <span v-if="isFailed" class="inline-flex items-center gap-[6px]" data-testid="agg-tool-failed">
        <span class="size-[7px] rounded-full bg-danger" aria-hidden="true" />
        <span v-if="exitCode !== null" class="rounded-[var(--radius-xs)] bg-bg-elevated px-1.5 py-px font-mono text-[length:var(--text-2xs)] leading-none text-neutral-mid" data-testid="agg-tool-exit">exit {{ exitCode }}</span>
        <span class="sr-only">{{ t('panel.message.aggRowFailed') }}</span>
      </span>
      <span
        v-if="duration"
        class="font-mono text-[length:var(--text-2xs)] tabular-nums text-neutral-dim"
        data-testid="agg-tool-duration"
      >{{ duration }}</span>
    </span>
    <!-- 悬停浮层：v-if 挂载（happy-dom 可断言存在性）；显隐归本组件（滚动/缩放/Esc 全局监听） -->
    <AggregateHoverCard v-if="cardVisible" :tool="tool" />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { ToolCall } from '@taiji/shared'
import RunningBlockIcon from '../RunningBlockIcon.vue'
import AggregateHoverCard from './AggregateHoverCard.vue'
import { BLOCK_ICON_CLASS, BLOCK_ICON_LUCIDE, getBlockIcon } from '../block-icon'
import { formatDuration } from '../format-utils'
import { toolArgFieldText } from './tool-arg-summary'

const props = defineProps<{
  /** 工具调用（段成员 FlatBlock.block.ref 的 ToolCall 形态；agentgraph 同构） */
  tool: ToolCall
}>()

const emit = defineEmits<{
  /** 单步行点击 → 右侧抽屉触发（抽屉壳与焦点管理在 U4 接线，本单元只发事件） */
  (e: 'open-detail', tool: ToolCall): void
}>()

const { t } = useI18n()

const isRunning = computed(() => props.tool.status === 'running')
const isFailed = computed(() => props.tool.status === 'error')

/** 静态图标（running 收窄回退 tool-other 字形——实际渲染走模板 RunningBlockIcon 分支，
 *  ToolRow headerBlockIcon 同款收窄形态） */
const headerIcon = computed(() => {
  const kind = getBlockIcon(props.tool.toolName, props.tool.status, false, false)
  return kind === 'running' ? BLOCK_ICON_LUCIDE['tool-other'] : BLOCK_ICON_LUCIDE[kind]
})

const duration = computed(() => {
  const { startTime, endTime } = props.tool
  if (typeof startTime !== 'number' || typeof endTime !== 'number') return ''
  return formatDuration(Math.max(0, endTime - startTime))
})

/** bash 退出码：优先结构化 details，其次只接受 error 文本的纯 exit N 形态，避免从任意输出误判。 */
const exitCode = computed<number | null>(() => {
  if (props.tool.toolName !== 'bash') return null
  const structured = props.tool.details?.exitCode
  if (typeof structured === 'number' && Number.isFinite(structured)) return structured
  const match = /^exit(?:\s+code)?\s+(-?\d+)$/i.exec(props.tool.error?.trim() ?? '')
  return match ? Number(match[1]) : null
})

/**
 * 参数摘要（字段序单源 tool-arg-summary；展示级提取，非成员资格判定）。样式与提取分离：
 * 超宽省略宽度是模板层约束（min(420px,52%)），提取只产出文本；未覆盖形态回退空串
 * （窄行不进长 JSON——回退两档义务见 tool-arg-summary.ts 头注释）。
 */
const paramText = computed(() => toolArgFieldText(props.tool.input) ?? '')

/* ── 悬停浮层显隐：滚动 / 缩放 / Esc / 行点击时消失（任务书硬约束）。
      监听器随浮层在场挂载、离场移除（常驻空监听 = 无谓的全局开销）；
      scroll 用 capture 捕获对话流内部容器的滚动（window 级 scroll 事件不冒泡）。 ── */
const cardVisible = ref(false)

function showCard(): void {
  cardVisible.value = true
  window.addEventListener('scroll', hideCard, true)
  window.addEventListener('resize', hideCard)
  window.addEventListener('keydown', onKeydown)
}

function hideCard(): void {
  if (!cardVisible.value) return
  cardVisible.value = false
  window.removeEventListener('scroll', hideCard, true)
  window.removeEventListener('resize', hideCard)
  window.removeEventListener('keydown', onKeydown)
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') hideCard()
}

function onRowClick(): void {
  hideCard()
  emit('open-detail', props.tool)
}

onBeforeUnmount(() => {
  window.removeEventListener('scroll', hideCard, true)
  window.removeEventListener('resize', hideCard)
  window.removeEventListener('keydown', onKeydown)
})
</script>
