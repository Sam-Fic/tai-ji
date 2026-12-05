import { describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import PiSetupGuidance from '../PiSetupGuidance.vue'
import { getPiGuidance, onPiGuidance, retryPiSetup } from '@/lib/ipc'
vi.mock('@/lib/ipc', () => ({ getPiGuidance: vi.fn(), onPiGuidance: vi.fn(), retryPiSetup: vi.fn() }))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string, params?: { reason: string }) => key === 'piSetup.reason' ? `reason:${params?.reason}` : key }) }))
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
})
