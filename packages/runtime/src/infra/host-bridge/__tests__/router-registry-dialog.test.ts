import { describe, expect, it, vi } from 'vitest'
import type { BridgeCallContext } from '@zhushanwen/extension-protocol/host-bridge'
import { MethodRouter } from '../method-router'
import { PrincipalRegistry } from '../principal-registry'
import { HostDialogQueue, type DialogTask } from '../../../services/host-dialog-queue'

function ctx(overrides: Partial<BridgeCallContext> = {}): BridgeCallContext {
  return {
    principal: { kind: 'main', processInstanceId: 'p1', runtimeEpoch: 'e' },
    processInstanceId: 'p1',
    ownerSessionId: 's1',
    callerSessionId: 's1',
    actor: { kind: 'main' },
    signal: new AbortController().signal,
    features: ['artifact', 'canvas', 'session-manager', 'workflow-control', 'ui-dialog', 'commands', 'child-bootstrap'],
    ...overrides,
  }
}

describe('MethodRouter', () => {
  it('enforces closed method set, main-only policy, idempotency and passthrough error codes', async () => {
    const router = new MethodRouter()
    const handler = vi.fn(async (params: unknown) => ({ echo: params }))
    router.register('artifact.register', { handle: handler })
    router.register('session.delete', { handle: async () => ({ deleted: true }) })

    const missing = await router.dispatch('nope.method', {}, ctx())
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error.code).toBe('method_not_found')

    const subCtx = ctx({ principal: { kind: 'subagent', processInstanceId: 'c1', runtimeEpoch: 'e', rootProcessInstanceId: 'p1', parentProcessInstanceId: 'p1', rootSessionId: 's1', subagentId: 'sa-1', runId: 'r1', depth: 1 } })
    const denied = await router.dispatch('session.delete', {}, { ...subCtx, idempotencyKey: 'k' })
    expect(denied.ok).toBe(false)
    if (!denied.ok) expect(denied.error.code).toBe('not_authorized')

    const noKey = await router.dispatch('session.delete', {}, ctx())
    expect(noKey.ok).toBe(false)
    if (!noKey.ok) expect(noKey.error.code).toBe('invalid_params')

    // MF-11 幂等生命周期：并发同键合并在途 promise（handler 执行一次）；settle 后解除
    // 缓存——顺序重放真实重执行（跨请求幂等归业务服务按确定性条目 id 判重，失败不缓存）。
    let calls = 0
    router.register('session.send', { handle: async () => ({ messageId: 'm1', accepted: true, willNotify: false, n: ++calls }) })
    const gate = new Promise<void>((r) => setTimeout(r, 0))
    const a = router.dispatch('session.send', {}, { ...ctx(), idempotencyKey: 'same' })
    const b = router.dispatch('session.send', {}, { ...ctx(), idempotencyKey: 'same' })
    await gate
    expect(a).toEqual(b)
    expect(calls).toBe(1)
    await a
    await b
    // settle 后缓存已解除：顺序重放 = 真实重执行
    const c = await router.dispatch('session.send', {}, { ...ctx(), idempotencyKey: 'same' })
    expect(calls).toBe(2)
    // purgeProcess：主体撤销/断连清同前缀条目（返回清理数）
    router.register('session.send', { handle: async () => { calls++; return {} } })
    void router.dispatch('session.send', {}, { ...ctx({ processInstanceId: 'p1' }), idempotencyKey: 'held' })
    void router.dispatch('session.send', {}, { ...ctx({ processInstanceId: 'p9' }), idempotencyKey: 'held' })
    expect(router.purgeProcess('p1')).toBe(1)
    expect(router.purgeProcess('p1')).toBe(0) // 幂等
    expect(router.purgeProcess('p9')).toBe(1)

    // business error code passthrough (not flattened to invalid_params)
    router.register('artifact.comment_respond', {
      handle: async () => {
        throw Object.assign(new Error('cross-session'), { code: 'ownership_mismatch' })
      },
    })
    const err = await router.dispatch('artifact.comment_respond', {}, ctx())
    expect(err.ok).toBe(false)
    if (!err.ok) expect(err.error.code).toBe('ownership_mismatch')
  })
})

