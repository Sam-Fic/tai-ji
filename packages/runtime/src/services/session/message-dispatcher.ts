/**
 * MessageDispatcher — 从 session-service 巨石拆出的消息派发职责。
 *
 * 负责:sendMessage / abort + sendMessageHook 注册 + bash 通道（BashDispatcher
 * 协作类持有）。[C2 /compact 后台化] 同步 compact 编排（compact / rejectCompactIfBusy /
 * busyCompactReason，含 compacting-start 置位与 compacting-end 兜底复位）已退役——GUI
 * 手动压缩改走 session.compactBackground fire-and-forget（session-service 直投内部命令），
 * 压缩生命周期前端态仍由 interpreter 从 pi compaction_start/compaction_end 事件唯一编排。
 *
 * [投递所有权内核 u2] 用户消息路径（sendMessage）**内核化**：投递所有权移交
 * SessionDeliveryRegistry（D1 单一所有者）——本类保留「BeforeSend hook 拦截 + 入口 touch +
 * 错误范围编排」，投递交由 `registry.submit()`（lane 判定 + 裸标记 + 内核 FIFO + 两阶段回执
 * 全在注册表/内核侧）。退役路径：busy 预检（rejectBusyPrecheck）、send.rejected 广播（budy
 * 类拒绝转译）、markSessionActive 三副作用（迁至注册表 deliverOne 的出站交接点，§3.4+ 表）、
 * skill 注入（迁至同一交接点——注入器所有权随出站交接点走）。保留范围：BeforeSend hook
 * （提交前）、入口 touchActivity（idle-pi-reclamation D6-1）。pi busy 类拒绝识别函数
 * classifyPromptRejection 定义与消费均在注册表（session-delivery-registry.ts）。
 * [occupancy D2 拒绝转译] 错误分类迁移后由注册表的出站交接 catch 面消费（D6）。
 * [HISTORICAL] sendSubagentMessage(marker 拼装分支)已删除(composer 四符号设计 D2)——
 * 定向消息改走 session-service.subagentAction 直发 client.prompt,不经本骨架。
 * [MF-1-8 退役] steerMessage / followUpMessage 转发路径已删除——renderer/core 消费方经
 * delivery.submit 统一提交（u3b），协议侧 message.steer / message.follow_up 条目随
 * runtime transport 路由删除同批退役（u5a 退役条件兑现）。
 * 注：bash 通道（sendBash / abortBash）不经 LLM turn、不经投递内核，行为不变
 * （设计 §1.3 In/Out：bash 通道不在本期改造面）；[MF-1-10] 实现整体搬移至
 * bash-dispatcher.ts，本类构造持有并保持公开签名不变。
 *
 * 依赖经构造注入:svc(dispatcher 窄接口 IDispatcherSessionOps,按消费者收窄——
 * 调用点实测 6 方法,见 session-internal.ts)、
 * pm(getClient / 进程操作)、messageBus(发布,wave:perf-w09 接口收敛——
 * dispatcher 只依赖 publish 抽象,broker 依赖已删除:命令编排消息全部是
 * session 级 push 型,单通道走 bus 定向发布,broadcast 双写路径已收敛)。
 * delivery（[MF-1-7 装配收编] 投递注册表）：经 setDeliveryRegistry 后置注入（组合根装配序：
 * 注册表创建晚于 SessionService/本类构造，后置注入对齐 setMessageBus 先例）——原进程内
 * 活动槽（getActiveDeliveryRegistry）已删除，依赖在 setter 可见。
 */
import { randomUUID } from 'node:crypto'
import type { IDispatcherSessionOps } from './session-internal.js'
import { runDestroyStepIsolated } from './session-entry-removal.js'
import type { IPiEngine, IProcessManager } from '../ports/pi-engine.js'
import { extractExtensionCommandNames, matchCommandName } from '../../infra/pi/pi-protocol.js'
// [合并裁决] theirs 的 SessionOccupancy / IManagedSessionView 导入不并入：其唯一消费方法
// rejectCompactIfBusy（同步 compact 编排）已随 dev 线 [C2 /compact 后台化] 退役删除，
// 合并后文件体无使用点（保留即 unused-import）。
import type { SendMessageHook, ForceQuitSource } from './types.js'
import { isGeneratingTurn } from './types.js'
import type { WorkspaceService } from '../workspace/workspace-service.js'
import type { IMessageBus } from '../message-bus/message-bus.js'
import { toErrorMessage } from '../../utils/errors.js'
import { createInflightDedup } from '@taiji/core/foundation/create-inflight-dedup'
import { applySessionOccupancyTransition, IDLE_SESSION_OCCUPANCY, userStoppedGate } from './event-interpreter.js'
import { buildNoticeFrame } from '@taiji/shared'
import type { SessionDeliveryRegistry, DeliverySubmitResult } from './session-delivery-registry.js'
import type { DeliveryIntent } from '@zhushanwen/session-delivery'
import type { DeliveryFrameEntry, SendPromptReason } from '@taiji/shared'
import { BashDispatcher, type InternalBashDispatchReceipt } from './bash-dispatcher.js'
import { expandPromptTemplateIfNeeded } from '../../infra/pi/prompt-template.js'

/**
 * 判卡自动中断后的分片引导文案（output-stall-guard 动作段，模型可见 user 消息）。
 * 单点消费（仅 abortForOutputStall），故常量留在本文件而非 shared——引导语义与 runtime
 * 动作编排同源演化，非跨包契约。
 */
const OUTPUT_STALL_GUIDANCE_PROMPT = [
  '[自动中断] 上一轮输出速率持续过低（疑似单轮输出过大导致），已被系统中断。',
  '请继续完成任务，并把剩余输出分片：',
  '- 大文件分多次写：每次工具调用只写一节（单次内容 ≤ 8KB），用追加方式续写；',
  '- 不要重复已完成的工作，从中断处继续；回复正文尽量精简。',
].join('\n')

/** 判卡 notice 文案的事实分档入参（动作落定后按实际结果出文案，ADR-0122 ⑨不乐观回显）。 */
interface OutputStallNoticeFacts {
  abortedOk: boolean
  injectGuidance: boolean
  injectedOk: boolean
  userStopped: boolean
  stallCount: number
}

function outputStallNoticeText(facts: OutputStallNoticeFacts): string {
  if (!facts.abortedOk) {
    return '输出速率持续过低（<10 tokens/s 超过 3 分钟），但回合已不在运行——未执行中断，请观察输出或手动停止。'
  }
  if (facts.injectGuidance) {
    return facts.injectedOk
      ? '输出速率持续过低（<10 tokens/s 超过 3 分钟），已自动中断本轮，并已注入分片输出引导。'
      : '输出速率持续过低，已自动中断本轮；但分片引导注入失败——请手动继续任务并分片输出（单次写入 ≤ 8KB）。'
  }
  if (facts.userStopped) {
    return '输出速率持续过低，已自动中断本轮；检测到本会话有手动停止记录，未注入引导——请按需手动继续。'
  }
  return `输出速率持续过低（第 ${facts.stallCount} 次判卡），已自动中断本轮，不再自动注入引导——请手动处理：停止任务或切换模型/渠道。`
}

