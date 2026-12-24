<!--
  WorkflowSetModelPopoverHost —— 全窗唯一挂载点（AppShell 根挂一份，split mode 不重复挂载）。

  开关与目标 session/run 来自 Pinia 单例 useWorkflowSetModelStore；key 含 openSeq 保证
  同一 run 重开或切换 run 都重建卡片（草稿、菜单、错误态全部从当前生效视图重新初始化）。
  卡片内部自行 Teleport 到 body，关闭态 DOM 零痕迹。
-->
<template>
  <WorkflowSetModelPopover
    v-if="store.isOpen && targetSessionId !== '' && targetRunId !== ''"
    :key="`${targetSessionId}:${targetRunId}:${store.openSeq}`"
    :session-id="targetSessionId"
    :run-id="targetRunId"
    @close="store.close()"
  />
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useWorkflowSetModelStore } from '@/stores/workflow-set-model'
import WorkflowSetModelPopover from './WorkflowSetModelPopover.vue'

const store = useWorkflowSetModelStore()
const targetSessionId = computed(() => store.sessionId ?? '')
const targetRunId = computed(() => store.runId ?? '')
</script>
