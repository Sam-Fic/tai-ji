<template>
  <!--
    WorkflowVizCanvas —— 双层画布（branch-host-projection B12）：静态骨架层 + 运行实例层。
    数据源 = deriveRuntimeCanvas(runView, skeleton) 纯函数派生（本组件只做呈现，零第二套
    绑定/零状态判定）；静态卡 = 骨架调用点（title = 人类可读命名降级——实参短名/字面量值/
    结构化模板（{x} 形态）/「<helper> · 转发」/「调用点 #N」；零 *、零 L<行>:<列>；
    loopNest>0 带 ↻ 标注），实例 = 时间窗归属列 × callSite 坐标挂卡，跨阶段调用点
    在每个真实执行的列各一张卡且只挂本列实例，未归属实例独立分组（零伪造 rt-* 节点）。
    token 三级统计 = 卡内实例 / Cycle 泳道头 / 壳 header 整 Run（totalTokens）。
    骨架不可用（parsed:false，零否决权）→ 顶部横幅 + 纯运行态退化列（run 照常呈现）。
  -->
  <div class="flex min-h-0 flex-1 flex-col" data-testid="wfvz-canvas2">
    <!-- 整 Run token 三级统计的顶层档（单步见卡内实例、本轮见泳道头、整 Run 本行） -->
    <div
      class="flex shrink-0 items-center gap-2 border-b border-hairline px-3 py-1"
      data-testid="wfvz-canvas-token-header"
    >
      <Coins class="size-3 shrink-0 text-neutral-dim" aria-hidden="true" />
      <span class="text-[length:var(--text-3xs)] text-neutral-mid">{{ t('panel.workflowViz.tokensTotal') }}</span>
      <span
        class="font-mono text-[length:var(--text-3xs)] tabular-nums text-neutral-fg"
        data-testid="wfvz-canvas-tokens-total"
      >{{ canvas.totalTokens }}</span>
      <span class="ml-auto shrink-0 font-mono text-[length:var(--text-3xs)] tabular-nums text-neutral-dim" data-testid="wfvz-canvas-instance-count">
        {{ t('panel.workflowViz.instanceCount', { n: canvas.instanceCount }) }}
      </span>
    </div>
    <!-- 骨架不可用横幅（解析失败原因透出，仅展示不阻断；纯运行态列照常渲染） -->
    <div
      v-if="!canvas.skeletonParsed"
      class="flex shrink-0 items-center gap-2 border-b border-hairline bg-bg-input px-3 py-1.5"
      data-testid="wfvz-canvas-skeleton-unavailable"
    >
      <TriangleAlert class="size-3.5 shrink-0 text-warn" aria-hidden="true" />
      <span class="text-[length:var(--text-2xs)] text-neutral-mid">
        {{ t('panel.workflowViz.skeletonUnavailable') }}<template v-if="canvas.skeletonError">：{{ canvas.skeletonError }}</template>
      </span>
    </div>

    <!-- Cycle 泳道（横向滚动；单轮不显示轮次条标签的轮次序仍进 testid 供断言定位）。
         滚动内容包裹层 = 连线层的测量/坐标系（w-max 包住内容真实宽度，SVG inset 覆盖）；
         有跨 ≥2 列边时顶部预留虚节点行空间（demo R-S1 虚行在节点上方空带）。 -->
    <div class="min-h-0 flex-1 overflow-auto px-3 py-2">
      <div
        class="relative flex w-max min-w-full flex-col gap-3"
        :class="edgeDerivation.hasSkipLanes ? 'pt-7' : ''"
        data-testid="wfvz-canvas-content"
      >
        <!-- SVG 连线几何层（绝对定位覆盖层，先于泳道兄弟节点；pointer-events-none 不拦交互） -->
        <WorkflowVizEdges :canvas="canvas" />
        <section
          v-for="cycle in canvas.cycles"
          :key="cycle.index"
          :data-testid="`wfvz-cycle-${cycle.index}`"
          class="flex flex-col gap-1.5"
          :style="lanePadStyle(cycle.index)"
        >
          <!-- 轮次条（多轮才显示泳道标签——api.md：仅 1 轮不显示轮次条；token 供三级统计断言） -->
          <div
            v-if="canvas.cycles.length > 1"
            class="flex items-center gap-2 border-b border-hairline pb-1"
            data-testid="wfvz-cycle-lane-header"
          >
            <Repeat class="size-3 shrink-0 text-neutral-dim" aria-hidden="true" />
            <span class="text-[length:var(--text-2xs)] font-semibold text-neutral-mid">
              {{ t('panel.workflowViz.cycleLane', { n: cycle.index }) }}
            </span>
            <!-- 末轮收敛标注（画布边界裁决：最后一轮不画回边，泳道标签注明收敛退出） -->
            <span
              v-if="edgeDerivation.convergedCycleIndex === cycle.index"
              class="shrink-0 text-[length:var(--text-3xs)] text-neutral-faint"
              data-testid="wfvz-cycle-converged"
            >{{ convergedExitLabel }}</span>
            <span
              v-if="cycle.index < canvas.cycles.length"
              class="text-[length:var(--text-3xs)] text-neutral-faint"
              data-testid="wfvz-cycle-flow-arrow"
            >↺</span>
            <span
              class="ml-auto shrink-0 font-mono text-[length:var(--text-3xs)] tabular-nums text-neutral-dim"
              data-testid="wfvz-cycle-tokens"
            >{{ t('panel.workflowViz.tokensUnit', { n: cycle.tokens }) }}</span>
          </div>
          <!-- 列集（横向排列；零实例开跑前列 = 静态骨架待触发形态） -->
          <div class="flex items-stretch gap-2" data-testid="wfvz-cycle-columns">
            <div
              v-for="col in cycle.columns"
              :key="`${col.phase}-${col.occurrenceIndex}`"
              class="flex min-w-[168px] max-w-[240px] flex-1 flex-col gap-1.5 rounded-md border border-hairline bg-surface p-2"
              :data-testid="`wfvz-column-${col.phase}`"
              :data-occurrence-index="col.occurrenceIndex"
              :data-cycle="col.cycle"
            >
              <div class="flex items-center gap-1.5">
                <span
                  class="min-w-0 flex-1 truncate text-[length:var(--text-2xs)] font-semibold text-neutral-fg"
                  :title="col.phase"
                  data-testid="wfvz-column-phase"
                >{{ col.phase }}</span>
                <span
                  class="shrink-0 font-mono text-[length:var(--text-3xs)] tabular-nums text-neutral-dim"
                  data-testid="wfvz-column-tokens"
                >{{ col.tokens > 0 ? col.tokens : '' }}</span>
              </div>
              <!-- 静态卡（源码序 = 数组序；跨阶段卡已按真实执行插入） -->
              <div
                v-for="card in col.cards"
                :key="`${card.site.callSiteId}-${card.site.line}:${card.site.column}`"
                class="flex flex-col gap-1 rounded-sm border px-2 py-1.5"
                :class="card.pending ? 'border-dashed border-hairline' : 'border-hairline bg-bg-input'"
                :data-testid="`wfvz-card-${card.site.callSiteId}`"
                :data-call-site-id="card.site.callSiteId"
                :data-loop-nest="card.site.loopNest"
                :data-pending="card.pending ? 'true' : 'false'"
                :data-instance-count="card.instances.length"
              >
                <div class="flex items-center gap-1.5">
                  <span
                    class="min-w-0 flex-1 truncate font-mono text-[length:var(--text-2xs)] text-neutral-fg"
                    :title="card.title"
                    data-testid="wfvz-card-title"
                  >{{ card.title }}</span>
                  <Repeat
                    v-if="card.site.loopNest > 0"
                    class="size-3 shrink-0 text-neutral-dim"
                    aria-hidden="true"
                    data-testid="wfvz-card-loop-marker"
                  />
                </div>
                <!-- 并行扇出组头（同卡时间重叠 ≥2 实例：并发数 + 组 token） -->
                <div
                  v-for="(group, gi) in card.fanoutGroups"
                  :key="gi"
                  class="flex items-center gap-1.5 rounded-sm bg-accent-soft px-1.5 py-0.5"
                  :data-testid="`wfvz-fanout-group`"
                  :data-concurrency="group.concurrency"
                >
                  <Layers class="size-3 shrink-0 text-accent" aria-hidden="true" />
                  <span
                    class="font-mono text-[length:var(--text-3xs)] tabular-nums text-accent"
                    data-testid="wfvz-fanout-concurrency"
                  >{{ t('panel.workflowViz.fanoutConcurrency', { n: group.concurrency }) }}</span>
                  <span class="ml-auto shrink-0 font-mono text-[length:var(--text-3xs)] tabular-nums text-accent">
                    {{ group.totalTokens }}
                  </span>
                </div>
                <!-- 实例行（stepIndex 升序 = 列内执行序；点击开 AgentStreamDrawer） -->
                <Button
                  v-for="item in card.instances"
                  :key="item.stepIndex"
                  variant="ghost"
                  class="flex min-w-0 items-center gap-1.5 rounded-sm px-1 py-[3px] text-left hover:bg-surface-hover"
                  :data-testid="`wfvz-instance-${item.stepIndex}`"
                  :data-step-index="item.stepIndex"
                  :data-status="item.call.status"
                  :data-member-record-id="item.call.memberRecordId ?? ''"
                  @click="emit('openAgent', item.call)"
                >
                  <span class="size-1.5 shrink-0 rounded-full" :class="dotClass(item.call.status)" aria-hidden="true" />
                  <span class="min-w-0 flex-1 truncate font-mono text-[length:var(--text-2xs)] text-neutral-fg" :title="item.call.agent">
                    {{ item.call.agent }}
                  </span>
                  <span
                    v-if="instanceTokens(item) > 0"
                    class="shrink-0 font-mono text-[length:var(--text-3xs)] tabular-nums text-neutral-dim"
                    data-testid="wfvz-instance-tokens"
                  >{{ instanceTokens(item) }}</span>
                </Button>
                <!-- 待触发（零实例静态点：可读名 + ↻ 标注，中性虚线卡） -->
                <span
                  v-if="card.pending"
                  class="text-[length:var(--text-3xs)] text-neutral-faint"
                  data-testid="wfvz-card-pending-label"
                >{{ t('panel.workflowViz.callPointUntriggered') }}</span>
              </div>
              <!-- 纯运行态退化列零卡兜底（骨架不可用且无实例） -->
              <span
                v-if="col.cards.length === 0"
                class="text-[length:var(--text-3xs)] text-neutral-faint"
                data-testid="wfvz-column-empty"
              >—</span>
            </div>
          </div>
        </section>
        <!-- 未归属实例分组（显式分组，默认折叠；永不伪造节点）。
             位置规则（case 58）：占比 > 50% 横跨底行整行，否则右下角；
             虚线引导（case 41）由连线层绘制（画布左锚 → 分组框，不连任何节点）。 -->
        <details
          v-if="canvas.unattributed.length > 0"
          class="shrink-0 border-t border-hairline py-1.5"
          :class="unattributedSpanFull ? 'w-full px-3' : 'ml-auto w-fit max-w-[280px] px-2'"
          :data-span="unattributedSpanFull ? 'full' : 'corner'"
          data-testid="wfvz-canvas-unattributed"
        >
          <summary class="cursor-pointer text-[length:var(--text-2xs)] text-neutral-mid">
            {{ t('panel.workflowViz.unattributedGroupTitle', { n: canvas.unattributed.length }) }}
          </summary>
          <div class="flex flex-col gap-0.5 pt-1">
            <div
              v-for="item in canvas.unattributed"
              :key="item.stepIndex"
              class="flex items-center gap-2"
              data-testid="wfvz-unattributed-item"
              :data-step-index="item.stepIndex"
            >
              <span class="size-1.5 shrink-0 rounded-full" :class="dotClass(item.call.status)" aria-hidden="true" />
              <span class="min-w-0 truncate font-mono text-[length:var(--text-2xs)] text-neutral-fg">{{ item.call.agent }}</span>
              <span class="ml-auto shrink-0 font-mono text-[length:var(--text-3xs)] text-neutral-faint">
                {{ t('panel.workflowViz.unattributedReason') }}
              </span>
            </div>
          </div>
        </details>
        <!-- 开跑前骨架缺席：空列提示（declaredPhases 有列但零调用点） -->
        <p
          v-if="canvas.cycles.every((c) => c.columns.length === 0)"
          class="py-6 text-center text-[length:var(--text-2xs)] text-neutral-dim"
          data-testid="wfvz-canvas-empty"
        >{{ t('panel.workflowViz.canvasEmpty') }}</p>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { Button } from '@/components/ui/button'
