import { describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import type { PiGuidance } from '@taiji/shared'
import PiSetupGuidance from '../PiSetupGuidance.vue'
import { getPiGuidance, onPiGuidance, retryPiSetup } from '@/lib/ipc'
vi.mock('@/lib/ipc', () => ({ getPiGuidance: vi.fn(), onPiGuidance: vi.fn(), retryPiSetup: vi.fn() }))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string, params?: { reason?: string; size?: string }) => {
  if (key === 'piSetup.reason') return `reason:${params?.reason}`
  if (key === 'piSetup.downloading') return `downloading:${params?.size}`
  return key
} }) }))
describe('PiSetupGuidance', () => {
  it('显示失败原因、关闭与人工重试', async () => {
    vi.mocked(getPiGuidance).mockResolvedValue({ state: 'pending', reason: 'offline' })
    vi.mocked(onPiGuidance).mockReturnValue(() => {})
    vi.mocked(retryPiSetup).mockResolvedValue({ state: 'pending', reason: 'offline' })
    const wrapper = mount(PiSetupGuidance, { props: { modelValue: true } })
    await flushPromises()
    expect(wrapper.get('[data-testid="pi-setup-guidance"]').text()).toContain('offline')
    await wrapper.get('[data-testid="pi-setup-retry"]').trigger('click')
    expect(retryPiSetup).toHaveBeenCalledOnce()
    await wrapper.get('[data-testid="pi-setup-close"]').trigger('click')
    expect(wrapper.emitted('update:modelValue')).toEqual([[false]])
    await flushPromises()
  })

  it('下载进行中显示已下载量、不渲染重试按钮；转为失败态后才出现重试', async () => {
    let push: ((value: PiGuidance | null) => void) | undefined
    vi.mocked(getPiGuidance).mockResolvedValue({ state: 'downloading', downloadedBytes: 0 })
    vi.mocked(onPiGuidance).mockImplementation((listener) => { push = listener; return () => {} })
    const wrapper = mount(PiSetupGuidance, { props: { modelValue: true } })
    await flushPromises()
    expect(wrapper.find('[data-testid="pi-setup-retry"]').exists()).toBe(false)
    push?.({ state: 'downloading', downloadedBytes: 12 * 1024 * 1024 })
    await nextTick()
    expect(wrapper.get('[data-testid="pi-setup-downloading"]').text()).toContain('downloading:12.0 MB')
    push?.({ state: 'pending', reason: 'offline' })
    await nextTick()
    expect(wrapper.get('[data-testid="pi-setup-retry"]').text()).toBe('piSetup.retry')
  })
})
