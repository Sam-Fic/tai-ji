<script setup lang="ts">
// DiffReviewSheet —— 变更集审查底部 Sheet（mobile-v3 P0 枝 3；spec §10.10 / §12.4）。
//
// 只读承接物（G9）：无采纳 / 放弃 / 写回动作，footer 仅「关闭」；数据面 = git.diff
// RPC（空 patch 降级 file.read 预览，与桌面 useDetailPane 同语义；git-error 降级仅移动侧
// 保留 preview 形态且诚实标注错因，桌面落 error 态——见 diff-review-loader 头注释）——降级链与
// stale 守卫在 diff-review-loader 状态机（本组件只做装配与呈现）。多文件 rail =
// 反查 messages 中 fileChanges 含当前文件的最近 assistant 消息（api.md 契约；找不到 →
// rail 仅该文件无徽标——工具详情「查看差异」直达的文件不必在变更集内，G6）。
//
// 文件切换：rail chip（@taiji/ui Button，键盘可达）切换调 loader.load——binary 判定随
// 文件重算；切换后 pressed chip scrollIntoView（nearest，不需手动横滚即可见，T2b ②）。
// 大 patch 超 DIFF_FOLD_LINES 折叠 +「展开全部」；长行在 diff 容器内横滚（overflow-x-auto，
// sheet-body 体级不横滚——T2b ③）；越界路径双 reject → 显式错误行（不空白面板）。
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button, Sheet } from '@taiji/ui'
import { DiffView } from '@taiji/ui/features/chat/diff-view'
import { getDiff } from '@taiji/core/transport/api/domains/git'
import { read as readFileDomain } from '@taiji/core/transport/api/domains/file'
import type { FileChange } from '@taiji/shared'
import { chatStore, sessionList } from '../shell/app-runtime'
import { relativeToCwd } from './git-path'
import { createDiffReviewLoader, DIFF_FOLD_LINES, type DiffErrorKind, type DiffLoaderState, type LoadStatus } from './diff-review-loader'

const props = defineProps<{
  open: boolean
  /** 载荷归属会话（sheetState 载荷透传；空串 = 全关，不查 store / 不发起加载） */
  sessionId: string
  /** 定位文件（缺省 = rail 首文件；载荷变化即重定位） */
  filePath?: string
}>()

const emit = defineEmits<{
  (e: 'close'): void
}>()

const { t } = useI18n()

// ── 数据（open 才查 store；rail 反查 = 含当前文件的最近 assistant 消息）──────────

const messages = computed(() => (props.open && props.sessionId !== '' ? chatStore.getMessages(props.sessionId) : []))

/** session cwd（rail 反查与 pressed 比对的归一基准；未知会话 = 空串，相对化退化原样） */
const cwd = computed(() => sessionList.value.find((s) => s.id === props.sessionId)?.cwd ?? '')

/** 路径归一：与变更集条目（相对形态）同口径比对——工具详情「查看差异」携带绝对
 *  input.path 时经 cwd 相对化后命中所属变更集 rail（真机 T1 ⑩ chip 文本 = 变更集相对路径） */
function normalizePath(p: string): string {
  return relativeToCwd(cwd.value, p)
}

/** 最近一个带 fileChanges 的 assistant 消息的全量 fileChanges（无 filePath 载荷时 rail 初值源） */
function latestChangesetFiles(): FileChange[] {
  const list = messages.value
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i]
    if (m.role === 'assistant' && m.fileChanges && m.fileChanges.length > 0) return m.fileChanges
  }
  return []
}

/** 反查：fileChanges 含当前文件（归一后）的最近 assistant 消息（api.md rail 契约；无定位 → 最近变更集） */
const owningChangeset = computed<FileChange[] | null>(() => {
  const target = currentPath.value === '' ? '' : normalizePath(currentPath.value)
  const list = messages.value
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i]
    if (m.role !== 'assistant' || !m.fileChanges || m.fileChanges.length === 0) continue
    if (target === '' || m.fileChanges.some((c) => c.filePath === target)) return m.fileChanges
  }
  return null
})

