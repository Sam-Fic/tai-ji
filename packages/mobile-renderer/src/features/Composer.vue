<script setup lang="ts">
import AttachmentTray from './AttachmentTray.vue'
import { handleImagePaste } from './attachment-upload'

// Composer —— 输入区收起态（G3/G4，spec §9.2.5：meta 行 + 内联只读预览 + split 发送位）。
// r2-s2 重构：可编辑输入移入 InputOverlay 半屏浮层（sheet-manager inputOverlay 槽）；
// 本组件 = meta 行（模型 chip + 上下文 chip）+ 内联预览（草稿文本，点击开浮层，无展开
// 按钮）+ split 发送位（纸飞机/停止/禁用 + caret 时机菜单）。发送/停止/幂等逻辑经
// useComposerSend 共享（输入源 = 草稿文本段；浮层内为 ComposerInput 实例段）。
//
// 草稿链：draftOf/setDraft（sessions-runtime per-session 表）——预览读、发送清、浮层写。
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Paperclip } from '@lucide/vue'
import { attachmentsOf } from '../shell/attachments'
import { fetchSessionContext } from '../shell/app-runtime'
import { Clock, Send, Square } from '@lucide/vue'
import { Button } from '@taiji/ui'
import { composerInjectionStore, liveStateOf } from '../shell/app-runtime'
import { openSheet } from '../shell/sheet-manager'
import type { Segment } from '@taiji/shared'
import { draftOf, setDraft } from '../shell/sessions-runtime'
import { useComposerSend, type ComposerSendInputSource } from './composer-send'
import { useDeliveryTiming } from './delivery-timing'
import TimingMenu from './TimingMenu.vue'

const props = defineProps<{ sessionId: string }>()

const { t } = useI18n()

// ── 附件（r2-s3 G6，spec §10.13）────────────────────────────────────────────
const attachmentCount = computed(() => attachmentsOf(props.sessionId).value.length)

// ── 上下文占用（r2-s3；S2-Q2：写死 60% 假弧 → session.getContext 真实信号）────
const contextUsage = ref<number | null>(null)
watch(
  () => props.sessionId,
  async (sid) => {
    contextUsage.value = null
    const r = await fetchSessionContext(sid)
    if (r && typeof r.usagePercent === 'number') contextUsage.value = r.usagePercent
  },
  { immediate: true },
)

/** 打开图片选择器（动态 input——模板零原生元素；accept=image/* B4 裁决仅图片） */
function openAttachPicker(): void {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'image/*'
  input.multiple = true
  input.style.display = 'none'
  input.addEventListener('change', async () => {
    const files = Array.from(input.files ?? [])
    input.value = ''
    for (const f of files) {
      await handleImagePaste(f, props.sessionId)
    }
    input.remove()
  })
  document.body.appendChild(input)
  input.click()
}

// ── meta 行数据源（G3）──────────────────────────────────────────────────────
// 模型短名：liveState 复合串 "provider/modelId" 尾段（ModelSheet.currentModelParts 同构
// 拆段口径）；undefined = 显式未知，chip 显示「—」。完整名与思考档在模型菜单（model Sheet）。
const modelShortName = computed(() => {
  const v = liveStateOf(props.sessionId)?.modelId
  if (!v) return null
  const i = v.lastIndexOf('/')
  return i > 0 ? v.slice(i + 1) : v
})

// ── 内联预览（G4）───────────────────────────────────────────────────────────
// 草稿文本直读（只读呈现，不可编辑）；有草稿时尾部「草稿」标记；点击开浮层。
const draftText = computed(() => draftOf(props.sessionId))
const hasDraft = computed(() => draftText.value.trim() !== '')

// ── 发送编排（useComposerSend 共享；输入源 = 草稿文本段）───────────────────
const { timing, setTiming } = useDeliveryTiming(computed(() => props.sessionId))

