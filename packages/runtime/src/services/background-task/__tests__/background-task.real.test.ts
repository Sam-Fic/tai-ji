/** @real-impl src/infra/pi/event-adapter.ts, src/infra/pi/pi-paths.ts, src/services/background-task/background-task-service.ts, src/services/background-task/registry-source.ts, src/services/background-task/output-tail.ts, src/services/background-task/process-probe.ts, src/services/reap-orphan-pi.ts, src/services/session/background-task-reaper.ts, src/services/session/session-service.ts, src/services/startup-background-init.ts, src/utils/file-lock.ts */
/**
 * BackgroundTaskService / reaper / event-adapter / output-tail / process-probe 合并测试文件
 * （机械合并产物；外层 describe = 源文件基名，节内 hooks 收进各自 describe 保持源作用域等价）。
 *
 * 成员节（横幅标原路径）：
 * - background-task-bundle：EventAdapter 后台任务旁路钩子 / output-tail / process-probe
 * - background-task-service：BackgroundTaskService（P1/D2/D8/D1/D6/D7）
 * - background-task-reaper：后台任务收殓器（三分支判定 / pid 复用防御 / 损坏防御 / 触发面 A/B）
 *
 * 运行：cd packages/runtime && TAIJI_TEST_INTEGRATION=1 TAIJI_SKIP_REAL_PI=1 npx vitest run src/services/background-task/__tests__/background-task.real.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import type { FSWatcher } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import type { BackgroundTaskRegistryEntry } from '@zhushanwen/extension-protocol'
import { getSessionStoreDir } from '@taiji/shared/paths'
import { EventAdapter } from '../../../infra/pi/event-adapter.js'
import { getPiAgentDir } from '../../../infra/pi/pi-paths.js'
import { OUTPUT_TAIL_DEFAULT_MAX_BYTES, OUTPUT_TAIL_MAX_LINES, readOutputTail } from '../output-tail.js'
import { PROBE_TIMEOUT_MS, probeProcessStartTimeMs } from '../process-probe.js'
import { BackgroundTaskService, type BackgroundTaskServiceDeps } from '../background-task-service.js'
import {
  getSessionRegistryPath,
  readRegistryEntriesWithStatus,
  reapSessionBackgroundTasks,
  reapAllSessionsBackgroundTasks,
  type BackgroundTaskReapDeps,
  type BackgroundTaskReapResult,
} from '../../session/background-task-reaper.js'
import { SessionService } from '../../session/session-service.js'
import { runStartupBackgroundInit, type StartupBackgroundDeps } from '../../startup-background-init.js'
import { reapOrphanPiProcesses } from '../../reap-orphan-pi.js'

// ======================================================================
// hoisted vi.mock 区（vi.mock 必须在文件顶层；各源 mock 语义保留）
// ======================================================================

// ── node:fs 部分 mock：仅注入 ⑤ tmp 写失败分支（默认委托真实实现）──
const fsMock = vi.hoisted(() => ({
  writeFileSync: vi.fn(),
  actual: null as unknown as typeof import('node:fs'),
}))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  fsMock.actual = actual
  // 工厂内即设默认委托：被测模块图任何 fs 调用都先拿到真实行为
  fsMock.writeFileSync.mockImplementation(actual.writeFileSync as never)
  return { ...actual, writeFileSync: fsMock.writeFileSync }
})

// ── utils/file-lock 部分 mock：仅注入 ⑤ 锁获取失败分支（默认委托真实实现）──
const fileLockMock = vi.hoisted(() => ({
  withFileLockSync: vi.fn(),
  actual: null as unknown as typeof import('../../../utils/file-lock.js'),
}))
vi.mock('../../../utils/file-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../utils/file-lock.js')>()
  fileLockMock.actual = actual
  // 工厂内即设默认委托：被测模块图的锁调用默认走真实实现
  fileLockMock.withFileLockSync.mockImplementation(actual.withFileLockSync as never)
  return { ...actual, withFileLockSync: fileLockMock.withFileLockSync }
})

// ── execFile mock：保真复刻 callback + promisify.custom 双形态 ──────

const execFileMock = vi.hoisted(() => vi.fn())


vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const { promisify } = await import('node:util')
  // callback 形态（promisify 默认路径不消费，仅为形态完整性）
  const mocked = ((file: string, args: readonly string[], options: object, callback: (err: Error | null, out: { stdout: string; stderr: string }) => void) => {
    execFileMock(file, args, options, callback)
  }) as unknown as typeof actual.execFile
  // promisify.custom 形态：真实 execFile 经 promisify 后 resolve { stdout, stderr }——
  // process-probe.ts 模块加载期即 promisify(execFile)，必须走同一路径才反映生产契约
  Object.defineProperty(mocked, promisify.custom, {
    value: (file: string, args: readonly string[], options: object) =>
      new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        execFileMock(file, args, options, (err: Error | null, out: { stdout: string; stderr: string }) =>
          err ? reject(err) : resolve(out),
        )
      }),
  })
  return { ...actual, execFile: mocked }
})

// ── reaper 节 mock 组 ──

// ── 触发面 A/B 挂接观测：包装真实入口为 vi.fn（默认实现 = 真实行为透传；挂接方
// （session-service / startup-background-init）与本测试拿到的是同一 mock 实例）──
vi.mock('../../session/background-task-reaper.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../session/background-task-reaper.js')>()
  return {
    ...actual,
    reapSessionBackgroundTasks: vi.fn(actual.reapSessionBackgroundTasks),
    reapAllSessionsBackgroundTasks: vi.fn(actual.reapAllSessionsBackgroundTasks),
  }
})

// ── startup-background-init 挂接测试的 mock 组（对齐 src/services/startup-background-init.test.ts）──
vi.mock('../../migration/legacy-provider-migration.js', () => ({
  migrateProviderConfig: vi.fn(async () => ({
    catalog: { migrated: [], kept: [], skipped: [], failed: [], errors: [] },
    enabled: { migratedEnabled: false, fullDisabledWarn: false },
  })),
}))
vi.mock('../../rename-session-config.js', () => ({ ensureAutoRenameDefault: vi.fn() }))
vi.mock('../../extension-startup-config.js', () => ({
  ensureDeclaredStartupConfigs: vi.fn(() => ({ ensured: 0, skipped: 0, failed: 0 })),
}))
vi.mock('../../reap-orphan-pi.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../reap-orphan-pi.js')>()
  return {
    ...actual,
    // 挂载方从该模块 import 常量与函数，mock 需两者都供给（值与真实实现一致）
    ORPHAN_REAP_DELAY_MS: 5_000,
    reapOrphanPiProcesses: vi.fn(actual.reapOrphanPiProcesses),
  }
})

// ======================================================================
// background-task-bundle（源：src/services/background-task/background-task-bundle.test.ts）
// ======================================================================
describe('background-task-bundle', () => {


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← src/services/background-task/event-adapter-background-task-hooks.test.ts
// ======================================================================

function attachAdapter(onBackgroundTaskActivity?: (sessionId: string) => void) {
  const interpret = vi.fn()
  const adapter = new EventAdapter('sid-1', interpret, onBackgroundTaskActivity)
  let listener: (event: unknown) => void = () => {}
  const unsub = vi.fn()
  adapter.attach({ onEvent: (l) => { listener = l as typeof listener; return unsub } })
  return { adapter, interpret, listener, unsub }
}


const BASH_EXIT_NOTICE = {
  type: 'message_start',
  message: { role: 'custom', content: '[background-bash] bt-x finished (exit 0)', customType: 'background-bash' },
}

const BASH_TOOL_END = {
  type: 'tool_execution_end',
  toolCallId: 'tc-1',
  toolName: 'bash',
  result: { content: [{ type: 'text', text: 'ok' }] },
  isError: false,
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('event-adapter-background-task-hooks', () => {
describe('EventAdapter 后台任务旁路钩子（D2 触发点②）', () => {
  it('customType background-bash 消息触发旁路，翻译输出不受影响（message.customStart 照常产出）', () => {
    const activity = vi.fn()
    const { interpret, listener } = attachAdapter(activity)
    listener(BASH_EXIT_NOTICE)
    expect(activity).toHaveBeenCalledTimes(1)
    expect(activity).toHaveBeenCalledWith('sid-1')
    // 纯旁路：既有翻译（customStart 帧）原样产出
    const kinds = interpret.mock.calls[0][0].map((e: { kind: string }) => e.kind)
    expect(kinds).toContain('message')
  })

  it('bash 工具调用结束触发旁路；非 bash 工具不触发', () => {
    const activity = vi.fn()
    const { listener } = attachAdapter(activity)
    listener(BASH_TOOL_END)
    expect(activity).toHaveBeenCalledTimes(1)
    listener({ ...BASH_TOOL_END, toolName: 'read' })
    listener({ type: 'message_start', message: { role: 'custom', content: '', customType: 'other-type' } })
    listener({ type: 'agent_start' })
    expect(activity).toHaveBeenCalledTimes(1)
  })

  it('未注入回调：零影响不炸（既有两参构造兼容）', () => {
    const { interpret, listener } = attachAdapter(undefined)
    expect(() => listener(BASH_EXIT_NOTICE)).not.toThrow()
    expect(() => listener(BASH_TOOL_END)).not.toThrow()
    expect(interpret).toHaveBeenCalledTimes(2)
  })

  it('畸形事件形态：旁路静默跳过，不干扰翻译/事件流', () => {
    const activity = vi.fn()
    const { interpret, listener } = attachAdapter(activity)
    // 畸形但非 null（PiEventListener 契约事件流无 null；null 违约不在此测）
    expect(() => listener({ type: 'message_start', message: null })).not.toThrow()
    expect(() => listener({ type: 42 })).not.toThrow()
    expect(activity).not.toHaveBeenCalled()
    // 正常翻译仍工作：message:null 走 assistant-turn 兜底分支产出 2 事件，type:42 未知类型仍以空批次进入 interpret
    listener(BASH_EXIT_NOTICE)
    expect(activity).toHaveBeenCalledTimes(1)
    expect(interpret).toHaveBeenCalledTimes(3)
  })
})
});

// ======================================================================
// ← src/services/background-task/output-tail.test.ts
// ======================================================================

let dir: string

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('output-tail', () => {
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bg-task-tail-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('runtime 侧 tail 口径（调用方实参契约）', () => {
  it('默认口径常量：32KB（D3 output RPC 默认上界）/ 2000 行', () => {
    expect(OUTPUT_TAIL_DEFAULT_MAX_BYTES).toBe(32 * 1024)
    expect(OUTPUT_TAIL_MAX_LINES).toBe(2000)
  })

  it('re-export 链可读尾部：小文件全文返回（protocol 实现，text/truncated 形态）', () => {
    const p = join(dir, 'task.log')
    writeFileSync(p, 'line1\nline2\nline3\n', 'utf8')
    expect(readOutputTail(p, { maxBytes: OUTPUT_TAIL_DEFAULT_MAX_BYTES, maxLines: OUTPUT_TAIL_MAX_LINES })).toEqual({
      text: 'line1\nline2\nline3\n',
      truncated: false,
    })
  })

  it('行上限口径生效：超 2000 行截尾且 truncated=true（2000 行实参透传 protocol）', () => {
    const p = join(dir, 'many.log')
    writeFileSync(p, Array.from({ length: 2500 }, (_, i) => `n${i}`).join('\n'), 'utf8')
    const result = readOutputTail(p, { maxBytes: 1024 * 1024, maxLines: OUTPUT_TAIL_MAX_LINES })
    expect(result!.truncated).toBe(true)
    expect(result!.text.split('\n')).toHaveLength(2000)
    expect(result!.text.endsWith('n2499')).toBe(true)
  })

  it('文件不存在 → undefined（调用方映射 lost 语义）', () => {
    expect(readOutputTail(join(dir, 'never.log'), { maxBytes: OUTPUT_TAIL_DEFAULT_MAX_BYTES, maxLines: OUTPUT_TAIL_MAX_LINES })).toBeUndefined()
  })
})
});

// ======================================================================
// ← src/services/background-task/process-probe.test.ts
// ======================================================================

// ── execFile mock：保真复刻 callback + promisify.custom 双形态 ──────



type ExecCallback = (err: Error | null, out: { stdout: string; stderr: string }) => void


function resolveWith(stdout: string): void {
  execFileMock.mockImplementation((_file: string, _args: readonly string[], _options: object, cb: ExecCallback) => {
    cb(null, { stdout, stderr: '' })
  })
}


function rejectWith(err: Error): void {
  execFileMock.mockImplementation((_file: string, _args: readonly string[], _options: object, cb: ExecCallback) => {
    cb(err, { stdout: '', stderr: '' }) // reject 路径 out 不被消费，空形态占位
  })
}


// ── platform 切换（process.platform 是 getter-only 自有属性，须 defineProperty） ──

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor


function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
}


const PID = 4242

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('process-probe', () => {
afterEach(() => {
  Object.defineProperty(process, 'platform', realPlatform)
  execFileMock.mockReset()
  vi.restoreAllMocks()
})
// ── 四个安全分支 ──────────────────────────────────────────────────

describe('probeProcessStartTimeMs：kill 安全判定输入侧（undefined = 分支④拒绝 kill）', () => {
  it('① 非法 pid（0/负数/非整数/非有限数）→ undefined，不发起探测', async () => {
    setPlatform('darwin')
    resolveWith('Mon Sep  7 10:00:00 2026') // 若检查失效，此输出会返回合法 ms——用「未被调用」双保险
    for (const pid of [0, -1, -100, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(probeProcessStartTimeMs(pid)).resolves.toBeUndefined()
    }
    expect(execFileMock).not.toHaveBeenCalled()
  })

  it('② posix stdout 垃圾文本 → undefined（解析失败不得为 NaN，否则绕过拒绝分支误杀）', async () => {
    setPlatform('darwin')
    resolveWith('process not found\n') // ps 对不存在 pid 的部分形态输出非日期文本
    await expect(probeProcessStartTimeMs(PID)).resolves.toBeUndefined()
  })

  it('②b posix 空 stdout → undefined（ps 输出空白的退化形态）', async () => {
    setPlatform('darwin')
    resolveWith('   \n')
    await expect(probeProcessStartTimeMs(PID)).resolves.toBeUndefined()
  })

  it('③ posix 合法 `ps -o lstart=` 输出 → epoch ms；命令/超时形态正确', async () => {
    setPlatform('darwin')
    const lstart = 'Mon Sep  7 10:00:00 2026' // Date.parse 按本地时区解释（与登记侧同源）
    resolveWith(`${lstart}\n`)
    await expect(probeProcessStartTimeMs(PID)).resolves.toBe(Date.parse(lstart))
    expect(execFileMock).toHaveBeenCalledTimes(1)
    const [file, args, opts] = execFileMock.mock.calls[0] as [string, string[], { timeout: number }]
    expect(file).toBe('ps')
    expect(args).toEqual(['-o', 'lstart=', '-p', String(PID)])
    expect(opts.timeout).toBe(PROBE_TIMEOUT_MS)
  })

  it('③b win32 合法 ISO 8601 输出 → epoch ms；powershell 命令/超时/windowsHide 形态正确', async () => {
    setPlatform('win32')
    const iso = '2026-09-07T02:00:00.000Z' // Get-Process StartTime → 'o' round-trip 格式
    resolveWith(`${iso}\n`)
    await expect(probeProcessStartTimeMs(PID)).resolves.toBe(Date.parse(iso))
    expect(execFileMock).toHaveBeenCalledTimes(1)
    const [file, args, opts] = execFileMock.mock.calls[0] as [
      string,
      string[],
      { timeout: number; windowsHide: boolean },
    ]
    expect(file).toBe('powershell.exe')
    expect(args).toEqual([
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `(Get-Process -Id ${PID} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`,
    ])
    expect(opts.timeout).toBe(PROBE_TIMEOUT_MS)
    expect(opts.windowsHide).toBe(true)
  })

  it('③c win32 stdout 垃圾文本 → undefined（第二平台分支的解析失败同检查）', async () => {
    setPlatform('win32')
    resolveWith('Access is denied.')
    await expect(probeProcessStartTimeMs(PID)).resolves.toBeUndefined()
  })

  it('④ 探测命令 reject（超时/进程不存在/权限拒绝）→ undefined', async () => {
    setPlatform('darwin')
    rejectWith(Object.assign(new Error('Command failed: ps -o lstart= -p 4242'), { killed: true, code: null }))
    await expect(probeProcessStartTimeMs(PID)).resolves.toBeUndefined()
  })

  it('探测超时契约：PROBE_TIMEOUT_MS = 1000（D6 在役 RPC 路径短超时 ≤1s）', () => {
    expect(PROBE_TIMEOUT_MS).toBe(1_000)
  })
})
});

})

// ======================================================================
// background-task-service（源：src/services/background-task/background-task-service.test.ts）
// ======================================================================
describe('background-task-service', () => {

// ── node:fs 部分 mock：仅注入 ⑤ tmp 写失败分支（默认委托真实实现）──

function delegateFsToReal(): void {
  fsMock.writeFileSync.mockImplementation(fsMock.actual.writeFileSync as never)
}

// ── utils/file-lock 部分 mock：仅注入 ⑤ 锁获取失败分支（默认委托真实实现）──

function delegateFileLockToReal(): void {
  fileLockMock.withFileLockSync.mockImplementation(fileLockMock.actual.withFileLockSync as never)
}

/**
 * 注入模拟 ELOCKED：锁获取即抛（⑤锁获取失败分支——withFileLockSync 预算耗尽 fail-fast
 * 同形态；afterEach 的 delegateFileLockToReal 自动恢复）。
 */
