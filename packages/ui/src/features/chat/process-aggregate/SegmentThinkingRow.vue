<!--
  过程卡 · 思考行（chat-flow-v2 → 2026-11-28 用户裁决方案 A「分节头」）：思考是「关于下一步动作的
  说明」，不是动作——形态与工具行拉开（面 + 字重 + 首句预览三种手段同用），不再只靠灯泡图标区分。
    头行（恒渲染，28px，3% 中性底 = 小节头）：灯泡 + 「思考」fg-2 中档字重 + 耗时（进行中 =
      纯 CSS 秒表「Ns」；startTime 缺失或已超一小时 = accent「进行中」）+ 进度 chip（字符数）+
      首句预览（1 行省略；进行中 = 最新一行；点开时隐藏，正文紧随其下）+ 箭头（点开旋转 90°）。
    点开：头行之下全文（MarkdownRenderer thinking 变体；进行中为纯文本），不设内滚——
      过程卡窗口自身滚动（与右抽屉工具详情「默认展开、整面板滚动」同一裁决）。
  展开态由卡持有（AggregateTape 的展开集合，经 AggregateExpandedBody 透传）：卡头的活动 chip
  也能点开同一段思考，状态只能有一个来源。
  流式判定沿用 isThinkingStreaming（有 start 无 end）；落成后的段即使某块缺 endTime 也按已结束显示。

  [chat-log perf-batch P4] 流式期正文按需拉取：未点开时本地没有思考正文（点开时经
  body.subscribe 拉全文，thinking_end / block_end 权威体收尾），DOM 无正文 = 不进 markdown 管线的
  前提（streaming-perf-design §1「流式期思考链零可见输出」/ §3.1）。进行中时头行的可见反馈 =
  进度 chip（message.delta_batch 的 progress 段）+ 图标心跳 + CSS 秒表。
  GPU 约束（2026-11 性能线）：头行底色为平色（无渐变 / 模糊 / backdrop），箭头旋转（挂 HTML 包装 span，SVG 根 transform 不被合成）与图标心跳只动
  transform / opacity，正文入场只动 opacity，无 box-shadow 动画、无 height 过渡。
  原生 div + role=button（两位 reviewer 结论冲突后的登记项，S-15）：设计系统 Button 无法表达
  这一行的形态——头行是常驻 3% 中性底 + 28px 固定高的节头，既不是按钮也不是列表项，套
  Button 会带来自己的 padding / 背景 / focus 环三套既定样式，与「小节头」的视觉判据冲突
  （20+ 处同类既有形态一致：SegmentToolRow / ToolRow 等同为 div+role=button+tabindex）。
  可访问性不因此降级：role/tabindex/aria-expanded + Enter/Space 键盘分支齐全，focus-visible
  环显式声明。
