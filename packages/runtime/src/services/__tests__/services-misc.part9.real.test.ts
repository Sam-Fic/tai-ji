import { beforeEach, describe, expect, it, vi } from 'vitest'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { getDataDir } from '@taiji/shared/paths'
import { getDiscoveryPath } from '../../infra/pi/discovery-store.js'
import { getSettingsPath } from '../../infra/pi/pi-paths.js'
import { getActiveSettingsPath } from '../../infra/pi/pi-settings-store.js'
import { GitError, GitService, type GitServiceOptions } from '../git-service.js'
import { GitStateService } from '../git/git-state-service.js'
import { GitExecutorError, type GitExecutorResult, type IGitExecutor } from '../ports/git-executor.js'

const REAL_DATA_DIR = join(homedir(), '.taiji')

/** stub 观测器：用例不触观测器链，仅满足 GitStateService 必选依赖（类型收窄）。 */
const stubObserver = {
  readObservation: () => { throw new Error('stub observer 不应被调用') },
  pruneCache: () => {},
  invalidateCwd: () => {},
} as unknown as import('../git/repo-observer.js').GitRepoObserver


const executor = { exec: vi.fn() }


const sessionService = { getSummary: vi.fn() }


function svc(): GitService {
  return new GitService({
    sessionService: sessionService as unknown as GitServiceOptions['sessionService'],
    executor: executor as unknown as IGitExecutor,
    // getFileDiff 不经状态服务；注入真 GitStateService（共享 executor）满足必选依赖
    stateService: new GitStateService({ executor: executor as unknown as IGitExecutor, repoObserver: stubObserver }),
  })
}


function res(over: Partial<GitExecutorResult> = {}): GitExecutorResult {
  return { stdout: '', stderr: '', exitCode: 0, ...over }
}

describe('workspace-network-bundle > no-user-data-pollution', () => {
describe('[HISTORICAL] 用户数据污染防护 (2026-07-26 事故)', () => {
  it('process.env.TAIJI_AGENT_DATA_DIR 已被 globalSetup 重定向到 tmp', () => {
    const env = process.env.TAIJI_AGENT_DATA_DIR
    expect(env, 'TAIJI_AGENT_DATA_DIR 应被 globalSetup 设置').toBeTruthy()
    expect(env, 'TAIJI_AGENT_DATA_DIR 不能指向真实数据目录 ~/.taiji').not.toBe(REAL_DATA_DIR)
    expect(env?.endsWith('.taiji'), 'TAIJI_AGENT_DATA_DIR 不能是默认值 ~/.taiji').toBe(false)
  })

  it('getDataDir() 不返回真实数据目录', () => {
    expect(getDataDir()).not.toBe(REAL_DATA_DIR)
  })

  it('discovery-store eager 初始化路径不指向真实用户数据目录', () => {
    const p = getDiscoveryPath()
    expect(p, `discovery path 不能是 ~/.taiji 下: ${p}`).not.toContain(REAL_DATA_DIR)
    // 真实路径形如 <dataDir>/agent/discovery.json，断言不落到这里
    expect(p.endsWith('/.taiji/agent/discovery.json')).toBe(false)
  })

  it('settings-store eager 初始化路径不指向真实用户数据目录', () => {
    // pi-settings-store 的 settingsStore 在模块加载时初始化，getActiveSettingsPath 反映实际绑定路径
    // 注意：若其他测试调过 setSettingsPath 指向 tmp，此处返回的是该 tmp；但全局默认（未调过）应是 globalSetup 路径
    const p = getSettingsPath()
    expect(p, `settings path 不能是 ~/.taiji 下: ${p}`).not.toContain(REAL_DATA_DIR)
    expect(p.endsWith('/.taiji/agent/settings.json')).toBe(false)
  })

  it('getActiveSettingsPath 不指向真实用户数据目录', () => {
    const p = getActiveSettingsPath()
    // 此测试可能晚于其他测试执行，路径可能是某 tmp，但绝不能是真实路径
    expect(p.endsWith('/.taiji/agent/settings.json')).toBe(false)
  })
})
})