describe('PrincipalRegistry', () => {
  it('issues per-process tickets, authenticates, issues delegated child bootstrap and revokes trees', () => {
    const reg = new PrincipalRegistry('/tmp/x.sock')
    const main = reg.registerMain('p1', () => 's1')
    expect(reg.authenticate('p1', main.ticket, reg.runtimeEpoch)?.kind).toBe('main')
    expect(reg.authenticate('p1', 'wrong', reg.runtimeEpoch)).toBeUndefined()
    expect(reg.authenticate('p1', main.ticket, 'other-epoch')).toBeUndefined()

    const child = reg.issueChild({ parentProcessInstanceId: 'p1', subagentId: 'sa-1', runId: 'r1' })
    expect(child.ticket).not.toBe(main.ticket)
    expect(child.depth).toBe(1)
    expect(child.rootSessionId).toBe('s1')
    const grand = reg.issueChild({ parentProcessInstanceId: child.processInstanceId, subagentId: 'sa-2', runId: 'r2' })
    expect(grand.depth).toBe(2)
    expect(reg.authenticate(grand.processInstanceId, grand.ticket, reg.runtimeEpoch)?.kind).toBe('subagent')

    // cross-root issuance rejected
    expect(() =>
      reg.issueChild({ parentProcessInstanceId: child.processInstanceId, rootSessionId: 'other', subagentId: 'x', runId: 'y' }),
    ).toThrow()

    expect(reg.revoke('p1').sort()).toEqual(['p1', child.processInstanceId, grand.processInstanceId].sort())
    expect(reg.size).toBe(0)
  })
})

describe('HostDialogQueue', () => {
  it('serializes true dialogs per root, cancels by origin without touching siblings', async () => {
    const queue = new HostDialogQueue()
    const shown: string[] = []
    const resolvers = new Map<string, (v: unknown) => void>()
    const task = (requestId: string, origin: string, root = 's1'): DialogTask => ({
      requestId,
      rootSessionId: root,
      originProcessInstanceId: origin,
      actor: { kind: 'main' },
      method: 'ui.select',
      payload: {},
      signal: new AbortController().signal,
      present: () => {
        shown.push(requestId)
        return new Promise((resolve) => resolvers.set(requestId, resolve))
      },
    })
    const p1 = queue.enqueue(task('r1', 'main'))
    const p2 = queue.enqueue(task('r2', 'child-a'))
    const p3 = queue.enqueue(task('r3', 'child-b'))
    expect(shown).toEqual(['r1'])
    expect(queue.currentOf('s1')).toBe('r1')
    expect(queue.sizeOf('s1')).toBe(3)

    // child-a queued: cancel removes without presenting
    expect(queue.cancelByOrigin('child-a')).toBe(1)
    await expect(p2).rejects.toMatchObject({ code: 'cancelled', outcome: 'not_sent' })
    expect(shown).toEqual(['r1'])

    resolvers.get('r1')?.('ok')
    await expect(p1).resolves.toBe('ok')
    expect(shown).toEqual(['r1', 'r3'])
    resolvers.get('r3')?.('done')
    await expect(p3).resolves.toBe('done')
    expect(queue.sizeOf('s1')).toBe(0)
  })

  // MF-10 双向互斥：旧链展示期（外部占位）挡住 bridge pump；占位释放（旧链摘除）后推进。
  it('external hold blocks the bridge pump; release resumes it (legacy → bridge direction)', async () => {
    const queue = new HostDialogQueue()
    const shown: string[] = []
    const releaseExternal = queue.occupyExternal('s1', 'legacy-req-1')
    const promise = queue.enqueue({
      requestId: 'hb-1',
      rootSessionId: 's1',
      originProcessInstanceId: 'main',
      actor: { kind: 'main' },
      method: 'ui.select',
      payload: {},
      signal: new AbortController().signal,
      present: async () => {
        shown.push('hb-1')
        return 'answered'
      },
    })
    await Promise.resolve()
    expect(shown).toEqual([])
    expect(queue.busyOf('s1')).toBe(true)
    releaseExternal()
    await expect(promise).resolves.toBe('answered')
    expect(shown).toEqual(['hb-1'])
    expect(queue.busyOf('s1')).toBe(false)
  })

  // MF-10 双向互斥：bridge current 在场时 root 忙，root 空闲边沿（onRootFree）只在
  // current 让位且队列清空后触发（旧链挂起 dialog 的补投唤醒源）。
  it('onRootFree fires only after current yields and the queue drains (bridge → legacy direction)', async () => {
    const queue = new HostDialogQueue()
    const freeEvents: string[] = []
    let resolvePresent: ((v: unknown) => void) | undefined
    queue.onRootFree('s1', () => freeEvents.push('free'))
    const promise = queue.enqueue({
      requestId: 'hb-1',
      rootSessionId: 's1',
      originProcessInstanceId: 'main',
      actor: { kind: 'main' },
      method: 'ui.select',
      payload: {},
      signal: new AbortController().signal,
      present: () => new Promise((resolve) => { resolvePresent = resolve }),
    })
    await Promise.resolve()
    expect(freeEvents).toEqual([])
    resolvePresent?.('ok')
    await expect(promise).resolves.toBe('ok')
    await Promise.resolve()
    // 持续边沿订阅：current 让位后的每次空闲均触发（≥1；消费者按需消费）
    expect(freeEvents.length).toBeGreaterThanOrEqual(1)
  })

  it('release is idempotent and wakes mutual-exclusion waiters', async () => {
    const queue = new HostDialogQueue()
    const shown: string[] = []
    const release = queue.occupyExternal('s1', 'legacy-1')
    const promise = queue.enqueue({
      requestId: 'hb-1',
      rootSessionId: 's1',
      originProcessInstanceId: 'main',
      actor: { kind: 'main' },
      method: 'ui.select',
      payload: {},
      signal: new AbortController().signal,
      present: async () => {
        shown.push('hb-1')
        return 'ok'
      },
    })
    await Promise.resolve()
    expect(shown).toEqual([])
    release()
    release() // 幂等释放（计数不重复回落）
    await expect(promise).resolves.toBe('ok')
    expect(queue.externalCountOf('s1')).toBe(0)
  })
})

