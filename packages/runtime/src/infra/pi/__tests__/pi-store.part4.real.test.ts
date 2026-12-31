/** @real-impl src/generated/builtin-providers.json, src/infra/installers/extension-resolver.ts, src/infra/installers/npm-git-installer.ts, src/infra/installers/npm-installer.ts, src/infra/logger.ts, src/infra/pi/discovery-store.ts, src/infra/pi/find-pi-executable.ts, src/infra/pi/message-converter.ts, src/infra/pi/pi-config-store.ts, src/infra/pi/pi-extension-settings.ts, src/infra/pi/pi-paths.ts, src/infra/pi/pi-protocol.ts, src/infra/pi/pi-provider-store.ts, src/infra/pi/pi-settings-store.ts, src/infra/pi/process-manager.ts, src/infra/pi/session-file-utils.ts, src/infra/pi/session-store.ts, src/infra/system/trash.ts, src/interfaces.ts, src/services/app-config-store.ts, src/services/archive/archive-service.ts, src/services/auth/auth-service.ts, src/services/auth/auth-storage.ts, src/services/auth/provider-credential-resolver.ts, src/services/config-service.ts, src/services/extension-service.ts, src/services/message-bus/message-bus.ts, src/services/message-bus/types.ts, src/services/model-service.ts, src/services/ports/config.ts, src/services/ports/git-info.ts, src/services/ports/installer.ts, src/services/ports/model.ts, src/services/ports/pi-engine.ts, src/services/ports/session.ts, src/services/preset-service.ts, src/services/provider-extras-store.ts, src/services/quota-service.ts, src/services/session-history.ts, src/services/session/session-lifecycle.ts, src/services/session/session-service.ts, src/transport/config-preferences-message-handler.ts, src/transport/connection-manager.ts, src/transport/preset-message-handler.ts, src/transport/session-message-handler.ts, src/transport/settings-message-handler.ts, src/transport/tool-permissions-message-handler.ts, src/utils/errors.ts, src/utils/file-lock.ts */
// 机械合并产物（P5 落盘）：源单元见下方各节标注；保留各源 describe/it 名与断言语义。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, existsSync, mkdirSync, readFileSync, rmSync, statSync as statSyncInternal, writeFileSync, mkdtemp, readdirSync, rm, appendFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, basename } from 'node:path';
import { ProcessManager } from '../process-manager.js';
import { logger } from '../../logger.js';
import { PiConfigStore } from '../pi-config-store.js';
import { scanPiSessions, persistHandoffSidecar, invalidateScanDirCache, _resetSessionMetaCacheForTest, extractLatestModelFromJsonl } from '../session-file-utils.js';
import { ArchiveService, type ArchiveServiceDeps } from '../../../services/archive/archive-service.js';
import { type DiscoveredExtension } from '../../../services/ports/installer.js';
import { IPiEngine, PiEventListener, type IProcessManager } from '../../../services/ports/pi-engine.js';
import { PresetGuardError, PresetService, PresetStoreCorruptedError } from '../../../services/preset-service.js';
import { fireDeathDisposition, setBtwCascadeOps, subscribeSessionDeathDisposition } from '../../../services/session/session-lifecycle.js';
import { PresetMessageHandler, type PresetHandlerContext } from '../../../transport/preset-message-handler.js';
import { makeSessionLifecycleFixture, scannedEntry, trashMock } from '../../../../test/helpers/session-lifecycle-fixture.js';
import { BUILTIN_PRESET_IDS, ClientMessage, DEFAULT_PRESETS, PiPresetsFile, PiLaunchPreset, type ExtensionInfo, ProviderId, type ServerMessage, type ProviderInfo } from '@taiji/shared';
import { encodeCwd } from '@taiji/shared/paths';
import { type WebSocket } from 'ws';
import builtinData from '../../../generated/builtin-providers.json';
import { ExtensionResolver } from '../../installers/extension-resolver.js';
import { NpmGitInstaller } from '../../installers/npm-git-installer.js';
import { NpmInstallError, installPackage, uninstallPackage } from '../../installers/npm-installer.js';
import { invalidateDiscoveryCache, setDiscoveryPath } from '../discovery-store.js';
import { PiExtensionSettings } from '../pi-extension-settings.js';
import { getConfigDir, getPiAgentDir } from '../pi-paths.js';
import { ModelsStoreCorruptedError, findValidDefaultModel, getAllModels, getDefaultModel, getDefaultThinkingLevel, getEnabledModels, getProviderConfig, getProviderNames, getSkillPaths, isModelsStoreCorrupted, readModels, readSettings as readSettings_p, refreshModels, removeProvider, setDefaultModel, setDefaultThinkingLevel, setEnabledModels, setModelsPath, setSkillPaths, type PiModelsConfig, type PiProviderConfig, upsertProvider, writeModels } from '../pi-provider-store.js';
import { setSettingsPath, SettingsCorruptedError, getActiveSettingsPath, invalidateSettingsCache, readSettings, type PiSettings, updateSettingsFields, writeSettings } from '../pi-settings-store.js';
import { IEventAdapter, IExtensionService, type IMessageBroker, IConfigService, type ISessionService } from '../../../interfaces.js';
import { loadAppConfig, saveAppConfig } from '../../../services/app-config-store.js';
import { ConfigService } from '../../../services/config-service.js';
import { ExtensionService } from '../../../services/extension-service.js';
import { type IConfigStore } from '../../../services/ports/config.js';
import { type IGitInfoReader } from '../../../services/ports/git-info.js';
import { type ISessionStore } from '../../../services/ports/session.js';
import { SessionService } from '../../../services/session/session-service.js';
import { ConfigPreferencesMessageHandler } from '../../../transport/config-preferences-message-handler.js';
import { type SettingsHandlerContext } from '../../../transport/settings-message-handler.js';
import { ToolPermissionsMessageHandler } from '../../../transport/tool-permissions-message-handler.js';
import { execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { withFileLockSync as extWithFileLockSync } from '../../../../../../extensions/shared/ext-kit/src/file-lock/file-lock.js';
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../../test-guard/integration-gate.ts';
import { PiAgentEndEvent, PiAgentSettledEvent, PiAutoRetryEndEvent, PiAutoRetryStartEvent, PiCompactionEndEvent, PiCompactionStartEvent, PiEntryAppendedEvent, PiExtensionErrorEvent, PiQueueUpdateEvent, PiSessionInfoChangedEvent, PiThinkingLevelChangedEvent, PiToolExecutionEndEvent, PiToolExecutionResult, PiToolExecutionUpdateEvent, PiTurnEndEvent, PiUsage, type PiEvent } from '../pi-protocol.js';
import { PiSessionStore } from '../session-store.js';
import { AuthService } from '../../../services/auth/auth-service.js';
import { AuthStorage } from '../../../services/auth/auth-storage.js';
import { ProviderCredentialResolver } from '../../../services/auth/provider-credential-resolver.js';
import { type MessageBus } from '../../../services/message-bus/message-bus.js';
import { type BusClient } from '../../../services/message-bus/types.js';
import { ModelService } from '../../../services/model-service.js';
import { type IModelSource } from '../../../services/ports/model.js';
import { TaijiProviderStore } from '../../../services/provider-extras-store.js';
import { QuotaService } from '../../../services/quota-service.js';
import { ConnectionManager } from '../../../transport/connection-manager.js';
import { SessionMessageHandler, type SessionHandlerContext } from '../../../transport/session-message-handler.js';
import { SESSION_NOT_FOUND } from '../../../utils/errors.js';
import { withFileLockSync } from '../../../utils/file-lock.js';
const ZCODE_HOST_DB_SUFFIX = ['.zcode', 'cli', 'db', 'db.sqlite'] as const;
const ZCODE_ISOLATED_DB_SEGMENTS = ['engines', 'zcode', 'session-db', 'db.sqlite'] as const;
import { hostZcodeDbPath, zcodeIsolatedDbPath } from '@zhushanwen/zcode-session-source';
import { mkdtemp as mkdtemp_z2, readFile, rm as rm_z2 } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import lockfile from 'proper-lockfile';

// ── 合并后的 vi.mock（按源单元作用域以 __p4mode 切换：a=path-reset, b=preset bundle, c=extra3, d=extra4）──
const __p4mode = vi.hoisted(() => ({ value: 'actual' as 'actual' | 'a' | 'b' | 'c' | 'd' }))

vi.mock('../find-pi-executable.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../find-pi-executable.js')>()
  const actualFind = actual.findPiExecutable
  return {
    ...actual,
    findPiExecutable: ((...args: Parameters<typeof actualFind>) => (__p4mode.value === 'a' ? findPiMock() : actualFind(...args))) as typeof actualFind,
  }
})

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const actualSpawn = actual.spawn
  const actualExecSync = actual.execSync
  const actualExecFileSync = actual.execFileSync
  const execSyncMock = vi.fn(() => '')
  const execFileSyncMock = vi.fn(() => '')
  return {
    ...actual,
    spawn: ((...args: Parameters<typeof actualSpawn>) => (__p4mode.value === 'a' ? (fakeProc as unknown as ReturnType<typeof actualSpawn>) : actualSpawn(...args))) as typeof actualSpawn,
    execSync: ((...args: Parameters<typeof actualExecSync>) => {
      if (__p4mode.value === 'a') throw new Error('execSync mocked: not found')
      if (__p4mode.value === 'c') return execSyncMock()
      return actualExecSync(...args)
    }) as typeof actualExecSync,
    execFileSync: ((...args: Parameters<typeof actualExecFileSync>) => (__p4mode.value === 'c' ? execFileSyncMock() : actualExecFileSync(...args))) as typeof actualExecFileSync,
  }
})

vi.mock('@taiji/shared/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared/paths')>()
  const actualGetDataDir = actual.getDataDir
  const actualGetSessionLogsDir = actual.getSessionLogsDir
  return {
    ...actual,
    getDataDir: ((...args: Parameters<typeof actualGetDataDir>) => (__p4mode.value === 'a' ? '/mock/home/.taiji' : actualGetDataDir(...args))) as typeof actualGetDataDir,
    getSessionLogsDir: ((...args: Parameters<typeof actualGetSessionLogsDir>) => (__p4mode.value === 'a' ? mkdtempSync(join(tmpdir(), 'pm-mock-')) : actualGetSessionLogsDir(...args))) as typeof actualGetSessionLogsDir,
  }

})
// W0 子开关派生快照（RpcClient.start 内 fail-visible 写 <dataDir>/extension-features.json）：
// part4 'a' 模式 数据目录是 /mock/home 假路径，真写 mkdir 即 ENOENT，被 spawn 失败转译层误报成
// 「pi 未安装」（part5/pi-rpc 同族修复）。快照文件语义有专属覆盖（extension-features-file.test.ts
// 真实现 + tmp 注入），本文件只锁 ProcessManager 生命周期面——__p4mode.value === 'a' 置 no-op；其余模式保持真实现
// （数据目录由 global-setup 落 tmp 白名单）。
vi.mock('../extension-features-file.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../extension-features-file.js')>()
  return {
    ...actual,
    writeSpawnExtensionFeaturesFile: (...args: Parameters<typeof actual.writeSpawnExtensionFeaturesFile>) =>
      __p4mode.value === 'a' ? undefined : actual.writeSpawnExtensionFeaturesFile(...args),
  }
})


vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  const actualHomedir = actual.homedir
  return {
    ...actual,
    homedir: (() => (__p4mode.value === 'a' ? '/mock/home' : actualHomedir())) as typeof actualHomedir,
  }
})

vi.mock('../pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pi-paths.js')>()
  return {
    ...actual,
    getSessionsDir: () => (__p4mode.value === 'a' ? '/mock/home/.taiji/sessions' : __p4mode.value === 'b' ? pathsMock.getSessionsDir() : actual.getSessionsDir()),
    getPiAgentDir: () => (__p4mode.value === 'a' ? '/mock/home/.taiji/agent' : __p4mode.value === 'd' ? '/mock/taiji/agent' : actual.getPiAgentDir()),
  }
})

vi.mock('../pi-provider-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pi-provider-store.js')>()
  const actualRefreshAll = actual.refreshAll
  const actualGetDefaultModel = actual.getDefaultModel
  const actualGetSkillPaths = actual.getSkillPaths
  const actualReadModels = actual.readModels
  const actualReadSettings = actual.readSettings
  return {
    ...actual,
    refreshAll: ((...args: Parameters<typeof actualRefreshAll>) => (__p4mode.value === 'd' ? providerMocks.refreshAll(...args) : actualRefreshAll(...args))) as typeof actualRefreshAll,
    getDefaultModel: (() => (__p4mode.value === 'a' ? null : __p4mode.value === 'd' ? providerMocks.defaultModel.value : actualGetDefaultModel())) as typeof actualGetDefaultModel,
    getSkillPaths: (() => (__p4mode.value === 'd' ? [] : actualGetSkillPaths())) as typeof actualGetSkillPaths,
    readModels: (() => (__p4mode.value === 'd' ? { providers: {} } : actualReadModels())) as typeof actualReadModels,
    readSettings: (() => (__p4mode.value === 'd' ? {} : actualReadSettings())) as typeof actualReadSettings,
  }
})

vi.mock('../session-file-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../session-file-utils.js')>()
  const actualScan = actual.scanPiSessions
  return {
    ...actual,
    scanPiSessions: ((...args: Parameters<typeof actualScan>) => (__p4mode.value === 'd' ? [] : actualScan(...args))) as typeof actualScan,
  }
})

vi.mock('../../system/trash.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../system/trash.js')>()
  const trashMock = vi.fn()
  return {
    ...actual,
    trash: ((...args: Parameters<typeof actual.trash>) => (__p4mode.value === 'd' ? trashMock(...args) : actual.trash(...args))) as typeof actual.trash,
  }
})

vi.mock('../message-converter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../message-converter.js')>()
  return {
    ...actual,
    convertPiHistory: ((raw: unknown, ...rest: unknown[]) => (__p4mode.value === 'd' ? raw : actual.convertPiHistory(raw as never, ...(rest as never[])))) as unknown as typeof actual.convertPiHistory,
  }
})

vi.mock('../../../services/session-history.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../services/session-history.js')>()
  const actualGetHistoryFromFilePath = actual.getHistoryFromFilePath
  const emptyHistory = () => Promise.resolve([])
  return {
    ...actual,
    getHistoryFromFilePath: ((...args: Parameters<typeof actualGetHistoryFromFilePath>) => (__p4mode.value === 'd' ? emptyHistory() : actualGetHistoryFromFilePath(...args))) as typeof actualGetHistoryFromFilePath,
    getHistoryFromFile: ((..._args: unknown[]) => emptyHistory()) as unknown as typeof actual.getHistoryFromFilePath,
  }
})

vi.mock('../../../infra/installers/npm-installer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/installers/npm-installer.js')>()
  const installPackageMock = vi.fn()
  const uninstallPackageMock = vi.fn()
  const installDependenciesMock = vi.fn()
  return {
    ...actual,
    installPackage: ((...args: Parameters<typeof actual.installPackage>) => (__p4mode.value === 'c' ? (installPackageMock as unknown as typeof actual.installPackage)(...args) : actual.installPackage(...args))) as typeof actual.installPackage,
    uninstallPackage: ((...args: Parameters<typeof actual.uninstallPackage>) => (__p4mode.value === 'c' ? (uninstallPackageMock as unknown as typeof actual.uninstallPackage)(...args) : actual.uninstallPackage(...args))) as typeof actual.uninstallPackage,
    installDependencies: ((...args: Parameters<typeof actual.installDependencies>) => (__p4mode.value === 'c' ? (installDependenciesMock as unknown as typeof actual.installDependencies)(...args) : actual.installDependencies(...args))) as typeof actual.installDependencies,
    NpmInstallError: actual.NpmInstallError,
  }
})

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const actualReadFileSync = actual.readFileSync
  const readFileSyncMock = vi.fn((...args: Parameters<typeof actualReadFileSync>) => {
    if (__p4mode.value === 'b') {
      const pathArg = args[0]
      const p = typeof pathArg === 'string' ? pathArg : ''
      if (p.includes('pi-pending-notifications')) return JSON.stringify({ name: '@zhushanwen/pi-notify' })
      if (p.includes('pi-goal')) return JSON.stringify({ name: '@zhushanwen/pi-goal' })
      if (p.includes('normal-a')) return JSON.stringify({ name: 'normal-a' })
      if (p.includes('normal-b')) return JSON.stringify({ name: 'normal-b' })
    }
    return (actualReadFileSync as (...a: Parameters<typeof actualReadFileSync>) => unknown)(...args)
  }) as unknown as typeof actualReadFileSync
  return { ...actual, readFileSync: readFileSyncMock }
})

vi.mock('../../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logger.js')>()
  return {
    ...actual,
    createPiSessionLog: ((...args: Parameters<typeof actual.createPiSessionLog>) => (__p4mode.value === 'a' ? { write: vi.fn(), end: vi.fn() } : actual.createPiSessionLog(...args))) as typeof actual.createPiSessionLog,
    captureMemorySnapshot: (() => (__p4mode.value === 'a' ? { rss: 1, heapUsed: 2, heapTotal: 3, external: 4 } : actual.captureMemorySnapshot())) as typeof actual.captureMemorySnapshot,
    isPiCrashLogEnabled: (() => (__p4mode.value === 'a' ? false : actual.isPiCrashLogEnabled())) as typeof actual.isPiCrashLogEnabled,
  }
})

vi.mock('@zhushanwen/pi-ext-kit/file-lock/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@zhushanwen/pi-ext-kit/file-lock/core')>()
  return {
    ...actual,
    acquireLockSync: (filePath: string) => {
      const sim = lockSim.holderOnce
      if (!sim) return actual.acquireLockSync(filePath)
      lockSim.holderOnce = null
      sim(filePath)
      throw Object.assign(new Error('Lock file is already being held'), { code: 'ELOCKED', file: filePath })
    },
  }
})

beforeEach(() => { __p4mode.value = 'actual' })

// ======================================================================
// ← src/__tests__/process-manager-pi-path-reset.test.ts
// ======================================================================
/**
 * ProcessManager.getPiPath 失败复位测试（code-harden 审计批次 4 Wave 1，RT-2#5）。
 *
 * 被测缺口：piPathPromise 无失败复位——探测链抛错被 pin 成进程生命周期内永久
 * rejected，同一 ProcessManager 实例后续 createSession 全部失败。修复后 catch 内
 * 置空 piPathPromise 再重抛（防御性复位）：失败仍向上传播（不吞错），但下次调用
 * 重新探测。注释口径 = 审查 D 裁决：findPiExecutable 唯一抛出点是 packaged 内置
 * 二进制缺失（确定性失败，重启前不自愈），复位不承诺恢复语义，仅防未来新增瞬态
 * 失败源被永久定罪。
 *
 * Mock 策略：与 process-manager-exit.test.ts 同构（mock child_process/fs，真实
 * RpcClient 跑在 fakeProc 上）+ 直接 mock find-pi-executable 控制抛错/成功（同
 * process-manager-pi-version.test.ts 先例）。
 *
 * 运行：cd packages/runtime && npx vitest run src/__tests__/process-manager-pi-path-reset.test.ts
 */






// ── Mocks ────────────────────────────────────────────────────────

const findPiMock = vi.hoisted(() => vi.fn((): string => '/fake-tools/pi'))


const procExitHandlers: Array<(code: number | null) => void> = []
const fakeProc = {
  exitCode: null as number | null,
  on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
    if (event === 'exit') procExitHandlers.push(handler as (code: number | null) => void)
    return fakeProc
  }),
  off: vi.fn(),
  removeListener: vi.fn(),
  once: vi.fn(),
  stdout: { on: vi.fn(), resume: vi.fn(), destroy: vi.fn() },
  stderr: { on: vi.fn() },
  stdin: {
    write: vi.fn(() => true),
    once: vi.fn(),
    on: vi.fn(), // RT-2#1 起 rpc-client 在源头接线 stdin 流错误（stdin.on('error')）
  },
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















// ── Tests ────────────────────────────────────────────────────────

describe('ProcessManager.getPiPath 失败复位（RT-2#5）', () => {
  beforeEach(() => { __p4mode.value = 'a' })

  let pm: ProcessManager

  beforeEach(() => {
    procExitHandlers.length = 0
    fakeProc.on.mockClear()
    findPiMock.mockReset()
    findPiMock.mockReturnValue('/fake-tools/pi')
    pm = new ProcessManager('/mock/project')
  })

  afterEach(async () => {
    await pm.destroyAll()
  })

  it('探测失败后复位：下次调用重新探测（失败不被 pin 成永久 rejected）', async () => {
    // 首次探测抛错（findPiExecutable 唯一抛出点形态：packaged 内置二进制缺失）→
    // createSession rejects，错误原文向上传播（复位不吞错）
    findPiMock.mockImplementation(() => {
      throw new Error('Bundled pi binary not found')
    })
    await expect(pm.createSession('s1', '/mock/cwd')).rejects.toThrow('Bundled pi binary not found')
    expect(findPiMock).toHaveBeenCalledTimes(1)

    // 修复前：piPathPromise 保持 rejected，第二次 createSession 直接拒绝且
    // findPiExecutable 不再被调（调用计数停在 1）。修复后：复位 → 重新探测成功
    findPiMock.mockReturnValue('/fake-tools/pi')
    const client = await pm.createSession('s1', '/mock/cwd')
    expect(findPiMock).toHaveBeenCalledTimes(2)
    expect(client).toBeDefined()
  })

  it('成功路径语义不变：一次成功探测后永久缓存（不重复探测）', async () => {
    await pm.createSession('s1', '/mock/cwd')
    await pm.createSession('s2', '/mock/cwd')
    // 成功值缓存：两次 createSession 只探测一次（piPath 短路）
    expect(findPiMock).toHaveBeenCalledTimes(1)
  })
})

// ======================================================================
// ← test/preset-pi-store-bundle.test.ts
// ======================================================================


















// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← test/preset-service.test.ts
// ======================================================================

/** readFileSync 第一个参数类型（number fd 或 string 路径）。 */
type PathOrFd = Parameters<typeof import('node:fs')['readFileSync']>[0]





// ======================================================================
// ← session-lifecycle-death-disposition.test.ts
// ======================================================================

/** 捕获到的一次死亡处置 fire（detail.hasDestroySink 是本文件的断言本体） */
interface DispositionFire { // oe-exempt:20261224:test:测试内 fixture 形态类型（单实现为当前测试形态，非生产扩展点）
  sessionId: string
  disposition: 'delete' | 'suppress' | 'archive'
  hasDestroySink: boolean
}


let fires: DispositionFire[] = []


let unsubscribe: () => void = () => {}


let tmpDir_m2: string


