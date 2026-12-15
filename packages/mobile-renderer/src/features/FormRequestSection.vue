<script setup lang="ts">
// FormRequestSection —— FormSheet 的 form 类请求节（form 帧 / legacy askUser / scheduleCreate
// 归一帧的自包含呈现与作答节；remote-use-mobile-v2 §6.5 FormSheet 泛化承接的 form 半）。
//
// 一题一屏 stepper（呈现按 mobile-redesign-demo §1 方案侧，语义对齐桌面 FormOverlay：
// states 壳持编辑态 + activeIdx 导航，切题不丢已输入）：分段进度条（段数 = 题数）+
// kicker「问题 n / N」+ 题型标签替代旧「Sheet 标题 + head 首题全文」双标题；底部操作条
// 常驻（sticky）。schedule 题维持只读回显形态（不可构造 → 未答 → 仅可取消）。
// 编码契约单点在 @taiji/ui/form-protocol 双壳共享（桌面 tab 逐题 / 移动一题一屏——呈现
// 真差异，编码/判定零副本）。
//
// legacy scheduleCreate draft 源包装为单 schedule 题直挂（桌面 FormOverlay.draftQuestion
// 同式），submit 回传扁平 ScheduleFormResult JSON；questions 源 submit 回传 FormAnswers
// JSON envelope。
//
// 交互语义（对齐桌面 FormOverlay / ChoiceQuestion）：
// - 单选点选普通选项自动前进下一题（无人工延迟；Other 选中不前进，聚焦卡内输入框）；
//   多选 / 文本题手动「下一题」；非末题按钮门 = 当前题已答，末题 = allAnswered。
// - 选项 Enter / Space 切换（IME 组合输入不拦截）；Tab 在问题间循环导航（多问时）。
// - Submit 门 allAnswered；取消按 allowCancel 显隐；提交禁用第二输入 = suspended prop
//   （§6.23 restart 提交挂起：对账完成前全节禁答）。
import { computed, nextTick, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button, Input, Textarea } from '@taiji/ui'
import type { ExtensionUIRequest } from '@taiji/core/transport/api/domains/extension'
import { isFormQuestion, onceCronToDate, type FormQuestion, type ScheduleDraft, type ScheduleQuestion } from '@zhushanwen/extension-protocol'
import { scheduleDraftOf } from '../shell/form-protocol'
import {
  OTHER_VALUE,
  draftToScheduleFormResult,
  encodeFormAnswers,
  initialQuestionState,
  isQuestionAnswered,
  isScheduleEchoReady,
  questionKey,
  scheduleEchoResult,
  type QuestionState,
} from '@taiji/ui/form-protocol'
import QuestionOption from './QuestionOption.vue'
import { useChoiceAnswer } from './use-choice-answer'

const props = defineProps<{
  /** 队首 form 类请求（undefined = 该节不渲染） */
  request?: ExtensionUIRequest
  /** §6.23 提交挂起（restart 重连对账完成前禁答） */
  suspended?: boolean
}>()

const emit = defineEmits<{
  /** 作答回传：questions 源 = FormAnswers JSON envelope；draft 源 = 扁平 ScheduleFormResult JSON */
  submit: [payload: { requestId: string; result: string }]
  /** 取消（App 侧转 respond(requestId, null) → select resolve undefined = cancelled） */
  cancel: [payload: { requestId: string }]
}>()

const { t } = useI18n()

// ── 挂载源分型（桌面 Panel.overlaySource 同式三分）────────────────────────

const legacyDraft = computed<ScheduleDraft | null>(() => {
  const req = props.request
  if (!req || req.scheduleCreate !== true) return null
  return scheduleDraftOf(req)
})

/** draft 检查失败留痕（正常路径不可达——runtime isScheduleDraft 预检后才产帧；移动壳不静默：
 *  cancel-only 卡片承接，请求方可得取消应答） */
