/**
 * git 服务测试族（机械合并产物）：GitChangeTrigger / GitRepoObserver / GitStateService /
 * git-message-handler / git-service。来源见各节横幅。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClientMessage, GitStatusResult } from '@taiji/shared'
import type { IGitRepoResolver, RepoObservation } from '../../ports/git-info.js'
import { GitExecutorError } from '../../ports/git-executor.js'
import type { GitCommand, GitExecutorResult, IGitExecutor } from '../../ports/git-executor.js'
import { GitChangeTrigger } from '../git-change-trigger.js'
import type { GitObservationPort } from '../git-change-trigger.js'
import { GitRepoObserver } from '../repo-observer.js'
import { GitStateService } from '../git-state-service.js'
import { GitError, GitService, type GitServiceOptions } from '../../git-service.js'
import { GitMessageHandler } from '../../../transport/git-message-handler.js'

// 来源 A/B/C 一致的 fake timers 顶层 hook（git-state-service 另在此初始化 microtask flush）
let flush: () => Promise<void>

beforeEach(() => {
  vi.useFakeTimers()
  flush = async () => {
    await Promise.resolve()
    await Promise.resolve()
  }
})

afterEach(() => {
  vi.useRealTimers()
})


// ======================================================================
// ← src/services/git/git-change-trigger.test.ts
// ======================================================================

const NON_REPO: RepoObservation = { branch: undefined, isWorktree: false, isBare: false, gitDir: undefined, headPath: undefined }

function obsOf(branch: string | undefined): RepoObservation {
  return { ...NON_REPO, branch }
}

/**
 * 可编程 fake 观测范围：values[cwd] = 当前重解析值（refreshOne 每轮只读一次）；
 * 测试在两轮 refresh 之间用 stubResolved 切换值模拟分支切换 / 冷缓存翻新。
 */
function createFakeObservations() {
  const values = new Map<string, string | undefined>()
  const read = vi.fn((cwd: string): RepoObservation => obsOf(values.get(cwd)))
  const invalidate = vi.fn((_cwd: string): void => {})
  const port: GitObservationPort = { readObservation: read, invalidateByCwd: invalidate }
  return {
    port,
    read,
    invalidate,
    stubResolved(cwd: string, branch: string | undefined): void {
      values.set(cwd, branch)
    },
  }
}

function createTrigger(fake: ReturnType<typeof createFakeObservations>, throttleWindowMs = 2000) {
  const flushSessionSummaries = vi.fn()
  const trigger = new GitChangeTrigger({ observations: fake.port, flushSessionSummaries, throttleWindowMs })
  return { trigger, flushSessionSummaries }
}



describe('GitChangeTrigger 值变化判定（统一入口，锚 = 上次推送值）', () => {
  it('branch 变化 → flushAll 链（flushSessionSummaries）被调（leading 立即放行）', () => {
    const fake = createFakeObservations()
    fake.stubResolved('/repo', 'feature-x')
    const { trigger, flushSessionSummaries } = createTrigger(fake)

    trigger.refresh(new Set(['/repo']), 'watch')

    expect(fake.read).toHaveBeenCalledTimes(1) // 只读重解析值（锚来自 trigger 自持 Map）
    expect(fake.invalidate).toHaveBeenCalledWith('/repo') // statusCache 相关键失效入口
    expect(flushSessionSummaries).toHaveBeenCalledTimes(1) // 同步立即，无 timer 延迟
  })

  it('首刷无锚：任意值视为变化广播一次（锚建立），同值再刷不广播', () => {
    const fake = createFakeObservations()
    fake.stubResolved('/repo', 'main')
    const { trigger, flushSessionSummaries } = createTrigger(fake)

    trigger.refresh(new Set(['/repo']), 'watch')
    expect(flushSessionSummaries).toHaveBeenCalledTimes(1) // 无锚（undefined ≠ main）→ 首刷建锚广播

    trigger.refresh(new Set(['/repo']), 'watch')
    expect(flushSessionSummaries).toHaveBeenCalledTimes(1) // 锚 = main，重解析同值 → 不广播
  })

  it('冷缓存形态（TTL 过期后缓存态已翻新）不吞变更——锚为上次推送值而非缓存态', () => {
    const fake = createFakeObservations()
    fake.stubResolved('/repo', 'main')
    const { trigger, flushSessionSummaries } = createTrigger(fake)
    trigger.refresh(new Set(['/repo']), 'watch') // 锚 = main
    expect(flushSessionSummaries).toHaveBeenCalledTimes(1)

    // 闲置 >TTL 后切分支再触发刷新：真实观测器 readObservation 此时惰性重解析，
    // 读到的已是新值（原实现以「刷新前缓存读」为锚 → before===after 恒成立 →
    // 变更被吞且缓存已翻新，徽章无限期陈旧）。
    vi.advanceTimersByTime(2000) // 越过节流窗口（同实例二连刷的第二次是新 leading）
    fake.stubResolved('/repo', 'feature-x')
    trigger.refresh(new Set(['/repo']), 'watch')
    expect(flushSessionSummaries).toHaveBeenCalledTimes(2)
  })

  it('branch → undefined（repo 被删）算变化', () => {
    const fake = createFakeObservations()
    fake.stubResolved('/repo', 'main')
    const { trigger, flushSessionSummaries } = createTrigger(fake)
    trigger.refresh(new Set(['/repo']), 'watch')
    expect(flushSessionSummaries).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(2000) // 同上：越过节流窗口
    fake.stubResolved('/repo', undefined)
    trigger.refresh(new Set(['/repo']), 'watch')
    expect(flushSessionSummaries).toHaveBeenCalledTimes(2)
  })

  it('非 git 目录（undefined 锚 + undefined 解析值）首刷不广播', () => {
    const fake = createFakeObservations()
    fake.stubResolved('/dir', undefined)
    const { trigger, flushSessionSummaries } = createTrigger(fake)
    trigger.refresh(new Set(['/dir']), 'watch')
    expect(flushSessionSummaries).not.toHaveBeenCalled()
  })

  it('多 cwd 批次：任一变化即触发一次广播，其余未变化 cwd 不叠加', () => {
    const fake = createFakeObservations()
    fake.stubResolved('/a', 'main')
    fake.stubResolved('/b', 'main')
    const { trigger, flushSessionSummaries } = createTrigger(fake)
    trigger.refresh(new Set(['/a', '/b']), 'watch') // 建锚（首刷变化）
    flushSessionSummaries.mockClear()

    vi.advanceTimersByTime(2000) // 同上：越过节流窗口
    fake.stubResolved('/a', 'feat') // 变化；/b 仍 main 未变化
    trigger.refresh(new Set(['/a', '/b']), 'watch')
    expect(flushSessionSummaries).toHaveBeenCalledTimes(1)
  })
})

describe('GitChangeTrigger leading 节流（首变立即放行，2s 窗口只合并后续连发）', () => {
  it('2s 窗口内的连发不延长窗口：到点收尾合并执行一次（共 2 次广播）', () => {
    const fake = createFakeObservations()
    const { trigger, flushSessionSummaries } = createTrigger(fake)

    fake.stubResolved('/a', 'feat-a')
    trigger.refresh(new Set(['/a']), 'watch')
    expect(flushSessionSummaries).toHaveBeenCalledTimes(1) // leading：首变立即

    vi.advanceTimersByTime(800)
    fake.stubResolved('/b', 'feat-b')
    trigger.refresh(new Set(['/b']), 'watch')
    expect(flushSessionSummaries).toHaveBeenCalledTimes(1) // 窗口内：只合并不放行

    vi.advanceTimersByTime(1200) // 窗口收尾（首变起算 2s，连发不延长）
    expect(flushSessionSummaries).toHaveBeenCalledTimes(2)
  })

  it('窗口收尾后的新变化是新 leading：立即放行', () => {
    const fake = createFakeObservations()
    const { trigger, flushSessionSummaries } = createTrigger(fake)

    fake.stubResolved('/a', 'feat-a')
    trigger.refresh(new Set(['/a']), 'watch')
    vi.advanceTimersByTime(2000) // 窗口结束（无连发，收尾空转）

    fake.stubResolved('/b', 'feat-b')
    trigger.refresh(new Set(['/b']), 'watch')
    expect(flushSessionSummaries).toHaveBeenCalledTimes(2) // 新窗口 leading：立即
    expect(flushSessionSummaries).toHaveBeenCalledTimes(2) // 无额外收尾
  })

  it('dispose 撤销未放行的窗口收尾 timer', () => {
    const fake = createFakeObservations()
    const { trigger, flushSessionSummaries } = createTrigger(fake)

    fake.stubResolved('/a', 'feat-a')
    trigger.refresh(new Set(['/a']), 'watch') // leading 放行，lastPushAt = now
    expect(flushSessionSummaries).toHaveBeenCalledTimes(1)

    fake.stubResolved('/b', 'feat-b')
    trigger.refresh(new Set(['/b']), 'watch') // 排窗口收尾 timer
    trigger.dispose()

    vi.advanceTimersByTime(5000)
    expect(flushSessionSummaries).toHaveBeenCalledTimes(1) // 收尾已撤销，不再放行
  })
})

describe('GitChangeTrigger 兜底修正 warn（可观测信号）', () => {
  it('首个 L2 tick 的建锚刷新不 warn（undefined 锚不是「修正」，防每启动周期刷噪音）', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fake = createFakeObservations()
    fake.stubResolved('/repo', 'main')
    const { trigger, flushSessionSummaries } = createTrigger(fake)

    trigger.refresh(new Set(['/repo']), 'fallback') // 首刷 = 建锚（无 prior 推送值）

    expect(flushSessionSummaries).toHaveBeenCalledTimes(1) // 建锚仍广播（保守推送）
    expect(warnSpy).not.toHaveBeenCalled() // 但不 warn——warn 语义锚定「已知值被改写」
    warnSpy.mockRestore()
  })

  it('source=fallback 且值被修正 → console.warn（高频出现 = 平台 watch 缺陷复发信号）', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fake = createFakeObservations()
    fake.stubResolved('/repo', 'main')
    const { trigger, flushSessionSummaries } = createTrigger(fake)
    trigger.refresh(new Set(['/repo']), 'watch') // 锚 = main
    flushSessionSummaries.mockClear()
    vi.advanceTimersByTime(2000) // 同上：越过节流窗口

    fake.stubResolved('/repo', 'feature-x')
    trigger.refresh(new Set(['/repo']), 'fallback')

    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy.mock.calls[0][0]).toContain('fallback rescan corrected branch')
    expect(warnSpy.mock.calls[0][0]).toContain('/repo')
    expect(flushSessionSummaries).toHaveBeenCalledTimes(1) // 兜底修正同链广播（统一入口）
    warnSpy.mockRestore()
  })

  it('source=watch 的正常刷新不 warn；fallback 路径值未变同样不 warn 不广播', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fake = createFakeObservations()
    fake.stubResolved('/repo', 'main')
    const { trigger, flushSessionSummaries } = createTrigger(fake)
    trigger.refresh(new Set(['/repo']), 'watch') // 锚 = main
    expect(warnSpy).not.toHaveBeenCalled()

    vi.advanceTimersByTime(2000) // 同上：越过节流窗口
    trigger.refresh(new Set(['/repo']), 'fallback') // 重解析同值
    expect(warnSpy).not.toHaveBeenCalled()
    expect(flushSessionSummaries).toHaveBeenCalledTimes(1) // 仅首刷建锚的那次
    warnSpy.mockRestore()
  })
})

