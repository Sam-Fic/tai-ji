/** @real-impl src/infra/crash-log.ts, src/infra/logger.ts, src/infra/pi/pi-paths.ts, src/infra/pi/pi-provider-store.ts, src/infra/pi/process-manager.ts, src/infra/subagent-control/outbound-queue.ts, src/infra/subagent-control/pid-file.ts, src/interfaces.ts, src/services/ports/pi-engine.ts, src/services/session/session-service.ts */
/**
 * 运行日志单例 / 崩溃取证 / 崩溃日志生命周期事件接线（真实 IO，gated）。
 *
 * 机械合并产物（P5 落盘，bucket B18 part 1）：源单元见各节横幅。
 * 源文件保持原位不删（清理由收尾任务统一做）。
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CrashRunLogEvent, ServerMessage } from '@taiji/shared'
import { closeCrashLog, getCrashLog, initCrashLog } from '../crash-log.js'
import { SessionService } from '../../services/session/session-service.js'
import { ProcessManager } from '../pi/process-manager.js'
import type { IMessageBroker } from '../../interfaces.js'
import type { IPiEngine, IProcessManager } from '../../services/ports/pi-engine.js'

// ── Mocks（源：crash-log-session-lifecycle-events.test.ts）────────────
// 文件级 vi.mock 跨节生效：node:fs 的 existsSync/readdirSync 覆写经 hoisted 开关限定在
// 生命周期事件节内（其余节需要真实 fs 行为——crash-forensics 断言 existsSync/readdirSync 真实结果）。
const lifecycleFsMock = vi.hoisted(() => ({ enabled: false }))

const procExitHandlers: Array<(code: number | null) => void> = []
const procStderrDataHandlers: Array<(chunk: Buffer) => void> = []

const fakeProc = {
  on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
    if (event === 'exit') procExitHandlers.push(handler as (code: number | null) => void)
    return fakeProc
  }),
  off: vi.fn(),
  removeListener: vi.fn(),
  once: vi.fn(),
  stdout: { on: vi.fn(), resume: vi.fn(), destroy: vi.fn() },
  stderr: {
    on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
      if (event === 'data') procStderrDataHandlers.push(handler)
      return fakeProc.stderr
    }),
  },
  stdin: { write: vi.fn(() => true), once: vi.fn(), on: vi.fn() }, // on: RT-2#1 stdin 流错误源头接线
  // 模拟真实进程：SIGTERM 后异步死亡（信号致死 → exit code null），kill() 快速收尾。
  kill: vi.fn((signal?: string) => {
    if (signal === 'SIGTERM' || signal === 'SIGKILL') {
      queueMicrotask(() => {
        for (const h of [...procExitHandlers]) h(null)
      })
    }
    return true
  }),
  pid: 12345,
}

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: () => fakeProc,
    execSync: () => {
      throw new Error('execSync mocked: not found')
    },
  }
})

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  // 生命周期事件节：findPiExecutable 探测全不命中 → 'pi' fallback（hermetic）；
  // 其余节（开关关闭）保留真实 existsSync/readdirSync 供 tmp 读写断言。
  return {
    ...actual,
    existsSync: ((p: Parameters<typeof actual.existsSync>[0]) =>
      lifecycleFsMock.enabled ? false : actual.existsSync(p)) as typeof actual.existsSync,
    readdirSync: ((...args: unknown[]) =>
      lifecycleFsMock.enabled ? [] : (actual.readdirSync as (...a: unknown[]) => unknown)(...args)) as typeof actual.readdirSync,
  }
})

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => '/mock/home' }
})

vi.mock('@taiji/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared')>()
  return { ...actual, ENV_WHITELIST_PREFIXES: ['PATH', 'HOME', 'USER', 'LANG', 'TERM'] }
})

// RT-4#1 起销毁链 checkpoint.detach 步经 runDestroyStepIsolated 隔离（失败写入 crash log），
// mock 必须带 RUN_* 常量让 checkpoint store 单例可构造——否则构造期 throw 会在崩溃日志里
// 多出 destroy-chain-step-failed 行，污染本文件「抑制语义 / crash 恰一条」断言。
// 展开 actual：同文件另两节（crash-forensics-logger）需要真实 logger（其 import @taiji/shared/paths
// 的 getSessionLogsDir/getSessionStoreDir）。
vi.mock('@taiji/shared/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared/paths')>()
  return {
    ...actual,
    getDataDir: () => '/mock/home/.taiji',
    RUN_CHECKPOINT_FILENAME: 'runtime-checkpoint.json',
    RUN_CHECKPOINT_FAILED_PREFIX: 'runtime-checkpoint-failed-',
    RUN_CHECKPOINT_FAILED_RETENTION: 3,
  }
})

// W0 子开关派生快照（RpcClient.start 内 fail-visible 写 <dataDir>/extension-features.json）：
// 本文件假数据目录 /mock/home/.taiji 在 fs-guard 白名单外，真写 mkdir ENOENT 被转译成
// 「pi 未安装」（part5/part3/part4 同族）。快照语义有专属覆盖（extension-features-file.test.ts），
// 本文件只锁日志生命周期接线——置 no-op（读 fallback 声明文件亦在 tmp 白名单内，无副作用）。
vi.mock('../pi/extension-features-file.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pi/extension-features-file.js')>()
  return {
    ...actual,
    writeSpawnExtensionFeaturesFile: () => undefined,
  }
})

vi.mock('../pi/pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pi/pi-paths.js')>()
  return {
    ...actual,
    getSessionsDir: () => '/mock/home/.taiji/sessions',
    getPiAgentDir: () => '/mock/home/.taiji/agent',
  }
})

vi.mock('../pi/pi-provider-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pi/pi-provider-store.js')>()
  return { ...actual, getDefaultModel: () => null }
})

// ======================================================================
// ← src/__tests__/wiring-bundle.test.ts（节：crash-log-composition-root-wiring + u-init）
// ======================================================================
describe('wiring-bundle', () => {
describe('crash-log-composition-root-wiring', () => {
const createdDirs: string[] = []

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'crash-log-root-wiring-'))
  createdDirs.push(dir)
  return dir
}

afterEach(async () => {
  await closeCrashLog() // 单例复位（??= 幂等语义；下个用例可指向新 tmpdir）
})
afterAll(() => {
  // maxRetries+retryDelay（crash-log.test.ts 同款）：teardown 与在途异步写竞争吞瞬态
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('runtime 组合根初始化运行日志单例（u-init）', () => {
  it('index.ts import 并在 main() 内调用 initCrashLog(getDataDir(), logger)（对齐 initLogger 时序 + 留痕出口注入）', () => {
    const source = readFileSync(new URL('../../index.ts', import.meta.url), 'utf8')

    // 接线存在性：import 单例 init + 在组合根调用（唯一生产调用点；main 侧另有双胞胎）。
    // import 行随 #31 扩为多导出（closeCrashLog 进 shutdown 序）——断言改为对 init
    // 符号的 import 存在性（防字面量与导出清单耦合），close 接线由 shutdown 序测试检查。
    expect(source).toMatch(/import\s*\{[^}]*initCrashLog[^}]*\}\s*from\s*'\.\/infra\/crash-log\.js'/)
    expect(source).toContain('initCrashLog(getDataDir(), logger)')

    // 时序：initLogger 之后（initLogger 已验证 getDataDir() 可用）、token 解析 / service
    // 构造之前（任何一个 service 都可能 append 运行日志，晚于其构造 = 早期事件静默丢）
    const initLoggerIdx = source.indexOf('initLogger(getDataDir())')
    const initRunLogIdx = source.indexOf('initCrashLog(getDataDir(), logger)')
    const tokenIdx = source.indexOf('const runtimeToken = resolveRuntimeToken()')
    const serviceIdx = source.indexOf('const pm = new ProcessManager(')
    expect(initLoggerIdx).toBeGreaterThan(-1)
    expect(tokenIdx).toBeGreaterThan(-1)
    expect(serviceIdx).toBeGreaterThan(-1)
    expect(initRunLogIdx).toBeGreaterThan(initLoggerIdx)
    expect(initRunLogIdx).toBeLessThan(tokenIdx)
    expect(initRunLogIdx).toBeLessThan(serviceIdx)
  })

  it('init 前 getCrashLog() 为 no-op：append 不落盘、crashes 目录不创建（未初始化契约）', () => {
    const dir = makeDataDir()
    expect(() =>
      getCrashLog().append({ layer: 'runtime', event: 'crash', detailDigest: 'pre-init' }),
    ).not.toThrow()
    expect(existsSync(join(dir, 'logs', 'crashes'))).toBe(false)
  })

  it('init 后 getCrashLog() 非 no-op：事件真实落 <dataDir>/logs/crashes/runtime.jsonl（生产链路接通）', async () => {
    const dir = makeDataDir()
    initCrashLog(dir)

    // 组合根初始化后，runtime 侧事件经同一单例可见（pi-respawn / 生命周期事件共用）
    getCrashLog().append({
      layer: 'pi',
      event: 'auto-respawn',
      reason: 'scheduled',
      sessionId: 's1',
      detailDigest: 'attempt=1 delayMs=5000',
    })
    await closeCrashLog()

    const runLog = join(dir, 'logs', 'crashes', 'runtime.jsonl')
    expect(existsSync(runLog)).toBe(true)
    const rows = readFileSync(runLog, 'utf8').split('\n').filter((l) => l !== '')
    expect(rows).toHaveLength(1)
    expect(JSON.parse(rows[0]!)).toMatchObject({
      layer: 'pi',
      event: 'auto-respawn',
      reason: 'scheduled',
      sessionId: 's1',
    })
  })
})
});
});

// ======================================================================
// ← src/__tests__/crash-forensics-logger.test.ts
// ======================================================================
describe('crash-forensics-logger', () => {
type LoggerModule = typeof import('../logger.js')

let logger: LoggerModule | undefined
let dataDir: string

const LOG_ENV_KEYS = ['TAIJI_LOG_MAX_BYTES', 'TAIJI_LOG_KEEP_DAYS', 'TAIJI_LOG_LEVEL'] as const

/** 让事件循环转一圈：WriteStream 的异步 fd open / flush 在 tick 间完成（生产节奏）。 */
function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** 以指定 env 重新加载 logger 模块（与 logger.test.ts 同款隔离惯例）。 */
async function loadLogger(env: Record<string, string> = {}): Promise<LoggerModule> {
  vi.resetModules()
  for (const key of LOG_ENV_KEYS) delete process.env[key]
  for (const [k, v] of Object.entries(env)) process.env[k] = v
  return import('../logger.js')
}

