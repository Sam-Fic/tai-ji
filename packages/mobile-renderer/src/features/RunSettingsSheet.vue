<script setup lang="ts">
// RunSettingsSheet —— 运行设置 Sheet（r2-s3 G4，spec §9.3.7/§9.3.8）。
//
// 数值源纪律（W4 快照冻结修复后）：轮次/步数 = turnObservationOf 现查观察分区（实时跟随
// 回合推进；分区缺失→占位——观察者已卸载/会话已删的落空态，路由离开关 Sheet 契约兑住
// 主要路径）；子代理数 = runningSubagentRecordsOf 即时读（与 RunBand 同函数同源）；
// 模型/思考档 = liveStateOf 投影（单源，无复制）。
// 停止本轮 = app-runtime abort（message.abort 既有通路，spec §9.3.7）；已停止态无停止
// 按钮（重复停止无入口——§9.2.9 三处一致）。
// 不提供暂停/继续与通知/触觉开关（spec §9.3.7 明示不新增）。
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronRight, Square } from '@lucide/vue'
import { Button, Sheet } from '@taiji/ui'
import { splitCompositeModelId } from '@taiji/shared'
import { closeSheet, openSheet, type RunSettingsSheetPayload } from '../shell/sheet-manager'
import { runningSubagentRecordsOf } from '../shell/subagent-records'
import { turnObservationOf } from '../features/turn-observation'
import { chatStore, liveStateOf, useChatInstance, appendActionNotice } from '../shell/app-runtime'

const props = defineProps<{ sessionId: string; payload: RunSettingsSheetPayload }>()

const { t } = useI18n()

const live = computed(() => liveStateOf(props.sessionId))
/** 模型短名：liveState 复合串 "provider/modelId" 的 modelId 段（拆段单点 = shared
 *  splitCompositeModelId；undefined = 显式未知，显示占位文案）。 */
const modelShortName = computed(() => {
  const v = live.value?.modelId
  return v ? splitCompositeModelId(v).modelId : null
})
/** 回合活跃（S3-A4/B06：停止钮渲染条件——此前注释宣称「已停止态不渲染」但无 v-if，
 *  已结束 turn 仍可点 abort，且 core abort 恒 resolve → 追加假的「已中止」通知）。 */
const turnActive = computed(() => chatStore.isActive(props.sessionId))
const subagentCount = computed(() => runningSubagentRecordsOf(props.sessionId).length)
/** 轮次/步数 = 观察分区读口现查（computed 体内调用即建立响应式依赖——回合推进即跟随；
 *  分区缺失 → null → 占位，不抛错） */
const observation = computed(() => turnObservationOf(props.payload.sessionId))
const stepsText = computed(() =>
  observation.value === null ? '—' : `${observation.value.completedSteps}/${observation.value.totalSteps}`,
)
/** 本轮已停止（S3-F2 修：spec §9.2.9 要求停止后「Sheet 子代理 / 进度显示『已结束』且操作区
 *  去强调色」——此前停止即 closeSheet，用户看不到结束态，三处状态一致无从成立）。 */
const stopped = ref(false)
/** 结束态展示 = 显式停止过 ∨ 打开时回合已不活跃 */
const ended = computed(() => stopped.value || !turnActive.value)
// 「本轮已停止」是回合作用域事实：新回合开始（在途信号 false→true 跳变）即重置——上一轮
// 的停止事实已定格在观测分区，不随面板存活进下一轮（parity 循环修复：18 号截图「页头生成中
// + 面板已结束」同屏矛盾的根因 = stopped 跨回合存活，ended 被上一轮的 stopped 拉成 true，
// 与页头在途信号不同源）。
watch(turnActive, (active, prev) => {
  if (active && !prev) stopped.value = false
})

/** 已观察时长（P2-20 §9.3.7/§10.19 第四格）：快照已透出观察起点（observedStartAt），
 *  时长 = now − 起点。显示跳动需要时钟——1s tick 仅回合活跃时推进（SessionRow nowTick
 *  同判例：产品显示计时语义，ADR-0190 白名单口径；非轮询/非判死/不终止任务）；结束态
 *  定格最终时长不再推进。 */
const nowTick = ref(Date.now())
/** 时长显示常量（P2-20）：tick 周期 1s（观察中刷新节奏）；换算用 MS_PER_SECOND 独立命名。 */
const DURATION_TICK_MS = 1_000
const MS_PER_SECOND = 1_000
const SECONDS_PER_MINUTE = 60
const PAD_WIDTH = 2
let durationTimer: ReturnType<typeof setInterval> | null = null
watch(turnActive, (active) => {
  if (active && durationTimer === null) {
    durationTimer = setInterval(() => { nowTick.value = Date.now() }, DURATION_TICK_MS)
  } else if (!active && durationTimer !== null) {
    clearInterval(durationTimer)
    durationTimer = null
  }
}, { immediate: true })
onBeforeUnmount(() => { if (durationTimer !== null) clearInterval(durationTimer) })
/** formatDurationMs：观察中（本地时钟差实时）与结束态（定格终值）共用 MM:SS 形态。 */
function formatDurationMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / MS_PER_SECOND))
  const mm = String(Math.floor(totalSec / SECONDS_PER_MINUTE)).padStart(PAD_WIDTH, '0')
  const ss = String(totalSec % SECONDS_PER_MINUTE).padStart(PAD_WIDTH, '0')
  return `${mm}:${ss}`
}
const observedDurationText = computed(() => {
  const snap = observation.value
  if (snap === null) return '—'
  if (snap.observedStartAt !== null) return formatDurationMs(nowTick.value - snap.observedStartAt)
  if (snap.endedDurationMs !== null) return formatDurationMs(snap.endedDurationMs)
  return '—'
})

