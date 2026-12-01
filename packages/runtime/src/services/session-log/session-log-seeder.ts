/**
 * 会话日志种子编排（chat-log T-b1，api.md 挂点「冷启动种子」）：
 *
 * 种子时点 = session 激活 / reattach 路径的**恢复内核入口**（respawn 的 restore 闭包：
 * lifecycle.restoreSession 之前、onRestoreSuccess 之前——全部恢复入口（惰性 ensureActive /
 * 手动 session.restore RPC / startup-reattach）经 SessionService facade.restoreSession 收敛到
 * 该内核，翻转原因随入口透传：reattach = 'runtime-restart'，其余 = 'restore'）
 * + 已注册活跃 session 的首次 history 兜底懒种子（create / fork 等不经 restore 的激活形态，
 * 由 session-service getHistory 在无种子日志时 await 本入口）+ revokeMessage 成功尾部。
 *
 * 顺序契约（T-f F6，2026-11-30 修订）：① 种子先于恢复成功出口的 notice 发布——崩溃恢复
 * 横幅等恢复窗口内发布的记录才进得了新纪元的日志，随快照与 records 回放可得（旧形态种子挂
 * facade 尾部、惰性恢复绕过 facade → 该路径永不种子，notice 被 recordize 的 no-op 门丢弃）；
 * ② 种子先于 lifecycle 恢复的任何 publish——种子段 seq 与 message-bus seqCounter 同一空间，
 * runtime 重启形态（新进程）的契约是「epoch 记录@1、种子段紧随、records[0].seq === 1」
 * （api.md「epoch 翻转」行），restore 全程的 publish（occupancy / context / pi 启动事件）
 * 必须取更高号；排在其后会把 epoch 记录推到 seq 15 量级（T2 实测）并使翻转信令被重订阅
 * 基线的 seqGate 吞掉。种子读磁盘文件，与 pi 是否已起无依赖，前移不改内容。
 *
 * seq 契约：种子段 seq 与 message-bus seqCounter 同一空间（bus.reserveSeq 预留基线，
 * 不另起计数器）。快照与预留在扫描之后的同一同步段完成（彼此无 await）——扫描窗口内
 * 抢先发布的帧取得低于种子段的 seq，其中 record 类被 recordize 丢弃（日志未建）是既有
 * 接受形态（文件侧事实由种子段从文件读回），日志数组 seq 升序不变式保持。旧形态的
 * 「扫描前快照 + 扫描后对账（不等即放弃本轮）」已随 T-f F6 删除：恢复路径的种子与
 * 恢复自身的尾部发布结构性并发，对账恒误判会使恢复路径永不种子。
 *
 * in-flight join：并发同参 seed 复用同一 Promise；不同 flip 排队，并在前次种子完成后用同一扫描产物执行自己的翻转。
 */
import { logger } from '../../infra/logger.js'
import { firstMessageAnchorId, foldSeedEntries } from './fold.js'
import { flipWritesEpochRecord } from './session-log.js'
import { chatLogConfig } from './config.js'
import type { SessionLogEpochReason, SessionLogRegistry } from './session-log.js'

/** 种子扫描产物（history-reader 同窗读出的透传；entries = 活跃路径文件 entry）。 */
export interface SeedScanResult { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  entries: readonly unknown[]
  truncated: boolean
  loadedTurns: number
  totalTurnsEstimate: number
}

/** 扫描 port（history-reader 同窗读出注入；宽入参避免 services 直引 infra/pi 协议类型）。 */
export interface SeedScanPort { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  readSeedEntries(sessionId: string, query?: { limitTurns?: number; maxBytes?: number }): Promise<SeedScanResult>
}

/**
 * seq 预留 port（message-bus 侧同计数器空间的唯一原语）。
 *
 * 只留 reserveSeq：种子段号段在扫描之后的同步段一次取定（T-f F6）——「扫描前快照 + 扫描后
 * 对账」的旧形态需要 currentSeq 观测窗口内是否被推进，随对账删除一并退役（窗口帧取得低于
 * 种子段的 seq，record 类被 recordize 丢弃是既有接受形态，文件侧事实由种子段读回）。
 */
