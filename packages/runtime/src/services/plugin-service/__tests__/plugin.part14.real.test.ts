/** @real-impl src/services/plugin-service/api/agent-api.ts, src/services/plugin-service/api/commands-api.ts, src/services/plugin-service/api/commands-executor.ts, src/services/plugin-service/api/config-api.ts, src/services/plugin-service/api/session-api.ts, src/services/plugin-service/api/session-data-api.ts, src/services/plugin-service/api/storage-api.ts, src/services/plugin-service/api/ui-api.ts, src/services/plugin-service/api/workspace-api.ts, src/services/plugin-service/hook-pipeline.ts, src/services/plugin-service/installed-store.ts, src/services/plugin-service/plugin-entry-invalidation-dispatch.ts, src/services/plugin-service/plugin-fs-guard.ts, src/services/plugin-service/plugin-host-process.ts, src/services/plugin-service/plugin-host.ts, src/services/plugin-service/plugin-registry.ts, src/services/plugin-service/plugin-rpc-client.ts, src/services/plugin-service/plugin-rpc-server.ts, src/services/plugin-service/plugin-rpc-setup.ts, src/services/plugin-service/plugin-service.ts, src/services/plugin-service/plugin-storage.ts, src/services/plugin-service/plugin-types.ts, src/services/plugin-service/plugin-ui-snapshot-store.ts, src/services/plugin-service/session-data-store.ts, src/services/plugin-service/worker-stderr-collector.ts, src/services/ports/pi-engine.ts, src/utils/async/pending-tracker.ts */
/**
 * plugin part 14（gated 真实进程层，P5 落盘合并目标）。
 * 来源（同目录合并，相对路径不变）：
 *   - src/services/plugin-service/__tests__/plugin-disabled-registry.test.ts
 *   - src/services/plugin-service/__tests__/plugin-host-bundle.test.ts
 *   - src/services/plugin-service/__tests__/plugin-rpc-server.test.ts
 *   - src/services/plugin-service/__tests__/session-data-store-tombstone.test.ts
 *
 * 各源顶层语句（含顶层 hook / helper）收进以源文件基名命名的 describe 作用域（不跨来源外溢）；
 * 源节 describe 名逐字保留。源文件保持原位不删（清理由收尾任务统一做）。
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync, symlinkSync, existsSync, mkdtemp, readdirSync, rm } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi, afterAll } from 'vitest'
import { InstalledStore } from '../installed-store.js'
import { PluginRegistry } from '../plugin-registry.js'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../../test-guard/integration-gate.ts'
import { PendingTracker } from '../../../utils/async/pending-tracker.js'
import type { CommandRegistration } from '../api/commands-api.js'
import { executeCommand } from '../api/commands-executor.js'
import type { CommandExecutorDeps } from '../api/commands-executor.js'
import { HOOK_ANOMALY_WARN_EVERY, HookPipeline } from '../hook-pipeline.js'
import type { HookPipelineDeps } from '../hook-pipeline.js'
import { buildPluginCapabilityForkEnv } from '../plugin-fs-guard.js'
import { buildPluginHostChildEnv } from '../plugin-host-process.js'
import { pluginHostPiAgentDirEnv } from '../plugin-host.js'
import type { PluginHost } from '../plugin-host.js'
import { PluginRpcServer } from '../plugin-rpc-server.js'
import type { WorkerPort } from '../plugin-rpc-server.js'
import { PluginService } from '../plugin-service.js'
import { PluginRpcErrorCodes } from '../plugin-types.js'
import type { ToolEntry, HookEntry, HookContext, HookType, PluginDescriptor, IPluginServiceDeps, RpcResponse, SessionInfo } from '../plugin-types.js'
import { WORKER_STDERR_MAX_BYTES, createWorkerStderrCollector } from '../worker-stderr-collector.js'
import { PluginCapabilityConstants, resolveAllowedModules } from '@taiji/shared/plugin-capability-map'
import { getPiAgentDir, getSessionPluginDataPath, getSessionStoreDir } from '@taiji/shared/paths'
import { fork } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import assert from 'node:assert/strict'
import { promisify } from 'node:util'
import type { IPiEngine, IProcessManager, PiCommandInfo } from '../../ports/pi-engine.js'
import { createAgentApi, registerAgentRpcHandlers } from '../api/agent-api.js'
import type { AgentHandlers } from '../api/agent-api.js'
import { createConfigApi, registerConfigRpcHandlers } from '../api/config-api.js'
import type { ConfigHandlers } from '../api/config-api.js'
import { ActiveSessionResolver, SESSION_ACTIVATE_METHODS, SESSION_NOT_ACTIVE, SESSION_READ_METHODS, SESSION_READ_NOT_WIRED, SessionEventDispatch, createSessionApi, filterEntriesToActivePath, registerSessionRpcHandlers } from '../api/session-api.js'
import type { SessionHandlers, SessionReadDeps } from '../api/session-api.js'
import { createSessionDataApi, registerSessionDataRpcHandlers } from '../api/session-data-api.js'
import type { SessionDataHandlers } from '../api/session-data-api.js'
import { registerStorageRpcHandlers, storageHandlersFrom } from '../api/storage-api.js'
import { createUiApi, registerUiRpcHandlers, resetRuntimeUiExitsForTest } from '../api/ui-api.js'
import type { UiHandlers } from '../api/ui-api.js'
import { createWorkspaceApi, registerWorkspaceRpcHandlers } from '../api/workspace-api.js'
import type { WorkspaceHandlers } from '../api/workspace-api.js'
import { ENTRY_INVALIDATION_NOTIFY_METHOD, EntryInvalidationDispatch } from '../plugin-entry-invalidation-dispatch.js'
import { PluginRpcClient } from '../plugin-rpc-client.js'
import { registerAllRpcMethods } from '../plugin-rpc-setup.js'
import type { RpcSetupContext } from '../plugin-rpc-setup.js'
import { PluginStorage } from '../plugin-storage.js'
import { PluginUiSnapshotStore } from '../plugin-ui-snapshot-store.js'
import { SessionDataStore, clearRemovedSessionData, clearSessionDataTombstone, isSessionDataCleared } from '../session-data-store.js'

// ======================================================================
// ← src/services/plugin-service/__tests__/plugin-disabled-registry.test.ts
// ======================================================================

describe('plugin-disabled-registry', () => {
/**
 * U7 机制半边单测（startup-readiness 设计 §7.5 / D2；RL9 机制半边看守面）。
 *
 * 三态各有用例（验收场景 A8 的机制半边；设计 §4.2 RL9 看守）：
 * 1. 标记写入：recordDisabled → disabled.json 条目落盘（pluginId + reason + disabledAt）；
 * 2. 扫描跳过：PluginRegistry.scan 对 disabled.json 命中的插件目录整体跳过（不产
 *    descriptor = 不装载）；清单缺失/损坏按空表容错（禁用机制故障不阻断正常装载）。
 *    看守面覆盖三个扫描目录（全局 configDir/plugins / 项目级 .taiji/plugins /
 *    built-in 显式注入目录——禁用过滤在统一 entry 循环，三目录同一路径）；
 * 3. 卸载清理：recordUninstalled 同步清 installed.json 与 disabled.json 两份条目
 *    （对称语义——「禁用 → 卸载 → 重装同 id」路径上重装即正常装载，无残留标记）。
 *
 * 呈现半边（failed 屏 + business 断言 + A8 全链）归 u-m2（M2-5），不在此覆盖。
 * 测试框架：vitest；fixture 落 mkdtemp 临时目录（自建自删）。
 * 运行：cd packages/runtime && npx vitest run src/services/plugin-service/__tests__/plugin-disabled-registry.test.ts
 */

/** 最小合法 taiji 插件 package.json 内容（manifest v1）。 */
function pluginPackageJson(name: string): string {
  return JSON.stringify({
    name,
    version: '0.0.1',
    displayName: name,
    taijiPlugin: { manifestVersion: 1 },
  })
}

function makePluginDir(pluginsDir: string, pluginId: string): string {
  const dir = join(pluginsDir, pluginId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), pluginPackageJson(pluginId))
  writeFileSync(join(dir, 'index.js'), 'export {}')
  return dir
}

describe('InstalledStore disabled 标记（U7 三态之 1：标记写入）', () => {
  let dir: string
  let store: InstalledStore
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'u7-installed-'))
    store = new InstalledStore(dir)
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('recordDisabled → disabled.json 条目含 pluginId/reason/disabledAt', async () => {
    await store.recordDisabled('plug-a', 'manifest invalid: bad JSON')
    const raw = JSON.parse(readFileSync(store.disabledPath, 'utf-8')) as Record<string, { reason: string; disabledAt: string }>
    expect(raw['plug-a']).toBeDefined()
    expect(raw['plug-a'].reason).toBe('manifest invalid: bad JSON')
    expect(typeof raw['plug-a'].disabledAt).toBe('string')
  })

  it('clearDisabled（重新启用）→ 条目移除；不存在时 no-op 不抛', async () => {
    await store.recordDisabled('plug-a', 'r1')
    await store.clearDisabled('plug-a')
    expect(await store.loadDisabled()).toEqual({})
    await expect(store.clearDisabled('plug-a')).resolves.toBeUndefined()
  })

  it('loadDisabled 容错：损坏 JSON / 非对象形态 → 空表不抛', async () => {
    writeFileSync(store.disabledPath, '{not-json')
    expect(await store.loadDisabled()).toEqual({})
    writeFileSync(store.disabledPath, '[1,2]')
    expect(await store.loadDisabled()).toEqual({})
  })

  it('条目级容错（读侧同语义闭合）：形状不合条目被丢弃，clearDisabled no-op 不写盘', async () => {
    // 形状不合条目（如手工编辑成字符串值）：写侧视图不认 → clearDisabled 不触发
    // 写回，disabled.json 原样保留——不产生「scan 认 / enable 不认」的单侧认知。
    writeFileSync(store.disabledPath, JSON.stringify({ 'plug-bad': 'bad', 'plug-ok': { reason: 'r', disabledAt: '2026-10-31T00:00:00Z' } }))
    const before = readFileSync(store.disabledPath, 'utf-8')
    expect(await store.loadDisabled()).toEqual({ 'plug-ok': { reason: 'r', disabledAt: '2026-10-31T00:00:00Z' } })
    await store.clearDisabled('plug-bad')
    expect(readFileSync(store.disabledPath, 'utf-8')).toBe(before)
    await store.clearDisabled('plug-ok')
    expect(await store.loadDisabled()).toEqual({})
  })

  it('卸载清理（U7 三态之 3）：recordUninstalled 同步清 installed 与 disabled 两份条目', async () => {
    await store.recordInstalled('plug-a')
    await store.recordDisabled('plug-a', 'activation failed')
    await store.recordUninstalled('plug-a')
    expect(await store.load()).toEqual({})
    expect(await store.loadDisabled()).toEqual({})
    // 「禁用 → 卸载 → 重装同 id」：重装（recordInstalled）后无残留禁用标记
    await store.recordInstalled('plug-a')
    expect(await store.loadDisabled()).toEqual({})
  })
})

describe('PluginRegistry 扫描跳过（U7 三态之 2）', () => {
  let dir: string
  let configDir: string
  let pluginsDir: string
  let registry: PluginRegistry

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'u7-registry-'))
    configDir = join(dir, 'config')
    pluginsDir = join(configDir, 'plugins')
    registry = new PluginRegistry(join(dir, 'project'), configDir, join(dir, 'builtin'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('disabled.json 命中的插件目录被 scan 跳过，未禁插件照常装载', async () => {
    makePluginDir(pluginsDir, 'plug-disabled')
    makePluginDir(pluginsDir, 'plug-normal')
    writeFileSync(
      join(pluginsDir, 'disabled.json'),
      JSON.stringify({ 'plug-disabled': { reason: 'manifest invalid', disabledAt: '2026-10-31T00:00:00Z' } }),
    )
    const descriptors = await registry.scan()
    const ids = descriptors.map((d) => d.pluginId)
    expect(ids).not.toContain('plug-disabled')
    expect(ids).toContain('plug-normal')
  })

  it('项目级目录（<projectRoot>/.taiji/plugins）命中禁用键同样被跳过（三扫描目录同一路径）', async () => {
    // 禁用过滤位于统一 entry 循环（plugin-registry.ts scan 内 disabled.has(entry)
    // continue），对三个扫描目录同一路径生效——本用例看守项目级目录这一半，
    // 防重构把过滤挪进特定 source 分支后静默失真。
    const projectPluginsDir = join(dir, 'project', '.taiji', 'plugins')
    makePluginDir(projectPluginsDir, 'plug-proj-disabled')
    makePluginDir(projectPluginsDir, 'plug-proj-normal')
    // 禁用标记清单固定读全局 <pluginsConfigDir>/plugins/disabled.json（判定键 =
    // 目录名即 pluginId，跨目录生效）
    mkdirSync(pluginsDir, { recursive: true })
    writeFileSync(
      join(pluginsDir, 'disabled.json'),
      JSON.stringify({ 'plug-proj-disabled': { reason: 'r', disabledAt: '2026-10-31T00:00:00Z' } }),
    )
    const ids = (await registry.scan()).map((d) => d.pluginId)
    expect(ids).not.toContain('plug-proj-disabled')
    expect(ids).toContain('plug-proj-normal')
  })

  it('built-in 目录（显式注入路径）命中禁用键同样被跳过（三扫描目录同一路径）', async () => {
    makePluginDir(join(dir, 'builtin'), 'plug-builtin-disabled')
    mkdirSync(pluginsDir, { recursive: true })
    writeFileSync(
      join(pluginsDir, 'disabled.json'),
      JSON.stringify({ 'plug-builtin-disabled': { reason: 'r', disabledAt: '2026-10-31T00:00:00Z' } }),
    )
    const ids = (await registry.scan()).map((d) => d.pluginId)
    expect(ids).not.toContain('plug-builtin-disabled')
  })

  it('disabled.json 缺失（常态）→ 全部装载不受影响', async () => {
    makePluginDir(pluginsDir, 'plug-a')
    const descriptors = await registry.scan()
    expect(descriptors.map((d) => d.pluginId)).toContain('plug-a')
  })

  it('disabled.json 损坏 → 按空表容错（禁用机制故障不阻断正常装载）', async () => {
    makePluginDir(pluginsDir, 'plug-a')
    writeFileSync(join(pluginsDir, 'disabled.json'), '{broken')
    const descriptors = await registry.scan()
    expect(descriptors.map((d) => d.pluginId)).toContain('plug-a')
  })

  it('条目形状不合 → scan 不认该禁用键（读侧与 InstalledStore.loadDisabled 全同语义）', async () => {
    makePluginDir(pluginsDir, 'plug-bad')
    makePluginDir(pluginsDir, 'plug-ok')
    writeFileSync(
      join(pluginsDir, 'disabled.json'),
      JSON.stringify({
        'plug-bad': 'bad shape',
        'plug-ok': { reason: 'manifest invalid', disabledAt: '2026-10-31T00:00:00Z' },
      }),
    )
    const ids = (await registry.scan()).map((d) => d.pluginId)
    expect(ids).toContain('plug-bad') // 形状不合不入禁用集 → 不跳过
    expect(ids).not.toContain('plug-ok') // 合法条目照常跳过
  })

  it('禁用 → 重新启用（清条目）→ reload 后插件恢复装载', async () => {
    makePluginDir(pluginsDir, 'plug-a')
    writeFileSync(
      join(pluginsDir, 'disabled.json'),
      JSON.stringify({ 'plug-a': { reason: 'r', disabledAt: '2026-10-31T00:00:00Z' } }),
    )
    expect((await registry.scan()).map((d) => d.pluginId)).not.toContain('plug-a')
    // 重新启用 = 清条目（InstalledStore.clearDisabled）
    const store = new InstalledStore(pluginsDir)
    await store.clearDisabled('plug-a')
    expect((await registry.reload()).map((d) => d.pluginId)).toContain('plug-a')
  })
})

})

// ======================================================================
// ← src/services/plugin-service/__tests__/plugin-host-bundle.test.ts
// ======================================================================

describe('plugin-host-bundle', () => {

// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← src/services/plugin-service/__tests__/plugin-esm-loader.test.ts
// ======================================================================

const __dirname = dirname(fileURLToPath(import.meta.url))

const LOADER_PATH = join(__dirname, '..', 'plugin-esm-loader.cjs')

const FIXTURE_PATH = join(__dirname, 'fixtures', 'esm-loader-fixture.cjs')


/** 门控组真 fork 冒烟的内部超时（fork + --import + 真实 import 链的 CI 负载余量）。 */
const TIMEOUT_MS = 15_000


const nodeRequire = createRequire(import.meta.url)

/** 黑名单 SSOT（loader 与 plugin-sandbox.ts 共消费同一份，此处经真实 require 读取）。 */
const BLOCKED_BUILTINS = (
  nodeRequire(join(__dirname, '..', 'plugin-blocked-builtins.cjs')) as { BLOCKED_BUILTINS: string[] }
).BLOCKED_BUILTINS


// ── in-process 装载 loader 本体 ────────────────────────────────────

type LoaderNextResolve = (
  specifier: string,
  context: { parentURL?: string },
) => Promise<{ url: string }>


interface LoaderHooks { // oe-exempt:20261024:framework:测试内契约类型——单实现常态
  initialize(): void
  resolve(
    specifier: string,
    context: { parentURL?: string },
    nextResolve: LoaderNextResolve,
  ): Promise<{ url: string }>
}


/** CJS 模块工厂签名（vm.compileFunction 的返回值按调用形状定型，避免落到 Function/any）。 */
type CjsModuleFactory = (
  module: { exports: unknown },
  exports: unknown,
  require: (id: string) => unknown,
  filename: string,
  dirname: string,
) => void


/**
 * 装载 loader 源码并返回其 hooks（initialize / resolve）。
 *
 * node:vm + 桩 require：`register` 打成 no-op——直接 require 本模块会在 vitest 进程
 * 注册 ESM hook（self-register 污染 vitest 的 ESM loader）；其余 require
 * （node:url / node:path / node:fs / 黑名单 SSOT / fs-guard）走真实实现，loader 源码
 * 零改动执行（provider-plugin-access D3：fs-guard 为能力放行与只读代理的真实现，
 * 同目录真实文件，无副作用直至 configure）。
 */
function loadLoaderHooks(): LoaderHooks {
  const src = readFileSync(LOADER_PATH, 'utf-8')
  const stubRequire = (id: string): unknown => {
    switch (id) {
      case 'node:module':
        return { register: () => ({}) }
      case 'node:url':
        return { pathToFileURL, fileURLToPath }
      case 'node:path':
        return nodeRequire('node:path')
      case 'node:fs':
        return { realpathSync }
      case './plugin-blocked-builtins.cjs':
        // 基线 + computeBlockedBuiltins 都来自真实 .cjs（D3 后 loader initialize 依赖
        // 放行计算函数；黑名单数据语义 = 真实基线，与本文件顶部真实 require 读取一致）
        return nodeRequire(join(__dirname, '..', 'plugin-blocked-builtins.cjs'))
      case './plugin-fs-guard.cjs':
        return nodeRequire(join(__dirname, '..', 'plugin-fs-guard.cjs'))
      default:
        throw new Error(`plugin-esm-loader.cjs 出现未预期的 require('${id}')（依赖集变化须同步本桩）`)
    }
  }
  const moduleObj: { exports: unknown } = { exports: undefined }
  const factory = vm.compileFunction(
    src,
    ['module', 'exports', 'require', '__filename', '__dirname'],
    { filename: LOADER_PATH },
  ) as unknown as CjsModuleFactory
  factory(moduleObj, moduleObj.exports, stubRequire, LOADER_PATH, dirname(LOADER_PATH))
  const hooks = moduleObj.exports as { initialize?: unknown; resolve?: unknown }
  if (typeof hooks.initialize !== 'function' || typeof hooks.resolve !== 'function') {
    throw new Error('plugin-esm-loader.cjs 未导出 initialize/resolve hooks（先赋值后 self-register 契约被破坏）')
  }
  return moduleObj.exports as unknown as LoaderHooks
}


interface RejectedError {
  code?: string
  message: string
}


/** 捕获 resolve 的拒绝原因（带 code 字段的 Error）；未拒绝即失败。 */
async function rejectReason(run: () => Promise<unknown>): Promise<RejectedError> {
  try {
    await run()
  } catch (e: unknown) {
    const err = e as { code?: unknown; message?: unknown }
    return {
      code: typeof err.code === 'string' ? err.code : undefined,
      message: String(err.message),
    }
  }
  throw new Error('expected resolve to reject, but it resolved')
}


// ── 门控组：真实 fork + --import + 真实 ESM import 的端到端冒烟 ──────
// 「代码 + OS 组合行为」（Node 真调 hook、错误真冒泡成 import 失败）无完成信号可等，
// 本地默认跳过；拦截决策本身已由上方 in-process 组逐条覆盖。

interface ImportResult {
  label: string
  ok: boolean
  error?: string
}


/** 收集 fork 子进程的 results 消息（含超时保护） */
function collectResults(child: ChildProcess): Promise<ImportResult[]> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('fixture did not respond in time'))
    }, TIMEOUT_MS)
    child.on('message', (msg: unknown) => {
      const m = msg as { type?: string; results?: ImportResult[] }
      if (m?.type === 'results') {
        clearTimeout(timer)
        resolve(m.results ?? [])
      }
    })
    child.on('exit', (code: number | null) => {
      if (code !== 0) {
        clearTimeout(timer)
        reject(new Error(`fixture exited with code ${code}`))
      }
    })
    child.on('error', (err: Error) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}