-->
<template>
  <div
    class="agg-think my-[3px]"
    :class="{ 'is-open': expanded }"
    data-testid="agg-thinking-row"
  >
    <div
      class="agg-think-head -mx-2 flex h-7 cursor-pointer select-none items-center gap-2 rounded-[var(--radius-xs)] bg-[color:var(--row-hover)] transition-colors duration-[var(--duration-fast)] px-2 text-[length:var(--text-sm)] hover:bg-[color:var(--hover-tint)] focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-0 focus-visible:outline-[color:var(--focus-ring)]"
      role="button"
      tabindex="0"
      :aria-expanded="expanded"
      data-testid="agg-thinking-toggle"
      @click="emit('toggle')"
      @keydown.enter.stop.prevent="emit('toggle')"
      @keydown.space.stop.prevent="emit('toggle')"
    >
      <!-- [thinking-liveness] 图标心跳：灰色灯泡常驻 + 亮色副本（--neutral-fg）静止透明；每条 progress
           到达时亮层 opacity 1→0 / scale 1.18→1（WAAPI，合成器执行；color 不参与动画故零重绘）。
           持续到达 = 连续搏动；停止到达 = 1.2s 内退回灰色——「后台在流动」与「真卡住」肉眼可分。
           旧的 .agg-cursor 无限闪烁由布尔 streaming 驱动、与 delta 到达无关（卡住照闪），本行移除。 -->
      <span class="relative inline-flex size-3.5 shrink-0" aria-hidden="true" data-testid="agg-thinking-icon">
        <Lightbulb class="absolute inset-0 size-full text-neutral-ico [stroke-width:1.6]" />
        <span ref="icoLive" class="absolute inset-0 block text-neutral-fg opacity-0">
          <Lightbulb class="size-full [stroke-width:1.6]" />
        </span>
      </span>
      <span class="shrink-0 text-neutral-fg-2 [font-weight:var(--fw-mid)]">{{ t('panel.message.thinkingBlock') }}</span>
      <!-- [thinking-liveness] 流式期思考时间 = 纯 CSS 秒表（零 JS 定时器）：@property 整数动画 + counter 自走，
           animation-delay 按 startTime 一次性负偏移（挂载 / 虚拟列表重挂载 / 切会话回来不归零）。
           startTime 缺失（重载链路无时间戳的进行中块）或已超秒表上限（3600s）回退「进行中」。2026-12 用户裁决：行内带思考时间
           （卡头活动 chip 仍有 JS 计时，两者同源 startTime；思考行结束后换既有 duration 定格）。 -->
      <template v-if="streaming && swDelay !== undefined">
        <span class="shrink-0 text-neutral-dim" aria-hidden="true">·</span>
        <span
          class="agg-sw shrink-0"
          :style="{ '--agg-sw-delay': swDelay }"
          data-testid="agg-thinking-elapsed"
        />
      </template>
      <span
        v-else-if="streaming"
        class="shrink-0 text-accent"
        data-testid="agg-thinking-running"
      >{{ t('panel.message.aggGroupRunning') }}</span>
      <!-- [chat-log perf-batch P4] 流式期进度 chip：正文按需拉取（点开才推），未点开时它是
           思考块唯一的可见反馈（streaming-perf-design §3.1）。字符数来自
           message.delta_batch 的 progress 段（块内累计）。与思考时间并存（一个说多久、一个说多少）。 -->
      <!-- 结束态（live 已落成且带 duration）=「思考 · 时长 · 字数」：秒表退场后由既有 duration 定格
           接替时间位，chip 保留（此前 chip 分支压过 duration，结束后时间整段消失——真机实测补齐）。 -->
      <template v-if="!streaming && duration && progressChars > 0">
        <span class="shrink-0 text-neutral-dim" aria-hidden="true">·</span>
        <span
          class="shrink-0 font-mono text-[length:var(--text-xs)] tabular-nums text-neutral-dim [font-weight:var(--fw-text)]"
          data-testid="agg-thinking-duration"
        >{{ duration }}</span>
      </template>
      <template v-if="progressChars > 0">
        <span v-if="(streaming && swDelay !== undefined) || (!streaming && duration)" class="shrink-0 text-neutral-dim" aria-hidden="true">·</span>
        <span
          class="shrink-0 font-mono text-[length:var(--text-xs)] tabular-nums [font-weight:var(--fw-text)] text-neutral-dim"
          data-testid="agg-thinking-progress"
        >{{ progressLabel }}</span>
      </template>
      <span
        v-else-if="duration"
        class="shrink-0 font-mono text-[length:var(--text-xs)] tabular-nums text-neutral-dim [font-weight:var(--fw-text)]"
        data-testid="agg-thinking-duration"
      >{{ duration }}</span>
      <!-- 首句预览（点开时让位给正文）：已结束 = 首个非空行；进行中 = 最新一行。
           文本单 flex 子项。按需拉取下流式期本地常无正文（预览文本为空），可见反馈由进度 chip +
           图标心跳承担（[thinking-liveness] 末尾光标已移除：它由布尔 streaming 驱动，卡住照闪）。 -->
      <span
        v-if="!expanded"
        class="flex min-w-0 flex-1 items-center text-[length:var(--text-xs)] text-neutral-dim"
        data-testid="agg-thinking-preview"
      >
        <span class="min-w-0 truncate">{{ streaming ? tailText : previewText }}</span>
      </span>
      <span v-else class="flex-1" />
      <span
        class="agg-think-chev shrink-0 transition-transform duration-[var(--duration-fast)] ease-[var(--ease)]"
        :class="expanded ? 'rotate-90' : ''"
        aria-hidden="true"
      ><ChevronRight class="size-3.5" :class="expanded ? 'text-accent' : 'text-neutral-dim'" /></span>
    </div>
    <!-- 正文：点开才渲染（chat-log perf-batch P4：点开时 body.subscribe 拉全文并持续增长）；
         进行中为纯文本（流式期间不走 markdown 渲染；末尾光标已移除，流式可见反馈 = 正文本身在长）。
         左缘与头行「思考」文字对齐：头行 -mx-2 + px-2 + 图标 14 + gap 8 = 22px（对齐常量，非间距魔数）；
         入场动画类 .agg-think-tx 在 aggregate-motion.css（keyframes 不进 scoped；.app-hidden 暂停豁免经 chat-enter 标记，登记点 renderer style.css） -->
    <div
      v-if="expanded"
      class="agg-think-tx chat-enter mt-1 mx-2 mb-2 ml-[22px] text-[length:var(--text-sm)] leading-[1.7] text-neutral-mid [overflow-wrap:anywhere]"
      data-testid="agg-thinking-text"
    >
      <MarkdownRenderer
        v-if="!streaming"
        :content="thinking.content"
        :session-id="sessionId ?? undefined"
        variant="thinking"
      />
      <span v-else class="whitespace-pre-wrap">{{ thinking.content }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, onScopeDispose, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronRight, Lightbulb } from '@lucide/vue'
