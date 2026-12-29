/** @real-impl src/infra/logger.ts, src/services/comment/adapters/design/adapter.ts, src/services/comment/adapters/design/store.ts, src/services/comment/comment-service.ts */
import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname as pathDirname, join } from 'node:path'
import {
  commentDeliveryMarker,
  parseCommentDeliveryId,
  type ArtifactKey,
  type CommentThread,
  type DeliveryReceipt,
} from '@zhushanwen/extension-protocol'
import { getSessionCommentsDir } from '@taiji/shared/paths'
import { DesignCommentAdapter, type DesignCommentAdapterOptions } from '../adapters/design/adapter'
import {
  CommentsStoreCorruptError,
  DesignCommentsStore,
  SessionDeletedError,
  type CommentsFs,
} from '../adapters/design/store'
import { CommentService } from '../comment-service'
import { logger } from '../../../infra/logger.js'

class MemCommentsFs implements CommentsFs {
  files = new Map<string, string>()
  readdirSync?: (dir: string) => string[]
  lstatSync?: (path: string) => { isFile(): boolean }
  sessionRootExists?: (dir: string) => boolean
  existsSync(p: string): boolean {
    return this.files.has(p)
  }
  readFileSync(p: string): string {
    const v = this.files.get(p)
    if (v === undefined) throw new Error(`ENOENT ${p}`)
    return v
  }
  writeFileSync(p: string, content: string): void {
    this.files.set(p, content)
  }
  renameSync(from: string, to: string): void {
    const v = this.files.get(from)
    if (v === undefined) throw new Error(`ENOENT ${from}`)
    this.files.set(to, v)
    this.files.delete(from)
  }
  mkdirSync(): void {}
}

const SID = 'sid-comments'
const KEY: ArtifactKey = { sessionId: SID, providerId: 'file', artifactId: `${SID}/index.html` }

function makeAdapter(fs: MemCommentsFs, delivered: Array<{ content: string; deliveryId: string }>) {
  const adapter = new DesignCommentAdapter({
    dataDir: '/virtual',
    fs,
    sendDelivery: async (_sid, content, deliveryId) => {
      delivered.push({ content, deliveryId })
      return { ok: true }
    },
  })
  adapter.setRevisionResolver(async () => 'rev-1')
  return adapter
}

