/**
 * RemoteLinkDialog 组件单测（desktop-remote-connect M1 连接对话框）。
 *
 * 覆盖：表单校验（失败即时提示且保留输入）、粘贴连接串一键填（合法/非法）、
 * 四步进度相位驱动、主机身份卡、失败三类主文案与恢复动作（version-incompatible
 * 无重试入口）、回执失败与推送失败两路进错误面板、存档直连预填 recordId、关闭即清空
 * 表单与连接态（token 不跨会话回显）、连接在途收起对话框即断开（迟到回执不落新会话）。
 * Dialog 经 reka DialogPortal teleport 到 body：DOM 断言统一走 body 查询。
 *
 * 运行：cd packages/renderer && npx vitest run src/components/remote-link/__tests__/RemoteLinkDialog.test.ts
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

// navigator.clipboard（happy-dom 未实现）：readText 桩给粘贴连接串用例
const clipboardMock = vi.hoisted(() => ({ readText: vi.fn() }))

import RemoteLinkDialog from '@/components/remote-link/RemoteLinkDialog.vue'
import { useRemoteLink } from '@/composables/useRemoteLink'
import type { RemoteLinkDialogPreset } from '@/stores/remote-link'
import zhCN from '@/i18n/locales/zh-CN'

const VALID_TOKEN = 'f3a9c21e88b74d05a6c1e9f7b2d84a10c6f35e89a1d7b4c2e9f03a58d6b1c74f'
const VALID_ADDR = '192.168.1.20:8718'

function makeHost(overrides: Partial<RemoteHostView> = {}): RemoteHostView {
  return {
    id: 'host-1',
    name: 'mac-mini',
    host: '192.168.1.20',
    port: 8718,
    createdAt: 1700000000000,
    ...overrides,
  }
}

let wrapper: VueWrapper | null = null
let statusListener: ((s: RemoteLinkStatus) => void) | null = null

/** mount + 打开对话框（手动表单路径），返回 composable 句柄 */
const provideOverrides: Record<string, unknown> = {}

async function mountOpened(preset?: RemoteLinkDialogPreset) {
  wrapper = mount(RemoteLinkDialog, {
    attachTo: document.body,
    global: Object.keys(provideOverrides).length ? { provide: provideOverrides } : undefined,
  })
  const rl = useRemoteLink()
  rl.openConnectDialog(preset)
  await flushPromises()
  await nextTick()
  return rl
}

/** Dialog 经 reka DialogPortal teleport 到 body：按 testid 从 body 取 DOMWrapper */
function byTestId(testid: string): DOMWrapper<Element> | null {
  const el = document.body.querySelector(`[data-testid="${testid}"]`)
  return el ? new DOMWrapper(el) : null
}

/** Input 原语根 = input 元素（testid 落在元素本体），直读 value */
function inputValueOf(testid: string): string {
  const el = byTestId(testid)
  expect(el, `${testid} 应存在`).not.toBeNull()
  return (el!.element as HTMLInputElement).value
}

