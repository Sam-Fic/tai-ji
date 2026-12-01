/**
 * shortcut-glyphs —— 快捷键显示符号单一出口（多 OS 体验统一，ADR-0200）。
 *
 * 收敛前这里有 4 处独立实现（usePlatformShortcut / useAppCommands /
 * SystemShortcutSection / lib/platform.isMacPlatform），符号词表与拼接规则各写各的。
 * 现统一为本模块：符号风格读 ChromeCapabilities.shortcutGlyphs（平台约定差异，
 * 登记为 os-convention——mac 用户期待 ⌘⇧⌥，win/linux 期待 Ctrl+Shift+Alt，不收敛）。
 *
 * 匹配侧不受影响：`mod = metaKey || ctrlKey` 的判定在 core 侧早已统一。
 *
 * 令牌词表（大小写不敏感）：
 * - mod / cmd / command → ⌘ | Ctrl
 * - shift → ⇧ | Shift；alt / option → ⌥ | Alt；ctrl / control → ⌃ | Ctrl
 * - enter / return → ↵；escape / esc → Esc；space → Space
 * - 其余单字符 → 大写；多字符令牌原样透传
 *
 * 用法：
 *   formatShortcut('mod+shift+g')  // mac→'⌘⇧G'  win→'Ctrl+Shift+G'
 *   formatShortcut('mod+n')        // mac→'⌘N'   win→'Ctrl+N'
 *   formatShortcut('n')            // 无 mod 前缀时不补（要补显式写 'mod+n'）
 */
import { getChromeCaps } from '@/composables/effects/usePlatformChrome'

const GLYPHS = {
  mac: { mod: '⌘', shift: '⇧', alt: '⌥', ctrl: '⌃', sep: '' },
  win: { mod: 'Ctrl', shift: 'Shift', alt: 'Alt', ctrl: 'Ctrl', sep: '+' },
} as const

/** 把逻辑快捷键令牌串格式化为平台显示符号。 */
export function formatShortcut(key: string): string {
  const g = GLYPHS[getChromeCaps().shortcutGlyphs]
  const parts = key
    .toLowerCase()
    .split('+')
    .filter(Boolean)
    .map((t) => {
      if (t === 'mod' || t === 'cmd' || t === 'command') return g.mod
      if (t === 'shift') return g.shift
      if (t === 'alt' || t === 'option') return g.alt
      if (t === 'ctrl' || t === 'control') return g.ctrl
      if (t === 'enter' || t === 'return') return '↵'
      if (t === 'escape' || t === 'esc') return 'Esc'
      if (t === 'space') return 'Space'
      return t.length === 1 ? t.toUpperCase() : t
    })
  return parts.join(g.sep)
}
