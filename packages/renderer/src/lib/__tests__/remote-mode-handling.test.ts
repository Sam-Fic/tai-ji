// @vitest-environment node
// remote-mode-handling seam 单测（remote-host-parity F25–F32 seam 判据 + 提示键登记）。
//
// lib 纯函数单测同目录归并：@taiji/core 仅 seam 图消费，本图零 core 依赖（vi.mock 打断）。
import { describe, it, expect, beforeEach, vi } from 'vitest'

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
