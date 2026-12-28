import type { ChatViewDeps } from '@taiji/ui';
import type { IncrementalMarkdownCache } from '@taiji/ui';
import type { IncrementalMarkdownResult } from '@taiji/ui';
import type { MarkdownSegment } from '@taiji/ui';
import type { Message } from '@taiji/shared';
import type { VueWrapper } from '@vue/test-utils';
import HtmlPreviewInline from '../HtmlPreviewInline.vue';
import { createMockDeps, mockChatProvide } from './helpers';
import { _resetImageCacheForTest, collectImagesFromMessages, persistImagesNewestFirst, setImageCacheWritePort, type ImageCacheWritePort } from '@taiji/core/domain/chat';
import { closeOverlay, openArtifactOverlay, switchL1, _resetOverlayForTest } from '@taiji/core/domain/overlay';
import type { ImageCacheWriteResult } from '@taiji/shared';
import { MarkdownRenderer, ToolResultImages } from '@taiji/ui';
import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← HtmlPreviewInline.test.ts（remote-host-parity E12：预检态退役、数据面切
//   artifactUrlOf 票据通道端点；失败态显式 + 刷新失败保留缓存回看）
// ======================================================================

/** flush 异步链（watch immediate → resolvePreview → await artifactUrlOf → 状态写回） */
async function flush(): Promise<void> {
  await Promise.resolve()
  await new Promise((r) => setTimeout(r, 0))
}

/** IntersectionObserver mock（懒挂载驱动：用例手动 trigger(isIntersecting)） */
class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = []
  callback: IntersectionObserverCallback
  observe = vi.fn()
  disconnect = vi.fn()
  constructor(cb: IntersectionObserverCallback) {
    this.callback = cb
    MockIntersectionObserver.instances.push(this)
  }
  trigger(isIntersecting: boolean): void {
    this.callback([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver)
  }
}

beforeEach(() => {
  MockIntersectionObserver.instances = []
  vi.stubGlobal('IntersectionObserver', MockIntersectionObserver)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/**
 * 源码态插槽桩（宿主 #source 插槽的测试替身）：markdown 槽参落在 data-content 上，
 * 断言「fence 包裹后的源码串」即断言容器交给宿主渲染通道的内容。
 */
const SOURCE_SLOT =
  '<template #source="params"><div data-testid="html-preview-source" :data-content="params.markdown" /></template>'

/** artifactUrlOf 的 mock URL（loopback 端点形态，?r= 与 revision 对齐） */
const MOCK_URL_BASE = 'http://127.0.0.1:45651/artifact/s1/t/report.html'

function urlOfMock(): NonNullable<ChatViewDeps['artifactUrlOf']> & ReturnType<typeof vi.fn> {
  // 返回类型交叉契约签名（vi.fn() 宽 Mock 类型不能直赋 deps 字段——TS2322）
  return vi.fn().mockImplementation((_sid: string, _path: string, revision: number) =>
    Promise.resolve(`${MOCK_URL_BASE}?r=${revision}`),
  ) as NonNullable<ChatViewDeps['artifactUrlOf']> & ReturnType<typeof vi.fn>
}

interface MountOpts {  // oe-exempt:20261027:test:
  /** 注入宿主 #source 插槽桩（源码态用例必传——插槽缺席时「源码」切换整组隐藏） */
  withSourceSlot?: boolean
  /** 挂到 document.body（全屏 Dialog 经 reka Portal 进 body，断言需真实挂载点） */
  attachTo?: boolean
}

function mountInline(props: Record<string, unknown>, overrides: Partial<ChatViewDeps> = {}, opts: MountOpts = {}): VueWrapper {
  return mount(HtmlPreviewInline, {
    props: props as never,
    global: {
      provide: mockChatProvide(overrides),
    },
    slots: opts.withSourceSlot ? { source: SOURCE_SLOT } : undefined,
    ...(opts.attachTo ? { attachTo: document.body } : {}),
  })
}

/** 挂载并触发进视口（懒挂载放行）+ flush URL 解析链 */
async function mountInView(props: Record<string, unknown>, overrides: Partial<ChatViewDeps> = {}, opts: MountOpts = {}): Promise<VueWrapper> {
  const wrapper = mountInline(props, overrides, opts)
  MockIntersectionObserver.instances[0]?.trigger(true)
  await flush()
  return wrapper
}

/**
 * 源码态用例骨架：artifactUrlOf + readArtifact 注入 + 源码插槽桩，挂载进视口后
 * 点「源码」切源码态（iframe 卸载、插槽桩接管渲染）。
 */
async function mountAndSwitchToSource(readArtifact: NonNullable<ChatViewDeps['readArtifact']>): Promise<VueWrapper> {
  const wrapper = await mountInView(
    { path: '/abs/report.html', sessionId: 's1' },
    {
      artifactUrlOf: urlOfMock(),
      readArtifact,
    },
    { withSourceSlot: true },
  )
  // 懒加载不变量：源码读取发生在切「源码」时，不在容器挂载时预读
  expect(readArtifact).not.toHaveBeenCalled()
  const buttons = viewToggle(wrapper).findAll('button')
  await buttons[1].trigger('click')
  await flush()
  return wrapper
}

const nameOf = (w: VueWrapper): string => w.find('[data-testid="html-preview-name"]').text()
const metaOf = (w: VueWrapper): string => w.find('[data-testid="html-preview-meta"]').text()
const frame = (w: VueWrapper) => w.find('[data-testid="html-preview-frame"]')
const loading = (w: VueWrapper) => w.find('[data-testid="html-preview-loading"]')
const degraded = (w: VueWrapper) => w.find('[data-testid="html-preview-degraded"]')
const loadError = (w: VueWrapper) => w.find('[data-testid="html-preview-load-error"]')
const refreshBtn = (w: VueWrapper) => w.find('[data-testid="html-preview-refresh"]')
const expandBtn = (w: VueWrapper) => w.find('[data-testid="html-preview-expand"]')
const fullscreenBtn = (w: VueWrapper) => w.find('[data-testid="html-preview-fullscreen"]')
const viewToggle = (w: VueWrapper) => w.find('[data-testid="html-preview-view-toggle"]')

describe('默认预览态挂载（artifactUrlOf 成功 → 头部条 + iframe）', () => {
  it('解析成功 → 文件名 + iframe（sandbox allow-scripts、src = loopback URL 带 ?r=1）', async () => {
    const artifactUrlOf = urlOfMock()
    const wrapper = await mountInView({ path: '/ext-sessions/s1/artifacts/report.html', sessionId: 's1' }, { artifactUrlOf })
    expect(artifactUrlOf).toHaveBeenCalledWith('s1', '/ext-sessions/s1/artifacts/report.html', 1)
    expect(nameOf(wrapper)).toBe('report.html')
    expect(frame(wrapper).exists()).toBe(true)
    expect(frame(wrapper).attributes('sandbox')).toBe('allow-scripts')
    expect(frame(wrapper).attributes('src')).toBe(`${MOCK_URL_BASE}?r=1`)
  })

  it('文件名含空格/# → 路径解析不受影响（URL 构造归 artifactUrlOf 实装，容器只传明文路径）', async () => {
    const artifactUrlOf = urlOfMock()
    const wrapper = await mountInView({ path: '/ext-sessions/s1/artifacts/my report#1.html', sessionId: 's1' }, { artifactUrlOf })
    expect(artifactUrlOf).toHaveBeenCalledWith('s1', '/ext-sessions/s1/artifacts/my report#1.html', 1)
    expect(frame(wrapper).attributes('src')).toBe(`${MOCK_URL_BASE}?r=1`)
  })
})

describe('路径非法 + 无法解析（降级占位：无 iframe 无操作、不调 artifactUrlOf）', () => {
  it('空内容 → 「路径非法」且不调解析', async () => {
    const artifactUrlOf = urlOfMock()
    const wrapper = await mountInView({ path: '\n  \n', sessionId: 's1' }, { artifactUrlOf })
    expect(metaOf(wrapper)).toBe('panel.htmlPreview.invalidPath')
    expect(artifactUrlOf).not.toHaveBeenCalled()
  })

  it('多行内容 → 「路径非法」', async () => {
    const wrapper = await mountInView({ path: '/a.html\n/b.html', sessionId: 's1' })
    expect(metaOf(wrapper)).toBe('panel.htmlPreview.invalidPath')
  })

  it('相对路径 + 基准与 session 语境皆缺 → 「无法解析路径」（不静默猜基准）', async () => {
    const wrapper = await mountInView({ path: 'sub/x.html', sessionId: 's1' }, { sessionCwdOf: () => undefined })
    expect(metaOf(wrapper)).toBe('panel.htmlPreview.unresolvedPath')
  })
})

describe('路径解析矩阵（resourceBaseDir 覆盖优先 / sessionCwdOf 兜底）', () => {
  it('绝对路径 → 直用（不查基准）', async () => {
    const artifactUrlOf = urlOfMock()
    const sessionCwdOf = vi.fn(() => '/cwd')
    await mountInView({ path: '/abs/x.html', sessionId: 's1' }, { artifactUrlOf, sessionCwdOf })
    expect(artifactUrlOf).toHaveBeenCalledWith('s1', '/abs/x.html', 1)
    expect(sessionCwdOf).not.toHaveBeenCalled()
  })

  it('`~` 家目录形态 → 直用（不拼 cwd，与解析入参域对齐）', async () => {
    const artifactUrlOf = urlOfMock()
    const sessionCwdOf = vi.fn(() => '/cwd')
    await mountInView({ path: '~/artifacts/x.html', sessionId: 's1' }, { artifactUrlOf, sessionCwdOf })
    expect(artifactUrlOf).toHaveBeenCalledWith('s1', '~/artifacts/x.html', 1)
    expect(sessionCwdOf).not.toHaveBeenCalled()
  })

  it('相对路径 + resourceBaseDir 与 sessionCwdOf 皆在 → resourceBaseDir 优先', async () => {
    const artifactUrlOf = urlOfMock()
    await mountInView(
      { path: 'sub/x.html', resourceBaseDir: '/base', sessionId: 's1' },
      { artifactUrlOf, sessionCwdOf: () => '/cwd' },
    )
    expect(artifactUrlOf).toHaveBeenCalledWith('s1', '/base/sub/x.html', 1)
  })

  it('相对路径 + 无 resourceBaseDir → sessionCwdOf 兜底', async () => {
    const artifactUrlOf = urlOfMock()
    await mountInView({ path: 'sub/x.html', sessionId: 's1' }, { artifactUrlOf, sessionCwdOf: () => '/cwd' })
    expect(artifactUrlOf).toHaveBeenCalledWith('s1', '/cwd/sub/x.html', 1)
  })
})

describe('显式失败态（E12：URL 解析失败 → 可读原因 + 重试，不静默挂载空 iframe）', () => {
  it('deps.artifactUrlOf 未 provide → unavailable 错误态（无 iframe）', async () => {
    const wrapper = await mountInView({ path: '/ext-sessions/s1/artifacts/x.html', sessionId: 's1' })
    expect(loadError(wrapper).exists()).toBe(true)
    expect(frame(wrapper).exists()).toBe(false)
  })

  it('无 sessionId → no_session 错误态（归属通道不可用，不调解析）', async () => {
    const artifactUrlOf = urlOfMock()
    const wrapper = await mountInView({ path: '/abs/x.html' }, { artifactUrlOf })
    expect(loadError(wrapper).exists()).toBe(true)
    expect(artifactUrlOf).not.toHaveBeenCalled()
  })

  it('解析 reject（reason=out_of_scope 会话外路径）→ 错误态显对应词条 + 重试；重试成功回 iframe', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const artifactUrlOf = vi.fn()
        .mockRejectedValueOnce(Object.assign(new Error('artifactUrlOf failed: out_of_scope'), { reason: 'out_of_scope' }))
        .mockImplementation((_sid: string, _path: string, revision: number) => Promise.resolve(`${MOCK_URL_BASE}?r=${revision}`))
      const wrapper = await mountInView({ path: '/tmp/elsewhere.html', sessionId: 's1' }, { artifactUrlOf })
      const errorLine = loadError(wrapper)
      expect(errorLine.exists()).toBe(true)
      expect(errorLine.text()).toContain('panel.htmlPreview.outOfScope')
      await wrapper.find('[data-testid="html-preview-load-retry"]').trigger('click')
      await flush()
      expect(frame(wrapper).exists()).toBe(true)
      expect(artifactUrlOf).toHaveBeenCalledTimes(2)
    } finally {
      warn.mockRestore()
    }
  })

  it('解析 pending（never-resolving）→ 中性加载态（无 iframe，无墙钟超时，用例不阻塞）', async () => {
    const artifactUrlOf = vi.fn(() => new Promise<string>(() => {}))
    const wrapper = await mountInView({ path: '/ext-sessions/s1/artifacts/x.html', sessionId: 's1' }, { artifactUrlOf })
    expect(loading(wrapper).exists()).toBe(true)
    expect(frame(wrapper).exists()).toBe(false)
  })
})

