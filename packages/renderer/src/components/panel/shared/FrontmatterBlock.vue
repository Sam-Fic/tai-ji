<!--
  FrontmatterBlock —— Markdown frontmatter 特别展示共用件（drawer-restyle F16/E7）。

  CommandDocPanel（SKILL.md 文档条目）与 DetailPane（文件 Markdown 预览）同源消费：
  - fm-block：头部 mono 3xs uppercase「FRONTMATTER」+ 复制整段；
  - kv-grid fm-grid：键值行逐行展示 + 每行单独复制钮；
  - 复制反馈复用 useCopy（剪贴板 + copied 图标态）。
  解析结果由调用方经 parseFrontmatter（lib/frontmatter）传入——本组件不重复解析。
-->
<template>
  <div
    data-testid="fm-block"
    class="fm-block mb-3 overflow-hidden rounded-[var(--radius-sm)] border border-border bg-surface"
  >
    <!-- 头行（方案 C G7：PaneHead 原语承载，44px；旧 30px uppercase 头退役——
         G12 chrome 标签统一 mono 正常大小写，10px → 12px 档） -->
    <PaneHead test-id="fm-head" class="bg-bg-input">
      <span class="font-mono text-[length:var(--text-xs)] text-neutral-dim">{{ t('panel.command.frontmatter') }}</span>
      <template #actions>
        <Button
          variant="ghost"
          data-testid="fm-copy-all"
          class="h-6 w-6 rounded-[var(--radius-xs)] p-0 text-neutral-dim hover:text-neutral-fg"
          :title="t('panel.command.copyFrontmatter')"
          :aria-label="t('panel.command.copyFrontmatter')"
          @click="copy(frontmatter, COPY_ALL_FEEDBACK_KEY)"
        >
          <Check v-if="copied === COPY_ALL_FEEDBACK_KEY" class="size-3.5 text-accent" />
          <Copy v-else class="size-3.5" />
        </Button>
      </template>
    </PaneHead>
    <div data-testid="fm-grid" class="kv-grid fm-grid grid grid-cols-1">
      <div
        v-for="(entry, index) in entries"
        :key="`${entry.key}-${index}`"
        data-testid="fm-row"
        class="flex items-start gap-3 border-b border-hairline px-3 py-1.5 last:border-b-0"
      >
        <span class="w-24 shrink-0 break-all font-mono text-[length:var(--text-xs)] text-neutral-mid">{{ entry.key }}</span>
        <span
          class="min-w-0 flex-1 whitespace-pre-wrap break-words text-[length:var(--text-xs)] leading-[1.55] text-neutral-fg"
          :title="entry.value"
        >{{ entry.value }}</span>
        <Button
          variant="ghost"
          data-testid="fm-row-copy"
          class="size-6 shrink-0 rounded-[var(--radius-xs)] p-0 text-neutral-dim hover:text-neutral-fg"
          :title="t('panel.command.copyField', { key: entry.key })"
          :aria-label="t('panel.command.copyField', { key: entry.key })"
          @click="copy(rowCopyText(entry), rowFeedbackKey(index))"
        >
          <Check v-if="copied === rowFeedbackKey(index)" class="size-3.5 text-accent" />
          <Copy v-else class="size-3.5" />
        </Button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { Copy, Check } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { PaneHead } from '@taiji/ui'
import { useCopy } from '@/composables/useCopy'
import type { FrontmatterEntry } from '@/lib/frontmatter'

/** copy-all 回显键（NUL 前缀独立命名空间，不与任何行键撞） */
const COPY_ALL_FEEDBACK_KEY = '\u0000all'

/** 行复制回显键按索引隔离（同名 key 重复行各自独立回显） */
function rowFeedbackKey(index: number): string {
  return `\u0000row:${index}`
}

function rowCopyText(entry: FrontmatterEntry): string {
  return `${entry.key}: ${entry.value}`
}

defineProps<{
  /** 完整 frontmatter 块（含围栏，复制整段用） */
  frontmatter: string
  /** parseFrontmatter 产出的顶层键值列表（重复同名 key 按项序索引分隔） */
  entries: FrontmatterEntry[]
}>()

const { t } = useI18n()
const { copied, copy } = useCopy()
</script>
