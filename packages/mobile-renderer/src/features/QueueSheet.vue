<script setup lang="ts">
// QueueSheet —— 队列 Sheet（G7，spec §9.2.6/§10.14）：条目行（序号 + preview + lane/timing
// 徽标 + state 徽标）+ 动作（queued：取消/编辑；in-flight：只读；failed：重试）。
// 动作编排自 QueueStrip v2 原样迁移（v2 条内直列 → 两层形态：摘要条 QueueStrip + 本 Sheet）：
// - 严格跟随 session.delivery 快照（core deliveryQueueEntries 谓词单源，壳层零 lane 重算）
// - 取消成功全文回草稿（composerInjection 通道——消费端 Composer/InputOverlay）
// - 行内编辑 = chat-flow-consistency D6 锚定 + peek 预填 + delivery.edit 原位替换
// - failed 重试 = delivery.resync（幂等去重 runtime 单点）
// - 锚定期锁投递时机菜单（spec §10.14「锚定期锁定投递时机菜单」——queueEditAnchorOf 非空
//   经 shell 队列锚定信号广播，TimingMenu disabled）
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { PenLine, RotateCcw, X } from '@lucide/vue'
import { Button, Sheet } from '@taiji/ui'
import { deliveryQueueEntries, getDeliveryProjectionRef } from '@taiji/core'
import { isQueueEditAlive } from '@taiji/core/domain/composer'
import type { DeliveryFrameEntry } from '@taiji/core'
import {
  beginQueueEdit,
  cancelDelivery,
  clearQueueEditFor,
  composerInjectionStore,
  peekDelivery,
  queueEditAnchorOf,
  resyncDelivery,
} from '../shell/app-runtime'

const props = defineProps<{ sessionId: string; open: boolean; /** 测试形态：不经 Sheet 壳直渲染内容面板（happy-dom 无 reka Dialog 挂载时序） */ plain?: boolean }>()

const emit = defineEmits<{ (e: 'close'): void }>()

const { t } = useI18n()

// ── 行派生（core 谓词单源消费，非本地重写）────────────────────────────────

const projection = getDeliveryProjectionRef()
const rows = computed<DeliveryFrameEntry[]>(() =>
  deliveryQueueEntries(projection.value.get(props.sessionId) ?? []),
)

const STATE_TEXT_KEY: Record<DeliveryFrameEntry['state'], string> = {
  queued: 'mobile.queueStrip.stateQueued',
  'in-flight': 'mobile.queueStrip.stateInFlight',
  failed: 'mobile.queueStrip.stateFailed',
  delivered: '',
}

function stateText(state: DeliveryFrameEntry['state']): string {
  return t(STATE_TEXT_KEY[state])
}

/** lane 徽标（runtime 派生只展示——spec §11.4「壳层只展示结果，不重算」） */
const LANE_TEXT_KEY: Record<DeliveryFrameEntry['lane'], string> = {
  direct: 'mobile.queueSheet.laneDirect',
  steer: 'mobile.queueSheet.laneSteer',
  queued: 'mobile.queueSheet.laneQueued',
}

function laneText(lane: DeliveryFrameEntry['lane']): string {
  return t(LANE_TEXT_KEY[lane])
}

/** 序号（内核 FIFO 发送序 = 帧序 1 起） */
function rowNumber(index: number): number {
  return index + 1
}

// ── 取消编排（v2 原样迁移）──────────────────────────────────────────────────

const cancellingId = ref<string | null>(null)
const cancelError = ref('')

async function onCancelEntry(clientUuid: string): Promise<void> {
  if (cancellingId.value !== null) return
  cancellingId.value = clientUuid
  cancelError.value = ''
  let reply: Awaited<ReturnType<typeof cancelDelivery>>
  try {
    reply = await cancelDelivery(props.sessionId, clientUuid)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    cancelError.value = t('mobile.queueStrip.cancelFailed', { msg })
    cancellingId.value = null
    return
  }
  cancellingId.value = null
  if (!reply.cancelled) {
    cancelError.value = reply.reason
      ? t('mobile.queueStrip.cancelUnavailableWithReason', { reason: reply.reason })
      : t('mobile.queueStrip.cancelUnavailable')
    return
  }
  const content = reply.content ?? ''
  if (!content.trim()) {
    cancelError.value = t('mobile.queueStrip.restoreContentMissing')
    return
  }
  requestDraftRestore(content)
}

// ── failed 重试编排（v2 原样迁移）───────────────────────────────────────────

const resyncingId = ref<string | null>(null)
const resyncError = ref('')

