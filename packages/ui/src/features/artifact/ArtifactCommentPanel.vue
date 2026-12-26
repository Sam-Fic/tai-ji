<template>
  <div class="flex h-full min-h-0 flex-col" data-testid="artifact-comment-panel">
    <div class="flex flex-none items-center gap-2 border-b border-hairline px-3 py-2">
      <span class="text-[length:var(--text-xs)] font-semibold text-neutral-fg">{{ t('panel.artifact.comments') }}</span>
      <span class="text-[length:var(--text-2xs)] text-neutral-dim" data-testid="artifact-comment-count">{{ threads.length }}</span>
    </div>

    <div v-if="commentError" class="px-3 py-2 text-[length:var(--text-2xs)] text-danger" data-testid="artifact-comment-error">
      {{ commentError.recover }}
    </div>
    <div v-if="executeError" class="px-3 py-2 text-[length:var(--text-2xs)] text-danger" data-testid="artifact-execute-error">
      {{ t('panel.artifact.executeError', { code: executeError.code, recover: executeError.recover }) }}
    </div>
    <!-- 拾取未知失败显式条（失败出声原则；控制流类拒绝不经此呈现） -->
    <div v-if="pickError" class="px-3 py-2 text-[length:var(--text-2xs)] text-danger" data-testid="artifact-pick-error">
      {{ t('panel.artifact.pickFailed', { reason: pickError }) }}
    </div>

    <div class="min-h-0 flex-1 overflow-y-auto p-2">
      <!-- 草稿（pick 后） -->
      <div v-if="draftSelection" class="mb-3 rounded border border-hairline p-2" data-testid="artifact-comment-draft">
        <div class="mb-1 text-[length:var(--text-2xs)] text-neutral-mid" data-testid="artifact-comment-draft-anchor">
          {{ anchorSummary(draftSelection.anchor) }}
        </div>
        <Textarea
          v-model="draftTextModel"
          class="min-h-[56px] w-full text-[length:var(--text-xs)]"
          :placeholder="t('panel.artifact.draftPlaceholder')"
          data-testid="artifact-comment-draft-input"
        />
        <div class="mt-1 flex justify-end gap-1">
          <Button variant="ghost" size="sm" class="h-6 px-2 text-[length:var(--text-2xs)]" data-testid="artifact-comment-draft-cancel" @click="cancelDraft">
            {{ t('panel.artifact.cancel') }}
          </Button>
          <Button
            size="sm"
            class="h-6 px-2 text-[length:var(--text-2xs)]"
            :disabled="draftBody.trim() === ''"
            data-testid="artifact-comment-draft-submit"
            @click="submitDraft"
          >{{ t('panel.artifact.submit') }}</Button>
        </div>
      </div>

      <div v-if="threads.length === 0" class="px-1 py-3 text-[length:var(--text-2xs)] text-neutral-dim" data-testid="artifact-comment-empty">
        {{ t('panel.artifact.noComments') }}
      </div>

      <template v-for="group in groups" :key="group.key">
        <div v-if="group.key !== 'normal'" class="mb-1 mt-2 px-1 text-[length:var(--text-2xs)] font-semibold text-warn" :data-testid="`artifact-thread-group-${group.key}`">
          {{ group.label }}
        </div>
        <div
          v-for="thread in group.threads"
          :key="thread.threadId"
          class="mb-2 rounded border border-hairline p-2"
          :class="canLocate(thread) ? 'cursor-pointer' : ''"
          :data-testid="`artifact-thread-${thread.threadId}`"
          @click="onLocate(thread)"
        >
          <div
            class="flex items-center gap-1.5"
            :data-testid="`artifact-thread-locate-${thread.threadId}`"
            @click.stop="onLocate(thread)"
          >
            <span class="rounded-sm bg-bg-input px-1 py-0.5 text-[length:var(--text-2xs)] text-neutral-mid" :data-testid="`artifact-thread-badge-${thread.threadId}`">
              {{ badgeLabel(thread.threadId) }}
            </span>
            <span
              v-if="views[thread.threadId]?.deliveryReason"
              class="text-[length:var(--text-2xs)] text-neutral-dim"
              :data-testid="`artifact-thread-reason-${thread.threadId}`"
            >{{ t('panel.artifact.deliveryReason', { reason: views[thread.threadId]?.deliveryReason }) }}</span>
            <span
              v-if="views[thread.threadId]?.pendingResponse && views[thread.threadId]?.turnEndedAfterDelivery"
              class="text-[length:var(--text-2xs)] text-danger"
              :data-testid="`artifact-thread-unanswered-${thread.threadId}`"
            >{{ t('panel.artifact.agentNoResponse') }}</span>
            <span
              v-if="anchorBadge(thread.threadId)"
              class="ml-auto text-[length:var(--text-2xs)] text-neutral-dim"
              :data-testid="`artifact-anchor-badge-${thread.threadId}`"
            >{{ anchorBadge(thread.threadId) }}</span>
          </div>
          <div class="mt-1 text-[length:var(--text-2xs)] text-neutral-dim" :data-testid="`artifact-thread-anchor-${thread.threadId}`">
            {{ anchorSummary(thread.anchor) }}
          </div>
          <div class="mt-1 whitespace-pre-wrap text-[length:var(--text-xs)] text-neutral-fg" :data-testid="`artifact-thread-body-${thread.threadId}`">
            {{ thread.body }}
          </div>
          <div v-for="r in thread.replies" :key="r.replyId" class="mt-1 rounded-sm bg-bg-input px-2 py-1 text-[length:var(--text-2xs)] text-neutral-mid">
            <span class="font-semibold">{{ r.author }}:</span> {{ r.body }}
          </div>
          <div v-if="views[thread.threadId]?.actions?.length" class="mt-1 flex flex-wrap gap-1">
            <Button
              v-for="act in views[thread.threadId]?.actions ?? []"
              :key="act.id"
              variant="ghost"
              size="sm"
              class="h-6 rounded-sm border border-hairline px-2 text-[length:var(--text-2xs)]"
              :data-testid="`artifact-thread-action-${act.id}-${thread.threadId}`"
              @click.stop="emit('action', thread, act.id)"
            >{{ actionLabel(act.id) }}</Button>
          </div>
        </div>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { Anchor, AnchorSelection, CommentThread, ThreadView } from '@zhushanwen/extension-protocol'
