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
    expect(adapter.view(cur).badgeKey).toBe('投递中')

    await adapter.onDeliveryReceipt({ sessionId: SID, threadId: thread.threadId, deliveryId, status: 'delivered' })
    cur = (await adapter.get(SID, thread.threadId))!
    expect(cur.state).toBe('applying')
    expect(adapter.view(cur).badgeKey).toBe('待响应')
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
    expect(adapter.view(cur).badgeKey).toBe('投递中')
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
    const adapter = new DesignCommentAdapter({
      dataDir: '/virtual',
      fs,
      sendDelivery: async (_sid, _content, deliveryId) => {
        order.push(`start:${deliveryId}`)
        await new Promise((r) => setTimeout(r, 0))
        order.push(`end:${deliveryId}`)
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
    // 下游发送在受理返回后异步完成（挂起不占死队列）：等发送落定再核对顺序
    for (let i = 0; i < 50 && order.length < 2; i++) await new Promise((r) => setTimeout(r, 2))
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

// 帮助确保类型在测试上下文中可用（CommentThread 未直接使用别名）
export type _Thread = CommentThread
