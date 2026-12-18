<!-- split-justified: 文件预览内容视图单一语义域（预览头 + 多态渲染 + 选区引用注入——渲染范围与选区反推围绕同一预览上下文） -->
<template>
  <!--
    DetailPane —— 文件预览内容视图（drawer-restyle F15/G8 起为受控内容层）。
    二级 tab 条（多文件条目 + doc 条目）与 useDetailPane 编排在 FilesPanel；本组件只负责
    预览头 + 内容区渲染（DiffView / CodeBlock / MarkdownRenderer / 图片 / 二进制 / 选区引用）。
    预览头直接贴在二级 tab 条下（min-height 42px + 底 hairline，无外层 card），不展示
    重复文件名（文件名唯一展示在二级 tab）；frontmatter 经共用 FrontmatterBlock 特别展示，
    不进入 Markdown 正文。

    HTML 形态（chat-html-support v16 形态变更，§6.4 D4）：.html/.htm 走 code 类 shiki
    源码高亮（抽屉渲染态退役，预览区域收敛到消息流内联容器 HtmlPreviewInline）。

    [NFR-AC-S4] 禁 v-html：内容用 <pre> + {{ }} 文本插值渲染，XSS 安全（T6.10）。
    data-testid 标注供 E2E 选择器。
  -->
  <div class="flex h-full min-h-0 flex-col" data-testid="detail-pane-content">
    <!-- 预览头：状态徽标/仓库外图标 + 路径 + 增删统计 + 仓库外 chip + 原文/差异分段 + 复制路径 + 引用。
         直接贴在二级 tab 条下：min-height 42px + 底 hairline，无外层 card。 -->
    <div
      v-if="state.path"
      data-testid="detail-head"
      class="flex min-h-[42px] shrink-0 items-center gap-2 border-b border-hairline pl-3 pr-2"
    >
      <span
        v-if="outsideRepo"
        data-testid="detail-outside-icon"
        class="flex size-4 shrink-0 items-center justify-center text-neutral-dim"
      >
        <BookOpen v-if="state.kind === 'markdown'" class="size-3.5" stroke-width="1.75" />
        <FileText v-else class="size-3.5" stroke-width="1.75" />
      </span>
      <span
        v-else-if="gitFile"
        data-testid="detail-git-status"
        class="shrink-0 rounded-sm bg-bg-input px-1.5 py-0.5 font-mono text-[length:var(--text-3xs)]"
        :class="gitStatusClass"
        :title="t('panel.detail.gitStatusTitle')"
      >{{ gitStatusLetterText }}</span>
      <span
        data-testid="detail-path"
        class="min-w-0 flex-1 truncate font-mono text-[length:var(--text-xs)] text-neutral-fg"
        :title="absolutePath"
      >{{ displayPath }}</span>
      <span
        v-if="diffstat"
        data-testid="detail-diffstat"
        class="flex shrink-0 items-center gap-1.5 font-mono text-[length:var(--text-3xs)]"
      >
        <span class="text-success">+{{ diffstat.add }}</span>
        <span class="text-danger">−{{ diffstat.del }}</span>
      </span>
      <span
        v-if="outsideRepo"
        data-testid="detail-outside-chip"
        class="shrink-0 rounded-sm bg-surface-hover px-1.5 py-0.5 text-[length:var(--text-3xs)] text-neutral-mid"
      >{{ t('panel.detail.outsideRepo') }}</span>
      <!-- view toggle：仅仓库内非 Markdown 且有 git 改动时可切换 diff/preview -->
      <div v-if="showViewToggle" class="flex shrink-0 gap-0.5" data-testid="detail-view-toggle">
        <Button
          variant="ghost"
          class="h-6 rounded-sm px-2.5 text-[length:var(--text-2xs)]"
          :class="state.viewMode === 'preview' ? 'bg-surface-hover text-neutral-fg' : 'text-neutral-mid'"
          :title="t('panel.detail.showPreview')"
          @click="onToggleView('preview')"
        >{{ t('panel.detail.original') }}</Button>
        <Button
          variant="ghost"
          class="h-6 rounded-sm px-2.5 text-[length:var(--text-2xs)]"
          :class="state.viewMode === 'diff' ? 'bg-surface-hover text-neutral-fg' : 'text-neutral-mid'"
          :title="t('panel.detail.showDiff')"
          @click="onToggleView('diff')"
        >{{ t('panel.detail.tabDiff') }}</Button>
      </div>
      <Button
        variant="ghost"
        data-testid="detail-copy-path"
        class="h-[var(--ctl-h-sm)] w-[var(--ctl-h-sm)] shrink-0 rounded-[var(--radius-sm)] p-0"
        :title="t('panel.detail.copyFilePath')"
        :disabled="!absolutePath"
        @click="copy(absolutePath, 'path')"
      >
        <Check v-if="copied === 'path'" class="size-3.5 text-accent" />
        <Copy v-else class="size-3.5 text-neutral-dim" />
      </Button>
      <!-- FR-3: 加入文件引用到 composer（无行范围，target=current） -->
      <Button
        variant="ghost"
        data-testid="detail-inject-file"
        class="h-[var(--ctl-h-sm)] w-[var(--ctl-h-sm)] shrink-0 rounded-[var(--radius-sm)] p-0"
        :title="t('panel.detail.injectFileRef')"
        :disabled="!state.path"
        @click="injectFileRef()"
      >
        <Quote class="size-3.5 text-neutral-dim" />
      </Button>
    </div>

    <!-- 加载态（AC-6.6：异步返回前非空白）；本条起是 loading/error/idle/binary/内容区互斥 v-if 链 -->
    <div
      v-if="state.status === 'loading'"
      class="flex flex-1 flex-col items-center justify-center gap-2 p-4"
      data-testid="detail-loading"
    >
      <Loader2 class="size-4 animate-spin text-neutral-dim opacity-60" />
      <p class="text-[length:var(--text-2xs)] text-neutral-dim opacity-60">{{ t('panel.detail.loading') }}</p>
    </div>

    <!-- 错误态（AC-6.4/T6.4：权限/不存在 → 错误态） -->
    <div
      v-else-if="state.status === 'error'"
      class="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center"
      data-testid="detail-error"
    >
      <AlertCircle class="size-5 text-danger opacity-60" />
      <p class="text-[length:var(--text-2xs)] text-neutral-mid">{{ t('panel.detail.cannotPreview') }}</p>
      <p class="font-mono text-[length:var(--text-3xs)] text-neutral-dim opacity-70">{{ state.error }}</p>
    </div>

    <!-- 空态（全关 / 未打开文件） -->
    <div
      v-else-if="state.status === 'idle' || !state.path"
      class="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center"
      data-testid="detail-empty"
    >
      <FileText class="size-6 text-neutral-dim opacity-40" stroke-width="1.6" />
      <p class="text-[length:var(--text-xs)] text-neutral-mid">{{ t('panel.detail.emptyTitle') }}</p>
      <p class="text-[length:var(--text-2xs)] text-neutral-dim">{{ t('panel.detail.emptyHint') }}</p>
    </div>

    <!-- 二进制文件占位（AC-6.5/T6.6：binary=true） -->
    <div
      v-else-if="state.binary"
      class="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center"
      data-testid="detail-binary"
    >
      <ImageIcon class="size-6 text-neutral-dim opacity-50" />
      <p class="text-[length:var(--text-2xs)] text-neutral-mid">{{ t('panel.detail.binaryFile') }}</p>
      <p class="font-mono text-[length:var(--text-3xs)] text-neutral-dim opacity-60">{{ t('panel.detail.cannotShowDiff') }}</p>
    </div>

    <!-- 内容区：按 viewMode + kind 分发渲染（禁 v-html，<pre> + 文本插值，XSS 安全；
         markdown/code/diff 经各自渲染器的受控 v-html 点处理，论证 XSS 安全）。
         @mouseup 检测选区（FR-4）：选中文本后弹引用 bubble。
         @scroll 清 selectionRange + 存滚动锚点。 -->
    <div
      v-else
      ref="contentRef"
      class="relative min-h-0 flex-1 overflow-auto"
      data-testid="detail-content"
      @mouseup="onContentMouseup"
      @scroll="onContentScroll"
    >
      <!-- 截断提示（>1MB，AC-6.5/T6.5） -->
      <div
        v-if="state.truncated"
        class="border-b border-[color-mix(in_oklch,var(--warn)_30%,transparent)] bg-warn-soft px-2 py-1 text-[length:var(--text-3xs)] text-warn"
        data-testid="detail-truncated"
      >
        {{ t('panel.detail.truncated') }}
      </div>

      <!-- FR-4: 选区引用 bubble -->
      <div
        v-if="selectionRange"
        class="absolute right-2 top-2 z-10 flex items-center gap-1 rounded-sm border border-border bg-surface p-1 shadow-md"
        data-testid="detail-selection-bubble"
      >
        <Button
          variant="ghost"
          size="sm"
          data-testid="bubble-inject-current"
          class="h-6 rounded-sm px-2 text-[length:var(--text-2xs)]"
          @mousedown.prevent
          @click="injectSelectionToCurrent"
        >{{ t('panel.detail.injectFileRef') }}</Button>
        <Button
          variant="ghost"
          size="sm"
          data-testid="bubble-inject-new"
          class="h-6 rounded-sm px-2 text-[length:var(--text-2xs)]"
          @mousedown.prevent
          @click="injectSelectionToNew"
        >{{ t('panel.detail.injectToNew') }}</Button>
      </div>

      <!-- ── diff 模式：所有文件类型统一走 DiffView（parseDiff 着色）── -->
      <DiffView
        v-if="state.viewMode === 'diff'"
        :patch="state.content"
        :path="state.path ?? undefined"
        data-testid="detail-diff"
        @line-inject="injectFileRef($event.lineNo, $event.lineNo)"
      />

      <!-- ── preview 模式：按 kind 分发 ── -->
      <template v-else>
        <!-- markdown：frontmatter 经共用 FrontmatterBlock 特别展示（不进入正文），正文走 MarkdownRenderer。
             text-[length:var(--text-sm)] 约束基础字号（与 code/text/diff 一致）。 -->
        <template v-if="state.kind === 'markdown'">
          <FrontmatterBlock
            v-if="markdownDoc?.frontmatter"
            :frontmatter="markdownDoc.frontmatter"
            :entries="markdownDoc.entries"
          />
          <MarkdownRenderer
            :content="markdownDoc ? markdownDoc.body : state.content"
            :session-id="sessionId ?? undefined"
            :resource-base-dir="resourceBaseDir"
            class="detail-md p-2 text-[length:var(--text-sm)] leading-[1.5]"
            data-testid="detail-markdown"
          />
        </template>
        <!-- image：local-file:// 协议直载（main.ts:142 注册，绕过 file.read 的 utf8 损坏） -->
        <div
          v-else-if="state.kind === 'image'"
          class="flex items-center justify-center p-2"
          data-testid="detail-image"
        >
          <img
            v-if="imageUrl"
            :src="imageUrl"
            :alt="fileName"
            class="max-h-full max-w-full object-contain"
            @error="onImageError"
          />
          <!-- 图片加载失败（403 白名单/文件损坏）降级占位 -->
          <div v-else class="flex flex-col items-center gap-1 text-center">
            <ImageIcon class="size-6 text-neutral-dim opacity-50" />
            <p class="text-[length:var(--text-2xs)] text-neutral-mid">{{ t('panel.detail.loadFailed') }}</p>
            <p class="font-mono text-[length:var(--text-3xs)] text-neutral-dim opacity-60">{{ state.path }}</p>
          </div>
        </div>
        <!-- code（含 .html/.htm——v16 后走 shiki 源码高亮）：CodeBlock shiki 高亮 -->
        <div
          v-else-if="state.kind === 'code'"
          class="p-2"
          data-testid="detail-code"
        >
          <CodeBlock :code="state.content" :lang="lang" />
        </div>
        <!-- text（兜底）：纯文本插值 -->
        <pre
          v-else
          class="whitespace-pre-wrap break-all p-2 font-mono text-[length:var(--text-xs)] leading-[1.5] text-[color-mix(in_oklch,var(--neutral-fg)_90%,transparent)]"
          data-testid="detail-text"
        >{{ state.content }}</pre>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, provide, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { FileText, BookOpen, Loader2, AlertCircle, Image as ImageIcon, Copy, Check, Quote } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import type { DetailTabState, DetailViewMode } from '@/composables/features/file-tree/useDetailPane'