import type { CommentExecuteError } from '@taiji/core/domain/artifact'
import { Button } from '../../primitives/button'
import { Textarea } from '../../primitives/textarea'

type ThreadWithOrphan = CommentThread & { orphan: boolean | 'unknown' }

const props = defineProps<{
  threads: ThreadWithOrphan[]
  views: Record<string, ThreadView>
  commentError: { code: string; recover: string } | null
  /** comment.execute 错误回执（U-09：非空渲染错误条，用户再次 execute 或成功后清除） */
  executeError: CommentExecuteError | null
  /** 拾取未知失败显式码（Pane armPick 置位，成功拾取 / 切模式 / 切产物时清除） */
  pickError: string | null
  draftSelection: AnchorSelection | null
  draftBody: string
  anchorBadges: Record<string, string>
  /** 可定位线程 id 清单（Pane 侧派生：非孤儿 × 非 lost × element 锚；孤儿 / lost 线程禁用点击） */
  canLocateIds: string[]
}>()

const emit = defineEmits<{
  'submit-draft': [body: string]
  'cancel-draft': []
  'update:draftBody': [value: string]
  action: [thread: ThreadWithOrphan, actionId: string]
  locate: [payload: { thread: ThreadWithOrphan; selector: string }]
}>()

const { t } = useI18n()
const draftTextModel = computed({
  get: () => props.draftBody,
  set: (value: string) => emit('update:draftBody', value),
})

