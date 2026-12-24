/** @real-impl src/infra/crash-log.ts, src/services/plugin-service/plugin-host-process.ts, src/services/plugin-service/plugin-rpc-server.ts */
/**
 * plugin part 15（gated 真实进程层，P5 落盘合并目标）。
 * 来源（同目录合并，相对路径不变）：
 *   - src/services/plugin-service/__tests__/plugin-host-process-crash-log.test.ts
 *   - src/services/plugin-service/__tests__/plugin-host-process-sandbox-env.test.ts
 *
 * 两源各自顶层 hook 收进以源文件基名命名的 describe 作用域（不跨来源外溢）；
 * 同名顶层标识符（forkSlot / FakeForkChild / createdDirs）加 _m2 后缀消歧；
 * 两源同路径的 vi.mock('node:child_process') 合并为单一实现（捕获 options + 返回假子进程）。
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname as pathDirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { closeCrashLog, initCrashLog } from '../../../infra/crash-log.js'
import { PluginHostProcess } from '../plugin-host-process.js'
import { PluginRpcServer } from '../plugin-rpc-server.js'

// ── fork 桩：假子进程 + exit 事件注入 / fork options 捕获 seam（零真进程）────
const forkSlot = vi.hoisted(() => ({
  child: null as unknown,
  options: null as { env?: NodeJS.ProcessEnv } | null,
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    fork: (_file: string, _args: readonly string[], options?: { env?: NodeJS.ProcessEnv }): ChildProcess => {
      forkSlot.options = options ?? null
      if (forkSlot.child) return forkSlot.child as ChildProcess
      throw new Error('fork stub: 未装入假子进程（用例须先 installFakeChild）')
    },
  }
})

// ======================================================================
// ← plugin-host-process-crash-log.test.ts
// ======================================================================

/** 假 fork 子进程：只实现 PluginHostProcess 消费的成员面；exit 事件由测试显式注入。 */
class FakeForkChild extends EventEmitter {
  readonly pid = 4321
  exitCode: number | null = null
  signalCode: string | null = null
  readonly stdout = new EventEmitter()
  readonly stderr = new EventEmitter()
  readonly sent: unknown[] = []

  /** 模拟 SIGKILL 生效（terminateProcess / shutdown 的 killChildGracefully 路径）。 */
  kill(): void {
    this.emitExit(null, 'SIGKILL')
  }

  send(message: unknown): boolean {
    this.sent.push(message)
    return true
  }

  /** 注入 exit 事件（真实场景由 OS 进程退出触发；宿主分流逻辑同步执行）。 */
  emitExit(code: number | null, signal: string | null): void {
    this.exitCode = code
    this.signalCode = signal
    this.emit('exit', code, signal)
  }
}

/** 装入假子进程并返回（后续该 host 的 fork 调用拿到此实例）。 */
function installFakeChild(): FakeForkChild {
  const child = new FakeForkChild()
  forkSlot.child = child as unknown
  return child
}

let dataDir: string
const createdDirs: string[] = []

/** 读崩溃日志活跃档全部行（不存在 = 零事件）。 */
function readCrashLogRecords(): Array<Record<string, unknown>> {
  const p = join(dataDir, 'logs', 'crashes', 'runtime.jsonl')
  if (!existsSync(p)) return []
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter(l => l !== '')
    .map(l => JSON.parse(l) as Record<string, unknown>)
}

describe('plugin-host-process-crash-log', () => {
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'plugin-crash-log-'))
    createdDirs.push(dataDir)
  })

  afterEach(() => {
    forkSlot.child = null
  })

  afterAll(() => {
    // maxRetries+retryDelay（教训 d9ad39cb8）：teardown 递归删除 ENOTEMPTY 瞬态重试
    // （pre-commit flake 卫生检查硬要求）
    for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  describe('plugin-host-process → 崩溃崩溃日志 plugin-worker crash 事件（D1 矩阵 plugin-worker crash 行）', () => {
    it('③ 异常退出（exit code 3）：一条 crash 事件，含 exitCode/processId/pid/pluginIds', async () => {
      initCrashLog(dataDir)
      // fork 已桩化，bootstrap 文件不会被执行；占位路径仅用于短路 resolveAndValidateFile 链
      const host = new PluginHostProcess(new PluginRpcServer(), {
        bootstrapPathOverride: join(dataDir, 'bootstrap-not-executed.cjs'),
      })
      const child = installFakeChild()
      const crashSpy = vi.fn()
      host.setCrashCallback(crashSpy)

      const processId = await host.assignProcess('p-crashy', 'trusted')
      // 注入 exit(code 3)：crash 分流（幂等检查 + 崩溃日志 append + onCrash）同步执行完
      child.emitExit(3, null)
      expect(crashSpy).toHaveBeenCalledTimes(1)
      await closeCrashLog()

      expect(processId).toBe('trusted-1')
      const records = readCrashLogRecords()
      expect(records).toHaveLength(1)
      const rec = records[0]!
      expect(rec.layer).toBe('plugin-worker')
      expect(rec.event).toBe('crash')
      // 退出码（schema 既有字段）——评估器可直接计数消费
      expect(rec.exitCode).toBe(3)
      // 扩展字段：宿主身份 + 插件受影响面
      expect(rec.processId).toBe('trusted-1')
      expect(typeof rec.pid).toBe('number')
      expect(rec.pluginIds).toEqual(['p-crashy'])
      // exit 路径非信号致死
      expect(rec.signal).toBeNull()
      expect(String(rec.detailDigest)).toContain('code 3')

      await host.shutdown()
    })

    it('④ 防误记：exit code 0 正常退出（clean exit 分流）→ 零崩溃日志事件', async () => {
      initCrashLog(dataDir)
      const host = new PluginHostProcess(new PluginRpcServer(), {
        bootstrapPathOverride: join(dataDir, 'bootstrap-not-executed.cjs'),
      })
      const child = installFakeChild()
      const crashSpy = vi.fn()
      host.setCrashCallback(crashSpy)

      await host.assignProcess('p-clean', 'trusted')
      // 注入 exit(0)：clean exit 清理（handle 删除）同步执行完
      child.emitExit(0, null)
      expect(host.getProcessHandleById('trusted-1')).toBeUndefined()
      await closeCrashLog()

      expect(crashSpy).not.toHaveBeenCalled()
      expect(readCrashLogRecords()).toEqual([])

      await host.shutdown()
    })

    it('④ 防误记：计划内 terminateProcess（pre-mark terminated 幂等检查）→ 零崩溃日志事件', async () => {
      initCrashLog(dataDir)
      // 常驻子进程形态：不主动退出，等待 terminate 链的 SIGKILL（假子进程 kill → exit 事件）
      const host = new PluginHostProcess(new PluginRpcServer(), {
        bootstrapPathOverride: join(dataDir, 'bootstrap-not-executed.cjs'),
      })
      installFakeChild()
      const crashSpy = vi.fn()
      host.setCrashCallback(crashSpy)

      const processId = await host.assignProcess('p-terminated', 'trusted')
      await host.terminateProcess(processId)
      await closeCrashLog()

      expect(crashSpy).not.toHaveBeenCalled()
      expect(readCrashLogRecords()).toEqual([])

      await host.shutdown()
    })
  })
})

