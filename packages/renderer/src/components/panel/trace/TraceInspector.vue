<template>
  <!--
    展示组件 · trace-inspector（session-trace D5b：drawer trace 一级 tab 的详情面板）。
    drawer-restyle G13/F26：右侧只展示单个 block（条目列表在主窗口 TraceView，本面板不渲染
    任何条目/块列表，也无返回按钮）。选中 entry 默认展示第 2 个 block（不足 2 个展示第 1 个）；
    内部 key 保持 `<entryKey>#block-N`（N 0 基）不改，显示与脚注一律 1 基。
    非 block 详情（USER / TOOL / COMPACTED / SESSION / MALFORMED 等无 content block 的 entry）
    保留文本全文 / kind 特化 kv / 原始 JSON 兜底。
    正文可鼠标框选复制（body 容器 select-text——全局 user-select:none 下的恢复点）。
  -->
  <div v-if="row" class="flex h-full min-h-0 flex-col" data-testid="trace-inspector">
    <!-- phead：类型徽标 + 1 基定位 + ‹ › 步进（边界禁用）+ 复制 JSON。
         头行节奏对齐抽屉头行统一内缩（px-3.5 / pt-2 pb-1.5）。 -->
    <div class="flex flex-shrink-0 items-center gap-1.5 border-b border-hairline px-3.5 pb-1.5 pt-2">
      <span
        class="shrink-0 rounded px-1.5 py-px font-mono text-[length:var(--text-3xs)] tracking-wide"
        :class="badgeClass"
        data-testid="trace-inspector-badge"
      >{{ badgeLabel }}</span>
      <span
        class="min-w-0 truncate font-mono text-[length:var(--text-2xs)] text-neutral-fg"
        data-testid="trace-inspector-position"
      >#{{ row.seq }}<template v-if="block !== null"> · block {{ (blockIndex ?? 0) + 1 }} / {{ blockCount }}</template><template v-if="time"> · {{ time }}</template></span>
      <Button
        variant="ghost"
        size="sm"
        class="ml-1 h-5 w-5 shrink-0 p-0 text-neutral-dim hover:text-neutral-fg disabled:opacity-40"
        :disabled="!canStepBlock(-1)"
        :title="t('panel.message.aggDetailPrev')"
        data-testid="trace-inspector-prev"
        @click="stepBlock(-1)"
      >
        <ChevronLeft class="size-3" />
      </Button>
      <Button
        variant="ghost"
        size="sm"
        class="h-5 w-5 shrink-0 p-0 text-neutral-dim hover:text-neutral-fg disabled:opacity-40"
        :disabled="!canStepBlock(1)"
        :title="t('panel.message.aggDetailNext')"
        data-testid="trace-inspector-next"
        @click="stepBlock(1)"
      >
        <ChevronRight class="size-3" />
      </Button>
      <Button
        variant="ghost"
        size="sm"
        class="ml-auto h-5 gap-1 px-1.5 text-[length:var(--text-2xs)] text-neutral-dim hover:text-neutral-fg"
        data-testid="trace-inspector-copy"
        @click="copy(rawJson, 'entry')"
      >
        <Check v-if="copied === 'entry'" class="size-3 text-success" />
        <Copy v-else class="size-3" />
        {{ t(copied === 'entry' ? 'panel.trace.inspectorCopied' : 'panel.trace.inspectorCopy') }}
      </Button>
    </div>
    <!-- 脚注：block 态 1 基（与头部定位同基准）；其余 entry 保留来源说明 -->
    <p
      class="flex-shrink-0 px-3.5 pb-1.5 pt-1 text-[length:var(--text-sm)] text-neutral-mid"
      data-testid="trace-inspector-footnote"
    >{{ block !== null ? t('panel.trace.inspectorBlockFootnote', { index: (blockIndex ?? 0) + 1, total: blockCount }) : t('panel.trace.inspectorSubtitle') }}</p>
    <!-- body：单 block / 非 block 详情（select-text：全局 user-select:none 的内容区恢复点） -->
    <div class="min-h-0 flex-1 select-text overflow-y-auto px-3.5 pb-4" data-testid="trace-inspector-body">
      <!-- 损坏行恢复指引（§3.1）：打开 JSONL 所在目录（Electron reveal-in-folder IPC →
           shell.showItemInFolder；路径来自快照 filePath，未落盘/未知时置灰）。
           [RD-2#6] 行号未知（协议/版本漂移防御）：不承诺行定位、不给出打开目录动作 -->
      <div
        v-if="row.kind === 'MALFORMED'"
        class="mb-2 flex flex-wrap items-center gap-2 rounded-sm border border-hairline bg-bg-input px-2.5 py-2"
        data-testid="trace-malformed-actions"
      >
        <Button
          v-if="malformedLine !== null"
          variant="ghost"
          size="sm"
          :disabled="revealPath === null || remoteRevealBlocked"
          :title="remoteRevealBlocked ? t('remoteMode.revealDisabled') : undefined"
          class="h-5 gap-1 px-1.5 text-[length:var(--text-2xs)] text-neutral-dim"
          data-testid="trace-malformed-reveal"
          @click="onRevealFolder"
        >
          <FolderOpen class="size-3" />
          {{ t('panel.trace.malformedOpenDir') }}
        </Button>
        <span class="min-w-0 flex-1 text-[length:var(--text-2xs)] text-neutral-faint">{{
          malformedLine !== null
            ? t('panel.trace.malformedHint', { line: malformedLine })
            : t('panel.trace.malformedHintUnknownLine')
        }}</span>
      </div>

      <!-- 单 block 正文：按类型分支（thinking 引用卡 / text 13px pre-wrap / toolCall kv+arguments+跳工具结果） -->
      <template v-if="block !== null">
        <div
          v-if="block.kind === 'thinking'"
          class="mb-2 border-l-2 border-reasoning pl-3"
          data-testid="trace-inspector-thinking"
        >
          <p class="mb-1 font-mono text-[length:var(--text-3xs)] uppercase tracking-wide text-neutral-faint">thinking</p>
          <p
            class="whitespace-pre-wrap text-[length:var(--text-sm)] leading-[1.85] text-neutral-fg-2"
            data-testid="trace-inspector-block-content"
          >{{ block.redacted ? t('panel.trace.blockRedacted') : block.text }}</p>
        </div>
        <p
          v-else-if="block.kind === 'text'"
          class="mb-2 whitespace-pre-wrap text-[length:var(--text-sm)] leading-[1.85] text-neutral-fg"
          data-testid="trace-inspector-block-content"
        >{{ block.text }}</p>
        <template v-else-if="block.kind === 'toolCall'">
          <div class="mb-2 grid grid-cols-[88px_1fr] gap-x-2 gap-y-1 text-[length:var(--text-2xs)]" data-testid="trace-inspector-block-kv">
            <span class="text-neutral-faint">toolName</span>
            <span class="min-w-0 break-all font-mono text-neutral-mid">{{ block.name }}</span>
            <span class="text-neutral-faint">toolCallId</span>
            <span class="min-w-0 break-all font-mono text-neutral-mid">{{ block.callId }}</span>
          </div>
          <div class="mb-2 overflow-hidden rounded-[var(--radius-sm)] border border-hairline" data-testid="trace-inspector-arguments-card">
            <div class="border-b border-hairline px-2.5 py-1.5 text-[length:var(--text-2xs)] [font-weight:var(--fw-mid)] text-neutral-dim">arguments</div>
            <pre
              class="m-0 overflow-x-auto whitespace-pre-wrap bg-bg-input p-2.5 font-mono text-[length:var(--text-2xs)] leading-relaxed text-neutral-mid"
              data-testid="trace-inspector-block-arguments"
            >{{ blockArgumentsJson }}</pre>
          </div>
          <Button
            v-if="block.callId"
            variant="ghost"
            size="sm"
            class="mb-2 h-5 gap-1 px-1.5 text-[length:var(--text-2xs)] text-accent hover:underline"
            data-testid="trace-inspector-jump-tool-result"
            :title="t('panel.trace.jumpToolResult')"
            @click="onJumpToolResult"
          >
            <ArrowRight class="size-3" />
            {{ t('panel.trace.jumpToolResult') }}
          </Button>
        </template>
        <pre
          v-else
          class="mb-2 overflow-x-auto whitespace-pre-wrap rounded-sm bg-bg-input p-2.5 font-mono text-[length:var(--text-2xs)] leading-relaxed text-neutral-mid"
          data-testid="trace-inspector-block-content"
        >{{ safeJson(block.kind === 'unknown' ? block.raw : block) }}</pre>
      </template>

      <!-- 非 block entry：文本全文 / kind 特化 kv（无条目/块列表——列表在主窗口） -->
      <template v-else>
        <pre v-if="preText !== null" class="mb-2 overflow-x-auto whitespace-pre-wrap rounded-sm bg-bg-input p-2.5 font-mono text-[length:var(--text-2xs)] leading-relaxed text-neutral-mid">{{ preText }}</pre>
        <div class="mb-2 flex flex-col gap-1.5">
          <div v-for="kv in detailKv" :key="kv.k" class="flex items-baseline gap-2 text-[length:var(--text-2xs)]">
            <span class="w-20 flex-shrink-0 text-neutral-faint">{{ kv.k }}</span>
            <Button
              v-if="kv.action === 'jump-parent'"
              variant="ghost"
              size="sm"
              class="h-auto min-w-0 justify-start break-all px-0 py-0 font-mono text-[length:var(--text-2xs)] text-accent hover:underline"
              data-testid="trace-inspector-jump-parent"
              :title="t('panel.trace.jumpParentTitle')"
              @click="onJumpParent"
            >{{ kv.v }} <ArrowUpRight class="size-3" /></Button>
            <span v-else class="min-w-0 break-all font-mono text-[length:var(--text-2xs)] text-neutral-mid" :class="kv.tone === 'bad' ? 'text-danger' : kv.tone === 'ok' ? 'text-success' : ''">{{ kv.v }}</span>
            <!-- 行尾右侧弱标注（usage 桶语义解释；「不进 context」同款视觉档位） -->
            <span v-if="kv.hint" class="ml-auto shrink-0 font-mono text-[length:var(--text-3xs)] text-neutral-faint">{{ kv.hint }}</span>
          </div>
        </div>
      </template>

      <!-- 原始 JSON（通用兜底，G1 不丢信息；默认折叠减少视觉噪音；block 态为当前 block 原文） -->
      <details class="group/raw mb-1">
        <summary class="cursor-pointer select-none text-[length:var(--text-3xs)] uppercase tracking-wide text-neutral-faint hover:text-neutral-mid">{{ t('panel.trace.inspectorRaw') }}</summary>
        <pre class="mt-1 overflow-x-auto whitespace-pre-wrap rounded-sm bg-bg-input p-2.5 font-mono text-[length:var(--text-3xs)] leading-relaxed text-neutral-dim">{{ rawJson }}</pre>
      </details>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * inspector 详情渲染（单 block 模式）。数据源 = useTraceRows 共享派生（与 TraceView 同源）。
 * 选中解析：selectedKey 为 `<entryKey>#block-N`（0 基）或 entry key——block 态展示该 block
 * 正文；entry key 且为 ASSISTANT 时默认展示第 2 个 block（不足 2 个展示第 1 个）；其余
 * entry 保留文本全文 / kv / 原始 JSON 兜底。步进写回 block key（内部键基准 0 基不改）。
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowRight, ArrowUpRight, Check, ChevronLeft, ChevronRight, Copy, FolderOpen } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { selectToolCall } from '@taiji/core/domain/drawer'
import { extractContentBlocks } from '@taiji/core/domain/session-trace'
import type { TraceContentBlock, TraceRow } from '@taiji/core/domain/session-trace'
import { useTraceRows } from '@/composables/features/trace/useTraceRows'
import {
  selectTraceEntry,
  useSessionTrace,
} from '@/composables/features/trace/useSessionTrace'
import { parseTraceBlockKey, traceBlockKey } from '@/composables/features/trace/trace-display-items'
import { jumpToParentSession } from '@/composables/features/trace/useTraceJump'
import { useToast } from '@/composables/useToast'
import { useCopy } from '@/composables/useCopy'
import { revealInFolder } from '@/lib/ipc'
import { remoteHandlingActive, guardRemoteHandling } from '@/lib/remote-mode-handling'
import {
  blockBadgeLabel,
  INSPECTOR_BLOCK_BADGE_CLASS,
  KIND_BADGE_CLASS,
} from './trace-kind-style'
import { buildTraceDetailKv } from './trace-inspector-kv'
import { buildTracePreText } from './trace-inspector-pretext'

