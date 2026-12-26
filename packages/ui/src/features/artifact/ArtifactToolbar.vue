<template>
  <div class="flex flex-none items-center gap-2 border-b border-hairline bg-surface-2 px-3 py-1.5" data-testid="artifact-toolbar">
    <span class="min-w-0 flex-1 truncate text-[length:var(--text-sm)] text-neutral-fg" data-testid="artifact-toolbar-title">
      {{ artifact?.title ?? artifact?.artifactId ?? '—' }}
    </span>
    <div v-if="diagnosticsError" class="text-[length:var(--text-2xs)] text-danger" data-testid="artifact-diagnostics-error">
      {{ t('panel.artifact.autoRefreshFailed') }}
    </div>
    <div class="relative">
      <Button
        variant="ghost"
        size="sm"
        class="h-6 rounded-sm px-2 text-[length:var(--text-2xs)]"
        data-testid="artifact-switch-button"
        @click="switcherOpen = !switcherOpen"
      >{{ t('panel.artifact.switchArtifact') }}</Button>
      <div
        v-if="switcherOpen"
        class="absolute right-0 top-7 z-10 max-h-64 w-64 overflow-auto rounded border border-hairline bg-surface p-1 shadow-2"
        data-testid="artifact-switch-menu"
      >
        <Button
          v-for="a in artifacts"
          :key="`${a.providerId}:${a.artifactId}`"
          variant="ghost"
          size="sm"
          class="h-7 w-full justify-start truncate rounded-sm px-2 text-[length:var(--text-2xs)]"
          :data-testid="`artifact-switch-item-${a.artifactId}`"
          @click="onPick(a)"
        >{{ a.title ?? a.artifactId }}</Button>
      </div>
    </div>
    <Button
      :variant="commentMode ? 'default' : 'ghost'"
      size="sm"
      class="h-6 rounded-sm px-2 text-[length:var(--text-2xs)]"
      :disabled="!negotiated"
      :title="negotiated ? undefined : t('panel.artifact.commentModeUnavailable')"
      data-testid="artifact-comment-mode"
      @click="emit('toggle-comment')"
    >{{ t('panel.artifact.commentMode') }}</Button>
    <Button
      variant="ghost"
      size="sm"
      class="h-6 rounded-sm px-2 text-[length:var(--text-2xs)]"
      :disabled="!hasOpenThreads"
      data-testid="artifact-send-button"
      @click="emit('send')"
    >{{ t('panel.artifact.sendToAgent') }}</Button>
    <Button
      variant="ghost"
      size="sm"
      class="h-6 rounded-sm px-2 text-[length:var(--text-2xs)]"
      data-testid="artifact-refresh-button"
      @click="emit('refresh')"
    >{{ t('panel.artifact.refresh') }}</Button>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { ArtifactRef } from '@zhushanwen/extension-protocol'
import { Button } from '../../primitives/button'

const props = defineProps<{
  artifact: ArtifactRef | null
  artifacts: ArtifactRef[]
  negotiated: boolean
  commentMode: boolean
  hasOpenThreads: boolean
  diagnosticsError: string | null
}>()

const emit = defineEmits<{
  'toggle-comment': []
  send: []
  refresh: []
  switch: [artifact: ArtifactRef]
}>()

const { t } = useI18n()
const switcherOpen = ref(false)

function onPick(a: ArtifactRef): void {
  switcherOpen.value = false
  emit('switch', a)
}
void props
</script>