describe('git-file-bundle', () => {
describe('git-service-diff', () => {
beforeEach(() => {
  vi.clearAllMocks()
  sessionService.getSummary.mockReturnValue({ cwd: '/repo' })
})
describe('GitService.getFileDiff (#5 git.diff 全链路)', () => {
  it('T6.1 M 文件 → 返回 diff patch', async () => {
    const patch = 'diff --git a/src/index.ts b/src/index.ts\n+new line'
    executor.exec.mockResolvedValueOnce(res({ stdout: patch }))
    const result = await svc().getFileDiff('s1', 'src/index.ts')
    expect(result.patch).toBe(patch)
    expect(result.binary).toBe(false)
  })

  it('T6.8 经 executor.exec 数组形式（防注入，NFR-AC-S3）', async () => {
    executor.exec.mockResolvedValueOnce(res())
    await svc().getFileDiff('s1', 'src/x.ts')
    // 验证调用经 port + 数组 args（非字符串拼接）
    expect(executor.exec).toHaveBeenCalledWith('/repo', 'diff', ['--', 'src/x.ts'])
  })

  it('T6.9 越界 path → GitError(path_not_allowed)', async () => {
    // /etc/passwd 不在 /repo 之下（isUnderOrEqual false）
    await expect(svc().getFileDiff('s1', '../../etc/passwd')).rejects.toMatchObject({
      code: 'path_not_allowed',
    })
    expect(executor.exec).not.toHaveBeenCalled() // 越界守门在 exec 前
  })

  it('T6.14 cwd 非 repo → exitCode 非 0 + 空 stdout → 空 patch（不抛）', async () => {
    executor.exec.mockResolvedValueOnce(res({ exitCode: 128, stdout: '', stderr: 'not a git repository' }))
    const result = await svc().getFileDiff('s1', 'src/x.ts')
    expect(result.patch).toBe('')
    expect(result.binary).toBe(false)
  })

  it('AC-5.5 二进制文件 → stdout 含 "Binary files differ" → binary=true', async () => {
    executor.exec.mockResolvedValueOnce(res({ stdout: 'Binary files a/x.png and b/x.png differ' }))
    const result = await svc().getFileDiff('s1', 'x.png')
    expect(result.binary).toBe(true)
  })

  it('AC-5.5 反向（card-04-1）：文本 diff 新增行含 "Binary files … differ" 字面不误判 binary（行锚拒绝 + 伪行）', async () => {
    // 文件内容伪造：新增行以 '+' 开头，行锚（startsWith('Binary files ')）不命中——
    // 真实可读的文本 diff 不被吞成二进制态（includes 全文匹配会被该内容误判 binary=true）
    const patch = 'diff --git a/trick.ts b/trick.ts\n--- a/trick.ts\n+++ b/trick.ts\n+Binary files a/x and b/x differ\n+line2'
    executor.exec.mockResolvedValueOnce(res({ stdout: patch }))
    const result = await svc().getFileDiff('s1', 'trick.ts')
    expect(result.binary).toBe(false)
    expect(result.patch).toBe(patch)
  })

  it('T6.13 超时 → GitExecutorError → GitError', async () => {
    executor.exec.mockRejectedValueOnce(new GitExecutorError('timeout', 'git diff timed out'))
    await expect(svc().getFileDiff('s1', 'src/x.ts')).rejects.toBeInstanceOf(GitError)
  })

  it('session 不存在 → GitError(session_not_found)', async () => {
    sessionService.getSummary.mockReturnValueOnce(undefined)
    await expect(svc().getFileDiff('nope', 'src/x.ts')).rejects.toMatchObject({
      code: 'session_not_found',
    })
  })

  it('AC-5.3 diff 命令参数含 -- 分隔符（防 path 注入）', async () => {
    executor.exec.mockResolvedValueOnce(res())
    await svc().getFileDiff('s1', 'src/x.ts')
    const [, , args] = executor.exec.mock.calls[0] as [string, string, string[]]
    expect(args[0]).toBe('--')
    expect(args[1]).toBe('src/x.ts')
  })
})
});
});
