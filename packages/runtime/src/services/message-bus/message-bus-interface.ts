/**
 * MessageBus 窄接口（从 message-bus.ts 抽取——总线本体保持实现职责，接口是消费侧契约）。
 *
 * 存在理由：services / transport 层的 bus 消费方（dispatcher / handler / lifecycle 编排）
 * 只依赖本接口，不依赖 MessageBus 实现类；抽取后总线本体的 max-lines 预算也让给实现细节。
 */
import type { ServerMessage } from '@taiji/shared'
import type { SessionLogRecordKind } from '../session-log/session-log.js'
import type { BusClient } from './types.js'

/**
 * IMessageBus —— session 级发布抽象（wave:perf-w09，02 文档 D1-2 / ADR-0055 7d 接口收敛）。
 *
 * 与 IMessageBroker 构成两个正交的发布通道（「同一发布抽象」的对偶面）：
 * - IMessageBus.publish(sessionId, msg)：**定向**通道——seq/ring/snapshot + 只推订阅该 sid 的连接。
 *   所有 session 级 push 型消息（payload 带 sessionId）的唯一出口。
 * - IMessageBroker.broadcast(msg)：**全局**通道——盲推所有连接，只服务无 sessionId 的全局消息
 *   （config.*、app.info、plugin:crashed 等，见 02 文档 D5-1 排除清单）。
 *
 * 消费方（SessionService / MessageDispatcher / PluginService / handlers）依赖本接口而非
 * MessageBus 具体类，与 IMessageBroker 的注入模式对齐。
 */
export interface IMessageBus { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  /** 发布 session 级消息（topic 三分类分流，见实现注释）。 */
  publish(sessionId: string, message: ServerMessage): void
  /** 订阅 session（返回 ring/state 快照 + lastSeq，gap 判定在 handler）。 */
  subscribe(sessionId: string, ws: BusClient): { snapshot: ServerMessage[]; stateSnapshot: ServerMessage[]; lastSeq: number }
  /** 取消单个 session 订阅（幂等）。 */
  unsubscribe(sessionId: string, ws: BusClient): void
  /** 取消该 ws 的所有 session 订阅（连接断开时调用，幂等）。 */
  unsubscribeAll(ws: BusClient): void
  /** 清除整个 session 状态（session 销毁时调用，幂等）。 */
  clearSession(sessionId: string): void
  /**
   * 永久删除回收（幂等）：丢弃该 session 的 seq 高水位登记——session id 不再复用
   * （真删除）时调用；同 id 会重建的销毁（pi 崩溃 / forceQuit / restore 清场 / 归档）
   * 必须走 clearSession 保留高水位（两种销毁语义的区分见实现注释）。
   */
  forgetSession(sessionId: string): void
  /**
   * chat-log 记录追加（只入日志、无 live 帧；T-b2，api.md 记录种类登记表 `entry` 行）。
   *
   * 可选成员：未装配会话日志的 bus 实现（测试替身 / 无 registry 装配）不提供即 no-op——
   * 与 `sessionLogRegistry` 注入槽同取向（registry 缺省 = 该 bus 无记录化能力）。
   */
  appendChatLogRecord?(sessionId: string, record: { kind: SessionLogRecordKind; key: string; payload: unknown }): void
  /**
   * 广播一条已在日志中的记录帧（T-b2 纪元翻转公告）。可选成员，理由同 appendChatLogRecord。
   */
  broadcastChatLogRecord?(sessionId: string, frame: ServerMessage): void
  /**
   * [chat-log perf-batch] body.subscribe：登记该连接的思考正文订阅（此后 `message.delta_batch`
   * 携带该块 delta；未订阅的连接只收 text delta + progress）。可选成员，理由同
   * appendChatLogRecord（未装配 delta 合并器的 bus 实现不提供即 no-op）。
   */
  subscribeBody?(sessionId: string, ws: BusClient, key: string, contentIndex: number): void
  /**
   * [chat-log conflation-ack] 消费方回水位（`client.ack`，api.md「命令」节）：出站合并层据此
   * 只释放该连接的扣留批；省略 client 仅用于 legacy session 级调用。可选成员，理由同
   * appendChatLogRecord（未装配 delta 合并器的 bus 实现不提供即 no-op）。
   */
  acknowledge?(sessionId: string, watermark: number, client?: BusClient): void
  /** 订阅建立时初始化该连接的背压基线（subscribe reply 的记录边界）。 */
  registerSubscriber?(sessionId: string, client: BusClient, watermark: number): void
}