/** rail 条目：反查命中 → 该消息全量 fileChanges；未命中 → 仅当前文件（无徽标） */
const railEntries = computed<readonly FileChange[]>(() => owningChangeset.value ?? (currentPath.value === '' ? [] : [{ filePath: currentPath.value, status: 'modified' }]))

/** 当前文件条目（文件头 +N −M / 徽标取此处；rail 未命中时 undefined） */
const currentEntry = computed<FileChange | undefined>(() =>
  railEntries.value.find((c) => c.filePath === currentPath.value || c.filePath === normalizePath(currentPath.value)),
)

// ── 当前定位文件与加载（open 才加载；载荷 / chip 切换重定位）───────────────────

const currentPath = ref('')

/** loader 按会话各建实例（跨会话残留结构上不可能——seq 独立；deps 注入生产装配） */
const loader = computed(() => {
  const sid = props.sessionId
  return createDiffReviewLoader(
    {
      getDiff: (session, path) => getDiff(session, path),
      readFile: (path, session) => readFileDomain(path, session),
      cwdOf: (session) => sessionList.value.find((s) => s.id === session)?.cwd ?? '',
    },
    sid,
  )
})

const state = computed<DiffLoaderState>(() => loader.value.state.value)

/** chip 徽标状态（rail 反查条目；unmerged → U 徽标 + 预览直读由 loader 承载） */
function statusOf(filePath: string): LoadStatus | undefined {
  const target = normalizePath(filePath)
  return railEntries.value.find((c) => c.filePath === filePath || c.filePath === target)?.status
}

watch(
  () => [props.open, props.sessionId, props.filePath] as const,
  ([open, , filePath]) => {
    if (!open || props.sessionId === '') return
    // 定位文件：载荷优先；缺省 = 最近变更集首文件（design「filePath 缺省 = 变更集首文件」）
    const target = filePath ?? latestChangesetFiles()[0]?.filePath ?? ''
    if (target === '') return
    currentPath.value = target
    loader.value.load(target, statusOf(target))
  },
  { immediate: true },
)

/** chip 切换（命令通道）：重定位 + 重载（binary 判定随文件重算） */
function onChipClick(filePath: string): void {
  if (filePath === currentPath.value) return
  currentPath.value = filePath
  loader.value.load(filePath, statusOf(filePath))
}

// pressed chip 自动可见（T2b ②）：切换后 scrollIntoView nearest——事件驱动（watch），
// 无定时器；rail 容器内按 aria-pressed 反查（规避路径字符串拼选择器的转义面）。
const railEl = ref<HTMLElement | null>(null)

watch(currentPath, () => {
  void nextTick(() => {
    railEl.value?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  })
})

// ── diff 态渲染（折叠 + 文件头行数）────────────────────────────────────────

/** patch 总行数（hunk 头 + 行；parseDiff 纯函数计数） */
const totalPatchLines = computed(() => {
  if (state.value.kind !== 'diff') return 0
  return state.value.patch.split('\n').filter((l) => l !== '').length
})

const needsFold = computed(() => totalPatchLines.value > DIFF_FOLD_LINES)
const foldExpanded = ref(false)

// 载荷 / 切换文件重置展开态（新文件回到折叠初值）
watch(currentPath, () => {
  foldExpanded.value = false
})

// 关闭复位展开态（card-08-1）：常驻实例的实例级态不跨关闭存活——重开同一路径回折叠初值
// （防护不被重开路径绕过）；跨会话切换经 open 翻转自然覆盖（关闭边沿必然先发生）。
watch(() => props.open, (open) => {
  if (!open) foldExpanded.value = false
})

/** 折叠后的 patch（超阈值截前 DIFF_FOLD_LINES 非空行——展开前不全量挂载，spec §10.10） */
const renderPatch = computed(() => {
  if (state.value.kind !== 'diff') return ''
  if (!needsFold.value || foldExpanded.value) return state.value.patch
  let kept = 0
  const lines: string[] = []
  for (const l of state.value.patch.split('\n')) {
    if (kept >= DIFF_FOLD_LINES) break
    lines.push(l)
    if (l !== '') kept += 1
  }
  return lines.join('\n')
})

