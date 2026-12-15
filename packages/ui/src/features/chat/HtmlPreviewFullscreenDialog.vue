<!--
  HtmlPreviewFullscreenDialog —— html-preview 内联容器的全屏预览 Dialog。

  形态：复用 ui Dialog 原语（遮罩 + Esc 关闭 + 焦点圈定 + sr-only 标题/描述），头部条
  （文件名 + 大小 + 刷新 + 在浏览器打开 + 关闭）+ iframe 占满剩余视口。iframe 与内联容器
  同一 local-file src；父容器在打开瞬间卸载内联 iframe（开侧单实例），关侧退出过渡窗
  内两 iframe 短暂共存（取舍见父容器文件头）。

  安全不变量与内联容器同源：容器 DOM 由 Vue 模板产出（不经 v-html / 信任槽），iframe
  sandbox 单权限 allow-scripts（opaque origin，不给 allow-same-origin / allow-top-navigation /
  allow-popups / allow-forms）。bg-white = 内容语义色例外（iframe 是用户 HTML 的浏览器式
  画布，白底对齐浏览器默认行为，同内联容器条款）。

  纯展示组件：打开态 / src / 文案 / 错误由父容器持有（状态单一事实源在父），动作经 emit
  回父（refresh / open-in-browser）；本组件不消费 ChatViewDeps，也不自行发起任何 RPC。
-->
<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent
      hide-close
      data-testid="html-preview-fullscreen-dialog"
      class="flex h-[92vh] w-[95vw] max-w-[95vw] flex-col gap-0 overflow-hidden p-0"
    >
      <DialogTitle class="sr-only">{{ t('panel.htmlPreview.fullscreenTitle') }}</DialogTitle>
      <DialogDescription class="sr-only">{{ t('panel.htmlPreview.fullscreenDesc') }}</DialogDescription>
      <div class="flex items-center gap-2 border-b border-border bg-surface-2 px-3 py-2">
        <FileCode2 class="size-3.5 shrink-0 text-info" />
        <span
          class="min-w-0 flex-1 truncate font-mono text-[length:var(--text-xs)] text-neutral-fg"
          data-testid="html-preview-fullscreen-name"
        >{{ name }}</span>
        <span
          class="shrink-0 text-[length:var(--text-2xs)] text-neutral-dim"
          data-testid="html-preview-fullscreen-size"
        >{{ sizeText }}</span>
        <div class="flex shrink-0 items-center gap-0.5">
          <Button
            variant="ghost"
            size="sm"
            class="h-6 w-6 rounded-sm p-0"
            :title="t('panel.htmlPreview.refresh')"
            data-testid="html-preview-fullscreen-refresh"
            @click="emit('refresh')"
          >
            <RefreshCw class="size-3.5 text-neutral-dim" />
          </Button>
          <Button
            v-if="openInBrowserAvailable"
            variant="ghost"
            size="sm"
            class="h-6 w-6 rounded-sm p-0"
            :title="t('panel.htmlPreview.openInBrowser')"
            :disabled="opening"
            data-testid="html-preview-fullscreen-open-browser"
            @click="emit('open-in-browser')"
          >
            <ExternalLink class="size-3.5 text-neutral-dim" />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            class="h-6 w-6 rounded-sm p-0"
            :title="t('panel.htmlPreview.closeFullscreen')"
            data-testid="html-preview-fullscreen-close"
            @click="emit('update:open', false)"
          >
            <X class="size-3.5 text-neutral-dim" />
          </Button>
        </div>
      </div>
      <div
        v-if="openError"
        class="border-b border-border px-3 py-1 text-[length:var(--text-2xs)] text-danger"
        data-testid="html-preview-fullscreen-open-error"
      >{{ openError }}</div>
      <iframe
        v-if="src"
        data-testid="html-preview-fullscreen-frame"
        class="block min-h-0 w-full flex-1 border-0 bg-white"
        sandbox="allow-scripts"
        :src="src"
        title="html-preview"
      />
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { ExternalLink, FileCode2, RefreshCw, X } from '@lucide/vue'
import { Button } from '../../primitives/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../primitives/dialog'

const { t } = useI18n()

defineProps<{
  /** Dialog 打开态（父容器持有，v-model:open 双向） */
  open: boolean
  /** iframe src（与内联容器同一 local-file URL；undefined = 不挂载 iframe——降级/刷新竞态） */
  src?: string
  /** 头部条文件名（basename） */
  name: string
  /** 头部条大小文案（预检 size；空串 = 不显示） */
  sizeText: string
  /** 「在浏览器打开」失败文案（null = 无错误） */
  openError: string | null
  /** 打开能力是否可用（false → 按钮隐藏） */
  openInBrowserAvailable: boolean
  /** 「在浏览器打开」在途锁（按钮禁用态） */
  opening: boolean
}>()

const emit = defineEmits<{
  'update:open': [value: boolean]
  refresh: []
  'open-in-browser': []
}>()
</script>
