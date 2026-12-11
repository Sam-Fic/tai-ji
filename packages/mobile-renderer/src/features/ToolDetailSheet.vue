<script setup lang="ts">
// ToolDetailSheet —— 工具详情底部 Sheet（mobile-v3 P0 枝 2；spec §10.9 / §12.4）。
//
// 概览 / 参数 / 输出三标签 + ‹ › 兄弟步进 + 「查看差异」（G3–G6）。数据 = core chat store
// 按 id 现查（tool-call-lookup 单点，不快照化——running → completed 翻转实时跟随；桌面
// ToolCallDetailPanel 同一数据源同一方向）。只读承接物：无清理 / 重跑 / 编辑动作，footer
// 只有「关闭」与「查看差异」（§10.9「不提供清理输出、编辑参数、重新执行」）。
//
// 能力边界（G3 / Q4=A 裁决）：「复制参数」经 ui useCopy（反馈以写入成功为准——R-①-2 修复
// 后形态），仅 navigator.clipboard 存在（安全上下文）时渲染；LAN http 非安全上下文不渲染
// 入口（长按选择仍可复制）。输出 / 错误 / 参数一律文本插值（零 v-html——子进程文本注入面）；
// 输出超 OUTPUT_FOLD_CHARS 折叠 +「展开全部」（UTF-16 code unit 截断不切坏代理对）；
// outputTruncated「已截断」为防御性分支（真机恒 false，A77——pi 内置工具 50KB 自截 <
// entry 64KB 阈值、store 4KB 层只追加文本 marker 不置 flag），单测承载。
//
// 步进（G3 / §12.4）：兄弟序 = 打开时刻过程卡窗口内工具行 id 序（载荷 toolCallSiblingIds），
// ‹ › 只改本地 index（不发 openSheet、不替换槽位——同 Sheet 内换工具）；首尾禁用不回绕；
// 步进不改焦点起点（起点恒属于最初打开者，sheet-manager 单源）。
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button, Sheet } from '@taiji/ui'
import { Check, ChevronLeft, ChevronRight, Copy } from '@lucide/vue'
import type { ToolCall } from '@taiji/shared'
import { buildToolCallTarget, JSON_PRINT_INDENT, PARAM_TEXT_MAX } from '@taiji/ui/features/chat/tool-call-detail-target'
import { useCopy } from '@taiji/ui/features/chat/useCopy'
import { chatStore } from '../shell/app-runtime'
import { showToast } from '../shell/toast'
import { findToolCall } from './tool-call-lookup'
import { OUTPUT_FOLD_CHARS, foldOutputText } from './tool-detail-sheet-constants'

const props = defineProps<{
  open: boolean
  /** 载荷归属会话（sheetState 载荷透传；空串 = 全关，不查 store） */
  sessionId: string
  /** 工具调用 id（载荷主键） */
  toolCallId: string
  /** 打开时刻过程卡窗口内兄弟工具行 id 序（‹ › 步进序） */
  toolCallSiblingIds: readonly string[]
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'openDiff', filePath: string): void
}>()

const { t } = useI18n()

// ── 数据现查（open 才查 store；载荷 id 变化重置步进位与展开态）────────────────

const messages = computed(() => (props.open && props.sessionId !== '' ? chatStore.getMessages(props.sessionId) : []))

const siblingIds = computed(() => (props.toolCallSiblingIds.length > 0 ? props.toolCallSiblingIds : [props.toolCallId]))

/** 步进游标（本地 index；载荷 id 变化时重定位——不重挂载、不替换槽位） */
const stepIndex = ref(0)
const expanded = ref(false)

const currentId = computed(
  () => siblingIds.value[Math.min(stepIndex.value, siblingIds.value.length - 1)] ?? props.toolCallId,
)

const tool = computed<ToolCall | null>(() => findToolCall(messages.value, currentId.value))

watch(
  // 载荷三元组整体观测（card-01-1）：同 id 携新兄弟表重开（同名幂等更新载荷 / Sheet 开着
  // 时撤回兄弟行）时游标按新表重定位——只观测 id 会沿用旧游标指向邻位工具；open 依赖
  // 覆盖 App.vue 关闭清载荷（id→''/siblings→[]）后的重开重定位。
  () => [props.toolCallId, props.toolCallSiblingIds, props.open] as const,
  ([id, ids]) => {
    const idx = ids.indexOf(id)
    stepIndex.value = idx >= 0 ? idx : 0
    expanded.value = false
  },
  { immediate: true },
)

// ── 步进（首尾禁用不回绕；只改本地 index，不发 openSheet）────────────────────

const canStepPrev = computed(() => stepIndex.value > 0)
const canStepNext = computed(() => stepIndex.value < siblingIds.value.length - 1)

