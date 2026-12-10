/**
 * RpcClient exit/崩溃观测 bundle（机械合并产物，同目录合并 vi.mock 相对路径不变）。
 *
 * 合并成员（同被测模块 RpcClient，exit 通知/崩溃取证/观测注入同族，mock 骨架同构统一为单工厂）：
 * - ← src/__tests__/rpc-client-exit-multicast.test.ts（跨目录并入，import 相对路径已按本目录归一）
 * - ← src/infra/pi/__tests__/rpc-client-crash-correlation.test.ts
 * - ← src/infra/pi/__tests__/rpc-client-observability.test.ts
 *
 * 统一 mock 契约：fake stream 同时捕获 'data' / 'error' handler（emitData / emitError 驱动）；
 * kill 缺省即死（微任务驱动）——exit-multicast 节需「kill 只记录不 emit」的中间态断言，
 * 由节外层 hook 覆写为 record-only、节末恢复；crash-correlation 采样门（isPiCrashLogEnabled）
 * 经 hoisted holder 统一（缺省 false，crash-correlation 节 per-test 置 true）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RpcClient } from '../rpc-client.js'

// ── Mocks（三源同构骨架）─────────────────────────────────────────

/** writePiCrashLog 调用记录（vi.hoisted：vi.mock 工厂引用的外部状态须同提升） */
interface CrashLogCall { // oe-exempt:20261203:test:测试内 vi.hoisted 捕获数组元素形状，单实现为常态
  sessionId: string | undefined
  content: string
}
const crashLogCalls = vi.hoisted((): CrashLogCall[] => [])

const captureSpy = vi.hoisted(() => vi.fn())
const collectSpy = vi.hoisted(() => vi.fn())

/** D10 crash-correlation 采样门 holder：缺省 false，crash-correlation 节 per-test 置 true */
const crashLogGate = vi.hoisted(() => ({ enabled: false }))

type DataHandler = (data: Buffer) => void
type StreamErrorHandler = (err: Error) => void

/** fake stdout/stderr stream：捕获 'data' / 'error' handler，测试可 emitData / emitError 驱动 */
function makeFakeStream() {
  const dataHandlers: DataHandler[] = []
  const errorHandlers: StreamErrorHandler[] = []
  return {
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      if (event === 'data') dataHandlers.push(handler as DataHandler)
      if (event === 'error') errorHandlers.push(handler as StreamErrorHandler)
    }),
    resume: vi.fn(),
    destroy: vi.fn(),
    /** 丢弃旧 client 注册的 handler（模块级单例，跨用例复用须显式清） */
    reset(): void {
      dataHandlers.length = 0
      errorHandlers.length = 0
    },
    emitData(text: string): void {
      for (const h of [...dataHandlers]) h(Buffer.from(text, 'utf8'))
    },
    emitError(err: Error): void {
      for (const h of [...errorHandlers]) h(err)
    },
  }
}

const stdoutStream = makeFakeStream()
const stderrStream = makeFakeStream()
let procExitHandlers: Array<(code: number | null) => void> = []

let capturedEnv: Record<string, string> | null = null

const fakeProc = {
  on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
    if (event === 'exit') procExitHandlers.push(handler as (code: number | null) => void)
    return fakeProc
  }),
  off: vi.fn(),
  removeListener: vi.fn(),
  once: vi.fn(),
  stdout: stdoutStream,
  stderr: stderrStream,
  stdin: {
    write: vi.fn(() => true),
    on: vi.fn(),
    once: vi.fn(),
  },
  kill: vi.fn((_signal?: NodeJS.Signals | number) => {
    // kill 即死（mock 语义）：微任务内 emit exit 短路 killPiProcess 的 grace 真实等待。
    // [HISTORICAL] 2026-09-14 审计：空 vi.fn() 永不发 exit → 每次 afterEach kill 真睡
    // DEFAULT_PI_KILL_GRACE_MS(2s)，27 用例 ≈ 68s 纯等待（runtime 测试 top10 慢因头号构成）。
    // 重复驱动由 kill-chain settled 幂等检查兜底；收敛目标 = test/helpers/rpc-client-mock.ts。
    killWithImmediateExit(_signal)
    return true
  }),
  pid: 12345,
}

