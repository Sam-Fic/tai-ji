/**
 * usePlatformShortcut —— 跨平台快捷键显示符号格式化。
 *
 * 实现已收敛至 lib/shortcut-glyphs（ADR-0200）：本文件只保留 formatKbd 外壳
 * （自动补 mod 前缀的历史语义），符号词表与拼接规则不再本地持有。
 *
 * 用法：
 * ```ts
 * const { formatKbd } = usePlatformShortcut()
 * formatKbd('n')        // mac→'⌘N', win→'Ctrl+N'
 * formatKbd('shift+g')  // mac→'⌘⇧G', win→'Ctrl+Shift+G'
 * ```
 */
import { formatShortcut } from '@/lib/shortcut-glyphs'

export function usePlatformShortcut(): { formatKbd: (key: string) => string } {
  function formatKbd(key: string): string {
    return formatShortcut(`mod+${key}`)
  }

  return { formatKbd }
}