function logsDir(): string {
  return join(dataDir, 'logs')
}

let savedEnv: Record<string, string | undefined>

beforeEach(() => {
  lifecycleFsMock.enabled = false
  dataDir = mkdtempSync(join(tmpdir(), 'crash-forensics-logger-test-'))
  savedEnv = Object.fromEntries(LOG_ENV_KEYS.map((k) => [k, process.env[k]]))
})

afterEach(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  await logger?.closeLogger().catch(() => {})
})

describe('captureMemorySnapshot', () => {
  it('captureMemorySnapshot：返回非负四指标（process.memoryUsage 直采）', async () => {
    logger = await loadLogger()
    const snap = logger.captureMemorySnapshot()
    for (const key of ['rss', 'heapUsed', 'heapTotal', 'external'] as const) {
      expect(typeof snap[key]).toBe('number')
      expect(snap[key]).toBeGreaterThanOrEqual(0)
    }
  })
})

describe('D6-④ pi-crash 上下文头', () => {
  it('formatPiCrashContextHeader：五字段逐行 [runtime-context] key=value', async () => {
    logger = await loadLogger()
    const header = logger.formatPiCrashContextHeader({
      sessionId: 'sid-abc',
      sessionFile: '/home/u/.taiji/agent/sessions/abc.jsonl',
      lastRpcCommand: 'send_prompt',
      uptimeMs: 123_456,
      memory: { rss: 1, heapUsed: 2, heapTotal: 3, external: 4 },
    })
    const lines = header.split('\n')
    expect(lines).toEqual([
      '[runtime-context] sessionId=sid-abc',
      '[runtime-context] sessionFile=/home/u/.taiji/agent/sessions/abc.jsonl',
      '[runtime-context] lastRpcCommand=send_prompt',
      '[runtime-context] uptimeMs=123456',
      '[runtime-context] memory={"rss":1,"heapUsed":2,"heapTotal":3,"external":4}',
    ])
  })

  it('取不到的字段显式落 null（不是省略行——事后 grep 可判别「没采到」）', async () => {
    logger = await loadLogger()
    const header = logger.formatPiCrashContextHeader({
      sessionId: null,
      sessionFile: null,
      lastRpcCommand: null,
      uptimeMs: null,
      memory: null,
    })
    expect(header).toContain('[runtime-context] sessionId=null')
    expect(header).toContain('[runtime-context] sessionFile=null')
    expect(header).toContain('[runtime-context] lastRpcCommand=null')
    expect(header).toContain('[runtime-context] uptimeMs=null')
    expect(header).toContain('[runtime-context] memory=null')
  })

  it('writePiCrashLog 第三参 context：[runtime-context] 块落盘且在 stderr 原文之前（A8 交叉归因）', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    logger.writePiCrashLog('ctx-sid', 'TypeError: boom\nat assertActive', {
      sessionId: 'ctx-sid',
      sessionFile: '/sessions/ctx-sid.jsonl',
      lastRpcCommand: 'send_prompt',
      uptimeMs: 999,
      memory: { rss: 10, heapUsed: 5, heapTotal: 8, external: 1 },
    })
    await logger.closeLogger()
    const date = new Date().toISOString().slice(0, 10)
    // 布局反转：合法 sid 落树内 <root>/<sid>/logs/pi-crash-<date>.log（文件名去 sid）
    const content = readFileSync(join(dataDir, 'ext-sessions', 'ctx-sid', 'logs', `pi-crash-${date}.log`), 'utf8')
    // 顺序：runtime-context 头块 → 空行分隔 → stderr 原文
    const ctxIdx = content.indexOf('[runtime-context] sessionId=ctx-sid')
    const memIdx = content.indexOf('[runtime-context] memory=')
    const stderrIdx = content.indexOf('TypeError: boom')
    expect(ctxIdx).toBeGreaterThan(-1)
    expect(memIdx).toBeGreaterThan(ctxIdx)
    expect(stderrIdx).toBeGreaterThan(memIdx)
    expect(content).toContain('[runtime-context] sessionFile=/sessions/ctx-sid.jsonl')
    expect(content).toContain('[runtime-context] lastRpcCommand=send_prompt')
    expect(content).toContain('[runtime-context] uptimeMs=999')
    // 头块与 stderr 之间有空行分隔
    expect(content).toMatch(/\[runtime-context\] memory=[^\n]*\n\nTypeError: boom/)
  })

  it('writePiCrashLog 不传 context：与历史形态逐字一致（纯 stderr 内容，无 runtime-context）', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    logger.writePiCrashLog('legacy-sid', 'old-style crash')
    await logger.closeLogger()
    const date = new Date().toISOString().slice(0, 10)
    const content = readFileSync(join(dataDir, 'ext-sessions', 'legacy-sid', 'logs', `pi-crash-${date}.log`), 'utf8')
    expect(content).toContain('old-style crash')
    expect(content).not.toContain('[runtime-context]')
  })
})

