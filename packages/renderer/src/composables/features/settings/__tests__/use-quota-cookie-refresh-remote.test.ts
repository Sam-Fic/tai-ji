// MS6（F30）远程 quota cookie 刷新禁用单测：view.remoteDisabled 禁用态 + refreshCookie 零 IPC
// + 本地行为不变。
//
// 驱动形态：直接构造 createCookieRefreshController（inputs 全为可控函数；refreshQuotaCookie
// IPC 与 seam mock；saveCookie/onRefreshed spy）。断言面：
// 1. 远程模式：view.remoteDisabled = true（CodingPlanSection 据此禁用按钮 + 呈提示）；
//    refreshCookie() 不发 QUOTA_REFRESH_COOKIE IPC（main 隐藏窗口刷新器不启动）。
// 2. 本地模式：remoteDisabled false；refreshCookie() 正常走 IPC → saveCookie → 成功态。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const remoteSeam = vi.hoisted(() => ({ remote: false }))
vi.mock('@/lib/remote-mode-handling', () => ({
  guardRemoteHandling: (kind: string, notify: (key: string) => void) => {
    if (!remoteSeam.remote) return false
    notify(`remoteMode.${kind}`)
    return true
  },
  remoteHandlingActive: () => remoteSeam.remote,
}))

const ipcMocks = vi.hoisted(() => ({ refreshQuotaCookie: vi.fn() }))
vi.mock('@/lib/ipc', () => ({ refreshQuotaCookie: ipcMocks.refreshQuotaCookie }))

import { createCookieRefreshController } from '../useQuotaConfigureCookieRefresh'

/** 标准 inputs（cookie 形态 + fetcher 在册 + 类型未变更 → available true） */
function buildInputs() {
  return {
    t: (key: string, _params?: Record<string, unknown>) => key,
    providerId: () => 'prov-1',
    fetcherId: () => 'mimo',
    savedFetcher: () => 'mimo',
    isCookieAuth: () => true,
    saveCookie: vi.fn(async () => ({ ok: true })),
    onRefreshed: vi.fn(async () => {}),
  }
}

beforeEach(() => {
  remoteSeam.remote = false
  ipcMocks.refreshQuotaCookie.mockReset()
  ipcMocks.refreshQuotaCookie.mockResolvedValue({ ok: true, cookie: 'session=abc' })
})

afterEach(() => {
  remoteSeam.remote = false
})

describe('MS6（F30）：远程 quota cookie 刷新禁用', () => {
  it('远程模式：view.remoteDisabled true，refreshCookie 零 IPC（main 刷新器不启动）', async () => {
    remoteSeam.remote = true
    const inputs = buildInputs()
    const ctrl = createCookieRefreshController(inputs)
    expect(ctrl.view.value.remoteDisabled).toBe(true)
    // available 独立于远程禁用：入口仍渲染（提示要先解释为什么不可用）
    expect(ctrl.view.value.available).toBe(true)
    await ctrl.refreshCookie()
    expect(ipcMocks.refreshQuotaCookie).not.toHaveBeenCalled()
    expect(inputs.saveCookie).not.toHaveBeenCalled()
  })

  it('本地模式：remoteDisabled false，refreshCookie 正常 IPC → 落盘 → 成功态（行为不变）', async () => {
    const inputs = buildInputs()
    const ctrl = createCookieRefreshController(inputs)
    expect(ctrl.view.value.remoteDisabled).toBe(false)
    await ctrl.refreshCookie()
    expect(ipcMocks.refreshQuotaCookie).toHaveBeenCalledWith({ fetcherId: 'mimo', providerId: 'prov-1' })
    expect(inputs.saveCookie).toHaveBeenCalledWith('prov-1', 'session=abc')
    expect(inputs.onRefreshed).toHaveBeenCalledTimes(1)
    expect(ctrl.view.value.result).toBe('ok')
  })
})
