/**
 * useMessageStreamForkNotices —— ForkNotice 反馈行（transient，RV1）的 feed 消费 + 交互。
 *
 * 原内联于 MessageStream（u20 并回时一行派生 + 两个一行转发）；组件 script 涨破 ≤300 行
 * 规范后按此自包含零耦合块拆出。feed 是模块级单例（useForkNoticeEffect 头注释），本层
 * 无自身状态：读自身 session 的通知 + 转发「查看跳转 / 关闭移除」两个交互。
 */
import { computed } from 'vue'
import { useForkNoticeFeed } from '@/composables/effects/useForkNoticeEffect'
import { useSidebar } from '@/composables/features/sidebar/useSidebar'

export function useMessageStreamForkNotices(sessionId: () => string) {
  const { notices: forkNoticeFeed, dismissNotice: dismissForkNotice } = useForkNoticeFeed()
  // [W6] 顶层实例化 useSidebar：避免在 onView 回调内每次新建实例（composable 工厂模式反模式）。
  const { selectSession } = useSidebar()
  /** 当前 session 的 ForkNotice 列表（响应式，feed 推送自动更新） */
  const forkNotices = computed(() => forkNoticeFeed(sessionId()))
  /** 点击查看 → 跳转到分支 session（selectSession 载入 panel） */
  function onForkNoticeView(newSessionId: string): void {
    void selectSession(newSessionId)
  }
  /** 点击关闭 × → 移除该条通知（路由键 = 当前 session） */
  function onForkNoticeDismiss(noticeId: number): void {
    dismissForkNotice(sessionId(), noticeId)
  }
  return { forkNotices, onForkNoticeView, onForkNoticeDismiss }
}
