/**
 * useProviderModelRefresh —— 设置页单 provider「刷新模型列表」按钮的页面级状态与 RPC 编排。
 *
 * 单一实例状态挂在 ProviderPage（全局设置数据非 session 维度，不属 ADR-0049 session 隔离域）。
 * UI 只跟随真值：模型列表与 modelCatalogRefreshedAt 不在本地乐观改 props，而是等 runtime 成功
 * 落盘后广播的 config.providers 推入 settingsStore；本 composable 只持有每行 loading / error /
 * notice 展示态（无定时器清除、无时间窗抑制）。失败显式保留旧列表与旧最后刷新时间。
 */
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { getSettingsTransport } from '@taiji/core'
import type { ProviderId } from '@taiji/shared'
import { useToast } from '@/composables/useToast'

type ProviderModelRefreshRowState = {
  loading: boolean
  error?: string
  notice?: string
}

export function useProviderModelRefresh() {
  const transport = getSettingsTransport()
  const { t } = useI18n()
  const toast = useToast()
  const modelRefreshStates = ref<Record<string, ProviderModelRefreshRowState>>({})

  async function refreshProviderModels(providerId: ProviderId | string): Promise<void> {
    const key = String(providerId)
    // 防双击：in-flight 期间再次触发直接拦截（按钮本身亦 disabled，双保险在 handler 层）
    if (modelRefreshStates.value[key]?.loading) return
    modelRefreshStates.value = { ...modelRefreshStates.value, [key]: { loading: true } }
    try {
      const res = await transport.refreshProviderModels(key)
      if (!res.success) {
        const error = res.error || t('settings.provider.modelsRefreshFailed')
        modelRefreshStates.value = { ...modelRefreshStates.value, [key]: { loading: false, error } }
        toast.error(error)
        return
      }
      const notice = res.addedCount > 0
        ? t('settings.provider.modelsRefreshAdded', { count: res.addedCount })
        : t('settings.provider.modelsRefreshLatest')
      modelRefreshStates.value = { ...modelRefreshStates.value, [key]: { loading: false, notice } }
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e)
      modelRefreshStates.value = { ...modelRefreshStates.value, [key]: { loading: false, error } }
      toast.error(error)
    }
  }

  return { modelRefreshStates, refreshProviderModels }
}
