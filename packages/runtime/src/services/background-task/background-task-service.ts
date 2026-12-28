/**
 * BackgroundTaskService — 后台任务侧边栏视图的数据服务（runtime 直读 registry SSOT，
 * D1/D2/D6/D7/D8 —— docs/architecture/background-task-sidebar-view.md §3.3）。
 *
 * 职责（u-runtime-svc）：
 *  - registry 读：`<dataDir>/ext-sessions/<sessionId>/background-tasks/registry.json`
 *    （getSessionRegistryPath 推导，与 extension 写侧同一新公式；损坏 → corrupt 语义：
 *    空表 + 错误标记，不 throw；垃圾 sid ENOENT 静默空表）+ 聚合本主会话全部 pi 子代理的
 *    registry（子代理进程内 getSessionId() 是子代理内部 pi sessionId，其条目合并入主会话
 *    视图展示，扩展侧存储与进程内工具对账保持原目录不变）。
 *  - 变更检测（D2，两触发面共享同一 last-seen mtime 判定，单广播源）：
 *      ① pi 事件钩子（event-adapter 旁路转发，u-runtime-rpc 组合根接线到
 *         checkForChanges）触发对 watched 集合的一次完整变更检测；
 *      ② service 自写自检（kill 的预写/终态写成功后自触发，killing 即时广播）。
 *    广播回调以注入形式提供（onTasksChanged(sessionId)），本单元不接 message-bus
 *    （u-runtime-rpc 负责把回调接到 session 级 publish + 数据组装）。
 *  - kill 五分支矩阵（D6 表格逐行）+ 身份验证两档 + 锁 `<registry.json>.lock`
 *    proper-lockfile RMW（与 extension/reaper 写侧互斥同一把锁），判活重查置于锁内
 *    重读之后。
 *  - output tail：从文件末尾按字节窗口读（output-tail.ts，默认 32KB）。
 *  - watched 集合生命周期（D8③）：markWatched/unwatch；RPC 接线（list 加入 watched、
 *    session 销毁退订）在 u-runtime-rpc。
 *
 * 测试接缝：pid 探测/处置原语依赖注入（对齐 reaper BackgroundTaskReapDeps 惯例，
 * 零真实进程可测）；piAgentDir 可注入（测试红线：禁触真实数据目录）。
 */

import {
  isTerminalBackgroundTaskState,
  type BackgroundTaskRegistryEntry,
} from '@zhushanwen/extension-protocol'
import type { OutputFileWatcher } from '../../infra/system/output-file-watcher.js'
import {
  isPidAlive,
  killProcessTree,
  pidStartMatchesRegistered,
  type ProcessFallbackLogger,
} from '../../utils/protocol-background-task.js'
import { getPiAgentDir } from '../../infra/pi/pi-paths.js'
import {
  getSessionRegistryPath,
  readRegistryEntriesWithStatus,
  writeOrphanedTerminal,
  writeOrphanedTerminalLocked,
} from '../session/background-task-reaper.js'
import { withFileLockSync } from '../../utils/file-lock.js'
import { watch as fsWatch, type FSWatcher } from 'node:fs'
import { dirname } from 'node:path'
import { sanitizeLogValue } from '@taiji/shared'
import { getSessionStoreDir, getSessionSubagentSessionsDir } from '@taiji/shared/paths'
import { SessionRegistrySource } from './registry-source.js'
import { writeExitedTransitionalLocked, writeKillingStateLocked } from './registry-write.js'
import { probeProcessStartTimeMs } from './process-probe.js'
import {
  OUTPUT_TAIL_DEFAULT_MAX_BYTES,
  OUTPUT_TAIL_MAX_LINES,
  readOutputTail,
  type OutputTailResult,
} from './output-tail.js'

const LOG_TAG = '[bg-task-service]'

/**
 * 输出文件观测器窄接口（realtime-file-refresh E14 / E12）：组合根注入真实
 * OutputFileWatcher（infra），单测注入替身；未注入时 outputWatch 恒回 watching=false。
 */
export type BackgroundTaskOutputWatcher = Pick<
  OutputFileWatcher,
  'watch' | 'unwatch' | 'unwatchSession' | 'isWatching'
>

/** 单个 (sessionId, taskId) 的输出观测订阅（refCount 合并多订阅方）。 */
interface OutputSubscription {
  sessionId: string
  taskId: string
  count: number
  outputFile: string
}

