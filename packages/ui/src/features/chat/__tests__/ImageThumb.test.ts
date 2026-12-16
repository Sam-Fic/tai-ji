/**
 * ImageThumb + Turn image segment 渲染单测（w6 从 renderer 迁入 ui）。
 *
 * 覆盖：
 * - 正常 path → 渲染 img，src 含编码后 path
 * - img error → 降级绿色 badge，含 displayName
 * - 空 path → 直接降级 badge
 * - Turn 传入无 image segments → 无 img 也无 fallback badge
 * - Turn 传入 3 个 image segment → 渲染 3 个缩略图/badge
 *
 * Turn 部分改 provide mock ChatViewDeps（替代 renderer 旧 vi.mock(useChat/useSideDrawer/useFileTreeStore)）。
 */
import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ImageThumb, Turn } from '@taiji/ui'
import type { MessageTurn } from '@taiji/core/domain/chat'
import type { Message, Segment } from '@taiji/shared'
import { mockChatProvide } from './helpers'

// F-08-1 远程分流 seam：默认 false（本地直拼既有用例零感知）；远程用例置 true 后复位。
const coreSeam = vi.hoisted(() => ({ remote: false }))
vi.mock('@taiji/core', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isRemoteProxyMode: () => coreSeam.remote,
}))

describe('ImageThumb', () => {
  it('正常 path 渲染 img，src 含编码后 path', () => {
    const wrapper = mount(ImageThumb, {
      props: { path: '/tmp/foo.png', displayName: 'foo.png' },
    })
    const img = wrapper.find('img')
    expect(img.exists()).toBe(true)
    expect(img.attributes('src')).toBe('local-file:///' + encodeURIComponent('/tmp/foo.png'))
    expect(wrapper.find('.image-fallback-badge').exists()).toBe(false)
  })

  it('img error → 降级绿色 badge，含 displayName 文本', async () => {
    const wrapper = mount(ImageThumb, {
      props: { path: '/nonexistent/missing.png', displayName: 'missing.png' },
    })
    expect(wrapper.find('img').exists()).toBe(true)
    await wrapper.find('img').trigger('error')
    await nextTick()
    expect(wrapper.find('.image-fallback-badge').exists()).toBe(true)
    expect(wrapper.text()).toContain('missing.png')
  })

  it('空 path → 不渲染 img，直接降级 badge', () => {
    const wrapper = mount(ImageThumb, {
      props: { path: '', displayName: 'empty.png' },
    })
    expect(wrapper.find('img').exists()).toBe(false)
    expect(wrapper.find('.image-fallback-badge').exists()).toBe(true)
    expect(wrapper.text()).toContain('empty.png')
  })

  it('远程模式解析未装配：不产 local-file src，走降级 badge（F-08-1 跨机错位守卫）', () => {
    // 远程路径 + 客户端白名单字符串重合（双机同布局仓库）时直拼会静默显示客户端文件；
    // 守卫后回退空串 → img 不渲染，走显式失败 badge
    coreSeam.remote = true
    try {
      const wrapper = mount(ImageThumb, {
        props: { path: '/remote-host/repo/docs/a.png', displayName: 'a.png' },
        global: { provide: mockChatProvide({ lookupImageSrc: () => undefined }) },
      })
      expect(wrapper.find('img').exists()).toBe(false)
      expect(wrapper.find('.image-fallback-badge').exists()).toBe(true)
    } finally {
      coreSeam.remote = false
    }
  })

  it('远程模式 lookup 命中：正常渲染解析器 URL（守卫不误伤成功路径）', () => {
    coreSeam.remote = true
    try {
      const cached = 'local-file:///cache/abc.png'
      const wrapper = mount(ImageThumb, {
        props: { path: '/remote-host/repo/docs/a.png', displayName: 'a.png' },
        global: { provide: mockChatProvide({ lookupImageSrc: () => cached }) },
      })
      expect(wrapper.find('img').attributes('src')).toBe(cached)
      expect(wrapper.find('.image-fallback-badge').exists()).toBe(false)
    } finally {
      coreSeam.remote = false
    }
  })

  // ── E15 异步解析链 + F20 重拉（remote-host-parity）──
  // drain 异步链（watch immediate → await resolveImageSrc → 状态写回 → 重渲染）
  async function flushAsync(): Promise<void> {
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 0))
    await nextTick()
  }

  it('sessionId + 解析器装配：watch 异步解析成功 → img src 切为解析 URL（E15）', async () => {
    const resolveImageSrc = vi.fn(async () => 'local-file:///cache/r1/a.png')
    const wrapper = mount(ImageThumb, {
      props: { path: '/remote-host/repo/docs/a.png', displayName: 'a.png', sessionId: 's1' },
      global: { provide: mockChatProvide({ resolveImageSrc }) },
    })
    await flushAsync()
    expect(resolveImageSrc).toHaveBeenCalledWith('s1', '/remote-host/repo/docs/a.png')
    const img = wrapper.find('img')
    expect(img.exists()).toBe(true)
    expect(img.attributes('src')).toBe('local-file:///cache/r1/a.png')
    expect(wrapper.find('.image-fallback-badge').exists()).toBe(false)
  })

  it('img error → F20 重拉成功恢复显示（badge 先降级，repull URL 到达后回到 img）', async () => {
    const resolveImageSrc = vi.fn()
      .mockResolvedValueOnce(undefined) // watch 首拉：未命中
      .mockResolvedValueOnce('local-file:///cache/repulled.png') // onError repull：成功
    const wrapper = mount(ImageThumb, {
      props: { path: '/tmp/broken.png', displayName: 'broken.png', sessionId: 's1' },
      global: { provide: mockChatProvide({ resolveImageSrc }) },
    })
    await flushAsync()
    expect(wrapper.find('img').exists()).toBe(true)
    await wrapper.find('img').trigger('error')
    await flushAsync()
    expect(resolveImageSrc).nthCalledWith(2, 's1', '/tmp/broken.png', { repull: true })
    const img = wrapper.find('img')
    expect(img.exists()).toBe(true)
    expect(img.attributes('src')).toBe('local-file:///cache/repulled.png')
    expect(wrapper.find('.image-fallback-badge').exists()).toBe(false)
  })

  it('img error → 重拉仍失败：badge 保持降级态（显式失败，不静默丢图）', async () => {
    const resolveImageSrc = vi.fn(async () => undefined)
    const wrapper = mount(ImageThumb, {
      props: { path: '/tmp/broken.png', displayName: 'broken.png', sessionId: 's1' },
      global: { provide: mockChatProvide({ resolveImageSrc }) },
    })
    await flushAsync()
    expect(wrapper.find('img').exists()).toBe(true)
    await wrapper.find('img').trigger('error')
    await flushAsync()
    expect(resolveImageSrc).toHaveBeenCalledTimes(2)
    expect(wrapper.find('img').exists()).toBe(false)
    expect(wrapper.find('.image-fallback-badge').exists()).toBe(true)
    expect(wrapper.text()).toContain('broken.png')
  })
})

