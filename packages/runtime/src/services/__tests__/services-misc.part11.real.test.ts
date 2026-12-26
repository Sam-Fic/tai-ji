/**
 * services-misc 合并目标 part 11（gated 真实进程层，源：test/git-file-bundle.test.ts 的
 * git-status-parser-shared(deriveCounts, parseNumstatEntries, 原版独有边界) /
 * file-change-diff-adapter(FileChangeDiffAdapter × GitStateService) 节）。
 *
 * 机械合并产物（P5 落盘，bucket B39 part 11）；源 bundle 保持原位不删（清理由收尾任务统一做）。
 * 相对路径已按目标目录深度重算（test/ → src/services/__tests__/）。
 */
import { describe, expect, it, vi } from 'vitest'
import { deriveCounts, parseGitStatus, parseNumstatEntries } from '../../infra/git/git-status-parser.js'
import { FileChangeDiffAdapter } from '../../infra/pi/file-change-diff-adapter.js'
import { GitStateService } from '../git/git-state-service.js'
import type { GitRepoObserver } from '../git/repo-observer.js'
import type { GitCommand, GitExecutorResult, IGitExecutor } from '../ports/git-executor.js'
import type { FileChange, FileChangeStatus, GitFileStatus } from '@taiji/shared'

// ======================================================================
// ← test/file-change-diff-adapter.test.ts（helper）
// ======================================================================

/** stub 观测器：用例不触观测器链，仅满足 GitStateService 必选依赖（类型收窄）。 */
const stubObserver_m3 = {
  readObservation: () => { throw new Error('stub observer 不应被调用') },
  pruneCache: () => {},
  invalidateCwd: () => {},
} as unknown as GitRepoObserver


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

// ======================================================================
// ← test/git-status-parser-shared.test.ts（deriveCounts / parseNumstatEntries / 原版独有边界 节）
// ======================================================================

describe('git-file-bundle', () => {
describe('git-status-parser-shared', () => {
describe('deriveCounts', () => {
  it('空文件列表返回零计数', () => {
    expect(deriveCounts([])).toEqual({ stagedCount: 0, unstagedCount: 0, hasConflict: false })
  })

  it('staged 文件（X 列有变化）', () => {
    const files = parseGitStatus('## main\0A  src/new.ts\0M  src/mod.ts').files
    const counts = deriveCounts(files)
    expect(counts.stagedCount).toBe(2)
    expect(counts.unstagedCount).toBe(0)
  })

  it('unstaged 文件（Y 列有变化）', () => {
    const files = parseGitStatus('## main\0 M src/mod.ts\0 D src/del.ts').files
    const counts = deriveCounts(files)
    expect(counts.stagedCount).toBe(0)
    expect(counts.unstagedCount).toBe(2)
  })

  it('未跟踪文件（??）计入 unstaged', () => {
    const files = parseGitStatus('## main\0?? src/new.ts').files
    const counts = deriveCounts(files)
    expect(counts.stagedCount).toBe(0)
    expect(counts.unstagedCount).toBe(1)
  })

  it('混合 staged + unstaged', () => {
    const files = parseGitStatus('## main\0MM src/foo.ts').files
    const counts = deriveCounts(files)
    expect(counts.stagedCount).toBe(1)
    expect(counts.unstagedCount).toBe(1)
  })

  it('冲突文件设置 hasConflict', () => {
    const files = parseGitStatus('## main\0UU src/conflict.ts').files
    const counts = deriveCounts(files)
    expect(counts.hasConflict).toBe(true)
  })

  it('无冲突文件 hasConflict=false', () => {
    const files = parseGitStatus('## main\0M  src/foo.ts').files
    const counts = deriveCounts(files)
    expect(counts.hasConflict).toBe(false)
  })
})
describe('parseNumstatEntries', () => {
  it('空输入返回空数组', () => {
    expect(parseNumstatEntries('')).toEqual([])
  })

  it('正常解析单行', () => {
    const entries = parseNumstatEntries('10\t5\tsrc/foo.ts')
    expect(entries).toHaveLength(1)
    expect(entries[0]).toEqual({ add: 10, del: 5, path: 'src/foo.ts' })
  })

  it('二进制文件：add/del 为 undefined', () => {
    const entries = parseNumstatEntries('-\t-\timage.png')
    expect(entries).toHaveLength(1)
    expect(entries[0].add).toBeUndefined()
    expect(entries[0].del).toBeUndefined()
    expect(entries[0].path).toBe('image.png')
  })

  it('多行解析', () => {
    const output = '10\t5\tsrc/foo.ts\n0\t3\tsrc/bar.ts\n-\t-\timg.png'
    const entries = parseNumstatEntries(output)
    expect(entries).toHaveLength(3)
    expect(entries[2].path).toBe('img.png')
  })

  it('路径含 tab：join 还原', () => {
    // numstat 用 tab 分隔前两列，路径从第 3 列起 join('\t')
    const entries = parseNumstatEntries('1\t0\tpath/with\ttab.ts')
    expect(entries).toHaveLength(1)
    expect(entries[0].path).toBe('path/with\ttab.ts')
  })

  it('跳过列数不足的行', () => {
    const entries = parseNumstatEntries('10\t5\ninvalid-line')
    expect(entries).toHaveLength(0)
  })

  it('NaN 计数解析为 undefined', () => {
    const entries = parseNumstatEntries('abc\t5\tsrc/foo.ts')
    expect(entries).toHaveLength(1)
    expect(entries[0].add).toBeUndefined()
    expect(entries[0].del).toBe(5)
  })
})
// ── 原版独有边界（自 git-status-parser.test.ts 并入，2026-09 测试舰队审查去重）──

describe('parseGitStatus / deriveCounts / parseNumstatEntries — 原版独有边界', () => {
  it('path with spaces preserved (NUL safety)', () => {
    const out = '## main\0M \tmy file with spaces.ts'
    const res = parseGitStatus(out)
    expect(res.files[0]?.path).toBe('my file with spaces.ts')
  })

  it('mixed: AM counts staged only（X=A staged，Y=M unstaged——verify single staged 不双计）', () => {
    const files: GitFileStatus[] = [{ path: 'p', xyCode: 'AM', status: 'added' }]
    const c = deriveCounts(files)
    expect(c.stagedCount).toBe(1)
    expect(c.unstagedCount).toBe(1)
  })

  it('numstat 半二进制：单字段为 -（add 有效、del 二进制）→ add 保留、del undefined', () => {
    const entries = parseNumstatEntries('5\t-\tmixed.bin')
    expect(entries).toHaveLength(1)
    expect(entries[0].add).toBe(5)
    expect(entries[0].del).toBeUndefined()
  })
})
});

// ======================================================================
// ← test/file-change-diff-adapter.test.ts（FileChangeDiffAdapter × GitStateService 节）
// ======================================================================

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
});
