import { describe, expect, it, vi } from 'vitest'
import type { BridgeCallContext } from '@zhushanwen/extension-protocol/host-bridge'
import { MethodRouter } from '../method-router'
import { PrincipalRegistry } from '../principal-registry'
import { HostDialogQueue, type DialogTask } from '../dialog-queue'

function ctx(overrides: Partial<BridgeCallContext> = {}): BridgeCallContext {
  return {
    principal: { kind: 'main', processInstanceId: 'p1', runtimeEpoch: 'e' },
    processInstanceId: 'p1',
    ownerSessionId: 's1',
    callerSessionId: 's1',
    actor: { kind: 'main' },
    signal: new AbortController().signal,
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

    // idempotent replay returns same settled result, handler called once
    let calls = 0
    router.register('session.send', { handle: async () => ({ messageId: 'm1', accepted: true, willNotify: false, n: ++calls }) })
    const a = await router.dispatch('session.send', {}, { ...ctx(), idempotencyKey: 'same' })
    const b = await router.dispatch('session.send', {}, { ...ctx(), idempotencyKey: 'same' })
    expect(a).toEqual(b)
    expect(calls).toBe(1)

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
})