function outputSubscriptionKey(sessionId: string, taskId: string): string {
  return `${sessionId}\u0000${taskId}`
}

/** 进程原语回退路径诊断的 console 适配（protocol onFallback → runtime console 通道；对齐 reaper 同款注入形态）。 */
const processFallbackLog: ProcessFallbackLogger = (step, err) =>
  console.debug(`${LOG_TAG} ${step}:`, err instanceof Error ? err.message : err)

/** kill 结果（D3 killResult reason 枚举；killed=true 恒 reason=killed）。 */
export interface BackgroundTaskKillResult {
  killed: boolean
  reason: 'killed' | 'already-exited' | 'identity-unverifiable' | 'registry-write-failed'
}

/** registry 读结果（D1 corrupt 语义：损坏 → 空表 + 错误标记，不 throw）。 */
export interface BackgroundTaskListResult {
  entries: BackgroundTaskRegistryEntry[]
  /** 解析失败被 .corrupt 隔离（UI 显示「任务数据损坏」错误条的依据）。 */
  corrupted: boolean
}

/** 毫秒 → 秒（epoch 秒换算；勿与 startedAt 的毫秒混用，对齐 reaper 同款常量）。 */
const MS_PER_SECOND = 1_000

/** 读条目 start time 字段（epoch 秒）。运行时 guard：typeof + 有限性，防脏数据混入比较（对齐 reaper 同名防御）。 */
function readRegisteredStartSec(entry: BackgroundTaskRegistryEntry): number | undefined {
  return typeof entry.pidStartTime === 'number' && Number.isFinite(entry.pidStartTime) ? entry.pidStartTime : undefined
}

/** 身份验证判定（D6 两档共用出口；mismatch = pid 复用，原进程视为已死 → 走分支③）。 */
type IdentityVerdict = 'verified' | 'mismatch' | 'unverifiable'

/** 依赖注入（pid 原语可 mock，零真实进程可测）。 */
export interface BackgroundTaskServiceDeps {
  /** pid 判活。默认真实 process.kill(pid, 0)（protocol background-task 子出口原语）。 */
  isPidAlive?: (pid: number) => boolean
  /** 进程树处置。默认真实 kill(-pid)/taskkill（protocol background-task 子出口原语）。 */
  killProcessTree?: (pid: number) => void
  /**
   * 进程 start time 探测（epoch ms；异步 ≤1s 超时不阻塞事件循环，D6 两档规格）。
   * 默认 ps（macOS/Linux）/ Get-Process ISO 8601（Windows）。undefined = 探测不可得。
   */
  probeProcessStartTimeMs?: (pid: number) => Promise<number | undefined>
  /** registry 目录非递归监听工厂。默认 fs.watch(dir, { persistent: false }, listener)；测试注入可控句柄以确定性驱动事件。 */
  watchDir?: (dir: string, listener: () => void) => FSWatcher
}

export interface BackgroundTaskServiceOptions {
  /** 变更广播回调（注入形式；u-runtime-rpc 接 message-bus session 级 publish）。 */
  onTasksChanged: (sessionId: string) => void
  /** pi agent 目录（缺省 getPiAgentDir() 动态推导；测试注入 tmp）。 */
  piAgentDir?: string
  /** pid 原语注入。 */
  deps?: BackgroundTaskServiceDeps
}

interface ResolvedDeps {
  isPidAlive: (pid: number) => boolean
  killProcessTree: (pid: number) => void
  probeProcessStartTimeMs: (pid: number) => Promise<number | undefined>
  watchDir: (dir: string, listener: () => void) => FSWatcher
}

/** 锁内校验的分支裁决（killTask 消费；kind 与 D6 表格行号对应见各 return 点）。 */
type InLockOutcome =
  | { kind: 'already-exited' }
  | { kind: 'write-failed' }
  | { kind: 'identity-unverifiable' }
  | { kind: 'signal-killing'; fresh: BackgroundTaskRegistryEntry }
  | { kind: 'signal-orphan'; fresh: BackgroundTaskRegistryEntry }

