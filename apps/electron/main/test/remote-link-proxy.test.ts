/**
 * LocalProxyServer 单测（真实 loopback WS）。
 *
 * 覆盖：下游 auth 握手（正确 spawn token → auth.result ok + runtimeId 回执；错误
 * token → ok:false + close 1008）、非 auth 首帧拒绝、上游未就绪窗口 RPC 帧回
 * upstream_unavailable error envelope、上游 CLOSING 窗口（关闭帧已到、TCP 未断）的
 * RPC 帧同样回 error envelope、挂上游后双向透传（多下游广播）、上游断开
 * → 全部下游关闭 + 通知回调、无 spawn 凭据 fail-closed、stop 释放。
 * 上游侧由 FakeRemoteRuntime 充当（attachUpstream 直接注入——上游 auth 握手归
 * controller，本文件只测代理的转发与下游策略）。
 *
 * 运行：cd apps/electron/main && npx vitest run test/remote-link-proxy.test.ts
 */
import { describe, it, expect, afterEach } from 'vitest'
import { WebSocket } from 'ws'
import { LocalProxyServer } from '../remote-link/proxy-server.js'
import { FakeRemoteRuntime, waitFor } from './fake-remote-runtime.js'

const SPAWN_TOKEN = 'a'.repeat(64)
const SPAWN_RUNTIME_ID = 'local-rt'

