/** @real-impl src/infra/installers/npm-installer.ts, src/infra/pi/holder-process.ts, src/infra/pi/pi-config-store.ts, src/infra/pi/pi-paths.ts, src/infra/pi/pi-provider-store.ts, src/infra/pi/pi-settings-store.ts, src/infra/pi/process-manager.ts, src/infra/pi/rpc-client.ts, src/infra/pi/session-file-utils.ts, src/infra/pi/session-store.ts, src/services/ports/git-info.ts, src/services/project/project-store.ts, src/services/scanners/scanner-base.ts, src/services/scanners/skill-scanner.ts, src/services/session/session-service.ts, src/services/skill-registry.ts, src/utils/warn-once.ts */
/**
 * services-misc 合并目标 part 16（gated 真实文件系统层，源：src/services/project/project-store.test.ts、
 * src/services/scanners/__tests__/scanner-degraded-warn.test.ts、test/skill-paths.test.ts、
 * test/skill-registry.test.ts）。
 *
 * 机械合并产物（P5 落盘，bucket B41 part 16）；源文件保持原位不删（清理由收尾任务统一做）。
 * 相对路径已按目标目录深度重算；各源 vi.mock 合并为文件级统一 mock（skill-paths 的 node:fs
 * 完全替换式 mock 经 skillPathsFsState.active 门控，仅在其用例期间生效，其余用例走真实 fs）。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path, { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../test-guard/integration-gate.ts'
import { PiConfigStore } from '../../infra/pi/pi-config-store.js'
import { PiSessionStore } from '../../infra/pi/session-store.js'
import type { IGitInfoReader } from '../ports/git-info.js'
import { ProjectStore, ProjectCommandError } from '../project/project-store.js'
import type { Project, ProjectStoreState, SkillInfo } from '@taiji/shared'
import { forEachScannedDir } from '../scanners/scanner-base.js'
import { loadSkillFromDir } from '../scanners/skill-scanner.js'
import { installDependencies } from '../../infra/installers/npm-installer.js'
import { _resetWarnOnceForTest } from '../../utils/warn-once.js'

// ======================================================================
// 共享 hoisted 状态（各 vi.mock 工厂可引用）
// ======================================================================

const skillPathsFsState = vi.hoisted(() => ({ active: false, existingPaths: new Set<string>() }))
const { configRoots } = vi.hoisted(() => ({ configRoots: [] as string[] }))

// ── skill-paths 源测试的顶层状态（mock 工厂按调用时读取） ──────────────
const existingPaths = skillPathsFsState.existingPaths
const spawnArgsCapture: { args: string[]; cwd: string | undefined }[] = []
const mockSkillPaths: string[] = []
const mockScannedSessions: Array<{
  id: string
  filePath: string
  cwd: string
  timestamp: string
  name: string | null
  lastModified: number
  size: number
}> = []

// ======================================================================
// 文件级 mock（skill-paths 源 + skill-registry 源的并集）
// ======================================================================

// Mock child_process.spawn to capture spawn args
// [u-runtime-rpc 领地扩展授权] importOriginal spread 补 mock 缺口：本测试模块图经
// session-service → background-task-service → process-probe 引入 execFile 消费者
// （process-probe 顶层 promisify(execFile)），纯字面量工厂缺该导出会在模块加载期炸掉
// 全部用例。spawn 保持既有 mock 语义不变（capture + nextTick exit），其余导出走真实模块。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: (_cmd: string, args: string[], options: { cwd?: string }) => {
      spawnArgsCapture.push({ args: [...args], cwd: options?.cwd })
      const fakeProc = {
        on: vi.fn(),
        off: vi.fn(),
        removeListener: vi.fn(),
        stdout: { on: vi.fn() },
        stderr: { on: vi.fn() },
        stdin: { write: vi.fn() },
        kill: vi.fn(),
      }
      // Immediately emit 'exit' with code 0 on next tick to satisfy start() startup check
      process.nextTick(() => {
        const exitHandler = fakeProc.on.mock.calls
          .filter((call: unknown[]) => call[0] === 'exit')
          .map((call: unknown[]) => call[1] as (...args: unknown[]) => void)[0]
        if (exitHandler) exitHandler(0)
      })
      return fakeProc
    },
  }
})

// pi-config-bridge 已拆分：model/settings → pi-provider-store，session 扫描 → session-file-utils，
// 路径 → pi-paths。按实际 import 来源 mock 各符号（其余实现保留原模块）。
vi.mock('../../infra/pi/pi-provider-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../infra/pi/pi-provider-store.js')>()
  return {
    ...actual,
    getDefaultModel: () => ({ provider: 'test', modelId: 'provider-model' }),
    getSkillPaths: () => mockSkillPaths,
    readModels: () => ({ providers: {} }),
    readSettings: () => ({}),
    refreshAll: () => {},
  }
})
// settings 损坏检测/读侧阻断经真实实现会在本文件的完全替换式 fs mock（readFileSync→''）下
// 把一切文件判为损坏（JSON.parse('') 抛）——createSession 启动门禁与 readSettings 预检均
// 拒绝，spawn 不执行、capture 为空。本测试聚焦 skill 路径解析，settings 恒按「存在且合法」
// mock（与上方 pi-provider-store.readSettings mock 同口径）。
vi.mock('../../infra/pi/pi-settings-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../infra/pi/pi-settings-store.js')>()
  return {
    ...actual,
    readSettings: () => ({}),
    getSettingsCorruption: () => ({
      corrupted: false,
      filePath: '/mock/home/.taiji/agent/settings.json',
      corruptCopyPath: null,
    }),
  }
})
vi.mock('../../infra/pi/session-file-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../infra/pi/session-file-utils.js')>()
  return { ...actual, scanPiSessions: () => mockScannedSessions }
})
vi.mock('../../infra/pi/pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../infra/pi/pi-paths.js')>()
  return {
    ...actual,
    getSessionsDir: () => (skillPathsFsState.active ? '/mock/home/.taiji/sessions' : actual.getSessionsDir()),
    getPiAgentDir: () => (skillPathsFsState.active ? '/mock/home/.taiji/agent' : actual.getPiAgentDir()),
  }
})

// Mock fs.existsSync to control path validation（skill-paths 期间的完全替换式语义；
// 其余源测试经 active=false 透传真实实现，project-store/scanner/skill-registry 需要真 fs）
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const { normalize } = await import('node:path')
  return {
    ...actual,
    // restoreSession 读源 JSONL 做 session_end strip（session-lifecycle L283）返回空字符串；
    // 真实路径下透传真实实现
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) =>
      skillPathsFsState.active ? '' : actual.readFileSync(...args)) as unknown as typeof actual.readFileSync,
    mkdirSync: ((...args: Parameters<typeof actual.mkdirSync>) =>
      skillPathsFsState.active ? undefined : actual.mkdirSync(...args)) as unknown as typeof actual.mkdirSync,
    writeFileSync: ((...args: Parameters<typeof actual.writeFileSync>) =>
      skillPathsFsState.active ? undefined : actual.writeFileSync(...args)) as unknown as typeof actual.writeFileSync,
    appendFileSync: ((...args: Parameters<typeof actual.appendFileSync>) =>
      skillPathsFsState.active ? undefined : actual.appendFileSync(...args)) as unknown as typeof actual.appendFileSync,
    readdirSync: ((...args: Parameters<typeof actual.readdirSync>) =>
      skillPathsFsState.active ? [] : actual.readdirSync(...args)) as unknown as typeof actual.readdirSync,
    statSync: ((...args: Parameters<typeof actual.statSync>) =>
      skillPathsFsState.active ? { mtimeMs: Date.now(), size: 0 } : actual.statSync(...args)) as unknown as typeof actual.statSync,
    unlinkSync: ((...args: Parameters<typeof actual.unlinkSync>) =>
      skillPathsFsState.active ? undefined : actual.unlinkSync(...args)) as unknown as typeof actual.unlinkSync,
    // spawn-markers（rpc-client start 链）tmp+rename 原子写清单
    renameSync: ((...args: Parameters<typeof actual.renameSync>) =>
      skillPathsFsState.active ? undefined : actual.renameSync(...args)) as unknown as typeof actual.renameSync,
    rmSync: ((...args: Parameters<typeof actual.rmSync>) =>
      skillPathsFsState.active ? undefined : actual.rmSync(...args)) as unknown as typeof actual.rmSync,
    existsSync: ((p: Parameters<typeof actual.existsSync>[0]) =>
      skillPathsFsState.active
        ? skillPathsFsState.existingPaths.has(normalize(String(p)))
        : actual.existsSync(p)) as unknown as typeof actual.existsSync,
  }
})

// Mock trash（session-store 同时导入 trash/trashDirectory）
vi.mock('../../infra/system/trash.js', () => ({
  trash: vi.fn(),
  trashDirectory: vi.fn(),
}))

// Mock @taiji/shared barrel — provide constants needed by rpc-client + session-lifecycle
// importOriginal spread 而非完全替换：rpc-client.start 经 ../spawn-env.js re-export 消费
// shared 的 buildOutboundChildEnv（纯函数、env 全 DI），完全替换式 mock 会随 shared 新增
// 导出静默断联（b5d3e6329 事故根因，spawn 未及执行即抛 TypeError 致 capture 为空）。
vi.mock('@taiji/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@taiji/shared')>()),
  ENV_WHITELIST_PREFIXES: ['PATH', 'HOME', 'USER', 'LANG', 'TERM', 'NODE_', 'NVM_', 'TAIJI_', 'XDG_', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'SYSTEMROOT', 'TEMP', 'TMP'],
  // session-lifecycle.restoreSession L259 用 BUILTIN_PRESET_IDS.FULL 兜底历史 session 的 presetId
  BUILTIN_PRESET_IDS: { FULL: 'builtin:full', ORCHESTRATOR: 'builtin:orchestrator', READONLY: 'builtin:readonly' },
  // session-lifecycle 的 VALID_THINKING_LEVELS（W2 值域 SSOT）import 此值数组
  PI_THINKING_LEVELS: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
}))

// Mock @taiji/shared/paths — getDataDir 被 pi-paths 子路径 import（Node-only，隔离于 barrel）
// 其余源测试需要真实数据目录（active=false 透传实际实现）
vi.mock('@taiji/shared/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared/paths')>()
  return {
    ...actual,
    getDataDir: () => (skillPathsFsState.active ? '/mock/home/.taiji' : actual.getDataDir()),

    // holder tee 会话日志目录 = 真实可写 tmp（fail-visible 改造后 rpc-client 经此推导 tee 路径）
    getSessionLogsDir: (...a: Parameters<typeof actual.getSessionLogsDir>) =>
      skillPathsFsState.active
        ? mkdtempSync(path.join(tmpdir(), 'skill-paths-mock-'))
        : actual.getSessionLogsDir(...a),
  }
})
// W0 子开关派生快照（RpcClient.start 内 fail-visible 写 <dataDir>/extension-features.json）：
// skillPaths active 模式 数据目录是 /mock/home 假路径，真写 mkdir 即 ENOENT，被 spawn 失败转译层误报成
// 「pi 未安装」（part5/pi-rpc 同族修复）。快照文件语义有专属覆盖（extension-features-file.test.ts
// 真实现 + tmp 注入），本文件只锁 --skill 出站参数契约——skillPathsFsState.active 置 no-op；其余模式保持真实现
// （数据目录由 global-setup 落 tmp 白名单）。
vi.mock('../../../infra/pi/extension-features-file.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/extension-features-file.js')>()
  return {
    ...actual,
    writeSpawnExtensionFeaturesFile: (...args: Parameters<typeof actual.writeSpawnExtensionFeaturesFile>) =>
      skillPathsFsState.active ? undefined : actual.writeSpawnExtensionFeaturesFile(...args),
  }
})


// 本文件只测 direct spawn 形态的 --skill args 构造：宿主注入的 holder socket env 会把
// spawn 引到 holder 形态（spawnViaHolder 不经 node:child_process mock 拦截面）——强制 direct。
vi.mock('../../infra/pi/holder-process.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../infra/pi/holder-process.js')>()),
  holderMode: () => 'direct' as const,
}))

// Mock node:os — keep all real exports, override homedir
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return {
    ...actual,
    homedir: () => '/mock/home',
  }
})

// Mock event-adapter for SessionService
vi.mock('../../infra/pi/event-adapter.js', () => ({
  EventAdapter: class MockEventAdapter {
    attach = vi.fn()
    detach = vi.fn()
  },
}))

// skill-registry 源：mock chokidar（vi.mock 工厂提升后作用域在文件层）
vi.mock('chokidar', () => ({
  // 默认实现：返回带 close 的 EventEmitter；U5 用 mockReturnValueOnce 覆盖为测试持有的实例
  watch: vi.fn(() => {
    const ee = new EventEmitter()
    ;(ee as unknown as { close: () => Promise<void> }).close = () => Promise.resolve()
    return ee
  }),
}))

// mock config-service：defaultScanFn 经此 mock 返回空数组（U1 不依赖真实磁盘扫描），
// 同时捕获构造 root 供 S5 断言「全局扫描 root !== process.cwd()」。
// 用 class 而非 vi.fn：ConfigService 以 `new` 调用，箭头函数不能作构造函数。
vi.mock('../config-service.js', () => ({
  ConfigService: class {
    constructor(root: string) {
      configRoots.push(root)
    }
    loadSkills() {
      return []
    }
  },
}))


// ======================================================================
// ← src/services/project/project-store.test.ts
// ======================================================================

describe('project-store', () => {
const DEFAULT_PROJECT_ID = 'proj-default'

let tmpRoot = ''

/** 每用例独立临时 configDir（写删都在 tmpdir 白名单内）。 */
function newStore(): { store: ProjectStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'u6a-project-store-'))
  tmpRoot = dir
  return { store: new ProjectStore(dir), dir }
}

