/**
 * RemoteLinkController 单测（真实 loopback WS + FakeRemoteRuntime）。
 *
 * 覆盖：direct/record 连接成功路径（相位序列 / hostInfo / token 透传 / 存档回写）、
 * 失败分类（auth-rejected / version-incompatible / protocol-error / timeout / closed）、
 * 快照装饰（remote 活跃三字段 + seq 透传；idle/failed 原样引用）、断线退避重连
 * （reconnecting + attempt + 重连成功回 connected + 重连成功后按代理登记的订阅集
 * 代发 session.subscribe 恢复下游会话级订阅）、restart 路由（remote ack →
 * reconnecting；ack 超时 ok:false；local 委托）、RTT 推送节流、下游经代理的
 * upstream_unavailable 保护、开关在途窗口（失败清场不砸下一个会话）与重连代数
 * （在途重连的迟到结果不作废新会话 / 不污染 idle；按存档连重连热取三元组）。
 *
 * 定时器/退避/时钟全部可注入（毫秒级延迟），真实网络等待取最小可行值。
 *
 * 运行：cd apps/electron/main && npx vitest run test/remote-link-controller.test.ts
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo, Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import { MAX_WS_PAYLOAD_BYTES, RL_STATUS_UPDATED, RUNTIME_PORT, REMOTE_PROTOCOL_VERSION, REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE, REMOTE_REMOTE_ACCESS_FRAME_TYPE } from '@taiji/shared'
import type { RemoteLinkPhase, RemoteLinkStatus, RuntimeTargetSnapshot } from '@taiji/shared'
import { RemoteLinkController } from '../remote-link/controller.js'
import type { RemoteLinkControllerDeps, RlConnectOutcome } from '../remote-link/controller.js'
import { RemoteHostStore } from '../remote-link/host-store.js'
import type { RlConnectInput } from '../remote-link/validators.js'
import { FakeRemoteRuntime, fakeSafeStorage, waitFor } from './fake-remote-runtime.js'
import { sendRuntimeRemoteAccessFrame } from '../remote-link/loopback-control.js'

const SPAWN_TOKEN = 'a'.repeat(64)
const REMOTE_TOKEN = 'f'.repeat(64)
const HOST_INFO_BASE = {
  hostname: 'remote-host',
  platform: 'darwin',
  osVersion: '25.0.0',
  appVersion: '0.13.7',
  protocolVersion: REMOTE_PROTOCOL_VERSION,
  startedAt: 1700000000000,
  uptime: 3600,
}
/** 负向断言的分片采样节拍（每片断言一次；片数按需覆盖被观察的时序窗）。 */
const SLICE_MS = 10

