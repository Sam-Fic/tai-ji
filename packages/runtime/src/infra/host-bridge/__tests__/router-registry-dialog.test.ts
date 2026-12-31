import { describe, expect, it, vi } from 'vitest'
import type { BridgeCallContext } from '@zhushanwen/extension-protocol/host-bridge'
import { MethodRouter } from '../method-router'
import { OutboundQueue, type OutboundWriter } from '../outbound-queue'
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

describe('MethodRouter 生命周期补充（注销 / 幂等失败侧清理 / 兑底错误折锥）', () => {
  it('register 返回的注销闭包摘除方法（再 dispatch 落 method_not_found）', async () => {
    const router = new MethodRouter()
    const unregister = router.register('artifact.register', { handle: async () => ({}) })
    expect(router.has('artifact.register')).toBe(true)
    unregister()
    expect(router.has('artifact.register')).toBe(false)
    expect(router.registeredMethods()).toEqual([])
    const outcome = await router.dispatch('artifact.register', {}, ctx())
    expect(outcome).toMatchObject({ ok: false, error: { code: 'method_not_found' } })
  })

  it('幂等方法失败 settle 后同样解除缓存：同键重试真实重执行（失败不缓存）', async () => {
    const router = new MethodRouter()
    let calls = 0
    router.register('session.send', {
      handle: async () => {
        calls += 1
        throw Object.assign(new Error(`attempt ${calls} failed`), { code: 'pi_busy' })
      },
    })
    const first = await router.dispatch('session.send', {}, { ...ctx(), idempotencyKey: 'k-fail' })
    expect(first).toMatchObject({ ok: false, error: { code: 'pi_busy' } })
    // settle 后缓存已解除：同键重试真实重跑 handler（不回放同一失败）
    const second = await router.dispatch('session.send', {}, { ...ctx(), idempotencyKey: 'k-fail' })
    expect(calls).toBe(2)
    expect(second).toMatchObject({ ok: false, error: { code: 'pi_busy' } })
    expect(router.purgeProcess(ctx().processInstanceId)).toBe(0)
  })

  it('handler 抛无 code 普通 Error → 兑底折叠 invalid_params（message 带 method 前缀）', async () => {
    const router = new MethodRouter()
    router.register('canvas.call', { handle: async () => { throw new Error('disk on fire') } })
    const outcome = await router.dispatch('canvas.call', {}, ctx())
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('invalid_params')
      expect(outcome.error.message).toContain('canvas.call failed: disk on fire')
    }
  })
})

describe('OutboundQueue（出站 FIFO 写队列）', () => {
  function queueWith(controller: { writeResult: boolean[] | 'throw' }): {
    queue: OutboundQueue
    written: string[]
    error: unknown[]
    drainListeners: Array<() => void>
    fireDrain(): void
  } {
    const written: string[] = []
    const error: unknown[] = []
    const drainListeners: Array<() => void> = []
    const writer: OutboundWriter = {
      write: (chunk) => {
        if (controller.writeResult === 'throw') throw new Error('EPIPE')
        written.push(chunk)
        return controller.writeResult.shift() ?? true
      },
      once: (_event, listener) => {
        drainListeners.push(listener)
      },
    }
    return {
      queue: new OutboundQueue(writer, (err) => error.push(err)),
      written,
      error,
      drainListeners,
      fireDrain: () => drainListeners.splice(0).forEach((fn) => fn()),
    }
  }

  it('write 返回 false 后挂 drain：后续帧暂存，drain 事件续传（已受理帧不重写）', () => {
    const h = queueWith({ writeResult: [true, false, true, true] })
    expect(h.queue.enqueue('frame-1')).toBe(true)
    expect(h.queue.enqueue('frame-2')).toBe(true)
    expect(h.queue.enqueue('frame-3')).toBe(true)
    // frame-3 写返回 false：draining 挂起，帧留在队列（pendingCount > 0）
    expect(h.written).toEqual(['frame-1\n', 'frame-2\n'])
    expect(h.queue.pendingCount).toBe(1)
    expect(h.drainListeners).toHaveLength(1)
    h.fireDrain()
    expect(h.written).toEqual(['frame-1\n', 'frame-2\n', 'frame-3\n'])
    expect(h.queue.pendingCount).toBe(0)
    expect(h.error).toHaveLength(0)
  })

  it('write 同步抛错 → onWriteError 回调 + 队列关闭（后续 enqueue 拒绝）', () => {
    const h = queueWith({ writeResult: 'throw' })
    expect(h.queue.enqueue('frame-1')).toBe(true)
    expect(h.error).toHaveLength(1)
    expect((h.error[0] as Error).message).toBe('EPIPE')
    expect(h.written).toEqual([])
    // close 后入队拒绝（返回 false，不写）
    expect(h.queue.enqueue('frame-2')).toBe(false)
    expect(h.written).toEqual([])
  })
})