describe('GitChangeTrigger forget（锚记忆收缩，onPrune 联动）', () => {
  it('forget 删除被驱逐 cwd 的锚：重新进入观测走建锚路径（同值也再广播一次，fallback 不 warn）', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fake = createFakeObservations()
    fake.stubResolved('/repo', 'main')
    fake.stubResolved('/other', 'dev')
    const { trigger, flushSessionSummaries } = createTrigger(fake)
    trigger.refresh(new Set(['/repo', '/other']), 'watch') // 双锚建立
    expect(flushSessionSummaries).toHaveBeenCalledTimes(1)
    flushSessionSummaries.mockClear()

    trigger.forget(new Set(['/repo'])) // 观测器驱逐 /repo（onPrune 联动）

    vi.advanceTimersByTime(2000) // 越过节流窗口
    // 同值重刷：/repo 锚已删（undefined ≠ main → 建锚再广播一次）；/other 锚在，不变化
    trigger.refresh(new Set(['/repo', '/other']), 'fallback')
    expect(flushSessionSummaries).toHaveBeenCalledTimes(1)
    expect(warnSpy).not.toHaveBeenCalled() // 建锚语义（undefined 锚）不 warn
    warnSpy.mockRestore()
  })

  it('forget 未登记的 cwd 无操作', () => {
    const fake = createFakeObservations()
    fake.stubResolved('/repo', 'main')
    const { trigger, flushSessionSummaries } = createTrigger(fake)
    trigger.refresh(new Set(['/repo']), 'watch')
    flushSessionSummaries.mockClear()

    trigger.forget(new Set(['/never-seen']))
    vi.advanceTimersByTime(2000)
    trigger.refresh(new Set(['/repo']), 'watch') // /repo 锚未受影响
    expect(flushSessionSummaries).not.toHaveBeenCalled()
  })
})



// ======================================================================
// ← src/services/git/repo-observer.test.ts
// ======================================================================

function obsOf_m2(partial: Partial<RepoObservation>): RepoObservation {
  return { ...NON_REPO, ...partial }
}

/** 手写 fake IGitRepoResolver：记录解析顺序，产物按 cwd 可编程。 */
function createFakeResolver(defaultObs?: Partial<RepoObservation>) {
  const calls: string[] = []
  const impls = new Map<string, Partial<RepoObservation>>()
  const resolver: IGitRepoResolver = {
    resolve(cwd: string): RepoObservation {
      calls.push(cwd)
      return obsOf_m2(impls.get(cwd) ?? defaultObs ?? {})
    },
  }
  return {
    resolver,
    calls,
    stub(cwd: string, partial: Partial<RepoObservation>): void {
      impls.set(cwd, partial)
    },
  }
}



describe('GitRepoObserver.readObservation', () => {
  it('miss 惰性同步解析并回填：TTL 内二次读取命中缓存（零新解析），返回同一对象引用', () => {
    const fake = createFakeResolver({ branch: 'main', gitDir: '/repo/.git' })
    const observer = new GitRepoObserver({ resolver: fake.resolver })

    const first = observer.readObservation('/repo')
    const second = observer.readObservation('/repo')
    expect(fake.calls).toEqual(['/repo'])
    expect(first).toEqual(obsOf_m2({ branch: 'main', gitDir: '/repo/.git' }))
    expect(second).toBe(first)
  })

  it('TTL（默认 5min）过期后重新解析并刷新缓存', () => {
    const fake = createFakeResolver({ branch: 'main', gitDir: '/repo/.git' })
    const observer = new GitRepoObserver({ resolver: fake.resolver })

    observer.readObservation('/repo')
    vi.advanceTimersByTime(5 * 60 * 1000 - 1)
    observer.readObservation('/repo')
    expect(fake.calls).toEqual(['/repo']) // TTL 边界内仍命中

    vi.advanceTimersByTime(1) // 累计 5min，过期
    observer.readObservation('/repo')
    expect(fake.calls).toEqual(['/repo', '/repo'])
  })

  it('非 repo 观测产物（gitDir undefined）同样被缓存——与旧 gitInfoCache 缓存 undefined 的语义一致', () => {
    const fake = createFakeResolver()
    const observer = new GitRepoObserver({ resolver: fake.resolver })

    const first = observer.readObservation('/not-a-repo')
    const second = observer.readObservation('/not-a-repo')
    expect(first).toEqual(NON_REPO)
    expect(second).toBe(first)
    expect(fake.calls).toEqual(['/not-a-repo'])
  })
})

describe('GitRepoObserver 容量驱逐（oldest-insert + 过期重写移位）', () => {
  it('容量满时 O(1) 驱逐最老条目（first-key 淘汰）', () => {
    const fake = createFakeResolver()
    const observer = new GitRepoObserver({ resolver: fake.resolver, maxSize: 2 })

    observer.readObservation('/a')
    observer.readObservation('/b')
    observer.readObservation('/c') // 帽满，驱逐最老的 /a
    expect(fake.calls).toEqual(['/a', '/b', '/c'])

    observer.readObservation('/a') // miss：回填前先驱逐 first key /b（当前最老），再插入 /a
    expect(fake.calls).toEqual(['/a', '/b', '/c', '/a'])
    observer.readObservation('/a') // 刚回填，TTL 内命中
    expect(fake.calls).toHaveLength(4)
    observer.readObservation('/b') // 已被驱逐 → 重新解析
    expect(fake.calls).toHaveLength(5)
  })

  it('容量驱逐路径同走 onPrune（被驱逐 cwd 的 watcher 同步收缩，防泄漏）', () => {
    const fake = createFakeResolver()
    const pruned: Array<Set<string>> = []
    const observer = new GitRepoObserver({
      resolver: fake.resolver,
      maxSize: 2,
      onPrune: (removed) => pruned.push(removed),
    })

    observer.readObservation('/a')
    observer.readObservation('/b')
    observer.readObservation('/c') // 帽满驱逐 /a —— 必须经 onPrune 通知

    expect(pruned).toEqual([new Set(['/a'])])
    // 收缩回调只遍历在缓存里的 key：被驱逐的 /a 若不经 onPrune 则永久不可达 forget()
  })

  it('过期重写把条目移到 Map 尾部：容量淘汰按最后写入时间', () => {
    const fake = createFakeResolver()
    const observer = new GitRepoObserver({ resolver: fake.resolver, maxSize: 2 })

    observer.readObservation('/a') // t0 写入
    observer.readObservation('/b') // t0 写入
    vi.advanceTimersByTime(5 * 60 * 1000 + 1)
    observer.readObservation('/a') // 过期重写 → delete+set 移尾（Map 序 [b, a]）
    expect(fake.calls).toEqual(['/a', '/b', '/a'])

    observer.readObservation('/c') // 帽满驱逐 first key = /b（最后写入时间最旧）
    expect(fake.calls).toEqual(['/a', '/b', '/a', '/c'])

    observer.readObservation('/a') // 刚重写过 → 命中
    expect(fake.calls).toHaveLength(4)
    observer.readObservation('/b') // 被驱逐 → 重新解析
    expect(fake.calls).toHaveLength(5)
  })
})

describe('GitRepoObserver.pruneCache / invalidateCwd', () => {
  it('pruneCache：不在活跃集合的条目删除，在集合且未过期的保留', async () => {
    const fake = createFakeResolver({ branch: 'main', gitDir: '/x/.git' })
    const observer = new GitRepoObserver({ resolver: fake.resolver })

    observer.readObservation('/live')
    observer.readObservation('/dead')
    observer.pruneCache(new Set(['/live']))

    observer.readObservation('/live') // 命中
    observer.readObservation('/dead') // 已被收缩 → 重新解析
    expect(fake.calls).toEqual(['/live', '/dead', '/dead'])
  })

  it('pruneCache：在活跃集合但 TTL 已过期的条目同样删除', async () => {
    const fake = createFakeResolver({ branch: 'main', gitDir: '/x/.git' })
    const observer = new GitRepoObserver({ resolver: fake.resolver })

    observer.readObservation('/live')
    vi.advanceTimersByTime(5 * 60 * 1000 + 1)
    observer.pruneCache(new Set(['/live']))

    observer.readObservation('/live') // 过期被收缩 → 重新解析
    expect(fake.calls).toEqual(['/live', '/live'])
  })

  it('invalidateCwd：按 cwd 精确失效，其他条目不受影响', async () => {
    const fake = createFakeResolver({ branch: 'main', gitDir: '/x/.git' })
    const observer = new GitRepoObserver({ resolver: fake.resolver })

    observer.readObservation('/repo-a')
    observer.readObservation('/repo-b')
    observer.invalidateCwd('/repo-a')

    observer.readObservation('/repo-a') // 失效 → 重新解析
    observer.readObservation('/repo-b') // 命中
    expect(fake.calls).toEqual(['/repo-a', '/repo-b', '/repo-a'])
  })
})

describe('GitRepoObserver watch 联动回调（缓存治理批 4 U11）', () => {
  it('onObservationSet：miss 回填时以 (cwd, obs) 通知一次；TTL 内命中不重复通知', () => {
    const fake = createFakeResolver({ branch: 'main', gitDir: '/repo/.git' })
    const onObservationSet = vi.fn()
    const observer = new GitRepoObserver({ resolver: fake.resolver, onObservationSet })

    const obs = observer.readObservation('/repo')
    expect(onObservationSet).toHaveBeenCalledTimes(1)
    expect(onObservationSet).toHaveBeenCalledWith('/repo', obs)

    observer.readObservation('/repo') // TTL 内命中：不重新解析、不再通知
    expect(onObservationSet).toHaveBeenCalledTimes(1)
  })

  it('onObservationSet：invalidateCwd 后的重解析（watch 刷新链）同样通知', () => {
    const fake = createFakeResolver({ branch: 'main', gitDir: '/repo/.git' })
    const onObservationSet = vi.fn()
    const observer = new GitRepoObserver({ resolver: fake.resolver, onObservationSet })

    observer.readObservation('/repo')
    observer.invalidateCwd('/repo')
    observer.readObservation('/repo')

    expect(onObservationSet).toHaveBeenCalledTimes(2)
  })

  it('onPrune：pruneCache 实际删除的条目通知（活跃条目不通知）；未注入回调时行为不变', () => {
    const fake = createFakeResolver({ branch: 'main', gitDir: '/x/.git' })
    const onPrune = vi.fn()
    const observer = new GitRepoObserver({ resolver: fake.resolver, onPrune })

    observer.readObservation('/live')
    observer.readObservation('/dead')
    observer.pruneCache(new Set(['/live']))

    expect(onPrune).toHaveBeenCalledTimes(1)
    expect(onPrune).toHaveBeenCalledWith(new Set(['/dead']))

    observer.pruneCache(new Set(['/live'])) // 无删除 → 不通知
    expect(onPrune).toHaveBeenCalledTimes(1)
  })

  it('未注入回调（U10 既有形态）零行为变化', () => {
    const fake = createFakeResolver({ branch: 'main', gitDir: '/repo/.git' })
    const observer = new GitRepoObserver({ resolver: fake.resolver })

    expect(() => {
      observer.readObservation('/repo')
      observer.pruneCache(new Set([]))
      observer.invalidateCwd('/repo')
      observer.readObservation('/repo')
    }).not.toThrow()
  })
})



// ======================================================================
// ← src/services/git/git-state-service.test.ts
// ======================================================================


/**
 * 白盒访问私有 statusCache（Fix-3 验收要求断言 Map size 与驱逐序——「过期后 size 不增长」
 * 在行为层不可观测）。仅测试断言用，生产代码不得仿效。
 */
function statusCacheOf(svc: GitStateService): Map<string, { result: GitStatusResult; ts: number }> {
  return (svc as unknown as { statusCache: Map<string, { result: GitStatusResult; ts: number }> }).statusCache
}

/** fake executor 记录的单次调用。 */
interface ExecCall { // oe-exempt:20261224:test:测试内 fixture 形态类型（单实现为当前测试形态，非生产扩展点）
  cwd: string
  command: GitCommand
  args: string[]
  timeoutMs: number | undefined
}

type ExecImpl = (cwd: string, command: GitCommand, args: string[]) => Promise<GitExecutorResult>

/** 手写 fake IGitExecutor：记录全部调用（含 timeoutMs），行为可编程。 */
function createFakeExecutor() {
  const calls: ExecCall[] = []
  let impl: ExecImpl = async () => ({ stdout: '', stderr: '', exitCode: 0 })
  const exec = vi.fn(
    async (cwd: string, command: GitCommand, args: string[] = [], opts?: { timeoutMs?: number }) => {
      calls.push({ cwd, command, args, timeoutMs: opts?.timeoutMs })
      return impl(cwd, command, args)
    },
  )
  const executor: IGitExecutor = { exec }
  return {
    executor,
    calls,
    /** 断言前过滤出指定子命令的调用次数 */
    countOf: (command: GitCommand) => calls.filter((c) => c.command === command).length,
    setImpl(next: ExecImpl) {
      impl = next
    },
  }
}

/** 构造被测服务（TTL 用真实短值 + fake timers 推进）。 */
function createService(executor: IGitExecutor) {
  return new GitStateService({ executor, repoObserver: makeStubObserver(), statusTtlMs: 2000, notRepoTtlMs: 60_000 })
}

