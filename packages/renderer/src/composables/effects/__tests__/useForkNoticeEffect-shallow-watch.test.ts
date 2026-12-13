// @vitest-environment node

/**
 * useForkNoticeEffect 浅 watch 触发测试（frontend-incremental W5/E16）。
 *
 * 锁定行为：
 * - 浅 watch 基线：groups 数组引用替换（core session store 的唯一写形态——applySnapshot
 *   浅层不可变替换）驱动 syncForkBranches diff，分支状态翻转 → 反馈行追加（RV2 通路回归）
 * - 浅追踪锁定：**就地深改** groups 内嵌 session 字段（不走入口的非法写形态）不再触发
 *   watch——旧 { deep: true } 深度追踪整棵分组树的形态，此处若回潮必红（deep watch 会对
 *   就地深改多追加一条通知）
 *
 * mock 边界：btw 线成员判别（fork 事件路径的按需补拉依赖）用最小替身——本文件 node 环境
 * 无 api 层，抑制判别恒 false（非 btw 线，反馈行正常显形）；forkNotice 全局广播事件本文件
 * 不发（RV1 订阅接线归 App 装配链测）。
 *
 * 运行：cd packages/renderer && npx vitest run src/composables/effects/__tests__/useForkNoticeEffect-shallow-watch.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import type { SessionGroup, SessionStatus } from '@taiji/shared'

vi.mock('@/composables/panel/btw-line-membership', () => ({
  isKnownBtwLine: () => false,
  noteBtwLinesPulled: vi.fn(),
  refreshBtwLineMembership: vi.fn().mockResolvedValue(null),
  ensureBtwLineMembership: vi.fn().mockResolvedValue(false),
  __resetBtwLineMembershipForTest: vi.fn(),
}))

import { bindForkNoticeEffect, useForkNoticeFeed } from '@/composables/effects/useForkNoticeEffect'
import { registerFork, resetForkBranchState } from '@/composables/features/fork-handoff/useForkBranchNotify'
import { useSessionStore } from '@/stores/session'

function summary(id: string, status: SessionStatus, parentSession?: string) {
  return { id, label: id, cwd: '/w', status, lastActiveAt: 1, ...(parentSession ? { parentSession } : {}) }
}

function groupsWith(branchStatus: SessionStatus): SessionGroup[] {
  return [
    {
      cwd: '/w',
      sessions: [summary('src-1', 'active'), summary('branch-1', branchStatus, 'src-1')],
    },
  ]
}

let scope: ReturnType<typeof effectScope> | null = null

beforeEach(() => {
  setActivePinia(createPinia())
  resetForkBranchState()
  // feedMap 是模块级单例（resetForkBranchState 不覆盖）——跨用例清空反馈行，防上例 notice 泄入
  useForkNoticeFeed().feedRef.value = new Map()
})

afterEach(() => {
  // scope.stop → onScopeDispose（unsubForkNotice + resetForkBranchState）
  scope?.stop()
  scope = null
  resetForkBranchState()
})

describe('[W5/E16] fork 分支状态通知走浅 watch', () => {
  it('groups 引用替换（applySnapshot）驱动 diff：active→done 翻转追加反馈行', async () => {
    const session = useSessionStore()
    const feed = useForkNoticeFeed()
    scope = effectScope()
    scope.run(() => bindForkNoticeEffect())

    // 基线注册（等价 forkNotice 事件到达时的 registerFork 调用）
    registerFork('src-1', 'branch-1', '分支一')
    session.applySnapshot({ groups: groupsWith('active') })
    await nextTick()
    // 分支仍 active（与基线一致）→ 无通知
    expect(feed.notices('src-1').length).toBe(0)

    // 状态翻转 → groups 整表不可变替换 → 浅 watch 触发 → 追加 done 反馈行
    session.applySnapshot({ groups: groupsWith('done') })
    await nextTick()
    const notices = feed.notices('src-1')
    expect(notices.length).toBe(1)
    expect(notices[0]?.newSessionId).toBe('branch-1')
    expect(notices[0]?.kind).toBe('done')
  })

  it('就地深改 groups 内嵌字段不触发 watch（深度追踪已删——回潮即红）', async () => {
    const session = useSessionStore()
    const feed = useForkNoticeFeed()
    scope = effectScope()
    scope.run(() => bindForkNoticeEffect())

    registerFork('src-1', 'branch-1', '分支一')
    session.applySnapshot({ groups: groupsWith('active') })
    await nextTick()
    expect(feed.notices('src-1').length).toBe(0)

    // 非法写形态（设计契约：groups 唯一写形态 = 入口浅层不可变替换）：
    // 就地深改分支状态。浅 watch 只追踪数组引用（未变）→ 不触发；若 deep watch 回潮，
    // 此处会多追加一条 done 反馈行使断言变红。
    const proxy = session.groups as unknown as SessionGroup[]
    proxy[0]!.sessions[1]!.status = 'done'
    await nextTick()
    expect(feed.notices('src-1').length).toBe(0)
  })
})
