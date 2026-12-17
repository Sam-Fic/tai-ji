/**
 * useGitStatus 失效刷新 / 在途共存 / overlay 角标单测（realtime-file-refresh gitpanel 枝 E10 / E11 / F2 / F7）。
 *
 * mock 型：@/api git 替身；core transport events 走真实模块（dispatchSession 内存分发 →
 * useSessionEvents 订阅）；真实 fileTree store（pinia）。覆盖：
 * - file:changed 帧 → git.status 重拉 → result 分区 + 树角标 setGitOverlay 同步刷新（F2）
 * - 异 sid 帧不串（events 按 sid 路由）
 * - 尾随重拉队列（createInflightDedup trailing）：在途期间多次失效 → 恰一次尾随补拉（1 跑 + 1 排）
 * - 操作（stage/commit）在途共存（F7）：在途期间到达的失效不发起竞争 status 请求、不丢失（登记延后）；
 *   操作成功时该 sid 登记由收尾重拉满足（清队，不重复补拉）；收尾重拉在途期间的新失效 → 尾随一次
 * - G5 非仓库错误态：gitUnavailableReason 透传到 result（GitPanel git-unavailable 依据），
 *   overlay 保持旧值并 warn
 * - 已删 session 的迟到回执不重建 overlay 分桶（scoped.isDeleted 拦截）
 *
 * 运行：cd packages/renderer && npx vitest run src/composables/features/file-tree/__tests__/git-panel-live-refresh.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h, ref, nextTick, type Ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { dispatchSession } from '@taiji/core/transport/api'
import { triggerSessionCleanups, __clearSessionCleanupRegistryForTest } from '@/composables/useSessionScopedState'
import {
  useGitStatus,
  __resetGitStatusReloadForTest,
  type UseGitStatusReturn,
} from '@/composables/features/file-tree/useGitStatus'
import { useFileTreeStore } from '@/stores/fileTree'
import type { GitFileStatus, GitStatusResult } from '@taiji/shared'

const mockGitStatus = vi.fn()
const mockGitStage = vi.fn()
const mockGitUnstage = vi.fn()
const mockGitCommit = vi.fn()
vi.mock('@/api', () => ({
  git: {
    status: (...args: unknown[]) => mockGitStatus(...args),
    stage: (...args: unknown[]) => mockGitStage(...args),
    unstage: (...args: unknown[]) => mockGitUnstage(...args),
    commit: (...args: unknown[]) => mockGitCommit(...args),
  },
}))

function gitFile(path: string, status: GitFileStatus['status'] = 'modified'): GitFileStatus {
  return { path, status, xyCode: status === 'untracked' ? '??' : ' M', additions: 1, deletions: 1 }
}

function repoResult(sid: string, files: GitFileStatus[] = []): GitStatusResult {
  return {
    sessionId: sid,
    isRepo: true,
    branch: 'main',
    branches: ['main'],
    stagedCount: files.filter((f) => f.status === 'added').length,
    unstagedCount: files.filter((f) => f.status !== 'added').length,
    stats: { add: 0, del: 0 },
    hasConflict: false,
    files,
  }
}

function changed(sid: string, paths: string[]): void {
  dispatchSession(sid, {
    type: 'file:changed',
    payload: { sessionId: sid, changes: paths.map((p) => ({ type: 'rename', path: p })) },
  })
}

const trackers: Array<{ unmount(): void }> = []

function mountHost(initialSid: string | null): { sidRef: Ref<string | null>; git: UseGitStatusReturn } {
  const sidRef = ref<string | null>(initialSid)
  let git!: UseGitStatusReturn
  const wrapper = mount(
    defineComponent({
      setup() {
        git = useGitStatus(sidRef)
        return () => h('div')
      },
    }),
  )
  trackers.push(wrapper)
  return { sidRef, git }
}

/** 排空微任务与 Vue 更新 */
async function settle(): Promise<void> {
  await flushPromises()
  await nextTick()
  await flushPromises()
}

beforeEach(() => {
  setActivePinia(createPinia())
  __clearSessionCleanupRegistryForTest()
  __resetGitStatusReloadForTest()
  vi.clearAllMocks()
  mockGitStatus.mockResolvedValue(repoResult('s1', []))
  mockGitStage.mockResolvedValue(undefined)
  mockGitUnstage.mockResolvedValue(undefined)
  mockGitCommit.mockResolvedValue(undefined)
})

afterEach(async () => {
  while (trackers.length) trackers.pop()?.unmount()
  __resetGitStatusReloadForTest()
  await nextTick()
})

