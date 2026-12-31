import { useToast } from '@/composables/useToast'
import i18n from '@/i18n'
import type { AppUpdateIpc } from './use-app-update-ipc'
import { resolveFailedToastKey } from './use-app-update-errors'

const t = i18n.global.t

/** 启动结果通知轴 */
export interface LaunchAxis {
  /**
   * 读取启动结果并显示 toast 通知（D5 决策）。
   * 非 setup 同步上下文用不了 useI18n()，照抄同目录 useProviderImport.ts 的 global.t 模式（B2 review）。
   */
  checkLaunchResult(): Promise<void>
}

/** 创建启动结果通知轴（绑定到指定 ipc 缝） */
export function createLaunchAxis(ipc: Pick<AppUpdateIpc, 'getLaunchResult'>): LaunchAxis {
  async function checkLaunchResult(): Promise<void> {
    try {
      const result = await ipc.getLaunchResult()
      if (!result) return
      const { info, warning } = useToast()
      if (result.status === 'done') {
        info(t('sidebar.update.upgradedToast', { version: result.version }))
      } else if (result.status === 'rolled-back') {
        warning(t('sidebar.update.rolledBack', { version: result.version }))
      } else if (result.status === 'failed') {
        // A-D1：按 result.json error 码映射具体原因+恢复指引，未知/缺失回退通用文案
        warning(t(resolveFailedToastKey(result.error)))
      }
    } catch (e) {
      // best-effort：启动结果通知失败不影响升级流程，用户下次启动仍可重试读取（main 侧缓存未 consumed）
      console.warn('[useAppUpdate] checkLaunchResult failed:', e)
    }
  }
  return { checkLaunchResult }
}
