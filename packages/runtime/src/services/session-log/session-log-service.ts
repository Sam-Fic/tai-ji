/**
 * 会话日志门面（chat-log T-b1）：registry + seeder + 折叠适配器的单一装配点，
 * 对外只暴露 SessionChatLogPort（transport 经 SessionService 消费）。
 *
 * 切源判据（api.md 挂点「快照切 W」）：装配尾读器后快照恒从文件与尾读状态生成；
 * 未装配尾读器时，`snapshot()` 返回 undefined ⟺ registry 未种子化，history 走文件直读。
 * 种子只发生在 session 激活 / reattach 与已注册活跃会话的首次 history（见 SessionLogSeeder）。
 *
 * 原子性（P13）：cutWatermark 与 fold 在同一同步段内完成（无 await 插入），调用方
 * （handler）保证自身也处于最后一个 await 之后的同步段。
 */
import { CHAT_LOG_SNAPSHOT_NOTICES_BUDGET_BYTES, type ServerMessage, type SessionLogRecord } from '@taiji/shared'
import type { SessionChatLogPort, ChatLogSnapshotView, ChatLogDumpView, ChatLogSnapshotQuery } from '../ports/session-chat-log.js'
import type { SeedScanPort, SeedSeqPort, SeedEpochBroadcastPort } from './session-log-seeder.js'
import type { SessionLogEpochReason } from './session-log.js'
import { SessionLogRegistry } from './session-log.js'
import { SessionLogSeeder } from './session-log-seeder.js'
import { foldLogRecords, firstMessageAnchorId, materializeInflightMessages, openStartOrder } from './fold.js'
import { selectSnapshotNotices } from './snapshot-notices.js'
import type { TailReaderSnapshot } from '../session/tail-reader.js'
import type { TailReaderRegistry } from '../session/tail-reader-registry.js'

export function buildTailReaderSnapshotView(cut: TailReaderSnapshot, epoch?: number): ChatLogSnapshotView {
  const selectedNotices = selectSnapshotNotices(cut.notices, CHAT_LOG_SNAPSHOT_NOTICES_BUDGET_BYTES)
  return {
    ...cut,
    epoch,
    anchorEntryId: null,
    anchorSeq: 0,
    notices: selectedNotices.notices,
    noticeDiagnostics: {
      droppedCount: selectedNotices.droppedCount,
      droppedBytes: selectedNotices.droppedBytes,
      budgetBytes: selectedNotices.budgetBytes,
    },
    fileChanges: cut.fileChanges,
  }
}

/** 端口面的纪元翻转原因别名（services 层不裸传 infra 类型；值域见 SessionLogEpochReason）。 */
export type EpochFlipReason = SessionLogEpochReason

export interface SessionLogServiceDeps { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  registry?: SessionLogRegistry
  scanner: SeedScanPort
  seq: SeedSeqPort
  /** 纪元翻转公告广播（message-bus 侧；翻转路径才调）。 */
  epochBroadcast?: SeedEpochBroadcastPort
  /** 文件即日志尾读器；装配后快照与回放改走文件序号。 */
  tailReaders?: TailReaderRegistry
}

export class SessionLogService implements SessionChatLogPort {
  readonly registry: SessionLogRegistry
  private readonly seeder: SessionLogSeeder

  constructor(private readonly deps: SessionLogServiceDeps) {
    this.registry = deps.registry ?? new SessionLogRegistry()
    this.seeder = new SessionLogSeeder({ registry: this.registry, scanner: deps.scanner, seq: deps.seq, epochBroadcast: deps.epochBroadcast })
  }

