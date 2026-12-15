<script setup lang="ts">
// InputOverlay —— 停靠式输入面板（mobile-redesign §4 方案 A 重做，前身半屏浮层 G4）。
//
// 几何：壳根内 `absolute bottom-0`（App.vue 壳根高度 = --shell-viewport-h）——安卓
// interactive-widget=resizes-content 与 iOS 变量两条路殊途同归，面板贴在键盘上方；
// 高度随内容（编辑器单行起步六行封顶 + 候选 max-h），不再 45dvh 定高。面板上方
// veil 轻遮罩（--scrim-veil）盖住对话流，点遮罩收层（取代旧「点对话流 tap 收起」
// 监听——遮罩在场时对话流不可直达，双通道冗余已删）。Sheet 同款层级语言：
// --m-radius-sheet 顶圆角 + bg-bg-elevated + 上抛阴影 + --m-sheet-max 限高。
//
// 收回入口：dock-top 行 44px 收起钮（chevron-down）；发送成功自动收层（composer-send
// 成功路径 closeSheet，失败保留错误行可重试）；Esc 保留（候选 open 态先关候选）。
//
// 候选：浮在输入框上方（桌面 CommandPopover 位置语义）；@ 数据面 = 本会话全量
// subagent records + 固定「新建子代理…」尾项（桌面 buildSubagentCandidates 同语义；
// 空串 subagentId chip 经发送链自动建子代理——桌面同款，动作真实存在非置灰）；
// / 数据面 = pi 命令 + registry 技能（config.getGlobalSkills/getProjectSkills——桌面
// CommandPopover panel 态同源，pi getCommands 的 skill 项滞后快照已剔除）；
// 触发检测 = caret-based（ComposerInput getTextBeforeCursor → dom-core
// textBeforeCursorFromEl；无光标程序化写入回退全文，桌面程序化兜底同语义）。
//
// 草稿：ComposerInput 输入即写草稿表（onInputChange → setDraft）；再开恢复同一草稿
// （ComposerInput 挂载时 setSegments 回填）。附件链 / TimingMenu / askLock 语义不变。
import { computed, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@taiji/ui'
import { ComposerInput, ComposerInputDepsKey } from '@taiji/ui/features/composer'
import type { ComposerInputDeps } from '@taiji/ui/features/composer'
import { AtSign, ChevronDown, Clock, Hash, Paperclip, Send, Slash, Square } from '@lucide/vue'
import { getGlobalSkills, getProjectSkills } from '@taiji/core/transport/api/domains/config'
import type { HandleImagePasteResult } from '@taiji/dom-core/composer/input'
import { segmentsToText, splitCompositeModelId, type SkillInfo } from '@taiji/shared'
import { attachmentsOf, removeAttachment } from '../shell/attachments'
import { enqueueUpload } from './attachment-upload'
import { openAttachPicker as openAttachPickerShared } from './attach-picker'
import AttachmentBadge from './AttachmentBadge.vue'
import AttachmentTray from './AttachmentTray.vue'
import { closeSheet, openSheet } from '../shell/sheet-manager'
import { draftOf, setDraft } from '../shell/sessions-runtime'
import { composerInjectionStore, fetchSessionCommands, liveStateOf, sessionList } from '../shell/app-runtime'
import { subagentRecordsOf } from '../shell/subagent-records'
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

// 占位文案提示浮层可供性（快捷符 / # @ 在场提示）：locales 归 Wave-A 批次，
// 本批组件内双语默认值承载（与收起态 Composer 同一口径）；Wave-A 落 locale 后可切回 t()。
const placeholderText = computed(() =>
  locale.value.startsWith('zh') ? '点此输入消息，支持 / # @' : 'Tap to type, supports / # @',
)

// ── 附件（r2-s3 G6：浮层合成附件入口——与折叠态同 tray 同源，spec §10.13）────
const attachments = computed(() => attachmentsOf(props.sessionId).value)
const attachmentCount = computed(() => attachments.value.length)

// 紧凑态消费（P2-B 收尾）：读 shell/input-compactness 模块级单值（#118）——测量在
// ChatScreen，浮层不在其子树，经同一模块 ref 共享；中段区间距收窄 + badge 文件名收窄，
// 面板根带 data-compact/input-region-compact 锚点（与 footer 同名锚点形态）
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

// ── dock-top 模型 chip（demo 形态：与收起钮同一行）───────────────────────────
// 模型短名：liveState 复合串 "provider/modelId" 尾段（与收起态 Composer 同构拆段口径）。
const modelShortName = computed(() => {
  const v = liveStateOf(props.sessionId)?.modelId
  return v ? splitCompositeModelId(v).modelId : null
})

// ── 草稿链 ──────────────────────────────────────────────────────────────────
// 挂载 = 恢复草稿到输入框（聚焦到草稿末尾）；卸载 = 输入即写已保证草稿在 store。
const pendingCommands = ref<Array<{ name: string; description?: string; source: string }>>([])
// registry 技能（/ 通道数据面对齐桌面：pi getCommands 的 skill 项是滞后快照，桌面
// CommandPopover panel 态已剔除改 registry 源——mobile 同判同源，core config 域 RPC
// 对移动壳可达（桌面 useGlobalSkills/useProjectSkills 消费同一 transport API）。
const registrySkills = ref<SkillInfo[]>([])

/** 内部命令过滤（`__` 前缀 = host 内部命令不可见；桌面 internal-command-filter 同约定） */
function isInternalName(name: string): boolean {
  return name.startsWith('__')
}

/** registry 技能拉取：global ∪ project（按 cwd 分区；name 去重——桌面 buildSkillCandidates 同口径）。
 *  独立数据源 Promise.allSettled（全局/项目任一失败不拖垮另一路，失败路静默空表）。 */
async function loadRegistrySkills(): Promise<void> {
  const cwd = sessionList.value.find((s) => s.id === props.sessionId)?.cwd ?? null
  const [global, project] = await Promise.allSettled([
    getGlobalSkills(),
    cwd === null ? Promise.resolve<SkillInfo[]>([]) : getProjectSkills(cwd),
  ])
  if (global.status === 'rejected') console.warn('[input-overlay] getGlobalSkills failed:', global.reason)
  if (project.status === 'rejected') console.warn('[input-overlay] getProjectSkills failed:', project.reason)
  const seen = new Set<string>()
  const merged: SkillInfo[] = []
  for (const result of [global, project]) {
    if (result.status !== 'fulfilled') continue
    for (const s of result.value) {
      if (seen.has(s.name)) continue
      seen.add(s.name)
      merged.push(s)
    }
  }
  registrySkills.value = merged
}

// 候选数据源（动态来源，壳层零写死枚举）：命令 = session.getCommands（pi 真源 command 项，
// skill 项剔除——滞后快照由 registry 源承接）；技能 = registry globalSkills∪projectSkills；
// 会话 = sessionList 投影；子代理 = subagent-records 全量（桌面 @ 通道全量口径，非仅
// running）+ 固定「新建子代理…」尾项（pinned）。
const candidateItems = computed<CandidateItem[]>(() => {
  const fromCommands: CandidateItem[] = pendingCommands.value
    .filter((c) => c.source !== 'skill' && !isInternalName(c.name))
    .map((c) => ({ name: c.name, kind: 'command' as const, description: c.description }))
  const fromSkills: CandidateItem[] = registrySkills.value
    .filter((s) => !isInternalName(s.name))
    .map((s) => ({ name: s.name, kind: 'skill' as const, description: s.description }))
  const fromSessions: CandidateItem[] = sessionList.value.map((s) => ({
    name: s.label,
    kind: 'session' as const,
    id: s.id,
    description: s.cwd,
  }))
  // 全量 records（桌面 buildSubagentCandidates 同口径）：slug 缺省兜底 subagentId；
  // 副行 = agent（缺省 direct）· status（桌面 subText 同构）
  const fromSubagents: CandidateItem[] = subagentRecordsOf(props.sessionId).map((r) => ({
    name: r.slug || r.subagentId,
    kind: 'subagent' as const,
    id: r.subagentId,
    description: [r.agent || 'direct', r.status].filter(Boolean).join(' · '),
  }))
  const newSubagent: CandidateItem = { name: t('mobile.candidate.newSubagent'), kind: 'subagent', pinned: true }
  return [...fromCommands, ...fromSkills, ...fromSessions, ...fromSubagents, newSubagent]
})

/** label → sessionId（# 会话候选 chip 组装；sessionList 投影内查——同 label 取首个，与行展示同源） */
function findSessionIdByLabel(label: string): string | undefined {
  return sessionList.value.find((s) => s.label === label)?.id
}
const candidate = useCandidate(candidateItems)

/** 快捷符注入（S2-F15）：末尾（无尾空格则补一个）追加触发符——追加后 setText 落尾光标，
 *  caret 检测开启对应通道的候选面板。 */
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
  // 候选数据源主动拉（broadcast 时序竞争规则的主动拉取模式）：命令清单 + registry 技能
  fetchSessionCommands(props.sessionId)
    .then((list) => {
      pendingCommands.value = list
    })
    .catch((e) => {
      console.warn('[input-overlay] getCommands failed:', e)
      pendingCommands.value = []
    })
  void loadRegistrySkills()
})