export class BackgroundTaskService {
  private readonly onTasksChanged: (sessionId: string) => void
  private readonly agentDir: string
  private readonly deps: ResolvedDeps
  /** watched sessionId 集合（D8③：list 加入 / removeSessionEntry 退订——接线在 u-runtime-rpc）。 */
  private readonly watched = new Set<string>()
  /** 聚合源（主会话 + 其子代理 registry 合并读取、签名与观测目录计算）。 */
  private readonly registrySource: SessionRegistrySource
  /** 共享 last-seen registry 签名（事件钩子 / 自写自检 / 目录 fs.watch 三方共用的唯一变更判定状态）。 */
  private readonly lastSeenSig = new Map<string, string>()
  /** 各候选目录的 fs.watch 句柄（dirPath → watcher；含存储树根，用于子代理新 registry 目录出现的捕获）。 */
  private readonly registryDirWatchers = new Map<string, FSWatcher>()
  /**
   * 输出文件观测订阅表（realtime-file-refresh E12）：key = `${sessionId}\0${taskId}`，
   * refCount 合并多订阅方（多 panel）。需求驱动：无订阅者零观测零帧（B5）。
   */
  private readonly outputSubscriptions = new Map<string, OutputSubscription>()
  /** 输出文件观测器（组合根后置注入，同 setMessageBus 模式；未注入时 outputWatch 恒回 false）。 */
  private outputFileWatcher: BackgroundTaskOutputWatcher | null = null

  constructor(options: BackgroundTaskServiceOptions) {
    this.onTasksChanged = options.onTasksChanged
    this.agentDir = options.piAgentDir ?? getPiAgentDir()
    const dataDir = dirname(this.agentDir)
    this.registrySource = new SessionRegistrySource({
      storeRootDir: getSessionStoreDir(dataDir),
      subagentSessionsDirFor: (sid) => getSessionSubagentSessionsDir(sid, dataDir),
      registryPathFor: (sid) => this.registryPathFor(sid),
    })
    this.deps = {
      isPidAlive: options.deps?.isPidAlive ?? isPidAlive,
      // 默认实现包一层 onFallback 注入：进程组 kill 失败的回退诊断落 console（与原本地实现日志语义等价）
      killProcessTree: options.deps?.killProcessTree ?? ((pid: number) => killProcessTree(pid, processFallbackLog)),
      probeProcessStartTimeMs: options.deps?.probeProcessStartTimeMs ?? probeProcessStartTimeMs,
      watchDir: options.deps?.watchDir ?? ((dir, listener) => fsWatch(dir, { persistent: false }, listener)),
    }
  }

  // ── watched 集合与生命周期（D8③） ────────────────────────────────

  /** session 加入 watched（语义 = 首次 backgroundTask.list RPC；基线签名不触发广播）。 */
  markWatched(sessionId: string): void {
    if (this.watched.has(sessionId)) return
    this.watched.add(sessionId)
    // 基线：调用方刚拉取过全量（list RPC 语义），当前签名即已见状态，不广播
    this.lastSeenSig.set(sessionId, this.registrySource.signatureFor(sessionId))
    this.syncRegistryDirWatchers()
  }

  /** session 移出 watched（挂 session-service removeSessionEntry 汇聚点——接线在 u-runtime-rpc）。 */
  unwatch(sessionId: string): void {
    this.watched.delete(sessionId)
    this.lastSeenSig.delete(sessionId)
    this.syncRegistryDirWatchers()
    // 输出观测订阅随之释放（session 删除 → 关闭该 session 全部 watcher；E14 生命周期）
    for (const [key, sub] of [...this.outputSubscriptions]) {
      if (sub.sessionId !== sessionId) continue
      this.outputSubscriptions.delete(key)
      console.log(`${LOG_TAG} outputWatch release sid=${sanitizeLogValue(sessionId)} taskId=${sanitizeLogValue(sub.taskId)} reason=session-destroyed subscribers=0`)
    }
    this.outputFileWatcher?.unwatchSession(sessionId)
  }

  /** 注入输出文件观测器（组合根后置注入，同 setMessageBus / setConfigService 惯例）。 */
  setOutputFileWatcher(watcher: BackgroundTaskOutputWatcher | undefined): void {
    this.outputFileWatcher = watcher ?? null
  }

  // ── 输出文件观测订阅（realtime-file-refresh E12 / B3 / B5 / B6）──────────

