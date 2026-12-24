/**
 * GitHeadWatcher 单测（缓存治理批 4 U11）：fs.watch HEAD 所在目录的事件链 + 两层恢复链。
 *
 * 策略：
 * - fake timers 只 fake setTimeout/setInterval/clearTimeout/clearInterval/Date——驱动 debounce /
 *   L1 重试 / L2 周期等 timer 语义。
 * - 默认组 = 纯逻辑用例（observe 幂等 / forget 收缩）+ debounce 语义用例：经 watchImpl 注入
 *   确定性 watcher 替身（FakeWatchHandle），测试直接 fire 原始 fs.watch 事件同步驱动
 *   过滤 / 排窗 / 合并 / 放行断言——零真实 fs.watch 挂载与 close（不再付 darwin FSWatcher.close
 *   的 0.7~6s 流拆卸开销），零真实 IO 等待。
 * - 集成门控组（TAIJI_TEST_INTEGRATION，SSOT = test-guard/integration-gate.ts）= 默认
 *   node:fs.watch 真实 rename/写文件 → 事件到达链（「目录 watch 覆盖换 inode 的 rename」这一
 *   代码 + OS 组合事实无确定性完成信号，判据第三档），本地默认跳过。等待为事件驱动 + 宏任务
 *   让渡（yieldTurn，不设固定 sleep），平台丢事件形态按节拍重注入，timeoutMs 仅作失败兜底 deadline。
 * - fixture = mkdtempSync 临时目录下手搭 .git/HEAD（无需 git init——watch 目标是目录）；
 *   「git 原子写 HEAD」用 writeFileSync(tmp) + renameSync(tmp, HEAD) 模拟（正是换 inode 的
 *   rename 形态，watch 目标选目录的核心理由）。
 * - 测试全部落在 os.tmpdir() 白名单（fs-guard 红线）；teardown rmSync 带 maxRetries。
 *
 * 测试框架 vitest，运行命令：cd packages/runtime && npx vitest run src/infra/system/git-head-watcher.test.ts
 */
import { mkdtempSync, mkdirSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as yieldTurn } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GitHeadWatcher, type GitHeadWatcherHandle, type GitHeadWatcherWatchImpl } from './git-head-watcher.js'
import type { RepoObservation } from '../../services/ports/git-info.js'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../test-guard/integration-gate.ts'

const NON_REPO: RepoObservation = { branch: undefined, isWorktree: false, isBare: false, gitDir: undefined, headPath: undefined }

function obsOf(partial: Partial<RepoObservation>): RepoObservation {
  return { ...NON_REPO, ...partial }
}

/** git 原子写模拟：tmp + rename（换 inode——watch 文件会失效、watch 目录不受影响的形态）。 */
function atomicWriteHead(gitDir: string): void {
  const tmp = join(gitDir, `HEAD.tmp-${process.hrtime.bigint()}`)
  writeFileSync(tmp, 'ref: refs/heads/main\n')
  renameSync(tmp, join(gitDir, 'HEAD'))
}

/** 确定性 watch 替身（默认组经 watchImpl 注入）：测试直接 fire 原始 fs.watch 事件驱动回调。 */
class FakeWatchHandle implements GitHeadWatcherHandle {
  closed = false
  private readonly errorListeners: Array<(err: NodeJS.ErrnoException) => void> = []
  constructor(private readonly onEvent: (event: string, filename: string | null) => void) {}
  on(event: 'error', listener: (err: NodeJS.ErrnoException) => void): this {
    if (event === 'error') this.errorListeners.push(listener)
    return this
  }
  close(): void {
    this.closed = true
  }
  /** 触发原始 fs.watch 事件回调（event = 'change' | 'rename'）。 */
  fire(filename: string | null, event = 'change'): void {
    this.onEvent(event, filename)
  }
  /** 注入 watcher error 事件（运行中 error 路径用）。 */
  emitError(err: NodeJS.ErrnoException): void {
    for (const listener of this.errorListeners) listener(err)
  }
}

/** 装配注入式 watchImpl 与 dir→handle 表（断言经 handle 直接驱动事件）。 */
function fakeWatch(): { impl: GitHeadWatcherWatchImpl; handles: Map<string, FakeWatchHandle> } {
  const handles = new Map<string, FakeWatchHandle>()
  const impl: GitHeadWatcherWatchImpl = (dir, listener) => {
    const handle = new FakeWatchHandle(listener)
    handles.set(dir, handle)
    return handle
  }
  return { impl, handles }
}

/** 重注入节奏（宏任务让渡拍数）：每 N 拍重注入一次，覆盖平台丢事件形态（macOS 满载 FSEvents）。 */
const REINJECT_EVERY_TURNS = 64

