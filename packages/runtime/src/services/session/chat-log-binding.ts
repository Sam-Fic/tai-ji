/**
 * chat-log 尾读器装配绑定（从 SessionService 门面抽取——Facade 已贴 max-lines 软上限，
 * 本协作者自包含「service 生命周期 + 端口暴露 + 尾读状态建立 / 销毁转发」职责）。
 *
 * 形态：晚绑定（组合根 `setChatLog` 调 `bind`）——尾读器注册表的所有权在组合根
 * （resolveFile / send / pushSnapshot 依赖 messageBus 与 sessionService）。
 * 未绑定时全部能力按「无日志」降级：history 走文件直读、销毁不清理。
 */
import { FileLogService } from './file-log-service.js'
import type { TailReaderRegistry } from './tail-reader-registry.js'
import type { SessionChatLogPort } from '../ports/session-chat-log.js'
import type { ServerMessage } from '@taiji/shared'

export { readActivePiEntries } from './session-pi-entries.js'

export interface ChatLogBindingDeps {
  tailReaders: TailReaderRegistry
  /**
   * pi 叶子读（活跃路径核对的 Entry not found 回退与锚回填用）：仅活跃 session 有 pi
   * 进程；缺省 = 核对 no-op（组合根保证注入，缺省仅出现在测试构造点）。
   */
  getPiEntries?: (sessionId: string, since?: string) => Promise<{ entries: unknown[]; leafId: string | null } | undefined>
  /** 核对判定为导航时重建快照的广播出口（组合根绑 messageBus.publish）。 */
  publish?: (sessionId: string, frame: ServerMessage) => void
  /** 核对门：会话仍有活跃 pi client（组合根绑 SessionService.hasActiveSession）。 */
  isActiveSession?: (sessionId: string) => boolean
}

export class SessionChatLogBinding {
  private service: FileLogService | null = null

  /** 组合根装配入口（server.start 前调用一次）。 */
  bind(deps: ChatLogBindingDeps): void {
    this.service = new FileLogService(deps)
  }

  /** transport handler 消费的窄端口（未绑定 = undefined）。 */
  get port(): SessionChatLogPort | undefined {
    return this.service ?? undefined
  }

  /** 尾读状态建立（惰性；已建立 = no-op）。getHistory 兜底入口消费。 */
  ensure(sessionId: string): void {
    this.service?.ensure(sessionId)
  }

  /** 会话销毁清理（entry-removal 汇聚链挂点；幂等）。 */
  dispose(sessionId: string): void {
    this.service?.dispose(sessionId)
  }
}