describe('D6-⑤ plugin-crash log（plugin worker 崩溃取证落盘）', () => {
  it('plugin-crash-<date>-<workerId>.log 落盘，内容完整、缺尾换行补齐', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    const content = [
      'plugin worker crashed: Worker exited with code 1',
      '[runtime-context] {"workerId":"trusted-1","threadId":11,"pluginIds":["demo"],"trustLevel":"trusted"}',
      '',
      'throw new Error("uncaught in worker")',
    ].join('\n')
    logger.writePluginCrashLog('trusted-1', content)
    await logger.closeLogger()
    const date = new Date().toISOString().slice(0, 10)
    const file = join(logsDir(), `plugin-crash-${date}-trusted-1.log`)
    expect(existsSync(file)).toBe(true)
    const written = readFileSync(file, 'utf8')
    expect(written).toContain('Worker exited with code 1')
    expect(written).toContain('"workerId":"trusted-1"')
    expect(written).toContain('uncaught in worker')
    expect(written.endsWith('\n')).toBe(true)
  })

  it('多次调用 append 语义不覆盖历史（同 worker 冷却窗内重复崩溃）', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    logger.writePluginCrashLog('trusted-2', 'first crash')
    logger.writePluginCrashLog('trusted-2', 'second crash')
    await logger.closeLogger()
    const date = new Date().toISOString().slice(0, 10)
    const written = readFileSync(join(logsDir(), `plugin-crash-${date}-trusted-2.log`), 'utf8')
    expect(written).toContain('first crash')
    expect(written).toContain('second crash')
  })

  it('logger 未初始化时 no-op：不抛错、无文件产生', async () => {
    logger = await loadLogger()
    expect(() => logger!.writePluginCrashLog('never-init', 'stderr')).not.toThrow()
    expect(existsSync(logsDir())).toBe(false)
  })

  it('workerId 全非法字符回落 noworker 占位（文件名始终可构造）', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    logger.writePluginCrashLog('###/**', 'illegal worker id')
    await logger.closeLogger()
    const date = new Date().toISOString().slice(0, 10)
    const files = readdirSync(logsDir()).filter((n) => n.startsWith('plugin-crash-'))
    expect(files).toEqual([`plugin-crash-${date}-noworker.log`])
  })
})

