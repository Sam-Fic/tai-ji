/**
 * delta 同拍合并器的 bus 侧装配（chat-log perf-batch 枝，从 message-bus.ts 抽取）。
 *
 * 存在理由：message-bus.ts 有 max-lines 预算，而 delta 合批 / body 订阅过滤是一族自包含的
 * 关注点（合并器 + 出站分化 + 订阅簿记）。本类持合并器实例并把 bus 的窄能力接给它，总线本体
 * 只留三个委托点（publish 的 delta 分支 / flushBefore / clearSession 的 dispose）。
 *
 * 零定时器：本类不新增任何调度原语，节拍只有 DeltaBatchCoalescer 的 queueMicrotask。
 */
import type { ServerMessage } from '@taiji/shared'
import type { SessionLogRegistry } from '../session-log/session-log.js'
import { chatLogConfig, type ChatLogDeltaMode } from '../session-log/config.js'
import type { BusClient } from './types.js'
import type { SessionBusState } from './types.js'
import { DeltaBatchCoalescer, toPendingDelta } from './delta-batch-coalescer.js'

/** 总线侧窄能力（本类不持 MessageBus 本体，避免把 god object 传进来）。 */
export interface DeltaBatchBusHost { // oe-exempt:20261130:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  /** per-session 总线状态表（订阅者集合的读源）。 */
  sessions: Map<string, SessionBusState>
  /** 走既有出站批与广播段（序列化一次 + 逐订阅者 send）。 */
  broadcastLoggedRecord(sessionId: string, frame: ServerMessage): void
  /** 广播段原语（payload 可为按连接挑帧的函数——见 message-bus.broadcastText）。 */
  broadcastText(
    sessionId: string,
    messageType: string,
    topic: 'stream' | 'transient',
    startedAt: number,
    subscribers: ReadonlySet<BusClient>,
    payload: string | ((ws: BusClient) => string),
  ): void
  /** 在飞观测（chatLogSink.recordize 的 transient 分支）。 */
  recordize(sessionId: string, frame: ServerMessage): void
  /** 该 session 当前的 chat-log 纪元（未种子化 = 0）。 */
  epochOf(sessionId: string): number
}

export class DeltaBatchBusAdapter {
  /** delta 通道形态（启动读取一次；缺省 batch）。 */
  readonly mode: ChatLogDeltaMode
  readonly coalescer: DeltaBatchCoalescer

  constructor(private readonly host: DeltaBatchBusHost, registry?: SessionLogRegistry) {
    this.mode = chatLogConfig().deltaMode
    this.coalescer = new DeltaBatchCoalescer({
      broadcast: (sid, frame) => this.host.broadcastLoggedRecord(sid, frame),
      broadcastSelective: (sid, pick) => this.broadcastSelective(sid, pick),
      observe: (sid, frame) => this.host.recordize(sid, frame),
      epochOf: (sid) => registry?.get(sid)?.epoch ?? 0,
      subscribersOf: (sid) => this.host.sessions.get(sid)?.subscribers ?? [],
      seqOf: (sid) => this.host.sessions.get(sid)?.seqCounter ?? 0,
    })
  }

  /** 该帧是否走同拍合并（batch / both 模式的逐条 delta）。 */
  isCoalescedDelta(type: string): boolean {
    return this.mode !== 'legacy' && (type === 'message.text_delta' || type === 'message.thinking_delta')
  }

  /** 折算一条逐条 delta 进待发批（publish 的 delta 分支）。 */
  offer(sessionId: string, message: ServerMessage): void {
    this.coalescer.offer(sessionId, toPendingDelta(message))
  }

  /** 顺序保证：任何非 delta 帧发布前冲刷待发批。 */
  flushBefore(sessionId: string): void {
    this.coalescer.flushBefore(sessionId)
  }

  /**
   * [chat-log conflation-ack] 任何非 delta 帧发布前调用（bus.publish 的非 delta 路径）：
   * 先冲刷待发批——delta 的出站决策（逐批发 / 折入扣留批）不晚于其后同拍发布的 record / hint。
   *
   * frame 入参只为让调用点形态稳定（将来若加按帧类型的处置不必改签名）；当前无按帧分支——
   * 放行只由 ack 驱动（见 DeltaBatchCoalescer.emitHeld 的注释：提前丢会误杀健康消费方）。
   */
  beforeFrame(sessionId: string, _frame: ServerMessage): void {
    this.coalescer.flushBefore(sessionId)
  }

  afterFrame(sessionId: string, frame: ServerMessage): void {
    this.coalescer.reclaimAuthoritative(sessionId, frame)
  }

  /** [chat-log conflation-ack] 消费方回水位（`client.ack`）：更新已 ack 水位并放行追平的扣留批。 */
  acknowledge(sessionId: string, watermark: number): void {
    this.coalescer.acknowledge(sessionId, watermark)
  }

  /** session 清场：丢弃待发批（提示可丢，事实记录不受影响）。 */
  dispose(sessionId: string): void {
    this.coalescer.dispose(sessionId)
  }

  /** body.subscribe：登记该连接的思考正文订阅（此后批帧携带该块 delta）。幂等。 */
  subscribeBody(sessionId: string, ws: BusClient, contentIndex: number): void {
    this.coalescer.subscribeBody(sessionId, ws, contentIndex)
  }

  /** body.unsubscribe：注销思考正文订阅（思考卡收起）。幂等。 */
  unsubscribeBody(sessionId: string, ws: BusClient, contentIndex: number): void {
    this.coalescer.unsubscribeBody(sessionId, ws, contentIndex)
  }

  /**
   * 按连接挑帧的广播（body.subscribe 出站过滤）：每种帧只序列化一次（memo），逐订阅者按
   * `pick` 的结果发对应那份。只在存在 body 订阅时被调用——否则走单 payload 快路。
   */
  private broadcastSelective(sessionId: string, pick: (client: BusClient) => ServerMessage): void {
    const state = this.host.sessions.get(sessionId)
    if (state === undefined) return
    const serialized = new Map<ServerMessage, string>()
    this.host.broadcastText(sessionId, 'message.delta_batch', 'transient', Date.now(), state.subscribers, (ws) => {
      const frame = pick(ws)
      let payload = serialized.get(frame)
      if (payload === undefined) {
        try {
          payload = JSON.stringify(frame)
        } catch (e) {
          console.error('[message-bus] delta_batch selective serialization failed — frame dropped:', e)
          return '{}'
        }
        serialized.set(frame, payload)
      }
      return payload
    })
  }
}
