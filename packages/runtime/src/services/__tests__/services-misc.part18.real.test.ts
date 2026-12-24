/** @real-impl src/interfaces.ts, src/services/extension-service.ts, src/services/plugin-service/plugin-activator.ts, src/services/plugin-service/plugin-bootstrap.ts, src/services/plugin-service/plugin-catalog.ts, src/services/plugin-service/plugin-host-process.ts, src/services/plugin-service/plugin-host.ts, src/services/plugin-service/plugin-permission.ts, src/services/plugin-service/plugin-registry.ts, src/services/plugin-service/plugin-rpc-server.ts, src/services/plugin-service/plugin-service.ts, src/services/plugin-service/plugin-types.ts, src/services/ports/extension-settings.ts, src/services/ports/installer.ts */
/**
 * services-misc 合并目标 part 18（gated 真实文件系统层，源：test/extension-upgrade-budget.test.ts、
 * test/lifecycle-races.test.ts、test/plugin-catalog.test.ts、
 * test/plugin-permission-approval-wake.test.ts）。
 *
 * 机械合并产物（P5 落盘，bucket B41 part 18）；源文件保持原位不删（清理由收尾任务统一做）。
 * 相对路径已按目标目录深度重算（test/ → src/services/__tests__/）；lifecycle-races 的
 * 顶层 makeDescriptor 重命名为 makeDescriptor_lifecycle（与 plugin-permission 源同名 helper 区分）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import type { PluginCatalogEntry } from '@taiji/shared'
import { ExtensionService } from '../extension-service.js'
import type { IInstaller, IExtensionResolver, DiscoveredExtension } from '../ports/installer.js'
import type { IExtensionSettings } from '../ports/extension-settings.js'
import {
  CATALOG_INVALID,
  PLUGIN_CATALOG_DOMAIN,
  PluginCatalogService,
  VERSION_PAIR_MISMATCH,
  installedVersionsFromDescriptors,
  isPluginCatalogConfig,
  listAvailablePlugins,
  validatePluginCatalogConfig,
  type CatalogInstalledEntry,
} from '../plugin-service/plugin-catalog.js'
import { PluginHost, safeDispatchHostMessage } from '../plugin-service/plugin-host.js'
import { PluginHostProcess } from '../plugin-service/plugin-host-process.js'
import { PluginRpcServer } from '../plugin-service/plugin-rpc-server.js'
import { PluginActivator } from '../plugin-service/plugin-activator.js'
import type { PluginHost as ActivatorHost } from '../plugin-service/plugin-activator.js'
import type { PluginDescriptor, WorkerToHostMessage } from '../plugin-service/plugin-types.js'
import { handleMessage, setPostMessage, workerRpcClient } from '../plugin-service/plugin-bootstrap.js'
import { PluginService } from '../plugin-service/plugin-service.js'
import type { PluginRegistry } from '../plugin-service/plugin-registry.js'
import type { IMessageBroker } from '../../interfaces.js'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../test-guard/integration-gate.ts'

// ======================================================================
// 文件级 mock（lifecycle-races 源：fork 桩 seam）
// ======================================================================

// 模式对齐 src/__tests__/infra/subagent-control/control-server.test.ts 的 spawnGate。
const forkGate = vi.hoisted(() => ({ real: false, child: null as unknown }))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    fork: (...args: Parameters<typeof actual.fork>): ChildProcess => {
      if (forkGate.real) return actual.fork(...args)
      if (forkGate.child) return forkGate.child as ChildProcess
      throw new Error('fork stub: 未装入假子进程（默认组用例须先 installFakeChild）')
    },
  }
})


// ======================================================================
// ← test/extension-upgrade-budget.test.ts
// ======================================================================

// 断言目标 = 预算与单请求窗口同值接线（extension-service.ts 的 NPM_INSTALL_TIMEOUT
// 模块私有常量，当前 60_000；不为测试导出改变服务层公共 API）
const EXPECTED_INSTALL_TIMEOUT = 60_000

// ── fake ports（接线断言只需捕获调用参数，无需真 npm 目录） ────────────────

function makeDeps(extDir: string) {
  const capturedInstallNpm: Array<{ spec: string; dir: string; opts: { timeout?: number; budgetMs?: number } | undefined }> = []

  const installer: IInstaller = {
    async installNpm(spec, dir, opts) {
      capturedInstallNpm.push({ spec, dir, opts })
      // 模拟安装产物落盘：installAndValidate 在 install 后检查
      // node_modules/<name> 存在 + isValidPiExtension，缺目录会走回滚失败路径
      const pkgDir = join(dir, 'fake-ext')
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'fake-ext', version: '2.0.0' }))
    },
    async uninstallNpm() {},
    async installDeps() { return { failed: [] } },
    async installGit() {},
    // latest 高于 fixture 版本 → upgradeExtension 走真实升级路径（installAndValidate）
    async getLatestVersion() { return '2.0.0' },
  }
  const resolver: IExtensionResolver = {
    resolve: (): { extensionDirs: DiscoveredExtension[] } => ({ extensionDirs: [{ path: extDir, source: 'settings' }] }),
    isValidPiExtension: () => true,
  }
  const extensionSettings: IExtensionSettings = {
    getPackages: () => ['npm:fake-ext'],
    addPackage: async () => {},
    removePackage: async () => {},
    getDisabled: () => [],
    setEnabled: async () => {},
    getAutoUpgrade: () => [],
    setAutoUpgrade: async () => {},
  }
  return { installer, resolver, extensionSettings, capturedInstallNpm }
}

describe('upgradeExtension 安装预算接线（budgetMs 传入 IInstaller.installNpm）', () => {
  let workDir: string
  let extDir: string

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'ext-upgrade-budget-'))
    // 真文件：scanExtensions 链（resolveExtensions → readPkgMeta）要读 package.json
    // 推导 name/version（version 缺失会在 semver 判定段直接判「无需升级」，不走安装）
    extDir = join(workDir, 'fake-ext')
    mkdirSync(extDir)
    writeFileSync(join(extDir, 'package.json'), JSON.stringify({ name: 'fake-ext', version: '1.0.0' }))
  })

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('升级路径：installNpm 同时收到 timeout 与 budgetMs（预算漏传 = 挂死缺陷回归）', async () => {
    const { installer, resolver, extensionSettings, capturedInstallNpm } = makeDeps(extDir)
    const service = new ExtensionService({
      settingsDir: workDir,
      installer,
      resolver,
      extensionSettings,
      extensionsDir: join(workDir, 'extensions'),
      npmDir: join(workDir, 'npm'),
      tmpDir: join(workDir, 'tmp'),
    })

    const result = await service.upgradeExtension('fake-ext')

    expect(result.upgraded).toBe(true)
    expect(capturedInstallNpm).toHaveLength(1)
    const call = capturedInstallNpm[0]
    expect(call.spec).toBe('fake-ext')
    expect(call.opts?.timeout).toBe(EXPECTED_INSTALL_TIMEOUT)
    expect(call.opts?.budgetMs).toBe(EXPECTED_INSTALL_TIMEOUT)
  })

  it('无需升级（已是 latest）：不触发 install，无预算接线面', async () => {
    const { installer, resolver, extensionSettings, capturedInstallNpm } = makeDeps(extDir)
    vi.spyOn(installer, 'getLatestVersion').mockResolvedValue('1.0.0')
    const service = new ExtensionService({
      settingsDir: workDir,
      installer,
      resolver,
      extensionSettings,
      extensionsDir: join(workDir, 'extensions'),
      npmDir: join(workDir, 'npm'),
      tmpDir: join(workDir, 'tmp'),
    })

    const result = await service.upgradeExtension('fake-ext')

    expect(result.upgraded).toBe(false)
    expect(capturedInstallNpm).toHaveLength(0)
  })
})


// ======================================================================
// ← test/lifecycle-races.test.ts
// ======================================================================

const __dirname = dirname(fileURLToPath(import.meta.url))

/** trusted Worker 线程 mock（真实 Worker + 即时回复，回复带 pluginId） */
const WORKER_MOCK = resolve(__dirname, '../../../test/fixtures/mock-bootstrap.cjs')

/** 一次性 mock 子进程脚本：真实 IPC 上发畸形消息 + 按 pluginId 回 load 结果（lc-fail 报错） */
const MALFORMED_CHILD_SCRIPT = `'use strict'
process.on('message', (msg) => {
  const m = msg || {}
  if (m.type === 'load') {
    if (m.pluginId === 'lc-fail') process.send({ type: 'error', pluginId: m.pluginId, error: 'load failed (lc-fail)' })
    else process.send({ type: 'loaded', pluginId: m.pluginId })
  } else if (m.type === 'send-null') {
    process.send(null)
  } else if (m.type === 'send-big') {
    process.send('x'.repeat(2 * 1024 * 1024))
  }
})
`

