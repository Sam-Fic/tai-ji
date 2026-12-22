<script setup lang="ts">
// QueueSheet —— 队列 Sheet（G7，spec §9.2.6/§10.14）：条目行（序号 + preview + timing
// 徽标 + state 徽标）+ 动作（queued：取消/编辑；in-flight：只读；failed：重试 + 编辑禁用态）。
// 动作编排自 QueueStrip v2 原样迁移（v2 条内直列 → 两层形态：摘要条 QueueStrip + 本 Sheet）：
// - 严格跟随 session.delivery 快照（core deliveryQueueEntries 谓词单源，壳层零 lane 重算）
// - timing 徽标读帧 intent（B1 透传；§10.12 timing 是意图——lane 是 runtime 派生不冒充）
// - 取消/重试错误就近条目级小字（§9.2.6）；failed/in-flight 不可编辑（§11.4）入口谓词统一守卫
// - 取消成功全文回草稿（composerInjection 通道——消费端 Composer/InputOverlay）
// - 行内编辑 = chat-flow-consistency D6 锚定 + peek 预填 + delivery.edit 原位替换
// - failed 重试 = failed 态派生入口（runtime 帧装配按条目 lastError 在场派生）→ cancel
//   取回全文 + delivery.submit 同内容重新提交（runtime 生成新 messageId = 新消息，UI
//   不承诺幂等；消息域收敛口径）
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
  submitDelivery,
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
  delivering: 'mobile.queueStrip.stateDelivering',
  failed: 'mobile.queueStrip.stateFailed',
  delivered: '',
}

function stateText(state: DeliveryFrameEntry['state']): string {
  return t(STATE_TEXT_KEY[state])
}

/** timing 徽标（§10.12「timing 是意图 state 是状态」）：读帧 intent（B1 透传），文案复用
 *  TimingMenu 同词表（mobile.composer.timing*）；缺失（旧 runtime 帧）回退「—」占位——
 *  lane 是 runtime 派生路径，禁冒充 timing（§21.1 lane/timing 混淆致用户误判）。 */
const TIMING_TEXT_KEY: Record<NonNullable<DeliveryFrameEntry['intent']>, string> = {
  'interrupt-at-turn-boundary': 'mobile.composer.timingSteer',
  'after-run': 'mobile.composer.timingFollowUp',
}

function timingText(entry: DeliveryFrameEntry): string {
  // delivered = 意图已消费（消息已投递）——再显「插话/排队后跟」是对用户的误导
  // （直发条目内核缺省 intent 也是 interrupt-at-turn-boundary，P3-1 审查修复）
  if (entry.intent === undefined || entry.state === 'delivered') return '—'
  return t(TIMING_TEXT_KEY[entry.intent])
}

/** 序号（内核 FIFO 发送序 = 帧序 1 起） */
function rowNumber(index: number): number {
  return index + 1
}

// ── 条目级错误（§9.2.6 就近显示）──────────────────────────────────────────
// 取消/重试失败归属本条行下小字（Sheet 级单串退役：多行并发时错误归属错位）。
// 仅「条目仍在帧」的失败形态进本表；条目已离场的契约违规（撤销成功但原文取不回）
// 无行可挂，走 sheetNotice（Sheet 级唯一残留提示位）。

const rowErrors = ref<Record<string, string>>({})
const sheetNotice = ref('')

function setRowError(messageId: string, message: string): void {
  rowErrors.value = { ...rowErrors.value, [messageId]: message }
}

function clearRowError(messageId: string): void {
  if (!(messageId in rowErrors.value)) return
  const next = { ...rowErrors.value }
  delete next[messageId]
  rowErrors.value = next
}

function rowErrorOf(messageId: string): string {
  return rowErrors.value[messageId] ?? ''
}

// 条目离场（取消成功 / 送达离场 / 切会话）清残留错误键（帧驱动，非时间窗）：
// 错误行随行消失，键表不跨离场残留（切会话不带前一会话错误）
watch(rows, (current) => {
  const alive = new Set(current.map((r) => r.messageId))
  const stale = Object.keys(rowErrors.value).filter((id) => !alive.has(id))
  if (stale.length === 0) return
  const next = { ...rowErrors.value }
  for (const id of stale) delete next[id]
  rowErrors.value = next
})

