/**
 * Artifact message handler —— 路由 artifact.* 消息（remote-host-parity E5）。
 *
 * 结构对称 file-message-handler：handles 清单 + switch 编译期类型收窄 + 领域逻辑委托
 * ArtifactService。独立成类（不并入 FileMessageHandler）的原因：file-message-handler
 * 的 ctx 绑定 FileService 且 file.* 与 artifact.ticket 的依赖面不同（票据签发需要
 * WS 连接标识做绑定/轮换/撤销索引），独立 handler 让两枝装配面互不牵连。
 *
 * 路由：
 * - artifact.ticket → artifactService.issueTicket → reply 'artifact.ticket:result' {ticket, expiresAt}
 *   错误：ArtifactTicketError → error envelope（code = invalid_session / not_found，
 *   api.md Wire 帧节错误码）；sessionId 透传 details。
 *
 * connectionIdOf：transport 层把 ws 映射为稳定连接标识（server.ts WeakMap 单点分配），
 * service 层只认字符串 id——票据撤销/轮换按它索引，WS 断开时 server.onDisconnect 调
 * artifactService.revokeConnection 同 id 收口。
 */
import type { WebSocket as WsType } from 'ws'
import type { ClientMessage, ClientMessageType } from '@taiji/shared'
import type { MessageHandlerContext } from './message-context.js'
import type { ArtifactService } from '../services/artifact-service.js'
import { ArtifactTicketError } from '../services/artifact-service.js'
import { sendHandlerError } from './handler-utils.js'
/** Artifact handler 的上下文（extends 共享发消息契约 + 领域依赖）。 */
export interface ArtifactHandlerContext extends MessageHandlerContext { // oe-exempt:20261216:framework:handler ctx 注入形态（FileHandlerContext 同款装配模式，单实现常态）
  artifactService: ArtifactService
  /** ws → 稳定连接标识（server.ts 单点分配；票据绑定/轮换/撤销的索引键）。 */
  connectionIdOf(ws: WsType): string
}

export class ArtifactMessageHandler {
  constructor(private ctx: ArtifactHandlerContext) {}

  /** D1: 本 handler 认领的 ClientMessageType 清单。 */
  readonly handles: ClientMessageType[] = ['artifact.ticket']

  async handleArtifactMessage(msg: ClientMessage, ws: WsType): Promise<void> {
    switch (msg.type) {
      case 'artifact.ticket':
        return this.handleTicket(msg as Extract<ClientMessage, { type: 'artifact.ticket' }>, ws)
    }
  }

  private async handleTicket(msg: Extract<ClientMessage, { type: 'artifact.ticket' }>, ws: WsType): Promise<void> {
    const { sessionId } = msg.payload
    try {
      const { ticket, expiresAt } = this.ctx.artifactService.issueTicket(sessionId, this.ctx.connectionIdOf(ws))
      return this.ctx.reply(ws, msg.id, 'artifact.ticket:result', { ticket, expiresAt })
    } catch (e) {
      // matched 分支取 ArtifactTicketError.code（invalid_session / not_found，api.md Wire 帧错误码）；
      // 非预期异常走统一 fallback code 'artifact_failed'。
      return sendHandlerError(this.ctx, ws, ArtifactTicketError, 'artifact_failed', e, msg.id, { sessionId })
    }
  }
}