let tmpFile: string

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('preset-pi-store-bundle', () => {
  beforeEach(() => { __p4mode.value = 'b' })

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('preset-pi-store-bundle', () => {
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('preset-service', () => {
describe('preset-service', () => {
/**
 * PresetService 单测（wave 1: 存储内核 + CRUD / wave 2: resolve + extension mode 过滤）。
 *
 * wave 1（10 个 testCase）：CRUD + builtin 保护 + IO 容错。
 * wave 2（6 个 testCase）：resolve 各 mode 分支 + infrastructure 保活 + toolArgs 映射 + flags 透传。
 *
 * mock 策略：fake ConfigStore（getConfigDir 返回 tmpdir）+ fake ExtensionService
 * （wave1 用空占位；wave2 注入固定 getDiscoveredAndDisabled 返回值）。
 */
/**
 * vi.mock node:fs：只拦截 extension 相关路径（resolveExtensions 内 readPkgMeta 读 package.json），
 * 让假路径返回真实包名（@zhushanwen/pi-notify 等），使 resolveExtensions 真正走
 * infrastructure/feature 分支。其他文件（pi-presets.json/settings.json）透传 actual.readFileSync，
 * 保证 wave1 / 其他 wave2 测试的真实 fs 读取不受影响。
 */

/** 只暴露 getConfigDir 的最小 fake configStore。 */
function makeFakeConfigStore(configDir: string) {
  return { getConfigDir: () => configDir }
}

/** 占位 fake extensionService（wave1 不调用）。wave2 用 makeFakeExtensionStoreForResolve。 */
function makeFakeExtensionStore() {
  return {
    scanExtensions: vi.fn(async () => []),
    getExtensionPaths: vi.fn(async () => []),
    getSkillPaths: vi.fn(async () => []),
  }
}

/**
 * wave2 resolve 测试用的 fake extensionService：可控的 discovered/disabled。
 *
 * resolveExtensionPaths 调 getDiscoveredAndDisabled（返回原始 discovered + disabledSet），
 * 本地再 resolveExtensions + applyPresetMode。所以 fake 需 mock getDiscoveredAndDisabled
 * （不再 mock scanExtensions/getExtensionPaths，resolve 不再调它们；保留方法占位给可能用到的地方）。
 *
 * discovered: getDiscoveredAndDisabled 返回的原始发现结果（path + source；npm 化 builtin
 * infrastructure 包也经此集合进入——builtin npm 化后无独立路径注入）。
 * disabledNames: 包名数组（不含 npm: 前缀），fake 内部转成 `npm:<name>` 形式的 Set。
 */
function makeFakeExtensionStoreForResolve(
  discovered: DiscoveredExtension[],
  disabledNames: string[],
) {
  return {
    getDiscoveredAndDisabled: vi.fn(async () => ({
      discovered,
      disabledSet: new Set(disabledNames.map(n => `npm:${n}`)),
    })),
    getSkillPaths: vi.fn(async () => []),
    // 保留 scanExtensions/getExtensionPaths 占位（resolve 不再调，但保留兼容其他可能用到的地方）
    scanExtensions: vi.fn(async () => []),
    getExtensionPaths: vi.fn(async () => []),
  }
}

/** 构造最小 PiLaunchPreset（仅本 wave resolve 关心的字段，其余缺省）。 */
function makePreset(overrides: Partial<PiLaunchPreset>): PiLaunchPreset {
  return {
    id: 'test-preset',
    name: 'test',
    builtin: false,
    order: 0,
    toolMode: 'all',
    extensionMode: 'all',
    ...overrides,
  }
}

let tmpDir: string
let presetService: PresetService

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'preset-service-test-'))
  const configStore = makeFakeConfigStore(tmpDir)
  const extensionStore = makeFakeExtensionStore()
  presetService = new PresetService(
    configStore as unknown as ConstructorParameters<typeof PresetService>[0],
    extensionStore as unknown as ConstructorParameters<typeof PresetService>[1],
  )
})

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function piPresetsPath(): string {
  return join(tmpDir, 'pi-presets.json')
}

function writeFile(file: PiPresetsFile): void {
  writeFileSync(piPresetsPath(), JSON.stringify(file, null, 2), 'utf-8')
}

function readFile(): PiPresetsFile | undefined {
  if (!existsSync(piPresetsPath())) return undefined
  return JSON.parse(readFileSync(piPresetsPath(), 'utf-8')) as PiPresetsFile
}

describe('PresetService · wave 1 存储内核', () => {
  // ── 读路径 ──────────────────────────────────────────────────

  it('w1-tc1: getAllPresets 用户文件不存在时返回 DEFAULT_PRESETS', () => {
    expect(existsSync(piPresetsPath())).toBe(false)
    const all = presetService.getAllPresets()
    expect(all).toHaveLength(DEFAULT_PRESETS.length)
    expect(all.map(p => p.id)).toEqual(DEFAULT_PRESETS.map(p => p.id))
    // 按 order 升序
    expect(all.map(p => p.order)).toEqual([...DEFAULT_PRESETS].map(p => p.order).sort((a, b) => a - b))
  })

  it('w1-tc2: getAllPresets 用户覆盖 builtin 字段按 id 合并 + 自定义追加', () => {
    const file: PiPresetsFile = {
      version: 1,
      defaultPresetId: BUILTIN_PRESET_IDS.FULL,
      presets: [
        // 覆盖 builtin:full 的 description
        {
          ...DEFAULT_PRESETS[0]!,
          id: BUILTIN_PRESET_IDS.FULL,
          name: '全工具模式',
          builtin: true,
          order: 0,
          description: '我被用户改了',
        },
        // 一个自定义
        {
          id: 'uuid-custom-1',
          name: '我的预设',
          builtin: false,
          order: 10,
          toolMode: 'all',
          extensionMode: 'all',
        },
      ],
    }
    writeFile(file)

    const all = presetService.getAllPresets()
    // 4 个 DEFAULT + 1 个自定义
    expect(all).toHaveLength(5)
    const full = all.find(p => p.id === BUILTIN_PRESET_IDS.FULL)!
    expect(full.description).toBe('我被用户改了')
    expect(full.toolMode).toBe('all') // 来自 DEFAULT 兜底（用户未传则保留 DEFAULT 值）
    const custom = all.find(p => p.id === 'uuid-custom-1')
    expect(custom).toBeDefined()
    expect(custom!.builtin).toBe(false)
    // 按 order 升序：0(full), 1(orch), 2(ro), 3(dispatch), 10(custom)
    expect(all.map(p => p.order)).toEqual([0, 1, 2, 3, 10])
  })

  it('w1-tc9: getPreset 找不到返回 undefined，builtin:full 总能找到', () => {
    expect(presetService.getPreset('nope')).toBeUndefined()
    const full = presetService.getPreset(BUILTIN_PRESET_IDS.FULL)
    expect(full).toBeDefined()
    expect(full!.id).toBe(BUILTIN_PRESET_IDS.FULL)
  })

  // ── 写路径 ──────────────────────────────────────────────────

  it('w1-tc3: savePreset 对 builtin preset 保护 id/builtin/order/name', () => {
    presetService.savePreset({
      id: BUILTIN_PRESET_IDS.FULL,
      name: 'hacked', // 应被忽略（保留 DEFAULT '全工具模式'）
      builtin: true,
      order: 99, // 应被忽略（保留 DEFAULT 0）
      toolMode: 'allowlist',
      allowedTools: ['read'],
      extensionMode: 'all',
    })

    const full = presetService.getPreset(BUILTIN_PRESET_IDS.FULL)!
    expect(full.name).toBe('全工具模式') // 保护
    expect(full.order).toBe(0) // 保护
    expect(full.builtin).toBe(true)
    expect(full.toolMode).toBe('allowlist') // 用户值生效
    expect(full.allowedTools).toEqual(['read'])
  })

  it('w1-tc4: savePreset 传 builtin id 但 builtin:false 抛 PresetGuardError', () => {
    expect(() => {
      presetService.savePreset({
        id: BUILTIN_PRESET_IDS.FULL,
        name: 'x',
        builtin: false, // 试图降级逃逸
        order: 0,
        toolMode: 'all',
        extensionMode: 'all',
      })
    }).toThrow(PresetGuardError)

    // 文件未写入（savePreset 在校验阶段就抛错）
    // 直接读 pi-presets.json 应不存在或不含该篡改项
    const onDisk = readFile()
    expect(onDisk?.presets ?? []).toEqual([])
  })

  it('w1-tc5: deletePreset 内置 preset 抛 PresetGuardError，文件不变', () => {
    // 先写一个合法 pi-presets.json
    writeFile({
      version: 1,
      presets: [
        { ...DEFAULT_PRESETS[0]!, description: 'preset' },
      ],
    })

    expect(() => {
      presetService.deletePreset(BUILTIN_PRESET_IDS.FULL)
    }).toThrow(PresetGuardError)

    // 文件未变更
    const onDisk = readFile()
    expect(onDisk!.presets).toHaveLength(1)
  })

  it('w1-tc6: deletePreset 自定义 preset 从文件移除', () => {
    writeFile({
      version: 1,
      presets: [
        { id: 'uuid-del', name: 'a', builtin: false, order: 5, toolMode: 'all', extensionMode: 'all' },
        { id: 'uuid-keep', name: 'b', builtin: false, order: 6, toolMode: 'all', extensionMode: 'all' },
      ],
    })

    presetService.deletePreset('uuid-del')

    const all = presetService.getAllPresets()
    expect(all.find(p => p.id === 'uuid-del')).toBeUndefined()
    expect(all.find(p => p.id === 'uuid-keep')).toBeDefined()
  })

  it('w1-tc7: getDefaultPresetId 空文件兜底 builtin:full，setDefault 后读回新值', () => {
    expect(presetService.getDefaultPresetId()).toBe(BUILTIN_PRESET_IDS.FULL)

    presetService.setDefaultPresetId(BUILTIN_PRESET_IDS.ORCHESTRATOR)

    expect(presetService.getDefaultPresetId()).toBe(BUILTIN_PRESET_IDS.ORCHESTRATOR)
    const onDisk = readFile()
    expect(onDisk!.defaultPresetId).toBe(BUILTIN_PRESET_IDS.ORCHESTRATOR)
  })

  // ── IO 容错 ────────────────────────────────────────────────

  it('w1-tc10: savePreset 新增自定义 preset 强制 builtin:false', () => {
    presetService.savePreset({
      id: 'uuid-1',
      name: '我的预设',
      // builtin 缺省
      order: 10,
      toolMode: 'all',
      extensionMode: 'all',
    } as PiLaunchPreset)

    const all = presetService.getAllPresets()
    const custom = all.find(p => p.id === 'uuid-1')
    expect(custom).toBeDefined()
    expect(custom!.builtin).toBe(false)

    // 即使传 builtin:true 也应被强制为 false
    presetService.savePreset({
      id: 'uuid-2',
      name: '伪造内置',
      builtin: true, // 试图伪造
      order: 11,
      toolMode: 'all',
      extensionMode: 'all',
    })
    const forged = presetService.getPreset('uuid-2')
    expect(forged).toBeDefined()
    expect(forged!.builtin).toBe(false)
  })
})

// ── wave 2: resolve + builtin 提取 ──────────────────────────────

describe('PresetService · wave 2 resolve', () => {
  // 本 describe 用独立的 presetService 构造（带可控 mock extensionService）
  let svcWithMock: PresetService
  let mockExt: ReturnType<typeof makeFakeExtensionStoreForResolve>

  beforeEach(() => {
    // 复用顶层 tmpDir（已是 presetService 的 configDir），但用新 mock 构造 svcWithMock
    // fixture 含三类包：infrastructure(pi-pending-notifications) + feature(pi-goal) + 2 普通(normal-a/normal-b)
    // 假路径配合文件顶部 vi.mock('node:fs') 返回真实包名，使 resolveExtensions 真正走 infra/feature 分支
    mockExt = makeFakeExtensionStoreForResolve(
      [
        // 用真实 infrastructure 包名，让 resolveExtensions 真正走 infra 分支
        { path: '/fake/ext/pi-pending-notifications', source: 'npm' },
        // feature 包
        { path: '/fake/ext/pi-goal', source: 'npm' },
        // 普通包
        { path: '/fake/ext/normal-a', source: 'user' },
        { path: '/fake/ext/normal-b', source: 'user' },
      ],
      [], // 不 disable 任何包
    )
    svcWithMock = new PresetService(
      makeFakeConfigStore(tmpDir) as unknown as ConstructorParameters<typeof PresetService>[0],
      mockExt as unknown as ConstructorParameters<typeof PresetService>[1],
    )
  })

  it('w2-tc4: resolve extensionMode=allowlist infrastructure 存活即使不在 allowlist（S2 核心）', async () => {
    const result = await svcWithMock.resolve(
      makePreset({ extensionMode: 'allowlist', allowedExtensions: ['normal-a'] }),
      '/cwd',
    )
    // infra（pi-pending-notifications 存活，即使不在 allowlist 也留）+ normal-a（在 allowlist）
    // 不含 pi-goal（feature 不在 allowlist）、normal-b（不在 allowlist）
    expect(result.extensionPaths).toEqual([
      '/fake/ext/pi-pending-notifications',
      '/fake/ext/normal-a',
    ])
  })

  it('w2-tc5: resolve extensionMode=denylist infrastructure 存活即使被列入 denylist（S2 核心）', async () => {
    const result = await svcWithMock.resolve(
      makePreset({
        extensionMode: 'denylist',
        deniedExtensions: ['@zhushanwen/pi-notify', '@zhushanwen/pi-goal', 'normal-a'],
      }),
      '/cwd',
    )
    // infra（pi-pending-notifications 扛住 denylist！即使被列入也留）
    // 不含 pi-goal / normal-a（被 deny）；normal-b 未 deny 但…保留
    expect(result.extensionPaths).toEqual([
      '/fake/ext/pi-pending-notifications',
      '/fake/ext/normal-b',
    ])
  })

  it('w2-tc7: resolve 4 种 toolMode 映射正确', async () => {
    // all → {}
    const rAll = await svcWithMock.resolve(makePreset({ toolMode: 'all' }), '/cwd')
    expect(rAll.toolArgs).toEqual({})

    // allowlist → { tools: allowedTools }
    const rAllow = await svcWithMock.resolve(
      makePreset({ toolMode: 'allowlist', allowedTools: ['read', 'grep'] }),
      '/cwd',
    )
    expect(rAllow.toolArgs).toEqual({ tools: ['read', 'grep'] })

    // denylist → { excludeTools: deniedTools }
    const rDeny = await svcWithMock.resolve(
      makePreset({ toolMode: 'denylist', deniedTools: ['bash'] }),
      '/cwd',
    )
    expect(rDeny.toolArgs).toEqual({ excludeTools: ['bash'] })

    // none → { noTools: true }
    const rNone = await svcWithMock.resolve(makePreset({ toolMode: 'none' }), '/cwd')
    expect(rNone.toolArgs).toEqual({ noTools: true })
  })

  it('w2-tc8: resolve flags/noSkills/noContextFiles + modelOverride/thinkingLevel 透传', async () => {
    const result = await svcWithMock.resolve(
      makePreset({
        noSkills: true,
        noContextFiles: true,
        modelOverride: 'anthropic/x',
        thinkingLevel: 'high',
      }),
      '/cwd',
    )
    expect(result.flags).toEqual({ noSkills: true, noContextFiles: true })
    expect(result.skillPaths).toEqual([]) // noSkills=true 清空（B1：返 [] 真清空）
    expect(result.modelOverride).toBe('anthropic/x')
    expect(result.thinkingLevel).toBe('high')
  })

  // ── B1 修复验证：resolveSkillPaths 在 noSkills=false/undefined 时返 undefined ──

  it.each([
    ['未设（缺省）', {}],
    ['显式 false', { noSkills: false }],
  ] as const)('B1: resolve noSkills %s → skillPaths 为 undefined（让 lifecycle ?? fallback 到 getSkillPaths）', async (_label, overrides) => {
    const result = await svcWithMock.resolve(makePreset(overrides), '/cwd')
    // 关键断言：undefined 而非 []。[] 是 truthy，会让 lifecycle 的 ?? fallback 失效，
    // 所有用 presetId 启动的 session 拿到空 skillPaths，所有 skill 失效（BLOCKER 根因）。
    expect(result.skillPaths).toBeUndefined()
    expect(result.flags.noSkills).toBe(false) // noSkills 默认 false
  })

  // ── 模式提示词透传（scope 微扩：PresetResolution.prompt）──

  it('模式提示词透传：resolve 返回 prompt，replace/append 逐段相等', async () => {
    const presetWithPrompt = makePreset({
      id: 'uuid-resolve-prompt',
      prompt: {
        replace: { enabled: true, prompt: '替换段' },
        append: { enabled: true, prompt: '追加段' },
      },
    })
    const result = await svcWithMock.resolve(presetWithPrompt, '/cwd')
    expect(result.prompt).toEqual({
      replace: { enabled: true, prompt: '替换段' },
      append: { enabled: true, prompt: '追加段' },
    })
    // 逐段相等（字段不丢失 / 不重写）
    expect(result.prompt!.replace).toEqual(presetWithPrompt.prompt!.replace)
    expect(result.prompt!.append).toEqual(presetWithPrompt.prompt!.append)
  })

  it('模式提示词透传：未配置 prompt → resolution.prompt 为 undefined', async () => {
    const result = await svcWithMock.resolve(makePreset({}), '/cwd')
    expect(result.prompt).toBeUndefined()
  })
})

// ── PR #117 review fixes: W-RT-1 / W-RT-2 / W-RT-3 / S-RT-2 ──────────

describe('PresetService · PR #117 review fixes', () => {
  // ── W-RT-1: coercePreset 枚举白名单校验 ──

  it('W-RT-1: getAllPresets 丢弃 toolMode 非法枚举值的脏数据 preset', () => {
    writeFile({
      version: 1,
      presets: [
        // 合法自定义 preset（应保留）
        { id: 'uuid-ok', name: 'ok', builtin: false, order: 1, toolMode: 'all', extensionMode: 'all' },
        // 脏数据：toolMode 非法（不在 all/allowlist/denylist/none）
        { id: 'uuid-bad-tool', name: 'bad', builtin: false, order: 2, toolMode: 'DROP TABLE' as PiLaunchPreset['toolMode'], extensionMode: 'all' },
        // 脏数据：extensionMode 非法
        { id: 'uuid-bad-ext', name: 'bad', builtin: false, order: 3, toolMode: 'all', extensionMode: 'HACKED' as PiLaunchPreset['extensionMode'] },
      ],
    })

    const all = presetService.getAllPresets()
    // 3 个 DEFAULT + 1 个合法自定义 = 4 个；2 个脏数据被丢弃
    expect(all).toHaveLength(DEFAULT_PRESETS.length + 1)
    expect(all.find(p => p.id === 'uuid-ok')).toBeDefined()
    expect(all.find(p => p.id === 'uuid-bad-tool')).toBeUndefined()
    expect(all.find(p => p.id === 'uuid-bad-ext')).toBeUndefined()
  })

  it('W-RT-1: importPresets 丢弃 toolMode/extensionMode 非法的 preset（导入脏数据防御）', () => {
    const dirtyJson = JSON.stringify({
      version: 1,
      presets: [
        { id: 'imp-ok', name: 'ok', builtin: false, order: 5, toolMode: 'allowlist', extensionMode: 'none' },
        { id: 'imp-bad', name: 'bad', builtin: false, order: 6, toolMode: 'EVIL', extensionMode: 'all' },
      ],
    })
    const count = presetService.importPresets(dirtyJson)
    // 只导入合法的 1 个
    expect(count).toBe(1)
    expect(presetService.getPreset('imp-ok')).toBeDefined()
    expect(presetService.getPreset('imp-bad')).toBeUndefined()
  })

  // ── W-RT-2: deletePreset 清理 defaultPresetId ──

  it('W-RT-2: deletePreset 清理指向被删 preset 的 defaultPresetId', () => {
    writeFile({
      version: 1,
      defaultPresetId: 'uuid-default',
      presets: [
        { id: 'uuid-default', name: 'to-be-deleted', builtin: false, order: 1, toolMode: 'all', extensionMode: 'all' },
      ],
    })
    expect(presetService.getDefaultPresetId()).toBe('uuid-default')

    presetService.deletePreset('uuid-default')

    // defaultPresetId 被清空 → getDefaultPresetId 回退 builtin:full（W-RT-3 校验存在性兜底）
    expect(presetService.getDefaultPresetId()).toBe(BUILTIN_PRESET_IDS.FULL)
    const onDisk = readFile()
    expect(onDisk!.defaultPresetId).toBeUndefined()
  })

  it('W-RT-2: deletePreset 不存在的 preset 是 no-op（不抛错、不写盘）', () => {
    writeFile({
      version: 1,
      defaultPresetId: BUILTIN_PRESET_IDS.FULL,
      presets: [
        { id: 'uuid-x', name: 'x', builtin: false, order: 1, toolMode: 'all', extensionMode: 'all' },
      ],
    })
    const beforeStat = statSyncOptional(piPresetsPath())

    expect(() => presetService.deletePreset('nonexistent')).not.toThrow()

    // 文件未变（no-op 不写盘）
    const afterStat = statSyncOptional(piPresetsPath())
    expect(afterStat?.mtimeMs).toBe(beforeStat?.mtimeMs)
    const onDisk = readFile()
    expect(onDisk!.presets).toHaveLength(1)
  })

  // ── W-RT-3: defaultPresetId 存在性校验 ──

  it('W-RT-3: getDefaultPresetId 指向已删 preset 时回退 builtin:full', () => {
    // defaultPresetId 指向一个不在 presets 列表里的「僵尸」id（手工构造脏文件）
    writeFile({
      version: 1,
      defaultPresetId: 'uuid-zombie',
      presets: [],
    })
    expect(presetService.getDefaultPresetId()).toBe(BUILTIN_PRESET_IDS.FULL)
  })

  // ── FR-15 下线：存量 perCwdDefaults 字段惰性清除（state-truth-sync U9）──

  it('FR-15 下线：存量 perCwdDefaults 字段在 load 时被惰性剥离并重写，其余字段原样保留', () => {
    // 存量旧数据已不是合法的现行 PiPresetsFile 形状（字段已删），用裸 JSON 直写模拟磁盘遗留
    writeFileSync(
      piPresetsPath(),
      JSON.stringify(
        {
          version: 1,
          defaultPresetId: 'uuid-legacy',
          usage: { 'uuid-legacy': { count: 2, lastUsed: 7 } },
          perCwdDefaults: { '/legacy-cwd': 'uuid-legacy' },
          presets: [
            { id: 'uuid-legacy', name: 'keep', builtin: false, order: 1, toolMode: 'all', extensionMode: 'all' },
          ],
        },
        null,
        2,
      ),
      'utf-8',
    )
    // 任一 load 路径触发剥离重写
    expect(presetService.getDefaultPresetId()).toBe('uuid-legacy')
    // 磁盘文件不再含 perCwdDefaults，其余字段原样保留
    const onDisk = readFile()
    expect('perCwdDefaults' in onDisk!).toBe(false)
    expect(onDisk!.defaultPresetId).toBe('uuid-legacy')
    expect(onDisk!.usage).toEqual({ 'uuid-legacy': { count: 2, lastUsed: 7 } })
    expect(onDisk!.presets).toHaveLength(1)
  })

  // ── S-RT-2: mtime 缓存 ──

  it('S-RT-2: getPreset 重复调用命中缓存（文件未变不重复读盘）', () => {
    writeFile({
      version: 1,
      presets: [
        { id: 'uuid-cache', name: 'cache-test', builtin: false, order: 1, toolMode: 'all', extensionMode: 'all' },
      ],
    })
    // 可观测断言：以 readFileSync 调用计数验证缓存命中。文件顶部 vi.mock('node:fs') 的
    // readFileSync 对 pi-presets.json 透传真实 fs（内容仍真实），但计数在该 mock fn 上累加；
    // 生产 loadPresetsFile 在 statSync 的 (mtimeMs, size) 键命中时跳过 readPresetsObject 的
    // readFileSync。mockClear 只清计数、不动透传实现，不影响其他用例。
    const readFileMock = vi.mocked(readFileSync)
    readFileMock.mockClear()

    // 第一次读：缓存 miss → 读盘（readFileSync ≥ 1 次）
    expect(presetService.getPreset('uuid-cache')).toBeDefined()
    const readsAfterFirst = readFileMock.mock.calls.length
    expect(readsAfterFirst).toBeGreaterThan(0)

    // 第二次读（文件未变）：缓存命中 → readFileSync 计数不增加
    expect(presetService.getPreset('uuid-cache')).toBeDefined()
    expect(readFileMock.mock.calls.length).toBe(readsAfterFirst)
  })

  it('S-RT-2: savePreset 后缓存失效，下次读拿到新值', () => {
    writeFile({
      version: 1,
      presets: [
        { id: 'uuid-invalidate', name: 'before', builtin: false, order: 1, toolMode: 'all', extensionMode: 'all' },
      ],
    })
    expect(presetService.getPreset('uuid-invalidate')!.name).toBe('before')

    // savePreset 改 name → 内部 invalidate 缓存
    presetService.savePreset({
      id: 'uuid-invalidate',
      name: 'after',
      builtin: false,
      order: 1,
      toolMode: 'all',
      extensionMode: 'all',
    })

    // 下次读拿到新值（缓存已失效，重新读盘）
    expect(presetService.getPreset('uuid-invalidate')!.name).toBe('after')
  })

  it('S-RT-2: 缓存返回的是深拷贝，调用方 mutation 不污染缓存', () => {
    writeFile({
      version: 1,
      presets: [
        { id: 'uuid-clone', name: 'original', builtin: false, order: 1, toolMode: 'all', extensionMode: 'all' },
      ],
    })
    // 第一次读拿到对象，故意 mutate
    const first = presetService.getPreset('uuid-clone')!
    first.name = 'mutated'
    // 注意：getPreset 返回的是 getAllPresets().find()，每次都 new 对象，但底层 loadPresetsFile
    // 命中缓存返回的是 clonePresetsFile 的拷贝，所以 mutate 不影响缓存内部 file。

    // 第二次读应仍是原值（缓存未被污染）
    const second = presetService.getPreset('uuid-clone')!
    expect(second.name).toBe('original')
  })
})

describe('PresetService · parsePresetsFileFromDisk 容错分支覆盖', () => {
  it('顶层是 JSON 数组 → 空骨架兜底不抛错（getAllPresets 返回 DEFAULT）', () => {
    writeFileSync(piPresetsPath(), JSON.stringify([{ id: 'x' }]), 'utf-8')
    expect(presetService.getAllPresets().map(p => p.id)).toEqual(DEFAULT_PRESETS.map(p => p.id))
  })

  it('顶层是 JSON null → 空骨架兜底不抛错', () => {
    writeFileSync(piPresetsPath(), 'null', 'utf-8')
    expect(presetService.getAllPresets().map(p => p.id)).toEqual(DEFAULT_PRESETS.map(p => p.id))
  })

  it('presets 字段非数组（对象）→ presets 兜底空，usage/defaultPresetId 仍透传', () => {
    writeFileSync(
      piPresetsPath(),
      JSON.stringify({
        presets: { id: 'not-an-array' },
        usage: { 'custom-1': { count: 3, lastUsed: 42 } },
        defaultPresetId: 'custom-1',
      }),
      'utf-8',
    )
    // 无合法 preset → defaultPresetId 指向不存在的 id，getDefaultPresetId 兜底 builtin:full（W-RT-3 语义）
    expect(presetService.getDefaultPresetId()).toBe(BUILTIN_PRESET_IDS.FULL)
    expect(presetService.getUsage()).toEqual({ 'custom-1': { count: 3, lastUsed: 42 } })
  })

  it('usage 非 Record 形状（数组/标量）→ 丢弃为 undefined，不抛错', () => {
    writeFileSync(
      piPresetsPath(),
      JSON.stringify({
        presets: [],
        usage: ['bad'],
        defaultPresetId: 123,
      }),
      'utf-8',
    )
    expect(presetService.getUsage()).toEqual({})
    // defaultPresetId 非字符串 → undefined → 兜底 builtin:full
    expect(presetService.getDefaultPresetId()).toBe(BUILTIN_PRESET_IDS.FULL)
  })
})

/** stat 文件，不存在返回 undefined（测试辅助）。 */
function statSyncOptional(path: string): { mtimeMs: number; size: number } | undefined {
  try {
    const s = statSyncInternal(path)
    return { mtimeMs: s.mtimeMs, size: s.size }
  } catch {
    return undefined
  }
}

// ── 模式提示词：写路整条拒 + 读路段级折叠 + 导入路整条拒 ──────────

describe('PresetService · 模式提示词校验', () => {
  /** 生成指定长度的提示词占位文本。 */
  const longPrompt = (n: number): string => 'x'.repeat(n)

  it('写路整条拒：replace 9000 + append 9000（合计 18000）→ savePreset 抛错，文案含实际合计值 18000', () => {
    expect(() => {
      presetService.savePreset(
        makePreset({
          id: 'uuid-prompt-total',
          prompt: {
            replace: { enabled: true, prompt: longPrompt(9000) },
            append: { enabled: true, prompt: longPrompt(9000) },
          },
        }),
      )
    }).toThrow(PresetGuardError)
    // 错误文案含实际合计值（形如「模式提示词合计 18000 / 16000 字符，请精简总长」）
    expect(() => {
      presetService.savePreset(
        makePreset({
          id: 'uuid-prompt-total-2',
          prompt: {
            replace: { enabled: true, prompt: longPrompt(9000) },
            append: { enabled: true, prompt: longPrompt(9000) },
          },
        }),
      )
    }).toThrow(/模式提示词合计 18000 \/ 16000/)
    // 整条拒绝 → 未写盘
    expect(readFile()?.presets ?? []).toEqual([])
  })

  it('写路整条拒：段限 单段 16001 → 抛错且文案含该段实际长度', () => {
    expect(() => {
      presetService.savePreset(
        makePreset({
          id: 'uuid-prompt-seg',
          prompt: { append: { enabled: true, prompt: longPrompt(16001) } },
        }),
      )
    }).toThrow(/16001/)
    expect(readFile()?.presets ?? []).toEqual([])
  })

  it('写路整条拒：prompt 段形状非法 → 抛 PresetGuardError', () => {
    // prompt 非对象
    expect(() => {
      presetService.savePreset(
        makePreset({ id: 'uuid-prompt-shape-1', prompt: 'not-an-object' as unknown as PiLaunchPreset['prompt'] }),
      )
    }).toThrow(PresetGuardError)
    // enabled 非 boolean
    expect(() => {
      presetService.savePreset(
        makePreset({
          id: 'uuid-prompt-shape-2',
          prompt: { append: { enabled: 'yes' as unknown as boolean, prompt: 'x' } },
        }),
      )
    }).toThrow(PresetGuardError)
    // prompt 非 string
    expect(() => {
      presetService.savePreset(
        makePreset({
          id: 'uuid-prompt-shape-3',
          prompt: { append: { enabled: true, prompt: 42 as unknown as string } },
        }),
      )
    }).toThrow(PresetGuardError)
  })

  it('写路：合法提示词（合计恰为 16000 边界）正常写入并可读回', () => {
    presetService.savePreset(
      makePreset({
        id: 'uuid-prompt-ok',
        prompt: {
          replace: { enabled: true, prompt: longPrompt(8000) },
          append: { enabled: false, prompt: longPrompt(8000) },
        },
      }),
    )
    const saved = presetService.getPreset('uuid-prompt-ok')
    expect(saved).toBeDefined()
    expect(saved!.prompt!.replace!.enabled).toBe(true)
    expect(saved!.prompt!.replace!.prompt.length).toBe(8000)
    expect(saved!.prompt!.append!.enabled).toBe(false)
  })

  it('读路段级折叠：两段各 16000（各不超段限、合计 32000）→ 保留 preset，丢 append、留 replace，issues 记合计与丢弃项', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    writeFileSync(
      piPresetsPath(),
      JSON.stringify({
        version: 1,
        presets: [
          {
            id: 'uuid-prompt-fold-total',
            name: 'fold-total',
            builtin: false,
            order: 1,
            toolMode: 'all',
            extensionMode: 'all',
            prompt: {
              replace: { enabled: true, prompt: longPrompt(16000) },
              append: { enabled: true, prompt: longPrompt(16000) },
            },
          },
        ],
      }),
      'utf-8',
    )

    const folded = presetService.getAllPresets().find(p => p.id === 'uuid-prompt-fold-total')
    // 不整条丢：preset 仍在
    expect(folded).toBeDefined()
    // replace 保留（语义更重 / 用户更难自恢复），append 优先丢弃
    expect(folded!.prompt!.replace).toBeDefined()
    expect(folded!.prompt!.replace!.prompt.length).toBe(16000)
    expect(folded!.prompt!.append).toBeUndefined()
    // issues 记录实际合计值与丢弃项（经 warn 日志可观测）
    const warnText = warnSpy.mock.calls.map(c => c.join(' ')).join('\n')
    expect(warnText).toContain('32000')
    expect(warnText).toContain('append')
    warnSpy.mockRestore()
  })

  it('读路段级折叠：单段超段限（16001）→ 只丢该段，preset 与另一段保留', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    writeFileSync(
      piPresetsPath(),
      JSON.stringify({
        version: 1,
        presets: [
          {
            id: 'uuid-prompt-fold-seg',
            name: 'fold-seg',
            builtin: false,
            order: 1,
            toolMode: 'all',
            extensionMode: 'all',
            prompt: {
              replace: { enabled: true, prompt: longPrompt(16001) },
              append: { enabled: true, prompt: 'kept' },
            },
          },
        ],
      }),
      'utf-8',
    )

    const folded = presetService.getAllPresets().find(p => p.id === 'uuid-prompt-fold-seg')
    expect(folded).toBeDefined()
    expect(folded!.prompt!.replace).toBeUndefined()
    expect(folded!.prompt!.append!.prompt).toBe('kept')
    expect(warnSpy.mock.calls.map(c => c.join(' ')).join('\n')).toContain('16001')
    warnSpy.mockRestore()
  })

  it('读路段级折叠：prompt 形状非法 → 丢 prompt 字段，preset 整条保留', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    writeFileSync(
      piPresetsPath(),
      JSON.stringify({
        version: 1,
        presets: [
          {
            id: 'uuid-prompt-fold-shape',
            name: 'fold-shape',
            builtin: false,
            order: 1,
            toolMode: 'all',
            extensionMode: 'all',
            prompt: 'not-an-object',
          },
        ],
      }),
      'utf-8',
    )

    const folded = presetService.getAllPresets().find(p => p.id === 'uuid-prompt-fold-shape')
    expect(folded).toBeDefined()
    expect(folded!.prompt).toBeUndefined()
    warnSpy.mockRestore()
  })

  it('读路段级折叠：容器无任何可识别段（{foo:1}）→ 仍丢弃 prompt，但产出 issue + warn（可观测）', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    writeFileSync(
      piPresetsPath(),
      JSON.stringify({
        version: 1,
        presets: [
          {
            id: 'uuid-prompt-fold-unknown',
            name: 'fold-unknown',
            builtin: false,
            order: 1,
            toolMode: 'all',
            extensionMode: 'all',
            // 普通对象但无可识别段（replace/append 都不在）——旧行为静默丢弃，无可观测信号
            prompt: { foo: 'SECRET_VALUE' },
          },
        ],
      }),
      'utf-8',
    )

    const folded = presetService.getAllPresets().find(p => p.id === 'uuid-prompt-fold-unknown')
    // 行为不变：preset 保留、prompt 容器仍被丢弃
    expect(folded).toBeDefined()
    expect(folded!.prompt).toBeUndefined()
    // 可观测：warn 恰一次，文案含「无可识别段」与键名 foo（只记键名不记值）
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const warnText = warnSpy.mock.calls.map(c => c.join(' ')).join('\n')
    expect(warnText).toContain('无可识别段')
    expect(warnText).toContain('foo')
    // 值不进日志（值可能是用户提示词正文）
    expect(warnText).not.toContain('SECRET_VALUE')
    warnSpy.mockRestore()
  })

  it('读路字段级折叠：数组型可选字段形状非法 → 只丢该字段，preset 整条保留 + warn 可观测', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    writeFileSync(
      piPresetsPath(),
      JSON.stringify({
        version: 1,
        presets: [
          {
            id: 'uuid-array-fold',
            name: 'array-fold',
            builtin: false,
            order: 1,
            toolMode: 'allowlist',
            extensionMode: 'denylist',
            // 脏数据：字符串形态（下游 `?? []` 不设防）与混合类型数组
            allowedTools: 'read',
            deniedTools: ['read', 42],
            allowedExtensions: 'pi-goal',
            deniedExtensions: ['@zhushanwen/pi-goal'],
          },
        ],
      }),
      'utf-8',
    )

    const folded = presetService.getAllPresets().find(p => p.id === 'uuid-array-fold')
    // 不整条丢：preset 仍在
    expect(folded).toBeDefined()
    // 非法字段被丢弃，合法数组原样保留
    expect(folded!.allowedTools).toBeUndefined()
    expect(folded!.deniedTools).toBeUndefined()
    expect(folded!.allowedExtensions).toBeUndefined()
    expect(folded!.deniedExtensions).toEqual(['@zhushanwen/pi-goal'])
    // 可观测：一条 warn 记录全部被折叠字段（字段级与提示词段级合并为一次调用）
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const warnText = warnSpy.mock.calls.map(c => c.join(' ')).join('\n')
    expect(warnText).toContain('allowedTools')
    expect(warnText).toContain('deniedTools')
    expect(warnText).toContain('allowedExtensions')
    warnSpy.mockRestore()
  })

  it('导入路整条拒：超限项导入 → 拒绝且不写盘（合法项也不落盘）', () => {
    // 盘上放一个既有合法 preset，用于验证导入失败后磁盘内容不变
    writeFile({
      version: 1,
      presets: [
        { id: 'uuid-existing', name: 'existing', builtin: false, order: 1, toolMode: 'all', extensionMode: 'all' },
      ],
    })
    const before = readFile()

    const json = JSON.stringify({
      version: 1,
      presets: [
        {
          id: 'imp-ok',
          name: 'ok',
          builtin: false,
          order: 5,
          toolMode: 'all',
          extensionMode: 'all',
          prompt: { append: { enabled: true, prompt: longPrompt(100) } },
        },
        {
          id: 'imp-over',
          name: 'over',
          builtin: false,
          order: 6,
          toolMode: 'all',
          extensionMode: 'all',
          prompt: {
            replace: { enabled: true, prompt: longPrompt(9000) },
            append: { enabled: true, prompt: longPrompt(9000) },
          },
        },
      ],
    })

    expect(() => presetService.importPresets(json)).toThrow(PresetGuardError)

    // 不写盘：既有内容逐字不变，合法项 imp-ok 也未落盘（整条语义）
    const after = readFile()
    expect(after!.presets.map(p => p.id)).toEqual(before!.presets.map(p => p.id))
    expect(presetService.getPreset('imp-ok')).toBeUndefined()
  })

  it('导入路：合法提示词正常导入（与写路同契约）', () => {
    const json = JSON.stringify({
      version: 1,
      presets: [
        {
          id: 'imp-prompt-ok',
          name: 'ok',
          builtin: false,
          order: 5,
          toolMode: 'all',
          extensionMode: 'all',
          prompt: { append: { enabled: true, prompt: '你好' } },
        },
      ],
    })
    expect(presetService.importPresets(json)).toBe(1)
    expect(presetService.getPreset('imp-prompt-ok')!.prompt!.append!.prompt).toBe('你好')
  })
})
})
describe('preset-message-handler', () => {
/**
 * PresetMessageHandler 单测 —— preset.* 消息路由 + PresetService 调用验证。
 *
 * 覆盖：
 * - preset.list → reply { presets }（getAllPresets 返回值）
 * - preset.getDefault → reply { presetId }（getDefaultPresetId 返回值）
 * - preset.setDefault → reply ack（setDefaultPresetId 被调用）
 * - preset.create → reply { preset }（savePreset + getPreset）
 * - preset.update → reply { preset }（savePreset + getPreset）
 * - preset.delete → reply ack（deletePreset 被调用）
 * - PresetGuardError → error envelope（code='preset_guard_error'）
 *
 * mock 策略：mock PresetService 方法，捕获 reply/sendError 调用。
 * 运行：cd packages/runtime && npx vitest run test/preset-message-handler.test.ts
 */
// ── Fixtures ──────────────────────────────────────────────────────

const fullPreset: PiLaunchPreset = {
  id: 'builtin:full',
  name: '全工具模式',
  builtin: true,
  order: 0,
  toolMode: 'all',
  extensionMode: 'all',
}

const customPreset: PiLaunchPreset = {
  id: 'custom:test-uuid',
  name: '自定义预设',
  builtin: false,
  order: 3,
  toolMode: 'allowlist',
  allowedTools: ['read', 'grep'],
  extensionMode: 'all',
}

// ── Mocks ─────────────────────────────────────────────────────────

function createMockWs(): WebSocket {
  return {} as WebSocket
}

function createMockPresetService() {
  const mock = {
    getAllPresets: vi.fn().mockReturnValue([fullPreset, customPreset]),
    getPreset: vi.fn().mockImplementation((id: string) => {
      if (id === 'builtin:full') return fullPreset
      if (id === 'custom:test-uuid') return customPreset
      return undefined
    }),
    getDefaultPresetId: vi.fn().mockReturnValue('builtin:full'),
    setDefaultPresetId: vi.fn(),
    savePreset: vi.fn(),
    deletePreset: vi.fn(),
    recordUsage: vi.fn(),
    getUsage: vi.fn().mockReturnValue({}),
    exportPresets: vi.fn().mockReturnValue('{}'),
    importPresets: vi.fn().mockReturnValue(0),
  }
  return { mock, service: mock as unknown as import('../../../services/preset-service.js').PresetService }
}

function createMockContext() {
  const { mock, service: presetService } = createMockPresetService()
  return {
    mock,
    presetService,
    send: vi.fn(),
    sendError: vi.fn(),
    reply: vi.fn(),
  }
}

// ── Tests ─────────────────────────────────────────────────────────

describe('PresetMessageHandler', () => {
  let ctx: ReturnType<typeof createMockContext>
  let handler: PresetMessageHandler
  let ws: WebSocket

  beforeEach(() => {
    ctx = createMockContext()
    handler = new PresetMessageHandler(ctx)
    ws = createMockWs()
  })

  it('handles 消息类型清单包含 10 个 preset.* 类型', () => {
    expect(handler.handles).toEqual([
      'preset.list',
      'preset.getDefault',
      'preset.setDefault',
      'preset.create',
      'preset.update',
      'preset.delete',
      'preset.recordUsage',
      'preset.getUsage',
      'preset.export',
      'preset.import',
    ])
  })

  describe('preset.list', () => {
    it('调用 getAllPresets 并 reply { presets }', async () => {
      const msg = { type: 'preset.list' as const, id: 'req-1', payload: {} }
      const result = await handler.handlePresetMessage(msg, ws)
      expect(result).toBe(true)
      expect(ctx.mock.getAllPresets).toHaveBeenCalledTimes(1)
      expect(ctx.reply).toHaveBeenCalledWith(ws, 'req-1', 'preset.list', { presets: [fullPreset, customPreset] })
    })
  })

  describe('preset.getDefault', () => {
    it('调用 getDefaultPresetId 并 reply { presetId }', async () => {
      const msg = { type: 'preset.getDefault' as const, id: 'req-2', payload: {} }
      const result = await handler.handlePresetMessage(msg, ws)
      expect(result).toBe(true)
      expect(ctx.mock.getDefaultPresetId).toHaveBeenCalledTimes(1)
      expect(ctx.reply).toHaveBeenCalledWith(ws, 'req-2', 'preset.getDefault', { presetId: 'builtin:full' })
    })
  })

  describe('preset.setDefault', () => {
    it('调用 setDefaultPresetId 并 reply ack（S-TR-1：ack 型 reply 占位对象）', async () => {
      const msg = { type: 'preset.setDefault' as const, id: 'req-3', payload: { presetId: 'custom:test-uuid' } }
      const result = await handler.handlePresetMessage(msg, ws)
      expect(result).toBe(true)
      expect(ctx.mock.setDefaultPresetId).toHaveBeenCalledWith('custom:test-uuid')
      // S-TR-1：reply() 用 ServerMessageMap[T] 占位对象（domain register<void> 忽略 payload）
      expect(ctx.reply).toHaveBeenCalledWith(ws, 'req-3', 'preset.setDefault', expect.any(Object))
    })
  })

  describe('preset.create', () => {
    it('调用 savePreset 并 reply { preset }（W-TR-1：直接用传入 preset，不再二次 getPreset）', async () => {
      const msg = { type: 'preset.create' as const, id: 'req-4', payload: { preset: customPreset } }
      const result = await handler.handlePresetMessage(msg, ws)
      expect(result).toBe(true)
      expect(ctx.mock.savePreset).toHaveBeenCalledWith(customPreset)
      // W-TR-1：handler 不再调 getPreset（避免二次 loadPresetsFile），直接用传入 preset reply。
      expect(ctx.mock.getPreset).not.toHaveBeenCalled()
      expect(ctx.reply).toHaveBeenCalledWith(ws, 'req-4', 'preset.create', { preset: customPreset })
    })
  })

  describe('preset.update', () => {
    it('调用 savePreset 并 reply { preset }（W-TR-1：直接用传入 preset）', async () => {
      const updated = { ...customPreset, name: '新名称' }
      const msg = { type: 'preset.update' as const, id: 'req-5', payload: { preset: updated } }
      const result = await handler.handlePresetMessage(msg, ws)
      expect(result).toBe(true)
      expect(ctx.mock.savePreset).toHaveBeenCalledWith(updated)
      // W-TR-1：用传入的 updated（含改名）reply，不是 getPreset 返回的旧值。
      expect(ctx.reply).toHaveBeenCalledWith(ws, 'req-5', 'preset.update', { preset: updated })
    })
  })

  describe('preset.delete', () => {
    it('调用 deletePreset 并 reply ack（S-TR-1：ack 型 reply 占位对象）', async () => {
      const msg = { type: 'preset.delete' as const, id: 'req-6', payload: { presetId: 'custom:test-uuid' } }
      const result = await handler.handlePresetMessage(msg, ws)
      expect(result).toBe(true)
      expect(ctx.mock.deletePreset).toHaveBeenCalledWith('custom:test-uuid')
      expect(ctx.reply).toHaveBeenCalledWith(ws, 'req-6', 'preset.delete', expect.any(Object))
    })
  })

  // ── FR-14/FR-15/FR-13 测试 ──

  describe('preset.recordUsage (FR-14)', () => {
    it('调用 recordUsage 并 reply ack（S-TR-1：ack 型 reply 占位对象）', async () => {
      const msg = { type: 'preset.recordUsage' as const, id: 'req-7', payload: { presetId: 'builtin:full' } }
      const result = await handler.handlePresetMessage(msg, ws)
      expect(result).toBe(true)
      expect(ctx.mock.recordUsage).toHaveBeenCalledWith('builtin:full')
      expect(ctx.reply).toHaveBeenCalledWith(ws, 'req-7', 'preset.recordUsage', expect.any(Object))
    })
  })

  describe('preset.getUsage (FR-14)', () => {
    it('调用 getUsage 并 reply { usage }', async () => {
      ctx.mock.getUsage.mockReturnValue({ 'builtin:full': { count: 5, lastUsed: 1000 } })
      const msg = { type: 'preset.getUsage' as const, id: 'req-8', payload: {} }
      const result = await handler.handlePresetMessage(msg, ws)
      expect(result).toBe(true)
      expect(ctx.reply).toHaveBeenCalledWith(ws, 'req-8', 'preset.getUsage', { usage: { 'builtin:full': { count: 5, lastUsed: 1000 } } })
    })
  })

  describe('preset.export (FR-13)', () => {
    it('调用 exportPresets 并 reply { json }', async () => {
      ctx.mock.exportPresets.mockReturnValue('{"presets":[],"version":1}')
      const msg = { type: 'preset.export' as const, id: 'req-11', payload: {} }
      const result = await handler.handlePresetMessage(msg, ws)
      expect(result).toBe(true)
      expect(ctx.reply).toHaveBeenCalledWith(ws, 'req-11', 'preset.export', { json: '{"presets":[],"version":1}' })
    })
  })

  describe('preset.import (FR-13)', () => {
    it('调用 importPresets 并 reply { count }', async () => {
      ctx.mock.importPresets.mockReturnValue(3)
      const msg = { type: 'preset.import' as const, id: 'req-12', payload: { json: '{"presets":[],"version":1}' } }
      const result = await handler.handlePresetMessage(msg, ws)
      expect(result).toBe(true)
      expect(ctx.mock.importPresets).toHaveBeenCalledWith('{"presets":[],"version":1}')
      expect(ctx.reply).toHaveBeenCalledWith(ws, 'req-12', 'preset.import', { count: 3 })
    })
  })

  describe('错误处理', () => {
    it('PresetGuardError → sendError envelope（code=preset_guard_error）', async () => {
      ctx.mock.savePreset.mockImplementationOnce(() => {
        throw new PresetGuardError('cannot delete builtin preset')
      })
      const msg = { type: 'preset.create' as const, id: 'err-1', payload: { preset: fullPreset } }
      const result = await handler.handlePresetMessage(msg, ws)
      expect(result).toBe(true)
      expect(ctx.sendError).toHaveBeenCalledWith(ws, 'preset_guard_error', 'cannot delete builtin preset', 'err-1')
    })

    it('普通 Error → sendError envelope（code=preset_guard_error 兜底）', async () => {
      ctx.mock.deletePreset.mockImplementationOnce(() => {
        throw new Error('disk full')
      })
      const msg = { type: 'preset.delete' as const, id: 'err-2', payload: { presetId: 'custom:x' } }
      const result = await handler.handlePresetMessage(msg, ws)
      expect(result).toBe(true)
      expect(ctx.sendError).toHaveBeenCalledWith(ws, 'preset_guard_error', 'disk full', 'err-2')
    })

    it('带 code 的 Error → 透传 code', async () => {
      const err = new Error('custom error') as Error & { code: string }
      err.code = 'CUSTOM_CODE'
      ctx.mock.deletePreset.mockImplementationOnce(() => { throw err })
      const msg = { type: 'preset.delete' as const, id: 'err-3', payload: { presetId: 'custom:x' } }
      await handler.handlePresetMessage(msg, ws)
      expect(ctx.sendError).toHaveBeenCalledWith(ws, 'CUSTOM_CODE', 'custom error', 'err-3')
    })

    // S-TR-4：importPresets 的格式错误用独立 code 'preset_import_format_error'，
    // 不混用 guard code（guard 是 builtin 保护语义，格式错误不算 guard 违规）。
    // 覆盖 preset-service.importPresets 抛的三种格式错误消息。
    it.each([
      'Invalid JSON format',
      'Import file must be a JSON object',
      'No valid presets found in import file',
    ])('importPresets 格式错误（%s）→ code=preset_import_format_error', async (errMsg) => {
      ctx.mock.importPresets.mockImplementationOnce(() => { throw new Error(errMsg) })
      const msg = { type: 'preset.import' as const, id: 'err-imp', payload: { json: 'bad' } }
      const result = await handler.handlePresetMessage(msg, ws)
      expect(result).toBe(true)
      expect(ctx.sendError).toHaveBeenCalledWith(ws, 'preset_import_format_error', errMsg, 'err-imp')
    })
  })

  // S-TR-2：参数化覆盖每个 handle 类型——发一条 msg 断言 result===true 且 reply 被调，
  // 避免 handles 清单与实际路由脱节（新增 handle 类型但 switch 漏 case 时此处会失败）。
  describe('S-TR-2：每个 handle 类型都能被认领并 reply', () => {
    const cases: Array<{ type: string; payload: Record<string, unknown>; setup?: () => void }> = [
      { type: 'preset.list', payload: {} },
      { type: 'preset.getDefault', payload: {} },
      { type: 'preset.setDefault', payload: { presetId: 'builtin:full' } },
      { type: 'preset.create', payload: { preset: customPreset } },
      { type: 'preset.update', payload: { preset: customPreset } },
      { type: 'preset.delete', payload: { presetId: 'custom:test-uuid' } },
      { type: 'preset.recordUsage', payload: { presetId: 'builtin:full' } },
      { type: 'preset.getUsage', payload: {} },
      { type: 'preset.export', payload: {} },
      { type: 'preset.import', payload: { json: '{}' } },
    ]
    it.each(cases)('$type → result===true 且 reply 被调', async ({ type, payload }) => {
      const msg = { type, id: `s-tr-2-${type}`, payload } as unknown as ClientMessage
      const result = await handler.handlePresetMessage(msg, ws)
      expect(result).toBe(true)
      expect(ctx.reply).toHaveBeenCalled()
    })
  })
})
})
});
// ======================================================================
// ← test/pi-config-store.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-config-store', () => {
// W1：applyTypeTranslation 改为透传。
// 历史背景：曾经存在 mapTypeToApi 别名翻译表（ollama → openai-completions 等），
// 但前端已直接发送 pi 终值（anthropic-messages / openai-completions），
// runtime 再翻译属于死代码，且 ollama 翻译会掩盖前端 bug。
// W1 要求 runtime 透传，不再做别名翻译。
describe('PiConfigStore.applyTypeTranslation — 透传（W1）', () => {
  const store = new PiConfigStore()

  it('pi 原生终值 anthropic-messages 原样透传', () => {
    expect(store.applyTypeTranslation('anthropic-messages')).toBe('anthropic-messages')
  })

  it('pi 原生终值 openai-completions 原样透传', () => {
    expect(store.applyTypeTranslation('openai-completions')).toBe('openai-completions')
  })

  it('未知值原样透传，不阻断', () => {
    expect(store.applyTypeTranslation('unknown-foo')).toBe('unknown-foo')
  })

  it('不再有 ollama → openai-completions 的别名翻译（原样透传）', () => {
    // 旧 mapTypeToApi 会把 ollama 翻成 openai-completions，现必须透传
    expect(store.applyTypeTranslation('ollama')).toBe('ollama')
  })

  it('不再有 anthropic → anthropic-messages 的别名翻译', () => {
    expect(store.applyTypeTranslation('anthropic')).toBe('anthropic')
  })

  it('不再有 openai → openai-completions 的别名翻译', () => {
    expect(store.applyTypeTranslation('openai')).toBe('openai')
  })
})
});
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-lifecycle-death-disposition', () => {
describe('delete 立标判据 hasDestroySink（unreasonable#3 回归防线）', () => {
  beforeEach(() => {
    trashMock.mockReset().mockResolvedValue(undefined)
    fires = []
    // 组合根同款订阅侧（本文件是唯一 fire 源消费者；afterEach 退订防跨用例串音）
    unsubscribe = subscribeSessionDeathDisposition((sessionId, disposition, detail) => {
      fires.push({ sessionId, disposition, hasDestroySink: detail.hasDestroySink })
    })
    tmpDir_m2 = mkdtempSync(join(tmpdir(), 'death-disposition-'))
    tmpFile = join(tmpDir_m2, 'session.jsonl')
    writeFileSync(tmpFile, '{}\n', 'utf-8')
  })

  afterEach(() => {
    unsubscribe()
    rmSync(tmpDir_m2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('active（在册 ⇒ 销毁回调消费点存在）→ hasDestroySink true，且 removeSessionEntry 确被调用', async () => {
    const { lifecycle, svc } = makeSessionLifecycleFixture()
    await lifecycle.registerSession('s-active', {} as unknown as IPiEngine, '/p', 'label', tmpFile)

    await lifecycle.delete('s-active')

    expect(fires).toEqual([{ sessionId: 's-active', disposition: 'delete', hasDestroySink: true }])
    // 消费点存在性与判据同向：在册分支确实走到 removeSessionEntry（销毁回调扇出宿主）
    expect(svc.removeSessionEntry).toHaveBeenCalledWith('s-active')
  })

  it('scanned（非在册 ⇒ 无销毁回调）→ hasDestroySink false，且不走 removeSessionEntry', async () => {
    const { lifecycle, svc } = makeSessionLifecycleFixture()
    ;(svc.findScannedSession as ReturnType<typeof vi.fn>).mockReturnValue(scannedEntry('s-scanned', tmpFile))

    await lifecycle.delete('s-scanned')

    expect(fires).toEqual([{ sessionId: 's-scanned', disposition: 'delete', hasDestroySink: false }])
    expect(svc.removeSessionEntry).not.toHaveBeenCalled()
  })

  it('not-found throw：fire 在 throw 之前已发且判据为 false（发声 latch 不因失败路径丢失、标不立）', async () => {
    const { lifecycle, svc } = makeSessionLifecycleFixture()
    ;(svc.findScannedSession as ReturnType<typeof vi.fn>).mockReturnValue(undefined)

    await expect(lifecycle.delete('s-missing')).rejects.toThrow('Session s-missing not found')

    // 关键断言：即便方法以 throw 收场，fire 已在入口发出（检查点①）且未立标（无滞留源）
    expect(fires).toEqual([{ sessionId: 's-missing', disposition: 'delete', hasDestroySink: false }])
    expect(svc.removeSessionEntry).not.toHaveBeenCalled()
  })

  it('btw 活线（在册线 session id + ops 注入 → closeLine 终结扇出的销毁回调存在）→ hasDestroySink true，走 closeLine 不落主会话清理侧', async () => {
    const { lifecycle, svc } = makeSessionLifecycleFixture()
    // 组合根同款注入点（setBtwCascadeOps，官方「测试注入 fake / 置 null 复位」语义）：
    // 本用例钉审查 finding 1 的回退形态——判据若改回 `session !== undefined && !isBtwLine`
    //（btw 活线在册被错判无 sink），既有 3 用例全绿测不出，唯本象限红。真实装配下
    // hasDestroySink true 的消费点 = closeLine → fireLineTerminated → onLineTerminated →
    // removeSessionEntry（组合根镜像主会话 delete 收尾序），fake ops 只钉 delete 分支形态。
    const closeLine = vi.fn().mockResolvedValue(true)
    const closeAllForMain = vi.fn().mockResolvedValue(undefined)
    // W4a：判别器 = registry 成员查询（getLine 注入；键 = 线 session id = piId）
    const getLine = vi.fn((id: string) => (id === 's-line' ? { mainSid: 's-main' } : undefined))
    setBtwCascadeOps({ closeLine, closeAllForMain, getLine })
    try {
      await lifecycle.registerSession('s-line', {} as unknown as IPiEngine, '/p', 'label', tmpFile)

      await lifecycle.delete('s-line')

      expect(fires).toEqual([{ sessionId: 's-line', disposition: 'delete', hasDestroySink: true }])
      // btw 直删分支形态：单入口 closeLine（删线文件），不落主会话 trash/sidecar 清理侧，
      // 也不经 lifecycle 直调 removeSessionEntry（那是 onLineTerminated 扇出的事）
      expect(closeLine).toHaveBeenCalledWith('s-line', { deleteSessionFile: true })
      expect(closeAllForMain).not.toHaveBeenCalled()
      expect(trashMock).not.toHaveBeenCalled()
      expect(svc.removeSessionEntry).not.toHaveBeenCalled()
    } finally {
      setBtwCascadeOps(null)
    }
  })
})
describe("'archive' 处置登记（条目 28：GUI 归档路径的收尾触发点）", () => {
  let archiveFires: DispositionFire[] = []
  let unsubscribeArchive: () => void = () => {}
  let archiveRoot: string

  beforeEach(() => {
    trashMock.mockReset().mockResolvedValue(undefined)
    archiveFires = []
    // 组合根同款订阅侧（index.ts subscribeSessionDeathDisposition 消费 'archive' →
    // speakSessionDeath('exit')；本文件只记录，收尾三步的闭环在 session-manager-handler
    // 与 archive-service 两侧测试锚定）。
    unsubscribeArchive = subscribeSessionDeathDisposition((sessionId, disposition, detail) => {
      archiveFires.push({ sessionId, disposition, hasDestroySink: detail.hasDestroySink })
    })
    archiveRoot = mkdtempSync(join(tmpdir(), 'archive-disposition-'))
  })

  afterEach(() => {
    unsubscribeArchive()
    rmSync(archiveRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('GUI 归档路径（session.archive → ArchiveService.archive）触发 disposition=archive、hasDestroySink=true，且先于杀进程（检查点①）', async () => {
    // GUI 侧栏归档按钮的唯一 runtime 半边 = handleSessionArchive 薄调
    // archiveService.archive()——收尾触发点全在归档执行体内，本用例直驱真实
    // ArchiveService（deps 面 fake，处置登记经真实登记器 fireDeathDisposition）。
    const calls: string[] = []
    const sid = 'sess-gui-arch'
    const sessionsRoot = join(archiveRoot, 'agent', 'sessions')
    const cwd = join(archiveRoot, 'proj') // 真实存在（realpath 可解析）
    const bucket = join(sessionsRoot, encodeCwd(cwd))
    mkdirSync(bucket, { recursive: true })
    const mainPath = join(bucket, `2026-10-23T00-00-00-000Z_${sid}.jsonl`)
    writeFileSync(mainPath, `${JSON.stringify({ type: 'session', id: sid, cwd, timestamp: '2026-10-23T00:00:00.000Z' })}\n`)
    const deps: ArchiveServiceDeps = {
      isGenerating: () => false,
      isHeld: () => false,
      getActiveSession: (s) => (s === sid ? { cwd, sessionFilePath: mainPath } : undefined),
      findScannedSession: () => undefined,
      disposeUserStopped: () => {},
      // 生产接线同款（index.ts：fireArchiveDisposition → fireDeathDisposition('archive')）
      fireArchiveDisposition: (s, hasDestroySink) => { calls.push(`archive-disp:${s}`); fireDeathDisposition(s, 'archive', { hasDestroySink }) },
      closeAllBtwLines: async () => [],
      detachSession: (s) => { calls.push(`detach:${s}`) },
      destroyPiSession: async (s) => { calls.push(`destroy:${s}`) },
      removeSessionEntry: () => {},
      reapBackgroundTasks: async () => {},
      clearRemovedSessionData: () => {},
      unbindCanvas: () => {},
      trash: async () => {},
      trashDirectory: async () => {},
      invalidateScanCache: () => {},
      notifySessionRemoved: () => {},
      notifySessionChanged: () => {},
      notifyArchivesMeta: () => {},
      getSessionSummary: () => undefined,
      warn: () => {},
    }
    const service = new ArchiveService(deps, { dataDir: archiveRoot, archiveRoot: join(archiveRoot, 'agent', 'archive'), agentDir: join(archiveRoot, 'agent'), sessionsRoot })

    await service.archive(sid)

    // GUI 路径触发处置收尾：组合根订阅侧收到 'archive'（hasDestroySink=true——活跃在册，
    // 随后必有 removeSessionEntry 销毁回调消费抑制标）。
    expect(archiveFires).toEqual([{ sessionId: sid, disposition: 'archive', hasDestroySink: true }])
    // 检查点①：处置登记先于任何杀进程（detach/destroy）。
    expect(calls.indexOf(`archive-disp:${sid}`)).toBeLessThan(calls.indexOf(`detach:${sid}`))
    expect(calls.indexOf(`archive-disp:${sid}`)).toBeLessThan(calls.indexOf(`destroy:${sid}`))
  })
})
});
});

// ======================================================================
// ← session-handoff-sidecar-scan.test.ts
// ======================================================================

// getSessionsDir 指向测试临时目录（每个用例独立 mkdtemp，dir 键防串）
const pathsMock = vi.hoisted(() => ({ getSessionsDir: vi.fn(() => '/tmp/placeholder') }))


/** 写一个 pi 格式 session JSONL（header + assistant message，已 flush 形态）。 */
function writeSessionFile(dir: string, id: string, cwd: string): string {
  const filePath = join(dir, `${id}.jsonl`)
  writeFileSync(filePath, [
    JSON.stringify({ type: 'session', version: 3, id, timestamp: '2026-08-01T00:00:00Z', cwd }),
    JSON.stringify({ type: 'message', id: `${id}-a1`, parentId: null, timestamp: '2026-08-01T00:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }),
  ].join('\n') + '\n')
  return filePath
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-handoff-sidecar-scan', () => {
  beforeEach(() => { __p4mode.value = 'b' })

describe('handoff sidecar × 扫描链（W11）', () => {
  let sessionDir: string

  beforeEach(() => {
    sessionDir = mkdtempSync(join(tmpdir(), 'w11-handoff-'))
    pathsMock.getSessionsDir.mockReturnValue(sessionDir)
    invalidateScanDirCache()
    _resetSessionMetaCacheForTest()
  })

  afterEach(() => {
    rmSync(sessionDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('persistHandoffSidecar 后扫描提取 handedOffTo（scanSessionMeta 消费不变 + 写后缓存失效）', () => {
    const filePath = writeSessionFile(sessionDir, 'h-1', '/proj')

    // 第一次扫描：无交接标记（缓存写入）
    expect(scanPiSessions().find(s => s.id === 'h-1')?.handedOffTo).toBeUndefined()

    persistHandoffSidecar(filePath, 'handoff-target-9')

    // sidecar 变更不变 JSONL 的 (mtime,size)——写后失效保证下次扫描读到新值
    const meta = scanPiSessions({ force: true }).find(s => s.id === 'h-1')
    expect(meta?.handedOffTo).toBe('handoff-target-9')
  })

  it('存量旧 session（JSONL 内 handoff_marker entry）经扫描链可读（fallback 兼容）', () => {
    const filePath = join(sessionDir, 'legacy-h.jsonl')
    writeFileSync(filePath, [
      JSON.stringify({ type: 'session', version: 3, id: 'legacy-h', timestamp: '2026-08-01T00:00:00Z', cwd: '/proj' }),
      JSON.stringify({ type: 'message', id: 'legacy-h-a1', parentId: null, timestamp: '2026-08-01T00:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }),
      // W11 前的直写形态：JSONL 尾部 handoff_marker entry
      JSON.stringify({ type: 'handoff_marker', handedOffTo: 'legacy-target', timestamp: '2026-08-10T00:00:00Z' }),
    ].join('\n') + '\n')

    const meta = scanPiSessions().find(s => s.id === 'legacy-h')
    expect(meta?.handedOffTo).toBe('legacy-target')
  })

  it('扫描侧 label 一致派生：死路径 cwd 的未命名 session，label 派生 = basename(死路径)（W11 步骤 5 接受的行为差异）', () => {
    // patchSessionCwd 迁 tmp 后源文件 header 永久保持死路径 cwd；scanner label fallback
    // （scannedToSummary 的 s.name ?? basename(s.cwd)）按真实历史值派生。断言扫描结果
    // 的 cwd/name 满足该派生（name=null → label=basename(cwd)，非空非 undefined）。
    const deadCwd = '/gone/dead-worktree-foo'
    writeSessionFile(sessionDir, 'dead-cwd', deadCwd)

    const meta = scanPiSessions().find(s => s.id === 'dead-cwd')
    expect(meta).toBeDefined()
    expect(meta?.name).toBeNull()
    expect(meta?.cwd).toBe(deadCwd)
    // 一致派生（与 session-scanner.ts:73 label: s.name ?? basename(s.cwd) 同式）
    const label = meta?.name ?? basename(meta?.cwd ?? '')
    expect(label).toBe(basename(deadCwd))
    expect(label).toBeTruthy()
    expect(label).not.toBe(basename(homedir()))
  })
})
});

// ======================================================================
// ← test/test-extra3.test.ts
// ======================================================================
































// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← test/extension-service-system-prompt.test.ts
// ======================================================================







const mockedInstallPackage = vi.mocked(installPackage)

const mockedUninstallPackage = vi.mocked(uninstallPackage)

const mockedExecFileSync = vi.mocked(execFileSync)


let tmpRoot: string

let projectRoot: string

let settingsDir: string

let service: ExtensionService

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('extension-service-system-prompt', () => {
  beforeEach(() => { __p4mode.value = 'c' })

beforeEach(() => {
  vi.clearAllMocks()
  tmpRoot = mkdtempSync(join(tmpdir(), 'ext-system-prompt-'))
  projectRoot = join(tmpRoot, 'apps', 'electron')
  settingsDir = join(tmpRoot, 'settings')
  mkdirSync(projectRoot, { recursive: true })
  mkdirSync(settingsDir, { recursive: true })

  writeFileSync(join(settingsDir, 'settings.json'), JSON.stringify({ packages: [] }), 'utf-8')
  setSettingsPath(join(settingsDir, 'settings.json'))
  setModelsPath(join(settingsDir, 'models.json'))
  refreshModels()

  service = new ExtensionService({
    settingsDir,
    projectRoot,
    packaged: false,
    installer: new NpmGitInstaller(),
    resolver: new ExtensionResolver({
      settingsDir,
      thirdPartyDir: join(settingsDir, 'extensions'),
      // Phase 1 路径迁移：npmDir 已从 settingsDir 子树迁出，注入回 settingsDir/npm 避免触碰真实 dataDir。
      npmDir: join(settingsDir, 'npm'),
    }),
    extensionSettings: new PiExtensionSettings(settingsDir),
    // Phase 1 路径迁移：extensions/npm/tmp 已从 settingsDir 子树迁出到 dataDir 根层，
    // 注入回 settingsDir 子目录让测试目录自洽（不依赖/污染真实 ~/.taiji）。
    extensionsDir: join(settingsDir, 'extensions'),
    npmDir: join(settingsDir, 'npm'),
    tmpDir: join(settingsDir, 'tmp'),
  })
})
afterEach(() => {
  try {
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  } catch {
    // ignore cleanup errors
  }
})
describe('ExtensionService 扩展加载', () => {
  it('getExtensionPaths 返回空数组（旧文件型扩展已移除）', async () => {
    const paths = await service.getExtensionPaths()
    // 新的扩展通过 mandatory-extensions.json 机制加载，不在 getExtensionPaths 中
    expect(paths).toEqual([])
  })
})
});

// ======================================================================
// ← test/preset-service-composition.test.ts
// ======================================================================

// ── fakes ────────────────────────────────────────────────────────

/** 最小 fake IProcessManager（只实现 SessionService 构造 + getLaunchPresetOptions 路径用到的）。 */
function makeFakePm(): IProcessManager {
  return {
    onSessionExit: () => {},
    getClient: () => undefined,
    hasClient: () => false,
    // 其余方法桩（SessionService 构造不调用，但类型需满足）
  } as unknown as IProcessManager
}


function makeFakeBroker(): IMessageBroker {
  return {
    send: () => {},
    broadcast: () => {},
    sendError: () => {},
  } as unknown as IMessageBroker
}


function makeFakeAdapterFactory() {
  return (_sessionId: string, _send: (msg: ServerMessage) => void, _cwd?: string): IEventAdapter =>
    ({ attach: () => {}, detach: () => {} } as unknown as IEventAdapter)
}


function makeFakeConfigStore(configDir: string): IConfigStore {
  return { getConfigDir: () => configDir } as unknown as IConfigStore
}


function makeFakeSessionStore(): ISessionStore {
  return {
    scanSessions: () => [],
    extractSessionOutcome: () => null,
    persistSessionEnd: () => {},
  } as unknown as ISessionStore
}


function makeFakeGitInfoReader(): IGitInfoReader {
  return { readGitInfo: () => undefined } as unknown as IGitInfoReader
}


function makeFakeWorkspaceService() {
  return {} as unknown as ConstructorParameters<typeof SessionService>[8]
}


/** wave2 同款 fake extensionService（可控 discovered/disabled）。
 * getDiscoveredAndDisabled 返回全部 userExts（enabled 和 disabled 都含，disabled 进 disabledSet），
 * resolveExtensionPaths 据此本地跑 resolveExtensions + applyPresetMode（builtin npm 化后无
 * 独立路径注入，infrastructure 包随 discovered 进入并由 applyPresetMode 保活）。 */
function makeFakeExtensionService(userExts: ExtensionInfo[]): IExtensionService {
  return {
    scanExtensions: async () => userExts,
    getExtensionPaths: async () => userExts.filter(e => e.enabled).map(e => e.path),
    getDiscoveredAndDisabled: async () => ({
      discovered: userExts.map(e => ({ path: e.path, source: 'user' as const })),
      disabledSet: new Set(userExts.filter(e => !e.enabled).map(e => `npm:${e.name}`)),
    }),
  } as unknown as IExtensionService
}


function makeExt(name: string, enabled: boolean): ExtensionInfo {
  return {
    name,
    displayName: name,
    dirName: name,
    version: '0.0.0-test',
    description: '',
    path: `/fake/ext/${name}`,
    enabled,
    source: 'user-installed',
  }
}


// ── setup ────────────────────────────────────────────────────────

let tmpDir: string

let sessionService: SessionService

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('preset-service-composition', () => {
  beforeEach(() => { __p4mode.value = 'c' })

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'preset-composition-test-'))
  sessionService = new SessionService(
    makeFakePm(),
    makeFakeBroker(),
    makeFakeAdapterFactory(),
    tmpDir, // projectRoot
    makeFakeExtensionService([]),
    makeFakeConfigStore(tmpDir),
    makeFakeSessionStore(),
    makeFakeGitInfoReader(),
    makeFakeWorkspaceService(),
  )
})
afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
// ── tests ────────────────────────────────────────────────────────

describe('SessionService · wave 3 PresetService 注入', () => {

  it('w3-tc2: setPresetService 注入前 getLaunchPresetOptions 返 undefined；注入后委托', async () => {
    // 未注入：返 undefined
    const beforeInjection = await sessionService.getLaunchPresetOptions(BUILTIN_PRESET_IDS.FULL, '/cwd')
    expect(beforeInjection).toBeUndefined()

    // 注入真实 PresetService（带 fake configStore + extensionService）
    const presetService = new PresetService(
      makeFakeConfigStore(tmpDir) as unknown as ConstructorParameters<typeof PresetService>[0],
      makeFakeExtensionService([makeExt('user-ext', true)]) as unknown as ConstructorParameters<typeof PresetService>[1],
    )
    sessionService.setPresetService(presetService)

    // 注入后：builtin:full 能 resolve（委托 presetService.resolve）
    const afterInjection = await sessionService.getLaunchPresetOptions(BUILTIN_PRESET_IDS.FULL, '/cwd')
    expect(afterInjection).toBeDefined()
    expect(afterInjection!.extensionPaths).toEqual([
      '/fake/ext/user-ext',
    ])
    expect(afterInjection!.toolArgs).toEqual({}) // builtin:full toolMode=all
  })

  it('w3-tc3: 未知 presetId fallback 到 builtin:full——返回完整 PresetResolution + 回落事实', async () => {
    // wave 改动：getLaunchPresetOptions 找不到 preset 时 fallback 到 builtin:full（设计 §4.3），
    // 避免 restoreSession 拿到失效 presetId 时退到无 tool/thinking args 的旧行为。
    // builtin:full 永在（DEFAULT_PRESETS 保证），故 fallback 必命中。
    const extensionService = makeFakeExtensionService([makeExt('ext-a', true)])
    const presetService = new PresetService(
      makeFakeConfigStore(tmpDir) as unknown as ConstructorParameters<typeof PresetService>[0],
      extensionService as unknown as ConstructorParameters<typeof PresetService>[1],
    )
    sessionService.setPresetService(presetService)

    const result = await sessionService.getLaunchPresetOptions('nonexistent-id', '/cwd')
    expect(result).toBeDefined()

    // 对照：builtin:full 直接 resolve 的完整产物（不写死值，以真实实现为准）。
    const fullPreset = presetService.getPreset(BUILTIN_PRESET_IDS.FULL)!
    const direct = await presetService.resolve(fullPreset, '/cwd')

    // 回归锁（曾因漏 await 让回落分支 `{ ...resolution }` 展开 Promise → 空壳）：
    // toolArgs / flags / extensionPaths / skillPaths / prompt 必须逐项等于直接 resolve 的产物。
    expect(result!.toolArgs).toEqual(direct.toolArgs) // builtin:full toolMode=all → {}
    expect(result!.toolArgs).toEqual({})
    expect(result!.flags).toEqual(direct.flags)
    expect(result!.flags).toEqual({ noSkills: false, noContextFiles: false })
    expect(Array.isArray(result!.extensionPaths)).toBe(true)
    expect(result!.extensionPaths).toEqual(direct.extensionPaths)
    expect(result!.skillPaths).toEqual(direct.skillPaths)
    expect(result!.prompt).toEqual(direct.prompt)
    // 回落事实不被修丢（restore 路径据此披露「模式已删除，本次以全工具模式启动」）。
    expect(result!.fellBackFromPresetId).toBe('nonexistent-id')
  })

  it('w3-tc4: builtin:full 经 getLaunchPresetOptions 返回完整 PresetResolution 形状', async () => {
    const presetService = new PresetService(
      makeFakeConfigStore(tmpDir) as unknown as ConstructorParameters<typeof PresetService>[0],
      makeFakeExtensionService([makeExt('ext-a', true), makeExt('ext-b', false)]) as unknown as ConstructorParameters<typeof PresetService>[1],
    )
    sessionService.setPresetService(presetService)

    const result = await sessionService.getLaunchPresetOptions(BUILTIN_PRESET_IDS.FULL, '/cwd')
    expect(result).toBeDefined()
    // builtin:full = extensionMode:all + toolMode:all
    expect(result!.extensionPaths).toEqual([
      '/fake/ext/ext-a', // ext-b disabled 被排除
    ])
    expect(result!.toolArgs).toEqual({})
    expect(result!.flags).toEqual({ noSkills: false, noContextFiles: false })
    // B1 修复：builtin:full 的 noSkills 是 undefined（falsy），resolveSkillPaths 返 undefined
    // 让 session-lifecycle 的 `resolution?.skillPaths ?? getSkillPaths(cwd)` 触发 ?? fallback
    // 到现有 getSkillPaths 结果（设计 §2.2）。若返 [] 则 fallback 永不触发、所有 skill 失效。
    expect(result!.skillPaths).toBeUndefined()
    expect(result!.modelOverride).toBeUndefined()
    expect(result!.thinkingLevel).toBeUndefined()
  })

  it('w3-tc1: PresetService 在组合根可构造（不抛错）', () => {
    // 间接验证 index.ts 的 new PresetService(configStore, extensionService) 不抛错
    const configStore = makeFakeConfigStore(tmpDir)
    const extensionService = makeFakeExtensionService([makeExt('x', true)])
    expect(() => {
      const ps = new PresetService(
        configStore as unknown as ConstructorParameters<typeof PresetService>[0],
        extensionService as unknown as ConstructorParameters<typeof PresetService>[1],
      )
      // 构造后立即可用（无 deferred initialization）
      expect(ps.getAllPresets()).toHaveLength(4) // DEFAULT_PRESETS
    }).not.toThrow()
  })
})
});

// ======================================================================
// ← test/preset-store-corruption.test.ts
// ======================================================================

let tmpDir_m2_m2_m2_m2_z2: string


function makeService(): PresetService {
  // 最小 fake：app-config 路径经 getConfigDir 注入（PresetService 只用这一个 port 方法）
  return new PresetService(
    { getConfigDir: () => tmpDir_m2_m2_m2_m2_z2 } as unknown as ConstructorParameters<typeof PresetService>[0],
    {} as unknown as ConstructorParameters<typeof PresetService>[1],
  )
}


/** 找到 pi-presets.json 的 .corrupt-<ts> 隔离副本路径（无则 undefined）。 */
function findCorruptCopy(): string | undefined {
  return readdirSync(tmpDir_m2_m2_m2_m2_z2).find(name => name.startsWith('pi-presets.json.corrupt-'))
}


/** 合法自定义 preset fixture（id 不与 DEFAULT 冲突 → 走 custom 写路径）。 */
function makeCustomPreset(): PiLaunchPreset {
  return {
    id: 'corruption-test-custom',
    name: 'Corruption Test',
    builtin: false,
    order: 99,
    toolMode: 'all',
    extensionMode: 'all',
  }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('preset-store-corruption', () => {
  beforeEach(() => { __p4mode.value = 'c' })

beforeEach(() => {
  tmpDir_m2_m2_m2_m2_z2 = mkdtempSync(join(tmpdir(), 'preset-corruption-'))
})
afterEach(() => {
  rmSync(tmpDir_m2_m2_m2_m2_z2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('RT-7#2 PresetService：损坏读隔离 + 拒绝空骨架覆写', () => {
  it('JSON 畸形：读取回 DEFAULT 兜底 + 隔离副本保现场；savePreset 抛带 code 错误', () => {
    const broken = '{ "presets": [ {"id": "custom-a", '
    writeFileSync(join(tmpDir_m2_m2_m2_m2_z2, 'pi-presets.json'), broken, 'utf-8')
    const service = makeService()

    // 触发读取：降级态下读侧仍可用（DEFAULT_PRESETS 兜底，只读降级不炸应用）
    expect(service.getAllPresets()).toEqual(DEFAULT_PRESETS)

    // ① 原损坏内容未被空骨架覆盖：被隔离为 .corrupt-* 副本、原信息可找回
    const copyName = findCorruptCopy()
    expect(copyName).toBeDefined()
    expect(readFileSync(join(tmpDir_m2_m2_m2_m2_z2, copyName!), 'utf-8')).toBe(broken)
    expect(existsSync(join(tmpDir_m2_m2_m2_m2_z2, 'pi-presets.json'))).toBe(false)

    // ② savePreset 抛错而非成功：code 供 error envelope、message 指明副本路径
    expect(() => service.savePreset(makeCustomPreset())).toThrowError(PresetStoreCorruptedError)
    let caught: unknown
    try {
      service.savePreset(makeCustomPreset())
    } catch (e) {
      caught = e
    }
    expect((caught as PresetStoreCorruptedError).code).toBe('preset_store_corrupted')
    expect((caught as PresetStoreCorruptedError).message).toContain(copyName!)
    // 拒绝写盘：原位文件未被空骨架重建
    expect(existsSync(join(tmpDir_m2_m2_m2_m2_z2, 'pi-presets.json'))).toBe(false)
  })

  it('顶层非对象（字符串）：同样隔离 + 各写方法全部拒绝', () => {
    writeFileSync(join(tmpDir_m2_m2_m2_m2_z2, 'pi-presets.json'), '"scalar-top-level"', 'utf-8')
    const service = makeService()
    service.getAllPresets() // 触发读取 → 隔离 + 置降级态

    expect(() => service.deletePreset('custom-a')).toThrowError(PresetStoreCorruptedError)
    expect(() => service.setDefaultPresetId('builtin:full')).toThrowError(PresetStoreCorruptedError)
    expect(() => service.recordUsage('builtin:full')).toThrowError(PresetStoreCorruptedError)
    expect(() => service.importPresets(JSON.stringify({ presets: [makeCustomPreset()] })))
      .toThrowError(PresetStoreCorruptedError)
    expect(existsSync(join(tmpDir_m2_m2_m2_m2_z2, 'pi-presets.json'))).toBe(false)
  })

  it('降级态在文件恢复健康后自愈：写方法恢复可用', () => {
    writeFileSync(join(tmpDir_m2_m2_m2_m2_z2, 'pi-presets.json'), 'not-json', 'utf-8')
    const service = makeService()
    service.getAllPresets()
    expect(() => service.savePreset(makeCustomPreset())).toThrowError(PresetStoreCorruptedError)

    // 用户从 .corrupt 副本找回原预设写回原位 → 下一次读取清降级态 → 写恢复
    writeFileSync(
      join(tmpDir_m2_m2_m2_m2_z2, 'pi-presets.json'),
      JSON.stringify({ presets: [makeCustomPreset()], version: 1 }),
      'utf-8',
    )
    expect(service.getAllPresets().map(p => p.id)).toContain('corruption-test-custom')
    expect(() => service.savePreset(makeCustomPreset())).not.toThrow()
    const onDisk = JSON.parse(readFileSync(join(tmpDir_m2_m2_m2_m2_z2, 'pi-presets.json'), 'utf-8'))
    expect(onDisk.presets).toHaveLength(1)
  })

  it('无文件全新环境不受降级语义影响：savePreset 正常写入', () => {
    const service = makeService()
    service.savePreset(makeCustomPreset())
    const onDisk = JSON.parse(readFileSync(join(tmpDir_m2_m2_m2_m2_z2, 'pi-presets.json'), 'utf-8'))
    expect(onDisk.presets[0].id).toBe('corruption-test-custom')
  })

  it('builtin 保护仍先于降级态检查（既有语义不因本修复漂移）', () => {
    writeFileSync(join(tmpDir_m2_m2_m2_m2_z2, 'pi-presets.json'), 'not-json', 'utf-8')
    const service = makeService()
    service.getAllPresets()
    expect(() => service.deletePreset(DEFAULT_PRESETS[0]!.id)).toThrowError(PresetGuardError)
  })
})
describe('RT-7#2 RPC 错误透传：损坏态 preset.create 回包为 error 信封带 code', () => {
  it('preset.create → sendError(code=preset_store_corrupted)，不 reply 成功', async () => {
    writeFileSync(join(tmpDir_m2_m2_m2_m2_z2, 'pi-presets.json'), '{ broken', 'utf-8')
    const service = makeService()

    const replies: unknown[] = []
    const sendErrorCalls: Array<{ code: string; message: string; id?: string }> = []
    const ctx = {
      reply: vi.fn((_ws: unknown, _id: string | undefined, _type: string, payload: unknown) => {
        replies.push(payload)
      }),
      sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string) => {
        sendErrorCalls.push({ code, message, id })
      }),
      presetService: service,
    }
    const handler = new PresetMessageHandler(ctx as unknown as PresetHandlerContext)
    const request = {
      type: 'preset.create',
      id: 'm1',
      payload: { preset: makeCustomPreset() },
    } as unknown as ClientMessage

    const handled = await handler.handlePresetMessage(request, {} as never)

    expect(handled).toBe(true)
    expect(sendErrorCalls).toHaveLength(1)
    expect(sendErrorCalls[0]!.code).toBe('preset_store_corrupted')
    expect(sendErrorCalls[0]!.message).toContain('pi-presets.json.corrupt-')
    expect(replies).toHaveLength(0)
  })
})
});

// ======================================================================
// ← test/pi-provider-store.test.ts
// ======================================================================

// 快照 catalog 数据构建时刻（D5 三态测试的 staleness 判定基准）
const GENERATED_AT = (builtinData as { catalogGeneratedAt?: number }).catalogGeneratedAt ?? 0


const mkdtempP = promisify(mkdtemp)

const rmP = promisify(rm)


let tmpDir_m2_m2_m2_m2_z3: string


const anthropic: PiProviderConfig = {
  apiKey: 'sk-test',
  models: [
    { id: 'claude-sonnet', name: 'Sonnet' },
    { id: 'claude-opus', name: 'Opus' },
  ],
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-provider-store', () => {
  beforeEach(() => { __p4mode.value = 'c' })

beforeEach(async () => {
  tmpDir_m2_m2_m2_m2_z3 = await mkdtempP(join(tmpdir(), 'pi-provider-store-test-'))
  mkdirSync(join(tmpDir_m2_m2_m2_m2_z3, 'agent'), { recursive: true })
  // overlay 读侧（provider-catalog-refresh）与 auth.json 读经 getDataDir()/getPiAgentDir()
  // 实时解析 env，必须隔离到 tmpDir_m2_m2_m2_m2_z3——否则 findValidDefaultModel 三态判定会读到真实
  // ~/.taiji 的 overlay 缓存，态归属随开发机环境漂移（非确定性测试）。
  process.env.TAIJI_AGENT_DATA_DIR = tmpDir_m2_m2_m2_m2_z3
  setModelsPath(join(tmpDir_m2_m2_m2_m2_z3, 'agent', 'models.json'))
  setSettingsPath(join(tmpDir_m2_m2_m2_m2_z3, 'agent', 'settings.json'))
  // [HISTORICAL] discovery.json 也必须隔离，否则 setSkillPaths 写真实路径污染用户数据。
  // 2026-07-26 事故：本用例 skillPaths round-trip 调 setSkillPaths([tmpDir_m2_m2_m2_m2_z3/skills-a, ...])，
  // 但 beforeEach 漏了 setDiscoveryPath，导致 discovery-store 模块级变量绑定的真实路径
  // (~/.taiji/agent/discovery.json) 被写成 tmp 路径；afterEach rm(tmpDir_m2_m2_m2_m2_z3) 后路径失效，
  // 用户重启 app 发现 skill 扫描路径「凭空消失」。
  setDiscoveryPath(join(tmpDir_m2_m2_m2_m2_z3, 'agent', 'discovery.json'))
  refreshModels()
})
afterEach(async () => {
  delete process.env.TAIJI_AGENT_DATA_DIR
  await rmP(tmpDir_m2_m2_m2_m2_z3, { recursive: true, force: true })
})
describe('pi-provider-store — models.json', () => {
  describe('readModels / writeModels', () => {
    it('returns empty providers when models.json does not exist', () => {
      expect(readModels()).toEqual({ providers: {} })
    })

    it('writes and reads back providers', () => {
      writeModels({ providers: { anthropic } })
      const read = readModels()
      expect(Object.keys(read.providers)).toEqual(['anthropic'])
      expect(read.providers.anthropic?.models?.length).toBe(2)
    })

    it('returns fallback on corrupt JSON', () => {
      const path = join(tmpDir_m2_m2_m2_m2_z3, 'agent', 'models.json')
      writeFileSync(path, '{ broken', 'utf-8')
      refreshModels()
      expect(readModels()).toEqual({ providers: {} })
    })

    it('returns fallback on schema mismatch (providers not object)', () => {
      const path = join(tmpDir_m2_m2_m2_m2_z3, 'agent', 'models.json')
      writeFileSync(path, JSON.stringify({ providers: 'not-an-object' }), 'utf-8')
      refreshModels()
      expect(readModels()).toEqual({ providers: {} })
    })

    it('serves external file change on next read (revision fingerprint)', () => {
      writeModels({ providers: { anthropic } })
      // 外部改盘：指纹失配 → 下一次 read 重读，外部改动立即可见
      writeFileSync(
        join(tmpDir_m2_m2_m2_m2_z3, 'agent', 'models.json'),
        JSON.stringify({ providers: { openai: { models: [{ id: 'gpt' }] } } }),
        'utf-8',
      )
      expect(getProviderNames()).toEqual(['openai'])
    })

    it('re-reads disk after refreshModels', () => {
      writeModels({ providers: { anthropic } })
      writeFileSync(
        join(tmpDir_m2_m2_m2_m2_z3, 'agent', 'models.json'),
        JSON.stringify({ providers: { openai: { models: [{ id: 'gpt' }] } } }),
        'utf-8',
      )
      refreshModels()
      expect(getProviderNames()).toEqual(['openai'])
    })
  })

  describe('queries', () => {
    beforeEach(() => {
      writeModels({ providers: { anthropic } })
      refreshModels()
    })

    it('getProviderNames lists provider ids', () => {
      expect(getProviderNames()).toEqual(['anthropic'])
    })

    it('getProviderConfig returns deep copy (not reference)', () => {
      const cfg = getProviderConfig('anthropic')
      expect(cfg?.apiKey).toBe('sk-test')
      // 确认是深拷贝：改返回值不影响内部
      cfg!.apiKey = 'mutated'
      expect(getProviderConfig('anthropic')?.apiKey).toBe('sk-test')
    })

    it('getProviderConfig returns undefined for missing provider', () => {
      expect(getProviderConfig('nonexistent')).toBeUndefined()
    })

    it('getAllModels flattens provider models', () => {
      const all = getAllModels()
      expect(all).toHaveLength(2)
      expect(all.map(m => m.id).sort()).toEqual(['claude-opus', 'claude-sonnet'])
      expect(all[0]?.providerId).toBe('anthropic')
    })
  })

  describe('upsertProvider', () => {
    beforeEach(() => {
      writeModels({ providers: { anthropic } })
      refreshModels()
    })

    it('adds a new provider', () => {
      upsertProvider('openai', { models: [{ id: 'gpt-4' }] })
      refreshModels()
      expect(getProviderNames().sort()).toEqual(['anthropic', 'openai'].sort())
    })

    it('replaces an existing provider', () => {
      writeModels({ providers: { anthropic } })
      refreshModels()
      upsertProvider('anthropic', { models: [{ id: 'claude-new' }] })
      refreshModels()
      expect(getProviderConfig('anthropic')?.models?.map(m => m.id)).toEqual(['claude-new'])
    })

    it('非 catalog provider 显式 models:[] 清空模型 → default 删除且无回退（无其他有 models 的 provider）', () => {
      // 用非 catalog id：catalog provider 的 models:[] 只代表清 override，builtin 模型仍有效
      //（见下方 catalog union 用例），「清空 = provider 无模型」语义只对非 catalog provider 成立
      writeModels({ providers: { 'my-custom-llm': { apiKey: 'sk-x', models: [{ id: 'm1' }] } } })
      refreshModels()
      setDefaultModel('my-custom-llm' as ProviderId, 'm1')
      upsertProvider('my-custom-llm', { apiKey: 'sk-x', models: [] })
      // defaultModel 失效应被修复
      const def = getDefaultModel()
      expect(def).toBeNull() // 无其他有 model 的 provider
    })

    it('partial upsert（无 models 键）保留 defaultProvider/defaultModel（spec §8 OAuth 检查）', () => {
      // builtin override-only provider：models.json 条目本无 models 数组（models undefined），
      // 模拟 clearApiKey 剥离 apiKey / quota 覆写 / QuickSetup 保存不携带 models 的真实场景。
      writeModels({
        providers: {
          anthropic: { apiKey: 'sk-test' }, // 无 models 键
          openai: { models: [{ id: 'gpt-4' }] }, // 有 models 的 provider（fallback 候选）
        },
      })
      refreshModels()
      setDefaultModel('anthropic' as ProviderId, 'claude-sonnet')

      const outcome = upsertProvider('anthropic', { name: 'Anthropic', apiKey: 'sk-test-2' })

      // 检查契约：models 未参与本次更新 → 不触碰 settings 的 default，无 newDefault 回退
      expect(outcome).toEqual({})
      const settings = readSettings_p()
      expect(settings.defaultProvider).toBe('anthropic')
      expect(settings.defaultModel).toBe('claude-sonnet')
    })

    it('非 catalog provider 显式 models: [] 删除默认并回退到第一个有 models 的 provider', () => {
      writeModels({
        providers: {
          'my-custom-llm': { apiKey: 'sk-x', models: [{ id: 'm1' }] },
          openai: { models: [{ id: 'gpt-4' }] },
        },
      })
      refreshModels()
      setDefaultModel('my-custom-llm' as ProviderId, 'm1')

      const outcome = upsertProvider('my-custom-llm', { name: 'Custom', apiKey: 'sk-x-2', models: [] })

      // 显式空数组 ≠ undefined：仍走默认校验 → 删除失效默认 → 回退第一个有 models 的 provider
      expect(outcome).toEqual({ newDefault: { provider: 'openai', modelId: 'gpt-4' } })
      const settings = readSettings_p()
      expect(settings.defaultProvider).toBe('openai')
      expect(settings.defaultModel).toBe('gpt-4')
    })

    it('catalog provider 保存 override-only 条目（B-2）：builtin 默认模型仍是有效 default，不被改写/删除', () => {
      // round 1 review must-fix #1：B-2 前端保存 catalog provider 只回传 override 条目
      //（无 override 时为 []），builtin 模型不在回传列表——default 校验须以
      // 「override ∪ builtin catalog」判定有效性，否则 builtin 默认模型被静默重置。
      // anthropic 是 catalog provider（builtin-providers.json，含 claude-sonnet-4-6）。
      writeModels({
        providers: {
          anthropic: { apiKey: 'sk-test' }, // catalog provider 条目：无 override models
          openai: { models: [{ id: 'gpt-4' }] },
        },
      })
      refreshModels()
      // 默认模型取 builtin 列表内的模型（models.json 条目中不存在）
      setDefaultModel('anthropic' as ProviderId, 'claude-sonnet-4-6')

      // 场景 ②：保存含 override 条目（用户新加自定义模型）→ defaultModel 不被改为 override 首项
      const outcomeA = upsertProvider('anthropic', { apiKey: 'sk-test', models: [{ id: 'my-override-model' }] })
      expect(outcomeA).toEqual({ newDefault: { provider: 'anthropic', modelId: 'claude-sonnet-4-6' } })
      let settings = readSettings_p()
      expect(settings.defaultProvider).toBe('anthropic')
      expect(settings.defaultModel).toBe('claude-sonnet-4-6')

      // 场景 ①：保存无 override（models: []）→ 不删除 default（builtin 模型仍有效）
      const outcomeB = upsertProvider('anthropic', { apiKey: 'sk-test', models: [] })
      expect(outcomeB).toEqual({ newDefault: { provider: 'anthropic', modelId: 'claude-sonnet-4-6' } })
      settings = readSettings_p()
      expect(settings.defaultProvider).toBe('anthropic')
      expect(settings.defaultModel).toBe('claude-sonnet-4-6')
    })

    it('catalog provider 默认模型真失效（不在 override ∪ builtin 并集）→ 仍回退到有效列表首项', () => {
      writeModels({
        providers: { anthropic: { apiKey: 'sk-test', models: [{ id: 'my-override-model' }] } },
      })
      refreshModels()
      // defaultModel 既不在 override 也不在 builtin anthropic 模型列表 → 应回退
      setDefaultModel('anthropic' as ProviderId, 'claude-sonnet')

      const outcome = upsertProvider('anthropic', { apiKey: 'sk-test', models: [{ id: 'my-override-model' }] })

      expect(outcome).toEqual({ newDefault: { provider: 'anthropic', modelId: 'my-override-model' } })
      const settings = readSettings_p()
      expect(settings.defaultModel).toBe('my-override-model')
    })
  })

  describe('removeProvider', () => {
    it('removes provider and returns removed:true', () => {
      writeModels({ providers: { anthropic, openai: { models: [{ id: 'gpt' }] } } })
      refreshModels()
      const result = removeProvider('openai')
      expect(result.removed).toBe(true)
      refreshModels()
      expect(getProviderNames()).toEqual(['anthropic'])
    })

    it('returns removed:false for missing provider', () => {
      const result = removeProvider('nonexistent')
      expect(result.removed).toBe(false)
    })

    it('migrates defaultModel to another provider when current is removed', () => {
      writeModels({
        providers: {
          anthropic,
          openai: { models: [{ id: 'gpt-4' }] },
        },
      })
      refreshModels()
      setDefaultModel('anthropic' as ProviderId, 'claude-sonnet')
      const result = removeProvider('anthropic')
      expect(result.removed).toBe(true)
      expect(result.newDefault?.provider).toBe('openai')
    })
  })

  describe('findValidDefaultModel', () => {
    it('returns null when no providers have models', () => {
      expect(findValidDefaultModel().result).toBeNull()
    })

    it('returns first available provider/model when no default set', () => {
      writeModels({ providers: { anthropic } })
      refreshModels()
      const { result, wasFixed } = findValidDefaultModel()
      expect(result).toEqual({ provider: 'anthropic', modelId: 'claude-sonnet' })
      expect(wasFixed).toBe(true)
    })
  })

  describe('settings interactions', () => {
    beforeEach(() => {
      writeModels({ providers: { anthropic } })
      refreshModels()
    })

    it('setDefaultModel / getDefaultModel round-trip', () => {
      setDefaultModel('anthropic' as ProviderId, 'claude-opus')
      expect(getDefaultModel()).toEqual({ provider: 'anthropic', modelId: 'claude-opus' })
    })

    it('D5 态 3 演进：default 无效且 overlay 从未见过 → pass-through 不改写（原「auto-fix 回退首个 model」被 D5 取代）', () => {
      setDefaultModel('anthropic' as ProviderId, 'nonexistent-model')
      // 本用例不构造任何 overlay 条目（TAIJI_AGENT_DATA_DIR 已隔离到空 tmpDir_m2_m2_m2_m2_z3）→ anthropic
      // 处于 never-seen 态。D5 裁定：pass-through 不判定有效性、不 auto-fix、不改写
      // settings，`--model` 直传 pi 由执行侧解析。旧行为（回退 provider 第一个 model 并
      // 落盘改写）正是设计文档「失败模式 A」同族：静默改写用户显式配置。
      const settingsPath = join(tmpDir_m2_m2_m2_m2_z3, 'agent', 'settings.json')
      const before = readFileSync(settingsPath, 'utf-8')

      const result = getDefaultModel()

      expect(result).toEqual({ provider: 'anthropic', modelId: 'nonexistent-model' })
      expect(readFileSync(settingsPath, 'utf-8')).toBe(before) // settings 逐字节不变（禁改写）
    })

    it('D5 态 1 对照：overlay 新鲜 → 无效 default 仍 auto-fix 回退 override 首项（原测试意图的三态存续形态）', () => {
      // anthropic 的 fresh overlay 条目（lastModified 晚于快照 catalogGeneratedAt）→
      // 合并视图裁定生效：nonexistent-model 不在合并视图 → 真无效 → 允许 auto-fix，
      // 回退 override 首项（即原断言值 claude-sonnet）
      writeFileSync(
        join(tmpDir_m2_m2_m2_m2_z3, 'provider-catalog-overlay.json'),
        JSON.stringify({
          version: 1,
          entries: {
            anthropic: {
              models: [{ id: 'claude-from-overlay' }],
              checkedAt: 1,
              lastModified: GENERATED_AT + 1000,
            },
          },
        }),
      )
      setDefaultModel('anthropic' as ProviderId, 'nonexistent-model')

      const result = getDefaultModel()

      expect(result).toEqual({ provider: 'anthropic', modelId: 'claude-sonnet' })
      expect(readSettings_p().defaultModel).toBe('claude-sonnet') // auto-fix 落盘
    })

    it('enabledModels round-trip', () => {
      setEnabledModels(['anthropic/*', 'openai/gpt-4'])
      expect(getEnabledModels()).toEqual(['anthropic/*', 'openai/gpt-4'])
    })

    it('defaultThinkingLevel defaults to high', () => {
      expect(getDefaultThinkingLevel()).toBe('high')
    })

    it('defaultThinkingLevel round-trip', () => {
      setDefaultThinkingLevel('low')
      expect(getDefaultThinkingLevel()).toBe('low')
    })

    it('skillPaths round-trip', () => {
      // 用真实存在的目录验证 round-trip（脏数据 /path/a 等不存在的路径会被 setSkillDirs 过滤，
      // 这是 ADR §5 的新行为——非 preset 绝对路径不存在则剔除）
      const realDir1 = join(tmpDir_m2_m2_m2_m2_z3, 'skills-a')
      const realDir2 = join(tmpDir_m2_m2_m2_m2_z3, 'skills-b')
      mkdirSync(realDir1, { recursive: true })
      mkdirSync(realDir2, { recursive: true })
      setSkillPaths([
        { path: realDir1, enabled: true, scope: 'global' },
        { path: realDir2, enabled: true, scope: 'global' },
      ])
      expect(getSkillPaths()).toEqual([realDir1, realDir2])
    })
  })

  describe('atomic write integrity', () => {
    it('write produces valid JSON file on disk', () => {
      writeModels({ providers: { anthropic } })
      const raw = readFileSync(join(tmpDir_m2_m2_m2_m2_z3, 'agent', 'models.json'), 'utf-8')
      const parsed = JSON.parse(raw) as PiModelsConfig
      expect(parsed.providers.anthropic).toBeDefined()
    })

    it('write creates parent dirs if missing', () => {
      // 指向更深的不存在路径
      const deepPath = join(tmpDir_m2_m2_m2_m2_z3, 'deep', 'nested', 'models.json')
      setModelsPath(deepPath)
      writeModels({ providers: { anthropic } })
      expect(existsSync(deepPath)).toBe(true)
    })
  })

  // W1：provider/model 级 enabled 字段序列化。
  // enabled 字段用于 provider 级 / model 级启停（默认 true 向上兼容存量）。
  // 需保证写 models.json → 读回时 enabled 值正确保留。
  describe('enabled 字段序列化（W1）', () => {
    it('provider 级 enabled=false 经写盘读回后保留', () => {
      writeModels({
        providers: {
          anthropic: {
            apiKey: 'sk-test',
            enabled: false,
            models: [
              { id: 'claude-sonnet', name: 'Sonnet' },
            ],
          },
        },
      })
      refreshModels()
      const cfg = getProviderConfig('anthropic')
      expect(cfg?.enabled).toBe(false)
    })

    it('provider 级 enabled=true 经写盘读回后保留', () => {
      writeModels({
        providers: {
          openai: {
            apiKey: 'sk-openai',
            enabled: true,
            models: [{ id: 'gpt-4' }],
          },
        },
      })
      refreshModels()
      const cfg = getProviderConfig('openai')
      expect(cfg?.enabled).toBe(true)
    })

    it('model 级 enabled 经写盘读回后保留', () => {
      writeModels({
        providers: {
          anthropic: {
            apiKey: 'sk-test',
            models: [
              { id: 'claude-sonnet', name: 'Sonnet', enabled: false },
              { id: 'claude-opus', name: 'Opus', enabled: true },
            ],
          },
        },
      })
      refreshModels()
      const cfg = getProviderConfig('anthropic')
      expect(cfg?.models?.[0]?.enabled).toBe(false)
      expect(cfg?.models?.[1]?.enabled).toBe(true)
    })

    it('盘上 JSON 文件含 enabled 字段（端到端序列化）', () => {
      writeModels({
        providers: {
          anthropic: {
            enabled: false,
            models: [{ id: 'sonnet', enabled: true }],
          },
        },
      })
      const raw = readFileSync(join(tmpDir_m2_m2_m2_m2_z3, 'agent', 'models.json'), 'utf-8')
      const parsed = JSON.parse(raw) as PiModelsConfig
      expect(parsed.providers.anthropic?.enabled).toBe(false)
      expect(parsed.providers.anthropic?.models?.[0]?.enabled).toBe(true)
    })
  })
})
});

// ======================================================================
// ← test/pi-provider-store-corruption.test.ts
// ======================================================================

let tmpDir_m2_z2: string

let agentDir: string

let savedEnv: string | undefined


const modelsPath = (): string => join(agentDir, 'models.json')


/** 找到 models.json 的 .corrupt-<ts> 隔离副本路径（无则 undefined）。 */
function findCorruptCopy_m2_z2(): string | undefined {
  return readdirSync(agentDir).find(name => name.startsWith('models.json.corrupt-'))
}


const SAMPLE_PROVIDER: PiProviderConfig = {
  name: 'Sample',
  api: 'anthropic-messages',
  apiKey: 'sk-sample',
  models: [{ id: 'sample-model' }],
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-provider-store-corruption', () => {
  beforeEach(() => { __p4mode.value = 'c' })

beforeEach(() => {
  tmpDir_m2_z2 = mkdtempSync(join(tmpdir(), 'pi-provider-corruption-'))
  agentDir = join(tmpDir_m2_z2, 'agent')
  mkdirSync(agentDir, { recursive: true })
  // overlay 读侧（provider-catalog-refresh）与 auth.json 读经 getDataDir()/getPiAgentDir()
  // 实时解析 env，必须隔离到 tmpDir_m2_z2（复用 pi-provider-store.test.ts 的隔离模式）
  savedEnv = process.env.TAIJI_AGENT_DATA_DIR
  process.env.TAIJI_AGENT_DATA_DIR = tmpDir_m2_z2
  setModelsPath(join(agentDir, 'models.json'))
  setSettingsPath(join(agentDir, 'settings.json'))
  refreshModels()
})
afterEach(() => {
  if (savedEnv === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
  else process.env.TAIJI_AGENT_DATA_DIR = savedEnv
  rmSync(tmpDir_m2_z2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('RT-3#4 schema 不匹配路径（deserialize 补隔离）', () => {
  it('providers 非对象：读回空骨架 + 隔离保现场；upsert/writeModels 拒绝并抛带 code 错误', () => {
    const broken = '{"providers": "not-an-object", "leftover": true}'
    writeFileSync(modelsPath(), broken, 'utf-8')

    // 触发读取：空骨架（不炸消费方）
    expect(readModels()).toEqual({ providers: {} })
    expect(getProviderConfig('sample')).toBeUndefined()

    // ① 原损坏内容未被空骨架覆盖：被隔离为 .corrupt-* 副本、原信息可找回
    const copyName = findCorruptCopy_m2_z2()
    expect(copyName).toBeDefined()
    expect(readFileSync(join(agentDir, copyName!), 'utf-8')).toBe(broken)
    expect(existsSync(modelsPath())).toBe(false)

    // ② setter/save 抛错而非成功；降级标志下发面为 true
    expect(() => upsertProvider('sample', SAMPLE_PROVIDER)).toThrowError(ModelsStoreCorruptedError)
    let caught: unknown
    try {
      upsertProvider('sample', SAMPLE_PROVIDER)
    } catch (e) {
      caught = e
    }
    expect((caught as ModelsStoreCorruptedError).code).toBe('models_store_corrupted')
    expect((caught as ModelsStoreCorruptedError).message).toContain(copyName!)
    expect(() => writeModels({ providers: { sample: SAMPLE_PROVIDER } })).toThrowError(ModelsStoreCorruptedError)
    expect(isModelsStoreCorrupted()).toBe(true)
    // 拒绝写盘：原位文件未被空骨架重建
    expect(existsSync(modelsPath())).toBe(false)
  })

  it('providers 为 null / 顶层非对象：同样按损坏隔离（穿透原 typeof 检查的形态）', () => {
    writeFileSync(modelsPath(), '{"providers": null}', 'utf-8')
    expect(readModels()).toEqual({ providers: {} })
    expect(findCorruptCopy_m2_z2()).toBeDefined()
    expect(isModelsStoreCorrupted()).toBe(true)
  })
})
describe('RT-3#4 JSON 畸形路径（JsonStore 既有隔离）', () => {
  it('非法 JSON：JsonStore 隔离后降级态判定同样成立、写同样拒绝', () => {
    const broken = '{ "providers": { "p1": { "apiKey": "sk-'
    writeFileSync(modelsPath(), broken, 'utf-8')

    expect(readModels()).toEqual({ providers: {} })
    const copyName = findCorruptCopy_m2_z2()
    expect(copyName).toBeDefined()
    expect(readFileSync(join(agentDir, copyName!), 'utf-8')).toBe(broken)

    expect(() => upsertProvider('sample', SAMPLE_PROVIDER)).toThrowError(ModelsStoreCorruptedError)
    expect(isModelsStoreCorrupted()).toBe(true)
  })
})
describe('RT-3#4 降级态判定边界', () => {
  it('全新环境（无文件无副本）：非降级态，写入正常', () => {
    expect(isModelsStoreCorrupted()).toBe(false)
    upsertProvider('sample', SAMPLE_PROVIDER)
    expect(getProviderConfig('sample')?.apiKey).toBe('sk-sample')
    expect(isModelsStoreCorrupted()).toBe(false)
  })

  it('用户把副本内容写回原位：降级态自愈，写入恢复可用', () => {
    writeFileSync(modelsPath(), 'not-json', 'utf-8')
    readModels()
    expect(isModelsStoreCorrupted()).toBe(true)

    writeFileSync(modelsPath(), JSON.stringify({ providers: { sample: SAMPLE_PROVIDER } }), 'utf-8')
    expect(readModels().providers.sample?.apiKey).toBe('sk-sample')
    expect(isModelsStoreCorrupted()).toBe(false)
    expect(() => upsertProvider('other', SAMPLE_PROVIDER)).not.toThrow()
  })
})
});

// ======================================================================
// ← test/config-service-paths.test.ts
// ======================================================================

let tmpDataDir: string

let configService: ConfigService

let savedEnv_m2_z2: string | undefined

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('config-service-paths', () => {
  beforeEach(() => { __p4mode.value = 'c' })

beforeEach(() => {
  // 每个用例独立临时数据目录
  tmpDataDir = mkdtempSync(join(tmpdir(), 'config-paths-test-'))
  mkdirSync(join(tmpDataDir, 'agent'), { recursive: true })

  // 设置 TAIJI_AGENT_DATA_DIR → getDataDir/getConfigDir/getPiAgentDir 全部基于此
  savedEnv_m2_z2 = process.env.TAIJI_AGENT_DATA_DIR
  process.env.TAIJI_AGENT_DATA_DIR = tmpDataDir

  // 把 pi 各模块的单例路径指向临时目录（避免污染真实 ~/.taiji）
  setModelsPath(join(tmpDataDir, 'agent', 'models.json'))
  setSettingsPath(join(tmpDataDir, 'agent', 'settings.json'))
  setDiscoveryPath(join(tmpDataDir, 'agent', 'discovery.json'))
  refreshModels()
  invalidateDiscoveryCache()

  configService = new ConfigService(tmpDataDir, new PiConfigStore())
})
afterEach(() => {
  // 还原 env
  if (savedEnv_m2_z2 === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
  else process.env.TAIJI_AGENT_DATA_DIR = savedEnv_m2_z2
  rmSync(tmpDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('W1: config-service skill/agent 全局强制目录跟随 getConfigDir()', () => {
  // ── CP1：loadSkills 扫描 TAIJI_AGENT_DATA_DIR/skills ───────────
  it('CP1: 设 TAIJI_AGENT_DATA_DIR 后，loadSkills 扫描 <datadir>/skills 而非硬编码 ~/.taiji/skills', () => {
    // sanity：getConfigDir 应基于 env
    expect(getConfigDir()).toBe(tmpDataDir)

    // 在 <datadir>/skills/my-env-skill/ 放 SKILL.md（W1 修复后此目录会被强制扫描）
    const skillDir = join(tmpDataDir, 'skills', 'my-env-skill')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(skillDir, 'SKILL.md'), '---\ndescription: env skill\n---\nbody')

    // 确认该文件确实存在（排除 fs 层面问题）
    expect(existsSync(join(skillDir, 'SKILL.md'))).toBe(true)

    const skills = configService.loadSkills(tmpDataDir)
    const names = skills.map((s) => s.name)

    // 当前硬编码 ~/.taiji/skills 时此处扫不到 → 红灯
    expect(names).toContain('my-env-skill')
  })

  // ── CP2：loadAgents 扫描 TAIJI_AGENT_DATA_DIR/agents ───────────
  it('CP2: 设 TAIJI_AGENT_DATA_DIR 后，loadAgents 扫描 <datadir>/agents 而非硬编码 ~/.taiji/agents', () => {
    expect(getPiAgentDir()).toBe(join(tmpDataDir, 'agent'))

    // 在 <datadir>/agents/ 放 agent.md（W1 修复后此目录会被强制扫描）
    const agentsDir = join(tmpDataDir, 'agents')
    mkdirSync(agentsDir, { recursive: true })
    writeFileSync(join(agentsDir, 'env-agent.md'), '---\nname: env-agent\ndescription: env agent\n---\nbody')

    const agents = configService.loadAgents(tmpDataDir)
    const ids = agents.map((a) => a.id)

    // 当前硬编码 ~/.taiji/agents 时此处扫不到 → 红灯
    expect(ids).toContain('env-agent')
  })
})
// ── W2（cw-2026-07-21-scan-project-agents-skills）：loadSkills(cwd) 相对路径 resolve ──
// 修复现状 bug：loadSkills(_projectRoot) 忽略 projectRoot 参数，discovery.json 中的相对路径
// （如 .agents/skills）和 FORCED_PROJECT_SKILL_DIR（.taiji/skills）按 runtime 进程 cwd
// 解析错位 → 扫不到用户项目 skill → landing 浮层看不到。
// 修复：相对路径按传入的 projectRoot resolve 扫描。
describe('W2: loadSkills(cwd) relative-path projectRoot resolution', () => {
  let w2DataDir: string
  let w2ProjectDir: string
  let w2Service: ConfigService
  let w2SavedEnv: string | undefined

  beforeEach(() => {
    w2DataDir = mkdtempSync(join(tmpdir(), 'w2-data-'))
    w2ProjectDir = mkdtempSync(join(tmpdir(), 'w2-proj-'))
    mkdirSync(join(w2DataDir, 'agent'), { recursive: true })

    w2SavedEnv = process.env.TAIJI_AGENT_DATA_DIR
    process.env.TAIJI_AGENT_DATA_DIR = w2DataDir

    setModelsPath(join(w2DataDir, 'agent', 'models.json'))
    setSettingsPath(join(w2DataDir, 'agent', 'settings.json'))
    setDiscoveryPath(join(w2DataDir, 'agent', 'discovery.json'))
    refreshModels()
    invalidateDiscoveryCache()

    w2Service = new ConfigService(w2DataDir, new PiConfigStore())
  })

  afterEach(() => {
    if (w2SavedEnv === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
    else process.env.TAIJI_AGENT_DATA_DIR = w2SavedEnv
    rmSync(w2DataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    rmSync(w2ProjectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('AC-4: discovery 配 .agents/skills 相对路径 → loadSkills(projectRoot) 扫描 <projectRoot>/.agents/skills', () => {
    // discovery.json 配 .agents/skills 相对路径（用户现状）
    writeFileSync(join(w2DataDir, 'agent', 'discovery.json'), JSON.stringify({
      version: 1, skillDirs: ['.agents/skills'], agentDirs: [],
    }))
    invalidateDiscoveryCache()

    // 项目目录下放一个 skill（<projectRoot>/.agents/skills/proj-skill/SKILL.md）
    const projSkillDir = join(w2ProjectDir, '.agents', 'skills', 'proj-skill')
    mkdirSync(projSkillDir, { recursive: true })
    writeFileSync(join(projSkillDir, 'SKILL.md'), '---\ndescription: proj skill\n---\nbody')

    // 传 projectRoot=w2ProjectDir，应扫到项目 skill
    const skills = w2Service.loadSkills(w2ProjectDir)
    const names = skills.map((s) => s.name)

    // 现状 bug：loadSkills 忽略 projectRoot，相对路径按 runtime 进程 cwd 解析 → 扫不到 → 红灯
    expect(names).toContain('proj-skill')
  })

  it('AC-4 补充：FORCED_PROJECT_SKILL_DIR (.taiji/skills) 也按 projectRoot resolve', () => {
    // 项目目录下放 .taiji/skills/forced-skill/SKILL.md（不配 discovery，靠强制目录）
    const forcedDir = join(w2ProjectDir, '.taiji', 'skills', 'forced-skill')
    mkdirSync(forcedDir, { recursive: true })
    writeFileSync(join(forcedDir, 'SKILL.md'), '---\ndescription: forced skill\n---\nbody')

    const skills = w2Service.loadSkills(w2ProjectDir)
    const names = skills.map((s) => s.name)

    expect(names).toContain('forced-skill')
  })

  it('相对路径在 projectRoot 下不存在时不崩（扫不到但返回空数组或仅全局）', () => {
    writeFileSync(join(w2DataDir, 'agent', 'discovery.json'), JSON.stringify({
      version: 1, skillDirs: ['.agents/skills'], agentDirs: [],
    }))
    invalidateDiscoveryCache()

    // projectRoot 下无 .agents/skills 目录
    const skills = w2Service.loadSkills(w2ProjectDir)
    // 不崩 + 不含项目 skill（可能含全局 skill，这里只断言不含 proj-skill）
    expect(skills.map((s) => s.name)).not.toContain('proj-skill')
  })
})
});

// ======================================================================
// ← test/app-config-corruption.test.ts
// ======================================================================

let tmpDir_m2_z3: string

let savedEnv_m2_z3: string | undefined


/** 找到 config.json 的 .corrupt-<ts> 隔离副本路径（无则 undefined）。 */
function findCorruptCopy_m2_z3(): string | undefined {
  return readdirSync(tmpDir_m2_z3).find(name => name.startsWith('config.json.corrupt-'))
}


function makeConfigService(): ConfigService {
  return new ConfigService(tmpDir_m2_z3, new PiConfigStore())
}


/** 最小 handler ctx（真实 ConfigService + mock reply/sendError，验证错误信封透传）。 */
function makeHandlerCtx(configService: ConfigService): {
  ctx: SettingsHandlerContext
  replies: unknown[]
  sendErrorCalls: Array<{ code: string; message: string; id?: string }>
} {
  const replies: unknown[] = []
  const sendErrorCalls: Array<{ code: string; message: string; id?: string }> = []
  const ctx = {
    reply: vi.fn((_ws: unknown, _id: string | undefined, _type: string, payload: unknown) => {
      replies.push(payload)
    }),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string) => {
      sendErrorCalls.push({ code, message, id })
    }),
    configService,
  }
  return { ctx: ctx as unknown as SettingsHandlerContext, replies, sendErrorCalls }
}


function msg(type: string, payload: Record<string, unknown>, id = 'm1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}


const WS = {} as never

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('app-config-corruption', () => {
  beforeEach(() => { __p4mode.value = 'c' })

beforeEach(() => {
  tmpDir_m2_z3 = mkdtempSync(join(tmpdir(), 'app-config-corruption-'))
  savedEnv_m2_z3 = process.env.TAIJI_AGENT_DATA_DIR
  process.env.TAIJI_AGENT_DATA_DIR = tmpDir_m2_z3
  // pi 各模块单例路径隔离（ConfigService 构造需要 IConfigStore；app-config 路径 =
  // getConfigDir() = dataDir 根，本测试只读写 <tmpDir_m2_z3>/config.json）
  setModelsPath(join(tmpDir_m2_z3, 'agent', 'models.json'))
  setSettingsPath(join(tmpDir_m2_z3, 'agent', 'settings.json'))
  refreshModels()
})
afterEach(() => {
  if (savedEnv_m2_z3 === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
  else process.env.TAIJI_AGENT_DATA_DIR = savedEnv_m2_z3
  rmSync(tmpDir_m2_z3, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('RT-7#1 app-config-store 纯函数层：损坏读隔离 + 拒绝空骨架覆写', () => {
  it('JSON 畸形：读回 {} + 隔离副本保现场；save 拒绝覆写并返回错误', () => {
    const broken = '{ "worktreeRootDir": "oop'
    writeFileSync(join(tmpDir_m2_z3, 'config.json'), broken, 'utf-8')

    expect(loadAppConfig(tmpDir_m2_z3)).toEqual({})

    // ① 原损坏内容未被空骨架覆盖：被隔离为 .corrupt-* 副本、原信息可找回
    const copyName = findCorruptCopy_m2_z3()
    expect(copyName).toBeDefined()
    expect(readFileSync(join(tmpDir_m2_z3, copyName!), 'utf-8')).toBe(broken)
    expect(existsSync(join(tmpDir_m2_z3, 'config.json'))).toBe(false)

    // ② save 返回错误而非成功；错误消息含恢复指引与副本路径
    const result = saveAppConfig(tmpDir_m2_z3, { worktreeRootDir: '/new' })
    expect(result.ok).toBe(false)
    expect(result.code).toBe('app_config_corrupted')
    expect(result.error).toContain(copyName!)
    // 拒绝写盘：原位文件不因被拒绝的 save 重建
    expect(existsSync(join(tmpDir_m2_z3, 'config.json'))).toBe(false)
  })

  it('顶层非对象（数组）：同样隔离 + 拒绝覆写', () => {
    const broken = '[1, 2, 3]'
    writeFileSync(join(tmpDir_m2_z3, 'config.json'), broken, 'utf-8')

    expect(loadAppConfig(tmpDir_m2_z3)).toEqual({})
    expect(readFileSync(join(tmpDir_m2_z3, findCorruptCopy_m2_z3()!), 'utf-8')).toBe(broken)

    const result = saveAppConfig(tmpDir_m2_z3, { k: 'v' })
    expect(result.ok).toBe(false)
    expect(result.code).toBe('app_config_corrupted')
  })

  it('健康文件：load 正常返回 + save ok；降级态在文件恢复健康后自愈', () => {
    // 先制造降级态
    writeFileSync(join(tmpDir_m2_z3, 'config.json'), 'not-json', 'utf-8')
    loadAppConfig(tmpDir_m2_z3)
    expect(saveAppConfig(tmpDir_m2_z3, { k: 'v' }).ok).toBe(false)

    // 用户从 .corrupt 副本找回原配置写回原位 → 下一次 load 清降级态 → save 恢复可用
    writeFileSync(join(tmpDir_m2_z3, 'config.json'), JSON.stringify({ recovered: true }), 'utf-8')
    expect(loadAppConfig(tmpDir_m2_z3)).toEqual({ recovered: true })
    const result = saveAppConfig(tmpDir_m2_z3, { recovered: true, extra: 1 })
    expect(result.ok).toBe(true)
    expect(JSON.parse(readFileSync(join(tmpDir_m2_z3, 'config.json'), 'utf-8'))).toEqual({ recovered: true, extra: 1 })
  })

  it('文件不存在：load 返回 {} 且 save 正常写入（全新环境不受降级语义影响）', () => {
    expect(loadAppConfig(tmpDir_m2_z3)).toEqual({})
    const result = saveAppConfig(tmpDir_m2_z3, { fresh: true })
    expect(result.ok).toBe(true)
    expect(JSON.parse(readFileSync(join(tmpDir_m2_z3, 'config.json'), 'utf-8'))).toEqual({ fresh: true })
  })
})
describe('RT-7#1 ConfigService setter：损坏态拒绝空骨架覆写', () => {
  it('updateToolPermissions / setWorktreeRootDir 在降级态返回 {ok:false} 且不写盘', () => {
    const broken = '{ "toolPermissions": "x'
    writeFileSync(join(tmpDir_m2_z3, 'config.json'), broken, 'utf-8')
    const service = makeConfigService()

    // 触发读取（setter 内部 load → 隔离 + 置降级态）
    const r1 = service.updateToolPermissions({ 'bash(npm:*)': 'allow' })
    expect(r1.ok).toBe(false)
    expect(r1.code).toBe('app_config_corrupted')

    // 降级态粘滞：第二个 setter 同样拒绝（隔离后原位文件已移走，load 不再重检）
    const r2 = service.setWorktreeRootDir('/tmp/wt')
    expect(r2.ok).toBe(false)
    expect(r2.code).toBe('app_config_corrupted')

    // ① 原损坏内容可找回：.corrupt 副本保留原始字节，原位未被空骨架重建
    expect(readFileSync(join(tmpDir_m2_z3, findCorruptCopy_m2_z3()!), 'utf-8')).toBe(broken)
    expect(existsSync(join(tmpDir_m2_z3, 'config.json'))).toBe(false)
  })
})
describe('RT-7#1 RPC 错误透传：损坏态回包为 error 信封带 code', () => {
  it('config.setWorktreeRootDir → sendError(code=app_config_corrupted)，不 reply 成功', async () => {
    writeFileSync(join(tmpDir_m2_z3, 'config.json'), '[[[', 'utf-8')
    const { ctx, replies, sendErrorCalls } = makeHandlerCtx(makeConfigService())
    const handler = new ConfigPreferencesMessageHandler(ctx)

    const handled = await handler.handle(
      msg('config.setWorktreeRootDir', { dir: '/tmp/wt' }),
      WS,
    )

    expect(handled).toBe(true)
    expect(sendErrorCalls).toHaveLength(1)
    expect(sendErrorCalls[0]!.code).toBe('app_config_corrupted')
    expect(sendErrorCalls[0]!.message).toContain('config.json.corrupt-')
    expect(replies).toHaveLength(0)
  })

  it('config.setToolPermissions → sendError(code=app_config_corrupted)，不 reply saved:true', async () => {
    writeFileSync(join(tmpDir_m2_z3, 'config.json'), '"scalar-top-level"', 'utf-8')
    const { ctx, replies, sendErrorCalls } = makeHandlerCtx(makeConfigService())
    const handler = new ToolPermissionsMessageHandler(ctx)

    const handled = await handler.handle(
      msg('config.setToolPermissions', { permissions: { 'bash(git:*)': 'allow' } }),
      WS,
    )

    expect(handled).toBe(true)
    expect(sendErrorCalls).toHaveLength(1)
    expect(sendErrorCalls[0]!.code).toBe('app_config_corrupted')
    expect(replies).toHaveLength(0)
  })
})
});

// ======================================================================
// ← test/test-extra4.test.ts
// ======================================================================






































// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← test/pi-settings-store.test.ts
// ======================================================================

// ── 锁原语时序注入（单测层极端测试整治第二波）──────────────────────────────
// withFileLockSync 的重试等待是 Atomics.wait（阻塞 event loop 的同步 sleep），单进程
// 同步重试循环中测试代码无法插手释放锁——「持锁者释放后获取」的时序原只能靠真子进程
// （原形态，见下方 TAIJI_TEST_INTEGRATION 门控块）。本地默认走 0 窗口注入：mock 包装
// 单次原语 acquireLockSync，holderOnce 置位后的首个调用先执行注入回调（真实取锁 →
// 锁内写 → 真实释放，窗口存续于回调内）再按 core 的 ELOCKED 形态抛错，之后恢复透传
// 真实现——首个获取请求撞窗 ELOCKED → busy-wait 重试 → 释放后真实获取，锁等待语义
// （ELOCKED→重试→获取成功→锁内重读）全程真实磁盘协议。默认（holderOnce = null）全透传。
const lockSim = vi.hoisted(() => ({
  actual: null as null | typeof import('@zhushanwen/pi-ext-kit/file-lock/core'),
  holderOnce: null as null | ((filePath: string) => void),
}))





const mkdtempP_d = promisify(mkdtemp)

const rmP_d = promisify(rm)


let tmpDir_d: string

let settingsPath: string

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-settings-store', () => {
  beforeEach(() => { __p4mode.value = 'd' })

beforeEach(async () => {
  tmpDir_d = await mkdtempP_d(join(tmpdir(), 'pi-settings-store-test-'))
  settingsPath = join(tmpDir_d, 'agent', 'settings.json')
  mkdirSync(join(tmpDir_d, 'agent'), { recursive: true })
  setSettingsPath(settingsPath)
})
afterEach(async () => {
  // 持锁窗口注入只允许用例内单次生效，防断言失败后泄漏到后续用例
  lockSim.holderOnce = null
  await rmP_d(tmpDir_d, { recursive: true, force: true })
})
describe('pi-settings-store', () => {
  describe('readSettings', () => {
    it('returns empty object when file does not exist', () => {
      expect(readSettings()).toEqual({})
    })

    it('reads existing settings', () => {
      writeFileSync(settingsPath, JSON.stringify({ defaultModel: 'gpt-4', packages: ['x'] }), 'utf-8')
      expect(readSettings()).toEqual({ defaultModel: 'gpt-4', packages: ['x'] })
    })

    it('throws SettingsCorruptedError on corrupt JSON (fail-fast, no quarantine, file intact)', () => {
      // 读侧统一阻断（用户终裁）：损坏回落空对象已废弃——损坏即抛，文件原样、零隔离副本
      writeFileSync(settingsPath, '{ broken', 'utf-8')
      expect(() => readSettings()).toThrow(SettingsCorruptedError)
      expect(existsSync(settingsPath)).toBe(true)
      expect(readFileSync(settingsPath, 'utf-8')).toBe('{ broken')
      expect(readdirSync(tmpDir_d).filter(name => name.includes('.corrupt-'))).toEqual([])
    })

    it('returns empty on non-object JSON (e.g. array)', () => {
      writeFileSync(settingsPath, '[1,2,3]', 'utf-8')
      expect(readSettings()).toEqual({})
    })

    it('serves external file change on next read (revision fingerprint)', () => {
      writeFileSync(settingsPath, JSON.stringify({ v: 1 }), 'utf-8')
      expect(readSettings().v).toBe(1)
      writeFileSync(settingsPath, JSON.stringify({ v: 2 }), 'utf-8')
      // 指纹失配 → 重读：外部改动（pi 子进程写 / 用户手改）下一次 read 立即可见
      expect(readSettings().v).toBe(2)
    })
  })

  describe('writeSettings', () => {
    it('writes settings to disk', () => {
      writeSettings({ defaultModel: 'claude' })
      const raw = readFileSync(settingsPath, 'utf-8')
      expect(JSON.parse(raw)).toEqual({ defaultModel: 'claude' })
    })

    it('external changes after write are visible on next read', () => {
      writeSettings({ defaultModel: 'a' })
      writeFileSync(settingsPath, JSON.stringify({ defaultModel: 'b' }), 'utf-8')
      // write 后的指纹 = 写入后 stat；外部改写使指纹失配 → 下一次 read 重读盘
      expect(readSettings().defaultModel).toBe('b')
    })

    it('writes with indent', () => {
      writeSettings({ defaultModel: 'claude' })
      const raw = readFileSync(settingsPath, 'utf-8')
      expect(raw).toContain('\n')
    })

    it('creates parent directories', () => {
      const deepPath = join(tmpDir_d, 'deep', 'nested', 'settings.json')
      setSettingsPath(deepPath)
      writeSettings({ defaultModel: 'claude' })
      expect(existsSync(deepPath)).toBe(true)
    })
  })

  describe('updateSettingsFields (locked RMW + scope merge)', () => {
    it('read-modify-write a single field', () => {
      writeSettings({ defaultModel: 'old' })
      updateSettingsFields('model', s => { s.defaultModel = 'new' })
      expect(readSettings().defaultModel).toBe('new')
    })

    it('preserves other fields (partial update)', () => {
      writeSettings({ defaultModel: 'keep', packages: ['keep-pkg'] })
      updateSettingsFields('model', s => { s.defaultModel = 'changed' })
      const result = readSettings()
      expect(result.defaultModel).toBe('changed')
      expect(result.packages).toEqual(['keep-pkg'])
    })

    it('operates on a deep copy (mutator does not affect cache)', () => {
      writeSettings({ packages: ['original'] })
      updateSettingsFields('extension', s => {
        s.packages!.push('added')
      })
      // mutator 改的是 draft，但 updateSettingsFields 回写了 draft
      expect(readSettings().packages).toEqual(['original', 'added'])
    })

    it('invalidates cache before read (sees external changes)', () => {
      writeSettings({ defaultModel: 'v1' })
      // 外部改盘（绕过 store）
      writeFileSync(settingsPath, JSON.stringify({ defaultModel: 'external' }), 'utf-8')
      updateSettingsFields('extension', s => { s.packages = ['x'] })
      const result = readSettings()
      expect(result.defaultModel).toBe('external') // 拿到外部改的值
      expect(result.packages).toEqual(['x'])
    })

    it('creates lock in same dir and cleans it up after write', () => {
      updateSettingsFields('model', s => { s.defaultModel = 'm' })
      // 锁目录（<settings.json>.lock）在写完后必须被释放清理，否则会困住 pi 的下次保存
      expect(existsSync(`${settingsPath}.lock`)).toBe(false)
      expect(readSettings().defaultModel).toBe('m')
    })

    it('works when parent directory does not exist yet', () => {
      const deepPath = join(tmpDir_d, 'fresh', 'dir', 'settings.json')
      setSettingsPath(deepPath)
      updateSettingsFields('model', s => { s.defaultModel = 'first' })
      expect(readSettings().defaultModel).toBe('first')
    })

    it('releases lock when mutator throws (no stale lock left behind)', () => {
      expect(() => updateSettingsFields('model', () => { throw new Error('mutator boom') })).toThrow('mutator boom')
      expect(existsSync(`${settingsPath}.lock`)).toBe(false)
      // 抛错后文件未被写坏，下次写入正常
      updateSettingsFields('model', s => { s.defaultModel = 'ok' })
      expect(readSettings().defaultModel).toBe('ok')
    })
  })

  describe('field scope merge (D1b)', () => {
    it('model scope drops mutator changes to non-model keys', () => {
      writeSettings({ defaultModel: 'mine', packages: ['pkg'], skills: ['/sk'] })
      // mutator 越界改 packages/skills（调用方 bug）——API 强制分区：越界修改被丢弃
      updateSettingsFields('model', s => {
        s.defaultModel = 'changed'
        s.packages = ['hacked']
        s.skills = ['/evil']
      })
      const result = readSettings()
      expect(result.defaultModel).toBe('changed')
      expect(result.packages).toEqual(['pkg'])
      expect(result.skills).toEqual(['/sk'])
    })

    it('extension scope drop model-field changes and vice versa', () => {
      writeSettings({ defaultModel: 'mine', packages: ['pkg'] })
      updateSettingsFields('extension', s => { s.defaultModel = 'hacked'; s.packages = ['new-pkg'] })
      expect(readSettings().defaultModel).toBe('mine')
      expect(readSettings().packages).toEqual(['new-pkg'])
    })

    it('skills scope writes only skills', () => {
      writeSettings({ skills: ['/a'], defaultModel: 'm', packages: ['p'] })
      updateSettingsFields('skills', s => { s.skills = ['/b', '/c'] })
      const result = readSettings()
      expect(result.skills).toEqual(['/b', '/c'])
      expect(result.defaultModel).toBe('m')
      expect(result.packages).toEqual(['p'])
    })

    it('deleted scope field is physically removed from disk (clearEnabledModels semantics)', () => {
      writeSettings({ enabledModels: ['a/*'], defaultModel: 'm' })
      updateSettingsFields('model', s => { delete s.enabledModels })
      const raw = readFileSync(settingsPath, 'utf-8')
      expect(JSON.parse(raw)).toEqual({ defaultModel: 'm' }) // enabledModels key 物理消失
    })

    it('full scope writes everything the mutator set (migration whitelist semantics)', () => {
      writeSettings({ defaultModel: 'old' })
      updateSettingsFields('full', s => {
        s.defaultModel = 'new'
        s.packages = ['x']
        s.customUnknown = 'kept-by-full'
      })
      const result = readSettings()
      expect(result.defaultModel).toBe('new')
      expect(result.packages).toEqual(['x'])
      expect(result.customUnknown).toBe('kept-by-full')
    })

    it('unknown pi fields survive scoped writes (passthrough)', () => {
      writeSettings({ somePiFutureField: { nested: true }, defaultModel: 'm' })
      updateSettingsFields('model', s => { s.defaultModel = 'm2' })
      expect(readSettings().somePiFutureField).toEqual({ nested: true })
    })
  })

  describe('cross-process lock (D1a)', () => {
    it('re-reads latest inside lock after an externally locked writer (simulated pi)', () => {
      writeSettings({ defaultModel: 'v1', packages: ['p1'] })
      // 模拟 pi 持同一把锁写 settings.json（realpath:false + 同 lockfile 路径）
      const release = lockfile.lockSync(settingsPath, { realpath: false })
      try {
        writeFileSync(settingsPath, JSON.stringify({ defaultModel: 'pi-wrote', packages: ['p1'], defaultThinkingLevel: 'high' }), 'utf-8')
      } finally {
        release()
      }
      updateSettingsFields('extension', s => { s.packages = ['p2'] })
      const result = readSettings()
      // pi 写入的 model 域字段被锁内重读吃进，taiji 的 extension 域写不覆盖它们（窗口 W1/W2 关闭）
      expect(result.defaultModel).toBe('pi-wrote')
      expect(result.defaultThinkingLevel).toBe('high')
      expect(result.packages).toEqual(['p2'])
    })

    it('fails fast with ELOCKED when lock is held', () => {
      writeSettings({ defaultModel: 'v1' })
      const release = lockfile.lockSync(settingsPath, { realpath: false })
      let err: unknown
      try {
        updateSettingsFields('model', s => { s.defaultModel = 'blocked' })
      } catch (e) {
        err = e
      } finally {
        release()
      }
      // fail-fast：锁冲突立即抛错（对齐 pi 放弃保存语义），而非静默丢弃或死等
      expect((err as { code?: string } | undefined)?.code).toBe('ELOCKED')
      expect(readSettings().defaultModel).toBe('v1') // 本次写入被放弃
      // 锁释放后恢复正常
      updateSettingsFields('model', s => { s.defaultModel = 'after' })
      expect(readSettings().defaultModel).toBe('after')
    })

    // [HISTORICAL] 2026-08-20 PR #185：真实子进程持锁用例显式超时——真实 spawn node
    // 子进程持 proper-lockfile 锁，满并行 + 系统余载下 spawn/锁往返超 vitest 默认 5s
    // testTimeout（对齐 worktree-registry D5a 口径）。
    // [2026-10-22 单测层极端测试整治] 「spawn 挂钟 + 跨进程持锁窗」无确定性完成信号
    // （判据第三档），经 TAIJI_TEST_INTEGRATION 门控移出默认单测层（SSOT =
    // test-guard/integration-gate.ts）；本地默认跑上方 0 窗口注入版。
    describe.skipIf(
      !INTEGRATION_TESTS_ENABLED,
    )(`busy-wait 跨进程真子进程（集成组：真 spawn + 150ms 真实持锁窗）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`, () => {
      it('fails fast with ELOCKED against a cross-process holder, acquires after release (real subprocess)', { timeout: 30_000 }, async () => {
        writeSettings({ defaultModel: 'v1', packages: ['p1'] })
        // 子进程 = 模拟 pi：proper-lockfile lockSync 直接取锁（pi 真实语义已无重试——
        // 两侧同为单次 fail-fast），持锁后锁内写 model 域字段、打印 LOCKED 握手标记
        // （waitChildHoldsLock 依赖，见下）、150ms 后释放退出。
        const lockEntry = createRequire(import.meta.url).resolve('proper-lockfile')
        const child = spawn(process.execPath, ['-e', `
          const lockfile = require(${JSON.stringify(lockEntry)})
          const fs = require('node:fs')
          const release = lockfile.lockSync(${JSON.stringify(settingsPath)}, { realpath: false })
          fs.writeFileSync(${JSON.stringify(settingsPath)}, JSON.stringify({ defaultModel: 'pi-child', packages: ['p1'] }), 'utf-8')
          console.log('LOCKED')
          setTimeout(() => { release(); process.exit(0) }, 150)
        `])
        // 可观测性（设计文档 D6）：挂 stdout/stderr 双路监听进 ring buffer（50 行上限，
        // 同 pi-fixture.ts 口径），失败 throw 时拼输出 tail + 单跑指引——子进程崩溃的
        // 临终输出不再丢失。不抽共享工具：两处使用不构成抽象。
        const CHILD_BUF_MAX_LINES = 50
        const CHILD_TAIL_LINES = 10
        const childStdoutLines: string[] = []
        const childStderrLines: string[] = []
        const captureChunk = (lines: string[], chunk: Buffer): void => {
          const text = chunk.toString().trimEnd()
          if (!text) return
          lines.push(text)
          if (lines.length > CHILD_BUF_MAX_LINES) lines.shift()
        }
        child.stdout?.on('data', (chunk: Buffer) => captureChunk(childStdoutLines, chunk))
        child.stderr?.on('data', (chunk: Buffer) => captureChunk(childStderrLines, chunk))
        const streamTail = (name: 'stdout' | 'stderr', lines: string[]): string =>
          `\nchild ${name} (last ${CHILD_TAIL_LINES} lines):\n${lines.length === 0 ? '(empty)' : lines.slice(-CHILD_TAIL_LINES).join('\n')}`
        const failureContext = (): string =>
          `${streamTail('stdout', childStdoutLines)}${streamTail('stderr', childStderrLines)}\n👉 单跑复现：cd packages/runtime && npx vitest run test/pi-settings-store.test.ts`
        // stdout handshake 确定性等子进程持锁：子进程持锁成功打印 LOCKED 行，主进程等
        // 该行出现（独立行缓冲检测叠加在上方 ring buffer 监听旁，防单行跨 data 事件被拆）。
        // 子进程写入在 release 之前。
        let childStdoutRemainder = ''
        let signalLock!: () => void
        const lockSignaled = new Promise<'locked'>((resolve) => { signalLock = () => resolve('locked') })
        const childExit = new Promise<number>((resolve) => child.on('exit', (code) => resolve(code ?? -1)))
        child.stdout?.on('data', (chunk: Buffer) => {
          childStdoutRemainder += chunk.toString()
          const lines = childStdoutRemainder.split('\n')
          childStdoutRemainder = lines.pop() ?? ''
          if (lines.some((line) => line.trim() === 'LOCKED')) signalLock()
        })
        const waitChildHoldsLock = async (): Promise<void> => {
          let timer: ReturnType<typeof setTimeout> | undefined
          const timeout = new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => resolve('timeout'), 10_000)
          })
          try {
            const outcome = await Promise.race([lockSignaled, childExit.then((code) => ({ code })), timeout])
            if (outcome === 'locked') return
            if (outcome === 'timeout') throw new Error(`child did not signal LOCKED within 10s${failureContext()}`)
            throw new Error(`child exited (code ${outcome.code}) before holding lock${failureContext()}`)
          } finally {
            clearTimeout(timer)
          }
        }
        await waitChildHoldsLock()
        // 终态（ADR-0188 file-lock 无等待改写）：持锁窗内的写入请求 fail-fast 抛 ELOCKED
        // （不 busy-wait 等待），本次写入被放弃、锁内子进程写入不受干扰
        let lockedErr: unknown
        try {
          updateSettingsFields('extension', s => { s.packages = ['p2'] })
        } catch (e) {
          lockedErr = e
        }
        expect((lockedErr as { code?: string } | undefined)?.code).toBe('ELOCKED')
        expect(readSettings().defaultModel).toBe('pi-child')
        expect(readSettings().packages).toEqual(['p1']) // 主进程的放弃写入未落盘
        // 子进程释放锁后（exit），主进程恢复正常写入
        const exitCode = await childExit
        expect(exitCode).toBe(0) // 子进程自然释放退出（无锁争用残留）
        updateSettingsFields('extension', s => { s.packages = ['p2'] })
        const result = readSettings()
        expect(result.defaultModel).toBe('pi-child')
        expect(result.packages).toEqual(['p2'])
      })
    })
  })

  describe('invalidateSettingsCache', () => {
    it('forces re-read on next read', () => {
      writeSettings({ defaultModel: 'cached' })
      writeFileSync(settingsPath, JSON.stringify({ defaultModel: 'changed' }), 'utf-8')
      invalidateSettingsCache()
      expect(readSettings().defaultModel).toBe('changed')
    })
  })

  describe('setSettingsPath / getActiveSettingsPath', () => {
    it('redirects read/write to new path', () => {
      const newPath = join(tmpDir_d, 'other-settings.json')
      writeSettings({ defaultModel: 'first-path' })
      setSettingsPath(newPath)
      expect(readSettings()).toEqual({}) // 新路径无文件
      writeSettings({ defaultModel: 'second-path' })
      expect(readSettings().defaultModel).toBe('second-path')
    })

    it('getActiveSettingsPath returns current path', () => {
      expect(getActiveSettingsPath()).toBe(settingsPath)
      const newPath = join(tmpDir_d, 'other.json')
      setSettingsPath(newPath)
      expect(getActiveSettingsPath()).toBe(newPath)
    })
  })

  describe('cross-domain sharing (single owner)', () => {
    it('settings.json is the same file for all domains', () => {
      // 模拟两个域（model 域和 extension 域）写各自的字段
      updateSettingsFields('model', s => { s.defaultModel = 'model-domain-field' })
      updateSettingsFields('extension', s => { s.packages = ['ext-domain-field'] })
      const result = readSettings()
      // 两域的字段共存于同一文件（D17 单一所有者）
      expect(result.defaultModel).toBe('model-domain-field')
      expect(result.packages).toEqual(['ext-domain-field'])
    })
  })
})
});

// ======================================================================
// ← test/switch-model.test.ts
// ======================================================================

// pi-provider-store: 控制默认 model 配置（测试主路径需要 model 已配置）
const providerMocks = vi.hoisted(() => ({
  defaultModel: {
    value: { provider: 'test-provider', modelId: 'test-model' } as
      { provider: string; modelId: string } | null,
  },
  refreshAll: vi.fn(),
}))



// [U8a W1/W2 后] persistModelBinding 记录 mock 已随写点退役删除——taiji 侧不再有
// model 持久层写点可观察；本 mock 仅保留 scanPiSessions 拦截（列表扫描走测试装置）。









/** 一份最小测试装置：service + 各 mock 依赖。 */
function createService() {
  const clientMap = new Map<string, IPiEngine>()

  const pm = {
    createSession: vi.fn(async (id: string) => {
      const client = makeClient()
      clientMap.set(id, client)
      return client
    }),
    destroySession: vi.fn(async (id: string) => { clientMap.delete(id) }),
    getClient: vi.fn((id: string) => clientMap.get(id)),
    getSessionIdByClient: vi.fn(),
    hasClient: vi.fn((id: string) => clientMap.has(id)),
    rekey: vi.fn(),
    onSessionExit: vi.fn(),
    destroyAll: vi.fn(async () => { clientMap.clear() }),
  } as unknown as IProcessManager

  const broker = {
    send: vi.fn(),
    broadcast: vi.fn(),
    sendError: vi.fn(),
  } as unknown as IMessageBroker

  const extensionService = {
    getExtensionPaths: vi.fn().mockResolvedValue([]),
  } as unknown as IExtensionService

  const adapterFactory = (): IEventAdapter => ({ attach: vi.fn(), detach: vi.fn() })
  const gitInfoReader: IGitInfoReader = {
    readGitInfo: vi.fn(() => undefined),
    pruneStaleCache: vi.fn(),
  }
  const workspaceService = {
    record: vi.fn(),
    list: vi.fn().mockReturnValue([]),
  }

  const service = new SessionService(
    pm,
    broker,
    adapterFactory,
    '/tmp',
    extensionService,
    new PiConfigStore(),
    new PiSessionStore(),
    gitInfoReader,
    workspaceService as unknown as ConstructorParameters<typeof SessionService>[8],
  )

  return { service, pm, broker, clientMap }
}


function makeClient(): IPiEngine {
  return {
    prompt: vi.fn().mockResolvedValue(undefined),
    abort: vi.fn().mockResolvedValue(undefined),
    steer: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    setModel: vi.fn().mockResolvedValue(undefined),
    setThinkingLevel: vi.fn().mockResolvedValue(undefined),
    compact: vi.fn().mockResolvedValue(undefined),
    clear: vi.fn().mockResolvedValue(undefined),
    getHistory: vi.fn().mockResolvedValue({ data: { messages: [] } }),
    sendCommand: vi.fn().mockResolvedValue({ data: {} }),
    switchSession: vi.fn().mockResolvedValue(undefined),
    getState: vi.fn().mockResolvedValue({}),
    getCommands: vi.fn().mockResolvedValue([]),
    getSessionStats: vi.fn().mockResolvedValue({}),
    onEvent: vi.fn(() => () => {}),
    onExit: vi.fn(),
    kill: vi.fn().mockResolvedValue(undefined),
    start: vi.fn().mockResolvedValue(undefined),
  } as unknown as IPiEngine
}


/** 从 broadcast 调用里找指定 type 的消息。 */
function findBroadcast(broker: IMessageBroker, type: ServerMessage['type']): ServerMessage | undefined {
  for (const call of vi.mocked(broker.broadcast).mock.calls) {
    if (call[0].type === type) return call[0] as ServerMessage
  }
  return undefined
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('switch-model', () => {
  beforeEach(() => { __p4mode.value = 'd' })

describe('W1/L7: switchModel fail-fast & 无 client 不假装成功', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    providerMocks.defaultModel.value = { provider: 'test-provider', modelId: 'test-model' }
  })

  it('U2: session 不在 Map → 先走 ensureActive（拉活/join）；恢复失败按既有码透传，不静默返回 sessionId', async () => {
    // model-switch-live-provider-sync U2/D5：停止态不再 throw 'session not active' 早退，而是
    // 先 ensureActive（拉起引擎或 join in-flight）。此处 session 文件不存在 → 激活阶段抛
    // SESSION_NOT_FOUND（既有码原样透传，供前端引导「侧栏删除该会话记录」）。
    const { service } = createService()
    await expect(service.switchModel('nonexistent', 'provider' as ProviderId, 'model'))
      .rejects.toMatchObject({ code: SESSION_NOT_FOUND })
  })

  it('U2: session 已注册但 pi 进程已退出（死 client）→ 先 ensureActive 拉活再切（不再「返回 sessionId」假成功）', async () => {
    // U2/D5 + 检查：`getClient` 不过滤已死进程的旧形态被结构性消除——激活路径负责
    // 「回收态/死 client → 拉起」，所以「无 client 就静默返回请求值」这一假成功分支已删。
    const { service, pm, broker, clientMap } = createService()
    // 1. 建立一个 session（会进 sessions Map 且挂 client）
    const seedState = { sessionId: 's1', sessionFile: join(tmpdir(), 'taiji-pi-store-p4-s1.jsonl') }
    const client = makeClient()
    vi.mocked(client.getState).mockResolvedValue(seedState)
    vi.mocked(pm.createSession).mockResolvedValueOnce(client)
    clientMap.set('s1', client)
    await service.create('/tmp', 'seed')
    expect(service.getSummary('s1')).toBeDefined()

    // 2. 模拟 pi 进程已退出：从 clientMap 移除，getClient 返回 undefined
    clientMap.delete('s1')
    vi.mocked(pm.getClient).mockReturnValue(undefined)

    // 3. switchModel：激活路径会尝试 restore；该 session 无落盘文件（进程在首次保存前退出）→
    //    激活失败显性化（SESSION_NOT_FOUND 既有码透传），且**不写缓存**（不假装成功）。
    const beforeModelId = service.getSession('s1')?.modelId
    await expect(service.switchModel('s1', 'new' as ProviderId, 'model'))
      .rejects.toMatchObject({ code: SESSION_NOT_FOUND })
    expect(service.getSession('s1')?.modelId).toBe(beforeModelId)
    // 未广播 session.state_changed（失败不产生状态假信号）
    expect(findBroadcast(broker, 'session.state_changed')).toBeUndefined()
  })
})
describe('model-control 生效值链（原 U1 写点覆盖，U8a 写点退役后 = 反向读 JSONL 可见）——switchModel/setThinkingLevel [U7/U8a]', () => {
  let tmpDir_d: string

  beforeEach(() => {
    vi.clearAllMocks()
    providerMocks.defaultModel.value = { provider: 'test-provider', modelId: 'test-model' }
    tmpDir_d = mkdtempSync(join(tmpdir(), 'switch-model-sidecar-'))
  })

  afterEach(() => {
    // maxRetries：teardown 递归删除与在途异步写竞争致 ENOTEMPTY 满载 flake（教训 d9ad39cb8）
    rmSync(tmpDir_d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  /** 建一个带已 materialize 主文件的 seed session（对齐真实 pi：会话文件先于对话存在）。 */
  async function seedSessionWithFile(ctx: ReturnType<typeof createService>, id: string): Promise<string> {
    const sessionFile = join(tmpDir_d, `${id}.jsonl`)
    writeFileSync(sessionFile, '{"type":"session"}\n', 'utf8')
    const client = makeClient()
    vi.mocked(client.getState).mockResolvedValue({ sessionId: id, sessionFile })
    vi.mocked(ctx.pm.createSession).mockResolvedValueOnce(client)
    ctx.clientMap.set(id, client)
    await ctx.service.create('/tmp', `seed-${id}`)
    return sessionFile
  }

  /** [U7] 模拟 pi 的 JSONL append（真实 pi 在 setModel/setThinkingLevel 成功后写对应 entry）。 */
  function appendJsonl(sessionFile: string, line: object): void {
    appendFileSync(sessionFile, JSON.stringify(line) + '\n', 'utf8')
  }

  it('switchModel 成功后 get_state 读回的生效值反向读 JSONL 可见（生效值胜请求值；持久层唯一写方 = pi）', async () => {
    const ctx = createService()
    const sessionFile = await seedSessionWithFile(ctx, 's1')
    const client = ctx.clientMap.get('s1')!
    // pi pattern 引擎静默换模形态：get_state 读回生效模型 ≠ 请求模型（U6 回执普查）
    vi.mocked(client.getState).mockResolvedValue({
      sessionId: 's1',
      sessionFile,
      model: { provider: 'eff-provider', id: 'eff-model' },
      thinkingLevel: 'high',
    })
    // [U7] pi 侧生效落盘：setModel 成功后 append model_change；thinking 'high' 是 pi 既有状态
    vi.mocked(client.setModel).mockImplementation(async () => {
      appendJsonl(sessionFile, { type: 'model_change', provider: 'eff-provider', modelId: 'eff-model' })
      appendJsonl(sessionFile, { type: 'thinking_level_change', thinkingLevel: 'high' })
    })

    const effective = await ctx.service.switchModel('s1', 'req-provider' as ProviderId, 'req-model')

    expect(effective).toBe('eff-provider/eff-model')
    // 断言目标：读回值 == get_state 读回生效值（非请求值）——持久层唯一写方 = pi JSONL
    //（U8a W1 后 taiji 不再写 .model.json），列表可见性经扫描反向读达成
    expect(extractLatestModelFromJsonl(sessionFile)).toEqual({
      modelId: 'eff-provider/eff-model',
      thinkingLevel: 'high',
    })
  })

  it('setThinkingLevel 成功后钳制生效值反向读 JSONL 可见（get_state 读回胜请求值）', async () => {
    const ctx = createService()
    const sessionFile = await seedSessionWithFile(ctx, 's1')
    const client = ctx.clientMap.get('s1')!
    vi.mocked(client.getState).mockResolvedValue({
      sessionId: 's1',
      sessionFile,
      model: { provider: 'eff-provider', id: 'eff-model' },
      // P3 钳制形态：请求 max，pi 钳到 xhigh
      thinkingLevel: 'xhigh',
    })
    vi.mocked(client.setModel).mockImplementation(async () => {
      appendJsonl(sessionFile, { type: 'model_change', provider: 'eff-provider', modelId: 'eff-model' })
    })
    await ctx.service.switchModel('s1', 'eff-provider' as ProviderId, 'eff-model')

    // [U7] pi 侧生效落盘：setThinkingLevel 成功后 append thinking_level_change（钳制值）
    vi.mocked(client.setThinkingLevel).mockImplementation(async () => {
      appendJsonl(sessionFile, { type: 'thinking_level_change', thinkingLevel: 'xhigh' })
    })
    const effective = await ctx.service.setThinkingLevel('s1', 'max')

    expect(effective).toBe('xhigh')
    expect(extractLatestModelFromJsonl(sessionFile)).toEqual({
      modelId: 'eff-provider/eff-model',
      thinkingLevel: 'xhigh',
    })
  })
})
});

// ======================================================================
// ← test/host-db-suffix-parity.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('host-db-suffix-parity', () => {
  beforeEach(() => { __p4mode.value = 'd' })

describe('① 路径段 SSOT（zcode-session-source db-path）值独立展开断言', () => {
  it('ZCODE_HOST_DB_SUFFIX = ~/.zcode/cli/db/db.sqlite 相对段（期望值逐段写死，SSOT 改错即红）', () => {
    // 逐段断言（不用数组字面量期望值——本文件自身在 ④ 的扫描范围内）
    expect(ZCODE_HOST_DB_SUFFIX.length).toBe(4)
    expect(ZCODE_HOST_DB_SUFFIX[0]).toBe('.zcode')
    expect(ZCODE_HOST_DB_SUFFIX[1]).toBe('cli')
    expect(ZCODE_HOST_DB_SUFFIX[2]).toBe('db')
    expect(ZCODE_HOST_DB_SUFFIX[3]).toBe('db.sqlite')
  })

  it('ZCODE_ISOLATED_DB_SEGMENTS = engines/zcode/session-db/db.sqlite 相对段', () => {
    expect(ZCODE_ISOLATED_DB_SEGMENTS.length).toBe(4)
    expect(ZCODE_ISOLATED_DB_SEGMENTS[0]).toBe('engines')
    expect(ZCODE_ISOLATED_DB_SEGMENTS[1]).toBe('zcode')
    expect(ZCODE_ISOLATED_DB_SEGMENTS[2]).toBe('session-db')
    expect(ZCODE_ISOLATED_DB_SEGMENTS[3]).toBe('db.sqlite')
  })
})
describe('② runtime 侧函数输出与 SSOT 常量 join 等价（同源引用行为范围）', () => {
  it('zcodeIsolatedDbPath(dataDir) = join(dataDir, ...ZCODE_ISOLATED_DB_SEGMENTS)', () => {
    expect(zcodeIsolatedDbPath('/data-root')).toBe(join('/data-root', ...ZCODE_ISOLATED_DB_SEGMENTS))
  })

  it('hostZcodeDbPath() = join(homedir(), ...ZCODE_HOST_DB_SUFFIX)', () => {
    expect(hostZcodeDbPath()).toBe(join(homedir(), ...ZCODE_HOST_DB_SUFFIX))
  })
})
});

// ======================================================================
// ← test/pi-protocol-contract.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-protocol-contract', () => {
  beforeEach(() => { __p4mode.value = 'd' })

// ════════════════════════════════════════════════════════════════════════
// U1: PiEvent union covers all 10 new event types
// ════════════════════════════════════════════════════════════════════════

describe('U1: PiEvent union — 10 new event types present', () => {
  it('compaction_start is assignable to PiEvent', () => {
    const e: PiEvent = { type: 'compaction_start', reason: 'manual' }
    expect(e.type).toBe('compaction_start')
  })

  it('compaction_end is assignable to PiEvent (full shape)', () => {
    const e: PiEvent = {
      type: 'compaction_end',
      reason: 'threshold',
      aborted: false,
      willRetry: true,
      errorMessage: 'oom',
    }
    expect(e.type).toBe('compaction_end')
  })

  it('auto_retry_start is assignable to PiEvent', () => {
    const e: PiEvent = {
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 500,
      errorMessage: 'timeout',
    }
    expect(e.type).toBe('auto_retry_start')
  })

  it('auto_retry_end is assignable to PiEvent', () => {
    const e: PiEvent = { type: 'auto_retry_end', success: true, attempt: 2 }
    expect(e.type).toBe('auto_retry_end')
  })

  it('thinking_level_changed is assignable to PiEvent', () => {
    const e: PiEvent = { type: 'thinking_level_changed', level: 'high' }
    expect(e.type).toBe('thinking_level_changed')
  })

  it('queue_update is assignable to PiEvent', () => {
    const e: PiEvent = {
      type: 'queue_update',
      steering: ['s1'],
      followUp: ['f1'],
    }
    expect(e.type).toBe('queue_update')
  })

  it('entry_appended is assignable to PiEvent', () => {
    const e: PiEvent = {
      type: 'entry_appended',
      entry: { id: 'e1', role: 'user' },
    }
    expect(e.type).toBe('entry_appended')
  })

  it('session_info_changed is assignable to PiEvent', () => {
    const e: PiEvent = { type: 'session_info_changed', name: 'renamed' }
    expect(e.type).toBe('session_info_changed')
  })

  it('agent_settled is assignable to PiEvent', () => {
    const e: PiEvent = { type: 'agent_settled' }
    expect(e.type).toBe('agent_settled')
  })

  it('extension_error is assignable to PiEvent', () => {
    const e: PiEvent = {
      type: 'extension_error',
      extensionPath: 'a/b.ts',
      event: 'tool_execution',
      error: 'boom',
    }
    expect(e.type).toBe('extension_error')
  })

  // Negative case: a non-existent type must NOT be assignable.
  it('rejects unknown event types at compile time', () => {
    // @ts-expect-error — 'not_a_real_type' is not a member of the PiEvent union
    const _e: PiEvent = { type: 'not_a_real_type' }
    expect(_e).toBeDefined()
  })
})
// Independent existence of the exported interfaces (so importing the names
// is valid even when used outside the union).
describe('U1: event interfaces are independently exported', () => {
  it('PiCompactionStartEvent accepts manual|threshold|overflow', () => {
    const e: PiCompactionStartEvent = { type: 'compaction_start', reason: 'overflow' }
    expect(e.reason).toBe('overflow')
  })

  it('PiCompactionEndEvent carries aborted/willRetry/errorMessage', () => {
    const e: PiCompactionEndEvent = {
      type: 'compaction_end',
      reason: 'manual',
      aborted: true,
      willRetry: false,
    }
    expect(e.aborted).toBe(true)
  })

  it('PiAutoRetryStartEvent / PiAutoRetryEndEvent shapes', () => {
    const s: PiAutoRetryStartEvent = {
      type: 'auto_retry_start', attempt: 1, maxAttempts: 2, delayMs: 100, errorMessage: 'e',
    }
    const en: PiAutoRetryEndEvent = { type: 'auto_retry_end', success: false, attempt: 1, finalError: 'x' }
    expect(s.attempt).toBe(1)
    expect(en.success).toBe(false)
  })

  it('PiThinkingLevelChangedEvent', () => {
    const e: PiThinkingLevelChangedEvent = { type: 'thinking_level_changed', level: 'xhigh' }
    expect(e.level).toBe('xhigh')
  })

  it('PiQueueUpdateEvent', () => {
    const e: PiQueueUpdateEvent = { type: 'queue_update', steering: [], followUp: [] }
    expect(e.steering).toHaveLength(0)
  })

  it('PiEntryAppendedEvent', () => {
    const e: PiEntryAppendedEvent = { type: 'entry_appended', entry: { a: 1 } }
    expect(e.entry).toEqual({ a: 1 })
  })

  it('PiSessionInfoChangedEvent accepts undefined name', () => {
    const e: PiSessionInfoChangedEvent = { type: 'session_info_changed', name: undefined }
    expect(e.name).toBeUndefined()
  })

  it('PiAgentSettledEvent', () => {
    const e: PiAgentSettledEvent = { type: 'agent_settled' }
    expect(e.type).toBe('agent_settled')
  })

  it('PiExtensionErrorEvent', () => {
    const e: PiExtensionErrorEvent = {
      type: 'extension_error', extensionPath: 'p', event: 'ev', error: 'err',
    }
    expect(e.extensionPath).toBe('p')
  })
})
// ════════════════════════════════════════════════════════════════════════
// U2: PiToolExecutionResult mirrors pi AgentToolResult
// ════════════════════════════════════════════════════════════════════════

describe('U2: PiToolExecutionResult — mirrors pi AgentToolResult', () => {
  it('accepts content with text + image blocks, plus details/addedToolNames/terminate', () => {
    const r: PiToolExecutionResult = {
      content: [
        { type: 'text', text: 'ok' },
        { type: 'image', data: 'base64==', mimeType: 'image/png' },
      ],
      details: { truncated: true },
      addedToolNames: ['newTool'],
      terminate: true,
    }
    expect(r.content).toHaveLength(2)
    expect(r.content[1]).toMatchObject({ type: 'image', mimeType: 'image/png' })
    expect(r.details).toEqual({ truncated: true })
    expect(r.addedToolNames).toEqual(['newTool'])
    expect(r.terminate).toBe(true)
  })

  it('details is required (unknown), addedToolNames/terminate optional', () => {
    const r: PiToolExecutionResult = {
      content: [{ type: 'text', text: 'plain' }],
      details: null,
    }
    expect(r.details).toBeNull()
  })
})
// ════════════════════════════════════════════════════════════════════════
// U3: PiTurnEndEvent carries message + toolResults
// ════════════════════════════════════════════════════════════════════════

describe('U3: PiTurnEndEvent — message + toolResults', () => {
  it('accepts message (role/content/usage/stopReason) + toolResults array', () => {
    const e: PiTurnEndEvent = {
      type: 'turn_end',
      message: {
        role: 'assistant',
        content: 'done',
        usage: { input: 10, output: 5, totalTokens: 15 },
        stopReason: 'end_turn',
      },
      toolResults: [
        {
          role: 'toolResult',
          toolCallId: 'tc1',
          toolName: 'bash',
          content: [{ type: 'text', text: 'out' }],
          isError: false,
        },
      ],
    }
    expect(e.message.stopReason).toBe('end_turn')
    expect(e.toolResults).toHaveLength(1)
    expect(e.toolResults[0].toolName).toBe('bash')
  })

  it('toolResults may be empty', () => {
    const e: PiTurnEndEvent = {
      type: 'turn_end',
      message: { role: 'assistant', content: 'no tools' },
      toolResults: [],
    }
    expect(e.toolResults).toEqual([])
  })
})
// ════════════════════════════════════════════════════════════════════════
// W2 contract deepening — 4 should_fix field alignments (mirror pi source)
// ════════════════════════════════════════════════════════════════════════
//
// pi-protocol.ts claims to be pi's real contract (ADR-0037), but 4 fields
// drifted from pi's canonical names/shapes. These tests pin the alignment:
//   C1: PiUsage mirrors pi Usage field names (input/output/cacheRead/cacheWrite/totalTokens)
//   C2: PiAgentEndEvent carries willRetry: boolean (pi AgentSessionEvent.agent_end)
//   C3: PiToolExecutionUpdateEvent.partialResult is unknown (pi sends `any`)
//   C4: PiToolExecutionEndEvent has NO args field (pi never sends args on end)

describe('C1: PiUsage mirrors pi Usage field names (input/output/cacheRead/cacheWrite)', () => {
  it('accepts pi canonical field names { input, output, totalTokens, cacheRead, cacheWrite }', () => {
    const u: PiUsage = {
      input: 100,
      output: 50,
      totalTokens: 150,
      cacheRead: 10,
      cacheWrite: 5,
    }
    expect(u.input).toBe(100)
    expect(u.cacheRead).toBe(10)
  })

  it('rejects taiji field name inputTokens (translation belongs in event-adapter, not the contract)', () => {
    // @ts-expect-error — PiUsage mirrors pi: field is `input`, NOT `inputTokens`
    const _u: PiUsage = { inputTokens: 100 }
    expect(_u).toBeDefined()
  })

  it('rejects taiji field name outputTokens', () => {
    // @ts-expect-error — PiUsage mirrors pi: field is `output`, NOT `outputTokens`
    const _u: PiUsage = { outputTokens: 50 }
    expect(_u).toBeDefined()
  })
})
describe('C2: PiAgentEndEvent carries willRetry (pi AgentSessionEvent.agent_end)', () => {
  it('accepts { type, messages, willRetry }', () => {
    const e: PiAgentEndEvent = {
      type: 'agent_end',
      messages: [],
      willRetry: false,
    }
    expect(e.willRetry).toBe(false)
  })

  it('willRetry is required (omitting it must fail to compile)', () => {
    // @ts-expect-error — pi always sends willRetry; it is a required field
    const _e: PiAgentEndEvent = { type: 'agent_end', messages: [] }
    expect(_e).toBeDefined()
  })
})
describe('C3: PiToolExecutionUpdateEvent.partialResult is unknown (pi sends any)', () => {
  it('accepts a string partialResult', () => {
    const e: PiToolExecutionUpdateEvent = {
      type: 'tool_execution_update',
      toolCallId: 'x',
      toolName: 'y',
      partialResult: 'working...',
    }
    expect(e.partialResult).toBe('working...')
  })

  it('accepts an object partialResult (pi may send AgentToolResult-shaped objects)', () => {
    const e: PiToolExecutionUpdateEvent = {
      type: 'tool_execution_update',
      toolCallId: 'x',
      toolName: 'y',
      partialResult: { details: { progress: 50 }, content: 'half' },
    }
    expect(e.partialResult).toEqual({ details: { progress: 50 }, content: 'half' })
  })
})
describe('C4: PiToolExecutionEndEvent has NO args field (pi never sends args on end)', () => {
  it('accepts the canonical shape without args', () => {
    const e: PiToolExecutionEndEvent = {
      type: 'tool_execution_end',
      toolCallId: 'tc1',
      toolName: 'write',
      result: { content: [{ type: 'text', text: 'ok' }], details: {} },
      isError: false,
    }
    expect(e.toolCallId).toBe('tc1')
  })

  it('rejects args field (pi types.ts:430 defines tool_execution_end WITHOUT args)', () => {
    // args is a ghost field; pi only sends args on tool_execution_start.
    // Assigning to a PiToolExecutionEndEvent-typed variable must fail type-check.
    // @ts-expect-error — 'args' does not exist on PiToolExecutionEndEvent
    const _e: PiToolExecutionEndEvent = { type: 'tool_execution_end', toolCallId: 'tc1', toolName: 'write', result: { content: [], details: {} }, isError: false, args: { path: '/x' } }
    expect(_e).toBeDefined()
  })
})
// ════════════════════════════════════════════════════════════════════════
// C5: pi 1.0.0 codemode tool_execution_end shape (codemode 设计 D4① 契约样本)
// ════════════════════════════════════════════════════════════════════════
//
// 样本来源：真机实测（taiji dev 实例 + pi 1.0.0 二进制 --mode rpc，真实 LLM 触发
// codemode 脚本并行 tools.read；RPC tool_execution_end 事件原样采集，仅替换标识符
// 与正文为脱敏占位）。信封与 C4 通用样本同构（type/toolCallId/toolName/result/
// isError），codemode 特有形状在 result 内：
//   - content 首块恒为 text：[0] 沙箱执行元信息（Script completed / Wall time）；
//     其后为脚本产物 items——本样本（并行 read 场景）恰一块脚本返回值序列化 text。
//     非恒定形状（pi execute.js content 拼装 = [header, ...items]）：image 产出场景
//     image 块追加在 text 块后（设计 §2 链路 C「text 块在前、image 块追加在后」；
//     S3 真机已验 image 块出现于 content 数组），无返回值脚本则无返回值 text 块
//   - details.calls：嵌套调用清单（D6 后置的树形展示数据源，本期无渲染消费点），
//     每项 { id: "<toolCallId>/<序号>", name, args: JSON 字符串, status, durationMs }
// 嵌套子调用自身的事件带 parentToolCallId 且不落 transcript（D4 过滤判据的
// 协议依据），不会以独立 tool_execution_end 形态出现在该契约范围上。

describe('C5: pi 1.0.0 codemode tool_execution_end shape (real-device sample)', () => {
  const CODEMODE_END_SAMPLE: PiToolExecutionEndEvent = {
    type: 'tool_execution_end',
    toolCallId: 'call_codemode_sample_0001',
    toolName: 'codemode',
    result: {
      content: [
        { type: 'text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
        { type: 'text', text: '[{"file":"a.txt","lines":5},{"file":"a1.log","lines":7}]' },
      ],
      details: {
        calls: [
          {
            id: 'call_codemode_sample_0001/1',
            name: 'read',
            args: '{"path":"a.txt","offset":null,"limit":null}',
            status: 'ok',
            durationMs: 14.27,
          },
          {
            id: 'call_codemode_sample_0001/2',
            name: 'read',
            args: '{"path":"a1.log","offset":null,"limit":null}',
            status: 'ok',
            durationMs: 4.7,
          },
        ],
      },
    },
    isError: false,
  }

  it('envelope is assignable to PiToolExecutionEndEvent (same fields as C4 canonical)', () => {
    const e: PiToolExecutionEndEvent = CODEMODE_END_SAMPLE
    expect(e.type).toBe('tool_execution_end')
    expect(e.toolName).toBe('codemode')
    expect(e.isError).toBe(false)
  })

  it('result.content is two text blocks (sandbox meta + serialized return value)', () => {
    const content = CODEMODE_END_SAMPLE.result.content
    expect(content).toHaveLength(2)
    expect(content.every((c) => c.type === 'text')).toBe(true)
    expect((content[0] as { type: 'text'; text: string }).text).toMatch(/^Script completed/)
  })

  it('result.details.calls pins the nested-call list shape (D6 deferred data source)', () => {
    const details = CODEMODE_END_SAMPLE.result.details as {
      calls: { id: string; name: string; args: string; status: string; durationMs: number }[]
    }
    expect(details.calls).toHaveLength(2)
    for (const call of details.calls) {
      expect(call.id).toMatch(/^call_codemode_sample_0001\/\d+$/)
      expect(typeof call.name).toBe('string')
      expect(typeof call.args).toBe('string') // JSON-serialized arguments, not an object
      expect(call.status).toBe('ok')
      expect(typeof call.durationMs).toBe('number')
    }
    expect(() => JSON.parse(details.calls[0].args)).not.toThrow()
  })
})
});

// ======================================================================
// ← test/file-lock-parity.test.ts
// ======================================================================

let tmpDir_d_m2: string


// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('file-lock-parity', () => {
  beforeEach(() => { __p4mode.value = 'd' })

beforeEach(async () => {
  tmpDir_d_m2 = await mkdtemp_z2(join(tmpdir(), 'file-lock-parity-'))
})
afterEach(async () => {
  await rm_z2(tmpDir_d_m2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

  it('两侧共用同一 lockfile：一侧持锁时另一侧 fail-fast，释放后可获取', () => {
    const target = join(tmpDir_d_m2, 'parity-target.json')
    const events: string[] = []

    withFileLockSync(target, () => {
      events.push('runtime-critical')
      // runtime 持锁期间，extension 侧取同一把锁：压缩预算快速验证 fail-fast
      //（抛 ELOCKED 而非静默拿到——证明两侧 lockfile 路径推导一致，互斥真实成立）
      expect(() =>
        extWithFileLockSync(target, () => events.push('ext-in-runtime-critical')),
      ).toThrow()
      expect(events).toEqual(['runtime-critical'])
    })

    // runtime 释放后 extension 立即可获取（无 stale 夺取冲突）
    extWithFileLockSync(target, () => events.push('ext-after-release'))
    expect(events).toEqual(['runtime-critical', 'ext-after-release'])
  })
})


// ======================================================================
// ← test/runtime-wiring.test.ts
// ======================================================================

// ── mock helpers（参照 message-bus.test.ts + session-service.test.ts 范式）──────

/**
 * 创建 mock MessageBus：所有方法 vi.fn，便于断言调用次数与参数。
 * 不引入真实 MessageBus 实现（本 wave 测接线，bus 核心由 bus-core wave 覆盖）。
 */
function createMockMessageBus(): MessageBus {
  return {
    publish: vi.fn(),
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    unsubscribeAll: vi.fn(),
    clearSession: vi.fn(),
  } as unknown as MessageBus
}


/** 创建 mock BusClient（ws 适配器契约）。readyState 默认 1（OPEN）。 */
function createMockWs(readyState: number = 1): BusClient & { sent: string[] } {
  const sent: string[] = []
  return { readyState, send: (data: string) => { sent.push(data) }, sent }
}


/**
 * 创建 mock IProcessManager（SessionService 构造依赖）。
 * 仅 stub 构造函数用到的 onSessionExit（进程退出回调注册）+ getClient（fetchAndBroadcastCommands 用）。
 * 与 session-service.test.ts 的 pm 桩对齐（本 wave 不测 pi 交互，pm 仅满足构造时序）。
 */
function createMockPm(overrides: Partial<{ getClient: ReturnType<typeof vi.fn> }> = {}) {
  return {
    onSessionExit: vi.fn(),
    getClient: overrides.getClient ?? vi.fn(() => undefined),
  }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('runtime-wiring', () => {
  beforeEach(() => { __p4mode.value = 'd' })

// ───────────────────────────────────────────────────────────────────
// TC1 / TC2：session-service send 回调双写
// ───────────────────────────────────────────────────────────────────

describe('wave:runtime-wiring · TC1/TC2 session-service send 回调双写', () => {
  /**
   * 验证 initializeManagedSession 的内联 send 闭包接线：session 级消息（带 sessionId payload）
   * 双写走 bus.publish + broker.broadcast；全局消息（无 sessionId）只走 broker.broadcast。
   *
   * send 闭包是 initializeManagedSession 内联的，经 adapterFactory 第 2 参数透传。
   * 测试侧用捕获型 adapterFactory 拿到 send 闭包，再分别传入 session 级 / 全局消息断言路由。
   * mock client.getCommands reject 让 fetchAndBroadcastCommands catch no-op（避免 bus.publish 噪音）。
   */
  let messageBus: MessageBus
  let broker: { broadcast: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn>; sendError: ReturnType<typeof vi.fn> }

  beforeEach(() => {
    messageBus = createMockMessageBus()
    broker = { broadcast: vi.fn(), send: vi.fn(), sendError: vi.fn() }
  })

  /** 构造 SessionService + 注入 messageBus（可选），经 initializeManagedSession 触发并捕获 send 闭包。 */
  async function captureSend(injectBus: boolean): Promise<{ send: (msg: ServerMessage) => void; svc: SessionService }> {
    let captured: ((msg: ServerMessage) => void) | null = null
    const captureAdapterFactory = (_sid: string, send: (msg: ServerMessage) => void) => {
      captured = send
      return { attach: vi.fn(), detach: vi.fn() }
    }
    const pm = createMockPm()
    const fakeClient = {
      getState: vi.fn().mockResolvedValue({ sessionId: 'pi-x', sessionFile: '/fake/x.jsonl' }),
      getCommands: vi.fn().mockRejectedValue(new Error('mock: skip fetchAndBroadcast')),
    }
    vi.mocked(pm.getClient).mockReturnValue(fakeClient as never)
    // configStore 桩：getDefaultModel 返 undefined（modelId 留空，本测试不关注模型字段）。
    const configStore = { getDefaultModel: vi.fn(() => undefined) }
    const svc = new SessionService(
      pm as never, broker as never,
      captureAdapterFactory as never,
      '/tmp', {} as never, configStore as never, {} as never,
      { readGitInfo: () => undefined, pruneStaleCache: () => {} } as never, {} as never,
    )
    if (injectBus) svc.setMessageBus(messageBus)
    await (svc as unknown as { initializeManagedSession: (id: string, client: unknown, cwd: string, label: string) => Promise<unknown> })
      .initializeManagedSession('s1', fakeClient, '/tmp', 'test')
    if (!captured) throw new Error('send callback was not captured')
    return { send: captured, svc }
  }

  it('TC1: session 级消息（带 sessionId payload）单通道——只 bus.publish，broker.broadcast 不再被调', async () => {
    const { send } = await captureSend(true)
    // 清空 fetchAndBroadcastCommands 阶段的 broker.broadcast 调用记录（避免噪音）
    broker.broadcast.mockClear()
    vi.mocked(messageBus.publish).mockClear()

    const msg: ServerMessage = { type: 'message.text_delta', payload: { sessionId: 's1', delta: 'hello' } }
    send(msg)
    // session 级：bus.publish 被调（'s1', msg），恰好一次（D1-2 单通道）
    expect(messageBus.publish).toHaveBeenCalledTimes(1)
    expect(messageBus.publish).toHaveBeenCalledWith('s1', msg)
    // wave:perf-w09（D1-2）：broadcast 路径已删——盲广播不再发生
    expect(broker.broadcast).not.toHaveBeenCalled()
  })

  it('TC2: 全局消息（无 sessionId payload）只走 broker.broadcast，不经 bus', async () => {
    const { send } = await captureSend(true)
    broker.broadcast.mockClear()
    vi.mocked(messageBus.publish).mockClear()

    const msg: ServerMessage = { type: 'config.sessions', payload: { groups: [] } }
    send(msg)
    // 全局消息：bus.publish 未被调
    expect(messageBus.publish).not.toHaveBeenCalled()
    // broker.broadcast 被调（盲广播保留）
    expect(broker.broadcast).toHaveBeenCalledTimes(1)
    expect(broker.broadcast).toHaveBeenCalledWith(msg)
  })

  it('未注入 messageBus 时（nullable）session 级消息不抛错（publish no-op，broker 也不走）', async () => {
    const { send } = await captureSend(false)
    broker.broadcast.mockClear()

    const msg: ServerMessage = { type: 'message.text_delta', payload: { sessionId: 's1' } }
    // wave:perf-w09（D1-2）：bus 未注入时 this.messageBus?.publish 静默 no-op——不抛错；
    // sid 存在故不走 broker 兜底分支（else 只接无 sid 消息）。组合根恒注入 bus，此为防御语义。
    expect(() => send(msg)).not.toThrow()
    expect(broker.broadcast).not.toHaveBeenCalled()
    expect(messageBus.publish).not.toHaveBeenCalled()
  })
})
// ───────────────────────────────────────────────────────────────────
// TC3 / TC4 / TC5：session-message-handler subscribe/unsubscribe RPC
// ───────────────────────────────────────────────────────────────────

describe('wave:runtime-wiring · TC3/TC4/TC5 session.subscribe/unsubscribe RPC', () => {
  /** 构造 SessionMessageHandler + mock ctx，返回 handler + 捕获 reply 的工具。 */
  function createHandlerWithMocks(busOverride?: Partial<MessageBus>) {
    const messageBus = { ...createMockMessageBus(), ...busOverride } as MessageBus
    const reply = vi.fn()
    const sendError = vi.fn()
    const ctx: SessionHandlerContext = {
      send: vi.fn(),
      reply,
      sendError,
      sessionService: {} as never,
      messageBus,
      nextPushId: () => 'push_test',
      notifySessionChanged: vi.fn(),
    notifySessionRemoved: vi.fn(),
    notifySessionsRemoved: vi.fn(),
      broadcast: vi.fn(),
      invalidatePendingUiRequests: vi.fn(),
    }
    const handler = new SessionMessageHandler(ctx)
    return { handler, ctx, reply, sendError, messageBus }
  }

  it('TC3: session.subscribe 调 bus.subscribe + reply { snapshot, stateSnapshot, lastSeq, gap:false }', async () => {
    const snapshot = [{ type: 'pong', seq: 1, payload: {} }, { type: 'pong', seq: 2, payload: {} }] as ServerMessage[]
    const stateSnapshot = [{ type: 'session.commands', seq: 1, payload: { sessionId: 's1', commands: [] } }] as ServerMessage[]
    const { handler, reply, messageBus } = createHandlerWithMocks({
      subscribe: vi.fn(() => ({ snapshot: [...snapshot], stateSnapshot: [...stateSnapshot], lastSeq: 2 })),
    })
    const ws = createMockWs()
    const msg = { type: 'session.subscribe', id: 'rpc-1', payload: { sessionId: 's1' } } as unknown as ClientMessage
    await handler.handleSessionMessage(msg, ws as never)

    expect(messageBus.subscribe).toHaveBeenCalledTimes(1)
    expect(messageBus.subscribe).toHaveBeenCalledWith('s1', ws)
    expect(reply).toHaveBeenCalledWith(ws, 'rpc-1', 'session.subscribe', expect.objectContaining({ snapshot, stateSnapshot, lastSeq: 2, gap: false }))
  })

  it('TC4: session.subscribe 带 fromSeq 增量过滤（fromSeq=1, oldestSeq=1 → 无 gap，过滤 seq>1；stateSnapshot 不受影响）', async () => {
    // ring 中有 seq 1,2,3；fromSeq=1 表示已处理到 1，应返 seq>1 的 [2,3]，gap=false
    const snapshot = [
      { type: 'pong', seq: 1, payload: {} },
      { type: 'pong', seq: 2, payload: {} },
      { type: 'pong', seq: 3, payload: {} },
    ] as ServerMessage[]
    const stateSnapshot = [{ type: 'context.update', seq: 1, payload: { sessionId: 's1', usagePercent: 50 } }] as ServerMessage[]
    const { handler, reply } = createHandlerWithMocks({
      subscribe: vi.fn(() => ({ snapshot: [...snapshot], stateSnapshot: [...stateSnapshot], lastSeq: 3 })),
    })
    const ws = createMockWs()
    const msg = { type: 'session.subscribe', id: 'rpc-2', payload: { sessionId: 's1', fromSeq: 1 } } as unknown as ClientMessage
    await handler.handleSessionMessage(msg, ws as never)

    // 过滤后 snapshot 只含 seq>1；stateSnapshot 是 last-value 不受 fromSeq 影响
    const replyCall = reply.mock.calls[0]
    expect(replyCall[0]).toBe(ws)
    expect(replyCall[1]).toBe('rpc-2')
    expect(replyCall[2]).toBe('session.subscribe')
    const payload = replyCall[3] as { snapshot: ServerMessage[]; stateSnapshot: ServerMessage[]; lastSeq: number; gap: boolean }
    expect(payload.gap).toBe(false)
    expect(payload.lastSeq).toBe(3)
    expect(payload.snapshot.map(m => m.seq)).toEqual([2, 3])
    // stateSnapshot 全量透传（不被 fromSeq 过滤）
    expect(payload.stateSnapshot).toEqual(stateSnapshot)
  })

  it('TC4: session.subscribe fromSeq < oldestSeq（gap 检测，返全量 + gap:true）', async () => {
    // ring 最旧 seq=1，fromSeq=0 < 1 → 旧消息已被淘汰，gap=true 返全量
    const snapshot = [
      { type: 'pong', seq: 1, payload: {} },
      { type: 'pong', seq: 2, payload: {} },
    ] as ServerMessage[]
    const { handler, reply } = createHandlerWithMocks({
      subscribe: vi.fn(() => ({ snapshot: [...snapshot], stateSnapshot: [], lastSeq: 2 })),
    })
    const ws = createMockWs()
    const msg = { type: 'session.subscribe', id: 'rpc-3', payload: { sessionId: 's1', fromSeq: 0 } } as unknown as ClientMessage
    await handler.handleSessionMessage(msg, ws as never)

    const payload = reply.mock.calls[0][3] as { snapshot: ServerMessage[]; stateSnapshot: ServerMessage[]; lastSeq: number; gap: boolean }
    expect(payload.gap).toBe(true)
    // 全量返（不过滤）
    expect(payload.snapshot.map(m => m.seq)).toEqual([1, 2])
    expect(payload.stateSnapshot).toEqual([])
  })

  it('TC4 边界：bus.subscribe 返空 snapshot + fromSeq=0 → gap=false（无旧消息可淘汰）', async () => {
    // 空 ring：oldestSeq=0（snapshot[0]?.seq ?? 0），fromSeq=0 不 < 0，gap=false
    const { handler, reply } = createHandlerWithMocks({
      subscribe: vi.fn(() => ({ snapshot: [], stateSnapshot: [], lastSeq: 0 })),
    })
    const ws = createMockWs()
    const msg = { type: 'session.subscribe', id: 'rpc-4', payload: { sessionId: 's1', fromSeq: 0 } } as unknown as ClientMessage
    await handler.handleSessionMessage(msg, ws as never)
    const payload = reply.mock.calls[0][3] as { snapshot: ServerMessage[]; stateSnapshot: ServerMessage[]; gap: boolean }
    expect(payload.gap).toBe(false)
    expect(payload.snapshot).toEqual([])
    expect(payload.stateSnapshot).toEqual([])
  })

  it('TC5: session.unsubscribe 调 bus.unsubscribe + reply message.status ack', async () => {
    const { handler, reply, messageBus } = createHandlerWithMocks()
    const ws = createMockWs()
    const msg = { type: 'session.unsubscribe', id: 'rpc-5', payload: { sessionId: 's1' } } as unknown as ClientMessage
    await handler.handleSessionMessage(msg, ws as never)

    expect(messageBus.unsubscribe).toHaveBeenCalledTimes(1)
    expect(messageBus.unsubscribe).toHaveBeenCalledWith('s1', ws)
    // ack 型：reply 'message.status'（ReplyPayloadMap 已定 void//reply message.status）
    expect(reply).toHaveBeenCalledWith(ws, 'rpc-5', 'message.status', { sessionId: 's1', status: 'unsubscribed' })
  })

  it('TC3 边界：messageBus 未注入时 session.subscribe 报 subscribe_unsupported', async () => {
    // 构造一个 ctx 不含 messageBus（模拟组合根未注入——理论不可达，防御性测）
    const reply = vi.fn()
    const sendError = vi.fn()
    const ctx = {
      send: vi.fn(), reply, sendError,
      sessionService: {} as never,
      nextPushId: () => 'push_test',
      notifySessionChanged: vi.fn(),
    notifySessionRemoved: vi.fn(),
    notifySessionsRemoved: vi.fn(),
      broadcast: vi.fn(),
      // messageBus 故意不注入
    } as unknown as SessionHandlerContext
    const handler = new SessionMessageHandler(ctx)
    const ws = createMockWs()
    const msg = { type: 'session.subscribe', id: 'rpc-6', payload: { sessionId: 's1' } } as unknown as ClientMessage
    await handler.handleSessionMessage(msg, ws as never)
    expect(sendError).toHaveBeenCalledWith(ws, 'subscribe_unsupported', 'message bus not available', 'rpc-6', { sessionId: 's1' })
  })
})
// ───────────────────────────────────────────────────────────────────
// TC6：ConnectionManager.onClose → bus.unsubscribeAll
// ───────────────────────────────────────────────────────────────────

describe('wave:runtime-wiring · TC6 ConnectionManager.onClose → bus.unsubscribeAll', () => {
  it('ws close 时调 onDisconnect 回调（server 注入 bus.unsubscribeAll）', async () => {
    const messageBus = createMockMessageBus()
    // 用真实 ConnectionManager + 注入 onDisconnect 回调（模拟 server.ts 的接线）
    // 选一个空闲端口避免冲突；start 后模拟 ws close。
    const conn = new ConnectionManager(0, {
      onConnect: () => {},
      onMessage: vi.fn(),
      sendError: vi.fn(),
      onDisconnect: (ws) => messageBus.unsubscribeAll(ws as unknown as BusClient),
    }, 'test-ws-token-wiring')
    await conn.start()
    // 直接从 clients 池取一个 ws 模拟 close 事件（clients 是 readonly Set，handleConnection 时 add）。
    // 由于无法轻易构造真实 ws 进 connection 回调，改为验证 onDisconnect 回调本身接线正确：
    const fakeWs = createMockWs()
    // 手动触发 onDisconnect（验证回调调 bus.unsubscribeAll）
    ;(conn as unknown as { callbacks: { onDisconnect?: (ws: unknown) => void } }).callbacks.onDisconnect?.(fakeWs)
    expect(messageBus.unsubscribeAll).toHaveBeenCalledTimes(1)
    expect(messageBus.unsubscribeAll).toHaveBeenCalledWith(fakeWs)
    await conn.stop()
  })

  it('onDisconnect 可选（未注入时不抛错，向后兼容）', async () => {
    // 不注入 onDisconnect——旧 ConnectionCallbacks 形状仍合法
    const conn = new ConnectionManager(0, {
      onConnect: () => {},
      onMessage: vi.fn(),
      sendError: vi.fn(),
    }, 'test-ws-token-wiring')
    await conn.start()
    expect(() => {
      ;(conn as unknown as { callbacks: { onDisconnect?: (ws: unknown) => void } }).callbacks.onDisconnect?.(createMockWs())
    }).not.toThrow()
    await conn.stop()
  })
})
// ───────────────────────────────────────────────────────────────────
// TC7：session-service removeSessionEntry → bus.clearSession
// ───────────────────────────────────────────────────────────────────

describe('wave:runtime-wiring · TC7 removeSessionEntry → bus.clearSession', () => {
  it('removeSessionEntry 调 bus.clearSession(sessionId)', () => {
    const messageBus = createMockMessageBus()
    const service = new SessionService(
      createMockPm() as never, { broadcast: vi.fn(), send: vi.fn(), sendError: vi.fn() } as never,
      () => ({ attach: vi.fn(), detach: vi.fn() }) as never,
      '/tmp', {} as never, {} as never, {} as never,
      { readGitInfo: () => undefined, pruneStaleCache: () => {} } as never, {} as never,
    )
    service.setMessageBus(messageBus)
    // removeSessionEntry 是内部协议公开方法（lifecycle/dispatcher 窄接口共享声明）
    service.removeSessionEntry('s-destroy')
    expect(messageBus.clearSession).toHaveBeenCalledTimes(1)
    expect(messageBus.clearSession).toHaveBeenCalledWith('s-destroy')
  })

  it('未注入 messageBus 时 removeSessionEntry 仍正常（nullable no-op，不抛错）', () => {
    const service = new SessionService(
      createMockPm() as never, { broadcast: vi.fn(), send: vi.fn(), sendError: vi.fn() } as never,
      () => ({ attach: vi.fn(), detach: vi.fn() }) as never,
      '/tmp', {} as never, {} as never, {} as never,
      { readGitInfo: () => undefined, pruneStaleCache: () => {} } as never, {} as never,
    )
    // 不调 setMessageBus
    expect(() => service.removeSessionEntry('s-x')).not.toThrow()
  })
})
// ───────────────────────────────────────────────────────────────────
// TC8：session.commands 发布单通道（W12 起激活发布 = 播种 fetch 快照挂钩，仍只走 bus.publish）
// ───────────────────────────────────────────────────────────────────

describe('wave:runtime-wiring · TC8 session.commands 激活发布（W12 快照挂钩）', () => {
  it('播种 fetch → 快照应用挂钩发布 session.commands，只调 bus.publish(sessionId, msg)，broker.broadcast 不再被调', async () => {
    const messageBus = createMockMessageBus()
    const broadcast = vi.fn()
    // 构造 SessionService + mock pm.getClient 返回带 getCommands 的 client
    const commands = [{ name: 'cmd1', source: 'extension' }]
    const fakeClient = { getCommands: vi.fn().mockResolvedValue(commands) }
    const pm = createMockPm({ getClient: vi.fn().mockReturnValue(fakeClient) })
    const service = new SessionService(
      pm as never,
      { broadcast, send: vi.fn(), sendError: vi.fn() } as never,
      () => ({ attach: vi.fn(), detach: vi.fn() }) as never,
      '/tmp', {} as never, { getDefaultModel: () => undefined } as never, {} as never,
      { readGitInfo: () => undefined, pruneStaleCache: () => {} } as never, {} as never,
    )
    service.setMessageBus(messageBus)
    // publish 事件钩子：收到 session.commands 帧即 resolve（快照应用 onApplied 同步发布）
    let resolveCommandsPublished!: () => void
    const commandsPublished = new Promise<void>((resolve) => { resolveCommandsPublished = resolve })
    vi.mocked(messageBus.publish).mockImplementation((_sessionId, msg) => {
      if ((msg as { type?: string }).type === 'session.commands') resolveCommandsPublished()
    })

    // W12：旧 fetchAndBroadcastCommands（RPC 直连 publish）已删——激活发布 = initializeManagedSession
    // 注册播种 refetch → commands 快照应用 → onApplied 挂钩同步发布 session.commands。
    await service.initializeManagedSession('s-cmd', { getCommands: fakeClient.getCommands } as never, '/tmp', 't')
    // 等待条件必须是 commands 帧本身而非「任意 publish」：registerSession 现含 occupancy idle
    // 宣告帧（Gate B V6b 修复），任意帧出现 ≠ 播种链完成。
    await commandsPublished

    // session.commands 单通道（wave:perf-w09 D1-2）：只 bus.publish，broadcast 路径已删。
    // payload 数据源 = commands 实例快照（W12），值与 mock RPC 返回逐字段一致。
    //（publish 总数可能含 modelId/thinkingLevel 播种失败后的 state_changed 兜底帧——
    // fakeClient 无 getState，与本用例的 commands 通道断言无关，按 type 过滤。）
    const cmdPublishes = vi.mocked(messageBus.publish).mock.calls.filter((c) => c[1].type === 'session.commands')
    expect(cmdPublishes).toHaveLength(1)
    const publishCall = cmdPublishes[0]
    expect(publishCall[0]).toBe('s-cmd')
    expect(publishCall[1]).toMatchObject({ type: 'session.commands', payload: { sessionId: 's-cmd', commands } })

    // broadcast 不再被调（session 级推送单通道）。注：registerSession 汇聚点原
    // session.surfaces 全局帧（W4a 判别器通道）已随 W4b 收编按协议收缩删除——
    // 抑制类判别改读 session.list {surface:'btw'} 拉取缓存（设计 §5-W4b 四步之③）。
    expect(broadcast.mock.calls).toEqual([])
  })
})
// ───────────────────────────────────────────────────────────────────
// TC9：ClientMessageMap subscribe/unsubscribe payload 形状（编译期 + 运行时）
// ───────────────────────────────────────────────────────────────────

describe('wave:runtime-wiring · TC9 ClientMessageMap subscribe/unsubscribe payload', () => {
  it('session.subscribe ClientMessage 带 fromSeq 可构造（payload 形状正确）', () => {
    const msg: Extract<ClientMessage, { type: 'session.subscribe' }> = {
      type: 'session.subscribe',
      id: 'rpc-1',
      payload: { sessionId: 's1', fromSeq: 5 },
    }
    expect(msg.type).toBe('session.subscribe')
    expect(msg.payload.sessionId).toBe('s1')
    expect(msg.payload.fromSeq).toBe(5)
  })

  it('session.subscribe ClientMessage 不带 fromSeq 也合法（fromSeq 可选）', () => {
    const msg: Extract<ClientMessage, { type: 'session.subscribe' }> = {
      type: 'session.subscribe',
      id: 'rpc-2',
      payload: { sessionId: 's1' },
    }
    expect(msg.payload.fromSeq).toBeUndefined()
  })

  it('session.unsubscribe ClientMessage payload 形状正确', () => {
    const msg: Extract<ClientMessage, { type: 'session.unsubscribe' }> = {
      type: 'session.unsubscribe',
      id: 'rpc-3',
      payload: { sessionId: 's1' },
    }
    expect(msg.type).toBe('session.unsubscribe')
    expect(msg.payload.sessionId).toBe('s1')
  })
})
// ───────────────────────────────────────────────────────────────────
// M2c：D3 组合根接线（index.ts / pi-provider-store.ts 源码级断言）
//
// index.ts 不可 import（模块顶层 `main().catch(...)` 即执行，会起真实进程/监听端口），
// 故组合根装配接线只能做源码级断言；它与行为断言互补——行为断言证明「消费点注入后生效」，
// 本组证明「组合根/传输层真的把 resolver 传到了那些消费点」，以及装配序（init 先于任何
// findValidDefaultModel 触发点）。pi-provider-store 的 readAuthCredentials 已删除，
// 此处同时锁定该裸读不会回归。
// ───────────────────────────────────────────────────────────────────
describe('M2c: 组合根 providerCredentialResolver 装配接线（源码级 + quota 近端到端）', () => {
  const readSource = (relPath: string): string =>
    readFileSync(fileURLToPath(new URL(relPath, import.meta.url)), 'utf-8')

  const indexSource = readSource('../../../index.ts')
  const providerStoreSource = readSource('../pi-provider-store.ts')

  it('index.ts 装配 ProviderCredentialResolver 三依赖（authService / authStorage / configStore）', () => {
    const idx = indexSource.indexOf('new ProviderCredentialResolver({')
    expect(idx).toBeGreaterThan(-1)
    const block = indexSource.slice(idx, indexSource.indexOf('})', idx))
    expect(block).toContain('authService')
    expect(block).toContain('authStorage')
    expect(block).toContain('configStore')
  })

  it('装配序：init 注入先于任何 findValidDefaultModel 触发点（服务构造 / server.start / 后台初始化）', () => {
    const initIdx = indexSource.indexOf('initProviderCredentialResolver(providerCredentialResolver)')
    expect(initIdx).toBeGreaterThan(-1)
    for (const later of [
      'new ConfigService(',
      'new SessionService(',
      'new AuthService(',
      'new QuotaService(',
      'await server.start()',
      'runStartupBackgroundInit(',
    ]) {
      const laterIdx = indexSource.indexOf(later)
      expect(laterIdx, `index.ts 缺少 ${later}`).toBeGreaterThan(-1)
      expect(initIdx, `init 必须早于 ${later}`).toBeLessThan(laterIdx)
    }
  })

  it('三处消费点装配均收到 resolver：ConfigService 构造 / QuotaService options / server.setServices optional', () => {
    // ① ConfigService：组合根第 6 参
    const configLine = indexSource.split('\n').find(l => l.includes('new ConfigService('))
    expect(configLine).toContain('providerCredentialResolver')

    // ② QuotaService options
    const quotaStart = indexSource.indexOf('new QuotaService({')
    expect(quotaStart).toBeGreaterThan(-1)
    expect(indexSource.slice(quotaStart, indexSource.indexOf('const tServicesReady', quotaStart))).toContain('providerCredentialResolver')

    // ③ server.setServices optional 对象（链 2 经此进 SettingsMessageHandler ctx）
    const setServicesStart = indexSource.indexOf('server.setServices(')
    expect(setServicesStart).toBeGreaterThan(-1)
    expect(indexSource.slice(setServicesStart, indexSource.indexOf('// Graceful shutdown', setServicesStart))).toContain('providerCredentialResolver')
  })

  it('D-21 端口化：组合根构造 ModelConnectionTester 经 server.setServices 注入，transport 零 infra value import', () => {
    // ① 组合根构造（组合根允许 value import infra 实现）
    expect(indexSource).toContain('new ModelConnectionTester()')
    // ② server.setServices optional 对象入参（经此进 SettingsMessageHandler ctx）
    const setServicesStart = indexSource.indexOf('server.setServices(')
    expect(setServicesStart).toBeGreaterThan(-1)
    expect(indexSource.slice(setServicesStart, indexSource.indexOf('// Graceful shutdown', setServicesStart))).toContain('connectionTester')
    // ③ transport 关闭 M3a 让步：不再 value import infra 的 tester 实现
    const handlerSource = readSource('../../../transport/settings-message-handler.ts')
    expect(handlerSource).not.toMatch(/import\s+\{\s*ModelConnectionTester\s*\}/)
    expect(handlerSource).toContain("from '../services/ports/model-connection-tester.js'")
  })

  it('clearApiKey（I9 清理②）接到纯删键实现 clearProviderApiKey', () => {
    expect(indexSource).toContain('clearApiKey: clearProviderApiKey')
  })

  it('链 3 私有裸读 readAuthCredentials 已不存在（防回归：不得再出现裸读 auth.json）', () => {
    expect(providerStoreSource).not.toContain('readAuthCredentials')
    // 消费点改经注入的 resolver：单 provider 判定用 sync 布尔版 + 候选遍历用批量版（消除 N+1）
    // RT-3#5：消费点经 credentialResolverOrWarn（未注入一次性 warn 显形；返回注入的 resolver，语义不变）
    expect(providerStoreSource).toContain("credentialResolverOrWarn('adjudicateCatalogOnlyDefault')?.hasProviderCredential(")
    expect(providerStoreSource).toContain("credentialResolverOrWarn('pickCredentialBackedCatalogProvider')?.listCredentialBackedProviderIds(")
  })

  it('QuotaService 消费点（生产装配形态）：api-key 凭据经注入 resolver 解析并真实用于请求', async () => {
    // 近端到端：按组合根 index.ts 的装配形态构造真实 ProviderCredentialResolver
    // （auth.json 经真实 AuthStorage）+ 真实 QuotaService，驱动 refresh 走 getCredential 链。
    const quotaDir = mkdtempSync(join(tmpdir(), 'm2c-quota-'))
    const authPath = join(quotaDir, 'auth.json')
    writeFileSync(authPath, JSON.stringify({ 'zai-coding-cn': { type: 'api_key', key: 'k-from-auth-json' } }))
    const authStorage = new AuthStorage(authPath)
    // 生产形态：resolver 的 auth.json 明文路径经 AuthService.getCredential（index.ts 同款装配）
    const authService = new AuthService({
      authStorage,
      // 写通道替身 = 直写 authStorage.set（本测试不涉实例占用守卫）
      credentialWriter: {
        saveCredential: (providerId: string, credential: import('../../../services/auth/auth-storage.js').Credential) =>
          authStorage.set(providerId, credential),
      },
      getOAuthConfig: () => undefined,
      broadcast: () => {},
      nextPushId: () => '1',
      clearApiKey: () => {},
    })
    const resolver = new ProviderCredentialResolver({
      authService,
      authStorage,
      configStore: { readModels: () => ({ providers: {} }), getProviderConfig: () => undefined } as never,
    })
    const resolveSpy = vi.spyOn(resolver, 'resolveProviderCredential')
    const extrasStore = new TaijiProviderStore(join(quotaDir, 'config', 'providers.json'))
    await extrasStore.modify('zai-coding-cn', () => ({ quota: { fetcher: 'zhipu', enabled: true } }))
    const fetchMock = vi.fn(async (_url: string, _init: { headers: Record<string, string> }) =>
      new Response(JSON.stringify({
        success: true,
        data: { level: 'Max', limits: [{ type: 'TOKENS_LIMIT', percentage: 40 }] },
      }), { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const svc = new QuotaService({
        dataDir: quotaDir,
        providerExtrasStore: extrasStore,
        getProviderInfo: (id) => (id === 'zai-coding-cn' ? { name: id, quota: { fetcher: 'zhipu' } } : undefined),
        providerCredentialResolver: resolver,
      })

      await svc.refresh('zai-coding-cn')

      // 凭据链经 resolver（而非旧内联 auth.json/models.json 链）
      expect(resolveSpy).toHaveBeenCalledWith('zai-coding-cn')
      // 且解析出的 key 真实进入请求头（zhipu 裸 authorization，无 Bearer 前缀）
      expect(new Headers(fetchMock.mock.calls[0]![1].headers).get('authorization')).toBe('k-from-auth-json')
    } finally {
      vi.unstubAllGlobals()
      rmSync(quotaDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
});

// ======================================================================
// ← test/scoped-model-e9.test.ts
// ======================================================================

// ── mock 工厂（复用 model-service.test.ts 模式）──────────────────

function makeMockSessionService(): ISessionService {
  return {
    switchModel: vi.fn(async () => 's1'),
    setThinkingLevel: vi.fn(async () => undefined),
    setThinkingLevelCache: vi.fn(),
    getSummary: vi.fn(() => undefined),
    getInputTokens: vi.fn((): number => 0),
    applyContextUpdate: vi.fn(),
    getUsagePercent: vi.fn((): number => 0),
  } as unknown as ISessionService
}


function makeMockConfigService(overrides: Partial<IConfigService> = {}): IConfigService {
  return {
    listProviders: vi.fn(() => []),
    setDefaultModel: vi.fn(),
    getDefaultModel: vi.fn(() => null),
    getScopedModels: vi.fn(() => []),
    ...overrides,
  } as unknown as IConfigService
}


function makeMockBroker(): IMessageBroker {
  return { broadcast: vi.fn() } as unknown as IMessageBroker
}


function makeMockModelSource(): IModelSource {
  return { discoverFromApi: vi.fn(async () => []) }
}


function makeProvider(id: string, name: string, modelIds: string[], enabled = true): ProviderInfo {
  return {
    id: id as ProviderId,
    name,
    apiKeySet: true,
    status: 'connected',
    enabled,
    models: modelIds.map(mid => ({ id: mid, name: mid })),
  }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('scoped-model-e9', () => {
  beforeEach(() => { __p4mode.value = 'd' })

// ── R3 / E9 测试 ────────────────────────────────────────────────
// R3 为 root unit 验收 id（词边界命中外层 describe），E9 为 sm-e2e 子 unit 验收 id
//（-t "E9" 过滤内层 describe）。两层共存互不干扰。

describe('R3: aggregateModels scoped 行为锁定', () => {
describe('E9: aggregateModels scoped 行为锁定', () => {
  it('E9-1 scopedModels 非空 → 只输出白名单内模型且保序', () => {
    const providers: ProviderInfo[] = [
      makeProvider('openai', 'OpenAI', ['gpt-4', 'gpt-3.5-turbo', 'o1']),
      makeProvider('anthropic', 'Anthropic', ['claude-opus', 'claude-sonnet']),
    ]
    const configService = makeMockConfigService({
      getScopedModels: vi.fn(() => ['anthropic/claude-opus', 'openai/gpt-4', 'openai/o1']),
    })
    const svc = new ModelService(makeMockModelSource())
    svc.setServices(makeMockSessionService(), configService, makeMockBroker())

    const result = svc.aggregateModels(providers)
    const ids = result.map(m => `${m.providerId}/${m.id}`)

    // 只返回白名单内的 3 个模型，保序（跨 provider 交错）
    expect(ids).toEqual(['anthropic/claude-opus', 'openai/gpt-4', 'openai/o1'])
  })

  it('E9-2 scopedModels 非空 + provider 级 disabled → disabled provider 的模型不显示（优先于 scoped）', () => {
    const providers: ProviderInfo[] = [
      makeProvider('openai', 'OpenAI', ['gpt-4'], true),
      makeProvider('anthropic', 'Anthropic', ['claude-opus'], false), // disabled
    ]
    const configService = makeMockConfigService({
      getScopedModels: vi.fn(() => ['openai/gpt-4', 'anthropic/claude-opus']),
    })
    const svc = new ModelService(makeMockModelSource())
    svc.setServices(makeMockSessionService(), configService, makeMockBroker())

    const result = svc.aggregateModels(providers)
    const ids = result.map(m => `${m.providerId}/${m.id}`)

    // anthropic 被 disabled，即使在 scoped 中也不显示
    expect(ids).toEqual(['openai/gpt-4'])
  })

  it('E9-3 scopedModels 为空 → 输出全量不变（回归锁定）', () => {
    const providers: ProviderInfo[] = [
      makeProvider('openai', 'OpenAI', ['gpt-4', 'gpt-3.5-turbo']),
      makeProvider('anthropic', 'Anthropic', ['claude-opus']),
    ]
    const getScopedModels = vi.fn((): string[] => [])
    const configService = makeMockConfigService({ getScopedModels })
    const svc = new ModelService(makeMockModelSource())
    svc.setServices(makeMockSessionService(), configService, makeMockBroker())

    const result = svc.aggregateModels(providers)
    const ids = result.map(m => m.id)

    // 全量输出，保序
    expect(ids).toEqual(['gpt-4', 'gpt-3.5-turbo', 'claude-opus'])
    // 检查调用：空列表也必须读 scoped 配置（区分旧实现无读取）
    expect(getScopedModels).toHaveBeenCalledOnce()
  })

  it('E9-4 providers.json scopedModels 损坏 → 独立容错：providers 域保留 + 条目级过滤（不隔离文件）', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const dir = mkdtempSync(join(tmpdir(), 'scoped-model-e9-'))
    const file = join(dir, 'config', 'providers.json')
    mkdirSync(join(dir, 'config'), { recursive: true })
    const store = new TaijiProviderStore(file)
    try {
      // 非数组 scopedModels：getScopedModelsSync 返回 []，providers 域原样保留
      //（整文件 quarantine 实现下 providers 域被连坐清空——本断言是其区分力反例）
      writeFileSync(file, JSON.stringify({
        version: 1,
        providers: { openai: { authMethod: 'api_key' } },
        scopedModels: 'not-an-array',
      }, null, 2))
      expect(store.getScopedModelsSync()).toEqual([])
      expect(store.readAllSync()).toEqual({ openai: { authMethod: 'api_key' } })

      // 条目级容错：非 string / 非 provider/modelId 格式条目被过滤，合法条目保留
      writeFileSync(file, JSON.stringify({
        version: 1,
        providers: { openai: { authMethod: 'api_key' } },
        scopedModels: ['openai/gpt-4o', 123, 'invalid-no-slash', 'anthropic/claude-opus'],
      }, null, 2))
      expect(store.getScopedModelsSync()).toEqual(['openai/gpt-4o', 'anthropic/claude-opus'])
      expect(store.readAllSync()).toEqual({ openai: { authMethod: 'api_key' } })
    } finally {
      warnSpy.mockRestore()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
})
});