async function onRetryEntry(clientUuid: string): Promise<void> {
  if (resyncingId.value !== null) return
  resyncingId.value = clientUuid
  resyncError.value = ''
  try {
    await resyncDelivery(props.sessionId, [clientUuid])
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    resyncError.value = t('mobile.queueStrip.resyncFailed', { msg })
  } finally {
    resyncingId.value = null
  }
}

/** 全文回草稿（composerInjection 通道；槽位累积/跨会话覆盖语义 v2 原样） */
function requestDraftRestore(text: string): void {
  const pending = composerInjectionStore.pendingInjection.value
  const stacked =
    pending && pending.sessionId === props.sessionId && pending.text
      ? `${pending.text}\n\n${text}`
      : text
  composerInjectionStore.requestInjection({
    target: 'current',
    sessionId: props.sessionId,
    text: stacked,
  })
}

// ── 条目编辑（D6 锚定，v2 原样迁移）─────────────────────────────────────────

const editNotice = ref('')
const editingClientUuid = computed(() => queueEditAnchorOf(props.sessionId))

// 条目离场自动解除（Q3 帧驱动）
watch(
  () => {
    const uuid = queueEditAnchorOf(props.sessionId)
    return uuid === null ? null : isQueueEditAlive(rows.value, uuid) ? uuid : null
  },
  (alive) => {
    if (alive === null && queueEditAnchorOf(props.sessionId) !== null) {
      clearQueueEditFor(props.sessionId)
    }
  },
)

/** 编辑：锚定登记 + peek 预填（全文回草稿注入通道）+ 关 Sheet（浮层内编辑发送） */
async function onEditEntry(clientUuid: string): Promise<void> {
  editNotice.value = ''
  const outcome = beginQueueEdit(props.sessionId, clientUuid)
  if (outcome === 'already-editing-same') {
    // 已在编辑同一行：直接回输入浮层（预填文本已在草稿）
    emit('close')
    return
  }
  if (outcome === 'conflict') {
    editNotice.value = t('mobile.queueStrip.editConflict')
    return
  }
  let reply: Awaited<ReturnType<typeof peekDelivery>>
  try {
    reply = await peekDelivery(props.sessionId, clientUuid)
  } catch (e) {
    if (queueEditAnchorOf(props.sessionId) === clientUuid) clearQueueEditFor(props.sessionId)
    const msg = e instanceof Error ? e.message : String(e)
    editNotice.value = t('mobile.queueStrip.editPeekFailed', { msg })
    return
  }
  if (queueEditAnchorOf(props.sessionId) !== clientUuid) return
  if (!reply.found || !reply.content || !reply.content.trim()) {
    clearQueueEditFor(props.sessionId)
    editNotice.value = t('mobile.queueStrip.editGone')
    return
  }
  requestDraftRestore(reply.content)
  emit('close')
}

function onAbandonEdit(): void {
  clearQueueEditFor(props.sessionId)
  editNotice.value = ''
}

</script>