// ── fork 桩：假子进程 + 消息注入 seam（默认组，零真进程）───────────
// LC-U1-ENTRY / LC-C1 的逻辑本质在宿主持有的 message 入口（child.on('message') →
// safeDispatchHostMessage）与 loadPlugin 的回复归属匹配，「消息经真实 OS IPC 到达」
// 只是投递方式。故默认组把 fork 换成假子进程，按 MALFORMED_CHILD_SCRIPT 的同语义
// 应答注入消息——同步断言，无轮询、无超时预算。真实 fork + 真实 IPC 的原用例整组
// 保留在文件尾部门控组（TAIJI_TEST_INTEGRATION 开启才跑）。
/** 假 fork 子进程：只实现 PluginHostProcess 消费的成员面，行为对齐 MALFORMED_CHILD_SCRIPT。 */
class FakeForkChild extends EventEmitter {
  readonly pid = 4321
  exitCode: number | null = null
  signalCode: string | null = null
  readonly stdout = new EventEmitter()
  readonly stderr = new EventEmitter()
  readonly sent: unknown[] = []

  /** 模拟 SIGKILL 生效：同步产出 exit 事件（killChildGracefully 先挂 once('exit') 再 kill）。 */
  kill(): void {
    this.emitExit(null, 'SIGKILL')
  }

  send(message: unknown): boolean {
    this.sent.push(message)
    const m = message as { type?: string; pluginId?: string } | null
    if (m && typeof m === 'object') {
      if (m.type === 'load') {
        if (m.pluginId === 'lc-fail') this.emitMessage({ type: 'error', pluginId: m.pluginId, error: 'load failed (lc-fail)' })
        else this.emitMessage({ type: 'loaded', pluginId: m.pluginId })
      } else if (m.type === 'send-null') {
        this.emitMessage(null)
      } else if (m.type === 'send-big') {
        this.emitMessage('x'.repeat(2 * 1024 * 1024))
      }
    }
    return true
  }

  /** 注入一条「子进程发往宿主」的消息（真实场景由 OS IPC 投递）。 */
  emitMessage(msg: unknown): void {
    this.emit('message', msg)
  }

  /** 注入 exit 事件（真实场景由 OS 进程退出触发）。 */
  emitExit(code: number | null, signal: string | null): void {
    this.exitCode = code
    this.signalCode = signal
    this.emit('exit', code, signal)
  }
}

/** 装入假子进程并返回（后续该 host 的 fork 调用拿到此实例）。 */
function installFakeChild(): FakeForkChild {
  const child = new FakeForkChild()
  forkGate.child = child as unknown
  return child
}

function makeDescriptor_lifecycle(overrides: Partial<PluginDescriptor> = {}): PluginDescriptor {
  return {
    pluginId: 'race-plugin',
    version: '1.0.0',
    displayName: 'Race Plugin',
    description: '',
    main: 'index.js',
    activationEvents: ['onStartupFinished'],
    trustLevel: 'trusted',
    status: 'UNLOADED',
    contributes: {},
    permissions: [],
    engines: { 'taiji': '*' },
    pluginPath: '/tmp/race-plugin/index.js',
    source: 'built-in',
    extensionDependencies: [],
    ...overrides,
  }
}

