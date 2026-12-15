/**
 * OutputFileWatcher —— 后台命令输出日志文件的 fs.watch 观测 + IO 轮次合帧
 * （realtime-file-refresh 设计实体 E14；事实依据 = 设计 fact-check I-13 / N-05 / N-19）。
 *
 * 职责：为每个被订阅的 (sessionId, taskId) 输出文件挂一个 `fs.watch(outputFile, { persistent: false })`，
 * 把同一 IO 轮次内的多个事件合并为一次 `onOutputChanged(sessionId, taskId)` 上抛（提示帧只提示
 * 不携带内容，ADR-0097；拉取由消费方重发 backgroundTask.output）。订阅表与 refCount 归
 * BackgroundTaskService（需求驱动：只有可见消费者才订阅），本模块只管每个文件的句柄生命周期。
 *
 * 语义对齐 CwdWatcher（同层同形态：infra 持 fs.watch IO 与合帧，帧发布经回调上抛）：
 * - 每 (sessionId, taskId) 至多一个 watcher：重复 watch 幂等（不新建第二个句柄）；
 * - `change` / `rename` 事件一律入轮（输出文件被删在 darwin 上报 rename——B6 lost 态的重拉
 *   边沿，消费方 re-tail 后看到 lost=true）；
 * - 合帧靠 `setImmediate`（同一事件循环轮次内的多个事件天然同批），零 timer；
 * - error / 文件被删 → 关闭该 watcher + warn（含 errno / 路径）；恢复归下一次 outputWatch
 *   订阅边沿重新挂（无自动补挂定时器，ADR-0190）；
 * - dispose / unwatch / unwatchSession 关闭句柄并清挂载项。
 *
 * 🔒 三层架构：infra 实现（fs.watch IO + 合帧）；不 value import services（C-comm-01）；
 * 本模块不推导输出文件路径——路径取 registry 条目的 outputFile 字段（I-13，零路径推导）。
 * 单文件 watch 是否有构造后合成首事件未实测（E14 [D2b 回写]）：即便有 = 订阅时多一次
 * re-tail（幂等读尾部，无害），不做抑制。
 */
import { existsSync, lstatSync, watch } from 'node:fs'
import type { FSWatcher } from 'node:fs'
import { sanitizeLogValue } from '../../utils/log-sanitize.js'

export interface OutputFileWatcherOptions { // oe-exempt:20261215:framework:类型契约先行——infra 模块选项契约，组合根装配 + 单测注入替身两个消费方
  /** 合帧回调（每 (sessionId, taskId) 每 IO 轮次至多一次）：组合根接 messageBus.publish(backgroundTask:outputChanged) */
  onOutputChanged: (sessionId: string, taskId: string) => void
  /** @internal 测试注入：fs.watch 替身（缺省 node:fs watch）。 */
  watchImpl?: typeof watch
  /** @internal 测试注入：轮次调度替身（缺省 setImmediate）。 */
  scheduleFlush?: (cb: () => void) => void
  /** @internal 测试注入：文件存在性判定替身（缺省 existsSync；缺失与非普通文件的 warn 措辞分界）。 */
  fileExists?: (file: string) => boolean
  /** @internal 测试注入：常规文件判定替身（缺省 lstatSync().isFile()；FIFO / 设备 / 目录 / symlink → false）。 */
  fileIsRegular?: (file: string) => boolean
}

/** 单个 (sessionId, taskId) 的观测条目：watcher 句柄（error / 文件被删后为 null，可经下次订阅重挂）。 */
type OutputWatchEntry = {
  sessionId: string
  taskId: string
  outputFile: string
  watcher: FSWatcher | null
  flushScheduled: boolean
}

function watchKey(sessionId: string, taskId: string): string {
  return `${sessionId}\u0000${taskId}`
}

/** 从 error 事件 / 构造抛出的未知形态中提取 errno（CwdWatcher / GitHeadWatcher 同款）。 */
function extractErrno(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string') {
    return ` (${err.code})`
  }
  return ''
}

export class OutputFileWatcher {
  private readonly callbacks: OutputFileWatcherOptions
  private readonly watchImpl: typeof watch
  private readonly scheduleFlush: (cb: () => void) => void
  private readonly fileExists: (file: string) => boolean
  private readonly fileIsRegular: (file: string) => boolean

  /** key = `${sessionId}\0${taskId}` → 观测条目（watch 建 / unwatch 删）。 */
  private readonly entries = new Map<string, OutputWatchEntry>()
  private disposed = false

  constructor(options: OutputFileWatcherOptions) {
    this.callbacks = options
    this.watchImpl = options.watchImpl ?? watch
    this.scheduleFlush = options.scheduleFlush ?? ((cb) => setImmediate(cb))
    this.fileExists = options.fileExists ?? existsSync
    this.fileIsRegular =
      options.fileIsRegular ??
      ((file) => {
        try {
          return lstatSync(file).isFile()
        } catch {
          return false
        }
      })
  }

  // ── 句柄生命周期（service 持订阅表驱动）────────────────────────────────

  /**
   * 为 (sessionId, taskId) 的输出文件挂观测（幂等：已有健康 watcher 复用不新建）。
   * 返回 = 调用后是否处于观测态。watcher 因 error / 文件被删被拆后，本次调用即重挂边沿
   * （文件不存在则无法挂载 → 返回 false；ADR-0190 无自动补挂）。
   * 本方法不抛：构造失败走 error 路径（关闭 + warn），观测是拉取路径的旁路。
   */
  watch(sessionId: string, taskId: string, outputFile: string): boolean {
    if (this.disposed) return false
    const key = watchKey(sessionId, taskId)
    const existing = this.entries.get(key)
    if (existing) {
      if (existing.watcher !== null) {
        // 已挂且路径未变 → 幂等复用；路径变了（registry 重写）→ 摘旧挂新
        if (existing.outputFile === outputFile) return true
        this.closeWatcher(existing)
      }
      existing.outputFile = outputFile
      return this.mount(existing)
    }
    const entry: OutputWatchEntry = { sessionId, taskId, outputFile, watcher: null, flushScheduled: false }
    if (!this.mount(entry)) return false
    this.entries.set(key, entry)
    return true
  }