// ── 取消编排（v2 迁移；错误就近条目级——§9.2.6）──────────────────────

const cancellingId = ref<string | null>(null)

async function onCancelEntry(messageId: string): Promise<void> {
  if (cancellingId.value !== null) return
  cancellingId.value = messageId
  clearRowError(messageId)
  sheetNotice.value = ''
  let reply: Awaited<ReturnType<typeof cancelDelivery>>
  try {
    reply = await cancelDelivery(props.sessionId, messageId)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    setRowError(messageId, t('mobile.queueStrip.cancelFailed', { msg }))
    cancellingId.value = null
    return
  }
  cancellingId.value = null
  if (!reply.cancelled) {
    setRowError(
      messageId,
      reply.reason
        ? t('mobile.queueStrip.cancelUnavailableWithReason', { reason: reply.reason })
        : t('mobile.queueStrip.cancelUnavailable'),
    )
    return
  }
  const content = reply.content ?? ''
  if (!content.trim()) {
    // 撤销已成立、条目已离场：无处就近，Sheet 级提示位出声（契约违规不静默）
    sheetNotice.value = t('mobile.queueStrip.restoreContentMissing')
    return
  }
  requestDraftRestore(content)
}

// ── failed 重试编排（消息域收敛口径；错误就近条目级——§9.2.6）─────────────
// 两步：① cancel 移除失败条目并取回全文 + segments 快照（失败条目仍 pending，cancel
// 恒可撤；先移除防旧条目留队与新提交双投）；② delivery.submit 同内容重新提交（runtime
// 生成新 messageId = 新消息，UI 不承诺幂等）。② 失败时全文回草稿兜底（内容不丢）。

const retryingId = ref<string | null>(null)

