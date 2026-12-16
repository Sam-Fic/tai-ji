/**
 * GitStateService —— IGitStateService 的实现（03-git-state-service D4-2/D4-3，perf W16）。
 *
 * 三个机制（对应设计目标「重复执行消除」+「写操作后即时」）：
 * 1. in-flight 单飞去重（D4-2）：同 key 并发请求共享同一执行 Promise（snapshotStatus/numstat
 *    按 cwd 键，getStatus 按 sessionId+cwd 组合键），执行完成即离开去重表。
 * 2. 分层 TTL 缓存（D4-3）：
 *    - snapshotStatus / numstat **不缓存结果**（turn 内 diff 需当前真实状态，缓存会漏报变更），
 *      只做单飞去重；
 *    - getStatus 短 TTL 缓存，键 = sessionId+cwd 组合（GitStatusResult 内嵌 sessionId 且前端按其
 *      路由，按 cwd 单键会让共享同 cwd 的两个 session 串扰——D4-3 修正定案）；
 *    - 「非仓库」判定 cwd 级负缓存（60s）：仅 stderr 明确报 not a git repository 时写入；
 *      超时/不可用等瞬态失败**不写**（git 稍后可能恢复，缓存不会因失败写入错误值）。
 * 3. invalidate(sessionId)（D4-3）：写操作后调用，清该 session 的缓存与在途条目。在途条目被标记
 *    dead——完成后不回写缓存，防止「失效后旧值复活」竞态。
 *    invalidateByCwd(cwd)（realtime-file-refresh F7 / E10）：cwd 范围失效（CwdWatcher fs 事件 /
 *    checkout）——除清同 cwd 全部 session 缓存与在途条目外，同批清「非仓库」负缓存（cwd 内容变化
 *    可能改变「是否仓库」判定：.git 创建 / 改名 / 删除），使下一次 getStatus 重新探测。
 *    曾经探测为仓库的 cwd（knownRepoCwds）丢失 .git 后不静默落 fallback（isRepo=false），而是经
 *    gitUnavailableReason 显式报不可用（面板可读错误态）；恢复由下一次失效边沿重探（不写负缓存）。
 *
 * 4. repo 观测器（缓存治理批 4 U10）：branch / worktree / bare 判定的单一观测源——内嵌
 *    GitRepoObserver（单 per-cwd 缓存，解析经 IGitRepoResolver），并实现 IGitRepoObserver 作为
 *    观测器的 service 面：GitInfoReader / detectBareWorkspaceCached 两门面经组合根共享同一观测器
 *    实例；invalidateByCwd 的写失效同步打观测器单点。U11 起失效语义 = TTL（5min）+
 *    oldest-insert 容量驱逐 + watch 驱动失效——fs.watch HEAD 事件链与 60s 周期兜底经
 *    GitChangeTrigger 统一入口刷新本服务（同打 statusCache 相关键与观测器条目）。
 *
 * W17 起 getStatus 生产接线：组合根实例化并注入 GitService（getStatus 收编）与
 * GitMessageHandler（写操作失效）；W18 再收编 file-change-reconciler 的采集。
 *
 * 🔒 三层架构：本文件属 services（编排 + 缓存策略），IO 经 IGitExecutor port；
 * 解析复用 infra 纯函数（git-status-parser / file-change-reconciler 的 parseGitStatusPorcelain、
 * xyToStatus——无 IO 纯计算，与 git-service.ts import infra/git/git-status-parser 同款豁免）；
 * 观测器解析 IO 经 IGitRepoResolver（infra/system/git-repo-resolver）注入。
 */
import type { FileChangeStatus, GitFileStatus, GitStatusResult } from '@taiji/shared'
import { parseGitStatus, deriveCounts, parseNumstatEntries } from '../../infra/git/git-status-parser.js'
import { parseGitStatusPorcelain, xyToStatus } from '../../infra/pi/file-change-reconciler.js'
import { GitExecutorError } from '../ports/git-executor.js'
import type { GitCommand, GitExecutorResult, IGitExecutor } from '../ports/git-executor.js'
import type { IGitRepoObserver, RepoObservation } from '../ports/git-info.js'
import type { IGitStateService, NumstatEntry, StatusSnapshot } from '../ports/git-state.js'
import type { GitRepoObserver } from './repo-observer.js'