import { useDetailImageSrc } from '@/composables/panel/use-detail-image-src'
import { remoteHandlingActive } from '@/lib/remote-mode-handling'
import { useCopy } from '@/composables/useCopy'
import { composerInjectionStore } from '@/composables/panel/composer-injection-store'
import { extToLang } from '@/composables/logic/file-type'
import { resolvePreviewPath } from '@/lib/path-utils'
import { gitStatusLetter, gitStatusLetterClass } from '@/lib/git-status-display'
import { parseFrontmatter } from '@/lib/frontmatter'
import { useFileTreeStore } from '@/stores/fileTree'
import { MarkdownRenderer, ChatViewDepsKey } from '@taiji/ui'
import CodeBlock from '@/components/panel/detail-renderers/CodeBlock.vue'
import FrontmatterBlock from './shared/FrontmatterBlock.vue'
import { DiffView } from '@taiji/ui/features/chat/diff-view'
import { useChatViewDeps } from '@/composables/panel/useChatViewDeps'

const { t } = useI18n()

const { copied, copy } = useCopy()
const composerInjection = composerInjectionStore
const fileTreeStore = useFileTreeStore()

/** 内容区 ref（FR-4 选区检测用） */
const contentRef = ref<HTMLElement | null>(null)
/** 当前选区的行范围（FR-4 bubble 显隐驱动）。null=无选区/bubble 隐藏 */
const selectionRange = ref<{ lineStart: number; lineEnd: number } | null>(null)

