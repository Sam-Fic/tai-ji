<!--
  过程卡 · 卡头（chat-flow-v2）：一行 24px。左侧开关 = 层叠图标 +「过程」+ 计数 + 失败标记
  + 展开箭头；右侧插槽（由 AggregateTape 提供）放进行中的活动 chip 与滚动提示。
  行首图标恒为层叠字形：进行中的动态信号在右侧活动 chip，不在行首（原型同款）。
  计数口径：步数按段内工具类成员累计（思考不计步），思考数取 core counts.thinkingCount；
  失败计数取 core counts.failedCount（与失败行同一口径）。
  卡头不显示段总耗时——卡内唯一的实时计时在活动 chip。
  展开/收起态由容器持有（D6 组件本地 ref），本组件纯受控：真实 button + aria-expanded 同步。
-->
<template>
  <!-- 根行高：desktop 固定 --proc-tape-row-h（现状字节不变）；mobile 密度 44px 热区
       （原型 .process-head min-height 44px，spec §13.3 触控最小，Wave-D 行高回归） -->
  <div class="relative" :class="isMobile ? 'h-auto min-h-[44px]' : 'h-[length:var(--proc-tape-row-h)]'">
    <!-- Button 整串三元：desktop 分支与原静态串逐字相同（快照字节红线）；mobile 把固定
         行高换 44px 热区 min-height -->
    <Button
      variant="ghost"
      :class="headBtnClass"
      :aria-expanded="expanded"
      data-testid="agg-summary-row"
      @click="emit('toggle')"
    >
      <Layers class="size-[15px] shrink-0 text-neutral-ico [stroke-width:1.6]" aria-hidden="true" />
      <!-- 聚合头主词：desktop「过程」单源不动；mobile 档 spec §9.2.3 / 原型 .process-head
           「本轮过程」另立键（aggProcessLabelMobile）——桌面 DOM 字节不变红线 -->
      <span class="shrink-0">{{ isMobile ? t('panel.message.aggProcessLabelMobile') : t('panel.message.aggProcessLabel') }}</span>
      <span
        v-if="countText"
        class="min-w-0 shrink truncate text-neutral-mid [font-weight:var(--fw-text)]"
        data-testid="agg-summary-count"
      >{{ countText }}</span>
      <!-- 失败标记（含 M 次失败）：计数即存在信号，无失败不渲染 -->
      <span
        v-if="segment.counts.failedCount > 0"
        class="shrink-0 rounded-[var(--radius-xs)] bg-danger-soft px-1.5 py-px text-[length:var(--text-2xs)] [font-weight:var(--fw-mid)] text-danger"
        data-testid="agg-summary-failed"
      >{{ t('panel.message.traceFailed', { count: segment.counts.failedCount }) }}</span>
      <!-- 重试恢复标记（含 N 次重试，auto-retry-aggregate 方案 A）：中性淡色小徽标，非 danger——
           被省略的重试尝试是已恢复的历史事实，不是失败终态 -->
      <span
        v-if="segment.counts.retryCount > 0"
        class="shrink-0 rounded-[var(--radius-xs)] bg-[color:var(--hover-tint)] px-1.5 py-px text-[length:var(--text-2xs)] [font-weight:var(--fw-mid)] text-neutral-dim"
        data-testid="agg-summary-retry"
      >{{ t('panel.message.aggRetryBadge', { count: segment.counts.retryCount }) }}</span>
      <!-- 重试中（live 段且 session 自动重试进行中）：warn 小胶囊，与 RetryIndicator 的 chip 同色系 -->
      <span
        v-if="retrying"
        class="shrink-0 rounded-[var(--radius-sm)] bg-warn-soft px-1 py-px text-[length:var(--text-2xs)] font-medium leading-[1.4] text-warn"
        data-testid="agg-summary-retrying"
      >{{ t('panel.message.aggRetryOngoing') }}</span>
      <!-- 段总时长（Wave-D mobile 密度）：spec §9.2.3 聚合头「本轮过程 · N 步 · 时长」；
           数据源 = core counts.totalDurationMs（切段单点算好，渲染层零解析）。只落成态
           显示——进行中的实时计时由活动 chip 独占（卡内唯一实时计时约定不变）；desktop
           不渲染（v-if 门控，DOM 字节不变） -->
      <span
        v-if="isMobile && !live && durationText"
        class="ml-auto shrink-0 text-[length:var(--text-cap)] tabular-nums text-neutral-mid"
        data-testid="agg-summary-duration"
      >{{ durationText }}</span>
      <ChevronRight
        class="ml-auto size-[15px] shrink-0 text-neutral-dim transition-[color,transform] duration-[var(--duration-fast)] ease-[var(--ease)]"
        :class="expanded ? 'rotate-90 text-accent' : ''"
        aria-hidden="true"
      />
    </Button>
    <!-- 右侧一组（活动 chip / 滚动提示）：叠在开关之上、停在箭头左侧；容器不拦指针，子元素自行接收 -->
    <div v-if="$slots.right" class="pointer-events-none absolute inset-y-0 right-10 flex items-center gap-0.5">
      <slot name="right" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronRight, Layers } from '@lucide/vue'
