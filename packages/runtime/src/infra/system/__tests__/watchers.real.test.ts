/** @real-impl src/infra/git/git-status-parser.ts, src/infra/pi/file-change-diff-adapter.ts, src/infra/pi/file-change-reconciler.ts, src/infra/system/git-head-watcher.ts, src/services/git/git-state-service.ts, src/services/git/repo-observer.ts, src/services/ports/git-executor.ts, src/services/ports/git-info.ts */
/**
 * B29 落盘 part1（gated，real）：watchers 真机/门控组。
 * 来源：
 *   - test/git-file-bundle.test.ts 的 file-change-diff-adapter / file-change-reconciler 两节
 *   - src/infra/system/git-head-watcher.test.ts（整文件迁入）
 */
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as yieldTurn } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileChange, FileChangeStatus } from '@taiji/shared'
import { FileChangeDiffAdapter } from '../../pi/file-change-diff-adapter.js'
import {
  computeLineCounts,
  diffSnapshots,
  parseGitStatusPorcelain,
  xyToStatus,
} from '../../pi/file-change-reconciler.js'
import type { NumstatEntry } from '../../git/git-status-parser.js'
import { GitStateService } from '../../../services/git/git-state-service.js'
import type { GitCommand, GitExecutorResult, IGitExecutor } from '../../../services/ports/git-executor.js'
import type { RepoObservation } from '../../../services/ports/git-info.js'
import {
  GitHeadWatcher,
  type GitHeadWatcherHandle,
  type GitHeadWatcherWatchImpl,
} from '../git-head-watcher.js'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../../test-guard/integration-gate.ts'

/** stub 观测器：用例不触观测器链，仅满足 GitStateService 必选依赖（类型收窄）。 */
const stubObserver_m3 = {
  readObservation: () => { throw new Error('stub observer 不应被调用') },
  pruneCache: () => {},
  invalidateCwd: () => {},
} as unknown as import('../../../services/git/repo-observer.js').GitRepoObserver


type ExecImpl = (cwd: string, command: GitCommand, args: string[]) => Promise<GitExecutorResult>


/** 手写 fake IGitExecutor：记录全部调用（含 timeoutMs），行为可编程。 */
function createFakeExecutor() {
  const calls: Array<{ cwd: string; command: GitCommand; args: string[]; timeoutMs: number | undefined }> = []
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
    countOf: (command: GitCommand) => calls.filter((c) => c.command === command).length,
    setImpl(next: ExecImpl) { impl = next },
  }
}


function makeAdapter(fake: ReturnType<typeof createFakeExecutor>) {
  const gitState = new GitStateService({ executor: fake.executor, repoObserver: stubObserver_m3 })
  return new FileChangeDiffAdapter(gitState)
}


/** 按子命令路由的可编程 status/numstat 输出。 */
function statusNumstatImpl(statusOut: () => string, numstatOut: () => string): ExecImpl {
  return async (_cwd, command) =>
    command === 'status'
      ? { stdout: statusOut(), stderr: '', exitCode: 0 }
      : { stdout: numstatOut(), stderr: '', exitCode: 0 }
}