// ======================================================================
// ← plugin-host-process-sandbox-env.test.ts
// ======================================================================

const __dirname = pathDirname(fileURLToPath(import.meta.url))
const LOADER_PATH = join(__dirname, '../plugin-esm-loader.cjs')

/** 假 fork 子进程：只实现 PluginHostProcess 消费的成员面（常驻形态，afterEach 回收）。 */
class FakeForkChild_m2 extends EventEmitter {
  readonly pid = 4321
  exitCode: number | null = null
  signalCode: string | null = null
  readonly stdout = new EventEmitter()
  readonly stderr = new EventEmitter()
  kill(): void {
    this.emit('exit', null, 'SIGKILL')
  }
  send(_message: unknown): boolean {
    return true
  }
}

let activeHost: PluginHostProcess | null = null
const createdDirs_m2: string[] = []

describe('plugin-host-process-sandbox-env', () => {
  afterEach(async () => {
    forkSlot.child = null
    forkSlot.options = null
    if (activeHost) {
      await activeHost.shutdown()
      activeHost = null
    }
    for (const dir of createdDirs_m2) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    createdDirs_m2.length = 0
  })

  describe('plugin-host fork env → TAIJI_PLUGIN_SANDBOX_DIR = 插件包根（ISSUES-2 ⑤ 宿主侧锁）', () => {
    it('子目录入口（src/index.mjs，真实发布形态）：sandbox 根注入包根而非入口 dirname', async () => {
      // 真实插件布局：包根 package.json + 子目录入口；node_modules 依赖在包根下
      const pkgRoot = mkdtempSync(join(tmpdir(), 'plugin-sbx-env-'))
      createdDirs_m2.push(pkgRoot)
      writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ name: 'p-sub-entry', version: '1.0.0' }))
      mkdirSync(join(pkgRoot, 'src'), { recursive: true })
      writeFileSync(join(pkgRoot, 'src', 'index.mjs'), 'export const loaded = true\n')
      // bootstrap 占位：fork 已桩化不执行，resolveAndValidateFile 链短路
      const bootstrapStub = join(pkgRoot, 'bootstrap-not-executed.cjs')
      writeFileSync(bootstrapStub, '')

      const child = new FakeForkChild_m2()
      forkSlot.child = child as unknown
      activeHost = new PluginHostProcess(new PluginRpcServer(), {
        bootstrapPathOverride: bootstrapStub,
        execArgv: ['--import', LOADER_PATH],
      })

      await activeHost.assignProcess('p-sub-entry', 'sandbox', join(pkgRoot, 'src', 'index.mjs'))

      const env = forkSlot.options?.env
      expect(env, 'fork 桩应捕获 options.env').toBeDefined()
      // 注入值 = 包根（含 package.json 的祖先）——插件 node_modules 依赖的裸导出判界依据
      expect(env!.TAIJI_PLUGIN_SANDBOX_DIR).toBe(pkgRoot)
      // 显式排除回退形态：dirname(入口) = <包根>/src（⑤ 修复曾被合并静默回退为此形态，
      // wool 家族 src/ 入口安装即激活失败——2026-11-10 qoder 安装事故）
      expect(env!.TAIJI_PLUGIN_SANDBOX_DIR, 'sandbox 根退化为入口 dirname（ISSUES-2 ⑤ 修复丢失？）').not.toBe(pathDirname(join(pkgRoot, 'src', 'index.mjs')))
    })
  })
})