/** kill 即死的实现本体（exit-multicast 节覆写 record-only 后由此恢复）。 */
function killWithImmediateExit(_signal?: NodeJS.Signals | number): boolean {
  queueMicrotask(() => {
    if (procExitHandlers.length === 0) return
    const handlers = procExitHandlers
    procExitHandlers = []
    handlers.forEach((h) => h(0))
  })
  return true
}

vi.mock('node:child_process', () => ({
  spawn: (_cmd: string, _args: string[], opts: { env?: Record<string, string> }) => {
    capturedEnv = opts?.env ?? null
    return fakeProc
  },
}))

vi.mock('@taiji/shared', async (importOriginal) => {
  // 保留真实导出（rpc-client 经 infra/spawn-env 门面消费构建器本体），仅收窄白名单前缀
  const actual = await importOriginal<typeof import('@taiji/shared')>()
  return { ...actual, ENV_WHITELIST_PREFIXES: ['PATH', 'HOME', 'USER', 'LANG', 'TERM'] }
})

vi.mock('@taiji/shared/paths', () => ({
  getDataDir: () => '/mock/home/.taiji',
  // holder tee 会话日志目录 = 真实可写 tmp（fail-visible 改造后 rpc-client 经此推导 tee 路径）
  getSessionLogsDir: () => mkdtempSync(join(tmpdir(), 'rpc-obs-mock-')),
}))

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => '/mock/home' }
})

// 本 bundle 只测 direct spawn 形态：宿主注入的 holder socket env 会把带 sessionId 的
  // spawn 引到 holder 形态（tee 真盘写入），与 mock 拦截面冲突——强制 direct。
  vi.mock('../holder-process.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../holder-process.js')>()),
    holderMode: () => 'direct' as const,
  }))

  vi.mock('../pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pi-paths.js')>()
  return {
    ...actual,
    getSessionsDir: () => '/mock/home/.taiji/sessions',
    getPiAgentDir: () => '/mock/home/.taiji/agent',
  }
})

vi.mock('../pi-provider-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pi-provider-store.js')>()
  return { ...actual, getDefaultModel: () => null }
})

vi.mock('../../logger.js', () => ({
  createPiSessionLog: () => ({ write: vi.fn(), end: vi.fn() }),
  // 7b17e240f：retargetSessionLog（rekey 迁 tee）的 import 面同步——no-op
  migratePiSessionLogTree: () => {},
  // u5b D6-④：rpc-client 新增 import 的内存快照采集（mock 面随源码 import 面同步）
  captureMemorySnapshot: () => ({ rss: 1, heapUsed: 2, heapTotal: 3, external: 4 }),
  // D10：crash-correlation 采样门——缺省 sink 恒关（crash-correlation 真模块加载但
  // 结构性惰性，无 ps/log show 副作用）；接线验证由 crash-correlation 节置 true
  isPiCrashLogEnabled: () => crashLogGate.enabled,
  writePiCrashLog: (sessionId: string | undefined, content: string) => {
    crashLogCalls.push({ sessionId, content })
  },
}))

vi.mock('../../crash-correlation.js', () => ({
  // 委托给 spy：per-test 的 mockImplementation/mockReturnValue 才能生效；
  // 快照/关联 fixture 以形态等价替身验证接线（真实现渲染在 crash-correlation.test.ts 锁定）
  captureMachinePiSnapshotSection: (...args: readonly unknown[]) => captureSpy(...args),
  collectUnifiedLogCorrelation: (...args: readonly unknown[]) => collectSpy(...args),
}))

// ── 共享 helpers ─────────────────────────────────────────────────

