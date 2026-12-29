/**
 * HandoffService —— fast-handoff 功能的 runtime 编排层（agent-driven）。
 *
 * 职责：用户在源 session 点 handoff → runtime 让源 session 跑一个 handoff turn
 * （pi agent 根据 HANDOFF_PROMPT_TEMPLATE 生成 handoff 文档）→ runtime 从
 * turn-end 终态帧提取文档文本 → 新建空白 session → 注入文档首条 → 广播跳转。
 *
 * 与旧同步拼字符串实现的区别：主 session 的 pi 全程跑一个 agent turn 生成文档，
 * 而非 runtime 自行 assembleHandoffDoc。文档质量交给 agent，runtime 只负责编排
 * （prompt / 监听 turn-end 终态帧 / 提取 text / 创建新 session / 注入 / 广播）。
 *
 * 完成判定：runHandoff 等待源 session 的 turn-end 终态帧（event-adapter 翻译形态，
 * 或 abort / pi 中途退出），提取最终文本作为 doc。
 *
 * [pi1-disposition-chat-flow U3② / D15.1] 事件消费形态：原直听 pi 原始 agent_end
 * （pi 词汇泄漏进 services，且首个 agent_end 即收尾——pi 出错自动重试场景 stdout 流
 * 有多个 agent_end，第一个失败轮就把 handoff 判死：空文档 reject 或以错误文本建会话，
 * 即「重试误杀」）。现经 event-adapter 的 projectHandoffTurnEnd 消费翻译后的内部
 * turn-end 帧，混合案 a+ 两处过滤同一监听器：
 * ① `willRetry: true`（pi 自动重试的中间失败帧）→ 跳过等待下一轮（完备性前提：重试
 *   耗尽判定恒返回 false，最后一帧恒 willRetry=false——pi agent-session.js 实读）；
 * ② 终态帧 `stopReason === 'error'` → 拒绝（mid-stream 失败的错误消息可保留部分正文，
 *   不能把错误文本当交接文档注入新会话）。溢出续跑场景的残余误杀（干净 reject）登记
 *   接受（Q8 裁决）。
 *
 * 失败经 message.error 通道广播到源 session 对话流；失败 / abort / exit 经
 * Promise reject 抛出。
 *
 * [HISTORICAL] BLOCKER 2 注释保留：runHandoff 创建新 session 后除广播
 * session.handoffComplete 外的列表送达面——E 程序触发点 #11 起为双 upsert（src 的
 * handedOffTo + new 入列表，publisher 增量通道）；断连窗口丢帧的侧栏恢复 = renderer
 * 重连 sendInitialState 拉取快照（ADR-0097 拉为主）。
 */
import type { IMessageBroker } from '../interfaces.js'
import type { IMessageBus } from './message-bus/message-bus.js'
import type { SessionService } from './session/session-service.js'
import type { IPiEngine } from './ports/pi-engine.js'
// [chat-flow-consistency R1 裁决] handingOff 第四维置位/复位经 occupancy 转移原语（唯一写点）
import { applySessionOccupancyTransition } from './session/event-interpreter.js'
import { projectHandoffTurnEnd } from '../infra/pi/event-adapter.js'
import { buildHandoffPrompt, sanitizeReply } from './handoff-prompt.js'
import { wrapWithXmlTag } from './handoff-formatter.js'

/**
 * 空串/非 string 归一 undefined（D6 源生效值读取用）：restore 播种在源不可知时写 '' 占位，
 * '' 属 nullish 检查不拦截的 falsy 值——直传 `override ?? 默认` 链会以 '' 短路吞掉后续档。
 * 与 session-lifecycle.ts 的同名单函数语义一致（两文件各自持有：跨文件抽共享避免
 * handoff-service 反向依赖 session-lifecycle 内部）。
 */
function nonEmptyStr(v: string | undefined): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined
}