function fixtureFile(dir: string, state: Partial<ProjectStoreState> & { revision?: number }): string {
  const path = join(dir, 'projects.json')
  writeFileSync(path, JSON.stringify(state, null, 2), 'utf-8')
  return path
}

function readFile(path: string): string {
  return readFileSync(path, 'utf-8')
}

function expectCommandRejection(p: Promise<unknown>, code: string): Promise<void> {
  return expect(p).rejects.toMatchObject({ code } satisfies Partial<ProjectCommandError>)
}

afterEach(() => {
  vi.useRealTimers()
  if (tmpRoot) {
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    tmpRoot = ''
  }
})

// ── revision 水位（§6.6：文件写入代数，存量兼容 P-4） ─────────────────

describe('ProjectStore revision 水位', () => {
  it('存量无 revision 文件按 0 读、首写补 1 落盘（P-4 fixture）', async () => {
    const { store, dir } = newStore()
    const path = fixtureFile(dir, {
      projects: [{ id: DEFAULT_PROJECT_ID, name: '', lastUsedAt: 0 }],
      activeProjectId: DEFAULT_PROJECT_ID,
    })

    expect(store.getRevision()).toBe(0)
    const reply = await store.createProject('first', 0)
    expect(reply.revision).toBe(1)
    store.flushAll()

    const onDisk = JSON.parse(readFile(path)) as { revision?: number }
    expect(onDisk.revision).toBe(1)
  })

  it('带 revision 的存量文件按文件值读，命令以该值为基线校验', async () => {
    const { store, dir } = newStore()
    fixtureFile(dir, {
      projects: [{ id: DEFAULT_PROJECT_ID, name: '', lastUsedAt: 0 }],
      activeProjectId: DEFAULT_PROJECT_ID,
      revision: 5,
    })

    expect(store.getRevision()).toBe(5)
    await expectCommandRejection(store.createProject('stale', 4), 'project_revision_mismatch')
    const reply = await store.createProject('fresh', 5)
    expect(reply.revision).toBe(6)
  })

  it('revision 失配拒绝且状态与水位不变；匹配执行后 +1', async () => {
    const { store } = newStore()

    await expectCommandRejection(store.createProject('stale', 5), 'project_revision_mismatch')
    expect(store.getRevision()).toBe(0)
    expect(store.load().projects.some((p) => p.name === 'stale')).toBe(false)

    const ok = await store.createProject('fresh', 0)
    expect(ok.revision).toBe(1)

    // 过时窗口：并发双写形态（第二条仍携带旧水位 0）→ 拒绝
    await expectCommandRejection(store.createProject('second', 0), 'project_revision_mismatch')
    expect(store.getRevision()).toBe(1)
  })

  it('命令落盘带 revision 字段（一次写 → 文件内 revision +1）', async () => {
    const { store, dir } = newStore()
    const path = join(dir, 'projects.json')

    await store.createProject('a', 0)
    expect(store.getRevision()).toBe(1)
    store.flushAll()

    const onDisk = JSON.parse(readFile(path)) as { revision?: number }
    expect(onDisk.revision).toBe(1)
  })
})

// ── 串行队列（§6.6 前提 4：异步 fire-and-forget 派发下的结构保证） ────────

describe('ProjectStore 命令串行队列', () => {
  it('并发到达的命令依调用顺序串行执行（受控 promise：后条 revision 以前条完成值为前提）', async () => {
    const { store } = newStore()

    // 三条命令并发派发（第一条未 await 即发后续，模拟消息异步 fire-and-forget 到达）。
    // 第 2/3 条携带的 revision 只有在前序命令完整执行（+1）后才匹配——全部成功即
    // 证明逐条串行无交错（若并发执行，第 2 条会以 revision=1 失配被拒）。
    const results = await Promise.all([
      store.createProject('A', 0),
      store.createProject('B', 1),
      store.createProject('C', 2),
    ])

    expect(results.map((r) => r.revision)).toEqual([1, 2, 3])
    const final = results[2]
    // 效果按序叠加：A/B/C 均在（依创建序），活跃 = 最后创建的 C
    expect(final.state.projects.map((p) => p.name)).toEqual(expect.arrayContaining(['A', 'B', 'C']))
    expect(final.state.activeProjectId).toBe(final.state.projects.find((p) => p.name === 'C')?.id)
    expect(store.getRevision()).toBe(3)
  })

  it('串行链上后条命令看到前条完整效果（rename 作用于并发 create 的产物）', async () => {
    const { store } = newStore()

    const created = store.createProject('A', 0)
    const createdReply = await created
    const aId = createdReply.state.projects.find((p) => p.name === 'A')?.id ?? ''

    const renamed = await store.renameProject(aId, 'A2', 1)
    expect(renamed.state.projects.find((p) => p.id === aId)?.name).toBe('A2')
    expect(renamed.revision).toBe(2)
  })

  it('前驱拒绝不阻断后继（失败只传给该命令的调用方）', async () => {
    const { store } = newStore()

    const rejected = store.createProject('A', 7) // 失配拒绝
    const ok = store.createProject('B', 0) // 排在其后，正常执行
    await expectCommandRejection(rejected, 'project_revision_mismatch')
    await expect(ok).resolves.toMatchObject({ revision: 1 })
  })
})

