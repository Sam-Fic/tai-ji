/**
 * infra/system 默认层单测（合并产物：file-watchers + trash + cwd-observe）。
 *
 * 来源（源文件只读保留，内容已并入本文件）：
 * - src/infra/system/file-watchers.test.ts（CwdWatcher / OutputFileWatcher / 日志站点压平）
 * - src/infra/system/trash.test.ts（trash / trashDirectory 语义）
 * - test/cwd-observe.test.ts（cwd 观测挂点 / 冷读态单次解析）
 *
 * mock 单源（vi.mock 提至文件顶层）：
 * - trash 段所需 node:child_process / node:fs / node:os / spawn-env / logger mock：
 *   node:fs 与 node:os 保留真实导出（cwd-observe 段用真 readFileSync 读 index.ts 源码）；
 *   logger 保留真实导出仅覆写 logger 成员（transitive 模块导入面不受损）。
 * - cwd-observe 段的 session-file-utils 桩（scanPiSessions）。
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync, unlinkSync } from 'node:fs'
import { platform } from 'node:os'
import { EventEmitter } from 'node:events'
import type { WatchEventType } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClientMessage } from '@taiji/shared'
import { FILE_CHANGED_PATH_LIMIT } from '@taiji/shared'
import { CwdWatcher, isExcludedCwdWatchPath, normalizeWatchRelPath, CWD_WATCH_EXCLUDED_TOP_DIRS } from '../cwd-watcher.js'
import { OutputFileWatcher } from '../output-file-watcher.js'
import { BUILTIN_IGNORE_DIRS } from '../../../services/file-service.js'
import { BackgroundTaskService } from '../../../services/background-task/background-task-service.js'
import { buildOutboundChildEnv } from '../../spawn-env.js'
import { logger } from '../../logger.js'
import { trash, trashDirectory } from '../trash.js'
import { FileMessageHandler } from '../../../transport/file-message-handler.js'
import { GitMessageHandler } from '../../../transport/git-message-handler.js'
import { FileError } from '../../../services/file-error.js'
import { FileService } from '../../../services/file-service.js'
import { GitService } from '../../../services/git-service.js'
import type { IFileExecutor } from '../../../services/ports/file-executor.js'
import type { IGitExecutor } from '../../../services/ports/git-executor.js'
import type { IGitStateService } from '../../../services/ports/git-state.js'
import type { ISessionService } from '../../../interfaces.js'

// ── Mocks（vi.mock hoist 至文件顶层；各段原声明已并入此处）────────────

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, execFileSync: vi.fn() }
})
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, unlinkSync: vi.fn(), rmSync: vi.fn() }
})
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, platform: vi.fn(() => 'darwin') }
})
vi.mock('../../spawn-env.js', () => ({ buildOutboundChildEnv: vi.fn(() => ({ PATH: '/usr/bin:/bin' })) }))
vi.mock('../../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logger.js')>()
  return {
    ...actual,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  }
})

const { scanPiSessions } = vi.hoisted(() => ({ scanPiSessions: vi.fn() }))

vi.mock('../../../infra/pi/session-file-utils.js', () => ({ scanPiSessions }))

// ── 来自 src/infra/system/file-watchers.test.ts ──────────────────────

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

type Listener = (eventType: WatchEventType, filename: string | null) => void

class FakeWatcher extends EventEmitter {
  close = vi.fn(() => {
    this.emit('close')
  })
}

type MountRecord = {
  cwd: string
  opts: { recursive?: boolean; persistent?: boolean }
  watcher: FakeWatcher
}

/** 组装被测实例：替身 watch 记录每次挂载，刷新回调入队由测试排空。 */
function makeRig(extra: { readGitDir?: (cwd: string) => string | null } = {}) {
  const mounts: MountRecord[] = []
  const flushQueue: Array<() => void> = []
  const frames: Array<{ cwd: string; changes: Array<{ type: string; path: string }>; all?: boolean; reason?: string; sids: string[] }> = []
  const onCwdChanged = vi.fn((frame, sessionIds: ReadonlySet<string>) => {
    frames.push({ cwd: frame.cwd, changes: frame.changes, all: frame.all, reason: frame.reason, sids: [...sessionIds].sort() })
  })
  const watchImpl = vi.fn((cwd: string, opts: { recursive?: boolean; persistent?: boolean }, listener: Listener) => {
    const watcher = new FakeWatcher()
    mounts.push({ cwd, opts, watcher })
    // 真实 fs.watch 的回调是构造参数；替身在 emit 'event' 时转发到该回调
    watcher.on('event', (eventType: WatchEventType, filename: string | null) => listener(eventType, filename))
    return watcher
  })
  const watcher = new CwdWatcher({
    onCwdChanged,
    watchImpl: watchImpl as never,
    scheduleFlush: (cb) => {
      flushQueue.push(cb)
    },
    readGitDir: extra.readGitDir ?? (() => null),
  })
  /** 对第 idx 个挂载（默认最近一个）灌事件 */
  const emit = (eventType: WatchEventType, filename: string | null, idx = mounts.length - 1) => {
    mounts[idx].watcher.emit('event', eventType, filename)
  }
  /** 显式指定挂载下标的灌事件（worktree 双 watcher 场景） */
  const emitAt = (idx: number, eventType: WatchEventType, filename: string | null) => {
    mounts[idx].watcher.emit('event', eventType, filename)
  }
  /** 排空一轮刷新队列（一次 flush 调用即一个 IO 轮次边界） */
  const flushRounds = (rounds = 1) => {
    for (let i = 0; i < rounds; i++) {
      const batch = flushQueue.splice(0, flushQueue.length)
      for (const cb of batch) cb()
    }
  }
  return { watcher, mounts, flushQueue, frames, onCwdChanged, watchImpl, emit, emitAt, flushRounds }
}

// ── CwdWatcher 段（E2）───────────────────────────────────────────

describe('CwdWatcher 挂载集合', () => {
  it('distinct cwd 各一个递归 watcher；同 cwd 多 session 共用同一 watcher', () => {
    const rig = makeRig()
    rig.watcher.observe('s1', '/repo/a')
    rig.watcher.observe('s2', '/repo/a')
    rig.watcher.observe('s3', '/repo/b')
    expect(rig.mounts.map((m) => m.cwd)).toEqual(['/repo/a', '/repo/b'])
    expect(rig.mounts[0].opts).toEqual({ recursive: true, persistent: false })
    expect(rig.watcher.watchedCwdsForTests().sort()).toEqual(['/repo/a', '/repo/b'])
    expect(rig.watcher.sessionIdsForTests('/repo/a').sort()).toEqual(['s1', 's2'])
    expect(rig.watcher.sessionIdsForTests('/repo/b')).toEqual(['s3'])
  })

  it('observe 幂等：重复 observe 同 session 同 cwd 不重挂', () => {
    const rig = makeRig()
    rig.watcher.observe('s1', '/repo/a')
    rig.watcher.observe('s1', '/repo/a')
    expect(rig.mounts).toHaveLength(1)
  })

  it('session 换 cwd：摘旧关联（旧 cwd 无剩余 session 即关 watcher）、挂新 cwd', () => {
    const rig = makeRig()
    rig.watcher.observe('s1', '/repo/a')
    rig.watcher.observe('s1', '/repo/b')
    expect(rig.mounts[0].watcher.close).toHaveBeenCalledTimes(1)
    expect(rig.watcher.watchedCwdsForTests()).toEqual(['/repo/b'])
    expect(rig.watcher.sessionIdsForTests('/repo/a')).toEqual([])
    expect(rig.watcher.sessionIdsForTests('/repo/b')).toEqual(['s1'])
  })

  it('forgetSessions：收缩到空即关 watcher 并删条目；重复 forget 无副作用', () => {
    const rig = makeRig()
    rig.watcher.observe('s1', '/repo/a')
    rig.watcher.observe('s2', '/repo/a')
    rig.watcher.forgetSessions(['s1', 'unknown'])
    expect(rig.mounts[0].watcher.close).not.toHaveBeenCalled()
    expect(rig.watcher.sessionIdsForTests('/repo/a')).toEqual(['s2'])
    rig.watcher.forgetSessions(['s2'])
    rig.watcher.forgetSessions(['s2'])
    expect(rig.mounts[0].watcher.close).toHaveBeenCalledTimes(1)
    expect(rig.watcher.watchedCwdsForTests()).toEqual([])
  })

  it('dispose：全部 watcher 关闭；其后 observe / 迟到事件不产帧', () => {
    const rig = makeRig()
    rig.watcher.observe('s1', '/repo/a')
    rig.watcher.observe('s2', '/repo/b')
    rig.emit('rename', 'src/x.ts', 0)
    rig.watcher.dispose()
    rig.watcher.dispose()
    rig.emit('rename', 'src/y.ts', 1)
    rig.watcher.observe('s3', '/repo/c')
    rig.flushRounds(2)
    expect(rig.mounts.every((m) => m.watcher.close.mock.calls.length === 1)).toBe(true)
    expect(rig.mounts).toHaveLength(2)
    expect(rig.frames).toEqual([])
  })
})

