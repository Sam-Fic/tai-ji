/**
 * RemoteLinkStatusBar / RemoteHostGroup 组件单测（desktop-remote-connect M1 侧栏集成面）。
 *
 * 状态条：已连接态渲染（主机名 / rtt / 状态点）、reconnecting 降级显形（warn 点 + 重试
 * 轮次，rtt 隐藏）、点击出主机面板（详情/管理/断开）、断开确认走 rlDisconnect。
 * 分组：未连接空态 CTA 开对话框、已连接分组头（主机名 + 远程徽标 + 在线点）。
 * Dialog/Popover 经 portal teleport 到 body：DOM 断言统一走 body 查询。
 *
 * 运行：cd packages/renderer && npx vitest run src/components/remote-link/__tests__/RemoteLinkSidebar.test.ts
 */
import { createPinia, setActivePinia } from 'pinia'
import { DOMWrapper, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RemoteLinkStatus } from '@taiji/shared'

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

import RemoteLinkStatusBar from '@/components/remote-link/RemoteLinkStatusBar.vue'
import RemoteHostGroup from '@/components/remote-link/RemoteHostGroup.vue'
import { useRemoteLink } from '@/composables/useRemoteLink'
import zhCN from '@/i18n/locales/zh-CN'

const CONNECTED: RemoteLinkStatus = {
  phase: 'connected',
  target: { host: '192.168.1.20', port: 8718 },
  hostInfo: {
    hostname: 'mac-mini', platform: 'darwin', osVersion: '24.2.0', appVersion: '0.13.8',
    protocolVersion: 1, runtimeId: 'rt-1', startedAt: 1700000000000, uptime: 3600,
  },
  rttMs: 12,
}

let wrapper: VueWrapper | null = null
let statusListener: ((s: RemoteLinkStatus) => void) | null = null

/** mount（组件 onMounted 自装订阅）+ 经推送置相位的工具链 */
async function mountAt(status: RemoteLinkStatus, comp: typeof RemoteLinkStatusBar | typeof RemoteHostGroup, provide?: Record<string, unknown>) {
  wrapper = mount(comp, { attachTo: document.body, global: provide ? { provide } : undefined })
  await flushPromises()
  statusListener?.(status)
  await flushPromises()
  return useRemoteLink()
}

