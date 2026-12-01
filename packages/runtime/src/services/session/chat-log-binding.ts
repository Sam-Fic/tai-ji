/**
 * chat-log 会话日志装配绑定（T-b1；从 SessionService 门面抽取——Facade 已贴 max-lines 软上限，
 * 本协作者自包含「service 生命周期 + 端口暴露 + 种子 / 销毁转发」三职责）。
 *
 * 形态：晚绑定（组合根 `setChatLog` 调 `bind`）——registry 与 seq port 的所有权在组合根
 * （message-bus 同一 seqCounter 空间的预留原语），扫描 port 由 Facade 以 historyReader 绑定。
 * 未绑定时全部能力按「无日志」降级：history 走文件直读、发布不记录化、销毁不清理。
 */
import { SessionLogService } from '../session-log/session-log-service.js'
import type { SessionLogEpochReason, SessionLogRegistry } from '../session-log/session-log.js'
import type { SeedEpochBroadcastPort, SeedSeqPort } from '../session-log/session-log-seeder.js'
import type { SessionChatLogPort } from '../ports/session-chat-log.js'
import type { TailReaderRegistry } from './tail-reader-registry.js'

export { readActivePiEntries } from './session-pi-entries.js'

/** 种子扫描 port（history-reader 同窗读链；宽入参避免 services 直引 infra/pi 协议类型）。 */
export interface ChatLogSeedScanPort { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  readSeedEntries(sessionId: string, query?: { limitTurns?: number; maxBytes?: number }): Promise<{
    entries: readonly unknown[]
    truncated: boolean
    loadedTurns: number
    totalTurnsEstimate: number
  }>
}

export interface ChatLogBindingDeps { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  registry?: SessionLogRegistry
  seq: SeedSeqPort
  scanner: ChatLogSeedScanPort
  /** 纪元翻转公告广播（message-bus 侧；翻转路径才调）。 */
  epochBroadcast?: SeedEpochBroadcastPort
  tailReaders?: TailReaderRegistry
}

export class SessionChatLogBinding {
  private service: SessionLogService | null = null

  /** 组合根装配入口（server.start 前调用一次）。 */
  bind(deps: ChatLogBindingDeps): void {
    this.service = new SessionLogService(deps)
  }

  /** transport handler 消费的窄端口（未绑定 = undefined）。 */
  get port(): SessionChatLogPort | undefined {
    return this.service ?? undefined
  }

  /** 种子一个 session（已种子化则 no-op；失败返 false，调用方按文件直读降级）。 */
  seed(sessionId: string, flip?: SessionLogEpochReason): Promise<boolean> | undefined {
    return this.service?.seed(sessionId, flip)
  }

  /** 会话销毁清理（entry-removal 汇聚链挂点；幂等）。 */
  dispose(sessionId: string): void {
    this.service?.dispose(sessionId)
  }
}