/** 模拟 OS 发出 proc 'exit' 事件 */
function emitProcExit(code: number | null = null): void {
  for (const h of [...procExitHandlers]) h(code)
}

// ======================================================================
// ← src/__tests__/rpc-client-exit-multicast.test.ts
// ======================================================================

describe('rpc-client-exit-multicast', () => {
  // 本节断言「kill 已调但通知未发」的中间态：kill 覆写为只记录调用不自动 emit exit
  // （exit 由测试手动 emit），节末恢复统一 kill 即死形态
  beforeEach(() => {
    fakeProc.kill.mockImplementation(() => true)
  })

  afterEach(() => {
    fakeProc.kill.mockImplementation(killWithImmediateExit)
  })

  /** 捕获 (code, stderr) 的 exit 订阅记录器 */
  type ExitRecord = Array<[number | null, string]>

  function recordExits(client: RpcClient): ExitRecord {
    const records: ExitRecord = []
    client.onExit((code, stderr) => records.push([code, stderr]))
    return records
  }

  describe('RpcClient onExit 多播（单槽覆盖语义已废除）', () => {
    let client: RpcClient

    beforeEach(async () => {
      procExitHandlers.length = 0
      fakeProc.kill.mockClear()
      stdoutStream.reset()
      stderrStream.reset()
      const { RpcClient } = await import('../rpc-client.js')
      client = new RpcClient({ cwd: '/project', sessionId: 's-obs-1' })
      await client.start()
    })

    it('两个 onExit 订阅者都收到 exit 通知（含 code/stderr 载荷）', () => {
      const first: ExitRecord = []
      const second: ExitRecord = []
      client.onExit((code, stderr) => first.push([code, stderr]))
      client.onExit((code, stderr) => second.push([code, stderr]))

      emitProcExit(9)

      // stderr tail 为 ''（未收集到 stderr data）；两个订阅者载荷一致
      expect(first).toEqual([[9, '']])
      expect(second).toEqual([[9, '']])
    })

    it('unsubscribe 后该订阅者不再收，另一个仍收到', () => {
      const first: ExitRecord = []
      const second: ExitRecord = []
      const unsub = client.onExit((code, stderr) => first.push([code, stderr]))
      client.onExit((code, stderr) => second.push([code, stderr]))

      unsub()
      emitProcExit(9)

      expect(first).toEqual([])
      expect(second).toEqual([[9, '']])
    })
  })

  describe('RpcClient stream error → 原生 SIGKILL + exit 单一出口', () => {
    let client: RpcClient

    beforeEach(async () => {
      procExitHandlers.length = 0
      fakeProc.kill.mockClear()
      stdoutStream.reset()
      stderrStream.reset()
      const { RpcClient } = await import('../rpc-client.js')
      client = new RpcClient({ cwd: '/project', sessionId: 's-obs-1' })
      await client.start()
    })

    it('stdout error：调原生 kill("SIGKILL")（非 this.kill 的 SIGTERM），通知仅由 proc exit 恰好触发一次', () => {
      const exits = recordExits(client)

      stdoutStream.emitError(Object.assign(new Error('read EPIPE'), { code: 'EPIPE' }))

      // 加速回收：恰好一次、且是 SIGKILL（this.kill() 首个信号是 SIGTERM——若误用会被此断言证伪）
      expect(fakeProc.kill).toHaveBeenCalledTimes(1)
      expect(fakeProc.kill).toHaveBeenCalledWith('SIGKILL')
      expect(client.exited).toBe(true)

      // stream error 不是死亡通知出口：此刻尚未通知
      expect(exits).toEqual([])

      // 进程实际死亡（OS exit 事件）→ 恰好通知一次（防双通知）
      emitProcExit(null)
      expect(exits).toEqual([[null, '']])
    })

    it('stderr error：同样原生 kill("SIGKILL") + exit 单一出口', () => {
      const exits = recordExits(client)

      stderrStream.emitError(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))

      expect(fakeProc.kill).toHaveBeenCalledTimes(1)
      expect(fakeProc.kill).toHaveBeenCalledWith('SIGKILL')
      expect(exits).toEqual([])

      emitProcExit(null)
      expect(exits).toEqual([[null, '']])
    })
  })
});

