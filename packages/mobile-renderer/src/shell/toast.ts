// toast —— 移动壳轻量 Toast 通道（mobile-v3 §17.4 / AC-33；原型 #toast role=status 形态）。
//
// 承载边界（§17.4）：低风险确认行——本端动作的成功确认（复制成功、偏好切换成功）与中性
// 跨端提示（已在其它端处理这类「别处已生效」告知）。错误/警示不经此通道：错误面 =
// ErrorBar 全局错误条（需用户确认的失败反馈）+ 流内 notice/错误行（会话动作回执），
// Toast 不与之混槽。
//
// 形态：模块级单槽（覆盖式，null = 不渲染）+ views/ShellToast.vue 纯展示消费
// （shell 持状态、views 持呈现，依赖方向 views → shell，对齐 ErrorBar 同构分工）；
// App.vue 壳根挂载，路由态无关常驻。
//
// 全局态（无会话域）：Toast 是壳级瞬时确认行，无 sessionId 归属（触发点自带目标分区，
// 如 appendActionNotice），ADR-0049 per-session 分区不适用（分区键不存在）。
//
// 自动消退的裁决口径：单次 setTimeout 淘汰属**显示语义**——呈现窗期满自然撤展，
// 不是时间阈值判死/等待机制（ADR-0190 白名单口径）：不判死任务、不终止流程、无重试/
// 恢复语义挂载其上；失败显式上报路径（ErrorBar / 流内错误行）不经本通道，淘汰只影响
// 「成功确认行显示多久」。对照 error-bar 禁自动消失的差异：错误条承载失败反馈需保持
// 在场供确认，Toast 承载成功确认无确认义务，窗期满撤展即显示周期。
import { ref } from 'vue'

/** 单条 Toast 显示窗时长（ms）——显示语义常量（呈现窗期，非任务超时） */
export const TOAST_DISPLAY_MS = 2000

/**
 * 当前 Toast 文本（null = 不渲染；ShellToast 消费）。
 * @data-owner #117 —— mobile 壳 Toast 单槽文本（模块级单例 UI 瞬态，无会话域）
 */
export const toastMessage = ref<string | null>(null)

let hideTimer: ReturnType<typeof setTimeout> | null = null

/** 展示一条成功确认 Toast（覆盖式单槽；窗期满自动撤展，后发覆盖先发） */
export function showToast(text: string): void {
  toastMessage.value = text
  if (hideTimer !== null) clearTimeout(hideTimer)
  hideTimer = setTimeout(() => {
    // 显示语义淘汰：仅撤展本条（后发覆盖时此回调早已被 clearTimeout 摘除）
    toastMessage.value = null
    hideTimer = null
  }, TOAST_DISPLAY_MS)
}

/** 清空单槽文本（模块级 ref 跨用例隔离；ShellToast 卸载不持久态，生产代码无调用点） */
function resetToastForTest(): void {
  if (hideTimer !== null) clearTimeout(hideTimer)
  hideTimer = null
  toastMessage.value = null
}

/** 测试后门命名空间（生产代码禁止消费，对齐 error-bar __testing 先例） */
export const __testing = { resetToastForTest }
