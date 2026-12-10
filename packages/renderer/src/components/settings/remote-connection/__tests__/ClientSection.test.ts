/**
 * ClientSection（远程连接 · 卡 2「连接其他主机」，M2 页面合并后原 RemoteLinkPage 降级）单测。
 *
 * 覆盖：主机清单渲染（名称/地址/最后连接时间/从未连接）、连接钮经 store 派发 record
 * 直连预填、添加主机粘贴串解析（非法报错不跳转 / 合法预填 parts + savable / 派发后粘贴框
 * 清空）、手动输入入口、行内编辑保存透传 rlHostsSave（token 留空 = 保留原值）、移除确认
 * 透传 rlHostsRemove。
 * GroupCard/ConfirmDialog 的 portal/teleport 断言统一走 body 查询。
 *
 * 运行：cd packages/renderer && npx vitest run src/components/settings/remote-connection/__tests__/ClientSection.test.ts
 */
import { createPinia, setActivePinia } from 'pinia'
import { DOMWrapper, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RemoteHostView, RemoteLinkStatus } from '@taiji/shared'

const ipc = vi.hoisted(() => ({
  rlGetStatus: vi.fn(),
  rlOnStatusUpdated: vi.fn(),
  rlDiscover: vi.fn(),
  rlOnDiscoverResult: vi.fn(),
  rlConnect: vi.fn(),
  rlDisconnect: vi.fn(),
  rlRestartRuntime: vi.fn(),
  rlHostsList: vi.fn(),
  rlHostsSave: vi.fn(),
  rlHostsRemove: vi.fn(),
}))
vi.mock('@/lib/ipc', () => ipc)

const toastMocks = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn(), warning: vi.fn(), success: vi.fn() }))
vi.mock('@/composables/useToast', () => ({ useToast: () => toastMocks }))

import ClientSection from '@/components/settings/remote-connection/ClientSection.vue'
import { useRemoteLink } from '@/composables/useRemoteLink'
import zhCN from '@/i18n/locales/zh-CN'

const VALID_TOKEN = 'f3a9c21e88b74d05a6c1e9f7b2d84a10c6f35e89a1d7b4c2e9f03a58d6b1c74f'

function makeHost(overrides: Partial<RemoteHostView> = {}): RemoteHostView {
  return {
    id: 'host-1',
    name: 'mac-mini',
    host: '192.168.1.20',
    port: 8718,
    lastConnectedAt: 1700000000000,
    createdAt: 1690000000000,
    ...overrides,
  }
}

let wrapper: VueWrapper | null = null
let statusListener: ((s: RemoteLinkStatus) => void) | null = null

function byTestId(testid: string): DOMWrapper<Element> | null {
  const el = document.body.querySelector(`[data-testid="${testid}"]`)
  return el ? new DOMWrapper(el) : null
}

/** Input 原语根 = input 元素（testid 落在元素本体），直读 value / setValue */
function inputOf(testid: string): DOMWrapper<Element> {
  const el = byTestId(testid)
  expect(el, `${testid} 应存在`).not.toBeNull()
  return el!
}

