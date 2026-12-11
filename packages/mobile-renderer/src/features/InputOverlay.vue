<script setup lang="ts">
// InputOverlay —— 半屏输入浮层（G4，spec §9.2.5/§10.11）。
// - 从底部占约半屏（45dvh），上方对话流保持可滚动（遮罩上半屏不拦截滚动：pointer-events 穿透）
// - 底部单行：`/` `#` `@` 三个快捷符号 + split 发送位（发送逻辑经 useComposerSend 共享，
//   输入源 = ComposerInput 实例段）；不设顶部工具栏与折叠按钮
// - 收起：点对话流（非滚动）/把手/Esc；滚动对话流不收起
// - 草稿：ComposerInput 输入即写草稿表（onInputChange → setDraft）；再开恢复同一草稿
//   （ComposerInput 挂载时 setText 回填，聚焦到末尾）
// - 候选面板挂点（G5 枝 3 接 CandidatePanel；本枝先落 `/` `#` `@` 快捷符占位）
import { computed, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@taiji/ui'
import { ComposerInput, ComposerInputDepsKey } from '@taiji/ui/features/composer'
import type { ComposerInputDeps } from '@taiji/ui/features/composer'
import { Clock, Paperclip, Send, Square } from '@lucide/vue'
import { attachmentsOf, removeAttachment } from '../shell/attachments'
import { enqueueUpload } from './attachment-upload'
import { openAttachPicker as openAttachPickerShared } from './attach-picker'
import AttachmentBadge from './AttachmentBadge.vue'
import AttachmentTray from './AttachmentTray.vue'
import type { HandleImagePasteResult } from '@taiji/dom-core/composer/input'
import { closeSheet } from '../shell/sheet-manager'
import { segmentsToText } from '@taiji/shared'
import { draftOf, setDraft } from '../shell/sessions-runtime'
import { composerInjectionStore, fetchSessionCommands, sessionList } from '../shell/app-runtime'
import { runningSubagentRecordsOf } from '../shell/subagent-records'
import { useComposerSend, type ComposerSendInputSource } from './composer-send'
import { useInputCompactness } from '../shell/input-compactness'
import { useCandidate, type CandidateItem } from './candidate'
import CandidatePanel from './CandidatePanel.vue'
import { useDeliveryTiming } from './delivery-timing'
import TimingMenu from './TimingMenu.vue'

const props = defineProps<{ sessionId: string 
  /** 表单型 ask 在场（§9.2.4-2/AC-14/C12）：发送/时机 caret 禁用——与收起态 Composer 同锁（P1-B：浮层不得成为旁路） */
  askLock?: boolean
}>()

const { t, locale } = useI18n()

// 占位文案提示浮层可供性（Wave-C：快捷符 / # @ 在场提示）：locales 归 Wave-A 批次，
// 本批组件内双语默认值承载（与收起态 Composer 同一口径）；Wave-A 落 locale 后可切回 t()。
const placeholderText = computed(() =>
  locale.value.startsWith('zh') ? '点此输入消息，支持 / # @' : 'Tap to type, supports / # @',
)

// ── 附件（r2-s3 G6：浮层合成附件入口——与折叠态同 tray 同源，spec §10.13）────
const attachments = computed(() => attachmentsOf(props.sessionId).value)
const attachmentCount = computed(() => attachments.value.length)

// 紧凑态消费（P2-B 收尾）：读 shell/input-compactness 模块级单值（#118）——测量在
// ChatScreen，浮层（App.vue 挂载的 Sheet）不在其子树，经同一模块 ref 共享；把手/
// 输入区间距收窄 + badge 文件名收窄，面板根带 data-compact/input-region-compact 锚点
// （与 footer 同名锚点形态，测试与验收断言点）
const inputCompact = useInputCompactness()

/** 附件移除（P2-22 内联 badge 行 × 钮消费；与 tray 同一壳层写口） */
function onRemoveAttachment(id: string): void {
  void removeAttachment(props.sessionId, id)
}

/** 打开图片选择器（动态 input——同折叠态 openAttachPicker 形态） */
function openAttachPicker(): void {
  const sid = props.sessionId
  // W3 S3-B08：同步入队不 await 整批——并发上限与顺序由 per-session 队列 pump 事件驱动串行消费
  openAttachPickerShared({ onFiles: (files) => { for (const f of files) enqueueUpload(f, sid) } })
}

const deps: ComposerInputDeps = {
  async pasteImage(_file: File, _sessionId: string | null): Promise<HandleImagePasteResult> {
    // web 壳粘贴降级（附件传输契约未落地——粘贴图片不插入任何内容，返回空文本段）
    return { kind: 'text', text: '' }
  },
  renderIcon: () => false,
  t: (key: string) => t(key),
}

const input = ref<InstanceType<typeof ComposerInput> | null>(null)
provide(ComposerInputDepsKey, deps)
const { timing, setTiming } = useDeliveryTiming(computed(() => props.sessionId))
// ── 草稿链 ──────────────────────────────────────────────────────────────────
// 挂载 = 恢复草稿到输入框（聚焦到草稿末尾——spec「再次点内联框恢复同一草稿（聚焦到草稿
// 末尾）」）；卸载 = 输入即写已保证草稿在 store，无需额外收尾。
const pendingCommands = ref<Array<{ name: string; description?: string; source: string }>>([])
// 候选数据源（动态来源，壳层零写死枚举）：命令/技能 = session.getCommands 真实清单
// （source 字段判别）；会话 = sessionList 投影（label）；子代理 = subagent-records
// （slug）——spec §9.2.5 四类全量（S2-Q13 落点缺失修复）。
// 技能名归一（S2-A2）：pi get_commands 技能项 name 带 'skill:' 前缀，候选显示/过滤/
// chip 插入一律剥前缀取 bare 名（对齐桌面 bareSkillCommandName 语义）。
const candidateItems = computed<CandidateItem[]>(() => {
  const fromCommands: CandidateItem[] = pendingCommands.value.map((c) => ({
    name: c.source === 'skill' ? (c.name.startsWith('skill:') ? c.name.slice('skill:'.length) : c.name) : c.name,
    kind: c.source === 'skill' ? ('skill' as const) : ('command' as const),
    description: c.description,
  }))
  const fromSessions: CandidateItem[] = sessionList.value.map((s) => ({
    name: s.label,
    kind: 'session' as const,
    id: s.id,
    description: s.cwd,
  }))
  const fromSubagents: CandidateItem[] = runningSubagentRecordsOf(props.sessionId).map((r) => ({
    name: r.slug,
    kind: 'subagent' as const,
    id: r.subagentId,
  }))
  return [...fromCommands, ...fromSessions, ...fromSubagents]
})

/** label → sessionId（# 会话候选 chip 组装；sessionList 投影内查——同 label 取首个，与行展示同源） */
function findSessionIdByLabel(label: string): string | undefined {
  return sessionList.value.find((s) => s.label === label)?.id
}
const candidate = useCandidate(candidateItems)

/** 快捷符注入（S2-F15）：末尾（无尾空格则补一个）追加触发符——触发判定要求行首或空格后，
 *  追加后 candidate 检测器开启对应通道的候选面板。 */
function quickTrigger(sym: '/' | '#' | '@'): void {
  const comp = input.value
  if (!comp) return
  const cur = comp.getText()
  const sep = cur === '' || /\s$/.test(cur) ? '' : ' '
  comp.setText(cur + sep + sym)
}

onMounted(() => {
  const comp = input.value
  const segments = draftOf(props.sessionId)
  if (comp && segments.length > 0) {
    comp.setSegments(segments)
  }
  // 命令清单主动拉（候选数据源，G5 枝 3 消费；broadcast 时序竞争规则的主动拉取模式）
  fetchSessionCommands(props.sessionId)
    .then((list) => {
      pendingCommands.value = list
    })
    .catch((e) => {
      console.warn('[input-overlay] getCommands failed:', e)
      pendingCommands.value = []
    })
})

// 切会话恢复目标草稿（§9.2.7：切会话恢复目标草稿，再切回保留）——watch 补挂载后切换
// 形态（挂载时序由上方 onMounted 承接）
watch(
  () => props.sessionId,
  (sid) => {
    const comp = input.value
    if (!comp) return
    const segments = draftOf(sid)
    comp.setSegments(segments)
    send.reportHasInput(segmentsToText(segments).trim() !== '')
  },
)

// 输入即写草稿（P1-3 草稿 segments 化）：存 getSegments 快照（chip 段随存，收起/重开/
// 发送全链同一形态）；文本入参仅作候选触发判定用（reportInput 侧），不落草稿。
function onInputChange(_text: string): void {
  setDraft(props.sessionId, input.value?.getSegments() ?? [])
}

// ── 关闭交互 ────────────────────────────────────────────────────────────────
// Esc 收起；把手点击收起；「点对话流（非滚动）收起」由遮罩上半屏实现：遮罩上半屏是
// pointer-events: none 的透明层（滚动穿透到对话流），对话流自身 pointerdown 冒泡不到
// 浮层——点击（非滚动手势）经对话流 click 关闭由 ChatScreen 装配层 wire（本组件只管
// Esc 与把手，职责单点）。
function onKeydown(e: KeyboardEvent): void {
  // 候选键盘导航优先（↑↓/Enter/Esc 同一路径；open 态 Esc = 关候选不关浮层）；
  // Enter 选中回传 picked → 与点击同一 pickCandidate 单点（剥符 + chip 插入 + commit）
  const candidateResult = candidate.onKeydown(e)
  if (candidateResult.consumed) {
    e.preventDefault()
    if (candidateResult.picked) pickCandidate(candidateResult.picked)
    return
  }
  if (e.key === 'Escape') {
    e.stopPropagation()
    closeSheet()
    return
  }
  // Enter 发送（§9.2.5/§16-9 物理键盘；Shift+Enter 换行由 dom-core 编辑器内消化不冒泡到
  // 此；组合态不发送——dom-core composing guard 已挡，isComposing 双保险）。仅编辑器内
  // Enter 发送：按钮聚焦的 Enter 交给按钮自身 click 语义（防双投）；hasInput 门槛与发送钮同源。
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    if (send.askLocked.value) return // form ask 在场（§9.2.4-2）：Enter 不发送
    const target = e.target
    if (!(target instanceof HTMLElement) || !target.isContentEditable) return
    if (!send.hasInput.value) return
    e.preventDefault()
    void send.onSend()
  }
}
// 全局 Esc（spec §9.2.5「Esc 同样收起」——焦点不在浮层内时也收起；候选 open 态优先关候选）
function onDocKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return
  if (candidate.state.value === 'open') return
  closeSheet()
}
onMounted(() => document.addEventListener('keydown', onDocKeydown, true))
onBeforeUnmount(() => document.removeEventListener('keydown', onDocKeydown, true))
/**
 * 候选选中（点击与 Enter 同一选中路径）：既有 chip 通路插入 badge（命令 insertSlashChip /
 * 技能 insertSkillChip——getSegments 序列化 taiji-skill 标记、回显、随光标移动删除全由
 * dom-core chip 机制承载）。触发 query 的清除 = 先删触发 token 再插 chip；
 * 状态先收口（commit）再动 DOM——剥符的 setText 会触发 reportInput('')，open 态会被
 * 判 closed，随后的 commit 就成表外转移（closed→committed fail-fast throw，点击选中必炸）；
 * committed 态 reportInput 不再转移（closed 分支只对 open），chip 插入照常。
 */
