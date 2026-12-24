/** @real-impl src/infra/model-api-discoverer.ts, src/infra/pi/pi-config-store.ts, src/services/config-service.ts, src/services/model-service.ts, src/services/session/session-service.ts, src/transport/server.ts */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { INTEGRATION_TESTS_ENABLED } from '../../../test-guard/integration-gate.ts'
import { WebSocket } from 'ws'
import type { ClientMessage } from '@taiji/shared'
import {
  createMockSessionServiceInstance,
  createMockConfigServiceClass,
  createMockModelServiceClass,
  createMockProcessManagerClass,
  createMockEventAdapterClass,
  createMockSkillScannerModule,
  createMockAgentScannerModule,
  mockPiProviderStoreModule,
  mockSessionFileUtilsModule,
  mockPiPathsModule,
  createMockTrashModule,
} from './helpers/service-mocks.js'

/**
 * message.send 纯转发回归（composer 四符号设计 D2：marker 半成品通道废弃）。
 *
 * [HISTORICAL] 本文件曾断言 `subagent` 字段触发 base64 marker（隐藏注释前缀）拼装——
 * 该通道在 extension 侧零消费方且经主 agent 转发违背「直达 subagent」目标，已删除。
 * 现在守住相反的方向：message.send 永远走 sendMessage 原文转发（断言全文相等，强于
 * 「不含 marker」——相等即不可能有任何前缀/包装）；旧版本 renderer 残留的 `subagent` 键
 * 被忽略（升级窗口内不 resurrect marker 行为）。
 * 定向消息的正路是 session.subagentAction(message/start)（session-service.test.ts 覆盖）。
 *
 * 边界 / 敌意 payload（原 server-subagent-boundary.test.ts，同体合并）：legacy `subagent`
 * 键的残缺形态（null / 标量 / XML 危险字符 / 超长值）同样被安全忽略、不崩溃、原文直发。
 * 每节只保留 1 条真 WS 冒烟，其余进程内直调 RuntimeServer.handleMessage（无端口 / 无握手）。
 */

// ── Mock SessionService to capture sendMessage calls ────────────
//
// 测试需要持有 sendMessageMock ref 断言转发原文，因此在 vi.mock 之外用
// createMockSessionServiceInstance 创建，再把 instance 字段铺到 class 上。

const { instance: sessionServiceInstance, sendMessageMock } =
  createMockSessionServiceInstance()

vi.mock('../src/services/session/session-service.js', () => {
  return {
    SessionService: class MockSessionService {
      sendMessage = sessionServiceInstance.sendMessage
      listPersistedSessions = sessionServiceInstance.listPersistedSessions
      getSummary = sessionServiceInstance.getSummary
      getHistory = sessionServiceInstance.getHistory
      create = sessionServiceInstance.create
      delete = sessionServiceInstance.delete
      destroyAll = sessionServiceInstance.destroyAll
      clear = sessionServiceInstance.clear
      renameSession = sessionServiceInstance.renameSession
      restoreSession = sessionServiceInstance.restoreSession
      hasActiveSession = sessionServiceInstance.hasActiveSession
      compact = sessionServiceInstance.compact
      abort = sessionServiceInstance.abort
      switchModel = sessionServiceInstance.switchModel
      setOnSessionDestroyed = sessionServiceInstance.setOnSessionDestroyed
      setOnPlanAborted = sessionServiceInstance.setOnPlanAborted
    },
  }
})

vi.mock('../src/services/config-service.js', () => ({
  ConfigService: createMockConfigServiceClass(),
}))

vi.mock('../src/services/model-service.js', () => ({
  ModelService: createMockModelServiceClass(),
}))

vi.mock('../src/infra/pi/process-manager.js', () => ({
  ProcessManager: createMockProcessManagerClass(),
}))

vi.mock('../src/infra/pi/event-adapter.js', () => ({
  EventAdapter: createMockEventAdapterClass(),
}))

vi.mock('../src/services/scanners/skill-scanner.js', () => createMockSkillScannerModule())
vi.mock('../src/services/scanners/agent-scanner.js', () => createMockAgentScannerModule())