describe('CwdWatcher IO 轮次合帧', () => {
  it('同轮多事件 → 一帧；同路径去重（type 取后到）', () => {
    const rig = makeRig()
    rig.watcher.observe('s1', '/repo/a')
    rig.emit('rename', 'src/new.ts')
    rig.emit('change', 'src/new.ts')
    rig.emit('rename', 'README.md')
    expect(rig.frames).toEqual([])
    expect(rig.flushQueue).toHaveLength(1)
    rig.flushRounds()
    expect(rig.frames).toEqual([{
      cwd: '/repo/a',
      changes: [{ type: 'change', path: 'src/new.ts' }, { type: 'rename', path: 'README.md' }],
      sids: ['s1'],
    }])
    expect(rig.watcher.pendingPathsForTests('/repo/a')).toEqual([])
  })

  it('跨轮两帧：首轮排空后再到的事件进下一轮', () => {
    const rig = makeRig()
    rig.watcher.observe('s1', '/repo/a')
    rig.emit('rename', 'a.ts')
    rig.flushRounds()
    rig.emit('rename', 'b.ts')
    rig.flushRounds()
    expect(rig.frames.map((f) => f.changes.map((c) => c.path))).toEqual([['a.ts'], ['b.ts']])
  })

  it('帧对共享该 cwd 的全部 session 各带一份（sessionIds 快照）', () => {
    const rig = makeRig()
    rig.watcher.observe('s1', '/repo/a')
    rig.watcher.observe('s2', '/repo/a')
    rig.emit('rename', 'a.ts')
    rig.flushRounds()
    expect(rig.frames[0].sids).toEqual(['s1', 's2'])
    expect(rig.onCwdChanged).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/repo/a' }), expect.any(Set))
  })

  it('默认调度 = setImmediate：fake timers 推进即刷新（零 setTimeout）', async () => {
    vi.useFakeTimers()
    const mounts: MountRecord[] = []
    const frames: string[] = []
    const watcher = new CwdWatcher({
      onCwdChanged: (frame) => frames.push(frame.changes.map((c) => c.path).join(',')),
      watchImpl: ((_cwd: string, _opts: unknown, listener: Listener) => {
        const w = new FakeWatcher()
        mounts.push({ cwd: _cwd, opts: {}, watcher: w })
        w.on('event', (t: WatchEventType, f: string | null) => listener(t, f))
        return w
      }) as never,
    })
    watcher.observe('s1', '/repo/a')
    mounts[0].watcher.emit('event', 'rename', 'a.ts')
    mounts[0].watcher.emit('event', 'rename', 'b.ts')
    // 同轮只排一次 setImmediate（IO 轮次合帧：事件并入 pending，刷新只排一次）
    expect(vi.getTimerCount()).toBe(1)
    vi.runAllTimers()
    expect(frames).toEqual(['a.ts,b.ts'])
    watcher.dispose()
  })
})

describe('CwdWatcher 启动期合成根事件丢弃（开关表行 17）', () => {
  it('相对路径 === basename(cwd) 的合成 change 不进帧、不排刷新', () => {
    const rig = makeRig()
    rig.watcher.observe('s1', '/tmp/proj')
    rig.emit('change', 'proj')
    expect(rig.flushQueue).toHaveLength(0)
    expect(rig.watcher.pendingPathsForTests('/tmp/proj')).toEqual([])
  })

  it('同名前缀的真实子路径不误丢（proj/x.ts 进帧）；合成帧后真实事件照常成帧且不含根 basename', () => {
    const rig = makeRig()
    rig.watcher.observe('s1', '/tmp/proj')
    rig.emit('change', 'proj')
    rig.emit('rename', 'proj/x.ts')
    rig.emit('rename', 'src/a.ts')
    rig.flushRounds()
    expect(rig.frames).toHaveLength(1)
    expect(rig.frames[0].changes.map((c) => c.path)).toEqual(['proj/x.ts', 'src/a.ts'])
  })
})

describe('CwdWatcher 排除过滤（F11，开关表行 1-2）', () => {
  it('七项首段与 .git/*.lock 丢弃；.git/index 与兄弟路径放行', () => {
    const rig = makeRig()
    rig.watcher.observe('s1', '/repo/a')
    for (const p of ['node_modules/x/index.js', 'dist/bundle.js', 'build/out.js', 'coverage/lcov.info', '.next/cache', '.cache/foo', '.turbo/log']) {
      rig.emit('rename', p)
    }
    rig.emit('rename', '.git/index.lock')
    rig.emit('rename', '.git/HEAD.lock')
    rig.emit('rename', '.git/worktrees/w1/index.lock')
    rig.emit('rename', '.git/index')
    rig.emit('rename', '.git/HEAD')
    rig.emit('rename', 'node_modules.md')
    rig.emit('rename', 'src/a.ts')
    rig.flushRounds()
    expect(rig.frames).toHaveLength(1)
    expect(rig.frames[0].changes.map((c) => c.path)).toEqual(['.git/index', '.git/HEAD', 'node_modules.md', 'src/a.ts'])
  })

  it('排除集 = BUILTIN_IGNORE_DIRS 去 .git（两处同步断言）', () => {
    expect([...CWD_WATCH_EXCLUDED_TOP_DIRS].sort()).toEqual([...BUILTIN_IGNORE_DIRS].filter((d) => d !== '.git').sort())
    expect(CWD_WATCH_EXCLUDED_TOP_DIRS.has('.git')).toBe(false)
  })

  it('isExcludedCwdWatchPath / normalizeWatchRelPath 纯函数边界', () => {
    expect(isExcludedCwdWatchPath('dist')).toBe(true)
    expect(isExcludedCwdWatchPath('dist/')).toBe(true)
    expect(isExcludedCwdWatchPath('distx/a')).toBe(false)
    expect(isExcludedCwdWatchPath('.git')).toBe(false)
    expect(isExcludedCwdWatchPath('.git/index.lock')).toBe(true)
    expect(isExcludedCwdWatchPath('.git/index.lock.bak')).toBe(false)
    // 反斜杠只在 win32 归一：POSIX 上 `\` 是合法文件名字符（P4-1）
    expect(normalizeWatchRelPath('src\\lib\\a.ts', 'win32')).toBe('src/lib/a.ts')
    expect(normalizeWatchRelPath('src\\lib\\a.ts', 'darwin')).toBe('src\\lib\\a.ts')
    expect(normalizeWatchRelPath('./a.ts', 'darwin')).toBe('a.ts')
    expect(normalizeWatchRelPath('a.ts', 'darwin')).toBe('a.ts')
    expect(normalizeWatchRelPath('a\\b.txt', 'linux')).toBe('a\\b.txt')
  })

  it('含反斜杠的文件名在 POSIX 上保真进帧（不被压平成不存在的子路径）', () => {
    if (process.platform === 'win32') return
    const rig = makeRig()
    rig.watcher.observe('s1', '/repo/a')
    rig.emit('rename', 'a\\b.txt')
    rig.flushRounds()
    expect(rig.frames).toEqual([{ cwd: '/repo/a', changes: [{ type: 'rename', path: 'a\\b.txt' }], sids: ['s1'] }])
  })
})

