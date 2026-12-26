/**
 * plugin-service.test.ts —— plugin-service 单测合并（part 1/2）
 *
 * 合并自四个源文件（P5 落盘，源文件只读不删）：
 * - src/services/plugin-service/__tests__/plugin-info-mapper.test.ts ——
 *   PluginDescriptor → PluginInfo 协议映射单测（U4 声明通路验收①：contributes 透传）。
 * - test/plugin-host-actions.test.ts —— 宿主动作原语直测（provider-plugin-access
 *   D8/D9）：deliverUiEventToPlugin 的 Worker 不可用分支 / openUrlInSystemBrowser
 *   真出口（execFile mock 捕获）/ createPluginEventIdGenerator 单调计数。
 * - test/plugin-host-process.test.ts —— PluginHostProcess 单元测试（fork 版宿主侧，
 *   in-process 注入桩版；消息协议对齐 fixtures/plugin-bootstrap-process.mock.cjs）。
 * - test/plugin-hot-reload.test.ts —— Plugin Hot Reload（fs.watch + debounce）。
 *
 * 合并要点：
 * - node:child_process 的 vi.mock 统一为一份：fork 走 plugin-host-inproc-stubs 桩，
 *   execFile 走 vi.fn（原 plugin-host-actions 的 mock 形态）；其余导出保留 actual；
 * - node:fs 的 vi.mock 来自 hot-reload（只覆盖 watch，其余保留 actual）；
 * - 相对路径按新位置重算（原 test/ 与 src/services/plugin-service/__tests__/ 的层级差）。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { execFile as execFileMock } from 'node:child_process'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

// node:child_process 统一 mock：fork → in-process 桩（plugin-host-process 用），
// execFile → vi.fn（plugin-host-actions 用；原 mock 只给 execFile，现 spread actual 保留其余导出）。
vi.mock('node:child_process', async () => {
  const stubs = await import('../../../../test/helpers/plugin-host-inproc-stubs.js')
  const mod = await stubs.childProcessModule()
  return { ...mod, execFile: vi.fn() }
})

// ── Hoisted mock data (available when vi.mock factory runs) ──────

const { mockWatcher, setWatchCallback, getWatchCallback, getWatchCalls } = vi.hoisted(() => {
  const mockWatcher = { close: vi.fn() }
  let watchCallback: ((eventType: string, filename: string | null) => void) | undefined
  const watchCalls: Array<{ dir: string; options: unknown }> = []

  return {
    mockWatcher,
    setWatchCallback: (cb: typeof watchCallback) => { watchCallback = cb },
    getWatchCallback: () => watchCallback,
    getWatchCalls: () => watchCalls,
  }
})

// Mock node:fs to capture watch calls and callbacks
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    watch: vi.fn().mockImplementation((dir: string, options: unknown, ...rest: unknown[]) => {
      getWatchCalls().push({ dir, options })
      // Find callback among all arguments
      for (const arg of [options, ...rest]) {
        if (typeof arg === 'function') {
          setWatchCallback(arg as (eventType: string, filename: string | null) => void)
        }
      }
      return mockWatcher
    }),
  }
})

import { toPluginInfos } from '../plugin-info-mapper'
import type { PluginDescriptor, PluginPermission, PluginSource } from '../plugin-types'
import type { PluginContributes } from '../plugin-types'
import {
  createPluginEventIdGenerator,
  deliverUiEventToPlugin,
  openUrlInSystemBrowser,
} from '../plugin-host-actions.js'
import type { UiEventDeliveryDeps } from '../plugin-host-actions.js'
import { PLUGIN_UI_EVENT_NOTIFY } from '../plugin-rpc-setup.js'
import { PluginHostProcess } from '../plugin-host-process.js'
import { PluginRpcServer } from '../plugin-rpc-server.js'
import {
  fakePluginChildren,
  fakePluginFork,
  resetPluginHostStubs,
} from '../../../../test/helpers/plugin-host-inproc-stubs.js'
import { PluginActivator } from '../plugin-activator.js'
import type { PluginHost as ActivatorHost } from '../plugin-activator.js'
import { PluginHotReloader, type HotReloadHooks } from '../plugin-hot-reload.js'

// ══════════════════════════════════════════════════════════════════
// plugin-info-mapper（合并自 plugin-info-mapper.test.ts）
// ══════════════════════════════════════════════════════════════════

function descriptorOf(overrides: Partial<PluginDescriptor> & { contributes?: PluginContributes | undefined } = {}): PluginDescriptor {
  const base: PluginDescriptor = {
    pluginId: 'probe',
    version: '1.0.0',
    displayName: 'Probe',
    description: 'probe plugin',
    main: 'index.js',
    activationEvents: [],
    trustLevel: 'trusted',
    status: 'ACTIVE',
    contributes: {},
    permissions: [],
    engines: { 'taiji': '*' },
    pluginPath: '/plugins/probe/index.js',
    source: 'built-in',
    extensionDependencies: [],
  }
  return { ...base, ...overrides }
}

describe('plugin-info-mapper contributes 透传（U4 §6.2 声明通路验收①）', () => {
  it('descriptor 带 contributes → PluginInfo.contributes 原样透传（views/headerActions 深值不挑不改）', () => {
    const contributes: PluginContributes = {
      views: [{ id: 'probe.tab', title: '探针面板', placement: 'drawer.tab', icon: 'list', order: 30 }],
      headerActions: [{ id: 'probe.open', title: '打开', icon: 'panel-right', activation: { kind: 'overlay', tabId: 'probe.tab' } }],
    }
    const [info] = toPluginInfos([descriptorOf({ contributes })])
    expect(info.contributes).toEqual(contributes)
  })

  it('descriptor 无 contributes（undefined，运行时扫描不会产生但契约允许）→ PluginInfo 不带该键', () => {
    const [info] = toPluginInfos([descriptorOf({ contributes: undefined })])
    expect('contributes' in info).toBe(false)
  })

  it('contributes 为 {}（清单无声明段）→ 透传空对象（「无声明」判定归消费方，映射层不改判）', () => {
    const [info] = toPluginInfos([descriptorOf({ contributes: {} })])
    expect(info.contributes).toEqual({})
  })

  it('多插件映射各自带声明（config.plugins 广播载荷整体形状）', () => {
    const infos = toPluginInfos([
      descriptorOf({ pluginId: 'a', contributes: { views: [{ id: 'a.v', title: 'A', placement: 'drawer.tab' }] } }),
      descriptorOf({ pluginId: 'b', contributes: {} }),
    ])
    expect(infos.map((i) => i.pluginId)).toEqual(['a', 'b'])
    expect(infos[0].contributes?.views?.[0]?.id).toBe('a.v')
    expect(infos[1].contributes).toEqual({})
  })
})

// ══════════════════════════════════════════════════════════════════
// plugin-host-actions（合并自 test/plugin-host-actions.test.ts）
// ══════════════════════════════════════════════════════════════════

const execFile = vi.mocked(execFileMock)

function makeDeps(overrides: Partial<UiEventDeliveryDeps> = {}): UiEventDeliveryDeps {
  return {
    getDescriptor: (pluginId: string) =>
      pluginId === 'wool-workbuddy' ? ({ pluginId } as PluginDescriptor) : undefined,
    getWorkerHandle: () => ({ workerId: 'w1' }),
    notify: vi.fn(),
    ...overrides,
  }
}

describe('deliverUiEventToPlugin · Worker 不可用分支（D8）', () => {
  it('插件在册但 Worker 未起 → warn 丢弃，不 notify、不崩', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const notify = vi.fn()
      const deps = makeDeps({ getWorkerHandle: () => undefined, notify })
      deliverUiEventToPlugin(deps, 'wool-workbuddy', 'v', 'c', 'change', 1)
      expect(notify).not.toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('plugin worker not available: wool-workbuddy'))
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('正常路径透传字段到 PLUGIN_UI_EVENT_NOTIFY（对照锚：通道级集成外的直测）', () => {
    const notify = vi.fn()
    deliverUiEventToPlugin(makeDeps({ notify }), 'wool-workbuddy', 'authorize-view', 'pat-input', 'change', 'tok')
    expect(notify).toHaveBeenCalledWith('w1', PLUGIN_UI_EVENT_NOTIFY, {
      viewId: 'authorize-view',
      componentId: 'pat-input',
      event: 'change',
      value: 'tok',
    })
  })
})

describe('openUrlInSystemBrowser · 宿主系统浏览器出口（D9）', () => {
  beforeEach(() => {
    execFile.mockReset()
  })
  afterEach(() => {
    execFile.mockReset()
  })

  it('平台打开命令 + URL 数组参数（不经 shell）+ 出站 env + 10s 超时；成功静默', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      openUrlInSystemBrowser('https://auth.example.com/cb')
      expect(execFile).toHaveBeenCalledTimes(1)
      const [command, args, options] = execFile.mock.calls[0] as unknown as [
        string, string[], { env: NodeJS.ProcessEnv; timeout: number },
      ]
      // 平台分支与实现三平台对齐（darwin: open / win32: rundll32 + url.dll 前参 / 其余: xdg-open），
      // 断言按当前运行平台取对应分支——写死 darwin 会在 Linux CI 红（2026-10-29 实发）
      const expectOpen = process.platform === 'win32'
        ? { command: 'rundll32', args: ['url.dll,FileProtocolHandler', 'https://auth.example.com/cb'] }
        : process.platform === 'darwin'
          ? { command: 'open', args: ['https://auth.example.com/cb'] }
          : { command: 'xdg-open', args: ['https://auth.example.com/cb'] }
      expect(command).toBe(expectOpen.command)
      expect(args).toEqual(expectOpen.args)
      expect(options.timeout).toBe(10_000)
      // 出站 env 经 buildOutboundChildEnv（C-proc-09 出站契约）：仍是对象且带 PATH
      expect(options.env).toBeTypeOf('object')
      expect(Object.keys(options.env ?? {}).length).toBeGreaterThan(0)
      // 成功回调：无 warn
      const cb = execFile.mock.calls[0]?.[3] as (err: Error | null) => void
      cb(null)
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('打开失败 → warn 留痕（fire-and-forget，尽力动作不抛）', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      openUrlInSystemBrowser('https://auth.example.com/cb')
      const cb = execFile.mock.calls[0]?.[3] as (err: Error | null) => void
      cb(new Error('spawn ENOENT'))
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('openExternal failed for https://auth.example.com/cb'),
        'spawn ENOENT',
      )
    } finally {
      warnSpy.mockRestore()
    }
  })
})

describe('createPluginEventIdGenerator · 广播 id 单调计数（D9）', () => {
  it('同毫秒内多次上报 id 互不相同且单调（pe_1、pe_2、…）', () => {
    const gen = createPluginEventIdGenerator()
    expect([gen(), gen(), gen()]).toEqual(['pe_1', 'pe_2', 'pe_3'])
    // 独立生成器各自计数
    expect(createPluginEventIdGenerator()()).toBe('pe_1')
  })
})

// ══════════════════════════════════════════════════════════════════
// PluginHostProcess（合并自 test/plugin-host-process.test.ts）
// ══════════════════════════════════════════════════════════════════

const __dirname = dirname(fileURLToPath(import.meta.url))
// fork env 能力键 SSOT（plugin-fs-guard.cjs 的 ENV_* 常量；plugin-capability-wiring.test.ts 同款取法）
const nodeRequire = createRequire(import.meta.url)
const fsGuard = nodeRequire(resolve(__dirname, '../plugin-fs-guard.cjs')) as {
  ENV_ALLOWED_MODULES_KEY: string
}
/** fork 目标（bootstrapPathOverride 注入；fork 已桩化，路径仅作构造入参记录）。 */
const MOCK_BOOTSTRAP = resolve(__dirname, '../../../../test/fixtures/plugin-bootstrap-process.mock.cjs')
/** MF-1：sandbox fork 边界断言 execArgv 含 --import（生产 fail-closed 检查，必须满足）。 */
const NOOP_ESM_LOADER = resolve(__dirname, '../../../../test/fixtures/noop-esm-loader.cjs')

