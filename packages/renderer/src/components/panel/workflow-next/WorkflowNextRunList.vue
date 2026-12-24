<!--
  WorkflowNextRunList —— workflow-next run 列表（B5 G5-4）。

  数据 = store.runsOf(sessionId)（workflowNextList 拉取 + workflowNext 帧失效重取）。
  展示排序（纯展示层顺序，不改写 store 整表）：进行中（status === 'running'）在前，组内
  按 createdAt 降序（新在前）；其余 run 在后，同样按 createdAt 降序。行字段全部来自视图：
  workflowName / status（StatusPill）/ elapsed / steps.length；行点击 → core overlay
  workspace 的 openRunTab（run 详情锚单一事实源 = workspace L2 run tab；本组件不持本地锚）。

  四态：loading（首拉在途）/ error（loadError 分区 +
  重试）/ empty（已加载且分区空）/ 行列表。重试是用户显式动作（无自动重试）。
-->
<template>
  <div class="flex min-h-0 flex-1 flex-col" data-testid="wf-next-list">
    <EmptyState
      v-if="loading && runs.length === 0"
      :icon="Loader2"
      :title="t('common.loading')"
      variant="page"
      kind="loading"
      icon-class="animate-spin text-neutral-dim"
      test-id="wf-next-list-loading"
    />
    <EmptyState
      v-else-if="loadError !== null && runs.length === 0"
      :icon="AlertCircle"
      :title="t('panel.workflowNext.listError')"
      :description="loadError"
      variant="page"
      kind="error"
      test-id="wf-next-list-error"
    >
      <Button variant="secondary" size="sm" data-testid="wf-next-list-retry" @click="reload">
        {{ t('panel.workflowNext.retry') }}
      </Button>
    </EmptyState>
    <EmptyState
      v-else-if="loaded && runs.length === 0"
      :icon="Workflow"
      :title="t('panel.workflowNext.listEmpty')"
      variant="page"
      test-id="wf-next-list-empty"
    />
    <div v-else class="flex flex-col border-t border-hairline" data-testid="wf-next-list-rows">
      <ListRow
        v-for="run in runs"
        :key="run.runId"
        :data-status="run.status"
        :data-testid="`wf-next-row-${run.runId}`"
        :on-click="() => open(run.runId)"
      >
        <span class="flex min-w-0 flex-1 flex-col gap-1">
          <span class="flex min-w-0 items-center gap-2 text-[length:var(--text-sm)] font-semibold text-neutral-fg">
            <StatusDot :tone="workflowNextStatusTone(run.status)" size="sm" />
            <span class="min-w-0 truncate">{{ run.workflowName }}</span>
          </span>
          <span class="block truncate font-mono text-[length:var(--text-xs)] text-neutral-mid">
            {{ run.runId }}
          </span>
        </span>
        <span class="flex flex-none items-center gap-[10px] font-mono text-[length:var(--text-xs)] text-neutral-mid">
          <span>{{ t('panel.workflowNext.stepsCount', { n: run.steps.length }) }}</span>
          <StatusPill
            variant="badge"
            :tone="workflowNextStatusTone(run.status)"
            dot
            :label="t(`panel.workflowNext.status.${run.status}`)"
            test-id="wf-next-row-status"
          />
          <span data-testid="wf-next-row-elapsed">{{ elapsedText(run.elapsed) }}</span>
        </span>
      </ListRow>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertCircle, Loader2, Workflow } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { EmptyState, StatusDot, StatusPill } from '@taiji/ui'
import ListRow from '@/components/panel/shared/ListRow.vue'
import { workflowNextStatusTone } from './workflow-next-status'
import { useWorkflowNextStore } from '@/stores/workflow-next'
import { openRunTab } from '@taiji/core/domain/overlay'
import { formatCompactDuration, MS_PER_SECOND } from '@/lib/duration-format'

const props = defineProps<{
  /** 列表归属 session（拉取 / 行点击 openRun 的目标）。 */
  sessionId: string
}>()

const { t } = useI18n()
const store = useWorkflowNextStore()

const runs = computed(() =>
  [...store.runsOf(props.sessionId).value].sort((a, b) => {
    const aRunning = a.status === 'running'
    const bRunning = b.status === 'running'
    if (aRunning !== bRunning) return aRunning ? -1 : 1
    return b.createdAt - a.createdAt
  }),
)
const loading = computed(() => store.isLoadingOf(props.sessionId).value)
const loadError = computed(() => store.loadErrorOf(props.sessionId).value)
const loaded = computed(() => store.isLoadedOf(props.sessionId).value)

/** 视图 elapsed（ms，runtime 投影派生字段）→ 紧凑时长文案（展示层换算，非数据派生）。 */
function elapsedText(elapsedMs: number): string {
  return formatCompactDuration(Math.floor(elapsedMs / MS_PER_SECOND), { hours: true })
}

function reload(): void {
  void store.refresh(props.sessionId)
}

function open(runId: string): void {
  // run 打开锚 = core overlay workspace 单一事实源（openRunTab 幂等：新建/激活 run tab）
  openRunTab(runId)
}
</script>
