/**
 * useCopy —— 复制到剪贴板 + 反馈态 composable。
 *
 * 抽自 Turn.vue 的局部 copy 逻辑，供 Turn（user/summary 复制）、MarkdownRenderer
 * （代码块复制）等复用，消除复制反馈态逻辑重复。单一真相源。
 *
 * - navigator.clipboard.writeText 写入剪贴板；**写入成功才置 copied 反馈态**（mobile-v3 P0
 *   R-①-2：旧形态先发起写入再同步置反馈且吞错——权限拒绝（NotAllowedError）时按钮仍显
 *   「已复制」= 假成功；现写入失败静默不置位，反馈以写入成功为准。桌面剪贴板恒可用，
 *   桌面无可见变化）。
 * - copied ref 记录最近复制的 key，COPIED_FEEDBACK_MS 后清除；连续复制时后者覆盖前者的定时。
 */
import { ref } from 'vue'

/** 复制反馈持续时长（ms）—— 与原 Turn.vue 局部常量一致 */
const COPIED_FEEDBACK_MS = 1200

export function useCopy() {
  /** 最近复制的 key（null = 无反馈态）；调用方用它切换 Copy/Check 图标 */
  const copied = ref<string | null>(null)
  let resetTimer: ReturnType<typeof setTimeout> | null = null
  /** 最后一次发起序号：成功回调只认最新发起——并发双写时先发后至的成功不覆写反馈态 */
  let issueSeq = 0

  function copy(text: string, key: string): void {
    // 非安全上下文（LAN http，如移动壳远程访问）navigator.clipboard 为 undefined——同步
    // 访问 .writeText 即抛 TypeError，.catch 接不住同步 throw；先检查静默降级
    // （对齐 OAuthDialog onCopyCode 的 !clipboard 分支先例）。
    if (!navigator.clipboard) return
    // 反馈以写入成功为准：成功分支置 key 并起反馈窗；失败分支静默不置位
    // （权限拒绝等不假成功——旧形态先置位后吞错的修复，R-①-2）。
    // 发起序号判重（card-02-1）：writeText 并发时后发起者序号更大——先发后至的成功回调
    // 不覆写反馈态（剪贴板实际内容是最后一次写入，「已复制」必须跟随最后一次发起）。
    const ticket = ++issueSeq
    navigator.clipboard.writeText(text).then(() => {
      if (ticket !== issueSeq) return // 迟到成功：已有更新的写入发起，不覆写
      copied.value = key
      if (resetTimer) clearTimeout(resetTimer)
      resetTimer = setTimeout(() => {
        // 仅当仍是本次 key 时才清，避免被更新的 copy 覆盖
        if (copied.value === key) copied.value = null
      }, COPIED_FEEDBACK_MS)
    }, () => {
      /* 写入失败静默：不置反馈态（非关键路径，不阻塞 UI、不假成功） */
    })
  }

  return { copied, copy }
}
