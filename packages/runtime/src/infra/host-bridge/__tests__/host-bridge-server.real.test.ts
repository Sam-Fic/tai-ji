/** @real-impl src/infra/host-bridge/server.ts */
import * as net from 'node:net'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createNdjsonDecoder,
  decodeBridgeFrame,
  encodeBridgeFrame,
  type BridgeFrame,
} from '@zhushanwen/extension-protocol/host-bridge'
import { HostBridgeServer } from '../server'
import { MethodRouter } from '../method-router'
import { PrincipalRegistry } from '../principal-registry'

type RawClient = {
  socket: net.Socket
  send(frame: BridgeFrame): void
  next(): Promise<BridgeFrame>
  frames: BridgeFrame[]
  closed: Promise<void>
  close(): void
}

function connectRaw(address: string): Promise<RawClient> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ path: address })
    const dec = createNdjsonDecoder()
    const frames: BridgeFrame[] = []
    const waiters: Array<(f: BridgeFrame) => void> = []
    socket.on('data', (chunk: Buffer) => {
      for (const line of dec.push(chunk)) {
        const f = decodeBridgeFrame(line)
        if (f === null) continue
        const w = waiters.shift()
        if (w !== undefined) w(f)
        else frames.push(f)
      }
    })
    const closed = new Promise<void>((res) => socket.once('close', () => res()))
    socket.once('connect', () => {
      resolve({
        socket,
        frames,
        closed,
        send: (frame) => socket.write(encodeBridgeFrame(frame) + '\n'),
        next: () =>
          frames.length > 0
            ? Promise.resolve(frames.shift() as BridgeFrame)
            : new Promise<BridgeFrame>((res) => waiters.push(res)),
        close: () => socket.destroy(),
      })
    })
    socket.once('error', reject)
  })
}