/**
 * abort 发起方分型（U2 修复）：userStopped 拦截链复用 abort 完整链时区分「用户操作」
 * 与「runtime 自动拦截」的终态语义。默认 'user'（全部既有调用方零改动保持用户语义）；
 * 'convergence' 仅由 session-service 的 userStoppedGate.configure 接线传入（userStopped
 * 标记存活期 agent_start 挂点的 re-abort 通路）。[ADR-0122] 原定义在 abort-liveness.ts
 *（三级阶梯），该编排链随 RPC 墙钟超时退役后类型迁入本文件。
 *
 * [pi-stall-detection U2] 'agent'：机器/agent 发起的 abort（session_manager abort 工具
 * 通路）——协作式收尾，终态写区分性文案（agent 主动停止不是用户操作，写用户分型文案
 * = 终态谎报）。
 */
export type AbortSource = 'user' | 'convergence' | 'agent' | 'stall'

// sendMessage 回执 reason 词表 SSOT = shared SendPromptReason（msg-pipeline-debloat
// D4-6 单点收敛，原 5 处手写词表归一；busy/compacting/bash 退役值收窄裁决与值语义见
// shared 定义处）。运行侧分支只看 blocked——插件/调用方不得依赖 reason 精确值做行为
// 分支。本类型经 @taiji/shared 出口供 interfaces / session-api / session-service /
// plugin-sdk 同源消费。

/**
 * sendSystemCommand 的判别结果（消息撤回 D1/D8）：编排按 kind 映射错误码——
 * 'sent' = prompt resolve（完成确认由调用方 get_entries 校验，受理口径不反映执行结果）；
 * 'extension-missing' = requireCommand 探测耗尽（fail-closed，命令串未进模型）；
 * 'pi-reclaimed' = ensureActive 拉活失败（终态码，区别于命令真缺失）；
 * 'error' = prompt 抛错（传输级；pi 侧 command 执行错误不发此形态——command 抛错只发
 * extension error 事件、prompt 照常成功 'sent'，缺陷面由调用方事后校验兜住）。
 */
export type SystemCommandOutcome =
  | { kind: 'sent' }
  | { kind: 'extension-missing' }
  | { kind: 'pi-reclaimed' }
  | { kind: 'error'; message: string }

// ── 受理回执接缝（registry-rewrite 并行重写桥）────────────────────────────

/**
 * 受理回执读取视图：消息域收敛形态 {messageId, state}（messageId = runtime 签发领域
 * 身份，wire 字段名仍 clientUuid；intent-07）。全仓唯一兼容读取面——dispatcher 日志与
 * handler reply 都经本函数消费回执，禁直读 registry 回执字段。
 *
 * [接缝 registry-rewrite] registry 并行重写中：新形态 {messageId, state}，旧形态
 * {clientUuid, state, lane, isCommand?}。按字段存在性结构化读取，两侧先落地均兼容；
 * registry 落地后 clientUuid 回退分支死代码化（L7 清）。
 */
export interface SubmitReceiptView {
  messageId: string
  /** wire 四态；null = 形态缺失（调用方兜底 'queued'，不谎报终态）。 */
  state: DeliveryFrameEntry['state'] | null
  lane?: DeliveryFrameEntry['lane']
  isCommand?: boolean
}

/** 字段存在性安全读取（对象字面量来源可信——registry/本模块构造，非外部输入）。 */
function receiptField(result: DeliverySubmitResult, key: string): unknown {
  const candidate = result as unknown as Record<string, unknown>
  return candidate[key]
}

function receiptString(result: DeliverySubmitResult, key: string): string | undefined {
  const v = receiptField(result, key)
  return typeof v === 'string' && v !== '' ? v : undefined
}

/** registry 受理回执 → 读取视图（接缝单点，见 SubmitReceiptView）。 */
export function submitReceiptOf(result: DeliverySubmitResult): SubmitReceiptView {
  const messageId = receiptString(result, 'messageId') ?? receiptString(result, 'clientUuid') ?? ''
  const rawState = receiptField(result, 'state')
  let state: DeliveryFrameEntry['state'] | null = null
  if (rawState === 'queued' || rawState === 'delivering' || rawState === 'delivered' || rawState === 'failed') {
    state = rawState
  } else if (rawState === 'pending') {
    // 内核两态受理时刻投影：pending = 未交通道（attempted=false）→ wire 'queued'
    state = 'queued'
  }
  const rawLane = receiptField(result, 'lane')
  const lane: DeliveryFrameEntry['lane'] | undefined =
    rawLane === 'direct' || rawLane === 'steer' || rawLane === 'queued' ? rawLane : undefined
  return {
    messageId,
    state,
    ...(lane !== undefined ? { lane } : {}),
    ...(receiptField(result, 'isCommand') === true ? { isCommand: true } : {}),
  }
}

/**
 * 命令条受理回执构造（命令短路专用，独立提交类型——不进内核/outbox、不写 marker）。
 * state='delivered'：命令由 pi 同步执行（不进模型、无 turn），prompt 返回即终局。
 *
 * 双字段同值产出（messageId 领域身份 + clientUuid wire 名承载，同值——registry 回执
 * 契约同款，wire 改名归 L4）；消费方一律经 submitReceiptOf 读取。
 */
function commandReceipt(messageId: string): DeliverySubmitResult {
  return { messageId, clientUuid: messageId, state: 'delivered', lane: 'direct', isCommand: true }
}

export class MessageDispatcher {
  private sendMessageHook: SendMessageHook | null = null
  /** per-session 受理串行链（hook 竞态顺序封闭，见 sendMessage；settled 后自清）。 */
  private readonly sendMessageChains = new Map<string, Promise<unknown>>()

  /**
   * bash 通道协作实例（[MF-1-10] 实现在 bash-dispatcher.ts，本类构造持有；公开方法
   * sendBash/abortBash/flushPendingBashResults 签名不变，session-service 消费方零改动）。
   */
  private readonly bash: BashDispatcher

  /**
   * 投递注册表（[MF-1-7 装配收编]）：经 setDeliveryRegistry 后置注入（组合根装配序所迫，
   * 对齐 setMessageBus 后置注入先例）。未接线时 submitToKernel 显式失败（不静默）。
   */
  private delivery?: SessionDeliveryRegistry

  /**
   * 强杀编排 in-flight 去重器（C-data-18 共享原语组装；pi-stall-detection U2 双入口并发
   * 幂等，U2 检查点「升级强杀 × 右键 / restore 兜底并发」）：并发到达的第二调用方 join
   * 同一 Promise（单次编排、单次 markUserStopped 置位、单次 session.exited 广播）。同 key
   * 复用 / settle 即清 / 引用比对防误删 / rejection 接管由原语内建（create-idempotency.ts:40
   * 同款组装先例），禁止手写 Map<key, Promise> 同构实现。
   */
  private readonly forceQuitInFlight = createInflightDedup<void>()

  constructor(
    private readonly svc: IDispatcherSessionOps,
    private readonly pm: IProcessManager,
    private readonly workspaceService: WorkspaceService,
    private messageBus?: IMessageBus,
  ) {
    this.bash = new BashDispatcher({
      ensureActive: (sessionId) => this.svc.ensureActive(sessionId),
      getSessionByClient: (client) => this.svc.getSessionByClient(client),
      getSession: (sessionId) => this.svc.getSession(sessionId),
      getClient: (sessionId) => this.pm.getClient(sessionId),
      getMessageBus: () => this.messageBus,
      notifyHoldRelease: (sessionId) => this.delivery?.notifyHoldRelease(sessionId),
    })
  }

