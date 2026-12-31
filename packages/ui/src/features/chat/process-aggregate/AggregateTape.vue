<!--
  过程卡（chat-flow-v2）：一张卡 = 卡片 + 卡头 + 12 行窗口。
  卡片：比页面底色亮一档的底色、圆角、左右 12px 内边距（原型同款）。
  卡头（AggregateSummaryRow）承载开关与计数；右侧插槽放进行中的活动 chip
  （AggregateActivityChip：此刻在做什么 + 已持续多久）与滚动提示
  （更早 N 条 / 回到最新 / 下面还有 N 条 / 回到开头——useTapeScroll 按窗口几何派生）。
  窗口（agg-tape-scroll）高度上限 = 12 行 × 24px，内容在其中滚动；滚动条隐藏；
  内容滚出窗口的一侧 16px 渐隐。思考块的展开集合由本组件持有（思考行与卡头的活动 chip 共用）。
  窗口左右各外扩一段（卡片内边距 + 行悬停底色的外扩量），行悬停底色因此完整可见，
  又不会被窗口的滚动裁切。
-->
<template>
  <!-- 卡面类串：desktop 分支与原静态串逐字相同（快照字节红线）；mobile 密度换原型
       .process-card 形态（--surface 亮底 + 1px --border + radius 12，Wave-D 卡面方向反转
       spec §13.4：暗色卡片表面必须比页面底更亮） -->
  <div :class="tapeClass" data-testid="agg-tape">
    <AggregateSummaryRow
      :segment="segment"
      :expanded="open"
      :live="live"
      :retrying="retrying"
      @toggle="emit('toggle')"
    >
      <template #right>
        <AggregateActivityChip
          v-if="activity"
          :activity="activity"
          :elapsed="activityElapsed"
          @activate="toggleThinkingById(activity.thinkingId)"
        />
        <Button
          v-if="hint"
          variant="ghost"
          class="pointer-events-auto h-full rounded-[var(--radius-xs)] px-1.5 py-0 font-mono text-[length:var(--text-xs)] font-normal tabular-nums text-neutral-mid hover:bg-[color:var(--hover-tint)] hover:text-neutral-fg focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-0 focus-visible:outline-[color:var(--focus-ring)]"
          data-testid="agg-tape-hint"
          @click="onHint"
        >{{ hint }}</Button>
      </template>
    </AggregateSummaryRow>
    <div class="agg-tape-win-wrap relative">
      <div
        v-if="open"
        ref="windowRef"
        class="agg-tape-win max-h-[calc(var(--proc-tape-rows)*var(--proc-tape-row-h))] overflow-y-auto"
        :class="{ 'is-over-top': overTop, 'is-over-bottom': overBottom }"
        data-testid="agg-tape-scroll"
        @scroll="onScroll"
        @scrollend="onScrollEnd"
        @wheel="onWheel"
      >
        <AggregateExpandedBody
          :segment="segment"
          :session-id="sessionId"
          :live="live"
          :retrying="retrying"
          :expanded-thinking="openThinking"
          @toggle-thinking="toggleThinking"
        />
      </div>
      <div
        v-if="open && (overTop || overBottom)"
        class="agg-tape-fade pointer-events-none absolute inset-0"
        :class="[{ 'is-over-top': overTop, 'is-over-bottom': overBottom }]"
        aria-hidden="true"
        data-testid="agg-tape-fade"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { ProcessSegment } from '@taiji/core/domain/chat'
import { Button } from '../../../primitives/button'
import AggregateSummaryRow from './AggregateSummaryRow.vue'
import AggregateExpandedBody from './AggregateExpandedBody.vue'
import { useChatDensity } from '../chat-view-deps'
import { useTapeActivity, useTapeScroll } from '../composables/useProcessAggregate'
import AggregateActivityChip from './AggregateActivityChip.vue'