/** trellis-case:case-a-artifact-03 */
describe('DesignCommentAdapter / CommentService（内存 store）', () => {
  it('两阶段投递：accepted → delivered → applying；respond → needs_review；accept → resolved；reopen → open', async () => {
    const fs = new MemCommentsFs()
    const delivered: Array<{ content: string; deliveryId: string }> = []
    const adapter = makeAdapter(fs, delivered)
    const add = await adapter.execute({
      type: 'add',
      key: KEY,
      anchor: { kind: 'element', selector: '#cta', text: '立即预约' },
      body: '按钮颜色改一下',
    })
    if (!('thread' in add)) throw new Error('add failed')
    const thread = add.thread
    expect(thread.state).toBe('open')
    expect(thread.baseRevision).toBe('rev-1')

    const deliver = await adapter.execute({ type: 'deliver', key: KEY, threadId: thread.threadId })
    if (!('accepted' in deliver)) throw new Error('deliver failed')
    const deliveryId = deliver.accepted.deliveryId
    expect(deliveryId.startsWith('u-')).toBe(true)
    expect(delivered).toHaveLength(1)
    expect(delivered[0]!.content).toContain('<attached-artifact-comments')
    expect(parseCommentDeliveryId(delivered[0]!.content)).toBe(deliveryId)
    expect(delivered[0]!.content).toContain(commentDeliveryMarker(deliveryId))

    let cur = (await adapter.get(SID, thread.threadId))!
    expect(cur.state).toBe('open')
    expect(cur.activeDeliveryId).toBe(deliveryId)
    expect(adapter.view(cur).badgeKey).toBe('delivering')

    await adapter.onDeliveryReceipt({ sessionId: SID, threadId: thread.threadId, deliveryId, status: 'delivered' })
    cur = (await adapter.get(SID, thread.threadId))!
    expect(cur.state).toBe('applying')
    expect(adapter.view(cur).badgeKey).toBe('awaiting_response')
    expect(adapter.view(cur).pendingResponse).toBe(true)

    // 同态重复幂等
    await adapter.onDeliveryReceipt({ sessionId: SID, threadId: thread.threadId, deliveryId, status: 'delivered' })
    cur = (await adapter.get(SID, thread.threadId))!
    expect(cur.deliveries).toHaveLength(1)

    // 冲突终态显式拒绝
    await expect(
      adapter.onDeliveryReceipt({ sessionId: SID, threadId: thread.threadId, deliveryId, status: 'rejected' }),
    ).rejects.toMatchObject({ code: 'delivery_conflict' })
    cur = (await adapter.get(SID, thread.threadId))!
    expect(cur.state).toBe('applying')
    expect(cur.deliveries[0]!.status).toBe('delivered')

    const respond = await adapter.execute({ type: 'respond', key: KEY, threadId: thread.threadId, verdict: 'adopted' })
    if (!('thread' in respond)) throw new Error('respond failed')
    expect(respond.thread.state).toBe('needs_review')
    const accept = await adapter.execute({ type: 'action', key: KEY, threadId: thread.threadId, actionId: 'accept' })
    if (!('thread' in accept)) throw new Error('accept failed')
    expect(accept.thread.state).toBe('resolved')
    const reopen = await adapter.execute({ type: 'action', key: KEY, threadId: thread.threadId, actionId: 'reopen' })
    if (!('thread' in reopen)) throw new Error('reopen failed')
    expect(reopen.thread.state).toBe('open')
  })

  it('表外转移 / 归属拒绝 / 驳回回 open 附备注 / turnEnded 事实', async () => {
    const fs = new MemCommentsFs()
    const delivered: Array<{ content: string; deliveryId: string }> = []
    const adapter = makeAdapter(fs, delivered)
    const add = await adapter.execute({
      type: 'add',
      key: KEY,
      anchor: { kind: 'element', selector: '#cta' },
      body: 'b1',
    })
    if (!('thread' in add)) throw new Error('add failed')
    const threadId = add.thread.threadId

    const illegal = await adapter.execute({ type: 'action', key: KEY, threadId, actionId: 'accept' })
    expect('error' in illegal && illegal.error.code).toBe('invalid_transition')

    const wrong = await adapter.execute({
      type: 'deliver',
      key: { ...KEY, sessionId: 'other-session' },
      threadId,
    })
    expect('error' in wrong && wrong.error.code).toBe('ownership_mismatch')

    await adapter.execute({ type: 'deliver', key: KEY, threadId })
    const deliveryId = delivered[0]!.deliveryId
    await adapter.onDeliveryReceipt({ sessionId: SID, threadId, deliveryId, status: 'delivered' })
    await adapter.onTurnEnded(SID)
    let cur = (await adapter.get(SID, threadId))!
    expect(adapter.view(cur).turnEndedAfterDelivery).toBe(true)
    expect(adapter.view(cur).pendingResponse).toBe(true)

    const rejected = await adapter.execute({
      type: 'respond',
      key: KEY,
      threadId,
      verdict: 'rejected',
      note: '不采纳：颜色符合品牌规范',
    })
    if (!('thread' in rejected)) throw new Error('respond failed')
    cur = rejected.thread
    expect(cur.state).toBe('open')
    expect(cur.activeDeliveryId).toBeNull()
    expect(cur.replies.some((r) => r.author === 'agent' && r.body.includes('品牌规范'))).toBe(true)
  })

  it('resend 切 activeDeliveryId；迟到旧回执只更新记录不驱动状态', async () => {
    const fs = new MemCommentsFs()
    const delivered: Array<{ content: string; deliveryId: string }> = []
    const adapter = makeAdapter(fs, delivered)
    const add = await adapter.execute({ type: 'add', key: KEY, anchor: { kind: 'element', selector: '#x' }, body: 'b' })
    if (!('thread' in add)) throw new Error('add')
    const threadId = add.thread.threadId
    await adapter.execute({ type: 'deliver', key: KEY, threadId })
    const d1 = delivered[0]!.deliveryId
    await adapter.onDeliveryReceipt({ sessionId: SID, threadId, deliveryId: d1, status: 'delivered' })
    const resend = await adapter.execute({ type: 'resend', key: KEY, threadId })
    if (!('accepted' in resend)) throw new Error('resend')
    const d2 = resend.accepted.deliveryId
    expect(d2).not.toBe(d1)
    let cur = (await adapter.get(SID, threadId))!
    expect(cur.activeDeliveryId).toBe(d2)
    expect(adapter.view(cur).badgeKey).toBe('delivering')
    const countBefore = cur.deliveries.length
    // 迟到旧回执（d1 已 delivered，幂等）不驱动状态
    await adapter.onDeliveryReceipt({ sessionId: SID, threadId, deliveryId: d1, status: 'delivered' })
    cur = (await adapter.get(SID, threadId))!
    expect(cur.state).toBe('applying')
    expect(cur.deliveries.length).toBe(countBefore)
    expect(cur.deliveries.find((d) => d.deliveryId === d2)!.status).toBe('accepted')
  })

  it('CommentService per-session 顺序队列 + 测试钩子冲突 / 幂等 / 未知 adapter', async () => {
    const fs = new MemCommentsFs()
    const order: string[] = []
    let resolveSendDone!: () => void
    const sendDone = new Promise<void>((resolve) => { resolveSendDone = resolve })
    const adapter = new DesignCommentAdapter({
      dataDir: '/virtual',
      fs,
      sendDelivery: async (_sid, _content, deliveryId) => {
        order.push(`start:${deliveryId}`)
        await new Promise((r) => setTimeout(r, 0))
        order.push(`end:${deliveryId}`)
        resolveSendDone()
        return { ok: true }
      },
    })
    adapter.setRevisionResolver(async () => 'r1')
    const svc = new CommentService()
    svc.registerAdapter(adapter)
    const add = await svc.execute(SID, { type: 'add', key: KEY, anchor: { kind: 'element', selector: '#a' }, body: 'x' })
    if (!('thread' in add)) throw new Error('add')
    const threadId = add.thread.threadId
    const [r1, r2] = await Promise.all([
      svc.execute(SID, { type: 'deliver', key: KEY, threadId }),
      svc.execute(SID, { type: 'resend', key: KEY, threadId }),
    ])
    // 单活跃投递：并发 deliver + resend 只受理一条，另一条 deliver_in_progress
    const acceptedCount = [r1, r2].filter((r) => 'accepted' in r).length
    const rejectedCount = [r1, r2].filter((r) => 'error' in r && r.error.code === 'deliver_in_progress').length
    expect(acceptedCount).toBe(1)
    expect(rejectedCount).toBe(1)
    // 下游发送在受理返回后异步完成（挂起不占死队列）：等发送完成信号再核对顺序
    await sendDone
    expect(order).toHaveLength(2)
    expect(order.filter((x) => x.startsWith('start:'))).toHaveLength(1)
    expect(order.filter((x) => x.startsWith('end:'))).toHaveLength(1)

    const active = (await adapter.get(SID, threadId))!.activeDeliveryId!
    const ok1 = await svc.injectDeliveryReceipt(SID, { sessionId: SID, threadId, deliveryId: active, status: 'delivered' })
    expect(ok1.ok).toBe(true)
    const ok2 = await svc.injectDeliveryReceipt(SID, { sessionId: SID, threadId, deliveryId: active, status: 'delivered' })
    expect(ok2.ok).toBe(true)
    const conflict = await svc.injectDeliveryReceipt(SID, { sessionId: SID, threadId, deliveryId: active, status: 'rejected' })
    expect(conflict.ok).toBe(false)
    if (!conflict.ok) expect(conflict.error.code).toBe('delivery_conflict')

    const noAdapter = await svc.execute(SID, {
      type: 'add',
      key: { ...KEY, providerId: 'plan-document' },
      anchor: { kind: 'plan-item', itemId: 'p1' },
      body: 'x',
    })
    expect('error' in noAdapter && noAdapter.error.code).toBe('adapter_not_registered')
  })
})


// ── M-01 / M-08 修复回归 ────────────────────────────────────────────
// 计数写操作的 fs 替身（writeFileSync + renameSync 都算一次「磁盘写意图」）
class CountingCommentsFs extends MemCommentsFs {
  writeCalls = 0
  override writeFileSync(p: string, content: string): void {
    this.writeCalls++
    super.writeFileSync(p, content)
  }
  override renameSync(from: string, to: string): void {
    this.writeCalls++
    super.renameSync(from, to)
  }
}