describe('CwdWatcher 上限折叠（开关表行 6）', () => {
  it(`> ${FILE_CHANGED_PATH_LIMIT} 路径 → 一帧 all:true / overflow，changes 为空；折叠后同轮事件不再记`, () => {
    const rig = makeRig()
    rig.watcher.observe('s1', '/repo/a')
    for (let i = 0; i < FILE_CHANGED_PATH_LIMIT; i++) rig.emit('rename', `f/${i}.ts`)
    expect(rig.watcher.pendingPathsForTests('/repo/a')).toHaveLength(FILE_CHANGED_PATH_LIMIT)
    rig.emit('rename', 'f/overflow.ts')
    expect(rig.watcher.pendingPathsForTests('/repo/a')).toBeNull()
    rig.emit('rename', 'f/after.ts')
    rig.flushRounds()
    expect(rig.frames).toEqual([{ cwd: '/repo/a', changes: [], all: true, reason: 'overflow', sids: ['s1'] }])
  })

  it('恰好等于上限不折叠；下一轮从空集重新计数', () => {
    const rig = makeRig()
    rig.watcher.observe('s1', '/repo/a')
    for (let i = 0; i < FILE_CHANGED_PATH_LIMIT + 1; i++) rig.emit('rename', `f/${i}.ts`)
    rig.flushRounds()
    rig.emit('rename', 'g.ts')
    rig.flushRounds()
    expect(rig.frames[0].all).toBe(true)
    expect(rig.frames[1]).toEqual({ cwd: '/repo/a', changes: [{ type: 'rename', path: 'g.ts' }], sids: ['s1'] })
  })

  it('filename 为 null（平台未提供名字）→ all:true 全量失效提示', () => {
    const rig = makeRig()
    rig.watcher.observe('s1', '/repo/a')
    rig.emit('rename', null)
    rig.emit('rename', 'a.ts')
    rig.flushRounds()
    expect(rig.frames).toEqual([{ cwd: '/repo/a', changes: [], all: true, reason: 'overflow', sids: ['s1'] }])
  })
})

describe('CwdWatcher error 收窄拆除（非功能项 watcher error 出口）', () => {
  it('error 事件：只拆该 cwd 的 watcher、挂载集合保留、pending 作废不发帧；下一次 observe 重挂', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rig = makeRig()
    rig.watcher.observe('s1', '/repo/a')
    rig.watcher.observe('s2', '/repo/b')
    rig.emit('rename', 'a.ts', 0)
    rig.mounts[0].watcher.emit('error', Object.assign(new Error('EMFILE'), { code: 'EMFILE' }))
    expect(rig.mounts[0].watcher.close).toHaveBeenCalledTimes(1)
    expect(rig.mounts[1].watcher.close).not.toHaveBeenCalled()
    expect(rig.watcher.watchedCwdsForTests()).toEqual(['/repo/b'])
    expect(rig.watcher.sessionIdsForTests('/repo/a')).toEqual(['s1'])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('EMFILE')
    expect(String(warn.mock.calls[0][0])).toContain('/repo/a')
    rig.flushRounds()
    expect(rig.frames).toEqual([])
    // 迟到事件（旧 watcher 已拆）不再进入管线
    rig.emit('rename', 'late.ts', 0)
    expect(rig.flushQueue).toHaveLength(0)
    // 恢复归下一次 observe 边沿：重挂新 watcher，事件照常成帧
    rig.watcher.observe('s1', '/repo/a')
    expect(rig.mounts).toHaveLength(3)
    expect(rig.watcher.watchedCwdsForTests().sort()).toEqual(['/repo/a', '/repo/b'])
    rig.emit('rename', 'fresh.ts')
    rig.flushRounds()
    expect(rig.frames).toEqual([{ cwd: '/repo/a', changes: [{ type: 'rename', path: 'fresh.ts' }], sids: ['s1'] }])
    warn.mockRestore()
  })

  it('构造抛（cwd 不存在）→ warn、不抛出调用方、无 watcher；挂载集合仍登记', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rig = makeRig()
    rig.watchImpl.mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    })
    expect(() => rig.watcher.observe('s1', '/gone')).not.toThrow()
    expect(rig.watcher.watchedCwdsForTests()).toEqual([])
    expect(rig.watcher.sessionIdsForTests('/gone')).toEqual(['s1'])
    expect(String(warn.mock.calls[0][0])).toContain('ENOENT')
    warn.mockRestore()
  })

  it('warn 内插的 cwd 含换行 / 控制字符 → 压平成单行（不伪造独立日志行，P4-2）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rig = makeRig()
    const forged = '/nonexistent-dir\n[file:changed] forged-frame-line\u2028cwd'
    rig.watcher.observe('s1', forged)
    rig.mounts[rig.mounts.length - 1].watcher.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
    const msg = String(warn.mock.calls[0][0])
    expect(msg).not.toMatch(/[\r\n\u2028\u2029]/)
    expect(msg).toContain('/nonexistent-dir [file:changed] forged-frame-line cwd')
    expect(msg.split('\n')).toHaveLength(1)
    warn.mockRestore()
  })
})

