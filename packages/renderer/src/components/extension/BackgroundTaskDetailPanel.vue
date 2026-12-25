<!-- split-justified: 后台命令面板单一语义域（phead/kv/输出终端卡展示 + 事件驱动输出 tail + 两段式终止，同一任务详情上下文） -->
<!--
  BackgroundTaskDetailPanel —— drawer bashTask tab：后台命令详情（G2/G3 交互闭环）。

  设计：docs/architecture/background-task-sidebar-view.md §3.1 终态（drawer 形态与失败路径）
  + §3.3 D5（drawer 接线第 8 tab）/ D6（kill 回执分支④⑤ toast）。u-drawer 单元。

  数据范围（不自持 listener，AGENTS 规则 2）：
  - 控制态：selectedBackgroundTaskId 经 core useBashTaskSelection()（selection/bash-task.ts，
    display-containers §6.6① 迁出后落点）读 per-session 分区
    （undefined=未选中 → PanelContainer 不注入本组件，DrawerPanel 空态 fallback 承载）；
  - 任务条目：useBackgroundTasks 分区只读（分区状态根由 u-renderer-store 持有；本组件不拉
    list、不挂广播——广播刷新由 store 编排）；条目从分区消失（registry LRU 淘汰/损坏自愈清表）
    时用最后已知快照兜底渲染元信息（避免 drawer 内容空白）；输出跟随仅以分区条目为据——
    条目消失即停（D6 #13：快照冻结只兜元信息渲染，对已消失条目继续发 output RPC 属无效空转）；
  - 输出：backgroundTask.output 按需 tail（D7）；realtime-file-refresh E15 起改为事件驱动——
    挂载且条目为活动态（running / killing）→ 经 useBackgroundTasks 发 outputWatch 订阅 RPC
    （renderer 侧 refCount），收到 backgroundTask:outputChanged / updated 帧边沿 → 尾随重拉
    output（1 跑 + 1 排，零 timer）；卸载 / 切任务 / 条目转终态 → outputUnwatch；exit 边沿
    至少重拉一次呈现最终输出；running 计时 now 在两帧与挂载 / 切任务边沿重算（F6，无独立
    timer——ADR-0190 丁类零复辟）；truncated=true 时输出区顶部提示「仅显示尾部」+ 元信息区
    展示 outputFile 全量输出文件路径（可复制）；输出文件被删 → 重拉回 lost=true 显示「输出
    不可用」态（既有文案，不保留旧内容）；
  - 终止：两段式（第一次点击进入确认态，再点才发 backgroundTask.kill，D10④ drawer 内同款）；
    仅 running 渲染按钮（killing 已发令不重复发；终态无按钮，S6）。回执 already-exited /
    identity-unverifiable（分支④）/ registry-write-failed（分支⑤）→ toast 文案经 i18n key
    （zh/en 文案由 u-i18n-docs 单元落地）；传输层失败（WS 断开/超时，非 D6 矩阵回执）→
    warning toast 提示指令未送达、连接恢复后可重试，不静默（C-proc-21）。
