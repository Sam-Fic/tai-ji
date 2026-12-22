<!--
  GitPanel —— SideDrawer git tab 内容（drawer-restyle F10/F11/F12/F13/G6/G7）。
  - 变更文件卡：行高 36px、三色状态字母（M=warn / A=success / D=danger / U=danger+bold /
    R=info / ?=neutral-mid，单一映射源 lib/git-status-display）、已暂存 accent 小字、diffstat、
    hover 引用钮、点击行切 files 面板并打开该文件差异；空态「工作区干净，新的修改会出现在这里」。
  - 四态 pill：clean 中性 / unstaged(dirty) warn 软底 / staged success 软底 / conflict danger 软底。
  - 冲突态（hasConflict）：整面板 danger-soft + 左 2px 竖条 + commit 禁用（解除后恢复）。
  - 提交区：整批 stageAll/unstageAll/commit（复用 useGitStatus），disabled 条件绑定未暂存数 /
    已暂存数 / 提交信息空白 / 冲突；提交成功 toast + 清空输入；提交信息空白给错误行。
  - 分支只读列表：消费 GitStatusResult.branches，当前分支 chip「当前」+ 其余分支只读行
    （不提供切换、不做同步状态）。
  数据来源：inject(GIT_STATUS_KEY)（PanelContainer 持有唯一实例）。