describe('CwdWatcher worktree 布局 gitdir 观测（P2-5）', () => {
  it('cwd/.git 为 gitfile 时额外挂 gitdir watcher（非递归）；事件映射 .git/<rel> 进帧 + 过滤 lock', () => {
    const rig = makeRig({ readGitDir: (cwd) => (cwd === '/repo/wt' ? '/main/.git/worktrees/wt' : null) })
    rig.watcher.observe('s1', '/repo/wt')
    expect(rig.mounts.map((m) => m.cwd)).toEqual(['/repo/wt', '/main/.git/worktrees/wt'])
    expect(rig.mounts[0].opts).toEqual({ recursive: true, persistent: false })
    expect(rig.mounts[1].opts).toEqual({ persistent: false })
    expect(rig.watcher.watchedCwdsForTests()).toEqual(['/repo/wt'])

    // gitdir 事件：index / HEAD → `.git/...` 进帧；index.lock 被排除；合成根事件（basename=wt）丢弃
    rig.emitAt(1, 'rename', 'index')
    rig.emitAt(1, 'rename', 'HEAD')
    rig.emitAt(1, 'rename', 'index.lock')
    rig.emitAt(1, 'change', 'wt')
    rig.flushRounds()
    expect(rig.frames).toEqual([{
      cwd: '/repo/wt',
      changes: [{ type: 'rename', path: '.git/index' }, { type: 'rename', path: '.git/HEAD' }],
      sids: ['s1'],
    }])
  })

  it('gitdir watcher error（异步）→ 只拆 gitdir watcher，主 cwd watcher 保持可用（P5-2）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rig = makeRig({ readGitDir: (cwd) => (cwd === '/repo/wt' ? '/main/.git/worktrees/wt' : null) })
    rig.watcher.observe('s1', '/repo/wt')
    rig.mounts[1].watcher.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
    expect(rig.mounts[1].watcher.close).toHaveBeenCalledTimes(1)
    expect(rig.mounts[0].watcher.close).not.toHaveBeenCalled()
    expect(rig.watcher.watchedCwdsForTests()).toEqual(['/repo/wt'])
    const msg = String(warn.mock.calls[0][0])
    expect(msg).toContain('gitdir fs.watch error (ENOENT)')
    expect(msg).toContain('/main/.git/worktrees/wt')

    // 主 watcher 继续收事件进帧（该 cwd 工作树实时刷新不受连坐）
    rig.emitAt(0, 'rename', 'a.ts')
    rig.flushRounds()
    expect(rig.frames[0].changes).toEqual([{ type: 'rename', path: 'a.ts' }])

    // 重复 observe 不重挂（不重复 warn）；主 watcher 失效后下一次 observe 重挂两者
    rig.watcher.observe('s1', '/repo/wt')
    expect(rig.mounts).toHaveLength(2)
    expect(warn).toHaveBeenCalledTimes(1)
    rig.mounts[0].watcher.emit('error', Object.assign(new Error('EMFILE'), { code: 'EMFILE' }))
    expect(rig.watcher.watchedCwdsForTests()).toEqual([])
    rig.watcher.observe('s1', '/repo/wt')
    expect(rig.mounts).toHaveLength(4)
    rig.emitAt(3, 'rename', 'index')
    rig.flushRounds()
    expect(rig.frames[1].changes).toEqual([{ type: 'rename', path: '.git/index' }])
    warn.mockRestore()
  })

  it('gitdir watcher 构造同步抛（ENOENT）→ 只 warn 并放弃 gitdir watcher，主 watcher 正常收事件（P5-2）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const mainWatchers: FakeWatcher[] = []
    const flushQueue: Array<() => void> = []
    const frames: Array<{ changes: Array<{ type: string; path: string }> }> = []
    const watchImpl = vi.fn((cwd: string, _opts: unknown, listener: Listener) => {
      if (cwd === '/main/.git/worktrees/wt') {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      }
      const watcher = new FakeWatcher()
      mainWatchers.push(watcher)
      watcher.on('event', (eventType: WatchEventType, filename: string | null) => listener(eventType, filename))
      return watcher
    })
    const watcher = new CwdWatcher({
      onCwdChanged: (frame) => frames.push({ changes: frame.changes }),
      watchImpl: watchImpl as never,
      scheduleFlush: (cb) => {
        flushQueue.push(cb)
      },
      readGitDir: (cwd) => (cwd === '/repo/wt' ? '/main/.git/worktrees/wt' : null),
    })
    watcher.observe('s1', '/repo/wt')
    expect(mainWatchers).toHaveLength(1)
    expect(watcher.watchedCwdsForTests()).toEqual(['/repo/wt'])
    const msg = String(warn.mock.calls[0]?.[0])
    expect(msg).toContain('gitdir fs.watch error (ENOENT)')
    expect(msg).not.toContain('watcher for /repo/wt closed')

    mainWatchers[0].emit('event', 'rename', 'src/a.ts')
    for (const cb of flushQueue.splice(0)) cb()
    expect(frames[0].changes).toEqual([{ type: 'rename', path: 'src/a.ts' }])
    watcher.dispose()
    expect(mainWatchers[0].close).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('forgetSessions / dispose 同时关闭主 watcher 与 gitdir watcher', () => {
    const rig = makeRig({ readGitDir: (cwd) => (cwd === '/repo/wt' ? '/main/.git/worktrees/wt' : null) })
    rig.watcher.observe('s1', '/repo/wt')
    rig.watcher.forgetSessions(['s1'])
    expect(rig.mounts[0].watcher.close).toHaveBeenCalledTimes(1)
    expect(rig.mounts[1].watcher.close).toHaveBeenCalledTimes(1)
    expect(rig.watcher.watchedCwdsForTests()).toEqual([])

    const rig2 = makeRig({ readGitDir: (cwd) => (cwd === '/repo/wt' ? '/main/.git/worktrees/wt' : null) })
    rig2.watcher.observe('s1', '/repo/wt')
    rig2.watcher.dispose()
    expect(rig2.mounts.every((m) => m.watcher.close.mock.calls.length === 1)).toBe(true)
    rig2.emitAt(1, 'rename', 'index')
    rig2.flushRounds()
    expect(rig2.frames).toEqual([])
  })
})

// ── OutputFileWatcher 段（E14）──────────────────────────────────

class OutputFakeWatcher extends EventEmitter {
  close = vi.fn()
}

type OutputMountRecord = { file: string; opts: { persistent?: boolean }; watcher: OutputFakeWatcher; emit: () => void; fireError: (err: NodeJS.ErrnoException) => void }

function makeOutputRig() {
  const mounts: OutputMountRecord[] = []
  const flushQueue: Array<() => void> = []
  const frames: Array<{ sessionId: string; taskId: string }> = []
  const missing = new Set<string>()
  const nonRegular = new Set<string>()
  const throwOnWatch = new Set<string>()
  const onOutputChanged = vi.fn((sessionId: string, taskId: string) => frames.push({ sessionId, taskId }))

  const watchImpl = vi.fn((file: string, opts: { persistent?: boolean }, listener: () => void) => {
    if (throwOnWatch.has(file)) {
      const err = Object.assign(new Error(`ENOENT: no such file or directory, watch '${file}'`), { code: 'ENOENT' })
      throw err
    }
    const watcher = new OutputFakeWatcher()
    const record: OutputMountRecord = {
      file,
      opts,
      watcher,
      emit: () => listener(),
      fireError: (err) => watcher.emit('error', err),
    }
    mounts.push(record)
    return watcher
  })

  const watcher = new OutputFileWatcher({
    onOutputChanged,
    watchImpl: watchImpl as never,
    scheduleFlush: (cb) => {
      flushQueue.push(cb)
    },
    fileExists: (file) => !missing.has(file),
    fileIsRegular: (file) => !missing.has(file) && !nonRegular.has(file),
  })

  return {
    watcher,
    mounts,
    frames,
    onOutputChanged,
    watchImpl,
    missing,
    nonRegular,
    throwOnWatch,
    flush: () => {
      const queued = flushQueue.splice(0)
      for (const cb of queued) cb()
    },
    pendingFlushCount: () => flushQueue.length,
  }
}

describe('OutputFileWatcher 挂载与合帧', () => {
  it('watch 挂一个单文件 watcher（persistent:false）；同轮多事件合为一次 onOutputChanged', () => {
    const rig = makeOutputRig()
    expect(rig.watcher.watch('s1', 't1', '/logs/t1.log')).toBe(true)
    expect(rig.mounts).toHaveLength(1)
    expect(rig.mounts[0].opts).toEqual({ persistent: false })
    expect(rig.watcher.isWatching('s1', 't1')).toBe(true)

    rig.mounts[0].emit()
    rig.mounts[0].emit()
    rig.mounts[0].emit()
    expect(rig.onOutputChanged).not.toHaveBeenCalled()
    rig.flush()
    expect(rig.frames).toEqual([{ sessionId: 's1', taskId: 't1' }])
    expect(rig.onOutputChanged).toHaveBeenCalledTimes(1)

    // 跨轮：新事件 → 新一帧
    rig.mounts[0].emit()
    rig.flush()
    expect(rig.frames).toHaveLength(2)
  })

  it('同一 (sessionId, taskId) 重复 watch 幂等（不新建 watcher）；不同任务各一个', () => {
    const rig = makeOutputRig()
    expect(rig.watcher.watch('s1', 't1', '/logs/t1.log')).toBe(true)
    expect(rig.watcher.watch('s1', 't1', '/logs/t1.log')).toBe(true)
    expect(rig.watcher.watch('s1', 't2', '/logs/t2.log')).toBe(true)
    expect(rig.mounts).toHaveLength(2)
    expect(rig.watcher.watchedKeysForTests()).toEqual(['s1\u0000t1', 's1\u0000t2'])

    // 路径变了（registry 重写）→ 摘旧挂新
    expect(rig.watcher.watch('s1', 't1', '/logs/t1-new.log')).toBe(true)
    expect(rig.mounts).toHaveLength(3)
    expect(rig.mounts[0].watcher.close).toHaveBeenCalledTimes(1)
    expect(rig.mounts[2].file).toBe('/logs/t1-new.log')
  })
})