function anchorSummary(anchor: Anchor): string {
  if (anchor.kind === 'element') return `${anchor.selector}${anchor.text ? ` · ${anchor.text}` : ''}`
  return anchor.kind
}

function anchorBadge(threadId: string): string {
  return props.anchorBadges[threadId] ?? ''
}

/** canLocate Set 索引（A12）：模板每线程两处调用 includes 的 O(n²) 降为一次建 Set + O(1) 查 */
const canLocateIdSet = computed(() => new Set(props.canLocateIds))

function canLocate(thread: ThreadWithOrphan): boolean {
  return canLocateIdSet.value.has(thread.threadId)
}

/** badgeKey 稳定键（adapter 封闭集）→ i18n 全路径字面映射表（供 i18n 反向死键检查识别消费） */
const BADGE_LABEL_KEYS: Record<string, string> = {
  pending_send: 'panel.artifact.badge.pending_send',
  resolved: 'panel.artifact.badge.resolved',
  needs_review: 'panel.artifact.badge.needs_review',
  delivering: 'panel.artifact.badge.delivering',
  awaiting_response: 'panel.artifact.badge.awaiting_response',
  delivery_rejected: 'panel.artifact.badge.delivery_rejected',
  delivery_cancelled: 'panel.artifact.badge.delivery_cancelled',
}

/** 动作 id（adapter 封闭集）→ i18n 全路径字面映射表 */
const ACTION_LABEL_KEYS: Record<string, string> = {
  resend: 'panel.artifact.action.resend',
  resolve: 'panel.artifact.action.resolve',
  accept: 'panel.artifact.action.accept',
  reopen: 'panel.artifact.action.reopen',
}

/** views 缺失（防御路径）兜底为 open 态词表，不裸透状态词 */
function badgeLabel(threadId: string): string {
  const badgeKey = props.views[threadId]?.badgeKey
  const key = badgeKey !== undefined ? BADGE_LABEL_KEYS[badgeKey] : undefined
  return t(key ?? 'panel.artifact.badge.pending_send')
}

/** 词表外动作 id 原样透出（可见性优先，不静默吞） */
function actionLabel(actionId: string): string {
  const key = ACTION_LABEL_KEYS[actionId]
  return key !== undefined ? t(key) : actionId
}

/** 点击定位（F49）：只带 element 锚的 selector（highlight 通道只认 selector）；
 *  不可定位线程（孤儿 / lost / 非 element 锚）不 emit（光标默认态）。 */
function onLocate(thread: ThreadWithOrphan): void {
  if (!canLocate(thread)) return
  if (thread.anchor.kind !== 'element') return
  emit('locate', { thread, selector: thread.anchor.selector })
}

function submitDraft(): void {
  const body = props.draftBody.trim()
  if (body === '') return
  emit('submit-draft', body)
}

function cancelDraft(): void {
  emit('cancel-draft')
}

const groups = computed(() => {
  const normal: ThreadWithOrphan[] = []
  const orphan: ThreadWithOrphan[] = []
  const unknown: ThreadWithOrphan[] = []
  for (const t of props.threads) {
    if (t.orphan === 'unknown') unknown.push(t)
    else if (t.orphan === true) orphan.push(t)
    else normal.push(t)
  }
  const sortPending = (list: ThreadWithOrphan[]): ThreadWithOrphan[] =>
    [...list].sort((a, b) => Number(props.views[b.threadId]?.pendingResponse ?? false) - Number(props.views[a.threadId]?.pendingResponse ?? false))
  return [
    { key: 'normal', label: '', threads: sortPending(normal) },
    { key: 'orphan', label: t('panel.artifact.orphanGroup'), threads: sortPending(orphan) },
    { key: 'unknown', label: t('panel.artifact.orphanUnknown'), threads: sortPending(unknown) },
  ].filter((g) => g.threads.length > 0 || g.key === 'normal')
})
</script>