// pi-config-bridge 已拆分：model/settings → pi-provider-store，session 扫描 → session-file-utils，
// 路径 → pi-paths。按实际 import 来源 mock 各符号（其余实现保留原模块）。
// 注意：vi.mock 第二参数必须是内联箭头（不能直接传导入的函数引用或其调用结果——
// hoist 时 imports 尚未初始化会触发 TDZ）。箭头 body 在模块首次 import 时执行，此时安全。
vi.mock('../src/infra/pi/pi-provider-store.js', async (importOriginal) =>
  mockPiProviderStoreModule(
    await importOriginal<Record<string, unknown>>(),
  ),
)
vi.mock('../src/infra/pi/session-file-utils.js', async (importOriginal) =>
  mockSessionFileUtilsModule(await importOriginal<Record<string, unknown>>()),
)
vi.mock('../src/infra/pi/pi-paths.js', async (importOriginal) =>
  mockPiPathsModule(await importOriginal<Record<string, unknown>>()),
)

vi.mock('../src/infra/system/trash.js', () => createMockTrashModule())

import { RuntimeServer } from '../src/transport/server.js'
import { SessionService } from '../src/services/session/session-service.js'
import { ConfigService } from '../src/services/config-service.js'
import { PiConfigStore } from '../src/infra/pi/pi-config-store.js'
import { ModelApiDiscoverer } from '../src/infra/model-api-discoverer.js'
import { ModelService } from '../src/services/model-service.js'

/** S1-W1：真实 WS 测试统一 token（ConnectionManager auth 握手，见 ws-listen-hardening.test.ts） */
const TEST_WS_TOKEN = 'test-ws-token-subagent'

/** 未 listen 的 server 装配（进程内 handleMessage 用例无需端口；WS 冒烟用例自行 start）。 */
function createSubagentServer(): RuntimeServer {
  const s = new RuntimeServer(0, '/tmp/test-project', TEST_WS_TOKEN)
  s.setServices(
    new SessionService({} as never, {} as never, {} as never, '/tmp', {} as never, {} as never, {} as never, { readGitInfo: () => undefined, pruneStaleCache: () => {} } as never, {} as never),
    new ConfigService('/tmp', new PiConfigStore()),
    new ModelService(new ModelApiDiscoverer()),
    { extension: {} as never },
  )
  return s
}

/** 进程内 handleMessage 驱动入口（private 方法，测试直取）。 */
function handleMessageOf(server: RuntimeServer): (msg: ClientMessage, ws: WebSocket) => Promise<void> {
  return (server as unknown as {
    handleMessage(msg: ClientMessage, ws: WebSocket): Promise<void>
  }).handleMessage.bind(server)
}

/** 进程内 ws 桩：只承载回执帧（broker.send 检查 readyState / send）。 */
function makeInProcessWs(): WebSocket {
  return {
    readyState: WebSocket.OPEN,
    send: vi.fn(),
    close: vi.fn(),
  } as unknown as WebSocket
}