// D3-1 超时定案：snapshotStatus/numstat 沿用 reconciler 现状 5000ms；getStatus 沿用
// git-executor 默认 8000ms（显式传参防 executor 默认值变化时语义漂移）。
/** getStatus 结果 TTL（D4-3「短 TTL 如 2s」）。 */
const STATUS_TTL_MS = 2000
/**
 * statusCache 容量帽（对齐 git-info-reader / workspace-detector 的 500 惯例）：缓存键含 sessionId，
 * 已删 session 的键不会被再次查询、也就不会被下方「TTL miss 即删」清到，无帽会无界增长。
 */
const STATUS_CACHE_MAX_SIZE = 500
/** 非仓库负缓存 TTL（D4-3「较长如 60s」）——非仓库场景每次 turn 都 spawn git 探测是最大浪费。 */
const NOT_REPO_TTL_MS = 60_000
/** getStatus 缓存键分隔符（sessionId 与 cwd 都可能含 '/'，用 NUL 防拼接歧义）。 */
const KEY_SEP = '\0'
/** git fatal 类错误统一退出码（非仓库 / bad object / index.lock 冲突等 fatal 均为 128，与 locale 无关——实测依据见 classifyNotRepo 注释）。 */
const GIT_FATAL_EXIT_CODE = 128

/** getStatus 的在途条目：dead 标记用于 invalidate 竞态防护（完成后不回写缓存）。 */
interface InflightGetStatus {
  promise: Promise<GitStatusResult>
  dead: boolean
}

export interface GitStateServiceOptions {
  executor: IGitExecutor
  /**
   * repo 观测器（branch/worktree/bare 单源缓存），必传：单源语义要求调用方显式选择缓存实例。
   * 生产由组合根注入共享单例（getSharedRepoObserver()）——GitInfoReader / detectBareWorkspaceCached
   * 两门面读的是同一实例，注入别的实例会产生第二份镜像（违背单源）；测试注入独立实例隔离。
   */
  repoObserver: GitRepoObserver
  /** 测试可注入短 TTL（默认 2000ms）。 */
  statusTtlMs?: number
  /** 测试可注入小容量帽（默认 500，对齐 git-info-reader 惯例）。 */
  statusCacheMaxSize?: number
  /** 测试可注入短负缓存 TTL（默认 60s）。 */
  notRepoTtlMs?: number
}

/**
 * getStatus 内部执行结果：result=null 且无 unavailableReason = 真非仓库（fallbackResult）；
 * result=null + unavailableReason = git 探测失败（unavailableResult 携带真因）。
 * 两种降级都不进 TTL 缓存（「缓存不因失败写入错误值」既有纪律——瞬态不可用被缓存
 * 会把 isRepo:false 的错误值钉进窗口，git 恢复后最长 TTL 内仍误报）。
 */
type GetStatusOutcome = { result: GitStatusResult | null; unavailableReason?: string }

/**
 * 「曾经是仓库的 cwd 丢失 .git」的不可用原因（realtime-file-refresh G5 / F7）：与真非仓库
 * （fallbackResult，无 reason，git tab 走空态）区分——前端据此显示 git-unavailable 错误提示。
 */
const REPO_LOST_REASON = 'not_a_repo: 当前目录已不是 git 仓库（.git 缺失或已改名）'

export class GitStateService implements IGitStateService, IGitRepoObserver {
  private readonly executor: IGitExecutor
  /** 具体类型：写失效钩子（invalidateByCwd）需触达 port 面之外的 invalidateCwd。 */
  private readonly repoObserver: GitRepoObserver
  private readonly statusTtlMs: number
  private readonly statusCacheMaxSize: number
  private readonly notRepoTtlMs: number

