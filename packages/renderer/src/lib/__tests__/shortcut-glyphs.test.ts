/**
 * 快捷键显示符号单一出口单测（ADR-0200）。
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

// ======== 来源：remote-mode-handling.test.ts（remote-host-parity F25–F32 seam 判据 +
// 提示键登记——lib 纯函数单测同目录归并；@taiji/core 仅 seam 图消费，shortcut-glyphs
// 图零 core 依赖，互不干扰）========
const coreState = vi.hoisted(() => ({ remote: false }))
vi.mock('@taiji/core', () => ({
  isRemoteProxyMode: () => coreState.remote,
}))

import {
  REMOTE_HANDLING_HINTS,
  guardRemoteHandling,
  remoteHandlingActive,
  type RemoteHandlingHintKind,
} from '../remote-mode-handling'

const ALL_KINDS = Object.keys(REMOTE_HANDLING_HINTS) as RemoteHandlingHintKind[]

describe('remote-mode-handling seam（F25–F32 判据 + 提示键登记）', () => {
  beforeEach(() => {
    coreState.remote = false
  })

  it('本地模式：guard 恒 false 且零通知，remoteHandlingActive false（调用方行为不变）', () => {
    const notify = vi.fn()
    for (const kind of ALL_KINDS) {
      expect(guardRemoteHandling(kind, notify)).toBe(false)
    }
    expect(notify).not.toHaveBeenCalled()
    expect(remoteHandlingActive()).toBe(false)
  })

  it('远程模式：guard 返回 true 并以登记键回调（九键逐一），remoteHandlingActive true', () => {
    coreState.remote = true
    const notify = vi.fn()
    for (const kind of ALL_KINDS) {
      notify.mockClear()
      expect(guardRemoteHandling(kind, notify)).toBe(true)
      expect(notify).toHaveBeenCalledTimes(1)
      expect(notify).toHaveBeenCalledWith(REMOTE_HANDLING_HINTS[kind])
    }
    expect(remoteHandlingActive()).toBe(true)
  })

  it('登记表 keyspace 全部落在 remoteMode.* 命名空间（文案键对账锚）', () => {
    for (const key of Object.values(REMOTE_HANDLING_HINTS)) {
      expect(key.startsWith('remoteMode.')).toBe(true)
    }
    // 九个处置点一个不少（F25–F32 = exportLocalOnly / speakDisabled / attachPickGuide /
    // extensionDirInstall / oauthCallback / quotaCookieRefresh / importScanHost /
    // importScanLocal / revealDisabled）
    expect(ALL_KINDS).toHaveLength(9)
  })
})
