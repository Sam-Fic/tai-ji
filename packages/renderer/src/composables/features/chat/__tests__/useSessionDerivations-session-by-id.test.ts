// @vitest-environment node

/**
 * useSessionDerivations O(1) sessionById 查找测试（frontend-incremental C3 / E9）。
 *
 * 锁定行为：
 * - session store 的 sessionById（core E9：groups 派生 id→SessionSummary 只读索引）经 pinia
 *   薄壳透传可达（`.get(id)` O(1) 形态存在）
 * - derivedStatus 的 metaStatus 解析改走 sessionById 后行为不变：缺席 id 兜底 done、
 *   error/stopped 元数据正确映射终态（未 hydrate 会话无消息历史，meta 兜底是唯一信号）
 *
 * mock 边界：chat/extension-ui/backgroundWork 三依赖用最小替身（本文件只锁 session 维度
 * 的查找链路；终态判定谓词本体归 core derive-status 测试）。
 *
 * 运行：cd packages/renderer && npx vitest run src/composables/features/chat/__tests__/useSessionDerivations-session-by-id.test.ts
 */
import { describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('@/stores/chat', () => ({
  useChatStore: () => ({
    getMessages: () => [],
    isGenerating: () => false,
    isCompacting: () => false,
    isActive: () => false,
    // occupancy 派生视图读口（E3 输入收集；替身恒 idle 缺省档）
    sessionPhase: () => ({ turn: 'idle', compacting: false, bash: false }),
  }),
}))
vi.mock('@/stores/extension-ui', () => ({
  useExtensionUIStore: () => ({ hasPendingBlockingOverlay: () => false }),
}))
vi.mock('@/composables/features/chat/useBackgroundWork', () => ({
  useBackgroundWork: () => ({ hasBackgroundWork: () => false }),
}))

import { useSessionStore } from '@/stores/session'
import { useSessionDerivations } from '@/composables/features/chat/useSessionDerivations'
import type { SessionGroup } from '@taiji/shared'

function summary(id: string, status: 'error' | 'stopped' | 'done') {
  return { id, label: id, cwd: '/w', status, lastActiveAt: 1 }
}

function groupsOf(...sessions: ReturnType<typeof summary>[]): SessionGroup[] {
  return [{ cwd: '/w', sessions }]
}

describe('[C3] derivedStatus 经 sessionById O(1) 索引', () => {
  it('session store 透传 sessionById（.get(id) 形态存在且命中）', () => {
    setActivePinia(createPinia())
    const session = useSessionStore()
    session.applySnapshot({ groups: groupsOf(summary('s-err', 'error')) })

    const hit = session.sessionById.get('s-err')
    expect(hit?.id).toBe('s-err')
    expect(hit?.status).toBe('error')
    expect(session.sessionById.get('nope')).toBeUndefined()
  })

  it('derivedStatus 的 metaStatus 解析走 sessionById：终态映射与缺席兜底行为不变', () => {
    setActivePinia(createPinia())
    const session = useSessionStore()
    session.applySnapshot({
      groups: groupsOf(summary('s-err', 'error'), summary('s-stop', 'stopped')),
    })
    const { derivedStatus } = useSessionDerivations()

    // 未 hydrate（chat mock 无消息）→ metaStatus 兜底终态（W6 语义经新索引通路保持）
    expect(derivedStatus('s-err').value).toBe('error')
    expect(derivedStatus('s-stop').value).toBe('stopped')
    // 缺席 id：sessionById 未命中 → meta undefined → done 兜底
    expect(derivedStatus('s-unknown').value).toBe('done')
  })

  it('groups 引用替换后 sessionById 随之重算（派生视图，非快照拷贝）', async () => {
    setActivePinia(createPinia())
    const session = useSessionStore()
    const { derivedStatus } = useSessionDerivations()
    session.applySnapshot({ groups: groupsOf(summary('s1', 'error')) })
    expect(derivedStatus('s1').value).toBe('error')

    session.applySnapshot({ groups: groupsOf(summary('s1', 'stopped')) })
    expect(session.sessionById.get('s1')?.status).toBe('stopped')
    expect(derivedStatus('s1').value).toBe('stopped')
  })
})