function pickCandidate(item: CandidateItem): void {
  const comp = input.value
  if (!comp) return
  const text = comp.getText()
  const trig = candidate.trigger.value ?? '/'
  const q = candidate.query.value ?? ''
  const needle = trig + q
  candidate.commit(item)
  const start = text.lastIndexOf(needle)
  if (start >= 0) {
    const next = text.slice(0, start) + text.slice(start + needle.length)
    comp.setText(next)
  }
  if (item.kind === 'skill') {
    comp.insertSkillChip(item.name)
  } else if (item.kind === 'command') {
    comp.insertSlashChip(item.name)
  } else if (item.kind === 'session') {
    // 会话候选（# 触发）：session chip（session 段 {sessionId, label}——dom-core 专用
    // chip，序列化走 session segment 精确语义）
    comp.insertSessionChip(findSessionIdByLabel(item.name) ?? '', item.name)
  } else {
    // 子代理候选（@ 触发）：subagent chip（subagent 段 {subagentId, slug}——D1 裁决
    // @ = 子代理指令的精确段语义）
    comp.insertSubagentChip(item.id ?? item.name, item.name)
  }
  candidate.commit(item)
}

// ── 发送编排（useComposerSend 共享；输入源 = ComposerInput 实例）────────────
const sendInput = computed(() => ({
  getSegments: () => input.value?.getSegments() ?? [],
  clearInput: () => {
    input.value?.clear()
    setDraft(props.sessionId, '')
  },
  restore: (segments: Parameters<NonNullable<typeof input.value>['setSegments']>[0]) => {
    input.value?.setSegments(segments)
  },
}))
const sendInputRef = ref<ComposerSendInputSource>(sendInput.value)
watch(sendInput, (v) => {
  sendInputRef.value = v
})
const send = useComposerSend(computed(() => props.sessionId), sendInputRef, timing, computed(() => props.askLock === true))

