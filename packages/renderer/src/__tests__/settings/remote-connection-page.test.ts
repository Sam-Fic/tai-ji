/**
 * RemoteConnectionPage · 远程连接合并页测试（desktop-remote-connect M2 页面壳）。
 *
 * 覆盖（design remote-use-mobile §3.1 成功路径 1-2 步 + U1.5 验收）：
 *  - 关态渲染：开关 unchecked + 连接入口区不渲染
 *  - 开态渲染：完整链接含 `?token=`、二维码 img src 经 qrcode toDataURL 生成、复制按钮在
 *  - 开关直切流：点击开关直调 setRemoteAccessEnabled（无确认弹窗），以返回值刷新连接信息；
 *    失败不回弹为点击前值——重拉 getRemoteAccessInfo 对齐 main 侧事实（回拉也失败则显式
 *    标「面板状态未知」）
 *  - 轮换流：点轮换按钮 → rotateRemoteAccessToken 被调 + 链接 token 刷新 + info toast
 *  - 复制按钮：clipboard.writeText 收到完整链接
 *  - 多地址：urls > 1 时渲染地址选择器且默认选中首个候选
 *  - 多地址切换跟随：下拉选中另一候选后，链接文本 / QR 生成入参 / 复制内容跟随新地址
 *
 * Mock 策略：
 *  - vi.mock('@/lib/ipc') 提供三方法 stub（组件唯一 IPC 消费方）
 *  - vi.mock('qrcode') 固定 toDataURL 返回（二维码生成是外部纯函数，断言 img src 转发）
 *  - useToast 用真实单例（toasts.value 断言，与 settings-modal-smoke 同形态）
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=settings npx vitest run src/__tests__/settings/remote-connection-page.test.ts（本文件登记在 domain-map.json settings 域，默认档被排除）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

const ipcMocks = vi.hoisted(() => ({
  getRemoteAccessInfo: vi.fn(),
  rotateRemoteAccessToken: vi.fn(),
  setRemoteAccessEnabled: vi.fn(),
  // 合并页同时挂载 ClientSection（useRemoteLink 消费 rl:* 通道）——no-op 桩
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

vi.mock('@/lib/ipc', () => ipcMocks)

const qrMocks = vi.hoisted(() => ({
  toDataURL: vi.fn(),
}))

vi.mock('qrcode', () => ({ default: qrMocks }))

import RemoteConnectionPage from '@/components/settings/remote-connection/RemoteConnectionPage.vue'
import { useToast } from '@/composables/useToast'
import { pickRekaOption } from '../helpers/reka-select-harness'
import type { RemoteAccessInfo } from '@taiji/shared'

function makeInfo(overrides: Partial<RemoteAccessInfo> = {}): RemoteAccessInfo {
  return { enabled: false, token: '', createdAt: '2026-09-19T00:00:00Z', urls: [], mobileDistReady: true, ...overrides }
}

const ENABLED_INFO: RemoteAccessInfo = {
  enabled: true,
  token: 'a'.repeat(64),
  createdAt: '2026-09-19T00:00:00Z',
  urls: [{ url: 'http://192.168.1.5:3210', kind: 'lan' }],
  mobileDistReady: true,
}

const FAKE_QR = 'data:image/png;base64,FAKEQR'

let wrapper: ReturnType<typeof mount> | null = null

beforeEach(() => {
  setActivePinia(createPinia())
  ipcMocks.getRemoteAccessInfo.mockReset()
  ipcMocks.rotateRemoteAccessToken.mockReset()
  ipcMocks.setRemoteAccessEnabled.mockReset()
  ipcMocks.rlGetStatus.mockReset()
  ipcMocks.rlOnStatusUpdated.mockReset()
  ipcMocks.rlHostsList.mockReset()
  ipcMocks.rlHostsList.mockResolvedValue([])
  ipcMocks.rlGetStatus.mockResolvedValue({ phase: 'idle' })
  qrMocks.toDataURL.mockReset()
  qrMocks.toDataURL.mockResolvedValue(FAKE_QR)
  useToast().toasts.value = []
  // happy-dom 未实现 clipboard，逐用例注入 stub
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
    configurable: true,
  })
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
})

describe('RemoteConnectionPage 关态渲染（T2 页面壳）', () => {
  it('enabled=false：开关 unchecked，入口区不渲染（无地址 / 连接串 / 手机行）；两卡标题与页尾警示在场', async () => {
    ipcMocks.getRemoteAccessInfo.mockResolvedValue(makeInfo())
    wrapper = mount(RemoteConnectionPage)
    await flushPromises()

    expect(wrapper.find('[data-testid="remote-access-switch"]').attributes('data-state')).toBe('unchecked')
    // T2：关态卡 1 只有标题一行——入口区（地址下拉 / 链接 / 二维码）整体不渲染
    expect(wrapper.find('[data-testid="remote-access-entry"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="remote-access-url"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="remote-access-url-select"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="remote-access-qr"]').exists()).toBe(false)
    // 页面壳：两卡标题 + 页尾警示行（T1 结构断言面）
    expect(wrapper.find('[data-testid="server-card"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="client-card"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="remote-connection-footer"]').exists()).toBe(true)
  })
})

describe('RemoteConnectionPage 开态渲染', () => {
  it('enabled=true：手机链接/连接串渲染（token 掩码显示），二维码按需展开后 img src 为 toDataURL 产物', async () => {
    ipcMocks.getRemoteAccessInfo.mockResolvedValue(ENABLED_INFO)
    wrapper = mount(RemoteConnectionPage)
    await flushPromises()

    expect(wrapper.find('[data-testid="remote-access-switch"]').attributes('data-state')).toBe('checked')
    expect(wrapper.find('[data-testid="remote-access-entry"]').exists()).toBe(true)
    // 手机链接掩码显示（M4：前 4 + … + 后 4，复制通路才走全串）
    const mask = `${'a'.repeat(4)}…${'a'.repeat(4)}`
    expect(wrapper.find('[data-testid="remote-access-mobile-url"]').text()).toBe(`http://192.168.1.5:3210/?token=${mask}`)
    // 连接串 SSOT 拼接（掩码态）
    expect(wrapper.find('[data-testid="remote-access-conn-string"]').text()).toContain('192.168.1.5:3210')
    expect(wrapper.find('[data-testid="remote-access-conn-string"]').text()).toContain(mask)
    // 二维码默认收起（M4：不默认展开）；展开后 img src = toDataURL 产物，入参为完整手机链接
    expect(wrapper.find('[data-testid="remote-access-qr-wrap"]').exists()).toBe(false)
    await wrapper.find('[data-testid="remote-access-qr-toggle"]').trigger('click')
    await flushPromises()
    const qr = wrapper.find('[data-testid="remote-access-qr"]')
    expect(qr.exists()).toBe(true)
    expect(qr.attributes('src')).toBe(FAKE_QR)
    expect(qrMocks.toDataURL).toHaveBeenCalledWith(
      `http://192.168.1.5:3210/?token=${'a'.repeat(64)}`,
      expect.anything(),
    )
    // 选中局域网候选（kind=lan）→ Tailscale 使用前提提示不渲染
    expect(wrapper.find('[data-testid="remote-access-tailscale-hint"]').exists()).toBe(false)
    // 产物就绪（mobileDistReady=true）→ E5 警告条不渲染
    expect(wrapper.find('[data-testid="remote-access-dist-missing"]').exists()).toBe(false)
  })

  it('urls 为空（runtime 未运行）：渲染空态说明，不渲染链接与二维码', async () => {
    ipcMocks.getRemoteAccessInfo.mockResolvedValue(makeInfo({ enabled: true }))
    wrapper = mount(RemoteConnectionPage)
    await flushPromises()

    expect(wrapper.find('[data-testid="remote-access-no-urls"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="remote-access-conn-string"]').exists()).toBe(false)
  })

  it('E5 显形（AM1）：enabled 但 mobileDistReady=false → 渲染 role=alert 警告条（dev 文案指向恢复命令）', async () => {
    ipcMocks.getRemoteAccessInfo.mockResolvedValue(makeInfo({ enabled: true, mobileDistReady: false }))
    wrapper = mount(RemoteConnectionPage)
    await flushPromises()

    const alert = wrapper.find('[data-testid="remote-access-dist-missing"]')
    expect(alert.exists()).toBe(true)
    expect(alert.attributes('role')).toBe('alert')
    // vitest 环境 import.meta.env.DEV=true → dev 文案（含本地恢复命令）；prod 文案分流在打包形态生效
    expect(alert.text()).toContain('pnpm --filter @taiji/mobile-renderer build')
  })

  it('多地址（Tailscale 优先排序由 main 侧保证）：默认选中数组首项，选中 Tailscale 项渲染使用前提提示', async () => {
    ipcMocks.getRemoteAccessInfo.mockResolvedValue(
      makeInfo({
        enabled: true,
        token: 'b'.repeat(64),
        // 形态对齐 main 侧枚举器输出：Tailscale 候选在前、局域网在后
        urls: [
          { url: 'http://100.82.44.102:3210', kind: 'tailscale' },
          { url: 'http://192.168.1.5:3210', kind: 'lan' },
        ],
      }),
    )
    wrapper = mount(RemoteConnectionPage)
    await flushPromises()

    expect(wrapper.find('[data-testid="remote-access-url-select"]').exists()).toBe(true)
    // 默认选中数组首项（Tailscale 优先排序后的第一条）：连接串与手机链接以首项拼接
    expect(wrapper.find('[data-testid="remote-access-conn-string"]').text()).toContain('100.82.44.102:3210')
    expect(wrapper.find('[data-testid="remote-access-mobile-url"]').text()).toContain('100.82.44.102:3210')
    // 选中 Tailscale 候选 → 使用前提提示渲染（下拉项切换交互归 reka Select 自身，此处验条件渲染分支）
    const hint = wrapper.find('[data-testid="remote-access-tailscale-hint"]')
    expect(hint.exists()).toBe(true)
    expect(hint.text()).toContain('Tailscale')
  })

  it('多地址切换跟随：下拉选中另一候选后，链接文本 / QR 生成入参 / 复制内容跟随新地址', async () => {
    ipcMocks.getRemoteAccessInfo.mockResolvedValue(
      makeInfo({
        enabled: true,
        token: 'b'.repeat(64),
        // 形态对齐 main 侧枚举器输出：Tailscale 候选在前、局域网在后
        urls: [
          { url: 'http://100.82.44.102:3210', kind: 'tailscale' },
          { url: 'http://192.168.1.5:3210', kind: 'lan' },
        ],
      }),
    )
    wrapper = mount(RemoteConnectionPage)
    await flushPromises()

    // 起点：默认选中数组首项（Tailscale）
    expect(wrapper.find('[data-testid="remote-access-conn-string"]').text()).toContain('100.82.44.102:3210')

    // 用户经下拉点选第二个候选（LAN 地址）——reka Select 真实交互链
    //（pointerdown 开下拉 + option 点选，单源在 helpers/reka-select-harness）
    // 下拉项显示文本 = host:port（去 scheme）；option value 仍是完整 url
    await pickRekaOption(wrapper.find('[data-testid="remote-access-url-select"]').element, '192.168.1.5:3210')

    // ① 连接串与手机链接跟随新选中地址
    expect(wrapper.find('[data-testid="remote-access-conn-string"]').text()).toContain('192.168.1.5:3210')
    expect(wrapper.find('[data-testid="remote-access-mobile-url"]').text()).toContain('192.168.1.5:3210')
    // ② QR 生成入参跟随：最新一代 toDataURL 调用参数 = 新地址完整链接
    expect(qrMocks.toDataURL).toHaveBeenLastCalledWith(
      `http://192.168.1.5:3210/?token=${'b'.repeat(64)}`,
      expect.anything(),
    )
    // ③ 复制内容跟随：clipboard.writeText 收到新地址完整链接
    await wrapper.find('[data-testid="remote-access-copy"]').trigger('click')
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(`http://192.168.1.5:3210/?token=${'b'.repeat(64)}`)
    // 选中 LAN 候选 → Tailscale 使用前提提示随之消失（selectedKind 跟随）
    expect(wrapper.find('[data-testid="remote-access-tailscale-hint"]').exists()).toBe(false)
  })

  it('单条 Tailscale 地址（无下拉）：链接正常展示且使用前提提示仍渲染', async () => {
    ipcMocks.getRemoteAccessInfo.mockResolvedValue(
      makeInfo({ enabled: true, token: 'b'.repeat(64), urls: [{ url: 'http://100.82.44.102:3210', kind: 'tailscale' }] }),
    )
    wrapper = mount(RemoteConnectionPage)
    await flushPromises()

    expect(wrapper.find('[data-testid="remote-access-url-select"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="remote-access-mobile-url"]').text()).toContain('100.82.44.102:3210')
    expect(wrapper.find('[data-testid="remote-access-tailscale-hint"]').exists()).toBe(true)
  })
})

describe('RemoteConnectionPage 开关直切流（M2：免重启免确认）', () => {
  it('点击开关直调 setRemoteAccessEnabled(true)（无确认弹窗），返回值刷新连接信息', async () => {
    ipcMocks.getRemoteAccessInfo.mockResolvedValue(makeInfo())
    ipcMocks.setRemoteAccessEnabled.mockResolvedValue({ ...ENABLED_INFO })
    wrapper = mount(RemoteConnectionPage)
    await flushPromises()

    await wrapper.find('[data-testid="remote-access-switch"]').trigger('click')
    await flushPromises()

    // 无确认弹窗（§2.2：开关即时生效）——直调 IPC
    expect(ipcMocks.setRemoteAccessEnabled).toHaveBeenCalledWith(true)
    // 返回值刷新连接信息：入口区以开态渲染，手机链接含 token（掩码显示）
    expect(wrapper.find('[data-testid="remote-access-entry"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="remote-access-mobile-url"]').text()).toBe(`http://192.168.1.5:3210/?token=${'a'.repeat(4)}…${'a'.repeat(4)}`)
    // 开关态随返回值更新
    expect(wrapper.find('[data-testid="remote-access-switch"]').attributes('data-state')).toBe('checked')
    // 关态独有占位消失
    expect(document.body.textContent).not.toContain('重启 runtime 生效')
  })

  it('开关失败后回拉 main 事实（NF-01）：main 已按 /health 写成开态 → 开关显示开，不回弹为点击前值', async () => {
    ipcMocks.getRemoteAccessInfo.mockResolvedValue(makeInfo())
    ipcMocks.setRemoteAccessEnabled.mockRejectedValue(new Error('换绑回执超时：本机 runtime 未回应 ack'))
    wrapper = mount(RemoteConnectionPage)
    await flushPromises()

    // 失败前 main 已按 /health 事实改写文件（写成开）——回拉读到的是开态
    ipcMocks.getRemoteAccessInfo.mockResolvedValue({ ...ENABLED_INFO })
    await wrapper.find('[data-testid="remote-access-switch"]').trigger('click')
    await flushPromises()

    // ① 失败后重拉一次（初始拉取 + 失败回拉）
    expect(ipcMocks.getRemoteAccessInfo).toHaveBeenCalledTimes(2)
    // ② 面板跟事实走：开态渲染，入口区在场（不是「以为关了实际仍开」）
    expect(wrapper.find('[data-testid="remote-access-switch"]').attributes('data-state')).toBe('checked')
    expect(wrapper.find('[data-testid="remote-access-entry"]').exists()).toBe(true)
    // ③ 原始错误仍显形（回拉不以任何方式吞掉失败原因）
    const { toasts } = useToast()
    expect(toasts.value.some((toast) => toast.type === 'error' && toast.message.includes('换绑回执超时'))).toBe(true)
  })

  it('回拉也失败（NF-01）：显式提示面板状态未知，且原始错误 toast 不被吞', async () => {
    ipcMocks.getRemoteAccessInfo.mockResolvedValue(makeInfo())
    ipcMocks.setRemoteAccessEnabled.mockRejectedValue(new Error('换绑回执超时：本机 runtime 未回应 ack'))
    wrapper = mount(RemoteConnectionPage)
    await flushPromises()

    ipcMocks.getRemoteAccessInfo.mockRejectedValue(new Error('ipc channel broken'))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await wrapper.find('[data-testid="remote-access-switch"]').trigger('click')
    await flushPromises()

    expect(ipcMocks.getRemoteAccessInfo).toHaveBeenCalledTimes(2)
    // 回拉失败不猜状态（开关停在点击前值），但面板必须显式承认未知而不是静默回弹
    expect(wrapper.find('[data-testid="remote-access-switch"]').attributes('data-state')).toBe('unchecked')
    const { toasts } = useToast()
    expect(toasts.value.some((toast) => toast.type === 'error' && toast.message.includes('换绑回执超时'))).toBe(true)
    expect(toasts.value.some((toast) => toast.type === 'error' && toast.message.includes('面板状态未知'))).toBe(true)
    errorSpy.mockRestore()
  })
})

describe('RemoteConnectionPage 轮换流', () => {
  it('点轮换按钮：rotateRemoteAccessToken 被调、链接以新 token 重渲染、info toast 反馈', async () => {
    ipcMocks.getRemoteAccessInfo.mockResolvedValue(ENABLED_INFO)
    const rotated: RemoteAccessInfo = { ...ENABLED_INFO, token: 'c'.repeat(64) }
    ipcMocks.rotateRemoteAccessToken.mockResolvedValue(rotated)
    wrapper = mount(RemoteConnectionPage)
    await flushPromises()

    await wrapper.find('[data-testid="remote-access-rotate"]').trigger('click')
    await flushPromises()

    expect(ipcMocks.rotateRemoteAccessToken).toHaveBeenCalledTimes(1)
    // 连接串以新 token 重渲染（掩码显示：新 token 前 4 + … + 后 4，不全量出现）
    const connText = wrapper.find('[data-testid="remote-access-conn-string"]').text()
    expect(connText).toContain(`${'c'.repeat(4)}…${'c'.repeat(4)}`)
    expect(connText).not.toContain('c'.repeat(64))
    const { toasts } = useToast()
    expect(toasts.value.some((toast) => toast.type === 'info' && toast.message.includes('已轮换'))).toBe(true)
  })

  // code-harden 观测项：fullUrl 快速切换（轮换 token）时 QR 多代生成并发在途，
  // 旧一代慢返回不得覆盖新一代（ConnectionEntrySection 序列号检查防回归）
  it('QR 竞态检查：旧一代生成慢返回不覆盖新一代二维码', async () => {
    // 第一代（旧 token URL）挂起、第二代（新 token URL）即刻返回——复现乱序返回时序
    let resolveStale!: (value: string) => void
    const staleGeneration = new Promise<string>((resolve) => {
      resolveStale = resolve
    })
    qrMocks.toDataURL.mockReturnValueOnce(staleGeneration).mockReturnValueOnce(Promise.resolve('data:image/png;base64,QR-NEW'))

    ipcMocks.getRemoteAccessInfo.mockResolvedValue(ENABLED_INFO)
    const rotated: RemoteAccessInfo = { ...ENABLED_INFO, token: 'c'.repeat(64) }
    ipcMocks.rotateRemoteAccessToken.mockResolvedValue(rotated)
    wrapper = mount(RemoteConnectionPage)
    await flushPromises()

    // 先展开二维码（M4：默认收起），再在第一代仍在途时轮换 → fullUrl 变化触发第二代生成并落 QR-NEW
    await wrapper.find('[data-testid="remote-access-qr-toggle"]').trigger('click')
    await flushPromises()
    await wrapper.find('[data-testid="remote-access-rotate"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="remote-access-qr"]').attributes('src')).toBe('data:image/png;base64,QR-NEW')

    // 旧一代此刻才返回：序列号检查拦截，不得覆盖
    resolveStale('data:image/png;base64,QR-STALE')
    await flushPromises()
    expect(wrapper.find('[data-testid="remote-access-qr"]').attributes('src')).toBe('data:image/png;base64,QR-NEW')
  })
})

describe('RemoteConnectionPage QR 失败降级', () => {
  // code-harden 降级显形修复：toDataURL 失败不得只留空白块——占位块渲染提示文案（引导复制链接兜底），
  // 链接/复制通路不受 QR 失败影响
  it('toDataURL reject：占位块渲染失败提示文案，不渲染二维码 img，链接仍可用', async () => {
    qrMocks.toDataURL.mockRejectedValue(new Error('qr boom'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    ipcMocks.getRemoteAccessInfo.mockResolvedValue(ENABLED_INFO)
    wrapper = mount(RemoteConnectionPage)
    await flushPromises()

    expect(wrapper.find('[data-testid="remote-access-qr"]').exists()).toBe(false)
    // M4：二维码默认收起——展开后失败降级为占位提示块（文案引导复制链接兑底）
    await wrapper.find('[data-testid="remote-access-qr-toggle"]').trigger('click')
    await flushPromises()
    const placeholder = wrapper.find('[data-testid="remote-access-qr-placeholder"]')
    expect(placeholder.exists()).toBe(true)
    expect(placeholder.text()).toContain('二维码生成失败')
    expect(placeholder.text()).toContain('链接')
    // 降级不吞主通路：手机链接与复制按钮照常渲染
    expect(wrapper.find('[data-testid="remote-access-mobile-url"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="remote-access-copy"]').exists()).toBe(true)
    warn.mockRestore()
  })
})

describe('RemoteConnectionPage 复制链接', () => {
  it('点复制按钮：clipboard.writeText 收到完整链接（含 token）', async () => {
    ipcMocks.getRemoteAccessInfo.mockResolvedValue(ENABLED_INFO)
    wrapper = mount(RemoteConnectionPage)
    await flushPromises()

    await wrapper.find('[data-testid="remote-access-copy"]').trigger('click')

    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(`http://192.168.1.5:3210/?token=${'a'.repeat(64)}`)
  })
})
