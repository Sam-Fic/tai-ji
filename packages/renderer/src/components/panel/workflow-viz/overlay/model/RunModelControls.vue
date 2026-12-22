<!--
  RunModelControls —— run 级模型 / 思考双入口（overlay 实例页页头右簇内联，方案 C G10；
  旧「实例页第二行独占挂载位」已删，spec-v2 §4.7/§4.8，G7/G8/F10/F11）。

  props 契约：{ runId: string; sessionId: string }（实例页容器经 InstanceHeader 透传注入）。
  显示态派生与切换编排全部在 run-model-thinking（useRunModelThinking），本组件只做
  触发器/弹层呈现；28px 触发器（圆角 4px）/ 模型 12px 600 / 思考 11px / 模型名完整展示
  （无 truncate / max-w，composer 同硬规则）/ fit 实测溢出降级聚合按钮：

  - 模型触发器四态（spec §4.7）：正常 label + chevron / 「用户覆盖中」badge /
    switching（spinner + disabled，per-run 单飞锁）/ label 未就绪（placeholder，不打开
    空弹层）；终局 run（status==='done'）两触发器禁用 + title 注明（interrupted 非终局
    可切）。aria-haspopup/aria-expanded/aria-controls 由 reka PopoverTrigger 内建。
  - 模型弹层：ModelPickerPanel 全 props 复用（搜索 name/id、无候选/无结果两空态、
    providerId 分组、聚合路由组标题 + 路由徽标 + hitEndpoint 三态、默认标签双匹配、
    选中对勾双匹配、无选中底色）；280px 向下弹出；hoverSelect 显式 false——click 选择
    （run 级是跨成员聚合 RPC，hover 掠过会连发，spec §4.7 裁决）。
  - 思考触发器：brain 图标（--reasoning 色）+ 当前档位文案 + chevron，四态与模型同构；
    弹层档位集 = 当前模型 supportedLevels 归一（缺失/空默认五档、恒含 off、7 档全序），
    on/off 体系 high 显示「开」（getDisplayLabel），行尾对勾 + 脚注「对下一轮派发生效」
    （run 级不向在跑成员转发 thinkingLevel——不承诺即时生效，spec §4.8）。
  - 弹层互斥（打开一个即关另一个）、Esc 先关弹层 + 焦点回触发器（reka Popover 既有
    行为，Content 经 modal-surface 注册进 Esc 让位栈）、点外部关闭。
  - 回执到达才写显示态（useSubagentModel 回执消费；失败 toast 且显示保持旧值——无乐观
    回显，本组件与编排模块对显示态零写入）。