  /**
   * 订阅任务输出文件观测（需求驱动；runtime 侧按 (sessionId, taskId) refCount）：
   * - 首个订阅 → 对 registry 条目的 outputFile 挂 fs.watch（路径零推导，I-13）
   * - 已有订阅 → refCount +1 不新建 watcher；若 watcher 已因 error / 文件被删被拆，
   *   本次订阅边沿重挂（失败 → 拆订阅回 false）
   * - 条目不存在 / 已终态 / 输出文件不可挂载 → watching=false（幂等，不报错、不入表）
   *
   * @returns 本次调用后的观测态（watching）
   */
  outputWatch(sessionId: string, taskId: string): boolean {
    const entry = this.listTasks(sessionId).entries.find((e) => e.taskId === taskId)
    if (!entry || isTerminalBackgroundTaskState(entry.state)) {
      this.releaseOutputSubscription(sessionId, taskId, 'task-terminal')
      console.log(`${LOG_TAG} outputWatch skip sid=${sanitizeLogValue(sessionId)} taskId=${sanitizeLogValue(taskId)} reason=${entry ? 'task-terminal' : 'task-missing'}`)
      return false
    }
    const watcher = this.outputFileWatcher
    if (!watcher) {
      console.log(`${LOG_TAG} outputWatch skip sid=${sanitizeLogValue(sessionId)} taskId=${sanitizeLogValue(taskId)} reason=no-watcher`)
      return false
    }
    const key = outputSubscriptionKey(sessionId, taskId)
    const existing = this.outputSubscriptions.get(key)
    if (existing) {
      existing.count += 1
      if (!watcher.isWatching(sessionId, taskId) && !watcher.watch(sessionId, taskId, existing.outputFile)) {
        // 重挂失败（文件已丢失 / 不可挂）：拆订阅回 watching=false（下次订阅边沿再试）
        this.outputSubscriptions.delete(key)
        console.log(`${LOG_TAG} outputWatch skip sid=${sanitizeLogValue(sessionId)} taskId=${sanitizeLogValue(taskId)} reason=watch-failed`)
        return false
      }
      console.log(`${LOG_TAG} outputWatch subscribe sid=${sanitizeLogValue(sessionId)} taskId=${sanitizeLogValue(taskId)} subscribers=${existing.count}`)
      return true
    }
    if (!watcher.watch(sessionId, taskId, entry.outputFile)) {
      console.log(`${LOG_TAG} outputWatch skip sid=${sanitizeLogValue(sessionId)} taskId=${sanitizeLogValue(taskId)} reason=watch-failed`)
      return false
    }
    this.outputSubscriptions.set(key, { sessionId, taskId, count: 1, outputFile: entry.outputFile })
    console.log(`${LOG_TAG} outputWatch subscribe sid=${sanitizeLogValue(sessionId)} taskId=${sanitizeLogValue(taskId)} subscribers=1`)
    return true
  }

  /**
   * 退订任务输出文件观测：refCount −1，归零才关 watcher。
   * @returns 本次调用后的观测态（watching = 仍有订阅且 watcher 在场）
   */
  outputUnwatch(sessionId: string, taskId: string): boolean {
    const key = outputSubscriptionKey(sessionId, taskId)
    const existing = this.outputSubscriptions.get(key)
    if (!existing) {
      // 幂等：无订阅（任务终态已自动清理 / 重复退订）→ false
      return false
    }
    existing.count -= 1
    if (existing.count > 0) {
      console.log(`${LOG_TAG} outputUnwatch sid=${sanitizeLogValue(sessionId)} taskId=${sanitizeLogValue(taskId)} subscribers=${existing.count}`)
      return this.outputFileWatcher?.isWatching(sessionId, taskId) ?? false
    }
    this.outputSubscriptions.delete(key)
    this.outputFileWatcher?.unwatch(sessionId, taskId)
    console.log(`${LOG_TAG} outputUnwatch sid=${sanitizeLogValue(sessionId)} taskId=${sanitizeLogValue(taskId)} subscribers=0`)
    return false
  }

  /** 订阅清理单点：拆订阅 + 关 watcher + 日志留痕（exit 边沿 / session 删除 / span 死条目共用）。 */
  private releaseOutputSubscription(sessionId: string, taskId: string, reason: string): void {
    const key = outputSubscriptionKey(sessionId, taskId)
    if (!this.outputSubscriptions.delete(key)) return
    this.outputFileWatcher?.unwatch(sessionId, taskId)
    console.log(`${LOG_TAG} outputWatch release sid=${sanitizeLogValue(sessionId)} taskId=${sanitizeLogValue(taskId)} reason=${reason} subscribers=0`)
  }