-->
<template>
  <div v-if="displayEntry" class="flex h-full min-h-0 flex-col" data-testid="bash-task-detail">
    <!-- phead（方案 C G7：PaneHead 原语承载，44px = --panel-head-h / px --panel-pad）：
         状态 pill（运行中 accent 软底 + 脉冲点 / 已结束中性）+ 任务 ID（mono 12）。
         不重复「后台命令」标题（一级/二级 tab 已展示）。 -->
    <PaneHead test-id="bash-task-phead">
      <template #leading>
        <SquareTerminal class="size-4 shrink-0 text-neutral-dim" :stroke-width="1.6" />
      </template>
      <span
        class="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border border-hairline px-2 text-[length:var(--text-xs)] [font-weight:var(--fw-mid)]"
        :class="isRunning ? 'border-accent bg-accent-soft text-accent' : 'text-neutral-mid'"
        data-testid="bash-task-status-pill"
      >
        <span
          class="size-1.5 shrink-0 rounded-full"
          :class="isRunning ? 'animate-pulse-dot bg-accent' : 'bg-neutral-dim opacity-50'"
          data-testid="bash-task-status-dot"
        />
        {{ isRunning ? t('panel.sideDrawer.bashTaskStatusRunning') : t('panel.sideDrawer.bashTaskStatusEnded') }}
      </span>
      <span
        class="min-w-0 truncate font-mono text-[length:var(--text-xs)] text-neutral-mid"
        data-testid="bash-task-meta-taskid"
      >{{ displayEntry.taskId }}</span>
    </PaneHead>

    <!-- panel body：命令卡 / 2×3 元信息格 / 输出终端卡 / 底部状态行 -->
    <div
      class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-[var(--panel-pad)] py-[var(--panel-pad)]"
      data-testid="bash-task-body"
    >
      <!-- 命令卡：「命令」标题 + 复制按钮 + 等宽命令全文 -->
      <div
        class="overflow-hidden rounded-[var(--radius)] border border-border bg-surface"
        data-testid="bash-task-command-card"
      >
        <div class="flex h-[36px] items-center gap-2 border-b border-hairline px-[12px] text-[length:var(--text-xs)] text-neutral-mid">
          <span class="shrink-0 [font-weight:var(--fw-mid)]">{{ t('panel.sideDrawer.bashTaskCommandTitle') }}</span>
          <span class="flex-1" />
          <Button
            variant="ghost"
            size="icon"
            class="size-7 shrink-0 rounded-[var(--radius-sm)] p-0 text-neutral-dim hover:text-neutral-fg"
            :title="copied === 'command' ? t('panel.sideDrawer.bashTaskCopied') : t('panel.sideDrawer.bashTaskCopyCommand')"
            data-testid="bash-task-copy"
            @click="copyCommand"
          >
            <Check v-if="copied === 'command'" class="size-3" />
            <Copy v-else class="size-3" />
          </Button>
        </div>
        <pre
          class="m-0 whitespace-pre-wrap break-all px-3.5 py-3 font-mono text-[length:var(--text-xs)] leading-[1.7] text-neutral-fg"
          data-testid="bash-task-command"
        >{{ displayEntry.command }}</pre>
      </div>

      <!-- 2×3 kv-grid：进程 / 开始 / 时长 / 退出码 / 终止原因 / 输出范围 -->
      <div
        class="grid grid-cols-2 gap-px overflow-hidden rounded-[var(--radius)] border border-border bg-border"
        data-testid="bash-task-kv-grid"
      >
        <div class="flex min-w-0 flex-col gap-0.5 bg-surface px-3 py-2">
          <span class="text-[length:var(--text-xs)] text-neutral-mid">{{ t('panel.sideDrawer.bashTaskKVProcess') }}</span>
          <span class="min-w-0 truncate font-mono text-[length:var(--text-xs)] text-neutral-fg" data-testid="bash-task-meta-pid">pid {{ displayEntry.pid }}</span>
        </div>
        <div class="flex min-w-0 flex-col gap-0.5 bg-surface px-3 py-2">
          <span class="text-[length:var(--text-xs)] text-neutral-mid">{{ t('panel.sideDrawer.bashTaskKVStarted') }}</span>
          <span class="min-w-0 truncate font-mono text-[length:var(--text-xs)] text-neutral-fg" data-testid="bash-task-meta-started">{{ formatClock(displayEntry.startedAt) }}</span>
        </div>
        <div class="flex min-w-0 flex-col gap-0.5 bg-surface px-3 py-2">
          <span class="text-[length:var(--text-xs)] text-neutral-mid">{{ t('panel.sideDrawer.bashTaskKVDuration') }}</span>
          <span class="min-w-0 truncate font-mono text-[length:var(--text-xs)] text-neutral-fg" data-testid="bash-task-meta-duration">{{ durationText }}</span>
        </div>
        <div class="flex min-w-0 flex-col gap-0.5 bg-surface px-3 py-2">
          <span class="text-[length:var(--text-xs)] text-neutral-mid">{{ t('panel.sideDrawer.bashTaskKVExit') }}</span>
          <span class="min-w-0 truncate font-mono text-[length:var(--text-xs)] text-neutral-fg" data-testid="bash-task-meta-exit">{{ exitCodeText }}</span>
        </div>
        <div class="flex min-w-0 flex-col gap-0.5 bg-surface px-3 py-2">
          <span class="text-[length:var(--text-xs)] text-neutral-mid">{{ t('panel.sideDrawer.bashTaskKVReason') }}</span>
          <span class="min-w-0 truncate font-mono text-[length:var(--text-xs)] text-neutral-fg" data-testid="bash-task-meta-reason">{{ reasonCellText }}</span>
        </div>
        <div class="flex min-w-0 flex-col gap-0.5 bg-surface px-3 py-2">
          <span class="text-[length:var(--text-xs)] text-neutral-mid">{{ t('panel.sideDrawer.bashTaskKVOutput') }}</span>
          <span class="min-w-0 truncate font-mono text-[length:var(--text-xs)] text-neutral-fg" data-testid="bash-task-output-scope">{{ outputScopeText }}</span>
        </div>
      </div>

      <!-- 输出终端卡：卡头 + 截断提示 + 文件路径行 + 逐行着色输出（按文本节点渲染，剥 ANSI）；背景 --bg-stage -->
      <div
        class="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[var(--radius)] border border-border bg-[var(--bg-stage)]"
        data-testid="bash-task-output-card"
      >
        <div class="flex h-[36px] items-center gap-2 border-b border-hairline bg-bg-input px-[12px] text-[length:var(--text-xs)] text-neutral-mid">
          <span class="shrink-0 [font-weight:var(--fw-mid)]">{{ t('panel.sideDrawer.bashTaskOutputTitle') }}</span>
          <span
            v-if="outputTruncated"
            class="min-w-0 truncate text-[length:var(--text-2xs)] text-neutral-dim"
            data-testid="bash-task-output-truncated"
          >{{ t('panel.sideDrawer.bashTaskOutputTruncated') }}</span>
        </div>
        <div
          v-if="displayEntry?.outputFile"
          class="flex items-center gap-2 border-b border-hairline py-1 pl-3 pr-1.5 font-mono text-[length:var(--text-xs)] text-neutral-mid"
          data-testid="bash-task-output-file-row"
        >
          <FileText class="size-3 shrink-0" />
          <span
            class="min-w-0 flex-1 truncate"
            :title="displayEntry.outputFile"
            data-testid="bash-task-output-file"
          >{{ displayEntry.outputFile }}</span>
          <Button
            variant="ghost"
            size="icon"
            class="size-7 shrink-0 rounded-[var(--radius-sm)] p-0 text-neutral-dim hover:text-neutral-fg"
            :title="copied === 'outputFile' ? t('panel.sideDrawer.bashTaskCopied') : t('panel.sideDrawer.bashTaskCopyOutputFile')"
            data-testid="bash-task-copy-output-file"
            @click="copyOutputFile"
          >
            <Check v-if="copied === 'outputFile'" class="size-3" />
            <Copy v-else class="size-3" />
          </Button>
        </div>
        <!-- 输出尾部（事件驱动跟随：outputChanged / updated 帧边沿重拉；lost = 输出文件已清理/丢失） -->
        <div class="min-h-0 flex-1 overflow-auto" data-testid="bash-task-output-scroll">
          <div
            v-if="outputLost"
            class="px-3.5 py-3 text-[length:var(--text-2xs)] text-neutral-dim"
            data-testid="bash-task-output-unavailable"
          >{{ t('panel.sideDrawer.bashTaskOutputUnavailable') }}</div>
          <template v-else>
            <div
              v-if="outputLines.length > 0"
              class="overflow-x-auto px-3.5 py-3 font-mono text-[length:var(--text-xs)] leading-[1.75]"
              data-testid="bash-task-output"
              :aria-label="t('panel.sideDrawer.bashTaskOutputTitle')"
            >
              <div
                v-for="(line, index) in outputLines"
                :key="index"
                class="min-h-[1.75em] whitespace-pre-wrap break-all"
                :class="OUTPUT_LINE_TONE_CLASS[line.tone]"
                data-testid="bash-task-output-line"
              >{{ line.text || ' ' }}</div>
            </div>
            <EmptyState
              v-else-if="outputLoaded"
              :icon="FileText"
              :title="t('panel.sideDrawer.bashTaskOutputEmpty')"
              variant="compact"
              test-id="bash-task-output-empty"
            />
          </template>
        </div>
      </div>

      <!-- 底部状态行：运行中（提示 + 两段式终止）/ 已结束（任务已结束 · 终止原因 + 耗时，按钮消失） -->
      <div class="flex shrink-0 items-center justify-between gap-2" data-testid="bash-task-foot">
        <span
          class="min-w-0 truncate text-[length:var(--text-2xs)] text-neutral-dim"
          data-testid="bash-task-foot-text"
        >{{ footText }}</span>
        <span
          v-if="!isRunning"
          class="shrink-0 font-mono text-[length:var(--text-2xs)] text-neutral-dim"
          data-testid="bash-task-foot-duration"
        >{{ durationText }}</span>
        <Button
          v-if="canKill"
          ref="killBtnRef"
          variant="ghost"
          size="dense"
          class="h-[var(--ctl-h-sm)] shrink-0 gap-1 rounded-[var(--radius-sm)] px-2 text-[length:var(--text-xs)]"
          :class="killArmed ? 'border border-danger-soft bg-danger-soft text-danger' : 'text-neutral-mid'"
          :disabled="killing"
          :data-armed="killArmed ? 'true' : undefined"
          data-testid="bash-task-kill"
          @click="onKillClick"
        >
          <Check v-if="killArmed" class="size-3" />
          <X v-else class="size-3" />
          {{ killArmed ? t('panel.sideDrawer.bashTaskKillConfirm') : t('panel.sideDrawer.bashTaskKill') }}
        </Button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, Copy, FileText, SquareTerminal, X } from '@lucide/vue'
