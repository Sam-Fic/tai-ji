/**
 * RemoteLinkController 单测（真实 loopback WS + FakeRemoteRuntime）。
 *
 * 覆盖：direct/record 连接成功路径（相位序列 / hostInfo / token 透传 / 存档回写）、
 * 失败分类（auth-rejected / version-incompatible / protocol-error / timeout / closed）、
 * 快照装饰（remote 活跃三字段 + seq 透传；idle/failed 原样引用）、断线退避重连
 * （reconnecting + attempt + 重连成功回 connected）、restart 路由（remote ack →
 * reconnecting；ack 超时 ok:false；local 委托）、RTT 推送节流、下游经代理的
 * upstream_unavailable 保护。
 *
 * 定时器/退避/时钟全部可注入（毫秒级延迟），真实网络等待取最小可行值。
 *
 * 运行：cd apps/electron/main && npx vitest run test/remote-link-controller.test.ts
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { RL_STATUS_UPDATED, RUNTIME_PORT, REMOTE_PROTOCOL_VERSION } from '@taiji/shared'
import type { RemoteLinkStatus, RuntimeTargetSnapshot } from '@taiji/shared'
import { RemoteLinkController } from '../remote-link/controller.js'
import { RemoteHostStore } from '../remote-link/host-store.js'
import { FakeRemoteRuntime, fakeSafeStorage, waitFor } from './fake-remote-runtime.js'

const SPAWN_TOKEN = 'a'.repeat(64)
const REMOTE_TOKEN = 'f'.repeat(64)
const HOST_INFO_BASE = {
  hostname: 'remote-host',
  platform: 'darwin',
  osVersion: '25.0.0',
  appVersion: '0.13.7',
  protocolVersion: REMOTE_PROTOCOL_VERSION,
  startedAt: 1700000000000,
}

describe('RemoteLinkController', () => {
  const runtime = new FakeRemoteRuntime()
  let dataDir: string
  let controller: RemoteLinkController
  let broadcasts: Array<{ channel: string; payload: unknown }>
  let clockMs: number
  /** local 模式快照（getLocalSnapshot 的固定返回；装饰透传断言用同一引用）。 */
  let snapshot: RuntimeTargetSnapshot
  let localRestartCalls = 0
  let migrationCalls = 0

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'remote-link-controller-'))
    broadcasts = []
    clockMs = 1_000_000
    localRestartCalls = 0
    migrationCalls = 0
    snapshot = { seq: 3, runtimeId: 'local-rt', port: 45001, token: SPAWN_TOKEN }
    controller = makeController()
  })

  afterEach(async () => {
    await controller.dispose()
    await runtime.stop()
    runtime.behavior = {} // 行为注入按用例隔离（防 rejectAuth/firstFrame 泄漏到后续用例）
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  function makeController(): RemoteLinkController {
    return new RemoteLinkController({
      hosts: new RemoteHostStore({ safeStorage: fakeSafeStorage, dataDir }),
      getLocalSnapshot: () => snapshot,
      restartLocalRuntime: async () => {
        localRestartCalls += 1
      },
      broadcast: (channel, payload) => broadcasts.push({ channel, payload }),
      now: () => clockMs,
      connectTimeoutMs: 300,
      authTimeoutMs: 300,
      restartAckTimeoutMs: 150,
      pingIntervalMs: 20,
      reconnectDelaysMs: [20, 20, 20, 20],
      onTargetMigration: () => {
        migrationCalls += 1
      },
    })
  }

  function statusPayloads(): RemoteLinkStatus[] {
    return broadcasts
      .filter((entry) => entry.channel === RL_STATUS_UPDATED)
      .map((entry) => entry.payload as RemoteLinkStatus)
  }

  function runtimePortPayloads(): RuntimeTargetSnapshot[] {
    return broadcasts
      .filter((entry) => entry.channel === RUNTIME_PORT)
      .map((entry) => entry.payload as RuntimeTargetSnapshot)
  }

  function lastStatus(): RemoteLinkStatus {
    const payloads = statusPayloads()
    expect(payloads.length).toBeGreaterThan(0)
    return payloads[payloads.length - 1]!
  }

  it('direct connect 成功：相位四步序列 + hostInfo + token 透传 + 快照装饰广播', async () => {
    await runtime.start()
    const outcome = await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN, save: false })
    expect(outcome).toEqual({ ok: true })

    // 相位序列（首连四步 + connected；中间无 failed）
    const phases = statusPayloads().map((status) => status.phase)
    expect(phases).toEqual(expect.arrayContaining(['resolving', 'connecting', 'authenticating', 'loading', 'connected']))
    expect(phases).not.toContain('failed')

    // 上游收到的 auth 帧 token 原样透传（renderer 不接触）
    expect(runtime.lastAuthFrame).toMatchObject({ type: 'auth', payload: { token: REMOTE_TOKEN } })

    // 状态快照：connected + hostInfo + target
    const status = controller.getStatus()
    expect(status.phase).toBe('connected')
    expect(status.target).toEqual({ host: '127.0.0.1', port: runtime.port })
    expect(status.hostInfo).toMatchObject({ hostname: 'remote-host', protocolVersion: REMOTE_PROTOCOL_VERSION, runtimeId: 'remote-rt' })

    // 快照装饰：port=代理端口、mode/hostInfo/linkStatus 三字段、seq/runtimeId/token 原样
    const decorated = controller.decorateSnapshot(snapshot)
    expect(decorated).not.toBeNull()
    expect(decorated!.seq).toBe(3)
    expect(decorated!.runtimeId).toBe('local-rt')
    expect(decorated!.token).toBe(SPAWN_TOKEN)
    expect(decorated!.mode).toBe('remote-proxy')
    expect(decorated!.port).toBeGreaterThan(0)
    expect(decorated!.port).not.toBe(snapshot.port)
    expect(decorated!.hostInfo?.hostname).toBe('remote-host')
    expect(decorated!.linkStatus?.phase).toBe('connected')
    expect(controller.snapshotDecorator()).not.toBeNull()

    // 连接成功广播了装饰态快照（renderer 迁移信号）
    const portPayloads = runtimePortPayloads()
    expect(portPayloads.length).toBeGreaterThan(0)
    expect(portPayloads[portPayloads.length - 1]!.mode).toBe('remote-proxy')
  })

  it('record connect：按存档连（token 不进 renderer 载荷）+ 成功回写 lastConnectedAt', async () => {
    await runtime.start()
    const view = controller.hosts.save({ name: '存档主机', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })

    const outcome = await controller.connect({ kind: 'record', recordId: view.id })
    expect(outcome).toEqual({ ok: true })
    expect(runtime.lastAuthFrame).toMatchObject({ type: 'auth', payload: { token: REMOTE_TOKEN } })
    const updated = controller.hosts.get(view.id)
    expect(updated?.lastConnectedAt).toBe(clockMs)
  })

  it('direct connect save=true：落存档（name 缺省用 hostInfo.hostname）', async () => {
    await runtime.start()
    const outcome = await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN, save: true })
    expect(outcome).toEqual({ ok: true })
    const views = controller.hosts.listViews()
    expect(views).toHaveLength(1)
    expect(views[0]).toMatchObject({ name: 'remote-host', host: '127.0.0.1', port: runtime.port })
    expect('token' in views[0]!).toBe(false)
  })

  it('auth 被拒 → failed auth-rejected；装饰退回本地原样引用', async () => {
    await runtime.start({ rejectAuth: true })
    const outcome = await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })
    expect(outcome).toEqual({ ok: false, failure: 'auth-rejected', detail: expect.stringContaining('bad_token') })
    expect(controller.getStatus().phase).toBe('failed')
    expect(lastStatus().failure).toMatchObject({ kind: 'auth-rejected' })
    // failed 不算活跃：快照装饰退回本地原样（同一引用 = 零变化红线）
    expect(controller.decorateSnapshot(snapshot)).toBe(snapshot)
    expect(controller.snapshotDecorator()).toBeNull()
    // 失败广播了本地快照（renderer 恢复信号）
    const portPayloads = runtimePortPayloads()
    expect(portPayloads[portPayloads.length - 1]).toBe(snapshot)
  })

  it('协议版本不兼容 → failed version-incompatible（不等 server=999）', async () => {
    await runtime.start({ protocolVersion: 999 })
    const outcome = await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })
    expect(outcome).toEqual({ ok: false, failure: 'version-incompatible', detail: expect.stringContaining('999') })
    expect(controller.getStatus().phase).toBe('failed')
  })

  it('server 版本缺失（旧 server 无 protocolVersion）→ version-incompatible', async () => {
    await runtime.start({ firstFrame: { type: 'auth.result', payload: { ok: true, runtimeId: 'old' } } })
    const outcome = await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })
    expect(outcome).toEqual({ ok: false, failure: 'version-incompatible', detail: expect.any(String) })
  })

  it('首帧非 auth.result → failed protocol-error', async () => {
    await runtime.start({ firstFrame: { type: 'ping', payload: {} } })
    const outcome = await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })
    expect(outcome).toEqual({ ok: false, failure: 'protocol-error', detail: expect.any(String) })
    expect(controller.getStatus().phase).toBe('failed')
  })

  it('握手无响应 → failed timeout（远程网络超时，ADR-0190 白名单①）', async () => {
    await runtime.start({ silentAfterAuth: true })
    const outcome = await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })
    expect(outcome).toEqual({ ok: false, failure: 'timeout', detail: expect.any(String) })
    expect(controller.getStatus().phase).toBe('failed')
  })

  it('连接被拒（无监听端口）→ failed closed', async () => {
    // 端口 1（root 才能监听；connect 侧 ECONNREFUSED 确定性可达）
    const outcome = await controller.connect({ kind: 'direct', host: '127.0.0.1', port: 1, token: REMOTE_TOKEN })
    expect(outcome.ok).toBe(false)
    expect(outcome.ok === false && outcome.failure === 'closed').toBe(true)
    expect(controller.getStatus().phase).toBe('failed')
  })

  it('recordId 不存在 → failed closed（列表刷新指引）', async () => {
    const outcome = await controller.connect({ kind: 'record', recordId: 'ghost' })
    expect(outcome).toEqual({ ok: false, failure: 'closed', detail: expect.stringContaining('ghost') })
  })

  it('disconnect 回 idle：装饰器清空、快照原样、广播本地快照', async () => {
    await runtime.start()
    expect((await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })).ok).toBe(true)
    await controller.disconnect()
    expect(controller.getStatus().phase).toBe('idle')
    expect(controller.decorateSnapshot(snapshot)).toBe(snapshot)
    expect(controller.snapshotDecorator()).toBeNull()
    const portPayloads = runtimePortPayloads()
    expect(portPayloads[portPayloads.length - 1]).toBe(snapshot)
    // idle 后重复 disconnect 幂等
    await controller.disconnect()
    expect(controller.getStatus().phase).toBe('idle')
  })

  it('上游断开 → reconnecting(attempt=1) → 下游被关闭 → 退避重连成功回 connected', async () => {
    await runtime.start()
    const outcome = await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })
    expect(outcome.ok).toBe(true)
    const proxyPort = controller.decorateSnapshot(snapshot)!.port

    // 下游（renderer 代理侧）先接入并 auth
    const downstream = new WebSocket(`ws://127.0.0.1:${proxyPort}`)
    await new Promise<void>((resolve, reject) => { downstream.on('open', () => resolve()); downstream.on('error', reject) })
    const downstreamAuth = await new Promise<Record<string, unknown>>((resolve) => {
      downstream.once('message', (data) => resolve(JSON.parse(data.toString()) as Record<string, unknown>))
      downstream.send(JSON.stringify({ type: 'auth', payload: { token: SPAWN_TOKEN } }))
    })
    expect(downstreamAuth.payload).toMatchObject({ ok: true, runtimeId: 'local-rt' })

    // 远端断开（server 保持监听 = 模拟 runtime 退出重启窗口）
    runtime.dropAllClients()
    await waitFor(() => controller.getStatus().phase === 'reconnecting')
    expect(lastStatus().reconnectAttempt).toBe(1)
    // 断线策略：下游保持连接（renderer 的 core ws-client 对关闭码置 failed 且不自动
    // 重连——关下游会让远端重启后的会话在 renderer 一腿停摆）。负向断言分片采样。
    for (let slice = 0; slice < 5; slice += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(downstream.readyState).toBe(WebSocket.OPEN)
    }

    // 退避重连成功：fake server 仍在监听，重放 auth + 回 connected；透传对下游恢复
    await waitFor(() => controller.getStatus().phase === 'connected')
    expect(controller.getStatus().reconnectAttempt).toBeUndefined()
    downstream.send(JSON.stringify({ type: 'session.list', id: 'post-rr-1', payload: {} }))
    const postReply = await new Promise<Record<string, unknown>>((resolve) => {
      downstream.once('message', (data) => resolve(JSON.parse(data.toString()) as Record<string, unknown>))
    })
    expect(postReply.id).toBe('post-rr-1')
    downstream.close()
  })

  it('重连中 auth 再被拒 → failed auth-rejected（重连不可能收敛不进退避）', async () => {
    await runtime.start()
    expect((await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })).ok).toBe(true)
    runtime.behavior.rejectAuth = true
    runtime.dropAllClients()
    await waitFor(() => controller.getStatus().phase === 'failed')
    expect(lastStatus().failure).toMatchObject({ kind: 'auth-rejected' })
    expect(controller.decorateSnapshot(snapshot)).toBe(snapshot)
  })

  it('restart 路由（remote）：runtime.restart 帧 → ack → reconnecting → 重连回 connected', async () => {
    await runtime.start()
    expect((await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })).ok).toBe(true)

    const outcome = await controller.restartRuntime()
    expect(outcome).toEqual({ ok: true })
    expect(runtime.restartRequests).toHaveLength(1)
    expect(runtime.restartRequests[0]!.id).toEqual(expect.any(String))
    // ack 后相位进 reconnecting（attempt=1），随后退避重连回 connected
    //（20ms 退避下两相位都可能瞬时掠过，用广播序列断言而非读口竞态）
    await waitFor(() => controller.getStatus().phase === 'connected')
    const phases = statusPayloads().map((status) => status.phase)
    expect(phases).toContain('reconnecting')
    expect(localRestartCalls).toBe(0)
  })

  it('restart ack 超时 → ok:false（远端不认该帧时显式失败，不悬挂）', async () => {
    await runtime.start({ ackRestart: false })
    expect((await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })).ok).toBe(true)
    const outcome = await controller.restartRuntime()
    expect(outcome).toEqual({ ok: false, detail: expect.stringContaining('超时') })
    expect(controller.getStatus().phase).toBe('connected')
  })

  it('restart 路由（local）：idle 态委托本机 restartRuntime', async () => {
    const outcome = await controller.restartRuntime()
    expect(outcome).toEqual({ ok: true })
    expect(localRestartCalls).toBe(1)
  })

  it('restart 路由（remote 活跃但上游未就绪）：显式 ok:false，不回落本机重启', async () => {
    await runtime.start()
    expect((await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })).ok).toBe(true)
    // 断开上游进 reconnecting（remote 活跃、上游未就绪）
    runtime.dropAllClients()
    await waitFor(() => controller.getStatus().phase === 'reconnecting')
    const outcome = await controller.restartRuntime()
    expect(outcome).toEqual({ ok: false, detail: expect.stringContaining('未就绪') })
    expect(localRestartCalls).toBe(0)
  })

  it('RTT：ping/pong 测得 rttMs；时钟快进越过节流窗后纯 RTT 推送可见', async () => {
    await runtime.start()
    expect((await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })).ok).toBe(true)
    await waitFor(() => controller.getStatus().rttMs !== undefined)
    expect(controller.getStatus().rttMs).toBeGreaterThanOrEqual(0)
    // 时钟快进越过节流窗（5s）→ 下一拍 pong 的 rtt 推送被放行（节流语义）
    clockMs += 6000
    await waitFor(() => statusPayloads().some((status) => status.rttMs !== undefined))
  })

  it('重连中下游发 RPC → upstream_unavailable error envelope（pending 不悬挂）', async () => {
    await runtime.start()
    const outcome = await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })
    expect(outcome.ok).toBe(true)
    const proxyPort = controller.decorateSnapshot(snapshot)!.port

    // 上游断开进入重连窗口；代理 server 保持监听
    runtime.dropAllClients()
    await waitFor(() => controller.getStatus().phase === 'reconnecting')

    const downstream = new WebSocket(`ws://127.0.0.1:${proxyPort}`)
    await new Promise<void>((resolve, reject) => { downstream.on('open', () => resolve()); downstream.on('error', reject) })
    downstream.send(JSON.stringify({ type: 'auth', payload: { token: SPAWN_TOKEN } }))
    const authResult = await new Promise<Record<string, unknown>>((resolve) => {
      downstream.once('message', (data) => resolve(JSON.parse(data.toString()) as Record<string, unknown>))
    })
    expect(authResult.type).toBe('auth.result')

    downstream.send(JSON.stringify({ type: 'session.list', id: 'rpc-9', payload: {} }))
    const envelope = await new Promise<Record<string, unknown>>((resolve) => {
      downstream.once('message', (data) => resolve(JSON.parse(data.toString()) as Record<string, unknown>))
    })
    expect(envelope.type).toBe('error')
    expect(envelope.id).toBe('rpc-9')
    expect(envelope.payload).toMatchObject({ code: 'upstream_unavailable' })
    downstream.close()
  })

  it('dispose 清全部持有物：代理停止（端口释放）、快照装饰退回本地原样', async () => {
    await runtime.start()
    expect((await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })).ok).toBe(true)
    expect(controller.decorateSnapshot(snapshot)).not.toBe(snapshot)
    await controller.dispose()
    expect(controller.decorateSnapshot(snapshot)).toBe(snapshot)
    expect(controller.snapshotDecorator()).toBeNull()
  })

  it('connect 串行化：后到的 connect 先清前一个远程态（契约：两种都先清）', async () => {
    await runtime.start()
    expect((await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })).ok).toBe(true)
    // 对同一目标重连（先清再发起的幂等路径）
    const outcome = await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })
    expect(outcome).toEqual({ ok: true })
    expect(controller.getStatus().phase).toBe('connected')
  })

  describe('目标迁移回调（M1 重载承载：进入/离开 remote 各触发一次）', () => {
    it('connect 成功触发一次；remote 内断开→重连回 connected 不再触发；disconnect 迁回再触发', async () => {
      await runtime.start()
      expect((await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })).ok).toBe(true)
      expect(migrationCalls).toBe(1)

      // remote 内断线重连往返（reconnecting → connected）：不重复触发
      runtime.dropAllClients()
      await waitFor(() => controller.getStatus().phase === 'connected')
      expect(migrationCalls).toBe(1)

      await controller.disconnect()
      await waitFor(() => controller.getStatus().phase === 'idle')
      expect(migrationCalls).toBe(2)
    })

    it('首连即失败（auth 被拒）从未迁移过，不触发', async () => {
      await runtime.start({ rejectAuth: true })
      const outcome = await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })
      expect(outcome.ok).toBe(false)
      await waitFor(() => controller.getStatus().phase === 'failed')
      expect(migrationCalls).toBe(0)
    })

    it('已迁移后上游断开且重连不能收敛（failed）→ 触发迁回', async () => {
      await runtime.start()
      expect((await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })).ok).toBe(true)
      expect(migrationCalls).toBe(1)
      runtime.behavior.rejectAuth = true
      runtime.dropAllClients()
      await waitFor(() => controller.getStatus().phase === 'failed')
      expect(migrationCalls).toBe(2)
    })
  })
})
