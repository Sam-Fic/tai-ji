/**
 * CwdWatcher —— session cwd 内容的递归 fs.watch 事件观测 + IO 轮次合帧
 * （realtime-file-refresh 设计实体 E2；事实依据 = 设计 fact-check I-01 / I-02 / N-02）。
 *
 * 职责：为每个 distinct cwd 挂一个 `fs.watch(cwd, { recursive: true, persistent: false })`，
 * 把该 cwd 下的文件系统事件按 IO 轮次合并为「失效提示帧」经回调上抛；刷新语义（git 缓存
 * 失效、帧发布）不属本模块，由组合根装配（与 GitHeadWatcher 同层同形态：infra 持 fs.watch
 * IO 与合帧，语义经 callbacks 上抛）。
 *
 * 管线（每事件）：
 * 1. **启动期合成事件丢弃**：递归 fs.watch 构造后对已存在路径合成一帧 `change`，filename =
 *    根目录 basename（darwin 实测，fact-check I-01 ④）。不丢弃则每次 observe 挂载都触发一次
 *    全可见面假失效。按形态判不按时间判（零 timer、零首帧标记）：相对路径 === basename(cwd)
 *    的事件不进帧。代价 = cwd 下与根目录同名的直接子项的变化不进帧（由动作边沿补偿覆盖，
 *    设计开关表第 17 行）。其他平台无此帧则规则永不命中（无害）。
 * 2. **排除过滤**（设计 F11）：路径首段命中排除集（node_modules / dist / build / coverage /
 *    .next / .cache / .turbo——与 services/file-service BUILTIN_IGNORE_DIRS 同源但**不含
 *    .git**：纯索引操作只写 .git/index，排除它会让 git 面陈旧）丢弃；`.git` 内只过滤
 *    lock 文件（index.lock 建删是 git 操作的瞬时副产物）。
 * 3. **路径集去重 + 上限折叠**：同一轮内同路径只留一条（type 取后到值，type 仅提示）；
 *    路径数超 FILE_CHANGED_PATH_LIMIT 折叠为 all:true（帧体积有界，消费方全量重拉）。
 *    filename 为 null（平台未提供名字）→ 无法定位路径 → 同样折叠为 all:true。
 * 4. **IO 轮次合帧**：首个事件入轮即 `setImmediate` 排一次刷新；同一事件循环轮次内到达的
 *    全部事件（libuv FSEvents 每回调 ≤32 事件）天然同批，刷新即一帧。零 timer：这是「靠
 *    事件顺序自然合并」而非时间窗（设计时间平抑红线回答）。
 *
 * 挂载集合（E3 并入）：cwd → Set<sessionId>（GitHeadWatcher dirCwds 同构）。observe 由任何
 * 读方把 cwd 带进观测（file.tree / expand / read / git.status handler），幂等；forget 由
 * session 销毁驱动。同 cwd 多 session 共用一个 watcher，帧对每个 session 各发一份。
 * worktree 布局（prune-attacks card05 P2-5）：cwd/.git 是 gitfile（`gitdir: <path>`）时
 * 额外观测其 gitdir（cwd 之外，非递归）——纯索引操作（git add / git reset）只写该目录的
 * index，事件映射为 `.git/<rel>` 进帧（git 面脏提示；树消费方按约定忽略 `.git/` 前缀）；
 * 主 watcher 与 gitdir watcher 同属一个挂载条目，forget / dispose 与主 watcher error 一并
 * 收尾；**gitdir 附属 watcher 自身失败（构造同步抛 / error 事件）不连坐主 watcher**——只
 * warn 并放弃 gitdir watcher（失去索引事件，工作树刷新保持可用；prune-attacks wave3 P5-2）。
 *
 * error 处置（设计非功能项「watcher error 显式上报与收窄拆除」）：主 watcher 构造抛 /
 * error 事件 → 只拆该 cwd 的 watcher + warn（含 errno），挂载集合保留——恢复归下一次
 * observe 边沿，无自动补挂定时器（ADR-0190 禁一切周期 / 判死机制）。
 * cwd 本身被删（平台差异，darwin 实测 2026-12-16 一致性攻击探针）：darwin 删除被观测 cwd
 * 不产生 error 事件也不拆 watcher（零事件零 warn，watcher 仍在册）——目录重建后 FSEvents
 * 按路径自动恢复并照常上报事件（自愈）；Linux / win32 形态未实测（不预设分支）。
 *
 * 🔒 三层架构：infra 实现（fs.watch IO + 合帧）；帧只带 type / path（shared 契约
 * FileChangedPayload 的 changes 段），不带内容（ADR-0097）。本模块不 value import services
 * （C-comm-01）——排除集在此本地定义，与 BUILTIN_IGNORE_DIRS 的同步由单测断言。
 */
