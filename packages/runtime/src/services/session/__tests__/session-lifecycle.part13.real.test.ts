/** @real-impl src/infra/pi/pi-config-store.ts, src/infra/pi/pi-paths.ts, src/infra/pi/session-file-locator.ts, src/infra/pi/session-file-utils.ts, src/infra/pi/session-store.ts, src/infra/system/trash.ts, src/interfaces.ts, src/services/file-service.ts, src/services/plugin-service/session-data-store.ts, src/services/ports/config.ts, src/services/ports/git-info.ts, src/services/ports/pi-engine.ts, src/services/ports/session.ts, src/services/preset-service.ts, src/services/session/background-task-reaper.ts, src/services/session/btw-service.ts, src/services/session/event-interpreter.ts, src/services/session/launch-params.ts, src/services/session/notify-claims.ts, src/services/session/outbox-store.ts, src/services/session/scheduler-shard-purge.ts, src/services/session/session-content-cascade.ts, src/services/session/session-delivery-registry.ts, src/services/session/session-entry-removal.ts, src/services/session/session-internal.ts, src/services/session/session-lifecycle.ts, src/services/session/session-list-query.ts, src/services/session/session-service.ts, src/services/session/session-state-query.ts, src/services/session/session-summary.ts, src/services/session/types.ts, src/services/workspace/workspace-service.ts, src/transport/session-manager-handler.ts, src/utils/errors.ts, src/utils/protocol-scheduler-store.ts */
// 机械合并产物（跨目录合并，相对路径已重算）；源文件见各节横幅。
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEmptyOutboxState, type OutboxState, type OutboxStorage } from '@zhushanwen/session-delivery'
import type { SessionManagerWatchRespondPayload } from '@zhushanwen/extension-protocol'
import { type SessionGroup, type SessionSummary } from '@taiji/shared'
import { getSessionStoreDir } from '@taiji/shared/paths'
import { getSessionsDir } from '../../../infra/pi/pi-paths.js'
import { extractLatestModelFromJsonl } from '../../../infra/pi/session-file-utils.js'
import { PiConfigStore } from '../../../infra/pi/pi-config-store.js'
import { persistSessionEnd, parseSessionHeader } from '../../../infra/pi/session-file-utils.js'
import { PiSessionStore } from '../../../infra/pi/session-store.js'
import type { IEventAdapter, IExtensionService } from '../../../interfaces.js'
import { SessionManagerHandler } from '../../../transport/session-manager-handler.js'
import { collectStderrTail, deliverRespondTargets, toWatchRespondPayload } from '../../../transport/session-manager-handler.js'
import { MODEL_NOT_CONFIGURED } from '../../../utils/errors.js'
import { schedulerStoreFilePath } from '../../../utils/protocol-scheduler-store.js'
import { findBtwLineFileByLayout, findBtwLineFileByPiSessionId, findCachedSessionFileById, findScannedSessionFileById } from '../../../infra/pi/session-file-locator.js'
import { _resetSessionMetaCacheForTest, invalidateScanDirCache } from '../../../infra/pi/session-file-utils.js'
import { resolveSessionContext } from '../../file-service.js'
import type { IConfigStore } from '../../ports/config.js'
import type { IGitInfoReader } from '../../ports/git-info.js'
import { IPiEngine, type IProcessManager } from '../../ports/pi-engine.js'
import type { ISessionStore } from '../../ports/session.js'
import type { PresetService } from '../../preset-service.js'
import { PresetResolution } from '../../preset-service.js'
import type { WorkspaceService } from '../../workspace/workspace-service.js'
import type { BtwLineRecord } from '../btw-service.js'
import { cascadeDeleteSessionContent } from '../session-content-cascade.js'
import type { SessionContentCascadeDeps } from '../session-content-cascade.js'
import { purgeSchedulerShard } from '../scheduler-shard-purge.js'
import { applySessionOccupancyTransition } from '../event-interpreter.js'
import { resolveLaunchPresetOptions } from '../launch-params.js'
import { createClaimLedger, type ClaimLedger, type SettleOutcome } from '../notify-claims.js'
import { createSessionDeliveryRegistry } from '../session-delivery-registry.js'
import type { SessionDeliveryRegistry } from '../session-delivery-registry.js'
import { ManagedSession, type ILifecycleSessionOps, type IManagedSessionRecord, type ISessionRegisterDeps } from '../session-internal.js'
import { SessionLifecycle } from '../session-lifecycle.js'
import { getMigrationGate, setMigrationGate } from '../session-lifecycle.js'
import { SessionListQueryService } from '../session-list-query.js'
import { SessionService } from '../session-service.js'
import { buildSessionSummary } from '../session-summary.js'
import { SessionStateQuery, SessionNotFoundError, type SessionStateColdReadTrace } from '../session-state-query.js'
import { SessionEntryRemovalOrchestrator } from '../session-entry-removal.js'
import type { IManagedSessionView, ScannedSession } from '../types.js'

// ── 合并的 hoisted mock 状态（pathMockMode 按源文件分节切换 mock 语义）──────
const activePoolRef = vi.hoisted(() => ({ current: null as { agentDir: string; sessionsRoot: string } | null }))
const treeTrashOrder = vi.hoisted(() => ({ events: [] as string[] }))
const sessionsDirMock = vi.hoisted(() => ({ value: '/mock/not-yet-initialized' }))
const sessionsDirMock_m2 = vi.hoisted(() => ({ value: '/mock/not-yet-initialized' }))
const currentSourceFile = vi.hoisted(() => ({ value: '' }))
const pathMockMode = vi.hoisted(() => ({ mode: '' }))

vi.mock('../warmup-pi-slot.js', () => {
  return {
    WARMUP_SLOT_SESSION_ID: 'warmup-pi-slot',
    WarmupPiSlot: class {
      take(): { kind: 'empty' } { return { kind: 'empty' } }
      warm(): void {}
    },
  }
})

vi.mock('../../../infra/pi/pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/pi-paths.js')>()
  return {
    ...actual,
    getPiAgentDir: () => {
      if (pathMockMode.mode === 'content') {
        const p = activePoolRef.current
        if (p === null) throw new Error('fixture pool not initialized')
        return p.agentDir
      }
      return actual.getPiAgentDir()
    },
    getSessionsDir: () => {
      if (pathMockMode.mode === 'content') {
        const p = activePoolRef.current
        if (p === null) throw new Error('fixture pool not initialized')
        return p.sessionsRoot
      }
      if (pathMockMode.mode === 'lifecycle2') {
        if (sessionsDirMock_m2.value !== '/mock/not-yet-initialized') return sessionsDirMock_m2.value
        return sessionsDirMock.value
      }
      return actual.getSessionsDir()
    },
  }
})

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, platform: () => 'linux' }
})

vi.mock('../../../infra/system/trash.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/system/trash.js')>()
  return {
    ...actual,
    trashDirectory: vi.fn((dirPath: string) => {
      treeTrashOrder.events.push(`treeTrash:${dirPath}`)
      return actual.trashDirectory(dirPath)
    }),
  }
})

vi.mock('../../plugin-service/session-data-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../plugin-service/session-data-store.js')>()
  return {
    ...actual,
    clearRemovedSessionData: vi.fn((sessionId: string) => {
      treeTrashOrder.events.push(`tombstone:${sessionId}`)
    }),
  }
})

vi.mock('../background-task-reaper.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../background-task-reaper.js')>()
  return { ...actual, reapSessionBackgroundTasks: vi.fn(async () => undefined) }
})

vi.mock('../../../infra/pi/session-file-locator.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/session-file-locator.js')>()
  return {
    ...actual,
    findScannedSessionFileById: vi.fn(actual.findScannedSessionFileById),
    findBtwLineFileByLayout: vi.fn(actual.findBtwLineFileByLayout),
  }
})