/** stub 观测器（status 链用例不触观测器；类型收窄免构造真实 resolver）。 */
function makeStubObserver(): GitRepoObserver {
  const stub = {
    readObservation: () => { throw new Error('stub observer 不应在 status 链被调用') },
    pruneCache: () => {},
    invalidateCwd: () => {},
  }
  return stub as unknown as GitRepoObserver
}

const NOT_REPO_STDERR = 'fatal: not a git repository (or any of the parent directories): .git'



describe('GitStateService.snapshotStatus', () => {
  it('同 cwd 并发请求共享一次执行（in-flight 去重：spawn 计数 = 1）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)

    let releaseExec: ((res: GitExecutorResult) => void) | undefined
    fake.setImpl(
      () =>
        new Promise<GitExecutorResult>((resolve) => {
          releaseExec = resolve
        }),
    )

    const p1 = svc.snapshotStatus('/repo')
    const p2 = svc.snapshotStatus('/repo')
    const p3 = svc.snapshotStatus('/repo')
    await flush()
    // 三请求已并发发起，但执行只挂起一次
    expect(fake.calls).toHaveLength(1)
    releaseExec?.({ stdout: ' M a.ts\n', stderr: '', exitCode:0 })
    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    expect(fake.calls).toHaveLength(1)
    expect(r1).toEqual(r2)
    expect(r1).toEqual(r3)
    expect(r1?.get('a.ts')).toBe('modified')
  })

  it('结果不做 TTL 缓存：顺序两次调用各执行一次（每次 diff 需当前真实状态）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    fake.setImpl(async (_cwd, command) =>
      command === 'status' ? { stdout: '', stderr: '', exitCode: 0 } : { stdout: '', stderr: '', exitCode: 0 },
    )

    await svc.snapshotStatus('/repo')
    await svc.snapshotStatus('/repo')
    expect(fake.countOf('status')).toBe(2)
  })

  it('解析 XY 码为 4 态 status（untracked 折叠为 added，与 reconciler 基线一致）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    fake.setImpl(async (_cwd, command) =>
      command === 'status'
        ? { stdout: ' M src/a.ts\n?? new.txt\nD  gone.ts\n', stderr: '', exitCode: 0 }
        : { stdout: '', stderr: '', exitCode: 0 },
    )

    const snapshot = await svc.snapshotStatus('/repo')
    expect(snapshot?.get('src/a.ts')).toBe('modified')
    expect(snapshot?.get('new.txt')).toBe('added')
    expect(snapshot?.get('gone.ts')).toBe('deleted')
    expect(snapshot?.size).toBe(3)
  })

  it('非仓库负缓存：首次失败后 60s 内零 spawn（snapshotStatus / numstat 同享 cwd 级判定）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    fake.setImpl(async (_cwd, command) =>
      command === 'status' || command === 'diff'
        ? { stdout: '', stderr: NOT_REPO_STDERR, exitCode: 128 }
        : { stdout: '', stderr: '', exitCode: 0 },
    )

    expect(await svc.snapshotStatus('/not-repo')).toBeNull()
    expect(await svc.snapshotStatus('/not-repo')).toBeNull()
    expect(await svc.numstat('/not-repo')).toBeNull()
    expect(fake.calls).toHaveLength(1) // 仅首次探测，后续全部负缓存命中

    vi.advanceTimersByTime(59_999)
    expect(await svc.snapshotStatus('/not-repo')).toBeNull()
    expect(fake.calls).toHaveLength(1)

    vi.advanceTimersByTime(1) // 累计 60s，负缓存过期 → 重新探测
    expect(await svc.snapshotStatus('/not-repo')).toBeNull()
    expect(fake.calls).toHaveLength(2)
  })

  it('force 绕过负缓存强制重探', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    fake.setImpl(async () => ({ stdout: '', stderr: NOT_REPO_STDERR, exitCode: 128 }))

    await svc.snapshotStatus('/not-repo')
    expect(fake.calls).toHaveLength(1)
    await svc.snapshotStatus('/not-repo', { force: true })
    expect(fake.calls).toHaveLength(2)
  })

  it('force 重探成功后清负缓存：后续非 force 调用重新执行而非命中负缓存（Fix-4）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)

    // ① 误判为非仓库（负缓存写入）
    fake.setImpl(async () => ({ stdout: '', stderr: NOT_REPO_STDERR, exitCode: 128 }))
    expect(await svc.snapshotStatus('/becomes-repo')).toBeNull()
    expect(fake.calls).toHaveLength(1)

    // ② 目录变为仓库后 force 重探成功 → 应清负缓存
    fake.setImpl(async () => ({ stdout: ' M a.ts\n', stderr: '', exitCode: 0 }))
    const forced = await svc.snapshotStatus('/becomes-repo', { force: true })
    expect(forced?.get('a.ts')).toBe('modified')
    expect(fake.calls).toHaveLength(2)

    // ③ 非 force 调用不命中旧负缓存（清了才走执行；没清会直接返回 null 零 spawn）
    const after = await svc.snapshotStatus('/becomes-repo')
    expect(after?.get('a.ts')).toBe('modified')
    expect(fake.calls).toHaveLength(3)
  })

  it('瞬态失败（非「not a repository」的退出失败）不写负缓存：下次仍重试', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    fake.setImpl(async () => ({ stdout: '', stderr: 'fatal: unable to access', exitCode: 128 }))

    expect(await svc.snapshotStatus('/repo')).toBeNull()
    expect(await svc.snapshotStatus('/repo')).toBeNull()
    expect(fake.calls).toHaveLength(2)
  })

  it('stderr 含同文案但 exitCode 非 128 → 不写负缓存（Fix-2：排除 wrapper 等非 git fatal 形态）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    fake.setImpl(async () => ({ stdout: '', stderr: NOT_REPO_STDERR, exitCode: 1 }))

    expect(await svc.snapshotStatus('/repo')).toBeNull()
    expect(await svc.snapshotStatus('/repo')).toBeNull()
    expect(fake.calls).toHaveLength(2) // 每次都重试 = 未写负缓存
  })

  it('git 不可用 / 超时（GitExecutorError）→ null 且不写负缓存', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    fake.setImpl(async () => {
      throw new GitExecutorError('timeout', '执行超时')
    })

    expect(await svc.snapshotStatus('/repo')).toBeNull()
    expect(await svc.snapshotStatus('/repo')).toBeNull()
    expect(fake.calls).toHaveLength(2)
  })
})

