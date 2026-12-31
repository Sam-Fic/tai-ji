/**
 * subagent tee 翻译层（M3 relay-spawn-transport §3.3 D6 / §3.4.4；自 relay-tee.ts
 * 迁移改名——翻译逻辑行为不变，新增 degraded 显式降级标注）。
 *
 * 每个 raw mirror 子代理一个实例：镜像字节（引擎 fd3 的 stdout 原始行）→
 * event-adapter 纯翻译函数（PiEvent → PiTranslatedEvent[]，独立实例语义——不与主 pi
 * 会话的 adapter/interpreter 共享任何状态）→ entry 化提取 → WS 帧广播：
 *   ① session.subagentEntriesAppended {sessionId: mainSid, subagentId: subagentId, entries}
 *      ——终态权威，前端虚拟分区喂 applyEntry（与主对话流 message.message_end /
 *      tool_call_* 帧的 entry 形态同构，live ≡ reload 构造性成立）；
 *   ② subagent.stream_chunk {sessionId: 虚拟分区 id, subagentId, msgSeq, deltaSeq, delta}
 *      ——text_delta 增量内容推送（B2 subagent-stream-chunk §4.2：delta 原样转发，双序号
 *      标识拼合位置；msgSeq = 每个子代理独立的 assistant 消息序号从 1 起、message_start 递进，
 *      deltaSeq = per-message 从 0 递增；transient 直传，断连即丢，失步/接入走
 *      session.getSubagentStreamState 拉取）；
 *   ③ subagent.stream_delta {lines: undefined, msgSeq} ——assistant 定稿清除信号（R 路径
 *      只产清除形态，不再携带 lines 全文；msgSeq 为 additive 字段，消费端据此置定稿水位；
 *      携带 lines 全文的形态余留 widget 通道 W 路径使用）。
 *
 * 状态查询入口 getStreamState()：同步读当前流三元组 (msgSeq, 已发 delta 数, textAccumulated)
 * 的只读派生视图（形状与 session.getSubagentStreamState reply payload 逐字段一致），供 RPC 层
 * 原样透传；不保留任何 delta 历史或切分边界索引（拉取语义 = 当前全量状态，非历史区间）。
 *
 * [M3 D6 degraded → subagent-live-stream-resync 修订]：镜像 seq 空洞由读取侧检测并调用
 * {@link SubagentTee.resync}（复位帧状态、跳到下一个 assistant message_start 继续 live），
 * 前端重拉历史补齐空洞——空洞不再降级。首次重拉早于空洞后 assistant entry 落盘（pi
 * 在 message_end 才写 JSONL），故退出 resync 的 message_start 边界再发一条同区间 resync
 * 帧，让前端补拉落盘后的 entry。`degraded` 收窄为「tee 放弃」这一真失败态
 * （连续翻译失败 {@link TEE_MAX_CONSECUTIVE_FAILURES} 次）：此后停止发布 live
 * entries/chunks（feed 变 no-op），getStreamState 以 `degraded: true` 显式标注；放弃态
 * 不做 UI 呈现（仅 runtime warn + 该快照字段），reload 仍从 pi session/JSONL 恢复完整
 * 历史（tee 是实时派生视图，不是第二份权威）。
 *
 * entry 原样透传（不在此层做内容截断）：image 块（toolResult content 的 base64）与
 * 输出文本的 live 可见性依赖完整透传，此前本层曾对 >256KB 的 toolResult 做整体替换
 * 截断——图片/文本/details 全部丢失且 reload 路径才恢复，与主会话 tool_call_end 帧
 * （无此层截断）形成通道水位劈叉。量级防护单点在下游出站检查
 * （outbound-frame-registry 已注册 session.subagentEntriesAppended：8MB 告警档 +
 * 32MB 契约保持式截断，与主会话帧同一防线）。
 *
 * 隔离范式（对齐 interpreter W1 per-event try-catch）：单事件（单行）翻译/提取/发布失败
 * 只丢弃该事件 + warn（含 subagentId 与原始字节 tail），不连坐后续事件、不影响编排通路、
 * 不杀进程。连续 ≥TEE_MAX_CONSECUTIVE_FAILURES 失败 → 放弃该子代理的 tee 分支
 * （feed 变 no-op，drawer 降级快照 + reload 路径）。
 *
 * stderr 不进 tee（镜像通道只有 stdout）；子代理结束/通道关闭由读取侧调 dispose
 * （行缓冲/累积文本/锚点缓存全释放）。
 */