/** 文件头 +N −M（addLines / delLines 缺省不渲染——untracked 无行数，不产假 0） */
const statLabel = computed(() => {
  const c = currentEntry.value
  if (!c) return ''
  const add = c.addLines !== undefined ? `+${c.addLines}` : ''
  const del = c.delLines !== undefined ? `-${c.delLines}` : ''
  return [add, del].filter((s) => s !== '').join(' ')
})

/** 徽标字（A/M/D/U）与 aria-label（locale 键——fileStatusUnmerged 等四键双侧消费） */
function badgeLetter(status: FileChange['status']): string {
  return { added: 'A', modified: 'M', deleted: 'D', unmerged: 'U' }[status]
}
function badgeLabel(status: FileChange['status']): string {
  switch (status) {
    case 'added': return t('mobile.diffReview.fileStatusAdded')
    case 'modified': return t('mobile.diffReview.fileStatusModified')
    case 'deleted': return t('mobile.diffReview.fileStatusDeleted')
    case 'unmerged': return t('mobile.diffReview.fileStatusUnmerged')
  }
}

/** 状态说明行（四态互斥：diff=只读 / preview=按成因（git-error 单独文案，不冒称「无差异」）/ binary / error 各自独占节点） */
const stateLine = computed(() => {
  const s = state.value
  if (s.kind === 'diff') return t('mobile.diffReview.readOnly')
  if (s.kind === 'preview') return s.reason === 'git-error' ? t('mobile.diffReview.gitErrorFallback') : t('mobile.diffReview.previewNoDiff')
  if (s.kind === 'binary') return t('mobile.diffReview.binary')
  return ''
})

/** rail 计数说明（Sheet description） */
const description = computed(() => t('mobile.diffReview.description', { count: railEntries.value.length }))

const sheetTitle = computed(() => t('mobile.diffReview.title'))

// 错误回执三段（card-05-3）：现象（前缀）+ 原因（code 映射 i18n，无映射透传原文）+ 动作
// （页内关闭钮指引）。映射表白名单——白名单外不产假归类，透传原始 message。
const ERROR_KIND_KEYS: Record<DiffErrorKind, string> = {
  is_directory: 'mobile.diffReview.errorIsDirectory',
  not_found: 'mobile.diffReview.errorNotFound',
  permission_denied: 'mobile.diffReview.errorPermission',
  out_of_cwd: 'mobile.diffReview.errorOutOfCwd',
}

const errorLine = computed(() => {
  if (state.value.kind !== 'error') return ''
  const s = state.value
  const reason = s.code !== undefined ? t(ERROR_KIND_KEYS[s.code]) : s.message
  return [t('mobile.diffReview.error'), reason, t('mobile.diffReview.errorHint')]
    .filter((seg) => seg !== '')
    .join(' ')
})
</script>

