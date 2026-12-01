import { describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { BashOutputBlock, ImageThumb, ToolResultImages } from '@taiji/ui'
import { _resetImageCacheForTest, setImageCacheWritePort, truncateToUtf8Prefix } from '@taiji/core/domain/chat'
import type { Message } from '@taiji/shared'
import { mockChatProvide } from './helpers'

const DISPLAY_MAX_BYTES = 64 * 1024
const TRUNCATION_MARKER = 'panel.message.bashOutputTruncated'

function bashMessage(output: string, truncated = false): Message {
  return {
    id: 'bash-budget',
    role: 'system',
    content: '',
    status: 'complete',
    timestamp: 0,
    bashExecution: {
      command: 'echo output',
      output,
      exitCode: 0,
      cancelled: false,
      truncated,
      timestamp: 0,
    },
  }
}

function mountBash(output: string, truncated = false) {
  return mount(BashOutputBlock, {
    props: { message: bashMessage(output, truncated), sessionId: 's1' },
    global: { provide: mockChatProvide() },
  })
}

describe('chat image decode budgets', () => {
  it('ImageThumb 使用原生懒加载与异步解码，error 仍降级为 badge', async () => {
    const wrapper = mount(ImageThumb, {
      props: { path: '/tmp/thumb.png', displayName: 'thumb.png' },
    })
    const img = wrapper.find('img')
    expect(img.attributes('loading')).toBe('lazy')
    expect(img.attributes('decoding')).toBe('async')

    await img.trigger('error')
    expect(wrapper.find('img').exists()).toBe(false)
    expect(wrapper.find('.image-fallback-badge').text()).toContain('thumb.png')
  })

  it('ToolResultImages 就绪图片保留懒加载与异步解码，error 仍降级', async () => {
    _resetImageCacheForTest()
    setImageCacheWritePort(() => Promise.resolve({
      results: [{ status: 'written', path: '/cache/tool.png', bytes: 1 }],
      quotaFull: false,
    }))
    const wrapper = mount(ToolResultImages, {
      props: { sessionId: 's1', images: [{ data: 'aGVsbG8=', mimeType: 'image/png' }] },
    })
    await flushPromises()
    const img = wrapper.find('[data-testid="tool-image"]')
    expect(img.attributes('loading')).toBe('lazy')
    expect(img.attributes('decoding')).toBe('async')

    await img.trigger('error')
    expect(wrapper.find('[data-testid="tool-image"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="tool-image-fallback"]').exists()).toBe(true)
  })
})

describe('truncateToUtf8Prefix 有界 UTF-8 前缀', () => {
  it('按 ASCII / CJK / emoji 的 UTF-8 字节边界截断，不切断代理对', () => {
    expect(truncateToUtf8Prefix('abcdef', 3)).toBe('abc')
    expect(truncateToUtf8Prefix('a中b', 4)).toBe('a中')
    expect(truncateToUtf8Prefix('中a', 2)).toBe('')
    expect(truncateToUtf8Prefix('😀a', 3)).toBe('')
    expect(truncateToUtf8Prefix('😀a', 4)).toBe('😀')
    expect(truncateToUtf8Prefix('😀a', 5)).toBe('😀a')
  })

  it('预算内返回完整原文，不对完整 output 调用 TextEncoder.encode', () => {
    const encode = vi.spyOn(TextEncoder.prototype, 'encode')
    try {
      expect(truncateToUtf8Prefix('short', 5)).toBe('short')
      expect(truncateToUtf8Prefix('abcdef', 3)).toBe('abc')
      expect(encode).not.toHaveBeenCalled()
    } finally {
      encode.mockRestore()
    }
  })
})

describe('BashOutputBlock 展示预算', () => {
  it('恰好 64KB 的 ASCII 输出完整展示且无截断标记', () => {
    const output = 'a'.repeat(DISPLAY_MAX_BYTES)
    const wrapper = mountBash(output)
    expect(wrapper.get('[data-testid="bash-output"] pre').text()).toBe(output)
    expect(wrapper.find('[data-testid="bash-output-truncated"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="bash-output-toggle"]').exists()).toBe(false)
  })

  it('超过 64KB 默认预览，可展开全文并收起，store 原文始终不变', async () => {
    const output = 'a'.repeat(DISPLAY_MAX_BYTES) + 'tail'
    const message = bashMessage(output)
    const wrapper = mount(BashOutputBlock, {
      props: { message, sessionId: 's1' },
      global: { provide: mockChatProvide() },
    })

    expect(wrapper.get('[data-testid="bash-output"] pre').text()).toBe('a'.repeat(DISPLAY_MAX_BYTES))
    expect(wrapper.get('[data-testid="bash-output-truncated"]').text()).toBe(TRUNCATION_MARKER)
    expect(wrapper.get('[data-testid="bash-output-toggle"]').text()).toBe('panel.message.expand')
    expect(message.bashExecution?.output).toBe(output)

    await wrapper.get('[data-testid="bash-output-toggle"]').trigger('click')
    expect(wrapper.get('[data-testid="bash-output"] pre').text()).toBe(output)
    expect(wrapper.get('[data-testid="bash-output-toggle"]').text()).toBe('panel.message.collapse')
    expect(wrapper.get('[data-testid="bash-output-toggle"]').attributes('aria-expanded')).toBe('true')
    expect(wrapper.find('[data-testid="bash-output-truncated"]').exists()).toBe(false)
    expect(message.bashExecution?.output).toBe(output)

    await wrapper.get('[data-testid="bash-output-toggle"]').trigger('click')
    expect(wrapper.get('[data-testid="bash-output"] pre').text()).toBe('a'.repeat(DISPLAY_MAX_BYTES))
    expect(wrapper.get('[data-testid="bash-output-toggle"]').text()).toBe('panel.message.expand')
    expect(wrapper.get('[data-testid="bash-output-toggle"]').attributes('aria-expanded')).toBe('false')
    expect(wrapper.get('[data-testid="bash-output-truncated"]').text()).toBe(TRUNCATION_MARKER)
    expect(message.bashExecution?.output).toBe(output)
  })

  it('按 UTF-8 字节边界截断多字节文本，不切断字符', () => {
    const withinBudget = '中'.repeat(DISPLAY_MAX_BYTES / 3) + 'a'
    const exact = mountBash(withinBudget)
    expect(exact.get('[data-testid="bash-output"] pre').text()).toBe(withinBudget)
    expect(exact.find('[data-testid="bash-output-truncated"]').exists()).toBe(false)

    const wrapper = mountBash(withinBudget + '中')
    const rendered = wrapper.get('[data-testid="bash-output"] pre').text()
    expect(rendered).toBe(withinBudget)
    expect(new TextEncoder().encode(rendered).length).toBe(DISPLAY_MAX_BYTES)
    expect(wrapper.find('[data-testid="bash-output-truncated"]').exists()).toBe(true)
  })

  it('pi 已截断但文本在本地预算内时仍复用原 marker', () => {
    const wrapper = mountBash('short output', true)
    expect(wrapper.get('[data-testid="bash-output"] pre').text()).toBe('short output')
    expect(wrapper.get('[data-testid="bash-output-truncated"]').text()).toBe(TRUNCATION_MARKER)
    expect(wrapper.find('[data-testid="bash-output-toggle"]').exists()).toBe(false)
  })
})
