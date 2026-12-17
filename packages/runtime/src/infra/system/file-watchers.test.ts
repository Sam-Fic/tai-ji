/**
 * file watchers 单测（realtime-file-refresh 设计实体 E2 / E14 + P4-2）——三段同簇合并
 * （test-growth 并簇：原 cwd-watcher.test.ts + output-file-watcher.test.ts + log-sanitize.test.ts）。
 *
 * 全部 mock 型：fs.watch 经构造注入替身，事件由测试直接灌入监听器；轮次调度经注入队列
 * 手动排空（零真实 IO、零 timer）。
 *
 * - CwdWatcher 段（E2）：挂载集合 / IO 轮次合帧 / 启动期合成事件丢弃 / 排除过滤 /
 *   上限折叠 / error 收窄拆除 / worktree gitdir 观测
 * - OutputFileWatcher 段（E14）：合帧上抛 / 退订与销毁 / 不可信输出面（文件被删、
 *   非普通文件、watch error）
 * - 日志站点压平段（P4-2，prune-attacks card04）：BackgroundTaskService.outputWatch 的
 *   taskId 压平（CwdWatcher 站点已并入上段 error 用例，helper 本体单测在 packages/shared）
 *
 * 运行：cd packages/runtime && npx vitest run src/infra/system/file-watchers.test.ts
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import type { WatchEventType } from 'node:fs'
import { CwdWatcher, isExcludedCwdWatchPath, normalizeWatchRelPath, CWD_WATCH_EXCLUDED_TOP_DIRS } from './cwd-watcher.js'
import { OutputFileWatcher } from './output-file-watcher.js'
import { BUILTIN_IGNORE_DIRS } from '../../services/file-service.js'
import { BackgroundTaskService } from '../../services/background-task/background-task-service.js'
import { FILE_CHANGED_PATH_LIMIT } from '@taiji/shared'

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
