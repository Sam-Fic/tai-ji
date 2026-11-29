/**
 * 终端焦点态（窗口级）——ADR-0200 快捷键接管清单的焦点判定依据。
 *
 * 数据流：renderer xterm focus/blur → TERMINAL_FOCUS_CHANGED IPC（fire-and-forget）→
 * privileged-handlers 写入本模块 → window-factory before-input-event 读。
 * 只服务「按键时终端是否聚焦」一个判定，语义 = 终端聚焦时 Ctrl+R 等是 shell 内建
 * 语义（反向历史搜索等），接管清单不得盲吞（branch-review must-fix 修复）。
 * WeakMap 随窗口回收，无清理义务；缺省（从未上报）= 未聚焦 = 按接管清单吞（保守侧：
 * 误吞 shell 键只发生在用户已在终端打过焦点之后的场景，缺省保护对话输入框防误触
 * reload 的原始动机）。
 */
const terminalFocusStates = new WeakMap<Electron.BrowserWindow, boolean>()

export function setTerminalFocused(win: Electron.BrowserWindow, focused: boolean): void {
  terminalFocusStates.set(win, focused === true)
}

export function isTerminalFocused(win: Electron.BrowserWindow): boolean {
  return terminalFocusStates.get(win) === true
}
