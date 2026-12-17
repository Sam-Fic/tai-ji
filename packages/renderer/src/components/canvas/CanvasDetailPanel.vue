<!--
  CanvasDetailPanel —— 右侧详情面板（problem-solve-canvas §3.1(3)：节点详情 / 审查报告 /
  导出三 tab）。二级 tab 展示态本面板持有（纯展示维度；数据与操作全经 props/emit 上抛
  CanvasPane 编排）。审查 tab 徽标 = 未处置 must-fix 计数（契约派生口径）。
  三 tab a11y 对齐浮层契约（F30 用户裁决）：role=tab/tablist/tabpanel + aria-selected/
  aria-controls/aria-labelledby + roving tabindex（激活位 0 其余 -1）+ 方向键/Home/End
  循环且焦点跟随激活位（WorkflowVizOverlay 同骨架）。
-->
<template>
  <aside class="flex min-h-0 w-[340px] flex-none flex-col border-l border-hairline bg-surface" data-testid="canvas-detail-panel">
    <nav
      class="flex flex-none items-center gap-0.5 border-b border-hairline px-2 pt-1.5"
      role="tablist"
      data-testid="canvas-detail-tabs"
      @keydown="onTabsKeydown"
    >
      <Button
        v-for="seg in tabs"
        :id="`canvas-detail-tab-${seg.value}`"
        :key="seg.value"
        variant="ghost"
        size="sm"
        role="tab"
        class="h-7 gap-1 rounded-sm px-2.5 text-[length:var(--text-sm)]"
        :class="tab === seg.value
          ? 'bg-surface-hover text-neutral-fg hover:bg-surface-hover'
          : 'text-neutral-dim hover:bg-transparent hover:text-neutral-fg'"
        :aria-selected="tab === seg.value"
        :aria-controls="`canvas-detail-panel-${seg.value}`"
        :tabindex="tab === seg.value ? 0 : -1"
        :data-testid="`canvas-detail-tab-${seg.value}`"
        @click="tab = seg.value"
      >
        {{ seg.label }}
        <span
          v-if="seg.value === 'review' && openMustFixCount > 0"
          class="rounded-full bg-danger px-1.5 font-mono text-[length:var(--text-xs)] font-bold leading-4 text-danger-fg"
          data-testid="canvas-review-tab-count"
        >{{ openMustFixCount }}</span>
      </Button>
    </nav>
    <div class="min-h-0 flex-1 overflow-y-auto p-3">
      <div
        v-show="tab === 'detail'"
        id="canvas-detail-panel-detail"
        role="tabpanel"
        aria-labelledby="canvas-detail-tab-detail"
      >
        <CanvasNodeDetail
          :state="state"
          :node-id="selectedNodeId"
          @op="(intent) => emit('op', intent)"
          @select="(id) => emit('select', id)"
        />
      </div>
      <div
        v-show="tab === 'review'"
        id="canvas-detail-panel-review"
        role="tabpanel"
        aria-labelledby="canvas-detail-tab-review"
      >
        <CanvasReviewPanel
          :state="state"
          @op="(intent) => emit('op', intent)"
          @select="onReviewSelect"
          @request-review="emit('request-review')"
        />
      </div>
      <div
        v-show="tab === 'export'"
        id="canvas-detail-panel-export"
        role="tabpanel"
        aria-labelledby="canvas-detail-tab-export"
      >
        <CanvasExportPanel
          :state="state"
          :rejection="rejection"
          @export="(target) => emit('export', target)"
          @op="(intent) => emit('op', intent)"
          @select="(id) => emit('select', id)"
        />
      </div>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { CanvasExportTarget, CanvasState } from '@zhushanwen/extension-protocol'
import { Button } from '@/components/ui/button'
import { openMustFixOf } from './canvas-display'
import CanvasNodeDetail from './CanvasNodeDetail.vue'
import CanvasReviewPanel from './CanvasReviewPanel.vue'
import CanvasExportPanel from './CanvasExportPanel.vue'
import type { CanvasOpKind } from './canvas-ops'

const props = defineProps<{
  state: CanvasState
  selectedNodeId: string | null
  /** 最近一次未收敛拒绝（导出门禁区呈现）。 */
  rejection: { code: string; recover: string } | null
}>()

const emit = defineEmits<{
  op: [intent: { kind: CanvasOpKind; nodeId?: string; entryId?: string; transitionTo?: string }]
  export: [target: CanvasExportTarget]
  select: [nodeId: string | null]
  /** 发起审查（mutate review-request，actor=user）。 */
  'request-review': []
}>()

const { t } = useI18n()

type DetailTab = 'detail' | 'review' | 'export'
const tab = ref<DetailTab>('detail')

const tabs = computed<Array<{ value: DetailTab; label: string }>>(() => [
  { value: 'detail', label: t('panel.canvas.detailTab') },
  { value: 'review', label: t('panel.canvas.reviewTab') },
  { value: 'export', label: t('panel.canvas.exportTab') },
])

/** 未处置 must-fix 计数（审查 tab 徽标；契约派生口径——openMustFixOf 单处实现）。 */
const openMustFixCount = computed(() => openMustFixOf(props.state).length)

// ── roving tabindex 键盘导航（F30 裁决：内部三 tab a11y 对齐浮层 tab 契约，
//    WorkflowVizOverlay 同骨架：方向键循环 / Home / End；焦点跟随激活位——
//    aria-selected tab 持 tabindex=0 的模式推荐形态）────────────────────────

function onTabsKeydown(e: KeyboardEvent): void {
  const order = tabs.value.map((seg) => seg.value)
  const idx = order.indexOf(tab.value)
  const count = order.length
  if (count === 0) return
  const current = idx === -1 ? 0 : idx
  let next: number | null = null
  if (e.key === 'ArrowRight') next = (current + 1) % count
  else if (e.key === 'ArrowLeft') next = (current + count - 1) % count
  else if (e.key === 'Home') next = 0
  else if (e.key === 'End') next = count - 1
  if (next === null) return
  e.preventDefault()
  const target = order[next]
  tab.value = target
  void nextTick(() => {
    // roving：焦点移到新激活位（键集为 tab 值，无选择器特殊字符冲突）
    document.querySelector<HTMLElement>(`[data-testid="canvas-detail-tab-${target}"]`)?.focus()
  })
}

/** 审查条目点击定位：targetId 指向节点 → 选中并切详情 tab；指向边 → 选中其终点节点。 */
function onReviewSelect(targetId: string): void {
  const isNode = props.state.nodes.some((n) => n.id === targetId)
  const resolved = isNode ? targetId : (props.state.edges.find((e) => e.id === targetId)?.to ?? targetId)
  emit('select', resolved)
  tab.value = 'detail'
}

// 选中节点变化时详情 tab 跟随（从画布点节点 = 看详情的自然意图）
watch(
  () => props.selectedNodeId,
  (id) => {
    if (id) tab.value = 'detail'
  },
)

defineExpose({ tab })
</script>