  /**
   * exit / 终态收尾：checkForChanges 检测到 registry 变化后，对已有输出订阅重读条目——
   * 条目缺失或转终态即释放订阅并关 watcher（B3「任务退出后订阅自动清理」）。
   * 只在存在订阅时读 registry（有界：订阅只在可见 drawer 打开期间存在）。
   */
  private reapTerminalOutputSubscriptions(): void {
    if (this.outputSubscriptions.size === 0) return
    const sessions = new Set<string>()
    for (const sub of this.outputSubscriptions.values()) sessions.add(sub.sessionId)
    for (const sessionId of sessions) {
      let entries: BackgroundTaskRegistryEntry[]
      try {
        entries = this.listTasks(sessionId).entries
      } catch (err) {
        console.warn(`${LOG_TAG} outputWatch reap skipped (registry read failed): sid=${sanitizeLogValue(sessionId)}`, err instanceof Error ? err.message : err)
        continue
      }
      const byId = new Map(entries.map((e) => [e.taskId, e]))
      for (const sub of [...this.outputSubscriptions.values()]) {
        if (sub.sessionId !== sessionId) continue
        const entry = byId.get(sub.taskId)
        if (entry && !isTerminalBackgroundTaskState(entry.state)) continue
        this.releaseOutputSubscription(sessionId, sub.taskId, 'task-ended')
      }
    }
  }

  // ── registry 读（D1） ────────────────────────────────────────────

  /** registry.json 路径（布局推导复用 reaper 提炼导出，禁止两处各写拼接）。 */
  registryPathFor(sessionId: string): string {
    return getSessionRegistryPath(this.agentDir, sessionId)
  }

  /**
   * 读指定 session 的 registry 全量条目。目录/文件不存在（含垃圾 sid）→ 静默空表；
   * 损坏 → 空表 + corrupted:true（.corrupt 隔离，D1/S7 语义）；读失败（权限等）→
   * 上抛（失败语义折叠修复：不折叠成空表）——RPC 读侧由 server 中央 catch 回
   * error envelope（显式失败），广播侧 publishBackgroundTasksUpdate catch 降级跳过
   * 本轮广播。kill 流程的锁内重读同样上抛 → 既有 catch 归 registry-write-failed。
   */
  listTasks(sessionId: string): BackgroundTaskListResult {
    // 主会话 + 其全部 pi 子代理的后台任务合并返回（子代理各写自身 pi sessionId 目录的 registry）
    return this.registrySource.readAggregate(sessionId, (p) => readRegistryEntriesWithStatus(p))
  }

  // ── output tail（D7） ────────────────────────────────────────────

  /**
   * 读任务输出尾部（字节窗口从文件末尾，默认 32KB / 2000 行——output-tail.ts 的
   * runtime 侧口径常量作实参，protocol readOutputTail 无默认值）。条目不存在 /
   * 输出文件不可读 → undefined（u-runtime-rpc 的 output RPC handler 映射 lost 语义）。
   */
  getOutputTail(sessionId: string, taskId: string, maxBytes: number = OUTPUT_TAIL_DEFAULT_MAX_BYTES): OutputTailResult | undefined {
    const entry = this.listTasks(sessionId).entries.find((e) => e.taskId === taskId)
    if (!entry) return undefined
    return readOutputTail(entry.outputFile, { maxBytes, maxLines: OUTPUT_TAIL_MAX_LINES })
  }

  // ── 变更检测（D2：pi 事件 / 自写自检 / registry 目录 fs.watch 共享同一 last-seen 签名） ───────────

  /**
   * 对 watched 集合跑一次完整变更检测：聚合签名（全部归属 registry 文件 mtime+size）变化才
   * 重读+广播。pi 事件钩子（主会话 spawn/exit 事件）、service 自写自检、registry 目录 fs.watch
   * （子代理进程写自身 registry 时主 pi 无事件，靠 fs.watch 事件驱动捕获）三方收敛到本方法，
   * 共享 lastSeenSig 保证同一变化至多广播一次（D2 单广播源）。
   */
  checkForChanges(): void {
    for (const sessionId of this.watched) {
      const sig = this.registrySource.signatureFor(sessionId)
      if (sig === this.lastSeenSig.get(sessionId)) continue
      this.lastSeenSig.set(sessionId, sig)
      // 广播时点文件已完整落盘（tmp+rename 原子性），消费方读到的即最新值
      this.onTasksChanged(sessionId)
    }
    // exit 边沿：registry 变化后清理已转终态任务的输出观测订阅（B3）
    this.reapTerminalOutputSubscriptions()
  }

