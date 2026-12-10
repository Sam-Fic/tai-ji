<script setup lang="ts">
import AttachmentTray from './AttachmentTray.vue'
import { enqueueUpload } from './attachment-upload'
import { openAttachPicker as openAttachPickerShared } from './attach-picker'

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
import { attachmentsOf, removeAttachment } from '../shell/attachments'
import { fetchSessionContext } from '../shell/app-runtime'
import { Clock, Send, Square } from '@lucide/vue'
import { Button } from '@taiji/ui'
import { composerInjectionStore, liveStateOf } from '../shell/app-runtime'
import { openSheet } from '../shell/sheet-manager'
import { segmentsToText, type Segment } from '@taiji/shared'
import { draftOf, setDraft } from '../shell/sessions-runtime'
import { useComposerSend, type ComposerSendInputSource } from './composer-send'
import AttachmentBadge from './AttachmentBadge.vue'
import { useDeliveryTiming } from './delivery-timing'
import TimingMenu from './TimingMenu.vue'

const props = defineProps<{ sessionId: string; /** 表单型 ask 锁（ChatScreen formPending 透传，composer-send askLocked 消费） */ askLock?: boolean }>()

const { t, locale } = useI18n()

// ── 附件（r2-s3 G6，spec §10.13）────────────────────────────────────────────
const attachments = computed(() => attachmentsOf(props.sessionId).value)
const attachmentCount = computed(() => attachments.value.length)

/** 附件移除（P2-22 内联 badge 行 × 钮消费；与 tray 同一壳层写口） */
function onRemoveAttachment(id: string): void {
  void removeAttachment(props.sessionId, id)
}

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
  // 会话归属在打开时捕获（S3-C05：此前回调里逐次读 props.sessionId，多图中途切会话会让
  // 后续图落进新会话的分区）
  const sid = props.sessionId
  // W3 S3-B08：同步入队不 await 整批——并发上限与顺序由 per-session 队列 pump 事件驱动串行消费
  openAttachPickerShared({ onFiles: (files) => { for (const f of files) enqueueUpload(f, sid) } })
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
// 草稿 segments 直读（P1-3 草稿 segments 化）：预览文本 = segmentsToText 投影（与编辑器
// getText 同一序列化，chip 段以序列化形态呈现）；点击开浮层。
const draftText = computed(() => segmentsToText(draftOf(props.sessionId)))
const hasDraft = computed(() => draftText.value.trim() !== '')


// ── Wave-C 视觉 parity（spec §9.2.5 split 发送位重排）───────────────────────────────
// 占位文案提示浮层可供性（快捷符 / # @ 在场提示）：locales 归 Wave-A 批次，本批以组件内
// 双语默认值承载（locale 前缀分流，zh 系唯一 zh-CN）；Wave-A 落 locale 后可切回 t()。
const placeholderText = computed(() =>
  locale.value.startsWith('zh') ? '点此输入消息，支持 / # @' : 'Tap to type, supports / # @',
)

// ── 发送编排（useComposerSend 共享；输入源 = 草稿文本段）───────────────────
const { timing, setTiming } = useDeliveryTiming(computed(() => props.sessionId))

const sendInput = computed(() => ({
  // 收起态发送 = 草稿 segments 直读（P1-3：命令/技能/会话/子代理 chip 不再降级纯文本——
  // §9.2.7「候选不随收起丢失」；subagent 段按裁决 D1 经发送链路精确分流不进 prompt）
  getSegments: () => draftOf(props.sessionId),
  clearInput: () => setDraft(props.sessionId, ''),
  restore: (segments: Segment[]) => {
    // image 段不回填（S3-C02 同口径）：image 段归属 attachments Map（壳层唯一 owner），
    // 入草稿会在重发时与 readyImageSegmentsOf 拼重；chip 段随草稿保留（P1-3 同形态）
    setDraft(props.sessionId, segments.filter((sg) => sg.type !== 'image'))
  },
}))
// ComputedRef 解 Ref：包一层稳定 ref（composable 契约 = Ref<source|null>）
const sendInputRef = ref<ComposerSendInputSource>(sendInput.value)
watch(sendInput, (v) => {
  sendInputRef.value = v
})
const send = useComposerSend(computed(() => props.sessionId), sendInputRef, timing, computed(() => props.askLock === true))

