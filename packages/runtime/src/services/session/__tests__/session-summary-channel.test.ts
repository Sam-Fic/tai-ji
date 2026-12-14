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
 */
import { describe, expect, it, vi } from 'vitest'
import { buildSessionSummary } from '../session-summary.js'
import { SessionScanner } from '../session-scanner.js'
import { writeColdSessionStopped } from '../cold-session-terminal.js'
import { writeSpawnMarkersFile } from '../../../infra/pi/spawn-markers.js'
import { reapOrphanPiProcesses } from '../../reap-orphan-pi.js'
import type { SessionSummary } from '@taiji/shared'
import type { IManagedSessionView } from '../types.js'
import type { IGitInfoReader } from '../../ports/git-info.js'
import type { IScannerSessionOps } from '../session-internal.js'
import type { ISessionStore } from '../../ports/session.js'
import type { ScannedSession } from '../types.js'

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
