/**
 * subagent tee 翻译层（host-bridge raw_stdout 通道的 runtime 读侧）。
 *
 * 每个 raw mirror 子代理一个实例：发送侧（pi 宿主进程内 raw-stdout-relay）把子代理 stdout
 * 按 JSONL 行批经 host-bridge `subagent.raw_stdout` RPC 直送 runtime，本层做纯翻译
 * （PiEvent → PiTranslatedEvent[]，独立实例语义——不与主 pi 会话的 adapter/interpreter 共享
 * 任何状态）→ entry 化提取 → 帧广播：
 *   ① session.subagentEntriesAppended {sessionId: mainSid, subagentId, entries, model?}
 *      ——终态权威，前端虚拟分区喂 applyEntry（与主对话流 message.message_end /
 *      tool_call_* 帧的 entry 形态同构，live ≡ reload 构造性成立）；
 *   ② subagent.stream_chunk {sessionId: 虚拟分区 id, subagentId, msgSeq, deltaSeq, delta}
 *      ——text_delta 增量内容推送（B2 subagent-stream-chunk §4.2：delta 原样转发，双序号
 *      标识拼合位置；msgSeq = 每个子代理独立的 assistant 消息序号从 1 起、message_start 递进，
 *      deltaSeq = per-message 从 0 递增；transient 直传，断连即丢，失步/接入走
 *      session.getSubagentStreamState 拉取）；
 *   ③ subagent.stream_delta {lines: undefined, msgSeq} ——assistant 定稿清除信号（R 路径
 *      只产清除形态，不再携带 lines 全文；msgSeq 为 additive 字段，消费端据此置定稿水位）。
 *
 * 上游丢批 → resync 收敛（subagent-live-stream-resync）：发送链任何「批未送达」形态（积压
 * 超限丢旧 / 桥未 ready 丢批 / call 失败）都由发送侧先发一条 `degraded: true` 标记帧
 * （lines 恒空，sticky 位保证最终送达）。本层收到标记帧即进入 resyncing：帧状态复位
 * （msgSeq 保留——前端面向序号重置会与定稿水位 sealedMsgSeq 碰撞）、跳过后续行直到下一个
 * 无猜测的复位边界（assistant message_start / assistant message_end / run 收尾）才恢复 live，
 * 并广播 `session.subagentStreamResync`（空洞由客户端补读收敛，ADR-0122 ③，不置永久停发
 * 态）。退出 resyncing 的边界再发一条同区间 resync 帧：首次重拉早于空洞后 assistant entry
 * 落盘（pi 在 message_end 才写 JSONL），该帧触发前端第二次重拉补齐（前端 trailing 去重
 * 合并为在途一轮 + 一次补跑）。标记帧不带丢失区间（发送侧不记账 seq），gapFromSeq /
 * gapToSeq 恒 0——协议注释：区间字段仅诊断留痕。
 *
 * tee 放弃 → degraded（真失败态）：连续翻译失败 TEE_MAX_CONSECUTIVE_FAILURES 次即放弃该
 * 子代理的 tee 分支（feed 变 no-op），广播一次 `session.subagentStreamDegraded`
 * （observability 帧，无前端消费），getStreamState 以 `degraded: true` 显式标注；放弃态
 * 不做 UI 呈现，内容以落盘为准——本层在下一个 assistant message_start / session 头行
 * 处自愈恢复 live（放弃的是一段流而非子代理终身的 tee）。
 *
 * entry 原样透传（不在此层做内容截断）：image 块（toolResult content 的 base64）与
 * 输出文本的 live 可见性依赖完整透传。量级防护单点在下游出站检查
 * （outbound-frame-registry 已注册 session.subagentEntriesAppended：8MB 告警档 +
 * 32MB 契约保持式截断，与主会话帧同一防线）。
 *
 * 隔离范式（对齐 interpreter W1 per-event try-catch）：单事件（单行）翻译/提取/发布失败
 * 只丢弃该事件 + warn（含 subagentId 与原始字节 tail），不连坐后续事件、不影响编排通路、
 * 不杀进程。
 *
 * 磁盘镜像：hub 逐批写 `<dataDir>/logs/pi-subagent-<date>-<subagentId>.jsonl`（原始行 + 行界；
 * 放弃 / resync 期间同样写——帧字节本身仍是真实证据）。显式 end 帧（发送侧 drain 完成后
 * 发出）与桥断连（producer 索引）是 record 的两个精确释放点。
 */
