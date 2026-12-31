<!--
  WorkflowDagNodeCard —— DAG 画布的单节点卡片内容（SVG 子组件，调用点主体卡 + 实例小卡）。
  自 24aa44a52~1 WorkflowVizDagNode.vue 恢复并适配 workflow-next 步实例：

  主体框恒高 DAG_NODE_H 承载中性状态点 + 调用点显示名标题（模板名剥 `${…}` 段拼接，
  runtime 派生节点标题 = label）+ 元信息行（kind · n 实例[ · k 失败] · L<行号>）。
  实例小卡画在主体框之外下方（独立 rect 边框卡：≥1 实例每实例一张，done/failed 染边
  + 状态点 + 实例名 + 耗时/重派角标；0 实例一张虚线占位卡「未触发 · 0 实例」）。
  节点内容纪律：effect 卡与实例小卡不显示模型名；未结算不显示时长；已完成 <1s 显示
  `<1s`；attempt > 1 角标保留在实例小卡。

  实例小卡可点击（data-wf-dag-instance 承载点击路由——画布层事件委托上抛 select），
  本组件只挂 cursor-pointer 不自行监听。卡片中性化：实例失败只染实例小卡，主体恒中性。
-->
<template>
  <g
    :class="['cursor-default', status === 'skipped' ? 'opacity-50' : '']"
    :data-state="status"
    :data-kind="node.kind"
    :data-stop-tone="stopTone ?? undefined"
  >
    <rect
      :class="['fill-surface-2 [rx:var(--radius-sm)] transition-[stroke] duration-[var(--duration-fast)] ease-[var(--ease)]', rectTone]"
      :width="DAG_NODE_W"
      :height="DAG_NODE_H"
    />
    <circle
      class="stroke-surface-2 [stroke-width:1.5] fill-[var(--neutral-dim)] transition-[fill] duration-[var(--duration-fast)] ease-[var(--ease)]"
      :cx="DOT_CX"
      :cy="DOT_CY"
      r="4"
    />
    <text class="text-[length:var(--text-3xs)] font-semibold fill-[var(--neutral-fg)]" :x="LABEL_X" :y="TITLE_BASELINE_Y">
      <title>{{ node.templateName === '*' ? displayName : node.templateName }}</title>
      <tspan
        v-for="(part, i) in titleParts"
        :key="i"
        :class="part.variable ? 'fill-warn font-medium' : ''"
      >{{ part.text }}</tspan>
    </text>
    <text class="text-[length:var(--text-3xs)] font-mono fill-[var(--neutral-dim)]" :x="LABEL_X" :y="META_BASELINE_Y">
      <title>{{ metaText }}</title>
      {{ truncate(metaText, META_MAX_CHARS) }}
    </text>
    <!-- 实例小卡区：≥1 实例每实例一张独立边框卡；0 实例一张虚线占位卡 -->
    <g
      v-for="(step, i) in instances ?? []"
      :key="`${step.stepIndex}:${step.attempt}`"
      class="cursor-pointer"
      :data-testid="`wf-dag-instance-${step.stepIndex}`"
      :data-wf-dag-instance="step.stepIndex"
      :data-state="step.status"
    >
      <rect
        :class="['fill-[var(--surface)] [rx:3] transition-[stroke] duration-[var(--duration-fast)] ease-[var(--ease)]', chipEdgeTone(step.status)]"
        :x="0"
        :y="chipTopY(i)"
        :width="DAG_NODE_W"
        :height="INSTANCE_CHIP_H"
      />
      <circle
        :class="['transition-[fill] duration-[var(--duration-fast)] ease-[var(--ease)]', dotTone(step.status, stopTone)]"
        :cx="DOT_CX"
        :cy="chipCenterY(i)"
        r="3"
      />
      <text
        class="text-[length:var(--text-3xs)] font-mono fill-[var(--neutral-mid)]"
        :x="LABEL_X"
        :y="chipLabelBaselineY(i)"
      >
        <title>{{ instanceTitle(step) }}</title>
        {{ truncate(step.name, INSTANCE_NAME_MAX_CHARS) }}
      </text>
      <text
        v-if="durationText(step) !== null"
        class="fill-[var(--neutral-faint)] text-[length:var(--text-3xs)] font-mono"
        :x="DAG_NODE_W - DURATION_RIGHT_INSET"
        :y="chipLabelBaselineY(i)"
        text-anchor="end"
      >{{ durationText(step) }}</text>
      <text
        v-if="step.attempt > 1"
        class="fill-[var(--warn)] text-[length:var(--text-3xs)] font-mono"
        :x="DAG_NODE_W - ATTEMPT_RIGHT_INSET"
        :y="chipLabelBaselineY(i)"
        text-anchor="end"
      >a{{ step.attempt }}</text>
    </g>
    <g
      v-if="(instances?.length ?? 0) === 0"
      :data-testid="`wf-dag-placeholder-${node.id}`"
      data-wf-dag-placeholder="true"
    >
      <rect
        class="fill-transparent stroke-[var(--border-strong)] [stroke-dasharray:3_3] [rx:3]"
        :x="0"
        :y="placeholderTopY"
        :width="DAG_NODE_W"
        :height="INSTANCE_PLACEHOLDER_H"
      />
      <circle
        :class="['transition-[fill] duration-[var(--duration-fast)] ease-[var(--ease)]', UNTRIGGERED_DOT_TONE]"
        :cx="DOT_CX"
        :cy="placeholderDotCy"
        r="3"
      />
      <text
        class="text-[length:var(--text-3xs)] font-mono fill-[var(--neutral-faint)]"
        :x="LABEL_X"
        :y="placeholderLabelBaselineY"
      >{{ t('panel.workflowNext.dagCallPointPlaceholder') }}</text>
    </g>
  </g>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { WorkflowDagNode, WorkflowStepView } from '@taiji/shared/workflow-next'