// ======================================================================
// ← src/services/session/__tests__/session-content-cascade.test.ts
// ======================================================================
describe('session-content-cascade', () => {
beforeEach(() => {
  pathMockMode.mode = 'content'
})
afterEach(() => {
  pathMockMode.mode = ''
})

// ── fixture 布局（D5 反转后：session 存储树 + pi 宿主树两棵）──────────────────
// root/
//   ext-sessions/                     # sessionStoreRoot（session 存储树）
//     <sid>/
//       subagents/sessions/<ts>_<saId>.jsonl(+sidecars)
//       subagents/records/<saId>.json + <saId>.events
//       attachments/  background-tasks/  session-view.md
//   agent/                            # agentDir（pi 宿主树）
//     sessions/<slug>/<name>.jsonl    # sessionsRoot 全池（主会话文件，布局不动）

const SUBAGENT_SIDECAR_EXTS = ['.binding', '.record-binding', '.agent.json', '.alive', '.state', '.cancelled', '.finalized'] as const

// 测试内 fixture 形状载体，非契约接口——类型别名（interface 会被 oe-assert 单实现初筛误拦，
// 同 terminal-lifecycle-cascade.test.ts 先例）。
type Pool = {
  root: string
  storeRoot: string
  agentDir: string
  sessionsRoot: string
  /** owner session 工作目录（scheduler 分片路径的 workspace 隔离键）。 */
  cwd: string
  /** 建 `<sessionsRoot>/<slug>/<name>.jsonl` 主会话文件并写入 lines。 */
  addMainSession: (slug: string, name: string, lines: string[]) => string
  /** seed 一个子代理文件族（新布局：`<root>/<sid>/subagents/`）。 */
  seedSubagentFamily: (sid: string, saId: string) => {
    sessionFile: string
    sidecars: string[]
    manifest: string
    events: string
  }
  /** seed 树内一个普通域文件（附件/日志等，验证随整树回收）。 */
  seedTreeFile: (sid: string, relPath: string, content?: string) => string
  /** seed 被删会话的 scheduler 任务库分片（`<agentDir>/scheduler/<root>/<segments>/<sid>.json`）。 */
  seedSchedulerShard: (sid: string, content?: string) => string
  treeDir: (sid: string) => string
  bgTaskDir: (sid: string) => string
  sessionViewPath: (sid: string) => string
}

let pool: Pool | null = null

function makePool(): Pool {
  const root = mkdtempSync(join(tmpdir(), 'taiji-content-cascade-'))
  const storeRoot = join(root, 'ext-sessions')
  const agentDir = join(root, 'agent')
  const sessionsRoot = join(agentDir, 'sessions')
  const cwd = join(root, 'workspace')
  mkdirSync(sessionsRoot, { recursive: true })
  mkdirSync(storeRoot, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  const p: Pool = {
    root,
    storeRoot,
    agentDir,
    sessionsRoot,
    cwd,
    addMainSession: (slug, name, lines) => {
      const dir = join(sessionsRoot, slug)
      mkdirSync(dir, { recursive: true })
      const filePath = join(dir, `${name}.jsonl`)
      writeFileSync(filePath, lines.join('\n') + '\n', 'utf8')
      return filePath
    },
    seedSubagentFamily: (sid, saId) => {
      const sessionsDir = join(storeRoot, sid, 'subagents', 'sessions')
      const recordsDir = join(storeRoot, sid, 'subagents', 'records')
      mkdirSync(sessionsDir, { recursive: true })
      mkdirSync(recordsDir, { recursive: true })
      const sessionFile = join(sessionsDir, `2026-01-01T00-00-00-000Z_${saId}.jsonl`)
      const sidecars = SUBAGENT_SIDECAR_EXTS.map((ext) => sessionFile + ext)
      writeFileSync(sessionFile, '{"type":"session"}\n', 'utf8')
      for (const sc of sidecars) writeFileSync(sc, '{}', 'utf8')
      const manifest = join(recordsDir, `${saId}.json`)
      const events = join(recordsDir, `${saId}.events`)
      writeFileSync(manifest, '{}', 'utf8')
      writeFileSync(events, '{"type":"subagent-events"}\n', 'utf8')
      return { sessionFile, sidecars: [...sidecars], manifest, events }
    },
    seedTreeFile: (sid, relPath, content = 'x') => {
      const filePath = join(storeRoot, sid, relPath)
      mkdirSync(join(filePath, '..'), { recursive: true })
      writeFileSync(filePath, content, 'utf8')
      return filePath
    },
    seedSchedulerShard: (sid, content = '{"schemaVersion":2,"tasks":[]}\n') => {
      const shardPath = schedulerStoreFilePath(agentDir, cwd, sid)
      mkdirSync(join(shardPath, '..'), { recursive: true })
      writeFileSync(shardPath, content, 'utf8')
      return shardPath
    },
    treeDir: (sid) => join(storeRoot, sid),
    bgTaskDir: (sid) => join(storeRoot, sid, 'background-tasks'),
    sessionViewPath: (sid) => join(storeRoot, sid, 'session-view.md'),
  }
  pool = p
  return p
}

/** subagent-record v2 条目行（classify 只判 v/kind；id/sessionFile 照实写）。 */
function registeredLine(id: string): string {
  return JSON.stringify({ type: 'custom', customType: 'subagent-record', data: { v: 2, kind: 'registered', id, mainSessionId: 'root-x', depth: 0, startedAt: 1 } })
}

function settledLine(id: string, sessionFile: string): string {
  return JSON.stringify({ type: 'custom', customType: 'subagent-record', data: { v: 2, kind: 'settled', id, status: 'idle', stopReason: 'end_turn', endedAt: 2, turns: 1, totalTokens: 10, sessionFile } })
}

type DepsHandle = {
  deps: SessionContentCascadeDeps
  warnings: string[]
  /** 删除链事件序列（顺序断言用：reap / treeTrash / trash / purge）。 */
  events: string[]
  trashed: string[]
  treeTrashed: string[]
  mainSidecarsPurged: string[]
}

function makeDeps(): DepsHandle {
  const warnings: string[] = []
  const events: string[] = []
  const trashed: string[] = []
  const treeTrashed: string[] = []
  const mainSidecarsPurged: string[] = []
  return {
    deps: {
      trash: vi.fn(async (filePath: string) => { events.push(`trash:${filePath}`); trashed.push(filePath) }),
      // 整树软删 fake：记录调用 + 按通道语义移除目录（mac 废纸篓 / 非 mac 递归删的
      // 共同效果 = 原位置不再存在），供「树是唯一删除单元」断言。
      trashSessionTree: vi.fn(async (dirPath: string) => {
        events.push(`treeTrash:${dirPath}`)
        treeTrashed.push(dirPath)
        rmSync(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }),
      purgeMainSidecars: vi.fn((filePath: string) => { events.push(`purge:${filePath}`); mainSidecarsPurged.push(filePath) }),
      reapBackgroundTasks: vi.fn(async () => { events.push('reap') }),
      // 段 ⑤ scheduler 分片清点：注入**生产实装**（纯 fs 路径推导 + unlink，无服务依赖，
      // 无需 fake——fixture 的 tmpdir 即全部状态），事件位供顺序断言。
      purgeSchedulerShard: vi.fn((agentDir: string, cwd: string, sessionId: string) => {
        events.push('purgeShard')
        return purgeSchedulerShard(agentDir, cwd, sessionId)
      }),
      warn: (message: string) => { warnings.push(message) },
    },
    warnings,
    events,
    trashed,
    treeTrashed,
    mainSidecarsPurged,
  }
}

/** 跑一次级联（输入按 fixture 装配）。 */
async function runCascade(sid: string, mainFile: string, p: Pool, h: DepsHandle, skipIfMainFileMissing = true) {
  return cascadeDeleteSessionContent(
    { sessionId: sid, sessionFilePath: mainFile, agentDir: p.agentDir, sessionsRoot: p.sessionsRoot, sessionStoreRoot: p.storeRoot, cwd: p.cwd, skipIfMainFileMissing },
    h.deps,
  )
}

const cleanupDirs: string[] = []

afterEach(() => {
  if (pool !== null) cleanupDirs.push(pool.root)
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
  pool = null
  activePoolRef.current = null
})

/** 断言文件不存在（存在时报出路径）。 */
function expectGone(paths: string | string[]): void {
  for (const path of Array.isArray(paths) ? paths : [paths]) {
    expect({ path, exists: existsSync(path) }).toEqual({ path, exists: false })
  }
}

function expectPresent(paths: string | string[]): void {
  for (const path of Array.isArray(paths) ? paths : [paths]) {
    expect({ path, exists: existsSync(path) }).toEqual({ path, exists: true })
  }
}

// ── 验收①：删除链四段 ────────────────────────────────────────────────────────

describe('cascadeDeleteSessionContent 删除链四段（验收①）', () => {
  it('顺序 = 收殓 → 整树软删 → 主文件 trash → sidecars 清理；整树软删目标 = `<root>/<sid>/`', async () => {
    const p = makePool()
    const h = makeDeps()
    const mainSid = 'main-aaaa'
    const mainFile = p.addMainSession('slug-a', `2026T_${mainSid}`, ['{"type":"session"}'])
    p.seedTreeFile(mainSid, 'attachments/paste-1.png', 'png')

    const result = await runCascade(mainSid, mainFile, p, h)

    expect(result.failures).toEqual([])
    expect(result.sessionTreeTrashed).toBe(true)
    // 四段顺序（收殓先于一切删除动作）
    expect(h.events[0]).toBe('reap')
    expect(h.events[1]).toBe(`treeTrash:${p.treeDir(mainSid)}`)
    expect(h.events[2]).toBe(`trash:${mainFile}`)
    expect(h.events[3]).toBe(`purge:${mainFile}`)
    expect(h.treeTrashed).toEqual([p.treeDir(mainSid)])
    expect(h.trashed).toEqual([mainFile])
    expect(h.mainSidecarsPurged).toEqual([mainFile])
  })

  it('整树软删是树内全部域的唯一删除单元（subagents / attachments / background-tasks / session-view 一并出废纸篓）', async () => {
    const p = makePool()
    const h = makeDeps()
    const mainSid = 'main-bbbb'
    const family = p.seedSubagentFamily(mainSid, 'sa-1')
    const attachment = p.seedTreeFile(mainSid, 'attachments/paste-1.png', 'png')
    const imageCache = p.seedTreeFile(mainSid, 'image-cache/img-1.png', 'png')
    const bgRegistry = p.seedTreeFile(mainSid, 'background-tasks/registry.json', '{}')
    const sessionView = p.seedTreeFile(mainSid, 'session-view.md', 'md')
    const log = p.seedTreeFile(mainSid, 'logs/pi-2026-10-17.jsonl', '{}')
    const mainFile = p.addMainSession('slug-a', `2026T_${mainSid}`, [
      registeredLine('sa-1'),
      settledLine('sa-1', family.sessionFile),
    ])

    const result = await runCascade(mainSid, mainFile, p, h)

    expect(result.failures).toEqual([])
    expect(result.subagentFamiliesResidual).toBe(0) // 无共享 → 族随树回收（无逐族删除段）
    expectGone(p.treeDir(mainSid))
    expectGone([family.sessionFile, ...family.sidecars, family.manifest, family.events])
    expectGone([attachment, imageCache, bgRegistry, sessionView, log])
  })

  it('树不存在 → 零动作不抛（sessionTreeTrashed=false，主文件 trash 照常）', async () => {
    const p = makePool()
    const h = makeDeps()
    const mainSid = 'main-cccc'
    const mainFile = p.addMainSession('slug-a', `2026T_${mainSid}`, ['{"type":"session"}'])

    const result = await runCascade(mainSid, mainFile, p, h)

    expect(result.sessionTreeTrashed).toBe(false)
    expect(result.failures).toEqual([])
    expect(h.treeTrashed).toEqual([]) // 不空跑通道（ENOENT 由存在性守卫挡掉）
    expect(h.trashed).toEqual([mainFile])
  })

  it('active 分支语义：主文件不存在 + skipIfMainFileMissing → 整体零动作（不收殓不删树）', async () => {
    const p = makePool()
    const h = makeDeps()
    const mainSid = 'main-dddd'
    p.seedTreeFile(mainSid, 'attachments/paste-1.png', 'png')
    const missing = join(p.sessionsRoot, 'slug-a', `2026T_${mainSid}.jsonl`)

    const result = await runCascade(mainSid, missing, p, h, true)

    expect(result).toEqual({
      mainFileExisted: false,
      referenceScan: 'skipped',
      sessionTreeTrashed: false,
      subagentFamiliesResidual: 0,
      schedulerShard: 'skipped',
      failures: [],
    })
    expect(h.events).toEqual([])
    expectPresent(p.treeDir(mainSid))
  })

  it('scanned 分支语义：主文件不存在仍收殓 + 整树软删 + 清孤儿 sidecar', async () => {
    const p = makePool()
    const h = makeDeps()
    const mainSid = 'main-eeee'
    p.seedTreeFile(mainSid, 'attachments/paste-1.png', 'png')
    const missing = join(p.sessionsRoot, 'slug-a', `2026T_${mainSid}.jsonl`)

    const result = await runCascade(mainSid, missing, p, h, false)

    expect(result.mainFileExisted).toBe(false)
    expect(result.sessionTreeTrashed).toBe(true)
    expect(result.failures).toEqual([])
    expect(h.events).toEqual(['reap', `treeTrash:${p.treeDir(mainSid)}`, `purge:${missing}`, 'purgeShard'])
    expectGone(p.treeDir(mainSid))
  })
})

// ── 验收②：fork 引用转移回退 ─────────────────────────────────────────────────

describe('cascadeDeleteSessionContent fork 共享回退（验收②）', () => {
  it('B 引用 A 树内族（settled.sessionFile 绝对路径锚）→ 族保留 A 树残留、原路径可解析', async () => {
    const p = makePool()
    const h = makeDeps()
    const family = p.seedSubagentFamily('main-cccc', 'sa-fork')
    // fork 产物 = 原样复制子代理 entries（settled.sessionFile 指向不变——session-fork.ts
    // createForkedSessionFile 逐条 JSON.stringify 复制的真实语义；形态 = 绝对路径）。
    const entryLines = [registeredLine('sa-fork'), settledLine('sa-fork', family.sessionFile)]
    const fileA = p.addMainSession('slug-a', '2026T_a', ['{"type":"session","id":"a"}', ...entryLines])
    const fileB = p.addMainSession('slug-a', '2026T_b', ['{"type":"session","id":"b"}', ...entryLines])
    // A 树内其他域数据（应随整树回收）
    const attachment = p.seedTreeFile('main-cccc', 'attachments/paste-1.png', 'png')

    const result = await runCascade('main-cccc', fileA, p, h)

    expect(result.failures).toEqual([])
    expect(result.referenceScan).toBe('ok')
    expect(result.subagentFamiliesResidual).toBe(1)
    expect(result.sessionTreeTrashed).toBe(true)
    // 被引用族回到 A 树残留（B 的 sessionFile 绝对路径引用可解析）
    expectPresent([family.sessionFile, ...family.sidecars, family.manifest, family.events])
    // 其余树内域随整树回收
    expectGone(attachment)
    expect(h.warnings.some((w) => w.includes('fork fallback') && w.includes('sa-fork'))).toBe(true)
    // 暂存区已清除（无 .deletion-staging-* 残留）
    expect(readdirSync(p.storeRoot).filter((n) => n.startsWith('.deletion-staging-'))).toEqual([])
    // B 仍在池内：删 B 时池内已无引用 → B 自己树内无该族可删；被引用族物理落在 A 残留
    // 树内，B 的删除编排只回收 B 自己的树（D6 同口径），残留按 D5 回退语义接受。
    rmSync(fileA)
    const h2 = makeDeps()
    const r2 = await runCascade('main-dddd', fileB, p, h2)
    expect(r2.subagentFamiliesResidual).toBe(0)
    expect(r2.sessionTreeTrashed).toBe(false) // B 从未在存储树落数据
    expectPresent([family.sessionFile, ...family.sidecars, family.manifest, family.events])
  })

  it('registered id 锚（另一会话仅含 registered 条目，无 sessionFile）→ registered-only 族保留 A 树残留', async () => {
    const p = makePool()
    const h = makeDeps()
    const family = p.seedSubagentFamily('main-ffff', 'sa-only')
    const mainFile = p.addMainSession('slug-a', '2026T_a', [registeredLine('sa-only')])
    p.addMainSession('slug-b', '2026T_b', [registeredLine('sa-only')])

    const result = await runCascade('main-ffff', mainFile, p, h)

    expect(result.subagentFamiliesResidual).toBe(1)
    expect(result.failures).toEqual([])
    expectPresent([family.sessionFile, ...family.sidecars, family.manifest, family.events])
  })

  it('无引用 → 族随整树回收（无残留、无保留告警）', async () => {
    const p = makePool()
    const h = makeDeps()
    const family = p.seedSubagentFamily('main-gggg', 'sa-solo')
    const mainFile = p.addMainSession('slug-a', `2026T_${'main-gggg'}`, [
      registeredLine('sa-solo'),
      settledLine('sa-solo', family.sessionFile),
    ])

    const result = await runCascade('main-gggg', mainFile, p, h)

    expect(result.subagentFamiliesResidual).toBe(0)
    expect(result.failures).toEqual([])
    expectGone([family.sessionFile, ...family.sidecars, family.manifest, family.events])
    expect(h.warnings.some((w) => w.includes('fork fallback'))).toBe(false)
  })

  it('树删失败（trashSessionTree rejection）→ 原样上抛 + 暂存副本丢弃、A 树原状未动（G4 可恢复形态）', async () => {
    const p = makePool()
    const family = p.seedSubagentFamily('main-hhhh', 'sa-guard')
    const entryLines = [registeredLine('sa-guard'), settledLine('sa-guard', family.sessionFile)]
    const fileA = p.addMainSession('slug-a', '2026T_a', ['{"type":"session","id":"a"}', ...entryLines])
    p.addMainSession('slug-a', '2026T_b', ['{"type":"session","id":"b"}', ...entryLines])
    const h = makeDeps()
    h.deps.trashSessionTree = vi.fn(async () => { throw new Error('移入废纸篓失败（Finder 未在 5s 内响应或命令失败）') })

    await expect(runCascade('main-hhhh', fileA, p, h)).rejects.toThrow('移入废纸篓失败')
    // A 树原状（拷贝形态暂存，无回滚需求）+ 暂存区已清除
    expectPresent([family.sessionFile, ...family.sidecars, family.manifest, family.events])
    expect(readdirSync(p.storeRoot).filter((n) => n.startsWith('.deletion-staging-'))).toEqual([])
    // 主文件未 trash（树删失败即整体失败，本体保留供重试）
    expect(h.trashed).toEqual([])
  })
})

// ── 引用并集保守方向 ─────────────────────────────────────────────────────────

describe('cascadeDeleteSessionContent 引用并集扫描失败（保守保留）', () => {
  it('他会话文件内坏行 → 引用状态不可知 → 全族保留在残留树 + 失败出声', async () => {
    const p = makePool()
    const h = makeDeps()
    const family = p.seedSubagentFamily('main-iiii', 'sa-unknown')
    const mainFile = p.addMainSession('slug-a', '2026T_a', [
      registeredLine('sa-unknown'),
      settledLine('sa-unknown', family.sessionFile),
    ])
    // 他会话文件内 subagent-record 候选行含坏 JSON（引用状态不可知 → 宁保留）
    p.addMainSession('slug-b', '2026T_bad', ['{"type":"custom","customType":"subagent-record","data":{"v":2,TRUNCATED'])

    const result = await runCascade('main-iiii', mainFile, p, h)

    expect(result.referenceScan).toBe('failed')
    expect(result.subagentFamiliesResidual).toBe(1)
    expect(result.failures.some((f) => f.includes('reference union scan failed'))).toBe(true)
    expect(h.warnings.some((w) => w.includes('keeping ALL subagent families'))).toBe(true)
    expectPresent([family.sessionFile, ...family.sidecars, family.manifest, family.events])
    // 树删与主文件删除不受影响
    expect(result.sessionTreeTrashed).toBe(true)
    expect(h.trashed).toEqual([mainFile])
  })
})

// ── 候选锚枚举失败保守方向（主文件不可读 = 引用状态不可知，与 union 失败同向）──

describe('cascadeDeleteSessionContent 候选锚枚举失败（保守保留）', () => {
  it('主文件不可读（B 引用同族在池内）→ 引用状态不可知 → 整棵 subagents/ 保留在残留树 + 失败出声', async () => {
    const p = makePool()
    const h = makeDeps()
    const family = p.seedSubagentFamily('main-kkkk', 'sa-unreadable')
    const mainFile = p.addMainSession('slug-a', '2026T_a', [
      registeredLine('sa-unreadable'),
      settledLine('sa-unreadable', family.sessionFile),
    ])
    // fork 场景：B 引用同族（union 扫描可成功读 B）——主文件不可读时锚枚举失败，
    // 无法判定 B 是否引用 → 宁保留（整棵 subagents/），不能因 union 成功而照删。
    p.addMainSession('slug-a', '2026T_b', [settledLine('sa-unreadable', family.sessionFile)])
    // model-switch/ 子目录文件：按族枚举不覆盖（非 id 命名规则），整棵保留必须包含
    const modelSwitchFile = p.seedTreeFile('main-kkkk', 'subagents/model-switch/switch-1.json')
    // 树内其他域数据（应随整树回收）
    const attachment = p.seedTreeFile('main-kkkk', 'attachments/paste-1.png', 'png')
    // 模拟「文件存在但不可读」：主文件路径置换为同名目录（existsSync=true、readFileSync 抛 EISDIR）
    rmSync(mainFile)
    mkdirSync(mainFile)

    const result = await runCascade('main-kkkk', mainFile, p, h)

    expect(result.referenceScan).toBe('failed')
    expect(result.sessionTreeTrashed).toBe(true)
    expect(result.subagentFamiliesResidual).toBe(1)
    // 整棵 subagents/ 回到 A 树残留（按族枚举的 records/ sessions/ + model-switch/ 全在内）
    expectPresent([family.sessionFile, ...family.sidecars, family.manifest, family.events, modelSwitchFile])
    expectGone(attachment)
    expect(result.failures.some((f) => f.includes('session file unreadable'))).toBe(true)
    expect(h.warnings.some((w) => w.includes('session file unreadable') && w.includes('keeping ALL subagent family files'))).toBe(true)
    expect(h.warnings.some((w) => w.includes('fork fallback'))).toBe(true)
    // 暂存区已清除（无 .deletion-staging-* 残留）
    expect(readdirSync(p.storeRoot).filter((n) => n.startsWith('.deletion-staging-'))).toEqual([])
  })

  it('主文件不可读 + 树内无 subagents/ → 无可保留对象，保守分支退化零动作（树照删）', async () => {
    const p = makePool()
    const h = makeDeps()
    const mainFile = p.addMainSession('slug-a', '2026T_a', ['{"type":"session","id":"a"}'])
    const attachment = p.seedTreeFile('main-llll', 'attachments/paste-1.png', 'png')
    rmSync(mainFile)
    mkdirSync(mainFile)

    const result = await runCascade('main-llll', mainFile, p, h)

    expect(result.referenceScan).toBe('failed')
    expect(result.subagentFamiliesResidual).toBe(0)
    expect(result.sessionTreeTrashed).toBe(true)
    expectGone(attachment)
    expect(h.warnings.some((w) => w.includes('nothing to keep'))).toBe(true)
  })
})

// ── 树内校验（换根后的不可信源字段处置）─────────────────────────────────────

describe('cascadeDeleteSessionContent 树内校验', () => {
  it('settled.sessionFile 落在树外（旧布局形态）且被引用 → 无树内文件可保留，留痕不失败', async () => {
    const p = makePool()
    const h = makeDeps()
    const legacySessionFile = join(p.agentDir, 'subagents', '--enc--', 'sessions', 'x_sa-legacy.jsonl')
    const entryLines = [registeredLine('sa-legacy'), settledLine('sa-legacy', legacySessionFile)]
    const fileA = p.addMainSession('slug-a', '2026T_a', ['{"type":"session","id":"a"}', ...entryLines])
    p.addMainSession('slug-a', '2026T_b', ['{"type":"session","id":"b"}', ...entryLines])
    // A 树存在但无该族文件（旧布局族不在树内）
    p.seedTreeFile('main-jjjj', 'attachments/paste-1.png', 'png')

    const result = await runCascade('main-jjjj', fileA, p, h)

    // 树内无该族文件 → 无残留可保留；旧布局文件不在整树删除面上（D6 残留）
    expect(result.subagentFamiliesResidual).toBe(0)
    expect(result.sessionTreeTrashed).toBe(true)
    // 树外锚不是失败（旧布局是合法存量形态）：只留痕，不进 failures
    expect(result.failures).toEqual([])
    expect(h.warnings.some((w) => w.includes('outside session tree subagents root'))).toBe(true)
    expectGone(p.treeDir('main-jjjj'))
  })
})

// ── 段 ⑤ scheduler 任务库分片清点（scheduler-redesign 方案 B 落地后补的删除段）────

describe('cascadeDeleteSessionContent scheduler 分片清点（段 ⑤）', () => {
  it('分片存在 → 按 schedulerStoreFilePath 推导删除，且清点在核心删除步骤之后', async () => {
    const p = makePool()
    const h = makeDeps()
    const mainSid = 'main-ssss'
    const shard = p.seedSchedulerShard(mainSid)
    p.seedTreeFile(mainSid, 'attachments/paste-1.png', 'png')
    const mainFile = p.addMainSession('slug-a', `2026T_${mainSid}`, ['{"type":"session"}'])

    const result = await runCascade(mainSid, mainFile, p, h)

    expect(result.schedulerShard).toBe('purged')
    expect(result.failures).toEqual([])
    expectGone(shard)
    // 清点在末段：先收殓/整树/主文件/sidecar，后清分片（删到一半失败时任务数据不可先丢）
    expect(h.events).toEqual(['reap', `treeTrash:${p.treeDir(mainSid)}`, `trash:${mainFile}`, `purge:${mainFile}`, 'purgeShard'])
  })

  it('无分片（从未建任务）→ absent 正常路径，不 warn 不记 failures', async () => {
    const p = makePool()
    const h = makeDeps()
    const mainSid = 'main-tttt'
    const mainFile = p.addMainSession('slug-a', `2026T_${mainSid}`, ['{"type":"session"}'])

    const result = await runCascade(mainSid, mainFile, p, h)

    expect(result.schedulerShard).toBe('absent')
    expect(result.failures).toEqual([])
    expect(h.warnings).toEqual([])
  })

  it('sessionId 非路径安全 → skipped，且共写的 no-session 固定分片不被误删', async () => {
    const p = makePool()
    const h = makeDeps()
    // no-session 固定分片由多个 `pi --no-session` 进程共写、无属主（C-data-09 豁免条目），
    // 不可按单会话回收——非路径安全 id 无分片可定位时必须跳过而非猜路径。
    const noSessionShard = p.seedSchedulerShard('no-session')
    const mainFile = p.addMainSession('slug-a', '2026T_main-uuuu', ['{"type":"session"}'])

    const result = await runCascade('not path safe!', mainFile, p, h)

    expect(result.schedulerShard).toBe('skipped')
    expectPresent(noSessionShard)
  })

  it('删除失败 → failed best-effort（warn + failures 出声），不阻断删除主链', async () => {
    const p = makePool()
    const h = makeDeps()
    const mainSid = 'main-vvvv'
    // 分片路径落成目录 → unlink 抛 EPERM（真实 fs 失败形态，无需 chmod 特权技巧）
    const shard = schedulerStoreFilePath(p.agentDir, p.cwd, mainSid)
    mkdirSync(shard, { recursive: true })
    p.seedTreeFile(mainSid, 'attachments/paste-1.png', 'png')
    const mainFile = p.addMainSession('slug-a', `2026T_${mainSid}`, ['{"type":"session"}'])

    const result = await runCascade(mainSid, mainFile, p, h)

    expect(result.schedulerShard).toBe('failed')
    expect(result.sessionTreeTrashed).toBe(true) // 主链不受影响（残留分片仅占盘）
    expect(result.failures.some((f) => f.includes('scheduler task-store shard purge failed'))).toBe(true)
    expect(h.warnings.some((w) => w.includes('scheduler task-store shard purge failed'))).toBe(true)
    expectPresent(shard)
  })

  it('active 分支零动作语义（主文件缺失 + skipIfMainFileMissing）不碰分片', async () => {
    const p = makePool()
    const h = makeDeps()
    const mainSid = 'main-wwww'
    const shard = p.seedSchedulerShard(mainSid)
    const missing = join(p.sessionsRoot, 'slug-a', `2026T_${mainSid}.jsonl`)

    const result = await runCascade(mainSid, missing, p, h, true)

    expect(result.schedulerShard).toBe('skipped')
    expectPresent(shard)
    expect(h.events).toEqual([])
  })
})

// ── 验收③：旧逐域段无残留调用（源码断言）────────────────────────────────────

describe('旧逐域段退役（验收③，源码断言）', () => {
  const cascadeSource = readFileSync(join(__dirname, '..', 'session-content-cascade.ts'), 'utf8')
  const lifecycleSource = readFileSync(join(__dirname, '..', 'session-lifecycle.ts'), 'utf8')

  it('级联模块无逐文件删除段（unlinkSync / 旧 subagents 根 / base-tool-enhance 目录 / session-view tmp 导出物）', () => {
    expect(cascadeSource.includes('unlinkSync')).toBe(false)
    expect(cascadeSource.includes("'base-tool-enhance'")).toBe(false)
    expect(cascadeSource.includes("join(agentDir, 'subagents')")).toBe(false)
    expect(cascadeSource.includes("join(ctx.agentDir, 'subagents')")).toBe(false)
    expect(cascadeSource.includes('SESSION_VIEW_TMP_DIRNAME')).toBe(false)
    expect(cascadeSource.includes('deleteSubagentFamilies')).toBe(false)
    expect(cascadeSource.includes('deleteOneFamily')).toBe(false)
  })

  it('级联模块的新删除链接线在位（整树软删 dep + 存储树根入参 + 收殓 await）', () => {
    expect(cascadeSource.includes('trashSessionTree')).toBe(true)
    expect(cascadeSource.includes('sessionStoreRoot: string')).toBe(true)
    expect(cascadeSource.includes('await deps.reapBackgroundTasks(')).toBe(true)
    // fork 回退（保留 A 树）实装在位
    expect(cascadeSource.includes('restoreStagedFamilies')).toBe(true)
    // 段 ⑤ scheduler 分片清点：cwd 入参 + 删点经依赖注入（模块内不持 unlinkSync）
    expect(cascadeSource.includes('cwd: string')).toBe(true)
    expect(cascadeSource.includes('purgeSchedulerShard: (agentDir: string, cwd: string, sessionId: string)')).toBe(true)
    expect(cascadeSource.includes('purgeSchedulerShardInCascade(')).toBe(true)
  })

  it('lifecycle 三段衍生数据 rm 退役（图片缓存/产物/附件导入与 rmSync 调用均不在）', () => {
    expect(lifecycleSource.includes('getImageCacheDir')).toBe(false)
    expect(lifecycleSource.includes('getSessionArtifactsDir')).toBe(false)
    expect(lifecycleSource.includes('getAttachmentsDir')).toBe(false)
    expect(lifecycleSource.includes('sessionIdFromSessionFilePath')).toBe(false)
    expect(/rmSync\(/.test(lifecycleSource)).toBe(false)
    // 整树软删接线在位
    // D1 收尾：trashDirectory 改经 ISessionStore port 消费（C-comm-03 services 层禁 value import infra）
    expect(lifecycleSource.includes('trashSessionTree: (dirPath) => this.sessionStore.trashDirectory(dirPath)')).toBe(true)
    expect(lifecycleSource.includes('sessionStoreRoot: getSessionStoreDir()')).toBe(true)
  })
})

// ── 验收④：btw 孤儿补账退役无残留调用 ───────────────────────────────────────

describe('btw 孤儿补账退役（验收④，源码断言）', () => {
  it('启动孤儿补账模块文件已删除且 runtime 源码无 import 调用点', () => {
    // 文件名分段拼接（检查脚本按全路径 stem 扫残留引用，测试内不写全路径字面量）
    const moduleFile = ['btw-orphan', '-reconcile.ts'].join('')
    expect(existsSync(join(__dirname, '..', moduleFile))).toBe(false)
    const offenders: string[] = []
    const walk = (dir: string): void => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, ent.name)
        if (ent.isDirectory()) { walk(full); continue }
        if (!ent.name.endsWith('.ts') || full === __filename) continue
        const src = readFileSync(full, 'utf8')
        // 只认 import 语句行（本断言文件自身含该字面量，且 `[^;]` 会跨行误配）
        if (/^\s*(import|export)\s[^\n]*orphan-reconcile/m.test(src)) offenders.push(full)
      }
    }
    walk(join(__dirname, '..', '..'))
    expect(offenders).toEqual([])
  })
})

// ── A23 触发面收窄（E8：session 存活路径不删树）─────────────────────────────

describe('A23 触发面收窄（E8）', () => {
  it('removeSessionEntry 汇聚链（restore 清场同链）驱动后树内后台任务 registry 目录仍在', () => {
    const p = makePool()
    activePoolRef.current = { agentDir: p.agentDir, sessionsRoot: p.sessionsRoot }
    const sid = 'main-kkkk'
    p.seedTreeFile(sid, 'background-tasks/registry.json', '{}')
    const orchestrator = new SessionEntryRemovalOrchestrator({
      getSession: () => undefined,
      removeEntry: () => {},
      toSummary: (s) => ({ id: s.id, label: s.id, cwd: '', status: 'dead', lastActiveAt: 0, modelId: '', tokenCount: 0 }) as SessionSummary,
      cancelRespawn: () => {},
      clearSessionViewed: () => {},
      fireOnSessionDelete: () => {},
      getOnSessionDestroyedHandlers: () => [],
      unwatchBackgroundTasks: () => {},
      disposeHistoryReader: () => {},
      disposeTraceSync: () => {},
      disposeProjection: () => {},
      disposeRecords: () => {},
      clearMessageBusSession: () => {},
    })
    try {
      orchestrator.remove(sid)
      // 汇聚链只触发收殓（fire-and-forget），无删树/删目录通道——目录必须原样存活
      //（session 存活路径：restore 清场摘碑复活后 registry 继续读写）。
      expectPresent(p.bgTaskDir(sid))
    } finally {
      activePoolRef.current = null
    }
  })

  it('真删通道唯一性：session-lifecycle.ts 中 cascade 调用点仅在 delete 两分支（源码断言）', () => {
    const source = readFileSync(join(__dirname, '..', 'session-lifecycle.ts'), 'utf8')
    const callSites = source.match(/this\.cascadeDeletedSessionContent\(/g) ?? []
    expect(callSites.length).toBe(2)
    // active 分支 = session.cwd + skipIfMainFileMissing: true；scanned 分支 = target.cwd + false
    // （cwd = 段 ⑤ scheduler 分片清点的 workspace 隔离键，两分支各取 session meta 真值）
    expect(source.includes('cascadeDeletedSessionContent(sessionId, session.sessionFilePath, session.cwd, true)')).toBe(true)
    expect(source.includes('cascadeDeletedSessionContent(sessionId, target.filePath, target.cwd, false)')).toBe(true)
  })
})

function makeLifecycle(sid: string, filePath: string, cwd: string): SessionLifecycle {
  const svc = {
    findScannedSession: vi.fn(() => ({
      id: sid,
      filePath,
      cwd,
      timestamp: new Date().toISOString(),
      name: 'test',
      outcome: null,
      lastModified: Date.now(),
      size: 100,
    })),
    removeSessionEntry: vi.fn(),
  } as unknown as ILifecycleSessionOps
  const sessionStore = {
    trash: vi.fn(async () => {}),
    // D5 整树软删（ISessionStore.trashDirectory）：端到端走真实降级通道（platform 钉 linux），
    // 效果断言 = 原位置目录消失；事件序列入 treeTrashOrder（tombstone 先于 treeTrash 时序断言）。
    trashDirectory: vi.fn(async (dirPath: string) => {
      treeTrashOrder.events.push(`treeTrash:${dirPath}`)
      rmSync(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }),
    invalidateMetaCache: vi.fn(),
    invalidateScanCache: vi.fn(),
    refreshAll: vi.fn(),
  } as unknown as ISessionStore
  const registerDeps = {
    adapterFactory: vi.fn(),
    getMessageBus: vi.fn(() => null),
    broadcastGlobal: vi.fn(),
  } as unknown as ISessionRegisterDeps
  return new SessionLifecycle(
    svc,
    {} as unknown as IProcessManager,
    {} as unknown as IConfigStore,
    sessionStore,
    {} as unknown as WorkspaceService,
    registerDeps,
  )
}

/** globalSetup 钉扎数据目录内的存储树路径（测试只建/删本 sid 目录，不动树根）。 */
function pinnedStoreDir(sid: string): string {
  return join(getSessionStoreDir(), sid)
}

/** 在 pinned 存储树内 seed 一个子代理文件族（返回族文件清单）。 */
function seedPinnedFamily(sid: string, saId: string): { sessionFile: string; sidecars: string[]; manifest: string; events: string } {
  const sessionsDir = join(pinnedStoreDir(sid), 'subagents', 'sessions')
  const recordsDir = join(pinnedStoreDir(sid), 'subagents', 'records')
  mkdirSync(sessionsDir, { recursive: true })
  mkdirSync(recordsDir, { recursive: true })
  const sessionFile = join(sessionsDir, `2026-01-01T00-00-00-000Z_${saId}.jsonl`)
  const sidecars = SUBAGENT_SIDECAR_EXTS.map((ext) => sessionFile + ext)
  writeFileSync(sessionFile, '{"type":"session"}\n', 'utf8')
  for (const sc of sidecars) writeFileSync(sc, '{}', 'utf8')
  const manifest = join(recordsDir, `${saId}.json`)
  const events = join(recordsDir, `${saId}.events`)
  writeFileSync(manifest, '{}', 'utf8')
  writeFileSync(events, '{"type":"subagent-events"}\n', 'utf8')
  return { sessionFile, sidecars: [...sidecars], manifest, events }
}

describe('SessionLifecycle.delete 端到端（scanned 分支真实驱动级联）', () => {
  it('delete 走真实链：树内 subagents + 附件 + 后台任务目录全清、整树软删通道被调', async () => {
    const p = makePool()
    activePoolRef.current = { agentDir: p.agentDir, sessionsRoot: p.sessionsRoot }
    const sid = 'main-kkkk'
    const family = seedPinnedFamily(sid, 'sa-e2e')
    const treeDir = pinnedStoreDir(sid)
    mkdirSync(join(treeDir, 'attachments'), { recursive: true })
    writeFileSync(join(treeDir, 'attachments', 'paste-1.png'), 'png', 'utf8')
    mkdirSync(join(treeDir, 'background-tasks'), { recursive: true })
    writeFileSync(join(treeDir, 'background-tasks', 'registry.json'), '{}', 'utf8')
    const mainFile = p.addMainSession('slug-e2e', `2026T_${sid}`, [
      registeredLine('sa-e2e'),
      settledLine('sa-e2e', family.sessionFile),
    ])

    const lifecycle = makeLifecycle(sid, mainFile, p.root)
    try {
      await lifecycle.delete(sid)
      expectGone(treeDir)
      expectGone([family.sessionFile, ...family.sidecars, family.manifest, family.events])
      expect(treeTrashOrder.events.some((e) => e === `treeTrash:${treeDir}`)).toBe(true)
    } finally {
      activePoolRef.current = null
      rmSync(treeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('tombstone 登记先于整树软删（迟到写守卫时序，D5②）', async () => {
    const p = makePool()
    activePoolRef.current = { agentDir: p.agentDir, sessionsRoot: p.sessionsRoot }
    const sid = 'main-llll'
    const treeDir = pinnedStoreDir(sid)
    mkdirSync(join(treeDir, 'attachments'), { recursive: true })
    writeFileSync(join(treeDir, 'attachments', 'paste-1.png'), 'png', 'utf8')
    const mainFile = p.addMainSession('slug-e2e', `2026T_${sid}`, ['{"type":"session"}'])
    treeTrashOrder.events = []

    const lifecycle = makeLifecycle(sid, mainFile, p.root)
    try {
      await lifecycle.delete(sid)
      const tombstoneAt = treeTrashOrder.events.findIndex((e) => e === `tombstone:${sid}`)
      const treeTrashAt = treeTrashOrder.events.findIndex((e) => e === `treeTrash:${treeDir}`)
      expect(tombstoneAt).toBeGreaterThanOrEqual(0)
      expect(treeTrashAt).toBeGreaterThan(tombstoneAt)
    } finally {
      activePoolRef.current = null
      rmSync(treeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
})

// ======================================================================
// ← src/services/session/session-root-bundle.test.ts
// ======================================================================
describe('session-root-bundle', () => {
beforeEach(() => {
  pathMockMode.mode = 'root'
})
afterEach(() => {
  pathMockMode.mode = ''
})
/** 有状态内存 outbox store 替身（SessionDeliveryDeps 必需项；save 后 load 回读同态）。 */
function memOutboxStore(): OutboxStorage {
  const states = new Map<string, OutboxState>()
  return {
    load: (sid) => states.get(sid) ?? createEmptyOutboxState(),
    save: (sid, state) => {
      states.set(sid, state)
    },
  }
}


const PARENT = 'parent-1'

const CHILD = 'child-1'

const NID = 'sm-11111111-2222-3333-4444-555555555555'

const NID2 = 'sm-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

const LIFETIME = 'sm-99999999-8888-7777-6666-555555555555'

const FILE = `/tmp/${CHILD}.jsonl`


interface RespondRecord {  // oe-exempt:20261027:test:
  parentSid: string
  watchId: string
  payload: SessionManagerWatchRespondPayload
}


/** 桥接测试床：真 ledger + 记录型 respond（boolean 传导恒 true = 写入成功） */
function makeBed(_now?: () => number) {
  const ledgers: ClaimLedger[] = []
  const ledger = createClaimLedger()
  ledgers.push(ledger)
  const responds: RespondRecord[] = []
  const respond = (parentSid: string, watchId: string, payload: SessionManagerWatchRespondPayload): boolean => {
    responds.push({ parentSid, watchId, payload })
    return true
  }
  return { ledger, responds, respond, ledgers }
}


let bed: ReturnType<typeof makeBed>


/** arm + 受理回执（send 路径形态） */
function armInjected(ledger: ClaimLedger, notifyId = NID): void {
  expect(ledger.arm({ parentSid: PARENT, notifyId, kind: 'claim', sessionId: CHILD })).toEqual({ ok: true })
  expect(ledger.markInjected(PARENT, notifyId)).toBe(true)
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('completion-backflow', () => {
beforeEach(() => {
  bed = makeBed()
})
afterEach(() => {
  for (const l of bed.ledgers) l.dispose()
})
// ─── U6_SETTLED_CHAIN（迁移）────────────────────────────────────────────────

describe('U6_SETTLED_CHAIN 迁移：settled → ClaimLedger 兑现 → watch respond（词形映射单点）', () => {
  it('injected claim + 已挂 watch 的 settle → respond reason completed 携 settleSeq/fulfills/transcript', () => {
    const { ledger, responds, respond } = bed
    armInjected(ledger)
    expect(ledger.openWatch(PARENT, NID, 'watch-1').action).toBe('wait')

    const batch = ledger.settle(CHILD, 'done')
    expect(batch.settleSeq).toBe(1)
    deliverRespondTargets(ledger, batch.targets, respond, { sessionFilePath: FILE })

    expect(responds).toHaveLength(1)
    expect(responds[0].watchId).toBe('watch-1')
    expect(responds[0].payload).toEqual({
      reason: 'completed',
      sessionId: CHILD,
      settleSeq: 1,
      fulfillsN: 1,
      sessionFilePath: FILE,
    })
    // onRespond(true) → 记录删除（回收策略）
    expect(ledger.getClaim(PARENT, NID)).toBeUndefined()
  })

  it('status 词形固化：session_end outcome error→failed / stopped→stopped / done·null→completed', () => {
    const cases: Array<{ outcome: SettleOutcome; reason: string }> = [
      { outcome: 'error', reason: 'failed' },
      { outcome: 'stopped', reason: 'stopped' },
      { outcome: 'done', reason: 'completed' },
      { outcome: null, reason: 'completed' },
    ]
    for (const { outcome, reason } of cases) {
      const { ledger, responds, respond } = makeBed()
      try {
        armInjected(ledger)
        ledger.openWatch(PARENT, NID, 'w')
        const batch = ledger.settle(CHILD, outcome)
        deliverRespondTargets(ledger, batch.targets, respond, { sessionFilePath: FILE })
        expect(responds[0].payload.reason, `outcome=${String(outcome)} 应映射 reason "${reason}"`).toBe(reason)
      } finally {
        ledger.dispose()
      }
    }
  })

  it('sessionFilePath 缺失（查不到不填）→ payload 不携该字段（整行省略语义）', () => {
    const { ledger, responds, respond } = bed
    armInjected(ledger)
    ledger.openWatch(PARENT, NID, 'w')
    deliverRespondTargets(ledger, ledger.settle(CHILD, 'done').targets, respond)
    expect(responds[0].payload.sessionFilePath).toBeUndefined()
    expect('sessionFilePath' in responds[0].payload).toBe(false)
  })
})
// ─── U6_NO_PARENT_SKIP（迁移）───────────────────────────────────────────────

describe('U6_NO_PARENT_SKIP 迁移：不满足兑现条件的 settle 零 respond（无债权 settle 必零通知）', () => {
  it('无任何 claim 的 settle → targets 空、零 respond、seq 不占号', () => {
    const { ledger, responds, respond } = bed
    const batch = ledger.settle(CHILD, 'done')
    deliverRespondTargets(ledger, batch.targets, respond)
    expect(responds).toHaveLength(0)
    expect(batch.settleSeq).toBe(0) // 空批不占号（u-claims D-f）
  })

  it('armed（受理回执未达）的 claim 不被 settle 兑现 → 零 respond，记录仍 armed', () => {
    const { ledger, responds, respond } = bed
    ledger.arm({ parentSid: PARENT, notifyId: NID, kind: 'claim', sessionId: CHILD })
    ledger.openWatch(PARENT, NID, 'w')
    deliverRespondTargets(ledger, ledger.settle(CHILD, 'done').targets, respond)
    expect(responds).toHaveLength(0)
    expect(ledger.getClaim(PARENT, NID)?.state).toBe('armed')
  })

  it('lifetime 记录豁免 settle（A4：lifetime 仅在死亡时发声）', () => {
    const { ledger, responds, respond } = bed
    ledger.arm({ parentSid: PARENT, notifyId: LIFETIME, kind: 'lifetime', sessionId: CHILD })
    ledger.openWatch(PARENT, LIFETIME, 'w-lt')
    deliverRespondTargets(ledger, ledger.settle(CHILD, 'done').targets, respond)
    expect(responds).toHaveLength(0)
    expect(ledger.getClaim(PARENT, LIFETIME)?.state).toBe('armed')
  })
})
// ─── U6_EXIT_FAILBACK（迁移）────────────────────────────────────────────────

describe('U6_EXIT_FAILBACK 迁移：终局死亡 respond 携 exitCode/stderrTail/transcript（诊断通路复刻）', () => {
  it('cause exit → reason exited，携 exitCode + stderr 尾部 + transcript 指针', () => {
    const { ledger, responds, respond } = bed
    armInjected(ledger)
    ledger.arm({ parentSid: PARENT, notifyId: LIFETIME, kind: 'lifetime', sessionId: CHILD })
    ledger.openWatch(PARENT, NID, 'w-claim')
    ledger.openWatch(PARENT, LIFETIME, 'w-lifetime')

    const batch = ledger.onSessionDeath(CHILD, 'exit')
    deliverRespondTargets(ledger, batch.targets, respond, {
      exitCode: 1,
      stderrTail: collectStderrTail('FATAL: oom'),
      sessionFilePath: FILE,
    })

    expect(responds).toHaveLength(2) // claim + lifetime 同批终结
    expect(responds.map((r) => r.watchId).sort()).toEqual(['w-claim', 'w-lifetime'])
    for (const r of responds) {
      expect(r.payload.reason).toBe('exited')
      expect(r.payload.sessionId).toBe(CHILD)
      expect(r.payload.deathSeq).toBe(1) // 同 deathSeq（D3 死亡新闻槽的键）
      expect(r.payload.fulfillsN).toBe(1) // death 的 fulfills = 同批 claim 数（lifetime 不计）
      expect(r.payload.exitCode).toBe(1)
      expect(r.payload.stderrTail).toBe('FATAL: oom')
      expect(r.payload.sessionFilePath).toBe(FILE)
    }
    // 即时删除 + clearSession 兜底（latch 语义：迟到 exit 路径查无记录自然静默）
    expect(ledger.count()).toBe(0)
    expect(ledger.clearSession(CHILD)).toBe(0)
  })

  it('有债权死亡不叠加：两 claim 同批 → 各携同 deathSeq、fulfillsN=2，仍各一次 respond', () => {
    const { ledger, responds, respond } = bed
    armInjected(ledger, NID)
    armInjected(ledger, NID2)
    ledger.openWatch(PARENT, NID, 'w1')
    ledger.openWatch(PARENT, NID2, 'w2')
    deliverRespondTargets(ledger, ledger.onSessionDeath(CHILD, 'exit').targets, respond, { exitCode: null })
    expect(responds).toHaveLength(2)
    expect(new Set(responds.map((r) => r.payload.deathSeq))).toEqual(new Set([1]))
    expect(responds[0].payload.fulfillsN).toBe(2)
    expect(responds[1].payload.fulfillsN).toBe(2)
  })

  it('cause delete → reason deleted（词形分派）；exitCode 缺席不携该字段', () => {
    const { ledger, responds, respond } = bed
    armInjected(ledger)
    ledger.openWatch(PARENT, NID, 'w')
    deliverRespondTargets(ledger, ledger.onSessionDeath(CHILD, 'delete').targets, respond, {})
    expect(responds[0].payload.reason).toBe('deleted')
    expect('exitCode' in responds[0].payload).toBe(false)
    expect('stderrTail' in responds[0].payload).toBe(false)
  })

  it('无债权纯死亡（D5 裁决2）：无 claim 但 lifetime 在册 → 仍发一条 exited（fulfillsN=0）', () => {
    const { ledger, responds, respond } = bed
    ledger.arm({ parentSid: PARENT, notifyId: LIFETIME, kind: 'lifetime', sessionId: CHILD })
    ledger.openWatch(PARENT, LIFETIME, 'w-lt')
    deliverRespondTargets(ledger, ledger.onSessionDeath(CHILD, 'exit').targets, respond, {
      exitCode: null,
      stderrTail: collectStderrTail(''),
    })
    expect(responds).toHaveLength(1)
    expect(responds[0].payload.reason).toBe('exited')
    expect(responds[0].payload.fulfillsN).toBe(0)
    expect(responds[0].payload.exitCode).toBeNull()
    expect('stderrTail' in responds[0].payload).toBe(false) // 空 stderr 不填
  })

  it('stderr 超长截尾（保留尾部 400 字符，诊断价值在末段）', () => {
    const tail = collectStderrTail(`${'x'.repeat(1000)}-END`)
    expect(tail).toBeDefined()
    expect(tail!.length).toBeLessThanOrEqual(400)
    expect(tail!.endsWith('-END')).toBe(true)
    expect(collectStderrTail('')).toBeUndefined()
  })
})
// ─── U6_SINGLETON_REUSE（迁移）──────────────────────────────────────────────

describe('U6_SINGLETON_REUSE 迁移：单例 delivery handle 上 envelope meta notifyId 逐条不串键', () => {
  it('同父/子 session 复用同一 handle，两条带 meta 的投递各自回执 → 两 claim 各自 markInjected', async () => {
    const { ledger } = bed
    armInjected(ledger, NID) // 会随回执再次 markInjected（已 injected → no-op false，不破坏）
    // 第二笔债权（尚未受回执）
    ledger.arm({ parentSid: PARENT, notifyId: NID2, kind: 'claim', sessionId: CHILD })

    // 真 registry + onSettledMessage → markInjected 接线（组合根同款消费形态）
    const views = new Map<string, { id: string; isGenerating: boolean; isCompacting: boolean; isBashRunning: boolean }>([
      [CHILD, { id: CHILD, isGenerating: false, isCompacting: false, isBashRunning: false }],
    ])
    const client = { prompt: vi.fn(async () => ({})) }
    const registry = createSessionDeliveryRegistry({
      getSession: (sid) => (views.get(sid) as unknown as IManagedSessionView | undefined),
      ensureActive: async () => client as unknown as never,
      subscribeAgentSettled: () => () => {},
      recordWorkspace: () => {},
      getMessageBus: () => null,
      outboxStore: memOutboxStore(),
      onSettledMessage: (_sid, msg, outcome) => {
        const meta = msg.meta
        if (typeof meta?.notifyId !== 'string' || typeof meta?.parentSid !== 'string') return
        if (outcome === 'delivered') ledger.markInjected(meta.parentSid, meta.notifyId)
        else ledger.disarmDeliveryFailed(meta.parentSid, meta.notifyId)
      },
    })

    const handle = registry.getOrCreateDelivery(CHILD)
    // receiptAnchor 'acceptance' 申报（V2 D1 申报制义务）：缺省 'marker' 条目受理后挂
    // in-flight 等回执，mock 场景无确认路径 → onSettled('delivered') 永不触发
    await handle.sendChecked(
      { payload: { kind: 'text', content: 'one' }, meta: { notifyId: NID2, parentSid: PARENT } },
      { receiptAnchor: 'acceptance' },
    )
    expect(ledger.getClaim(PARENT, NID2)?.dispatched).toBe(true) // 单例 handle 上 per-message 回执各自锚定
    expect(ledger.getClaim(PARENT, NID)?.dispatched).toBe(true) // 既有记录不被串改
    expect(client.prompt).toHaveBeenCalledTimes(1)
    expect(handle).toBe(registry.getOrCreateDelivery(CHILD)) // 单例约束
  })
})
// ─── U6_MULTI_RUN（迁移）────────────────────────────────────────────────────

describe('U6_MULTI_RUN 迁移：两次 settled 两次 respond（settleSeq 批身份递增）', () => {
  it('同子 session 两个 run 各自兑现 → 两条 respond、settleSeq 1 与 2', () => {
    const { ledger, responds, respond } = bed
    // run 1：arm → 回执 → catch-up 开表（watch 晚于兑现到达）
    armInjected(ledger)
    deliverRespondTargets(ledger, ledger.settle(CHILD, 'done').targets, respond, { sessionFilePath: FILE })
    expect(responds).toHaveLength(0) // 无 watch：fulfilled-no-watch，等 catch-up
    const catchUp1 = ledger.openWatch(PARENT, NID, 'w1')
    expect(catchUp1.action).toBe('respond')
    if (catchUp1.action === 'respond') {
      deliverRespondTargets(ledger, [catchUp1.target], respond, { sessionFilePath: FILE })
    }
    // run 2：新债权 → settle 已挂 watch 即时 respond
    armInjected(ledger, NID2)
    ledger.openWatch(PARENT, NID2, 'w2')
    deliverRespondTargets(ledger, ledger.settle(CHILD, 'error').targets, respond, { sessionFilePath: FILE })

    expect(responds).toHaveLength(2)
    expect(responds[0].payload.settleSeq).toBe(1)
    expect(responds[0].payload.reason).toBe('completed')
    expect(responds[1].payload.settleSeq).toBe(2)
    expect(responds[1].payload.reason).toBe('failed') // status 逐 run 取终值
    expect(ledger.count()).toBe(0)
  })
})

describe('词形映射：aborted/death/settled → 协议 reason（F3 裁定映射归 bridge）', () => {
    it('aborted → cancelled 携 sessionId（静默收尾数据源不回带不消费）', () => {
    const payload = toWatchRespondPayload({ type: 'aborted' }, CHILD)
    expect(payload).toEqual({ reason: 'cancelled', sessionId: CHILD })
  })

  it('death → exited/deleted 携 sessionId 与 seq（死亡词形映射归 bridge）', () => {
    const payload = toWatchRespondPayload({ type: 'death', cause: 'exit', deathSeq: 1, fulfills: 0 }, CHILD, { sessionFilePath: FILE })
    expect(payload).toEqual({ reason: 'exited', sessionId: CHILD, deathSeq: 1, fulfillsN: 0, sessionFilePath: FILE })
  })

  it('settled meta：settleSeq/fulfillsN 直供 + outcome 三词形', () => {
    expect(toWatchRespondPayload({ type: 'settled', outcome: 'done', settleSeq: 3, fulfills: 2 }, CHILD))
      .toEqual({ reason: 'completed', sessionId: CHILD, settleSeq: 3, fulfillsN: 2 })
    expect(toWatchRespondPayload({ type: 'settled', outcome: 'error', settleSeq: 1, fulfills: 1 }, CHILD).reason).toBe('failed')
    expect(toWatchRespondPayload({ type: 'settled', outcome: 'stopped', settleSeq: 1, fulfills: 1 }, CHILD).reason).toBe('stopped')
  })

  it('death meta：cause 两词形 + deathSeq/fulfillsN + 诊断字段仅在提供时携带', () => {
    const base = { type: 'death', cause: 'exit', deathSeq: 2, fulfills: 1 } as const
    expect(toWatchRespondPayload(base, CHILD, { exitCode: null, stderrTail: 'boom' })).toEqual({
      reason: 'exited',
      sessionId: CHILD,
      deathSeq: 2,
      fulfillsN: 1,
      exitCode: null,
      stderrTail: 'boom',
    })
    expect(toWatchRespondPayload({ ...base, cause: 'delete' }, CHILD).reason).toBe('deleted')
  })
})
});

// ======================================================================
// ← src/services/session/session-lifecycle-gate.test.ts
// ======================================================================

function makeSummary(id: string): SessionSummary {
  return { id, label: 'test', cwd: '/tmp', status: 'idle', lastActiveAt: Date.now() }
}


/** fake EventAdapter（S3 迁移后 registerSession 真实现经 registerDeps.adapterFactory 装配 adapter）。 */
function makeFakeAdapter(): IEventAdapter {
  return { attach: vi.fn(), detach: vi.fn() } as unknown as IEventAdapter
}


/**
 * 构造最小 lifecycle 环境：svc/pm/configStore/sessionStore/workspaceService 全 mock。
 * S2 ISP 化（设计 §4.2 场景 B 主验收点）：svc 结构性满足 lifecycle 窄接口，svc stub 强转彻底消失。
 * S3 写点归位：initializeManagedSession 从 svc stub 移除（接口已删）——注册走真
 * registerSession（sessions Map 所有权在 lifecycle），装配依赖经 registerDeps 注入
 * fake adapterFactory；svc stub 面收窄为 10 方法 = 现接口实际消费方。
 */
function makeEnv() {
  const svc: ILifecycleSessionOps = {
    getExtensionPaths: vi.fn(async () => []),
    getSkillPaths: vi.fn(() => []),
    getReplaceSystemPrompt: vi.fn(() => undefined),
    getLaunchPresetOptions: vi.fn(async () => undefined),
    toSummary: vi.fn((s: IManagedSessionView) => makeSummary(s.id)),
    // S3-W2：创建入口收敛点（lifecycle 三处 return 前调用）
    notifySessionCreated: vi.fn(),
    findScannedSession: vi.fn(() => undefined),
    fetchAndBroadcastContext: vi.fn(async () => undefined),
    removeSessionEntry: vi.fn(),
    getActiveSummaries: vi.fn(() => []),
  }
  const client = {
    getState: vi.fn(async () => ({ sessionId: 'sess-1', sessionFile: undefined })),
    switchSession: vi.fn(async () => undefined),
  }
  const pm = {
    createSession: vi.fn(async () => client),
    rekey: vi.fn(),
    destroySession: vi.fn(async () => undefined),
    // D5② 短路预检读点（session-dead-structural-fixes）：undefined = 无 client → 不短路 → 全流程。
    getClient: vi.fn(() => undefined),
  } as unknown as IProcessManager
  const configStore = {
    getDefaultModel: vi.fn(() => ({ provider: 'test-provider', modelId: 'test-model' })),
  } as unknown as IConfigStore
  const sessionStore = {
    refreshAll: vi.fn(),
    invalidateScanCache: vi.fn(),
    persistPresetBinding: vi.fn(),
    persistProjectBinding: vi.fn(),
    // D5 整树软删通道（ISessionStore.trashDirectory）：本文件断言面 = sidecar 四后缀
    // unlink 家族，树删 no-op 即可（落盘效果由 cascade 测试族真跑覆盖）。
    trashDirectory: vi.fn(async () => {}),
  } as unknown as ISessionStore
  const workspaceService = { record: vi.fn() } as unknown as WorkspaceService
  const registerDeps: ISessionRegisterDeps = {
    adapterFactory: () => makeFakeAdapter(),
    getMessageBus: () => null,
    broadcastGlobal: () => {},
  }

  const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)
  return { svc, pm, configStore, sessionStore, workspaceService, client, lifecycle, registerDeps }
}


/** 让当前微任务/宏任务队列排空（gate pending 断言前用）。 */
async function flushTicks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((r) => setTimeout(r, 0))
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-lifecycle-gate', () => {
beforeEach(() => {
  vi.clearAllMocks()
})
afterEach(() => {
  // 重置模块级 gate——防测试间串扰（默认 resolved = 无 gate 语义）。
  setMigrationGate(Promise.resolve())
})
describe('SessionLifecycle × migration gate（D8-3）', () => {
  describe('create', () => {
    it('gate pending 时 create 挂起（pm.createSession 不被调用），resolve 后放行', async () => {
      const { lifecycle, pm, configStore } = makeEnv()
      let resolveGate!: (v: unknown) => void
      setMigrationGate(new Promise((res) => { resolveGate = res }))

      const cwd = mkdtempSync(join(tmpdir(), 'w29-gate-create-'))
      const pending = lifecycle.create(cwd, 't')
      await flushTicks()
      // gate 未 resolve：spawn 未发生，create 仍在挂起
      expect(pm.createSession).not.toHaveBeenCalled()
      expect(configStore.getDefaultModel).toHaveBeenCalledTimes(1)

      resolveGate(undefined)
      const summary = await pending
      expect(pm.createSession).toHaveBeenCalledTimes(1)
      expect(summary.id).toBe('sess-1')
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })

    it('gate 未注入（默认 resolved）时 create 不等待（与旧版一致）', async () => {
      const { lifecycle, pm } = makeEnv()
      // afterEach 已重置 gate；此处显式再设默认
      setMigrationGate(Promise.resolve())
      const cwd = mkdtempSync(join(tmpdir(), 'w29-gate-create-nogate-'))
      const summary = await lifecycle.create(cwd, 't')
      expect(pm.createSession).toHaveBeenCalledTimes(1)
      expect(summary.id).toBe('sess-1')
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })
  })

  describe('restoreSession', () => {
    it('gate pending 时 restore 挂起，resolve 后放行', async () => {
      const { lifecycle, pm, svc } = makeEnv()
      const dir = mkdtempSync(join(tmpdir(), 'w29-gate-restore-'))
      const filePath = join(dir, 'session.jsonl')
      writeFileSync(filePath, [
        { type: 'session', version: 3, id: 's-restore', timestamp: '2026-08-16T01:00:00.000Z', cwd: dir },
        { type: 'message', id: 'u1', parentId: null, timestamp: '2026-08-16T01:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
      ].map((l) => JSON.stringify(l)).join('\n') + '\n')
      const target: ScannedSession = { id: 's-restore', cwd: dir, filePath, name: 'restored', launchPresetId: undefined } as ScannedSession
      svc.findScannedSession = vi.fn(() => target) as never
      // S3 迁移：注册走真 registerSession（id = sessionId），makeEnv 的透传 toSummary
      // stub 保留 summary.id = 真 session.id 的行为绑定。

      let resolveGate!: (v: unknown) => void
      setMigrationGate(new Promise((res) => { resolveGate = res }))

      const pending = lifecycle.restoreSession('s-restore')
      await flushTicks()
      expect(pm.createSession).not.toHaveBeenCalled()

      resolveGate(undefined)
      const summary = await pending
      expect(pm.createSession).toHaveBeenCalledTimes(1)
      expect(summary.id).toBe('s-restore')
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })
  })

  describe('forkSession', () => {
    it('gate pending 时 fork 挂起，resolve 后放行', async () => {
      const { lifecycle, pm, svc } = makeEnv()
      // createForkedSessionFile 写入 getSessionsDir()（测试数据目录 sessions 子目录需先建）
      mkdirSync(getSessionsDir(), { recursive: true })
      const dir = mkdtempSync(join(tmpdir(), 'w29-gate-fork-'))
      const sourceFile = join(dir, 'source.jsonl')
      writeFileSync(sourceFile, [
        { type: 'session', version: 3, id: 's-fork-src', timestamp: '2026-08-16T01:00:00.000Z', cwd: dir },
        { type: 'message', id: 'u1', parentId: null, timestamp: '2026-08-16T01:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
        { type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-08-16T01:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] } },
      ].map((l) => JSON.stringify(l)).join('\n') + '\n')
      const source: ScannedSession = { id: 's-fork-src', cwd: dir, filePath: sourceFile, launchPresetId: undefined } as ScannedSession
      svc.findScannedSession = vi.fn(() => source) as never

      let resolveGate!: (v: unknown) => void
      setMigrationGate(new Promise((res) => { resolveGate = res }))

      const pending = lifecycle.forkSession('s-fork-src', 'a1', true, 'forked')
      await flushTicks()
      expect(pm.createSession).not.toHaveBeenCalled()

      resolveGate(undefined)
      const summary = await pending
      expect(pm.createSession).toHaveBeenCalledTimes(1)
      // S3 迁移：fork 新 session 由真 registerSession 注册（id = createForkedSessionFile
      // 生成的 forkedId，非固定值）——断言 summary 对应已入 Map 的新 session。
      expect(summary.id).not.toBe('s-fork-src')
      expect(lifecycle.has(summary.id)).toBe(true)
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })
    // [U8a W5 fork 锚迁移] 原 create-fork-anchor 的「fork 继承 sidecar 落盘」断言对象
    // 随写点退役消失，重设计为反向读可见断言——本文件 fork 走真实 createForkedSessionFile
    //（anchor 测试 mock 了 session-fork，无法承载产物内容断言）。fork 继承 = 源 path 上
    // 的 assistant entry 随产物进入新文件，extractLatestModelFromJsonl 反向读命中继承值
    //（与 pi 恢复读路径同源；thinkingLevel 无 entry → pi 默认 'off'）。
    it('fork 继承反向读可见：源 assistant entry 随产物继承，extractLatestModelFromJsonl 命中源模型', async () => {
      const { lifecycle, svc } = makeEnv()
      // createForkedSessionFile 写入 getSessionsDir()（测试数据目录 sessions 子目录需先建）
      mkdirSync(getSessionsDir(), { recursive: true })
      const dir = mkdtempSync(join(tmpdir(), 'u8a-fork-reverse-read-'))
      const sourceFile = join(dir, 'source.jsonl')
      writeFileSync(sourceFile, [
        { type: 'session', version: 3, id: 's-fork-src', timestamp: '2026-08-16T01:00:00.000Z', cwd: dir },
        { type: 'message', id: 'u1', parentId: null, timestamp: '2026-08-16T01:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
        { type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-08-16T01:00:02.000Z', message: { role: 'assistant', provider: 'src-provider', model: 'src-model', content: [{ type: 'text', text: 'hello' }] } },
      ].map((l) => JSON.stringify(l)).join('\n') + '\n')
      const source: ScannedSession = { id: 's-fork-src', cwd: dir, filePath: sourceFile, launchPresetId: undefined } as ScannedSession
      svc.findScannedSession = vi.fn(() => source) as never

      const summary = await lifecycle.forkSession('s-fork-src', 'a1', true, 'forked')

      const forked = lifecycle.get(summary.id)
      const forkedFilePath = forked?.sessionFilePath
      expect(forkedFilePath).toBeTruthy()
      expect(extractLatestModelFromJsonl(forkedFilePath!)).toEqual({
        modelId: 'src-provider/src-model',
        thinkingLevel: 'off',
      })
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })

    // r2-S1：model 门禁优先级——configStore 无默认 model 且源 session 也不存在时，
    // 错误码必须是 MODEL_NOT_CONFIGURED（先于 source not found 报出），
    // 与 create/restore 的错误优先级一致（见 session-lifecycle.ts forkSession 头部 r5-S2 注释）。
    it('model 未配置且 source 不存在时报 MODEL_NOT_CONFIGURED（优先于 source not found）', async () => {
      const { lifecycle, configStore, pm, svc } = makeEnv()
      configStore.getDefaultModel = vi.fn(() => null)
      svc.findScannedSession = vi.fn(() => undefined) as never

      await expect(lifecycle.forkSession('no-such-src', 'a1', true, 'forked')).rejects.toMatchObject({
        code: MODEL_NOT_CONFIGURED,
      })
      // 源解析未发生（门禁在其之前）：spawn 更不可达
      expect(pm.createSession).not.toHaveBeenCalled()
    })
  })

  it('getMigrationGate 可读当前 gate（组合根注入后非默认）', () => {
    setMigrationGate(Promise.resolve())
    expect(getMigrationGate()).toBeInstanceOf(Promise)
    const deferred = new Promise(() => undefined)
    setMigrationGate(deferred)
    expect(getMigrationGate()).toBe(deferred)
  })
})
describe('SessionLifecycle.delete（W19：sidecar 四后缀全家族清理，W11 观察项收尾）', () => {
  it('active 与 scanned 两分支都 unlink .meta/.preset/.project/.handoff 全部四后缀', async () => {
    const { lifecycle, svc, sessionStore } = makeEnv()
    const suffixes = ['.meta.json', '.preset.json', '.project.json', '.handoff.json']
    const setup = (tag: string) => {
      const f = join(mkdtempSync(join(tmpdir(), `w19-del-${tag}-`)), 's.jsonl')
      writeFileSync(f, '{"type":"session"}\n')
      suffixes.forEach((s) => writeFileSync(f + s, '{}'))
      return f
    }
    Object.assign(sessionStore, { trash: vi.fn(async () => {}), invalidateMetaCache: vi.fn() })
    const scanned = setup('scanned')
    svc.findScannedSession = vi.fn(() => ({ id: 's1', filePath: scanned })) as never
    await lifecycle.delete('s1')
    suffixes.forEach((s) => expect(existsSync(scanned + s)).toBe(false))
    // S3 迁移：active 分支判定改读 lifecycle 自持 Map——真 registerSession 注册 s2
    // （delete 内 detachSession 走所有者自查 + fake adapter；removeSessionEntry 仍经
    // svc 编排 stub），不再 stub svc.getSession。
    const active = setup('active')
    svc.removeSessionEntry = vi.fn() as never
    await lifecycle.registerSession('s2', {} as unknown as IPiEngine, tmpdir(), 'active', active)
    await lifecycle.delete('s2')
    suffixes.forEach((s) => expect(existsSync(active + s)).toBe(false))
  })
})
});
})

// ======================================================================
// ← src/services/session/__tests__/session-lifecycle2-bundle.test.ts
// ======================================================================
describe('session-lifecycle2-bundle', () => {
beforeEach(() => {
  pathMockMode.mode = 'lifecycle2'
})
afterEach(() => {
  pathMockMode.mode = ''
})

// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← src/services/session/__tests__/session-lifecycle-delete-gate.test.ts
// ======================================================================

const SID = 's-delete-gate'


/** 构造最小 lifecycle 环境（delete 门路径）：svc 提供 getActiveSummaries（deleteByCwd 收集面）*/
function makeEnv(
  scanned?: ScannedSession,
  opts?: { activeSummaries?: SessionSummary[]; scanResults?: ScannedSession[] },
) {
  const svc: ILifecycleSessionOps = {
    findScannedSession: vi.fn(() => scanned ?? undefined),
    toSummary: vi.fn(),
    getSkillPaths: vi.fn(),
    getExtensionPaths: vi.fn(),
    getReplaceSystemPrompt: vi.fn(),
    getLaunchPresetOptions: vi.fn(),
    fetchAndBroadcastContext: vi.fn(),
    removeSessionEntry: vi.fn(),
    notifySessionCreated: vi.fn(),
    getActiveSummaries: vi.fn(() => opts?.activeSummaries ?? []),
  }
  const destroySession = vi.fn(async () => {})
  const pm = { destroySession } as unknown as IProcessManager
  const sessionStore = {
    trash: vi.fn(async () => {}),
    trashDirectory: vi.fn(async () => {}),
    invalidateMetaCache: vi.fn(),
    invalidateScanCache: vi.fn(),
    refreshAll: vi.fn(),
    scanSessions: vi.fn(() => opts?.scanResults ?? []),
  } as unknown as ISessionStore
  const registerDeps: ISessionRegisterDeps = {
    adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
    getMessageBus: () => null,
    broadcastGlobal: () => {},
  }
  const lifecycle = new SessionLifecycle(
    svc,
    pm,
    { getDefaultModel: vi.fn(() => null) } as unknown as IConfigStore,
    sessionStore,
    {} as unknown as WorkspaceService,
    registerDeps,
  )
  return { lifecycle, destroySession }
}


/** 造活跃会话记录（真 registerSession 汇聚点）并置 isGenerating（occupancy 原语唯一写点） */
async function makeGeneratingSession(lifecycle: SessionLifecycle, mode: 'dispatching' | 'settling'): Promise<IManagedSessionRecord> {
  const client = { prompt: vi.fn() } as unknown as Parameters<typeof lifecycle.registerSession>[1]
  const record = await lifecycle.registerSession(SID, client, '/proj', 'gate-test', undefined, undefined)
  // dispatching → isGenerating=true；settling → isGenerating=false（门口径不含 settling）
  applySessionOccupancyTransition(record, null, mode)
  return record
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-lifecycle-delete-gate', () => {
beforeEach(() => {
  vi.clearAllMocks()
})
describe('SessionLifecycle.delete 生成中拒绝门（U8）', () => {
  it('dispatching（isGenerating=true）：reject delete_generating + 可操作文案，杀进程前置零执行', async () => {
    const { lifecycle, destroySession } = makeEnv()
    await makeGeneratingSession(lifecycle, 'dispatching')

    const err = await lifecycle.delete(SID).then(
      () => { throw new Error('delete 应被门拒绝') },
      (e: Error & { code?: string | number }) => e,
    )
    expect(err.code).toBe('delete_generating')
    expect(err.message).toContain('生成中')
    expect(err.message).toContain('停止生成')
    // 门在 userStoppedGate/fireDeathDisposition/detach 之前：杀进程链零触达
    expect(destroySession).not.toHaveBeenCalled()
  })

  it('settling（isGenerating=false）：门口径不含 settling，删除放行', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'u8-delete-gate-'))
    try {
      const filePath = join(dir, `${SID}.jsonl`)
      writeFileSync(filePath, '{"type":"session"}\n', 'utf-8')
      const { lifecycle, destroySession } = makeEnv()
      await makeGeneratingSession(lifecycle, 'settling')
      // 活跃分支的级联（trashSessionTree 经 cascade）走 sessionStore.trash mock——不校验盘上终态，
      // 本用例只锁「门放行」（到达 destroySession = 门未拦）
      await expect(lifecycle.delete(SID)).resolves.toBeUndefined()
      expect(destroySession).toHaveBeenCalledWith(SID)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('scanned（非活跃）会话：门短路放行，正常删除', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'u8-delete-gate-'))
    try {
      const filePath = join(dir, `${SID}.jsonl`)
      writeFileSync(filePath, '{"type":"session"}\n', 'utf-8')
      const scanned: ScannedSession = {
        id: SID, filePath, cwd: '/proj', timestamp: new Date().toISOString(),
        name: 'gate', outcome: null, lastModified: Date.now(), size: 100,
      } as ScannedSession
      const { lifecycle } = makeEnv(scanned)
      await expect(lifecycle.delete(SID)).resolves.toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  // delete-generating-error-localization：deleteByCwd 聚合把门拒绝的 code 透传进 failed[]
  // 条目（renderer 据此查 i18n 词条，不再插值 runtime 原文）；意外错误无 code 字段缺失回落
  // 原文由 renderer 侧测试覆盖。
  it('deleteByCwd：门拒绝会话进 failed[] 并透传 code=delete_generating，其余会话照常进 deleted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'u8-delete-bycwd-'))
    try {
      const filePath = join(dir, 's-deletable.jsonl')
      writeFileSync(filePath, '{"type":"session"}\n', 'utf-8')
      const deletable: ScannedSession = {
        id: 's-deletable', filePath, cwd: '/proj', timestamp: new Date().toISOString(),
        name: 'bycwd', outcome: null, lastModified: Date.now(), size: 10,
      } as ScannedSession
      const { lifecycle } = makeEnv(deletable, {
        // 收集面：生成中活跃会话（registerSession 后门拒绝）+ 同 cwd 的可删 scanned 会话
        activeSummaries: [{ id: SID, cwd: '/proj' } as SessionSummary],
        scanResults: [deletable],
      })
      await makeGeneratingSession(lifecycle, 'dispatching')

      const res = await lifecycle.deleteByCwd('/proj')
      expect(res.cwd).toBe('/proj')
      expect(res.deleted).toEqual(['s-deletable'])
      expect(res.failed).toHaveLength(1)
      expect(res.failed[0]?.sessionId).toBe(SID)
      expect(res.failed[0]?.code).toBe('delete_generating')
      // error 原文保留——renderer 未命中码时的回落源，日志同源
      expect(res.failed[0]?.error).toContain('生成中')
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
});

// ======================================================================
// ← src/services/session/__tests__/session-lifecycle-preset-fallback-disclosure.test.ts
// ======================================================================

// [session-cold-switch-perf §3.3-2] restoreSession 消费预热槽：槽空回退现状 spawn 链时
// 「顺带补位」会经同一构造链再调一次 pm.createSession（后台），干扰本文件 restore 主链的
// spawn 计数断言。槽本体由 src/__tests__/session-lifecycle-restore-seeding.test.ts
//（warmup-pi-slot 节）覆盖，此处 mock 恒空槽（take 恒 empty、零补位）。
/** 定义不可得的悬空 presetId（模拟用户删除的自定义模式）。 */
const GONE_PRESET_ID = 'custom:gone-uuid'


/** 内存 fake preset 服务：getPreset 命中与否驱动真实 resolveLaunchPresetOptions 的回落检测。 */
function makePresetService(availableIds: readonly string[]): PresetService {
  const resolution: PresetResolution = {
    skillPaths: undefined,
    extensionPaths: [],
    toolArgs: {},
    flags: { noSkills: false, noContextFiles: false },
  }
  return {
    getPreset: (id: string) => (availableIds.includes(id) ? { id } : undefined),
    resolve: () => resolution,
  } as unknown as PresetService
}


/** 真实 Summary 派生视图（git 端口 fake；W3 起三状态字段已删，无 states 读点）。 */
const gitInfoReader = {
  readGitInfo: () => undefined,
  pruneStaleCache: () => {},
} as unknown as IGitInfoReader


function makeSummaryReal(s: IManagedSessionView): SessionSummary {
  return buildSessionSummary(s, gitInfoReader)
}


/** 会话文件行集：header（restore 归一化判定与附着断言的真实输入）。 */
function makeLines(cwd: string): string[] {
  return [
    JSON.stringify({ type: 'session', version: 3, id: 'sess-restore', timestamp: '2026-09-01T00:00:00.000Z', cwd }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-09-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }),
  ]
}


function makeEnv_m2(presetService: PresetService, scanned: ScannedSession) {
  const client = {
    getState: vi.fn(async () => ({ sessionId: 'pi-restore' })),
    switchSession: vi.fn(async () => undefined),
    setSessionName: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined),
  }
  const createSession = vi.fn(async (_sessionId: string, _cwd: string, _options?: unknown) => client)
  const svc: ILifecycleSessionOps = {
    getExtensionPaths: vi.fn(async () => [] as string[]),
    getSkillPaths: vi.fn(() => [] as string[]),
    getReplaceSystemPrompt: vi.fn(() => undefined),
    // 真实检测链：resolveLaunchPresetOptions 决定是否附 fellBackFromPresetId
    getLaunchPresetOptions: (presetId: string, cwd: string) => resolveLaunchPresetOptions(presetService, presetId, cwd),
    toSummary: makeSummaryReal,
    notifySessionCreated: vi.fn(),
    findScannedSession: vi.fn(() => scanned),
    removeSessionEntry: vi.fn(),
    fetchAndBroadcastContext: vi.fn(async () => undefined),
    getActiveSummaries: vi.fn(() => []),
  }
  const pm = {
    createSession,
    destroySession: vi.fn(async () => undefined),
    getClient: vi.fn(() => undefined),
    rekey: vi.fn(),
  } as unknown as IProcessManager
  const configStore = {
    getDefaultModel: vi.fn(() => ({ provider: 'p', modelId: 'm' })),
  } as unknown as IConfigStore
  const sessionStore = {
    refreshAll: vi.fn(),
    invalidateScanCache: vi.fn(),
    persistPresetBinding: vi.fn(),
    persistProjectBinding: vi.fn(),
    persistAgentBinding: vi.fn(),
    trash: vi.fn(async () => undefined),
    invalidateMetaCache: vi.fn(),
  } as unknown as ISessionStore
  const workspaceService = { record: vi.fn() } as unknown as WorkspaceService
  const registerDeps: ISessionRegisterDeps = {
    adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
    getMessageBus: () => null,
    broadcastGlobal: () => {},
  }
  const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)
  return { lifecycle, createSession }
}


/** 取 pm.createSession 第 n 次调用的 options.env（F1b 出站通道断言）。 */
function spawnEnv(createSession: ReturnType<typeof makeEnv_m2>['createSession'], n = 0): Record<string, string> {
  const options = createSession.mock.calls[n]?.[2] as { env?: Record<string, string> } | undefined
  return options?.env ?? {}
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-lifecycle-preset-fallback-disclosure', () => {
describe('restore 回落披露（F1 / 设计 §7.5 E4）', () => {
  let dir: string
  let filePath: string

  beforeEach(() => {
    setMigrationGate(Promise.resolve())
    dir = mkdtempSync(join(tmpdir(), 'preset-fallback-'))
    sessionsDirMock.value = dir
    filePath = join(dir, 'sess-restore.jsonl')
    writeFileSync(filePath, makeLines(dir).join('\n') + '\n', 'utf-8')
  })

  afterEach(() => {
    setMigrationGate(Promise.resolve())
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  function scannedSession(launchPresetId: string | undefined): ScannedSession {
    return {
      id: 'sess-restore', filePath, cwd: dir, timestamp: '2026-09-01T00:00:00.000Z',
      name: 'target', lastModified: Date.now(), size: 0, outcome: null, launchPresetId,
      origin: { kind: 'direct' }, originSource: 'meta',
    }
  }

  it('模式定义不可得 → 回落事实置位并可从会话状态 / SessionSummary 读回（launchPresetFallbackTo=builtin:full）', async () => {
    // 只有 builtin:full 可得（悬空 id 定义不可得 → 真实回落检测命中）
    const env = makeEnv_m2(makePresetService(['builtin:full']), scannedSession(GONE_PRESET_ID))

    const summary = await env.lifecycle.restoreSession('sess-restore')

    // F1b 出站通道：回落事实随 spawn env 到达 pi 子进程（trace 扩展据此写 presetFallback）
    expect(spawnEnv(env.createSession, 0)).toMatchObject({
      TAIJI_PRESET_FALLBACK_FROM: GONE_PRESET_ID,
      TAIJI_PRESET_FALLBACK_TO: 'builtin:full',
    })

    // 携带层：summary 披露回落（renderer chip/声明行据此显示「本次以全工具模式启动」）
    expect(summary.launchPresetFallbackTo).toBe('builtin:full')
    // 原悬空 id 仍保留（chip 才能同时报「模式已删除（id）」）
    expect(summary.launchPresetId).toBe(GONE_PRESET_ID)
    // 会话状态读回（renderer reload 时 runtime 内存态重派生视图仍可复现，不依赖一次性广播）
    const active = env.lifecycle.get('sess-restore') as unknown as { launchPresetFallbackTo?: string }
    expect(active.launchPresetFallbackTo).toBe('builtin:full')
    expect(makeSummaryReal(active as unknown as IManagedSessionView).launchPresetFallbackTo).toBe('builtin:full')
  })

  it('模式定义仍可得 → 不置回落事实（不产生假陈述）', async () => {
    const env = makeEnv_m2(makePresetService(['builtin:full', GONE_PRESET_ID]), scannedSession(GONE_PRESET_ID))

    const summary = await env.lifecycle.restoreSession('sess-restore')

    expect(summary.launchPresetId).toBe(GONE_PRESET_ID)
    expect(summary.launchPresetFallbackTo).toBeUndefined()
    // F1b 出站通道：无回落 → 两键空串（不得对 pi 假披露）
    expect(spawnEnv(env.createSession, 0)).toMatchObject({
      TAIJI_PRESET_FALLBACK_FROM: '',
      TAIJI_PRESET_FALLBACK_TO: '',
    })
    const active = env.lifecycle.get('sess-restore') as unknown as { launchPresetFallbackTo?: string }
    expect(active.launchPresetFallbackTo).toBeUndefined()
  })

  it('历史 session 无 launchPresetId（builtin:full 兜底，非回落）→ 不置回落事实', async () => {
    const env = makeEnv_m2(makePresetService(['builtin:full']), scannedSession(undefined))

    const summary = await env.lifecycle.restoreSession('sess-restore')

    expect(summary.launchPresetId).toBe('builtin:full')
    expect(summary.launchPresetFallbackTo).toBeUndefined()
    // 历史 session 的 builtin:full 兜底不是「回落」——env 两键空串
    expect(spawnEnv(env.createSession, 0)).toMatchObject({
      TAIJI_PRESET_FALLBACK_FROM: '',
      TAIJI_PRESET_FALLBACK_TO: '',
    })
  })
})
});

const SID_m2 = 'sess-restore-idempotent'



type WarnSpy = ReturnType<typeof vi.spyOn>


/** K3 harness 同款：全 svc 面 mock + pm.getClient 恒返回活跃 client（短路判定的命中前提）。 */
function makeRestoreEnv() {
  const activeClient = {
    exited: false,
    getState: vi.fn(async () => ({ sessionId: SID_m2 })),
    switchSession: vi.fn(async (_sessionPath: string) => {}),
    setSessionName: vi.fn(async () => undefined),
  }
  // notifyCreated 提取引用（接口类型抹掉 vi.fn 方法侧，断言范围直接用原 mock）
  const notifyCreated = vi.fn()
  const svc: ILifecycleSessionOps = {
    getExtensionPaths: vi.fn(async () => [] as string[]),
    getSkillPaths: vi.fn(() => [] as string[]),
    getReplaceSystemPrompt: vi.fn(() => undefined),
    getLaunchPresetOptions: vi.fn(async () => undefined),
    toSummary: vi.fn((s: { id: string; label: string; cwd: string }): SessionSummary => ({
      id: s.id, label: s.label, cwd: s.cwd, status: 'active',
      lastActiveAt: 1,
    })),
    findScannedSession: vi.fn((id: string): ScannedSession | undefined => {
      const filePath = currentSourceFile.value
      const header = parseSessionHeader(filePath)
      if (!header || header.id !== id) return undefined
      return {
        id, filePath, cwd: header.cwd, name: 'target',
        lastModified: Date.now(), timestamp: header.timestamp, size: 0,
      } as ScannedSession
    }),
    removeSessionEntry: vi.fn(),
    fetchAndBroadcastContext: vi.fn(async () => undefined),
    notifySessionCreated: notifyCreated,
    getActiveSummaries: vi.fn(() => []),
  }
  const pm = {
    createSession: vi.fn(async () => activeClient),
    destroySession: vi.fn(async () => undefined),
    // D5② 短路预检读点：生产中 client 活跃 = pm 注册表命中；这里恒返回活跃 client，
    // 使「client 活跃」前提成立，短路与否定边界只由 sessions Map / exited 分流。
    getClient: vi.fn(() => activeClient),
  } as unknown as IProcessManager & {
    createSession: ReturnType<typeof vi.fn>
    destroySession: ReturnType<typeof vi.fn>
    getClient: ReturnType<typeof vi.fn>
  }
  const configStore = {
    getDefaultModel: vi.fn(() => ({ provider: 'p', modelId: 'm' })),
  } as unknown as IConfigStore
  const sessionStore = {
    refreshAll: vi.fn(),
    invalidateScanCache: vi.fn(),
    persistPresetBinding: vi.fn(),
    persistProjectBinding: vi.fn(),
    trash: vi.fn(async () => undefined),
    invalidateMetaCache: vi.fn(),
  } as unknown as ISessionStore
  const registerDeps: ISessionRegisterDeps = {
    adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
    getMessageBus: () => null,
    broadcastGlobal: () => {},
  }
  const lifecycle = new SessionLifecycle(
    svc,
    pm,
    configStore,
    sessionStore,
    { record: vi.fn() } as unknown as WorkspaceService,
    registerDeps,
  )
  return { lifecycle, pm, svc, notifyCreated }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-lifecycle-restore-idempotence', () => {
describe('restoreSession D5② 幂等短路', () => {
  let warnSpy: WarnSpy
  let dir: string

  beforeEach(() => {
    setMigrationGate(Promise.resolve())
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    dir = mkdtempSync(join(tmpdir(), 'restore-idempotence-'))
    const filePath = join(dir, `2026-09-15T00-00-00-000Z_${SID}.jsonl`)
    currentSourceFile.value = filePath
    sessionsDirMock_m2.value = dir
    writeFileSync(
      filePath,
      [
        JSON.stringify({ type: 'session', version: 3, id: SID_m2, timestamp: '2026-09-15T00:00:00.000Z', cwd: dir }),
        JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-09-15T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }),
      ].join('\n') + '\n',
      'utf-8',
    )
  })

  afterEach(() => {
    warnSpy.mockRestore()
    setMigrationGate(Promise.resolve())
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('client 活跃时二次 restore 短路：返回原 summary，不重开、不杀旧 pi、不摘条目、不重复通知', async () => {
    const { lifecycle, pm, svc, notifyCreated } = makeRestoreEnv()

    // #1：Map 为空 → 走全流程（spawn + 注册 + 通知）
    const first = await lifecycle.restoreSession(SID_m2)
    expect(first.id).toBe(SID_m2)
    expect(pm.createSession).toHaveBeenCalledTimes(1)
    expect(notifyCreated).toHaveBeenCalledTimes(1)

    warnSpy.mockClear()
    notifyCreated.mockClear()

    // #2：client 活跃 + Map 有条目 → 短路，零副作用
    const second = await lifecycle.restoreSession(SID_m2)

    expect(second).toEqual(first) // 返回现有 summary（同一注册记录的派生视图）
    expect(pm.createSession).toHaveBeenCalledTimes(1) // 未重开进程
    expect(pm.destroySession).not.toHaveBeenCalled() // 未杀旧 pi（K3 撞车回归锚）
    expect(svc.removeSessionEntry).not.toHaveBeenCalled() // 未摘 Map 条目
    expect(notifyCreated).not.toHaveBeenCalled() // 未重复通知
    // 短路命中不产生 kill 日志（错误规格 §3.4；与 kill-path-logging K3 互为正反例）
    expect(warnSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')).not.toContain('kill_source=restore_clear')
  })

  it('client 已退出（exited=true）：不短路，走清场重开（D5① K3 路径保持）', async () => {
    const { lifecycle, pm, svc } = makeRestoreEnv()

    await lifecycle.restoreSession(SID_m2) // #1 全流程注册
    pm.getClient.mockReturnValue({ exited: true }) // 旧 pi 已死

    await lifecycle.restoreSession(SID_m2)

    expect(warnSpy.mock.calls.map((c: unknown[]) => String(c[0])).some((l: string) => l.includes('kill_source=restore_clear'))).toBe(true)
    expect(pm.destroySession).toHaveBeenCalledWith(SID_m2) // 旧 pi 被清场
    expect(pm.createSession).toHaveBeenCalledTimes(2) // 重开
    expect(svc.notifySessionCreated).toHaveBeenCalledTimes(2) // 两次全流程各通知一次
  })

  it('client 活跃但 Map 无条目（registerSession 未完成的半截态）：不短路，走全流程重开', async () => {
    const { lifecycle, pm, svc } = makeRestoreEnv()

    // 首次调用即满足「client 活跃」但 Map 尚无条目 → 短路判定必须放行走全流程
    const summary = await lifecycle.restoreSession(SID_m2)

    expect(summary.id).toBe(SID_m2)
    expect(pm.createSession).toHaveBeenCalledTimes(1) // 全流程 spawn 发生
    expect(svc.notifySessionCreated).toHaveBeenCalledTimes(1)
  })
})
});

// ======================================================================
// ← src/services/session/__tests__/session-outcome-first-terminal.test.ts
// ======================================================================

let runDir: string


/** 真 SessionService 最小装置（session-service-plugin-data-clear.test.ts createSetup 同款）。 */
function createService(): { service: SessionService; sessionStore: PiSessionStore } {
  const client = { lastActivityAt: 1, exited: false } as unknown as IPiEngine
  const pm = {
    onSessionExit: vi.fn(),
    getClient: vi.fn(() => client),
    hasClient: vi.fn(() => false),
    destroySession: vi.fn(async () => undefined),
    destroyAll: vi.fn(async () => undefined),
  }
  const sessionStore = new PiSessionStore()
  vi.spyOn(sessionStore, 'refreshAll').mockImplementation(() => {})
  vi.spyOn(sessionStore, 'invalidateScanCache').mockImplementation(() => {})
  vi.spyOn(sessionStore, 'trash').mockImplementation(async () => undefined)
  const service = new SessionService(
    pm as unknown as IProcessManager,
    { broadcast: vi.fn(), send: vi.fn(), sendError: vi.fn() },
    () => ({ attach: vi.fn(), detach: vi.fn() }),
    tmpdir(),
    { getExtensionPaths: vi.fn().mockResolvedValue([]) } as unknown as IExtensionService,
    new PiConfigStore(),
    sessionStore,
    { readGitInfo: vi.fn(() => undefined), pruneStaleCache: vi.fn() },
    { record: vi.fn(), list: vi.fn(() => []) } as unknown as WorkspaceService,
  )
  return { service, sessionStore }
}


/** 经 lifecycle Map 塞入带 sessionFilePath 的最小记录（persistSessionOutcome 的定位路径）。 */
function registerSessionRecord(
  service: SessionService,
  sid: string,
  filePath: string,
  overrides: Partial<ManagedSession> = {},
): void {
  const lifecycle = (service as unknown as { lifecycle: SessionLifecycle }).lifecycle
  const sessions = (lifecycle as unknown as { sessions: Map<string, IManagedSessionRecord> }).sessions
  sessions.set(sid, {
    id: sid,
    cwd: runDir,
    label: 't',
    modelId: 'm',
    createdAt: 1,
    lastActiveAt: 1,
    tokenCount: 0,
    inputTokens: 0,
    bashRunToken: undefined,
    occupancy: { turn: 'idle', compacting: false, bash: false, handingOff: false },
    sessionFilePath: filePath,
    ...overrides,
  } as IManagedSessionRecord)
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-outcome-first-terminal', () => {
beforeAll(() => {
  runDir = mkdtempSync(join(tmpdir(), 'session-outcome-first-terminal-'))
})
afterAll(() => {
  rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('persistSessionOutcome 第一终态优先（chat-flow-consistency 缺陷 2 方案 2）', () => {
  it('已有 done 终态 → 后写 stopped 跳过（settling 窗口 abort 不覆盖自然完成的 done）', () => {
    const { service, sessionStore } = createService()
    const filePath = join(runDir, 's-done.jsonl')
    writeFileSync(filePath, '{}\n')
    persistSessionEnd(filePath, 'done', 'natural finish')
    expect(sessionStore.extractSessionOutcome(filePath)).toBe('done')

    registerSessionRecord(service, 's1', filePath)
    service.persistSessionOutcome('s1', 'stopped', 'User aborted')
    // 第一终态优先：done 不被覆盖（会话不误标 stopped、不骗出恢复入口）
    expect(sessionStore.extractSessionOutcome(filePath)).toBe('done')
  })

  it('已有 error 终态 → 后写 stopped/done 均跳过', () => {
    const { service, sessionStore } = createService()
    const filePath = join(runDir, 's-error.jsonl')
    writeFileSync(filePath, '{}\n')
    persistSessionEnd(filePath, 'error', 'first failure')
    registerSessionRecord(service, 's2', filePath)
    service.persistSessionOutcome('s2', 'stopped', 'User aborted')
    service.persistSessionOutcome('s2', 'done')
    expect(sessionStore.extractSessionOutcome(filePath)).toBe('error')
  })

  it('无既有终态 → 正常写入（首终态落盘通路不拦）', () => {
    const { service, sessionStore } = createService()
    const filePath = join(runDir, 's-fresh.jsonl')
    writeFileSync(filePath, '{}\n')
    registerSessionRecord(service, 's3', filePath)
    service.persistSessionOutcome('s3', 'stopped', 'User aborted')
    expect(sessionStore.extractSessionOutcome(filePath)).toBe('stopped')
  })

  it('先写者赢的竞态口径：stopped 先写 → 后到 agent_end 的 done 跳过（对齐进程退出链「abort reason 更具诊断价值」）', () => {
    const { service, sessionStore } = createService()
    const filePath = join(runDir, 's-race.jsonl')
    writeFileSync(filePath, '{}\n')
    registerSessionRecord(service, 's4', filePath)
    service.persistSessionOutcome('s4', 'stopped', 'User aborted')
    service.persistSessionOutcome('s4', 'done')
    expect(sessionStore.extractSessionOutcome(filePath)).toBe('stopped')
  })
})
describe('跨回合终态放行（dmg-r1-1：新回合受理入口清旧终态 sidecar）', () => {
  it('stopped 先写 → 新回合受理 clearSessionOutcome → 新回合正常完成 done 应覆盖', () => {
    const { service, sessionStore } = createService()
    const filePath = join(runDir, 's-cross-stopped.jsonl')
    writeFileSync(filePath, '{}\n')
    registerSessionRecord(service, 's7', filePath)
    // 上一回合：用户 abort → stopped 落盘
    service.persistSessionOutcome('s7', 'stopped', 'User aborted')
    expect(sessionStore.extractSessionOutcome(filePath)).toBe('stopped')
    // 新回合受理（message-dispatcher.runAcceptance 受理成功后的调用点）：清旧终态
    service.clearSessionOutcome('s7')
    expect(sessionStore.extractSessionOutcome(filePath)).toBeNull()
    // 新回合正常完成：done 不再被旧 stopped 拦截（重启后侧栏按新终态显示）
    service.persistSessionOutcome('s7', 'done')
    expect(sessionStore.extractSessionOutcome(filePath)).toBe('done')
  })

  it('error → done 同型：新回合受理清旧 error 后，新回合完成 done 应覆盖', () => {
    const { service, sessionStore } = createService()
    const filePath = join(runDir, 's-cross-error.jsonl')
    writeFileSync(filePath, '{}\n')
    registerSessionRecord(service, 's8', filePath)
    service.persistSessionOutcome('s8', 'error', 'LLM failed')
    expect(sessionStore.extractSessionOutcome(filePath)).toBe('error')
    service.clearSessionOutcome('s8')
    service.persistSessionOutcome('s8', 'done')
    expect(sessionStore.extractSessionOutcome(filePath)).toBe('done')
  })

  it('未受理新回合（不清除）时第一终态优先保护原样生效：done 仍被旧 stopped 拦截（同回合竞态口径回归锚）', () => {
    const { service, sessionStore } = createService()
    const filePath = join(runDir, 's-cross-guard.jsonl')
    writeFileSync(filePath, '{}\n')
    registerSessionRecord(service, 's9', filePath)
    service.persistSessionOutcome('s9', 'stopped', 'User aborted')
    service.persistSessionOutcome('s9', 'done')
    expect(sessionStore.extractSessionOutcome(filePath)).toBe('stopped')
  })

  it('clearSessionOutcome 对无 sidecar 的会话幂等无害（进行中会话常态）', () => {
    const { service } = createService()
    const filePath = join(runDir, 's-cross-nometa.jsonl')
    writeFileSync(filePath, '{}\n')
    registerSessionRecord(service, 's10', filePath)
    expect(() => service.clearSessionOutcome('s10')).not.toThrow()
  })
})
describe('session-manager send 通路受理清旧终态（session-manager-send-sidecar-stale，第二受理点对齐 dmg-r1-1）', () => {
  /**
   * handler 装置：真 SessionService（受理清 sidecar 走真删 + 真缓存失效，归属校验走真
   * getSummary 派生）+ mock delivery（sendChecked 受理形态可控）。sendExtensionUiResponse
   * 捕获 respond JSON 断言回包。
   */
  function makeHandler(service: SessionService, sendChecked: () => Promise<unknown>): {
    handler: SessionManagerHandler
    respond: ReturnType<typeof vi.fn>
  } {
    const respond = vi.fn(() => true)
    const delivery = {
      getOrCreateDelivery: () => ({ sendChecked: vi.fn(sendChecked) }),
    } as unknown as SessionDeliveryRegistry
    const handler = new SessionManagerHandler({
      sessionService: service,
      delivery,
      sendExtensionUiResponse: respond,
      notifySessionChanged: () => {},
    })
    return { handler, respond }
  }

  it('send 受理成功（queued）→ 旧终态 sidecar 被清，新回合终态不再被拦', async () => {
    const { service, sessionStore } = createService()
    const filePath = join(runDir, 's-agent-send.jsonl')
    writeFileSync(filePath, '{}\n')
    registerSessionRecord(service, 's11', filePath, {
      spawnSource: 'agent',
      parentAgentSessionId: 'parent-1',
    })
    // 上一回合：abort → stopped 落盘
    service.persistSessionOutcome('s11', 'stopped', 'User aborted')
    expect(sessionStore.extractSessionOutcome(filePath)).toBe('stopped')

    const { handler, respond } = makeHandler(service, async () => undefined)
    await handler.handle('req-sm-1', 'parent-1', 'send', { sessionId: 's11', prompt: 'continue' })
    // 受理成功回包（queued，无 notifyId → willNotify false）
    expect(respond).toHaveBeenCalledTimes(1)
    expect(JSON.parse(respond.mock.calls[0][2] as string)).toEqual({ queued: true, willNotify: false })
    // 受理清旧终态：sidecar 已删，新周期 done 可正常写入
    expect(sessionStore.extractSessionOutcome(filePath)).toBeNull()
    service.persistSessionOutcome('s11', 'done')
    expect(sessionStore.extractSessionOutcome(filePath)).toBe('done')
  })

  it('send 受理失败（sendChecked throw）→ 旧终态保留（被拒的提交不开启新周期）', async () => {
    const { service, sessionStore } = createService()
    const filePath = join(runDir, 's-agent-send-fail.jsonl')
    writeFileSync(filePath, '{}\n')
    registerSessionRecord(service, 's12', filePath, {
      spawnSource: 'agent',
      parentAgentSessionId: 'parent-1',
    })
    service.persistSessionOutcome('s12', 'stopped', 'User aborted')

    const { handler, respond } = makeHandler(service, async () => {
      throw new Error('target unreachable')
    })
    await handler.handle('req-sm-2', 'parent-1', 'send', { sessionId: 's12', prompt: 'continue' })
    // 失败回包走 error + hint（hint 恢复指引），旧终态原样保留。v13.1 D9 失败文案 =
    // 受理留队 + 补投指引的长版（原文案以子串面锁：故障根因 target unreachable 仍在场）；
    // [E2] agent 面向文案全英文：error 主体 = accepted and queued + startup verification 同 id 重投。
    const payload = JSON.parse(respond.mock.calls[0][2] as string) as Record<string, unknown>
    expect(payload['error']).toContain('target unreachable')
    expect(payload['error']).toContain('delivery accepted and queued')
    expect(payload['error']).toContain('redelivered by startup verification')
    expect(payload['hint']).toContain('do not resend')
    expect(sessionStore.extractSessionOutcome(filePath)).toBe('stopped')
  })
})
describe('handleTurnEndSideEffects willRetry 中间失败跳终态（chat-flow-consistency 缺陷 1 方案 A）', () => {
  it('willRetry=true → persistSessionOutcome 不调用（attempt 级失败不落盘终态）', () => {
    const { service, sessionStore } = createService()
    const filePath = join(runDir, 's-retry.jsonl')
    writeFileSync(filePath, '{}\n')
    registerSessionRecord(service, 's5', filePath)
    const outcomeSpy = vi.spyOn(service, 'persistSessionOutcome')
    service.handleTurnEndSideEffects('s5', 'error', true)
    expect(outcomeSpy).not.toHaveBeenCalled()
    expect(sessionStore.extractSessionOutcome(filePath)).toBeNull()
  })

  it('willRetry=false/缺省 → 终态照写（stopReason error → error）', () => {
    const { service, sessionStore } = createService()
    const filePath = join(runDir, 's-final.jsonl')
    writeFileSync(filePath, '{}\n')
    registerSessionRecord(service, 's6', filePath)
    service.handleTurnEndSideEffects('s6', 'error', false)
    expect(sessionStore.extractSessionOutcome(filePath)).toBe('error')
    service.handleTurnEndSideEffects('s6', undefined)
    expect(sessionStore.extractSessionOutcome(filePath)).toBe('error') // 已有终态，first wins
  })
})
});

// ======================================================================
// ← src/services/session/__tests__/session-list-query.test.ts
// ======================================================================

function line(piSessionId: string, mainSid: string, createdAt: number, cwd = '/repo/a'): BtwLineRecord {
  return {
    piSessionId,
    mainSid,
    cwd,
    label: 'basename-cwd', // 旧形态：全部同名——label 重定义后不再使用该字段
    threadDir: `/root/${mainSid}/btw`,
    sessionFilePath: `/root/${mainSid}/btw/${piSessionId}.jsonl`,
    snapshotKind: 'forked',
    surface: 'btw',
    createdAt,
    pendingInteraction: false,
    contractRounds: 1,
  }
}


function summary(id: string, cwd: string, lastActiveAt: number): SessionSummary {
  return { id, label: id, cwd, status: 'idle', lastActiveAt, surface: 'sidebar' }
}


/** 侧栏分组（scanner.listPersistedSessions 的产物形态：cwd 分组 + 组内 lastActiveAt 降序） */
const SIDEBAR_GROUPS: SessionGroup[] = [
  { cwd: '/repo/a', sessions: [summary('main-a1', '/repo/a', 300), summary('main-a2', '/repo/a', 100)] },
  { cwd: '/repo/b', sessions: [summary('main-b1', '/repo/b', 200)] },
]


function makeService(lines: BtwLineRecord[], generating: ReadonlySet<string> = new Set()): SessionListQueryService {
  return new SessionListQueryService({
    listSidebarGroups: () => SIDEBAR_GROUPS.map((g) => ({ cwd: g.cwd, sessions: [...g.sessions] })),
    listBtwLines: () => lines,
    isLineGenerating: (id) => generating.has(id),
  })
}


/** SessionGroup[] → 扁平 id 清单（保序） */
function ids(groups: SessionGroup[]): string[] {
  return groups.flatMap((g) => g.sessions.map((s) => s.id))
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-list-query', () => {
describe('session-list-query：{surface:"btw", mainSessionId} 过滤（验收项 12①，含负例）', () => {
  const lines = [
    line('line-a1', 'main-a1', 10),
    line('line-a2', 'main-a1', 20),
    line('line-b1', 'main-b1', 15),
  ]

  it('只返回该主会话名下的线，id 为线 pi 真实会话 id', () => {
    const groups = makeService(lines).list({ surface: 'btw', mainSessionId: 'main-a1' })
    expect(ids(groups)).toEqual(['line-a1', 'line-a2'])
    // 全部条目 surface 恒 'btw'（侧栏条目不得混入）
    expect(groups.every((g) => g.sessions.every((s) => s.surface === 'btw'))).toBe(true)
  })

  it('负例：传 B 主会话 id 不得返回 A 名下的线', () => {
    const groups = makeService(lines).list({ surface: 'btw', mainSessionId: 'main-b1' })
    expect(ids(groups)).toEqual(['line-b1'])
    expect(ids(groups)).not.toContain('line-a1')
    expect(ids(groups)).not.toContain('line-a2')
  })

  it('未知 mainSessionId → 空结果（不回落全量）', () => {
    expect(makeService(lines).list({ surface: 'btw', mainSessionId: 'ghost-main' })).toEqual([])
  })
})
describe('session-list-query：{surface:"sidebar"} 与侧栏口径逐条一致（验收项 12②）', () => {
  it('组序/组内序/条目对象与侧栏分组原样一致（同一 owner 派生）', () => {
    const groups = makeService([line('line-a1', 'main-a1', 10)]).list({ surface: 'sidebar' })
    expect(groups).toEqual(SIDEBAR_GROUPS)
    // 侧栏口径不含任何 btw 线条目
    expect(groups.flatMap((g) => g.sessions).some((s) => s.surface === 'btw')).toBe(false)
  })

  it('无参 = 全量：侧栏条目 + 全部线条目并存（供抽屉/调试用）', () => {
    const groups = makeService([line('line-a1', 'main-a1', 10), line('line-b1', 'main-b1', 15)]).list({})
    expect(ids(groups)).toEqual(['main-a1', 'main-a2', 'line-a1', 'line-b1', 'main-b1'])
  })

  it('{surface:"btw"} 无 mainSessionId = 全部主会话的线（全局按 createdAt 升序）', () => {
    const groups = makeService([
      line('line-a2', 'main-a1', 20),
      line('line-b1', 'main-b1', 15),
      line('line-a1', 'main-a1', 10),
    ]).list({ surface: 'btw' })
    expect(ids(groups)).toEqual(['line-a1', 'line-b1', 'line-a2'])
  })
})
describe('session-list-query：线条目合成规则（§5-W4b 必填字段派生）', () => {
  it('label = btw-<序号>（同主会话按 createdAt 升序编号，跨主会话独立编号）+ cwd/status/lastActiveAt 派生', () => {
    const lines = [
      line('line-a2', 'main-a1', 20),
      line('line-a1', 'main-a1', 10),
      line('line-b1', 'main-b1', 15),
    ]
    const groups = makeService(lines).list({ surface: 'btw' })
    const entries = groups.flatMap((g) => g.sessions)
    // 全局按 createdAt 升序（10 → 15 → 20）；序号按**所属主会话内**创建次序独立编号
    expect(entries.map((s) => [s.id, s.label])).toEqual([
      ['line-a1', 'btw-1'],
      ['line-b1', 'btw-1'],
      ['line-a2', 'btw-2'],
    ])
    // cwd = 线 cwd（= 所属主会话 cwd）；lastActiveAt = 线 createdAt；sessionFile 透传
    const a1 = entries.find((s) => s.id === 'line-a1')
    expect(a1).toMatchObject({
      cwd: '/repo/a',
      status: 'idle',
      lastActiveAt: 10,
      surface: 'btw',
      sessionFile: '/root/main-a1/btw/line-a1.jsonl',
    })
  })

  it('status 派生：lifecycle 记录 isGenerating → active（不伪造、不恒 idle）', () => {
    const groups = makeService(
      [line('line-a1', 'main-a1', 10), line('line-a2', 'main-a1', 20)],
      new Set(['line-a2']),
    ).list({ surface: 'btw', mainSessionId: 'main-a1' })
    expect(groups[0]?.sessions.map((s) => [s.id, s.status])).toEqual([
      ['line-a1', 'idle'],
      ['line-a2', 'active'],
    ])
  })

  it('组内次序：侧栏条目在前 + 线条目按 createdAt 升序追加（flatten 后最新线在末位）', () => {
    const groups = makeService([
      line('line-a2', 'main-a1', 20),
      line('line-a1', 'main-a1', 10),
    ]).list({})
    const groupA = groups.find((g) => g.cwd === '/repo/a')
    expect(groupA?.sessions.map((s) => s.id)).toEqual(['main-a1', 'main-a2', 'line-a1', 'line-a2'])
  })
})
});
})

// ======================================================================
// ← src/services/session/__tests__/session-locate-single-source.test.ts
// ======================================================================
describe('session-locate-single-source', () => {
beforeEach(() => {
  pathMockMode.mode = 'locate'
})
afterEach(() => {
  pathMockMode.mode = ''
})

const scanSpy = vi.mocked(findScannedSessionFileById)
const layoutSpy = vi.mocked(findBtwLineFileByLayout)


const MAIN_SID = '019a1b2c-0000-7000-8000-000000000001'
const LINE_SID = '019a1b2c-0000-7000-8000-000000000002'
const UNKNOWN_SID = '019a1b2c-0000-7000-8000-000000000003'
const MAIN_MODEL = 'prov-main/model-main'
const LINE_MODEL = 'prov-line/model-line'


let dataDir: string
let workDir: string
let origDataDir: string | undefined
let mainFile: string
let lineFile: string


/** 写一份最小 session JSONL（header + session_info + model_change + thinking_level_change）。 */
function writeSessionFile(filePath: string, sid: string, cwd: string, provider: string, modelId: string, thinkingLevel: string): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, [
    JSON.stringify({ type: 'session', id: sid, cwd, timestamp: '2026-01-01T00:00:00.000Z' }),
    JSON.stringify({ type: 'session_info', id: 's1' }),
    JSON.stringify({ type: 'model_change', id: 'mc1', parentId: 's1', provider, modelId, timestamp: '2026-01-01T00:00:01.000Z' }),
    JSON.stringify({ type: 'thinking_level_change', id: 'tl1', parentId: 'mc1', thinkingLevel, timestamp: '2026-01-01T00:00:02.000Z' }),
  ].join('\n') + '\n', 'utf8')
}


/** 冷读链装配（注入缝镜像生产投影接线：session-state-projection.ts 构造器）。 */
function makeQuery(): { query: SessionStateQuery; traces: SessionStateColdReadTrace[] } {
  const traces: SessionStateColdReadTrace[] = []
  const query = new SessionStateQuery({
    getClient: () => undefined,
    getReplicatedStates: () => undefined,
    locateMainSessionFileFromCache: (sid) => findCachedSessionFileById(sid),
    locateMainSessionFileFromDisk: (sid) => findScannedSessionFileById(sid),
    // 注册表判别恒 miss = 重启后的不在册线（lifecycle.sessions 无记录）→ 布局兜底可达成
    locateBtwLineFile: () => undefined,
    locateBtwLineFileByLayout: (sid) => findBtwLineFileByLayout(sid),
    onColdRead: (t) => traces.push(t),
  })
  return { query, traces }
}


/** 链 A（纯读）的扫描会把 meta 填进 sessionMetaCache；清掉让链 B 的段 1 miss、落到段 2。 */
function resetColdCaches(): void {
  _resetSessionMetaCacheForTest()
  invalidateScanDirCache()
}


beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'locate-single-source-'))
  workDir = mkdtempSync(join(tmpdir(), 'locate-single-source-work-'))
  origDataDir = process.env.TAIJI_AGENT_DATA_DIR
  process.env.TAIJI_AGENT_DATA_DIR = dataDir
  resetColdCaches()
  scanSpy.mockClear()
  layoutSpy.mockClear()
  // 主会话落 pi sessions 扫描面（<agentDir>/sessions/，未迁移形态顶层文件）
  mainFile = join(dataDir, 'agent', 'sessions', `${MAIN_SID}.jsonl`)
  writeSessionFile(mainFile, MAIN_SID, workDir, 'prov-main', 'model-main', 'high')
  // btw 线落存储树布局（<dataDir>/ext-sessions/<mainSid>/btw/，构造性不在扫描面）
  lineFile = join(dataDir, 'ext-sessions', MAIN_SID, 'btw', `${LINE_SID}.jsonl`)
  writeSessionFile(lineFile, LINE_SID, workDir, 'prov-line', 'model-line', 'low')
})


afterEach(() => {
  if (origDataDir === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
  else process.env.TAIJI_AGENT_DATA_DIR = origDataDir
  resetColdCaches()
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})


describe('会话定位读链同源同参绑定（dmg-r1-9）', () => {
  it('磁盘段：两链经同一 scan 定位函数、同参；磁盘命中即止，两链都不枚举 btw 存储树', async () => {
    // 链 A（纯读）：file-service resolveSessionContext
    const resA = resolveSessionContext(MAIN_SID, () => undefined)
    expect(resA.kind).toBe('disk')
    if (resA.kind !== 'disk') throw new Error('unreachable: 磁盘段未命中')
    expect(resA.filePath).toBe(mainFile)
    expect(resA.cwd).toBe(workDir) // cwd 经单函数返回值透出（彼链不做自己的 scan+find）

    resetColdCaches()

    // 链 B（冷读）：SessionStateQuery.getState
    const { query, traces } = makeQuery()
    const state = await query.getState(MAIN_SID)
    expect(state).toEqual({ sessionId: MAIN_SID, modelId: MAIN_MODEL, thinkingLevel: 'high' })
    expect(traces[0]).toMatchObject({ source: 'disk-scan', found: true })

    // 对拍：冷读链读到的文件 = 纯读链定位到的同一个文件（两 fixture 文件模型记录不同，
    // 读错文件这里就会红）
    expect(extractLatestModelFromJsonl(resA.filePath)).toEqual({ modelId: MAIN_MODEL, thinkingLevel: 'high' })

    // 同源同参：两链都以同一 sessionId 调同一 scan 定位函数，各一次
    expect(scanSpy.mock.calls).toEqual([[MAIN_SID], [MAIN_SID]])
    // 磁盘段命中即止：两链都不枚举 btw 存储树（布局兜底沉到最后）
    expect(layoutSpy).not.toHaveBeenCalled()
  })

  it('btw 布局段：两链经同一布局定位函数、同参（重启后不在册线，两段 miss 后兜底）', async () => {
    // 布局单函数寻址锚（先于两链调用取，取的是共享实装的解析结果）
    expect(findBtwLineFileByPiSessionId(LINE_SID)).toBe(lineFile)

    // 链 A（纯读）：扫描面 miss + 布局命中 → btw-line 判别形态
    const resA = resolveSessionContext(LINE_SID, () => undefined)
    expect(resA).toEqual({ kind: 'btw-line' })

    resetColdCaches()

    // 链 B（冷读）：注册表 miss → 段 1 miss → 段 2 miss → 布局兜底命中
    const { query, traces } = makeQuery()
    const state = await query.getState(LINE_SID)
    expect(state).toEqual({ sessionId: LINE_SID, modelId: LINE_MODEL, thinkingLevel: 'low' })
    expect(traces[0]).toMatchObject({ source: 'btw-registry', found: true })

    // 对拍：冷读链读到的文件 = 布局单函数寻址到的同一个文件
    expect(extractLatestModelFromJsonl(lineFile)).toEqual({ modelId: LINE_MODEL, thinkingLevel: 'low' })

    // 同源同参：两链都先 scan（miss）后 layout（命中），同一 sessionId、次序一致
    expect(scanSpy.mock.calls).toEqual([[LINE_SID], [LINE_SID]])
    expect(layoutSpy.mock.calls).toEqual([[LINE_SID], [LINE_SID]])
  })

  it('全 miss：两链经同两个定位函数、同参，终局一致（not-found / SESSION_NOT_FOUND）', async () => {
    const resA = resolveSessionContext(UNKNOWN_SID, () => undefined)
    expect(resA).toEqual({ kind: 'not-found' })

    resetColdCaches()

    const { query } = makeQuery()
    await expect(query.getState(UNKNOWN_SID)).rejects.toBeInstanceOf(SessionNotFoundError)

    expect(scanSpy.mock.calls).toEqual([[UNKNOWN_SID], [UNKNOWN_SID]])
    expect(layoutSpy.mock.calls).toEqual([[UNKNOWN_SID], [UNKNOWN_SID]])
  })
})
})