<template>
  <!-- 测试形态：不经 Sheet 壳直渲染（happy-dom 无 reka Dialog 挂载时序；生产走 Sheet 分支） -->
  <div v-if="props.plain" class="flex flex-col gap-1" data-testid="mobile-queue-sheet">
      <!-- 编辑态提示条（D6）：锚定在册渲染，「放弃编辑」解除锚定草稿保留 -->
      <div
        v-if="editingClientUuid"
        class="flex items-center gap-1.5 rounded-md bg-[var(--accent-soft)] px-1.5 py-1 text-xs text-accent"
        data-testid="mobile-queue-edit-banner"
      >
        <PenLine class="size-3 shrink-0" />
        <span class="min-w-0 flex-1">{{ t('mobile.queueStrip.editingBanner') }}</span>
        <span
          role="button"
          tabindex="0"
          class="shrink-0 cursor-pointer underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-accent"
          data-testid="mobile-queue-edit-abandon"
          @click="onAbandonEdit"
          @keydown.enter="onAbandonEdit"
        >{{ t('mobile.queueStrip.editingBannerAbandon') }}</span>
      </div>
      <p v-if="editNotice" class="text-xs text-neutral-fg" role="status" data-testid="mobile-queue-edit-notice">
        {{ editNotice }}
      </p>
      <p v-if="cancelError" class="text-xs text-neutral-fg" role="alert" data-testid="mobile-queue-strip-error">
        {{ cancelError }}
      </p>
      <p v-if="resyncError" class="text-xs text-neutral-fg" role="alert" data-testid="mobile-queue-resync-error">
        {{ resyncError }}
      </p>
      <!-- 条目行：序号 + preview + lane（timing 位展示，runtime 派生只展示）+ state + 动作 -->
      <div
        v-for="(row, i) in rows"
        :key="row.clientUuid"
        class="flex items-center gap-2 border-b border-[var(--border)] py-1.5 last:border-b-0"
        data-testid="mobile-queue-row"
      >
        <span class="w-5 shrink-0 text-right text-xs tabular-nums text-neutral-fg-3" :data-testid="`mobile-queue-row-num-${rowNumber(i)}`">
          {{ rowNumber(i) }}
        </span>
        <span class="min-w-0 flex-1 truncate text-sm text-neutral-fg">{{ row.preview }}</span>
        <span class="shrink-0 rounded-full border border-[var(--border)] px-1.5 py-0.5 text-xs text-neutral-mid" :data-testid="`mobile-queue-lane-${row.lane}`">
          {{ laneText(row.lane) }}
        </span>
        <span class="shrink-0 text-xs text-neutral-mid" :data-testid="`mobile-queue-state-${row.state}`">{{ stateText(row.state) }}</span>
        <!-- 重试（仅 failed） -->
        <div
          v-if="row.state === 'failed'"
          role="button"
          tabindex="0"
          class="flex min-h-[var(--m-tap)] shrink-0 cursor-pointer items-center gap-1 rounded px-2 py-1.5 text-xs text-accent transition-colors outline-none active:text-neutral-fg focus-visible:ring-2 focus-visible:ring-accent"
          data-testid="mobile-queue-retry"
          :aria-label="t('mobile.queueStrip.retry')"
          :aria-disabled="resyncingId !== null"
          @click="onRetryEntry(row.clientUuid)"
          @keydown.enter="onRetryEntry(row.clientUuid)"
        >
          <RotateCcw class="size-3.5" />
          <span>{{ t('mobile.queueStrip.retry') }}</span>
        </div>
        <!-- 编辑（queued/failed 可入口；in-flight 只读不渲染——S2-F18 spec §10.14） -->
        <div
          v-if="row.state !== 'in-flight'"
          role="button"
          tabindex="0"
          class="flex min-h-[var(--m-tap)] min-w-[var(--m-tap)] shrink-0 cursor-pointer items-center justify-center rounded p-1 text-neutral-mid transition-colors outline-none active:text-neutral-fg focus-visible:ring-2 focus-visible:ring-accent"
          data-testid="mobile-queue-edit"
          :aria-label="t('mobile.queueStrip.edit')"
          @click="onEditEntry(row.clientUuid)"
          @keydown.enter="onEditEntry(row.clientUuid)"
        >
          <PenLine class="size-3.5" />
        </div>
        <!-- 取消（仅 queued；in-flight 只读——spec §10.14） -->
        <div
          v-if="row.state === 'queued'"
          role="button"
          tabindex="0"
          class="flex min-h-[var(--m-tap)] min-w-[var(--m-tap)] shrink-0 cursor-pointer items-center justify-center rounded p-1 text-neutral-mid transition-colors outline-none active:text-neutral-fg focus-visible:ring-2 focus-visible:ring-accent"
          data-testid="mobile-queue-cancel"
          :aria-label="t('mobile.queueStrip.cancel')"
          :aria-disabled="cancellingId !== null"
          @click="onCancelEntry(row.clientUuid)"
          @keydown.enter="onCancelEntry(row.clientUuid)"
        >
          <X class="size-3.5" />
        </div>
      </div>
      <!-- 空态（队列为空时 Sheet 打开 = 空态显示；spec §10.14「显示空态后关闭」二选一取空态） -->
      <p v-if="rows.length === 0" class="py-6 text-center text-sm text-neutral-fg-3" data-testid="mobile-queue-empty">
        {{ t('mobile.queueSheet.empty') }}
      </p>
      <div class="mt-2 flex justify-end">
        <Button variant="secondary" size="sm" data-testid="mobile-queue-close" @click="emit('close')">
          {{ t('mobile.queueSheet.close') }}
        </Button>
      </div>
    </div>
  
  <Sheet
    v-else
    :open="open"
    :title="t('mobile.queueSheet.title')"
    @update:open="!$event && emit('close')"
  >
    <div class="flex flex-col gap-1" data-testid="mobile-queue-sheet">
      <div
        v-if="editingClientUuid"
        class="flex items-center gap-1.5 rounded-md bg-[var(--accent-soft)] px-1.5 py-1 text-xs text-accent"
        data-testid="mobile-queue-edit-banner"
      >
        <PenLine class="size-3 shrink-0" />
        <span class="min-w-0 flex-1">{{ t('mobile.queueStrip.editingBanner') }}</span>
        <span
          role="button"
          tabindex="0"
          class="shrink-0 cursor-pointer underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-accent"
          data-testid="mobile-queue-edit-abandon"
          @click="onAbandonEdit"
          @keydown.enter="onAbandonEdit"
        >{{ t('mobile.queueStrip.editingBannerAbandon') }}</span>
      </div>
      <p v-if="editNotice" class="text-xs text-neutral-fg" role="status" data-testid="mobile-queue-edit-notice">
        {{ editNotice }}
      </p>
      <p v-if="cancelError" class="text-xs text-neutral-fg" role="alert" data-testid="mobile-queue-strip-error">
        {{ cancelError }}
      </p>
      <p v-if="resyncError" class="text-xs text-neutral-fg" role="alert" data-testid="mobile-queue-resync-error">
        {{ resyncError }}
      </p>
      <div
        v-for="(row, i) in rows"
        :key="row.clientUuid"
        class="flex items-center gap-2 border-b border-[var(--border)] py-1.5 last:border-b-0"
        data-testid="mobile-queue-row"
      >
        <span class="w-5 shrink-0 text-right text-xs tabular-nums text-neutral-fg-3" :data-testid="`mobile-queue-row-num-${rowNumber(i)}`">
          {{ rowNumber(i) }}
        </span>
        <span class="min-w-0 flex-1 truncate text-sm text-neutral-fg">{{ row.preview }}</span>
        <span class="shrink-0 rounded-full border border-[var(--border)] px-1.5 py-0.5 text-xs text-neutral-mid" :data-testid="`mobile-queue-lane-${row.lane}`">
          {{ laneText(row.lane) }}
        </span>
        <span class="shrink-0 text-xs text-neutral-mid" :data-testid="`mobile-queue-state-${row.state}`">{{ stateText(row.state) }}</span>
        <div
          v-if="row.state === 'failed'"
          role="button"
          tabindex="0"
          class="flex min-h-[var(--m-tap)] shrink-0 cursor-pointer items-center gap-1 rounded px-2 py-1.5 text-xs text-accent transition-colors outline-none active:text-neutral-fg focus-visible:ring-2 focus-visible:ring-accent"
          data-testid="mobile-queue-retry"
          :aria-label="t('mobile.queueStrip.retry')"
          :aria-disabled="resyncingId !== null"
          @click="onRetryEntry(row.clientUuid)"
          @keydown.enter="onRetryEntry(row.clientUuid)"
        >
          <RotateCcw class="size-3.5" />
          <span>{{ t('mobile.queueStrip.retry') }}</span>
        </div>
        <div
          role="button"
          tabindex="0"
          class="flex min-h-[var(--m-tap)] min-w-[var(--m-tap)] shrink-0 cursor-pointer items-center justify-center rounded p-1 text-neutral-mid transition-colors outline-none active:text-neutral-fg focus-visible:ring-2 focus-visible:ring-accent"
          data-testid="mobile-queue-edit"
          :aria-label="t('mobile.queueStrip.edit')"
          @click="onEditEntry(row.clientUuid)"
          @keydown.enter="onEditEntry(row.clientUuid)"
        >
          <PenLine class="size-3.5" />
        </div>
        <div
          v-if="row.state === 'queued'"
          role="button"
          tabindex="0"
          class="flex min-h-[var(--m-tap)] min-w-[var(--m-tap)] shrink-0 cursor-pointer items-center justify-center rounded p-1 text-neutral-mid transition-colors outline-none active:text-neutral-fg focus-visible:ring-2 focus-visible:ring-accent"
          data-testid="mobile-queue-cancel"
          :aria-label="t('mobile.queueStrip.cancel')"
          :aria-disabled="cancellingId !== null"
          @click="onCancelEntry(row.clientUuid)"
          @keydown.enter="onCancelEntry(row.clientUuid)"
        >
          <X class="size-3.5" />
        </div>
      </div>
      <p v-if="rows.length === 0" class="py-6 text-center text-sm text-neutral-fg-3" data-testid="mobile-queue-empty">
        {{ t('mobile.queueSheet.empty') }}
      </p>
      <div class="mt-2 flex justify-end">
        <Button variant="secondary" size="sm" data-testid="mobile-queue-close" @click="emit('close')">
          {{ t('mobile.queueSheet.close') }}
        </Button>
      </div>
    </div>
  </Sheet>
</template>