describe('file:changed 失效 → git.status 重拉 + 树角标 overlay 同步（F2 / E10）', () => {
  it('挂载即拉一次；file:changed 帧到达 → 面板 result 与 setGitOverlay 同步刷新', async () => {
    const store = useFileTreeStore()
    mockGitStatus.mockResolvedValueOnce(repoResult('s1', [gitFile('tracked.txt')]))
    const { git } = mountHost('s1')
    await settle()
    expect(mockGitStatus).toHaveBeenCalledTimes(1)
    expect(store.getGitStatus('s1', 'tracked.txt')?.status).toBe('modified')
    expect(git.result.value?.files.map((f) => f.path)).toEqual(['tracked.txt'])

    // 外部修改 + 新建：同一帧同时刷新面板与角标
    mockGitStatus.mockResolvedValueOnce(
      repoResult('s1', [gitFile('tracked.txt'), gitFile('new.txt', 'untracked')]),
    )
    changed('s1', ['tracked.txt', 'new.txt'])
    await vi.waitFor(() => expect(mockGitStatus).toHaveBeenCalledTimes(2))
    await settle()

    expect(git.result.value?.files.map((f) => f.path).sort()).toEqual(['new.txt', 'tracked.txt'])
    expect(store.getGitStatus('s1', 'tracked.txt')?.status).toBe('modified')
    expect(store.getGitStatus('s1', 'new.txt')?.status).toBe('untracked')

    // 再一帧：文件消失 → overlay 整表替换（旧条目消失）
    mockGitStatus.mockResolvedValueOnce(repoResult('s1', []))
    changed('s1', ['new.txt'])
    await vi.waitFor(() => expect(mockGitStatus).toHaveBeenCalledTimes(3))
    await settle()
    expect(store.getGitStatus('s1', 'new.txt')).toBeUndefined()
    expect(store.getGitStatus('s1', 'tracked.txt')).toBeUndefined()
  })

  it('异 sid 的 file:changed 帧不触发本 session 的重拉', async () => {
    const { git } = mountHost('s1')
    await settle()
    expect(mockGitStatus).toHaveBeenCalledTimes(1)
    mockGitStatus.mockClear()

    changed('s2', ['a.ts'])
    await nextTick()
    await settle()
    expect(mockGitStatus).not.toHaveBeenCalled()
    expect(git.result.value?.isRepo).toBe(true)
  })

  it('尾随重拉队列：在途期间连续 3 帧失效 → 恰一次尾随补拉（1 跑 + 1 排，总 RPC = 2）', async () => {
    const { git } = mountHost('s1')
    await settle()
    expect(mockGitStatus).toHaveBeenCalledTimes(1)
    mockGitStatus.mockClear()

    let releaseFirst: (v: GitStatusResult) => void = () => {}
    let calls = 0
    mockGitStatus.mockImplementation(() => {
      calls += 1
      if (calls === 1) {
        return new Promise<GitStatusResult>((resolve) => { releaseFirst = resolve })
      }
      return Promise.resolve(repoResult('s1', [gitFile('final.txt')]))
    })

    changed('s1', ['a.txt'])
    await vi.waitFor(() => expect(calls).toBe(1))
    changed('s1', ['b.txt'])
    changed('s1', ['c.txt'])
    await nextTick()
    // 在途期间的失效合并（不发新请求）
    expect(calls).toBe(1)

    releaseFirst(repoResult('s1', [gitFile('a.txt')]))
    await vi.waitFor(() => expect(calls).toBe(2))
    await settle()
    // 尾随补拉结果落分区/overlay；不再有第三轮
    expect(git.result.value?.files.map((f) => f.path)).toEqual(['final.txt'])
    expect(useFileTreeStore().getGitStatus('s1', 'final.txt')?.status).toBe('modified')
    expect(calls).toBe(2)
  })
})

