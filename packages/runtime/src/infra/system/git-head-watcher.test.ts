/**
 * GitHeadWatcher 单测（缓存治理批 4 U11）：fs.watch HEAD 所在目录的事件链 + 两层恢复链。
 *
 * 策略：
 * - fake timers 只 fake setTimeout/setInterval/clearTimeout/clearInterval/Date——驱动 debounce /
 *   L1 重试 / L2 周期等 timer 语义；真实 fs.watch 事件到达（物理 IO 事实）用重注入轮询等待
 *   （injectUntilPending），睡眠走 node:timers/promises（不在 vi.useFakeTimers 的 toFake 替换面内，
 *   已探针核实）。
 * - fs.watch 事件在满并行 vitest（多 worker CPU 饱和）下墙钟迟到可达秒级且无稳定上界，macOS
 *   FSEvents 满载下单次 rename 的事件还可能彻底丢失（本目录生产码注释承认的平台形态，产品面由
 *   L2 周期兜底覆盖）——对「事件在预算内到达」零容忍的一次性等待是 flake 根因，故全部真实 IO
 *   等待点改为「周期性重注入 + 轮询 pred + 提前 return + 宽预算」。
 * - fixture = mkdtempSync 临时目录下手搭 .git/HEAD（无需 git init——watch 目标是目录）；
 *   「git 原子写 HEAD」用 writeFileSync(tmp) + renameSync(tmp, HEAD) 模拟（正是换 inode 的
 *   rename 形态，watch 目标选目录的核心理由）。
 * - 测试全部落在 os.tmpdir() 白名单（fs-guard 红线）；teardown rmSync 带 maxRetries。
 *
 * 分层（2026-10-22 单测层极端测试整治）：
 * - 默认组 = 纯逻辑用例（observe 幂等 / forget 收缩）+ debounce 语义用例——后者经
 *   watcherForTests 拿真实 FSWatcher 后 emit('change', ...) 注入事件（文件内已有先例：
 *   error 事件注入同款测试钩子），确定性同步驱动合并/过滤/放行断言，零真实 IO 等待。
 * - 集成门控组（TAIJI_TEST_INTEGRATION，SSOT = test-guard/integration-gate.ts）= 真实
 *   rename/写文件 → fs.watch 事件到达链（「目录 watch 覆盖换 inode 的 rename」这一
 *   代码 + OS 组合事实无确定性完成信号，判据第三档），本地默认跳过。
 *
 * 测试框架 vitest，运行命令：cd packages/runtime && npx vitest run src/infra/system/git-head-watcher.test.ts
 */
import { mkdtempSync, mkdirSync, writeFileSync, renameSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleepReal } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GitHeadWatcher } from './git-head-watcher.js'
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

/** 带 errno code 的 Error（watcher error 事件注入用；运行时 guard 形态构造，非断言）。 */
function errnoError(code: string): Error {
  const err = new Error(`mock fs.watch error (${code})`)
  Object.assign(err, { code })
  return err
}

/** 真实时间让出：真实 sleep 至少 ms（sleepReal 是 node:timers/promises 导出，不被 fake timers 替换）。 */
async function yieldReal(ms: number): Promise<void> {
  await sleepReal(ms)
}

/**
 * 周期性重注入直至 pred 置位（置位立即返回；预算耗尽才判失败）。
 *
 * 为什么「注入 + 等待」必须合成重注入循环：满并行 vitest 下多 worker 抢满 CPU，fs.watch 事件经
 * libuv/FSEvents 派发的墙钟延迟无稳定上界（全包跑实测超 5s 预算）；macOS FSEvents 满载下单次
 * rename 的事件还可能彻底丢失。对「事件在预算内到达」零容忍的一次性等待是 flake 根因——重注入
 * 把「丢失」翻转为下一次尝试，轮询把「迟到」消化在预算内（默认 15s，远大于实测迟到量级、远小于
 * 用例 timeout 30s）。多次注入只合并进同一 debounce 批次（生产码语义），不改变任何后续断言。
 *
 * 计时用 hrtime（不受 fake timers 影响）；真实 sleep 让出 CPU 给 libuv 派发回调，比 setImmediate
 * busy-poll 在饱和下更快拿到事件。
 */
async function injectUntilPending(
  inject: () => void,
  pred: () => boolean,
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const { timeoutMs = 15_000, intervalMs = 50 } = opts
  const deadlineMs = Number(process.hrtime.bigint() / 1_000_000n) + timeoutMs
  for (;;) {
    if (pred()) return
    inject()
    if (Number(process.hrtime.bigint() / 1_000_000n) > deadlineMs) {
      throw new Error(
        `injectUntilPending: real IO timeout after ${timeoutMs}ms — fs.watch 事件在预算内未入 debounce 批次` +
          `（watch 未生效 / 事件全部丢失 / 平台限制），检查 fixture 目录存在性与 watcher 挂载状态`,
      )
    }
    await yieldReal(intervalMs)
  }
}

