<!--
  WorkflowVizOverlayHost —— overlay 容器装配（overlay 重构：workspace 口径，新壳接线版）。

  结构：Guard（D10 装载失败回落边界）包新壳（WorkflowVizOverlay）＋ browser 浮层 ＋
  plugin 独立浮层内容位。本组件是壳的挂载方与派生输入单点：

  - 数据源（api.md「消费者替代落点」节契约）：开合/当前内容读 core/domain/overlay
    （SSOT）。新壳 props 精简为 { open, sessionId }——L1/L2 tab、激活 run、激活画布
    由壳内部读 workspace 单一权威；本宿主只透传开合（isOpen && current.kind==='workspace'
    单一判据）与归属会话。browser 由 BrowserOverlay 承载、plugin 载体由独立浮层内容位
    承载（三壳互斥）。
  - 旧实例页 / 事件流 / 模型思考入口已随 workflow 域重做删除（B6 G6-2b）：workflow L1 段改由
    workflow-next pane（WorkflowNextRunList / WorkflowNextRunDetail / ActionBar）承载，
    视图数据来自 workflow-next store（workflowNextList 投影），run 开合锚 = workspace L2 run tab。
  - D10 回落动作序列：Guard emit fallback → 关 overlay（core 同步清空 workspace，清
    瞬态）。重开 overlay（入口每次点击）即重试（Guard :key 重挂复位 failed）。
-->
<template>
  <WorkflowVizOverlayGuard :key="guardEpoch" @fallback="onFallback">
    <WorkflowVizOverlay
      :open="isOverlayShellOpen"
      :session-id="workspaceSessionId"
      @close="closeWorkflowVizOverlay"
    />
  </WorkflowVizOverlayGuard>
  <!-- 浮层浏览器内容（display-containers §7.4）：单例换内容——当前内容是 browser 时由
       BrowserOverlay 的 OverlayShell 承载（workspace 壳同期门控只在 workspace 内容时开，
       壳互斥不叠显）。Guard 只包 workspace 内容（回落语义归属 workspace 壳），browser
       内容不进回落链。 -->
  <BrowserOverlay />
  <!-- 插件内容浮层（容器扩展点统一 §6.8 插件载体）：独立浮层内容显示（不进 workspace
       壳——那是「同一会话三种视角」，与插件内容类型不同维度）。壳复用 OverlayShell
       （两通道关闭/焦点陷阱）；与 workspace 壳互斥（内容 kind 互斥，单焦点陷阱槽不冲突）。 -->
  <OverlayShell
    :open="isPluginOverlayOpen"
    :label="t('panel.workflowViz.overlayPluginTitle')"
    :close-label="t('panel.workflowViz.overlayClose')"
    @close="closeWorkflowVizOverlay"
  >
    <div
      class="flex min-h-0 flex-1 flex-col overflow-y-auto p-4"
      data-testid="wfvz-overlay-plugin-pane"
    >
      <ViewHost
        v-if="pluginContent !== null"
        :view-id="pluginContent.contentId"
        :scope="{ kind: 'session', sessionId: pluginContent.sessionId }"
        empty="hidden"
      />
    </div>
  </OverlayShell>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import WorkflowVizOverlay from './WorkflowVizOverlay.vue'
import WorkflowVizOverlayGuard from './WorkflowVizOverlayGuard.vue'
import OverlayShell from './OverlayShell.vue'
import { ViewHost } from '@taiji/ui/extension-host'
import BrowserOverlay from '@/components/panel/BrowserOverlay.vue'
import { useOverlayControl } from '@taiji/core/domain/overlay'
import { closeWorkflowVizOverlay } from './workflow-viz-overlay'
import { useArtifactSync } from '@/composables/use-artifact-sync'
import { usePanelStore } from '@/stores/panel'

// overlay 开合态读 core SSOT；workspace 归属会话经 useOverlayControl.current 的
// workspace 载荷读（payload.sessionId 与 getWorkspaceState().sessionId 同源——core
// openOverlayWorkspace 先写 workspace 再开层，两读恒一致；本宿主零本地状态）。
const { isOpen: overlayOpen, current: overlayContent } = useOverlayControl()

const { t } = useI18n()

/** 壳开合：当前内容是 workspace（三类视角的单一判据；browser/plugin 各归专属壳/位）。 */
const isOverlayShellOpen = computed(() => {
  const cur = overlayContent.value
  return overlayOpen.value && cur !== null && (cur.kind === 'workspace' || cur.kind === 'artifact')
})

/** workspace 归属会话（新壳 sessionId prop；壳未开 = 空串——清空态零消费）。 */
const workspaceSessionId = computed(() => {
  const cur = overlayContent.value
  if (!isOverlayShellOpen.value || cur === null) return ''
  if (cur.kind === 'workspace') return cur.payload.sessionId
  if (cur.kind === 'artifact') return cur.payload.sessionId
  return ''
})

// artifact 广播订阅 / 自动唤起（前台会话归属；Host 常驻挂载）
const focusedSessionId = computed(() => {
  try {
    return usePanelStore().focusedSessionId
  } catch {
    return null
  }
})
useArtifactSync(focusedSessionId)

/** 当前插件内容载荷（§6.8 载体：contentId + 归属 sessionId——宿主注入，级联判据锚）。 */
const pluginContent = computed(() => {
  const cur = overlayContent.value
  return cur !== null && cur.kind === 'plugin' ? cur.payload : null
})

/** 插件内容浮层开合（独立浮层内容位，§6.8）。 */
const isPluginOverlayOpen = computed(() => overlayOpen.value && pluginContent.value !== null)

/** Guard 重挂代际（fallback 后递增；下次 open 重挂全新 Guard 实例复位 failed——D10 每次点击均重试）。 */
const guardEpoch = ref(0)

// workspace 壳开时递增（immediate 首挂同样建立递增基线，保证 :key 稳定存在）。门控用
// isOverlayShellOpen（workspace kind 判定）而非裸 overlayOpen：browser/plugin 浮层开合
// 不重挂 workspace 壳的 Guard（kind 互斥，回落语义归属本壳）。
watch(isOverlayShellOpen, (open) => {
  if (open) guardEpoch.value++
}, { immediate: true })

/** D10 回落动作序列：关 overlay（core 同步清空 workspace，清瞬态）；重开即重试（Guard 重挂复位）。 */
function onFallback(): void {
  closeWorkflowVizOverlay()
}
</script>