  /**
   * 后置注入 / 回填 MessageBus（SessionService.setMessageBus 同步回填调用）。
   *
   * bus 的两条注入通道：①构造参数（index.ts 构造 SessionService 时传导）；
   * ②SessionService.setMessageBus 后置注入路径——该路径下 dispatcher 已构造（bus 为
   * undefined），必须回填，否则全部 session 级发布静默 no-op（null-safe 但消息丢失）。
   */
  setMessageBus(bus: IMessageBus): void {
    this.messageBus = bus
  }

  /**
   * 后置注入投递注册表（[MF-1-7 装收编] 组合根经 SessionService 同名转发调用；注册表创建
   * 晚于本类构造，此 setter 是唯一注入通道）。幂等覆盖（同实例重复注入无害）。
   */
  setDeliveryRegistry(registry: SessionDeliveryRegistry): void {
    this.delivery = registry
  }

  /** 注册消息发送前 hook(PluginService 调用,实现 beforeSend 拦截)。 */
  setSendMessageHook(hook: SendMessageHook): void {
    this.sendMessageHook = hook
  }

  /**
   * 用户消息发送入口（message.send / delivery.submit RPC / plugin-service / handoff 通路）
   * ——「入口 touch + BeforeSend hook + 内核提交」的唯一组合点，两条 RPC 入口共用同一
   * veto/transform 面（tech-design must-fix ①：hook 不得旁路出第二个提交通道）。
   *
   * 返回 { blocked: true } 表示消息被 BeforeSend hook 拦截（已广播 message.error 错误气泡），
   * 调用方（session-message-handler）必须据此走 error envelope（带请求 id）让 renderer
   * pending.reject，不得 reply success（round7 must-fix #3：避免「composer 清空 + 错误气泡」矛盾态）。
   *
   * [投递所有权内核 u2] 三层职责（D1 单一所有者）：①入口同步 touch（idle 回收防误杀）
   * ②BeforeSend hook 拦截（提交前，唯一 veto 面；受理阶段一次语义——内核投递执行点
   * requeue/rebuild/adopt 可重入，重投不得重复过 hook，防 transform 双重改写）③内核提交
   * `registry.submit()`（lane 判定 + 裸标记 + 内核 FIFO + 两阶段回执），受理回执经
   * receipt 透出供 delivery.submit reply 使用。
   * busy 预检与 send.rejected 已退役——排队取代拒绝（D5）：暂不可收时态（compacting / bash）
   * 由内核持有，settled 边沿/对账器驱动投递，消息不再被拒回 renderer。
   *
   * [hook 竞态顺序封闭（复审 R2）] 同 session 并发提交按 per-session 链串行：hook 是异步
   * 等待（Worker RPC，单 handler 5s 超时），而 WS 分发逐帧 fire-and-forget——不串行时
   * hook 完成序可倒置内核提交序（内核 FIFO 保提交序而非发送序，G1/V6 可违）。串行化让
   * 到达序 = 提交序；链只含 hook + 同步内核提交（有界：hook 数 × 5s），settled 后自清。
   *
   * rejected 返回值保留为类型完备（恒 undefined）——handler 的 message.status{rejected}
   * ack 分支自此不可达，protocol 条目退役归 u5。
   *
   * [plugin-header-action-modal-points D6/u5a] requireCommand 透传（可选，既有调用方零改动）：
   * 插件写路径的前置原子校验，插入点见 runAcceptance 内注释。回执 reason 词表见 SendPromptReason。
   */
  async sendMessage(
    sessionId: string,
    content: string,
    images?: Array<{ data: string; mimeType: string }>,
    clientUuid?: string,
    requireCommand?: string,
    intent?: 'interrupt-at-turn-boundary' | 'after-run',
  ): Promise<{ blocked: boolean; rejected?: boolean; receipt?: DeliverySubmitResult; reason?: SendPromptReason }> {
    // ── per-session 受理串行链（到达序 = 内核提交序）──
    // 前驱失败不毒化链（catch 吞 rejection，错误范围已由链内各层自广播）。
    const prev = this.sendMessageChains.get(sessionId) ?? Promise.resolve()
    const run = prev.catch(() => undefined).then(() => this.runAcceptance(sessionId, content, images, clientUuid, requireCommand, intent))
    this.sendMessageChains.set(sessionId, run)
    run.then(
      () => this.releaseSendChain(sessionId, run),
      () => this.releaseSendChain(sessionId, run),
    )
    return run
  }

  /** 受理段（hook + requireCommand 校验 + 内核提交）——仅经 per-session 串行链进入。 */
  private async runAcceptance(
    sessionId: string,
    content: string,
    images?: Array<{ data: string; mimeType: string }>,
    clientUuid?: string,
    requireCommand?: string,
    intent?: 'interrupt-at-turn-boundary' | 'after-run',
  ): Promise<{ blocked: boolean; rejected?: boolean; receipt?: DeliverySubmitResult; reason?: SendPromptReason }> {
    // ── BeforeSend hook（提交前唯一拦截点）──
    // blocked: 已广播 message.error（错误气泡），此处返回 {blocked:true} 让 handler 改发 error envelope。
    // modifiedContent: hook 改写后的文本（transform 语义，Fix-1），未改写时回退原文。
    // [D6/u5a] reason:'hook-blocked' 为回执面增量（hook 管道既有 reason 已随 message.error 上浮）。
    const hookOutcome = await this.runBeforeSendHook(sessionId, content)
    if (hookOutcome.blocked) {
      return { blocked: true, reason: 'hook-blocked' }
    }

    // ── requireCommand 原子校验（plugin-header-action-modal-points D6/u5a）──
    // 插件写路径前置校验：未命中 → 拒发回执（reason='command-missing'），不广播
    // message.error——回执机制（E14）就是它的反馈面，命令串不进模型、对话流无新消息。
    // 校验位置 = hook 之后、内核提交之前。单次探测（ADR-0122：原 500ms×6 就绪轮询已删，
    // 拒发 = 显式上报，重发决策归调用方）。
    if (requireCommand !== undefined) {
      const available = await this.ensureCommandAvailable(sessionId, requireCommand)
      if (!available) {
        console.warn(
          `[message-dispatcher] requireCommand "${requireCommand}" not registered, rejecting send (reason=command-missing), sid=${sessionId}`,
        )
        return { blocked: true, rejected: true, reason: 'command-missing' }
      }
    }

    // ── 命令短路 / 提示模板展开判定（消息域收敛：`/` 前缀输入的独立提交类型）──
    // 判定对象 = hook 改写后的最终文本（transform 语义 applies to 用户原文）。三类分支：
    // ① extension 命令精确命中 → 短路（不进 outbox、不写 marker，复用 sendSystemCommand
    //    的现有 prompt 发送路径，回执 isCommand=true）；
    // ② prompt 模板命中 → 展开后作普通消息走投递链（marker 由出站点 registry 追加——
    //    「先展开后加 marker」顺序在本调用结构中成立，无占位符模板不吞 args）；
    // ③ 其余（含 `<taiji-skill` 芯片——无 `/` 开头形态不进本判定，经 skill-injector
    //    展开后投递）→ 原文提交内核。
    const finalContent = hookOutcome.modifiedContent ?? content
    const slash = await this.resolveSlashInput(sessionId, finalContent)
    if (slash.kind === 'command') {
      return this.submitCommandShortCircuit(sessionId, finalContent)
    }

    const receipt = this.submitToKernel(sessionId, slash.kind === 'expanded' ? slash.content : finalContent, { images, clientUuid, intent })
    // [dmg-r1-1 跨回合终态放行] 内核受理成功 = 新回合周期开启：清上一回合的终态 sidecar，
    // 使本周期终态（新回合完成 done / 失败 error / 再次 abort stopped）不被第一终态优先
    // 检查拦截（否则用户 abort 后继续对话，重启后侧栏永久滞留旧终态——失真根因）。
    // 放在 hook/requireCommand 全通过后：被拦截的提交不开启新周期，旧终态保留。
    // submit 失败（registry 未接线的显式失败）同样保留旧终态。同回合并发竞态（abort vs
    // pi 自发 agent_end）不经本受理点，persistSessionOutcome 的先写者赢保护原样生效。
    if (receipt) {
      this.svc.clearSessionOutcome(sessionId)
    }
    return { blocked: false, receipt }
  }

