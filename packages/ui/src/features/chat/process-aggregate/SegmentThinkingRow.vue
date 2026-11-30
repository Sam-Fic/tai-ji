<!--
  过程卡 · 思考行（chat-flow-v2）：一个思考块一行，三种形态。
    已结束、未点开：一行标签 = 灯泡 +「思考」+ 该次时长 + 行尾箭头，不带正文。
    进行中、未点开：标签行 + 进度 chip（字符数），**不带正文**——正文按需拉取（P4）。
    点开：标签行 + 全文（最高 240px，内滚动）；进行中全文跟着增量走。
  展开态由卡持有（AggregateTape 的展开集合，经 AggregateExpandedBody 透传）：卡头的活动 chip
  也能点开同一段思考，状态只能有一个来源。
  流式判定沿用 isThinkingStreaming（有 start 无 end）；落成后的段即使某块缺 endTime 也按已结束显示。
  行高固定取 --proc-tape-row-h，未点开时恒为一行。

  [chat-log perf-batch P4] 流式期未点开时不渲染任何思考正文（原「只露最新一行」的尾行视口退役）：
  正文经 body.subscribe 按需拉取，未点开时 DOM 无正文 = 不进 markdown 管线的前提
  （streaming-perf-design §1「流式期思考链零可见输出」/ §3.1）。进度 chip 是那段时间里
  思考块唯一的可见反馈（message.delta_batch 的 progress 段）。
-->
<template>
  <div
    class="agg-think"
    :class="{ 'is-open': expanded }"
    data-testid="agg-thinking-row"
  >
    <Button
      variant="ghost"
      class="-mx-2 w-[calc(100%+16px)] justify-start gap-2 rounded-[var(--radius-xs)] px-2 py-0 text-[length:var(--text-sm)] text-neutral-mid [font-weight:var(--fw-mid)] hover:bg-[color:var(--hover-tint)] hover:text-neutral-fg focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-0 focus-visible:outline-[color:var(--focus-ring)] agg-think-btn"
      :aria-expanded="expanded"
      data-testid="agg-thinking-toggle"
      @click="emit('toggle')"
    >
      <Lightbulb class="size-[15px] shrink-0 text-neutral-ico [stroke-width:1.6]" aria-hidden="true" />
      <span class="shrink-0">{{ t('panel.message.thinkingBlock') }}</span>
      <span
        v-if="streaming"
        class="shrink-0 font-mono text-[length:var(--text-xs)] [font-weight:var(--fw-text)]"
        data-testid="agg-thinking-running"
      >{{ t('panel.message.aggGroupRunning') }}</span>
      <!-- [chat-log perf-batch P4] 流式期进度 chip：正文按需拉取（点开才推），未点开时它是
           思考块唯一的可见反馈（streaming-perf-design §3.1）。字节/字符数来自
           message.delta_batch 的 progress 段。与「进行中」并存（一个说状态、一个说进度）。 -->
      <span
        v-if="progressChars > 0"
        class="shrink-0 font-mono text-[length:var(--text-xs)] tabular-nums [font-weight:var(--fw-text)] text-neutral-dim"
        data-testid="agg-thinking-progress"
      >{{ progressLabel }}</span>
      <span
        v-else-if="duration"
        class="shrink-0 font-mono text-[length:var(--text-xs)] tabular-nums [font-weight:var(--fw-text)]"
        data-testid="agg-thinking-duration"
      >{{ duration }}</span>
      <ChevronRight
        class="ml-auto size-[15px] shrink-0 text-neutral-dim transition-[color,transform] duration-[var(--duration-fast)] ease-[var(--ease)]"
        :class="expanded ? 'rotate-90 text-accent' : ''"
        aria-hidden="true"
      />
    </Button>
    <!-- 正文：**只在点开后渲染**（chat-log perf-batch P4）。流式期未点开时不渲染任何思考
         正文——一行预览 / 尾行视口已随按需拉取退役（DOM 无正文 = 不进 markdown 管线的
         前提，streaming-perf-design §1/§3.1）。点开后 body.subscribe 推来全文并持续增长。 -->
    <div
      v-if="expanded"
      ref="textRef"
      class="agg-think-tx"
      data-testid="agg-thinking-text"
      @click="onTextClick"
    >
      <MarkdownRenderer
        v-if="!streaming"
        :content="thinking.content"
        :session-id="sessionId ?? undefined"
        variant="thinking"
      />
      <span v-else class="agg-think-in">{{ thinking.content }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronRight, Lightbulb } from '@lucide/vue'
import type { ThinkingBlock } from '@taiji/shared'
import MarkdownRenderer from '../MarkdownRenderer.vue'
import './aggregate-motion.css'
import { isThinkingStreaming } from '../composables/useProcessAggregate'
// 可选依赖：ChatViewDeps token 缺失（叶子组件脱离 ChatView 树的测试宿主）时回退 undefined，
// subscribeBody/unsubscribeBody 缺席即跳过订阅（同 useChatDensity 的容错形态）。
import { ChatViewDepsKey } from '../chat-view-deps'
// primitives 直接路径（不经 @taiji/ui 顶层 barrel）：chat 组件被 barrel 再导出，
// barrel 自引用会闭合一族循环依赖环（详见 BashOutputBlock.vue 同款注释）
import { Button } from '../../../primitives/button'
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

/** 进度 chip 的字符数（progress 段；0 = 无进度数据） */
const progressChars = computed(() => props.thinking.progress?.chars ?? 0)

/** 进度 chip 文案（千分位；与工具行尾窗计数同形态） */
const progressLabel = computed(() => `${progressChars.value.toLocaleString()} ${t('panel.message.thinkingProgressChars')}`)

const duration = computed(() => {
  const start = props.thinking.startTime
  const end = props.thinking.endTime
  if (typeof start !== 'number' || typeof end !== 'number' || end <= start) return ''
  return formatDuration(end - start)
})

const textRef = ref<HTMLElement | null>(null)

/** 点开后的全文区跟着增量走（吸底） */
watch(
  () => [props.thinking.content, props.expanded] as const,
  () => {
    if (!streaming.value || !props.expanded) return
    void nextTick(() => {
      const el = textRef.value
      if (el) el.scrollTop = el.scrollHeight
    })
  },
)

function onTextClick(): void {
  if (streaming.value) emit('toggle')
}

/**
 * [chat-log perf-batch P4] 点开 / 收起时按需订阅 / 退订思考正文。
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
    else deps?.unsubscribeBody?.(sid, key, contentIndex)
  },
  { immediate: true },
)
</script>

<style scoped>
/* 未点开时恒为一行高；点开放开上限 */
.agg-think {
  max-height: var(--proc-tape-row-h);
  overflow: hidden;
}
.agg-think.is-open {
  max-height: none;
}
.agg-think-btn {
  height: var(--proc-tape-row-h);
}
/* 正文：左缘与标签文字对齐 */
.agg-think-tx {
  margin: 2px 0 2px 31px;
  max-height: 240px;
  overflow: auto;
  color: var(--neutral-mid);
  font-size: var(--text-base);
  line-height: 1.7;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
/* [HISTORICAL] 流式期「只露最新一行」的尾行视口（.agg-think-tx.is-tail）已随 chat-log
   perf-batch P4 的按需拉取退役——未点开时不再渲染任何思考正文，点开后才拉全文。 */
/* 文字块不参与弹性收缩：保持内容高度，容器贴底对齐并裁成一行，露出的就是最新一行
   （默认的收缩会把它压成一行高，多出的内容直接消失） */
.agg-think-in {
  flex: none;
}</style>