const props = defineProps<{
  /** widget 订阅的 session 标识（与 DrawerPanel sessionId 一致） */
  sessionId: string | null
  /** 当前激活文件 tab 的实例状态（useDetailPane 单一分区视图） */
  state: DetailTabState
  /** 当前激活 tab 的 path（滚动锚点恢复用） */
  activePath: string | null
  /** cwd 查询（绝对路径/仓库外判定/resourceBaseDir） */
  sessionCwd: (sid: string | null) => string | null
  /** 切换原文/差异模式 */
  toggleView: (mode: DetailViewMode) => Promise<void> | void
  /** 保存当前激活 tab 的滚动锚点 */
  saveScroll: (top: number) => void
}>()

/** tab 显示名（basename，图片 alt 用） */
function tabName(path: string): string {
  const parts = path.split('/')
  return parts[parts.length - 1] ?? path
}

/** 预览路径解析（绝对路径 + cwd 相对路径；无 cwd 时不解析，resourceBaseDir 降级 undefined） */
const resolved = computed(() => {
  if (!props.state.path) return { absolute: '', relative: null as string | null }
  const cwd = props.sessionCwd(props.sessionId)
  if (!cwd) return { absolute: '', relative: null as string | null }
  return resolvePreviewPath(cwd, props.state.path)
})