  /**
   * `/` 前缀输入分型（提交入口的独立提交类型判定，消息域收敛）：
   * - 'command'：剥前导 `/` 后首段与 get_commands 的 source:'extension' 清单**逐字精确命中**
   *   （识别集与 pi 侧命令接管判定同口径，source 过滤单点 = infra/pi
   *   extractExtensionCommandNames；剥斜杠同口径 = matchCommandName）。
   * - 'expanded'：source:'prompt' 模板命中，content = 展开后文本（pi parseCommandArgs +
   *   substituteArgs 窄镜像，见 prompt-template.ts）。
   * - 'message'：未命中或无法确认命令名（pi 未附着 / getCommands 失败）——按普通消息走
   *   投递链（设计裁决：多一个 queued→delivered 周期，不丢消息；清单缺失窗口内命令文本
   *   带标记出站，pi 侧按未知命令透传为普通文本，行为与收敛前清单未就绪窗口一致）。
   *
   * 探测成本：仅 `/` 前缀文本发起单次 get_commands（ensureCommandAvailable 同款单探测，
   * 非 `/` 文本零 RPC 开销）。不主动拉起 pi：client 缺失即分型为普通消息。
   */
  private async resolveSlashInput(
    sessionId: string,
    text: string,
  ): Promise<{ kind: 'command' } | { kind: 'expanded'; content: string } | { kind: 'message' }> {
    if (!text.startsWith('/')) return { kind: 'message' }
    const client = this.pm.getClient(sessionId)
    if (!client) return { kind: 'message' }
    let commands: Awaited<ReturnType<IPiEngine['getCommands']>>
    try {
      commands = await client.getCommands()
    } catch (e) {
      console.warn(`[message-dispatcher] command probe failed (plain-message fallback), sid=${sessionId}:`, toErrorMessage(e))
      return { kind: 'message' }
    }
    const name = matchCommandName(text, extractExtensionCommandNames({ data: { commands } }))
    if (name !== undefined) return { kind: 'command' }
    const expanded = expandPromptTemplateIfNeeded(text, commands)
    return expanded === text ? { kind: 'message' } : { kind: 'expanded', content: expanded }
  }

  /**
   * 命令短路提交（独立提交类型终局：prompt 响应即终局，不建 outbox、不写 marker）：
   * 复用 sendSystemCommand 的现有 prompt 发送路径（ensureActive 拉活 + client.prompt
   * 同步执行——命令 pi 不进模型、无 turn）。
   *
   * 成功 → runtime 签发 messageId 的受理回执（isCommand=true，前端不挂空窗计时器不建
   * 气泡）；失败 → 首败即停显式上报（message.error 广播用户可见 + reason='error'，回执
   * 缺席让 handler 走 error envelope 收 pending），不自动重试。
   */
  private async submitCommandShortCircuit(
    sessionId: string,
    commandLine: string,
  ): Promise<{ blocked: boolean; rejected?: boolean; receipt?: DeliverySubmitResult; reason?: SendPromptReason }> {
    const commandName = commandLine.slice(1, commandLine.indexOf(' ') === -1 ? commandLine.length : commandLine.indexOf(' '))
    const outcome = await this.sendSystemCommand(sessionId, commandLine)
    if (outcome.kind === 'sent') {
      const messageId = randomUUID()
      console.log(`[message-dispatcher] command short-circuit delivered: sid=${sessionId}, id=${messageId}, cmd=/${commandName}`)
      return { blocked: false, receipt: commandReceipt(messageId) }
    }
    const reason = outcome.kind === 'error' ? outcome.message : `command delivery failed (${outcome.kind})`
    console.error(`[message-dispatcher] command short-circuit failed: sid=${sessionId}, cmd=/${commandName}, kind=${outcome.kind}: ${reason}`)
    this.messageBus?.publish(sessionId, {
      type: 'message.error',
      payload: { sessionId, message: `命令发送失败：/${commandName}（${reason}）` },
    })
    return { blocked: false, reason: 'error' }
  }

  /**
   * requireCommand 探测（plugin-header-action-modal-points D6/u5a）：直连
   * client.getCommands()（不走 sessionService.getCommands 的 markDirty 查询语义——那是
   * UI 状态查询范围路径）。单次探测（ADR-0122：500ms×6 就绪轮询已删）；client 未附着 =
   * 未命中（拒发由调用方收尾）；探测 RPC 失败视同未命中，warn 留排查线索（非静默吞）。
   */
  private async ensureCommandAvailable(sessionId: string, requireCommand: string): Promise<boolean> {
    const client = this.pm.getClient(sessionId)
    if (!client) return false
    try {
      const commands = await client.getCommands()
      return commands.some((c) => c.name === requireCommand)
    } catch (e) {
      console.warn(`[message-dispatcher] requireCommand probe failed:`, toErrorMessage(e))
      return false
    }
  }

  /** 串行链尾自清：本 run 仍是链尾时释放槽位（跨 session 恒不互相阻塞）。 */
  private releaseSendChain(sessionId: string, run: Promise<unknown>): void {
    if (this.sendMessageChains.get(sessionId) === run) {
      this.sendMessageChains.delete(sessionId)
    }
  }

