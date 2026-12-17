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
  (1) __gui__ 结构化组件（tool_call_end details 优先，streaming 态 fallback 仅 running）→ GuiComponentRenderer；
  (2) edit（details.patch）/ read 非 markdown → ToolDetailRenderer（DiffView / ReadFileCode 行号代码块，对话流
     ToolRow 展开区同一富渲染器）；
  (3) markdown 正文 → MarkdownRenderer（write 的 .md 内容 / read 的 .md 输出 / web_fetch 结果）——复用对话流
     渲染管线（sanitize 唯一出口 + 自带排版），「渲染 / 源码」可切，源码档走 ReadFileCode / 纯文本；
  (4) write 非 markdown → ReadFileCode（写入内容带行号，不走 git diff：新建文件不显示 + 号）；
  (5) 其余 → AnsiText（outputRaw）/ 纯文本 output。
  无内滚：限高/渐隐由抽屉内容区承担（DrawerPanel overflow-auto），本面板不接 BlockScrollBox。
  GPU 约束（2026-11 性能线）：running 状态点脉动用 pulse-dot（opacity，可合成），不用 pulse-accent
  （box-shadow 扩散逐帧重绘）；面板本体无入场动画（DrawerPanel 已有 tab 切换滑入，不叠层）；箭头旋转
  过渡挂 HTML 包装 span（PERFORMANCE §1-1：SVG 根 transform 不被合成）。
  对抗式审查登记（2026-11-28）：(1) 命令提示符字形用 ChevronRight（demo 的提示符字符被 taste/no-emoji 禁止）；
  (2) write meta 不标「新建」（不走 git diff 无 diffStat 管道，标注会成猜测）；(3) 失败 edit（有 patch）
  落纯文本通道显 error（富渲染对失败态短路）；(4) grep 不渲染匹配计数（pi ToolCall 无该数据管道，
  拒绝造数）；(5) read 截断脚注保留块尾（信号不丢）；(6) 身份条字形失败态不染 danger（§5.6 通用，
  demo 同）；(7) bash 身份条用组头级 SquareTerminal（demo 定稿，tool-cmd 是成员/单行抽象）。
