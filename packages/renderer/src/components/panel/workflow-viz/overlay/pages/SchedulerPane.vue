<!--
  SchedulerPane —— 定时任务面板（overlay 重构 L1=scheduler 单一视图，design G9/F12）。

  ViewHost 承载 scheduler-manager 插件推树（同一份数据、同一渲染原语、同一动作命令
  ——与 composer 快捷面板 SchedulerQuickCard 同源，不新建 renderer 数据通道 / 不重写
  列表）。viewId 单源 = extension-protocol SCHEDULER_MODAL_VIEW_ID；scope 归属
  workspace.sessionId（写命令经 ActionExecutor ctx.viewSessionId 只对该插件命令注入
  args.sessionId——useExtensionHostBridge 已收窄，其它插件命令 args 逐字节不变）。

  挂载即显式 refreshView（ViewHost expose 的补拉入口；empty="placeholder" 提供空态
  占位——切走再切回 L1 时本组件随内容 v-if 重挂，自举补拉 + 显式 refreshView 双通道
  收敛）。无详情 tab、无周期轮询（事件驱动：插件 onDidActivateSession 仅读失败时重拉）。

  尺度适配（design E30/F4）：不改 ViewHost/ListTree/Actionbar/StatsLine 原语默认字号
  ——本组件局部 scoped :deep 覆盖（ListTree 主 13px / 副文本与状态胶囊 12px；StatsLine
  已 13px 不覆盖；Actionbar 的 Button 基类 text-sm(14px) 覆盖为 13px），仅作用于本
  overlay 容器，其它 11 个 ViewHost 挂载位不受影响。页面 chrome 标题 15/13px token。
-->
<template>
  <div class="ov-scheduler flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pb-7 pt-5" data-testid="scheduler-pane">
    <span class="text-[length:var(--text-md)] font-semibold text-neutral-fg" data-testid="scheduler-pane-title">{{ t('panel.workflowViz.schedulerListTitle') }}</span>
    <span class="mt-1 block text-[length:var(--text-sm)] text-neutral-mid">{{ t('panel.workflowViz.schedulerListDesc') }}</span>
    <div class="ov-scheduler-body mt-[18px] flex min-h-0 flex-1 flex-col">
      <!-- empty="placeholder"（design G9：树未到 = 占位提示而非 hidden 零 DOM——
           列表视图需要可感知的空态） -->
      <ViewHost
        ref="viewHostRef"
        :view-id="SCHEDULER_MODAL_VIEW_ID"
        :scope="{ kind: 'session', sessionId }"
        empty="placeholder"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ViewHost } from '@taiji/ui/extension-host'
import { SCHEDULER_MODAL_VIEW_ID } from '@zhushanwen/extension-protocol'

const props = defineProps<{
  /** workspace 归属会话（ViewHost scope 分区键 + 写命令归属锚）。 */
  sessionId: string
}>()

const { t } = useI18n()

// 壳层显式补拉（ViewHost expose refreshView——overlay 重构新增入口）：挂载即补拉一次；
// 会话变化（跨会话重建 workspace）再补拉一次（ViewHost scope prop 随 props 更新，
// 分区键换新分区——旧分区自举补拉不会自动触发，显式通道兜住）。
const viewHostRef = ref<InstanceType<typeof ViewHost> | null>(null)

function refresh(): void {
  viewHostRef.value?.refreshView()
}

onMounted(refresh)
watch(() => props.sessionId, refresh)
</script>

<style scoped>
/* 局部作用域字号覆盖（design E30：仅 overlay scheduler 容器——ViewHost 原语与其它
   挂载位默认不变）。主 13px（ListTree 根 12px→13px）；次 12px（ListTree 副文本 11px
   与状态胶囊/序号 10px→12px）；Actionbar 的 Button 基类 text-sm(14px)→13px。
   StatsLine 原语已 13px（--text-sm），不覆盖。 */
.ov-scheduler-body :deep(.list-tree) {
  font-size: var(--text-sm);
}
.ov-scheduler-body :deep(.list-tree [data-testid='list-tree-sub-label']),
.ov-scheduler-body :deep(.list-tree .list-tree__status),
.ov-scheduler-body :deep(.list-tree .tabular-nums) {
  font-size: var(--text-xs);
}
.ov-scheduler-body :deep(.action-bar button) {
  font-size: var(--text-sm);
}
</style>