interface HandoffServiceOpts {
  sessionService: SessionService
  broker: IMessageBroker
  /**
   * [chat-flow-consistency R1] occupancy state-topic 广播通道（session.occupancy 帧走
   * bus.publish = 实时广播 + 快照写入/重订阅回放双路径，与转移原语的其余挂点同通路）。
   * handingOff 维置位/复位经转移原语消费（缺省 null = 静默跳过广播，状态照写——与原语
   * 其他挂点的 null-safe 惯例一致）。
   */
  messageBus?: IMessageBus | null
  /**
   * 摘要增量 upsert（E 程序触发点 #11，G2 方案 B）：handoff 后双 upsert —— src
   * （handedOffTo 字段变化）+ new（新会话入列表）。帧丢失收敛 = WS 重连时
   * sendInitialState 拉取快照（旧整表广播的恢复机制职责由拉取承接，ADR-0097）。
   */
  notifySessionChanged: (sessionId: string) => void
  /**
   * push id 生成器（与 broker 其他广播点一致，避免 Date.now() 碰撞）。
   */
  nextPushId: () => string
}

/**
 * 源 pi 进程退出探测：pi 在 handoff turn 中途崩溃（prompt 已 ack 但未发 agent_end）时，
 * 既无 agent_end 事件也无 reject 信号能让 agentEndPromise settle。经 IPiEngine.onExit
 * （多播订阅，rpc-client 进程退出时触发）事件化检测，命中即 reject（'handoff: source pi
 * exited'），零轮询。
 *
 * [HISTORICAL] 旧实现用 2s 轮询 srcClient.exited，因为 onExit 当时是单槽覆盖语义，
 * 再注册会顶掉 ProcessManager 的清理回调；onExit 改 Set 多播后轮询失去存在理由。
 */

/**
 * 进行中的 handoff 句柄。存入 inflight Map，供 abortHandoff 取消用。
 *
 * detachListener：从 srcClient.onEvent 卸载事件监听。
 * detachExitWatcher：退订源 pi 退出监听（W3，onExit 多播订阅的 unsubscribe）。
 * resolve/reject：agentEndPromise 的两个端，由 turn-end 终态帧或 abort/exit 触发。
 * srcClient：源 session 的 IPiEngine，abort 时调 .abort() 取消 pi turn。
 */
interface InflightHandoff {
  detachListener: () => void
  detachExitWatcher: () => void
  resolve: (doc: string) => void
  reject: (err: Error) => void
  srcClient: IPiEngine
}

export class HandoffService {
  /** per-session 进行中状态。同一 session 不可并发 handoff。 */
  private readonly inflight = new Map<string, InflightHandoff>()
  /**
   * 已 abort 的 session id 集合（跨 inflight 生命周期）。
   *
   * 背景：abort 与 pi agent_end 是竞态。agent_end 可能在 abort 的 reject 到达前先触发 finalize('resolve', doc)
   * （settled 标志让后续 abort reject 变 no-op），runHandoff 拿到部分文档继续创建新 session——
   * 用户点了取消却看到半截文档到了新 session。
   *
   * 修复：abortHandoff 把 srcSessionId 加入此 Set。runHandoff 在拿到 doc 后、创建新 session 前
   * 检查此 Set，命中则 throw 'handoff aborted' 阻断后续（不 create / 不注入 / 不广播 complete）。
   * 检查后立即 delete（避免 Set 无限增长 + 同 session 下次 handoff 正常工作）。
   */
  private readonly abortedSessions = new Set<string>()
  private readonly opts: HandoffServiceOpts

  constructor(opts: HandoffServiceOpts) {
    this.opts = opts
  }

