<!--
  WorkflowNextOverlay —— workflow-next 浮层壳（B5 G5-4；B6 G6-2 才接线到面板/路由）。

  壳形态对齐 OverlayShell 先例（fixed 全屏遮罩 + 88%×92% 圆角面板 + --z-dialog 档 +
  两通道关闭），不直接复用 OverlayShell：该壳绑定旧 viz 的 wfvz-* testid、FindBar
  表面注册与 key-orchestrator 焦点陷阱（旧域装配面），新域壳先独立成件，B6 接线时
  按统一壳归属裁决再迁移。ESC 不在壳内监听（唯一属主 = 栈序编排器，§6.7 同纪律）。

  内容编排：列表（WorkflowNextRunList）⇄ 详情（WorkflowNextRunDetail，按 store
  openedRun 锚切换）；挂载/打开时补拉一次（幂等，帧失效驱动的常规重拉不在本组件）。
  测试挂载面：props 传 sessionId + open，断言经 data-testid（wf-next-*）。
-->
<template>
  <div
    v-if="open"
    class="fixed inset-0 z-[var(--z-dialog)] flex items-center justify-center bg-scrim"
    data-testid="wf-next-overlay"
    @click.self="emit('close')"
    @pointerdown.stop
  >
    <section
      class="relative flex h-[88%] w-[92%] flex-col overflow-hidden rounded-lg border border-hairline bg-surface shadow-3"
      role="dialog"
      aria-modal="true"
      :aria-label="t('panel.workflowNext.title')"
      data-testid="wf-next-overlay-panel"
      @click.stop
    >
      <PaneHead
        test-id="wf-next-overlay-header"
        as="header"
        :meta="t('panel.workflowNext.runCount', { n: runs.length })"
      >
        <span class="min-w-0 truncate text-[length:var(--text-sm)] font-semibold text-neutral-fg" data-testid="wf-next-overlay-title">
          {{ t('panel.workflowNext.title') }}
        </span>
        <template #actions>
          <Button
            variant="ghost"
            size="icon"
            class="size-[var(--ctl-h-sm)] shrink-0 rounded-sm text-neutral-dim hover:text-neutral-fg"
            :aria-label="t('panel.workflowNext.close')"
            data-testid="wf-next-overlay-close"
            @click="emit('close')"
          >
            <X class="size-3" stroke-width="1.8" aria-hidden="true" />
          </Button>
        </template>
      </PaneHead>

      <!-- body：列表 ⇄ 详情（openedRun 锚属于本 session 才进详情，跨 session 锚不串） -->
      <WorkflowNextRunDetail
        v-if="detailRunId !== null"
        :session-id="sessionId"
        :run-id="detailRunId"
        class="min-h-0 flex-1"
      />
      <WorkflowNextRunList v-else :session-id="sessionId" class="min-h-0 flex-1" />
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { X } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { PaneHead } from '@taiji/ui'
import WorkflowNextRunList from './WorkflowNextRunList.vue'
import WorkflowNextRunDetail from './WorkflowNextRunDetail.vue'
import { useWorkflowNextStore } from '@/stores/workflow-next'

const props = defineProps<{
  /** 浮层开合（v-if 全量挂卸——关闭态 DOM 零痕迹）。 */
  open: boolean
  /** 浮层归属 session（列表/详情的数据与操作目标）。 */
  sessionId: string
}>()

const emit = defineEmits<{
  /** 关闭动作统一出口（遮罩 / 按钮；ESC 归编排器）。 */
  close: []
}>()

const { t } = useI18n()
const store = useWorkflowNextStore()

const runs = computed(() => store.runsOf(props.sessionId).value)

/** 详情锚（仅当打开的 run 属于本 session 时生效——openedRun 是全局单锚，跨 session 不串）。 */
const detailRunId = computed(() => {
  const anchor = store.openedRun
  return anchor !== null && anchor.sessionId === props.sessionId ? anchor.runId : null
})

// 打开 / 切 session 补拉一次（幂等；分区已有数据时是失效收敛点，帧驱动的常规重拉不在本组件）
watch(
  () => [props.open, props.sessionId] as const,
  ([open, sid]) => {
    if (open && sid !== '') void store.refresh(sid)
  },
  { immediate: true },
)
</script>