describe('git-file-bundle', () => {
describe('file-change-diff-adapter', () => {
describe('FileChangeDiffAdapter × GitStateService（W18 采集收编）', () => {
  it('A2: 并发单飞——同 cwd 并发采集共享一次 exec（重复采集零重复 spawn）', async () => {
    const fake = createFakeExecutor()
    fake.setImpl(statusNumstatImpl(() => ' M a.ts', () => ''))
    const adapter = makeAdapter(fake)

    const [s1, s2, s3] = await Promise.all([
      adapter.snapshotGitStatus('/repo'),
      adapter.snapshotGitStatus('/repo'),
      adapter.snapshotGitStatus('/repo'),
    ])
    expect(fake.countOf('status')).toBe(1)
    expect(s1).toEqual(s2)
    expect(s2).toEqual(s3)
  })

  it('A3: 不陈旧——顺序两次采集各自真实执行，第二次反映写操作后的新状态', async () => {
    const fake = createFakeExecutor()
    let statusOut = ' M a.ts'
    fake.setImpl(statusNumstatImpl(() => statusOut, () => ''))
    const adapter = makeAdapter(fake)

    const before = (await adapter.snapshotGitStatus('/repo')) as Map<string, FileChangeStatus> | null
    expect(before?.has('a.ts')).toBe(true)
    expect(before?.has('new.ts')).toBe(false)

    // 写操作：新文件出现（模拟 git status 变化）
    statusOut = ' M a.ts\n?? new.ts'
    const after = (await adapter.snapshotGitStatus('/repo')) as Map<string, FileChangeStatus> | null
    // snapshotStatus 无结果 TTL 缓存（D4-3 有意：缓存会漏报变更）→ 第二次真实执行且新鲜
    expect(fake.countOf('status')).toBe(2)
    expect(after?.get('new.ts')).toBe('added')
  })

  it('A4: 非仓库负缓存——首次 not-a-repo 失败后，60s 内二次采集零 spawn', async () => {
    const fake = createFakeExecutor()
    fake.setImpl(async () => ({
      stdout: '',
      stderr: 'fatal: not a git repository (or any of the parent directories): .git',
      exitCode: 128,
    }))
    const adapter = makeAdapter(fake)

    expect(await adapter.snapshotGitStatus('/not-repo')).toBeNull()
    expect(await adapter.numstat('/not-repo')).toBeNull()
    expect(fake.calls).toHaveLength(1)
  })

  it('A5: diffSnapshots / computeLineCounts 纯函数转发与 reconciler 行为一致', async () => {
    const fake = createFakeExecutor()
    const adapter = makeAdapter(fake)

    const snap = new Map<string, FileChangeStatus>([['a.ts', 'modified'], ['b.ts', 'added']])
    const changes: FileChange[] = adapter.diffSnapshots(snap)
    expect(changes).toHaveLength(2)
    expect(changes.map((c) => c.filePath).sort()).toEqual(['a.ts', 'b.ts'])

    adapter.computeLineCounts(changes, new Map([['a.ts', { add: 3, del: 1, path: 'a.ts' }]]))
    const a = changes.find((c) => c.filePath === 'a.ts')
    expect(a?.addLines).toBe(3)
    expect(a?.delLines).toBe(1)
    // null（采集失败）不填充行数
    const changes2: FileChange[] = adapter.diffSnapshots(snap)
    adapter.computeLineCounts(changes2, null)
    expect(changes2.find((c) => c.filePath === 'a.ts')?.addLines).toBeUndefined()
  })
})
});

describe('file-change-reconciler', () => {
describe('file-change-reconciler', () => {
  describe('parseGitStatusPorcelain', () => {
    it('解析标准 A/M/D/?? 条目', () => {
      const output = [
        'A  src/new.ts',
        ' M src/modified.ts',
        'D  src/deleted.ts',
        '?? src/untracked.ts',
      ].join('\n')
      const entries = parseGitStatusPorcelain(output)
      expect(entries).toHaveLength(4)
      expect(entries[0]).toEqual({ xy: 'A ', path: 'src/new.ts' })
      expect(entries[1]).toEqual({ xy: ' M', path: 'src/modified.ts' })
      expect(entries[2]).toEqual({ xy: 'D ', path: 'src/deleted.ts' })
      expect(entries[3]).toEqual({ xy: '??', path: 'src/untracked.ts' })
    })

    it('解析重命名条目（取目标路径）', () => {
      const entries = parseGitStatusPorcelain('R  src/old.ts -> src/new.ts')
      expect(entries).toHaveLength(1)
      expect(entries[0]).toEqual({ xy: 'R ', path: 'src/new.ts' })
    })

    it('空输出返回空数组', () => {
      expect(parseGitStatusPorcelain('')).toEqual([])
    })
  })

  describe('xyToStatus', () => {
    it('未跟踪 ?? → added', () => {
      expect(xyToStatus('??')).toBe('added')
    })
    it('新增 A → added', () => {
      expect(xyToStatus('A ')).toBe('added')
    })
    it('修改 M（staged/working）→ modified', () => {
      expect(xyToStatus('M ')).toBe('modified')
      expect(xyToStatus(' M')).toBe('modified')
    })
    it('删除 D（staged/working）→ deleted', () => {
      expect(xyToStatus('D ')).toBe('deleted')
      expect(xyToStatus(' D')).toBe('deleted')
    })
    it('重命名/拷贝 R/C → modified（目标路径）', () => {
      expect(xyToStatus('R ')).toBe('modified')
      expect(xyToStatus('C ')).toBe('modified')
    })
  })

  describe('diffSnapshots（W18 R-09：单参数，current 全集即变更清单）', () => {
    /** 辅助：构造快照（filePath → status） */
    const snap = (entries: Record<string, FileChangeStatus>) => new Map(Object.entries(entries))

    it('current 全集即变更清单（含 turn 前已 dirty 的文件也报告）', () => {
      // [HISTORICAL] dirty 漏报修复后输出只依赖 current——turn 开始前已 dirty 的文件照常报告，
      // 否则 pi 再改这些文件时 git status 仍是 modified → 漏报 → 变更集卡不显示。
      const current = snap({ 'src/a.ts': 'modified', 'src/b.ts': 'added', 'src/new.ts': 'added' })
      const changes = diffSnapshots(current)
      expect(changes).toHaveLength(3)
      const byPath = new Map(changes.map((c) => [c.filePath, c.status]))
      expect(byPath.get('src/a.ts')).toBe('modified')
      expect(byPath.get('src/b.ts')).toBe('added')
      expect(byPath.get('src/new.ts')).toBe('added')
    })

    it('current 为 null（非仓库/采集失败）→ 空数组', () => {
      expect(diffSnapshots(null)).toEqual([])
    })

    it('current 为空快照 → 空数组（无变更不推帧）', () => {
      expect(diffSnapshots(snap({}))).toEqual([])
    })

    it('R-09 死参数验证：输出形状只含 filePath/status，全集即清单（若恢复差集语义此测试提醒行为变化）', () => {
      // R-09 删除 baseline 的依据是「baseline 对输出零影响、current 全集即变更清单」。
      // 锁定输出形状与全集语义（W18 review：原断言 diffSnapshots(current) 自比较恒真，改为
      // 有实值的形状断言）；未来若有人恢复差集语义（baseline 有 current 无 → 排除），
      // 'gone-from-nowhere.ts'（仅 current 有）会从输出消失，此测试报警。
      const current = snap({ 'keep.ts': 'modified', 'gone-from-nowhere.ts': 'added' })
      expect(diffSnapshots(current)).toEqual([
        { filePath: 'keep.ts', status: 'modified' },
        { filePath: 'gone-from-nowhere.ts', status: 'added' },
      ])
    })
  })

  describe('computeLineCounts（W18 D4-5：numstat 注入纯函数）', () => {
    /** 构造 numstat 条目 */
    const ns = (path: string, add?: number, del?: number): NumstatEntry => ({ path, add, del })
    /** 构造待填充的 FileChange（FileChange[] 注解使 addLines/delLines 可选属性可写可断言） */
    const ch = (filePath: string, status: FileChange['status']): FileChange => ({ filePath, status })

    it('numstatMap 命中：填充 addLines/delLines', () => {
      const changes: FileChange[] = [ch('a.ts', 'modified'), ch('b.ts', 'added')]
      computeLineCounts(changes, new Map([['a.ts', ns('a.ts', 10, 2)], ['b.ts', ns('b.ts', 3, undefined)]]))
      expect(changes[0].addLines).toBe(10)
      expect(changes[0].delLines).toBe(2)
      expect(changes[1].addLines).toBe(3)
      expect(changes[1].delLines).toBeUndefined() // 二进制/缺失列不覆盖
    })

    it('numstatMap 为 null（采集失败）→ 行数靠 writeContents 回退（现状降级语义）', () => {
      const changes: FileChange[] = [ch('untracked.ts', 'added')]
      computeLineCounts(changes, null, new Map([['untracked.ts', 'line1\nline2\nline3']]))
      expect(changes[0].addLines).toBe(3)
    })

    it('numstatMap 缺项 + writeContents 命中 → untracked 文件从 content 分行计数', () => {
      const changes: FileChange[] = [ch('new.ts', 'added')]
      computeLineCounts(changes, new Map(), new Map([['new.ts', 'a\nb']]))
      expect(changes[0].addLines).toBe(2)
    })

    it('numstatMap 缺项 + writeContents 缺项/空串 → 行数保持 undefined（bash 建的 untracked 无行数）', () => {
      const changes: FileChange[] = [ch('bash-made.ts', 'added'), ch('empty.ts', 'added')]
      computeLineCounts(changes, new Map(), new Map([['empty.ts', '']]))
      expect(changes[0].addLines).toBeUndefined()
      expect(changes[1].addLines).toBeUndefined()
    })

    it('numstatMap 命中优先于 writeContents（已跟踪文件不读 content）', () => {
      const changes: FileChange[] = [ch('tracked.ts', 'modified')]
      computeLineCounts(
        changes,
        new Map([['tracked.ts', ns('tracked.ts', 7, 1)]]),
        new Map([['tracked.ts', 'x\ny\nz\nw\nv\nu\nt\ns\nr\nq']]),
      )
      expect(changes[0].addLines).toBe(7)
      expect(changes[0].delLines).toBe(1)
    })

    it('空 changes → no-op（不触碰任何输入）', () => {
      const changes: FileChange[] = []
      expect(() => computeLineCounts(changes, null)).not.toThrow()
    })

    it('纯函数性：同输入同输出（D4-5 验收——签名不含 cwd，numstat 结果注入）', () => {
      // 同输入两次调用结果 deepEqual（纯函数断言）
      const first: FileChange[] = [ch('a.ts', 'modified')]
      const second: FileChange[] = [ch('a.ts', 'modified')]
      const numstatMap = new Map([['a.ts', ns('a.ts', 5, 4)]])
      computeLineCounts(first, numstatMap)
      computeLineCounts(second, numstatMap)
      expect(first).toEqual(second)
    })
  })

  describe('源码零同步子进程（W18 主线程零同步 git 验收）', () => {
    // W18 review 扩范围：热路径 3 文件——采集/纯函数层（reconciler）+ 编排层（interpreter，
    // sendDiffFileChanges 链上采集点）+ port 适配层（diff-adapter，委托 GitStateService）。
    // 任何一处回流 execSync/execFileSync 都会在 streaming 期间阻塞事件循环（所有 session
    // 的 token 流排队等待）。
    const HOT_PATH_SOURCES = [
      '../src/infra/pi/file-change-reconciler.ts',
      '../src/services/session/event-interpreter.ts',
      '../src/infra/pi/file-change-diff-adapter.ts',
    ]

    it.each(HOT_PATH_SOURCES)('%s 不含 child_process import 与 execSync/execFileSync 调用（采集已收进 GitStateService 异步路径）', (rel) => {
      const source = readFileSync(fileURLToPath(new URL(rel, new URL('../../../../test/', import.meta.url))), 'utf8')
      // 断言 import 与调用形态（注释中的历史说明不误伤）
      expect(source).not.toMatch(/from\s+'node:child_process'/)
      expect(source).not.toMatch(/\bexecSync\s*\(/)
      expect(source).not.toMatch(/\bexecFileSync\s*\(/)
    })
  })
})
});
});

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

const setupOuterDir = (): void => {
  // toFake 只管 timer 面（debounce/L1/L2 语义）；真实 IO 让出走 node:timers/promises 导出，
  // 不在本替换面内（已探针核实）。
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  outerDir = mkdtempSync(join(tmpdir(), 'taiji-git-head-watcher-'))
}

const teardownOuterDir = (): void => {
  vi.useRealTimers()
  // maxRetries：目录刚 rm 后个别平台句柄释放滞后的兜底（Windows 常见，macOS 保守同配）
  rmSync(outerDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}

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
  beforeEach(setupOuterDir)
  afterEach(teardownOuterDir)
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
  beforeEach(setupOuterDir)
  afterEach(teardownOuterDir)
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