const props = defineProps<{
  sessionId: string
}>()

const { t } = useI18n()
const { copied, copy } = useCopy()
const { error: toastError } = useToast()
const { partition } = useSessionTrace()
const rows = useTraceRows()

function contentOf(r: TraceRow): unknown {
  return (r.entry as { message?: { content?: unknown } } | undefined)?.message?.content
}

/** 选中 entry 时的默认 block 下标（0 基 1 = 显示第 2 个；不足 2 个回落第 1 个）。 */
const DEFAULT_BLOCK_INDEX = 1

/** ASSISTANT 行的归一化 content blocks（其余 kind 恒空——非 block entry 走详情分支）。 */
function blocksOf(r: TraceRow): TraceContentBlock[] {
  return r.kind === 'ASSISTANT' ? extractContentBlocks(contentOf(r)) : []
}

/** 选中解析：entry key → 默认第 2 个 block（不足 2 个第 1 个）；block key → 该下标（越界收敛）。 */
const selection = computed<{ row: TraceRow; blocks: TraceContentBlock[]; blockIndex: number | null } | null>(() => {
  const key = partition.value.selectedKey
  if (!key) return null
  const parsed = parseTraceBlockKey(key)
  const row = rows.value.find((r) => r.key === (parsed ? parsed.parentKey : key)) ?? null
  if (!row) return null
  const blocks = blocksOf(row)
  if (blocks.length === 0) return { row, blocks, blockIndex: null }
  if (parsed) {
    const index = Math.min(Math.max(parsed.index, 0), blocks.length - 1)
    return { row, blocks, blockIndex: index }
  }
  return { row, blocks, blockIndex: blocks.length > DEFAULT_BLOCK_INDEX ? DEFAULT_BLOCK_INDEX : 0 }
})