-->
<template>
  <!-- 冲突态整面板 danger-soft + 左 2px 竖条 -->
  <section
    v-if="result?.isRepo"
    data-testid="git-panel"
    class="relative flex h-full flex-col gap-1.5 overflow-hidden p-[var(--panel-pad)] text-[length:var(--text-xs)]"
    :class="result.hasConflict ? 'bg-danger-soft' : ''"
  >
    <div
      v-if="result.hasConflict"
      data-testid="git-conflict-bar"
      class="pointer-events-none absolute inset-y-0 left-0 w-[2px] bg-danger"
      aria-hidden="true"
    />

    <!-- 头部（方案 C G7 补头：PaneHead 原语承载，44px = --panel-head-h；旧无头自建行退役）：
         分支 + 四态 pill + stats + 刷新 -->
    <PaneHead>
      <template #leading>
        <GitBranch class="size-3 shrink-0 text-neutral-dim" />
      </template>
      <span class="truncate font-mono text-[length:var(--text-2xs)] text-neutral-dim">{{ result.branch ?? 'detached' }}</span>
      <template #actions>
        <span class="shrink-0 font-mono text-[length:var(--text-2xs)]">
          <span class="text-success">+{{ result.stats.add }}</span>
          <span class="text-danger">−{{ result.stats.del }}</span>
        </span>
        <span
          data-testid="git-state-pill"
          :data-state="state"
          class="shrink-0 rounded-sm px-1.5 py-0.5 text-[length:var(--text-2xs)] font-medium"
          :class="pillClass"
        >{{ pillLabel }}</span>
        <Button
          variant="ghost"
          class="size-6 shrink-0 rounded-sm p-0 text-neutral-dim hover:text-neutral-fg"
          :disabled="pending"
          :title="t('panel.git.refresh')"
          @click="refresh"
        >
          <RefreshCw class="size-3" :class="pending ? 'animate-spin' : ''" />
        </Button>
      </template>
    </PaneHead>

    <!-- 操作错误 inline 回显 -->
    <p v-if="error" data-testid="git-error" class="rounded-sm bg-danger-soft px-2 py-1 text-[length:var(--text-2xs)] text-danger">{{ error }}</p>

    <!-- 变更文件卡：行高 36px；状态字母三色；已暂存小字；diffstat；hover 引用钮；点击行跳 files 面板看差异 -->
    <div v-if="result.files.length" class="flex min-h-0 flex-1 flex-col overflow-y-auto" data-testid="git-file-scroll">
      <ul class="flex flex-col gap-0.5">
        <li
          v-for="f in result.files"
          :key="f.path"
          data-testid="git-file-row"
          class="group/li flex h-[36px] cursor-pointer select-none items-center gap-2 rounded-[var(--radius-sm)] px-2 hover:bg-surface-hover"
          :title="t('panel.git.viewDiff', { path: f.path })"
          @click="onFileClick(f.path)"
        >
          <span
            data-testid="git-file-status"
            class="w-4 shrink-0 text-center font-mono text-[length:var(--text-2xs)]"
            :class="statusBadgeClass(f.status)"
          >{{ statusBadge(f.status) }}</span>
          <span class="min-w-0 flex-1 truncate font-mono text-[length:var(--text-2xs)] text-neutral-fg">{{ f.path }}</span>
          <span
            v-if="isStaged(f)"
            data-testid="git-file-staged"
            class="shrink-0 text-[length:var(--text-2xs)] text-accent"
          >{{ t('panel.git.stagedTag') }}</span>
          <span
            v-if="hasDiffstat(f)"
            data-testid="git-file-diffstat"
            class="flex shrink-0 items-center gap-1 font-mono text-[length:var(--text-2xs)]"
          >
            <span class="text-success">+{{ f.additions ?? 0 }}</span>
            <span class="text-danger">−{{ f.deletions ?? 0 }}</span>
          </span>
          <Button
            variant="ghost"
            data-testid="git-inject-file"
            class="size-5 shrink-0 rounded-sm p-0 opacity-0 transition-opacity hover:text-accent focus-visible:opacity-100 group-hover/li:opacity-100"
            :title="t('panel.detail.injectFileRef')"
            @click.stop="onInjectFileRef(f.path)"
          >
            <Quote class="size-3" />
          </Button>
        </li>
      </ul>
    </div>
    <!-- 空态（StateBlock compact 档，方案 C G8）：工作区干净 -->
    <EmptyState
      v-else
      :icon="GitBranch"
      :title="t('panel.git.emptyClean')"
      variant="compact"
      test-id="git-empty"
    />

    <!-- 分支只读列表：当前分支 chip「当前」+ 其余分支只读行（无切换、无同步状态） -->
    <div v-if="branchRows.length > 0" data-testid="git-branch-list" class="flex shrink-0 flex-col gap-1 border-t border-hairline pt-1.5">
      <div class="flex items-center gap-1.5 text-[length:var(--text-2xs)] uppercase tracking-[0.08em] text-neutral-dim">
        <GitBranch class="size-3 shrink-0" />
        <span>{{ t('panel.git.branches') }}</span>
      </div>
      <ul class="flex max-h-24 flex-col gap-0.5 overflow-y-auto">
        <li
          v-for="b in branchRows"
          :key="b"
          data-testid="git-branch-row"
          class="flex h-7 select-none items-center gap-2 rounded-[var(--radius-sm)] px-2 font-mono text-[length:var(--text-2xs)]"
          :class="b === result.branch ? 'text-neutral-fg' : 'text-neutral-mid'"
        >
          <span class="min-w-0 flex-1 truncate">{{ b }}</span>
          <span
            v-if="b === result.branch"
            data-testid="git-branch-current"
            class="shrink-0 rounded-sm bg-surface-hover px-1.5 py-0.5 text-[length:var(--text-2xs)] text-neutral-mid"
          >{{ t('panel.git.currentBranch') }}</span>
        </li>
      </ul>
    </div>

    <!-- 提交区（340px 紧凑宽度：Input 独占一行，按钮一行） -->
    <div class="flex shrink-0 flex-col gap-1.5">
      <Input
        v-model="commitMsg"
        data-testid="git-commit-input"
        class="h-7 text-[length:var(--text-2xs)]"
        :placeholder="t('panel.git.commitPlaceholder')"
        :disabled="pending"
        @keydown.enter="onCommit"
      />
      <p
        v-if="commitError"
        data-testid="git-commit-error"
        role="alert"
        class="text-[length:var(--text-2xs)] text-danger"
      >{{ commitError }}</p>
      <div class="flex items-center gap-1.5">
        <Button
          variant="ghost"
          class="h-7 flex-1 shrink-0 rounded-sm px-2 text-[length:var(--text-2xs)]"
          :disabled="pending || result.unstagedCount === 0"
          :title="t('panel.git.stageAll')"
          @click="stageAll"
        >{{ t('panel.git.stage') }}</Button>
        <Button
          variant="ghost"
          class="h-7 flex-1 shrink-0 rounded-sm px-2 text-[length:var(--text-2xs)]"
          :disabled="pending || result.stagedCount === 0"
          :title="t('panel.git.unstageAll')"
          @click="unstageAll"
        >{{ t('panel.git.unstage') }}</Button>
        <Button
          class="h-7 flex-1 shrink-0 rounded-sm px-2 text-[length:var(--text-2xs)]"
          :disabled="commitDisabled"
          :title="result.hasConflict ? t('panel.git.conflictBlock') : t('panel.git.commitStaged')"
          @click="onCommit"
        >{{ t('panel.git.commit') }}</Button>
      </div>
    </div>
  </section>

  <!-- git 不可用（RT-8#5）：探测失败（未装 git/超时）≠ 非 git 仓库——显示真因而非误导用户 -->
  <section
    v-else-if="result?.gitUnavailableReason"
    data-testid="git-unavailable"
    class="flex h-full flex-col items-start gap-2 p-3 text-[length:var(--text-xs)] text-neutral-dim"
  >
    <div class="flex items-center gap-1.5">
      <CircleAlert class="size-3.5 shrink-0 text-warn" />
      <span>{{ t('panel.git.unavailableTitle') }}</span>
    </div>
    <p class="font-mono text-[length:var(--text-2xs)] break-all opacity-70">{{ result.gitUnavailableReason }}</p>
    <Button
      variant="ghost"
      class="h-6 rounded-sm px-2 text-[length:var(--text-2xs)]"
      :disabled="pending"
      @click="refresh"
    >{{ t('panel.git.refresh') }}</Button>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { GitBranch, RefreshCw, Quote, CircleAlert } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { EmptyState, PaneHead } from '@taiji/ui'
