// src/transport/model-tiers-message-handler.ts
//
// 派发模型档位域 message handler（model-tiers，五消息：session 覆盖表三 RPC + config
// 全局默认表两 RPC）。两类各自挂所属路由表：
// - ModelTiersSessionMessageHandler：SessionMessageHandler case 表（server-routes.ts
//   entriesFrom 展开进中央路由）——带 sid 广播走 ctx.messageBus.publish（payload 带
//   sessionId 的 session 级帧禁 broker.broadcast 哨兵，message-broker.ts:145 同款纪律）。
// - ModelTiersConfigMessageHandler：SettingsMessageHandler routes 表——无 sid 全局帧走
//   ctx.broadcast + nextPushId（retry-rules-config-message-handler.ts 样板）。
//
// 写路径语义（api.md RPC 节）：get → reply 读回终态 view；set 校验失败 sendError
// set_model_tiers_failed（不落盘不广播）；成功 reply + 广播（reply 与广播同形 payload，
// 消费侧以服务端终态校准）。clear = 删会话覆盖文件恢复继承，幂等回读。

import type { WebSocket as WsType } from 'ws'
import type { ClientMessage, ModelTiersView, ServerMessage } from '@taiji/shared'
import type { SessionHandlerContext } from './session-message-handler.js'
import type { SettingsHandlerContext } from './settings-message-handler.js'

import {
  clearSessionModelTiers,
  readGlobalModelTiersView,
  readSessionModelTiersView,
  setGlobalModelTiers,
  setSessionModelTiers,
  type ModelTiersMutation,
} from '../services/model-tiers/model-tiers-store.js'

/** set/clear 失败的统一错误码（api.md 消息面：错误信封 code 词表）。 */
const SET_MODEL_TIERS_FAILED = 'set_model_tiers_failed'

/**
 * bus 缺席显形已警告的 sessionId 集合（warn-once 去重，模块级 Set——run-event-journal
 * warnWf2ReadOnce 同款先例）：同一会话在无 bus 装配下多次 set/clear 只打一条警告，
 * 对齐 publishModelTiers 头注释声明的 warn-once 契约；不同 sessionId 各自首见仍告
 * （定位信息不丢）。仅去重日志，reply / 数据面零影响。
 */
const busMissingWarnedSessionIds = new Set<string>()

/** session 覆盖表三 RPC 的 handler（挂 SessionMessageHandler case 表）。 */
export class ModelTiersSessionMessageHandler {
  constructor(private ctx: SessionHandlerContext) {}

  /** 不匹配返回 void（SessionCaseRoutes 表驱动：key 集合即认领面，查表命中才进本类）。 */
  async handle(
    msg: Extract<ClientMessage, { type: 'session.getModelTiers' | 'session.setModelTiers' | 'session.clearModelTiers' }>,
    ws: WsType,
  ): Promise<void> {
    switch (msg.type) {
      case 'session.getModelTiers': {
        const { sessionId } = msg.payload
        this.ctx.reply(ws, msg.id, 'session.modelTiers', { sessionId, view: readSessionModelTiersView(sessionId) })
        return
      }
      case 'session.setModelTiers': {
        const { sessionId, tiers } = msg.payload
        let mutation: ModelTiersMutation
        try {
          mutation = setSessionModelTiers(sessionId, tiers)
        } catch (err) {
          // 锁冲突 / IO 错误：与校验失败同一信封通道，错误消息含可操作定位。
          this.ctx.sendError(ws, SET_MODEL_TIERS_FAILED, err instanceof Error ? err.message : String(err), msg.id, {
            sessionId,
          })
          return
        }
        if (!mutation.ok) {
          // 校验失败：错误信封逐条列原因；文件零写入、零广播（B7 语义）。
          this.ctx.sendError(ws, SET_MODEL_TIERS_FAILED, mutation.errors.join('；'), msg.id, { sessionId })
          return
        }
        this.ctx.reply(ws, msg.id, 'session.modelTiers', { sessionId, view: mutation.view })
        this.publishModelTiers(sessionId, mutation.view)
        return
      }
      case 'session.clearModelTiers': {
        const { sessionId } = msg.payload
        let view: ModelTiersView
        try {
          view = clearSessionModelTiers(sessionId)
        } catch (err) {
          this.ctx.sendError(ws, SET_MODEL_TIERS_FAILED, err instanceof Error ? err.message : String(err), msg.id, {
            sessionId,
          })
          return
        }
        this.ctx.reply(ws, msg.id, 'session.modelTiers', { sessionId, view })
        this.publishModelTiers(sessionId, view)
        return
      }
    }
  }

  /**
   * session.modelTiers 广播（多视图同步）：payload 带 sessionId 的 session 级帧必须走
   * IMessageBus.publish——broker.broadcast 会触发 sessionId 哨兵告警且不占 seq 不入 ring
   * （server.ts invalidate 先例同款纪律；不登 TOPIC_TABLE 默认 stream，连接期由
   * session.getModelTiers 拉取收敛，ADR-0097）。bus 未注入（最小 mock 装配）时广播
   * 缺席显形 warn-once，reply 不受影响。
   */
  private publishModelTiers(sessionId: string, view: ModelTiersView): void {
    const bus = this.ctx.messageBus
    if (!bus) {
      // warn-once（busMissingWarnedSessionIds 去重）：最小 mock 装配下同一会话只显形一次。
      if (!busMissingWarnedSessionIds.has(sessionId)) {
        busMissingWarnedSessionIds.add(sessionId)
        console.warn(
          `[model-tiers] session.modelTiers broadcast dropped: sessionId=${sessionId} — message bus not wired (expected always-injected by composition root)`,
        )
      }
      return
    }
    const message: ServerMessage<'session.modelTiers'> = {
      type: 'session.modelTiers',
      id: this.ctx.nextPushId(),
      payload: { sessionId, view },
    }
    bus.publish(sessionId, message)
  }
}

/** config 全局默认表两 RPC 的 handler（挂 SettingsMessageHandler routes 表，retry-rules 样板）。 */
export class ModelTiersConfigMessageHandler {
  constructor(private ctx: SettingsHandlerContext) {}

  /** 处理档位域 config.* 消息；不匹配返回 false（由 SettingsMessageHandler 继续路由）。 */
  async handle(msg: ClientMessage, ws: WsType): Promise<boolean> {
    switch (msg.type) {
      case 'config.getModelTiers': {
        this.ctx.reply(ws, msg.id, 'config.modelTiers', { view: readGlobalModelTiersView() })
        return true
      }
      case 'config.setModelTiers': {
        const { tiers } = msg.payload
        let mutation: ModelTiersMutation
        try {
          mutation = setGlobalModelTiers(tiers)
        } catch (err) {
          this.ctx.sendError(ws, SET_MODEL_TIERS_FAILED, err instanceof Error ? err.message : String(err), msg.id)
          return true
        }
        if (!mutation.ok) {
          // 校验失败：错误信封逐条列原因；文件零写入、零广播（B7 语义，与 session 域同形）。
          this.ctx.sendError(ws, SET_MODEL_TIERS_FAILED, mutation.errors.join('；'), msg.id)
          return true
        }
        this.ctx.reply(ws, msg.id, 'config.modelTiers', { view: mutation.view })
        this.ctx.broadcast({
          type: 'config.modelTiers',
          id: this.ctx.nextPushId(),
          payload: { view: mutation.view },
        })
        return true
      }
      default:
        return false
    }
  }
}