describe('操作在途共存（F7 共存子句 / G3 G4）', () => {
  it('操作在途期间的失效登记延后（零竞争 status 请求），操作收尾重拉满足后清队（不重复补拉）', async () => {
    const store = useFileTreeStore()
    mockGitStatus.mockResolvedValueOnce(repoResult('s1', [gitFile('tracked.txt')]))
    const { git } = mountHost('s1')
    await settle()
    expect(mockGitStatus).toHaveBeenCalledTimes(1)
    expect(git.result.value?.files.map((f) => f.path)).toEqual(['tracked.txt'])

    let releaseStage: () => void = () => {}
    mockGitStage.mockImplementation(
      () => new Promise<void>((resolve) => { releaseStage = resolve }),
    )
    // 操作收尾重拉：读操作完成后的磁盘真值（含在途期间落盘的外部改动）
    mockGitStatus.mockResolvedValueOnce(
      repoResult('s1', [gitFile('tracked.txt'), gitFile('external.txt')]),
    )

    const opPromise = git.stageAll()
    await vi.waitFor(() => expect(mockGitStage).toHaveBeenCalledTimes(1))
    expect(git.pending.value).toBe(true)

    // 在途期间外部改动 + file:changed 帧到达：不发起竞争 status 请求（RPC 计数不变）
    changed('s1', ['external.txt'])
    await nextTick()
    await settle()
    expect(mockGitStatus).toHaveBeenCalledTimes(1)

    // 操作完成 → 收尾重拉一次（恰 1 次；在途登记的失效由它满足，不额外尾随）
    releaseStage()
    await opPromise
    await vi.waitFor(() => expect(mockGitStatus).toHaveBeenCalledTimes(2))
    await settle()
    expect(git.result.value?.files.map((f) => f.path).sort()).toEqual(['external.txt', 'tracked.txt'])
    expect(store.getGitStatus('s1', 'external.txt')?.status).toBe('modified')
    expect(mockGitStatus).toHaveBeenCalledTimes(2)
    expect(git.pending.value).toBe(false)
  })

  it('操作收尾重拉在途期间到达的新失效 → 尾随补拉一次（B 通道计数 = 操作收尾 + ≤ 1）', async () => {
    const { git } = mountHost('s1')
    await settle()
    expect(mockGitStatus).toHaveBeenCalledTimes(1)

    let releaseCommit: () => void = () => {}
    mockGitCommit.mockImplementation(
      () => new Promise<void>((resolve) => { releaseCommit = resolve }),
    )
    let releasePostOp: (v: GitStatusResult) => void = () => {}
    let postOpCalls = 0
    mockGitStatus.mockImplementation(() => {
      postOpCalls += 1
      if (postOpCalls === 1) {
        return new Promise<GitStatusResult>((resolve) => { releasePostOp = resolve })
      }
      return Promise.resolve(repoResult('s1', [gitFile('final.txt')]))
    })

    git.commitMsg.value = 'rt: test commit'
    const opPromise = git.commit()
    await vi.waitFor(() => expect(mockGitCommit).toHaveBeenCalledTimes(1))

    // 操作在途期间到达的失效：登记（不发请求）
    changed('s1', ['during-op.txt'])
    await nextTick()
    await settle()
    expect(mockGitStatus).toHaveBeenCalledTimes(1)

    // 放行操作 → 收尾重拉发起（在途）
    releaseCommit()
    await vi.waitFor(() => expect(postOpCalls).toBe(1))

    // 收尾重拉在途期间又到一帧失效 → 尾随队列登记补拉
    changed('s1', ['during-post-op.txt'])
    await nextTick()
    expect(postOpCalls).toBe(1)

    releasePostOp(repoResult('s1', [gitFile('tracked.txt')]))
    await vi.waitFor(() => expect(postOpCalls).toBe(2))
    await opPromise
    await settle()

    expect(git.result.value?.files.map((f) => f.path)).toEqual(['final.txt'])
    // 总 status 调用 = 初始 1 + 收尾 1 + 尾随 1
    expect(mockGitStatus).toHaveBeenCalledTimes(3)
    expect(git.pending.value).toBe(false)
    expect(git.commitMsg.value).toBe('')
  })
})

describe('G5 非仓库错误态显式提示（gitUnavailableReason）', () => {
  it('git.status 回 gitUnavailableReason → result 携带 reason（git-unavailable 依据）；overlay 保持旧值并 warn', async () => {
    const store = useFileTreeStore()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      mockGitStatus.mockResolvedValueOnce(repoResult('s1', [gitFile('tracked.txt')]))
      const { git } = mountHost('s1')
      await settle()
      expect(store.getGitStatus('s1', 'tracked.txt')?.status).toBe('modified')

      // cwd 变非仓库：runtime 回 isRepo=false + not_a_repo reason
      mockGitStatus.mockResolvedValueOnce({
        ...repoResult('s1', []),
        isRepo: false,
        gitUnavailableReason: 'not_a_repo: 当前目录已不是 git 仓库（.git 缺失或已改名）',
      })
      changed('s1', ['.git'])
      await vi.waitFor(() => expect(mockGitStatus).toHaveBeenCalledTimes(2))
      await settle()

      expect(git.result.value?.isRepo).toBe(false)
      expect(git.result.value?.gitUnavailableReason).toContain('not_a_repo')
      // 角标保持旧值（不写 overlay），并留痕 warn
      expect(store.getGitStatus('s1', 'tracked.txt')?.status).toBe('modified')
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('useGitStatus'))).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('P5-5 warn 内插 sid / gitUnavailableReason 压平换行（防独立日志行伪造）', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const forgedSid = 's1\n[forged-zero]'
      mockGitStatus.mockResolvedValueOnce({
        ...repoResult(forgedSid, []),
        isRepo: false,
        gitUnavailableReason: 'not_a_repo\n[forged-line]',
      })
      mountHost(forgedSid)
      await settle()
      const msg = warnSpy.mock.calls.map((c) => String(c[0])).find((m) => m.includes('git 不可用')) ?? ''
      expect(msg).not.toMatch(/[\r\n\u2028\u2029]/)
      expect(msg).toContain('sid=s1 [forged-zero]')
      expect(msg).toContain('(not_a_repo [forged-line])')
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('真非仓库（isRepo=false 无 reason）→ result 无 reason（GitPanel 走空态），不写 overlay', async () => {
    const store = useFileTreeStore()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      mockGitStatus.mockResolvedValueOnce({ ...repoResult('s1', []), isRepo: false })
      const { git } = mountHost('s1')
      await settle()
      mockGitStatus.mockResolvedValueOnce({ ...repoResult('s1', []), isRepo: false })
      changed('s1', ['a.txt'])
      await vi.waitFor(() => expect(mockGitStatus).toHaveBeenCalledTimes(2))
      await settle()
      expect(git.result.value?.isRepo).toBe(false)
      expect(git.result.value?.gitUnavailableReason).toBeUndefined()
      expect(store.gitOverlay.has('s1')).toBe(false)
    } finally {
      warnSpy.mockRestore()
    }
  })
})

