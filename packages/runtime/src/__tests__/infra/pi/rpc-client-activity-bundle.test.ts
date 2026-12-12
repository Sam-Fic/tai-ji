/**
 * RpcClient 活动时钟 + sendRaw 送达契约 bundle（机械合并产物，同目录合并 vi.mock 相对路径不变）。
 *
 * 合并成员（同被测模块 RpcClient，两源 mock 骨架逐字同构，统一为单工厂共享状态）：
 * - ← src/__tests__/infra/pi/rpc-client-activity.test.ts
 * - ← src/__tests__/infra/pi/rpc-client-sendraw-delivery.test.ts
 *
 * 统一 mock 契约：fake stdout 捕获 'data' handler（emitPiLine 直投由 LF-only 读取器分帧）、
 * stdin.write 记录写入行；fake timers 由各节 describe 自管（beforeEach 开 / afterEach 关）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RpcClient } from '../../../infra/pi/rpc-client.js'

// ── Mocks（两源同构骨架，路径按本文件目录深度）──

const stdinWrites: string[] = []
let stdoutDataHandler: ((chunk: Buffer | string) => void) | null = null

const fakeProc = {
  on: vi.fn(() => fakeProc),
  off: vi.fn(),
  removeListener: vi.fn(),
  stdout: {
    on: vi.fn((event: string, handler: (chunk: Buffer | string) => void) => {
      if (event === 'data') stdoutDataHandler = handler
      return fakeProc.stdout
    }),
    off: vi.fn(),
    removeListener: vi.fn(),
    resume: vi.fn(),
    destroy: vi.fn(),
  },
  stderr: { on: vi.fn() },
  stdin: {
    write: vi.fn((chunk: string) => {
      stdinWrites.push(chunk)
      return true
    }),
    on: vi.fn(),
    once: vi.fn(),
  },
  kill: vi.fn(),
  pid: 12345,
}

vi.mock('node:child_process', () => ({ spawn: () => fakeProc }))

vi.mock('@taiji/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared')>()
  return { ...actual, ENV_WHITELIST_PREFIXES: ['PATH', 'HOME', 'USER', 'LANG', 'TERM'] }
})

vi.mock('@taiji/shared/paths', () => ({
  getDataDir: () => '/mock/home/.taiji',
  // holder tee 会话日志目录 = 真实可写 tmp（fail-visible 改造后 rpc-client 经此推导 tee 路径）
  getSessionLogsDir: () => mkdtempSync(join(tmpdir(), 'rpc-act-mock-')),
}))

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => '/mock/home' }
})

// 本 bundle 只测 direct spawn 形态：宿主注入的 holder socket env 会把带 sessionId 的
  // spawn 引到 holder 形态（tee 真盘写入），与 mock 拦截面冲突——强制 direct。
  vi.mock('../../../infra/pi/holder-process.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../infra/pi/holder-process.js')>()),
    holderMode: () => 'direct' as const,
  }))

  vi.mock('../../../infra/pi/pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/pi-paths.js')>()
  return {
    ...actual,
    getSessionsDir: () => '/mock/home/.taiji/sessions',
    getPiAgentDir: () => '/mock/home/.taiji/agent',
  }
})

vi.mock('../../../infra/pi/pi-provider-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/pi-provider-store.js')>()
  return { ...actual, getDefaultModel: () => null }
})

vi.mock('../../../infra/logger.js', () => ({
  createPiSessionLog: () => ({ write: vi.fn(), end: vi.fn() }),
  captureMemorySnapshot: () => ({ rss: 1, heapUsed: 2, heapTotal: 3, external: 4 }),
}))

// ── 共享 helpers（两源同款）──────────────────────────────────────

/** fake 时钟锚点：任取固定值，各 touch 时刻的断言值全部由 setSystemTime 派生。 */
const BASE_TIME = 1_700_000_000_000

const STARTUP_WINDOW_MS = 500