export interface SeedSeqPort { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  /** 预留 count 个 seq，返回基线（种子段 seq = 基线+1 .. 基线+count）。 */
  reserveSeq(sessionId: string, count: number): number
}

/**
 * 纪元翻转公告广播 port（message-bus 侧）：把 flipAndSeed 写入日志的 epoch 记录帧送出入站
 * 批——只广播，不分配 seq、不重复入日志（publish 会二次记录化，见 MessageBus
 * .broadcastChatLogRecord 注释）。
 */
export interface SeedEpochBroadcastPort { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  broadcastEpochFrame(sessionId: string): void
}

export interface SessionLogSeederDeps { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  registry: SessionLogRegistry
  scanner: SeedScanPort
  seq: SeedSeqPort
  /** 纪元翻转公告广播（翻转路径才调；未注入 = 只翻日志不广播，消费方靠快照 epoch 变化收敛）。 */
  epochBroadcast?: SeedEpochBroadcastPort
}

export class SessionLogSeeder {
  private readonly inflight = new Map<string, { flip: SessionLogEpochReason | undefined; promise: Promise<boolean>; scan?: SeedScanResult }>()

  constructor(private readonly deps: SessionLogSeederDeps) {}

  /**
   * 种子一个 session（in-flight join；扫描 → 锚推导 → seq 预留 → registry.seed）。
   * 返回是否种子成功：false = 扫描失败 / 序号空间被并发推进（放弃本轮，history 继续走
   * 文件直读）。不抛——种子失败不是请求失败，是「本次不切日志」的显式降级。
   *
   * flip（T-b2）：传入纪元翻转原因时走「旧日志整体废弃 + 重种子 + epoch+1 + 广播 epoch
   * 记录帧」路径（restore / reattach / revoke 三触发点，api.md 挂点「epoch 翻转」）；
   * 未种子化的 session 无旧纪元可废弃，'restore' / 'revoke' 退化为普通首种子（epoch 1，
   * 无 epoch 记录），'runtime-restart' 仍写 epoch 记录（消费方投影来自旧进程，判据见
   * flipWritesEpochRecord 注释）。
   */
  seed(sessionId: string, flip?: SessionLogEpochReason): Promise<boolean> {
    const pending = this.inflight.get(sessionId)
    if (pending !== undefined) {
      if (flip === undefined || flip === pending.flip) return pending.promise
      const promise = pending.promise.then((ok) => {
        if (!ok || pending.scan === undefined) return false
        return this.seedScanned(sessionId, flip, pending.scan, true, firstMessageAnchorId(foldSeedEntries(pending.scan.entries)))
      })
      const queued = {
        flip,
        promise,
        get scan() { return pending.scan },
      }
      this.inflight.set(sessionId, queued)
      void promise.finally(() => {
        if (this.inflight.get(sessionId) === queued) this.inflight.delete(sessionId)
      })
      return promise
    }
    const entry: { flip: SessionLogEpochReason | undefined; promise: Promise<boolean>; scan?: SeedScanResult } = { flip, promise: Promise.resolve(false) }
    entry.promise = this.doSeed(sessionId, flip, entry).finally(() => {
      if (this.inflight.get(sessionId) === entry) this.inflight.delete(sessionId)
    })
    this.inflight.set(sessionId, entry)
    return entry.promise
  }

  private async doSeed(sessionId: string, flip: SessionLogEpochReason | undefined, entry: { scan?: SeedScanResult }): Promise<boolean> {
    const seeded = this.deps.registry.get(sessionId)?.seeded === true
    if (seeded && flip === undefined) return true
    const { anchorTurns } = chatLogConfig()
    let scan: SeedScanResult
    let anchorEntryId: string | null
    try {
      scan = await this.deps.scanner.readSeedEntries(sessionId, { limitTurns: anchorTurns })
      anchorEntryId = firstMessageAnchorId(foldSeedEntries(scan.entries))
    } catch (e) {
      logger.warn(`[session-log] seed scan/fold failed sid=${sessionId} — history stays file-direct (epoch 0):`, {
        error: e instanceof Error ? e.message : String(e),
      })
      return false
    }
    entry.scan = scan
    return this.seedScanned(sessionId, flip, scan, seeded, anchorEntryId)
  }

