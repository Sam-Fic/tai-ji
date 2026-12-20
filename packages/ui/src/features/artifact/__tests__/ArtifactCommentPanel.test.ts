// @vitest-environment happy-dom
/**
 * ArtifactCommentPanel 挂载测试（U-01 / C-02 / U-09 / U-02 修复回归）。
 *
 * - U-01：badgeKey 走 i18n 词表键（panel.artifact.badge.<key>），动作按钮走
 *   panel.artifact.action.<id>——不再渲染 adapter 中文字面量 / 裸动作 id
 * - C-02：ThreadView.deliveryReason 非空时徽标旁渲染（muted 小字），空不渲染
 * - U-09：comment.execute 错误回执条（code + recover），null 不渲染
 * - U-02：可定位线程卡点击 emit locate（携带 element 锚 selector）；不可定位
 *   （孤儿 / lost / 非 element 锚）不 emit、光标默认
 * - 孤儿分组 UI 形态保持（CM9 断言面）
 *
 * mock 策略：vitest.setup 已 mock vue-i18n（t 返回 key + named 值追加），断言
 * i18n 键而非文案；零真 store / 零 transport，纯 props 驱动。
 */
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import type { AnchorSelection, CommentThread, ThreadView } from '@zhushanwen/extension-protocol'
import ArtifactCommentPanel from '../ArtifactCommentPanel.vue'

const SID = 'sid-panel-test'

/** 与组件 defineProps 对齐的显式 props 类型（组件未导出 props 类型，测试本地镜像） */
type PanelProps = {
  threads: Array<CommentThread & { orphan: boolean | 'unknown' }>
  views: Record<string, ThreadView>
  commentError: { code: string; recover: string } | null
  executeError: { code: string; recover: string; at: number; seq: number } | null
  draftSelection: AnchorSelection | null
  draftBody: string
  anchorBadges: Record<string, string>
  canLocateIds: string[]
}

function makeThread(threadId: string, overrides: Partial<CommentThread & { orphan: boolean | 'unknown' }> = {}): CommentThread & { orphan: boolean | 'unknown' } {
  return {
    sessionId: SID,
    providerId: 'file',
    artifactId: `${SID}/index.html`,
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
    orphan: false,
    ...overrides,
  }
}

function makeView(overrides: Partial<ThreadView> = {}): ThreadView {
  return { badgeKey: 'pending_send', pendingResponse: false, turnEndedAfterDelivery: false, actions: [], ...overrides }
}

function mountPanel(overrides: Partial<PanelProps> = {}): ReturnType<typeof mount> {
  const props: PanelProps = {
    threads: [makeThread('th-1')],
    views: { 'th-1': makeView() } as Record<string, ThreadView>,
    commentError: null,
    executeError: null,
    draftSelection: null,
    draftBody: '',
    anchorBadges: {},
    canLocateIds: ['th-1'],
    ...overrides,
  }
  return mount(ArtifactCommentPanel, { props })
}

describe('U-01 徽标 / 动作 i18n 化', () => {
  it('徽标渲染 panel.artifact.badge.<badgeKey>（不再渲染中文字面量）', () => {
    const wrapper = mountPanel({ views: { 'th-1': makeView({ badgeKey: 'delivering' }) } })
    const badge = wrapper.find('[data-testid="artifact-thread-badge-th-1"]')
    expect(badge.exists()).toBe(true)
    expect(badge.text()).toBe('panel.artifact.badge.delivering')
  })

  it('动作按钮渲染 panel.artifact.action.<id>（不再渲染裸 id）', () => {
    const wrapper = mountPanel({
      views: { 'th-1': makeView({ badgeKey: 'awaiting_response', actions: [{ id: 'resend' }, { id: 'resolve' }] }) },
    })
    expect(wrapper.find('[data-testid="artifact-thread-action-resend-th-1"]').text()).toBe('panel.artifact.action.resend')
    expect(wrapper.find('[data-testid="artifact-thread-action-resolve-th-1"]').text()).toBe('panel.artifact.action.resolve')
  })
})