// 文件级集成组成员（packages/runtime/vitest.config.ts INTEGRATION_TESTS，e2e-map E2E-INTEG 登记）：
// 门控关闭时本文件不被收集（main exclude + integration include 条件化），下方 skipIf 是
// 防配置漂移的二道防线。2026-10-27 测试范围收缩（真 WS server / 真 CLI spawn / 真 PTY 迁出无门控默认档）：
// 单跑本文件须带 TAIJI_TEST_INTEGRATION=1（run 命令见 e2e-map 对应 E2E-INTEG 规则）。
describe.skipIf(!INTEGRATION_TESTS_ENABLED)('RuntimeServer message.send（marker 通道废弃后的纯转发）', () => {
  let server: RuntimeServer
  let started: boolean
  let port: number
  let ws: WebSocket

  beforeEach(() => {
  sendMessageMock.mockClear()
  server = createSubagentServer()
  started = false
  })

  afterEach(async () => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.close()
  }
  if (started) {
    await server.stop()
    started = false
  }
  })

  /** Helper: connect a WS client, auth (S1-W1)——auth.result ok 帧即 resolve（本文件用例不依赖 initial state 推送） */
  function connectClient(): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    // 127.0.0.1 显式直连（server 只绑 127.0.0.1）：禁写 ws://localhost——happy-eyeballs 对
    // localhost 竞速 ::1，满载下与 [::1]:<port> 的 v6only 外部进程撞号时错连被 RST。
    // 完整根因与实测复现见 server-extension.test.ts connectClient 注释。
    ws = new WebSocket(`ws://127.0.0.1:${port}`)
    ws.on('open', () => {
    // S1-W1：首条消息 auth，等 auth.result ok 后连接才可用
    ws.send(JSON.stringify({ type: 'auth', payload: { token: TEST_WS_TOKEN } }))
    })
    ws.on('message', (data) => {
    const msg = JSON.parse(String(data))
    if (msg.type === 'auth.result' && msg.payload?.ok === true) {
      resolve(ws)
    }
    })
    ws.on('error', reject)
  })
  }

  /** Helper: send a message and wait for the reply frame carrying the same id（message.send 恒回带 msg.id 的 message.status 或 error envelope） */
  function sendAndCollect(ws: WebSocket, msg: { id: string; [key: string]: unknown }): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      ws.off('message', onMessage)
      ws.off('error', onError)
    }
    const onMessage = (data: unknown) => {
      const frame = JSON.parse(String(data))
      if (frame.id === msg.id) {
        cleanup()
        resolve()
      }
    }
    const onError = (err: Error) => {
      cleanup()
      reject(err)
    }
    ws.on('message', onMessage)
    ws.on('error', onError)
    ws.send(JSON.stringify(msg))
  })
  }

  // ── Test cases ────────────────────────────────────────────────

  it('普通消息 → sendMessage 收到原文，不拼 marker', async () => {
  // 唯一真 WS 冒烟：listen(0) 由内核分配空闲端口（无 TOCTOU 取号竞态），实际端口经
  // server.listeningPort 读回；完整走 auth 握手 + message.send 帧往返。
  await server.start()
  started = true
  port = server.listeningPort
  const client = await connectClient()

  await sendAndCollect(client, {
    type: 'message.send',
    id: 'test-1',
    payload: {
    sessionId: 'sess-789',
    content: 'just a normal message',
    },
  })

  expect(sendMessageMock).toHaveBeenCalledTimes(1)
  // 第 4 参 clientUuid：payload 未带 → undefined（session-occupancy-send-closure D2 透传）
  expect(sendMessageMock).toHaveBeenCalledWith('sess-789', 'just a normal message', undefined, undefined)
  })

  it('旧 renderer 残留 subagent 键 → 被忽略：sendMessage 收到原文（全文相等，无任何包装）', async () => {
  await handleMessageOf(server)({
    type: 'message.send',
    id: 'test-2',
    payload: {
    sessionId: 'sess-123',
    content: 'original content',
    subagent: {
      agent: 'harness-executor',
      task: 'Implement the feature',
    },
    },
  } as ClientMessage, makeInProcessWs())

  expect(sendMessageMock).toHaveBeenCalledTimes(1)
  const sentContent = sendMessageMock.mock.calls[0][1] as string
  // marker 通道已删：内容与原文全文相等（强于「不含 marker」——不可能有任何前缀/注释包装）
  expect(sentContent).toBe('original content')
  expect(sentContent).not.toContain('<!--')
  })

  it('subagent 键的空字段变体（agent/task 空串）同样被忽略，原文直发', async () => {
  await handleMessageOf(server)({
    type: 'message.send',
    id: 'test-3',
    payload: {
    sessionId: 'sess-empty-task',
    content: 'fallback body',
    subagent: {
      agent: 'test-agent',
      task: '',
    },
    },
  } as ClientMessage, makeInProcessWs())

  expect(sendMessageMock).toHaveBeenCalledTimes(1)
  const sentContent = sendMessageMock.mock.calls[0][1] as string
  expect(sentContent).toBe('fallback body')
  expect(sentContent).not.toContain('<!--')
  })

  it('特殊字符原文（XML 危险字符 / 引号 / 换行）原样透传，不做任何包装', async () => {
  const rawContent = '<script>alert("xss")</script> & "quoted"\nline2'
  await handleMessageOf(server)({
    type: 'message.send',
    id: 'test-4',
    payload: {
    sessionId: 'sess-special',
    content: rawContent,
    },
  } as ClientMessage, makeInProcessWs())

  expect(sendMessageMock).toHaveBeenCalledTimes(1)
  const sentContent = sendMessageMock.mock.calls[0][1] as string
  expect(sentContent).toBe(rawContent)
  })

  it('带 images 的消息照常透传 images（payload 解构不受 subagent 键删除影响）', async () => {
  const images = [{ data: 'aGk=', mimeType: 'image/png' }]
  await handleMessageOf(server)({
    type: 'message.send',
    id: 'test-5',
    payload: {
    sessionId: 'sess-img',
    content: 'see image',
    images,
    },
  } as ClientMessage, makeInProcessWs())

  expect(sendMessageMock).toHaveBeenCalledTimes(1)
  // 第 4 参 clientUuid：payload 未带 → undefined（session-occupancy-send-closure D2 透传）
  expect(sendMessageMock).toHaveBeenCalledWith('sess-img', 'see image', images, undefined)
  })
})