describe('GitStateService.numstat', () => {
  /** 标准 mock：仓库 status / numstat / branch 三命令的典型输出。 */
  function stubRepo(fake: ReturnType<typeof createFakeExecutor>) {
    fake.setImpl(async (_cwd, command) => {
      if (command === 'status') {
        return { stdout: '## main...origin/main\0 M src/a.ts\0?? new.txt\0', stderr: '', exitCode: 0 }
      }
      if (command === 'diff') {
        return { stdout: '3\t1\tsrc/a.ts\n', stderr: '', exitCode: 0 }
      }
      return { stdout: 'feat-x\nmain\n', stderr: '', exitCode: 0 } // branch --list
    })
  }

  it('解析 numstat 为 path → 条目 Map（二进制 `-` 条目保留 undefined，lossless）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    fake.setImpl(async (_cwd, command) =>
      command === 'diff'
        ? { stdout: '1\t2\tsrc/a.ts\n-\t-\tbin.dat\n', stderr: '', exitCode: 0 }
        : { stdout: '', stderr: '', exitCode: 0 },
    )

    const map = await svc.numstat('/repo')
    expect(map?.get('src/a.ts')).toEqual({ add: 1, del: 2, path: 'src/a.ts' })
    expect(map?.get('bin.dat')).toEqual({ add: undefined, del: undefined, path: 'bin.dat' })
    expect(map?.size).toBe(2)
  })

  it('同 cwd 并发请求共享一次执行（in-flight 去重）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)

    let releaseExec: ((res: GitExecutorResult) => void) | undefined
    fake.setImpl(
      () =>
        new Promise<GitExecutorResult>((resolve) => {
          releaseExec = resolve
        }),
    )

    const p1 = svc.numstat('/repo')
    const p2 = svc.numstat('/repo')
    await flush()
    expect(fake.calls).toHaveLength(1)
    releaseExec?.({ stdout: '1\t2\ta.ts\n', stderr: '', exitCode: 0 })
    await Promise.all([p1, p2])
    expect(fake.calls).toHaveLength(1)
  })

  it('numstat 失败 → null（调用方走 writeContents 回退，现状语义）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    fake.setImpl(async () => ({ stdout: '', stderr: 'fatal: bad object HEAD', exitCode: 128 }))

    expect(await svc.numstat('/repo')).toBeNull()
  })

  it('聚合 status + numstat + branch，返回形状与 git-service.getStatus 现状一致', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    stubRepo(fake)

    const result = await svc.getStatus('sid-1', '/repo')
    expect(result.isRepo).toBe(true)
    expect(result.sessionId).toBe('sid-1')
    expect(result.branch).toBe('main')
    expect(result.branches).toEqual(['feat-x', 'main'])
    expect(result.stats).toEqual({ add: 3, del: 1 })
    expect(result.files).toHaveLength(2)
    expect(result.files[0]).toMatchObject({ path: 'src/a.ts', status: 'modified', additions: 3, deletions: 1 })
    // untracked 无 numstat → 无行数字段（前端降级展示）
    expect(result.files[1]).toMatchObject({ path: 'new.txt', status: 'untracked' })
    expect(result.files[1]).not.toHaveProperty('additions')
    // -uall 展开参数 + 8000ms 超时（D3-1：getStatus 沿用 git-executor 默认）
    const statusCall = fake.calls.find((c) => c.command === 'status')
    expect(statusCall?.args).toEqual(['--porcelain=v1', '-z', '-b', '--untracked-files=all'])
    expect(statusCall?.timeoutMs).toBe(undefined)
  })

  it('TTL 命中：窗口内二次调用零 spawn；过期后重取', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    stubRepo(fake)

    await svc.getStatus('sid-1', '/repo')
    expect(fake.calls).toHaveLength(3) // status + diff + branch

    const second = await svc.getStatus('sid-1', '/repo')
    expect(fake.calls).toHaveLength(3) // 缓存命中零 spawn
    expect(second.sessionId).toBe('sid-1')

    vi.advanceTimersByTime(2001) // TTL 2000ms 过期
    await svc.getStatus('sid-1', '/repo')
    expect(fake.calls).toHaveLength(6)
  })

  it('缓存键含 sessionId：同 cwd 不同 session 各自执行（D4-3 防跨 session 串扰）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    stubRepo(fake)

    const [a, b] = await Promise.all([
      svc.getStatus('sid-a', '/repo'),
      svc.getStatus('sid-b', '/repo'),
    ])
    expect(a.sessionId).toBe('sid-a')
    expect(b.sessionId).toBe('sid-b')
    expect(fake.calls).toHaveLength(6) // 两 session 各自一组
  })

  it('并发同 key 请求共享一次执行（in-flight 去重）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)

    let releaseExec: ((res: GitExecutorResult) => void) | undefined
    fake.setImpl(
      (_cwd, command) =>
        new Promise<GitExecutorResult>((resolve) => {
          if (command === 'status') {
            releaseExec = resolve
          } else {
            resolve(command === 'diff' ? { stdout: '', stderr: '', exitCode: 0 } : { stdout: '', stderr: '', exitCode: 0 })
          }
        }),
    )

    const p1 = svc.getStatus('sid-1', '/repo')
    const p2 = svc.getStatus('sid-1', '/repo')
    await flush()
    expect(fake.countOf('status')).toBe(1)
    releaseExec?.({ stdout: '## main\0', stderr: '', exitCode: 0 })
    const [r1, r2] = await Promise.all([p1, p2])
    expect(fake.countOf('status')).toBe(1)
    expect(r1).toEqual(r2)
  })

  it('非仓库 → isRepo=false 降级 + 负缓存：二次调用零 spawn', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    fake.setImpl(async (_cwd, command) =>
      command === 'status' ? { stdout: '', stderr: NOT_REPO_STDERR, exitCode: 128 } : { stdout: '', stderr: '', exitCode: 0 },
    )

    const result = await svc.getStatus('sid-1', '/not-repo')
    expect(result.isRepo).toBe(false)
    expect(result.sessionId).toBe('sid-1')
    expect(fake.calls).toHaveLength(1) // status 失败即短路，diff/branch 不执行

    const second = await svc.getStatus('sid-1', '/not-repo')
    expect(second.isRepo).toBe(false)
    expect(fake.calls).toHaveLength(1) // 负缓存命中零 spawn
  })

  it('git 不可用 → 降级 isRepo=false 且不写 TTL 缓存（缓存不因失败写入错误值）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    fake.setImpl(async () => {
      throw new GitExecutorError('git_unavailable', 'git CLI 未安装')
    })

    expect((await svc.getStatus('sid-1', '/repo')).isRepo).toBe(false)
    // 失败结果未缓存：二次调用重新执行（仍是失败，但语义上「不缓存错误值」）
    expect((await svc.getStatus('sid-1', '/repo')).isRepo).toBe(false)
    expect(fake.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('W17 审查 Fix-1：未知异常（非 GitExecutorError）→ 仍降级 isRepo:false，且 console.warn 出声（含 sessionId/cwd）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    fake.setImpl(async () => {
      throw new TypeError('cannot read properties of undefined')
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const result = await svc.getStatus('sid-x', '/repo')
      expect(result.isRepo).toBe(false) // 降级语义保持（不 rethrow）
      expect(result.sessionId).toBe('sid-x')
      expect(warnSpy).toHaveBeenCalledTimes(1) // 但必须出声
      // 出声内容可定位：含 sessionId 与 cwd（错误栈经 console.warn 第二参数透传）
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('sid-x')
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('/repo')
      expect(warnSpy.mock.calls[0]?.[1]).toBeInstanceOf(TypeError)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('W17 审查 Fix-1：GitExecutorError（已知降级路径）→ 静默降级不 warn', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    fake.setImpl(async () => {
      throw new GitExecutorError('timeout', '执行超时')
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect((await svc.getStatus('sid-1', '/repo')).isRepo).toBe(false)
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })

  // ── RT-8#5：git 不可用与「真非仓库」区分（gitUnavailableReason） ──────────

  it('RT8-5-U1: status 链 GitExecutorError（git_unavailable）→ isRepo=false 但携带 gitUnavailableReason（非「非仓库」误导）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    fake.setImpl(async () => {
      throw new GitExecutorError('git_unavailable', 'git binary not found')
    })
    const result = await svc.getStatus('sid-u1', '/repo')
    expect(result.isRepo).toBe(false)
    expect(result.gitUnavailableReason).toContain('git_unavailable')
    expect(result.gitUnavailableReason).toContain('git binary not found')
    expect(result.files).toEqual([])
  })

  it('RT8-5-U2: numstat/branch 任一 rejected（超时）→ 聚合降级携带 gitUnavailableReason（timeout 码透出）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    fake.setImpl(async (_cwd, command) => {
      if (command === 'status') {
        return { stdout: '## main\n', stderr: '', exitCode: 0 }
      }
      throw new GitExecutorError('timeout', '执行超时')
    })
    const result = await svc.getStatus('sid-u2', '/repo')
    expect(result.isRepo).toBe(false)
    expect(result.gitUnavailableReason).toContain('timeout')
  })

  it('RT8-5-U3: 真非仓库（128 + 官方文案）→ 无 gitUnavailableReason（与不可用区分）+ 负缓存生效', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    fake.setImpl(async (_cwd, command) => {
      if (command === 'status') {
        return { stdout: '', stderr: NOT_REPO_STDERR, exitCode: 128 }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    })
    const result = await svc.getStatus('sid-u3', '/repo')
    expect(result.isRepo).toBe(false)
    expect(result.gitUnavailableReason).toBeUndefined()
    // 负缓存：二次调用零 spawn（既有检查保留）
    await svc.getStatus('sid-u3', '/repo')
    expect(fake.countOf('status')).toBe(1)
  })

  it('RT8-5-U4: 未知异常 → gitUnavailableReason 携带 message（isRepo:false 不再伪装「非仓库」）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    fake.setImpl(async () => {
      throw new TypeError('cannot read properties of undefined')
    })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const result = await svc.getStatus('sid-u4', '/repo')
    expect(result.isRepo).toBe(false)
    expect(result.gitUnavailableReason).toContain('cannot read properties of undefined')
    vi.restoreAllMocks()
  })

  it('invalidate 后缓存 miss：下一次 getStatus 重新执行；不影响其他 session', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    stubRepo(fake)

    await svc.getStatus('sid-a', '/repo')
    await svc.getStatus('sid-b', '/repo')
    expect(fake.calls).toHaveLength(6)

    svc.invalidate('sid-a')
    // sid-b 的缓存不受影响（零新 spawn）
    await svc.getStatus('sid-b', '/repo')
    expect(fake.calls).toHaveLength(6)
    // sid-a 缓存已失效（重新执行一组）
    await svc.getStatus('sid-a', '/repo')
    expect(fake.calls).toHaveLength(9)
  })

  it('invalidate 与在途执行的竞态：执行中被失效的执行完成后不回写缓存（旧值不复活）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)

    let releaseStatus: ((res: GitExecutorResult) => void) | undefined
    fake.setImpl(
      (_cwd, command) =>
        new Promise<GitExecutorResult>((resolve) => {
          if (command === 'status') {
            releaseStatus = resolve
          } else {
            resolve({ stdout: '', stderr: '', exitCode: 0 })
          }
        }),
    )

    const inflight = svc.getStatus('sid-1', '/repo')
    await flush()
    // 执行飞行中触发失效（模拟写操作在读取过程中完成）
    svc.invalidate('sid-1')
    releaseStatus?.({ stdout: '## main\0 M a.ts\0', stderr: '', exitCode: 0 })
    const stale = await inflight
    expect(stale.isRepo).toBe(true) // 发起于失效前的调用方仍拿到结果（promise 语义）

    // 恢复立即返回的实现（deferred 版会让第二个 getStatus 永久挂起）
    fake.setImpl(async (_cwd, command) =>
      command === 'status'
        ? { stdout: '## main\0 M a.ts\0', stderr: '', exitCode: 0 }
        : { stdout: '', stderr: '', exitCode: 0 },
    )
    // 失效后旧值未回写缓存：新调用重新执行而非命中旧值
    const callsBefore = fake.calls.length
    const fresh = await svc.getStatus('sid-1', '/repo')
    expect(fake.calls.length).toBeGreaterThan(callsBefore)
    expect(fresh.isRepo).toBe(true)
  })

  it('invalidateByCwd（perf W17）：清同 cwd 全部 session 的缓存，其他 cwd 不受影响', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    stubRepo(fake)

    await svc.getStatus('sid-a', '/repo')
    await svc.getStatus('sid-b', '/repo')
    await svc.getStatus('sid-c', '/other')
    expect(fake.calls).toHaveLength(9) // 3 组聚合

    // session-less 写操作（checkoutCwd）按 cwd 失效
    svc.invalidateByCwd('/repo')
    await svc.getStatus('sid-c', '/other')
    expect(fake.calls).toHaveLength(9) // 其他 cwd 缓存不受影响

    await svc.getStatus('sid-a', '/repo')
    await svc.getStatus('sid-b', '/repo')
    expect(fake.calls).toHaveLength(15) // /repo 两 session 均重新执行
  })

  it('微项 8（perf W17）单趟解析边界：二进制/半二进制行不进 per-file，聚合只计数字列（parseNumstat 薄包装删除后的等价行为锚点，W17 审查 Fix-5）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    // numstat 输出：正常条目 + 全二进制（- -）+ 半二进制（add 有 del -）
    fake.setImpl(async (_cwd, command) => {
      if (command === 'status') {
        return { stdout: '## main\0 M a.ts\0 M bin.dat\0 M mixed.bin\0', stderr: '', exitCode: 0 }
      }
      if (command === 'diff') {
        return { stdout: '3\t1\ta.ts\n-\t-\tbin.dat\n5\t-\tmixed.bin\n', stderr: '', exitCode: 0 }
      }
      return { stdout: 'main\n', stderr: '', exitCode: 0 }
    })

    const result = await svc.getStatus('sid-1', '/repo')
    // 聚合：a.ts 全计；bin.dat 全跳过；mixed.bin 只计 add（del undefined 独立跳过）
    expect(result.stats).toEqual({ add: 8, del: 1 })
    // per-file：双值均数字才收录（bin.dat / mixed.bin 不进 Map → 行数字段保持 undefined）
    expect(result.files.find((f) => f.path === 'a.ts')).toMatchObject({ additions: 3, deletions: 1 })
    expect(result.files.find((f) => f.path === 'bin.dat')?.additions).toBeUndefined()
    expect(result.files.find((f) => f.path === 'mixed.bin')?.additions).toBeUndefined()
  })

  it('TTL 过期重写不增长 statusCache（Fix-3：TTL miss 即删，重写不产生重复滞留条目）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    stubRepo(fake)

    await svc.getStatus('sid-1', '/repo')
    await svc.getStatus('sid-2', '/repo')
    expect(statusCacheOf(svc).size).toBe(2)

    vi.advanceTimersByTime(2001) // 双双过期
    // 只重查 sid-1：其旧条目应被「过期即删」清掉再重写，size 不变
    await svc.getStatus('sid-1', '/repo')
    expect(statusCacheOf(svc).size).toBe(2)
  })

  it('超帽驱逐最老写入条目，过期重写移位后驱逐序仍正确（Fix-3：容量帽 oldest-insert）', async () => {
    const fake = createFakeExecutor()
    const svc = new GitStateService({
      executor: fake.executor,
      repoObserver: makeStubObserver(),
      statusTtlMs: 2000,
      notRepoTtlMs: 60_000,
      statusCacheMaxSize: 2,
    })
    stubRepo(fake)

    await svc.getStatus('sid-1', '/repo') // 写 key1 → Map 序 [key1]
    await svc.getStatus('sid-2', '/repo') // 写 key2 → Map 序 [key1, key2]（帽满）
    expect(statusCacheOf(svc).size).toBe(2)

    vi.advanceTimersByTime(2001) // key1/key2 过期
    await svc.getStatus('sid-1', '/repo') // key1 TTL miss 即删 + 尾部重写 → Map 序 [key2, key1]
    expect(fake.calls).toHaveLength(9) // 3 组执行（3+3+3）

    await svc.getStatus('sid-3', '/repo') // 帽满驱逐 first key = key2（最旧写入）
    expect(fake.calls).toHaveLength(12)

    // key1 刚重写（TTL 窗口内）应命中缓存零 spawn；key2 已被驱逐应重新执行
    await svc.getStatus('sid-1', '/repo')
    expect(fake.calls).toHaveLength(12) // key1 命中
    await svc.getStatus('sid-2', '/repo')
    expect(fake.calls).toHaveLength(15) // key2 被驱逐后重执行
    expect(statusCacheOf(svc).size).toBe(2)
  })
})

describe('GitStateService repo 观测器（缓存治理批 4 U10）', () => {
  /** 计数 resolver：每次解析记录 cwd（行为式断言观测器缓存的命中/失效）。 */
  function createCountingResolver() {
    const calls: string[] = []
    return {
      calls,
      resolver: {
        resolve(cwd: string) {
          calls.push(cwd)
          return { branch: 'main', isWorktree: false, isBare: false, gitDir: '/repo/.git', headPath: '/repo/.git/HEAD' }
        },
      },
    }
  }

  it('readObservation 走观测器缓存：同 cwd 二次读取命中（IGitRepoObserver service 面，门面经此共享单源）', () => {
    const fake = createFakeExecutor()
    const { resolver, calls } = createCountingResolver()
    const svc = new GitStateService({ executor: fake.executor, repoObserver: new GitRepoObserver({ resolver }) })

    svc.readObservation('/repo')
    svc.readObservation('/repo')
    expect(calls).toEqual(['/repo'])
  })

  it('invalidateByCwd 同步打观测器单点：观测条目被失效，下一次读取重新解析（旧 gitInfoCache 无写失效通道，结构性补齐）', () => {
    const fake = createFakeExecutor()
    const { resolver, calls } = createCountingResolver()
    const svc = new GitStateService({ executor: fake.executor, repoObserver: new GitRepoObserver({ resolver }) })

    svc.readObservation('/repo')
    svc.invalidateByCwd('/repo')
    svc.readObservation('/repo')
    expect(calls).toEqual(['/repo', '/repo'])
  })

  it('pruneCache 委托观测器收缩：空活跃集合清空后重新解析', () => {
    const fake = createFakeExecutor()
    const { resolver, calls } = createCountingResolver()
    const svc = new GitStateService({ executor: fake.executor, repoObserver: new GitRepoObserver({ resolver }) })

    svc.readObservation('/repo')
    svc.pruneCache(new Set<string>())
    svc.readObservation('/repo')
    expect(calls).toEqual(['/repo', '/repo'])
  })

  it('invalidate(sessionId) 不触观测器（sessionId 键无 cwd 可定位，观测器条目由 TTL 收敛）', () => {
    const fake = createFakeExecutor()
    const { resolver, calls } = createCountingResolver()
    const svc = new GitStateService({ executor: fake.executor, repoObserver: new GitRepoObserver({ resolver }) })

    svc.readObservation('/repo')
    svc.invalidate('sid-1')
    svc.readObservation('/repo')
    expect(calls).toEqual(['/repo'])
  })
})