// 切会话恢复目标草稿（§9.2.7）——watch 补挂载后切换形态（挂载时序由上方 onMounted 承接）
watch(
  () => props.sessionId,
  (sid) => {
    const comp = input.value
    if (!comp) return
    const segments = draftOf(sid)
    comp.setSegments(segments)
    send.reportHasInput(segmentsToText(segments).trim() !== '')
    void loadRegistrySkills()
  },
)

// 输入即写草稿（P1-3 草稿 segments 化）：存 getSegments 快照（chip 段随存，收起/重开/
// 发送全链同一形态）；文本入参仅作候选触发判定用（reportInput 侧），不落草稿。
function onInputChange(_text: string): void {
  setDraft(props.sessionId, input.value?.getSegments() ?? [])
}

// ── 关闭交互 ────────────────────────────────────────────────────────────────
// Esc 收层（候选 open 态先关候选）；veil 点击收层（上方遮罩 = 对话流区的收回入口，
// 取代旧「点对话流 tap」监听——遮罩在场时对话流不可直达，双通道冗余已删）。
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
  // Enter 发送（物理键盘；Shift+Enter 换行由 dom-core 编辑器内消化不冒泡到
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
// 全局 Esc（焦点不在浮层内时也收起；候选 open 态优先关候选）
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
 * 状态恰一次收口（commit）在动 DOM 之前；DOM 写回声不进候选状态机（pickingGuard，
 * docs/todo/input-overlay-subagent-pick-illegal-transition.md 定案）：chip 插入后的
 * onChanged → reportInput 是程序化回声而非用户输入——剥符 setText 与插 chip 的序列化
 * 文本仍以触发符开头（如 slash chip → '/name'），若照常消费会 committed→open 幻象重开
 * 面板；guard 为同步重入哨（无时间窗，ADR-0190 合规）。
 */
