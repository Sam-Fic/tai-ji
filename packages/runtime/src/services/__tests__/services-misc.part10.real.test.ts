/**
 * services-misc 合并目标 part 10（gated 真实进程层，源：test/git-file-bundle.test.ts 的
 * git-service-status-cache / git-status-parser-shared(xyToGitStatus, parseGitStatus) 节）。
 *
 * 机械合并产物（P5 落盘，bucket B39 part 10）；源 bundle 保持原位不删（清理由收尾任务统一做）。
 * 相对路径已按目标目录深度重算（test/ → src/services/__tests__/）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { xyToGitStatus, parseGitStatus } from '../../infra/git/git-status-parser.js'
import { GitService, type GitServiceOptions } from '../git-service.js'
import { GitStateService } from '../git/git-state-service.js'
import type { GitRepoObserver } from '../git/repo-observer.js'
import type { GitExecutorResult, IGitExecutor } from '../ports/git-executor.js'

// ======================================================================
// ← test/git-service-status-cache.test.ts（git-service-status-cache 节）
// ======================================================================

/** stub 观测器：用例不触观测器链，仅满足 GitStateService 必选依赖（类型收窄）。 */
const stubObserver_m2 = {
  readObservation: () => { throw new Error('stub observer 不应被调用') },
  pruneCache: () => {},
  invalidateCwd: () => {},
} as unknown as GitRepoObserver


const executor_m2 = { exec: vi.fn() }


const sessionService_m2 = { getSummary: vi.fn() }


function res_m2(over: Partial<GitExecutorResult> = {}): GitExecutorResult {
  return { stdout: '', stderr: '', exitCode: 0, ...over }
}


/** 标准仓库 mock：status / numstat / branch 三命令各返回一次（GitStateService 内部并发消费）。
 * 只覆盖 implementation 不清调用记录（计数是断言基数；用例间清理由 beforeEach clearAllMocks 负责）。 */
function stubRepo(branchList = 'main\n') {
  executor_m2.exec.mockImplementation(async (_cwd: string, command: string) => {
    if (command === 'status') return res_m2({ stdout: `## main\u0000 M a.ts\u0000` })
    if (command === 'diff') return res_m2({ stdout: '1\t2\ta.ts\n' })
    return res_m2({ stdout: branchList })
  })
}


function svc_m2(): GitService {
  return new GitService({
    sessionService: sessionService_m2 as unknown as GitServiceOptions['sessionService'],
    executor: executor_m2 as unknown as IGitExecutor,
    stateService: new GitStateService({ executor: executor_m2 as unknown as IGitExecutor, repoObserver: stubObserver_m2 }),
  })
}