import { lstatSync, readFileSync, watch } from 'node:fs'
import type { FSWatcher, WatchEventType } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { FILE_CHANGED_PATH_LIMIT } from '@taiji/shared'
import type { FileChangedChange, FileChangedType } from '@taiji/shared'
import { sanitizeLogValue } from '@taiji/shared'

/**
 * 观测排除集（路径首段命中即丢弃）：与 services/file-service 的 BUILTIN_IGNORE_DIRS 同源，
 * 去 `.git`（F11 回写：纯索引操作只写 .git/index 不动工作树，排除 .git 会让 git 面的
 * 暂存 / 未暂存拆分陈旧）。infra 不得 value import services（C-comm-01），故本地定义；
 * 同步由 file-watchers.test.ts 断言两集合相等。
 */
export const CWD_WATCH_EXCLUDED_TOP_DIRS: ReadonlySet<string> = new Set([
  'node_modules', 'dist', 'build', 'coverage', '.next', '.cache', '.turbo',
])

/**
 * 合帧回调上抛的帧：changes 段与 shared `FileChangedPayload.changes` 同形，由组合根按
 * session 包装成 `file:changed` 载荷。
 */
export interface CwdChangedFrame { // oe-exempt:20261215:framework:类型契约先行——watcher 回调帧契约，组合根（E4）为消费方，preview/gitpanel 枝续接
  cwd: string
  changes: FileChangedChange[]
  /** true = 本轮路径数超上限（或 filename 为 null 无法定位），changes 为空，消费方全量重拉 */
  all?: boolean
  reason?: 'overflow'
}

export interface CwdWatcherOptions { // oe-exempt:20261215:framework:类型契约先行——infra 模块选项契约，组合根装配 + 单测注入替身两个消费方
  /**
   * 合帧回调：参数 = 帧与当时挂载在该 cwd 的全部 session（快照副本）。经组合根接
   * `gitStateService.invalidateByCwd(cwd)` + 逐 session publish。
   */
  onCwdChanged: (frame: CwdChangedFrame, sessionIds: ReadonlySet<string>) => void
  /** @internal 测试注入：fs.watch 替身（缺省 node:fs watch）。 */
  watchImpl?: typeof watch
  /** @internal 测试注入：轮次调度替身（缺省 setImmediate）。 */
  scheduleFlush?: (cb: () => void) => void
  /** @internal 测试注入：worktree gitdir 解析替身（缺省 readWorktreeGitDir）。 */
  readGitDir?: (cwd: string) => string | null
}

/** 单个 cwd 的挂载条目：watcher 句柄（error 后可为 null）+ 共享该 cwd 的 session 集 + 本轮待发路径集。 */
type CwdEntry = {
  cwd: string
  /** 根目录 basename（darwin 合成根事件的 filename 形态） */
  rootName: string
  watcher: FSWatcher | null
  /** worktree 布局的 gitdir（cwd/.git 是 gitfile 时指向 cwd 之外的目录；非该形态 null） */
  gitDir: string | null
  /** gitdir basename（该目录 watch 的合成根事件 filename 形态） */
  gitDirRootName: string
  /** gitdir 的附属 watcher（index 等纯索引写入落点；error 时随主 watcher 一并拆） */
  gitDirWatcher: FSWatcher | null
  sessionIds: Set<string>
  /** 本轮待发路径集（按路径去重）；null = 已折叠为 all:true */
  pending: Map<string, FileChangedType> | null
  flushScheduled: boolean
}

