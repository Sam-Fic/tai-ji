/**
 * useSidebarNarrowExpandHint —— 窄窗强制收起态下「展开侧栏」请求的可见反馈（#79 方案 D）。
 *
 * 窄窗内 collapsed = userCollapsed || viewportNarrow 恒真：toggleCollapsed 只记展开意图
 * （放宽后弹回），界面对点击零反应——卡头的展开按钮看得见点得着却不兑现。本 composable 把
 * store 的 narrowExpandRequestCount 每次增长转成一条 warning toast，告知恢复方法（拉宽窗口
 * 后自动展开）。覆盖所有经 toggleCollapsed 的入口（卡头展开钮 / ⌘B / 命令面板 / 搜索面板）。
 *
 * 触发时机 = 仅用户主动点击时（裁决点⑤）：进入窄窗不自动弹，用户没问就不打扰。
 * 同文案在列时去重：重复点击不堆叠相同提示（在列上限 5 条，堆叠即刷屏）。
 *
 * 挂载点 = AppShell（与 useNarrowWindowCollapse 同层；可见反馈归壳层，store 不做 UI）。
 */
import { watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSidebarStore } from '@/stores/sidebar'
import { useToast } from '@/composables/useToast'

export function useSidebarNarrowExpandHint(): void {
  const sidebar = useSidebarStore()
  const { t } = useI18n()
  const { warning, toasts } = useToast()

  watch(
    () => sidebar.narrowExpandRequestCount,
    () => {
      const message = t('panel.header.sidebarNarrowHint')
      if (toasts.value.some((toast) => toast.message === message)) return
      warning(message)
    },
  )
}
