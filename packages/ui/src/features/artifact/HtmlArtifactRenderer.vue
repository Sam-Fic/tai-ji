<!--
  HtmlArtifactRenderer —— 默认 HTML / deck 渲染器（iframe 桥适配器）。
  - sandbox="allow-scripts" 单权限（不含同源权限）
  - 每次导航经 core randomUuid() 生成 loadId（禁直调 crypto.randomUUID）
  - URL = 注入点票据 URL + bridge=1&revision&loadId
  - 桥未握手显示「尚未协商」；高度来自 content-size notify
-->
<template>
  <div class="flex h-full min-h-0 flex-col" data-testid="artifact-html-renderer">
    <div v-if="bridge.status.value !== 'ready'" class="flex items-center gap-2 border-b border-hairline px-3 py-1 text-[length:var(--text-2xs)] text-neutral-mid">
      <span data-testid="artifact-bridge-unnegotiated">{{ t('panel.artifact.bridgeUnnegotiated') }}</span>
    </div>
    <div v-if="urlState.kind === 'error'" class="p-3 text-[length:var(--text-xs)] text-danger" data-testid="artifact-renderer-error">
      {{ urlState.message }}
    </div>
    <div v-else-if="urlState.kind !== 'ready'" class="p-3 text-[length:var(--text-xs)] text-neutral-mid" data-testid="artifact-renderer-loading">
      {{ t('panel.artifact.loading') }}
    </div>
    <div v-else ref="scrollRef" class="min-h-0 flex-1 overflow-auto bg-white" data-testid="artifact-renderer-scroll" @scroll="onScroll">
      <div :style="widthStyle" class="mx-auto">
        <iframe
          ref="iframeRef"
          :src="urlState.url"
          sandbox="allow-scripts"
          class="block w-full border-0 bg-white"
          :style="{ height: `${bridge.height.value}px` }"
          :data-load-id="loadId"
          data-testid="artifact-renderer-iframe"
          :title="artifact.title ?? artifact.artifactId"
          @load="onIframeLoad"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AnchorResolution, AnchorResolveItem, AnchorSelection, ArtifactKey, ArtifactRef, BridgeCapability } from '@zhushanwen/extension-protocol'
import { randomUuid } from '@taiji/core'
import { getViewState, setViewState } from '@taiji/core/domain/artifact'
import { resolveArtifactRendererUrl } from './ports'
import { useArtifactBridge } from './useArtifactBridge'
import { ARTIFACT_TARGET_WIDTHS } from './registry'

const props = defineProps<{
  artifact: ArtifactRef
}>()

const emit = defineEmits<{
  'bridge-ready': [ready: boolean]
}>()

const { t } = useI18n()
const iframeRef = ref<HTMLIFrameElement | null>(null)
const scrollRef = ref<HTMLElement | null>(null)
const loadId = ref<string>(randomUuid())
const revision = computed(() => props.artifact.revision)
const artifactId = computed(() => props.artifact.artifactId)

const bridge = useArtifactBridge({
  iframe: () => iframeRef.value,
  artifactId: () => artifactId.value,
  revision: () => revision.value,
  loadId: () => loadId.value,
  onHello: () => emit('bridge-ready', true),
})

const urlState = ref<{ kind: 'loading' } | { kind: 'ready'; url: string } | { kind: 'error'; message: string }>({ kind: 'loading' })
let navToken = 0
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
  if (!el || urlState.value.kind !== 'ready') return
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

const widthStyle = computed(() => {
  const target = props.artifact.target ?? 'desktop'
  const width = ARTIFACT_TARGET_WIDTHS[target]
  return width === null ? { width: '100%' } : { width: `${width}px`, maxWidth: '100%' }
})

function onWindowMessage(ev: MessageEvent): void {
  bridge.handleMessage(ev)
}

async function navigate(): Promise<void> {
  const myToken = ++navToken
  const myLoadId = randomUuid()
  bridge.reset()
  emit('bridge-ready', false)
  loadId.value = myLoadId
  urlState.value = { kind: 'loading' }
  const res = await resolveArtifactRendererUrl(props.artifact, props.artifact.revision, myLoadId)
  if (myToken !== navToken) return // 导航边沿：陈旧解析结果整体丢弃（不留 loadId/URL 错配）
  if (res.ok) urlState.value = { kind: 'ready', url: res.url }
  else urlState.value = { kind: 'error', message: res.reason }
}

function onIframeLoad(): void {
  // hello 由产物脚本主动发；load 只作 URL 就绪后的观察点（不判死、不设超时）
  void nextTick().then(tryRestoreScroll)
}

function reload(): void {
  void navigate()
}

// 多源 getter 数组（Vue 逐元素比较）：单 getter 返回数组字面量时，任一依赖（含 props.artifact 对象本身）重算即触发重导航；
// 切回产物后清单刷新换新 artifact 对象时的多余 navigate 会把 urlState 设回 loading 摧毁滚动容器（已恢复的 scrollTop 归 0，HS4）
watch(
  [() => props.artifact.artifactId, () => props.artifact.revision],
  () => {
    void navigate()
  },
)

watch(
  [() => bridge.height.value, () => bridge.status.value, () => urlState.value.kind],
  () => {
    void nextTick().then(tryRestoreScroll)
  },
)

onMounted(() => {
  window.addEventListener('message', onWindowMessage)
  void navigate()
  void nextTick().then(tryRestoreScroll)
})

onUnmounted(() => {
  saveScrollView()
  window.removeEventListener('message', onWindowMessage)
  bridge.dispose()
})

defineExpose({
  kind: computed(() => props.artifact.kind),
  anchorKinds: ['element'] as const,
  bridgeCapabilities: ['content-size', 'selection', 'anchors'] as readonly BridgeCapability[],
  pick: (): Promise<AnchorSelection> => bridge.pick(),
  cancelPick: (): void => bridge.cancelPick(),
  resolveAnchors: (items: readonly AnchorResolveItem[], ctx: { currentRevision: string }): Promise<AnchorResolution[]> =>
    bridge.resolveAnchors(items, ctx),
  highlight: (selector: string | null): void => bridge.highlight(selector),
  reload,
  bridgeStatus: bridge.status,
  negotiated: bridge.negotiated,
})
</script>
