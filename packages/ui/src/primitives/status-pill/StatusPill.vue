<script setup lang="ts">
/**
 * StatusPill —— 状态胶囊（双契约：移动档 spec §6.5 + 桌面 StatusBadge/StatusTag 档
 * overlay-drawer 方案 C spec §4.1-5；合并既有 status-pill，不另起名字族）。
 *
 * **移动档（variant 缺省）**：22px 高、12px 字（--m-text-cap），只出现六类（spec 字面）：
 * 待确认 / 待回答 / 出错 / 重试中 / 后台 / 已退出。六类之外的常态（streaming / done /
 * stopped 等）不渲染——常态交给状态点与页头状态行。
 *
 * **桌面 badge 档（variant='badge'）**：StatusBadge 契约——min-h 20px（min-h-[20px]，
 * 大字号档不写死文本高度）、px-2、rounded-full、border + 软底 + 状态色、12px mono/600
 * （--text-xs）、可选 6px 圆点（dot）。用于 run / 任务 / 画布阶段 / 画布绑定。
 *
 * **桌面 tag 档（variant='tag'）**：StatusTag 契约——rounded-xs、px-1.5、11px mono/600
 * （--text-2xs）、无边框，用于表格内 / diffstat / must-fix 计数等密集位置。
 *
 * 文案经 label prop 由消费方传入（壳层 i18n 词条）——本原语不放死中文，双壳双语通用；
 * 移动档六类白名单与语义配色是本原语的契约（映射表 type-anchored，防漏值静默）；
 * 桌面档语义色映射单源 = ./tone（STATUS_BADGE_TONE_CLASS / STATUS_TAG_TONE_CLASS）——同域状态→色只写一处。
 */
import { computed } from 'vue'
import { STATUS_BADGE_TONE_CLASS, STATUS_TAG_TONE_CLASS, type StatusPillTone } from './tone'

/** 状态词表（与 StatusDot 同一全集；移动档 pill 只消费其中六类） */
export type StatusPillStatus =
  | 'streaming'
  | 'pending'
  | 'compacting'
  | 'working'
  | 'waiting'
  | 'retrying'
  | 'error'
  | 'done'
  | 'stopped'
  | 'dead'

interface PillMeta {
  /** 语义配色（soft 底 + 同族可读字色；出错用 --danger-text 提亮过 AA） */
  cls: string
}

/** 移动档六类白名单 → 配色（spec §6.5；type 键穷尽对照，新增状态词先过本表防静默丢弃） */
const PILL_META: Partial<Record<StatusPillStatus, PillMeta>> = {
  pending: { cls: 'bg-warn-soft text-warn' },
  waiting: { cls: 'bg-warn-soft text-warn' },
  error: { cls: 'bg-danger-soft text-[color:var(--danger-text)]' },
  retrying: { cls: 'bg-warn-soft text-warn' },
  working: { cls: 'bg-accent-soft text-accent' },
  dead: { cls: 'bg-surface-2 text-neutral-mid' },
}

const props = withDefaults(
  defineProps<{
    /** 移动档状态词（variant 缺省时消费；白名单外常态不渲染） */
    status?: StatusPillStatus
    /** 胶囊文案（消费方 i18n 词条）；移动档命中六类但未传 label 时不渲染 */
    label?: string
    /** 桌面档（overlay-drawer 方案 C）：badge = StatusBadge / tag = StatusTag */
    variant?: 'badge' | 'tag'
    /** 桌面档语义色（badge 软底 + 边；tag 仅字色） */
    tone?: StatusPillTone
    /** badge 档可选 6px 状态圆点（bg-current 随字色） */
    dot?: boolean
    /** 根元素 testid 覆盖（消费方登记锚点经此透传） */
    testId?: string
  }>(),
  { status: undefined, label: undefined, variant: undefined, tone: 'neutral', dot: false, testId: undefined },
)

const isDesktop = computed(() => props.variant !== undefined)

const mobileMeta = computed(() => (props.status && props.label ? PILL_META[props.status] : undefined))

const desktopClass = computed(() =>
  props.variant === 'tag' ? STATUS_TAG_TONE_CLASS[props.tone ?? 'neutral'] : STATUS_BADGE_TONE_CLASS[props.tone ?? 'neutral'],
)

/** 单根渲染谓词与类合成（保持组件单根 span——wrapper.classes() 契约不破） */
const rendered = computed(() => (isDesktop.value ? (props.variant === 'badge' || props.variant === 'tag') : mobileMeta.value !== undefined))

const rootClass = computed(() =>
  !isDesktop.value
    ? 'inline-flex h-[22px] shrink-0 items-center rounded-full px-2 font-medium leading-none text-[length:var(--m-text-cap)]'
    : props.variant === 'badge'
      ? 'inline-flex min-h-[20px] shrink-0 items-center gap-1.5 rounded-full border px-2 font-mono text-[length:var(--text-xs)] font-semibold leading-none'
      : 'inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] px-1.5 font-mono text-[length:var(--text-2xs)] font-semibold leading-none',
)

const rootTestId = computed(() =>
  props.testId ?? (props.variant === 'badge' ? 'status-badge' : props.variant === 'tag' ? 'status-tag' : undefined),
)
</script>

<template>
  <span v-if="rendered" :data-testid="rootTestId" class="inline-flex shrink-0 items-center" :class="[rootClass, !isDesktop ? mobileMeta?.cls : desktopClass]">
    <span v-if="isDesktop && variant === 'badge' && dot" class="size-1.5 shrink-0 rounded-full bg-current" aria-hidden="true" />
    {{ label }}
  </span>
</template>