// ======================================================================
// ← src/infra/pi/__tests__/rpc-client-crash-correlation.test.ts
// ======================================================================

describe('rpc-client-crash-correlation', () => {
  // 接线验证：采样门置 true（门与采集器自身行为在 crash-correlation.test.ts 锁定）
  beforeEach(() => {
    crashLogGate.enabled = true
  })

  afterEach(() => {
    crashLogGate.enabled = false
  })

  /** 微任务 + 宏任务各让一拍：collect 的 Promise.then 链补写落地 */
  async function flushAsync(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve))
    await new Promise<void>((resolve) => setImmediate(resolve))
  }

  // 模块图经静态顶层 import 装载（vi.mock hoist 语义下 mock 等价生效）——动态 import 放在
  // 用例体内会把模块图冷编译成本计入首条用例计时（用例级 junit 慢用例门禁 ≤2s，判据
  // docs/TEST-STRATEGY.md「新写测试判据」）。
  async function startClient(options: Record<string, unknown> = {}): Promise<RpcClient> {
    const client = new RpcClient({ cwd: '/project', sessionId: 'sid-cc-1', ...options })
    await client.start()
    return client
  }

  describe('RpcClient 崩溃关联取证接线（D10）', () => {
    beforeEach(() => {
      procExitHandlers.length = 0
      fakeProc.kill.mockClear()
      stdoutStream.reset()
      stderrStream.reset()
      crashLogCalls.length = 0
      captureSpy.mockClear()
      collectSpy.mockClear()
      captureSpy.mockImplementation(() => '[machine-pi-snapshot] capturedAt=FIXTURE selfPid=12345 aliveCount=2')
      collectSpy.mockImplementation(() => Promise.resolve('[unified-log-correlation] matched=1 truncated=false'))
    })

    it('异常退出（code=143）：crash log 照写 + 快照 section 补写 + 关联采样触发', async () => {
      const client = await startClient()
      stderrStream.emitData('line-1: boot ok\n')
      emitProcExit(143)
      await flushAsync()

      // 三段：①既有 crash log（header + stderr）②快照 section ③关联 section
      expect(crashLogCalls).toHaveLength(3)
      expect(crashLogCalls[0]!.content).toContain('pi crashed with code 143')
      expect(crashLogCalls[0]!.sessionId).toBe('sid-cc-1')
      expect(crashLogCalls[1]!.content).toContain('[machine-pi-snapshot] capturedAt=FIXTURE')
      expect(crashLogCalls[1]!.sessionId).toBe('sid-cc-1')
      expect(crashLogCalls[2]!.content).toContain('[unified-log-correlation] matched=1')
      expect(crashLogCalls[2]!.sessionId).toBe('sid-cc-1')

      // 快照以 runtime selfPid 采集（进程表归属判定锚点）
      expect(captureSpy).toHaveBeenCalledTimes(1)
      expect(captureSpy.mock.calls[0]![0]).toBe(process.pid)
      // 采样以崩溃时刻为窗心
      expect(collectSpy).toHaveBeenCalledTimes(1)
      const collectTs = collectSpy.mock.calls[0]![0] as number
      expect(Math.abs(Date.now() - collectTs)).toBeLessThan(5_000)
      void client
    })

    it('主动 kill 流程（_killing=true）：不触发任何关联取证', async () => {
      const client = await startClient()
      const killPromise = client.kill()
      emitProcExit(143)
      await killPromise
      await flushAsync()

      expect(crashLogCalls).toHaveLength(0)
      expect(captureSpy).not.toHaveBeenCalled()
      expect(collectSpy).not.toHaveBeenCalled()
    })

    it('快照采集抛错：不影响既有 crash log 与采样触发（best-effort）', async () => {
      captureSpy.mockImplementation(() => {
        throw new Error('ps exploded')
      })
      const client = await startClient()
      expect(() => emitProcExit(143)).not.toThrow()
      await flushAsync()

      // ①crash log 照写 ②快照抛错被吞（无第二次调用落盘）③采样照常触发
      expect(crashLogCalls).toHaveLength(2)
      expect(crashLogCalls[0]!.content).toContain('pi crashed with code 143')
      expect(collectSpy).toHaveBeenCalledTimes(1)
      void client
    })

    it('采样返回空串（门关闭/非 darwin）：不补写第三段', async () => {
      collectSpy.mockReturnValue(Promise.resolve(''))
      const client = await startClient()
      emitProcExit(143)
      await flushAsync()

      expect(crashLogCalls).toHaveLength(2)
      expect(collectSpy).toHaveBeenCalledTimes(1)
      void client
    })
  })
});