import type { ServerMessage, ServerMessageMap } from '@taiji/shared'
import { subagentVirtualId } from '@taiji/shared'
import type { PiEntry, PiMessageEntry, PiToolCallEntryForm } from '@taiji/shared'
import { logger } from '../logger.js'
import { toErrorMessage } from '../../utils/errors.js'
import { translate } from '../pi/event-adapter.js'
import type { PiEvent } from '../pi/pi-protocol.js'
import type { PiTranslatedEvent } from '../../services/session/types.js'
import { PI_EVENT } from '../pi/pi-protocol.js'

/** 连续失败放弃阈值（§4.3：如 ≥50）。 */
export const TEE_MAX_CONSECUTIVE_FAILURES = 50

/** warn 日志里原始字节 tail 的长度上限（诊断够用即可，不刷屏）。 */
const TEE_LOG_TAIL_BYTES = 200

/** 帧发布端口（组合根注入 messageBus.publish 的定向包装）。 */
export type SubagentTeePublish = (sessionId: string, msg: ServerMessage) => void

export type SubagentTeeOptions = {
  /** 主 session id（帧归属 + bus 路由键）；M3 下 = control 通道的 mainSessionId。 */
  mainSessionId: string
  /** record id（虚拟分区第三段；镜像帧按 subagentId 归属）。 */
  subagentId: string
  /** WS 帧发布（组合根注入 messageBus.publish 的定向包装）。 */
  publish: SubagentTeePublish
  /**
   * [quota-call-refresh §G2] 生效模型读取 thunk（每帧发布时调用一次）：返回值写入
   * `session.subagentEntriesAppended` 帧 payload 的 `model` 字段（additive；undefined =
   * 帧不带该字段）。注入方 = SubagentMirrorHub 的每子代理 last-seen stamp
   * （`() => rec.lastModel`）。
   */
  getModel?: () => string | undefined
}

/**
 * 流状态只读快照（getStreamState 返回形状，与 shared 协议 session.getSubagentStreamState
 * reply payload 逐字段一致——RPC 层路由到对应 tee 原样透传）。
 */
export type SubagentTeeStreamState = {
  /** 该子代理当前有进行中的 assistant 流（未开始/已定稿/已销毁 = false，此时其余字段恒 0/0/[]）。 */
  found: boolean
  /** 当前 assistant 消息序号（从 1 起，message_start 递进）。 */
  msgSeq: number
  /** 当前消息已含到第几条 delta（最后一条 chunk 的 deltaSeq；尚无 delta = -1）。 */
  lastDeltaSeq: number
  /** 当前消息累积全文（textAccumulated 的 split('\n') 形态，与旧 stream_delta payload 的 lines 同形）。 */
  lines: string[]
  /**
   * [subagent-live-stream-resync 修订] tee 放弃标注（additive，缺省不出现）：连续翻译失败
   * 放弃该子代理 tee 分支 → true；此后 live 发布已停止，由 runtime warn + 本字段
   * observability 承载（无前端 UI 呈现，reload 从 pi session/JSONL 恢复完整历史）。
   * seq 空洞不再产生本标注（resync 收敛，found:false 既有语义）。非放弃形态不带本
   * 字段（既有消费方逐字段相等断言不破）。
   */
  degraded?: boolean
}

/** tee 侧轻量帧序状态（与 interpreter 的同名字段同构但独立持有，见类注释）。 */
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

export class SubagentTee {
  /** 行缓冲（镜像帧是行级载荷，拼接后仍按 JSONL 行边界翻译）。 */
  private lineBuffer = ''
  private state: TeeFrameState | null = {
    currentMessageId: undefined,
    toolCallContentIndex: new Map(),
    textAccumulated: '',
    msgSeq: 0,
    deltaSeq: 0,
    inFlight: false,
  }
  private consecutiveFailures = 0
  private _abandoned = false
  /**
   * [subagent-live-stream-resync] seq 空洞后的复位中标志：resync() 置位，handleLine 跳过
   * 所有行直到翻译出 assistant message_start 边界（空洞后唯一无猜测的复位边界——翻译层对
   * user/toolResult 的 message_start 产 noop，见 event-adapter handleMessageStart）。
   */
  private _resyncing = false
  /**
   * [subagent-live-stream-resync] 本次 resync 的 gap 区间（resync() 写入）：退出 resyncing
   * 的边界补发 resync 帧时复用同一区间。
   */
  private _resyncGapFromSeq = 0
  private _resyncGapToSeq = 0
  private readonly virtualId: string