watch(() => props.request, (req) => {
  if (req?.scheduleCreate === true && scheduleDraftOf(req) === null) {
    console.warn(`[FormRequestSection] scheduleCreate draft guard failed, cancel-only (requestId=${req.requestId})`)
  }
})

/** isFormQuestion 复核过滤后的问题集（滤除留痕对齐桌面 Panel 复核检查；draft 源不含问题） */
const questions = computed<FormQuestion[]>(() => {
  const req = props.request
  if (!req || req.form !== true || req.scheduleCreate === true) return []
  const raw = req.formQuestions ?? []
  const valid = raw.filter(isFormQuestion)
  const dropped = raw.length - valid.length
  if (dropped > 0) {
    console.warn(`[FormRequestSection] formQuestions guard dropped ${dropped}/${raw.length} (requestId=${req.requestId})`)
  }
  return valid
})

const isDraftMount = computed(() => props.request !== undefined && legacyDraft.value !== null)
/** draft 源包装为单 schedule 题（question 留空——题干按 schedule 类型本地化承担） */
const draftQuestion = computed<ScheduleQuestion | null>(() =>
  legacyDraft.value ? { type: 'schedule', question: '', initial: legacyDraft.value } : null,
)

/** 渲染问题集（draft 源 → 单 schedule 题；questions 源原样） */
const questionsList = computed<FormQuestion[]>(() =>
  isDraftMount.value && draftQuestion.value ? [draftQuestion.value] : questions.value,
)

/** 请求在场但无可渲染内容（空问题集 / draft 检查失败）：cancel-only 节，不静默吞帧 */
const showCancelOnly = computed(() => props.request !== undefined && !isDraftMount.value && questions.value.length === 0)
const allowCancel = computed(() => props.request?.allowCancel !== false)

// ── choice/text 答案状态（壳持有；问题集变化按 key 保留已输入）────────────────

const states = reactive<Record<string, QuestionState>>({})

watch(questionsList, (qs) => {
  for (const q of qs) {
    if (q.type === 'schedule') continue
    const key = questionKey(q)
    if (states[key] === undefined) states[key] = initialQuestionState()
  }
}, { immediate: true })

// ── stepper 导航（桌面 FormOverlay activeIdx 同语义）─────────────────────────

const activeIdx = ref(0)
const currentQuestion = computed(() => questionsList.value[activeIdx.value])
const isLastQuestion = computed(() => activeIdx.value >= questionsList.value.length - 1)

/** 新请求（requestId 变化）→ 回到首题 + 清空答案状态（桌面 FormOverlay 每请求新实例
 *  语义——FormSheet 常驻挂载组件实例跨请求存活，questionKey 相同的残留答案必须清，
 *  防 agent 重发修正版表单时用户直接提交非预期答案）。清空后就地重建（同一同步段内
 *  完成，无渲染拍间隙——后续 watch 与渲染读到的 states 恒为新请求的初始态）。 */
watch(() => props.request?.requestId, () => {
  activeIdx.value = 0
  for (const key of Object.keys(states)) delete states[key]
  for (const q of questionsList.value) {
    if (q.type === 'schedule') continue
    states[questionKey(q)] = initialQuestionState()
  }
})

function advanceToNext(): void {
  if (!isLastQuestion.value) activeIdx.value++
}

function goPrev(): void {
  if (activeIdx.value > 0) activeIdx.value--
}

/** 问题集收缩时导航位钳制（新请求经 requestId watch 归零，见上） */
watch(questionsList, (qs) => {
  if (activeIdx.value >= qs.length) activeIdx.value = Math.max(0, qs.length - 1)
})

/** 题干：schedule 题留空（draft 直挂）→ 本地化「新建定时任务」；其余 = 问题文本 */
const currentStem = computed(() => {
  const q = currentQuestion.value
  if (!q) return ''
  if (q.type === 'schedule' && !q.question) return t('extensionUI.scheduleCreateFormTitle')
  return q.question
})