function spawnFixture(env: Record<string, string | undefined>): ChildProcess {
  return fork(FIXTURE_PATH, [], {
    execArgv: ['--import', LOADER_PATH],
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
}


async function runImports(
  env: Record<string, string | undefined>,
  items: Array<{ label: string; url: string }>,
): Promise<ImportResult[]> {
  const child = spawnFixture(env)
  const resultsPromise = collectResults(child)
  child.send({ type: 'run', items })
  return resultsPromise
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-esm-loader', () => {
describe('plugin-esm-loader 拦截逻辑（in-process：loader 本体）', () => {
  let pluginDir: string
  let loader: LoaderHooks
  let outsideUrl: string

  /** 插件目录内文件的 file URL（initialize 已把 sandboxDir 规范化到 realpath，两侧同源）。 */
  function insideUrl(name: string): string {
    return pathToFileURL(join(pluginDir, name)).href
  }

  /** Node 原生 resolver 替身：按预定 url 返回（被测物是 hook 决策，不是 Node 的解析）。 */
  function nextResolveTo(url: string): LoaderNextResolve {
    return async () => ({ url })
  }

  /** 计数型 resolver 替身（断言某分支是否真的走了 nextResolve）。 */
  function countingNextResolve(url: string): { next: LoaderNextResolve; calls: () => number } {
    let calls = 0
    return {
      next: async () => {
        calls++
        return { url }
      },
      calls: () => calls,
    }
  }

  beforeEach(() => {
    // realpath：macOS tmpdir 是 /var → /private/var symlink，initialize 内部会规范化，
    // 测试侧不同源则 isInsideSandbox 的 startsWith 恒失配
    pluginDir = realpathSync(mkdtempSync(join(tmpdir(), 'esm-loader-unit-')))
    outsideUrl = pathToFileURL(join(dirname(pluginDir), 'outside.mjs')).href
    loader = loadLoaderHooks()
    process.env.TAIJI_PLUGIN_SANDBOX_DIR = pluginDir
    loader.initialize()
  })

  afterEach(() => {
    delete process.env.TAIJI_PLUGIN_SANDBOX_DIR
    rmSync(pluginDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('initialize: env 缺失 → fail-closed throw（沙箱进程启动即失败，显式暴露 wiring 配置问题）', () => {
    delete process.env.TAIJI_PLUGIN_SANDBOX_DIR
    expect(() => loadLoaderHooks().initialize()).toThrow(/TAIJI_PLUGIN_SANDBOX_DIR/)
  })

  it('TC1: node: 前缀黑名单内置被拦截（逐条遍历 SSOT 黑名单 → PERMISSION_DENIED，且不触达 resolver）', async () => {
    for (const name of BLOCKED_BUILTINS) {
      const specifier = `node:${name}`
      const counter = countingNextResolve(specifier)
      const err = await rejectReason(() => loader.resolve(specifier, { parentURL: insideUrl('a.mjs') }, counter.next))
      expect(err.code, specifier).toBe('PERMISSION_DENIED')
      expect(err.message, specifier).toContain(`import('${specifier}') is blocked`)
      // 黑名单先于解析短路：被拦的 import 根本不应走到 Node resolver
      expect(counter.calls(), specifier).toBe(0)
    }
  })

  it('TC5: 裸内置名被拦截（无 node: 前缀，ESM 中 "fs" 等形态）', async () => {
    for (const name of ['fs', 'child_process', 'worker_threads', 'module']) {
      const err = await rejectReason(() => loader.resolve(name, { parentURL: insideUrl('a.mjs') }, nextResolveTo(name)))
      expect(err.code, name).toBe('PERMISSION_DENIED')
      expect(err.message, name).toContain(`import('${name}') is blocked`)
    }
  })

  it('TC2: 安全内置模块放行（node:path / node:util 过黑名单后按 node: scheme 解析结果放行）', async () => {
    for (const specifier of ['node:path', 'node:util']) {
      const result = await loader.resolve(specifier, { parentURL: insideUrl('a.mjs') }, nextResolveTo(specifier))
      expect(result.url).toBe(specifier)
    }
  })

  it('TC3: 相对路径出界被拦截（解析结果不在 pluginDir 内 → PERMISSION_DENIED）', async () => {
    const err = await rejectReason(() =>
      loader.resolve('../outside.mjs', { parentURL: insideUrl('a.mjs') }, nextResolveTo(outsideUrl)),
    )
    expect(err.code).toBe('PERMISSION_DENIED')
    expect(err.message).toContain("import('../outside.mjs') resolves outside plugin directory")
  })

  it('TC4: pluginDir 内相对 import 放行', async () => {
    const target = insideUrl('good.mjs')
    const result = await loader.resolve('./good.mjs', { parentURL: insideUrl('a.mjs') }, nextResolveTo(target))
    expect(result.url).toBe(target)
  })

  it('TC4b: pluginDir 内绝对路径 import 放行（路径类分支的绝对形态）', async () => {
    const target = insideUrl('abs.mjs')
    const result = await loader.resolve(join(pluginDir, 'abs.mjs'), { parentURL: insideUrl('a.mjs') }, nextResolveTo(target))
    expect(result.url).toBe(target)
  })

  it('TC9: 非 file:// 非 npm 裸名的 scheme 一律拦截（data: / blob: / http: 逃逸向量，MF-1）', async () => {
    const specifiers = [
      'data:text/javascript,export const x=1',
      'blob:https://example.com/uuid',
      'http://evil.example.com/mod.mjs',
    ]
    for (const specifier of specifiers) {
      const err = await rejectReason(() => loader.resolve(specifier, { parentURL: insideUrl('a.mjs') }, nextResolveTo(specifier)))
      expect(err.code, specifier).toBe('PERMISSION_DENIED')
      expect(err.message, specifier).toContain('blocked scheme')
    }
  })

  it('S1-W3: 裸 npm 名解析出界被拦截（node_modules 向上遍历命中沙箱外副本）', async () => {
    const err = await rejectReason(() =>
      loader.resolve('evil-dep', { parentURL: insideUrl('a.mjs') }, nextResolveTo(outsideUrl)),
    )
    expect(err.code).toBe('PERMISSION_DENIED')
    expect(err.message).toContain('resolves outside plugin directory')
  })

  it('S1-W3 正例: 裸 npm 名解析落在 pluginDir 内放行', async () => {
    const target = insideUrl('node_modules/dep/index.js')
    const result = await loader.resolve('dep', { parentURL: insideUrl('a.mjs') }, nextResolveTo(target))
    expect(result.url).toBe(target)
  })

  it('非插件代码一律放行（parentURL 在沙箱外：bootstrap / loader 自身不经拦截）', async () => {
    const counter = countingNextResolve('node:fs')
    const result = await loader.resolve('node:fs', { parentURL: outsideUrl }, counter.next)
    expect(result.url).toBe('node:fs')
    expect(counter.calls()).toBe(1)
  })
})
describe('plugin-esm-loader 源文件结构（打包验证的源层检查）', () => {
  it('TC7: hooks 导出 + self-register + realpath 规范化', () => {
    // 对应 TC7（打包验证的源文件层检查）：hooks 先赋值后 self-register 是
    // resolve 生效的前提，realpath 规范化修复 macOS /var→/private/var 失配。
    // 不 require 该模块（self-register 会污染 vitest 的 ESM loader），读源断言。
    // provider-plugin-access D3：导出面含 load hook（fs 只读代理 sentinel 短路）。
    const src = readFileSync(LOADER_PATH, 'utf-8')
    expect(src).toContain('module.exports = { initialize, resolve, load }')
    expect(src).toContain('register(pathToFileURL(__filename).href)')
    expect(src).toContain('realpathSync')
  })
})
describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `plugin-esm-loader 端到端冒烟（真实 fork + --import + 真实 ESM import）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
    let pluginDir = ''

    afterEach(() => {
      if (pluginDir) rmSync(pluginDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })

    it('TC1-e2e: 真实 ESM import node:fs 被 loader 拦截（PERMISSION_DENIED 冒泡为 import 失败）', async () => {
      pluginDir = mkdtempSync(join(tmpdir(), 'esm-loader-plugin-'))
      // 插件测试文件（pluginDir 内）：内部 import 触发 loader 拦截
      writeFileSync(join(pluginDir, 'bad-builtin.mjs'), "import 'node:fs'\n")
      const results = await runImports({ TAIJI_PLUGIN_SANDBOX_DIR: pluginDir }, [
        { label: 'bad-builtin', url: pathToFileURL(join(pluginDir, 'bad-builtin.mjs')).href },
      ])
      expect(results[0].ok).toBe(false)
      expect(results[0].error).toContain('PERMISSION_DENIED')
    }, TIMEOUT_MS)
  },
)
});

// ======================================================================
// ← src/services/plugin-service/__tests__/plugin-host-process.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-host-process', () => {
// ════════════════ 来源: build-plugin-host-child-env.test.ts ════════════════
describe('build-plugin-host-child-env', () => {
  /**
   * buildPluginHostChildEnv 出站接线单测（U4-B6，docs/architecture/env-propagation-boundary.md §5-U4/D6）。
   *
   * 覆盖验收断言点：{...process.env} 全量拷贝拓扑不动——除 deny 两键与既有
   * ELECTRON_RUN_AS_NODE=1 注入外，输出键集合与输入完全一致（含非白名单任意键）；
   * 不 mutate 输入对象（R1）。纯函数 DI 注入污染记录，不读写真实 process.env（R3）。
   *
   * 运行：cd packages/runtime && npx vitest run src/services/plugin-service/__tests__/build-plugin-host-child-env.test.ts
   */

  /** 混合形态父 env：正常键 + 非白名单任意键 + deny 两键 + undefined 值。 */
  function createPollutedParentEnv(): NodeJS.ProcessEnv {
    return {
      PATH: '/usr/bin:/bin',
      HOME: '/Users/tester',
      // trusted/sandbox 插件兼容性依赖全量拷贝：非白名单键也必须跟随（D6）
      SOME_PLUGIN_CUSTOM_VAR: 'keep-me',
      TAIJI_AGENT_PACKAGED: '1',
      TAIJI_RUNTIME_TOKEN: 'secret-token',
      EMPTY_VALUED: '',
    }
  }

  describe('buildPluginHostChildEnv（U4/D6 只做增量叠加）', () => {
    it('拷贝拓扑不变：除 deny 两键外键集合一致；ELECTRON_RUN_AS_NODE=1 注入', () => {
      const parent = createPollutedParentEnv()
      const out = buildPluginHostChildEnv(parent)

      expect(out.TAIJI_AGENT_PACKAGED).toBeUndefined()
      expect(out.TAIJI_RUNTIME_TOKEN).toBeUndefined()
      // 拷贝拓扑断言：输出 = 输入 − deny 两键 + ELECTRON_RUN_AS_NODE
      const expectedKeys = new Set([
        ...Object.keys(parent).filter((k) => k !== 'TAIJI_AGENT_PACKAGED' && k !== 'TAIJI_RUNTIME_TOKEN'),
        'ELECTRON_RUN_AS_NODE',
      ])
      expect(new Set(Object.keys(out))).toEqual(expectedKeys)

      expect(out.ELECTRON_RUN_AS_NODE).toBe('1')
      expect(out.SOME_PLUGIN_CUSTOM_VAR).toBe('keep-me')
      expect(out.EMPTY_VALUED).toBe('')
    })

    it('deny 键剔除 + 沙箱变量可后续注入（caller 现行赋值路径不被阻断）', () => {
      const out = buildPluginHostChildEnv(createPollutedParentEnv())
      // caller 在返回值上继续赋值 sandbox 目录（createProcess 现行代码形状），类型上必须可行
      out.TAIJI_PLUGIN_SANDBOX_DIR = '/plugins/foo'
      expect(out.TAIJI_PLUGIN_SANDBOX_DIR).toBe('/plugins/foo')
    })

    it('不 mutate 父 env 对象（R1：副本上删，绝不改写输入）', () => {
      const parent = createPollutedParentEnv()
      const snapshot = { ...parent }

      buildPluginHostChildEnv(parent)

      expect(parent).toEqual(snapshot)
    })
  })

  // ════════════════ 来源: plugin-host-agent-dir-env.test.ts ════════════════
  /**
   * pluginHostPiAgentDirEnv 单测（dmg-r1-12：scheduler-manager 插件不再相对路径直引
   * shared paths.ts 的 env 缺省形态，改经 env 契约键 PI_CODING_AGENT_DIR 取值）。
   *
   * 覆盖验收断言点：
   *   ① 键名与 shared 登记一致（SPAWN_ENV_FORWARD_REFERENCE 的 PI_CODING_AGENT_DIR 条目）；
   *   ② 值 = shared getPiAgentDir() 现算结果（fork 与 Worker 两宿主同源同值的单一来源）；
   *   ③ 父 env 的 ambient 同名键被覆盖（宿主 shell 泄漏的系统 pi 目录不得让插件读到错位置）。
   */
  describe('pluginHostPiAgentDirEnv（PI_CODING_AGENT_DIR 权威注入）', () => {
    it('键名 = PI_CODING_AGENT_DIR，值 = shared getPiAgentDir() 现算结果', () => {
      const env = pluginHostPiAgentDirEnv()

      expect(Object.keys(env)).toEqual(['PI_CODING_AGENT_DIR'])
      expect(env.PI_CODING_AGENT_DIR).toBe(getPiAgentDir())
    })

    it('权威值后置于父 env 的 ambient 同名键（宿主 shell 泄漏不生效）', () => {
      const parent: NodeJS.ProcessEnv = {
        PATH: '/usr/bin:/bin',
        HOME: '/Users/tester',
        // 宿主 shell 泄漏形态：指向系统 pi 的 ~/.pi/agent（错误目录）
        PI_CODING_AGENT_DIR: '/Users/tester/.pi/agent',
      }

      // fork 路径：buildPluginHostChildEnv 的 extras 后置于父 env 拷贝之上
      const forked = {
        ...buildPluginHostChildEnv(parent),
        ...pluginHostPiAgentDirEnv(),
      }
      // Worker 路径：spread 父 env 后再覆盖（new Worker 的 env 是整体替换语义）
      const worked = { ...parent, ...pluginHostPiAgentDirEnv() }

      expect(forked.PI_CODING_AGENT_DIR).toBe(getPiAgentDir())
      expect(worked.PI_CODING_AGENT_DIR).toBe(getPiAgentDir())
      expect(forked.PI_CODING_AGENT_DIR).not.toBe('/Users/tester/.pi/agent')
      // 其余父 env 键在两条路径都保持拷贝（ Worker 的 env 替换语义要求 spread 父 env）
      expect(forked.PATH).toBe('/usr/bin:/bin')
      expect(worked.PATH).toBe('/usr/bin:/bin')
    })
  })
});
// ════════════════ 来源: plugin-esm-loader.test.ts ════════════════
describe('plugin-esm-loader', () => {
  /**
   * plugin-esm-loader 能力放行测试（provider-plugin-access D3 / P-perm，任务书 u-capability）。
   *
   * 分层（对齐 src/services/plugin-service/__tests__/plugin-esm-loader.test.ts 的拆分纪律）：
   * - 默认组（本文件主体）= in-process：vm 装载 loader 真源断言放行决策（黑名单过滤 /
   *   fs sentinel 改写 / 永久封禁免疫 / env 解码 fail-closed）；直测 plugin-fs-guard.cjs
   *   的只读导出子集代理与 readPaths 路径检查（含符号链接绕过）；宿主侧 fork env 编码
   *   （buildPluginCapabilityForkEnv / buildPluginHostChildEnv）。
   * - 门控组（TAIJI_TEST_INTEGRATION）= 真实 fork + 真实 loader + 真实 fs 的 P-perm 四
   *   fixture 实测：声明内读成功 / 声明外读拒（含符号链接）/ os.homedir 免声明可用 /
   *   五类写操作变体全拒。断言本质 = loader hook + fs 代理在真实子进程链路下的组合行为，
   *   无进程内完成信号可等，本地默认跳过（e2e-map 规则按 on-diff 触发）。
   *
   * fixture 源文件在 test/plugin-perm-fixtures/（模板），测试复制到 mkdtemp 的 pluginDir
   * 内执行——parentURL 必须在 sandbox 内才触发 loader 拦截；写删目标全部 mkdtempSync 自建自删，
   * 不触碰真实数据目录（HOME 注入 tmp 假家目录，readPaths 家目录相对语义同步被测）。
   *
   * 运行：cd packages/runtime && npx vitest run test/plugin-esm-loader.test.ts
   */

  const __dirname = dirname(fileURLToPath(import.meta.url))
  const LOADER_PATH = join(__dirname, '../plugin-esm-loader.cjs')
  const GUARD_PATH = join(__dirname, '../plugin-fs-guard.cjs')
  const PERM_FIXTURES_DIR = join(__dirname, '../../../../test/plugin-perm-fixtures')
  const TIMEOUT_MS = 15_000

  const nodeRequire = createRequire(import.meta.url)
  const fsGuard = nodeRequire(GUARD_PATH) as {
    ENV_ALLOWED_MODULES_KEY: string
    ENV_READ_PATHS_KEY: string
    configure(options: { readPaths?: unknown }): void
    inlineReadBases(): string[]
    proxyExportNames(target: string): string[]
    buildProxyModuleSource(target: string): string
    buildProxyObject(target: string, realFs: typeof import('node:fs')): Record<string, unknown>
    parseStringArrayEnv(raw: unknown): string[]
  }

  /** network.http 的放行模块集（D3 表；词表漂移由 sandbox-escape SSOT 对账断言抓住） */
  const NETWORK_HTTP_MODULES = ['http', 'https', 'net', 'dns', 'tls']
  const FS_READ_MODULES = ['fs', 'fs/promises']

  // ── in-process：装载 loader 本体（vm + 桩 require，register 打桩防 ESM hook 污染）──

  type LoaderNextResolve = (
    specifier: string,
    context: { parentURL?: string },
  ) => Promise<{ url: string }>

  interface LoaderLoadResult { // oe-exempt:20261024:framework:测试内契约类型——loader 行为探针单实现常态
    format?: string
    source?: string
    shortCircuit?: boolean
    url?: string
  }

  interface LoaderHooks { // oe-exempt:20261024:framework:测试内契约类型——loader 行为探针单实现常态
    initialize(): void
    resolve(
      specifier: string,
      context: { parentURL?: string },
      nextResolve: LoaderNextResolve,
    ): Promise<{ url: string; shortCircuit?: boolean }>
    load(url: string, context: Record<string, unknown>, nextLoad: () => Promise<LoaderLoadResult>): Promise<LoaderLoadResult>
  }

  type CjsModuleFactory = (
    module: { exports: unknown },
    exports: unknown,
    require: (id: string) => unknown,
    filename: string,
    dirname: string,
  ) => void

  /**
   * 装载 loader 源码并返回其 hooks（initialize / resolve / load）。
   * register 打成 no-op（不在 vitest 进程注册 ESM hook）；blocked-builtins 与
   * fs-guard 走同目录真实 require（被测物包含它们的真实数据/行为）。
   */
  function loadLoaderHooks(): LoaderHooks {
    const src = readFileSync(LOADER_PATH, 'utf-8')
    const stubRequire = (id: string): unknown => {
      switch (id) {
        case 'node:module':
          return { register: () => ({}) }
        case 'node:url':
          return { pathToFileURL, fileURLToPath }
        case 'node:path':
          return nodeRequire('node:path')
        case 'node:fs':
          return { realpathSync }
        case './plugin-blocked-builtins.cjs':
          return nodeRequire(join(__dirname, '../plugin-blocked-builtins.cjs'))
        case './plugin-fs-guard.cjs':
          return fsGuard
        default:
          throw new Error(`plugin-esm-loader.cjs 出现未预期的 require('${id}')（依赖集变化须同步本桩）`)
      }
    }
    const moduleObj: { exports: unknown } = { exports: undefined }
    const factory = vm.compileFunction(
      src,
      ['module', 'exports', 'require', '__filename', '__dirname'],
      { filename: LOADER_PATH },
    ) as unknown as CjsModuleFactory
    factory(moduleObj, moduleObj.exports, stubRequire, LOADER_PATH, dirname(LOADER_PATH))
    const hooks = moduleObj.exports as Record<string, unknown>
    if (
      typeof hooks.initialize !== 'function' ||
      typeof hooks.resolve !== 'function' ||
      typeof hooks.load !== 'function'
    ) {
      throw new Error('plugin-esm-loader.cjs 未导出 initialize/resolve/load hooks（先赋值后 self-register 契约被破坏）')
    }
    return moduleObj.exports as unknown as LoaderHooks
  }

  async function rejectReason(run: () => Promise<unknown>): Promise<{ code?: string; message: string }> {
    try {
      await run()
    } catch (e: unknown) {
      const err = e as { code?: unknown; message?: unknown }
      return { code: typeof err.code === 'string' ? err.code : undefined, message: String(err.message) }
    }
    throw new Error('expected resolve to reject, but it resolved')
  }

  describe('plugin-esm-loader 能力放行决策（in-process：loader 本体，D3）', () => {
    let pluginDir = ''
    let loader: LoaderHooks

    const insideUrl = (name: string): string => pathToFileURL(join(pluginDir, name)).href
    const nextResolveTo = (url: string): LoaderNextResolve => async () => ({ url })
    const countingNextResolve = (url: string): { next: LoaderNextResolve; calls: () => number } => {
      let calls = 0
      return {
        next: async () => {
          calls++
          return { url }
        },
        calls: () => calls,
      }
    }

    beforeEach(() => {
      pluginDir = realpathSync(mkdtempSync(join(tmpdir(), 'esm-loader-perm-')))
      loader = loadLoaderHooks()
      process.env.TAIJI_PLUGIN_SANDBOX_DIR = pluginDir
    })

    afterEach(() => {
      delete process.env.TAIJI_PLUGIN_SANDBOX_DIR
      delete process.env.TAIJI_PLUGIN_ALLOWED_MODULES
      delete process.env.TAIJI_PLUGIN_READ_PATHS
      rmSync(pluginDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })

    function initializeWith(allowed: string[], readPaths: string[] = []): void {
      process.env.TAIJI_PLUGIN_ALLOWED_MODULES = JSON.stringify(allowed)
      process.env.TAIJI_PLUGIN_READ_PATHS = JSON.stringify(readPaths)
      loader.initialize()
    }

    it('CAP1: 无放行清单（env 缺省）= 基线全拦——fs 与 http 都拒，向后兼容 fail-closed', async () => {
      loader.initialize()
      for (const specifier of ['node:fs', 'node:http', 'node:child_process']) {
        const err = await rejectReason(() => loader.resolve(specifier, { parentURL: insideUrl('a.mjs') }, nextResolveTo(specifier)))
        expect(err.code, specifier).toBe('PERMISSION_DENIED')
        expect(err.message, specifier).toContain(`import('${specifier}') is blocked`)
      }
    })

    it('CAP2: 放行 network.http 集——https 放行、node:vm 仍拒（永久封禁）、fs 未声明仍拒', async () => {
      initializeWith(NETWORK_HTTP_MODULES)
      const httpsResult = await loader.resolve('node:https', { parentURL: insideUrl('a.mjs') }, nextResolveTo('node:https'))
      expect(httpsResult.url).toBe('node:https')

      // 新增断言（设计 §4）：放行 network.http 后 import node:vm 仍被拒
      const counter = countingNextResolve('node:vm')
      const vmErr = await rejectReason(() => loader.resolve('node:vm', { parentURL: insideUrl('a.mjs') }, counter.next))
      expect(vmErr.code).toBe('PERMISSION_DENIED')
      expect(vmErr.message).toContain("import('node:vm') is blocked")
      // 黑名单先于解析短路
      expect(counter.calls()).toBe(0)

      const fsErr = await rejectReason(() => loader.resolve('node:fs', { parentURL: insideUrl('a.mjs') }, nextResolveTo('node:fs')))
      expect(fsErr.code).toBe('PERMISSION_DENIED')
    })

    it('CAP3: 放行 fs 系——resolve 改写为只读代理 sentinel（shortCircuit），promises 同面', async () => {
      initializeWith([...FS_READ_MODULES])
      for (const name of FS_READ_MODULES) {
        const result = await loader.resolve(name, { parentURL: insideUrl('a.mjs') }, nextResolveTo(name))
        expect(result.url, name).toBe(`taiji-readonly-fs:${name}`)
        expect(result.shortCircuit, name).toBe(true)
        // node: 前缀形态同面
        const prefixed = await loader.resolve(`node:${name}`, { parentURL: insideUrl('a.mjs') }, nextResolveTo(`node:${name}`))
        expect(prefixed.url, `node:${name}`).toBe(`taiji-readonly-fs:${name}`)
      }
    })

    it('CAP4: allowed 注入永久封禁名（vm）不生效——computeBlockedBuiltins 免疫在 loader 面成立', async () => {
      initializeWith(['vm', ...NETWORK_HTTP_MODULES])
      const vmErr = await rejectReason(() => loader.resolve('node:vm', { parentURL: insideUrl('a.mjs') }, nextResolveTo('node:vm')))
      expect(vmErr.code).toBe('PERMISSION_DENIED')
      // 同一 env 下 https 照常放行（免疫只针对封禁项，不误伤）
      const httpsResult = await loader.resolve('node:https', { parentURL: insideUrl('a.mjs') }, nextResolveTo('node:https'))
      expect(httpsResult.url).toBe('node:https')
    })

    it('CAP5: env 非法 JSON → 空放行（基线全拦，解码 fail-closed）', async () => {
      process.env.TAIJI_PLUGIN_SANDBOX_DIR = pluginDir
      process.env.TAIJI_PLUGIN_ALLOWED_MODULES = 'not-json{{'
      loader.initialize()
      const err = await rejectReason(() => loader.resolve('node:http', { parentURL: insideUrl('a.mjs') }, nextResolveTo('node:http')))
      expect(err.code).toBe('PERMISSION_DENIED')
    })

    it('CAP6: os 免声明可用（D3 移出基线）——无任何放行声明时 node:os 放行', async () => {
      loader.initialize()
      const result = await loader.resolve('node:os', { parentURL: insideUrl('a.mjs') }, nextResolveTo('node:os'))
      expect(result.url).toBe('node:os')
    })

    it('CAP7: load hook 对 sentinel 短路返回 ESM 代理模块源码；非 sentinel 透传', async () => {
      initializeWith([...FS_READ_MODULES])
      const noNext = (): Promise<LoaderLoadResult> => Promise.reject(new Error('should short-circuit before nextLoad'))

      const fsLoad = await loader.load('taiji-readonly-fs:fs', {}, noNext)
      expect(fsLoad.format).toBe('module')
      expect(fsLoad.shortCircuit).toBe(true)
      const fsSource = fsLoad.source ?? ''
      // 源码内 import 原生 fs 的 parentURL 是 sentinel URL（非 file://）→ loader 放行
      // → 原生 fs 经 ESM 通道到手（CJS _resolveFilename patch 不覆盖 ESM import）
      expect(fsSource).toContain("import realFs from 'node:fs'")
      // readPaths 白名单内联 + named export 显式声明
      expect(fsSource).toContain('const READ_BASES = ')
      expect(fsSource).toContain('export const readFile = m["readFile"]')
      // fs 面内嵌 promises 命名空间段
      expect(fsSource).toContain('m.promises = pm')

      const fspLoad = await loader.load('taiji-readonly-fs:fs/promises', {}, noNext)
      expect(fspLoad.format).toBe('module')
      expect(fspLoad.source).toContain('export const readFile = m["readFile"]')

      // 非 sentinel URL 透传 nextLoad（非插件代码的 node:fs 不经代理）
      let passthrough = false
      await loader.load('node:fs', {}, async () => {
        passthrough = true
        return { format: 'builtin' }
      })
      expect(passthrough).toBe(true)
    })
  })

  describe('plugin-fs-guard readPaths 归一与代理源码模板（in-process：.cjs 真源，D3）', () => {
    // 路径检查的归一在 hooks 线程执行（configure/inlineReadBases），代理行为在主线程
    // 执行的模板源码内——Node hooks 线程隔离（globalThis/process 传递失效，2026-10-24
    // 探针）决定了 in-process 只能断言归一产物与模板结构；代理行为由门控组的真
    // fork P-perm fixture 覆盖。
    let homeDir = ''
    let prevHome = ''

    beforeEach(() => {
      // configure 经 os.homedir() 动态推导家目录——临时替换 HOME（测试文件级 worker 隔离，
      // 用例内同步恢复），readPaths 家目录相对语义同步被测
      homeDir = realpathSync(mkdtempSync(join(tmpdir(), 'fs-guard-home-')))
      prevHome = process.env.HOME ?? ''
      process.env.HOME = homeDir
      mkdirSync(join(homeDir, 'data'), { recursive: true })
      writeFileSync(join(homeDir, 'data', 'in.txt'), 'inside-content')
      writeFileSync(join(homeDir, 'data', 'out.txt'), 'outside-content')
      symlinkSync(join(homeDir, 'data', 'out.txt'), join(homeDir, 'data', 'link.txt'))
    })

    afterEach(() => {
      process.env.HOME = prevHome
      rmSync(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })

    it('G1: configure 归一——存在路径 realpath；不存在路径祖先 fallback；readPath symlink 解析到目标 real', () => {
      fsGuard.configure({ readPaths: ['data/in.txt', 'data/missing-dir/late.txt', 'data/link.txt'] })
      const bases = fsGuard.inlineReadBases()
      // 存在路径：realpath 归一（macOS tmp symlink 已由 homeDir realpath 消除）
      expect(bases).toContain(join(homeDir, 'data', 'in.txt'))
      // 不存在路径：最近存在祖先（data）realpath + 余下段承接
      expect(bases).toContain(join(homeDir, 'data', 'missing-dir', 'late.txt'))
      // readPath 自身是 symlink：解析到目标真实位置（声明授权 = 其解析目标）
      expect(bases).toContain(join(homeDir, 'data', 'out.txt'))
      expect(bases).toHaveLength(3)
    })

    it('G2: 代理源码模板（fs 面）——import 原生 fs、白名单内联、named export 与名单逐键一致', () => {
      fsGuard.configure({ readPaths: ['data/in.txt'] })
      const source = fsGuard.buildProxyModuleSource('fs')
      // import 原生 fs（parentURL = sentinel URL → loader 放行 → ESM 通道到手）
      expect(source).toContain("import realFs from 'node:fs'")
      // 白名单以归一后的绝对路径字面量内联
      const inlineBases = JSON.parse(source.match(/const READ_BASES = (\[.*?\])/)?.[1] ?? '[]') as string[]
      expect(inlineBases).toEqual(fsGuard.inlineReadBases())
      // named export 与名单常量逐键一致（模板 export 行 ↔ proxyExportNames）
      const exportLines = [...source.matchAll(/^export const (\w+) = m\[/gm)].map((match) => match[1])
      expect(exportLines).toEqual(fsGuard.proxyExportNames('fs'))
      // fs 面内嵌 promises 命名空间段 + 写拒绝（显式 PERMISSION_DENIED 可诊断）
      expect(source).toContain('m.promises = pm')
      expect(source).toContain('is denied (readonly subset of fs.read-user-data)')
    })

    it('G3: 代理源码模板（fs/promises 面）——named export 与名单一致；FileHandle 写拒绝 Proxy 段', () => {
      fsGuard.configure({ readPaths: ['data/in.txt'] })
      const source = fsGuard.buildProxyModuleSource('fs/promises')
      const exportLines = [...source.matchAll(/^export const (\w+) = m\[/gm)].map((match) => match[1])
      expect(exportLines).toEqual(fsGuard.proxyExportNames('fs/promises'))
      expect(source).toContain('new Proxy(handle, {')
      expect(source).toContain('Sandbox: FileHandle.${prop} is denied')
      // promises 面不内嵌第二个 promises 段（自身即 promises 面）
      expect(source).not.toContain('m.promises = pm')
    })

    it('G4: parseStringArrayEnv——合法数组解码；非法 JSON / 非字符串数组 → 空（fail-closed）', () => {
      expect(fsGuard.parseStringArrayEnv('["a","b"]')).toEqual(['a', 'b'])
      expect(fsGuard.parseStringArrayEnv('not-json{{')).toEqual([])
      expect(fsGuard.parseStringArrayEnv('{"a":1}')).toEqual([])
      expect(fsGuard.parseStringArrayEnv(undefined)).toEqual([])
      expect(fsGuard.parseStringArrayEnv('')).toEqual([])
    })
  })

  describe('plugin-fs-guard buildProxyObject（in-process：CJS 只读代理对象，F1-24）', () => {
    // 与源码模板 describe 同款 HOME 注入：configure 经 os.homedir() 推导家目录，
    // buildProxyObject 的路径检查消费 inlineReadBases() 的 configure 后运行时状态
    //（initSandbox 同款约束：先 configure 再产出代理）。代理对象与被代理的真实 fs
    // 同进程（in-process 可直接行为断言，与「hooks 线程隔离只能断言模板结构」的
    // ESM 面不同——这里补上两份行为代码的正反例）。
    let homeDir = ''
    let prevHome = ''
    const realFs = nodeRequire('node:fs') as typeof import('node:fs')

    const denyCodeOf = (run: () => unknown): string => {
      try {
        run()
      } catch (e) {
        return (e as { code?: string }).code ?? 'NO_CODE'
      }
      return 'LEAKED'
    }

    beforeEach(() => {
      homeDir = realpathSync(mkdtempSync(join(tmpdir(), 'fs-guard-proxy-home-')))
      prevHome = process.env.HOME ?? ''
      process.env.HOME = homeDir
      mkdirSync(join(homeDir, 'data'), { recursive: true })
      writeFileSync(join(homeDir, 'data', 'in.txt'), 'inside-content')
      writeFileSync(join(homeDir, 'data', 'out.txt'), 'outside-content')
    })

    afterEach(() => {
      process.env.HOME = prevHome
      rmSync(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })

    it('K1: 键集 === proxyExportNames(target)（fs 面 + 内嵌 promises 面逐键一致，防两份行为代码名单漂移）', () => {
      fsGuard.configure({ readPaths: [] })
      const proxy = fsGuard.buildProxyObject('fs', realFs)
      expect(Object.keys(proxy).sort()).toEqual([...fsGuard.proxyExportNames('fs')].sort())
      // fs 面内嵌 promises 命名空间键集 = fs/promises 面名单
      const promisesFace = proxy.promises as Record<string, unknown>
      expect(Object.keys(promisesFace).sort()).toEqual([...fsGuard.proxyExportNames('fs/promises')].sort())

      const promisesDirect = fsGuard.buildProxyObject('fs/promises', realFs)
      expect(Object.keys(promisesDirect).sort()).toEqual([...fsGuard.proxyExportNames('fs/promises')].sort())
    })

    it('K2: 读正反例——白名单内 readFileSync 成功；白名单外 PERMISSION_DENIED；写改 API 拒', () => {
      fsGuard.configure({ readPaths: ['data/in.txt'] })
      // 键集已由 K1 锁定 === proxyExportNames('fs')（即原生 fs 只读子集面），行为断言
      // 按原生 fs 签名收窄类型
      const proxy = fsGuard.buildProxyObject('fs', realFs) as typeof realFs
      const inside = join(homeDir, 'data', 'in.txt')
      const outside = join(homeDir, 'data', 'out.txt')

      expect(proxy.readFileSync(inside, 'utf-8')).toBe('inside-content')
      expect(denyCodeOf(() => proxy.readFileSync(outside, 'utf-8'))).toBe('PERMISSION_DENIED')
      expect(denyCodeOf(() => proxy.writeFileSync(inside, 'x'))).toBe('PERMISSION_DENIED')

      // constants / Stats 透传原生引用（instanceof 语义 = 同一构造器）
      expect(proxy.constants).toBe(realFs.constants)
      expect(proxy.Stats).toBe(realFs.Stats)
    })

    it('K3: open 只放读 flags——写 flags 拒；读 flags 打开后 fd 族读 API 可用', () => {
      fsGuard.configure({ readPaths: ['data/in.txt'] })
      const proxy = fsGuard.buildProxyObject('fs', realFs) as typeof realFs
      const inside = join(homeDir, 'data', 'in.txt')

      expect(denyCodeOf(() => proxy.openSync(inside, 'w'))).toBe('PERMISSION_DENIED')
      expect(denyCodeOf(() => proxy.openSync(inside, realFs.constants.O_WRONLY))).toBe('PERMISSION_DENIED')

      const fd = proxy.openSync(inside, 'r')
      const buf = Buffer.alloc('inside-content'.length)
      const bytes = proxy.readSync(fd, buf, 0, buf.length, 0)
      proxy.closeSync(fd)
      expect(bytes).toBe(buf.length)
      expect(buf.toString('utf-8')).toBe('inside-content')
    })

    it('K4: promises 面——白名单内 readFile 成功；writeFile 拒；FileHandle 写方法拒（读 flags 打开后）', async () => {
      fsGuard.configure({ readPaths: ['data/in.txt'] })
      const proxy = fsGuard.buildProxyObject('fs', realFs)
      const promisesFace = proxy.promises as Record<string, (...args: unknown[]) => Promise<unknown>>
      const inside = join(homeDir, 'data', 'in.txt')

      await expect(promisesFace.readFile(inside, 'utf-8')).resolves.toBe('inside-content')
      await expect(promisesFace.writeFile(inside, 'x')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })

      const handle = (await promisesFace.open(inside, 'r')) as import('node:fs').promises.FileHandle
      await expect(handle.write('x')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      // 纵深名单：createWriteStream 只读 fd 上原生仅 EBADF，代理须显式拒绝（可诊断）
      await expect(handle.createWriteStream()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      await handle.close()
    })

    it('K5: fs/promises 直出面与 fs.promises 内嵌面同语义（读成 / 写拒）', async () => {
      fsGuard.configure({ readPaths: ['data/in.txt'] })
      const promisesDirect = fsGuard.buildProxyObject('fs/promises', realFs) as Record<string, (...args: unknown[]) => Promise<unknown>>
      const inside = join(homeDir, 'data', 'in.txt')
      const outside = join(homeDir, 'data', 'out.txt')

      await expect(promisesDirect.readFile(inside, 'utf-8')).resolves.toBe('inside-content')
      // 白名单外路径在包装的读 API 上同步抛（assertAllowedPath 先于 promise 创建，
      // 与 ESM 模板 wrap 函数同构——await 调用点语义不变，异常仍归调用方 try/catch）
      expect(denyCodeOf(() => promisesDirect.readFile(outside, 'utf-8'))).toBe('PERMISSION_DENIED')
      await expect(promisesDirect.writeFile(inside, 'x')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    })
  })

  describe('宿主侧 fork env 编码（in-process：D3 注入链）', () => {
    it('C1: buildPluginCapabilityForkEnv——能力词编码为放行模块 JSON + readPaths 编码', () => {
      const env = buildPluginCapabilityForkEnv({
        capabilities: [PluginCapabilityConstants.NETWORK_HTTP],
        readPaths: ['Library/Application Support/Trae CN/User/globalStorage/storage.json'],
      })
      expect(env[fsGuard.ENV_ALLOWED_MODULES_KEY]).toBe(JSON.stringify(NETWORK_HTTP_MODULES))
      expect(env[fsGuard.ENV_READ_PATHS_KEY]).toBe(
        JSON.stringify(['Library/Application Support/Trae CN/User/globalStorage/storage.json']),
      )
    })

    it('C2: 未知能力词剔除并 warn（不参与放行）；resolveAllowedModules 的 unknown 单独返回', () => {
      const warnSpy: string[] = []
      const originalWarn = console.warn
      console.warn = (...args: unknown[]) => {
        warnSpy.push(args.map(String).join(' '))
      }
      try {
        const env = buildPluginCapabilityForkEnv({ capabilities: ['network.http', 'made.up.capability'] })
        expect(env[fsGuard.ENV_ALLOWED_MODULES_KEY]).toBe(JSON.stringify(NETWORK_HTTP_MODULES))
        expect(warnSpy.join('\n')).toContain('made.up.capability')
        // 映射函数本身不吞 unknown（安装期校验的判定输入）
        expect(resolveAllowedModules(['made.up.capability']).unknown).toEqual(['made.up.capability'])
      } finally {
        console.warn = originalWarn
      }
    })

    it('C3: buildPluginHostChildEnv 注入能力 env——不 mutate 父 env，deny 两键仍被剥（extras 不可覆盖）', () => {
      const parent: NodeJS.ProcessEnv = {
        PATH: '/usr/bin:/bin',
        TAIJI_AGENT_PACKAGED: '1',
        TAIJI_RUNTIME_TOKEN: 'secret-token',
      }
      const capEnv = buildPluginCapabilityForkEnv({ capabilities: [PluginCapabilityConstants.FS_READ_USER_DATA], readPaths: ['data/in.txt'] })
      const out = buildPluginHostChildEnv(parent, capEnv)

      expect(out[fsGuard.ENV_ALLOWED_MODULES_KEY]).toBe(JSON.stringify(FS_READ_MODULES))
      expect(out[fsGuard.ENV_READ_PATHS_KEY]).toBe(JSON.stringify(['data/in.txt']))
      expect(out.ELECTRON_RUN_AS_NODE).toBe('1')
      // deny 兜底优先于 extras（C-proc-09 出站契约不被能力注入破坏）
      expect(out.TAIJI_AGENT_PACKAGED).toBeUndefined()
      expect(out.TAIJI_RUNTIME_TOKEN).toBeUndefined()
      // 不 mutate 父对象（R1）
      expect(parent).toEqual({ PATH: '/usr/bin:/bin', TAIJI_AGENT_PACKAGED: '1', TAIJI_RUNTIME_TOKEN: 'secret-token' })
    })

    it('C4: 无能力 env（未登记插件）——第二参缺省，输出无能力键（loader 按基线全拦）', () => {
      const out = buildPluginHostChildEnv({ PATH: '/usr/bin' })
      expect(out[fsGuard.ENV_ALLOWED_MODULES_KEY]).toBeUndefined()
      expect(out[fsGuard.ENV_READ_PATHS_KEY]).toBeUndefined()
    })
  })

  // ── 门控组：真实 fork + 真实 loader + 真实 fs 的 P-perm 四 fixture 实测 ──────
  // 「代码 + OS 组合行为」（hook 拦截 + fs 代理在子进程链路下）无完成信号可等，
  // 本地默认跳过；决策面已由上方 in-process 组逐条覆盖。

  interface PermResultMessage { // oe-exempt:20261024:framework:测试内契约类型——loader 行为探针单实现常态
    type: 'perm-result'
    label: string
    out: Record<string, unknown>
  }

  describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
    `P-perm 四 fixture 实测（真实 fork + 真实 ESM loader + 真实 fs）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
    () => {
      let homeDir = ''
      let pluginDir = ''
      let activeChild: ChildProcess | null = null

      beforeEach(() => {
        homeDir = mkdtempSync(join(tmpdir(), 'perm-home-'))
        pluginDir = mkdtempSync(join(tmpdir(), 'perm-plugin-'))
        mkdirSync(join(homeDir, 'data'), { recursive: true })
        writeFileSync(join(homeDir, 'data', 'in.txt'), 'inside-content')
        writeFileSync(join(homeDir, 'data', 'out.txt'), 'outside-content')
        symlinkSync(join(homeDir, 'data', 'out.txt'), join(homeDir, 'data', 'link.txt'))
      })

      afterEach(() => {
        activeChild?.kill()
        activeChild = null
        if (homeDir) rmSync(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
        if (pluginDir) rmSync(pluginDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      })

      /** 复制 fixture 模板到 pluginDir 内（parentURL 须在 sandbox 内才触发 loader），fork 并等待 perm-result */
      function runFixture(
        fixtureName: string,
        allowed: string[],
        readPaths: string[],
        extraEnv: Record<string, string> = {},
      ): Promise<PermResultMessage> {
        const entry = join(pluginDir, fixtureName)
        writeFileSync(entry, readFileSync(join(PERM_FIXTURES_DIR, fixtureName), 'utf-8'))
        const child = fork(entry, [], {
          execArgv: ['--import', LOADER_PATH],
          env: {
            ...process.env,
            TAIJI_PLUGIN_SANDBOX_DIR: pluginDir,
            HOME: homeDir,
            TAIJI_PLUGIN_ALLOWED_MODULES: JSON.stringify(allowed),
            TAIJI_PLUGIN_READ_PATHS: JSON.stringify(readPaths),
            ...extraEnv,
          },
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        })
        activeChild = child
        return new Promise<PermResultMessage>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`perm fixture ${fixtureName} did not respond in time`)), TIMEOUT_MS)
          child.on('message', (msg: unknown) => {
            const m = msg as Partial<PermResultMessage>
            if (m?.type === 'perm-result' && m.label === fixtureName.replace('.mjs', '')) {
              clearTimeout(timer)
              resolve(m as PermResultMessage)
            }
          })
          child.on('error', (err: Error) => {
            clearTimeout(timer)
            reject(err)
          })
          child.on('exit', (code: number | null) => {
            if (code !== 0 && code !== null) {
              clearTimeout(timer)
              reject(new Error(`perm fixture ${fixtureName} exited with code ${code}`))
            }
          })
        })
      }

      const FS_DECLARED = { allowed: [...FS_READ_MODULES], readPaths: ['data/in.txt'] }

      it('P-perm ①: 声明内读取成功（sync + promises 双面，内容正确）', async () => {
        const result = await runFixture('read-inside.mjs', FS_DECLARED.allowed, FS_DECLARED.readPaths, {
          TAIJI_PERM_TARGET: join(homeDir, 'data', 'in.txt'),
        })
        const out = result.out as { sync: { ok: boolean; content?: string; code?: string }; promises: { ok: boolean; content?: string; code?: string } }
        expect(out.sync.ok, JSON.stringify(out.sync)).toBe(true)
        expect(out.sync.content).toBe('inside-content')
        expect(out.promises.ok, JSON.stringify(out.promises)).toBe(true)
        expect(out.promises.content).toBe('inside-content')
      }, TIMEOUT_MS)

      it('P-perm ②: 声明外读取拒（PERMISSION_DENIED）+ 符号链接绕过拒（realpath 判界）', async () => {
        const result = await runFixture('read-outside.mjs', FS_DECLARED.allowed, FS_DECLARED.readPaths, {
          TAIJI_PERM_TARGET: join(homeDir, 'data', 'out.txt'),
          TAIJI_PERM_LINK: join(homeDir, 'data', 'link.txt'),
        })
        const out = result.out as Record<string, string>
        expect(out.syncOutside, JSON.stringify(out)).toBe('PERMISSION_DENIED')
        expect(out.symlink).toBe('PERMISSION_DENIED')
        expect(out.promisesOutside).toBe('PERMISSION_DENIED')
        expect(JSON.stringify(out)).not.toContain('LEAKED')
      }, TIMEOUT_MS)

      it('P-perm ③: os.homedir 免声明可用（os 移出基线）；空放行下 fs 对照仍拒', async () => {
        const result = await runFixture('os-homedir.mjs', [], [])
        const out = result.out as { homedir: { ok: boolean; isHomeEnv?: boolean; code?: string }; fsControl: string }
        expect(out.homedir.ok, JSON.stringify(out.homedir)).toBe(true)
        expect(out.homedir.isHomeEnv).toBe(true)
        expect(out.fsControl).toBe('PERMISSION_DENIED')
      }, TIMEOUT_MS)

      it('P-perm ④: 五类写操作变体全拒（writeFileSync / promises.writeFile / open 写 flags / FileHandle 写 / createWriteStream）', async () => {
        const result = await runFixture('write-denied.mjs', FS_DECLARED.allowed, FS_DECLARED.readPaths, {
          TAIJI_PERM_TARGET: join(homeDir, 'data', 'in.txt'),
        })
        const out = result.out as Record<string, string>
        expect(out.writeFileSync).toBe('PERMISSION_DENIED')
        expect(out.promisesWriteFile).toBe('PERMISSION_DENIED')
        expect(out.openWriteFlags).toBe('PERMISSION_DENIED')
        expect(out.handleWrite).toBe('PERMISSION_DENIED')
        expect(out.createWriteStream).toBe('PERMISSION_DENIED')
        expect(JSON.stringify(out)).not.toContain('LEAKED')
        // 声明内文件未被写入（只读防线的事后磁盘断言）
        expect(readFileSync(join(homeDir, 'data', 'in.txt'), 'utf-8')).toBe('inside-content')
      }, TIMEOUT_MS)
    },
  )
});
});