function failFileLock(): void {
  fileLockMock.withFileLockSync.mockImplementation(() => {
    throw Object.assign(new Error('[file-lock] simulated: ELOCKED retry budget exhausted'), { code: 'ELOCKED' })
  })
}

// ── fixtures ──────────────────────────────────────────────────────

const SID = 'sess-1'
const TASK_ID = 'bt-1789-test'
const TASK_PID = 53241
const OWNER_PID = 40001
const STARTED_AT = 1_700_000_000_000

function makeEntry(overrides: Partial<BackgroundTaskRegistryEntry> = {}): BackgroundTaskRegistryEntry {
  return {
    taskId: TASK_ID,
    pid: TASK_PID,
    command: 'pnpm test',
    outputFile: '/tmp/does-not-matter.log',
    startedAt: STARTED_AT,
    state: 'running',
    ownerPiPid: OWNER_PID,
    sessionId: SID,
    ...overrides,
  }
}

let dataDir: string
let agentDir: string

// [session-store-layout-inversion 域 5] registry 布局 = <dataDir>/ext-sessions/<sid>/
// background-tasks/registry.json；agentDir（pi agentDir，service 注入基址）= <dataDir>/agent。
function registryPath(): string {
  return join(dataDir, 'ext-sessions', SID, 'background-tasks', 'registry.json')
}