import type { ServerMessage, ServerMessageMap } from '@taiji/shared'
import { subagentVirtualId } from '@taiji/shared'
import type { PiEntry, PiMessageEntry, PiToolCallEntryForm } from '@taiji/shared'
import type { SubagentRawStdoutPayload } from '@zhushanwen/extension-protocol'
import { createPiSubagentLog, logger } from '../logger.js'
import { toErrorMessage } from '../../utils/errors.js'
import { translate } from './event-adapter.js'
import type { PiEvent } from './pi-protocol.js'
import { PI_EVENT } from './pi-protocol.js'
import type { PiTranslatedEvent } from '../../services/session/types.js'
import type { SubagentTeeStreamState } from '../../services/ports/subagent-stream.js'

export type { SubagentTeeStreamState }

/** 连续翻译失败放弃阈值（§4.3）。 */
export const TEE_MAX_CONSECUTIVE_FAILURES = 50

/** warn 日志里原始字节 tail 的长度上限（诊断够用即可，不刷屏）。 */
const TEE_LOG_TAIL_BYTES = 200

/** 帧发布端口（组合根注入 messageBus.publish 的定向包装）。 */
export type SubagentTeePublish = (sessionId: string, msg: ServerMessage) => void

export type SubagentTeeOptions = {
  /** 主 session id（帧归属 + bus 路由键）。 */
  mainSessionId: string
  /** record id（虚拟分区第三段；镜像帧按 subagentId 归属）。 */
  subagentId: string
  /** 帧发布（组合根注入 messageBus.publish 的定向包装）。 */
  publish: SubagentTeePublish
  /**
   * 兜底 model 事实源（payload.model 未携带时的 fallback）：payload.model 来自发送侧
   * get_state / set_model 回读确认的生效模型 stamp，优先于本回调。
   */
  getModel?: () => string | undefined
  /** 跨 tee 重建接续的 msgSeq 起点（防同 subagent 新 tee 序号回退被前端当旧帧丢弃）。 */
  initialMsgSeq?: number
}

type TeeFrameState = {
  /** 当前 assistant 消息翻译层 messageId（toolCall entry 挂载目标）。 */
  currentMessageId: string | undefined
  /** toolCallId → contentIndex 产出顺序锚点（pi toolcall_start，消费后删除）。 */
  toolCallContentIndex: Map<string, number>
  /** 当前 assistant 消息的 text 累积（chunk 流的拉取数据源，getStreamState lines 形态）。 */
  textAccumulated: string
  /** 每个子代理独立的 assistant 消息序号（chunk.msgSeq，从 1 起——首条 message_start 递进到 1）。 */
  msgSeq: number
  /** 当前消息已发布 delta 条数（下一条 chunk 的 deltaSeq；per-message 从 0 递增）。 */
  deltaSeq: number
  /** 当前 assistant 消息进行中（message_start 已见、message_end 未到）——found 判据。 */
  inFlight: boolean
}

function freshFrameState(msgSeq: number): TeeFrameState {
  return {
    currentMessageId: undefined,
    toolCallContentIndex: new Map(),
    textAccumulated: '',
    msgSeq,
    deltaSeq: 0,
    inFlight: false,
  }
}