beforeEach(() => {
  setActivePinia(createPinia())
  document.body.innerHTML = ''
  vi.clearAllMocks()
  statusListener = null
  ipc.rlOnStatusUpdated.mockImplementation((cb: (s: RemoteLinkStatus) => void) => {
    statusListener = cb
    return () => {}
  })
  ipc.rlGetStatus.mockResolvedValue({ phase: 'idle' })
  ipc.rlHostsList.mockResolvedValue([makeHost()])
  ipc.rlHostsSave.mockResolvedValue(makeHost({ name: 'renamed' }))
  ipc.rlHostsRemove.mockResolvedValue(undefined)
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

async function mountPage(): Promise<void> {
  wrapper = mount(ClientSection, { attachTo: document.body })
  await flushPromises()
}

describe('主机清单卡', () => {
  it('行渲染：名称 / 地址端口 / 最后连接时间', async () => {
    await mountPage()
    expect(byTestId('remote-link-host-row-host-1')?.text()).toContain('mac-mini')
    expect(byTestId('remote-link-host-row-host-1')?.text()).toContain('192.168.1.20:8718')
    expect(byTestId('remote-link-host-row-host-1')?.text()).toContain('最后连接')
  })

  it('无记录时空态提示', async () => {
    ipc.rlHostsList.mockResolvedValue([])
    await mountPage()
    expect(byTestId('remote-link-hosts-empty')?.text()).toBe(zhCN.settings.remoteLink.page.hostsEmpty)
  })

  it('从未连接的行显示「从未连接」', async () => {
    ipc.rlHostsList.mockResolvedValue([makeHost({ lastConnectedAt: undefined })])
    await mountPage()
    expect(byTestId('remote-link-host-row-host-1')?.text()).toContain(zhCN.settings.remoteLink.page.neverConnected)
  })

  it('connected 装饰：所连记录行渲染徽标，其余行无徽标', async () => {
    ipc.rlHostsList.mockResolvedValue([
      makeHost({ id: 'host-live', name: 'live-box', connected: true }),
      makeHost({ id: 'host-idle', name: 'idle-box', connected: false }),
    ])
    await mountPage()
    const badge = byTestId('remote-link-host-connected-host-live')
    expect(badge, '所连记录徽标应渲染').not.toBeNull()
    expect(badge?.text()).toBe(zhCN.settings.remoteLink.page.connectedBadge)
    expect(byTestId('remote-link-host-connected-host-idle')).toBeNull()
  })

  it('连接相位变化：重拉清单刷新 connected 徽标（打开页面后连接状态变了也跟随）', async () => {
    await mountPage()
    expect(byTestId('remote-link-host-connected-host-1')).toBeNull()
    ipc.rlHostsList.mockResolvedValueOnce([makeHost({ connected: true })])
    statusListener?.({ phase: 'connected' })
    await flushPromises()
    expect(ipc.rlHostsList).toHaveBeenCalledTimes(2)
    expect(byTestId('remote-link-host-connected-host-1'), '相位变化后徽标应出现').not.toBeNull()
  })

  it('相位级联合并：拉取途中的相位变化不并发重拉，落定后补拉一次', async () => {
    await mountPage()
    expect(ipc.rlHostsList).toHaveBeenCalledTimes(1)
    // 持对象持锁（闭包直写 let 会被 TS 流分析收窄成 never，调用点报 TS2349）
    const listGate: { resolve: ((hosts: RemoteHostView[]) => void) | null } = { resolve: null }
    ipc.rlHostsList.mockImplementationOnce(
      () => new Promise<RemoteHostView[]>((resolve) => { listGate.resolve = resolve }),
    )
    statusListener?.({ phase: 'resolving' })
    await flushPromises()
    statusListener?.({ phase: 'connecting' })
    statusListener?.({ phase: 'connected' })
    await flushPromises()
    // 首次拉取仍在途：级联相位不各自触发拉取
    expect(ipc.rlHostsList).toHaveBeenCalledTimes(2)
    listGate.resolve?.([makeHost({ connected: true })])
    await flushPromises()
    // 在途拉取落定后，排队的相位变化补拉一次
    expect(ipc.rlHostsList).toHaveBeenCalledTimes(3)
  })

  it('连接钮：store 派发 record 直连预填（对话框打开 + record preset）', async () => {
    await mountPage()
    await byTestId('remote-link-connect-host-1')!.trigger('click')
    const rl = useRemoteLink()
    expect(rl.dialogOpen.value).toBe(true)
    expect(rl.dialogPreset.value?.record?.id).toBe('host-1')
  })

  it('编辑：行内展开表单；非法端口报错；合法保存透传 rlHostsSave（token 留空 = 保留原值）', async () => {
    await mountPage()
    await byTestId('remote-link-edit-host-1')!.trigger('click')
    expect(byTestId('remote-link-edit-form-host-1')).not.toBeNull()
    await inputOf('remote-link-edit-port').setValue('0')
    await byTestId('remote-link-edit-save')!.trigger('click')
    expect(byTestId('remote-link-edit-error')?.text()).toBe(zhCN.settings.remoteLink.page.editErrorFormat)
    expect(ipc.rlHostsSave).not.toHaveBeenCalled()
    await inputOf('remote-link-edit-port').setValue('9000')
    await byTestId('remote-link-edit-save')!.trigger('click')
    await flushPromises()
    expect(ipc.rlHostsSave).toHaveBeenCalledWith({
      id: 'host-1', name: 'mac-mini', host: '192.168.1.20', port: 9000, token: undefined,
    })
    expect(toastMocks.info).toHaveBeenCalledWith(zhCN.settings.remoteLink.page.saved)
  })

  it('编辑：超长名称 / 地址（100 / 253 上界）报格式错误，不放行 rlHostsSave', async () => {
    await mountPage()
    await byTestId('remote-link-edit-host-1')!.trigger('click')
    await inputOf('remote-link-edit-name').setValue('x'.repeat(101))
    await byTestId('remote-link-edit-save')!.trigger('click')
    expect(byTestId('remote-link-edit-error')?.text()).toBe(zhCN.settings.remoteLink.page.editErrorFormat)
    expect(ipc.rlHostsSave).not.toHaveBeenCalled()
    await inputOf('remote-link-edit-name').setValue('mac-mini')
    await inputOf('remote-link-edit-host').setValue('h'.repeat(254))
    await byTestId('remote-link-edit-save')!.trigger('click')
    expect(byTestId('remote-link-edit-error')?.text()).toBe(zhCN.settings.remoteLink.page.editErrorFormat)
    expect(ipc.rlHostsSave).not.toHaveBeenCalled()
    await inputOf('remote-link-edit-host').setValue('a:b')
    await byTestId('remote-link-edit-save')!.trigger('click')
    expect(byTestId('remote-link-edit-error')?.text()).toBe(zhCN.settings.remoteLink.page.editErrorFormat)
    expect(ipc.rlHostsSave).not.toHaveBeenCalled()
  })
})

describe('移除（确认弹窗）', () => {
  it('移除钮出确认弹窗；确认透传 rlHostsRemove 并刷新清单', async () => {
    await mountPage()
    await byTestId('remote-link-remove-host-1')!.trigger('click')
    await flushPromises()
    const text = document.body.textContent ?? ''
    expect(text).toContain(zhCN.settings.remoteLink.page.removeTitle.replace('{name}', 'mac-mini'))
    expect(text).toContain(zhCN.settings.remoteLink.page.removeDesc)
    const confirmBtn = Array.from(document.body.querySelectorAll('[role="dialog"] button'))
      .find((b) => b.textContent?.trim() === zhCN.settings.remoteLink.page.remove)
    expect(confirmBtn, '移除确认钮应存在').toBeTruthy()
    await new DOMWrapper(confirmBtn!).trigger('click')
    await flushPromises()
    expect(ipc.rlHostsRemove).toHaveBeenCalledWith({ id: 'host-1' })
    expect(toastMocks.info).toHaveBeenCalledWith(zhCN.settings.remoteLink.page.removed)
  })
})

describe('添加主机卡', () => {
  it('非法连接串：行内报错，不开对话框', async () => {
    await mountPage()
    await inputOf('remote-link-add-paste').setValue('taiji-connect://bad')
    await byTestId('remote-link-add-submit')!.trigger('click')
    expect(byTestId('remote-link-add-error')?.text()).toBe(zhCN.settings.remoteLink.page.pasteErrorInvalid)
    expect(useRemoteLink().dialogOpen.value).toBe(false)
  })

  it('合法连接串：开对话框并预填 parts + savable（保存到主机列表通道）', async () => {
    await mountPage()
    await inputOf('remote-link-add-paste').setValue(`taiji-connect://192.168.1.20:8718/${VALID_TOKEN}`)
    await byTestId('remote-link-add-submit')!.trigger('click')
    const rl = useRemoteLink()
    expect(rl.dialogOpen.value).toBe(true)
    expect(rl.dialogPreset.value?.parts).toEqual({ host: '192.168.1.20', port: 8718, token: VALID_TOKEN })
    expect(rl.dialogPreset.value?.savable).toBe(true)
  })

  it('派发对话框后粘贴框清空：含 token 的整串不留在设置页', async () => {
    await mountPage()
    await inputOf('remote-link-add-paste').setValue(`taiji-connect://192.168.1.20:8718/${VALID_TOKEN}`)
    await byTestId('remote-link-add-submit')!.trigger('click')
    expect(useRemoteLink().dialogOpen.value).toBe(true)
    expect((inputOf('remote-link-add-paste').element as HTMLInputElement).value).toBe('')
  })

  it('手动输入入口：开空表单对话框（savable，无预填）', async () => {
    await mountPage()
    await byTestId('remote-link-add-manual')!.trigger('click')
    const rl = useRemoteLink()
    expect(rl.dialogOpen.value).toBe(true)
    expect(rl.dialogPreset.value).toEqual({ savable: true })
  })
})