const sendInput = computed(() => ({
  getSegments: () => {
    const text = draftOf(props.sessionId)
    return text.trim() === '' ? [] : [{ type: 'text' as const, text }]
  },
  clearInput: () => setDraft(props.sessionId, ''),
  restore: (segments: Segment[]) => {
    const text = segments.map((sg) => (sg.type === 'text' ? sg.text : '')).join('')
    setDraft(props.sessionId, text)
  },
}))
// ComputedRef 解 Ref：包一层稳定 ref（composable 契约 = Ref<source|null>）
const sendInputRef = ref<ComposerSendInputSource>(sendInput.value)
watch(sendInput, (v) => {
  sendInputRef.value = v
})
const send = useComposerSend(computed(() => props.sessionId), sendInputRef, timing)

// hasInput 报告：草稿变化驱动按钮态（与 ComposerInput @input 语义同位）
watch(draftText, (v) => send.reportHasInput(v.trim() !== ''), { immediate: true })
onMounted(() => send.reportHasInput(draftText.value.trim() !== ''))

// ── 队列取消全文回填消费端（v1 承接，浮层打开态消费由 InputOverlay 承接）────
// 收起态消费：注入文本并入草稿尾部（换行分隔，追加不覆盖——§9.2.6 取消回填口径）。
function consumePendingInjection(): void {
  const pending = composerInjectionStore.pendingInjection.value
  if (!pending) return
  if (pending.target !== 'current' || pending.sessionId !== props.sessionId) return
  if (!pending.text) return
  const prev = draftOf(props.sessionId)
  setDraft(props.sessionId, prev.trim() === '' ? pending.text : `${prev}\n${pending.text}`)
  composerInjectionStore.clearInjection()
}
watch(composerInjectionStore.pendingInjection, consumePendingInjection)
onMounted(consumePendingInjection)

/** Enter 发送（物理键盘顺带支持；Shift+Enter 换行由 dom-core 浮层内处理；组合态不发送） */
function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault()
    void send.onSend()
  }
}
</script>