import type { ProcessSegment } from '@taiji/core/domain/chat'
import { Button } from '../../../primitives/button'
import { formatDuration } from '../format-utils'
import { useChatDensity } from '../chat-view-deps'

const props = defineProps<{
  /** 段数据（counts 与 members 是计数唯一数据源，core 单源口径） */
  segment: ProcessSegment
  /** 展开/收起态（容器本地 ref 透传，aria-expanded 同步） */
  expanded: boolean
  /** 段进行中（isLive 透传）：卡头形态不随它变化，保留给需要区分的调用方 */
  live?: boolean
  /** [auto-retry-aggregate] session 自动重试中（AggregateTape 透传）：warn「重试中」胶囊数据源 */
  retrying?: boolean
}>()

const emit = defineEmits<{
  (e: 'toggle'): void
}>()

const { t } = useI18n()

/**
 * 密度门控（mobile-ui-next Wave-D，G17）：聚合头三处分流——44px 热区行高、主词
 * 「本轮过程」（aggProcessLabelMobile）、mobile countText 只拼步数（spec §9.2.3 聚合头
 * 文案「本轮过程 · N 步 · 时长」无思考分句）+ 落成态段总时长。desktop 分支类串/文案/
 * DOM 全部与既有形态逐字一致。
 */
const isMobile = useChatDensity() === 'mobile'

/** desktop 按钮类串：与原静态 class 逐字相同（快照字节红线）；mobile 固定行高 → 44px 热区 */
const headBtnClass = computed(() =>
  isMobile
    ? '-mx-2 min-h-[44px] w-full justify-start gap-2 rounded-[var(--radius-xs)] px-2 text-[length:var(--text-sm)] text-neutral-fg-2 [font-weight:var(--fw-mid)] hover:bg-transparent hover:text-neutral-fg focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-0 focus-visible:outline-[color:var(--focus-ring)]'
    : '-mx-2 h-[length:var(--proc-tape-row-h)] w-full justify-start gap-2 rounded-[var(--radius-xs)] px-2 text-[length:var(--text-sm)] text-neutral-fg-2 [font-weight:var(--fw-mid)] hover:bg-transparent hover:text-neutral-fg focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-0 focus-visible:outline-[color:var(--focus-ring)]',
)

/** 卡头计数：desktop「N 步 · 思考 M」现状；mobile 只「N 步」（步数按段内工具类成员累计，思考不计步） */
const countText = computed(() => {
  const steps = props.segment.members.filter((m) => m.block.kind !== 'thinking').length
  if (isMobile) return steps > 0 ? t('panel.message.runGroupSteps', { count: steps }) : ''
  const thinking = props.segment.counts.thinkingCount
  const parts: string[] = []
  if (steps > 0) parts.push(t('panel.message.runGroupSteps', { count: steps }))
  if (thinking > 0) parts.push(t('panel.message.procThinkCount', { count: thinking }))
  return parts.join(' · ')
})

/** 段总时长文本（core totalDurationMs 单源；零/非数不显示） */
const durationText = computed(() => formatDuration(props.segment.counts.totalDurationMs))
</script>