describe('HostBridgeServer (real UDS)', () => {
  let address: string
  let server: HostBridgeServer
  let registry: PrincipalRegistry
  let router: MethodRouter
  const clients: RawClient[] = []

  beforeEach(async () => {
    address = path.join(os.tmpdir(), `taiji-hb-${process.pid}-${randomBytes(4).toString('hex')}.sock`)
    registry = new PrincipalRegistry(address)
    router = new MethodRouter()
    server = new HostBridgeServer({
      address,
      registry,
      router,
      resolveIdentity: (binding) => ({
        ownerSessionId: binding.kind === 'main' ? (binding.resolveSessionId() ?? 's1') : binding.rootSessionId,
        callerSessionId: binding.kind === 'main' ? (binding.resolveSessionId() ?? 's1') : binding.callerSessionId,
        actor: binding.kind === 'main' ? { kind: 'main' } : { kind: 'subagent', subagentId: binding.subagentId, runId: binding.runId },
      }),
    })
    await server.listen()
  })

  afterEach(async () => {
    for (const c of clients.splice(0)) c.close()
    await server.close()
  })

  async function hello(processInstanceId: string, ticket: string): Promise<RawClient> {
    const c = await connectRaw(address)
    clients.push(c)
    c.send({ v: 1, type: 'hello', connectionId: `conn-${processInstanceId}`, runtimeEpoch: registry.runtimeEpoch, processInstanceId, ticket })
    return c
  }

  it('rejects bad tickets and negotiates features on valid hello', async () => {
    const main = registry.registerMain('p1', () => 's1')
    const bad = await hello('p1', 'wrong-ticket')
    await bad.closed
    expect(bad.frames).toHaveLength(0)

    const good = await hello('p1', main.ticket)
    const ok = await good.next()
    expect(ok.type).toBe('hello_ok')
    if (ok.type === 'hello_ok') expect(ok.features).toContain('artifact')
  })

  it('dispatches calls with identity, policy, business error passthrough and idempotency', async () => {
    const main = registry.registerMain('p1', () => 's1')
    let seenCtx: { owner: string; caller: string } | undefined
    router.register('artifact.register', {
      handle: async (params, ctx) => {
        seenCtx = { owner: ctx.ownerSessionId, caller: ctx.callerSessionId }
        return { echo: params }
      },
    })
    router.register('session.list', { handle: async () => ({ sessions: [] }) })
    router.register('artifact.comment_respond', {
      handle: async () => {
        throw Object.assign(new Error('cross'), { code: 'ownership_mismatch' })
      },
    })
    router.register('session.send', { handle: async (_p, ctx) => ({ key: ctx.idempotencyKey ?? null, n: Math.random() }) })

    const c = await hello('p1', main.ticket)
    await c.next()

    c.send({ v: 1, type: 'call', id: 'a1', method: 'artifact.register', params: { x: 1 } })
    const r1 = await c.next()
    expect(r1).toMatchObject({ type: 'result', id: 'a1', ok: true, value: { echo: { x: 1 } } })
    expect(seenCtx).toEqual({ owner: 's1', caller: 's1' })

    c.send({ v: 1, type: 'call', id: 'a2', method: 'nope.method', params: {} })
    expect(await c.next()).toMatchObject({ ok: false, error: { code: 'method_not_found' } })

    c.send({ v: 1, type: 'call', id: 'a3', method: 'artifact.comment_respond', params: {} })
    expect(await c.next()).toMatchObject({ ok: false, error: { code: 'ownership_mismatch' } })

    // subagent cannot call main-only method
    const child = registry.issueChild({ parentProcessInstanceId: 'p1', subagentId: 'sa-1', runId: 'r1' })
    const sc = await hello(child.processInstanceId, child.ticket)
    await sc.next()
    sc.send({ v: 1, type: 'call', id: 's1', method: 'session.list', params: {} })
    expect(await sc.next()).toMatchObject({ ok: false, error: { code: 'not_authorized' } })

    // idempotency: same key merges in-flight calls（并发同键只执行一次，结果一致）；
    // settle 后缓存删除（不永久占用）——顺序同键重放会重新执行，跨请求去重归业务层
    //（session.send 由 handler 按 idempotencyKey 回放首受理结果 / notifyId claim）。
    c.send({ v: 1, type: 'call', id: 'k1', method: 'session.send', params: {}, idempotencyKey: 'key-1' })
    const k1Promise = c.next()
    c.send({ v: 1, type: 'call', id: 'k2', method: 'session.send', params: {}, idempotencyKey: 'key-1' })
    const k2 = await c.next()
    const k1 = await k1Promise
    expect(k1).toMatchObject({ ok: true })
    expect(k2).toMatchObject({ ok: true })
    if (k1.type === 'result' && k1.ok && k2.type === 'result' && k2.ok) expect(k2.value).toEqual(k1.value)
  })

  it('MF-7 round2: fractional generation rejected and does not poison the monotonic gate', async () => {
    const main = registry.registerMain('p-frac', () => 's1')
    const c = await hello('p-frac', main.ticket)
    await c.next()
    const callPromise = server.callPi('p-frac', 'models.refresh', {})
    await Promise.resolve()
    // 1.5 被拒绝（非整数）→ ready 不置、call 帧不下发
    c.send({ v: 1, type: 'event', stream: 'host.lifecycle', payload: { type: 'handlers_ready', sessionId: 's1', generation: 1.5 } })
    await Promise.resolve()
    expect(c.frames).toHaveLength(0)
    // 随后的正常整数 1 正常生效（小数未污染单调水位）
    c.send({ v: 1, type: 'event', stream: 'host.lifecycle', payload: { type: 'handlers_ready', sessionId: 's1', generation: 1 } })
    const call = await c.next()
    expect(call).toMatchObject({ type: 'call', method: 'models.refresh' })
    if (call.type === 'call') c.send({ v: 1, type: 'result', id: call.id, ok: true, value: {} })
    await expect(callPromise).resolves.toEqual({})
    // unready 清当前态后，旧代际重放（≤ 水位）不复活 ready
    c.send({ v: 1, type: 'event', stream: 'host.lifecycle', payload: { type: 'handlers_unready' } })
    c.send({ v: 1, type: 'event', stream: 'host.lifecycle', payload: { type: 'handlers_ready', sessionId: 's1', generation: 1 } })
    const replay = server.callPi('p-frac', 'models.refresh', {})
    const replayState = await Promise.race([replay.then(() => 'settled'), Promise.resolve('pending')])
    expect(replayState).toBe('pending')
    c.send({ v: 1, type: 'event', stream: 'host.lifecycle', payload: { type: 'handlers_ready', sessionId: 's1', generation: 2 } })
    const call3 = await c.next()
    if (call3.type === 'call') c.send({ v: 1, type: 'result', id: call3.id, ok: true, value: {} })
    await expect(replay).resolves.toEqual({})
  })

  it('waits for handlers_ready event-driven before calling pi and settles disconnect as unknown', async () => {
    const main = registry.registerMain('p1', () => 's1')
    const c = await hello('p1', main.ticket)
    await c.next()

    // callPi waits (no timeout) until handlers_ready event arrives
    const callPromise = server.callPi('p1', 'models.refresh', {})
    // 未收到 handlers_ready 前调用挂起（无超时）——以微任务竞态判定仍未结算
    const state = await Promise.race([callPromise.then(() => 'settled'), Promise.resolve('pending')])
    expect(state).toBe('pending')
    expect(c.frames).toHaveLength(0)
    c.send({ v: 1, type: 'event', stream: 'host.lifecycle', payload: { type: 'handlers_ready', sessionId: 's1', generation: 1 } })
    const call = await c.next()
    expect(call).toMatchObject({ type: 'call', method: 'models.refresh' })
    if (call.type === 'call') c.send({ v: 1, type: 'result', id: call.id, ok: true, value: { refreshed: true } })
    await expect(callPromise).resolves.toEqual({ refreshed: true })

    // disconnect with in-flight call → transport_closed / unknown
    const pending = server.callPi('p1', 'models.refresh', {})
    const call2 = await c.next()
    expect(call2.type).toBe('call')
    c.close()
    await expect(pending).rejects.toMatchObject({ code: 'transport_closed', outcome: 'unknown' })
  })

  it('replaces old connection for same principal and revokes subtree on process exit', async () => {
    const main = registry.registerMain('p1', () => 's1')
    const first = await hello('p1', main.ticket)
    await first.next()
    const second = await hello('p1', main.ticket)
    await second.next()
    await first.closed
    expect(server.connectionOf('p1')?.connectionId).toBe('conn-p1')

    const child = registry.issueChild({ parentProcessInstanceId: 'p1', subagentId: 'sa-1', runId: 'r1' })
    const sc = await hello(child.processInstanceId, child.ticket)
    await sc.next()
    expect(server.revoke('p1')).toHaveLength(2)
    await second.closed
    await sc.closed
    expect(server.connectionOf('p1')).toBeUndefined()
    expect(fs.existsSync(address)).toBe(true)
  })
})
