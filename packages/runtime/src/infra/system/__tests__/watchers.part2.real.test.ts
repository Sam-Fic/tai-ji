/** @real-impl src/infra/system/git-info-reader.ts, src/infra/system/git-repo-resolver.ts, src/services/git/repo-observer.ts, src/services/ports/git-info.ts, src/services/worktree/workspace-detector.ts */
/**
 * B29 落盘 part2（gated，real）：system/worktree 观测组。
 * 来源（整文件迁入；基名 describe 保留）：
 *   - src/infra/system/src-infra-system-extra1.test.ts
 *   - src/services/worktree/workspace-detector.test.ts
 */
import { execSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IGitRepoObserver, RepoObservation } from '../../../services/ports/git-info.js'
import { GitInfoReader } from '../git-info-reader.js'
import { GitRepoResolver } from '../git-repo-resolver.js'
import { __resetRepoCacheForTests, initSharedRepoObserver } from '../../../services/git/repo-observer.js'
import {
  WorkspaceDetector,
  type FsLike,
  type GitRevParser,
  detectBareWorkspaceCached,
} from '../../../services/worktree/workspace-detector.js'

// 两份来源共用同一 child_process 桩（execSync 固定返回 main\n；保留 actual 其余导出）。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, execSync: vi.fn(() => 'main\n') }
})

const execSyncMock = vi.mocked(execSync)

// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← src/infra/system/git-info-reader.test.ts
// ======================================================================

const NON_REPO: RepoObservation = { branch: undefined, isWorktree: false, isBare: false, gitDir: undefined, headPath: undefined }