  private seedScanned(sessionId: string, flip: SessionLogEpochReason | undefined, scan: SeedScanResult, seeded: boolean, anchorEntryId: string | null): boolean {
    return this.commitSeed(sessionId, flip, scan, seeded, anchorEntryId)
  }

  private commitSeed(sessionId: string, flip: SessionLogEpochReason | undefined, scan: SeedScanResult, seeded: boolean, anchorEntryId: string | null): boolean {
    // 翻转：epoch 记录占种子号段首位的 1 个 seq（预留在种子段之前，回放顺序 = 翻转公告先于投影）。
    // 判据 = flipWritesEpochRecord（session-log.ts 单一定义）：已种子化的重恢复恒写；未种子化时
    // 仅 'runtime-restart' 写（新进程的消费方投影来自旧进程，epoch 1 可能与陈旧本地纪元相等，
    // 翻转信令必须产出——T2 形态 ① 重连后对话不更新的根因）。
    const writesEpochRecord = flipWritesEpochRecord(seeded, flip)
    // 序号快照与预留在**同一同步段**（扫描之后、彼此之间无 await 插入）：扫描窗口内抢先发布的
    // 帧（pi 启动事件 / RPC 回执等——恢复路径的常态）取得**低于**种子段的 seq；其中 record 类
    // 在「日志未建」窗口被 recordize 丢弃是既有接受形态（其文件侧事实由种子段从文件读回，
    // t1-rootcause §2 Q1 次生缺口：均为 reducer no-op），种子段整体高于它们、日志数组 seq
    // 升序不变式保持。
    // [T-f F6] 旧形态把快照取在扫描前、扫描后再对账（不等即放弃本轮）：恢复成功尾部的种子与
    // 恢复自身的尾部发布（spawn 后的 get_state / 启动 entry 等）结构性并发，对账恒误判 →
    // 恢复路径永不种子 → 恢复窗口内的 notice 记录被 recordize 的 no-op 门丢弃（T2 段 3.5 红的
    // 根因）。快照后移使「扫描 → 写日志」之间不存在可插入帧的 await，对账失去存在理由，故删除
    // （序号空间仍由 reserveSeq 同一计数器空间保证，见 SeedSeqPort 注释）。
    const epochSeq = writesEpochRecord ? this.deps.seq.reserveSeq(sessionId, 1) + 1 : 0
    const baseSeq = this.deps.seq.reserveSeq(sessionId, scan.entries.length)
    const log = flip !== undefined
      ? this.deps.registry.flipAndSeed(sessionId, scan.entries, {
        anchorEntryId,
        baseSeq,
        truncated: scan.truncated,
        loadedTurns: scan.loadedTurns,
        totalTurnsEstimate: scan.totalTurnsEstimate,
      }, flip, epochSeq)
      : this.deps.registry.seed(sessionId, scan.entries, {
        anchorEntryId,
        baseSeq,
        truncated: scan.truncated,
        loadedTurns: scan.loadedTurns,
        totalTurnsEstimate: scan.totalTurnsEstimate,
      })
    // 翻转公告广播（记录已随 flipAndSeed 入日志，此处只送出入站批；消费方据此丢弃本地
    // 投影等待随后的快照整体替换）。广播失败不影响种子结果——快照 epoch 变化同样收敛。
    // 判据同 epochSeq 预留（写了 epoch 记录才广播；未种子化的普通首种子无公告可发）。
    if (writesEpochRecord) this.deps.epochBroadcast?.broadcastEpochFrame(sessionId)
    logger.info('[session-log] seeded', {
      sid: sessionId,
      epoch: log.epoch,
      anchorEntryId,
      anchorSeq: log.anchorSeq,
      entries: scan.entries.length,
      truncated: scan.truncated,
      // 写了 epoch 记录才带 epochFlip（含新进程首种子的 runtime-restart 翻转——消费方投影
      // 来自旧进程，判据见 flipWritesEpochRecord 注释）。
      ...(writesEpochRecord && flip !== undefined ? { epochFlip: flip } : {}),
    })
    return true
  }
}