function parseJsonLine(line: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(line)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

function isRunBoundaryLine(line: string): boolean {
  return parseJsonLine(line)?.type === 'session'
}

/** RPC mode 下的 run 内恢复边界：type === 'message_start' 且 message.role === 'assistant'。 */
function isAssistantMessageStartLine(line: string): boolean {
  const parsed = parseJsonLine(line)
  if (parsed?.type !== 'message_start') return false
  const message = parsed.message
  return (
    typeof message === 'object' &&
    message !== null &&
    (message as { role?: unknown }).role === 'assistant'
  )
}

/**
 * resync 退出边界判定（review BL-2/DG-2）：
 * - assistant message_start：翻译层对 user/system/toolResult 的 message_start 产 noop
 *   （event-adapter handleMessageStart），故「可见的 message_start」恒为 assistant 消息开始；
 * - assistant message_end：自包含 entry（不依赖帧累积状态），尾段空洞（末条 assistant 消息
 *   内，无后续 message_start）靠它退出 resync 并消费 entry。
 * run/turn 收尾（agent_end/turn_end，pi 侧 NULL_EVENTS 翻译为空）由调用方结合原始
 * event.type 判定——最后一档强制退出点，否则 _resyncing 永不清位、第二条 resync 帧永不发出。
 */
function isResyncExitBoundary(translated: PiTranslatedEvent[]): boolean {
  return translated.some((ev) => {
    if (ev.kind !== 'message') return false
    if (ev.message.type === 'message.message_start') return true
    if (ev.message.type !== 'message.message_end') return false
    const entry = (ev.message.payload as { entry?: unknown }).entry as PiMessageEntry | undefined
    return entry?.message?.role === 'assistant'
  })
}

export class SubagentTee {
  private state: TeeFrameState | null
  private consecutiveFailures = 0
  private _abandoned = false
  /**
   * 上游丢批后的复位中标志：resync() 置位，handleLine 跳过所有行直到翻译出退出边界
   * （isResyncExitBoundary）——空洞后唯一无猜测的复位边界。
   */
  private _resyncing = false
  private lastKnownMsgSeq: number
  private lastModel: string | undefined
  private readonly virtualId: string

  constructor(private readonly opts: SubagentTeeOptions) {
    this.virtualId = subagentVirtualId(opts.mainSessionId, opts.subagentId)
    this.lastKnownMsgSeq = opts.initialMsgSeq ?? 0
    this.state = freshFrameState(this.lastKnownMsgSeq)
  }

  /** tee 分支是否已放弃（放弃后 feed 跳过残帧，直到下一个 assistant message_start / session 头行自愈）。 */
  get abandoned(): boolean {
    return this._abandoned
  }

  /** 读口名保持 degraded（M3 D6 既有消费方不变）：语义 = 仅 tee 放弃态。 */
  get degraded(): boolean {
    return this._abandoned
  }

  get resyncing(): boolean {
    return this._resyncing
  }

  get msgSeq(): number {
    return this.state?.msgSeq ?? this.lastKnownMsgSeq
  }

  /**
   * 上游丢批复位（发送侧 `degraded: true` 标记帧的读侧落点）：帧状态全量重置后进入
   * resyncing 态——后续行被跳过，直到翻译出退出边界（见 isResyncExitBoundary）才恢复 live
   * 消费。空洞丢的事件类型不可知；若丢的是 message_start，直接放开 feed 会让后续 delta 以
   * 「已定稿 msgSeq、deltaSeq = 0」拼到已定稿消息上——tee 侧跳边界是结构性保证。
   *
   * `msgSeq` 保留不重置：它是前端面向的序号，重置会与定稿水位（前端 sealedMsgSeq）碰撞。
   * 广播一条 `session.subagentStreamResync`（幂等消费；前端清 chunk 中间态 + 重拉历史）；
   * 退出边界再补发一条同区间帧（见 tryExitResync）。标记帧不带丢失区间，gap 恒 0/0。
   *
   * 幂等（重复标记帧只重申同一状态）；abandoned / 已 dispose（state=null）时 no-op（放弃态
   * 不复活——死流不驱动前端反复重拉）。
   */
  resync(): void {
    if (this._abandoned || this.state === null) return
    this._resyncing = true
    this.state = freshFrameState(this.state.msgSeq)
    this.publishResync()
    this.warn(
      `seq gap (upstream dropped batches) subagentId=${this.opts.subagentId}: resyncing; live resumes at next assistant message boundary, gap filled by client re-pull`,
    )
  }

  feed(payload: SubagentRawStdoutPayload): void {
    if (payload.model !== undefined) this.lastModel = payload.model
    if (this.state === null) return
    // 发送侧标记帧 lines 恒空；若带行（协议外形态）也按 resyncing 跳过到边界，不猜内容。
    if (payload.degraded === true) this.resync()
    for (const line of payload.lines) {
      if (line.trim().length === 0) continue
      if (this._abandoned) {
        // 放弃态：忽略残帧，直到 session 头行（json/print 形态 run 边界）或 assistant
        // message_start（RPC mode 无头行时的 run 内恢复边界）自愈；边界行随后照常消费。
        if (isRunBoundaryLine(line)) {
          this.beginNewRun()
          continue
        }
        if (!isAssistantMessageStartLine(line)) continue
        this.beginNewRun()
      }
      this.handleLine(line)
    }
  }

  dispose(): void {
    this.lastKnownMsgSeq = this.state?.msgSeq ?? this.lastKnownMsgSeq
    this.state = null
  }

  /**
   * 流状态查询入口（B2 subagent-stream-chunk §4.2，session.getSubagentStreamState RPC 的
   * 数据源）：同步读当前流状态的只读派生视图，返回形状与 reply payload 逐字段一致——RPC 层
   * 原样透传，不再二次派生视图。
   *
   * - found = 有进行中的 assistant 流（message_start 已见且未 message_end）。未开始 /
   *   已定稿 / dispose 后 / resyncing 期 / 放弃态 = false，其余字段按协议恒 0 / 0 / []
   *   （resyncing 与放弃态都不把半截缓冲当完整快照回放）；
   * - lastDeltaSeq = 当前消息已含到第几条 delta（最后一条 chunk 的 deltaSeq = 已发条数-1；
   *   尚无 delta = -1——消费端 expectedDeltaSeq 重置为 水位+1 = 0，首条 chunk 不被去重误丢）；
   * - degraded = 仅 tee 放弃态出现（additive；seq 空洞不产生本标注）。
   *
   * 无锁：JS 事件循环单线程，与 feed 消费同一调用队列串行。
   */
  getStreamState(): SubagentTeeStreamState {
    const state = this.state
    if (state === null || !state.inFlight || this._resyncing) {
      return this._abandoned
        ? { found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [], degraded: true }
        : { found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] }
    }
    return {
      found: true,
      msgSeq: state.msgSeq,
      lastDeltaSeq: state.deltaSeq - 1,
      lines: state.textAccumulated.split('\n'),
    }
  }

  private publishResync(): void {
    this.opts.publish(this.opts.mainSessionId, {
      type: 'session.subagentStreamResync',
      payload: {
        sessionId: this.opts.mainSessionId,
        subagentId: this.opts.subagentId,
        gapFromSeq: 0,
        gapToSeq: 0,
      },
    })
  }

  /**
   * resync 态门禁：非退出边界返回 false（调用方丢弃本事件）；退出边界清位并补发一条
   * resync 帧后返回 true。run 收尾（agent_end/turn_end，翻译为空）无 message 边界时强制
   * 退出（warn 留痕）。
   */
  private tryExitResync(translated: PiTranslatedEvent[], eventType: string): boolean {
    const boundarySeen = isResyncExitBoundary(translated)
    const runEnded = eventType === PI_EVENT.agentEnd || eventType === PI_EVENT.turnEnd
    if (!boundarySeen && !runEnded) return false
    this._resyncing = false
    if (!boundarySeen) {
      this.warn(
        `resync exited at run end without message boundary subagentId=${this.opts.subagentId} event=${eventType}`,
      )
    }
    // 退出边界补发一条同区间 resync 帧：首次 resync 帧到达瞬间前端发起的第一次历史重拉早于
    // 空洞后 assistant entry 落盘（pi 在 message_end 才写 JSONL），该 entry 在 resyncing 期已被
    // 跳过——本帧让前端在落盘后再拉一次补齐（与首次 resync 帧共用前端 trailing 去重）。
    this.publishResync()
    return true
  }

  /** 放弃态 / resyncing 的 run 内恢复：复位帧态、清失败计数、保留 msgSeq 水位。 */
  private beginNewRun(): void {
    const prevMsgSeq = this.state?.msgSeq ?? this.lastKnownMsgSeq
    this.lastKnownMsgSeq = prevMsgSeq
    this._abandoned = false
    this._resyncing = false
    this.consecutiveFailures = 0
    if (this.state !== null) this.state = freshFrameState(prevMsgSeq)
  }

  /** 单行 → PiEvent（坏字节/半行/非事件对象抛错，由隔离边界捕获）。 */
  private parsePiEventLine(line: string): PiEvent {
    const event = JSON.parse(line) as PiEvent
    if (typeof event !== 'object' || event === null || typeof event.type !== 'string') {
      throw new Error(`not a pi event object (type=${String((event as { type?: unknown }).type)})`)
    }
    return event
  }

  /** 增量 entries 发布（空集不发布；model 缺省时回退 getModel）。 */
  private publishAppendedEntries(entries: Array<PiEntry | PiToolCallEntryForm>): void {
    if (entries.length === 0) return
    const model = this.lastModel ?? this.opts.getModel?.()
    this.opts.publish(this.opts.mainSessionId, {
      type: 'session.subagentEntriesAppended',
      payload: {
        sessionId: this.opts.mainSessionId,
        subagentId: this.opts.subagentId,
        entries,
        ...(model !== undefined ? { model } : {}),
      },
    })
  }

  /** 翻译 + resync 门禁 + 事件消费 + 增量发布（happy path）。 */
  private consumeTranslatedEvent(event: PiEvent, state: TeeFrameState): void {
    const eventType = (event as unknown as { type: string }).type
    const entries: Array<PiEntry | PiToolCallEntryForm> = []
    const translated = translate(event, this.virtualId)
    if (this._resyncing && !this.tryExitResync(translated, eventType)) {
      // 跳过不是翻译失败：成功 translate 后主动丢弃，不向放弃阈值累积。
      this.consecutiveFailures = 0
      return
    }
    for (const ev of translated) {
      this.consumeEvent(ev, state, entries)
    }
    this.publishAppendedEntries(entries)
  }

  /** 单事件隔离失败上报：字节 tail 截原文保留现场；连续超限进入放弃态。 */
  private reportIsolatedFailure(line: string, err: unknown): void {
    this.consecutiveFailures += 1
    // 字节 tail：截原文而不是序列化异常对象，保留现场
    const tail = line.length > TEE_LOG_TAIL_BYTES ? `${line.slice(0, TEE_LOG_TAIL_BYTES)}…` : line
    this.warn(
      `event dropped (isolated) subagentId=${this.opts.subagentId} consecutive=${this.consecutiveFailures} tail=${tail} ${toErrorMessage(err)}`,
    )
    if (this.consecutiveFailures >= TEE_MAX_CONSECUTIVE_FAILURES) {
      this.enterAbandoned()
    }
  }

  private handleLine(line: string): void {
    // W1 同款隔离边界：单事件（单行）失败只丢弃本事件。JSON.parse 失败（坏字节/半行）、
    // translate 抛错、entry 形态异常、publish 抛错都落这里——后续事件照常。
    try {
      const event = this.parsePiEventLine(line)
      const eventType = (event as unknown as { type: string }).type
      if (eventType === 'session') {
        this.beginNewRun()
        return
      }
      if (this.state === null) return
      this.consumeTranslatedEvent(event, this.state)
      this.consecutiveFailures = 0
    } catch (err: unknown) {
      this.reportIsolatedFailure(line, err)
    }
  }

  /**
   * 放弃态进入（真失败态）：live 发布停止（feed 跳过残帧）、快照 degraded:true、广播一次
   * `session.subagentStreamDegraded`（observability）。保留非 null state 供 run 内
   * assistant message_start / session 头行自愈（见 beginNewRun）。
   */
  private enterAbandoned(): void {
    this._resyncing = false
    const prevMsgSeq = this.state?.msgSeq ?? this.lastKnownMsgSeq
    this.lastKnownMsgSeq = prevMsgSeq
    if (this.state !== null) this.state = freshFrameState(prevMsgSeq)
    if (this._abandoned) return
    this._abandoned = true
    this.warn(
      `abandoned after ${this.consecutiveFailures} consecutive failures subagentId=${this.opts.subagentId} — live stopped, reload shows full history; resumes on next assistant message_start`,
    )
    this.opts.publish(this.opts.mainSessionId, {
      type: 'session.subagentStreamDegraded',
      payload: { sessionId: this.opts.mainSessionId, subagentId: this.opts.subagentId },
    })
  }

  private warn(message: string): void {
    logger.warn(`[subagent-tee] ${message}`)
  }

  private consumeEvent(ev: PiTranslatedEvent, state: TeeFrameState, entries: Array<PiEntry | PiToolCallEntryForm>): void {
    switch (ev.kind) {
      case 'message':
        this.consumeMessageEvent(ev, state, entries)
        return
      case 'tool-call-index':
        state.toolCallContentIndex.set(ev.toolCallId, ev.contentIndex)
        return
      case 'tool-call-start':
        this.consumeToolCallStart(ev, state, entries)
        return
      case 'tool-call-end':
        entries.push(ev.entry)
        return
      default:
        // turn-start/turn-end/status/hook/... 等：tee 不做编排副作用，entry 载体已在
        // message/tool-call 分支覆盖
        return
    }
  }

  private consumeMessageEvent(
    ev: Extract<PiTranslatedEvent, { kind: 'message' }>,
    state: TeeFrameState,
    entries: Array<PiEntry | PiToolCallEntryForm>,
  ): void {
    const t = ev.message.type
    if (t === 'message.message_start') {
      // 新 assistant 消息：记录挂载目标 + 重置 text 累积。B2 chunk 契约：消息边界推进——
      // msgSeq 递增（从 1 起）、deltaSeq 归零、流进入 in-flight。翻译层对 user/system/
      // toolResult 的 message_start 产 noop，此处只见 assistant turn。
      const messageId = (ev.message.payload as { messageId?: unknown }).messageId
      state.currentMessageId = typeof messageId === 'string' ? messageId : undefined
      state.textAccumulated = ''
      state.msgSeq += 1
      this.lastKnownMsgSeq = state.msgSeq
      state.deltaSeq = 0
      state.inFlight = true
      return
    }
    if (t === 'message.text_delta') {
      const delta = (ev.message.payload as { delta?: unknown }).delta
      if (typeof delta !== 'string') return
      this.opts.publish(this.opts.mainSessionId, {
        type: 'subagent.stream_chunk',
        payload: {
          sessionId: this.virtualId,
          subagentId: this.opts.subagentId,
          msgSeq: state.msgSeq,
          deltaSeq: state.deltaSeq,
          delta,
        },
      })
      // publish 成功后才进累积与序号：保持不变量「textAccumulated = delta
      // 0..deltaSeq-1 拼接」——publish 抛错走单事件隔离丢弃时两者同步不含本条，
      // getStreamState 拉取回放不失配（孤儿 delta 不在 lines 里重复显示）。
      state.textAccumulated += delta
      state.deltaSeq += 1
      return
    }
    if (t === 'message.message_end') {
      const entry = (ev.message.payload as { entry?: unknown }).entry as PiMessageEntry | undefined
      if (entry === undefined) return
      entries.push(entry)
      const role = entry.message?.role
      if (role === 'assistant') {
        // assistant 定稿 → 清除打字机中间态（协议注释：lines undefined = 终态清除）。
        // B2 additive：payload 增 msgSeq（消费端据此置 sealedMsgSeq 定稿水位）；shared
        // 协议已登记 msgSeq?: number（additive）——本地交叉类型把可选收窄为必填，防清除帧
        // 漏带 msgSeq 时静默通过类型检查。
        state.inFlight = false
        const clearPayload: ServerMessageMap['subagent.stream_delta'] & { msgSeq: number } = {
          sessionId: this.virtualId,
          subagentId: this.opts.subagentId,
          lines: undefined,
          msgSeq: state.msgSeq,
        }
        this.opts.publish(this.opts.mainSessionId, {
          type: 'subagent.stream_delta',
          payload: clearPayload,
        })
        state.textAccumulated = ''
      }
      return
    }
  }

  private consumeToolCallStart(
    ev: Extract<PiTranslatedEvent, { kind: 'tool-call-start' }>,
    state: TeeFrameState,
    entries: Array<PiEntry | PiToolCallEntryForm>,
  ): void {
    // 锚点补齐对齐 interpreter handleToolCallStart（无 hook——tee 是只读旁路，input 原样）
    const contentIndex = state.toolCallContentIndex.get(ev.toolCallId)
    if (contentIndex !== undefined) ev.entry.contentIndex = contentIndex
    if (state.currentMessageId !== undefined) ev.entry.messageId = state.currentMessageId
    state.toolCallContentIndex.delete(ev.toolCallId)
    entries.push(ev.entry)
  }
}

