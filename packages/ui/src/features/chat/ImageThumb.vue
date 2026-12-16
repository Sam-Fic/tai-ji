<template>
  <!--
    展示组件 · user 气泡内 image segment 的缩略图（W2-image-history-render P2-a）。
    - 正常态：img 直载解析器 URL（remote-host-parity E15：远程模式经 readBinary 拉取缓存，
      本地模式 local-file:// 直载——main.ts protocol.handle 注册），120x80 object-cover 缩略。
    - 降级态（path 空 / 加载失败 / 重拉不可用）：绿色 badge（与 file badge 同色系），
      ImageIcon + basename，保持 user 气泡内 badge 视觉一致。
    独立子组件：Turn.vue template 已近 400 行上限，不可内联（AGENTS.md 行数约束）。
  -->
  <span class="image-chip-badge inline-flex items-center">
    <img
      v-if="!failed && path"
      :src="thumbSrc"
      :alt="displayName"
      loading="lazy"
      decoding="async"
      class="image-thumb mr-1 max-w-[120px] max-h-[80px] rounded-md border border-neutral-dim object-cover align-middle"
      @error="onError"
    />
    <!-- 降级 badge：复用 file badge 的绿色 token + 间距/字号（Turn.vue:82-96），视觉同族。
         inline svg 改用 @lucide/vue ImageIcon（与 DetailPane 降级占位同图标，前端规范 #2 禁 emoji）。 -->
    <span
      v-else
      class="image-fallback-badge mr-1 inline-flex items-center gap-1 rounded-sm bg-[var(--success-soft)] px-1.5 py-px font-mono text-[length:var(--text-sm)] font-medium leading-[1.4] text-success"
      style="vertical-align: middle"
    >
      <ImageIcon class="size-[12px] shrink-0" />
      <span class="chip-label">{{ displayName }}</span>
    </span>
  </span>
</template>

<script setup lang="ts">
import { computed, inject, ref, watch } from 'vue'
import { Image as ImageIcon } from '@lucide/vue'
import { localFileUrl } from '@taiji/shared'
import { ChatViewDepsKey, type ChatViewDeps } from './chat-view-deps'

/**
 * image segment 缩略图 props。
 * - path：图片路径（远程模式 = 主机路径经解析器拉取；本地模式 = local-file:// 直载）。
 * - displayName：用户可读名（降级 badge 展示用 + img 的 alt；与 Segment image.displayName 对齐）。
 * - sessionId：解析器分区键（remote-host-parity E15）；缺省（旧调用方/测试壳）→
 *   保持既有 localFileUrl 直拼行为（零回归）。
 */
const props = defineProps<{
  path: string
  displayName: string
  sessionId?: string
}>()

// deps 可选注入（ImageThumb 可能在无 provide 作用域的测试壳独立渲染）：无 deps → 直拼回退
const deps = inject<ChatViewDeps | undefined>(ChatViewDepsKey, undefined)

/** 图片加载失败标志（onerror 置 true 走降级 badge）。path 变化时重置。 */
const failed = ref(false)

/** 解析器产出的 URL（远程模式异步拉取后填充；本地模式与直拼同值）。 */
const resolvedSrc = ref<string | null>(null)

/**
 * 图片 URL：解析器单点（E15）——本地模式直通 localFileUrl；远程模式 resolveImageSrc
 * 拉取后填充 resolvedSrc；解析器未装配（deps 缺位/无 sessionId）→ 回退直拼（既有行为）。
 */
const thumbSrc = computed(
  () => resolvedSrc.value ?? deps?.lookupImageSrc?.(props.sessionId, props.path) ?? localFileUrl(props.path),
)

watch(
  () => [props.sessionId, props.path] as const,
  async ([sid, path]) => {
    resolvedSrc.value = null
    failed.value = false
    if (!sid || !path || !deps?.resolveImageSrc) return
    const url = await deps.resolveImageSrc(sid, path)
    if (url) resolvedSrc.value = url
  },
  { immediate: true },
)

/** img onerror：白名单 403 / 文件损坏 → 降级 badge，并触发 F20 重拉（成功则恢复显示）。 */
async function onError(): Promise<void> {
  failed.value = true
  const sid = props.sessionId
  if (!sid || !props.path || !deps?.resolveImageSrc) return
  const url = await deps.resolveImageSrc(sid, props.path, { repull: true })
  if (url) {
    resolvedSrc.value = url
    failed.value = false
  }
}
</script>