-->
<template>
  <div
    ref="rootRef"
    class="flex min-w-0 items-center gap-1"
    :data-fit="aggregated ? 'aggregated' : 'expanded'"
    data-testid="run-model-controls"
  >
    <!-- 展开态：模型触发器 + 思考触发器（两 Popover）；fit 实测溢出 → 降级聚合按钮（下方 v-else） -->
    <template v-if="!aggregated">
    <!-- 模型触发器 + 弹层（280px 向下弹出）；方案 C G10：28px / 圆角 4px（--radius-xs）/
         12px 600；模型名完整展示（无 truncate / max-w，composer 同硬规则），超长由 fit 实测降级 -->
    <Popover v-model:open="modelOpen">
      <PopoverTrigger as-child>
        <Button
          variant="ghost"
          class="h-[28px] shrink-0 gap-1 whitespace-nowrap rounded-[var(--radius-xs)] px-1.5 text-[length:var(--text-xs)] font-semibold text-neutral-mid hover:text-neutral-fg"
          :disabled="terminal || modelSwitching"
          :title="terminal ? t('panel.workflowViz.modelTerminalTitle') : t('panel.modelSelect.switchModel')"
          data-testid="model-trigger"
        >
          <!-- switching：spinner 替代标签（per-run 单飞锁，spec §4.7 态 3） -->
          <LoaderCircle v-if="modelSwitching" class="size-[12px] shrink-0 animate-spin" />
          <!-- 正常 label（归一 ref；完整展示不截断）；label 未就绪 → placeholder（态 4） -->
          <span v-else-if="modelDisplay.label !== undefined" class="whitespace-nowrap font-mono">
            {{ modelDisplay.label }}
          </span>
          <span v-else class="whitespace-nowrap text-neutral-dim">{{ t('panel.modelSelect.placeholder') }}</span>
          <!-- 「用户覆盖中」badge（覆盖意图已受理——态 2，不可省） -->
          <span
            v-if="modelDisplay.overridden"
            class="shrink-0 rounded-sm border border-[color-mix(in_oklch,var(--accent)_40%,transparent)] px-1 text-[length:var(--text-xs)] text-accent"
            data-testid="model-trigger-badge"
          >{{ t('panel.sideDrawer.subagentOverrideBadge') }}</span>
          <ChevronDown class="size-3 shrink-0 opacity-60" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="end"
        :side-offset="8"
        class="w-[280px] max-w-[calc(100vw-24px)] rounded-lg p-1"
        data-testid="model-popover"
      >
        <ModelPickerPanel
          :groups="pickerGroups"
          :model-value="selectedBare"
          :model-value-provider-id="selectedProviderId"
          :default-model="defaultModel"
          :has-candidates="hasAnyModel"
          :hover-select="false"
          @update:model-value="onPickModel"
        />
      </PopoverContent>
    </Popover>

    <!-- 思考触发器 + 弹层（brain 图标 + 档位文案 + chevron；四态与模型同构；12px 档，G2/F4 新增 chrome 最小 12px） -->
    <Popover v-model:open="thinkingOpen">
      <PopoverTrigger as-child>
        <Button
          variant="ghost"
          class="h-[28px] shrink-0 gap-1 whitespace-nowrap rounded-[var(--radius-xs)] px-1.5 text-[length:var(--text-xs)] text-neutral-mid hover:text-neutral-fg"
          :disabled="terminal || thinkingSwitching"
          :title="terminal ? t('panel.workflowViz.thinkingTerminalTitle') : t('panel.thinkingLevel.title')"
          data-testid="thinking-trigger"
        >
          <LoaderCircle v-if="thinkingSwitching" class="size-[12px] shrink-0 animate-spin" />
          <Brain v-else class="size-[12px] shrink-0 text-[color:var(--reasoning)]" />
          <!-- 当前档位文案（回执态驱动；无事实 → placeholder） -->
          <span>{{ thinkingLabel }}</span>
          <ChevronDown class="size-3 shrink-0 opacity-60" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="end"
        :side-offset="8"
        class="min-w-[120px] rounded-lg p-1"
        data-testid="thinking-popover"
      >
        <!-- head（demo .pop-head：mono 小写字距标） -->
        <div class="px-2 pb-[4px] pt-[6px] font-mono text-[length:var(--text-xs)] uppercase tracking-[0.08em] text-neutral-dim">
          <span>{{ t('panel.thinkingLevel.title') }}</span>
        </div>
        <!-- 可用档位列表（supportedLevels 归一；只渲染可用档，不灰显不可用档） -->
        <Button
          v-for="opt in thinking.options"
          :key="opt.level"
          variant="ghost"
          class="flex min-h-[28px] w-full items-center gap-2 rounded-sm px-2 py-[4px] font-normal text-[length:var(--text-xs)] text-neutral-mid hover:bg-surface-hover hover:text-neutral-fg"
          @click="onPickThinking(opt)"
        >
          <span class="flex-1 text-left">{{ getDisplayLabel(opt.level, levelMap, t) }}</span>
          <!-- 选中指示 = 行尾对勾显隐（demo R3：无选中底色） -->
          <Check
            class="size-[13px] shrink-0 transition-opacity"
            :stroke-width="2.2"
            :class="thinking.key === opt.level ? 'opacity-100' : 'opacity-0'"
          />
        </Button>
        <!-- 生效时机脚注（spec §4.8 必须写明，禁止误导）：run 级只进 override，不向在跑成员转发 -->
        <div
          class="px-2 pb-1 pt-[4px] text-[length:var(--text-xs)] text-neutral-dim"
          data-testid="thinking-next-dispatch-note"
        >{{ t('panel.workflowViz.thinkingNextDispatchNote') }}</div>
      </PopoverContent>
    </Popover>
    </template>

    <!-- 降级聚合态（fit 实测溢出）：单图标 28px 钮，弹层 = 模型面板 + 思考档位行（与展开态同数据源） -->
    <Popover v-else v-model:open="aggregateOpen">
      <PopoverTrigger as-child>
        <Button
          variant="ghost"
          class="h-[28px] shrink-0 rounded-[var(--radius-xs)] p-0 text-neutral-mid hover:text-neutral-fg"
          :disabled="terminal || modelSwitching || thinkingSwitching"
          :title="t('panel.modelSelect.modelThinkingAggregateTitle')"
          data-testid="model-thinking-aggregate"
        >
          <LoaderCircle v-if="modelSwitching || thinkingSwitching" class="size-[12px] shrink-0 animate-spin" />
          <Boxes v-else class="size-[14px] shrink-0" :stroke-width="1.6" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="end"
        :side-offset="8"
        class="w-[280px] max-w-[calc(100vw-24px)] rounded-lg p-1"
        data-testid="model-popover"
      >
        <ModelPickerPanel
          :groups="pickerGroups"
          :model-value="selectedBare"
          :model-value-provider-id="selectedProviderId"
          :default-model="defaultModel"
          :has-candidates="hasAnyModel"
          :hover-select="false"
          @update:model-value="onPickModelAggregate"
        />
        <span class="block h-px bg-border-strong" aria-hidden="true" />
        <div class="py-1">
          <Button
            v-for="opt in thinking.options"
            :key="opt.level"
            variant="ghost"
            class="flex min-h-[28px] w-full items-center gap-2 rounded-sm px-2 py-[4px] font-normal text-[length:var(--text-xs)] text-neutral-mid hover:bg-surface-hover hover:text-neutral-fg"
            @click="onPickThinkingAggregate(opt)"
          >
            <span class="flex-1 text-left">{{ getDisplayLabel(opt.level, levelMap, t) }}</span>
            <Check
              class="size-[13px] shrink-0 transition-opacity"
              :stroke-width="2.2"
              :class="thinking.key === opt.level ? 'opacity-100' : 'opacity-0'"
            />
          </Button>
        </div>
        <div
          class="px-2 pb-1 pt-[4px] text-[length:var(--text-xs)] text-neutral-dim"
        >{{ t('panel.workflowViz.thinkingNextDispatchNote') }}</div>
      </PopoverContent>
    </Popover>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Boxes, Brain, Check, ChevronDown, LoaderCircle } from '@lucide/vue'