  private readonly inflightSnapshot = new Map<string, Promise<StatusSnapshot>>()
  private readonly inflightNumstat = new Map<string, Promise<Map<string, NumstatEntry> | null>>()
  private readonly inflightGetStatus = new Map<string, InflightGetStatus>()
  /**
   * 只读契约：命中时返回**同一对象引用**（不拷贝）——本服务与全部消费方（git-service.getStatus
   * 原样透传、git-message-handler 原样 reply 序列化）均不得 mutate result/files；任何新消费方若需
   * 排序/改写，必须先浅拷贝外壳（files 数组新引用）再动，否则会污染缓存污染所有命中方。
   */
  private readonly statusCache = new Map<string, { result: GitStatusResult; ts: number }>()
  /** cwd → 判定为非仓库的时刻（ms）。
   * 2026-09-14 内存审计复核：量级维持可控，维持不治裁决（ADR-0069，原审计文档已删除 git 可追溯） */
  private readonly notRepoCache = new Map<string, number>()
  /**
   * 曾经探测为 git 仓库的 cwd 集合（容量帽同 statusCache，pruneCache 随活跃集合收缩）：
   * 用于区分「从未是仓库」（静默 isRepo=false 空态）与「曾显示变更集后丢 .git」（显式不可用提示）。
   */
  private readonly knownRepoCwds = new Set<string>()

  constructor(opts: GitStateServiceOptions) {
    this.executor = opts.executor
    this.repoObserver = opts.repoObserver
    this.statusTtlMs = opts.statusTtlMs ?? STATUS_TTL_MS
    this.statusCacheMaxSize = opts.statusCacheMaxSize ?? STATUS_CACHE_MAX_SIZE
    this.notRepoTtlMs = opts.notRepoTtlMs ?? NOT_REPO_TTL_MS
  }

  async snapshotStatus(cwd: string, opts?: { force?: boolean }): Promise<StatusSnapshot> {
    if (!opts?.force && this.isNotRepo(cwd)) return null
    const inflight = this.inflightSnapshot.get(cwd)
    if (inflight) return inflight
    const promise = this.runSnapshotStatus(cwd).finally(() => this.inflightSnapshot.delete(cwd))
    this.inflightSnapshot.set(cwd, promise)
    return promise
  }

  private async runSnapshotStatus(cwd: string): Promise<StatusSnapshot> {
    try {
      const res = await this.execGit(cwd, 'status', ['--porcelain'])
      if (res.exitCode !== 0) {
        this.classifyNotRepo(cwd, res)
        return null
      }
      // 探测成功 = cwd 实为仓库：清掉旧负缓存（此前误判/目录被 git init 后 force 重探的场景），
      // 否则 force 成功后 60s 内所有非 force 调用仍命中负缓存错误降级
      this.notRepoCache.delete(cwd)
      const snapshot = new Map<string, FileChangeStatus>()
      for (const { xy, path } of parseGitStatusPorcelain(res.stdout)) {
        snapshot.set(path, xyToStatus(xy))
      }
      return snapshot
    } catch {
      // git 不可用 / 超时 → null（与 reconciler 现状降级一致）；瞬态失败不写缓存
      return null
    }
  }

  async numstat(cwd: string): Promise<Map<string, NumstatEntry> | null> {
    if (this.isNotRepo(cwd)) return null
    const inflight = this.inflightNumstat.get(cwd)
    if (inflight) return inflight
    const promise = this.runNumstat(cwd).finally(() => this.inflightNumstat.delete(cwd))
    this.inflightNumstat.set(cwd, promise)
    return promise
  }

  private async runNumstat(cwd: string): Promise<Map<string, NumstatEntry> | null> {
    try {
      const res = await this.execGit(cwd, 'diff', ['--numstat', 'HEAD'])
      if (res.exitCode !== 0) {
        this.classifyNotRepo(cwd, res)
        return null
      }
      return new Map(parseNumstatEntries(res.stdout).map((e) => [e.path, e]))
    } catch {
      // numstat 失败 → null，调用方（W18 computeLineCounts）走 writeContents 回退（现状语义）
      return null
    }
  }