// ── 归一化（§6.6①：自 renderer 迁入，load 读时修复 / 命令路径落盘修复） ────

describe('ProjectStore 归一化读时修复（不改盘）', () => {
  it('失配文件 load 返回修复视图，前后文件字节一致（含 debounce 窗口后复查）', async () => {
    // debounce 窗口（flushMs=500）用假时钟推进：负向断言（无写盘）确定性验证
    vi.useFakeTimers()
    try {
      const { store, dir } = newStore()
      const path = fixtureFile(dir, {
        // 失配形态：activeProjectId 指向不存在的 project + nameless 默认项缺失
        projects: [{ id: 'p1', name: 'alpha', lastUsedAt: 10 }],
        activeProjectId: 'ghost-id',
      })
      const bytesBefore = readFile(path)

      const view = store.load()
      // 视图已修复：默认项补插 + activeProjectId 回退链（nameless 默认项命中）
      expect(view.projects[0]).toMatchObject({ id: DEFAULT_PROJECT_ID, name: '' })
      expect(view.activeProjectId).toBe(DEFAULT_PROJECT_ID)
      expect(view.projects.some((p) => p.id === 'p1')).toBe(true)

      // 读时修复不写盘：字节一致（cache 无 dirty → 无 debounce flush）——
      // 推进越过 flushMs=500 的 debounce 窗口后仍无写盘
      expect(readFile(path)).toBe(bytesBefore)
      await vi.advanceTimersByTimeAsync(1000)
      expect(readFile(path)).toBe(bytesBefore)
    } finally {
      vi.useRealTimers()
    }
  })

  it('命令路径随命令落盘一并承载修复（失配文件首次编辑后收敛，不产生第二次写盘）', async () => {
    const { store, dir } = newStore()
    const path = fixtureFile(dir, {
      projects: [{ id: 'p1', name: 'alpha', lastUsedAt: 10 }],
      activeProjectId: 'ghost-id',
    })

    const reply = await store.createProject('beta', 0)
    expect(reply.revision).toBe(1)
    expect(reply.state.projects[0]?.id).toBe(DEFAULT_PROJECT_ID)

    store.flushAll()
    const onDisk = JSON.parse(readFile(path)) as ProjectStoreState & { revision: number }
    // 文件已收敛到不变量：默认项在、active 指向新建项（createProject 设活跃）、revision 补 1
    expect(onDisk.projects.some((p) => p.id === DEFAULT_PROJECT_ID)).toBe(true)
    expect(onDisk.activeProjectId).toBe(onDisk.projects.find((p) => p.name === 'beta')?.id)
    expect(onDisk.revision).toBe(1)
  })
})

// ── 四命令语义（对齐 renderer addProject/renameProject/removeProject/setActiveProject 行为） ──

describe('ProjectStore 四命令语义', () => {
  async function seededStore(): Promise<{ store: ProjectStore; alphaId: string; betaId: string }> {
    const { store } = newStore()
    const r1 = await store.createProject('alpha', 0)
    const alphaId = r1.state.projects.find((p) => p.name === 'alpha')?.id ?? ''
    const r2 = await store.createProject('beta', 1)
    const betaId = r2.state.projects.find((p) => p.name === 'beta')?.id ?? ''
    return { store, alphaId, betaId }
  }

  it('createProject：回执完整新状态（默认项 + 新项），trim 空名拒绝且不 +1', async () => {
    const { store } = newStore()

    await expectCommandRejection(store.createProject('   ', 0), 'project_invalid_name')
    expect(store.getRevision()).toBe(0)

    const reply = await store.createProject('  spaced  ', 0)
    expect(reply.revision).toBe(1)
    const created = reply.state.projects.find((p) => p.name === 'spaced')
    expect(created).toBeDefined()
    expect(created?.id).toMatch(/^proj-/)
    // 默认项兜底在列 + 新项设为活跃
    expect(reply.state.projects.some((p) => p.id === DEFAULT_PROJECT_ID)).toBe(true)
    expect(reply.state.activeProjectId).toBe(created?.id)
  })

  it('renameProject：改名生效；默认项（nameless）与未知 id 与空名拒绝', async () => {
    const { store, alphaId } = await seededStore()

    const reply = await store.renameProject(alphaId, 'renamed', 2)
    expect(reply.state.projects.find((p) => p.id === alphaId)?.name).toBe('renamed')
    expect(reply.revision).toBe(3)

    await expectCommandRejection(store.renameProject(DEFAULT_PROJECT_ID, 'x', 3), 'project_default_protected')
    await expectCommandRejection(store.renameProject('no-such', 'x', 3), 'project_not_found')
    await expectCommandRejection(store.renameProject(alphaId, '  ', 3), 'project_invalid_name')
    expect(store.getRevision()).toBe(3) // 拒绝不 +1
  })

  it('removeProject：删除生效；删活跃项锚定回落默认；默认项与未知 id 拒绝', async () => {
    const { store, alphaId, betaId } = await seededStore()
    // 当前活跃 = beta（最后创建）——删 beta 验证锚定回落
    const reply = await store.removeProject(betaId, 2)
    expect(reply.state.projects.some((p) => p.id === betaId)).toBe(false)
    expect(reply.state.activeProjectId).toBe(DEFAULT_PROJECT_ID)
    expect(reply.revision).toBe(3)

    await expectCommandRejection(store.removeProject(DEFAULT_PROJECT_ID, 3), 'project_default_protected')
    await expectCommandRejection(store.removeProject('no-such', 3), 'project_not_found')

    // 删除非活跃项：锚定保持不变
    const keepActive = await store.removeProject(alphaId, 3)
    expect(keepActive.state.activeProjectId).toBe(DEFAULT_PROJECT_ID)
    expect(keepActive.state.projects.every((p: Project) => p.id !== alphaId)).toBe(true)
  })

  it('setActiveProject：切换生效且不更新 lastUsedAt（顺序稳定裁决 R6.2）；未知 id 拒绝', async () => {
    const { store, alphaId } = await seededStore()
    const before = store.load().projects.find((p) => p.id === alphaId)?.lastUsedAt

    const reply = await store.setActiveProject(alphaId, 2)
    expect(reply.state.activeProjectId).toBe(alphaId)
    expect(reply.state.projects.find((p) => p.id === alphaId)?.lastUsedAt).toBe(before)

    await expectCommandRejection(store.setActiveProject('no-such', 3), 'project_not_found')
  })
})
})


// ======================================================================
// ← src/services/scanners/__tests__/scanner-degraded-warn.test.ts
// ======================================================================

describe('scanner-degraded-warn', () => {
let tmpDir: string | null = null
let warnSpy: ReturnType<typeof vi.spyOn>

function makeTmpDir(prefix: string): string {
  tmpDir = mkdtempSync(join(tmpdir(), prefix))
  return tmpDir
}

beforeEach(() => {
  _resetWarnOnceForTest()
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  _resetWarnOnceForTest()
  if (tmpDir) {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    tmpDir = null
  }
})

describe('RT-8#11 scanner-base：扫描源目录不存在 → warn-once（含路径 + 恢复动作）', () => {
  it('缺失的扫描源不静默跳过：warn 含目录绝对路径与「恢复动作」指引，onDir 不被调用', () => {
    const dir = makeTmpDir('scanner-missing-src-')
    const missing = join(dir, 'not-created-skills')
    const onDir = vi.fn()

    forEachScannedDir([missing], onDir)

    expect(onDir).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const warned = String(warnSpy.mock.calls[0]![0])
    expect(warned).toContain(missing)
    expect(warned).toContain('恢复动作')
  })

  it('同一路径重复扫描只 warn 一次（热路径防刷屏）', () => {
    const dir = makeTmpDir('scanner-missing-src-')
    const missing = join(dir, 'gone')

    forEachScannedDir([missing], () => {})
    forEachScannedDir([missing], () => {})

    expect(warnSpy).toHaveBeenCalledTimes(1)
  })

  it('存在的扫描源正常遍历且零 warn（无误报）', () => {
    const dir = makeTmpDir('scanner-ok-src-')
    const skillDir = join(dir, 'my-skill')
    mkdirSync(skillDir, { recursive: true })
    const onDir = vi.fn()

    forEachScannedDir([dir], onDir)

    expect(onDir).toHaveBeenCalledTimes(1)
    expect(warnSpy).not.toHaveBeenCalled()
  })
})

describe('RT-8#11 skill-scanner：SKILL.md 读取失败 → null + warn-once 含文件路径', () => {
  it('目录无 SKILL.md（读失败）→ 返回 null 且 warn 指明该 skill 不会出现在列表', () => {
    const dir = makeTmpDir('skill-md-missing-')
    const skillDir = join(dir, 'broken-skill')
    mkdirSync(skillDir, { recursive: true })

    const result = loadSkillFromDir(skillDir)

    expect(result).toBeNull()
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const warned = String(warnSpy.mock.calls[0]![0])
    expect(warned).toContain(join(skillDir, 'SKILL.md'))
    expect(warned).toContain('恢复动作')
  })

  it('畸形 SKILL.md（frontmatter 解析抛错）同样留痕（半损坏清单不再无声消失）', () => {
    const dir = makeTmpDir('skill-md-corrupt-')
    const skillDir = join(dir, 'corrupt-skill')
    mkdirSync(skillDir, { recursive: true })
    // 以目录形式占位 SKILL.md 路径 → readFileSync 抛 EISDIR，走 catch 降级分支
    mkdirSync(join(skillDir, 'SKILL.md'), { recursive: true })

    expect(loadSkillFromDir(skillDir)).toBeNull()
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(String(warnSpy.mock.calls[0]![0])).toContain('SKILL.md')
  })
})

describe('RT-8#11 npm-installer：无 package.json 的依赖安装 → 空 failed + warn-once', () => {
  it('无 package.json = 合法 no-op（failed 空，不进失败类）但 warn-once 含路径与指引', async () => {
    const dir = makeTmpDir('npm-install-deps-noop-')

    const result = await installDependencies(dir)

    expect(result.failed).toEqual([])
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const warned = String(warnSpy.mock.calls[0]![0])
    expect(warned).toContain(join(dir, 'package.json'))
    expect(warned).toContain('恢复动作')
  })

  it('有 package.json 时零 warn（无依赖声明也属合法，不误报）', async () => {
    const dir = makeTmpDir('npm-install-deps-ok-')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }), 'utf-8')

    const result = await installDependencies(dir)

    expect(result.failed).toEqual([])
    expect(warnSpy).not.toHaveBeenCalled()
  })
})
})