/** disconnect 宽限注入值（生产默认 250ms 不变；配套检查窗口经 fake timers 推进）。 */
const TEST_DISCONNECT_GRACE_MS = 50
/** grace 定时器推进余量（> 注入宽限即保证到期）。 */
const GRACE_ADVANCE_MS = TEST_DISCONNECT_GRACE_MS + 10

function createHost(): {
  host: PluginHostProcess
  rpc: PluginRpcServer
} {
  const rpc = new PluginRpcServer()
  const host = new PluginHostProcess(rpc, {
    bootstrapPathOverride: MOCK_BOOTSTRAP,
    // MF-1：sandbox fork 边界断言 execArgv 含 --import；测试用 noop loader 满足契约
    execArgv: ['--import', NOOP_ESM_LOADER],
    disconnectGraceMs: TEST_DISCONNECT_GRACE_MS,
  })
  return { host, rpc }
}

describe('PluginHostProcess', () => {
  const hosts: PluginHostProcess[] = []

  beforeEach(() => {
    // fake timers：disconnect grace 定时器（宿主分流逻辑的组成部分）由测试确定性推进，
    // 不依赖真实挂钟——桩的进程事件同步 emit，无需等待传播。
    vi.useFakeTimers()
    // 每测试清零 fork 记录：fakePluginChildren() 下标按本测试创建顺序对齐
    resetPluginHostStubs()
  })

  afterEach(async () => {
    // 兜底清理残留子进程（即使用例已 shutdown 也无害；桩的 kill 同步 emit exit）
    await Promise.allSettled(hosts.map((h) => h.shutdown()))
    hosts.length = 0
    vi.useRealTimers()
  })

  function track(host: PluginHostProcess): PluginHostProcess {
    hosts.push(host)
    return host
  }

  // ── TC1: sandbox 每插件独占子进程 ─────────────────────────────
  it('TC1: assignProcess for sandbox creates unique process per plugin', async () => {
    const { host, rpc } = createHost()
    track(host)

    const processId1 = await host.assignProcess('plugin-a', 'sandbox')
    const processId2 = await host.assignProcess('plugin-b', 'sandbox')

    expect(processId1).not.toBe(processId2)
    expect(processId1.startsWith('sandbox-')).toBeTruthy()
    expect(processId2.startsWith('sandbox-')).toBeTruthy()

    const handle1 = host.getProcessHandleById(processId1)
    const handle2 = host.getProcessHandleById(processId2)
    expect(handle1).toBeTruthy()
    expect(handle2).toBeTruthy()
    expect(handle1!.trustLevel).toBe('sandbox')
    expect(handle2!.trustLevel).toBe('sandbox')
    expect(handle1!.status).toBe('active')
    expect(handle2!.status).toBe('active')
    // pid 来自 child.pid（桩给出确定性非零 pid；`?? -1` 兜底分支不命中）
    expect(handle1!.pid).toBeGreaterThan(0)
    expect(rpc).toBeTruthy()
  })

  // ── TC2: trusted 复用子进程 ──────────────────────────────────
  it('TC2: assignProcess for trusted shares process (≤10 plugins)', async () => {
    const { host } = createHost()
    track(host)

    const processId1 = await host.assignProcess('tp-1', 'trusted')
    const processId2 = await host.assignProcess('tp-2', 'trusted')
    const processId3 = await host.assignProcess('tp-3', 'trusted')

    expect(processId1).toBe(processId2)
    expect(processId2).toBe(processId3)

    const handle = host.getProcessHandleById(processId1)!
    expect(handle.trustLevel).toBe('trusted')
    expect(handle.pluginIds.length).toBe(3)
  })

  // ── TC3: loadPlugin IPC 往返（桩回路）────────────────────────
  it('TC3: loadPlugin resolves on loaded from mock child process', async () => {
    const { host } = createHost()
    track(host)

    const processId = await host.assignProcess('load-test', 'sandbox')
    await expect(
      host.loadPlugin(processId, 'load-test', '/fake/plugin.js', 'sandbox'),
    ).resolves.toBeUndefined()
  })

  // ── TC4: rpcServer 接入（invoke 往返经 child.send）────────────
  it('TC4: rpcServer invoke round-trips through child IPC', async () => {
    const { host, rpc } = createHost()
    track(host)

    const processId = await host.assignProcess('rpc-test', 'sandbox')
    const result = await rpc.invoke(processId, 'test.method', {})
    expect(result).toBeNull()
  })

  // ── TC5: 崩溃检测（exit 非 0）────────────────────────────────
  it('TC5: crash callback invoked when child exits non-zero', async () => {
    const { host } = createHost()
    track(host)

    const crashes: Array<{ processId: string; pluginIds: string[]; error: string }> = []
    host.setCrashCallback((processId, pluginIds, error) => {
      crashes.push({ processId, pluginIds, error })
    })

    const processId = await host.assignProcess('crash-test', 'sandbox')
    const handle = host.getProcessHandle('crash-test')!
    // 桩按 mock bootstrap 协议响应 crash → 自退 exit(1)：disconnect → exit 事件序
    // 同步 emit，宿主 exit handler 当场完成崩溃分流（真实传播由集成组覆盖）
    handle.postMessage({ type: 'crash' })

    expect(crashes.length).toBe(1)
    expect(crashes[0].processId).toBe(processId)
    expect(crashes[0].pluginIds).toContain('crash-test')
    // R3: disconnect 先于 exit 触发 crash（IPC channel 先断），error 为两事件之一
    expect(crashes[0].error).toMatch(/exit|disconnect/)
    // RT-6#5：crash 收尾即删 processes Map——崩溃进程不再作为幽灵条目滞留（对齐
    // handleProcessCleanExit 的清理口径），只读反查路径不再命中已崩进程。
    expect(host.getProcessHandleById(processId)).toBeUndefined()
  })

  // ── TC6: 崩溃检测（fatal_error 消息）─────────────────────────
  it('TC6: crash callback invoked on fatal_error message', async () => {
    const { host } = createHost()
    track(host)

    const crashes: Array<{ processId: string; pluginIds: string[]; error: string }> = []
    host.setCrashCallback((processId, pluginIds, error) => {
      crashes.push({ processId, pluginIds, error })
    })

    const processId = await host.assignProcess('fatal-test', 'sandbox')
    const handle = host.getProcessHandle('fatal-test')!
    handle.postMessage({ type: 'fatal' })

    expect(crashes.length).toBe(1)
    expect(crashes[0].error).toContain('mock fatal error')
    // RT-6#5：crash 收尾即删 processes Map（幽灵条目不再滞留，见 TC5 同款注释）
    expect(host.getProcessHandleById(processId)).toBeUndefined()
  })

  // ── TC8: terminateProcess 清理 ───────────────────────────────
  it('TC8: terminateProcess removes handle and does not trigger crash callback', async () => {
    const { host, rpc } = createHost()
    track(host)

    const crashes: Array<{ processId: string; pluginIds: string[]; error: string }> = []
    host.setCrashCallback((processId, pluginIds, error) => {
      crashes.push({ processId, pluginIds, error })
    })

    const processId = await host.assignProcess('term-test', 'sandbox')
    expect(host.getProcessHandleById(processId)).toBeTruthy()

    // 观测 disconnect 确已到达（kill → 通道关闭的真实事件序）：它是 grace 定时器存在
    // 的前提——没有它，下方「到期不报」会是空过
    let disconnected = false
    fakePluginChildren()[0].on('disconnect', () => { disconnected = true })

    await host.terminateProcess(processId)
    expect(disconnected).toBe(true)

    expect(host.getProcessHandleById(processId)).toBeUndefined()
    // rpcServer 已 unregister：invoke 应报 Worker not found
    await expect(rpc.invoke(processId, 'test.method', {})).rejects.toThrow(/not found/i)

    // kill 触发的 exit/disconnect 已同步传播；再确定性推进过 grace 定时器到期：
    // pre-mark 的 terminated 检查与 disconnect 幂等检查都必须拦住回调
    await vi.advanceTimersByTimeAsync(GRACE_ADVANCE_MS)
    expect(crashes.length).toBe(0)
  })

  // ── TC9: getProcessHandle 按 pluginId 查找 ───────────────────
  it('TC9: getProcessHandle returns handle with postMessage', async () => {
    const { host } = createHost()
    track(host)

    const processId = await host.assignProcess('find-test', 'sandbox')
    const handle = host.getProcessHandle('find-test')
    expect(handle).toBeTruthy()
    expect(handle!.processId).toBe(processId)
    expect(typeof handle!.postMessage).toBe('function')

    // 未分配插件返回 undefined
    expect(host.getProcessHandle('unknown-plugin')).toBeUndefined()
  })

  // ── TC10: shutdown 清理全部 ──────────────────────────────────
  it('TC10: shutdown terminates all child processes', async () => {
    const { host } = createHost()
    track(host)

    await host.assignProcess('s-1', 'sandbox')
    await host.assignProcess('s-2', 'sandbox')
    await host.assignProcess('s-3', 'trusted')

    const allHandles = [host.getProcessHandleById('sandbox-s-1'), host.getProcessHandleById('sandbox-s-2')]
    expect(allHandles.length).toBe(2)

    await host.shutdown()

    // shutdown 后所有 handle 已清空
    expect(host.getProcessHandleById('sandbox-s-1')).toBeUndefined()
    expect(host.getProcessHandleById('sandbox-s-2')).toBeUndefined()
    expect(host.getProcessHandleById('trusted-1')).toBeUndefined()
  })

  // ── TC11: 崩溃回调幂等检查 ───────────────────────────────────
  it('TC11: crash callback fires exactly once (idempotent guard)', async () => {
    const { host } = createHost()
    track(host)

    const crashes: Array<{ processId: string; pluginIds: string[]; error: string }> = []
    host.setCrashCallback((processId, pluginIds, error) => {
      crashes.push({ processId, pluginIds, error })
    })

    const processId = await host.assignProcess('idem-test', 'sandbox')
    const handle = host.getProcessHandle('idem-test')!
    // 观测 disconnect 确已到达（自退 exit(1) 前通道先断的真实事件序）：保证下方
    // grace 定时器真实存在并被推进，避免「到期不重复报」空过
    let disconnected = false
    fakePluginChildren()[0].on('disconnect', () => { disconnected = true })
    handle.postMessage({ type: 'crash' })

    expect(disconnected).toBe(true)
    expect(crashes.length).toBe(1)

    // 确定性推进过 grace 定时器到期：到期后幂等检查必须拦住第二次回调
    await vi.advanceTimersByTimeAsync(GRACE_ADVANCE_MS)
    expect(crashes.length).toBe(1)
  })

  // ── TC12: terminateProcess 对不存在进程是 no-op ───────────────
  it('TC12: terminateProcess is no-op for non-existent process', async () => {
    const { host } = createHost()
    track(host)

    await expect(host.terminateProcess('nonexistent-process')).resolves.toBeUndefined()
  })

  // ── TC13: 崩溃→重建竞态（M6a-03）────────────────────────────
  it('TC13: rebuild after crash — stale child late exit must not crash new handle', async () => {
    const { host } = createHost()
    track(host)

    const crashes: Array<{ processId: string; pluginIds: string[]; error: string }> = []
    host.setCrashCallback((processId, pluginIds, error) => {
      crashes.push({ processId, pluginIds, error })
    })

    // 1. 首启 + fatal_error（mock 发 fatal 后旧 child 被宿主 SIGKILL 兜底终结）
    const processId = await host.assignProcess('rebuild-test', 'sandbox')
    const handle = host.getProcessHandle('rebuild-test')!
    handle.postMessage({ type: 'fatal' })

    expect(crashes.length).toBe(1)
    // RT-6#5：crash 收尾即删两处 Map（processes + processInstances）——旧 child 的监听
    // 已在崩溃路径摘除（removeAllListeners），迟到 exit 无法再触碰任何 handle
    // （M6a-03 语义由 removeAllListeners 承接，不再依赖 createProcess 的残留清理 lookup）。
    expect(host.getProcessHandleById(processId)).toBeUndefined()

    // 2. 崩溃后重激活（crash 路径是插件系统明确支持的路径）→ 走 createProcess 重建
    const processId2 = await host.assignProcess('rebuild-test', 'sandbox')
    expect(processId2).toBe(processId)
    const rebuilt = host.getProcessHandleById(processId)
    expect(rebuilt).toBeTruthy()
    expect(rebuilt!.status).toBe('active')
    expect(rebuilt!.pid).toBeGreaterThan(0)

    // 3. 旧 child 晚到的 exit：原 fixture 的 300ms setTimeout 退出会被崩溃路径的 SIGKILL
    //    抢占（从未真正到达），原 600ms 采样窗只是「等一个大概率不来的事件」。改为测试
    //    显式驱动迟到 exit——修复前旧 child 监听残留，exit 会命中新 handle（健康进程被
    //    误标 crashed + crash 回调重复触发）。
    const staleChild = fakePluginChildren()[0]
    staleChild.emitLateExit(1)
    expect(host.getProcessHandleById(processId)!.status).toBe('active')
    expect(crashes.length).toBe(1)
  })

  // ── TC14: sandbox 复用分支 pluginIds 去重（M6a-06）───────────
  it('TC14: sandbox reassign of same plugin does not duplicate pluginIds', async () => {
    const { host } = createHost()
    track(host)

    const processId = await host.assignProcess('dup-test', 'sandbox')
    // 复用 active 进程分支：第二次 assign 同一插件（deactivate 不 terminate 进程的
    // 真实路径）不应重复 push pluginIds
    const again = await host.assignProcess('dup-test', 'sandbox')
    expect(again).toBe(processId)

    const handle = host.getProcessHandleById(processId)!
    expect(handle.pluginIds).toEqual(['dup-test'])
  })

  /**
   * 白盒注入「崩溃分流已发生但同步清理未跟上」的残留形态（disposeStaleProcess 的
   * 防护目标态）：handle 已非 active 而 processInstances 仍持有旧 child。现行
   * handleProcessCrash 同步删除两处 Map，公开链路构造不出该状态（TC13 重建时
   * disposeStaleProcess 只走早退分支）——直改内部句柄 status 破坏不变量，验证
   * createProcess 侧第二道防线（M6a-03）。
   */
  function markHandleCrashedWithoutCleanup(host: PluginHostProcess, processId: string): void {
    const handle = (host as unknown as { processes: Map<string, { status: string }> }).processes.get(processId)
    if (!handle) throw new Error(`test setup: handle ${processId} not found`)
    handle.status = 'crashed'
  }

  // ── TC15: 残留旧 child 的重建（disposeStaleProcess 主体）─────
  it('TC15: rebuild over residual stale child — kill + 摘监听 + 清索引/能力登记 + rpc 反注册后重建', async () => {
    const { host, rpc } = createHost()
    track(host)

    const crashes: Array<{ processId: string; pluginIds: string[]; error: string }> = []
    host.setCrashCallback((processId, pluginIds, error) => {
      crashes.push({ processId, pluginIds, error })
    })

    // 1. 首启 sandbox 进程（child A）并登记能力（登记随 dispose 清除是被断言面之一）
    host.setPluginCapabilityEnv('stale-test', { capabilities: ['network.http'] })
    const processId = await host.assignProcess('stale-test', 'sandbox')
    const childA = fakePluginChildren()[0]!
    const firstEnv = fakePluginFork.mock.calls[0]?.[2]?.env as Record<string, unknown> | undefined
    expect(firstEnv?.[fsGuard.ENV_ALLOWED_MODULES_KEY]).toBeDefined()

    // 2. 注入残留形态 → 重激活：复用分支不命中（status 非 active）→ createProcess
    //    → disposeStaleProcess 发现旧 child 并走完整清理
    markHandleCrashedWithoutCleanup(host, processId)
    const rebuilt = await host.assignProcess('stale-test', 'sandbox')

    // 3. 重建成功：同 processId、新 child 实例、handle active、反向索引指向新实例
    expect(rebuilt).toBe(processId)
    const childB = fakePluginChildren()[1]
    expect(childB).toBeDefined()
    expect(childB).not.toBe(childA)
    const handle = host.getProcessHandleById(processId)!
    expect(handle.status).toBe('active')
    expect(handle.pid).toBe(childB!.pid)
    expect(host.getProcessHandle('stale-test')!.processId).toBe(processId)

    // 4. 旧 child 已 kill，且监听在 kill 前已摘——kill 触发的 disconnect/exit 不误报 crash
    expect(childA.signalCode).not.toBeNull()
    expect(crashes).toHaveLength(0)

    // 5. 旧能力登记随 dispose 清除：重建 fork env 不复活旧放行清单（未重登记场景）
    const rebuiltEnv = fakePluginFork.mock.calls[1]?.[2]?.env as Record<string, unknown> | undefined
    expect(rebuiltEnv?.[fsGuard.ENV_ALLOWED_MODULES_KEY]).toBeUndefined()

    // 6. rpc 通道重建可用（dispose 反注册 + createProcess 重注册）
    await expect(rpc.invoke(processId, 'test.method', {})).resolves.toBeNull()
  })

  // ── TC16: 残留 child kill 抛错不阻塞重建 ─────────────────────
  it('TC16: stale child kill failure does not block rebuild', async () => {
    const { host } = createHost()
    track(host)

    const processId = await host.assignProcess('stale-kill-throw', 'sandbox')
    const childA = fakePluginChildren()[0]!
    // kill 失败形态（进程已被 OS 回收/权限不足）：disposeStaleProcess 的 catch 吞错继续
    vi.spyOn(childA, 'kill').mockImplementation(() => {
      throw new Error('process already reaped (EPERM)')
    })

    markHandleCrashedWithoutCleanup(host, processId)
    const rebuilt = await host.assignProcess('stale-kill-throw', 'sandbox')

    expect(rebuilt).toBe(processId)
    const handle = host.getProcessHandleById(processId)!
    expect(handle.status).toBe('active')
  })
})