let pickingGuard = false
function pickCandidate(item: CandidateItem): void {
  const comp = input.value
  if (!comp) return
  const text = comp.getText()
  const trig = candidate.trigger.value ?? '/'
  const q = candidate.query.value ?? ''
  const needle = trig + q
  candidate.commit(item)
  pickingGuard = true
  try {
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
    } else if (item.pinned) {
      // 「新建子代理…」固定尾项（桌面 CommandPopover 同语义）：subagentId 空串 + 占位 slug
      // chip——发送链 core useChat 对空 subagentId 自动生成 slug（占位文案不可作 id），
      // 新建动作真实可达非置灰
      comp.insertSubagentChip('', t('mobile.candidate.newSubagentPlaceholder'))
    } else {
      // 子代理候选（@ 触发）：subagent chip（subagent 段 {subagentId, slug}——D1 裁决
      // @ = 子代理指令的精确段语义）
      comp.insertSubagentChip(item.id ?? item.name, item.name)
    }
  } finally {
    pickingGuard = false
  }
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

/** 发送位禁用（仅 send 分支；stop 分支容器保持正常底——停止恒可点）——容器 --surface-2 底 + dim 图标联动 */
const sendGroupDisabled = computed(() => !send.showStop.value && (send.askLocked.value || !send.hasInput.value))