describe('M-01 存储写同序（dispatched 回写入队 + 崩溃恢复不落盘）', () => {
  it('in-flight 发送期间并发 execute add：dispatched 标记经 mutation 队列回写不丢（重启视角 accepted+dispatched）', async () => {
    const fs = new CountingCommentsFs()
    const adapter = new DesignCommentAdapter({ dataDir: '/virtual', fs, sendDelivery: async () => ({ ok: true }) })
    adapter.setRevisionResolver(async () => 'r1')
    const svc = new CommentService()
    svc.registerAdapter(adapter)
    // 组合根同款接线：发送回调的 dispatched 回写经 service 队列入口
    let markSettled!: () => void
    const markDone = new Promise<void>((r) => {
      markSettled = r
    })
    let resolveDispatchedEnqueued!: () => void
    const dispatchedEnqueued = new Promise<void>((resolve) => { resolveDispatchedEnqueued = resolve })
    adapter.setMarkDispatchedSink(
      (sessionId, threadId, deliveryId) => {
        resolveDispatchedEnqueued()
        return svc.markDispatched(adapter.providerId, sessionId, threadId, deliveryId).finally(markSettled)
      },
    )

    const add1 = await svc.execute(SID, { type: 'add', key: KEY, anchor: { kind: 'element', selector: '#a' }, body: 'b1' })
    if (!('thread' in add1)) throw new Error('add1 failed')
    const threadId = add1.thread.threadId

    // 发送挂起（受理已落盘，dispatched 回写时机可控）
    let releaseSend!: () => void
    const sendGate = new Promise<void>((r) => {
      releaseSend = r
    })
    adapter.setSendDelivery(async () => {
      await sendGate
      return { ok: true }
    })
    const deliver = await svc.execute(SID, { type: 'deliver', key: KEY, threadId })
    if (!('accepted' in deliver)) throw new Error('deliver failed')

    // 第二条 add 卡在 revisionOf（execute 的 load/save 间隙模拟点——裸 load+save 在此插入会丢标记）
    let releaseRev!: () => void
    const revGate = new Promise<void>((r) => {
      releaseRev = r
    })
    let resolveRevEntered!: () => void
    const revEntered = new Promise<void>((resolve) => { resolveRevEntered = resolve })
    adapter.setRevisionResolver(async () => {
      resolveRevEntered()
      await revGate
      return 'r2'
    })
    const add2Promise = svc.execute(SID, { type: 'add', key: KEY, anchor: { kind: 'element', selector: '#b' }, body: 'b2' })
    await revEntered // add2 已进入 revisionOf 并卡在 revGate

    releaseSend() // 发送受理 → dispatched 回调入队（排在 in-flight add2 之后）
    await dispatchedEnqueued
    releaseRev() // add2 完成 save
    const add2 = await add2Promise
    if (!('thread' in add2)) throw new Error('add2 failed')
    await markDone // dispatched 队列步已落定

    // 重启视角：读磁盘原始文件，记录为 accepted + dispatched（而非被陈旧覆盖丢失）
    const raw = [...fs.files.entries()].find(([path]) => path.endsWith('comments.json'))?.[1]
    expect(raw).toBeDefined()
    const stored = JSON.parse(raw!) as { threads: Array<{ threadId: string; deliveries: Array<{ deliveryId: string; status: string; dispatched?: boolean }> }> }
    const storedThread = stored.threads.find((t) => t.threadId === threadId)!
    expect(storedThread.deliveries).toHaveLength(1)
    expect(storedThread.deliveries[0]!.status).toBe('accepted')
    expect(storedThread.deliveries[0]!.dispatched).toBe(true)
    // 进程内视图同口径（恢复推导不把已 dispatched 记录改判 rejected）
    const cur = (await adapter.get(SID, threadId))!
    expect(cur.deliveries[0]!.status).toBe('accepted')
    expect(cur.deliveries[0]!.dispatched).toBe(true)
  })

  it('list()/get() 的崩溃恢复只作用于内存副本，不产生磁盘写（持久化由下一次 mutation 顺带完成）', async () => {
    const fs = new CountingCommentsFs()
    // 预置崩溃残留：accepted 且未 dispatched（新进程 inFlightSends 为空 → 恢复推导判 rejected）
    const staleThread: CommentThread = {
      ...KEY,
      threadId: 'th-stale',
      anchor: { kind: 'element', selector: '#a' },
      baseRevision: 'r0',
      body: 'b',
      author: 'user',
      state: 'applying',
      replies: [],
      deliveries: [{ deliveryId: 'u-stale', status: 'accepted', at: 1 }],
      activeDeliveryId: 'u-stale',
      createdAt: 1,
    }
    const path = await (async () => {
      const { getSessionCommentsDir } = await import('@taiji/shared/paths')
      const { join } = await import('node:path')
      return join(getSessionCommentsDir(SID, '/virtual'), 'comments.json')
    })()
    fs.files.set(path, JSON.stringify({ schemaVersion: 1, threads: [staleThread] }))

    const adapter = new DesignCommentAdapter({ dataDir: '/virtual', fs, sendDelivery: async () => ({ ok: true }) })
    adapter.setRevisionResolver(async () => 'r1')

    // list：恢复推导作用于返回的内存副本（stale accepted → rejected(send_unconfirmed)）
    const listed = await adapter.list(SID)
    expect(listed[0]!.deliveries[0]!.status).toBe('rejected')
    expect(listed[0]!.deliveries[0]!.reason).toBe('send_unconfirmed')
    expect(listed[0]!.state).toBe('open')
    expect(listed[0]!.activeDeliveryId).toBeNull()
    // 零磁盘写（修复点：恢复重写曾绕过 mutation 队列落盘）
    expect(fs.writeCalls).toBe(0)
    // 磁盘原始记录未动（持久化由下一次入队 mutation 的 load→改→save 顺带完成）
    const rawOnDisk = JSON.parse(fs.files.get(path)!) as { threads: Array<{ deliveries: Array<{ status: string }> }> }
    expect(rawOnDisk.threads[0]!.deliveries[0]!.status).toBe('accepted')
  })
})

describe('M-08 封闭错误码词表（裸 errno 不外泄为 code）', () => {
  it('store 写失败（fs EACCES）包装为 comments_store_corrupt，errno 并入 recover', async () => {
    const fs = new MemCommentsFs()
    fs.writeFileSync = (p: string, content: string) => {
      void content
      const e = Object.assign(new Error(`EACCES: permission denied, write ${p}`), { code: 'EACCES' })
      throw e
    }
    const adapter = new DesignCommentAdapter({ dataDir: '/virtual', fs, sendDelivery: async () => ({ ok: true }) })
    adapter.setRevisionResolver(async () => 'r1')
    const svc = new CommentService()
    svc.registerAdapter(adapter)

    const res = await svc.execute(SID, { type: 'add', key: KEY, anchor: { kind: 'element', selector: '#a' }, body: 'x' })
    expect('error' in res).toBe(true)
    if ('error' in res) {
      expect(res.error.code).toBe('comments_store_corrupt')
      expect(res.error.recover).toContain('EACCES')
    }
  })
})

// ── A5/A6（artifact 基建性能优化第二批）回归 ────────────────────
// 计数读操作的 fs 替身（A5 memo 命中判定：后续 list/get 零新增读盘）
class CountingReadsCommentsFs extends MemCommentsFs {
  readCalls = 0
  override readFileSync(p: string): string {
    this.readCalls++
    return super.readFileSync(p)
  }
}