import { Input } from '@/components/ui/input'
import { useGitStatusOrFail, type GitState } from '@/composables/features/file-tree/useGitStatus'
import { useFileTreeStore } from '@/stores/fileTree'
import { useSideDrawer } from '@/composables/features/drawer/useSideDrawer'
import { useSessionStore } from '@/stores/session'
import { usePanelStore } from '@/stores/panel'
import { composerInjectionStore } from '@/composables/panel/composer-injection-store'
import { useToast } from '@/composables/useToast'
import { gitStatusLetter, gitStatusLetterClass, isGitFileStaged } from '@/lib/git-status-display'
import type { GitFileStatus } from '@taiji/shared'

const { t } = useI18n()
const { info: toastInfo } = useToast()

/** 注入 Panel 提供的唯一 git 状态实例（缺失即装配错误） */
const { result, state, pending, error, commitMsg, refresh, stageAll, unstageAll, commit } =
  useGitStatusOrFail()

const fileTreeStore = useFileTreeStore()
const drawer = useSideDrawer()
const sessionStore = useSessionStore()
const composerInjection = composerInjectionStore

/** 提交信息空白校验错误行（提交被拒时给出原因） */
const commitError = ref('')
watch(commitMsg, (value) => {
  if (value.trim()) commitError.value = ''
})
// GitPanel 实例跨会话复用（PanelContainer 无 session key）：结果分区切换即复位校验错误，
// A 的空提交校验错误不得泄漏到 B（B 的 commitMsg 同为 '' 时 watch(commitMsg) 不触发）
watch(
  () => result.value?.sessionId ?? null,
  () => { commitError.value = '' },
)

/** 提交按钮禁用条件：pending / 冲突 / 无已暂存 / 提交信息空白 */
const commitDisabled = computed(
  () =>
    pending.value === true ||
    result.value?.hasConflict === true ||
    (result.value?.stagedCount ?? 0) === 0 ||
    commitMsg.value.trim().length === 0,
)

/** 分支只读列表（当前分支不在 branches 中时也补入作为当前行） */
const branchRows = computed<string[]>(() => {
  const list = result.value?.branches ?? []
  const current = result.value?.branch
  if (current && !list.includes(current)) return [current, ...list]
  return list
})

/** FR-6: 注入文件引用到 composer（无行范围，target=current） */
function onInjectFileRef(path: string): void {
  composerInjection.requestInjection({
    target: 'current',
    path,
    sessionId: sessionStore.active?.id ?? null,
  })
}

/**
 * 点击文件项 → 切 files 面板并打开该文件差异。
 * selectFile 设 store.selectedPaths + 同步注入 detail tab；drawer.open('files', { filePath })
 * 写 detailFilePath → useDetailPane 按 cwd 内 forceDiff 打开该文件差异（旧 doc/detail 入口归一为 files）。
 */
function onFileClick(path: string): void {
  const sid = usePanelStore().focusedSessionId
  fileTreeStore.selectFile(sid, path)
  drawer.open('files', { filePath: path })
}

const pillLabel = computed(() => {
  const map: Record<GitState, string> = {
    clean: t('panel.git.pillClean'),
    staged: t('panel.git.pillStaged'),
    dirty: t('panel.git.pillDirty'),
    conflict: t('panel.git.pillConflict'),
  }
  return map[state.value as GitState]
})

/** 四态 pill：clean 中性（非 success 色调）/ unstaged warn 软底 / staged success 软底 / conflict danger 软底 */
const pillClass = computed(
  () =>
    (
      {
        clean: 'bg-surface-hover text-neutral-mid',
        staged: 'bg-success-soft text-success',
        dirty: 'bg-warn-soft text-warn',
        conflict: 'bg-danger-soft text-danger',
      } satisfies Record<GitState, string>
    )[state.value],
)

async function onCommit(): Promise<void> {
  const r = result.value
  if (!r || r.hasConflict) return
  if (!commitMsg.value.trim()) {
    commitError.value = t('panel.git.commitMessageRequired')
    return
  }
  if (r.stagedCount === 0) return
  commitError.value = ''
  const count = r.stagedCount
  // 以操作返回结果判成败（不读跟随当前会话的 error.value：await 期间切会话会读到另一分区）
  const outcome = await commit()
  if (!outcome.committed) return
  // headHash = runtime git.commit 回执直传的 HEAD 短 hash（产生处事实，C-data-03）；
  // 回执未带（异常形态）时 toast 降级为无 hash 文案。
  toastInfo(
    outcome.headHash
      ? t('panel.git.commitSuccessWithHash', { count, hash: outcome.headHash })
      : t('panel.git.commitSuccess', { count }),
  )
}

function statusBadge(status: GitFileStatus['status']): string {
  return gitStatusLetter(status)
}

function statusBadgeClass(status: GitFileStatus['status']): string {
  return gitStatusLetterClass(status)
}

function isStaged(f: GitFileStatus): boolean {
  return isGitFileStaged(f)
}

function hasDiffstat(f: GitFileStatus): boolean {
  return f.additions !== undefined || f.deletions !== undefined
}
</script>