/** 按契约形状写 registry（JSON indent 2 + 尾部换行；tmp 自建自删）。 */
function writeRegistry(entries: BackgroundTaskRegistryEntry[]): void {
  mkdirSync(dirname(registryPath()), { recursive: true })
  writeFileSync(registryPath(), `${JSON.stringify({ version: 1, entries }, null, 2)}\n`, 'utf8')
}

function readRawEntries(): BackgroundTaskRegistryEntry[] {
  return readRegistryEntriesWithStatus(registryPath()).entries
}

/** deps 工厂：按 pid 路由的判活 mock + 探测/处置 spy（返回契约类型；vi.fn 产物可直接用于 expect 断言）。 */
function makeDeps(overrides: Partial<BackgroundTaskServiceDeps> = {}): BackgroundTaskServiceDeps {
  const isPidAlive = overrides.isPidAlive ?? vi.fn((pid: number) => pid === TASK_PID || pid === OWNER_PID)
  const killProcessTree = overrides.killProcessTree ?? vi.fn()
  const probeProcessStartTimeMs = overrides.probeProcessStartTimeMs ?? vi.fn(async () => STARTED_AT) // 缺省：进程启于登记前（降级档恒过）
  return { isPidAlive, killProcessTree, probeProcessStartTimeMs, ...(overrides.watchDir ? { watchDir: overrides.watchDir } : {}) }
}

function makeService(deps: BackgroundTaskServiceDeps, onTasksChanged = vi.fn()): BackgroundTaskService {
  return new BackgroundTaskService({ onTasksChanged, piAgentDir: agentDir, deps })
}

/**
 * 注入模拟 EACCES：当前 registryPath 的原子写 tmp 文件写入即抛（⑤写失败分支；
 * afterEach 的 delegateFsToReal 自动恢复）。
 */
function failTmpWrites(): void {
  fsMock.writeFileSync.mockImplementation(((p: unknown, ...rest: unknown[]) => {
    if (String(p).startsWith(`${registryPath()}.tmp_`)) {
      throw Object.assign(new Error('EACCES: simulated'), { code: 'EACCES' })
    }
    // writeFileSync 是重载函数：抹平重载签名后透传（仅本测试文件 mock 层）
    return (fsMock.actual.writeFileSync as (...a: unknown[]) => ReturnType<typeof fsMock.actual.writeFileSync>)(p, ...rest)
  }) as typeof fsMock.actual.writeFileSync)
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'bg-task-svc-'))
  agentDir = join(dataDir, 'agent')
  delegateFsToReal()
  delegateFileLockToReal()
})

afterEach(() => {
  delegateFsToReal()
  delegateFileLockToReal()
  vi.useRealTimers()
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  vi.restoreAllMocks()
  // vitest 4 的 restoreAllMocks 只恢复 vi.spyOn，模块级 vi.fn() 的调用历史须显式清，
  // 否则调用次数断言跨用例累计（⑤c 曾因此把累计 10 次误当本次调用）
  fsMock.writeFileSync.mockClear()
  fileLockMock.withFileLockSync.mockClear()
})

// ── P1 探针：并发写×读 1000 次 ───────────────────────────────────

describe('P1: registry 并发写×读 1000 次 parse 成功率 100%', () => {
  it('循环 rename 新文件的写者与无锁读者交错，零 corrupted', async () => {
    mkdirSync(dirname(registryPath()), { recursive: true })
    writeFileSync(registryPath(), `${JSON.stringify({ version: 1, entries: [makeEntry({ taskId: 'bt-init' })] }, null, 2)}\n`, 'utf8')
    let writes = 0
    let writerActive = true
    const writerTick = (): void => {
      if (!writerActive) return
      // 模拟 extension/reaper 写侧：tmp + rename 原子写（循环 rename 新文件）
      const tmp = `${registryPath()}.tmp_writer_${process.pid}`
      writeFileSync(tmp, `${JSON.stringify({ version: 1, entries: [makeEntry({ taskId: `bt-w${writes}` })] }, null, 2)}\n`, 'utf8')
      renameSync(tmp, registryPath())
      writes++
      setImmediate(writerTick)
    }
    setImmediate(writerTick)
    let reads = 0
    let corrupted = 0
    try {
      while (reads < 1000) {
        if (readRegistryEntriesWithStatus(registryPath()).corrupted) corrupted++
        reads++
        if (reads % 25 === 0) await new Promise<void>((resolve) => setImmediate(resolve))
      }
    } finally {
      writerActive = false
    }
    expect(reads).toBe(1000)
    expect(corrupted).toBe(0)
    expect(writes).toBeGreaterThan(0)
  })
})

// ── D2 变更检测：单广播源 + D8 watched ───────────────────────────

describe('D2/D8: 变更检测共享 last-seen 单广播源 + watched 生命周期', () => {
  it('同一变化至多广播一次（共享 last-seen：mtime 未变不重播）', () => {
    const onTasksChanged = vi.fn()
    const service = makeService(makeDeps(), onTasksChanged)
    writeRegistry([makeEntry()])
    service.markWatched(SID)

    // 任务状态迁移：写新 registry 并显式推进 mtime（同 ms 写入 mtime 不变的精度规避）
    writeRegistry([makeEntry({ state: 'exited', exitCode: 0, reason: 'natural', endedAt: STARTED_AT + 9, durationMs: 9 })])
    utimesSync(registryPath(), 1000, 1000)

    // 事件钩子路径消费该 mtime 变化
    service.checkForChanges()
    expect(onTasksChanged).toHaveBeenCalledTimes(1)

    // mtime 未再变 → 不重播（共享 last-seen，非第二广播源）
    service.checkForChanges()
    expect(onTasksChanged).toHaveBeenCalledTimes(1)

    // 新变化 → 再次检测广播第 2 次
    writeRegistry([makeEntry({ state: 'killing' })])
    utimesSync(registryPath(), 2000, 2000)
    service.checkForChanges()
    expect(onTasksChanged).toHaveBeenCalledTimes(2)
    service.dispose()
  })

  it('markWatched 建立基线不广播；mtime 未变时检测静默', () => {
    const onTasksChanged = vi.fn()
    const service = makeService(makeDeps(), onTasksChanged)
    writeRegistry([makeEntry()])
    service.markWatched(SID)
    service.checkForChanges()
    service.checkForChanges()
    expect(onTasksChanged).not.toHaveBeenCalled()
    service.dispose()
  })

  it('垃圾 sid：listTasks 静默空表，检测不告警不广播', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const onTasksChanged = vi.fn()
    const service = makeService(makeDeps(), onTasksChanged)
    const result = service.listTasks('garbage-sid-never-existed')
    expect(result).toEqual({ entries: [], corrupted: false })
    service.markWatched('garbage-sid-never-existed')
    service.checkForChanges()
    expect(onTasksChanged).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalled()
    service.dispose()
  })

  it('dispose 后 watched 清空：checkForChanges 零动作', () => {
    const onTasksChanged = vi.fn()
    const service = makeService(makeDeps(), onTasksChanged)
    writeRegistry([makeEntry()])
    service.markWatched(SID)
    service.dispose()
    writeRegistry([makeEntry({ state: 'exited', exitCode: 0 })])
    utimesSync(registryPath(), 3000, 3000)
    service.checkForChanges()
    expect(onTasksChanged).not.toHaveBeenCalled()
  })
})

// ── 子代理后台任务聚合（主会话合并展示 + 跨进程推送 + kill 落子代理 registry） ──