/** 绝对路径（title / 复制路径） */
const absolutePath = computed(() => resolved.value.absolute)

/** 仓库外判定：路径在 cwd（仓库根）之外（含 ~ 路径 / 产物目录） */
const outsideRepo = computed(() => props.state.path !== '' && resolved.value.relative === null)

/** 预览头路径展示（仓库内用相对路径，仓库外用绝对路径） */
const displayPath = computed(() => {
  if (!props.state.path) return ''
  if (outsideRepo.value) return absolutePath.value || props.state.path
  return resolved.value.relative ?? props.state.path
})

/** 当前文件 git 状态记录（仓库内改动文件才有；无 overlay 记录则无状态徽标） */
const gitFile = computed(() => {
  const sid = props.sessionId
  const rel = resolved.value.relative
  if (!sid || !rel) return undefined
  const lookup = fileTreeStore.getGitStatus
  return typeof lookup === 'function' ? lookup(sid, rel) : undefined
})

const gitStatusLetterText = computed(() => gitStatusLetter(gitFile.value?.status))
const gitStatusClass = computed(() => gitStatusLetterClass(gitFile.value?.status))

/** 增删统计（git numstat 有值时展示 +N −M） */
const diffstat = computed<{ add: number; del: number } | null>(() => {
  const f = gitFile.value
  if (!f || (f.additions === undefined && f.deletions === undefined)) return null
  return { add: f.additions ?? 0, del: f.deletions ?? 0 }
})

/** 原文/差异分段仅仓库内非 Markdown 文件且存在 git 改动时显示 */
const showViewToggle = computed(
  () => !outsideRepo.value && props.state.kind !== 'markdown' && props.state.hasGitChange,
)

/** Markdown 文档 frontmatter 解析（共用 parseFrontmatter，围栏不进入正文） */
const markdownDoc = computed(() =>
  props.state.kind === 'markdown' ? parseFrontmatter(props.state.content) : null,
)

/** 文件名（basename，从 state.path 取） */
const fileName = computed(() => (props.state.path ? tabName(props.state.path) : ''))

/**
 * 相对资源解析基准目录（MarkdownRenderer resourceBaseDir）：打开文件所在目录（absolutePath 取 dirname）。
 * 无 cwd / 无 path → undefined（该文档不做相对资源解析）。
 */