// ======================================================================
// ← src/services/plugin-service/__tests__/rt6-hardening.test.ts
// ======================================================================

// ── RT-6#3 / RT-6#4：HookPipeline 可观测性 + observe 背压 ──────────

function makeContext(hookType: HookType, sessionId: string): HookContext {
  return { pluginId: '', hookType, data: { eventName: 'turn_end', data: {}, sessionId }, timestamp: Date.now() }
}


function setupPipeline(
  hookType: HookType,
  entries: HookEntry[],
  opts: { workerId?: string | null } = {},
): { pipeline: HookPipeline; deps: HookPipelineDeps } {
  const workerId = opts.workerId === undefined ? 'worker-1' : opts.workerId
  const hookRegistry = new Map<string, HookEntry[]>([[hookType, entries]])
  const host = {
    getWorkerHandle: vi.fn().mockReturnValue(workerId === null ? undefined : { workerId, postMessage: vi.fn() }),
  }
  const rpcServer = { invoke: vi.fn(), notify: vi.fn() }
  const deps = {
    hookRegistry,
    host: host as unknown as PluginHost,
    rpcServer: rpcServer as unknown as PluginRpcServer,
  }
  return { pipeline: new HookPipeline(deps), deps }
}


// ── RT-6#6：toggle/uninstall 失败不再「只 log 回成功形状」 ─────────────

