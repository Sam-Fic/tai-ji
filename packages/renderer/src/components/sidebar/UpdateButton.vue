<template>
  <!--
    升级状态指示器 · 嵌入 Sidebar 版本号行（兄弟元素）。
    按 state 分支渲染：idle/checking 不渲染；available 显可升级角标 + release note 浮层；
    downloading/replacing 显 spinner + 进度条；restarting 显成功态；
    error 显错误图标 + 完整错误浮层；unsupported 显「前往下载」按钮。

    单例：useAppUpdate 的 state 全应用共享（Sidebar initAutoCheck 检测，UpdateButton 消费）。

    单行契约：shrink-0 让指示器不参与 Brand 行的 flex 挤压（宽度不足由版本号 truncate
    吸收），whitespace-nowrap 禁文字折行（white-space 继承覆盖各状态行内文案）。
    release notes / error 浮层经 HoverCardPortal teleport 到 body，不在继承链上，不受影响。
  -->
  <span v-if="visible" class="update-button inline-flex shrink-0 items-center whitespace-nowrap" data-testid="update-button">
    <!-- available：可升级，hover 显 release note，click 触发 performDownload。
         形态对齐 demo .upd（brand 行升级钮）：32px 图标钮（tbtn 语言）+ 右上 7px danger 红点。 -->
    <HoverCard v-if="state.state === 'available'">
      <HoverCardTrigger as-child>
        <Button
          variant="ghost"
          size="sm"
          class="relative size-[32px] shrink-0 rounded-sm p-0 text-neutral-dim transition-colors hover:bg-surface-hover hover:text-neutral-fg"
          data-testid="update-available"
          :title="remoteActive ? t('sidebar.update.newVersionServer') : t('sidebar.update.newVersion')"
          @click="onPerformUpdate"
        >
          <ArrowUp class="size-[15px]" :stroke-width="1.8" />
          <!-- 红点角标（demo .upd-dot：top/right 4px，7px 圆） -->
          <span class="absolute right-[4px] top-[4px] size-[7px] rounded-full bg-danger" data-testid="update-badge" />
        </Button>
      </HoverCardTrigger>
      <HoverCardContent side="top" class="release-notes-content max-h-[360px] w-[360px] overflow-auto p-4 text-[length:var(--text-xs)] text-neutral-fg">
        <div class="mb-2 text-[length:var(--text-sm)] font-semibold text-accent">{{ t(remoteActive ? 'sidebar.update.newVersionWithVersionServer' : 'sidebar.update.newVersionWithVersion', { version: state.latestRelease?.version }) }}</div>
        <div class="mb-3 text-[length:var(--text-2xs)] text-neutral-mid">{{ t('sidebar.update.versionTransition', { from: appVersion, to: state.latestRelease?.version }) }}</div>
        <!--
          不复用 MarkdownRenderer 组件：该组件位于 panel/message-stream 下，强依赖 fileSearch/fileTree/
          sideDrawer/AmbiguousFilePopover/MermaidRenderer 等 panel 上下文（sessionId 在此无值，文件路径识别/
          代码复制交互无意义且会拖入 shiki WASM）。HoverCard 内 release note 是只读展示，复制/链接交互非必需；
          如需交互可后续抽取一个轻量只读 MarkdownView 组件再迁移。
        -->
        <!-- eslint-disable-next-line vue/no-v-html -- release note 经 markdown-it + 出口 DOMPurify 两级白名单净化（可信段摘出-回填，markdown-sanitize.ts），与 MarkdownRenderer 同论证 XSS-safe。受控注入点。 -->
        <div class="release-notes-markdown" data-testid="update-release-notes" v-html="state.releaseNotesHtml" />
      </HoverCardContent>
    </HoverCard>

    <!-- downloading：spinner + 进度条 + 百分比 -->
    <span
      v-else-if="state.state === 'downloading'"
      class="inline-flex items-center gap-1 text-[length:var(--text-3xs)] text-neutral-mid"
      data-testid="update-progress"
    >
      <!-- [perf:animation] 2026-11 去掉旋转：下载安装包是分钟级、且已有百分比 + 进度条双指示，
           旋转在这里属于纯装饰（原挂 <svg> 根，Chromium 不合成 SVG transform 每帧重绘矢量）。 -->
      <Loader2 class="size-3" />
      <span class="tabular-nums">{{ t('sidebar.update.downloading', { percent: state.percent }) }}</span>
      <!-- 进度条（div 拼：bg-surface-2 容器 + bg-accent 子条） -->
      <span
        class="h-1 w-10 overflow-hidden rounded-full bg-surface-2"
        role="progressbar"
        :aria-valuenow="state.percent"
        aria-valuemin="0"
        aria-valuemax="100"
        :aria-label="t('sidebar.update.downloading', { percent: state.percent })"
      >
        <span
          class="block h-full rounded-full bg-accent transition-[width,background-color]"
          :style="{ width: `${state.percent}%` }"
        />
      </span>
    </span>

    <!-- replacing：spinner（替换文件阶段，无百分比） -->
    <span
      v-else-if="state.state === 'replacing'"
      class="inline-flex items-center gap-1 text-[length:var(--text-3xs)] text-neutral-mid"
      data-testid="update-replacing"
    >
      <!-- [perf:animation] 2026-11 同上：替换文件阶段的文案已表达进行中，去掉旋转。 -->
      <Loader2 class="size-3" />
      <span>{{ t('sidebar.update.replacing') }}</span>
    </span>

    <!-- restarting：升级完成、即将重启 -->
    <span
      v-else-if="state.state === 'restarting'"
      class="inline-flex items-center gap-1 text-[length:var(--text-3xs)] text-success"
      data-testid="update-restarting"
    >
      <CheckCircle2 class="size-3" />
      <span>{{ t('sidebar.update.restarting') }}</span>
    </span>

    <!-- downloaded：已下载待安装，click 弹确认 Dialog。行内短文案「重启」（单行宽度契约，
         2026-10-21 用户裁决），完整语义在 title 与点击后的确认 Dialog -->
    <span
      v-else-if="state.state === 'downloaded'"
      class="inline-flex select-none items-center gap-0.5 text-[length:var(--text-3xs)] text-success cursor-pointer"
      data-testid="update-downloaded"
      :title="t('sidebar.update.downloaded')"
      @click="onInstallClick"
    >
      <CheckCircle2 class="size-3" />
      <span>{{ t('sidebar.update.restart') }}</span>
    </span>

    <!-- error：升级失败，hover 显完整错误信息 -->
    <HoverCard v-else-if="state.state === 'error'">
      <HoverCardTrigger as-child>
        <Button
          variant="ghost"
          size="sm"
          class="h-auto gap-0.5 px-1 py-0 text-[length:var(--text-3xs)] text-danger hover:text-danger"
          data-testid="update-error"
          :title="t('sidebar.update.error')"
        >
          <AlertCircle class="size-3" />
          <span>{{ t('sidebar.update.error') }}</span>
        </Button>
      </HoverCardTrigger>
      <HoverCardContent side="top" class="w-[280px] p-3 text-[length:var(--text-2xs)]">
        <!-- 错误摘要 -->
        <div class="text-danger">{{ state.errorMessage }}</div>
        <!-- 恢复指引（suggestion 存在时显示） -->
        <div v-if="state.errorSuggestion" class="mt-1 text-neutral-mid">{{ state.errorSuggestion }}</div>
        <Button
          variant="secondary"
          size="sm"
          class="mt-2"
          data-testid="update-retry"
          @click="onRetry"
        >
          {{ t('sidebar.update.retry') }}
        </Button>
      </HoverCardContent>
    </HoverCard>

    <!-- unsupported：当前平台不支持自动升级，提供「前往下载」备用入口 -->
    <Button
      v-else-if="state.state === 'unsupported'"
      variant="ghost"
      size="sm"
      class="h-auto gap-0.5 px-1 py-0 text-[length:var(--text-3xs)] text-accent hover:text-accent"
      data-testid="update-unsupported"
      @click="onOpenFallbackUrl"
    >
      <ArrowUp class="size-3" />
      <span>{{ t('sidebar.update.goToDownload') }}</span>
    </Button>

    <!-- 确认重启安装 Dialog -->
    <Dialog :open="showConfirmDialog" @update:open="showConfirmDialog = $event">
      <DialogContent class="sm:max-w-[400px]">
        <DialogHeader>
          <DialogTitle>{{ t('sidebar.update.restartInstall') }}</DialogTitle>
          <DialogDescription>
            {{ t(isIncompatible ? 'sidebar.update.confirmInstallIncompatible' : keepsPiAlive ? 'sidebar.update.confirmInstallKeptAlive' : 'sidebar.update.confirmInstall', { version: state.latestRelease?.version }) }}
          </DialogDescription>
          <p
            class="text-[length:var(--text-xs)]"
            :class="isIncompatible ? 'text-warn' : 'text-neutral-mid'"
            data-testid="update-confirm-pi-interruption"
          >{{ t(interruption.translationKey) }}</p>
        </DialogHeader>
        <div class="flex justify-end gap-2 pt-2">
          <Button variant="ghost" size="sm" :data-testid="isIncompatible ? 'update-postpone' : undefined" @click="onLater">
            {{ t(isIncompatible ? 'sidebar.update.postpone' : 'sidebar.update.installLater') }}
          </Button>
          <Button
            :variant="isIncompatible ? 'danger' : 'default'"
            size="sm"
            :data-testid="isIncompatible ? 'update-confirm-incompatible' : 'update-confirm-install'"
            @click="onConfirmInstall"
          >
            {{ t(isIncompatible ? 'sidebar.update.exitAndUpgrade' : 'sidebar.update.installNow') }}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  </span>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { resolveLatestReleaseCompatDecision, resolvePiInterruptionLabel } from '@taiji/shared'
