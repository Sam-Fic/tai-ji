<!-- FilesPanel —— 统一「文件」一级 tab 内容骨架（doc/detail 合并承接）。占位式骨架：
     按 per-session 瞬态参数分流——有 selectedCommandName 时渲染 CommandDocPanel（doc 条目），
     否则渲染 DetailPane（文件条目，detailFilePath 由 DetailPane/useDetailPane 消费）。
     完整统一文件面板（二级 tab 条/预览头/frontmatter 展示）由 git-files-panel 枝补齐。 -->
<template>
  <CommandDocPanel v-if="hasCommandDoc" :session-id="sessionId" />
  <DetailPane v-else :session-id="sessionId" />
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent } from 'vue'
import { selectedCommandName } from '@taiji/core/domain/drawer'
import CommandDocPanel from '@/components/panel/CommandDocPanel.vue'
import AsyncErrorFallback from '@/components/ui/AsyncErrorFallback.vue'
import { createLazyChunkRetry } from '@/components/ui/lazy-chunk-retry'

defineProps<{
  /** drawer 所属 panel 的 session（向 CommandDocPanel/DetailPane 透传） */
  sessionId: string | null
}>()

const hasCommandDoc = computed(() => selectedCommandName.value !== null && selectedCommandName.value !== '')

// DetailPane 懒加载（D-8 §3.3 边界判据：重依赖 DiffView 等专属依赖，首次激活才拉 chunk）。
// 错误兜底（§3.5）：装载失败直接进错误态（createLazyChunkRetry 薄层；自动重试已删）。
const detailRetryState = createLazyChunkRetry(() => import('@/components/panel/DetailPane.vue'))
const DetailPane = defineAsyncComponent({
  loader: detailRetryState.loader,
  loadingComponent: AsyncErrorFallback,
  errorComponent: AsyncErrorFallback,
  delay: 200,
  onError: detailRetryState.onError,
})
</script>