/**
 * 失效链（realtime-file-refresh F7 / E10 / G5）：file:changed 帧 → 组合根 invalidateByCwd → 变更集失效；
 * 在途 getStatus 期间到达的失效不丢失（dead 标记防旧值复活）；曾为仓库的 cwd 丢失 .git 显式不可用。
 */
describe('GitStateService 失效链（realtime-file-refresh F7 / G5）', () => {
  const REPO_STATUS = '## main\0 M a.ts\0'
  const REPO_STATUS_WITH_EXTERNAL = '## main\0 M a.ts\0?? external.txt\0'

  it('invalidateByCwd 在 getStatus 在途期间到达：在途旧结果不回写缓存；重拉读到外部改动后的新状态（在途失效不丢失）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    fake.setImpl(async (_cwd, command) =>
      command === 'status' ? { stdout: REPO_STATUS, stderr: '', exitCode: 0 } : { stdout: '', stderr: '', exitCode: 0 },
    )
    // 播种缓存（面板此前已拉到状态）
    const seeded = await svc.getStatus('sid-1', '/repo')
    expect(seeded.files.map((f) => f.path)).toEqual(['a.ts'])

    let phase: 'old' | 'new' = 'old'
    let releaseStatus: ((res: GitExecutorResult) => void) | undefined
    fake.setImpl((_cwd, command) => {
      if (command !== 'status') return Promise.resolve({ stdout: '', stderr: '', exitCode: 0 })
      if (phase === 'old') {
        return new Promise<GitExecutorResult>((resolve) => { releaseStatus = resolve })
      }
      return Promise.resolve({ stdout: REPO_STATUS_WITH_EXTERNAL, stderr: '', exitCode: 0 })
    })

    vi.advanceTimersByTime(2001) // 越过 TTL，发起一次在途 getStatus
    const inflight = svc.getStatus('sid-1', '/repo')
    await flush()
    expect(fake.countOf('status')).toBe(2) // 播种 1 + 在途 1

    // 在途期间 file:changed 帧到达 → 组合根调 invalidateByCwd（覆盖该 cwd 全部 session）
    svc.invalidateByCwd('/repo')
    // 在途旧结果落定（外部改动前发起）：调用方仍拿到结果，但不得回写缓存
    phase = 'new'
    releaseStatus?.({ stdout: REPO_STATUS, stderr: '', exitCode: 0 })
    const stale = await inflight
    expect(stale.files.map((f) => f.path)).toEqual(['a.ts'])

    // 尾随重拉重新执行（未命中缓存、未复用在途死条目）→ 外部改动可见
    const fresh = await svc.getStatus('sid-1', '/repo')
    expect(fresh.files.map((f) => f.path).sort()).toEqual(['a.ts', 'external.txt'])
    expect(fake.countOf('status')).toBe(3)
  })

  it('invalidateByCwd 清非仓库负缓存：.git 出现（file:changed 失效边沿）后重新探测并收敛为仓库（不残留 60s 陈旧）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    let repo = false
    fake.setImpl(async (_cwd, command) => {
      if (!repo) return { stdout: '', stderr: NOT_REPO_STDERR, exitCode: 128 }
      if (command === 'status') return { stdout: REPO_STATUS, stderr: '', exitCode: 0 }
      return { stdout: '', stderr: '', exitCode: 0 }
    })

    const first = await svc.getStatus('sid-1', '/repo')
    expect(first.isRepo).toBe(false)
    expect(first.gitUnavailableReason).toBeUndefined()
    expect(fake.countOf('status')).toBe(1)
    // 负缓存命中：二次调用零 spawn
    await svc.getStatus('sid-1', '/repo')
    expect(fake.countOf('status')).toBe(1)

    // `.git` 创建（fs 事件 → 组合根 invalidateByCwd）→ 负缓存清 → 下一次重拉重新探测
    repo = true
    svc.invalidateByCwd('/repo')
    const fresh = await svc.getStatus('sid-1', '/repo')
    expect(fresh.isRepo).toBe(true)
    expect(fresh.files.map((f) => f.path)).toEqual(['a.ts'])
    expect(fake.countOf('status')).toBe(2)
  })

  it('已知仓库丢失 .git（cwd 变非仓库）：显式不可用（not_a_repo），不写负缓存；.git 恢复后立即可读（G5）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    let state: 'repo' | 'gone' = 'repo'
    fake.setImpl(async (_cwd, command) => {
      if (state === 'gone') return { stdout: '', stderr: NOT_REPO_STDERR, exitCode: 128 }
      if (command === 'status') return { stdout: REPO_STATUS, stderr: '', exitCode: 0 }
      return { stdout: '', stderr: '', exitCode: 0 }
    })

    const initial = await svc.getStatus('sid-1', '/repo')
    expect(initial.isRepo).toBe(true)

    // .git 被改名 → fs 事件失效 → 重拉
    state = 'gone'
    svc.invalidateByCwd('/repo')
    const lost = await svc.getStatus('sid-1', '/repo')
    expect(lost.isRepo).toBe(false)
    expect(lost.gitUnavailableReason).toContain('not_a_repo')
    const statusCallsAfterLost = fake.countOf('status')

    // 外部再改文件 → 又一次失效边沿 → 仍显式不可用（未写负缓存，每次都重探）
    svc.invalidateByCwd('/repo')
    const lostAgain = await svc.getStatus('sid-1', '/repo')
    expect(lostAgain.gitUnavailableReason).toContain('not_a_repo')
    expect(fake.countOf('status')).toBe(statusCallsAfterLost + 1)

    // .git 恢复 → fs 事件失效 → 立即回到仓库态（无 60s 负缓存陈旧窗）
    state = 'repo'
    svc.invalidateByCwd('/repo')
    const recovered = await svc.getStatus('sid-1', '/repo')
    expect(recovered.isRepo).toBe(true)
    expect(recovered.gitUnavailableReason).toBeUndefined()
  })

  it('从未是仓库的 cwd 经 invalidateByCwd 重探仍静默降级（isRepo=false 无 reason），不进「仓库丢失」分支', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    fake.setImpl(async (_cwd, command) =>
      command === 'status' ? { stdout: '', stderr: NOT_REPO_STDERR, exitCode: 128 } : { stdout: '', stderr: '', exitCode: 0 },
    )
    const first = await svc.getStatus('sid-1', '/plain-dir')
    expect(first.isRepo).toBe(false)
    expect(first.gitUnavailableReason).toBeUndefined()

    svc.invalidateByCwd('/plain-dir')
    const again = await svc.getStatus('sid-1', '/plain-dir')
    expect(again.isRepo).toBe(false)
    expect(again.gitUnavailableReason).toBeUndefined()
    expect(fake.countOf('status')).toBe(2)
  })

  it('locale 化 stderr（zh「致命错误：不是 git 仓库」）：已知仓库丢失 .git 仍显式不可用（判据不依赖英文正则）', async () => {
    const fake = createFakeExecutor()
    const svc = createService(fake.executor)
    const ZH_NOT_REPO_STDERR = '致命错误：不是 git 仓库（或者任何父目录）：.git'
    let state: 'repo' | 'gone' = 'repo'
    fake.setImpl(async (_cwd, command) => {
      if (state === 'gone') return { stdout: '', stderr: ZH_NOT_REPO_STDERR, exitCode: 128 }
      if (command === 'status') return { stdout: REPO_STATUS, stderr: '', exitCode: 0 }
      return { stdout: '', stderr: '', exitCode: 0 }
    })
    expect((await svc.getStatus('sid-1', '/repo')).isRepo).toBe(true)

    state = 'gone'
    svc.invalidateByCwd('/repo')
    const lost = await svc.getStatus('sid-1', '/repo')
    expect(lost.isRepo).toBe(false)
    expect(lost.gitUnavailableReason).toContain('not_a_repo')

    // 恢复
    state = 'repo'
    svc.invalidateByCwd('/repo')
    expect((await svc.getStatus('sid-1', '/repo')).isRepo).toBe(true)
  })
})

// ════════════════ 来源: test/git-panel-invalidation.test.ts（test-growth 并簇）════════════════

/**
 * git 面失效刷新链单测（realtime-file-refresh gitpanel 枝 F7 / G3 G4 G5）：真实链条
 * GitMessageHandler → GitService → GitStateService（executor 用 fake，不真 spawn git）。
 *
 * 锁定契约：
 * - stage / commit RPC 在途期间到达的 cwd 失效（file:changed → 组合根 invalidateByCwd）不丢失：


 * - 在途 getStatus 被 invalidateByCwd 标 dead：发起方拿到本次结果，但旧值不回写缓存；
 *   下一次 status 重新执行并收敛到最新（后续重拉不读死条目/陈旧缓存）
 * - 已知仓库丢失 .git（cwd 变非仓库）：git.status reply 携带 gitUnavailableReason（not_a_repo），
 *   前端据此显示 git-unavailable；恢复后（.git 回来）同一 session 立即回到 isRepo=true
 * - .git/index 等 .git 内非 lock 路径的失效由组合根统一走 invalidateByCwd（此处直接以该方法模拟帧到达）
 */

const GI_NOT_REPO_STDERR = 'fatal: not a git repository (or any of the parent directories): .git'
const GI_REPO_STATUS_OLD = '## main\0 M tracked.txt\0'
const GI_REPO_STATUS_WITH_EXTERNAL = '## main\0 M tracked.txt\0?? external.txt\0'
const GI_WS = {} as never

const giStubObserver = {
  readObservation: () => { throw new Error('stub observer 不应被调用') },
  pruneCache: () => {},
  invalidateCwd: () => {},
} as unknown as GitRepoObserver

type GiReply = { id: string | undefined; type: string; payload: Record<string, unknown> }