/** 发送位禁用（仅 send 分支；stop 分支容器保持正常底——停止恒可点）——容器 --surface-2 底 + dim 图标联动（demo 形态） */
const sendGroupDisabled = computed(() => !send.showStop.value && (send.askLocked.value || !send.hasInput.value))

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
  const prevText = segmentsToText(prev)
  setDraft(
    props.sessionId,
    prevText.trim() === '' ? [{ type: 'text', text: pending.text }] : [...prev, { type: 'text', text: `\n${pending.text}` }],
  )
  composerInjectionStore.clearInjection()
}
watch(composerInjectionStore.pendingInjection, consumePendingInjection)
onMounted(consumePendingInjection)

/** Enter 发送（物理键盘顺带支持；Shift+Enter 换行由 dom-core 浮层内处理；组合态不发送）；
 *  askLock（表单型 ask 在场）下键盘同钮禁发 */
function onKeydown(e: KeyboardEvent): void {
  if (send.askLocked.value) return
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
    <!-- meta 行（G3 + Wave-C spec §9.2.5-1）：模型 chip（短名，44px 热区 radius 10）+ 上下文
         纯环仪表（透明底环 + 绿占用弧，只读，无 % 文字）+ 右对齐 44px 附件容器钮（数量角标保留） -->
    <div class="flex items-center gap-2 px-3 pt-2 text-xs text-neutral-fg-2" data-testid="mobile-composer-meta">
      <!-- taste:allow-native-button chip 为 menuitem 形态（title + truncate span 内联结构），Button 基座无此形态 -->
      <button
        type="button"
        class="flex min-h-11 items-center gap-1 rounded-[10px] border border-[var(--border)] px-3 text-xs"
        data-testid="mobile-composer-model-chip"
        :title="t('mobile.composer.modelChipTitle')"
        @click.stop="openSheet('model')"
      >
        <span class="max-w-40 truncate">{{ modelShortName ?? t('mobile.composer.modelUnknown') }}</span>
      </button>
      <span class="min-w-0 flex-1" />
      <!-- 上下文纯环（Wave-C：原「○ 0%」pill 改纯环形态——usage 未知只画底环，有值叠加绿弧；
           P2-N2 复查归位右侧簇：与回形针相邻靠右，原型 .composer-meta 形态） -->
      <span
        class="flex min-h-11 min-w-11 items-center justify-center"
        data-testid="mobile-composer-context-chip"
        :title="contextUsage !== null ? `${Math.round(contextUsage)}% context` : t('mobile.composer.contextUnknown')"
      >
        <svg viewBox="0 0 16 16" class="size-4" aria-hidden="true">
          <circle cx="8" cy="8" r="6" fill="none" stroke="var(--border)" stroke-width="2" />
          <circle
            v-if="contextUsage !== null"
            cx="8" cy="8" r="6" fill="none" stroke="var(--success, #22c55e)" stroke-width="2"
            stroke-dasharray="37.7" :stroke-dashoffset="37.7 * (1 - contextUsage / 100)" transform="rotate(-90 8 8)" stroke-linecap="round"
            data-testid="mobile-composer-context-arc"
          />
        </svg>
      </span>
      <!-- 附件容器钮（Wave-C §9.2.5-1：44px 容器钮 radius 10；隐藏 input accept=image/*） -->
      <!-- taste:allow-native-button meta 行内嵌回形针 icon 钮（数量角标绝对定位形态） -->
      <button
        type="button"
        class="relative flex min-h-11 min-w-11 items-center justify-center rounded-[10px] border border-[var(--border)] text-neutral-mid hover:text-neutral-fg"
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
    <!-- askLock 提示行（§9.2.4-2/AC-14：表单型 ask 在场 → 起草保留、发送与时机 caret 禁用；
         Wave-C：色改 --warn 黄档，置于输入行上方） -->
    <p
      v-if="send.askLocked.value"
      class="px-3 pb-1 text-xs text-[var(--warn)]"
      role="note"
      data-testid="mobile-composer-ask-lock"
    >
      {{ t('mobile.composer.askLockHint') }}
    </p>
    <!-- 输入行（Wave-C spec §9.2.5-2 split 同行）：内联只读预览 flex-1 + 发送位容器（44px 主钮
         + 1px 分隔线 + 44px caret，spec「主按钮为纸飞机……右侧 caret」→ send 左 caret 右；
         同底色容器 bg-bg-input，disabled（askLock/无内容）→ --surface-2 底 + dim 图标，
         非 accent 半透明）。点预览框开浮层；发送/停止/幂等逻辑经 useComposerSend 共享 -->
    <div class="flex items-center gap-2 p-2" data-testid="mobile-composer-input-row" @keydown="onKeydown">
      <div
        class="min-h-11 min-w-0 flex-1 cursor-text rounded-lg border border-[var(--border)] bg-bg-input px-3 py-2 text-sm"
        data-testid="mobile-composer-preview"
        role="button"
        tabindex="0"
        :aria-label="t('mobile.composer.openOverlay')"
        @click="openSheet('inputOverlay')"
        @keydown.enter="openSheet('inputOverlay')"
        @keydown.space.prevent="openSheet('inputOverlay')"
      >
      <div
        v-if="attachments.length > 0"
        class="flex gap-1 overflow-x-auto pb-1"
        data-testid="mobile-preview-attachments"
        @keydown.stop
      >
        <AttachmentBadge
          v-for="a in attachments"
          :key="a.id"
          :entry="a"
          testid-prefix="mobile-preview-attachment"
          @remove="onRemoveAttachment"
        />
      </div>
      <span v-if="hasDraft" class="line-clamp-3 whitespace-pre-wrap text-neutral-fg">{{ draftText }}</span>
      <span v-else class="text-neutral-fg-3">{{ placeholderText }}</span>
      <span v-if="hasDraft" class="ml-2 rounded-sm bg-bg-active px-1 text-xs text-neutral-fg-3" data-testid="mobile-composer-draft-mark">
        {{ t('mobile.composer.draftMark') }}
      </span>
    </div>
      <!-- 发送位容器（Wave-C spec §9.2.5-2）：同底色容器 + 1px 分隔线；disabled 态 --surface-2 底
           + dim 图标（非 accent 半透明）；端角用子元素圆角控制（不用 overflow-hidden——
           TimingMenu 浮层弹出在容器外，overflow 会剪掉菜单） -->
      <div
        class="flex shrink-0 items-center rounded-lg border border-[var(--border)]"
        :class="sendGroupDisabled ? 'border-transparent bg-[var(--surface-2)]' : 'bg-bg-input'"
        data-testid="mobile-composer-send-group"
      >
        <Button
          v-if="send.showStop.value"
          variant="default"
          size="icon-44"
          class="rounded-l-lg rounded-r-none"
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
          :class="[
            'relative rounded-l-lg rounded-r-none',
            sendGroupDisabled ? 'bg-[var(--surface-2)] text-[var(--neutral-dim)] disabled:opacity-100' : '',
          ]"
          data-testid="mobile-composer-send"
          :disabled="sendGroupDisabled"
          :aria-label="send.queueBadge.value ? t('mobile.composer.queueSend') : t('mobile.composer.send')"
          :title="send.askLocked.value ? t('mobile.composer.askLockHint') : send.queueBadge.value ? t('mobile.composer.queueSend') : !send.hasInput.value ? t('mobile.composer.sendHint') : t('mobile.composer.send')"
          @click="send.onSend()"
        >
          <Send class="size-4" />
          <Clock v-if="send.queueBadge.value" class="absolute right-[2px] top-[2px] size-[8px]" aria-hidden="true" />
        </Button>
        <span class="h-6 w-px shrink-0 bg-[var(--border)]" aria-hidden="true" />
        <TimingMenu :session-id="sessionId" :timing="timing" :set-timing="setTiming" :disabled="send.askLocked.value" />
      </div>
    </div>
  </div>
</template>