/**
 * 真实 fs.watch 事件到达等待（事件驱动，无固定 sleep）：每轮先查 pred（事件入 debounce 批次
 * 即置位），未到达则按节拍重注入并把事件循环让出给 libuv 派发真实 fs 事件。
 *
 * 为什么需要重注入：满并行 vitest 下多 worker 抢满 CPU，fs.watch 事件经 libuv/FSEvents 派发
 * 的墙钟延迟无稳定上界；macOS FSEvents 满载下单次 rename 的事件还可能彻底丢失。把「丢失」
 * 翻转为下一次注入，timeoutMs 仅作失败兜底 deadline（不是等待窗，默认 15s 远大于实测迟到量级）。
 * 让出用 node:timers/promises 的 setTimeout(0)（yieldTurn）——不在本文件 fake timers 的 toFake
 * 面内，也不依赖假时钟。
 */
async function injectUntilPending(
  inject: () => void,
  pred: () => boolean,
  opts: { timeoutMs?: number; reinjectEveryTurns?: number } = {},
): Promise<void> {
  const { timeoutMs = 15_000, reinjectEveryTurns = REINJECT_EVERY_TURNS } = opts
  const deadlineMs = Number(process.hrtime.bigint() / 1_000_000n) + timeoutMs
  let turns = 0
  for (;;) {
    if (pred()) return
    if (turns === 0) inject()
    // 0ms 宏任务让渡：给 libuv poll 阶段派发真实 fs 事件的窗口（非固定等待）
    await yieldTurn(0)
    turns = (turns + 1) % reinjectEveryTurns
    if (!pred() && Number(process.hrtime.bigint() / 1_000_000n) > deadlineMs) {
      throw new Error(
        `injectUntilPending: real IO timeout after ${timeoutMs}ms — fs.watch 事件在预算内未入 debounce 批次` +
          `（watch 未生效 / 事件全部丢失 / 平台限制），检查 fixture 目录存在性与 watcher 挂载状态`,
      )
    }
  }
}

let outerDir: string

beforeEach(() => {
  // toFake 只管 timer 面（debounce/L1/L2 语义）；真实 IO 让出走 node:timers/promises 导出，
  // 不在本替换面内（已探针核实）。
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  outerDir = mkdtempSync(join(tmpdir(), 'taiji-git-head-watcher-'))
})