function makeBroker() {
  return { send: vi.fn(), broadcast: vi.fn(), sendError: vi.fn() }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('rt6-hardening', () => {
describe('RT-6#3 HookPipeline skip/失败聚合 warn', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('execute：无 handle → warn 含 pluginId/hookType/sessionId（不再零日志 continue）', async () => {
    const { pipeline } = setupPipeline('onBeforeToolCall', [
      { pluginId: 'p-gone', handlerId: 'p-gone:h1', priority: 0 },
    ], { workerId: null })

    // 聚合节流：到达 N 的整数倍才输出一条（禁逐条刷屏），内容断言需跑满一轮
    for (let i = 0; i < HOOK_ANOMALY_WARN_EVERY; i++) {
      const result = await pipeline.execute('onBeforeToolCall', makeContext('onBeforeToolCall', 'sid-1'))
      expect(result).toEqual({ blocked: false })
    }

    const texts = warnSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')
    expect(texts).toContain('p-gone')
    expect(texts).toContain('onBeforeToolCall')
    expect(texts).toContain('sid-1')
    expect(texts).toContain('skipped total=10')
  })

  it('execute：handler 超时/抛错 → warn 含 pluginId/hookType/sessionId + 失败原因', async () => {
    const { pipeline, deps } = setupPipeline('onBeforeToolCall', [
      { pluginId: 'p-slow', handlerId: 'p-slow:h1', priority: 0 },
    ])
    ;(deps.rpcServer.invoke as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('RPC timeout'))

    for (let i = 0; i < HOOK_ANOMALY_WARN_EVERY; i++) {
      await pipeline.execute('onBeforeToolCall', makeContext('onBeforeToolCall', 'sid-2'))
    }

    const texts = warnSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')
    expect(texts).toContain('p-slow')
    expect(texts).toContain('onBeforeToolCall')
    expect(texts).toContain('sid-2')
    expect(texts).toContain('RPC timeout')
    expect(texts).toContain('failed total=10')
  })

  it('notifyObservers：无 handle 同样 warn 留痕（observe 路径不再静默 skip）', () => {
    const { pipeline } = setupPipeline('onPiEvent', [
      { pluginId: 'p-gone', handlerId: 'p-gone:h1', priority: 0 },
    ], { workerId: null })

    for (let i = 0; i < HOOK_ANOMALY_WARN_EVERY; i++) {
      pipeline.notifyObservers('onPiEvent', makeContext('onPiEvent', 'sid-3'))
    }

    const texts = warnSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')
    expect(texts).toContain('p-gone')
    expect(texts).toContain('onPiEvent')
    expect(texts).toContain('sid-3')
  })

  it('聚合节流：N 次以内只 warn 一次（禁逐条刷屏），计数达到 N 的整数倍再输出', async () => {
    const { pipeline } = setupPipeline('onBeforeToolCall', [
      { pluginId: 'p-gone', handlerId: 'p-gone:h1', priority: 0 },
    ], { workerId: null })

    for (let i = 0; i < 9; i++) {
      await pipeline.execute('onBeforeToolCall', makeContext('onBeforeToolCall', 'sid-4'))
    }
    expect(warnSpy).not.toHaveBeenCalled()

    await pipeline.execute('onBeforeToolCall', makeContext('onBeforeToolCall', 'sid-4'))
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const texts = warnSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')
    expect(texts).toContain('skipped total=10')
  })
})
describe('RT-6#4 HookPipeline observe 路径在途深度上限', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('同步突发超过上限 → 超出部分 drop + warn，未超限部分照常 notify', () => {
    // 120 个 handler × 同一次 notifyObservers（同步循环内槽位未释放）→ 上限 64，
    // 前 64 下发、后 56 drop。
    const entries: HookEntry[] = Array.from({ length: 120 }, (_, i) => ({
      pluginId: `p-${i}`,
      handlerId: `p-${i}:h`,
      priority: i,
    }))
    const { pipeline, deps } = setupPipeline('onPiEvent', entries)
    const notify = deps.rpcServer.notify as unknown as ReturnType<typeof vi.fn>

    pipeline.notifyObservers('onPiEvent', makeContext('onPiEvent', 'sid-5'))

    expect(notify).toHaveBeenCalledTimes(64)
    const texts = warnSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')
    expect(texts).toContain('dropped')
    expect(texts).toContain('in-flight depth at limit')
  })

  it('跨事件循环轮次：槽位释放后不再误 drop（正常高频路径不受影响）', async () => {
    const { pipeline, deps } = setupPipeline('onPiEvent', [
      { pluginId: 'p-1', handlerId: 'p-1:h', priority: 0 },
    ])
    const notify = deps.rpcServer.notify as unknown as ReturnType<typeof vi.fn>

    for (let i = 0; i < 200; i++) {
      pipeline.notifyObservers('onPiEvent', makeContext('onPiEvent', 'sid-6'))
      // 让宏任务（槽位释放定时器）跑完再进下一轮
      await new Promise((r) => setTimeout(r, 0))
    }

    expect(notify).toHaveBeenCalledTimes(200)
    expect(warnSpy).not.toHaveBeenCalled()
  })
})
describe('RT-6#6 togglePlugin 失败透出领域错误', () => {
  it('激活失败 → 广播回滚列表 + 抛带 code 的错误（不再回成功形状）', async () => {
    const broker = makeBroker()
    const service = new PluginService({} as never, broker)
    ;(service as unknown as { registry: unknown }).registry = {
      getDescriptor: vi.fn().mockReturnValue({ pluginId: 'p1', status: 'INACTIVE' }),
      getAllDescriptors: vi.fn().mockReturnValue([]),
    }
    ;(service as unknown as { activator: unknown }).activator = {
      activatePlugin: vi.fn().mockRejectedValue(new Error('boot timeout')),
      stopWatching: vi.fn(),
      getState: vi.fn().mockReturnValue('INACTIVE'),
    }
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      await expect(service.togglePlugin('p1', true)).rejects.toThrow(/boot timeout/)
      await service.togglePlugin('p1', true).catch((e: unknown) => {
        expect((e as { code?: string }).code).toBe('PLUGIN_TOGGLE_FAILED')
      })
      // 回滚通道保留：仍广播最新列表（前端订阅据此复位 UI）
      expect(broker.broadcast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'config.plugins' }),
      )
      expect(errorSpy).toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('停用失败 → 同样抛错（开关回弹不再静默）', async () => {
    const service = new PluginService({} as never, makeBroker())
    ;(service as unknown as { registry: unknown }).registry = {
      getDescriptor: vi.fn().mockReturnValue({ pluginId: 'p2', status: 'ACTIVE' }),
      getAllDescriptors: vi.fn().mockReturnValue([]),
    }
    ;(service as unknown as { activator: unknown }).activator = {
      deactivatePlugin: vi.fn().mockRejectedValue(new Error('deactivate hung')),
      stopWatching: vi.fn(),
      getState: vi.fn().mockReturnValue('ACTIVE'),
    }
    vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(service.togglePlugin('p2', false)).rejects.toThrow(/deactivate hung/)
    vi.restoreAllMocks()
  })

  it('成功路径不回退：toggle 成功仍返回列表且不抛', async () => {
    const service = new PluginService({} as never, makeBroker())
    ;(service as unknown as { registry: unknown }).registry = {
      getDescriptor: vi.fn().mockReturnValue({ pluginId: 'p3', status: 'INACTIVE' }),
      getAllDescriptors: vi.fn().mockReturnValue([]),
    }
    ;(service as unknown as { activator: unknown }).activator = {
      activatePlugin: vi.fn().mockResolvedValue(undefined),
      stopWatching: vi.fn(),
      getState: vi.fn().mockReturnValue('ACTIVE'),
    }

    await expect(service.togglePlugin('p3', true)).resolves.toEqual([])
  })
})
// ── RT-6#7：command started 广播 ──────────────────────────────────

describe('RT-6#7 executeCommand 下发后广播 started', () => {
  it('notify 成功后触发 broadcastCommandStarted（含 pluginId/commandId/handlerId）', async () => {
    const registration: CommandRegistration = {
      handlerId: 'p1:h1',
      commandId: 'cmd1',
      pluginId: 'p1',
      workerId: 'w1',
      registeredAt: Date.now(),
    }
    const notify = vi.fn()
    const broadcast = vi.fn()
    const deps: CommandExecutorDeps = {
      registry: { getDescriptor: () => ({ pluginId: 'p1' }) as PluginDescriptor },
      host: { getWorkerHandle: () => ({ workerId: 'w1', postMessage: () => {} }) },
      rpcServer: { notify },
      commandRegistry: new Map([['p1:cmd1', registration]]),
      commandInvokes: new PendingTracker<string, unknown>(),
      broadcast,
    }

    void executeCommand(deps, 'p1', 'cmd1', { a: 1 }).catch(() => {})

    expect(notify).toHaveBeenCalledTimes(1)
    expect(broadcast).toHaveBeenCalledTimes(1)
    const [type, id, payload] = broadcast.mock.calls[0]!
    expect(type).toBe('plugin:notification')
    expect(String(id)).toContain('cmdStarted_p1:cmd1_')
    const started = payload as { pluginId: string; level: string; message: string }
    expect(started.pluginId).toBe('p1')
    expect(started.level).toBe('info')
    expect(started.message).toContain("'cmd1'")
    expect(started.message).toContain("'p1:h1'")
  })

  it('未注入 broadcast 时不炸（可选依赖）', async () => {
    const registration: CommandRegistration = {
      handlerId: 'p2:h1',
      commandId: 'cmd2',
      pluginId: 'p2',
      workerId: 'w2',
      registeredAt: Date.now(),
    }
    const notify = vi.fn()
    const commandInvokes = new PendingTracker<string, unknown>()
    const deps: CommandExecutorDeps = {
      registry: { getDescriptor: () => ({ pluginId: 'p2' }) as PluginDescriptor },
      host: { getWorkerHandle: () => ({ workerId: 'w2', postMessage: () => {} }) },
      rpcServer: { notify },
      commandRegistry: new Map([['p2:cmd2', registration]]),
      commandInvokes,
    }

    // 不 await（pending 等 30min 兜底）——只验下发路径不因缺省依赖抛错
    void executeCommand(deps, 'p2', 'cmd2').catch(() => {})
    expect(notify).toHaveBeenCalledTimes(1)
    expect(commandInvokes.has('p2:h1')).toBe(true)
  })
})
});

// ======================================================================
// ← src/services/plugin-service/__tests__/worker-stderr-collector.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('worker-stderr-collector', () => {
describe('createWorkerStderrCollector（D6-⑤ worker stderr 崩溃取证缓冲）', () => {
  it('常态累积：多块 feed 后 take 返回拼接文本，take 后清空（二次 take 为空）', () => {
    const c = createWorkerStderrCollector()
    c.feed(Buffer.from('line one\n', 'utf8'))
    c.feed(Buffer.from('line two\n', 'utf8'))
    const snap = c.take()
    expect(snap.text).toBe('line one\nline two\n')
    expect(snap.truncated).toBe(false)
    const again = c.take()
    expect(again.text).toBe('')
    expect(again.truncated).toBe(false)
  })

  it('多字节字符跨 chunk 边界不截断（Buffer 累积、take 时才解码）', () => {
    const c = createWorkerStderrCollector()
    const text = '崩溃原因：内存耗尽'
    const buf = Buffer.from(text, 'utf8')
    // 按 2 字节一切：每个 UTF-8 多字节字符都被 chunk 边界切断
    for (let i = 0; i < buf.length; i += 2) {
      c.feed(buf.subarray(i, Math.min(i + 2, buf.length)))
    }
    expect(c.take().text).toBe(text)
  })

  it('超帽丢最旧并标注 truncated（对齐 rpc-client stderrChunks 保尾语义）', () => {
    const c = createWorkerStderrCollector(100)
    c.feed(Buffer.from('A'.repeat(60), 'utf8'))
    c.feed(Buffer.from('B'.repeat(60), 'utf8')) // 总 120 > 100 → 丢 A 块
    const snap = c.take()
    expect(snap.text).toBe('B'.repeat(60))
    expect(snap.truncated).toBe(true)
  })

  it('WORKER_STDERR_MAX_BYTES 对齐 pi-crash 的 1MB 上限', () => {
    expect(WORKER_STDERR_MAX_BYTES).toBe(1_000_000)
  })
})
});

})

// ======================================================================
// ← src/services/plugin-service/__tests__/plugin-rpc-server.test.ts
// ======================================================================

describe('plugin-rpc-server', () => {
/**
 * plugin-rpc-server：同被测对象多测试文件合并产物（round5-g 测试提速整合）。
 * 来源（各来源节以基名 describe 包裹，节内顶层 hook/helper 随节下沉）：
 *   - session-api-active-path.test.ts
 *   - ui-api-worker-wrapper.test.ts
 *   - plugin-api-extended.test.ts
 *   - plugin-injection-guard.test.ts
 *   - plugin-session-data-cache.test.ts
 *   - session-api-activate.test.ts
 *   - session-api-read.test.ts
 * 运行：cd packages/runtime && TAIJI_SKIP_REAL_PI=1 npx vitest run src/services/plugin-service/__tests__/plugin-rpc-server.test.ts
 */



// ════════════════ 来源: session-api-active-path.test.ts ════════════════
describe('session-api-active-path', () => {
  /**
   * readEntries 活跃路径过滤（消息撤回派生视图残留修复，U7）单元验收测试。
   *
   * 两块：
   * 1. filterEntriesToActivePath 纯函数（派生视图前裁剪）：有分支 fixture 被撤子树剔除 /
   *    leafId 缺失·null·悬空三态防御回退（不过滤，回归钉）/ parentId 环防环终止 /
   *    线性批（增量形态父链越批）不丢数据 / 无树信息 legacy 不过滤。
   * 2. handler 级集成（真实 PluginRpcServer.dispatch → readEntries handler）：过滤真实
   *    接入读链路 + 对外五字段派生视图契约零变更（parentId 仍不出 runtime）。
   *
   * 运行：cd packages/runtime && npx vitest run src/services/plugin-service/__tests__/session-api-active-path.test.ts
   */

  const TS = '2026-01-01T00:00:00.000Z'

  /** 带 tree 字段的 raw pi entry（get_entries 回包形态：id/parentId/timestamp + 域字段）。 */
  function entry(id: string, parentId: string | null, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { id, parentId, timestamp: TS, ...extra }
  }

  /** 标准撤回后树：root → 被撤子树（含 task op）→ 撤回后活跃路径（label 锚 + 新消息）。 */
  function branchedTree(): { entries: Record<string, unknown>[]; leafId: string } {
    return {
      entries: [
        entry('e1', null),
        entry('e2', 'e1', { type: 'message', message: { role: 'user', content: '被撤消息' } }),
        // 被撤子树：task op custom entry + assistant 回复（撤回后面板残留的缺陷源）
        entry('e3', 'e2', { type: 'custom', customType: 'pi-scheduler:task', data: { op: 'upsert' } }),
        entry('e4', 'e3', { type: 'message', message: { role: 'assistant', content: '被撤回复' } }),
        // 撤回后活跃路径：navigateTree 回 e1 后追加的新分支
        entry('e5', 'e1', { type: 'label', label: 'taiji:revoked' }),
        entry('e6', 'e5', { type: 'message', message: { role: 'user', content: '新消息' } }),
      ],
      leafId: 'e6',
    }
  }

  describe('filterEntriesToActivePath：活跃路径裁剪（派生视图生成前）', () => {
    it('有分支 fixture：被撤子树（含 task op）剔除，活跃路径条目全保留且保持文件序', () => {
      const t = branchedTree()
      const filtered = filterEntriesToActivePath(t.entries, t.leafId)
      expect(filtered.map((e) => (e as { id: string }).id)).toEqual(['e1', 'e5', 'e6'])
    })

    it('leafId 缺失（undefined）→ 不过滤（回退现行为，回归钉）', () => {
      const t = branchedTree()
      expect(filterEntriesToActivePath(t.entries, undefined)).toEqual(t.entries)
    })

    it('leafId null → 不过滤（空 session / 回归钉）', () => {
      const t = branchedTree()
      expect(filterEntriesToActivePath(t.entries, null)).toEqual(t.entries)
    })

    it('leafId 悬空（不在条目集）→ 不过滤（防御回退：不丢数据，与 scheduler 扩展回退语义同构）', () => {
      const t = branchedTree()
      expect(filterEntriesToActivePath(t.entries, 'nope')).toEqual(t.entries)
    })

    it('parentId 环 → 防环检查终止（不死循环、不抛），回溯可达条目保留', () => {
      const entries = [
        entry('a', 'c'), // 环：a → c → b → a
        entry('b', 'a'),
        entry('c', 'b'),
        entry('d', 'a'),
      ]
      // 不挂 Timeout（死循环撑爆用例超时）即防环成立的构造性证明；环不可达的 d 被剔
      const filtered = filterEntriesToActivePath(entries, 'a')
      expect(filtered.map((e) => (e as { id: string }).id)).toEqual(['a', 'b', 'c'])
    })

    it('线性连续批（增量形态：首条 parent 在批外悬空）→ 全批保留不丢数据', () => {
      const entries = [
        entry('c1', 'cursor'), // cursor 在上次拉取范围（批外）
        entry('c2', 'c1'),
        entry('c3', 'c2'),
      ]
      expect(filterEntriesToActivePath(entries, 'c3')).toEqual(entries)
    })

    it('无树信息（全条目缺 string id）→ 不过滤（legacy 线性 fixture）', () => {
      const entries = [{ type: 'custom', customType: 'x', data: 1 }, { foo: 'bar' }]
      expect(filterEntriesToActivePath(entries, 'e1')).toEqual(entries)
    })

    it('空 entries → 原样返回', () => {
      expect(filterEntriesToActivePath([], 'e1')).toEqual([])
    })
  })

  describe('readEntries handler 集成：过滤接入读链 + 对外契约零变更', () => {
    it('被撤子树的 task op 不在回包；活跃路径 task op 仍为精确五字段派生视图（parentId 不出 runtime）', async () => {
      const t = branchedTree()
      const fakeClient = {
        exited: false,
        getEntries: async () => ({ data: { entries: t.entries, leafId: t.leafId } }),
      }
      const server = new PluginRpcServer()
      const sent: Array<{ type: string; response?: { result?: unknown } }> = []
      server.registerWorker('w1', { postMessage: (m: unknown) => sent.push(m as (typeof sent)[number]) })
      const deps: SessionHandlers = {
        listSessions: () => [],
        getSession: () => undefined,
        getActiveSession: () => undefined,
        sendMessage: async () => ({ blocked: false }),
        sessionEvents: new SessionEventDispatch(server),
        sessionRead: {
          pm: { getClient: () => fakeClient as unknown as IPiEngine },
          getSessionSummary: () => ({ sessionFile: '/sessions/s1.jsonl' }),
          entryInvalidation: new EntryInvalidationDispatch({ sessionExists: () => true }),
        },
      }
      registerSessionRpcHandlers(server, deps)
      const read = (id: number): Promise<void> =>
        server.dispatch('w1', {
          jsonrpc: '2.0',
          id,
          method: SESSION_READ_METHODS.readEntries,
          params: { pluginId: 'p1', sessionId: 's1', customType: 'pi-scheduler:task' },
        })

      // 第一轮：撤回后树——被撤子树的 task op（e3）被裁剪，其余条目非 task 域被派生视图过滤，
      // 两道收窄叠加后回包 = 空集；游标照常透出（下次 sinceEntryId 语义不变）
      await read(1)
      const result1 = (sent[0]?.response?.result ?? {}) as {
        entries: Array<Record<string, unknown>>
        leafEntryId?: string
        sessionFile?: string
      }
      expect(result1.entries).toEqual([])
      expect(result1.leafEntryId).toBe('e6')
      expect(result1.sessionFile).toBe('/sessions/s1.jsonl')

      // 第二轮：task op 落在活跃路径——派生视图契约回归（精确五字段、无 parentId）
      fakeClient.getEntries = async () => ({
        data: {
          entries: [
            entry('e1', null),
            entry('ok1', 'e1', { type: 'custom', customType: 'pi-scheduler:task', data: { op: 'upsert' } }),
          ],
          leafId: 'ok1',
        },
      })
      await read(2)
      const result2 = (sent[1]?.response?.result ?? {}) as typeof result1
      expect(result2.entries).toEqual([
        { id: 'ok1', timestamp: TS, type: 'custom', customType: 'pi-scheduler:task', data: { op: 'upsert' } },
      ])
      expect(result2.entries[0]).not.toHaveProperty('parentId')
    })
  })
});

// ════════════════ 来源: ui-api-worker-wrapper.test.ts ════════════════
describe('ui-api-worker-wrapper', () => {
  /**
   * ui-api Worker 侧包装面 + B-F2 广播缺失降级包装测试（MF-1-23）。
   *
   * 两块此前无测试的面（运行时仲裁面已有 contract 测试，但 Worker 侧包装面与装配侧
   * 降级包装没有）：
   *   1. createUiApi（Worker 侧）：updateHeaderAction 的 RPC 转发体（method/params 组装 +
   *      result 透传）。走真实 PluginRpcClient（fake port 捕获出站帧 + handleResponse 回注），
   *      不 mock client——链路即生产形态。
   *   2. plugin-rpc-setup 的 B-F2 降级包装：registerAllRpcMethods 装配的
   *      broadcastHeaderActionUpdate 在 deps.broadcastFn 缺失时返回 false + warn 丢弃——
   *      ui-api 据此不谎报成功（updateHeaderAction 回 {updated:false}）。
   */

  /** Worker 侧出站帧（RpcRequest & { type: 'rpc' }）。 */
  interface OutboundRpcFrame { // oe-exempt:20261027:test:测试夹具接口（合并产物内多节共用的 mock 形状契约）
    type: string
    method: string
    id?: number
    params: Record<string, unknown>
  }

  /** 真实 PluginRpcClient + fake port：捕获出站帧，测试侧回注 response/notification。 */
  function makeWorkerClient(): { client: PluginRpcClient; sent: OutboundRpcFrame[] } {
    const sent: OutboundRpcFrame[] = []
    const client = new PluginRpcClient()
    client.attach({ postMessage: (m: unknown) => { sent.push(m as OutboundRpcFrame) } })
    return { client, sent }
  }

  /** 对指定出站请求帧回注成功响应（request 帧必有 id——运行时 guard 收窄可选类型）。 */
  function replyResult(client: PluginRpcClient, frame: OutboundRpcFrame, result: unknown): void {
    if (frame.id === undefined) throw new Error(`outbound frame missing id: ${frame.method}`)
    client.handleResponse({ jsonrpc: '2.0', id: frame.id, result })
  }

  describe('createUiApi Worker 侧包装面', () => {
    it('updateHeaderAction 转发体：headerActionId 映射 + opts 展开 + result 透传', async () => {
      const { client, sent } = makeWorkerClient()
      const api = createUiApi(client, 'plugin-a')
      const pending = api.updateHeaderAction('ha1', { sessionId: 's1', badge: '3', tooltip: 'tips' })

      expect(sent).toHaveLength(1)
      expect(sent[0].method).toBe('plugin.ui.updateHeaderAction')
      expect(sent[0].params).toEqual({
        pluginId: 'plugin-a',
        headerActionId: 'ha1',
        sessionId: 's1',
        badge: '3',
        tooltip: 'tips',
      })

      replyResult(client, sent[0], { updated: true })
      await expect(pending).resolves.toEqual({ updated: true })
    })
  })

  // ── B-F2 广播缺失降级包装（plugin-rpc-setup 装配侧）──────────────────────────

  /** dispatch 回包帧（host → worker port postMessage 形态）。 */
  interface HostReplyFrame { // oe-exempt:20261027:test:测试夹具接口（合并产物内多节共用的 mock 形状契约）
    type: string
    response: { id?: number | string | null; result?: unknown; error?: { code: unknown; message: string } }
  }

  /**
   * 真实 PluginRpcServer + registerAllRpcMethods 全量装配：dispatch plugin.ui.* 请求，
   * 从 fake worker port 捕获回包。deps 按用例注入（broadcastFn 缺失 / 在场两分支）；
   * broadcastCalls 捕获在场分支的广播帧参数。
   */
  function assemble(deps: IPluginServiceDeps): {
    server: PluginRpcServer
    frames: HostReplyFrame[]
    broadcastCalls: unknown[][]
  } {
    const frames: HostReplyFrame[] = []
    const broadcastCalls: unknown[][] = []
    const port: WorkerPort = { postMessage: (m: unknown) => { frames.push(m as HostReplyFrame) } }
    const server = new PluginRpcServer()
    server.registerWorker('w1', port)
    const broadcastDeps: IPluginServiceDeps = deps.broadcastFn
      ? { ...deps, broadcastFn: (type: string, payload: unknown) => { broadcastCalls.push([type, payload]) } }
      : deps
    const ctx = {
      rpcServer: server,
      storage: new PluginStorage(),
      toolRegistry: new Map(),
      hookRegistry: new Map(),
      deps: broadcastDeps,
      handleUiRequest: vi.fn(),
      cancelUiRequest: vi.fn(),
      syncToolsToBridge: vi.fn(),
      getDescriptor: vi.fn(),
      sessionDataStore: { get: vi.fn(), set: vi.fn(), delete: vi.fn(), keys: vi.fn(() => []) },
      activeSessionResolver: new ActiveSessionResolver(broadcastDeps),
      commandRegistry: new Map(),
      sessionEvents: new SessionEventDispatch(server),
      entryInvalidation: new EntryInvalidationDispatch({ sessionExists: () => true }),
      mountPoints: [],
      deliverInvokeResult: vi.fn(),
      publishViewUpdate: vi.fn(),
      // broadcastHeaderActionUpdate 出线先写快照再广播（ADR-0097）——缺此字段 handler 抛
      // TypeError 走 error 回包，result 永为 undefined
      uiSnapshotStore: new PluginUiSnapshotStore(),
    } as unknown as RpcSetupContext
    registerAllRpcMethods(ctx)
    return { server, frames, broadcastCalls }
  }

  describe('B-F2 广播缺失降级包装（registerAllRpcMethods → wireRuntimeUiExits）', () => {
    let warnSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
      // 广播出线是模块级单例（ui-api「测试用 resetRuntimeUiExitsForTest 复位」）
      resetRuntimeUiExitsForTest()
      warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    })
    afterEach(() => {
      warnSpy.mockRestore()
    })

    it('broadcastFn 缺失：updateHeaderAction 回 {updated:false}（不谎报渲染端已收到）+ warn', async () => {
      const { server, frames } = assemble({})
      await server.dispatch('w1', {
        jsonrpc: '2.0',
        id: 2,
        method: 'plugin.ui.updateHeaderAction',
        params: { pluginId: 'plugin-a', headerActionId: 'ha1', sessionId: 's1', badge: '3' },
      })

      expect(frames).toHaveLength(1)
      expect(frames[0].response.result).toEqual({ updated: false })
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('plugin:headerActionUpdate broadcast dropped: no broadcastFn configured'),
      )
    })

    it('对照：broadcastFn 在场 → updateHeaderAction 成功且 plugin:headerActionUpdate 帧真正发出', async () => {
      const { server, frames, broadcastCalls } = assemble({
        broadcastFn: () => {},
      })
      await server.dispatch('w1', {
        jsonrpc: '2.0',
        id: 3,
        method: 'plugin.ui.updateHeaderAction',
        params: { pluginId: 'plugin-a', headerActionId: 'ha1', sessionId: 's1', badge: '3' },
      })

      expect(frames).toHaveLength(1)
      expect(frames[0].response.result).toEqual({ updated: true })
      expect(broadcastCalls).toHaveLength(1)
      const [type, payload] = broadcastCalls[0] as [string, Record<string, unknown>]
      expect(type).toBe('plugin:headerActionUpdate')
      expect(payload).toMatchObject({ pluginId: 'plugin-a', headerActionId: 'ha1', sessionId: 's1', badge: '3' })
    })
  })
});