describe('RemoteLinkController', () => {
  const runtime = new FakeRemoteRuntime()
  let dataDir: string
  let controller: RemoteLinkController
  let broadcasts: Array<{ channel: string; payload: unknown }>
  /** 广播出口的用例级钩子（「推送到达的同一 tick 发起下一操作」这类最紧排列用）。 */
  let broadcastHook: ((channel: string, payload: unknown) => void) | null
  let clockMs: number
  /** local 模式快照（getLocalSnapshot 的固定返回；装饰透传断言用同一引用）。 */
  let snapshot: RuntimeTargetSnapshot
  let localRestartCalls = 0
  let migrationCalls = 0

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'remote-link-controller-'))
    broadcasts = []
    broadcastHook = null
    clockMs = 1_000_000
    localRestartCalls = 0
    migrationCalls = 0
    snapshot = { seq: 3, runtimeId: 'local-rt', port: 45001, token: SPAWN_TOKEN }
    controller = makeController()
  })

  afterEach(async () => {
    broadcastHook = null
    await controller.dispose()
    await runtime.stop()
    runtime.behavior = {} // 行为注入按用例隔离（防 rejectAuth/firstFrame 泄漏到后续用例）
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  function makeController(overrides: Partial<RemoteLinkControllerDeps> = {}): RemoteLinkController {
    return new RemoteLinkController({
      hosts: new RemoteHostStore({ safeStorage: fakeSafeStorage, dataDir }),
      getLocalSnapshot: () => snapshot,
      restartLocalRuntime: async () => {
        localRestartCalls += 1
      },
      broadcast: (channel, payload) => {
        broadcasts.push({ channel, payload })
        broadcastHook?.(channel, payload)
      },
      now: () => clockMs,
      connectTimeoutMs: 300,
      authTimeoutMs: 300,
      restartAckTimeoutMs: 150,
      pingIntervalMs: 20,
      reconnectDelaysMs: [20, 20, 20, 20],
      onTargetMigration: () => {
        migrationCalls += 1
      },
      ...overrides,
    })
  }

  /** 直连入参（127.0.0.1 + 指定端口）。 */
  const direct = (port: number, token: string = REMOTE_TOKEN): RlConnectInput => ({ kind: 'direct', host: '127.0.0.1', port, token })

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

  it('connectedRecordId：record 连接成功返回该 id，disconnect 后返回 null（直连恒 null）', async () => {
    await runtime.start()
    const view = controller.hosts.save({ name: '存档主机', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })
    expect(controller.connectedRecordId()).toBeNull()

    await controller.connect({ kind: 'record', recordId: view.id })
    expect(controller.connectedRecordId()).toBe(view.id)

    await controller.disconnect()
    expect(controller.connectedRecordId()).toBeNull()

    await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN, save: false })
    expect(controller.connectedRecordId()).toBeNull()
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

  it('直连 save=true：新建记录回写 activeRecordId（P3-3 / A21 裁决）——清单装饰与重连热取一致', async () => {
    await runtime.start()
    expect((await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN, save: true })).ok).toBe(true)
    const connectedId = controller.connectedRecordId()
    expect(connectedId).not.toBeNull()
    // rl:hosts:list 同形装饰：当前会话所连记录标 connected=true
    const views = controller.hosts.listViews()
    expect(views).toHaveLength(1)
    expect(views.map((view) => ({ ...view, connected: view.id === connectedId }))[0]!.connected).toBe(true)

    // 回写生效的重连路径：断线重连从落档记录热取三元组，恢复后仍标同一条记录
    runtime.dropAllClients()
    await waitFor(() => controller.getStatus().phase === 'connected')
    expect(controller.connectedRecordId()).toBe(connectedId)

    // 断开后无记录可标
    await controller.disconnect()
    expect(controller.connectedRecordId()).toBeNull()
  })

  it('上游 WebSocket 入站帧上限 = MAX_WS_PAYLOAD_BYTES（乙3-1：远端方向同标尺）', async () => {
    await runtime.start()
    await controller.connect(direct(runtime.port))
    const upstream = (controller as unknown as { upstream: WebSocket | null }).upstream
    expect(upstream).not.toBeNull()
    const maxPayload = (upstream as unknown as { _receiver?: { _maxPayload?: number } })._receiver?._maxPayload
    expect(maxPayload).toBe(MAX_WS_PAYLOAD_BYTES)
  })

  it('存档记账写盘失败不改变连接语义（乙2-1 / 丙1-4 / 丙1-5：连接保持 connected，不落 failed）', async () => {
    await runtime.start()
    // record 形态：lastConnectedAt 记账抛错仍 ok + connected（用例内局部持有，用完即
    // dispose——中途重赋值 this.controller 会泄漏在途连接的退避循环，污染后续用例）
    const recDir = mkdtempSync(join(tmpdir(), 'remote-link-archive-rec-'))
    const seed = new RemoteHostStore({ safeStorage: fakeSafeStorage, dataDir: recDir })
    const view = seed.save({ name: '存档主机', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })
    class ThrowingRecordStore extends RemoteHostStore {
      override recordConnected(): void {
        throw new Error('EACCES: simulated archive write failure')
      }
    }
    const recordCtrl = makeController({ hosts: new ThrowingRecordStore({ safeStorage: fakeSafeStorage, dataDir: recDir }) })
    const recordOutcome = await recordCtrl.connect({ kind: 'record', recordId: view.id })
    expect(recordOutcome).toEqual({ ok: true })
    expect(recordCtrl.getStatus().phase).toBe('connected')
    await recordCtrl.dispose()
    rmSync(recDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })

    // save=true 直连：落存档写盘抛错（只读目录）仍 ok + connected；相位序列无 failed
    const roDir = mkdtempSync(join(tmpdir(), 'remote-link-archive-ro-'))
    chmodSync(roDir, 0o500)
    const failingStore = new RemoteHostStore({ safeStorage: fakeSafeStorage, dataDir: roDir })
    expect(() => failingStore.save({ name: 'x', host: '127.0.0.1', port: 1, token: REMOTE_TOKEN })).toThrow()
    const saveCtrl = makeController({ hosts: failingStore })
    const saveOutcome = await saveCtrl.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN, save: true })
    expect(saveOutcome).toEqual({ ok: true })
    expect(saveCtrl.getStatus().phase).toBe('connected')
    const savePhases = broadcasts
      .filter((entry) => entry.channel === RL_STATUS_UPDATED)
      .map((entry) => (entry.payload as RemoteLinkStatus).phase)
    expect(savePhases).not.toContain('failed')
    await saveCtrl.dispose()
    chmodSync(roDir, 0o700) // 清理前归位权限，rmSync 才能删净
    rmSync(roDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('auth 被拒 → failed auth-rejected；装饰退回本地原样引用', async () => {
    await runtime.start({ rejectAuth: true })
    const outcome = await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })
    expect(outcome).toEqual({ ok: false, failure: 'auth-rejected', detail: expect.stringContaining('bad_token') })
    expect(controller.getStatus().phase).toBe('failed')
    expect(lastStatus().failure).toMatchObject({ kind: 'auth-rejected' })
    // failed 推送与 rl:get-status 拉取同口径：不带 target/hostInfo/rttMs（P3-9）
    const failedPush = statusPayloads().find((status) => status.phase === 'failed')
    expect(failedPush).toBeDefined()
    expect('target' in failedPush!).toBe(false)
    expect('hostInfo' in failedPush!).toBe(false)
    expect('rttMs' in failedPush!).toBe(false)
    expect(controller.getStatus().target).toBeUndefined()
    expect(controller.getStatus().hostInfo).toBeUndefined()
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

  it('recordId 不存在 → failed record-not-found（列表刷新指引）', async () => {
    const outcome = await controller.connect({ kind: 'record', recordId: 'ghost' })
    expect(outcome).toEqual({ ok: false, failure: 'record-not-found', detail: expect.stringContaining('ghost') })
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

  it('连接进行中 disconnect：在途握手 socket 立即终止（P3-7：取消不等 connect/auth 超时收敛）', async () => {
    await controller.dispose()
    // auth 超时窗 5s >> 观察窗 1s：terminate 机制缺失时握手要挂满 5s 超时才收敛，用例必红
    controller = makeController({ authTimeoutMs: 5_000 })
    await runtime.start({ authDelayMs: 5_000 })
    const connecting = controller.connect(direct(runtime.port))
    await waitFor(() => controller.getStatus().phase === 'authenticating')
    await waitFor(() => runtime.authCount === 1)
    const inFlight = (controller as unknown as { handshake: { ws: WebSocket | null } }).handshake.ws
    expect(inFlight).not.toBeNull()

    const disconnecting = controller.disconnect()
    // 底层 socket 立即关闭（1s 观察窗 << 5s 超时窗）；auth 结果从未落地
    await waitFor(() => inFlight!.readyState === WebSocket.CLOSED, 1_000)
    expect(runtime.authReplies).toBe(0)
    expect(await connecting).toMatchObject({ ok: false, failure: 'closed' })
    await disconnecting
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

  it('重连成功后按代理登记的订阅集合代发 session.subscribe（退订过的 session 不代发；首连不代发）', async () => {
    // forwardedFrames 跨用例累积（fake stop 只重置 auth 计数），首连负向断言用基线差量
    const subscribeBaseline = runtime.forwardedFrames.filter((raw) => raw.includes('"session.subscribe"')).length
    await runtime.start()
    expect((await controller.connect(direct(runtime.port))).ok).toBe(true)
    // 首连时无下游订阅，不代发
    expect(runtime.forwardedFrames.filter((raw) => raw.includes('"session.subscribe"')).length).toBe(subscribeBaseline)
    const proxyPort = controller.decorateSnapshot(snapshot)!.port

    // 下游接入 + auth + 订阅 sess-A / sess-B，再退订 sess-B
    const downstream = new WebSocket(`ws://127.0.0.1:${proxyPort}`)
    await new Promise<void>((resolve, reject) => { downstream.on('open', () => resolve()); downstream.on('error', reject) })
    const downstreamAuth = await new Promise<Record<string, unknown>>((resolve) => {
      downstream.once('message', (data) => resolve(JSON.parse(data.toString()) as Record<string, unknown>))
      downstream.send(JSON.stringify({ type: 'auth', payload: { token: SPAWN_TOKEN } }))
    })
    expect(downstreamAuth.payload).toMatchObject({ ok: true })
    const sendFrame = (type: string, id: string, sessionId: string): void => {
      downstream.send(JSON.stringify({ type, id, payload: { sessionId } }))
    }
    sendFrame('session.subscribe', 'sub-A', 'sess-A')
    sendFrame('session.subscribe', 'sub-B', 'sess-B')
    await waitFor(() => runtime.forwardedFrames.filter((raw) => raw.includes('"session.subscribe"')).length >= 2)
    sendFrame('session.unsubscribe', 'unsub-B', 'sess-B')
    // 退订帧已过代理（登记随之生效）才断上游——防帧在途被断线吞掉导致集合漂移
    await waitFor(() => runtime.forwardedFrames.some((raw) => raw.includes('"session.unsubscribe"')))

    // 断线 → 退避重连成功（下游保持 OPEN，断线策略既有裁决）
    runtime.dropAllClients()
    await waitFor(() => controller.getStatus().phase === 'connected')
    expect(downstream.readyState).toBe(WebSocket.OPEN)

    // 代发帧：只含仍订阅的 sess-A；id 为代理新发（非下游原 id——reply 回下游时
    // renderer 按 id 匹配不上即丢弃，不污染 renderer 侧 RPC 簿记），sessionId 原样
    const subscribeFramesOf = (sessionId: string): Array<Record<string, unknown>> =>
      runtime.forwardedFrames
        .map((raw) => JSON.parse(raw) as Record<string, unknown>)
        .filter((frame) => frame.type === 'session.subscribe' && (frame.payload as { sessionId?: unknown }).sessionId === sessionId)
    await waitFor(() => subscribeFramesOf('sess-A').length >= 2)
    const framesOfA = subscribeFramesOf('sess-A')
    const proxied = framesOfA[framesOfA.length - 1]!
    expect(proxied.id).toEqual(expect.any(String))
    expect(proxied.id).not.toBe('sub-A')
    expect(proxied.payload).toEqual({ sessionId: 'sess-A' })
    // 退订过的 sess-B：只有下游原始帧，无代发帧
    expect(subscribeFramesOf('sess-B')).toHaveLength(1)
    downstream.close()
  })

  it('重连中 auth 再被拒 → failed auth-rejected（重连不可能收敛不进退避）', async () => {
    await runtime.start()
    expect((await controller.connect({ kind: 'direct', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })).ok).toBe(true)
    runtime.behavior.rejectAuth = true
    runtime.dropAllClients()
    await waitFor(() => controller.getStatus().phase === 'failed')
    expect(lastStatus().failure).toMatchObject({ kind: 'auth-rejected' })
    // 重连终态（failCurrent）：旧会话的 target/hostInfo 在 connected 期已有值，
    // failed 推送同样不得携带（P3-9——failed 归因可能正是连不上那个 host）
    const failedPush = statusPayloads().find((status) => status.phase === 'failed')
    expect(failedPush).toBeDefined()
    expect('target' in failedPush!).toBe(false)
    expect('hostInfo' in failedPush!).toBe(false)
    expect(controller.getStatus()).toEqual({ phase: 'failed', failure: lastStatus().failure })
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

  describe('开关在途窗口与重连代数（失败清场 / 在途重连的迟到结果不触碰新状态）', () => {
    /** 分片采样：每片断言一次（负向断言无完成信号，按「异步等待写法」分片，不用单次盲等）。 */
    async function sample(slices: number, assertSlice: () => void): Promise<void> {
      for (let slice = 0; slice < slices; slice += 1) {
        await new Promise((resolve) => setTimeout(resolve, SLICE_MS))
        assertSlice()
      }
    }

    /** 私有持有物只读窥视：观测「idle 不持有定时器」红线。 */
    function reconnectTimerOf(): unknown {
      return (controller as unknown as { reconnectTimer: unknown }).reconnectTimer
    }

    /** 上游断开 → 进重连 → 等重连尝试的 auth 已发出（迟到结果在途的确定性起点）。 */
    async function enterInFlightReconnect(): Promise<void> {
      runtime.dropAllClients()
      await waitFor(() => controller.getStatus().phase === 'reconnecting')
      await waitFor(() => runtime.authCount === 2)
    }

    /** 第二台健康主机（改连目标；hostInfo 标识 remote-rt-B）。 */
    async function startSecondHost(): Promise<FakeRemoteRuntime> {
      const second = new FakeRemoteRuntime({ hostname: 'remote-host-B', runtimeId: 'remote-rt-B' })
      await second.start()
      return second
    }

    /** 自 mark（broadcasts 下标）起的状态推送相位序列。 */
    function statusPhasesSince(mark: number): RemoteLinkPhase[] {
      return broadcasts
        .slice(mark)
        .filter((entry) => entry.channel === RL_STATUS_UPDATED)
        .map((entry) => (entry.payload as RemoteLinkStatus).phase)
    }

    /** 上游断开后走完一轮重连，期间不得进 failed（target / 凭据仍在位）。 */
    async function expectSurvivesUpstreamDrop(): Promise<void> {
      const mark = broadcasts.length
      runtime.dropAllClients()
      await waitFor(() => controller.getStatus().phase === 'reconnecting')
      await waitFor(() => controller.getStatus().phase === 'connected')
      expect(statusPhasesSince(mark)).not.toContain('failed')
    }

    it('首连失败后同 tick 排队的 connect：新会话状态不被上一会话的清场砸掉（上游断开走重连而非 failed）', async () => {
      await runtime.start()
      // A = 无监听端口（ECONNREFUSED 即时失败），B = 存活替身。两次 connect 同 tick 排队：
      // 窗口 = 上一会话清场的完成时长
      const [first, second] = await Promise.all([
        controller.connect(direct(1)),
        controller.connect(direct(runtime.port)),
      ])
      expect(first.ok).toBe(false)
      expect(second).toEqual({ ok: true })
      expect(controller.getStatus()).toMatchObject({ phase: 'connected', target: { host: '127.0.0.1', port: runtime.port } })
      expect(controller.decorateSnapshot(snapshot)).not.toBe(snapshot)

      await expectSurvivesUpstreamDrop()
    })

    it('会话终态失败后紧接着的 connect：新会话不被失败清场的迟到复位砸掉', async () => {
      await runtime.start()
      expect((await controller.connect(direct(runtime.port))).ok).toBe(true)
      // failed 推送一落地立即 connect（最紧排列：终态失败的清场此刻仍挂在 proxy.stop() 上）
      const failedAt = new Promise<void>((resolve) => {
        broadcastHook = (channel, payload) => {
          if (channel === RL_STATUS_UPDATED && (payload as RemoteLinkStatus).phase === 'failed') resolve()
        }
      })
      runtime.behavior.rejectAuth = true
      runtime.dropAllClients()
      await failedAt
      runtime.behavior.rejectAuth = false
      expect((await controller.connect(direct(runtime.port))).ok).toBe(true)
      expect(controller.getStatus()).toMatchObject({ phase: 'connected', target: { host: '127.0.0.1', port: runtime.port } })

      await expectSurvivesUpstreamDrop()
    })

    it('重连尝试在途时改连另一主机：旧尝试被终止收敛，不触碰新会话（B 保持 connected）', async () => {
      const hostB = await startSecondHost()
      try {
        await runtime.start()
        expect((await controller.connect(direct(runtime.port))).ok).toBe(true)
        runtime.behavior.rejectAuth = true
        runtime.behavior.authDelayMs = 150
        await enterInFlightReconnect()
        const migrationsBefore = migrationCalls
        expect((await controller.connect(direct(hostB.port))).ok).toBe(true)
        expect(controller.getStatus().hostInfo?.runtimeId).toBe('remote-rt-B')

        // 改连即终止旧在途握手（P3-7）：旧尝试不再有迟到结果落地（终止 socket 的应答
        // 无人接收，authReplies 停在 1），采样越过原应答时点（150ms）断言 B 仍
        // connected、无迁回、无 failed
        await sample(20, () => {
          expect(controller.getStatus()).toMatchObject({
            phase: 'connected',
            target: { port: hostB.port },
            hostInfo: { runtimeId: 'remote-rt-B' },
          })
          expect(migrationCalls).toBe(migrationsBefore)
        })
      } finally {
        await hostB.stop()
      }
    })

    it('重连尝试在途时断开：迟到的握手超时不在 idle 态再推状态、不留退避定时器', async () => {
      await controller.dispose()
      // 首轮退避 20ms；后续退避拉长到 5s——残留的退避定时器若存在，整个采样窗内都可见。
      // 握手超时压到 100ms：采样窗只需覆盖它落地
      controller = makeController({ reconnectDelaysMs: [20, 5_000, 5_000, 5_000], authTimeoutMs: 100 })
      await runtime.start()
      expect((await controller.connect(direct(runtime.port))).ok).toBe(true)
      runtime.behavior.silentAfterAuth = true
      await enterInFlightReconnect() // 握手超时（authTimeoutMs 100）在途
      const mark = broadcasts.length
      await controller.disconnect()

      // 15 片 × 10ms 覆盖在途握手终止收敛（P3-7：disconnect 即终止，不再等超时落地）后的余波
      await sample(15, () => {
        expect(controller.getStatus().phase).toBe('idle')
        expect(statusPhasesSince(mark)).toEqual(['idle'])
        expect(reconnectTimerOf()).toBeNull()
      })
    })

    it('重连尝试在途时改连另一主机：旧尝试被终止收敛，hostInfo 不串成旧主机', async () => {
      const hostB = await startSecondHost()
      try {
        await runtime.start()
        expect((await controller.connect(direct(runtime.port))).ok).toBe(true)
        runtime.behavior.authDelayMs = 150
        await enterInFlightReconnect()
        expect((await controller.connect(direct(hostB.port))).ok).toBe(true)

        // 改连即终止旧在途握手（P3-7）：旧尝试的成功应答无人接收（socket 已终止），
        // 采样越过原应答时点（150ms）断言 hostInfo 不串旧主机
        await sample(20, () => {
          expect(controller.getStatus()).toMatchObject({ phase: 'connected', hostInfo: { runtimeId: 'remote-rt-B' } })
          expect(controller.decorateSnapshot(snapshot)?.hostInfo?.runtimeId).toBe('remote-rt-B')
        })
      } finally {
        await hostB.stop()
      }
    })

    it('按存档连的会话重连：热取存档完整三元组（编辑地址后拨新地址，新 token 不发往旧地址）', async () => {
      const moved = await startSecondHost()
      try {
        await runtime.start()
        const view = controller.hosts.save({ name: '存档主机', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })
        expect((await controller.connect({ kind: 'record', recordId: view.id })).ok).toBe(true)
        const runtimeIdOf = (host: FakeRemoteRuntime) => host.behavior.runtimeId

        // 只改地址（token 保留）：重连拨新地址，状态目标跟随实际落点，旧地址零新增握手
        controller.hosts.save({ id: view.id, name: '存档主机', host: '127.0.0.1', port: moved.port })
        runtime.dropAllClients()
        await waitFor(() => controller.getStatus().hostInfo?.runtimeId === runtimeIdOf(moved))
        expect(runtime.authCount).toBe(1)
        expect(moved.lastAuthFrame).toMatchObject({ payload: { token: REMOTE_TOKEN } })
        expect(controller.getStatus()).toMatchObject({ phase: 'connected', target: { host: '127.0.0.1', port: moved.port } })

        // 改地址 + 换 token：新 token 只到新地址
        const rotated = 'e'.repeat(64)
        controller.hosts.save({ id: view.id, name: '存档主机', host: '127.0.0.1', port: moved.port, token: rotated })
        moved.dropAllClients()
        await waitFor(() => moved.authCount === 2)
        await waitFor(() => controller.getStatus().phase === 'connected')
        expect(moved.lastAuthFrame).toMatchObject({ payload: { token: rotated } })
        expect(runtime.authCount).toBe(1)
      } finally {
        await moved.stop()
      }
    })

    it('按存档连的会话重连时记录已被删除 → failed record-not-found（列表刷新指引），不拨旧地址', async () => {
      await runtime.start()
      const view = controller.hosts.save({ name: '存档主机', host: '127.0.0.1', port: runtime.port, token: REMOTE_TOKEN })
      expect((await controller.connect({ kind: 'record', recordId: view.id })).ok).toBe(true)
      controller.hosts.remove(view.id)
      runtime.dropAllClients()
      await waitFor(() => controller.getStatus().phase === 'failed')
      expect(lastStatus().failure).toMatchObject({ kind: 'record-not-found', detail: expect.stringContaining('主机记录已被删除') })
      expect(runtime.authCount).toBe(1)
    })

    it('restart 后上游在 ack 前断开：立即 ok:false（远端在 ack 前断开），不挂满 ack 超时、不阻塞排队操作', async () => {
      await controller.dispose()
      controller = makeController({ restartAckTimeoutMs: 1_000 })
      await runtime.start({ dropOnRestart: true })
      expect((await controller.connect(direct(runtime.port))).ok).toBe(true)

      const restarting = controller.restartRuntime()
      const disconnecting = controller.disconnect()
      // 出口是「上游断开」而非「ack 超时」：detail 区分两条路径（超时路径文案为「重启请求超时」）
      expect(await restarting).toEqual({ ok: false, detail: expect.stringContaining('远端在 ack 前断开') })
      await disconnecting
      expect(controller.getStatus().phase).toBe('idle')
    })
  })
})

const LOOPBACK_TOKEN = 'f'.repeat(64)

// ── loopback-control 单测（desktop-remote-connect M2 E11 回环控制连接；原独立文件并入——test-growth files 棘轮，真 ws 协议驱动形态与本文件同族）──
/** server 侧 hostInfo（handshakeOnce 校验的完整形态）。 */
function fakeHostInfo(): Record<string, unknown> {
  return {
    hostname: 'test-host',
    platform: 'darwin',
    osVersion: '24.0.0',
    appVersion: '9.9.9-test',
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    runtimeId: 'test-runtime-id',
    startedAt: Date.now() - 1000,
    uptime: 1,
  }
}

interface ServerBehavior { // oe-exempt:20261210:test:mock server 行为注入桩（逐用例变化的测试夹具，非抽象接口）
  /** auth 成功后、收 rebind 帧前推送的杂帧（广播先行形态）。 */
  broadcastBeforeAck?: unknown
  /** rebind 帧的应答（ack 载荷或 null = 不回执直接断开）。 */
  ackPayload: Record<string, unknown> | null
}

const openedServers: Server[] = []

async function startMockServer(behavior: ServerBehavior): Promise<number> {
  const httpServer = createServer()
  const wss = new WebSocketServer({ server: httpServer })
  wss.on('connection', (ws: WebSocket) => {
    ws.on('message', (data: RawData) => {
      const frame = JSON.parse(String(data)) as { type: string; id?: string }
      if (frame.type === 'auth') {
        ws.send(JSON.stringify({ type: 'auth.result', payload: { ok: true, runtimeId: 'test-runtime-id', hostInfo: fakeHostInfo() } }))
        return
      }
      if (frame.type === REMOTE_REMOTE_ACCESS_FRAME_TYPE) {
        if (behavior.broadcastBeforeAck !== undefined) {
          ws.send(JSON.stringify(behavior.broadcastBeforeAck))
        }
        if (behavior.ackPayload !== null) {
          ws.send(JSON.stringify({ type: REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE, id: frame.id, payload: behavior.ackPayload }))
        } else {
          ws.close()
        }
      }
    })
  })
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  openedServers.push(httpServer)
  return (httpServer.address() as AddressInfo).port
}

describe('loopback-control（M2 E11 回环控制连接）', () => {
  beforeEach(() => {
    openedServers.length = 0
  })

  afterEach(async () => {
    for (const server of openedServers.reverse()) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      wssCleanup()
    }
    openedServers.length = 0
  })

  /** server 侧 wss 引用登记（close httpServer 即随 wss 释放；此处仅显式占位防 lint 未用告警）。 */
  function wssCleanup(): void { /* httpServer.close 已覆盖 */ }

  it('happy path：ack ok:true bound=lan 原样返回', async () => {
    const port = await startMockServer({ ackPayload: { ok: true, bound: 'lan' } })
    const ack = await sendRuntimeRemoteAccessFrame(port, LOOPBACK_TOKEN, true)
    expect(ack).toEqual({ ok: true, bound: 'lan' })
  })

  it('ack ok:false：detail 原样透传（不吞 server 侧失败原因）', async () => {
    const port = await startMockServer({ ackPayload: { ok: false, bound: 'lan', detail: 'listen failed: EACCES' } })
    const ack = await sendRuntimeRemoteAccessFrame(port, LOOPBACK_TOKEN, true)
    expect(ack).toEqual({ ok: false, bound: 'lan', detail: 'listen failed: EACCES' })
  })

  it('auth 后广播先行：非目标帧被跳过，ack 仍按 id 命中', async () => {
    const port = await startMockServer({
      broadcastBeforeAck: { type: 'session.snapshot', payload: { sessionId: 's1' } },
      ackPayload: { ok: true, bound: 'loopback' },
    })
    const ack = await sendRuntimeRemoteAccessFrame(port, LOOPBACK_TOKEN, false)
    expect(ack).toEqual({ ok: true, bound: 'loopback' })
  })

  it('server 无回执先断开：closed 分类抛出', async () => {
    const port = await startMockServer({ ackPayload: null })
    await expect(sendRuntimeRemoteAccessFrame(port, LOOPBACK_TOKEN, true)).rejects.toThrow(/关闭了控制连接/)
  })

  it('ack 载荷畸形（缺 bound）：protocol-error 抛出', async () => {
    const port = await startMockServer({ ackPayload: { ok: true } })
    await expect(sendRuntimeRemoteAccessFrame(port, LOOPBACK_TOKEN, true)).rejects.toThrow(/载荷形态异常/)
  })

  it('端口不可达（runtime 未运行）：连接层失败抛出（R3 帧不可达形态）', async () => {
    // port 0 没有监听者：连接即拒（ECONNREFUSED 族）
    await expect(sendRuntimeRemoteAccessFrame(0, LOOPBACK_TOKEN, true)).rejects.toThrow()
  })
})