describe('子代理后台任务聚合视图', () => {
  const SUB_PI_A = '01a2b93e-8cef-765e-a36b-fb81636b89f5'
  const SUB_PI_B = '01a2bab0-ef76-7565-8a3b-1c971a531b76'

  function subRegistryPath(subPiSid: string): string {
    return join(dataDir, 'ext-sessions', subPiSid, 'background-tasks', 'registry.json')
  }

  function writeSubRegistry(subPiSid: string, entries: BackgroundTaskRegistryEntry[]): void {
    mkdirSync(dirname(subRegistryPath(subPiSid)), { recursive: true })
    writeFileSync(subRegistryPath(subPiSid), `${JSON.stringify({ version: 1, entries }, null, 2)}\n`, 'utf8')
  }

  /** 写子代理会话 jsonl（sa-* 文件名 ≠ pi 内部 sessionId，首行 header.id 才是子代理 pi sessionId）。 */
  function writeSubagentSessionFile(saFile: string, subPiSid: string, mainSid = SID): void {
    const dir = join(dataDir, 'ext-sessions', mainSid, 'subagents', 'sessions')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, saFile),
      `${JSON.stringify({ type: 'session', version: 3, id: subPiSid, timestamp: '2026-12-28T00:00:00.000Z', cwd: dataDir })}\n`,
      'utf8',
    )
  }

  it('listTasks 合并主会话与本会话子代理任务（去重、文件名映射正确、不串别的主会话子代理）', () => {
    const service = makeService(makeDeps())
    try {
      writeRegistry([makeEntry({ taskId: 'bt-main-1', sessionId: SID })])
      writeSubagentSessionFile('sa-task-a.jsonl', SUB_PI_A)
      writeSubagentSessionFile('sa-task-b.jsonl', SUB_PI_B)
      writeSubRegistry(SUB_PI_A, [
        makeEntry({ taskId: 'bt-sub-1', sessionId: SUB_PI_A, command: 'sub-a-1' }),
        makeEntry({ taskId: 'bt-sub-2', sessionId: SUB_PI_A, command: 'sub-a-2', state: 'exited', exitCode: 0 }),
      ])
      writeSubRegistry(SUB_PI_B, [
        makeEntry({ taskId: 'bt-sub-3', sessionId: SUB_PI_B, command: 'sub-b-3' }),
        makeEntry({ taskId: 'bt-sub-1', sessionId: SUB_PI_B, command: 'dup-should-ignore' }),
      ])
      // 另一个主会话的子代理任务不得混入
      const OTHER_MAIN = '01a2ba97-258d-7427-aadb-251b379368c1'
      const OTHER_SUB = '01a2b970-72db-75e1-913f-0b4714ece6d3'
      writeSubagentSessionFile('sa-other.jsonl', OTHER_SUB, OTHER_MAIN)
      writeSubRegistry(OTHER_SUB, [makeEntry({ taskId: 'bt-other-main', sessionId: OTHER_SUB })])

      const result = service.listTasks(SID)
      expect(result.corrupted).toBe(false)
      expect(result.entries.map((e) => e.taskId).sort()).toEqual(['bt-main-1', 'bt-sub-1', 'bt-sub-2', 'bt-sub-3'])
    } finally {
      service.dispose()
    }
  })

  it('fs.watch 事件驱动子代理任务推送：回调触发重算监听目录+签名去重广播，dispose 关闭全部句柄', () => {
    interface FakeHandle {
      dir: string
      listener: () => void
      errorCb?: (err: unknown) => void
      closed: boolean
    }
    const handles = new Map<string, FakeHandle>()
    const allHandles: FakeHandle[] = []
    const fakeWatchDir = (dir: string, listener: () => void) => {
      const h: FakeHandle = { dir, listener, closed: false }
      handles.set(dir, h)
      allHandles.push(h)
      return {
        on: (ev: string, cb: (err: unknown) => void) => {
          if (ev === 'error') h.errorCb = cb
        },
        close: () => {
          if (!h.closed) {
            h.closed = true
            if (handles.get(dir) === h) handles.delete(dir)
          }
        },
      } as unknown as FSWatcher
    }

    const onTasksChanged = vi.fn()
    const service = makeService(makeDeps({ watchDir: fakeWatchDir }), onTasksChanged)
    service.markWatched(SID)
    // 子代理目录尚不存在 → 全部回落监听现存祖先目录 <dataDir>
    expect([...handles.keys()]).toEqual([dataDir])

    // 子代理进程写侧：新会话头 + 新 registry.json，随后 OS 向已挂监听目录投递事件
    writeSubagentSessionFile('sa-live.jsonl', SUB_PI_A)
    writeSubRegistry(SUB_PI_A, [makeEntry({ taskId: 'bt-sub-live', sessionId: SUB_PI_A, command: 'sub-live' })])
    const rootHandle = handles.get(dataDir)
    expect(rootHandle).toBeDefined()
    rootHandle?.listener()

    // 推送恰一次且会话归属主会话；监听集重算下移：补上子代理 registry 目录、撤掉不再引用的根祖先句柄
    expect(onTasksChanged).toHaveBeenCalledTimes(1)
    expect(onTasksChanged).toHaveBeenLastCalledWith(SID)
    expect(rootHandle?.closed).toBe(true)
    expect(handles.has(dirname(subRegistryPath(SUB_PI_A)))).toBe(true)

    // 同签名无新写入时再次收到目录事件不重播
    const handleAfter = handles.get(dirname(subRegistryPath(SUB_PI_A)))
    handleAfter?.listener()
    expect(onTasksChanged).toHaveBeenCalledTimes(1)

    // watcher error 分支：移除失效句柄不抛出；dispose 关闭其余全部活跃句柄
    handleAfter?.errorCb?.(new Error('simulated watcher dir removed'))
    expect(handleAfter?.closed).toBe(true)
    service.dispose()
    expect([...handles.keys()]).toEqual([])
    expect(allHandles.every((h) => h.closed)).toBe(true)
  })

  it('killTask 从主会话入口终止子代理任务：killing 预写落在子代理 registry，主 registry 不受影响', async () => {
    writeRegistry([makeEntry({ taskId: 'bt-main-keep', sessionId: SID })])
    writeSubagentSessionFile('sa-kill.jsonl', SUB_PI_A)
    writeSubRegistry(SUB_PI_A, [makeEntry({ taskId: 'bt-sub-kill', sessionId: SUB_PI_A })])
    const deps = makeDeps()
    const service = makeService(deps)
    try {
      const result = await service.killTask(SID, 'bt-sub-kill')
      expect(result).toEqual({ killed: true, reason: 'killed' })
      expect(deps.killProcessTree).toHaveBeenCalledTimes(1)
      const subEntries = readRegistryEntriesWithStatus(subRegistryPath(SUB_PI_A)).entries
      expect(subEntries).toHaveLength(1)
      expect(subEntries[0].state).toBe('killing')
      expect(readRawEntries()).toHaveLength(1)
      expect(readRawEntries()[0].state).toBe('running')
    } finally {
      service.dispose()
    }
  })
})

// ── D1 corrupt 语义 ───────────────────────────────────────────────

describe('D1: registry 损坏 corrupt 语义', () => {
  it('解析失败 → 空表 + corrupted 标记 + .corrupt 隔离，不 throw', () => {
    mkdirSync(dirname(registryPath()), { recursive: true })
    writeFileSync(registryPath(), '{ this is not json', 'utf8')
    const service = makeService(makeDeps())
    const result = service.listTasks(SID)
    expect(result.entries).toEqual([])
    expect(result.corrupted).toBe(true)
    expect(existsSync(`${registryPath()}.corrupt`)).toBe(true)
    expect(existsSync(registryPath())).toBe(false)
  })

  it('kill 在损坏空表上拒绝为 already-exited，不 throw', async () => {
    mkdirSync(dirname(registryPath()), { recursive: true })
    writeFileSync(registryPath(), 'broken', 'utf8')
    const deps = makeDeps()
    const service = makeService(deps)
    const result = await service.killTask(SID, TASK_ID)
    expect(result).toEqual({ killed: false, reason: 'already-exited' })
    expect(deps.killProcessTree).not.toHaveBeenCalled()
  })
})

// ── D6 kill 五分支矩阵 ────────────────────────────────────────────

