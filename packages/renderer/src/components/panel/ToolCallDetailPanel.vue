<!--
  ToolCallDetailPanel —— 右抽屉 toolCall tab 内容面板（过程卡单步详情，方案 A 检视器；
  2026-11-28 用户裁决：过程卡成员行点击进右抽屉 tab，取代原 420px 浮层 AggregateToolDetailDrawer）。

  结构：头行（‹ › 步进 + 序号 + 复制，TraceInspector 头行同款节奏）→ 身份条（工具图标 + 工具名 +
  状态点 + 右侧统计）→ 目标行（命令 / 路径，路径可点开 detail tab）→ 失败提示条 → 结果块 → 参数折叠。
  正文整面板滚动：结果块默认全展开、不设限高与收起（同日裁决）。

  数据：只持选中 id（core drawer selection），ToolCall 对象每帧按 id 从 chat store 现查——core applyEntry
  是不可变替换形态，running → completed 翻转实时跟随，面板不依赖过程卡是否仍挂载。兄弟序 = 打开时刻
  过程卡窗口内工具步 id 序（selection 快照），头行 ‹ › 只在序内移动。

  结果块渲染通道（优先级降序）：
  ① __gui__ 结构化组件（tool_call_end details 优先，streaming 态 fallback 仅 running）→ GuiComponentRenderer；
  ② edit（details.patch）/ read 非 markdown → ToolDetailRenderer（DiffView / ReadFileCode 行号代码块，对话流
     ToolRow 展开区同一富渲染器）；
  ③ markdown 正文 → MarkdownRenderer（write 的 .md 内容 / read 的 .md 输出 / web_fetch 结果）——复用对话流
     渲染管线（sanitize 唯一出口 + 自带排版），「渲染 / 源码」可切，源码档走 ReadFileCode / 纯文本；
  ④ write 非 markdown → ReadFileCode（写入内容带行号，不走 git diff：新建文件不显示 + 号）；
  ⑤ 其余 → AnsiText（outputRaw）/ 纯文本 output。
  无内滚：限高/渐隐由抽屉内容区承担（DrawerPanel overflow-auto），本面板不接 BlockScrollBox。
  GPU 约束（2026-11 性能线）：running 状态点脉动用 pulse-dot（opacity，可合成），不用 pulse-accent
  （box-shadow 扩散逐帧重绘）；面板本体无入场动画（DrawerPanel 已有 tab 切换滑入，不叠层）。