describe('懒挂载（IntersectionObserver threshold 0.1）', () => {
  it('进视口前 → loading 占位、无 iframe；进视口后 → iframe 挂载', async () => {
    const wrapper = mountInline({ path: '/ext-sessions/s1/artifacts/report.html', sessionId: 's1' }, {
      artifactUrlOf: urlOfMock(),
    })
    await flush()
    // 解析已在途但未进视口 → 不设 src
    expect(frame(wrapper).exists()).toBe(false)
    expect(loading(wrapper).exists()).toBe(true)

    MockIntersectionObserver.instances[0]?.trigger(true)
    await flush()
    expect(frame(wrapper).exists()).toBe(true)
    expect(frame(wrapper).attributes('src')).toBe(`${MOCK_URL_BASE}?r=1`)
  })

  it('挂载后离视口不卸载（observer 首次相交即断开）', async () => {
    const wrapper = await mountInView({ path: '/ext-sessions/s1/artifacts/x.html', sessionId: 's1' }, {
      artifactUrlOf: urlOfMock(),
    })
    const io = MockIntersectionObserver.instances[0]
    expect(io?.disconnect).toHaveBeenCalled()
    MockIntersectionObserver.instances[0]?.trigger(false)
    await flush()
    expect(frame(wrapper).exists()).toBe(true)
  })

  it('组件卸载 → observer disconnect（不残留观测）', () => {
    const wrapper = mountInline({ path: '/ext-sessions/s1/artifacts/x.html', sessionId: 's1' }, {
      artifactUrlOf: urlOfMock(),
    })
    const io = MockIntersectionObserver.instances[0]
    wrapper.unmount()
    expect(io?.disconnect).toHaveBeenCalled()
  })
})

describe('刷新 ?r=n 递增（重走解析；断连失败保留缓存回看 HP2）', () => {
  it('点刷新 → 重走解析 + revision 递增（第二次调用 revision=2，src ?r=2）', async () => {
    const artifactUrlOf = urlOfMock()
    const wrapper = await mountInView({ path: '/ext-sessions/s1/artifacts/report.html', sessionId: 's1' }, { artifactUrlOf })
    expect(frame(wrapper).attributes('src')).toBe(`${MOCK_URL_BASE}?r=1`)
    await refreshBtn(wrapper).trigger('click')
    await flush()
    expect(artifactUrlOf).toHaveBeenCalledTimes(2)
    expect(artifactUrlOf).toHaveBeenLastCalledWith('s1', '/ext-sessions/s1/artifacts/report.html', 2)
    expect(frame(wrapper).attributes('src')).toBe(`${MOCK_URL_BASE}?r=2`)
  })

  it('刷新失败（断连重拉 reject）→ iframe 保留旧 src（缓存回看，不卸载不落错误态）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const artifactUrlOf = vi.fn()
        // Once 队列按注册序消费：第1次（挂载）成功、第2次（刷新）reject、后续回 default
        .mockResolvedValueOnce(`${MOCK_URL_BASE}?r=1`)
        .mockRejectedValueOnce(Object.assign(new Error('readBinary failed: read_failed'), { reason: 'read_failed' }))
        .mockImplementation((_sid: string, _path: string, revision: number) => Promise.resolve(`${MOCK_URL_BASE}?r=${revision}`))
      const wrapper = await mountInView({ path: '/ext-sessions/s1/artifacts/report.html', sessionId: 's1' }, { artifactUrlOf })
      expect(frame(wrapper).exists()).toBe(true)
      await refreshBtn(wrapper).trigger('click')
      await flush()
      // 缓存回看：iframe 仍在且 src 保持旧 revision；错误态不出现
      expect(frame(wrapper).exists()).toBe(true)
      expect(frame(wrapper).attributes('src')).toBe(`${MOCK_URL_BASE}?r=1`)
      expect(loadError(wrapper).exists()).toBe(false)
    } finally {
      warn.mockRestore()
    }
  })
})

describe('展开-收起高度切换（固定高度降级形态：480 ⇄ 720）', () => {
  it('默认 480px；点「展开」→ 720px；再点「收起」→ 480px', async () => {
    const wrapper = await mountInView({ path: '/ext-sessions/s1/artifacts/x.html', sessionId: 's1' }, {
      artifactUrlOf: urlOfMock(),
    })
    expect(frame(wrapper).classes()).toContain('h-[480px]')
    await expandBtn(wrapper).trigger('click')
    expect(frame(wrapper).classes()).toContain('h-[720px]')
    expect(frame(wrapper).classes()).not.toContain('h-[480px]')
    await expandBtn(wrapper).trigger('click')
    expect(frame(wrapper).classes()).toContain('h-[480px]')
  })
})

describe('C4 评审台同产物打开时卸载内联 iframe（overlay 单实例）', () => {
  const OVERLAY_ARTIFACT_ID = 's1/report.html'

  afterEach(() => {
    _resetOverlayForTest()
  })

  it('评审台打开本会话同产物 → 内联 iframe 卸载（占位保留）；关浮层 → 内联恢复', async () => {
    const wrapper = await mountInView({ path: '/ext-sessions/s1/artifacts/report.html', sessionId: 's1' }, {
      artifactUrlOf: urlOfMock(),
    })
    try {
      expect(frame(wrapper).exists()).toBe(true)
      // 同会话 + 同产物路径 → 卸载（双 sandbox iframe 是纯放大；占位保高度防列表跳动）
      openArtifactOverlay({ sessionId: 's1', providerId: 'file', artifactId: OVERLAY_ARTIFACT_ID }, 's1')
      await flush()
      await nextTick()
      expect(frame(wrapper).exists()).toBe(false)
      expect(wrapper.find('[data-testid="html-preview-frame-spacer"]').exists()).toBe(true)
      // 浮层内切走 tab（l1 离开 artifact，评审台不再显示本产物）→ 内联恢复（浮层仍开）
      switchL1('canvas')
      await flush()
      await nextTick()
      expect(wrapper.find('[data-testid="html-preview-frame-spacer"]').exists()).toBe(false)
      expect(frame(wrapper).exists()).toBe(true)
      // 切回 artifact tab → 再次卸载
      switchL1('artifact')
      await flush()
      await nextTick()
      expect(frame(wrapper).exists()).toBe(false)
      // 关浮层 → 恢复（同 src 重挂载，与全屏 Dialog 关闭语义一致）
      closeOverlay()
      await flush()
      await nextTick()
      expect(wrapper.find('[data-testid="html-preview-frame-spacer"]').exists()).toBe(false)
      expect(frame(wrapper).exists()).toBe(true)
    } finally {
      wrapper.unmount()
    }
  })

  it('同会话不同产物 / 会话外路径的浮层不卸载（判定锚 = 同产物路径）', async () => {
    const wrapper = await mountInView({ path: '/ext-sessions/s1/artifacts/report.html', sessionId: 's1' }, {
      artifactUrlOf: urlOfMock(),
    })
    try {
      // 同会话、不同产物 → 内联保持
      openArtifactOverlay({ sessionId: 's1', providerId: 'file', artifactId: 's1/other.html' }, 's1')
      await flush()
      await nextTick()
      expect(frame(wrapper).exists()).toBe(true)
      closeOverlay()
      await flush()
      // 浮层关 → 内联保持（判定只在浮层打开时生效）
      expect(frame(wrapper).exists()).toBe(true)
    } finally {
      wrapper.unmount()
      _resetOverlayForTest()
    }
  })
})