import type { ThinkingBlock } from '@taiji/shared'
import MarkdownRenderer from '../MarkdownRenderer.vue'
import './aggregate-motion.css'
import { isThinkingStreaming } from '../composables/useProcessAggregate'
// 可选依赖：ChatViewDeps token 缺失（叶子组件脱离 ChatView 树的测试宿主）时回退 undefined，
// subscribeBody 缺席即跳过订阅（同 useChatDensity 的容错形态）。
import { ChatViewDepsKey } from '../chat-view-deps'
import { formatDuration } from '../format-utils'

const props = defineProps<{
  /** 段成员的 ThinkingBlock（FlatBlock.block.ref 的 thinking 形态） */
  thinking: ThinkingBlock
  /** 是否点开（卡的展开集合透传） */
  expanded: boolean
  /** 所属 session（透传 MarkdownRenderer 供文件路径打开 DetailPane 用） */
  sessionId?: string | null
  /** 段进行中（isLive 透传）：仅作流式判定开关——完成段即使误传 live，历史块也恒非流式 */
  live?: boolean
  /**
   * [chat-log perf-batch P4] 所属 assistant 的 live key + 块在 pi content array 的索引。
   * 点开时经 ChatViewDeps.subscribeBody 发 `body.subscribe`（runtime 据此把该块的 delta
   * 推给本连接）。缺省 = 不订阅（只显示本地已有正文：快照 / block_end 权威体）。
   */
  messageKey?: string
}>()

const emit = defineEmits<{
  (e: 'toggle'): void
}>()

const { t } = useI18n()
const deps = inject(ChatViewDepsKey, undefined)

/** 本块流式中（有 start 无 end；完成段恒 false） */
const streaming = computed(() => props.live === true && isThinkingStreaming(props.thinking))

/* ── [thinking-liveness] 图标心跳 ──
 * 触发源 = `thinking.progress.chars` 每变化一次（runtime progress 段，块内累计字数；progress-only 批按
 * 字数阈值合并，折叠态约 3~6 次/s，展开态按拍 ~30-60 次/s）。每次变化 = 一条「有新内容到达」的事实，
 * 亮层搏动一次后 1.2s 内衰减回灰：流动 = 连续亮，卡住 = 退灰。判断交给眼睛，系统不下结论（ADR-0190）。
 * 实现约束：
 * - WAAPI `el.animate()`（仓内首例；选它而非 CSS 类切换是因为类切换重启动画需强制回流）：只动
 *   opacity / transform → 合成器执行，主线程零参与；color 不参与动画（color 过渡每帧重绘）。
 * - rAF 去重：同一帧内多条 progress 只搏动一次（帧驱动，与 useMarkdownStreaming H2 同范式；非时间窗）。
 * - 零定时器；reduced-motion（OS 设置 / 应用内开关）在 JS 侧显式尊重——全局 CSS 规则管不到 WAAPI，
 *   退化为「灰图标 + 字数照变」，信息不丢。
 * - 行内反馈三件：进度 chip（多少）+ 图标心跳（在流动）+ CSS 秒表（多久，.agg-sw，零 JS 定时器，
 *   与卡头活动 chip 的 JS 计时同源 startTime；超出秒表动画时长则退回文本，不冒充时长）。
 * - 心跳只在流式中搏动：progress 被清（定稿剥段）也是 chars 的一次变化，非流式时不得再搏动。 */
const HEARTBEAT_MS = 1200
const icoLive = ref<HTMLElement | null>(null)
let heartbeatAnim: Animation | null = null
let heartbeatRaf: number | null = null

function motionReduced(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.getAttribute('data-reduce-motion') === 'on') return true
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
}