function step(delta: -1 | 1): void {
  const next = stepIndex.value + delta
  if (next < 0 || next > siblingIds.value.length - 1) return
  stepIndex.value = next
}

// ── 标签态 ────────────────────────────────────────────────────────────────

type DetailTab = 'overview' | 'params' | 'output'
const stepTab = ref<DetailTab>('overview')
const TAB_LABEL_KEYS: Record<DetailTab, string> = {
  overview: 'mobile.toolDetail.tabOverview',
  params: 'mobile.toolDetail.tabParams',
  output: 'mobile.toolDetail.tabOutput',
}

// ── 四状态词表（含 end_not_received——未收到结果不冒称失败，G3）───────────────

const statusLabel = computed(() => {
  switch (tool.value?.status) {
    case 'running':
      return t('mobile.toolDetail.statusRunning')
    case 'completed':
      return t('mobile.toolDetail.statusCompleted')
    case 'error':
      return t('mobile.toolDetail.statusError')
    case 'end_not_received':
      return t('mobile.toolDetail.statusEndNotReceived')
    default:
      return ''
  }
})

/** 耗时换算档（<1s 显 ms，≥1s 显秒） */
const MS_PER_SECOND = 1000

/** 耗时（endTime 缺失不渲染——不产 NaN） */
const durationLabel = computed(() => {
  const end = tool.value?.endTime
  if (tool.value === null || end === undefined) return ''
  const ms = Math.max(0, end - tool.value.startTime)
  return ms < MS_PER_SECOND ? `${ms}ms` : `${(ms / MS_PER_SECOND).toFixed(1)}s`
})

const sheetTitle = computed(() => t('mobile.toolDetail.title', { name: tool.value?.toolName ?? currentId.value }))
const sheetDescription = computed(() => {
  const base = t('mobile.toolDetail.description', { id: currentId.value, status: statusLabel.value })
  const duration = durationLabel.value
  return duration === '' ? base : `${base} · ${duration}`
})

// ── 概览（元信息网格；「语义摘要」无事实源不渲染——G3 显式取舍）──────────────

type MetaCell = { label: string; value: string; testid?: string }
const overviewCells = computed<MetaCell[]>(() => {
  const toolValue = tool.value
  if (toolValue === null) return []
  const inputObj =
    toolValue.input && typeof toolValue.input === 'object' ? (toolValue.input as Record<string, unknown>) : {}
  const target = buildToolCallTarget(inputObj, toolValue)
  const cells: MetaCell[] = [
    { label: t('mobile.toolDetail.tool'), value: toolValue.toolName, testid: 'tool-detail-meta-tool' },
    { label: t('mobile.toolDetail.id'), value: toolValue.id, testid: 'tool-detail-meta-id' },
    { label: t('mobile.toolDetail.status'), value: statusLabel.value, testid: 'tool-detail-meta-status' },
  ]
  const duration = durationLabel.value
  if (duration !== '') {
    cells.push({ label: t('mobile.toolDetail.duration'), value: duration, testid: 'tool-detail-meta-duration' })
  }
  if (target !== null) {
    // 命令 / 路径分标签呈现（bash 的 command 不得误标为路径，T1 ⑪）；其余摘要类不占行
    if (target.kind === 'command') {
      cells.push({ label: t('mobile.toolDetail.command'), value: target.text })
    } else if (target.kind === 'path') {
      cells.push({ label: t('mobile.toolDetail.path'), value: target.text })
    } else if (target.kind === 'pattern' && target.pathTarget !== undefined) {
      cells.push({ label: t('mobile.toolDetail.path'), value: target.pathTarget.text })
    }
  }
  const stat = toolValue.diffStat
  if (stat !== undefined) {
    // diffStat 缺省不渲假 +0 −0（T1 ⑩）；数值来自 core computeToolCallFill 同一口径
    cells.push({
      label: t('mobile.toolDetail.lines'),
      value: `+${stat.additions} −${stat.deletions}`,
      testid: 'tool-detail-meta-diffstat',
    })
  }
  return cells
})

// ── 参数（JSON 代码块横滚 + 复制入口；仅安全上下文渲染，Q4=A）─────────────────

const paramsJson = computed(() => {
  const input = tool.value?.input
  if (input === undefined || input === null) return ''
  try {
    return JSON.stringify(input, null, JSON_PRINT_INDENT)
  } catch {
    return String(input)
  }
})

const hasClipboard = computed(() => typeof navigator !== 'undefined' && navigator.clipboard !== undefined)
const COPY_KEY = 'tool-detail'
const { copied, copy } = useCopy()