/** 子代理行可见性：运行中且有子代理（spec §9.3.2 段省略语义一致） */
async function onStop(): Promise<void> {
  // 已结束回合无停止语义（S3-A4）：直接出口，不追加任何通知
  if (!turnActive.value) return
  try {
    await useChatInstance.abort(props.sessionId)
    // 事实驱动（ADR-0122⑨）：只有 abort 后回合确实不再活跃才进结束态并报「已中止」；
    // core abort 恒 resolve，故以 abort 后的实际状态为判据而非 try/catch。
    if (!chatStore.isActive(props.sessionId)) {
      stopped.value = true
      appendActionNotice(props.sessionId, t('mobile.notices.turnAborted'))
    }
  } catch (e) {
    // 降级策略：best-effort 中断，失败留痕不造假成功（spec §9.3.7「失败仅留痕」）
    console.error('[runSettings] abort failed:', e)
  }
}
</script>

<template>
  <Sheet :open="true" :title="t('mobile.runSettings.title')" @update:open="!$event && closeSheet()">
    <div class="flex flex-col gap-3" data-testid="mobile-run-settings-sheet">
    <!-- 模型与思考档（§9.3.7：复用 model 能力展示；完整切换走模型菜单——点击换槽 model） -->
    <div
      role="button"
      tabindex="0"
      class="flex items-center justify-between rounded-md px-2 py-2 text-xs active:bg-bg-input"
      data-testid="mobile-run-settings-model"
      @click="openSheet('model')"
      @keydown.enter="openSheet('model')"
    >
      <span class="text-neutral-mid">{{ t('mobile.runSettings.model') }}</span>
      <span class="flex items-center gap-1 text-neutral-fg">
        {{ modelShortName ?? t('mobile.runSettings.modelNone') }}
        <template v-if="live?.thinkingLevel">· {{ live.thinkingLevel }}</template>
        <ChevronRight class="size-3.5 text-neutral-mid" />
      </span>
    </div>

    <!-- 观察数值段（W4 起：轮次/步数实时跟随观察分区，分区缺失占位——spec §9.3.8；
         P2-20 第四格已观察时长，读口未透出起点前恒占位） -->
    <dl class="grid grid-cols-4 gap-2 text-center text-xs" data-testid="mobile-run-settings-stats">
      <div class="rounded-md bg-bg-input px-1 py-2">
        <dt class="text-neutral-mid">{{ t('mobile.runSettings.round') }}</dt>
        <dd class="mt-0.5 text-sm text-neutral-fg" data-testid="mobile-run-settings-round">{{ observation?.observedRound ?? '—' }}</dd>
      </div>
      <div class="rounded-md bg-bg-input px-1 py-2">
        <dt class="text-neutral-mid">{{ t('mobile.runSettings.steps') }}</dt>
        <dd class="mt-0.5 text-sm text-neutral-fg" data-testid="mobile-run-settings-steps">{{ stepsText }}</dd>
      </div>
      <div
        role="button"
        tabindex="0"
        class="rounded-md bg-bg-input px-1 py-2"
        :class="subagentCount > 0 ? 'cursor-pointer' : ''"
        data-testid="mobile-run-settings-subagents"
        :aria-label="t('mobile.runSettings.subagentsOpen')"
        @click="subagentCount > 0 && openSheet('subagentList')"
        @keydown.enter="subagentCount > 0 && openSheet('subagentList')"
      >
        <dt class="text-neutral-mid">{{ t('mobile.runSettings.subagents') }}</dt>
        <dd class="mt-0.5 text-sm" :class="ended ? 'text-neutral-mid' : 'text-neutral-fg'" data-testid="mobile-run-settings-subagents-value">
          {{ ended ? t('mobile.runSettings.ended') : subagentCount }}
        </dd>
      </div>
      <div class="rounded-md bg-bg-input px-1 py-2">
        <dt class="text-neutral-mid">{{ t('mobile.runSettings.observedDuration') }}</dt>
        <dd class="mt-0.5 text-sm text-neutral-fg" data-testid="mobile-run-settings-duration">{{ observedDurationText }}</dd>
      </div>
    </dl>

    <!-- 停止本轮（运行中可用；失败仅留痕不造假成功；已结束态不渲染——§9.2.9 一致性）。
         destructive 变体 = 同款 bg-danger-soft 语义（原手写样式被原语收编，豁免通道退役）。
         [Wave-A P0-3 修复] 此前 Button 未 import——SFC 编译期落 runtime resolveComponent
         失败回退原生 button 元素：destructive 变体类（bg-danger-soft + danger-text 字色）与
         原语 flex 布局全部丢失 → UA 默认黑字压面板底（1.7:1）+ 图标/文字分离。补 import
         后恢复原语形态：danger-text 字色（--danger 78% 混 --neutral-fg 的白系档，AA）+
         inline-flex items-center justify-center gap-2（图标与文字同行居中）；已结束态
         去强调色逻辑（v-if=turnActive + ended 提示行）保持不变。 -->
    <Button
      v-if="turnActive"
      variant="destructive"
      class="h-11 w-full text-xs font-medium"
      data-testid="mobile-run-settings-stop"
      @click="onStop"
    >
      <Square class="size-3.5" />
      {{ t('mobile.runSettings.stop') }}
    </Button>
    <!-- 结束态（spec §9.2.9 三处一致）：操作区去强调色 + 显式「已结束」 -->
    <p v-if="ended" class="text-center text-xs text-neutral-mid" data-testid="mobile-run-settings-ended">
      {{ t('mobile.runSettings.ended') }}
    </p>
    </div>
  </Sheet>
</template>