async function onRetryEntry(messageId: string): Promise<void> {
  if (retryingId.value !== null) return
  retryingId.value = messageId
  clearRowError(messageId)
  sheetNotice.value = ''
  let reply: Awaited<ReturnType<typeof cancelDelivery>>
  try {
    reply = await cancelDelivery(props.sessionId, messageId)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    setRowError(messageId, t('mobile.queueStrip.retryFailed', { msg }))
    retryingId.value = null
    return
  }
  if (!reply.cancelled) {
    setRowError(
      messageId,
      reply.reason
        ? t('mobile.queueStrip.cancelUnavailableWithReason', { reason: reply.reason })
        : t('mobile.queueStrip.cancelUnavailable'),
    )
    retryingId.value = null
    return
  }
  const content = reply.content ?? ''
  if (!content.trim()) {
    // 撤销已成立、条目已离场：无处就近，Sheet 级提示位出声（契约违规不静默）
    sheetNotice.value = t('mobile.queueStrip.restoreContentMissing')
    retryingId.value = null
    return
  }
  try {
    await submitDelivery(props.sessionId, content, undefined, reply.segments)
  } catch (e) {
    // 重新提交失败：失败条目已移除、新条目未受理——全文回草稿兜底（内容不丢）
    requestDraftRestore(content)
    const msg = e instanceof Error ? e.message : String(e)
    setRowError(messageId, t('mobile.queueStrip.retryFailed', { msg }))
  } finally {
    retryingId.value = null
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
const editingMessageId = computed(() => queueEditAnchorOf(props.sessionId))

/** §11.4 可编辑态：仅 queued。in-flight 结构性不渲染（plain/生产两分支 v-if 同守卫——P2-3
 *  生产分支此前无 v-if 致守卫逃逸）；failed 渲染禁用态不可入。按钮视觉与 onEditEntry
 *  入口守卫同一谓词，防两处分叉漂移。 */
function isEditableRow(row: DeliveryFrameEntry | undefined): boolean {
  return row?.state === 'queued'
}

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
async function onEditEntry(messageId: string): Promise<void> {
  // §11.4 failed/in-flight 不可编辑：入口守卫拦键盘路径与未来分支漂移（按钮禁用态之外的第二道）
  if (!isEditableRow(rows.value.find((r) => r.messageId === messageId))) return
  sheetNotice.value = ''
  editNotice.value = ''
  const outcome = beginQueueEdit(props.sessionId, messageId)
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
    reply = await peekDelivery(props.sessionId, messageId)
  } catch (e) {
    if (queueEditAnchorOf(props.sessionId) === messageId) clearQueueEditFor(props.sessionId)
    const msg = e instanceof Error ? e.message : String(e)
    editNotice.value = t('mobile.queueStrip.editPeekFailed', { msg })
    return
  }
  if (queueEditAnchorOf(props.sessionId) !== messageId) return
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
        v-if="editingMessageId"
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
      <p v-if="sheetNotice" class="text-xs text-neutral-fg" role="alert" data-testid="mobile-queue-sheet-notice">
        {{ sheetNotice }}
      </p>
      <!-- 条目行：序号 + preview + timing 徽标（intent，§10.12）+ state + 动作；错误就近行下小字 -->
      <div
        v-for="(row, i) in rows"
        :key="row.messageId"
        class="border-b border-[var(--border)] py-1.5 last:border-b-0"
        data-testid="mobile-queue-row"
      >
        <div class="flex items-center gap-2">
          <span class="w-5 shrink-0 text-right text-xs tabular-nums text-neutral-fg-3" :data-testid="`mobile-queue-row-num-${rowNumber(i)}`">
            {{ rowNumber(i) }}
          </span>
          <span class="min-w-0 flex-1 truncate text-sm text-neutral-fg">{{ row.preview }}</span>
          <!-- timing 徽标（intent，§10.12 timing 是意图；缺失回退「—」，lane 不冒充 timing §21.1） -->
          <span
            class="shrink-0 rounded-full border border-[var(--border)] px-1.5 py-0.5 text-xs text-neutral-mid"
            data-testid="mobile-queue-timing"
          >{{ timingText(row) }}</span>
          <span class="shrink-0 text-xs text-neutral-mid" :data-testid="`mobile-queue-state-${row.state}`">{{ stateText(row.state) }}</span>
          <!-- 重试（仅 failed 行——failed 态 = runtime 帧装配按条目 lastError 派生，
               重试入口即读该派生事实，消息域收敛口径） -->
          <div
            v-if="row.state === 'failed'"
            role="button"
            tabindex="0"
            class="flex min-h-[var(--m-tap)] shrink-0 cursor-pointer items-center gap-1 rounded px-2 py-1.5 text-xs text-accent transition-colors outline-none active:text-neutral-fg focus-visible:ring-2 focus-visible:ring-accent"
            data-testid="mobile-queue-retry"
            :aria-label="t('mobile.queueStrip.retry')"
            :aria-disabled="retryingId !== null"
            @click="onRetryEntry(row.messageId)"
            @keydown.enter="onRetryEntry(row.messageId)"
          >
            <RotateCcw class="size-3.5" />
            <span>{{ t('mobile.queueStrip.retry') }}</span>
          </div>
          <!-- 编辑（仅 queued 可入 §11.4：in-flight 不渲染；failed 禁用态在场不可入；与生产分支同形） -->
          <div
            v-if="row.state !== 'delivering'"
            role="button"
            :tabindex="isEditableRow(row) ? 0 : -1"
            :class="isEditableRow(row) ? 'cursor-pointer text-neutral-mid active:text-neutral-fg' : 'cursor-not-allowed text-neutral-fg-3'"
            class="flex min-h-[var(--m-tap)] min-w-[var(--m-tap)] shrink-0 items-center justify-center rounded p-1 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent"
            data-testid="mobile-queue-edit"
            :aria-label="t('mobile.queueStrip.edit')"
            :aria-disabled="!isEditableRow(row)"
            @click="onEditEntry(row.messageId)"
            @keydown.enter="onEditEntry(row.messageId)"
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
            @click="onCancelEntry(row.messageId)"
            @keydown.enter="onCancelEntry(row.messageId)"
          >
            <X class="size-3.5" />
          </div>
        </div>
        <!-- 条目级错误（§9.2.6 就近显示）：取消/重试失败归属本条，行下小字 -->
        <p
          v-if="rowErrorOf(row.messageId)"
          class="mt-0.5 pl-7 text-[length:var(--m-text-sub)] text-danger"
          role="alert"
          data-testid="mobile-queue-row-error"
        >{{ rowErrorOf(row.messageId) }}</p>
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
        v-if="editingMessageId"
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
      <p v-if="sheetNotice" class="text-xs text-neutral-fg" role="alert" data-testid="mobile-queue-sheet-notice">
        {{ sheetNotice }}
      </p>
      <div
        v-for="(row, i) in rows"
        :key="row.messageId"
        class="border-b border-[var(--border)] py-1.5 last:border-b-0"
        data-testid="mobile-queue-row"
      >
        <div class="flex items-center gap-2">
          <span class="w-5 shrink-0 text-right text-xs tabular-nums text-neutral-fg-3" :data-testid="`mobile-queue-row-num-${rowNumber(i)}`">
            {{ rowNumber(i) }}
          </span>
          <span class="min-w-0 flex-1 truncate text-sm text-neutral-fg">{{ row.preview }}</span>
          <!-- timing 徽标（intent，§10.12 timing 是意图；缺失回退「—」，lane 不冒充 timing §21.1） -->
          <span
            class="shrink-0 rounded-full border border-[var(--border)] px-1.5 py-0.5 text-xs text-neutral-mid"
            data-testid="mobile-queue-timing"
          >{{ timingText(row) }}</span>
          <span class="shrink-0 text-xs text-neutral-mid" :data-testid="`mobile-queue-state-${row.state}`">{{ stateText(row.state) }}</span>
          <!-- 重试（仅 failed 行——failed 态 = runtime 帧装配按条目 lastError 派生，
               重试入口即读该派生事实，消息域收敛口径） -->
          <div
            v-if="row.state === 'failed'"
            role="button"
            tabindex="0"
            class="flex min-h-[var(--m-tap)] shrink-0 cursor-pointer items-center gap-1 rounded px-2 py-1.5 text-xs text-accent transition-colors outline-none active:text-neutral-fg focus-visible:ring-2 focus-visible:ring-accent"
            data-testid="mobile-queue-retry"
            :aria-label="t('mobile.queueStrip.retry')"
            :aria-disabled="retryingId !== null"
            @click="onRetryEntry(row.messageId)"
            @keydown.enter="onRetryEntry(row.messageId)"
          >
            <RotateCcw class="size-3.5" />
            <span>{{ t('mobile.queueStrip.retry') }}</span>
          </div>
          <!-- 编辑（仅 queued 可入 §11.4：in-flight 不渲染 P2-3 生产分支 v-if；failed 禁用态在场不可入） -->
          <div
            v-if="row.state !== 'delivering'"
            role="button"
            :tabindex="isEditableRow(row) ? 0 : -1"
            :class="isEditableRow(row) ? 'cursor-pointer text-neutral-mid active:text-neutral-fg' : 'cursor-not-allowed text-neutral-fg-3'"
            class="flex min-h-[var(--m-tap)] min-w-[var(--m-tap)] shrink-0 items-center justify-center rounded p-1 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent"
            data-testid="mobile-queue-edit"
            :aria-label="t('mobile.queueStrip.edit')"
            :aria-disabled="!isEditableRow(row)"
            @click="onEditEntry(row.messageId)"
            @keydown.enter="onEditEntry(row.messageId)"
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
            @click="onCancelEntry(row.messageId)"
            @keydown.enter="onCancelEntry(row.messageId)"
          >
            <X class="size-3.5" />
          </div>
        </div>
        <!-- 条目级错误（§9.2.6 就近显示）：取消/重试失败归属本条，行下小字 -->
        <p
          v-if="rowErrorOf(row.messageId)"
          class="mt-0.5 pl-7 text-[length:var(--m-text-sub)] text-danger"
          role="alert"
          data-testid="mobile-queue-row-error"
        >{{ rowErrorOf(row.messageId) }}</p>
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