describe('MF-6 票据归属越权（issueChild root 权威派生）', () => {
  it('main 父主体 payload 伪造他人 rootSessionId → not_authorized；省略/相等 → 继承权威值', () => {
    const registry = new PrincipalRegistry('/tmp/hb-test.sock')
    const main = registry.registerMain('main-1', () => 'root-A')
    // 伪造他人 root → 拒绝
    expect(() =>
      registry.issueChild({ parentProcessInstanceId: 'main-1', subagentId: 'sa-1', runId: 'r1', rootSessionId: 'root-B' }),
    ).toThrowError(/mismatch|not_authorized/i)
    // 省略 → 权威继承
    const grant = registry.issueChild({ parentProcessInstanceId: 'main-1', subagentId: 'sa-2', runId: 'r2' })
    expect(grant.rootSessionId).toBe('root-A')
    // 相等值 → 放行（幂等声明）
    const grant2 = registry.issueChild({ parentProcessInstanceId: 'main-1', subagentId: 'sa-3', runId: 'r3', rootSessionId: 'root-A' })
    expect(grant2.rootSessionId).toBe('root-A')
    void main
  })

  it('subagent 父主体 rootSessionId 不等 → not_authorized（既有约束保持）', () => {
    const registry = new PrincipalRegistry('/tmp/hb-test.sock')
    registry.registerMain('main-1', () => 'root-A')
    const parent = registry.issueChild({ parentProcessInstanceId: 'main-1', subagentId: 'sa-p', runId: 'rp' })
    expect(() =>
      registry.issueChild({
        parentProcessInstanceId: parent.processInstanceId,
        subagentId: 'sa-c',
        runId: 'rc',
        rootSessionId: 'root-B',
      }),
    ).toThrowError(/different root/i)
  })
})