function giMsg(type: string, payload: Record<string, unknown>, id = 'm1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}

const giFlush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

/** 装配真实链条（handler → service → state），返回 fake executor 与 reply 捕获。 */
function giBuildChain() {
  let statusOutput = GI_REPO_STATUS_OLD
  let notRepo = false
  let addImpl: () => Promise<GitExecutorResult> = async () => ({ stdout: '', stderr: '', exitCode: 0 })
  let commitImpl: () => Promise<GitExecutorResult> = async () => ({ stdout: '', stderr: '', exitCode: 0 })
  let statusImpl: (() => Promise<GitExecutorResult>) | null = null

  const calls: GitCommand[] = []
  const exec = vi.fn(
    async (_cwd: string, command: GitCommand, _args: string[] = []): Promise<GitExecutorResult> => {
      calls.push(command)
      if (command === 'status') {
        if (statusImpl) return statusImpl()
        if (notRepo) return { stdout: '', stderr: GI_NOT_REPO_STDERR, exitCode: 128 }
        return { stdout: statusOutput, stderr: '', exitCode: 0 }
      }
      if (command === 'add') return addImpl()
      if (command === 'commit') return commitImpl()
      return { stdout: '', stderr: '', exitCode: 0 }
    },
  )
  const executor: IGitExecutor = { exec }
  const stateService = new GitStateService({ executor, repoObserver: giStubObserver, statusTtlMs: 60_000 })
  const sessionService = { getSummary: () => ({ cwd: '/repo' }) }
  const gitService = new GitService({
    sessionService: sessionService as unknown as ConstructorParameters<typeof GitService>[0]['sessionService'],
    executor,
    stateService,
  })
  const replies: GiReply[] = []
  const handler = new GitMessageHandler({
    send: vi.fn(),
    sendError: vi.fn(),
    reply: (_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
      replies.push({ id, type, payload })
    },
    sessionService: sessionService as unknown as ConstructorParameters<typeof GitMessageHandler>[0]['sessionService'],
    gitService,
    broadcastChangeSetInvalidated: vi.fn(),
  } as unknown as ConstructorParameters<typeof GitMessageHandler>[0])

  return {
    handler,
    stateService,
    exec,
    replies,
    calls,
    setStatusOutput(next: string) { statusOutput = next },
    setNotRepo(next: boolean) { notRepo = next },
    setAddImpl(next: () => Promise<GitExecutorResult>) { addImpl = next },
    setCommitImpl(next: () => Promise<GitExecutorResult>) { commitImpl = next },
    setStatusImpl(next: (() => Promise<GitExecutorResult>) | null) { statusImpl = next },
    lastStatusReply(): Record<string, unknown> {
      const hit = [...replies].reverse().find((r) => r.type === 'git.status:result')
      if (!hit) throw new Error('没有 git.status:result 回复')
      return hit.payload
    },
  }
}

describe('git 面失效刷新链（realtime-file-refresh F7 / G3 G4 G5）', () => {
  // 本 describe 的用例（含在途门控）按真实定时器编写（原 git-panel-invalidation.test.ts
  // 独立文件形态，无 fake timers）；文件级 beforeEach 开 fake timers 供上方 TTL 用例——
  // 在此恢复真实时钟，否则 giFlush 的 setTimeout(0) 永不触发（5s 超时）。
  beforeEach(() => {
    vi.useRealTimers()
  })

  it('stage 在途期间外部改动 + invalidateByCwd 到达：操作收尾的 status 重拉读到外部改动（不命中操作前缓存）', async () => {
    const chain = giBuildChain()
    // 预热：操作前面板已拉到旧状态（只有 tracked.txt）
    await chain.handler.handleGitMessage(giMsg('git.status', { sessionId: 's1' }), GI_WS)
    expect((chain.lastStatusReply().files as { path: string }[]).map((f) => f.path)).toEqual(['tracked.txt'])

    let releaseAdd: ((r: GitExecutorResult) => void) | undefined
    chain.setAddImpl(() => new Promise<GitExecutorResult>((resolve) => { releaseAdd = resolve }))

    const stagePromise = chain.handler.handleGitMessage(giMsg('git.stage', { sessionId: 's1' }, 'st1'), GI_WS)
    await giFlush()
    expect(chain.calls).toContain('add') // git.stage RPC 在途（add 已发出未返回）

    // 在途期间：外部改文件（新状态含 external.txt）+ 组合根因 file:changed 帧调 invalidateByCwd
    chain.setStatusOutput(GI_REPO_STATUS_WITH_EXTERNAL)
    chain.stateService.invalidateByCwd('/repo')

    releaseAdd?.({ stdout: '', stderr: '', exitCode: 0 })
    await stagePromise
    expect(chain.replies.find((r) => r.id === 'st1')).toMatchObject({ type: 'message.status', payload: { status: 'staged' } })

    // 操作收尾重拉（renderer runOp 的 post-op git.status）：必须包含外部改动
    await chain.handler.handleGitMessage(giMsg('git.status', { sessionId: 's1' }, 'st2'), GI_WS)
    expect((chain.lastStatusReply().files as { path: string }[]).map((f) => f.path).sort()).toEqual([
      'external.txt',
      'tracked.txt',
    ])
  })

  it('commit 在途期间外部新建文件 + invalidateByCwd 到达：操作完成后 git.status 回报未跟踪新文件（G4 形状）', async () => {
    const chain = giBuildChain()
    await chain.handler.handleGitMessage(giMsg('git.status', { sessionId: 's1' }), GI_WS)
    expect((chain.lastStatusReply().files as { path: string }[]).map((f) => f.path)).toEqual(['tracked.txt'])

    let releaseCommit: ((r: GitExecutorResult) => void) | undefined
    chain.setCommitImpl(() => new Promise<GitExecutorResult>((resolve) => { releaseCommit = resolve }))

    const commitPromise = chain.handler.handleGitMessage(
      giMsg('git.commit', { sessionId: 's1', message: 'rt: test commit' }, 'cm1'),
      GI_WS,
    )
    await giFlush()
    expect(chain.calls).toContain('commit') // commit RPC 在途

    // 在途期间外部新建文件 + fs 事件失效
    chain.setStatusOutput('## main\0?? created-during-commit.txt\0')
    chain.stateService.invalidateByCwd('/repo')

    releaseCommit?.({ stdout: '', stderr: '', exitCode: 0 })
    await commitPromise
    expect(chain.replies.find((r) => r.id === 'cm1')).toMatchObject({ type: 'message.status', payload: { status: 'committed' } })

    await chain.handler.handleGitMessage(giMsg('git.status', { sessionId: 's1' }, 'st2'), GI_WS)
    const payload = chain.lastStatusReply()
    expect(payload.isRepo).toBe(true)
    expect((payload.files as { path: string; status: string }[])).toEqual([
      expect.objectContaining({ path: 'created-during-commit.txt', status: 'untracked' }),
    ])
  })

  it('在途 getStatus 被 invalidateByCwd 标 dead：本次调用拿到旧结果、旧值不回写缓存；下一次 status 重跑得新状态', async () => {
    const chain = giBuildChain()
    let releaseOld: ((r: GitExecutorResult) => void) | undefined
    chain.setStatusImpl(() => new Promise<GitExecutorResult>((resolve) => { releaseOld = resolve }))

    const inflight = chain.handler.handleGitMessage(giMsg('git.status', { sessionId: 's1' }, 'st-old'), GI_WS)
    await giFlush()
    // 在途期间外部改动 + 失效边沿到达
    chain.setStatusImpl(null)
    chain.setStatusOutput(GI_REPO_STATUS_WITH_EXTERNAL)
    chain.stateService.invalidateByCwd('/repo')

    releaseOld?.({ stdout: GI_REPO_STATUS_OLD, stderr: '', exitCode: 0 })
    await inflight
    expect((chain.lastStatusReply().files as { path: string }[]).map((f) => f.path)).toEqual(['tracked.txt'])

    // 下一次重拉重新执行（不命中陈旧缓存 / 不复用已判死的在途条目）
    await chain.handler.handleGitMessage(giMsg('git.status', { sessionId: 's1' }, 'st-new'), GI_WS)
    expect((chain.lastStatusReply().files as { path: string }[]).map((f) => f.path).sort()).toEqual([
      'external.txt',
      'tracked.txt',
    ])
  })

  it('已知仓库丢 .git（cwd 变非仓库）：git.status 回报 gitUnavailableReason（not_a_repo）；恢复后同一 session 立即回到 isRepo=true（G5）', async () => {
    const chain = giBuildChain()
    await chain.handler.handleGitMessage(giMsg('git.status', { sessionId: 's1' }), GI_WS)
    expect(chain.lastStatusReply().isRepo).toBe(true)

    // `.git` 改名（cwd 变非仓库）+ 失效边沿 → 显式不可用提示（不是静默 isRepo=false 空态）
    chain.setNotRepo(true)
    chain.stateService.invalidateByCwd('/repo')
    await chain.handler.handleGitMessage(giMsg('git.status', { sessionId: 's1' }, 'st-lost'), GI_WS)
    const lost = chain.lastStatusReply()
    expect(lost.isRepo).toBe(false)
    expect(String(lost.gitUnavailableReason)).toContain('not_a_repo')
    expect(Array.isArray(lost.files)).toBe(true)

    // `.git` 恢复 → 失效边沿 → 立即回到正常变更集（无负缓存陈旧窗）
    chain.setNotRepo(false)
    chain.setStatusOutput(GI_REPO_STATUS_WITH_EXTERNAL)
    chain.stateService.invalidateByCwd('/repo')
    await chain.handler.handleGitMessage(giMsg('git.status', { sessionId: 's1' }, 'st-back'), GI_WS)
    const back = chain.lastStatusReply()
    expect(back.isRepo).toBe(true)
    expect(back.gitUnavailableReason).toBeUndefined()
    expect((back.files as { path: string }[]).map((f) => f.path).sort()).toEqual(['external.txt', 'tracked.txt'])
  })
})



// ======================================================================
// ← test/new-task/new-task-bundle.test.ts
// ======================================================================


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← test/new-task/git-message-handler.test.ts
// ======================================================================

/** stub 观测器：用例不触观测器链，仅满足 GitStateService 必选依赖（类型收窄）。 */
const stubObserver = {
  readObservation: () => { throw new Error('stub observer 不应被调用') },
  pruneCache: () => {},
  invalidateCwd: () => {},
} as unknown as GitRepoObserver


interface Captured {
  replies: { id: string | undefined; type: string; payload: Record<string, unknown> }[]
  errors: { id: string | undefined; code: string; message: string; details?: Record<string, unknown> }[]
}


/** 写操作方法的可编程实现（默认全部 resolve——成功路径）。 */
interface GitImpls { // oe-exempt:20261224:test:测试内 fixture 形态类型（单实现为当前测试形态，非生产扩展点）
  checkout?: ReturnType<typeof vi.fn>
  createBranch?: ReturnType<typeof vi.fn>
  commit?: ReturnType<typeof vi.fn>
  stage?: ReturnType<typeof vi.fn>
  unstage?: ReturnType<typeof vi.fn>
  checkoutByCwd?: ReturnType<typeof vi.fn>
  getFileDiff?: ReturnType<typeof vi.fn>
}


function makeHandler(impls: GitImpls = {}) {
  const cap: Captured = { replies: [], errors: [] }
  /** 捕获 broadcastChangeSetInvalidated 调用（D5 重构：commit 后广播） */
  const invalidations: { sessionId: string; reason: 'committed' }[] = []
  /**
   * W17 审查 Fix-4：暴露 reply 原始 mock——cap.replies 只记内容不记调用序，
   * 「invalidate 在 reply 前」需 invocationCallOrder（全局单调递增）断言。
   */
  const reply = vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
    cap.replies.push({ id, type, payload })
  })
  /** W17 审查 Fix-2：checkout 失效需经 getSummary 解析 cwd，暴露 mock 供用例编程返回值 */
  const sessionService = { getSummary: vi.fn() }
  const gitService = {
    getStatus: vi.fn(),
    stage: impls.stage ?? vi.fn().mockResolvedValue(undefined),
    unstage: impls.unstage ?? vi.fn().mockResolvedValue(undefined),
    commit: impls.commit ?? vi.fn().mockResolvedValue(undefined),
    checkout: impls.checkout ?? vi.fn().mockResolvedValue(undefined),
    checkoutByCwd: impls.checkoutByCwd ?? vi.fn().mockResolvedValue(undefined),
    createBranch: impls.createBranch ?? vi.fn().mockResolvedValue(undefined),
    getFileDiff: impls.getFileDiff ?? vi.fn().mockResolvedValue({ patch: '', binary: false }),
    /** perf W17：写操作成功后的状态缓存失效入口（被测新行为） */
    invalidateStatusCache: vi.fn(),
  }
  const ctx = {
    send: vi.fn(),
    reply,
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string, details?: Record<string, unknown>) => {
      cap.errors.push({ id, code, message, details })
    }),
    sessionService,
    gitService,
    broadcastChangeSetInvalidated: vi.fn((sessionId: string, reason: 'committed') => {
      invalidations.push({ sessionId, reason })
    }),
  }
  const handler = new GitMessageHandler(ctx as unknown as ConstructorParameters<typeof GitMessageHandler>[0])
  return { cap, handler, gitService, invalidations, reply, sessionService }
}


function checkoutMsg(sessionId: string, name: string, id = 'm1'): ClientMessage {
  return { type: 'git.checkout', id, payload: { sessionId, name } } as unknown as ClientMessage
}


function createBranchMsg(sessionId: string, name: string, id = 'm1'): ClientMessage {
  return { type: 'git.createBranch', id, payload: { sessionId, name } } as unknown as ClientMessage
}


function commitMsg(sessionId: string, message: string, id = 'm1'): ClientMessage {
  return { type: 'git.commit', id, payload: { sessionId, message } } as unknown as ClientMessage
}


function diffMsg(sessionId: string, path: string, id = 'm1'): ClientMessage {
  return { type: 'git.diff', id, payload: { sessionId, path } } as unknown as ClientMessage
}