// ======================================================================
// ← src/infra/pi/__tests__/rpc-client-observability.test.ts
// ======================================================================

describe('rpc-client-observability', () => {
  // crash-correlation 的 spy 是文件级单例：本节门关（gate=false）语义 = 真模块惰性形态
  // （快照无 section、关联采样空串），per-test 把 crash 节残留的 fixture 实现复位为惰性，
  // 防快照 section 多写一条 crash log 干扰 toHaveLength 断言
  beforeEach(() => {
    captureSpy.mockImplementation(() => undefined)
    collectSpy.mockImplementation(() => Promise.resolve(''))
  })

  // 模块图经静态顶层 import 装载（vi.mock hoist 语义下 mock 等价生效）——动态 import 放在
  // 用例体内会把模块图冷编译成本计入首条用例计时（用例级 junit 慢用例门禁 ≤2s，判据
  // docs/TEST-STRATEGY.md「新写测试判据」）。
  async function startClient(options: Record<string, unknown> = {}): Promise<RpcClient> {
    const client = new RpcClient({ cwd: '/project', sessionId: 'sid-obs-1', ...options })
    await client.start()
    return client
  }

  describe('RpcClient spawn env：TAIJI_AGENT_EXT_LOG 注入（U3-3）', () => {
    beforeEach(() => {
      capturedEnv = null
      procExitHandlers.length = 0
      fakeProc.kill.mockClear()
      stdoutStream.reset()
      stderrStream.reset()
      crashLogCalls.length = 0
    })

    it('spawn env 恒含 TAIJI_AGENT_EXT_LOG=1（extras 通道出站）', async () => {
      await startClient()
      expect(capturedEnv).not.toBeNull()
      expect(capturedEnv!.TAIJI_AGENT_EXT_LOG).toBe('1')
    })

    it('必备注入键不受影响：PI_CODING_AGENT_DIR 在场，deny 键仍被剥除', async () => {
      vi.stubEnv('TAIJI_RUNTIME_TOKEN', 'leaked-token')
      try {
        await startClient()
        expect(capturedEnv!.PI_CODING_AGENT_DIR).toBe('/mock/home/.taiji/agent')
        expect(capturedEnv!.TAIJI_AGENT_EXT_LOG).toBe('1')
        expect(capturedEnv).not.toHaveProperty('TAIJI_RUNTIME_TOKEN')
      } finally {
        vi.unstubAllEnvs()
      }
    })
  })

  describe('RpcClient exit handler：崩溃 stderr 全量落盘（U3-4）', () => {
    beforeEach(() => {
      capturedEnv = null
      procExitHandlers.length = 0
      fakeProc.kill.mockClear()
      stdoutStream.reset()
      stderrStream.reset()
      crashLogCalls.length = 0
    })

    it('异常退出（code=1）：writePiCrashLog 收到 sessionId + 全量 stderr + 头部元信息', async () => {
      const client = await startClient()
      stderrStream.emitData('line-1: boot ok\n')
      stderrStream.emitData('line-2: TypeError: boom\n')
      stderrStream.emitData('line-3: at factory\n')

      emitProcExit(1)

      expect(crashLogCalls).toHaveLength(1)
      const { sessionId, content } = crashLogCalls[0]!
      expect(sessionId).toBe('sid-obs-1')
      // 全量：三行全在场（旧 50 行 ring buffer 语义下同样在场，此处锁定不回归）
      expect(content).toContain('line-1: boot ok')
      expect(content).toContain('line-2: TypeError: boom')
      expect(content).toContain('line-3: at factory')
      // 头部元信息：exit code 可归因（自包含诊断，无需交叉查主日志）
      expect(content).toContain('pi crashed with code 1')
      expect(content).not.toContain('truncated')
      void client
    })

    it('正常退出（code=0）不写 crash log', async () => {
      await startClient()
      stderrStream.emitData('some noise\n')
      emitProcExit(0)
      expect(crashLogCalls).toHaveLength(0)
    })

    it('主动 kill 流程（_killing=true）不写 crash log', async () => {
      const client = await startClient()
      stderrStream.emitData('before kill\n')
      const killPromise = client.kill()
      // kill() 置 _killing 后发信号；此处模拟进程以非零码死亡（kill 流程常态）
      emitProcExit(143)
      await killPromise
      expect(crashLogCalls).toHaveLength(0)
    })

    it('code=null（信号死亡，非主动 kill）属异常退出：照写 crash log', async () => {
      await startClient()
      stderrStream.emitData('died by signal\n')
      emitProcExit(null)
      expect(crashLogCalls).toHaveLength(1)
      expect(crashLogCalls[0]!.content).toContain('pi crashed with code null')
      expect(crashLogCalls[0]!.content).toContain('died by signal')
    })

    it('超过旧 50 行 ring buffer 容量的 stderr 全量保留（首行在场 = 截断消灭）', async () => {
      await startClient()
      for (let i = 1; i <= 60; i++) {
        stderrStream.emitData(`overflow-line-${i}\n`)
      }
      emitProcExit(1)
      expect(crashLogCalls).toHaveLength(1)
      const content = crashLogCalls[0]!.content
      expect(content).toContain('overflow-line-1')
      expect(content).toContain('overflow-line-60')
    })

    it('超 1MB 字节上限：丢最旧 + crash log 头部标注 truncated（内存防御边界）', async () => {
      await startClient()
      // 600 行 × 2KB ≈ 1.2MB > 1MB 上限：首部行被丢，truncated 标注在场
      const chunk = 'x'.repeat(2048)
      for (let i = 1; i <= 600; i++) {
        stderrStream.emitData(`${chunk}-${i}\n`)
      }
      emitProcExit(1)
      expect(crashLogCalls).toHaveLength(1)
      const { content } = crashLogCalls[0]!
      expect(content).toContain('stderr truncated')
      // 最早 50 行（~100KB）已被丢弃
      expect(content).not.toContain(`${chunk}-1\n`)
      // 尾部行仍在
      expect(content).toContain(`${chunk}-600`)
    })

    it('exitCallback 的 stderr 载荷仍为尾部（展示路径语义不变）', async () => {
      const client = await startClient()
      const exits: Array<[number | null, string]> = []
      client.onExit((code, stderr) => exits.push([code, stderr]))
      for (let i = 1; i <= 15; i++) {
        stderrStream.emitData(`tail-line-${i}\n`)
      }
      emitProcExit(1)
      expect(exits).toHaveLength(1)
      expect(exits[0]![0]).toBe(1)
      // 载荷 = 尾部 10 行（STDERR_TAIL_LINES），不含头部行
      expect(exits[0]![1]).toContain('tail-line-15')
      expect(exits[0]![1]).not.toContain('tail-line-1\n')
      expect(exits[0]![1].split('\n')).toHaveLength(10)
    })
  })
});
