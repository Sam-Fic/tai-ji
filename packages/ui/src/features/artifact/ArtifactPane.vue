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
          :key="`${artifact.sessionId}:${artifact.providerId}:${artifact.artifactId}`"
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
          :execute-error="executeError"
          :pick-error="pickError"
          :draft-selection="draftSelection"
          v-model:draftBody="draftBody"
          :anchor-badges="anchorBadges"
          :can-locate-ids="canLocateIds"
          @submit-draft="submitDraft"
          @cancel-draft="cancelDraft"
          @action="onThreadAction"
          @locate="onThreadLocate"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AnchorResolution, ArtifactKey, ArtifactRef, AnchorSelection, CommentCommand } from '@zhushanwen/extension-protocol'
import {
  deriveOrphanFlaggedThreads,
  executeComment,
  readArtifactPartition,
  refreshArtifactsFor,
  refreshCommentsFor,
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
  cancelPick?: () => void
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
const draftBody = ref('')
/** 拾取未知失败的显式错误码（面板错误条渲染；控制流类拒绝不打扰）。 */
const pickError = ref<string | null>(null)
const anchorResolutions = ref<Record<string, AnchorResolution>>({})
let navEpoch = 0

/** 评论面板视图状态槽（owner='comment-panel'）：按 (ArtifactKey, owner) 存草稿。 */
type CommentPanelViewState = { draftByAnchorId: Record<string, { selection: AnchorSelection; text: string }> }
let activeViewKey: ArtifactKey | null = props.artifactKey ? { ...props.artifactKey } : null

function saveCommentViewState(): void {
  const key = activeViewKey
  if (!key) return
  const state: CommentPanelViewState = {
    draftByAnchorId: draftSelection.value
      ? { [draftSelection.value.anchorId]: { selection: draftSelection.value, text: draftBody.value } }
      : {},
  }
  setViewState(key.sessionId, key, 'comment-panel', state)
}

function restoreCommentViewState(key: ArtifactKey | null): void {
  if (!key) {
    draftSelection.value = null
    draftBody.value = ''
    commentMode.value = false
    return
  }
  const saved = getViewState<CommentPanelViewState>(key.sessionId, key, 'comment-panel')
  const entry = saved?.draftByAnchorId ? Object.values(saved.draftByAnchorId)[0] : undefined
  draftSelection.value = entry?.selection ?? null
  draftBody.value = entry?.text ?? ''
  commentMode.value = entry !== undefined
}

watch([draftSelection, draftBody], () => {
  saveCommentViewState()
})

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
  // 孤儿差集在消费侧派生（runtime comment.list 不再全树扫描）：随 artifacts/diagnostics 缓存响应式更新
  const list = deriveOrphanFlaggedThreads(props.sessionId)
  if (!k) return list
  return list.filter((t) => t.providerId === k.providerId && t.artifactId === k.artifactId)
})
const views = computed(() => partition.value?.views ?? {})
const commentError = computed(() => partition.value?.commentError ?? null)
const executeError = computed(() => partition.value?.commentExecuteError ?? null)
const hasOpenThreads = computed(() => artifactThreads.value.some((t) => t.state === 'open' || t.state === 'applying'))

/** 可定位线程（F49 点击定位）：非孤儿 × 非 lost（锚点解析已知丢失）× element 锚（highlight 只认 selector）。 */
const canLocateIds = computed<string[]>(() => {
  const out: string[] = []
  for (const t of artifactThreads.value) {
    if (t.orphan !== false) continue
    if (t.anchor.kind !== 'element') continue
    if (anchorResolutions.value[t.threadId]?.match === 'lost') continue
    out.push(t.threadId)
  }
  return out
})

function onThreadLocate(payload: { thread: unknown; selector: string }): void {
  // html 渲染器 expose highlight；Media / Markdown 无桥不 expose → no-op（F49 对非 DOM 锚点渲染器不启用）
  rendererRef.value?.highlight?.(payload.selector)
}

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

/**
 * 持续拾取（评论模式语义：模式开 = 点组件必出草稿）：pick 成功即重新武装，
 * 直到切 OFF / 提交 / 取消草稿。桥端 setPickMode(true) 幂等（先拆旧监听再挂），不叠听。
 */
function armPick(): void {
  const exposed = rendererRef.value
  if (!exposed?.pick) return
  pickError.value = null
  void exposed
    .pick()
    .then((selection) => {
      if (!commentMode.value) return // 模式已关的迟到拾取：丢弃
      draftSelection.value = selection // 换锚点重选：旧草稿文本保留
      armPick()
    })
    .catch((e: unknown) => {
      const code = e instanceof Error ? e.message : String(e)
      if (!commentMode.value) return // cancelPick / 桥 reset 触发的拒绝：预期控制流
      if (code === 'pick_already_pending' || code === 'bridge_unnegotiated' || code === 'bridge_reset') {
        return // 协商 / 槽位竞态：bridgeReady 恢复时由下方 watch 重新武装
      }
      pickError.value = code // 未知失败显式出声，退出模式（失败显式上报原则）
      commentMode.value = false
    })
}