/** 从 error 事件 / 构造抛出的未知形态中提取 errno（GitHeadWatcher 同款）。 */
function extractErrno(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string') {
    return ` (${err.code})`
  }
  return ''
}

/**
 * 归一 fs.watch 的 filename 为相对 cwd 的 '/' 分隔形态（Windows 反斜杠 / 前导 './'）。
 * 反斜杠只在 win32 归一：POSIX 上 `\` 是合法文件名字符，压平成 '/' 会把 `a\b.txt` 改写成
 * 不存在的 `a/b.txt`（树父目录计算与预览 tab 路径比对全部失配，prune-attacks card04 P4-1）。
 */
export function normalizeWatchRelPath(filename: string, platform: NodeJS.Platform = process.platform): string {
  const normalized = platform === 'win32' ? filename.replace(/\\/g, '/') : filename
  return normalized.replace(/^\.\//, '')
}

/**
 * 读 `<cwd>/.git` 文件里的 `gitdir: <path>`（worktree / submodule 布局；.git 是目录或
 * 不存在时返回 null）。返回相对 cwd 解析后的绝对路径。
 */
export function readWorktreeGitDir(cwd: string): string | null {
  try {
    const gitPath = join(cwd, '.git')
    if (!lstatSync(gitPath).isFile()) return null
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(gitPath, 'utf8'))
    if (!m) return null
    return resolve(cwd, m[1])
  } catch {
    return null
  }
}

/**
 * 排除判定（纯函数，单测直接喂路径集）：首段命中排除集，或 `.git` 下任意层级的 lock 文件
 * （路径以 .lock 结尾）。其余路径（含 `.git/index` 等非 lock 事件、排除目录的兄弟路径）放行。
 */
export function isExcludedCwdWatchPath(rel: string): boolean {
  const sep = rel.indexOf('/')
  const top = sep === -1 ? rel : rel.slice(0, sep)
  if (CWD_WATCH_EXCLUDED_TOP_DIRS.has(top)) return true
  return top === '.git' && rel.endsWith('.lock')
}

export class CwdWatcher {
  private readonly callbacks: CwdWatcherOptions
  private readonly watchImpl: typeof watch
  private readonly scheduleFlush: (cb: () => void) => void
  private readonly readGitDir: (cwd: string) => string | null

  /** cwd → 挂载条目（observe 建 / forget 收缩 / dispose 清）。 */
  private readonly entries = new Map<string, CwdEntry>()
  /** sessionId → cwd（forget 反查；session 换 cwd 时摘旧关联）。 */
  private readonly sidToCwd = new Map<string, string>()
  private disposed = false

  constructor(options: CwdWatcherOptions) {
    this.callbacks = options
    this.watchImpl = options.watchImpl ?? watch
    this.scheduleFlush = options.scheduleFlush ?? ((cb) => setImmediate(cb))
    this.readGitDir = options.readGitDir ?? readWorktreeGitDir
  }

  // ── 挂载集合维护（读方 observe / session 销毁 forget 驱动）─────────────────

  /**
   * 把 session 的 cwd 带进观测（幂等）：首次见该 cwd 挂 watcher；watcher 因 error 被拆后
   * 再 observe 即重挂（恢复归本边沿）。session 换 cwd 时摘除旧 cwd 关联。
   * 本方法不抛：构造失败走 error 路径（只 warn），watcher 是读路径的旁路。
   */
  observe(sessionId: string, cwd: string): void {
    if (this.disposed) return
    const prevCwd = this.sidToCwd.get(sessionId)
    if (prevCwd !== undefined && prevCwd !== cwd) this.unlinkSession(sessionId, prevCwd)
    let entry = this.entries.get(cwd)
    if (!entry) {
      const gitDir = this.readGitDir(cwd)
      entry = {
        cwd,
        rootName: basename(cwd),
        watcher: null,
        gitDir,
        gitDirRootName: gitDir === null ? '' : basename(gitDir),
        gitDirWatcher: null,
        sessionIds: new Set(),
        pending: new Map(),
        flushScheduled: false,
      }
      this.entries.set(cwd, entry)
    }
    entry.sessionIds.add(sessionId)
    this.sidToCwd.set(sessionId, cwd)
    if (!entry.watcher) this.mount(entry)
  }

