/**
 * ConnectionManager 远程互连面单测（desktop-remote-connect M1，runtime 侧 Stream R）：
 * - auth ack 扩展 RuntimeHostInfo：字段来源逐项锚定（组合根注入 hostEnvironment /
 *   appVersion / runtimeId / 契约常量），注入数据源缺失（无 runtimeId 或无
 *   hostEnvironment）不回传残缺 hostInfo
 * - WS 心跳：连续 2 次无 pong 断开；活连接（自动 pong）不受影响
 * - runtime.restart 受理：ack 帧（id 关联）+ 约定退出码受控退出；pre-auth 帧走丢弃策略；
 *   注入 onRestartRequested 时受控退出改经回调（组合根接 graceful shutdown 链）
 * - pre-auth 畸形帧：JSON 合法但非对象（字面 null）不逃逸异常、连接不断开
 * - stop()：未认证连接一并关闭（关停不被握手前的连接挂住）
 *
 * 时序等待取最小可行值（项目测试规约）：心跳用例经 heartbeatIntervalMs 注入 10ms 节拍，
 * 生产缺省恒 10s（HEARTBEAT_INTERVAL_MS）；restart 退出延迟为生产常量 100ms（唯一等待）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Server as HttpServerType } from 'node:http'
import { networkInterfaces } from 'node:os'
import { WebSocket } from 'ws'
import {
  REMOTE_PROTOCOL_VERSION,
  REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE,
  REMOTE_REMOTE_ACCESS_FRAME_TYPE,
  REMOTE_RESTART_ACK_FRAME_TYPE,
  REMOTE_RESTART_EXIT_CODE,
  REMOTE_RESTART_FRAME_TYPE,
} from '@taiji/shared'
import { ConnectionManager, type ConnectionCallbacks, type ConnectionManagerOptions } from '../connection-manager.js'

/** spawn 通道 token（判据无关，仅通道在场即可——64 位 hex 形态对齐真实凭据）。 */
const SPAWN_TOKEN = 'f'.repeat(64)
/** 测试注入的应用版本（与组合根注入形态同构，断言锚定透传）。 */
const TEST_APP_VERSION = '9.9.9-test'
/** 测试注入的主机环境（与组合根 node:os 解析形态同构，断言锚定透传）。 */
const TEST_HOST_ENVIRONMENT = { hostname: 'test-host.example', platform: 'test-platform', osVersion: 'test-os-version' }
/** 心跳测试节拍：3 个 tick 内可证明「连续 2 次无 pong → 断开」的最小值。 */
const HEARTBEAT_TEST_INTERVAL_MS = 10

interface Harness { // oe-exempt:20261201:test:测试夹具形状契约（manager+port 成对传递，沿用仓内 Harness 先例）
  port: number
  conn: ConnectionManager
}

interface AuthResultPayload { // oe-exempt:20261201:test:wire 契约 auth.result 载荷的测试侧形状锚（生产源在 protocol.ts）
  ok?: boolean
  runtimeId?: string | null
  reason?: string
  hostInfo?: Record<string, unknown>
}

async function startManager(authToken: string | null, options: ConnectionManagerOptions = {}, startHost: string = '127.0.0.1'): Promise<Harness> {
  const conn = new ConnectionManager(0, {
    onConnect: () => {},
    onMessage: async () => {},
    sendError: () => {},
  }, authToken, options)
  await conn.start(startHost)
  const httpServer = (conn as unknown as { httpServer: { address: () => { port: number } } }).httpServer
  const addr = httpServer.address()
  if (!addr) throw new Error('httpServer has no address after start()')
  return { port: addr.port, conn }
}

/** 建连 + 发 auth + 等 auth.result（后续消息继续派发到 collector）。 */
async function connectAndAuth(
  port: number,
  token: string | null,
  collector?: (msg: { type: string; id?: string; payload?: Record<string, unknown> }) => void,
  host = '127.0.0.1',
): Promise<{ ws: WebSocket; authPayload: AuthResultPayload }> {
  const ws = new WebSocket(`ws://${host}:${port}`)
  const authPayload = await new Promise<AuthResultPayload>((resolve, reject) => {
    ws.on('error', reject)
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data)) as { type: string; id?: string; payload?: Record<string, unknown> }
      collector?.(msg)
      if (msg.type === 'auth.result') resolve(msg.payload as AuthResultPayload)
    })
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'auth', payload: token === null ? {} : { token } }))
    })
  })
  return { ws, authPayload }
}

/** WS OPEN 状态码（本文件用例内部判活用；与生产 broker 的 WS_OPEN 同语义）。 */
const WS_OPEN_STATE = WebSocket.OPEN
/** WS CLOSING = 2：close() 已发关闭帧、TCP 未断的握手窗口态（C1-F2 判定锚点）。 */
const WS_CLOSING_STATE = WebSocket.CLOSING

/** 本机非回环 IPv4（关态踢非回环用例的 LAN 对端来源；无则该用例 skip）。 */
function findLanIpv4(): string | null {
  for (const list of Object.values(networkInterfaces())) {
    for (const entry of list ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address
    }
  }
  return null
}

/** 协议层 ping→pong 判活：换绑后老连接的 socket 级存活信号（不经应用层路由）。 */
function expectPong(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const onPong = (): void => {
      cleanup()
      resolve()
    }
    const onError = (err: Error): void => {
      cleanup()
      reject(err)
    }
    const cleanup = (): void => {
      ws.removeListener('pong', onPong)
      ws.removeListener('error', onError)
    }
    ws.on('pong', onPong)
    ws.on('error', onError)
    ws.ping()
  })
}

