// MS3（F27）远程附件/图片选择引导单测：守卫先于 pickFile + 不写裸路径 + 本地 pickFile 不变。
//
// 驱动形态：直接构造 useCommandPopoverTrigger（useI18n / useCommandStore / useSearchModal /
// pickFile / seam mock，inputRef 用 ShellInputInstance 形状桩）；seam flag 驱动两态。
// 断言面：
// 1. 远程模式：attach / image 两路均不发 pickFile IPC、不向输入区插任何 chip（客户端裸
//    路径不入消息），toast 呈粘贴/拖拽引导。
// 2. 本地模式：pickFile 正常发起（image 命中路径 → insertImageBadge；attach → file chip
//    通路不变），slash 路不受守卫影响。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ref } from 'vue'
import { useToast } from '@/composables/useToast'
import type { ShellInputInstance } from '../composer-shell'

const remoteSeam = vi.hoisted(() => ({ remote: false }))
vi.mock('@/lib/remote-mode-handling', () => ({
  guardRemoteHandling: (kind: string, notify: (key: string) => void) => {
    if (!remoteSeam.remote) return false
    notify(`remoteMode.${kind}`)
    return true
  },
  remoteHandlingActive: () => remoteSeam.remote,
}))

const ipcMocks = vi.hoisted(() => ({ pickFile: vi.fn() }))
vi.mock('@/lib/ipc', () => ({ pickFile: ipcMocks.pickFile }))

const commandStoreMocks = vi.hoisted(() => ({
  pendingSlash: { value: null },
  clearPendingSlash: vi.fn(),
}))
vi.mock('@/composables/features/command/useCommandStore', () => ({
  useCommandStore: () => commandStoreMocks,
}))

const searchModalMocks = vi.hoisted(() => ({ isOpen: { value: false } }))
vi.mock('@taiji/core', () => ({
  useSearchModal: () => searchModalMocks,
}))

import { useCommandPopoverTrigger } from '../useCommandPopoverTrigger'

/** ShellInputInstance 形状桩（本测只断言 focus/insert* 调用面） */
function buildInputRef() {
  const instance = {
    focus: vi.fn(),
    insertImageBadge: vi.fn(),
    insertFileChip: vi.fn(),
    saveSelection: vi.fn(),
  }
  return { instance, inputRef: ref(instance as unknown as ShellInputInstance) }
}

function buildTrigger() {
  const { instance, inputRef } = buildInputRef()
  const trigger = useCommandPopoverTrigger(inputRef, ref('s-1'))
  return { instance, trigger }
}

function toastMessages(): string[] {
  return useToast().toasts.value.map((toast) => toast.message)
}

beforeEach(() => {
  remoteSeam.remote = false
  ipcMocks.pickFile.mockReset()
  ipcMocks.pickFile.mockResolvedValue({ canceled: true, path: null })
  useToast().toasts.value = []
})

afterEach(() => {
  remoteSeam.remote = false
})

describe('MS3（F27）：远程附件/图片选择引导', () => {
  it('远程模式 attach：不发 pickFile、不插 file chip，toast 呈粘贴/拖拽引导', async () => {
    remoteSeam.remote = true
    const { instance, trigger } = buildTrigger()
    await trigger.onAddSelect('attach')
    expect(ipcMocks.pickFile).not.toHaveBeenCalled()
    expect(instance.insertFileChip).not.toHaveBeenCalled()
    expect(instance.insertImageBadge).not.toHaveBeenCalled()
    expect(toastMessages()).toEqual(['请使用粘贴/拖拽添加附件（内容将上传到主机）'])
  })

  it('远程模式 image：不发 pickFile、不插 image chip（裸路径不入消息）', async () => {
    remoteSeam.remote = true
    const { instance, trigger } = buildTrigger()
    await trigger.onAddSelect('image')
    expect(ipcMocks.pickFile).not.toHaveBeenCalled()
    expect(instance.insertImageBadge).not.toHaveBeenCalled()
    expect(toastMessages()).toEqual(['请使用粘贴/拖拽添加附件（内容将上传到主机）'])
  })

  it('本地模式 attach：pickFile 正常发起，取消路径静默（行为不变）', async () => {
    const { instance, trigger } = buildTrigger()
    await trigger.onAddSelect('attach')
    expect(ipcMocks.pickFile).toHaveBeenCalledTimes(1)
    expect(instance.insertFileChip).not.toHaveBeenCalled()
    expect(toastMessages()).toEqual([])
  })

  it('本地模式 image 命中路径：insertImageBadge（needsMigrate=false）不变', async () => {
    ipcMocks.pickFile.mockResolvedValue({ canceled: false, path: '/Users/local/pic.png' })
    const { instance, trigger } = buildTrigger()
    await trigger.onAddSelect('image')
    expect(ipcMocks.pickFile).toHaveBeenCalledTimes(1)
    expect(instance.insertImageBadge).toHaveBeenCalledWith('/Users/local/pic.png', 'pic.png', 'pic.png', false)
    expect(toastMessages()).toEqual([])
  })

  it('远程模式 slash 路：守卫不覆盖 slash（命令浮层不受影响）', async () => {
    remoteSeam.remote = true
    const { instance, trigger } = buildTrigger()
    await trigger.onAddSelect('slash')
    expect(ipcMocks.pickFile).not.toHaveBeenCalled()
    expect(instance.saveSelection).toHaveBeenCalled()
    expect(trigger.cmdOpen.value).toBe(true)
    expect(trigger.cmdType.value).toBe('slash')
    expect(toastMessages()).toEqual([])
  })
})
