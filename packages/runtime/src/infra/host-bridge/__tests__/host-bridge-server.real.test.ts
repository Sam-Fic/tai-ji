/** @real-impl src/infra/host-bridge/server.ts */
import * as net from 'node:net'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

  it('exposes runtimeEpoch / endpointAddress getters mirroring registry and listen address', () => {
    expect(server.runtimeEpoch).toBe(registry.runtimeEpoch)
    expect(server.endpointAddress).toBe(address)
  })

  it('listen() cleans a dead endpoint residue and refuses a live listener', async () => {
    // beforeEach 已 listen（活 socket 占住地址）：先 close 移除，再落一个无监听者的死残留文件
    await server.close()
    fs.writeFileSync(address, 'stale-residue')
    await server.listen()
    expect(fs.existsSync(address)).toBe(true)
    const main = registry.registerMain('p-residue', () => 's1')
    const c = await hello('p-residue', main.ticket)
    await expect(c.next()).resolves.toMatchObject({ type: 'hello_ok' })
    await server.close()

    // 活监听者：另一个真实 listener 占住同地址 → probe 通 → listen() fail-fast 拒绝
    const live = net.createServer(() => {})
    await new Promise<void>((resolve) => live.listen(address, () => resolve()))
    try {
      await expect(server.listen()).rejects.toThrow(/already has a live listener/)
    } finally {
      await new Promise<void>((resolve) => live.close(() => resolve()))
    }
  })

  it('close() removes the unix socket file (endpoint residue cleanup)', async () => {
    const main = registry.registerMain('p-close', () => 's1')
    const c = await hello('p-close', main.ticket)
    await c.next()
    expect(fs.existsSync(address)).toBe(true)
    await server.close()
    expect(fs.existsSync(address)).toBe(false)
  })

  it('queues frames arriving before hello and dispatches them after authentication', async () => {
    const main = registry.registerMain('p-early', () => 's1')
    router.register('echo.early', { handle: async (params) => ({ echo: params }) })
    const c = await connectRaw(address)
    clients.push(c)
    // hello 之前先发 call 帧：未认证帧暂存，认证后按序消费
    c.send({ v: 1, type: 'call', id: 'early-1', method: 'echo.early', params: { n: 1 } })
    c.send({ v: 1, type: 'hello', connectionId: 'conn-early', runtimeEpoch: registry.runtimeEpoch, processInstanceId: 'p-early', ticket: main.ticket })
    const helloOk = await c.next()
    expect(helloOk.type).toBe('hello_ok')
    const result = await c.next()
    expect(result).toMatchObject({ type: 'result', id: 'early-1', ok: true, value: { echo: { n: 1 } } })
  })

  it('drops hello frames with a mismatched protocol version at the decoder (connection stays open, no negotiation)', async () => {
    const c = await connectRaw(address)
    clients.push(c)
    // decodeBridgeFrame 在协议层强制 v === HOST_BRIDGE_PROTOCOL_VERSION：版本不匹配帧
    // 解码即丢弃，server 侧版本不匹配分支被上游守卫（server.handleHello 的同款检查为纵深防御）
    c.send({ v: 999, type: 'hello', connectionId: 'conn-badv', runtimeEpoch: registry.runtimeEpoch, processInstanceId: 'p-badv', ticket: 't' })
    await Promise.resolve()
    expect(c.frames).toHaveLength(0)
    // 连接未被误杀（后续合法 hello 仍可认证）
    const main = registry.registerMain('p-badv-retry', () => 's1')
    c.send({ v: 1, type: 'hello', connectionId: 'conn-retry', runtimeEpoch: registry.runtimeEpoch, processInstanceId: 'p-badv-retry', ticket: main.ticket })
    await expect(c.next()).resolves.toMatchObject({ type: 'hello_ok' })
  })

  it('rejects runtime→pi call with the pi-side error code and outcome=answered', async () => {
    const main = registry.registerMain('p-err', () => 's1')
    const c = await hello('p-err', main.ticket)
    await c.next()
    c.send({ v: 1, type: 'event', stream: 'host.lifecycle', payload: { type: 'handlers_ready', sessionId: 's1', generation: 1 } })
    const pending = server.callPi('p-err', 'models.refresh', {})
    const call = await c.next()
    expect(call.type).toBe('call')
    c.send({ v: 1, type: 'result', id: (call as { id: string }).id, ok: false, error: { code: 'engine_not_ready', message: 'warming up' } })
    await expect(pending).rejects.toMatchObject({ code: 'engine_not_ready', outcome: 'answered' })
  })

  it('delivers pi cancel frames to inbound handler signals and pendingToPi aborts', async () => {
    const main = registry.registerMain('p-cancel', () => 's1')
    const aborts: string[] = []
    router.register('slow.op', {
      handle: async (_params, ctx) =>
        new Promise((resolve) => {
          ctx.signal.addEventListener('abort', () => aborts.push('inbound'), { once: true })
          ctx.signal.addEventListener('abort', () => resolve({ cancelled: true }), { once: true })
        }),
    })
    const c = await hello('p-cancel', main.ticket)
    await c.next()
    // ① pi→runtime 入站 call 被 pi cancel 帧中止：handler signal 收到 abort
    c.send({ v: 1, type: 'call', id: 'in-1', method: 'slow.op', params: {} })
    await Promise.resolve()
    c.send({ v: 1, type: 'cancel', id: 'in-1', reason: 'caller gave up' })
    const settled = await c.next()
    expect(settled).toMatchObject({ type: 'result', id: 'in-1', ok: true, value: { cancelled: true } })
    expect(aborts).toContain('inbound')

    // ② runtime→pi call 被 runtime 侧 signal abort：向 pi 发 cancel 帧 + pending reject
    //（断言句柄先于 abort 挂上，避免 rejection 在消费前落进 unhandledRejection）
    const ac = new AbortController()
    const pending = server.callPi('p-cancel', 'long.fetch', {}, { signal: ac.signal, waitReady: false })
    const abortAssertion = expect(pending).rejects.toMatchObject({ code: 'cancelled', outcome: 'unknown' })
    const call = await c.next()
    expect(call).toMatchObject({ type: 'call', method: 'long.fetch' })
    ac.abort()
    const cancelFrame = await c.next()
    expect(cancelFrame).toMatchObject({ type: 'cancel', id: (call as { id: string }).id })
    await abortAssertion
  })

  it('ignores non-call frames from an authenticated connection without breaking the session', async () => {
    const main = registry.registerMain('p-noise', () => 's1')
    router.register('echo.noise', { handle: async () => ({ fine: true }) })
    const c = await hello('p-noise', main.ticket)
    await c.next()
    // runtime 不会入站 hello_ok（协议外形态）；未知帧类型走 default 分支静默忽略，连接仍可用
    c.send({ v: 1, type: 'hello_ok', connectionId: 'noise', features: [] })
    c.send({ v: 1, type: 'call', id: 'n-1', method: 'echo.noise', params: {} })
    expect(await c.next()).toMatchObject({ type: 'result', id: 'n-1', ok: true })
  })

  it('handlers_ready with a foreign sessionId is rejected and readiness stays pending', async () => {
    const main = registry.registerMain('p-mismatch', () => 's1')
    const c = await hello('p-mismatch', main.ticket)
    await c.next()
    const pending = server.callPi('p-mismatch', 'models.refresh', {})
    // sessionId 与连接当前会话身份不一致 → 拒绝置 ready（call 帧不下发）
    c.send({ v: 1, type: 'event', stream: 'host.lifecycle', payload: { type: 'handlers_ready', sessionId: 'other-session', generation: 1 } })
    await Promise.resolve()
    expect(c.frames).toHaveLength(0)
    const state = await Promise.race([pending.then(() => 'settled'), Promise.resolve('pending')])
    expect(state).toBe('pending')
    // 同一会话身份的正常代际放行（拒绝不污染后续 ready）
    c.send({ v: 1, type: 'event', stream: 'host.lifecycle', payload: { type: 'handlers_ready', sessionId: 's1', generation: 2 } })
    const call = await c.next()
    if (call.type === 'call') c.send({ v: 1, type: 'result', id: call.id, ok: true, value: {} })
    await expect(pending).resolves.toEqual({})
  })

  it('socket close aborts in-flight inbound handler signals (transport_closed settlement)', async () => {
    const main = registry.registerMain('p-drop', () => 's1')
    let observed: string | undefined
    router.register('slow.drop', {
      handle: async (_params, ctx) =>
        new Promise((resolve) => {
          ctx.signal.addEventListener('abort', () => {
            observed = (ctx.signal.reason as Error | undefined)?.message
            resolve({ aborted: true })
          }, { once: true })
        }),
    })
    const c = await hello('p-drop', main.ticket)
    await c.next()
    c.send({ v: 1, type: 'call', id: 'drop-1', method: 'slow.drop', params: {} })
    await Promise.resolve()
    expect(observed).toBeUndefined()
    c.close()
    await vi.waitFor(() => expect(observed).toContain('transport_closed'), { interval: 1 })
  })

  it('waitForHandlersReady / callPi fail fast with not_connected when no bridge connection exists', async () => {
    await expect(server.waitForHandlersReady('ghost')).rejects.toMatchObject({ code: 'not_connected', outcome: 'not_sent' })
    await expect(server.callPi('ghost', 'models.refresh', {})).rejects.toMatchObject({ code: 'not_connected', outcome: 'not_sent' })
  })

  it('callPi rejects before send when the caller signal is already aborted', async () => {
    const main = registry.registerMain('p-preabort', () => 's1')
    const c = await hello('p-preabort', main.ticket)
    await c.next()
    c.send({ v: 1, type: 'event', stream: 'host.lifecycle', payload: { type: 'handlers_ready', sessionId: 's1', generation: 1 } })
    const ac = new AbortController()
    ac.abort()
    await expect(server.callPi('p-preabort', 'models.refresh', {}, { signal: ac.signal })).rejects.toMatchObject({
      code: 'cancelled',
      outcome: 'not_sent',
    })
    expect(c.frames).toHaveLength(0)
  })

  it('backpressured writes resume from the drain event without frame loss', async () => {
    const main = registry.registerMain('p-drain', () => 's1')
    const big = 'x'.repeat(8 * 1024 * 1024)
    let calls = 0
    router.register('big.payload', {
      handle: async () => ({ n: ++calls, payload: calls === 1 ? big : 'small' }),
    })
    const c = await hello('p-drain', main.ticket)
    await c.next()
    // 首帧 8MB 打满内核写缓冲（write 返回 false → 队列挂 drain），次帧在 drain 后续传
    c.send({ v: 1, type: 'call', id: 'big-1', method: 'big.payload', params: {} })
    c.send({ v: 1, type: 'call', id: 'small-1', method: 'big.payload', params: {} })
    const r1 = await c.next()
    expect(r1).toMatchObject({ id: 'big-1', ok: true })
    if (r1.type === 'result' && r1.ok) {
      expect((r1.value as { payload: string }).payload).toBe(big)
    }
    const r2 = await c.next()
    expect(r2).toMatchObject({ id: 'small-1', ok: true, value: { n: 2, payload: 'small' } })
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