function fakeObserver(obs: RepoObservation): IGitRepoObserver {
  return {
    readObservation: vi.fn(() => obs),
    pruneCache: vi.fn(),
  }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('git-info-reader', () => {
describe('GitInfoReader.readGitInfo（观测器缓存 → GitInfo 映射）', () => {
  it('repo（gitDir + branch 均在）→ 映射 {branch, isWorktree}', () => {
    const observer = fakeObserver({ branch: 'feat-x', isWorktree: true, isBare: false, gitDir: '/ws/.bare/wt', headPath: '/ws/.bare/wt/HEAD' })
    const reader = new GitInfoReader(observer)

    expect(reader.readGitInfo('/ws/feat-x')).toEqual({ branch: 'feat-x', isWorktree: true })
    expect(observer.readObservation).toHaveBeenCalledWith('/ws/feat-x')
  })

  it('非 repo（gitDir undefined）→ undefined（摘要字段留空）', () => {
    const reader = new GitInfoReader(fakeObserver(NON_REPO))
    expect(reader.readGitInfo('/not-a-repo')).toBeUndefined()
  })

  it('branch undefined（rev-parse 失败 / 未出生分支 / git 不可用）→ undefined，即使 gitDir 存在', () => {
    const observer = fakeObserver({ branch: undefined, isWorktree: false, isBare: true, gitDir: '/ws/.bare', headPath: '/ws/.bare/HEAD' })
    const reader = new GitInfoReader(observer)
    expect(reader.readGitInfo('/ws')).toBeUndefined()
  })

  it('bare workspace 根形态：branch 有效时正常映射（isWorktree=false）', () => {
    // workspace 根在更上层 repo 之内的边界：walk-up 命中 .bare，rev-parse 从 cwd 起算仍可解析
    const observer = fakeObserver({ branch: 'main', isWorktree: false, isBare: true, gitDir: '/repo/inner/.bare', headPath: '/repo/inner/.bare/HEAD' })
    const reader = new GitInfoReader(observer)
    expect(reader.readGitInfo('/repo/inner')).toEqual({ branch: 'main', isWorktree: false })
  })
})
describe('GitInfoReader.pruneStaleCache（收缩动作打观测器单点）', () => {
  it('签名保留，动作整体委托观测器 pruneCache（branch/worktree/bare 同一缓存）', () => {
    const observer = fakeObserver(NON_REPO)
    const reader = new GitInfoReader(observer)

    const cwds = new Set(['/a', '/b'])
    reader.pruneStaleCache(cwds)
    expect(observer.pruneCache).toHaveBeenCalledTimes(1)
    expect(observer.pruneCache).toHaveBeenCalledWith(cwds)
  })
})
});

// ======================================================================
// ← src/infra/system/git-repo-resolver.test.ts
// ======================================================================

/** 本文件创建的全部临时根目录（afterEach 统一自删）。 */
const tmpRoots: string[] = []


function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'git-repo-resolver-'))
  tmpRoots.push(dir)
  return dir
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('git-repo-resolver', () => {
afterEach(() => {
  execSyncMock.mockReset()
  execSyncMock.mockImplementation(() => 'main\n')
  for (const dir of tmpRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})
describe('GitRepoResolver.resolve walk-up', () => {
  it('cwd 根有 .git 目录 → 普通 repo 锚点（gitDir/headPath 落定，isWorktree/isBare=false）', () => {
    const root = makeTmp()
    mkdirSync(join(root, '.git'))
    mkdirSync(join(root, 'src'))

    const obs = new GitRepoResolver().resolve(join(root, 'src'))
    expect(obs).toEqual({
      branch: 'main',
      isWorktree: false,
      isBare: false,
      gitDir: join(root, '.git'),
      headPath: join(root, '.git', 'HEAD'),
    })
  })

  it('worktree：.git 文件且 gitdir: 指针（绝对路径）→ isWorktree=true，gitDir 取指针指向', () => {
    const root = makeTmp()
    const worktreeGitDir = makeTmp()
    writeFileSync(join(root, '.git'), `gitdir: ${worktreeGitDir}/admin\n`)

    const obs = new GitRepoResolver().resolve(root)
    expect(obs.isWorktree).toBe(true)
    expect(obs.gitDir).toBe(join(worktreeGitDir, 'admin'))
    expect(obs.headPath).toBe(join(worktreeGitDir, 'admin', 'HEAD'))
    expect(obs.isBare).toBe(false)
  })

  it('worktree：gitdir: 相对指针 → 相对 .git 文件所在目录 resolve 成绝对路径', () => {
    const root = makeTmp()
    mkdirSync(join(root, 'feat-x'))
    writeFileSync(join(root, 'feat-x', '.git'), 'gitdir: ../.bare/worktrees/feat-x\n')

    const obs = new GitRepoResolver().resolve(join(root, 'feat-x'))
    expect(obs.isWorktree).toBe(true)
    expect(obs.gitDir).toBe(join(root, '.bare', 'worktrees', 'feat-x'))
    expect(obs.headPath).toBe(join(root, '.bare', 'worktrees', 'feat-x', 'HEAD'))
  })

  it('.git 文件但无 gitdir: 前缀 → isWorktree=false 降级，headPath 无法定位为 undefined', () => {
    const root = makeTmp()
    writeFileSync(join(root, '.git'), 'not a gitdir pointer\n')

    const obs = new GitRepoResolver().resolve(root)
    expect(obs.isWorktree).toBe(false)
    expect(obs.gitDir).toBe(join(root, '.git'))
    expect(obs.headPath).toBeUndefined()
  })

  it('.git 文件 gitdir: 前缀但指针为空 → isWorktree=false 降级（与旧读失败分支一致）', () => {
    const root = makeTmp()
    writeFileSync(join(root, '.git'), 'gitdir:   \n')

    const obs = new GitRepoResolver().resolve(root)
    expect(obs.isWorktree).toBe(false)
    expect(obs.headPath).toBeUndefined()
  })

  it('bare workspace 根：.bare 目录 → isBare=true，gitDir/headPath 由 .bare 承接', () => {
    const root = makeTmp()
    mkdirSync(join(root, '.bare'))

    const obs = new GitRepoResolver().resolve(root)
    expect(obs.isBare).toBe(true)
    expect(obs.isWorktree).toBe(false)
    expect(obs.gitDir).toBe(join(root, '.bare'))
    expect(obs.headPath).toBe(join(root, '.bare', 'HEAD'))
  })

  it('.bare workspace 下的 worktree 子目录 → isBare 与 isWorktree 同时成立（旧两套缓存的历史组合语义）', () => {
    const root = makeTmp()
    mkdirSync(join(root, '.bare'))
    mkdirSync(join(root, 'feat-x'))
    writeFileSync(join(root, 'feat-x', '.git'), `gitdir: ${join(root, '.bare', 'worktrees', 'feat-x')}\n`)

    const obs = new GitRepoResolver().resolve(join(root, 'feat-x'))
    expect(obs.isBare).toBe(true)
    expect(obs.isWorktree).toBe(true)
    expect(obs.gitDir).toBe(join(root, '.bare', 'worktrees', 'feat-x'))
    expect(obs.headPath).toBe(join(root, '.bare', 'worktrees', 'feat-x', 'HEAD'))
  })

  it('同级同时存在 .git 目录与 .bare 目录 → .git 锚点承接 gitDir/headPath，isBare 仍为 true', () => {
    const root = makeTmp()
    mkdirSync(join(root, '.git'))
    mkdirSync(join(root, '.bare'))

    const obs = new GitRepoResolver().resolve(root)
    expect(obs.isBare).toBe(true)
    expect(obs.gitDir).toBe(join(root, '.git'))
    expect(obs.headPath).toBe(join(root, '.git', 'HEAD'))
  })

  it('非 repo：全字段降级；branch 解析仍执行（rev-parse 从 cwd 起算，与旧实现等价）', () => {
    const root = makeTmp()
    const obs = new GitRepoResolver().resolve(root)
    expect(obs).toEqual({ branch: 'main', isWorktree: false, isBare: false, gitDir: undefined, headPath: undefined })
    expect(execSyncMock).toHaveBeenCalledTimes(1)
  })
})
describe('GitRepoResolver.resolve branch 解析', () => {
  it('execSync 形状：git rev-parse --abbrev-ref HEAD，无墙钟（本地命令同步等待），从 cwd 起算', () => {
    const root = makeTmp()
    mkdirSync(join(root, '.git'))
    new GitRepoResolver().resolve(root)

    expect(execSyncMock).toHaveBeenCalledTimes(1)
    const [command, opts] = execSyncMock.mock.calls[0] as unknown as [string, { cwd: string; env: Record<string, string> }]
    expect(command).toBe('git rev-parse --abbrev-ref HEAD')
    expect(opts.cwd).toBe(root)
    expect(opts.env).toBeDefined()
  })

  it('非 0 退出（execSync 抛出，如未出生分支 / 非 repo）→ branch=undefined，其余字段不受影响', () => {
    const root = makeTmp()
    mkdirSync(join(root, '.git'))
    execSyncMock.mockImplementation(() => {
      throw new Error('exit 128')
    })

    const obs = new GitRepoResolver().resolve(root)
    expect(obs.branch).toBeUndefined()
    expect(obs.gitDir).toBe(join(root, '.git'))
  })

  it('空输出（trim 后空串）→ branch=undefined', () => {
    const root = makeTmp()
    execSyncMock.mockImplementation(() => '\n')
    expect(new GitRepoResolver().resolve(root).branch).toBeUndefined()
  })

  it('detached HEAD → branch 为 rev-parse 原生输出 HEAD（现状语义）', () => {
    const root = makeTmp()
    execSyncMock.mockImplementation(() => 'HEAD\n')
    expect(new GitRepoResolver().resolve(root).branch).toBe('HEAD')
  })
})
});

const execSyncMockWd = vi.mocked(execSync)

// ── helpers ──────────────────────────────────────────────────

/** 创建 mock FsLike，statSync 按 dirSet 判定 isDirectory。 */
function mockFs(dirSet: Set<string>): FsLike {
  return {
    statSync: (p: string) => {
      if (dirSet.has(p)) return { isDirectory: () => true }
      const e = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException
      e.code = 'ENOENT'
      throw e
    },
  }
}

/** 创建 mock GitRevParser。 */
function mockGit(overrides?: {
  repoRoot?: string | null
  defaultBranch?: string | null
}): GitRevParser {
  return {
    getRepoRoot: vi.fn().mockResolvedValue(overrides?.repoRoot ?? null),
    getDefaultBranch: vi.fn().mockResolvedValue(overrides?.defaultBranch ?? null),
  }
}

// ── detect 三态测试 ─────────────────────────────────────────

describe('WorkspaceDetector.detect()', () => {
  it('bare-workspace：cwd 本身就是 workspace 根（.bare 在其下）', async () => {
    const fs = mockFs(new Set(['/project/.bare']))
    const git = mockGit({ defaultBranch: 'main' })
    const detector = new WorkspaceDetector(fs, git)

    const result = await detector.detect('/project')
    expect(result.mode).toBe('bare-workspace')
    expect(result.wsRoot).toBe('/project')
    expect(result.barePath).toBe('/project/.bare')
    expect(result.repoRoot).toBe('/project')
    expect(result.defaultBranch).toBe('main')
    expect(result.isBareMode).toBe(true)
  })

  it('bare-workspace：cwd 是 workspace 的深层子目录', async () => {
    const fs = mockFs(new Set(['/project/.bare']))
    const git = mockGit({ defaultBranch: 'main' })
    const detector = new WorkspaceDetector(fs, git)

    const result = await detector.detect('/project/packages/runtime/src')
    expect(result.mode).toBe('bare-workspace')
    expect(result.wsRoot).toBe('/project')
    expect(result.barePath).toBe('/project/.bare')
    expect(result.isBareMode).toBe(true)
  })

  it('bare-workspace：defaultBranch 获取失败时返回空串', async () => {
    const fs = mockFs(new Set(['/project/.bare']))
    const git = mockGit({ defaultBranch: null })
    const detector = new WorkspaceDetector(fs, git)

    const result = await detector.detect('/project')
    expect(result.mode).toBe('bare-workspace')
    expect(result.defaultBranch).toBe('')
  })

  it('plain-repo：无 .bare，git rev-parse --show-toplevel 成功', async () => {
    const fs = mockFs(new Set())
    const git = mockGit({ repoRoot: '/home/user/my-repo', defaultBranch: 'main' })
    const detector = new WorkspaceDetector(fs, git)

    const result = await detector.detect('/home/user/my-repo/src')
    expect(result.mode).toBe('plain-repo')
    expect(result.wsRoot).toBe('')
    expect(result.barePath).toBe('')
    expect(result.repoRoot).toBe('/home/user/my-repo')
    expect(result.defaultBranch).toBe('main')
    expect(result.isBareMode).toBe(false)
  })

  it('not-repo：无 .bare，git rev-parse 也失败', async () => {
    const fs = mockFs(new Set())
    const git = mockGit({ repoRoot: null })
    const detector = new WorkspaceDetector(fs, git)

    const result = await detector.detect('/tmp/random')
    expect(result.mode).toBe('not-repo')
    expect(result.wsRoot).toBe('')
    expect(result.barePath).toBe('')
    expect(result.repoRoot).toBe('')
    expect(result.defaultBranch).toBe('')
    expect(result.isBareMode).toBe(false)
  })

  it('not-repo：无 .bare，无 git 适配器', async () => {
    const fs = mockFs(new Set())
    const detector = new WorkspaceDetector(fs, undefined)

    const result = await detector.detect('/tmp/random')
    expect(result.mode).toBe('not-repo')
    expect(result.isBareMode).toBe(false)
  })

  it('statSync 权限错误（非 ENOENT）时不抛，继续向上', async () => {
    const fs: FsLike = {
      statSync: (p: string) => {
        if (p === '/project/.bare') {
          const e = new Error('EACCES') as NodeJS.ErrnoException
          e.code = 'EACCES'
          throw e
        }
        if (p === '/project/packages/.bare') {
          return { isDirectory: () => true }
        }
        const e = new Error('ENOENT') as NodeJS.ErrnoException
        e.code = 'ENOENT'
        throw e
      },
    }
    const git = mockGit({ defaultBranch: 'main' })
    const detector = new WorkspaceDetector(fs, git)

    const result = await detector.detect('/project/packages/runtime')
    // /project/.bare EACCES → 跳过，继续向上找 → /project/packages/.bare 命中
    expect(result.mode).toBe('bare-workspace')
    expect(result.wsRoot).toBe('/project/packages')
  })
})

// ── detectSync 同步版测试 ──────────────────────────────────

describe('WorkspaceDetector.detectSync()', () => {
  it('bare-workspace：命中 .bare', () => {
    const fs = mockFs(new Set(['/project/.bare']))
    const detector = new WorkspaceDetector(fs)

    const result = detector.detectSync('/project')
    expect(result.mode).toBe('bare-workspace')
    expect(result.isBareMode).toBe(true)
    expect(result.wsRoot).toBe('/project')
  })

  it('plain-repo：无 .bare（不走 git 回退，返回 plain-repo 与 detect 一致）', () => {
    const fs = mockFs(new Set())
    const detector = new WorkspaceDetector(fs)

    const result = detector.detectSync('/tmp/random')
    expect(result.mode).toBe('plain-repo')
    expect(result.isBareMode).toBe(false)
  })

  it('defaultBranch 始终为空串（同步版不走 git）', () => {
    const fs = mockFs(new Set(['/project/.bare']))
    const detector = new WorkspaceDetector(fs)

    const result = detector.detectSync('/project')
    expect(result.defaultBranch).toBe('')
  })
})

// ── detectLegacy 向后兼容测试 ──────────────────────────────

describe('WorkspaceDetector.detectLegacy()', () => {
  it('bare-workspace 时 isBareMode=true', async () => {
    const fs = mockFs(new Set(['/project/.bare']))
    const detector = new WorkspaceDetector(fs)

    const result = await detector.detectLegacy('/project')
    expect(result.isBareMode).toBe(true)
    expect(result.wsRoot).toBe('/project')
    expect(result.barePath).toBe('/project/.bare')
  })

  it('not-repo 时 isBareMode=false', async () => {
    const fs = mockFs(new Set())
    const detector = new WorkspaceDetector(fs)

    const result = await detector.detectLegacy('/tmp')
    expect(result.isBareMode).toBe(false)
    expect(result.wsRoot).toBe('')
    expect(result.barePath).toBe('')
  })
})

// ── detectBareWorkspaceCached 门面测试（批 4 U10：观测器单例 + 真实 walk-up）──────

describe('detectBareWorkspaceCached()', () => {
  /** 本 describe 创建的临时根目录（afterEach 自删）。 */
  const tmpRoots: string[] = []

  function makeTmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'ws-detector-'))
    tmpRoots.push(dir)
    return dir
  }

  beforeEach(() => {
    // 组合根装配语义的单测等价：门面读共享单例前必须先装配（resolver 走真实实现，
    // fs fixture 临时目录 + execSync 已 vi.mock，解析行为确定性可钉）
    initSharedRepoObserver(new GitRepoResolver())
    __resetRepoCacheForTests()
  })

  afterEach(() => {
    execSyncMockWd.mockReset()
    execSyncMockWd.mockImplementation(() => 'main\n')
    for (const dir of tmpRoots.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('bare workspace（.bare 目录）返回 true', () => {
    const root = makeTmp()
    mkdirSync(join(root, '.bare'))
    expect(detectBareWorkspaceCached(root)).toBe(true)
  })

  it('非 bare（无 .bare）返回 false', () => {
    const root = makeTmp()
    expect(detectBareWorkspaceCached(root)).toBe(false)
  })

  it('缓存命中：TTL 内第二次调用零新解析（观测器单例共享，resolve 计数 = 1）', () => {
    const root = makeTmp()
    const spy = vi.spyOn(GitRepoResolver.prototype, 'resolve')
    try {
      expect(detectBareWorkspaceCached(root)).toBe(false)
      expect(detectBareWorkspaceCached(root)).toBe(false)
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      spy.mockRestore()
    }
  })

  // ── perf 微项 10：LRU 淘汰 O(1)（容量 500 单例，观察 resolve 调用计数）──────

  it('容量满时 O(1) 驱逐最老条目（first-key 淘汰）', () => {
    const spy = vi.spyOn(GitRepoResolver.prototype, 'resolve')
    try {
      detectBareWorkspaceCached('/lru-wt-0')
      // 填满缓存（观测器单例 OBSERVE_MAX_SIZE=500）：第 501 个 key 插入时驱逐最老的 /lru-wt-0
      for (let i = 1; i <= 500; i++) detectBareWorkspaceCached(`/lru-wt-${i}`)
      expect(spy).toHaveBeenCalledTimes(501)

      // 被驱逐的最老条目：重新读取 → 缓存 miss → 重新解析
      detectBareWorkspaceCached('/lru-wt-0')
      expect(spy).toHaveBeenCalledTimes(502)
      // 未驱逐条目 TTL 内命中：零新解析
      detectBareWorkspaceCached('/lru-wt-250')
      expect(spy).toHaveBeenCalledTimes(502)
    } finally {
      spy.mockRestore()
    }
  })

  it('过期重写把条目移到 Map 尾部：容量淘汰按最后写入时间（与原 ts 扫描语义等价）', () => {
    vi.useFakeTimers()
    const spy = vi.spyOn(GitRepoResolver.prototype, 'resolve')
    try {
      detectBareWorkspaceCached('/lru-a') // t0 写入
      detectBareWorkspaceCached('/lru-b') // t0 写入
      vi.advanceTimersByTime(5 * 60 * 1000 + 1) // TTL（5min）过期
      detectBareWorkspaceCached('/lru-a') // 过期重算 → delete+set 移尾（最后写入时间更新）
      // 填满剩余容量（当前 2 条 → 再插 498 到 500）
      for (let i = 0; i < 498; i++) detectBareWorkspaceCached(`/lru-fill-${i}`)
      expect(spy).toHaveBeenCalledTimes(501) // 2 + 1（a 重算）+ 498

      // 新 key 触发淘汰：first key 是 /lru-b（最后写入时间最旧——虽比 /lru-a 后插入，
      // 但 /lru-a 过期重写过更"新"），与原 O(n) 扫描 ts 最小的语义精确等价
      detectBareWorkspaceCached('/lru-new')
      expect(spy).toHaveBeenCalledTimes(502)

      // /lru-a 未被驱逐（重写过，较新）：TTL 内命中（此断言须在 /lru-b 重读之前——
      // b 重读会让缓存回到满容量，届时 first key（a）才会被挤出）
      detectBareWorkspaceCached('/lru-a')
      expect(spy).toHaveBeenCalledTimes(502)
      // /lru-b 被驱逐：重新读取重算
      detectBareWorkspaceCached('/lru-b')
      expect(spy).toHaveBeenCalledTimes(503)
    } finally {
      spy.mockRestore()
      vi.useRealTimers()
    }
  })
})

// ── GitRevParser 调用验证 ──────────────────────────────────

describe('WorkspaceDetector git 适配器调用', () => {
  it('bare-workspace 命中时调用 getDefaultBranch', async () => {
    const fs = mockFs(new Set(['/project/.bare']))
    const git = mockGit({ defaultBranch: 'develop' })
    const detector = new WorkspaceDetector(fs, git)

    await detector.detect('/project')
    expect(git.getDefaultBranch).toHaveBeenCalledWith('/project')
    expect(git.getRepoRoot).not.toHaveBeenCalled()
  })

  it('bare-workspace 未命中时调用 getRepoRoot', async () => {
    const fs = mockFs(new Set())
    const git = mockGit({ repoRoot: '/repo', defaultBranch: 'main' })
    const detector = new WorkspaceDetector(fs, git)

    await detector.detect('/repo/src')
    expect(git.getRepoRoot).toHaveBeenCalledWith('/repo/src')
    expect(git.getDefaultBranch).toHaveBeenCalledWith('/repo')
  })

  it('git 适配器为 undefined 时不调用 git', async () => {
    const fs = mockFs(new Set())
    const detector = new WorkspaceDetector(fs, undefined)

    const result = await detector.detect('/tmp')
    expect(result.mode).toBe('not-repo')
  })
})