import { useI18n } from 'vue-i18n'
import { ArrowUp, Loader2, CheckCircle2, AlertCircle } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card'
import { useAppUpdate } from '@/composables/features/settings/useAppUpdate'
import { useUpdateInstallActions } from '@/composables/features/settings/useUpdateInstallActions'
import { useRemoteActive } from '@/composables/features/settings/use-app-update-ws'
import { getCompatibleRestartCapability } from '@/lib/ipc'

const { t } = useI18n()
const { state, performDownload, performInstall, openFallbackUrl } = useAppUpdate()
const remoteActive = useRemoteActive()

/** 确认重启安装 Dialog 三路编排（showConfirmDialog/onInstallClick/onConfirmInstall/onLater） */
const { showConfirmDialog, onInstallClick, onConfirmInstall, onLater } =
  useUpdateInstallActions(performInstall)

const keepsPiAlive = ref(false)
const decision = computed(() =>
  resolveLatestReleaseCompatDecision(state.latestRelease?.compat, __APP_VERSION__),
)
const isIncompatible = computed(() => decision.value !== 'compatible')
const interruption = computed(() => {
  const resolved = resolvePiInterruptionLabel(decision.value, keepsPiAlive.value, state.latestRelease?.compat)
  return { ...resolved, translationKey: `sidebar.update.${resolved.key}` }
})

