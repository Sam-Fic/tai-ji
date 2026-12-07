<script lang="ts">
// ── 模块级 per-session 运行起点分区（P2-11，ADR-0049 Map 分区派）────────────────
// 组件级 runningSince 在行重挂载时重置（运行 10 分钟回列表显 00:02）：起点改为模块级
// Map（普通 script 段——script setup 顶层每实例执行，放那里会成实例级，违背跨挂载存活
// 语义），首次观察到 running 的时刻为起点；下降沿与会话删除（registerSessionCleanup
// → triggerSessionCleanup 统一编排，core deleteSession 与移动壳 deleteSession 同链）摘除。
// 已知窗口：行卸载期间「停止又重启」的会话残留旧起点（观察者只在行挂载期间在场，
// 窗口内下降沿不可观察）——读数虚高是显示误差不构成状态错误，接受：起点残留持续
// 到下一个被挂载行观察到的下降沿才收敛（observeRunStart 有条目即复用旧值，上升沿
// 不修正；删除会话走级联清理）。根治方向登记 docs/todo/session-row-run-start-origin.md。
import { registerSessionCleanup } from '@taiji/core/foundation/use-session-scoped-state'

const runningStarts = new Map<string, number>() // @data-owner #116 —— #116 mobile 壳会话行运行起点分区（主表 #116；行 watch 上升/下降沿单点写）

/** 上升沿读/写起点：已有条目 = 跨挂载持续运行（保留原起点），无条目 = 首次观察到 running */
function observeRunStart(sessionId: string): number {
  const existing = runningStarts.get(sessionId)
  if (existing !== undefined) return existing
  const start = Date.now()
  runningStarts.set(sessionId, start)
  return start
}

function observeRunEnd(sessionId: string): void {
  runningStarts.delete(sessionId)
}

registerSessionCleanup((sid) => {
  runningStarts.delete(sid)
})
</script>

<script setup lang="ts">
// SessionRow —— 会话屏列表行（taiji mobile v3 spec §9.1.2/§9.1.3/§11.2；r2-s1 session-row 枚
// 重构：文字 pill 编码替代状态点+状态词双编码，时间列双态「运行 MM:SS ↔ 挂钟冻结」）。
//
// 纯渲染组件：数据经 props 传入（行状态派生 = sessions-runtime mobileRowStatusOf 单源，
// §10.3「状态派生只读，不在行内维护第二份状态」；唯一例外 = 行计时起点分区，
// P2-11 提升到模块级——见上方普通 script 段）。
//
// 行构成（spec §9.1.3 行规格）：未读小圆点 + 文字状态 pill（仅运行/待回答两类，其余状态
// 普通行——§9.1.3「运行 / 待回答两类用文字 pill 编码；未读用小圆点；不再叠加状态点，
// 避免同一事实三种编码」）+ 标题（16px/600 单行省略）+ 摘要（13px 单行省略）+ 项目/分支
// （12px）+ 时间列（运行中「运行 MM:SS」本端观察走表；结束挂钟时间冻结，§11.2「停止后
// 会话行时间切为挂钟时间并冻结，不再用运行 MM:SS 的读数冒充时钟」）。
// 行级替代路径（§9.1.5/AC-31）：contextmenu / Shift+F10 与长按同一动作 Sheet 入口
// （行上抛 actions 事件，打开逻辑居 SessionsScreen）；行计时起点分区见上方模块 script。
// 行级运行计时（P2-11）：1s interval 仍是组件级显示驱动（卸载即停），运行起点提升为
// 模块级 per-session 分区（上方普通 script 段）——修复「运行 10 分钟回列表显 00:02」。
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { SessionSummary } from '@taiji/shared'
import type { MobileSessionRowModel } from '../shell/sessions-runtime'
import { projectLineOf, todayStart } from '../shell/grouping'

const props = defineProps<{
  model: MobileSessionRowModel
  active: boolean
  /** 摘要行文本（SessionsScreen 构建期派生：已订阅 = 末条消息摘录，否则 cwd 尾段） */
  excerpt: string
}>()

const emit = defineEmits<{
  (e: 'open', sessionId: string): void
  (e: 'actions', session: SessionSummary): void
}>()

const { t } = useI18n()

/** 运行族（文字 pill「运行中」编码；9 态瞬态 + active 摘要态同族） */
const RUNNING_STATUSES: ReadonlySet<string> = new Set([
  'streaming', 'working', 'compacting', 'retrying', 'pending', 'active',
])

const isRunning = computed(() => RUNNING_STATUSES.has(props.model.status))
const isWaiting = computed(() => props.model.status === 'waiting')

// ── 时间列双态（spec §9.1.3 / §11.2）─────────────────────────────────────────

/** 运行读数 tick（1s 粒度；产品功能定时——ADR-0122 白名单「产品功能定时」，计时显示语义） */
const RUN_TICK_MS = 1000

const runStartAt = ref<number | null>(null)
const nowTick = ref(Date.now())
let ticker: ReturnType<typeof setInterval> | null = null

watch(isRunning, (running) => {
  const sid = props.model.summary.id
  if (running) {
    // 起点读模块级分区：跨挂载存活（回列表不重置——P2-11 修复点）
    runStartAt.value = observeRunStart(sid)
    nowTick.value = Date.now()
    if (ticker === null) {
      ticker = setInterval(() => {
        nowTick.value = Date.now()
      }, RUN_TICK_MS)
    }
  } else {
    observeRunEnd(sid)
    runStartAt.value = null
    if (ticker !== null) clearInterval(ticker)
    ticker = null
  }
}, { immediate: true })