const row = computed<TraceRow | null>(() => selection.value?.row ?? null)
const blocks = computed<TraceContentBlock[]>(() => selection.value?.blocks ?? [])
const blockCount = computed<number>(() => blocks.value.length)
const blockIndex = computed<number | null>(() => selection.value?.blockIndex ?? null)
const block = computed<TraceContentBlock | null>(() => {
  const i = blockIndex.value
  return i === null ? null : blocks.value[i] ?? null
})

/** phead badge：block 态显示 block 类型（inspector 专用配色），非 block 显示 entry kind。 */
const badgeClass = computed(() =>
  block.value ? INSPECTOR_BLOCK_BADGE_CLASS[block.value.kind] : row.value ? KIND_BADGE_CLASS[row.value.kind] : '',
)
const badgeLabel = computed(() => (block.value ? blockBadgeLabel(block.value) : row.value?.kind ?? ''))

const time = computed(() => {
  const ts = row.value?.timestamp
  if (!ts) return ''
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(ts)
  return m ? m[2] : ''
})

/** block 步进边界：第 1 个时 ‹ 禁用，末个时 › 禁用（中间可切）。 */
function canStepBlock(delta: number): boolean {
  const i = blockIndex.value
  if (i === null) return false
  const next = i + delta
  return next >= 0 && next < blocks.value.length
}