-->
<template>
  <div v-if="tool" class="flex h-full min-h-0 flex-col" data-testid="tool-call-detail">
    <!-- 头行：步进 + 序号 + 复制 -->
    <div class="flex flex-shrink-0 items-center gap-1.5 border-b border-hairline px-3.5 pb-1.5 pt-2">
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
        class="ml-1.5 shrink-0 font-mono text-[length:var(--text-2xs)] tabular-nums text-neutral-dim"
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
    <div class="min-h-0 flex-1 select-text overflow-y-auto px-3.5 pb-5 pt-3" data-testid="tool-call-detail-body-scroll">
      <!-- 身份条：图标（16px）+ 工具名（14px 600）+ 状态点（7px）+ 右侧统计（±统计降中性 §5.6；完成态无状态词，异常优先） -->
      <div class="flex min-w-0 items-center gap-2" data-testid="tool-call-detail-meta">
        <component
          :is="headerIcon"
          class="size-[16px] shrink-0 text-neutral-dim [stroke-width:1.6]"
          aria-hidden="true"
        />
        <span class="shrink-0 text-[length:var(--text-base)] [font-weight:var(--fw-mid)] text-neutral-fg">{{ tool.toolName }}</span>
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
        <Button
          v-else-if="target.kind === 'url'"
          class="group flex min-w-0 max-w-full items-center gap-0.5 rounded-[var(--radius-xs)] font-mono text-[length:var(--text-xs)] text-neutral-fg-2 hover:text-neutral-fg focus-visible:outline focus-visible:outline-1 focus-visible:outline-[color:var(--focus-ring)]"
          :title="target.text"
          data-testid="tool-call-detail-url"
          @click="openBrowserUrl(target.text)"
        >
          <span class="shrink-0 whitespace-nowrap [font-weight:var(--fw-mid)]">{{ target.host }}</span>
          <span class="min-w-0 truncate text-neutral-dim">{{ target.rest }}</span>
          <Globe class="size-3 shrink-0 text-neutral-dim opacity-0 transition-opacity group-hover:opacity-100" aria-hidden="true" />
        </Button>
        <span
          v-else-if="target.kind === 'pattern'"
          class="flex min-w-0 flex-1 items-center gap-1.5"
          data-testid="tool-call-detail-pattern"
        >
          <span class="min-w-0 truncate font-mono text-[length:var(--text-xs)] text-neutral-fg-2">{{ target.text }}</span>
          <template v-if="target.pathTarget">
            <span class="shrink-0 text-[length:var(--text-2xs)] text-neutral-dim">in</span>
            <Button
              class="group flex min-w-0 items-center gap-0.5 rounded-[var(--radius-xs)] font-mono text-[length:var(--text-xs)] text-neutral-fg-2 hover:text-neutral-fg focus-visible:outline focus-visible:outline-1 focus-visible:outline-[color:var(--focus-ring)]"
              :title="target.pathTarget.text"
              data-testid="tool-call-detail-pattern-path"
              @click="openFile(target.pathTarget.text)"
            >
              <span class="truncate text-neutral-dim">{{ target.pathTarget.dir }}</span>
              <span class="shrink-0 whitespace-nowrap [font-weight:var(--fw-mid)]">{{ target.pathTarget.base }}</span>
            </Button>
          </template>
        </span>
        <Button
          v-else-if="target.kind === 'path'"
          class="group flex min-w-0 max-w-full items-center gap-0.5 rounded-[var(--radius-xs)] font-mono text-[length:var(--text-xs)] text-neutral-fg-2 hover:text-neutral-fg focus-visible:outline focus-visible:outline-1 focus-visible:outline-[color:var(--focus-ring)]"
          :title="target.text"
          data-testid="tool-call-detail-path"
          @click="openFile(target.text)"
        >
          <span class="truncate text-neutral-dim">{{ target.dir }}</span>
          <span class="shrink-0 whitespace-nowrap [font-weight:var(--fw-mid)]">{{ target.base }}</span>
          <FileText class="size-3 shrink-0 text-neutral-dim opacity-0 transition-opacity group-hover:opacity-100" aria-hidden="true" />
        </Button>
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
      <section v-if="body" class="mt-3">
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
            <Button
              v-for="mode in ['rendered', 'source'] as const"
              :key="mode"
              variant="ghost"
              size="sm"
              role="tab"
              class="h-4 rounded-[var(--radius-xs)] px-1.5 text-[length:var(--text-3xs)] [font-weight:var(--fw-text)]"
              :class="mdMode === mode ? 'bg-bg-elevated text-neutral-fg' : 'text-neutral-mid hover:text-neutral-fg'"
              :aria-selected="mdMode === mode"
              :data-testid="`tool-call-detail-md-${mode}`"
              @click="mdMode = mode"
            >{{ t(mode === 'rendered' ? 'panel.message.aggDetailRendered' : 'panel.message.aggDetailSource') }}</Button>
          </div>
        </div>
        <div class="overflow-hidden rounded-[var(--radius-sm)] bg-bg-input" :class="isDiffBody ? 'border border-hairline' : ''" data-testid="tool-call-detail-body">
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
            :start-line="codeBody.startLine ?? 1"
            data-testid="tool-call-detail-code"
          />
          <pre v-else class="m-0 whitespace-pre-wrap break-all p-2.5 font-mono text-[length:var(--text-2xs)] leading-[1.65] text-neutral-mid" data-testid="tool-call-detail-output"><AnsiText v-if="tool.outputRaw" :content="tool.outputRaw" /><template v-else>{{ body.text }}</template><span v-if="isRunning" class="ml-0.5 inline-block h-[13px] w-[7px] animate-[blink_1s_steps(2)_infinite] bg-accent" aria-hidden="true" /></pre>
          <!-- read 截断脚注保留在块尾（「还有更多行」信号不丢；富渲染通道由 ToolDetailRenderer 内部收尾行承担） -->
          <div
            v-if="body.footer"
            class="border-t border-hairline px-2.5 py-1.5 font-mono text-[length:var(--text-3xs)] text-neutral-dim"
            data-testid="tool-call-detail-footer"
          >{{ body.footer }}</div>
        </div>
      </section>

      <!-- 参数折叠：目标行已承载的键不重复；长字符串截断（完整载荷在结果块） -->
      <details v-if="paramKeys.length" class="group mt-3" data-testid="tool-call-detail-params">
        <summary
          class="flex cursor-pointer list-none items-center gap-1.5 py-0.5 text-[length:var(--text-2xs)] [font-weight:var(--fw-mid)] text-neutral-dim hover:text-neutral-fg [&::-webkit-details-marker]:hidden"
          data-testid="tool-call-detail-params-toggle"
        >
          <span class="transition-transform duration-[var(--duration-fast)] group-open:rotate-90"><ChevronRight class="size-2.5" aria-hidden="true" /></span>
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
import { Check, ChevronLeft, ChevronRight, Copy, FileText, Globe, SquareFunction, TriangleAlert } from '@lucide/vue'
import type { Component } from 'vue'
import type { GuiComponent } from '@zhushanwen/extension-protocol'
import { extractGui } from '@zhushanwen/extension-protocol'
import type { ToolCall } from '@taiji/shared'
import { setToolCallView, useToolCallSelection } from '@taiji/core/domain/drawer'
import {
  BLOCK_ICON_LUCIDE,
  ChatViewDepsKey,
  MarkdownRenderer,
  formatDuration,
  getBlockIcon,
} from '@taiji/ui'
import type { BlockIconKind } from '@taiji/ui'
import { AnsiText, GuiComponentRenderer } from '@taiji/ui/rendering-protocol'
import { Button } from '@/components/ui/button'
import ToolDetailRenderer from '@/components/panel/detail-renderers/ToolDetailRenderer.vue'
import ReadFileCode from '@/components/panel/detail-renderers/ReadFileCode.vue'
import { useChatStore } from '@/stores/chat'
import { useCopy } from '@/composables/useCopy'
import { useChatViewDeps as useChatViewDepsFactory } from '@/composables/panel/useChatViewDeps'
import {
  buildToolCallTarget,
  JSON_PRINT_INDENT,
  PARAM_TEXT_MAX,
  paramKeysOf,
  readRangeMeta,
  stripReadFooter,
  type ToolCallTarget,
} from './tool-call-detail-target'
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