describe('D6: kill 分支矩阵', () => {
  it('① 活跃+pid 活+身份过+属主活：锁内预写 killing（仅 state 无 reason）→ 信号 → killed + 自写自检广播', async () => {
    writeRegistry([makeEntry()])
    const deps = makeDeps() // pid/owner 均活；probe 缺省恒过（降级档）
    const onTasksChanged = vi.fn()
    const service = makeService(deps, onTasksChanged)
    service.markWatched(SID)
    onTasksChanged.mockClear()

    const result = await service.killTask(SID, TASK_ID)

    expect(result).toEqual({ killed: true, reason: 'killed' })
    const entry = readRawEntries()[0]
    expect(entry.state).toBe('killing')
    expect(Object.hasOwn(entry, 'reason')).toBe(false) // 契约：reason 仅 exited 语义
    expect(deps.killProcessTree).toHaveBeenCalledTimes(1)
    expect(deps.killProcessTree).toHaveBeenCalledWith(TASK_PID)
    expect(onTasksChanged).toHaveBeenCalledTimes(1) // service 自写自检即时广播
  })

  it('② 活跃+pid 活+身份过+属主死：信号 → 锁内写 orphaned（无 reason）→ killed', async () => {
    writeRegistry([makeEntry()])
    const deps = makeDeps({ isPidAlive: vi.fn((pid: number) => pid === TASK_PID) }) // owner 死
    const service = makeService(deps)

    const result = await service.killTask(SID, TASK_ID)

    expect(result).toEqual({ killed: true, reason: 'killed' })
    const entry = readRawEntries()[0]
    expect(entry.state).toBe('orphaned')
    expect(entry.endedAt).toBeTypeOf('number')
    expect(entry.durationMs).toBeTypeOf('number')
    expect(Object.hasOwn(entry, 'reason')).toBe(false) // orphaned 不写 reason（枚举外成因）
    expect(deps.killProcessTree).toHaveBeenCalledTimes(1)
  })

  it('③a 活跃+pid 死+属主活：不发信号，写 exited/natural/exitCode null 过渡终态 → already-exited', async () => {
    writeRegistry([makeEntry()])
    const deps = makeDeps({ isPidAlive: vi.fn((pid: number) => pid === OWNER_PID) }) // 任务 pid 死、owner 活
    const service = makeService(deps)

    const result = await service.killTask(SID, TASK_ID)

    expect(result).toEqual({ killed: false, reason: 'already-exited' })
    expect(deps.killProcessTree).not.toHaveBeenCalled()
    expect(deps.probeProcessStartTimeMs).not.toHaveBeenCalled() // 判活先于身份验证
    const entry = readRawEntries()[0]
    expect(entry.state).toBe('exited')
    expect(entry.reason).toBe('natural')
    expect(entry.exitCode).toBeNull()
    expect(entry.durationMs).toBeTypeOf('number')
  })

  it('③b 活跃+pid 死+属主死：不发信号，写 orphaned（对齐 reaper 分支③）', async () => {
    writeRegistry([makeEntry()])
    const deps = makeDeps({ isPidAlive: vi.fn(() => false) })
    const service = makeService(deps)

    const result = await service.killTask(SID, TASK_ID)

    expect(result).toEqual({ killed: false, reason: 'already-exited' })
    const entry = readRawEntries()[0]
    expect(entry.state).toBe('orphaned')
    expect(Object.hasOwn(entry, 'reason')).toBe(false)
  })

  it('③ 锁内重读 exit-collector 竞争已终态：不覆盖新鲜 exitCode（判活重查置于锁内重读之后）', async () => {
    writeRegistry([makeEntry()])
    // 锁外判活调用时同步模拟 exit-collector 抢先写权威终态，再返回 pid 已死
    const deps = makeDeps({
      isPidAlive: vi.fn((pid: number) => {
        if (pid === TASK_PID) {
          writeRegistry([makeEntry({ state: 'exited', reason: 'natural', exitCode: 5, endedAt: STARTED_AT + 99, durationMs: 99, tailSummary: 'fresh' })])
          return false
        }
        return true
      }),
    })
    const service = makeService(deps)

    const result = await service.killTask(SID, TASK_ID)

    expect(result).toEqual({ killed: false, reason: 'already-exited' })
    const entry = readRawEntries()[0]
    expect(entry.state).toBe('exited')
    expect(entry.exitCode).toBe(5) // runtime 过渡写未发生，exit-collector 权威值保留
    expect(entry.tailSummary).toBe('fresh')
  })

  it('③ 锁内判活重查死而复生：拒绝（identity-unverifiable）且条目未被改写', async () => {
    writeRegistry([makeEntry()])
    let taskPidProbe = 0
    const deps = makeDeps({
      isPidAlive: vi.fn((pid: number) => {
        if (pid !== TASK_PID) return true
        taskPidProbe++
        return taskPidProbe <= 1 ? false : true // 锁外判死、锁内重查复活
      }),
    })
    const service = makeService(deps)

    const result = await service.killTask(SID, TASK_ID)

    expect(result).toEqual({ killed: false, reason: 'identity-unverifiable' })
    expect(readRawEntries()[0].state).toBe('running') // 未写终态（宁不杀勿误杀）
  })

  it('④ 身份探测不可得：identity-unverifiable，无信号无写', async () => {
    writeRegistry([makeEntry()])
    const deps = makeDeps({ probeProcessStartTimeMs: vi.fn(async () => undefined) })
    const service = makeService(deps)

    const result = await service.killTask(SID, TASK_ID)

    expect(result).toEqual({ killed: false, reason: 'identity-unverifiable' })
    expect(deps.killProcessTree).not.toHaveBeenCalled()
    expect(readRawEntries()[0].state).toBe('running')
  })

  it('⑤a 分支① intent 预写失败：不发信号，registry-write-failed，条目停留 running', async () => {
    writeRegistry([makeEntry()])
    failTmpWrites()
    const deps = makeDeps()
    const service = makeService(deps)

    const result = await service.killTask(SID, TASK_ID)

    expect(result).toEqual({ killed: false, reason: 'registry-write-failed' })
    expect(deps.killProcessTree).not.toHaveBeenCalled() // 未发信号则不杀
    expect(readRawEntries()[0].state).toBe('running')
  })

  it('⑤b 分支② orphaned 终态写失败：信号已发，registry-write-failed，条目停留原状态（启动 reaper 兜底）', async () => {
    writeRegistry([makeEntry()])
    failTmpWrites()
    const deps = makeDeps({ isPidAlive: vi.fn((pid: number) => pid === TASK_PID) }) // owner 死
    const service = makeService(deps)

    const result = await service.killTask(SID, TASK_ID)

    expect(result).toEqual({ killed: false, reason: 'registry-write-failed' })
    expect(deps.killProcessTree).toHaveBeenCalledTimes(1) // 信号已发（②既有路径收尾）
    expect(readRawEntries()[0].state).toBe('running')
  })

  it('条目已终态 / taskId 不存在：already-exited 幂等，无信号', async () => {
    writeRegistry([makeEntry({ state: 'exited', reason: 'natural', exitCode: 0 })])
    const deps = makeDeps()
    const service = makeService(deps)
    expect(await service.killTask(SID, TASK_ID)).toEqual({ killed: false, reason: 'already-exited' })
    expect(await service.killTask(SID, 'bt-never-existed')).toEqual({ killed: false, reason: 'already-exited' })
    expect(deps.killProcessTree).not.toHaveBeenCalled()
    expect(deps.probeProcessStartTimeMs).not.toHaveBeenCalled()
  })
})

// ── D6⑤ 补遗族：锁获取失败 catch ×2 + ③收尾写失败 catch ×2 ────────
// 与 ⑤a/⑤b 合计覆盖 D6 全部四个写路径 catch 点（⑤a=①预写、⑤b=②终态、本组=锁×2+③×2）。

describe('D6⑤ 补遗：锁获取失败与 ③ 收尾写失败（registry-write-failed 中止语义）', () => {
  it('⑤c ①路径锁获取失败（ELOCKED 预算耗尽）：不发信号，条目停留 running', async () => {
    writeRegistry([makeEntry()])
    failFileLock()
    const deps = makeDeps() // pid/owner 均活 + 身份过 → 进入主路径取锁即抛
    const service = makeService(deps)

    const result = await service.killTask(SID, TASK_ID)

    expect(result).toEqual({ killed: false, reason: 'registry-write-failed' })
    expect(fileLockMock.withFileLockSync).toHaveBeenCalledTimes(1) // 抛点确在锁获取处
    expect(deps.killProcessTree).not.toHaveBeenCalled() // 未发信号则不杀
    expect(readRawEntries()[0].state).toBe('running')
  })

  it('⑤d ③路径锁获取失败（finalizeDeadEntry 外层 catch）：不发信号，条目停留 running', async () => {
    writeRegistry([makeEntry()])
    failFileLock()
    const deps = makeDeps({ isPidAlive: vi.fn(() => false) }) // 锁外判活即死 → 分支③收尾取锁即抛
    const service = makeService(deps)

    const result = await service.killTask(SID, TASK_ID)

    expect(result).toEqual({ killed: false, reason: 'registry-write-failed' })
    expect(deps.probeProcessStartTimeMs).not.toHaveBeenCalled() // 判活先于身份验证
    expect(deps.killProcessTree).not.toHaveBeenCalled()
    expect(readRawEntries()[0].state).toBe('running')
  })

  it('⑤e ③锁内重查死收尾写失败（pid 锁外活/锁内死 + 过渡终态写 EACCES）：不发信号，条目停留 running', async () => {
    writeRegistry([makeEntry()])
    failTmpWrites()
    let taskPidProbe = 0
    const deps = makeDeps({
      isPidAlive: vi.fn((pid: number) => {
        if (pid !== TASK_PID) return true // owner 活 → 锁内走过渡终态写
        taskPidProbe++
        return taskPidProbe <= 1 // 锁外初判活、锁内重查死 → 锁内③收尾
      }),
    })
    const service = makeService(deps)

    const result = await service.killTask(SID, TASK_ID)

    expect(result).toEqual({ killed: false, reason: 'registry-write-failed' })
    expect(deps.killProcessTree).not.toHaveBeenCalled()
    expect(readRawEntries()[0].state).toBe('running') // 写失败不覆盖原状态
  })

  it('⑤f finalizeDeadEntry 锁内终态写失败（③a pid 死属主活 + 过渡终态写 EACCES）：条目停留 running', async () => {
    writeRegistry([makeEntry()])
    failTmpWrites()
    const deps = makeDeps({ isPidAlive: vi.fn((pid: number) => pid === OWNER_PID) }) // 任务 pid 死、owner 活
    const service = makeService(deps)

    const result = await service.killTask(SID, TASK_ID)

    expect(result).toEqual({ killed: false, reason: 'registry-write-failed' })
    expect(deps.killProcessTree).not.toHaveBeenCalled()
    expect(readRawEntries()[0].state).toBe('running')
  })
})

// ── D6 身份验证两档 ───────────────────────────────────────────────