describe('全屏预览（Dialog 内 iframe 与内联同一 artifact src，单实例执行）', () => {
  /** 清掉 attachTo 容器与 Portal 残留（DialogContent 传送到 document.body） */
  function cleanup(wrapper: VueWrapper): void {
    wrapper.unmount()
    document.body.innerHTML = ''
  }

  /** body 级点击（Portal 内容不在 wrapper 树内，不能用 wrapper.find） */
  function clickInBody(testid: string): void {
    const el = document.body.querySelector(`[data-testid="${testid}"]`) as HTMLElement | null
    el?.click()
  }

  it('点全屏 → Dialog 内 iframe 挂载、内联 iframe 卸载；关闭 → 内联恢复', async () => {
    const wrapper = await mountInView({ path: '/ext-sessions/s1/artifacts/report.html', sessionId: 's1' }, {
      artifactUrlOf: urlOfMock(),
    }, { attachTo: true })
    try {
      expect(fullscreenBtn(wrapper).exists()).toBe(true)
      await fullscreenBtn(wrapper).trigger('click')
      await flush()
      await nextTick()

      const dialog = document.body.querySelector('[data-testid="html-preview-fullscreen-dialog"]')
      expect(dialog).not.toBeNull()
      // DialogContent 基类带 max-w-lg（twMerge 里 w 与 max-w 不同组）——必须显式覆盖，
      // 否则「全屏」实际只有 512px 宽
      expect(dialog?.className).toContain('max-w-[95vw]')
      // Dialog 内 iframe：与内联同一 artifact 预览 URL + 同一 sandbox 单权限（opaque origin）
      const dialogFrame = document.body.querySelector('[data-testid="html-preview-fullscreen-frame"]')
      expect(dialogFrame?.getAttribute('src')).toBe(`${MOCK_URL_BASE}?r=1`)
      expect(dialogFrame?.getAttribute('sandbox')).toBe('allow-scripts')
      // 单实例不变量：打开期间内联 iframe 卸载（不双开脚本），但保留同高占位
      expect(frame(wrapper).exists()).toBe(false)
      expect(wrapper.find('[data-testid="html-preview-frame-spacer"]').exists()).toBe(true)

      clickInBody('html-preview-fullscreen-close')
      await flush()
      await nextTick()
      expect(document.body.querySelector('[data-testid="html-preview-fullscreen-frame"]')).toBeNull()
      expect(wrapper.find('[data-testid="html-preview-frame-spacer"]').exists()).toBe(false)
      expect(frame(wrapper).exists()).toBe(true)
    } finally {
      cleanup(wrapper)
    }
  })

  it('全屏 Dialog 内刷新 → revision 递增（?r=2），内联恢复后沿用新 revision', async () => {
    const artifactUrlOf = urlOfMock()
    const wrapper = await mountInView({ path: '/ext-sessions/s1/artifacts/report.html', sessionId: 's1' }, { artifactUrlOf }, { attachTo: true })
    try {
      await fullscreenBtn(wrapper).trigger('click')
      await flush()
      await nextTick()
      clickInBody('html-preview-fullscreen-refresh')
      await flush()
      await nextTick()
      const dialogFrame = document.body.querySelector('[data-testid="html-preview-fullscreen-frame"]')
      expect(dialogFrame?.getAttribute('src')).toBe(`${MOCK_URL_BASE}?r=2`)
      clickInBody('html-preview-fullscreen-close')
      await flush()
      await nextTick()
      expect(frame(wrapper).attributes('src')).toBe(`${MOCK_URL_BASE}?r=2`)
    } finally {
      cleanup(wrapper)
    }
  })

  it('全屏内刷新遇解析失败 → 保持旧 URL（HP2 缓存回看，iframe 不卸载）+ warn 出声', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const artifactUrlOf = vi.fn()
      .mockImplementationOnce((_sid: string, _path: string, revision: number) =>
        Promise.resolve(`${MOCK_URL_BASE}?r=${revision}`))
      .mockRejectedValue(Object.assign(new Error('readBinary failed: not_found'), { reason: 'not_found' }))
    const wrapper = await mountInView({ path: '/ext-sessions/s1/artifacts/report.html', sessionId: 's1' }, { artifactUrlOf }, { attachTo: true })
    try {
      await fullscreenBtn(wrapper).trigger('click')
      await flush()
      await nextTick()
      expect(document.body.querySelector('[data-testid="html-preview-fullscreen-frame"]')).not.toBeNull()

      clickInBody('html-preview-fullscreen-refresh')
      await flush()
      await nextTick()
      // HP2：刷新失败保留已挂载 iframe 与旧 URL（缓存回看），显式 warn（渲染失败可诊断）
      const dialogFrame = document.body.querySelector('[data-testid="html-preview-fullscreen-frame"]')
      expect(dialogFrame?.getAttribute('src')).toBe(`${MOCK_URL_BASE}?r=1`)
      expect(warn).toHaveBeenCalled()

      clickInBody('html-preview-fullscreen-close')
      await flush()
      await nextTick()
      expect(frame(wrapper).attributes('src')).toBe(`${MOCK_URL_BASE}?r=1`)
    } finally {
      cleanup(wrapper)
      warn.mockRestore()
    }
  })
})

describe('源码态（deps.readArtifact 注入 + 宿主 #source 插槽）', () => {
  it('切「源码」→ iframe 卸载 + 源码插槽收到 fence 包裹源码（readArtifact 收到 sessionId）', async () => {
    const readArtifact = vi.fn().mockResolvedValue({ content: '<html><body>hi</body></html>' })
    const wrapper = await mountAndSwitchToSource(readArtifact)
    expect(readArtifact).toHaveBeenCalledWith('s1', '/abs/report.html')
    expect(frame(wrapper).exists()).toBe(false)
    // 源码插槽桩收到 fence 包裹：```html 开栅 + 原文 + 闭栅（shiki html 高亮通道）。
    const stub = wrapper.find('[data-testid="html-preview-source"]')
    expect(stub.exists()).toBe(true)
    expect(stub.attributes('data-content')).toBe('```html\n<html><body>hi</body></html>\n```')
  })

  it('源码含 ``` 行首反引号 → 开栅长度抬升（不被源码提前结束）', async () => {
    const readArtifact = vi.fn().mockResolvedValue({ content: 'intro\n```\ncode fence\n```' })
    const wrapper = await mountAndSwitchToSource(readArtifact)
    const content = wrapper.find('[data-testid="html-preview-source"]').attributes('data-content') ?? ''
    expect(content.startsWith('````html\n')).toBe(true)
    expect(content.endsWith('\n````')).toBe(true)
  })

  it('readArtifact reject → 错误占位 + 重试；重试成功回源码态', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const readArtifact = vi.fn()
        .mockRejectedValueOnce(new Error('readBinary failed: not_found'))
        .mockResolvedValueOnce({ content: '<html>ok</html>' })
      const wrapper = await mountAndSwitchToSource(readArtifact)
      expect(wrapper.find('[data-testid="html-preview-source-error"]').exists()).toBe(true)
      // 纯 Error（无结构化 reason 属性，非契约 reject）→ fallback 固定占位文案（不猜原因）
      expect(wrapper.find('[data-testid="html-preview-source-error"]').text()).toContain('panel.htmlPreview.sourceLoadFailed')
      await wrapper.find('[data-testid="html-preview-source-retry"]').trigger('click')
      await flush()
      expect(wrapper.find('[data-testid="html-preview-source"]').exists()).toBe(true)
      expect(readArtifact).toHaveBeenCalledTimes(2)
    } finally {
      warn.mockRestore()
    }
  })

  it.each([
    ['not_found', 'panel.detail.htmlReasonNotFound'],
    ['is_dir', 'panel.detail.htmlReasonIsDir'],
    ['out_of_scope', 'panel.htmlPreview.outOfScope'],
    ['read_failed', 'panel.htmlPreview.sourceLoadFailed'],
  ] as const)('reject 附结构化 reason=%s → 错误行显对应词条 %s', async (reason, key) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // deps 契约形态：reason 结构化属性附于 reject 的 Error（useChatViewDeps 实装形态）
      const readArtifact = vi.fn()
        .mockRejectedValue(Object.assign(new Error(`readBinary failed: ${reason}`), { reason }))
      const wrapper = await mountAndSwitchToSource(readArtifact)
      const errorLine = wrapper.find('[data-testid="html-preview-source-error"]')
      expect(errorLine.exists()).toBe(true)
      // t() mock 返回 key：断言 key 字面量即断言映射到位（真文案由 locale 双侧承载）
      expect(errorLine.text()).toContain(key)
    } finally {
      warn.mockRestore()
    }
  })

  it('deps.readArtifact 未 provide → 切换整组隐藏（容器只有预览态，mock 壳不碎）', async () => {
    const wrapper = await mountInView({ path: '/ext-sessions/s1/artifacts/x.html', sessionId: 's1' }, {
      artifactUrlOf: urlOfMock(),
    })
    expect(viewToggle(wrapper).exists()).toBe(false)
    expect(frame(wrapper).exists()).toBe(true)
  })

  it('切回「预览」→ iframe 重新挂载（src 保持既有 revision）', async () => {
    const readArtifact = vi.fn().mockResolvedValue({ content: '<html>x</html>' })
    const wrapper = await mountAndSwitchToSource(readArtifact)
    const buttons = viewToggle(wrapper).findAll('button')
    await buttons[0].trigger('click')
    await flush()
    expect(frame(wrapper).exists()).toBe(true)
    expect(frame(wrapper).attributes('src')).toBe(`${MOCK_URL_BASE}?r=1`)
  })
})

// ======================================================================
// ← ToolResultImages.test.ts
// ======================================================================

/**
 * 每用例新建 image 对象。core 的路径记账表是内容 hash 记账 Map（imageKey——键为图片
 * data 的 hash，非对象引用），对象身份不构成用例间隔离：相同内容的图会命中上一用例
 * 的 ready 记账（getCachedImagePath 命中即短路 port 调用）。隔离靠 beforeEach 的
 * _resetImageCacheForTest()（Map.clear() 清空记账表），新建对象只是保持各用例字面自洽。
 */
function pngImg(): { data: string; mimeType: string } {
  return { data: 'aGVsbG8=', mimeType: 'image/png' }
}

function makePort(result: ImageCacheWriteResult, spy?: (sid: string, images: Array<{ data: string; mimeType: string }>) => void): ImageCacheWritePort {
  return (sid, images) => {
    spy?.(sid, images)
    return Promise.resolve(result)
  }
}

beforeEach(() => {
  _resetImageCacheForTest()
})