  /**
   * 系统信令入口（消息撤回设计 D1：sendSystemCommand）——与用户消息链路（sendMessage）
   * 刻意分流的旁路通道，供 runtime 编排对 pi 触发 extension command（`/` 前缀 prompt——
   * pi 同步执行、不进模型、无 turn，P2 前提）。
   *
   * 分流契约（D1 逐条）：
   * - **不经 runBeforeSendHook**：系统指令不是用户消息，不暴露给插件 veto/transform 改写侧
   *   （hook 的 transform 可破坏命令形态，D1 否决记录的第三缺陷）；
   * - **不经 registry.submit**：无裸标记尾附（标记会污染 command args 使 navigateTree throw）、
   *   无内核条目、无投递路径判定——信令不被 hold/排队（撤回编排自持 revoking hold，若经内核
   *   提交会自锁死等）；
   * - **复用 ensureCommandAvailable 探测**（requireCommand 语义保留：命令未注册 fail-closed
   *   extension-missing，命令串不进模型）；
   * - **前置 ensureActive 交接 + 入口 touchActivity**：restore 的唯一触发点在内核出站交接，
   *   旁路必须自带——否则「发错消息隔久回来撤」形态下 pi 已被空闲回收，纯探测耗尽误报
   *   extension-missing 且诊断错位；touch 防「探测+prompt 在途窗口被回收器误杀」。
   *
   * 返回判别结果（不 throw——编排按 kind 映射 D8 错误码；'error' = prompt 抛错等传输级
   * 失败，编排归 nav-failed 可重试）。
   */
  async sendSystemCommand(
    sessionId: string,
    commandLine: string,
    requireCommand?: string,
  ): Promise<SystemCommandOutcome> {
    // ── ensureActive 交接（旁路自带的 restore 触发点；拉活失败 = pi-reclaimed 终态码）──
    let client: IPiEngine
    try {
      client = await this.svc.ensureActive(sessionId)
    } catch (e) {
      console.error(`[message-dispatcher] sendSystemCommand: ensureActive failed, sid=${sessionId}`, toErrorMessage(e))
      return { kind: 'pi-reclaimed' }
    }
    if (requireCommand !== undefined) {
      const available = await this.ensureCommandAvailable(sessionId, requireCommand)
      if (!available) {
        console.warn(
          `[message-dispatcher] sendSystemCommand: command "${requireCommand}" not registered (fail-closed), sid=${sessionId}`,
        )
        return { kind: 'extension-missing' }
      }
    }
    try {
      await client.prompt(commandLine)
    } catch (e) {
      console.error(`[message-dispatcher] sendSystemCommand: prompt failed, sid=${sessionId}`, toErrorMessage(e))
      return { kind: 'error', message: toErrorMessage(e) }
    }
    return { kind: 'sent' }
  }

  /**
   * 内核提交（提交路径共用）：取 setDeliveryRegistry 装配的注册表（[MF-1-7] 组合根单例）
   * → `submit`（受理口径，D9⑤：同步返回受理回执，不等送达）。
   *
   * 装配缺失（无注册表 = 组合根未接线）：显式失败（message.error 广播 + 返回 undefined），
   * 不静默丢消息（"失败要出声"）。
   */
  private submitToKernel(
    sessionId: string,
    content: string,
    opts: { images?: Array<{ data: string; mimeType: string }>; clientUuid?: string; intent?: DeliveryIntent },
  ): DeliverySubmitResult | undefined {
    const registry = this.delivery
    if (!registry) {
      const errMsg = 'delivery registry not wired (composition root)'
      console.error(`[message-dispatcher] submit rejected: ${errMsg}, sid=${sessionId}`)
      this.messageBus?.publish(sessionId, { type: 'message.error', payload: { sessionId, message: `消息未发送：${errMsg}` } })
      return undefined
    }
    const result = registry.submit(sessionId, {
      content,
      ...(opts.images !== undefined && { images: opts.images }),
      ...(opts.clientUuid !== undefined && { clientUuid: opts.clientUuid }),
      ...(opts.intent !== undefined && { intent: opts.intent }),
    })
    const view = submitReceiptOf(result)
    console.log(
      `[message-dispatcher] submitted to delivery kernel: sid=${sessionId}, id=${view.messageId}, lane=${view.lane ?? '-'}, state=${view.state ?? '-'}`,
    )
    return result
  }

  /**
   * 运行 BeforeSend hook：返回 { blocked: true } 时调用方应中止发送；
   * 返回 { modifiedContent } 时调用方应以改写后的文本发送（transform 语义，Fix-1）。
   * 统一处理 hook 拦截（blocked）与 hook 自身异常（广播 message.error 后视作 blocked）。
   */
  private async runBeforeSendHook(
    sessionId: string,
    hookContent: string,
  ): Promise<{ blocked: boolean; modifiedContent?: string }> {
    if (!this.sendMessageHook) return { blocked: false }
    try {
      const hookResult = await this.sendMessageHook(sessionId, hookContent)
      if (hookResult?.blocked) {
        const msg = { type: 'message.error' as const, payload: { sessionId, message: hookResult.reason ?? 'Message blocked by plugin hook' } }
        this.messageBus?.publish(sessionId, msg)
        return { blocked: true }
      }
      if (typeof hookResult?.modifiedContent === 'string') {
        return { blocked: false, modifiedContent: hookResult.modifiedContent }
      }
      return { blocked: false }
    } catch (e) {
      console.error('[message-dispatcher] sendMessage hook error:', e)
      const msg = { type: 'message.error' as const, payload: { sessionId, message: 'Plugin hook error: ' + (toErrorMessage(e)) } }
      this.messageBus?.publish(sessionId, msg)
      return { blocked: true }
    }
  }

  /**
   * 中止 session 当前 turn（协作式 abort RPC）：成功 → occupancy #9 idle 复位 + stopped 终态
   * 写入 + message.complete{aborted} 收尾广播；失败 → 显式上报收尾（occupancy 复位 + stopped
   * 终态 + error 广播）。
   * [ADR-0122 退役登记] abort RPC 超时三级阶梯（chat-domain-v1x-liveness-governance W7/D3，
   * 含 FROZEN_EVENT_SILENCE_MS 10min 保守窗）已随 RPC 墙钟超时整体删除；abort 悬挂升级链
   * （停止升级窗 + 判死自动处置）已随时间阈值机制清理（ADR-0190）删除——abort 为协作式
   * 直呼，pi 不响应时由用户右键强制退出收尾。
   *
   * [U2 修复] source 分型（默认 'user' 既有调用方零改动）：'convergence' 由收敛环通路传入
   * （session-service gate.configure 接线），成功路径终态 reason 写 'Convergence abort (auto)'
   * ——收敛环掐的是 runtime 自动收敛的补发 turn，终态/日志不得谎报用户操作语义。'agent'
   * （session_manager abort 工具）同理写 'Agent aborted (session_manager)'。aborted 完成帧
   * 广播各种 source 均保持不变（前端 no-op，U2 明确不动广播逻辑）。
   *
   * [chat-flow-consistency abort 入口三分型（design-turn-statemachine 缺陷 2 + 缺陷 10，
   * 同批落地）] 成功路径按入口快照 turnAtEntry 分三型：
   * - 型 1「有回合可中止」（turnAtEntry ∈ {dispatching, generating}）：现状路径不变
   *   （'idle' 转移 + stopped 终态 + complete{aborted} 广播 + reconcile）。
   * - 型 2「压缩取消」（compactionCancel，原分支语义保留）：不写终态、不广播、**不动
   *   turn**（'idle' 调用已移入型 1——缺陷 10：原实现在判型前无条件复位 turn，settling+
   *   compacting 时把 settling 提前旁路为 idle；压缩取消期 turn 原值只能是 idle/settling，
   *   settling 留给 agent_settled 收口，compacting 维由 pi compaction_end{aborted} 事件复位）。
   * - 型 3「收尾窗口无回合可中止」（turnAtEntry = settling，含已空闲）：pi 侧 abort 对
   *   idle/settling 幂等 no-op——不写 stopped 终态（done 已写，覆盖即谎报「回合被中止」）、
   *   不广播 complete{aborted}（无实体可收尾）、occupancy 不动（settling 留给 agent_settled
   *   的 'idle' 转移正常收口）、reconcile('abort-idle') 照跑（队列滞留回收幂等无害）。
   * 入口快照在 await 前取——事件流与 RPC reply 到达序不定，await 后读会漂移。
   */
  /**
   * abort await 失败收尾（非窗满：pi 已退出/流错误等显式失败）。[HISTORICAL] 失败也必须
   * 广播终态（规则 #3）：否则前端 isStreaming / runtime isGenerating 永不复位，UI 卡在
   * 「思考中」。失败信号来源 = pi 进程退出/流错误经 exit/error 事件链 rejectAll
   * （rpc-client.ts）。先取 active 再 destroy——destroySession 会删 processes/clientToId
   * 条目，之后再经 getSessionByClient 反查会拿 undefined。
   */
  private handleAbortFailure(
    sessionId: string,
    client: ReturnType<MessageDispatcher['getClientOrThrow']>,
    error: unknown,
  ): void {
    const errMsg = toErrorMessage(error)
    console.error(`[message-dispatcher] abort failed: sessionId=${sessionId}`, errMsg)
    const active = this.svc.getSessionByClient(client)
    if (active) {
      // occupancy #9（D2 迁移）：abort await 失败收尾 → 'idle' 行（进入此分支的都是 pi 已
      // 退出/流错误等显式失败，agent_settled 不会再到达，turn 不能停留在
      // dispatching/generating/settling）。
      applySessionOccupancyTransition(active, this.messageBus, 'idle')
    }
    // 非超时错误（EPIPE / 进程已退出 / RPC 显式失败等）：显式上报收尾（规则 #3）。
    // W4：abort 失败（异常退出）写 stopped 终态
    this.svc.persistSessionOutcome(sessionId, 'stopped', `Abort failed: ${errMsg}`)
    const abortErrMsg = { type: 'message.error' as const, payload: { sessionId, message: `Abort failed: ${errMsg}` } }
    this.messageBus?.publish(sessionId, abortErrMsg)
  }

