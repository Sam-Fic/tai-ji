// @vitest-environment happy-dom
/**
 * ArtifactPane 点击定位挂载测试（U-02 / T-02 消费侧回归）。
 *
 * - F49 点击定位：线程卡点击 → 渲染器 expose 的 highlight(selector) 被调
 *   （Media / Markdown 渲染器无桥不 expose → `?.` 结构性 no-op，不另设用例）
 * - T-02：孤儿差集由 Pane 消费侧派生（deriveOrphanFlaggedThreads）——runtime 返回的
 *   线程不带 orphan；孤儿线程必然伴随产物缺失（tombstone 形态），评论面板槽保留且
 *   孤儿线程不进 canLocateIds（光标默认、点击零 highlight）
 *
 * mock 策略：registry 注册 fake 渲染器（expose highlight spy）；分区经 core
 * writableArtifactPartition 直接置数（零真 RPC——transport send 未接线，refresh 失败
 * 被刷新函数自捕获为 listError，不影响断言面）。
 */
import { describe, it, expect, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { mount } from '@vue/test-utils'
import type { ArtifactKey, ArtifactRef, CommentThread } from '@zhushanwen/extension-protocol'
import { registerArtifactRenderer } from '../registry'
import { writableArtifactPartition } from '@taiji/core/domain/artifact'
import ArtifactPane from '../ArtifactPane.vue'

const SID = 'sid-pane-locate-test'
const KEY: ArtifactKey = { sessionId: SID, providerId: 'file', artifactId: `${SID}/index.html` }

const highlightSpy = vi.fn()
const FakeRenderer = defineComponent({
  name: 'FakeRenderer',
  setup(_, { expose }) {
    expose({ highlight: (...args: unknown[]) => highlightSpy(...args) })
    return () => h('div', { 'data-testid': 'fake-renderer' })
  },
})

registerArtifactRenderer({ kind: 'html-locate-fixture', anchorKinds: ['element'], component: FakeRenderer })

function makeThread(threadId: string, overrides: Partial<CommentThread> = {}): CommentThread {
  return {
    ...KEY,
    threadId,
    anchor: { kind: 'element', selector: '#sel' },
    baseRevision: 'r1',
    body: '正文',
    author: 'user',
    state: 'open',
    replies: [],
    deliveries: [],
    activeDeliveryId: null,
    createdAt: 1,
    ...overrides,
  }
}

function seedPartition(opts: { withArtifact: boolean }): void {
  const p = writableArtifactPartition(SID)!
  // fixture kind 注册在 registry 的独立键上（不在 ARTIFACT_KINDS 封闭词表内，测试专属）
  p.artifacts = opts.withArtifact
    ? ([{ ...KEY, kind: 'html-locate-fixture', revision: 'r1' }] as unknown as ArtifactRef[])
    : []
  p.listLoaded = true
  p.threads = [makeThread('th-hit')]
  p.views = { 'th-hit': { badgeKey: 'pending_send', pendingResponse: false, turnEndedAfterDelivery: false, actions: [] } }
}

describe('ArtifactPane 点击定位（F49）', () => {
  it('存在锚点的线程卡点击 → highlight(selector) 被调', async () => {
    highlightSpy.mockClear()
    seedPartition({ withArtifact: true })
    const wrapper = mount(ArtifactPane, { props: { artifactKey: KEY, sessionId: SID } })
    // fake 渲染器已按 kind 命中挂载
    expect(wrapper.find('[data-testid="fake-renderer"]').exists()).toBe(true)

    await wrapper.find('[data-testid="artifact-thread-locate-th-hit"]').trigger('click')
    expect(highlightSpy).toHaveBeenCalledTimes(1)
    expect(highlightSpy).toHaveBeenCalledWith('#sel')
  })

  it('产物缺失（tombstone）：消费侧差派生把线程判孤儿——评论面板槽保留 + 孤儿分组可见 + 点击零 highlight', async () => {
    highlightSpy.mockClear()
    seedPartition({ withArtifact: false })
    const wrapper = mount(ArtifactPane, { props: { artifactKey: KEY, sessionId: SID } })
    // tombstone 形态：渲染器槽不可用，评论面板槽保留（CM9 断言面）
    expect(wrapper.find('[data-testid="artifact-unavailable"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="artifact-comment-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="artifact-thread-group-orphan"]').exists()).toBe(true)
    // 孤儿线程光标默认；点击零 highlight（渲染器未挂载 + 不可定位双保险）
    const card = wrapper.find('[data-testid="artifact-thread-th-hit"]')
    expect(card.classes()).not.toContain('cursor-pointer')
    await card.trigger('click')
    expect(highlightSpy).not.toHaveBeenCalled()
  })
})