import { useI18n } from 'vue-i18n'
import { Coins, Layers, Repeat, TriangleAlert } from '@lucide/vue'
import type { WorkflowAgentCall } from '@taiji/shared'
import { deriveRuntimeCanvas, type CanvasInstance, type CanvasRunView, type VizSkeleton } from './derive-runtime-canvas'
import { CONVERGED_EXIT_LABEL, UNATTRIBUTED_SPAN_THRESHOLD, deriveCanvasEdges } from './derive-canvas-edges'
import { laneReservedBottom } from './edge-geometry'
import WorkflowVizEdges from './WorkflowVizEdges.vue'

const props = defineProps<{
  /** 当前 run 派生视图（投影产物；画布消费 phases（每实例一行）/ agentCalls / usedTokens）。 */
  run: CanvasRunView
  /** 静态骨架（runtime readDag2 wire 附加字段经形状守卫窄化；undefined = 未就绪）。 */
  skeleton?: VizSkeleton | null
}>()

const emit = defineEmits<{
  /** 实例点击上抛（宿主接 AgentStreamDrawer.openAgent——subagent:<sid>:<memberRecordId> 键）。 */
  openAgent: [call: WorkflowAgentCall]
}>()

const { t } = useI18n()

const canvas = computed(() => deriveRuntimeCanvas(props.run, props.skeleton ?? undefined))

