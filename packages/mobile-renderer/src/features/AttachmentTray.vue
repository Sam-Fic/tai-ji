<script setup lang="ts">
// AttachmentTray —— 附件 tray（r2-s3 G6，spec §10.13：badge 行单行横滚不推离输入框；
// 图标 + 文件名 + 右侧 x；上传中加载态；失败内联错误 + 重试/删除）。
// 折叠态（Composer 预览行下）与浮层态（InputOverlay 底部）同一组件——状态同步由
// attachments 模块 per-session Map 单源承载（两宿主零副本）。
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Image as ImageIcon, X, LoaderCircle, TriangleAlert } from '@lucide/vue'
import { attachmentsOf, removeAttachment, type AttachmentEntry } from '../shell/attachments'

const props = defineProps<{ sessionId: string }>()

const { t } = useI18n()

const attachments = computed(() => attachmentsOf(props.sessionId).value)

function onRemove(a: AttachmentEntry): void {
  void removeAttachment(props.sessionId, a.id)
}

/** 失败条目移除/移除重试（File 句柄不可持久——上传失败重试的诚实形态 = 移除后由宿主重新选择；
 *  移除失败条目保留 fileName，同入口真重发 runtime 删除 RPC——mobile 债务 W2） */
function onRemoveFailed(a: AttachmentEntry): void {
  void removeAttachment(props.sessionId, a.id)
}
</script>

<template>
  <div
    v-if="attachments.length > 0"
    class="flex shrink-0 gap-1.5 overflow-x-auto px-3 py-1"
    data-testid="mobile-attachment-tray"
  >
    <div
      v-for="a in attachments"
      :key="a.id"
      class="flex shrink-0 items-center gap-1 rounded-md border border-neutral-line bg-surface px-1.5 py-1 text-xs"
      :data-testid="`mobile-attachment-${a.id}`"
    >
      <ImageIcon v-if="a.state !== 'failed'" class="size-3.5 shrink-0 text-neutral-mid" />
      <TriangleAlert v-else class="size-3.5 shrink-0 text-danger" />
      <span class="max-w-[120px] truncate text-neutral-fg" :title="a.name">{{ a.name }}</span>
      <LoaderCircle v-if="a.state === 'uploading' || a.state === 'removing'" class="size-3 shrink-0 animate-spin text-neutral-mid" data-testid="mobile-attachment-uploading" />
      <span
        v-if="a.state === 'failed'"
        class="truncate text-danger"
        :title="a.error"
        data-testid="mobile-attachment-error"
      >{{ a.error ? `${t('mobile.attachment.failed')}: ${a.error}` : t('mobile.attachment.failed') }}</span>
      <!-- taste:allow-native-button 同上（失败行内嵌重试钮） -->
      <button
        v-if="a.state === 'failed'"
        type="button"
        class="flex items-center rounded p-0.5 text-danger hover:opacity-80"
        :data-testid="`mobile-attachment-retry-${a.id}`"
        :aria-label="t('mobile.attachment.retry')"
        @click="onRemoveFailed(a)"
      >
        {{ t('mobile.attachment.retry') }}
      </button>
      <!-- taste:allow-native-button badge 行内嵌 icon 钮（列表项内悬浮钮不可入 Button 内层——DirSelectPopover 先例） -->
      <button
        type="button"
        class="flex items-center rounded p-0.5 text-neutral-mid hover:text-neutral-fg disabled:opacity-40"
        :data-testid="`mobile-attachment-remove-${a.id}`"
        :aria-label="t('mobile.attachment.remove')"
        :disabled="a.state === 'removing'"
        @click="onRemove(a)"
      >
        <X class="size-3" />
      </button>
    </div>
  </div>
</template>