// ======================================================================
// ← test/skill-paths.test.ts
// ======================================================================

describe('skill-paths', () => {
  beforeEach(() => {
    skillPathsFsState.active = true
  })

  afterEach(() => {
    skillPathsFsState.active = false
  })

// IGitInfoReader 桩：本测试聚焦 skill 路径解析，不验证 git 摘要字段。
const noopGitInfoReader: IGitInfoReader = { readGitInfo: () => undefined, pruneStaleCache: () => {} }

// ── Helpers ────────────────────────────────────────────────────────

/** Extract --skill values from spawn args array */
function extractSkillArgs(args: string[]): string[] {
  const skills: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--skill' && i + 1 < args.length) {
      skills.push(args[i + 1])
    }
  }
  return skills
}

function resetMocks(): void {
  mockSkillPaths.length = 0
  spawnArgsCapture.length = 0
  existingPaths.clear()
  mockScannedSessions.length = 0
}

/** Create a SessionService with mocked deps */
async function createSessionService() {
  const { ProcessManager } = await import('../../infra/pi/process-manager.js')
  const { SessionService } = await import('../session/session-service.js')
  const pm = new ProcessManager('/tmp')
  const noopBroker = { send: vi.fn(), broadcast: vi.fn(), sendError: vi.fn() }
  return new SessionService(pm, noopBroker as never, () => ({ attach: vi.fn(), detach: vi.fn() }), '/tmp', { getExtensionPaths: vi.fn().mockResolvedValue([]) } as never, new PiConfigStore(), new PiSessionStore(), noopGitInfoReader, {} as never)
}

// ── Tests ──────────────────────────────────────────────────────────