  constructor(private readonly opts: SubagentTeeOptions) {
    // [btw-question D9③ / M1-a 键中段位约定] 虚拟键中段 = owner 会话的 piSessionId。
    // W4a 键统一后 opts.mainSessionId 本身就是 pi 真实会话 id（btw 线按 piId 注册、
    // bus 路由键 = piId）——旧的「btw vid 先 extract 再入键」翻译层删除，直接传参
    // （设计 §3.3.6 迁移表：2 处直接传参之一）。INVAR-1.1 值域断言（中段禁冒号）
    // 对 pi id 恒过。
    this.virtualId = subagentVirtualId(opts.mainSessionId, opts.subagentId)
  }

  /** tee 分支是否已放弃（放弃后读取侧停止喂入，live 流降级快照 + reload 路径）。 */
  get abandoned(): boolean {
    return this._abandoned
  }

  /**
   * tee 是否已放弃（读口名保持 degraded：M3 D6 既有消费方不变；语义收窄 = 仅 tee 放弃态
   * ——seq 空洞已改走 resync 收敛，不再进入本位）。getStreamState 的 degraded 标注同源。
   */
  get degraded(): boolean {
    return this._abandoned
  }

  /**
   * [subagent-live-stream-resync] seq 空洞复位：帧状态全量重置后进入 resyncing 态——
   * 后续行被跳过，直到翻译出 assistant `message.message_start` 边界（handleLine）才恢复
   * live 消费。空洞丢的事件类型不可知；若丢的是 message_start，直接放开 feed 会让后续
   * delta 以「已定稿 msgSeq、deltaSeq = 0」拼到已定稿消息上——tee 侧跳边界是结构性保证。
   *
   * gap 区间（读取侧从镜像 seq 推导，缺省 0/0）随复位保存：退出 resyncing 的边界会
   * 补发一条同区间 resync 帧（见 handleLine），让前端补拉首次重拉后才落盘的 entry。
   *
   * `msgSeq` 保留不重置：它是前端面向的序号，重置会与定稿水位（前端 sealedMsgSeq）碰撞。
   * 幂等（重复调用只重申同一状态）；abandoned / 已 dispose（state=null）时 no-op（放弃态
   * 不复活，空洞收敛让位于真失败）。
   */
  resync(gapFromSeq = 0, gapToSeq = 0): void {
    if (this._abandoned || this.state === null) return
    this._resyncing = true
    this._resyncGapFromSeq = gapFromSeq
    this._resyncGapToSeq = gapToSeq
    this.lineBuffer = ''
    const state = this.state
    state.currentMessageId = undefined
    state.toolCallContentIndex.clear()
    state.textAccumulated = ''
    state.deltaSeq = 0
    state.inFlight = false
  }

  /** 镜像字节入口（同一子代理的读取侧按到达顺序喂入；放弃后为 no-op，resyncing 态内部跳行）。 */
  feed(bytes: Buffer): void {
    if (this._abandoned || this.state === null) return
    this.lineBuffer += bytes.toString('utf-8')
    // 仅处理完整行；残留尾部留缓冲等下一批字节
    let nl = this.lineBuffer.indexOf('\n')
    while (nl !== -1) {
      const line = this.lineBuffer.slice(0, nl)
      this.lineBuffer = this.lineBuffer.slice(nl + 1)
      if (line.trim().length > 0) {
        this.handleLine(line)
        if (this._abandoned) return
      }
      nl = this.lineBuffer.indexOf('\n')
    }
  }

  /** 销毁实例（子代理结束/通道关闭时读取侧调用）：缓冲全释放。幂等。 */
  dispose(): void {
    this.state = null
    this.lineBuffer = ''
  }