  /** 移除一组 session 的登记；cwd 无剩余 session 即关 watcher（session 销毁汇聚点驱动）。 */
  forgetSessions(sessionIds: Iterable<string>): void {
    for (const sid of sessionIds) {
      const cwd = this.sidToCwd.get(sid)
      if (cwd === undefined) continue
      this.unlinkSession(sid, cwd)
    }
  }

  /** 停止全部 watcher（runtime shutdown / 测试 teardown）。幂等。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const entry of this.entries.values()) this.closeWatcher(entry)
    this.entries.clear()
    this.sidToCwd.clear()
  }

  // ── 测试观测范围（@internal，不进生产逻辑）────────────────────────────────

  /** @internal 测试观测：当前持有 watcher 的 cwd 集合（error 收窄拆除后该 cwd 不在内）。 */
  watchedCwdsForTests(): string[] {
    return [...this.entries.values()].filter((e) => e.watcher !== null).map((e) => e.cwd)
  }

  /** @internal 测试观测：cwd 上登记的 session 集合（挂载集合保留语义的断言锚）。 */
  sessionIdsForTests(cwd: string): string[] {
    return [...(this.entries.get(cwd)?.sessionIds ?? [])]
  }

  /** @internal 测试观测：本轮待发路径（已折叠返回 null）。 */
  pendingPathsForTests(cwd: string): string[] | null {
    const pending = this.entries.get(cwd)?.pending
    return pending === null || pending === undefined ? null : [...pending.keys()]
  }

  // ── watch 挂载与事件管线 ────────────────────────────────────────────────

  private unlinkSession(sessionId: string, cwd: string): void {
    this.sidToCwd.delete(sessionId)
    const entry = this.entries.get(cwd)
    if (!entry) return
    entry.sessionIds.delete(sessionId)
    if (entry.sessionIds.size > 0) return
    this.closeWatcher(entry)
    this.entries.delete(cwd)
  }

  private mount(entry: CwdEntry): void {
    try {
      const watcher = this.watchImpl(entry.cwd, { recursive: true, persistent: false }, (eventType, filename) => {
        this.onWatchEvent(entry, eventType, filename, '')
      })
      watcher.on('error', (err: NodeJS.ErrnoException) => this.handleWatchError(entry, err))
      entry.watcher = watcher
    } catch (e) {
      this.handleWatchError(entry, e)
      return
    }
    if (entry.gitDir === null) return
    try {
      // worktree 布局（.git 是 gitfile，指向 cwd 之外的 main repo .git/worktrees/<name>）：
      // index 等纯索引操作只写该 gitdir，不动工作树——额外挂它的 watcher（非递归，index / HEAD
      // 均在目录第一层），事件映射为 `.git/<rel>` 进帧（git 面脏提示；树消费方按约定忽略 .git/ 前缀）。
      const gitWatcher = this.watchImpl(entry.gitDir, { persistent: false }, (eventType, filename) => {
        this.onWatchEvent(entry, eventType, filename, '.git/')
      })
      gitWatcher.on('error', (err: NodeJS.ErrnoException) => {
        if (entry.gitDirWatcher === gitWatcher) this.handleGitDirWatchError(entry, err)
      })
      entry.gitDirWatcher = gitWatcher
    } catch (e) {
      this.handleGitDirWatchError(entry, e)
    }
  }

  private onWatchEvent(entry: CwdEntry, eventType: WatchEventType, filename: string | null, prefix: string): void {
    if (this.disposed || entry.watcher === null) return
    if (entry.pending === null) return // 本轮已折叠，后续事件无需再记
    if (filename === null) {
      // 平台未提供文件名（官方 Caveats）：无法定位路径 → 全量失效提示
      entry.pending = null
      this.scheduleFlushRound(entry)
      return
    }
    const rel = normalizeWatchRelPath(filename)
    // 合成根事件按形态丢弃（fact-check I-01 ④ / N-02）：相对路径 === 根目录 basename
    if (prefix === '' && rel === entry.rootName) return
    if (prefix !== '' && rel === entry.gitDirRootName) return
    const mapped = `${prefix}${rel}`
    if (isExcludedCwdWatchPath(mapped)) return
    entry.pending.set(mapped, toChangeType(eventType))
    if (entry.pending.size > FILE_CHANGED_PATH_LIMIT) entry.pending = null
    this.scheduleFlushRound(entry)
  }

