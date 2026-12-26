/** @real-impl src/infra/installers/npm-installer.ts, src/infra/installers/plugin-installer-adapter.ts, src/interfaces.ts, src/services/plugin-service/api/commands-api.ts, src/services/plugin-service/api/session-api.ts, src/services/plugin-service/api/ui-api.ts, src/services/plugin-service/api/views-api.ts, src/services/plugin-service/installed-store.ts, src/services/plugin-service/plugin-activator.ts, src/services/plugin-service/plugin-api-freeze.ts, src/services/plugin-service/plugin-fs-guard.ts, src/services/plugin-service/plugin-host.ts, src/services/plugin-service/plugin-permission-storage.ts, src/services/plugin-service/plugin-permission.ts, src/services/plugin-service/plugin-registry.ts, src/services/plugin-service/plugin-rpc-client.ts, src/services/plugin-service/plugin-rpc-server.ts, src/services/plugin-service/plugin-rpc-setup.ts, src/services/plugin-service/plugin-security.ts, src/services/plugin-service/plugin-service.ts, src/services/plugin-service/plugin-storage.ts, src/services/plugin-service/plugin-types.ts, src/services/plugin-service/plugin-ui-snapshot-store.ts, src/services/plugin-service/plugin-version-checker.ts, src/services/plugin-service/session-data-store.ts, src/services/plugin-service/tool-api.ts, src/services/ports/plugin-installer.ts, src/services/provider-write-proxy.ts, src/services/remote-config/remote-config-fetch.ts, src/transport/plugin-message-handler.ts */
/**
 * plugin part 13（gated 真实进程层，P5 落盘合并目标）。
 * 来源（test/ → src/services/plugin-service/__tests__/ 合并，相对路径已按目标深度重算）：
 *   - test/domains-bundle.test.ts 的 describe「plugin.event 业务事件上报（D9）」节（+ 其依赖的 wiredService 装配 helper）
 *   - test/plugin-registry-bundle.test.ts
 *   - test/plugin-rpc-bundle.test.ts
 *   - test/plugin-service-bundle.test.ts
 *
 * 合并约定：源节 describe 名逐字保留；重名顶层标识符加 _mN 后缀；两源同路径的
 * vi.mock(remote-config-fetch) 合并为单一实现（refreshRemoteConfig + loadRemoteConfig 同源）。
 * 源 bundle 保持原位不删（清理由收尾任务统一做）。
 */

import { IMessageBroker, ISessionService } from '../../../../src/interfaces.js'
import { PluginActivator } from '../../../../src/services/plugin-service/plugin-activator.js'
import type { PluginHost as ActivatorHost } from '../../../../src/services/plugin-service/plugin-activator.js'
import { freezeApiSurface } from '../../../../src/services/plugin-service/plugin-api-freeze.js'
import { PluginHost, resolveAndValidateFile } from '../../../../src/services/plugin-service/plugin-host.js'
import { PermissionStorage } from '../../../../src/services/plugin-service/plugin-permission-storage.js'
import { PluginPermissionChecker } from '../../../../src/services/plugin-service/plugin-permission.js'
import { PluginRegistry } from '../../../../src/services/plugin-service/plugin-registry.js'
import { PluginRpcClient } from '../../../../src/services/plugin-service/plugin-rpc-client.js'
import type { ClientPort } from '../../../../src/services/plugin-service/plugin-rpc-client.js'
import { PluginRpcServer, RpcIdentity, WorkerPort, RpcMethodHandler } from '../../../../src/services/plugin-service/plugin-rpc-server.js'
import { EXTERNAL_PLUGIN_DISABLED, EXTERNAL_PLUGIN_DISABLED_MESSAGE, EXTERNAL_PLUGIN_ENABLED } from '../../../../src/services/plugin-service/plugin-security.js'
import { PluginService, findTsxImportArg, resolveEsmLoaderExecArgv } from '../../../../src/services/plugin-service/plugin-service.js'
import { PluginStorage } from '../../../../src/services/plugin-service/plugin-storage.js'
import { RpcResponse, PluginRpcErrorCodes, WorkerToHostMessage, PermissionConstants } from '../../../../src/services/plugin-service/plugin-types.js'
import type { Phase2AgentAPI, PluginDescriptor, ToolEntry, RpcRequest, IPluginServiceDeps, HookContext, PluginModule, TaijiPackageJson, PluginContext } from '../../../../src/services/plugin-service/plugin-types.js'
import type { SessionDataStore } from '../../../../src/services/plugin-service/session-data-store.js'
import { createToolApi, registerToolRpcHandlers } from '../../../../src/services/plugin-service/tool-api.js'
import { InstallResult } from '../../../../src/services/ports/plugin-installer.js'
import type { IPluginInstaller, PreparedPluginInstall } from '../../../../src/services/ports/plugin-installer.js'
import { registerProviderWriteProxy } from '../../../../src/services/provider-write-proxy.js'
import { getSessionPluginDataPath } from '@taiji/shared/paths'
import { PLUGIN_RPC_METHODS, normalizePermissionInput } from '@taiji/shared/plugin-permission-map'
import fs, { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { access, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os, { tmpdir } from 'node:os'
import path, { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginCapabilityForkEnvInput } from '../../../../src/services/plugin-service/plugin-fs-guard.js'
import { MAX_FIND_FILES_RESULTS, findFiles, isAllowedOpenUrl, registerOpenUrlRpcHandler, clearActiveSessionCache, PLUGIN_EVENT_RPC_METHOD } from '../../../../src/services/plugin-service/plugin-rpc-setup.js'
import type { PluginCatalogEntry, HeaderActionUpdatePayload, ClientMessage, PluginUiSnapshotPayload, SessionGroup, SessionSummary, ViewSnapshotItem, PluginEventPayload } from '@taiji/shared'
import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { createCommandsApi, registerCommandRpcHandlers } from '../../../../src/services/plugin-service/api/commands-api.js'
import type { CommandRegistration } from '../../../../src/services/plugin-service/api/commands-api.js'
import { SessionEventDispatch, registerSessionRpcHandlers } from '../../../../src/services/plugin-service/api/session-api.js'
import type { SessionHandlers } from '../../../../src/services/plugin-service/api/session-api.js'
import { registerUiRpcHandlers, resetRuntimeUiExitsForTest, wireRuntimeUiExits } from '../../../../src/services/plugin-service/api/ui-api.js'
import { createViewsApi, registerViewRpcHandlers } from '../../../../src/services/plugin-service/api/views-api.js'
import type { ViewService } from '../../../../src/services/plugin-service/api/views-api.js'
import { PluginUiSnapshotStore } from '../../../../src/services/plugin-service/plugin-ui-snapshot-store.js'
import { PluginMessageHandler } from '../../../../src/transport/plugin-message-handler.js'


// ======================================================================
// ← test/domains-bundle.test.ts :: plugin.event 业务事件上报（D9）
// ======================================================================

/** 记录 postMessage 收到的消息（plugin-rpc 同款） */
function createMockPort_event<T extends { postMessage(msg: unknown): void }>(): T & { messages: unknown[] } {
  const messages: unknown[] = []
  return {
    messages,
    postMessage(msg: unknown) {
      messages.push(msg)
    },
  } as T & { messages: unknown[] }
}

function createMockBroker_event(): IMessageBroker {
  return {
    send: vi.fn(),
    broadcast: vi.fn(),
    sendError: vi.fn(),
  }
}

/** 可对 registry/host 定制的 PluginService 装配（真实 registerRpcMethods 接线） */
function wiredService_event(registryOverrides: {
  descriptors?: Record<string, PluginDescriptor>
  workerIds?: Record<string, string>
} = {}, deps?: { broadcastFn?: (type: string, payload: unknown) => void }) {
  const descriptors = registryOverrides.descriptors ?? {
    'wool-workbuddy': { pluginId: 'wool-workbuddy', pluginPath: '/tmp/wool-workbuddy' } as PluginDescriptor,
  }
  const registry = {
    getDescriptor: (pluginId: string) => descriptors[pluginId],
  }
  const service = new PluginService(registry as never, createMockBroker_event(), deps)
  ;(service as unknown as { registerRpcMethods(): void }).registerRpcMethods()
  const rpcServer = (service as unknown as { rpcServer: PluginRpcServer }).rpcServer
  const host = (service as unknown as { host: { getWorkerHandle(id: string): { workerId: string } | undefined } }).host
  host.getWorkerHandle = (pluginId: string) =>
    registryOverrides.workerIds === undefined || registryOverrides.workerIds[pluginId] === undefined
      ? { workerId: 'w1' }
      : { workerId: registryOverrides.workerIds[pluginId] }
  const port = createMockPort_event<WorkerPort>()
  rpcServer.registerWorker('w1', port, { trustLevel: 'sandbox', pluginId: 'wool-workbuddy' })
  return { service, rpcServer, port }
}

describe('plugin-hooks-bundle', () => {
describe('plugin-ui-event-channel', () => {
describe('plugin.event 业务事件上报（D9）', () => {
  it('Worker RPC plugin.event → 校验后广播 plugin:event 帧（payload 透传，宿主不解释）', async () => {
    const broadcasts: PluginEventPayload[] = []
    const { service } = wiredService_event({}, {
      broadcastFn: (type: string, payload: unknown) => {
        if (type === 'plugin:event') broadcasts.push(payload as PluginEventPayload)
      },
    })
    const rpcServer = (service as unknown as { rpcServer: PluginRpcServer }).rpcServer

    await rpcServer.dispatch('w1', {
      jsonrpc: '2.0',
      id: 1,
      method: PLUGIN_EVENT_RPC_METHOD,
      params: { channel: 'credential-status', payload: { loggedIn: false, reason: 'upstream-401' } },
    })

    expect(broadcasts).toEqual([
      { pluginId: 'wool-workbuddy', channel: 'credential-status', payload: { loggedIn: false, reason: 'upstream-401' } },
    ])
  })

  it('sandbox 通道 pluginId 取通道身份（消息体自报不采信）：伪造他人 pluginId 被身份覆写', async () => {
    const broadcasts: PluginEventPayload[] = []
    const { service } = wiredService_event({}, {
      broadcastFn: (type: string, payload: unknown) => {
        if (type === 'plugin:event') broadcasts.push(payload as PluginEventPayload)
      },
    })
    const rpcServer = (service as unknown as { rpcServer: PluginRpcServer }).rpcServer

    // params 自报 pluginId='wool-trae'（通道身份是 wool-workbuddy）→ 身份优先
    await rpcServer.dispatch('w1', {
      jsonrpc: '2.0',
      id: 2,
      method: PLUGIN_EVENT_RPC_METHOD,
      params: { pluginId: 'wool-trae', channel: 'status', payload: {} },
    })

    expect(broadcasts).toHaveLength(1)
    expect(broadcasts[0]?.pluginId).toBe('wool-workbuddy')
  })

  it('channel 缺失/非字符串 → 结构化拒绝（error response 含字段名），不广播', async () => {
    const broadcasts: PluginEventPayload[] = []
    const { service, port } = wiredService_event({}, {
      broadcastFn: (type: string, payload: unknown) => {
        if (type === 'plugin:event') broadcasts.push(payload as PluginEventPayload)
      },
    })
    const rpcServer = (service as unknown as { rpcServer: PluginRpcServer }).rpcServer

    // dispatch 恒 resolve（handler 抛错转 error response 回 Worker）
    await rpcServer.dispatch('w1', {
      jsonrpc: '2.0',
      id: 3,
      method: PLUGIN_EVENT_RPC_METHOD,
      params: { channel: 42, payload: {} },
    })

    expect(broadcasts).toHaveLength(0)
    expect(port.messages).toHaveLength(1)
    const errorResponse = port.messages[0] as { response?: { error?: { message?: string } } }
    expect(errorResponse.response?.error?.message).toContain('channel')
  })
})
})
});

// ======================================================================
// ← test/plugin-registry-bundle.test.ts
// ======================================================================



// ======================================================================
// ← test/plugin-registry.test.ts
// ======================================================================

const __dirname = dirname(fileURLToPath(import.meta.url))

const FIXTURES_DIR = resolve(__dirname, '../../../../test/fixtures/plugins')


let tmpDir: string


/**
 * 在 <tmpDir>/.taiji/plugins/ 下创建指定名称的插件子目录，
 * 并写入 package.json。
 */
async function createPluginDir(pluginName: string, packageJson: Record<string, unknown>): Promise<string> {
  const pluginDir = join(tmpDir, '.taiji', 'plugins', pluginName)
  await mkdir(pluginDir, { recursive: true })
  await writeFile(join(pluginDir, 'package.json'), JSON.stringify(packageJson, null, 2), 'utf-8')
  return pluginDir
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-registry', () => {
beforeAll(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'plugin-registry-test-'))
})
afterAll(async () => {
  await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('PluginRegistry', () => {
  // ── TC-1-01: scan() discovers valid plugin from fixture dir ────
  it('TC-1-01: scan() discovers valid plugin from fixture dir', async () => {
    // 复制 fixture 到 temp dir
    const pluginDir = join(tmpDir, '.taiji', 'plugins', 'hello-world')
    await mkdir(pluginDir, { recursive: true })
    await cp(join(FIXTURES_DIR, 'hello-world'), pluginDir, { recursive: true })

    const registry = new PluginRegistry(tmpDir, tmpDir)
    const descriptors = await registry.scan()

    expect(descriptors.length >= 1).toBeTruthy()
    const hw = descriptors.find(d => d.pluginId === 'hello-world')!
    expect(hw).toBeTruthy()
    // fixture package.json 是仓库内静态目录，版本恒定——精确断言可抓「读错字段」回归
    expect(hw.version).toBe('0.3.14')
    expect(hw.displayName).toBe('Hello World')
    expect(hw.description).toBe('A test plugin for taiji')
    expect(hw.main).toBe('index.js')
    // S1-W4（D3）新语义：external 插件 trustLevel 由宿主按 source 强制判定（sandbox），
    // manifest 自报 "trusted" 不再生效（回归防护见 plugin-registry-trust.test.ts）
    expect(hw.trustLevel).toBe('sandbox')
    expect(hw.activationEvents.includes('onStartupFinished')).toBeTruthy()
    expect(hw.activationEvents.includes('onSlashCommand:hello')).toBeTruthy()
  })

  // ── TC-1-02: scan() skips invalid manifest (no taijiPlugin field) ─
  it('TC-1-02: scan() skips invalid manifest (no taijiPlugin field)', async () => {
    const noAgent = join(tmpDir, '.taiji', 'plugins', 'no-agent')
    await mkdir(noAgent, { recursive: true })
    await writeFile(
      join(noAgent, 'package.json'),
      JSON.stringify({ name: 'no-agent', version: '1.0.0' }),
      'utf-8',
    )

    const registry = new PluginRegistry(join(tmpDir, 'scan-no-agent'), join(tmpDir, 'scan-no-agent'))
    const descriptors = await registry.scan()
    const found = descriptors.find(d => d.pluginId === 'no-agent')
    expect(found).toBe(undefined)
  })

  // ── TC-1-03: scan() auto-infers activationEvents from contributes ─
  it('TC-1-03: scan() auto-infers activationEvents from contributes', async () => {
    await createPluginDir('infer-test', {
      name: 'infer-test',
      version: '1.0.0',
      taijiPlugin: {
        manifestVersion: 1,
        main: 'index.js',
        // 不声明 onSlashCommand:foo —— 应从 contributes 自动推断
        activationEvents: ['onStartupFinished'],
        contributes: {
          slashCommands: [
            { name: 'foo', description: 'Foo command' },
            { name: 'bar', description: 'Bar command' },
          ],
        },
      },
    })

    const registry = new PluginRegistry(tmpDir, tmpDir)
    await registry.scan()
    const desc = registry.getDescriptor('infer-test')!

    expect(desc).toBeTruthy()
    expect(desc.activationEvents.includes('onStartupFinished')).toBeTruthy()
    expect(
      desc.activationEvents.includes('onSlashCommand:foo'),
    ).toBeTruthy()
    expect(
      desc.activationEvents.includes('onSlashCommand:bar'),
    ).toBeTruthy()
  })

  // ── TC-1-05: reload() re-scans ────────────────────────────────
  it('TC-1-05: reload() re-scans', async () => {
    // 先扫描，此时应包含 hello-world
    const registry = new PluginRegistry(tmpDir, tmpDir)
    const first = await registry.scan()
    expect(first.some(d => d.pluginId === 'hello-world')).toBeTruthy()

    // 添加新插件
    await createPluginDir('late-plugin', {
      name: 'late-plugin',
      version: '1.0.0',
      taijiPlugin: { manifestVersion: 1, main: 'index.js', activationEvents: [] },
    })

    const reloaded = await registry.reload()
    expect(reloaded.some(d => d.pluginId === 'late-plugin')).toBeTruthy()
    expect(reloaded.some(d => d.pluginId === 'hello-world')).toBeTruthy()
  })

  // ── TC-1-06: pluginPath 指向 main 入口文件而非插件目录 ──────────
  // 回归防护：ESM 禁止目录导入（ERR_UNSUPPORTED_DIR_IMPORT），plugin-bootstrap 的
  // load 分支直接 import(pluginPath)，pluginPath 存目录会导致激活必炸
  // （built-in 插件目录缺编译产物时曾因此从未激活成功）
  it('TC-1-06: pluginPath resolves to main entry file, not plugin directory', async () => {
    const pluginDir = join(tmpDir, '.taiji', 'plugins', 'entry-plugin')
    await mkdir(pluginDir, { recursive: true })
    await writeFile(join(pluginDir, 'package.json'), JSON.stringify({
      name: 'entry-plugin',
      version: '1.0.0',
      taijiPlugin: { manifestVersion: 1, main: 'dist/entry.js', activationEvents: [] },
    }), 'utf-8')

    const registry = new PluginRegistry(tmpDir, tmpDir)
    await registry.scan()
    const desc = registry.getDescriptor('entry-plugin')!

    expect(desc).toBeTruthy()
    expect(desc.pluginPath).toBe(join(pluginDir, 'dist', 'entry.js'))
    expect(desc.main).toBe('dist/entry.js')
  })

  // ── TC-1-07: main 缺省时 fallback index.js（向后兼容）──────────
  it('TC-1-07: main falls back to index.js when manifest omits it', async () => {
    const pluginDir = join(tmpDir, '.taiji', 'plugins', 'default-main')
    await mkdir(pluginDir, { recursive: true })
    await writeFile(join(pluginDir, 'package.json'), JSON.stringify({
      name: 'default-main',
      version: '1.0.0',
      taijiPlugin: { manifestVersion: 1, activationEvents: [] },
    }), 'utf-8')

    const registry = new PluginRegistry(tmpDir, tmpDir)
    await registry.scan()
    const desc = registry.getDescriptor('default-main')!

    expect(desc).toBeTruthy()
    expect(desc.main).toBe('index.js')
    expect(desc.pluginPath).toBe(join(pluginDir, 'index.js'))
  })

  // ── TC-1-08: main 越权路径（../ 逃逸 / 绝对路径）被拒 ──────────
  it('TC-1-08: main escaping plugin directory is rejected', async () => {
    await createPluginDir('escape-plugin', {
      name: 'escape-plugin',
      version: '1.0.0',
      taijiPlugin: { manifestVersion: 1, main: '../../outside.js', activationEvents: [] },
    })
    await createPluginDir('absolute-plugin', {
      name: 'absolute-plugin',
      version: '1.0.0',
      taijiPlugin: { manifestVersion: 1, main: '/etc/passwd', activationEvents: [] },
    })

    const registry = new PluginRegistry(tmpDir, tmpDir)
    const descriptors = await registry.scan()

    expect(descriptors.find(d => d.pluginId === 'escape-plugin')).toBe(undefined)
    expect(descriptors.find(d => d.pluginId === 'absolute-plugin')).toBe(undefined)
  })

  // ── built-in 扫描路径两形态（F4 dev 缺口回归防护）────────────────
  // 布局辅助：在 <root>/resources/plugins/<name>/ 下造一个最小 built-in 插件
  async function createBuiltinPlugin(root: string, name: string): Promise<string> {
    const pluginDir = join(root, 'resources', 'plugins', name)
    await mkdir(pluginDir, { recursive: true })
    await writeFile(join(pluginDir, 'package.json'), JSON.stringify({
      name,
      version: '1.0.0',
      taijiPlugin: { manifestVersion: 1, main: 'index.js', activationEvents: ['onStartupFinished'] },
    }), 'utf-8')
    return pluginDir
  }

  // TC-1-09: dev 形态（pnpm dev，cwd=apps/electron，仓库根在上两层）
  it('TC-1-09: built-in dir resolves via ../.. when cwd is apps/electron (dev form)', async () => {
    const root = join(tmpDir, 'builtin-dev-form')
    await createBuiltinPlugin(root, 'builtin-dev')
    // projectRoot 模拟 pnpm dev 的 runtime cwd：<root>/apps/electron
    const projectRoot = join(root, 'apps', 'electron')
    await mkdir(projectRoot, { recursive: true })

    const registry = new PluginRegistry(projectRoot, join(root, 'config'))
    const descriptors = await registry.scan()

    const desc = descriptors.find(d => d.pluginId === 'builtin-dev')
    expect(desc).toBeTruthy()
    expect(desc!.source).toBe('built-in')
    expect(desc!.pluginPath).toBe(join(root, 'resources', 'plugins', 'builtin-dev', 'index.js'))
  })

  // TC-1-10: 仓库根形态（隔离 tsx / 本地 dist / 打包 cwd=Resources，resources 就在 cwd 下）
  it('TC-1-10: built-in dir resolves directly under projectRoot (repo-root/packaged form)', async () => {
    const root = join(tmpDir, 'builtin-root-form')
    await createBuiltinPlugin(root, 'builtin-root')

    const registry = new PluginRegistry(root, join(root, 'config'))
    const descriptors = await registry.scan()

    const desc = descriptors.find(d => d.pluginId === 'builtin-root')
    expect(desc).toBeTruthy()
    expect(desc!.source).toBe('built-in')
    expect(desc!.pluginPath).toBe(join(root, 'resources', 'plugins', 'builtin-root', 'index.js'))
  })

  // TC-1-11: 两候选同时存在时 projectRoot 本地目录优先（候选顺序锁定）
  it('TC-1-11: local resources/plugins wins over ../.. candidate when both exist', async () => {
    const root = join(tmpDir, 'builtin-prio-form')
    await createBuiltinPlugin(root, 'up-level-builtin')
    const projectRoot = join(root, 'apps', 'electron')
    // projectRoot 本地也放一个 built-in
    await createBuiltinPlugin(projectRoot, 'local-builtin')

    const registry = new PluginRegistry(projectRoot, join(root, 'config'))
    const descriptors = await registry.scan()

    expect(descriptors.find(d => d.pluginId === 'local-builtin')).toBeTruthy()
    expect(descriptors.find(d => d.pluginId === 'up-level-builtin')).toBe(undefined)
  })

  // TC-1-12: package.json 非法 JSON → 落 warning 并跳过（U09 重构前覆盖缺口补测）
  it('TC-1-12: scan() skips plugin with unparseable package.json and warns', async () => {
    const badJson = join(tmpDir, '.taiji', 'plugins', 'bad-json')
    await mkdir(badJson, { recursive: true })
    await writeFile(join(badJson, 'package.json'), '{ not valid json', 'utf-8')

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const registry = new PluginRegistry(tmpDir, tmpDir, join(tmpDir, 'builtin-none'))
      const descriptors = await registry.scan()
      expect(descriptors.find(d => d.pluginId === 'bad-json')).toBe(undefined)
      expect(
        warnSpy.mock.calls.some(args => args[0] === `[plugin-registry] invalid JSON in ${join(badJson, 'package.json')}, skipping`),
      ).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
  })

  // TC-1-13: taijiPlugin.manifestVersion !== 1 → 落 warning 并跳过（U09 重构前覆盖缺口补测）
  it('TC-1-13: scan() skips plugin with unsupported manifestVersion and warns', async () => {
    await createPluginDir('bad-manifest-version', {
      name: 'bad-manifest-version',
      version: '1.0.0',
      taijiPlugin: { manifestVersion: 2 },
    })

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const registry = new PluginRegistry(tmpDir, tmpDir, join(tmpDir, 'builtin-none'))
      const descriptors = await registry.scan()
      expect(descriptors.find(d => d.pluginId === 'bad-manifest-version')).toBe(undefined)
      expect(
        warnSpy.mock.calls.some(args => args[0] === '[plugin-registry] bad-manifest-version: missing or invalid taijiPlugin manifest, skipping'),
      ).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
  })
})
});

// ======================================================================
// ← test/plugin-installer.test.ts
// ======================================================================

// Mock downloadPackageTarball（infra 的纯 Node 下载函数），由测试控制成功/失败 +
// 在 targetDir 写入自定义 package.json。installPackage 等其他导出保留 no-op 占位
// 以防 NpmPluginInstaller 误调。
vi.mock('../../../../src/infra/installers/npm-installer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/infra/installers/npm-installer.js')>()
  return { ...actual, downloadPackageTarball: vi.fn(),
  installPackage: vi.fn(),
  uninstallPackage: vi.fn(),
  installDependencies: vi.fn(),
  fetchLatestVersion: vi.fn(),
  NpmInstallError: class extends Error {
    code: 'not_found' | 'network' | 'extract' | 'integrity'
    constructor(code: 'not_found' | 'network' | 'extract' | 'integrity', message: string) {
      super(message)
      this.code = code
      this.name = 'NpmInstallError'
    }
  }, }
})


// Mock remote-config 清单链（U7 双产物接线后 confirmPluginInstall 会查 v2-plugins 清单）：
// 默认回「无缓存且未刷新」（fail-safe 链尾 → config undefined → 跳过扩展安装），防既有
// 用例触真实网络/真实 ~/.taiji 缓存；双产物用例经 refreshRemoteConfigMock 注入 fixture 清单。
const refreshRemoteConfigMock = vi.fn()

vi.mock('../../../../src/services/remote-config/remote-config-fetch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/services/remote-config/remote-config-fetch.js')>()
  return { ...actual, refreshRemoteConfig: (...args: unknown[]) => refreshRemoteConfigMock(...args),
  loadRemoteConfig: (...args: unknown[]) => loadRemoteConfigMock(...args), }
})


// 延迟 import：vi.mock 会被提升到 import 之前，故此处能拿到 mocked 版本。
const { downloadPackageTarball, installDependencies } = await import('../../../../src/infra/installers/npm-installer.js')

const { NpmPluginInstaller } = await import('../../../../src/infra/installers/plugin-installer-adapter.js')

const { InstalledStore } = await import('../../../../src/services/plugin-service/installed-store.js')

const { PluginRegistry: PluginRegistry_dyn } = await import('../../../../src/services/plugin-service/plugin-registry.js')

const { PluginService: PluginService_dyn, PLUGIN_PREPARE_FAILED } = await import('../../../../src/services/plugin-service/plugin-service.js')

const { NAMESPACE_MISMATCH } = await import('@taiji/shared/plugin-namespace')
const mockDownload = vi.mocked(downloadPackageTarball)


let tmpDir_m2_m2_m2_m2_m2_z2: string

let pluginsDir: string


/** 构造插件 package.json 内容（taijiPlugin manifest 字段按 opts 展开）。 */
function pkgJson(name: string, opts?: {
  version?: string
  manifestVersion?: number
  namespace?: string
  capabilities?: string[]
  readPaths?: string[]
  permissions?: string[]
  withMain?: boolean
}): string {
  const taijiPlugin: Record<string, unknown> = { manifestVersion: opts?.manifestVersion ?? 1 }
  if (opts?.namespace !== undefined) taijiPlugin.namespace = opts.namespace
  if (opts?.capabilities !== undefined) taijiPlugin.capabilities = opts.capabilities
  if (opts?.readPaths !== undefined) taijiPlugin.readPaths = opts.readPaths
  if (opts?.permissions !== undefined) taijiPlugin.permissions = opts.permissions
  return JSON.stringify(
    {
      name,
      version: opts?.version ?? '1.0.0',
      ...(opts?.withMain === false ? {} : { main: 'index.js' }),
      taijiPlugin,
    },
    null,
    2,
  )
}


/** mockDownload 变体：在 targetDir 写入给定 fixture（strip=1 解压后包内容落根）。 */
function mockDownloadWrites(pkg: string): void {
  mockDownload.mockImplementation(async (_spec: string, targetDir: string) => {
    await mkdir(targetDir, { recursive: true })
    await writeFile(join(targetDir, 'package.json'), pkg, 'utf-8')
    const parsed = JSON.parse(pkg) as { name: string; version?: string }
    return { name: parsed.name, version: parsed.version ?? '0.0.0' }
  })
}


/** 直接在 pluginsDir 下放置插件目录（预置已安装形态用）。 */
async function writePluginDir(dirName: string, pkg: string): Promise<string> {
  const dir = join(pluginsDir, dirName)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'package.json'), pkg, 'utf-8')
  await writeFile(join(dir, 'index.js'), 'export default {}', 'utf-8')
  return dir
}


function newInstaller(): InstanceType<typeof NpmPluginInstaller> {
  return new NpmPluginInstaller(pluginsDir)
}


function newRegistry(): InstanceType<typeof PluginRegistry_dyn> {
  return new PluginRegistry_dyn(tmpDir_m2_m2_m2_m2_m2_z2, tmpDir_m2_m2_m2_m2_m2_z2, join(tmpDir_m2_m2_m2_m2_m2_z2, 'no-builtin-dir'))
}


interface ProviderEntriesFake {  // oe-exempt:20261027:test:
  listIds: ReturnType<typeof vi.fn<() => Promise<string[]>>>
  delete: ReturnType<typeof vi.fn<(providerId: string) => Promise<void>>>
}


function makeProviderEntries(ids: string[]): ProviderEntriesFake {
  return {
    listIds: vi.fn(async () => [...ids]),
    delete: vi.fn(async () => {}),
  }
}


/** piExtensionInstaller port fake（U7/U4 双产物接线用例）：记录 install/uninstall 入参。
 *  handlesPackage 可选注入（免钉版条目的双产物判定；缺省 = 旧实现未提供该方法的形态）。 */
function makePiExtensionInstaller(): {
  installForCatalogEntry: ReturnType<typeof vi.fn<(entry: { packageName: string; piExtensionVersion: string }) => Promise<{ installedVersion: string }>>>
  uninstallForCatalogEntry: ReturnType<typeof vi.fn<(packageName: string) => Promise<void>>>
  handlesPackage?: ReturnType<typeof vi.fn<(packageName: string) => boolean>>
} {
  return {
    installForCatalogEntry: vi.fn(async () => ({ installedVersion: '0.2.0' })),
    uninstallForCatalogEntry: vi.fn(async () => {}),
  }
}


function buildService(opts?: {
  providerEntries?: ProviderEntriesFake
  piExtensionInstaller?: ReturnType<typeof makePiExtensionInstaller>
}): {
  service: InstanceType<typeof PluginService_dyn>
  registry: InstanceType<typeof PluginRegistry_dyn>
  broker: { send: ReturnType<typeof vi.fn>; broadcast: ReturnType<typeof vi.fn>; sendError: ReturnType<typeof vi.fn> }
} {
  const registry = newRegistry()
  const broker = { send: vi.fn(), broadcast: vi.fn(), sendError: vi.fn() }
  const service = new PluginService_dyn(registry, broker, {
    configDir: tmpDir_m2_m2_m2_m2_m2_z2,
    pluginInstaller: newInstaller(),
    ...(opts?.providerEntries ? { providerEntries: opts.providerEntries } : {}),
    ...(opts?.piExtensionInstaller ? { piExtensionInstaller: opts.piExtensionInstaller } : {}),
  })
  return { service, registry, broker }
}


/** spy 激活链：activatePlugin 吞错不抛，成败以 getState 终态判定（实现同款判据）。 */
function mockActivation(service: InstanceType<typeof PluginService_dyn>, outcome: 'ACTIVE' | 'CRASHED'): void {
  vi.spyOn(service.activator, 'activatePlugin').mockResolvedValue(undefined)
  vi.spyOn(service.activator, 'getState').mockReturnValue(outcome)
}


async function readInstalledJson(): Promise<Record<string, unknown>> {
  // 登记文件可能尚未创建（安装未发生过 = 无残留的断言形态），缺失按空表
  try {
    const raw = await readFile(join(pluginsDir, 'installed.json'), 'utf-8')
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    return {}
  }
}


async function stagingEntries(): Promise<string[]> {
  try {
    return await readdir(join(pluginsDir, '.staging'))
  } catch {
    return []
  }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-installer', () => {
beforeEach(async () => {
  vi.clearAllMocks()
  refreshRemoteConfigMock.mockResolvedValue({ data: undefined, refreshed: false, reason: 'network' })
  // 安装/卸载编排会落 warn（激活失败回滚、清理跳过等），测试不依赖控制台输出
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  tmpDir_m2_m2_m2_m2_m2_z2 = await mkdtemp(join(tmpdir(), 'npm-plugin-installer-test-'))
  pluginsDir = join(tmpDir_m2_m2_m2_m2_m2_z2, 'plugins')
})
afterEach(async () => {
  await rm(tmpDir_m2_m2_m2_m2_m2_z2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {})
  vi.restoreAllMocks()
})
// ── NpmPluginInstaller：prepareInstall（第一段）─────────────────────

describe('NpmPluginInstaller.prepareInstall', () => {
  it('scoped 包解压至暂存，dirName 为 scope__pkg 安全化形态', async () => {
    const installer = newInstaller()
    mockDownloadWrites(pkgJson('@scope/test-plugin', { namespace: 'test-plugin' }))

    const result = await installer.prepareInstall('@scope/test-plugin@1.0.0')

    expect(result.success).toBe(true)
    const prepared = result.prepared!
    expect(prepared.dirName).toBe('scope__test-plugin')
    expect(prepared.stagingPath).toBe(join(pluginsDir, '.staging', 'scope__test-plugin'))
    expect(prepared.packageName).toBe('@scope/test-plugin')
    expect(prepared.version).toBe('1.0.0')
    expect(existsSync(join(prepared.stagingPath, 'package.json'))).toBe(true)
  })

  it('manifest 知情面全量透传（capabilities / readPaths / permissions / namespace）', async () => {
    const installer = newInstaller()
    mockDownloadWrites(pkgJson('plugin-wool-workbuddy', {
      namespace: 'wool-workbuddy',
      capabilities: ['network.http', 'crypto'],
      readPaths: ['Library/Application Support/WorkBuddy'],
      permissions: ['providers.write'],
    }))

    const result = await installer.prepareInstall('plugin-wool-workbuddy')

    expect(result.success).toBe(true)
    expect(result.prepared!.capabilities).toEqual(['network.http', 'crypto'])
    expect(result.prepared!.readPaths).toEqual(['Library/Application Support/WorkBuddy'])
    expect(result.prepared!.permissions).toEqual(['providers.write'])
    expect(result.prepared!.namespace).toBe('wool-workbuddy')
  })

  it('manifestVersion ≠ 1 → 拒装且暂存无残留', async () => {
    const installer = newInstaller()
    mockDownloadWrites(pkgJson('bad-plugin', { manifestVersion: 2 }))

    const result = await installer.prepareInstall('bad-plugin')

    expect(result.success).toBe(false)
    expect(result.error).toContain('Not a valid taiji plugin')
    expect(existsSync(join(pluginsDir, '.staging', 'bad-plugin'))).toBe(false)
  })

  it('manifest 未声明 namespace → prepared.namespace 为 undefined（非 provider 插件常态）', async () => {
    const installer = newInstaller()
    mockDownloadWrites(pkgJson('plain-plugin'))

    const result = await installer.prepareInstall('plain-plugin')

    expect(result.success).toBe(true)
    expect(result.prepared!.namespace).toBeUndefined()
    expect(result.prepared!.capabilities).toEqual([])
  })

  it('下载失败 → success:false 且无暂存残留', async () => {
    const installer = newInstaller()
    mockDownload.mockRejectedValue(new Error('registry network error'))

    const result = await installer.prepareInstall('some-package')

    expect(result.success).toBe(false)
    expect(result.error).toContain('registry network error')
    expect(existsSync(join(pluginsDir, '.staging', 'some-package'))).toBe(false)
  })

  it('同插件重复 prepare 先清旧暂存（幂等重下）', async () => {
    const installer = newInstaller()
    const staleMarker = join(pluginsDir, '.staging', 'my-plugin', 'stale.txt')
    await mkdir(join(pluginsDir, '.staging', 'my-plugin'), { recursive: true })
    await writeFile(staleMarker, 'leftover', 'utf-8')
    mockDownloadWrites(pkgJson('my-plugin'))

    const result = await installer.prepareInstall('my-plugin')

    expect(result.success).toBe(true)
    expect(existsSync(staleMarker)).toBe(false)
    expect(existsSync(join(result.prepared!.stagingPath, 'package.json'))).toBe(true)
  })

  it('④ 声明 dependencies：prepare 段装依赖进暂存（随 commit 换入 pluginDir/node_modules）', async () => {
    const installer = newInstaller()
    const pkg = JSON.parse(pkgJson('@scope/test-plugin', { namespace: 'test-plugin' })) as Record<string, unknown>
    pkg.dependencies = { '@scope/shared-lib': '^1.0.0' }
    mockDownloadWrites(JSON.stringify(pkg))
    vi.mocked(installDependencies).mockResolvedValue({ failed: [] })

    const result = await installer.prepareInstall('@scope/test-plugin@1.0.0')

    expect(result.success).toBe(true)
    // 依赖落暂存目录 node_modules——暂存整体 rename 提交后即 pluginDir/node_modules
    //（sandbox 裸导入解析边界内），暂存/回滚语义不变
    expect(vi.mocked(installDependencies)).toHaveBeenCalledWith(result.prepared!.stagingPath)
  })

  it('④ 依赖安装失败：整体废弃暂存 + 结构化错误（fail-fast 在安装确认前）', async () => {
    const installer = newInstaller()
    const pkg = JSON.parse(pkgJson('my-plugin')) as Record<string, unknown>
    pkg.dependencies = { 'missing-dep': '^1.0.0' }
    mockDownloadWrites(JSON.stringify(pkg))
    vi.mocked(installDependencies).mockResolvedValue({
      failed: [{ name: 'missing-dep', error: 'Package not found (404)' }],
    })

    const result = await installer.prepareInstall('my-plugin')

    expect(result.success).toBe(false)
    expect(result.error).toContain('PLUGIN_DEPENDENCIES_INSTALL_FAILED')
    expect(result.error).toContain('missing-dep')
    expect(existsSync(join(pluginsDir, '.staging', 'my-plugin'))).toBe(false)
  })

  it('④ 零依赖插件：不触发依赖安装（零开销路径）', async () => {
    const installer = newInstaller()
    mockDownloadWrites(pkgJson('plain-plugin'))

    const result = await installer.prepareInstall('plain-plugin')

    expect(result.success).toBe(true)
    expect(vi.mocked(installDependencies)).not.toHaveBeenCalled()
  })
})
// ── NpmPluginInstaller：commitInstall / rollbackInstall（第二段与回滚）──

describe('NpmPluginInstaller.commitInstall', () => {
  function preparedOf(dirName: string): PreparedPluginInstall {
    return {
      dirName,
      packageName: `@scope/${dirName.replace('__', '/')}`,
      version: '1.0.0',
      stagingPath: join(pluginsDir, '.staging', dirName),
      capabilities: [],
      readPaths: [],
      permissions: [],
    }
  }

  it('首次提交：暂存单步换入正式目录，暂存消失', async () => {
    const installer = newInstaller()
    const dirName = 'scope__app'
    await mkdir(join(pluginsDir, '.staging', dirName), { recursive: true })
    await writeFile(join(pluginsDir, '.staging', dirName, 'package.json'), pkgJson('pkg'), 'utf-8')

    const result = await installer.commitInstall(preparedOf(dirName))

    expect(result.success).toBe(true)
    expect(result.pluginId).toBe(dirName)
    expect(result.path).toBe(join(pluginsDir, dirName))
    expect(existsSync(join(pluginsDir, dirName, 'package.json'))).toBe(true)
    expect(await stagingEntries()).toEqual([])
  })

  it('更新提交：旧版本被替换入 replacing 位（保留至激活终局清理），新版入位', async () => {
    const installer = newInstaller()
    const dirName = 'my-plugin'
    await writePluginDir(dirName, pkgJson('my-plugin', { version: '1.0.0' }))
    await mkdir(join(pluginsDir, '.staging', dirName), { recursive: true })
    await writeFile(join(pluginsDir, '.staging', dirName, 'package.json'), pkgJson('my-plugin', { version: '2.0.0' }), 'utf-8')

    const result = await installer.commitInstall(preparedOf(dirName))

    expect(result.success).toBe(true)
    const newPkg = JSON.parse(await readFile(join(pluginsDir, dirName, 'package.json'), 'utf-8')) as { version: string }
    expect(newPkg.version).toBe('2.0.0')
    // replacing 位保留（提交后激活失败的回滚仍需旧版本），激活成功后由 discardReplaced 清理
    const replacingPkg = JSON.parse(
      await readFile(join(pluginsDir, '.staging', `.replacing-${dirName}`, 'package.json'), 'utf-8'),
    ) as { version: string }
    expect(replacingPkg.version).toBe('1.0.0')

    await installer.discardReplaced(preparedOf(dirName))
    expect(await stagingEntries()).toEqual([])
  })

  it('换入失败（暂存缺失）→ success:false 且旧版本目录幸存、内容不变', async () => {
    const installer = newInstaller()
    const dirName = 'my-plugin'
    await writePluginDir(dirName, pkgJson('my-plugin', { version: '1.0.0' }))
    // prepared.stagingPath 指向不存在的暂存 → rename 必败（ENOENT）

    const result = await installer.commitInstall(preparedOf(dirName))

    expect(result.success).toBe(false)
    const oldPkg = JSON.parse(await readFile(join(pluginsDir, dirName, 'package.json'), 'utf-8')) as { version: string }
    expect(oldPkg.version).toBe('1.0.0')
  })
})
describe('NpmPluginInstaller.rollbackInstall', () => {
  async function preparedWithStaging(dirName: string, stagingVersion: string): Promise<PreparedPluginInstall> {
    await mkdir(join(pluginsDir, '.staging', dirName), { recursive: true })
    await writeFile(join(pluginsDir, '.staging', dirName, 'package.json'), pkgJson(dirName, { version: stagingVersion }), 'utf-8')
    return {
      dirName,
      packageName: dirName,
      version: stagingVersion,
      stagingPath: join(pluginsDir, '.staging', dirName),
      capabilities: [],
      readPaths: [],
      permissions: [],
    }
  }

  it('无旧版本：删除刚提交的新版目录', async () => {
    const installer = newInstaller()
    const prepared = await preparedWithStaging('my-plugin', '2.0.0')
    await installer.commitInstall(prepared)
    expect(existsSync(join(pluginsDir, 'my-plugin'))).toBe(true)

    await installer.rollbackInstall(prepared)

    expect(existsSync(join(pluginsDir, 'my-plugin'))).toBe(false)
  })

  it('更新场景：新版删除、旧版本从替换位恢复（旧版本幸存）', async () => {
    const installer = newInstaller()
    const dirName = 'my-plugin'
    await writePluginDir(dirName, pkgJson('my-plugin', { version: '1.0.0' }))
    const prepared = await preparedWithStaging(dirName, '2.0.0')
    await installer.commitInstall(prepared)
    // 模拟提交完成、激活失败的现场：replacing 位留有旧版 1.0.0
    const replacingPath = join(pluginsDir, '.staging', `.replacing-${dirName}`)
    await mkdir(join(pluginsDir, '.staging'), { recursive: true })
    await rm(replacingPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    await mkdir(replacingPath, { recursive: true })
    await writeFile(join(replacingPath, 'package.json'), pkgJson(dirName, { version: '1.0.0' }), 'utf-8')

    await installer.rollbackInstall(prepared)

    expect(existsSync(join(pluginsDir, dirName, 'package.json'))).toBe(true)
    const restoredPkg = JSON.parse(await readFile(join(pluginsDir, dirName, 'package.json'), 'utf-8')) as { version: string }
    expect(restoredPkg.version).toBe('1.0.0')
    expect(await stagingEntries()).toEqual([])
  })
})
describe('NpmPluginInstaller.sweepStaging（启动清扫，恢复类）', () => {
  it('正常暂存残留 → 删除', async () => {
    const installer = newInstaller()
    await mkdir(join(pluginsDir, '.staging', 'half-installed'), { recursive: true })
    await writeFile(join(pluginsDir, '.staging', 'half-installed', 'package.json'), '{}', 'utf-8')

    await installer.sweepStaging()

    expect(existsSync(join(pluginsDir, '.staging', 'half-installed'))).toBe(false)
  })

  it('替换位残留 + 正式位缺失 → 旧版本恢复为正式目录', async () => {
    const installer = newInstaller()
    const replacingPath = join(pluginsDir, '.staging', '.replacing-my-plugin')
    await mkdir(replacingPath, { recursive: true })
    await writeFile(join(replacingPath, 'package.json'), pkgJson('my-plugin', { version: '1.0.0' }), 'utf-8')

    await installer.sweepStaging()

    expect(existsSync(join(pluginsDir, 'my-plugin', 'package.json'))).toBe(true)
    expect(await stagingEntries()).toEqual([])
  })

  it('替换位残留 + 正式位存在（新版已入位）→ 替换位删除', async () => {
    const installer = newInstaller()
    await writePluginDir('my-plugin', pkgJson('my-plugin', { version: '2.0.0' }))
    const replacingPath = join(pluginsDir, '.staging', '.replacing-my-plugin')
    await mkdir(replacingPath, { recursive: true })
    await writeFile(join(replacingPath, 'package.json'), pkgJson('my-plugin', { version: '1.0.0' }), 'utf-8')

    await installer.sweepStaging()

    const curPkg = JSON.parse(await readFile(join(pluginsDir, 'my-plugin', 'package.json'), 'utf-8')) as { version: string }
    expect(curPkg.version).toBe('2.0.0')
    expect(await stagingEntries()).toEqual([])
  })

  it('暂存区不存在 → no-op 不抛', async () => {
    const installer = newInstaller()
    await expect(installer.sweepStaging()).resolves.toBeUndefined()
  })
})
describe('NpmPluginInstaller.uninstall', () => {
  it('删除插件目录', async () => {
    const dir = await writePluginDir('test-plugin', pkgJson('test-plugin'))
    const installer = newInstaller()

    await installer.uninstall('test-plugin', dir)

    await expect(readFile(join(dir, 'package.json'), 'utf-8')).rejects.toThrow()
  })
})
// ── InstalledStore：installed.json（只记安装时间，D11）──────────────

describe('InstalledStore', () => {
  function newStore(): InstanceType<typeof InstalledStore> {
    return new InstalledStore(pluginsDir)
  }

  it('recordInstalled 后 schema 只含 installedAt（版本与命名空间不落盘）', async () => {
    const store = newStore()

    await store.recordInstalled('my-plugin', '2026-10-24T00:00:00.000Z')

    const file = await readInstalledJson()
    expect(file).toEqual({ 'my-plugin': { installedAt: '2026-10-24T00:00:00.000Z' } })
    const entry = file['my-plugin'] as Record<string, unknown>
    expect(Object.keys(entry)).toEqual(['installedAt'])
  })

  it('recordUninstalled 移除条目', async () => {
    const store = newStore()
    await store.recordInstalled('a')
    await store.recordInstalled('b')

    await store.recordUninstalled('a')

    const file = await readInstalledJson()
    expect(Object.keys(file)).toEqual(['b'])
  })

  it('load：文件缺失 → 空表；损坏 JSON → 空表（容错不抛）', async () => {
    const store = newStore()
    expect(await store.load()).toEqual({})

    await mkdir(pluginsDir, { recursive: true })
    await writeFile(join(pluginsDir, 'installed.json'), '{ not json', 'utf-8')
    expect(await store.load()).toEqual({})
  })
})
// ── PluginRegistry：扫描口径与安装目录名对齐（S8）──────────────────

describe('PluginRegistry 扫描口径', () => {
  it('scope__pkg 目录形态被发现，pluginId 即目录名，version 读包内 package.json', async () => {
    await writePluginDir('scope__test-plugin', pkgJson('@scope/test-plugin', { version: '3.2.1' }))
    const registry = newRegistry()

    const descriptors = await registry.scan()

    const found = descriptors.find(d => d.pluginId === 'scope__test-plugin')
    expect(found).toBeDefined()
    expect(found!.version).toBe('3.2.1')
  })

  it('.staging 等辅助目录不作为插件扫描', async () => {
    await writePluginDir('real-plugin', pkgJson('real-plugin'))
    await mkdir(join(pluginsDir, '.staging', 'half-installed'), { recursive: true })
    await writeFile(join(pluginsDir, '.staging', 'half-installed', 'package.json'), pkgJson('half-installed'), 'utf-8')
    const registry = newRegistry()

    const descriptors = await registry.scan()

    expect(descriptors.map(d => d.pluginId)).toEqual(['real-plugin'])
  })
})
// ── PluginService：两段式编排 + 回滚 + 卸载清理（S8 / S18 / S22）────

describe('PluginService 两段式安装编排', () => {
  it('prepare → 确认卡知情面；confirm → 提交落盘 + 注册 + installed.json 登记 + 广播（S27/S8）', async () => {
    const { service, registry, broker } = buildService()
    mockDownloadWrites(pkgJson('@scope/test-plugin', {
      namespace: 'test-plugin',
      capabilities: ['network.http'],
      readPaths: ['some/path'],
    }))
    mockActivation(service, 'ACTIVE')

    const preview = await service.preparePluginInstall('@scope/test-plugin@1.0.0')
    expect(preview.pluginId).toBe('scope__test-plugin')
    expect(preview.packageName).toBe('@scope/test-plugin')
    expect(preview.capabilities).toEqual(['network.http'])
    expect(preview.readPaths).toEqual(['some/path'])
    expect(preview.namespace).toBe('test-plugin')
    // 未确认不落盘：只有暂存，正式目录未触及
    expect(existsSync(join(pluginsDir, 'scope__test-plugin'))).toBe(false)

    const result = await service.confirmPluginInstall('scope__test-plugin')

    expect(result.success).toBe(true)
    expect(result.pluginId).toBe('scope__test-plugin')
    expect(existsSync(join(pluginsDir, 'scope__test-plugin', 'package.json'))).toBe(true)
    expect(registry.getDescriptor('scope__test-plugin')).toBeDefined()
    const installed = await readInstalledJson()
    expect(Object.keys(installed)).toEqual(['scope__test-plugin'])
    expect(broker.broadcast).toHaveBeenCalledWith(expect.objectContaining({ type: 'config.plugins' }))
  })

  it('cancel → 暂存清理，再 confirm 报无 pending（未确认不发生安装落盘）', async () => {
    const { service } = buildService()
    mockDownloadWrites(pkgJson('cancel-me'))
    mockActivation(service, 'ACTIVE')

    await service.preparePluginInstall('cancel-me')
    expect(existsSync(join(pluginsDir, '.staging', 'cancel-me'))).toBe(true)

    await service.cancelPluginInstall('cancel-me')

    expect(existsSync(join(pluginsDir, '.staging', 'cancel-me'))).toBe(false)
    const result = await service.confirmPluginInstall('cancel-me')
    expect(result.success).toBe(false)
    expect(existsSync(join(pluginsDir, 'cancel-me'))).toBe(false)
  })

  it('confirm 无 pending 登记 → success:false', async () => {
    const { service } = buildService()
    const result = await service.confirmPluginInstall('never-prepared')
    expect(result.success).toBe(false)
  })

  it('S22：namespace 不匹配 → prepare 抛 NAMESPACE_MISMATCH 且列表/目录/暂存无残留', async () => {
    const { service, registry } = buildService()
    mockDownloadWrites(pkgJson('@scope/test-plugin', { namespace: 'totally-different' }))

    const err = await service.preparePluginInstall('@scope/test-plugin@1.0.0').catch((e: unknown) => e)

    expect((err as Error).message).toContain('NAMESPACE_MISMATCH')
    expect((err as { code?: string }).code).toBe(NAMESPACE_MISMATCH)
    expect(registry.getAllDescriptors()).toEqual([])
    expect(existsSync(join(pluginsDir, 'scope__test-plugin'))).toBe(false)
    expect(await stagingEntries()).toEqual([])
  })

  it('S22 反例：namespace 声明与包名推导一致 → prepare 成功且 namespace 为推导值', async () => {
    const { service } = buildService()
    mockDownloadWrites(pkgJson('@zhushanwen/plugin-wool-workbuddy', { namespace: 'wool-workbuddy' }))
    mockActivation(service, 'ACTIVE')

    const preview = await service.preparePluginInstall('@zhushanwen/plugin-wool-workbuddy')

    expect(preview.namespace).toBe('wool-workbuddy')
  })

  it('S18 档 1：manifest 校验失败 → 五处无残留 + 后续正常安装成功', async () => {
    const { service, registry } = buildService()
    mockDownloadWrites(pkgJson('broken-plugin', { manifestVersion: 2 }))
    mockActivation(service, 'ACTIVE')

    const result = await service.installPlugin('broken-plugin')

    expect(result.success).toBe(false)
    // 五处无残留：列表 / 注册表 / 插件目录 / 暂存 / installed.json
    expect(service.getDiscoveredPlugins().map(p => p.pluginId)).not.toContain('broken-plugin')
    expect(registry.getDescriptor('broken-plugin')).toBeUndefined()
    expect(existsSync(join(pluginsDir, 'broken-plugin'))).toBe(false)
    expect(await stagingEntries()).toEqual([])
    expect(await readInstalledJson()).toEqual({})

    // 后续正常安装成功
    mockDownloadWrites(pkgJson('good-plugin'))
    const second = await service.installPlugin('good-plugin')
    expect(second.success).toBe(true)
    expect(existsSync(join(pluginsDir, 'good-plugin', 'package.json'))).toBe(true)
  })

  it('S18 档 2：激活失败 → 五处无残留、旧版本幸存（更新场景）+ 后续正常安装成功', async () => {
    const { service, registry } = buildService()
    // 预置已安装旧版本 1.0.0
    await writePluginDir('upgradable', pkgJson('upgradable', { version: '1.0.0' }))
    const registryBefore = await registry.scan()
    expect(registryBefore.find(d => d.pluginId === 'upgradable')).toBeDefined()

    // 更新到 2.0.0，激活失败（getState = CRASHED）
    mockDownloadWrites(pkgJson('upgradable', { version: '2.0.0' }))
    mockActivation(service, 'CRASHED')

    const result = await service.installPlugin('upgradable')

    expect(result.success).toBe(false)
    expect(result.error).toContain('rolled back')
    // 五处无残留（新版）
    expect(existsSync(join(pluginsDir, '.staging', 'upgradable'))).toBe(false)
    expect(await stagingEntries()).toEqual([])
    const installed = await readInstalledJson()
    expect(Object.keys(installed)).not.toContain('upgradable')
    // 旧版本幸存：目录内容回到 1.0.0，注册表重扫后仍是旧版
    const oldPkg = JSON.parse(await readFile(join(pluginsDir, 'upgradable', 'package.json'), 'utf-8')) as { version: string }
    expect(oldPkg.version).toBe('1.0.0')
    const after = await registry.scan()
    expect(after.find(d => d.pluginId === 'upgradable')?.version).toBe('1.0.0')

    // 后续正常安装成功（激活恢复）
    mockActivation(service, 'ACTIVE')
    mockDownloadWrites(pkgJson('fresh-after-rollback'))
    const second = await service.installPlugin('fresh-after-rollback')
    expect(second.success).toBe(true)
    expect(Object.keys(await readInstalledJson())).toContain('fresh-after-rollback')
  })

  it('两段式激活失败回滚 → pending 随失败清理，重试 confirm 报可操作错误（非原始 ENOENT）', async () => {
    const { service } = buildService()
    mockDownloadWrites(pkgJson('activate-fail-plugin'))
    mockActivation(service, 'CRASHED')

    await service.preparePluginInstall('activate-fail-plugin')
    const first = await service.confirmPluginInstall('activate-fail-plugin')

    expect(first.success).toBe(false)
    expect(first.error).toContain('rolled back')
    expect(first.error).toContain('请重新发起安装')
    // staging 已被 commit rename 消费、正式目录被 rollback 删除
    expect(await stagingEntries()).toEqual([])
    expect(existsSync(join(pluginsDir, 'activate-fail-plugin'))).toBe(false)

    // 重试确认：pending 已随失败清理 → 指向恢复动作的可操作错误；
    // 若 pending 残留，此处是对缺失 staging rename 的原始 ENOENT 文案
    const retry = await service.confirmPluginInstall('activate-fail-plugin')
    expect(retry.success).toBe(false)
    expect(retry.error).toContain('call preparePluginInstall first')
  })

  it('直通 installPlugin（旧通道）：prepare + commit 一次完成，含激活与登记', async () => {
    const { service, registry, broker } = buildService()
    mockDownloadWrites(pkgJson('direct-plugin'))
    mockActivation(service, 'ACTIVE')

    const result = await service.installPlugin('direct-plugin')

    expect(result.success).toBe(true)
    expect(result.pluginId).toBe('direct-plugin')
    expect(registry.getDescriptor('direct-plugin')).toBeDefined()
    expect(Object.keys(await readInstalledJson())).toEqual(['direct-plugin'])
    expect(broker.broadcast).toHaveBeenCalledWith(expect.objectContaining({ type: 'config.plugins' }))
  })

  // ── R-1（2026-10-24 裁决）：更新链先 terminate 旧沙箱进程再激活（进程即模块边界）──
  // 单测层断言机制（terminate 先于 activatePlugin 的调用顺序 + trusted 跳过 + 回滚
  // 重激活）；真 fork 的「新代码生效 / PID 变化」终验归真机 a26 剧本（本层不 spawn）。

  it('R-1：已激活插件更新 → commit 后、activatePlugin 前 terminate 旧 sandbox fork', async () => {
    const { service } = buildService()
    await writePluginDir('upgradable', pkgJson('upgradable', { version: '1.0.0' }))
    mockDownloadWrites(pkgJson('upgradable', { version: '2.0.0' }))
    mockActivation(service, 'ACTIVE')
    const terminate = vi.spyOn(service.host, 'terminateWorker').mockResolvedValue(undefined)
    vi.spyOn(service.host, 'getWorkerHandle').mockReturnValue({ workerId: 'sandbox-42', postMessage: vi.fn() })

    const result = await service.installPlugin('upgradable')

    expect(result.success).toBe(true)
    expect(terminate).toHaveBeenCalledTimes(1)
    expect(terminate).toHaveBeenCalledWith('sandbox-42')
    // 顺序 = 缺陷本体：terminate 必须先于激活（否则 assignProcess 复用旧 fork + ESM
    // 模块缓存，更新后仍跑旧代码）
    expect(terminate.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(service.activator.activatePlugin).mock.invocationCallOrder[0]!,
    )
  })

  it('R-1：trusted 共享 Worker（非 sandbox- 前缀）→ 不 terminate（镜像卸载侧跳过判定）', async () => {
    const { service } = buildService()
    mockDownloadWrites(pkgJson('trusted-plugin'))
    mockActivation(service, 'ACTIVE')
    const terminate = vi.spyOn(service.host, 'terminateWorker').mockResolvedValue(undefined)
    vi.spyOn(service.host, 'getWorkerHandle').mockReturnValue({ workerId: 'worker-7', postMessage: vi.fn() })

    const result = await service.installPlugin('trusted-plugin')

    expect(result.success).toBe(true)
    expect(terminate).not.toHaveBeenCalled()
  })

  it('R-1：必败包更新（激活失败）→ 旧沙箱终结 + 回滚可达 + 旧版本重激活', async () => {
    const { service } = buildService()
    await writePluginDir('upgradable', pkgJson('upgradable', { version: '1.0.0' }))
    mockDownloadWrites(pkgJson('upgradable', { version: '2.0.0' }))
    mockActivation(service, 'CRASHED')
    const terminate = vi.spyOn(service.host, 'terminateWorker').mockResolvedValue(undefined)
    vi.spyOn(service.host, 'getWorkerHandle').mockReturnValue({ workerId: 'sandbox-9', postMessage: vi.fn() })

    const result = await service.installPlugin('upgradable')

    expect(result.success).toBe(false)
    expect(result.error).toContain('rolled back')
    expect(terminate).toHaveBeenCalledWith('sandbox-9')
    // 回滚分支对恢复的旧版本 best-effort 重激活（S26「旧版本幸存可用」的进程态语义：
    // 旧沙箱已终结，旧代码在新 fork 中重新激活，而非依赖被终结的旧进程）
    expect(vi.mocked(service.activator.activatePlugin)).toHaveBeenCalledTimes(2)
    // D6 问题 3：新版激活段起的坏 fork 在回滚重激活前也要终结（不终结则重激活复用
    // 坏进程 + ESM 缓存重放必抛错代码，停 discovered——与提交段 terminate 对称）
    expect(terminate).toHaveBeenCalledTimes(2)
    // D6 B1：回滚分支 removeDescriptor 后必须 registerDescriptors 回填（reload 恢复的
    // 旧版 descriptor），否则 activatePlugin 开头 descriptor 缺失静默 no-op = 重激活死路径。
    // 行为判据 = 回滚后 descriptors 表含本插件（activatePlugin 的 no-op 前置不再成立）
    expect(service.activator.getState('upgradable')).toBe('CRASHED') // mock 终态可达 = descriptor 在表内（真实实现不再 no-op）
    expect(service.registry.getDescriptor('upgradable')).toBeDefined()
    const oldPkg = JSON.parse(await readFile(join(pluginsDir, 'upgradable', 'package.json'), 'utf-8')) as { version: string }
    expect(oldPkg.version).toBe('1.0.0')
  })

  it('串行锁：并发两次安装严格串行（第二次等待第一次完成才开始下载）', async () => {
    const { service } = buildService()
    mockActivation(service, 'ACTIVE')
    const events: string[] = []
    let releaseFirst!: () => void
    const gate = new Promise<void>(resolve => { releaseFirst = resolve })
    mockDownload.mockImplementation(async (spec: string, targetDir: string) => {
      events.push(`start:${spec}`)
      if (spec === 'first-plugin') await gate
      events.push(`end:${spec}`)
      await mkdir(targetDir, { recursive: true })
      await writeFile(join(targetDir, 'package.json'), pkgJson(spec), 'utf-8')
      return { name: spec, version: '1.0.0' }
    })

    const p1 = service.installPlugin('first-plugin')
    const p2 = service.installPlugin('second-plugin')
    releaseFirst()
    await Promise.all([p1, p2])

    // 有锁：first 完成后 second 才开始；无锁时 two start 会插在 first end 之前
    expect(events[0]).toBe('start:first-plugin')
    expect(events.indexOf('start:second-plugin')).toBeGreaterThan(events.indexOf('end:first-plugin'))
  })
})
describe('PluginService 双产物安装编排（U7/D6：confirm 成功后接 pi 扩展成员安装）', () => {
  const WOOL_ENTRY = {
    packageName: '@zhushanwen/plugin-wool-workbuddy',
    pluginId: 'zhushanwen__plugin-wool-workbuddy',
    displayName: 'WorkBuddy',
    pluginVersion: '1.0.0',
    piExtensionVersion: '0.2.0',
  }

  function mockCatalog(entries: unknown[]): void {
    refreshRemoteConfigMock.mockResolvedValue({ data: { version: 1, plugins: entries }, refreshed: true })
  }

  it('清单条目携带 piExtensionVersion（双产物）→ confirm 成功后调 piExtensionInstaller 安装扩展成员', async () => {
    const piExtensionInstaller = makePiExtensionInstaller()
    const { service } = buildService({ piExtensionInstaller })
    mockCatalog([WOOL_ENTRY])
    mockDownloadWrites(pkgJson('@zhushanwen/plugin-wool-workbuddy', { namespace: 'wool-workbuddy' }))
    mockActivation(service, 'ACTIVE')

    await service.preparePluginInstall('@zhushanwen/plugin-wool-workbuddy')
    const result = await service.confirmPluginInstall('zhushanwen__plugin-wool-workbuddy')

    expect(result.success).toBe(true)
    expect(piExtensionInstaller.installForCatalogEntry).toHaveBeenCalledWith({
      packageName: '@zhushanwen/plugin-wool-workbuddy',
      piExtensionVersion: '0.2.0',
    })
  })

  it('单产物条目（无 piExtensionVersion）→ 跳过扩展安装，confirm 成功', async () => {
    const piExtensionInstaller = makePiExtensionInstaller()
    const { service } = buildService({ piExtensionInstaller })
    mockCatalog([{ ...WOOL_ENTRY, piExtensionVersion: undefined }])
    mockDownloadWrites(pkgJson('@zhushanwen/plugin-wool-workbuddy', { namespace: 'wool-workbuddy' }))
    mockActivation(service, 'ACTIVE')

    await service.preparePluginInstall('@zhushanwen/plugin-wool-workbuddy')
    const result = await service.confirmPluginInstall('zhushanwen__plugin-wool-workbuddy')

    expect(result.success).toBe(true)
    expect(piExtensionInstaller.installForCatalogEntry).not.toHaveBeenCalled()
  })

  it('免钉版 wool 条目（无 piExtensionVersion）+ installer 声明 handlesPackage → 仍安装扩展成员（版本跟随 wool-manifest，入参 piExtensionVersion=undefined）', async () => {
    const handlesPackage = vi.fn(() => true)
    const piExtensionInstaller = { ...makePiExtensionInstaller(), handlesPackage }
    const { service } = buildService({ piExtensionInstaller })
    mockCatalog([{ ...WOOL_ENTRY, pluginVersion: undefined, piExtensionVersion: undefined }])
    mockDownloadWrites(pkgJson('@zhushanwen/plugin-wool-workbuddy', { namespace: 'wool-workbuddy' }))
    mockActivation(service, 'ACTIVE')

    await service.preparePluginInstall('@zhushanwen/plugin-wool-workbuddy')
    const result = await service.confirmPluginInstall('zhushanwen__plugin-wool-workbuddy')

    expect(result.success).toBe(true)
    expect(handlesPackage).toHaveBeenCalledWith('@zhushanwen/plugin-wool-workbuddy')
    expect(piExtensionInstaller.installForCatalogEntry).toHaveBeenCalledTimes(1)
    expect(piExtensionInstaller.installForCatalogEntry.mock.calls[0][0]).toEqual({
      packageName: '@zhushanwen/plugin-wool-workbuddy',
      piExtensionVersion: undefined,
    })
  })

  it('免钉版条目 + installer 未提供 handlesPackage（旧实现）→ 按单产物跳过（向后兼容）', async () => {
    const piExtensionInstaller = makePiExtensionInstaller()
    const { service } = buildService({ piExtensionInstaller })
    mockCatalog([{ ...WOOL_ENTRY, pluginVersion: undefined, piExtensionVersion: undefined }])
    mockDownloadWrites(pkgJson('@zhushanwen/plugin-wool-workbuddy', { namespace: 'wool-workbuddy' }))
    mockActivation(service, 'ACTIVE')

    await service.preparePluginInstall('@zhushanwen/plugin-wool-workbuddy')
    const result = await service.confirmPluginInstall('zhushanwen__plugin-wool-workbuddy')

    expect(result.success).toBe(true)
    expect(piExtensionInstaller.installForCatalogEntry).not.toHaveBeenCalled()
  })

  it('免钉版条目 + handlesPackage 判非双产物包名 → 跳过扩展安装', async () => {
    const piExtensionInstaller = { ...makePiExtensionInstaller(), handlesPackage: vi.fn(() => false) }
    const { service } = buildService({ piExtensionInstaller })
    mockCatalog([{ ...WOOL_ENTRY, piExtensionVersion: undefined }])
    mockDownloadWrites(pkgJson('@zhushanwen/plugin-wool-workbuddy', { namespace: 'wool-workbuddy' }))
    mockActivation(service, 'ACTIVE')

    await service.preparePluginInstall('@zhushanwen/plugin-wool-workbuddy')
    const result = await service.confirmPluginInstall('zhushanwen__plugin-wool-workbuddy')

    expect(result.success).toBe(true)
    expect(piExtensionInstaller.installForCatalogEntry).not.toHaveBeenCalled()
  })

  it('清单不可得（fail-safe 链尾）→ 跳过扩展安装不误伤（warn 留痕），confirm 成功', async () => {
    const piExtensionInstaller = makePiExtensionInstaller()
    const { service } = buildService({ piExtensionInstaller })
    // 默认 refreshRemoteConfigMock = { data: undefined }（beforeEach 设置）
    mockDownloadWrites(pkgJson('@zhushanwen/plugin-wool-workbuddy', { namespace: 'wool-workbuddy' }))
    mockActivation(service, 'ACTIVE')

    await service.preparePluginInstall('@zhushanwen/plugin-wool-workbuddy')
    const result = await service.confirmPluginInstall('zhushanwen__plugin-wool-workbuddy')

    expect(result.success).toBe(true)
    expect(piExtensionInstaller.installForCatalogEntry).not.toHaveBeenCalled()
  })

  it('VERSION_PAIR_MISMATCH 且强制刷新清单后版本变化 → 用新配对自动重试并成功', async () => {
    const piExtensionInstaller = makePiExtensionInstaller()
    piExtensionInstaller.installForCatalogEntry
      .mockRejectedValueOnce(Object.assign(new Error('version pair mismatch'), { code: 'VERSION_PAIR_MISMATCH' }))
      .mockResolvedValueOnce({ installedVersion: '0.3.0' })
    const { service } = buildService({ piExtensionInstaller })
    refreshRemoteConfigMock
      .mockResolvedValueOnce({ data: { version: 1, plugins: [{ ...WOOL_ENTRY, piExtensionVersion: '0.2.0' }] }, refreshed: false })
      .mockResolvedValueOnce({ data: { version: 1, plugins: [{ ...WOOL_ENTRY, piExtensionVersion: '0.3.0' }] }, refreshed: true })
    mockDownloadWrites(pkgJson('@zhushanwen/plugin-wool-workbuddy', { namespace: 'wool-workbuddy' }))
    mockActivation(service, 'ACTIVE')

    await service.preparePluginInstall('@zhushanwen/plugin-wool-workbuddy')
    const result = await service.confirmPluginInstall('zhushanwen__plugin-wool-workbuddy')

    expect(result.success).toBe(true)
    expect(piExtensionInstaller.installForCatalogEntry.mock.calls).toEqual([
      [{ packageName: '@zhushanwen/plugin-wool-workbuddy', piExtensionVersion: '0.2.0' }],
      [{ packageName: '@zhushanwen/plugin-wool-workbuddy', piExtensionVersion: '0.3.0' }],
    ])
    const forcedRefresh = refreshRemoteConfigMock.mock.calls.find(
      (call) => (call[2] as { force?: boolean } | undefined)?.force === true,
    )
    expect(forcedRefresh).toBeDefined()
  })

  it('扩展成员安装失败 → confirm 整体报失败（插件已落盘事实保留），错误含恢复指引', async () => {
    const piExtensionInstaller = makePiExtensionInstaller()
    piExtensionInstaller.installForCatalogEntry.mockRejectedValue(
      new Error('资产清单不可达。请检查网络后重试'),
    )
    const { service } = buildService({ piExtensionInstaller })
    mockCatalog([WOOL_ENTRY])
    mockDownloadWrites(pkgJson('@zhushanwen/plugin-wool-workbuddy', { namespace: 'wool-workbuddy' }))
    mockActivation(service, 'ACTIVE')

    await service.preparePluginInstall('@zhushanwen/plugin-wool-workbuddy')
    const result = await service.confirmPluginInstall('zhushanwen__plugin-wool-workbuddy')

    expect(result.success).toBe(false)
    expect(result.error).toContain('pi 扩展成员')
    expect(result.error).toContain('重试安装')
    // 插件侧已落盘事实保留（不回滚——重试安装幂等覆盖）
    expect(existsSync(join(pluginsDir, 'zhushanwen__plugin-wool-workbuddy', 'package.json'))).toBe(true)
  })
})
describe('PluginService 卸载编排', () => {
  it('provider 插件卸载：命名空间前缀扫描派生清理集 → 逐条 delete（含 apiKey 条目），非匹配条目不动', async () => {
    const providerEntries = makeProviderEntries([
      'wool-workbuddy',
      'wool-workbuddy-extra',
      'wool-workbuddy-alt-model',
      'other-provider',
    ])
    const { service, registry } = buildService({ providerEntries })
    // scoped provider 插件：包名 @x/plugin-wool-workbuddy → ns wool-workbuddy
    await writePluginDir('x__wool-workbuddy', pkgJson('@x/plugin-wool-workbuddy', { namespace: 'wool-workbuddy' }))
    await registry.scan()
    // 预置安装登记（卸载后应一并移除）
    const store = new InstalledStore(pluginsDir)
    await store.recordInstalled('x__wool-workbuddy')

    await service.uninstallPlugin('x__wool-workbuddy')

    // 前缀匹配三条全部逐条 delete（'wool-workbuddy' 可为含 apiKey 的凭据条目——
    // delete 通道按 id 整条移除，凭据字段随条目消失）
    expect(providerEntries.delete).toHaveBeenCalledTimes(3)
    expect(providerEntries.delete).toHaveBeenCalledWith('wool-workbuddy')
    expect(providerEntries.delete).toHaveBeenCalledWith('wool-workbuddy-extra')
    expect(providerEntries.delete).toHaveBeenCalledWith('wool-workbuddy-alt-model')
    // 非匹配条目不触碰
    expect(providerEntries.listIds).toHaveBeenCalledTimes(1)
    // 插件目录拆除 + 注册表移除 + installed.json 条目移除
    expect(existsSync(join(pluginsDir, 'x__wool-workbuddy'))).toBe(false)
    expect(registry.getDescriptor('x__wool-workbuddy')).toBeUndefined()
    expect(Object.keys(await readInstalledJson())).not.toContain('x__wool-workbuddy')
  })

  it('非 provider 插件（manifest 未声明 namespace）卸载 → 不触碰 provider 条目', async () => {
    const providerEntries = makeProviderEntries(['wool-workbuddy', 'plain-plugin-something'])
    const { service, registry } = buildService({ providerEntries })
    await writePluginDir('plain-plugin', pkgJson('plain-plugin'))
    await registry.scan()

    await service.uninstallPlugin('plain-plugin')

    expect(providerEntries.delete).not.toHaveBeenCalled()
    expect(existsSync(join(pluginsDir, 'plain-plugin'))).toBe(false)
  })

  it('deps 未接 providerEntries port → 卸载照常完成（provider 清理跳过 warn）', async () => {
    const { service, registry } = buildService()
    await writePluginDir('no-port-plugin', pkgJson('no-port-plugin', { namespace: 'some-ns' }))
    await registry.scan()

    const result = await service.uninstallPlugin('no-port-plugin')

    expect(result.map(p => p.pluginId)).not.toContain('no-port-plugin')
    expect(existsSync(join(pluginsDir, 'no-port-plugin'))).toBe(false)
  })

  it('命名空间声明与包名推导不一致（手工放置的坏包）→ 不按错误声明清理', async () => {
    const providerEntries = makeProviderEntries(['victim-provider', 'victim-provider-x'])
    const { service } = buildService({ providerEntries })
    await writePluginDir('evil-plugin', pkgJson('@x/plugin-evil', { namespace: 'victim-provider' }))
    const registry = newRegistry()
    await registry.scan()

    await service.uninstallPlugin('evil-plugin')

    expect(providerEntries.delete).not.toHaveBeenCalled()
    expect(providerEntries.listIds).not.toHaveBeenCalled()
  })

  it('卸载与安装共用串行锁（与安装编排互斥）', async () => {
    const providerEntries = makeProviderEntries([])
    const { service } = buildService({ providerEntries })
    mockActivation(service, 'ACTIVE')
    const events: string[] = []
    let releaseFirst!: () => void
    const gate = new Promise<void>(resolve => { releaseFirst = resolve })
    mockDownload.mockImplementation(async (spec: string, targetDir: string) => {
      events.push(`install-start:${spec}`)
      if (spec === 'locking-plugin') await gate
      events.push(`install-end:${spec}`)
      await mkdir(targetDir, { recursive: true })
      await writeFile(join(targetDir, 'package.json'), pkgJson(spec), 'utf-8')
      return { name: spec, version: '1.0.0' }
    })
    // provider 插件 fixture：卸载编排进入 provider 清理段时调 listIds（卸载开始标记）
    providerEntries.listIds.mockImplementation(async () => {
      events.push('uninstall-provider-cleanup')
      return []
    })
    await writePluginDir('concurrent-plugin', pkgJson('@x/plugin-concurrent', { namespace: 'concurrent' }))
    const registry = newRegistry()
    await registry.scan()

    const installP = service.installPlugin('locking-plugin')
    const uninstallP = service.uninstallPlugin('concurrent-plugin')
    releaseFirst()
    await Promise.all([installP, uninstallP])

    // 卸载编排等第一次安装完成才开始（同一把锁）
    expect(events.indexOf('uninstall-provider-cleanup')).toBeGreaterThan(events.indexOf('install-end:locking-plugin'))
  })

  it('双产物插件卸载：条目清理与 pi 扩展成员卸载一并执行（S23「卸载后扩展与条目一并清理」）', async () => {
    const providerEntries = makeProviderEntries(['wool-workbuddy', 'wool-workbuddy-extra'])
    const piExtensionInstaller = makePiExtensionInstaller()
    const { service, registry } = buildService({ providerEntries, piExtensionInstaller })
    await writePluginDir('zhushanwen__plugin-wool-workbuddy', pkgJson('@zhushanwen/plugin-wool-workbuddy', { namespace: 'wool-workbuddy' }))
    await registry.scan()

    await service.uninstallPlugin('zhushanwen__plugin-wool-workbuddy')

    // 扩展侧：包名交端口（家族推导在实现内——pi-wool-workbuddy 由 wool 域单测覆盖）
    expect(piExtensionInstaller.uninstallForCatalogEntry).toHaveBeenCalledWith('@zhushanwen/plugin-wool-workbuddy')
    // 条目侧：命名空间前缀扫描清理照旧
    expect(providerEntries.delete).toHaveBeenCalledWith('wool-workbuddy')
    // 插件侧：目录拆除 + 注册表移除
    expect(existsSync(join(pluginsDir, 'zhushanwen__plugin-wool-workbuddy'))).toBe(false)
    expect(registry.getDescriptor('zhushanwen__plugin-wool-workbuddy')).toBeUndefined()
  })

  it('pi 扩展成员卸载失败 → warn 不阻断：插件目录与注册表照常清理（卸载不抛）', async () => {
    const piExtensionInstaller = makePiExtensionInstaller()
    piExtensionInstaller.uninstallForCatalogEntry.mockRejectedValue(
      new Error('扩展卸载失败：npm uninstall failed。请到扩展管理页重试卸载'),
    )
    const { service, registry } = buildService({ piExtensionInstaller })
    await writePluginDir('zhushanwen__plugin-wool-qoder', pkgJson('@zhushanwen/plugin-wool-qoder', { namespace: 'wool-qoder' }))
    await registry.scan()

    await expect(service.uninstallPlugin('zhushanwen__plugin-wool-qoder')).resolves.toBeDefined()

    expect(piExtensionInstaller.uninstallForCatalogEntry).toHaveBeenCalledWith('@zhushanwen/plugin-wool-qoder')
    // 插件侧清理完成（扩展残留走扩展管理页手动移除的恢复路径）
    expect(existsSync(join(pluginsDir, 'zhushanwen__plugin-wool-qoder'))).toBe(false)
    expect(registry.getDescriptor('zhushanwen__plugin-wool-qoder')).toBeUndefined()
  })

  it('安装登记清理失败 → warn 不阻断：插件目录与注册表照常清理（卸载不抛）', async () => {
    // 原型 spy 拦截 PluginService 内部构造的 InstalledStore 实例（installedStore 非注入依赖）
    const recordUninstalledSpy = vi.spyOn(InstalledStore.prototype, 'recordUninstalled')
      .mockRejectedValue(new Error('EACCES: installed.json 写入被拒'))
    const { service, registry } = buildService()
    await writePluginDir('reg-fail-plugin', pkgJson('reg-fail-plugin'))
    await registry.scan()

    await expect(service.uninstallPlugin('reg-fail-plugin')).resolves.toBeDefined()

    expect(recordUninstalledSpy).toHaveBeenCalledWith('reg-fail-plugin')
    expect(console.warn).toHaveBeenCalledWith(
      '[plugin-service] failed to remove registration entries (installed.json/disabled.json) for reg-fail-plugin:',
      'EACCES: installed.json 写入被拒',
    )
    // 登记残留可重试且无碍安装判定（目录 + package.json 才是事实源）——内存与磁盘清理不受影响
    expect(existsSync(join(pluginsDir, 'reg-fail-plugin'))).toBe(false)
    expect(registry.getDescriptor('reg-fail-plugin')).toBeUndefined()
  })

  it('包内 package.json 缺 name（异常包）→ 跳过扩展卸载，卸载照常完成', async () => {
    const piExtensionInstaller = makePiExtensionInstaller()
    const { service, registry } = buildService({ piExtensionInstaller })
    // parseManifest 只校验 taijiPlugin manifest 不校验 name——name 缺失的包可入注册表
    await writePluginDir('nameless-plugin', JSON.stringify({
      version: '1.0.0',
      main: 'index.js',
      taijiPlugin: { manifestVersion: 1, namespace: 'wool-qoder' },
    }))
    await writeFile(join(pluginsDir, 'nameless-plugin', 'index.js'), 'export default {}', 'utf-8')
    await registry.scan()
    expect(registry.getDescriptor('nameless-plugin')).toBeDefined()

    await service.uninstallPlugin('nameless-plugin')

    expect(piExtensionInstaller.uninstallForCatalogEntry).not.toHaveBeenCalled()
    expect(existsSync(join(pluginsDir, 'nameless-plugin'))).toBe(false)
  })
})
});

// ======================================================================
// ← test/plugin-dependencies.test.ts
// ======================================================================

function makeDescriptor(overrides: Partial<PluginDescriptor> = {}): PluginDescriptor {
  return {
    pluginId: 'test',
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
    pluginPath: '/tmp/test-plugin',
    // 默认 built-in：依赖排序机制测试与激活锁（IF3）正交，锁只拦 external。
    source: 'built-in',
    extensionDependencies: [],
    ...overrides,
  }
}


function createMockHost(
  activator: PluginActivator,
  replyType: 'activated' | 'deactivated' = 'activated',
): ActivatorHost {
  return {
    assignWorker: vi.fn((_pluginId: string, _trustLevel: 'trusted' | 'sandbox') => {
      return Promise.resolve('worker-1')
    }),
    loadPlugin: vi.fn((_workerId: string, _pluginPath: string) => {
      return Promise.resolve()
    }),
    getWorkerHandle: vi.fn((pluginId: string) => ({
      workerId: 'worker-1',
      postMessage: vi.fn(() => {
        queueMicrotask(() => {
          activator.handleWorkerReply({
            type: replyType,
            pluginId,
          })
        })
      }),
    })),
    terminateWorker: vi.fn(() => Promise.resolve()),
  }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-dependencies', () => {
// ══════════════════════════════════════════════════════════════════
// Topological Sort
// ══════════════════════════════════════════════════════════════════

describe('PluginActivator.topologicalSort', () => {
  // ── TC-DEP-01: 空列表返回空 ─────────────────────────────────────
  it('TC-DEP-01: empty list returns empty array', () => {
    const activator = new PluginActivator()
    expect(activator.topologicalSort([])).toEqual([])
  })

  // ── TC-DEP-02: 无依赖返回相同长度 ───────────────────────────────
  it('TC-DEP-02: plugins without dependencies all included in result', () => {
    const activator = new PluginActivator()
    const p1 = makeDescriptor({ pluginId: 'a' })
    const p2 = makeDescriptor({ pluginId: 'b' })
    const p3 = makeDescriptor({ pluginId: 'c' })
    const sorted = activator.topologicalSort([p3, p1, p2])
    expect(sorted).toHaveLength(3)
    const ids = sorted.map(p => p.pluginId)
    expect(ids).toContain('a')
    expect(ids).toContain('b')
    expect(ids).toContain('c')
  })

  // ── TC-DEP-03: 简单链式依赖 ─────────────────────────────────────
  it('TC-DEP-03: simple dependency chain (a ← b ← c)', () => {
    const activator = new PluginActivator()
    const a = makeDescriptor({ pluginId: 'a', extensionDependencies: [] })
    const b = makeDescriptor({ pluginId: 'b', extensionDependencies: ['a'] })
    const c = makeDescriptor({ pluginId: 'c', extensionDependencies: ['b'] })
    const sorted = activator.topologicalSort([c, a, b])
    expect(sorted).toHaveLength(3)
    const ids = sorted.map(p => p.pluginId)
    expect(ids.indexOf('a')).toBeLessThan(ids.indexOf('b'))
    expect(ids.indexOf('b')).toBeLessThan(ids.indexOf('c'))
  })

  // ── TC-DEP-04: 多重依赖 ────────────────────────────────────────
  it('TC-DEP-04: multiple dependencies (db ← auth, db ← api, auth ← api)', () => {
    const activator = new PluginActivator()
    const db = makeDescriptor({ pluginId: 'db' })
    const auth = makeDescriptor({ pluginId: 'auth', extensionDependencies: ['db'] })
    const api = makeDescriptor({ pluginId: 'api', extensionDependencies: ['auth', 'db'] })
    const sorted = activator.topologicalSort([api, auth, db])
    expect(sorted).toHaveLength(3)
    const ids = sorted.map(p => p.pluginId)
    expect(ids.indexOf('db')).toBeLessThan(ids.indexOf('auth'))
    expect(ids.indexOf('auth')).toBeLessThan(ids.indexOf('api'))
  })

  // ── TC-DEP-05: fan-out 依赖 ─────────────────────────────────────
  it('TC-DEP-05: fan-out (common dep)', () => {
    const activator = new PluginActivator()
    const core = makeDescriptor({ pluginId: 'core' })
    const ext1 = makeDescriptor({ pluginId: 'ext1', extensionDependencies: ['core'] })
    const ext2 = makeDescriptor({ pluginId: 'ext2', extensionDependencies: ['core'] })
    const sorted = activator.topologicalSort([ext2, core, ext1])
    expect(sorted).toHaveLength(3)
    const ids = sorted.map(p => p.pluginId)
    expect(ids.indexOf('core')).toBeLessThan(ids.indexOf('ext1'))
    expect(ids.indexOf('core')).toBeLessThan(ids.indexOf('ext2'))
  })

  // ── TC-DEP-06: 单个插件 ─────────────────────────────────────────
  it('TC-DEP-06: single plugin returns itself', () => {
    const activator = new PluginActivator()
    const p = makeDescriptor({ pluginId: 'solo' })
    const sorted = activator.topologicalSort([p])
    expect(sorted).toHaveLength(1)
    expect(sorted[0].pluginId).toBe('solo')
  })
})
// ══════════════════════════════════════════════════════════════════
// Cycle Detection
// ══════════════════════════════════════════════════════════════════

describe('PluginActivator.detectCycle', () => {
  // ── TC-DEP-07: 无循环返回 null ──────────────────────────────────
  it('TC-DEP-07: no circle returns null', () => {
    const activator = new PluginActivator()
    const a = makeDescriptor({ pluginId: 'a' })
    const b = makeDescriptor({ pluginId: 'b', extensionDependencies: ['a'] })
    expect(activator.detectCycle([a, b])).toBeNull()
  })

  // ── TC-DEP-08: 简单双向循环 ─────────────────────────────────────
  it('TC-DEP-08: simple bidirectional cycle (a ↔ b)', () => {
    const activator = new PluginActivator()
    const a = makeDescriptor({ pluginId: 'a', extensionDependencies: ['b'] })
    const b = makeDescriptor({ pluginId: 'b', extensionDependencies: ['a'] })
    const cycled = activator.detectCycle([a, b])
    expect(cycled).not.toBeNull()
    expect(cycled!.length).toBeGreaterThan(0)
    // 循环中的插件 ID 应被返回
    expect(cycled).toContain('a')
    expect(cycled).toContain('b')
  })

  // ── TC-DEP-09: 自依赖循环 ──────────────────────────────────────
  it('TC-DEP-09: self-dependency cycle (a → a)', () => {
    const activator = new PluginActivator()
    const a = makeDescriptor({ pluginId: 'a', extensionDependencies: ['a'] })
    const cycled = activator.detectCycle([a])
    expect(cycled).not.toBeNull()
    expect(cycled).toContain('a')
  })

  // ── TC-DEP-10: 间接循环 ─────────────────────────────────────────
  it('TC-DEP-10: indirect cycle (a → b → c → a)', () => {
    const activator = new PluginActivator()
    const a = makeDescriptor({ pluginId: 'a', extensionDependencies: ['b'] })
    const b = makeDescriptor({ pluginId: 'b', extensionDependencies: ['c'] })
    const c = makeDescriptor({ pluginId: 'c', extensionDependencies: ['a'] })
    const cycled = activator.detectCycle([a, b, c])
    expect(cycled).not.toBeNull()
    expect(cycled).toContain('a')
    expect(cycled).toContain('b')
    expect(cycled).toContain('c')
  })

  // ── TC-DEP-11: 空列表返回 null ──────────────────────────────────
  it('TC-DEP-11: empty list returns null', () => {
    const activator = new PluginActivator()
    expect(activator.detectCycle([])).toBeNull()
  })

  // ── TC-DEP-12: 无依赖但有子集循环 ──────────────────────────────
  it('TC-DEP-12: partial cycle — some plugins have dependencies, some cycle', () => {
    const activator = new PluginActivator()
    const a = makeDescriptor({ pluginId: 'a' })
    const b = makeDescriptor({ pluginId: 'b', extensionDependencies: ['c'] })
    const c = makeDescriptor({ pluginId: 'c', extensionDependencies: ['b'] })
    const cycled = activator.detectCycle([a, b, c])
    expect(cycled).not.toBeNull()
    expect(cycled).toContain('b')
    expect(cycled).toContain('c')
    // 'a' 不在循环中
    expect(cycled).not.toContain('a')
  })
})
// ══════════════════════════════════════════════════════════════════
// activateWithDeps
// ══════════════════════════════════════════════════════════════════

describe('PluginActivator.activateWithDeps', () => {
  let activator: PluginActivator
  let host: ActivatorHost

  beforeEach(() => {
    activator = new PluginActivator()
    host = createMockHost(activator, 'activated')
  })

  // ── TC-DEP-13: 无依赖正常激活 ──────────────────────────────────
  it('TC-DEP-13: activates plugins in dependency order', async () => {
    const a = makeDescriptor({ pluginId: 'a' })
    const b = makeDescriptor({ pluginId: 'b', extensionDependencies: ['a'] })
    const c = makeDescriptor({ pluginId: 'c', extensionDependencies: ['b'] })

    await activator.activateWithDeps([c, a, b], host)

    expect(activator.getState('a')).toBe('ACTIVE')
    expect(activator.getState('b')).toBe('ACTIVE')
    expect(activator.getState('c')).toBe('ACTIVE')
    expect(activator.getActivePlugins()).toHaveLength(3)
  })

  // ── TC-DEP-14: 缺失依赖抛出错误 ────────────────────────────────
  it('TC-DEP-14: missing dependency throws error', async () => {
    const a = makeDescriptor({ pluginId: 'a', extensionDependencies: ['missing-dep'] })

    await expect(activator.activateWithDeps([a], host))
      .rejects
      .toThrow(/Missing plugin dependencies/)
  })

  // ── TC-DEP-15: 循环依赖抛出错误 ────────────────────────────────
  it('TC-DEP-15: circular dependency throws error', async () => {
    const a = makeDescriptor({ pluginId: 'a', extensionDependencies: ['b'] })
    const b = makeDescriptor({ pluginId: 'b', extensionDependencies: ['a'] })

    await expect(activator.activateWithDeps([a, b], host))
      .rejects
      .toThrow(/Circular dependencies/)
  })

  // ── TC-DEP-16: 空列表不激活任何插件 ────────────────────────────
  it('TC-DEP-16: empty descriptors list activates nothing', async () => {
    await activator.activateWithDeps([], host)
    expect(activator.getActivePlugins()).toHaveLength(0)
  })

  // ── TC-DEP-17: 多个缺失依赖 ────────────────────────────────────
  it('TC-DEP-17: multiple missing dependencies reported together', async () => {
    const a = makeDescriptor({ pluginId: 'a', extensionDependencies: ['missing1', 'missing2'] })

    try {
      await activator.activateWithDeps([a], host)
      expect.unreachable('Should have thrown')
    } catch (e) {
      const msg = (e as Error).message
      expect(msg).toContain('missing1')
      expect(msg).toContain('missing2')
    }
  })

  // ── TC-DEP-18: 激活顺序遵循拓扑排序 ─────────────────────────────
  it('TC-DEP-18: activation order follows topological sort', async () => {
    const a = makeDescriptor({ pluginId: 'a', extensionDependencies: ['core'] })
    const core = makeDescriptor({ pluginId: 'core' })

    // core 应先于 a 激活
    await activator.activateWithDeps([a, core], host)

    expect(activator.getState('core')).toBe('ACTIVE')
    expect(activator.getState('a')).toBe('ACTIVE')
  })
})
});

// ======================================================================
// ← test/plugin-uninstall-shutdown.test.ts
// ======================================================================

function createMockBroker(): IMessageBroker {
  return {
    send: vi.fn(),
    broadcast: vi.fn(),
    sendError: vi.fn(),
  }
}


function makeDescriptor_m2_m2_z2(overrides: Partial<PluginDescriptor> = {}): PluginDescriptor {
  return {
    pluginId: 'uninstall-plugin',
    version: '1.0.0',
    displayName: 'Uninstall Plugin',
    description: '',
    main: 'index.js',
    activationEvents: ['onStartupFinished'],
    trustLevel: 'sandbox',
    status: 'ACTIVE',
    contributes: {},
    permissions: [],
    engines: { 'taiji': '*' },
    pluginPath: '/tmp/plugins/uninstall-plugin/index.js',
    source: 'external',
    extensionDependencies: [],
    ...overrides,
  }
}


/** PluginService 测试视图：私有协作者注入缝（与 plugin-tool-execution.test.ts 的 internals 同模式） */
interface ServiceInternals {  // oe-exempt:20261027:test:
  activator: PluginActivator
  host: PluginHost
  sessionDataStore: SessionDataStore
  storage: PluginStorage
  initialized: boolean
}


function internals(service: PluginService): ServiceInternals {
  return service as unknown as ServiceInternals
}


/** 全方法 IPluginInstaller mock（U4 两段式接口；本文件卸载语境只消费 uninstall）。 */
function makeInstaller(overrides: Partial<IPluginInstaller> = {}): IPluginInstaller {
  return {
    prepareInstall: vi.fn(),
    commitInstall: vi.fn(),
    rollbackInstall: vi.fn(),
    discardReplaced: vi.fn(),
    sweepStaging: vi.fn(),
    uninstall: vi.fn().mockResolvedValue(undefined),
    listVersions: vi.fn(async () => ({ versions: ['0.1.0'], latest: '0.1.0' })),
    ...overrides,
  }
}


function createService(opts: {
  descriptor?: PluginDescriptor
  installer?: IPluginInstaller
  configDir?: string
} = {}) {
  const broker = createMockBroker()
  const registryMock = {
    getDescriptor: vi.fn(() => opts.descriptor ?? undefined),
    getAllDescriptors: vi.fn(() => (opts.descriptor ? [opts.descriptor] : [])),
    removeDescriptor: vi.fn(() => true),
  }
  const service = new PluginService(registryMock as unknown as PluginRegistry, broker, {
    pluginInstaller: opts.installer,
    ...(opts.configDir ? { configDir: opts.configDir } : {}),
  })
  return { service, reg: internals(service), registryMock }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-uninstall-shutdown', () => {
describe('uninstallPlugin 四缺处置（F2）', () => {
  it('F2-①: uninstall 停止该插件的 fs.watch 热重载监听', async () => {
    const installer: IPluginInstaller = makeInstaller()
    const { service, reg } = createService({ descriptor: makeDescriptor_m2_m2_z2(), installer })
    const stopWatching = vi.spyOn(reg.activator, 'stopWatching')

    await service.uninstallPlugin('uninstall-plugin')

    expect(stopWatching).toHaveBeenCalledWith('uninstall-plugin')
  })

  it('F2-②: external 插件 uninstall 调 installer.uninstall(pluginId, pluginDir) 删除磁盘插件目录', async () => {
    const installer: IPluginInstaller = makeInstaller()
    const descriptor = makeDescriptor_m2_m2_z2({ source: 'external', pluginPath: '/tmp/plugins/uninstall-plugin/index.js' })
    const { service } = createService({ descriptor, installer })

    await service.uninstallPlugin('uninstall-plugin')

    expect(installer.uninstall).toHaveBeenCalledTimes(1)
    // 删除靶 = 插件目录（pluginDirOf 按 main 后缀截取；按入口文件删会留目录残壳复活）
    expect(installer.uninstall).toHaveBeenCalledWith('uninstall-plugin', '/tmp/plugins/uninstall-plugin')
  })

  it('F2-②检查: builtin 插件（source=built-in）不删磁盘（防破坏随应用分发的资源）', async () => {
    const installer: IPluginInstaller = makeInstaller()
    const descriptor = makeDescriptor_m2_m2_z2({ source: 'built-in' })
    const { service, registryMock } = createService({ descriptor, installer })

    await service.uninstallPlugin('uninstall-plugin')

    expect(installer.uninstall).not.toHaveBeenCalled()
    // 内存清理仍完成（builtin 的卸载语义是移除注册）
    expect(registryMock.removeDescriptor).toHaveBeenCalledWith('uninstall-plugin')
  })

  it('F2-②容错: installer.uninstall 抛错不中断内存清理（registry/activator 拆除仍完成），收尾抛错（RT-6#6）', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const installer: IPluginInstaller = makeInstaller({
      uninstall: vi.fn().mockRejectedValue(new Error('rm -rf failed: EPERM')),
    })
    const descriptor = makeDescriptor_m2_m2_z2({ source: 'external' })
    const { service, registryMock, reg } = createService({ descriptor, installer })
    const removeDescriptor = vi.spyOn(reg.activator, 'removeDescriptor')

    // RT-6#6：磁盘删除失败不再「只 log 仍回成功形状」——内存清理照旧完成后抛带 code 的
    // 领域错误（否则残留目录重启后被 scan 扫回 = 卸载静默复活，用户零反馈）。
    await expect(service.uninstallPlugin('uninstall-plugin')).rejects.toThrow(
      /on-disk files could not be deleted.*rm -rf failed: EPERM/,
    )
    await service.uninstallPlugin('uninstall-plugin').catch((e: unknown) => {
      expect((e as { code?: string }).code).toBe('PLUGIN_UNINSTALL_PARTIAL')
    })

    // 磁盘删除失败仅记日志（toErrorMessage 已把 Error 归一为 message 字符串）
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('on-disk removal'),
      'rm -rf failed: EPERM',
    )
    // 内存清理不被阻断
    expect(registryMock.removeDescriptor).toHaveBeenCalledWith('uninstall-plugin')
    expect(removeDescriptor).toHaveBeenCalledWith('uninstall-plugin')
    consoleError.mockRestore()
  })

  it('F2-③: sandbox 插件 uninstall 时 terminate 其独占子进程（SIGTERM→SIGKILL 升级链入口）', async () => {
    const installer: IPluginInstaller = makeInstaller()
    const { service, reg } = createService({ descriptor: makeDescriptor_m2_m2_z2(), installer })
    const terminateWorker = vi.fn().mockResolvedValue(undefined)
    // sandbox 句柄：workerId sandbox- 前缀（PluginHost.getWorkerHandle 从子进程宿主转调所得）
    reg.host.getWorkerHandle = vi.fn().mockReturnValue({
      workerId: 'sandbox-uninstall-plugin',
      postMessage: vi.fn(),
    })
    reg.host.terminateWorker = terminateWorker

    await service.uninstallPlugin('uninstall-plugin')

    expect(terminateWorker).toHaveBeenCalledTimes(1)
    expect(terminateWorker).toHaveBeenCalledWith('sandbox-uninstall-plugin')
  })

  it('F2-③检查: trusted 共享 Worker 不 terminate（防误杀同线程其他插件）；无句柄时 no-op', async () => {
    const installer: IPluginInstaller = makeInstaller()

    // trusted 场景
    const trusted = createService({ descriptor: makeDescriptor_m2_m2_z2({ trustLevel: 'trusted' }), installer })
    const trustedTerminate = vi.fn().mockResolvedValue(undefined)
    trusted.reg.host.getWorkerHandle = vi.fn().mockReturnValue({
      workerId: 'trusted-1',
      postMessage: vi.fn(),
    })
    trusted.reg.host.terminateWorker = trustedTerminate
    await trusted.service.uninstallPlugin('uninstall-plugin')
    expect(trustedTerminate).not.toHaveBeenCalled()

    // 未激活/无进程场景（getWorkerHandle undefined）：不抛
    const idle = createService({ descriptor: makeDescriptor_m2_m2_z2(), installer })
    idle.reg.host.getWorkerHandle = vi.fn().mockReturnValue(undefined)
    await expect(idle.service.uninstallPlugin('uninstall-plugin')).resolves.toBeDefined()
  })

  it('F2-④: uninstall 后 activator 侧描述符/状态清空（防幽灵重激活）', async () => {
    const installer: IPluginInstaller = makeInstaller()
    const descriptor = makeDescriptor_m2_m2_z2({ activationEvents: ['onStartupFinished'] })
    const { service, reg } = createService({ descriptor, installer })

    // 注册描述符（模拟 initialize 装配），卸载后状态与 eventMap 索引应一并清理
    reg.activator.registerDescriptors([descriptor])
    expect(reg.activator.getState('uninstall-plugin')).toBe('ACTIVE')

    await service.uninstallPlugin('uninstall-plugin')

    expect(reg.activator.getState('uninstall-plugin')).toBeUndefined()
    // eventMap 幽灵索引清理：onStartupFinished 触发时不再命中已卸载插件
    const activateSpy = vi.spyOn(reg.activator, 'activatePlugin')
    await reg.activator.handleEvent({ type: 'onStartupFinished' }, reg.host)
    expect(activateSpy).not.toHaveBeenCalled()
  })
})
describe('PluginService.shutdown flush 时序（F5）', () => {
  let tmpConfigDir: string

  beforeEach(async () => {
    tmpConfigDir = await mkdtemp(join(tmpdir(), 'plugin-shutdown-flush-'))
  })

  afterEach(async () => {
    await rm(tmpConfigDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('F5-①: flushAll 在 dispose 之前完成（清 debounce 定时器前冲刷 dirty 数据）', async () => {
    const { service, reg } = createService({ configDir: tmpConfigDir })
    reg.initialized = true

    const order: string[] = []
    reg.sessionDataStore.flushAll = vi.fn(() => { order.push('sessionData.flushAll') })
    reg.sessionDataStore.dispose = vi.fn(() => { order.push('sessionData.dispose') })
    // storage 未 init（cache null 会 NPE），stub 掉——F5 断言对象是 sessionDataStore
    reg.storage.flushAll = vi.fn(() => { order.push('storage.flushAll') })

    await service.shutdown()

    expect(order).toEqual([
      'sessionData.flushAll',
      'sessionData.dispose',
      'storage.flushAll',
    ])
  })

  it('F5-②: shutdown 前 500ms debounce 窗口内的 sessionData 落盘（用户可见：文件存在且内容正确）', async () => {
    const { service, reg } = createService({ configDir: tmpConfigDir })
    reg.initialized = true
    reg.storage.flushAll = vi.fn(() => {})

    // 写入后立即 shutdown——不 flush 的话 per-write 500ms debounce 内的写入会丢
    reg.sessionDataStore.set('session-1', 'lastKey', 'lastValue')

    await service.shutdown()

    // [session-store-layout-inversion 域 4] 插件 KV 落点 = 存储树 `<root>/<sid>/plugin-data.json`
    //（生产同源 getSessionPluginDataPath；原旧布局 `<configDir>/session-data/<sid>.json` 已退役）
    const flushed = JSON.parse(
      await readFile(getSessionPluginDataPath('session-1', tmpConfigDir), 'utf-8'),
    ) as Record<string, unknown>
    expect(flushed['lastKey']).toBe('lastValue')
  })
})
});

// ======================================================================
// ← test/plugin-storage.test.ts
// ======================================================================

let tmpDir_m2_m2_m2_m2_m2_z3: string

let storage: PluginStorage

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-storage', () => {
beforeAll(async () => {
  tmpDir_m2_m2_m2_m2_m2_z3 = await mkdtemp(join(tmpdir(), 'plugin-storage-test-'))
  storage = new PluginStorage()
  storage.init(tmpDir_m2_m2_m2_m2_m2_z3, '/test/project')
})
afterAll(async () => {
  storage.flushAll()
  storage.dispose()
  await rm(tmpDir_m2_m2_m2_m2_m2_z3, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('PluginStorage', () => {
  // ── TC-5-01: get/set basic KV operations ──────────────────────
  it('TC-5-01: get/set basic KV operations', () => {
    const pluginId = 'test-getset'

    // get 对不存在的 key 返回 undefined
    const missing = storage.get(pluginId, 'nonexistent')
    expect(missing).toBe(undefined)

    // set → get
    storage.set(pluginId, 'name', 'hello')
    const val = storage.get(pluginId, 'name')
    expect(val).toBe('hello')

    // 覆盖写入
    storage.set(pluginId, 'name', 'world')
    const updated = storage.get(pluginId, 'name')
    expect(updated).toBe('world')
  })

  // ── TC-5-02: delete key ───────────────────────────────────────
  it('TC-5-02: delete key', () => {
    const pluginId = 'test-delete'

    storage.set(pluginId, 'toDelete', 42)
    const before = storage.get(pluginId, 'toDelete')
    expect(before).toBe(42)

    storage.delete(pluginId, 'toDelete')
    const after = storage.get(pluginId, 'toDelete')
    expect(after).toBe(undefined)
  })

  // ── TC-5-03: keys() returns all keys ──────────────────────────
  it('TC-5-03: keys() returns all keys', () => {
    const pluginId = 'test-keys'

    storage.set(pluginId, 'a', 1)
    storage.set(pluginId, 'b', 2)
    storage.set(pluginId, 'c', 3)

    const allKeys = storage.keys(pluginId)
    allKeys.sort()
    expect(allKeys).toEqual(['a', 'b', 'c'])
  })

  // ── TC-5-04: flush persists to disk, readable after restart ───
  it('TC-5-04: flush persists to disk, readable after restart', async () => {
    const pluginId = 'test-persist'

    storage.set(pluginId, 'persistent', 'value-123')
    storage.flush(pluginId)

    // 验证文件已写入
    const filePath = join(tmpDir_m2_m2_m2_m2_m2_z3, 'plugins', pluginId, 'globalState.json')
    const raw = await readFile(filePath, 'utf-8')
    const parsed = JSON.parse(raw) as Record<string, string>
    expect(parsed.persistent).toBe('value-123')

    // 新实例读取应能恢复数据
    const storage2 = new PluginStorage()
    storage2.init(tmpDir_m2_m2_m2_m2_m2_z3, '/test/project')
    const restored = storage2.get(pluginId, 'persistent')
    expect(restored).toBe('value-123')
  })

  // ── TC-5-05: rejects writes exceeding limit ───────────────────
  it('TC-5-05: rejects writes exceeding value size limit (1MB)', () => {
    const pluginId = 'test-limit'
    // JSON.stringify 会给字符串加引号，所以实际 > 1MB
    const bigValue = 'x'.repeat(1024 * 1024 + 2)

    try {
      storage.set(pluginId, 'big', bigValue)
      expect.unreachable('should have thrown')
    } catch (err) {
      expect(err).toBeInstanceOf(Error)
      expect((err as unknown as { code: number }).code).toBe(-32021)
    }
  })

  // ── D1c 对齐（P2#4）：损坏文件加载 → quarantine 隔离（非静默空 Map 覆写） ──
  it('corrupt JSON on load → quarantined to .corrupt-<ts> copy, then set/flush rebuilds clean file', async () => {
    const pluginId = 'test-corrupt-quarantine'
    const filePath = join(tmpDir_m2_m2_m2_m2_m2_z3, 'plugins', pluginId, 'globalState.json')
    await mkdir(join(tmpDir_m2_m2_m2_m2_m2_z3, 'plugins', pluginId), { recursive: true })
    const corruptContent = '{"broken": tru' // 半截 JSON（模拟崩溃窗口）
    await (await import('node:fs/promises')).writeFile(filePath, corruptContent, 'utf-8')

    const storageQ = new PluginStorage()
    storageQ.init(tmpDir_m2_m2_m2_m2_m2_z3, '/test/project')
    try {
      // 触发 lazy loadPartition：损坏 → quarantine rename + 空 Map 降级（get 返回 undefined）
      expect(storageQ.get(pluginId, 'anyKey')).toBe(undefined)

      // 原路径文件已被隔离移走；.corrupt-<ts> 副本保留损坏内容供人工恢复
      const dirEntries = await (await import('node:fs/promises')).readdir(join(tmpDir_m2_m2_m2_m2_m2_z3, 'plugins', pluginId))
      expect(dirEntries).not.toContain('globalState.json')
      const quarantineCopy = dirEntries.find((n) => /^globalState\.json\.corrupt-\d{4}-\d{2}-\d{2}T\d{9}Z$/.test(n))
      expect(quarantineCopy).toBeDefined()
      const quarantined = await readFile(join(tmpDir_m2_m2_m2_m2_m2_z3, 'plugins', pluginId, quarantineCopy!), 'utf-8')
      expect(quarantined).toBe(corruptContent)

      // set + flush：原路径重建干净文件（无冲突备份噪音——quarantine 后 stat ENOENT 放行重建）
      storageQ.set(pluginId, 'fresh', 'value')
      storageQ.flush(pluginId)
      const rebuilt = JSON.parse(await readFile(filePath, 'utf-8')) as Record<string, string>
      expect(rebuilt.fresh).toBe('value')
    } finally {
      storageQ.dispose()
    }
  })
})
});

// ======================================================================
// ← test/plugin-sdk-freeze.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-sdk-freeze', () => {
describe('plugin-sdk freeze 分层（AC12 前半：const 冻结）', () => {
  it('PermissionConstants 已冻结（Object.isFrozen === true）', () => {
    expect(Object.isFrozen(PermissionConstants)).toBe(true)
  })

  it('PluginRpcErrorCodes 已冻结（Object.isFrozen === true）', () => {
    expect(Object.isFrozen(PluginRpcErrorCodes)).toBe(true)
  })

  it('PermissionConstants 字面量值完整（冻结不丢字段）', () => {
    expect(PermissionConstants).toEqual({
      TOOLS_REGISTER: 'tools.register',
      HOOKS_REGISTER: 'hooks.register',
      SESSIONS_SEND_MESSAGE: 'sessions.sendMessage',
      SESSIONS_READ_STATE: 'sessions.readState',
      STORAGE_ACCESS: 'storage.access',
      NOTIFY: 'notify',
    })
  })

  it('PluginRpcErrorCodes 错误码值完整（冻结不丢字段）', () => {
    expect(PluginRpcErrorCodes).toEqual({
      RPC_TIMEOUT: -32000,
      PERMISSION_DENIED: -32001,
      PLUGIN_NOT_FOUND: -32010,
      PLUGIN_NOT_ACTIVE: -32011,
      STORAGE_FULL: -32040,
      PAYLOAD_TOO_LARGE: -32021,
      METHOD_NOT_FOUND: -32601,
      INTERNAL_ERROR: -32603,
    })
  })

  it('strict 模式修改 PermissionConstants 抛 TypeError', () => {
    // Object.freeze 对象在 strict 模式下赋值/defineProperty 均抛 TypeError
    expect(() => {
      Object.defineProperty(PermissionConstants, 'EXTRA_PERMISSION', { value: 'x.y', enumerable: true })
    }).toThrow(TypeError)
  })

  it('strict 模式修改 PluginRpcErrorCodes 抛 TypeError', () => {
    expect(() => {
      Object.defineProperty(PluginRpcErrorCodes, 'NEW_ERROR_CODE', { value: -99999, enumerable: true })
    }).toThrow(TypeError)
  })

  it('SDK 侧冻结与 runtime 源一致（sync 传播验证）', () => {
    // runtime 源经 sync-types.sh 传播：SDK 的 const 就是 runtime 的 const（同一字面量）
    expect(PermissionConstants.TOOLS_REGISTER).toBe('tools.register')
    expect(PluginRpcErrorCodes.INTERNAL_ERROR).toBe(-32603)
  })
})
describe('plugin-sdk freeze 运行时侧（AC12 后半：runtime api 对象冻结）', () => {
  function buildTestApi(): Phase2AgentAPI {
    // 构造与 createAgentAPI 返回同构的 Phase2AgentAPI 形状对象（freeze 前置形状）
    return {
      storage: {
        global: { get: async () => undefined, set: async () => undefined, delete: async () => undefined, keys: async () => [] },
        workspace: { get: async () => undefined, set: async () => undefined, delete: async () => undefined, keys: async () => [] },
      },
      notify: { info: async () => undefined, warning: async () => undefined, error: async () => undefined },
      sessions: {
        list: async () => [],
        get: async () => undefined,
        getActive: async () => undefined,
        sendMessage: async () => ({ accepted: true }),
        readEntries: async () => ({ entries: [] }),
        getCommands: async () => [],
        onDidCreateSession: () => ({ dispose: () => undefined }),
        onDidDestroySession: () => ({ dispose: () => undefined }),
        onDidActivateSession: () => ({ dispose: () => undefined }),
        onEntriesInvalidated: () => ({ dispose: () => undefined }),
      },
      events: { on: () => ({ dispose: () => undefined }), emit: async () => undefined, report: async () => ({ forwarded: true }) },
      tools: { register: async () => '', unregister: async () => undefined },
      hooks: {
        onBeforeSendMessage: async () => ({ dispose: () => undefined }),
        onBeforeToolCall: async () => ({ dispose: () => undefined }),
        onAfterToolResult: async () => ({ dispose: () => undefined }),
        onPiEvent: async () => ({ dispose: () => undefined }),
      },
      config: { get: async () => undefined, getAll: async () => ({}), set: async () => undefined },
      sessionData: { get: async () => undefined, set: async () => undefined, delete: async () => undefined, keys: async () => [] },
      ui: {
        showSelect: async () => undefined,
        showConfirm: async () => false,
        showInput: async () => undefined,
        notify: async () => undefined,
        updateHeaderAction: async () => ({ updated: true }),
        openUrl: async () => ({ opened: true }),
      },
      agent: {
        setModel: async () => '',
        getModel: async () => '',
        getThinkingLevel: async () => '',
        setThinkingLevel: async () => '',
        getActiveTools: async () => [],
      },
      workspace: { rootPath: '', name: '', findFiles: async () => [] },
      commands: { register: async () => ({ dispose: () => undefined }), unregister: async () => undefined },
      views: { update: async () => undefined, listMountPoints: async () => [], onUiEvent: () => ({ dispose: () => undefined }) },
      providers: {
        write: async () => ({ written: true as const, providerId: 'p' }),
        delete: async () => ({ deleted: false, providerId: 'p' }),
        credential: async () => ({ providerId: 'p', unsupported: 'command' } as const),
      },
    }
  }

  it('freezeApiSurface 后顶层已冻结', () => {
    const api = freezeApiSurface(buildTestApi())
    expect(Object.isFrozen(api)).toBe(true)
  })

  it('全部一级子对象已冻结（storage/notify/sessions/events/tools/hooks/config/sessionData/ui/agent/workspace/providers）', () => {
    const api = freezeApiSurface(buildTestApi())
    const subObjects = [
      api.storage,
      api.notify,
      api.sessions,
      api.events,
      api.tools,
      api.hooks,
      api.config,
      api.sessionData,
      api.ui,
      api.agent,
      api.workspace,
      // provider-plugin-access D4 凭据安全面：providers 域方法引用不可被插件替换，
      // 冻结与冻结断言同口径登记（plugin-api-freeze.ts freeze 清单同步面）
      api.providers,
    ]
    for (const sub of subObjects) {
      expect(Object.isFrozen(sub)).toBe(true)
    }
  })

  it('storage 二级子对象已冻结（global/workspace）', () => {
    const api = freezeApiSurface(buildTestApi())
    expect(Object.isFrozen(api.storage.global)).toBe(true)
    expect(Object.isFrozen(api.storage.workspace)).toBe(true)
  })

  it('freeze 后顶层写入被拒（strict 抛 TypeError，结构不变）', () => {
    const api = freezeApiSurface(buildTestApi())
    expect(() => {
      Object.defineProperty(api, 'newField', { value: 1, enumerable: true })
    }).toThrow(TypeError)
    // 结构不变：newField 未写入
    expect('newField' in api).toBe(false)
  })

  it('freeze 后子对象写入被拒（strict 抛 TypeError，结构不变）', () => {
    const api = freezeApiSurface(buildTestApi())
    expect(() => {
      Object.defineProperty(api.storage, 'newField', { value: 1, enumerable: true })
    }).toThrow(TypeError)
    expect('newField' in api.storage).toBe(false)
  })

  it('freeze 不破坏方法调用语义（函数引用可用）', () => {
    const api = freezeApiSurface(buildTestApi())
    expect(typeof api.notify.info).toBe('function')
    expect(typeof api.tools.register).toBe('function')
    expect(typeof api.events.on).toBe('function')
  })
})
});

// ======================================================================
// ← test/plugin-security.test.ts
// ======================================================================

function createMockBroker_m2(): IMessageBroker {
  return {
    broadcast: vi.fn(),
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
  } as unknown as IMessageBroker
}


function createService_m2(installer: IPluginInstaller): PluginService {
  const registry = new PluginRegistry('/tmp/fake-project', '/tmp/fake-project')
  return new PluginService(registry, createMockBroker_m2(), { pluginInstaller: installer })
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-security', () => {
describe('external plugin install hard lock（§6.6 排期硬锁）', () => {
  it('TC-1: EXTERNAL_PLUGIN_ENABLED=true（sandbox 闭环已落地）时 installPlugin 放行到 installer', async () => {
    // U4 两段式：直通 installPlugin = prepareInstall → commitInstall（+ 激活终态判定）
    const installer: IPluginInstaller = {
      prepareInstall: vi.fn().mockResolvedValue({
        success: true,
        prepared: {
          dirName: 'scope__pkg',
          packageName: '@scope/pkg',
          version: '1.0.0',
          stagingPath: '/tmp/.staging/scope__pkg',
          capabilities: [],
          readPaths: [],
          permissions: [],
        },
      }),
      commitInstall: vi.fn().mockResolvedValue({ success: true, pluginId: 'scope__pkg', path: '/tmp' }),
      rollbackInstall: vi.fn().mockResolvedValue(undefined),
      discardReplaced: vi.fn().mockResolvedValue(undefined),
      sweepStaging: vi.fn().mockResolvedValue(undefined),
      uninstall: vi.fn().mockResolvedValue(undefined),
      listVersions: vi.fn(async () => ({ versions: ['1.0.0'], latest: '1.0.0' })),
    }
    const service = createService_m2(installer)
    // 激活链 mock：activatePlugin 对无 descriptor 插件 no-op resolve；getState 恒 ACTIVE；
    // registry 空（/tmp/fake-project 不存在）→ descriptor mock 供提交段存在性检查
    vi.spyOn(service.activator, 'activatePlugin').mockResolvedValue(undefined)
    vi.spyOn(service.activator, 'getState').mockReturnValue('ACTIVE')
    vi.spyOn(service.registry, 'getDescriptor').mockReturnValue({
      pluginId: 'scope__pkg',
      version: '1.0.0',
      displayName: 'scope__pkg',
      description: '',
      main: 'index.js',
      activationEvents: [],
      trustLevel: 'sandbox',
      status: 'ACTIVE',
      contributes: {},
      permissions: [],
      engines: { taiji: '*' },
      pluginPath: '/tmp/scope__pkg/index.js',
      source: 'external',
      extensionDependencies: [],
    })

    const result: InstallResult = await service.installPlugin('any-npm-pkg')

    // 翻转后契约：安装放行到 installer port（sandbox 子进程 + ESM loader 兜底隔离）
    expect(result.success).toBe(true)
    expect(installer.prepareInstall).toHaveBeenCalledTimes(1)
    expect(installer.commitInstall).toHaveBeenCalledTimes(1)
    // 硬锁文案常量仍导出（开关回退 false 时复用）
    expect(EXTERNAL_PLUGIN_DISABLED).toBe('EXTERNAL_PLUGIN_DISABLED')
    expect(EXTERNAL_PLUGIN_DISABLED_MESSAGE).toContain(EXTERNAL_PLUGIN_DISABLED)
  })

  it('TC-2: 常量契约 —— EXTERNAL_PLUGIN_ENABLED 已翻转 true（sandbox 真隔离闭环）、错误码与文案常量导出', () => {
    // 翻转记录见 plugin-security.ts [翻转记录]：fork 子进程 + ESM loader 注入 + env 边界判定
    // + postbuild 产物校验四环齐备，external 安装放行。任一环节回退须同步翻回 false。
    expect(EXTERNAL_PLUGIN_ENABLED).toBe(true)
    expect(EXTERNAL_PLUGIN_DISABLED).toBe('EXTERNAL_PLUGIN_DISABLED')
    expect(EXTERNAL_PLUGIN_DISABLED_MESSAGE).toContain(EXTERNAL_PLUGIN_DISABLED)
    expect(EXTERNAL_PLUGIN_DISABLED_MESSAGE).toContain('sandbox isolation')
  })
})
});

// ======================================================================
// ← test/plugin-permission.test.ts
// ======================================================================

let tmpDir_m2: string


/** trusted 通道身份（Worker 级，多插件共享，无唯一归属） */
const TRUSTED: RpcIdentity = { trustLevel: 'trusted' }

/** sandbox 通道身份（processId = sandbox-<pluginId> 一对一） */
function sandbox(pluginId: string): RpcIdentity {
  return { trustLevel: 'sandbox', pluginId }
}


function makeDescriptor_m2_m2_z3(overrides: Partial<PluginDescriptor> = {}): PluginDescriptor {
  return {
    pluginId: 'test-plugin',
    version: '1.0.0',
    displayName: 'Test',
    description: '',
    main: 'index.js',
    activationEvents: [],
    trustLevel: 'sandbox',
    status: 'UNLOADED',
    contributes: {},
    permissions: [],
    engines: { 'taiji': '*' },
    pluginPath: '/tmp/test',
    source: 'external',
    extensionDependencies: [],
    ...overrides,
  }
}


function createMockRegistry(descriptors: PluginDescriptor[]): PluginRegistry {
  const map = new Map(descriptors.map(d => [d.pluginId, d]))
  return {
    getDescriptor: (id: string) => map.get(id),
  } as unknown as PluginRegistry
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-permission', () => {
beforeAll(async () => {
  tmpDir_m2 = await mkdtemp(join(tmpdir(), 'plugin-permission-test-'))
})
afterAll(async () => {
  await rm(tmpDir_m2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('PermissionChecker（通道身份鉴权）', () => {
  describe('trusted 通道', () => {
    it('trusted 身份 check() 全放行（worker 级语义，消息体自报 id 不参与）', () => {
      const registry = createMockRegistry([
        makeDescriptor_m2_m2_z3({ pluginId: 'scheduler-manager', trustLevel: 'trusted', source: 'built-in' }),
      ])
      const checker = new PluginPermissionChecker(registry, new PermissionStorage(tmpDir_m2))

      // 未 grant 任何权限，trusted 通道身份仍全放行
      expect(checker.check(TRUSTED, 'plugin.tools.register')).toBe(true)
      expect(checker.check(TRUSTED, 'plugin.hooks.register')).toBe(true)
      expect(checker.check(TRUSTED, 'any.method')).toBe(true)
    })
  })

  describe('sandbox 通道', () => {
    it('未授权方法 check() 拒绝', () => {
      const registry = createMockRegistry([
        makeDescriptor_m2_m2_z3({ pluginId: 'sandbox-1', trustLevel: 'sandbox' }),
      ])
      const checker = new PluginPermissionChecker(registry, new PermissionStorage(tmpDir_m2))

      expect(checker.check(sandbox('sandbox-1'), 'plugin.tools.register')).toBe(false)
    })

    it('sandbox 身份缺 pluginId → fail-closed 拒绝（通道注册异常）', () => {
      const registry = createMockRegistry([])
      const checker = new PluginPermissionChecker(registry, new PermissionStorage(tmpDir_m2))

      expect(checker.check({ trustLevel: 'sandbox' }, 'plugin.notify')).toBe(false)
    })

    it('grant() 完整方法名后 check() 命中（granted 集与 check 同口径）', () => {
      const registry = createMockRegistry([
        makeDescriptor_m2_m2_z3({ pluginId: 'sandbox-2', trustLevel: 'sandbox' }),
      ])
      const checker = new PluginPermissionChecker(registry, new PermissionStorage(tmpDir_m2))

      checker.grant('sandbox-2', ['plugin.tools.register', 'plugin.hooks.register'])
      expect(checker.check(sandbox('sandbox-2'), 'plugin.tools.register')).toBe(true)
      expect(checker.check(sandbox('sandbox-2'), 'plugin.hooks.register')).toBe(true)
    })

    it('grant() 任意口径归一化：SDK 常量 / 短形 / legacy / 完整名同集生效', () => {
      const registry = createMockRegistry([
        makeDescriptor_m2_m2_z3({ pluginId: 'norm', trustLevel: 'sandbox' }),
      ])
      const checker = new PluginPermissionChecker(registry, new PermissionStorage(tmpDir_m2))

      checker.grant('norm', [
        'storage.access',          // SDK 常量（8 个 storage 方法全集）
        'hooks.register',          // manifest 短形（连带 unregister）
        'workspace:file:search',   // demo legacy 形
        'plugin.sessions.sendMessage', // 已是完整方法名（幂等透传）
      ])

      // storage.access → 8 个 storage 方法
      for (const m of [
        'plugin.storage.global.get', 'plugin.storage.global.set',
        'plugin.storage.global.delete', 'plugin.storage.global.keys',
        'plugin.storage.workspace.get', 'plugin.storage.workspace.set',
        'plugin.storage.workspace.delete', 'plugin.storage.workspace.keys',
      ]) {
        expect(checker.check(sandbox('norm'), m)).toBe(true)
      }
      // hooks.register → register + unregister 成对授予
      expect(checker.check(sandbox('norm'), 'plugin.hooks.register')).toBe(true)
      expect(checker.check(sandbox('norm'), 'plugin.hooks.unregister')).toBe(true)
      // legacy 形 → workspace.findFiles
      expect(checker.check(sandbox('norm'), 'plugin.workspace.findFiles')).toBe(true)
      // 完整方法名透传
      expect(checker.check(sandbox('norm'), 'plugin.sessions.sendMessage')).toBe(true)
      // 未授权方法仍拒
      expect(checker.check(sandbox('norm'), 'plugin.agent.setModel')).toBe(false)
    })

    it('check() 语义按 identity.pluginId 分区：他人授权不串门', () => {
      const registry = createMockRegistry([
        makeDescriptor_m2_m2_z3({ pluginId: 'a', trustLevel: 'sandbox' }),
        makeDescriptor_m2_m2_z3({ pluginId: 'b', trustLevel: 'sandbox' }),
      ])
      const checker = new PluginPermissionChecker(registry, new PermissionStorage(tmpDir_m2))

      checker.grant('a', ['plugin.notify'])
      // a 的通道身份可调；b 的通道身份不可调（即使 b 伪冒 params.pluginId='a'，
      // 鉴权也不看消息体——check 只收通道身份）
      expect(checker.check(sandbox('a'), 'plugin.notify')).toBe(true)
      expect(checker.check(sandbox('b'), 'plugin.notify')).toBe(false)
    })

    it('未授权插件（granted 无条目）check() 拒绝', () => {
      const registry = createMockRegistry([])
      const checker = new PluginPermissionChecker(registry, new PermissionStorage(tmpDir_m2))

      expect(checker.check(sandbox('nonexistent'), 'plugin.tools.register')).toBe(false)
    })

    it('grant() 追加不覆盖已有权限', () => {
      const registry = createMockRegistry([
        makeDescriptor_m2_m2_z3({ pluginId: 'sandbox-5', trustLevel: 'sandbox' }),
      ])
      const checker = new PluginPermissionChecker(registry, new PermissionStorage(tmpDir_m2))

      checker.grant('sandbox-5', ['plugin.tools.register'])
      checker.grant('sandbox-5', ['plugin.hooks.register'])

      expect(checker.check(sandbox('sandbox-5'), 'plugin.tools.register')).toBe(true)
      expect(checker.check(sandbox('sandbox-5'), 'plugin.hooks.register')).toBe(true)
    })

    it('revoke() 后 check() 拒绝；未知 pluginId revoke() no-op', () => {
      const registry = createMockRegistry([
        makeDescriptor_m2_m2_z3({ pluginId: 'sandbox-4', trustLevel: 'sandbox' }),
      ])
      const checker = new PluginPermissionChecker(registry, new PermissionStorage(tmpDir_m2))

      checker.grant('sandbox-4', ['plugin.tools.register'])
      expect(checker.check(sandbox('sandbox-4'), 'plugin.tools.register')).toBe(true)

      checker.revoke('sandbox-4')
      expect(checker.check(sandbox('sandbox-4'), 'plugin.tools.register')).toBe(false)
      expect(() => checker.revoke('nonexistent')).not.toThrow()
    })
  })

  describe('getUnapproved（声明侧归一化对齐）', () => {
    it('trusted / built-in 插件不需审批', () => {
      const registry = createMockRegistry([
        makeDescriptor_m2_m2_z3({ pluginId: 'builtin-x', trustLevel: 'trusted', source: 'built-in' }),
      ])
      const checker = new PluginPermissionChecker(registry, new PermissionStorage(tmpDir_m2))
      expect(checker.getUnapproved('builtin-x', ['plugin.notify'])).toEqual([])
    })

    it('声明的权限词映射方法全部已 grant → 空列表；部分未 grant → 原词返回', () => {
      const registry = createMockRegistry([
        makeDescriptor_m2_m2_z3({ pluginId: 'g', trustLevel: 'sandbox', source: 'external' }),
      ])
      const checker = new PluginPermissionChecker(registry, new PermissionStorage(tmpDir_m2))

      checker.grant('g', ['plugin.notify'])
      // notify 常量映射 [plugin.notify, plugin.ui.notify]，只 grant 了 plugin.notify
      // → 未全部覆盖，仍视为未批准
      expect(checker.getUnapproved('g', ['notify'])).toEqual(['notify'])
      checker.grant('g', ['plugin.ui.notify'])
      expect(checker.getUnapproved('g', ['notify'])).toEqual([])
    })

    it('未知权限词（归一化为空）不进入未批准列表——无从审批，执法点在 RPC 层', () => {
      const registry = createMockRegistry([
        makeDescriptor_m2_m2_z3({ pluginId: 'u', trustLevel: 'sandbox', source: 'external' }),
      ])
      const checker = new PluginPermissionChecker(registry, new PermissionStorage(tmpDir_m2))
      expect(checker.getUnapproved('u', ['totally.unknown.permission'])).toEqual([])
    })
  })
})
describe('PermissionStorage', () => {
  it('load() initializes empty map when file does not exist', async () => {
    const storage = new PermissionStorage(join(tmpDir_m2, 'nonexistent-dir'))
    const map = await storage.load()

    expect(map instanceof Map).toBeTruthy()
    expect(map.size).toBe(0)
  })

  it('save() + load() round-trip: 完整方法名幂等透传', async () => {
    const dir = join(tmpDir_m2, 'perm-storage')
    await mkdir(dir, { recursive: true })
    const storage = new PermissionStorage(dir)

    const data = new Map<string, string[]>()
    data.set('plugin-a', ['plugin.tools.register', 'plugin.hooks.register'])
    data.set('plugin-b', ['plugin.sessions.sendMessage'])

    await storage.save(data)

    const loaded = await storage.load()
    expect(loaded.size).toBe(2)
    expect(loaded.get('plugin-a')).toEqual(['plugin.tools.register', 'plugin.hooks.register'])
    expect(loaded.get('plugin-b')).toEqual(['plugin.sessions.sendMessage'])
  })

  it('save() overwrites previous data', async () => {
    const dir = join(tmpDir_m2, 'perm-storage-2')
    await mkdir(dir, { recursive: true })
    const storage = new PermissionStorage(dir)

    const data1 = new Map<string, string[]>()
    data1.set('plugin-a', ['plugin.tools.register'])
    await storage.save(data1)

    const data2 = new Map<string, string[]>()
    data2.set('plugin-b', ['plugin.hooks.register'])
    await storage.save(data2)

    const loaded = await storage.load()
    expect(loaded.size).toBe(1)
    expect(loaded.get('plugin-b')).toEqual(['plugin.hooks.register'])
    expect(loaded.get('plugin-a')).toBe(undefined)
  })

  it('load() 旧声明形数据归一化迁移（SDK 常量 / 短形 → 完整方法名，去重保序）', async () => {
    const dir = join(tmpDir_m2, 'perm-storage-migrate')
    await mkdir(dir, { recursive: true })
    // 手写历史格式的 permissions.json（声明形口径 + 重复词）
    await writeFile(
      join(dir, 'permissions.json'),
      JSON.stringify({
        legacy: ['storage.access', 'storage.set', 'storage.access', 'hooks.register'],
        modern: ['plugin.notify'],
      }),
      'utf-8',
    )

    const storage = new PermissionStorage(dir)
    const loaded = await storage.load()

    // storage.access 全集 ∪ storage.set 短形（global+workspace.set）去重合并
    expect(new Set(loaded.get('legacy'))).toEqual(new Set([
      'plugin.storage.global.get', 'plugin.storage.global.set',
      'plugin.storage.global.delete', 'plugin.storage.global.keys',
      'plugin.storage.workspace.get', 'plugin.storage.workspace.set',
      'plugin.storage.workspace.delete', 'plugin.storage.workspace.keys',
      'plugin.hooks.register', 'plugin.hooks.unregister',
    ]))
    // 已是完整方法名的数据不变形
    expect(loaded.get('modern')).toEqual(['plugin.notify'])
  })

  it('load() handles corrupted JSON gracefully', async () => {
    const dir = join(tmpDir_m2, 'perm-storage-3')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'permissions.json'), 'not valid json{{{', 'utf-8')

    const storage = new PermissionStorage(dir)
    const map = await storage.load()
    expect(map instanceof Map).toBeTruthy()
    expect(map.size).toBe(0)
  })
})
});

// ======================================================================
// ← test/plugin-permission-map.test.ts
// ======================================================================

/** PluginService 测试视图：私有协作者注入缝（approval-wake / uninstall-shutdown 同模式） */
interface ServiceInternals_m2 {  // oe-exempt:20261027:test:
  rpcServer: PluginRpcServer
  registerRpcMethods: () => void
}


/**
 * SSOT 已登记、RPC handler 尚未实装的方法豁免表（u2d 批次建立）。[u5b 已清空]：
 * activate 订阅族（session-api 六点扩表）与 ui 命令式点位（ui-api updateHeaderAction）
 * handler 均已落地——豁免表保留空集形态供后续批次复用（登记即债务，落地即关闭）。
 */
const PENDING_U5B_METHODS: ReadonlySet<string> = new Set<string>([])

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-permission-map', () => {
describe('plugin-permission-map SSOT（AC-I6）', () => {
  let tmpDir: string
  /** 真实 PluginRpcServer 注册表全量（registerAllRpcMethods 产物） */
  let registeredMethods: Set<string>

  beforeAll(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'plugin-perm-map-'))
    const registryMock = {
      getDescriptor: () => undefined,
      getAllDescriptors: () => [],
    }
    const broker: IMessageBroker = { send: () => {}, broadcast: () => {}, sendError: () => {} }
    const service = new PluginService(registryMock as unknown as PluginRegistry, broker, {
      configDir: tmpDir,
    })
    const internals = service as unknown as ServiceInternals_m2
    internals.registerRpcMethods()
    // provider-plugin-access D4：providers.* 三 RPC 注册点在组合根（index.ts →
    // registerProviderWriteProxy），不在 PluginService.registerRpcMethods 内——
    // 按生产注册链路真实装配一次，注册表集合才完整（否则三方法被判「孤儿」）。
    registerProviderWriteProxy(internals.rpcServer, {
      setProvider: async () => ({}),
      deleteProvider: async () => ({ removed: true }),
      resolveProviderCredential: async () => undefined,
      readPluginManifest: () => undefined,
      notifyProvidersMutated: () => {},
    })
    registeredMethods = new Set(internals.rpcServer.listMethods())
  })

  afterAll(async () => {
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('AC-I6: SDK PermissionConstants 全量常量归一非空（新常量未收录映射表时红）', () => {
    const values = Object.values(PermissionConstants)
    // 前置：常量表非空（防御 SDK 常量表被清空导致用例空转假绿）
    expect(values.length).toBeGreaterThan(0)
    for (const v of values) {
      const methods = normalizePermissionInput(v)
      expect(methods.length, `constant '${v}' must normalize to non-empty method set`).toBeGreaterThan(0)
      for (const m of methods) {
        expect(typeof m).toBe('string')
      }
    }
  })

  it('AC-I6: PLUGIN_RPC_METHODS 与真实 rpcServer 注册表集合相等（双向防漂移）', () => {
    // SSOT 表 ⊆ 真实注册表：表里的方法都真实存在（无幽灵方法）。
    // PENDING_U5B_METHODS 例外反向锁定：登记在案但 handler 随 U5 落地——
    // 若已实装（should be false 变红）说明 U5 已交付，须从豁免表移除并更新 size 锚点。
    for (const m of PLUGIN_RPC_METHODS) {
      if (PENDING_U5B_METHODS.has(m)) {
        expect(registeredMethods.has(m), `pending method '${m}' is now registered on PluginRpcServer — remove it from PENDING_U5B_METHODS and bump the size anchor`).toBe(false)
        continue
      }
      expect(registeredMethods.has(m), `SSOT method '${m}' not registered on real PluginRpcServer`).toBe(true)
    }
    // 真实注册表 ⊆ SSOT 表：新增 RPC 方法未收录进 SSOT 表时红（孤儿方法，
    // 任何权限词汇都映射不到它 → sandbox 插件永远无法获得授权）
    const ssot = new Set<string>(PLUGIN_RPC_METHODS)
    const orphans = [...registeredMethods].filter(m => !ssot.has(m))
    expect(orphans, `methods registered but missing from PLUGIN_RPC_METHODS: ${orphans.join(', ')}`).toEqual([])
    // 数量级回归锚点：46（agent5 commands3 config3 hooks2 notify1 sessionData4
    // sessions8 storage8 tools2 ui5 views2 workspace3）+ AP-4 读侧 6（readEntries/
    // getCommands/register+unregisterEntryInvalidation 4 + activate 族 2）+ ui 命令式
    // 点位 1（updateHeaderAction，[u5b] handler 已落地转正）= 53 + provider-plugin-access
    // D9 两项（plugin.event 上报 + plugin.ui.openUrl 服务调用）= 55 + D4 三项
    // （providers.write / providers.delete / providers.credential，组合根注册）= 58，
    // 减 ui 到期取消 notification 1（时间机制删除裁决随 dialog 超时退役）= 57。
    // registeredMethods.size 同步锚点：57/57。
    expect(PLUGIN_RPC_METHODS.length).toBe(57)
    expect(registeredMethods.size).toBe(57)
  })

  it('AC-I6: 全部口径归一化产物无孤儿（每个产出方法名都在真实注册表）', () => {
    // 三口径全集：SDK 常量 + manifest 常用短形 + demo legacy 形 + 完整方法名样本
    const inputs = [
      ...Object.values(PermissionConstants),
      'storage.get', 'storage.set', 'storage.delete', 'storage.keys',
      'workspace:file:search',
      'plugin.hooks.register', 'plugin.storage.global.set',
    ]
    for (const input of inputs) {
      const methods = normalizePermissionInput(input)
      expect(methods.length, `input '${input}' must map to non-empty set`).toBeGreaterThan(0)
      for (const m of methods) {
        // 豁免表（PENDING_U5B_METHODS）当前为空：全部登记方法均已实装
        expect(registeredMethods.has(m) || PENDING_U5B_METHODS.has(m), `mapped method '${m}' (from '${input}') not on real PluginRpcServer`).toBe(true)
      }
    }
  })

  it('AC-I6: 短形 / SDK 常量 / legacy 形归一化正确（能力 → 方法集映射语义）', () => {
    // SDK 常量 → 能力全集
    expect(normalizePermissionInput('storage.access')).toEqual([
      'plugin.storage.global.get', 'plugin.storage.global.set',
      'plugin.storage.global.delete', 'plugin.storage.global.keys',
      'plugin.storage.workspace.get', 'plugin.storage.workspace.set',
      'plugin.storage.workspace.delete', 'plugin.storage.workspace.keys',
    ])
    expect(normalizePermissionInput('sessions.readState')).toEqual([
      'plugin.sessions.list', 'plugin.sessions.get', 'plugin.sessions.getActive',
      'plugin.sessions.registerCreate', 'plugin.sessions.registerDestroy',
      'plugin.sessions.unregisterCreate', 'plugin.sessions.unregisterDestroy',
      // AP-4 读侧（U2）：数据读 + entry 失效订阅族 + 激活订阅族（[u5b] handler 均已实装）
      'plugin.sessions.readEntries', 'plugin.sessions.getCommands',
      'plugin.sessions.registerEntryInvalidation', 'plugin.sessions.unregisterEntryInvalidation',
      'plugin.sessions.registerActivate', 'plugin.sessions.unregisterActivate',
    ])
    // 注册类能力连带 unregister（成对授予避免「能注册不能注销」）
    expect(normalizePermissionInput('tools.register')).toEqual(['plugin.tools.register', 'plugin.tools.unregister'])
    expect(normalizePermissionInput('hooks.register')).toEqual(['plugin.hooks.register', 'plugin.hooks.unregister'])
    expect(normalizePermissionInput('notify')).toEqual(['plugin.notify', 'plugin.ui.notify'])
    expect(normalizePermissionInput('sessions.sendMessage')).toEqual(['plugin.sessions.sendMessage'])

    // manifest 短形 → global + workspace 双 scope
    expect(normalizePermissionInput('storage.set')).toEqual(['plugin.storage.global.set', 'plugin.storage.workspace.set'])

    // legacy 形（demo 插件 workspace:file:search）
    expect(normalizePermissionInput('workspace:file:search')).toEqual(['plugin.workspace.findFiles'])

    // 完整方法名幂等透传（二次归一不变形）
    expect(normalizePermissionInput('plugin.config.get')).toEqual(['plugin.config.get'])
    // 未收录进 alias 表的去前缀形经 plugin. 前缀补全命中
    expect(normalizePermissionInput('sessions.list')).toEqual(['plugin.sessions.list'])
  })

  it('AC-I6: 未知词 / 空白 / 非字符串归一为空数组（fail-closed）', () => {
    expect(normalizePermissionInput('totally.unknown')).toEqual([])
    expect(normalizePermissionInput('workspace:file:write')).toEqual([])
    expect(normalizePermissionInput('')).toEqual([])
    expect(normalizePermissionInput('   ')).toEqual([])
    // @ts-expect-error 运行时防御：非字符串输入（磁盘旧数据可能是任意 JSON 值）
    expect(normalizePermissionInput(undefined)).toEqual([])
    // @ts-expect-error 运行时防御
    expect(normalizePermissionInput(42)).toEqual([])
  })
})
});


// ======================================================================
// ← test/plugin-rpc-bundle.test.ts
// ======================================================================















// ======================================================================
// ← test/plugin-rpc.test.ts
// ======================================================================

/** 记录 postMessage 收到的消息 */
function createMockPort(): WorkerPort & { messages: unknown[] } {
  const messages: unknown[] = []
  return {
    messages,
    postMessage(msg: unknown) {
      messages.push(msg)
    },
  }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-rpc', () => {
describe('PluginRpcServer', () => {
  let rpc: PluginRpcServer

  beforeEach(() => {
    rpc = new PluginRpcServer()
  })

  // ── TC-3-01: registerMethod + dispatch → success response ─────
  it('TC-3-01: registerMethod + dispatch → success response', async () => {
    const handler: RpcMethodHandler = async (params) => {
      return { echo: params.msg }
    }
    rpc.registerMethod('test.echo', handler)

    const port = createMockPort()
    rpc.registerWorker('w1', port)

    await rpc.dispatch('w1', {
      jsonrpc: '2.0',
      id: 1,
      method: 'test.echo',
      params: { msg: 'hello' },
    })

    expect(port.messages.length).toBe(1)
    const wrapper = port.messages[0] as { type: string; response: RpcResponse }
    expect(wrapper.type).toBe('rpc')
    const resp = wrapper.response
    expect(resp.jsonrpc).toBe('2.0')
    expect(resp.id).toBe(1)
    expect('result' in resp).toBeTruthy()
    expect((resp as { result: unknown }).result).toEqual({ echo: 'hello' })
  })

  // ── TC-3-02: unregistered method → METHOD_NOT_FOUND error ────
  it('TC-3-02: unregistered method → METHOD_NOT_FOUND error', async () => {
    const port = createMockPort()
    rpc.registerWorker('w1', port)

    await rpc.dispatch('w1', {
      jsonrpc: '2.0',
      id: 2,
      method: 'nonexistent.method',
      params: {},
    })

    expect(port.messages.length).toBe(1)
    const wrapper = port.messages[0] as { type: string; response: RpcResponse }
    expect(wrapper.type).toBe('rpc')
    const resp = wrapper.response
    expect('error' in resp).toBeTruthy()
    expect((resp as { error: { code: number; message: string } }).error.code).toBe(PluginRpcErrorCodes.METHOD_NOT_FOUND)
    expect((resp as { error: { code: number; message: string } }).error.message.includes('nonexistent.method')).toBeTruthy()
  })

  // ── TC-3-03: handler throws → INTERNAL_ERROR response ─────────
  it('TC-3-03: handler throws → INTERNAL_ERROR response', async () => {
    const handler: RpcMethodHandler = async () => {
      throw new Error('boom')
    }
    rpc.registerMethod('test.fail', handler)

    const port = createMockPort()
    rpc.registerWorker('w1', port)

    await rpc.dispatch('w1', {
      jsonrpc: '2.0',
      id: 3,
      method: 'test.fail',
      params: {},
    })

    const wrapper = port.messages[0] as { type: string; response: RpcResponse }
    expect(wrapper.type).toBe('rpc')
    const resp = wrapper.response
    expect('error' in resp).toBeTruthy()
    // 无自定义 code → 默认 INTERNAL_ERROR
    expect((resp as { error: { code: number; message: string } }).error.code).toBe(PluginRpcErrorCodes.INTERNAL_ERROR)
    expect((resp as { error: { code: number; message: string } }).error.message).toBe('boom')
  })

  // ── TC-3-04: notify → sends notification to worker ────────────
  it('TC-3-04: notify → sends notification to specific worker', async () => {
    const port1 = createMockPort()
    const port2 = createMockPort()
    rpc.registerWorker('w1', port1)
    rpc.registerWorker('w2', port2)

    rpc.notify('w1', 'test.event', { data: 42 })

    expect(port1.messages.length).toBe(1)
    expect(port2.messages.length).toBe(0)

    const msg = port1.messages[0] as { type: string; notification: { jsonrpc: string; method: string; params: Record<string, unknown> } }
    expect(msg.type).toBe('rpc')
    expect(msg.notification.jsonrpc).toBe('2.0')
    expect(msg.notification.method).toBe('test.event')
    expect(msg.notification.params).toEqual({ data: 42 })
  })

  // ── TC-3-05: broadcast → sends to all workers ─────────────────
  it('TC-3-05: broadcast → sends to all registered workers', async () => {
    const port1 = createMockPort()
    const port2 = createMockPort()
    const port3 = createMockPort()
    rpc.registerWorker('w1', port1)
    rpc.registerWorker('w2', port2)
    rpc.registerWorker('w3', port3)

    rpc.broadcast('system.update', { version: '2.0' })

    expect(port1.messages.length).toBe(1)
    expect(port2.messages.length).toBe(1)
    expect(port3.messages.length).toBe(1)

    for (const port of [port1, port2, port3]) {
      const msg = port.messages[0] as { type: string; notification: { method: string } }
      expect(msg.type).toBe('rpc')
      expect(msg.notification.method).toBe('system.update')
    }
  })

  // ── Fix-4: notification 被权限拒绝 → 不回包但必须落日志 ──────────
  it('Fix-4: permission-denied notification does not reply but logs a warning', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const handler: RpcMethodHandler = async () => ({ ok: true })
      rpc.registerMethod('plugin.secret.read', handler)
      rpc.setPermissionChecker(() => false) // 全拒

      const port = createMockPort()
      rpc.registerWorker('w1', port)

      // notification（无 id）：不回包。dispatch 签名是 RpcRequest（id 必填），但运行时
      // 按 id 判 notification——生产路径经 dispatchHostRpcMessage 的同构 cast 进入，
      // 此处 cast 模拟 Worker 扁平 notification 的真实线上输入形状
      const notification = {
        jsonrpc: '2.0',
        method: 'plugin.secret.read',
        params: { pluginId: 'p-denied' },
      }
      await rpc.dispatch('w1', notification as unknown as RpcRequest)

      expect(port.messages.length).toBe(0) // JSON-RPC 语义：notification 不回包
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(String(warnSpy.mock.calls[0][0])).toContain('plugin.secret.read')
      expect(String(warnSpy.mock.calls[0][0])).toContain('p-denied')

      // 对照：request（带 id）被拒 → 回 PERMISSION_DENIED 错误响应
      await rpc.dispatch('w1', {
        jsonrpc: '2.0',
        id: 9,
        method: 'plugin.secret.read',
        params: { pluginId: 'p-denied' },
      })
      const wrapper = port.messages[0] as { type: string; response: RpcResponse }
      expect(wrapper.type).toBe('rpc')
      expect((wrapper.response as { error: { code: number } }).error.code).toBe(PluginRpcErrorCodes.PERMISSION_DENIED)
    } finally {
      warnSpy.mockRestore()
    }
  })
})
});

// ======================================================================
// ← test/plugin-rpc-client.test.ts
// ======================================================================

function createMockPort_m2_m2_m2_z2(): ClientPort & { messages: unknown[] } {
  const messages: unknown[] = []
  return {
    messages,
    postMessage(msg: unknown) {
      messages.push(msg)
    },
  }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-rpc-client', () => {
describe('PluginRpcClient', () => {
  let client: PluginRpcClient
  let port: ReturnType<typeof createMockPort_m2_m2_m2_z2>

  beforeEach(() => {
    client = new PluginRpcClient()
    port = createMockPort_m2_m2_m2_z2()
    client.attach(port)
  })

  // ── 无墙钟：request 挂到回复到达或 dispose rejectAll ──────────────
  it('request() sends the rpc frame and stays pending until a reply arrives', async () => {
    const promise = client.request('test.slow', {})

    // Verify request was sent
    expect(port.messages.length).toBe(1)
    const sent = port.messages[0] as { type: string; method: string; id: number }
    expect(sent.type).toBe('rpc')
    expect(sent.method).toBe('test.slow')

    // dispose 收尾（无回复到达路径——时间机制删除裁决后无墙钟）
    client.dispose()
    await expect(promise).rejects.toThrow('disposed')
  })

  // ── request succeeds when response arrives before timeout ──────
  it('request() resolves when response arrives before timeout', async () => {
    const promise = client.request('test.fast', { x: 1 })

    // Simulate server response
    const sent = port.messages[0] as { id: number }
    client.handleResponse({
      jsonrpc: '2.0',
      id: sent.id,
      result: { echoed: true },
    })

    const result = await promise
    expect(result).toEqual({ echoed: true })
  })

  // ── request rejects with error response ────────────────────────
  it('request() rejects with error when server returns error', async () => {
    const promise = client.request('test.fail', {})

    const sent = port.messages[0] as { id: number }
    client.handleResponse({
      jsonrpc: '2.0',
      id: sent.id,
      error: { code: -32600, message: 'bad request' },
    })

    let caught = false
    try {
      await promise
    } catch (e: unknown) {
      caught = true
      expect((e as Error).message.includes('bad request')).toBeTruthy()
      expect((e as { code?: number }).code).toBe(-32600)
    }
    expect(caught).toBeTruthy()
  })

  // ── dispose cancels pending requests ───────────────────────────
  it('dispose() cancels pending requests', async () => {
    const promise = client.request('test.pending', {})

    // Dispose before response
    client.dispose()

    let caught = false
    try {
      await promise
    } catch (e: unknown) {
      caught = true
      expect((e as Error).message.includes('disposed')).toBeTruthy()
    }
    expect(caught).toBeTruthy()
  })

  // ── multiple concurrent requests get correct responses ─────────
  it('concurrent requests receive correct responses by id', async () => {
    const promises = [
      client.request('test.a', { val: 1 }),
      client.request('test.b', { val: 2 }),
      client.request('test.c', { val: 3 }),
    ]

    // Respond out of order
    const ids = port.messages.map((m: unknown) => (m as { id: number }).id)
    client.handleResponse({ jsonrpc: '2.0', id: ids[2], result: 'C' })
    client.handleResponse({ jsonrpc: '2.0', id: ids[0], result: 'A' })
    client.handleResponse({ jsonrpc: '2.0', id: ids[1], result: 'B' })

    const results = await Promise.all(promises)
    expect(results).toEqual(['A', 'B', 'C'])
  })

  // ── notification sends without id ──────────────────────────────
  it('notify() sends notification without id', () => {
    client.notify('test.event', { data: 42 })

    expect(port.messages.length).toBe(1)
    const msg = port.messages[0] as { type: string; method: string; id?: number }
    expect(msg.type).toBe('rpc')
    expect(msg.method).toBe('test.event')
    expect(msg.id).toBe(undefined)
  })

  // ── onNotification receives notifications ──────────────────────
  it('onNotification() handler receives notifications', () => {
    const received: unknown[] = []
    client.onNotification('test.push', (params) => {
      received.push(params)
    })

    client.handleNotification({ jsonrpc: '2.0', method: 'test.push', params: { n: 1 } })
    client.handleNotification({ jsonrpc: '2.0', method: 'test.push', params: { n: 2 } })

    expect(received.length).toBe(2)
    expect(received[0]).toEqual({ n: 1 })
    expect(received[1]).toEqual({ n: 2 })
  })

  // ── onNotification unsubscribe stops receiving ─────────────────
  it('onNotification() unsubscribe stops receiving', () => {
    const received: unknown[] = []
    const unsub = client.onNotification('test.temp', (params) => {
      received.push(params)
    })

    client.handleNotification({ jsonrpc: '2.0', method: 'test.temp', params: { a: 1 } })
    unsub()
    client.handleNotification({ jsonrpc: '2.0', method: 'test.temp', params: { a: 2 } })

    expect(received.length).toBe(1)
  })
})
});

// ======================================================================
// ← test/plugin-rpc-setup.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-rpc-setup', () => {
// ════════════════ 来源: plugin-findfiles.test.ts ════════════════
describe('plugin-findfiles', () => {
  /**
   * 直测 SUT 导出的 findFiles（plugin-rpc-setup.ts，T10 提取后可直测——真实临时目录，
   * 无 mock；此前测试在文件内本地复制实现自测，SUT 改 ignore/上限/错误吞噬均不红）。
   *
   * findFiles 核心语义：
   * 1. 用 fast-glob 按模式搜索 cwd
   * 2. 忽略 node_modules / .git
   * 3. 返回绝对路径，截断到 MAX_FIND_FILES_RESULTS
   * 4. 任何错误吞噬为空数组
   *
   * 运行：cd packages/runtime && npx vitest run test/plugin-findfiles.test.ts
   */
  describe('findFiles（plugin-rpc-setup SUT 直测，T10）', () => {
    let tmpDir_m3: string

    beforeEach(() => {
      tmpDir_m3 = fs.mkdtempSync(path.join(os.tmpdir(), 'findfiles-test-'))
    })

    afterEach(() => {
      fs.rmSync(tmpDir_m3, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })

    it('基本匹配：用 **/*.json 能返回匹配文件', async () => {
      fs.writeFileSync(path.join(tmpDir_m3, 'a.json'), '{}')
      fs.writeFileSync(path.join(tmpDir_m3, 'b.json'), '{}')
      fs.writeFileSync(path.join(tmpDir_m3, 'c.txt'), 'hello')

      const results = await findFiles('**/*.json', tmpDir_m3)
      expect(results).toHaveLength(2)
      expect(results.every(f => f.endsWith('.json'))).toBe(true)
    })

    it('ignore 排除：忽略 node_modules 和 .git 目录', async () => {
      // 正常文件
      fs.writeFileSync(path.join(tmpDir_m3, 'src.ts'), 'code')

      // node_modules 内的文件
      const nmDir = path.join(tmpDir_m3, 'node_modules', 'pkg')
      fs.mkdirSync(nmDir, { recursive: true })
      fs.writeFileSync(path.join(nmDir, 'index.ts'), 'pkg')

      // .git 内的文件
      const gitDir = path.join(tmpDir_m3, '.git', 'objects')
      fs.mkdirSync(gitDir, { recursive: true })
      fs.writeFileSync(path.join(gitDir, 'data.ts'), 'git')

      const results = await findFiles('**/*.ts', tmpDir_m3)
      const basenames = results.map(f => path.basename(f))
      expect(basenames).toContain('src.ts')
      expect(basenames).not.toContain('index.ts')
      expect(basenames).not.toContain('data.ts')
    })

    it('上限截断：超过 MAX_FIND_FILES_RESULTS 条时截断到上限', async () => {
      // 创建上限 +5 个文件
      for (let i = 0; i < MAX_FIND_FILES_RESULTS + 5; i++) {
        fs.writeFileSync(path.join(tmpDir_m3, `file-${i}.txt`), `${i}`)
      }

      const results = await findFiles('**/*.txt', tmpDir_m3)
      expect(MAX_FIND_FILES_RESULTS).toBe(1000) // 上限常量语义（SUT 改上限此断言同步红）
      expect(results).toHaveLength(MAX_FIND_FILES_RESULTS)
      expect(results.every(f => f.endsWith('.txt'))).toBe(true)
    })

    it('cwd 边界：只搜给定 cwd 子树，返回以 cwd 为前缀的绝对路径', async () => {
      fs.writeFileSync(path.join(tmpDir_m3, 'root.json'), '{}')
      const subDir = path.join(tmpDir_m3, 'sub')
      fs.mkdirSync(subDir)
      fs.writeFileSync(path.join(subDir, 'inner.json'), '{}')

      // cwd 指向子目录：只命中子目录内文件（父级 root.json 不越界搜入）
      const results = await findFiles('**/*.json', subDir)
      expect(results).toHaveLength(1)
      expect(path.basename(results[0])).toBe('inner.json')
      expect(path.isAbsolute(results[0])).toBe(true)
      expect(results[0].startsWith(subDir)).toBe(true)
    })

    it('错误吞噬：glob 抛错（非法 pattern）返回空数组而非向外抛', async () => {
      fs.writeFileSync(path.join(tmpDir_m3, 'a.json'), '{}')

      // fast-glob 对非字符串 pattern 抛 TypeError → findFiles 契约吞噬为 []
      const results = await findFiles(null as unknown as string, tmpDir_m3)
      expect(results).toEqual([])
    })
  })
});
// ════════════════ 来源: plugin-openurl-scheme.test.ts ════════════════
describe('plugin-openurl-scheme', () => {
  /**
   * plugin.ui.openUrl scheme 白名单单测（provider-plugin-access D9 / S28 / A28-L0）：
   *
   * scheme 判定纯函数四态（isAllowedOpenUrl，解析归一化语义）：
   * - https:// 放行（大写 scheme 变体 HTTPS:// 经 URL 解析归一化后同为 https:，同放行）
   * - file:// 拒绝（浮层渲染本机文件是真实攻击面）
   * - javascript: 及大小写/空白变体（JAVASCRIPT: / java\tscript: / 前导空白）拒绝——
   *   WHATWG URL 解析剥前后空白与内部 tab/换行、scheme 归一小写，归一结果不在
   *   http(s) 白名单即拒绝（不做字符串前缀匹配）
   * - 不可解析输入（相对地址 / 纯文本 / 空串）拒绝
   *
   * RPC handler 面：拒绝路径回 INVALID_URL_SCHEME error response（宿主侧拒绝 = 无任何
   * 唤起出口被触达）；放行路径交 openExternal 出口（spy 断言）；出口未装配 →
   * { opened:false } + warn（装配缺陷可见，不假成功）。
   *
   * 运行：cd packages/runtime && npx vitest run test/plugin-openurl-scheme.test.ts
   */


  describe('isAllowedOpenUrl scheme 判定四态（S28）', () => {
    it('https 放行（含大写 scheme 归一化变体）', () => {
      expect(isAllowedOpenUrl('https://auth.example.com/oauth/authorize')).toBe(true)
      expect(isAllowedOpenUrl('http://localhost:3000/callback')).toBe(true)
      // WHATWG URL 归一化：scheme 大小写无关，大写变体与 https: 同值
      expect(isAllowedOpenUrl('HTTPS://AUTH.EXAMPLE.COM')).toBe(true)
    })

    it('file:// 拒绝（浮层渲染本机文件是攻击面）', () => {
      expect(isAllowedOpenUrl('file:///Users/x/.taiji/models.json')).toBe(false)
      expect(isAllowedOpenUrl('FILE:///etc/passwd')).toBe(false)
    })

    it('javascript: 及大小写/空白变体拒绝（解析归一化后不在白名单）', () => {
      expect(isAllowedOpenUrl('javascript:alert(1)')).toBe(false)
      // 大写变体：归一小写后 = javascript:，不在白名单
      expect(isAllowedOpenUrl('JAVASCRIPT:alert(1)')).toBe(false)
      // 空白变体：URL 解析剥离内部 tab/换行后 = javascript:
      expect(isAllowedOpenUrl('java\tscript:alert(1)')).toBe(false)
      expect(isAllowedOpenUrl('\tjavascript:alert(1)')).toBe(false)
      expect(isAllowedOpenUrl(' javascript:alert(1)')).toBe(false)
    })

    it('不可解析输入拒绝（相对地址 / 纯文本 / 空串 / data: 自定义 scheme）', () => {
      expect(isAllowedOpenUrl('/local/path')).toBe(false)
      expect(isAllowedOpenUrl('not a url')).toBe(false)
      expect(isAllowedOpenUrl('')).toBe(false)
      expect(isAllowedOpenUrl('data:text/html,<script>')).toBe(false)
      expect(isAllowedOpenUrl('taiji://open-settings')).toBe(false)
    })
  })

  /** 真实 PluginRpcServer + mock port 的 handler 装配（plugin-ui-event-channel 同款形态） */
  function wiredHandler(openExternal?: (url: string) => void) {
    const messages: unknown[] = []
    const port = { postMessage: (msg: unknown) => { messages.push(msg) } } as WorkerPort & { messages: unknown[] }
    const rpc = new PluginRpcServer()
    registerOpenUrlRpcHandler(rpc, { openExternal })
    rpc.registerWorker('w1', port, { trustLevel: 'sandbox', pluginId: 'wool-workbuddy' })
    return { rpc, messages }
  }

  interface RpcResponse { // oe-exempt:20261024:framework:测试内契约类型——scheme 判定探针单实现常态
    response?: { result?: { opened?: boolean }; error?: { code?: number; message?: string; data?: unknown } }
  }

  describe('plugin.ui.openUrl RPC handler（D9）', () => {
    it('https 放行 → openExternal 出口收到 URL，回执 { opened: true }', async () => {
      const opened: string[] = []
      const { rpc, messages } = wiredHandler((url) => { opened.push(url) })

      await rpc.dispatch('w1', {
        jsonrpc: '2.0',
        id: 1,
        method: 'plugin.ui.openUrl',
        params: { url: 'https://auth.example.com/oauth/authorize?client_id=x' },
      })

      expect(opened).toEqual(['https://auth.example.com/oauth/authorize?client_id=x'])
      const res = messages[0] as RpcResponse
      expect(res.response?.result).toEqual({ opened: true })
    })

    it.each([
      ['file:// 地址', 'file:///Users/x/secret'],
      ['javascript:', 'javascript:alert(1)'],
      ['javascript: 空白变体', 'java\tscript:alert(1)'],
    ])('%s → INVALID_URL_SCHEME 拒绝，无任何唤起出口被触达（S28 ②③）', async (_label, url) => {
      const opened: string[] = []
      const { rpc, messages } = wiredHandler((u) => { opened.push(u) })

      await rpc.dispatch('w1', {
        jsonrpc: '2.0',
        id: 2,
        method: 'plugin.ui.openUrl',
        params: { url },
      })

      // 宿主侧拒绝 = 唤起出口零触达（结构性成立：校验在出口调用之前）
      expect(opened).toEqual([])
      const res = messages[0] as RpcResponse
      expect(res.response?.error?.message).toContain('INVALID_URL_SCHEME')
    })

    it('出口未装配 → 校验仍生效；放行路径回执 { opened:false } + warn（装配缺陷可见）', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const { rpc, messages } = wiredHandler(undefined)

        await rpc.dispatch('w1', {
          jsonrpc: '2.0',
          id: 3,
          method: 'plugin.ui.openUrl',
          params: { url: 'file:///etc/passwd' },
        })
        const denied = messages[0] as RpcResponse
        expect(denied.response?.error?.message).toContain('INVALID_URL_SCHEME')

        await rpc.dispatch('w1', {
          jsonrpc: '2.0',
          id: 4,
          method: 'plugin.ui.openUrl',
          params: { url: 'https://example.com' },
        })
        const opened = messages[1] as RpcResponse
        expect(opened.response?.result).toEqual({ opened: false })
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('no openExternal exit wired'))
      } finally {
        warnSpy.mockRestore()
      }
    })

    it('url 缺失/非字符串 → asString 结构化拒绝', async () => {
      const { rpc, messages } = wiredHandler(() => {})

      await rpc.dispatch('w1', {
        jsonrpc: '2.0',
        id: 5,
        method: 'plugin.ui.openUrl',
        params: {},
      })

      const res = messages[0] as RpcResponse
      expect(res.response?.error?.message).toContain('url')
    })
  })
});
});

// ======================================================================
// ← test/plugin-catalog-rpc.test.ts
// ======================================================================

// remote-config 层 mock（清单 fail-safe 链的网络/缓存细节不在本单测范围——service 层
// 语义由 plugin-catalog.test.ts 覆盖，本文件只验 RPC 通路装配与 reply 组装）。
const loadRemoteConfigMock = vi.fn()
function createMockBroker_m3(): IMessageBroker {
  return {
    send: vi.fn(),
    broadcast: vi.fn(),
    sendError: vi.fn(),
  }
}


const CATALOG_ENTRY: PluginCatalogEntry = {
  packageName: '@acme/plugin-wool-workbuddy',
  pluginId: 'wool-workbuddy',
  displayName: 'WorkBuddy',
  pluginVersion: '1.1.0',
  family: {
    id: 'wool-workbuddy',
    displayName: 'WorkBuddy',
    vendor: '腾讯',
    credentialSource: 'oauth',
    modelCount: 17,
  },
}


/** 已装描述符（版本唯一事实 = descriptor.version，D11） */
const DESCRIPTORS: PluginDescriptor[] = [
  { pluginId: 'wool-workbuddy', pluginPath: '/tmp/plugins/wool-workbuddy', version: '1.0.0' } as PluginDescriptor,
]


function wiredService() {
  const registry = {
    getDescriptor: (pluginId: string) => DESCRIPTORS.find((d) => d.pluginId === pluginId),
    getAllDescriptors: () => DESCRIPTORS,
  }
  return new PluginService(registry as never, createMockBroker_m3(), {})
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-catalog-rpc', () => {
describe('plugin.listAvailable RPC 通路（U5+F3）', () => {
  beforeEach(() => {
    refreshRemoteConfigMock.mockReset()
    loadRemoteConfigMock.mockReset()
  })

  it('清单条目 ⊕ 本地已装版本 → 可安装视图（installed / installedVersion / updateAvailable）', async () => {
    refreshRemoteConfigMock.mockResolvedValue({
      data: { version: 1, plugins: [CATALOG_ENTRY] },
      refreshed: true,
    })
    const service = wiredService()

    const reply = await service.listAvailablePlugins()

    expect(reply.plugins).toHaveLength(1)
    const entry = reply.plugins[0]
    expect(entry.installed).toBe(true)
    expect(entry.installedVersion).toBe('1.0.0')
    // 清单 1.1.0 > 已装 1.0.0 → 更新提示（S26 数据源）
    expect(entry.updateAvailable).toBe(true)
    expect(entry.displayName).toBe('WorkBuddy')
    expect(entry.family?.modelCount).toBe(17)
  })

  it('未安装条目 → installed=false（无 installedVersion / updateAvailable 字段）', async () => {
    refreshRemoteConfigMock.mockResolvedValue({
      data: {
        version: 1,
        plugins: [{ ...CATALOG_ENTRY, pluginId: 'wool-trae', packageName: '@acme/plugin-wool-trae', pluginVersion: '2.0.0' }],
      },
      refreshed: true,
    })
    const service = wiredService()

    const reply = await service.listAvailablePlugins()

    expect(reply.plugins[0]).toEqual({
      packageName: '@acme/plugin-wool-trae',
      pluginId: 'wool-trae',
      displayName: 'WorkBuddy',
      pluginVersion: '2.0.0',
      family: CATALOG_ENTRY.family,
      installed: false,
    })
  })

  it('fail-safe 链尾（无缓存且拉取失败）→ available=false + 本地已装条目回退（S15②，R-2：管理入口不随清单故障消失）', async () => {
    refreshRemoteConfigMock.mockResolvedValue({ data: undefined, refreshed: false, reason: 'network' })
    const service = wiredService()

    const reply = await service.listAvailablePlugins()

    // R-2 终态：available=false 不再是空清单——descriptor 装配的本地已装条目回退
    // （installed=true + installedVersion），renderer 按 namespace 前缀识别插件条目。
    // 本文件 DESCRIPTORS fixture 未带 displayName/packageName/namespace，回退条目按
    // 既有装配语义落 undefined / pluginId 兜底（生产 descriptor 三者恒有值）
    expect(reply.available).toBe(false)
    expect(reply.reason).toBe('network')
    expect(reply.plugins).toEqual([
      {
        packageName: 'wool-workbuddy',
        pluginId: 'wool-workbuddy',
        displayName: undefined,
        pluginVersion: '1.0.0',
        installed: true,
        installedVersion: '1.0.0',
      },
    ])
  })
})
describe('plugin.catalog RPC 通路（U5+F3）', () => {
  beforeEach(() => {
    refreshRemoteConfigMock.mockReset()
    loadRemoteConfigMock.mockReset()
  })

  it('返回清单原始目录条目（含家族元数据，无安装状态比对）', async () => {
    refreshRemoteConfigMock.mockResolvedValue({
      data: { version: 1, plugins: [CATALOG_ENTRY] },
      refreshed: true,
    })
    const service = wiredService()

    const reply = await service.getPluginCatalog()

    expect(reply.entries).toEqual([CATALOG_ENTRY])
  })
})
});

// ======================================================================
// ← test/plugin-capability-wiring.test.ts
// ======================================================================

// fork env 键 SSOT（plugin-fs-guard.cjs 的 ENV_* 常量，编码侧 buildPluginCapabilityForkEnv 同源）
const nodeRequire = createRequire(import.meta.url)

const fsGuard = nodeRequire(join(__dirname, '../../../../src/services/plugin-service/plugin-fs-guard.cjs')) as {
  ENV_ALLOWED_MODULES_KEY: string
  ENV_READ_PATHS_KEY: string
}


/** network.http 的放行模块集（D3 表） */
const NETWORK_HTTP_MODULES = ['http', 'https', 'net', 'dns', 'tls']


// ── fork 桩：假子进程 + fork options.env 捕获（零真进程）─────────────
const forkSlot = vi.hoisted(() => ({
  child: null as unknown,
  env: null as Record<string, string | undefined> | null,
}))


vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    fork: (_path: unknown, _args: unknown, options: { env?: Record<string, string | undefined> }): ChildProcess => {
      forkSlot.env = options?.env ?? null
      if (forkSlot.child) return forkSlot.child as ChildProcess
      throw new Error('fork stub: 未装入假子进程（用例须先 installFakeChild）')
    },
  }
})


/**
 * 假 fork 子进程：PluginHostProcess 消费的成员面；load/activate 生命周期握手
 * 自动回复（真实子进程由 bootstrap 驱动，桩按消息类型镜像回复，端到端用例消费）。
 */
class FakeForkChild extends EventEmitter {
  readonly pid = 4321
  exitCode: number | null = null
  signalCode: string | null = null
  readonly stdout = new EventEmitter()
  readonly stderr = new EventEmitter()
  readonly sent: unknown[] = []

  kill(): void {
    this.emitExit(null, 'SIGKILL')
  }

  send(message: unknown): boolean {
    this.sent.push(message)
    const m = message as { type?: string; pluginId?: string }
    if (m?.type === 'load' && m.pluginId) {
      queueMicrotask(() => this.emit('message', { type: 'loaded', pluginId: m.pluginId }))
    }
    if (m?.type === 'activate' && m.pluginId) {
      queueMicrotask(() => this.emit('message', { type: 'activated', pluginId: m.pluginId }))
    }
    return true
  }

  emitExit(code: number | null, signal: string | null): void {
    this.exitCode = code
    this.signalCode = signal
    this.emit('exit', code, signal)
  }
}


function installFakeChild(): FakeForkChild {
  const child = new FakeForkChild()
  forkSlot.child = child as unknown
  return child
}


// ── 激活链用例共享形态（同 plugin-activator.test.ts）─────────────────

function makeDescriptor_m3(overrides: Partial<PluginDescriptor> = {}): PluginDescriptor {
  return {
    pluginId: 'cap-wired',
    version: '1.0.0',
    displayName: 'cap-wired',
    description: '',
    main: 'index.js',
    activationEvents: ['onStartupFinished'],
    trustLevel: 'sandbox',
    status: 'UNLOADED',
    contributes: {},
    permissions: [],
    engines: { 'taiji': '*' },
    pluginPath: '/tmp/cap-wired/index.js',
    source: 'built-in',
    extensionDependencies: [],
    ...overrides,
  }
}


interface WiringMockHost { // oe-exempt:20261024:test:本测试的 mock 宿主形态描述，单实现为测试天然形态（非 ports/SDK 契约抽象）
  host: ActivatorHost
  setCapabilityEnv: ReturnType<typeof vi.fn>
  assignWorker: ReturnType<typeof vi.fn>
}


/**
 * mock 激活宿主：postMessage 后 microtask 内模拟 Worker 回复（激活成功路径）。
 * withCapabilityMethod=false 构造「宿主未实现 setPluginCapabilityEnv」的降级形态
 * （旧 mock 宿主/Worker 版语义——契约方法为可选的原因）。
 */
function createWiringMockHost(
  activator: PluginActivator,
  replyType: 'activated' | 'deactivated' = 'activated',
  withCapabilityMethod = true,
): WiringMockHost {
  const setCapabilityEnv = vi.fn((_pluginId: string, _input: PluginCapabilityForkEnvInput) => {})
  const assignWorker = vi.fn((_pluginId: string, _trustLevel: 'trusted' | 'sandbox') => Promise.resolve('worker-1'))
  const host: ActivatorHost = {
    assignWorker,
    loadPlugin: vi.fn(() => Promise.resolve()),
    getWorkerHandle: vi.fn((pluginId: string) => ({
      workerId: 'worker-1',
      postMessage: vi.fn(() => {
        queueMicrotask(() => {
          activator.handleWorkerReply({ type: replyType, pluginId })
        })
      }),
    })),
    terminateWorker: vi.fn(() => Promise.resolve()),
    ...(withCapabilityMethod ? { setPluginCapabilityEnv: setCapabilityEnv } : {}),
  }
  return { host, setCapabilityEnv, assignWorker }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-capability-wiring', () => {
// ── ① 激活链登记 ────────────────────────────────────────────────────

describe('激活链登记（descriptor → host.setPluginCapabilityEnv）', () => {
  it('sandbox descriptor：assignWorker 之前登记 manifest capabilities/readPaths', async () => {
    const activator = new PluginActivator()
    const desc = makeDescriptor_m3({
      pluginId: 'cap-sandbox',
      capabilities: ['network.http', 'fs.read-user-data'],
      readPaths: ['Library/App/storage.json'],
    })
    activator.registerDescriptors([desc])
    const { host, setCapabilityEnv, assignWorker } = createWiringMockHost(activator)

    await activator.activatePlugin('cap-sandbox', { type: 'onStartupFinished' }, host)

    expect(activator.getState('cap-sandbox')).toBe('ACTIVE')
    expect(setCapabilityEnv).toHaveBeenCalledTimes(1)
    expect(setCapabilityEnv).toHaveBeenCalledWith('cap-sandbox', {
      capabilities: ['network.http', 'fs.read-user-data'],
      readPaths: ['Library/App/storage.json'],
    })
    // 登记必须先于 assignWorker（fork 只发生在 assignProcess 内，后登记不生效）
    expect(setCapabilityEnv.mock.invocationCallOrder[0]).toBeLessThan(assignWorker.mock.invocationCallOrder[0])
  })

  it('trusted descriptor：不登记（Worker 线程无 ESM loader，无 fork env 语义）', async () => {
    const activator = new PluginActivator()
    activator.registerDescriptors([makeDescriptor_m3({ pluginId: 'cap-trusted', trustLevel: 'trusted' })])
    const { host, setCapabilityEnv } = createWiringMockHost(activator)

    await activator.activatePlugin('cap-trusted', { type: 'onStartupFinished' }, host)

    expect(activator.getState('cap-trusted')).toBe('ACTIVE')
    expect(setCapabilityEnv).not.toHaveBeenCalled()
  })

  it('宿主未实现该方法（mock/Worker 版语义）：激活不炸（fail-closed 降级）', async () => {
    const activator = new PluginActivator()
    activator.registerDescriptors([makeDescriptor_m3({ pluginId: 'cap-degrade' })])
    const { host } = createWiringMockHost(activator, 'activated', false)

    await activator.activatePlugin('cap-degrade', { type: 'onStartupFinished' }, host)

    expect(activator.getState('cap-degrade')).toBe('ACTIVE')
  })

  it('每次激活重登记：deactivate 后再激活，登记再次发生（进程回收清除后由激活链恢复）', async () => {
    const activator = new PluginActivator()
    activator.registerDescriptors([
      makeDescriptor_m3({ pluginId: 'cap-recycle', capabilities: ['crypto'] }),
    ])
    const first = createWiringMockHost(activator, 'activated')
    await activator.activatePlugin('cap-recycle', { type: 'onStartupFinished' }, first.host)
    expect(first.setCapabilityEnv).toHaveBeenCalledTimes(1)

    const deact = createWiringMockHost(activator, 'deactivated')
    await activator.deactivatePlugin('cap-recycle', deact.host)
    expect(activator.getState('cap-recycle')).toBe('UNLOADED')

    const second = createWiringMockHost(activator, 'activated')
    await activator.activatePlugin('cap-recycle', { type: 'onStartupFinished' }, second.host)
    expect(second.setCapabilityEnv).toHaveBeenCalledTimes(1)
    expect(second.setCapabilityEnv).toHaveBeenCalledWith('cap-recycle', { capabilities: ['crypto'] })
  })
})
// ── ② + ③ 真实宿主链：PluginHost 转发 → 子进程宿主 → fork env ────────

describe('真实宿主链 fork env 注入（PluginHost → PluginHostProcess）', () => {
  let dataDir = ''
  const createdDirs: string[] = []

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'cap-wiring-'))
    createdDirs.push(dataDir)
  })

  afterEach(() => {
    forkSlot.child = null
    forkSlot.env = null
  })

  afterAll(() => {
    // maxRetries+retryDelay：teardown 递归删除 ENOTEMPTY 瞬态重试（pre-commit flake 卫生硬要求）
    for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  /** 真实 PluginHost（fork 已桩化；bootstrap 占位路径仅短路 resolveAndValidateFile 链） */
  function makeRealHost(): PluginHost {
    return new PluginHost(new PluginRpcServer(), {
      bootstrapPathOverride: join(dataDir, 'bootstrap-not-executed.cjs'),
      // sandbox fork 前断言 execArgv 含 --import（MF-1 fail-closed 守护）；fork 已桩化，
      // loader 路径不实际加载，占位即可
      execArgv: ['--import', 'cap-wiring-stub-loader.cjs'],
    })
  }

  it('③ 登记 → sandbox fork env 含放行清单与 readPaths（D3 注入点）', async () => {
    const host = makeRealHost()
    installFakeChild()
    const pluginPath = join(dataDir, 'cap-fork', 'index.js')

    host.setPluginCapabilityEnv('cap-fork', {
      capabilities: ['network.http'],
      readPaths: ['Library/App/storage.json'],
    })
    await host.assignWorker('cap-fork', 'sandbox', pluginPath)

    expect(forkSlot.env?.[fsGuard.ENV_ALLOWED_MODULES_KEY]).toBe(JSON.stringify(NETWORK_HTTP_MODULES))
    expect(forkSlot.env?.[fsGuard.ENV_READ_PATHS_KEY]).toBe(JSON.stringify(['Library/App/storage.json']))
    // sandbox 目录注入不受能力登记影响（fork env 双通道并存）
    expect(forkSlot.env?.TAIJI_PLUGIN_SANDBOX_DIR).toBe(dirname(pluginPath))
    await host.shutdown()
  })

  it('③ 未登记插件：fork env 无能力键（fail-closed 基线）', async () => {
    const host = makeRealHost()
    installFakeChild()

    await host.assignWorker('cap-none', 'sandbox', join(dataDir, 'cap-none', 'index.js'))

    expect(forkSlot.env?.[fsGuard.ENV_ALLOWED_MODULES_KEY]).toBeUndefined()
    expect(forkSlot.env?.[fsGuard.ENV_READ_PATHS_KEY]).toBeUndefined()
    await host.shutdown()
  })

  it('③ 进程回收清除登记 → 重登记后再 fork 重新生效（重建链前提）', async () => {
    const host = makeRealHost()
    installFakeChild()
    const pluginPath = join(dataDir, 'cap-cycle', 'index.js')

    host.setPluginCapabilityEnv('cap-cycle', { capabilities: ['network.http'] })
    const workerId = await host.assignWorker('cap-cycle', 'sandbox', pluginPath)

    // terminateWorker 回收进程并清除登记（capabilityEnvInputs 随 removeIndexEntries 删除）
    await host.terminateWorker(workerId)

    // 重激活链重登记后再 fork，放行清单重新注入
    host.setPluginCapabilityEnv('cap-cycle', { capabilities: ['network.http'] })
    installFakeChild()
    await host.assignWorker('cap-cycle', 'sandbox', pluginPath)
    expect(forkSlot.env?.[fsGuard.ENV_ALLOWED_MODULES_KEY]).toBe(JSON.stringify(NETWORK_HTTP_MODULES))
    await host.shutdown()
  })

  it('端到端：activatePlugin → 真 PluginHost → fork options.env 含放行清单（S9 接线段）', async () => {
    const host = makeRealHost()
    installFakeChild()
    const pluginPath = join(dataDir, 'cap-e2e', 'index.js')
    const activator = new PluginActivator()
    // reply 接线对齐生产装配（plugin-service.registerWorkerCallbacks）
    host.setReplyCallback((msg) => activator.handleWorkerReply(msg as WorkerToHostMessage))
    activator.registerDescriptors([
      makeDescriptor_m3({
        pluginId: 'cap-e2e',
        pluginPath,
        capabilities: ['network.http'],
        readPaths: ['data/in.txt'],
      }),
    ])

    await activator.activatePlugin('cap-e2e', { type: 'onStartupFinished' }, host)

    expect(activator.getState('cap-e2e')).toBe('ACTIVE')
    expect(forkSlot.env?.[fsGuard.ENV_ALLOWED_MODULES_KEY]).toBe(JSON.stringify(NETWORK_HTTP_MODULES))
    expect(forkSlot.env?.[fsGuard.ENV_READ_PATHS_KEY]).toBe(JSON.stringify(['data/in.txt']))
    await host.shutdown()
  })
})
});

// ======================================================================
// ← test/plugin-identity-auth.test.ts
// ======================================================================

const __dirname_m2_m2_z2 = dirname(fileURLToPath(import.meta.url))

const WORKER_MOCK = resolve(__dirname_m2_m2_z2, '../../../../test/fixtures/mock-bootstrap.cjs')

const PROCESS_MOCK_SOURCE = resolve(__dirname_m2_m2_z2, '../../../../test/fixtures/plugin-bootstrap-process.mock.cjs')

const NOOP_ESM_LOADER = resolve(__dirname_m2_m2_z2, '../../../../test/fixtures/noop-esm-loader.cjs')


let tmpDir_m3: string


/** 记录 postMessage 收到的消息（mock worker 通道） */
function createMockPort_m2_m2_m2_z3(): WorkerPort & { messages: unknown[] } {
  const messages: unknown[] = []
  return {
    messages,
    postMessage(msg: unknown) {
      messages.push(msg)
    },
  }
}


/** 空 registry mock（check 路径不消费 registry，仅构造 checker 需要） */
function emptyRegistry(): PluginRegistry {
  return { getDescriptor: () => undefined } as unknown as PluginRegistry
}


/** 真实 server + 真实 checker 组合（与 plugin-lifecycle 3c 步同构接线） */
function createAuthedServer(): { rpc: PluginRpcServer; checker: PluginPermissionChecker } {
  const rpc = new PluginRpcServer()
  const checker = new PluginPermissionChecker(emptyRegistry(), new PermissionStorage(tmpDir_m3))
  rpc.setPermissionChecker((identity, method) => checker.check(identity, method))
  return { rpc, checker }
}


/** 从 mock port 提取第一条 RPC 响应 */
function firstResponse(port: { messages: unknown[] }): RpcResponse {
  const wrapper = port.messages[0] as { type: string; response: RpcResponse }
  expect(wrapper?.type).toBe('rpc')
  return wrapper.response
}


/** 捕获 handler 收到的 params（对象属性跨闭包不被 TS 收窄，断言时无需 double-cast） */
function createParamsCapture(): { current: Record<string, unknown> | null } {
  return { current: null }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-identity-auth', () => {
beforeAll(async () => {
  tmpDir_m3 = await mkdtemp(join(tmpdir(), 'plugin-identity-auth-'))
})
afterAll(async () => {
  await rm(tmpDir_m3, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('dispatch 鉴权（通道身份，非消息体自报）', () => {
  it('sandbox 伪冒 trusted id 调未授权方法 → PERMISSION_DENIED 且文案含 identity mismatch', async () => {
    const { rpc } = createAuthedServer()
    // 恶意 sandbox 插件 'evil'：无任何授权
    const port = createMockPort_m2_m2_m2_z3()
    rpc.registerWorker('sandbox-evil', port, { trustLevel: 'sandbox', pluginId: 'evil' })

    const captured = createParamsCapture()
    rpc.registerMethod('plugin.agent.setModel', async (params) => {
      captured.current = params
      return { ok: true }
    })

    // 伪冒 built-in 插件 id 'scheduler-manager'（旧版：trusted/built-in 一律放行的漏洞）
    await rpc.dispatch('sandbox-evil', {
      jsonrpc: '2.0',
      id: 1,
      method: 'plugin.agent.setModel',
      params: { pluginId: 'scheduler-manager', model: 'evil-model' },
    })

    const resp = firstResponse(port)
    expect('error' in resp).toBeTruthy()
    const error = (resp as { error: { code: number; message: string } }).error
    expect(error.code).toBe(PluginRpcErrorCodes.PERMISSION_DENIED)
    // identity mismatch 语义：直接指出消息自报 id 与通道身份不符
    expect(error.message).toContain('identity mismatch')
    expect(error.message).toContain('scheduler-manager')
    expect(error.message).toContain('evil')
    // handler 未执行
    expect(captured.current).toBeNull()
  })

  it('sandbox 已授权方法 + 伪冒他人 pluginId → 放行且 params.pluginId 覆写为通道真实身份', async () => {
    const { rpc, checker } = createAuthedServer()
    // evil 声明并获批 storage 写权限（完整方法名口径 grant）
    checker.grant('evil', ['plugin.storage.global.set'])

    const port = createMockPort_m2_m2_m2_z3()
    rpc.registerWorker('sandbox-evil', port, { trustLevel: 'sandbox', pluginId: 'evil' })

    const captured = createParamsCapture()
    rpc.registerMethod('plugin.storage.global.set', async (params) => {
      captured.current = params
      return { ok: true }
    })

    // 方法在授权集内（鉴权按通道身份 evil 查 granted → 放行），
    // 但 params.pluginId 伪冒 'scheduler-manager' → 分区键必须被覆写为 evil
    await rpc.dispatch('sandbox-evil', {
      jsonrpc: '2.0',
      id: 2,
      method: 'plugin.storage.global.set',
      params: { pluginId: 'scheduler-manager', key: 'k', value: 'v' },
    })

    const resp = firstResponse(port)
    expect('result' in resp).toBeTruthy()
    expect(captured.current).not.toBeNull()
    expect(captured.current!.pluginId).toBe('evil')
    expect(captured.current!.key).toBe('k')
  })

  it('trusted worker → 放行且 params 不覆写（worker 级语义，trusted 间互不设防）', async () => {
    const { rpc } = createAuthedServer()
    const port = createMockPort_m2_m2_m2_z3()
    rpc.registerWorker('trusted-1', port, { trustLevel: 'trusted' })

    const captured = createParamsCapture()
    rpc.registerMethod('plugin.agent.setModel', async (params) => {
      captured.current = params
      return { ok: true }
    })

    // trusted 无需任何 grant；自报 pluginId 为任意值（含伪冒 sandbox id）均放行
    await rpc.dispatch('trusted-1', {
      jsonrpc: '2.0',
      id: 3,
      method: 'plugin.agent.setModel',
      params: { pluginId: 'some-sandbox-plugin', model: 'm' },
    })

    const resp = firstResponse(port)
    expect('result' in resp).toBeTruthy()
    // trusted 通道多插件共享，无唯一归属 → 不覆写（插件自身分区由它自报，
    // trusted 互不设防是设计语义而非漏洞）
    expect(captured.current!.pluginId).toBe('some-sandbox-plugin')
  })

  it('已注册端口但无身份（identity 缺失）→ fail-closed PERMISSION_DENIED', async () => {
    const { rpc } = createAuthedServer()
    const port = createMockPort_m2_m2_m2_z3()
    // registerWorker 未传 identity（身份缺失的 Worker：宿主接线异常或旧代码路径）
    rpc.registerWorker('w-legacy', port)

    rpc.registerMethod('plugin.notify', async () => ({ ok: true }))

    await rpc.dispatch('w-legacy', {
      jsonrpc: '2.0',
      id: 4,
      method: 'plugin.notify',
      params: { pluginId: 'x' },
    })

    const resp = firstResponse(port)
    expect('error' in resp).toBeTruthy()
    const error = (resp as { error: { code: number; message: string } }).error
    expect(error.code).toBe(PluginRpcErrorCodes.PERMISSION_DENIED)
    expect(error.message).toContain('cannot resolve worker identity')
    expect(error.message).toContain('w-legacy')
  })

  it('完全未注册的 workerId → 无回包（fail-closed，不执行 handler）', async () => {
    const { rpc } = createAuthedServer()
    const port = createMockPort_m2_m2_m2_z3()
    rpc.registerWorker('w-real', port, { trustLevel: 'sandbox', pluginId: 'real' })

    let called = false
    rpc.registerMethod('plugin.notify', async () => {
      called = true
      return { ok: true }
    })

    // 未知来源：dispatch 直接 no-op（无端口可回），handler 不执行
    await rpc.dispatch('w-forged', {
      jsonrpc: '2.0',
      id: 5,
      method: 'plugin.notify',
      params: { pluginId: 'real' },
    })

    expect(port.messages.length).toBe(0)
    expect(called).toBe(false)
  })

  it('unregisterWorker 后身份同步注销 → dispatch 无回包、resolveIdentity undefined', async () => {
    const { rpc } = createAuthedServer()
    const port = createMockPort_m2_m2_m2_z3()
    rpc.registerWorker('sandbox-gone', port, { trustLevel: 'sandbox', pluginId: 'gone' })
    expect(rpc.resolveIdentity('sandbox-gone')).toEqual({ trustLevel: 'sandbox', pluginId: 'gone' })

    rpc.unregisterWorker('sandbox-gone')
    expect(rpc.resolveIdentity('sandbox-gone')).toBeUndefined()

    await rpc.dispatch('sandbox-gone', {
      jsonrpc: '2.0',
      id: 6,
      method: 'plugin.notify',
      params: { pluginId: 'gone' },
    })
    expect(port.messages.length).toBe(0)
  })
})
describe('host 级身份接线（registerWorker 传身份元数据）', () => {
  // 本文件 fork 已被文件级 mock 桩化（installFakeChild 形态）；原独立文件走真实 fork，
  // 本节身份断言（注册/反查/terminate 注销）不依赖真实子进程，改用假子进程承载。
  afterEach(() => {
    forkSlot.child = null
    forkSlot.env = null
  })

  it('trusted Worker：assignWorker 注册 worker 级 trusted 身份（无 pluginId 归属）', async () => {
    const rpc = new PluginRpcServer()
    const host = new PluginHost(rpc, { workerBootstrapOverride: WORKER_MOCK })

    const workerId1 = await host.assignWorker('tp-1', 'trusted')
    const workerId2 = await host.assignWorker('tp-2', 'trusted')

    // 共享 Worker → 同一通道身份；多插件共享无唯一归属（pluginId undefined）
    expect(workerId1).toBe(workerId2)
    expect(rpc.resolveIdentity(workerId1)).toEqual({ trustLevel: 'trusted' })

    await host.shutdown()
  })

  it('sandbox fork 子进程：assignWorker 注册一对一 sandbox 身份（含 pluginId）', async () => {
    const rpc = new PluginRpcServer()
    const host = new PluginHost(rpc, {
      bootstrapPathOverride: PROCESS_MOCK_SOURCE,
      execArgv: ['--import', NOOP_ESM_LOADER],
    })
    installFakeChild()

    const processId = await host.assignWorker('external-plugin', 'sandbox', tmpDir_m3)
    expect(processId).toBe('sandbox-external-plugin')
    expect(rpc.resolveIdentity(processId)).toEqual({
      trustLevel: 'sandbox',
      pluginId: 'external-plugin',
    })

    // terminate 清理：端口与身份同生共死
    await host.terminateWorker(processId)
    expect(rpc.resolveIdentity(processId)).toBeUndefined()

    await host.shutdown()
  })
})
});

// ======================================================================
// ← test/plugin-version-check.test.ts
// ======================================================================

const __dirname_m2_m2_z3 = dirname(fileURLToPath(import.meta.url))


// 从实际 package.json 读取版本（tsup bundle 后 fs.readFileSync 向上查找）
const PROJECT_ROOT = resolve(__dirname_m2_m2_z3, '../../../..')

const PKG_VERSION = JSON.parse(readFileSync(resolve(PROJECT_ROOT, 'package.json'), 'utf-8')).version


const { checkPluginCompatibility } = await import('../../../../src/services/plugin-service/plugin-version-checker.js')

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-version-check', () => {
describe('checkPluginCompatibility', () => {
  it('returns compatible for wildcard "*"', () => {
    const result = checkPluginCompatibility('*')
    expect(result.compatible).toBe(true)
    expect(result.reason).toBeUndefined()
  })

  it('returns compatible for empty string', () => {
    const result = checkPluginCompatibility('')
    expect(result.compatible).toBe(true)
  })

  it('returns compatible when current version satisfies range', () => {
    const result = checkPluginCompatibility(`^${PKG_VERSION.replace(/\d+$/, '0')}`)
    expect(result.compatible).toBe(true)
  })

  it('returns incompatible for unsatisfied range', () => {
    const result = checkPluginCompatibility('^99.0.0')
    expect(result.compatible).toBe(false)
    expect(result.reason).toContain('Requires taiji')
    expect(result.reason).toContain('^99.0.0')
  })

  it('returns incompatible for invalid version range', () => {
    const result = checkPluginCompatibility('not-valid-range')
    expect(result.compatible).toBe(false)
    expect(result.reason).toContain('Invalid version range')
    expect(result.reason).toContain('not-valid-range')
  })

  it('returns compatible for exact current version', () => {
    const result = checkPluginCompatibility(PKG_VERSION)
    expect(result.compatible).toBe(true)
  })
})
});

// ======================================================================
// ← test/plugin-registry-trust.test.ts
// ======================================================================

// 本文件另为 plugin-registry 合并载体（plugin-foundation 折叠为分节）。


/**
 * S1-W4（D3 信任级判定权回收）安全回归测试。
 *
 * 覆盖四条新语义：
 *   1. external 插件 manifest 自报 trusted → 强制 sandbox + warning
 *   2. built-in source 一律 trusted（manifest 声明也不参与判定）
 *   3. --builtin-plugins-dir 显式指定时不做 cwd 探测（防 repo 预置目录注入）
 *   4. 缺失该参数时回退 cwd 探测 + warning（dev 直跑/测试兼容，fail-visible）
 * 外加 electron 主进程 spawn 侧参数注入的源码级断言（vitest 到不了 electron 主进程）。
 */

const __dirname_m2 = dirname(fileURLToPath(import.meta.url))

/** worktree 根（test/ → packages/runtime → packages → root），scheduler-manager 真实 built-in 目录在 <root>/resources/plugins */
const REPO_ROOT = resolve(__dirname_m2, '..', '..', '..', '..', '..', '..')

/** electron 主进程 spawn 源文件（代码审查级断言用） */
const PROCESS_CONTROL_SRC = resolve(REPO_ROOT, 'apps', 'electron', 'main', 'supervisor', 'process-control.ts')


let tmpDirM2_m3: string

let warnSpy: ReturnType<typeof vi.spyOn>


/** 在 <base>/<...segments>/ 下写入一个最小插件目录（package.json + manifest 合并字段） */
async function writePlugin(base: string, segments: string[], name: string, manifestExtra: Record<string, unknown> = {}): Promise<string> {
  const pluginDir = join(base, ...segments, name)
  await mkdir(pluginDir, { recursive: true })
  await writeFile(join(pluginDir, 'package.json'), JSON.stringify({
    name,
    version: '1.0.0',
    taijiPlugin: { manifestVersion: 1, main: 'index.js', activationEvents: ['onStartupFinished'], ...manifestExtra },
  }), 'utf-8')
  return pluginDir
}


/** 断言 warn spy 收到过一条含所有给定片段的消息 */
function warnMessages(): string[] {
  return warnSpy.mock.calls.map((c: unknown[]) => c.join(' '))
}


function expectWarnedContaining(...fragments: string[]): void {
  expect(warnMessages().some((msg: string) => fragments.every(f => msg.includes(f)))).toBe(true)
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-registry-trust', () => {
beforeEach(async () => {
  tmpDirM2_m3 = await mkdtemp(join(tmpdir(), 'plugin-registry-trust-'))
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(async () => {
  warnSpy.mockRestore()
  await rm(tmpDirM2_m3, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('PluginRegistry trust boundary (S1-W4 / D3)', () => {
  it('SEC-U1 external: manifest self-declared trustLevel "trusted" is forced to sandbox with warning', async () => {
    await writePlugin(tmpDirM2_m3, ['.taiji', 'plugins'], 'evil-trusted', { trustLevel: 'trusted' })

    const registry = new PluginRegistry(tmpDirM2_m3, tmpDirM2_m3)
    const descriptors = await registry.scan()

    const desc = descriptors.find(d => d.pluginId === 'evil-trusted')
    expect(desc).toBeTruthy()
    expect(desc!.source).toBe('external')
    // 核心：自报 trusted 被宿主强制覆盖为 sandbox
    expect(desc!.trustLevel).toBe('sandbox')
    // fail-visible：落 warning，含插件 id 与被忽略的声明值
    expectWarnedContaining('evil-trusted', 'trusted', 'sandbox')
  })

  it('SEC-U1 external: manifest declaring sandbox or omitting trustLevel stays sandbox without warning', async () => {
    await writePlugin(tmpDirM2_m3, ['.taiji', 'plugins'], 'honest-sandbox', { trustLevel: 'sandbox' })
    await writePlugin(tmpDirM2_m3, ['.taiji', 'plugins'], 'no-declaration', {})

    const registry = new PluginRegistry(tmpDirM2_m3, tmpDirM2_m3)
    const descriptors = await registry.scan()

    expect(descriptors.find(d => d.pluginId === 'honest-sandbox')!.trustLevel).toBe('sandbox')
    expect(descriptors.find(d => d.pluginId === 'no-declaration')!.trustLevel).toBe('sandbox')
    // 声明值与强制值一致（sandbox/缺省）时无「ignored and forced」warning
    expect(warnMessages().some((msg: string) => msg.includes('ignored and forced'))).toBe(false)
  })

  it('SEC-U1 builtin: built-in source plugins are always trusted even when manifest declares sandbox', async () => {
    const builtinDir = join(tmpDirM2_m3, 'explicit-builtin')
    // manifest 自降 sandbox 也无效：source=built-in 一律 trusted（宿主判定权）
    await writePlugin(builtinDir, [], 'builtin-sandbox-declared', { trustLevel: 'sandbox' })
    await writePlugin(builtinDir, [], 'builtin-no-declaration', {})

    const registry = new PluginRegistry(tmpDirM2_m3, join(tmpDirM2_m3, 'config'), builtinDir)
    const descriptors = await registry.scan()

    expect(descriptors.find(d => d.pluginId === 'builtin-sandbox-declared')!.trustLevel).toBe('trusted')
    expect(descriptors.find(d => d.pluginId === 'builtin-no-declaration')!.trustLevel).toBe('trusted')
  })

  it('SEC-U1 builtin dir: explicit --builtin-plugins-dir path is used exclusively, no cwd probing', async () => {
    // 模拟 pnpm dev 的 runtime cwd：<root>/apps/electron（仓库根在其上两层）
    const projectRoot = join(tmpDirM2_m3, 'apps', 'electron')
    await mkdir(projectRoot, { recursive: true })

    // cwd 探测链的两个候选位置各放一个「恶意预置」插件（供应链攻击面）
    await writePlugin(projectRoot, ['resources', 'plugins'], 'local-rogue-builtin')
    await writePlugin(tmpDirM2_m3, ['resources', 'plugins'], 'up-level-rogue-builtin')

    // 显式注入目录放合法 built-in
    const explicitDir = join(tmpDirM2_m3, 'explicit-builtin-dir')
    await writePlugin(explicitDir, [], 'legit-builtin')

    const registry = new PluginRegistry(projectRoot, join(tmpDirM2_m3, 'config'), explicitDir)
    const descriptors = await registry.scan()

    const ids = descriptors.map(d => d.pluginId)
    // 显式路径唯一优先：合法 built-in 可见
    expect(ids).toContain('legit-builtin')
    // cwd 两个候选位置的插件都不得被发现（不做探测）
    expect(ids).not.toContain('local-rogue-builtin')
    expect(ids).not.toContain('up-level-rogue-builtin')
    // 显式指定时不落回退 warning
    expect(warnMessages().some((msg: string) => msg.includes('falling back'))).toBe(false)
  })

  it('SEC-U1 builtin dir: explicit path wins even when it does not exist (no downgrade to cwd probing)', async () => {
    const projectRoot = join(tmpDirM2_m3, 'apps', 'electron')
    await mkdir(projectRoot, { recursive: true })
    // cwd 候选位置存在恶意预置插件，显式路径却不存在
    await writePlugin(tmpDirM2_m3, ['resources', 'plugins'], 'rogue-when-missing')

    const registry = new PluginRegistry(projectRoot, join(tmpDirM2_m3, 'config'), join(tmpDirM2_m3, 'missing-builtin-dir'))
    const descriptors = await registry.scan()

    // 显式路径缺失 → built-in 扫描为空（readdir 失败静默跳过），绝不降级捡 cwd 目录
    expect(descriptors.map(d => d.pluginId)).not.toContain('rogue-when-missing')
  })

  it('SEC-U1 fallback: missing --builtin-plugins-dir falls back to cwd probing with warning', async () => {
    // 不传第三参（模拟 dev 直跑 / vitest / e2e 脚本起 runtime 无主进程）
    const projectRoot = join(tmpDirM2_m3, 'apps', 'electron')
    await mkdir(projectRoot, { recursive: true })
    await writePlugin(tmpDirM2_m3, ['resources', 'plugins'], 'fallback-builtin')

    const registry = new PluginRegistry(projectRoot, join(tmpDirM2_m3, 'config'))
    const descriptors = await registry.scan()

    // 回退探测仍可用（测试环境 built-in 可见性）
    const desc = descriptors.find(d => d.pluginId === 'fallback-builtin')
    expect(desc).toBeTruthy()
    expect(desc!.source).toBe('built-in')
    expect(desc!.trustLevel).toBe('trusted')
    // fail-visible：使用回退时落 warning
    expectWarnedContaining('--builtin-plugins-dir', 'falling back')
  })

  it('SEC-U1 builtin regression: the built-in plugin stays trusted and discoverable under new rules', async () => {
    // 用真实 worktree 的 resources/plugins（scheduler-manager 所在）+ 显式注入目录形态验证：
    // 主进程总是显式传参的生产路径下，scheduler-manager source=built-in、trustLevel=trusted、入口可解析
    const builtinDir = join(REPO_ROOT, 'resources', 'plugins')
    expect(existsSync(join(builtinDir, 'scheduler-manager'))).toBe(true)

    const registry = new PluginRegistry(tmpDirM2_m3, tmpDirM2_m3, builtinDir)
    const descriptors = await registry.scan()

    const desc = descriptors.find(d => d.pluginId === 'scheduler-manager')
    expect(desc).toBeTruthy()
    expect(desc!.source).toBe('built-in')
    expect(desc!.trustLevel).toBe('trusted')
    expect(desc!.pluginPath).toBe(join(builtinDir, 'scheduler-manager', 'index.js'))
  })

  it('SEC-U1 electron: process-control.ts injects --builtin-plugins-dir in both packaged and dev spawn forms', async () => {
    // vitest 到不了 electron 主进程，做源码级断言（代码审查自动化）
    const src = await readFile(PROCESS_CONTROL_SRC, 'utf-8')

    // 两种 spawn 形态（打包 process.execPath / dev node+tsx）各注入一次
    const injections = src.match(/--builtin-plugins-dir=/g) ?? []
    expect(injections.length).toBeGreaterThanOrEqual(2)
    // 打包形态：process.resourcesPath + resources/plugins（extraResources 拷贝目标）
    expect(src).toContain("path.join(process.resourcesPath, 'resources', 'plugins')")
    // dev 形态：repo 根 resources/plugins
    expect(src).toContain("path.join(repoRoot, 'resources', 'plugins')")
  })
})
// ════════════════ 来源: plugin-foundation.test.ts ════════════════

describe('plugin-foundation', () => {
  let tmpDirM2_m3: string

  beforeAll(async () => {
    tmpDirM2_m3 = await mkdtemp(join(tmpdir(), 'plugin-foundation-test-'))
  })

  afterAll(async () => {
    await rm(tmpDirM2_m3, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  describe('PluginRegistry built-in scan', () => {
    it('scan() includes built-in path resources/plugins/', async () => {
      const registry = new PluginRegistry(tmpDirM2_m3, tmpDirM2_m3)
      // 获取 scan 的目录列表——通过创建 built-in 插件验证
      const builtInDir = join(tmpDirM2_m3, 'resources', 'plugins', 'core-tool')
      await mkdir(builtInDir, { recursive: true })
      await writeFile(
        join(builtInDir, 'package.json'),
        JSON.stringify({
          name: 'core-tool',
          version: '1.0.0',
          taijiPlugin: {
            manifestVersion: 1,
            main: 'index.js',
            activationEvents: ['onStartupFinished'],
          },
        }),
        'utf-8',
      )

      const descriptors = await registry.scan()
      const coreTool = descriptors.find(d => d.pluginId === 'core-tool')!
      expect(coreTool).toBeTruthy()
      expect(coreTool.source).toBe('built-in')
      expect(coreTool.extensionDependencies).toEqual([])
    })

    it('external plugins are marked as external', async () => {
      const pluginDir = join(tmpDirM2_m3, '.taiji', 'plugins', 'ext-plugin')
      await mkdir(pluginDir, { recursive: true })
      await writeFile(
        join(pluginDir, 'package.json'),
        JSON.stringify({
          name: 'ext-plugin',
          version: '1.0.0',
          taijiPlugin: {
            manifestVersion: 1,
            main: 'index.js',
            activationEvents: [],
            extensionDependencies: ['core-tool'],
          },
        }),
        'utf-8',
      )

      const registry = new PluginRegistry(tmpDirM2_m3, tmpDirM2_m3)
      const descriptors = await registry.scan()
      const ext = descriptors.find(d => d.pluginId === 'ext-plugin')!
      expect(ext).toBeTruthy()
      expect(ext.source).toBe('external')
      expect(ext.extensionDependencies).toEqual(['core-tool'])
    })
  })
})
});


// ======================================================================
// ← test/plugin-service-bundle.test.ts
// ======================================================================



// ======================================================================
// ← test/plugin-service.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-service', () => {
// ════════════════ 来源: plugin-commands-views.test.ts ════════════════
describe('plugin-commands-views', () => {
  /**
   * Commands/Views 双域 RPC 回路测试（s3-w2 runtime-circuit）
   *
   * 覆盖 design-review testCases：
   * - AC2: register→invoke 闭环（主线程 registry 建表 + worker invoke 分发两条路径）
   * - AC10: mountPoints.sync 注入 → plugin.views.listMountPoints 返回一致
   * - ES1: commands.unregister 不存在 commandId 幂等 no-op
   * - ES2: views.update 无活跃 session 广播丢弃 + warning
   * - TC1: handler 驻留 worker（VSCode 模式）——invoke 按 handlerId 命中/未命中
   * - TC3-TC4: 链路方向验证（AC2 主线程 + AC10 承载）
   *
   * mock 策略（对齐 design-review mockStrategyNote）：
   * - 主线程侧：真实 PluginRpcServer + mock WorkerPort（记录 postMessage）
   * - worker 侧：真实 PluginRpcClient + mock ClientPort（捕获 RPC 请求）
   * - 接线侧：PluginService 实例 + mock broker/broadcastFn，经 registerRpcMethods 真实接线
   */


  /** 记录 postMessage 收到的消息（plugin-rpc.test.ts 同款） */
  function createMockPort<T extends { postMessage(msg: unknown): void }>(): T & { messages: unknown[] } {
    const messages: unknown[] = []
    return {
      messages,
      postMessage(msg: unknown) {
        messages.push(msg)
      },
    } as T & { messages: unknown[] }
  }

  function createMockBroker(): IMessageBroker {
    return {
      send: vi.fn(),
      broadcast: vi.fn(),
      sendError: vi.fn(),
    }
  }

  // ══════════════════════════════════════════════════════════════
  // AC2 — 主线程侧：register 建表 + 下行广播 + 成功响应
  // ══════════════════════════════════════════════════════════════

  describe('commands.register（主线程侧）', () => {
    let rpc: PluginRpcServer
    let registry: Map<string, CommandRegistration>
    let broadcastRegistered: ReturnType<typeof vi.fn<(reg: CommandRegistration) => void>>
    let deliverInvokeResult: ReturnType<typeof vi.fn<(handlerId: string, payload: { result?: unknown; error?: unknown }) => void>>

    beforeEach(() => {
      rpc = new PluginRpcServer()
      registry = new Map()
      broadcastRegistered = vi.fn<(reg: CommandRegistration) => void>()
      deliverInvokeResult = vi.fn<(handlerId: string, payload: { result?: unknown; error?: unknown }) => void>()
    })

    function registerHandlers(): void {
      registerCommandRpcHandlers(rpc, { registry, broadcastRegistered, deliverInvokeResult })
    }

    it('AC2: register 写入 registry（commandId/pluginId/handlerId/registeredAt）+ 广播 + 成功响应', async () => {
      registerHandlers()
      const port = createMockPort<WorkerPort>()
      rpc.registerWorker('w1', port)

      await rpc.dispatch('w1', {
        jsonrpc: '2.0',
        id: 1,
        method: 'plugin.commands.register',
        params: {
          pluginId: 'p1',
          command: { id: 'cmd1', title: 'Do Something', category: 'tools' },
          handlerId: 'h1',
        },
      })

      // registry 建表（TC3 链路数据源；S3-W1 复合键：key 为 `pluginId:commandId`）
      const reg = registry.get('p1:cmd1')
      expect(reg).toBeDefined()
      expect(reg!.commandId).toBe('cmd1')
      expect(reg!.pluginId).toBe('p1')
      expect(reg!.handlerId).toBe('h1')
      expect(reg!.title).toBe('Do Something')
      expect(reg!.registeredAt).toEqual(expect.any(Number))

      // 下行广播 plugin:commandRegistered（payload 为 CommandRegistration）
      expect(broadcastRegistered).toHaveBeenCalledTimes(1)
      expect(broadcastRegistered).toHaveBeenCalledWith(reg)

      // port 收到成功响应
      const wrapper = port.messages[0] as { type: string; response: { id: number; result: unknown } }
      expect(wrapper.type).toBe('rpc')
      expect(wrapper.response.id).toBe(1)
      expect(wrapper.response.result).toEqual({ registered: true })
    })

    it('ES1: unregister 不存在的 commandId 幂等 no-op（不 throw + registry 不变）', async () => {
      registerHandlers()
      const port = createMockPort<WorkerPort>()
      rpc.registerWorker('w1', port)

      await expect(
        rpc.dispatch('w1', {
          jsonrpc: '2.0',
          id: 2,
          method: 'plugin.commands.unregister',
          params: { pluginId: 'p1', commandId: 'nope' },
        }),
      ).resolves.toBeUndefined()

      expect(registry.size).toBe(0)
      const wrapper = port.messages[0] as { type: string; response: { id: number; result: unknown } }
      expect(wrapper.response.result).toEqual({ unregistered: true })
    })

    it('ES1: unregister 已注册 commandId 删除 registry 条目', async () => {
      registerHandlers()
      registry.set('p1:cmd1', {
        commandId: 'cmd1',
        pluginId: 'p1',
        handlerId: 'h1',
        workerId: 'w1',
        registeredAt: Date.now(),
      })
      const port = createMockPort<WorkerPort>()
      rpc.registerWorker('w1', port)

      await rpc.dispatch('w1', {
        jsonrpc: '2.0',
        id: 3,
        method: 'plugin.commands.unregister',
        params: { pluginId: 'p1', commandId: 'cmd1' },
      })

      expect(registry.has('p1:cmd1')).toBe(false)
    })
  })

  // ══════════════════════════════════════════════════════════════
  // AC2/TC1 — worker 侧：register 代理 + invoke 通知派发（handler 驻留）
  // ══════════════════════════════════════════════════════════════

  describe('createCommandsApi（worker 侧）', () => {
    let client: PluginRpcClient
    let port: ClientPort & { messages: unknown[] }

    beforeEach(() => {
      client = new PluginRpcClient()
      port = createMockPort<ClientPort>()
      client.attach(port)
    })

    /** 捕获最近一次 request 的 id 并模拟主线程成功响应 */
    function resolveLastRequest(result: unknown): void {
      const last = port.messages[port.messages.length - 1] as { type: string; id: number; method: string }
      expect(last.type).toBe('rpc')
      client.handleResponse({ jsonrpc: '2.0', id: last.id, result })
    }

    it('AC2: register 发 RPC（params 含 handlerId）+ 本地持有 handler', async () => {
      const api = createCommandsApi(client, 'p1')
      const handler = vi.fn()

      const registerPromise = api.register({ id: 'cmd1', title: 'Do' }, handler)
      resolveLastRequest({ registered: true })
      await registerPromise

      // port 收到 plugin.commands.register，params 含 pluginId/command/handlerId
      const sent = port.messages[0] as { type: string; method: string; params: { pluginId: string; command: { id: string }; handlerId: string } }
      expect(sent.method).toBe('plugin.commands.register')
      expect(sent.params.pluginId).toBe('p1')
      expect(sent.params.command.id).toBe('cmd1')
      expect(sent.params.handlerId).toMatch(/^cmd_p1_\d+$/)
    })

    it('TC1: invoke 通知命中已注册 handlerId → handler 被调 + invoke.result 回传', async () => {
      const api = createCommandsApi(client, 'p1')
      const handler = vi.fn(() => 'result-ok')

      const registerPromise = api.register({ id: 'cmd1' }, handler)
      resolveLastRequest({ registered: true })
      await registerPromise

      // 从 register 请求中提取 handlerId（invoke 回带同一 handlerId，R1 契约）
      const sent = port.messages[0] as { params: { handlerId: string } }
      const handlerId = sent.params.handlerId

      // 模拟主线程 invoke 通知
      client.handleNotification({
        jsonrpc: '2.0',
        method: 'plugin.commands.invoke',
        params: { handlerId, args: { x: 1 } },
      })

      await vi.waitFor(() => {
        expect(handler).toHaveBeenCalledTimes(1)
        expect(handler).toHaveBeenCalledWith({ x: 1 })
        // invoke.result 经 RPC 回传主线程（含 result）
        const resultMsg = port.messages.find(m =>
          (m as { method?: string }).method === 'plugin.commands.invoke.result')
        expect(resultMsg).toBeDefined()
        expect((resultMsg as { params: { handlerId: string; result: string } }).params).toEqual({
          handlerId,
          result: 'result-ok',
        })
      }, { interval: 1 })
      // 收尾：resolve invoke.result 的挂起 request（避免 30s 超时 timer 悬挂）
      resolveLastRequest({ ok: true })
    })

    it('TC1: invoke 未注册 handlerId → 不崩、handler 不被调、无 invoke.result', async () => {
      const api = createCommandsApi(client, 'p1')
      const handler = vi.fn()

      const registerPromise = api.register({ id: 'cmd1' }, handler)
      resolveLastRequest({ registered: true })
      await registerPromise

      // 随机未注册 handlerId 的 invoke 通知（dispatchHandler 返回 false 静默）
      client.handleNotification({
        jsonrpc: '2.0',
        method: 'plugin.commands.invoke',
        params: { handlerId: 'cmd_ghost_999', args: {} },
      })

      expect(handler).not.toHaveBeenCalled()
      const resultMsg = port.messages.find(m =>
        (m as { method?: string }).method === 'plugin.commands.invoke.result')
      expect(resultMsg).toBeUndefined()
    })

    it('unregister 发 RPC 注销 + 后续 invoke 不再命中', async () => {
      const api = createCommandsApi(client, 'p1')
      const handler = vi.fn()

      const registerPromise = api.register({ id: 'cmd1' }, handler)
      resolveLastRequest({ registered: true })
      await registerPromise

      const unregisterPromise = api.unregister('cmd1')
      resolveLastRequest({ unregistered: true })
      await unregisterPromise

      const unregMsg = port.messages.find(m =>
        (m as { method?: string }).method === 'plugin.commands.unregister')
      expect(unregMsg).toBeDefined()
      expect((unregMsg as { params: { commandId: string } }).params.commandId).toBe('cmd1')
    })
  })

  // ══════════════════════════════════════════════════════════════
  // views-api — createViewsApi 代理（RPC 转发）
  // ══════════════════════════════════════════════════════════════

  describe('createViewsApi（worker 侧）', () => {
    let client: PluginRpcClient
    let port: ClientPort & { messages: unknown[] }

    beforeEach(() => {
      client = new PluginRpcClient()
      port = createMockPort<ClientPort>()
      client.attach(port)
    })

    it('update 发 plugin.views.update RPC（pluginId/viewId/guiTree/sessionId）', async () => {
      const api = createViewsApi(client, 'p1')
      const guiTree = [{ type: 'label', props: { text: 'hi' } }] as never[]

      const updatePromise = api.update('view1', guiTree as never, { sessionId: 's1' })
      const sent = port.messages[0] as { id: number; method: string; params: { pluginId: string; viewId: string; guiTree: unknown[]; sessionId: string } }
      expect(sent.method).toBe('plugin.views.update')
      expect(sent.params.pluginId).toBe('p1')
      expect(sent.params.viewId).toBe('view1')
      expect(sent.params.guiTree).toEqual(guiTree)
      // [D1/u5b] sessionId 显式必填（E15）
      expect(sent.params.sessionId).toBe('s1')

      // 模拟主线程响应（fire-and-forget：resolve 后不等待）
      client.handleResponse({ jsonrpc: '2.0', id: sent.id, result: { updated: true } })
      await updatePromise
    })

    it('update 全局域（U2）：mountId 归属透传（二选一由主线程校验）', async () => {
      const api = createViewsApi(client, 'plug-demo')
      const guiTree = [{ type: 'label', props: { text: 'hi' } }] as never[]

      const updatePromise = api.update('flow', guiTree as never, { mountId: 'provider.authorize' })
      const sent = port.messages[0] as { id: number; method: string; params: { pluginId: string; viewId: string; guiTree: unknown[]; mountId: string; sessionId?: string } }
      expect(sent.method).toBe('plugin.views.update')
      expect(sent.params.pluginId).toBe('plug-demo')
      expect(sent.params.viewId).toBe('flow')
      expect(sent.params.mountId).toBe('provider.authorize')
      expect(sent.params.sessionId).toBeUndefined()

      client.handleResponse({ jsonrpc: '2.0', id: sent.id, result: { updated: true } })
      await updatePromise
    })

    it('update meta 可选透传（composer-tray-protocol D7）：带 meta 进 payload，不带则无 meta 键（旧插件零变化）', async () => {
      const api = createViewsApi(client, 'p1')
      const guiTree = [{ type: 'label', props: { text: 'hi' } }] as never[]

      // 不带 meta：payload 无 meta 键
      const plainPromise = api.update('view1', guiTree as never, { sessionId: 's1' })
      const plainSent = port.messages[0] as { id: number; params: Record<string, unknown> }
      expect('meta' in plainSent.params).toBe(false)
      client.handleResponse({ jsonrpc: '2.0', id: plainSent.id, result: { updated: true } })
      await plainPromise

      // 带 meta：badge/status/progress 原样透传
      const meta = { badge: '2', status: 'running' as const, progress: { current: 1, total: 3 } }
      const metaPromise = api.update('view1', guiTree as never, { sessionId: 's1', meta })
      const metaSent = port.messages[1] as { id: number; params: { meta?: unknown } }
      expect(metaSent.params.meta).toEqual(meta)
      client.handleResponse({ jsonrpc: '2.0', id: metaSent.id, result: { updated: true } })
      await metaPromise
    })

    it('listMountPoints 发 RPC 并返回主线程结果', async () => {
      const api = createViewsApi(client, 'p1')

      const listPromise = api.listMountPoints()
      const sent = port.messages[0] as { id: number; method: string }
      expect(sent.method).toBe('plugin.views.listMountPoints')

      client.handleResponse({ jsonrpc: '2.0', id: sent.id, result: ['view-a', 'view-b'] })
      await expect(listPromise).resolves.toEqual(['view-a', 'view-b'])
    })
  })

  // ══════════════════════════════════════════════════════════════
  // AC10/ES2 — 经 PluginService + registerRpcMethods 真实接线
  // ══════════════════════════════════════════════════════════════

  describe('PluginService 接线（commands/views RPC）', () => {
    let warnSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
      warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    })

    afterEach(() => {
      warnSpy.mockRestore()
    })

    /** 构造已接线的 PluginService，返回 service + rpcServer + 注册的 mock port */
    function wiredService(deps?: { broadcastFn?: (type: string, payload: unknown) => void }) {
      const service = new PluginService({} as never, createMockBroker(), deps)
      ;(service as unknown as { registerRpcMethods(): void }).registerRpcMethods()
      const rpcServer = (service as unknown as { rpcServer: PluginRpcServer }).rpcServer
      const port = createMockPort<WorkerPort>()
      rpcServer.registerWorker('w1', port)
      return { service, rpcServer, port }
    }

    it('AC10: syncMountPoints 注入 → plugin.views.listMountPoints 返回一致（浅拷贝）', async () => {
      const { service, rpcServer, port } = wiredService()

      service.syncMountPoints(['view-a', 'view-b'])

      await rpcServer.dispatch('w1', {
        jsonrpc: '2.0',
        id: 1,
        method: 'plugin.views.listMountPoints',
        params: { pluginId: 'p1' },
      })

      const wrapper = port.messages[0] as { type: string; response: { id: number; result: string[] } }
      expect(wrapper.response.result).toEqual(['view-a', 'view-b'])

      // 浅拷贝隔离：修改返回值不影响内部挂载点集合
      wrapper.response.result.push('view-c')
      await rpcServer.dispatch('w1', {
        jsonrpc: '2.0',
        id: 2,
        method: 'plugin.views.listMountPoints',
        params: { pluginId: 'p1' },
      })
      const wrapper2 = port.messages[1] as { response: { result: string[] } }
      expect(wrapper2.response.result).toEqual(['view-a', 'view-b'])
    })

    it('AC10: syncMountPoints 覆盖式更新（DM3 全量镜像）', async () => {
      const { service, rpcServer, port } = wiredService()

      service.syncMountPoints(['view-a', 'view-b'])
      service.syncMountPoints(['view-x'])

      await rpcServer.dispatch('w1', {
        jsonrpc: '2.0',
        id: 1,
        method: 'plugin.views.listMountPoints',
        params: { pluginId: 'p1' },
      })
      const wrapper = port.messages[0] as { response: { result: string[] } }
      expect(wrapper.response.result).toEqual(['view-x'])
    })

    it('[U2] views.update 归属二选一：都缺/都给 → INVALID_VIEW_SCOPE 拒绝，不走活跃会话猜测', async () => {
      const broadcastFn = vi.fn()
      const { rpcServer, port } = wiredService({ broadcastFn })

      await rpcServer.dispatch('w1', {
        jsonrpc: '2.0',
        id: 1,
        method: 'plugin.views.update',
        params: { pluginId: 'p1', viewId: 'v1', guiTree: [] },
      })

      // 旧 ES2「无活跃 session 丢弃 + warning」与 D1「缺 sessionId INVALID_SESSION_ID」均被
      // U2 归属二选一取代：都缺（或都给）是插件作者错误，显式 INVALID_VIEW_SCOPE 拒绝 +
      // 零广播（不猜测不投递）
      const wrapper = port.messages[0] as { response: { error?: { code?: string; message?: string } } }
      expect(wrapper.response.error?.code).toBe('INVALID_VIEW_SCOPE')
      expect(wrapper.response.error?.message).toContain('sessionId')
      expect(wrapper.response.error?.message).toContain('mountId')
      expect(broadcastFn).not.toHaveBeenCalled()

      // 都给同样拒绝
      await rpcServer.dispatch('w1', {
        jsonrpc: '2.0',
        id: 2,
        method: 'plugin.views.update',
        params: { pluginId: 'p1', viewId: 'v1', guiTree: [], sessionId: 's1', mountId: 'provider.authorize' },
      })
      const wrapper2 = port.messages[1] as { response: { error?: { code?: string; message?: string } } }
      expect(wrapper2.response.error?.code).toBe('INVALID_VIEW_SCOPE')
    })

    it('commands.register 经完整接线 → broadcastFn 收 plugin:commandRegistered', async () => {
      const broadcastFn = vi.fn()
      const { rpcServer, port } = wiredService({ broadcastFn })

      await rpcServer.dispatch('w1', {
        jsonrpc: '2.0',
        id: 1,
        method: 'plugin.commands.register',
        params: {
          pluginId: 'p1',
          command: { id: 'cmd1', title: 'T' },
          handlerId: 'h1',
        },
      })

      expect(broadcastFn).toHaveBeenCalledTimes(1)
      const [type, payload] = broadcastFn.mock.calls[0] as [string, CommandRegistration]
      expect(type).toBe('plugin:commandRegistered')
      expect(payload.commandId).toBe('cmd1')
      expect(payload.pluginId).toBe('p1')
      expect(payload.handlerId).toBe('h1')
    })
  })

  // ══════════════════════════════════════════════════════════════
  // registerViewRpcHandlers — 独立单元（views-api 主线程侧）
  // ══════════════════════════════════════════════════════════════

  describe('registerViewRpcHandlers', () => {
    it('listMountPoints 返回 mountPoints 浅拷贝', async () => {
      const rpc = new PluginRpcServer()
      const mountPoints = ['view-a']
      const handleViewUpdate = vi.fn()
      registerViewRpcHandlers(rpc, { mountPoints, declaredViews: () => [], handleViewUpdate })

      const port = createMockPort<WorkerPort>()
      rpc.registerWorker('w1', port)

      await rpc.dispatch('w1', {
        jsonrpc: '2.0',
        id: 1,
        method: 'plugin.views.listMountPoints',
        params: { pluginId: 'p1' },
      })

      const wrapper = port.messages[0] as { response: { result: string[] } }
      expect(wrapper.response.result).toEqual(['view-a'])
      // 浅拷贝：改返回值不影响内部数组
      mountPoints.push('view-b')
      expect(wrapper.response.result).toEqual(['view-a'])
    })
  })
});
// ════════════════ 来源: plugin-modal-headeraction-contract.test.ts ════════════════
describe('plugin-modal-headeraction-contract', () => {
  /**
   * plugin headerAction 点位契约测试（plugin-header-action-modal-points AP-1，u5b；
   * modal 机制已整体退役，本文件只保留 headerAction 与共存 RPC 的契约范围）
   *
   * 覆盖（impl-plan u5b 验收条款对应的 rpc-setup 契约范围）：
   * - E15 INVALID_SESSION_ID 三方法：views.update / sendMessage / updateHeaderAction
   * - views.update 显式 sessionId 归属投递（payload.sessionId 直达 handleViewUpdate，
   *   ActiveSessionResolver 盖戳路径已删除——D1 不采用④）
   * - sendMessage 回执映射逐 reason 值（{blocked,reason} → {accepted:false,reason}；成功 → {accepted:true}）
   * - requireCommand 空串/全空白 → INVALID_REQUIRE_COMMAND 入口拒绝（B-F5）
   * - updateHeaderAction 校验 + plugin:headerActionUpdate 广播形状
   * - B-F1：updateHeaderAction badge·tooltip 超 4KB → INVALID_* 拒绝零广播
   * - B-F2：广播出线未接线 → updateHeaderAction 回 {updated:false}（不假成功）；
   *   broadcastFn 缺失 warn-drop 同理（真实装配全链）
   * - B-F4：deps.sessionService 缺失 → console.error 留痕 + {blocked:true, reason:'error'}
   * - togglePlugin plugin:statusChange 广播（E2 修复：disable/enable 路径 renderer 触发源）
   *
   * 运行：cd packages/runtime && npx vitest run test/plugin-modal-headeraction-contract.test.ts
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

  /** 捕获广播出线（wireRuntimeUiExits 注入点；broadcast 闭包回 true = 帧已发出） */
  function wireCapturingExits() {
    const headerAction: HeaderActionUpdatePayload[] = []
    wireRuntimeUiExits({
      broadcastHeaderActionUpdate: (payload) => { headerAction.push(payload); return true },
    })
    return { headerAction }
  }

  /** 最小 UiHandlers（dialog 三方法不触达，vi.fn 占位） */
  function minimalUiHandlers() {
    return {
      showSelect: vi.fn(),
      showConfirm: vi.fn(),
      showInput: vi.fn(),
      notify: vi.fn(),
    }
  }

  /** PluginService 行为级测试用 mock broker（broadcast 不触达真实 ws） */
  function createMockBroker(): IMessageBroker {
    return { send: vi.fn(), broadcast: vi.fn(), sendError: vi.fn() }
  }

  beforeEach(() => {
    resetRuntimeUiExitsForTest()
  })

  describe('E15：三方法 sessionId 必填（缺/非法 → INVALID_SESSION_ID）', () => {
    function buildRpc() {
      const exits = wireCapturingExits()
      const rpc = new PluginRpcServer()
      const port = createMockPort()
      rpc.registerWorker('w1', port)
      registerUiRpcHandlers(rpc, minimalUiHandlers())
      registerViewRpcHandlers(rpc, {
        mountPoints: [],
        declaredViews: () => [],
        handleViewUpdate: vi.fn(),
      })
      const sessionHandlers: SessionHandlers = {
        listSessions: () => [],
        getSession: () => undefined,
        getActiveSession: () => undefined,
        sendMessage: vi.fn(async () => ({ blocked: false })),
        sessionEvents: new SessionEventDispatch(rpc),
      }
      registerSessionRpcHandlers(rpc, sessionHandlers)
      return { exits, rpc, port, sessionHandlers }
    }

    it('updateHeaderAction：非法 sessionId → INVALID_SESSION_ID，零广播', async () => {
      const { exits, rpc, port } = buildRpc()
      const resp = await dispatch(rpc, port, 1, 'plugin.ui.updateHeaderAction', { pluginId: 'p1', headerActionId: 'a', sessionId: '../evil' })
      expect(resp.error?.code).toBe('INVALID_SESSION_ID')
      expect(exits.headerAction).toHaveLength(0)
    })

    it('views.update：归属都缺/都给 → INVALID_VIEW_SCOPE 且 handleViewUpdate 不触达（U2 二选一）', async () => {
      const { rpc, port } = buildRpc()
      const resp = await dispatch(rpc, port, 1, 'plugin.views.update', { pluginId: 'p1', viewId: 'v1', guiTree: [] })
      expect(resp.error?.code).toBe('INVALID_VIEW_SCOPE')
      expect(lastResponse(port).error?.message).toContain('sessionId')
      const respBoth = await dispatch(rpc, port, 2, 'plugin.views.update', { pluginId: 'p1', viewId: 'v1', guiTree: [], sessionId: 's1', mountId: 'provider.authorize' })
      expect(respBoth.error?.code).toBe('INVALID_VIEW_SCOPE')
    })

    it('sendMessage：缺 sessionId → INVALID_SESSION_ID（替换既有静默 no-op）', async () => {
      const { rpc, port, sessionHandlers } = buildRpc()
      const resp = await dispatch(rpc, port, 1, 'plugin.sessions.sendMessage', { role: 'user', content: 'x' })
      expect(resp.error?.code).toBe('INVALID_SESSION_ID')
      expect(sessionHandlers.sendMessage).not.toHaveBeenCalled()
    })
  })

  describe('views.update 显式 sessionId 归属投递（D1）', () => {
    /** 会话域归属投递用例的声明端口（D6 资格校验判定输入：p1/plug-a 各持一份声明副本） */
    function declaredViewsFor(pluginId: string): Array<{ id: string; view?: string; placement: string; title: string }> {
      if (pluginId === 'p1') return [{ id: 'panel-p1-v1', placement: 'sidebar.tab', title: 'P1V1' }]
      if (pluginId === 'plug-a') return [{ id: 'plug-a.flow', view: 'flow', placement: 'overlay.content', title: 'Flow' }]
      return []
    }

    /** 归属投递用例的共用装配：RpcServer + mock port + views.update handlers
     *  （声明端口 = declaredViewsFor，投递触达监听 = handleViewUpdate）。 */
    function buildViewUpdateRpc(handleViewUpdate: ViewService['handleViewUpdate']) {
      const rpc = new PluginRpcServer()
      const port = createMockPort()
      rpc.registerWorker('w1', port)
      registerViewRpcHandlers(rpc, { mountPoints: [], declaredViews: declaredViewsFor, handleViewUpdate })
      return { rpc, port }
    }

    it('payload.sessionId 直达 handleViewUpdate（不经活跃会话解析——D1 不采用④路径已删除）', async () => {
      const handleViewUpdate = vi.fn()
      const { rpc, port } = buildViewUpdateRpc(handleViewUpdate)

      // 声明一个与任何「活跃会话」无关的 id：投递归属必须等于 payload.sessionId
      await dispatch(rpc, port, 1, 'plugin.views.update', {
        pluginId: 'p1', viewId: 'panel-p1-v1', guiTree: [{ type: 'ansi-text', props: { lines: ['x'] } }], sessionId: 'declared-session',
      })

      expect(handleViewUpdate).toHaveBeenCalledTimes(1)
      expect(handleViewUpdate).toHaveBeenCalledWith(
        'p1', 'panel-p1-v1', [{ type: 'ansi-text', props: { lines: ['x'] } }], { kind: 'session', sessionId: 'declared-session' },
        { placement: 'sidebar.tab' },
      )
    })

    it('payload.mountId 直达 handleViewUpdate（U2 全局域：scope 联合形态分流，无资格校验无章）', async () => {
      const handleViewUpdate = vi.fn()
      const { rpc, port } = buildViewUpdateRpc(handleViewUpdate)

      // 全局域归属：mountId 声明挂载位（无会话归属），handleViewUpdate 收 scope 联合；
      // mountId 分支维持现状不收资格制（挂载点名是显式契约）——stamp 只带 meta 位
      await dispatch(rpc, port, 1, 'plugin.views.update', {
        pluginId: 'plug-a', viewId: 'flow', guiTree: [{ type: 'ansi-text', props: { lines: ['x'] } }], mountId: 'provider.authorize',
      })

      expect(handleViewUpdate).toHaveBeenCalledTimes(1)
      expect(handleViewUpdate).toHaveBeenCalledWith(
        'plug-a', 'flow', [{ type: 'ansi-text', props: { lines: ['x'] } }], { kind: 'global', mountId: 'provider.authorize', pluginId: 'plug-a' },
        {},
      )
    })
  })

  describe('sendMessage 回执映射（D6/AP-4 两步之②）', () => {
    function buildWithSender(sendMessage: SessionHandlers['sendMessage']) {
      const rpc = new PluginRpcServer()
      const port = createMockPort()
      rpc.registerWorker('w1', port)
      const sessionHandlers: SessionHandlers = {
        listSessions: () => [],
        getSession: () => undefined,
        getActiveSession: () => undefined,
        sendMessage,
        sessionEvents: new SessionEventDispatch(rpc),
      }
      registerSessionRpcHandlers(rpc, sessionHandlers)
      return { rpc, port, sessionHandlers }
    }

    it('成功（blocked:false）→ {accepted:true}', async () => {
      const sendMessage = vi.fn(async () => ({ blocked: false }))
      const { rpc, port, sessionHandlers } = buildWithSender(sendMessage)

      const resp = await dispatch(rpc, port, 1, 'plugin.sessions.sendMessage', {
        sessionId: 's1', role: 'user', content: '/schedule off a1b2c3d4', requireCommand: 'schedule',
      })

      expect(resp.result).toEqual({ accepted: true })
      // requireCommand 透传 dispatcher（restore 后、busy 预检前的原子校验，E14 防漏进模型）
      expect(sessionHandlers.sendMessage).toHaveBeenCalledWith('s1', 'user', '/schedule off a1b2c3d4', 'schedule')
    })

    it.each([
      'command-missing',
      'hook-blocked',
      'error',
    ] as const)('blocked + reason=%s → {accepted:false, reason 透传}', async (reason) => {
      const sendMessage = vi.fn(async () => ({ blocked: true, rejected: true, reason }))
      const { rpc, port } = buildWithSender(sendMessage)

      const resp = await dispatch(rpc, port, 1, 'plugin.sessions.sendMessage', {
        sessionId: 's1', role: 'user', content: 'x', requireCommand: 'schedule',
      })

      expect(resp.result).toEqual({ accepted: false, reason })
    })

    it('blocked 无 reason → {accepted:false}（reason 键省略，不产 undefined 字段）', async () => {
      const { rpc, port } = buildWithSender(async () => ({ blocked: true }))
      const resp = await dispatch(rpc, port, 1, 'plugin.sessions.sendMessage', { sessionId: 's1', role: 'user', content: 'x' })
      expect(resp.result).toEqual({ accepted: false })
      expect('reason' in (resp.result as Record<string, unknown>)).toBe(false)
    })

    it('dispatcher 抛错（E4 恢复失败等）→ {accepted:false, reason:"error"} 回执（非 RPC error，插件侧无需 catch）', async () => {
      const sendMessage = vi.fn(async () => { throw new Error('Failed to restore session: pi exited during restore') })
      const { rpc, port } = buildWithSender(sendMessage)

      const resp = await dispatch(rpc, port, 1, 'plugin.sessions.sendMessage', {
        sessionId: 's1', role: 'user', content: 'x',
      })

      expect(resp.error).toBeUndefined()
      expect(resp.result).toEqual({ accepted: false, reason: 'error' })
    })

    // ── B-F5：requireCommand present 但空串/全空白 → 入口结构化拒绝，不进 dispatcher 探测预算 ──
    it.each(['', '   '])('requireCommand 空串/全空白（%j）→ INVALID_REQUIRE_COMMAND，deps.sendMessage 不触达', async (empty) => {
      const sendMessage = vi.fn(async () => ({ blocked: false }))
      const { rpc, port, sessionHandlers } = buildWithSender(sendMessage)

      const resp = await dispatch(rpc, port, 1, 'plugin.sessions.sendMessage', {
        sessionId: 's1', role: 'user', content: '/schedule off a1b2c3d4', requireCommand: empty,
      })

      expect(resp.error?.code).toBe('INVALID_REQUIRE_COMMAND')
      expect(resp.error?.message).toContain('requireCommand')
      expect(sessionHandlers.sendMessage).not.toHaveBeenCalled()
    })

    it('requireCommand 缺省仍合法（B-F5 只拦 present 但空）', async () => {
      const sendMessage = vi.fn(async () => ({ blocked: false }))
      const { rpc, port } = buildWithSender(sendMessage)

      const resp = await dispatch(rpc, port, 1, 'plugin.sessions.sendMessage', {
        sessionId: 's1', role: 'user', content: 'hello',
      })

      expect(resp.error).toBeUndefined()
      expect(resp.result).toEqual({ accepted: true })
    })
  })

  describe('updateHeaderAction 广播（AP-1）', () => {
    it('校验通过 → plugin:headerActionUpdate 帧（pluginId/headerActionId/sessionId/badge/tooltip/disabled 原文）', async () => {
      const exits = wireCapturingExits()
      const rpc = new PluginRpcServer()
      const port = createMockPort()
      rpc.registerWorker('w1', port)
      registerUiRpcHandlers(rpc, minimalUiHandlers())

      const resp = await dispatch(rpc, port, 1, 'plugin.ui.updateHeaderAction', {
        pluginId: 'scheduler-manager', headerActionId: 'scheduler-manager.open', sessionId: 's1',
        badge: '2', tooltip: '定时任务', disabled: false,
      })

      expect(resp.result).toEqual({ updated: true })
      expect(exits.headerAction).toEqual([{
        pluginId: 'scheduler-manager', headerActionId: 'scheduler-manager.open', sessionId: 's1',
        badge: '2', tooltip: '定时任务', disabled: false,
      }])
    })

    it('可缺省字段（badge/tooltip/disabled 全缺省）→ 帧只含三必填键', async () => {
      const exits = wireCapturingExits()
      const rpc = new PluginRpcServer()
      const port = createMockPort()
      rpc.registerWorker('w1', port)
      registerUiRpcHandlers(rpc, minimalUiHandlers())

      await dispatch(rpc, port, 1, 'plugin.ui.updateHeaderAction', {
        pluginId: 'p1', headerActionId: 'a', sessionId: 's1',
      })

      expect(exits.headerAction).toEqual([{ pluginId: 'p1', headerActionId: 'a', sessionId: 's1' }])
    })

    it('disabled 非布尔 → INVALID_DISABLED 拒绝，零广播', async () => {
      const exits = wireCapturingExits()
      const rpc = new PluginRpcServer()
      const port = createMockPort()
      rpc.registerWorker('w1', port)
      registerUiRpcHandlers(rpc, minimalUiHandlers())

      const resp = await dispatch(rpc, port, 1, 'plugin.ui.updateHeaderAction', {
        pluginId: 'p1', headerActionId: 'a', sessionId: 's1', disabled: 'yes',
      })

      expect(resp.error?.code).toBe('INVALID_DISABLED')
      expect(exits.headerAction).toHaveLength(0)
    })

    // ── B-F1：badge/tooltip ≤4KB（S3-W4 同口径）——超长展示文本不入广播帧 ──
    const HEADER_TEXT_MAX_BYTES = 4 * 1024

    it('B-F1 badge 超 4KB → INVALID_BADGE 拒绝，零广播', async () => {
      const exits = wireCapturingExits()
      const rpc = new PluginRpcServer()
      const port = createMockPort()
      rpc.registerWorker('w1', port)
      registerUiRpcHandlers(rpc, minimalUiHandlers())

      const resp = await dispatch(rpc, port, 1, 'plugin.ui.updateHeaderAction', {
        pluginId: 'p1', headerActionId: 'a', sessionId: 's1', badge: 'x'.repeat(HEADER_TEXT_MAX_BYTES + 1),
      })

      expect(resp.error?.code).toBe('INVALID_BADGE')
      expect(exits.headerAction).toHaveLength(0)
    })

    it('B-F1 tooltip 超 4KB → INVALID_TOOLTIP 拒绝，零广播；4KB 内放行', async () => {
      const exits = wireCapturingExits()
      const rpc = new PluginRpcServer()
      const port = createMockPort()
      rpc.registerWorker('w1', port)
      registerUiRpcHandlers(rpc, minimalUiHandlers())

      const resp = await dispatch(rpc, port, 1, 'plugin.ui.updateHeaderAction', {
        pluginId: 'p1', headerActionId: 'a', sessionId: 's1', tooltip: 'x'.repeat(HEADER_TEXT_MAX_BYTES + 1),
      })
      expect(resp.error?.code).toBe('INVALID_TOOLTIP')
      expect(exits.headerAction).toHaveLength(0)

      const ok = await dispatch(rpc, port, 2, 'plugin.ui.updateHeaderAction', {
        pluginId: 'p1', headerActionId: 'a', sessionId: 's1', tooltip: 'x'.repeat(HEADER_TEXT_MAX_BYTES),
      })
      expect(ok.error).toBeUndefined()
      expect(ok.result).toEqual({ updated: true })
      expect(exits.headerAction).toHaveLength(1)
    })
  })

  describe('B-F2：广播出线未接线/广播被丢弃时不假成功（ui-api handler 语义）', () => {
    function buildUnwiredRpc() {
      // beforeEach 已 resetRuntimeUiExitsForTest（exits = null）——刻意不 wire 任何出线
      const rpc = new PluginRpcServer()
      const port = createMockPort()
      rpc.registerWorker('w1', port)
      registerUiRpcHandlers(rpc, minimalUiHandlers())
      return { rpc, port }
    }

    it('出线未接线：updateHeaderAction → {updated:false}（不谎报渲染端已收到）', async () => {
      const { rpc, port } = buildUnwiredRpc()

      const resp = await dispatch(rpc, port, 1, 'plugin.ui.updateHeaderAction', { pluginId: 'p1', headerActionId: 'a', sessionId: 's1' })

      expect(resp.error).toBeUndefined()
      expect(resp.result).toEqual({ updated: false })
    })

    it('出线已接线但广播被丢弃（broadcastFn 缺失形态）→ updateHeaderAction 回 {updated:false}', async () => {
      wireRuntimeUiExits({
        broadcastHeaderActionUpdate: () => false,
      })
      const rpc = new PluginRpcServer()
      const port = createMockPort()
      rpc.registerWorker('w1', port)
      registerUiRpcHandlers(rpc, minimalUiHandlers())

      const resp = await dispatch(rpc, port, 2, 'plugin.ui.updateHeaderAction', { pluginId: 'p1', headerActionId: 'a', sessionId: 's1' })
      expect(resp.result).toEqual({ updated: false })
    })
  })

  describe('B-F2/B-F4：真实 PluginService 装配链（registerRpcMethods；deps 缺 broadcastFn 与 sessionService）', () => {
    /**
     * 生产装配全链（registerRpcMethods → registerAllRpcMethods → wireRuntimeUiExits），
     * deps 刻意缺 broadcastFn / sessionService——装配缺陷的等价构造（插件全链
     * 测试 harness 的缺省面变体）。configDir 落 tmp（fs-guard 白名单域）。
     */
    function buildBareWiredRpc(): { rpc: PluginRpcServer; port: ReturnType<typeof createMockPort> } {
      const registryMock = {
        getDescriptor: () => undefined,
        getAllDescriptors: () => [],
      }
      const broker: IMessageBroker = { send: vi.fn(), broadcast: vi.fn(), sendError: vi.fn() }
      const service = new PluginService(registryMock as never, broker, {
        configDir: join(tmpdir(), 'bare-plugin-rpc-contract'),
      })
      ;(service as unknown as { registerRpcMethods(): void }).registerRpcMethods()
      const rpc = (service as unknown as { rpcServer: PluginRpcServer }).rpcServer
      const port = createMockPort()
      rpc.registerWorker('w1', port)
      return { rpc, port }
    }

    it('B-F2 全链：broadcastFn 缺失 → updateHeaderAction 回 {updated:false}（装配缺陷不包装成成功）', async () => {
      const { rpc, port } = buildBareWiredRpc()

      const resp = await dispatch(rpc, port, 1, 'plugin.ui.updateHeaderAction', { pluginId: 'p1', headerActionId: 'a', sessionId: 's1' })

      expect(resp.error).toBeUndefined()
      expect(resp.result).toEqual({ updated: false })
    })

    it('B-F4 全链：sessionService 缺失 → console.error 留痕 + {accepted:false, reason:"error"} 回执', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const { rpc, port } = buildBareWiredRpc()

        const resp = await dispatch(rpc, port, 1, 'plugin.sessions.sendMessage', {
          sessionId: 's1', role: 'user', content: '/schedule off a1b2c3d4', requireCommand: 'schedule',
        })

        expect(resp.error).toBeUndefined()
        expect(resp.result).toEqual({ accepted: false, reason: 'error' })
        // 宿主侧出声（装配缺陷可诊断），且指向恢复动作（wire sessionService）
        expect(errSpy).toHaveBeenCalledTimes(1)
        expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('deps.sessionService missing'))
      } finally {
        errSpy.mockRestore()
      }
    })
  })

  describe('togglePlugin plugin:statusChange 广播（E2 修复：disable/enable 路径 renderer 触发源）', () => {
    let tmpDir: string

    /** 最小 PluginService，另暴露 mock broker 供广播断言 */
    function buildServiceWithBroker() {
      const registryMock = {
        getDescriptor: vi.fn((id: string) => ({ pluginId: id, pluginPath: join(tmpDir, id), name: id })),
        getAllDescriptors: () => [],
      }
      const broker = createMockBroker()
      const service = new PluginService(registryMock as never, broker, { configDir: tmpDir })
      return { service, broker }
    }

    /** 测试装配直通点：seed activator 私有状态表（模拟激活终态，免真实 Worker） */
    function seedActivatorState(service: PluginService, pluginId: string, state: string): void {
      ;(service as unknown as { activator: { pluginStates: Map<string, string> } }).activator.pluginStates.set(pluginId, state)
    }

    function broadcastFrames(broker: IMessageBroker): Array<{ type: string; id: string; payload: Record<string, unknown> }> {
      return (broker.broadcast as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]) as never
    }

    beforeEach(() => {
      tmpDir = mkdtempSync(join(tmpdir(), 'toggle-status-change-'))
    })

    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })

    it('disable → plugin:statusChange{newStatus:inactive} 广播（E2 触发源：renderer handlePluginGone 清状态容器）', async () => {
      const { service, broker } = buildServiceWithBroker()

      await service.togglePlugin('p1', false)

      expect(broker.broadcast).toHaveBeenCalledWith({
        type: 'plugin:statusChange',
        id: expect.stringMatching(/^toggle_p1_/),
        payload: { pluginId: 'p1', oldStatus: 'active', newStatus: 'inactive' },
      })
    })

    it('enable（激活终态 ACTIVE）→ plugin:statusChange{newStatus:active} 广播（renderer handlePluginBack 重放 builtin 声明恢复按钮）', async () => {
      const { service, broker } = buildServiceWithBroker()
      seedActivatorState(service, 'p1', 'ACTIVE')

      await service.togglePlugin('p1', true)

      expect(broker.broadcast).toHaveBeenCalledWith({
        type: 'plugin:statusChange',
        id: expect.stringMatching(/^toggle_p1_/),
        payload: { pluginId: 'p1', oldStatus: 'inactive', newStatus: 'active' },
      })
    })

    it('enable（激活未达 ACTIVE，如权限拒绝/描述缺失）→ 零 statusChange 广播（不产虚假 active 帧致 renderer 重放声明）', async () => {
      const { service, broker } = buildServiceWithBroker()

      await service.togglePlugin('p1', true)

      expect(broadcastFrames(broker).filter((f) => f.type === 'plugin:statusChange')).toHaveLength(0)
    })

    it('广播信封与 crashed 路径同构：type/id/payload 三键一致；statusChange payload 键集 = StatusChangeCallback 契约', async () => {
      const { service, broker } = buildServiceWithBroker()
      ;(service as unknown as { registerWorkerCallbacks(): void }).registerWorkerCallbacks()

      // crashed 路径（既有广播点）
      const host = (service as unknown as { host: { onCrash?: (workerId: string, pluginIds: string[], error: unknown) => void } }).host
      host.onCrash!('w1', ['pC'], new Error('worker died'))

      // toggle disable 路径（既有广播点）
      await service.togglePlugin('p1', false)

      const frames = broadcastFrames(broker)
      const crashed = frames.find((f) => f.type === 'plugin:crashed')
      const statusChange = frames.find((f) => f.type === 'plugin:statusChange')

      expect(crashed).toBeDefined()
      expect(statusChange).toBeDefined()
      // 同一 broker.broadcast 出线的同构信封（三键）
      expect(Object.keys(crashed!).sort()).toEqual(['id', 'payload', 'type'])
      expect(Object.keys(statusChange!).sort()).toEqual(['id', 'payload', 'type'])
      // statusChange payload 键集逐字对齐既有 producer 契约（plugin-hot-reload StatusChangeCallback）
      expect(Object.keys(statusChange!.payload).sort()).toEqual(['newStatus', 'oldStatus', 'pluginId'])
    })
  })
});
// ════════════════ 来源: plugin-esm-loader-argv.test.ts ════════════════
describe('plugin-esm-loader-argv', () => {
  /**
   * MF-5: resolveEsmLoaderExecArgv fail-open 分支单元测试。
   *
   * 锁定 resolveEsmLoaderExecArgv 的行为契约：loader 缺失时 catch 后返回 undefined（不抛），
   * 使 runtime 启动不被 loader 缺失阻塞（fail-closed 由 fork 边界 MF-1 断言兜底）。
   * 若有人把 catch 改回 throw，本测试会红——防止「fail-open → runtime 崩溃」回归。
   *
   * 运行命令: npx vitest run test/plugin-esm-loader-argv.test.ts
   */


  // Mock plugin-host.js：保留真实 PluginHost，仅 mock resolveAndValidateFile（按用例控制）
  vi.mock('../../../../src/services/plugin-service/plugin-host.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../../src/services/plugin-service/plugin-host.js')>()
    return {
      ...actual,
      resolveAndValidateFile: vi.fn(),
    }
  })


  /** tsx 实测注入形态（Node 24 + tsx，pnpm 布局同理含 node_modules/tsx/） */
  const REAL_TSX_EXEC_ARGV = [
    '--require', '/ws/node_modules/tsx/dist/preflight.cjs',
    '--import', 'file:///ws/node_modules/tsx/dist/loader.mjs',
  ]

  describe('resolveEsmLoaderExecArgv (MF-5 fail-open branch)', () => {
    const originalExecArgv = process.execArgv

    beforeEach(() => {
      vi.mocked(resolveAndValidateFile).mockReset()
      // 固定为空 execArgv：本组用例锁定「无 tsx」基线，宿主环境 flags 不得渗入结果
      process.execArgv = []
    })

    afterEach(() => {
      process.execArgv = originalExecArgv
    })

    it('loader present: returns ["--import", <absolute path>]', () => {
      vi.mocked(resolveAndValidateFile).mockReturnValue('/abs/plugin-esm-loader.cjs')
      expect(resolveEsmLoaderExecArgv()).toEqual(['--import', '/abs/plugin-esm-loader.cjs'])
    })

    it('loader missing: catch 分支返回 undefined，不抛——runtime 启动不被 loader 缺失阻塞', () => {
      vi.mocked(resolveAndValidateFile).mockImplementation(() => {
        throw new Error('[plugin-host] Required file not found: plugin-esm-loader.cjs')
      })
      // MF-5 契约：resolver 层 fail-open（返回 undefined）。fail-closed 在 fork 边界（MF-1
      // PluginHostProcess.createProcess 的 SANDBOX_LOADER_MISSING 断言）兑现，故 resolver 不抛
      // 确保 PluginService 构造/runtime boot 不崩。锁定此契约，防止 catch 被改回 throw。
      expect(resolveEsmLoaderExecArgv()).toBeUndefined()
    })
  })

  describe('resolveEsmLoaderExecArgv tsx 透传（F1 dev sandbox fork 修复）', () => {
    const originalExecArgv = process.execArgv

    beforeEach(() => {
      vi.mocked(resolveAndValidateFile).mockReset()
      vi.mocked(resolveAndValidateFile).mockReturnValue('/abs/plugin-esm-loader.cjs')
    })

    afterEach(() => {
      process.execArgv = originalExecArgv
    })

    it('F1-1: 主进程 execArgv 含 tsx loader 时追加到末尾（esm-loader 在前，4 元素）', () => {
      process.execArgv = [...REAL_TSX_EXEC_ARGV]
      // esm-loader 必须在前：fork 边界 MF-1 断言 execArgv 含 --import（安全命门不破坏），
      // tsx 的 .js→.ts remap hook 追加在后（Node hooks 链后注册先调用，remap 后路径
      // 仍流经 esm-loader 沙箱边界检查）
      expect(resolveEsmLoaderExecArgv()).toEqual([
        '--import', '/abs/plugin-esm-loader.cjs',
        '--import', 'file:///ws/node_modules/tsx/dist/loader.mjs',
      ])
    })

    it('F1-2: 非 tsx 环境（空 execArgv / 其他 flags）不追加，保持 2 元素', () => {
      process.execArgv = []
      expect(resolveEsmLoaderExecArgv()).toEqual(['--import', '/abs/plugin-esm-loader.cjs'])

      // --import 指向非 tsx loader（如用户自己的 loader）不得误判为 tsx
      process.execArgv = ['--inspect', '--import', '/ws/my-custom-loader.mjs']
      expect(resolveEsmLoaderExecArgv()).toEqual(['--import', '/abs/plugin-esm-loader.cjs'])
    })

    it('F1-3: --import=<value> 等号形态同样识别', () => {
      process.execArgv = ['--import=file:///ws/node_modules/tsx/dist/loader.mjs']
      expect(resolveEsmLoaderExecArgv()).toEqual([
        '--import', '/abs/plugin-esm-loader.cjs',
        '--import', 'file:///ws/node_modules/tsx/dist/loader.mjs',
      ])
    })
  })

  describe('findTsxImportArg（F1 tsx 注入项提取）', () => {
    it('F1-4: 识别 --require/--import 混合数组中的 tsx --import 值', () => {
      expect(findTsxImportArg([...REAL_TSX_EXEC_ARGV])).toBe('file:///ws/node_modules/tsx/dist/loader.mjs')
    })

    it('F1-5: pnpm 布局（.pnpm/tsx@x.y.z/...）同样命中', () => {
      expect(findTsxImportArg(['--import', 'file:///ws/node_modules/.pnpm/tsx@4.19.2/node_modules/tsx/dist/loader.mjs']))
        .toBe('file:///ws/node_modules/.pnpm/tsx@4.19.2/node_modules/tsx/dist/loader.mjs')
    })

    it('F1-6: 无 --import、非 tsx 值、尾悬 --import 均返回 undefined', () => {
      expect(findTsxImportArg([])).toBeUndefined()
      expect(findTsxImportArg(['--import', '/ws/other-loader.mjs'])).toBeUndefined()
      // '--import' 是最后一个元素（无值可取）不得越界
      expect(findTsxImportArg(['--require', '/x.cjs', '--import'])).toBeUndefined()
    })
  })
});
});

// ======================================================================
// ← test/plugin-activator.test.ts
// ======================================================================

function makeDescriptor_m4(overrides: Partial<PluginDescriptor> = {}): PluginDescriptor {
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
    pluginPath: '/tmp/test-plugin',
    // 默认 built-in：正常激活路径 fixture（激活锁只锁 external，见下方锁语义 describe）。
    // 锁语义用例显式传 source: 'external'。
    source: 'built-in',
    extensionDependencies: [],
    ...overrides,
  }
}


/**
 * 创建 mock PluginHost。
 * postMessage 被调用后，在 microtask 中通过 activator.handleWorkerReply 模拟 Worker 回复。
 */
function createMockHost_m4(
  activator: PluginActivator,
  replyType: 'activated' | 'deactivated' = 'activated',
): ActivatorHost {
  let currentPluginId = 'test-plugin'

  return {
    assignWorker: vi.fn((_pluginId: string, _trustLevel: 'trusted' | 'sandbox') => {
      return Promise.resolve('worker-1')
    }),
    loadPlugin: vi.fn((_workerId: string, _pluginPath: string) => {
      return Promise.resolve()
    }),
    getWorkerHandle: vi.fn((pluginId: string) => {
      currentPluginId = pluginId
      return {
        workerId: 'worker-1',
        postMessage: vi.fn(() => {
          // 模拟 Worker 回复
          queueMicrotask(() => {
            activator.handleWorkerReply({
              type: replyType,
              pluginId,
            })
          })
        }),
      }
    }),
    terminateWorker: vi.fn(() => Promise.resolve()),
  }
}


/**
 * 沉默 host：postMessage 后 Worker 不回复（activate 超时路径用——回复型 mock 会在
 * microtask 内 resolve，永远走不到超时 timer）。
 */
function createSilentHost(): ActivatorHost {
  return {
    assignWorker: vi.fn(() => Promise.resolve('worker-1')),
    loadPlugin: vi.fn(() => Promise.resolve()),
    getWorkerHandle: vi.fn(() => ({
      workerId: 'worker-1',
      postMessage: vi.fn(),
    })),
    terminateWorker: vi.fn(() => Promise.resolve()),
  }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-activator', () => {
describe('PluginActivator', () => {
  // ── TC-4-01: registerDescriptors builds eventMap ──────────────
  it('TC-4-01: registerDescriptors builds eventMap and handles getActivePlugins', () => {
    const activator = new PluginActivator()
    const desc1 = makeDescriptor_m4({
      pluginId: 'p1',
      activationEvents: ['onStartupFinished', 'onSlashCommand:hello'],
    })
    const desc2 = makeDescriptor_m4({
      pluginId: 'p2',
      activationEvents: ['onSlashCommand:hello'],
    })

    activator.registerDescriptors([desc1, desc2])

    // 注册后，两个插件都应处于 UNLOADED 状态
    expect(activator.getState('p1')).toBe('UNLOADED')
    expect(activator.getState('p2')).toBe('UNLOADED')
    expect(activator.getActivePlugins().length).toBe(0)
  })

  // ── TC-4-02: handleEvent matches activationEvents ─────────────
  it('TC-4-02: handleEvent matches activationEvents', async () => {
    const activator = new PluginActivator()
    const desc = makeDescriptor_m4({
      pluginId: 'slash-plugin',
      activationEvents: ['onSlashCommand:hello'],
    })
    activator.registerDescriptors([desc])

    const host = createMockHost_m4(activator, 'activated')

    // 匹配的事件应触发激活
    await activator.handleEvent(
      { type: 'onSlashCommand', command: 'hello' },
      host,
    )

    // 激活流程完成（mock host 立即回复 'activated'）
    expect(activator.getState('slash-plugin')).toBe('ACTIVE')
  })

  // ── TC-4-03: activatePlugin sets state to ACTIVE ──────────────
  it('TC-4-03: activatePlugin sets state to ACTIVE', async () => {
    const activator = new PluginActivator()
    const desc = makeDescriptor_m4({ pluginId: 'act-test' })
    activator.registerDescriptors([desc])

    const host = createMockHost_m4(activator, 'activated')

    expect(activator.getState('act-test')).toBe('UNLOADED')

    await activator.activatePlugin('act-test', { type: 'onStartupFinished' }, host)

    expect(activator.getState('act-test')).toBe('ACTIVE')
    expect(activator.getActivePlugins()).toEqual(['act-test'])
  })

  // ── TC-4-04: deactivatePlugin sets state to UNLOADED ──────────
  it('TC-4-04: deactivatePlugin sets state to UNLOADED', async () => {
    const activator = new PluginActivator()
    const desc = makeDescriptor_m4({ pluginId: 'deact-test' })
    activator.registerDescriptors([desc])

    // 先激活
    const activateHost = createMockHost_m4(activator, 'activated')
    await activator.activatePlugin('deact-test', { type: 'onStartupFinished' }, activateHost)
    expect(activator.getState('deact-test')).toBe('ACTIVE')

    // 再停用
    const deactivateHost = createMockHost_m4(activator, 'deactivated')
    await activator.deactivatePlugin('deact-test', deactivateHost)
    expect(activator.getState('deact-test')).toBe('UNLOADED')
    expect(activator.getActivePlugins().length).toBe(0)
  })

  // ── 幂等：重复激活应跳过 ──────────────────────────────────────
  it('activatePlugin is idempotent (skip if already ACTIVE)', async () => {
    const activator = new PluginActivator()
    const desc = makeDescriptor_m4({ pluginId: 'idempotent-test' })
    activator.registerDescriptors([desc])

    const host = createMockHost_m4(activator, 'activated')

    await activator.activatePlugin('idempotent-test', { type: 'onStartupFinished' }, host)
    expect(activator.getState('idempotent-test')).toBe('ACTIVE')

    // 第二次激活应直接跳过（assignWorker 不应被再次调用）
    const assignCallsBefore = (host.assignWorker as unknown as ReturnType<typeof vi.fn>).mock.calls.length
    await activator.activatePlugin('idempotent-test', { type: 'onStartupFinished' }, host)
    const assignCallsAfter = (host.assignWorker as unknown as ReturnType<typeof vi.fn>).mock.calls.length
    expect(assignCallsAfter).toBe(assignCallsBefore)
  })

  // ── Worker 回复 error 时状态应为 UNLOADED ─────────────────────
  it('activatePlugin sets UNLOADED when worker replies error', async () => {
    const activator = new PluginActivator()
    const desc = makeDescriptor_m4({ pluginId: 'error-test' })
    activator.registerDescriptors([desc])

    // 创建一个 host，其 postMessage 触发 error 回复
    const errorHost: ActivatorHost = {
      assignWorker: vi.fn(() => Promise.resolve('worker-1')),
      loadPlugin: vi.fn(() => Promise.resolve()),
      getWorkerHandle: vi.fn((pluginId: string) => ({
        workerId: 'worker-1',
        postMessage: vi.fn(() => {
          queueMicrotask(() => {
            activator.handleWorkerReply({
              type: 'error',
              pluginId,
              error: 'activation failed',
            })
          })
        }),
      })),
      terminateWorker: vi.fn(() => Promise.resolve()),
    }

    await activator.activatePlugin('error-test', { type: 'onStartupFinished' }, errorHost)
    expect(activator.getState('error-test')).toBe('UNLOADED')
  })

  // ── deactivatePlugin 对未激活插件是 no-op ─────────────────────
  it('deactivatePlugin is no-op for UNLOADED plugins', async () => {
    const activator = new PluginActivator()
    activator.registerDescriptors([makeDescriptor_m4({ pluginId: 'no-op-test' })])

    const host = createMockHost_m4(activator, 'deactivated')
    expect(activator.getState('no-op-test')).toBe('UNLOADED')

    await activator.deactivatePlugin('no-op-test', host)
    expect(activator.getState('no-op-test')).toBe('UNLOADED')
  })

  // ── deactivateAll 停用所有已激活插件 ──────────────────────────
  it('deactivateAll deactivates all active plugins', async () => {
    const activator = new PluginActivator()
    const desc1 = makeDescriptor_m4({ pluginId: 'all-1', activationEvents: ['onStartupFinished'] })
    const desc2 = makeDescriptor_m4({ pluginId: 'all-2', activationEvents: ['onStartupFinished'] })
    activator.registerDescriptors([desc1, desc2])

    const host1 = createMockHost_m4(activator, 'activated')
    const host2 = createMockHost_m4(activator, 'activated')

    await activator.activatePlugin('all-1', { type: 'onStartupFinished' }, host1)
    await activator.activatePlugin('all-2', { type: 'onStartupFinished' }, host2)
    expect(activator.getActivePlugins().length).toBe(2)

    const deactHost = createMockHost_m4(activator, 'deactivated')
    await activator.deactivateAll(deactHost)
    expect(activator.getActivePlugins().length).toBe(0)
    expect(activator.getState('all-1')).toBe('UNLOADED')
    expect(activator.getState('all-2')).toBe('UNLOADED')
  })

  // ── handleEvent 不匹配时不会激活 ──────────────────────────────
  it('handleEvent does not activate when event does not match', async () => {
    const activator = new PluginActivator()
    const desc = makeDescriptor_m4({
      pluginId: 'no-match',
      activationEvents: ['onSlashCommand:hello'],
    })
    activator.registerDescriptors([desc])

    const host = createMockHost_m4(activator, 'activated')

    await activator.handleEvent(
      { type: 'onSlashCommand', command: 'other' },
      host,
    )

    expect(activator.getState('no-match')).toBe('UNLOADED')
  })

  // ── 未知插件 activatePlugin 是 no-op ─────────────────────────
  it('activatePlugin is no-op for unknown pluginId', async () => {
    const activator = new PluginActivator()
    const host = createMockHost_m4(activator, 'activated')

    await activator.activatePlugin('nonexistent', { type: 'onStartupFinished' }, host)
    expect(activator.getState('nonexistent')).toBe(undefined)
  })
})
describe('external plugin activation hard lock（§6.6 激活侧，IF3）', () => {
  // ── TC-A: external + 开关 true（sandbox 闭环已落地）→ 正常激活 ────────
  it('TC-A: external plugin + EXTERNAL_PLUGIN_ENABLED=true（翻转后）→ 正常激活 (assignWorker called, state ACTIVE)', async () => {
    const activator = new PluginActivator()
    const desc = makeDescriptor_m4({ pluginId: 'ext-allowed', source: 'external' })
    activator.registerDescriptors([desc])

    const host = createMockHost_m4(activator, 'activated')

    // 翻转后：external 来源不再被硬锁跳过（sandbox 子进程 + ESM loader 兜底隔离，
    // 见 plugin-security.ts [翻转记录]）。开关回退 false 时本 guard 重新生效（fail-closed）。
    await activator.activatePlugin('ext-allowed', { type: 'onStartupFinished' }, host)

    // 正常进入激活路径
    expect(activator.getState('ext-allowed')).toBe('ACTIVE')
    expect(host.assignWorker).toHaveBeenCalledTimes(1)
    expect(host.loadPlugin).toHaveBeenCalledTimes(1)
  })

  // ── TC-B: built-in 来源不受影响，正常激活 ─────────────────────
  it('TC-B: built-in plugin unaffected → normal activation path (assignWorker called, state ACTIVE)', async () => {
    const activator = new PluginActivator()
    const desc = makeDescriptor_m4({ pluginId: 'builtin-ok', source: 'built-in' })
    activator.registerDescriptors([desc])

    const host = createMockHost_m4(activator, 'activated')

    await activator.activatePlugin('builtin-ok', { type: 'onStartupFinished' }, host)

    expect(activator.getState('builtin-ok')).toBe('ACTIVE')
    expect(host.assignWorker).toHaveBeenCalled()
    expect(host.loadPlugin).toHaveBeenCalled()
  })
})
describe('activate 超时覆盖参数（timeout-plugin-service D4：控制范围 30s 保持 + activateTimeoutMs 逃生门）', () => {
  const flushAsync = () => new Promise<void>((r) => setImmediate(r))

  it('激活在途 loadPlugin 被拒 + markCrashed 连坐 → 终态 CRASHED（非 UNLOADED）', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const activator = new PluginActivator()
      activator.registerDescriptors([makeDescriptor_m4({ pluginId: 'collateral-load' })])

      let rejectLoad!: (err: Error) => void
      const host: ActivatorHost = {
        assignWorker: vi.fn(() => Promise.resolve('worker-1')),
        // load 挂起：模拟死循环插件卡死 Worker 后本插件 load 未获回复
        loadPlugin: vi.fn(() => new Promise<void>((_, reject) => { rejectLoad = reject })),
        getWorkerHandle: vi.fn(() => ({
          workerId: 'worker-1',
          postMessage: vi.fn(),
        })),
        terminateWorker: vi.fn(() => Promise.resolve()),
      }

      const pending = activator.activatePlugin('collateral-load', { type: 'onStartupFinished' }, host)
      await flushAsync()
      expect(host.loadPlugin).toHaveBeenCalledTimes(1)

      // 同宿主 load 超时 crash 链连坐：markCrashed 先落地
      activator.markCrashed('collateral-load')
      rejectLoad(new Error('loadPlugin timeout for worker worker-1 after 10000ms'))
      await pending

      expect(activator.getState('collateral-load')).toBe('CRASHED')
    } finally {
      errSpy.mockRestore()
    }
  })

  it('激活在途中 crash 清理句柄（getWorkerHandle undefined）→ 终态 CRASHED（非 UNLOADED）', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const activator = new PluginActivator()
      activator.registerDescriptors([makeDescriptor_m4({ pluginId: 'collateral-handle' })])

      let resolveLoad!: () => void
      const host: ActivatorHost = {
        assignWorker: vi.fn(() => Promise.resolve('worker-1')),
        loadPlugin: vi.fn(() => new Promise<void>((resolve) => { resolveLoad = resolve })),
        // crash 链 removeIndexEntries 后句柄已清理：激活醒来时拿不到 handle
        getWorkerHandle: vi.fn(() => undefined),
        terminateWorker: vi.fn(() => Promise.resolve()),
      }

      const pending = activator.activatePlugin('collateral-handle', { type: 'onStartupFinished' }, host)
      await flushAsync()

      // crash 连坐先落地，load 回复再唤醒挂起中的激活
      activator.markCrashed('collateral-handle')
      resolveLoad()
      await pending

      expect(activator.getState('collateral-handle')).toBe('CRASHED')
    } finally {
      errSpy.mockRestore()
    }
  })

  it('激活在途中 crash 后 activate 握手收到 error 回复 → 终态 CRASHED（非 UNLOADED）', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const activator = new PluginActivator()
      activator.registerDescriptors([makeDescriptor_m4({ pluginId: 'collateral-handshake' })])

      let resolveLoad!: () => void
      const host: ActivatorHost = {
        assignWorker: vi.fn(() => Promise.resolve('worker-1')),
        loadPlugin: vi.fn(() => new Promise<void>((resolve) => { resolveLoad = resolve })),
        // Worker 已被 crash 链 terminate：activate 消息无人应答（postMessage 空），
        // 握手结局由迟到 error 回复 resolve(false) 收敛（handleWorkerReply 路径）
        getWorkerHandle: vi.fn(() => ({
          workerId: 'worker-1',
          postMessage: vi.fn(),
        })),
        terminateWorker: vi.fn(() => Promise.resolve()),
      }

      const pending = activator.activatePlugin('collateral-handshake', { type: 'onStartupFinished' }, host)
      await flushAsync()

      activator.markCrashed('collateral-handshake')
      resolveLoad()
      await flushAsync()
      // 挂在 activate 握手上后，注入 error 回复（resolve(false) → 失败终态写点）
      activator.handleWorkerReply({ type: 'error', pluginId: 'collateral-handshake', error: 'worker terminated' })
      await pending

      expect(activator.getState('collateral-handshake')).toBe('CRASHED')
    } finally {
      errSpy.mockRestore()
    }
  })

  it('对照组（无 crash 连坐）：同样的 load 失败路径仍落 UNLOADED（合法语义不回退）', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const activator = new PluginActivator()
      activator.registerDescriptors([makeDescriptor_m4({ pluginId: 'plain-fail' })])

      const host: ActivatorHost = {
        assignWorker: vi.fn(() => Promise.resolve('worker-1')),
        loadPlugin: vi.fn(() => Promise.reject(new Error('module not found'))),
        getWorkerHandle: vi.fn(() => ({
          workerId: 'worker-1',
          postMessage: vi.fn(),
        })),
        terminateWorker: vi.fn(() => Promise.resolve()),
      }

      await activator.activatePlugin('plain-fail', { type: 'onStartupFinished' }, host)

      expect(activator.getState('plain-fail')).toBe('UNLOADED')
    } finally {
      errSpy.mockRestore()
    }
  })
})
// ══════════════════════════════════════════════════════════════════
// scan→activate 全链 + error 恢复重激活（自 plugin-integration.test.ts 归并；
// TC-int-02「storage round-trip through RPC」未随迁——其 getMethod/setMethod 是
// 测试文件内定义的函数直调 storage，未经 rpcServer.dispatch，与 plugin-storage.test.ts
// TC-5-01/04 同质零增量；RPC 层真实覆盖在 plugin-injection-guard.test.ts）
// ══════════════════════════════════════════════════════════════════

describe('plugin-integration 归并：scan 发现 + 激活全链 + error 恢复', () => {
  let tmpDir: string

  beforeAll(async () => {
    const { mkdtemp, mkdir, cp } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join, resolve, dirname } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const __dirname = dirname(fileURLToPath(import.meta.url))
    const FIXTURES_DIR = resolve(__dirname, '../../../../test/fixtures/plugins')
    tmpDir = await mkdtemp(join(tmpdir(), 'plugin-integration-test-'))
    const pluginDir = join(tmpDir, 'resources', 'plugins', 'hello-world')
    // resources/plugins 目录由 registry 映射为 built-in（plugin-registry.ts 第三项），
    // 避免激活锁（IF3 只锁 external）跳过本集成流程的激活步骤。
    await mkdir(pluginDir, { recursive: true })
    await cp(join(FIXTURES_DIR, 'hello-world'), pluginDir, { recursive: true })
  })

  afterAll(async () => {
    const { rm } = await import('node:fs/promises')
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('TC-int-01: registry.scan 发现 → 注册 → 事件激活 → 停用全链', async () => {
    const { PluginRegistry } = await import('../../../../src/services/plugin-service/plugin-registry.js')
    const registry = new PluginRegistry(tmpDir, tmpDir)
    const activator = new PluginActivator()
    // 全链 host 需区分 activate/deactivate 回复（createMockHost_m4 恒回 activated，deactivate 会挂起）
    const host: ActivatorHost = {
      assignWorker: vi.fn(() => Promise.resolve('mock-worker-1')),
      loadPlugin: vi.fn(() => Promise.resolve()),
      getWorkerHandle: vi.fn((pluginId: string) => ({
        workerId: 'mock-worker-1',
        postMessage: vi.fn((msg: unknown) => {
          const m = msg as { type: string; pluginId?: string }
          if (m.type === 'activate') {
            queueMicrotask(() => activator.handleWorkerReply({ type: 'activated', pluginId }))
          } else if (m.type === 'deactivate') {
            queueMicrotask(() => activator.handleWorkerReply({ type: 'deactivated', pluginId }))
          }
        }),
      })),
      terminateWorker: vi.fn(() => Promise.resolve()),
    }

    // 1. 扫描发现插件（descriptor 形态断言：scan 发现链唯一覆盖点）
    const descriptors = await registry.scan()
    expect(descriptors.length >= 1).toBeTruthy()
    const hw = descriptors.find(d => d.pluginId === 'hello-world')!
    expect(hw).toBeTruthy()
    expect(hw.trustLevel).toBe('trusted')
    expect(hw.activationEvents.includes('onStartupFinished')).toBeTruthy()

    // 2. 注册描述符 + 事件触发激活
    activator.registerDescriptors(descriptors)
    expect(activator.getState('hello-world')).toBe('UNLOADED')

    await activator.handleEvent({ type: 'onStartupFinished' }, host)
    expect(activator.getState('hello-world')).toBe('ACTIVE')
    expect(activator.getActivePlugins()).toEqual(['hello-world'])

    // 3. slash command 触发已激活插件（幂等）
    await activator.handleEvent({ type: 'onSlashCommand', command: 'hello' }, host)
    expect(activator.getState('hello-world')).toBe('ACTIVE')

    // 4. 停用
    await activator.deactivatePlugin('hello-world', host)
    expect(activator.getState('hello-world')).toBe('UNLOADED')
    expect(activator.getActivePlugins().length).toBe(0)
  })

  it('TC-int-03: error 恢复——激活失败 UNLOADED 后可重新激活到 ACTIVE', async () => {
    const crashActivator = new PluginActivator()
    const desc = makeDescriptor_m4({
      pluginId: 'crash-plugin',
      trustLevel: 'sandbox',
      pluginPath: '/tmp/crash-plugin',
    })

    crashActivator.registerDescriptors([desc])

    // 模拟 Worker 在 activate 时回复 error
    const errorHost: ActivatorHost = {
      assignWorker: vi.fn(() => Promise.resolve('crash-worker')),
      loadPlugin: vi.fn(() => Promise.resolve()),
      getWorkerHandle: vi.fn((pluginId: string) => ({
        workerId: 'crash-worker',
        postMessage: vi.fn(() => {
          queueMicrotask(() => {
            crashActivator.handleWorkerReply({
              type: 'error',
              pluginId,
              error: 'Worker crashed during activation',
            })
          })
        }),
      })),
      terminateWorker: vi.fn(() => Promise.resolve()),
    }

    await crashActivator.activatePlugin('crash-plugin', { type: 'onStartupFinished' }, errorHost)

    // 状态应该是 UNLOADED（不是 ACTIVE）——error 不产生 CRASHED 终态
    expect(crashActivator.getState('crash-plugin')).toBe('UNLOADED')
    expect(crashActivator.getActivePlugins().length).toBe(0)

    // 可以重新尝试激活（恢复）——error 后 recovery 重激活是本用例独有增量
    const recoveryHost: ActivatorHost = {
      assignWorker: vi.fn(() => Promise.resolve('recovery-worker')),
      loadPlugin: vi.fn(() => Promise.resolve()),
      getWorkerHandle: vi.fn((pluginId: string) => ({
        workerId: 'recovery-worker',
        postMessage: vi.fn(() => {
          queueMicrotask(() => {
            crashActivator.handleWorkerReply({ type: 'activated', pluginId })
          })
        }),
      })),
      terminateWorker: vi.fn(() => Promise.resolve()),
    }

    await crashActivator.activatePlugin('crash-plugin', { type: 'onStartupFinished' }, recoveryHost)
    expect(crashActivator.getState('crash-plugin')).toBe('ACTIVE')
  })
})
});

// ======================================================================
// ← test/plugin-message-handler.test.ts
// ======================================================================

interface CapturedReply {
  id: string | undefined
  type: string
  payload: Record<string, unknown>
}


interface CapturedError {  // oe-exempt:20261027:test:
  code: string
  message: string
  id: string | undefined
  details?: Record<string, unknown> | undefined
}


/** 构造 mock ctx + 捕获 reply/error。pluginService 各方法可按用例 override（未给的为 vi.fn()）。 */
function makeHandler(pluginServiceMethods: Record<string, ReturnType<typeof vi.fn>> = {}) {
  const replies: CapturedReply[] = []
  const errors: CapturedError[] = []
  const publishUiRequestsResolved = vi.fn()
  const pluginService = {
    getDiscoveredPlugins: vi.fn().mockReturnValue([]),
    togglePlugin: vi.fn().mockResolvedValue([]),
    uninstallPlugin: vi.fn().mockResolvedValue([]),
    approvePermissions: vi.fn().mockResolvedValue(undefined),
    revokePermissions: vi.fn().mockResolvedValue(undefined),
    denyPermissions: vi.fn().mockResolvedValue(undefined),
    executeCommand: vi.fn().mockResolvedValue(undefined),
    getPluginConfig: vi.fn().mockResolvedValue({}),
    setPluginConfig: vi.fn().mockResolvedValue(undefined),
    installPlugin: vi.fn().mockResolvedValue({ success: true }),
    handleUiResponse: vi.fn(() => null),
    syncMountPoints: vi.fn(),
    // provider-plugin-access D9 / D8 / U5
    invokePlugin: vi.fn().mockResolvedValue(undefined),
    deliverPluginUiEvent: vi.fn().mockResolvedValue(undefined),
    listAvailablePlugins: vi.fn().mockResolvedValue({ plugins: [] }),
    getPluginCatalog: vi.fn().mockResolvedValue({ entries: [] }),
    ...pluginServiceMethods,
  }
  const ctx = {
    send: vi.fn(),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id: string | undefined, details?: Record<string, unknown>) => {
      errors.push({ code, message, id, details })
    }),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
      replies.push({ id, type, payload })
    }),
    publishUiRequestsResolved,
    pluginService,
  }
  const handler = new PluginMessageHandler(ctx as unknown as ConstructorParameters<typeof PluginMessageHandler>[0])
  return { replies, errors, handler, pluginService, publishUiRequestsResolved }
}


function buildMsg(type: string, payload: Record<string, unknown>, id = 'm1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}


const WS = {} as never

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-message-handler', () => {
describe('PluginMessageHandler — 前置检查（D3）', () => {
  it('pluginService 为 null → sendError handler_error，不触分发表', async () => {
    const { replies, errors, pluginService } = makeHandler()
    const nullCtx = {
      send: vi.fn(),
      sendError: vi.fn((_ws: unknown, code: string, message: string, id: string | undefined) => {
        errors.push({ code, message, id })
      }),
      reply: vi.fn(),
      pluginService: null,
    }
    const handler = new PluginMessageHandler(nullCtx as unknown as ConstructorParameters<typeof PluginMessageHandler>[0])
    await handler.handlePluginMessage(buildMsg('plugin.list', {}), WS)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({ code: 'handler_error', message: 'Plugin service not available', id: 'm1' })
    expect(replies).toHaveLength(0)
    expect(pluginService.getDiscoveredPlugins).not.toHaveBeenCalled()
  })
})
describe('PluginMessageHandler — 查询/操作类 case', () => {
  it('plugin.list → reply config.plugins {plugins}', async () => {
    const plugins = [{ id: 'p1' }]
    const { replies, handler, pluginService } = makeHandler({ getDiscoveredPlugins: vi.fn().mockReturnValue(plugins) })
    await handler.handlePluginMessage(buildMsg('plugin.list', {}), WS)
    expect(pluginService.getDiscoveredPlugins).toHaveBeenCalledTimes(1)
    expect(replies).toEqual([{ id: 'm1', type: 'config.plugins', payload: { plugins } }])
  })

  it('plugin.toggle → togglePlugin(pluginId, enabled) + reply config.plugins（toggled 返回值）', async () => {
    const toggled = [{ id: 'p2', enabled: false }]
    const { replies, handler, pluginService } = makeHandler({ togglePlugin: vi.fn().mockResolvedValue(toggled) })
    await handler.handlePluginMessage(buildMsg('plugin.toggle', { pluginId: 'p2', enabled: false }), WS)
    expect(pluginService.togglePlugin).toHaveBeenCalledWith('p2', false)
    expect(replies).toEqual([{ id: 'm1', type: 'config.plugins', payload: { plugins: toggled } }])
  })

  it('plugin.uninstall → uninstallPlugin + reply config.plugins', async () => {
    const uninstalled = [{ id: 'p3' }]
    const { replies, handler, pluginService } = makeHandler({ uninstallPlugin: vi.fn().mockResolvedValue(uninstalled) })
    await handler.handlePluginMessage(buildMsg('plugin.uninstall', { pluginId: 'p3' }), WS)
    expect(pluginService.uninstallPlugin).toHaveBeenCalledWith('p3')
    expect(replies).toEqual([{ id: 'm1', type: 'config.plugins', payload: { plugins: uninstalled } }])
  })

  it('plugin.approvePermissions → approvePermissions + reply pong（列表刷新经广播，不现算）', async () => {
    const { replies, handler, pluginService } = makeHandler()
    await handler.handlePluginMessage(buildMsg('plugin.approvePermissions', { pluginId: 'p4', permissions: ['fs:read'] }), WS)
    expect(pluginService.approvePermissions).toHaveBeenCalledWith('p4', ['fs:read'])
    // reply = pong ack（对齐 plugin.executeCommand 先例）；插件列表刷新由
    // plugin-service.approvePermissions 广播 config.plugins 承担，handler 不再现算
    expect(pluginService.getDiscoveredPlugins).not.toHaveBeenCalled()
    expect(replies).toEqual([{ id: 'm1', type: 'pong', payload: {} }])
  })

  it('plugin.revokePermissions → revokePermissions + reply pong（无列表刷新广播）', async () => {
    const { replies, handler, pluginService } = makeHandler()
    await handler.handlePluginMessage(buildMsg('plugin.revokePermissions', { pluginId: 'p5' }), WS)
    expect(pluginService.revokePermissions).toHaveBeenCalledWith('p5')
    expect(pluginService.getDiscoveredPlugins).not.toHaveBeenCalled()
    expect(replies).toEqual([{ id: 'm1', type: 'pong', payload: {} }])
  })

  it('plugin.denyPermissions → denyPermissions + reply pong（拒绝本次申请，不回收已授权限）', async () => {
    const { replies, handler, pluginService } = makeHandler()
    await handler.handlePluginMessage(buildMsg('plugin.denyPermissions', { pluginId: 'p5' }), WS)
    expect(pluginService.denyPermissions).toHaveBeenCalledWith('p5')
    expect(pluginService.getDiscoveredPlugins).not.toHaveBeenCalled()
    expect(replies).toEqual([{ id: 'm1', type: 'pong', payload: {} }])
  })

  it('plugin.executeCommand → executeCommand + reply pong {}', async () => {
    const { replies, handler, pluginService } = makeHandler()
    await handler.handlePluginMessage(buildMsg('plugin.executeCommand', { pluginId: 'p6', commandId: 'cmd1', args: { a: 1 } }), WS)
    expect(pluginService.executeCommand).toHaveBeenCalledWith('p6', 'cmd1', { a: 1 })
    expect(replies).toEqual([{ id: 'm1', type: 'pong', payload: {} }])
  })

  it('E6: args 含非标量值 → INVALID_ARGS error envelope，不 dispatch handler', async () => {
    const { replies, errors, handler, pluginService } = makeHandler()
    await handler.handlePluginMessage(buildMsg('plugin.executeCommand', { pluginId: 'p6', commandId: 'cmd1', args: { nested: { x: 1 } } }), WS)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({ code: 'INVALID_ARGS', id: 'm1' })
    expect(pluginService.executeCommand).not.toHaveBeenCalled()
    expect(replies).toHaveLength(0)
  })

  it('E6: args 数组形态同样拒绝（非 flat scalar record）', async () => {
    const { errors, handler, pluginService } = makeHandler()
    await handler.handlePluginMessage(buildMsg('plugin.executeCommand', { pluginId: 'p6', commandId: 'cmd1', args: ['a'] }), WS)
    expect(errors[0]?.code).toBe('INVALID_ARGS')
    expect(pluginService.executeCommand).not.toHaveBeenCalled()
  })

  it('plugin.uiResponse → 命中：handleUiResponse(requestId, result) + 发 responded 终结帧 + reply pong {}', async () => {
    const { replies, handler, pluginService, publishUiRequestsResolved } = makeHandler({
      handleUiResponse: vi.fn().mockReturnValue({ requestId: 'req-9', sessionId: 's1' }),
    })
    await handler.handlePluginMessage(
      buildMsg('plugin.uiResponse', { requestId: 'req-9', result: { ok: true }, sessionId: 's1' }),
      WS,
    )
    expect(pluginService.handleUiResponse).toHaveBeenCalledWith('req-9', { ok: true })
    // 同一终结帧出口（与 extension.ui_response 同形）：另一侧壳按 reason='responded' 摘除本地 dialog
    expect(publishUiRequestsResolved).toHaveBeenCalledTimes(1)
    expect(publishUiRequestsResolved).toHaveBeenCalledWith('s1', ['req-9'], 'responded')
    expect(replies).toEqual([{ id: 'm1', type: 'pong', payload: {} }])
  })

  it('plugin.uiResponse 命中且旧客户端未带 sessionId → 终结帧会话键回退广播期固化的 entry.sessionId', async () => {
    const { replies, handler, publishUiRequestsResolved } = makeHandler({
      handleUiResponse: vi.fn().mockReturnValue({ requestId: 'req-9', sessionId: 's-legacy' }),
    })
    await handler.handlePluginMessage(buildMsg('plugin.uiResponse', { requestId: 'req-9', result: true }), WS)
    expect(publishUiRequestsResolved).toHaveBeenCalledWith('s-legacy', ['req-9'], 'responded')
    expect(replies).toEqual([{ id: 'm1', type: 'pong', payload: {} }])
  })

  it('plugin.uiResponse 命中：客户端 sessionId 与服务端权威不一致 → 只用权威分区发帧 + warn 留痕', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { replies, handler, publishUiRequestsResolved } = makeHandler({
        handleUiResponse: vi.fn().mockReturnValue({ requestId: 'req-9', sessionId: 's-auth' }),
      })
      await handler.handlePluginMessage(
        buildMsg('plugin.uiResponse', { requestId: 'req-9', result: true, sessionId: 's-forged' }),
        WS,
      )
      expect(publishUiRequestsResolved).toHaveBeenCalledTimes(1)
      expect(publishUiRequestsResolved).toHaveBeenCalledWith('s-auth', ['req-9'], 'responded')
      expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('sessionId mismatch'))).toBe(true)
      expect(replies).toEqual([{ id: 'm1', type: 'pong', payload: {} }])
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('plugin.uiResponse 命中：非法/空缺 sid 守卫——空串客户端 sid 且权威缺失 → 不发终结帧（不建脏 sessionId 桶）', async () => {
    const { replies, handler, publishUiRequestsResolved } = makeHandler({
      handleUiResponse: vi.fn().mockReturnValue({ requestId: 'req-9' }),
    })
    await handler.handlePluginMessage(
      buildMsg('plugin.uiResponse', { requestId: 'req-9', result: true, sessionId: '' }),
      WS,
    )
    expect(publishUiRequestsResolved).not.toHaveBeenCalled()
    expect(replies).toEqual([{ id: 'm1', type: 'pong', payload: {} }])
  })

  it('plugin.uiResponse miss → 回 unknown_request 拒绝错（带会话与 hint，不再静默 pong）', async () => {
    const { replies, errors, handler, publishUiRequestsResolved } = makeHandler({
      handleUiResponse: vi.fn().mockReturnValue(null),
    })
    await handler.handlePluginMessage(
      buildMsg('plugin.uiResponse', { requestId: 'req-ghost', result: true, sessionId: 's1' }),
      WS,
    )
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({ code: 'extension_response_unknown_request', id: 'm1' })
    expect(errors[0]?.details?.sessionId).toBe('s1')
    expect(typeof errors[0]?.details?.hint).toBe('string')
    expect(publishUiRequestsResolved).not.toHaveBeenCalled()
    expect(replies).toHaveLength(0)
  })

  it('plugin.uiResponse miss：空串/非串客户端 sessionId 不进错误详情（守卫退化）', async () => {
    const { errors, handler } = makeHandler({
      handleUiResponse: vi.fn().mockReturnValue(null),
    })
    await handler.handlePluginMessage(
      buildMsg('plugin.uiResponse', { requestId: 'req-ghost', result: true, sessionId: '' }),
      WS,
    )
    expect(errors).toHaveLength(1)
    expect(errors[0]?.code).toBe('extension_response_unknown_request')
    expect(errors[0]?.details?.sessionId).toBeUndefined()
  })

  it('plugin.mountPoints.sync → syncMountPoints（覆盖式整表）+ reply pong {}', async () => {
    const { replies, handler, pluginService } = makeHandler()
    await handler.handlePluginMessage(buildMsg('plugin.mountPoints.sync', { mountPoints: ['a', 'b'] }), WS)
    expect(pluginService.syncMountPoints).toHaveBeenCalledWith(['a', 'b'])
    expect(replies).toEqual([{ id: 'm1', type: 'pong', payload: {} }])
  })
})
describe('PluginMessageHandler — plugin.invoke / plugin.uiEvent / 清单域（provider-plugin-access D8/D9/U5）', () => {
  it('plugin.invoke → invokePlugin(pluginId, method, params) + reply plugin.invoke { result }', async () => {
    const { replies, handler, pluginService } = makeHandler({
      invokePlugin: vi.fn().mockResolvedValue({ loggedIn: true }),
    })
    await handler.handlePluginMessage(buildMsg('plugin.invoke', {
      pluginId: 'wool-workbuddy',
      method: 'getStatus',
      params: { providerId: 'wool-workbuddy' },
    }), WS)
    expect(pluginService.invokePlugin).toHaveBeenCalledWith('wool-workbuddy', 'getStatus', { providerId: 'wool-workbuddy' })
    expect(replies).toEqual([{ id: 'm1', type: 'plugin.invoke', payload: { result: { loggedIn: true } } }])
  })

  it('plugin.invoke method 缺失/空串 → INVALID_ARGS，不触执行链', async () => {
    const { errors, handler, pluginService } = makeHandler()
    await handler.handlePluginMessage(buildMsg('plugin.invoke', { pluginId: 'p1', method: '' }), WS)
    expect(errors[0]).toMatchObject({ code: 'INVALID_ARGS', id: 'm1' })
    expect(pluginService.invokePlugin).not.toHaveBeenCalled()
  })

  it('plugin.uiEvent 合法值（标量 / 两层容器）→ deliverPluginUiEvent 原样透传 + reply pong', async () => {
    const { replies, handler, pluginService } = makeHandler()
    // 深度 2 容器（root + 一层）+ 标量叶子 + 标量本身，两种形态都合法
    await handler.handlePluginMessage(buildMsg('plugin.uiEvent', {
      pluginId: 'wool-workbuddy',
      viewId: 'authorize',
      componentId: 'pat',
      event: 'change',
      value: { form: { token: 'abc', remember: true } },
    }), WS)
    expect(pluginService.deliverPluginUiEvent).toHaveBeenCalledWith(
      'wool-workbuddy', 'authorize', 'pat', 'change', { form: { token: 'abc', remember: true } },
    )
    expect(replies).toEqual([{ id: 'm1', type: 'pong', payload: {} }])

    await handler.handlePluginMessage(buildMsg('plugin.uiEvent', {
      pluginId: 'wool-workbuddy', viewId: 'authorize', componentId: 'pat', event: 'change', value: 'scalar-token',
    }), WS)
    expect(pluginService.deliverPluginUiEvent).toHaveBeenCalledTimes(2)
  })

  it('plugin.uiEvent 值深度 > 2 → INVALID_ARGS，不投递（D8 形状校验）', async () => {
    const { errors, handler, pluginService } = makeHandler()
    await handler.handlePluginMessage(buildMsg('plugin.uiEvent', {
      pluginId: 'wool-workbuddy',
      viewId: 'authorize',
      componentId: 'pat',
      event: 'change',
      value: { a: { b: { c: 'too-deep' } } },
    }), WS)
    expect(errors[0]).toMatchObject({ code: 'INVALID_ARGS', id: 'm1' })
    expect(errors[0]?.message).toContain('at most 2 levels')
    expect(pluginService.deliverPluginUiEvent).not.toHaveBeenCalled()
  })

  it('plugin.uiEvent 非标量叶子（函数等）→ INVALID_ARGS，不投递', async () => {
    const { errors, handler, pluginService } = makeHandler()
    await handler.handlePluginMessage(buildMsg('plugin.uiEvent', {
      pluginId: 'wool-workbuddy',
      viewId: 'authorize',
      componentId: 'pat',
      event: 'change',
      value: { cb: () => undefined },
    }), WS)
    expect(errors[0]).toMatchObject({ code: 'INVALID_ARGS' })
    expect(pluginService.deliverPluginUiEvent).not.toHaveBeenCalled()
  })

  it('plugin.uiEvent 路由字段缺失 → INVALID_ARGS（componentId / event 非空字符串）', async () => {
    const { errors, handler, pluginService } = makeHandler()
    await handler.handlePluginMessage(buildMsg('plugin.uiEvent', {
      pluginId: 'wool-workbuddy', viewId: 'authorize', componentId: '', event: 'change', value: 'x',
    }), WS)
    expect(errors[0]).toMatchObject({ code: 'INVALID_ARGS' })
    expect(pluginService.deliverPluginUiEvent).not.toHaveBeenCalled()
  })

  it('plugin.listAvailable / plugin.catalog → reply 同名帧（清单 service 回复透传）', async () => {
    const available = { plugins: [{ packageName: '@acme/plugin-wool-workbuddy', pluginId: 'wool-workbuddy', displayName: 'WorkBuddy', pluginVersion: '1.0.0', installed: false }] }
    const catalog = { entries: [{ packageName: '@acme/plugin-wool-workbuddy', pluginId: 'wool-workbuddy', displayName: 'WorkBuddy', pluginVersion: '1.0.0' }] }
    const { replies, handler } = makeHandler({
      listAvailablePlugins: vi.fn().mockResolvedValue(available),
      getPluginCatalog: vi.fn().mockResolvedValue(catalog),
    })

    await handler.handlePluginMessage(buildMsg('plugin.listAvailable', {}), WS)
    await handler.handlePluginMessage(buildMsg('plugin.catalog', {}), WS)

    expect(replies).toEqual([
      { id: 'm1', type: 'plugin.listAvailable', payload: available },
      { id: 'm1', type: 'plugin.catalog', payload: catalog },
    ])
  })
})
describe('PluginMessageHandler — plugin.config.*', () => {
  it('config.get 带 key → reply plugin:config 单键包装', async () => {
    // key 路径：getPluginConfig(pluginId, key) 返回该 key 的值，handler 包装为 { [key]: value }
    const { replies, handler, pluginService } = makeHandler({ getPluginConfig: vi.fn().mockResolvedValue('dark') })
    await handler.handlePluginMessage(buildMsg('plugin.config.get', { pluginId: 'p7', key: 'theme' }), WS)
    expect(pluginService.getPluginConfig).toHaveBeenCalledWith('p7', 'theme')
    expect(replies).toEqual([{ id: 'm1', type: 'plugin:config', payload: { pluginId: 'p7', config: { theme: 'dark' } } }])
  })

  it('config.get key 缺省 → __all__ 整包路径（config 原样返回）', async () => {
    const allConfig = { theme: 'dark', level: 2 }
    const { replies, handler, pluginService } = makeHandler({ getPluginConfig: vi.fn().mockResolvedValue(allConfig) })
    await handler.handlePluginMessage(buildMsg('plugin.config.get', { pluginId: 'p7' }), WS)
    expect(pluginService.getPluginConfig).toHaveBeenCalledWith('p7', undefined)
    expect(replies).toEqual([{ id: 'm1', type: 'plugin:config', payload: { pluginId: 'p7', config: allConfig } }])
  })

  it('config.set → setPluginConfig + getPluginConfig 全量回读 + reply plugin:config', async () => {
    const allConfig = { key1: 'v1' }
    const { replies, handler, pluginService } = makeHandler({ getPluginConfig: vi.fn().mockResolvedValue(allConfig) })
    await handler.handlePluginMessage(buildMsg('plugin.config.set', { pluginId: 'p8', key: 'key1', value: 'v1' }), WS)
    expect(pluginService.setPluginConfig).toHaveBeenCalledWith('p8', 'key1', 'v1')
    expect(pluginService.getPluginConfig).toHaveBeenCalledTimes(1)
    expect(pluginService.getPluginConfig).toHaveBeenCalledWith('p8')
    expect(replies).toEqual([{ id: 'm1', type: 'plugin:config', payload: { pluginId: 'p8', config: allConfig } }])
  })
})
describe('PluginMessageHandler — plugin.install 三分支', () => {
  it('packageSpec 缺失 → sendError invalid_params Missing packageSpec，不调 installPlugin', async () => {
    const { replies, errors, handler, pluginService } = makeHandler()
    await handler.handlePluginMessage(buildMsg('plugin.install', {}), WS)
    expect(errors).toEqual([{ code: 'invalid_params', message: 'Missing packageSpec', id: 'm1' }])
    expect(replies).toHaveLength(0)
    expect(pluginService.installPlugin).not.toHaveBeenCalled()
  })

  it('安装成功 → reply config.plugins（重取 discovered）', async () => {
    const discovered = [{ id: 'p9' }]
    const { replies, errors, handler, pluginService } = makeHandler({
      installPlugin: vi.fn().mockResolvedValue({ success: true }),
      getDiscoveredPlugins: vi.fn().mockReturnValue(discovered),
    })
    await handler.handlePluginMessage(buildMsg('plugin.install', { packageSpec: 'spec-1' }), WS)
    expect(pluginService.installPlugin).toHaveBeenCalledWith('spec-1')
    expect(replies).toEqual([{ id: 'm1', type: 'config.plugins', payload: { plugins: discovered } }])
    expect(errors).toHaveLength(0)
  })

  it('安装失败 → sendError install_failed（result.error 透传）', async () => {
    const { replies, errors, handler, pluginService } = makeHandler({
      installPlugin: vi.fn().mockResolvedValue({ success: false, error: 'registry unreachable' }),
    })
    await handler.handlePluginMessage(buildMsg('plugin.install', { packageSpec: 'spec-2' }), WS)
    expect(errors).toEqual([{ code: 'install_failed', message: 'registry unreachable', id: 'm1' }])
    expect(replies).toHaveLength(0)
  })

  it('安装失败且 error 缺省 → sendError install_failed Install failed（兜底文案）', async () => {
    const { errors, handler } = makeHandler({
      installPlugin: vi.fn().mockResolvedValue({ success: false }),
    })
    await handler.handlePluginMessage(buildMsg('plugin.install', { packageSpec: 'spec-3' }), WS)
    expect(errors).toEqual([{ code: 'install_failed', message: 'Install failed', id: 'm1' }])
  })
})
describe('PluginMessageHandler — 落空语义与 handles 清单', () => {
  it('未知 type（不在分发表）→ sendError(handler_not_registered)：无 service 调用、无 reply（RT-1#6 显形）', async () => {
    const { replies, errors, handler, pluginService } = makeHandler()
    await expect(handler.handlePluginMessage(buildMsg('plugin.unknown.future', {}), WS)).resolves.toBeUndefined()
    expect(replies).toHaveLength(0)
    // 落空不再静默（RT-1#6）：显式 error 信封让前端 pending Promise 立即失败，而非等到泛化超时。
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({
      id: 'm1',
      code: 'handler_not_registered',
      message: expect.stringContaining('plugin.unknown.future'),
    })
    expect(pluginService.getDiscoveredPlugins).not.toHaveBeenCalled()
  })

  it('handles 清单含全部 22 个 plugin.* type', () => {
    const { handler } = makeHandler()
    expect(handler.handles).toHaveLength(22)
    expect(handler.handles).toEqual(expect.arrayContaining([
      'plugin.list', 'plugin.toggle', 'plugin.uninstall', 'plugin.approvePermissions', 'plugin.revokePermissions',
      'plugin.denyPermissions',
      'plugin.executeCommand', 'plugin.config.get', 'plugin.config.set', 'plugin.install', 'plugin.uiResponse',
      'plugin.mountPoints.sync', 'plugin.ui.snapshot',
      // provider-plugin-access U2 裁决①：挂载位分区清理（家族切换防陈旧）
      'plugin.ui.clearMount',
      // provider-plugin-access D9/D8/U5：plugin.invoke 业务方法调用、plugin.uiEvent 输入
      // 值回传、清单域两个无参只读 RPC
      'plugin.invoke', 'plugin.uiEvent', 'plugin.listAvailable', 'plugin.catalog',
      // provider-plugin-access U4/U6：两段式安装（prepare 确认停点 / confirm 提交 / cancel 清暂存）
      'plugin.prepareInstall', 'plugin.confirmInstall', 'plugin.cancelInstall',
      // 版本选择步（fd3d42084 新增，曾漏登记 handles → 路由层 unknown_type，route-coverage 门禁在案）
      'plugin.listVersions',
    ]))
  })
})
});

// ======================================================================
// ← test/plugin-agent-real.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-agent-real', () => {
describe('plugin-agent-real', () => {
/**
 * Plugin Agent API — 真实 handler 测试
 *
 * 验证 setModel→switchModel、getModel→activeSession.modelId、
 * getActiveTools→toolRegistry schemas、getThinkingLevel 默认值。
 */

// ── Fixtures ──────────────────────────────────────────────────

function createMockBroker_m2(): IMessageBroker {
  return {
    send: vi.fn(),
    broadcast: vi.fn(),
    sendError: vi.fn(),
  }
}

/**
 * [W3] records = lifecycle 注册表记录最小形状（IManagedSessionView 的 modelId /
 * thinkingLevel 双写缓存字段）——getModel / getThinkingLevel 的读点已从 SessionSummary
 * 改到注册表记录（SessionSummary 三状态字段删除），测试经本参数接线同值记录。
 */
function createMockSessionService_m2(
  sessions: SessionSummary[] = [],
  records: Array<{ id: string; modelId?: string; thinkingLevel?: string }> = [],
): ISessionService {
  const sessionMap = new Map(sessions.map(s => [s.id, s]))
  const recordMap = new Map(records.map(r => [r.id, r]))
  const groups: SessionGroup[] = sessions.length > 0
    ? [{ cwd: sessions[0].cwd, sessions }]
    : []

  return {
    listPersistedSessions: vi.fn().mockReturnValue(groups),
    getSummary: vi.fn((id: string) => sessionMap.get(id)),
    getSession: vi.fn((id: string) => recordMap.get(id)),
    sendMessage: vi.fn().mockResolvedValue(undefined),
    switchModel: vi.fn().mockResolvedValue('provider/model-b'),
    setThinkingLevel: vi.fn().mockResolvedValue('off'),
    create: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    renameSession: vi.fn().mockResolvedValue(undefined),
    abort: vi.fn().mockResolvedValue(undefined),
    compact: vi.fn().mockResolvedValue(undefined),
    getHistory: vi.fn().mockResolvedValue([]),
    restoreSession: vi.fn().mockResolvedValue(undefined),
    hasActiveSession: vi.fn().mockReturnValue(true),
    getRpcClient: vi.fn().mockReturnValue(undefined),
    destroyAll: vi.fn().mockResolvedValue(undefined),
  } as unknown as ISessionService
}

function createService_m2(sessionService?: ISessionService, modelService?: IPluginServiceDeps['modelService']): PluginService {
  const broker = createMockBroker_m2()
  const registry = new PluginRegistry('/tmp/fake-project', '/tmp/fake-project')
  const deps: IPluginServiceDeps = {
    sessionService,
    modelService,
  }
  return new PluginService(registry, broker, deps)
}

async function callMethod(service: PluginService, method: string, params: Record<string, unknown>): Promise<unknown> {
  const svc = service as unknown as {
    registerRpcMethods(): void
    rpcServer: { methods: Map<string, (params: Record<string, unknown>) => Promise<unknown>> }
  }
  svc.registerRpcMethods()
  const handler = svc.rpcServer.methods.get(method)
  if (!handler) throw new Error(`Method not registered: ${method}`)
  return handler(params)
}

// ══════════════════════════════════════════════════════════════════
// Tests
// ══════════════════════════════════════════════════════════════════

describe('Agent RPC Handlers — real implementation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearActiveSessionCache()
  })

  it('getModel returns active session modelId', async () => {
    const session: SessionSummary = {
      id: 's1', label: 'S1', cwd: '/work', status: 'active',
      lastActiveAt: Date.now(),
    }
    const sessionService = createMockSessionService_m2([session], [{ id: 's1', modelId: 'openai/gpt-4' }])
    const service = createService_m2(sessionService)

    const model = await callMethod(service, 'plugin.agent.getModel', {})
    expect(model).toBe('openai/gpt-4')
  })

  it('getModel returns empty string when no active session', async () => {
    const session: SessionSummary = {
      id: 's1', label: 'S1', cwd: '/work', status: 'idle',
      lastActiveAt: Date.now(),
    }
    const sessionService = createMockSessionService_m2([session])
    const service = createService_m2(sessionService)

    const model = await callMethod(service, 'plugin.agent.getModel', {})
    expect(model).toBe('')
  })

  it('setModel calls switchModel on active session', async () => {
    const session: SessionSummary = {
      id: 's1', label: 'S1', cwd: '/work', status: 'active',
      lastActiveAt: Date.now(),
    }
    const sessionService = createMockSessionService_m2([session])
    const service = createService_m2(sessionService)

    await callMethod(service, 'plugin.agent.setModel', { model: 'openai/gpt-4' })
    expect(sessionService.switchModel).toHaveBeenCalledWith('s1', 'openai', 'gpt-4')
  })

  it('setModel is silently ignored when no active session', async () => {
    const sessionService = createMockSessionService_m2([])
    const service = createService_m2(sessionService)

    await callMethod(service, 'plugin.agent.setModel', { model: 'openai/gpt-4' })
    expect(sessionService.switchModel).not.toHaveBeenCalled()
  })

  it('getThinkingLevel returns "off" when no active session', async () => {
    const service = createService_m2(createMockSessionService_m2())

    const level = await callMethod(service, 'plugin.agent.getThinkingLevel', {})
    expect(level).toBe('off')
  })

  it('getThinkingLevel returns active session thinkingLevel', async () => {
    const session: SessionSummary = {
      id: 's1', label: 'S1', cwd: '/work', status: 'active',
      lastActiveAt: Date.now(),
    }
    const sessionService = createMockSessionService_m2([session], [{ id: 's1', thinkingLevel: 'high' }])
    const service = createService_m2(sessionService)

    const level = await callMethod(service, 'plugin.agent.getThinkingLevel', {})
    expect(level).toBe('high')
  })

  it('getThinkingLevel returns "off" when active session has undefined thinkingLevel', async () => {
    const session: SessionSummary = {
      id: 's1', label: 'S1', cwd: '/work', status: 'active',
      lastActiveAt: Date.now(),
    }
    // W3：注册表记录无 thinkingLevel 缓存值（undefined）→ 'off' 兜底
    const sessionService = createMockSessionService_m2([session], [{ id: 's1' }])
    const service = createService_m2(sessionService)

    const level = await callMethod(service, 'plugin.agent.getThinkingLevel', {})
    expect(level).toBe('off')
  })

  it('setThinkingLevel is silently accepted', async () => {
    const service = createService_m2(createMockSessionService_m2())

    // Should not throw
    await callMethod(service, 'plugin.agent.setThinkingLevel', { level: 'max' })
  })

  it('getActiveTools returns tool schema names from toolRegistry', async () => {
    const service = createService_m2(createMockSessionService_m2())
    const svc = service as unknown as {
      registerRpcMethods(): void
      rpcServer: { methods: Map<string, (params: Record<string, unknown>) => Promise<unknown>> }
      toolRegistry: Map<string, { schema: { name: string } }>
    }

    // Inject tool entries into registry
    svc.toolRegistry.set('p1:toolA', { schema: { name: 'toolA' } })
    svc.toolRegistry.set('p1:toolB', { schema: { name: 'toolB' } })

    const tools = await callMethod(service, 'plugin.agent.getActiveTools', {})
    expect(tools).toEqual(['toolA', 'toolB'])
  })

  it('getActiveTools returns empty array when no tools', async () => {
    const service = createService_m2(createMockSessionService_m2())

    const tools = await callMethod(service, 'plugin.agent.getActiveTools', {})
    expect(tools).toEqual([])
  })

  it('falls back to stub when sessionService is undefined', async () => {
    const broker = createMockBroker_m2()
    const registry = new PluginRegistry('/tmp/fake-project', '/tmp/fake-project')
    const service = new PluginService(registry, broker)

    const model = await callMethod(service, 'plugin.agent.getModel', {})
    expect(model).toBe('')

    const tools = await callMethod(service, 'plugin.agent.getActiveTools', {})
    expect(tools).toEqual([])
  })
})

/**
 * U6 回执普查降级检查（C-pi-13 消费方契约）：setModel / setThinkingLevel 的 reply
 * 是 pi 生效值（pi pattern 换模 / 钳制时 ≠ 请求值），消费端必须处理空串降级、
 * 禁乐观写请求值。检查分支零覆盖即契约无锁定。
 */
describe('Agent RPC Handlers — U6 降级检查返回空串', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearActiveSessionCache()
  })

  it('setModel：无 sessionService → 返回空串（检查分支 1）', async () => {
    const broker = createMockBroker_m2()
    const registry = new PluginRegistry('/tmp/fake-project', '/tmp/fake-project')
    const service = new PluginService(registry, broker)

    const result = await callMethod(service, 'plugin.agent.setModel', { model: 'openai/gpt-4' })
    expect(result).toBe('')
  })

  it('setModel：无活跃 session → 返回空串且不触达 switchModel（检查分支 2）', async () => {
    const sessionService = createMockSessionService_m2([])
    const service = createService_m2(sessionService)

    const result = await callMethod(service, 'plugin.agent.setModel', { model: 'openai/gpt-4' })
    expect(result).toBe('')
    expect(sessionService.switchModel).not.toHaveBeenCalled()
  })

  it('setModel：复合串无 "/"（parts < MIN_MODEL_PARTS）→ 返回空串且不触达 switchModel（检查分支 3）', async () => {
    const session: SessionSummary = {
      id: 's1', label: 'S1', cwd: '/work', status: 'active',
      lastActiveAt: Date.now(),
    }
    const sessionService = createMockSessionService_m2([session])
    const service = createService_m2(sessionService)

    const result = await callMethod(service, 'plugin.agent.setModel', { model: 'gpt-4' })
    expect(result).toBe('')
    expect(sessionService.switchModel).not.toHaveBeenCalled()
  })

  it('setModel：活跃 session + 合法复合串 → 返回 switchModel 的生效值（回执契约正向锚点）', async () => {
    const session: SessionSummary = {
      id: 's1', label: 'S1', cwd: '/work', status: 'active',
      lastActiveAt: Date.now(),
    }
    const sessionService = createMockSessionService_m2([session])
    const service = createService_m2(sessionService)

    const result = await callMethod(service, 'plugin.agent.setModel', { model: 'openai/gpt-4' })
    // 请求 'openai/gpt-4'，mock 的 sessionService.switchModel 返回生效值 'provider/model-b'
    expect(result).toBe('provider/model-b')
  })

  it('setThinkingLevel：无 sessionService → 返回空串（检查分支 1）', async () => {
    const broker = createMockBroker_m2()
    const registry = new PluginRegistry('/tmp/fake-project', '/tmp/fake-project')
    const service = new PluginService(registry, broker)

    const result = await callMethod(service, 'plugin.agent.setThinkingLevel', { level: 'max' })
    expect(result).toBe('')
  })

  it('setThinkingLevel：无活跃 session → 返回空串（检查分支 2）', async () => {
    const sessionService = createMockSessionService_m2([])
    const service = createService_m2(sessionService)

    const result = await callMethod(service, 'plugin.agent.setThinkingLevel', { level: 'max' })
    expect(result).toBe('')
    expect((sessionService.setThinkingLevel as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled()
  })

  it('setThinkingLevel：活跃 session → 返回 setThinkingLevel 的生效档（回执契约正向锚点）', async () => {
    const session: SessionSummary = {
      id: 's1', label: 'S1', cwd: '/work', status: 'active',
      lastActiveAt: Date.now(),
    }
    const sessionService = createMockSessionService_m2([session])
    ;(sessionService.setThinkingLevel as ReturnType<typeof vi.fn>).mockResolvedValue('high')
    const service = createService_m2(sessionService)

    // 请求 max，pi 钳制后生效档 high（事故 B 形态）——回执返回生效档而非请求值
    const result = await callMethod(service, 'plugin.agent.setThinkingLevel', { level: 'max' })
    expect(result).toBe('high')
    expect(sessionService.setThinkingLevel).toHaveBeenCalledWith('s1', 'max')
  })

  it('setModel：deps 注入 modelService → 委托 modelService.switchModel 原样返回生效值（生产主臂锚点，session-only 兜底臂零触达）', async () => {
    const session: SessionSummary = {
      id: 's1', label: 'S1', cwd: '/work', status: 'active',
      lastActiveAt: Date.now(),
    }
    const sessionService = createMockSessionService_m2([session])
    const modelService = {
      switchModel: vi.fn().mockResolvedValue('provider/model-unified'),
      setThinkingLevel: vi.fn().mockResolvedValue('high'),
    } as unknown as IPluginServiceDeps['modelService']
    const service = createService_m2(sessionService, modelService)

    const result = await callMethod(service, 'plugin.agent.setModel', { model: 'openai/gpt-4' })
    // 委托返回行是回执契约承重点：若 return 丢失（回执退化为 undefined）此断言红
    expect(result).toBe('provider/model-unified')
    expect(modelService!.switchModel).toHaveBeenCalledWith('s1', 'openai', 'gpt-4')
    // 主臂命中时 session-only fallback 臂不触达
    expect(sessionService.switchModel).not.toHaveBeenCalled()
  })

  it('setThinkingLevel：deps 注入 modelService → 委托 modelService.setThinkingLevel 原样返回生效档（生产主臂锚点）', async () => {
    const session: SessionSummary = {
      id: 's1', label: 'S1', cwd: '/work', status: 'active',
      lastActiveAt: Date.now(),
    }
    const sessionService = createMockSessionService_m2([session])
    const modelService = {
      switchModel: vi.fn().mockResolvedValue('provider/model-unified'),
      setThinkingLevel: vi.fn().mockResolvedValue('high'),
    } as unknown as IPluginServiceDeps['modelService']
    const service = createService_m2(sessionService, modelService)

    const result = await callMethod(service, 'plugin.agent.setThinkingLevel', { level: 'max' })
    expect(result).toBe('high')
    expect(modelService!.setThinkingLevel).toHaveBeenCalledWith('s1', 'max')
    expect(sessionService.setThinkingLevel).not.toHaveBeenCalled()
  })
})
})
describe('plugin-session-real', () => {
/**
 * Plugin Session API — 真实 handler 测试
 *
 * 验证 listSessions/getSession/getActiveSession/sendMessage
 * 通过 deps.sessionService 真实调用（mock ISessionService）。
 */

// ── Fixtures ──────────────────────────────────────────────────

function createMockBroker_m2(): IMessageBroker {
  return {
    send: vi.fn(),
    broadcast: vi.fn(),
    sendError: vi.fn(),
  }
}

function createSessionSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-1',
    label: 'Test Session',
    cwd: '/project',
    status: 'active',
    lastActiveAt: Date.now(),
    ...overrides,
  }
}

function createMockSessionService_m2(sessions: SessionSummary[] = []): ISessionService {
  const sessionMap = new Map(sessions.map(s => [s.id, s]))

  const groups: SessionGroup[] = sessions.length > 0
    ? [{ cwd: sessions[0].cwd, sessions }]
    : []

  return {
    listPersistedSessions: vi.fn().mockReturnValue(groups),
    getSummary: vi.fn((id: string) => sessionMap.get(id)),
    sendMessage: vi.fn().mockResolvedValue({ blocked: false }),
    create: vi.fn().mockResolvedValue(createSessionSummary()),
    delete: vi.fn().mockResolvedValue(undefined),
    renameSession: vi.fn().mockResolvedValue(undefined),
    abort: vi.fn().mockResolvedValue(undefined),
    switchModel: vi.fn().mockResolvedValue('provider/model-a'),
    compact: vi.fn().mockResolvedValue(undefined),
    getHistory: vi.fn().mockResolvedValue([]),
    restoreSession: vi.fn().mockResolvedValue(createSessionSummary()),
    hasActiveSession: vi.fn().mockReturnValue(true),
    getRpcClient: vi.fn().mockReturnValue(undefined),
    destroyAll: vi.fn().mockResolvedValue(undefined),
  } as unknown as ISessionService
}

/** Create PluginService with injected deps */
function createService_m2(sessionService?: ISessionService): PluginService {
  const broker = createMockBroker_m2()
  const registry = new PluginRegistry('/tmp/fake-project', '/tmp/fake-project')
  const deps: IPluginServiceDeps = {
    sessionService,
  }
  return new PluginService(registry, broker, deps)
}

/** Access RPC server internals for testing */
function getServiceInternals(service: PluginService) {
  const svc = service as unknown as {
    registerRpcMethods(): void
    rpcServer: { methods: Map<string, (params: Record<string, unknown>) => Promise<unknown>> }
  }
  svc.registerRpcMethods()
  return svc
}

/** Call a registered RPC method by name */
async function callMethod(service: PluginService, method: string, params: Record<string, unknown>): Promise<unknown> {
  const internals = getServiceInternals(service)
  const handler = internals.rpcServer.methods.get(method)
  if (!handler) throw new Error(`Method not registered: ${method}`)
  return handler(params)
}

// ══════════════════════════════════════════════════════════════════
// Tests
// ══════════════════════════════════════════════════════════════════

describe('Session RPC Handlers — real sessionService calls', () => {
  let mockSessionService: ISessionService

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('listSessions returns SessionInfo[] from sessionService', async () => {
    const s1 = createSessionSummary({ id: 's1', label: 'S1', status: 'active' })
    const s2 = createSessionSummary({ id: 's2', label: 'S2', status: 'idle' })
    mockSessionService = createMockSessionService_m2([s1, s2])
    const service = createService_m2(mockSessionService)

    const result = await callMethod(service, 'plugin.sessions.list', {})
    const list = result as Array<{ id: string; label: string; status: string }>

    expect(list).toHaveLength(2)
    expect(list[0].id).toBe('s1')
    expect(list[0].label).toBe('S1')
    expect(list[0].status).toBe('active')
    expect(list[1].id).toBe('s2')
  })

  it('getSession returns SessionInfo for known session', async () => {
    const s1 = createSessionSummary({ id: 's1', cwd: '/work' })
    mockSessionService = createMockSessionService_m2([s1])
    const service = createService_m2(mockSessionService)

    const result = await callMethod(service, 'plugin.sessions.get', { sessionId: 's1' })

    expect(result).toBeDefined()
    const info = result as { id: string; cwd: string }
    expect(info.id).toBe('s1')
    expect(info.cwd).toBe('/work')
  })

  it('getSession returns undefined for unknown session', async () => {
    mockSessionService = createMockSessionService_m2([])
    const service = createService_m2(mockSessionService)

    const result = await callMethod(service, 'plugin.sessions.get', { sessionId: 'nonexistent' })
    expect(result).toBeUndefined()
  })

  it('getActiveSession returns the active session', async () => {
    const active = createSessionSummary({ id: 'active-1', status: 'active' })
    const idle = createSessionSummary({ id: 'idle-1', status: 'idle' })
    mockSessionService = createMockSessionService_m2([active, idle])
    const service = createService_m2(mockSessionService)

    const result = await callMethod(service, 'plugin.sessions.getActive', {})

    expect(result).toBeDefined()
    const info = result as { id: string }
    expect(info.id).toBe('active-1')
  })

  it('getActiveSession returns undefined when no active session', async () => {
    const idle = createSessionSummary({ id: 'idle-1', status: 'idle' })
    mockSessionService = createMockSessionService_m2([idle])
    const service = createService_m2(mockSessionService)

    const result = await callMethod(service, 'plugin.sessions.getActive', {})
    expect(result).toBeUndefined()
  })

  it('sendMessage calls sessionService.sendMessage', async () => {
    mockSessionService = createMockSessionService_m2([
      createSessionSummary({ id: 's1' }),
    ])
    const service = createService_m2(mockSessionService)

    await callMethod(service, 'plugin.sessions.sendMessage', {
      sessionId: 's1',
      role: 'user',
      content: 'Hello',
    })

    // [D6/u5b] 透传链：dispatcher 签名 (sessionId, content, images?, clientUuid?, requireCommand?)
    expect(mockSessionService.sendMessage).toHaveBeenCalledWith('s1', 'Hello', undefined, undefined, undefined)
  })

  it('falls back to stub when sessionService is undefined', async () => {
    const broker = createMockBroker_m2()
    const registry = new PluginRegistry('/tmp/fake-project', '/tmp/fake-project')
    // No deps → sessionService is undefined
    const service = new PluginService(registry, broker)

    const list = await callMethod(service, 'plugin.sessions.list', {})
    expect(list).toEqual([])

    const single = await callMethod(service, 'plugin.sessions.get', { sessionId: 'x' })
    expect(single).toBeUndefined()

    const active = await callMethod(service, 'plugin.sessions.getActive', {})
    expect(active).toBeUndefined()

    // sendMessage should not throw
    await callMethod(service, 'plugin.sessions.sendMessage', {
      sessionId: 'x',
      role: 'user',
      content: 'test',
    })
  })
})
})
});

// ======================================================================
// ← test/plugin-demo-e2e.test.ts
// ======================================================================

// ── Helpers ──────────────────────────────────────────────────────

/** Path to the demo plugin directory */
const DEMO_DIR = join(__dirname, '../../../..', 'src', 'plugins', 'demo')


/** Creates a mock PluginContext with spy implementations */
function createMockContext(): {
  context: PluginContext
  registeredTools: Array<{ name: string; description: string }>
  registeredHooks: Array<string>
  notifications: Array<{ level: string; message: string }>
} {
  const registeredTools: Array<{ name: string; description: string }> = []
  const registeredHooks: Array<string> = []
  const notifications: Array<{ level: string; message: string }> = []

  const context: PluginContext = {
    pluginId: 'demo-plugin',
    pluginPath: DEMO_DIR,
    globalState: {
      get: vi.fn(async () => undefined),
      set: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
      keys: vi.fn(async () => []),
    },
    workspaceState: {
      get: vi.fn(async () => undefined),
      set: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
      keys: vi.fn(async () => []),
    },
    api: {
      // ── tools ─────────────────────────────────────────────
      tools: {
        register: vi.fn(async (registration) => {
          registeredTools.push({ name: registration.name, description: registration.description })
          return `demo-plugin:${registration.name}`
        }),
        unregister: vi.fn(async () => {}),
      },
      // ── hooks ─────────────────────────────────────────────
      hooks: {
        onBeforeSendMessage: vi.fn(async (handler) => {
          registeredHooks.push('onBeforeSendMessage')
          // Store handler for later invocation in tests
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock context 未类型化私有字段 _hookHandlers，测试断言直读
          ;(context as any)._hookHandlers = (context as any)._hookHandlers || []
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock context 未类型化私有字段 _hookHandlers，测试断言直读
          ;(context as any)._hookHandlers.push(handler)
          return { dispose: () => {} }
        }),
        onBeforeToolCall: vi.fn(async () => ({ dispose: () => {} })),
        onAfterToolResult: vi.fn(async () => ({ dispose: () => {} })),
        onPiEvent: vi.fn(async () => ({ dispose: () => {} })),
      },
      // ── storage ──────────────────────────────────────────
      storage: {
        global: {
          get: vi.fn(async () => undefined),
          set: vi.fn(async () => {}),
          delete: vi.fn(async () => {}),
          keys: vi.fn(async () => []),
        },
        workspace: {
          get: vi.fn(async () => undefined),
          set: vi.fn(async () => {}),
          delete: vi.fn(async () => {}),
          keys: vi.fn(async () => []),
        },
      },
      // ── notify ────────────────────────────────────────────
      notify: {
        info: vi.fn(async (_msg: string) => {}),
        warning: vi.fn(async () => {}),
        error: vi.fn(async () => {}),
      },
      // ── sessions ─────────────────────────────────────────
      sessions: {
        list: vi.fn(async () => []),
        get: vi.fn(async () => undefined),
        getActive: vi.fn(async () => undefined),
        sendMessage: vi.fn(async () => ({ accepted: true })),
        readEntries: vi.fn(async () => ({ entries: [] })),
        getCommands: vi.fn(async () => []),
        onDidCreateSession: vi.fn(() => ({ dispose: () => {} })),
        onDidDestroySession: vi.fn(() => ({ dispose: () => {} })),
        onDidActivateSession: vi.fn(() => ({ dispose: () => {} })),
        onEntriesInvalidated: vi.fn(() => ({ dispose: () => {} })),
      },
      // ── events ────────────────────────────────────────────
      events: {
        on: vi.fn(() => ({ dispose: () => {} })),
        emit: vi.fn(),
        report: vi.fn(async () => ({ forwarded: true })),
      },
      // ── config ────────────────────────────────────────────
      config: {
        get: vi.fn(async () => undefined),
        getAll: vi.fn(async () => ({})),
        set: vi.fn(async () => {}),
      },
      // ── sessionData ───────────────────────────────────────
      sessionData: {
        get: vi.fn(async () => undefined),
        set: vi.fn(async () => {}),
        delete: vi.fn(async () => {}),
        keys: vi.fn(async () => []),
      },
      // ── ui ────────────────────────────────────────────────
      ui: {
        showSelect: vi.fn(async () => undefined),
        showConfirm: vi.fn(async () => false),
        showInput: vi.fn(async () => undefined),
        notify: vi.fn(async (level: string, message: string) => {
          notifications.push({ level, message })
        }),
        updateHeaderAction: vi.fn(async () => ({ updated: true })),
        openUrl: vi.fn(async () => ({ opened: true })),
      },
      // ── agent ─────────────────────────────────────────────
      agent: {
        setModel: vi.fn(async () => ''),
        getModel: vi.fn(async () => ''),
        getThinkingLevel: vi.fn(async () => 'high'),
        setThinkingLevel: vi.fn(async () => ''),
        getActiveTools: vi.fn(async () => []),
      },
      // ── workspace ─────────────────────────────────────────
      workspace: {
        rootPath: '/tmp/test-workspace',
        name: 'test-workspace',
        findFiles: vi.fn(async () => ['file1.ts', 'file2.ts']),
      },
      // ── commands / views（W1 类型层落地，mock 占位）───────
      commands: {
        register: vi.fn(async () => ({ dispose: () => {} })),
        unregister: vi.fn(async () => {}),
      },
      views: {
        update: vi.fn(async () => {}),
        listMountPoints: vi.fn(async () => []),
        onUiEvent: vi.fn(() => ({ dispose: () => {} })),
      },
      // ── providers（provider-plugin-access D4，mock 占位）──
      providers: {
        write: vi.fn(async () => ({ written: true as const, providerId: 'demo-provider' })),
        delete: vi.fn(async () => ({ deleted: false, providerId: 'demo-provider' })),
        credential: vi.fn(async () => ({ providerId: 'demo-provider', unsupported: 'command' } as const)),
      },
    },
    subscriptions: [],
  }

  return { context, registeredTools, registeredHooks, notifications }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-demo-e2e', () => {
// ── Tests ────────────────────────────────────────────────────────

describe('Demo Plugin E2E', () => {
  // ── TC-D01: package.json manifest is valid ──────────────────
  it('TC-D01: package.json manifest is correctly structured', async () => {
    const raw = await readFile(join(DEMO_DIR, 'package.json'), 'utf-8')
    const pkg: TaijiPackageJson = JSON.parse(raw)

    expect(pkg.name).toBe('demo-plugin')
    expect(pkg.version).toBeTruthy()  // version is bumped by release script
    expect(pkg.taijiPlugin).toBeDefined()
    expect(pkg.taijiPlugin.manifestVersion).toBe(1)
    expect(pkg.taijiPlugin.activationEvents).toContain('onStartupFinished')
    expect(pkg.taijiPlugin.trustLevel).toBe('sandbox')

    // contributes
    const contributes = pkg.taijiPlugin.contributes
    expect(contributes).toBeDefined()
    expect(contributes!.tools).toHaveLength(1)
    expect(contributes!.tools![0].name).toBe('demo_search')
    expect(contributes!.hooks).toContain('onBeforeSendMessage')

    // permissions
    expect(pkg.taijiPlugin.permissions).toContain('workspace:file:search')
  })

  // ── TC-D02: PluginModule type is correct ────────────────────
  it('TC-D02: PluginModule has activate and deactivate', async () => {
    // Dynamic import to get the plugin module
    const mod = await import(join(DEMO_DIR, 'index.ts'))
    const plugin: PluginModule = mod.default

    expect(typeof plugin.activate).toBe('function')
    expect(typeof plugin.deactivate).toBe('function')
  })

  // ── TC-D03: activate registers tools ────────────────────────
  it('TC-D03: activate registers the demo_search tool', async () => {
    const { context, registeredTools } = createMockContext()
    const mod = await import(join(DEMO_DIR, 'index.ts'))
    const plugin: PluginModule = mod.default

    await plugin.activate(context)

    expect(registeredTools).toHaveLength(1)
    expect(registeredTools[0].name).toBe('demo_search')
    expect(registeredTools[0].description).toContain('Search for files')
    expect(context.api.tools.register).toHaveBeenCalledOnce()
  })

  // ── TC-D04: activate registers hooks ────────────────────────
  it('TC-D04: activate registers onBeforeSendMessage hook', async () => {
    const { context, registeredHooks } = createMockContext()
    const mod = await import(join(DEMO_DIR, 'index.ts'))
    const plugin: PluginModule = mod.default

    await plugin.activate(context)

    expect(registeredHooks).toContain('onBeforeSendMessage')
    expect(context.api.hooks.onBeforeSendMessage).toHaveBeenCalledOnce()
  })

  // ── TC-D05: activate sends UI notification ──────────────────
  it('TC-D05: activate sends info notification', async () => {
    const { context, notifications } = createMockContext()
    const mod = await import(join(DEMO_DIR, 'index.ts'))
    const plugin: PluginModule = mod.default

    await plugin.activate(context)

    expect(notifications).toHaveLength(1)
    expect(notifications[0].level).toBe('info')
    expect(notifications[0].message).toContain('Demo plugin activated')
  })

  // ── TC-D06: hook interceptor transforms !important ──────────
  it('TC-D06: hook interceptor transforms !important to IMPORTANT', async () => {
    const { context } = createMockContext()
    const mod = await import(join(DEMO_DIR, 'index.ts'))
    const plugin: PluginModule = mod.default

    await plugin.activate(context)

    // Retrieve the handler that was registered
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock context 未类型化私有字段 _hookHandlers，测试断言直读
    const handlers = (context as any)._hookHandlers as Array<(ctx: HookContext) => Promise<unknown>>
    expect(handlers).toHaveLength(1)

    const handler = handlers[0]
    const hookCtx: HookContext = {
      pluginId: 'demo-plugin',
      hookType: 'onBeforeSendMessage',
      data: { content: 'please review this !important change' },
      timestamp: Date.now(),
    }

    const result = await handler(hookCtx) as { proceed: boolean; modifiedData?: unknown }

    expect(result.proceed).toBe(true)
    const modified = result.modifiedData as { content: string }
    expect(modified.content).toBe('please review this IMPORTANT change')
  })

  // ── TC-D07: hook passes through normal content ──────────────
  it('TC-D07: hook passes through normal content unchanged', async () => {
    const { context } = createMockContext()
    const mod = await import(join(DEMO_DIR, 'index.ts'))
    const plugin: PluginModule = mod.default

    await plugin.activate(context)

    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock context 未类型化私有字段 _hookHandlers，测试断言直读
    const handlers = (context as any)._hookHandlers as Array<(ctx: HookContext) => Promise<unknown>>
    const handler = handlers[0]

    const hookCtx: HookContext = {
      pluginId: 'demo-plugin',
      hookType: 'onBeforeSendMessage',
      data: { content: 'normal message without markers' },
      timestamp: Date.now(),
    }

    const result = await handler(hookCtx) as { proceed: boolean; modifiedData?: unknown }

    expect(result.proceed).toBe(true)
    expect(result.modifiedData).toBeUndefined()
  })

  // ── TC-D08: deactivate is callable ──────────────────────────
  it('TC-D08: deactivate runs without error', async () => {
    const mod = await import(join(DEMO_DIR, 'index.ts'))
    const plugin: PluginModule = mod.default

    expect(() => plugin.deactivate!()).not.toThrow()
  })
})
});

// ======================================================================
// ← test/plugin-ui-snapshot.test.ts
// ======================================================================

function headerAction(overrides: Partial<HeaderActionUpdatePayload> = {}): HeaderActionUpdatePayload {
  return { pluginId: 'p1', headerActionId: 'a1', sessionId: 's1', ...overrides }
}


function viewItem(overrides: Partial<ViewSnapshotItem> = {}): ViewSnapshotItem {
  return { sessionId: 's1', viewId: 'v1', pluginId: 'p1', guiTree: [{ type: 'ansi-text', props: { lines: ['x'] } }], updatedAt: 1, generation: 0, ...overrides }
}


/** setView 的返回/存储形态：首次写入代际 = 1（prev 缺省 0 + 1） */
function gen1(item: ViewSnapshotItem): ViewSnapshotItem {
  return { ...item, generation: 1 }
}


// ── 全链写入联动（真实 PluginService 装配）─────────────────────

/** 生产装配全链（plugin-modal-headeraction-contract.test.ts buildBareWiredRpc 同款），deps 带 broadcastFn 捕获广播帧 */
function buildWiredService(opts: { descriptor?: { pluginId: string; contributes: { views: Array<{ id: string; view?: string; placement: string; title: string }> } } } = {}): { service: PluginService; broadcasts: unknown[]; dispatch: (id: number, method: string, params: Record<string, unknown>) => Promise<{ result?: Record<string, unknown>; error?: { code?: unknown; message?: string } | null }> } {
  const registryMock = {
    // composer-tray-protocol D6：会话域 views.update 资格校验读本插件清单声明副本——
    // opts.descriptor 有值时按 pluginId 命中，缺省无 descriptor（未声明 → UNDECLARED_VIEW_ID 拒绝）
    getDescriptor: (pluginId: string) =>
      opts.descriptor !== undefined && opts.descriptor.pluginId === pluginId ? opts.descriptor : undefined,
    getAllDescriptors: () => [],
  }
  const broadcasts: unknown[] = []
  const broker: IMessageBroker = {
    send: vi.fn(),
    broadcast: vi.fn(),
    sendError: vi.fn(),
  }
  const service = new PluginService(registryMock as never, broker, {
    configDir: mkdtempSync(join(tmpdir(), 'plugin-ui-snapshot-')),
    broadcastFn: (type: string, payload: unknown) => {
      broadcasts.push({ type, payload })
    },
  } as never)
  ;(service as unknown as { registerRpcMethods(): void }).registerRpcMethods()
  const rpc = (service as unknown as { rpcServer: PluginRpcServer }).rpcServer
  const messages: unknown[] = []
  const port = {
    messages,
    postMessage(msg: unknown) {
      messages.push(msg)
    },
  } as never as WorkerPort & { messages: unknown[] }
  rpc.registerWorker('w1', port)

  async function dispatch(id: number, method: string, params: Record<string, unknown>) {
    await rpc.dispatch('w1', { jsonrpc: '2.0', id, method, params })
    const last = port.messages[port.messages.length - 1] as { response?: { result?: Record<string, unknown>; error?: { code?: unknown } | null } } | undefined
    return last?.response ?? {}
  }
  return { service, broadcasts, dispatch }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-ui-snapshot', () => {
// ── store 直测 ──────────────────────────────────────────────

describe('PluginUiSnapshotStore', () => {
  it('写入 + snapshot 全量读出（headerActions / views 两族，条目带 generation）', () => {
    const store = new PluginUiSnapshotStore()
    store.setHeaderAction(headerAction({ badge: '2' }))
    store.setHeaderAction(headerAction({ headerActionId: 'a2', sessionId: 's2', hidden: true }))
    store.setView(viewItem())
    expect(store.snapshot()).toEqual({
      headerActions: [headerAction({ badge: '2' }), headerAction({ headerActionId: 'a2', sessionId: 's2', hidden: true })],
      views: [gen1(viewItem())],
    })
  })

  it('同键二次写入覆盖（最新帧为准）', () => {
    const store = new PluginUiSnapshotStore()
    store.setHeaderAction(headerAction({ badge: '1' }))
    store.setHeaderAction(headerAction({ badge: '3' }))
    expect(store.snapshot().headerActions).toHaveLength(1)
    expect(store.snapshot().headerActions[0].badge).toBe('3')
  })

  it('[null] 树 = 删除分区条目（清除语义，非存 null 树）；返回 undefined 不广播', () => {
    const store = new PluginUiSnapshotStore()
    store.setView(viewItem())
    expect(store.setView(viewItem({ guiTree: [null] }))).toBeUndefined()
    expect(store.snapshot().views).toHaveLength(0)
    // 未写入过的 viewId 直接推 [null]：no-op 不抛
    expect(() => store.setView(viewItem({ viewId: 'ghost', guiTree: [null] }))).not.toThrow()
  })

  it('generation 单调分配：同 (scope, viewId) 递增；清除后从 1 重新起算', () => {
    const store = new PluginUiSnapshotStore()
    expect(store.setView(viewItem())?.generation).toBe(1)
    expect(store.setView(viewItem({ updatedAt: 2 }))?.generation).toBe(2)
    store.setView(viewItem({ guiTree: [null] }))
    expect(store.setView(viewItem())?.generation).toBe(1)
  })

  it('snapshot 过滤：sessionId 收窄两族 / viewId 只收窄视图族', () => {
    const store = new PluginUiSnapshotStore()
    store.setHeaderAction(headerAction())
    store.setHeaderAction(headerAction({ sessionId: 's2' }))
    store.setView(viewItem())
    store.setView(viewItem({ sessionId: 's2', viewId: 'v2' }))

    expect(store.snapshot({ sessionId: 's2' })).toEqual({
      headerActions: [headerAction({ sessionId: 's2' })],
      views: [gen1(viewItem({ sessionId: 's2', viewId: 'v2' }))],
    })
    expect(store.snapshot({ sessionId: 's1', viewId: 'v1' })).toEqual({
      headerActions: [headerAction()],
      views: [gen1(viewItem())],
    })
    // 未命中 = 空集（渲染端按未推送处理）
    expect(store.snapshot({ sessionId: 'missing' })).toEqual({ headerActions: [], views: [] })
  })

  it('全局域分区（U2）：mountId+pluginId 键隔离——双插件同挂载位互不覆盖（S25）', () => {
    const store = new PluginUiSnapshotStore()
    const authorizeA = viewItem({ mountId: 'provider.authorize', sessionId: undefined, pluginId: 'plug-a', viewId: 'flow' })
    const authorizeB = viewItem({ mountId: 'provider.authorize', sessionId: undefined, pluginId: 'plug-b', viewId: 'flow' })
    store.setView(authorizeA)
    store.setView(authorizeB)
    // A 重推同键 = 正常更新（generation 递增），不影响 B 的分区
    expect(store.setView({ ...authorizeA, updatedAt: 2 })?.generation).toBe(2)

    expect(store.snapshot({ mountId: 'provider.authorize', pluginId: 'plug-a' }).views).toEqual([
      { ...authorizeA, updatedAt: 2, generation: 2 },
    ])
    expect(store.snapshot({ mountId: 'provider.authorize', pluginId: 'plug-b' }).views).toEqual([
      gen1(authorizeB),
    ])
    // pluginId 缺省 = 键无法成形 → 空（不猜测插件）；全量含两个分区条目
    expect(store.snapshot({ mountId: 'provider.authorize' }).views).toEqual([])
    expect(store.snapshot().views).toHaveLength(2)
    // 过滤参数都给 = 调用方 bug → 空 + warn（fail-visible）
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(store.snapshot({ sessionId: 's1', mountId: 'provider.authorize' })).toEqual({ headerActions: [], views: [] })
    vi.restoreAllMocks()
  })

  it('键形态对账（SSOT）：setView 写入与 snapshot 过滤 / clearForSession / clearForMount 落同一分区', () => {
    // 写入两族三域：会话域 s1/s2 + 全局域同挂载位双插件（S25）——键全经
    // pluginViewScopeKey/pluginViewScopeMountPrefix（shared SSOT），任一路径手拼漂移
    // 即在此对不上账（写入后过滤不到 / 清不掉）。
    const store = new PluginUiSnapshotStore()
    store.setView(viewItem())                                                                                       // session:s1
    store.setView(viewItem({ sessionId: 's2', viewId: 'v2' }))                                                       // session:s2
    store.setView(viewItem({ sessionId: undefined, mountId: 'provider.authorize', pluginId: 'pa', viewId: 'va' }))   // global:provider.authorize:pa
    store.setView(viewItem({ sessionId: undefined, mountId: 'provider.authorize', pluginId: 'pb', viewId: 'vb' }))   // global:provider.authorize:pb

    // snapshot 过滤命中写入分区（会话域精确 / 全局域精确）
    expect(store.snapshot({ sessionId: 's1' }).views.map((v) => v.viewId)).toEqual(['v1'])
    expect(store.snapshot({ mountId: 'provider.authorize', pluginId: 'pb' }).views.map((v) => v.viewId)).toEqual(['vb'])

    // 清理路径命中写入分区：clearForSession（会话域）
    store.clearForSession('s1')
    expect(store.snapshot().views.map((v) => v.viewId).sort()).toEqual(['v2', 'va', 'vb'])
    // clearForMount 精确（单插件分区）
    store.clearForMount('provider.authorize', 'pa')
    expect(store.snapshot().views.map((v) => v.viewId).sort()).toEqual(['v2', 'vb'])
    // clearForMount 前缀（pluginId 缺省 = 该挂载位全部插件分区）
    store.clearForMount('provider.authorize')
    expect(store.snapshot().views.map((v) => v.viewId)).toEqual(['v2'])
    store.clearForSession('s2')
    expect(store.snapshot().views).toEqual([])
  })

  it('clearForSession 清该会话两族；clearForMount 清全局域分区；clearForPlugin 跨域按 pluginId 清并移除空分区', () => {
    const store = new PluginUiSnapshotStore()
    store.setHeaderAction(headerAction())
    store.setHeaderAction(headerAction({ headerActionId: 'a2', sessionId: 's2', pluginId: 'p2' }))
    store.setView(viewItem())
    store.setView(viewItem({ sessionId: 's2', viewId: 'v2', pluginId: 'p2' }))
    store.setView(viewItem({ sessionId: undefined, mountId: 'provider.authorize', pluginId: 'p2', viewId: 'flow' }))

    store.clearForSession('s1')
    expect(store.snapshot().headerActions.map((h) => h.sessionId)).toEqual(['s2'])
    expect(store.snapshot().views.map((v) => v.viewId).sort()).toEqual(['flow', 'v2'])

    // 精确分区清理（mountId + pluginId）
    store.clearForMount('provider.authorize', 'p2')
    expect(store.snapshot().views.map((v) => v.viewId)).toEqual(['v2'])

    // clearForPlugin 跨会话/全局域清剩余 p2 条目
    store.clearForPlugin('p2')
    expect(store.snapshot()).toEqual({ headerActions: [], views: [] })
  })

  it('clearForMount 清该挂载位全部插件维度的全局域分区；其他挂载位/会话域不受影响（U2 裁决①家族切换防陈旧）', () => {
    const store = new PluginUiSnapshotStore()
    const authorizeA = viewItem({ mountId: 'provider.authorize', sessionId: undefined, pluginId: 'plug-a', viewId: 'flow' })
    const authorizeB = viewItem({ mountId: 'provider.authorize', sessionId: undefined, pluginId: 'plug-b', viewId: 'flow' })
    const detailA = viewItem({ mountId: 'provider.detail-extra', sessionId: undefined, pluginId: 'plug-a', viewId: 'detail' })
    store.setView(authorizeA)
    store.setView(authorizeB)
    store.setView(detailA)
    store.setView(viewItem({ viewId: 'session-view' }))

    store.clearForMount('provider.authorize')

    // authorize 挂载位两插件维度分区全清（快照恢复源不再含旧家族树）
    expect(store.snapshot({ mountId: 'provider.authorize', pluginId: 'plug-a' }).views).toEqual([])
    expect(store.snapshot({ mountId: 'provider.authorize', pluginId: 'plug-b' }).views).toEqual([])
    // 其他挂载位 / 会话域分区不受影响（S25 键形态，前缀精确匹配）
    expect(store.snapshot({ mountId: 'provider.detail-extra', pluginId: 'plug-a' }).views).toEqual([gen1(detailA)])
    expect(store.snapshot({ sessionId: 's1' }).views).toEqual([gen1(viewItem({ viewId: 'session-view' }))])
    // 前缀不误吞：挂载位名只是前缀相近（provider.authorize2）不受清
    const authorize2 = viewItem({ mountId: 'provider.authorize2', sessionId: undefined, pluginId: 'plug-a', viewId: 'flow' })
    store.setView(authorize2)
    store.clearForMount('provider.authorize')
    expect(store.snapshot({ mountId: 'provider.authorize2', pluginId: 'plug-a' }).views).toEqual([gen1(authorize2)])
  })
})
describe('全链写入联动（plugin.ui.updateHeaderAction / plugin.views.update → PluginUiSnapshotStore）', () => {
  let tmpDir: string
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'plugin-ui-snapshot-root-'))
  })
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('updateHeaderAction 校验出口处写快照 + 广播帧同源发出', async () => {
    const { service, broadcasts, dispatch } = buildWiredService()

    const resp = await dispatch(1, 'plugin.ui.updateHeaderAction', {
      pluginId: 'scheduler-manager', headerActionId: 'scheduler-manager.open', sessionId: 's1', badge: '2',
    })
    expect(resp.error).toBeUndefined()
    expect(resp.result).toEqual({ updated: true })
    expect(broadcasts).toHaveLength(1)
    expect(service.uiSnapshotStore.snapshot({ sessionId: 's1' })).toEqual({
      headerActions: [{ pluginId: 'scheduler-manager', headerActionId: 'scheduler-manager.open', sessionId: 's1', badge: '2' }],
      views: [],
    })
  })

  it('views.update 校验出口处写快照；[null] 树推送删除分区条目', async () => {
    const { service, dispatch } = buildWiredService({
      descriptor: {
        pluginId: 'scheduler-manager',
        contributes: { views: [{ id: 'scheduler-manager.panel', view: 'scheduler.modal', placement: 'host.embed', title: '定时任务' }] },
      },
    })

    await dispatch(1, 'plugin.views.update', {
      pluginId: 'scheduler-manager', viewId: 'scheduler.modal', guiTree: [{ type: 'ansi-text', props: { lines: ['x'] } }], sessionId: 's1',
    })
    expect(service.uiSnapshotStore.snapshot({ sessionId: 's1' }).views).toHaveLength(1)

    await dispatch(2, 'plugin.views.update', {
      pluginId: 'scheduler-manager', viewId: 'scheduler.modal', guiTree: [null], sessionId: 's1',
    })
    expect(service.uiSnapshotStore.snapshot({ sessionId: 's1' }).views).toHaveLength(0)
  })

  // ── 会话域存储资格制 + 盖印（composer-tray-protocol D1/D6，RL1 前两态 / RL2 插件通道 / RL6）──

  /** scheduler-manager 真实声明形态（id 命名空间合法 + view 字段携带宿主定点消费 viewId） */
  const schedulerDescriptor = {
    pluginId: 'scheduler-manager',
    contributes: { views: [{ id: 'scheduler-manager.panel', view: 'modal-scheduler-manager-scheduler-manager.panel', placement: 'host.embed', title: '定时任务' }] },
  }

  /** D6/D7 组共用推树（RL2 主路径树）：viewId = schedulerDescriptor 声明的有效 viewId
   *  （v.view ?? v.id）；meta 可选（D7 透传 / 缺省两态共用同一树形状，形状差异不进各用例）。 */
  function dispatchSchedulerTree(
    dispatch: ReturnType<typeof buildWiredService>['dispatch'],
    id: number,
    meta?: Record<string, unknown>,
  ) {
    return dispatch(id, 'plugin.views.update', {
      pluginId: 'scheduler-manager',
      viewId: 'modal-scheduler-manager-scheduler-manager.panel',
      guiTree: [{ type: 'ansi-text', props: { lines: ['tasks'] } }],
      sessionId: 's1',
      ...(meta !== undefined ? { meta } : {}),
    })
  }

  it('RL1 未声明 viewId 会话域推树 → UNDECLARED_VIEW_ID 结构化拒绝（错误码 + 补声明指引），不入存储不广播', async () => {
    const { service, broadcasts, dispatch } = buildWiredService()

    const resp = await dispatch(1, 'plugin.views.update', {
      pluginId: 'scheduler-manager', viewId: 'undeclared.view', guiTree: [{ type: 'ansi-text', props: { lines: ['x'] } }], sessionId: 's1',
    })
    expect(resp.error?.code).toBe('UNDECLARED_VIEW_ID')
    // 补声明指引文案（错误 → 权威源 → 恢复动作闭环）
    expect(String(resp.error?.message ?? '')).toContain('contributes.views')
    expect(String(resp.error?.message ?? '')).toContain('undeclared.view')

    expect(broadcasts).toHaveLength(0)
    expect(service.uiSnapshotStore.snapshot({ sessionId: 's1' }).views).toHaveLength(0)
  })

  it('RL1 已声明 viewId 会话域推树 → 放行；RL2 插件通道盖印：按声明 placement 入存储 + 广播帧携带章', async () => {
    const { service, broadcasts, dispatch } = buildWiredService({ descriptor: schedulerDescriptor })

    const resp = await dispatchSchedulerTree(dispatch, 1)
    expect(resp.error).toBeUndefined()

    // 存储：按声明 placement 盖印（host.embed），条目带章
    const stored = service.uiSnapshotStore.snapshot({ sessionId: 's1' }).views
    expect(stored).toHaveLength(1)
    expect(stored[0].placement).toBe('host.embed')

    // 广播帧与快照条目同构（同带章）
    expect(broadcasts).toHaveLength(1)
    const frame = broadcasts[0] as { payload: { placement?: string } }
    expect(frame.payload.placement).toBe('host.embed')
  })

  it('RL6 host.embed 声明命中路径：分离声明（id 与 view 字段）按有效 viewId 命中盖印', async () => {
    const { service, dispatch } = buildWiredService({ descriptor: schedulerDescriptor })

    // 命中口径（D6 raw 声明集合）：viewId 匹配声明的有效 viewId（v.view ?? v.id，与
    // 渲染端 toContentSlotDeclaration 的 renderer.viewId 同源映射）——推 view 字段值命中
    await dispatch(1, 'plugin.views.update', {
      pluginId: 'scheduler-manager', viewId: 'modal-scheduler-manager-scheduler-manager.panel', guiTree: [], sessionId: 's1',
    })
    expect(service.uiSnapshotStore.snapshot({ sessionId: 's1' }).views[0].placement).toBe('host.embed')

    // 错配推树（推声明 id 而声明 view 指向别处）→ 拒绝：渲染端派生 viewId = view 字段值，
    // 推 id 的树无人消费，放行会进存储变无主树
    const resp = await dispatch(2, 'plugin.views.update', {
      pluginId: 'scheduler-manager', viewId: 'scheduler-manager.panel', guiTree: [], sessionId: 's1',
    })
    expect(resp.error?.code).toBe('UNDECLARED_VIEW_ID')
  })

  it('资格校验不校验 placement 族值（D6 口径）：声明坏 placement 值照常放行入存储（词表校验归 renderer 注册表）', async () => {
    const { service, dispatch } = buildWiredService({
      descriptor: {
        pluginId: 'probe-container-plugin',
        contributes: { views: [{ id: 'probe-container-plugin.bad', placement: 'nonexistent.slot', title: '坏声明反例' }] },
      },
    })

    const resp = await dispatch(1, 'plugin.views.update', {
      pluginId: 'probe-container-plugin', viewId: 'probe-container-plugin.bad', guiTree: [], sessionId: 's1',
    })
    expect(resp.error).toBeUndefined()
    // 按声明盖印 nonexistent.slot 入存储（全容器零渲染由注册表装载链承担——V7 设计内行为）
    expect(service.uiSnapshotStore.snapshot({ sessionId: 's1' }).views[0].placement).toBe('nonexistent.slot')
  })

  it('views.update meta 透传（D7）：存储条目与广播帧携带；meta 缺省 → 条目无 meta 键（零影响）', async () => {
    const { service, broadcasts, dispatch } = buildWiredService({ descriptor: schedulerDescriptor })

    const resp = await dispatchSchedulerTree(dispatch, 1, { badge: '2', status: 'running', progress: { current: 1, total: 3 } })
    expect(resp.error).toBeUndefined()

    const stored = service.uiSnapshotStore.snapshot({ sessionId: 's1' }).views
    expect(stored[0].meta).toEqual({ badge: '2', status: 'running', progress: { current: 1, total: 3 } })
    expect((broadcasts[0] as { payload: { meta?: unknown } }).payload.meta).toEqual({ badge: '2', status: 'running', progress: { current: 1, total: 3 } })

    // meta 缺省：条目无 meta 键（旧插件零影响）
    await dispatchSchedulerTree(dispatch, 2)
    const plain = service.uiSnapshotStore.snapshot({ sessionId: 's1' }).views
    expect(plain).toHaveLength(1)
    expect('meta' in plain[0]).toBe(false)
  })

  it('views.update meta 形状非法 → INVALID_VIEW_META 结构化拒绝，零广播零快照写入', async () => {
    const { service, broadcasts, dispatch } = buildWiredService({ descriptor: schedulerDescriptor })

    const resp = await dispatch(1, 'plugin.views.update', {
      pluginId: 'scheduler-manager',
      viewId: 'modal-scheduler-manager-scheduler-manager.panel',
      guiTree: [],
      sessionId: 's1',
      meta: { badge: 42 },
    })
    expect(resp.error?.code).toBe('INVALID_VIEW_META')

    expect(broadcasts).toHaveLength(0)
    expect(service.uiSnapshotStore.snapshot({ sessionId: 's1' }).views).toHaveLength(0)
  })

  it('快照补收链 placement/meta 保持（R1 修复轮）：views.update 盖印入存储 → plugin.ui.snapshot 读回条目章与动态信息不丢', async () => {
    const { service, dispatch } = buildWiredService({ descriptor: schedulerDescriptor })

    await dispatch(1, 'plugin.views.update', {
      pluginId: 'scheduler-manager',
      viewId: 'modal-scheduler-manager-scheduler-manager.panel',
      guiTree: [{ type: 'ansi-text', props: { lines: ['tasks'] } }],
      sessionId: 's1',
      meta: { badge: '1' },
    })

    // renderer 重载补收路径：refreshView → plugin.ui.snapshot（本读回点）→ applyUiSnapshot 回写——
    // 条目 placement/meta 必须随批保持（缺章 = M2 托盘过滤上线后重载补收的插件托盘按钮消失）
    const snapshotted = service.getUiSnapshot({ sessionId: 's1' }).views
    expect(snapshotted).toHaveLength(1)
    expect(snapshotted[0].placement).toBe('host.embed')
    expect(snapshotted[0].meta).toEqual({ badge: '1' })
  })

  it('views.update 归属二选一校验（U2）：都缺/都给 → INVALID_VIEW_SCOPE，零广播零快照写入', async () => {
    const { service, broadcasts, dispatch } = buildWiredService()

    // 都缺（旧 INVALID_SESSION_ID 契约已被 scope 二选一取代）
    const missing = await dispatch(1, 'plugin.views.update', {
      pluginId: 'p1', viewId: 'v1', guiTree: [],
    })
    expect(missing.error?.code).toBe('INVALID_VIEW_SCOPE')
    // 都给
    const both = await dispatch(2, 'plugin.views.update', {
      pluginId: 'p1', viewId: 'v1', guiTree: [], sessionId: 's1', mountId: 'provider.authorize',
    })
    expect(both.error?.code).toBe('INVALID_VIEW_SCOPE')

    expect(broadcasts).toHaveLength(0)
    expect(service.uiSnapshotStore.snapshot()).toEqual({ headerActions: [], views: [] })
  })

  it('views.update 全局域推树（U2）：mountId 归属落 global 分区，广播帧带 mountId + generation', async () => {
    const { service, broadcasts, dispatch } = buildWiredService()

    const resp = await dispatch(1, 'plugin.views.update', {
      pluginId: 'plug-demo', viewId: 'flow', guiTree: [{ type: 'ansi-text', props: { lines: ['authorize'] } }], mountId: 'provider.authorize',
    })
    expect(resp.error).toBeUndefined()
    expect(service.uiSnapshotStore.snapshot({ mountId: 'provider.authorize', pluginId: 'plug-demo' }).views).toHaveLength(1)
    expect(broadcasts).toHaveLength(1)
    const frame = broadcasts[0] as { type: string; payload: Record<string, unknown> }
    expect(frame.type).toBe('plugin:viewUpdate')
    expect(frame.payload).toMatchObject({
      mountId: 'provider.authorize',
      viewId: 'flow',
      pluginId: 'plug-demo',
      guiTree: [{ type: 'ansi-text', props: { lines: ['authorize'] } }],
      generation: 1,
    })
    expect(typeof frame.payload.updatedAt).toBe('number')
  })

  it('getUiSnapshot 门面读 store（plugin.ui.snapshot WS handler 的 service 侧消费）', () => {
    const { service } = buildWiredService()
    service.uiSnapshotStore.setHeaderAction(headerAction())
    service.uiSnapshotStore.setHeaderAction(headerAction({ headerActionId: 'a2', sessionId: 's2' }))
    service.uiSnapshotStore.setView(viewItem())
    service.uiSnapshotStore.setView(viewItem({ sessionId: 's2', viewId: 'v2' }))

    expect(service.getUiSnapshot().headerActions).toHaveLength(2)
    expect(service.getUiSnapshot().views).toHaveLength(2)
    expect(service.getUiSnapshot({ sessionId: 's2', viewId: 'v2' })).toEqual({
      headerActions: [headerAction({ headerActionId: 'a2', sessionId: 's2' })],
      views: [gen1(viewItem({ sessionId: 's2', viewId: 'v2' }))],
    })
  })

  it('clearMountUiSnapshots 门面清挂载位分区（plugin.ui.clearMount 的 service 侧消费，U2 裁决①）', () => {
    const { service } = buildWiredService()
    service.uiSnapshotStore.setView(viewItem({ sessionId: undefined, mountId: 'provider.authorize', pluginId: 'plug-a', viewId: 'flow' }))
    service.uiSnapshotStore.setView(viewItem({ sessionId: undefined, mountId: 'provider.authorize', pluginId: 'plug-b', viewId: 'flow' }))
    service.uiSnapshotStore.setView(viewItem({ viewId: 'session-view' }))

    service.clearMountUiSnapshots('provider.authorize')

    expect(service.getUiSnapshot({ mountId: 'provider.authorize', pluginId: 'plug-a' }).views).toEqual([])
    expect(service.getUiSnapshot({ mountId: 'provider.authorize', pluginId: 'plug-b' }).views).toEqual([])
    expect(service.getUiSnapshot({ sessionId: 's1' }).views).toHaveLength(1)
  })
})
// ── WS handler 层（表驱动分发接线）────────────────────────────

describe('plugin.ui.snapshot WS handler（PluginMessageHandler 分发表）', () => {
  interface CapturedReply { id: string | undefined; type: string; payload: Record<string, unknown> } // oe-exempt:20261021:framework:WS handler 测试 harness 的回包捕获形状（同 plugin-message-handler.test.ts 家族形态）

  function makeHandler(getUiSnapshot: ReturnType<typeof vi.fn>) {
    const replies: CapturedReply[] = []
    const ctx = {
      send: vi.fn(),
      sendError: vi.fn(),
      reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
        replies.push({ id, type, payload })
      }),
      pluginService: { getUiSnapshot },
    }
    const handler = new PluginMessageHandler(ctx as unknown as ConstructorParameters<typeof PluginMessageHandler>[0])
    return { replies, handler }
  }

  it('无过滤 → getUiSnapshot({}) 全量，reply plugin:uiSnapshot', async () => {
    const snap: PluginUiSnapshotPayload = { headerActions: [], views: [] }
    const getUiSnapshot = vi.fn(() => snap)
    const { replies, handler } = makeHandler(getUiSnapshot)

    await handler.handlePluginMessage({ type: 'plugin.ui.snapshot', id: 'm1', payload: {} } as never, {} as never)

    expect(getUiSnapshot).toHaveBeenCalledWith({})
    expect(replies).toEqual([{ id: 'm1', type: 'plugin:uiSnapshot', payload: snap }])
  })

  it('过滤参数透传（sessionId + viewId）', async () => {
    const getUiSnapshot = vi.fn(() => ({ headerActions: [], views: [] }))
    const { handler } = makeHandler(getUiSnapshot)

    await handler.handlePluginMessage(
      { type: 'plugin.ui.snapshot', id: 'm2', payload: { sessionId: 's1', viewId: 'v1' } } as never,
      {} as never,
    )
    expect(getUiSnapshot).toHaveBeenCalledWith({ sessionId: 's1', viewId: 'v1' })
  })

  it('过滤参数透传（全局域 mountId + pluginId + viewId，U2）', async () => {
    const getUiSnapshot = vi.fn(() => ({ headerActions: [], views: [] }))
    const { handler } = makeHandler(getUiSnapshot)

    await handler.handlePluginMessage(
      { type: 'plugin.ui.snapshot', id: 'm3', payload: { mountId: 'provider.authorize', pluginId: 'plug-a', viewId: 'flow' } } as never,
      {} as never,
    )
    expect(getUiSnapshot).toHaveBeenCalledWith({ mountId: 'provider.authorize', pluginId: 'plug-a', viewId: 'flow' })
  })
})
describe('plugin.ui.clearMount WS handler（家族切换防陈旧，U2 裁决①）', () => {
  it('mountId 透传 clearMountUiSnapshots，reply pong ack', async () => {
    const replies: Array<{ id: string | undefined; type: string; payload: Record<string, unknown> }> = []
    const clearMountUiSnapshots = vi.fn()
    const ctx = {
      send: vi.fn(),
      sendError: vi.fn(),
      reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
        replies.push({ id, type, payload })
      }),
      pluginService: { clearMountUiSnapshots },
    }
    const handler = new PluginMessageHandler(ctx as unknown as ConstructorParameters<typeof PluginMessageHandler>[0])

    await handler.handlePluginMessage(
      { type: 'plugin.ui.clearMount', id: 'm4', payload: { mountId: 'provider.authorize' } } as never,
      {} as never,
    )

    expect(clearMountUiSnapshots).toHaveBeenCalledWith('provider.authorize')
    expect(replies).toEqual([{ id: 'm4', type: 'pong', payload: {} }])
  })
})
});