  /** 关闭单个 (sessionId, taskId) 的观测（订阅归零 / 任务终态 / session 删除由 service 驱动）。幂等。 */
  unwatch(sessionId: string, taskId: string): void {
    const key = watchKey(sessionId, taskId)
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    this.closeWatcher(entry)
  }

  /** 关闭某 session 的全部观测（session 销毁汇聚点驱动）。 */
  unwatchSession(sessionId: string): void {
    for (const [key, entry] of [...this.entries]) {
      if (entry.sessionId !== sessionId) continue
      this.entries.delete(key)
      this.closeWatcher(entry)
    }
  }

  /** 停止全部 watcher（runtime shutdown / 测试 teardown）。幂等。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const entry of this.entries.values()) this.closeWatcher(entry)
    this.entries.clear()
  }

  /** 当前是否处于观测态（service 回执 watching 的判定依据）。 */
  isWatching(sessionId: string, taskId: string): boolean {
    return (this.entries.get(watchKey(sessionId, taskId))?.watcher ?? null) !== null
  }

  /** @internal 测试观测：当前持有健康 watcher 的任务 key 列表。 */
  watchedKeysForTests(): string[] {
    return [...this.entries.values()].filter((e) => e.watcher !== null).map((e) => watchKey(e.sessionId, e.taskId))
  }

  // ── watch 挂载与事件管线 ────────────────────────────────────────────────

  private mount(entry: OutputWatchEntry): boolean {
    try {
      const watcher = this.watchImpl(entry.outputFile, { persistent: false }, () => {
        this.onWatchEvent(entry)
      })
      watcher.on('error', (err: NodeJS.ErrnoException) => this.handleWatchError(entry, err))
      entry.watcher = watcher
      return true
    } catch (e) {
      this.handleWatchError(entry, e)
      return false
    }
  }

  /** 本 IO 轮次首个事件入轮即排一次刷新；同轮后续事件只并入（零 timer 合帧）。 */
  private onWatchEvent(entry: OutputWatchEntry): void {
    if (this.disposed || entry.watcher === null) return
    if (entry.flushScheduled) return
    entry.flushScheduled = true
    this.scheduleFlush(() => this.flush(entry))
  }

  private flush(entry: OutputWatchEntry): void {
    entry.flushScheduled = false
    // 条目已被 unwatch / 替换 / watcher 已拆：本轮作废（迟到的刷新无接收方）
    if (this.disposed || this.entries.get(watchKey(entry.sessionId, entry.taskId)) !== entry) return
    if (entry.watcher === null) return
    // 提示帧先发：文件被删 / 改名的 rename 事件同样是一次「该重读」边沿，消费方 re-tail
    // 后落 lost 态；随后再按缺失判定拆 watcher（B6 的顺序前提）。
    this.callbacks.onOutputChanged(entry.sessionId, entry.taskId)
    // 回调内可能触发 unwatch / dispose（重入）：已退出观测态则不继续收窄判定
    if (this.disposed || this.entries.get(watchKey(entry.sessionId, entry.taskId)) !== entry || entry.watcher === null) return
    if (this.fileIsRegular(entry.outputFile)) return
    const exists = this.fileExists(entry.outputFile)
    this.closeWatcher(entry)
    console.warn(
      exists
        ? `[output-file-watcher] output file is not a regular file (FIFO/device/dir) — watcher closed sid=${sanitizeLogValue(entry.sessionId)} taskId=${sanitizeLogValue(entry.taskId)} ` +
            '（lost 语义：消费方 re-tail 读到 undefined 落 lost 态；无自动补挂，恢复归下一次 outputWatch 订阅边沿，ADR-0190）'
        : `[output-file-watcher] output file missing (deleted or renamed) — watcher closed sid=${sanitizeLogValue(entry.sessionId)} taskId=${sanitizeLogValue(entry.taskId)} ` +
            '（无自动补挂：恢复归下一次 outputWatch 订阅边沿，ADR-0190）',
    )
  }

  /**
   * error 处置：只拆该任务 watcher（其他任务不动），条目保留 watcher=null——下一次
   * outputWatch 重挂；无自动补挂定时器（ADR-0190）。
   */
  private handleWatchError(entry: OutputWatchEntry, err: unknown): void {
    this.closeWatcher(entry)
    console.warn(
      `[output-file-watcher] fs.watch error${extractErrno(err)} — watcher closed sid=${sanitizeLogValue(entry.sessionId)} taskId=${sanitizeLogValue(entry.taskId)} ` +
        '（无自动补挂：恢复归下一次 outputWatch 订阅边沿，ADR-0190）',
    )
  }

  private closeWatcher(entry: OutputWatchEntry): void {
    const watcher = entry.watcher
    entry.watcher = null
    entry.flushScheduled = false
    if (!watcher) return
    try {
      watcher.close()
    // eslint-disable-next-line taste/no-silent-catch -- close 竞态失败（watcher 已死/文件已删）无害且不可恢复，CwdWatcher 同语义
    } catch {
      // Ignore watcher close errors
    }
  }
}
