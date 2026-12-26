/** @real-impl src/infra/pi/pi-config-store.ts, src/infra/pi/pi-paths.ts, src/infra/pi/process-manager.ts, src/infra/pi/session-file-utils.ts, src/services/auth/auth-storage.ts, src/services/extension-service.ts, src/services/network-proxy-config.ts, src/services/plugin-service/plugin-service.ts, src/services/session/session-lifecycle.ts, src/services/skill-registry.ts, src/services/startup-background-init.ts */
/**
 * services-misc 合并目标 part 19（gated 真实进程层 / 真实 IO；源：src/services/startup-background-init.test.ts
 * 与 test/network-proxy-stats.test.ts 全文，含各自文件头）。
 *
 * 机械合并产物（P5 落盘，bucket B42 part 19）；源文件保持原位不删（清理由收尾任务统一做）。
 * 相对路径已按目标目录深度重算（src/services/ 与 test/ → src/services/__tests__/）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../test-guard/integration-gate.ts'
/**
 * 启动后台初始化块（perf W29 D8-1，06 §3.3）测试。
 *
 * 锁定：
 * - ② 顺序约束：migrateBuiltinExtensions 必须先于 checkAndAutoUpgrade（spy 调用序——
 *   index.ts:190 既有注释 + 06 §5 门禁，防止未来重排回归「autoUpgrade 升级打包内置包」）。
 * - D8-3：迁移 gate 在序列最前创建并 setMigrationGate，迁移完成前后续步骤不执行。
 * - D8-2：getPiVersion 完成后 mutate appInfo 同对象 + 补发 app.info（broadcastAppInfo 恰一次）。
 * - ③ 先 listen 后初始化：index.ts 源码顺序断言——runStartupBackgroundInit 调用点
 *   必须在 await server.start() 之后（任务书许可的「启动函数顺序断言」）。
 *
 * 运行：cd packages/runtime && npx vitest run src/services/startup-background-init.test.ts
 */
import { runStartupBackgroundInit } from '../startup-background-init.js'
import { getMigrationGate } from '../session/session-lifecycle.js'
import { getSessionsDir, getPiAgentDir } from '../../infra/pi/pi-paths.js'
import { getDataDir } from '@taiji/shared/paths'
import type { ExtensionService } from '../extension-service.js'
import type { ProcessManager } from '../../infra/pi/process-manager.js'
import type { SkillRegistry } from '../skill-registry.js'
import type { PluginService } from '../plugin-service/plugin-service.js'
import type { PiConfigStore } from '../../infra/pi/pi-config-store.js'
import type { AuthStorage } from '../auth/auth-storage.js'

// vi.hoisted：vi.mock 工厂不能引用外部变量（hoisting 限制）——deferred 经 holder 对象透出。
const h = vi.hoisted(() => {
  const deferred: { resolve?: (v: unknown) => void } = {}
  const migrateProviderConfig = vi.fn(() => new Promise<unknown>((res) => {
    deferred.resolve = res
  }))
  return { migrateProviderConfig, deferred }
})

// ⑨ 孤儿收殓挂载测试用 mock：文件级 vi.mock 同时保护其余用例——若测试文件整体跑超
// 5s（慢 CI），真实 5s 定时器触发时命中的也是此 mock，不会真扫/真杀本机进程。
const rh = vi.hoisted(() => ({
  reapOrphanPiProcesses: vi.fn(async (_options: { dataDir: string; ownPid: number; readSpawnMarkers: () => string[] | null }) => ({
    scanned: 0,
    reaped: [] as number[],
    failed: [] as number[],
    unsupported: false,
    reapedSessionIds: [] as string[],
  })),
}))

vi.mock('../migration/legacy-provider-migration.js', () => ({
  migrateProviderConfig: h.migrateProviderConfig,
}))
vi.mock('../rename-session-config.js', () => ({
  ensureAutoRenameDefault: vi.fn(),
}))
// ⑦b startupConfig ensure 挂载测试用 mock：真实实现会写 getPiAgentDir()（测试未隔离
// 数据目录时可能触真实用户目录），mock 后同时可断言 ⑦b 的调用与顺序。
const sc = vi.hoisted(() => ({
  ensureDeclaredStartupConfigs: vi.fn(() => ({ ensured: 0, skipped: 0, failed: 0 })),
}))
vi.mock('../extension-startup-config.js', () => ({
  ensureDeclaredStartupConfigs: sc.ensureDeclaredStartupConfigs,
}))
vi.mock('../reap-orphan-pi.js', () => ({
  // 挂载方从该模块 import 常量与函数，mock 需两者都供给（值与真实实现一致）。
  ORPHAN_REAP_DELAY_MS: 5_000,
  reapOrphanPiProcesses: rh.reapOrphanPiProcesses,
}))

