// AttachmentBadge 组件测试（P3-6 抽取跟随）：形态锚定原两宿主逐字形态
//（图标 + 文件名 + ×移除），抽取后两宿主（Composer 预览行 / InputOverlay 输入框内）零漂移。
//
// 锁定五组契约（使用者面 DOM 断言）：
//   ① testid 组合：根 = `<prefix>-<id>`、移除钮 = `<prefix>-remove-<id>`（宿主观测通道契约不变）
//   ② 状态图标分派：ready 显图片图标；failed 显警示（text-danger）；上传中显转圈
//   ③ 移除：点击 emit remove(id)；removing 态移除钮禁用
//   ④ compact 收窄：文件名 max-w 64/96 两档切换
//   ⑤ 热区 ≥44px：移除钮 after 伪元素外扩（视觉 24px 形态不变）
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import AttachmentBadge from '../AttachmentBadge.vue'
import { i18n } from '../../i18n'
import type { AttachmentEntry } from '../../shell/attachments'

function entry(partial: Partial<AttachmentEntry> = {}): AttachmentEntry {
  return {
    id: 'att-1',
    name: 'screenshot-2026.png',
    mimeType: 'image/png',
    state: 'ready',
    ...partial,
  }
}

function mountBadge(e: AttachmentEntry, compact = false): VueWrapper {
  return mount(AttachmentBadge, {
    props: { entry: e, testidPrefix: 'mobile-preview-attachment', compact },
    global: { plugins: [i18n] },
  })
}

describe('AttachmentBadge（P3-6 抽取）', () => {
  it('形态：testid 前缀组合 + ready 图片图标 + 文件名截断与 title；compact=false 文件名 96px 档', () => {
    const wrapper = mountBadge(entry())
    const root = wrapper.get('[data-testid="mobile-preview-attachment-att-1"]')
    // 图标 = svg（ImageIcon 形态，size-3.5 尺寸档）
    expect(wrapper.find('svg.size-3\\.5').exists()).toBe(true)
    const name = root.get('span.max-w-\\[96px\\]')
    expect(name.text()).toBe('screenshot-2026.png')
    expect(name.attributes('title')).toBe('screenshot-2026.png')
    expect(wrapper.find('[data-testid="mobile-preview-attachment-remove-att-1"]').exists()).toBe(true)
  })

  it('compact=true 文件名收窄至 64px 档（紧凑态单行让宽）', () => {
    const wrapper = mountBadge(entry(), true)
    expect(wrapper.find('span.max-w-\\[64px\\]').exists()).toBe(true)
    expect(wrapper.find('span.max-w-\\[96px\\]').exists()).toBe(false)
  })

  it('failed 态显警示图标（text-danger）不显图片图标；uploading 态显转圈', () => {
    const failed = mountBadge(entry({ state: 'failed', error: { kind: 'size', message: 'too large' } }))
    expect(failed.find('svg.text-danger').exists()).toBe(true)
    expect(failed.find('svg.size-3\\.5.text-neutral-mid').exists()).toBe(false)

    const uploading = mountBadge(entry({ state: 'uploading' }))
    expect(uploading.find('svg.animate-spin').exists()).toBe(true)
  })

  it('点击移除钮 emit remove(id)；removing 态移除钮禁用', async () => {
    const wrapper = mountBadge(entry())
    await wrapper.get('[data-testid="mobile-preview-attachment-remove-att-1"]').trigger('click')
    expect(wrapper.emitted('remove')).toEqual([['att-1']])

    const removing = mountBadge(entry({ state: 'removing' }))
    expect(
      (removing.get('[data-testid="mobile-preview-attachment-remove-att-1"]').element as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('移除钮 after 伪元素外扩热区至 ≥44px（视觉 24px 形态不变）', () => {
    const wrapper = mountBadge(entry())
    const btn = wrapper.get('[data-testid="mobile-preview-attachment-remove-att-1"]')
    expect(btn.classes()).toContain('h-6')
    expect(btn.classes()).toContain('after:-inset-2.5')
  })
})