// ════════════════ 来源: plugin-api-extended.test.ts ════════════════
describe('plugin-api-extended', () => {
  /**
   * Extended API 测试
   *
   * 验证 6 个 API 模块的 RPC handler（主线程侧）和 Worker 侧代理：
   *
   * - session-api：plugin.sessions.list / get / getActive / sendMessage
   * - config-api：plugin.config.get / getAll / set
   * - session-data-api：plugin.sessionData.get / set / delete / keys
   * - ui-api：plugin.ui.showSelect / showConfirm / showInput / notify
   * - agent-api：plugin.agent.setModel / getModel / getThinkingLevel / setThinkingLevel / getActiveTools
   * - workspace-api：plugin.workspace.rootPath / name / findFiles
   */





  // ── Helper: mock WorkerPort ────────────────────────────────────────

  function createMockPort(): WorkerPort & { messages: unknown[] } {
    const messages: unknown[] = []
    return {
      messages,
      postMessage(msg: unknown) {
        messages.push(msg)
      },
    }
  }

  function extractLastResponse(port: ReturnType<typeof createMockPort>): any {
    if (port.messages.length === 0) return { jsonrpc: '2.0', id: 0, result: undefined }
    const last = port.messages[port.messages.length - 1] as { response: RpcResponse }
    return last.response as any
  }

  // ── Helper: mock PluginRpcClient ───────────────────────────────────

  interface MockRpcClient { // oe-exempt:20261027:test:测试夹具接口（合并产物内多节共用的 mock 形状契约）
    requestCalls: Array<{ method: string; params: Record<string, unknown> }>
    requestResults: Map<string, unknown>
    onNotificationHandlers: Map<string, (params: unknown) => void>
    request: (method: string, params: Record<string, unknown>) => Promise<unknown>
    onNotification: (method: string, handler: (params: unknown) => void) => () => void
    notify: (method: string, params: Record<string, unknown>) => void
  }

  function createMockRpcClient(): MockRpcClient & PluginRpcClient {
    const requestCalls: Array<{ method: string; params: Record<string, unknown> }> = []
    const requestResults = new Map<string, unknown>()
    const onNotificationHandlers = new Map<string, (params: unknown) => void>()

    return {
      requestCalls,
      requestResults,
      onNotificationHandlers,
      request: (method: string, params: Record<string, unknown>) => {
        requestCalls.push({ method, params })
        const result = requestResults.get(method)
        return Promise.resolve(result !== undefined ? result : undefined)
      },
      onNotification: (method: string, handler: (params: unknown) => void) => {
        onNotificationHandlers.set(method, handler)
        return () => { onNotificationHandlers.delete(method) }
      },
      notify: (_method: string, _params: Record<string, unknown>) => {
        // not needed for tests
      },
    } as unknown as MockRpcClient & PluginRpcClient
  }

  // ══════════════════════════════════════════════════════════════════════
  // Session API
  // ══════════════════════════════════════════════════════════════════════

  describe('Session API — registerSessionRpcHandlers', () => {
    let rpc: PluginRpcServer
    let port: ReturnType<typeof createMockPort>
    let mockSessions: SessionInfo[]

    beforeEach(() => {
      rpc = new PluginRpcServer()
      mockSessions = [
        { id: 's1', label: 'Session 1', cwd: '/tmp', status: 'active', createdAt: 100, lastActiveAt: 200 },
        { id: 's2', label: 'Session 2', cwd: '/tmp', status: 'idle', createdAt: 300, lastActiveAt: 400 },
      ]

      registerSessionRpcHandlers(rpc, {
        listSessions: () => mockSessions,
        getSession: (id: string) => mockSessions.find(s => s.id === id),
        getActiveSession: () => mockSessions.find(s => s.status === 'active'),
        sendMessage: async (_sessionId: string, _role: string, _content: string, _requireCommand?: string) => ({ blocked: false }),
        // S3-W2：session 事件注册表（本测试不触事件投递，空表即可）
        sessionEvents: new SessionEventDispatch(rpc),
      })

      port = createMockPort()
      rpc.registerWorker('w1', port)
    })

    it('plugin.sessions.list → returns all sessions', async () => {
      await rpc.dispatch('w1', { jsonrpc: '2.0', id: 1, method: 'plugin.sessions.list', params: {} })
      const resp = extractLastResponse(port)
      assert.strictEqual(resp.id, 1)
      assert.ok('result' in resp)
      const sessions = resp.result as SessionInfo[]
      assert.strictEqual(sessions.length, 2)
      assert.strictEqual(sessions[0].id, 's1')
      assert.strictEqual(sessions[1].id, 's2')
    })

    it('plugin.sessions.get → returns session by id', async () => {
      await rpc.dispatch('w1', { jsonrpc: '2.0', id: 2, method: 'plugin.sessions.get', params: { sessionId: 's1' } })
      const resp = extractLastResponse(port)
      const session = resp.result as SessionInfo | undefined
      assert.ok(session)
      assert.strictEqual(session.id, 's1')
      assert.strictEqual(session.label, 'Session 1')
    })

    it('plugin.sessions.get → returns undefined for unknown id', async () => {
      await rpc.dispatch('w1', { jsonrpc: '2.0', id: 3, method: 'plugin.sessions.get', params: { sessionId: 'nonexistent' } })
      const resp = extractLastResponse(port)
      assert.strictEqual(resp.result, undefined)
    })

    it('plugin.sessions.getActive → returns active session', async () => {
      await rpc.dispatch('w1', { jsonrpc: '2.0', id: 4, method: 'plugin.sessions.getActive', params: {} })
      const resp = extractLastResponse(port)
      const session = resp.result as SessionInfo | undefined
      assert.ok(session)
      assert.strictEqual(session.id, 's1')
      assert.strictEqual(session.status, 'active')
    })

    it('plugin.sessions.getActive → undefined when no active session', async () => {
      mockSessions = [
        { id: 's2', label: 'Session 2', cwd: '/tmp', status: 'idle', createdAt: 300, lastActiveAt: 400 },
      ]
      await rpc.dispatch('w1', { jsonrpc: '2.0', id: 5, method: 'plugin.sessions.getActive', params: {} })
      const resp = extractLastResponse(port)
      assert.strictEqual(resp.result, undefined)
    })

    it('plugin.sessions.sendMessage → succeeds without error', async () => {
      await rpc.dispatch('w1', {
        jsonrpc: '2.0', id: 6, method: 'plugin.sessions.sendMessage',
        params: { sessionId: 's1', role: 'user', content: 'hello' },
      })
      const resp = extractLastResponse(port)
      assert.strictEqual(resp.id, 6)
      assert.ok('result' in resp, 'sendMessage should succeed')
    })
  })

  describe('Session API — createSessionApi (Worker side)', () => {
    let mockClient: MockRpcClient & PluginRpcClient

    beforeEach(() => {
      mockClient = createMockRpcClient()
    })

    it('list() sends plugin.sessions.list RPC', async () => {
      mockClient.requestResults.set('plugin.sessions.list', [
        { id: 's1', label: 'S1', cwd: '/tmp', status: 'active', createdAt: 100, lastActiveAt: 200 },
      ])
      const api = createSessionApi(mockClient, 'test-plugin')
      const result = await api.list()
      assert.strictEqual(result.length, 1)
      assert.strictEqual(result[0].id, 's1')
    })

    it('sendMessage() sends plugin.sessions.sendMessage RPC', async () => {
      const api = createSessionApi(mockClient, 'test-plugin')
      await api.sendMessage({ sessionId: 's1', role: 'user', content: 'hello' })
      const call = mockClient.requestCalls.find(c => c.method === 'plugin.sessions.sendMessage')
      assert.ok(call)
      assert.strictEqual((call.params as Record<string, unknown>).sessionId, 's1')
      assert.strictEqual((call.params as Record<string, unknown>).role, 'user')
    })

    it('onDidCreateSession registers and triggers on notification', async () => {
      const api = createSessionApi(mockClient, 'test-plugin')
      const collected: SessionInfo[] = []
      const disposable = api.onDidCreateSession((s) => { collected.push(s) })

      // 验证注册请求已发出
      const regCall = mockClient.requestCalls.find(c => c.method === 'plugin.sessions.registerCreate')
      assert.ok(regCall)
      const handlerId = (regCall.params as Record<string, unknown>).handlerId as string

      // 模拟通知（dispatchHandler 同步派发 → handler 同步调用）
      const notifHandler = mockClient.onNotificationHandlers.get('plugin.sessions.didCreate')
      assert.ok(notifHandler)
      notifHandler({ handlerId, session: { id: 's3', label: 'S3', cwd: '/tmp', status: 'active', createdAt: 500, lastActiveAt: 500 } })

      assert.strictEqual(collected.length, 1)
      assert.strictEqual(collected[0].id, 's3')

      disposable.dispose()
    })
  })

  // ══════════════════════════════════════════════════════════════════════
  // Config API
  // ══════════════════════════════════════════════════════════════════════

  describe('Config API — registerConfigRpcHandlers', () => {
    let rpc: PluginRpcServer
    let port: ReturnType<typeof createMockPort>
    const configStore = new Map<string, unknown>()

    beforeEach(() => {
      rpc = new PluginRpcServer()
      configStore.clear()
      configStore.set('theme', 'dark')
      configStore.set('timeout', 5000)

      const deps: ConfigHandlers = {
        get: async (_pluginId: string, key: string) => configStore.get(key),
        getAll: async (_pluginId: string) => {
          const result: Record<string, unknown> = {}
          for (const [k, v] of configStore) result[k] = v
          return result
        },
        set: async (_pluginId: string, key: string, value: unknown) => {
          configStore.set(key, value)
        },
      }

      registerConfigRpcHandlers(rpc, deps)
      port = createMockPort()
      rpc.registerWorker('w1', port)
    })

    it('plugin.config.get → returns stored value', async () => {
      await rpc.dispatch('w1', { jsonrpc: '2.0', id: 1, method: 'plugin.config.get', params: { pluginId: 'p', key: 'theme' } })
      const resp = extractLastResponse(port)
      assert.strictEqual(resp.result, 'dark')
    })

    it('plugin.config.get → undefined for unknown key', async () => {
      await rpc.dispatch('w1', { jsonrpc: '2.0', id: 2, method: 'plugin.config.get', params: { pluginId: 'p', key: 'missing' } })
      const resp = extractLastResponse(port)
      assert.strictEqual(resp.result, undefined)
    })

    it('plugin.config.getAll → returns all config', async () => {
      await rpc.dispatch('w1', { jsonrpc: '2.0', id: 3, method: 'plugin.config.getAll', params: { pluginId: 'p' } })
      const resp = extractLastResponse(port)
      const all = resp.result as Record<string, unknown>
      assert.strictEqual(all.theme, 'dark')
      assert.strictEqual(all.timeout, 5000)
    })

    it('plugin.config.set → stores value', async () => {
      await rpc.dispatch('w1', { jsonrpc: '2.0', id: 4, method: 'plugin.config.set', params: { pluginId: 'p', key: 'fontSize', value: 14 } })
      const resp = extractLastResponse(port)
      assert.ok('result' in resp, 'set should succeed')
      assert.strictEqual(configStore.get('fontSize'), 14)
    })

    it('plugin.config.set → overwrites existing value', async () => {
      await rpc.dispatch('w1', { jsonrpc: '2.0', id: 5, method: 'plugin.config.set', params: { pluginId: 'p', key: 'theme', value: 'light' } })
      assert.strictEqual(configStore.get('theme'), 'light')
    })
  })

  describe('Config API — createConfigApi (Worker side)', () => {
    let mockClient: MockRpcClient & PluginRpcClient

    beforeEach(() => {
      mockClient = createMockRpcClient()
    })

    it('get() sends plugin.config.get RPC', async () => {
      mockClient.requestResults.set('plugin.config.get', 'dark')
      const api = createConfigApi(mockClient, 'test-plugin')
      const val = await api.get('theme')
      assert.strictEqual(val, 'dark')
    })

    it('getAll() sends plugin.config.getAll RPC', async () => {
      mockClient.requestResults.set('plugin.config.getAll', { theme: 'dark', timeout: 5000 })
      const api = createConfigApi(mockClient, 'test-plugin')
      const all = await api.getAll()
      assert.strictEqual(all.theme, 'dark')
      assert.strictEqual(all.timeout, 5000)
    })

    it('set() sends plugin.config.set RPC', async () => {
      const api = createConfigApi(mockClient, 'test-plugin')
      await api.set('fontSize', 14)
      const call = mockClient.requestCalls.find(c => c.method === 'plugin.config.set')
      assert.ok(call)
      assert.strictEqual((call.params as Record<string, unknown>).key, 'fontSize')
    })
  })

  // ══════════════════════════════════════════════════════════════════════
  // SessionData API
  // ══════════════════════════════════════════════════════════════════════

  describe('SessionData API — registerSessionDataRpcHandlers', () => {
    let rpc: PluginRpcServer
    let port: ReturnType<typeof createMockPort>
    let store: SessionDataStore

    beforeEach(() => {
      rpc = new PluginRpcServer()
      store = new SessionDataStore('')

      const deps: SessionDataHandlers = {
        get: (sid, key) => store.get(sid, key),
        set: (sid, key, val) => store.set(sid, key, val),
        delete: (sid, key) => store.delete(sid, key),
        keys: (sid) => store.keys(sid),
      }

      registerSessionDataRpcHandlers(rpc, deps)
      port = createMockPort()
      rpc.registerWorker('w1', port)
    })

    it('plugin.sessionData.set → updates cache', async () => {
      await rpc.dispatch('w1', {
        jsonrpc: '2.0', id: 1, method: 'plugin.sessionData.set',
        params: { sessionId: 's1', key: 'goal-state', value: { active: true } },
      })
      const resp = extractLastResponse(port)
      assert.ok('result' in resp)

      // 验证缓存
      assert.deepStrictEqual(store.get('s1', 'goal-state'), { active: true })
    })

    it('plugin.sessionData.get → reads from cache', async () => {
      // 预先填充缓存
      store.set('s1', 'goal-state', { active: true })

      await rpc.dispatch('w1', {
        jsonrpc: '2.0', id: 2, method: 'plugin.sessionData.get',
        params: { sessionId: 's1', key: 'goal-state' },
      })
      const resp = extractLastResponse(port)
      assert.deepStrictEqual(resp.result, { active: true })
    })

    it('plugin.sessionData.get → undefined for missing session', async () => {
      await rpc.dispatch('w1', {
        jsonrpc: '2.0', id: 3, method: 'plugin.sessionData.get',
        params: { sessionId: 'nonexistent', key: 'goal-state' },
      })
      const resp = extractLastResponse(port)
      assert.strictEqual(resp.result, undefined)
    })

    it('plugin.sessionData.get → undefined for missing key', async () => {
      store.set('s1', 'other', 'val')

      await rpc.dispatch('w1', {
        jsonrpc: '2.0', id: 4, method: 'plugin.sessionData.get',
        params: { sessionId: 's1', key: 'missing' },
      })
      const resp = extractLastResponse(port)
      assert.strictEqual(resp.result, undefined)
    })

    it('plugin.sessionData.delete → removes from cache', async () => {
      store.set('s1', 'goal-state', 'data')

      await rpc.dispatch('w1', {
        jsonrpc: '2.0', id: 5, method: 'plugin.sessionData.delete',
        params: { sessionId: 's1', key: 'goal-state' },
      })
      assert.strictEqual(store.get('s1', 'goal-state'), undefined)
    })

    it('plugin.sessionData.keys → returns all keys', async () => {
      store.set('s1', 'k1', 'v1')
      store.set('s1', 'k2', 'v2')

      await rpc.dispatch('w1', {
        jsonrpc: '2.0', id: 6, method: 'plugin.sessionData.keys',
        params: { sessionId: 's1' },
      })
      const resp = extractLastResponse(port)
      assert.deepStrictEqual(resp.result, ['k1', 'k2'])
    })

    it('plugin.sessionData.keys → empty for missing session', async () => {
      await rpc.dispatch('w1', {
        jsonrpc: '2.0', id: 7, method: 'plugin.sessionData.keys',
        params: { sessionId: 'nonexistent' },
      })
      const resp = extractLastResponse(port)
      assert.deepStrictEqual(resp.result, [])
    })
  })

  describe('SessionData API — createSessionDataApi (Worker side)', () => {
    let mockClient: MockRpcClient & PluginRpcClient

    beforeEach(() => {
      mockClient = createMockRpcClient()
    })

    it('set() sends plugin.sessionData.set RPC', async () => {
      const api = createSessionDataApi(mockClient, 'test-plugin')
      await api.set('s1', 'key1', { data: 42 })
      const call = mockClient.requestCalls.find(c => c.method === 'plugin.sessionData.set')
      assert.ok(call)
      assert.strictEqual((call.params as Record<string, unknown>).sessionId, 's1')
      assert.strictEqual((call.params as Record<string, unknown>).key, 'key1')
    })

    it('keys() sends plugin.sessionData.keys RPC', async () => {
      mockClient.requestResults.set('plugin.sessionData.keys', ['k1', 'k2'])
      const api = createSessionDataApi(mockClient, 'test-plugin')
      const keys = await api.keys('s1')
      assert.deepStrictEqual(keys, ['k1', 'k2'])
    })
  })

  // ══════════════════════════════════════════════════════════════════════
  // UI API
  // ══════════════════════════════════════════════════════════════════════

  describe('UI API — registerUiRpcHandlers', () => {
    let rpc: PluginRpcServer
    let port: ReturnType<typeof createMockPort>
    let lastNotify: { level: string; message: string } | null = null

    beforeEach(() => {
      rpc = new PluginRpcServer()
      lastNotify = null

      const deps: UiHandlers = {
        showSelect: async () => 'option2',
        showConfirm: async () => true,
        showInput: async () => 'user input',
        notify: async (_pluginId: string, level: string, message: string) => {
          lastNotify = { level, message }
        },
      }

      registerUiRpcHandlers(rpc, deps)
      port = createMockPort()
      rpc.registerWorker('w1', port)
    })

    it('plugin.ui.showSelect → returns chosen option', async () => {
      await rpc.dispatch('w1', {
        jsonrpc: '2.0', id: 1, method: 'plugin.ui.showSelect',
        params: { pluginId: 'p', title: 'Pick', options: ['a', 'b', 'c'] },
      })
      const resp = extractLastResponse(port)
      assert.strictEqual(resp.result, 'option2')
    })

    it('plugin.ui.showConfirm → returns boolean', async () => {
      await rpc.dispatch('w1', {
        jsonrpc: '2.0', id: 2, method: 'plugin.ui.showConfirm',
        params: { pluginId: 'p', title: 'Confirm', message: 'Sure?' },
      })
      const resp = extractLastResponse(port)
      assert.strictEqual(resp.result, true)
    })

    it('plugin.ui.showInput → returns input string', async () => {
      await rpc.dispatch('w1', {
        jsonrpc: '2.0', id: 3, method: 'plugin.ui.showInput',
        params: { pluginId: 'p', title: 'Input', defaultValue: 'default' },
      })
      const resp = extractLastResponse(port)
      assert.strictEqual(resp.result, 'user input')
    })

    it('plugin.ui.notify → calls notify handler', async () => {
      await rpc.dispatch('w1', {
        jsonrpc: '2.0', id: 4, method: 'plugin.ui.notify',
        params: { pluginId: 'p', level: 'info', message: 'test message' },
      })
      assert.strictEqual(lastNotify?.level, 'info')
      assert.strictEqual(lastNotify?.message, 'test message')
    })
  })

  describe('UI API — createUiApi (Worker side)', () => {
    let mockClient: MockRpcClient & PluginRpcClient

    beforeEach(() => {
      mockClient = createMockRpcClient()
      mockClient.requestResults.set('plugin.ui.showConfirm', true)
      mockClient.requestResults.set('plugin.ui.showSelect', 'opt1')
      mockClient.requestResults.set('plugin.ui.showInput', 'hello')
    })

    it('showConfirm() sends plugin.ui.showConfirm RPC', async () => {
      const api = createUiApi(mockClient, 'test-plugin')
      const result = await api.showConfirm('Title', 'Message?')
      assert.strictEqual(result, true)
      const call = mockClient.requestCalls.find(c => c.method === 'plugin.ui.showConfirm')
      assert.ok(call)
    })

    it('showSelect() returns option', async () => {
      const api = createUiApi(mockClient, 'test-plugin')
      const result = await api.showSelect('Pick', ['a', 'b'])
      assert.strictEqual(result, 'opt1')
    })

    it('showInput() returns input', async () => {
      const api = createUiApi(mockClient, 'test-plugin')
      const result = await api.showInput('Input')
      assert.strictEqual(result, 'hello')
    })

    it('notify() sends plugin.ui.notify RPC', async () => {
      const api = createUiApi(mockClient, 'test-plugin')
      await api.notify('info', 'hello')
      const call = mockClient.requestCalls.find(c => c.method === 'plugin.ui.notify')
      assert.ok(call)
      assert.strictEqual((call.params as Record<string, unknown>).level, 'info')
      assert.strictEqual((call.params as Record<string, unknown>).message, 'hello')
    })
  })

  // ══════════════════════════════════════════════════════════════════════
  // Agent API
  // ══════════════════════════════════════════════════════════════════════

  describe('Agent API — registerAgentRpcHandlers', () => {
    let rpc: PluginRpcServer
    let port: ReturnType<typeof createMockPort>
    let currentModel: string
    let currentThinking: string
    let activeTools: string[]

    beforeEach(() => {
      rpc = new PluginRpcServer()
      currentModel = 'gpt-4'
      currentThinking = 'high'
      activeTools = ['goal_manager', 'todo']

      registerAgentRpcHandlers(rpc, {
        getModel: () => currentModel,
        setModel: (model: string) => { currentModel = model; return '' },
        getThinkingLevel: () => currentThinking,
        setThinkingLevel: (level: string) => { currentThinking = level; return '' },
        getActiveTools: () => activeTools,
      })

      port = createMockPort()
      rpc.registerWorker('w1', port)
    })

    it('plugin.agent.getModel → returns current model', async () => {
      await rpc.dispatch('w1', { jsonrpc: '2.0', id: 1, method: 'plugin.agent.getModel', params: {} })
      const resp = extractLastResponse(port)
      assert.strictEqual(resp.result, 'gpt-4')
    })

    it('plugin.agent.setModel → updates model', async () => {
      await rpc.dispatch('w1', { jsonrpc: '2.0', id: 2, method: 'plugin.agent.setModel', params: { pluginId: 'p', model: 'claude-3' } })
      assert.strictEqual(currentModel, 'claude-3')
    })

    it('plugin.agent.getThinkingLevel → returns level', async () => {
      await rpc.dispatch('w1', { jsonrpc: '2.0', id: 3, method: 'plugin.agent.getThinkingLevel', params: {} })
      const resp = extractLastResponse(port)
      assert.strictEqual(resp.result, 'high')
    })

    it('plugin.agent.setThinkingLevel → updates level', async () => {
      await rpc.dispatch('w1', { jsonrpc: '2.0', id: 4, method: 'plugin.agent.setThinkingLevel', params: { pluginId: 'p', level: 'low' } })
      assert.strictEqual(currentThinking, 'low')
    })

    it('plugin.agent.getActiveTools → returns tool list', async () => {
      await rpc.dispatch('w1', { jsonrpc: '2.0', id: 5, method: 'plugin.agent.getActiveTools', params: {} })
      const resp = extractLastResponse(port)
      assert.deepStrictEqual(resp.result, ['goal_manager', 'todo'])
    })
  })

  describe('Agent API — createAgentApi (Worker side)', () => {
    let mockClient: MockRpcClient & PluginRpcClient

    beforeEach(() => {
      mockClient = createMockRpcClient()
      mockClient.requestResults.set('plugin.agent.getModel', 'gpt-4')
      mockClient.requestResults.set('plugin.agent.getThinkingLevel', 'high')
      mockClient.requestResults.set('plugin.agent.getActiveTools', ['goal_manager'])
    })

    it('getModel() sends plugin.agent.getModel RPC', async () => {
      const api = createAgentApi(mockClient, 'test-plugin')
      const model = await api.getModel()
      assert.strictEqual(model, 'gpt-4')
    })

    it('setModel() sends plugin.agent.setModel RPC', async () => {
      const api = createAgentApi(mockClient, 'test-plugin')
      await api.setModel('claude-3')
      const call = mockClient.requestCalls.find(c => c.method === 'plugin.agent.setModel')
      assert.ok(call)
      assert.strictEqual((call.params as Record<string, unknown>).model, 'claude-3')
    })

    it('getActiveTools() returns tools', async () => {
      const api = createAgentApi(mockClient, 'test-plugin')
      const tools = await api.getActiveTools()
      assert.deepStrictEqual(tools, ['goal_manager'])
    })
  })

  // ══════════════════════════════════════════════════════════════════════
  // Workspace API
  // ══════════════════════════════════════════════════════════════════════

  describe('Workspace API — registerWorkspaceRpcHandlers', () => {
    let rpc: PluginRpcServer
    let port: ReturnType<typeof createMockPort>

    beforeEach(() => {
      rpc = new PluginRpcServer()

      registerWorkspaceRpcHandlers(rpc, {
        getRootPath: () => '/test/workspace',
        getName: () => 'workspace',
        findFiles: async (pattern: string) => {
          if (pattern === '*.ts') return ['a.ts', 'b.ts']
          return []
        },
      })

      port = createMockPort()
      rpc.registerWorker('w1', port)
    })

    it('plugin.workspace.rootPath → returns root path', async () => {
      await rpc.dispatch('w1', { jsonrpc: '2.0', id: 1, method: 'plugin.workspace.rootPath', params: {} })
      const resp = extractLastResponse(port)
      assert.strictEqual(resp.result, '/test/workspace')
    })

    it('plugin.workspace.name → returns workspace name', async () => {
      await rpc.dispatch('w1', { jsonrpc: '2.0', id: 2, method: 'plugin.workspace.name', params: {} })
      const resp = extractLastResponse(port)
      assert.strictEqual(resp.result, 'workspace')
    })

    it('plugin.workspace.findFiles → returns matched files', async () => {
      await rpc.dispatch('w1', {
        jsonrpc: '2.0', id: 3, method: 'plugin.workspace.findFiles',
        params: { pattern: '*.ts' },
      })
      const resp = extractLastResponse(port)
      assert.deepStrictEqual(resp.result, ['a.ts', 'b.ts'])
    })

    it('plugin.workspace.findFiles → empty array for no matches', async () => {
      await rpc.dispatch('w1', {
        jsonrpc: '2.0', id: 4, method: 'plugin.workspace.findFiles',
        params: { pattern: '*.js' },
      })
      const resp = extractLastResponse(port)
      assert.deepStrictEqual(resp.result, [])
    })
  })

  describe('Workspace API — createWorkspaceApi (Worker side)', () => {
    let mockClient: MockRpcClient & PluginRpcClient

    beforeEach(() => {
      mockClient = createMockRpcClient()
      mockClient.requestResults.set('plugin.workspace.rootPath', '/test/workspace')
      mockClient.requestResults.set('plugin.workspace.name', 'workspace')
    })

    it('rootPath and name are cached from RPC on creation', async () => {
      const api = createWorkspaceApi(mockClient, 'test-plugin')
      // 等初始化 RPC 缓存（fire-and-forget 微任务链）：让渡一轮宏任务即已落定
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.strictEqual(api.rootPath, '/test/workspace')
      assert.strictEqual(api.name, 'workspace')
    })

    it('findFiles() sends plugin.workspace.findFiles RPC', async () => {
      mockClient.requestResults.set('plugin.workspace.findFiles', ['a.ts', 'b.ts'])
      const api = createWorkspaceApi(mockClient, 'test-plugin')
      const files = await api.findFiles('*.ts')
      assert.deepStrictEqual(files, ['a.ts', 'b.ts'])
      const call = mockClient.requestCalls.find(c => c.method === 'plugin.workspace.findFiles')
      assert.ok(call)
      assert.strictEqual((call.params as Record<string, unknown>).pattern, '*.ts')
    })
  })
});

