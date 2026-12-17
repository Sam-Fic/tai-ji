<script setup lang="ts">
/**
 * DirectoryBrowserDialog —— 远程模式自绘目录浏览器（remote-host-parity F1/F2/F5，桌面）。
 *
 * 外观与交互基准 = docs/remote-host-parity/baseline/remote-dir-browser-demo.html（分区：
 * 标题 + 主机徽标 / 面包屑 / 快捷行（主目录 · 默认会话目录 · 最近）/ 路径输入（↑ 向上 +
 * 主机前缀 + 回车跳转）/ 错误条（重试 + 返回上级）/ 目录列表（隐藏目录淡显 + 大小）/
 * 底部选中路径 + 取消/确认）。桌面专用组件落 renderer（跨端共享需求由移动壳另建 Sheet）。
 *
 * 数据源 = useDirectoryBrowser（core 域 RPC：file.listDir / workspace.defaultSessionDir /
 * workspace.listRecent）。选中语义 = 当前所在目录（demo 基准，VS Code 打开文件夹同款）。
 * 挂载点 = Landing（flow state==='dir-browser' 时挂载）；确认 → flow.confirmDirBrowser
 * （写 pendingCwd + F6 record 分流），取消/Esc/点外 → flow.closeOverlay()。
 */
import { computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertCircle, ArrowUp, ChevronRight, FileText, Folder, FolderOpen, House, LoaderCircle, Clock, X } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { sizeLabel, useDirectoryBrowser } from '@/composables/features/new-task/useDirectoryBrowser'

const props = defineProps<{ initialPath?: string }>()
const emit = defineEmits<{
  (e: 'confirm', payload: { cwd: string }): void
  (e: 'cancel'): void
}>()

const { t } = useI18n()
const browser = useDirectoryBrowser(props.initialPath)

const {
  hostname,
  currentPath,
  sortedEntries,
  truncated,
  loading,
  error,
  pathInput,
  defaultDir,
  recents,
  crumbs,
  isHidden,
  submitPath,
  goUp,
  enterEntry,
  retry,
  errorUp,
  open,
} = browser

const atRoot = computed(() => currentPath.value === '/')

function onConfirm(): void {
  if (currentPath.value.length === 0) return
  emit('confirm', { cwd: currentPath.value })
}

/** reka Dialog update:open（Esc / 点外）→ 取消出口（与取消按钮同一 emit） */
function onOpenChange(open_: boolean): void {
  if (!open_) emit('cancel')
}

onMounted(open)
</script>