// 复制成功 Toast（§17.4 低风险成功反馈）：useCopy 的 copied 仅写入成功才置位（R-①-2），
// 以置位沿为事实信号发 Toast，不假成功；按住内联「已复制」标签互换保留（按钮自反馈），
// Toast 承担视线不在按钮上时的壳级确认。1.2s 反馈窗内重复复制无置位沿（copied 已是同
// key）不重发 Toast——内联标签持续在场，反馈不缺席。
watch(copied, (key) => {
  if (key === COPY_KEY) showToast(t('mobile.toast.copied'))
})

function onCopyParams(): void {
  copy(paramsJson.value, COPY_KEY)
}

/** 参数超长视觉提示（不折叠内容——代码块横滚可达全部） */
const paramsLong = computed(() => paramsJson.value.length > PARAM_TEXT_MAX)

// ── 输出（纯文本插值；error 独立 alert 条；store 4KB marker 原样随文本；8KB 折叠）────

const outputText = computed(() => tool.value?.output ?? '')

const foldedOutput = computed(() =>
  expanded.value ? { text: outputText.value, folded: false } : foldOutputText(outputText.value, OUTPUT_FOLD_CHARS),
)

// ── 「查看差异」（G6：write / edit 且 input.path 非空——谓词同一函数，无假入口）─────

const diffTargetPath = computed<string | null>(() => {
  const toolValue = tool.value
  const name = toolValue?.toolName
  if (name !== 'write' && name !== 'edit') return null
  const inputObj =
    toolValue !== null && toolValue.input && typeof toolValue.input === 'object'
      ? (toolValue.input as Record<string, unknown>)
      : {}
  const path = inputObj.path
  return typeof path === 'string' && path !== '' ? path : null
})

function onOpenDiff(): void {
  const path = diffTargetPath.value
  if (path !== null) emit('openDiff', path)
}
</script>