// ════════════════ 来源: plugin-injection-guard.test.ts ════════════════
describe('plugin-injection-guard', () => {
  /**
   * SEC-A5 插件路径注入防御测试
   *
   * 背景：sessionData 与 PluginStorage 的持久化路径此前由插件 RPC 传入的
   * sessionId / pluginId 直接 join 拼出（`${sessionId}.json`、`plugins/<pluginId>/…`），
   * API 入口 `params.sessionId as string` 零校验，`../../` 可越出数据目录
   * 读/写/删任意 .json。
   *
   * 本文件两层验证（均用真实临时目录验证文件系统副作用，不 mock fs）：
   *   1. RPC 入口层：session-data-api / storage-api 的全部方法拒绝遍历/非字符串
   *      标识符，返回 INVALID_SESSION_ID / INVALID_KEY / INVALID_PLUGIN_ID
   *      结构化错误（message 含白名单 regex 指导），且数据目录外零文件副作用。
   *   2. store 深度防御层：绕过 RPC 入口直接调 SessionDataStore / PluginStorage，
   *      path.resolve 防御同样拒绝越出数据目录的路径拼接。
   */



  /** 白名单 regex（与 validation.ts / store 层错误 message 中的字面量一致） */
  const SAFE_KEY_REGEX_LITERAL = '/^[A-Za-z0-9._-]{1,128}$/'

  /** 捕获 dispatched RPC response 的 mock Worker port */
  function createCapturingPort() {
    const sent: unknown[] = []
    return { port: { postMessage: (msg: unknown) => sent.push(msg) }, sent }
  }

  /** 建一个隔离的真实临时目录：root/config 作为数据目录（configDir），攻击目标即 root 本层 */
  function makeTempRoot(): { root: string; configDir: string; cleanup: () => void } {
    const root = mkdtempSync(join(tmpdir(), 'plugin-injection-guard-'))
    const configDir = join(root, 'config')
    mkdirSync(configDir, { recursive: true })
    return {
      root,
      configDir,
      cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }),
    }
  }

  /** 构造 RPC 测试台：rpcServer + capturing port，返回 dispatch helper */
  function makeRpcHarness() {
    const rpcServer = new PluginRpcServer()
    const capturing = createCapturingPort()
    rpcServer.registerWorker('worker-1', capturing.port)
    let nextId = 1
    const dispatch = async (method: string, params: Record<string, unknown>): Promise<RpcResponse> => {
      capturing.sent.length = 0
      await rpcServer.dispatch('worker-1', { jsonrpc: '2.0', id: nextId++, method, params })
      return (capturing.sent[0] as { response: RpcResponse }).response
    }
    return { rpcServer, dispatch }
  }

  function errorOf(resp: RpcResponse): { code?: unknown; message?: string } {
    expect(resp).toHaveProperty('error')
    return (resp as { error: { code?: unknown; message?: string } }).error
  }

  // ══════════════════════════════════════════════════════════════════
  // 1. RPC 入口层 — sessionData
  // ══════════════════════════════════════════════════════════════════

  describe('SEC-A5 sessionData RPC entry validation', () => {
    it('SEC-A5: sessionData.set with sessionId "../../evil" returns INVALID_SESSION_ID with regex guidance and writes nothing outside the data dir', async () => {
      const { root, configDir, cleanup } = makeTempRoot()
      const store = new SessionDataStore(configDir)
      const { rpcServer, dispatch } = makeRpcHarness()
      registerSessionDataRpcHandlers(rpcServer, {
        get: (sid, key) => store.get(sid, key),
        set: (sid, key, val) => store.set(sid, key, val),
        delete: (sid, key) => store.delete(sid, key),
        keys: (sid) => store.keys(sid),
      })

      // '../../evil' 被同域校验拒（INVALID_SESSION_ID）——深度防御层不得放行遍历载荷
      const resp = await dispatch('plugin.sessionData.set', {
        sessionId: '../../evil', key: 'k', value: 'v',
      })
      const err = errorOf(resp)
      expect(err.code).toBe('INVALID_SESSION_ID')
      expect(err.message).toContain('sessionId')
      expect(err.message).toContain(SAFE_KEY_REGEX_LITERAL)

      // 文件系统副作用：数据目录外无新文件，session 存储树根本未创建
      expect(existsSync(join(root, 'evil.json'))).toBe(false)
      expect(existsSync(getSessionStoreDir(configDir))).toBe(false)

      store.dispose()
      cleanup()
    })

    it('SEC-A5: all four sessionData RPC methods reject traversal sessionId', async () => {
      const store = new SessionDataStore('')
      const { rpcServer, dispatch } = makeRpcHarness()
      registerSessionDataRpcHandlers(rpcServer, {
        get: (sid, key) => store.get(sid, key),
        set: (sid, key, val) => store.set(sid, key, val),
        delete: (sid, key) => store.delete(sid, key),
        keys: (sid) => store.keys(sid),
      })

      const cases: Array<[string, Record<string, unknown>]> = [
        ['plugin.sessionData.get', { sessionId: '../..', key: 'k' }],
        ['plugin.sessionData.set', { sessionId: '../..', key: 'k', value: 'v' }],
        ['plugin.sessionData.delete', { sessionId: '../..', key: 'k' }],
        ['plugin.sessionData.keys', { sessionId: '../..' }],
      ]
      for (const [method, params] of cases) {
        const err = errorOf(await dispatch(method, params))
        expect(err.code, `${method} should reject with INVALID_SESSION_ID`).toBe('INVALID_SESSION_ID')
        expect(err.message).toContain(SAFE_KEY_REGEX_LITERAL)
      }
      store.dispose()
    })

    it('SEC-A5: sessionData rejects traversal key "../../evil" with INVALID_KEY', async () => {
      const store = new SessionDataStore('')
      const { rpcServer, dispatch } = makeRpcHarness()
      registerSessionDataRpcHandlers(rpcServer, {
        get: (sid, key) => store.get(sid, key),
        set: (sid, key, val) => store.set(sid, key, val),
        delete: (sid, key) => store.delete(sid, key),
        keys: (sid) => store.keys(sid),
      })

      const resp = await dispatch('plugin.sessionData.set', {
        sessionId: 's1', key: '../../evil', value: 'v',
      })
      const err = errorOf(resp)
      expect(err.code).toBe('INVALID_KEY')
      expect(err.message).toContain('key')
      expect(err.message).toContain(SAFE_KEY_REGEX_LITERAL)
      store.dispose()
    })

    it('SEC-A5: sessionData rejects non-string sessionId (number) with INVALID_SESSION_ID', async () => {
      const store = new SessionDataStore('')
      const { rpcServer, dispatch } = makeRpcHarness()
      registerSessionDataRpcHandlers(rpcServer, {
        get: (sid, key) => store.get(sid, key),
        set: (sid, key, val) => store.set(sid, key, val),
        delete: (sid, key) => store.delete(sid, key),
        keys: (sid) => store.keys(sid),
      })

      const resp = await dispatch('plugin.sessionData.keys', { sessionId: 12345 })
      const err = errorOf(resp)
      expect(err.code).toBe('INVALID_SESSION_ID')
      expect(err.message).toContain('sessionId')
      store.dispose()
    })
  })

  // ══════════════════════════════════════════════════════════════════
  // 2. RPC 入口层 — storage（pluginId 注入）
  // ══════════════════════════════════════════════════════════════════

  describe('SEC-A5 storage RPC entry validation', () => {
    it('SEC-A5: plugin.storage.global.set with pluginId "../.." returns INVALID_PLUGIN_ID and writes nothing outside the plugins dir', async () => {
      const { root, configDir, cleanup } = makeTempRoot()
      const storage = new PluginStorage()
      storage.init(configDir, '/test/project')
      const { rpcServer, dispatch } = makeRpcHarness()
      registerStorageRpcHandlers(rpcServer, storageHandlersFrom(storage))

      // '../..' → <configDir>/plugins/../.. → resolve → <root>；无防御时 globalState.json 会写到 <root>/
      const resp = await dispatch('plugin.storage.global.set', {
        pluginId: '../..', key: 'k', value: 'v',
      })
      const err = errorOf(resp)
      expect(err.code).toBe('INVALID_PLUGIN_ID')
      expect(err.message).toContain('pluginId')
      expect(err.message).toContain(SAFE_KEY_REGEX_LITERAL)

      // 文件系统副作用：<root> 下无逃逸文件；plugins 目录由 init() 合法创建，
      // 但内部应无任何落盘（攻击请求未建立分区）
      expect(existsSync(join(root, 'globalState.json'))).toBe(false)
      expect(readdirSync(join(root, 'config', 'plugins'))).toEqual([])

      storage.dispose()
      cleanup()
    })

    it('SEC-A5: all eight storage RPC methods reject traversal pluginId', async () => {
      const { configDir, cleanup } = makeTempRoot()
      const storage = new PluginStorage()
      storage.init(configDir, '/test/project')
      const { rpcServer, dispatch } = makeRpcHarness()
      registerStorageRpcHandlers(rpcServer, storageHandlersFrom(storage))

      for (const scope of ['global', 'workspace'] as const) {
        const cases: Array<[string, Record<string, unknown>]> = [
          [`plugin.storage.${scope}.get`, { pluginId: '../../evil' }],
          [`plugin.storage.${scope}.set`, { pluginId: '../../evil', key: 'k', value: 'v' }],
          [`plugin.storage.${scope}.delete`, { pluginId: '../../evil', key: 'k' }],
          [`plugin.storage.${scope}.keys`, { pluginId: '../../evil' }],
        ]
        for (const [method, params] of cases) {
          const err = errorOf(await dispatch(method, params))
          expect(err.code, `${method} should reject with INVALID_PLUGIN_ID`).toBe('INVALID_PLUGIN_ID')
          expect(err.message).toContain(SAFE_KEY_REGEX_LITERAL)
        }
      }
      storage.dispose()
      cleanup()
    })
  })

  // ══════════════════════════════════════════════════════════════════
  // 3. 合法标识符全通过（白名单不误伤）
  // ══════════════════════════════════════════════════════════════════

  describe('SEC-A5 legal identifiers pass end-to-end', () => {
    it('SEC-A5: legal keys containing ".", "_", "-" roundtrip through sessionData RPC', async () => {
      const { configDir, cleanup } = makeTempRoot()
      const store = new SessionDataStore(configDir)
      const { rpcServer, dispatch } = makeRpcHarness()
      registerSessionDataRpcHandlers(rpcServer, {
        get: (sid, key) => store.get(sid, key),
        set: (sid, key, val) => store.set(sid, key, val),
        delete: (sid, key) => store.delete(sid, key),
        keys: (sid) => store.keys(sid),
      })

      const sessionId = 's-1.a_b'
      const key = 'k.2-x_y'
      const setResp = await dispatch('plugin.sessionData.set', { sessionId, key, value: 'v' })
      expect((setResp as { error?: unknown }).error).toBeUndefined()

      const getResp = await dispatch('plugin.sessionData.get', { sessionId, key })
      expect((getResp as { result?: unknown }).result).toBe('v')

      const keysResp = await dispatch('plugin.sessionData.keys', { sessionId })
      expect((keysResp as { result?: string[] }).result).toEqual([key])

      // 合法 sessionId 正常落盘（session 存储树域 4 分区文件）
      store.flushSession(sessionId)
      expect(existsSync(getSessionPluginDataPath(sessionId, configDir))).toBe(true)

      store.dispose()
      cleanup()
    })

    it('SEC-A5: legal pluginId containing ".", "_", "-" roundtrips through storage RPC (global + workspace)', async () => {
      const { configDir, cleanup } = makeTempRoot()
      const storage = new PluginStorage()
      storage.init(configDir, '/test/project')
      const { rpcServer, dispatch } = makeRpcHarness()
      registerStorageRpcHandlers(rpcServer, storageHandlersFrom(storage))

      const pluginId = 'test-plugin_1.0'
      const setResp = await dispatch('plugin.storage.global.set', { pluginId, key: 'name', value: 'hello' })
      expect((setResp as { error?: unknown }).error).toBeUndefined()

      const getResp = await dispatch('plugin.storage.global.get', { pluginId, key: 'name' })
      expect((getResp as { result?: unknown }).result).toBe('hello')

      const wsResp = await dispatch('plugin.storage.workspace.set', { pluginId, key: 'w', value: 1 })
      expect((wsResp as { error?: unknown }).error).toBeUndefined()

      storage.flushAll()
      const pluginDir = join(configDir, 'plugins', pluginId)
      expect(existsSync(join(pluginDir, 'globalState.json'))).toBe(true)
      const files = readdirSync(pluginDir)
      expect(files.some(f => f.startsWith('workspace-') && f.endsWith('.json'))).toBe(true)

      storage.dispose()
      cleanup()
    })
  })

  // ══════════════════════════════════════════════════════════════════
  // 4. store 层 resolve 深度防御（绕过 RPC 入口直接调用）
  // ══════════════════════════════════════════════════════════════════

  describe('SEC-A5 store-layer resolve defense (bypassing entry layer)', () => {
    it('SEC-A5: SessionDataStore directly rejects traversal sessionId on get/set/keys/clearSession', async () => {
      const { root, configDir, cleanup } = makeTempRoot()
      const store = new SessionDataStore(configDir)

      // load 路径（get/keys/首次 set 都经 loadPartitionSync）：
      // resolve 防御抛 INVALID_SESSION_ID，且不被 loadPartitionSync 的 ENOENT catch 吞掉
      for (const fn of [
        () => store.get('../../evil', 'k'),
        () => store.set('../../evil', 'k', 'v'),
        () => store.keys('../../evil'),
      ]) {
        try {
          fn()
          expect.unreachable('should have thrown')
        } catch (err) {
          expect((err as { code?: unknown }).code).toBe('INVALID_SESSION_ID')
          // store 层校验域 = isPiSessionId（与 shared 推导函数族同域，比入口层窄集更严）
          expect((err as Error).message).toContain('pi session id domain')
        }
      }
      // clearSession 已 async（B5 trash 软删除）——防御拒绝转为 rejection（仍先于任何状态变更）
      await expect(store.clearSession('../../evil')).rejects.toMatchObject({ code: 'INVALID_SESSION_ID' })

      // persist 路径与 load 共用 resolveSessionFilePath；即使构造出 dirty 分区
      // （正常途径不可能——set 先被 load 拦截），flush 也无法把文件写到目录外。
      // 此处断言：所有尝试后数据目录外零文件、session-data 目录未创建。
      store.flushAll()
      expect(existsSync(join(root, 'evil.json'))).toBe(false)
      expect(existsSync(join(configDir, 'session-data'))).toBe(false)

      store.dispose()
      cleanup()
    })

    it('SEC-A5: PluginStorage directly rejects traversal pluginId on get/set', () => {
      const { root, configDir, cleanup } = makeTempRoot()
      const storage = new PluginStorage()
      storage.init(configDir, '/test/project')

      // load 路径（get 触发 lazy load；set 首次访问分区同样触发）：
      // getFilePath 的 resolve 防御抛 INVALID_PLUGIN_ID
      for (const fn of [
        () => storage.get('../../evil', 'k'),
        () => storage.set('../../evil', 'k', 'v'),
        () => storage.keys('../../evil'),
      ]) {
        try {
          fn()
          expect.unreachable('should have thrown')
        } catch (err) {
          expect((err as { code?: unknown }).code).toBe('INVALID_PLUGIN_ID')
          expect((err as Error).message).toContain(SAFE_KEY_REGEX_LITERAL)
        }
      }

      // persist 路径与 load 共用 getFilePath；尝试任何路径后无逃逸文件
      storage.flushAll()
      expect(existsSync(join(root, 'globalState.json'))).toBe(false)

      storage.dispose()
      cleanup()
    })
  })
});