const WS = {} as never

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('git-message-handler', () => {
beforeEach(() => {
  vi.useRealTimers()
})
describe('GitMessageHandler git.checkout 路由（#6）', () => {
  it("handles 清单含 'git.checkout'", () => {
    const { handler } = makeHandler()
    expect(handler.handles).toContain('git.checkout')
  })

  it('T4.1 checkout 成功→gitService.checkout 调用 + reply message.status switched', async () => {
    const { cap, handler, gitService } = makeHandler()
    await handler.handleGitMessage(checkoutMsg('s1', 'main'), WS)
    expect(gitService.checkout).toHaveBeenCalledWith('s1', 'main')
    expect(cap.replies).toHaveLength(1)
    expect(cap.replies[0]).toMatchObject({
      id: 'm1',
      type: 'message.status',
      payload: { sessionId: 's1', status: 'switched' },
    })
    expect(cap.errors).toHaveLength(0)
  })

  it('checkout 失败(GitError git_failed)→error envelope，code/sessionId 透传，不 reply success', async () => {
    const { cap, handler } = makeHandler({ checkout: vi.fn().mockRejectedValue(new GitError('git_failed', 'checkout conflict')) })
    await handler.handleGitMessage(checkoutMsg('s1', 'feature'), WS)
    expect(cap.errors).toHaveLength(1)
    expect(cap.errors[0]).toMatchObject({
      id: 'm1',
      code: 'git_failed',
      message: 'checkout conflict',
      details: { sessionId: 's1' },
    })
    expect(cap.replies).toHaveLength(0) // 关键：失败不 reply success
  })
})
describe('GitMessageHandler git.createBranch 路由（#7）', () => {
  it("handles 清单含 'git.createBranch'", () => {
    const { handler } = makeHandler()
    expect(handler.handles).toContain('git.createBranch')
  })

  it('T6.1 createBranch 成功→gitService.createBranch 调用 + reply message.status branch_created', async () => {
    const { cap, handler, gitService } = makeHandler()
    await handler.handleGitMessage(createBranchMsg('s1', 'feat/x'), WS)
    expect(gitService.createBranch).toHaveBeenCalledWith('s1', 'feat/x')
    expect(cap.replies).toHaveLength(1)
    expect(cap.replies[0]).toMatchObject({
      id: 'm1',
      type: 'message.status',
      payload: { sessionId: 's1', status: 'branch_created' },
    })
    expect(cap.errors).toHaveLength(0)
  })

  it('createBranch 失败(GitError git_failed)→error envelope，不 reply success', async () => {
    const { cap, handler } = makeHandler({
      createBranch: vi.fn().mockRejectedValue(new GitError('git_failed', 'branch exists')),
    })
    await handler.handleGitMessage(createBranchMsg('s1', 'feat/x'), WS)
    expect(cap.errors).toHaveLength(1)
    expect(cap.errors[0]).toMatchObject({
      id: 'm1', code: 'git_failed', message: 'branch exists', details: { sessionId: 's1' } })
    expect(cap.replies).toHaveLength(0)
  })
})
describe('GitMessageHandler git.commit 路由（D5 重构：commit 后广播 changeSetInvalidated）', () => {
  it("handles 清单含 'git.commit'", () => {
    const { handler } = makeHandler()
    expect(handler.handles).toContain('git.commit')
  })

  it('commit 成功→gitService.commit 调用 + 广播 changeSetInvalidated + reply committed', async () => {
    const { cap, handler, gitService, invalidations, reply } = makeHandler()
    await handler.handleGitMessage(commitMsg('s1', 'fix: changeSet baseline diff'), WS)
    expect(gitService.commit).toHaveBeenCalledWith('s1', 'fix: changeSet baseline diff')
    // 广播必须在 reply 之前（避免前端短暂停留在 ready 态）
    expect(invalidations).toEqual([{ sessionId: 's1', reason: 'committed' }])
    expect(cap.replies[0]).toMatchObject({
      id: 'm1',
      type: 'message.status',
      payload: { sessionId: 's1', status: 'committed' },
    })
    expect(cap.errors).toHaveLength(0)
    // W17 审查 Fix-4：invocationCallOrder（全局单调递增调用序）固定「invalidate 在 reply 前」——
    // 前端收到 committed ack 后可能立即刷新 git zone，失效晚于 reply 会让刷新命中 2s 旧缓存
    const invalidateOrder = gitService.invalidateStatusCache.mock.invocationCallOrder[0] ?? -1
    const replyOrder = reply.mock.invocationCallOrder[0] ?? -1
    expect(invalidateOrder).toBeGreaterThan(0) // 已调用（invocationCallOrder 从 1 起）
    expect(replyOrder).toBeGreaterThan(0)
    expect(invalidateOrder).toBeLessThan(replyOrder)
  })

  it('commit 失败(GitError nothing_to_commit)→error envelope，不广播不 reply', async () => {
    const { cap, handler, invalidations } = makeHandler({
      commit: vi.fn().mockRejectedValue(new GitError('nothing_to_commit', 'no changes')),
    })
    await handler.handleGitMessage(commitMsg('s1', 'msg'), WS)
    expect(cap.errors).toHaveLength(1)
    expect(cap.errors[0]).toMatchObject({
      id: 'm1', code: 'nothing_to_commit', message: 'no changes', details: { sessionId: 's1' } })
    // commit 失败时不应广播失效（工作区未变）
    expect(invalidations).toHaveLength(0)
    expect(cap.replies).toHaveLength(0)
  })
})
describe('GitMessageHandler 写操作失效（perf W17，03 D4-3 U2）', () => {
  /** 生成一条 ClientMessage（类型字面量 + payload 原样透传）。 */
  function msg<T extends string>(type: T, payload: Record<string, unknown>, id = 'm1'): ClientMessage {
    return { type, id, payload } as unknown as ClientMessage
  }

  it('git.stage 成功→invalidateStatusCache({sessionId})，在 reply 前', async () => {
    const { handler, gitService, cap } = makeHandler()
    await handler.handleGitMessage(msg('git.stage', { sessionId: 's1', filePaths: ['a.ts'] }), WS)
    expect(gitService.stage).toHaveBeenCalledWith('s1', ['a.ts'])
    expect(gitService.invalidateStatusCache).toHaveBeenCalledWith({ sessionId: 's1' })
    expect(cap.replies).toHaveLength(1) // ack 照常
  })

  it('git.unstage 成功→invalidateStatusCache({sessionId})', async () => {
    const { handler, gitService } = makeHandler()
    await handler.handleGitMessage(msg('git.unstage', { sessionId: 's1' }), WS)
    expect(gitService.invalidateStatusCache).toHaveBeenCalledWith({ sessionId: 's1' })
  })

  it('git.commit 成功→invalidateStatusCache({sessionId})（广播 changeSetInvalidated 之后）', async () => {
    const { handler, gitService, invalidations } = makeHandler()
    await handler.handleGitMessage(commitMsg('s1', 'msg'), WS)
    expect(gitService.invalidateStatusCache).toHaveBeenCalledWith({ sessionId: 's1' })
    expect(invalidations).toEqual([{ sessionId: 's1', reason: 'committed' }])
  })

  it('git.checkout 成功→invalidateStatusCache({sessionId, cwd})（W17 审查 Fix-2：checkout 改 worktree HEAD，按 cwd 失效与 checkoutCwd 对称）', async () => {
    const { handler, gitService, sessionService } = makeHandler()
    vi.mocked(sessionService.getSummary).mockReturnValue({ cwd: '/repo' })
    await handler.handleGitMessage(checkoutMsg('s1', 'main'), WS)
    expect(gitService.invalidateStatusCache).toHaveBeenCalledWith({ sessionId: 's1', cwd: '/repo' })
  })

  it('git.checkout 成功但 getSummary 竞态返回空→退回 {sessionId}（至少保住单 session 失效）', async () => {
    const { handler, gitService } = makeHandler()
    await handler.handleGitMessage(checkoutMsg('s1', 'main'), WS)
    expect(gitService.invalidateStatusCache).toHaveBeenCalledWith({ sessionId: 's1' })
  })

  it('git.checkoutCwd 成功→invalidateStatusCache({cwd})（session-less，按 cwd 失效）', async () => {
    const { handler, gitService, cap } = makeHandler()
    await handler.handleGitMessage(msg('git.checkoutCwd', { cwd: '/repo', name: 'main' }), WS)
    expect(gitService.checkoutByCwd).toHaveBeenCalledWith('/repo', 'main')
    expect(gitService.invalidateStatusCache).toHaveBeenCalledWith({ cwd: '/repo' })
    expect(cap.replies[0]).toMatchObject({ payload: { status: 'switched' } })
  })

  it('git.createBranch 成功→invalidateStatusCache({sessionId})', async () => {
    const { handler, gitService } = makeHandler()
    await handler.handleGitMessage(createBranchMsg('s1', 'feat/x'), WS)
    expect(gitService.invalidateStatusCache).toHaveBeenCalledWith({ sessionId: 's1' })
  })

  it('写操作失败→不失效（状态未变，缓存仍有效）', async () => {
    const { handler, gitService, cap } = makeHandler({
      stage: vi.fn().mockRejectedValue(new GitError('stage_failed', 'boom')),
    })
    await handler.handleGitMessage(msg('git.stage', { sessionId: 's1' }), WS)
    expect(gitService.invalidateStatusCache).not.toHaveBeenCalled()
    expect(cap.errors).toHaveLength(1)
  })
})
describe('W17 审查 Fix-2 全链：checkout(sessionId) 按 cwd 失效（同 worktree HEAD 对全部同 cwd session 可见）', () => {
  /**
   * 真实链条 GitMessageHandler → GitService → GitStateService（executor 用 fake，不真 spawn git）。
   * 可证伪性：TTL 设 60s——若 handler 仍只 invalidate(sessionId)，session B 的二次 status
   * 会命中缓存零 spawn，下方 spawn 数断言失败。
   */
  it('session A checkout 后，同 cwd 的 session B 缓存也失效（重新执行而非命中旧缓存）', async () => {
    const exec = vi.fn(async (_cwd: string, command: GitCommand): Promise<GitExecutorResult> => {
      if (command === 'status') return { stdout: '## main\0 M a.ts\0', stderr: '', exitCode: 0 }
      if (command === 'diff') return { stdout: '3\t1\ta.ts\n', stderr: '', exitCode: 0 }
      if (command === 'branch') return { stdout: 'feat-x\nmain\n', stderr: '', exitCode: 0 }
      return { stdout: '', stderr: '', exitCode: 0 } // checkout 等
    })
    const executor: IGitExecutor = { exec }
    const stateService = new GitStateService({ executor, repoObserver: stubObserver, statusTtlMs: 60_000 })
    const summaries: Record<string, { cwd: string }> = { 'sid-a': { cwd: '/repo' }, 'sid-b': { cwd: '/repo' } }
    const gitService = new GitService({
      sessionService: { getSummary: (sid: string) => summaries[sid] },
      executor,
      stateService,
    } as unknown as ConstructorParameters<typeof GitService>[0])
    const reply = vi.fn()
    const handler = new GitMessageHandler({
      send: vi.fn(),
      reply,
      sendError: vi.fn(),
      sessionService: { getSummary: (sid: string) => summaries[sid] },
      gitService,
      broadcastChangeSetInvalidated: vi.fn(),
    } as unknown as ConstructorParameters<typeof GitMessageHandler>[0])
    const statusMsg = (sessionId: string): ClientMessage =>
      ({ type: 'git.status', id: `st-${sessionId}`, payload: { sessionId } }) as unknown as ClientMessage

    // 双 session 各预热一组缓存（status+diff+branch = 3 spawn/组）
    await handler.handleGitMessage(statusMsg('sid-a'), WS)
    await handler.handleGitMessage(statusMsg('sid-b'), WS)
    expect(exec.mock.calls.length).toBe(6)

    // TTL 窗口内 session A checkout（+1 checkout spawn）
    await handler.handleGitMessage(checkoutMsg('sid-a', 'feat-x'), WS)
    expect(exec.mock.calls.length).toBe(7)
    expect(reply).toHaveBeenCalledWith(WS, 'm1', 'message.status', { sessionId: 'sid-a', status: 'switched' })

    // session B 再取 status：按 cwd 失效 ⇒ 重执行一组（6+1+3=10）；只 invalidate(sid-a) 则命中缓存停在 7
    await handler.handleGitMessage(statusMsg('sid-b'), WS)
    expect(exec.mock.calls.length).toBe(10)
  })
})
describe('GitMessageHandler git.diff 路由（U07 覆盖缺口补齐）', () => {
  it('getFileDiff 成功 → reply git.diff:result {sessionId, patch, binary}', async () => {
    const { cap, handler, gitService } = makeHandler({
      getFileDiff: vi.fn().mockResolvedValue({ patch: 'diff --git a/x b/x', binary: false }),
    })

    await handler.handleGitMessage(diffMsg('s1', 'x/a.ts'), WS)

    expect(gitService.getFileDiff).toHaveBeenCalledWith('s1', 'x/a.ts')
    expect(cap.errors).toHaveLength(0)
    expect(cap.replies).toHaveLength(1)
    expect(cap.replies[0]).toEqual({
      id: 'm1',
      type: 'git.diff:result',
      payload: { sessionId: 's1', patch: 'diff --git a/x b/x', binary: false },
    })
  })

  it('getFileDiff 失败(GitError)→error envelope（code/sessionId 透传），不 reply', async () => {
    const { cap, handler } = makeHandler({
      getFileDiff: vi.fn().mockRejectedValue(new GitError('git_failed', 'diff boom')),
    })

    await handler.handleGitMessage(diffMsg('s1', 'x/a.ts', 'm2'), WS)

    expect(cap.replies).toHaveLength(0)
    expect(cap.errors).toHaveLength(1)
    expect(cap.errors[0]).toMatchObject({ id: 'm2', code: 'git_failed', message: 'diff boom', details: { sessionId: 's1' } })
  })
})
});