describe('C-02 deliveryReason 渲染', () => {
  it('非空时徽标旁渲染（i18n 键 + 原因值）', () => {
    const wrapper = mountPanel({
      views: { 'th-1': makeView({ badgeKey: 'delivery_rejected', deliveryReason: 'send_unconfirmed' }) },
    })
    const reason = wrapper.find('[data-testid="artifact-thread-reason-th-1"]')
    expect(reason.exists()).toBe(true)
    expect(reason.text()).toContain('panel.artifact.deliveryReason')
    expect(reason.text()).toContain('send_unconfirmed')
  })

  it('无 reason 不渲染', () => {
    const wrapper = mountPanel()
    expect(wrapper.find('[data-testid="artifact-thread-reason-th-1"]').exists()).toBe(false)
  })
})

describe('U-09 execute 错误条', () => {
  it('executeError 非空渲染 code + recover；null 不渲染', () => {
    const withError = mountPanel({
      executeError: { code: 'deliver_in_progress', recover: '等待回执后重试', at: 1, seq: 1 },
    })
    const bar = withError.find('[data-testid="artifact-execute-error"]')
    expect(bar.exists()).toBe(true)
    expect(bar.text()).toContain('deliver_in_progress')
    expect(bar.text()).toContain('等待回执后重试')

    const withoutError = mountPanel()
    expect(withoutError.find('[data-testid="artifact-execute-error"]').exists()).toBe(false)
  })
})

describe('U-02 点击定位', () => {
  it('可定位线程卡点击 emit locate（单 payload：thread + element 锚 selector）+ cursor-pointer', async () => {
    const wrapper = mountPanel({ canLocateIds: ['th-1'] })
    const card = wrapper.find('[data-testid="artifact-thread-th-1"]')
    expect(card.classes()).toContain('cursor-pointer')
    await card.trigger('click')
    expect(wrapper.emitted('locate')).toHaveLength(1)
    const payload = wrapper.emitted('locate')![0]![0] as { thread: CommentThread; selector: string }
    expect(payload.thread.threadId).toBe('th-1')
    expect(payload.selector).toBe('#sel')
  })

  it('不可定位线程（孤儿）不 emit、光标默认；lost 线程（不在 canLocateIds）同口径', async () => {
    const wrapper = mountPanel({
      threads: [makeThread('th-orph', { orphan: true }), makeThread('th-lost', { threadId: 'th-lost' })],
      canLocateIds: [],
    })
    expect(wrapper.find('[data-testid="artifact-thread-th-orph"]').classes()).not.toContain('cursor-pointer')
    await wrapper.find('[data-testid="artifact-thread-th-orph"]').trigger('click')
    await wrapper.find('[data-testid="artifact-thread-th-lost"]').trigger('click')
    expect(wrapper.emitted('locate')).toBeUndefined()
  })

  it('locate 专用 testid 存在（artifact-thread-locate-<threadId>）', () => {
    const wrapper = mountPanel()
    expect(wrapper.find('[data-testid="artifact-thread-locate-th-1"]').exists()).toBe(true)
  })
})

describe('孤儿分组 UI 形态保持（CM9 断言面）', () => {
  it('orphan / unknown 线程进各自分组头，正常线程不进', () => {
    const wrapper = mountPanel({
      threads: [
        makeThread('th-n'),
        makeThread('th-o', { orphan: true }),
        makeThread('th-u', { orphan: 'unknown' }),
      ],
      canLocateIds: [],
    })
    expect(wrapper.find('[data-testid="artifact-thread-group-orphan"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="artifact-thread-group-unknown"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="artifact-thread-th-n"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="artifact-thread-th-o"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="artifact-thread-th-u"]').exists()).toBe(true)
  })
})