describe('LocalProxyServer', () => {
  const runtime = new FakeRemoteRuntime()
  let proxy: LocalProxyServer | null = null
  const openClients: WebSocket[] = []

  afterEach(async () => {
    for (const client of openClients.splice(0)) client.close()
    if (proxy !== null) {
      await proxy.stop()
      proxy = null
    }
    await runtime.stop()
  })

  function makeProxy(spawnAuth: { token: string; runtimeId: string | null } | null = { token: SPAWN_TOKEN, runtimeId: SPAWN_RUNTIME_ID }): LocalProxyServer {
    const instance = new LocalProxyServer({
      getSpawnAuth: () => spawnAuth,
    })
    proxy = instance
    return instance
  }

  function connectDownstream(port: number): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`)
      ws.on('open', () => resolve(ws))
      ws.on('error', reject)
      openClients.push(ws)
    })
  }

  /** 挂一条已 auth 的裸上游（proxy 语义：ready 即透传；握手归 controller）。 */
  async function attachBareUpstream(instance: LocalProxyServer): Promise<WebSocket> {
    const upstream = new WebSocket(`ws://127.0.0.1:${runtime.port}`)
    await new Promise<void>((resolve, reject) => {
      upstream.on('open', () => resolve())
      upstream.on('error', reject)
    })
    const hooks = { closedCount: 0, frames: [] as string[] }
    instance.attachUpstream(upstream, {
      onClosed: () => { hooks.closedCount += 1 },
      onFrame: (raw) => { hooks.frames.push(raw) },
    })
    return upstream
  }

  function nextFrame(ws: WebSocket): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const onMessage = (data: Buffer): void => {
        cleanup()
        resolve(JSON.parse(data.toString()) as Record<string, unknown>)
      }
      const onClose = (code: number): void => {
        cleanup()
        resolve({ type: '__closed__', payload: { code } })
      }
      function cleanup(): void {
        ws.removeListener('message', onMessage)
        ws.removeListener('close', onClose)
      }
      ws.on('message', onMessage)
      ws.on('close', onClose)
      setTimeout(() => reject(new Error('no frame within 2s')), 2000)
    })
  }

  function closeCodeOf(ws: WebSocket): Promise<number> {
    return new Promise((resolve) => {
      ws.on('close', (code) => resolve(code))
    })
  }

  it('下游 auth：正确 spawn token → auth.result ok:true + runtimeId；未就绪窗口 RPC 帧回 error envelope', async () => {
    await runtime.start()
    const instance = makeProxy()
    const port = await instance.start()

    const client = await connectDownstream(port)
    client.send(JSON.stringify({ type: 'auth', payload: { token: SPAWN_TOKEN } }))
    const auth = await nextFrame(client)
    expect(auth.type).toBe('auth.result')
    expect(auth.payload).toMatchObject({ ok: true, runtimeId: SPAWN_RUNTIME_ID })

    client.send(JSON.stringify({ type: 'session.list', id: 'rpc-1', payload: {} }))
    const envelope = await nextFrame(client)
    expect(envelope.type).toBe('error')
    expect(envelope.id).toBe('rpc-1')
    expect(envelope.payload).toMatchObject({ code: 'upstream_unavailable' })
  })

  it('挂上游后双向透传：下游帧到上游；上游帧广播到全部 authed 下游', async () => {
    await runtime.start()
    const instance = makeProxy()
    const port = await instance.start()
    await attachBareUpstream(instance)

    const clientA = await connectDownstream(port)
    const clientB = await connectDownstream(port)
    for (const client of [clientA, clientB]) {
      client.send(JSON.stringify({ type: 'auth', payload: { token: SPAWN_TOKEN } }))
      expect((await nextFrame(client)).type).toBe('auth.result')
    }
    expect(instance.downstreamCount).toBe(2)

    clientA.send(JSON.stringify({ type: 'ping', payload: {} }))
    await waitFor(() => runtime.forwardedFrames.some((raw) => raw.includes('"ping"')))

    runtime.broadcast({ type: 'config.sessions', payload: { sessions: [] } })
    expect(await nextFrame(clientA)).toMatchObject({ type: 'config.sessions' })
    expect(await nextFrame(clientB)).toMatchObject({ type: 'config.sessions' })
  })

  it('下游 auth 错误 token → auth.result ok:false + 1008 close（fail-closed）', async () => {
    await runtime.start()
    const instance = makeProxy()
    const port = await instance.start()
    const client = await connectDownstream(port)
    client.send(JSON.stringify({ type: 'auth', payload: { token: 'f'.repeat(64) } }))
    const reply = await nextFrame(client)
    expect(reply.type).toBe('auth.result')
    expect(reply.payload).toMatchObject({ ok: false, reason: 'bad_token' })
    expect(await closeCodeOf(client)).toBe(1008)
  })

  it('非 auth 首帧 → 直接断（私有端点，唯一合法客户端是本机 renderer）', async () => {
    await runtime.start()
    const instance = makeProxy()
    const port = await instance.start()
    const client = await connectDownstream(port)
    client.send(JSON.stringify({ type: 'ping', payload: {} }))
    expect(await closeCodeOf(client)).toBe(1008)
  })

  it('无 spawn 凭据（本机 runtime 未启动）→ 下游 auth fail-closed 拒绝', async () => {
    await runtime.start()
    const instance = makeProxy(null)
    const port = await instance.start()
    const client = await connectDownstream(port)
    client.send(JSON.stringify({ type: 'auth', payload: { token: SPAWN_TOKEN } }))
    const reply = await nextFrame(client)
    expect(reply.payload).toMatchObject({ ok: false })
  })

  it('上游断开 → 下游保持连接不关 + 通知回调（renderer 连接不掉线，恢复后透传续接）', async () => {
    await runtime.start()
    const instance = makeProxy()
    const port = await instance.start()
    const upstream = await attachBareUpstream(instance)

    const client = await connectDownstream(port)
    client.send(JSON.stringify({ type: 'auth', payload: { token: SPAWN_TOKEN } }))
    await nextFrame(client)

    // 上游被杀后下游保持 OPEN（任何关闭码都会让 renderer 的 core ws-client 置 failed
    // 终态且不自动重连——关下游会让远端重启后的会话在 renderer 一腿停摆）。
    // 负向断言（无 close 事件）无完成信号，按「异步等待写法」分片采样。
    runtime.dropAllClients()
    await waitFor(() => instance.isUpstreamReady === false)
    for (let slice = 0; slice < 5; slice += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(client.readyState).toBe(WebSocket.OPEN)
    }
  })

  it('stop 关全部下游（1000）+ 释放监听（同进程可再建新实例）', async () => {
    await runtime.start()
    const instance = makeProxy()
    const port = await instance.start()
    const client = await connectDownstream(port)
    const closed = closeCodeOf(client)
    await instance.stop()
    expect(await closed).toBe(1000)
    const again = makeProxy()
    expect(await again.start()).toBeGreaterThan(0)
    await again.stop()
  })

  it('上游 CLOSING 窗口（关闭帧已到、TCP 未断）：带 id 的下游 RPC 回 upstream_unavailable，不静默丢弃', async () => {
    await runtime.start()
    const instance = makeProxy()
    const port = await instance.start()
    const upstream = await attachBareUpstream(instance)
    const client = await connectDownstream(port)
    client.send(JSON.stringify({ type: 'auth', payload: { token: SPAWN_TOKEN } }))
    expect((await nextFrame(client)).type).toBe('auth.result')
    // 对照：上游 OPEN 时同一 RPC 正常透传
    client.send(JSON.stringify({ type: 'session.list', id: 'open-1', payload: {} }))
    expect(await nextFrame(client)).toMatchObject({ type: 'session.list', id: 'open-1' })

    // 上游发出关闭帧但扣住 TCP：代理侧上游停在 CLOSING——ready 标志仍为 true，send 必败
    runtime.holdCloseAll()
    await waitFor(() => upstream.readyState === WebSocket.CLOSING)
    expect(instance.isUpstreamReady).toBe(true)
    client.send(JSON.stringify({ type: 'session.list', id: 'closing-1', payload: {} }))
    expect(await nextFrame(client)).toMatchObject({ type: 'error', id: 'closing-1', payload: { code: 'upstream_unavailable' } })

    // 释放扣住的 TCP：上游真正 close，ready 标志才落下
    runtime.dropAllClients()
    await waitFor(() => instance.isUpstreamReady === false)
  })

  it('detachUpstream 立即 terminate 作废 socket（哑端不残留 CLOSING——R-复审-4）', async () => {
    await runtime.start()
    const instance = makeProxy()
    await instance.start()
    const upstream = await attachBareUpstream(instance)
    // 哑端形态：runtime 发出关闭帧并扣住 TCP（读侧暂停）→ 本端上游停 CLOSING；
    // 此时 close() 是 no-op，socket 会挂到 30s closeTimeout——terminate 必须立即闭合
    runtime.holdCloseAll()
    await waitFor(() => upstream.readyState === WebSocket.CLOSING)
    instance.detachUpstream()
    await waitFor(() => upstream.readyState === WebSocket.CLOSED, 300)
    await instance.stop()
  })
})