describe('D6-⑦ 清理前缀扩展与保留天数 shared 化', () => {
  /** 以相对「现在」的 mtime 偏移天数造日志文件。 */
  function seedLog(name: string, ageDays: number): string {
    mkdirSync(logsDir(), { recursive: true })
    const file = join(logsDir(), name)
    writeFileSync(file, 'x')
    const t = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000)
    utimesSync(file, t, t)
    return file
  }

  it('超龄 plugin-crash-* 被清理（新写侧配清理通道，D6-⑦ 有写入无清理 = 新债）', async () => {
    const oldPluginCrash = seedLog('plugin-crash-2026-07-01-trusted-1.log', 10)
    const recentPluginCrash = seedLog(`plugin-crash-${new Date().toISOString().slice(0, 10)}-trusted-2.log`, 0)
    logger = await loadLogger({ TAIJI_LOG_KEEP_DAYS: '7' })
    logger.initLogger(dataDir)
    expect(existsSync(oldPluginCrash)).toBe(false)
    expect(existsSync(recentPluginCrash)).toBe(true)
    await logger.closeLogger()
  })

  it('固定名 stderr 文件不进超龄清单（writer 持有型 append fd 的 unlink = 静默写丢，设计 v7-③）', async () => {
    const fixedRuntime = seedLog('electron-runtime-stderr.log', 30)
    const fixedZcode = seedLog('zcode-appserver-stderr.log', 30)
    logger = await loadLogger({ TAIJI_LOG_KEEP_DAYS: '7' })
    logger.initLogger(dataDir)
    // 30 天 >> 7 天保留期，但两个固定名不匹配任何清理前缀，必须原样保留
    expect(existsSync(fixedRuntime)).toBe(true)
    expect(existsSync(fixedZcode)).toBe(true)
    await logger.closeLogger()
  })

  it('保留天数走 shared readLogKeepDays()：env 调用时读取生效（TAIJI_LOG_KEEP_DAYS=1）', async () => {
    // 2 天前 > 1 天保留期 → 清；环境变量在 initLogger 前注入即生效（无需重启模块）
    const boundary = seedLog('runtime-2026-01-01.log', 2)
    const fresh = seedLog('runtime-old-name.log', 0.5)
    logger = await loadLogger({ TAIJI_LOG_KEEP_DAYS: '1' })
    logger.initLogger(dataDir)
    expect(existsSync(boundary)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
    await logger.closeLogger()
  })

  it('源码硬保证：logger.ts 无进程内 KEEP_DAYS 常量定义（已提升 shared readLogKeepDays）', () => {
    const source = readFileSync(new URL('../logger.ts', import.meta.url), 'utf8')
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    expect(code).not.toMatch(/const\s+KEEP_DAYS\s*=/)
    expect(code).not.toMatch(/const\s+DEFAULT_KEEP_DAYS\s*=/)
    expect(code).toContain("from '@taiji/shared'")
  })
})
});