// ══════════════════════════════════════════════════════════════════
// Plugin Hot Reload（合并自 test/plugin-hot-reload.test.ts）
// ══════════════════════════════════════════════════════════════════

function makeDescriptor(overrides: Partial<PluginDescriptor> = {}): PluginDescriptor {
  return {
    pluginId: 'test-plugin',
    version: '1.0.0',
    displayName: 'Test Plugin',
    description: '',
    main: 'index.js',
    activationEvents: ['onStartupFinished'],
    trustLevel: 'sandbox',
    status: 'UNLOADED',
    contributes: {},
    permissions: [],
    engines: { 'taiji': '*' },
    pluginPath: '/tmp/plugins/test-plugin/index.js',
    // 默认 built-in：热重载机制测试与激活锁（IF3）正交，锁只拦 external。
    source: 'built-in',
    extensionDependencies: [],
    ...overrides,
  }
}

/** Status change callback that captures calls */
function createStatusChangeCapture() {
  const calls: Array<{ pluginId: string; oldStatus: string; newStatus: string }> = []
  return {
    callback: (payload: { pluginId: string; oldStatus: string; newStatus: string }) => {
      calls.push(payload)
    },
    calls,
  }
}

/**
 * Create mock PluginHost that auto-replies to activate/deactivate messages.
 */
