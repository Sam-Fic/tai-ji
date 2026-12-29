/**
 * SessionScanner — 从 session-service 巨石拆出的会话列举/分组职责。
 *
 * 负责:listPersistedSessions(对外)+ listGrouped / listAll / pruneGitCache / scannedToSummary。
 *
 * 合并活跃会话(经 Facade 提供的 summaries + filePaths 去重)与
 * 持久化会话(scanPiSessions 读磁盘),按 cwd 分组、按 lastActiveAt 排序。
 *
 * 依赖经构造注入:svc(scanner 窄接口 IScannerSessionOps,按消费者收窄——
 * 调用点实测 2 方法,见 session-internal.ts)。
 */
import { basename } from 'node:path'
import { deriveSessionListStatus, type SessionSummary, type SessionGroup } from '@taiji/shared'
import { sessionBelongsToSidebar } from '@zhushanwen/session-core'
import type { IScannerSessionOps } from './session-internal.js'
import type { ISessionStore } from '../ports/session.js'
import type { IGitInfoReader } from '../ports/git-info.js'
import type { ScannedSession } from './types.js'
import { detectBareWorkspaceCached } from '../worktree/workspace-detector.js'

export class SessionScanner {
  constructor(
    private readonly svc: IScannerSessionOps,
    private readonly sessionStore: ISessionStore,
    private readonly gitInfoReader: IGitInfoReader,
  ) {}

  listPersistedSessions(): SessionGroup[] {
    return this.listGrouped()
  }

  /**
   * 单会话磁盘路径 summary 构造（E 程序：SessionSummaryPublisher scanned 路径读口——
   * 收割/冷会话 upsert 用）。注册表在册的会话不走本读口（publisher 优先注册表路径）。
   * 查无条目（延迟落盘窗口 / 磁盘竞态）返回 undefined，publisher 静默跳过。
   */
  summaryOf(sessionId: string): SessionSummary | undefined {
    const scanned = this.sessionStore.scanSessions().find(s => s.id === sessionId)
    return scanned !== undefined ? this.scannedToSummary(scanned) : undefined
  }

  private listGrouped(): SessionGroup[] {
    const summaries = this.listAll()
    const byCwd: Record<string, SessionSummary[]> = {}
    for (const s of summaries) {
      if (!byCwd[s.cwd]) byCwd[s.cwd] = []
      byCwd[s.cwd].push(s)
    }
    // eslint-disable-next-line taste/no-unsafe-object-entries -- cwd 来自已验证的 SessionSummary,非外部注入
    return Object.entries(byCwd).map(([cwd, sessions]) => ({ cwd, sessions }))
  }

  private listAll(): SessionSummary[] {
    const active = this.svc.getActiveSummaries()
    const activeFilePaths = this.svc.getActiveFilePaths()

    const persisted = this.sessionStore.scanSessions()
      .filter(s => !activeFilePaths.has(s.filePath))
      // R2：侧栏归属按 origin 单源谓词过滤（managed 且 origin 非 btw）。
      .filter(s => sessionBelongsToSidebar({ kind: 'managed', origin: s.origin }))
      .map(s => this.scannedToSummary(s))

    const result = [...active, ...persisted]
      // sidebar 归属过滤（C-data-28 usage=nav-filter）：active 路径的 surface 已由
      // buildSessionSummary 从 origin 单源派生（btw 线 origin.kind==='btw'），正向谓词
      // 保证未知枚举值不泄漏进侧栏；persisted 路径在上方按 origin 谓词过滤。
      .filter(s => s.surface === 'sidebar')
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
    this.pruneGitCache(result)
    return result
  }

  /** Prune stale repo-observer cache entries for cwds no longer represented in any session. */
  private pruneGitCache(allSummaries: SessionSummary[]): void {
    const cwds = new Set(allSummaries.map(s => s.cwd))
    // 收缩动作打观测器单点：gitInfoCache/bareCache 已合并为观测器单一缓存，
    // pruneStaleCache（门面）一次调用即覆盖 branch/worktree/bare 全部条目
    this.gitInfoReader.pruneStaleCache(cwds)
  }

  private scannedToSummary(s: ScannedSession): SessionSummary {
    const git = this.gitInfoReader.readGitInfo(s.cwd)
    // W3 三读合一：outcome 随 scanPiSessions 一起提取进 ScannedSessionMeta，
    // 此处直接取 s.outcome，不再独立调 extractSessionOutcome（消除第 3 次全量读）。
    // 无 session_end entry（历史 session / 未结束）→ idle 兜底
    const outcome = s.outcome
    return {
      id: s.id,
      // RT-3#1 消费侧兜底：cwd 类型声明 string 但外部文件产物不保证——扫描出口已
      // fail-fast 拦缺 id/cwd 条目，此处 ?? '' 是纵深第二层（basename(undefined)
      // TypeError 会毒死整个列表组装，label 退化为空串优于整列消失）。
      label: s.name ?? basename(s.cwd ?? ''),
      cwd: s.cwd,
      gitBranch: git?.branch,
      gitIsWorktree: git?.isWorktree,
      // R1：复用 WorkspaceDetector 检测 .bare workspace（带缓存）
      isBareWorkspace: detectBareWorkspaceCached(s.cwd),
      // E 程序 G1/M2：status 合成单源 shared deriveSessionListStatus（与注册表路径
      // buildSessionSummary 同式，消除同式双写）——outcome 如实透出（终态侧车读在
      // scanPiSessions 已提取）；本进程内 pi 退出未 restore 的会话报 dead（M2，
      // svc.isSessionExited 簿记，缺席 = 恒 false 行为同旧）。
      status: deriveSessionListStatus(undefined, outcome ?? undefined, this.svc.isSessionExited?.(s.id)),
      lastActiveAt: s.lastModified,
      // R2：surface / spawnSource 由 origin 单源派生（meta.origin 落盘后旧字段不判型）。
      surface: sessionBelongsToSidebar({ kind: 'managed', origin: s.origin }) ? 'sidebar' : 'btw',
      source: 'scan',
      sessionFile: s.filePath,
      parentSession: s.parentSession,
      forkEntryId: s.forkEntryId,
      handedOffTo: s.handedOffTo,
      // 透传 launch preset 绑定（wave2 scanSessionMeta 四读合一已提取进 meta）。
      // 严禁在此独立读文件——会破坏缓存契约 W3（每 session 多一次 readFileSync）。
      launchPresetId: s.launchPresetId,
      // D14 语义修正：归属 project（scanSessionMeta 第五读，同缓存契约）。
      projectId: s.projectId,
      // R2：spawnSource 由 origin 单源派生（仅 agent origin 报 'agent'；旧 .agent.json
      // 事实在 meta.origin 落盘后不再参与判型）。
      spawnSource: s.origin.kind === 'agent' ? 'agent' : undefined,
      parentAgentSessionId: s.parentAgentSessionId,
    }
  }
}