onBeforeUnmount(() => {
  if (ticker !== null) clearInterval(ticker)
  ticker = null
})

/** 两位补零宽度（计时格式，同 turn-timer PAD_WIDTH 口径常量） */
const PAD_WIDTH = 2

function pad2(n: number): string {
  return String(n).padStart(PAD_WIDTH, '0')
}

/** 挂钟时间日界同源（S3-B14）：ts ≥ 当日零点 ⇔ 同一历日（now 恒在当日零点后）。
 *  todayStart = grouping 日界单一事实源，读 `.value` 建响应式依赖——零点闹钟/回前台
 *  刷新推进后行内时钟随分组一起重算，不再行内 new Date() 判 sameDay（跨零点漂移已消）。 */
function formatClock(ts: number): string {
  const d = new Date(ts)
  return ts >= todayStart.value
    ? `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
    : `${d.getMonth() + 1}/${d.getDate()}`
}

/** 秒换算除数（ms→s）与分钟位换算（计时格式单位边界，同 turn-timer 口径常量） */
const MS_PER_SECOND = 1000
const SECONDS_PER_MINUTE = 60

function formatRunDuration(fromMs: number, nowMs: number): string {
  const totalSeconds = Math.max(0, Math.floor((nowMs - fromMs) / MS_PER_SECOND))
  const minutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE)
  const seconds = totalSeconds % SECONDS_PER_MINUTE
  return `${pad2(minutes)}:${pad2(seconds)}`
}

/** 运行族行显示本端观察读数（接入已运行回合时起点=接入时刻，「运行」措辞同已观察口径）；
 *  非运行行挂钟时间（今天 HH:MM / 跨天 M/D）——停止即冻结（lastActiveAt 不再推进）。 */
const timeText = computed(() =>
  isRunning.value && runStartAt.value !== null
    ? t('mobile.sessions.runningFor', { duration: formatRunDuration(runStartAt.value, nowTick.value) })
    : formatClock(props.model.summary.lastActiveAt),
)

// ── 项目 / 分支行（spec §9.1.3：12px，项目与分支不得重复同一词）───────────────

// 行文本单一实现在 grouping.projectLineOf（S3-A8 抽取——与搜索/组头同源，消两份同逻辑）
const projectLine = computed(() => projectLineOf(props.model.summary))

function onOpen(): void {
  emit('open', props.model.summary.id)
}

/** contextmenu / Shift+F10 长按替代路径（§9.1.5/AC-31）：同一 actions 事件上抛，
 *  打开编排居 SessionsScreen（与长按共用 actionTarget + openSheet 槽位）。 */
function onActions(): void {
  emit('actions', props.model.summary)
}
</script>

<template>
  <li>
    <!-- role="button" 条目（原生 button 由 vue_rules_checker 拦）。指针事件不声明 emit、
         走 attrs 透传：长按手势逻辑居 SessionsScreen。行规格 min 72px（spec §9.1.3）。 -->
    <div
      role="button"
      tabindex="0"
      class="flex min-h-[72px] w-full cursor-pointer select-none items-start gap-2 rounded-md px-2 py-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent"
      :class="props.active ? 'bg-accent-soft' : 'active:bg-surface-hover'"
      :data-testid="`session-row-${props.model.summary.id}`"
      @click="onOpen"
      @keydown.enter="onOpen"
      @contextmenu.prevent="onActions"
      @keydown.shift.f10.prevent="onActions"
    >
      <!-- 未读点（spec §9.1.3：未读用小圆点；点入即清） -->
      <span
        v-if="props.model.unread"
        class="mt-2 size-2 shrink-0 rounded-full bg-accent"
        :aria-label="t('mobile.sessions.unread')"
        role="img"
        data-testid="session-row-unread"
      />
      <span class="flex min-w-0 flex-1 flex-col gap-0.5">
        <!-- 标题 16px/600 单行省略（spec §9.1.3） -->
        <span class="truncate text-base font-semibold text-neutral-fg">{{ props.model.summary.label }}</span>
        <!-- 摘要 13px 单行省略（已订阅 = 末条消息摘录；未订阅 = cwd 尾段） -->
        <span
          v-if="props.excerpt !== ''"
          data-testid="session-row-excerpt"
          class="truncate text-[13px] leading-tight text-neutral-mid"
        >{{ props.excerpt }}</span>
        <!-- 项目 / 分支 12px 单行省略（spec §9.1.3） -->
        <span
          v-if="projectLine !== ''"
          data-testid="session-row-project"
          class="truncate text-xs text-neutral-mid"
        >{{ projectLine }}</span>
      </span>
      <span class="flex shrink-0 flex-col items-end gap-1">
        <!-- 时间列：运行中「运行 MM:SS」走表；结束挂钟冻结（§11.2） -->
        <span
          data-testid="session-row-time"
          class="text-xs tabular-nums text-neutral-mid"
        >{{ timeText }}</span>
        <!-- 文字状态 pill：仅运行/待回答两类编码（§9.1.3「不再叠加状态点」——StatusDot 已删） -->
        <span
          v-if="isRunning"
          data-testid="session-row-status"
          class="rounded-full bg-accent-soft px-2 py-0.5 text-xs font-medium leading-none text-accent"
        >{{ t('mobile.sessions.pillRunning') }}</span>
        <span
          v-else-if="isWaiting"
          data-testid="session-row-status"
          class="rounded-full bg-[var(--warning-soft,var(--accent-soft))] px-2 py-0.5 text-xs font-medium leading-none text-[var(--warning,var(--accent))]"
        >{{ t('mobile.sessions.pillWaiting') }}</span>
      </span>
    </div>
  </li>
</template>