<template>
  <Sheet
    :open="props.open"
    :title="sheetTitle"
    :description="sheetDescription"
    class="mobile-sheet-tool-detail"
    @update:open="(v: boolean) => { if (!v) emit('close') }"
  >
    <div class="flex min-h-0 flex-col" data-testid="tool-detail-sheet">
      <!-- 空态：工具不存在（消息被撤回 / 窗口变化）——非空白面板，可关闭（G5） -->
      <div
        v-if="tool === null"
        class="flex flex-col items-start gap-3 py-6"
        data-testid="tool-detail-unavailable"
        role="alert"
      >
        <p class="text-[length:var(--m-text-sub)] text-neutral-mid">{{ t('mobile.toolDetail.unavailable') }}</p>
      </div>

      <template v-else>
        <!-- 步进行（‹ › 首尾禁用不回绕；序号 i / n = 桌面 ToolCallDetailPanel 同源） -->
        <div class="flex flex-none items-center justify-end gap-1 pb-1">
          <Button
            variant="ghost"
            size="sm"
            class="h-7 w-7 p-0 text-neutral-dim disabled:opacity-40"
            :disabled="!canStepPrev"
            :aria-label="t('mobile.toolDetail.prev')"
            :title="t('mobile.toolDetail.prev')"
            data-testid="tool-detail-prev"
            @click="step(-1)"
          >
            <ChevronLeft class="size-4" />
          </Button>
          <span
            class="min-w-9 text-center font-mono text-[length:var(--m-text-cap)] tabular-nums text-neutral-dim"
            data-testid="tool-detail-count"
          >{{ stepIndex + 1 }} / {{ siblingIds.length }}</span>
          <Button
            variant="ghost"
            size="sm"
            class="h-7 w-7 p-0 text-neutral-dim disabled:opacity-40"
            :disabled="!canStepNext"
            :aria-label="t('mobile.toolDetail.next')"
            :title="t('mobile.toolDetail.next')"
            data-testid="tool-detail-next"
            @click="step(1)"
          >
            <ChevronRight class="size-4" />
          </Button>
        </div>

        <!-- 标签行（role=tab + aria-selected 读屏语义） -->
        <div class="flex flex-none gap-1 pb-2" role="tablist">
          <Button
            variant="ghost"
            size="sm"
            class="h-8 rounded-full px-3 text-[length:var(--m-text-sub)]"
            :class="stepTab === 'overview' ? 'bg-surface-2 text-neutral-fg' : 'text-neutral-mid'"
            role="tab"
            :aria-selected="stepTab === 'overview'"
            data-testid="tool-detail-tab-overview"
            @click="stepTab = 'overview'"
          >
            {{ t(TAB_LABEL_KEYS.overview) }}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            class="h-8 rounded-full px-3 text-[length:var(--m-text-sub)]"
            :class="stepTab === 'params' ? 'bg-surface-2 text-neutral-fg' : 'text-neutral-mid'"
            role="tab"
            :aria-selected="stepTab === 'params'"
            data-testid="tool-detail-tab-params"
            @click="stepTab = 'params'"
          >
            {{ t(TAB_LABEL_KEYS.params) }}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            class="h-8 rounded-full px-3 text-[length:var(--m-text-sub)]"
            :class="stepTab === 'output' ? 'bg-surface-2 text-neutral-fg' : 'text-neutral-mid'"
            role="tab"
            :aria-selected="stepTab === 'output'"
            data-testid="tool-detail-tab-output"
            @click="stepTab = 'output'"
          >
            {{ t(TAB_LABEL_KEYS.output) }}
          </Button>
        </div>

        <!-- 失败态提示条：独立于标签（任意标签下都可见——T1 ⑧ 开行即读，不依赖切到输出；
             end_not_received 不入此分支——未确认 ≠ 失败） -->
        <div
          v-if="tool.status === 'error'"
          class="mb-2 flex-none rounded-[var(--radius)] bg-danger-soft px-2.5 py-2 text-[length:var(--m-text-sub)] text-danger"
          data-testid="tool-detail-error"
          role="alert"
        >{{ tool.error !== undefined && tool.error !== '' ? tool.error : t('mobile.toolDetail.statusError') }}</div>

        <!-- 概览：元信息网格（无语义摘要段——无事实源不渲染，G3） -->
        <div v-if="stepTab === 'overview'" class="grid grid-cols-2 gap-2" data-testid="tool-detail-overview">
          <div
            v-for="cell in overviewCells"
            :key="cell.label"
            class="min-w-0 rounded-[var(--radius)] bg-surface-2 px-2.5 py-2"
            :data-testid="cell.testid"
          >
            <div class="text-[length:var(--m-text-cap)] text-neutral-dim">{{ cell.label }}</div>
            <div class="mt-0.5 break-all font-mono text-[length:var(--m-text-sub)] text-neutral-fg">{{ cell.value }}</div>
          </div>
        </div>

        <!-- 参数：JSON 代码块（whitespace-pre 横向滚动不换行）+ 复制入口 -->
        <div v-else-if="stepTab === 'params'" class="flex min-w-0 flex-col gap-2" data-testid="tool-detail-params">
          <pre
            class="max-h-56 overflow-auto rounded-[10px] bg-bg-input p-2.5 font-mono text-[length:var(--m-text-cap)] leading-[1.65] whitespace-pre text-neutral-fg"
            data-testid="tool-detail-params-code"
          >{{ paramsJson }}</pre>
          <div v-if="paramsLong" class="text-[length:var(--m-text-cap)] text-neutral-dim">
            {{ t('mobile.toolDetail.paramsLong') }}
          </div>
          <Button
            v-if="hasClipboard"
            variant="secondary"
            size="sm"
            class="h-9 w-fit gap-1.5 px-3"
            data-testid="tool-detail-copy-params"
            @click="onCopyParams"
          >
            <Check v-if="copied === COPY_KEY" class="size-3.5 text-success" />
            <Copy v-else class="size-3.5" />
            <span role="status">{{ copied === COPY_KEY ? t('mobile.toolDetail.copied') : t('mobile.toolDetail.copyParams') }}</span>
          </Button>
        </div>

        <!-- 输出：只读文本块（内部滚动；store 4KB marker 原样随文本；8KB 折叠） -->
        <div v-else class="flex min-w-0 flex-col gap-2" data-testid="tool-detail-output-section">
          <div
            v-if="tool.outputTruncated === true"
            class="text-[length:var(--m-text-cap)] text-neutral-dim"
            data-testid="tool-detail-output-truncated"
          >{{ t('mobile.toolDetail.truncated') }}</div>
          <pre
            class="max-h-64 overflow-auto rounded-[10px] bg-bg-input p-2.5 font-mono text-[length:var(--m-text-cap)] leading-[1.65] whitespace-pre-wrap break-all text-neutral-fg"
            data-testid="tool-detail-output"
          >{{ foldedOutput.text }}</pre>
          <Button
            v-if="foldedOutput.folded"
            variant="secondary"
            size="sm"
            class="h-9 w-fit px-3"
            data-testid="tool-detail-output-expand"
            @click="expanded = true"
          >
            {{ t('mobile.toolDetail.expandAll') }}
          </Button>
        </div>
      </template>
    </div>

    <template #footer>
      <Button
        v-if="tool !== null && diffTargetPath !== null"
        variant="ghost"
        size="sm"
        class="h-10"
        data-testid="tool-detail-open-diff"
        @click="onOpenDiff"
      >
        {{ t('mobile.toolDetail.openDiff') }}
      </Button>
      <Button variant="default" size="sm" class="h-10" data-testid="tool-detail-close" @click="emit('close')">
        {{ t('mobile.toolDetail.close') }}
      </Button>
    </template>
  </Sheet>
</template>
