import { describe, it, expect } from 'vitest'
import {
  commentDeliveryMarker,
  parseCommentDeliveryId,
  type ArtifactKey,
  type CommentThread,
} from '@zhushanwen/extension-protocol'
import { DesignCommentAdapter } from '../services/comment/adapters/design/adapter'
import type { CommentsFs } from '../services/comment/adapters/design/store'
import { CommentService } from '../services/comment/comment-service'

class MemCommentsFs implements CommentsFs {
  files = new Map<string, string>()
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
