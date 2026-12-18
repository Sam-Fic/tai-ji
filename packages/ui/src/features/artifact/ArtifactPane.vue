<!--
  ArtifactPane —— 评审台三槽壳（渲染器槽 + 评论面板槽 + 工具栏槽）。
  props 仅 artifactKey（ArtifactKey）与 sessionId；零 overlay / drawer 专有依赖。
  渲染器不可用 / key 无效时仍挂评论面板槽（tombstone 形态）。
-->
<template>
  <div class="flex h-full min-h-0 flex-col" data-testid="wfvz-overlay-artifact-pane">
    <ArtifactToolbar
      :artifact="artifact"
      :artifacts="artifacts"
      :negotiated="bridgeReady"
      :comment-mode="commentMode"
      :has-open-threads="hasOpenThreads"
      :diagnostics-error="diagnosticsError"
      @toggle-comment="onToggleComment"
      @send="onSendOpen"
      @refresh="onRefresh"
      @switch="onSwitchArtifact"
    />
    <div class="flex min-h-0 flex-1 items-stretch">
      <!-- 渲染器槽 -->
      <div class="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="artifact-renderer-slot">
        <div v-if="!artifactKey || !artifact" class="flex flex-1 items-center justify-center p-4 text-[length:var(--text-xs)] text-neutral-mid" data-testid="artifact-unavailable">
          {{ t('panel.artifact.unavailable') }}
        </div>
        <div v-else-if="rendererRegistration === null" class="flex flex-1 items-center justify-center p-4 text-[length:var(--text-xs)] text-neutral-mid" data-testid="artifact-no-renderer">
          {{ t('panel.artifact.noRenderer', { kind: artifact.kind }) }}
        </div>
        <component
          :is="rendererRegistration.component"
          v-else
          :key="`${artifact.sessionId}:${artifact.artifactId}`"
          ref="rendererRef"
          :artifact="artifact"
          @bridge-ready="bridgeReady = $event"
        />
        <!-- 锚点呈现徽标带（match × outdated 派生） -->
        <div v-if="Object.keys(anchorPresentations).length > 0" class="flex flex-none flex-wrap gap-1 border-t border-hairline px-2 py-1" data-testid="artifact-anchor-strip">
          <span
            v-for="(presentation, threadId) in anchorPresentations"
            :key="threadId"
            class="rounded-sm bg-bg-input px-1.5 py-0.5 text-[length:var(--text-2xs)] text-neutral-mid"
            :data-testid="`artifact-anchor-strip-${threadId}`"
          >{{ t(presentation.labelKey) }}</span>
        </div>
      </div>
      <!-- 评论面板槽（tombstone 形态保留） -->
      <div class="flex w-[320px] flex-none flex-col border-l border-hairline" data-testid="artifact-comment-panel-slot">
        <ArtifactCommentPanel
          :threads="artifactThreads"
          :views="views"
          :comment-error="commentError"
          :draft-selection="draftSelection"
          :anchor-badges="anchorBadges"
          @submit-draft="submitDraft"
          @cancel-draft="draftSelection = null"
          @action="onThreadAction"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AnchorResolution, ArtifactKey, ArtifactRef, AnchorSelection, CommentCommand } from '@zhushanwen/extension-protocol'
import {
  executeComment,
  readArtifactPartition,
  refreshArtifactsFor,
  refreshCommentsFor,
  shouldAutoOpenArtifact,
  getViewState,
  setViewState,
} from '@taiji/core/domain/artifact'
import { deriveAnchorPresentation } from '@taiji/core/domain/comment'
import { resolveArtifactRenderer } from './registry'
import { openArtifactOverlayViaPort } from './ports'
import ArtifactToolbar from './ArtifactToolbar.vue'
import ArtifactCommentPanel from './ArtifactCommentPanel.vue'

type RendererExposed = {
  pick?: () => Promise<AnchorSelection>
  resolveAnchors?: (items: Array<{ anchorId: string; anchor: unknown; baseRevision: string }>, ctx: { currentRevision: string }) => Promise<AnchorResolution[]>
  highlight?: (selector: string | null) => void
  reload?: () => void
}

const props = defineProps<{
  artifactKey: ArtifactKey | null
  sessionId: string
}>()

const { t } = useI18n()
const rendererRef = ref<RendererExposed | null>(null)
const bridgeReady = ref(false)
const commentMode = ref(false)
const draftSelection = ref<AnchorSelection | null>(null)
const anchorResolutions = ref<Record<string, AnchorResolution>>({})
let navEpoch = 0

const partition = computed(() => readArtifactPartition(props.sessionId))
const artifacts = computed<ArtifactRef[]>(() => partition.value?.artifacts ?? [])
const diagnosticsError = computed<string | null>(() => {
  const diag = partition.value?.diagnostics ?? []
  const hasReconcileErr = diag.some((d) => d.reconcileError !== undefined)
  if (hasReconcileErr) return t('panel.artifact.autoRefreshFailed')
  return partition.value?.listError ?? null
})
const artifact = computed<ArtifactRef | null>(() => {
  const k = props.artifactKey
  if (!k) return null
  return artifacts.value.find((a) => a.providerId === k.providerId && a.artifactId === k.artifactId) ?? null
})
const rendererRegistration = computed(() => {
  const a = artifact.value
  if (!a) return null
  return resolveArtifactRenderer(a.kind)
})
const artifactThreads = computed(() => {
  const k = props.artifactKey
  const list = partition.value?.threads ?? []
  if (!k) return list
  return list.filter((t) => t.providerId === k.providerId && t.artifactId === k.artifactId)
})
const views = computed(() => partition.value?.views ?? {})
const commentError = computed(() => partition.value?.commentError ?? null)
const hasOpenThreads = computed(() => artifactThreads.value.some((t) => t.state === 'open' || t.state === 'applying'))

