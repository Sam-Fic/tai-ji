<script setup lang="ts">
// AttachmentBadge —— 输入框内附件 badge（P3-6 抽取：Composer 预览行与 InputOverlay 输入框
// 内逐字重复的「图标 + 文件名 + ×移除」单条收编为单组件；数据 = attachments 模块
// AttachmentEntry（#112 per-session 分区），图标/转圈/移除语义与 tray 同源同形态，
// 宿主只传条目 + testid 前缀，移除经 emit 回宿主壳层写口（removeAttachment）。
import { useI18n } from 'vue-i18n'
import { Image as ImageIcon, LoaderCircle, TriangleAlert, X } from '@lucide/vue'
import type { AttachmentEntry } from '../shell/attachments'

const props = defineProps<{
  /** 附件条目（attachments 模块条目原样透传；状态图标/移除禁用由 entry.state 驱动） */
  entry: AttachmentEntry
  /** testid 前缀（宿主观测通道：根 = `<prefix>-<id>`，移除钮 = `<prefix>-remove-<id>`——
   *  两宿主前缀不同（mobile-preview-attachment / mobile-input-attachment），显式 prop 而非
   *  attrs 透传，保持既有 testid 契约不变） */
  testidPrefix: string
  /** 紧凑态（InputOverlay 紧凑模式消费）：文件名占宽收窄——横滚单行形态下每条让出更多可视宽 */
  compact?: boolean
}>()

const emit = defineEmits<{ (e: 'remove', id: string): void }>()

const { t } = useI18n()
</script>

<template>
  <span
    class="flex shrink-0 items-center gap-1 rounded-md border border-neutral-line bg-surface px-1.5 py-1 text-xs"
    :data-testid="`${props.testidPrefix}-${props.entry.id}`"
  >
    <ImageIcon v-if="props.entry.state !== 'failed'" class="size-3.5 shrink-0 text-neutral-mid" />
    <TriangleAlert v-else class="size-3.5 shrink-0 text-danger" />
    <span class="truncate" :class="props.compact ? 'max-w-[64px]' : 'max-w-[96px]'" :title="props.entry.name">{{ props.entry.name }}</span>
    <LoaderCircle
      v-if="props.entry.state === 'uploading' || props.entry.state === 'encoding' || props.entry.state === 'sending' || props.entry.state === 'removing'"
      class="size-3 shrink-0 animate-spin text-neutral-mid"
    />
    <!-- taste:allow-native-button badge 行内嵌移除 icon 钮（列表项内悬浮钮不可入 Button 内层——DirSelectPopover 先例；after 伪元素外扩点击热区至 ≥44px，视觉 24px 形态不变同 meta chip 先例） -->
    <button
      type="button"
      class="relative flex h-6 w-6 shrink-0 items-center justify-center rounded text-neutral-mid after:absolute after:-inset-2.5 after:content-[''] hover:text-neutral-fg disabled:opacity-40"
      :data-testid="`${props.testidPrefix}-remove-${props.entry.id}`"
      :aria-label="t('mobile.attachment.remove')"
      :disabled="props.entry.state === 'removing'"
      @click.stop="emit('remove', props.entry.id)"
    >
      <X class="size-3" />
    </button>
  </span>
</template>