/** 发送位禁用（仅 send 分支；stop 分支容器保持正常底——停止恒可点）——容器 --surface-2 底 + dim 图标联动（Wave-C demo 形态） */
const sendGroupDisabled = computed(() => !send.showStop.value && (send.askLocked.value || !send.hasInput.value))

// hasInput 报告（ComposerInput @input 驱动按钮态）
function reportInput(text: string): void {
  onInputChange(text)
  send.reportHasInput(text.trim() !== '')
  // 候选触发判定（G5）：光标前文本近似 = 全文（移动端主路径 caret 在末尾；mid-string
  // 编辑的近似登记设计修订）。空格后 `/` 不触发（spec §21.2 本轮不实现）。
  candidate.onInputChanged(text)
}

// 注入消费（浮层打开态：取消回填进输入框光标处——insertTextAtCursor 语义）
function consumePendingInjection(): void {
  const pending = composerInjectionStore.pendingInjection.value
  const comp = input.value
  if (!pending || !comp) return
  if (pending.target !== 'current' || pending.sessionId !== props.sessionId) return
  if (!pending.text) return
  comp.insertTextAtCursor(pending.text)
  composerInjectionStore.clearInjection()
}
watch(composerInjectionStore.pendingInjection, consumePendingInjection)

let cleanupInjection: (() => void) | null = null
onMounted(() => {
  cleanupInjection = watch(composerInjectionStore.pendingInjection, consumePendingInjection).stop
  consumePendingInjection()
})
onBeforeUnmount(() => {
  cleanupInjection?.()
})
</script>