describe('OutputFileWatcher 退订与销毁（退订后零帧）', () => {
  it('unwatch 关闭该任务 watcher：之后事件零帧', () => {
    const rig = makeOutputRig()
    rig.watcher.watch('s1', 't1', '/logs/t1.log')
    rig.mounts[0].emit()
    rig.flush()
    expect(rig.frames).toHaveLength(1)

    rig.watcher.unwatch('s1', 't1')
    expect(rig.mounts[0].watcher.close).toHaveBeenCalledTimes(1)
    expect(rig.watcher.isWatching('s1', 't1')).toBe(false)

    // 迟到事件（已在队列 / 关闭后误触）不再成帧
    rig.mounts[0].emit()
    rig.flush()
    expect(rig.frames).toHaveLength(1)
    // 幂等
    expect(() => rig.watcher.unwatch('s1', 't1')).not.toThrow()
  })

  it('unwatchSession 只关该 session：其他 session / 任务照常', () => {
    const rig = makeOutputRig()
    rig.watcher.watch('s1', 't1', '/logs/t1.log')
    rig.watcher.watch('s1', 't2', '/logs/t2.log')
    rig.watcher.watch('s2', 't3', '/logs/t3.log')
    rig.watcher.unwatchSession('s1')
    expect(rig.mounts[0].watcher.close).toHaveBeenCalledTimes(1)
    expect(rig.mounts[1].watcher.close).toHaveBeenCalledTimes(1)
    expect(rig.mounts[2].watcher.close).not.toHaveBeenCalled()
    expect(rig.watcher.isWatching('s1', 't1')).toBe(false)
    expect(rig.watcher.isWatching('s2', 't3')).toBe(true)

    rig.mounts[2].emit()
    rig.flush()
    expect(rig.frames).toEqual([{ sessionId: 's2', taskId: 't3' }])
  })

  it('dispose 关闭全部 watcher 且不再接受 watch', () => {
    const rig = makeOutputRig()
    rig.watcher.watch('s1', 't1', '/logs/t1.log')
    rig.watcher.dispose()
    expect(rig.mounts[0].watcher.close).toHaveBeenCalledTimes(1)
    expect(rig.watcher.watch('s1', 't1', '/logs/t1.log')).toBe(false)
    expect(rig.mounts).toHaveLength(1)
    rig.mounts[0].emit()
    rig.flush()
    expect(rig.frames).toHaveLength(0)
    rig.watcher.dispose()
  })
})

describe('OutputFileWatcher 不可信输出面（文件被删 / watch error / 构造抛）', () => {
  it('文件被删（事件时 fileExists=false）：先发一次 onOutputChanged 再关 watcher + warn（B6 顺序前提）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rig = makeOutputRig()
    rig.watcher.watch('s1', 't1', '/logs/t1.log')
    rig.missing.add('/logs/t1.log')

    rig.mounts[0].emit()
    rig.flush()
    expect(rig.frames).toEqual([{ sessionId: 's1', taskId: 't1' }])
    expect(rig.mounts[0].watcher.close).toHaveBeenCalledTimes(1)
    expect(rig.watcher.isWatching('s1', 't1')).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('output file missing')
    expect(String(warn.mock.calls[0][0])).toContain('s1')
    expect(String(warn.mock.calls[0][0])).toContain('t1')

    // 关后不再发帧
    rig.mounts[0].emit()
    rig.flush()
    expect(rig.frames).toHaveLength(1)
  })

  it('文件缺失时再订阅：watch 构造抛 → 返回 false 且不入表（watching=false）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rig = makeOutputRig()
    rig.throwOnWatch.add('/logs/gone.log')
    expect(rig.watcher.watch('s1', 't1', '/logs/gone.log')).toBe(false)
    expect(rig.watcher.isWatching('s1', 't1')).toBe(false)
    expect(rig.watcher.watchedKeysForTests()).toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('ENOENT')
  })

  it('输出文件被置换为非普通文件（FIFO/设备/目录）：按 lost 处理——先发一帧再拆 watcher + warn（P2-3）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rig = makeOutputRig()
    rig.watcher.watch('s1', 't1', '/logs/t1.log')
    // 文件存在但不是普通文件（existsSync(FIFO)=true，lstat().isFile()=false）
    rig.nonRegular.add('/logs/t1.log')

    rig.mounts[0].emit()
    rig.flush()
    expect(rig.frames).toEqual([{ sessionId: 's1', taskId: 't1' }])
    expect(rig.mounts[0].watcher.close).toHaveBeenCalledTimes(1)
    expect(rig.watcher.isWatching('s1', 't1')).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('not a regular file')
    expect(String(warn.mock.calls[0][0])).toContain('s1')
    expect(String(warn.mock.calls[0][0])).toContain('t1')

    // 拆后不再发帧（自动 re-tail 不会由持续观察引入挂起）
    rig.mounts[0].emit()
    rig.flush()
    expect(rig.frames).toHaveLength(1)
  })

  it('error 事件：只拆该任务 watcher + warn；再次 watch 为重挂边沿（成功恢复观测）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rig = makeOutputRig()
    rig.watcher.watch('s1', 't1', '/logs/t1.log')
    rig.watcher.watch('s1', 't2', '/logs/t2.log')

    rig.mounts[0].fireError(Object.assign(new Error('EACCES'), { code: 'EACCES' }))
    expect(rig.mounts[0].watcher.close).toHaveBeenCalledTimes(1)
    expect(rig.watcher.isWatching('s1', 't1')).toBe(false)
    expect(rig.watcher.isWatching('s1', 't2')).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('EACCES')

    // 拆后事件零帧
    rig.mounts[0].emit()
    rig.flush()
    expect(rig.frames).toHaveLength(0)

    // 下一次 watch（outputWatch 订阅边沿）重挂：新 watcher 生效
    expect(rig.watcher.watch('s1', 't1', '/logs/t1.log')).toBe(true)
    expect(rig.mounts).toHaveLength(3)
    rig.mounts[2].emit()
    rig.flush()
    expect(rig.frames).toEqual([{ sessionId: 's1', taskId: 't1' }])
  })
})

// ── 日志站点压平段（P4-2，prune-attacks card04）──────────────────
// CwdWatcher 站点已由上段 error 收窄 describe 的 P4-2 用例覆盖；本段保留
// BackgroundTaskService.outputWatch 站点（helper 本体单测在 packages/shared）。

describe('runtime 日志站点压平（P4-2）', () => {
  it('BackgroundTaskService.outputWatch：客户端 taskId 含换行时不拆成多行日志', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const svc = new BackgroundTaskService({
      onTasksChanged: () => {},
      // 不存在的目录：listTasks 走「目录缺失 → 空表」分支，零真实 fs 写入
      piAgentDir: '/nonexistent-taiji-bg-task-dir',
    })
    const forged = 't1\n[file:changed] forged'
    expect(svc.outputWatch('s1', forged)).toBe(false)
    const msg = String(log.mock.calls[0]?.[0])
    expect(msg).not.toMatch(/[\r\n\u2028\u2029]/)
    expect(msg).toContain('taskId=t1 [file:changed] forged')
  })
})

// ── 来自 src/infra/system/trash.test.ts ──────────────────────────────

const execFileSyncMock = vi.mocked(execFileSync)
const unlinkSyncMock = vi.mocked(unlinkSync)
const rmSyncMock = vi.mocked(rmSync)
const platformMock = vi.mocked(platform)
const buildOutboundChildEnvMock = vi.mocked(buildOutboundChildEnv)
const loggerErrorMock = vi.mocked(logger.error)