export type MirrorLogSink = {
  write(bytes: Buffer): void
  end(): void
}

export type SubagentStreamHubOptions = {
  publish?: SubagentTeePublish
  /** payload.model 未携带时的兜底 model 源（组合根注入 runtime record 投影）。 */
  resolveModel?: (mainSessionId: string, subagentId: string) => string | undefined
  createLog?: (subagentId: string) => MirrorLogSink
  warn?: (message: string) => void
}

type RecordStream = {
  mainSessionId: string
  subagentId: string
  tee: SubagentTee
  log: MirrorLogSink
}

function recordKey(mainSessionId: string, subagentId: string): string {
  return `${mainSessionId}\u0000${subagentId}`
}

const NEWLINE = '\n'

export class SubagentStreamHub {
  private readonly records = new Map<string, RecordStream>()
  /** 跨 tee 重建接续的 msgSeq 水位（防同 subagent 新 tee 序号回退被前端当旧帧丢弃）。 */
  private readonly resumeMsgSeq = new Map<string, number>()
  /** producer（bridge processInstanceId）→ 实际喂入过的 record key 集合。 */
  private readonly producerKeys = new Map<string, Set<string>>()
  /** record key → 当前喂入过它的 producer 集合（跨 producer 引用计数，防误杀他人新 tee）。 */
  private readonly keyProducers = new Map<string, Set<string>>()
  private readonly publish: SubagentTeePublish
  private readonly resolveModel: ((mainSessionId: string, subagentId: string) => string | undefined) | undefined
  private readonly createLog: (subagentId: string) => MirrorLogSink
  private readonly warn: (message: string) => void