-->
<template>
  <div v-if="tool" class="flex h-full min-h-0 flex-col" data-testid="tool-call-detail">
    <!-- 头行：步进 + 序号 + 复制 -->
    <div class="flex flex-shrink-0 items-center gap-1 border-b border-hairline px-3.5 pb-1.5 pt-2">
      <Button
        variant="ghost"
        size="sm"
        class="h-5 w-5 p-0 text-neutral-dim hover:text-neutral-fg disabled:opacity-40"
        :disabled="!canStep(-1)"
        :title="t('panel.message.aggDetailPrev')"
        data-testid="tool-call-detail-prev"
        @click="step(-1)"
      >
        <ChevronLeft class="size-3" />
      </Button>
      <Button
        variant="ghost"
        size="sm"
        class="h-5 w-5 p-0 text-neutral-dim hover:text-neutral-fg disabled:opacity-40"
        :disabled="!canStep(1)"
        :title="t('panel.message.aggDetailNext')"
        data-testid="tool-call-detail-next"
        @click="step(1)"
      >
        <ChevronRight class="size-3" />
      </Button>
      <span
        class="ml-1 shrink-0 font-mono text-[length:var(--text-2xs)] tabular-nums text-neutral-dim"
        data-testid="tool-call-detail-count"
      >{{ index + 1 }} / {{ siblings.length }}</span>
      <Button
        variant="ghost"
        size="sm"
        class="ml-auto h-5 gap-1 px-1.5 text-[length:var(--text-2xs)] text-neutral-dim hover:text-neutral-fg"
        data-testid="tool-call-detail-copy"
        @click="copy(copyText, 'tool-call')"
      >
        <Check v-if="copied === 'tool-call'" class="size-3 text-success" />
        <Copy v-else class="size-3" />
        {{ t(copied === 'tool-call' ? 'panel.trace.inspectorCopied' : 'panel.trace.inspectorCopy') }}
      </Button>
    </div>

    <!-- 正文：整面板滚动 -->
    <div class="min-h-0 flex-1 select-text overflow-y-auto px-3.5 pb-4 pt-3" data-testid="tool-call-detail-body-scroll">
      <!-- 身份条：图标 + 工具名 + 状态点 + 右侧统计（±统计降中性 §5.6；完成态无状态词，异常优先） -->
      <div class="flex min-w-0 items-center gap-2" data-testid="tool-call-detail-meta">
        <component
          :is="headerIcon"
          :class="[BLOCK_ICON_CLASS, isFailed ? 'text-danger' : isRunning ? 'text-accent' : 'text-neutral-ico']"
          aria-hidden="true"
        />
        <span class="shrink-0 text-[length:var(--text-sm)] [font-weight:var(--fw-mid)] text-neutral-fg">{{ tool.toolName }}</span>
        <span
          class="size-[7px] shrink-0 rounded-full"
          :class="isFailed ? 'bg-danger' : isRunning ? 'animate-[pulse-dot_1.8s_ease-in-out_infinite] bg-accent' : 'bg-success opacity-90'"
          aria-hidden="true"
          data-testid="tool-call-detail-dot"
        />
        <span class="ml-auto flex shrink-0 items-center gap-2 font-mono text-[length:var(--text-2xs)] tabular-nums text-neutral-dim">
          <span v-if="tool.diffStat" class="text-neutral-mid" data-testid="tool-call-detail-diffstat">+{{ tool.diffStat.additions }}<template v-if="tool.diffStat.deletions"> −{{ tool.diffStat.deletions }}</template></span>
          <span v-if="isRunning" class="font-sans text-accent" data-testid="tool-call-detail-running">{{ t('panel.message.aggDetailStillRunning') }}</span>
          <span v-else-if="duration" data-testid="tool-call-detail-duration">{{ duration }}</span>
        </span>
      </div>

      <!-- 目标行：命令类 = 提示符 + 命令；路径类 = 目录 dim + 文件名 fg-2，可点开 detail tab；其余参数摘要 -->
      <div v-if="target" class="mt-1.5 flex min-w-0 items-center gap-1.5" data-testid="tool-call-detail-target">
        <template v-if="target.kind === 'command'">
          <ChevronRight class="size-3 shrink-0 text-neutral-dim" aria-hidden="true" />
          <span class="min-w-0 whitespace-pre-wrap break-all font-mono text-[length:var(--text-xs)] text-neutral-fg-2">{{ target.text }}</span>
        </template>
        <button
          v-else-if="target.kind === 'path'"
          type="button"
          class="group flex min-w-0 max-w-full items-center gap-0.5 rounded-[var(--radius-xs)] font-mono text-[length:var(--text-xs)] text-neutral-fg-2 hover:text-neutral-fg focus-visible:outline focus-visible:outline-1 focus-visible:outline-[color:var(--focus-ring)]"
          :title="target.text"
          data-testid="tool-call-detail-path"
          @click="openFile(target.text)"
        >
          <span class="truncate text-neutral-dim">{{ target.dir }}</span>
          <span class="shrink-0 whitespace-nowrap [font-weight:var(--fw-mid)]">{{ target.base }}</span>
          <FileText class="size-3 shrink-0 text-neutral-dim opacity-0 transition-opacity group-hover:opacity-100" aria-hidden="true" />
        </button>
        <span v-else class="min-w-0 whitespace-pre-wrap break-all font-mono text-[length:var(--text-xs)] text-neutral-fg-2">{{ target.text }}</span>
      </div>

      <!-- 失败提示条（§5.11 内联反馈：danger 色 + TriangleAlert + danger-soft 底） -->
      <div
        v-if="isFailed && tool.error"
        class="mt-3 flex items-start gap-2 rounded-[var(--radius-sm)] bg-danger-soft px-2.5 py-1.5 text-[length:var(--text-2xs)] text-[color:var(--danger-text)]"
        data-testid="tool-call-detail-error"
      >
        <TriangleAlert class="mt-px size-[13px] shrink-0 text-danger" aria-hidden="true" />
        <pre class="m-0 min-w-0 whitespace-pre-wrap break-all font-mono">{{ tool.error }}</pre>
      </div>

      <!-- 结果块：bg-input 凹槽无 border，全展开 -->
      <section v-if="body" class="mt-4">
        <div class="mb-1.5 flex items-center gap-2 text-[length:var(--text-2xs)] [font-weight:var(--fw-mid)] text-neutral-dim">
          <span>{{ body.label }}</span>
          <span v-if="body.meta" class="font-mono [font-weight:var(--fw-text)] text-neutral-faint">{{ body.meta }}</span>
          <!-- markdown 正文：「渲染 / 源码」切换（源码档看原始 markdown 文本） -->
          <div
            v-if="body.markdown"
            class="ml-auto flex gap-0.5 rounded-[var(--radius-xs)] bg-bg-input p-0.5"
            role="tablist"
            data-testid="tool-call-detail-md-toggle"
          >
            <button
              v-for="mode in ['rendered', 'source'] as const"
              :key="mode"
              type="button"
              role="tab"
              class="h-4 rounded-[2px] px-1.5 text-[length:var(--text-3xs)] [font-weight:var(--fw-text)]"
              :class="mdMode === mode ? 'bg-surface-hover text-neutral-fg' : 'text-neutral-mid hover:text-neutral-fg'"
              :aria-selected="mdMode === mode"
              :data-testid="`tool-call-detail-md-${mode}`"
              @click="mdMode = mode"
            >{{ t(mode === 'rendered' ? 'panel.message.aggDetailRendered' : 'panel.message.aggDetailSource') }}</button>
          </div>
        </div>
        <div class="overflow-hidden rounded-[var(--radius-sm)] bg-bg-input" data-testid="tool-call-detail-body">
          <GuiComponentRenderer v-if="guiComponent" :component="guiComponent" />
          <ToolDetailRenderer v-else-if="richRenderer" :tool="tool" :session-id="sessionId" />
          <MarkdownRenderer
            v-else-if="body.markdown && mdMode === 'rendered'"
            :content="body.markdown"
            :session-id="sessionId"
            :resource-base-dir="resourceBaseDir"
            class="p-2 text-[length:var(--text-sm)] leading-[1.5]"
            data-testid="tool-call-detail-markdown"
          />
          <ReadFileCode
            v-else-if="codeBody"
            :content="codeBody.content"
            :path="codeBody.path"
            :start-line="1"
            data-testid="tool-call-detail-code"
          />
          <pre v-else class="m-0 whitespace-pre-wrap break-all p-2.5 font-mono text-[length:var(--text-xs)] leading-[1.65] text-neutral-mid" data-testid="tool-call-detail-output"><AnsiText v-if="tool.outputRaw" :content="tool.outputRaw" /><template v-else>{{ body.text }}</template></pre>
        </div>
      </section>

      <!-- 参数折叠：目标行已承载的键不重复；长字符串截断（完整载荷在结果块） -->
      <details v-if="paramKeys.length" class="group mt-3" data-testid="tool-call-detail-params">
        <summary
          class="flex cursor-pointer list-none items-center gap-1.5 py-0.5 text-[length:var(--text-2xs)] [font-weight:var(--fw-mid)] text-neutral-dim hover:text-neutral-fg [&::-webkit-details-marker]:hidden"
          data-testid="tool-call-detail-params-toggle"
        >
          <ChevronRight class="size-2.5 transition-transform duration-[var(--duration-fast)] group-open:rotate-90" aria-hidden="true" />
          {{ t('panel.message.aggDetailParams') }}
          <span class="font-mono text-neutral-faint [font-weight:var(--fw-text)]">{{ paramKeys.join(' · ') }}</span>
        </summary>
        <pre class="m-0 mt-1.5 whitespace-pre-wrap break-all rounded-[var(--radius-sm)] bg-bg-input p-2.5 font-mono text-[length:var(--text-2xs)] leading-[1.6] text-neutral-mid" data-testid="tool-call-detail-params-json">{{ paramsJson }}</pre>
      </details>
    </div>
  </div>

  <!-- 未命中：选中 id 在当前 session 消息里找不到（会话重载 / 块已不在） -->
  <div v-else class="flex h-full flex-col items-center justify-center gap-2 p-4 text-center" data-testid="tool-call-detail-missing">
    <SquareFunction class="size-6 text-neutral-dim opacity-40" stroke-width="1.6" aria-hidden="true" />
    <p class="text-[length:var(--text-xs)] text-neutral-mid">{{ t('panel.message.aggDetailMissing') }}</p>
    <p class="text-[length:var(--text-2xs)] text-neutral-dim">{{ t('panel.message.aggDetailMissingHint') }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, provide, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, ChevronLeft, ChevronRight, Copy, FileText, SquareFunction, TriangleAlert } from '@lucide/vue'
