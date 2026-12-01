/**
 * 快捷键显示符号单一出口单测（ADR-0207）。
 *
 * 收敛前符号词表有 4 处独立实现；本测试锁死统一后的输出契约（三平台各一套期望），
 * 消费方（useAppCommands / SystemShortcutSection / usePlatformShortcut /
 * useSearchModalDeps）不再各自持有词表。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const chromeCapsMock = vi.hoisted(() => ({
  glyphs: 'mac' as 'mac' | 'win',
}))

vi.mock('@/composables/effects/usePlatformChrome', () => ({
  getChromeCaps: () => ({ shortcutGlyphs: chromeCapsMock.glyphs }),
}))

import { formatShortcut } from '../shortcut-glyphs'

beforeEach(() => {
  chromeCapsMock.glyphs = 'mac'
})

describe('formatShortcut（mac 符号体）', () => {
  it('mod 前缀：⌘N / ⌘⇧G（符号无分隔符）', () => {
    expect(formatShortcut('mod+n')).toBe('⌘N')
    expect(formatShortcut('mod+shift+g')).toBe('⌘⇧G')
    expect(formatShortcut('mod+alt+f')).toBe('⌘⌥F')
  })

  it('特殊键令牌：↵ / Esc / Space', () => {
    expect(formatShortcut('mod+enter')).toBe('⌘↵')
    expect(formatShortcut('escape')).toBe('Esc')
    expect(formatShortcut('mod+space')).toBe('⌘Space')
  })

  it('cmd/command 别名与 mod 等价', () => {
    expect(formatShortcut('cmd+n')).toBe('⌘N')
    expect(formatShortcut('command+shift+p')).toBe('⌘⇧P')
  })
})

describe('formatShortcut（win/linux 单词体）', () => {
  beforeEach(() => {
    chromeCapsMock.glyphs = 'win'
  })

  it('Ctrl+N / Ctrl+Shift+G（单词 + 加号分隔）', () => {
    expect(formatShortcut('mod+n')).toBe('Ctrl+N')
    expect(formatShortcut('mod+shift+g')).toBe('Ctrl+Shift+G')
    expect(formatShortcut('mod+alt+f')).toBe('Ctrl+Alt+F')
  })

  it('ctrl 令牌映射为 Ctrl（与 mod 同词）', () => {
    expect(formatShortcut('ctrl+k')).toBe('Ctrl+K')
  })
})