import {
  DAG_NODE_H,
  DAG_NODE_W,
  INSTANCE_CHIP_GAP,
  INSTANCE_CHIP_H,
  INSTANCE_PLACEHOLDER_H,
  INSTANCE_ZONE_TOP_GAP,
} from './layout'
import { chipEdgeTone, dotTone, UNTRIGGERED_DOT_TONE } from './tone'
import { callpointDisplayName, VAR_MARKER } from './callpoint-name'

const props = defineProps<{
  node: WorkflowDagNode
  status: 'pending' | 'skipped'
  stopTone?: 'neutral' | 'failed' | null
  /** 挂接的执行实例（匹配产物，stepIndex 升序；缺省 = 无实例数据）。 */
  instances?: WorkflowStepView[]
}>()

const { t } = useI18n()

const DOT_CX = 14
/** 状态点纵向锚定标题行（实例卡在主体之外不随行区漂移）。 */
const DOT_CY = 22
const LABEL_X = 26
const TITLE_BASELINE_Y = 20
const META_BASELINE_Y = 34
/** 实例名最大字符数（卡内 mono 小字，与主体同宽 156 内容纳）。 */
const INSTANCE_NAME_MAX_CHARS = 20
/** 元信息行最大字符数（全串经 title 悬停可见）。 */
const META_MAX_CHARS = 26
/** 文字基线到卡中心的半行高（点与文字视觉对齐的固定修正量）。 */
const TEXT_CENTER_LIFT = 3
/** 取半除数（卡中心 = 卡顶 + 卡高/2）。 */
const HALF = 2
/** 实例卡右侧耗时/角标的内边距（px）。 */
const DURATION_RIGHT_INSET = 8
const ATTEMPT_RIGHT_INSET = 30
/** 一秒阈值（ms）：低于它显示 `<1s` 而非 0s。 */
const UNDER_ONE_SECOND_MS = 1000

// fail-fast 检查：prop 违约即抛（布局产物正常不可达；防御脏数据以显式失败而非静默空卡）。
// 抛出点被画布层节点级边界捕获（单节点失败不挂整画布）。
if (!props.node || typeof props.node.id !== 'string' || props.node.id === '') {
  throw new Error('[WorkflowDagNodeCard] node prop 违约：缺失或 id 非法')
}

/** 第 i 张（0-based）实例小卡的顶部 y。 */
function chipTopY(i: number): number {
  return DAG_NODE_H + INSTANCE_ZONE_TOP_GAP + i * (INSTANCE_CHIP_H + INSTANCE_CHIP_GAP)
}

/** 第 i 张实例小卡的视觉中心 y（状态点锚）与文字基线 y。 */
function chipCenterY(i: number): number {
  return chipTopY(i) + INSTANCE_CHIP_H / HALF
}
function chipLabelBaselineY(i: number): number {
  return chipCenterY(i) + TEXT_CENTER_LIFT
}