  async getStatus(sessionId: string, cwd: string): Promise<GitStatusResult> {
    // 非仓库负缓存命中 → 直接降级（零 spawn，V5：非仓库用户的每次 turn / 面板刷新不再探测）
    if (this.isNotRepo(cwd)) return fallbackResult(sessionId)
    const key = statusCacheKey(sessionId, cwd)
    const cached = this.statusCache.get(key)
    if (cached) {
      if (Date.now() - cached.ts < this.statusTtlMs) {
        this.rememberRepoCwd(cwd)
        return cached.result
      }
      // 过期即删（W16 审查 Fix-3）：TTL miss 清掉旧条目，后续重写走 set 追加到 Map 尾部——
      // Map 对已有 key 的 set 不换位，不删则重写条目滞留原位，破坏下方驱逐序的「迭代序 = 最后
      // 写入时间升序」不变量（first key 将不再是最旧条目）
      this.statusCache.delete(key)
    }
    const inflight = this.inflightGetStatus.get(key)
    if (inflight) return inflight.promise

    const entry: InflightGetStatus = { dead: false, promise: Promise.resolve(fallbackResult(sessionId)) }
    entry.promise = this.runGetStatus(sessionId, cwd).then((outcome) => {
      // 仓库事实：后续该 cwd 丢 .git 时按「仓库丢失」显式报不可用（不静默空态）
      if (outcome.result?.isRepo) this.rememberRepoCwd(cwd)
      // 降级路径（非仓库 / 不可用）不缓存；invalidate 判死的执行不回写（防旧值复活竞态）
      if (outcome.result !== null && !entry.dead) {
        this.evictStatusCacheIfFull()
        this.statusCache.set(key, { result: outcome.result, ts: Date.now() })
      }
      return outcome.result ?? (outcome.unavailableReason !== undefined
        ? unavailableResult(sessionId, outcome.unavailableReason)
        : fallbackResult(sessionId))
    })
    this.inflightGetStatus.set(key, entry)
    // 完成/失败都离开去重表（后续调用走缓存或重新执行）；仅删除自己，防止误删 invalidate 后新发起的条目
    const cleanup = () => {
      if (this.inflightGetStatus.get(key) === entry) this.inflightGetStatus.delete(key)
    }
    entry.promise.then(cleanup, cleanup)
    return entry.promise
  }

  /**
   * 聚合 status + numstat + branch（D4-1「一次调用内并发执行」：status 先行——非仓库判定
   * 依赖它；numstat 与 branch 并发）。聚合/解析逻辑与 git-service.getStatus 现状逐段等价
   * （W17 收编时行为不变的前提）；numstat 聚合 / branch 清单解析 / catch 降级出口分别见
   * aggregateNumstat / parseBranchList / statusDegradedOutcome。
   */
  private async runGetStatus(sessionId: string, cwd: string): Promise<GetStatusOutcome> {
    try {
      // status --porcelain=v1 -z -b --untracked-files=all（与 git-service 现状一致：
      // -uall 展开 untracked 目录到文件级，AGENTS.md #15，与 snapshotStatus 裸 --porcelain 有意区分）
      const statusRes = await this.execGit(
        cwd,
        'status',
        ['--porcelain=v1', '-z', '-b', '--untracked-files=all'],
      )
      if (statusRes.exitCode !== 0) {
        // 曾探测为仓库的 cwd：status 失败一律显式报不可用（不静默落 isRepo=false 空态）——
        // 判据用「已知仓库 + 非零退出」而非 stderr 文案正则（zh 环境 git 输出「致命错误：不是 git 仓库」，
        // 英文 not a git repository 正则不命中）。覆盖 cwd 变非仓库 / git 不可用 / fatal 错误；
        // 不写负缓存（恢复靠下一次失效边沿重探，无 60s 陈旧窗）。realtime-file-refresh G5 / F7
        if (this.knownRepoCwds.has(cwd)) {
          return {
            result: null,
            unavailableReason:
              statusRes.exitCode === GIT_FATAL_EXIT_CODE
                ? REPO_LOST_REASON
                : `git_failed: git status 退出码 ${statusRes.exitCode}`,
          }
        }
        this.classifyNotRepo(cwd, statusRes)
        return { result: null }
      }
      const { branch, files } = parseGitStatus(statusRes.stdout)
      const { stagedCount, unstagedCount, hasConflict } = deriveCounts(files)

      const [numstatSettled, branchSettled] = await Promise.allSettled([
        this.execGit(cwd, 'diff', ['--numstat', 'HEAD']),
        this.execGit(cwd, 'branch', ['--list', '--format=%(refname:short)']),
      ])
      // numstat/branch 是同一聚合查询的组成部分（非独立数据源）：任一 rejected（git 不可用/超时）
      // 即整体降级——与 git-service.getStatus 现状「串行 await 任一异常 → catch 降级」行为等价。
      // RT-8#5：降级携带 gitUnavailableReason（真因是 git 探测失败而非非仓库，前端据此
      // 显示「Git 不可用」而非「非 git 仓库」）；result=null = 降级不进 TTL 缓存（既有纪律）
      if (numstatSettled.status === 'rejected' || branchSettled.status === 'rejected') {
        return { result: null, unavailableReason: executorErrorReason(firstRejectionReason(numstatSettled, branchSettled)) }
      }
      const stats = aggregateNumstat(numstatSettled.value, files)
      const branches = parseBranchList(branchSettled.value)

      return {
        result: {
          sessionId,
          isRepo: true,
          branch,
          branches,
          stagedCount,
          unstagedCount,
          stats,
          hasConflict,
          files,
        },
      }
    } catch (e) {
      return statusDegradedOutcome(e, sessionId, cwd)
    }
  }