  /**
   * 触发 handoff：让源 session 跑 handoff turn 生成文档，新建 session，注入文档，广播完成。
   *
   * 流程：
   * 1. 并发检查（inflight Map）。
   * 2. getHistory 判空（无历史不可 handoff）。
   * 3. getSession 取 cwd + label。
   * 4. ensureActive 拿源 session 的 IPiEngine。
    * 5. 注册事件监听（projectHandoffTurnEnd 派生视图消费，U3②）+ exit 探测，建 agentEndPromise（W3/W4）。
   *    settle（resolve/reject）前先 cleanupInflight 移除 entry，关闭 settle 后到 finally
   *    之间 abort 仍生效的窗口。
   * 6. fire-and-forget 发送 handoff prompt（await 只确认 pi 收到 ack）。
   * 7. 等 agentEndPromise。
   * 8. 成功 → 新建 session + markHandedOff + 注入 doc + 广播。
   *
   * @param srcSessionId 源 session id
   * @param reply 可选的用户备注（sanitize 后追加到 prompt 末尾）
   * @param options Staging Mode（ADR-0056）：modelOverride/thinkingOverride 仅作用于新建的承接 session，
   *   源 session 的 handoff turn 仍用源 session 自身模型（override 不影响源 turn）。
   * @throws 已有进行中 handoff / 历史为空 / session 不可用 / agent 产空文档 / abort
   */
  async runHandoff(
    srcSessionId: string,
    reply?: string,
    options?: { modelOverride?: string; thinkingOverride?: string },
  ): Promise<void> {
    // 1. 并发检查：同一 session 不可并发 handoff
    if (this.inflight.has(srcSessionId)) {
      throw new Error(`handoff already in progress for session ${srcSessionId}`)
    }

    // 1.5 清理上次 handoff 残留的 aborted 标记。上次 abort 若在 agentEndPromise reject 路径
    // 结束（未走到 8.5 检查点），abortedSessions 会残留 → 本次正常 handoff 在 8.5 误判 throw。
    // 此处清理保证每次 runHandoff 从干净状态开始（inflight 检查已确保上次 handoff 不在跑）。
    this.abortedSessions.delete(srcSessionId)

    // 2. 获取对话历史（兼容离线 session，走文件尾读）—— 仅用于判空
    const { messages } = await this.opts.sessionService.getHistory(srcSessionId)
    if (!messages || messages.length === 0) {
      throw new Error('handoff: no history to handoff')
    }

    const srcSession = this.opts.sessionService.getSession(srcSessionId)
    if (!srcSession) {
      throw new Error('handoff: source session not found')
    }
    const srcLabel = srcSession.label || srcSessionId
    const srcCwd = srcSession.cwd

    // 4. 拿源 session 的 IPiEngine（不存在则 restore）
    const srcClient = await this.opts.sessionService.ensureActive(srcSessionId)

    // 5. 建 agentEndPromise + 注册 inflight（监听 + exit 探测；无超时——turn 等待挂到
    // 终态帧 / abort / pi 退出，时间机制删除裁决）。
    // agentEndPromise 是唯一的等待支路：turn-end 终态帧 resolve、abort / exit reject
    // 都经它的 resolve/reject 完成（abortHandoff 共享 reject 句柄）。
    //
    // W4：settle 路径（turn-end 终态帧 / exit）在调用 resolve/reject 之前
    // 先 cleanupInflight 把 entry 从 Map 移除，否则 turn-end 终态帧 resolve 后到 runHandoff 的
    // finally 之间（仍在 await agentEndPromise 之后、cleanup 之前的微任务窗口）abortHandoff
    // 仍能拿到 entry 调 reject（已 resolved 的 promise，no-op）+ 广播 handoffAborted，
    // 随后 runHandoff 继续广播 handoffComplete → 前端先 aborted 再 complete，UX 抖动。
    // settle 先 cleanup 后，abort 在该窗口拿到 undefined（no-op，不广播）。
    const agentEndPromise = new Promise<string>((resolve, reject) => {
      // settled 防止 resolve/reject 被多次调用（listener + exit 两路可能并发）。
      let settled = false
      const finalize = (action: 'resolve' | 'reject', value: string | Error): void => {
        if (settled) return
        settled = true
        // W4：resolve/reject 之前先清 inflight，关闭「settle 后到 finally 之间 abort 仍生效」窗口。
        this.cleanupInflight(srcSessionId)
        if (action === 'resolve') resolve(value as string)
        else reject(value as Error)
      }

      const detachListener = srcClient.onEvent((event) => {
        // [U3②/D15.1] 消费 event-adapter 翻译后的内部 turn-end 帧（原直听 pi 原始
        // agent_end 已退役——事件名字面量与 Pi 词汇归零，重试误杀随两处过滤修复）。
        const frame = projectHandoffTurnEnd(event, srcSessionId)
        if (!frame) return
        // 过滤①（混合案 a+）：willRetry=true 是 pi 自动重试的中间失败帧——跳过等下一轮
        //（重试耗尽帧恒 willRetry=false，终态必经下方两分支收尾）。
        if (frame.willRetry) return
        // 过滤②：终态失败帧拒绝——mid-stream 失败可保留部分正文，不能把错误文本当
        // 交接文档注入新会话（Q8 裁决补的残余缺口）。
        if (frame.stopReason === 'error') {
          finalize('reject', new Error('handoff: agent run failed (stopReason=error)'))
          return
        }
        const doc = frame.content ?? ''
        if (!doc) {
          finalize('reject', new Error('handoff: agent produced empty document'))
          return
        }
        finalize('resolve', doc)
      })
      // W3：源 pi 退出探测（事件化）。pi 在 handoff turn 中途崩溃（prompt 已 ack 但无
      // agent_end）时无事件能让 promise settle，onExit 命中即 reject。
      const detachExitWatcher = srcClient.onExit(() => {
        finalize('reject', new Error('handoff: source pi exited'))
      })
      this.inflight.set(srcSessionId, {
        detachListener,
        detachExitWatcher,
        resolve: (doc: string) => finalize('resolve', doc),
        reject: (err: Error) => finalize('reject', err),
        srcClient,
      })
      // [chat-flow-consistency R1 裁决] handingOff 维置位（'handingOff-start'）：交接编排
      // 在途 = occupancy 第四维权威态（与 turn 维正交——handoff turn 在跑时 turn=generating
      // 与 handingOff=true 并存，互不替代）。置位与 inflight 注册同点（在途窗口起点）；
      // laneOf 读该维挂 queued（交接期新消息暂存，交接完成后自动投出）。四维独立写无顺序
      // 依赖（s9a：handingOff 先置、turn 后到无竞态）。复位唯一收束点 = cleanupInflight。
      const startedSession = this.opts.sessionService.getSession(srcSessionId)
      if (startedSession) {
        applySessionOccupancyTransition(startedSession, this.opts.messageBus ?? null, 'handingOff-start')
      }
    })

    // B1（wave:perf-w08 删除）：原此处广播 session.handoffStarted 到源 session 对话流。
    // 02 文档 D1-1 定案删除——前端无消费方（core/src/domain/chat/useChat.ts 已删
    // 「正在交接…」处理，仅剩注释），广播是每 handoff 一次的无效盲发。
    // protocol.ts 的类型定义保留（02 文档无删类型定案；W09 接口收敛时统一处置）。

    let doc: string
    try {
      // 6. fire-and-forget 发送 handoff prompt（await 只确认 pi 收到 ack，不等 turn 完成）
      // B3：buildHandoffPrompt 不再接受 reply 参数，reply 改为新 session 开场消息
      await srcClient.prompt(buildHandoffPrompt())

      // 7. 等结果（turn-end 终态帧 resolve / abort 或 pi 退出 reject）
      doc = await agentEndPromise
    } finally {
      // 8. 清理 inflight（无论成功 / 失败 / abort）
      this.cleanupInflight(srcSessionId)
    }

    // 8.5 abort 阻断检查（跨 finalize/inflight 生命周期）。
    // agent_end 与 abort 竞态时 agent_end 可能先 resolve（settled 让 abort reject 变 no-op），
    // 此时 doc 是部分文档。检查 abortedSessions：用户已表达取消意图，不再创建新 session / 注入 / 广播。
    // 检查后立即 delete（避免 Set 增长 + 同 session 下次 handoff 不受影响）。
    if (this.abortedSessions.has(srcSessionId)) {
      this.abortedSessions.delete(srcSessionId)
      throw new Error('handoff aborted')
    }

    // 9. 新建空白 session（复用源 cwd）
    // Staging Mode（ADR-0056）：透传 modelOverride/thinkingOverride 让承接 session 用用户当前选定模型/思考等级，
    // 而非全局默认。源 session 的 handoff turn 已用自身模型跑完，不受此 override 影响。
    // D6（state-truth-sync C5）：staging 未传时承接 session 继承源 session 当前生效
    // model+thinkingLevel——链 = `staging override > 源当前生效值 > 全局默认`。
    // 刻意不新增 preset 继承档：handoff 现状不传 presetId（承接走无 preset 的 create），
    // 新增 preset 档会让承接 session 首次继承源 preset 的 tools/noSkills 全套限制——夹带行为变更。
    // A'（2026-08-24）：persistLabel=true —— "handoff from X" 是语义性承接名，持久化到
    // session_info 且防 auto-rename 覆盖（承接会话名不应被 LLM 标题改写）。
    // 缺陷 C 修复（sidecar-binding-sync 决策 1 矩阵 handoff 列）：承接 session 继承源 project
    // 归属——工作主体留在用户逻辑分组，与 fork 归属继承 / cwd 继承对称。projectId 已收编进
    // IManagedSessionView（照 handedOffTo 先例），直接读；源无归属时 undefined，
    // create 内部不触发 project 分支（行为与现状一致，归默认项目）。
    const srcProjectId = srcSession?.projectId
    // 源真值在 handoff turn 完成后读取（此时源必已 ensureActive，内存实例恒命中）：
    // switchModel/setThinkingLevel 对 session.modelId/thinkingLevel 的直写 + ReplicatedState
    // 收敛保证内存实例是当前生效值。承接 session 的 hydrate/sidecar 持久化由 create 路径按
    // options（modelOverride/thinkingOverride）既有形态写入，与 staging override 路径同构。
    const srcEffective = this.readSourceEffectiveBinding(srcSessionId)
    const newSession = await this.opts.sessionService.create(srcCwd, `handoff from ${srcLabel}`, {
      persistLabel: true,
      modelOverride: options?.modelOverride ?? srcEffective.modelId,
      thinkingOverride: options?.thinkingOverride ?? srcEffective.thinkingLevel,
      projectId: srcProjectId,
      // R2：handoff 目标侧首个持久来源事实（origin.sourceSessionId = 源 session id）。
      origin: { kind: 'handoff', sourceSessionId: srcSessionId },
    })
    const newId = newSession.id

    // 10. 标记源 session 已交接
    this.opts.sessionService.markHandedOff(srcSessionId, newId)

    // 11. 注入 doc 触发新 session turn（fire-and-forget：await 只确认 pi 收到 ack）
    // B2：用 wrapWithXmlTag 包装 doc，让新 session 能识别 handoff 文档边界
    // B3：reply 作为开场消息追加到 doc 之后（sanitize 后）
    const newClient = await this.opts.sessionService.ensureActive(newId)
    const wrappedDoc = wrapWithXmlTag(doc, srcLabel)
    const finalPrompt = reply
      ? `${wrappedDoc}\n\n${sanitizeReply(reply)}`
      : wrappedDoc
    await newClient.prompt(finalPrompt)

    // 12-13. 广播（先 sessionList 再 handoffComplete，保证重连恢复）。
    // DM3 协议变更：payload 移除 doc 和 reply 字段（doc 已注入新 session，无需广播）。
    // W5：payload 不含 sessionId——协议类型 ServerMessageMapBase['session.handoffComplete']
    // 只有 srcSessionId/newSessionId/sourceLabel。多塞的 sessionId 被前端 routeInbound
    // 隐式当路由字段（按 sessionId 走 dispatchSession 而非 dispatchGlobal），是「碰巧能工作」
    // 非设计：前端 useHandoffEffect 用 onGlobalType 订阅，本就走 global 通道。去掉 sessionId
    // 让 routeInbound 正确分流到 dispatchGlobal。
    // E 程序触发点 #11：双 upsert（src 的 handedOffTo + new 入列表）。
    this.opts.notifySessionChanged(srcSessionId)
    this.opts.notifySessionChanged(newId)
    this.opts.broker.broadcast({
      type: 'session.handoffComplete',
      id: this.opts.nextPushId(),
      payload: {
        srcSessionId,
        newSessionId: newId,
        sourceLabel: srcLabel,
      },
    })
  }