// ⑧ 残留清扫挂载测试用 mock：缺省透传真实实现（U9 sidecar 验收用例依赖真实清扫行为），
// spy 通道供 ⑧ 容错用例注入抛错。真实函数在工厂内取（hoisted 期拿不到模块引用）。
const sfu = vi.hoisted(() => ({
  cleanupTmpMigrateResidue: vi.fn((_sessionsDir: string, _maxAgeMs?: number): number => 0),
}))
vi.mock('../../infra/pi/session-file-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../infra/pi/session-file-utils.js')>()
  sfu.cleanupTmpMigrateResidue.mockImplementation(actual.cleanupTmpMigrateResidue)
  return { ...actual, cleanupTmpMigrateResidue: sfu.cleanupTmpMigrateResidue }
})

/** 与 ProviderConfigMigrationReport 形状一致（catalog 含 errors 字段——handled 分支会读）。 */
function noopReport() {
  return {
    catalog: { migrated: [], kept: [], skipped: [], failed: [], errors: [] },
    enabled: { migratedEnabled: false, fullDisabledWarn: false },
  }
}

/** 构造 helper 依赖：全部 spy，子代理调用序。 */
function makeDeps() {
  const calls: string[] = []
  const extensionService = {
    migrateBuiltinExtensions: vi.fn(async () => { calls.push('migrateBuiltinExtensions') }),
    checkAndAutoUpgrade: vi.fn(async () => { calls.push('checkAndAutoUpgrade'); return [] }),
    getExtensionPaths: vi.fn(async () => { calls.push('getExtensionPaths'); return [] }),
  } as unknown as ExtensionService
  const pm = {
    getPiVersion: vi.fn(async () => { calls.push('getPiVersion'); return '9.9.9' }),
  } as unknown as ProcessManager
  const skillRegistry = {
    initGlobal: vi.fn(async () => { calls.push('initGlobal'); return undefined }),
    getGlobalSkills: vi.fn(() => []),
  } as unknown as SkillRegistry
  const pluginService = {
    initialize: vi.fn(async () => { calls.push('pluginService.initialize'); return undefined }),
  } as unknown as PluginService
  const appInfo = { appVersion: '1.2.3', piVersion: 'unknown' }
  const broadcastAppInfo = vi.fn(() => { calls.push('broadcastAppInfo') })
  // u17：spawn 清单读取 port（组合根注入 infra 读侧闭包）；值无意义（reap 全 mock），形态保真。
  const readSpawnMarkers = vi.fn(() => ['/data/taiji/extensions/pi-host-internals'])
  const deps = {
    configStore: {} as PiConfigStore,
    authStorage: {} as AuthStorage,
    credentialWriter: { saveCredential: vi.fn() },
    extensionService,
    pm,
    appInfo,
    broadcastAppInfo,
    skillRegistry,
    pluginService,
    readSpawnMarkers,
  }
  return { deps, calls, extensionService, pm, broadcastAppInfo, skillRegistry, pluginService, appInfo, readSpawnMarkers }
}

beforeEach(() => {
  vi.clearAllMocks()
  h.migrateProviderConfig.mockReset()
  // 每个用例默认：迁移立即成功（no-op 报告）
  h.migrateProviderConfig.mockImplementation(async () => noopReport())
})

afterEach(() => {
  // 释放 pending 的 deferred（防测试结束悬挂）；gate 状态由 lifecycle 测试文件负责重置。
  // 可选调用：默认 impl 不注册 deferred（避免「resolveMigration is not a function」）。
  h.deferred.resolve?.(undefined)
})