import { Button, EmptyState, PaneHead } from '@taiji/ui'
import { isActiveBackgroundTaskState } from '@zhushanwen/extension-protocol'
import { useBashTaskSelection } from '@taiji/core/domain/drawer'
import { createInflightDedup } from '@taiji/core/foundation/create-inflight-dedup'
import { usePanelStore } from '@/stores/panel'
import { useBackgroundTasks } from '@/composables/features/sidebar/useBackgroundTasks'
import type { BackgroundTaskEntry } from '@/lib/background-task-bucket'
import { backgroundTaskOutputLines } from '@/lib/background-task-output'
import type { BackgroundTaskOutputTone } from '@/lib/background-task-output'
import { formatClockDuration } from '@/lib/duration-format'
import * as backgroundTaskApi from '@taiji/core/transport/api/domains/background-task'
import { useToast } from '@/composables/useToast'
import { useCopy } from '@/composables/useCopy'

const { t } = useI18n()
const toast = useToast()
const { copied, copy } = useCopy()
const panelStore = usePanelStore()

/** 焦点 session（split mode per-pane 场景 drawer 单实例跟随 active panel，同 SubagentTab） */
const focusedSid = computed(() => panelStore.focusedSessionId)

// bashTask tab 选中任务（bashTask 内容域选中态 selection/bash-task.ts，display-containers
// §6.6① 五字段迁出后的落点；写入方 = 列表 item 点击，D5④）
const { selectedBackgroundTaskId: selectedTaskId } = useBashTaskSelection()

