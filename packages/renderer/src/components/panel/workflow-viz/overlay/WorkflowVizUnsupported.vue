<!--
  WorkflowVizUnsupported —— DAG unsupported 态的方言 findings 摘要列表（阶段 3 V3-5）。

  只承载「脚本不满足封闭方言」的显式失败展示：ruleId + 行号 + 归因逐条列表，
  error/warning 分档着色（error 失败红 / warning 提醒黄）。纯展示组件——数据
  （WorkflowDagFinding[]，readDag unsupported 臂随行摘要）由宿主 WorkflowVizOverlay
  透传；挂载判据（code === 'unsupported'）归宿主，本组件不重复判定。独立成组件的
  变化原因：findings 列表是方言 lint 演化的展示面（规则增删随 dialect 规则表走），
  与壳的 tab/画布/降级列表职责不同层。
-->
<template>
  <div class="flex flex-col gap-1" data-testid="wfvz-overlay-unsupported">
    <p class="text-[length:var(--text-3xs)] font-semibold text-neutral-dim">{{ t('panel.workflowViz.unsupportedFindingsTitle') }}</p>
    <div
      v-for="(finding, i) in findings ?? []"
      :key="`${finding.ruleId}-${finding.line}-${i}`"
      class="flex items-start gap-2 rounded-sm px-1 py-[3px]"
      :data-severity="finding.severity"
      data-testid="wfvz-overlay-unsupported-finding"
    >
      <span
        class="shrink-0 font-mono text-[length:var(--text-3xs)] font-semibold"
        :class="finding.severity === 'error' ? 'text-danger' : 'text-warn'"
      >{{ finding.ruleId }}</span>
      <span class="shrink-0 font-mono text-[length:var(--text-3xs)] text-neutral-dim">L{{ finding.line }}</span>
      <span class="min-w-0 text-[length:var(--text-3xs)] text-neutral-mid">{{ finding.message }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import type { WorkflowDagFinding } from '@taiji/shared'

defineProps<{
  /** 方言 findings 摘要（readDag unsupported 臂随行；缺省/空 = 列表零渲染，容器仍在场）。 */
  findings?: WorkflowDagFinding[]
}>()

const { t } = useI18n()
</script>
