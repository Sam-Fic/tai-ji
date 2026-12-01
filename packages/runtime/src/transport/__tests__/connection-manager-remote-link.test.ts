/**
 * ConnectionManager 远程互连面单测（desktop-remote-connect M1，runtime 侧 Stream R）：
 * - auth ack 扩展 RuntimeHostInfo：字段来源逐项锚定（os 模块 / 组合根注入 / 契约常量），
 *   裸跑形态（无 runtimeId）不回传残缺 hostInfo
 * - WS 心跳：连续 2 次无 pong 断开；活连接（自动 pong）不受影响
 * - runtime.restart 受理：ack 帧（id 关联）+ 约定退出码受控退出；pre-auth 帧走丢弃策略
 *
 * 时序等待取最小可行值（项目测试规约）：心跳用例经 heartbeatIntervalMs 注入 10ms 节拍，
 * 生产缺省恒 10s（HEARTBEAT_INTERVAL_MS）；restart 退出延迟为生产常量 100ms（唯一等待）。
 */
import { hostname, platform, release } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import {
  REMOTE_PROTOCOL_VERSION,
  REMOTE_RESTART_ACK_FRAME_TYPE,
  REMOTE_RESTART_EXIT_CODE,
  REMOTE_RESTART_FRAME_TYPE,
} from '@taiji/shared'
import { ConnectionManager, type ConnectionManagerOptions } from '../connection-manager.js'

/** spawn 通道 token（判据无关，仅通道在场即可——64 位 hex 形态对齐真实凭据）。 */
const SPAWN_TOKEN = 'f'.repeat(64)
/** 测试注入的应用版本（与组合根注入形态同构，断言锚定透传）。 */
const TEST_APP_VERSION = '9.9.9-test'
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

async function startManager(authToken: string | null, options: ConnectionManagerOptions = {}): Promise<Harness> {
  const conn = new ConnectionManager(0, {
    onConnect: () => {},
    onMessage: async () => {},
    sendError: () => {},
  }, authToken, options)
  await conn.start()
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
): Promise<{ ws: WebSocket; authPayload: AuthResultPayload }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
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
    it('认证成功回执附完整 hostInfo（os 模块 / 注入值 / 契约常量逐字段锚定）', async () => {
      opened.push(await startManager(SPAWN_TOKEN, {
        runtimeId: 'test-runtime-id',
        appVersion: TEST_APP_VERSION,
      }))
      const { authPayload } = await connectAndAuth(opened[0].port, SPAWN_TOKEN)

      expect(authPayload.ok).toBe(true)
      expect(authPayload.runtimeId).toBe('test-runtime-id')
      expect(authPayload.hostInfo).toEqual({
        hostname: hostname(),
        platform: platform(),
        osVersion: release(),
        appVersion: TEST_APP_VERSION,
        protocolVersion: REMOTE_PROTOCOL_VERSION,
        runtimeId: 'test-runtime-id',
        startedAt: expect.any(Number),
      })
      // startedAt = 进程启动时刻（epoch ms）：不超前当前时刻，且是有限数值。
      const startedAt = (authPayload.hostInfo as { startedAt: number }).startedAt
      expect(startedAt).toBeLessThanOrEqual(Date.now())
      expect(Number.isFinite(startedAt)).toBe(true)
    })

    it('裸跑形态（无 runtimeId 注入）→ runtimeId null 且不回传 hostInfo（不造残缺形态）', async () => {
      opened.push(await startManager(SPAWN_TOKEN))
      const { authPayload } = await connectAndAuth(opened[0].port, SPAWN_TOKEN)

      expect(authPayload).toMatchObject({ ok: true, runtimeId: null })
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
      // 显式收尾：pre-auth 连接不在 authed 池，conn.stop() 不覆盖，须本用例自行关闭，
      // 否则 afterEach 的 stop() 等不到全部连接结束而挂起。
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve())
        ws.close()
      })
    })
  })
})