import type { Component } from 'vue'
import type { GuiComponent } from '@zhushanwen/extension-protocol'
import { extractGui } from '@zhushanwen/extension-protocol'
import type { ToolCall } from '@taiji/shared'
import { setToolCallView, useToolCallSelection } from '@taiji/core/domain/drawer'
import {
  BLOCK_ICON_CLASS,
  BLOCK_ICON_LUCIDE,
  ChatViewDepsKey,
  MarkdownRenderer,
  formatDuration,
  getBlockIcon,
  toolArgFieldText,
} from '@taiji/ui'
import { AnsiText, GuiComponentRenderer } from '@taiji/ui/rendering-protocol'
import { Button } from '@/components/ui/button'
import ToolDetailRenderer from '@/components/panel/detail-renderers/ToolDetailRenderer.vue'
import ReadFileCode from '@/components/panel/detail-renderers/ReadFileCode.vue'
import { useChatStore } from '@/stores/chat'
import { useCopy } from '@/composables/useCopy'
import { useChatViewDeps as useChatViewDepsFactory } from '@/composables/panel/useChatViewDeps'
import { detectFileKind } from '@/composables/logic/file-type'

const props = defineProps<{
  /** 所属 session（分派壳透传；空串 = 无会话上下文） */
  sessionId: string
}>()