const SESSION_FILE = '/tmp/taiji-test/sessions/abc-123.jsonl'
const SESSION_TREE = '/tmp/taiji-test/ext-sessions/abc-123'

describe('trash（mac 路径：失败保留文件 + 报错，永不永久删除）', () => {
  beforeEach(() => {
    execFileSyncMock.mockReset().mockReturnValue('')
    unlinkSyncMock.mockReset()
    buildOutboundChildEnvMock.mockReset().mockReturnValue({ PATH: '/usr/bin:/bin' })
    loggerErrorMock.mockReset()
    platformMock.mockReset().mockReturnValue('darwin')
  })

  it('① 正常路径：trash 命令成功 → resolve 进废纸篓，不抛错、不 unlink、env 走出站契约构建器', async () => {
    await expect(trash(SESSION_FILE)).resolves.toBeUndefined()
    expect(execFileSyncMock).toHaveBeenCalledTimes(1)
    // RT-8#2：数组参数形态，路径作为单一 argv 元素（不经 shell 解释）
    expect(execFileSyncMock.mock.calls[0]?.[0]).toBe('trash')
    expect(execFileSyncMock.mock.calls[0]?.[1]).toEqual([SESSION_FILE])
    // C-proc-09：出站契约保持（env 必须经 buildOutboundChildEnv 组装）
    expect(buildOutboundChildEnvMock).toHaveBeenCalledTimes(1)
    // 5s 超时量级保持现状（D4-3）；stdio 缺省 pipe：失败时 stderr 进 error.stderr
    expect(execFileSyncMock.mock.calls[0]?.[2]).toMatchObject({ timeout: 5000, env: { PATH: '/usr/bin:/bin' } })
    expect(unlinkSyncMock).not.toHaveBeenCalled()
  })

  it('② trash 超时/失败 → 抛结构化错误，文件不被 unlinkSync（降级永久删除路径已删除）', async () => {
    execFileSyncMock.mockImplementation(() => {
      throw new Error('Command timed out') // 子进程超时形态
    })
    await expect(trash(SESSION_FILE)).rejects.toThrow('移入废纸篓失败')
    // trash CLI 与 osascript 回落均失败（两次尝试）后才报错
    expect(execFileSyncMock).toHaveBeenCalledTimes(2)
    // G4 核心：任何系统状态下文件要么进废纸篓要么留在原地——绝不 unlinkSync
    expect(unlinkSyncMock).not.toHaveBeenCalled()
  })

  it('③ 错误消息含文件路径与两类恢复指引（稍后重试 / 访达手动拖入废纸篓）', async () => {
    execFileSyncMock.mockImplementation(() => {
      throw new Error('Command timed out')
    })
    await expect(trash(SESSION_FILE)).rejects.toThrow(
      expect.objectContaining({
        message: expect.stringMatching(/移入废纸篓失败.*\/tmp\/taiji-test\/sessions\/abc-123\.jsonl.*稍后重试.*访达.*废纸篓/s),
      }),
    )
  })

  it('③a 失败经 logger.error 落盘留痕（D4-2：console 在打包环境不可观测）', async () => {
    execFileSyncMock.mockImplementation(() => {
      throw new Error('osascript: Finder is busy')
    })
    await expect(trash(SESSION_FILE)).rejects.toThrow('移入废纸篓失败')
    expect(loggerErrorMock).toHaveBeenCalledTimes(1)
    expect(loggerErrorMock.mock.calls[0]?.[1]).toMatchObject({ filePath: SESSION_FILE })
  })

  it('⑤ 快失败（trash CLI 与 osascript 均非超时失败）与超时同语义：保留文件 + 报错', async () => {
    execFileSyncMock.mockImplementation(() => {
      throw Object.assign(new Error('spawn /usr/bin/trash ENOENT'), { code: 127 })
    })
    await expect(trash(SESSION_FILE)).rejects.toThrow('移入废纸篓失败')
    expect(unlinkSyncMock).not.toHaveBeenCalled()
  })
})

describe('trash（非 mac 分支：保持现状直接永久删除，D4-3 回归锁）', () => {
  beforeEach(() => {
    execFileSyncMock.mockReset().mockReturnValue('')
    unlinkSyncMock.mockReset()
    platformMock.mockReset().mockReturnValue('linux')
  })

  it('linux：不走 trash 命令，直接 unlinkSync（现状语义不变）', async () => {
    await expect(trash(SESSION_FILE)).resolves.toBeUndefined()
    expect(unlinkSyncMock).toHaveBeenCalledTimes(1)
    expect(unlinkSyncMock).toHaveBeenCalledWith(SESSION_FILE)
    expect(execFileSyncMock).not.toHaveBeenCalled()
  })
})

describe('trashDirectory（mac 路径：整树走 trash 通道，与文件级同构——D5 前置契约）', () => {
  beforeEach(() => {
    execFileSyncMock.mockReset().mockReturnValue('')
    unlinkSyncMock.mockReset()
    rmSyncMock.mockReset()
    buildOutboundChildEnvMock.mockReset().mockReturnValue({ PATH: '/usr/bin:/bin' })
    loggerErrorMock.mockReset()
    platformMock.mockReset().mockReturnValue('darwin')
  })

  it('① 正常路径：trash 命令收到整树目录单一 argv 元素，env 走出站契约构建器，不触任何硬删', async () => {
    await expect(trashDirectory(SESSION_TREE)).resolves.toBeUndefined()
    expect(execFileSyncMock).toHaveBeenCalledTimes(1)
    expect(execFileSyncMock.mock.calls[0]?.[0]).toBe('trash')
    // 数组参数形态，目录路径作为单一元素（不经 shell 解释）；timeout 量级与文件级一致
    expect(execFileSyncMock.mock.calls[0]?.[1]).toEqual([SESSION_TREE])
    expect(buildOutboundChildEnvMock).toHaveBeenCalledTimes(1)
    expect(execFileSyncMock.mock.calls[0]?.[2]).toMatchObject({ timeout: 5000, env: { PATH: '/usr/bin:/bin' } })
    // 软删语义：成功路径不触 unlinkSync / rmSync
    expect(unlinkSyncMock).not.toHaveBeenCalled()
    expect(rmSyncMock).not.toHaveBeenCalled()
  })

  it('② trash CLI 失败 → 回落 osascript（目录路径经 argv 注入、不进 AppleScript 源码）', async () => {
    execFileSyncMock.mockImplementationOnce(() => {
      throw Object.assign(new Error('spawn /usr/bin/trash ENOENT'), { code: 127 })
    })
    await expect(trashDirectory(SESSION_TREE)).resolves.toBeUndefined()
    expect(execFileSyncMock).toHaveBeenCalledTimes(2)
    expect(execFileSyncMock.mock.calls[1]?.[0]).toBe('osascript')
    const [eFlag, script, ...argv] = execFileSyncMock.mock.calls[1]?.[1] as string[]
    expect(eFlag).toBe('-e')
    expect(script).toContain('on run argv')
    expect(script).not.toContain(SESSION_TREE)
    expect(argv).toEqual([SESSION_TREE])
    expect(rmSyncMock).not.toHaveBeenCalled()
  })

  it('③ 双失败 = 整树保留原地 + 结构化报错（含路径与恢复指引）+ logger 留痕（G4：目录同样永不降级硬删）', async () => {
    execFileSyncMock.mockImplementation(() => {
      throw new Error('Command timed out')
    })
    await expect(trashDirectory(SESSION_TREE)).rejects.toThrow(
      expect.objectContaining({
        message: expect.stringMatching(/移入废纸篓失败.*ext-sessions\/abc-123.*稍后重试.*访达.*废纸篓/s),
      }),
    )
    expect(execFileSyncMock).toHaveBeenCalledTimes(2)
    expect(loggerErrorMock).toHaveBeenCalledTimes(1)
    expect(loggerErrorMock.mock.calls[0]?.[1]).toMatchObject({ filePath: SESSION_TREE })
    expect(unlinkSyncMock).not.toHaveBeenCalled()
    expect(rmSyncMock).not.toHaveBeenCalled()
  })
})