/** 任务分区只读（状态根由 useBackgroundTasks 持有；本组件零 listener） + 帧边沿订阅 +
 *  输出观测订阅（renderer 侧 refCount 收敛在 useBackgroundTasks 模块级记账）。 */
const {
  current: partition,
  refresh: refreshTasks,
  onFrameEdge,
  acquireOutputWatch,
  releaseOutputWatch,
} = useBackgroundTasks(focusedSid)

const entry = computed<BackgroundTaskEntry | null>(() => {
  const tid = selectedTaskId.value
  if (!tid) return null
  return partition.value.tasks.find((task) => task.taskId === tid) ?? null
})

/** 条目从分区消失（registry LRU 淘汰 / 损坏自愈清表）时的最后已知快照（防 drawer 内容空白） */
const entrySnapshot = ref<BackgroundTaskEntry | null>(null)
watch(entry, (value) => {
  if (value) entrySnapshot.value = value
})
const displayEntry = computed<BackgroundTaskEntry | null>(() => entry.value ?? entrySnapshot.value)

// ── 输出尾部（D7）──

const outputText = ref('')
/** 输出逐行展示（剥 ANSI + 按行分档；模板按文本节点渲染，不经 innerHTML） */
const outputLines = computed(() => backgroundTaskOutputLines(outputText.value))
const outputLost = ref(false)
const outputLoaded = ref(false)
/** D5：回执 truncated 字段（超出字节窗口，默认 32KB）——输出区顶部条件提示 */
const outputTruncated = ref(false)
/** running 计时基准（打开 / 切任务 / 两帧到达边沿重算，零 timer；终态用 durationMs 固定值） */
const now = ref(Date.now())