afterEach(() => {
  vi.useRealTimers()
  // maxRetries：目录刚 rm 后个别平台句柄释放滞后的兜底（Windows 常见，macOS 保守同配）
  rmSync(outerDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

interface Fixture {
  repoCwd: string
  gitDir: string
}

/** 手搭普通 repo 形态：<outer>/<name>/.git/HEAD（HEAD 文件可缺席——首次 observe 时 gitDir 存在即可）。 */
function makeRepo(name = 'repo'): Fixture {
  const repoCwd = join(outerDir, name)
  const gitDir = join(repoCwd, '.git')
  mkdirSync(gitDir, { recursive: true })
  return { repoCwd, gitDir }
}

function repoObs(fx: Fixture): RepoObservation {
  return obsOf({ gitDir: fx.gitDir, headPath: join(fx.gitDir, 'HEAD') })
}

describe('GitHeadWatcher watch 事件链（HEAD 目录 + 500ms debounce）', () => {
  // 默认组三条用例经 watchImpl 注入确定性 watcher 替身：零真实 fs.watch 挂载/close、零等待，
  // 断言同步完成（darwin FSWatcher.close 的 0.7~6s 流拆卸开销不再存在）。
  it('debounce 窗口内连发合并为一次放行（事件注入确定性驱动：过滤 / 排窗 / 合并 / 到点放行）', () => {
    const fx = makeRepo()
    const onGitEvent = vi.fn()
    const fw = fakeWatch()
    const watcher = new GitHeadWatcher({ onGitEvent, watchImpl: fw.impl })
    watcher.observe(fx.repoCwd, repoObs(fx))

    const headWatcher = fw.handles.get(fx.gitDir)
    expect(headWatcher).toBeDefined()
    expect(watcher.watcherForTests(fx.gitDir)).toBe(headWatcher)

    headWatcher!.fire('index', 'rename') // head 目录只认 HEAD 事件（其余 filename 过滤）
    expect(watcher.hasPendingGitEventsForTests()).toBe(false) // 被过滤，未入批次
    headWatcher!.fire('HEAD', 'rename') // 首个有效事件：排 500ms debounce timer
    expect(watcher.hasPendingGitEventsForTests()).toBe(true)
    headWatcher!.fire('HEAD', 'rename') // 窗口内第二事件（timer 已排，只合并不重置）
    expect(onGitEvent).not.toHaveBeenCalled() // debounce 窗口内未放行（fake timer 未推进，结构性成立）

    vi.advanceTimersByTime(499)
    expect(onGitEvent).not.toHaveBeenCalled() // 到点前不放行
    vi.advanceTimersByTime(1)
    expect(onGitEvent).toHaveBeenCalledTimes(1) // 连发合并为一次放行
    expect(onGitEvent).toHaveBeenCalledWith(new Set([fx.repoCwd]))
    expect(watcher.hasPendingGitEventsForTests()).toBe(false) // 放行后批次清空
    watcher.dispose()
  })

  it('observe 幂等：同一 cwd 重复登记不叠加 watcher', () => {
    const fx = makeRepo()
    const fw = fakeWatch()
    const watcher = new GitHeadWatcher({ onGitEvent: vi.fn(), watchImpl: fw.impl })
    watcher.observe(fx.repoCwd, repoObs(fx))
    watcher.observe(fx.repoCwd, repoObs(fx))
    expect(watcher.watchedDirsForTests()).toEqual([fx.gitDir])
    expect(fw.handles.size).toBe(1)
    watcher.dispose()
  })

  it('非 repo 观测（headPath/gitDir undefined）不挂载；forget 收缩孤儿 dir 的 watcher', () => {
    const fx = makeRepo()
    const fw = fakeWatch()
    const watcher = new GitHeadWatcher({ onGitEvent: vi.fn(), watchImpl: fw.impl })

    watcher.observe('/not-a-repo', NON_REPO)
    expect(watcher.watchedDirsForTests()).toEqual([])

    const fxB = makeRepo('repo-b')
    watcher.observe(fx.repoCwd, repoObs(fx))
    watcher.observe(fxB.repoCwd, repoObs(fxB))
    expect(watcher.watchedDirsForTests()).toEqual([fx.gitDir, fxB.gitDir])

    watcher.forget(new Set([fx.repoCwd]))
    expect(watcher.watchedDirsForTests()).toEqual([fxB.gitDir])
    watcher.dispose()
  })
})

// ── 真实 fs.watch 事件到达链（集成门控组，见文件头分层说明） ────────────────────
describe.skipIf(
  !INTEGRATION_TESTS_ENABLED,
)(`GitHeadWatcher 真实 fs.watch 事件链（集成组：真实 rename/写文件 → 事件到达）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`, () => {
  it('HEAD rename（原子写换 inode）触发 → 事件入 debounce 批次 → 500ms 到点放行受影响 cwd', async () => {
    const fx = makeRepo()
    const onGitEvent = vi.fn()
    const watcher = new GitHeadWatcher({ onGitEvent })
    watcher.observe(fx.repoCwd, repoObs(fx))
    expect(watcher.watchedDirsForTests()).toEqual([fx.gitDir])

    await injectUntilPending(() => atomicWriteHead(fx.gitDir), () => watcher.hasPendingGitEventsForTests())
    expect(onGitEvent).not.toHaveBeenCalled() // debounce 窗口内未放行（fake timer 未推进，结构性成立）

    vi.advanceTimersByTime(500)
    expect(onGitEvent).toHaveBeenCalledTimes(1)
    expect(onGitEvent).toHaveBeenCalledWith(new Set([fx.repoCwd]))
    watcher.dispose()
  })

  it('reftable 仓库加挂 reftable 目录 watch：reftable 下写文件同样触发', async () => {
    const fx = makeRepo()
    const reftableDir = join(fx.gitDir, 'reftable')
    mkdirSync(reftableDir)
    const onGitEvent = vi.fn()
    const watcher = new GitHeadWatcher({ onGitEvent })
    watcher.observe(fx.repoCwd, repoObs(fx))
    expect(watcher.watchedDirsForTests()).toEqual([fx.gitDir, reftableDir])

    // macOS FSEvents 满载下单次 rename 的事件可延迟/丢失（设计 §3.4.3 已承认的平台形态，
    // 产品面由 L2 兜底覆盖）。本用例关注「reftable 目录 watch 已挂上且事件能到达」，不关注
    // 「恰好第一次到达」——统一走 injectUntilPending 重注入，预算耗尽才判失败。
    await injectUntilPending(
      () => {
        const tmp = join(reftableDir, `tables.list.tmp-${process.hrtime.bigint()}`)
        writeFileSync(tmp, 'test')
        renameSync(tmp, join(reftableDir, 'tables.list'))
      },
      () => watcher.hasPendingGitEventsForTests(),
      { timeoutMs: 25_000, reinjectEveryTurns: 250 },
    )
    vi.advanceTimersByTime(500)

    expect(onGitEvent).toHaveBeenCalledWith(new Set([fx.repoCwd]))
    watcher.dispose()
  })
})
