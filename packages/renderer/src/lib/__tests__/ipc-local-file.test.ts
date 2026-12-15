/**
 * renderer lib/ipc 的 local-file 打开封装单测（增量覆盖率补测）。
 *
 * 模块在 import 时读取 window.electronAPI（const api = ...），所以每个用例
 * 先 stubGlobal 再 resetModules + 动态 import，拿到读取当次全局的模块实例。
 */
import { describe, it, expect, vi, afterEach } from 'vitest'

type IpcModule = typeof import('../ipc')

async function loadIpc(api: unknown): Promise<IpcModule> {
  vi.stubGlobal('electronAPI', api)
  vi.resetModules()
  return import('../ipc')
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('localFileOpenInBrowser', () => {
  it('透传 preload 通道入参并返回结果', async () => {
    const call = vi.fn().mockResolvedValue({ ok: true })
    const ipc = await loadIpc({ localFileOpenInBrowser: call })
    await expect(ipc.localFileOpenInBrowser('/abs/report.html')).resolves.toEqual({ ok: true })
    expect(call).toHaveBeenCalledWith('/abs/report.html')
  })

  it('无 IPC（web/mock / 旧 preload）→ reject，不静默无反应', async () => {
    const ipc = await loadIpc(undefined)
    await expect(ipc.localFileOpenInBrowser('/abs/report.html')).rejects.toThrow(
      'localFileOpenInBrowser unavailable',
    )
  })
})