  snapshot(sessionId: string, query?: ChatLogSnapshotQuery): ChatLogSnapshotView | undefined {
    const tailReader = this.deps.tailReaders?.ensure(sessionId)
    if (tailReader !== undefined) {
      const cut = tailReader.snapshot(query)
      const log = this.registry.get(sessionId)
      return buildTailReaderSnapshotView(cut, log?.epoch)
    }
    const log = this.registry.get(sessionId)
    if (log === undefined || !log.seeded) return undefined
    const cut = log.cutWatermark()
    const meta = log.seedWindowMeta
    const base = foldLogRecords(cut.records, cut.watermark)
    const messages = materializeInflightMessages(base, cut.inflight, openStartOrder(cut.records))
    // notice 记录段（T-f F7）：notice 不产 entry（fold 只折叠 entry 体），快照整体替换会抹掉
    // 投影里的提示行——切快照时按 seq ≤ W 原样带出（notice 是权威全量体种类，其 seq 恒 ≤ W），
    // 消费方在替换后按序重投影（core applySnapshot → notice-record 单源投影）。驻留记录恒按
    // seq 升序，过滤不改变次序。
    const noticeRecords = cut.records
      .filter((r) => r.kind === 'notice' && r.seq <= cut.watermark)
      .map((r) => ({ seq: r.seq, epoch: r.epoch, kind: r.kind, key: r.key, payload: r.payload }))
    const selectedNotices = selectSnapshotNotices(noticeRecords, CHAT_LOG_SNAPSHOT_NOTICES_BUDGET_BYTES)
    if (selectedNotices.droppedCount > 0) {
      console.warn('[chat-log] snapshot notices trimmed to byte budget', {
        sessionId,
        droppedCount: selectedNotices.droppedCount,
        droppedBytes: selectedNotices.droppedBytes,
        budgetBytes: selectedNotices.budgetBytes,
      })
    }
    // file_changes 记录段（T-i R3）：与 notices 同构同判据（seq ≤ W、权威全量体种类），
    // 供消费方在整体替换后重放——否则变更集卡在切回 / 重连后永久丢失（记录派生态无 entry 承载）。
    const fileChanges = cut.records
      .filter((r) => r.kind === 'file_changes' && r.seq <= cut.watermark)
      .map((r) => ({ seq: r.seq, epoch: r.epoch, kind: r.kind, key: r.key, payload: r.payload }))
    // 空种子补锚（docs/chat-log/api.md「冷启动种子」降级条款）：种子时点早于 pi 首次落盘
    // （首条 user/assistant 消息前文件不存在）→ 空种子，登记的 anchorEntryId 恒 null。锚的
    // 定义本就是「快照首条消息的文件侧身份」，种子时没的可由切快照时补派生——同一纯函数
    // （firstMessageAnchorId）的另一求值点，零状态改动、不动在飞态、不改 anchorSeq。
    // 派生结果为空种子窗口内首条消息的身份：命中本地分区首条时 anchorIdx=0 → 规则④
    // splice=false，与补锚前逐字等价；命中更早已加载页时前缀保留不再丢页。
    const anchorEntryId = cut.anchorEntryId ?? firstMessageAnchorId(base)
    return {
      epoch: cut.epoch,
      watermark: cut.watermark,
      anchorEntryId,
      anchorSeq: cut.anchorSeq,
      truncated: meta.truncated,
      loadedTurns: meta.loadedTurns,
      totalTurnsEstimate: meta.totalTurnsEstimate,
      messages,
      inflight: cut.inflight,
      notices: selectedNotices.notices,
      noticeDiagnostics: {
        droppedCount: selectedNotices.droppedCount,
        droppedBytes: selectedNotices.droppedBytes,
        budgetBytes: selectedNotices.budgetBytes,
      },
      fileChanges,
    }
  }

  entriesSince(sessionId: string, fromOrdinal: number) {
    return this.deps.tailReaders?.get(sessionId)?.entriesSince(fromOrdinal) ?? []
  }

  entryOrdinals(sessionId: string): ReadonlyMap<string, number> {
    return this.deps.tailReaders?.get(sessionId)?.entryOrdinals() ?? new Map<string, number>()
  }

  watermark(sessionId: string): number | undefined {
    return this.deps.tailReaders?.get(sessionId)?.watermark
  }

  hasTailState(sessionId: string): boolean {
    const reader = this.deps.tailReaders?.get(sessionId)
    if (reader !== undefined) return reader.hasTailState()
    return (this.registry.get(sessionId)?.epoch ?? 0) > 0
  }

  pathVersion(sessionId: string) {
    return this.deps.tailReaders?.get(sessionId)?.pathVersion
  }

  bumpPathVersion(sessionId: string): void {
    this.deps.tailReaders?.bumpPathVersion(sessionId)
  }

  lastPiEntryId(sessionId: string): string | undefined {
    return this.deps.tailReaders?.get(sessionId)?.lastConfirmedPiEntryId
  }

  notePiEntryId(sessionId: string, entryId: string): void {
    this.deps.tailReaders?.get(sessionId)?.notePiEntryId(entryId)
  }

  recordsSince(sessionId: string, fromSeq: number): ServerMessage[] {
    const log = this.registry.get(sessionId)
    if (log === undefined || !log.seeded) return []
    return log.recordsSince(fromSeq)
  }

  /**
   * 按需拉取某块正文（chat-log perf-batch 枝 P4，api.md「命令」节 `body.subscribe`）。
   *
   * 读侧 = InflightTracker 的 W 时刻在飞块全量体（`message.text_delta` / `message.thinking_delta`
   * 观测的累积；`block_end` 记录落位后保留至 `message_end` 才清）。返回 undefined = 无日志 /
   * 块不在场（已闭合且消息已定稿）——调用方按 `closed` 语义回。
   */
  blockText(sessionId: string, key: string, contentIndex: number): { type: 'text' | 'thinking'; text: string; closed: boolean } | undefined {
    const tailBlock = this.deps.tailReaders?.get(sessionId)?.blockText(key, contentIndex)
    if (tailBlock !== undefined) return tailBlock
    const log = this.registry.get(sessionId)
    if (log === undefined) return undefined
    return log.blockText(key, contentIndex)
  }

  dump(sessionId: string, sinceOrdinal?: number): ChatLogDumpView {
    const tailReader = this.deps.tailReaders?.ensure(sessionId)
    if (tailReader !== undefined) {
      const dumped = tailReader.dump(sinceOrdinal)
      const log = this.registry.get(sessionId)
      const records = log?.recordsSnapshot ?? []
      return {
        sessionId,
        ...dumped,
        epoch: log?.epoch,
        anchorEntryId: null,
        anchorSeq: 0,
        records: records.map((record) => ({
          seq: record.seq,
          epoch: record.epoch,
          kind: record.kind,
          key: record.key,
          payload: record.payload,
        })),
        notices: dumped.notices,
        fileChanges: dumped.fileChanges,
      }
    }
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
    if (flip !== undefined) this.deps.tailReaders?.bumpPathVersion(sessionId)
    else this.deps.tailReaders?.ensure(sessionId)
    return this.seeder.seed(sessionId, flip)
  }

  dispose(sessionId: string): void {
    this.registry.dispose(sessionId)
    this.deps.tailReaders?.dispose(sessionId)
  }
}