describe('trashDirectory（非 mac：设计 D5 定档降级 rmSync recursive 硬删）', () => {
  beforeEach(() => {
    execFileSyncMock.mockReset().mockReturnValue('')
    rmSyncMock.mockReset()
    platformMock.mockReset().mockReturnValue('linux')
    // logger mock 实例为文件级共享，重置防上游 describe 的调用计数泄漏进本组断言
    loggerErrorMock.mockReset()
  })

  it('④ linux：不走 trash 命令，rmSync recursive 一次删除整树，不触 unlinkSync', async () => {
    await expect(trashDirectory(SESSION_TREE)).resolves.toBeUndefined()
    expect(rmSyncMock).toHaveBeenCalledTimes(1)
    expect(rmSyncMock).toHaveBeenCalledWith(SESSION_TREE, { recursive: true })
    expect(execFileSyncMock).not.toHaveBeenCalled()
    expect(unlinkSyncMock).not.toHaveBeenCalled()
  })

  it('⑤ 递归删失败（如权限）原生错误上抛不吞，与既有单文件通道失败语义一致', async () => {
    rmSyncMock.mockImplementation(() => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    })
    await expect(trashDirectory(SESSION_TREE)).rejects.toThrow('EACCES')
    expect(loggerErrorMock).not.toHaveBeenCalled()
  })
})

// ── 来自 test/cwd-observe.test.ts ────────────────────────────────────

type CapturedReply = { id: string | undefined; type: string; payload: Record<string, unknown> }
type CapturedError = { code: string; message: string; id: string | undefined; details?: Record<string, unknown> }

function buildMsg(type: string, payload: Record<string, unknown>, id = 'm1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}

const WS = {} as never

// ── 挂点段（原 cwd-observe-hook.test.ts）─────────────────────────

function makeStubFileHandler(fileServiceMethods: Record<string, ReturnType<typeof vi.fn>>, observeCwd?: ReturnType<typeof vi.fn>) {
  const replies: CapturedReply[] = []
  const errors: CapturedError[] = []
  const ctx = {
    send: vi.fn(),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id: string | undefined, details?: Record<string, unknown>) => {
      errors.push({ code, message, id, details })
    }),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
      replies.push({ id, type, payload })
    }),
    fileService: fileServiceMethods,
    observeCwd,
  }
  const handler = new FileMessageHandler(ctx as unknown as ConstructorParameters<typeof FileMessageHandler>[0])
  return { replies, errors, handler }
}

describe('cwd 观测挂点 observeCwd（realtime-file-refresh E4）', () => {
  it('file.tree / file.tree.expand / file.read（带 sessionId）service 回传 cwd → 各调一次 observeCwd(sessionId, cwd)', async () => {
    const observeCwd = vi.fn()
    const listTree = vi.fn(async (_sid: string, onCwd?: (cwd: string) => void) => { onCwd?.('/work/repo'); return [] })
    const expandDir = vi.fn(async (_sid: string, _path: string, onCwd?: (cwd: string) => void) => { onCwd?.('/work/repo'); return [] })
    const readFile = vi.fn(async (_sid: string, _path: string, _etag?: string, onCwd?: (cwd: string) => void) => {
      onCwd?.('/work/repo')
      return { content: 'x', truncated: false }
    })
    const { handler } = makeStubFileHandler({ listTree, expandDir, readFile }, observeCwd)
    await handler.handleFileMessage(buildMsg('file.tree', { sessionId: 's1' }), WS)
    await handler.handleFileMessage(buildMsg('file.tree.expand', { sessionId: 's1', path: 'src' }), WS)
    await handler.handleFileMessage(buildMsg('file.read', { sessionId: 's1', path: 'src/a.ts' }), WS)
    expect(observeCwd.mock.calls).toEqual([['s1', '/work/repo'], ['s1', '/work/repo'], ['s1', '/work/repo']])
    // service 只被调一次：handler 不再在 RPC 之前自行定位再调 observe
    expect(listTree).toHaveBeenCalledTimes(1)
    expect(expandDir).toHaveBeenCalledTimes(1)
    expect(readFile).toHaveBeenCalledTimes(1)
  })

  it('白名单 file.read（无 sessionId）与 file.search.cwd（无 session 上下文）不观测', async () => {
    const observeCwd = vi.fn()
    const { handler } = makeStubFileHandler({
      readFileFromWhitelist: vi.fn().mockResolvedValue({ content: 'x', truncated: false }),
      searchFilesInCwd: vi.fn().mockResolvedValue({ files: [], truncated: false }),
    }, observeCwd)
    await handler.handleFileMessage(buildMsg('file.read', { path: '/home/user/.agents/skills/x/SKILL.md' }), WS)
    await handler.handleFileMessage(buildMsg('file.search.cwd', { cwd: '/repo' }), WS)
    expect(observeCwd).not.toHaveBeenCalled()
  })

  it('observe 先于 service 实际 IO（service 解析 cwd 即回调，零漏事件窗）；RPC 后续失败不影响观测已建立', async () => {
    const order: string[] = []
    const observeCwd = vi.fn(() => { order.push('observe') })
    const expandDir = vi.fn(async (_sid: string, _path: string, onCwd?: (cwd: string) => void) => {
      onCwd?.('/work/repo')
      order.push('expand')
      throw new FileError('permission_denied', 'denied')
    })
    const { errors, handler } = makeStubFileHandler({ expandDir }, observeCwd)
    await handler.handleFileMessage(buildMsg('file.tree.expand', { sessionId: 's1', path: 'locked' }), WS)
    expect(order).toEqual(['observe', 'expand'])
    expect(errors).toHaveLength(1)
  })

  it('service 解析失败（session_not_found）不回调 cwd → observeCwd 不调用', async () => {
    const observeCwd = vi.fn()
    const expandDir = vi.fn(async () => { throw new FileError('session_not_found', 'gone') })
    const { errors, handler } = makeStubFileHandler({ expandDir }, observeCwd)
    await handler.handleFileMessage(buildMsg('file.tree.expand', { sessionId: 'sX', path: 'src' }), WS)
    expect(observeCwd).not.toHaveBeenCalled()
    expect(errors[0]?.code).toBe('session_not_found')
  })

  it('缺省（存量测试装配无 observeCwd）→ 不抛、行为不变', async () => {
    const { replies, handler } = makeStubFileHandler({ listTree: vi.fn().mockResolvedValue([{ path: 'a', name: 'a', type: 'file' }]) })
    await handler.handleFileMessage(buildMsg('file.tree', { sessionId: 's1' }), WS)
    expect(replies[0]?.type).toBe('file.tree:result')
  })

  it('git.status service 回传 cwd → 调 observeCwd(sessionId, cwd)', async () => {
    const observeCwd = vi.fn()
    const status = vi.fn(async (_sid: string, onCwd?: (cwd: string) => void) => {
      onCwd?.('/work/repo')
      return { sessionId: 's1', isRepo: true, files: [], stagedCount: 0, unstagedCount: 0, hasConflict: false }
    })
    const reply = vi.fn()
    const handler = new GitMessageHandler({
      send: vi.fn(),
      sendError: vi.fn(),
      reply,
      sessionService: { getSummary: vi.fn() } as unknown as ConstructorParameters<typeof GitMessageHandler>[0]['sessionService'],
      gitService: { getStatus: status } as unknown as ConstructorParameters<typeof GitMessageHandler>[0]['gitService'],
      broadcastChangeSetInvalidated: vi.fn(),
      observeCwd,
    })
    await handler.handleGitMessage(buildMsg('git.status', { sessionId: 's1' }), WS)
    expect(observeCwd).toHaveBeenCalledWith('s1', '/work/repo')
    expect(status).toHaveBeenCalledWith('s1', expect.any(Function))
    expect(reply).toHaveBeenCalledTimes(1)
  })
})