function emitPiLine(obj: Record<string, unknown>): void {
  if (!stdoutDataHandler) throw new Error('stdout data handler not registered yet')
  stdoutDataHandler(JSON.stringify(obj) + '\n')
}

function lastWrittenJson(): Record<string, unknown> {
  const last = stdinWrites[stdinWrites.length - 1]
  return JSON.parse(last)
}

/** 用伪造 response settle 最后一条 sendCommand（无墙钟超时，不 settle 会真悬挂）。 */
async function settleLastCommand(p: Promise<unknown>): Promise<void> {
  const sent = lastWrittenJson()
  emitPiLine({ type: 'response', command: sent.type, id: sent.id, success: true, data: {} })
  await p
}

async function startClient(): Promise<RpcClient> {
  const { RpcClient: RpcClientCtor } = await import('../../../infra/pi/rpc-client.js')
  const client = new RpcClientCtor({ cwd: '/project' })
  vi.setSystemTime(BASE_TIME)
  const startPromise = client.start()
  await vi.advanceTimersByTimeAsync(STARTUP_WINDOW_MS)
  await startPromise
  return client
}

// ======================================================================
// ← src/__tests__/infra/pi/rpc-client-activity.test.ts
// ======================================================================

describe('rpc-client-activity', () => {
  describe('RpcClient 活动时钟 lastActivityAt（观测范围）', () => {
    let client: RpcClient

    beforeEach(async () => {
      stdinWrites.length = 0
      stdoutDataHandler = null
      fakeProc.on.mockClear()
      fakeProc.stdin.write.mockClear()
      vi.useFakeTimers()
      // 构造兜底初值时刻先于锚点 10s：与 start() 内重置值区分，初值用例才有区分力
      // （若误删 start() 内的重置行，初值断言会得到 BASE_TIME-10_000 而红）
      vi.setSystemTime(BASE_TIME - 10_000)

      const { RpcClient: RpcClientCtor } = await import('../../../infra/pi/rpc-client.js')
      client = new RpcClientCtor({ cwd: '/project' })
      // start() 的同步段（spawn + lastActivityAt 重置）在调用时立即执行，时钟须先推到锚点
      vi.setSystemTime(BASE_TIME)
      await client.start()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('初值 = spawn 时刻（start() 同步段重置，非构造时刻）', () => {
      // 区分力（审查修正）：构造兜底初值在 BASE_TIME-10_000（beforeEach 构造前时钟），
      // start() 内 spawn 后同步重置为 BASE_TIME——误删 start() 内重置行本断言红。
      expect(client.lastActivityAt).toBe(BASE_TIME)
    })

    it('出站 sendCommand 同步刷新（调用即刷新，不等 RPC 往返）', async () => {
      const T1 = BASE_TIME + 10_000
      vi.setSystemTime(T1)
      const p = client.sendCommand('get_state', {})
      // 同步断言：sendCommand 返回 Promise 的 executor 同步执行，touch 不依赖微任务
      expect(client.lastActivityAt).toBe(T1)
      await settleLastCommand(p)
    })

    it('response 回程照常刷新（入站帧均为真实活动）', async () => {
      // 出站在 T1 touch；回程 response 在 T2 到达
      const T1 = BASE_TIME + 10_000
      vi.setSystemTime(T1)
      const p = client.sendCommand('get_state', {})
      expect(client.lastActivityAt).toBe(T1)
      const T2 = BASE_TIME + 20_000
      vi.setSystemTime(T2)
      await settleLastCommand(p)
      expect(client.lastActivityAt).toBe(T2)
    })

    it('入站 handleMessage 刷新（事件帧，listener 路径）', () => {
      const T3 = BASE_TIME + 30_000
      vi.setSystemTime(T3)
      // 无 pending id 的事件帧（listeners 空窗时进早期帧缓冲，同样先经 handleMessage 入口）
      emitPiLine({ type: 'session_info_changed', payload: { label: 'x' } })
      expect(client.lastActivityAt).toBe(T3)
    })

    it('sendRaw 不刷新（内部调试旁路）', () => {
      const T3 = BASE_TIME + 30_000
      vi.setSystemTime(T3)
      emitPiLine({ type: 'session_info_changed', payload: { label: 'x' } })
      expect(client.lastActivityAt).toBe(T3)

      const T4 = BASE_TIME + 40_000
      vi.setSystemTime(T4)
      client.sendRaw(JSON.stringify({ type: 'extension_ui_response', id: 'ui_1', value: 'y' }) + '\n')
      expect(client.lastActivityAt).toBe(T3)
      // 旁路确实发出（排除「写入失败导致不刷新」的假绿）
      expect(lastWrittenJson()).toMatchObject({ type: 'extension_ui_response' })
    })
  })
});

// ======================================================================
// ← src/__tests__/infra/pi/rpc-client-sendraw-delivery.test.ts
// ======================================================================

describe('rpc-client-sendraw-delivery', () => {
  describe('RpcClient sendRaw 送达契约（M1 环 2 / RT-2#8）', () => {
    let client: RpcClient
    let errorSpy: ReturnType<typeof vi.spyOn>

    beforeEach(async () => {
      stdinWrites.length = 0
      stdoutDataHandler = null
      fakeProc.on.mockClear()
      fakeProc.stdin.write.mockClear()
      vi.useFakeTimers()
      vi.setSystemTime(BASE_TIME - 10_000)
      client = await startClient()
      errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    })

    afterEach(() => {
      errorSpy.mockRestore()
      vi.useRealTimers()
    })

    it('写成功 → 返 true 且行落 stdin', () => {
      const ok = client.sendRaw(JSON.stringify({ type: 'extension_ui_response', id: 'ui_1', value: 'y' }) + '\n')
      expect(ok).toBe(true)
      expect(stdinWrites).toHaveLength(1)
      expect(JSON.parse(stdinWrites[0]!)).toMatchObject({ type: 'extension_ui_response', id: 'ui_1' })
    })

    it('stdin.write 同步抛错 → 返 false + error 日志留痕（可感知，不静默）', () => {
      fakeProc.stdin.write.mockImplementationOnce(() => {
        throw new Error('write EPIPE')
      })
      const ok = client.sendRaw(JSON.stringify({ type: 'extension_ui_response', id: 'ui_2' }) + '\n')
      expect(ok).toBe(false)
      expect(errorSpy).toHaveBeenCalledWith('[rpc] sendRaw write failed:', expect.any(Error))
      expect(stdinWrites).toHaveLength(0) // 未送达
    })

    it('进程未运行 → 返 false + error 日志留痕', async () => {
      const { RpcClient: RpcClientCtor } = await import('../../../infra/pi/rpc-client.js')
      const unstarted = new RpcClientCtor({ cwd: '/project' })
      const ok = unstarted.sendRaw('{}\n')
      expect(ok).toBe(false)
      expect(errorSpy).toHaveBeenCalledWith('[rpc] sendRaw failed: pi process is not running')
    })

    it('sendExtensionUiResponse 透传送达结果：失败 false / 成功 true 且 wire 形状正确', () => {
      // 失败路径：写抛错 → false（extension-message-handler 环 1 据此 sendError 终结）
      fakeProc.stdin.write.mockImplementationOnce(() => {
        throw new Error('write after destroy')
      })
      expect(client.sendExtensionUiResponse('ui_3', true, 'confirm')).toBe(false)

      // 成功路径：confirm → {id, confirmed:true}（null > confirm > value 判别）
      expect(client.sendExtensionUiResponse('ui_4', true, 'confirm')).toBe(true)
      const last = stdinWrites[stdinWrites.length - 1]!
      expect(JSON.parse(last)).toEqual({ type: 'extension_ui_response', id: 'ui_4', confirmed: true })
    })
  })
});