describe('已删 session 的迟到回执（W19 Fix-1 迁移）', () => {
  it('status 在途期间销毁 session → 迟到回执不重建 gitOverlay 分桶、不复活 result 分区', async () => {
    const store = useFileTreeStore()
    const { git } = mountHost('s1')
    await settle()
    mockGitStatus.mockClear()

    let release: (v: GitStatusResult) => void = () => {}
    mockGitStatus.mockImplementation(
      () => new Promise<GitStatusResult>((resolve) => { release = resolve }),
    )
    changed('s1', ['a.ts'])
    await vi.waitFor(() => expect(mockGitStatus).toHaveBeenCalledTimes(1))

    // 销毁序列：cleanup 分区 + fileTree store 清分桶（useSidebar.deleteSession 编排同款）
    triggerSessionCleanups('s1')
    store.clearSession('s1')
    expect(store.gitOverlay.has('s1')).toBe(false)

    release(repoResult('s1', [gitFile('a.ts')]))
    await settle()

    // 迟到的 status 回执被 scoped.isDeleted 拦截：不重建 overlay 分桶
    expect(store.gitOverlay.has('s1')).toBe(false)
    expect(git.result.value).toBeNull()
  })
})

// P1-3：commit 成败以操作返回结果为准（不读跟随当前会话的 error.value）
describe('commit 回执跨会话（P1-3）', () => {
  it('A 的 commit 在途切到 B 后失败：commit() 返回 false，错误落 A 分区，B 分区不污染', async () => {
    const { sidRef, git } = mountHost('s-a')
    await settle()
    git.commitMsg.value = 'fix: commit'
    await nextTick()

    let rejectCommit: (e: Error) => void = () => {}
    mockGitCommit.mockImplementation(() => new Promise((_resolve, reject) => { rejectCommit = reject }))
    const pending = git.commit()
    await flushPromises()

    sidRef.value = 's-b'
    await settle()
    rejectCommit(new Error('hooks rejected'))
    await expect(pending).resolves.toBe(false)
    // 失败只写发起分区；当前会话（B）错误态不被污染，调用方以返回值判成败
    await nextTick()
    expect(git.error.value).toBe('')
  })
})

// R1-4：pending / 写操作在途按 sessionId 分区（A 在途不锁 B 的按钮与 refresh）
describe('pending / opInFlight 按 sessionId 分区（R1-4）', () => {
  it('A 的 commit 在途 → 切到 B：B 的 pending 为 false 且 B 的 git.status 正常发起', async () => {
    const { sidRef, git } = mountHost('s-a')
    await settle()
    git.commitMsg.value = 'fix: a'
    await nextTick()

    let rejectCommit: (e: Error) => void = () => {}
    mockGitCommit.mockImplementation(() => new Promise((_resolve, reject) => { rejectCommit = reject }))
    const pendingOp = git.commit()
    await vi.waitFor(() => expect(mockGitCommit).toHaveBeenCalledTimes(1))
    expect(git.pending.value).toBe(true)

    mockGitStatus.mockClear()
    sidRef.value = 's-b'
    await settle()
    expect(git.pending.value).toBe(false)
    expect(mockGitStatus.mock.calls.some((c) => c[0] === 's-b')).toBe(true)

    rejectCommit(new Error('hooks rejected'))
    await expect(pendingOp).resolves.toBe(false)
    await settle()
  })
})
