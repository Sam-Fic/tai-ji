/**
 * ConnectionEntrySection（远程连接 · 卡 1 连接入口区，M2 精调形态）单测。
 *
 * 覆盖（mock 型逻辑，§2.2 原型屏 2 形态锚）：
 * - 地址下拉：候选 >1 才渲染、Tailscale 项排前且带后缀、默认选中首项；切换选中项
 *   连接串与手机链接同步变化（M1 联动语义的单测面）
 * - 连接串行：等宽直显 taiji-connect:// SSOT 拼接；默认 token 掩码（前 4 + … + 后 4）；
 *   「显示」展开全串；「复制连接串」恒复制全串（M2/M3）
 * - 手机访问行：链接掩码显示、复制链接复制全串（M4）；二维码默认收起、点击展开（不默认）
 * - 轮换令牌按钮经 rotate 事件回父层（编排权在 ServerSection）
 * - 空候选：noUrls 空态，不产死链接
 *
 * 运行：cd packages/renderer && npx vitest run src/components/settings/remote-connection/__tests__/ConnectionEntrySection.test.ts
 */
import { DOMWrapper, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { formatConnectionString } from '@taiji/shared'
import type { RemoteAccessInfo } from '@taiji/shared'

const copyMock = vi.hoisted(() => vi.fn())
vi.mock('@/composables/useCopy', async () => {
  const { ref } = await import('vue')
  return { useCopy: () => ({ copied: ref<string | null>(null), copy: copyMock }) }
})

const toDataUrlMock = vi.hoisted(() => vi.fn())
vi.mock('qrcode', () => ({ default: { toDataURL: toDataUrlMock } }))

import ConnectionEntrySection from '@/components/settings/remote-connection/ConnectionEntrySection.vue'
import zhCN from '@/i18n/locales/zh-CN'

const TOKEN = 'f3a9c21e88b74d05a6c1e9f7b2d84a10c6f35e89a1d7b4c2e9f03a58d6b1c74f'
const MASK = `${TOKEN.slice(0, 4)}…${TOKEN.slice(-4)}`
const URLS = [
  { url: 'http://100.64.1.2:3210', kind: 'tailscale' as const },
  { url: 'http://192.168.1.20:3210', kind: 'lan' as const },
]

function makeInfo(overrides: Partial<RemoteAccessInfo> = {}): RemoteAccessInfo {
  return { enabled: true, token: TOKEN, createdAt: '2026-01-01T00:00:00.000Z', urls: [...URLS], mobileDistReady: true, ...overrides }
}

let wrapper: VueWrapper | null = null

function byTestId(testid: string): DOMWrapper<Element> | null {
  const el = document.body.querySelector(`[data-testid="${testid}"]`)
  return el ? new DOMWrapper(el) : null
}

beforeEach(() => {
  document.body.innerHTML = ''
  vi.clearAllMocks()
  toDataUrlMock.mockResolvedValue('data:image/png;base64,FAKEQR')
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

async function mountSection(info: RemoteAccessInfo): Promise<void> {
  wrapper = mount(ConnectionEntrySection, {
    props: { info },
    attachTo: document.body,
  })
  await flushPromises()
}

describe('地址下拉（M1）', () => {
  it('候选 >1：下拉渲染、Tailscale 项排前且带后缀、默认选中首项', async () => {
    await mountSection(makeInfo())
    const select = byTestId('remote-access-url-select')
    expect(select, '多候选应渲染下拉').not.toBeNull()
    // 触发器/下拉显示 host:port（去 scheme，原型值形态；scheme 占宽会截断 Tailscale 标注）
    expect(select?.text()).toContain('100.64.1.2:3210')
    expect(select?.text()).not.toContain('http://')
    expect(select?.text()).toContain(zhCN.settings.remoteConnection.tailscaleSuffix)
    // 可访问名（地址行视觉标签是独立 span，程序名由 aria-label 承担）
    expect(select?.attributes('aria-label')).toBe(zhCN.settings.remoteConnection.addressLabel)
    // 默认选中首项 = Tailscale（main 枚举既序）：连接串以首项地址拼接
    expect(byTestId('remote-access-conn-string')?.text()).toContain('100.64.1.2:3210')
  })

  it('恰 1 候选：无下拉', async () => {
    await mountSection(makeInfo({ urls: [URLS[1]] }))
    expect(byTestId('remote-access-url-select')).toBeNull()
    expect(byTestId('remote-access-conn-string')?.text()).toContain('192.168.1.20:3210')
  })

  it('切换选中项：连接串与手机链接同步变化', async () => {
    await mountSection(makeInfo())
    const selectVm = wrapper!.findComponent({ name: 'Select' })
    selectVm.vm.$emit('update:modelValue', 'http://192.168.1.20:3210')
    await flushPromises()
    expect(byTestId('remote-access-conn-string')?.text()).toContain('192.168.1.20:3210')
    expect(byTestId('remote-access-mobile-url')?.text()).toContain('192.168.1.20:3210')
    expect(byTestId('remote-access-conn-string')?.text()).not.toContain('100.64.1.2')
  })
})

describe('连接串行（M2/M3）', () => {
  it('默认掩码：直显 SSOT 前缀 + 掩码 token，不含完整 token', async () => {
    await mountSection(makeInfo())
    const text = byTestId('remote-access-conn-string')?.text() ?? ''
    expect(text.startsWith('taiji-connect://100.64.1.2:3210/')).toBe(true)
    expect(text).toContain(MASK)
    expect(text).not.toContain(TOKEN)
  })

  it('「显示」展开全串 == formatConnectionString SSOT 拼接', async () => {
    await mountSection(makeInfo())
    await byTestId('remote-access-toggle-shown')!.trigger('click')
    expect(byTestId('remote-access-conn-string')?.text()).toBe(
      formatConnectionString({ host: '100.64.1.2', port: 3210, token: TOKEN }),
    )
  })

  it('「复制连接串」复制全串（掩码态下也复制全串）', async () => {
    await mountSection(makeInfo())
    await byTestId('remote-access-copy-string')!.trigger('click')
    expect(copyMock).toHaveBeenCalledWith(
      formatConnectionString({ host: '100.64.1.2', port: 3210, token: TOKEN }),
      'conn-string',
    )
  })
})

describe('手机访问行（M4）', () => {
  it('链接掩码显示；复制链接复制全串', async () => {
    await mountSection(makeInfo())
    expect(byTestId('remote-access-mobile-url')?.text()).toBe(`http://100.64.1.2:3210/?token=${MASK}`)
    await byTestId('remote-access-copy')!.trigger('click')
    expect(copyMock).toHaveBeenCalledWith(`http://100.64.1.2:3210/?token=${TOKEN}`, 'mobile-url')
  })

  it('二维码默认收起，点击展开后 img 在场', async () => {
    await mountSection(makeInfo())
    expect(byTestId('remote-access-qr-wrap'), '默认不展开').toBeNull()
    await byTestId('remote-access-qr-toggle')!.trigger('click')
    await flushPromises()
    expect(byTestId('remote-access-qr-wrap')).not.toBeNull()
    expect(byTestId('remote-access-qr')).not.toBeNull()
  })

  it('轮换令牌按钮 emit rotate（编排权在父层）', async () => {
    await mountSection(makeInfo())
    await byTestId('remote-access-rotate')!.trigger('click')
    expect(wrapper!.emitted('rotate')).toHaveLength(1)
  })
})

describe('空态与降级', () => {
  it('无候选：noUrls 空态，不渲染连接串与手机行', async () => {
    await mountSection(makeInfo({ urls: [] }))
    expect(byTestId('remote-access-no-urls')?.text()).toBe(zhCN.settings.remoteConnection.noUrls)
    expect(byTestId('remote-access-conn-string')).toBeNull()
    expect(byTestId('remote-access-mobile-url')).toBeNull()
  })

  it('单 Tailscale 候选：无下拉但显示使用前提行', async () => {
    await mountSection(makeInfo({ urls: [URLS[0]] }))
    expect(byTestId('remote-access-url-select')).toBeNull()
    expect(byTestId('remote-access-tailscale-hint')?.text()).toBe(zhCN.settings.remoteConnection.tailscaleSelectedHint)
  })

  it('urls 变化后选中项失效回落首项（轮换/枚举刷新不产死引用）', async () => {
    await mountSection(makeInfo())
    wrapper!.setProps({ info: makeInfo({ urls: [URLS[1]] }) })
    await flushPromises()
    expect(byTestId('remote-access-conn-string')?.text()).toContain('192.168.1.20:3210')
  })
})
