// @vitest-environment happy-dom
/**
 * MediaArtifactRenderer 挂载测试（C5 最小回归）。
 *
 * C5（artifact 基建性能优化第二批）：大图渲染约束——img 带 max-h-screen + object-contain
 * （限高后等比缩放，防超大布局高度）+ decoding="async"（解码不阻塞主线程）；widthStyle
 * 的 target 宽度逻辑不变（desktop = 100%）。纯模板属性面，无逻辑分支。
 *
 * mock 策略：mediaUrl 端口注入 mock URL（零 IPC）；vitest.setup 已 mock vue-i18n。
 */
import { describe, it, expect, afterEach } from 'vitest'
import { mount } from '@vue/test-utils'
import type { ArtifactRef } from '@zhushanwen/extension-protocol'
import MediaArtifactRenderer from '../MediaArtifactRenderer.vue'
import { setArtifactRendererMediaUrlPort } from '../ports'

const SID = 'sid-media-test'

function makeArtifact(overrides: Partial<ArtifactRef> = {}): ArtifactRef {
  return {
    sessionId: SID,
    providerId: 'file',
    artifactId: `${SID}/chart.png`,
    kind: 'image',
    revision: 'd1-r1',
    ...overrides,
  }
}

function mountRenderer(artifact: ArtifactRef): ReturnType<typeof mount> {
  return mount(MediaArtifactRenderer, { props: { artifact } })
}

afterEach(() => {
  setArtifactRendererMediaUrlPort(null)
})

describe('MediaArtifactRenderer C5 渲染约束', () => {
  it('img 带 max-h-screen + object-contain + decoding=async；URL 含 revision cache-buster', async () => {
    setArtifactRendererMediaUrlPort(async () => ({ ok: true, url: 'local-file:///cache/chart.png' }))
    const wrapper = mountRenderer(makeArtifact())
    // 等异步 reload 链（port resolve → state ready）
    for (let i = 0; i < 10 && wrapper.find('[data-testid="artifact-media-img"]').exists() === false; i++) {
      await new Promise((r) => setTimeout(r, 0))
    }
    const img = wrapper.find('[data-testid="artifact-media-img"]')
    expect(img.exists()).toBe(true)
    expect(img.classes()).toContain('max-h-screen')
    expect(img.classes()).toContain('object-contain')
    expect(img.classes()).toContain('max-w-full')
    expect(img.attributes('decoding')).toBe('async')
    expect(img.attributes('src')).toBe('local-file:///cache/chart.png?r=d1-r1')
  })

  it('desktop target（width=null）宽度逻辑不变：容器 100% 宽，img 仍受高度约束', async () => {
    setArtifactRendererMediaUrlPort(async () => ({ ok: true, url: 'local-file:///cache/chart.png' }))
    const wrapper = mountRenderer(makeArtifact({ target: 'desktop' }))
    for (let i = 0; i < 10 && wrapper.find('[data-testid="artifact-media-img"]').exists() === false; i++) {
      await new Promise((r) => setTimeout(r, 0))
    }
    const container = wrapper.find('[data-testid="artifact-media-scroll"] > div')
    expect(container.attributes('style')).toContain('width: 100%')
    const img = wrapper.find('[data-testid="artifact-media-img"]')
    expect(img.classes()).toContain('max-h-screen')
  })
})