describe('ConnectionManager 远程互连面（desktop-remote-connect M1）', () => {
  const opened: Harness[] = []
  let exitSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    // restart 受理路径会 process.exit——mock 掉防止杀掉测试 worker；断言只看调用码。
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as unknown as () => never)
  })

  afterEach(async () => {
    exitSpy.mockRestore()
    for (const harness of opened.reverse()) await harness.conn.stop()
    opened.length = 0
  })

  describe('auth ack 扩展 RuntimeHostInfo', () => {
    it('认证成功回执附完整 hostInfo（hostEnvironment / appVersion / runtimeId / 契约常量逐字段锚定）', async () => {
      opened.push(await startManager(SPAWN_TOKEN, {
        runtimeId: 'test-runtime-id',
        appVersion: TEST_APP_VERSION,
        hostEnvironment: TEST_HOST_ENVIRONMENT,
      }))
      const { authPayload } = await connectAndAuth(opened[0].port, SPAWN_TOKEN)

      expect(authPayload.ok).toBe(true)
      expect(authPayload.runtimeId).toBe('test-runtime-id')
      expect(authPayload.hostInfo).toEqual({
        hostname: TEST_HOST_ENVIRONMENT.hostname,
        platform: TEST_HOST_ENVIRONMENT.platform,
        osVersion: TEST_HOST_ENVIRONMENT.osVersion,
        appVersion: TEST_APP_VERSION,
        protocolVersion: REMOTE_PROTOCOL_VERSION,
        runtimeId: 'test-runtime-id',
        startedAt: expect.any(Number),
        uptime: expect.any(Number),
      })
      // startedAt = 进程启动时刻（epoch ms）：不超前当前时刻，且是有限数值。
      const startedAt = (authPayload.hostInfo as { startedAt: number }).startedAt
      expect(startedAt).toBeLessThanOrEqual(Date.now())
      expect(Number.isFinite(startedAt)).toBe(true)
      // uptime = 进程已运行秒数（process.uptime()）：非负且有限。
      const uptime = (authPayload.hostInfo as { uptime: number }).uptime
      expect(uptime).toBeGreaterThanOrEqual(0)
      expect(Number.isFinite(uptime)).toBe(true)
    })

    it('裸跑形态（无 runtimeId 注入）→ runtimeId null 且不回传 hostInfo（不造残缺形态）', async () => {
      opened.push(await startManager(SPAWN_TOKEN))
      const { authPayload } = await connectAndAuth(opened[0].port, SPAWN_TOKEN)

      expect(authPayload).toMatchObject({ ok: true, runtimeId: null })
      expect('hostInfo' in authPayload).toBe(false)
    })

    it('hostEnvironment 未注入（裸跑直起 runtime）→ 即使 runtimeId 在场也不回传 hostInfo（注入数据源缺失不造残缺）', async () => {
      opened.push(await startManager(SPAWN_TOKEN, { runtimeId: 'test-runtime-id' }))
      const { authPayload } = await connectAndAuth(opened[0].port, SPAWN_TOKEN)

      expect(authPayload).toMatchObject({ ok: true, runtimeId: 'test-runtime-id' })
      expect('hostInfo' in authPayload).toBe(false)
    })
  })

  describe('WS 心跳（server 侧 ping，连续 2 次无 pong 断开）', () => {
    it('无 pong 客户端（autoPong=false）在 2 个连续无应答 ping 后被 terminate', async () => {
      opened.push(await startManager(SPAWN_TOKEN, { heartbeatIntervalMs: HEARTBEAT_TEST_INTERVAL_MS }))
      const dead = new WebSocket(`ws://127.0.0.1:${opened[0].port}`, { autoPong: false })
      await new Promise<void>((resolve, reject) => {
        dead.on('open', resolve)
        dead.on('error', reject)
      })

      // terminate 的确定性信号 = close 事件本身，直接 await 信号而非轮询就绪态。
      await new Promise<void>((resolve) => {
        dead.once('close', () => resolve())
      })
    })

    it('活连接（自动 pong）跨多个心跳周期保持 OPEN（心跳不误杀）', async () => {
      opened.push(await startManager(SPAWN_TOKEN, { heartbeatIntervalMs: HEARTBEAT_TEST_INTERVAL_MS }))
      const { ws: live } = await connectAndAuth(opened[0].port, SPAWN_TOKEN)

      // 撑过 ≥5 个节拍（足以覆盖任意连接被 terminate 的判定窗），仍 OPEN = 未误杀。
      await new Promise((r) => setTimeout(r, HEARTBEAT_TEST_INTERVAL_MS * 5))
      expect(live.readyState).toBe(WebSocket.OPEN)
    })
  })

  describe('runtime.restart 受理（远程受控重启）', () => {
    it('authed 连接受理：ack 帧（id 关联）+ 约定退出码受控退出', async () => {
      opened.push(await startManager(SPAWN_TOKEN, { runtimeId: 'test-runtime-id', appVersion: TEST_APP_VERSION }))
      const frames: Array<{ type: string; id?: string; payload?: Record<string, unknown> }> = []
      const { ws } = await connectAndAuth(opened[0].port, SPAWN_TOKEN, (msg) => frames.push(msg))

      ws.send(JSON.stringify({ type: REMOTE_RESTART_FRAME_TYPE, id: 'rr-1', payload: {} }))

      // 受控退出的确定性信号 = process.exit 以约定码被调用（mock 调用即信号，直接 await）。
      const exitCalled = new Promise<Parameters<typeof exitSpy>[0]>((resolve) => {
        exitSpy.mockImplementationOnce((code: Parameters<typeof exitSpy>[0]) => resolve(code))
      })
      const exitCode = await exitCalled
      expect(exitCode).toBe(REMOTE_RESTART_EXIT_CODE)
      expect(frames).toContainEqual({ type: REMOTE_RESTART_ACK_FRAME_TYPE, id: 'rr-1', payload: {} })
    })

    it('pre-auth 连接不受理：无 ack、不退出（对齐 pre-auth 丢弃策略）', async () => {
      opened.push(await startManager(SPAWN_TOKEN, { runtimeId: 'test-runtime-id', appVersion: TEST_APP_VERSION }))
      const frames: Array<{ type: string }> = []
      const ws = new WebSocket(`ws://127.0.0.1:${opened[0].port}`)
      await new Promise<void>((resolve, reject) => {
        ws.on('open', resolve)
        ws.on('error', reject)
      })
      ws.on('message', (data) => frames.push(JSON.parse(String(data))))

      ws.send(JSON.stringify({ type: REMOTE_RESTART_FRAME_TYPE, id: 'rr-pre', payload: {} }))
      // 首条 pre-auth 非 auth 消息 warn 后静默丢弃——负向断言无完成信号，按
      // TEST-STRATEGY「异步等待写法」分片采样（5×10ms 每片断言），不用单次盲等。
      for (let slice = 0; slice < 5; slice += 1) {
        await new Promise((r) => setTimeout(r, 10))
        expect(frames.filter((m) => m.type === REMOTE_RESTART_ACK_FRAME_TYPE)).toEqual([])
        expect(exitSpy).not.toHaveBeenCalled()
      }
      expect(ws.readyState).toBe(WebSocket.OPEN)
      // 显式收尾：本用例的 pre-auth 连接用完即关，不留悬挂连接给 afterEach 的 stop()。
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve())
        ws.close()
      })
    })

    it('stop() 一并关闭未认证连接（1001）：关停不被握手前的连接挂住', async () => {
      // 不进 opened：本用例自己调 stop()，断言它的效果
      const harness = await startManager(SPAWN_TOKEN)
      const preAuth = new WebSocket(`ws://127.0.0.1:${harness.port}`)
      await new Promise<void>((resolve, reject) => {
        preAuth.on('open', resolve)
        preAuth.on('error', reject)
      })
      const closed = new Promise<number>((resolve) => {
        preAuth.once('close', (code) => resolve(code))
      })

      // 未认证连接不在 authed 池：修复前 stop() 不关它，httpServer.close 的回调永不触发
      await harness.conn.stop()
      expect(await closed).toBe(1001)
    })

    it('注入 onRestartRequested：受控退出改经回调（组合根接 graceful shutdown 链），管理器自身不再 process.exit', async () => {
      let markRequested: () => void = () => undefined
      const requested = new Promise<void>((resolve) => {
        markRequested = resolve
      })
      opened.push(await startManager(SPAWN_TOKEN, {
        runtimeId: 'test-runtime-id',
        appVersion: TEST_APP_VERSION,
        onRestartRequested: () => markRequested(),
      }))
      const frames: Array<{ type: string; id?: string; payload?: Record<string, unknown> }> = []
      const { ws } = await connectAndAuth(opened[0].port, SPAWN_TOKEN, (msg) => frames.push(msg))

      ws.send(JSON.stringify({ type: REMOTE_RESTART_FRAME_TYPE, id: 'rr-cb', payload: {} }))

      // 回调被调用 = 确定性信号（生产延迟 100ms，唯一等待）
      await requested
      expect(frames).toContainEqual({ type: REMOTE_RESTART_ACK_FRAME_TYPE, id: 'rr-cb', payload: {} })
      expect(exitSpy).not.toHaveBeenCalled()
    })
  })

  describe('pre-auth 畸形帧（JSON 合法但非对象）', () => {
    it('未认证连接发字面 null 帧：不逃逸异常、连接不断开（每连接 warn 一次），后续正常 auth 仍成功', async () => {
      opened.push(await startManager(SPAWN_TOKEN, { runtimeId: 'test-runtime-id', appVersion: TEST_APP_VERSION }))
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      // 进程级 uncaughtException 观测：修复前读 null.type 的 TypeError 逃逸到这里（生产 = shutdown 退出码 1）
      const escaped: unknown[] = []
      const onUncaught = (error: unknown): void => {
        escaped.push(error)
      }
      process.on('uncaughtException', onUncaught)
      try {
        const ws = new WebSocket(`ws://127.0.0.1:${opened[0].port}`)
        await new Promise<void>((resolve, reject) => {
          ws.on('open', resolve)
          ws.on('error', reject)
        })
        // 同一连接依次发：字面 null、标量、合法 auth。auth.result 到达 = 前两帧已被处理且连接仍可用
        ws.send('null')
        ws.send('42')
        const authPayload = await new Promise<AuthResultPayload>((resolve, reject) => {
          ws.on('error', reject)
          ws.on('message', (data) => {
            const msg = JSON.parse(String(data)) as { type: string; payload?: AuthResultPayload }
            if (msg.type === 'auth.result') resolve(msg.payload as AuthResultPayload)
          })
          ws.send(JSON.stringify({ type: 'auth', payload: { token: SPAWN_TOKEN } }))
        })

        expect(escaped).toEqual([])
        expect(ws.readyState).toBe(WebSocket.OPEN)
        expect(authPayload).toMatchObject({ ok: true, runtimeId: 'test-runtime-id' })
        // 丢弃告警按连接频控：两条畸形帧只 warn 首条
        expect(warnSpy).toHaveBeenCalledTimes(1)
        await new Promise<void>((resolve) => {
          ws.once('close', () => resolve())
          ws.close()
        })
      } finally {
        process.off('uncaughtException', onUncaught)
        warnSpy.mockRestore()
      }
    })
  })

  describe('runtime.remoteAccess 换绑受理（desktop-remote-connect M2）', () => {
    interface AckPayload { // oe-exempt:20261210:test:wire 契约 ack 载荷的测试侧形状锚（生产源在 protocol.ts）
      ok?: boolean
      bound?: 'lan' | 'loopback'
      detail?: string
    }

    function sendRemoteAccess(ws: WebSocket, enabled: boolean, id: string): void {
      ws.send(JSON.stringify({ type: REMOTE_REMOTE_ACCESS_FRAME_TYPE, id, payload: { enabled } }))
    }

    it('开启：ack ok bound=lan，老回环连接存活（ping→pong），新连接经换绑后 socket 进入', async () => {
      opened.push(await startManager(SPAWN_TOKEN))
      const { port } = opened[0]
      const frames: Array<{ type: string; id?: string; payload?: Record<string, unknown> }> = []
      const { ws: oldClient } = await connectAndAuth(port, SPAWN_TOKEN, (msg) => frames.push(msg))

      sendRemoteAccess(oldClient, true, 'ra-on')
      // ack 到达即换绑已 listen 完成（服务端 ack 在 listen resolve 之后回）
      const ack = await new Promise<AckPayload>((resolve, reject) => {
        oldClient.on('error', reject)
        oldClient.on('message', (data) => {
          const msg = JSON.parse(String(data)) as { type: string; id?: string; payload?: AckPayload }
          frames.push(msg as { type: string; id?: string; payload?: Record<string, unknown> })
          if (msg.type === REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE && msg.id === 'ra-on') resolve(msg.payload as AckPayload)
        })
      })
      expect(ack).toEqual({ ok: true, bound: 'lan' })

      // 老回环连接存活：协议层 ping→pong（close→listen 只停新连接接受，已升级连接不受影响）
      await expectPong(oldClient)
      expect(oldClient.readyState).toBe(WS_OPEN_STATE)

      // 新连接经换绑后 socket 进入（127.0.0.1 被 0.0.0.0 覆盖）
      const { authPayload } = await connectAndAuth(port, SPAWN_TOKEN)
      expect(authPayload.ok).toBe(true)
    })

    it('关闭：非回环已认证连接被踢（close 1008）、回环连接存活、LAN 新连接被拒', async () => {
      const lanIp = findLanIpv4()
      if (lanIp === null) return expect(findLanIpv4).toBeDefined() // 无非回环网卡环境降级跳过（kick 语义无法真验证）
      opened.push(await startManager(SPAWN_TOKEN))
      const { port } = opened[0]
      const { ws: loopClient } = await connectAndAuth(port, SPAWN_TOKEN)

      // 先开启（换绑 0.0.0.0，LAN 地址可达），LAN 客户端连入并认证
      sendRemoteAccess(loopClient, true, 'ra-on-2')
      await new Promise<AckPayload>((resolve, reject) => {
        loopClient.on('error', reject)
        loopClient.on('message', (data) => {
          const msg = JSON.parse(String(data)) as { type: string; id?: string; payload?: AckPayload }
          if (msg.type === REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE && msg.id === 'ra-on-2') resolve(msg.payload as AckPayload)
        })
      })
      const lan = await connectAndAuth(port, SPAWN_TOKEN, undefined, lanIp)
      expect(lan.authPayload.ok).toBe(true)
      const lanClosed = new Promise<number>((resolve) => {
        lan.ws.once('close', (code) => resolve(code))
      })

      // 关闭：非回环连接先被踢（1008），再换绑回 127.0.0.1；ack ok bound=loopback
      const frames: Array<{ type: string; id?: string; payload?: Record<string, unknown> }> = []
      loopClient.on('message', (data) => {
        const msg = JSON.parse(String(data)) as { type: string; id?: string; payload?: Record<string, unknown> }
        frames.push(msg)
      })
      sendRemoteAccess(loopClient, false, 'ra-off')
      expect(await lanClosed).toBe(1008)
      await expectPong(loopClient)
      await vi.waitFor(() => {
        expect(frames).toContainEqual({
          type: REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE,
          id: 'ra-off',
          payload: { ok: true, bound: 'loopback' },
        })
      }, { interval: 1 })

      // LAN 新连接被拒（127.0.0.1 绑定后 LAN 地址不可达，ECONNREFUSED 即确定性拒绝信号）
      await expect(
        new Promise<void>((resolve, reject) => {
          const probe = new WebSocket(`ws://${lanIp}:${port}`)
          probe.on('open', () => {
            probe.close()
            reject(new Error('LAN connection should have been rejected'))
          })
          probe.on('error', (err) => {
            probe.terminate()
            resolve() // error 事件即拒接（ECONNREFUSED 族）；resolve 后终止探针
            void err
          })
        }),
      ).resolves.toBeUndefined()
    })

    it('C1-F2：踢除后关闭握手窗口内的残留帧被丢弃（不解析不路由不写盘）', async () => {
      const lanIp = findLanIpv4()
      if (lanIp === null) return expect(findLanIpv4).toBeDefined() // 无非回环网卡环境降级跳过（kick 语义无法真验证）
      // 回调探针：判定对象 = 残留帧是否触达 onMessage（业务路由）/ sendError（解析失败回执）
      const onMessage = vi.fn<ConnectionCallbacks['onMessage']>(async () => {})
      const sendError = vi.fn<ConnectionCallbacks['sendError']>()
      const conn = new ConnectionManager(0, { onConnect: () => {}, onMessage, sendError }, SPAWN_TOKEN, {})
      await conn.start('127.0.0.1')
      const httpServer = (conn as unknown as { httpServer: HttpServerType }).httpServer
      const addr = httpServer.address()
      if (addr === null || typeof addr !== 'object') throw new Error('httpServer has no address after start()')
      const port = addr.port
      opened.push({ port, conn })

      const { ws: loopClient } = await connectAndAuth(port, SPAWN_TOKEN)
      // 开态（0.0.0.0）后 LAN 客户端连入并认证：非回环已认证连接 = 踢除对象
      sendRemoteAccess(loopClient, true, 'ra-on-c1f2')
      await new Promise<AckPayload>((resolve, reject) => {
        loopClient.on('error', reject)
        loopClient.on('message', (data) => {
          const msg = JSON.parse(String(data)) as { type: string; id?: string; payload?: AckPayload }
          if (msg.type === REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE && msg.id === 'ra-on-c1f2') resolve(msg.payload as AckPayload)
        })
      })
      const lan = await connectAndAuth(port, SPAWN_TOKEN, undefined, lanIp)
      expect(lan.authPayload.ok).toBe(true)
      const lanClosed = new Promise<number>((resolve) => {
        lan.ws.once('close', (code) => resolve(code))
      })

      // 踢除与残留帧都作用于服务端 socket：按捕获的对端地址取回服务端侧实例
      const remoteAddresses = (conn as unknown as { remoteAddresses: Map<WebSocket, string> }).remoteAddresses
      const lanServerWs = [...remoteAddresses.entries()].find(([, address]) => address === lanIp)?.[0]
      if (lanServerWs === undefined) throw new Error('server-side LAN socket not tracked by remoteAddresses')

      // 对照：未踢前同一 ws 上的业务帧会被路由（下方静默才能归因于踢除门禁而非其它原因）
      lanServerWs.emit('message', Buffer.from(JSON.stringify({ type: 'session.list', id: 'pre-kick' })))
      expect(onMessage).toHaveBeenCalledTimes(1)
      expect(onMessage.mock.calls[0]?.[0]).toMatchObject({ type: 'session.list', id: 'pre-kick' })

      // 触发踢除：私有入口直调——经端口帧触发时「帧落在关闭握手窗口内」的时序不可控，
      // 而窗口语义正是本用例的判定对象。调用后 readyState=CLOSING（关闭帧已发、TCP 未断）。
      ;(conn as unknown as { kickNonLoopbackClients: () => void }).kickNonLoopbackClients()
      expect(lanServerWs.readyState).toBe(WS_CLOSING_STATE)
      // 连接仍在已认证池（清理要等 close 事件）——丢失只能归因于踢除门禁，不是认证墙
      expect((conn as unknown as { authedConnections: Set<WebSocket> }).authedConnections.has(lanServerWs)).toBe(true)

      // 关闭握手窗口内到达的残留帧：合法业务帧不路由，畸形帧不解析（门禁在 JSON.parse 之前）
      lanServerWs.emit('message', Buffer.from(JSON.stringify({ type: 'session.list', id: 'after-kick' })))
      lanServerWs.emit('message', Buffer.from('{'))
      expect(onMessage).toHaveBeenCalledTimes(1)
      expect(sendError).not.toHaveBeenCalled()

      // 门禁按连接生效：同一时刻未被踢的回环连接帧照常路由（不是全局丢弃）
      const loopServerWs = [...(conn as unknown as { authedConnections: Set<WebSocket> }).authedConnections]
        .find((candidate) => candidate !== lanServerWs)
      if (loopServerWs === undefined) throw new Error('server-side loopback socket not tracked by authedConnections')
      loopServerWs.emit('message', Buffer.from(JSON.stringify({ type: 'session.list', id: 'loop-control' })))
      expect(onMessage).toHaveBeenCalledTimes(2)

      // 踢除本身照常生效：对端收到 1008，回环连接存活
      expect(await lanClosed).toBe(1008)
      await expectPong(loopClient)
    })

    it('pre-auth 连接不受理：无 ack、监听不变（对齐 pre-auth 丢弃策略）', async () => {
      opened.push(await startManager(SPAWN_TOKEN))
      const frames: Array<{ type: string }> = []
      const ws = new WebSocket(`ws://127.0.0.1:${opened[0].port}`)
      await new Promise<void>((resolve, reject) => {
        ws.on('open', resolve)
        ws.on('error', reject)
      })
      ws.on('message', (data) => frames.push(JSON.parse(String(data)) as { type: string }))

      ws.send(JSON.stringify({ type: REMOTE_REMOTE_ACCESS_FRAME_TYPE, id: 'ra-pre', payload: { enabled: true } }))
      // 负向断言无完成信号，按 TEST-STRATEGY「异步等待写法」分片采样（5×10ms 每片断言）
      for (let slice = 0; slice < 5; slice += 1) {
        await new Promise((r) => setTimeout(r, 10))
        expect(frames.filter((m) => m.type === REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE)).toEqual([])
      }
      expect(ws.readyState).toBe(WS_OPEN_STATE)
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve())
        ws.close()
      })
    })

    it('畸形载荷（enabled 非 boolean）：ack ok:false 携 detail，监听不变', async () => {
      opened.push(await startManager(SPAWN_TOKEN))
      const { port, conn } = opened[0]
      const { ws } = await connectAndAuth(port, SPAWN_TOKEN)

      ws.send(JSON.stringify({ type: REMOTE_REMOTE_ACCESS_FRAME_TYPE, id: 'ra-bad', payload: { enabled: 'yes' } }))
      const ack = await new Promise<AckPayload>((resolve, reject) => {
        ws.on('error', reject)
        ws.on('message', (data) => {
          const msg = JSON.parse(String(data)) as { type: string; id?: string; payload?: AckPayload }
          if (msg.type === REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE && msg.id === 'ra-bad') resolve(msg.payload as AckPayload)
        })
      })
      expect(ack.ok).toBe(false)
      expect(ack.detail).toContain('boolean')
      // bound = 当前实际绑定面（本实例回环启动 → loopback），不是写死的字面量/目标面
      expect(ack.bound).toBe('loopback')
      // 监听不变：同端口回环新连接照常进入（未发生任何换绑）
      const addr = (conn as unknown as { httpServer: { address: () => { address: string } } }).httpServer.address()
      expect(addr?.address).toBe('127.0.0.1')
    })

    it('畸形载荷的 ack bound = 当前实际绑定面（LAN 启动 → lan，不再写死 loopback）', async () => {
      opened.push(await startManager(SPAWN_TOKEN, {}, '0.0.0.0'))
      const { port } = opened[0]
      const { ws } = await connectAndAuth(port, SPAWN_TOKEN)

      ws.send(JSON.stringify({ type: REMOTE_REMOTE_ACCESS_FRAME_TYPE, id: 'ra-bad-lan', payload: { enabled: 'yes' } }))
      const ack = await new Promise<AckPayload>((resolve, reject) => {
        ws.on('error', reject)
        ws.on('message', (data) => {
          const msg = JSON.parse(String(data)) as { type: string; id?: string; payload?: AckPayload }
          if (msg.type === REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE && msg.id === 'ra-bad-lan') resolve(msg.payload as AckPayload)
        })
      })
      expect(ack.ok).toBe(false)
      // 非法载荷不改监听态：绑定面还是 LAN，ack 必须如实报 lan
      expect(ack.bound).toBe('lan')
    })

    it('同 tick 双帧：在途换绑期间第二帧被拒（ack ok:false detail in-flight），终态后恢复受理', async () => {
      opened.push(await startManager(SPAWN_TOKEN))
      const { port, conn } = opened[0]
      const { ws } = await connectAndAuth(port, SPAWN_TOKEN)
      const acks: Array<{ id?: string; payload: AckPayload }> = []
      ws.on('message', (data) => {
        const msg = JSON.parse(String(data)) as { type: string; id?: string; payload?: AckPayload }
        if (msg.type === REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE) acks.push({ id: msg.id, payload: msg.payload as AckPayload })
      })
      const waitAck = async (id: string): Promise<AckPayload> => {
        await vi.waitFor(() => {
          expect(acks.some((a) => a.id === id)).toBe(true)
        }, { interval: 1 })
        return acks.find((a) => a.id === id)!.payload
      }

      // 同 tick 背靠背双帧：第二帧在第一帧换绑在途时到达（同步拒绝路径先回 ack）
      sendRemoteAccess(ws, true, 'ra-serial-1')
      sendRemoteAccess(ws, false, 'ra-serial-2')
      const second = await waitAck('ra-serial-2')
      expect(second.ok).toBe(false)
      expect(second.detail).toContain('in-flight')
      // DR-4：bound 填当前实际绑定面（enable 在途、旧绑定 loopback 尚未变更）非占位值
      expect(second.bound).toBe('loopback')
      const first = await waitAck('ra-serial-1')
      expect(first).toEqual({ ok: true, bound: 'lan' })
      // 终态 = 先到帧的语义：绑定面 lan（第二帧未触碰监听态）
      const addr = (conn as unknown as { httpServer: { address: () => { address: string } } }).httpServer.address()
      expect(addr?.address).toBe('0.0.0.0')
      // 终态后标志已清：第三帧正常受理（换绑回 loopback 成功）
      sendRemoteAccess(ws, false, 'ra-serial-3')
      expect(await waitAck('ra-serial-3')).toEqual({ ok: true, bound: 'loopback' })
      await expectPong(ws)
    })

    it('DR-4：in-flight 拒绝的 ack bound 填当前实际绑定面（lan 起始 + disable 在途 → bound lan 非占位 loopback）', async () => {
      // spawn 即 0.0.0.0（lan 起始）；disable 帧先到（lan→loopback 换绑在途），
      // enable 帧后到被拒——此时监听态其实是 lan（旧绑定），占位值 'loopback' 会误导
      opened.push(await startManager(SPAWN_TOKEN, {}, '0.0.0.0'))
      const { conn } = opened[0]
      const { ws } = await connectAndAuth(opened[0].port, SPAWN_TOKEN)
      const acks: Array<{ id?: string; payload: AckPayload }> = []
      ws.on('message', (data) => {
        const msg = JSON.parse(String(data)) as { type: string; id?: string; payload?: AckPayload }
        if (msg.type === REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE) acks.push({ id: msg.id, payload: msg.payload as AckPayload })
      })
      const waitAck = async (id: string): Promise<AckPayload> => {
        await vi.waitFor(() => {
          expect(acks.some((a) => a.id === id)).toBe(true)
        }, { interval: 1 })
        return acks.find((a) => a.id === id)!.payload
      }

      sendRemoteAccess(ws, false, 'ra-lan-dis-1')
      sendRemoteAccess(ws, true, 'ra-lan-dis-2')
      const rejected = await waitAck('ra-lan-dis-2')
      expect(rejected.ok).toBe(false)
      expect(rejected.detail).toContain('in-flight')
      expect(rejected.bound).toBe('lan')
      // 先到帧终态：绑定面回落 loopback
      const first = await waitAck('ra-lan-dis-1')
      expect(first).toEqual({ ok: true, bound: 'loopback' })
      const addr = (conn as unknown as { httpServer: { address: () => { address: string } } }).httpServer.address()
      expect(addr?.address).toBe('127.0.0.1')
    })

    it('listen 失败注入：立即回绑原绑定面（ack ok:false 携回滚 detail，监听拓扑不留残态）', async () => {
      opened.push(await startManager(SPAWN_TOKEN))
      const { port, conn } = opened[0]
      const { ws } = await connectAndAuth(port, SPAWN_TOKEN)
      const httpServer = (conn as unknown as { httpServer: HttpServerType }).httpServer
      // 注入：目标绑定面（0.0.0.0）的 listen 原语直接失败（nextTick emit error），
      // 回滚 listen（127.0.0.1）放行——验证 close→listen 两步失败分支的回滚路径
      const origListen = httpServer.listen.bind(httpServer)
      const listenSpy = vi.spyOn(httpServer, 'listen').mockImplementation(((portArg: number, host: string, cb?: () => void) => {
        if (host === '0.0.0.0') {
          const err = new Error('listen EADDRINUSE: address already in use') as NodeJS.ErrnoException
          err.code = 'EADDRINUSE'
          process.nextTick(() => httpServer.emit('error', err))
          return httpServer
        }
        return origListen(portArg, host, cb)
      }) as typeof httpServer.listen)
      try {
        sendRemoteAccess(ws, true, 'ra-rollback')
        const ack = await new Promise<AckPayload>((resolve, reject) => {
          ws.on('error', reject)
          ws.on('message', (data) => {
            const msg = JSON.parse(String(data)) as { type: string; id?: string; payload?: AckPayload }
            if (msg.type === REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE && msg.id === 'ra-rollback') resolve(msg.payload as AckPayload)
          })
        })
        expect(ack.ok).toBe(false)
        expect(ack.detail).toContain('EADDRINUSE')
        expect(ack.detail).toContain('rolled back')
        // bound = 失败当时的实际绑定面（回滚后 = 原绑定面 loopback，不是请求的目标面 lan）
        expect(ack.bound).toBe('loopback')
        // DR-2：reverted-to 标记在场（main 侧凭它恢复点击前文件值而非回写关态）
        expect(ack.detail).toContain('reverted-to:127.0.0.1')
        // 监听拓扑恢复原态：绑定面仍回环，新连接照常进入（无监听残态已消除）
        const addr = httpServer.address()
        expect(addr !== null && typeof addr === 'object' && addr.address === '127.0.0.1').toBe(true)
        const reentry = await connectAndAuth(port, SPAWN_TOKEN)
        expect(reentry.authPayload.ok).toBe(true)
        await expectPong(ws)
      } finally {
        listenSpy.mockRestore()
      }
    })

    it('listen 失败且回滚也失败：不可恢复残态响亮显形（console.error + ack ok:false 不吞原始错误）', async () => {
      opened.push(await startManager(SPAWN_TOKEN))
      const { conn } = opened[0]
      const { ws } = await connectAndAuth(opened[0].port, SPAWN_TOKEN)
      const httpServer = (conn as unknown as { httpServer: HttpServerType }).httpServer
      // 两次 listen（目标 + 回滚）都注入失败：不可恢复残态，验证响应面显形
      const listenSpy = vi.spyOn(httpServer, 'listen').mockImplementation(((portArg: number, host: string, cb?: () => void) => {
        void host
        void portArg
        void cb
        const err = new Error('listen EADDRINUSE: address already in use') as NodeJS.ErrnoException
        err.code = 'EADDRINUSE'
        process.nextTick(() => httpServer.emit('error', err))
        return httpServer
      }) as typeof httpServer.listen)
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        sendRemoteAccess(ws, true, 'ra-both-fail')
        const ack = await new Promise<AckPayload>((resolve, reject) => {
          ws.on('error', reject)
          ws.on('message', (data) => {
            const msg = JSON.parse(String(data)) as { type: string; id?: string; payload?: AckPayload }
            if (msg.type === REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE && msg.id === 'ra-both-fail') resolve(msg.payload as AckPayload)
          })
        })
        expect(ack.ok).toBe(false)
        expect(ack.detail).toContain('EADDRINUSE')
        expect(ack.detail).toContain('restart')
        // 回滚也失败（listener down）：bound 报最近成功态（loopback）——无监听可报，不虚报目标面
        expect(ack.bound).toBe('loopback')
        // 响亮显形：不可恢复残态在 console.error 留痕（含 DOWN + 双侧错误信息）
        const loud = errorSpy.mock.calls.map((c) => c.join(' ')).join('\n')
        expect(loud).toContain('DOWN')
        expect(loud).toContain('EADDRINUSE')
      } finally {
        listenSpy.mockRestore()
        errorSpy.mockRestore()
      }
    })
  })
})

