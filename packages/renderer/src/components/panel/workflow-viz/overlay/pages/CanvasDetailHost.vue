<!--
  CanvasDetailHost —— 画布详情宿主（overlay 重构 L1=canvas 详情 tab 的内容，design G10/F15）。

  CanvasPane 直接异步挂载（defineAsyncComponent 与壳主 chunk 解耦——问题解决画布
  §3.1(3) 既有形态）：:key="canvasId" 重挂不保活（KeepAlive 退役——切 tab 重挂重置
  视口/选中/详情子 tab，构造性取代保活；多实例 useCanvasSync/streamScope 订阅并存的
  泄漏面随之消除）。props（canvasId/sessionId）取 workspace 激活画布 tab（壳透传），
  不读 core current 载荷。画布完整交互（三 tab / 9 类 op / 审查 / 导出 / 收敛 runtime
  判定）全部在 CanvasPane 内部承载——本组件零逻辑，纯挂载位（不重画不删内部，
  canvas_not_found 错误 + 重试由 CanvasPane 自身错误路径承担）。无新建/删除入口。
-->
<template>
  <div class="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="canvas-detail">
    <CanvasPane
      v-if="canvasId !== ''"
      :key="canvasId"
      :canvas-id="canvasId"
      :session-id="sessionId"
    />
  </div>
</template>

<script setup lang="ts">
import { defineAsyncComponent } from 'vue'
// CanvasPane 异步导入（画布主体与 workflow 壳主 chunk 解耦；经具名 re-export 中间模块
// ——loader 返回值收敛为纯组件对象，内部组件族零改动——禁改清单保护，本宿主纯透传 props）
const CanvasPane = defineAsyncComponent(() =>
  import('./canvas-pane-async').then((m) => m.CanvasPane),
)

defineProps<{
  /** 激活画布 tab 的 canvasId（workspace 派生——壳透传；空串不挂载防御）。 */
  canvasId: string
  /** workspace 归属会话（CanvasPane 按归属会话分区取数——D4 会话隔离）。 */
  sessionId: string
}>()
</script>