  /**
   * abort 成功回执的 stopped 终态按发起方分型（W4）：收敛环 re-abort（restore-abort
   * 收敛环掐补发 turn / 掐 idle pi）是 runtime 自动收敛而非用户操作，写区分性文案——
   * 终态 entry 是「谁 stopped 了 session」的权威记录，语义不得谎报。'agent'（session_manager
   * abort 工具）同理：agent 发起的显式停止不是用户操作。[第一终态优先] persistSessionOutcome
   * 统一层已带已有终态跳过（abort 与 pi 自发 agent_end 并发的竞态兜底：done 先写则本写
   * 跳过——回合自然完成）。
   */
  private persistAbortOutcome(sessionId: string, source: AbortSource): void {
    if (source === 'convergence') {
      console.warn(`[message-dispatcher] convergence abort (runtime auto, userStopped convergence loop), sid=${sessionId}`)
      this.svc.persistSessionOutcome(sessionId, 'stopped', 'Convergence abort (auto)')
    } else if (source === 'agent') {
      console.warn(`[message-dispatcher] agent abort accepted (session_manager tool), sid=${sessionId}`)
      this.svc.persistSessionOutcome(sessionId, 'stopped', 'Agent aborted (session_manager)')
    } else if (source === 'stall') {
      console.warn(`[message-dispatcher] output-stall auto-abort accepted, sid=${sessionId}`)
      this.svc.persistSessionOutcome(sessionId, 'stopped', 'Output stall auto-abort')
    } else {
      console.warn(`[message-dispatcher] user abort accepted, sid=${sessionId}`)
      this.svc.persistSessionOutcome(sessionId, 'stopped', 'User aborted')
    }
  }

  /**
   * abort 入口意图快照（先于 await 取——事件流与 RPC reply 到达序不定，await 后读会因
   * compaction_end / agent_settled 已处理而漂移）。压缩期无回合在跑（¬isGenerating）时
   * 用户的「停止」中止的是压缩流程而非回合——成功路径走压缩取消语义（见 abort 方法头注）。
   */
  private snapshotAbortIntent(
    client: ReturnType<MessageDispatcher['getClientOrThrow']>,
    source: AbortSource,
  ): { compactionCancel: boolean; turnAbortableAtEntry: boolean } {
    const activeAtEntry = this.svc.getSessionByClient(client)
    const entryOcc = activeAtEntry?.occupancy
    return {
      compactionCancel:
        source === 'user' && !!activeAtEntry && entryOcc?.compacting === true && !isGeneratingTurn(entryOcc.turn),
      // 型 1 判定（有回合可中止）：dispatching/generating 两相；settling/idle 归型 3。
      turnAbortableAtEntry: isGeneratingTurn(entryOcc?.turn),
    }
  }

  /**
   * 型 2（压缩取消）/ 型 3（收尾窗口/已空闲，无回合可中止）的留痕 + 队列对账：无 turn
   * 被中止 → 不写 stopped 终态、不广播 message.complete{aborted}（理由见 abort 方法头注）；
   * 队列对账照跑（压缩期/收尾期排队的消息按对账器正常投出）。
   */
  private reconcileAbortNoOp(sessionId: string, compactionCancel: boolean): void {
    if (compactionCancel) {
      console.warn(`[message-dispatcher] compaction cancel accepted (no turn in flight), sid=${sessionId}`)
    } else {
      console.warn(`[message-dispatcher] abort no-op (turn not abortable at entry), sid=${sessionId}`)
    }
    void this.delivery?.reconcile(sessionId, 'abort-idle')
  }

  async abort(sessionId: string, source: AbortSource = 'user'): Promise<void> {
    const client = this.getClientOrThrow(sessionId)
    const { compactionCancel, turnAbortableAtEntry } = this.snapshotAbortIntent(client, source)
    try {
      await client.abort()
    } catch (e) {
      // [HISTORICAL] abort await 失败也必须广播终态（规则 #3）：否则前端 isStreaming / runtime
      // isGenerating 永不复位，UI 卡在「思考中」。失败信号来源 = pi 进程退出/流错误经 exit/error
      // 事件链 rejectAll（rpc-client.ts），靠这条收尾。
      this.handleAbortFailure(sessionId, client, e)
      return
    }
    // [HISTORICAL] abort 成功后必须主动广播 message.complete{stopReason:'aborted'} + 复位
    // occupancy。不能依赖 pi 自发 agent_end——pi 卡死（静默不退出）时永远不会发。
    // session-message-handler 的 message.status{status:'aborted'} reply 走 pending 通道，
    // 只让 renderer 的 abort() Promise resolve，不触发 chat store 的 message.complete 收尾
    // 逻辑（chat-message-effects 只认 'message.complete' type），isStreaming 仍为 true。
    // 广播流式 message.complete 让前端正常收尾（与 sendPrompt 错误路径广播 message.error 对称）。
    // [缺陷 10] 'idle' 转移只允许在型 1（有回合被中止）内调用——型 2/型 3 不动 turn：
    // compactionCancel 期 turn 原值 idle/settling；settling 由 agent_settled 正常收口。
    const active = this.svc.getSessionByClient(client)
    if (active && turnAbortableAtEntry) {
      applySessionOccupancyTransition(active, this.messageBus, 'idle')
    }
    // 型 2（压缩取消）/ 型 3（收尾窗口/已空闲，无回合可中止）：无 turn 被中止 → 不写 stopped
    // 终态、不广播 message.complete{aborted}（理由见方法头注）；队列对账照跑（压缩期/收尾期
    // 排队的消息按对账器正常投出）。
    if (!turnAbortableAtEntry) {
      this.reconcileAbortNoOp(sessionId, compactionCancel)
      return
    }
    // W4：abort 写 stopped 终态（按发起方分型，见 persistAbortOutcome）。
    this.persistAbortOutcome(sessionId, source)
    const completeMsg = { type: 'message.complete' as const, payload: { sessionId, stopReason: 'aborted' as const } }
    this.messageBus?.publish(sessionId, completeMsg)
    // [投递所有权内核 u2 / D3 触发点③ + D10 子形态] abort 完成 → occupancy 已复位 idle →
    // 对账器本轮回收 pi 槽位滞留（abort 不清 pi 队列，F5）并立即重投，避免用户消息滞留
    // 等下一次发送才被顺带取走（故事 B 形态）。fire-and-forget（对账内部自节流/幂等）。
    void this.delivery?.reconcile(sessionId, 'abort-idle')
  }