/** 连线拓扑派生（与连线层共享同一 RuntimeCanvas；回边垫高/收敛标注/未归属占比的宿主侧）。 */
const edgeDerivation = computed(() => deriveCanvasEdges(canvas.value))

/** 末轮泳道收敛标注文本（TS 层产出，与通道标注同一零 `*` 零 L:col 契约）。 */
const convergedExitLabel = CONVERGED_EXIT_LABEL

/** 泳道底部垫高（回边通道空间——连线层在垫高区内画通道，构造性不穿下一泳道内容）。 */
function lanePadStyle(cycleIndex: number): Record<string, string> {
  const pad = laneReservedBottom(edgeDerivation.value.backLanesByCycle[cycleIndex] ?? 0)
  return pad > 0 ? { paddingBottom: `${pad}px` } : {}
}

/** 未归属分组横跨底行（占比 > 50% → 整行；否则右下角——case 58）。 */
const unattributedSpanFull = computed(
  () => canvas.value.instanceCount > 0 && canvas.value.unattributed.length / canvas.value.instanceCount > UNATTRIBUTED_SPAN_THRESHOLD,
)

/** 单实例 token 合计（input+output；三级统计的「单步」级）。 */
function instanceTokens(item: CanvasInstance): number {
  return (item.call.inputTokens ?? 0) + (item.call.outputTokens ?? 0)
}

/** 实例状态 dot（tone 单源 = dag/tone.ts 的类组装；卡内实例行与图例同色语言）。 */
function dotClass(status: WorkflowAgentCall['status']): string {
  switch (status) {
    case 'running': return 'bg-accent'
    case 'done': return 'bg-success'
    case 'failed': return 'bg-danger'
    case 'cancelled': return 'bg-neutral-dim opacity-50'
    default: return 'bg-neutral-dim opacity-40'
  }
}
</script>