/** 步进写回 block key（内部键 `<entryKey>#block-N` 0 基不改）。 */
function stepBlock(delta: number): void {
  const r = row.value
  const i = blockIndex.value
  if (!r || i === null) return
  const next = i + delta
  if (next < 0 || next >= blocks.value.length) return
  selectTraceEntry(props.sessionId, traceBlockKey(r.key, next))
}

/** 文本全文层（构造逻辑提取在 trace-inspector-pretext；block 态不出该层）。 */
const preText = computed<string | null>(() => {
  const r = row.value
  if (!r || block.value !== null) return null
  return buildTracePreText(r)
})

/** toolCall arguments 展示 JSON（[RD-2#5] 经 safeJson 统一检查：解析失败/超限降级占位，不让 inspector 崩）。 */
const blockArgumentsJson = computed(() => {
  const b = block.value
  if (!b || b.kind !== 'toolCall') return ''
  return safeJson(b.arguments ?? {})
})

/** 「查看该工具结果 →」跳工具调用面板（复用既有 selectToolCall 通道：写选中 + 切 tab）。 */
function onJumpToolResult(): void {
  const b = block.value
  if (!b || b.kind !== 'toolCall' || !b.callId) return
  selectToolCall(b.callId, [b.callId])
}

/** kind 特化标量 kv（构造逻辑提取在 trace-inspector-kv，meta SSOT 不二次解析 entry）。 */
const detailKv = computed(() => (row.value ? buildTraceDetailKv(row.value, t) : []))