describe('ToolResultImages', () => {
  it('写盘成功：img 渲染 local-file:// 路径引用（非 base64 data URI）', async () => {
    const port = makePort({ results: [{ status: 'written', path: '/data/cache/images/s1/abc.png', bytes: 5 }], quotaFull: false })
    setImageCacheWritePort(port)
    const wrapper = mount(ToolResultImages, { props: { sessionId: 's1', images: [pngImg()] } })
    await vi.waitFor(() => expect(wrapper.find('[data-testid="tool-image"]').exists()).toBe(true), { interval: 1 })
    const src = wrapper.find('[data-testid="tool-image"]').attributes('src')
    expect(src).toBe('local-file:///' + encodeURIComponent('/data/cache/images/s1/abc.png'))
    expect(src).not.toContain(pngImg().data)
  })

  it('W4a：btw 线 session id（pi 真实 id）直通落盘键（旧 btw: 前缀 extract 分支已删）', async () => {
    const seen: string[] = []
    const port = makePort({ results: [{ status: 'written', path: '/data/cache/images/line-pi-1/abc.png', bytes: 5 }], quotaFull: false }, (sid) => seen.push(sid))
    setImageCacheWritePort(port)
    // 线 id 即 pi 真实 id（无冒号）——normalizeCacheSessionId 直通，落盘目录键 = 线 id 本身
    const wrapper = mount(ToolResultImages, { props: { sessionId: 'line-pi-1', images: [pngImg()] } })
    await vi.waitFor(() => expect(wrapper.find('[data-testid="tool-image"]').exists()).toBe(true), { interval: 1 })
    expect(seen).toEqual(['line-pi-1']) // 落盘键 = 线 session id 原值（无 extract 翻译）
    const src = wrapper.find('[data-testid="tool-image"]').attributes('src')
    expect(src).toBe('local-file:///' + encodeURIComponent('/data/cache/images/line-pi-1/abc.png'))
  })

  it('帽满占位：placeholder 元素 + 设计措辞文案（i18n key 渲染）', async () => {
    const port = makePort({ results: [{ status: 'quota-full' }], quotaFull: true })
    setImageCacheWritePort(port)
    const wrapper = mount(ToolResultImages, { props: { sessionId: 's2', images: [pngImg()] } })
    await vi.waitFor(() => expect(wrapper.find('[data-testid="tool-image-placeholder"]').exists()).toBe(true), { interval: 1 })
    // setup 的 t() 返回 key 本身——key 渲染进 DOM 即组件 t() 渲染链验证；
    // 文案内容（设计原文措辞）由 locales 文件承载（见 zh-CN/panel.ts imagePlaceholder*）
    expect(wrapper.find('[data-testid="tool-image-placeholder"]').text()).toContain('panel.message.imagePlaceholder')
    expect(wrapper.find('[data-testid="tool-image-placeholder"]').attributes('title')).toContain('panel.message.imagePlaceholderDetail')
  })

  it('无 port（headless/mock 宿主）→ fallback badge，不抛错', async () => {
    const wrapper = mount(ToolResultImages, { props: { sessionId: 's3', images: [pngImg()] } })
    // resolveItem 是异步解析（pending 不出元素）——等微任务落地后断言
    await vi.waitFor(() => expect(wrapper.find('[data-testid="tool-image-fallback"]').exists()).toBe(true), { interval: 1 })
  })

  it('hydrate 编排已记账（内容 hash 命中）→ 直接 ready 渲染，零 port 触发', async () => {
    let portCalls = 0
    const port: ImageCacheWritePort = (_sid, images) => {
      portCalls++
      return Promise.resolve({ results: images.map((i) => ({ status: 'written' as const, path: `/cache/${i.data}.png`, bytes: 1 })), quotaFull: false })
    }
    setImageCacheWritePort(port)
    // hydrate 编排（useChat.hydrateHistory 挂点的等价调用）：消息序收集 + 反序落盘记账
    const messages: Message[] = [
      { id: 'a1', role: 'assistant', content: '', status: 'complete', timestamp: 0, toolCalls: [{ id: 't1', toolName: 'shot', input: {}, status: 'completed', startTime: 0, images: [pngImg()] }] },
    ]
    const collected = collectImagesFromMessages(messages)
    await persistImagesNewestFirst('s4', collected)
    expect(portCalls).toBe(1)
    // 组件挂载：同内容命中记账，不再触发 port
    setImageCacheWritePort((_sid, images) => {
      portCalls++
      return Promise.resolve({ results: images.map(() => ({ status: 'written' as const, path: '/x.png', bytes: 1 })), quotaFull: false })
    })
    const wrapper = mount(ToolResultImages, { props: { sessionId: 's4', images: collected } })
    await vi.waitFor(() => expect(wrapper.find('[data-testid="tool-image"]').exists()).toBe(true), { interval: 1 })
    expect(portCalls).toBe(1)
  })

  it('多图：每张独立解析（1 成功 1 帽满占位）', async () => {
    // 组件逐图单张调用（组件挂载兜底路径）——第 1 次调用 written、第 2 次 quota-full
    let calls = 0
    const port: ImageCacheWritePort = (_sid, images) => {
      calls++
      const first = calls === 1
      return Promise.resolve({
        results: images.map(() => (first ? { status: 'written' as const, path: '/ok.png', bytes: 1 } : { status: 'quota-full' as const })),
        quotaFull: !first,
      })
    }
    setImageCacheWritePort(port)
    const wrapper = mount(ToolResultImages, { props: { sessionId: 's5', images: [pngImg(), { data: 'aGVsbG8y', mimeType: 'image/png' }] } })
    await vi.waitFor(() => expect(wrapper.find('[data-testid="tool-image"]').exists()).toBe(true), { interval: 1 })
    await vi.waitFor(() => expect(wrapper.find('[data-testid="tool-image-placeholder"]').exists()).toBe(true), { interval: 1 })
    expect(calls).toBe(2)
  })

  it('sessionId 缺省（null）→ fallback badge 且不发起写盘（无 session 分区键无法落盘）', async () => {
    let calls = 0
    setImageCacheWritePort(() => {
      calls++
      return Promise.resolve({ results: [], quotaFull: false })
    })
    const wrapper = mount(ToolResultImages, { props: { sessionId: null, images: [pngImg()] } })
    await vi.waitFor(() => expect(wrapper.find('[data-testid="tool-image-fallback"]').exists()).toBe(true), { interval: 1 })
    expect(calls).toBe(0)
  })

  it('img 加载失败（@error）→ 降级 badge（文件被清理/损坏的运行期降级）', async () => {
    setImageCacheWritePort(
      makePort({ results: [{ status: 'written', path: '/data/cache/images/s6/gone.png', bytes: 5 }], quotaFull: false }),
    )
    const wrapper = mount(ToolResultImages, { props: { sessionId: 's6', images: [pngImg()] } })
    await vi.waitFor(() => expect(wrapper.find('[data-testid="tool-image"]').exists()).toBe(true), { interval: 1 })
    await wrapper.find('[data-testid="tool-image"]').trigger('error')
    await vi.waitFor(() => expect(wrapper.find('[data-testid="tool-image-fallback"]').exists()).toBe(true), { interval: 1 })
    expect(wrapper.find('[data-testid="tool-image"]').exists()).toBe(false)
  })
})

// ======================================================================
// ← MarkdownRenderer.test.ts
// ======================================================================

// ── rAF 手动队列（异步语义，见文件头注释）──
const rafQueue: FrameRequestCallback[] = []
const originalRAF = globalThis.requestAnimationFrame
const originalCAF = globalThis.cancelAnimationFrame
beforeEach(() => {
  rafQueue.length = 0
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    rafQueue.push(cb)
    return rafQueue.length
  }) as typeof requestAnimationFrame
  globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame
})
afterEach(() => {
  globalThis.requestAnimationFrame = originalRAF
  globalThis.cancelAnimationFrame = originalCAF
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** 触发一帧：执行已排队的 rAF 回调 + 等 doRender 异步链落定 */
async function flushRaf(): Promise<void> {
  const cbs = [...rafQueue]
  rafQueue.length = 0
  for (const cb of cbs) cb(0)
  await nextTick()
  await nextTick()
  await nextTick()
}

/** 构造增量 mock 的段/缓存工厂（协议形状对齐 renderer renderIncremental 输出） */
function seg(type: MarkdownSegment['type'], content: string, segId: number, extra: Partial<MarkdownSegment> = {}): MarkdownSegment {
  return { type, content, segId, ...extra }
}
function emptyCache(nextSegId: number): IncrementalMarkdownCache {
  return { boundary: 0, prefixText: '', prefixSegments: [], nextSegId }
}
type IncResult = IncrementalMarkdownResult & { cache: IncrementalMarkdownCache }
function incResult(prefix: MarkdownSegment[], tail: MarkdownSegment[], cache: IncrementalMarkdownCache): IncResult {
  return { prefixSegments: prefix, tailSegments: tail, stableBoundary: 0, mode: 'incremental', cache }
}

/**
 * finalize 感知 mock 骨架（各 fence 语言分流用例共用）：记录每帧 finalize 标志（`record`），
 * 段产出策略由 `segmentFor` 给定（finalize / 非 finalize 两分支）。
 */
function makeFinalizeAwareMock(
  record: (source: string, finalize: boolean) => void,
  segmentFor: (source: string, finalize: boolean) => IncResult,
) {
  return vi.fn(
    async (source: string, _cache: IncrementalMarkdownCache | null, _sid?: string, opts?: { finalizeOpenFence?: boolean }): Promise<IncResult> => {
      const finalize = opts?.finalizeOpenFence === true
      record(source, finalize)
      return segmentFor(source, finalize)
    },
  )
}

/** 流式占位用例挂载骨架：mountMd（streaming）→ flushRaf，返回 wrapper。 */
async function mountStreamingFence(
  content: string,
  renderMarkdownIncremental: ChatViewDeps['renderMarkdownIncremental'],
) {
  const wrapper = mountMd(
    { content, streaming: true },
    { renderMarkdownIncremental },
  )
  await flushRaf()
  return wrapper
}

function mountMd(props: Record<string, unknown>, depsOverrides: Partial<ChatViewDeps> = {}) {
  return mount(MarkdownRenderer, {
    props: props as never,
    global: {
      provide: mockChatProvide(depsOverrides),
      stubs: {
        MermaidRenderer: true,
        // props 声明使 findComponent().props('open'/'candidates') 可断言（③路歧义浮层联动）
        AmbiguousFilePopover: {
          name: 'AmbiguousFilePopover',
          props: ['open', 'basename', 'candidates', 'anchorEl'],
          emits: ['update:open', 'select'],
          render: () => null,
        },
      },
    },
  })
}

/** finalize 感知 mock：记录每次调用的 finalize 标志；finalize=true 出完整代码块，否则出占位段 */
function finalizeAwareMock() {
  const calls: { source: string; finalize: boolean }[] = []
  const renderMarkdownIncremental = makeFinalizeAwareMock(
    (source, finalize) => calls.push({ source, finalize }),
    (source, finalize) =>
      finalize
        ? incResult([], [seg('text', '<div class="md-codeblock">code</div>', 0)], emptyCache(1))
        : incResult([], [seg('streaming-fence', 'code', 0, { lang: 'ts' })], emptyCache(1)),
  )
  return { calls, renderMarkdownIncremental }
}

describe('W23 ①: 增量更新只重渲染尾段（前缀段 DOM 引用跨帧稳定）', () => {
  it('前缀段 DOM 节点引用恒等，尾段节点重建', async () => {
    const segA = seg('text', '<p>para one</p>', 0)
    let call = 0
    const renderMarkdownIncremental = vi.fn(async (): Promise<IncrementalMarkdownResult & { cache: IncrementalMarkdownCache }> => {
      call += 1
      if (call === 1) return incResult([], [segA, seg('text', '<p>tail v1</p>', 1)], emptyCache(2))
      // 第二帧：segA 晋升为前缀（引用恒等），尾段重建
      return incResult([segA], [seg('text', '<p>tail v2</p>', 2)], emptyCache(3))
    })
    const wrapper = mountMd(
      { content: 'para one\n\ntail v1', streaming: true },
      { renderMarkdownIncremental },
    )
    await flushRaf()
    const divsBefore = wrapper.findAll('.md-render > div')
    expect(divsBefore).toHaveLength(2)
    const prefixEl = divsBefore[0].element

    await wrapper.setProps({ content: 'para one\n\ntail v2' } as never)
    await flushRaf()
    const divsAfter = wrapper.findAll('.md-render > div')
    expect(divsAfter).toHaveLength(2)
    // 前缀段 DOM 引用恒等（v-for :key=segId 命中，子树不触碰）
    expect(divsAfter[0].element).toBe(prefixEl)
    expect(divsAfter[0].html()).toContain('para one')
    // 尾段内容更新
    expect(divsAfter[1].html()).toContain('tail v2')
    expect(renderMarkdownIncremental).toHaveBeenCalledTimes(2)
  })
})

describe('W23 ②: streaming-fence 占位渲染（R-20：语言名 + loader 行，不加载重库）', () => {
  it('代码 fence 占位：语言名可见，无 shiki 产物（占位段不渲染代码块）', async () => {
    const renderMarkdownIncremental = vi.fn(async () =>
      incResult(
        [seg('text', '<p>intro</p>', 0)],
        [seg('streaming-fence', 'const a = 1', 1, { lang: 'ts', mermaid: false })],
        emptyCache(2),
      ),
    )
    const wrapper = mountMd(
      { content: 'intro\n\n```ts\nconst a = 1', streaming: true },
      { renderMarkdownIncremental },
    )
    await flushRaf()

    const placeholder = wrapper.find('[data-testid="md-streaming-fence"]')
    expect(placeholder.exists()).toBe(true)
    expect(placeholder.find('[data-testid="md-streaming-fence-lang"]').text()).toBe('ts')
    // 占位期无代码块产物（shiki/mermaid 都不跑）
    expect(wrapper.find('.md-codeblock').exists()).toBe(false)
    expect(wrapper.find('pre.shiki').exists()).toBe(false)
  })

  it('mermaid fence 占位：语言名可见，不加载 mermaid（无 MermaidRenderer 挂载）', async () => {
    const renderMermaid = vi.fn().mockResolvedValue({ svg: '<svg/>' })
    const renderMarkdownIncremental = vi.fn(async () =>
      incResult(
        [],
        [seg('streaming-fence', 'graph LR\nA-->B', 0, { lang: 'mermaid', mermaid: true })],
        emptyCache(1),
      ),
    )
    const wrapper = mountMd(
      { content: '```mermaid\ngraph LR\nA-->B', streaming: true },
      { renderMarkdownIncremental, renderMermaid },
    )
    await flushRaf()

    const placeholder = wrapper.find('[data-testid="md-streaming-fence"]')
    expect(placeholder.exists()).toBe(true)
    expect(placeholder.find('[data-testid="md-streaming-fence-lang"]').text()).toBe('mermaid')
    // finalize 前不加载 mermaid（无组件挂载、无渲染调用）
    expect(wrapper.findComponent({ name: 'MermaidRenderer' }).exists()).toBe(false)
    expect(renderMermaid).not.toHaveBeenCalled()
  })
})

describe('W23 ③: finalize 事件契约（只由 complete 触发；流中停顿不 finalize）', () => {
  it('流中长时间停顿 → 不触发 finalize（无静默定时器，占位保持）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { calls, renderMarkdownIncremental } = finalizeAwareMock()
    const wrapper = mountMd(
      { content: '```ts\ncode', streaming: true },
      { renderMarkdownIncremental },
    )
    await flushRaf()
    expect(wrapper.find('[data-testid="md-streaming-fence"]').exists()).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0].finalize).toBe(false)

    // 停顿远超任何观测窗：无定时器存在 → 无第二次渲染、finalize 恒 false、占位保持
    await vi.advanceTimersByTimeAsync(1000)
    await nextTick()
    expect(calls).toHaveLength(1)
    expect(calls[0].finalize).toBe(false)
    expect(wrapper.find('[data-testid="md-streaming-fence"]').exists()).toBe(true)
  })

  it('streaming true→false（消息 complete）→ 立即 finalize（finalizeOpenFence:true）', async () => {
    const { calls, renderMarkdownIncremental } = finalizeAwareMock()
    const wrapper = mountMd(
      { content: '```ts\ncode', streaming: true },
      { renderMarkdownIncremental },
    )
    await flushRaf()
    expect(calls[0].finalize).toBe(false)

    await wrapper.setProps({ streaming: false } as never)
    await flushRaf()
    expect(calls.length).toBeGreaterThanOrEqual(2)
    expect(calls[calls.length - 1].finalize).toBe(true)
    expect(wrapper.find('.md-codeblock').exists()).toBe(true)
  })
})