  /** 同步 registry 相关目录的 fs.watch 集（非递归 + persistent:false；关闭不再被引用的句柄）。 */
  private syncRegistryDirWatchers(): void {
    const targetDirs = new Set<string>()
    for (const sid of this.watched) {
      for (const dir of this.registrySource.candidateWatchDirs(sid)) targetDirs.add(dir)
    }
    for (const [dir, watcher] of [...this.registryDirWatchers]) {
      if (targetDirs.has(dir)) continue
      this.registryDirWatchers.delete(dir)
      try {
        watcher.close()
      } catch {
        // 已关闭句柄 close 幂等容错：继续处理下一个句柄
        continue
      }
    }
    for (const dir of targetDirs) {
      if (this.registryDirWatchers.has(dir)) continue
      try {
        const watcher = this.deps.watchDir(dir, () => this.onRegistryWatchEvent())
        // 被监听目录被删除/卸载时 FSWatcher 会 emit 'error'——无监听会抛未捕获异常炸 runtime 进程
        watcher.on('error', (err: unknown) => {
          if (this.registryDirWatchers.get(dir) !== watcher) return
          this.registryDirWatchers.delete(dir)
          try {
            watcher.close()
          } catch (closeErr) {
            // best-effort：句柄已报错关闭，close 失败不再上抛
            console.debug(`${LOG_TAG} registry dir watch close failed:`, closeErr instanceof Error ? closeErr.message : closeErr)
          }
          console.debug(`${LOG_TAG} registry dir watch closed on error: dir=${sanitizeLogValue(dir)}`, err instanceof Error ? err.message : err)
        })
        this.registryDirWatchers.set(dir, watcher)
      } catch (err) {
        // 目录在 stat 后 watch 前被并发清理（正常竞态）：降级 debug 留痕不 warn，下次事件或切入再补挂
        console.debug(`${LOG_TAG} registry dir watch skipped: dir=${sanitizeLogValue(dir)}`, err instanceof Error ? err.message : err)
      }
    }
  }

  /** 目录 fs.watch 回调：先补齐新出现的子目录 watcher，再按签名判定是否广播（异常不外抛进 OS 回调）。 */
  private onRegistryWatchEvent(): void {
    try {
      this.syncRegistryDirWatchers()
      this.checkForChanges()
    } catch (err) {
      // best-effort 旁路：单次 watch 回调异常不中断后续 OS 监听事件，下次事件自然重算
      console.warn(`${LOG_TAG} registry dir watch handler failed:`, err instanceof Error ? err.message : err)
    }
  }

  /** 清空 watched 状态（service 生命周期终点）。 */
  dispose(): void {
    this.watched.clear()
    this.lastSeenSig.clear()
    for (const watcher of this.registryDirWatchers.values()) {
      try {
        watcher.close()
      } catch {
        // dispose 幂等容错：继续关闭剩余 watcher
        continue
      }
    }
    this.registryDirWatchers.clear()
    for (const sub of this.outputSubscriptions.values()) {
      this.outputFileWatcher?.unwatch(sub.sessionId, sub.taskId)
    }
    this.outputSubscriptions.clear()
  }

  // ── kill 五分支矩阵（D6 表格逐行） ────────────────────────────────

  /**
   * 身份验证两档（D6「身份验证两档」）：① 条目有 pidStartTime → 平台 start-time 严格
   * 比对；② 缺省 → 按需现测（异步 ≤1s 探测）后按 startedAt 秒级降级比对。两档统一经
   * pidStartMatchesRegistered（reaper 复用件）；探测不可得 → unverifiable（分支④），
   * mismatch = pid 复用 → 原进程视为已死（走分支③，不误杀）。
   */
  private async verifyIdentity(entry: BackgroundTaskRegistryEntry): Promise<IdentityVerdict> {
    const probeMs = await this.deps.probeProcessStartTimeMs(entry.pid)
    if (probeMs === undefined) return 'unverifiable'
    const actualSec = Math.floor(probeMs / MS_PER_SECOND)
    return pidStartMatchesRegistered(actualSec, readRegisteredStartSec(entry), entry.startedAt) ? 'verified' : 'mismatch'
  }