function onToggleComment(): void {
  if (!bridgeReady.value) return
  commentMode.value = !commentMode.value
  if (!commentMode.value) {
    rendererRef.value?.cancelPick?.()
    return
  }
  armPick()
}

// 桥（重）协商完成：评论模式开着时补武装拾取——导航 reset 拒绝在途 pick 后重协商不丢模式
// 承诺；restoreCommentViewState 恢复开态时桥尚未握手，同样经此补武装
watch(bridgeReady, (ready) => {
  if (ready && commentMode.value) armPick()
})

async function submitDraft(body: string): Promise<void> {
  const key = props.artifactKey
  const sel = draftSelection.value
  if (!key || !sel) return
  const cmd: CommentCommand = { type: 'add', key, anchor: sel.anchor, body }
  await executeComment(props.sessionId, cmd)
  draftSelection.value = null
  draftBody.value = ''
  commentMode.value = false
  pickError.value = null
  rendererRef.value?.cancelPick?.()
}

function cancelDraft(): void {
  draftSelection.value = null
  draftBody.value = ''
  commentMode.value = false
  pickError.value = null
  // 与 submitDraft 对称：持续拾取语义下取消草稿必须关断桥端拾取态（否则 crosshair/吞点击残留）
  rendererRef.value?.cancelPick?.()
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
    const key = { sessionId: t.sessionId, providerId: t.providerId, artifactId: t.artifactId }
    if (t.state === 'applying') {
      await executeComment(props.sessionId, { type: 'action', key, threadId: t.threadId, actionId: 'resend' })
    } else {
      await executeComment(props.sessionId, { type: 'deliver', key, threadId: t.threadId })
    }
  }
}

function onRefresh(): void {
  // 刷新按钮只导航一次（BR3 两次导航竞态）：先拉清单——revision 变了由 artifact watch 触发
  // navigate；revision 未变（外部改了文件但还没检出准备就绪）才手动 reload。
  const beforeRev = artifact.value?.revision
  void refreshArtifactsFor(props.sessionId).then(() => {
    if (artifact.value?.revision === beforeRev) rendererRef.value?.reload?.()
  })
  void refreshCommentsFor(props.sessionId, props.artifactKey ?? undefined)
}

function onSwitchArtifact(next: ArtifactRef): void {
  const key: ArtifactKey = { sessionId: next.sessionId, providerId: next.providerId, artifactId: next.artifactId }
  // 视图状态按 (ArtifactKey, owner) 分槽（渲染器自身在卸载时存视口，本组件存 comment-panel 草稿）；
  // 打开走注入端口（零 overlay import）
  openArtifactOverlayViaPort(key, props.sessionId)
}

watch(
  () => [props.sessionId, props.artifactKey?.providerId, props.artifactKey?.artifactId] as const,
  (next, prev) => {
    const changed =
      prev === undefined ||
      next[0] !== prev[0] ||
      next[1] !== prev[1] ||
      next[2] !== prev[2]
    if (changed) {
      activeViewKey = props.artifactKey ? { ...props.artifactKey } : null
      bridgeReady.value = false
      commentMode.value = false
      pickError.value = null
      draftSelection.value = null
      draftBody.value = ''
      anchorResolutions.value = {}
      restoreCommentViewState(activeViewKey)
    }
    void refreshArtifactsFor(props.sessionId)
    void refreshCommentsFor(props.sessionId, props.artifactKey ?? undefined)
    // 挂载即拉取由 immediate watch 覆盖（onMounted 重复调用已删，A3）
  },
  { immediate: true },
)

// A8：多源 getter 数组（Vue 逐元素比较）——原先单 getter 返回新数组字面量恒不等，任一
// 依赖重算（如每次 artifact.list/comment.list 换新引用）即触发锚点解析（每线程
// querySelector + getBoundingClientRect 强制布局）。仅在 revision / 线程数 / 桥就绪
// 三者之一真变时重解析；锚点集合内容变但数量不变的场景（极少数：数量不变且 selector
// 不变）由桥端 selector 命中旧锚点自然承接，与既有行为一致。
watch(
  [() => artifact.value?.revision, () => artifactThreads.value.length, () => bridgeReady.value],
  () => {
    void resolveThreadAnchors()
  },
)

onBeforeUnmount(() => {
  saveCommentViewState()
})
</script>