  /** 本轮首个事件入轮即排一次刷新；后续事件只并入 pending（IO 轮次合帧，零 timer）。 */
  private scheduleFlushRound(entry: CwdEntry): void {
    if (entry.flushScheduled) return
    entry.flushScheduled = true
    this.scheduleFlush(() => this.flush(entry))
  }

  private flush(entry: CwdEntry): void {
    entry.flushScheduled = false
    // 条目已被收缩 / 替换 / watcher 已拆：本轮作废（挂载集合的迟到刷新无接收方）
    if (this.disposed || this.entries.get(entry.cwd) !== entry || entry.watcher === null) return
    const pending = entry.pending
    entry.pending = new Map()
    if (pending === null) {
      this.callbacks.onCwdChanged({ cwd: entry.cwd, changes: [], all: true, reason: 'overflow' }, new Set(entry.sessionIds))
      return
    }
    if (pending.size === 0) return
    const changes: FileChangedChange[] = []
    for (const [path, type] of pending) changes.push({ type, path })
    this.callbacks.onCwdChanged({ cwd: entry.cwd, changes }, new Set(entry.sessionIds))
  }

  /**
   * gitdir 附属 watcher 失败处置（prune-attacks wave3 P5-2）：与主 cwd watcher 隔离——只关闭
   * 并放弃 gitdir watcher（等主 watcher 下次 mount 边沿再试），主递归 watcher 保持可用
   * （该 cwd 工作树实时刷新不受连坐；修复前 ENOENT 会把整个 cwd 的 watcher 拆掉）。
   * 无定时重试（ADR-0190）：主 watcher 存活期间 observe 不重 mount，不会重复 warn。
   */
  private handleGitDirWatchError(entry: CwdEntry, err: unknown): void {
    const gitDirWatcher = entry.gitDirWatcher
    entry.gitDirWatcher = null
    if (gitDirWatcher) {
      try {
        gitDirWatcher.close()
      // eslint-disable-next-line taste/no-silent-catch -- close 竞态失败（watcher 已死/目录已删）无害且不可恢复，同 closeWatcher
      } catch {
        // Ignore watcher close errors
      }
    }
    console.warn(
      `[cwd-watcher] gitdir fs.watch error${extractErrno(err)} — gitdir watcher for ${sanitizeLogValue(entry.gitDir ?? '')} closed ` +
        '（主 cwd watcher 保持可用；gitdir 索引事件缺失，恢复归下一次 mount 边沿，ADR-0190）',
    )
  }

  /**
   * error 处置：只拆该 cwd 的 watcher（健康 cwd 不动），挂载集合保留——下一次 observe
   * 重挂；无自动补挂定时器（ADR-0190）。
   */
  private handleWatchError(entry: CwdEntry, err: unknown): void {
    this.closeWatcher(entry)
    console.warn(
      `[cwd-watcher] fs.watch error${extractErrno(err)} — watcher for ${sanitizeLogValue(entry.cwd)} closed ` +
        '（无自动补挂：恢复归下一次 observe 边沿，ADR-0190）',
    )
  }

  private closeWatcher(entry: CwdEntry): void {
    const watcher = entry.watcher
    const gitDirWatcher = entry.gitDirWatcher
    entry.watcher = null
    entry.gitDirWatcher = null
    entry.pending = new Map()
    entry.flushScheduled = false
    for (const w of [watcher, gitDirWatcher]) {
      if (!w) continue
      try {
        w.close()
      // eslint-disable-next-line taste/no-silent-catch -- close 竞态失败（watcher 已死/目录已删）无害且不可恢复，GitHeadWatcher 同语义
      } catch {
        // Ignore watcher close errors
      }
    }
  }
}

function toChangeType(eventType: WatchEventType): FileChangedType {
  return eventType === 'change' ? 'change' : 'rename'
}