  /**
   * 分支③收尾（pid 已死 / pid 复用视为死）：不发 kill 信号；锁内 RMW 写终态——属主活：
   * exited 过渡值（extension exit-collector 随后覆盖为权威值）；属主死：orphaned（对齐
   * reaper 分支③）。实现顺序：判活重查置于锁内重读之后（writeMerged 范式，防 stale
   * 覆盖 exit-collector 新鲜终态）。
   */
  private finalizeDeadEntry(registryPath: string, taskId: string): BackgroundTaskKillResult {
    let outcome: InLockOutcome
    try {
      outcome = withFileLockSync<InLockOutcome>(registryPath, () => {
        const fresh = readRegistryEntriesWithStatus(registryPath).entries.find((e) => e.taskId === taskId)
        // 锁内重读：exit-collector 已写权威终态 → 不覆盖
        if (!fresh || isTerminalBackgroundTaskState(fresh.state)) return { kind: 'already-exited' }
        // 判活重查（锁内重读之后）：死而复生 = 判定基础失效（pid 秒级复用等极端竞态），
        // 宁不杀勿误杀 → 拒绝并提示可重试（重试将走 pid 活路径 + 完整身份验证两档）
        if (this.deps.isPidAlive(fresh.pid)) return { kind: 'identity-unverifiable' }
        try {
          if (this.deps.isPidAlive(fresh.ownerPiPid)) {
            // ③ 属主活：过渡终态（exit-collector 覆盖为权威值；runtime 写先于 exit 收尾属设计允许的串行双写）
            writeExitedTransitionalLocked(registryPath, taskId)
          } else {
            // ③ 属主死：orphaned（对齐 reaper 分支③，锁内版防嵌套取锁）
            writeOrphanedTerminalLocked(registryPath, fresh)
          }
          return { kind: 'already-exited' }
        } catch (err) {
          // ⑤ 终态写失败：条目停留原状态（下次 app 启动 reaper 全量扫描兜底 / 属主活由 exit-collector 收尾）
          console.warn(`${LOG_TAG} dead-entry terminal write failed: taskId=${sanitizeLogValue(taskId)}`, err instanceof Error ? err.message : err)
          return { kind: 'write-failed' }
        }
      })
    } catch (err) {
      // ⑤：锁获取失败（预算耗尽 fail-fast）同归写路径失败，中止 kill
      console.warn(`${LOG_TAG} registry lock failed, aborting dead-entry finalize: taskId=${sanitizeLogValue(taskId)}`, err instanceof Error ? err.message : err)
      return { killed: false, reason: 'registry-write-failed' }
    }
    return this.settleOutcome(registryPath, outcome, undefined)
  }

  /** 锁外收尾：按锁内裁决执行信号/自检并映射结果（写成功路径自触发变更检测——D2 自写自检）。 */
  private settleOutcome(
    registryPath: string,
    outcome: InLockOutcome,
    killPid: number | undefined,
  ): BackgroundTaskKillResult {
    switch (outcome.kind) {
      case 'already-exited':
        // 锁内可能写了过渡/orphaned 终态（③），自写自检即时广播（条目无变化时 mtime 未变不广播）
        this.checkForChanges()
        return { killed: false, reason: 'already-exited' }
      case 'identity-unverifiable':
        return { killed: false, reason: 'identity-unverifiable' }
      case 'write-failed':
        // ⑤：未发信号则不杀；条目停留原状态
        return { killed: false, reason: 'registry-write-failed' }
      case 'signal-killing':
        // ①：killing 已预写（锁内）→ 发信号 → exit-collector 经 ChildProcess exit 事件边沿读回 intent 终态化（reason=killed）
        this.deps.killProcessTree(killPid ?? outcome.fresh.pid)
        this.checkForChanges()
        return { killed: true, reason: 'killed' }
      case 'signal-orphan': {
        // ②：属主已死 → 发信号 → 锁内写 orphaned 终态（本分支即终态，无 exit 收尾依赖）
        this.deps.killProcessTree(killPid ?? outcome.fresh.pid)
        const written = writeOrphanedTerminal(registryPath, outcome.fresh)
        if (!written) {
          // ⑤：已发信号——条目按②既有路径收尾（下次 app 启动 reaper 全量扫描兜底）
          return { killed: false, reason: 'registry-write-failed' }
        }
        this.checkForChanges()
        return { killed: true, reason: 'killed' }
      }
    }
  }