describe('runStartupBackgroundInit（D8-1 后台初始化序列）', () => {
  it('顺序约束：migrateBuiltinExtensions 先于 checkAndAutoUpgrade，且都在 getPiVersion 前', async () => {
    const { deps, calls } = makeDeps()
    await runStartupBackgroundInit(deps)
    expect(calls).toEqual([
      'migrateBuiltinExtensions',
      'checkAndAutoUpgrade',
      'getPiVersion',
      'broadcastAppInfo',
      'initGlobal',
      'pluginService.initialize',
      'getExtensionPaths',
    ])
  })

  it('①b 实例删除中断续删：在 provider 迁移完成之后、其余步骤之前执行；有续删完成才触发镜像重跑', async () => {
    const { deps, extensionService } = makeDeps()
    const order: string[] = []
    vi.mocked(extensionService.migrateBuiltinExtensions).mockImplementation(async () => { order.push('migrateBuiltinExtensions') })
    const resume = vi.fn(async () => { order.push('resume'); return { resumed: ['anthropic-2'], pending: [], withdrawn: [] } })
    const mirror = vi.fn(async () => { order.push('mirror') })
    await runStartupBackgroundInit({ ...deps, resumeInterruptedInstanceDeletes: resume, zcodeProviderMirrorSync: mirror })
    // 第一个 mirror = 迁移完成后的 S-9 重跑（fire-and-forget，主链继续前已触发）；第二个 = ①b 续删完成后的重跑
    expect(order).toEqual(['mirror', 'resume', 'mirror', 'migrateBuiltinExtensions'])
  })

  it('①b：迁移未完成时续删不开始；没有续删完成（无登记 / 全部仍欠）不触发镜像重跑', async () => {
    const { deps } = makeDeps()
    h.migrateProviderConfig.mockImplementation(() => new Promise((res) => { h.deferred.resolve = res }))
    const order: string[] = []
    const resume = vi.fn(async () => { order.push('resume'); return { resumed: [], pending: [{ id: 'anthropic-2', reason: 'ELOCKED providers.json' }], withdrawn: [] } })
    const mirror = vi.fn(async () => { order.push('mirror') })
    const pending = runStartupBackgroundInit({ ...deps, resumeInterruptedInstanceDeletes: resume, zcodeProviderMirrorSync: mirror })
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 0))
    expect(order).toEqual([])
    h.deferred.resolve!(noopReport())
    await pending
    // 镜像只在迁移完成后跑了一次（S-9）：续删无成果不重跑
    expect(order).toEqual(['mirror', 'resume'])
  })

  it('①b best-effort：续删入口抛错只 warn，序列其余步骤照常走完', async () => {
    const { deps, calls } = makeDeps()
    const mirror = vi.fn(async () => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await runStartupBackgroundInit({
        ...deps,
        resumeInterruptedInstanceDeletes: vi.fn(async () => { throw new Error('instances store boom') }),
        zcodeProviderMirrorSync: mirror,
      })
      expect(warn).toHaveBeenCalledWith('[runtime] interrupted provider-instance delete resume failed:', expect.any(Error))
    } finally {
      warn.mockRestore()
    }
    expect(calls).toContain('getExtensionPaths')
    // 镜像只在迁移完成后跑了一次（S-9）：续删抛错不重跑
    expect(mirror).toHaveBeenCalledTimes(1)
  })

  it('⑦b：getExtensionPaths + ensureDeclaredStartupConfigs 在插件初始化之后执行（序列尾部）', async () => {
    const { deps, extensionService } = makeDeps()
    await runStartupBackgroundInit(deps)
    expect(extensionService.getExtensionPaths).toHaveBeenCalledTimes(1)
    expect(sc.ensureDeclaredStartupConfigs).toHaveBeenCalledTimes(1)
    // ensure 收到 getExtensionPaths 的返回值（空数组直通）与真实 pi agentDir
    expect(sc.ensureDeclaredStartupConfigs).toHaveBeenCalledWith([], getPiAgentDir())
  })

  it('⑧ best-effort：残留清扫抛错仅 warn，不阻塞序列尾部步骤（cleanupStartupResidue 容错契约）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const actual = await vi.importActual<typeof import('../../infra/pi/session-file-utils.js')>(
      '../../infra/pi/session-file-utils.js',
    )
    sfu.cleanupTmpMigrateResidue.mockImplementation(() => {
      throw new Error('fs boom')
    })
    try {
      const { deps, calls } = makeDeps()
      await runStartupBackgroundInit(deps)
      expect(warn).toHaveBeenCalledWith(
        '[runtime] tmp-migrate/tmp-import residue cleanup failed:',
        expect.any(Error),
      )
      // ⑧ 之后串行链其余步骤照常走完（尾部 ⑦b 已在 calls）
      expect(calls).toContain('getExtensionPaths')
    } finally {
      warn.mockRestore()
      // 恢复透传真实实现（clearAllMocks 不清 impl，覆写必须就地还原）
      sfu.cleanupTmpMigrateResidue.mockImplementation(actual.cleanupTmpMigrateResidue)
    }
  })

  it('D8-3：gate 在序列最前创建——迁移未完成时后续步骤不执行，完成才放行', async () => {
    const { deps, extensionService, calls } = makeDeps()
    // 迁移 deferred：先不 resolve
    h.migrateProviderConfig.mockImplementation(() => new Promise((res) => { h.deferred.resolve = res }))
    const pending = runStartupBackgroundInit(deps)
    // 让同步前缀 + 首个 await 执行
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 0))
    expect(calls).toEqual([])
    expect(extensionService.migrateBuiltinExtensions).not.toHaveBeenCalled()
    // getMigrationGate 已注入（pending 未完成，非默认 resolved）
    expect(getMigrationGate()).not.toBeUndefined()

    h.deferred.resolve!(noopReport())
    await pending
    expect(calls[0]).toBe('migrateBuiltinExtensions')
  })

  it('D8-2：getPiVersion 返回后 mutate appInfo 同对象 + 补发 app.info 恰一次', async () => {
    const { deps, appInfo, broadcastAppInfo, pm } = makeDeps()
    await runStartupBackgroundInit(deps)
    expect(appInfo.piVersion).toBe('9.9.9')
    expect(pm.getPiVersion).toHaveBeenCalledTimes(1)
    expect(broadcastAppInfo).toHaveBeenCalledTimes(1)
  })

  it('迁移失败不阻塞后续步骤（best-effort，gate 恒 resolve）', async () => {
    const { deps, extensionService, pm } = makeDeps()
    h.migrateProviderConfig.mockRejectedValue(new Error('migration boom'))
    await expect(runStartupBackgroundInit(deps)).resolves.toBeUndefined()
    expect(extensionService.migrateBuiltinExtensions).toHaveBeenCalled()
    expect(pm.getPiVersion).toHaveBeenCalled()
  })

  it('getPiVersion 抛错时 appInfo.piVersion 保持 unknown 且不补发（兜底不阻塞）', async () => {
    const { deps, appInfo, broadcastAppInfo, pm } = makeDeps()
    pm.getPiVersion = vi.fn(async () => { throw new Error('pi missing') }) as never
    await runStartupBackgroundInit(deps)
    expect(appInfo.piVersion).toBe('unknown')
    expect(broadcastAppInfo).not.toHaveBeenCalled()
  })
})