/**
 * 输出尾部重拉队列（1 跑 + 1 排，零 timer）：模块级共享（多面板实例 / 任务切换共用 key 空间），
 * 内部组装既有原语 createInflightDedup({ trailing: true })（C-data-18 禁手写同构队列）。
 * 在途期间到达的新帧边沿由原语登记补拉标记，settle 后自动再跑一轮（不丢尾随更新）。
 * @data-owner #25（后台命令任务列表：输出尾部消费——尾随重拉队列）
 */
const outputTailDedup = createInflightDedup<void>({ trailing: true })

/** 队列 key = session + taskId（输出尾部面内唯一） */
function outputTailKey(sid: string, taskId: string): string {
  return `${sid}\u0000${taskId}`
}

/** 迟到响应检查：切任务后旧任务的 output reply 不得写进新任务视图 */
let fetchSeq = 0
/** 当前选中任务的队列 key（切任务 / 卸载时清理旧条目） */
let activeTailKey: string | null = null

/** 单次 output tail 拉取：只对仍是当前视图任务的回执落盘（seq 守卫），失败 keep last。 */
async function fetchOutput(sid: string, taskId: string): Promise<void> {
  const seq = ++fetchSeq
  try {
    const reply = await backgroundTaskApi.output(sid, taskId)
    if (seq !== fetchSeq || selectedTaskId.value !== taskId) return
    outputLost.value = reply.lost
    outputText.value = reply.text
    outputTruncated.value = reply.truncated
    outputLoaded.value = true
  } catch (err) {
    // 拉取失败保留上次内容不降级（断连窗口 C6 由拉取兜底自愈）；debug 级防刷屏
    console.debug('[background-task-detail] output fetch failed, keep last', taskId, err)
  }
}

/** 排一次尾随重拉（同 key 在途期间多次触发合并为 settle 后一次补拉，零 timer）。 */
function scheduleOutputTail(sid: string, taskId: string): void {
  activeTailKey = outputTailKey(sid, taskId)
  void outputTailDedup.run(activeTailKey, () => fetchOutput(sid, taskId))
}

// ── 两段式终止状态（按任务 id 分区：切走再切回同一任务时在途互斥/确认态仍在，迟到回执只清自己的键）──

const killArmedTaskIds = reactive(new Set<string>())
const killingTaskIds = reactive(new Set<string>())
const currentTaskId = computed(() => selectedTaskId.value ?? null)
const killArmed = computed(() => {
  const tid = currentTaskId.value
  return tid !== null && killArmedTaskIds.has(tid)
})
const killing = computed(() => {
  const tid = currentTaskId.value
  return tid !== null && killingTaskIds.has(tid)
})

/** 仅 running 可终止（killing 已发令不重复发；终态无按钮） */
const canKill = computed(() => displayEntry.value?.state === 'running')

// 切任务：重置全部视图状态 + 首次拉取（immediate 覆盖挂载首次拉取，D7「打开/切任务时拉一次」）
watch(selectedTaskId, () => {
  fetchSeq += 1
  if (activeTailKey) {
    outputTailDedup.delete(activeTailKey)
    activeTailKey = null
  }
  outputText.value = ''
  outputLost.value = false
  outputLoaded.value = false
  outputTruncated.value = false
  entrySnapshot.value = null
  now.value = Date.now()
  const tid = selectedTaskId.value
  const sid = displayEntry.value?.sessionId ?? focusedSid.value
  if (tid && sid) scheduleOutputTail(sid, tid)
}, { immediate: true })

// ── 帧边沿驱动（realtime-file-refresh E15 / F5 F6）──
// outputChanged（命中选中任务）与 updated（registry 变更，含 exit 边沿）到达 →
// 计时 now 重算 + 尾随重拉 output（1 跑 + 1 排，零 timer）。
onFrameEdge((sid, edge) => {
  const tid = selectedTaskId.value
  if (!tid) return
  const currentSid = displayEntry.value?.sessionId ?? focusedSid.value
  if (sid !== currentSid) return
  if (edge.kind === 'outputChanged' && edge.taskId !== tid) return
  now.value = Date.now()
  scheduleOutputTail(sid, tid)
})