describe('git-file-bundle', () => {
describe('git-service-status-cache', () => {
beforeEach(() => {
  vi.clearAllMocks()
  sessionService_m2.getSummary.mockReturnValue({ cwd: '/repo' })
})
describe('GitService.getStatus 收编（perf W17）', () => {
  it('TTL 命中：同 sid 连续两次 getStatus，第二次零 exec（首次聚合 status+diff+branch 共 3 次）', async () => {
    stubRepo()
    const service = svc_m2()
    const first = await service.getStatus('s1')
    expect(first.isRepo).toBe(true)
    expect(executor_m2.exec).toHaveBeenCalledTimes(3)

    const second = await service.getStatus('s1')
    expect(second).toEqual(first)
    // 缓存命中：exec 计数不增
    expect(executor_m2.exec).toHaveBeenCalledTimes(3)
  })

  it('invalidateStatusCache({sessionId}) 后重新执行：下次 getStatus 拿到新状态（不返回陈旧）', async () => {
    stubRepo('main\n')
    const service = svc_m2()
    await service.getStatus('s1')
    expect(executor_m2.exec).toHaveBeenCalledTimes(3)

    // 写操作成功后 handler 调失效；模拟工作区变化：分支列表多出 feat-x
    stubRepo('feat-x\nmain\n')
    service.invalidateStatusCache({ sessionId: 's1' })
    const fresh = await service.getStatus('s1')
    expect(executor_m2.exec).toHaveBeenCalledTimes(6) // 重新聚合一组
    expect(fresh.branches).toEqual(['feat-x', 'main']) // 新状态，非缓存陈旧值
  })

  it('invalidateStatusCache({cwd}) 按 cwd 失效：同 cwd 的另一 session 缓存也被清（session-less 写操作场景）', async () => {
    stubRepo()
    const service = svc_m2()
    await service.getStatus('sid-a')
    await service.getStatus('sid-b')
    expect(executor_m2.exec).toHaveBeenCalledTimes(6)

    // checkoutCwd（无 session）按 cwd 失效：两个 session 的缓存都要重新取
    stubRepo('main\n')
    service.invalidateStatusCache({ cwd: '/repo' })
    await service.getStatus('sid-a')
    await service.getStatus('sid-b')
    expect(executor_m2.exec).toHaveBeenCalledTimes(12)
  })

  it('非 git 仓库 → isRepo=false 降级（收编后降级语义不变，reply 形状不变）', async () => {
    executor_m2.exec.mockImplementation(async () =>
      res_m2({ stdout: '', stderr: 'fatal: not a git repository', exitCode: 128 }),
    )
    const result = await svc_m2().getStatus('s1')
    expect(result).toMatchObject({
      sessionId: 's1',
      isRepo: false,
      stagedCount: 0,
      unstagedCount: 0,
      stats: { add: 0, del: 0 },
      hasConflict: false,
      files: [],
    })
  })

  it('session 不存在（无 cwd）→ GitError(session_not_found)，不触达 executor', async () => {
    stubRepo()
    sessionService_m2.getSummary.mockReturnValue(undefined)
    await expect(svc_m2().getStatus('nope')).rejects.toMatchObject({
      code: 'session_not_found',
    })
    expect(executor_m2.exec).not.toHaveBeenCalled()
  })
})
});

// ======================================================================
// ← test/git-status-parser-shared.test.ts（xyToGitStatus / parseGitStatus 节）
// ======================================================================

describe('git-status-parser-shared', () => {
describe('xyToGitStatus', () => {
  it('?? → untracked', () => {
    expect(xyToGitStatus('??')).toBe('untracked')
  })

  it('A  → added', () => {
    expect(xyToGitStatus('A ')).toBe('added')
  })

  it('D  → deleted', () => {
    expect(xyToGitStatus('D ')).toBe('deleted')
    expect(xyToGitStatus(' D')).toBe('deleted')
  })

  it('R  → renamed', () => {
    expect(xyToGitStatus('R ')).toBe('renamed')
  })

  it('C  → renamed', () => {
    expect(xyToGitStatus('C ')).toBe('renamed')
  })

  it('M  → modified', () => {
    expect(xyToGitStatus('M ')).toBe('modified')
    expect(xyToGitStatus(' M')).toBe('modified')
    expect(xyToGitStatus('MM')).toBe('modified')
  })

  it('T  → modified (type change)', () => {
    expect(xyToGitStatus('T ')).toBe('modified')
    expect(xyToGitStatus(' T')).toBe('modified')
  })

  it('U  → unmerged (conflict)', () => {
    expect(xyToGitStatus('U ')).toBe('unmerged')
    expect(xyToGitStatus(' U')).toBe('unmerged')
    expect(xyToGitStatus('UU')).toBe('unmerged')
  })

  it('DD / AA / DU / UD → unmerged（both deleted/added + 单侧删除）', () => {
    expect(xyToGitStatus('DD')).toBe('unmerged')
    expect(xyToGitStatus('AA')).toBe('unmerged')
    expect(xyToGitStatus('DU')).toBe('unmerged')
    expect(xyToGitStatus('UD')).toBe('unmerged')
  })
})
describe('parseGitStatus', () => {
  it('空输入返回空结果', () => {
    expect(parseGitStatus('')).toEqual({ files: [] })
  })

  it('解析 branch 头 + 单个文件', () => {
    // `## main` + `M  src/foo.ts` NUL 分隔
    const output = '## main\0M  src/foo.ts'
    const result = parseGitStatus(output)
    expect(result.branch).toBe('main')
    expect(result.files).toHaveLength(1)
    expect(result.files[0].path).toBe('src/foo.ts')
    expect(result.files[0].status).toBe('modified')
  })

  it('detached HEAD 返回 branch=undefined', () => {
    const output = '## HEAD (no branch)\0M  src/foo.ts'
    const result = parseGitStatus(output)
    expect(result.branch).toBeUndefined()
  })

  it('No commits yet 返回 branch=undefined', () => {
    const output = '## No commits yet on main\0?? new-file.txt'
    const result = parseGitStatus(output)
    expect(result.branch).toBeUndefined()
  })

  it('解析 upstream tracking', () => {
    const output = '## main...origin/main [ahead 2]\0M  src/foo.ts'
    const result = parseGitStatus(output)
    expect(result.branch).toBe('main')
  })

  it('重命名文件：XY=R，跳过源路径记录', () => {
    // R  old.ts\0new.ts（dst 在第一条，src 在第二条 NUL 记录）
    const output = '## main\0R  new.ts\0old.ts'
    const result = parseGitStatus(output)
    expect(result.files).toHaveLength(1)
    expect(result.files[0].path).toBe('new.ts')
    expect(result.files[0].status).toBe('renamed')
  })

  it('拷贝文件：XY=C，跳过源路径记录', () => {
    const output = '## main\0C  copy.ts\0original.ts'
    const result = parseGitStatus(output)
    expect(result.files).toHaveLength(1)
    expect(result.files[0].path).toBe('copy.ts')
    expect(result.files[0].status).toBe('renamed')
  })

  it('冲突文件：UU → unmerged', () => {
    const output = '## main\0UU src/conflict.ts'
    const result = parseGitStatus(output)
    expect(result.files).toHaveLength(1)
    expect(result.files[0].status).toBe('unmerged')
  })

  it('T 类型变更 → modified', () => {
    const output = '## main\0T  src/link.ts'
    const result = parseGitStatus(output)
    expect(result.files).toHaveLength(1)
    expect(result.files[0].status).toBe('modified')
  })

  it('多个文件混合状态', () => {
    const output = [
      '## main',
      'M  src/modified.ts',
      'A  src/added.ts',
      'D  src/deleted.ts',
      '?? src/untracked.ts',
    ].join('\0')
    const result = parseGitStatus(output)
    expect(result.files).toHaveLength(4)
    expect(result.files[0].status).toBe('modified')
    expect(result.files[1].status).toBe('added')
    expect(result.files[2].status).toBe('deleted')
    expect(result.files[3].status).toBe('untracked')
  })

  it('跳过空记录（连续 NUL）', () => {
    const output = '## main\0\0\0M  src/foo.ts'
    const result = parseGitStatus(output)
    expect(result.files).toHaveLength(1)
  })
})
});
});