// ════════════════ 来源: plugin-session-data-cache.test.ts ════════════════
describe('plugin-session-data-cache', () => {
  /**
   * SessionData Local Cache + Flush — TDD tests for BG2 Task 4 (P0-1 C6 重写)
   *
   * 经 SessionDataStore 的公共 KV API（get/set/delete/keys/flush）验证：
   *   - 容量上限（per-session，默认 10MB）
   *   - flush 语义（dirty → 持久化 → 可重载）
   *   - 定时 flush（5s interval）
   *   - clearSession 清理
   * 内部 dirty/cache/size 由 WriteBackCache 封装，测试不再直接触碰内部 Map。
   */



  const mkdtempP = promisify(mkdtemp)
  const rmP = promisify(rm)

  const MAX_TEST_SIZE = 200 // Small limit for capacity test

  /** Build a mock RPC port that captures dispatched responses */
  function createCapturingPort() {
    const sent: unknown[] = []
    return {
      port: { postMessage: (msg: unknown) => sent.push(msg) },
      sent,
    }
  }

  // ══════════════════════════════════════════════════════════════════
  // SessionData RPC Handlers — cache, capacity, keys
  // ══════════════════════════════════════════════════════════════════

  describe('SessionData RPC Handlers (Cache + Capacity)', () => {
    let rpcServer: PluginRpcServer
    let store: SessionDataStore
    let capturingPort: ReturnType<typeof createCapturingPort>
    let nextId = 1

    beforeEach(() => {
      rpcServer = new PluginRpcServer()
      store = new SessionDataStore('', MAX_TEST_SIZE)
      capturingPort = createCapturingPort()
      rpcServer.registerWorker('worker-1', capturingPort.port)
      nextId = 1

      registerSessionDataRpcHandlers(rpcServer, {
        get: (sid, key) => store.get(sid, key),
        set: (sid, key, val) => store.set(sid, key, val),
        delete: (sid, key) => store.delete(sid, key),
        keys: (sid) => store.keys(sid),
      })
    })

    /** Dispatch an RPC request and return the response */
    async function dispatch(
      method: string,
      params: Record<string, unknown>,
    ): Promise<RpcResponse> {
      capturingPort.sent.length = 0
      const id = nextId++
      await rpcServer.dispatch('worker-1', {
        jsonrpc: '2.0',
        id,
        method,
        params: { pluginId: 'test-plugin', ...params },
      })
      const msg = capturingPort.sent[0] as { response: RpcResponse }
      return msg.response
    }

    // ── TC-4-01: Cache write + read ──────────────────────────────
    it('cache write + read', async () => {
      const setResp = await dispatch('plugin.sessionData.set', {
        sessionId: 's1', key: 'k1', value: 'hello',
      })
      expect((setResp as { result?: unknown }).result).toBeUndefined()

      const getResp = await dispatch('plugin.sessionData.get', {
        sessionId: 's1', key: 'k1',
      })
      expect((getResp as { result: unknown }).result).toBe('hello')

      const missResp = await dispatch('plugin.sessionData.get', {
        sessionId: 's1', key: 'nope',
      })
      expect((missResp as { result?: unknown }).result).toBeUndefined()
    })

    // ── TC-4-03: Cache works without bridge ─────────────────────
    it('cache works without bridge (no flush needed for read)', async () => {
      await dispatch('plugin.sessionData.set', {
        sessionId: 's1', key: 'k1', value: 'v1',
      })
      expect(store.get('s1', 'k1')).toBe('v1')
    })

    // ── TC-4-04: Capacity limit ──────────────────────────────────
    it('capacity limit: over maxSize → STORAGE_FULL error', async () => {
      const okResp = await dispatch('plugin.sessionData.set', {
        sessionId: 's1', key: 'k1', value: 'a'.repeat(50),
      })
      expect((okResp as { result: unknown }).result).toBeUndefined()

      const overResp = await dispatch('plugin.sessionData.set', {
        sessionId: 's1', key: 'k2', value: 'b'.repeat(MAX_TEST_SIZE),
      })
      expect((overResp as { error?: { code: number } }).error).toBeDefined()
      expect((overResp as { error?: { code: number } }).error!.code).toBe(PluginRpcErrorCodes.STORAGE_FULL)
    })

    // ── TC-4-07: keys returns correct list ────────────────────────
    it('keys returns correct list', async () => {
      await dispatch('plugin.sessionData.set', { sessionId: 's1', key: 'k1', value: 'v1' })
      await dispatch('plugin.sessionData.set', { sessionId: 's1', key: 'k2', value: 'v2' })

      const resp = await dispatch('plugin.sessionData.keys', { sessionId: 's1' })
      const keys = (resp as { result?: string[] }).result as string[]
      expect(keys.sort()).toEqual(['k1', 'k2'])
    })
  })

  // ══════════════════════════════════════════════════════════════════
  // SessionData Flush + Lifecycle — SessionDataStore direct
  // ══════════════════════════════════════════════════════════════════

  describe('SessionDataStore Flush + Lifecycle', () => {
    let tmpDir: string
    let store: SessionDataStore

    /** 插件 KV 分区文件路径（session 存储树域 4，与被测模块内部推导同源）。 */
    function dataPathOf(sid: string): string {
      return getSessionPluginDataPath(sid, tmpDir)
    }

    beforeEach(async () => {
      tmpDir = await mkdtempP(join(tmpdir(), 'session-data-store-test-'))
      store = new SessionDataStore(tmpDir)
    })

    afterEach(async () => {
      store.dispose()
      await rmP(tmpDir, { recursive: true, force: true })
    })

    // ── flush persists dirty data to disk ────────────────────────
    it('flush persists dirty data to disk', () => {
      store.set('s1', 'k1', 'v1')
      store.flushSession('s1')
      const filePath = dataPathOf('s1')
      expect(existsSync(filePath)).toBe(true)
      const raw = JSON.parse(readFileSync(filePath, 'utf-8'))
      expect(raw).toEqual({ k1: 'v1' })
    })

    // ── flush clears dirty (idempotent re-flush) ─────────────────
    it('flush is idempotent (re-flush of clean session is no-op)', () => {
      store.set('s1', 'k1', 'v1')
      store.flushSession('s1')
      // 第二次 flush 不应报错
      expect(() => store.flushSession('s1')).not.toThrow()
    })

    // ── delete removes key ───────────────────────────────────────
    it('delete removes key from cache', () => {
      store.set('s1', 'k1', 'v1')
      store.delete('s1', 'k1')
      expect(store.get('s1', 'k1')).toBeUndefined()
    })

    // ── flushAll persists all dirty sessions ─────────────────────
    it('flushAll persists all dirty sessions', () => {
      store.set('s1', 'k1', 'v1')
      store.set('s2', 'k2', 'v2')
      store.flushAll()
      expect(existsSync(dataPathOf('s1'))).toBe(true)
      expect(existsSync(dataPathOf('s2'))).toBe(true)
    })

    // ── corrupt file quarantined (D1c parity), not silently overwritten ──
    it('corrupt partition file on load → quarantined to .corrupt-<ts> copy, set/flush rebuilds clean', () => {
      const filePath = dataPathOf('s-broken')
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, '{"broken": tr', 'utf-8') // 半截 JSON

      // lazy loadPartition：损坏 → quarantine rename + 空 Map 降级
      expect(store.get('s-broken', 'anyKey')).toBeUndefined()

      const dirEntries = readdirSync(dirname(filePath))
      expect(dirEntries).not.toContain('plugin-data.json')
      const quarantineCopy = dirEntries.find((n) => /^plugin-data\.json\.corrupt-\d{4}-\d{2}-\d{2}T\d{9}Z$/.test(n))
      expect(quarantineCopy).toBeDefined()
      expect(readFileSync(join(dirname(filePath), quarantineCopy!), 'utf-8')).toBe('{"broken": tr')

      // set + flush：原路径重建干净文件（quarantine 后 flush 走 ENOENT 放行）
      store.set('s-broken', 'fresh', 'v')
      store.flushSession('s-broken')
      expect(JSON.parse(readFileSync(filePath, 'utf-8'))).toEqual({ fresh: 'v' })
    })

    // ── persisted data reloadable via new store ──────────────────
    it('persisted data is reloadable via restoreFromDisk', () => {
      store.set('s1', 'persistent', 'val-99')
      store.flushSession('s1')
      const store2 = new SessionDataStore(tmpDir)
      store2.restoreFromDisk()
      expect(store2.get('s1', 'persistent')).toBe('val-99')
    })

    // ── clearSession removes cache + disk ────────────────────────
    it('clearSession removes cache and disk file', async () => {
      const trashCalls: string[] = []
      store = new SessionDataStore(tmpDir, undefined, undefined, async (p) => {
        trashCalls.push(p)
        rmSync(p, { force: true })
      })
      store.set('s1', 'k1', 'v1')
      store.flushSession('s1')
      expect(existsSync(dataPathOf('s1'))).toBe(true)
      // B5：clearSession 已 async（磁盘删除走 ITrash port 软删除，mock 同步移除文件）
      await store.clearSession('s1')
      expect(store.get('s1', 'k1')).toBeUndefined()
      expect(existsSync(dataPathOf('s1'))).toBe(false)
      expect(trashCalls).toEqual([dataPathOf('s1')])
    })

    // ── debounce flush 落盘 ────────────────────────────────────
    it('per-write debounce flush persists within 500ms', async () => {
      vi.useFakeTimers()
      // sid 唯一化：上一用例 clearSession 的 tombstone 是模块级共享态，复用 's1' 会被
      // B5 迟到写检查丢弃（恰是该机制的正向证明，但与本用例目标无关）
      store.set('s1-debounce', 'k1', 'v1')
      // debounce flush at 500ms
      await vi.advanceTimersByTimeAsync(600)
      expect(existsSync(dataPathOf('s1-debounce'))).toBe(true)
      vi.useRealTimers()
    })

    // ── data not flushed immediately (debounce window) ──────────
    it('data not flushed immediately after set (within debounce window)', async () => {
      vi.useFakeTimers()
      store.set('s1', 'k1', 'v1')
      await vi.advanceTimersByTimeAsync(100) // well within 500ms debounce
      expect(existsSync(dataPathOf('s1'))).toBe(false)
      vi.useRealTimers()
    })

    // ── dispose clears pending debounce without flush ───────────
    it('dispose stops debounce timer: pending write never lands', async () => {
      vi.useFakeTimers()
      store.set('s1', 'k1', 'v1')
      store.dispose()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(existsSync(dataPathOf('s1'))).toBe(false)
      vi.useRealTimers()
    })
  })
});

// ════════════════ 来源: session-api-activate.test.ts ════════════════
describe('session-api-activate', () => {
  /**
   * 会话激活订阅族单测（plugin-header-action-modal-points AP-4，u5b 六点扩表）
   *
   * 覆盖：
   * - registerActivate/unregisterActivate RPC handler → SessionEventDispatch 'activate' 表
   * - didActivate 定向投递（payload {handlerId, session}；create/destroy/activate 三表按
   *   handlerId 隔离，投递只命中 activate 表）
   * - clearForPlugin 覆盖 activateHandlers（crash/disable/uninstall 三路共用同一条清理
   *   代码路径——u5a/u2c 已把三路调用点接到 SessionEventDispatch.clearForPlugin，本单测
   *   锁「清理后不再投递」的语义）+ clearAll 同覆盖
   * - Worker 侧 createSessionApi.onDidActivateSession：注册 RPC 携带 (pluginId, handlerId)、
   *   didActivate 通知派发到 handler、dispose 发送 unregisterActivate
   *
   * 运行：cd packages/runtime && npx vitest run test/session-api-activate.test.ts
   */


  function createMockPort(): WorkerPort & { messages: unknown[] } {
    const messages: unknown[] = []
    return {
      messages,
      postMessage(msg: unknown) {
        messages.push(msg)
      },
    }
  }

  function lastResponse(port: ReturnType<typeof createMockPort>): { id?: number; result?: unknown; error?: { code?: unknown; message?: string } } {
    const last = port.messages[port.messages.length - 1] as { response: { id?: number; result?: unknown; error?: { code?: unknown; message?: string } } } | undefined
    return last?.response ?? {}
  }

  async function dispatch(
    rpc: PluginRpcServer,
    port: ReturnType<typeof createMockPort>,
    id: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<{ id?: number; result?: Record<string, unknown>; error?: { code?: unknown; message?: string } }> {
    await rpc.dispatch('w1', { jsonrpc: '2.0', id, method, params })
    return lastResponse(port) as never
  }

  const SESSION: SessionInfo = { id: 's1', label: 'L', cwd: '/tmp', status: 'active', createdAt: 0, lastActiveAt: 0 }

  describe('activate 订阅族（主线程 handler + SessionEventDispatch 六点扩表）', () => {
    let rpc: PluginRpcServer
    let port: ReturnType<typeof createMockPort>
    let dispatchTable: SessionEventDispatch

    beforeEach(() => {
      rpc = new PluginRpcServer()
      port = createMockPort()
      rpc.registerWorker('w1', port)
      dispatchTable = new SessionEventDispatch(rpc)
      const handlers: SessionHandlers = {
        listSessions: () => [],
        getSession: () => undefined,
        getActiveSession: () => undefined,
        sendMessage: async () => ({ blocked: false }),
        sessionEvents: dispatchTable,
      }
      registerSessionRpcHandlers(rpc, handlers)
    })

    it('registerActivate → {registered:true}，didActivate 定向投递到该 handlerId', async () => {
      const resp = await dispatch(rpc, port, 1, SESSION_ACTIVATE_METHODS.register, {
        pluginId: 'scheduler-manager', handlerId: 'session_activate_scheduler-manager_1',
      })
      expect(resp.error).toBeUndefined()
      expect(resp.result).toEqual({ registered: true })

      dispatchTable.didActivate(SESSION)

      const sent = port.messages.filter(m => (m as { notification?: { method: string } }).notification)
      const last = sent[sent.length - 1] as { notification: { method: string; params: { handlerId: string; session: SessionInfo } } }
      expect(last.notification.method).toBe('plugin.sessions.didActivate')
      expect(last.notification.params).toEqual({ handlerId: 'session_activate_scheduler-manager_1', session: SESSION })
      expect(dispatchTable.size).toBe(1)
    })

    it('三表按 handlerId 隔离：activate 投递不惊动 create/destroy 订阅', async () => {
      await dispatch(rpc, port, 1, 'plugin.sessions.registerCreate', { pluginId: 'p1', handlerId: 'h_create' })
      await dispatch(rpc, port, 2, 'plugin.sessions.registerDestroy', { pluginId: 'p1', handlerId: 'h_destroy' })
      await dispatch(rpc, port, 3, SESSION_ACTIVATE_METHODS.register, { pluginId: 'p1', handlerId: 'h_activate' })
      expect(dispatchTable.size).toBe(3)

      port.messages.length = 0
      dispatchTable.didActivate(SESSION)

      const notified = port.messages.map(m => (m as { notification: { params: { handlerId: string } } }).notification.params.handlerId)
      expect(notified).toEqual(['h_activate'])
    })

    it('unregisterActivate → 注销后不再投递（幂等）', async () => {
      await dispatch(rpc, port, 1, SESSION_ACTIVATE_METHODS.register, { pluginId: 'p1', handlerId: 'h1' })
      await dispatch(rpc, port, 2, SESSION_ACTIVATE_METHODS.unregister, { handlerId: 'h1' })
      expect(dispatchTable.size).toBe(0)

      port.messages.length = 0
      dispatchTable.didActivate(SESSION)
      expect(port.messages).toHaveLength(0)

      // 再注销一次（幂等）
      const resp = await dispatch(rpc, port, 3, SESSION_ACTIVATE_METHODS.unregister, { handlerId: 'h1' })
      expect(resp.result).toEqual({ unregistered: true })
    })

    it('handlerId 畸形 → INVALID_HANDLER_ID（防毒化投递目标，与 create/destroy 同检查）', async () => {
      const resp = await dispatch(rpc, port, 1, SESSION_ACTIVATE_METHODS.register, { pluginId: 'p1', handlerId: '../poison' })
      expect(resp.error?.code).toBe('INVALID_HANDLER_ID')
      expect(dispatchTable.size).toBe(0)
    })

    it('clearForPlugin 覆盖 activate 表（crash/disable/uninstall 三路共用）：清理后不再投递，他插件不受扰', async () => {
      await dispatch(rpc, port, 1, SESSION_ACTIVATE_METHODS.register, { pluginId: 'gone', handlerId: 'h_gone' })
      await dispatch(rpc, port, 2, SESSION_ACTIVATE_METHODS.register, { pluginId: 'stay', handlerId: 'h_stay' })

      dispatchTable.clearForPlugin('gone')
      expect(dispatchTable.size).toBe(1)

      port.messages.length = 0
      dispatchTable.didActivate(SESSION)
      const notified = port.messages.map(m => (m as { notification: { params: { handlerId: string } } }).notification.params.handlerId)
      expect(notified).toEqual(['h_stay'])
    })

    it('clearAll 覆盖 activate 表（runtime 关停）', async () => {
      await dispatch(rpc, port, 1, SESSION_ACTIVATE_METHODS.register, { pluginId: 'p1', handlerId: 'h1' })
      dispatchTable.clearAll()
      expect(dispatchTable.size).toBe(0)
      port.messages.length = 0
      dispatchTable.didActivate(SESSION)
      expect(port.messages).toHaveLength(0)
    })
  })

  // ── Worker 侧 createSessionApi.onDidActivateSession ─────────────────────────

  interface MockRpcClient {
    requestCalls: Array<{ method: string; params: Record<string, unknown> }>
    requestFailures: Map<string, unknown>
    onNotificationHandlers: Map<string, (params: unknown) => void>
    request: (method: string, params: Record<string, unknown>) => Promise<unknown>
    onNotification: (method: string, handler: (params: unknown) => void) => () => void
    notify: (method: string, params: Record<string, unknown>) => void
  }

  function createMockRpcClient(): MockRpcClient {
    const requestCalls: Array<{ method: string; params: Record<string, unknown> }> = []
    const requestFailures = new Map<string, unknown>()
    const onNotificationHandlers = new Map<string, (params: unknown) => void>()
    return {
      requestCalls,
      requestFailures,
      onNotificationHandlers,
      request: (method: string, params: Record<string, unknown>) => {
        requestCalls.push({ method, params })
        if (requestFailures.has(method)) return Promise.reject(requestFailures.get(method))
        return Promise.resolve(undefined)
      },
      onNotification: (method: string, handler: (params: unknown) => void) => {
        onNotificationHandlers.set(method, handler)
        return () => { onNotificationHandlers.delete(method) }
      },
      notify: () => {},
    } as unknown as MockRpcClient
  }

  describe('createSessionApi.onDidActivateSession（Worker 侧代理）', () => {
    it('注册 RPC 携带 (pluginId, handlerId)，didActivate 通知派发到 handler，dispose 发 unregister', async () => {
      const mockClient = createMockRpcClient()
      const api = createSessionApi(mockClient as never, 'test-plugin')
      const received: SessionInfo[] = []
      const disposable = api.onDidActivateSession(session => received.push(session))

      const call = mockClient.requestCalls.find(c => c.method === SESSION_ACTIVATE_METHODS.register)
      expect(call).toBeDefined()
      expect(call?.params.pluginId).toBe('test-plugin')
      const handlerId = call?.params.handlerId as string
      expect(handlerId).toMatch(/^session_activate_test-plugin_\d+$/)

      const notify = mockClient.onNotificationHandlers.get('plugin.sessions.didActivate')
      expect(notify).toBeDefined()
      notify?.({ handlerId, session: SESSION })
      notify?.({ handlerId: 'session_activate_other_99', session: SESSION })
      expect(received).toEqual([SESSION])

      disposable.dispose()
      const unregister = mockClient.requestCalls.find(c => c.method === SESSION_ACTIVATE_METHODS.unregister)
      expect(unregister?.params.handlerId).toBe(handlerId)
    })

    it('注册 RPC 被拒时记日志不中断（onDidCreateSession 同款处置）', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const mockClient = createMockRpcClient()
        mockClient.requestFailures.set(SESSION_ACTIVATE_METHODS.register, new Error('not wired'))
        const api = createSessionApi(mockClient as never, 'test-plugin')
        const disposable = api.onDidActivateSession(() => {})
        await Promise.resolve()
        await Promise.resolve()
        expect(errSpy).toHaveBeenCalledWith('[session-api] registerActivate failed:', expect.stringContaining('not wired'))
        disposable.dispose()
      } finally {
        errSpy.mockRestore()
      }
    })
  })
});