describe('A5 评论 store 内存副本（memo 写穿 + 会话回收）', () => {
  it('首次 load 读盘，后续 list/get 零新增读盘；save 写穿后新状态即时可见且仍零读盘', async () => {
    const fs = new CountingReadsCommentsFs()
    const adapter = new DesignCommentAdapter({ dataDir: '/virtual', fs, sendDelivery: async () => ({ ok: true }) })
    adapter.setRevisionResolver(async () => 'r1')
    const added = await adapter.execute({ type: 'add', key: KEY, anchor: { kind: 'element', selector: '#a' }, body: 'b' })
    if (!('thread' in added)) throw new Error('add failed')
    const readsAfterAdd = fs.readCalls
    await adapter.list(SID)
    await adapter.list(SID)
    await adapter.get(SID, added.thread.threadId)
    expect(fs.readCalls).toBe(readsAfterAdd)
    await adapter.execute({ type: 'reply', key: KEY, threadId: added.thread.threadId, body: 'r' })
    const after = await adapter.get(SID, added.thread.threadId)
    expect(after!.replies).toHaveLength(1)
    expect(fs.readCalls).toBe(readsAfterAdd)
  })

  it('会话回收（forgetSession）后该会话重新读盘推导，其它会话 memo 不受影响', async () => {
    const fs = new CountingReadsCommentsFs()
    const sidB = 'sid-comments-forget-b'
    const keyB: ArtifactKey = { sessionId: sidB, providerId: 'file', artifactId: `${sidB}/index.html` }
    const adapter = new DesignCommentAdapter({ dataDir: '/virtual', fs, sendDelivery: async () => ({ ok: true }) })
    adapter.setRevisionResolver(async () => 'r1')
    await adapter.execute({ type: 'add', key: KEY, anchor: { kind: 'element', selector: '#a' }, body: 'a' })
    await adapter.execute({ type: 'add', key: keyB, anchor: { kind: 'element', selector: '#a' }, body: 'b' })
    adapter.forgetSession(SID)
    const readsBefore = fs.readCalls
    const listA = await adapter.list(SID)
    expect(listA).toHaveLength(1)
    expect(fs.readCalls).toBe(readsBefore + 1) // SID memo 已清 → 重新读盘一次
    const listB = await adapter.list(sidB)
    expect(listB).toHaveLength(1)
    expect(fs.readCalls).toBe(readsBefore + 1) // sidB memo 命中 → 零新增读盘
  })
})

describe('A6 无变化不广播（签名比对）', () => {
  function makeService(fs: MemCommentsFs): { svc: CommentService; adapter: DesignCommentAdapter; broadcasts: string[] } {
    const adapter = new DesignCommentAdapter({ dataDir: '/virtual', fs, sendDelivery: async () => ({ ok: true }) })
    adapter.setRevisionResolver(async () => 'r1')
    const svc = new CommentService()
    svc.registerAdapter(adapter)
    const broadcasts: string[] = []
    svc.setOnChanged((sid) => broadcasts.push(sid))
    return { svc, adapter, broadcasts }
  }

  it('execute 真变化广播一次；无效转移（无写入）不广播', async () => {
    const { svc, broadcasts } = makeService(new MemCommentsFs())
    const added = await svc.execute(SID, { type: 'add', key: KEY, anchor: { kind: 'element', selector: '#a' }, body: 'b' })
    if (!('thread' in added)) throw new Error('add failed')
    expect(broadcasts).toEqual([SID])
    broadcasts.length = 0
    await svc.execute(SID, { type: 'respond', key: KEY, threadId: added.thread.threadId, verdict: 'adopted' })
    expect(broadcasts).toEqual([])
    await svc.execute(SID, { type: 'reply', key: KEY, threadId: added.thread.threadId, body: 'r' })
    expect(broadcasts).toEqual([SID])
  })

  it('turn-end：无 applying 线程不广播；有 applying 线程（mustRespond 视图真变化）广播（CM5）', async () => {
    const { svc, broadcasts } = makeService(new MemCommentsFs())
    const added = await svc.execute(SID, { type: 'add', key: KEY, anchor: { kind: 'element', selector: '#a' }, body: 'b' })
    if (!('thread' in added)) throw new Error('add failed')
    broadcasts.length = 0
    await svc.onTurnEnded(SID)
    expect(broadcasts).toEqual([]) // open 态线程：turnEndedFlags/views 均不变
    const delivered = await svc.execute(SID, { type: 'deliver', key: KEY, threadId: added.thread.threadId })
    if (!('accepted' in delivered)) throw new Error('deliver failed')
    // delivered 回执 → applying（delivering → awaiting_response 真变化广播后清零再测 turn-end）
    await svc.injectDeliveryReceipt(SID, {
      sessionId: SID,
      threadId: added.thread.threadId,
      deliveryId: delivered.accepted.deliveryId,
      status: 'delivered',
    })
    broadcasts.length = 0
    await svc.onTurnEnded(SID)
    expect(broadcasts).toEqual([SID]) // applying 线程置 turnEndedFlag → 视图真变化 → 必广播
    const views = (await svc.list(SID)).views[added.thread.threadId]
    expect(views!.turnEndedAfterDelivery).toBe(true)
  })
})

// 帮助确保类型在测试上下文中可用（CommentThread 未直接使用别名）
export type _Thread = CommentThread