/** 题型标签（kicker 右侧）：单选 / 多选 / 文本 / 定时任务 */
const typeLabel = computed(() => {
  const q = currentQuestion.value
  if (!q) return ''
  if (q.type === 'schedule') return t('mobile.formCard.typeSchedule')
  if (q.type === 'text' || (q.type === 'choice' && q.options.length === 0)) return t('mobile.formCard.typeText')
  return q.multi ? t('mobile.formCard.typeMulti') : t('mobile.formCard.typeChoice')
})

/** 进度段状态：当前段 on（实心 accent），已答段 done（55% accent），未答段 idle */
function segmentClass(q: FormQuestion, i: number): string {
  if (i === activeIdx.value) return 'bg-accent'
  return questionAnswered(q)
    ? 'bg-[color-mix(in_oklch,var(--accent)_55%,transparent)]'
    : 'bg-surface-hover'
}

// ── context 引用块折叠（demo §1 方案侧：4 行钳制 + 展开背景切换）────────────

const contextEl = ref<HTMLElement | null>(null)
const ctxExpanded = ref(false)
const ctxClamped = ref(false)
/** 溢出判定容差（demo 同值）：scrollHeight 超出可视高 2px 内不算溢出 */
const CTX_CLAMP_TOLERANCE_PX = 2

watch([activeIdx, () => currentQuestion.value?.context], async () => {
  ctxExpanded.value = false
  ctxClamped.value = false
  await nextTick()
  const el = contextEl.value
  ctxClamped.value = el !== null && el.scrollHeight > el.clientHeight + CTX_CLAMP_TOLERANCE_PX
}, { immediate: true })

// ── schedule 回显呈现（问题源 schedule 题 + legacy draft 源共用）────────────────

/** once 时刻人性化呈现（本地墙钟；还原失败回落原文），recurring 原文（cron/duration） */
const PAD_WIDTH = 2 // 本地墙钟两位补零（yyyy-MM-dd HH:mm 呈现）
function scheduleText(draft: ScheduleDraft): string {
  if (draft.kind === 'once') {
    const d = onceCronToDate(draft.schedule)
    if (d) {
      const pad = (n: number): string => String(n).padStart(PAD_WIDTH, '0')
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    }
  }
  return draft.schedule
}

// ── 已答判定 + Submit 门（桌面 FormOverlay.allAnswered 同语义）───────────────

/** 单题已答判定（共享判定 + schedule 回显可构造性折算） */
function questionAnswered(q: FormQuestion): boolean {
  return isQuestionAnswered(q, states[questionKey(q)], q.type === 'schedule' && isScheduleEchoReady(q))
}

const allAnswered = computed(() => questionsList.value.every(questionAnswered))
const isCurrentAnswered = computed(() => currentQuestion.value !== undefined && questionAnswered(currentQuestion.value))
/** 未答题数（禁用态 tooltip + 底部 caption 共用） */
const unansweredCount = computed(() => questionsList.value.filter((q) => !questionAnswered(q)).length)

/** 主按钮文案：含 schedule（draft 源或 schedule 题）=「创建任务」，否则「提交回答」 */
const submitLabel = computed(() =>
  questionsList.value.some((q) => q.type === 'schedule')
    ? t('extensionUI.scheduleCreateSubmit')
    : t('mobile.formCard.submitAnswers'),
)

/** 辅助提示（demo a-hint）：单选非末题 = 点选即前进说明；多选 = 手动前进指引（按末题/非末题
 *  带出主按钮动作词）；文本 / schedule / 单选末题不呈现 */
const hintText = computed(() => {
  const q = currentQuestion.value
  if (!q || q.type === 'schedule') return ''
  if (q.type === 'text' || (q.type === 'choice' && q.options.length === 0)) return ''
  if (q.multi) {
    return t('mobile.formCard.hintMultiChoose', { action: isLastQuestion.value ? submitLabel.value : t('common.next') })
  }
  return isLastQuestion.value ? '' : t('mobile.formCard.hintAdvance')
})