<template>
  <Dialog :open="true" @update:open="onOpenChange">
    <DialogContent
      data-testid="directory-browser"
      class="flex max-h-[80vh] w-[600px] max-w-[92vw] flex-col gap-0 overflow-hidden p-0"
      :hide-close="true"
      @keydown.esc="emit('cancel')"
    >
      <!-- ── 头部：标题 + 主机徽标 + 关闭（demo dlg-head 分区）── -->
      <div class="flex items-center gap-2.5 border-b border-hairline px-4 pb-3 pt-3.5">
        <FolderOpen class="size-4 shrink-0 text-neutral-dim" />
        <span class="text-[length:var(--text-sm)] font-semibold text-neutral-fg">
          {{ t('dirBrowser.title') }}
        </span>
        <span
          data-testid="browser-host"
          class="inline-flex items-center gap-1.5 rounded-full bg-accent-soft px-2.5 py-0.5 font-mono text-[length:var(--text-3xs)] text-accent"
        >
          <span class="size-1 rounded-full bg-accent" aria-hidden="true" />
          {{ hostname || '—' }}
        </span>
        <Button
          variant="ghost"
          size="icon"
          class="ml-auto size-7 text-neutral-dim hover:text-neutral-fg"
          :aria-label="t('common.cancel')"
          data-testid="dir-browser-close"
          @click="emit('cancel')"
        >
          <X class="size-3.5" />
        </Button>
      </div>

      <!-- ── 面包屑（demo .crumbs 分区；祖先段可点回跳，当前段高亮不可点）── -->
      <div class="flex flex-wrap items-center gap-0.5 px-4 pb-2 pt-2.5" data-testid="dir-crumbs">
        <Button
          variant="ghost"
          data-testid="dir-crumb"
          class="h-auto min-h-5 rounded-sm px-1.5 py-0.5 font-mono text-[length:var(--text-3xs)] font-normal text-neutral-mid hover:bg-surface-hover hover:text-neutral-fg"
          :class="crumbs.length === 0 ? 'font-semibold text-neutral-fg' : ''"
          @click="browser.navigate('/')"
        >
          /
        </Button>
        <template v-for="(acc, i) in crumbs" :key="acc">
          <ChevronRight class="size-3 shrink-0 text-neutral-dim" aria-hidden="true" />
          <Button
            variant="ghost"
            data-testid="dir-crumb"
            class="h-auto min-h-5 max-w-[180px] truncate rounded-sm px-1.5 py-0.5 font-mono text-[length:var(--text-3xs)] font-normal text-neutral-mid hover:bg-surface-hover hover:text-neutral-fg"
            :class="i === crumbs.length - 1 ? 'cursor-default font-semibold text-neutral-fg hover:bg-transparent' : ''"
            @click="i !== crumbs.length - 1 && browser.navigate(acc)"
          >
            {{ acc.split('/').pop() }}
          </Button>
        </template>
      </div>

      <!-- ── 快捷行（demo .quick-row 分区：主目录 / 默认会话目录 / 最近）── -->
      <div class="flex flex-wrap gap-1.5 px-4 pb-2.5">
        <Button
          variant="secondary"
          data-testid="dir-quick-home"
          class="h-auto gap-1.5 rounded-full px-2.5 py-0.5 text-[length:var(--text-3xs)] font-normal text-neutral-fg-2"
          @click="browser.navigate('~')"
        >
          <House class="size-3 shrink-0 text-neutral-dim" />
          {{ t('dirBrowser.quickHome') }}
        </Button>
        <Button
          v-if="defaultDir"
          variant="secondary"
          data-testid="dir-quick-default"
          class="h-auto gap-1.5 rounded-full px-2.5 py-0.5 text-[length:var(--text-3xs)] font-normal text-neutral-fg-2"
          @click="browser.navigate(defaultDir)"
        >
          <Folder class="size-3 shrink-0 text-neutral-dim" />
          {{ t('dirBrowser.quickDefault') }}
        </Button>
        <Button
          v-for="r in recents"
          :key="r.cwd"
          variant="secondary"
          data-testid="dir-quick-recent"
          class="h-auto max-w-[150px] gap-1.5 rounded-full px-2.5 py-0.5 text-[length:var(--text-3xs)] font-normal text-neutral-fg-2"
          :title="r.cwd"
          @click="browser.navigate(r.cwd)"
        >
          <Clock class="size-3 shrink-0 text-accent" />
          <span class="truncate">{{ r.cwd.split('/').filter(Boolean).pop() || r.cwd }}</span>
        </Button>
      </div>

      <!-- ── 路径输入行（demo .path-row 分区：↑ 向上 + 主机前缀 + 路径输入）── -->
      <div class="flex items-center gap-2 px-4 pb-2.5">
        <Button
          variant="secondary"
          size="icon"
          data-testid="dir-up"
          class="size-7 shrink-0 rounded-sm text-neutral-dim"
          :disabled="atRoot"
          :title="t('dirBrowser.upTitle')"
          :aria-label="t('dirBrowser.upTitle')"
          @click="goUp"
        >
          <ArrowUp class="size-3.5" />
        </Button>
        <span
          data-testid="dir-path-host"
          class="shrink-0 rounded-sm border border-hairline bg-bg-input px-2 py-1 font-mono text-[length:var(--text-3xs)] text-neutral-mid"
        >
          {{ hostname || '—' }}:
        </span>
        <Input
          v-model="pathInput"
          data-testid="dir-path-input"
          spellcheck="false"
          class="h-7 flex-1 bg-bg-input font-mono text-[length:var(--text-3xs)]"
          :placeholder="t('dirBrowser.pathPlaceholder')"
          @keydown.enter.prevent="submitPath"
        />
      </div>

      <!-- ── 错误条（demo .err-bar 分区；重试 + 返回上级双出口）── -->
      <div v-if="error" data-testid="dir-error" class="mx-4 flex items-center gap-2 rounded-sm border border-danger-soft bg-danger-soft px-3 py-2">
        <AlertCircle class="size-3.5 shrink-0 text-danger" aria-hidden="true" />
        <span class="min-w-0 truncate font-mono text-[length:var(--text-3xs)] text-danger-fg" :title="error.message">
          {{ error.message }}
        </span>
        <Button
          variant="ghost"
          data-testid="dir-error-retry"
          class="ml-auto h-auto shrink-0 px-1.5 py-0.5 text-[length:var(--text-3xs)] font-normal text-danger-fg underline"
          @click="retry"
        >
          {{ t('dirBrowser.errorRetry') }}
        </Button>
        <Button
          variant="ghost"
          data-testid="dir-error-up"
          class="h-auto shrink-0 px-1.5 py-0.5 text-[length:var(--text-3xs)] font-normal text-danger-fg underline"
          @click="errorUp"
        >
          {{ t('dirBrowser.errorUp') }}
        </Button>
      </div>

      <!-- ── 目录列表（demo .list-wrap 分区：骨架 / 空态 / 截断标记 / 条目行）── -->
      <div class="mx-2.5 mb-0 mt-2 min-h-0 flex-1 overflow-y-auto rounded-sm border border-hairline bg-bg-input">
        <!-- 加载骨架（demo .skeleton 分区） -->
        <div v-if="loading" data-testid="dir-loading" class="flex flex-col gap-1 px-3 py-1.5">
          <div v-for="i in 7" :key="i" class="flex items-center gap-2 py-1">
            <span class="size-3.5 shrink-0 animate-pulse rounded-xs bg-surface-hover" />
            <span class="h-2.5 animate-pulse rounded-xs bg-surface-hover" :style="{ width: `${45 + (i * 13) % 45}%` }" />
          </div>
        </div>

        <!-- 空态 -->
        <div v-else-if="sortedEntries.length === 0 && !error" data-testid="dir-empty" class="px-4 py-10 text-center text-[length:var(--text-3xs)] text-neutral-dim">
          {{ t('dirBrowser.empty') }}
        </div>

        <!-- 条目行（demo .dir-row 形态：图标 + 名称 + 大小 + 悬停箭头；隐藏目录淡显） -->
        <template v-else>
          <div v-if="truncated" data-testid="dir-truncated" class="border-b border-hairline px-3 py-1.5 text-[length:var(--text-3xs)] text-neutral-dim">
            {{ t('dirBrowser.truncated') }}
          </div>
          <!-- 条目行（demo .dir-row 形态：图标 + 名称 + 大小 + 悬停箭头；隐藏目录淡显）。
               行控件走 Button 原语（no-native-html）；文件行 click 无动作（cursor-default） -->
          <Button
            v-for="entry in sortedEntries"
            :key="entry.name"
            variant="ghost"
            data-testid="dir-row"
            class="flex w-full items-center gap-2 rounded-none px-3 py-1.5 text-left text-[length:var(--text-3xs)] font-normal"
            :class="entry.type === 'dir' ? 'text-neutral-fg-2 hover:bg-surface-hover' : 'cursor-default text-neutral-mid hover:bg-transparent'"
            @click="enterEntry(entry)"
          >
            <Folder v-if="entry.type === 'dir'" class="size-3.5 shrink-0 text-accent" />
            <FileText v-else class="size-3.5 shrink-0 text-neutral-dim" />
            <span
              class="min-w-0 flex-1 truncate"
              :class="isHidden(entry) ? 'font-mono text-neutral-mid' : ''"
            >
              {{ entry.name }}
            </span>
            <span class="shrink-0 font-mono text-[length:var(--text-3xs)] text-neutral-dim">
              {{ sizeLabel(entry) }}
            </span>
          </Button>
        </template>
      </div>

      <!-- ── 底部栏（demo .dlg-foot 分区：将打开 + selected-path + 取消/确认）── -->
      <div class="mt-2.5 flex items-center gap-2.5 border-t border-hairline px-4 pb-3.5 pt-3">
        <span class="shrink-0 text-[length:var(--text-3xs)] text-neutral-mid">{{ t('dirBrowser.selectedLabel') }}</span>
        <span
          data-testid="selected-path"
          class="min-w-0 flex-1 truncate rounded-sm border border-accent-soft bg-accent-soft px-2.5 py-1 font-mono text-[length:var(--text-3xs)] text-accent"
          :title="currentPath"
        >
          {{ currentPath || '—' }}
        </span>
        <Button variant="ghost" class="shrink-0 px-3.5 py-1.5 text-[length:var(--text-3xs)] font-normal text-neutral-fg-2" data-testid="dir-browser-cancel" @click="emit('cancel')">
          {{ t('common.cancel') }}
        </Button>
        <Button
          variant="default"
          data-testid="confirm-dir"
          class="shrink-0 px-3.5 py-1.5 text-[length:var(--text-3xs)] font-semibold"
          :disabled="currentPath.length === 0"
          @click="onConfirm"
        >
          <LoaderCircle v-if="loading" class="size-3 animate-spin" aria-hidden="true" />
          {{ t('dirBrowser.confirm') }}
        </Button>
      </div>
    </DialogContent>
  </Dialog>
</template>