<template>
  <Sheet
    :open="props.open"
    :title="sheetTitle"
    :description="description"
    class="mobile-sheet-diff-review"
    @update:open="(v: boolean) => { if (!v) emit('close') }"
  >
    <div data-testid="diff-review-sheet">
      <!-- 文件 rail（多文件切换；chip = Button 键盘可达，pressed 自动可见） -->
      <div ref="railEl" class="mb-2 flex gap-1.5 overflow-x-auto pb-1" data-testid="diff-review-rail">
        <Button
          v-for="c in railEntries"
          :key="c.filePath"
          variant="ghost"
          class="shrink-0 gap-1.5 px-2 py-1 text-[length:var(--m-text-sub)]"
          :aria-pressed="normalizePath(c.filePath) === normalizePath(currentPath)"
          :data-testid="`diff-review-file-${c.filePath}`"
          @click="onChipClick(c.filePath)"
        >
          <span
            v-if="owningChangeset"
            class="shrink-0 rounded-sm px-1 py-0.5 font-mono text-[length:var(--m-text-cap)] font-semibold"
            :class="c.status === 'added' ? 'bg-success-soft text-success' : c.status === 'deleted' ? 'bg-danger-soft text-danger' : c.status === 'unmerged' ? 'bg-warn-soft text-warn' : 'bg-info-soft text-info'"
            :aria-label="badgeLabel(c.status)"
            data-testid="diff-review-badge"
          >{{ badgeLetter(c.status) }}</span>
          <span class="max-w-[160px] truncate font-mono">{{ c.filePath }}</span>
        </Button>
      </div>

      <!-- 文件头：路径 + 行数（行数仅在 addLines/delLines 在场时渲染） -->
      <div class="mb-2 flex items-center gap-2">
        <span class="min-w-0 flex-1 truncate font-mono text-[length:var(--m-text-sub)] text-neutral-fg">{{ currentPath }}</span>
        <span v-if="statLabel !== ''" class="shrink-0 text-[length:var(--m-text-sub)] tabular-nums" data-testid="diff-review-stat">
          <span v-if="currentEntry?.addLines !== undefined" class="text-success">+{{ currentEntry.addLines }}</span>
          <span v-if="currentEntry?.delLines !== undefined" class="ml-1 text-danger">-{{ currentEntry.delLines }}</span>
        </span>
      </div>

      <!-- 加载中（条件轮询锚：真机 T2「条件等到」形态） -->
      <p v-if="state.kind === 'loading'" class="py-6 text-center text-[length:var(--m-text-sub)] text-neutral-mid">
        {{ t('mobile.diffReview.loading') }}
      </p>

      <!-- diff 态：状态行（只读） + 折叠 + DiffView（行号槽零注入——injectable=false） -->
      <template v-else-if="state.kind === 'diff'">
        <p class="mb-2 text-[length:var(--m-text-sub)] text-neutral-mid" data-testid="diff-review-state">{{ stateLine }}</p>
        <Button
          v-if="needsFold && !foldExpanded"
          variant="ghost"
          class="mb-2 w-full"
          data-testid="diff-review-expand"
          @click="foldExpanded = true"
        >{{ t('mobile.diffReview.expandAll') }}</Button>
        <div class="overflow-x-auto rounded-sm bg-bg-input">
          <DiffView :patch="renderPatch" :path="currentPath" :injectable="false" />
        </div>
      </template>

      <!-- 预览态：按成因出文案（empty-diff/unmerged = 中性「无差异」；git-error = 诚实降级
           文案 + 错因摘要小字，只读无动作）+ 文件内容 -->
      <template v-else-if="state.kind === 'preview'">
        <p class="mb-2 text-[length:var(--m-text-sub)] text-neutral-mid" data-testid="diff-review-state">{{ stateLine }}</p>
        <p v-if="state.gitError" class="mb-2 font-mono text-[length:var(--m-text-cap)] break-all text-neutral-dim" data-testid="diff-review-git-error">{{ state.gitError }}</p>
        <pre class="max-h-[50vh] overflow-auto whitespace-pre-wrap break-all rounded-sm bg-bg-input p-2 font-mono text-[length:var(--m-text-cap)] leading-[1.5] text-neutral-fg" data-testid="diff-review-preview">{{ state.content }}</pre>
        <p v-if="state.truncated" class="mt-1 text-[length:var(--m-text-sub)] text-neutral-dim" data-testid="diff-review-truncated">{{ t('mobile.diffReview.previewTruncated') }}</p>
      </template>

      <!-- 二进制态 -->
      <p v-else-if="state.kind === 'binary'" class="py-6 text-center text-[length:var(--m-text-sub)] text-neutral-mid" data-testid="diff-review-binary">
        {{ t('mobile.diffReview.binary') }}
      </p>

      <!-- 错误态（双 reject 显式错误三段回执：现象 + 原因 + 动作，不空白面板） -->
      <div v-else-if="state.kind === 'error'" class="rounded-sm bg-danger-soft p-2 text-[length:var(--m-text-sub)] text-danger" role="alert" data-testid="diff-review-error">
        {{ errorLine }}
      </div>
    </div>

    <template #footer>
      <Button variant="default" data-testid="diff-review-close" @click="emit('close')">
        {{ t('mobile.diffReview.close') }}
      </Button>
    </template>
  </Sheet>
</template>