function createMockHost(
  activator: PluginActivator,
  replyType: 'activated' | 'deactivated' = 'activated',
): ActivatorHost {
  return {
    assignWorker: vi.fn((_pluginId: string, _trustLevel: 'trusted' | 'sandbox') =>
      Promise.resolve('worker-1'),
    ),
    loadPlugin: vi.fn((_workerId: string, _pluginPath: string) =>
      Promise.resolve(),
    ),
    getWorkerHandle: vi.fn((pluginId: string) => ({
      workerId: 'worker-1',
      postMessage: vi.fn((msg: unknown) => {
        const m = msg as { type: string; pluginId?: string }
        if (m.type === 'activate' || m.type === 'deactivate') {
          queueMicrotask(() => {
            activator.handleWorkerReply({
              // 回复类型必须与消息类型对应：真实 plugin-bootstrap 对 activate 回
              // activated、对 deactivate 回 deactivated（plugin-bootstrap.ts 的
              // post 调用）。旧 mock 对 deactivate 也回固定的 activated，单键匹配
              // 时代被掩盖；pendingReplies 复合键（D6）按 (pluginId, replyType)
              // 精确匹配后，deactivate 会永远等不到 deactivated 而假超时。
              // replyType 参数保留为 activate 回复的注入位（本文件全部用例传默认值）。
              type: m.type === 'activate' ? replyType : 'deactivated',
              pluginId: m.pluginId ?? pluginId,
            } as { type: 'activated' | 'deactivated'; pluginId: string })
          })
        }
      }),
    })),
    terminateWorker: vi.fn(() => Promise.resolve()),
  }
}

