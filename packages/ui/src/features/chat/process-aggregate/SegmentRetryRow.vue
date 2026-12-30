<!--
  过程卡 · 自动重试行（auto-retry-aggregate 方案 A）：一行 24px，一条被 pi 恢复机制省略的
  中间失败 attempt 一行。形态对齐 SegmentToolRow（图标 + 主体 + 行尾）：
  - 行首 RefreshCw（中性 dim；session 重试进行中且本行属于进行中的恢复链时 warn 色）
  - 「自动重试」短语（neutral-mid）+ 错误简述（mono xs，首行前 60 字符——行内摘要是展示
    压缩不是数据丢弃，完整原文走悬停浮层）
  - 行尾 mono 状态字「已恢复」（neutral-dim）
  - 悬停浮层（Teleport 固定定位，同 SegmentToolRow 模式——行在限高滚动窗口内，行内浮层
    会被窗口裁切）展示完整 error 原文；title 同步承载无指针环境（触屏）的降级提示。
  本行不可点击（无详情抽屉语义——详情 = 完整 error 原文，浮层已承载）。
-->
<template>
  <div
    ref="rowRef"
    class="agg-retry-row relative -mx-2 flex h-[length:var(--proc-tape-row-h)] min-w-0 select-none items-center gap-2 rounded-[var(--radius-xs)] px-2 text-[length:var(--text-sm)] hover:bg-[color:var(--hover-tint)]"
    data-testid="agg-retry-row"
    @mouseenter="showCard"
    @mouseleave="hideCard"
  >
    <RefreshCw
      class="size-3.5 shrink-0"
      :class="retrying ? 'text-warn' : 'text-neutral-dim'"
      aria-hidden="true"
    />
    <span class="shrink-0 text-neutral-mid" data-testid="agg-retry-label">{{ t('panel.message.aggRetryRowLabel') }}</span>
    <span
      v-if="errorSummary"
      class="min-w-0 flex-1 truncate font-mono text-[length:var(--text-xs)] text-neutral-fg-2"
      data-testid="agg-retry-error"
    >{{ errorSummary }}</span>
    <span v-else class="flex-1" />
    <span
      class="ml-auto shrink-0 font-mono text-[length:var(--text-xs)] text-neutral-dim"
      data-testid="agg-retry-status"
    >{{ t('panel.message.aggRetryRowRecovered') }}</span>
    <!-- 悬停浮层：完整 error 原文（传送到 body 固定定位，同 SegmentToolRow 的窗口裁切规避） -->
    <Teleport to="body">
      <div
        v-if="cardVisible"
        class="fixed z-50 max-w-md rounded-[var(--radius)] border border-[var(--border)] bg-bg-elevated px-3 py-2 shadow-md"
        :style="cardStyle"
        data-testid="agg-retry-detail"
      >
        <p class="mb-1 text-[length:var(--text-2xs)] text-neutral-dim">{{ t('panel.message.aggRetryDetailTitle') }}</p>
        <p class="max-h-40 overflow-y-auto break-words font-mono text-[length:var(--text-xs)] leading-relaxed text-neutral-fg-2">{{ errorText }}</p>
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { RefreshCw } from '@lucide/vue'
import type { Message } from '@taiji/shared'
import { retryErrorSummary } from '../format-utils'

const props = defineProps<{
  /** 宿主消息（OrderedBlock retry 块的 ref；error 原文在 message.error） */
  message: Message
  /** session 自动重试进行中（warn 图标信号；缺省 false = 恢复完成的中性形态） */
  retrying?: boolean
}>()

const { t } = useI18n()

/** 悬停浮层与行的间距（px）：行底到浮层顶的视觉间隙。 */
const CARD_GAP_PX = 4

const errorText = computed(() => props.message.error ?? '')
const errorSummary = computed(() => retryErrorSummary(props.message.error))

/* ── 悬停浮层显隐：滚动 / 缩放 / Esc 时消失（SegmentToolRow 同模式），随行卸载清理 ── */
const rowRef = ref<HTMLElement | null>(null)
const cardVisible = ref(false)
const cardTop = ref(0)
const cardLeft = ref(0)
const cardStyle = computed(() => ({ top: `${cardTop.value}px`, left: `${cardLeft.value}px` }))

function showCard(): void {
  const rect = rowRef.value?.getBoundingClientRect()
  if (!rect) return
  cardTop.value = rect.bottom + CARD_GAP_PX
  cardLeft.value = rect.left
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

onBeforeUnmount(() => {
  window.removeEventListener('scroll', hideCard, true)
  window.removeEventListener('resize', hideCard)
  window.removeEventListener('keydown', onKeydown)
})
</script>