  /**
   * 流状态查询入口（B2 subagent-stream-chunk §4.2，session.getSubagentStreamState RPC 的
   * 数据源）：同步读当前流状态的只读派生视图，返回形状与 reply payload 逐字段一致——RPC 层
   * 原样透传，不再二次派生视图。
   *
   * - found = 有进行中的 assistant 流（message_start 已见且未 message_end）。未开始 /
   *   已定稿 / dispose 后 = false，其余字段按协议恒 0 / 0 / []；
   * - lastDeltaSeq = 当前消息已含到第几条 delta（最后一条 chunk 的 deltaSeq = 已发条数-1；
   *   尚无 delta = -1——消费端 expectedDeltaSeq 重置为 水位+1 = 0，首条 chunk 不被去重误丢）。
   * - degraded = [M3 D6] 镜像降级标注（仅在 true 时出现，additive）。
   *
   * 无锁：JS 事件循环单线程，与 feed 消费同一调用队列串行，读到的三字段出自同一状态刻度
   * （执行结构本身保证一致）。不保留任何 delta 历史或切分边界索引——拉取语义是「当前全量
   * 状态」，不是「历史区间」。
   */
  getStreamState(): SubagentTeeStreamState {
    const state = this.state
    if (state === null || !state.inFlight) {
      return this.degraded
        ? { found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [], degraded: true }
        : { found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] }
    }
    const snapshot: SubagentTeeStreamState = {
      found: true,
      msgSeq: state.msgSeq,
      lastDeltaSeq: state.deltaSeq - 1,
      lines: state.textAccumulated.split('\n'),
    }
    if (this.degraded) snapshot.degraded = true
    return snapshot
  }

  /**
   * resync 退出边界判定（review BL-2/DG-2）：
   * - assistant message_start：翻译层对 user/system/toolResult 的 message_start 产 noop
   *   （event-adapter handleMessageStart），故「可见的 message_start」恒为 assistant 消息开始；
   * - assistant message_end：自包含 entry（不依赖帧累积状态），尾段空洞（末条 assistant 消息
   *   内，无后续 message_start）靠它退出 resync 并消费 entry。
   * run/turn 收尾（agent_end/turn_end，pi 侧 NULL_EVENTS 翻译为空）是最后一档强制退出点，
   * 由 handleLine 结合原始 event.type 判定——否则 _resyncing 永不清位、第二条 resync 帧
   * 永不发出，末条消息在已打开 drawer 静默缺失。
   */
  private isResyncExitBoundary(translated: PiTranslatedEvent[]): boolean {
    return translated.some((ev) => {
      if (ev.kind !== 'message') return false
      if (ev.message.type === 'message.message_start') return true
      if (ev.message.type !== 'message.message_end') return false
      const entry = (ev.message.payload as { entry?: unknown }).entry as PiMessageEntry | undefined
      return entry?.message?.role === 'assistant'
    })
  }

  /**
   * resync 态门禁（review BL-2/DG-2）：非退出边界返回 false（调用方丢弃本事件）；退出边界
   * 清位并补发一条同区间 resync 帧后返回 true。run 收尾（agent_end/turn_end，翻译为空）
   * 无 message 边界时强制退出（warn 留痕）。
   */
  private tryExitResync(translated: PiTranslatedEvent[], eventType: string): boolean {
    const boundarySeen = this.isResyncExitBoundary(translated)
    const runEnded = eventType === PI_EVENT.agentEnd || eventType === PI_EVENT.turnEnd
    if (!boundarySeen && !runEnded) return false
    this._resyncing = false
    if (!boundarySeen) {
      logger.warn(
        `[subagent-tee] resync exited at run end without message boundary subagentId=${this.opts.subagentId} event=${eventType}`,
      )
    }
    // [resync 退出边界补拉] 首次 resync 帧到达瞬间前端就发起第一次历史重拉，早于空洞后
    // assistant entry 落盘（pi 在 message_end 才写 JSONL）——那段 entry 的 message_end 在
    // resyncing 期已被跳过。退出边界补发一条同区间 resync 帧，让前端在落盘后再拉一次
    // 补齐（与首次 resync 帧共用前端 Trailing 去重：连续两次合并为在途一轮 + settle 后
    // 补跑一次）。只在此发一次——mirror 的 gap 检测只对 seq 帧生效，不会因本帧再触发。
    this.opts.publish(this.opts.mainSessionId, {
      type: 'session.subagentStreamResync',
      payload: {
        sessionId: this.opts.mainSessionId,
        subagentId: this.opts.subagentId,
        gapFromSeq: this._resyncGapFromSeq,
        gapToSeq: this._resyncGapToSeq,
      },
    })
    return true
  }

  private handleLine(line: string): void {
    // W1 同款隔离边界：单事件（单行）失败只丢弃本事件。JSON.parse 失败（坏字节/半行）、
    // translate 抛错、entry 形态异常、publish 抛错都落这里——后续事件照常。
    try {
      const event = JSON.parse(line) as PiEvent
      if (typeof event !== 'object' || event === null || typeof event.type !== 'string') {
        throw new Error(`not a pi event object (type=${String((event as { type?: unknown }).type)})`)
      }
      const state = this.state!
      const entries: Array<PiEntry | PiToolCallEntryForm> = []
      const translated = translate(event, this.virtualId)
      if (this._resyncing && !this.tryExitResync(translated, event.type)) {
        // 跳过不是翻译失败：成功 translate 后主动丢弃，不向放弃阈值累积。
        this.consecutiveFailures = 0
        return
      }
      for (const ev of translated) {
        this.consumeEvent(ev, state, entries)
      }
      if (entries.length > 0) {
        // [quota-call-refresh §G2] 帧 model = 该子代理当前生效模型（孙进程自报，禁归因到
        // 主 agent 当前模型——裁决③）。thunk 缺席/返回 undefined → 帧不带该字段（旧形态）。
        const model = this.opts.getModel?.()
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
      this.consecutiveFailures = 0
    } catch (err: unknown) {
      this.consecutiveFailures += 1
      // 字节 tail：截原文而不是序列化异常对象，保留现场
      const tail = line.length > TEE_LOG_TAIL_BYTES ? `${line.slice(0, TEE_LOG_TAIL_BYTES)}…` : line
      logger.warn(
        `[subagent-tee] event dropped (isolated) subagentId=${this.opts.subagentId} consecutive=${this.consecutiveFailures} tail=${tail} ${toErrorMessage(err)}`,
      )
      if (this.consecutiveFailures >= TEE_MAX_CONSECUTIVE_FAILURES) {
        this._abandoned = true
        logger.warn(
          `[subagent-tee] abandoned after ${this.consecutiveFailures} consecutive failures subagentId=${this.opts.subagentId} — drawer degrades to snapshot/reload`,
        )
        this.dispose()
      }
    }
  }

  /**
   * 单个翻译事件消费：提取 entry 形态 / 维护 text 累积与锚点缓存。
   *
   * 只提取 GUI 可见载体（message_end 的 message entry、tool_execution_* 的 toolCall/
   * toolResult entry、text_delta 的打字机）；interpreter 的副作用类事件（diff/hook/
   * 回写/status 路由）对只读旁路无意义，全部跳过——tee 不回写任何 session 状态。
   */
  private consumeEvent(ev: PiTranslatedEvent, state: TeeFrameState, entries: Array<PiEntry | PiToolCallEntryForm>): void {
    switch (ev.kind) {
      case 'message': {
        const t = ev.message.type
        if (t === 'message.message_start') {
          // 新 assistant 消息：记录挂载目标 + 重置 text 累积（上一条的中间态已被其
          // message_end 的 entry 定稿取代）。B2 chunk 契约：消息边界推进——msgSeq 递进
          //（从 1 起）、deltaSeq 归零、流进入 in-flight。翻译层对 user/system/toolResult
          // 的 message_start 产 noop（event-adapter handleMessageStart），此处只见 assistant
          // turn，msgSeq 即每子代理 assistant 消息序号。
          const messageId = (ev.message.payload as { messageId?: unknown }).messageId
          state.currentMessageId = typeof messageId === 'string' ? messageId : undefined
          state.textAccumulated = ''
          state.msgSeq += 1
          state.deltaSeq = 0
          state.inFlight = true
          return
        }
        if (t === 'message.text_delta') {
          const delta = (ev.message.payload as { delta?: unknown }).delta
          if (typeof delta !== 'string') return
          // B2：内容改走增量 chunk（delta 原样转发 + 双序号标识拼合位置）。R 路径不再产生
          // 携带 lines 全文的 stream_delta（该形态余留 W 路径产生端）。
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
          // 0..deltaSeq-1 拼接」——publish 抛错走 W1 单事件隔离丢弃时两者同步不含本条，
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
            // 协议已登记 msgSeq?: number（additive）——本地交叉类型把可选收窄
            // 为必填，防清除帧漏带 msgSeq 时静默通过类型检查。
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
        return
      }
      case 'tool-call-index':
        state.toolCallContentIndex.set(ev.toolCallId, ev.contentIndex)
        return
      case 'tool-call-start': {
        // 锚点补齐对齐 interpreter handleToolCallStart（无 hook——tee 是只读旁路，input 原样）
        const contentIndex = state.toolCallContentIndex.get(ev.toolCallId)
        if (contentIndex !== undefined) ev.entry.contentIndex = contentIndex
        if (state.currentMessageId !== undefined) ev.entry.messageId = state.currentMessageId
        state.toolCallContentIndex.delete(ev.toolCallId)
        entries.push(ev.entry)
        return
      }
      case 'tool-call-end':
        entries.push(ev.entry)
        return
      default:
        // turn-start/turn-end/status/hook/... 等：tee 不做编排副作用，entry 载体已在
        // message/tool-call 分支覆盖
        return
    }
  }
}