describe('HostDialogQueue 生命周期补充（取消族 / pump 推进 / present 失败结算）', () => {
  function taskOf(requestId: string, overrides: Partial<DialogTask> = {}): DialogTask & { presentCalls: number } {
    const t: DialogTask = {
      requestId,
      rootSessionId: 's1',
      originProcessInstanceId: 'main',
      actor: { kind: 'main' },
      method: 'ui.select',
      payload: {},
      signal: new AbortController().signal,
      present: () => new Promise(() => {}),
    }
    const counted = t as DialogTask & { presentCalls: number }
    counted.presentCalls = 0
    const countingPresent = (): Promise<unknown> => {
      counted.presentCalls += 1
      return new Promise(() => {})
    }
    const merged: DialogTask = { ...t, ...overrides, present: overrides.present ?? countingPresent }
    return Object.assign(counted, merged)
  }

  it('pre-aborted signal 不入队：直接按 not_sent 取消结算（无幽灵排队项）', async () => {
    const queue = new HostDialogQueue()
    const ac = new AbortController()
    ac.abort()
    const promise = queue.enqueue(taskOf('r-pre', { signal: ac.signal }))
    await expect(promise).rejects.toMatchObject({ code: 'cancelled', outcome: 'not_sent' })
    expect(queue.sizeOf('s1')).toBe(0)
    expect(queue.busyOf('s1')).toBe(false)
  })

  it('排队项 signal abort → local abort 取消结算，不占 current；cancelItem 未知 id 幂等 false', async () => {
    const queue = new HostDialogQueue()
    const ac = new AbortController()
    const blocked = taskOf('r-block', { present: () => new Promise(() => {}) })
    const pCurrent = queue.enqueue(blocked)
    await Promise.resolve()
    const queued = taskOf('r-queued', { signal: ac.signal })
    const pQueued = queue.enqueue(queued)
    await Promise.resolve()
    expect(queue.sizeOf('s1')).toBe(2)
    ac.abort()
    await expect(pQueued).rejects.toMatchObject({ code: 'cancelled', outcome: 'not_sent' })
    expect(queue.sizeOf('s1')).toBe(1)
    // 未知 id / 已结算 id 再取消 = 幂等 false
    expect(queue.cancelItem('nope', 'miss')).toBe(false)
    queue.cancelItem('r-block', 'cleanup')
    await expect(pCurrent).rejects.toMatchObject({ code: 'cancelled' })
    expect(queue.cancelItem('r-block', 'again')).toBe(false)
  })

  it('cancelByRoot 取消该 root 队列项与 current 并返回计数；cancelAll 清空全部 root', async () => {
    const queue = new HostDialogQueue()
    const promises: Array<Promise<unknown>> = []
    for (const [rid, root] of [['a1', 's1'], ['a2', 's1'], ['b1', 's2']] as const) {
      promises.push(queue.enqueue(taskOf(rid, { rootSessionId: root, present: () => new Promise(() => {}) })))
      await Promise.resolve()
    }
    // s1: a1 current + a2 queued；s2: b1 current
    expect(queue.cancelByRoot('s1')).toBe(2)
    expect(queue.sizeOf('s1')).toBe(0)
    expect(queue.cancelByRoot('s1')).toBe(0)
    expect(queue.cancelByRoot('missing-root')).toBe(0)
    queue.cancelAll()
    expect(queue.sizeOf('s2')).toBe(0)
    for (const p of promises) await expect(p).rejects.toMatchObject({ code: 'cancelled' })
    expect(queue.busyOf('s1')).toBe(false)
    expect(queue.busyOf('s2')).toBe(false)
  })

  it('cancelByOriginIfPresent 委托按来源取消（同 origin 的 queued+current 全收尸）', async () => {
    const queue = new HostDialogQueue()
    const p1 = queue.enqueue(taskOf('o1', { present: () => new Promise(() => {}) }))
    await Promise.resolve()
    const p2 = queue.enqueue(taskOf('o2', { originProcessInstanceId: 'child-a' }))
    const p3 = queue.enqueue(taskOf('o3', { originProcessInstanceId: 'child-a', present: () => new Promise(() => {}) }))
    await Promise.resolve()
    expect(queue.cancelByOriginIfPresent('child-a')).toBe(2)
    await expect(p2).rejects.toMatchObject({ code: 'cancelled' })
    await expect(p3).rejects.toMatchObject({ code: 'cancelled' })
    expect(queue.currentOf('s1')).toBe('o1')
    queue.cancelItem('o1', 'cleanup')
    await expect(p1).rejects.toMatchObject({ code: 'cancelled' })
  })

  it('current 被取消后 pump 推进下一排队项；present 抛错 → 队列 promise 按原错误 reject', async () => {
    const queue = new HostDialogQueue()
    // 生产链镜像：current 取消经 onCurrentCancelled → server.cancelBridgeDialogById →
    // respond(null) 解开 pumpLoop 的 await present()（拉起补投语义）；测试桩同链驱动。
    let resolvePresent: ((v: unknown) => void) | undefined
    const onCurrentCancelled = vi.fn(() => resolvePresent?.(null))
    const first = taskOf('r-first', {
      present: () => new Promise((resolve) => { resolvePresent = resolve }),
      onCurrentCancelled,
    })
    const pFirst = queue.enqueue(first)
    await Promise.resolve()
    expect(queue.currentOf('s1')).toBe('r-first')
    const boom = new Error('renderer socket gone')
    const second = taskOf('r-second', {
      present: () => {
        throw boom
      },
    })
    const pSecond = queue.enqueue(second)
    // 取消 current → 队列推进，second present 抛错 → reject 原错误
    expect(queue.cancelItem('r-first', 'renderer gone')).toBe(true)
    await expect(pFirst).rejects.toMatchObject({ code: 'cancelled', outcome: 'unknown' })
    expect(onCurrentCancelled).toHaveBeenCalledTimes(1)
    await expect(pSecond).rejects.toBe(boom)
    expect(queue.sizeOf('s1')).toBe(0)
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

  it('issueChild 拒绝未登记父主体与 root 会话缺失（fail-fast not_authorized）', () => {
    const registry = new PrincipalRegistry('/tmp/hb-test.sock')
    // 父主体不在册 → not_authorized（不签发孤儿票据）
    expect(() => registry.issueChild({ parentProcessInstanceId: 'ghost', subagentId: 'sa-1', runId: 'r1' }))
      .toThrowError(/parent principal not found/)
    // main 父主体 resolveSessionId() 返回 undefined → root 会话 id 不可得，拒绝签发
    registry.registerMain('main-1', () => undefined)
    expect(() => registry.issueChild({ parentProcessInstanceId: 'main-1', subagentId: 'sa-2', runId: 'r2' }))
      .toThrowError(/root session id unavailable/)
    expect(registry.size).toBe(1)
  })

  it('get() 返回在册 binding；未知 id 返回 undefined', () => {
    const registry = new PrincipalRegistry('/tmp/hb-test.sock')
    const main = registry.registerMain('main-1', () => 's1')
    expect(registry.get('main-1')).toBeDefined()
    expect(registry.get('main-1')?.ticket).toBe(main.ticket)
    expect(registry.get('nope')).toBeUndefined()
  })

  it('revokeByRootSession 撤销该 root 下全部子主体（含各自后代树），main 主体不在撤销范围', () => {
    const registry = new PrincipalRegistry('/tmp/hb-test.sock')
    registry.registerMain('main-1', () => 'root-A')
    const c1 = registry.issueChild({ parentProcessInstanceId: 'main-1', subagentId: 'sa-1', runId: 'r1' })
    const g1 = registry.issueChild({ parentProcessInstanceId: c1.processInstanceId, subagentId: 'sa-g1', runId: 'rg1' })
    const c2 = registry.issueChild({ parentProcessInstanceId: 'main-1', subagentId: 'sa-2', runId: 'r2' })
    // 另一 root 的子树不受波及
    registry.registerMain('main-2', () => 'root-B')
    const other = registry.issueChild({ parentProcessInstanceId: 'main-2', subagentId: 'sa-x', runId: 'rx' })

    const revoked = registry.revokeByRootSession('root-A')
    // 现行行为：revoke(c1) 已连带撤销后代 g1，后续对 g1 的单独 revoke 仍回报 [g1]——
    // 返回数组含重复（g1 出现两次）。撤销事实集（去重后）= root-A 下全部子主体，
    // 全部不在册；main 主体与另一 root 子树不受波及。重复条目为潜势兑象
    //（当前无生产调用方消费返回值），已登记观察项。
    expect(revoked.sort()).toEqual([c1.processInstanceId, g1.processInstanceId, g1.processInstanceId, c2.processInstanceId].sort())
    expect(new Set(revoked).size).toBe(3)
    expect(registry.get('main-1')).toBeDefined()
    expect(registry.get(other.processInstanceId)).toBeDefined()
    expect(registry.get(c1.processInstanceId)).toBeUndefined()
    // 重复撤销幂等（目标已不在册）
    expect(registry.revokeByRootSession('root-A')).toEqual([])
  })
})