describe('生命周期竞态（lifecycle races）', () => {
  let warnCalls: string[][] = []
  let errorCalls: unknown[][] = []
  const warnWaiters = new Set<() => void>()

  /** 等 console.warn 累计达 count 次（warn 事件驱动；timeoutMs 仅失败兑底上限）。 */
  function waitForWarns(count: number, timeoutMs = 3000): Promise<void> {
    if (warnCalls.length >= count) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const onWarn = (): void => {
        if (warnCalls.length < count) return
        clearTimeout(timer)
        warnWaiters.delete(onWarn)
        resolve()
      }
      const timer = setTimeout(() => {
        warnWaiters.delete(onWarn)
        reject(new Error(`waitForWarns timeout (${warnCalls.length}/${count})`))
      }, timeoutMs)
      warnWaiters.add(onWarn)
    })
  }

  beforeEach(() => {
    warnCalls = []
    errorCalls = []
    warnWaiters.clear()
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnCalls.push(args.map(String))
      for (const cb of [...warnWaiters]) cb()
    })
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errorCalls.push(args)
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  // ── LC-C1: 真实链路 20 轮并发竞态 ──────────────────────────────
  it('LC-C1: 同一 pluginId 并发 activate/deactivate/toggle 20 轮毫秒间隔——终态与操作序列一致、无假超时、无回复错配', async () => {
    const rpc = new PluginRpcServer()
    const host = new PluginHost(rpc, { workerBootstrapOverride: WORKER_MOCK })
    const activator = new PluginActivator()
    // 生产同构 wiring（plugin-service.ts 的 setReplyCallback → handleWorkerReply）
    const replies: Array<Record<string, unknown>> = []
    host.setReplyCallback((msg) => {
      const m = msg as Record<string, unknown>
      if (m.type === 'activated' || m.type === 'deactivated') replies.push(m)
      activator.handleWorkerReply(msg as WorkerToHostMessage)
    })

    const pid = 'race-plugin'
    activator.registerDescriptors([makeDescriptor_lifecycle({ pluginId: pid })])

    // 记录发往 Worker 的生命周期消息：mock 对每条 activate/deactivate 恰回一次成功
    // 回复且 Worker 按消息序（IPC FIFO）处理——末次消息类型 = Worker 内真实激活态
    const sentLifecycle: string[] = []
    const origGetWorkerHandle = host.getWorkerHandle.bind(host)
    host.getWorkerHandle = (pluginId: string) => {
      const h = origGetWorkerHandle(pluginId)
      if (!h) return h
      return {
        workerId: h.workerId,
        postMessage: (message: unknown) => {
          const t = (message as { type?: unknown }).type
          if (t === 'activate' || t === 'deactivate') sentLifecycle.push(t)
          h.postMessage(message)
        },
      }
    }

    const t0 = Date.now()
    const ops: Array<Promise<void>> = []
    try {
      for (let round = 0; round < 20; round++) {
        const phase = round % 3
        if (phase === 0) {
          ops.push(activator.activatePlugin(pid, { type: 'onStartupFinished' }, host))
        } else if (phase === 1) {
          ops.push(activator.deactivatePlugin(pid, host))
        } else {
          // toggle 语义（对齐 plugin-service.togglePlugin：按当前状态反相驱动）
          if (activator.getState(pid) !== 'ACTIVE') {
            ops.push(activator.activatePlugin(pid, { type: 'onStartupFinished' }, host))
          } else {
            ops.push(activator.deactivatePlugin(pid, host))
          }
        }
        await new Promise((r) => setTimeout(r, 1)) // 毫秒间隔制造真实交错
      }
      await Promise.allSettled(ops)

      const elapsed = Date.now() - t0

      // 1) 终态为稳定态（不卡在 ACTIVATING/DEACTIVATING）
      const finalState = activator.getState(pid)
      expect(['ACTIVE', 'UNLOADED']).toContain(finalState)

      // 2) 无幽灵态：宿主终态 = Worker 真实激活态（末次生命周期消息决定）
      expect(sentLifecycle.length).toBeGreaterThan(0)
      const lastMsg = sentLifecycle[sentLifecycle.length - 1]!
      expect(finalState).toBe(lastMsg === 'activate' ? 'ACTIVE' : 'UNLOADED')
      expect(activator.getActivePlugins()).toEqual(finalState === 'ACTIVE' ? [pid] : [])

      // 3) 无回复错配/丢失：每条发出的消息恰收到一次对应回复
      expect(replies.filter(m => m.type === 'activated')).toHaveLength(sentLifecycle.filter(t => t === 'activate').length)
      expect(replies.filter(m => m.type === 'deactivated')).toHaveLength(sentLifecycle.filter(t => t === 'deactivate').length)

      // 4) 无假超时：全部经真实回复完成（旧单键实现的假超时会让 deactivate 挂满
      //    DEACTIVATE_TIMEOUT_MS=5s / activate 挂满 ACTIVATE_TIMEOUT_MS=30s）
      expect(elapsed).toBeLessThan(5_000)

      // 5) 竞态后状态机仍可正常驱动（无卡死 pending、无残留中间态）
      await activator.activatePlugin(pid, { type: 'onStartupFinished' }, host)
      expect(activator.getState(pid)).toBe('ACTIVE')
      await activator.deactivatePlugin(pid, host)
      expect(activator.getState(pid)).toBe('UNLOADED')
    } finally {
      await host.shutdown()
    }
  })

  // ── LC-C1: 复合键确定性场景（fake timers 推进验证无假超时）───────
  it('LC-C1: pendingReplies 复合键——deactivate 与 re-activate 并发在途时 deactivated/activated 回复各归各（fake timers 推进 30s 无假超时副作用）', async () => {
    vi.useFakeTimers()
    const flush = () => vi.advanceTimersByTimeAsync(0)

    const activator = new PluginActivator()
    activator.registerDescriptors([makeDescriptor_lifecycle({ pluginId: 'p' })])

    const sent: Array<{ type: string; pluginId: string }> = []
    const scriptedHost: ActivatorHost = {
      assignWorker: vi.fn(() => Promise.resolve('worker-1')),
      loadPlugin: vi.fn(() => Promise.resolve()),
      getWorkerHandle: vi.fn((pluginId: string) => ({
        workerId: 'worker-1',
        postMessage: (m: unknown) => { sent.push(m as { type: string; pluginId: string }) },
      })),
      terminateWorker: vi.fn(() => Promise.resolve()),
    }

    // 1) 先激活到 ACTIVE（测试显式投递回复，不依赖通道时序）
    const act1 = activator.activatePlugin('p', { type: 'onStartupFinished' }, scriptedHost)
    await flush()
    activator.handleWorkerReply({ type: 'activated', pluginId: 'p' })
    await act1
    expect(activator.getState('p')).toBe('ACTIVE')

    // 2) 并发窗口：deactivate 在途（DEACTIVATING）+ 立即重入 activate——
    //    旧实现两 entry 以 pluginId 单键互相覆盖，是回复错配的触发场景
    let deactDone = false
    const deact = activator.deactivatePlugin('p', scriptedHost).then(() => { deactDone = true })
    let reactDone = false
    const react = activator.activatePlugin('p', { type: 'onStartupFinished' }, scriptedHost).then(() => { reactDone = true })
    await flush()
    expect(sent.filter(m => m.type === 'deactivate')).toHaveLength(1)
    expect(sent.filter(m => m.type === 'activate')).toHaveLength(2) // 初始 1 + 重入 1

    // 3) deactivated 回复先到（IPC FIFO）：必须立即 resolve deactivate 的等待——
    //    旧实现该回复被后注册的 activate entry 抢走，deactivate 只能挂到 5s 假超时
    activator.handleWorkerReply({ type: 'deactivated', pluginId: 'p' })
    await flush()
    expect(deactDone).toBe(true)
    expect(activator.getState('p')).toBe('UNLOADED')

    // 4) activated 回复后到：resolve activate 的等待
    activator.handleWorkerReply({ type: 'activated', pluginId: 'p' })
    await flush()
    expect(reactDone).toBe(true)
    expect(activator.getState('p')).toBe('ACTIVE')

    // 5) 无假超时/无陈旧 timer 副作用：推进 ACTIVATE_TIMEOUT_MS(30s)-ε，状态不翻转
    //   （若存在被错配遗弃的 pending timer，此处会把 ACTIVE 翻回 UNLOADED）
    vi.advanceTimersByTime(30_000 - 1)
    expect(activator.getState('p')).toBe('ACTIVE')

    await Promise.allSettled([deact, react])
  })

  // ── LC-C1: loadPlugin 回复按 pluginId 匹配（Worker 宿主）─────────
  it('LC-C1: 并发 loadPlugin 两个插件到同一 trusted Worker——loaded/error 回复按 pluginId 匹配，不张冠李戴', async () => {
    const rpc = new PluginRpcServer()
    const host = new PluginHost(rpc, { workerBootstrapOverride: WORKER_MOCK })
    try {
      const workerId = await host.assignWorker('lc-load-a', 'trusted')
      const worker = host.getWorkerInstance(workerId)!
      expect(worker).toBeDefined()

      const aP = host.loadPlugin(workerId, 'lc-load-a', '/tmp/lc-load-a')
      const bP = host.loadPlugin(workerId, 'lc-load-b', '/tmp/lc-load-b')

      // 真实 mock Worker 的回复走异步事件循环；同步 emit 保证注入先于真实回复到达。
      // B 的 loaded 先到 + A 的 error 后到：旧实现只匹配 m.type，第一条回复同时
      // 命中两个 listener（B 被 A 的 error 错误 reject / A 被 B 的 loaded 错误 resolve）
      worker.emit('message', { type: 'loaded', pluginId: 'lc-load-b' })
      worker.emit('message', { type: 'error', pluginId: 'lc-load-a', error: 'load failed (lc-load-a)' })

      await expect(bP).resolves.toBeUndefined()
      await expect(aP).rejects.toThrow('load failed (lc-load-a)')
    } finally {
      await host.shutdown()
    }
  })

  // ── LC-C3: 宿主消息回调注入抛异常的 handler ──────────────────────
  it('LC-C3: 回调内抛异常不冒泡不炸宿主——记日志后，后续正常消息仍处理', async () => {
    const rpc = new PluginRpcServer()
    const host = new PluginHost(rpc, { workerBootstrapOverride: WORKER_MOCK })
    try {
      const workerId = await host.assignWorker('lc-cb-throw', 'trusted')
      const worker = host.getWorkerInstance(workerId)!

      const replies: string[] = []
      host.setReplyCallback((msg) => {
        const m = msg as Record<string, unknown>
        if (m.pluginId === 'boom') throw new Error('reply handler exploded')
        replies.push(String(m.type))
      })

      // 生命周期回复触发抛错的回调：EventEmitter 回调抛错会升级为
      // uncaughtException → 进程退出；safe-dispatch 必须吞掉并记日志
      expect(() => worker.emit('message', { type: 'activated', pluginId: 'boom' })).not.toThrow()
      expect(errorCalls.some(c => String(c[0]).includes('error handling message'))).toBe(true)

      // 后续正常消息仍处理（宿主未进入坏状态）
      expect(() => worker.emit('message', { type: 'deactivated', pluginId: 'ok' })).not.toThrow()
      expect(replies).toEqual(['deactivated'])

      // 正常功能链路恢复：loadPlugin 完整往返
      await expect(host.loadPlugin(workerId, 'lc-cb-throw', '/tmp/lc-cb-throw')).resolves.toBeUndefined()
    } finally {
      await host.shutdown()
    }
  })

  // ── LC-C3: safe-dispatch 纯函数——rpc/crash/reply 三分支抛错全覆盖 ──
  it('LC-C3: safeDispatchHostMessage——rpc/crash/reply 分支回调抛错均被捕获记日志，畸形消息落 warning 丢弃', () => {
    const handlers = {
      rpc: () => { throw new Error('rpc boom') },
      crash: () => { throw new Error('crash boom') },
      reply: () => { throw new Error('reply boom') },
    }
    expect(() => safeDispatchHostMessage('plugin-host', 'w-unit', { type: 'rpc', method: 'x' }, handlers)).not.toThrow()
    expect(() => safeDispatchHostMessage('plugin-host', 'w-unit', { type: 'fatal_error', error: 'e' }, handlers)).not.toThrow()
    expect(() => safeDispatchHostMessage('plugin-host', 'w-unit', { type: 'activated', pluginId: 'p' }, handlers)).not.toThrow()

    const logged = errorCalls.map(c => c.map(String).join(' ')).join('\n')
    expect(logged).toContain('error handling message from w-unit')
    expect(logged).toContain('rpc boom')
    expect(logged).toContain('crash boom')
    expect(logged).toContain('reply boom')

    // 畸形消息（null）落 warning 丢弃，不触发任何 handler
    safeDispatchHostMessage('plugin-host', 'w-unit', null, handlers)
    expect(warnCalls.some(c => c[0]!.includes('discarding malformed message'))).toBe(true)
  })

  // ── LC-U1-ENTRY: Worker 宿主入口防御 ────────────────────────────
  it('LC-U1-ENTRY: null 与超大非对象消息不炸 Worker 宿主（warning 丢弃 + 截断描述），宿主继续工作', async () => {
    const rpc = new PluginRpcServer()
    const host = new PluginHost(rpc, { workerBootstrapOverride: WORKER_MOCK })
    try {
      const workerId = await host.assignWorker('lc-entry-worker', 'trusted')
      const worker = host.getWorkerInstance(workerId)!

      // null / number / 2MB 字符串：旧实现 m.type 对 null 抛 TypeError →
      // uncaughtException → 进程退出
      expect(() => worker.emit('message', null)).not.toThrow()
      expect(() => worker.emit('message', 12345)).not.toThrow()
      expect(() => worker.emit('message', 'x'.repeat(2 * 1024 * 1024))).not.toThrow()

      // 畸形消息被丢弃且记 warning（截断描述，非整段 2MB 进日志）
      const warns = warnCalls.map(c => String(c[0]))
      expect(warns.some(w => w.includes('discarding malformed message from'))).toBe(true)
      const big = warns.find(w => w.includes('chars)'))
      expect(big).toBeDefined()
      expect(big!.length).toBeLessThan(1000)

      // 宿主继续正常工作：loadPlugin 完整往返
      await expect(host.loadPlugin(workerId, 'lc-entry-worker', '/tmp/lc-entry-worker')).resolves.toBeUndefined()
    } finally {
      await host.shutdown()
    }
  })

  // ── LC-U1: fatal_error 路径 terminate 存活线程（W4 崩溃处理对称化）──
  it('LC-U1: fatal_error 路径 terminate 存活线程——handle/索引清理、crash 回调恰一次', async () => {
    const rpc = new PluginRpcServer()
    const host = new PluginHost(rpc, { workerBootstrapOverride: WORKER_MOCK })
    try {
      const workerId = await host.assignWorker('lc-fatal', 'trusted')
      await host.loadPlugin(workerId, 'lc-fatal', '/tmp/lc-fatal')
      const worker = host.getWorkerInstance(workerId)!
      const terminateSpy = vi.spyOn(worker, 'terminate')
      const crashes: Array<[string, string[]]> = []
      host.setCrashCallback((wid, pluginIds) => { crashes.push([wid, [...pluginIds]]) })

      // fatal_error 消息路径：线程实际存活（mock bootstrap 发完消息不退出）——
      // 旧实现不 terminate = 线程泄漏（对齐 process 版 kill 兜底）
      expect(() => worker.emit('message', { type: 'fatal_error', error: 'boom' })).not.toThrow()

      expect(terminateSpy).toHaveBeenCalledTimes(1)
      expect(crashes).toHaveLength(1)
      expect(crashes[0]!).toEqual([workerId, ['lc-fatal']])
      // handle / 反向索引 / 注册表清理
      expect(host.getWorkerHandleById(workerId)).toBeUndefined()
      expect(host.getWorkerHandle('lc-fatal')).toBeUndefined()

      // 幂等：等 terminate 触发的真实 worker exit 事件（其后 exit handler 不再触发 crash 回调）
      await new Promise<void>((resolve) => {
        if (worker.threadId === -1) {
          resolve()
          return
        }
        worker.once('exit', () => resolve())
      })
      expect(crashes).toHaveLength(1)
    } finally {
      await host.shutdown()
    }
  })

  // ── LC-U1: exit code 0 的正常退出清理（W4）───────────────────────
  it('LC-U1: exit code 0 的 Worker 退出——handle/索引清理但不报 crash（区分正常退出与崩溃）', async () => {
    const rpc = new PluginRpcServer()
    const host = new PluginHost(rpc, { workerBootstrapOverride: WORKER_MOCK })
    let staleWorker: ReturnType<PluginHost['getWorkerInstance']> | undefined
    try {
      const workerId = await host.assignWorker('lc-exit0', 'trusted')
      await host.loadPlugin(workerId, 'lc-exit0', '/tmp/lc-exit0')
      const worker = host.getWorkerInstance(workerId)!
      staleWorker = worker
      const crashes: string[] = []
      host.setCrashCallback((wid) => { crashes.push(wid) })

      // 正常退出（code 0）：旧实现完全不清理——僵尸 handle 残留会被 assignWorker
      // 复用，把新插件分配到已死 Worker
      worker.emit('exit', 0)

      expect(crashes).toHaveLength(0)
      expect(host.getWorkerHandleById(workerId)).toBeUndefined()
      expect(host.getWorkerHandle('lc-exit0')).toBeUndefined()

      // 清理后同一 pluginId 可重新分配新 Worker（无僵尸占位），链路完好
      const reWorkerId = await host.assignWorker('lc-exit0', 'trusted')
      await expect(host.loadPlugin(reWorkerId, 'lc-exit0', '/tmp/lc-exit0')).resolves.toBeUndefined()
    } finally {
      // fake exit 的原线程仍真实存活且已从宿主 map 移除——手动 terminate 防泄漏
      await staleWorker?.terminate().catch(() => undefined)
      await host.shutdown()
    }
  })

  // ── LC-C3: rpcClient 层 notification handler 兜底（W4，Worker 内）──
  it('LC-C3: rpcClient.handleNotification——注入抛异常 handler 被捕获记日志（含 method/pluginId），不冒泡 fatal_error，同通知其余 handler 照常收到', async () => {
    // 真实 bootstrap 分发路径：handleMessage 的 rpc.notification 分支 →
    // rpcClient.handleNotification（与 plugin-bootstrap.ts:178 同一入口）
    const posted: Array<Record<string, unknown>> = []
    setPostMessage((m) => { posted.push(m as Record<string, unknown>) })
    const received: unknown[] = []
    const unBoom = workerRpcClient.onNotification('plugin.event.lc3', () => {
      throw new Error('lc3-boom')
    })
    const unOk = workerRpcClient.onNotification('plugin.event.lc3', (p) => { received.push(p) })
    try {
      await expect(handleMessage({
        type: 'rpc',
        notification: { jsonrpc: '2.0', method: 'plugin.event.lc3', params: { pluginId: 'lc3-p1' } },
      })).resolves.toBeUndefined()

      // 1) 不冒泡 fatal_error：bootstrap 的 handleMessage catch 收到抛错才会 post
      //    fatal_error → 宿主按整 Worker 崩溃处理（连坐同 Worker 全部插件）
      expect(posted.filter((m) => m.type === 'fatal_error')).toHaveLength(0)
      // 2) 同 Worker 其他插件的 handler 照常收到通知（分发不中断）
      expect(received).toHaveLength(1)
      // 3) 异常被捕获记日志：含 method 与归属 pluginId（可排查）
      const logged = errorCalls.map((c) => c.map(String).join(' ')).join('\n')
      expect(logged).toContain('notification handler error')
      expect(logged).toContain('plugin.event.lc3')
      expect(logged).toContain('lc3-p1')
      expect(logged).toContain('lc3-boom')
    } finally {
      unBoom()
      unOk()
    }
  })

  // ── fork 宿主（PluginHostProcess）：fork 桩消息注入（默认组，确定性）──
  // 与文件尾部门控组（真实 fork IPC）覆盖同一逻辑本质，差异只在消息投递方式：
  // 此处经 fork 桩直接注入，无 OS IPC 往返 → 同步断言、无轮询无超时预算。
  describe('PluginHostProcess（fork 桩：消息注入，确定性）', () => {
    afterEach(() => {
      forkGate.child = null
    })

    it('LC-U1-ENTRY: 注入 null 与超大字符串消息不炸 fork 宿主（warning 丢弃 + 截断），宿主继续工作', async () => {
      const rpc = new PluginRpcServer()
      const host = new PluginHostProcess(rpc)
      installFakeChild()
      try {
        const processId = await host.assignProcess('lc-entry', 'trusted')
        const handle = host.getProcessHandle('lc-entry')!
        expect(handle).toBeDefined()

        // 触发子进程在 IPC 通道上回 null / 2MB 字符串（假子进程按 MALFORMED_CHILD_SCRIPT 同语义应答）
        handle.postMessage({ type: 'send-null' })
        handle.postMessage({ type: 'send-big' })

        const warns = warnCalls.map(c => String(c[0]))
        expect(warns.some(w => w.includes('discarding malformed message from'))).toBe(true)
        const big = warns.find(w => w.includes('chars)'))
        expect(big).toBeDefined()
        expect(big!.length).toBeLessThan(1000)

        // 宿主继续正常工作：loadPlugin 完整往返
        await expect(host.loadPlugin(processId, 'lc-entry', '/tmp/lc-entry')).resolves.toBeUndefined()
      } finally {
        await host.shutdown()
      }
    })

    it('LC-C1: 并发 loadPlugin 两个插件到同一 trusted 子进程——error/loaded 回复按 pluginId 匹配（注入消息 FIFO）', async () => {
      const rpc = new PluginRpcServer()
      const host = new PluginHostProcess(rpc)
      installFakeChild()
      try {
        const processId = await host.assignProcess('lc-fail', 'trusted')
        const reusedId = await host.assignProcess('lc-ok', 'trusted')
        expect(reusedId).toBe(processId)

        // IPC FIFO：先发的 lc-fail 的 error 回复先到。旧实现只匹配 m.type，
        // 第一条 error 同时命中两个 listener，lc-ok 被错误 reject
        const failP = host.loadPlugin(processId, 'lc-fail', '/tmp/lc-fail')
        const okP = host.loadPlugin(processId, 'lc-ok', '/tmp/lc-ok')

        await expect(failP).rejects.toThrow('load failed (lc-fail)')
        await expect(okP).resolves.toBeUndefined()
      } finally {
        await host.shutdown()
      }
    })
  })

  // ── fork 宿主（PluginHostProcess）：真实 IPC 上的入口防御与 loadPlugin 过滤 ──
  // [HISTORICAL] 2026-08-20 PR #185：真实 fork 子进程用例显式超时（满并行 + 系统余载
  // 下子进程 spawn/IPC 往返超 vitest 默认 5s testTimeout，对齐 plugin-host.test.ts 口径）。
  // 层级归属（docs/TEST-STRATEGY.md「新写测试判据」节）：真实 fork + 真实 IPC 往返属
  // 「代码 + OS 组合行为」，负载下拉长无稳定上界——整组经集成测试门控
  // （TAIJI_TEST_INTEGRATION，SSOT = test-guard/integration-gate.ts）移出默认单测层，
  // 本地默认跳过、CI 或按改动范围触发时真跑；逻辑面已由上方 fork 桩组确定性地覆盖。
  describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
    `PluginHostProcess（真实 fork IPC）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
    { timeout: 30_000 },
    () => {
    let tmpDir: string
    let scriptPath: string
    const procs: PluginHostProcess[] = []

    beforeEach(async () => {
      forkGate.real = true
      tmpDir = await mkdtemp(join(tmpdir(), 'lc-races-'))
      scriptPath = join(tmpDir, 'malformed-child.cjs')
      await writeFile(scriptPath, MALFORMED_CHILD_SCRIPT)
    })

    afterEach(async () => {
      forkGate.real = false
      await Promise.allSettled(procs.map(h => h.shutdown()))
      procs.length = 0
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })

    it('LC-U1-ENTRY: 真实 IPC 上的 null 与超大字符串消息不炸 fork 宿主（warning 丢弃 + 截断），宿主继续工作', async () => {
      const rpc = new PluginRpcServer()
      const host = new PluginHostProcess(rpc, { bootstrapPathOverride: scriptPath })
      procs.push(host)
      const processId = await host.assignProcess('lc-entry', 'trusted')
      const handle = host.getProcessHandle('lc-entry')!
      expect(handle).toBeDefined()

      // 触发子进程在真实 IPC 通道上回 null / 2MB 字符串
      handle.postMessage({ type: 'send-null' })
      handle.postMessage({ type: 'send-big' })

      await waitForWarns(2)

      const warns = warnCalls.map(c => String(c[0]))
      expect(warns.some(w => w.includes('discarding malformed message from'))).toBe(true)
      const big = warns.find(w => w.includes('chars)'))
      expect(big).toBeDefined()
      expect(big!.length).toBeLessThan(1000)

      // 宿主继续正常工作：loadPlugin 完整往返
      await expect(host.loadPlugin(processId, 'lc-entry', '/tmp/lc-entry')).resolves.toBeUndefined()
    })

    it('LC-C1: 并发 loadPlugin 两个插件到同一 trusted 子进程——error/loaded 回复按 pluginId 匹配（真实 IPC FIFO）', async () => {
      const rpc = new PluginRpcServer()
      const host = new PluginHostProcess(rpc, { bootstrapPathOverride: scriptPath })
      procs.push(host)
      const processId = await host.assignProcess('lc-fail', 'trusted')
      const reusedId = await host.assignProcess('lc-ok', 'trusted')
      expect(reusedId).toBe(processId)

      // IPC FIFO：先发的 lc-fail 的 error 回复先到。旧实现只匹配 m.type，
      // 第一条 error 同时命中两个 listener，lc-ok 被错误 reject
      const failP = host.loadPlugin(processId, 'lc-fail', '/tmp/lc-fail')
      const okP = host.loadPlugin(processId, 'lc-ok', '/tmp/lc-ok')

      await expect(failP).rejects.toThrow('load failed (lc-fail)')
      await expect(okP).resolves.toBeUndefined()
    })
    },
  )
})


// ======================================================================
// ← test/plugin-permission-approval-wake.test.ts
// ======================================================================

function createMockBroker(): IMessageBroker {
  return {
    send: vi.fn(),
    broadcast: vi.fn(),
    sendError: vi.fn(),
  }
}

/**
 * 权限审批只对 sandbox + 非 built-in 生效（PermissionChecker.getUnapproved 对
 * trusted/built-in 直接返回空），故 fixture 用 external + sandbox——与
 * plugin-uninstall-shutdown.test.ts 的 descriptor 形态一致。
 */
function makeDescriptor(overrides: Partial<PluginDescriptor> = {}): PluginDescriptor {
  return {
    pluginId: 'wake-plugin',
    version: '1.0.0',
    displayName: 'Wake Plugin',
    description: '',
    main: 'index.js',
    activationEvents: ['onStartupFinished'],
    trustLevel: 'sandbox',
    status: 'UNLOADED',
    contributes: {},
    permissions: ['plugin.hooks.register'],
    engines: { 'taiji': '*' },
    pluginPath: '/tmp/does-not-exist/wake-plugin/index.js',
    source: 'external',
    extensionDependencies: [],
    ...overrides,
  }
}

/** PluginService 测试视图：私有协作者注入缝（plugin-uninstall-shutdown.test.ts 同模式） */
interface ServiceInternals {
  activator: PluginActivator
  host: PluginHost
}
function internals(service: PluginService): ServiceInternals {
  return service as unknown as ServiceInternals
}

/**
 * mock host：postMessage 后微任务回 activated——挂起中的激活被唤醒后能立即走完
 * assignWorker → loadPlugin → activate → ACTIVE 全程（fake timers 不推进也能完成，
 * 证明唤醒链路是事件驱动、不依赖任何时间机制）。
 */
function createMockHost(activator: PluginActivator): PluginHost {
  return {
    assignWorker: vi.fn(() => Promise.resolve('worker-wake')),
    loadPlugin: vi.fn(() => Promise.resolve()),
    getWorkerHandle: vi.fn((pluginId: string) => ({
      workerId: 'worker-wake',
      postMessage: vi.fn(() => {
        queueMicrotask(() => {
          activator.handleWorkerReply({ type: 'activated', pluginId })
        })
      }),
    })),
    terminateWorker: vi.fn(() => Promise.resolve()),
  } as unknown as PluginHost
}

describe('权限审批唤醒链路（approve / revoke / 挂起期清理）', () => {
  let tmpDir: string
  /** 每用例独立的 descriptor（approvePermissions 会 mutate descriptor.permissions） */
  let descriptor: PluginDescriptor
  let service: PluginService
  let broker: ReturnType<typeof createMockBroker>
  let activator: PluginActivator

  beforeEach(async () => {
    vi.useFakeTimers()
    tmpDir = await mkdtemp(join(tmpdir(), 'plugin-perm-wake-'))
    // pluginPath 真实存在（approvePermissions 激活成功后 watchExternalIfActive 会
    // 对 external 插件 fs.watch dirname(pluginPath)，不存在的目录 fs.watch 会抛）
    await mkdir(join(tmpDir, 'wake-plugin'), { recursive: true })
    descriptor = makeDescriptor({
      pluginPath: join(tmpDir, 'wake-plugin', 'index.js'),
    })
    broker = createMockBroker()
    const registryMock = {
      getDescriptor: vi.fn(() => descriptor),
      getAllDescriptors: vi.fn(() => [descriptor]),
      removeDescriptor: vi.fn(() => true),
    }
    service = new PluginService(registryMock as unknown as PluginRegistry, broker, {
      configDir: tmpDir,
    })
    const reg = internals(service)
    activator = reg.activator
    reg.host = createMockHost(activator)
    activator.registerDescriptors([descriptor])
  })

  afterEach(async () => {
    // 停掉 watchExternalIfActive 可能启动的 fs.watch，再清临时目录
    activator?.stopAllWatchers()
    vi.useRealTimers()
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  /**
   * 触发激活并推进微任务到「挂在权限等待」的稳定点。
   * 返回对象包裹 activation（async 函数会自动展平返回的 promise——直接
   * `return activation` 会让调用方 await 到挂起中的激活本身，形成死锁）。
   */
  async function startPendingActivation(): Promise<{ activation: Promise<void> }> {
    const activation = activator.activatePlugin(
      'wake-plugin',
      { type: 'onStartupFinished' },
      internals(service).host,
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(activator.getState('wake-plugin')).toBe('ACTIVATING')
    return { activation }
  }

  // ── a. 批准唤醒：毫秒级完成，唤醒的是同一次激活 ─────────────────
  it('a: 挂起等待审批 → approvePermissions → 激活立即完成（事件驱动唤醒）', async () => {
    const { activation } = await startPendingActivation()
    const host = internals(service).host

    // 挂起期间：未分配 Worker，权限请求已广播（前端批准入口的可见性）
    expect((host.assignWorker as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0)
    const broadcastCalls = (broker.broadcast as ReturnType<typeof vi.fn>).mock.calls
    expect(broadcastCalls.some((c) => (c[0] as { type: string }).type === 'plugin:permissionRequest')).toBe(true)

    // 批准。若唤醒链路断裂，这里 state 仍会是 ACTIVATING（修复前实测 boot 挂满
    // 30007.5ms）
    await service.approvePermissions('wake-plugin', ['plugin.hooks.register'])

    expect(activator.getState('wake-plugin')).toBe('ACTIVE')
    // 唤醒的是已在等待的那次激活：approvePermissions 内部的 activatePlugin 重入
    // 返回同一 in-flight promise，assignWorker 不被二次调用
    expect((host.assignWorker as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1)
    await activation
    expect(activator.getActivePlugins()).toEqual(['wake-plugin'])
  })

  // ── b. 拒绝唤醒：既有失败语义 ──────────────────────────────────
  it('b: 挂起等待审批 → revokePermissions → 激活走失败语义（UNLOADED、不分配 Worker）', async () => {
    const { activation } = await startPendingActivation()
    const host = internals(service).host

    await service.revokePermissions('wake-plugin')

    expect(activator.getState('wake-plugin')).toBe('UNLOADED')
    expect((host.assignWorker as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0)
    await activation
  })

  // ── e. denyPermissions：拒绝本次申请，不回收已授权限（M7 语义分界）──
  it('e: denyPermissions → descriptor.permissions 与 granted 授予集不变、不调 save（不回收已授权限）', async () => {
    const { permissionChecker: checker } = service as unknown as {
      permissionChecker: import('../plugin-service/plugin-permission.js').PluginPermissionChecker
    }
    // 先授予（模拟既有已授权限），再拒绝新申请——已授权限必须原样保留
    checker.grant('wake-plugin', ['plugin.hooks.register'])
    const saveSpy = vi.spyOn(checker, 'save').mockResolvedValue()
    const permissionsBefore = [...descriptor.permissions]

    await service.denyPermissions('wake-plugin')

    expect(descriptor.permissions).toEqual(permissionsBefore)
    const granted = (checker as unknown as { granted: Map<string, Set<string>> }).granted.get('wake-plugin')
    expect(granted?.size).toBeGreaterThan(0)
    expect(saveSpy).not.toHaveBeenCalled()
    // 无 pending：不触发激活，状态不受影响
    expect(activator.getState('wake-plugin')).toBe('UNLOADED')
  })

  it('e2: 有 pending 等待审批时 denyPermissions → resolvePermissionApproval(false) 被调，激活走失败语义', async () => {
    const { activation } = await startPendingActivation()
    const host = internals(service).host
    const resolveSpy = vi.spyOn(activator, 'resolvePermissionApproval')

    await service.denyPermissions('wake-plugin')

    expect(resolveSpy).toHaveBeenCalledWith('wake-plugin', false)
    expect(activator.getState('wake-plugin')).toBe('UNLOADED')
    expect((host.assignWorker as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0)
    await activation
  })

  it('e3: 无 pending 时 denyPermissions → 幂等 no-op（状态不变、不分配 Worker、不抛）', async () => {
    const host = internals(service).host
    const resolveSpy = vi.spyOn(activator, 'resolvePermissionApproval')

    await expect(service.denyPermissions('wake-plugin')).resolves.toBeUndefined()

    expect(resolveSpy).toHaveBeenCalledWith('wake-plugin', false)
    expect(activator.getState('wake-plugin')).toBe('UNLOADED')
    expect((host.assignWorker as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0)
  })

  // ── c1. 挂起期间 uninstall：pending 清理 + 无幽灵状态复活 ────────
  it('c1: 挂起期间 uninstallPlugin → pending 清理、激活作废、无幽灵状态复活', async () => {
    const { activation } = await startPendingActivation()
    const host = internals(service).host

    await service.uninstallPlugin('wake-plugin')
    await activation

    // removeDescriptor 已删状态；被唤醒的激活经 ACTIVATING 状态检查提前 return，
    // 不再回写 setState（修复前会往已清空的 Map 里复活一条 UNLOADED 幽灵 entry）
    expect(activator.getState('wake-plugin')).toBeUndefined()
    expect(activator.getActivePlugins()).toEqual([])
    expect((host.assignWorker as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0)
  })

  // ── c2. 挂起期间 disable：拒绝唤醒 + 不复活 ─────────────────────
  it('c2: 挂起期间 togglePlugin(false) → 挂起激活被拒绝唤醒、状态收敛 UNLOADED', async () => {
    const { activation } = await startPendingActivation()
    const host = internals(service).host

    await service.togglePlugin('wake-plugin', false)
    expect(activator.getState('wake-plugin')).toBe('UNLOADED')

    await activation
    // 醒来的激活因状态已被停用改写而作废，不复活
    expect(activator.getState('wake-plugin')).toBe('UNLOADED')
    expect((host.assignWorker as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0)
  })

  // ── d. 批准唤醒与停用的竞态 ────────────────────────────────────
  it('d: 批准唤醒后、激活续跑前停用 → 醒来的激活作废，已停用插件不复活', async () => {
    const { activation } = await startPendingActivation()
    const host = internals(service).host

    // 模拟 approvePermissions 的唤醒（不 await 激活完成），停用抢在激活续跑之前
    activator.resolvePermissionApproval('wake-plugin', true)
    await activator.deactivatePlugin('wake-plugin', internals(service).host)
    await activation

    expect(activator.getState('wake-plugin')).toBe('UNLOADED')
    expect((host.assignWorker as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0)
  })

  // ── W5 广播契约：列表刷新经 config.plugins 广播（reply pong ack 契约的断言
  // 归属 plugin-message-handler.test.ts 的 plugin.* 分发表用例，本组不覆盖）──
  // PluginInfo 不含权限字段（pluginId/version/displayName/description/status/
  // trustLevel/enabled）——deny/revoke 后广播内容不变，不广播；approve 触发
  // activate（status discovered→active 真实变化）才广播。
  /** 数 broker.broadcast 中 type=config.plugins 的调用次数（列表刷新广播） */
  function pluginListBroadcastCount(): number {
    const broadcastMock = broker.broadcast as ReturnType<typeof vi.fn>
    return broadcastMock.mock.calls.filter((c) => (c[0] as { type: string }).type === 'config.plugins').length
  }

  it('W5: approvePermissions → activate 完成后广播 config.plugins（恰一次）', async () => {
    ;(broker.broadcast as ReturnType<typeof vi.fn>).mockClear()

    await service.approvePermissions('wake-plugin', ['plugin.hooks.register'])

    expect(activator.getState('wake-plugin')).toBe('ACTIVE')
    expect(pluginListBroadcastCount()).toBe(1)
  })

  it('W5: denyPermissions（无 pending）→ 不广播 config.plugins', async () => {
    ;(broker.broadcast as ReturnType<typeof vi.fn>).mockClear()

    await service.denyPermissions('wake-plugin')

    expect(pluginListBroadcastCount()).toBe(0)
  })

  it('W5: revokePermissions → 不广播 config.plugins（PluginInfo 字段无变化）', async () => {
    ;(broker.broadcast as ReturnType<typeof vi.fn>).mockClear()

    await service.revokePermissions('wake-plugin')

    expect(pluginListBroadcastCount()).toBe(0)
  })

})

// ── S5-V3 审批终局广播（remote-use-mobile 弹窗自动撤回的 runtime 半边）────────
// 契约：resolvePermissionApproval 命中挂起审批 → 恰一帧 plugin:permissionRequestResolved
// { pluginId, requestId, approved }；requestId 与开窗 permissionRequest 广播同源；
// miss noop（迟到审批/超时终局）不再广播——同一 requestId 至多一帧，多连接端撤窗幂等。
describe('S5-V3 审批终局 resolved 广播（approve / deny / miss / 超时）', () => {
  let tmpDir: string
  let descriptor: PluginDescriptor
  let service: PluginService
  let broker: ReturnType<typeof createMockBroker>
  let activator: PluginActivator

  beforeEach(async () => {
    vi.useFakeTimers()
    tmpDir = await mkdtemp(join(tmpdir(), 'plugin-perm-resolved-'))
    await mkdir(join(tmpDir, 'wake-plugin'), { recursive: true })
    descriptor = makeDescriptor({ pluginPath: join(tmpDir, 'wake-plugin', 'index.js') })
    broker = createMockBroker()
    const registryMock = {
      getDescriptor: vi.fn(() => descriptor),
      getAllDescriptors: vi.fn(() => [descriptor]),
      removeDescriptor: vi.fn(() => true),
    }
    service = new PluginService(registryMock as unknown as PluginRegistry, broker, {
      configDir: tmpDir,
    })
    const reg = internals(service)
    activator = reg.activator
    reg.host = createMockHost(activator)
    activator.registerDescriptors([descriptor])
  })

  afterEach(async () => {
    activator?.stopAllWatchers()
    vi.useRealTimers()
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  interface ResolvedBroadcast { // oe-exempt:20261224:test:测试内 fixture 形态类型（单实现为当前测试形态，非生产扩展点）
    type: 'plugin:permissionRequestResolved'
    payload: { pluginId: string; requestId: string; approved: boolean }
  }
  /** 收集 broker.broadcast 中的 resolved 终局帧（S5-V3 广播断言专用） */
  function resolvedBroadcasts(): ResolvedBroadcast[] {
    const broadcastMock = broker.broadcast as ReturnType<typeof vi.fn>
    return broadcastMock.mock.calls
      .map((c) => c[0] as ResolvedBroadcast)
      .filter((m) => m.type === 'plugin:permissionRequestResolved')
  }
  /** 开窗 permissionRequest 广播的 requestId（首帧） */
  function firstRequestBroadcastId(): string {
    const broadcastMock = broker.broadcast as ReturnType<typeof vi.fn>
    const msg = broadcastMock.mock.calls
      .map((c) => c[0] as { type: string; payload: { requestId?: string } })
      .find((m) => m.type === 'plugin:permissionRequest')
    return msg?.payload.requestId ?? ''
  }

  async function startPendingActivation(): Promise<{ activation: Promise<void> }> {
    const activation = activator.activatePlugin(
      'wake-plugin',
      { type: 'onStartupFinished' },
      internals(service).host,
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(activator.getState('wake-plugin')).toBe('ACTIVATING')
    return { activation }
  }

  it('deny 命中挂起审批 → 恰一帧 resolved(approved=false)，requestId 与 permissionRequest 广播同源', async () => {
    const { activation } = await startPendingActivation()
    const openRequestId = firstRequestBroadcastId()
    expect(openRequestId).not.toBe('')

    await service.denyPermissions('wake-plugin')
    await activation

    const frames = resolvedBroadcasts()
    expect(frames).toHaveLength(1)
    expect(frames[0].payload).toEqual({ pluginId: 'wake-plugin', requestId: openRequestId, approved: false })
  })

  it('approve 命中挂起审批 → 恰一帧 resolved(approved=true)，且先于激活续跑（撤窗先于状态推进）', async () => {
    const { activation } = await startPendingActivation()
    const openRequestId = firstRequestBroadcastId()

    await service.approvePermissions('wake-plugin', ['plugin.hooks.register'])
    await activation

    const frames = resolvedBroadcasts()
    expect(frames).toHaveLength(1)
    expect(frames[0].payload).toEqual({ pluginId: 'wake-plugin', requestId: openRequestId, approved: true })
    expect(activator.getState('wake-plugin')).toBe('ACTIVE')
  })

  it('无挂起审批（miss）→ 不广播 resolved；终局后迟到审批也不产生第二帧（同一 requestId 至多一帧）', async () => {
    // 无 pending 时 deny：幂等 no-op，零帧
    await service.denyPermissions('wake-plugin')
    expect(resolvedBroadcasts()).toHaveLength(0)

    // 有 pending → deny 终局（一帧）；随后迟到的 approve 对已删 pending miss：不再加帧
    const { activation } = await startPendingActivation()
    await service.denyPermissions('wake-plugin')
    await activation
    expect(resolvedBroadcasts()).toHaveLength(1)

    await service.approvePermissions('wake-plugin', ['plugin.hooks.register'])
    expect(resolvedBroadcasts()).toHaveLength(1)
  })

})


// ======================================================================
// ← test/plugin-catalog.test.ts
// ======================================================================

describe('plugin-catalog', () => {
let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'plugin-catalog-test-'))
  vi.stubEnv('TAIJI_AGENT_DATA_DIR', dataDir)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

/** resetModules + 动态 import：隔离 remote-config-fetch 的模块级 cacheSnapshots。 */
async function loadCatalogModule() {
  vi.resetModules()
  return await import('../plugin-service/plugin-catalog.js')
}

const SINGLE_ARTIFACT_ENTRY: PluginCatalogEntry = {
  packageName: '@scope/demo-plugin',
  pluginId: 'scope__demo-plugin',
  displayName: 'Demo Plugin',
  description: 'single-artifact plugin',
  pluginVersion: '1.2.0',
}

const DUAL_ARTIFACT_ENTRY: PluginCatalogEntry = {
  ...SINGLE_ARTIFACT_ENTRY,
  pluginId: 'scope__wool-workbuddy',
  packageName: '@zhushanwen/plugin-wool-workbuddy',
  pluginVersion: '0.3.0',
  piExtensionVersion: '0.2.1',
  family: {
    id: 'wool-workbuddy',
    displayName: 'WorkBuddy',
    vendor: '腾讯',
    credentialSource: 'oauth',
    modelCount: 17,
  },
}

const VALID_CATALOG = {
  version: 1 as const,
  plugins: [SINGLE_ARTIFACT_ENTRY, DUAL_ARTIFACT_ENTRY],
}

function mockFetch(status: number, body?: unknown, headers: Record<string, string> = {}) {
  const fn = vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    body: null,
    headers: { get: (k: string): string | null => headers[k.toLowerCase()] ?? null },
  }))
  vi.stubGlobal('fetch', fn)
  return fn
}

function cachePath(): string {
  return join(dataDir, 'remote-config', `${PLUGIN_CATALOG_DOMAIN}.json`)
}

function writeCache(data: unknown): void {
  mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
  writeFileSync(cachePath(), JSON.stringify({ version: 1, checkedAt: Date.now(), data }))
}

function readCachedData(): unknown {
  return JSON.parse(readFileSync(cachePath(), 'utf-8')).data
}

describe('validatePluginCatalogConfig（清单 guard）', () => {
  it('合法清单（单产物 + 双产物 + 家族元数据）→ ok', () => {
    const result = validatePluginCatalogConfig(VALID_CATALOG)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.config.plugins).toHaveLength(2)
    expect(isPluginCatalogConfig(VALID_CATALOG)).toBe(true)
  })

  it('空清单（种子文件形态）→ ok', () => {
    expect(validatePluginCatalogConfig({ version: 1, plugins: [] }).ok).toBe(true)
  })

  it('免钉版形态：pluginVersion 缺失 → ok（安装时解析 npm latest）', () => {
    const pinless = { ...DUAL_ARTIFACT_ENTRY, pluginVersion: undefined }
    const result = validatePluginCatalogConfig({ version: 1, plugins: [pinless] })
    expect(result.ok).toBe(true)
    expect(isPluginCatalogConfig({ version: 1, plugins: [pinless] })).toBe(true)
  })

  it('免钉版形态：pluginVersion 与 piExtensionVersion 同时缺失 → ok（双字段均可缺省）', () => {
    const pinless = { ...DUAL_ARTIFACT_ENTRY, pluginVersion: undefined, piExtensionVersion: undefined }
    expect(validatePluginCatalogConfig({ version: 1, plugins: [pinless] }).ok).toBe(true)
  })

  it('钉版损坏：pluginVersion 空串 → VERSION_PAIR_MISMATCH（出现即必须合法）', () => {
    const corrupted = { ...DUAL_ARTIFACT_ENTRY, pluginVersion: '' }
    expect(validatePluginCatalogConfig({ version: 1, plugins: [corrupted] })).toMatchObject({ ok: false, code: VERSION_PAIR_MISMATCH })
  })

  it('配对不一致：piExtensionVersion 空串 → VERSION_PAIR_MISMATCH', () => {
    const result = validatePluginCatalogConfig({
      version: 1,
      plugins: [{ ...DUAL_ARTIFACT_ENTRY, piExtensionVersion: '' }],
    })
    expect(result).toMatchObject({ ok: false, code: VERSION_PAIR_MISMATCH })
  })

  it('配对不一致：piExtensionVersion 非字符串 → VERSION_PAIR_MISMATCH', () => {
    const result = validatePluginCatalogConfig({
      version: 1,
      plugins: [{ ...DUAL_ARTIFACT_ENTRY, piExtensionVersion: 3 }],
    })
    expect(result).toMatchObject({ ok: false, code: VERSION_PAIR_MISMATCH })
  })

  it('version 非 1 → CATALOG_INVALID', () => {
    expect(validatePluginCatalogConfig({ version: 2, plugins: [] })).toMatchObject({ ok: false, code: CATALOG_INVALID })
  })

  it('plugins 非数组 → CATALOG_INVALID', () => {
    expect(validatePluginCatalogConfig({ version: 1, plugins: 'x' })).toMatchObject({ ok: false, code: CATALOG_INVALID })
  })

  it('条目缺 packageName → CATALOG_INVALID', () => {
    const noName = { ...SINGLE_ARTIFACT_ENTRY, packageName: undefined }
    expect(validatePluginCatalogConfig({ version: 1, plugins: [noName] })).toMatchObject({ ok: false, code: CATALOG_INVALID })
  })

  it('family.credentialSource 非法值 → CATALOG_INVALID', () => {
    const bad = { ...DUAL_ARTIFACT_ENTRY, family: { ...DUAL_ARTIFACT_ENTRY.family, credentialSource: 'sms' } }
    expect(validatePluginCatalogConfig({ version: 1, plugins: [bad] })).toMatchObject({ ok: false, code: CATALOG_INVALID })
  })

  it('family.modelCount 负数 → CATALOG_INVALID', () => {
    const bad = { ...DUAL_ARTIFACT_ENTRY, family: { ...DUAL_ARTIFACT_ENTRY.family, modelCount: -1 } }
    expect(validatePluginCatalogConfig({ version: 1, plugins: [bad] })).toMatchObject({ ok: false, code: CATALOG_INVALID })
  })

  it('capabilities 非字符串数组 → CATALOG_INVALID', () => {
    const bad = { ...SINGLE_ARTIFACT_ENTRY, capabilities: ['network.http', 1] }
    expect(validatePluginCatalogConfig({ version: 1, plugins: [bad] })).toMatchObject({ ok: false, code: CATALOG_INVALID })
  })

  it('非对象输入 → CATALOG_INVALID', () => {
    expect(validatePluginCatalogConfig('x')).toMatchObject({ ok: false, code: CATALOG_INVALID })
    expect(validatePluginCatalogConfig(null)).toMatchObject({ ok: false, code: CATALOG_INVALID })
  })
})

describe('refreshPluginCatalog fail-safe 链（S15 清单不可达两态）', () => {
  it('S15① 曾成功拉取 + 断网 → 缓存清单 + stale=true（「可能不是最新」提示态）', async () => {
    const mod = await loadCatalogModule()
    mockFetch(200, VALID_CATALOG)
    const first = await mod.refreshPluginCatalog()
    expect(first.config).toEqual(VALID_CATALOG)
    expect(first.stale).toBe(false)

    // force 绕节流窗；断网（fetch reject）→ 缓存兜底
    mockFetch(0).mockRejectedValue(new Error('offline'))
    const second = await mod.refreshPluginCatalog({ force: true })
    expect(second.config).toEqual(VALID_CATALOG)
    expect(second.stale).toBe(true)
    expect(second.reason).toBe('network')
  })

  it('S15② 从未成功拉取 + 断网 → 无数据（整页报错态）', async () => {
    const mod = await loadCatalogModule()
    mockFetch(0).mockRejectedValue(new Error('offline'))
    const out = await mod.refreshPluginCatalog()
    expect(out.config).toBeUndefined()
    expect(out.stale).toBe(false)
    expect(out.reason).toBe('network')
  })

  it('远程 payload 配对不一致被 guard 拒绝 → 整体拒用回退缓存（reason invalid），坏数据不落盘', async () => {
    const mod = await loadCatalogModule()
    mockFetch(200, VALID_CATALOG)
    await mod.refreshPluginCatalog()

    const corrupted = { version: 1, plugins: [{ ...DUAL_ARTIFACT_ENTRY, piExtensionVersion: '' }] }
    mockFetch(200, corrupted)
    const out = await mod.refreshPluginCatalog({ force: true })
    expect(out.config).toEqual(VALID_CATALOG)
    expect(out.stale).toBe(true)
    expect(out.reason).toBe('invalid')
    expect(readCachedData()).toEqual(VALID_CATALOG)
  })

  it('远程 payload 配对不一致 + 无缓存 → 无数据 + reason invalid', async () => {
    const mod = await loadCatalogModule()
    const corrupted = { version: 1, plugins: [{ ...SINGLE_ARTIFACT_ENTRY, pluginVersion: null }] }
    mockFetch(200, corrupted)
    const out = await mod.refreshPluginCatalog()
    expect(out.config).toBeUndefined()
    expect(out.reason).toBe('invalid')
  })

  it('节流窗内 → 缓存数据 + stale=false（新鲜语义，不提示过期）', async () => {
    writeCache(VALID_CATALOG)
    const mod = await loadCatalogModule()
    const fetchFn = mockFetch(200, VALID_CATALOG)
    const out = await mod.refreshPluginCatalog()
    expect(fetchFn).not.toHaveBeenCalled()
    expect(out.config).toEqual(VALID_CATALOG)
    expect(out.stale).toBe(false)
    expect(out.reason).toBe('throttled')
  })

  it('loadPluginCatalog 读侧：有缓存返回、无缓存 undefined', async () => {
    const mod = await loadCatalogModule()
    expect(mod.loadPluginCatalog()).toBeUndefined()
    writeCache(VALID_CATALOG)
    const mod2 = await loadCatalogModule()
    expect(mod2.loadPluginCatalog()).toEqual(VALID_CATALOG)
  })
})

describe('listAvailablePlugins（数据组装 + 本地已装版本比对）', () => {
  const entries: PluginCatalogEntry[] = [
    SINGLE_ARTIFACT_ENTRY,
    { ...DUAL_ARTIFACT_ENTRY, pluginVersion: '2.0.0' },
  ]

  it('未安装条目 → installed=false 且无 installedVersion', () => {
    const reply = listAvailablePlugins(entries, new Map())
    expect(reply.plugins).toHaveLength(2)
    expect(reply.plugins.every((p) => p.installed === false && p.installedVersion === undefined)).toBe(true)
  })

  it('已安装同版本 → installed=true + installedVersion；清单版本相等 → 无 updateAvailable', () => {
    const reply = listAvailablePlugins(entries, new Map([
      [SINGLE_ARTIFACT_ENTRY.pluginId, '1.2.0'],
    ]))
    const first = reply.plugins[0]
    expect(first.installed).toBe(true)
    expect(first.installedVersion).toBe('1.2.0')
    expect(first.updateAvailable).toBeUndefined()
  })

  it('清单版本 > 已装版本 → updateAvailable=true（S26 更新提示数据源）', () => {
    const reply = listAvailablePlugins(entries, new Map([
      [entries[1].pluginId, '0.3.0'],
    ]))
    expect(reply.plugins[1].updateAvailable).toBe(true)
  })

  it('清单版本 < 已装版本 → 无 updateAvailable', () => {
    const reply = listAvailablePlugins(entries, new Map([
      [entries[1].pluginId, '9.0.0'],
    ]))
    expect(reply.plugins[1].updateAvailable).toBeUndefined()
  })

  it('任一侧版本非法 semver → 不比较、无 updateAvailable（不猜测）', () => {
    const reply = listAvailablePlugins(entries, new Map([
      [SINGLE_ARTIFACT_ENTRY.pluginId, 'not-semver'],
    ]))
    expect(reply.plugins[0].installed).toBe(true)
    expect(reply.plugins[0].updateAvailable).toBeUndefined()
  })

  it('installedVersionsFromDescriptors：descriptors → pluginId→version 映射', () => {
    const map = installedVersionsFromDescriptors([
      { pluginId: 'a', version: '1.0.0' },
      { pluginId: 'b', version: '2.0.0' },
    ])
    expect(map.get('a')).toBe('1.0.0')
    expect(map.get('b')).toBe('2.0.0')
  })
})

describe('PluginCatalogService（service 层编排）', () => {
  function makeService(
    installed: ReadonlyMap<string, string> = new Map(),
    installedEntries?: ReadonlyArray<CatalogInstalledEntry>,
  ) {
    return new PluginCatalogService({
      getInstalledVersions: async () => installed,
      ...(installedEntries !== undefined
        ? { getInstalledEntries: async () => installedEntries }
        : {}),
    })
  }

  const INSTALLED_ENTRY = {
    pluginId: 'zhushanwen__plugin-wool-workbuddy',
    displayName: 'WorkBuddy',
    packageName: '@zhushanwen/plugin-wool-workbuddy',
    pluginVersion: '0.1.0',
    namespace: 'wool-workbuddy',
  }

  it('listAvailable：清单可用 + 本地比对组装（available=true）', async () => {
    await loadCatalogModule()
    mockFetch(200, VALID_CATALOG)
    const service = makeService(new Map([[SINGLE_ARTIFACT_ENTRY.pluginId, '1.0.0']]))
    const out = await service.listAvailable()
    expect(out.available).toBe(true)
    expect(out.stale).toBe(false)
    expect(out.reply.plugins).toHaveLength(2)
    expect(out.reply.plugins[0]).toMatchObject({ installed: true, installedVersion: '1.0.0', updateAvailable: true })
  })

  it('R-2：拉取元数据（available/stale/reason）组装进 reply 本体（wire 面即元数据载体）', async () => {
    await loadCatalogModule()
    // 无缓存 + 断网 → available=false（报错态判据；本测试先断失败态，成功拉取后缓存
    // 落盘，「无缓存」分支在同 dataDir 内不可复现）
    mockFetch(0).mockRejectedValue(new Error('offline'))
    const failed = await makeService().listAvailable({ force: true })
    expect(failed.reply).toMatchObject({ available: false, stale: false, reason: 'network' })

    // 拉取成功 → available=true / stale=false / reason 缺省（exact-optional 不落 undefined）
    mockFetch(200, VALID_CATALOG)
    const ok = await makeService().listAvailable()
    expect(ok.reply).toMatchObject({ available: true, stale: false })
    expect(ok.reply.reason).toBeUndefined()

    // 有缓存 + 断网 force → stale=true（提示态判据）
    mockFetch(0).mockRejectedValue(new Error('offline'))
    const stale = await makeService().listAvailable({ force: true })
    expect(stale.reply).toMatchObject({ available: true, stale: true, reason: 'network' })
  })

  it('S15② 本地已装条目回退：available=false → reply.plugins = 已装条目（installed=true，带 namespace；无 updateAvailable——无清单基线不猜测）', async () => {
    await loadCatalogModule()
    mockFetch(0).mockRejectedValue(new Error('offline'))
    const out = await makeService(new Map(), [INSTALLED_ENTRY]).listAvailable()
    expect(out.available).toBe(false)
    expect(out.reply.available).toBe(false)
    expect(out.reply.plugins).toHaveLength(1)
    expect(out.reply.plugins[0]).toMatchObject({
      pluginId: INSTALLED_ENTRY.pluginId,
      packageName: INSTALLED_ENTRY.packageName,
      namespace: 'wool-workbuddy',
      installed: true,
      installedVersion: '0.1.0',
    })
    expect(out.reply.plugins[0].updateAvailable).toBeUndefined()
  })

  it('S15② 回退端口缺失 → available=false 且 reply.plugins 为空（旧装配形态）', async () => {
    await loadCatalogModule()
    mockFetch(0).mockRejectedValue(new Error('offline'))
    const out = await makeService().listAvailable()
    expect(out.available).toBe(false)
    expect(out.reply.plugins).toEqual([])
  })

  it('listAvailable：断网缓存兜底 → available=true + stale=true（S15① 提示态）', async () => {
    writeCache(VALID_CATALOG)
    await loadCatalogModule()
    mockFetch(0).mockRejectedValue(new Error('offline'))
    const out = await makeService().listAvailable({ force: true })
    expect(out.available).toBe(true)
    expect(out.stale).toBe(true)
    expect(out.reply.plugins).toHaveLength(2)
  })

  it('catalog：返回清单原始条目（含家族元数据）+ 元数据进 reply 本体', async () => {
    await loadCatalogModule()
    mockFetch(200, VALID_CATALOG)
    const out = await makeService().catalog()
    expect(out.available).toBe(true)
    expect(out.reply.entries).toEqual(VALID_CATALOG.plugins)
    expect(out.reply.entries[1].family).toEqual(DUAL_ARTIFACT_ENTRY.family)
    expect(out.reply.available).toBe(true)
  })

  it('catalog：无缓存 → 已装条目回退（S15② 同构语义）', async () => {
    await loadCatalogModule()
    mockFetch(0).mockRejectedValue(new Error('offline'))
    const out = await makeService(new Map(), [INSTALLED_ENTRY]).catalog()
    expect(out.available).toBe(false)
    expect(out.reply.entries).toHaveLength(1)
    // D6 B4：catalog reply 契约是裸 PluginCatalogEntry——回退条目剥掉
    // installed/installedVersion（声明外字段不进 wire），PluginCatalogEntry 本体字段保留
    expect(out.reply.entries[0]).toEqual({
      pluginId: 'zhushanwen__plugin-wool-workbuddy',
      packageName: '@zhushanwen/plugin-wool-workbuddy',
      displayName: 'WorkBuddy',
      namespace: 'wool-workbuddy',
      pluginVersion: '0.1.0',
    })
    expect(out.reply.entries[0]).not.toHaveProperty('installed')
    expect(out.reply.entries[0]).not.toHaveProperty('installedVersion')
  })
})
})