const { t } = useI18n()
const { copied, copy } = useCopy()
const chat = useChatStore()

// MarkdownRenderer / ToolDetailRenderer 都经 useChatViewDeps inject 取壳依赖：面板挂在 DrawerPanel
// （不在 MessageStream provide 作用域），须自建 provide（DetailPane / CommandDocPanel 同范式）。
// 同一实例也供本面板自用（inject 读的是父级 provides，读不到自身 provide 的那份）。
const chatViewDeps = useChatViewDepsFactory(computed(() => props.sessionId))
provide(ChatViewDepsKey, chatViewDeps)

/* ── 选中态（core drawer 分区）+ 按 id 现查 ─────────────────────────────── */
const { selectedToolCallId, siblingToolCallIds } = useToolCallSelection()
const siblings = siblingToolCallIds
const index = computed(() => {
  const id = selectedToolCallId.value
  return id === undefined ? -1 : Math.max(0, siblings.value.indexOf(id))
})

/** 当前工具调用：按 id 从 chat store 现查（不可变替换形态下每帧拿最新对象） */
const tool = computed<ToolCall | null>(() => {
  const id = selectedToolCallId.value
  if (id === undefined || props.sessionId === '') return null
  for (const message of chat.getMessages(props.sessionId)) {
    const hit = message.toolCalls?.find((tc) => tc.id === id)
    if (hit) return hit
  }
  return null
})

function canStep(delta: number): boolean {
  return index.value + delta >= 0 && index.value + delta < siblings.value.length
}
function step(delta: number): void {
  const next = siblings.value[index.value + delta]
  if (next !== undefined) setToolCallView(next)
}

/* ── 身份条 ─────────────────────────────────────────────────────────── */
const isRunning = computed(() => tool.value?.status === 'running')
const isFailed = computed(() => tool.value?.status === 'error')

/** 静态字形（与过程卡成员行同一映射）；running 染 accent（状态点承担脉动） */
const headerIcon = computed<Component>(() => {
  const kind = getBlockIcon(tool.value?.toolName ?? '', 'completed', false, false)
  return kind === 'running' ? BLOCK_ICON_LUCIDE['tool-other'] : BLOCK_ICON_LUCIDE[kind]
})

const duration = computed(() => {
  const { startTime, endTime } = tool.value ?? {}
  if (typeof startTime !== 'number' || typeof endTime !== 'number') return ''
  return formatDuration(Math.max(0, endTime - startTime))
})

