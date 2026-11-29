/**
 * chat-log 记录追加 / 公告广播的落点（chat-log T-b2，从 message-bus.ts 抽取——总线本体保持
 * 路由、seq 分配与出站批职责，本模块是「非广播记录追加」与「已入账记录帧广播」两个窄原语）。
 *
 * 两个原语都不经 `publish`：
 * - `append`：只入日志、无 live 帧（entry_appended / message_end{system} / compaction_end /
 *   thinking_level_changed / session_info_changed / bash_execution——该类记录的文件侧事实在
 *   live 侧各有专任帧承载显示，广播即双入流）；
 * - `broadcastRecord`：记录已由 flipAndSeed 写入日志，只送出入站批（纪元翻转公告）——publish
 *   会再分配一个 seq 并对 record 帧二次记录化，双 epoch 记录会让回放方翻转两次。
 *
 * seq 契约：两个原语都与 publish 共用同一 seqCounter 空间（记录序 = runtime 发布序）；
 * `append` 自行取号，`broadcastRecord` 不取号（记录已有 seq）。
 */
import type { ServerMessage } from '@taiji/shared'
import type { SessionLog, SessionLogRecordKind } from '../session-log/session-log.js'
import type { SessionBusState } from './types.js'
import { chatLogFrameClassOf, chatLogRecordKey, buildChatLogRecord } from './chat-log-frames.js'

/** 总线侧窄能力（本模块不持 MessageBus 本体，避免把 god object 传进来）。 */
export interface ChatLogRecordSinkHost { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  /** 取（不建）session 总线状态；无 = 该 session 尚无总线条目。 */
  sessionStateOf(sessionId: string): SessionBusState | undefined
  /** 取（惰性建）session 总线状态——append 需在同一同步段推进 seqCounter。 */
  ensureSessionState(sessionId: string): SessionBusState
  /** 走既有出站批与广播段（序列化 + 逐订阅者 send）。 */
  broadcast(sessionId: string, frame: ServerMessage): void
}

export class ChatLogRecordSink {
  constructor(
    private readonly host: ChatLogRecordSinkHost,
    /** 日志查询（只读 get 语义——不 ensure：种子是日志的唯一创建者）。 */
    private readonly lookup: (sessionId: string) => SessionLog | undefined,
  ) {}

  /**
   * publish 同步段的记录化接线（T-b1 形态，T-b2 随抽取迁入本模块）：
   * - record 类：补 key（缺省时按帧类型提取）/ epoch（序列化前——wire 帧携带），出站守卫
   *   裁决后再入日志（guard 丢弃 = seq 回滚 = 该帧从未占位，日志不同步收）；
   * - hint / transient 类：只观测在飞块文本与运行中工具尾窗（不进日志，fact-check L01）。
   *
   * 取用只读 lookup 不 ensure：日志由 SessionLogSeeder 在 session 激活 / reattach 时创建
   * （api.md 挂点「冷启动种子」），种子未就绪 = 该 session 尚不切日志快照（session.history
   * 走 epoch 0 文件直读）。惰性建实例会让「未种子化日志」被误当已激活，且种子段整体替换
   * 会把窗口内追加的记录连 seq 空间一起冲掉。
   */
  enrichRecordFrame(sessionId: string, frame: ServerMessage): void {
    const chatLogClass = chatLogFrameClassOf(frame.type)
    if (chatLogClass !== 'record') return
    const log = this.lookup(sessionId)
    if (log === undefined) return
    const payload = frame.payload as Record<string, unknown>
    if (typeof payload['key'] !== 'string' || payload['key'] === '') {
      const extracted = chatLogRecordKey(frame.type, payload)
      if (extracted !== '') payload['key'] = extracted
    }
    payload['epoch'] = log.epoch
  }

  /**
   * 出站守卫裁决后的记录化（recordize）：record 类入日志（构造失败走 buildChatLogRecord
   * 单一降级出口——warn + 丢弃该条，不中断流）；hint / transient 类观测在飞态。与 publish
   * 同一同步段完成（fact-check P1a）。
   */
  recordize(sessionId: string, finalFrame: ServerMessage): void {
    const chatLogClass = chatLogFrameClassOf(finalFrame.type)
    const log = chatLogClass !== undefined ? this.lookup(sessionId) : undefined
    if (log === undefined || chatLogClass === undefined) return
    if (chatLogClass === 'record') {
      const seq = typeof finalFrame.seq === 'number' ? finalFrame.seq : 0
      const record = buildChatLogRecord(finalFrame, seq, log.epoch)
      if (record !== null) log.append(record)
      return
    }
    log.observe(finalFrame)
  }

  /**
   * 记录追加（只入日志、无 live 帧）。未种子化的 session 不建日志（与 publish 同口径：
   * 种子是唯一创建者——惰性建实例会让「未种子化日志」被误当已激活）。
   */
  append(sessionId: string, record: { kind: SessionLogRecordKind; key: string; payload: unknown }): void {
    const log = this.lookup(sessionId)
    if (log === undefined) return
    const state = this.host.ensureSessionState(sessionId)
    state.seqCounter += 1
    log.append({ seq: state.seqCounter, epoch: log.epoch, kind: record.kind, key: record.key, payload: record.payload })
  }

  /** 广播一条已在日志中的记录帧（纪元翻转公告；不分配 seq、不入日志、不入 ring）。 */
  broadcastRecord(sessionId: string, frame: ServerMessage): void {
    if (this.host.sessionStateOf(sessionId) === undefined) return
    this.host.broadcast(sessionId, frame)
  }
}
