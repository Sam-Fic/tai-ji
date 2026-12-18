<template>
  <div class="flex h-full min-h-0 flex-col" data-testid="artifact-comment-panel">
    <div class="flex flex-none items-center gap-2 border-b border-hairline px-3 py-2">
      <span class="text-[length:var(--text-xs)] font-semibold text-neutral-fg">{{ t('panel.artifact.comments') }}</span>
      <span class="text-[length:var(--text-2xs)] text-neutral-dim" data-testid="artifact-comment-count">{{ threads.length }}</span>
    </div>

    <div v-if="commentError" class="px-3 py-2 text-[length:var(--text-2xs)] text-danger" data-testid="artifact-comment-error">
      {{ commentError.recover }}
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
          :data-testid="`artifact-thread-${thread.threadId}`"
        >
          <div class="flex items-center gap-1.5">
            <span class="rounded-sm bg-bg-input px-1 py-0.5 text-[length:var(--text-2xs)] text-neutral-mid" :data-testid="`artifact-thread-badge-${thread.threadId}`">
              {{ views[thread.threadId]?.badgeKey ?? thread.state }}
            </span>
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
              @click="emit('action', thread, act.id)"
            >{{ act.id }}</Button>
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
import { Button } from '../../primitives/button'
import { Textarea } from '../../primitives/textarea'

type ThreadWithOrphan = CommentThread & { orphan: boolean | 'unknown' }

const props = defineProps<{
  threads: ThreadWithOrphan[]
  views: Record<string, ThreadView>
  commentError: { code: string; recover: string } | null
  draftSelection: AnchorSelection | null
  draftBody: string
  anchorBadges: Record<string, string>
}>()

const emit = defineEmits<{
  'submit-draft': [body: string]
  'cancel-draft': []
  'update:draftBody': [value: string]
  action: [thread: ThreadWithOrphan, actionId: string]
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