  /**
   * 终止后台任务（D6 完整分支矩阵）。前置：读 registry 条目 → 锁外判活 → 身份验证
   * 两档 → 锁内重读校验 + 判活重查 + 预写/终态写 → 锁外发信号。所有写均走
   * `<registry.json>.lock` RMW（与 extension/reaper 写侧互斥同一把锁）。
   */
  async killTask(sessionId: string, taskId: string): Promise<BackgroundTaskKillResult> {
    const current = this.listTasks(sessionId).entries.find((e) => e.taskId === taskId)
    // 条目不存在 / 已终态（含 registry 损坏被隔离的空表）→ already-exited
    if (!current || isTerminalBackgroundTaskState(current.state)) {
      return { killed: false, reason: 'already-exited' }
    }
    // 条目可能属于子代理 registry：锁内 RMW 必须落在该条目实际所在的 registry 文件上
    const registryPath = this.registrySource.registryPathOfTask(
      sessionId,
      taskId,
      (p) => readRegistryEntriesWithStatus(p),
    )

    // 锁外初判：任务 pid 已死 → 分支③（不发信号）
    if (!this.deps.isPidAlive(current.pid)) {
      return this.finalizeDeadEntry(registryPath, taskId)
    }

    // 身份验证两档（异步 ≤1s 探测，不阻塞事件循环）
    const identity = await this.verifyIdentity(current)
    if (identity === 'unverifiable') {
      // ④：探测不可得 → 拒绝（宁不杀勿误杀），UI 提示可重试
      return { killed: false, reason: 'identity-unverifiable' }
    }
    if (identity === 'mismatch') {
      // pid 已被复用 = 原进程已死 → 视为分支③（不误杀复用 pid 上的无关进程）
      return this.finalizeDeadEntry(registryPath, taskId)
    }

    // pid 活 + 身份通过 → ①/②：锁内重读校验 + 判活重查 + 预写。属主判活同在锁内对
    // fresh 现测（与③收尾同源，消除锁外判活的 stale 窗口——owner 在锁外判活后、锁内
    // 使用前死亡而沿用旧值走①，killing 条目将无人终态化，须等启动期 reaper 兜底）
    let outcome: InLockOutcome
    try {
      outcome = withFileLockSync<InLockOutcome>(registryPath, () => {
        const fresh = readRegistryEntriesWithStatus(registryPath).entries.find((e) => e.taskId === taskId)
        // 锁内重读：exit-collector 竞争已终态化 → 不覆盖
        if (!fresh || isTerminalBackgroundTaskState(fresh.state)) return { kind: 'already-exited' }
        // 任务 pid 判活重查（置于锁内重读之后）：外层判活可能已 stale
        if (!this.deps.isPidAlive(fresh.pid)) {
          // 锁内按③收尾（owner 按 fresh 现测）
          try {
            if (this.deps.isPidAlive(fresh.ownerPiPid)) {
              writeExitedTransitionalLocked(registryPath, taskId)
            } else {
              writeOrphanedTerminalLocked(registryPath, fresh)
            }
            return { kind: 'already-exited' } as const
          } catch (err) {
            console.warn(`${LOG_TAG} in-lock terminal write failed: taskId=${sanitizeLogValue(taskId)}`, err instanceof Error ? err.message : err)
            return { kind: 'write-failed' } as const
          }
        }
        try {
          if (this.deps.isPidAlive(fresh.ownerPiPid)) {
            // ①：属主活 → 锁内预写 killing（仅置 state，不写 reason——契约 reason 仅 exited 语义）
            return writeKillingStateLocked(registryPath, taskId)
              ? ({ kind: 'signal-killing', fresh } as const)
              : ({ kind: 'already-exited' } as const)
          }
          // ②：属主已死 → 信号后锁外写 orphaned 终态（settleOutcome 阶段，本分支即终态）
          return { kind: 'signal-orphan', fresh } as const
        } catch (err) {
          // ⑤：intent 预写失败 → 中止 kill（未发信号则不杀）
          console.warn(`${LOG_TAG} killing pre-write failed: taskId=${sanitizeLogValue(taskId)}`, err instanceof Error ? err.message : err)
          return { kind: 'write-failed' } as const
        }
      })
    } catch (err) {
      // ⑤：锁预算耗尽 fail-fast → 中止 kill，条目停留原状态
      console.warn(`${LOG_TAG} registry lock failed, aborting kill: taskId=${sanitizeLogValue(taskId)}`, err instanceof Error ? err.message : err)
      return { killed: false, reason: 'registry-write-failed' }
    }
    return this.settleOutcome(registryPath, outcome, current.pid)
  }
}