describe('W23 review Fix-2: 占位段固定哨兵 key（spinner 动画不因重建重启）', () => {
  it('连续两帧占位渲染 → 占位 DOM 节点引用恒等（segId 每帧递增也复用节点）', async () => {
    // 协议层行为：streaming-fence 占位段 segId 每帧 nextSegId++ 重分配
    let nextId = 0
    const renderMarkdownIncremental = vi.fn(async () => {
      nextId += 1
      return incResult([], [seg('streaming-fence', 'code', nextId, { lang: 'ts' })], emptyCache(nextId + 1))
    })
    const wrapper = mountMd(
      { content: '```ts\ncode v1', streaming: true },
      { renderMarkdownIncremental },
    )
    await flushRaf()
    const el1 = wrapper.find('[data-testid="md-streaming-fence"]').element

    await wrapper.setProps({ content: '```ts\ncode v2' } as never)
    await flushRaf()
    expect(renderMarkdownIncremental).toHaveBeenCalledTimes(2)
    const el2 = wrapper.find('[data-testid="md-streaming-fence"]').element
    // 固定哨兵 key 'sf' → v-for 复用同一 DOM 节点（CSS 动画不中断）；segId key 会重建
    expect(el2).toBe(el1)
  })
})

describe('W23 review Fix-3/4: latest-wins 串行 + 卸载清理', () => {
  /** deferred 版增量 mock：首帧挂起（in-flight），后续帧立即返回 */
  function deferredMock() {
    const sources: string[] = []
    let resolveFirst: ((r: IncrementalMarkdownResult & { cache: IncrementalMarkdownCache }) => void) | null = null
    const renderMarkdownIncremental = vi.fn(
      async (source: string): Promise<IncrementalMarkdownResult & { cache: IncrementalMarkdownCache }> => {
        sources.push(source)
        if (sources.length === 1) {
          return new Promise<IncrementalMarkdownResult & { cache: IncrementalMarkdownCache }>((res) => {
            resolveFirst = res
          })
        }
        return incResult([], [seg('text', `<p>${source}</p>`, sources.length - 1)], emptyCache(sources.length))
      },
    )
    return {
      sources,
      /** 首帧挂起 promise 的 resolver（getter 惰性取值：mock 首次调用后才可用，不能解构） */
      get resolveFirst(): ((r: IncrementalMarkdownResult & { cache: IncrementalMarkdownCache }) => void) | null {
        return resolveFirst
      },
      renderMarkdownIncremental,
    }
  }

  it('latest-wins：in-flight 期间新请求合并，完成后只跑最新一条', async () => {
    const mock = deferredMock()
    const wrapper = mountMd({ content: 'v1', streaming: true }, { renderMarkdownIncremental: mock.renderMarkdownIncremental })
    await flushRaf()
    // in-flight 期间连续两次变更 → 合并为最新（v2 被 v3 覆盖）
    await wrapper.setProps({ content: 'v2' } as never)
    await flushRaf()
    await wrapper.setProps({ content: 'v3' } as never)
    await flushRaf()
    expect(mock.renderMarkdownIncremental).toHaveBeenCalledTimes(1)

    // 首帧落定 → 只消费最新 queued，v2 丢弃
    mock.resolveFirst?.(incResult([], [seg('text', '<p>v1</p>', 0)], emptyCache(1)))
    await flushRaf()
    await flushRaf()
    expect(mock.sources).toEqual(['v1', 'v3'])
    expect(wrapper.text()).toContain('v3')
    expect(wrapper.text()).not.toContain('v2')
  })

  it('卸载后挂起的 rAF 不再渲染（disposed 短路入口）', async () => {
    const renderMarkdownIncremental = vi.fn(async () => incResult([], [], emptyCache(0)))
    const wrapper = mountMd({ content: 'hello', streaming: true }, { renderMarkdownIncremental })
    // immediate watch 已排队 rAF，未 flush 即卸载；测试 harness 的 cancelAnimationFrame 是 no-op，
    // 队列里回调仍会被 flushRaf 执行——disposed 短路必须拦下渲染
    wrapper.unmount()
    await flushRaf()
    expect(renderMarkdownIncremental).not.toHaveBeenCalled()
  })

  it('卸载后 in-flight 落定不消费 queued、不再渲染', async () => {
    const mock = deferredMock()
    const wrapper = mountMd({ content: 'v1', streaming: true }, { renderMarkdownIncremental: mock.renderMarkdownIncremental })
    await flushRaf()
    await wrapper.setProps({ content: 'v2' } as never)
    await flushRaf() // v2 进 queued
    wrapper.unmount()

    mock.resolveFirst?.(incResult([], [seg('text', '<p>v1</p>', 0)], emptyCache(1)))
    await flushRaf()
    await flushRaf()
    // queued 被丢弃（disposed 短路 finally 分支），v2 永不渲染
    expect(mock.sources).toEqual(['v1'])
  })
})

describe('W23: 增量渲染失败降级（等价旧版兜底 + 缓存作废）', () => {
  it('renderMarkdownIncremental reject → 转义纯文本可见，缓存句柄作废后下次重建', async () => {
    let call = 0
    const renderMarkdownIncremental = vi.fn(
      async (_source: string, cache: IncrementalMarkdownCache | null): Promise<IncrementalMarkdownResult & { cache: IncrementalMarkdownCache }> => {
        call += 1
        if (call === 1) throw new Error('shiki load failed')
        // 第二次调用断言收到 null 缓存（第一次失败后作废）
        expect(cache).toBeNull()
        return incResult([], [seg('text', '<p>recovered</p>', 0)], emptyCache(1))
      },
    )
    const wrapper = mountMd(
      { content: '<script>alert(1)</script>', streaming: true },
      { renderMarkdownIncremental },
    )
    await flushRaf()
    // 降级：原文可见且转义（无真 <script> 节点）
    expect(wrapper.text()).toContain('<script>alert(1)</script>')
    expect(wrapper.find('script').exists()).toBe(false)

    await wrapper.setProps({ content: 'second message' } as never)
    await flushRaf()
    expect(renderMarkdownIncremental).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('recovered')
  })

  it('空内容：segments 清空且缓存作废（新消息从头渲染）', async () => {
    const renderMarkdownIncremental = vi.fn(
      async (source: string, cache: IncrementalMarkdownCache | null): Promise<IncrementalMarkdownResult & { cache: IncrementalMarkdownCache }> => {
        if (!source.trim()) return { prefixSegments: [], tailSegments: [], stableBoundary: 0, mode: 'incremental', cache: cache ?? emptyCache(0) }
        return incResult([], [seg('text', `<p>${source}</p>`, 0)], emptyCache(1))
      },
    )
    const wrapper = mountMd({ content: 'hello', streaming: true }, { renderMarkdownIncremental })
    await flushRaf()
    expect(wrapper.findAll('.md-render > div')).toHaveLength(1)

    await wrapper.setProps({ content: '' } as never)
    await flushRaf()
    expect(wrapper.findAll('.md-render > *')).toHaveLength(0)
    // 空内容路径作废缓存：下次渲染收到 null
    await wrapper.setProps({ content: 'next' } as never)
    await flushRaf()
    const lastCall = renderMarkdownIncremental.mock.calls[renderMarkdownIncremental.mock.calls.length - 1]
    expect(lastCall?.[1]).toBeNull()
  })
})