describe('D6: 身份验证两档', () => {
  it('档① pidStartTime 严格比对：匹配走 kill；不匹配 = pid 复用 → 不误杀（pid 上有活进程则拒绝，可重试）', async () => {
    writeRegistry([makeEntry({ pidStartTime: 1_700_000_000 })]) // epoch 秒
    const okDeps = makeDeps({ probeProcessStartTimeMs: vi.fn(async () => 1_700_000_000_400) }) // floor → 同秒
    const okService = makeService(okDeps)
    expect(await okService.killTask(SID, TASK_ID)).toEqual({ killed: true, reason: 'killed' })

    // 重置 running，探测到更晚 start time → mismatch = pid 复用：原任务进程已死，但 pid 上
    // 是无辜新进程（判活为真）→ 锁内判活重查拒绝（宁不杀勿误杀）→ 不发信号不写终态
    writeRegistry([makeEntry({ pidStartTime: 1_700_000_000 })])
    const mismatchDeps = makeDeps({ probeProcessStartTimeMs: vi.fn(async () => 1_700_000_500_000) })
    const mismatchService = makeService(mismatchDeps)
    expect(await mismatchService.killTask(SID, TASK_ID)).toEqual({ killed: false, reason: 'identity-unverifiable' })
    expect(mismatchDeps.killProcessTree).not.toHaveBeenCalled()
    expect(readRawEntries()[0].state).toBe('running')

    // 复用 pid 上的新进程也已死（判活为假）→ 原任务确已死 → ③ 收尾 already-exited
    writeRegistry([makeEntry({ pidStartTime: 1_700_000_000 })])
    const reusedDeadDeps = makeDeps({
      probeProcessStartTimeMs: vi.fn(async () => 1_700_000_500_000),
      isPidAlive: vi.fn(() => false),
    })
    expect(await makeService(reusedDeadDeps).killTask(SID, TASK_ID)).toEqual({ killed: false, reason: 'already-exited' })
    expect(reusedDeadDeps.killProcessTree).not.toHaveBeenCalled()
    expect(readRawEntries()[0].state).toBe('orphaned') // owner 也死 → 对齐 reaper 分支③
  })

  it('档② pidStartTime 缺省：startedAt 降级比对（探测 ≤ 登记时刻为真，晚于为复用且拒绝误杀）', async () => {
    writeRegistry([makeEntry()]) // 无 pidStartTime；probe 缺省返回 STARTED_AT → 恒过
    const okDeps = makeDeps({ probeProcessStartTimeMs: vi.fn(async () => STARTED_AT - 50) })
    expect(await makeService(okDeps).killTask(SID, TASK_ID)).toEqual({ killed: true, reason: 'killed' })

    writeRegistry([makeEntry()])
    const mismatchDeps = makeDeps({ probeProcessStartTimeMs: vi.fn(async () => STARTED_AT + 60_000) })
    const mismatchService = makeService(mismatchDeps)
    // mismatch + pid 上仍是活进程（缺省 mock pid/owner 均活）→ 锁内判活重查拒绝，不误杀
    expect(await mismatchService.killTask(SID, TASK_ID)).toEqual({ killed: false, reason: 'identity-unverifiable' })
    expect(mismatchDeps.killProcessTree).not.toHaveBeenCalled()
    expect(readRawEntries()[0].state).toBe('running')
  })
})

// ── D7 output tail ────────────────────────────────────────────────

describe('D7: getOutputTail', () => {
  it('按条目 outputFile 读尾部；条目/文件缺失 → undefined（lost 语义）', () => {
    const logPath = join(dataDir, 'bt.log')
    writeFileSync(logPath, 'hello tail', 'utf8')
    writeRegistry([makeEntry({ outputFile: logPath })])
    const service = makeService(makeDeps())
    expect(service.getOutputTail(SID, TASK_ID)).toEqual({ text: 'hello tail', truncated: false })
    expect(service.getOutputTail(SID, 'bt-missing')).toBeUndefined()
    expect(service.getOutputTail(SID, TASK_ID)).toBeDefined()
    rmSync(logPath)
    expect(service.getOutputTail(SID, TASK_ID)).toBeUndefined()
  })
})

})