const resourceBaseDir = computed<string | undefined>(() => {
  const abs = absolutePath.value
  if (!abs) return undefined
  const slash = abs.lastIndexOf('/')
  if (slash <= 0) return undefined
  return abs.slice(0, slash)
})

// [w6 T6] provide（须在上方 resourceBaseDir 声明之后，见前注）。工厂 override 参数（设计 D4
// 矩阵 drawer 行「两通道同值」）：env 通道（sanitize hook img 相对 src 重写）不再用 session
// cwd，与本组件传给 MarkdownRenderer 的 props 通道（④路点击）同用文件所在目录——修正
// R-B 审查发现的「env=session cwd vs props=文件目录」双基准分裂（子目录文档相对 img 曾按
// session cwd 错位解析）。deps 引用同时供本组件图片分支消费解析器（E15）。
const detailDeps = useChatViewDeps(computed(() => props.sessionId ?? ''), { resourceBaseDir })
provide(ChatViewDepsKey, detailDeps)

/** shiki 语言名（code 类文件高亮用） */
const lang = computed(() => extToLang(props.state.path ?? ''))

/** 图片加载失败标志（local-file:// 403 白名单/文件损坏时 onerror 置 true，降级占位；切文件重置）。 */
const imageLoadFailed = ref(false)

/**
 * 图片 URL（remote-host-parity E15 解析器单点 + F-08-1 分流）：解析器产出（本地直通/
 * 远程缓存副本 URL）优先；未装配或解析中时按连接模式分流——本地回退既有直拼（等价）；
 * 远程不回退客户端直拼（白名单字符串与远程主机路径重合会跨机错位），null 走占位分支。
 * 解析编排（watch + 重拉）在 useDetailImageSrc（本 SFC 近 max-lines 上限，抽离单点）。
 */
const { resolvedUrl: resolvedImageUrl, onImageError } = useDetailImageSrc(
  detailDeps,
  computed(() => props.sessionId),
  absolutePath,
  imageLoadFailed,
)

const imageUrl = computed(() => {
  if (imageLoadFailed.value) return null
  if (resolvedImageUrl.value) return resolvedImageUrl.value
  if (remoteHandlingActive()) return null // F-08-1：远程不直拼客户端白名单路径
  const cwd = props.sessionCwd(props.sessionId)
  if (!cwd || !props.state.path) return null
  const absPath = resolvePreviewPath(cwd, props.state.path).absolute
  const base = `local-file:///${encodeURIComponent(absPath)}`
  const etag = props.state.etag
  return etag ? `${base}?v=${encodeURIComponent(etag)}` : base
})

// 切文件 / etag 变化（F17 失效重读新回执）都重置：失败占位不得跨文件新版本残留
watch(() => [props.state.path, props.state.etag], () => {
  imageLoadFailed.value = false
})

function onToggleView(mode: DetailViewMode): void {
  void props.toggleView(mode)
}

/**
 * 注入当前预览文件的 file chip 到 composer（FR-3 header 按钮）。
 * 无行范围，target=current（当前 session 的 composer）。
 * DiffView 行级点击（FR-5）也经此函数，带 lineStart/lineEnd。
 */
function injectFileRef(lineStart?: number, lineEnd?: number): void {
  if (!props.state.path) return
  composerInjection.requestInjection({
    target: 'current',
    path: props.state.path,
    lineStart,
    lineEnd,
    sessionId: props.sessionId,
  })
}

/** 注入选区到新对话（FR-4 bubble "新对话" 按钮） */
function injectSelectionToNew(): void {
  if (!props.state.path || !selectionRange.value) return
  composerInjection.requestInjection({
    target: 'new',
    path: props.state.path,
    lineStart: selectionRange.value.lineStart,
    lineEnd: selectionRange.value.lineEnd,
    sessionId: props.sessionId,
  })
  selectionRange.value = null
}

/** 内容区滚动：清 selectionRange + 存滚动锚点（切 tab 恢复） */
function onContentScroll(): void {
  selectionRange.value = null
  if (contentRef.value) props.saveScroll(contentRef.value.scrollTop)
}

/** 恢复当前激活 tab 的滚动位置（切 tab 保持 + 重建挂载时从 store 恢复） */
function restoreScroll(): void {
  void nextTick(() => {
    if (contentRef.value) contentRef.value.scrollTop = props.state.scrollTop
  })
}

onMounted(restoreScroll)
watch(() => props.activePath, restoreScroll)