  constructor(opts: SubagentStreamHubOptions = {}) {
    this.publish = opts.publish ?? (() => {})
    this.resolveModel = opts.resolveModel
    this.createLog = opts.createLog ?? ((subagentId) => createPiSubagentLog(subagentId))
    this.warn = opts.warn ?? ((message) => logger.warn(message))
  }

  /**
   * raw_stdout 载荷入口（host-bridge `subagent.raw_stdout` 受理点）：按 (mainSessionId,
   * subagentId) 取或建 record，磁盘镜像先落（证据面，标记帧无行不写），再喂 tee。
   * `degraded: true` 标记帧与 `end: true` 结束帧均由 tee.feed / 下方释放逻辑消费。
   */
  feed(mainSessionId: string, payload: SubagentRawStdoutPayload, producerProcessInstanceId?: string): void {
    const subagentId = payload.subagentId
    const key = recordKey(mainSessionId, subagentId)

    // 显式流结束标记（空行 end 帧）且本地无 record：只清该 producer 索引，不创建孤儿 tee/log。
    if (payload.end === true && payload.lines.length === 0 && !this.records.has(key)) {
      if (producerProcessInstanceId !== undefined) this.untrackFromProducer(key, producerProcessInstanceId)
      return
    }

    let rec = this.records.get(key)
    if (rec === undefined) {
      const resumeMsgSeq = this.resumeMsgSeq.get(key)
      rec = {
        mainSessionId,
        subagentId,
        tee: new SubagentTee({
          mainSessionId,
          subagentId,
          publish: this.publish,
          getModel: () => this.resolveModel?.(mainSessionId, subagentId),
          ...(resumeMsgSeq !== undefined ? { initialMsgSeq: resumeMsgSeq } : {}),
        }),
        log: this.createLog(subagentId),
      }
      this.records.set(key, rec)
    }
    if (producerProcessInstanceId !== undefined) this.trackProducer(key, producerProcessInstanceId)

    // 磁盘镜像先落（resync / 放弃期间同样写——帧字节本身仍是真实证据；write 是 best-effort）。
    for (const line of payload.lines) {
      try {
        rec.log.write(Buffer.concat([Buffer.from(line, 'utf8'), Buffer.from(NEWLINE, 'utf8')]))
      } catch (err) {
        this.warn(
          `[subagent-stream] disk mirror write failed subagentId=${subagentId}: ${err instanceof Error ? err.message : String(err)}`,
        )
        break
      }
    }
    rec.tee.feed(payload)
    if (payload.end === true) this.disposeRecord(mainSessionId, subagentId)
  }