  invalidate(sessionId: string): void {
    this.dropKeysWith((key) => key.startsWith(`${sessionId}${KEY_SEP}`))
  }

  /**
   * 按 cwd 失效（perf W17 写失效 / realtime-file-refresh F7 CwdWatcher fs 事件失效）：清该 cwd
   * 全部 session 的 statusCache 与在途条目（dead 标记防旧值复活），覆盖共享该 cwd 的所有 session；
   * 批 4 U10：同步打观测器单点（checkout 换分支后 readGitInfo 下一次读即新值）。
   * cwd 内容变化可能改变「是否仓库」判定（.git 创建 / 改名 / 删除）——负缓存同批清除，下一次
   * getStatus 重新探测（不清则 60s 内 .git 恢复 / 出现都被负缓存静默吞掉）。
   */
  invalidateByCwd(cwd: string): void {
    this.dropKeysWith((key) => key.endsWith(`${KEY_SEP}${cwd}`))
    this.repoObserver.invalidateCwd(cwd)
    this.notRepoCache.delete(cwd)
  }

  // ── repo 观测器 service 面（IGitRepoObserver）────────────────────────────
  // 组合根把本服务作为观测器实例注入 GitInfoReader 门面；委托保持单一缓存所有权在内嵌 observer。

  readObservation(cwd: string): RepoObservation {
    return this.repoObserver.readObservation(cwd)
  }

  pruneCache(existingCwds: Set<string>): void {
    this.repoObserver.pruneCache(existingCwds)
    for (const cwd of this.knownRepoCwds) {
      if (!existingCwds.has(cwd)) this.knownRepoCwds.delete(cwd)
    }
  }

  /**
   * 失效公共路径：清缓存键 + 在途条目标 dead（完成后不回写缓存，防「失效后旧值复活」竞态）
   * + 移出去重表（下一次调用重新执行，不拿旧值）。仅删除匹配条目，防误删 invalidate 后新发起的条目。
   */
  private dropKeysWith(match: (key: string) => boolean): void {
    for (const key of this.statusCache.keys()) {
      if (match(key)) this.statusCache.delete(key)
    }
    for (const [key, entry] of this.inflightGetStatus) {
      if (match(key)) {
        entry.dead = true
        this.inflightGetStatus.delete(key)
      }
    }
    // 负缓存不在此清：session 级失效（stage/commit 等写操作）不改变「是否仓库」判定；
    // cwd 级失效（内容变化）由 invalidateByCwd 单独清负缓存——见该方法注释
  }

  /** 记录「该 cwd 曾探测为仓库」（容量帽同 statusCache，oldest-insert 驱逐）。 */
  private rememberRepoCwd(cwd: string): void {
    if (this.knownRepoCwds.has(cwd)) return
    if (this.knownRepoCwds.size >= this.statusCacheMaxSize) {
      const oldest = this.knownRepoCwds.values().next().value
      if (oldest !== undefined) this.knownRepoCwds.delete(oldest)
    }
    this.knownRepoCwds.add(cwd)
  }

