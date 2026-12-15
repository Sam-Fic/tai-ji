/**
 * git 面失效刷新链单测（realtime-file-refresh gitpanel 枝 F7 / G3 G4 G5）：真实链条
 * GitMessageHandler → GitService → GitStateService（executor 用 fake，不真 spawn git）。
 *
 * 锁定契约：
 * - stage / commit RPC 在途期间到达的 cwd 失效（file:changed → 组合根 invalidateByCwd）不丢失：
 *   操作收尾的 status 重拉读到外部改动后的新状态（不命中操作前缓存）
 * - 在途 getStatus 被 invalidateByCwd 标 dead：发起方拿到本次结果，但旧值不回写缓存；
 *   下一次 status 重新执行并收敛到最新（后续重拉不读死条目/陈旧缓存）
 * - 已知仓库丢失 .git（cwd 变非仓库）：git.status reply 携带 gitUnavailableReason（not_a_repo），
 *   前端据此显示 git-unavailable；恢复后（.git 回来）同一 session 立即回到 isRepo=true
 * - .git/index 等 .git 内非 lock 路径的失效由组合根统一走 invalidateByCwd（此处直接以该方法模拟帧到达）
 *
 * mock 型（零真实 fs / 零真实 git）；运行：cd packages/runtime && npx vitest run test/git-panel-invalidation.test.ts
 */
import { describe, it, expect, vi } from 'vitest'
import type { ClientMessage } from '@taiji/shared'
import { GitService } from '../src/services/git-service.js'
import { GitStateService } from '../src/services/git/git-state-service.js'
import { GitMessageHandler } from '../src/transport/git-message-handler.js'
import type { GitCommand, GitExecutorResult, IGitExecutor } from '../src/services/ports/git-executor.js'
import type { GitRepoObserver } from '../src/services/git/repo-observer.js'

const NOT_REPO_STDERR = 'fatal: not a git repository (or any of the parent directories): .git'
const REPO_STATUS_OLD = '## main\0 M tracked.txt\0'
const REPO_STATUS_WITH_EXTERNAL = '## main\0 M tracked.txt\0?? external.txt\0'
const WS = {} as never

const stubObserver = {
  readObservation: () => { throw new Error('stub observer 不应被调用') },
  pruneCache: () => {},
  invalidateCwd: () => {},
} as unknown as GitRepoObserver

type Reply = { id: string | undefined; type: string; payload: Record<string, unknown> }