// hasInput 报告（ComposerInput @input 驱动按钮态）
function reportInput(text: string): void {
  onInputChange(text)
  send.reportHasInput(text.trim() !== '')
  if (pickingGuard) return // 选中链 DOM 写回声不进候选状态机（程序化回声非用户输入）
  // 候选触发判定（caret-based，mobile-redesign §4）：光标前文本（ComposerInput
  // getTextBeforeCursor → dom-core textBeforeCursorFromEl，选区折叠 + 光标所在文本节点）。
  // 无光标形态（程序化写入 / 测试直写 DOM）回退全文——桌面 detectSlashTrigger 程序化
  // 兜底同语义，非时间补偿。
  candidate.onInputChanged(input.value?.getTextBeforeCursor() ?? text)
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
  <!-- 壳根内停靠（App.vue 壳根 relative + height: var(--shell-viewport-h)）：根容器填满壳根，
       veil 吃掉面板上方全部空间（含页头），面板贴底随内容生长 -->
  <div class="absolute inset-0 z-40 flex flex-col" data-testid="mobile-input-overlay">
    <!-- veil 轻遮罩（--scrim-veil，比 Sheet 模态遮罩淡——对话流可辨，点即收层） -->
    <div
      class="min-h-0 flex-1 bg-[var(--scrim-veil)]"
      data-testid="mobile-overlay-veil"
      @click="closeSheet()"
    />
    <!-- 面板（Sheet 同款层级语言：16px 顶圆角 + bg-elevated + 上抛阴影 + --m-sheet-max 限高）；
         紧凑态收窄中段间距（§14.2 浮层侧消费） -->
    <div
      class="flex max-h-[var(--m-sheet-max)] flex-col rounded-t-[var(--m-radius-sheet)] border-t border-[var(--border-strong)] bg-bg-elevated pb-[calc(8px+var(--safe-area-bottom))] shadow-[0_-8px_24px_rgba(0,0,0,0.18)]"
      :class="inputCompact ? 'input-region-compact' : ''"
      :data-compact="inputCompact"
      data-testid="mobile-input-overlay-panel"
      @keydown="onKeydown"
    >
      <!-- dock-top：44px 收起钮 + 模型 chip（demo 形态同一行） -->
      <div class="flex items-center gap-1 px-2 pt-1.5">
        <!-- taste:allow-native-button 收起钮（icon-only 形态，Button 基座 icon 档热区 44 但视觉重，demo 形态为轻量圆钮） -->
        <button
          type="button"
          class="flex size-11 shrink-0 items-center justify-center rounded-full text-neutral-mid hover:text-neutral-fg"
          data-testid="mobile-overlay-collapse"
          :aria-label="t('mobile.composer.closeOverlay')"
          @click="closeSheet()"
        >
          <ChevronDown class="size-5" />
        </button>
        <!-- taste:allow-native-button 模型 chip（menuitem 形态 + truncate span，同收起态 meta 行） -->
        <button
          type="button"
          class="flex h-8 min-w-0 items-center gap-1 rounded-full border border-[var(--border-strong)] px-2.5 text-[length:var(--m-text-sub)] text-neutral-fg"
          data-testid="mobile-overlay-model-chip"
          :title="t('mobile.composer.modelChipTitle')"
          @click="openSheet('model')"
        >
          <span class="max-w-40 truncate">{{ modelShortName ?? t('mobile.composer.modelUnknown') }}</span>
        </button>
        <span class="min-w-0 flex-1" />
      </div>
      <!-- 中段（限高内滚动：候选 + 编辑器 + 附件，超出内滚不撑破面板） -->
      <div class="min-h-0 flex-1 overflow-y-auto" :class="inputCompact ? 'px-2' : 'px-3'">
        <!-- 发送失败内联错误行（D6；浮层内失败可重试可见） -->
        <p
          v-if="send.sendFailed.value"
          class="pt-1 text-xs text-neutral-fg"
          role="alert"
          data-testid="mobile-overlay-send-error"
        >
          {{ t('mobile.composer.sendFailed') }}
        </p>
        <!-- 候选面板（G5）：浮在输入框上方（桌面 CommandPopover 位置语义）；↑↓/Enter/Esc 与点击同路径 -->
        <CandidatePanel
          v-if="candidate.state.value === 'open'"
          class="mt-1.5"
          :items="candidate.filtered.value"
          :highlighted="candidate.highlighted.value"
          :panel-testid="'mobile-overlay-candidates'"
          @pick="pickCandidate"
        />
        <!-- 输入盒（demo .editor：radius-card + border-strong + bg-input；内距由
             ComposerInput density=mobile 自带——去旧第二层外包内距） -->
        <div class="mt-1.5 rounded-[var(--radius-card)] border border-[var(--border-strong)] bg-bg-input">
          <ComposerInput
            ref="input"
            density="mobile"
            :session-id="sessionId"
            :placeholder="placeholderText"
            data-testid="mobile-input-overlay-editor"
            @input="reportInput"
          />
          <!-- 附件 badge 行（P2-22 §10.11：输入盒内 badge 图标+文件名+右侧 x；与 tray 同源
               per-session Map，点 x 移除；上传中转圈、失败警示同 tray 语义。单行横滚形态） -->
          <div
            v-if="attachments.length > 0"
            class="flex overflow-x-auto px-2 pb-2"
            :class="inputCompact ? 'gap-0.5' : 'gap-1'"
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
        <!-- 附件 tray（与折叠态同组件同源；合成入口在 dock-bottom 回形针钮） -->
        <AttachmentTray v-if="attachmentCount > 0" class="mt-1.5 min-w-0 px-0" :session-id="sessionId" />
      </div>
      <!-- dock-bottom：/ # @ 带 border chip 钮（demo .qk：36px 高圆角胶囊 + 图标 + 文案，
           激活态 accent-soft = 对应通道候选面板在场）+ 回形针 36px + split 发送位（36px） -->
      <div class="flex items-center" :class="inputCompact ? 'gap-1 px-2 pt-1.5' : 'gap-1.5 px-3 pt-2'">
        <!-- taste:allow-native-button 快捷符注入键（带通道候选在场激活态） -->
        <button
          type="button"
          class="flex h-9 min-w-11 items-center justify-center gap-1 rounded-full border px-2.5 text-[length:var(--m-text-callout)] font-semibold"
          :class="candidate.state.value === 'open' && candidate.trigger.value === '/'
            ? 'border-accent bg-[var(--accent-soft)] text-accent'
            : 'border-[var(--border-strong)] text-neutral-fg'"
          data-testid="mobile-overlay-slash"
          :aria-label="t('mobile.overlay.quickSlash')"
          @click="quickTrigger('/')"
        >
          <Slash class="size-3.5" />
          <span>{{ t('mobile.candidate.groupCommands') }}</span>
        </button>
        <!-- taste:allow-native-button 同上（# 通道） -->
        <button
          type="button"
          class="flex h-9 min-w-11 items-center justify-center gap-1 rounded-full border px-2.5 text-[length:var(--m-text-callout)] font-semibold"
          :class="candidate.state.value === 'open' && candidate.trigger.value === '#'
            ? 'border-accent bg-[var(--accent-soft)] text-accent'
            : 'border-[var(--border-strong)] text-neutral-fg'"
          data-testid="mobile-overlay-hash"
          :aria-label="t('mobile.overlay.quickHash')"
          @click="quickTrigger('#')"
        >
          <Hash class="size-3.5" />
          <span>{{ t('mobile.candidate.groupSessions') }}</span>
        </button>
        <!-- taste:allow-native-button 同上（@ 通道） -->
        <button
          type="button"
          class="flex h-9 min-w-11 items-center justify-center gap-1 rounded-full border px-2.5 text-[length:var(--m-text-callout)] font-semibold"
          :class="candidate.state.value === 'open' && candidate.trigger.value === '@'
            ? 'border-accent bg-[var(--accent-soft)] text-accent'
            : 'border-[var(--border-strong)] text-neutral-fg'"
          data-testid="mobile-overlay-at"
          :aria-label="t('mobile.overlay.quickAt')"
          @click="quickTrigger('@')"
        >
          <AtSign class="size-3.5" />
          <span>{{ t('mobile.candidate.groupSubagents') }}</span>
        </button>
        <span class="min-w-0 flex-1" />
        <!-- taste:allow-native-button 合成附件钮（36px 圆形 + 数量角标，demo .iconbtn 形态） -->
        <button
          type="button"
          class="relative flex size-9 shrink-0 items-center justify-center rounded-full border border-[var(--border-strong)] text-neutral-mid hover:text-neutral-fg"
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
        <!-- 发送位容器（36px 档，demo .sendbtn 圆角 10px）：同底色容器 + 1px 分隔线；
             disabled 态 --surface-2 底 + dim 图标（非 accent 半透明）；端角子元素控制
             （不用 overflow-hidden——TimingMenu 浮层弹出容器外） -->
        <div
          class="flex shrink-0 items-center rounded-[10px] border border-[var(--border)]"
          :class="sendGroupDisabled ? 'border-transparent bg-[var(--surface-2)]' : 'bg-bg-input'"
          data-testid="mobile-overlay-send-group"
        >
          <Button
            v-if="send.showStop.value"
            variant="default"
            size="icon-36"
            class="rounded-l-[10px] rounded-r-none"
            data-testid="mobile-overlay-stop"
            :aria-label="send.stopTarget.value === 'compacting' ? t('mobile.composer.stopCompacting') : t('mobile.composer.stop')"
            @click="send.onStop()"
          >
            <Square class="size-4" />
          </Button>
          <Button
            v-else
            variant="default"
            size="icon-36"
            :class="[
              'relative rounded-l-[10px] rounded-r-none',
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
          <span class="h-5 w-px shrink-0 bg-[var(--border)]" aria-hidden="true" />
          <TimingMenu :session-id="sessionId" :timing="timing" :set-timing="setTiming" :disabled="send.askLocked.value" compact />
        </div>
      </div>
    </div>
  </div>
</template>