// ======================================================================
// background-task-reaper（源：test/background-task-reaper.test.ts）
// ======================================================================
describe('background-task-reaper', () => {

/** 本次测试创建的 tmp 目录（afterEach 统一清理）。 */
const tmpAgentDirs: string[] = []
/** 触发面 A 集成用例在真实 pi agentDir 下创建的 session 目录（用后即清，防污染）。 */
const realAgentDirSessionDirs: string[] = []

function makeAgentDir(): string {
  // 两层布局对齐生产形态（agentDir = <dataDir>/agent）：reaper 以 dirname(agentDir)
  // 为 dataDir 推导 ext-sessions 存储树——单层时 dataDir 会落到 tmpdir 公共层，
  // ext-sessions 泄漏到公共目录造成跨用例污染
  const dataDir = mkdtempSync(join(tmpdir(), 'bg-task-reaper-'))
  tmpAgentDirs.push(dataDir)
  const agentDir = join(dataDir, 'agent')
  mkdirSync(agentDir, { recursive: true })
  return agentDir
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  for (const dir of tmpAgentDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  for (const dir of realAgentDirSessionDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

// ── fixture helper ─────────────────────────────────────────────

/** 全依赖注入的 pid 探测/处置替身：零真实进程，行为由 alivePids/startTimes 集合驱动。 */
interface DepsFixture { // oe-exempt:20261224:test:测试内 fixture 形态类型（单实现为当前测试形态，非生产扩展点）
  alivePids: Set<number>
  startTimes: Map<number, number>
  killCalls: number[]
  startSecReads: number[]
  deps: BackgroundTaskReapDeps
}

function makeDeps(): DepsFixture {
  const alivePids = new Set<number>()
  const startTimes = new Map<number, number>()
  const killCalls: number[] = []
  const startSecReads: number[] = []
  return {
    alivePids,
    startTimes,
    killCalls,
    startSecReads,
    deps: {
      isPidAlive: (pid) => alivePids.has(pid),
      killProcessTree: (pid) => { killCalls.push(pid) },
      getProcessStartTimeSec: (pid) => { startSecReads.push(pid); return startTimes.get(pid) },
    },
  }
}

/** 契约形状的活跃条目（缺省 running / 死属主可任意编排）。 */
function makeEntry(overrides: Partial<BackgroundTaskRegistryEntry> = {}): BackgroundTaskRegistryEntry {
  return {
    taskId: 'bt-1',
    pid: 1111,
    command: 'sleep 300',
    outputFile: '/tmp/bt-out.log',
    startedAt: 1_700_000_000_000,
    state: 'running',
    ownerPiPid: 2222,
    sessionId: 's1',
    ...overrides,
  }
}

function registryPathOf(agentDir: string, sessionId: string): string {
  // 与生产同源（session-store-layout-inversion 域 5 换根后 registry 落 ext-sessions 树）
  return getSessionRegistryPath(agentDir, sessionId)
}

function writeRegistryFile(agentDir: string, sessionId: string, entries: unknown[], version = 1): string {
  const p = registryPathOf(agentDir, sessionId)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, `${JSON.stringify({ version, entries }, null, 2)}\n`)
  return p
}

function readRegistryEntries(agentDir: string, sessionId: string): BackgroundTaskRegistryEntry[] | undefined {
  const p = registryPathOf(agentDir, sessionId)
  if (!existsSync(p)) return undefined
  return (JSON.parse(readFileSync(p, 'utf8')) as { entries: BackgroundTaskRegistryEntry[] }).entries
}

function findEntry(agentDir: string, sessionId: string, taskId: string): BackgroundTaskRegistryEntry | undefined {
  return readRegistryEntries(agentDir, sessionId)?.find((e) => e.taskId === taskId)
}

function zeroResult(): BackgroundTaskReapResult {
  return { scannedDirs: 0, ownerAliveSkipped: 0, killedOrphans: 0, finalizedOrphans: 0, conservativelySkipped: 0 }
}

// ── 三分支判定 ─────────────────────────────────────────────

describe('三分支判定（移植 reaper.ts §3.5）', () => {
  it('①属主活跳过：running 与 killing 条目均跳过，registry 原样、不 kill', async () => {
    const agentDir = makeAgentDir()
    const { alivePids, killCalls, deps } = makeDeps()
    alivePids.add(2222)
    writeRegistryFile(agentDir, 's1', [makeEntry(), makeEntry({ taskId: 'bt-2', state: 'killing', pid: 1112 })])

    const result = await reapSessionBackgroundTasks(agentDir, 's1', deps)

    expect(result).toEqual({ ...zeroResult(), scannedDirs: 1, ownerAliveSkipped: 2 })
    expect(killCalls).toEqual([])
    expect(findEntry(agentDir, 's1', 'bt-1')?.state).toBe('running')
    expect(findEntry(agentDir, 's1', 'bt-2')?.state).toBe('killing')
  })

  it('③属主死 + 任务 pid 死 → 不补杀，仅转 orphaned 终态', async () => {
    const agentDir = makeAgentDir()
    const { killCalls, deps } = makeDeps()
    writeRegistryFile(agentDir, 's1', [makeEntry()])

    const result = await reapSessionBackgroundTasks(agentDir, 's1', deps)

    expect(result).toEqual({ ...zeroResult(), scannedDirs: 1, finalizedOrphans: 1 })
    expect(killCalls).toEqual([])
    const entry = findEntry(agentDir, 's1', 'bt-1')
    expect(entry?.state).toBe('orphaned')
    expect(entry?.endedAt).toBeTypeOf('number')
    expect(entry?.durationMs).toBe(entry!.endedAt! - 1_700_000_000_000)
    // orphaned 不写 reason（成因不在 exited reason 枚举内）
    expect(entry?.reason).toBeUndefined()
    // 其余字段原样保留
    expect(entry?.pid).toBe(1111)
    expect(entry?.command).toBe('sleep 300')
  })

  it('②属主死 + 任务 pid 活 + start time 匹配 → kill 进程树 + 写 orphaned', async () => {
    const agentDir = makeAgentDir()
    const { alivePids, startTimes, killCalls, deps } = makeDeps()
    alivePids.add(1111)
    startTimes.set(1111, 123_456)
    writeRegistryFile(agentDir, 's1', [makeEntry({ pidStartTime: 123_456 })])

    const result = await reapSessionBackgroundTasks(agentDir, 's1', deps)

    expect(result).toEqual({ ...zeroResult(), scannedDirs: 1, killedOrphans: 1 })
    expect(killCalls).toEqual([1111])
    expect(findEntry(agentDir, 's1', 'bt-1')?.state).toBe('orphaned')
  })

  it('终态条目（exited/orphaned）跳过——二次扫描幂等 no-op', async () => {
    const agentDir = makeAgentDir()
    const { killCalls, deps } = makeDeps()
    writeRegistryFile(agentDir, 's1', [
      makeEntry({ taskId: 'bt-done', state: 'exited', reason: 'natural', endedAt: 1, durationMs: 1 }),
      makeEntry({ taskId: 'bt-orph', state: 'orphaned', endedAt: 2, durationMs: 2 }),
    ])

    const result = await reapSessionBackgroundTasks(agentDir, 's1', deps)

    expect(result).toEqual({ ...zeroResult(), scannedDirs: 1 })
    expect(killCalls).toEqual([])
    expect(readRegistryEntries(agentDir, 's1')).toHaveLength(2)
  })
})

// ── pid 复用防御 ─────────────────────────────────────────────

describe('pid 复用防御（§3.6 宁不杀勿误杀）', () => {
  it('start time 与登记值不匹配（pid 被复用）→ 不 kill、不转终态，条目停留 running', async () => {
    const agentDir = makeAgentDir()
    const { alivePids, startTimes, killCalls, deps } = makeDeps()
    alivePids.add(1111)
    startTimes.set(1111, 999_999) // 复用后的新进程 start time
    writeRegistryFile(agentDir, 's1', [makeEntry({ pidStartTime: 123_456 })])

    const result = await reapSessionBackgroundTasks(agentDir, 's1', deps)

    expect(result).toEqual({ ...zeroResult(), scannedDirs: 1, conservativelySkipped: 1 })
    expect(killCalls).toEqual([])
    expect(findEntry(agentDir, 's1', 'bt-1')?.state).toBe('running')
  })

  it('取不到 start time（ps 不可用/失败）→ 保守跳过整个处置', async () => {
    const agentDir = makeAgentDir()
    const { alivePids, killCalls, deps } = makeDeps()
    alivePids.add(1111) // 任务 pid 活
    writeRegistryFile(agentDir, 's1', [makeEntry({ pidStartTime: 123_456 })])

    const result = await reapSessionBackgroundTasks(agentDir, 's1', deps)

    expect(result).toEqual({ ...zeroResult(), scannedDirs: 1, conservativelySkipped: 1 })
    expect(killCalls).toEqual([])
    expect(findEntry(agentDir, 's1', 'bt-1')?.state).toBe('running')
  })

  it('旧条目缺 pidStartTime → startedAt 秒级降级判据：actual ≤ floor(startedAt/1000) 可 kill', async () => {
    const agentDir = makeAgentDir()
    const { alivePids, startTimes, killCalls, deps } = makeDeps()
    alivePids.add(1111)
    startTimes.set(1111, 1_700_000_000) // = floor(1_700_000_000_000/1000)，登记秒内启动的原进程
    writeRegistryFile(agentDir, 's1', [makeEntry()]) // 无 pidStartTime

    const result = await reapSessionBackgroundTasks(agentDir, 's1', deps)

    expect(result.killedOrphans).toBe(1)
    expect(killCalls).toEqual([1111])
  })

  it('旧条目缺 pidStartTime → 降级判据不满足（晚于登记秒）同样保守跳过', async () => {
    const agentDir = makeAgentDir()
    const { alivePids, startTimes, killCalls, deps } = makeDeps()
    alivePids.add(1111)
    startTimes.set(1111, 1_700_000_005)
    writeRegistryFile(agentDir, 's1', [makeEntry()])

    const result = await reapSessionBackgroundTasks(agentDir, 's1', deps)

    expect(result).toEqual({ ...zeroResult(), scannedDirs: 1, conservativelySkipped: 1 })
    expect(killCalls).toEqual([])
  })
})

// ── registry 损坏防御 ─────────────────────────────────────────────

describe('registry 损坏防御（.corrupt 隔离 + 空表重建）', () => {
  it('解析失败 → 重命名 .corrupt 保留现场 + 按空表继续，不抛', async () => {
    const agentDir = makeAgentDir()
    const { deps } = makeDeps()
    const p = writeRegistryFile(agentDir, 's1', [])
    writeFileSync(p, '{not valid json')

    const result = await reapSessionBackgroundTasks(agentDir, 's1', deps)

    expect(result).toEqual({ ...zeroResult(), scannedDirs: 1 })
    expect(existsSync(p)).toBe(false)
    const corrupt = `${p}.corrupt`
    expect(existsSync(corrupt)).toBe(true)
    expect(readFileSync(corrupt, 'utf8')).toBe('{not valid json')
  })

  it('version 不匹配 → 同走 corrupt 隔离路径', async () => {
    const agentDir = makeAgentDir()
    const { deps } = makeDeps()
    writeRegistryFile(agentDir, 's1', [makeEntry()], 99)

    const result = await reapSessionBackgroundTasks(agentDir, 's1', deps)

    expect(result).toEqual({ ...zeroResult(), scannedDirs: 1 })
    expect(existsSync(`${registryPathOf(agentDir, 's1')}.corrupt`)).toBe(true)
  })

  it('单条脏数据丢弃、不报废全表：合法条目照常处置', async () => {
    const agentDir = makeAgentDir()
    const { deps } = makeDeps()
    writeRegistryFile(agentDir, 's1', [
      { taskId: 42, pid: 'x', state: 'running' }, // 8 必填字段类型非法 → 整条丢弃
      makeEntry({ taskId: 'bt-ok' }), // 属主死 + 任务死 → ③ 收尾
    ])

    const result = await reapSessionBackgroundTasks(agentDir, 's1', deps)

    expect(result).toEqual({ ...zeroResult(), scannedDirs: 1, finalizedOrphans: 1 })
    expect(findEntry(agentDir, 's1', 'bt-ok')?.state).toBe('orphaned')
  })
})

// ── 错误容忍 ─────────────────────────────────────────────

describe('错误容忍', () => {
  it('单条目处置异常（kill 抛错）→ warn 后跳过该条，不中断其余条目（幂等，下个事件重试）', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const agentDir = makeAgentDir()
      const fixture = makeDeps()
      fixture.alivePids.add(1111)
      fixture.alivePids.add(1112) // 两条活任务
      fixture.startTimes.set(1111, 123_456)
      fixture.startTimes.set(1112, 123_456)
      const killCalls = fixture.killCalls
      const deps: BackgroundTaskReapDeps = {
        ...fixture.deps,
        killProcessTree: (pid) => {
          if (pid === 1111) throw new Error('kill boom')
          killCalls.push(pid)
        },
      }
      writeRegistryFile(agentDir, 's1', [
        makeEntry({ pidStartTime: 123_456 }),
        makeEntry({ taskId: 'bt-2', pid: 1112, pidStartTime: 123_456 }),
      ])

      const result = await reapSessionBackgroundTasks(agentDir, 's1', deps)

      expect(result).toEqual({ ...zeroResult(), scannedDirs: 1, killedOrphans: 1, conservativelySkipped: 1 })
      expect(killCalls).toEqual([1112])
      expect(findEntry(agentDir, 's1', 'bt-1')?.state).toBe('running') // 异常条目停留原状，交下个事件
      expect(findEntry(agentDir, 's1', 'bt-2')?.state).toBe('orphaned')
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('taskId=bt-1'), 'kill boom')
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('触发面 A：session 目录不存在（从未跑过后台任务）→ 静默 no-op 不抛', async () => {
    const agentDir = makeAgentDir()
    const { deps } = makeDeps()
    const result = await reapSessionBackgroundTasks(agentDir, 'never-existed', deps)
    expect(result).toEqual(zeroResult())
  })
})

// ── 触发面 A 入口语义（fire-and-forget 安全性） ─────────────────────────────────────────────

describe('触发面 A 入口：setImmediate 延后同步核心', () => {
  it('调用后当前拍不执行（void 返回不 await 安全），延后一拍才处置', async () => {
    const agentDir = makeAgentDir()
    const { alivePids, startTimes, startSecReads, deps } = makeDeps()
    alivePids.add(1111)
    startTimes.set(1111, 123_456)
    writeRegistryFile(agentDir, 's1', [makeEntry({ pidStartTime: 123_456 })])

    const pending = reapSessionBackgroundTasks(agentDir, 's1', deps)
    // 同步核心未跑：未读 start time、registry 未变（销毁链所在拍不被 spawnSync 占用）
    expect(startSecReads).toEqual([])
    expect(findEntry(agentDir, 's1', 'bt-1')?.state).toBe('running')

    const result = await pending
    expect(result.killedOrphans).toBe(1)
    expect(startSecReads).toEqual([1111])
    expect(findEntry(agentDir, 's1', 'bt-1')?.state).toBe('orphaned')
  })
})

// ── 触发面 B 全量扫描 ─────────────────────────────────────────────

describe('触发面 B：reapAllSessionsBackgroundTasks 全量扫描', () => {
  it('扫全部 session 目录并聚合结果；无 registry 的目录计入 scannedDirs', async () => {
    const agentDir = makeAgentDir()
    const { alivePids, startTimes, killCalls, deps } = makeDeps()
    alivePids.add(1111)
    startTimes.set(1111, 123_456)
    writeRegistryFile(agentDir, 's1', [makeEntry({ pidStartTime: 123_456 })]) // ② kill
    writeRegistryFile(agentDir, 's2', [makeEntry({ taskId: 'bt-alive-owner', ownerPiPid: 3333 })]) // ① 跳过
    mkdirSync(join(getSessionStoreDir(dirname(agentDir)), 's3'), { recursive: true }) // 空 session 目录（无 registry）
    alivePids.add(3333)

    const result = await reapAllSessionsBackgroundTasks(agentDir, deps)

    expect(result).toEqual({ ...zeroResult(), scannedDirs: 3, killedOrphans: 1, ownerAliveSkipped: 1 })
    expect(killCalls).toEqual([1111])
  })

  it('session 存储树不存在（从未有过后台任务）→ 全零结果不抛', async () => {
    const agentDir = makeAgentDir()
    const { deps } = makeDeps()
    const result = await reapAllSessionsBackgroundTasks(agentDir, deps)
    expect(result).toEqual(zeroResult())
  })
})

// ── 终态 LRU 裁剪（写侧 writeRegistryEntry RMW 语义对齐） ─────────────────────────────────────────────

describe('终态 LRU 裁剪（MAX_TERMINAL_REGISTRY_ENTRIES）', () => {
  it('收尾写入使终态超上限 → 按 endedAt 淘汰最老终态，总条目回到 50', async () => {
    const agentDir = makeAgentDir()
    const { deps } = makeDeps()
    const terminal = Array.from({ length: 50 }, (_, i) =>
      makeEntry({ taskId: `bt-old-${i}`, state: 'exited', reason: 'natural', endedAt: 1_000 + i, durationMs: 1 }),
    )
    writeRegistryFile(agentDir, 's1', [...terminal, makeEntry({ taskId: 'bt-active' })])

    const result = await reapSessionBackgroundTasks(agentDir, 's1', deps)

    expect(result.finalizedOrphans).toBe(1)
    const entries = readRegistryEntries(agentDir, 's1')
    expect(entries).toHaveLength(50)
    expect(findEntry(agentDir, 's1', 'bt-old-0')).toBeUndefined() // 最老终态被淘汰
    expect(findEntry(agentDir, 's1', 'bt-old-1')).toBeDefined()
    expect(findEntry(agentDir, 's1', 'bt-active')?.state).toBe('orphaned')
  })
})

// ── 触发面 A 挂接：session-service removeSessionEntry 汇聚点 ─────────────────────────────────────────────

/** 最小依赖构造 SessionService：仅 removeSessionEntry 路径（构造器只存引用 + 注册 onSessionExit）。 */
function makeSessionService(): SessionService {
  type Ctor = typeof SessionService
  return new SessionService(
    { onSessionExit: vi.fn() } as unknown as ConstructorParameters<Ctor>[0],
    {} as unknown as ConstructorParameters<Ctor>[1],
    (() => ({})) as unknown as ConstructorParameters<Ctor>[2],
    '/tmp',
    {} as unknown as ConstructorParameters<Ctor>[4],
    {} as unknown as ConstructorParameters<Ctor>[5],
    {} as unknown as ConstructorParameters<Ctor>[6],
    {} as unknown as ConstructorParameters<Ctor>[7],
    {} as unknown as ConstructorParameters<Ctor>[8],
  )
}

describe('触发面 A 挂接（session-service.removeSessionDestroyed 汇聚点）', () => {
  it('removeSessionEntry 触发收殓：参数 (getPiAgentDir(), sessionId)，且不 await 销毁链（延后拍完成处置）', async () => {
    const service = makeSessionService()
    // 真实 registry + 注入 pid 探测替身（与全文件 Mock 边界一致，零真实进程）：挂接方
    // 调用不带 deps（生产默认真实探测），经 vi.fn 包装层注入——alivePids 空 = owner/task
    // 均判死 → 走③终态收尾；reaper 判定与 registry RMW 仍为真实执行
    const actual = await vi.importActual<typeof import('../../session/background-task-reaper.js')>('../../session/background-task-reaper.js')
    const { deps } = makeDeps()
    vi.mocked(reapSessionBackgroundTasks).mockImplementation(
      async (agentDir: string, sessionId: string) => actual.reapSessionBackgroundTasks(agentDir, sessionId, deps),
    )
    const sid = `trigger-a-${process.pid}`
    // 布局与生产 registry 同源（ext-sessions 树内 background-tasks 域）
    const sessionDir = dirname(getSessionRegistryPath(getPiAgentDir(), sid))
    realAgentDirSessionDirs.push(sessionDir)
    mkdirSync(sessionDir, { recursive: true })
    writeFileSync(
      join(sessionDir, 'registry.json'),
      `${JSON.stringify({ version: 1, entries: [makeEntry({ taskId: `bt-${sid}`, sessionId: sid })] }, null, 2)}\n`,
    )

    try {
      service.removeSessionEntry(sid) // 同步返回（void）

      // 挂接参数：agentDir 为 pi agent 目录（registry 目录布局契约的 agentDir 同源）
      expect(reapSessionBackgroundTasks).toHaveBeenCalledWith(getPiAgentDir(), sid)
      // fire-and-forget：销毁链同步返回时收殓尚未执行（延后拍）
      expect(findEntry(getPiAgentDir(), sid, `bt-${sid}`)?.state).toBe('running')

      await new Promise((resolve) => setImmediate(resolve))
      expect(findEntry(getPiAgentDir(), sid, `bt-${sid}`)?.state).toBe('orphaned')
    } finally {
      // 恢复透传实现（后续用例不被本用例的 deps 注入影响）
      vi.mocked(reapSessionBackgroundTasks).mockImplementation(actual.reapSessionBackgroundTasks)
    }
  })

  it('收殓 reject 不外抛：removeSessionEntry 不 throw，catch 落 warn', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      vi.mocked(reapSessionBackgroundTasks).mockRejectedValueOnce(new Error('reap boom'))
      const service = makeSessionService()
      expect(() => service.removeSessionEntry('sid-reject')).not.toThrow()
      // flush 微任务：.catch 分支执行
      await new Promise((resolve) => setImmediate(resolve))
      expect(warnSpy).toHaveBeenCalledWith('[session-service] background task reap failed (sessionId=sid-reject):', expect.any(Error))
    } finally {
      warnSpy.mockRestore()
    }
  })
})

// ── 触发面 B 挂接：startup-background-init 硬序 ─────────────────────────────────────────────

function makeStartupDeps(): StartupBackgroundDeps {
  return {
    configStore: {} as StartupBackgroundDeps['configStore'],
    authStorage: {} as StartupBackgroundDeps['authStorage'],
    credentialWriter: { saveCredential: vi.fn() },
    extensionService: {
      migrateBuiltinExtensions: vi.fn(async () => undefined),
      checkAndAutoUpgrade: vi.fn(async () => []),
      getExtensionPaths: vi.fn(async () => []),
    } as unknown as StartupBackgroundDeps['extensionService'],
    pm: { getPiVersion: vi.fn(async () => '9.9.9') } as unknown as StartupBackgroundDeps['pm'],
    appInfo: { appVersion: '1.2.3', piVersion: 'unknown' },
    broadcastAppInfo: vi.fn(),
    skillRegistry: { initGlobal: vi.fn(async () => undefined), getGlobalSkills: vi.fn(() => []) } as unknown as StartupBackgroundDeps['skillRegistry'],
    pluginService: { initialize: vi.fn(async () => undefined) } as unknown as StartupBackgroundDeps['pluginService'],
    // u17：spawn 清单读取 port（reap 全 mock 场景下值不被消费，形态保真）
    readSpawnMarkers: () => [],
  }
}

describe('触发面 B 挂接（startup-background-init 硬序）', () => {
  it('孤儿 pi 收殓失败（reject 兜底后）仍执行 B 扫描——硬序只约束先后，不传递成败', async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(reapOrphanPiProcesses).mockRejectedValueOnce(new Error('pi reap boom'))
      vi.mocked(reapAllSessionsBackgroundTasks).mockResolvedValueOnce(zeroResult())

      await runStartupBackgroundInit(makeStartupDeps())
      await vi.advanceTimersByTimeAsync(5_000)

      expect(reapAllSessionsBackgroundTasks).toHaveBeenCalledTimes(1)
      expect(reapAllSessionsBackgroundTasks).toHaveBeenCalledWith(getPiAgentDir())
    } finally {
      vi.useRealTimers()
    }
  })


})

})
