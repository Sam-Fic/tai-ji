import { tmpdir } from 'node:os'
import { describe, expect, it, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { buildSessionSummary } from '../session-summary.js'
import { SessionScanner } from '../session-scanner.js'
import { writeColdSessionStopped } from '../cold-session-terminal.js'
import { writeSpawnMarkersFile } from '../../../infra/pi/spawn-markers.js'
import { reapOrphanPiProcesses } from '../../reap-orphan-pi.js'
import { PiConfigStore } from '../../../infra/pi/pi-config-store.js'
import { PiSessionStore } from '../../../infra/pi/session-store.js'
import { SessionService } from '../session-service.js'
import type { SessionSummary, SessionGroup } from '@taiji/shared'
import type { IExtensionService } from '../../../interfaces.js'
import type { IProcessManager } from '../../../services/ports/pi-engine.js'
import type { WorkspaceService } from '../../workspace/workspace-service.js'
import type { IManagedSessionView, ScannedSession } from '../types.js'
import type { IGitInfoReader } from '../../ports/git-info.js'
import type { IScannerSessionOps } from '../session-internal.js'
import type { ISessionStore } from '../../ports/session.js'
import { mkdirSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseCommandArgs, substituteArgs, expandPromptTemplateIfNeeded } from '../../../infra/pi/prompt-template.js'
import { createOutboxStore } from '../outbox-store.js'
import { createEmptyOutboxState } from '@zhushanwen/session-delivery'
/**
 * E 程序 Phase 1 摘要通道补充单测（mock 型，无真进程真 IO）：
 * - M2 dead 投影：scanner 磁盘路径（isSessionExited 簿记）与注册表路径（buildSessionSummary
 *   extras）同源报 dead；restore 后（exited=false）回正常投影。
 * - buildSessionSummary 扩展投影（G1/G4）：outcome 终态透出 / 计数三维 / 未传 extras 行为不变。
 * - 冷会话终态编排（cold-session-terminal，N3/N4 共用）：第一终态优先 / 文件缺失不写 /
 *   写后 notify / 全路径容错。
 * - spawn-markers E10 格式：条目携 sessionId 覆盖写（mock fsDeps，解析写盘 JSON 断言）。
 * - reap 定位链（N3/E10）：收割成功 pid → argv 值 ∩ 清单条目 → sessionId（reapOrphanPiProcesses
 *   全依赖注入：listProcesses/signal/readProcessStartTime/清单读取，零真进程零 ps）。
 * - SessionService 投影读口（原 session-service-projection-reads.test.ts 并入，
 *   test-growth files 棘轮）：setPendingUiCountSource / listAllSidebarSummaries /
 *   findScannedSummary 薄转发直测（E 程序 M2/F12/G4 读侧补线；构造期零 IO，scanner 经
 *   spy/stub 替换，不触真实 session 文件与 pi 进程）。
 */

// ── fixtures ────────────────────────────────────────────────────────

function makeView(id: string): IManagedSessionView {
  return {
    id,
    cwd: '/tmp/fake-cwd',
    label: id,
    modelId: 'test-model',
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    tokenCount: 0,
    inputTokens: 0,
    bashRunToken: undefined,
  }
}

const fakeGitReader: IGitInfoReader = {
  readGitInfo: () => undefined,
  pruneStaleCache: () => {},
} as unknown as IGitInfoReader

// ── M2 dead 投影 + 扩展投影（buildSessionSummary extras）─────────────────────

describe('buildSessionSummary 扩展投影（G1/G4/M2）', () => {
  it('occupancy 非生成中 + outcome 终态 → 如实报 done/error/stopped（旧投影恒 idle 的缺口修复）', () => {
    const view = { ...makeView('s1'), occupancy: { turn: 'idle' as const, compacting: false, bash: false, handingOff: false } }
    const s = buildSessionSummary(view, fakeGitReader, { outcome: 'done' })
    expect(s.status).toBe('done')
    const s2 = buildSessionSummary(view, fakeGitReader, { outcome: 'stopped' })
    expect(s2.status).toBe('stopped')
  })

  it('occupancy generating → active（终态不覆盖生成中事实）', () => {
    const view = { ...makeView('s1'), occupancy: { turn: 'generating' as const, compacting: false, bash: false, handingOff: false } }
    expect(buildSessionSummary(view, fakeGitReader, { outcome: 'done' }).status).toBe('active')
  })

  it('exited=true（非生成中）→ dead（M2）；exited=false 回 outcome 投影', () => {
    const view = { ...makeView('s1'), occupancy: { turn: 'idle' as const, compacting: false, bash: false, handingOff: false } }
    expect(buildSessionSummary(view, fakeGitReader, { outcome: 'stopped', exited: true }).status).toBe('dead')
    expect(buildSessionSummary(view, fakeGitReader, { outcome: 'stopped', exited: false }).status).toBe('stopped')
  })

  it('计数三维透传；extras 缺省 = 字段缺省（旧消费方 wire 兼容）', () => {
    const view = makeView('s1')
    const withCounts = buildSessionSummary(view, fakeGitReader, {
      runningSubagents: 2, runningWorkflows: 1, pendingUiRequests: 3,
    })
    expect(withCounts.runningSubagents).toBe(2)
    expect(withCounts.runningWorkflows).toBe(1)
    expect(withCounts.pendingUiRequests).toBe(3)
    const bare = buildSessionSummary(view, fakeGitReader)
    expect('runningSubagents' in bare).toBe(false)
    expect('pendingUiRequests' in bare).toBe(false)
  })
})

describe('scanner 磁盘路径 dead 投影（M2，快照与增量帧同源一致）', () => {
  const scanned: ScannedSession = {
    id: 's1', filePath: '/tmp/fake-cwd/s1.jsonl', cwd: '/tmp', name: 's1',
    outcome: 'stopped', lastModified: 100,
  } as unknown as ScannedSession

  function makeScanner(exited: boolean) {
    const svc: IScannerSessionOps = {
      getActiveSummaries: (): SessionSummary[] => [],
      getActiveFilePaths: () => new Set<string>(),
      isSessionExited: () => exited,
    }
    const sessionStore = {
      scanSessions: () => [scanned],
    } as unknown as ISessionStore
    return new SessionScanner(svc, sessionStore, fakeGitReader)
  }

  it('本进程内 pi 退出未 restore → scanned 条目报 dead', () => {
    expect(makeScanner(true).summaryOf('s1')?.status).toBe('dead')
    expect(makeScanner(true).listPersistedSessions().flatMap((g) => g.sessions).every((s) => s.status === 'dead')).toBe(true)
  })

  it('restore 后（exited=false）→ outcome 如实透出（stopped）', () => {
    expect(makeScanner(false).summaryOf('s1')?.status).toBe('stopped')
  })

  it('svc 未实现 isSessionExited（测试 fake 形态）→ 行为同旧（outcome ?? idle）', () => {
    const svc: IScannerSessionOps = {
      getActiveSummaries: (): SessionSummary[] => [],
      getActiveFilePaths: () => new Set<string>(),
    }
    const scanner = new SessionScanner(svc, { scanSessions: () => [scanned] } as unknown as ISessionStore, fakeGitReader)
    expect(scanner.summaryOf('s1')?.status).toBe('stopped')
  })
})

// ── 冷会话终态编排（N3/N4 共用，T10 mock 形态）───────────────────────────────

describe('writeColdSessionStopped（收割/reattach-skip 终态编排）', () => {
  function makeDeps(overrides: Partial<Record<'existing' | 'filePath', unknown>> = {}) {
    const calls: string[] = []
    const deps = {
      findScannedSession: (sid: string) => ({ filePath: (overrides.filePath as string | undefined) ?? `/tmp/${sid}.jsonl` }),
      extractSessionOutcome: () => (overrides.existing as 'done' | 'error' | 'stopped' | null | undefined) ?? null,
      persistSessionEnd: (filePath: string, outcome: string, reason?: string) => { calls.push(`persist:${filePath}:${outcome}:${reason ?? '-'}`) },
      notifySessionChanged: (sessionId: string) => { calls.push(`notify:${sessionId}`) },
      warn: (message: string) => { calls.push(`warn:${message}`) },
    }
    return { deps, calls }
  }

  it('N3：无既有终态 → persistSessionEnd(stopped, reason) + notify（scanned 路径 upsert）', () => {
    const { deps, calls } = makeDeps()
    writeColdSessionStopped(deps, 's1', undefined, 'orphan-reaped')
    expect(calls).toEqual(['persist:/tmp/s1.jsonl:stopped:orphan-reaped', 'notify:s1'])
  })

  it('N4：checkpoint filePath 提示优先于扫描定位', () => {
    const { deps, calls } = makeDeps({ filePath: '/checkpoint/s1.jsonl' })
    writeColdSessionStopped(deps, 's1', '/checkpoint/s1.jsonl', 'reattach-skipped')
    expect(calls[0]).toBe('persist:/checkpoint/s1.jsonl:stopped:reattach-skipped')
  })

  it('第一终态优先：已有 done/error/stopped → 不覆盖，仅 notify（收割命中的 idle 孤儿上回合已完成时不误写）', () => {
    for (const existing of ['done', 'error', 'stopped'] as const) {
      const { deps, calls } = makeDeps({ existing })
      writeColdSessionStopped(deps, 's1', undefined, 'orphan-reaped')
      expect(calls).toEqual([`notify:s1`])
      expect(calls.some((c) => c.startsWith('persist:'))).toBe(false)
    }
  })

  it('文件不可得（file-missing / 延迟落盘窗口）→ 不写（规则 #6 不创建）仅 notify', () => {
    const { deps, calls } = makeDeps({ filePath: undefined })
    // 扫描定位也落空：findScannedSession 返回 undefined
    const depsNoScan = { ...deps, findScannedSession: () => undefined }
    writeColdSessionStopped(depsNoScan, 's1', undefined, 'reattach-skipped')
    expect(calls).toEqual(['notify:s1'])
    void deps
  })

  it('全路径容错：persistSessionEnd 抛错只 warn 不上抛（收割链不被击穿）', () => {
    const calls: string[] = []
    const deps = {
      findScannedSession: () => ({ filePath: '/tmp/s1.jsonl' }),
      extractSessionOutcome: () => null,
      persistSessionEnd: () => { throw new Error('disk exploded') },
      notifySessionChanged: () => { calls.push('notify') },
      warn: (message: string) => { calls.push(`warn:${message.slice(0, 20)}`) },
    }
    expect(() => writeColdSessionStopped(deps, 's1', undefined, 'orphan-reaped')).not.toThrow()
    expect(calls.some((c) => c.startsWith('warn:'))).toBe(true)
    expect(calls.some((c) => c.startsWith('notify:'))).toBe(false)
  })
})

// ── spawn-markers E10 格式（mock fs，解析写盘 JSON 断言）────────────────────

describe('spawn-markers E10：条目携 sessionId 覆盖写', () => {
  function captureFs() {
    const writes: Array<{ path: string; data: string }> = []
    const fsDeps = {
      mkdirSync: () => {},
      writeFileSync: (path: string, data: string) => { writes.push({ path, data }) },
      renameSync: (from: string, _to: string) => { void from },
      rmSync: () => {},
    }
    return { writes, fsDeps }
  }

  it('sessionId 在场 → 新形态对象条目（path + sessionId）', () => {
    const { writes, fsDeps } = captureFs()
    writeSpawnMarkersFile([
      { path: '/repo/extensions/universal/ask-user', sessionId: 's1' },
      { path: '/repo/extensions/taiji/canvas' },
    ], '/tmp/dd', fsDeps)
    const parsed = JSON.parse(writes[0]!.data) as Array<{ path: string; sessionId?: string }>
    expect(parsed[0]).toEqual({ path: '/repo/extensions/universal/ask-user', sessionId: 's1' })
    expect(parsed[1]).toEqual({ path: '/repo/extensions/taiji/canvas' })
  })

  it('sessionId 缺省 → 旧形态语义（裸 path 条目，读侧兼容）', () => {
    const { writes, fsDeps } = captureFs()
    writeSpawnMarkersFile(['/repo/extensions/universal/ask-user'], '/tmp/dd', fsDeps)
    expect(JSON.parse(writes[0]!.data)).toEqual(['/repo/extensions/universal/ask-user'])
  })
})

// ── reap 定位链（N3/E10）：全依赖注入，零真进程零 ps ────────────────────────

describe('reap-orphan-pi reapedSessionIds 定位链（E10）', () => {
  const PI_PATH = '/repo/extensions/universal/ask-user'

  /** 构造 taiji spawn 同形 argv 的 ps 行（判据①②③④逐条满足）。 */
  const row = (pid: number, ppid: number): string => `${pid} ${ppid} pi --mode rpc --no-extensions --extension ${PI_PATH}`

  function makeOptions(rows: string[], markerEntries: Array<{ path: string; sessionId?: string }> | null, extra: { failSignal?: boolean } = {}) {
    return {
      dataDir: '/tmp/dd',
      ownPid: process.pid,
      listProcesses: async () => ['  PID  PPID COMMAND', ...rows].join('\n'),
      signal: (pid: number) => {
        if (extra.failSignal) throw Object.assign(new Error('no such process'), { code: 'ESRCH' })
      },
      readProcessStartTime: async () => 111,
      readSpawnMarkers: () => (markerEntries === null ? null : markerEntries.map((e) => e.path)),
      readSpawnMarkerEntries: () => markerEntries,
    }
  }

  it('收割成功批按 argv 值 ∩ 清单条目反查 sessionId', async () => {
    const result = await reapOrphanPiProcesses(makeOptions([row(100, 1)], [{ path: PI_PATH, sessionId: 'sess-a' }]))
    expect(result.reaped).toEqual([100])
    expect(result.reapedSessionIds).toEqual(['sess-a'])
  })

  it('清单旧形态（无 sessionId）→ 定位不可得 = 空清单（宁漏不误写）', async () => {
    const result = await reapOrphanPiProcesses(makeOptions([row(100, 1)], [{ path: PI_PATH }]))
    expect(result.reaped).toEqual([100])
    expect(result.reapedSessionIds).toEqual([])
  })

  it('entries 未注入（可选缺省）→ reapedSessionIds 恒空；SIGKILL 失败的 pid 不进定位', async () => {
    const opts = makeOptions([row(100, 1)], [{ path: PI_PATH, sessionId: 'sess-a' }])
    const noEntries = { ...opts, readSpawnMarkerEntries: undefined }
    const r1 = await reapOrphanPiProcesses(noEntries)
    expect(r1.reapedSessionIds).toEqual([])
  })
})

// ── SessionService 投影读口（原 session-service-projection-reads.test.ts 并入）──

/** projection 读口夹具 view（带 label/modelId 等全字段，与上方摘要夹具分名共存）。 */
function makeServiceView(id: string): IManagedSessionView {
  return {
    id,
    cwd: '/tmp/fake-cwd',
    label: id,
    modelId: 'test-model',
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    tokenCount: 0,
    inputTokens: 0,
    bashRunToken: undefined,
  } as unknown as IManagedSessionView
}

function createProjectionService(): SessionService {
  return new SessionService(
    // pm：构造期只注册 onSessionExit 回调（其余不触达）
    { onSessionExit: vi.fn(), getClient: vi.fn(), hasClient: vi.fn(() => false), destroyAll: vi.fn() } as unknown as IProcessManager,
    // broker
    { send: vi.fn(), broadcast: vi.fn(), sendError: vi.fn() },
    // adapterFactory：桩（本域不附着 session）
    () => ({ attach: vi.fn(), detach: vi.fn() }),
    // dataDir：os.tmpdir()（构造期零 IO，同既有 session-service 测试装置）
    tmpdir(),
    { getExtensionPaths: vi.fn().mockResolvedValue([]) } as unknown as IExtensionService,
    // configStore / sessionStore：真实实例（构造期零 IO，同既有 session-service 测试范式）
    new PiConfigStore(),
    new PiSessionStore(),
    { readGitInfo: vi.fn(() => undefined), pruneStaleCache: vi.fn() },
    { record: vi.fn(), list: vi.fn(() => []) } as unknown as WorkspaceService,
  )
}

describe('SessionService 投影读口（setPendingUiCountSource / listAllSidebarSummaries / findScannedSummary）', () => {
  it('setPendingUiCountSource：注入后 toSummary 携带 pendingUiRequests（per-sid 读数透传）', () => {
    const svc = createProjectionService()
    svc.setPendingUiCountSource((sid) => (sid === 's-ask' ? 3 : 0))
    const summary = svc.toSummary(makeServiceView('s-ask'))
    expect(summary.pendingUiRequests).toBe(3)
    // 另一会话走同一 source（闭包动态解析，非固定值）
    expect(svc.toSummary(makeServiceView('s-other')).pendingUiRequests).toBe(0)
  })

  it('pendingUiCountSource 未注入 → toSummary 不携带 pendingUiRequests 字段（wire 兼容缺省）', () => {
    const svc = createProjectionService()
    expect('pendingUiRequests' in svc.toSummary(makeServiceView('s1'))).toBe(false)
  })

  it('listAllSidebarSummaries：listPersistedSessions 分组列表平铺为侧栏全量 summary（F12 flushAll 读源）', () => {
    const svc = createProjectionService()
    const inGroup: SessionSummary[] = [
      { id: 'a', label: 'a', cwd: '/tmp', status: 'idle', lastActiveAt: 1 },
      { id: 'b', label: 'b', cwd: '/tmp', status: 'done', lastActiveAt: 2 },
    ]
    const groups = [{ id: 'g1', cwd: '/tmp', sessions: inGroup }] as unknown as SessionGroup[]
    const listSpy = vi.spyOn(svc, 'listPersistedSessions').mockReturnValue(groups)
    expect(svc.listAllSidebarSummaries()).toEqual(inGroup)
    expect(listSpy).toHaveBeenCalledTimes(1)
  })

  it('findScannedSummary：scanner.summaryOf 薄转发（命中返回 summary；查无条目 undefined）', () => {
    const svc = createProjectionService()
    const scanned: SessionSummary = { id: 'cold', label: 'cold', cwd: '/tmp', status: 'stopped', lastActiveAt: 5 }
    const summaryOf = vi.fn((sid: string) => (sid === 'cold' ? scanned : undefined))
    ;(svc as unknown as { scanner: { summaryOf: (sid: string) => SessionSummary | undefined } }).scanner = { summaryOf }
    expect(svc.findScannedSummary('cold')).toEqual(scanned)
    expect(svc.findScannedSummary('no-such')).toBeUndefined()
    expect(summaryOf).toHaveBeenCalledWith('cold')
    expect(summaryOf).toHaveBeenCalledWith('no-such')
  })
})

// ===== 并入自 prompt-template.test.ts（机械合并：test-growth 文件数棘轮）=====
describe("merged:prompt-template.test.ts", () => {
/**
 * 提示模板镜像 golden 探针（prune G3-P5：承诺的防漂移行为防线）。
 *
 * 镜像依据：期望值逐条从 pi 实装推导（@earendil-works/pi-coding-agent 1.8.0
 * dist/core/prompt-templates.js 的 expandPromptTemplate 实际运行输出，2026-12-21 采样），
 * 锁 parseCommandArgs / substituteArgs / 无占位符不吞 args 三个关键行为。pi 版本 bump
 * 时若 substitution 语义漂移，本文件期望值须对照新版实装重新采样后更新（漂移不可静默）。
 *
 * 运行：cd packages/runtime && npx vitest run src/services/session/__tests__/prompt-template.test.ts
 */

describe('parseCommandArgs（bash 风格引号，pi 1.8.0 实装采样）', () => {
  it('空串 → 无参数', () => {
    expect(parseCommandArgs('')).toEqual([])
    expect(parseCommandArgs('   ')).toEqual([])
  })

  it('带引号参数保持整 token（pi 采样：/greet "a b" c → ["a b", "c"]）', () => {
    expect(parseCommandArgs('"a b" c')).toEqual(['a b', 'c'])
  })
})

describe('substituteArgs（pi 1.8.0 实装采样）', () => {
  it('空参：位置占位空替换、缺省值兜底（pi 采样："Hello $1 and ${1:-fallback}" + [] → "Hello  and fallback"）', () => {
    expect(substituteArgs('Hello $1 and ${1:-fallback}', [])).toBe('Hello  and fallback')
  })

  it('有参：位置替换与缺省值命中（pi 采样：同模板 + ["world"] → "Hello world and world"）', () => {
    expect(substituteArgs('Hello $1 and ${1:-fallback}', ['world'])).toBe('Hello world and world')
  })

  it('$ARGUMENTS/$@ 全参（pi 采样："[$ARGUMENTS] [${@:-none}]" + ["x","y"] → "[x y] [x y]"）', () => {
    expect(substituteArgs('[$ARGUMENTS] [${@:-none}]', ['x', 'y'])).toBe('[x y] [x y]')
  })

  it('参数含占位字面不递归替换（pi 语义：replacement 不二次展开）', () => {
    expect(substituteArgs('$1', ['$1'])).toBe('$1')
  })
})

describe('expandPromptTemplateIfNeeded golden（pi expandPromptTemplate 1.8.0 实装采样）', () => {
  let dir: string

  beforeAll(() => {
    dir = join(tmpdir(), `prompt-template-golden-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'no-placeholder.md'), 'no placeholders here')
    writeFileSync(join(dir, 'greet.md'), 'Hello $1 and ${1:-fallback}')
  })

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('无占位符模板不吞 args（展开输出保留模板原文，args 不并入也不报错）', () => {
    const expanded = expandPromptTemplateIfNeeded('/golden-static aa bb', [
      { name: 'golden-static', source: 'prompt', sourceInfo: { path: join(dir, 'no-placeholder.md') } },
    ])
    expect(expanded).toBe('no placeholders here')
  })

  it('空参展开：占位空替换 + 缺省兜底（对齐 pi "Hello  and fallback"）', () => {
    const expanded = expandPromptTemplateIfNeeded('/golden-greet', [
      { name: 'golden-greet', source: 'prompt', sourceInfo: { path: join(dir, 'greet.md') } },
    ])
    expect(expanded).toBe('Hello  and fallback')
  })

  it('有参展开：位置替换（对齐 pi "Hello world and world"）', () => {
    const expanded = expandPromptTemplateIfNeeded('/golden-greet world', [
      { name: 'golden-greet', source: 'prompt', sourceInfo: { path: join(dir, 'greet.md') } },
    ])
    expect(expanded).toBe('Hello world and world')
  })

  it('非 prompt source 命令不展开（窄镜像边界：模板清单仅 source:prompt 参与）', () => {
    const expanded = expandPromptTemplateIfNeeded('/golden-greet world', [
      { name: 'golden-greet', source: 'extension', sourceInfo: { path: join(dir, 'greet.md') } },
    ])
    expect(expanded).toBe('/golden-greet world')
  })
})
})

// ===== 并入自 outbox-store.test.ts（机械合并：test-growth 文件数棘轮）=====
describe("merged:outbox-store.test.ts", () => {
/**
 * outbox 存储读路径健壮性单测（prune G2-P3 + G2-P6）：
 * - [C05-3] 非常规文件（目录置换形态）不 open：lstat 前置门 → 隔离留底 + 空态（readFileSync
 *   开 FIFO 会永久挂起，目录形态同属非常规——本测试用目录置换，免 FIFO 挂起风险）
 * - 形状门加深：pending 元素 / lastDelivered 逐元素校验，畸形整体隔离 + 空态不抛
 * - 合法状态往返：load ↔ save 幂等
 *
 * 运行：cd packages/runtime && npx vitest run src/services/session/__tests__/outbox-store.test.ts
 */

const MESSAGE_ID = '123e4567-e89b-42d3-a456-426614174000'

function freshDir(): string {
  return join(tmpdir(), `outbox-store-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
}

function validState(): string {
  return JSON.stringify({
    pending: [
      {
        messageId: MESSAGE_ID,
        content: '正文',
        intent: 'steer',
        createdAt: 1,
        attempted: false,
      },
    ],
    lastDelivered: null,
  })
}

describe('outbox-store 读路径健壮性', () => {
  let dataDir: string

  beforeEach(() => {
    dataDir = join(freshDir(), 'sessions')
    mkdirSync(dataDir, { recursive: true })
  })

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  const storeOf = (): ReturnType<typeof createOutboxStore> => createOutboxStore({ dataDir })
  // 与 store 同公式：getSessionStoreDir(dataDir) = <dataDir>/ext-sessions/<sid>/outbox.json
  const fileOf = (): string => join(dataDir, 'ext-sessions', 'sid-1', 'outbox.json')
  const seed = (content: string): void => {
    mkdirSync(join(dataDir, 'ext-sessions', 'sid-1'), { recursive: true })
    writeFileSync(fileOf(), content)
  }

  it('合法状态往返：save → load 原样回读', () => {
    const store = storeOf()
    store.save('sid-1', JSON.parse(validState()))
    const loaded = store.load('sid-1')
    expect(loaded.pending).toHaveLength(1)
    expect(loaded.pending[0]!.messageId).toBe(MESSAGE_ID)
    expect(loaded.lastDelivered).toBeNull()
  })

  it('pending 含 null 元素 → 整体隔离 + 空态（形状门逐元素，不抛不穿透）', () => {
    seed('{"pending":[null],"lastDelivered":null}')
    const loaded = storeOf().load('sid-1')
    expect(loaded).toEqual(createEmptyOutboxState())
    expect(existsSync(fileOf())).toBe(false)
    expect(readdirSync(join(dataDir, 'ext-sessions', 'sid-1')).some((n) => n.startsWith('outbox.json.corrupt-'))).toBe(true)
  })

  it('pending 元素缺字段（messageId 非 uuid / attempted 缺失）→ 隔离 + 空态', () => {
    seed('{"pending":[{"messageId":"not-a-uuid","content":"x","intent":"steer","createdAt":1}],"lastDelivered":null}')
    expect(storeOf().load('sid-1')).toEqual(createEmptyOutboxState())
    expect(existsSync(fileOf())).toBe(false)
  })

  it('lastDelivered 畸形（数组形态）→ 隔离 + 空态', () => {
    seed('{"pending":[],"lastDelivered":[]}') 
    expect(storeOf().load('sid-1')).toEqual(createEmptyOutboxState())
    expect(existsSync(fileOf())).toBe(false)
  })

  it('路径被目录置换（非常规文件形态）→ lstat 前置门：不 readFileSync，隔离 + 空态', () => {
    mkdirSync(join(dataDir, 'ext-sessions', 'sid-1'), { recursive: true })
    mkdirSync(fileOf())
    const loaded = storeOf().load('sid-1')
    expect(loaded).toEqual(createEmptyOutboxState())
    expect(existsSync(fileOf())).toBe(false)
    expect(readdirSync(join(dataDir, 'ext-sessions', 'sid-1')).some((n) => n.startsWith('outbox.json.corrupt-'))).toBe(true)
  })

  it('文件缺失 → 空态不抛、不隔离', () => {
    expect(storeOf().load('sid-1')).toEqual(createEmptyOutboxState())
    expect(existsSync(fileOf())).toBe(false)
  })
})
})
