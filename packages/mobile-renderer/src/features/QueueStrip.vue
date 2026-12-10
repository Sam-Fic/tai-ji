<script setup lang="ts">
// QueueStrip v3 —— 队列摘要条（G7，spec §9.2.4/§10.14 两层形态第一层）。
// 文案 = `排队 N 条 · 最后一条 <timing> · <state>`；点击打开 queue Sheet；摘要条本身不提供
// 取消/编辑/重试（动作在 Sheet 内——spec §10.14「摘要条不提供行内取消，避免与 Sheet 动作重复」）。
// ask 折叠：有 ask（待回答条在场）时折叠为一行摘要（保留条数，隐藏 lane/state 尾段——
// 不与待回答条争高，spec §9.2.4）。
// 条目派生 = core deliveryQueueEntries 谓词单源（禁壳内重写 lane 判定）；动作编排迁 QueueSheet。
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { deliveryQueueEntries, getDeliveryProjectionRef } from '@taiji/core'
import type { DeliveryFrameEntry } from '@taiji/core'
import { overlayPendingOf } from '../shell/sessions-runtime'
import { openSheet } from '../shell/sheet-manager'

const props = defineProps<{ sessionId: string }>()

const { t } = useI18n()

const projection = getDeliveryProjectionRef()
const rows = computed<DeliveryFrameEntry[]>(() =>
  deliveryQueueEntries(projection.value.get(props.sessionId) ?? []),
)

const lastRow = computed(() => rows.value[rows.value.length - 1] ?? null)

/** ask 折叠（spec §9.2.4：有 ask 时摘要折叠一行保留条数——hasBlockingOverlay 覆盖 form/
 *  planReview/dialog 任一在场；与待回答条同源判定，无双源分叉） */
const askCollapsed = computed(() => overlayPendingOf(props.sessionId))

/** 摘要 timing 位同 Sheet：读帧 intent（B1 透传，§10.12 timing 是意图），缺失回退「—」——
 *  lane 是 runtime 派生，禁冒充 timing（§21.1）。文案复用 TimingMenu 同词表。 */
const TIMING_TEXT_KEY: Record<NonNullable<DeliveryFrameEntry['intent']>, string> = {
  'interrupt-at-turn-boundary': 'mobile.composer.timingSteer',
  'after-run': 'mobile.composer.timingFollowUp',
}

function timingOf(entry: DeliveryFrameEntry): string {
  return entry.intent === undefined ? '—' : t(TIMING_TEXT_KEY[entry.intent])
}

const STATE_TEXT_KEY: Record<DeliveryFrameEntry['state'], string> = {
  queued: 'mobile.queueStrip.stateQueued',
  delivering: 'mobile.queueStrip.stateDelivering',
  failed: 'mobile.queueStrip.stateFailed',
  delivered: '',
}
</script>

<template>
  <div
    v-if="rows.length > 0"
    class="flex min-h-[var(--m-tap)] cursor-pointer items-center gap-2 rounded-lg border border-[var(--border)] bg-bg-input px-2 py-1.5 text-xs text-neutral-mid"
    data-testid="mobile-queue-strip"
    role="button"
    tabindex="0"
    :aria-label="t('mobile.queueStrip.openSheet')"
    @click="openSheet('queue', { sessionId })"
    @keydown.enter="openSheet('queue', { sessionId })"
  >
    <span data-testid="mobile-queue-count">{{ t('mobile.queueStrip.summaryCount', { count: rows.length }) }}</span>
    <template v-if="!askCollapsed && lastRow">
      <span>·</span>
      <span data-testid="mobile-queue-last-timing">{{ t('mobile.queueStrip.lastTiming', { timing: timingOf(lastRow) }) }}</span>
      <span>·</span>
      <span :data-testid="`mobile-queue-last-state`">{{ t(STATE_TEXT_KEY[lastRow.state]) }}</span>
    </template>
    <template v-else-if="askCollapsed">
      <span>·</span>
      <span class="text-neutral-fg-3">{{ t('mobile.queueStrip.askCollapsed') }}</span>
    </template>
  </div>
</template>