/* ── 目标行 ─────────────────────────────────────────────────────────── */
const inputObj = computed<Record<string, unknown>>(() => {
  const input = tool.value?.input
  return input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
})
const inputPath = computed(() => (typeof inputObj.value.path === 'string' ? inputObj.value.path : ''))

/** 视觉长度（CJK 算 2）：目录段按此选档，保证目录 + 文件名在一行内 */
function vlen(s: string): number {
  return [...s].reduce((n, c) => n + (c.charCodeAt(0) > CJK_CODEPOINT_MAX ? CJK_CHAR_LEN : 1), 0)
}
/** 目录段候选：全路径 → 末 3 段 → 末 2 段 → 末 1 段，取首个与文件名合长在预算内的 */
function shortDir(path: string): string {
  const i = path.lastIndexOf('/')
  const base = path.slice(i + 1)
  const segs = path.slice(0, i).split('/').filter(Boolean)
  const cands = [path.slice(0, i + 1)]
  for (let keep = DIR_KEEP_MAX; keep >= DIR_KEEP_MIN; keep -= 1) {
    cands.push(`…/${segs.slice(-keep).join('/')}/`)
  }
  return cands.find((d) => vlen(d) + vlen(base) <= PATH_LEN_BUDGET) ?? cands[cands.length - 1]
}

type Target = { kind: 'command'; text: string } | { kind: 'path'; text: string; dir: string; base: string } | { kind: 'text'; text: string }
const target = computed<Target | null>(() => {
  const text = toolArgFieldText(tool.value?.input)
  if (text === undefined || text === '') return null
  if (typeof inputObj.value.command === 'string') return { kind: 'command', text }
  if (inputPath.value !== '') {
    const i = text.lastIndexOf('/')
    return { kind: 'path', text, dir: i > 0 ? shortDir(text) : '', base: i > 0 ? text.slice(i + 1) : text }
  }
  return { kind: 'text', text }
})

/** 目标行已承载的参数键（参数折叠不重复列） */
const PRIMARY_KEYS = ['command', 'path', 'pattern', 'query', 'code'] as const
const paramKeys = computed<string[]>(() => {
  const primary = PRIMARY_KEYS.find((k) => typeof inputObj.value[k] === 'string' && inputObj.value[k] !== '')
  return Object.keys(inputObj.value).filter((k) => k !== primary)
})
const PARAM_TEXT_MAX = 240

/** 视觉长度常数：CJK 码点上限与宽度（CJK 算 2、其余算 1） */
const CJK_CODEPOINT_MAX = 0x2e7f
const CJK_CHAR_LEN = 2
/** 目录段候选：全路径 → 末 3 段 → 末 2 段 → 末 1 段；与文件名合长的视觉宽度预算 */
const DIR_KEEP_MAX = 3
const DIR_KEEP_MIN = 1
const PATH_LEN_BUDGET = 52
/** 参数折叠 JSON 缩进 */
const JSON_PRINT_INDENT = 2
const paramsJson = computed(() => {
  const obj: Record<string, unknown> = {}
  for (const k of paramKeys.value) {
    const v = inputObj.value[k]
    obj[k] = typeof v === 'string' && v.length > PARAM_TEXT_MAX ? `${v.slice(0, PARAM_TEXT_MAX)}…` : v
  }
  return JSON.stringify(obj, null, JSON_PRINT_INDENT)
})

const copyText = computed(() => toolArgFieldText(tool.value?.input) ?? JSON.stringify(tool.value?.input ?? {}))

/** 路径点击 → detail tab 文件预览（与对话流文件 chip 同通道） */
function openFile(path: string): void {
  chatViewDeps.onFileClick(path)
}

/* ── 结果块 ─────────────────────────────────────────────────────────── */
/** __gui__ 结构化组件（tool_call_end details 优先；streaming 态 fallback 仅 running 有效） */
const guiComponent = computed<GuiComponent | undefined>(() => {
  const fromEnd = extractGui(tool.value?.details)?.component
  if (fromEnd) return fromEnd
  if (tool.value?.status === 'running') {
    const streamingDetail = tool.value?.detail
    if (typeof streamingDetail === 'object' && streamingDetail !== null) return extractGui(streamingDetail)?.component
  }
  return undefined
})

