/**
 * 会话日志门面（chat-log T-b1）：registry + seeder + 折叠适配器的单一装配点，
 * 对外只暴露 SessionChatLogPort（transport 经 SessionService 消费）。
 *
 * 切源判据（api.md 挂点「快照切 W」）：`snapshot()` 返回 undefined ⟺ 该 session 的日志
 * 未种子化 ⟺ session.history 走文件直读（reply epoch 0，无水位语义）。种子化只发生在
 * session 激活 / reattach 路径与已注册活跃 session 的首次 history（见 SessionLogSeeder）。
 *
 * 原子性（P13）：cutWatermark 与 fold 在同一同步段内完成（无 await 插入），调用方
 * （handler）保证自身也处于最后一个 await 之后的同步段。
 */
import type { ServerMessage, SessionLogRecord } from '@taiji/shared'
import type { SessionChatLogPort, ChatLogSnapshotView, ChatLogDumpView } from '../ports/session-chat-log.js'
import type { SeedScanPort, SeedSeqPort, SeedEpochBroadcastPort } from './session-log-seeder.js'
import type { SessionLogEpochReason } from './session-log.js'
import { SessionLogRegistry } from './session-log.js'
import { SessionLogSeeder } from './session-log-seeder.js'
import { foldLogRecords, materializeInflightMessages, openStartOrder } from './fold.js'

/** 端口面的纪元翻转原因别名（services 层不裸传 infra 类型；值域见 SessionLogEpochReason）。 */
export type EpochFlipReason = SessionLogEpochReason

export interface SessionLogServiceDeps { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  registry?: SessionLogRegistry
  scanner: SeedScanPort
  seq: SeedSeqPort
  /** 纪元翻转公告广播（message-bus 侧；翻转路径才调）。 */
  epochBroadcast?: SeedEpochBroadcastPort
}

export class SessionLogService implements SessionChatLogPort {
  readonly registry: SessionLogRegistry
  private readonly seeder: SessionLogSeeder

  constructor(private readonly deps: SessionLogServiceDeps) {
    this.registry = deps.registry ?? new SessionLogRegistry()
    this.seeder = new SessionLogSeeder({ registry: this.registry, scanner: deps.scanner, seq: deps.seq, epochBroadcast: deps.epochBroadcast })
  }

  snapshot(sessionId: string): ChatLogSnapshotView | undefined {
    const log = this.registry.get(sessionId)
    if (log === undefined || !log.seeded) return undefined
    const cut = log.cutWatermark()
    const meta = log.seedWindowMeta
    const base = foldLogRecords(cut.records, cut.watermark)
    const messages = materializeInflightMessages(base, cut.inflight, openStartOrder(cut.records))
    return {
      epoch: cut.epoch,
      watermark: cut.watermark,
      anchorEntryId: cut.anchorEntryId,
      anchorSeq: cut.anchorSeq,
      truncated: meta.truncated,
      loadedTurns: meta.loadedTurns,
      totalTurnsEstimate: meta.totalTurnsEstimate,
      messages,
      inflight: cut.inflight,
    }
  }

  recordsSince(sessionId: string, fromSeq: number): ServerMessage[] {
    const log = this.registry.get(sessionId)
    if (log === undefined || !log.seeded) return []
    return log.recordsSince(fromSeq)
  }

  dump(sessionId: string): ChatLogDumpView {
    const log = this.registry.get(sessionId)
    if (log === undefined || !log.seeded) {
      return { sessionId, epoch: 0, watermark: 0, anchorEntryId: null, anchorSeq: 0, records: [] }
    }
    const cut = log.cutWatermark()
    const dumped = log.dump()
    const records: SessionLogRecord[] = dumped.records.map((r) => ({
      seq: r.seq,
      epoch: r.epoch,
      kind: r.kind,
      key: r.key,
      payload: r.payload,
    }))
    return {
      sessionId,
      epoch: cut.epoch,
      watermark: cut.watermark,
      anchorEntryId: cut.anchorEntryId,
      anchorSeq: cut.anchorSeq,
      records,
    }
  }

  seed(sessionId: string, flip?: EpochFlipReason): Promise<boolean> {
    return this.seeder.seed(sessionId, flip)
  }

  dispose(sessionId: string): void {
    this.registry.dispose(sessionId)
  }
}