/** 溯源跳转（§3.1 样例 5）：与 TraceView 的 SESSION 行链接同一编排。 */
async function onJumpParent(): Promise<void> {
  const r = row.value
  if (!r || r.kind !== 'SESSION') return
  const ref = r.meta.parentSession
  if (typeof ref !== 'string' || !ref) return
  const forkId = typeof r.meta.forkEntryId === 'string' ? r.meta.forkEntryId : undefined
  try {
    const result = await jumpToParentSession(props.sessionId, ref, forkId)
    if (!result.ok) {
      toastError(t(result.reason === 'target_not_found' ? 'panel.trace.jumpTargetNotFound' : 'panel.trace.jumpLoadFailed'))
    }
  } catch (e) {
    // jumpToParentSession 内部 await selectSession 会 throw（切 session 失败）——裸
    // reject 成 unhandled 且零反馈；对齐同文件 onRevealFolder 的 catch+toast 先例
    console.error('[trace] jump to parent session failed:', e)
    toastError(t('panel.trace.jumpLoadFailed'))
  }
}

/** reveal 数据源：分区快照透传的 session JSONL 绝对路径（未知 → 按钮置灰）。 */
const revealPath = computed<string | null>(() => partition.value.filePath || null)

/** 远程模式禁用 reveal（F32/MS8）：shell.showItemInFolder 在客户端 Finder 执行，远程路径
 *  必然静默 no-op。computed 包裹建立对 core remoteProxyActive ref 的响应式依赖。 */
const remoteRevealBlocked = computed(() => remoteHandlingActive())

/** 打开 JSONL 所在目录（§3.1 损坏行恢复指引）：Electron reveal-in-folder IPC →
 *  shell.showItemInFolder。main 校验绝对路径；web/mock 无 IPC 时 no-op。 */
function onRevealFolder(): void {
  const p = revealPath.value
  if (p === null) return
  // 远程模式显式处置（F32/MS8）：守卫先于 reveal IPC（按钮已禁用，此处兜程序化触发）
  if (guardRemoteHandling('revealDisabled', (k) => toastError(t(k)))) return
  void revealInFolder(p).catch((e: unknown) => {
    toastError(t('panel.trace.malformedRevealFailed'))
    console.error('[trace] reveal-in-folder failed:', e)
  })
}

/** JSON.stringify 缩进宽度（原始 entry / block 原文兜底展示）。 */
const JSON_INDENT = 2

/** [RD-2#5] 序列化超限阈值（字符数，200KB）：超出截断 + 标记行，防巨型 entry 拖垮 inspector 渲染。 */
const RAW_JSON_MAX_CHARS = 204_800

/**
 * [RD-2#5] JSON 序列化统一安全出口：模板表达式与 computed 的 JSON.stringify 一律经此。
 * 环形引用 / BigInt 等会在 render 路径直接抛错（消息流无 per-item 错误边界，Inspector
 * 整块空白且无降级标记）——此处 catch 降级占位；超限截断防巨型 payload。
 */
function safeJson(v: unknown): string {
  let s: string
  try {
    s = JSON.stringify(v, null, JSON_INDENT)
  } catch {
    return t('panel.trace.rawJsonUnserializable')
  }
  // JSON.stringify(undefined) 返回 undefined（非字符串），不能进 .length
  if (s === undefined) return 'undefined'
  if (s.length > RAW_JSON_MAX_CHARS) {
    return `${s.slice(0, RAW_JSON_MAX_CHARS)}\n${t('panel.trace.rawJsonTruncated')}`
  }
  return s
}

/** [RD-2#6] MALFORMED 行号：类型上可缺（协议/版本漂移防御）——null = 未知，
 * 不以 ?? 0 伪装成「第 0 行」指引用户查不存在的行。 */
const malformedLine = computed<number | null>(() => {
  const r = row.value
  return r !== null && r.kind === 'MALFORMED' && typeof r.lineNumber === 'number' ? r.lineNumber : null
})

/** 原始 JSON 兜底：block 态为该 block 原文（content[index]），其余为整个 entry。 */
const rawJson = computed(() => {
  const r = row.value
  if (!r) return ''
  const idx = blockIndex.value
  if (idx !== null) {
    const content = contentOf(r)
    const rawBlock = Array.isArray(content) ? content[idx] : undefined
    return safeJson(rawBlock ?? { block: block.value?.kind })
  }
  return safeJson(r.entry ?? { raw: r.raw })
})
</script>