  getStreamStateByRecord(sessionId: string, subagentId: string): SubagentTeeStreamState | undefined {
    return this.records.get(recordKey(sessionId, subagentId))?.tee.getStreamState()
  }

  get recordCount(): number {
    return this.records.size
  }

  private trackProducer(key: string, producerId: string): void {
    let keys = this.producerKeys.get(producerId)
    if (keys === undefined) {
      keys = new Set()
      this.producerKeys.set(producerId, keys)
    }
    keys.add(key)
    let producers = this.keyProducers.get(key)
    if (producers === undefined) {
      producers = new Set()
      this.keyProducers.set(key, producers)
    }
    producers.add(producerId)
  }

  private untrackFromProducer(key: string, producerId: string): void {
    const keys = this.producerKeys.get(producerId)
    keys?.delete(key)
    if (keys !== undefined && keys.size === 0) this.producerKeys.delete(producerId)
    const producers = this.keyProducers.get(key)
    producers?.delete(producerId)
    if (producers !== undefined && producers.size === 0) this.keyProducers.delete(key)
  }

  private untrackFromAllProducers(key: string): void {
    const producers = this.keyProducers.get(key)
    if (producers !== undefined) {
      for (const producerId of [...producers]) this.untrackFromProducer(key, producerId)
    }
    this.keyProducers.delete(key)
  }