  /**
   * 输出速率判卡自动中断编排（output-stall-guard 动作段）：abort → 引导注入（仅首次判卡）→
   * notice。检测器在 services/session（output-stall-detector.ts，与本件同层），动作集中在此：
   * ① abort 走 abort(sid,'stall') 全编排（终态留痕 + message.complete 广播 + occupancy
   *    复位 + 对账），不绕行 client.abort 裸调；② notice 复用 stream-warn kind（core
   *    投影链现成，零前端改动）；③ 引导 prompt 在 abort await 之后发（此时 client 必空闲，
   *    默认忙时抛错语义不会误拒）；④ notice 在全部动作落定后按各步实际结果出文案
   *   （ADR-0122 ⑨成功才呈现，不乐观回显）。
   *
   * 有界性（output-stall-detector.ts 头注「有界性」的同侧约束）：引导注入仅首次判卡
   * （stallCount === 1）执行——后续判卡只中断不再注入，guard 不自产新 run，循环天然
   * 终止；再推进必须由用户输入驱动。判卡计数跨 run 累积由检测器负责。
   *
   * 每步独立吞错：判卡动作的任何一步失败都不应级联炸掉检测器回调链（回调方在 pi 事件
   * 流 listener 内同步调用，抛错会侵入 rpc-client 分发循环）。
   */
  async abortForOutputStall(sessionId: string, opts?: { stallCount: number }): Promise<void> {
    const stallCount = opts?.stallCount ?? 1
    // 引导注入分界：仅首次判卡注入（第二次起只中断不再喂新 run）；且尊重用户停止意图——
    // userStoppedGate 在场（用户手动停止过）时不注入，避免覆盖用户的停止决策。
    const userStopped = userStoppedGate.hasUserStoppedMark(sessionId)
    const injectGuidance = stallCount === 1 && !userStopped

    let abortedOk = false
    try {
      await this.abort(sessionId, 'stall')
      abortedOk = true
    } catch (err) {
      // best-effort 降级：判卡序列不因单步失败中断（见方法 docstring 逐步吞错约定），
      // 失败已留痕（console.warn），notice 按实际结果出文案。
      console.warn(`[message-dispatcher] output-stall abort failed: sid=${sessionId}:`, toErrorMessage(err))
    }

    let injectedOk = false
    if (injectGuidance) {
      try {
        const client = this.getClientOrThrow(sessionId)
        await client.prompt(OUTPUT_STALL_GUIDANCE_PROMPT)
        injectedOk = true
      } catch (err) {
        // best-effort 降级：client 已死/忙时 prompt 被拒——notice 按实际结果出文案，
        // 不重抛炸掉检测器回调链。
        console.warn(`[message-dispatcher] output-stall guidance prompt failed: sid=${sessionId}:`, toErrorMessage(err))
      }
    }

    // notice 最后发（动作全部落定后），文案跟随事实：中断成败 × 注入分界各自有准确表述。
    const text = outputStallNoticeText({ abortedOk, injectGuidance, injectedOk, userStopped, stallCount })
    try {
      this.messageBus?.publish(
        sessionId,
        buildNoticeFrame(sessionId, {
          kind: 'stream-warn',
          text,
          details: {
            reason: 'output-stall-auto-abort',
            stallCount,
            abortedOk,
            guidanceInjected: injectedOk,
          },
        }),
      )
    } catch (err) {
      // 通知发布失败（bus 已清空等收尾竞态）不影响动作已落定的事实，留痕即可。
      console.warn(`[message-dispatcher] output-stall notice publish failed: sid=${sessionId}:`, toErrorMessage(err))
    }
  }

  /**
   * forceQuit —— 强制退出 session：跳过协作式 abort RPC，直接杀 pi 进程并走强杀收敛编排
   *（forceQuitSession）。
   *
   * 到达入口：① 用户右键「强制退出」（session.forceQuit RPC——pi 卡在 processing，前端
   * isGenerating 已丢失 / retry 窗口等不一致态，Composer 无 stop 按钮可用、新 prompt 被 pi
   * 拒绝）；② restore-abort 收敛环失败兜底（session-lifecycle applyRestoreAbortConvergence
   * 的 forceQuitFallback 注入，AS7 ②路径）。
   *
   * session.exited 广播后前端标记 dead，点击 dead session 走 restore 重开（历史完整）。
   */
  async forceQuit(sessionId: string): Promise<void> {
    const client = this.pm.getClient(sessionId)
    if (!client) {
      // 不在活跃进程表（已退出 / 未 spawn）：无可杀对象。菜单入口对 dead/idle
      // 历史 session 隐藏，此分支是「菜单渲染后 session 恰好退出」的竞态兜底。
      // [U3 修复] 早退也须置 userStopped 标记：用户点「强制退出」的意图与进程死活无关
      // （与 K1 同源）——无 client 时 pi 可能已自行 spawn 恢复链（restore replay turn），
      // 缺标记会让后续 restore 的收敛环不设防，被杀的旧执行复活。
      // [code-harden RT-4#1] 幂等成功仅限「无条目或占用已复位」：条目还在且 occupancy≠idle
      // 时，占用态已卡死且事件源已断（无进程可再产生 agent_settled）——按「幂等成功」返回
      // 是假成功（前端 isGenerating/turn 派生视图永久滞留），必须继续走 forceQuitSession 完整
      // 收敛链（stopped 终态 + full-reset + session.exited + removeEntry）。
      const session = this.svc.getSession(sessionId)
      const occ = session?.occupancy ?? IDLE_SESSION_OCCUPANCY
      const occupied = occ.turn !== 'idle' || occ.compacting || occ.bash
      if (!session || !occupied) {
        console.log(`[message-dispatcher] forceQuit: session ${sessionId} not active, nothing to kill (userStopped mark still set)`)
        userStoppedGate.markUserStopped(sessionId, 'user_force_quit')
        return
      }
      console.warn(`[message-dispatcher] forceQuit: session ${sessionId} has no live process but occupancy not idle (turn=${occ.turn}${occ.compacting ? ', compacting' : ''}${occ.bash ? ', bash' : ''}) — running convergence chain instead of idempotent success`)
      await this.forceQuitSession(sessionId, 'User forced quit', '用户强制退出，进程已终止。重新打开该 session 即可恢复（历史完整）。', 'user_force_quit')
      return
    }
    // D5①（session-dead-structural-fixes）：kill 路径全量日志 K1——含调用源（kill_source）
    // 与触发信号链（谁发起、为什么），exit 143 类进程死亡可从此行回溯到发起方。
    console.warn(`[message-dispatcher] force quit requested by user, killing session ${sessionId} (kill_source=user_force_quit | who: user via session.forceQuit RPC | chain: skip abort -> SIGTERM destroy -> persist stopped -> occupancy reset -> session.exited)`)
    // D4 置位分型 K1：用户强制退出 = 「用户要停」，置标记。
    await this.forceQuitSession(sessionId, 'User forced quit', '用户强制退出，进程已终止。重新打开该 session 即可恢复（历史完整）。', 'user_force_quit')
  }