  /**
   * 取消进行中的 handoff。
   *
   * 1. inflight 无记录 → no-op return false（幂等；返回 false 让 handler 区分 no-op）。
   * 2. 有记录 → 调 srcClient.abort() 取消 pi turn（失败兜底 console.warn，不 rethrow）。
   * 3. 调 entry.reject 触发 finalize（内部 clearTimeout + clearInterval + detachListener
   *    + Map.delete），让 runHandoff 的 agentEndPromise reject 'handoff aborted'。返回 true。
   *
   * W1：返回 boolean——handler 仅当真正 abort 了（inflight 有 entry）才广播
   * session.handoffAborted（前端当前零消费，广播为语义记录保留；仅真实 abort 才广播，
   * 避免 no-op 噪声帧）。
   *
   * @param srcSessionId 源 session id
   * @returns 是否真正执行了 abort（true=有 inflight 已中断；false=no-op，无 inflight）
   */
  async abortHandoff(srcSessionId: string): Promise<boolean> {
    const entry = this.inflight.get(srcSessionId)
    if (!entry) {
      // 竞态窗口：agent_end 先 finalize（cleanupInflight 移除 entry），abort 随后到达。
      // 仍标记 aborted，让 runHandoff 的 abortedSessions 检查阻断半文档泄漏到新 session。
      this.abortedSessions.add(srcSessionId)
      return false
    }
    // 标记 aborted（跨 inflight 生命周期）：即使 agent_end 已先 resolve（竞态），runHandoff
    // 在创建新 session 前检查此 Set 会 throw 阻断。不加此标记则 abort 在 settled 后变 no-op，
    // 半截文档仍会到新 session。
    this.abortedSessions.add(srcSessionId)
    try {
      await entry.srcClient.abort()
    } catch (e) {
      // ES4 兜底：pi 进程可能已退出，abort 失败不应阻塞 abort 流程。
      console.warn('[handoff] abort failed:', e)
    }
    // reject 经 finalize 完成 cleanup（clearTimeout + clearInterval + detach + delete）。
    // finalize 内 settled 标志保证 abort 与并发的 agent_end / exit 不会重复 settle。
    entry.reject(new Error('handoff aborted'))
    return true
  }