  /**
   * 容量帽驱逐（oldest-insert，与 git-info-reader / workspace-detector 微项 10 同款）：JS Map
   * 迭代序 = 插入序，配合 getStatus 的「TTL miss 即删 + 重写走尾部 set」维持「迭代序 = 最后写入
   * 时间升序」不变量，first key 恒为最旧条目，O(1) 驱逐。已删 session 的键不会被再次查询、
   * 无法经 TTL miss 路径清理，靠此帽兜底防无界增长（W16 审查 Fix-3）。
   */
  private evictStatusCacheIfFull(): void {
    if (this.statusCache.size < this.statusCacheMaxSize) return
    const oldest = this.statusCache.keys().next().value
    if (oldest !== undefined) this.statusCache.delete(oldest)
  }

  private isNotRepo(cwd: string): boolean {
    const ts = this.notRepoCache.get(cwd)
    return ts !== undefined && Date.now() - ts < this.notRepoTtlMs
  }

  /**
   * 仅「确定非仓库」写负缓存（exit 128 + 官方英文文案；locale 文案不匹配则不写——保守行为）；
   * 超时/不可用等瞬态失败不写（缓存不因失败写入错误值）。仅用于从未探测为仓库的 cwd——
   * 已知仓库的 status 失败在 runGetStatus 已先行分流为显式不可用（不触本方法、不写负缓存）。
   *
   * 判据 = exitCode 128（git fatal 类统一退出码）**且** stderr 含英文官方文案（W16 审查 Fix-2，
   * 实测依据：zh_CN 环境输出「致命错误：不是 git 仓库」退出码同为 128）。双条件的取舍：
   * - 不注入 LC_ALL/LC_MESSAGES 强制英文——stderr 有 10 处用户可见出口（git-service 6 处
   *   GitError message + worktree-service 4 处错误详情进 error envelope），强制英文是 zh 环境
   *   用户的可见回归；
   * - 本地化环境文案不匹配 → 不写负缓存 → 保持「负缓存不生效但绝不写错误值」的保守行为
   *   （代价仅 locale 环境下每 turn 多一次 spawn 探测）；128 单条件兜底排除「stderr 恰含同文案
   *   的非 git fatal 形态」（如 wrapper 输出）误写。
   */
  private classifyNotRepo(cwd: string, res: GitExecutorResult): void {
    if (res.exitCode === GIT_FATAL_EXIT_CODE && /not a git repository/i.test(res.stderr)) {
      this.notRepoCache.set(cwd, Date.now())
    }
  }

  private execGit(cwd: string, command: GitCommand, args: string[]): Promise<GitExecutorResult> {
    return this.executor.exec(cwd, command, args)
  }
}

/** 非 git 仓库 / git 不可用时的降级结果（与 git-service.notRepoResult 同形状）。 */
function fallbackResult(sessionId: string): GitStatusResult {
  return {
    sessionId,
    isRepo: false,
    stagedCount: 0,
    unstagedCount: 0,
    stats: { add: 0, del: 0 },
    hasConflict: false,
    files: [],
  }
}

/**
 * git 探测失败（不可用/超时/未知异常）的降级结果（RT-8#5）：形状同 fallbackResult，但携带
 * gitUnavailableReason——与「真非仓库」区分（仅 exit 128 + 官方英文文案才判非仓库，
 * 见 classifyNotRepo；曾为仓库的 cwd 丢 .git 也走本形状，reason 以 not_a_repo: 前缀标示），
 * 前端据此显示「Git 不可用 / 不可用提示」而非「非 git 仓库」空态。
 */
function unavailableResult(sessionId: string, reason: string): GitStatusResult {
  return { ...fallbackResult(sessionId), gitUnavailableReason: reason }
}

/** executor 异常 → 原因描述（GitExecutorError 带 code，其余取 message）。 */
function executorErrorReason(e: unknown): string {
  if (e instanceof GitExecutorError) return `${e.code}: ${e.message}`
  return e instanceof Error ? e.message : String(e)
}