const props = defineProps<{
  /** 段数据（core 切段纯函数输出；窗口行内容 = segment.units 逐行投影） */
  segment: ProcessSegment
  /** 段进行中（容器 isLive 透传）：进行中贴底跟随，落成后从第一条读起 */
  live: boolean
  /** 窗口展开/收起态（容器本地 ref 透传；收起 = 只留卡头一行） */
  open: boolean
  /** 所属 session（透传思考行与详情抽屉） */
  sessionId?: string | null
  /** [auto-retry-aggregate] session 自动重试中（ProcessAggregateBlock 经 deps 读入）：
   *  卡头 warn 胶囊「重试中」与 retry 行 warn 图标的数据源；缺省 false */
  retrying?: boolean
}>()

const emit = defineEmits<{
  (e: 'toggle'): void
}>()

const windowRef = ref<HTMLElement | null>(null)
const live = computed(() => props.live)
const segment = computed(() => props.segment)
/** session 重试中（props 透传的稳定引用，供卡头/行读取） */
const retrying = computed(() => props.retrying === true)

/**
 * 密度门控（mobile-ui-next Wave-D，G17）：卡面方向反转——desktop 维持 --bg-input 凹陷档
 * （现状字节不变），mobile 换原型 .process-card 形态：--surface 亮底 + 1px --border +
 * radius 12（--radius-card 同档）。desktop 分支串与原静态 class 逐字相同。
 */
const isMobile = useChatDensity() === 'mobile'
const tapeClass = computed(() =>
  isMobile
    ? 'agg-tape flex min-w-0 flex-col rounded-[var(--radius-card)] border border-[var(--border)] bg-bg-card'
    : 'agg-tape flex min-w-0 flex-col rounded-[var(--radius)] bg-[color:var(--bg-input)]',
)

const { hint, overTop, overBottom, onScroll, onScrollEnd, onWheel, onHint, attach } = useTapeScroll({
  window: windowRef,
  segment,
  live,
})

/* 卡头活动 chip：进行中「此刻在做什么 + 已持续多久」（卡内唯一的实时计时） */
const { activity, elapsedText: activityElapsed } = useTapeActivity({ segment, live })

/* 已点开的思考块：窗口收起再打开、段继续增长都保留；卡卸载即清空（瞬态，不落 store）。
   翻转时替换成新集合——读它的模板与 computed 才会更新 */
const openThinking = ref<ReadonlySet<string>>(new Set())
function toggleThinking(id: string): void {
  const next = new Set(openThinking.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  openThinking.value = next
}
/** 活动 chip 的点开请求：只对带目标 id 的 chip 生效（当前活动是流式中的思考） */
function toggleThinkingById(id: string | undefined): void {
  if (id !== undefined) toggleThinking(id)
}

/* 窗口挂载 / 卸载即接入滚动运行时：挂载后进行中且跟随时贴底，落成后打开从第一条读起；
   两种情况都立即量一次（内容未长满时也要给出正确的提示） */
watch(windowRef, attach, { immediate: true })
</script>

<style scoped>
/* 卡片内边距：上下 2px、左右 12px（落成收起时 = 卡头 24px + 上下 4px = 28px 一行） */
.agg-tape {
  --agg-card-px: 12px;
  /* 行悬停底色向左右外扩的量（行的负外边距） */
  --agg-row-out: 8px;
  padding: 2px var(--agg-card-px);
}
/* 窗口外扩由 wrapper 承担，渐隐覆盖层不随内容滚动 */
.agg-tape-win-wrap {
  margin: 0 calc(-1 * (var(--agg-card-px) + var(--agg-row-out)));
  padding: 0 calc(var(--agg-card-px) + var(--agg-row-out));
}
.agg-tape-win {
  scrollbar-width: none;
}
.agg-tape-win::-webkit-scrollbar {
  display: none;
}
/* 以卡片底色覆盖被裁内容，等效于原 mask 的透明渐隐；覆盖层不参与命中 */
.agg-tape-fade {
  background: var(--bg-input);
}
.agg-tape-fade.is-over-top {
  background: linear-gradient(to bottom, var(--bg-input), transparent 16px);
}
.agg-tape-fade.is-over-bottom {
  background: linear-gradient(to top, var(--bg-input), transparent 16px);
}
.agg-tape-fade.is-over-top.is-over-bottom {
  background: linear-gradient(to bottom, var(--bg-input), transparent 16px, transparent calc(100% - 16px), var(--bg-input));
}
</style>