// ── 冷读态段（原 cwd-observe-cold-session.test.ts）───────────────
// 覆盖：冷读态每 RPC 恰一次 scanPiSessions + observeCwd(sid, 磁盘 cwd)；活跃态零
// scanPiSessions；会话不存在一次 scanPiSessions 判 not-found；index.ts 组合根接线。

const COLD_SID = 'cold-session-1'
const COLD_CWD = '/work/cold'
const ACTIVE_CWD = '/work/active'
const COLD_FILE = '/data/agent/sessions/cold-session-1.jsonl'

function sessionServiceMock(activeCwd: string | undefined): ISessionService {
  return { getSummary: () => (activeCwd === undefined ? undefined : { cwd: activeCwd }) } as unknown as ISessionService
}

function makeFileExecutor(): IFileExecutor {
  return {
    listDir: vi.fn().mockResolvedValue([]),
    stat: vi.fn().mockResolvedValue({ type: 'file', size: 5, mtimeMs: 1 }),
    readFile: vi.fn().mockResolvedValue(''),
    readFileBinary: vi.fn().mockResolvedValue(new Uint8Array()),
    isRegularFile: vi.fn().mockResolvedValue(true),
  }
}

function makeColdFileHandler(activeCwd: string | undefined, observeCwd: ReturnType<typeof vi.fn>) {
  const replies: Array<{ type: string; payload: Record<string, unknown> }> = []
  const errors: Array<{ code: string }> = []
  const fileService = new FileService({
    sessionService: sessionServiceMock(activeCwd),
    executor: makeFileExecutor(),
  })
  const handler = new FileMessageHandler({
    fileService,
    observeCwd,
    reply: (_ws: unknown, _id: string | undefined, type: string, payload: unknown) => {
      replies.push({ type, payload: payload as Record<string, unknown> })
    },
    sendError: (_ws: unknown, code: string) => {
      errors.push({ code })
    },
  } as unknown as ConstructorParameters<typeof FileMessageHandler>[0])
  return { handler, replies, errors }
}

function makeColdGitHandler(activeCwd: string | undefined, observeCwd: ReturnType<typeof vi.fn>) {
  const replies: Array<{ type: string; payload: Record<string, unknown> }> = []
  const errors: Array<{ code: string }> = []
  const stateGetStatus = vi.fn(async (sessionId: string, cwd: string) => ({
    sessionId,
    cwd,
    isRepo: false,
    files: [],
    stagedCount: 0,
    unstagedCount: 0,
    hasConflict: false,
  }))
  const gitService = new GitService({
    sessionService: sessionServiceMock(activeCwd),
    executor: {} as IGitExecutor,
    stateService: { getStatus: stateGetStatus } as unknown as IGitStateService,
  })
  const handler = new GitMessageHandler({
    send: vi.fn(),
    sendError: (_ws: unknown, code: string) => {
      errors.push({ code })
    },
    reply: (_ws: unknown, _id: string | undefined, type: string, payload: unknown) => {
      replies.push({ type, payload: payload as Record<string, unknown> })
    },
    sessionService: sessionServiceMock(activeCwd),
    gitService,
    broadcastChangeSetInvalidated: vi.fn(),
    observeCwd,
  } as unknown as ConstructorParameters<typeof GitMessageHandler>[0])
  return { handler, replies, errors, stateGetStatus }
}

beforeEach(() => {
  scanPiSessions.mockReset()
  scanPiSessions.mockReturnValue([{ id: COLD_SID, filePath: COLD_FILE, cwd: COLD_CWD }])
})

describe('observeCwd 冷读态单次解析（CA-4：一次 RPC 恰一次 scanPiSessions）', () => {
  it('冷读态 file.tree / file.tree.expand / file.read：每 RPC 恰一次 scanPiSessions + observeCwd(sid, 磁盘 cwd)', async () => {
    const observeCwd = vi.fn()
    const { handler, replies } = makeColdFileHandler(undefined, observeCwd)

    await handler.handleFileMessage(buildMsg('file.tree', { sessionId: COLD_SID }), WS)
    expect(scanPiSessions).toHaveBeenCalledTimes(1)
    expect(scanPiSessions).toHaveBeenCalledWith({ force: true })
    expect(observeCwd.mock.calls).toEqual([[COLD_SID, COLD_CWD]])

    await handler.handleFileMessage(buildMsg('file.tree.expand', { sessionId: COLD_SID, path: '' }), WS)
    expect(scanPiSessions).toHaveBeenCalledTimes(2)
    expect(observeCwd.mock.calls).toEqual([[COLD_SID, COLD_CWD], [COLD_SID, COLD_CWD]])

    await handler.handleFileMessage(buildMsg('file.read', { sessionId: COLD_SID, path: 'a.ts' }), WS)
    expect(scanPiSessions).toHaveBeenCalledTimes(3)
    expect(observeCwd.mock.calls).toEqual([[COLD_SID, COLD_CWD], [COLD_SID, COLD_CWD], [COLD_SID, COLD_CWD]])
    expect(replies.map((r) => r.type)).toEqual(['file.tree:result', 'file.tree.expand:result', 'file.read:result'])
  })

  it('冷读态 git.status：恰一次 scanPiSessions + observeCwd(sid, 磁盘 cwd)，stateService 拿同一 cwd', async () => {
    const observeCwd = vi.fn()
    const { handler, replies, stateGetStatus } = makeColdGitHandler(undefined, observeCwd)
    await handler.handleGitMessage(buildMsg('git.status', { sessionId: COLD_SID }), WS)
    expect(scanPiSessions).toHaveBeenCalledTimes(1)
    expect(observeCwd.mock.calls).toEqual([[COLD_SID, COLD_CWD]])
    expect(stateGetStatus).toHaveBeenCalledWith(COLD_SID, COLD_CWD)
    expect(replies[0]?.type).toBe('git.status:result')
  })

  it('活跃态（内存活跃表命中）：零 scanPiSessions，observeCwd(sid, 活跃 cwd)', async () => {
    const observeCwd = vi.fn()
    const { handler } = makeColdFileHandler(ACTIVE_CWD, observeCwd)
    await handler.handleFileMessage(buildMsg('file.tree', { sessionId: 'active-1' }), WS)
    expect(scanPiSessions).not.toHaveBeenCalled()
    expect(observeCwd.mock.calls).toEqual([['active-1', ACTIVE_CWD]])
  })

  it('会话不存在（磁盘未命中）：一次 scanPiSessions 判定 not-found，不 observe、回 session_not_found', async () => {
    scanPiSessions.mockReturnValue([])
    const observeCwd = vi.fn()
    const { handler, errors } = makeColdFileHandler(undefined, observeCwd)
    await handler.handleFileMessage(buildMsg('file.tree', { sessionId: 'ghost-session' }), WS)
    expect(scanPiSessions).toHaveBeenCalledTimes(1)
    expect(observeCwd).not.toHaveBeenCalled()
    expect(errors[0]?.code).toBe('session_not_found')
  })

  it('index.ts 组合根接线：observeCwd 直接把 service 回传的 cwd 交给 cwdWatcher.observe（不再自行定位）', () => {
    const src = readFileSync(new URL('../../../index.ts', import.meta.url), 'utf8')
    expect(src).toContain('observeCwd: (sid, cwd) => cwdWatcher.observe(sid, cwd)')
    expect(src).not.toContain('createObserveCwd')
  })
})