// ══════════════════════════════════════════════════════════════════
// Plugin Hot Reload Tests
// ══════════════════════════════════════════════════════════════════

describe('Plugin Hot Reload (fs.watch + Debounce)', () => {
  let activator: PluginActivator

  beforeEach(() => {
    vi.useFakeTimers()
    activator = new PluginActivator()
    mockWatcher.close.mockReset()
    getWatchCalls().length = 0
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // ── TC-5-01: File change triggers reload ─────────────────────
  it('file change triggers reload', async () => {
    const desc = makeDescriptor({ pluginId: 'ext-plugin' })
    activator.registerDescriptors([desc])

    const host = createMockHost(activator, 'activated')
    const statusCapture = createStatusChangeCapture()

    // Activate plugin first
    await activator.activatePlugin('ext-plugin', { type: 'onStartupFinished' }, host)
    expect(activator.getState('ext-plugin')).toBe('ACTIVE')

    // Start watching
    activator.watchAndReload(
      'ext-plugin',
      desc.pluginPath,
      'external',
      host,
      statusCapture.callback,
    )

    // Simulate file change
    const callback = getWatchCallback()
    expect(callback).toBeDefined()
    callback!('change', 'index.js')

    // Advance debounce (300ms)
    await vi.advanceTimersByTimeAsync(300)

    // Verify reload happened (deactivate + activate)
    expect(activator.getState('ext-plugin')).toBe('ACTIVE')

    // Status change should have been broadcast
    expect(statusCapture.calls.length).toBe(1)
    expect(statusCapture.calls[0].pluginId).toBe('ext-plugin')
    expect(statusCapture.calls[0].oldStatus).toBe('active')
    expect(statusCapture.calls[0].newStatus).toBe('active')
  })

  // ── TC-5-02: Debounce coalesces rapid changes ────────────────
  it('debounce: two rapid changes → only one reload', async () => {
    const desc = makeDescriptor({ pluginId: 'debounce-plugin' })
    activator.registerDescriptors([desc])

    const host = createMockHost(activator, 'activated')
    const statusCapture = createStatusChangeCapture()

    await activator.activatePlugin('debounce-plugin', { type: 'onStartupFinished' }, host)

    activator.watchAndReload(
      'debounce-plugin',
      desc.pluginPath,
      'external',
      host,
      statusCapture.callback,
    )

    const callback = getWatchCallback()!

    // Two rapid changes 50ms apart
    callback('change', 'a.js')
    await vi.advanceTimersByTimeAsync(50)
    callback('change', 'b.js')

    // Advance past debounce
    await vi.advanceTimersByTimeAsync(300)

    // Only one status change broadcast
    expect(statusCapture.calls.length).toBe(1)
  })

  // ── TC-5-03: Built-in exclusion ──────────────────────────────
  it('built-in plugins are excluded from watching', () => {
    const desc = makeDescriptor({
      pluginId: 'built-in-plugin',
      source: 'built-in',
    })
    activator.registerDescriptors([desc])

    const host = createMockHost(activator)
    const statusCapture = createStatusChangeCapture()

    activator.watchAndReload(
      'built-in-plugin',
      desc.pluginPath,
      'built-in' as PluginSource,
      host,
      statusCapture.callback,
    )

    // No watcher should be created
    expect(getWatchCalls().length).toBe(0)
  })

  // ── TC-5-04: Non-JS/TS files ignored ─────────────────────────
  it('non-JS/TS files are ignored', async () => {
    const desc = makeDescriptor({ pluginId: 'ignore-plugin' })
    activator.registerDescriptors([desc])

    const host = createMockHost(activator, 'activated')
    const statusCapture = createStatusChangeCapture()

    await activator.activatePlugin('ignore-plugin', { type: 'onStartupFinished' }, host)

    activator.watchAndReload(
      'ignore-plugin',
      desc.pluginPath,
      'external',
      host,
      statusCapture.callback,
    )

    const callback = getWatchCallback()!

    // Change .json file → should be ignored
    callback('change', 'package.json')
    await vi.advanceTimersByTimeAsync(500)

    expect(statusCapture.calls.length).toBe(0)

    // Change .js file → should trigger
    callback('change', 'index.js')
    await vi.advanceTimersByTimeAsync(500)

    expect(statusCapture.calls.length).toBe(1)
  })

  // ── TC-5-05: Stop watching ───────────────────────────────────
  it('stopWatching closes watcher and clears debounce timer', async () => {
    const desc = makeDescriptor({ pluginId: 'stop-plugin' })
    activator.registerDescriptors([desc])

    const host = createMockHost(activator, 'activated')
    const statusCapture = createStatusChangeCapture()

    await activator.activatePlugin('stop-plugin', { type: 'onStartupFinished' }, host)

    activator.watchAndReload(
      'stop-plugin',
      desc.pluginPath,
      'external',
      host,
      statusCapture.callback,
    )

    const callback = getWatchCallback()!

    // Trigger a change (starts debounce timer)
    callback('change', 'index.js')

    // Stop watching before debounce fires
    activator.stopWatching('stop-plugin')

    // Watcher should be closed
    expect(mockWatcher.close).toHaveBeenCalled()

    // Advance past debounce — should NOT trigger reload
    await vi.advanceTimersByTimeAsync(500)
    expect(statusCapture.calls.length).toBe(0)
  })

  // ── TC-5-06: Don't double-watch ──────────────────────────────
  it('watchAndReload does not create duplicate watchers', () => {
    const desc = makeDescriptor({ pluginId: 'dup-plugin' })
    activator.registerDescriptors([desc])

    const host = createMockHost(activator)
    const statusCapture = createStatusChangeCapture()

    // First call creates watcher
    activator.watchAndReload('dup-plugin', desc.pluginPath, 'external', host, statusCapture.callback)
    expect(getWatchCalls().length).toBe(1)

    // Second call should be no-op
    activator.watchAndReload('dup-plugin', desc.pluginPath, 'external', host, statusCapture.callback)
    expect(getWatchCalls().length).toBe(1)
  })

  // ── TC-5-07: stopAllWatchers ──────────────────────────────────
  it('stopAllWatchers closes all watchers', async () => {
    const desc1 = makeDescriptor({ pluginId: 'p1' })
    const desc2 = makeDescriptor({ pluginId: 'p2' })
    activator.registerDescriptors([desc1, desc2])

    const host = createMockHost(activator, 'activated')
    const statusCapture = createStatusChangeCapture()

    await activator.activatePlugin('p1', { type: 'onStartupFinished' }, host)
    await activator.activatePlugin('p2', { type: 'onStartupFinished' }, host)

    activator.watchAndReload('p1', desc1.pluginPath, 'external', host, statusCapture.callback)
    activator.watchAndReload('p2', desc2.pluginPath, 'external', host, statusCapture.callback)

    activator.stopAllWatchers()

    // Both watchers should be closed (2 calls total: p1 + p2)
    expect(mockWatcher.close).toHaveBeenCalledTimes(2)
  })

  // ── TC-5-08: Reload inactive plugin is no-op ─────────────────
  it('performReload skips inactive plugins', async () => {
    const desc = makeDescriptor({ pluginId: 'inactive-plugin' })
    activator.registerDescriptors([desc])

    const host = createMockHost(activator, 'activated')
    const statusCapture = createStatusChangeCapture()

    // Don't activate the plugin
    await activator.performReload('inactive-plugin', host, statusCapture.callback)

    // No status change
    expect(statusCapture.calls.length).toBe(0)
  })

  // ── TC-5-09: .ts files trigger reload ─────────────────────────
  it('.ts file changes trigger reload', async () => {
    const desc = makeDescriptor({ pluginId: 'ts-plugin' })
    activator.registerDescriptors([desc])

    const host = createMockHost(activator, 'activated')
    const statusCapture = createStatusChangeCapture()

    await activator.activatePlugin('ts-plugin', { type: 'onStartupFinished' }, host)

    activator.watchAndReload(
      'ts-plugin',
      desc.pluginPath,
      'external',
      host,
      statusCapture.callback,
    )

    const callback = getWatchCallback()!
    callback('change', 'module.ts')
    await vi.advanceTimersByTimeAsync(300)

    expect(statusCapture.calls.length).toBe(1)
  })
})

// ══════════════════════════════════════════════════════════════════
// U7/D5: performReload deactivate race timer 句柄清理
// 直接实例化 PluginHotReloader（不经 PluginActivator），隔离 hooks 内
// 全部 timer，使 vi.getTimerCount() 成为「race timer 是否残留」的精确判据：
// deactivate 胜出后 5s timer 应被 clearTimeout（修复前残留 1 个，到期空 reject）。
// ══════════════════════════════════════════════════════════════════