let outerDir: string

beforeEach(() => {
  // toFake 只管 timer 面（debounce/L1/L2 语义）；真实 IO 等待的 sleepReal 走 node:timers/promises
  // 模块导出，不在本替换面内（探针核实），fs.watch 事件派发不受影响。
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
  // 默认组三条用例都经 observe 真实挂载 fs.watch、经 forget/dispose 真实 close：macOS FSEvents
  // 的 FSWatcher.close() 同步等待流拆卸，实测每 watcher 0.7~6s（darwin 25.6 纯 node 探针；
  // coverage 插桩 + 多 worker 满载下更高）——断言本身同步零等待，但同步体墙钟可越过 vitest
  // 默认 5s 预算被 withTimeout 的 microtask 墙钟检查判假超时。只放宽预算（与下方集成组 30s
  // 同款），不改任何判据。
  it('debounce 窗口内连发合并为一次放行（事件注入确定性驱动：过滤 / 排窗 / 合并 / 到点放行）', { timeout: 30_000 }, () => {
    const fx = makeRepo()
    const onGitEvent = vi.fn()
    const watcher = new GitHeadWatcher({ onGitEvent })
    watcher.observe(fx.repoCwd, repoObs(fx))

    const headWatcher = watcher.watcherForTests(fx.gitDir)
    expect(headWatcher).toBeDefined()

    headWatcher!.emit('change', 'rename', 'index') // head 目录只认 HEAD 事件（其余 filename 过滤）
    expect(watcher.hasPendingGitEventsForTests()).toBe(false) // 被过滤，未入批次
    headWatcher!.emit('change', 'rename', 'HEAD') // 首个有效事件：排 500ms debounce timer
    expect(watcher.hasPendingGitEventsForTests()).toBe(true)
    headWatcher!.emit('change', 'rename', 'HEAD') // 窗口内第二事件（timer 已排，只合并不重置）
    expect(onGitEvent).not.toHaveBeenCalled() // debounce 窗口内未放行（fake timer 未推进，结构性成立）

    vi.advanceTimersByTime(499)
    expect(onGitEvent).not.toHaveBeenCalled() // 到点前不放行
    vi.advanceTimersByTime(1)
    expect(onGitEvent).toHaveBeenCalledTimes(1) // 连发合并为一次放行
    expect(onGitEvent).toHaveBeenCalledWith(new Set([fx.repoCwd]))
    expect(watcher.hasPendingGitEventsForTests()).toBe(false) // 放行后批次清空
    watcher.dispose()
  })

  it('observe 幂等：同一 cwd 重复登记不叠加 watcher', { timeout: 30_000 }, () => {
    const fx = makeRepo()
    const watcher = new GitHeadWatcher({ onGitEvent: vi.fn() })
    watcher.observe(fx.repoCwd, repoObs(fx))
    watcher.observe(fx.repoCwd, repoObs(fx))
    expect(watcher.watchedDirsForTests()).toEqual([fx.gitDir])
    watcher.dispose()
  })

  it('非 repo 观测（headPath/gitDir undefined）不挂载；forget 收缩孤儿 dir 的 watcher', { timeout: 30_000 }, () => {
    const fx = makeRepo()
    const watcher = new GitHeadWatcher({ onGitEvent: vi.fn() })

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
  it('HEAD rename（原子写换 inode）触发 → 事件入 debounce 批次 → 500ms 到点放行受影响 cwd', { timeout: 30_000 }, async () => {
    const fx = makeRepo()
    const onGitEvent = vi.fn()
    const watcher = new GitHeadWatcher({ onGitEvent })
    watcher.observe(fx.repoCwd, repoObs(fx))
    expect(watcher.watchedDirsForTests()).toEqual([fx.gitDir])

    atomicWriteHead(fx.gitDir)
    await injectUntilPending(() => atomicWriteHead(fx.gitDir), () => watcher.hasPendingGitEventsForTests())
    expect(onGitEvent).not.toHaveBeenCalled() // debounce 窗口内未放行（fake timer 未推进，结构性成立）

    vi.advanceTimersByTime(500)
    expect(onGitEvent).toHaveBeenCalledTimes(1)
    expect(onGitEvent).toHaveBeenCalledWith(new Set([fx.repoCwd]))
    watcher.dispose()
  })

  it('reftable 仓库加挂 reftable 目录 watch：reftable 下写文件同样触发', { timeout: 30_000 }, async () => {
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
      { timeoutMs: 25_000, intervalMs: 250 },
    )
    vi.advanceTimersByTime(500)

    expect(onGitEvent).toHaveBeenCalledWith(new Set([fx.repoCwd]))
    watcher.dispose()
  })
})