function beat(): void {
  heartbeatRaf = null
  // rAF 派发后 streaming 可能已翻转（定稿剥 progress 也会触发 chars 变化），再判一次
  if (streaming.value !== true) return
  const el = icoLive.value
  if (el === null || typeof el.animate !== 'function' || motionReduced()) return
  heartbeatAnim?.cancel()
  heartbeatAnim = el.animate(
    [
      { opacity: 1, transform: 'scale(1.18)', offset: 0 },
      { opacity: 0.85, transform: 'scale(1.03)', offset: 0.18 },
      { opacity: 0, transform: 'scale(1)', offset: 1 },
    ],
    { duration: HEARTBEAT_MS, easing: 'linear', fill: 'forwards' },
  )
}

watch(
  () => props.thinking.progress?.chars,
  () => {
    if (streaming.value !== true) return
    if (heartbeatRaf !== null) return
    if (typeof requestAnimationFrame === 'function') heartbeatRaf = requestAnimationFrame(beat)
    else beat()
  },
)

// 块结束 → 立即回灰（不等衰减走完）
watch(streaming, (s) => {
  if (!s) {
    if (heartbeatRaf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(heartbeatRaf)
    heartbeatRaf = null
    heartbeatAnim?.cancel()
    heartbeatAnim = null
  }
})

onScopeDispose(() => {
  if (heartbeatRaf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(heartbeatRaf)
  heartbeatAnim?.cancel()
})

/** 进度 chip 的字符数（progress 段；0 = 无进度数据） */
const progressChars = computed(() => props.thinking.progress?.chars ?? 0)

/** .agg-sw 动画时长（aggregate-motion.css 的 agg-sw-tick 3600s）：负延迟超出动画时长会直接落终态
 *  --agg-sw: 3600，恒显示错误的「3600s」——超过上限不允许 CSS 冒充耗时，退回「进行中」文本
 *  （真实耗时仍由卡头活动 chip 的 JS 计时给出）。 */
const SW_MAX_MS = 3600_000

/**
 * [thinking-liveness] 流式期思考时间的 CSS 秒表偏移：`animation-delay = -(now - startTime)`，挂载时算一次
 * （computed 仅依赖 startTime；墙钟不进响应式）。undefined = startTime 缺失或超 SW_MAX_MS → 回退「进行中」文案。
 * 秒表本体在 aggregate-motion.css（.agg-sw::after：@property 整数动画 + counter），零 JS 定时器。
 */
const swDelay = computed<string | undefined>(() => {
  const start = props.thinking.startTime
  if (typeof start !== 'number' || !Number.isFinite(start)) return undefined
  const elapsed = Date.now() - start
  if (elapsed > SW_MAX_MS) return undefined
  return `${-elapsed}ms`
})

/** 进度 chip 文案（千分位；与工具行尾窗计数同形态） */
const progressLabel = computed(() => `${progressChars.value.toLocaleString()} ${t('panel.message.thinkingProgressChars')}`)

/** 首句预览：首个非空行，去掉 markdown 标题 / 列表标记（预览是给人扫读的句子，不是源码） */
const previewText = computed(() => {
  for (const raw of props.thinking.content.split('\n')) {
    const line = raw.trim().replace(/^#+\s+/, '').replace(/^[-*+]\s+/, '').replace(/^>\s?/, '')
    if (line) return line
  }
  return ''
})

/** 最新一行（进行中预览）：只看末尾一小段，流式每增量重算的文本量恒定 */
const TAIL_CHARS = 400
const tailText = computed(() => {
  const lines = props.thinking.content.slice(-TAIL_CHARS).split('\n')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim()
    if (line) return line
  }
  return ''
})

const duration = computed(() => {
  const start = props.thinking.startTime
  const end = props.thinking.endTime
  if (typeof start !== 'number' || typeof end !== 'number' || end <= start) return ''
  return formatDuration(end - start)
})

/**
 * [chat-log perf-batch P4] 点开时按需订阅思考正文。
 *
 * 订阅是带宽优化不是正确性前提（正文的权威来源恒为 block_end / message_end 记录，快照也带
 * 在飞全量体）——故 subscribeBody 缺席（测试 mock 壳 / 未接壳宿主）时静默跳过，不阻断
 * 展开本身。
 */
watch(
  () => props.expanded,
  (open) => {
    const sid = props.sessionId
    const key = props.messageKey
    const contentIndex = props.thinking.contentIndex
    if (sid === undefined || sid === null || key === undefined || contentIndex === undefined) return
    if (open) deps?.subscribeBody?.(sid, key, contentIndex)
  },
  { immediate: true },
)
</script>