/** 0 实例占位卡的顶部 y（卡高 18）。 */
const placeholderTopY = DAG_NODE_H + INSTANCE_ZONE_TOP_GAP
/** 占位卡视觉中心 y（未触发 dot 锚，与实例卡点同列）与文字基线 y。 */
const placeholderDotCy = placeholderTopY + INSTANCE_PLACEHOLDER_H / HALF
const placeholderLabelBaselineY = placeholderDotCy + TEXT_CENTER_LIFT

/** 模板名变量段标记长度（截断预算计入）。 */
const VAR_MARKER_LENGTH = VAR_MARKER.length

/**
 * 调用点显示名：模板名剥 `${…}` 段后全部静态段拼接；runtime 派生节点（无静态模板）
 * 标题 = label（首实例名）。
 */
const displayName = computed(() =>
  props.node.kind === 'runtime'
    ? (props.node.label ?? props.node.templateName)
    : callpointDisplayName(props.node.templateName),
)

/**
 * 标题分段：显示名按变量段标记拆为字面/变量段序列，变量段 warn 高亮（仅全动态名
 * 兜底形态出现）；超出预算按段截断。全通配 `*` 单段原样。
 */
const titleParts = computed<Array<{ text: string; variable: boolean }>>(() => {
  const raw = displayName.value
  const parts: Array<{ text: string; variable: boolean }> = []
  let rest = raw
  for (;;) {
    const idx = rest.indexOf(VAR_MARKER)
    if (idx === -1) {
      if (rest.length > 0) parts.push({ text: rest, variable: false })
      break
    }
    if (idx > 0) parts.push({ text: rest.slice(0, idx), variable: false })
    parts.push({ text: VAR_MARKER, variable: true })
    rest = rest.slice(idx + VAR_MARKER_LENGTH)
  }
  let budget = NAME_MAX_CHARS
  const out: Array<{ text: string; variable: boolean }> = []
  for (const part of parts) {
    if (budget <= 0) break
    if (part.text.length <= budget) {
      out.push(part)
      budget -= part.text.length
      continue
    }
    const cut = part.text.slice(0, Math.max(budget - 1, 0))
    out.push({ text: `${cut}…`, variable: part.variable })
    budget = 0
  }
  return out.length > 0 ? out : [{ text: '…', variable: false }]
})

/** 标题最大字符数（超出按段截断 + 省略号；全名经 title 悬停可见）。 */
const NAME_MAX_CHARS = 18

/** 失败实例计数（元信息行的「k 失败」段来源；主体不染失败色）。 */
const failedCount = computed(() => props.instances?.filter((c) => c.status === 'failed').length ?? 0)

/**
 * 元信息行：kind · 实例计数（含失败计数）· 行号定位。runtime 派生节点同样消费。
 */
const metaText = computed(() => {
  const count = props.instances?.length ?? 0
  const kind = t(`panel.workflowNext.kind.${props.node.kind === 'runtime' ? 'agent' : props.node.kind}`)
  if (count === 0) return `${kind} · ${t('panel.workflowNext.dagCallPointUntriggered')} · L${props.node.line}`
  const instances = t('panel.workflowNext.dagCallPointInstances', { n: count })
  const failed = failedCount.value > 0 ? ` · ${t('panel.workflowNext.dagCallPointFailed', { n: failedCount.value })}` : ''
  return `${kind} · ${instances}${failed} · L${props.node.line}`
})

/** 实例小卡悬停标题：实例名 + kind + phase。 */
function instanceTitle(step: WorkflowStepView): string {
  const segs = [step.name, t(`panel.workflowNext.kind.${step.kind}`)]
  if (step.phase !== undefined) segs.push(step.phase)
  return segs.join(' — ')
}

/**
 * 实例耗时文本：仅已结算步显示（未结算不显示时长）；<1s 显示 `<1s`（不再一律 0s）。
 */
function durationText(step: WorkflowStepView): string | null {
  if (step.status !== 'done' && step.status !== 'failed') return null
  if (step.durationMs === undefined) return null
  if (step.durationMs < UNDER_ONE_SECOND_MS) return '<1s'
  return `${Math.floor(step.durationMs / UNDER_ONE_SECOND_MS)}s`
}

/** 主体描边（中性化两分支）：skipped（run 终局后零实例）虚线 + 底色淡化。 */
const rectTone = computed(() =>
  props.status === 'skipped'
    ? 'stroke-[var(--neutral-dim)] [stroke-dasharray:4_3] fill-[var(--surface-hover)]'
    : 'stroke-[var(--neutral-dim)]',
)

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}
</script>