<template>
  <div class="fixed inset-0 z-40" data-testid="mobile-input-overlay">
    <!-- 上半屏：透明 + pointer-events none（对话流保持可滚动、点击收起由对话流侧 wire） -->
    <div class="pointer-events-none absolute inset-x-0 top-0 h-[55dvh]" aria-hidden="true" />
    <!-- 下半屏面板（约 45dvh）；紧凑态收窄把手区/输入区间距（§14.2 浮层侧消费） -->
    <div
      class="absolute inset-x-0 bottom-0 flex h-[45dvh] flex-col rounded-t-xl border-t border-[var(--border)] bg-surface pb-[var(--safe-area-bottom)]"
      :class="inputCompact ? 'input-region-compact' : ''"
      :data-compact="inputCompact"
      data-testid="mobile-input-overlay-panel"
      @keydown="onKeydown"
    >
      <!-- 把手（taste:allow-native-button：拖拽把手语义，Button 基座无把手形态）；紧凑态变矮 -->
      <button
        type="button"
        class="mx-auto w-10 rounded-full bg-bg-active"
        :class="inputCompact ? 'mt-0.5 h-3' : 'mt-1 h-5'"
        :aria-label="t('mobile.composer.closeOverlay')"
        data-testid="mobile-input-overlay-handle"
        @click="closeSheet()"
      />
      <!-- 发送失败内联错误行（D6；浮层内失败可重试可见） -->
      <p
        v-if="send.sendFailed.value"
        class="px-3 pt-1 text-xs text-neutral-fg"
        role="alert"
        data-testid="mobile-overlay-send-error"
      >
        {{ t('mobile.composer.sendFailed') }}
      </p>
      <!-- 输入框（120px 高度上限，超过内部滚动）；紧凑态水平/顶部间距收窄 -->
      <div class="min-h-0 flex-1 overflow-y-auto" :class="inputCompact ? 'px-2 pt-0.5' : 'px-3 pt-1'">
        <div class="rounded-lg border border-[var(--border)] bg-bg-input px-3 py-2">
          <ComposerInput
            ref="input"
            :session-id="sessionId"
            :placeholder="placeholderText"
            data-testid="mobile-input-overlay-editor"
            @input="reportInput"
          />
          <!-- 附件 badge 行（P2-22 §10.11：输入框内 badge 图标+文件名+右侧 x；与 tray 同源
               per-session Map，点 x 移除；上传中转圈、失败警示同 tray 语义。单行横滚形态
               ——紧凑态仅收窄 gap 与每条 badge 文件名占宽，形态不变） -->
          <div
            v-if="attachments.length > 0"
            class="flex overflow-x-auto"
            :class="inputCompact ? 'gap-0.5 pt-0.5' : 'gap-1 pt-1'"
            data-testid="mobile-input-attachments"
          >
            <AttachmentBadge
              v-for="a in attachments"
              :key="a.id"
              :entry="a"
              :compact="inputCompact"
              testid-prefix="mobile-input-attachment"
              @remove="onRemoveAttachment"
            />
          </div>
        </div>
        <!-- 附件 tray + 合成附件入口（r2-s3 G6：浮层底部行；与折叠态同源 per-session Map） -->
        <div class="flex items-center gap-2 px-3 pt-1">
          <AttachmentTray v-if="attachmentCount > 0" class="min-w-0 flex-1 px-0" :session-id="sessionId" />
          <!-- taste:allow-native-button 浮层合成附件钮（同 meta 行形态） -->
          <button
            type="button"
            class="relative flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-neutral-mid hover:text-neutral-fg"
            data-testid="mobile-overlay-attach"
            :aria-label="t('mobile.attachment.attach')"
            @click="openAttachPicker()"
          >
            <Paperclip class="size-4" />
            <span
              v-if="attachmentCount > 0"
              class="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-accent px-0.5 text-[10px] text-white"
              data-testid="mobile-overlay-attach-badge"
            >{{ attachmentCount }}</span>
          </button>
        </div>
        <!-- 候选面板（G5）：位于输入框下方、底部按钮上方；↑↓/Enter/Esc 与点击同路径 -->
        <CandidatePanel
          v-if="candidate.state.value === 'open'"
          class="mt-1"
          :items="candidate.filtered.value"
          :highlighted="candidate.highlighted.value"
          :panel-testid="'mobile-overlay-candidates'"
          @pick="pickCandidate"
        />
      </div>
      <!-- 底部单行：/#@ 快捷符（左侧，demo 形态）+ split 发送位（spec §9.2.5 浮层底部单行；
           无顶部工具栏）。快捷符可点（S2-F15）：注入触发符并把候选面板打开到对应通道；
           Wave-C：间距对齐 4 的倍数（紧凑态 0.5 档升 1 档）；发送位与收起态同款容器
           （send 左 caret 右 + 1px 分隔线，disabled --surface-2 底 + dim 图标）。 -->
      <div class="flex items-center" :class="inputCompact ? 'gap-1 px-1 py-1' : 'gap-1 px-2 py-1'">
        <!-- taste:allow-native-button：快捷符注入键（保持 span 语义形态，原生 button 禁令例外） -->
        <button type="button" class="flex h-11 min-w-11 items-center justify-center px-1 text-sm text-neutral-fg-3 outline-none" data-testid="mobile-overlay-slash" :aria-label="t('mobile.overlay.quickSlash')" @click="quickTrigger('/')">/</button>
        <!-- taste:allow-native-button：同上（快捷符注入键，span 形态语义） -->
        <button type="button" class="flex h-11 min-w-11 items-center justify-center px-1 text-sm text-neutral-fg-3 outline-none" data-testid="mobile-overlay-hash" :aria-label="t('mobile.overlay.quickHash')" @click="quickTrigger('#')">#</button>
        <!-- taste:allow-native-button：同上（快捷符注入键，span 形态语义） -->
        <button type="button" class="flex h-11 min-w-11 items-center justify-center px-1 text-sm text-neutral-fg-3 outline-none" data-testid="mobile-overlay-at" :aria-label="t('mobile.overlay.quickAt')" @click="quickTrigger('@')">@</button>
        <span class="min-w-0 flex-1" />
        <!-- 发送位容器（Wave-C，与收起态同款）：同底色 + 1px 分隔线；disabled 态 --surface-2 底
             + dim 图标（非 accent 半透明）；端角子元素控制（不用 overflow-hidden——菜单浮层弹出容器外） -->
        <div
          class="flex shrink-0 items-center rounded-lg border border-[var(--border)]"
          :class="sendGroupDisabled ? 'border-transparent bg-[var(--surface-2)]' : 'bg-bg-input'"
          data-testid="mobile-overlay-send-group"
        >
          <Button
            v-if="send.showStop.value"
            variant="default"
            size="icon-44"
            class="rounded-l-lg rounded-r-none"
            data-testid="mobile-overlay-stop"
            :aria-label="send.stopTarget.value === 'compacting' ? t('mobile.composer.stopCompacting') : t('mobile.composer.stop')"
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
            data-testid="mobile-overlay-send"
            :disabled="sendGroupDisabled"
            :aria-label="send.queueBadge.value ? t('mobile.composer.queueSend') : t('mobile.composer.send')"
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
  </div>
</template>
