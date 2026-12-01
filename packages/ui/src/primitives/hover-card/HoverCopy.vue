<script setup lang="ts">
/**
 * HoverCopy —— 悬停展示完整文本 + 复制按钮（可复用原语）。
 *
 * 为什么需要：列表行的主名是刻意截断/短名化的显示值（`coder`），数据层的原文
 * （`/abs/.../agents/coder.md`）既不进 DOM 也不进 title——需要一个 hover 通道把原文
 * 完整呈现并允许复制。消费方 = 协议 list-tree 行（`TreeItem.fullLabel`）、drawer
 * subagent 二级 tab 与头部 agent 名、workflow overlay 的 agent 抽屉。三处共用本组件，
 * 禁止各自手写一份 HoverCard + 复制逻辑（反馈态与失败语义会漂移）。
 *
 * 契约：
 * - 默认 slot = 触发元素（单根；HoverCardTrigger 内部 `as-child`，零额外 DOM）
 * - `text` = 悬停浮层内容 + 复制目标（显示值不参与）
 * - `label` = 浮层标题（缺省不渲染标题行）
 * - `testid` = 前缀：`${testid}-content` / `${testid}-text` / `${testid}-copy`
 * - 复制反馈**只在 writeText resolve 后**置「已复制」（失败留痕 + toast 级不假成功：
 *   与 renderer useCopy 同口径，但本组件额外不置位——旧 ui useCopy 在 reject 时照常
 *   置位会伪装成功）
 *
 * 为什么不用原生 title：仓内 2026-10-19 裁决统一用主题化浮层承载长文案（原生 title
 * 系统绘制与主题脱节），且 title 无法承载复制按钮。
 */
import { onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import Button from '../button/Button.vue'
import HoverCard from './HoverCard.vue'
import HoverCardTrigger from './HoverCardTrigger.vue'
import HoverCardContent from './HoverCardContent.vue'

/** 复制反馈持续时长（ms）——与全仓 useCopy 同值 */
const COPY_FEEDBACK_MS = 1200

const props = withDefaults(
  defineProps<{
    /** 完整文本（悬停浮层正文 + 复制目标） */
    text: string
    /** 浮层标题（可选；缺省只渲染正文与复制按钮） */
    label?: string
    /** testid 前缀（多实例共存时按前缀区分，内容三件后缀固定） */
    testid?: string
    /** 浮层方位（默认 top：列表行上方展开，与小屏翻转由 reka 碰撞检测承担） */
    side?: 'top' | 'bottom' | 'left' | 'right'
    /** 打开延迟（默认 150ms = 全仓悬停详情延迟口径） */
    openDelay?: number
  }>(),
  { testid: 'hover-copy', side: 'top', openDelay: 150 },
)

const { t } = useI18n()

/** 最近一次复制是否成功（失败不置位——不假成功） */
const copied = ref(false)
let resetTimer: ReturnType<typeof setTimeout> | null = null

function copy(): void {
  const clipboard = navigator.clipboard
  if (!clipboard) {
    // 非安全上下文（LAN http 等）无 clipboard：不置反馈态、不抛（同 useCopy 早退口径）
    return
  }
  void clipboard.writeText(props.text).then(
    () => {
      copied.value = true
      if (resetTimer) clearTimeout(resetTimer)
      resetTimer = setTimeout(() => {
        copied.value = false
        resetTimer = null
      }, COPY_FEEDBACK_MS)
    },
    (err: unknown) => {
      // 失败留痕（诊断用）+ 保持未复制态：用户看到按钮文案不变即可重试
      console.warn('[hover-copy] clipboard writeText failed:', err)
    },
  )
}

onBeforeUnmount(() => {
  if (resetTimer) clearTimeout(resetTimer)
})
</script>

<template>
  <HoverCard :open-delay="openDelay">
    <HoverCardTrigger as-child>
      <slot />
    </HoverCardTrigger>
    <HoverCardContent :side="side" class="w-[min(520px,85vw)] px-3 py-2.5">
      <div :data-testid="`${testid}-content`">
        <div class="flex items-center justify-between gap-2 pb-1.5">
          <span
            v-if="label"
            class="min-w-0 truncate font-mono text-[length:var(--text-2xs)] font-medium uppercase tracking-wider text-neutral-dim"
          >{{ label }}</span>
          <Button
            variant="ghost"
            class="ml-auto h-auto shrink-0 cursor-default px-1.5 py-0.5 font-mono text-[length:var(--text-2xs)] text-neutral-dim"
            :data-testid="`${testid}-copy`"
            @click="copy"
          >{{ copied ? t('common.copied') : t('common.copy') }}</Button>
        </div>
        <p
          class="max-h-[160px] overflow-y-auto break-all font-mono text-[length:var(--text-xs)] leading-relaxed text-neutral-fg"
          :data-testid="`${testid}-text`"
        >{{ text }}</p>
      </div>
    </HoverCardContent>
  </HoverCard>
</template>
