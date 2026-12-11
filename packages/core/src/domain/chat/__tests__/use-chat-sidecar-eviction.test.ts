/**
 * [prune RV2-12] segments sidecar 淘汰回执消费：writeSegments 回执 evicted > 0 时渲染端
 * 上浮可见诊断（toast.warning 每会话首次 + 结构化 warn 留痕）；evicted 缺省 / 0 / 回执缺失
 * 均零噪音。锁定 useChat 的回执消费行（PRUNE5-RV2-12 消费面）与核心 API 回执透传类型。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { effectScope } from 'vue'
import { createChatStore } from '../store'
import { createUseChat, resetChatModuleStateForTest, type UseChatDeps } from '../useChat'
import type { Segment } from '@taiji/shared'
import type { ServerMessage } from '@taiji/shared'

const SID = 'pi-eviction-sid'

function richSegments(): Segment[] {
  return [
    { type: 'text', text: '看这张图' },
    { type: 'image', id: 'img-1', path: '/tmp/attachments/x.png', fileName: 'x.png', displayName: 'x.png' },
  ]
}

function makeFixture(writeSegments: UseChatDeps['writeSegments']) {
  const scope = effectScope(true)
  const chatStore = scope.run(() => createChatStore())!
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const toast = { error: vi.fn(), warning: vi.fn(), info: vi.fn() }
  const deps: UseChatDeps = {
    chatApi: {
      submitDelivery: vi.fn().mockResolvedValue({ clientUuid: 'u-x', state: 'delivering', lane: 'direct' }),
      send: vi.fn(),
      subagentAction: vi.fn(),
      abort: vi.fn(),
      compactBackground: vi.fn(),
      bash: vi.fn(),
      abortBash: vi.fn(),
      subscribeBody: vi.fn(),
      getHistory: vi.fn(),
      streamSubscribe: vi.fn(() => () => {}),
      revokeMessage: vi.fn(),
      cancelDelivery: vi.fn(),
    } as unknown as UseChatDeps['chatApi'],
    writeSegments,
    getChatStore: () => chatStore,
    getSessionStore: () => ({ applySnapshot: vi.fn(), revive: vi.fn() }),
    getLiveStateStore: () => ({ applyLiveState: vi.fn(), liveStateOf: () => undefined, removeLiveState: vi.fn() }),
    toast,
    t: (key: string, params?: Record<string, unknown>) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`),
  }
  return { useChat: createUseChat(deps), toast, warnSpy, dispose: () => { warnSpy.mockRestore(); scope.stop() } }
}

/** writeSegments 是 fire-and-forget：让回执链的微任务排空后再断言。 */
const flushMicrotasks = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('segments sidecar 淘汰回执消费（RV2-12）', () => {
  beforeEach(() => {
    resetChatModuleStateForTest()
  })

  it('回执 evicted > 0：toast.warning 弹一次（每会话去重），结构化 warn 每次留痕', async () => {
    const writeSegments = vi.fn().mockResolvedValue({ evicted: 2, reason: 'sidecar-cap-drop-oldest' })
    const f = makeFixture(writeSegments)
    try {
      await f.useChat.send(SID, richSegments())
      await flushMicrotasks()
      expect(writeSegments).toHaveBeenCalledTimes(1)
      expect(f.toast.warning).toHaveBeenCalledTimes(1)
      expect(String(f.toast.warning.mock.calls[0]?.[0])).toContain('composable.segmentsSidecarEvicted')
      expect(f.warnSpy.mock.calls.some((call) => String(call[0]).includes('sidecar evicted oldest entries'))).toBe(true)
      // 同会话第二次淘汰：toast 不重复（每会话一次），warn 照常
      await f.useChat.send(SID, richSegments())
      await flushMicrotasks()
      expect(f.toast.warning).toHaveBeenCalledTimes(1)
      expect(f.warnSpy.mock.calls.filter((call) => String(call[0]).includes('sidecar evicted oldest entries')).length).toBe(2)
    } finally {
      f.dispose()
    }
  })

  it('回执无淘汰（evicted 缺省 / 0 / 回执 undefined）：零 toast、零淘汰 warn', async () => {
    for (const receipt of [{}, { evicted: 0, reason: 'sidecar-cap-drop-oldest' }, undefined]) {
      const writeSegments = vi.fn().mockResolvedValue(receipt)
      const f = makeFixture(writeSegments)
      try {
        await f.useChat.send(SID, richSegments())
        await flushMicrotasks()
        expect(f.toast.warning).not.toHaveBeenCalled()
        expect(f.warnSpy.mock.calls.some((call) => String(call[0]).includes('sidecar evicted oldest entries'))).toBe(false)
      } finally {
        f.dispose()
      }
    }
  })
})
