<!--
  StatsUtilityFooter · 页脚工具区（非卡片）：数据状态 + 清除账本 + 额度刷新阈值。
  - 数据截至 HH:MM 与入账计数同框：统计偏低时用户能分辨「本来没用量」与「入账失败」
    （failedFiles / skippedLines 非零显式标色显示，不静默）。
  - 清除账本 = 破坏性操作，二次点击确认（第一次变确认态，第二次调用 clearUsageLedger；清空中禁用，
    失败 toast；成功 toast 并 emit cleared 让父级重新拉取）。
  - 额度刷新阈值沿用旧 UsagePage 的 SettingRow + Input + settings store watch + setQuotaCallRefresh：
    数据源 = settings store 常驻订阅字段；本地编辑态 + 失焦保存，成功后广播回写 store（watch 同步），失败回滚 + toast。
-->
<template>
  <div class="mt-[16px] flex flex-col gap-[4px] border-t border-hairline pt-[10px]" data-testid="stats-footer">
    <div class="flex flex-wrap items-center gap-x-[12px] gap-y-[4px] px-[6px] text-[length:var(--text-xs)] text-neutral-mid">
      <span class="font-mono" data-testid="stats-data-asof">{{ t('settings.usage.dataAsOf', { time: formattedTime }) }}</span>
      <span class="font-mono" data-testid="stats-ingest">
        {{ t('settings.usage.ingestFiles', { files: ingest.files }) }}
        <span v-if="ingest.failedFiles > 0" class="text-danger" data-testid="stats-ingest-failed">
          · {{ t('settings.usage.ingestFailedFiles', { n: ingest.failedFiles }) }}
        </span>
        <span v-if="ingest.skippedLines > 0" class="text-warn" data-testid="stats-ingest-skipped">
          · {{ t('settings.usage.ingestSkippedLines', { n: ingest.skippedLines }) }}
        </span>
      </span>
      <span class="flex-1" />
      <Button
        variant="ghost"
        data-testid="stats-clear-ledger"
        :disabled="clearing"
        :aria-label="confirming ? t('settings.usage.clearLedgerConfirm') : t('settings.usage.clearLedger')"
        class="h-[24px] rounded-[var(--radius-sm)] px-[8px] text-[length:var(--text-xs)] hover:bg-transparent"
        :class="confirming ? 'font-semibold text-danger' : 'text-neutral-mid'"
        @click="requestClear"
      >
        {{ clearing ? t('settings.usage.clearing') : confirming ? t('settings.usage.clearLedgerConfirm') : t('settings.usage.clearLedger') }}
      </Button>
    </div>

    <SettingRow :label="t('settings.usage.quotaRefreshTitle')" :desc="t('settings.usage.quotaRefreshDesc')">
      <span class="font-mono text-[length:var(--text-xs)] text-neutral-mid">{{ t('settings.usage.quotaRefreshLabel') }}</span>
      <Input
        v-model.number="thresholdInput"
        type="number"
        :min="QUOTA_CALL_REFRESH_THRESHOLD_MIN"
        :max="QUOTA_CALL_REFRESH_THRESHOLD_MAX"
        :step="1"
        :disabled="thresholdBusy"
        data-testid="setting-quota-refresh-threshold"
        :aria-label="t('settings.usage.quotaRefreshLabel')"
        class="w-[96px]"
        @change="onThresholdSave"
      />
    </SettingRow>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { getSettingsStore, getSettingsTransport } from '@taiji/core'
import {
  QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT,
  QUOTA_CALL_REFRESH_THRESHOLD_MAX,
  QUOTA_CALL_REFRESH_THRESHOLD_MIN,
} from '@taiji/shared'
import type { UsageAnalysisIngestCounters } from '@taiji/shared'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import SettingRow from '../SettingRow.vue'
import { useToast } from '@/composables/useToast'

const props = defineProps<{
  /** 聚合时点（epoch ms）。 */
  generatedAt: number
  ingest: UsageAnalysisIngestCounters
}>()

const emit = defineEmits<{
  (e: 'cleared'): void
}>()

const { t } = useI18n()
const { info: toastInfo, error: toastError } = useToast()

const TIME_PAD_WIDTH = 2

const formattedTime = computed(() => {
  if (!Number.isFinite(props.generatedAt) || props.generatedAt <= 0) return '—'
  const d = new Date(props.generatedAt)
  const hh = String(d.getHours()).padStart(TIME_PAD_WIDTH, '0')
  const mm = String(d.getMinutes()).padStart(TIME_PAD_WIDTH, '0')
  return `${hh}:${mm}`
})

// ── 清除账本（二次点击确认）─────────────────────────────────────────────────
const confirming = ref(false)
const clearing = ref(false)

async function requestClear(): Promise<void> {
  if (clearing.value) return
  if (!confirming.value) {
    confirming.value = true
    return
  }
  confirming.value = false
  clearing.value = true
  try {
    await getSettingsTransport().clearUsageLedger()
  } catch (e) {
    toastError(t('settings.usage.clearFailed', { message: e instanceof Error ? e.message : String(e) }))
    clearing.value = false
    return
  }
  clearing.value = false
  toastInfo(t('settings.usage.clearDone'))
  emit('cleared')
}

// ── 额度刷新阈值（quota-call-refresh）────────────────────────────────────────
const settingsStore = getSettingsStore()
const thresholdInput = ref(
  settingsStore.quotaCallRefresh.value?.config.threshold ?? QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT,
)
const thresholdBusy = ref(false)

// 外部变更（广播 / 其它窗口写盘）同步本地编辑态。
watch(
  () => settingsStore.quotaCallRefresh.value?.config.threshold,
  (v) => {
    if (typeof v === 'number') thresholdInput.value = v
  },
)

function savedThreshold(): number {
  return settingsStore.quotaCallRefresh.value?.config.threshold ?? QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT
}

/** 失焦/回车保存：整数 1–10000（越界 runtime 亦拒，前端先挡一刀给即时反馈）。 */
async function onThresholdSave(): Promise<void> {
  const raw = Number(thresholdInput.value)
  if (!Number.isInteger(raw) || raw < QUOTA_CALL_REFRESH_THRESHOLD_MIN || raw > QUOTA_CALL_REFRESH_THRESHOLD_MAX) {
    thresholdInput.value = savedThreshold()
    toastError(t('settings.usage.quotaRefreshInvalid'))
    return
  }
  thresholdBusy.value = true
  try {
    await getSettingsTransport().setQuotaCallRefresh({ threshold: raw })
    toastInfo(t('settings.usage.quotaRefreshSaved'))
  } catch (e) {
    thresholdInput.value = savedThreshold()
    toastError(e instanceof Error ? e.message : String(e))
  } finally {
    thresholdBusy.value = false
  }
}
</script>
