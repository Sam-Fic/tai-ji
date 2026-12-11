/**
 * ClientSection（远程连接 · 卡 2「连接其他主机」，M2 页面合并后原 RemoteLinkPage 降级）单测。
 *
 * 覆盖：主机清单渲染（名称/地址/最后连接时间/从未连接）、连接钮经 store 派发 record
 * 直连预填、添加主机粘贴串解析（非法报错不跳转 / 合法预填 parts / 派发后粘贴框
 * 清空）、手动输入入口、行内编辑保存透传 rlHostsSave（token 留空 = 保留原值，非空须
 * 满足 REMOTE_TOKEN_HEX64 否则行内报错不送 IPC）、移除确认透传 rlHostsRemove。
 * 局域网扫描（B 期）：渐进推送逐台追加 / done 终态快照对账 / 结果行三态（本机 · 需升级 ·
 * 可连）/ 系统列（platform+osVersion 在场时渲染，老版本主机缺字段跳过该列）/ 结果行连接预填。
 * GroupCard/ConfirmDialog 的 portal/teleport 断言统一走 body 查询。
 *
 * 运行：cd packages/renderer && npx vitest run src/components/settings/remote-connection/__tests__/ClientSection.test.ts
 */
import { createPinia, setActivePinia } from 'pinia'
import { DOMWrapper, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DiscoveredHost, RemoteHostView, RemoteLinkStatus } from '@taiji/shared'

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

  it('编辑：非法端口报错；合法保存透传 rlHostsSave（token 留空 = 保留原值）', async () => {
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

  it('编辑：非法 token（非 64 位 hex）行内报 tokenError，不发 IPC；合法 64 位 hex 才放行', async () => {
    await mountPage()
    await byTestId('remote-link-edit-host-1')!.trigger('click')
    await inputOf('remote-link-edit-token').setValue('not-a-hex64-token')
    await byTestId('remote-link-edit-save')!.trigger('click')
    // 校验在 renderer 侧拦下（main 的原始错误不经 invoke rejection 暴露）
    expect(byTestId('remote-link-edit-error')?.text()).toBe(zhCN.settings.remoteLink.dialog.tokenError)
    expect(ipc.rlHostsSave).not.toHaveBeenCalled()
    await inputOf('remote-link-edit-token').setValue(VALID_TOKEN)
    await byTestId('remote-link-edit-save')!.trigger('click')
    await flushPromises()
    expect(ipc.rlHostsSave).toHaveBeenCalledWith({
      id: 'host-1', name: 'mac-mini', host: '192.168.1.20', port: 8718, token: VALID_TOKEN,
    })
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

  it('合法连接串：开对话框并预填 parts（连接成功自动进列表，无保存开关）', async () => {
    await mountPage()
    await inputOf('remote-link-add-paste').setValue(`taiji-connect://192.168.1.20:8718/${VALID_TOKEN}`)
    await byTestId('remote-link-add-submit')!.trigger('click')
    const rl = useRemoteLink()
    expect(rl.dialogOpen.value).toBe(true)
    expect(rl.dialogPreset.value?.parts).toEqual({ host: '192.168.1.20', port: 8718, token: VALID_TOKEN })
  })

  it('派发对话框后粘贴框清空：含 token 的整串不留在设置页', async () => {
    await mountPage()
    await inputOf('remote-link-add-paste').setValue(`taiji-connect://192.168.1.20:8718/${VALID_TOKEN}`)
    await byTestId('remote-link-add-submit')!.trigger('click')
    expect(useRemoteLink().dialogOpen.value).toBe(true)
    expect((inputOf('remote-link-add-paste').element as HTMLInputElement).value).toBe('')
  })

  it('手动输入入口：开空表单对话框（无预填）', async () => {
    await mountPage()
    await byTestId('remote-link-add-manual')!.trigger('click')
    const rl = useRemoteLink()
    expect(rl.dialogOpen.value).toBe(true)
  })
})

describe('局域网扫描（desktop-remote-connect M2 B 期）', () => {
  const SELF_DISC: DiscoveredHost = { host: '192.168.1.20', port: 3210, hostname: 'my-mac', appVersion: '0.13.12', protocolVersion: 1, isSelf: true }
  const PEER_DISC: DiscoveredHost = { host: '192.168.1.23', port: 3212, hostname: 'mac-mini-lan', appVersion: '0.13.12', protocolVersion: 1, isSelf: false }
  const OLD_DISC: DiscoveredHost = { host: '192.168.1.40', port: 3210, hostname: 'studio-imac', appVersion: '0.11.16', protocolVersion: 0, isSelf: false }
  const SCAN_SNAPSHOT = { ok: true as const, hosts: [SELF_DISC, PEER_DISC, OLD_DISC], durationMs: 1234 }

  let discoverListener: ((h: DiscoveredHost) => void) | null = null
  /** invoke 悬挂（模拟扫描在途），返回终态放行句柄 */
  let resolveScan: ((r: unknown) => void) | null = null

  beforeEach(() => {
    discoverListener = null
    resolveScan = null
    ipc.rlOnDiscoverResult.mockImplementation((cb: (h: DiscoveredHost) => void) => {
      discoverListener = cb
      return () => {}
    })
    ipc.rlDiscover.mockImplementation(() => new Promise((resolve) => { resolveScan = resolve }))
  })

  /** 挂载 → 点扫描链（进入 running）→ 渐进推送三行 → invoke 终态对账（done） */
  async function scanThrough(): Promise<void> {
    await mountPage()
    await byTestId('remote-link-scan-link')!.trigger('click')
    await flushPromises()
    discoverListener?.(SELF_DISC)
    discoverListener?.(PEER_DISC)
    discoverListener?.(OLD_DISC)
    await flushPromises()
    resolveScan?.(SCAN_SNAPSHOT)
    await flushPromises()
  }

  function scanRows(): DOMWrapper<Element>[] {
    return [...document.body.querySelectorAll('[data-testid="remote-link-scan-row"]')].map((el) => new DOMWrapper(el))
  }

  it('idle 态：手动填写与扫描局域网两条灰字链在场', async () => {
    await mountPage()
    expect(byTestId('remote-link-add-manual')).not.toBeNull()
    expect(byTestId('remote-link-scan-link')).not.toBeNull()
  })

  it('running 态：链接变进度行（无重新扫描入口）；推送行渐进出现（S1 链路）', async () => {
    await mountPage()
    await byTestId('remote-link-scan-link')!.trigger('click')
    await flushPromises()
    expect(byTestId('remote-link-scan-progress'), '进度行在场').not.toBeNull()
    expect(byTestId('remote-link-scan-rescan'), '进行中无重扫入口').toBeNull()
    discoverListener?.(SELF_DISC)
    await flushPromises()
    expect(scanRows()).toHaveLength(1)
    expect(scanRows()[0]!.attributes('data-self')).toBe('true')
  })

  it('结果行三态（S4/S6）：本机标「本机」不可连；协议不等标「需升级」连接禁用；可连行连接钮在场', async () => {
    await scanThrough()
    const rows = scanRows()
    expect(rows).toHaveLength(3)
    // 本机行：self 标记 + 无连接钮 + 「就是这台机器」提示
    expect(rows[0]!.attributes('data-self')).toBe('true')
    expect(byTestId('remote-link-scan-self-tag')?.text()).toBe(zhCN.settings.remoteLink.page.selfTag)
    expect(rows[0]!.text()).toContain(zhCN.settings.remoteLink.page.selfHint)
    expect(rows[0]!.findAll('button')).toHaveLength(0)
    // 需升级行：warn 标记 + 连接钮 disabled
    expect(rows[2]!.attributes('data-upgrade')).toBe('true')
    expect(byTestId('remote-link-scan-upgrade-tag')?.text()).toBe(zhCN.settings.remoteLink.page.upgradeTag)
    const upgradeBtn = byTestId(`remote-link-scan-connect-${OLD_DISC.host}:${OLD_DISC.port}`)
    expect(upgradeBtn?.attributes('disabled')).toBeDefined()
    // 可连行：连接钮 enabled
    const peerBtn = byTestId(`remote-link-scan-connect-${PEER_DISC.host}:${PEER_DISC.port}`)
    expect(peerBtn?.attributes('disabled')).toBeUndefined()
  })

  it('结果行系统列（B-④）：自报 platform/osVersion 时渲染，缺字段的老版本主机跳过该列', async () => {
    await mountPage()
    await byTestId('remote-link-scan-link')!.trigger('click')
    await flushPromises()
    const withOs: DiscoveredHost = { ...PEER_DISC, host: '192.168.1.30', platform: 'darwin', osVersion: '23.4.0' }
    const legacy: DiscoveredHost = { ...PEER_DISC, host: '192.168.1.31', hostname: 'legacy-box' }
    discoverListener?.(withOs)
    discoverListener?.(legacy)
    await flushPromises()
    resolveScan?.({ ok: true, hosts: [withOs, legacy], durationMs: 10 })
    await flushPromises()

    const rows = scanRows()
    expect(rows).toHaveLength(2)
    const osCells = [...document.body.querySelectorAll('[data-testid="remote-link-scan-os"]')]
    expect(osCells).toHaveLength(1)
    expect(osCells[0]!.textContent).toContain('darwin 23.4.0')
    // 缺字段行：系统列整段不出现（不留空分隔），地址与 taiji 版本照常
    expect(rows[1]!.text()).toContain('192.168.1.31:3212')
    expect(rows[1]!.text()).toContain('taiji 0.13.12')
    expect(rows[1]!.find('[data-testid="remote-link-scan-os"]').exists()).toBe(false)
  })

  it('done 态：发现 N 台 + 重新扫描入口；已保存分组标签仅扫描结果在场时显示', async () => {
    await scanThrough()
    expect(byTestId('remote-link-scan-progress')).toBeNull()
    expect(byTestId('remote-link-scan-done')?.text()).toContain('3')
    expect(byTestId('remote-link-scan-rescan')).not.toBeNull()
    expect(byTestId('remote-link-saved-label')?.text()).toBe(zhCN.settings.remoteLink.page.savedLabel)
    // 无结果扫描：分组标签不出现
    resolveScan = null
    ipc.rlDiscover.mockResolvedValueOnce({ ok: true, hosts: [], durationMs: 50 })
    await byTestId('remote-link-scan-rescan')!.trigger('click')
    await flushPromises()
    expect(byTestId('remote-link-saved-label')).toBeNull()
    expect(byTestId('remote-link-scan-empty'), '零结果给显式空态文案').not.toBeNull()
  })

  it('结果行点「连接」：预填地址进对话框、令牌留空（S5；store 派发 parts）', async () => {
    await scanThrough()
    const { useRemoteLinkStore } = await import('@/stores/remote-link')
    const store = useRemoteLinkStore()
    await byTestId(`remote-link-scan-connect-${PEER_DISC.host}:${PEER_DISC.port}`)!.trigger('click')
    await flushPromises()
    expect(store.dialogOpen).toBe(true)
    expect(store.dialogPreset).toEqual({ parts: { host: PEER_DISC.host, port: PEER_DISC.port } })
  })

  it('扫描通道异常：错误 toast 显形，UI 不留假进行中', async () => {
    await mountPage()
    ipc.rlDiscover.mockRejectedValueOnce(new Error('ipc channel broken'))
    await byTestId('remote-link-scan-link')!.trigger('click')
    await flushPromises()
    expect(toastMocks.error).toHaveBeenCalled()
    expect(byTestId('remote-link-scan-link'), '回到 idle 链形态').not.toBeNull()
  })
})