import { splitCompositeModelId, type ProviderId } from '@taiji/shared'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import ModelPickerPanel from '@/components/panel/ModelPickerPanel.vue'
import { getDisplayLabel, type ThinkingLevelOption } from '@/components/panel/thinking-levels'
import { useRunModelThinking } from './run-model-thinking'

const props = defineProps<{
  /** 归属 run（单飞锁 / 聚合 RPC / 显示态键域锚）。 */
  runId: string
  /** 归属 session（workflowStore 分区读锚）。 */
  sessionId: string
}>()

const { t } = useI18n()
const {
  modelDisplay,
  thinking,
  levelMap,
  modelSwitching,
  thinkingSwitching,
  terminal,
  modelOpen,
  thinkingOpen,
  hasAnyModel,
  pickerGroups,
  defaultModel,
  selectModel,
  selectThinking,
} = useRunModelThinking({ runId: () => props.runId, sessionId: () => props.sessionId })

/** 弹层选中态（复合串拆段——panel 行匹配 = 裸 id + 组 providerId 双匹配）。 */
const selectedBare = computed(() =>
  modelDisplay.value.label === undefined ? '' : splitCompositeModelId(modelDisplay.value.label).modelId,
)
const selectedProviderId = computed(() =>
  modelDisplay.value.label === undefined ? undefined : splitCompositeModelId(modelDisplay.value.label).providerId,
)

/** 思考触发器档位文案（on/off 体系 high 显示「开」；无事实 → placeholder——UI 跟随事实）。 */
const thinkingLabel = computed(() => {
  const key = thinking.value.key
  return key === undefined ? t('panel.thinkingLevel.placeholder') : getDisplayLabel(key, levelMap.value, t)
})

// ── fit 实测降级（方案 C G10，composer 同规则）：展开态内容溢出容器 → 聚合按钮；
//    容器宽于降级时需求宽 → 回扩展开态（迟滞防抖：只比较实测宽度，不依赖时间窗）。

const rootRef = ref<HTMLElement | null>(null)
const aggregated = ref(false)
const aggregateOpen = ref(false)
/** 降级时的内容需求宽（scrollWidth 快照）：回扩判据 = 容器宽于它。 */
let degradedDemand = 0
let resizeObserver: ResizeObserver | null = null
let measureScheduled = false

function measureFit(): void {
  measureScheduled = false
  const root = rootRef.value
  if (root === null) return
  if (!aggregated.value) {
    // 横向溢出（内容需求 > 可用宽）→ 降级；1px 容差
    if (root.scrollWidth > root.clientWidth + 1) {
      degradedDemand = root.scrollWidth
      aggregated.value = true
    }
  } else if (degradedDemand > 0 && root.clientWidth > degradedDemand + 1) {
    aggregated.value = false
  }
}

function scheduleMeasure(): void {
  if (measureScheduled) return
  measureScheduled = true
  void nextTick(measureFit)
}

onMounted(() => {
  if (typeof ResizeObserver !== 'function') return
  resizeObserver = new ResizeObserver(() => scheduleMeasure())
  if (rootRef.value !== null) resizeObserver.observe(rootRef.value)
  scheduleMeasure()
})
onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  resizeObserver = null
})

// 模型/思考文案变化（含 placeholder ↔ label 切换）改变内容需求宽 → 重测
watch([() => modelDisplay.value.label, thinkingLabel, () => modelDisplay.value.overridden], () => scheduleMeasure())

/** panel 选中回调（click 选择）：同当前模型仅关弹层，其余交编排（关弹层 + 单飞锁 + RPC）。 */
function onPickModel(payload: { id: string; providerId?: ProviderId }): void {
  void selectModel(payload)
}

/** 档位行回调（click 选择）：同档仅关弹层，其余交编排（关弹层 + 单飞锁 + 携 thinkingLevel RPC）。 */
function onPickThinking(opt: ThinkingLevelOption): void {
  void selectThinking(opt)
}

/** 聚合态选择回调：选择编排同上 + 关聚合弹层（selectModel/selectThinking 只关展开态两弹层）。 */
function onPickModelAggregate(payload: { id: string; providerId?: ProviderId }): void {
  void selectModel(payload)
  aggregateOpen.value = false
}

function onPickThinkingAggregate(opt: ThinkingLevelOption): void {
  void selectThinking(opt)
  aggregateOpen.value = false
}
</script>
