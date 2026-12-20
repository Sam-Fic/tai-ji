<!--
  MediaArtifactRenderer —— svg / image 产物渲染器（非桥渲染器）。
  - 经 mediaUrl 端口取 image-source-resolver 产出的 local-file:// URL（远程模式经客户端缓存）；
    CSP img-src 白名单只放行 data:/blob:/local-file:，loopback http 不入 img；
    以 <img> 展示：svg 在 img 上下文不执行脚本（无 same-origin 权限），与 html iframe 同安全取向
  - 滚动位置按 (ArtifactKey, owner='renderer') 恢复；reload 重解析（revision 变化重拉，revision 作 cache-buster）
-->
<template>
  <div class="flex h-full min-h-0 flex-col" :data-testid="`artifact-media-renderer-${artifact.kind}`">
    <div v-if="state.kind === 'error'" class="p-3 text-[length:var(--text-xs)] text-danger" data-testid="artifact-renderer-error">
      {{ t('panel.artifact.renderFailed', { reason: state.reason }) }}
    </div>
    <div v-else-if="state.kind !== 'ready'" class="p-3 text-[length:var(--text-xs)] text-neutral-mid" data-testid="artifact-renderer-loading">
      {{ t('panel.artifact.loading') }}
    </div>
    <div v-else ref="scrollRef" class="min-h-0 flex-1 overflow-auto bg-white" data-testid="artifact-media-scroll" @scroll="onScroll">
      <div :style="widthStyle" class="mx-auto">
        <!-- C5：max-h-screen + object-contain 防超大图把布局高度撑到视口外（限高后等比缩放）；
             decoding=async 让解码不阻塞主线程渲染。不动 widthStyle（target 宽度逻辑保持） -->
        <img
          :src="state.url"
          :alt="artifact.title ?? artifact.artifactId"
          class="block max-h-screen max-w-full object-contain"
          decoding="async"
          data-testid="artifact-media-img"
          @load="onImageLoad"
          @error="onImageError"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { ArtifactKey, ArtifactRef } from '@zhushanwen/extension-protocol'
import { getViewState, setViewState } from '@taiji/core/domain/artifact'
import { resolveArtifactRendererMediaUrl } from './ports'
import { ARTIFACT_TARGET_WIDTHS } from './registry'

const props = defineProps<{ artifact: ArtifactRef }>()
const { t } = useI18n()
const scrollRef = ref<HTMLElement | null>(null)
const state = ref<{ kind: 'loading' } | { kind: 'ready'; url: string } | { kind: 'error'; reason: string }>({ kind: 'loading' })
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

const widthStyle = computed(() => {
  const target = props.artifact.target ?? 'desktop'
  const width = ARTIFACT_TARGET_WIDTHS[target]
  return width === null ? { width: '100%' } : { width: `${width}px`, maxWidth: '100%' }
})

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

function onImageLoad(): void {
  tryRestoreScroll()
}

function onImageError(): void {
  state.value = { kind: 'error', reason: 'load_failed' }
}

async function reload(): Promise<void> {
  const token = ++loadToken
  state.value = { kind: 'loading' }
  scrollRestored = false
  const res = await resolveArtifactRendererMediaUrl(props.artifact)
  if (token !== loadToken) return
  if (!res.ok) {
    state.value = { kind: 'error', reason: res.reason }
    return
  }
  // revision 作 cache-buster（local-file 直通 URL 内容可变；远程缓存 URL 本就内容寻址，附加无害）
  const sep = res.url.includes('?') ? '&' : '?'
  state.value = { kind: 'ready', url: `${res.url}${sep}r=${encodeURIComponent(props.artifact.revision)}` }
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