// ── coverage: store 错误分支 / 崩溃残留 / 默认 fs 往返 ──────────────
describe('DesignCommentsStore 错误分支与崩溃残留', () => {
  const SID_STORE = 'sid-comments-store'
  const DATA_DIR = '/virtual-store'
  const commentsDir = getSessionCommentsDir(SID_STORE, DATA_DIR)
  const commentsFile = join(commentsDir, 'comments.json')

  function expectCorrupt(fn: () => unknown, pattern?: RegExp): CommentsStoreCorruptError {
    try {
      fn()
    } catch (e) {
      expect(e).toBeInstanceOf(CommentsStoreCorruptError)
      if (pattern) expect((e as Error).message).toMatch(pattern)
      return e as CommentsStoreCorruptError
    }
    throw new Error('expected CommentsStoreCorruptError')
  }

  const sampleThread: CommentThread = {
    sessionId: SID_STORE,
    providerId: 'file',
    artifactId: `${SID_STORE}/index.html`,
    threadId: 'th-store-1',
    anchor: { kind: 'element', selector: '#a' },
    baseRevision: 'r1',
    body: 'b',
    author: 'user',
    state: 'open',
    replies: [],
    deliveries: [],
    activeDeliveryId: null,
    createdAt: 1,
  }

  it('path() 指向 comments.json；无主文件且无残留 → 空线程数组', () => {
    const fs = new MemCommentsFs()
    const store = new DesignCommentsStore({ sessionId: SID_STORE, dataDir: DATA_DIR, fs })
    expect(store.path()).toBe(commentsFile)
    expect(store.load()).toEqual([])
  })

  it('主文件缺失但有旧固定名 tmp → comments_store_corrupt（含残留文件名）', () => {
    const fs = new MemCommentsFs()
    fs.files.set(`${commentsFile}.tmp`, '{}')
    const store = new DesignCommentsStore({ sessionId: SID_STORE, dataDir: DATA_DIR, fs })
    const err = expectCorrupt(() => store.load(), /comments\.json\.tmp/)
    expect(err.code).toBe('comments_store_corrupt')
  })

  it('主文件缺失但有进程唯一 stray tmp（readdir 扫描）→ comments_store_corrupt', () => {
    const fs = new MemCommentsFs()
    fs.readdirSync = () => ['comments.json.123-abcd-ef.tmp', 'notes.txt']
    const store = new DesignCommentsStore({ sessionId: SID_STORE, dataDir: DATA_DIR, fs })
    expectCorrupt(() => store.load(), /comments\.json\.123-abcd-ef\.tmp/)
  })

  it('readdir 失败 → 残留扫描返回空（不因目录不可读误判损坏）', () => {
    const fs = new MemCommentsFs()
    fs.readdirSync = () => {
      throw new Error('ENOENT')
    }
    const store = new DesignCommentsStore({ sessionId: SID_STORE, dataDir: DATA_DIR, fs })
    expect(store.load()).toEqual([])
  })

  it('lstat 非普通文件 → comments_store_corrupt', () => {
    const fs = new MemCommentsFs()
    fs.files.set(commentsFile, JSON.stringify({ schemaVersion: 1, threads: [] }))
    fs.lstatSync = () => ({ isFile: () => false })
    const store = new DesignCommentsStore({ sessionId: SID_STORE, dataDir: DATA_DIR, fs })
    expectCorrupt(() => store.load(), /不是普通文件/)
  })

  it('非法 JSON → comments_store_corrupt', () => {
    const fs = new MemCommentsFs()
    fs.files.set(commentsFile, '{oops')
    const store = new DesignCommentsStore({ sessionId: SID_STORE, dataDir: DATA_DIR, fs })
    expectCorrupt(() => store.load(), /非法 JSON/)
  })

  it('根不是对象 / schemaVersion 未知 / threads 不是数组 → 各自可读错误', () => {
    const cases: Array<{ raw: string; pattern: RegExp }> = [
      { raw: '[]', pattern: /根不是对象/ },
      { raw: '123', pattern: /根不是对象/ },
      { raw: JSON.stringify({ schemaVersion: 2, threads: [] }), pattern: /未知 comments\.json schemaVersion: 2/ },
      { raw: JSON.stringify({ schemaVersion: 1, threads: {} }), pattern: /threads 不是数组/ },
    ]
    for (const { raw, pattern } of cases) {
      const fs = new MemCommentsFs()
      fs.files.set(commentsFile, raw)
      const store = new DesignCommentsStore({ sessionId: SID_STORE, dataDir: DATA_DIR, fs })
      expectCorrupt(() => store.load(), pattern)
    }
  })

  it('会话树已删（sessionRootExists false）→ save 抛 SessionDeletedError 且不重建目录', () => {
    const fs = new MemCommentsFs()
    const writes: string[] = []
    const originalWrite = fs.writeFileSync.bind(fs)
    fs.writeFileSync = (p: string, content: string) => {
      writes.push(p)
      originalWrite(p, content)
    }
    fs.sessionRootExists = () => false
    const store = new DesignCommentsStore({ sessionId: SID_STORE, dataDir: DATA_DIR, fs })
    let caught: unknown
    try {
      store.save([sampleThread])
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(SessionDeletedError)
    expect((caught as SessionDeletedError).code).toBe('session_not_found')
    expect(writes).toEqual([])
    expect(fs.files.has(commentsFile)).toBe(false)
  })

  it('默认 fs（真实磁盘 mkdtemp）save → load 往返；删主文件留 stray tmp → corrupt', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'taiji-comments-store-'))
    try {
      mkdirSync(pathDirname(getSessionCommentsDir(SID_STORE, tmp)), { recursive: true })
      const store = new DesignCommentsStore({ sessionId: SID_STORE, dataDir: tmp })
      store.save([sampleThread])
      expect(store.load()).toEqual([sampleThread])
      // 主文件缺失 + stray tmp：默认 fs 的 readdirSync 路径
      rmSync(store.path())
      writeFileSync(`${store.path()}.999-abcd.tmp`, '{}', 'utf8')
      expectCorrupt(() => store.load(), /comments\.json\.999-abcd\.tmp/)
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

// ── coverage: adapter 错误分支 / 回执边界 / 动作矩阵 ────────────────
describe('DesignCommentAdapter 错误分支与回执边界', () => {
  function makeAdapterWithFs(fs: MemCommentsFs, sendDelivery?: DesignCommentAdapterOptions['sendDelivery']) {
    const adapter = new DesignCommentAdapter({ dataDir: '/virtual', fs, sendDelivery })
    adapter.setRevisionResolver(async () => 'r1')
    return adapter
  }

  it('默认 sendDelivery（未配置）→ 受理后经 receiptSink 回 rejected(delivery_dispatcher_not_configured)', async () => {
    const fs = new MemCommentsFs()
    const adapter = new DesignCommentAdapter({ dataDir: '/virtual', fs })
    adapter.setRevisionResolver(async () => 'r1')
    const receipt = new Promise<DeliveryReceipt>((resolve) => {
      adapter.setReceiptSink(async (r) => {
        resolve(r)
      })
    })
    const add = await adapter.execute({ type: 'add', key: KEY, anchor: { kind: 'element', selector: '#a' }, body: 'b' })
    if (!('thread' in add)) throw new Error('add failed')
    const deliver = await adapter.execute({ type: 'deliver', key: KEY, threadId: add.thread.threadId })
    expect('accepted' in deliver).toBe(true)
    const r = await receipt
    expect(r.status).toBe('rejected')
    expect(r.reason).toBe('delivery_dispatcher_not_configured')
  })

  it('sendDelivery 抛 Error / 非 Error → reject 原因取消息文本；markDispatchedSink 失败被吞', async () => {
    for (const [thrown, expected] of [[new Error('network down'), 'network down'], ['string failure', 'string failure']] as const) {
      const fs = new MemCommentsFs()
      const adapter = makeAdapterWithFs(fs, async () => {
        throw thrown
      })
      const receipt = new Promise<DeliveryReceipt>((resolve) => {
        adapter.setReceiptSink(async (r) => {
          resolve(r)
        })
      })
      const add = await adapter.execute({ type: 'add', key: KEY, anchor: { kind: 'element', selector: '#a' }, body: 'b' })
      if (!('thread' in add)) throw new Error('add failed')
      await adapter.execute({ type: 'deliver', key: KEY, threadId: add.thread.threadId })
      const r = await receipt
      expect(r.status).toBe('rejected')
      expect(r.reason).toBe(expected)
    }
    // 发送成功但 markDispatchedSink 失败：catch 吞掉不产生 unhandled rejection
    const fsOk = new MemCommentsFs()
    const adapterOk = makeAdapterWithFs(fsOk, async () => ({ ok: true }))
    adapterOk.setMarkDispatchedSink(async () => {
      throw new Error('sink failure')
    })
    const addOk = await adapterOk.execute({ type: 'add', key: KEY, anchor: { kind: 'element', selector: '#a' }, body: 'b' })
    if (!('thread' in addOk)) throw new Error('add failed')
    const delivered = await adapterOk.execute({ type: 'deliver', key: KEY, threadId: addOk.thread.threadId })
    expect('accepted' in delivered).toBe(true)
    const cur = (await adapterOk.get(SID, addOk.thread.threadId))!
    expect(cur.deliveries[0]!.status).toBe('accepted')
  })

  it('store 损坏：execute 返回 comments_store_corrupt（含修复路径）；list / onDeliveryReceipt 抛错；onTurnEnded 吞掉', async () => {
    const fs = new MemCommentsFs()
    const file = join(getSessionCommentsDir(SID, '/virtual'), 'comments.json')
    fs.files.set(file, '{broken')
    const adapter = new DesignCommentAdapter({ dataDir: '/virtual', fs })
    const res = await adapter.execute({ type: 'add', key: KEY, anchor: { kind: 'element', selector: '#a' }, body: 'b' })
    expect('error' in res && res.error.code).toBe('comments_store_corrupt')
    if ('error' in res) expect(res.error.recover).toContain('comments.json')
    await expect(adapter.list(SID)).rejects.toMatchObject({ code: 'comments_store_corrupt' })
    await expect(
      adapter.onDeliveryReceipt({ sessionId: SID, threadId: 'th-1', deliveryId: 'u-1', status: 'delivered' }),
    ).rejects.toMatchObject({ code: 'comments_store_corrupt' })
    await expect(adapter.onTurnEnded(SID)).resolves.toBeUndefined()
  })

  it('非法 sessionId：execute / onTurnEnded 原样上抛（非 corrupt 分支）', async () => {
    const adapter = makeAdapterWithFs(new MemCommentsFs())
    await expect(
      adapter.execute({ type: 'add', key: { ...KEY, sessionId: 'bad/sid' }, anchor: { kind: 'element', selector: '#a' }, body: 'b' }),
    ).rejects.toThrow('invalid sessionId')
    await expect(adapter.onTurnEnded('bad/sid')).rejects.toThrow('invalid sessionId')
  })

  it('onDeliveryReceipt 未知线程 / 未知 deliveryId 静默忽略；非 active 回执只记记录不改状态', async () => {
    const fs = new MemCommentsFs()
    const adapter = makeAdapterWithFs(fs, async () => ({ ok: true }))
    const add = await adapter.execute({ type: 'add', key: KEY, anchor: { kind: 'element', selector: '#a' }, body: 'b' })
    if (!('thread' in add)) throw new Error('add failed')
    const threadId = add.thread.threadId
    await expect(
      adapter.onDeliveryReceipt({ sessionId: SID, threadId: 'th-missing', deliveryId: 'u-1', status: 'delivered' }),
    ).resolves.toBeUndefined()
    await expect(
      adapter.onDeliveryReceipt({ sessionId: SID, threadId, deliveryId: 'u-missing', status: 'delivered' }),
    ).resolves.toBeUndefined()

    // 非 active 回执：预置一条非 active 的 accepted 记录（active 指向另一条）
    const fs2 = new MemCommentsFs()
    const file2 = join(getSessionCommentsDir(SID, '/virtual'), 'comments.json')
    const preloaded: CommentThread = {
      ...KEY,
      threadId: 'th-non-active',
      anchor: { kind: 'element', selector: '#a' },
      baseRevision: 'r1',
      body: 'b',
      author: 'user',
      state: 'applying',
      replies: [],
      deliveries: [
        { deliveryId: 'u-old', status: 'accepted', at: 1, dispatched: true },
        { deliveryId: 'u-active', status: 'delivered', at: 2, dispatched: true },
      ],
      activeDeliveryId: 'u-active',
      createdAt: 1,
    }
    fs2.files.set(file2, JSON.stringify({ schemaVersion: 1, threads: [preloaded] }))
    const adapter2 = makeAdapterWithFs(fs2, async () => ({ ok: true }))
    await adapter2.onDeliveryReceipt({ sessionId: SID, threadId: 'th-non-active', deliveryId: 'u-old', status: 'delivered' })
    const cur = (await adapter2.get(SID, 'th-non-active'))!
    expect(cur.state).toBe('applying')
    expect(cur.activeDeliveryId).toBe('u-active')
    expect(cur.deliveries.find((d) => d.deliveryId === 'u-old')!.status).toBe('delivered')
  })

  it('active 投递 cancelled 回执 → 回 open + 清 active + 徽标 delivery_cancelled（附 reason）', async () => {
    const fs = new MemCommentsFs()
    const adapter = makeAdapterWithFs(fs, async () => ({ ok: true }))
    const add = await adapter.execute({ type: 'add', key: KEY, anchor: { kind: 'element', selector: '#a' }, body: 'b' })
    if (!('thread' in add)) throw new Error('add failed')
    const threadId = add.thread.threadId
    const deliver = await adapter.execute({ type: 'deliver', key: KEY, threadId })
    if (!('accepted' in deliver)) throw new Error('deliver failed')
    await adapter.onDeliveryReceipt({
      sessionId: SID,
      threadId,
      deliveryId: deliver.accepted.deliveryId,
      status: 'cancelled',
      reason: '用户取消',
    })
    const cur = (await adapter.get(SID, threadId))!
    expect(cur.state).toBe('open')
    expect(cur.activeDeliveryId).toBeNull()
    const view = adapter.view(cur)
    expect(view.badgeKey).toBe('delivery_cancelled')
    expect(view.deliveryReason).toBe('用户取消')
  })

  it('list(sessionId, key) 按 providerId/artifactId/sessionId 过滤', async () => {
    const fs = new MemCommentsFs()
    const adapter = makeAdapterWithFs(fs, async () => ({ ok: true }))
    await adapter.execute({ type: 'add', key: KEY, anchor: { kind: 'element', selector: '#a' }, body: 'b' })
    await adapter.execute({
      type: 'add',
      key: { ...KEY, artifactId: `${SID}/other.html` },
      anchor: { kind: 'element', selector: '#a' },
      body: 'b',
    })
    const filtered = await adapter.list(SID, KEY)
    expect(filtered).toHaveLength(1)
    expect(filtered[0]!.artifactId).toBe(KEY.artifactId)
    expect(await adapter.list(SID, { ...KEY, sessionId: 'other-session' })).toHaveLength(0)
  })

  it('ownership_mismatch：同会话不同 artifactId 走 ownCheck；已知其它会话损坏不阻断归属判定', async () => {
    const fs = new MemCommentsFs()
    const sidBad = 'sid-comments-bad'
    const badPath = join(getSessionCommentsDir(sidBad, '/virtual'), 'comments.json')
    fs.files.set(badPath, '{bad')
    const adapter = makeAdapterWithFs(fs, async () => ({ ok: true }))
    const add = await adapter.execute({ type: 'add', key: KEY, anchor: { kind: 'element', selector: '#a' }, body: 'b' })
    if (!('thread' in add)) throw new Error('add failed')
    const threadId = add.thread.threadId
    const wrongArtifact = await adapter.execute({
      type: 'deliver',
      key: { ...KEY, artifactId: `${SID}/other.html` },
      threadId,
    })
    expect('error' in wrongArtifact && wrongArtifact.error.code).toBe('ownership_mismatch')

    // 其它会话 store 损坏进入 knownSessions（list 抛错但会话已登记）
    await expect(adapter.list(sidBad)).rejects.toMatchObject({ code: 'comments_store_corrupt' })
    const unknownThread = await adapter.execute({ type: 'respond', key: KEY, threadId: 'th-missing', verdict: 'adopted' })
    expect('error' in unknownThread && unknownThread.error.code).toBe('thread_not_found')
  })

  it('action 矩阵：resend 非 applying 拒绝 / applying 受理；未知 action；resolved 上 resolve 拒绝', async () => {
    const fs = new MemCommentsFs()
    const adapter = makeAdapterWithFs(fs, async () => ({ ok: true }))
    const add = await adapter.execute({ type: 'add', key: KEY, anchor: { kind: 'element', selector: '#a' }, body: 'b' })
    if (!('thread' in add)) throw new Error('add failed')
    const threadId = add.thread.threadId

    const resendOpen = await adapter.execute({ type: 'action', key: KEY, threadId, actionId: 'resend' })
    expect('error' in resendOpen && resendOpen.error.code).toBe('invalid_transition')

    const unknownAction = await adapter.execute({ type: 'action', key: KEY, threadId, actionId: 'bogus' })
    expect('error' in unknownAction && unknownAction.error.code).toBe('invalid_transition')
    if ('error' in unknownAction) expect(unknownAction.error.recover).toContain('未知动作 bogus')

    const deliver = await adapter.execute({ type: 'deliver', key: KEY, threadId })
    if (!('accepted' in deliver)) throw new Error('deliver failed')
    await adapter.onDeliveryReceipt({
      sessionId: SID,
      threadId,
      deliveryId: deliver.accepted.deliveryId,
      status: 'delivered',
    })
    // applying 态再次 deliver 拒绝（重发走 resend）
    const deliverAgain = await adapter.execute({ type: 'deliver', key: KEY, threadId })
    expect('error' in deliverAgain && deliverAgain.error.code).toBe('invalid_transition')
    // applying 态 action resend → 受理新投递
    const resendApplying = await adapter.execute({ type: 'action', key: KEY, threadId, actionId: 'resend' })
    expect('accepted' in resendApplying).toBe(true)

    // respond → needs_review，然后 resolve（清 activeDeliveryId + turnEndedFlags）
    const responded = await adapter.execute({ type: 'respond', key: KEY, threadId, verdict: 'adopted' })
    if (!('thread' in responded)) throw new Error('respond failed')
    expect(responded.thread.state).toBe('needs_review')
    const resolved = await adapter.execute({ type: 'action', key: KEY, threadId, actionId: 'resolve' })
    if (!('thread' in resolved)) throw new Error('resolve failed')
    expect(resolved.thread.state).toBe('resolved')
    expect(resolved.thread.activeDeliveryId).toBeNull()

    // resolved 上 resolve：canTransition catch → invalid_transition
    const again = await adapter.execute({ type: 'action', key: KEY, threadId, actionId: 'resolve' })
    expect('error' in again && again.error.code).toBe('invalid_transition')
  })

  it('markDispatched：未知线程/未知 delivery 无写；非法会话被兜底（warn 留痕）', async () => {
    const fs = new MemCommentsFs()
    const adapter = makeAdapterWithFs(fs, async () => ({ ok: true }))
    const add = await adapter.execute({ type: 'add', key: KEY, anchor: { kind: 'element', selector: '#a' }, body: 'b' })
    if (!('thread' in add)) throw new Error('add failed')
    const threadId = add.thread.threadId
    await expect(adapter.markDispatched(SID, 'th-missing', 'u-1')).resolves.toBeUndefined()
    await expect(adapter.markDispatched(SID, threadId, 'u-missing')).resolves.toBeUndefined()
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    try {
      await expect(adapter.markDispatched('bad/sid', threadId, 'u-1')).resolves.toBeUndefined()
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })
})


// ── coverage: CommentService 编排全分支（adapter 路由 / 队列释放 / 回执桥 / 回查） ──
describe('CommentService 编排分支（list 错误 / execute 错误包装 / 回执桥 / settled 回查）', () => {
  function makeFakeAdapter(id: string, overrides: Record<string, unknown> = {}) {
    const adapter = {
      providerId: id,
      list: vi.fn(async () => [] as CommentThread[]),
      get: vi.fn(async () => null as CommentThread | null),
      view: vi.fn(() => ({ badgeKey: 'pending_send', pendingResponse: false, turnEndedAfterDelivery: false, actions: [] })),
      execute: vi.fn(async () => ({ thread: svcThread('th-fake') })),
      onDeliveryReceipt: vi.fn(async () => undefined),
      onTurnEnded: vi.fn(async () => undefined),
      markDispatched: vi.fn(async () => undefined),
      ...overrides,
    }
    return adapter
  }

  function svcThread(threadId: string, deliveries: CommentThread['deliveries'] = []): CommentThread {
    return {
      ...KEY,
      threadId,
      anchor: { kind: 'element', selector: '#a' },
      baseRevision: 'r1',
      body: 'b',
      author: 'user',
      state: 'open',
      replies: [],
      deliveries,
      activeDeliveryId: null,
      createdAt: 1,
    }
  }

  it('getAdapter 命中/未命中；execute key.sessionId 分叉 → ownership_mismatch 零调用；notifyChanged 抛错被吞', async () => {
    const svc = new CommentService()
    const adapter = makeFakeAdapter('file')
    svc.registerAdapter(adapter as never)
    expect(svc.getAdapter('file' as never)).toBe(adapter)
    expect(svc.getAdapter('plan-document' as never)).toBeUndefined()

    const mismatch = await svc.execute(SID, { type: 'add', key: { ...KEY, sessionId: 'other' }, anchor: { kind: 'element', selector: '#a' }, body: 'b' })
    expect('error' in mismatch && mismatch.error.code).toBe('ownership_mismatch')
    expect(adapter.execute).not.toHaveBeenCalled()

    // 状态变化触发广播，但广播回调抛错不影响事务结果
    const thread = svcThread('th-b')
    adapter.list = vi.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([thread])
    adapter.execute = vi.fn(async () => ({ thread }))
    svc.setOnChanged(() => {
      throw new Error('broadcast down')
    })
    const res = await svc.execute(SID, { type: 'add', key: KEY, anchor: { kind: 'element', selector: '#a' }, body: 'b' })
    expect('thread' in res).toBe(true)
  })

  it('list：adapter 抛错落 error（误带 code / 无 code 兜底 comments_store_corrupt）；带 key 只查目标 provider', async () => {
    const svc = new CommentService()
    const bad = makeFakeAdapter('plan-document', {
      list: vi.fn(async () => {
        throw Object.assign(new Error('disk gone'), { code: 'EACCES' })
      }),
    })
    svc.registerAdapter(bad as never)
    const res = await svc.list(SID)
    expect(res.error).toEqual({ code: 'EACCES', recover: expect.stringContaining('disk gone') })

    const svc2 = new CommentService()
    const plainBad = makeFakeAdapter('plan-document', {
      list: vi.fn(async () => {
        throw new Error('plain failure')
      }),
    })
    svc2.registerAdapter(plainBad as never)
    const res2 = await svc2.list(SID)
    expect(res2.error?.code).toBe('comments_store_corrupt')
    expect(res2.error?.recover).toContain('plain failure')

    const good = makeFakeAdapter('file', { list: vi.fn(async () => [svcThread('th-1')]) })
    svc2.registerAdapter(good as never)
    const keyed = await svc2.list(SID, KEY)
    expect(good.list).toHaveBeenCalledWith(SID, KEY)
    expect(good.view).toHaveBeenCalledTimes(1)
    expect(keyed.threads).toHaveLength(1)
  })

  it('execute 适配器抛错：词表内 code 透传；无 code 包装 comments_store_corrupt 并并入 errno', async () => {
    const svc = new CommentService()
    const coded = makeFakeAdapter('file', {
      execute: vi.fn(async () => {
        throw Object.assign(new Error('conflict detail'), { code: 'delivery_conflict' })
      }),
    })
    svc.registerAdapter(coded as never)
    const r1 = await svc.execute(SID, { type: 'deliver', key: KEY, threadId: 'th-1' })
    expect(r1).toEqual({ error: { code: 'delivery_conflict', recover: 'conflict detail' } })

    const errno = makeFakeAdapter('file', {
      execute: vi.fn(async () => {
        throw Object.assign(new Error('permission denied'), { errno: -13 })
      }),
    })
    const svc2 = new CommentService()
    svc2.registerAdapter(errno as never)
    const r2 = await svc2.execute(SID, { type: 'deliver', key: KEY, threadId: 'th-1' })
    expect('error' in r2 && r2.error.code).toBe('comments_store_corrupt')
    if ('error' in r2) expect(r2.error.recover).toContain('errno=-13')
  })

  it('markDispatched 队列步 reject 后释放队列（前序失败不阻断后续任务）', async () => {
    const svc = new CommentService()
    let calls = 0
    const adapter = makeFakeAdapter('file', {
      markDispatched: vi.fn(async () => {
        calls += 1
        if (calls === 1) throw new Error('write fail')
      }),
    })
    svc.registerAdapter(adapter as never)
    // 不先 await 第一条：第二条入队时前序链条仍在（覆盖 prev.catch 恢复路径）
    const p1 = svc.markDispatched('file' as never, SID, 'th-1', 'u-1')
    const p2 = svc.markDispatched('file' as never, SID, 'th-1', 'u-1')
    await expect(p1).rejects.toThrow('write fail')
    await expect(p2).resolves.toBeUndefined()
    expect(adapter.markDispatched).toHaveBeenCalledTimes(2)
    expect(adapter.markDispatched).toHaveBeenCalledWith(SID, 'th-1', 'u-1')
  })

  it('onDeliveryReceipt：adapter.get 抛错跳过并继续路由；全部未知 → ok:true 零写入（warn 留痕）', async () => {
    const svc = new CommentService()
    const throwing = makeFakeAdapter('plan-document', {
      get: vi.fn(async () => {
        throw new Error('store boom')
      }),
    })
    const thread = svcThread('th-1')
    const good = makeFakeAdapter('file', { get: vi.fn(async () => thread) })
    svc.registerAdapter(throwing as never)
    svc.registerAdapter(good as never)
    const receipt: DeliveryReceipt = { sessionId: SID, threadId: 'th-1', deliveryId: 'u-1', status: 'delivered' }
    const res = await svc.onDeliveryReceipt(receipt)
    expect(res).toEqual({ ok: true })
    expect(good.onDeliveryReceipt).toHaveBeenCalledWith(receipt)

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    try {
      const svc2 = new CommentService()
      svc2.registerAdapter(makeFakeAdapter('file', { get: vi.fn(async () => null) }) as never)
      const res2 = await svc2.onDeliveryReceipt(receipt)
      expect(res2).toEqual({ ok: true })
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('onSettledText：无标记早退；无 owner 记 warn 跳过；损坏 adapter 跳过、命中者收 delivered 回执', async () => {
    const svc = new CommentService()
    const adapter = makeFakeAdapter('file')
    svc.registerAdapter(adapter as never)
    await svc.onSettledText(SID, 'no marker text', 'delivered')
    expect(adapter.list).not.toHaveBeenCalled()

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    try {
      await svc.onSettledText(SID, `x ${commentDeliveryMarker('u-missing')} y`, 'delivered')
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }

    const svc2 = new CommentService()
    const broken = makeFakeAdapter('plan-document', {
      list: vi.fn(async () => {
        throw new Error('corrupt')
      }),
    })
    const ownerThread = svcThread('th-own', [{ deliveryId: 'u-own', status: 'accepted', at: 1 }])
    const owner = makeFakeAdapter('file', { list: vi.fn(async () => [ownerThread]) })
    svc2.registerAdapter(broken as never)
    svc2.registerAdapter(owner as never)
    await svc2.onSettledText(SID, `prefix ${commentDeliveryMarker('u-own')} suffix`, 'delivered', 'ok')
    expect(owner.onDeliveryReceipt).toHaveBeenCalledWith({
      sessionId: SID,
      threadId: 'th-own',
      deliveryId: 'u-own',
      status: 'delivered',
      reason: 'ok',
    })
  })

  it('onDeliveryRejected：owner 命中投 rejected 回执；无 owner 静默返回', async () => {
    const svc = new CommentService()
    const adapter = makeFakeAdapter('file', { list: vi.fn(async () => [svcThread('th-r', [{ deliveryId: 'u-r', status: 'accepted', at: 1 }])]) })
    svc.registerAdapter(adapter as never)
    await svc.onDeliveryRejected(SID, 'u-r', 'send failed')
    expect(adapter.onDeliveryReceipt).toHaveBeenCalledWith({
      sessionId: SID,
      threadId: 'th-r',
      deliveryId: 'u-r',
      status: 'rejected',
      reason: 'send failed',
    })

    const svc2 = new CommentService()
    const empty = makeFakeAdapter('file', { list: vi.fn(async () => []) })
    svc2.registerAdapter(empty as never)
    await svc2.onDeliveryRejected(SID, 'u-unknown', 'x')
    expect(empty.onDeliveryReceipt).not.toHaveBeenCalled()
  })

  it('onTurnEnded：单 adapter 抛错仅 warn，其余 adapter 照常执行', async () => {
    const svc = new CommentService()
    const failing = makeFakeAdapter('plan-document', {
      onTurnEnded: vi.fn(async () => {
        throw new Error('turn-end failed')
      }),
    })
    const ok = makeFakeAdapter('file')
    svc.registerAdapter(failing as never)
    svc.registerAdapter(ok as never)
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    try {
      await svc.onTurnEnded(SID)
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
    expect(ok.onTurnEnded).toHaveBeenCalledWith(SID)
  })
})