async function nextTick(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

/** 表单提交（form submit 事件路径，绕开 happy-dom button requestSubmit 差异） */
async function submitForm(): Promise<void> {
  const form = document.body.querySelector('form')
  expect(form, '表单面板应存在').not.toBeNull()
  await new DOMWrapper(form!).trigger('submit')
  await flushPromises()
}

async function fillForm(addr = VALID_ADDR, token = VALID_TOKEN): Promise<void> {
  await byTestId('remote-link-addr-input')!.setValue(addr)
  await byTestId('remote-link-token-input')!.setValue(token)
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
  ipc.rlConnect.mockResolvedValue({ ok: true })
  ipc.rlDisconnect.mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { value: clipboardMock, configurable: true })
  clipboardMock.readText.mockReset()
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

describe('表单面板', () => {
  it('打开渲染地址与令牌输入；清空提交出校验错误且输入保留', async () => {
    await mountOpened()
    expect(byTestId('remote-link-addr-input')).not.toBeNull()
    await fillForm('', '')
    await submitForm()
    expect(byTestId('remote-link-addr-error')).not.toBeNull()
    expect(byTestId('remote-link-token-error')).not.toBeNull()
    expect(byTestId('remote-link-progress-cancel')).toBeNull()
  })

  it('端口越界判校验失败（提示端口文案）', async () => {
    await mountOpened()
    await fillForm('192.168.1.20:99999', VALID_TOKEN)
    await submitForm()
    expect(byTestId('remote-link-addr-error')?.text()).toBe(zhCN.settings.remoteLink.dialog.addrErrorPort)
  })

  it('超长地址判校验失败（253 上界：内联格式错误，不放行 IPC）', async () => {
    await mountOpened()
    await fillForm(`${'a'.repeat(254)}:5760`, VALID_TOKEN)
    await submitForm()
    expect(byTestId('remote-link-addr-error')?.text()).toBe(zhCN.settings.remoteLink.dialog.addrErrorFormat)
    expect(ipc.rlConnect).not.toHaveBeenCalled()
  })

  it('host 含冒号判校验失败（a:b:8718 与 main 校验器同判据）', async () => {
    await mountOpened()
    await fillForm('a:b:8718', VALID_TOKEN)
    await submitForm()
    expect(byTestId('remote-link-addr-error')?.text()).toBe(zhCN.settings.remoteLink.dialog.addrErrorFormat)
    expect(ipc.rlConnect).not.toHaveBeenCalled()
  })

  it('令牌非 64 位 hex 判校验失败', async () => {
    await mountOpened()
    await fillForm(VALID_ADDR, 'short-token')
    await submitForm()
    expect(byTestId('remote-link-token-error')?.text()).toBe(zhCN.settings.remoteLink.dialog.tokenError)
    expect(byTestId('remote-link-submit')).not.toBeNull()
  })

  it('粘贴连接串一键填：地址变只读展示行（无地址框），令牌预填（M2 原型屏 4）', async () => {
    clipboardMock.readText.mockResolvedValue(`taiji-connect://${VALID_ADDR}/${VALID_TOKEN}`)
    await mountOpened()
    await byTestId('remote-link-paste')!.trigger('click')
    await flushPromises()
    expect(byTestId('remote-link-addr-input'), '粘贴成功后地址框不露').toBeNull()
    expect(byTestId('remote-link-dlg-addr')?.text()).toBe(VALID_ADDR)
    expect(inputValueOf('remote-link-token-input')).toBe(VALID_TOKEN)
  })

  it('粘贴非法串：出粘贴错误且不覆盖已有输入', async () => {
    clipboardMock.readText.mockResolvedValue('not-a-connection-string')
    await mountOpened()
    await fillForm()
    await byTestId('remote-link-paste')!.trigger('click')
    await flushPromises()
    expect(byTestId('remote-link-paste-error')?.text()).toBe(zhCN.settings.remoteLink.dialog.pasteErrorInvalid)
    expect(inputValueOf('remote-link-addr-input')).toBe(VALID_ADDR)
  })
})

describe('连接中面板（四步进度 + 身份卡）', () => {
  it('合法表单提交进入进度面板，四步齐备；phase 推送驱动步进与完成态', async () => {
    // 连接回执悬挂：steps 全程由相位推送驱动（回执终态语义覆盖见错误面板组）
    ipc.rlConnect.mockImplementation(() => new Promise<{ ok: true }>(() => {}))
    const rl = await mountOpened()
    await fillForm()
    await submitForm()
    expect(byTestId('remote-link-steps')).not.toBeNull()
    expect(byTestId('remote-link-step-resolving')?.text()).toContain(zhCN.settings.remoteLink.dialog.step.resolving)
    expect(byTestId('remote-link-step-loading')?.text()).toContain(zhCN.settings.remoteLink.dialog.step.loading)
    // 初始 idle：四步全 pending，进入按钮禁用
    expect(byTestId('remote-link-step-resolving')?.text()).not.toContain(zhCN.settings.remoteLink.dialog.stepRunning)
    expect((byTestId('remote-link-enter')!.element as HTMLButtonElement).disabled).toBe(true)
    // 相位推送：resolving 完成、connecting 进行中
    statusListener?.({ phase: 'connecting', target: { host: '192.168.1.20', port: 8718 } })
    await nextTick()
    expect(byTestId('remote-link-step-resolving')?.text()).toContain(zhCN.settings.remoteLink.dialog.stepDone)
    expect(byTestId('remote-link-step-connecting')?.text()).toContain(zhCN.settings.remoteLink.dialog.stepRunning)
    // connected：四步全部完成 + 进入按钮可用
    statusListener?.({ phase: 'connected', hostInfo: {
      hostname: 'mac-mini', platform: 'darwin', osVersion: '24.2.0', appVersion: '0.13.8',
      protocolVersion: 1, runtimeId: 'rt-1', startedAt: 1700000000000, uptime: 3600,
    } })
    await nextTick()
    expect(byTestId('remote-link-host-card')?.text()).toContain('mac-mini')
    expect(byTestId('remote-link-step-loading')?.text()).toContain(zhCN.settings.remoteLink.dialog.stepDone)
    expect((byTestId('remote-link-enter')!.element as HTMLButtonElement).disabled).toBe(false)
    // 进入主机 = 关闭对话框（连接已建立，会话面 deferred）；接受的连接不因收起而断开
    await byTestId('remote-link-enter')!.trigger('click')
    await flushPromises()
    expect(rl.dialogOpen.value).toBe(false)
    expect(ipc.rlDisconnect).not.toHaveBeenCalled()
  })

  it('hostInfo 就绪时身份卡展示系统/版本/协议兼容 chip', async () => {
    await mountOpened()
    await fillForm()
    await submitForm()
    statusListener?.({ phase: 'loading', hostInfo: {
      hostname: 'dev-box', platform: 'darwin', osVersion: '24.2.0', appVersion: '0.13.8',
      protocolVersion: 1, runtimeId: 'rt-1', startedAt: 1700000000000, uptime: 3600,
    } })
    await nextTick()
    const card = byTestId('remote-link-host-card')
    expect(card?.text()).toContain('dev-box')
    expect(card?.text()).toContain(zhCN.settings.remoteLink.dialog.protocolCompat.replace('{version}', '1'))
  })
})

describe('错误面板（failure.kind 分类）', () => {
  it('回执 ok:false（timeout）：专属文案 + 重试入口', async () => {
    ipc.rlConnect.mockResolvedValue({ ok: false, failure: 'timeout', detail: 'handshake deadline' })
    await mountOpened()
    await fillForm()
    await submitForm()
    expect(byTestId('remote-link-error-title')?.text()).toBe(zhCN.settings.remoteLink.dialog.failure.timeout.title)
    expect(byTestId('remote-link-error-body')?.text()).toBe(zhCN.settings.remoteLink.dialog.failure.timeout.body)
    expect(byTestId('remote-link-error-detail')?.text()).toBe('handshake deadline')
    expect(byTestId('remote-link-retry')).not.toBeNull()
  })

  it('version-incompatible：专属文案 + 无重试入口（重连不可能收敛）', async () => {
    ipc.rlConnect.mockResolvedValue({ ok: false, failure: 'version-incompatible', detail: 'v2 vs v1' })
    await mountOpened()
    await fillForm()
    await submitForm()
    expect(byTestId('remote-link-error-title')?.text()).toBe(zhCN.settings.remoteLink.dialog.failure['version-incompatible'].title)
    expect(byTestId('remote-link-retry')).toBeNull()
    expect(byTestId('remote-link-back')).not.toBeNull()
  })

  it('closed（通用文案）+ 返回修改保留输入后可重试', async () => {
    ipc.rlConnect.mockResolvedValueOnce({ ok: false, failure: 'closed', detail: '' })
    await mountOpened()
    await fillForm()
    await submitForm()
    expect(byTestId('remote-link-error-title')?.text()).toBe(zhCN.settings.remoteLink.dialog.failure.closed.title)
    await byTestId('remote-link-back')!.trigger('click')
    await flushPromises()
    expect(inputValueOf('remote-link-addr-input')).toBe(VALID_ADDR)
    // 输入保留：修正后重试（第二次成功）
    ipc.rlConnect.mockResolvedValueOnce({ ok: true })
    await submitForm()
    expect(byTestId('remote-link-steps')).not.toBeNull()
    expect(ipc.rlConnect).toHaveBeenCalledTimes(2)
  })

  it('推送失败（phase=failed）同样切错误面板', async () => {
    ipc.rlConnect.mockImplementation(() => new Promise<{ ok: true }>(() => {}))
    await mountOpened()
    await fillForm()
    await submitForm()
    statusListener?.({ phase: 'failed', failure: { kind: 'auth-rejected', detail: '401' } })
    await nextTick()
    expect(byTestId('remote-link-error-title')?.text()).toBe(zhCN.settings.remoteLink.dialog.failure['auth-rejected'].title)
  })
})

describe('存档直连（preset.record）', () => {
  it('打开即按 recordId 直连（不经表单面板）；失败给管理入口', async () => {
    ipc.rlConnect.mockResolvedValue({ ok: false, failure: 'timeout', detail: '' })
    await mountOpened({ record: makeHost() })
    expect(ipc.rlConnect).toHaveBeenCalledWith({ recordId: 'host-1' })
    // 直连路径没有表单可回，返回修改收对话框；管理入口并列
    expect(byTestId('remote-link-addr-input')).toBeNull()
    expect(byTestId('remote-link-manage')).not.toBeNull()
    await byTestId('remote-link-back')!.trigger('click')
    await flushPromises()
    expect(useRemoteLink().dialogOpen.value).toBe(false)
  })
})

describe('关闭即清空表单与连接态', () => {
  /** 关闭后重开空表单，断言地址 / 令牌输入均为空 */
  async function expectReopenedFormEmpty(rl: ReturnType<typeof useRemoteLink>): Promise<void> {
    rl.openConnectDialog({ savable: true }) // 设置页「手动输入」入口：无预填的空表单
    await flushPromises()
    await nextTick()
    expect(inputValueOf('remote-link-addr-input')).toBe('')
    expect(inputValueOf('remote-link-token-input')).toBe('')
  }

  it('输入后点表单「取消」：再打开不回显上一次的地址与令牌', async () => {
    const rl = await mountOpened()
    await fillForm()
    await byTestId('remote-link-cancel')!.trigger('click')
    await flushPromises()
    expect(rl.dialogOpen.value).toBe(false)
    await expectReopenedFormEmpty(rl)
  })

  it('连接成功后关闭对话框：再打开不回显上一次连接用的令牌', async () => {
    const rl = await mountOpened()
    await fillForm()
    await submitForm()
    rl.closeConnectDialog()
    await flushPromises()
    await expectReopenedFormEmpty(rl)
  })

  it('粘贴预填后关闭对话框：再打开不残留预填的令牌，地址框恢复可编辑', async () => {
    const rl = await mountOpened({ parts: { host: '192.168.1.20', port: 8718, token: VALID_TOKEN } })
    expect(inputValueOf('remote-link-token-input')).toBe(VALID_TOKEN)
    expect(byTestId('remote-link-addr-locked'), 'parts 预填走地址锁定形态').not.toBeNull()
    rl.closeConnectDialog()
    await flushPromises()
    await expectReopenedFormEmpty(rl)
    expect(byTestId('remote-link-addr-input'), '重开后手动表单地址框在场').not.toBeNull()
  })

  it('扫描结果行入口（parts 无 token）：地址锁定预填、令牌字段留空（S5：令牌仍需从对方机器复制）', async () => {
    await mountOpened({ parts: { host: '192.168.1.23', port: 3212 } })
    expect(byTestId('remote-link-addr-locked'), '扫描入口同样走地址锁定形态').not.toBeNull()
    expect(byTestId('remote-link-dlg-addr')?.text()).toBe('192.168.1.23:3212')
    expect(inputValueOf('remote-link-token-input')).toBe('')
    // 令牌留空提交：不发起连接，出校验错误（不产假进行中）
    await byTestId('remote-link-submit')!.trigger('click')
    await flushPromises()
    expect(ipc.rlConnect).not.toHaveBeenCalled()
    expect(byTestId('remote-link-token-error'), '空令牌提交出内联校验错误').not.toBeNull()
  })
})

describe('连接在途时收起对话框即断开', () => {
  /** 连接回执悬挂（握手在途），返回事后了结回执的句柄 */
  function hangConnect(): { settle: (result: { ok: true } | { ok: false; failure: 'timeout'; detail: string }) => void } {
    const handle = { settle: (_result: { ok: true } | { ok: false; failure: 'timeout'; detail: string }): void => {} }
    ipc.rlConnect.mockImplementation(() => new Promise((resolve) => { handle.settle = resolve }))
    return handle
  }

  it('握手在途点「取消」：收起对话框并调用 rlDisconnect', async () => {
    hangConnect()
    const rl = await mountOpened()
    await fillForm()
    await submitForm()
    expect(byTestId('remote-link-progress-cancel')).not.toBeNull()
    await byTestId('remote-link-progress-cancel')!.trigger('click')
    await flushPromises()
    expect(rl.dialogOpen.value).toBe(false)
    expect(ipc.rlDisconnect).toHaveBeenCalledTimes(1)
  })

  it('握手在途点关闭钮：同样断开', async () => {
    hangConnect()
    const rl = await mountOpened()
    await fillForm()
    await submitForm()
    const closeButton = Array.from(document.body.querySelectorAll('[role="dialog"] button'))
      .find((button) => button.textContent?.includes('Close'))
    expect(closeButton, '对话框关闭钮应存在').toBeTruthy()
    await new DOMWrapper(closeButton!).trigger('click')
    await flushPromises()
    expect(rl.dialogOpen.value).toBe(false)
    expect(ipc.rlDisconnect).toHaveBeenCalledTimes(1)
  })

  it('本次打开未发起连接时点「取消」：只收起，不断开已连着的另一台主机', async () => {
    const rl = await mountOpened()
    statusListener?.({ phase: 'connected', target: { host: '10.0.0.9', port: 8718 } })
    await nextTick()
    await byTestId('remote-link-cancel')!.trigger('click')
    await flushPromises()
    expect(rl.dialogOpen.value).toBe(false)
    expect(ipc.rlDisconnect).not.toHaveBeenCalled()
  })

  it('取消后重开对话框，迟到的失败回执不落到新会话（不切错误面板、不回显输入）', async () => {
    const handle = hangConnect()
    const rl = await mountOpened()
    await fillForm()
    await submitForm()
    await byTestId('remote-link-progress-cancel')!.trigger('click')
    await flushPromises()
    rl.openConnectDialog()
    await flushPromises()
    await nextTick()
    handle.settle({ ok: false, failure: 'timeout', detail: 'handshake deadline' })
    await flushPromises()
    await nextTick()
    expect(byTestId('remote-link-error-card')).toBeNull()
    expect(inputValueOf('remote-link-addr-input')).toBe('')
    expect(inputValueOf('remote-link-token-input')).toBe('')
  })

  it("管理远程主机深链：openSettings 注入 remote-access（E5 后唯一存活分区 id，DR-7/DR-8 变异锚）", async () => {
    const openSettingsSpy = vi.fn()
    provideOverrides.openSettings = openSettingsSpy
    // manage 按钮的渲染条件 = presetRecord !== null 且 panel==='error'（record 直连失败后
    // 的错误面板 footer：retry + manage）。ipc.rlConnect mock 挂起后回失败回执驱动 error 态。
    const handle = hangConnect()
    const record = {
      id: 'rec-dr7', name: 'dr7-host', host: '192.0.2.77', port: 3210,
      token: 'a'.repeat(64), createdAt: 1700000000000, lastConnectedAt: 1700000000000,
    }
    await mountOpened({ record: record as never })
    await flushPromises()
    handle.settle({ ok: false, failure: 'timeout', detail: 'handshake deadline' })
    await flushPromises()
    await nextTick()
    const btn = byTestId('remote-link-manage')
    expect(btn, '管理远程主机按钮应渲染').not.toBeNull()
    await btn!.trigger('click')
    await flushPromises()
    expect(openSettingsSpy).toHaveBeenCalledWith('remote-access')
  })
})
