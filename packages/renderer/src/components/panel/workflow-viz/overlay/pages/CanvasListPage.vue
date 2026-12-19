<!--
  CanvasListPage —— 画布列表页（overlay 重构 L1=canvas 固定列表 tab 的内容，design G10/F14）。

  数据（design G10 契约）：canvasStore per-session list（canvas.list：canvasId /
  name / statement / converged / openMustFix / reviewStatus），overlay 自建
  useCanvasSync(sidRef)（首拉 + canvas.updated 广播失效重拉——与托盘同一管线，不新建
  通道）。阶段标签经 canvasPhaseOfEntry（phaseOfFacts 单源派生：仅 in-progress 算
  审查中），文案与托盘同源 panel.canvas.*；「待修复 N」= openMustFix > 0 时展示。
  排序 = 接口返回序（无 updatedAt 字段，不额外排序——显式不做）。

  三态（store listLoaded/listLoading/listError 标志，任务 C 已落 store）：首拉
  loading / listError 重试 / listLoaded 后空态。行点击 openCanvasTab(canvasId,
  sessionId)（控制器两参幂等入口——已开 tab 激活，未开新建）。无新建/删除入口
  （新建沿用 composer 托盘表单，零画布会话由 agent canvas_enter 创建——显式不做）。
-->
<template>
  <!-- 方案 C G7/G8/G12：ListPageScaffold + 四态 StateBlock page 档 + ListRow 56px
       （阶段标签与画布详情头共用 StatusBadge 同源映射；死类名/魔数/裸文字空态退役） -->
  <ListPageScaffold :title="t('panel.workflowViz.canvasListTitle')" :desc="t('panel.workflowViz.canvasListDesc')" test-id="canvas-list" title-test-id="canvas-list-title">
    <!-- 三态 + 空态（互斥分形；首失败 = error 而非 empty——listLoaded 判据） -->
    <EmptyState
      v-if="listLoading && !listLoaded"
      :icon="Loader2"
      :title="t('common.loading')"
      variant="page"
      kind="loading"
      icon-class="animate-spin text-neutral-dim"
      test-id="canvas-list-loading"
    />
    <EmptyState
      v-else-if="listError !== null && !listLoaded"
      :icon="AlertCircle"
      :title="t('panel.workflowViz.canvasListLoadFailed')"
      :description="listError"
      variant="page"
      kind="error"
      test-id="canvas-list-error"
    >
      <Button variant="secondary" size="sm" data-testid="canvas-list-retry" @click="store.listCanvases">
        {{ t('panel.workflowViz.retry') }}
      </Button>
    </EmptyState>
    <EmptyState
      v-else-if="list.length === 0"
      :icon="CircleDashed"
      :title="t('panel.workflowViz.canvasListEmpty')"
      variant="page"
      test-id="canvas-list-empty"
    />
    <div v-else class="mt-[20px] flex flex-col border-t border-hairline" data-testid="canvas-list-rows">
      <ListRow
        v-for="entry in list"
        :key="entry.canvasId"
        :data-testid="`canvas-list-row-${entry.canvasId}`"
        :on-click="() => open(entry)"
      >
        <span class="flex min-w-0 flex-1 flex-col gap-1">
          <span class="min-w-0 truncate text-[length:var(--text-sm)] font-semibold text-neutral-fg">{{ entry.name !== '' ? entry.name : entry.canvasId }}</span>
          <span v-if="entry.statement" class="block truncate text-[length:var(--text-xs)] text-neutral-mid" :title="entry.statement">{{ entry.statement }}</span>
        </span>
        <span class="flex flex-none items-center gap-[10px] font-mono text-[length:var(--text-xs)] text-neutral-mid">
          <StatusPill
            v-if="entry.openMustFix > 0"
            variant="tag"
            tone="neutral"
            :label="t('panel.workflowViz.canvasMustFixTag', { n: entry.openMustFix })"
            test-id="canvas-list-row-mustfix"
          />
          <StatusPill
            variant="badge"
            :tone="phaseTagTone(entry)"
            :label="phaseLabel(entry)"
            test-id="canvas-list-row-phase"
          />
        </span>
      </ListRow>
    </div>
  </ListPageScaffold>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertCircle, CircleDashed, Loader2 } from '@lucide/vue'
import { EmptyState, StatusPill } from '@taiji/ui'
import ListPageScaffold from '@/components/panel/shared/ListPageScaffold.vue'
import ListRow from '@/components/panel/shared/ListRow.vue'
import { canvasPhaseTone } from '@/lib/status-tone'
import { openCanvasTab } from '../workflow-viz-overlay'
import { useCanvasSync } from '@/composables/use-canvas-sync'
import { canvasPhaseOfEntry } from '@/components/canvas/canvas-display'
import type { CanvasListEntry } from '@zhushanwen/extension-protocol'

const props = defineProps<{
  /** workspace 归属会话（useCanvasSync 分区键——首拉与广播重拉均锚定该会话）。 */
  sessionId: string
}>()

const { t } = useI18n()

// overlay 自建 useCanvasSync（design G10/E22：首拉 + canvas.updated 失效重拉——
// sidRef 随 props 响应式，切会话由内部 watch 重拉；挂载即首拉一次）
const sidRef = computed(() => props.sessionId)
const store = useCanvasSync(sidRef)
const list = computed(() => store.list.value)
const listLoading = computed(() => store.listLoading.value)
const listLoaded = computed(() => store.listLoaded.value)
const listError = computed(() => store.listError.value)

// 阶段标签（panel.canvas.* 同源文案；托盘与 overlay 单源派生——不另写判定）
function phaseLabel(entry: CanvasListEntry): string {
  const phase = canvasPhaseOfEntry(entry)
  if (phase === 'converged') return t('panel.canvas.phaseConverged')
  if (phase === 'reviewing') return t('panel.canvas.phaseReviewing')
  return t('panel.canvas.phaseGrowing')
}

/** 阶段徽标 tone（StatusBadge 档；映射单源 lib/status-tone——与画布详情头同源）。 */
function phaseTagTone(entry: CanvasListEntry) {
  return canvasPhaseTone(canvasPhaseOfEntry(entry))
}

/** 行点击打开（P-04-1）：透传画布名作 tab 标题（spec §4.1 tab 标题 = 画布名；
 *  空名兜底 canvasId——与行展示逻辑同一规则） */
function open(entry: CanvasListEntry): void {
  openCanvasTab(entry.canvasId, props.sessionId, entry.name !== '' ? entry.name : entry.canvasId)
}
</script>