// ── Boundary: legacy subagent 键的各种残缺形态都被安全忽略 ──────
describe.skipIf(!INTEGRATION_TESTS_ENABLED)('RuntimeServer message.send marker 通道废弃 — boundary & hostile payloads', () => {
  let server: RuntimeServer

  beforeEach(() => {
  sendMessageMock.mockClear()
  server = createSubagentServer()
  })

  it('subagent 为 null → 不崩溃，原文直发（全文相等，无任何包装）', async () => {
  await handleMessageOf(server)({
    type: 'message.send',
    id: 'test-null-subagent',
    payload: {
    sessionId: 'sess-null',
    content: 'raw body',
    subagent: null,
    },
  } as ClientMessage, makeInProcessWs())

  expect(sendMessageMock).toHaveBeenCalledTimes(1)
  const sent = sendMessageMock.mock.calls[0][1] as string
  expect(sent).toBe('raw body')
  expect(sent).not.toContain('<!--')
  })

  it('subagent 为非对象标量 → 同样被忽略，原文直发', async () => {
  await handleMessageOf(server)({
    type: 'message.send',
    id: 'test-scalar-subagent',
    payload: {
    sessionId: 'sess-scalar',
    content: 'raw body',
    subagent: 'do-the-thing',
    },
  } as ClientMessage, makeInProcessWs())

  expect(sendMessageMock).toHaveBeenCalledTimes(1)
  const sent = sendMessageMock.mock.calls[0][1] as string
  expect(sent).toBe('raw body')
  expect(sent).not.toContain('<!--')
  })

  it('subagent 字段含 XML 危险字符 / 超长值 → 忽略后不产生任何注入点（值不进发送文本）', async () => {
  const longTask = 'y'.repeat(1000)

  await handleMessageOf(server)({
    type: 'message.send',
    id: 'test-hostile-subagent',
    payload: {
    sessionId: 'sess-hostile',
    content: 'raw body',
    subagent: { agent: 'a<b>c"d&e', task: `<script>alert(1)</script>${longTask}` },
    },
  } as ClientMessage, makeInProcessWs())

  expect(sendMessageMock).toHaveBeenCalledTimes(1)
  const sent = sendMessageMock.mock.calls[0][1] as string
  // 通道已删：subagent 的值完全不进发送文本，无 marker / 无 XML 包装 / 无超长注入
  expect(sent).toBe('raw body')
  expect(sent).not.toContain('<script>')
  expect(sent).not.toContain(longTask)
  })

  it('多行 content（真实换行）原样透传——多行属于主 agent 正常文本，无需转义', async () => {
  const multiline = 'step 1: read code\nstep 2: find bugs\nstep 3: report'
  await handleMessageOf(server)({
    type: 'message.send',
    id: 'test-multiline-content',
    payload: {
    sessionId: 'sess-newlines',
    content: multiline,
    },
  } as ClientMessage, makeInProcessWs())

  expect(sendMessageMock).toHaveBeenCalledTimes(1)
  const sent = sendMessageMock.mock.calls[0][1] as string
  expect(sent).toBe(multiline)
  })
})