function byTestId(testid: string): DOMWrapper<Element> | null {
  const el = document.body.querySelector(`[data-testid="${testid}"]`)
  return el ? new DOMWrapper(el) : null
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
  ipc.rlDisconnect.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.useRealTimers()
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

describe('RemoteLinkStatusBar（连接状态条）', () => {
  it('connected：主机名 + rtt + 绿点；点开出主机面板（地址/系统/协议/管理/断开）', async () => {
    await mountAt(CONNECTED, RemoteLinkStatusBar)
    const bar = byTestId('remote-link-status-bar')
    expect(bar).not.toBeNull()
    expect(bar?.text()).toContain('mac-mini')
    expect(byTestId('remote-link-status-rtt')?.text()).toBe('12ms')
    await bar!.trigger('click')
    await flushPromises()
    const panel = byTestId('remote-link-host-panel')
    expect(panel, '主机面板应渲染').not.toBeNull()
    expect(panel?.text()).toContain('192.168.1.20:8718')
    expect(panel?.text()).toContain(zhCN.settings.remoteLink.statusBar.protocolLine.replace('{version}', '1'))
    expect(panel?.text()).toContain('darwin 24.2.0')
    // 双时长行：服务端 uptime 以 hostInfo 到达时刻推算（uptime=3600s + 流逝 0s → 1:00:00），
    // 本次连接进入 connected 即起表（0s → 00:00）；格式化 = formatClockDuration 时钟形态
    expect(byTestId('remote-link-status-uptime')?.text())
      .toBe(zhCN.settings.remoteLink.statusBar.uptimeLine.replace('{duration}', '1:00:00'))
    expect(byTestId('remote-link-status-connected-for')?.text())
      .toBe(zhCN.settings.remoteLink.statusBar.connectedForLine.replace('{duration}', '00:00'))
    expect(byTestId('remote-link-manage')).not.toBeNull()
    expect(byTestId('remote-link-disconnect')).not.toBeNull()
  })

  it('uptime 推算：随时间增长（hostInfo.uptime 冻结在握手时刻，客户端按到达时刻补流逝）', async () => {
    // 只 fake Date + interval（保留 setTimeout）：flushPromises 走 setTimeout，全 fake 会挂起
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    await mountAt(CONNECTED, RemoteLinkStatusBar)
    await byTestId('remote-link-status-bar')!.trigger('click')
    await flushPromises()
    expect(byTestId('remote-link-status-uptime')?.text())
      .toBe(zhCN.settings.remoteLink.statusBar.uptimeLine.replace('{duration}', '1:00:00'))
    vi.advanceTimersByTime(5000)
    await flushPromises()
    // 推进 5s：uptime = 3600 + 5 → 1:00:05（同一时间源下本次连接行 = 00:05）
    expect(byTestId('remote-link-status-uptime')?.text())
      .toBe(zhCN.settings.remoteLink.statusBar.uptimeLine.replace('{duration}', '1:00:05'))
    expect(byTestId('remote-link-status-connected-for')?.text())
      .toBe(zhCN.settings.remoteLink.statusBar.connectedForLine.replace('{duration}', '00:05'))
  })

  it('reconnecting：warn 点 + 第 N 次重试，rtt 隐藏', async () => {
    await mountAt({ ...CONNECTED, phase: 'reconnecting', reconnectAttempt: 3 }, RemoteLinkStatusBar)
    expect(byTestId('remote-link-status-rtt')).toBeNull()
    expect(byTestId('remote-link-status-reconnecting')?.text())
      .toBe(zhCN.settings.remoteLink.statusBar.reconnecting.replace('{attempt}', '3'))
  })

  it('断开：确认弹窗描述会话移除/存档保留，确认调 rlDisconnect 并收面板', async () => {
    await mountAt(CONNECTED, RemoteLinkStatusBar)
    await byTestId('remote-link-status-bar')!.trigger('click')
    await flushPromises()
    await byTestId('remote-link-disconnect')!.trigger('click')
    await flushPromises()
    // 确认弹窗经 Dialog portal 渲染在 body
    const dialogText = document.body.textContent ?? ''
    expect(dialogText).toContain(zhCN.settings.remoteLink.statusBar.disconnectTitle.replace('{name}', 'mac-mini'))
    expect(dialogText).toContain(zhCN.settings.remoteLink.statusBar.disconnectDesc)
    // 确认钮 = ConfirmDialog confirm 槽内「断开」（danger 确认分支）
    const confirmBtn = Array.from(document.body.querySelectorAll('button'))
      .find((b) => b.textContent?.trim() === zhCN.settings.remoteLink.statusBar.disconnectConfirm)
    expect(confirmBtn, '断开确认钮应存在').toBeTruthy()
    await new DOMWrapper(confirmBtn!).trigger('click')
    await flushPromises()
    expect(ipc.rlDisconnect).toHaveBeenCalledTimes(1)
    expect(useRemoteLink().isConnected.value).toBe(true) // 相位由 main 推送收敛，本端不改
  })
})

describe('RemoteHostGroup（侧栏远程主机分组）', () => {
  it('未连接：空态 CTA，点击开连接对话框（无预填）', async () => {
    const rl = await mountAt({ phase: 'idle' }, RemoteHostGroup)
    const cta = byTestId('remote-host-connect-cta')
    expect(cta, '空态 CTA 应渲染').not.toBeNull()
    expect(cta?.text()).toBe(zhCN.settings.remoteLink.group.emptyCta)
    await cta!.trigger('click')
    await flushPromises()
    expect(rl.dialogOpen.value).toBe(true)
    expect(rl.dialogPreset.value).toBeNull()
  })

  it('已连接：分组头（主机名 + 远程徽标 + 在线点），CTA 消失', async () => {
    await mountAt(CONNECTED, RemoteHostGroup)
    const head = byTestId('remote-host-group-connected')
    expect(head, '连接态分组头应渲染').not.toBeNull()
    expect(head?.text()).toContain('mac-mini')
    expect(head?.text()).toContain(zhCN.settings.remoteLink.group.badge)
    expect(byTestId('remote-host-connect-cta')).toBeNull()
  })

  it('管理主机深链：openSettings 注入 remote-access（E5 后唯一存活分区 id，DR-8 变异锚）', async () => {
    const openSettingsSpy = vi.fn()
    wrapper?.unmount()
    wrapper = mount(RemoteLinkStatusBar, {
      attachTo: document.body,
      global: { provide: { openSettings: openSettingsSpy } },
    })
    await flushPromises()
    statusListener?.(CONNECTED)
    await flushPromises()
    // 管理入口在 Popover 面板内（按需挂载）：先展开状态条面板再断言
    const trigger = byTestId('remote-link-status-bar')
    expect(trigger, '状态条触发器应渲染').not.toBeNull()
    await trigger!.trigger('click')
    await flushPromises()
    const btn = byTestId('remote-link-manage')
    expect(btn, '管理主机按钮应渲染（面板展开后）').not.toBeNull()
    await btn!.trigger('click')
    await flushPromises()
    expect(openSettingsSpy).toHaveBeenCalledWith('remote-access')
  })
})