// ── 结构化路由真实管线骨架（④⑤/②③路迁移用）──
// [迁移] 旧断言对象是 v-html 段上的 DOM 委托（closest 路由已随文档树 VNode 改造退役）；
// 点击路由的新承载 = markdown 源 → 真实 renderIncremental（shiki stub）→ 段携带 doc
// 文档树 → renderLink 结构化 onClick（onFileClick/onLinkClick）。渲染仍走 MarkdownRenderer，
// 断言用户可见行为（锚 defaultPrevented）与 deps 调用；无 doc 的旧段产物只剩复制按钮委托。
const realPipelineCodeToHtml = vi.fn((code: string) => `<pre class="shiki"><code>${code}</code></pre>`)

/** 干净 markdown 模块（renderMarkdown 内部缓存 markdown-it 实例；shiki stub 避开真实语法加载） */
async function freshRealPipelineModule(): Promise<typeof import('../markdown-incremental')> {
  vi.resetModules()
  vi.doMock('shiki/core', () => ({
    createHighlighterCore: () =>
      Promise.resolve({
        codeToHtml: realPipelineCodeToHtml,
        getLoadedLanguages: () => ['typescript', 'javascript', 'vue'],
      }),
  }))
  return import('../markdown-incremental')
}

interface RealPipelineMountOpts {
  content: string
  props?: Record<string, unknown>
  deps?: Partial<ChatViewDeps>
  /** 渲染链 env（白名单/基准目录）：文档树链接识别的数据源 */
  env?: { filePaths?: Set<string>; localFiles?: Set<string> }
}

/** 真实管线挂载：renderMarkdownIncremental 桥接真实 renderIncremental（与生产同构），
 *  flush 渲染与文件存在性解析异步链后收集冒泡 click 事件供 defaultPrevented 断言 */
async function mountRealMd({ content, props = {}, deps = {}, env = {} }: RealPipelineMountOpts) {
  const m = await freshRealPipelineModule()
  const renderMarkdownIncremental: ChatViewDeps['renderMarkdownIncremental'] = async (source, cache, _sid, opts) => {
    const c = cache ?? m.createIncrementalRenderCache()
    const result = await m.renderIncremental(source, c, env, opts)
    return { ...result, cache: c }
  }
  const wrapper = mountMd({ content, ...props }, { renderMarkdownIncremental, ...deps })
  // 渲染链经手动 rAF 队列驱动；异步链（渲染 Promise → segments → driveFileResolution →
  // 存在性解析 → fileRefVersion 重渲染）跨多个宏任务：重复 drain + 宏任务边界落地，
  // 不依赖固定 tick 数（fixture 契约是「flush 后 DOM 终态就绪」）
  for (let i = 0; i < 4; i++) {
    const cbs = rafQueue.splice(0)
    for (const cb of cbs) cb(0)
    await new Promise((r) => setTimeout(r, 0))
    await nextTick()
  }
  const clicks: Event[] = []
  wrapper.element.addEventListener('click', (e: Event) => clicks.push(e))
  return { wrapper, clicks }
}

// ── ④路相对链接分流（设计 markdown-html-sanitize-render D4，U3）──
// 相对链接分流的结构化承载：显式链接 [doc](rel) → 文档树 LinkNode（file target）→
// renderLink preventDefault + onFileClick → 宿主 resolve 后 openDrawer('detail')。
// [迁移] 统一路由语义：文件引用点击同时通知 deps.onFileClick（旧④路「只走 openDrawer」
// 的分叉已并入 handleStructuredFileClick 单入口）。
describe('D4 ④路: 相对链接分流（preventDefault + resolve + openDrawer detail）', () => {
  /** 旧 v-html 骨架保留给非文件 scheme 矩阵（那些形态在结构化路由下同为不拦截，
   *  且顺带钉住回退分支无锚路由的语义）；相对链接分流用上方 mountRealMd 真实管线。 */
  async function mountWithAnchor(href: string, props: Record<string, unknown> = {}, depsOverrides: Partial<ChatViewDeps> = {}) {
    const renderMarkdown = vi.fn().mockResolvedValue([
      { type: 'text', content: `<p><a href="${href}">doc link</a></p>` },
    ])
    const renderMarkdownIncremental = vi.fn(
      async (source: string, cache: IncrementalMarkdownCache | null): Promise<IncrementalMarkdownResult & { cache: IncrementalMarkdownCache }> => {
        const tailSegments = (await renderMarkdown(source)) as MarkdownSegment[]
        return { prefixSegments: [], tailSegments, stableBoundary: 0, mode: 'incremental', cache: cache ?? emptyCache(0) }
      },
    )
    const wrapper = mountMd({ content: 'x', ...props }, { renderMarkdown, renderMarkdownIncremental, ...depsOverrides })
    await flushRaf()
    const clicks: Event[] = []
    wrapper.element.addEventListener('click', (e: Event) => clicks.push(e))
    await wrapper.find('a').trigger('click')
    return { wrapper, clicks }
  }

  it('相对 href + resourceBaseDir → preventDefault + openDrawer("detail", resolve 后的绝对路径)', async () => {
    const openDrawer = vi.fn()
    const onFileClick = vi.fn()
    const { wrapper, clicks } = await mountRealMd({
      content: '[doc](docs/x.md)',
      props: { resourceBaseDir: '/home/proj' },
      deps: { openDrawer, onFileClick },
    })
    await wrapper.find('a').trigger('click')
    expect(clicks[0]?.defaultPrevented).toBe(true)
    expect(openDrawer).toHaveBeenCalledTimes(1)
    expect(openDrawer).toHaveBeenCalledWith('detail', { filePath: '/home/proj/docs/x.md' })
    // 统一路由：文件引用点击同时通知 deps.onFileClick（原样相对形态，resolve 归宿主）
    expect(onFileClick).toHaveBeenCalledWith('docs/x.md')
  })

  it('相对 href 嵌套段（../ 穿越按 POSIX resolve）→ openDrawer 解析到出 base 后路径', async () => {
    const openDrawer = vi.fn()
    const onFileClick = vi.fn()
    const { wrapper, clicks } = await mountRealMd({
      content: '[doc](../sibling.md)',
      props: { resourceBaseDir: '/home/proj/sub' },
      deps: { openDrawer, onFileClick },
    })
    await wrapper.find('a').trigger('click')
    expect(clicks[0]?.defaultPrevented).toBe(true)
    expect(openDrawer).toHaveBeenCalledWith('detail', { filePath: '/home/proj/sibling.md' })
    expect(onFileClick).toHaveBeenCalledWith('../sibling.md')
  })

  it('# 锚点不拦截（默认冒泡走外链闸）', async () => {
    const openDrawer = vi.fn()
    const { clicks } = await mountWithAnchor('#section', { resourceBaseDir: '/home/proj' }, { openDrawer })
    expect(clicks[0]?.defaultPrevented).toBe(false)
    expect(openDrawer).not.toHaveBeenCalled()
  })

  it('// 协议相对不拦截（远程，走外链闸）', async () => {
    const openDrawer = vi.fn()
    const { clicks } = await mountWithAnchor('//cdn.example.com/a', { resourceBaseDir: '/home/proj' }, { openDrawer })
    expect(clicks[0]?.defaultPrevented).toBe(false)
    expect(openDrawer).not.toHaveBeenCalled()
  })

  it('https: scheme 不拦截', async () => {
    const openDrawer = vi.fn()
    const { clicks } = await mountWithAnchor('https://example.com/x', { resourceBaseDir: '/home/proj' }, { openDrawer })
    expect(clicks[0]?.defaultPrevented).toBe(false)
    expect(openDrawer).not.toHaveBeenCalled()
  })

  it('data: / mailto: scheme 不拦截（SCHEME_RE 全族）', async () => {
    const openDrawer = vi.fn()
    const { clicks } = await mountWithAnchor('mailto:a@b.c', { resourceBaseDir: '/home/proj' }, { openDrawer })
    expect(clicks[0]?.defaultPrevented).toBe(false)
    expect(openDrawer).not.toHaveBeenCalled()
  })

  it('基准目录缺失（props 与 sessionCwdOf 皆缺）→ preventDefault + 无动作（死链无害，优于窗口导航走）', async () => {
    const openDrawer = vi.fn()
    const onFileClick = vi.fn()
    const openBrowser = vi.fn()
    const { wrapper, clicks } = await mountRealMd({
      content: '[doc](docs/x.md)',
      deps: { openDrawer, onFileClick, openBrowser },
    })
    await wrapper.find('a').trigger('click')
    expect(clicks[0]?.defaultPrevented).toBe(true)
    expect(openDrawer).not.toHaveBeenCalled()
    expect(onFileClick).not.toHaveBeenCalled()
    expect(openBrowser).not.toHaveBeenCalled()
  })

  it('props 缺省 → deps.sessionCwdOf fallback 按 session cwd resolve（D4 双通道：对话流/命令文档零模板传 props 的消费方）', async () => {
    const openDrawer = vi.fn()
    const sessionCwdOf = vi.fn((sid: string) => (sid === 's1' ? '/home/proj' : undefined))
    const { wrapper, clicks } = await mountRealMd({
      content: '[doc](docs/x.md)',
      props: { sessionId: 's1' },
      deps: { openDrawer, sessionCwdOf },
    })
    await wrapper.find('a').trigger('click')
    expect(clicks[0]?.defaultPrevented).toBe(true)
    expect(sessionCwdOf).toHaveBeenCalledWith('s1')
    expect(openDrawer).toHaveBeenCalledWith('detail', { filePath: '/home/proj/docs/x.md' })
  })

  it('props 覆盖优先：props 有值时不咨询 deps.sessionCwdOf（drawer 文件目录语义不被 session cwd 抢占）', async () => {
    const openDrawer = vi.fn()
    const sessionCwdOf = vi.fn(() => '/home/session-cwd')
    const { wrapper, clicks } = await mountRealMd({
      content: '[doc](docs/x.md)',
      props: { sessionId: 's1', resourceBaseDir: '/home/proj' },
      deps: { openDrawer, sessionCwdOf },
    })
    await wrapper.find('a').trigger('click')
    expect(clicks[0]?.defaultPrevented).toBe(true)
    expect(sessionCwdOf).not.toHaveBeenCalled()
    expect(openDrawer).toHaveBeenCalledWith('detail', { filePath: '/home/proj/docs/x.md' })
  })

  it('sessionCwdOf 返回 undefined（未知 sid）→ preventDefault + 无动作（fallback 缺省同样死链无害）', async () => {
    const openDrawer = vi.fn()
    const sessionCwdOf = vi.fn(() => undefined)
    const { wrapper, clicks } = await mountRealMd({
      content: '[doc](docs/x.md)',
      props: { sessionId: 'ghost' },
      deps: { openDrawer, sessionCwdOf },
    })
    await wrapper.find('a').trigger('click')
    expect(clicks[0]?.defaultPrevented).toBe(true)
    expect(openDrawer).not.toHaveBeenCalled()
  })
})

