// MS4（F28）远程 extension 本地目录安装显式报错单测：守卫先于 extension.installDir RPC
// + npm/git 通道不变。
//
// 驱动形态：mount ExtensionInstallFlow（settings transport 桩注入 dir/npm/git 三路 spy；
// seam flag 驱动两态）。切 dir tab → 填路径 → Input @keyup.enter 触发 onInstall。
// 断言面：
// 1. 远程模式：dir 提交不发 installExtensionDir RPC，错误行显式呈现「本地目录安装需在
//    主机侧操作」（renderer i18n setup 解析真实 zh-CN 文案）。
// 2. 本地模式：dir 提交正常发起 RPC（行为不变）；npm 单步直装不受远程守卫影响。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { provideSettingsTransport } from '@taiji/core/domain/settings'
import { makeSettingsTransportStub } from '@taiji/core/testing'
import ExtensionInstallFlow from '../ExtensionInstallFlow.vue'

const remoteSeam = vi.hoisted(() => ({ remote: false }))
vi.mock('@/lib/remote-mode-handling', () => ({
  guardRemoteHandling: (kind: string, notify: (key: string) => void) => {
    if (!remoteSeam.remote) return false
    notify(`remoteMode.${kind}`)
    return true
  },
  remoteHandlingActive: () => remoteSeam.remote,
}))

const transportSpies = vi.hoisted(() => ({
  installDir: vi.fn(async () => ({ tempDir: '/tmp/ext-stage', candidates: [] })),
  installNpm: vi.fn(async () => undefined),
  installGit: vi.fn(async () => ({ tempDir: '/tmp/ext-stage', candidates: [] })),
}))

function provideSpiedTransport(): void {
  provideSettingsTransport(makeSettingsTransportStub({
    installExtensionDir: transportSpies.installDir,
    installExtension: transportSpies.installNpm,
    installExtensionGitRepository: transportSpies.installGit,
  }))
}

async function mountFlow() {
  const w = mount(ExtensionInstallFlow, { props: { extensions: [] } })
  await flushPromises()
  return w
}

/** 切 dir tab → 填路径 → enter 触发 onInstall */
async function submitDir(w: ReturnType<typeof mount>, path = '/Users/local/my-extension'): Promise<void> {
  const dirTab = w.findAll('button').find((b) => b.text() === 'Local Dir')
  if (!dirTab) throw new Error('dir tab 未找到')
  await dirTab.trigger('click')
  await flushPromises()
  const input = w.find('[data-testid="install-input"]')
  await input.setValue(path)
  await input.trigger('keyup.enter')
  await flushPromises()
}

beforeEach(() => {
  remoteSeam.remote = false
  transportSpies.installDir.mockClear()
  transportSpies.installNpm.mockClear()
  transportSpies.installGit.mockClear()
  provideSpiedTransport()
})

afterEach(() => {
  remoteSeam.remote = false
})

describe('MS4（F28）：远程 extension 本地目录安装显式报错', () => {
  it('远程模式 dir 提交：不发 installExtensionDir RPC，错误行显式说明原因', async () => {
    remoteSeam.remote = true
    const w = await mountFlow()
    await submitDir(w)
    expect(transportSpies.installDir).not.toHaveBeenCalled()
    expect(w.text()).toContain('本地目录安装需在主机侧操作')
  })

  it('远程模式 dir 提交不拦 npm：切回 npm 提交仍直装（npm/git 通道不变）', async () => {
    remoteSeam.remote = true
    const w = await mountFlow()
    const npmTab = w.findAll('button').find((b) => b.text() === 'npm')
    if (!npmTab) throw new Error('npm tab 未找到')
    await npmTab.trigger('click')
    await flushPromises()
    const input = w.find('[data-testid="install-input"]')
    await input.setValue('some-pkg')
    await input.trigger('keyup.enter')
    await flushPromises()
    expect(transportSpies.installNpm).toHaveBeenCalledWith('npm:some-pkg')
    expect(transportSpies.installDir).not.toHaveBeenCalled()
  })

  it('本地模式 dir 提交：RPC 正常发起，无错误行（行为不变）', async () => {
    const w = await mountFlow()
    await submitDir(w, '/Users/local/another-ext')
    expect(transportSpies.installDir).toHaveBeenCalledWith('/Users/local/another-ext')
    expect(w.text()).not.toContain('本地目录安装需在主机侧操作')
  })
})