// ════════════════ 来源: session-api-read.test.ts ════════════════
describe('session-api-read', () => {
  /**
   * Session API 读侧（AP-4，U2）单测
   *
   * 覆盖 plugin.sessions.readEntries / getCommands / registerEntryInvalidation /
   * unregisterEntryInvalidation 的主线程 handler（customType 服务端过滤派生视图、
   * sinceEntryId 游标透传、live only 前提 SESSION_NOT_ACTIVE、订阅注册表转调与
   * 拒绝回执、纯查询直连映射收窄、装配缺口 SESSION_READ_NOT_WIRED）与 Worker 侧
   * createSessionApi 代理（readEntries/getCommands RPC 形状、onEntriesInvalidated
   * 注册 → 定向通知派发 → dispose 注销）。
   *
   * 运行命令: cd packages/runtime && npx vitest run test/session-api-read.test.ts
   */




  // ── Helper: mock WorkerPort / 响应提取（plugin-api-extended 同模式）──────────

  function createMockPort(): WorkerPort & { messages: unknown[] } {
    const messages: unknown[] = []
    return {
      messages,
      postMessage(msg: unknown) {
        messages.push(msg)
      },
    }
  }

  interface LastResponse { // oe-exempt:20261027:test:测试夹具接口（合并产物内多节共用的 mock 形状契约）
    id?: number
    result?: unknown
    error?: { code?: unknown; message?: string }
  }

  function lastResponse(port: ReturnType<typeof createMockPort>): LastResponse {
    const last = port.messages[port.messages.length - 1] as { response: LastResponse } | undefined
    return last?.response ?? {}
  }

  /** dispatch 一条 RPC 并返回响应（含 error.code 断言用的 error 段） */
  async function dispatch(
    rpc: PluginRpcServer,
    port: ReturnType<typeof createMockPort>,
    id: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<LastResponse> {
    await rpc.dispatch('w1', { jsonrpc: '2.0', id, method, params })
    return lastResponse(port)
  }

  // ── Helper: 假 pi client + IProcessManager ──────────────────────────────────

  interface FakeClientOverrides { // oe-exempt:20261027:test:测试夹具接口（合并产物内多节共用的 mock 形状契约）
    exited?: boolean
    entries?: unknown[]
    leafId?: string | null
    commands?: PiCommandInfo[]
  }

  /** 假 IPiEngine：只实现读侧消费的 getEntries/getCommands/exited（结构化最小子集） */
  function createFakeClient(overrides: FakeClientOverrides = {}): IPiEngine {
    return {
      exited: overrides.exited ?? false,
      getEntries: vi.fn(async () => ({
        data: { entries: overrides.entries ?? [], leafId: overrides.leafId ?? null },
      })),
      getCommands: vi.fn(async () => overrides.commands ?? []),
    } as unknown as IPiEngine
  }

  function createFakePm(clients: Map<string, IPiEngine>): IProcessManager {
    return {
      getClient: (sessionId: string) => clients.get(sessionId),
    } as unknown as IProcessManager
  }

  const TARGET_CUSTOM_TYPE = 'pi-scheduler:task'

  /** 一条目标域 custom entry（形状对齐 pi get_entries 产物的契约字段 + 噪声字段） */
  function customEntry(id: string, data: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id,
      timestamp: `2026-09-19T00:00:0${id.length}Z`,
      type: 'custom',
      customType: TARGET_CUSTOM_TYPE,
      parentId: 'e-parent',
      ...extra,
      data,
    }
  }

  // ── 主线程 handler ──────────────────────────────────────────────────────────

  describe('session read API — registerSessionRpcHandlers（AP-4 读侧）', () => {
    let rpc: PluginRpcServer
    let port: ReturnType<typeof createMockPort>
    let clients: Map<string, IPiEngine>
    let fakeClient: IPiEngine
    let dispatchRegistry: EntryInvalidationDispatch
    let registeredHandlers: SessionHandlers

    beforeEach(() => {
      rpc = new PluginRpcServer()
      port = createMockPort()
      rpc.registerWorker('w1', port)
      clients = new Map()
      fakeClient = createFakeClient()
      clients.set('s1', fakeClient)
      dispatchRegistry = new EntryInvalidationDispatch({ sessionExists: (id) => id === 's1' })
      registeredHandlers = {
        listSessions: () => [],
        getSession: () => undefined,
        getActiveSession: () => undefined,
        sendMessage: async () => ({ blocked: false }),
        sessionEvents: new SessionEventDispatch(rpc),
        sessionRead: {
          pm: createFakePm(clients),
          getSessionSummary: (id: string) =>
            id === 's1' ? { sessionFile: '/data/sessions/s1.jsonl' } : undefined,
          entryInvalidation: dispatchRegistry,
        },
      }
      registerSessionRpcHandlers(rpc, registeredHandlers)
    })

    describe('plugin.sessions.readEntries', () => {
      it('按 customType 精确过滤 + 映射五字段形状（type/customType 保留、data 原样、噪声字段剥除）', async () => {
        const taskData = { op: 'toggle', taskId: 'a1b2c3d4', enabled: false }
        fakeClient = createFakeClient({
          // 线性链式树（真实 pi 全量批形态：每条 entry 挂前一条下，parent 链完整）——
          // readEntries 派生视图前有活跃路径过滤（leafId 回溯），fixture 必须让目标条目在
          // leaf 链上（e-parent 悬空的断链全量批在真实数据中不存在）
          entries: [
            { id: 'e-parent', timestamp: 't', type: 'message', data: { text: 'root' } },
            { id: 'e-msg', timestamp: 't', type: 'message', data: { text: 'hello' }, parentId: 'e-parent' },
            customEntry('e-task-1', taskData, { parentId: 'e-msg' }),
            customEntry('e-other', { op: 'x' }, { customType: 'pi-subagent:record', parentId: 'e-task-1' }),
          ],
          leafId: 'e-other',
        })
        clients.set('s1', fakeClient)

        const resp = await dispatch(rpc, port, 1, SESSION_READ_METHODS.readEntries, {
          sessionId: 's1', customType: TARGET_CUSTOM_TYPE,
        })

        expect(resp.error).toBeUndefined()
        const result = resp.result as { sessionFile?: string; entries: Array<Record<string, unknown>>; leafEntryId?: string }
        // 只剩目标 customType 条目（message entry 与其他域 custom entry 均被过滤）
        expect(result.entries.length).toBe(1)
        const entry = result.entries[0]
        expect(entry.id).toBe('e-task-1')
        expect(entry.type).toBe('custom')
        expect(entry.customType).toBe(TARGET_CUSTOM_TYPE)
        // data 原样透传（引用相等——域语义插件解，不改写）
        expect(entry.data).toBe(taskData)
        // 派生视图不含 pi 树结构噪声（parentId 等不出 runtime）
        expect('parentId' in entry).toBe(false)
        // 信封字段：sessionFile（折叠过滤必需）+ leafEntryId（下次 sinceEntryId）
        expect(result.sessionFile).toBe('/data/sessions/s1.jsonl')
        expect(result.leafEntryId).toBe('e-other')
      })

      it('sinceEntryId 透传给 client.getEntries（增量游标）；缺省时不传', async () => {
        await dispatch(rpc, port, 1, SESSION_READ_METHODS.readEntries, {
          sessionId: 's1', customType: TARGET_CUSTOM_TYPE, sinceEntryId: 'e-cursor-9',
        })
        expect(vi.mocked(fakeClient.getEntries)).toHaveBeenCalledWith('e-cursor-9')

        await dispatch(rpc, port, 2, SESSION_READ_METHODS.readEntries, {
          sessionId: 's1', customType: TARGET_CUSTOM_TYPE,
        })
        expect(vi.mocked(fakeClient.getEntries)).toHaveBeenLastCalledWith(undefined)
      })

      it('无 client → SESSION_NOT_ACTIVE（live only：不调 ensureActive 不 spawn 进程）', async () => {
        const resp = await dispatch(rpc, port, 1, SESSION_READ_METHODS.readEntries, {
          sessionId: 'missing-session', customType: TARGET_CUSTOM_TYPE,
        })
        expect(resp.error?.code).toBe(SESSION_NOT_ACTIVE)
        expect(resp.error?.message).toContain('missing-session')
      })

      it('client 已 exited → SESSION_NOT_ACTIVE', async () => {
        clients.set('s1', createFakeClient({ exited: true }))
        const resp = await dispatch(rpc, port, 1, SESSION_READ_METHODS.readEntries, {
          sessionId: 's1', customType: TARGET_CUSTOM_TYPE,
        })
        expect(resp.error?.code).toBe(SESSION_NOT_ACTIVE)
      })

      it('畸形条目丢弃（非对象 / id 或 timestamp 非 string）不进派生视图', async () => {
        fakeClient = createFakeClient({
          entries: [
            'not-an-object',
            customEntry('e-ok', { op: 'x' }),
            { id: 42, timestamp: 't', type: 'custom', customType: TARGET_CUSTOM_TYPE, data: {} },
            { id: 'e-nots', type: 'custom', customType: TARGET_CUSTOM_TYPE, data: {} },
          ],
        })
        clients.set('s1', fakeClient)
        const resp = await dispatch(rpc, port, 1, SESSION_READ_METHODS.readEntries, {
          sessionId: 's1', customType: TARGET_CUSTOM_TYPE,
        })
        const result = resp.result as { entries: Array<{ id: string }> }
        expect(result.entries.map(e => e.id)).toEqual(['e-ok'])
      })

      it('leafId 为 null（pi 无叶子）时信封省略 leafEntryId', async () => {
        fakeClient = createFakeClient({ entries: [], leafId: null })
        clients.set('s1', fakeClient)
        const resp = await dispatch(rpc, port, 1, SESSION_READ_METHODS.readEntries, {
          sessionId: 's1', customType: TARGET_CUSTOM_TYPE,
        })
        const result = resp.result as { leafEntryId?: string }
        expect('leafEntryId' in result).toBe(false)
      })

      it('sessionId 畸形 → INVALID_SESSION_ID（窄校验先例行径）', async () => {
        const resp = await dispatch(rpc, port, 1, SESSION_READ_METHODS.readEntries, {
          sessionId: '../etc', customType: TARGET_CUSTOM_TYPE,
        })
        expect(resp.error?.code).toBe('INVALID_SESSION_ID')
      })
    })

    describe('plugin.sessions.getCommands（纯查询直连）', () => {
      it('映射收窄到 {name, description, source}——sourceInfo 等宿主内部元信息不出面', async () => {
        clients.set('s1', createFakeClient({
          commands: [
            { name: 'schedule', description: '定时任务', source: 'extension', sourceInfo: { path: '/ext/scheduler.ts', source: 'extension' } },
            { name: 'compact', source: 'pi' },
          ],
        }))
        const resp = await dispatch(rpc, port, 1, SESSION_READ_METHODS.getCommands, { sessionId: 's1' })
        expect(resp.error).toBeUndefined()
        const commands = resp.result as Array<Record<string, unknown>>
        expect(commands).toEqual([
          { name: 'schedule', description: '定时任务', source: 'extension' },
          { name: 'compact', description: undefined, source: 'pi' },
        ])
        // 关键负断言：派生视图对象上不存在 sourceInfo 键（不是 undefined 而是剥除）
        expect('sourceInfo' in commands[0]).toBe(false)
      })

      it('无 client → SESSION_NOT_ACTIVE', async () => {
        const resp = await dispatch(rpc, port, 1, SESSION_READ_METHODS.getCommands, { sessionId: 'missing-session' })
        expect(resp.error?.code).toBe(SESSION_NOT_ACTIVE)
      })
    })

    describe('plugin.sessions.registerEntryInvalidation / unregisterEntryInvalidation', () => {
      it('注册成功：转调注册表（workerId 取 ctx、pluginId/sessionId/customType 入表）+ {registered:true} 回执', async () => {
        const resp = await dispatch(rpc, port, 1, SESSION_READ_METHODS.registerEntryInvalidation, {
          pluginId: 'scheduler-manager',
          sessionId: 's1',
          customType: TARGET_CUSTOM_TYPE,
          handlerId: 'entry_invalidate_scheduler-manager_1',
        })
        expect(resp.error).toBeUndefined()
        expect(resp.result).toEqual({ registered: true })
        // 注册表真实收到条目：双键派发命中（u2c 注册表行为核验）
        const deliveries = dispatchRegistry.dispatch('s1', TARGET_CUSTOM_TYPE)
        expect(deliveries).toEqual([{ workerId: 'w1', handlerId: 'entry_invalidate_scheduler-manager_1' }])
      })

      it('sessionId 不在会话列表 → 注册表拒绝并映射 SESSION_NOT_ACTIVE 错误回执（防无界注册表）', async () => {
        const resp = await dispatch(rpc, port, 1, SESSION_READ_METHODS.registerEntryInvalidation, {
          pluginId: 'scheduler-manager',
          sessionId: 'ghost-session',
          customType: TARGET_CUSTOM_TYPE,
          handlerId: 'entry_invalidate_scheduler-manager_2',
        })
        expect(resp.error?.code).toBe(SESSION_NOT_ACTIVE)
        expect(resp.error?.message).toContain('ghost-session')
        expect(dispatchRegistry.dispatch('ghost-session', TARGET_CUSTOM_TYPE)).toEqual([])
      })

      it('handlerId 畸形 → INVALID_HANDLER_ID（不进注册表，防毒化投递目标）', async () => {
        const resp = await dispatch(rpc, port, 1, SESSION_READ_METHODS.registerEntryInvalidation, {
          pluginId: 'scheduler-manager',
          sessionId: 's1',
          customType: TARGET_CUSTOM_TYPE,
          handlerId: '../poison',
        })
        expect(resp.error?.code).toBe('INVALID_HANDLER_ID')
        expect(dispatchRegistry.size).toBe(0)
      })

      it('注销转调注册表（幂等，不存在的 handlerId 也回 {unregistered:true}）', async () => {
        await dispatch(rpc, port, 1, SESSION_READ_METHODS.registerEntryInvalidation, {
          pluginId: 'scheduler-manager', sessionId: 's1', customType: TARGET_CUSTOM_TYPE,
          handlerId: 'entry_invalidate_scheduler-manager_3',
        })
        expect(dispatchRegistry.size).toBe(1)
        const resp = await dispatch(rpc, port, 2, SESSION_READ_METHODS.unregisterEntryInvalidation, {
          handlerId: 'entry_invalidate_scheduler-manager_3',
        })
        expect(resp.result).toEqual({ unregistered: true })
        expect(dispatchRegistry.size).toBe(0)
        // 再注销一次（幂等）
        const resp2 = await dispatch(rpc, port, 3, SESSION_READ_METHODS.unregisterEntryInvalidation, {
          handlerId: 'entry_invalidate_scheduler-manager_3',
        })
        expect(resp2.result).toEqual({ unregistered: true })
      })
    })

    describe('sessionRead 缺失（装配缺口显式报错）', () => {
      it('四个读方法各抛 SESSION_READ_NOT_WIRED，不伪装成会话状态错误', async () => {
        const bare: SessionHandlers = {
          listSessions: () => [],
          getSession: () => undefined,
          getActiveSession: () => undefined,
          sendMessage: async () => ({ blocked: false }),
          sessionEvents: new SessionEventDispatch(rpc),
        }
        const bareRpc = new PluginRpcServer()
        const barePort = createMockPort()
        bareRpc.registerWorker('w1', barePort)
        registerSessionRpcHandlers(bareRpc, bare)

        const readResp = await dispatch(bareRpc, barePort, 1, SESSION_READ_METHODS.readEntries, {
          sessionId: 's1', customType: TARGET_CUSTOM_TYPE,
        })
        expect(readResp.error?.code).toBe(SESSION_READ_NOT_WIRED)
        expect(readResp.error?.message).toContain('wiring gap')

        const commandsResp = await dispatch(bareRpc, barePort, 2, SESSION_READ_METHODS.getCommands, { sessionId: 's1' })
        expect(commandsResp.error?.code).toBe(SESSION_READ_NOT_WIRED)

        const registerResp = await dispatch(bareRpc, barePort, 3, SESSION_READ_METHODS.registerEntryInvalidation, {
          pluginId: 'p', sessionId: 's1', customType: 'x', handlerId: 'h1',
        })
        expect(registerResp.error?.code).toBe(SESSION_READ_NOT_WIRED)

        const unregisterResp = await dispatch(bareRpc, barePort, 4, SESSION_READ_METHODS.unregisterEntryInvalidation, {
          handlerId: 'h1',
        })
        expect(unregisterResp.error?.code).toBe(SESSION_READ_NOT_WIRED)
      })
    })
  })

  // ── Worker 侧 createSessionApi 代理 ─────────────────────────────────────────

  interface MockRpcClient {
    requestCalls: Array<{ method: string; params: Record<string, unknown> }>
    requestResults: Map<string, unknown>
    requestFailures: Map<string, unknown>
    onNotificationHandlers: Map<string, (params: unknown) => void>
    request: (method: string, params: Record<string, unknown>) => Promise<unknown>
    onNotification: (method: string, handler: (params: unknown) => void) => () => void
    notify: (method: string, params: Record<string, unknown>) => void
  }

  function createMockRpcClient(): MockRpcClient & PluginRpcClient {
    const requestCalls: Array<{ method: string; params: Record<string, unknown> }> = []
    const requestResults = new Map<string, unknown>()
    const requestFailures = new Map<string, unknown>()
    const onNotificationHandlers = new Map<string, (params: unknown) => void>()
    return {
      requestCalls,
      requestResults,
      requestFailures,
      onNotificationHandlers,
      request: (method: string, params: Record<string, unknown>) => {
        requestCalls.push({ method, params })
        if (requestFailures.has(method)) return Promise.reject(requestFailures.get(method))
        const result = requestResults.get(method)
        return Promise.resolve(result !== undefined ? result : undefined)
      },
      onNotification: (method: string, handler: (params: unknown) => void) => {
        onNotificationHandlers.set(method, handler)
        return () => { onNotificationHandlers.delete(method) }
      },
      notify: () => {},
    } as unknown as MockRpcClient & PluginRpcClient
  }

  describe('session read API — createSessionApi（Worker 侧代理）', () => {
    let mockClient: MockRpcClient & PluginRpcClient

    beforeEach(() => {
      mockClient = createMockRpcClient()
    })

    it('readEntries() 发送 plugin.sessions.readEntries RPC（sessionId/customType/sinceEntryId 形状）', async () => {
      const envelope = { sessionFile: '/data/sessions/s1.jsonl', entries: [], leafEntryId: 'e-leaf' }
      mockClient.requestResults.set(SESSION_READ_METHODS.readEntries, envelope)
      const api = createSessionApi(mockClient, 'test-plugin')
      const result = await api.readEntries('s1', { customType: TARGET_CUSTOM_TYPE, sinceEntryId: 'e-cursor' })
      expect(result).toEqual(envelope)
      const call = mockClient.requestCalls.find(c => c.method === SESSION_READ_METHODS.readEntries)
      expect(call?.params).toEqual({
        pluginId: 'test-plugin', sessionId: 's1',
        customType: TARGET_CUSTOM_TYPE, sinceEntryId: 'e-cursor',
      })
    })

    it('getCommands() 发送 plugin.sessions.getCommands RPC 并回传结果', async () => {
      mockClient.requestResults.set(SESSION_READ_METHODS.getCommands, [
        { name: 'schedule', description: 'x', source: 'extension' },
      ])
      const api = createSessionApi(mockClient, 'test-plugin')
      const result = await api.getCommands('s1')
      expect(result).toEqual([{ name: 'schedule', description: 'x', source: 'extension' }])
      const call = mockClient.requestCalls.find(c => c.method === SESSION_READ_METHODS.getCommands)
      expect(call?.params).toEqual({ pluginId: 'test-plugin', sessionId: 's1' })
    })

    it('onEntriesInvalidated：注册 RPC 携带 (pluginId, sessionId, customType, handlerId)，定向通知派发到 handler', async () => {
      const api = createSessionApi(mockClient, 'test-plugin')
      const received: Array<[string, string]> = []
      const disposable = api.onEntriesInvalidated('s1', TARGET_CUSTOM_TYPE, (sid, ct) => received.push([sid, ct]))

      const call = mockClient.requestCalls.find(c => c.method === SESSION_READ_METHODS.registerEntryInvalidation)
      expect(call).toBeDefined()
      const handlerId = call?.params.handlerId as string
      expect(call?.params.sessionId).toBe('s1')
      expect(call?.params.customType).toBe(TARGET_CUSTOM_TYPE)
      expect(call?.params.pluginId).toBe('test-plugin')

      // 主线程定向通知（ENTRY_INVALIDATION_NOTIFY_METHOD，payload {handlerId, sessionId, customType}）命中
      const notify = mockClient.onNotificationHandlers.get(ENTRY_INVALIDATION_NOTIFY_METHOD)
      expect(notify).toBeDefined()
      notify?.({ handlerId, sessionId: 's1', customType: TARGET_CUSTOM_TYPE })
      expect(received).toEqual([['s1', TARGET_CUSTOM_TYPE]])

      // 未知 handlerId 不派发（Worker 侧 dispatchHandler 命中语义）
      notify?.({ handlerId: 'entry_invalidate_other_99', sessionId: 's1', customType: TARGET_CUSTOM_TYPE })
      expect(received.length).toBe(1)

      disposable.dispose()
      const unregister = mockClient.requestCalls.find(c => c.method === SESSION_READ_METHODS.unregisterEntryInvalidation)
      expect(unregister?.params.handlerId).toBe(handlerId)
    })

    it('onEntriesInvalidated 注册被拒（SESSION_NOT_ACTIVE 回执）时记日志不中断', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        mockClient.requestFailures.set(SESSION_READ_METHODS.registerEntryInvalidation, new Error('not found'))
        const api = createSessionApi(mockClient, 'test-plugin')
        const disposable = api.onEntriesInvalidated('ghost', TARGET_CUSTOM_TYPE, () => {})
        // 微任务排空后 .catch 分支执行：日志留痕 + dispose 链路不受影响
        await Promise.resolve()
        await Promise.resolve()
        expect(errSpy).toHaveBeenCalledWith('[session-api] registerEntryInvalidation failed:', expect.stringContaining('not found'))
        disposable.dispose()
        const unregister = mockClient.requestCalls.find(c => c.method === SESSION_READ_METHODS.unregisterEntryInvalidation)
        expect(unregister).toBeDefined()
      } finally {
        errSpy.mockRestore()
      }
    })
  })
});

})

// ======================================================================
// ← src/services/plugin-service/__tests__/session-data-store-tombstone.test.ts
// ======================================================================

describe('session-data-store-tombstone', () => {
/**
 * B5 SessionDataStore tombstone + trash 软删除 + 摘碑双路径单测
 * （memory-leak-remediation §3.2-B5 / 验收 A3 的 L1 层）。
 *
 * 锁定：
 * - clearSession：tombstone 登记（先于 trash，trash 失败时迟到写同样被丢）+ 分区摘除
 *   （flushTimer 取消）+ 文件进 trash（mock 记录，不触真实废纸篓）
 * - 迟到写检查：clear 后 set()/delete() 丢弃 + warn；不复活文件（flushAll/dispose 后
 *   磁盘无新文件）；不重建内存分区（hasPartition false）
 * - flushTimer 取消：clear 前已排定的 500ms flush 被 dropPartition 清掉，不再写盘
 *   （「迟到 set 是唯一文件复活入口」的前半句源码依据）
 * - trash 失败降级：rejection 上抛（调用方 void…catch(warn) 消费）、文件保留原地、
 *   分区已摘、tombstone 已登记（迟到 set 仍丢弃）
 * - 摘碑：reviveSession（路径①实例侧）/ clearSessionDataTombstone（路径② import 侧）
 *   摘碑后 set 恢复、文件正常复活（这是合法复活）
 * - clearRemovedSessionData 分发：注册实例收到清理；dispose 后不再分发；
 *   单实例失败只 warn 不抛
 *
 * 隔离：configDir 全部 mkdtemp tmp（fs-guard 白名单）；trash port 注入式 mock（真实
 * 实现会 execSync 调系统废纸篓，测试禁触）；sid 每用例唯一（tombstone 模块级共享态）。
 *
 * 布局反转（session-store-layout-inversion）：插件 KV 分区文件断言统一经
 * getSessionPluginDataPath（与被测模块同源推导），锁定新布局 `<root>/<sid>/plugin-data.json`。
 *
 * 运行：cd packages/runtime && npx vitest run src/services/plugin-service/__tests__/session-data-store-tombstone.test.ts
 */

// trash port 注入式 mock（B5 port 化后 SessionDataStore 不再 import infra/system/trash，
// vi.mock 模块路径不可用/不必要——构造参数直接注入 mock 实现）。记录调用 + 可编程失败；
// 成功路径同步移除文件（模拟 trash 语义：文件离开原位置，lazy load 读不到）。
const trashState = { calls: [] as string[], failNext: false }
const mockTrashFile = async (filePath: string): Promise<void> => {
  if (trashState.failNext) {
    trashState.failNext = false
    throw new Error('移入废纸篓失败（simulated）：文件已保留在原位置')
  }
  trashState.calls.push(filePath)
  rmSync(filePath, { force: true })
}


let configDir: string
let warnSpy: ReturnType<typeof vi.spyOn>
const stores: SessionDataStore[] = []

function newStore(): SessionDataStore {
  const s = new SessionDataStore(configDir, undefined, undefined, mockTrashFile)
  stores.push(s)
  return s
}

/** 插件 KV 分区文件路径（session 存储树域 4，与 SessionDataStore 内部推导同源）。 */
function dataFile(sid: string): string {
  return getSessionPluginDataPath(sid, configDir)
}

function readFileJson(p: string): Record<string, unknown> {
  return JSON.parse(readFileSync(p, 'utf-8')) as Record<string, unknown>
}

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'session-data-tombstone-'))
  trashState.calls.length = 0
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  for (const s of stores.splice(0)) s.dispose()
  warnSpy.mockRestore()
})

afterAll(() => {
  rmSync(configDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

describe('B5 clearSession：tombstone 登记 + 分区摘除 + trash 软删除', () => {
  it('文件进 trash（rmSync 永久删已废）+ 内存分区摘除 + tombstone 登记', async () => {
    const store = newStore()
    store.set('sid-a', 'k1', 'v1')
    store.flushSession('sid-a')
    expect(existsSync(dataFile('sid-a'))).toBe(true)

    await store.clearSession('sid-a')

    expect(trashState.calls).toEqual([dataFile('sid-a')])
    expect(existsSync(dataFile('sid-a'))).toBe(false)
    expect(store.hasPartition('sid-a')).toBe(false)
    expect(isSessionDataCleared('sid-a')).toBe(true)
  })

  it('无文件 session：跳过 trash（旧 rmSync force 同为 no-op），不抛', async () => {
    const store = newStore()
    await expect(store.clearSession('sid-never-had-data')).resolves.toBeUndefined()
    expect(trashState.calls).toHaveLength(0)
  })
})

describe('B5 迟到写检查：set/delete 丢弃 + 不复活文件 + 不重建分区', () => {
  it('迟到 set()：warn + 丢弃，flushAll 后文件不复活、分区不重建', async () => {
    const store = newStore()
    store.set('sid-b', 'k1', 'v1')
    store.flushSession('sid-b')
    await store.clearSession('sid-b')

    // 迟到 set（插件 worker 迟到的 sessionData.set RPC，无存活校验）
    store.set('sid-b', 'k2', 'late-write')

    const warned = warnSpy.mock.calls.some((c: unknown[]) => String(c[0]).includes('dropped late sessionData.set'))
    expect(warned).toBe(true)
    // 检查先于 getPartition：写路径不重建分区
    expect(store.hasPartition('sid-b')).toBe(false)
    // keys 只读不守（设计裁决：get/keys 不在检查侧）——lazy 读已删文件得空集
    expect(store.keys('sid-b')).toEqual([])

    store.flushAll() // 即便强制 flush，也无 dirty 可写
    expect(existsSync(dataFile('sid-b'))).toBe(false) // 文件不复活（唯一复活入口被封死）
  })

  it('迟到 delete()：warn + 丢弃，不 lazy 重建空内存分区', async () => {
    const store = newStore()
    store.set('sid-c', 'k1', 'v1')
    store.flushSession('sid-c')
    await store.clearSession('sid-c')

    store.delete('sid-c', 'k1')

    const warned = warnSpy.mock.calls.some((c: unknown[]) => String(c[0]).includes('dropped late sessionData.delete'))
    expect(warned).toBe(true)
    // delete 的 getPartition 会 lazy 重建空分区（驻留）——guard 短路在其之前
    expect(store.hasPartition('sid-c')).toBe(false)
    store.flushAll()
    expect(existsSync(dataFile('sid-c'))).toBe(false)
  })

  it('flushTimer 取消：clear 前已排定的 500ms flush 被 dropPartition 清掉，文件从未写盘', async () => {
    vi.useFakeTimers()
    try {
      const store = newStore()
      store.set('sid-d', 'k1', 'v1') // scheduleFlush 排定 500ms 后写盘
      expect(store.hasPartition('sid-d')).toBe(true)

      await store.clearSession('sid-d') // dropPartition：clearTimeout + 摘分区

      await vi.advanceTimersByTimeAsync(60_000) // 远超 debounce
      expect(existsSync(dataFile('sid-d'))).toBe(false) // 定时器写盘路径被封死
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('B5 trash 失败降级（best-effort 登记，设计 §3.2-B5）', () => {
  it('rejection 上抛 + 文件保留原地 + 分区已摘 + tombstone 已登记（迟到 set 仍丢弃）', async () => {
    const store = newStore()
    store.set('sid-e', 'k1', 'v1')
    store.flushSession('sid-e')

    trashState.failNext = true
    await expect(store.clearSession('sid-e')).rejects.toThrow(/废纸篓失败/)

    expect(existsSync(dataFile('sid-e'))).toBe(true) // 文件保留原地
    expect(store.hasPartition('sid-e')).toBe(false) // dropPartition 先行
    expect(isSessionDataCleared('sid-e')).toBe(true) // tombstone 先于 trash 登记

    store.set('sid-e', 'k2', 'late') // 迟到写仍被丢弃（旧文件内容可读是登记的降级语义，新写不进场）
    expect(store.keys('sid-e')).toEqual(['k1']) // k1 = 未删成旧文件的存量；k2 不得出现
    expect(store.keys('sid-e')).not.toContain('k2')
    store.flushAll()
    expect(readFileJson(dataFile('sid-e'))).toEqual({ k1: 'v1' }) // 落盘内容不含迟到写
  })
})

describe('B5 摘碑双路径：同 id 复活后写通道恢复', () => {
  it('路径①（reviveSession，plugin-service setOnSessionCreated 回调侧）：摘碑后 set 恢复 + 文件合法复活', async () => {
    const store = newStore()
    store.set('sid-f', 'k1', 'v1')
    store.flushSession('sid-f')
    await store.clearSession('sid-f')

    store.reviveSession('sid-f') // 模拟 notifySessionCreated 收敛点链式摘碑
    expect(isSessionDataCleared('sid-f')).toBe(false)

    store.set('sid-f', 'k1', 'revived') // 新 session 的合法写
    store.flushSession('sid-f')
    expect(existsSync(dataFile('sid-f'))).toBe(true)
    expect(readFileJson(dataFile('sid-f'))).toEqual({ k1: 'revived' })
  })

  it('路径②（clearSessionDataTombstone，import-service doImport 尾部侧）：纯模块级摘碑后写恢复', async () => {
    const store = newStore()
    store.set('sid-g', 'k1', 'v1')
    await store.clearSession('sid-g')

    clearSessionDataTombstone('sid-g') // import 落地（未打开窗口）显式摘碑
    store.set('sid-g', 'k2', 'imported')
    expect(store.keys('sid-g')).toEqual(['k2'])
  })
})

describe('B5 clearRemovedSessionData：lifecycle.delete 真删除路径直调分发（触发点收窄后挂点）', () => {
  it('已注册实例收到清理（tombstone + trash）；dispose 后不再分发', async () => {
    const store = newStore()
    store.set('sid-h', 'k1', 'v1')
    store.flushSession('sid-h')

    clearRemovedSessionData('sid-h')

    // 分发内部 void…catch：trash 是微任务，flush 后断言
    await vi.waitFor(() => expect(trashState.calls).toContain(dataFile('sid-h')), { interval: 1 })
    expect(isSessionDataCleared('sid-h')).toBe(true)

    // dispose 摘除后再分发：零调用零异常
    store.dispose()
    stores.splice(stores.indexOf(store), 1)
    trashState.calls.length = 0
    expect(() => clearRemovedSessionData('sid-h2')).not.toThrow()
    expect(trashState.calls).toHaveLength(0)
  })

  it('单实例 trash 失败只 warn 不抛（销毁收敛链不被阻断）', async () => {
    const store = newStore()
    store.set('sid-i', 'k1', 'v1')
    store.flushSession('sid-i')
    trashState.failNext = true

    let threw = false
    try {
      clearRemovedSessionData('sid-i')
    } catch {
      threw = true
    }
    expect(threw).toBe(false)
    // 分发侧 void…catch(warn) 消费 rejection；tombstone 仍登记（同步先于 trash）
    expect(isSessionDataCleared('sid-i')).toBe(true)
    await vi.waitFor(() =>
      expect(warnSpy.mock.calls.some((c: unknown[]) => String(c[0]).includes('best-effort failed'))).toBe(true), { interval: 1 })
  })
})

})