// ── 输出文件观测订阅（E12 / E15）：活动态任务挂 outputWatch，卸载 / 切任务 / 终态退订 ──

/** 当前应持有观测的任务（null = 无任务 / 终态 / 无 sid）；以分区条目为据（条目消失即停，快照只兜元信息） */
const outputWatchTarget = computed<{ sid: string; taskId: string } | null>(() => {
  const value = entry.value
  if (!value || !isActiveBackgroundTaskState(value.state)) return null
  const sid = value.sessionId ?? focusedSid.value
  if (!sid) return null
  return { sid, taskId: value.taskId }
})

/** 本实例当前已 acquire 的观测目标（释放配对用） */
let watchedTarget: { sid: string; taskId: string } | null = null

watch(outputWatchTarget, (next, prev) => {
  if (watchedTarget && (!next || watchedTarget.sid !== next.sid || watchedTarget.taskId !== next.taskId)) {
    releaseOutputWatch(watchedTarget.sid, watchedTarget.taskId)
    watchedTarget = null
  }
  if (next && !watchedTarget) {
    acquireOutputWatch(next.sid, next.taskId)
    watchedTarget = next
  }
  // exit 边沿：活动态 → 终态（仍选中该任务）——至少重拉一次呈现最终输出（B2）
  const old = prev ?? watchedTarget
  const value = entry.value
  if (old && !next && value && value.taskId === old.taskId && old.taskId === selectedTaskId.value && !isActiveBackgroundTaskState(value.state)) {
    scheduleOutputTail(old.sid, old.taskId)
  }
}, { immediate: true })

onBeforeUnmount(() => {
  if (watchedTarget) {
    releaseOutputWatch(watchedTarget.sid, watchedTarget.taskId)
    watchedTarget = null
  }
  if (activeTailKey) {
    outputTailDedup.delete(activeTailKey)
    activeTailKey = null
  }
})

// ── 元信息派生（状态 / 时长 / 退出码 / 终止原因 / 输出范围）──

/** 输出行 tone → 着色 class（字面量映射：Tailwind JIT 静态扫描，禁模板字符串拼接 class） */
const OUTPUT_LINE_TONE_CLASS: Record<BackgroundTaskOutputTone, string> = {
  plain: 'text-neutral-fg-2',
  ok: 'text-success',
  err: 'text-danger',
  cmd: 'text-accent',
  dim: 'text-neutral-dim',
  sum: 'text-neutral-fg [font-weight:var(--fw-mid)]',
}

/** 运行中（含 killing 活跃瞬态）：phead 状态 pill 与时长语义分界 */
const isRunning = computed(
  () => displayEntry.value !== null && isActiveBackgroundTaskState(displayEntry.value.state),
)

const REASON_KEYS = {
  natural: 'panel.sideDrawer.bashTaskReasonNatural',
  timeout: 'panel.sideDrawer.bashTaskReasonTimeout',
  killed: 'panel.sideDrawer.bashTaskReasonKilled',
  'process-exit': 'panel.sideDrawer.bashTaskReasonProcessExit',
  orphaned: 'panel.sideDrawer.bashTaskReasonOrphaned',
} as const

const durationText = computed(() => {
  const value = displayEntry.value
  if (!value) return ''
  if (isRunning.value) return formatClockDuration(now.value - value.startedAt, { padHours: true })
  const ms = value.durationMs ?? (value.endedAt !== undefined ? value.endedAt - value.startedAt : 0)
  return formatClockDuration(ms, { padHours: true })
})

/** reason 文案（仅终态；orphaned 契约缺省 reason，按状态单独承载） */
const reasonText = computed(() => {
  const value = displayEntry.value
  if (!value) return ''
  if (value.state === 'orphaned') return t(REASON_KEYS.orphaned)
  if (value.state !== 'exited' || value.reason === undefined) return ''
  return t(REASON_KEYS[value.reason])
})

/** 退出码文本（runtime 契约：signal 终止 exitCode=null → 显示纯 —（不套 exit 模板）；
 *  运行中缺省 undefined 同样显示 —（验收 T5 / 设计 G10 字面一致） */
const exitCodeText = computed(() => {
  const value = displayEntry.value
  if (!value || value.exitCode === undefined) return '—'
  if (value.exitCode === null) return '—'
  return t('panel.sideDrawer.bashTaskExitCode', { code: value.exitCode })
})