onMounted(async () => {
  try {
    const capability = await getCompatibleRestartCapability()
    keepsPiAlive.value = capability.keepsPiAlive === true
  } catch {
    keepsPiAlive.value = false
  }
})

/** 当前应用版本（vite define 注入，全局声明见 env.d.ts） */
const appVersion = __APP_VERSION__

/** idle/checking 不渲染（无可展示信息） */
const visible = computed(
  () => state.state !== 'idle' && state.state !== 'checking',
)

/** available click：触发下载阶段（w3 会扩展为下载+安装两步交互） */
async function onPerformUpdate(): Promise<void> {
  await performDownload()
}

/** unsupported click：打开备用下载页 */
async function onOpenFallbackUrl(): Promise<void> {
  await openFallbackUrl()
}

/** error 态重试：回 available 态（让用户重新走下载流程） */
function onRetry(): void {
  state.state = 'available'
}
</script>

<style scoped>
/* ── Release Notes Markdown 样式 ──
   只读展示，不需要代码块复制/文件路径交互等重功能。
   复用 MarkdownRenderer 的核心排版样式，保持视觉一致性。 */

.release-notes-content {
  scrollbar-width: thin;
  scrollbar-color: var(--surface-hover) transparent;
}

.release-notes-markdown :deep(h1),
.release-notes-markdown :deep(h2),
.release-notes-markdown :deep(h3),
.release-notes-markdown :deep(h4) {
  font-weight: 600;
  line-height: 1.35;
  margin: 0.8em 0 0.4em;
  color: var(--neutral-fg);
}
.release-notes-markdown :deep(h1) { font-size: 1.25em; }
.release-notes-markdown :deep(h2) { font-size: 1.15em; }
.release-notes-markdown :deep(h3) { font-size: 1.05em; }

.release-notes-markdown :deep(p) {
  margin: 0.4em 0;
  line-height: 1.65;
}

.release-notes-markdown :deep(ul),
.release-notes-markdown :deep(ol) {
  margin: 0.4em 0;
  padding-left: 1.3em;
}
.release-notes-markdown :deep(ul) {
  list-style-type: disc;
}
.release-notes-markdown :deep(ol) {
  list-style-type: decimal;
}
.release-notes-markdown :deep(li) {
  margin: 0.15em 0;
  line-height: 1.65;
}
.release-notes-markdown :deep(li)::marker {
  color: var(--neutral-fg);
}