  /**
   * bridge 断连清理：释放该 processInstanceId 桥实际喂入过的 record（而非猜测
   * binding.subagentId）。仅当某 key 不再有其它 producer 喂入时才销毁 record。
   */
  disposeProducer(processInstanceId: string): void {
    const keys = this.producerKeys.get(processInstanceId)
    if (keys === undefined) return
    for (const key of [...keys]) {
      this.untrackFromProducer(key, processInstanceId)
      if (!this.keyProducers.has(key)) {
        const rec = this.records.get(key)
        if (rec !== undefined) this.disposeRecord(rec.mainSessionId, rec.subagentId)
      }
    }
    this.producerKeys.delete(processInstanceId)
  }

  disposeRecord(mainSessionId: string, subagentId: string): void {
    const key = recordKey(mainSessionId, subagentId)
    const rec = this.records.get(key)
    this.untrackFromAllProducers(key)
    if (rec === undefined) return
    this.resumeMsgSeq.set(key, rec.tee.msgSeq)
    rec.tee.dispose()
    try {
      rec.log.end()
    } catch (e) {
      logger.debug(`[subagent-stream] disk mirror close failed: ${toErrorMessage(e)}`)
    }
    this.records.delete(key)
  }

  disposeSession(mainSessionId: string): void {
    for (const rec of [...this.records.values()]) {
      if (rec.mainSessionId === mainSessionId) this.disposeRecord(rec.mainSessionId, rec.subagentId)
    }
    for (const key of [...this.resumeMsgSeq.keys()]) {
      if (key.startsWith(`${mainSessionId}\u0000`)) this.resumeMsgSeq.delete(key)
    }
  }

  disposeAll(): void {
    for (const rec of [...this.records.values()]) {
      this.disposeRecord(rec.mainSessionId, rec.subagentId)
    }
    this.resumeMsgSeq.clear()
    this.producerKeys.clear()
    this.keyProducers.clear()
  }
}