/**
 * stats：tracked 改动行数聚合 + per-file 行数填充（runGetStatus 的 numstat 输出聚合）。
 * 无 HEAD（空仓库）时 diff 失败 → 0（现状语义）。微项 8（perf W17）：单趟解析——一次遍历
 * parseNumstatEntries 同时产出聚合 stats 与 per-file Map（原 parseNumstat /
 * parseNumstatByFile 双趟薄包装已删除，W17 审查 Fix-5，聚合与 per-file 语义收敛到此处
 * 单趟实现）。聚合语义：add/del 各自独立跳过 undefined（二进制 `-`）；per-file：双值均
 * 数字才收录。
 */
function aggregateNumstat(
  numstatRes: GitExecutorResult,
  files: GitFileStatus[],
): { add: number; del: number } {
  const stats = { add: 0, del: 0 }
  if (numstatRes.exitCode !== 0) return stats
  const numstatMap = new Map<string, { add: number; del: number }>()
  for (const e of parseNumstatEntries(numstatRes.stdout)) {
    if (e.add !== undefined) stats.add += e.add
    if (e.del !== undefined) stats.del += e.del
    if (e.add !== undefined && e.del !== undefined) {
      numstatMap.set(e.path, { add: e.add, del: e.del })
    }
  }
  // per-file 行数填充（+N −M 角标）：numstat 不含 untracked/unmerged/二进制 → 保持 undefined
  for (const file of files) {
    const ns = numstatMap.get(file.path)
    if (ns) {
      file.additions = ns.add
      file.deletions = ns.del
    }
  }
  return stats
}

/** branch --list 输出 → 分支名清单（失败 → 空清单，现状语义）。 */
function parseBranchList(branchRes: GitExecutorResult): string[] {
  if (branchRes.exitCode !== 0) return []
  return branchRes.stdout
    .split('\n')
    .map((b) => b.trim())
    .filter((b) => b.length > 0)
}

/** 任一 settled rejection 的真因提取（仅在确认有 rejected 后调用；numstat 侧优先）。 */
function firstRejectionReason(
  numstatSettled: PromiseSettledResult<GitExecutorResult>,
  branchSettled: PromiseSettledResult<GitExecutorResult>,
): unknown {
  return numstatSettled.status === 'rejected'
    ? numstatSettled.reason
    : (branchSettled as PromiseRejectedResult).reason
}

/**
 * runGetStatus 的 catch 降级统一出口（RT-8#5 + W17 审查 Fix-1）：
 * - GitExecutorError（executor 已知降级路径）：git 不可用 / 超时不再与「真非仓库」塌缩为
 *   同一 fallbackResult——降级携带 gitUnavailableReason，前端显示「Git 不可用（原因）」
 *   而非「非 git 仓库」（未装 git 的用户曾被引导按错方向自救）。瞬态失败不写负缓存
   *   （既有检查：仅 exit 128 + 官方英文文案才负缓存为非仓库）也不进 TTL 缓存
 *   （「缓存不因失败写入错误值」纪律；git 恢复后下一次调用即拿到正确状态）。
 * - 未知异常（TypeError 等编程错误）不得无声吞成 isRepo:false——降级语义保持（不
 *   rethrow：rethrow 会改变 handler 行为链，降级 + 出声是「失败要出声」的最小正确实现），
 *   但必须留痕供事后诊断（runtime 内 console 经 initLogger monkey-patch 落盘，非仅终端）。
 *   同样携带 reason——未知异常的 isRepo:false 也不是「真非仓库」。
 */
function statusDegradedOutcome(e: unknown, sessionId: string, cwd: string): GetStatusOutcome {
  if (e instanceof GitExecutorError) {
    return { result: null, unavailableReason: `${e.code}: ${e.message}` }
  }
  console.warn(
    `[git-state] getStatus 未知异常，降级 isRepo:false: sessionId=${sessionId} cwd=${cwd}`,
    e,
  )
  return { result: null, unavailableReason: e instanceof Error ? e.message : String(e) }
}

function statusCacheKey(sessionId: string, cwd: string): string {
  return `${sessionId}${KEY_SEP}${cwd}`
}