const anchorPresentations = computed<Record<string, { labelKey: string }>>(() => {
  const out: Record<string, { labelKey: string }> = {}
  const a = artifact.value
  if (!a) return out
  for (const thread of artifactThreads.value) {
    const res = anchorResolutions.value[thread.threadId]
    if (!res) continue
    const outdated = thread.baseRevision !== a.revision
    out[thread.threadId] = deriveAnchorPresentation(res.match, outdated)
  }
  return out
})
const anchorBadges = computed<Record<string, string>>(() => {
  const out: Record<string, string> = {}
  for (const [id, p] of Object.entries(anchorPresentations.value)) out[id] = t(p.labelKey)
  return out
})

async function resolveThreadAnchors(): Promise<void> {
  const a = artifact.value
  const exposed = rendererRef.value
  if (!a || !exposed?.resolveAnchors || !bridgeReady.value) return
  const threads = artifactThreads.value
  if (threads.length === 0) return
  const epoch = ++navEpoch
  const items = threads.map((t) => ({ anchorId: t.threadId, anchor: t.anchor, baseRevision: t.baseRevision }))
  try {
    const results = await exposed.resolveAnchors(items, { currentRevision: a.revision })
    if (epoch !== navEpoch) return // 导航 / 卸载边沿：丢弃未完成结果
    const next: Record<string, AnchorResolution> = {}
    for (const r of results) next[r.anchorId] = r
    anchorResolutions.value = next
  } catch {
    // 桥未就绪时无结果（尚未协商）——导航 / 未握手不视为错误
    void 0
  }
}

function onToggleComment(): void {
  if (!bridgeReady.value) return
  commentMode.value = !commentMode.value
  if (!commentMode.value) return
  const exposed = rendererRef.value
  if (!exposed?.pick) return
  void exposed.pick().then((selection) => {
    draftSelection.value = selection
  }).catch(() => {
    commentMode.value = false
  })
}

async function submitDraft(body: string): Promise<void> {
  const key = props.artifactKey
  const sel = draftSelection.value
  if (!key || !sel) return
  const cmd: CommentCommand = { type: 'add', key, anchor: sel.anchor, body }
  await executeComment(props.sessionId, cmd)
  draftSelection.value = null
  commentMode.value = false
}

async function onThreadAction(thread: { threadId: string; sessionId: string; providerId: ArtifactKey['providerId']; artifactId: string }, actionId: string): Promise<void> {
  await executeComment(props.sessionId, {
    type: 'action',
    key: { sessionId: thread.sessionId, providerId: thread.providerId, artifactId: thread.artifactId },
    threadId: thread.threadId,
    actionId,
  })
}

async function onSendOpen(): Promise<void> {
  for (const t of artifactThreads.value) {
    if (t.state !== 'open' && t.state !== 'applying') continue
    await executeComment(props.sessionId, {
      type: 'deliver',
      key: { sessionId: t.sessionId, providerId: t.providerId, artifactId: t.artifactId },
      threadId: t.threadId,
    })
  }
}

function onRefresh(): void {
  rendererRef.value?.reload?.()
  void refreshArtifactsFor(props.sessionId)
  void refreshCommentsFor(props.sessionId, props.artifactKey ?? undefined)
}

function onSwitchArtifact(next: ArtifactRef): void {
  const key: ArtifactKey = { sessionId: next.sessionId, providerId: next.providerId, artifactId: next.artifactId }
  // 视图状态按 (ArtifactKey, owner) 分槽（切走前保存）；打开走注入端口（零 overlay import）
  const prev = props.artifactKey
  if (prev) {
    const prevState = getViewState(props.sessionId, prev, 'renderer')
    if (prevState !== undefined) setViewState(props.sessionId, prev, 'renderer', prevState)
  }
  openArtifactOverlayViaPort(key, props.sessionId)
}

watch(
  () => [props.sessionId, props.artifactKey?.providerId, props.artifactKey?.artifactId] as const,
  () => {
    bridgeReady.value = false
    commentMode.value = false
    draftSelection.value = null
    anchorResolutions.value = {}
    void refreshArtifactsFor(props.sessionId)
    void refreshCommentsFor(props.sessionId, props.artifactKey ?? undefined)
  },
  { immediate: true },
)

watch(
  () => [artifact.value?.revision, artifactThreads.value.length, bridgeReady.value] as const,
  () => {
    void resolveThreadAnchors()
  },
)

onMounted(() => {
  void refreshArtifactsFor(props.sessionId)
  void refreshCommentsFor(props.sessionId, props.artifactKey ?? undefined)
})

void shouldAutoOpenArtifact
</script>