// ── ⑤路浮层浏览器分流（display-containers §7.4 URL 注入链，u-w2-browser-mount）──
// 结构化承载：显式链接 classifyLinkTarget → external target（overlayBrowser 按 host 白名单
// 判定）→ renderLink onClick → 宿主 handleLinkClick preventDefault + openBrowser(url, sid)；
// 其余链接维持系统浏览器（默认冒泡 → setWindowOpenHandler，§11-3 判定规则）。
describe('⑤路: 浮层浏览器分流（localhost 链接 → openBrowser，其余维持系统浏览器）', () => {
  it('localhost 链接 + 发起会话 → preventDefault + openBrowser(url, sessionId)（URL 注入链，用户可见：浮层开浏览器页）', async () => {
    const openBrowser = vi.fn()
    const { wrapper, clicks } = await mountRealMd({
      content: '[dev](http://localhost:1420/)',
      props: { sessionId: 's1' },
      deps: { openBrowser },
    })
    await wrapper.find('a').trigger('click')
    expect(clicks[0]?.defaultPrevented).toBe(true)
    expect(openBrowser).toHaveBeenCalledTimes(1)
    expect(openBrowser).toHaveBeenCalledWith('http://localhost:1420/', 's1')
  })

  it('127.0.0.1 链接同进浮层（白名单双主机，§11-3）', async () => {
    const openBrowser = vi.fn()
    const { wrapper, clicks } = await mountRealMd({
      content: '[dev](http://127.0.0.1:5173/dev)',
      props: { sessionId: 's1' },
      deps: { openBrowser },
    })
    await wrapper.find('a').trigger('click')
    expect(clicks[0]?.defaultPrevented).toBe(true)
    expect(openBrowser).toHaveBeenCalledWith('http://127.0.0.1:5173/dev', 's1')
  })

  it('相对链接仍走 ④路 openDrawer，不误入浮层（④⑤路分流共存回归锚）', async () => {
    const openBrowser = vi.fn()
    const openDrawer = vi.fn()
    const { wrapper, clicks } = await mountRealMd({
      content: '[doc](docs/x.md)',
      props: { sessionId: 's1', resourceBaseDir: '/home/proj' },
      deps: { openBrowser, openDrawer },
    })
    await wrapper.find('a').trigger('click')
    expect(clicks[0]?.defaultPrevented).toBe(true)
    expect(openBrowser).not.toHaveBeenCalled()
    expect(openDrawer).toHaveBeenCalledWith('detail', { filePath: '/home/proj/docs/x.md' })
  })

  it('非 localhost http(s) 链接不进浮层（维持系统浏览器：不 preventDefault、不调 openBrowser）', async () => {
    const openBrowser = vi.fn()
    const onFileClick = vi.fn()
    const { wrapper, clicks } = await mountRealMd({
      content: '[docs](https://example.com/docs)',
      props: { sessionId: 's1' },
      deps: { openBrowser, onFileClick },
    })
    const a = wrapper.find('a')
    expect(a.attributes('href')).toBe('https://example.com/docs')
    await a.trigger('click')
    expect(clicks[0]?.defaultPrevented).toBe(false)
    expect(openBrowser).not.toHaveBeenCalled()
    expect(onFileClick).not.toHaveBeenCalled()
  })

  it('localhost 链接但无发起会话（sessionId 缺省宿主）→ 回落系统浏览器（不进浮层）', async () => {
    const openBrowser = vi.fn()
    const { wrapper, clicks } = await mountRealMd({
      content: '[dev](http://localhost:1420/)',
      deps: { openBrowser },
    })
    await wrapper.find('a').trigger('click')
    expect(clicks[0]?.defaultPrevented).toBe(false)
    expect(openBrowser).not.toHaveBeenCalled()
  })
})

// ── ①②③路点击路由（①复制按钮 v-html 委托 / ②文件路径结构化 / ③歧义浮层）──
// [迁移] ②③路的旧 DOM 委托（.md-filepath data-path / .md-ambiguous closest）已随文档树
// VNode 改造退役：文件路径点击走结构化 LinkNode 路由（无 data-path base64 解码），歧义
// 走 FileReferenceService 存在性状态（peek ambiguous）而非专用锚类名；①复制按钮在
// v-html 回退分支仍由根 onClick 委托（VNode 路径 renderCodeBlock 自带 onClick）。
describe('①②③路: 点击路由（copy 委托 / filepath 结构化 / ambiguous 浮层）', () => {
  /** 挂载渲染任意 html text 段并收集冒泡 click 事件（供 defaultPrevented 断言）。
   *  renderMarkdownIncremental 必填（D6 收敛后无全量回退路径）：桥接 renderMarkdown 输出为
   *  单帧增量返回，使 depsOverrides 里 renderMarkdown 喂的内容真实进渲染树。 */
  async function mountWithHtml(html: string, props: Record<string, unknown> = {}, depsOverrides: Partial<ChatViewDeps> = {}) {
    const renderMarkdown = vi.fn().mockResolvedValue([{ type: 'text', content: html }])
    const renderMarkdownIncremental = vi.fn(
      async (source: string, cache: IncrementalMarkdownCache | null): Promise<IncrementalMarkdownResult & { cache: IncrementalMarkdownCache }> => {
        const tailSegments = (await renderMarkdown(source)) as MarkdownSegment[]
        return { prefixSegments: [], tailSegments, stableBoundary: 0, mode: 'incremental', cache: cache ?? emptyCache(0) }
      },
    )
    const wrapper = mountMd({ content: 'x', ...props }, { renderMarkdown, renderMarkdownIncremental, ...depsOverrides })
    await flushRaf()
    const clicks: Event[] = []
    wrapper.element.addEventListener('click', (e: Event) => clicks.push(e))
    return { wrapper, clicks }
  }

  /** stub navigator.clipboard（测试环境无真实剪贴板） */
  function stubClipboard() {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    return writeText
  }

  it('① 复制按钮 data-code 合法 → preventDefault + 剪贴板写入 + is-copied 反馈态', async () => {
    const writeText = stubClipboard()
    const { wrapper, clicks } = await mountWithHtml('<button class="md-codeblock__copy" data-code="Y29kZQ==">copy</button>')
    await wrapper.find('button.md-codeblock__copy').trigger('click')
    expect(clicks[0]?.defaultPrevented).toBe(true)
    expect(writeText).toHaveBeenCalledWith('code')
    expect(wrapper.find('button.md-codeblock__copy').classes()).toContain('is-copied')
  })

  it('① base64 解码失败 → 不写剪贴板但反馈态保留（反馈态是唯一出口）', async () => {
    const writeText = stubClipboard()
    const { wrapper, clicks } = await mountWithHtml('<button class="md-codeblock__copy" data-code="!!illegal!!">copy</button>')
    await wrapper.find('button.md-codeblock__copy').trigger('click')
    expect(clicks[0]?.defaultPrevented).toBe(true)
    expect(writeText).not.toHaveBeenCalled()
    expect(wrapper.find('button.md-codeblock__copy').classes()).toContain('is-copied')
  })

  it('② 白名单裸路径 → md-filepath 点击 → onFileClick + openDrawer("detail")（结构化路由，无 data-path 解码）', async () => {
    const onFileClick = vi.fn()
    const openDrawer = vi.fn()
    const loadFileCandidates = vi.fn().mockResolvedValue([{ path: 'docs/readme.md', name: 'readme.md', type: 'file' }])
    const { wrapper, clicks } = await mountRealMd({
      content: '见 docs/readme.md 文档',
      props: { sessionId: 's1', resourceBaseDir: '/repo' },
      deps: { onFileClick, openDrawer, loadFileCandidates },
      env: { filePaths: new Set(['docs/readme.md']) },
    })
    const a = wrapper.find('a.md-filepath')
    expect(a.attributes('data-path')).toBeUndefined()
    await a.trigger('click')
    expect(clicks[0]?.defaultPrevented).toBe(true)
    expect(onFileClick).toHaveBeenCalledWith('docs/readme.md')
    expect(openDrawer).toHaveBeenCalledWith('detail', { filePath: '/repo/docs/readme.md' })
  })

  it('② 行内代码内白名单路径同样点击打开（渲染与点击均不依赖 data-path base64）', async () => {
    const onFileClick = vi.fn()
    const openDrawer = vi.fn()
    const loadFileCandidates = vi.fn().mockResolvedValue([{ path: 'src/a.ts', name: 'a.ts', type: 'file' }])
    const { wrapper } = await mountRealMd({
      content: '入口在 `src/a.ts`',
      props: { sessionId: 's1', resourceBaseDir: '/repo' },
      deps: { onFileClick, openDrawer, loadFileCandidates },
      env: { filePaths: new Set(['src/a.ts']) },
    })
    await wrapper.find('code a.md-filepath').trigger('click')
    expect(onFileClick).toHaveBeenCalledWith('src/a.ts')
    expect(openDrawer).toHaveBeenCalledWith('detail', { filePath: '/repo/src/a.ts' })
  })

  it('③ 歧义 basename → preventDefault + 浮层 open + 经 deps 加载候选并按 basename 过滤', async () => {
    const loadFileCandidates = vi.fn().mockResolvedValue([
      { path: 'a/foo.ts', name: 'foo.ts', type: 'file' },
      { path: 'b/foo.ts', name: 'foo.ts', type: 'file' },
      { path: 'c/bar.ts', name: 'bar.ts', type: 'file' },
    ])
    const { wrapper, clicks } = await mountRealMd({
      content: '打开 foo.ts 看实现',
      props: { sessionId: 's1', resourceBaseDir: '/repo' },
      deps: { loadFileCandidates },
      env: { localFiles: new Set(['foo.ts']) },
    })
    await wrapper.find('a.md-filepath').trigger('click')
    expect(clicks[0]?.defaultPrevented).toBe(true)
    await nextTick()
    await nextTick()
    expect(loadFileCandidates).toHaveBeenCalledWith('s1', 'foo.ts')
    const popover = wrapper.findComponent({ name: 'AmbiguousFilePopover' })
    expect(popover.props('open')).toBe(true)
    expect(popover.props('basename')).toBe('foo.ts')
    expect(popover.props('candidates')).toHaveLength(2)
  })

  it('③ 浮层 select → onFileClick + openDrawer("detail") + 浮层关闭', async () => {
    const onFileClick = vi.fn()
    const openDrawer = vi.fn()
    const loadFileCandidates = vi.fn().mockResolvedValue([{ path: 'a/foo.ts', name: 'foo.ts', type: 'file' }])
    const { wrapper } = await mountWithHtml('<a class="md-ambiguous">foo.ts</a>', { sessionId: 's1' }, { onFileClick, openDrawer, loadFileCandidates })
    await wrapper.find('a.md-ambiguous').trigger('click')
    await nextTick()
    const popover = wrapper.findComponent({ name: 'AmbiguousFilePopover' })
    popover.vm.$emit('select', 'a/foo.ts')
    await nextTick()
    expect(onFileClick).toHaveBeenCalledWith('a/foo.ts')
    expect(openDrawer).toHaveBeenCalledWith('detail', { filePath: 'a/foo.ts' })
    expect(wrapper.findComponent({ name: 'AmbiguousFilePopover' }).props('open')).toBe(false)
  })
})

