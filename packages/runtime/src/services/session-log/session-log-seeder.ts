/**
 * 会话日志种子编排（chat-log T-b1，api.md 挂点「冷启动种子」）：
 *
 * 种子时点 = session 激活 / reattach 路径（SessionService.restoreSession facade 成功尾部——
 * 惰性 ensureActive / 手动 session.restore RPC / startup-reattach 三入口经该 facade 收敛）
 * + 已注册活跃 session 的首次 history 兜底懒种子（create / fork 等不经 restore 的激活形态，
 * 由 session-service getHistory 在无种子日志时 await 本入口）。
 *
 * seq 契约：种子段 seq 与 message-bus seqCounter 同一空间（bus.reserveSeq 预留基线，
 * 不另起计数器）。预留必须在「扫描前快照的计数器未被并发推进」这一前提下才成立——
 * 扫描窗口内若有 record 帧抢先取得 seq，种子段的号段会整体晚于那些帧，日志数组的
 * seq 升序不变式被打破（旧内容号段高于新内容）。该形态不修补（ADR-0122 ⑦ 不做自动
 * 修复）：放弃本轮种子、warn 显形，该 session 的 history 继续走 epoch 0 文件直读，
 * 下次激活 / 下次 history 重新种子即收敛。
 *
 * in-flight join：并发 seed 复用同一 Promise（ensureRestored 同款形态）。
 */
import { logger } from '../../infra/logger.js'
import { firstMessageAnchorId, foldSeedEntries } from './fold.js'
import { chatLogConfig } from './config.js'
import type { SessionLogRegistry } from './session-log.js'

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

/** seq 预留 port（message-bus 侧同计数器空间的三个原语）。 */
export interface SeedSeqPort { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  /** 预留 count 个 seq，返回基线（种子段 seq = 基线+1 .. 基线+count）。 */
  reserveSeq(sessionId: string, count: number): number
  /** 当前 seq 计数（不推进）。 */
  currentSeq(sessionId: string): number
}

export interface SessionLogSeederDeps { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  registry: SessionLogRegistry
  scanner: SeedScanPort
  seq: SeedSeqPort
}

export class SessionLogSeeder {
  private readonly inflight = new Map<string, Promise<boolean>>()

  constructor(private readonly deps: SessionLogSeederDeps) {}

  /**
   * 种子一个 session（in-flight join；扫描 → 锚推导 → seq 预留 → registry.seed）。
   * 返回是否种子成功：false = 扫描失败 / 序号空间被并发推进（放弃本轮，history 继续走
   * 文件直读）。不抛——种子失败不是请求失败，是「本次不切日志」的显式降级。
   */
  seed(sessionId: string): Promise<boolean> {
    const pending = this.inflight.get(sessionId)
    if (pending !== undefined) return pending
    const promise = this.doSeed(sessionId).finally(() => {
      if (this.inflight.get(sessionId) === promise) this.inflight.delete(sessionId)
    })
    this.inflight.set(sessionId, promise)
    return promise
  }

  private async doSeed(sessionId: string): Promise<boolean> {
    // 已种子化的日志不重种子：重种子会 epoch+1 整体替换（翻转语义），而 restore 的重复
    // 调用（手动 RPC + 惰性 ensureActive）不是纪元事件。新日志只来自 dispose 后的重建。
    if (this.deps.registry.get(sessionId)?.seeded === true) return true
    const { anchorTurns } = chatLogConfig()
    // 序号空间静默快照（扫描前）：扫描窗口内若有 record 帧抢先取得 seq，种子段号段会整体
    // 晚于那些帧，日志数组的 seq 升序不变式被打破。
    const preScanSeq = this.deps.seq.currentSeq(sessionId)
    let scan: SeedScanResult
    try {
      scan = await this.deps.scanner.readSeedEntries(sessionId, { limitTurns: anchorTurns })
    } catch (e) {
      logger.warn(`[session-log] seed scan failed sid=${sessionId} — history stays file-direct (epoch 0):`, {
        error: e instanceof Error ? e.message : String(e),
      })
      return false
    }
    // 锚推导 = 同一折叠派生（种子窗 fold 的首条消息文件侧身份）
    const anchorEntryId = firstMessageAnchorId(foldSeedEntries(scan.entries))
    const baseSeq = this.deps.seq.reserveSeq(sessionId, scan.entries.length)
    if (baseSeq !== preScanSeq) {
      logger.warn(
        `[session-log] seed aborted — seq space moved during scan sid=${sessionId} ` +
          `(preScan=${preScanSeq} reserved=${baseSeq}); history stays file-direct (epoch 0) until the next seed`,
      )
      return false
    }
    const log = this.deps.registry.seed(sessionId, scan.entries, {
      anchorEntryId,
      baseSeq,
      truncated: scan.truncated,
      loadedTurns: scan.loadedTurns,
      totalTurnsEstimate: scan.totalTurnsEstimate,
    })
    logger.info('[session-log] seeded', {
      sid: sessionId,
      epoch: log.epoch,
      anchorEntryId,
      anchorSeq: log.anchorSeq,
      entries: scan.entries.length,
      truncated: scan.truncated,
    })
    return true
  }
}
