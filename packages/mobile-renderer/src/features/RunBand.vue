<script setup lang="ts">
// RunBand —— 移动壳运行带（taiji mobile v3 spec §9.3.2/§9.3.3；r2-s1 run-in-chat 枚）。
//
// 数据源：
// - 子代理数 = shell/subagent-records 的 per-session 分区（bootstrap effects.onSubagents 直挂
//   写入，ADR-0049 Map 分区范式）经 runningSubagentRecordsOf 读口——单数据源消费，禁第二
//   副本分区。
// - 轮次/步数 = 父级（ChatScreen）useTurnObservation 单点观察经 props 下发（观察实例唯一，
//   禁第二套 tick/轮次计数——u-chat 抽取纪律）；round 无持久源不伪装总轮次；M/K 事实源 =
//   toolCalls 条目本体，无源段省略——spec §9.3.3「无进度源时不显示假进度」。
// 占用判据 = running prop（父级 isActive 同源）；无子代理时子代理段省略。
//
// 交互：点击 → openSheet('runSettings', 快照)（r2-s3 G4 运行设置 Sheet；数值与运行带
// 同源传递——Sheet 零自建观察实例）；已停止不渲染不占位（停止后隐藏，强调色撤离）。
import { ref, computed, onBeforeUnmount, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronRight } from '@lucide/vue'
import { runningSubagentRecordsOf } from '../shell/subagent-records'
import { openSheet } from '../shell/sheet-manager'

// 页面可见性 gate（T10：document.hidden 停脉冲推进——visibilitychange 事件驱动，零定时器）
const pulseSuspended = ref(document.hidden)
function onVisibilityChange(): void {
  pulseSuspended.value = document.hidden
}
onMounted(() => document.addEventListener('visibilitychange', onVisibilityChange))
onBeforeUnmount(() => document.removeEventListener('visibilitychange', onVisibilityChange))

const props = defineProps<{
  sessionId: string
  running: boolean
  observedRound: number
  completedSteps: number
  totalSteps: number
}>()

const { t } = useI18n()

const runningCount = computed(() => runningSubagentRecordsOf(props.sessionId).length)

/** 打开运行设置 Sheet（快照载荷——打开时刻观察数值，spec §9.3.8 与运行带一致） */
function openRunSettings(): void {
  openSheet('runSettings', {
    sessionId: props.sessionId,
    observedRound: props.observedRound,
    completedSteps: props.completedSteps,
    totalSteps: props.totalSteps,
  })
}

/** 运行带显示 = 会话运行中（子代理计数 >0 仅决定子代理段是否出现，spec §9.3.2） */
const visible = computed(() => props.running)
</script>

<template>
  <!-- 运行带（spec §9.3.3 文案 `第 N 轮 · 已完成 M / K 步 · S 个子代理`；仅运行中显示，
       已停止不渲染不占位）：role=button 条目（原生 button 由 vue_rules_checker 拦） -->
  <div
    v-if="visible"
    role="button"
    tabindex="0"
    class="flex shrink-0 cursor-pointer items-center gap-1.5 border-b border-[var(--border)] px-3 py-2 text-xs text-neutral-mid outline-none active:bg-bg-input focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
    data-testid="mobile-run-band"
    :aria-label="t('mobile.runBand.open', { count: runningCount > 0 ? runningCount : 1 })"
    @click="openRunSettings"
    @keydown.enter="openRunSettings"
  >
    <span class="relative flex size-2 shrink-0" aria-hidden="true">
      <span v-if="!pulseSuspended" class="absolute inline-flex h-full w-full rounded-full bg-accent opacity-60 motion-safe:animate-ping" data-testid="mobile-run-band-pulse" />
      <span class="relative inline-flex size-2 rounded-full bg-accent" />
    </span>
    <span class="min-w-0 flex-1 truncate tabular-nums" data-testid="mobile-run-band-count">
      <template v-if="props.observedRound > 0">
        <span data-testid="mobile-run-band-round">{{ t('mobile.runBand.round', { round: observedRound }) }}</span>
      </template>
      <template v-if="props.totalSteps > 0">
        · <span data-testid="mobile-run-band-steps">{{ t('mobile.runBand.steps', { completed: completedSteps, total: totalSteps }) }}</span>
      </template>
      <template v-if="runningCount > 0">
        · <span data-testid="mobile-run-band-subagents">{{ t('mobile.runBand.running', { count: runningCount }) }}</span>
      </template>
      <template v-if="props.observedRound === 0 && props.totalSteps === 0 && runningCount === 0">
        {{ t('mobile.runBand.runningGeneric') }}
      </template>
    </span>
    <ChevronRight class="size-3.5 shrink-0 text-neutral-mid" aria-hidden="true" />
  </div>
</template>