.release-notes-markdown :deep(blockquote) {
  border-left: 2px solid var(--border-strong);
  padding-left: 0.8em;
  margin: 0.5em 0;
  color: var(--neutral-mid);
}

.release-notes-markdown :deep(a) {
  color: var(--accent);
  text-decoration: none;
}
.release-notes-markdown :deep(a:hover) {
  text-decoration: underline;
}

/* 行内代码 */
.release-notes-markdown :deep(code:not(pre code)) {
  font-family: var(--font-mono);
  font-size: 0.88em;
  background: var(--surface-2);
  padding: 0.1em 0.35em;
  border-radius: var(--radius-sm);
  color: var(--neutral-fg);
}

/* 代码块：简化版（无复制按钮/语言标签，只读展示） */
.release-notes-markdown :deep(.md-codeblock) {
  margin: 0.6em 0;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  overflow: hidden;
}
.release-notes-markdown :deep(.md-codeblock__header) {
  display: flex;
  align-items: center;
  padding: 0.2em 0.6em;
  background: var(--surface-2);
  border-bottom: 1px solid var(--border);
}
.release-notes-markdown :deep(.md-codeblock__lang) {
  font-family: var(--font-mono);
  font-size: 0.72em;
  color: var(--neutral-dim);
  text-transform: lowercase;
}
/* 隐藏复制按钮（只读展示不需要） */
.release-notes-markdown :deep(.md-codeblock__copy) {
  display: none;
}
.release-notes-markdown :deep(.md-codeblock pre.shiki) {
  margin: 0;
  padding: 0.7em 0.9em;
  border-radius: 0;
  overflow-x: auto;
  font-family: var(--font-mono);
  font-size: 0.82em;
  line-height: 1.55;
}
.release-notes-markdown :deep(.md-codeblock pre.shiki code) {
  font-family: inherit;
  background: transparent;
  padding: 0;
}

/* 表格：与 MarkdownRenderer 同款滚动能力四条声明（两宿主能力统一——同源 renderMarkdown
   输出，表格滚动能力不随宿主分叉；窄表收缩到内容宽 = GitHub 同形态）。外观保留自身
   既有形态：border-collapse:collapse（display:block 下仍作用于内部网格）与自身 margin，
   不迁移对话流宿主的 border/radius。 */
.release-notes-markdown :deep(table) {
  display: block;
  overflow-x: auto;
  width: max-content;
  max-width: 100%;
  border-collapse: collapse;
  margin: 0.6em 0;
  font-size: 0.9em;
}
/* th/td 拆两条与 MarkdownRenderer 同理（对齐转写配套：带 align 的单元格靠呈现属性生效，
   无 align 兜底 left；border/padding 无条件防视觉破损）。min-width 列宽地板同在无条件侧——
   与 MarkdownRenderer 同源同步（理由全文见该处注释）：CJK 列 min-content = 1 汉字，
   auto table layout 夹紧下短中文列会被压成 1 字宽竖排；抬地板到 4em 兜底。 */
.release-notes-markdown :deep(th),
.release-notes-markdown :deep(td) {
  border: 1px solid var(--border);
  padding: 0.3em 0.5em;
  min-width: 4em;
}
.release-notes-markdown :deep(th:not([align])),
.release-notes-markdown :deep(td:not([align])) {
  text-align: left;
}
.release-notes-markdown :deep(th) {
  background: var(--surface-2);
  font-weight: 600;
  color: var(--neutral-fg);
}

.release-notes-markdown :deep(hr) {
  border: 0;
  border-top: 1px solid var(--border);
  margin: 0.8em 0;
}

/* shiki 双主题切换（与 MarkdownRenderer 一致，min-dark/min-light 透明底）。
   [HISTORICAL] 亮色规则曾写 :global([data-theme="light"]) X :deep(Y)，Vue scoped 编译
   退化成裸 [data-theme="light"]，亮色切换从未生效。修复：整条选择器包进 :global。
   代码块底色由下方 .release-notes-markdown .md-codeblock pre.shiki 的 --bg-input 提供。 */
.release-notes-markdown :deep(.shiki span) {
  color: var(--shiki-dark);
}

:global([data-theme="light"] .release-notes-markdown .shiki span) {
  color: var(--shiki-light);
}

/* release notes 代码块：背景跟随主题 token（--bg-input 凹陷容器语义） */
.release-notes-markdown :deep(.md-codeblock pre.shiki) {
  background: var(--bg-input);
}
</style>