describe('⑨ 孤儿 pi 收殓挂载（integrity-hardening §3.4 D4a）', () => {
  it('启动链尾立即触发一次收殓（5s 延迟窗已随 ADR-0122 退役），参数带本实例 dataDir、注入的清单读取函数与 runtime pid', async () => {
    vi.useFakeTimers()
    try {
      const { deps, readSpawnMarkers } = makeDeps()
      await runStartupBackgroundInit(deps)
      // 收殓已在串行链完成前 kick-off（延迟窗删除后无宽限期）
      expect(rh.reapOrphanPiProcesses).toHaveBeenCalledTimes(1)
      const arg = rh.reapOrphanPiProcesses.mock.calls[0][0]
      expect(arg.ownPid).toBe(process.pid)
      expect(arg.dataDir).toBe(getDataDir())
      // 组合根注入的清单读取 port 原样透传（D6c：services 不自行 import infra 读侧）
      expect(arg.readSpawnMarkers).toBe(readSpawnMarkers)
    } finally {
      vi.useRealTimers()
    }
  })

  it('收殓异常不外溢：reap reject 被挂载点 catch 消化，不产生 unhandled rejection、不影响其他步', async () => {
    vi.useFakeTimers()
    try {
      rh.reapOrphanPiProcesses.mockRejectedValueOnce(new Error('reap boom'))
      const { deps, extensionService } = makeDeps()
      await expect(runStartupBackgroundInit(deps)).resolves.toBeUndefined()
      // kick-off 同步链（延迟窗删除）：reject 必须已被挂载点 catch 消化
      await vi.advanceTimersByTimeAsync(1)
      expect(rh.reapOrphanPiProcesses).toHaveBeenCalledTimes(1)
      expect(extensionService.checkAndAutoUpgrade).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('E 程序 N3/G5：收割成功批非空 reapedSessionIds → onReapedSessions 收到定位链 sessionId', async () => {
    vi.useFakeTimers()
    try {
      rh.reapOrphanPiProcesses.mockResolvedValueOnce({
        scanned: 1,
        reaped: [100],
        failed: [],
        unsupported: false,
        reapedSessionIds: ['sess-orphan-a', 'sess-orphan-b'],
      })
      const onReapedSessions = vi.fn()
      const { deps } = makeDeps()
      await runStartupBackgroundInit({ ...deps, onReapedSessions })
      // then 链在 kick-off 后 microtask 内 settle：推进即到位
      await vi.advanceTimersByTimeAsync(1)
      expect(onReapedSessions).toHaveBeenCalledTimes(1)
      expect(onReapedSessions).toHaveBeenCalledWith(['sess-orphan-a', 'sess-orphan-b'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('reapedSessionIds 为空（清单旧形态/定位不可得）→ onReapedSessions 零调用（宁漏不误写）', async () => {
    vi.useFakeTimers()
    try {
      const onReapedSessions = vi.fn()
      const { deps } = makeDeps()
      await runStartupBackgroundInit({ ...deps, onReapedSessions })
      await vi.advanceTimersByTimeAsync(1)
      expect(onReapedSessions).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('onReapedSessions 回调抛错 → 只 warn 不上抛（终态编排 best-effort，收割链不被击穿）', async () => {
    vi.useFakeTimers()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      rh.reapOrphanPiProcesses.mockResolvedValueOnce({
        scanned: 1,
        reaped: [100],
        failed: [],
        unsupported: false,
        reapedSessionIds: ['sess-orphan-a'],
      })
      const onReapedSessions = vi.fn(() => { throw new Error('persist boom') })
      const { deps } = makeDeps()
      await runStartupBackgroundInit({ ...deps, onReapedSessions })
      await vi.advanceTimersByTimeAsync(1)
      expect(warnSpy).toHaveBeenCalledWith(
        '[runtime] reaped-session terminal write failed (non-blocking):',
        expect.any(Error),
      )
      // 回调异常不阻断链尾的后台任务收殓挂载点
      expect(rh.reapOrphanPiProcesses).toHaveBeenCalledTimes(1)
    } finally {
      warnSpy.mockRestore()
      vi.useRealTimers()
    }
  })
})

describe('① 迁移后 zcode provider 镜像触发（S-9，dev-0.11.7-review-residue）', () => {
  it('迁移成功 → zcodeProviderMirrorSync 恰被调用一次（启动同步先于迁移执行，副本须重跑）', async () => {
    const { deps } = makeDeps()
    const zcodeProviderMirrorSync = vi.fn(async () => {})
    await runStartupBackgroundInit({ ...deps, zcodeProviderMirrorSync })
    expect(zcodeProviderMirrorSync).toHaveBeenCalledTimes(1)
  })

  it('迁移失败 → 不触发镜像（整体失败保留现状副本，下次启动同步对账）', async () => {
    const { deps } = makeDeps()
    h.migrateProviderConfig.mockRejectedValue(new Error('migration boom'))
    const zcodeProviderMirrorSync = vi.fn(async () => {})
    await runStartupBackgroundInit({ ...deps, zcodeProviderMirrorSync })
    expect(zcodeProviderMirrorSync).not.toHaveBeenCalled()
  })

  it('镜像 reject → 只 warn，序列照常完成（fire-and-forget，migration gate 语义不变）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { deps, extensionService } = makeDeps()
      const zcodeProviderMirrorSync = vi.fn(async () => { throw new Error('mirror boom') })
      await expect(runStartupBackgroundInit({ ...deps, zcodeProviderMirrorSync })).resolves.toBeUndefined()
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(
        '[runtime] zcode provider mirror sync after migration failed:',
        expect.any(Error),
      ), { interval: 1 })
      expect(extensionService.migrateBuiltinExtensions).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('未注入 zcodeProviderMirrorSync → 不触发不炸（可选依赖，既有装配形态）', async () => {
    const { deps } = makeDeps()
    await expect(runStartupBackgroundInit(deps)).resolves.toBeUndefined()
  })
})

describe('先 listen 后初始化（D8-1，index.ts 源码顺序断言）', () => {
  it('runStartupBackgroundInit 调用点位于 await server.start() 之后', () => {
    // 定位 packages/runtime/src/index.ts：cwd 可能是包根（cd packages/runtime）或仓库根。
    // 不用模块元信息定位（runtime bundle 验证禁止 src 下出现 import_meta 用法）。
    const candidates = [
      join(process.cwd(), 'src/index.ts'),
      join(process.cwd(), 'packages/runtime/src/index.ts'),
    ]
    const srcFile = candidates.find((p) => existsSync(p))
    if (!srcFile) throw new Error(`index.ts not found from cwd=${process.cwd()}`)
    const src = readFileSync(srcFile, 'utf-8')
    const startCall = src.indexOf('await server.start()')
    const initCall = src.indexOf('runStartupBackgroundInit(')
    expect(startCall).toBeGreaterThan(-1)
    expect(initCall).toBeGreaterThan(-1)
    expect(initCall).toBeGreaterThan(startCall)
  })
})

describe('⑧ sessions 残留清扫家族扩展（缓存治理 U9：退役 .model.json sidecar）', () => {
  let dataDir: string

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'u9-startup-sidecar-residue-'))
    process.env.TAIJI_AGENT_DATA_DIR = dataDir
  })

  afterEach(() => {
    delete process.env.TAIJI_AGENT_DATA_DIR
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('启动序列执行后 sessions 目录 *.model.json 零残留，JSONL 主文件不受影响（设计验收挂点）', async () => {
    const sessionsDir = join(dataDir, 'agent', 'sessions')
    const subDir = join(sessionsDir, '--Users-x-proj--')
    mkdirSync(subDir, { recursive: true })
    const rootJsonl = join(sessionsDir, 'sess-root.jsonl')
    const rootSidecar = rootJsonl + '.model.json'
    const subJsonl = join(subDir, 'sess-sub.jsonl')
    const subSidecar = subJsonl + '.model.json'
    writeFileSync(rootJsonl, '{"type":"session","id":"sess-root","cwd":"/x"}\n', 'utf-8')
    writeFileSync(rootSidecar, '{"modelId":"a/b"}', 'utf-8')
    writeFileSync(subJsonl, '{"type":"session","id":"sess-sub","cwd":"/y"}\n', 'utf-8')
    writeFileSync(subSidecar, '{"modelId":"c/d"}', 'utf-8')

    const { deps } = makeDeps()
    await expect(runStartupBackgroundInit(deps)).resolves.toBeUndefined()

    // 启动后零残留断言（两层目录均无 .model.json）
    for (const dir of [sessionsDir, subDir]) {
      expect(readdirSync(dir).filter((name) => name.endsWith('.model.json'))).toEqual([])
    }
    // JSONL 主文件不受影响
    expect(existsSync(rootJsonl)).toBe(true)
    expect(existsSync(subJsonl)).toBe(true)
  })

  it('sessions 目录无残留时启动序列正常完成（零操作不抛）', async () => {
    mkdirSync(join(dataDir, 'agent', 'sessions'), { recursive: true })
    const { deps } = makeDeps()
    await expect(runStartupBackgroundInit(deps)).resolves.toBeUndefined()
  })
})

/**
 * LLM 网络代理统计读侧测试（聚合求和 / reset 水位 / 坏行跳过 / 时间范围 / 超 5MB 保尾
 * 截断 / 并发追加写原子性——子进程形态多 writer）。
 *
 * llm-network-proxy 设计 §3.1 卡 3 / §3.3 决策 4；数据目录经 TAIJI_AGENT_DATA_DIR 钉到
 * mkdtemp tmp（测试禁触碰真实数据目录）。
 */

import {
  getNetworkProxyStats,
  resetNetworkProxyStats,
} from '../network-proxy-config.js'

let tmpDataDir: string
let savedEnv: string | undefined

beforeEach(() => {
  tmpDataDir = mkdtempSync(join(tmpdir(), 'network-proxy-stats-test-'))
  mkdirSync(join(tmpDataDir, 'agent'), { recursive: true })
  savedEnv = process.env.TAIJI_AGENT_DATA_DIR
  process.env.TAIJI_AGENT_DATA_DIR = tmpDataDir
})

afterEach(() => {
  if (savedEnv === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
  else process.env.TAIJI_AGENT_DATA_DIR = savedEnv
  rmSync(tmpDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function statsPath(): string {
  return join(getPiAgentDir(), 'network-proxy-stats.jsonl')
}

function writeLines(lines: string[]): void {
  mkdirSync(getPiAgentDir(), { recursive: true })
  writeFileSync(statsPath(), lines.join(''), 'utf-8')
}

function dataLine(host: string, proxied: number, direct: number, ts: number): string {
  return `${JSON.stringify({ ts, host, proxied, direct })}\n`
}

const HOUR_MS = 60 * 60 * 1000

describe('getNetworkProxyStats（聚合 / 水位 / 坏行 / 时间范围）', () => {
  it('文件不存在 → 空 stats 不抛错', () => {
    expect(getNetworkProxyStats('all')).toEqual({ stats: [] })
  })

  it('多行按主机名求和（跨行跨主机），输出按 host 字母序', () => {
    const now = Date.now()
    writeLines([
      dataLine('b.example.test', 1, 0, now),
      dataLine('a.example.test', 2, 3, now),
      dataLine('b.example.test', 0, 1, now),
    ])
    expect(getNetworkProxyStats('all').stats).toEqual([
      { host: 'a.example.test', proxied: 2, direct: 3 },
      { host: 'b.example.test', proxied: 1, direct: 1 },
    ])
  })

  it('reset 水位：只累计最后一个水位之后的行', () => {
    const now = Date.now()
    writeLines([
      dataLine('before.test', 5, 5, now),
      `${JSON.stringify({ type: 'reset', ts: now })}\n`,
      dataLine('after.test', 1, 2, now),
    ])
    expect(getNetworkProxyStats('all').stats).toEqual([
      { host: 'after.test', proxied: 1, direct: 2 },
    ])
  })

  it('多个 reset：只计最后一个水位之后', () => {
    const now = Date.now()
    writeLines([
      dataLine('first.test', 9, 9, now),
      `${JSON.stringify({ type: 'reset', ts: now })}\n`,
      dataLine('second.test', 7, 7, now),
      `${JSON.stringify({ type: 'reset', ts: now })}\n`,
      dataLine('third.test', 3, 4, now),
    ])
    expect(getNetworkProxyStats('all').stats).toEqual([
      { host: 'third.test', proxied: 3, direct: 4 },
    ])
  })

  it('reset 后 runtime 再 reset（连续水位）语义不变', () => {
    const now = Date.now()
    writeLines([dataLine('old.test', 1, 1, now)])
    resetNetworkProxyStats() // 追加水位行
    resetNetworkProxyStats()
    expect(getNetworkProxyStats('all').stats).toEqual([])
  })

  it('坏行跳过记 warn，合法行照常聚合', () => {
    const now = Date.now()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      writeLines([
        dataLine('good.test', 2, 2, now),
        'not-a-json-line\n',
        '{"broken": \n',
        dataLine('good2.test', 1, 0, now),
      ])
      expect(getNetworkProxyStats('all').stats).toEqual([
        { host: 'good.test', proxied: 2, direct: 2 },
        { host: 'good2.test', proxied: 1, direct: 0 },
      ])
      expect(warnSpy.mock.calls.length).toBe(2)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('空行静默跳过（不 warn）', () => {
    const now = Date.now()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      writeLines(['\n', dataLine('h.test', 1, 0, now)])
      expect(getNetworkProxyStats('all').stats).toEqual([{ host: 'h.test', proxied: 1, direct: 0 }])
      expect(warnSpy.mock.calls.length).toBe(0)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('24h 档：窗口内计入、窗口外不计；all 档全量', () => {
    const now = Date.now()
    // 追加式文件物理顺序 = 旧→新（文件头最早追加）；逆序扫描从尾（最新）向前
    writeLines([
      dataLine('week-old.test', 4, 0, now - 8 * 24 * HOUR_MS),
      dataLine('day-old.test', 2, 0, now - 25 * HOUR_MS),
      dataLine('recent.test', 1, 0, now - HOUR_MS),
    ])
    expect(getNetworkProxyStats('24h').stats).toEqual([{ host: 'recent.test', proxied: 1, direct: 0 }])
    expect(getNetworkProxyStats('7d').stats).toEqual([
      { host: 'day-old.test', proxied: 2, direct: 0 },
      { host: 'recent.test', proxied: 1, direct: 0 },
    ])
    expect(getNetworkProxyStats('all').stats).toEqual([
      { host: 'day-old.test', proxied: 2, direct: 0 },
      { host: 'recent.test', proxied: 1, direct: 0 },
      { host: 'week-old.test', proxied: 4, direct: 0 },
    ])
  })

  it('时间提前终止不误杀：越界行之后的窗口内新行仍计入（逆序扫描遇终止点即停）', () => {
    const now = Date.now()
    // 文件顺序：先旧后新。逆序扫描先读 new（计入）、再读 old（越界终止）——old 不计入
    writeLines([
      dataLine('old.test', 9, 9, now - 25 * HOUR_MS),
      dataLine('new.test', 1, 1, now - HOUR_MS),
    ])
    expect(getNetworkProxyStats('24h').stats).toEqual([{ host: 'new.test', proxied: 1, direct: 1 }])
  })

  it('字段形态非法的行按坏行处理（ts 非数 / host 空 / 计数负数）', () => {
    const now = Date.now()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      writeLines([
        `${JSON.stringify({ host: 'x.test', proxied: 1, direct: 0 })}\n`, // 缺 ts
        `${JSON.stringify({ ts: now, host: '', proxied: 1, direct: 0 })}\n`, // 空 host
        `${JSON.stringify({ ts: now, host: 'neg.test', proxied: -1, direct: 0 })}\n`, // 负计数
        dataLine('good.test', 1, 1, now),
      ])
      expect(getNetworkProxyStats('all').stats).toEqual([{ host: 'good.test', proxied: 1, direct: 1 }])
      expect(warnSpy.mock.calls.length).toBe(3)
    } finally {
      warnSpy.mockRestore()
    }
  })
})

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `超 5MB 保尾截断（读聚合入口触发，runtime 唯一截断主体）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
  function buildBigLines(totalBytes: number, startSeq: number): string[] {
    const lines: string[] = []
    let bytes = 0
    let seq = startSeq
    while (bytes < totalBytes) {
      const line = `${JSON.stringify({ ts: Date.now(), host: `h${seq}.bulk.test`, proxied: 1, direct: 0 })}\n`
      lines.push(line)
      bytes += line.length
      seq++
    }
    return lines
  }

  it('文件 >5MB 时 all 档读聚合触发截断：保尾 1MB 行边界对齐 + truncatedNote', () => {
    const now = Date.now()
    // 头部旧行（截断后应被清理）+ 大批量行 + 尾部标记行
    const head = dataLine('head-old.test', 7, 7, now)
    const bigLines = buildBigLines(6 * 1024 * 1024, 0)
    const tail = dataLine('tail-new.test', 3, 3, now)
    writeLines([head, ...bigLines, tail])
    expect(statSync(statsPath()).size).toBeGreaterThan(5 * 1024 * 1024)

    const result = getNetworkProxyStats('all')
    // 截断后体积：≤ 1MB + 单行余量（行边界对齐不超界）
    const sizeAfter = statSync(statsPath()).size
    expect(sizeAfter).toBeLessThanOrEqual(1024 * 1024 + 200)
    // 标注文案（累计档）
    expect(result.truncatedNote).toBeTruthy()
    // 保尾：尾部行保留、头部行被清理；行边界对齐（聚合解析无坏行即无半行）
    const hosts = result.stats.map((s) => s.host)
    expect(hosts).toContain('tail-new.test')
    expect(hosts).not.toContain('head-old.test')
    expect(hosts).not.toContain('h0.bulk.test') // 最早批量行在尾部窗口外
  })

  it('未超阈值不截断（无 note、文件原样）', () => {
    const now = Date.now()
    writeLines([dataLine('small.test', 1, 0, now)])
    const before = statSync(statsPath()).size
    const result = getNetworkProxyStats('all')
    expect(result.truncatedNote).toBeUndefined()
    expect(statSync(statsPath()).size).toBe(before)
  })

  it('截断后的文件每行完整可解析（不截半行）', () => {
    const bigLines = buildBigLines(6 * 1024 * 1024, 0)
    writeLines(bigLines)
    getNetworkProxyStats('24h') // 任意档都触发入口截断
    const content = readFileSync(statsPath(), 'utf-8')
    const lines = content.split('\n').filter((l) => l.trim() !== '')
    expect(lines.length).toBeGreaterThan(0)
    for (const line of lines) expect(() => JSON.parse(line)).not.toThrow()
  })
})

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `并发追加写（子进程形态 N writer × M 行，O_APPEND 单行原子性）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
  it('4 个并发子进程 writer 各追加 200 行，读侧全部解析无交错坏行', async () => {
    const WRITERS = 4
    const LINES_PER_WRITER = 200
    mkdirSync(getPiAgentDir(), { recursive: true })
    writeFileSync(statsPath(), '', 'utf-8')
    // 子进程脚本：node -e 下 process.argv[1] 起为用户参数——argv[1] = 目标文件，argv[2] =
    // writer 序号；逐行 appendFileSync（与 extension flush 同一追加通道契约：O_APPEND 单行单次 write）
    const script = `
      const { appendFileSync } = require('node:fs');
      const target = process.argv[1];
      const writer = process.argv[2];
      for (let i = 0; i < ${LINES_PER_WRITER}; i++) {
        appendFileSync(target, JSON.stringify({ ts: Date.now(), host: 'w' + writer + '.conc.test', proxied: 1, direct: 0 }) + '\\n');
      }
    `
    const children = Array.from({ length: WRITERS }, (_, w) =>
      spawn(process.execPath, ['-e', script, /* argv[2]= */ statsPath(), String(w)], { stdio: ['ignore', 'ignore', 'pipe'] }),
    )
    const stderrTail: string[] = []
    for (const child of children) {
      child.stderr?.on('data', (d: Buffer) => stderrTail.push(String(d)))
    }
    const exitCodes = await Promise.all(children.map((child) => new Promise<number>((resolve, reject) => {
      child.on('close', (code) => resolve(code ?? -1))
      child.on('error', reject)
    })))
    if (exitCodes.some((code) => code !== 0)) {
      throw new Error(`writer 子进程失败（exit=${exitCodes.join(',')}）：${stderrTail.join('')}`)
    }
    expect(exitCodes).toEqual([0, 0, 0, 0])

    // 读侧解析：行数 = N×M，无交错坏行，各 writer 计数精确
    const result = getNetworkProxyStats('all')
    const totalLines = result.stats.reduce((sum, s) => sum + s.proxied + s.direct, 0)
    expect(totalLines).toBe(WRITERS * LINES_PER_WRITER)
    for (let w = 0; w < WRITERS; w++) {
      expect(result.stats.find((s) => s.host === `w${w}.conc.test`)?.proxied).toBe(LINES_PER_WRITER)
    }
  })
})