/** Submit：按挂载源构造应答形状（不可构造 = 门未过，按钮已禁用，此处再兜一道） */
function onSubmit(): void {
  const req = props.request
  if (!req || !allAnswered.value || props.suspended) return
  if (isDraftMount.value) {
    const draft = legacyDraft.value
    if (!draft) return
    const result = draftToScheduleFormResult(draft)
    if (result === null) return
    emit('submit', { requestId: req.requestId, result: JSON.stringify(result) })
    return
  }
  const answers = encodeFormAnswers(questions.value, states, (q: ScheduleQuestion) => {
    const result = scheduleEchoResult(q)
    return result === null ? null : JSON.stringify(result)
  })
  if (answers === null) return
  emit('submit', { requestId: req.requestId, result: JSON.stringify(answers) })
}

function onCancel(): void {
  const req = props.request
  if (req && !props.suspended) emit('cancel', { requestId: req.requestId })
}

// ── choice 作答交互（单选互斥 / 多选 toggle / Other 卡内展开；桌面 ChoiceQuestion 同语义）──

const { isOptionSelected, toggleOption, showOtherTab, showOtherInput, otherInputComp } = useChoiceAnswer(
  states,
  advanceToNext,
)

/** Other 输入框 Enter（IME 组合输入不拦截）：非末题前进下一题；末题全答则提交（桌面
 *  FormOverlay.onOtherEnter 同语义） */
function onOtherEnter(e: KeyboardEvent): void {
  if (e.isComposing) return
  if (!isLastQuestion.value) {
    advanceToNext()
  } else if (allAnswered.value) {
    onSubmit()
  }
}

/** Tab 在问题间循环导航（多问时生效；IME 组合输入中的 Tab 是候选词操作，不拦截——
 *  桌面 FormOverlay:181-190 同守护） */
function onTabKey(e: KeyboardEvent): void {
  if (e.isComposing) return
  const total = questionsList.value.length
  if (total <= 1) return
  e.preventDefault()
  activeIdx.value = e.shiftKey
    ? (activeIdx.value - 1 + total) % total
    : (activeIdx.value + 1) % total
}
</script>