function msg(type: string, payload: Record<string, unknown>, id = 'm1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

/** 装配真实链条（handler → service → state），返回 fake executor 与 reply 捕获。 */
function buildChain() {
  let statusOutput = REPO_STATUS_OLD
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
        if (notRepo) return { stdout: '', stderr: NOT_REPO_STDERR, exitCode: 128 }
        return { stdout: statusOutput, stderr: '', exitCode: 0 }
      }
      if (command === 'add') return addImpl()
      if (command === 'commit') return commitImpl()
      return { stdout: '', stderr: '', exitCode: 0 }
    },
  )
  const executor: IGitExecutor = { exec }
  const stateService = new GitStateService({ executor, repoObserver: stubObserver, statusTtlMs: 60_000 })
  const sessionService = { getSummary: () => ({ cwd: '/repo' }) }
  const gitService = new GitService({
    sessionService: sessionService as unknown as ConstructorParameters<typeof GitService>[0]['sessionService'],
    executor,
    stateService,
  })
  const replies: Reply[] = []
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
  it('stage 在途期间外部改动 + invalidateByCwd 到达：操作收尾的 status 重拉读到外部改动（不命中操作前缓存）', async () => {
    const chain = buildChain()
    // 预热：操作前面板已拉到旧状态（只有 tracked.txt）
    await chain.handler.handleGitMessage(msg('git.status', { sessionId: 's1' }), WS)
    expect((chain.lastStatusReply().files as { path: string }[]).map((f) => f.path)).toEqual(['tracked.txt'])

    let releaseAdd: ((r: GitExecutorResult) => void) | undefined
    chain.setAddImpl(() => new Promise<GitExecutorResult>((resolve) => { releaseAdd = resolve }))

    const stagePromise = chain.handler.handleGitMessage(msg('git.stage', { sessionId: 's1' }, 'st1'), WS)
    await flush()
    expect(chain.calls).toContain('add') // git.stage RPC 在途（add 已发出未返回）

    // 在途期间：外部改文件（新状态含 external.txt）+ 组合根因 file:changed 帧调 invalidateByCwd
    chain.setStatusOutput(REPO_STATUS_WITH_EXTERNAL)
    chain.stateService.invalidateByCwd('/repo')

    releaseAdd?.({ stdout: '', stderr: '', exitCode: 0 })
    await stagePromise
    expect(chain.replies.find((r) => r.id === 'st1')).toMatchObject({ type: 'message.status', payload: { status: 'staged' } })

    // 操作收尾重拉（renderer runOp 的 post-op git.status）：必须包含外部改动
    await chain.handler.handleGitMessage(msg('git.status', { sessionId: 's1' }, 'st2'), WS)
    expect((chain.lastStatusReply().files as { path: string }[]).map((f) => f.path).sort()).toEqual([
      'external.txt',
      'tracked.txt',
    ])
  })

  it('commit 在途期间外部新建文件 + invalidateByCwd 到达：操作完成后 git.status 回报未跟踪新文件（G4 形状）', async () => {
    const chain = buildChain()
    await chain.handler.handleGitMessage(msg('git.status', { sessionId: 's1' }), WS)
    expect((chain.lastStatusReply().files as { path: string }[]).map((f) => f.path)).toEqual(['tracked.txt'])

    let releaseCommit: ((r: GitExecutorResult) => void) | undefined
    chain.setCommitImpl(() => new Promise<GitExecutorResult>((resolve) => { releaseCommit = resolve }))

    const commitPromise = chain.handler.handleGitMessage(
      msg('git.commit', { sessionId: 's1', message: 'rt: test commit' }, 'cm1'),
      WS,
    )
    await flush()
    expect(chain.calls).toContain('commit') // commit RPC 在途

    // 在途期间外部新建文件 + fs 事件失效
    chain.setStatusOutput('## main\0?? created-during-commit.txt\0')
    chain.stateService.invalidateByCwd('/repo')

    releaseCommit?.({ stdout: '', stderr: '', exitCode: 0 })
    await commitPromise
    expect(chain.replies.find((r) => r.id === 'cm1')).toMatchObject({ type: 'message.status', payload: { status: 'committed' } })

    await chain.handler.handleGitMessage(msg('git.status', { sessionId: 's1' }, 'st2'), WS)
    const payload = chain.lastStatusReply()
    expect(payload.isRepo).toBe(true)
    expect((payload.files as { path: string; status: string }[])).toEqual([
      expect.objectContaining({ path: 'created-during-commit.txt', status: 'untracked' }),
    ])
  })

  it('在途 getStatus 被 invalidateByCwd 标 dead：本次调用拿到旧结果、旧值不回写缓存；下一次 status 重跑得新状态', async () => {
    const chain = buildChain()
    let releaseOld: ((r: GitExecutorResult) => void) | undefined
    chain.setStatusImpl(() => new Promise<GitExecutorResult>((resolve) => { releaseOld = resolve }))

    const inflight = chain.handler.handleGitMessage(msg('git.status', { sessionId: 's1' }, 'st-old'), WS)
    await flush()
    // 在途期间外部改动 + 失效边沿到达
    chain.setStatusImpl(null)
    chain.setStatusOutput(REPO_STATUS_WITH_EXTERNAL)
    chain.stateService.invalidateByCwd('/repo')

    releaseOld?.({ stdout: REPO_STATUS_OLD, stderr: '', exitCode: 0 })
    await inflight
    expect((chain.lastStatusReply().files as { path: string }[]).map((f) => f.path)).toEqual(['tracked.txt'])

    // 下一次重拉重新执行（不命中陈旧缓存 / 不复用已判死的在途条目）
    await chain.handler.handleGitMessage(msg('git.status', { sessionId: 's1' }, 'st-new'), WS)
    expect((chain.lastStatusReply().files as { path: string }[]).map((f) => f.path).sort()).toEqual([
      'external.txt',
      'tracked.txt',
    ])
  })

  it('已知仓库丢 .git（cwd 变非仓库）：git.status 回报 gitUnavailableReason（not_a_repo）；恢复后同一 session 立即回到 isRepo=true（G5）', async () => {
    const chain = buildChain()
    await chain.handler.handleGitMessage(msg('git.status', { sessionId: 's1' }), WS)
    expect(chain.lastStatusReply().isRepo).toBe(true)

    // `.git` 改名（cwd 变非仓库）+ 失效边沿 → 显式不可用提示（不是静默 isRepo=false 空态）
    chain.setNotRepo(true)
    chain.stateService.invalidateByCwd('/repo')
    await chain.handler.handleGitMessage(msg('git.status', { sessionId: 's1' }, 'st-lost'), WS)
    const lost = chain.lastStatusReply()
    expect(lost.isRepo).toBe(false)
    expect(String(lost.gitUnavailableReason)).toContain('not_a_repo')
    expect(Array.isArray(lost.files)).toBe(true)

    // `.git` 恢复 → 失效边沿 → 立即回到正常变更集（无负缓存陈旧窗）
    chain.setNotRepo(false)
    chain.setStatusOutput(REPO_STATUS_WITH_EXTERNAL)
    chain.stateService.invalidateByCwd('/repo')
    await chain.handler.handleGitMessage(msg('git.status', { sessionId: 's1' }, 'st-back'), WS)
    const back = chain.lastStatusReply()
    expect(back.isRepo).toBe(true)
    expect(back.gitUnavailableReason).toBeUndefined()
    expect((back.files as { path: string }[]).map((f) => f.path).sort()).toEqual(['external.txt', 'tracked.txt'])
  })
})
