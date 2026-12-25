<!--
  CanvasDetailPanel —— 右侧详情面板（problem-solve-canvas §3.1(3)：节点详情 / 审查报告 /
  导出三 tab）。二级 tab 展示态本面板持有（纯展示维度；数据与操作全经 props/emit 上抛
  CanvasPane 编排）。审查 tab 徽标 = 未处置 must-fix 计数（契约派生口径）。
  三 tab a11y 对齐浮层契约（F30 用户裁决）：role=tab/tablist/tabpanel + aria-selected/
  aria-controls/aria-labelledby + roving tabindex（激活位 0 其余 -1）+ 方向键/Home/End
  循环且焦点跟随激活位（WorkflowVizOverlay 同骨架）。
-->
<!--
  CanvasDetailPanel —— 右侧详情面板（problem-solve-canvas §3.1(3)：节点详情 / 审查报告 /
  导出三 tab）。二级 tab 展示态本面板持有（纯展示维度；数据与操作全经 props/emit 上抛
  CanvasPane 编排）。审查 tab 徽标 = 未处置 must-fix 计数（契约派生口径）。
  三 tab a11y 对齐浮层契约（F30 用户裁决）+ overlay-drawer 方案 C 统一：SegmentedControl
  compact 档承载（role=tablist/tab + aria-selected/aria-controls + roving tabindex +
  方向键/Home/End 循环且焦点跟随，原语内建）；根容器 = DetailSurface 布局原语
  （data-surface="detail" 标记 + 左 hairline + --panel-pad 体滚动区）。
-->
<template>
  <DetailSurface as="aside" test-id="canvas-detail-panel" class="w-[340px] flex-none">
    <template #head>
      <SegmentedControl
        v-model="tab"
        :options="tabs"
        :label="t('panel.canvas.detailTab')"
        size="compact"
        test-id="canvas-detail-tabs"
        class="mx-2 my-1.5"
        :option-attrs="canvasOptionAttrs"
      >
        <template #option="{ option }">
          <span class="flex items-center gap-1 whitespace-nowrap">
            {{ option.label }}
            <span
              v-if="option.value === 'review' && openMustFixCount > 0"
              class="rounded-full bg-danger px-1.5 font-mono text-[length:var(--text-xs)] font-bold leading-4 text-danger-fg"
              data-testid="canvas-review-tab-count"
            >{{ openMustFixCount }}</span>
          </span>
        </template>
      </SegmentedControl>
    </template>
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
  </DetailSurface>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { CanvasExportTarget, CanvasState } from '@zhushanwen/extension-protocol'
import { DetailSurface, SegmentedControl } from '@taiji/ui'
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

// ── 键盘导航归 SegmentedControl 桌面档内建（F30 裁决对齐浮层 tab 契约：方向键循环 /
//    Home / End；焦点跟随激活位）——本面板零自建键盘处理；登记锚点经 optionAttrs 透传。

/** 登记锚点透传：id（canvas-detail-tab-<value>，tabpanel aria-labelledby 引用）+
    data-testid + aria-controls（canvas-detail-panel-<value>）。 */
function canvasOptionAttrs(option: { value: string }): Record<string, string | undefined> {
  return {
    id: `canvas-detail-tab-${option.value}`,
    'data-testid': `canvas-detail-tab-${option.value}`,
    'aria-controls': `canvas-detail-panel-${option.value}`,
  }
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