/** 富渲染路由：edit（details.patch）/ read 非 markdown → ToolDetailRenderer（对话流同一富渲染器） */
const richRenderer = computed(() => {
  if (isFailed.value) return false
  const name = tool.value?.toolName
  if (name === 'edit') return typeof tool.value?.details?.patch === 'string' && tool.value.details.patch !== ''
  if (name === 'read') return (tool.value?.output ?? '') !== '' && detectFileKind(inputPath.value) !== 'markdown'
  return false
})

/** pi read 输出尾部截断脚注（ToolDetailRenderer 同款三形态） */
const FOOTER_RES: readonly RegExp[] = [
  /\n?\[Showing lines \d+-\d+ of \d+(?: \([^)]*\))?\.[^\]]*\]\s*$/,
  /\n?\[\d+ more lines in file\.[^\]]*\]\s*$/,
  /\n?\[Line \d+ is [^\]]*exceeds[^\]]*\]\s*$/,
]
function stripReadFooter(raw: string): string {
  let content = raw
  for (const re of FOOTER_RES) {
    const m = content.match(re)
    if (m?.index !== undefined) {
      content = content.slice(0, m.index)
      break
    }
  }
  return content.replace(/\n+$/, '')
}

type Body = { label: string; meta?: string; markdown?: string; text: string; code?: { content: string; path: string } }
const body = computed<Body | null>(() => {
  const tc = tool.value
  if (!tc) return null
  const name = tc.toolName
  // write：写入内容（.md 渲染 markdown，其余带行号代码块）；不走 git diff
  if (name === 'write') {
    const content = inputObj.value.content
    if (typeof content !== 'string' || content === '') return null
    const lines = content.split('\n').length
    const md = detectFileKind(inputPath.value) === 'markdown'
    return {
      label: t('panel.message.aggDetailContent'),
      meta: t('panel.message.aggDetailLines', { count: lines }),
      markdown: md ? content : undefined,
      text: content,
      code: md ? undefined : { content, path: inputPath.value },
    }
  }
  // web_fetch：结果按 markdown 渲染（全仓首个消费点；相对链接经 sessionCwdOf）
  if (name === 'web_fetch') {
    const out = tc.output ?? ''
    return out === '' && !tc.outputRaw ? null : { label: t('panel.message.aggDetailResult'), markdown: out, text: out }
  }
  // read .md：输出剥脚注后渲染 markdown（源码档走纯文本）
  if (name === 'read' && detectFileKind(inputPath.value) === 'markdown') {
    const out = stripReadFooter(tc.output ?? '')
    return out === '' ? null : { label: t('panel.message.aggDetailContent'), markdown: out, text: out }
  }
  // 其余：__gui__ / 富渲染（edit·read）在此前分流到各自渲染器，标签按通道命名；
  // bash / grep 等走纯文本 / ANSI
  if (guiComponent.value) return { label: t('panel.message.aggDetailOutput'), text: '' }
  if (richRenderer.value) {
    return { label: t(name === 'edit' ? 'panel.message.aggDetailDiff' : 'panel.message.aggDetailContent'), text: '' }
  }
  const text = tc.output || tc.error || ''
  return text === '' && !tc.outputRaw ? null : { label: t('panel.message.aggDetailOutput'), text }
})

/** 「渲染 / 源码」切换：换步骤即回「渲染」（状态随锚定步骤，不跨步骤记忆） */
const mdMode = ref<'rendered' | 'source'>('rendered')
watch(selectedToolCallId, () => { mdMode.value = 'rendered' })

/** 源码档的带行号代码块（有路径走 ReadFileCode 高亮；无路径纯文本） */
const codeBody = computed(() => {
  if (body.value?.code) return body.value.code
  if (body.value?.markdown && mdMode.value === 'source' && inputPath.value !== '') {
    return { content: body.value.markdown, path: inputPath.value }
  }
  return undefined
})

/** MarkdownRenderer 相对资源基准目录：绝对路径取文件所在目录；相对路径走 sessionCwdOf（undefined） */
const resourceBaseDir = computed<string | undefined>(() => {
  const p = inputPath.value
  if (!p.startsWith('/')) return undefined
  const i = p.lastIndexOf('/')
  return i > 0 ? p.slice(0, i) : undefined
})
</script>
