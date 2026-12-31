<!--
  过程卡 · 窗口内容（chat-flow-v2）：思考块、工具步与自动重试行按发生顺序逐行平铺，一个 block 一行。
  行序列 = segment.units 的逐行投影：member 单元原样成行（retry 成员行 = SegmentRetryRow，
  auto-retry-aggregate 方案 A），group 单元按成员顺序展开成行
  （窗口内不设分组标题行）；不重新归组、不改顺序。
  思考块的展开态不落在行上：行只上报点击，由卡持有展开集合并透传（卡头的活动 chip 点开同一段思考）。
  工具/重试行 24px、思考头行 28px+3px 间距；窗口 max-h 超限自滚动。
  行入场动效只用透明度、不用位移：位移会临时增大窗口的内容高度，把贴底的窗口判成未贴底
  （机制探针 scripts/acceptance/motion-overflow.mjs）。
  单步详情通道（2026-11-28 用户裁决，取代原 420px 浮层）：成员行 open-detail 在本组件终结，
  经壳注入的 chatViewDeps.openDrawer('toolCall', { toolCallId, toolCallSiblingIds }) 打开右抽屉
  「工具调用」tab——面板按 id 从 chat store 现查，兄弟序 = 本窗口工具行 id 序（‹ › 步进依据）。
  开合态/选中态全在 core drawer 域，本组件不再持有任何抽屉状态（原 AggregateToolDetailDrawer 退役）。
-->
<template>
  <div
    class="agg-expanded flex flex-col"
    :class="bodyIn ? 'agg-body-in chat-enter' : ''"
    data-testid="agg-expanded"
  >
    <div
      v-for="(row, i) in rows"
      :key="row.key"
      v-memo="rowMemoDeps(row, i)"
      v-bind="rowAnchorAttrs"
      class="agg-row-in chat-enter"
      :data-testid="`agg-row-${i}`"
    >
      <SegmentThinkingRow
        v-if="row.kind === 'thinking'"
        :thinking="row.block.block.ref as ThinkingBlock"
        :expanded="openThinkingIds.has((row.block.block.ref as ThinkingBlock).id)"
        :session-id="sessionId"
        :live="live"
        :message-key="row.block.assistantId"
        @toggle="emit('toggle-thinking', (row.block.block.ref as ThinkingBlock).id)"
      />
      <SegmentRetryRow
        v-else-if="row.kind === 'retry'"
        :message="row.block.block.ref as Message"
        :retrying="retrying"
      />
      <SubagentRow
        v-else-if="isSubagentRow(row)"
        :tool="row.block.block.ref as ToolCall"
        :session-id="sessionId"
      />
      <SegmentToolRow
        v-else
        :tool="row.block.block.ref as ToolCall"
        @open-detail="openDetail"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { FlatBlock, ProcessSegment } from '@taiji/core/domain/chat'
import type { Message, ThinkingBlock, ToolCall } from '@taiji/shared'
import { AGG_ROW_ANCHOR } from '../composables/useProcessAggregate'
import SegmentThinkingRow from './SegmentThinkingRow.vue'
import SegmentRetryRow from './SegmentRetryRow.vue'
import SegmentToolRow from './SegmentToolRow.vue'
import SubagentRow from '../SubagentRow.vue'
import { SUBAGENT_TOOL_NAMES } from '@taiji/shared'
import { useChatViewDeps } from '../chat-view-deps'

/** 行锚点属性绑定（属性名取自双端共享常量，v-bind 对象形态挂动态名 data 属性；空串 = 存在性语义） */
const rowAnchorAttrs = { [AGG_ROW_ANCHOR]: '' }

const props = defineProps<{
  /** 段数据（units 是窗口行序唯一投影） */
  segment: ProcessSegment
  /** 所属 session（透传思考行与抽屉富渲染） */
  sessionId?: string | null
  /** 段进行中（isLive 透传）：思考行按自身时间戳启用流式形态，缺省完成态形态 */
  live?: boolean
  /** [auto-retry-aggregate] session 自动重试中（AggregateTape 透传）：retry 行 warn 图标信号 */
  retrying?: boolean
  /** 已点开的思考块 id（卡的展开集合透传：思考行与卡头的活动 chip 共用这一份状态）；缺省 = 都没点开 */
  expandedThinking?: ReadonlySet<string>
}>()

const NO_OPEN_THINKING: ReadonlySet<string> = new Set()
const openThinkingIds = computed(() => props.expandedThinking ?? NO_OPEN_THINKING)

