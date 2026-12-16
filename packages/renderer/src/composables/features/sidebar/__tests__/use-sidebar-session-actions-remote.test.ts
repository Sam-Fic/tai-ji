// MS1（F25）远程会话 JSONL 导出提示单测：守卫先于 IPC + 本地行为不变。
//
// 驱动形态：直接构造 useSidebarSessionActions（构造面轻——useChat / 导出 api /
// SearchModalDeps mock，其余 handler 不在本测路径）；seam flag 驱动两态。
// 断言面：
// 1. 远程模式：onExportSessionJsonl 不发 exportSessionJsonl IPC（main 侧 copyFile/三树
//    校验不会执行 → EPATH 不可读错误不可能出现），toast 呈「仅本地会话可导出」提示键。
// 2. 本地模式：IPC 正常发起（行为不变），无提示 toast。
import { ref } from 'vue'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useToast } from '@/composables/useToast'

const remoteSeam = vi.hoisted(() => ({ remote: false }))
vi.mock('@/lib/remote-mode-handling', () => ({
  guardRemoteHandling: (kind: string, notify: (key: string) => void) => {
    if (!remoteSeam.remote) return false
    notify(`remoteMode.${kind}`)
    return true
  },
  remoteHandlingActive: () => remoteSeam.remote,
}))

const exportMocks = vi.hoisted(() => ({ exportSessionJsonl: vi.fn() }))
vi.mock('@/api/domains/session-export', () => exportMocks)

const chatMocks = vi.hoisted(() => ({ abort: vi.fn() }))
vi.mock('@/composables/features/chat/useChat', () => ({
  useChat: () => ({ abort: chatMocks.abort }),
}))

vi.mock('@/composables/features/search/useSearchModalDeps', () => ({
  useSearchModalDeps: () => ({}),
}))

import { useSidebarSessionActions } from '../useSidebarSessionActions'

/** 构造参数（本测路径只触 onExportSessionJsonl；其余 handler 桩为 no-op） */
function buildActions() {
  return useSidebarSessionActions({
    selectSession: vi.fn(),
    restoreSession: vi.fn(),
    newSession: vi.fn(),
    loadSessions: vi.fn(),
    renameSession: vi.fn(),
    archiveSession: vi.fn(),
    deleteFolder: vi.fn(),
    assignSessionToProject: vi.fn(),
    renameOpen: ref(false),
    targetSessionId: ref(''),
  })
}

function toastMessages(): string[] {
  return useToast().toasts.value.map((toast) => toast.message)
}

beforeEach(() => {
  remoteSeam.remote = false
  exportMocks.exportSessionJsonl.mockReset()
  exportMocks.exportSessionJsonl.mockResolvedValue({ status: 'canceled' })
  useToast().toasts.value = []
})

afterEach(() => {
  remoteSeam.remote = false
})

describe('MS1（F25）：远程会话 JSONL 导出显式提示', () => {
  it('远程模式：导出入口不发 IPC + toast「仅本地会话可导出」（不触发 EPATH）', async () => {
    remoteSeam.remote = true
    await buildActions().onExportSessionJsonl({ sessionId: 's-remote-1' })
    expect(exportMocks.exportSessionJsonl).not.toHaveBeenCalled()
    // renderer i18n setup 解析真实 zh-CN 文案（用户可见断言）
    expect(toastMessages()).toEqual(['仅本地会话可导出'])
  })

  it('本地模式：IPC 正常发起，无提示 toast（行为不变）', async () => {
    await buildActions().onExportSessionJsonl({ sessionId: 's-local-1' })
    expect(exportMocks.exportSessionJsonl).toHaveBeenCalledTimes(1)
    expect(exportMocks.exportSessionJsonl).toHaveBeenCalledWith({ sessionId: 's-local-1' })
    expect(toastMessages()).toEqual([])
  })
})