/** 终止原因单元格（缺失显示 —） */
const reasonCellText = computed(() => reasonText.value || '—')

/** 输出范围（截断回执 → 仅显示尾部，否则全量） */
const outputScopeText = computed(() =>
  outputTruncated.value
    ? t('panel.sideDrawer.bashTaskOutputTailOnly')
    : t('panel.sideDrawer.bashTaskOutputFull'),
)

/** 底部状态行文本：运行中提示 / 已结束「任务已结束 · 终止原因」 */
const footText = computed(() => {
  const value = displayEntry.value
  if (!value) return ''
  if (isRunning.value) {
    return killArmed.value
      ? t('panel.sideDrawer.bashTaskFootConfirmHint')
      : t('panel.sideDrawer.bashTaskFootFollow')
  }
  const reason = reasonText.value || t('panel.sideDrawer.bashTaskReasonNatural')
  return t('panel.sideDrawer.bashTaskFootEnded', { reason })
})

/** 时分秒补零宽度（HH:MM:SS 定宽） */
const PAD_WIDTH = 2

/** epoch ms → HH:MM:SS（设计终态样例「开始 14:32:05」） */
function formatClock(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(PAD_WIDTH, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

// ── 两段式终止（D10④ drawer 内同款：第一次点击确认态，再点发 kill）──

/** 终止确认按钮引用（首点 armed 后聚焦确认按钮） */
const killBtnRef = ref<{ $el?: HTMLElement } | null>(null)

function copyCommand(): void {
  const value = displayEntry.value
  if (value) copy(value.command, 'command')
}

/** D5：复制全量输出文件路径（截断提示的全量输出口） */
function copyOutputFile(): void {
  const value = displayEntry.value
  if (value?.outputFile) copy(value.outputFile, 'outputFile')
}

/** 复位两段式终止反馈（按发起任务 id 定向清除：迟到回执不得清掉别的任务的 armed/killing） */
function resetKillFeedback(taskId: string): void {
  killingTaskIds.delete(taskId)
  killArmedTaskIds.delete(taskId)
}

async function onKillClick(): Promise<void> {
  const value = displayEntry.value
  if (!value || killingTaskIds.has(value.taskId)) return
  const taskId = value.taskId
  if (!killArmedTaskIds.has(taskId)) {
    killArmedTaskIds.add(taskId)
    await nextTick()
    killBtnRef.value?.$el?.focus()
    return
  }
  killingTaskIds.add(taskId)
  try {
    const reply = await backgroundTaskApi.kill(value.sessionId, taskId)
    // D6 分支④⑤ toast；killed = 发令成功 → info toast「已终止后台命令」（结束态展示以分区条目回执为准）
    if (reply.reason === 'already-exited') {
      toast.info(t('panel.sideDrawer.bashTaskAlreadyExited'))
    } else if (reply.killed) {
      toast.info(t('panel.sideDrawer.bashTaskKilledToast'))
    } else if (reply.reason === 'identity-unverifiable') {
      toast.warning(t('panel.sideDrawer.bashTaskIdentityUnverifiable'))
    } else if (reply.reason === 'registry-write-failed') {
      toast.warning(t('panel.sideDrawer.bashTaskWriteFailed'))
    }
    // 终止回执后按事实源同步：kill RPC 只落 killing 意图，终态（exited/killed/exitCode=null）
    // 由 extension exit-collector 写 registry；runtime 不保证对此拍发 backgroundTask:updated
    // 广播（仅 pi 事件钩子 / 自写自检触发），面板须主动拉 backgroundTask.list 取最新真值
    // （按需同步查询，事件边沿触发一次，非轮询——ADR-0097 拉为主）。
    await refreshTasks(value.sessionId)
  } catch (err) {
    // 传输层失败（WS 断开/超时，非 D6 矩阵回执）：warning toast 明示终止指令未送达（连接恢复后
    // 可重试），不静默（C-proc-21 失败必须用户可见）；复位两段式等用户重试
    toast.warning(t('panel.sideDrawer.bashTaskKillNotDelivered'))
    console.debug('[background-task-detail] kill rpc failed (transport)', taskId, err)
  } finally {
    resetKillFeedback(taskId)
  }
}
</script>