describe('/health 探针形状（desktop-remote-connect M2 局域网扫描 B 期）', () => {
  const opened: Harness[] = []

  afterEach(async () => {
    for (const harness of opened.reverse()) await harness.conn.stop()
    opened.length = 0
  })

  interface HealthBody { // oe-exempt:20261210:test:wire 契约 /health 载荷的测试侧形状锚（生产源在 connection-manager）
    status?: string
    uptime?: number
    app?: string
    hostname?: string
    platform?: string
    osVersion?: string
    appVersion?: string
    protocolVersion?: number
    runtimeId?: string
    token?: string
  }

  async function getHealth(port: number): Promise<{ keys: string[]; body: HealthBody }> {
    const res = await fetch(`http://127.0.0.1:${port}/health`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as HealthBody
    return { keys: Object.keys(body).sort(), body }
  }

  function sendRemoteAccess(ws: WebSocket, enabled: boolean, id: string): void {
    ws.send(JSON.stringify({ type: REMOTE_REMOTE_ACCESS_FRAME_TYPE, id, payload: { enabled } }))
  }

  function awaitRemoteAccessAck(ws: WebSocket, id: string): Promise<void> {
    return new Promise((resolve, reject) => {
      ws.on('error', reject)
      ws.on('message', (data) => {
        const msg = JSON.parse(String(data)) as { type: string; id?: string }
        if (msg.type === REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE && msg.id === id) resolve()
      })
    })
  }

  it('关态（回环绑定）恰 {status, uptime}：既有消费方形状逐字段不变（S2）', async () => {
    opened.push(await startManager(SPAWN_TOKEN))
    const { keys, body } = await getHealth(opened[0]!.port)
    expect(keys).toEqual(['status', 'uptime'])
    expect(body.status).toBe('ok')
    expect(typeof body.uptime).toBe('number')
    expect(body.app).toBeUndefined()
    expect(body.runtimeId).toBeUndefined()
    expect(body.token).toBeUndefined()
  })

  it('开态（spawn 即 0.0.0.0）恰八字段：status/uptime + app/hostname/platform/osVersion/appVersion/protocolVersion（与 buildHostInfo 同源、不含秘密）', async () => {
    opened.push(await startManager(SPAWN_TOKEN, { appVersion: TEST_APP_VERSION, hostEnvironment: TEST_HOST_ENVIRONMENT, runtimeId: 'rid-1' }, '0.0.0.0'))
    const { keys, body } = await getHealth(opened[0]!.port)
    expect(keys).toEqual(['app', 'appVersion', 'hostname', 'osVersion', 'platform', 'protocolVersion', 'status', 'uptime'])
    expect(body.status).toBe('ok')
    expect(body.app).toBe('taiji')
    expect(body.hostname).toBe(TEST_HOST_ENVIRONMENT.hostname)
    expect(body.platform).toBe(TEST_HOST_ENVIRONMENT.platform)
    expect(body.osVersion).toBe(TEST_HOST_ENVIRONMENT.osVersion)
    expect(body.appVersion).toBe(TEST_APP_VERSION)
    expect(body.protocolVersion).toBe(REMOTE_PROTOCOL_VERSION)
    expect(body.runtimeId).toBeUndefined()
    expect(body.token).toBeUndefined()
  })

  it('换绑链路形状跟随：回环 spawn → 帧开 → 八字段；帧关 → 回到恰两字段（开态判定锚在绑定面事实）', async () => {
    opened.push(await startManager(SPAWN_TOKEN, { appVersion: TEST_APP_VERSION, hostEnvironment: TEST_HOST_ENVIRONMENT }))
    const { port } = opened[0]!
    const { keys: offKeys } = await getHealth(port)
    expect(offKeys).toEqual(['status', 'uptime'])

    const { ws } = await connectAndAuth(port, SPAWN_TOKEN)
    sendRemoteAccess(ws, true, 'health-on')
    await awaitRemoteAccessAck(ws, 'health-on')
    const { keys: onKeys, body } = await getHealth(port)
    expect(onKeys).toEqual(['app', 'appVersion', 'hostname', 'osVersion', 'platform', 'protocolVersion', 'status', 'uptime'])
    expect(body.app).toBe('taiji')
    expect(body.protocolVersion).toBe(REMOTE_PROTOCOL_VERSION)
    expect(body.platform).toBe(TEST_HOST_ENVIRONMENT.platform)
    expect(body.osVersion).toBe(TEST_HOST_ENVIRONMENT.osVersion)

    sendRemoteAccess(ws, false, 'health-off')
    await awaitRemoteAccessAck(ws, 'health-off')
    const { keys: backKeys } = await getHealth(port)
    expect(backKeys).toEqual(['status', 'uptime'])
    ws.close()
  })
})
