import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import type { CompatDecision } from '@taiji/shared'
import {
  getCardUpdateHarness,
  makeCardRelease,
  resetCardUpdateHarness,
  setCardUpdateState,
  useAppUpdateCardModule,
} from '../helpers/update-card-mock'

const capabilityMock = vi.hoisted(() => vi.fn())
vi.mock('@/composables/features/settings/useAppUpdate', () => useAppUpdateCardModule())
vi.mock('@/lib/ipc', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/ipc')>(),
  getCompatibleRestartCapability: capabilityMock,
}))

import UpdateButton from '@/components/sidebar/UpdateButton.vue'
import UpdateCheckCard from '@/components/settings/UpdateCheckCard.vue'

let wrapper: ReturnType<typeof mount> | null = null
beforeEach(() => {
  resetCardUpdateHarness()
  capabilityMock.mockReset().mockResolvedValue({ keepsPiAlive: false })
})
afterEach(() => {
  wrapper?.unmount()
  wrapper = null
})

const entries = [
  { name: 'sidebar', component: UpdateButton, open: 'update-downloaded', prefix: 'update', postponeTestid: 'update-postpone' },
  { name: 'settings', component: UpdateCheckCard, open: 'settings-update-install', prefix: 'settings-update', postponeTestid: 'settings-update-confirm-postpone' },
] as const

async function openDialog(entry: typeof entries[number], decision?: CompatDecision, keepsPiAlive = false): Promise<void> {
  capabilityMock.mockResolvedValue({ keepsPiAlive })
  setCardUpdateState({ state: 'downloaded', latestRelease: makeCardRelease('0.9.0', decision) })
  wrapper = mount(entry.component)
  await flushPromises()
  await wrapper.find(`[data-testid="${entry.open}"]`).trigger('click')
  await nextTick()
}

describe.each(entries)('$name 升级确认对话框', (entry) => {
  it('非兼容：警告文案、退出并升级与稍后；稍后不安装', async () => {
    await openDialog(entry, 'incompatible', true)
    expect(document.body.querySelector(`[data-testid="${entry.prefix}-confirm-incompatible"]`)?.textContent).toContain('退出并升级')
    expect(document.body.querySelector(`[data-testid="${entry.prefix}-confirm-pi-interruption"]`)?.textContent).toContain('需完全退出')
    expect(document.body.querySelector(`[data-testid="${entry.prefix}-confirm-install"]`)).toBeNull()
    ;(document.body.querySelector(`[data-testid="${entry.postponeTestid}"]`) as HTMLButtonElement).click()
    await flushPromises()
    expect(getCardUpdateHarness().ipc.updateInstall).not.toHaveBeenCalled()
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  })

  it('compat 缺失：同样走非兼容变体', async () => {
    await openDialog(entry)
    expect(document.body.querySelector(`[data-testid="${entry.prefix}-confirm-incompatible"]`)).not.toBeNull()
    expect(document.body.textContent).toContain('无法确认兼容性')
  })

  it('兼容且保活：正文去掉中断子句，标注不中断', async () => {
    await openDialog(entry, 'compatible', true)
    expect(document.body.querySelector(`[data-testid="${entry.prefix}-confirm-install"]`)).not.toBeNull()
    expect(document.body.querySelector(`[data-testid="${entry.prefix}-confirm-incompatible"]`)).toBeNull()
    expect(document.body.querySelector(`[data-testid="${entry.prefix}-confirm-pi-interruption"]`)?.textContent).toContain('重启不中断 pi')
    expect(document.body.textContent).not.toContain('立即重启将中断当前所有任务')
  })

  it('兼容但能力取不到：按会中断呈现', async () => {
    capabilityMock.mockRejectedValue(new Error('unavailable'))
    await openDialog(entry, 'compatible')
    expect(document.body.querySelector(`[data-testid="${entry.prefix}-confirm-pi-interruption"]`)?.textContent).toContain('重启会中断 pi')
    expect(document.body.textContent).not.toContain('重启不中断 pi')
  })
})
