<!--
  MarkdownArtifactRenderer —— markdown 产物渲染器（非桥渲染器：anchorKinds / bridgeCapabilities 均为空）。
  - 内容经 content 端口读取（core readArtifactSource → UTF-8）；无端口注入 → 显式错误态
  - 渲染经 renderMarkdown（sanitize 分通道唯一出口）；滚动位置按 (ArtifactKey, owner='renderer') 恢复
  - 无 pick / resolveAnchors：评论模式对非 DOM 锚点渲染器不启用（ArtifactPane 以 bridgeReady 门控）
-->
<template>
  <div class="flex h-full min-h-0 flex-col" data-testid="artifact-markdown-renderer">
    <div v-if="state.kind === 'error'" class="p-3 text-[length:var(--text-xs)] text-danger" data-testid="artifact-renderer-error">
      {{ t('panel.artifact.renderFailed', { reason: state.reason }) }}
    </div>
    <div v-else-if="state.kind !== 'ready'" class="p-3 text-[length:var(--text-xs)] text-neutral-mid" data-testid="artifact-renderer-loading">
      {{ t('panel.artifact.loading') }}
    </div>
    <div v-else ref="scrollRef" class="min-h-0 flex-1 overflow-auto bg-white px-4 py-3" data-testid="artifact-markdown-scroll" @scroll="onScroll">
      <div class="mx-auto w-full max-w-[860px]">
        <!-- eslint-disable-next-line vue/no-v-html -- html 来自 renderMarkdown（markdown-sanitize 分通道净化唯一出口，可信段摘出-回填 + 用户内容白名单），仅此受控点放开 -->
        <div class="md-render select-text" data-testid="artifact-markdown-body" v-html="state.html" />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { ArtifactKey, ArtifactRef } from '@zhushanwen/extension-protocol'
import { getViewState, setViewState } from '@taiji/core/domain/artifact'
import { renderMarkdown } from '../chat/markdown'
import { resolveArtifactRendererContent } from './ports'
import { getCachedMarkdownHtml, putCachedMarkdownHtml } from './markdown-render-cache'

const props = defineProps<{ artifact: ArtifactRef }>()
const { t } = useI18n()
const scrollRef = ref<HTMLElement | null>(null)
const state = ref<{ kind: 'loading' } | { kind: 'ready'; html: string } | { kind: 'error'; reason: string }>({ kind: 'loading' })
let loadToken = 0

type RendererViewState = { scrollTop: number }
function artifactKey(): ArtifactKey {
  // ArtifactKey 三元组贯穿视图状态槽（T7）：providerId 取产物本体（硬编码 'file' 会在非 file
  // provider 产出同 kind 产物时串视图状态槽）
  return { sessionId: props.artifact.sessionId, providerId: props.artifact.providerId, artifactId: props.artifact.artifactId }
}
const savedView = getViewState<RendererViewState>(props.artifact.sessionId, artifactKey(), 'renderer')
let lastScrollTop = typeof savedView?.scrollTop === 'number' ? savedView.scrollTop : 0
let scrollRestored = false

function onScroll(): void {
  const el = scrollRef.value
  if (!el) return
  lastScrollTop = el.scrollTop
}

function tryRestoreScroll(): void {
  if (scrollRestored) return
  const el = scrollRef.value
  if (!el || state.value.kind !== 'ready') return
  if (lastScrollTop <= 0) {
    el.scrollTop = 0
    scrollRestored = true
    return
  }
  const maxScroll = el.scrollHeight - el.clientHeight
  if (maxScroll <= 0 || maxScroll < lastScrollTop) return
  el.scrollTop = lastScrollTop
  scrollRestored = true
}

function saveScrollView(): void {
  setViewState(props.artifact.sessionId, artifactKey(), 'renderer', { scrollTop: lastScrollTop })
}

async function reload(): Promise<void> {
  const token = ++loadToken
  const a = props.artifact
  // A11/B5：同 (session, artifact, revision) 命中直接复用已净化 HTML（零读零渲染，revision
  // 内容寻址）；miss 走原路径并在渲染成功后入缓存。命中不置 loading（无中间闪烁），DOM
  // 结构不变（同一 v-html 通道）。
  const cached = getCachedMarkdownHtml(a.sessionId, a.providerId, a.artifactId, a.revision)
  if (cached !== undefined) {
    state.value = { kind: 'ready', html: cached }
    scrollRestored = false
    return
  }
  state.value = { kind: 'loading' }
  scrollRestored = false
  const res = await resolveArtifactRendererContent(a)
  if (token !== loadToken) return
  if (!res.ok) {
    state.value = { kind: 'error', reason: res.reason }
    return
  }
  try {
    const html = await renderMarkdown(res.content)
    if (token !== loadToken) return
    state.value = { kind: 'ready', html }
    putCachedMarkdownHtml(a.sessionId, a.providerId, a.artifactId, a.revision, html)
  } catch {
    if (token !== loadToken) return
    state.value = { kind: 'error', reason: 'render_failed' }
  }
}

watch(() => props.artifact.revision, () => { void reload() })
onMounted(() => { void reload() })
onUnmounted(() => { saveScrollView() })

defineExpose({
  reload: () => { void reload() },
  saveView: () => { saveScrollView() },
  restoreScroll: () => { tryRestoreScroll() },
})
</script>