  /**
   * 强杀收敛编排（终态编排唯一实现）：到达入口 = ① forceQuit（用户右键 RPC /
   * restore-abort 收敛环失败兜底 forceQuitFallback）。编排 = detach → destroy →
   * persist stopped → 广播 session.exited → removeEntry。收敛需手动编排而非依赖 pm.onSessionExit
   * 回调：kill 路径的 exit 事件被双层检查拦截（rpc-client.kill 置 _killing 跳过 exitCallback；
   * process-manager 的 exit 回调按 processes.has 拦截 intentional destroy），不会传播到
   * session-service 的 onSessionExit 收敛链。编排与 lifecycle.delete / onSessionExit 回调同构，
   * 非新发明。
   *
   * 双入口并发幂等：并发到达的第二调用方 join 同一 in-flight Promise（单次编排、单次置位、
   * 单次 session.exited），对齐 pi-respawn ensureRestored join 先例。
   *
   * outcomeReason 进终态 entry（诊断）；exitReason 经 session.exited 广播给用户（可操作指引）。
   *
   * [D4] source 置位（K1 user_force_quit 用户分型）：编排开头置 userStopped 标记（宿主 =
   * user-stopped-mark-store.ts 模块级 Map，独立于 ManagedSession 生命周期——尾步
   * removeSessionEntry 删条目后标记仍可被 restore 读到；session-service re-export 保持
   * 拆分前 import 兼容）。标记驱动 restore-abort 收敛环：被杀的旧执行（notify
   * replay / 补发路径）不得自动复活。
   *
   * [code-harden RT-4#1] 失败语义：编排体 try/finally——detach / destroy / persist 失败
   * 降级为日志，不再阻断收敛；三步终态（full-reset / session.exited 广播 / removeEntry）
   * 在 finally 中必达（占位派生视图复位 + 前端 dead 标记 + 条目摘除），任一步异常只落日志 +
   * crash log 登记（runDestroyStepIsolated，reason=destroy-chain-step-failed），不沿调用链上抛。
   * 本链刻意不含 respawn.schedule / config.sessions（用户手动强杀结构性不触发自动恢复，
   * 见 registerSessionExitHandler 注释——respawn 承诺只挂 onSessionExit 链；判死分型的窄化
   * 自动恢复由调用点之后的独立触发链承担，不在本编排内）。
   */
  private async forceQuitSession(sessionId: string, outcomeReason: string, exitReason: string, source: ForceQuitSource): Promise<void> {
    // 原语 run 同步段内无竞态：has 判定即「join 在途编排」（幂等单杀），未命中才首次发起
    const joining = this.forceQuitInFlight.has(sessionId)
    const entry = this.forceQuitInFlight.run(sessionId, () =>
      this.runForceQuitSession(sessionId, outcomeReason, exitReason, source),
    )
    if (joining) {
      console.warn(`[message-dispatcher] forceQuitSession already in flight — joining (idempotent single kill), sid=${sessionId}, requested source=${source}`)
    }
    return entry.promise
  }

  /** 强杀编排体（经 forceQuitSession 的 in-flight join 包装进入；一次会话窗口恰跑一次）。 */
  private async runForceQuitSession(sessionId: string, outcomeReason: string, exitReason: string, source: ForceQuitSource): Promise<void> {
    userStoppedGate.markUserStopped(sessionId, source)
    try {
      // 先 detach 再 destroy——destroySession 会删 processes/clientToId 条目，
      // 之后再经 getSessionByClient 反查会拿 undefined。
      this.svc.detachSession(sessionId)
      await this.pm.destroySession(sessionId)
      // stopped 终态须在 removeSessionEntry 前写（persistSessionOutcome 内部按 id 查
      // sessions Map，条目删除后静默跳过）。
      this.svc.persistSessionOutcome(sessionId, 'stopped', outcomeReason)
    } catch (e: unknown) {
      // detach/destroy/persist 失败只降级日志：收敛（终态三步）必须继续。
      console.error(`[message-dispatcher] forceQuitSession pre-terminal steps failed (sessionId=${sessionId}):`, e)
    } finally {
      // occupancy #10（D2 迁移，forceQuit/abort 超时收敛路径）：进程被强杀后 agent_settled /
      // compaction_end 永不到达，'full-reset' 行四维全复位（turn 机器 idle 行 + compacting/
      // bash/handingOff 布尔维全 false patch，结构上不再有「只复位一边」）——session.exited
      // 广播前发，且必须在 removeSessionEntry（内部 bus.clearSession）之前，否则帧送空集合。
      runDestroyStepIsolated('full-reset', sessionId, () => {
        const exiting = this.svc.getSession(sessionId)
        if (exiting) applySessionOccupancyTransition(exiting, this.messageBus, 'full-reset')
      })
      // session.exited 须在 removeSessionEntry 前发（其后 messageBus.clearSession 清空
      // 订阅者集合，再发等于消息被丢弃，前端一条也收不到）。code=null：强杀场景退出码未知，
      // 与 shared 协议「被信号杀死无退出码」语义一致。前端 handleSessionExited 会把
      // reason 作为 error 消息插入聊天流 + toast（与 pi 崩溃路径同一入口）。
      runDestroyStepIsolated('session.exited', sessionId, () => {
        const exitedMsg = { type: 'session.exited' as const, payload: { sessionId, code: null, reason: exitReason } }
        this.messageBus?.publish(sessionId, exitedMsg)
      })
      runDestroyStepIsolated('removeSessionEntry', sessionId, () => {
        this.svc.removeSessionEntry(sessionId)
      })
    }
  }

  /**
   * 直接执行 bash 命令（pi bash RPC，不经 LLM turn）——[MF-1-10] 委托 BashDispatcher
   * （实现整体搬移至 bash-dispatcher.ts；公开签名与行为逐字保持，时序不变量见彼处）。
   */
  sendBash(
    sessionId: string,
    command: string,
    excludeFromContext?: boolean,
  ): Promise<InternalBashDispatchReceipt> {
    return this.bash.sendBash(sessionId, command, excludeFromContext)
  }

  /**
   * [W1 fix-chat-flow-order D2] 按 sessionId 定向 flush bash 待落列——[MF-1-10] 委托
   * BashDispatcher（session-service 经 EventInterpreter.onAgentSettled 调用，签名不变）。
   */
  flushPendingBashResults(sessionId: string): void {
    this.bash.flushPendingBashResults(sessionId)
  }

  /**
   * 取消进行中的 bash 执行（pi abort_bash）——[MF-1-10] 委托 BashDispatcher（sent 回执
   * 真实化语义保持，见彼处方法头）。
   */
  abortBash(sessionId: string): Promise<{ sent: boolean }> {
    return this.bash.abortBash(sessionId)
  }

  /**
   * abort 共享的「getClient → 空抛」骨架。报错串保持 abort 历史形态（无前缀，测试锚定文本）；
   * bash 通道（abortBash）的同款骨架随 MF-1-10 搬移至 BashDispatcher（报错串逐字一致）。
   */
  private getClientOrThrow(sessionId: string): IPiEngine {
    const client = this.pm.getClient(sessionId)
    if (!client) {
      throw new Error(`Session ${sessionId} not found`)
    }
    return client
  }

}