// ======================================================================
// ← test/new-task/git-service.test.ts
// ======================================================================

/** stub 观测器：用例不触观测器链，仅满足 GitStateService 必选依赖（类型收窄）。 */
const stubObserver_m2 = {
  readObservation: () => { throw new Error('stub observer 不应被调用') },
  pruneCache: () => {},
  invalidateCwd: () => {},
} as unknown as GitRepoObserver


const executor = { exec: vi.fn() }

const sessionService = { getSummary: vi.fn() }


function svc(): GitService {
  return new GitService({
    sessionService: sessionService as unknown as GitServiceOptions['sessionService'],
    executor: executor as unknown as IGitExecutor,
    // perf W17 收编：getStatus 走真 GitStateService（共享 executor mock）——下方 getStatus
    // 用例即为「收编后行为等价」回归（分支列表 / per-file 行数 / -uall 参数语义不变）
    stateService: new GitStateService({ executor: executor as unknown as IGitExecutor, repoObserver: stubObserver_m2 }),
  })
}


function res(over: Partial<GitExecutorResult> = {}): GitExecutorResult {
  return { stdout: '', stderr: '', exitCode: 0, ...over }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('git-service', () => {
beforeEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
  sessionService.getSummary.mockReturnValue({ cwd: '/repo' })
})
describe('GitService.checkout (#6 选分支 popover)', () => {
  it('T4.1 干净分支→execSafe(cwd,checkout,[name]) exit 0→resolve', async () => {
    executor.exec.mockResolvedValueOnce(res())
    await expect(svc().checkout('s1', 'main')).resolves.toBeUndefined()
    expect(executor.exec).toHaveBeenCalledWith('/repo', 'checkout', ['main'])
  })

  it('T4.5 E8 冲突/分支不存在→exitCode 非0→throw GitError', async () => {
    executor.exec.mockResolvedValueOnce(res({ exitCode: 1, stderr: 'error: Your local changes would be overwritten' }))
    await expect(svc().checkout('s1', 'feature')).rejects.toBeInstanceOf(GitError)
    expect(executor.exec).toHaveBeenCalledWith('/repo', 'checkout', ['feature'])
  })

  it('非0 退出的 GitError code=git_failed（handler 据此转 error envelope）', async () => {
    executor.exec.mockResolvedValueOnce(res({ exitCode: 128, stderr: 'fatal: not a valid object name' }))
    await expect(svc().checkout('s1', 'nope')).rejects.toMatchObject({
      name: 'GitError',
      code: 'git_failed',
    })
  })

  it('session 不存在（cwd 空）→GitError(session_not_found)，不触达 exec', async () => {
    sessionService.getSummary.mockReturnValue({ cwd: '' })
    await expect(svc().checkout('s1', 'main')).rejects.toMatchObject({
      name: 'GitError',
      code: 'session_not_found',
    })
    expect(executor.exec).not.toHaveBeenCalled()
  })

  it('port 超时→GitExecutorError(timeout)→GitError(git_unavailable)', async () => {
    executor.exec.mockRejectedValueOnce(new GitExecutorError('timeout', 'timed out'))
    await expect(svc().checkout('s1', 'main')).rejects.toMatchObject({
      name: 'GitError',
      code: 'git_unavailable',
    })
  })
})
describe('GitService.getStatus 分支列表（#6 popover 数据源）', () => {
  it('T4.9 正常仓库→isRepo=true 且 branches 含本地分支列表', async () => {
    // status 头 + 干净工作区；branch --list 返回两个本地分支
    executor.exec
      .mockResolvedValueOnce(res({ stdout: '## main\u0000' })) // status
      .mockResolvedValueOnce(res({ stdout: '' })) // diff numstat（空）
      .mockResolvedValueOnce(res({ stdout: 'main\nfeature/x\n' })) // branch --list
    const r = await svc().getStatus('s1')
    expect(r.isRepo).toBe(true)
    expect(r.branch).toBe('main')
    expect(r.branches).toEqual(['main', 'feature/x'])
  })

  it('T4.3 unborn HEAD（无首次提交）→isRepo=true、branches=[]、branch=undefined', async () => {
    // status 在 unborn 仓库 exit 0，头为 "## No commits yet on main"；branch --list 空
    executor.exec
      .mockResolvedValueOnce(res({ stdout: '## No commits yet on main\u0000' })) // status exit 0
      .mockResolvedValueOnce(res({ stdout: '', exitCode: 128 })) // diff HEAD 失败（无 HEAD）→ stats 0
      .mockResolvedValueOnce(res({ stdout: '' })) // branch --list 空
    const r = await svc().getStatus('s1')
    expect(r.isRepo).toBe(true)
    expect(r.branch).toBeUndefined()
    expect(r.branches).toEqual([])
  })

  it('branch --list 失败（非0）→branches 兜底为空数组，不影响主状态', async () => {
    executor.exec
      .mockResolvedValueOnce(res({ stdout: '## main\u0000' }))
      .mockResolvedValueOnce(res({ stdout: '' }))
      .mockResolvedValueOnce(res({ exitCode: 128, stderr: 'err' })) // branch 列举失败
    const r = await svc().getStatus('s1')
    expect(r.isRepo).toBe(true)
    expect(r.branch).toBe('main')
    expect(r.branches).toEqual([])
  })
})
describe('GitService.getStatus per-file 行数（W1 文件树 +N −M 角标）', () => {
  it('tracked modified 文件填充 additions/deletions', async () => {
    // status：两个 modified 文件（XY=' M'）；diff numstat 提供 per-file 行数
    executor.exec
      .mockResolvedValueOnce(res({ stdout: '## main\u0000 M\tsrc/a.ts\u0000 M\tsrc/b.ts\u0000' })) // status
      .mockResolvedValueOnce(res({ stdout: '10\t2\tsrc/a.ts\n5\t0\tsrc/b.ts' })) // diff numstat
      .mockResolvedValueOnce(res({ stdout: 'main\n' })) // branch --list
    const r = await svc().getStatus('s1')
    const a = r.files.find((f) => f.path === 'src/a.ts')
    const b = r.files.find((f) => f.path === 'src/b.ts')
    expect(a).toMatchObject({ additions: 10, deletions: 2 })
    expect(b).toMatchObject({ additions: 5, deletions: 0 })
  })

  it('untracked 文件 additions/deletions 为 undefined（numstat 不含未跟踪）', async () => {
    executor.exec
      .mockResolvedValueOnce(res({ stdout: '## main\u0000??\tnew.tmp\u0000 M\tcode.ts\u0000' })) // status
      .mockResolvedValueOnce(res({ stdout: '3\t1\tcode.ts' })) // diff numstat（无 new.tmp）
      .mockResolvedValueOnce(res({ stdout: 'main\n' })) // branch --list
    const r = await svc().getStatus('s1')
    const untracked = r.files.find((f) => f.path === 'new.tmp')
    const modified = r.files.find((f) => f.path === 'code.ts')
    expect(untracked).toMatchObject({ status: 'untracked' })
    expect(untracked?.additions).toBeUndefined()
    expect(untracked?.deletions).toBeUndefined()
    expect(modified).toMatchObject({ additions: 3, deletions: 1 })
  })

  it('status 命令带 --untracked-files=all 展开未跟踪目录到单文件（修复目录徽章失配）', async () => {
    // -uall 输出：untracked 目录展开到文件级（无尾斜杠），与 FileNode.path 一致
    executor.exec
      .mockResolvedValueOnce(res({ stdout: '## main\u0000??\tredis-learn/a.py\u0000??\tredis-learn/b.md\u0000' }))
      .mockResolvedValueOnce(res({ stdout: '' })) // numstat 空（无 tracked 改动）
      .mockResolvedValueOnce(res({ stdout: 'main\n' }))
    const r = await svc().getStatus('s1')
    // 展开后的每个 untracked 文件单独报告（无尾斜杠目录折叠）
    expect(r.files.map((f) => f.path)).toEqual(['redis-learn/a.py', 'redis-learn/b.md'])
    expect(r.files.every((f) => f.status === 'untracked')).toBe(true)
    // 验证 status 命令确实带了 --untracked-files=all（perf W17 收编后经 GitStateService
    // 执行（D3-1 的 8000ms 墙钟已随 ADR-0122 退役，回退 executor 默认档）
    expect(executor.exec).toHaveBeenNthCalledWith(1, '/repo', 'status', [
      '--porcelain=v1', '-z', '-b', '--untracked-files=all',
    ])
  })
})
describe('GitService.createBranch (#7 创建并检出分支)', () => {
  it('T6.1 合法名→execSafe(cwd,checkout,[-b,name]) exit 0→resolve', async () => {
    executor.exec.mockResolvedValueOnce(res())
    await expect(svc().createBranch('s1', 'feat/x')).resolves.toBeUndefined()
    expect(executor.exec).toHaveBeenCalledWith('/repo', 'checkout', ['-b', 'feat/x'])
  })

  it('T6.3 E10 分支已存在→exitCode 非0→throw GitError(git_failed)', async () => {
    executor.exec.mockResolvedValueOnce(
      res({ exitCode: 128, stderr: "fatal: A branch named 'feat/x' already exists" }),
    )
    await expect(svc().createBranch('s1', 'feat/x')).rejects.toMatchObject({
      name: 'GitError',
      code: 'git_failed',
    })
    expect(executor.exec).toHaveBeenCalledWith('/repo', 'checkout', ['-b', 'feat/x'])
  })

  it('T6.4 E11 port 超时→GitExecutorError(timeout)→GitError(git_unavailable)', async () => {
    executor.exec.mockRejectedValueOnce(new GitExecutorError('timeout', 'timed out'))
    await expect(svc().createBranch('s1', 'feat/x')).rejects.toMatchObject({
      name: 'GitError',
      code: 'git_unavailable',
    })
  })

  it('T6.8 NFR runtime 分支名二次校验：非法名在 exec 前被拒', async () => {
    await expect(svc().createBranch('s1', 'bad name')).rejects.toMatchObject({
      name: 'GitError',
    })
    expect(executor.exec).not.toHaveBeenCalled()
  })

  it('T6.8 非法名（含 ..）→拒绝，不触达 exec', async () => {
    await expect(svc().createBranch('s1', 'feat..x')).rejects.toMatchObject({
      name: 'GitError',
    })
    expect(executor.exec).not.toHaveBeenCalled()
  })

  it('session 不存在（cwd 空）→GitError(session_not_found)，不触达 exec', async () => {
    sessionService.getSummary.mockReturnValue({ cwd: '' })
    await expect(svc().createBranch('s1', 'feat/x')).rejects.toMatchObject({
      name: 'GitError',
      code: 'session_not_found',
    })
    expect(executor.exec).not.toHaveBeenCalled()
  })
})
});


