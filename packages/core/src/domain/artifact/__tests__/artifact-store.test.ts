/**
 * artifact-store（core 分区）单测——U-09 / T-02 修复回归：
 * - U-09：executeComment 把 comment.execute 错误回执写入分区槽（code/recover + at/seq），
 *   成功后清除（此前 invalid_transition / deliver_in_progress 全静默）
 * - T-02：孤儿差集派生在消费侧（deriveOrphanFlaggedThreads）用分区缓存的 artifact.list
 *   清单做差——runtime comment.list 不再全树扫描；provider 清单失败 → 'unknown'
 *
 * transport 两域 vi.mock（零真 RPC / 零 ws）；分区经 useSessionScopedState（node 环境下
 * reactive 可用），每用例独立 sessionId 防分区串扰。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../../transport/api/domains/comment', () => ({
  execute: vi.fn(),
  list: vi.fn(),
}))
vi.mock('../../../transport/api/domains/artifact', () => ({
  list: vi.fn(),
}))

import { execute as execCommentMock, list as listCommentsMock } from '../../../transport/api/domains/comment'
import { list as listArtifactsMock } from '../../../transport/api/domains/artifact'
import type { ArtifactKey, CommentCommand, CommentCommandResult, CommentThread } from '@zhushanwen/extension-protocol'
import {
  deriveOrphanFlaggedThreads,
  executeComment,
  refreshArtifactsFor,
  refreshCommentsFor,
  writableArtifactPartition,
} from '../artifact-store'

const SID = 'sid-artifact-store-test'
const KEY: ArtifactKey = { sessionId: SID, providerId: 'file', artifactId: `${SID}/index.html` }

function makeThread(overrides: Partial<CommentThread> = {}): CommentThread {
  return {
    ...KEY,
    threadId: 'th-1',
    anchor: { kind: 'element', selector: '#a' },
    baseRevision: 'r1',
    body: 'b',
    author: 'user',
    state: 'open',
    replies: [],
    deliveries: [],
    activeDeliveryId: null,
    createdAt: 1,
    ...overrides,
  }
}

beforeEach(() => {
  vi.mocked(execCommentMock).mockReset()
  vi.mocked(listCommentsMock).mockReset()
  vi.mocked(listArtifactsMock).mockReset()
  vi.mocked(listCommentsMock).mockResolvedValue({ threads: [], views: {} })
  vi.mocked(listArtifactsMock).mockResolvedValue({ artifacts: [], diagnostics: [] })
})

describe('U-09 executeComment 错误回执槽', () => {
  it('错误结果写入 commentExecuteError（code/recover + at/seq），成功后清除', async () => {
    vi.mocked(execCommentMock)
      .mockResolvedValueOnce({ error: { code: 'deliver_in_progress', recover: '等待回执' } } as CommentCommandResult)
      .mockResolvedValueOnce({ thread: makeThread() })
    const cmd: CommentCommand = { type: 'deliver', key: KEY, threadId: 'th-1' }

    await executeComment(SID, cmd)
    const p = writableArtifactPartition(SID)!
    expect(p.commentExecuteError).not.toBeNull()
    expect(p.commentExecuteError!.code).toBe('deliver_in_progress')
    expect(p.commentExecuteError!.recover).toBe('等待回执')
    expect(p.commentExecuteError!.seq).toBe(1)
    expect(p.commentExecuteError!.at).toBeGreaterThan(0)

    await executeComment(SID, cmd)
    expect(writableArtifactPartition(SID)!.commentExecuteError).toBeNull()
  })

  it('连续失败 seq 递增（面板去重依据），不回读旧错误', async () => {
    const sid = 'sid-artifact-store-seq'
    const key: ArtifactKey = { sessionId: sid, providerId: 'file', artifactId: `${sid}/index.html` }
    vi.mocked(execCommentMock).mockResolvedValue({ error: { code: 'invalid_transition', recover: '状态不允许' } })
    const cmd: CommentCommand = { type: 'deliver', key, threadId: 'th-1' }
    await executeComment(sid, cmd)
    await executeComment(sid, cmd)
    const p = writableArtifactPartition(sid)!
    expect(p.commentExecuteError!.code).toBe('invalid_transition')
    expect(p.commentExecuteError!.seq).toBe(2)
  })
})

describe('T-02 孤儿差集消费侧派生', () => {
  it('用分区缓存的 artifact.list 清单做差：命中 false / 缺失 true / provider 失败 unknown；派生零额外 RPC', async () => {
    vi.mocked(listArtifactsMock).mockResolvedValue({
      artifacts: [{ ...KEY, kind: 'html', revision: 'r1' }],
      diagnostics: [{ providerId: 'plan-document', reconcileError: { code: 'artifact_list_failed', message: 'x', recover: 'y' } }],
    })
    vi.mocked(listCommentsMock).mockResolvedValue({
      threads: [
        makeThread({ threadId: 'th-hit' }),
        makeThread({ threadId: 'th-orphan', artifactId: `${SID}/gone.html` }),
        makeThread({ threadId: 'th-unknown', providerId: 'plan-document', artifactId: 'plan-doc' }),
      ],
      views: {},
    })
    await refreshArtifactsFor(SID)
    await refreshCommentsFor(SID)

    const derived = deriveOrphanFlaggedThreads(SID)
    expect(derived.find((t) => t.threadId === 'th-hit')!.orphan).toBe(false)
    expect(derived.find((t) => t.threadId === 'th-orphan')!.orphan).toBe(true)
    expect(derived.find((t) => t.threadId === 'th-unknown')!.orphan).toBe('unknown')

    // 派生纯消费缓存：不触发第二次 artifact.list RPC（runtime 全树扫描已移除的消费侧保证）
    expect(vi.mocked(listArtifactsMock)).toHaveBeenCalledTimes(1)

    // 缓存更新（artifact.list 重拉）后派生跟随——无需再拉 comment.list
    vi.mocked(listArtifactsMock).mockResolvedValue({
      artifacts: [
        { ...KEY, kind: 'html', revision: 'r1' },
        { ...KEY, artifactId: `${SID}/gone.html`, kind: 'html', revision: 'r1' },
      ],
      diagnostics: [],
    })
    await refreshArtifactsFor(SID)
    expect(deriveOrphanFlaggedThreads(SID).find((t) => t.threadId === 'th-orphan')!.orphan).toBe(false)
  })

  it('未知 sessionId → 空数组（无分区不派生）', () => {
    expect(deriveOrphanFlaggedThreads('sid-never-created')).toEqual([])
  })

  it('A12 记忆化：deps 引用未变时复用同一结果数组（引用恒等），上游换引用后重算且结果换新', async () => {
    vi.mocked(listArtifactsMock).mockResolvedValue({
      artifacts: [{ ...KEY, kind: 'html', revision: 'r1' }],
      diagnostics: [],
    })
    // 每次调用返回新数组引用（模拟真实 RPC 反序列化）
    vi.mocked(listCommentsMock)
      .mockResolvedValueOnce({ threads: [makeThread({ threadId: 'th-1' })], views: {} })
      .mockResolvedValueOnce({ threads: [makeThread({ threadId: 'th-1' })], views: {} })
    await refreshArtifactsFor(SID)
    await refreshCommentsFor(SID)
    const first = deriveOrphanFlaggedThreads(SID)
    const second = deriveOrphanFlaggedThreads(SID)
    expect(second).toBe(first) // deps 引用未变的重复派生 → 同一数组引用（下游 computed 不全链失效）
    // threads 换新引用（refresh）→ 重算，结果换新；内容语义一致
    await refreshCommentsFor(SID)
    const third = deriveOrphanFlaggedThreads(SID)
    expect(third).not.toBe(first)
    expect(third.map((t) => t.threadId)).toEqual(first.map((t) => t.threadId))
  })
})

describe('A2 同会话并发 refreshArtifactsFor 共享 in-flight', () => {
  it('并发调用共享同一 Promise：只发一次 RPC，完成后分区落新清单', async () => {
    type ListReply = Awaited<ReturnType<typeof listArtifactsMock>>
    let resolveRpc!: (v: ListReply) => void
    vi.mocked(listArtifactsMock).mockImplementationOnce(
      () =>
        new Promise<ListReply>((resolve) => {
          resolveRpc = resolve
        }),
    )
    const p1 = refreshArtifactsFor(SID)
    const p2 = refreshArtifactsFor(SID)
    expect(p1).toBe(p2)
    expect(vi.mocked(listArtifactsMock)).toHaveBeenCalledTimes(1)
    resolveRpc({ artifacts: [{ ...KEY, kind: 'html', revision: 'r1' }], diagnostics: [] })
    await Promise.all([p1, p2])
    const p = writableArtifactPartition(SID)!
    expect(p.artifacts).toHaveLength(1)
    expect(p.listError).toBeNull()
    expect(p.listLoading).toBe(false)
  })

  it('完成/失败后 in-flight 清除：后续调用重新发起 RPC（失败吞为 listError 不驻留）', async () => {
    vi.mocked(listArtifactsMock).mockRejectedValueOnce(new Error('rpc down'))
    await refreshArtifactsFor(SID)
    expect(writableArtifactPartition(SID)!.listError).toBe('rpc down')
    await refreshArtifactsFor(SID)
    expect(vi.mocked(listArtifactsMock)).toHaveBeenCalledTimes(2)
    expect(writableArtifactPartition(SID)!.listError).toBeNull()
  })
})