// ======================================================================
// ← src/__tests__/crash-log-session-lifecycle-events.test.ts
// ======================================================================
describe('crash-log-session-lifecycle-events', () => {
function emitProcExit(code: number | null): void {
  for (const h of [...procExitHandlers]) h(code)
}

function emitStderr(text: string): void {
  for (const h of [...procStderrDataHandlers]) h(Buffer.from(text))
}

let dataDir: string

/** 真崩溃日志 + 真进程管理器 + 真 SessionService 的组合环境（makeEnv 同款轻量 deps）。 */
async function makeEnv() {
  initCrashLog(dataDir)
  const pm = new ProcessManager('/mock/project-root')
  const broker = { broadcast: vi.fn((_: ServerMessage) => {}) } as unknown as IMessageBroker
  const svc = new SessionService(
    pm as unknown as IProcessManager,
    broker,
    () => ({ attach: vi.fn(), detach: vi.fn() }),
    '/mock/project-root',
    {} as never,
    { getDefaultModel: () => ({ provider: 'test-provider', modelId: 'test-model' }) } as never,
    {
      scanSessions: vi.fn(() => []),
      extractSessionOutcome: vi.fn(() => null),
      persistSessionEnd: vi.fn(),
      invalidateScanCache: vi.fn(),
      refreshAll: vi.fn(),
      invalidateMetaCache: vi.fn(),
    } as never,
    { readGitInfo: vi.fn(() => undefined), pruneStaleCache: vi.fn() } as never,
    {} as never,
  )
  return { pm, svc }
}

/**
 * close 后读崩溃日志并逐行 parse（任何半行都会抛）。不用 existsSync 判存在——本文件把
 * existsSync mock 成恒 false（findPiExecutable hermetic 前提），readFileSync ENOENT
 * 容错才不被 mock 干扰。
 */
async function readCrashLog(): Promise<CrashRunLogEvent[]> {
  await closeCrashLog()
  const file = join(dataDir, 'logs', 'crashes', 'runtime.jsonl')
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  return raw.split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as CrashRunLogEvent)
}

// ── Tests ────────────────────────────────────────────────────────

describe('D1 崩溃日志 session 生命周期事件接线（u1d1）', () => {
  beforeEach(() => {
    lifecycleFsMock.enabled = true
  })

  afterEach(async () => {
    lifecycleFsMock.enabled = false
    await closeCrashLog().catch(() => {})
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('验收①③ 抑制语义：lifecycle.delete（destroySession 先删 Map）产生 shutdown+deleted，exit handler 静默不产生 crash', async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'crash-log-u1d1-del-'))
    const { pm, svc } = await makeEnv()

    // （本文件 exit 全部由测试在 createSession
    // 之后手动 emit，恒在窗口外；生产缺省 500ms 不变）
    await pm.createSession('sid-del', '/project')
    await svc.initializeManagedSession('sid-del', {} as unknown as IPiEngine, '/project', 'label')
    expect(pm.hasClient('sid-del')).toBe(true)

    // 主动删真链：lifecycle.delete → pm.destroySession（先删 Map 再 kill）→ removeSessionEntry
    await svc.delete('sid-del')
    await Promise.resolve() // 排空 kill mock 的 queueMicrotask（信号致死的 exit 事件）
    emitProcExit(null) // 迟到的重复 exit——反查无条目，必须静默

    const events = await readCrashLog()

    // shutdown 来自杀链发起处（destroySession），reason=planned
    const shutdowns = events.filter((e) => e.event === 'shutdown')
    expect(shutdowns).toHaveLength(1)
    expect(shutdowns[0]).toMatchObject({ layer: 'pi', event: 'shutdown', reason: 'planned', sessionId: 'sid-del' })

    // deleted 来自 removeSessionEntry 汇聚点（主动删路径）
    const deleteds = events.filter((e) => e.event === 'deleted')
    expect(deleteds).toHaveLength(1)
    expect(deleteds[0]).toMatchObject({ layer: 'pi', event: 'deleted', sessionId: 'sid-del' })

    // 抑制语义核心断言：exit handler 静默路径不产生 crash（挂 exit handler 事件范围即错）
    expect(events.some((e) => e.event === 'crash')).toBe(false)
  })

  it('验收② 异常退出：crash 事件含 sessionId+exitCode+非空 detailDigest（stderr 尾部摘要），deleted 收殓路径在场', async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'crash-log-u1d1-crash-'))
    const { pm, svc } = await makeEnv()

    await pm.createSession('sid-crash', '/project')
    await svc.initializeManagedSession('sid-crash', {} as unknown as IPiEngine, '/project', 'label')

    // 5s 后自动 respawn 的 restore 内核 mock（真实实现会磁盘扫描，测试只关心事件范围）
    vi.spyOn(svc, 'restoreSession').mockResolvedValue({ id: 'sid-crash' } as never)

    // 崩溃现场：先有 stderr 输出，再异常退出（code 1）
    emitStderr('TypeError: Cannot read properties of undefined')
    emitStderr('at AgentSession.run (agent-session.js:1)')
    emitProcExit(1)

    const events = await readCrashLog()

    const crashes = events.filter((e) => e.event === 'crash')
    expect(crashes).toHaveLength(1)
    const crash = crashes[0]
    expect(crash.layer).toBe('pi')
    expect(crash.sessionId).toBe('sid-crash')
    expect(crash.exitCode).toBe(1)
    expect(crash.detailDigest).toBeTruthy()
    expect(crash.detailDigest).toContain('TypeError: Cannot read properties of undefined')

    // 异常退收殓路径：onSessionExit 链 → removeSessionEntry 汇聚点产生 deleted
    expect(events.filter((e) => e.event === 'deleted').map((e) => e.sessionId)).toEqual(['sid-crash'])

    // 计划内杀链未发生：无 shutdown 行
    expect(events.some((e) => e.event === 'shutdown')).toBe(false)
  })

  it('destroyAll：逐 session 经 destroySession 杀链发起处各产生一条 shutdown', async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'crash-log-u1d1-destroy-all-'))
    const { pm } = await makeEnv()

    await pm.createSession('sid-a', '/project')
    await pm.createSession('sid-b', '/project')
    await pm.destroyAll()
    await Promise.resolve()

    const events = await readCrashLog()
    expect(events.filter((e) => e.event === 'shutdown').map((e) => e.sessionId).sort()).toEqual(['sid-a', 'sid-b'])
    expect(events.every((e) => e.event !== 'crash')).toBe(true)
  })

  it('detailDigest ≤2KB：超长 stderr 截断为尾部摘要（防漏设计①）', async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'crash-log-u1d1-digest-'))
    const { pm, svc } = await makeEnv()

    await pm.createSession('sid-big', '/project')
    await svc.initializeManagedSession('sid-big', {} as unknown as IPiEngine, '/project', 'label')
    vi.spyOn(svc, 'restoreSession').mockResolvedValue({} as never)

    emitStderr('x'.repeat(5000))
    emitProcExit(1)

    const events = await readCrashLog()
    const crash = events.find((e) => e.event === 'crash')
    expect(crash?.detailDigest).toBeTruthy()
    expect((crash?.detailDigest ?? '').length).toBeLessThanOrEqual(2048)
  })
})
});