describe('skillPaths passing chain', () => {
  let savedPackaged: string | undefined

  // TAIJI_AGENT_PACKAGED 删除覆盖本 describe 全部用例（含头部 3 个 RpcClient 用例，行为不变）。
  // SessionService 模块图预加载（原文件级 beforeAll 的两个动态 import）已下沉到下方门控
  // describe 的 beforeAll——门控关闭时该 hook 不执行，本地默认单测零装载（不再付 ~3s
  // 全模块图冷编译，动机详注见门控 describe 内）。
  beforeAll(() => {
    savedPackaged = process.env.TAIJI_AGENT_PACKAGED
    delete process.env.TAIJI_AGENT_PACKAGED
  })

  afterAll(() => {
    if (savedPackaged !== undefined) process.env.TAIJI_AGENT_PACKAGED = savedPackaged
  })

  beforeEach(() => {
    resetMocks()
  })

  it('RpcClient passes --skill args for each skillPath', async () => {
    const { RpcClient } = await import('../../infra/pi/rpc-client.js')

    const client = new RpcClient({
      cwd: '/project',
      sessionId: 's-skills-1',
      skillPaths: ['/skills/skill-a', '/skills/skill-b'],
    })

    try { await client.start() } catch { /* expected: immediate exit */ }

    expect(spawnArgsCapture.length).toBe(1)
    const skillArgs = extractSkillArgs(spawnArgsCapture[0].args)
    expect(skillArgs).toEqual(['/skills/skill-a', '/skills/skill-b'])
  })

  it('RpcClient omits --skill when skillPaths is empty', async () => {
    const { RpcClient } = await import('../../infra/pi/rpc-client.js')

    const client = new RpcClient({ cwd: '/project', sessionId: 's-skills-2', skillPaths: [] })

    try { await client.start() } catch { /* expected */ }

    expect(spawnArgsCapture.length).toBe(1)
    const skillArgs = extractSkillArgs(spawnArgsCapture[0].args)
    expect(skillArgs).toEqual([])
  })

  it('RpcClient omits --skill when skillPaths is undefined', async () => {
    const { RpcClient } = await import('../../infra/pi/rpc-client.js')

    const client = new RpcClient({ cwd: '/project', sessionId: 's-skills-3' })

    try { await client.start() } catch { /* expected */ }

    expect(spawnArgsCapture.length).toBe(1)
    const skillArgs = extractSkillArgs(spawnArgsCapture[0].args)
    expect(skillArgs).toEqual([])
  })


/**
 * 集成门控说明（TAIJI_TEST_INTEGRATION，SSOT = test-guard/integration-gate.ts）：
 * 本簇用例经 createSessionService() 动态 import session-service 真模块图（session-lifecycle /
 * process-manager / rpc-client 全链），冷编译成本由簇内首个用例支付——runtime 全量满并行
 * 落盘 junit 实测 2.71s（超默认组 2s 阈值，docs/TEST-STRATEGY.md「新写测试判据」），后续
 * 用例命中 vite 变换缓存仅毫秒级；单跑本文件首例 972ms 同形态。判据第三档（负载下拉长无
 * 稳定上界）不满足单测层「只测逻辑、高负载极快」定位，且只挂首例会把冷编译成本转嫁给簇内
 * 下一例，故整簇挂门控：本地默认跳过，CI 与按改动范围触发时 TAIJI_TEST_INTEGRATION=1
 * 真跑（run 命令见 e2e-map E2E-INTEG-72）。
 * 文件头部三个 RpcClient 用例（spawn 全 mock、无 session-service 模块图）留无门控默认组。
 * [2026-12-03 零装载下沉] 原文件级 beforeAll 的两个动态 import（process-manager /
 * session-service 模块图预热）移入本 describe 的 beforeAll——门控关闭时本 describe
 * 连同 hooks 一起 skip，装载成本归零；门开时预热语义不变（成本计入 hookTimeout）。
 */
  describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
    `SessionService skillPaths 传递链（session-service 真模块图冷编译）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
    () => {
    // SessionService 模块图预加载：createSessionService 的 await import(session-service.js)
    // 首次执行 = 全模块图 transform + 装载，安静机器 ~3s（探针实测 2.8s），gate 全量满载
    // （257 文件 9 worker）下放大 2-3 倍——首个执行该 import 的用例独自承担这笔成本，超
    // vitest 默认 5s testTimeout 超时（本轮 gate 失败与「2 例负载敏感 flaky」的根因）。
    // 挪进 beforeAll 后成本计入 hookTimeout（默认 10s，此处显式 30s 留满载余量），用例内
    // import 命中模块缓存为微秒级，超时窗内只剩业务断言。
    beforeAll(async () => {
      await import('../../infra/pi/process-manager.js')
      await import('../session/session-service.js')
    }, 30_000)

    it('getSkillPaths passes configured skill dirs to spawned process', async () => {
      const service = await createSessionService()

      const skillDirA = '/project/.agents/skills/skill-a'
      const skillDirB = '/project/.agents/skills/skill-b'

      // pi-config-bridge.getSkillPaths() returns these paths directly
      mockSkillPaths.push(skillDirA, skillDirB)

      // These paths must "exist" on filesystem for validation.
      // cwd 必须登记：F7（remote-host-parity）后 resolveCreateCwd 对不存在的显式 cwd
      // 抛 cwd_not_found 零创建（原 INV-7 静默降级 homedir 已退役）——本文件 node:fs
      // 为完全替换式 mock，真实 mkdtempSync 目录对 existsSync 不可见，登记 = 建目录语义。
      existingPaths.add(path.normalize('/project'))
      existingPaths.add(path.normalize(skillDirA))
      existingPaths.add(path.normalize(skillDirB))

      try {
        await service.create('/project')
      } catch {
        // create() calls get_state which fails since mock proc exits immediately
      }

      expect(spawnArgsCapture.length).toBeGreaterThanOrEqual(1)
      const skillArgs = extractSkillArgs(spawnArgsCapture[0].args)
      expect(skillArgs).toEqual([skillDirA, skillDirB])
    })

    it('no --skill args when no skill paths configured', async () => {
      const service = await createSessionService()

      // cwd 必须登记（F7 cwd_not_found 校验，语义同上）
      existingPaths.add(path.normalize('/empty-project'))
      // No skill paths configured
      try {
        await service.create('/empty-project')
      } catch {
        // expected
      }

      expect(spawnArgsCapture.length).toBeGreaterThanOrEqual(1)
      const skillArgs = extractSkillArgs(spawnArgsCapture[0].args)
      expect(skillArgs).toEqual([])
    })

    it('restoreSession passes skillPaths to spawned process', async () => {
      const service = await createSessionService()

      const skillDirA = '/project/.agents/skills/skill-a'
      mockSkillPaths.push(skillDirA)
      // 路径必须“存在”于文件系统才能通过 existsSync 过滤
      existingPaths.add(path.normalize(skillDirA))

      // Set up a scanned session for restoreSession to find
      mockScannedSessions.push({
        id: 'existing-session-id',
        filePath: '/mock/home/.taiji/sessions/test.jsonl',
        cwd: '/project',
        timestamp: new Date().toISOString(),
        name: null,
        lastModified: Date.now(),
        size: 100,
      })

      try {
        await service.restoreSession('existing-session-id')
      } catch {
        // restoreSession calls switch_session which fails since mock proc exits
      }

      // restoreSession should have spawned with skill args
      expect(spawnArgsCapture.length).toBeGreaterThanOrEqual(1)
      const lastSpawn = spawnArgsCapture[spawnArgsCapture.length - 1]
      const skillArgs = extractSkillArgs(lastSpawn.args)
      expect(skillArgs).toEqual([skillDirA])
    })

    // ── W1（cw-2026-07-21-scan-project-agents-skills）：getSkillPaths(cwd) 相对路径 resolve ──
    // 修复现状 bug：getSkillPaths(_cwd) 忽略 cwd 参数，discovery.json 中的相对路径（.agents/skills）
    // 按 runtime 进程 cwd 解析（app.getAppPath/resourcesPath），在该 cwd 下不存在被 filter 掉 →
    // pi 启动 --skill 参数为空 → pi 加载不到项目 skill。
    // 修复：相对路径按传入的 session cwd resolve 成绝对路径再 existsSync filter。
    describe('getSkillPaths relative-path cwd resolution (W1, AC-1/AC-2/AC-3)', () => {
      it('AC-1: 相对路径 .agents/skills 按 cwd resolve，<cwd>/.agents/skills 存在时返回该绝对路径', async () => {
        const service = await createSessionService()
        // discovery 配置含相对路径（用户现状）
        mockSkillPaths.push('.agents/skills')
        // session-lifecycle 会 existsSync(cwd) 检查，cwd 必须存在才不 fallback home
        existingPaths.add(path.normalize('/user-project'))
        // 模拟 <sessionCwd>/.agents/skills 存在（resolve 后的绝对路径）
        const resolved = path.resolve('/user-project', '.agents/skills')
        existingPaths.add(path.normalize(resolved))

        try {
          await service.create('/user-project')
        } catch {
          // create 调 get_state mock 立即 exit，预期抛
        }

        expect(spawnArgsCapture.length).toBeGreaterThanOrEqual(1)
        const skillArgs = extractSkillArgs(spawnArgsCapture[0].args)
        // 关键断言：相对路径被 resolve 成 <cwd>/.agents/skills 绝对路径注入 --skill
        expect(skillArgs).toEqual([resolved])
      })

      it('AC-2: <cwd>/.agents/skills 不存在时 filter 掉（不注入不存在的路径）', async () => {
        const service = await createSessionService()
        mockSkillPaths.push('.agents/skills')
        // cwd 本身存在（避免 session-lifecycle fallback），但 .agents/skills 不存在
        existingPaths.add(path.normalize('/empty-project'))
        try {
          await service.create('/empty-project')
        } catch {
          // expected
        }

        expect(spawnArgsCapture.length).toBeGreaterThanOrEqual(1)
        const skillArgs = extractSkillArgs(spawnArgsCapture[0].args)
        expect(skillArgs).toEqual([])
      })

      it('AC-3: 绝对路径（如 /global/skills）不依赖 cwd，直接 existsSync', async () => {
        const service = await createSessionService()
        const absPath = '/global/.pi/agent/skills'
        mockSkillPaths.push(absPath)
        existingPaths.add(path.normalize('/some-cwd'))
        existingPaths.add(path.normalize(absPath))

        try {
          await service.create('/some-cwd')
        } catch {
          // expected
        }

        expect(spawnArgsCapture.length).toBeGreaterThanOrEqual(1)
        const skillArgs = extractSkillArgs(spawnArgsCapture[0].args)
        // 绝对路径原样注入，不经 cwd resolve
        expect(skillArgs).toEqual([absPath])
      })

      it('AC-1 补充：混合相对+绝对路径，各自正确处理', async () => {
        const service = await createSessionService()
        const absPath = '/global/skills'
        mockSkillPaths.push('.agents/skills', absPath)
        existingPaths.add(path.normalize('/proj'))
        const resolved = path.resolve('/proj', '.agents/skills')
        existingPaths.add(path.normalize(resolved))
        existingPaths.add(path.normalize(absPath))

        try {
          await service.create('/proj')
        } catch {
          // expected
        }

        expect(spawnArgsCapture.length).toBeGreaterThanOrEqual(1)
        const skillArgs = extractSkillArgs(spawnArgsCapture[0].args)
        expect(skillArgs).toEqual([resolved, absPath])
      })

      // R1（review fix）：~/xxx 家目录前缀展开（与 W2 loadSkills 对称）
      it('R1: ~/xxx 前缀路径 expandHome 展开后 existsSync（不 resolve 到 cwd 下）', async () => {
        const service = await createSessionService()
        // discovery.json 实际配置用 ~ 前缀（如 ~/.pi/agent/skills）
        mockSkillPaths.push('~/.agents/skills')
        // mock home 是 /mock/home（node:os homedir mock），展开后 = /mock/home/.agents/skills
        existingPaths.add(path.normalize('/mock/home/.agents/skills'))
        // cwd 必须存在（避免 session-lifecycle fallback）
        existingPaths.add(path.normalize('/proj'))

        try {
          await service.create('/proj')
        } catch {
          // expected
        }

        expect(spawnArgsCapture.length).toBeGreaterThanOrEqual(1)
        const skillArgs = extractSkillArgs(spawnArgsCapture[0].args)
        // 关键断言：~/.agents/skills 展开为 /mock/home/.agents/skills（不是 /proj/~/.agents/skills 错位）
        expect(skillArgs).toEqual(['/mock/home/.agents/skills'])
      })
    })
  })
})
})


// ======================================================================
// ← test/skill-registry.test.ts
// ======================================================================

describe('skill-registry', () => {
describe('skillRegistry (W1)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    configRoots.length = 0
  })

  it('U1: getGlobalSkills 返回启动扫描的 skill', async () => {
    const { SkillRegistry } = await import('../skill-registry.js')
    const reg = new SkillRegistry({
      configStore: { getSkillPaths: () => [], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }) } as never,
      configDir: '/cfg',
      sessionService: { getActiveSessionIds: () => [] } as never,
    })
    await reg.initGlobal()
    const skills = reg.getGlobalSkills()
    expect(Array.isArray(skills)).toBe(true)
    // config-service 已 mock（返回 []），此处只验证 initGlobal 不抛错 + 返回数组
  })

  it('U2: projectCache 懒加载 + cwd 隔离（同 cwd 二次命中缓存）', async () => {
    const { SkillRegistry } = await import('../skill-registry.js')
    const scanSpy = vi.fn().mockResolvedValue([])
    const reg = new SkillRegistry({
      configStore: { getSkillPaths: () => [], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }) } as never,
      configDir: '/cfg',
      sessionService: { getActiveSessionIds: () => [] } as never,
      _scanFn: scanSpy,
    } as never)
    await reg.getProjectSkills('/proj-a')
    await reg.getProjectSkills('/proj-a') // 命中缓存
    await reg.getProjectSkills('/proj-b')
    expect(scanSpy).toHaveBeenCalledTimes(2) // proj-a 一次，proj-b 一次（proj-a 二次命中缓存）
  })

  it('U3: onChange 回调注册 + 触发通知 affectedSessions', async () => {
    const { SkillRegistry } = await import('../skill-registry.js')
    const reg = new SkillRegistry({
      configStore: { getSkillPaths: () => [], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }) } as never,
      configDir: '/cfg',
      sessionService: { getActiveSessionIds: () => ['sid-a', 'sid-b'] } as never,
    } as never)
    const onChangeSpy = vi.fn()
    reg.onChange(onChangeSpy)
    // 模拟全局目录变动
    await reg._notifyGlobalChange()
    expect(onChangeSpy).toHaveBeenCalledWith({ scope: 'global', affectedSessionIds: ['sid-a', 'sid-b'] })
  })

  it('U4: getProjectSkills 只 watch 项目 skill 子目录，不递归 watch 整个 cwd（EMFILE 根因防护）', async () => {
    const chokidar = await import('chokidar')
    const { SkillRegistry } = await import('../skill-registry.js')
    // 创建临时 cwd：含 .taiji/skills（应被 watch）和 node_modules（绝不该被 watch，fd 爆炸源）
    const cwd = mkdtempSync(join(tmpdir(), 'skill-reg-u4-'))
    mkdirSync(join(cwd, '.taiji', 'skills'), { recursive: true })
    mkdirSync(join(cwd, 'node_modules', 'some-pkg'), { recursive: true })
    const reg = new SkillRegistry({
      configStore: { getSkillPaths: () => [], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }) } as never,
      configDir: '/cfg',
      sessionService: { getActiveSessionIds: () => [] } as never,
      _scanFn: vi.fn().mockResolvedValue([]),
    } as never)
    try {
      await reg.getProjectSkills(cwd)
      expect(chokidar.watch).toHaveBeenCalledTimes(1)
      const watchArgs = vi.mocked(chokidar.watch).mock.calls[0]
      const watchedPaths = watchArgs[0] as string[]
      // 核心断言：watch 的是 skill 子目录，不是整个 cwd（原 bug）
      expect(watchedPaths).toContain(join(cwd, '.taiji', 'skills'))
      expect(watchedPaths).not.toContain(cwd)
      // options 断言：ignored 正则 + ignoreInitial:true（防几余重扫 + node_modules 排除被删）+
      // persistent:true（原生事件驱动，无常驻 stat 轮询）
      expect(watchArgs[1]).toMatchObject({
        ignored: expect.any(RegExp),
        ignoreInitial: true,
        persistent: true,
      })
    } finally {
      reg.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('U5: watcher 连续同类错误达 MAX_WATCHER_ERRORS 后熔断 close（防 EMFILE 死循环刷屏）', async () => {
    const chokidar = await import('chokidar')
    const { SkillRegistry } = await import('../skill-registry.js')
    const cwd = mkdtempSync(join(tmpdir(), 'skill-reg-u5-'))
    mkdirSync(join(cwd, '.taiji', 'skills'), { recursive: true })
    // 持有 fakeWatcher 引用以便手动 emit error
    const fakeWatcher = new EventEmitter()
    const closeSpy = vi.fn().mockResolvedValue(undefined)
    ;(fakeWatcher as unknown as { close: ReturnType<typeof vi.fn> }).close = closeSpy
    vi.mocked(chokidar.watch).mockReturnValueOnce(fakeWatcher as never)
    const reg = new SkillRegistry({
      configStore: { getSkillPaths: () => [], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }) } as never,
      configDir: '/cfg',
      sessionService: { getActiveSessionIds: () => [] } as never,
      _scanFn: vi.fn().mockResolvedValue([]),
    } as never)
    const emfile = () => Object.assign(new Error('too many open files'), { code: 'EMFILE' })
    try {
      await reg.getProjectSkills(cwd)
      // 连续 4 次同类错误：未达阈值（MAX_WATCHER_ERRORS=5），不熔断
      for (let i = 0; i < 4; i++) fakeWatcher.emit('error', emfile())
      expect(closeSpy).not.toHaveBeenCalled()
      // 第 5 次达阈值 → 熔断 close
      fakeWatcher.emit('error', emfile())
      expect(closeSpy).toHaveBeenCalledTimes(1)
    } finally {
      reg.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('U6: getProjectSkills 并发同 cwd 去重——只 scan 一次 + 只 watch 一次（防 TOCTOU watcher 泄漏）', async () => {
    const chokidar = await import('chokidar')
    const { SkillRegistry } = await import('../skill-registry.js')
    const cwd = mkdtempSync(join(tmpdir(), 'skill-reg-u6-'))
    mkdirSync(join(cwd, '.taiji', 'skills'), { recursive: true })
    // scanFn 加人为延迟，让多个 getProjectSkills 调用同时处于 in-flight 窗口
    let resolveScan!: (v: []) => void
    const scanSpy = vi.fn(
      () => new Promise<[]>(resolve => { resolveScan = resolve as (v: []) => void }),
    )
    const reg = new SkillRegistry({
      configStore: { getSkillPaths: () => [], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }) } as never,
      configDir: '/cfg',
      sessionService: { getActiveSessionIds: () => [] } as never,
      _scanFn: scanSpy,
    } as never)
    try {
      // 三个并发调用，全部在 scanFn resolve 前发出
      const p1 = reg.getProjectSkills(cwd)
      const p2 = reg.getProjectSkills(cwd)
      const p3 = reg.getProjectSkills(cwd)
      resolveScan([])
      await Promise.all([p1, p2, p3])
      // in-flight 去重：三个调用共享同一次 scan + 同一次 watch
      expect(scanSpy).toHaveBeenCalledTimes(1)
      expect(chokidar.watch).toHaveBeenCalledTimes(1)
    } finally {
      reg.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('W3: 缓存命中时补查新建的 skill 目录——补挂 watcher + 重扫缓存', async () => {
    const chokidar = await import('chokidar')
    const { SkillRegistry } = await import('../skill-registry.js')
    const cwd = mkdtempSync(join(tmpdir(), 'skill-reg-w3-'))
    // scanFn 返回空——本用例只验证「补挂 watcher + 重扫触发」，不关心扫到的 skill 内容
    const scanSpy = vi.fn().mockResolvedValue([])
    const reg = new SkillRegistry({
      configStore: { getSkillPaths: () => [], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }) } as never,
      configDir: '/cfg',
      sessionService: { getActiveSessionIds: () => [] } as never,
      _scanFn: scanSpy,
    } as never)
    try {
      // 首次扫描：无 skill 目录 → dirs 为空 → 不挂 watcher，缓存空数组
      await reg.getProjectSkills(cwd)
      expect(chokidar.watch).not.toHaveBeenCalled()
      expect(scanSpy).toHaveBeenCalledTimes(1)
      // 用户后续创建 skill 目录（首次扫描时不存在，现在出现）
      mkdirSync(join(cwd, '.taiji', 'skills'), { recursive: true })
      // 再次调用：命中缓存，但检测到「应 watch 但无 watcher」→ 异步补挂 watcher + 重扫
      // setupProjectWatcher 同步注册 watcher 后 scanFn 被同步调用（await 前），放此处的断言可立即生效
      await reg.getProjectSkills(cwd)
      expect(chokidar.watch).toHaveBeenCalledTimes(1)
      expect(scanSpy).toHaveBeenCalledTimes(2)
    } finally {
      reg.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('W4: watcher 熔断后推终态通知（上游感知 skill 列表已停更）', async () => {
    const chokidar = await import('chokidar')
    const { SkillRegistry } = await import('../skill-registry.js')
    const cwd = mkdtempSync(join(tmpdir(), 'skill-reg-w4-'))
    mkdirSync(join(cwd, '.taiji', 'skills'), { recursive: true })
    const fakeWatcher = new EventEmitter()
    ;(fakeWatcher as unknown as { close: () => Promise<void> }).close = () => Promise.resolve()
    vi.mocked(chokidar.watch).mockReturnValueOnce(fakeWatcher as never)
    const reg = new SkillRegistry({
      configStore: { getSkillPaths: () => [], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }) } as never,
      configDir: '/cfg',
      sessionService: {
        getActiveSessionIds: () => ['sid-x'],
        getSessionCwd: (sid: string) => (sid === 'sid-x' ? cwd : undefined),
      } as never,
      _scanFn: vi.fn().mockResolvedValue([]),
    } as never)
    const onChangeSpy = vi.fn()
    reg.onChange(onChangeSpy)
    const emfile = () => Object.assign(new Error('too many open files'), { code: 'EMFILE' })
    try {
      await reg.getProjectSkills(cwd)
      // 5 次同类错误 → 熔断 → notifyProjectChange(cwd) → affected = cwd 匹配的 ['sid-x']
      for (let i = 0; i < 5; i++) fakeWatcher.emit('error', emfile())
      expect(onChangeSpy).toHaveBeenCalledWith({ scope: 'project', cwd, affectedSessionIds: ['sid-x'] })
    } finally {
      reg.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('S5: 全局扫描（projectRoot 空串）不传 process.cwd()，避免项目 skill 混入 globalCache', async () => {
    const { SkillRegistry } = await import('../skill-registry.js')
    const reg = new SkillRegistry({
      configStore: { getSkillPaths: () => [], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }) } as never,
      configDir: '/cfg',
      sessionService: { getActiveSessionIds: () => [] } as never,
    })
    await reg.initGlobal()
    // defaultScanFn 经 mock ConfigService 捕获构造 root
    expect(configRoots).toHaveLength(1)
    // 核心断言：全局扫描的 root 绝不能是 process.cwd()（否则 cwd 下项目 skill 混入 globalCache，
    // 且这些条目不被全局 watcher 监听 → 缓存与磁盘发散）
    expect(configRoots[0]).not.toBe(process.cwd())
    // S5 用 os.tmpdir() 下不存在的子路径作为 root
    expect(configRoots[0]).toContain(tmpdir())
  })
})

// ── W2：runtime 侧重建 watcher + onChange 携带变更详情 + 广播失效信号 ──
// TC1: rebuildGlobal 重挂 watcher 含新路径（settings 改 skill 扫描路径后调用）
// TC2: rebuildGlobal close 旧 watcher（避免 fd 泄漏）
// TC3: invalidateAllProjects 清空 projectCache + projectWatchers
// TC4: onChange 收到 SkillChangeEvent 对象（global/project 两种 scope）
describe('skillRegistry (W2 rebuild)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('TC1: rebuildGlobal 重挂 watcher 含新路径（新 skillDir 纳入 watch 视野）', async () => {
    const chokidar = await import('chokidar')
    const { SkillRegistry } = await import('../skill-registry.js')
    // 准备两个全局 skill 目录（模拟 settings 改路径后新增的目录）
    const dirA = mkdtempSync(join(tmpdir(), 'skill-w2-tc1-a-'))
    const dirB = mkdtempSync(join(tmpdir(), 'skill-w2-tc1-b-'))
    // 动态切 configStore：initGlobal 时只 watch [dirA]；rebuildGlobal 后 watch [dirA, dirB]
    const currentDirs = { value: [dirA] }
    const reg = new SkillRegistry({
      configStore: {
        getSkillPaths: () => currentDirs.value,
        getPiAgentDir: () => '/pi',
        getSkillPathScopes: () => ({ projectPaths: [], globalPaths: currentDirs.value }),
      } as never,
      configDir: '/cfg',
      sessionService: { getActiveSessionIds: () => [] } as never,
      _scanFn: vi.fn().mockResolvedValue([]),
    } as never)
    try {
      await reg.initGlobal()
      // initGlobal 后清空 watch 调用计数，便于隔离 rebuildGlobal 的调用
      vi.mocked(chokidar.watch).mockClear()
      // 模拟 settings 改路径：新增 dirB
      currentDirs.value = [dirA, dirB]
      await reg.rebuildGlobal()
      // rebuildGlobal 应重新挂一次 watcher
      expect(chokidar.watch).toHaveBeenCalledTimes(1)
      const watchArgs = vi.mocked(chokidar.watch).mock.calls[0]
      const watchedPaths = watchArgs[0] as string[]
      // 核心：新路径 dirB 纳入 watch 视野（rebuild 读最新 configStore）
      expect(watchedPaths).toContain(dirA)
      expect(watchedPaths).toContain(dirB)
    } finally {
      reg.dispose()
      rmSync(dirA, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      rmSync(dirB, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('TC2: rebuildGlobal close 旧 watcher（避免 fd 泄漏）', async () => {
    const chokidar = await import('chokidar')
    const { SkillRegistry } = await import('../skill-registry.js')
    const dir = mkdtempSync(join(tmpdir(), 'skill-w2-tc2-'))
    const reg = new SkillRegistry({
      configStore: { getSkillPaths: () => [dir], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [dir] }) } as never,
      configDir: '/cfg',
      sessionService: { getActiveSessionIds: () => [] } as never,
      _scanFn: vi.fn().mockResolvedValue([]),
    } as never)
    // 用自定义 watcher 覆盖默认 mock：close 为 spy，便于断言 rebuildGlobal 是否 close 了旧 watcher
    const oldWatcher = new EventEmitter()
    const closeSpy = vi.fn().mockResolvedValue(undefined)
    ;(oldWatcher as unknown as { close: ReturnType<typeof vi.fn> }).close = closeSpy
    vi.mocked(chokidar.watch).mockReturnValueOnce(oldWatcher as never)
    try {
      await reg.initGlobal()
      // 重建：应 close 旧 watcher
      await reg.rebuildGlobal()
      expect(closeSpy).toHaveBeenCalledTimes(1)
    } finally {
      reg.dispose()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('TC2b: rebuildGlobal scanFn 失败时 watcher 仍挂上 + globalCache 保留旧值（兜底防断链）', async () => {
    const chokidar = await import('chokidar')
    const { SkillRegistry } = await import('../skill-registry.js')
    // 准备一个真实存在的全局 skill 目录（让 setupGlobalWatcher 真正挂 watcher）
    const dir = mkdtempSync(join(tmpdir(), 'skill-w2-tc2b-'))
    const skill1 = { id: 'skill-1', name: 'Skill One' }
    const reg = new SkillRegistry({
      configStore: { getSkillPaths: () => [dir], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [dir] }) } as never,
      configDir: '/cfg',
      sessionService: { getActiveSessionIds: () => ['sid-tc2b'] } as never,
      // initGlobal 返回 [skill1]；rebuildGlobal 第二次调用（index=1）抛错
      _scanFn: vi.fn()
        .mockResolvedValueOnce([skill1])
        .mockRejectedValueOnce(new Error('scan boom')),
    } as never)
    const onChangeSpy = vi.fn()
    reg.onChange(onChangeSpy)
    try {
      // initGlobal 成功，globalCache = [skill1]
      await reg.initGlobal()
      expect(reg.getGlobalSkills()).toEqual([skill1])
      const watchCountAfterInit = vi.mocked(chokidar.watch).mock.calls.length

      // rebuildGlobal 时 scanFn 抛错
      await reg.rebuildGlobal()

      // 核心 1：watcher 仍挂上（setupGlobalWatcher 在 finally 执行）——
      // 新 watch 调用产生，证明监听链未断
      expect(vi.mocked(chokidar.watch).mock.calls.length).toBeGreaterThan(watchCountAfterInit)
      // 核心 2：globalCache 仍为旧值 [skill1]（未被空值覆盖，scanFn 失败保留旧值）
      expect(reg.getGlobalSkills()).toEqual([skill1])
      // 核心 3：notifyGlobalChange 仍被调用（上游仍收到变更事件）
      expect(onChangeSpy).toHaveBeenCalledWith({
        scope: 'global',
        affectedSessionIds: ['sid-tc2b'],
      })
    } finally {
      reg.dispose()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('TC3: invalidateAllProjects 清空 projectCache + close 所有 project watcher', async () => {
    const { SkillRegistry } = await import('../skill-registry.js')
    const cwdA = mkdtempSync(join(tmpdir(), 'skill-w2-tc3-a-'))
    const cwdB = mkdtempSync(join(tmpdir(), 'skill-w2-tc3-b-'))
    mkdirSync(join(cwdA, '.taiji', 'skills'), { recursive: true })
    mkdirSync(join(cwdB, '.taiji', 'skills'), { recursive: true })
    const scanSpy = vi.fn().mockResolvedValue([])
    const reg = new SkillRegistry({
      configStore: { getSkillPaths: () => [], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }) } as never,
      configDir: '/cfg',
      sessionService: { getActiveSessionIds: () => [] } as never,
      _scanFn: scanSpy,
    } as never)
    // 自定义 watcher（带 close spy）覆盖默认 mock，断言 invalidateAllProjects close 了所有 watcher
    const watcherA = new EventEmitter()
    const closeSpyA = vi.fn().mockResolvedValue(undefined)
    ;(watcherA as unknown as { close: ReturnType<typeof vi.fn> }).close = closeSpyA
    const watcherB = new EventEmitter()
    const closeSpyB = vi.fn().mockResolvedValue(undefined)
    ;(watcherB as unknown as { close: ReturnType<typeof vi.fn> }).close = closeSpyB
    const chokidar = await import('chokidar')
    vi.mocked(chokidar.watch)
      .mockReturnValueOnce(watcherA as never)
      .mockReturnValueOnce(watcherB as never)
    try {
      // 首次扫描两个项目，各自挂 watcher + 缓存
      await reg.getProjectSkills(cwdA)
      await reg.getProjectSkills(cwdB)
      // invalidateAllProjects：close 所有 watcher + 清缓存
      reg.invalidateAllProjects()
      expect(closeSpyA).toHaveBeenCalledTimes(1)
      expect(closeSpyB).toHaveBeenCalledTimes(1)
      // 清空后再次 getProjectSkills：scanFn 应被重新调用（缓存已清，重新扫描）
      const scanBefore = scanSpy.mock.calls.length
      await reg.getProjectSkills(cwdA)
      expect(scanSpy.mock.calls.length).toBeGreaterThan(scanBefore)
    } finally {
      reg.dispose()
      rmSync(cwdA, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      rmSync(cwdB, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('TC3b: invalidateAllProjects 清空 projectInFlight + project debounce timers（防竞态写回陈旧缓存）', async () => {
    const chokidar = await import('chokidar')
    const { SkillRegistry } = await import('../skill-registry.js')
    // 用「分阶段 scanFn」模拟竞态：第一次调用挂起（in-flight），第二次（invalidate 后重扫）立即返回 []。
    let resolveFirstScan!: (v: SkillInfo[]) => void
    const firstScan = new Promise<SkillInfo[]>((r) => { resolveFirstScan = r })
    const staleSkills: SkillInfo[] = [{ id: 'stale', name: 'Stale' } as SkillInfo]
    let scanCallCount = 0
    const scanFn = vi.fn((_root: string): Promise<SkillInfo[]> => {
      scanCallCount++
      return scanCallCount === 1 ? firstScan : Promise.resolve([])
    })
    const cwd = mkdtempSync(join(tmpdir(), 'skill-w2-tc3b-'))
    const reg = new SkillRegistry({
      configStore: { getSkillPaths: () => [], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }) } as never,
      configDir: '/cfg',
      sessionService: { getActiveSessionIds: () => [] } as never,
      _scanFn: scanFn,
    } as never)
    try {
      // 1. 发起 getProjectSkills（in-flight，scanFn 未 resolve）
      const p = reg.getProjectSkills(cwd)
      // 让 (async)() 进入 await scanFn
      await Promise.resolve()
      // 2. 调 invalidateAllProjects：清 projectCache + projectWatchers + projectInFlight + project debounce
      reg.invalidateAllProjects()
      // 3. resolveScan 传「陈旧 skill 列表」——模拟旧配置扫描结果
      resolveFirstScan(staleSkills)
      await p

      // 核心 1：in-flight 完成后旧结果（staleSkills）写不回缓存——
      // invalidateAllProjects 清了 projectInFlight，getProjectSkills 的检查检测到 key 已不存在，跳过 set。
      // 重新 getProjectSkills 触发新一次 scanFn（返回 []），缓存值应为空而非 staleSkills。
      const skillsAfter = await reg.getProjectSkills(cwd)
      expect(skillsAfter).toEqual([])
      // scanFn 被调用两次（首次 in-flight + invalidate 后重扫），证明缓存被清后确实重扫了
      expect(scanFn).toHaveBeenCalledTimes(2)

      // 核心 2：in-flight 期间不应再挂 watcher（检查跳过 setupProjectWatcher）——
      // invalidateAllProjects 后 watch 调用次数应为 0（首次 in-flight 检查跳过 + 重扫时项目无 skill 目录 dirs 为空）
      expect(chokidar.watch).not.toHaveBeenCalled()
    } finally {
      reg.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('TC4: onChange 收到 SkillChangeEvent 对象（global scope 带 affectedSessionIds / project scope 带 cwd）', async () => {
    const { SkillRegistry } = await import('../skill-registry.js')
    const cwd = '/proj-tc4'
    const reg = new SkillRegistry({
      configStore: { getSkillPaths: () => [], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }) } as never,
      configDir: '/cfg',
      sessionService: {
        getActiveSessionIds: () => ['sid-1', 'sid-2'],
        getSessionCwd: (sid: string) => (sid === 'sid-1' ? cwd : '/other'),
      } as never,
    } as never)
    const events: Array<{ scope: string; cwd?: string; affectedSessionIds: string[] }> = []
    reg.onChange((event) => events.push(event))

    // 全局变动：scope='global'，cwd 缺省，affectedSessionIds=全部活跃
    await reg.notifyGlobalChange()
    expect(events[0]).toMatchObject({ scope: 'global', affectedSessionIds: ['sid-1', 'sid-2'] })
    expect(events[0].cwd).toBeUndefined()

    // 项目变动：scope='project'，cwd 携带，affectedSessionIds=cwd 匹配的活跃 session
    await reg.notifyProjectChange(cwd)
    expect(events[1]).toMatchObject({ scope: 'project', cwd, affectedSessionIds: ['sid-1'] })
  })

  it('TC4b: rebuildGlobal 触发 onChange 广播 global scope（index.ts onChange 连线的等效验证）', async () => {
    const { SkillRegistry } = await import('../skill-registry.js')
    const dir = mkdtempSync(join(tmpdir(), 'skill-w2-tc4b-'))
    const reg = new SkillRegistry({
      configStore: { getSkillPaths: () => [dir], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }) } as never,
      configDir: '/cfg',
      // 真实 sessionService：返回活跃 session 列表（rebuildGlobal → notifyGlobalChange 会读它）
      sessionService: { getActiveSessionIds: () => ['sid-g1', 'sid-g2'] } as never,
      _scanFn: vi.fn().mockResolvedValue([]),
    } as never)
    const events: Array<{ scope: string; cwd?: string; affectedSessionIds: string[] }> = []
    reg.onChange((event) => events.push(event))
    try {
      await reg.initGlobal()
      events.length = 0 // 清掉 initGlobal 的副作用事件（initGlobal 不调 notifyGlobalChange，防御性清空）

      // 调 rebuildGlobal：内部 notifyGlobalChange → onChange 回调收到 { scope:'global', affectedSessionIds:[...] }
      await reg.rebuildGlobal()

      // 核心断言：global scope 广播链路通畅——rebuildGlobal 触发 onChange({scope:'global', ...})
      // （index.ts 用此回调调 server.broadcastSkillCacheInvalidated('global')；本 TC 用真 SkillRegistry
      // 验证 onChange 回调能被 rebuildGlobal 触发并携带 global scope，填补 TC5 只覆盖 project scope 的缺口）
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        scope: 'global',
        affectedSessionIds: ['sid-g1', 'sid-g2'],
      })
      expect(events[0].cwd).toBeUndefined()
    } finally {
      reg.dispose()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

describe('skill-registry D8-a watcher 归因日志（[skill-rescan] 行）', () => {
  // G4/S4：watcher 命中必须在 debounce 批边界落一行 `dir= event= affectedSessions=[...]`，
  // 与 skill-rescan 归因日志串因果。fake timers 推进 DEBOUNCE_MS(300)
  // 断言批合并（高频编辑不逐事件刷屏）与字段形态。

  /** 造一个测试持有的 fake watcher（同 U5 形态：EventEmitter + close stub）。 */
  const makeFakeWatcher = () => {
    const fakeWatcher = new EventEmitter()
    ;(fakeWatcher as unknown as { close: () => Promise<void> }).close = () => Promise.resolve()
    return fakeWatcher
  }

  it('project watcher：批内多事件合并为一行，affectedSessions 按 cwd 过滤，窗口内不落日志', async () => {
    vi.useFakeTimers()
    const chokidar = await import('chokidar')
    const { SkillRegistry } = await import('../skill-registry.js')
    const cwd = mkdtempSync(join(tmpdir(), 'skill-reg-d8a-p-'))
    mkdirSync(join(cwd, '.taiji', 'skills'), { recursive: true })
    const fakeWatcher = makeFakeWatcher()
    vi.mocked(chokidar.watch).mockReturnValueOnce(fakeWatcher as never)
    const reg = new SkillRegistry({
      configStore: { getSkillPaths: () => [], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }) } as never,
      configDir: '/cfg',
      sessionService: {
        getActiveSessionIds: () => ['sid-1', 'sid-2'],
        getSessionCwd: (sid: string) => (sid === 'sid-1' ? cwd : undefined),
      } as never,
      _scanFn: vi.fn().mockResolvedValue([]),
    } as never)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await reg.getProjectSkills(cwd)
      // 同一 debounce 窗口内 3 次事件（change×2 去重 + add×1）
      fakeWatcher.emit('all', 'change', join(cwd, '.taiji', 'skills', 'a', 'SKILL.md'))
      fakeWatcher.emit('all', 'add', join(cwd, '.taiji', 'skills', 'b', 'SKILL.md'))
      fakeWatcher.emit('all', 'change', join(cwd, '.taiji', 'skills', 'c', 'SKILL.md'))
      // 窗口内不逐事件落日志（D8 设计：高频编辑不刷屏）
      expect(logSpy).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(310) // DEBOUNCE_MS=300 + 余量
      const reloadLines = logSpy.mock.calls.map(c => c.join(' ')).filter(l => l.includes('[skill-rescan]'))
      // 批合并：3 事件 → 1 行；事件类型 Set 插入序去重（change,add）；affectedSessions 走
      // getSessionCwd 过滤（sid-1 匹配 cwd，sid-2 不匹配）
      expect(reloadLines).toEqual([
        `[skill-rescan] dir=project:${cwd} event=change,add affectedSessions=[sid-1]`,
      ])
    } finally {
      logSpy.mockRestore()
      reg.dispose()
      vi.useRealTimers()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('F1 类级兜底：定时器同步段（归因日志/受影响 session 计算）抛错 → 降级不崩，rescan 主链照常', async () => {
    // 44beb27cf 事故的类级防线：实例级修复（经宿主对象调用）只保住 getSessionCwd 一处
    // 解绑形态；任何后续往 logWatcherBatch / getAffectedSessionIds 同步段加的 throw 都会
    // 变成 uncaughtException 整机崩（TypeError 无 code，uncaught-policy 不容错）。
    // 本用例锁定：定时器回调同步段抛错时 console.error 降级 + notifyProjectChange 照常。
    vi.useFakeTimers()
    const chokidar = await import('chokidar')
    const { SkillRegistry } = await import('../skill-registry.js')
    const cwd = mkdtempSync(join(tmpdir(), 'skill-reg-f1-'))
    mkdirSync(join(cwd, '.taiji', 'skills'), { recursive: true })
    const fakeWatcher = makeFakeWatcher()
    vi.mocked(chokidar.watch).mockReturnValueOnce(fakeWatcher as never)
    // 单次抛错：logWatcherBatch 的 getAffectedSessionIds 调用抛（同步段），随后
    // notifyProjectChange 的同函数调用恢复正常（隔离「归因段 throw」与「通知段正常」）。
    let failNext = true
    const reg = new SkillRegistry({
      configStore: { getSkillPaths: () => [], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }) } as never,
      configDir: '/cfg',
      sessionService: {
        getActiveSessionIds: () => {
          if (failNext) {
            failNext = false
            throw new TypeError('simulated sync throw in timer callback')
          }
          return ['sid-1']
        },
        getSessionCwd: () => cwd,
      } as never,
      _scanFn: vi.fn().mockResolvedValue([]),
    } as never)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const events: string[] = []
    reg.onChange((e) => events.push(e.scope))
    try {
      await reg.getProjectSkills(cwd)
      fakeWatcher.emit('all', 'change', join(cwd, '.taiji', 'skills', 'a', 'SKILL.md'))
      await vi.advanceTimersByTimeAsync(310) // 若无兜底：uncaughtException 直接 fail 本测试
      expect(errSpy).toHaveBeenCalledTimes(1)
      expect(errSpy.mock.calls[0]!.join(' ')).toContain('watcher batch attribution failed')
      expect(events).toEqual(['project']) // rescan 主链（notifyProjectChange）不被归因失败吞掉
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
      reg.dispose()
      vi.useRealTimers()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('global watcher：dir=global，affectedSessions=全部活跃 session', async () => {
    vi.useFakeTimers()
    const chokidar = await import('chokidar')
    const { SkillRegistry } = await import('../skill-registry.js')
    const skillDir = mkdtempSync(join(tmpdir(), 'skill-reg-d8a-g-'))
    const fakeWatcher = makeFakeWatcher()
    vi.mocked(chokidar.watch).mockReturnValueOnce(fakeWatcher as never)
    const reg = new SkillRegistry({
      configStore: { getSkillPaths: () => [], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [skillDir] }) } as never,
      configDir: '/cfg',
      sessionService: { getActiveSessionIds: () => ['sid-g1', 'sid-g2'] } as never,
      _scanFn: vi.fn().mockResolvedValue([]),
    } as never)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await reg.initGlobal()
      fakeWatcher.emit('all', 'unlink', join(skillDir, 'gone', 'SKILL.md'))
      await vi.advanceTimersByTimeAsync(310)
      const reloadLines = logSpy.mock.calls.map(c => c.join(' ')).filter(l => l.includes('[skill-rescan]'))
      // global 变动影响所有活跃 session（无 cwd 过滤）
      expect(reloadLines).toEqual([
        `[skill-rescan] dir=global event=unlink affectedSessions=[sid-g1,sid-g2]`,
      ])
    } finally {
      logSpy.mockRestore()
      reg.dispose()
      vi.useRealTimers()
      rmSync(skillDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
})