const emit = defineEmits<{
  /** 点思考行 → 请求翻转该块的展开态（状态在卡上） */
  (e: 'toggle-thinking', id: string): void
}>()

/** 壳注入依赖（MessageStream provide）：openDrawer 是过程卡打开右抽屉 tab 的唯一通道 */
const chatViewDeps = useChatViewDeps()

type TapeRow =
  | { key: string; kind: 'thinking'; block: FlatBlock }
  | { key: string; kind: 'tool'; block: FlatBlock }
  | { key: string; kind: 'retry'; block: FlatBlock }

/** 窗口行序列：units 逐行投影（group 单元按成员顺序展开，不另设标题行） */
const rows = computed<TapeRow[]>(() => {
  const out: TapeRow[] = []
  for (const unit of props.segment.units) {
    if (unit.kind === 'group') {
      for (const m of unit.group.members) out.push({ key: `m${m.flatIndex}`, kind: 'tool', block: m })
    } else {
      const kind = unit.block.block.kind === 'thinking' ? 'thinking' : unit.block.block.kind === 'retry' ? 'retry' : 'tool'
      out.push({
        key: `m${unit.block.flatIndex}`,
        kind,
        block: unit.block,
      })
    }
  }
  return out
})

/**
 * 子代理块行判据：SUBAGENT_TOOL_NAMES 工具名的工具行委托 SubagentRow 渲染（点击整行 →
 * openSubagent 打开右抽屉 subagent tab；普通工具行仍走 SegmentToolRow → toolCall 详情）。
 * 子代理行保留在过程聚合块展开区（agentgraph 成员在切段契约里是段正式成员、独立成行）。
 */
function isSubagentRow(row: TapeRow): boolean {
  if (row.kind !== 'tool') return false
  return SUBAGENT_TOOL_NAMES.has((row.block.block.ref as ToolCall).toolName)
}

/** 行级 memo：块事实、思考展开态、进行态、重试态与行号变化才 patch；段切分的包装对象重建不触发。 */
function rowMemoDeps(row: TapeRow, index: number): unknown[] {
  const thinkingOpen = row.kind === 'thinking'
    ? openThinkingIds.value.has((row.block.block.ref as ThinkingBlock).id)
    : false
  return [row.block.block.ref, thinkingOpen, props.live, props.retrying === true, index]
}

/* 展开内容浮现 500ms：挂载即播（onMounted 后挂类，避免首帧抢在插入前播）；
   收起再展开重新挂载重新播放（用户显式动作反馈，D10 语义） */
const bodyIn = ref(false)
onMounted(() => {
  bodyIn.value = true
})

/**
 * 成员行点击 → 右抽屉 toolCall tab。锚定 id（pi toolCallId，跨对象替换稳定）而非对象引用：
 * core applyEntry 是不可变替换形态，面板按 id 现查拿到最新对象，running → completed 翻转
 * 在面板里实时跟随。兄弟序 = 本窗口全部工具行的 id 序（含进行中的行），头行 ‹ › 只在序内移动。
 */
function openDetail(tool: ToolCall): void {
  const siblingIds = rows.value
    .filter((row): row is Extract<TapeRow, { kind: 'tool' }> => row.kind === 'tool')
    .map((row) => (row.block.block.ref as ToolCall).id)
  chatViewDeps.openDrawer('toolCall', { toolCallId: tool.id, toolCallSiblingIds: siblingIds })
}
</script>

<style scoped>
/* 展开内容浮现（500ms，D10）：只用透明度（位移会临时改变窗口的内容高度） */
.agg-body-in {
  animation: agg-body-in 500ms var(--ease-out-soft, ease-out);
}

@keyframes agg-body-in {
  from {
    opacity: 0;
  }
}

/* 行浮现（220ms）：只用透明度。
   [S-residual 2026-12-15] 去除 backwards + animationDelay 错峰组合：delay 期 backwards fill
   把元素压在 from 帧 opacity 0，Chromium 在 virtua contain wrapper + 高频 reflow 下动画启动
   丢失时元素永久停在透明帧（窗口内容整体不可见的直接成因）。去掉 delay + fill 后动画丢失
   降级为「无动效」（常态 opacity 1），不再有空白形态；错峰感舍弃（同帧 220ms 淡入）。 */
.agg-row-in {
  animation: agg-row-in 220ms var(--ease-out-soft, ease-out);
}

@keyframes agg-row-in {
  from {
    opacity: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .agg-body-in,
  .agg-row-in {
    animation: none;
    animation-delay: 0ms;
  }
}
</style>
