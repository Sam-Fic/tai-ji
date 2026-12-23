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
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runStartupBackgroundInit } from './startup-background-init.js'
import { getMigrationGate } from './session/session-lifecycle.js'
import { getSessionsDir, getPiAgentDir } from '../infra/pi/pi-paths.js'
import { getDataDir } from '@taiji/shared/paths'
import type { ExtensionService } from './extension-service.js'
import type { ProcessManager } from '../infra/pi/process-manager.js'
import type { SkillRegistry } from './skill-registry.js'
import type { PluginService } from './plugin-service/plugin-service.js'
import type { PiConfigStore } from '../infra/pi/pi-config-store.js'
import type { AuthStorage } from './auth/auth-storage.js'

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

vi.mock('./migration/legacy-provider-migration.js', () => ({
  migrateProviderConfig: h.migrateProviderConfig,
}))
vi.mock('./rename-session-config.js', () => ({
  ensureAutoRenameDefault: vi.fn(),
}))
// ⑦b startupConfig ensure 挂载测试用 mock：真实实现会写 getPiAgentDir()（测试未隔离
// 数据目录时可能触真实用户目录），mock 后同时可断言 ⑦b 的调用与顺序。
const sc = vi.hoisted(() => ({
  ensureDeclaredStartupConfigs: vi.fn(() => ({ ensured: 0, skipped: 0, failed: 0 })),
}))
vi.mock('./extension-startup-config.js', () => ({
  ensureDeclaredStartupConfigs: sc.ensureDeclaredStartupConfigs,
}))
vi.mock('./reap-orphan-pi.js', () => ({
  // 挂载方从该模块 import 常量与函数，mock 需两者都供给（值与真实实现一致）。
  ORPHAN_REAP_DELAY_MS: 5_000,
  reapOrphanPiProcesses: rh.reapOrphanPiProcesses,
}))

// ⑧ 残留清扫挂载测试用 mock：缺省透传真实实现（U9 sidecar 验收用例依赖真实清扫行为），
// spy 通道供 ⑧ 容错用例注入抛错。真实函数在工厂内取（hoisted 期拿不到模块引用）。
const sfu = vi.hoisted(() => ({
  cleanupTmpMigrateResidue: vi.fn((_sessionsDir: string, _maxAgeMs?: number): number => 0),
}))
vi.mock('../infra/pi/session-file-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../infra/pi/session-file-utils.js')>()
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
    const actual = await vi.importActual<typeof import('../infra/pi/session-file-utils.js')>(
      '../infra/pi/session-file-utils.js',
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