<template>
  <div
    v-if="request"
    class="flex flex-col"
    data-testid="form-sheet-form-section"
    @keydown.tab="onTabKey"
  >
    <!-- cancel-only：空问题集 / draft 检查失败（不静默吞帧，请求方可得取消应答） -->
    <p v-if="showCancelOnly" class="pb-1 pt-1 text-[length:var(--m-text-sub)] text-neutral-mid" data-testid="form-sheet-form-empty">
      {{ t('mobile.formCard.emptyForm') }}
    </p>

    <!-- 一题一屏 stepper：分段进度条 + kicker（问题 n / N · 题型标签） -->
    <template v-else>
      <div v-if="questionsList.length > 1" class="flex gap-1 pt-1.5" data-testid="form-sheet-progress">
        <span
          v-for="(q, i) in questionsList"
          :key="questionKey(q)"
          class="h-[3px] flex-1 rounded-full transition-colors"
          :class="segmentClass(q, i)"
          :data-testid="`form-sheet-progress-seg-${i}`"
        />
      </div>
      <div class="flex items-baseline justify-between gap-2 pb-1 pt-2.5" data-testid="form-sheet-kicker">
        <span class="text-[length:var(--m-text-cap)] tracking-wide text-neutral-mid">
          {{ t('mobile.formCard.questionProgress', { current: activeIdx + 1, total: questionsList.length }) }}
        </span>
        <span class="text-[length:var(--m-text-cap)] tracking-wide text-neutral-mid" data-testid="form-sheet-question-type">
          {{ typeLabel }}
        </span>
      </div>

      <!-- 活跃题（一次只渲染一道；schedule 题渲染只读回显摘要） -->
      <div
        v-if="currentQuestion"
        class="flex flex-col"
        :data-testid="`form-sheet-question-${activeIdx}`"
      >
        <p
          class="pb-2 pt-1 text-[length:var(--m-text-body)] font-medium leading-[var(--m-leading-tight)] text-neutral-fg"
          data-testid="form-sheet-question-text"
        >
          {{ currentStem }}
        </p>

        <!-- context：左侧 2px 强调线引用块（4 行钳制 + 展开切换，demo §1 方案侧） -->
        <template v-if="currentQuestion.context">
          <p
            ref="contextEl"
            class="mb-2.5 rounded-r-sm border-l-2 border-accent bg-surface py-1.5 pl-3 pr-2.5 text-[length:var(--m-text-sub)] leading-[1.5] text-neutral-mid"
            :class="ctxExpanded ? '' : 'line-clamp-4'"
            data-testid="form-sheet-context"
          >
            {{ currentQuestion.context }}
          </p>
          <Button
            v-if="ctxClamped"
            variant="ghost"
            class="-mt-2 h-auto justify-start gap-0 px-0 pb-1.5 pt-0 text-[length:var(--m-text-cap)] text-accent"
            data-testid="form-sheet-context-toggle"
            @click="ctxExpanded = !ctxExpanded"
          >
            {{ ctxExpanded ? t('mobile.formCard.contextCollapse') : t('mobile.formCard.contextExpand') }}
          </Button>
        </template>

        <!-- choice：选项卡片（multi=复选 / 单选互斥）+ Other 卡片（选中在卡内展开输入框） -->
        <div v-if="currentQuestion.type === 'choice' && currentQuestion.options.length > 0" class="flex flex-col gap-2">
          <QuestionOption
            v-for="opt in currentQuestion.options"
            :key="opt.label"
            :multi="currentQuestion.multi"
            :label="opt.label"
            :description="opt.description"
            :selected="isOptionSelected(currentQuestion, opt.label)"
            :role="currentQuestion.multi ? 'checkbox' : 'radio'"
            :data-testid="`form-sheet-option-${opt.label}`"
            @toggle="toggleOption(currentQuestion, opt.label)"
          />
          <QuestionOption
            v-if="showOtherTab(currentQuestion)"
            :multi="currentQuestion.multi"
            :label="t('extensionUI.other')"
            :selected="isOptionSelected(currentQuestion, OTHER_VALUE)"
            :role="currentQuestion.multi ? 'checkbox' : 'radio'"
            :data-testid="`form-sheet-option-${OTHER_VALUE}`"
            @toggle="toggleOption(currentQuestion, OTHER_VALUE)"
          >
            <Input
              v-if="showOtherInput(currentQuestion)"
              ref="otherInputComp"
              v-model="states[questionKey(currentQuestion)].otherText"
              class="col-span-2 mt-2.5"
              :placeholder="t('extensionUI.inputPlaceholder')"
              data-testid="form-sheet-other-input"
              @click.stop
              @keydown.enter.stop="onOtherEnter"
              @keydown.space.stop
            />
          </QuestionOption>
        </div>

        <!-- text / 空 options 退化 choice：自由文本 -->
        <Textarea
          v-else-if="currentQuestion.type === 'text' || currentQuestion.type === 'choice'"
          v-model="states[questionKey(currentQuestion)].otherText"
          rows="4"
          :placeholder="t('extensionUI.inputPlaceholder')"
          :data-testid="`form-sheet-text-input-${activeIdx}`"
        />

        <!-- schedule：草稿回显摘要 + 确认门（预填即确认语义；编辑回桌面） -->
        <div v-else class="flex flex-col gap-1.5" data-testid="form-sheet-schedule">
          <template v-if="currentQuestion.initial">
            <div class="flex flex-col gap-1 rounded bg-surface-2 px-2.5 py-2 text-[length:var(--m-text-sub)] leading-[1.6] text-neutral-mid" data-testid="form-sheet-schedule-summary">
              <div class="flex gap-2">
                <span class="shrink-0 text-neutral-mid">{{ currentQuestion.initial.kind === 'once' ? t('extensionUI.scheduleCreateKindOnce') : t('extensionUI.scheduleCreateKindRecurring') }}</span>
                <span class="min-w-0 break-all font-mono">{{ scheduleText(currentQuestion.initial) }}</span>
              </div>
              <p class="break-words text-neutral-fg">{{ currentQuestion.initial.prompt }}</p>
              <p v-if="currentQuestion.initial.name" class="text-neutral-mid">{{ currentQuestion.initial.name }}</p>
            </div>
            <p class="text-[length:var(--m-text-sub)] leading-[1.5] text-neutral-mid">{{ t('mobile.formCard.scheduleEchoNote') }}</p>
            <p
              v-if="!isScheduleEchoReady(currentQuestion)"
              class="text-[length:var(--m-text-sub)] leading-[1.5] text-warn"
              data-testid="form-sheet-schedule-not-ready"
            >
              {{ t('mobile.formCard.scheduleNotReady') }}
            </p>
          </template>
          <p v-else class="text-[length:var(--m-text-sub)] leading-[1.5] text-warn" data-testid="form-sheet-schedule-not-ready">
            {{ t('mobile.formCard.scheduleNotReady') }}
          </p>
        </div>

        <!-- 交互提示（demo a-hint）：单选自动前进 / 多选手动前进指引 -->
        <p v-if="hintText" class="pb-1 pt-2.5 text-[length:var(--m-text-cap)] text-neutral-dim" data-testid="form-sheet-hint">
          {{ hintText }}
        </p>
      </div>
    </template>

    <!-- 底部操作条（常驻 sticky）：取消（左文字钮）+ 上一题 + 全宽主按钮 + 答题进度 caption；
         cancel-only 节仅余取消钮 -->
    <div
      class="sticky bottom-0 z-10 -mx-[var(--m-gutter)] -mb-[calc(16px+var(--sheet-safe-bottom,env(safe-area-inset-bottom,0px)))] mt-2 flex flex-col gap-1 border-t bg-bg-elevated px-[var(--m-gutter)] pb-[calc(12px+var(--sheet-safe-bottom,env(safe-area-inset-bottom,0px)))] pt-3"
    >
      <div class="flex items-center gap-2">
        <Button
          v-if="allowCancel"
          variant="ghost"
          class="min-h-11 shrink-0 px-2 text-accent"
          data-testid="form-sheet-form-cancel"
          :disabled="suspended"
          @click="onCancel"
        >
          {{ t('common.cancel') }}
        </Button>
        <Button
          v-if="activeIdx > 0"
          variant="ghost"
          class="min-h-11 shrink-0 px-2 text-accent"
          data-testid="form-sheet-prev"
          @click="goPrev"
        >
          {{ t('mobile.formCard.prevQuestion') }}
        </Button>
        <Button
          v-if="!isLastQuestion"
          variant="default"
          class="min-h-11 min-w-0 flex-1"
          data-testid="form-sheet-next"
          :disabled="!isCurrentAnswered"
          @click="advanceToNext"
        >
          {{ t('common.next') }}
        </Button>
        <Button
          v-else
          variant="default"
          class="min-h-11 min-w-0 flex-1"
          data-testid="form-sheet-form-submit"
          :disabled="suspended || !allAnswered"
          :title="allAnswered ? submitLabel : t('extensionUI.unansweredHint', { count: unansweredCount })"
          @click="onSubmit"
        >
          {{ submitLabel }}
        </Button>
      </div>
      <p v-if="!showCancelOnly" class="text-center text-[length:var(--m-text-cap)] text-neutral-dim" data-testid="form-sheet-answer-status">
        {{ allAnswered ? t('mobile.formCard.allAnswered') : t('extensionUI.unansweredHint', { count: unansweredCount }) }}
      </p>
    </div>
  </div>
</template>
