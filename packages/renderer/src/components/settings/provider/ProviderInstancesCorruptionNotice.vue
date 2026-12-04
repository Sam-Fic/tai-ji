<template>
  <!-- 实例存储损坏降级态（provider-instances 设计 R6 fail-visible）：文件原位保留、提示原位修复
       （与 corrupted 的「已隔离可找回」语义分界，禁合并提示）。
       定位信息随帧下发时：完整路径可复制 + 原因 + 恢复指引——用户据此知道改哪个文件、哪里不对、
       怎么恢复；通道未携带定位信息时只有首行通用文案 -->
  <div
    v-if="settingsStore.instancesCorrupted.value"
    data-testid="provider-instances-corrupted"
    class="mt-[16px] rounded-md border border-[color-mix(in_oklch,var(--warn)_30%,transparent)] bg-warn-soft px-3 py-1.5 text-[length:var(--text-2xs)] text-warn"
  >
    <p class="flex items-start gap-1.5">
      <AlertCircle class="size-3.5 shrink-0 mt-[1px]" />
      <span>{{ t('settings.provider.instancesCorrupted') }}</span>
    </p>
    <template v-if="instancesCorruption">
      <div class="mt-1.5 flex items-center gap-2 pl-5">
        <code
          class="min-w-0 flex-1 truncate rounded-sm bg-surface-2 px-1.5 py-0.5 font-mono text-neutral-mid"
          data-testid="provider-instances-corruption-path"
          :title="instancesCorruption.path"
        >
          {{ instancesCorruption.path }}
        </code>
        <Button
          variant="ghost"
          size="sm"
          class="h-6 shrink-0 gap-1 px-2 text-neutral-mid hover:text-neutral-fg"
          data-testid="provider-instances-copy-path-btn"
          @click="copyInstancesCorruptionPath"
        >
          <Copy class="size-3" />
          {{ t('settings.provider.instancesCopyPath') }}
        </Button>
      </div>
      <p class="mt-1 pl-5 leading-relaxed break-all" data-testid="provider-instances-corruption-reason">
        {{ t('settings.provider.instancesCorruptionReason', { reason: instancesCorruption.reason }) }}
      </p>
      <p class="mt-0.5 pl-5 leading-relaxed text-neutral-mid" data-testid="provider-instances-corruption-recovery">
        {{ t('settings.provider.instancesCorruptionRecovery', { recovery: instancesCorruption.recovery }) }}
      </p>
    </template>
  </div>
</template>

<script setup lang="ts">
/**
 * 实例存储损坏提示（provider-instances 设计 R6 fail-visible）。
 *
 * 数据层：settings store 的 instancesCorrupted（布尔标记）与 instancesCorruption（定位信息：
 * 文件路径 + 原因 + 恢复指引），两者随 config.providers 帧推回——本组件只读不拉。
 * 独立成件的理由：提示块带路径复制与三段定位文案，内联会把 ProviderPage 顶过单文件行数上限。
 * 恢复不要求重启：runtime 读侧每次读盘重新判定，修复后重开设置页（refreshProviders）即恢复，
 * 文案里不写「重启应用」。
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertCircle, Copy } from '@lucide/vue'
import { getSettingsStore } from '@taiji/core'
import { Button } from '@/components/ui/button'
import { useToast } from '@/composables/useToast'

const { t } = useI18n()
// toast 由 AppShell 级 useSettingsShell 注入 SettingsModal 全子树（ProviderPage 同款依赖形态）
const toast = useToast()
// [C3] settings 域状态只经 settings store seam
const settingsStore = getSettingsStore()

/** 定位信息只在 instancesCorrupted 置位时有值；null = 正常态或通道未携带。 */
const instancesCorruption = computed(() => settingsStore.instancesCorruption.value)

/** 复制实例文件完整路径（用户定位与修复入口；与 codemode 损坏块的复制路径同形态）。 */
async function copyInstancesCorruptionPath(): Promise<void> {
  const path = instancesCorruption.value?.path
  if (!path) return
  try {
    await navigator.clipboard.writeText(path)
    toast.info(t('settings.provider.instancesPathCopied'))
  } catch (e) {
    // best-effort：复制失败不打断错误态（路径仍完整可见，用户可手动选中复制）
    console.warn('[ProviderInstancesCorruptionNotice] failed to copy instance store path:', e)
  }
}
</script>