  /**
   * 读源 session 当前生效 model + thinkingLevel（D6 / state-truth-sync C5 源真值档）。
   *
   * 读取链与 fork 的 resolveForkSourceEffectiveBinding 同构（W-RT-5 双源模式）：
   * 1. 活跃内存实例优先——handoff 源必已 ensureActive（runHandoff 第 4 步），getSession
   *    命中 ManagedSession 实例；switchModel/setThinkingLevel 的 modelId/thinkingLevel
   *    直写 + ReplicatedState 收敛保证它是当前生效值；
   * 2. 回落扫描 meta 值（findScannedSession 反向读 JSONL 真源，防御性兜底——内存实例
   *    在 restore 播种空串等形态下字段级缺值时取扫描值）。
   * 字段级独立走链；两档皆缺（E9）→ undefined，调用方回落 create 的全局默认（现行为，不劣化）。
   */
  private readSourceEffectiveBinding(srcSessionId: string): { modelId?: string; thinkingLevel?: string } {
    const active = this.opts.sessionService.getSession(srcSessionId)
    const scanned = this.opts.sessionService.findScannedSession(srcSessionId)
    return {
      modelId: nonEmptyStr(active?.modelId) ?? nonEmptyStr(scanned?.modelId),
      thinkingLevel: nonEmptyStr(active?.thinkingLevel) ?? nonEmptyStr(scanned?.thinkingLevel),
    }
  }