<template>
  <div class="flex shrink-0 flex-col border-t border-[var(--border)] bg-bg" data-testid="mobile-composer">
    <!-- 发送失败内联错误行（D6） -->
    <p
      v-if="send.sendFailed.value"
      class="px-2 pt-2 text-xs text-neutral-fg"
      role="alert"
      data-testid="mobile-composer-send-error"
    >
      {{ t('mobile.composer.sendFailed') }}
    </p>
    <!-- meta 行（G3）：模型 chip（短名，点击开模型菜单）+ 上下文 chip（只读环形）+ 右对齐
         附件按钮位（附件传输契约未落地，入口不渲染——spec §10.12 末条） -->
    <div class="flex items-center gap-2 px-3 pt-2 text-xs text-neutral-fg-2" data-testid="mobile-composer-meta">
      <!-- taste:allow-native-button chip 为 menuitem 形态（title + truncate span 内联结构），Button 基座无此形态 -->
      <button
        type="button"
        class="flex min-h-7 items-center gap-1 rounded-full border border-[var(--border)] px-2 text-xs"
        data-testid="mobile-composer-model-chip"
        :title="t('mobile.composer.modelChipTitle')"
        @click.stop="openSheet('model')"
      >
        <span class="max-w-40 truncate">{{ modelShortName ?? t('mobile.composer.modelUnknown') }}</span>
      </button>
      <span
        class="flex min-h-7 items-center gap-1 rounded-full border border-[var(--border)] px-2"
        data-testid="mobile-composer-context-chip"
        :title="contextUsage !== null ? `${Math.round(contextUsage)}% context` : t('mobile.composer.contextUnknown')"
      >
        <svg v-if="contextUsage !== null" viewBox="0 0 16 16" class="size-3" aria-hidden="true" data-testid="mobile-composer-context-arc">
          <circle cx="8" cy="8" r="6" fill="none" stroke="var(--border)" stroke-width="2" />
          <circle
            cx="8" cy="8" r="6" fill="none" stroke="var(--success, #22c55e)" stroke-width="2"
            stroke-dasharray="37.7" :stroke-dashoffset="37.7 * (1 - contextUsage / 100)" transform="rotate(-90 8 8)" stroke-linecap="round"
          />
        </svg>
        <span>{{ contextUsage !== null ? `${Math.round(contextUsage)}%` : t('mobile.composer.contextUnknown') }}</span>
      </span>
      <span class="min-w-0 flex-1" />
      <!-- 附件按钮（r2-s3 G6，spec §10.13：meta 行回形针带数量角标；隐藏 input accept=image/*） -->
      <!-- taste:allow-native-button meta 行内嵌回形针 icon 钮（数量角标绝对定位形态） -->
      <button
        type="button"
        class="relative flex min-h-7 items-center gap-1 rounded-full px-1.5 text-neutral-mid hover:text-neutral-fg"
        data-testid="mobile-composer-attach"
        :aria-label="t('mobile.attachment.attach')"
        @click.stop="openAttachPicker()"
      >
        <Paperclip class="size-3.5" />
        <span
          v-if="attachmentCount > 0"
          class="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-accent px-0.5 text-[10px] text-white"
          data-testid="mobile-composer-attach-badge"
        >{{ attachmentCount }}</span>
      </button>
    </div>
    <!-- 附件 tray（折叠态；与浮层同组件同源——attachments 模块 per-session Map） -->
    <AttachmentTray v-if="attachmentCount > 0" :session-id="sessionId" />
    <!-- 内联只读预览（G4）：点输入框（或聚焦后 Enter/空格）直接打开半屏输入浮层；无展开按钮 -->
    <div
      class="m-2 min-h-11 cursor-text rounded-lg border border-[var(--border)] bg-bg-input px-3 py-2 text-sm"
      data-testid="mobile-composer-preview"
      role="button"
      tabindex="0"
      :aria-label="t('mobile.composer.openOverlay')"
      @click="openSheet('inputOverlay')"
      @keydown.enter="openSheet('inputOverlay')"
      @keydown.space.prevent="openSheet('inputOverlay')"
    >
      <span v-if="hasDraft" class="line-clamp-3 whitespace-pre-wrap text-neutral-fg">{{ draftText }}</span>
      <span v-else class="text-neutral-fg-3">{{ t('mobile.composer.placeholder') }}</span>
      <span v-if="hasDraft" class="ml-2 rounded-sm bg-bg-active px-1 text-xs text-neutral-fg-3" data-testid="mobile-composer-draft-mark">
        {{ t('mobile.composer.draftMark') }}
      </span>
    </div>
    <!-- split 发送位（收起态）：纸飞机发送草稿 / 方形停止 / 禁用占位 + caret 时机菜单 -->
    <div class="flex items-end justify-end gap-1 p-2 pt-0" @keydown="onKeydown">
      <TimingMenu :session-id="sessionId" :timing="timing" :set-timing="setTiming" />
      <Button
        v-if="send.showStop.value"
        variant="default"
        size="icon-44"
        data-testid="mobile-composer-stop"
        :aria-label="send.stopTarget.value === 'compacting' ? t('mobile.composer.stopCompacting') : t('mobile.composer.stop')"
        :title="send.stopTarget.value === 'compacting' ? t('mobile.composer.stopCompacting') : t('mobile.composer.stop')"
        @click="send.onStop()"
      >
        <Square class="size-4" />
      </Button>
      <Button
        v-else
        variant="default"
        size="icon-44"
        class="relative"
        data-testid="mobile-composer-send"
        :disabled="!send.hasInput.value"
        :aria-label="send.queueBadge.value ? t('mobile.composer.queueSend') : t('mobile.composer.send')"
        :title="send.queueBadge.value ? t('mobile.composer.queueSend') : !send.hasInput.value ? t('mobile.composer.sendHint') : t('mobile.composer.send')"
        @click="send.onSend()"
      >
        <Send class="size-4" />
        <Clock v-if="send.queueBadge.value" class="absolute right-[2px] top-[2px] size-[8px]" aria-hidden="true" />
      </Button>
    </div>
  </div>
</template>