describe('chat-html-support §6.3 D3: html-preview 段 finalize 事件契约（流中停顿不提前 finalize）', () => {
  /** html-preview 感知 mock：finalize 或 fence 已收尾（content 尾行为闭行）→ html-preview 段；
   *  否则 streaming-fence 占位（lang=html-preview）。记录每帧 finalize 标志。 */
  function htmlPreviewMock() {
    const calls: boolean[] = []
    const isClosed = (s: string): boolean => s.trimEnd().endsWith('```')
    const renderMarkdownIncremental = makeFinalizeAwareMock(
      (_source, finalize) => calls.push(finalize),
      (source, finalize) => {
        if (finalize || isClosed(source)) {
          return incResult([], [seg('html-preview', '/abs/report.html', 0)], emptyCache(1))
        }
        return incResult([], [seg('streaming-fence', '/abs/report.html', 0, { lang: 'html-preview' })], emptyCache(1))
      },
    )
    return { calls, renderMarkdownIncremental }
  }

  it('流中停顿不提前 finalize，fence 收尾标记到达后一次成型', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { calls, renderMarkdownIncremental } = htmlPreviewMock()
    const wrapper = await mountStreamingFence('```html-preview\n/abs/report.html', renderMarkdownIncremental)
    // 首帧：占位（lang=html-preview）、无卡片
    expect(calls).toEqual([false])
    expect(wrapper.find('[data-testid="md-streaming-fence"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="html-preview-inline"]').exists()).toBe(false)

    // 停顿任意时长：无第二次渲染、占位保持（半截路径不产假降级卡片）
    await vi.advanceTimersByTimeAsync(1000)
    await nextTick()
    expect(calls).toEqual([false])
    expect(wrapper.find('[data-testid="md-streaming-fence"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="html-preview-inline"]').exists()).toBe(false)

    // fence 收尾标记到达 → 一次成型成卡片
    await wrapper.setProps({ content: '```html-preview\n/abs/report.html\n```' } as never)
    await flushRaf()
    expect(wrapper.find('[data-testid="md-streaming-fence"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="html-preview-inline"]').exists()).toBe(true)
  })

  it('mermaid fence 同契约：流中停顿不 finalize（占位保持），complete 后 finalize', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const calls: boolean[] = []
    const renderMarkdownIncremental = makeFinalizeAwareMock(
      (_source, finalize) => calls.push(finalize),
      (_source, finalize) =>
        finalize
          ? incResult([], [seg('mermaid', 'graph LR', 0)], emptyCache(1))
          : incResult([], [seg('streaming-fence', 'graph LR', 0, { lang: 'mermaid' })], emptyCache(1)),
    )
    const wrapper = await mountStreamingFence('```mermaid\ngraph LR', renderMarkdownIncremental)
    expect(calls).toEqual([false])
    expect(wrapper.find('[data-testid="md-streaming-fence"]').exists()).toBe(true)

    // 停顿任意时长：不 finalize（静默提前渲染已随审计候选 3 契约化删除）
    await vi.advanceTimersByTimeAsync(250)
    await nextTick()
    expect(calls).toEqual([false])
    expect(wrapper.find('[data-testid="md-streaming-fence"]').exists()).toBe(true)

    // 消息 complete → finalize 转完整 mermaid 段
    await wrapper.setProps({ streaming: false } as never)
    await flushRaf()
    expect(calls[calls.length - 1]).toBe(true)
    expect(wrapper.find('[data-testid="md-streaming-fence"]').exists()).toBe(false)
  })
})

// ── remote-host-parity E15/F-08-1: 远程图片异步 hydrate（segments 落 DOM 后扫 img 补 src）──
// F-08-1 占位（data-remote-src，远程未缓存不产 src）与旧形态直拼（local-file:///）两条
// 待拉通道，经 deps.resolveImageSrc 拉取就地补 src；失败置 data-remote-failed 显式占位
// （无 src 不可见 = 静默丢图）；缓存命中短路（lookup 命中即 hook 已产出正确 URL）。
describe('remote-host-parity E15/F-08-1: 远程图片异步 hydrate（渲染后扫 img 补 src）', () => {
  // happy-dom + test-utils 默认挂载在脱离文档的根上（isConnected 恒 false）——hydrate 的
  // 断连守卫（!img.isConnected → 跳过补写）会拦截全部属性写入；attachTo 真实连接树才能
  // 驱动补写链。unmount 统一收尾（防 body 残留跨用例污染）。
  const mounted: VueWrapper[] = []
  afterEach(() => {
    for (const w of mounted.splice(0)) w.unmount()
  })

  /** hydrate 用例挂载骨架：单帧增量 mock 产出含 img 的 text 段 + sessionId 注入，
   *  flushRaf 驱动渲染链后 drain hydrate 异步链（nextTick → resolve await → 属性写回）。 */
  async function mountWithImg(
    imgHtml: string,
    resolve: (sid: string, path: string) => Promise<string | undefined> = async () => undefined,
    lookupImageSrc?: ChatViewDeps['lookupImageSrc'],
  ): Promise<{ wrapper: VueWrapper; resolveImageSrc: ReturnType<typeof vi.fn> }> {
    const renderMarkdownIncremental = vi.fn(
      async (_source: string, cache: IncrementalMarkdownCache | null): Promise<IncResult & { cache: IncrementalMarkdownCache }> =>
        incResult([], [seg('text', `<p>frame</p>${imgHtml}`, 0)], cache ?? emptyCache(1)),
    )
    const resolveImageSrc = vi.fn(resolve)
    const wrapper = mount(MarkdownRenderer, {
      props: { content: 'img-frame', sessionId: 's1' } as never,
      attachTo: document.body,
      global: {
        provide: mockChatProvide({
          renderMarkdownIncremental,
          resolveImageSrc: resolveImageSrc as unknown as ChatViewDeps['resolveImageSrc'],
          ...(lookupImageSrc ? { lookupImageSrc } : {}),
        }),
        stubs: {
          MermaidRenderer: true,
          AmbiguousFilePopover: { name: 'AmbiguousFilePopover', render: () => null },
        },
      },
    })
    mounted.push(wrapper)
    await flushRaf()
    await flush()
    await nextTick()
    return { wrapper, resolveImageSrc }
  }

  it('F-08-1 占位补 src 成功：resolve URL 到达 → img 就地补 src，占位标记摘除', async () => {
    const path = '/remote-host/repo/docs/a.png'
    const { wrapper, resolveImageSrc } = await mountWithImg(
      `<img alt="a.png" data-remote-src="${encodeURIComponent(path)}">`,
      async () => 'local-file:///cache/abc.png',
    )
    const img = wrapper.find('img')
    expect(img.exists()).toBe(true)
    expect(img.attributes('src')).toBe('local-file:///cache/abc.png')
    expect(img.attributes('data-remote-src')).toBeUndefined()
    expect(img.attributes('data-remote-failed')).toBeUndefined()
    expect(resolveImageSrc).toHaveBeenCalledWith('s1', path)
  })

  it('拉取失败 → data-remote-failed 显式占位（不静默消失），占位标记摘除', async () => {
    const { wrapper, resolveImageSrc } = await mountWithImg(
      `<img alt="lost.png" data-remote-src="${encodeURIComponent('/remote-host/repo/lost.png')}">`,
    )
    expect(resolveImageSrc).toHaveBeenCalledTimes(1)
    const img = wrapper.find('img')
    expect(img.exists()).toBe(true)
    expect(img.attributes('src')).toBeUndefined()
    expect(img.attributes('data-remote-failed')).toBe('1')
    expect(img.attributes('data-remote-src')).toBeUndefined()
  })

  it('缓存命中短路：lookupImageSrc 命中 → 不发起 resolve（hook 已产出正确 URL 的既定前提）', async () => {
    const lookupImageSrc = vi.fn(() => 'local-file:///cache/hit.png')
    const { wrapper, resolveImageSrc } = await mountWithImg(
      `<img alt="hit.png" data-remote-src="${encodeURIComponent('/remote-host/repo/hit.png')}">`,
      async () => undefined,
      lookupImageSrc,
    )
    expect(lookupImageSrc).toHaveBeenCalledWith('s1', '/remote-host/repo/hit.png')
    expect(resolveImageSrc).not.toHaveBeenCalled()
    const img = wrapper.find('img')
    expect(img.exists()).toBe(true)
  })

  it('旧形态直拼解码：local-file:/// src 解出绝对路径交 resolve，补写解析 URL', async () => {
    const { wrapper, resolveImageSrc } = await mountWithImg(
      `<img alt="b.png" src="local-file:///${encodeURIComponent('/remote-host/repo/docs/b.png')}">`,
      async () => 'local-file:///cache/repulled.png',
    )
    expect(resolveImageSrc).toHaveBeenCalledWith('s1', '/remote-host/repo/docs/b.png')
    const img = wrapper.find('img')
    expect(img.exists()).toBe(true)
    expect(img.attributes('src')).toBe('local-file:///cache/repulled.png')
  })

  it('非管线形态跳过：https src / 非法 %-序列（两条通道）均不发起 resolve（属性原样保留）', async () => {
    const { wrapper, resolveImageSrc } = await mountWithImg(
      `<img alt="x.png" src="https://cdn.example.com/x.png">`
        + `<img alt="y.png" data-remote-src="%ZZ">`
        + `<img alt="z.png" src="local-file:///%ZZ">`,
    )
    expect(resolveImageSrc).not.toHaveBeenCalled()
    const imgs = wrapper.findAll('img')
    expect(imgs).toHaveLength(3)
    expect(imgs[0].attributes('src')).toBe('https://cdn.example.com/x.png')
    expect(imgs[1].attributes('data-remote-src')).toBe('%ZZ')
    expect(imgs[2].attributes('src')).toBe('local-file:///%ZZ')
  })
})