  /**
   * 清理 inflight 句柄（clearTimeout + clearInterval + detach + Map.delete）。
   * runHandoff 的 finally 块 + agentEndPromise 内 finalize（W4）+ abortHandoff 经
   * reject→finalize 三处调用，保证成功 / 失败 / 抛错 / abort / settle 路径都清理。
   *
   * [chat-flow-consistency R1] handingOff 维统一复位点：inflight 条目生命周期与「handoff
   * 在途」精确同界（条目存在 ⇔ 源 session 正在跑 handoff turn），occupancy.handingOff 的
   * 复位与条目移除同点收束——complete / abort / 超时 / 源 pi 退出（onExit 探测）全部 settle
   * 路径必经 finalize→cleanupInflight，单点复位消灭散点漏复位（前端 handingOff 状态 = occupancy
   * 派生读口；[chat-flow-consistency §6 裁决表「状态机｜交接在途状态归属」行] 前端 Set 平行存储退役后，
   * 本复位经 occupancy 帧
   * 即前端权威态更新，广播丢失悬挂缺陷不再有第二存储需要兜底，special-flows 缺陷 9）。源 pi
   * 进程死亡链的四维全复位由
   * session-service onSessionExit 的 'full-reset' 行兜底（本复位先行幂等无害）。
   */
  private cleanupInflight(srcSessionId: string): void {
    const entry = this.inflight.get(srcSessionId)
    if (!entry) return
    entry.detachExitWatcher()
    entry.detachListener()
    this.inflight.delete(srcSessionId)
    // handingOff 维复位（'handingOff-end'）：session 已由 runHandoff 第 4 步 ensureActive，
    // 内存实例必在；防御性判空（实例先被删的异常时序）安全跳过。
    const srcSession = this.opts.sessionService.getSession(srcSessionId)
    if (srcSession) {
      applySessionOccupancyTransition(srcSession, this.opts.messageBus ?? null, 'handingOff-end')
    }
  }
}