/** 静态字形（过程卡成员行同一映射）+ 检视器身份条特例：bash 用组头级 SquareTerminal
 *  （demo 定稿；tool-cmd 的裸箭头是成员/单行抽象，身份条是「头」）。失败态不切字形不染 danger
 *  ——失败信号 = danger 状态点 + 提示条（§5.6 通用，demo 同）；status 恒传 completed
 *  （形态不随状态切换，脉动点承担运行信号）。 */
const headerIcon = computed<Component>(() => {
  const kind = getBlockIcon(tool.value?.toolName ?? '', 'completed', false, false)
  const resolved = kind === 'tool-cmd' ? 'tool-bash' : kind
  // status 实参恒 'completed' ⇒ getBlockIcon 不产 'running' 档（该档只由 status==='running'
  // 触发）；键域收窄到 BLOCK_ICON_LUCIDE 的 Exclude<BlockIconKind,'running'>，不设运行期分支。
  const staticKind = resolved as Exclude<BlockIconKind, 'running'>
  return BLOCK_ICON_LUCIDE[staticKind]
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
const target = computed<ToolCallTarget | null>(() => buildToolCallTarget(inputObj.value, tool.value))
const paramKeys = computed<string[]>(() => paramKeysOf(inputObj.value))


const paramsJson = computed(() => {
  const obj: Record<string, unknown> = {}
  for (const k of paramKeys.value) {
    const v = inputObj.value[k]
    obj[k] = typeof v === 'string' && v.length > PARAM_TEXT_MAX ? `${v.slice(0, PARAM_TEXT_MAX)}…` : v
  }
  return JSON.stringify(obj, null, JSON_PRINT_INDENT)
})

const copyText = computed(() => target.value?.text ?? JSON.stringify(tool.value?.input ?? {}))

/** 路径点击 → detail tab 文件预览（与对话流文件 chip 同通道） */
function openFile(path: string): void {
  chatViewDeps.onFileClick(path)
}

/** URL 点击 → 浏览器浮层（与对话流链接同通道） */
function openBrowserUrl(url: string): void {
  chatViewDeps.openBrowser(url, props.sessionId)
}

/* ── 结果块 ─────────────────────────────────────────────────────── */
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

type Body = { label: string; meta?: string; markdown?: string; text: string; footer?: string; code?: { content: string; path: string; startLine?: number } }

/** write：写入内容（.md 渲染 markdown，其余带行号代码块）；不走 git diff——meta 不标「新建」
 *  （无 diffStat 管道，标注会成猜测，对抗式审查登记(2)） */
function writeBody(): Body | null {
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

/** web_fetch：结果按 markdown 渲染（全仓首个消费点；相对链接经 sessionCwdOf） */
function webFetchBody(tc: ToolCall): Body | null {
  const out = tc.output ?? ''
  return out === '' && !tc.outputRaw ? null : { label: t('panel.message.aggDetailResult'), markdown: out, text: out }
}

/** read .md：输出剥脚注后渲染 markdown（脚注保留块尾；源码档 = 行号代码块，起始行续 offset） */
function readMarkdownBody(tc: ToolCall): Body | null {
  const { content, footer } = stripReadFooter(tc.output ?? '')
  if (content === '') return null
  return { label: t('panel.message.aggDetailContent'), meta: readRangeMeta(inputObj.value, content), markdown: content, text: content, footer }
}

/** grep：结果即匹配行（标签用「匹配」；pi ToolCall 无匹配数管道，拒绝造数——对抗式审查登记(4)） */
function grepBody(tc: ToolCall): Body | null {
  const text = tc.output || tc.error || ''
  return text === '' && !tc.outputRaw ? null : { label: t('panel.message.aggDetailMatches'), text }
}

/** 通用尾段（write / web_fetch / read·md / grep 之外的通道选择）：__gui__ / 富渲染
 *  （edit·read）在此前分流到各自渲染器，标签按通道命名；bash 等走纯文本 / ANSI。
 *  失败 edit（有 patch）落纯文本显 error（富渲染对失败态短路）。 */
function tailBody(tc: ToolCall): Body | null {
  if (guiComponent.value) return { label: t('panel.message.aggDetailOutput'), text: '' }
  if (richRenderer.value) {
    const readMeta = tc.toolName === 'read' ? readRangeMeta(inputObj.value, stripReadFooter(tc.output ?? '').content) : undefined
    return { label: t(tc.toolName === 'edit' ? 'panel.message.aggDetailDiff' : 'panel.message.aggDetailContent'), meta: readMeta, text: '' }
  }
  const text = tc.output || tc.error || ''
  return text === '' && !tc.outputRaw ? null : { label: t('panel.message.aggDetailOutput'), text }
}

const body = computed<Body | null>(() => {
  const tc = tool.value
  if (!tc) return null
  switch (tc.toolName) {
    case 'write':
      return writeBody()
    case 'web_fetch':
      return webFetchBody(tc)
    case 'read':
      // markdown 输出走专属通道；非 markdown read 与其余工具同走通用尾段（富渲染/纯文本）
      return detectFileKind(inputPath.value) === 'markdown' ? readMarkdownBody(tc) : tailBody(tc)
    case 'grep':
      return grepBody(tc)
    default:
      return tailBody(tc)
  }
})

/** 结果块边框分型（G14/F27）：diff（edit patch 富渲染）带 hairline 边框 + 圆角，
 *  文本（bash/read 等）保持 bg-input 凹槽无边框（文件预览卡内的 diff 才去外层边框）。 */
const isDiffBody = computed(() =>
  richRenderer.value && body.value !== null && tool.value?.toolName === 'edit',
)

/** 「渲染 / 源码」切换：换步骤即回「渲染」（状态随锚定步骤，不跨步骤记忆） */
const mdMode = ref<'rendered' | 'source'>('rendered')
watch(selectedToolCallId, () => { mdMode.value = 'rendered' })

/** 源码档的带行号代码块（有路径走 ReadFileCode 高亮；无路径纯文本）；read 源码档行号续 offset */
const codeBody = computed(() => {
  if (body.value?.code) return body.value.code
  if (body.value?.markdown && mdMode.value === 'source' && inputPath.value !== '') {
    const offset = inputObj.value.offset
    return {
      content: body.value.markdown,
      path: inputPath.value,
      startLine: typeof offset === 'number' && offset > 0 ? offset : 1,
    }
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