describe('Turn image segment 集成', () => {
  function makeTurn(content: Segment[]): MessageTurn {
    return {
      index: 1,
      user: {
        id: 'u1',
        role: 'user',
        content,
        status: 'complete',
        timestamp: Date.now(),
      } satisfies Message,
      assistants: [],
      isStreaming: false,
      hasFoldable: false,
    }
  }

  function mountTurn(turn: MessageTurn, sessionId = 's1') {
    return mount(Turn, {
      props: { turn, sessionId },
      global: { provide: mockChatProvide() },
    })
  }

  it('无 image segment → 不渲染 img.image-thumb 也不渲染 fallback badge', () => {
    const turn = makeTurn([
      { type: 'text', text: '看下这个文件' },
      { type: 'file', path: 'src/foo.ts' },
    ])
    const wrapper = mountTurn(turn)
    expect(wrapper.find('img.image-thumb').exists()).toBe(false)
    expect(wrapper.find('.image-fallback-badge').exists()).toBe(false)
  })

  it('3 个 image segment → 渲染 3 个缩略图/badge', () => {
    const turn = makeTurn([
      { type: 'image', id: 'img1', path: '/tmp/a.png', fileName: 'a.png', displayName: 'a.png' },
      { type: 'image', id: 'img2', path: '/tmp/b.png', fileName: 'b.png', displayName: 'b.png' },
      { type: 'image', id: 'img3', path: '', fileName: 'c.png', displayName: 'c.png' },
    ])
    const wrapper = mountTurn(turn)
    const items = wrapper.findAll('img.image-thumb, .image-fallback-badge')
    expect(items).toHaveLength(3)
  })
})