/**
 * 内容区 mouseup：检测选区，非空且在内容区内时计算行范围显 bubble（FR-4）。
 * - diff 模式：从选区起止行元素读 data-line（newNo）精确反推
 * - preview/code 模式：优先从 DOM 行节点精确反推；DOM 取不到时退化为文本匹配
 */
function onContentMouseup(): void {
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
    selectionRange.value = null
    return
  }
  const range = sel.getRangeAt(0)
  if (!contentRef.value || !contentRef.value.contains(range.commonAncestorContainer)) {
    selectionRange.value = null
    return
  }
  const selectedText = sel.toString()
  if (!selectedText.trim()) {
    selectionRange.value = null
    return
  }
  selectionRange.value = props.state.viewMode === 'diff'
    ? selectionRangeFromDiffLines(range)
    : selectionRangeFromCodeLines(range, selectedText)
}

/** 选区行范围形（FR-4 bubble 载荷）。 */
interface SelectionLineRange {
  lineStart: number
  lineEnd: number
}

/** diff 模式：从选区起止行元素读 data-line（newNo）精确反推；任一端取不到 → null。 */
function selectionRangeFromDiffLines(range: Range): SelectionLineRange | null {
  const rangeFromLine = findDataLineFromNode(range.startContainer)
  const rangeToLine = findDataLineFromNode(range.endContainer)
  if (rangeFromLine === null || rangeToLine === null) {
    return null
  }
  return {
    lineStart: Math.min(rangeFromLine, rangeToLine),
    lineEnd: Math.max(rangeFromLine, rangeToLine),
  }
}

/** preview/code 模式：优先 DOM 行节点精确反推；DOM 取不到时退化为文本匹配
 *  （首尾行同时比对缩小重复行歧义；markdown 用剥离 frontmatter 后的正文行）。 */
function selectionRangeFromCodeLines(range: Range, selectedText: string): SelectionLineRange | null {
  const fromLine = findCodeLineIndex(range.startContainer)
  const toLine = findCodeLineIndex(range.endContainer)
  if (fromLine !== null && toLine !== null) {
    return {
      lineStart: Math.min(fromLine, toLine),
      lineEnd: Math.max(fromLine, toLine),
    }
  }
  const sourceText = markdownDoc.value ? markdownDoc.value.body : props.state.content
  const lines = sourceText.split('\n')
  const selLines = selectedText.split('\n')
  const firstLine = selLines[0] ?? ''
  const lastLine = selLines[selLines.length - 1] ?? ''
  const lineCount = selLines.length
  const idx = findUniqueLineIndex(lines, firstLine, lastLine, lineCount)
  if (idx < 0) {
    return null
  }
  return { lineStart: idx + 1, lineEnd: idx + lineCount }
}

/** 从 DOM 节点向上找最近的 [data-line] 行元素，返回其行号（newNo） */
function findDataLineFromNode(node: Node): number | null {
  let el: Element | null = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement
  while (el && contentRef.value?.contains(el)) {
    const dl = el.getAttribute('data-line')
    if (dl !== null && dl !== '') {
      const n = Number(dl)
      if (!Number.isNaN(n)) return n
    }
    el = el.parentElement
  }
  return null
}

/** 从选区节点反推所在代码行的 1-based 行号（CodeBlock .line 节点） */
function findCodeLineIndex(node: Node): number | null {
  if (!contentRef.value) return null
  let el: Element | null = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement
  while (el && contentRef.value.contains(el)) {
    if (el.classList?.contains('line')) {
      let lineNo = 1
      let prev: Element | null = el.previousElementSibling
      while (prev) {
        if (prev.classList?.contains('line')) lineNo++
        prev = prev.previousElementSibling
      }
      return lineNo
    }
    el = el.parentElement
  }
  return null
}

/** 在 lines 里定位「首行 + 尾行 + 行数」三锚点唯一位置 */
function findUniqueLineIndex(
  lines: string[],
  firstLine: string,
  lastLine: string,
  lineCount: number,
): number {
  const firstTrim = firstLine.trim()
  const lastTrim = lastLine.trim()
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== firstTrim) continue
    if (lineCount <= 1) return i
    const tailIdx = i + lineCount - 1
    if (tailIdx < lines.length && lines[tailIdx].trim() === lastTrim) return i
  }
  return -1
}

/** bubble 引用到当前对话（FR-4）：用 selectionRange 行范围注入 */
function injectSelectionToCurrent(): void {
  if (!selectionRange.value) return
  injectFileRef(selectionRange.value.lineStart, selectionRange.value.lineEnd)
  selectionRange.value = null
}
</script>
