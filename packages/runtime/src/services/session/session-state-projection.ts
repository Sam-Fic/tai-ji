/**
 * SessionStateProjection — session 级状态派生视图域（S5 从 SessionService 迁出，
 * 设计 D2②：replicated states 快照派生视图族 + context/usage 副作用域同族合并——
 * 可观察输出同为「session 级状态向 renderer 发布」）。
 *
 * 上半（快照派生视图族，原 Facade 方法族逐字随迁）：per-session ReplicatedState 实例组
 * （四实例：thinkingLevel / modelId / usage / commands）的注册与播种、三条 fetch 窄访问器
 * （get_state / get_session_stats / get_commands，fetch 成功后挂钩发布
 * context.update / session.commands / session.state_changed——「派生一次」，W12/D7）。
 *
 * 下半（context/usage 副作用域，原 Facade 方法逐字随迁）：事件链路副作用
 * （applyContextUpdate 事件只失效 / handleTurnUsageSideEffects turn_end 兜底 /
 * handleTurnEndSideEffects agent_end 三副作用 / fetchAndBroadcastContext 恢复兜底）。
 * event-interpreter 经组合根（index.ts）回调消费前三个方法（Facade 一行委托到达，
 * D3 形态）；fetchAndBroadcastContext 经 ILifecycleSessionOps 由 restore/fork 路径
 * fire-and-forget 调用。
 *
 * 订阅接线（S5 核心，设计 D2②「换订阅者」）：onSessionRegistered 订阅者从 Facade
 * 换为本模块自身——组装根（Facade 构造器）先调 subscribe(lifecycle)，播种先于
 * record 注册与 reconciler 对账（lifecycle 按订阅顺序同步直发，扇出不设异常隔离）。
 * 销毁侧无事件——onSessionDisposed 由 Facade removeSessionEntry 第 12 步直调
 * （与 TraceSync.onSessionDisposed 并列）。
 *
 * 日志/错误消息前缀保留 `[session-service]`（G3 行为等价：错误诊断流也是可观察
 * 行为，迁出不改写日志归属，同 TraceSync 保留 `[session-trace]` 先例）。
 */
import type { ServerMessage } from '@taiji/shared'
import type { IProcessManager } from '../ports/pi-engine.js'
import type { SessionOutcome } from '../ports/session.js'
import type { IMessageBus } from '../message-bus/message-bus.js'
import type { IManagedSessionView } from './types.js'
import { applySessionOccupancyTransition } from './event-interpreter.js'
import { ReplicatedState } from './replicated-state.js'
import {
  createThinkingLevelStateConfig,
  createModelIdStateConfig,
  createUsageStateConfig,
  createCommandsStateConfig,
  type ThinkingLevelSnapshot,
  type ModelIdSnapshot,
  type UsageSnapshot,
  type CommandsSnapshot,
} from './replicated-states.config.js'
// 权威拉取与冷读（W2，session.getState 后端）：薄查询服务。构造点在本模块（deps 的
// pm + replicated states 全在投影内部，投影是活/冷同入口的天然所有者——设计 §3.3.3
// 「新增一个按 id 的公开查询入口」的落点），消费方经模块槽 getSessionStateQuery() 触达。
import {
  SessionStateQuery,
  bindSessionStateQuery,
} from './session-state-query.js'
// 冷读主会话分叉的两段定位（sessionMetaCache 全表遍历 / scanPiSessions force 全扫）
// 与 btw 线兜底定位（存储树布局公式）——单文件一概念的定位模块（不经 file-utils 转手，
// 避免 file-utils ⇄ locator 的 import 环：locator 要 import file-utils 的 scanPiSessions）。
import {
  findCachedSessionFileById,
  findScannedSessionFileById,
  findBtwLineFileByLayout,
} from '../../infra/pi/session-file-locator.js'
// 冷路径埋点落点（设计 §3.1「可观测」栏）：runtime logger，与 patched console 同源同文件。
import { logger } from '../../infra/logger.js'

// 压缩估算帧的百分比换算常数（两个语义分开命名，不共用一个 100）：
// PERCENT_MULTIPLIER = 比例→百分数的 ×100 换算；PERCENT_CAP = Math.min 封顶——估算越过
// 窗口的极端形态不产 >100 的荒谬百分数（语义见 publishContextEstimateFrame 头注释）。
const PERCENT_MULTIPLIER = 100
const PERCENT_CAP = 100

/**
 * per-session ReplicatedState 实例组（W7 + W8 data-source-governance，四实例）。
 *
 * thinkingLevel / modelId（W7）：快照唯一来源 get_state，失效源分别是
 * thinking_level_changed / switchModel RPC 响应。
 * usage（W8 + W10 收编）：快照唯一来源 get_session_stats().contextUsage，失效源 = context
 * 相关事件 turn_end / agent_end / compaction（汇聚于 applyContextUpdate）+ restore 拉取
 * （fetchContext）+ switchModel RPC（contextWindow 随模型变化）。W10 起五写点全部收编：
 * inputTokens 的旧 session 缓存直写（applyContextUpdate / fetchContext 回写）已删，
 * usage 实例快照是唯一数据源（getInputTokens / tokenCount 派生 / switchModel
 * 重算全读快照），inputTokens 竞态从「时序约定」变「结构不可能」。
 * commands（W8）：快照唯一来源 get_commands，失效源 = getCommands 全部调用路径
 * （激活发布 + renderer 主动查询，查询即失效）。
 * 事件与 RPC 响应永不直接写实例数据（只 markDirty）。session.thinkingLevel /
 * modelId 会话字段缓存是登记的永久双写形态（PR #185 S2 裁决，2026-08-20，登记表
 * #4/#5 修订）：播种 refetch 三实例异步竞速 + get_state 失败退避（1s/5s/15s）窗口内
 * 快照未就绪，state_changed 组合派生视图 fallback 读该缓存；toSummary（session 列表）
 * 亦消费该字段。usage 双写已终结（W10）。
 *
 * [HISTORICAL] label / queue 深度两实例已撤销（PR #185 data-governance review MF1/MF2，
 * 2026-08-20）：两实例 .get() 生产零消费，markDirty 触发的防抖 get_state 拉取纯浪费 RPC，
 * 真值路径分别是 session_info_changed 事件直写 setLabelCache（label 唯一真值源）与
 * queue_update 帧内 pendingMessageCount（= pi 队列深度推送派生视图，renderer 对账直读帧值）。
 * 「完成 W7/W8 发布通道」属新功能开发，不在 review 修复范畴，按登记表 #1/#6 修订记录在案。
 */
export interface SessionReplicatedStates {
  thinkingLevel: ReplicatedState<ThinkingLevelSnapshot>
  modelId: ReplicatedState<ModelIdSnapshot>
  usage: ReplicatedState<UsageSnapshot>
  commands: ReplicatedState<CommandsSnapshot>
}

/**
 * onSessionRegistered 订阅目标的结构化窄接口（组装根传入 lifecycle；测试可传 plain
 * object——G2：stub 面 = 消费方，单方法）。
 */
export interface SessionRegisteredSource {
  onSessionRegistered(handler: (sessionId: string) => void): void
}

/**
 * SessionStateProjection 装配依赖（窄注入，S5/D2 风格：deps 面构造期固定，
 * messageBus 经 getter 每次调用动态读——与 Facade setter 晚期注入语义逐字等价）。
 */
export interface SessionStateProjectionDeps {
  /** pi 进程管理（getClient：fetch 窄访问器的活跃判定 + RPC client）。 */
  pm: IProcessManager
  /** sessions Map 只读查询（lifecycle 所有者）：副作用域 session 定位 + 销毁检查。 */
  getSession(sessionId: string): IManagedSessionView | undefined
  /** sessions Map 存在性查询（publish 前销毁检查：已销毁不 publish，防 bus 重建已 clearSession 的 entry）。 */
  hasSession(sessionId: string): boolean
  /** MessageBus 当前值（Facade setter 晚期注入，未注入时 null → 广播 no-op）。 */
  getMessageBus(): IMessageBus | null
  /** Facade 保留域方法（fetchContext：ISessionService 对外查询，usage 失效在 Facade 侧经 getReplicatedStates 改道）。usagePercent 可选（[RT-4#7] 无值纪律）。 */
  fetchContext(sessionId: string): Promise<{ inputTokens: number; contextLimit: number; usagePercent?: number } | null>
  /** Facade 保留域方法（session_end 终态写入，message-dispatcher 窄接口同款消费——单一实现留 Facade）。 */
  persistSessionOutcome(sessionId: string, outcome: SessionOutcome, reason?: string): void
  /** Facade 私有 helper（project sidecar 兜底补写，唯一消费方 = 本域 handleTurn* 两方法）。 */
  tryPersistProjectBinding(session: IManagedSessionView): void
  /**
   * 整表会话列表广播（remote-use-mobile-v2 §6.3 fallback）：回合终态（handleTurnEndSideEffects
   * 的 persistSessionOutcome 后）补发既有 config.sessions 帧——未读信号的「新终态」触发源
   * （客户端 status 翻转 diff 消费）。缺席（未注入）= no-op，既有测试装配零变化。
   * 生产 = Facade 构造器注入（broker.broadcast + listPersistedSessions，与进程退出链
   * session-service.ts onSessionExit 的广播形态同构）。
   */
  broadcastSessionList?(): void
}

/**
 * D1（context-consistency Phase 1）：get_session_stats 响应是否为「合法无值」派生视图。
 * 与 createUsageStateConfig.fetchSnapshot 的派生视图口径镜像对齐：
 * - stats / stats.contextUsage 非对象 = 协议异常（fetchSnapshot 会 throw WireSnapshotSchemaError，
 *   实例退避重试）——fetch 未成功，不发占位帧，返回 false；
 * - contextUsage.tokens 非 number（pi tokens=null，compact 后无新 turn）= 空快照 {}——
 *   合法无值，返回 true。
 */
function isUsageNoValueProjection(stats: Record<string, unknown> | undefined): boolean {
  if (typeof stats !== 'object' || stats === null) return false
  const cu = stats.contextUsage
  if (typeof cu !== 'object' || cu === null) return false
  return typeof (cu as Record<string, unknown>).tokens !== 'number'
}

/**
 * cu.tokens 的窄读：number → 真值；其余（null / 缺失 / cu 非对象）→ undefined。
 * fetch 挂钩与 fetchContext 共用的「pi 真值到达」判定基准（真值到达即清压缩估算）。
 */
function readContextUsageTokens(stats: Record<string, unknown> | undefined): number | undefined {
  const cu = stats?.contextUsage
  if (typeof cu !== 'object' || cu === null) return undefined
  const tokens = (cu as Record<string, unknown>).tokens
  return typeof tokens === 'number' ? tokens : undefined
}

/**
 * cu.contextWindow 的窄读：正数 → 窗口；其余 → undefined。pi 的无值形态（tokens=null）
 * 仍随附 contextWindow（pi getContextUsage 返回 { tokens: null, contextWindow, percent: null }），
 * 估算帧 / fetchContext 估算兑底的窗口取自它（窗口恒是 pi 当前权威值，不落估算侧存储）。
 */
function readContextUsageWindow(stats: Record<string, unknown> | undefined): number | undefined {
  const cu = stats?.contextUsage
  if (typeof cu !== 'object' || cu === null) return undefined
  const contextWindow = (cu as Record<string, unknown>).contextWindow
  return typeof contextWindow === 'number' && contextWindow > 0 ? contextWindow : undefined
}

/**
 * W12：state_changed 组合派生视图的 diff 基线形状（2 字段；sessionId 是 map key 恒同值，不参与 diff）。
 * buildStateChangedPayload 产出的 payload 含 sessionId 字段，结构上是本形状的超集，可直接入基线。
 * D1：usage 三字段已从基线删除（协议收敛，payload 不再携带 usage）。
 */
interface SessionStateChangedBaseline {
  modelId: string
  thinkingLevel: string | undefined
}

/**
 * W12：modelId / thinkingLevel 两实例快照 → session.state_changed 组合派生视图 payload。
 * 快照缺失字段 fallback 双写缓存（session.modelId / thinkingLevel）——登记的永久形态
 * （PR #185 S2 裁决，2026-08-20）：播种 refetch 异步竞速 + 失败退避窗口内 .get() 为
 * undefined，缓存兜底（写方 = switchModel / setThinkingLevel RPC 成功后直写）。
 * D1（context-consistency Phase 1）：usage 三字段不再派生（usage 只经 context.update 帧，
 * 旧「无快照 ?? 0 基线」编码随协议删除）。
 */
function buildStateChangedPayload(
  sessionId: string,
  session: IManagedSessionView,
  states: SessionReplicatedStates,
): SessionStateChangedBaseline & { sessionId: string } {
  return {
    sessionId,
    modelId: states.modelId.get()?.modelId ?? session.modelId,
    thinkingLevel: states.thinkingLevel.get()?.thinkingLevel ?? session.thinkingLevel,
  }
}

/**
 * W12：state_changed 组合派生视图的 diff 判定（2 字段全等 → 同值组合不重复发帧）。
 * thinkingLevel 的 30s 周期兜底重新拉取会高频触发发布挂钩，靠本判定抑制重复帧。
 */
function stateChangedPayloadEquals(a: SessionStateChangedBaseline, b: SessionStateChangedBaseline): boolean {
  return a.modelId === b.modelId
    && a.thinkingLevel === b.thinkingLevel
}

export class SessionStateProjection {
  /**
   * W7/W8：per-session ReplicatedState 实例组（四实例：thinkingLevel / modelId /
   * usage / commands）。Map 分区（ADR-0049）：注册点 onSessionRegistered（S5 起本模块
   * 订阅接线，create/restore/fork 三入口汇聚），销毁点 onSessionDisposed（主动删 +
   * 进程退出汇聚，dispose 停防抖/退避/周期兜底全部定时器）。
   */
  private readonly replicatedStates = new Map<string, SessionReplicatedStates>()
  /** W12：state_changed 组合派生视图的 diff 基线（per-session，onSessionDisposed 一并清除）。 */
  private readonly lastPublishedStateChanged = new Map<string, SessionStateChangedBaseline>()
  /**
   * 压缩后上下文用量估算（per-session，tokens）。压缩落盘后、压缩后首个 assistant 响应前，
   * pi get_session_stats.contextUsage.tokens 返回 null（pi 实装锚点：dist/core/agent-session.js
   * getContextUsage——latest compaction 无 post-compaction usage 即无权威值，保守不把压缩前
   * 的旧 assistant usage 当真）。该窗口内 context.update 的服务值 = 本估算而非「无值占位帧」
   * （占位帧被前端渲染成「已用 0」，即压缩后 ICON 丢数值的根因）。估算值是事实推算
   * （压缩落盘时刻按 pi 同款公式对压缩后投影逐消息估算，非时间推测，ADR-0122 口径），
   * 服务序：pi 真值（tokens 为 number）> 压缩估算 > 无值占位。写点唯一 =
   * applyCompactionContextEstimate（同步 compaction_end 的 estimatedTokensAfter / smart-context
   * 后台落盘信号 tokensAfter 两路汇聚）；清除点 = pi 真值到达（fetch 挂钩 / fetchContext）+
   * onSessionDisposed。模型切换不清（token 估算不随窗口变；服务时窗口取自当次 pi 随附值）。
   */
  // @data-owner #3（data-source-registry.md）：主表 #3「上下文用量」的 compaction 估算写点载体——估算登记/清除语义与登记表该行 2026-12-05 修订段同批维护（检查项 5 双向锁定）
  private readonly compactionContextEstimates = new Map<string, number>()
  /**
   * W2：按会话 id 的权威状态查询薄服务（session.getState 后端）。构造期固定（deps 全部
   * 只读、无状态），并绑定为进程实例供 transport 读（模块槽 getSessionStateQuery）。
   * 与 replicatedStates 的分工：实例组是**活会话**的模型/档位事实源（含失效与防抖），
   * 本查询服务只做「活读快照 / 冷读文件」的分派，自身无定时器、无 dirty、不 spawn。
   */
  readonly stateQuery: SessionStateQuery

  constructor(private readonly deps: SessionStateProjectionDeps) {
    this.stateQuery = new SessionStateQuery({
      // 风险点 1：只准 getClient（禁 ensureActive——它会转 ensureProcess/ensureRestored → spawn）
      getClient: (sessionId) => this.deps.pm.getClient(sessionId),
      // 风险点 2：只读实例快照；undefined = 未就绪，查询服务不触发 restore
      getReplicatedStates: (sessionId) => this.replicatedStates.get(sessionId),
      // 风险点 3：filePath 只准来自扫描两段（主会话）或 btw 线的注册表记录 / 存储树布局
      locateMainSessionFileFromCache: (sessionId) => findCachedSessionFileById(sessionId),
      locateMainSessionFileFromDisk: (sessionId) => findScannedSessionFileById(sessionId),
      // btw 判别两步（dmg-r1-3，判别成本从低到高）：
      // ① 注册表判别（本注入，冷读第一步）：lifecycle 记录 surface==='btw' 的
      //    sessionFilePath（= BtwLineRecord.sessionFilePath 在 lifecycle 记录上的镜像）。
      //    纯内存读、无磁盘枚举；主会话（surface 'sidebar' / 未注册）返 undefined，
      //    冷读走主会话两段。
      locateBtwLineFile: (sessionId) => {
        const rec = this.deps.getSession(sessionId)
        if (rec?.surface === 'btw') return rec.sessionFilePath
        return undefined
      },
      // ② 布局兜底（查询链两段均未命中后才调）：重启后的线不在 lifecycle.sessions
      //    （rebuildFromDisk 只重建 BtwService.registry），由存储树布局公式定位——
      //    与注册表记录读同一个文件，寻址方式不同（见 findBtwLineFileByLayout）。
      //    伴生返回本轮枚举的 mainSid 目录数，进冷读埋点 scannedDirCount。
      locateBtwLineFileByLayout: (sessionId) => findBtwLineFileByLayout(sessionId),
      // 冷路径埋点（设计 §3.1「可观测」栏）：单次耗时 + 扫描目录数 + 定位来源 + 是否命中。
      // 四要素重审触发（单次冷开 > 200ms 或 cwd 目录数 > 200）的数据来源；debug 级——
      // 冷读频度低（打开视图/缓存缺失/重连三时机各一次），不占常规日志量。
      onColdRead: (trace) => logger.debug('[session-state-query] cold read', {
        sessionId: trace.sessionId,
        source: trace.source,
        durationMs: trace.durationMs,
        scannedDirCount: trace.scannedDirCount,
        found: trace.found,
      }),
    })
    bindSessionStateQuery(this.stateQuery)
  }

  /**
   * 组装期订阅接线（S5/D2②「换订阅者」）：向 lifecycle 注册本模块的播种 handler。
   * 必须先于其余订阅者（record 注册 / reconciler）注册——lifecycle 按订阅顺序同步
   * 直发，播种先于对账 = 迁移前 Facade 订阅体内顺序逐一等价。
   */
  subscribe(source: SessionRegisteredSource): void {
    source.onSessionRegistered((sessionId) => {
      // W7：注册 per-session 标量实例并播种首份快照（create/restore/fork 三入口的汇聚点）。
      // 播种走 refetch 立即拉取——session 激活后 renderer 要消费的 session 级状态必须主动拉取
      //（Runtime broadcast 时序竞争 [HISTORICAL]，架构约定）。
      // W12：session.commands 的激活发布不再单独直连 RPC（旧 fetchAndBroadcastCommands 已删），
      // 播种 fetch 经 fetchCommandsSnapshot 的快照应用后挂钩发布（publishCommandsSnapshot）。
      this.registerReplicatedStates(sessionId)
    })
  }

  /**
   * W7/W8：per-session 实例组访问器。消费方：Facade 残余域读点（switchModel /
   * handleSessionReloaded / getInputTokens / getUsagePercent / toSummary / getCommands /
   * fetchContext 的 markDirty 与 .get，经 getScalarReplicatedStates 对外一行委托供
   * 组合根 thinkingLevelState 延迟解析与测试断言）。session 未注册（非活跃 / 已销毁）
   * 返回 undefined，调用方安全跳过。
   */
  getReplicatedStates(sessionId: string): SessionReplicatedStates | undefined {
    return this.replicatedStates.get(sessionId)
  }

  // ── context/usage 副作用域（原 Facade 方法逐字随迁；interpreter 经组合根消费）──

  /**
   * 处理 context.update（pi agent_end/turn_end 推送 inputTokens + totalTokens）。session 级状态单一 owner。
   * index.ts onContextUpdate 经 Facade 一行委托仅调本方法。
   *
   * W12（data-source-governance P1.5）：事件只做失效——usage markDirty 后防抖重新拉取
   * get_session_stats，快照应用后经 fetchSessionStatsSnapshot 的挂钩发布 context.update
   * （payload 全字段来自 usage 实例快照），旧「事件即时值 + resolver 窗口重算再转发」的
   * 事件直写中间层已删（plan W12 步骤 3）。事件参数不再进任何 payload；发布延迟 =
   * 防抖窗口 + 快照 RPC（毫秒级），防抖到点收敛的 pi 权威 percent 与事件即时值同源同值
   * （event-adapter 翻译层同源直出，W10 论证），last-value 不因切换漂移。
   *
   * W10 owner 结构（五写点全部只做 usage 实例 markDirty，实例 fetch get_session_stats 是
   * 唯一数据写路径；tokenCount 派生见 toSummary 注释）：与 switchModel 的乱序竞态从结构上
   * 不可能——单一数据源 + 单一写入路径，两处失效任意顺序到达，防抖到点后快照收敛 pi
   * 权威值（结构自愈，见 switchModel 注释的 W10 段）。
   */
  applyContextUpdate(sessionId: string, _inputTokens: number, _totalTokens?: number): void {
    // usage 失效（事件只做失效——markDirty 置 dirty + 防抖重新拉取 get_session_stats 快照，
    // usage 实例唯一数据写路径）。0 值事件同样失效（与 W10 行为一致：失效在旧 0 值门控之前）。
    this.replicatedStates.get(sessionId)?.usage.markDirty()
  }

  /**
   * 压缩事实点的上下文估算登记（组合根经 Facade 一行委托消费；两个事实源：同步
   * compaction_end 的 result.estimatedTokensAfter（pi 自算）与 smart-context 后台落盘信号的
   * tokensAfter（扩展按 pi 同款公式在落盘现场估算，分量 = system 上下文 + 压缩摘要 + 保留段）。
   *
   * 登记后 markDirty usage：防抖到点重新拉取 get_session_stats，pi 仍无值（tokens=null，
   * 压缩后首个 assistant 响应前的窗口）时发布挂钩改发估算帧（见 fetchSessionStatsSnapshot），
   * 替代无值占位帧（前端把无值渲染成「已用 0」）。非正数 / 非有限值不登记（无意义估算，
   * 维持占位帧语义）。新压缩覆盖旧估算（最新压缩的投影才是当前上下文的推算基准）。
   */
  applyCompactionContextEstimate(sessionId: string, estimatedTokens: number): void {
    if (!Number.isFinite(estimatedTokens) || estimatedTokens <= 0) return
    this.compactionContextEstimates.set(sessionId, estimatedTokens)
    this.replicatedStates.get(sessionId)?.usage.markDirty()
  }

  /** 压缩估算读点（fetchContext 无值分支的兑底合成输入）。 */
  getCompactionContextEstimate(sessionId: string): number | undefined {
    return this.compactionContextEstimates.get(sessionId)
  }

  /** pi 真值到达即清压缩估算（真实值 > 推算值；服务序见 compactionContextEstimates 字段注释）。 */
  clearCompactionContextEstimate(sessionId: string): void {
    this.compactionContextEstimates.delete(sessionId)
  }

  /**
   * turn_end 单 turn 副作用（W3 迁移自 attachUsageListener turn_end 分支）。
   *
   * 承载 turn_end 时机的 project sidecar 兜底补写——第一个 turn_end 时 pi 已完成该轮
   * flush（session 文件已存在），existsSync 检查通过。label 持久化已不在此承载
   *（W1 数据源治理：活跃 label 唯一写入口 = renameSession/create/fork 的 set_session_name RPC）。
   */
  handleTurnUsageSideEffects(sessionId: string): void {
    const session = this.deps.getSession(sessionId)
    if (!session) return
    // D14 语义修正：turn_end 时 pi 已完成 flush（文件存在）→ 兜底补写归属 project sidecar
    //（create 时文件未落盘被 existsSync 检查跳过，内存态 projectId 在此落盘）。
    this.deps.tryPersistProjectBinding(session)
  }

  /**
   * agent_end 副作用（W3 迁移自 attachUsageListener agent_end 分支）。
   *
   * 承载三个副作用：
   *   1. occupancy #3 'settling' 转移（session-dead-structural-fixes D2 挂点迁移，u3b）——
   *      原直写 isGenerating=false 与 interpreter 侧 #3（turn-end → settling）是「agent_end
   *      两边各写一处且非原子」的漂移形态（设计 §2.3 根因 1），改调 'settling' 行后原语原子
   *      完成合并与广播。interpreter #3 保留为幂等去重的防御性冗余。
   *   2. project sidecar 兜底补写 —— turn_end 时仍未落盘则在此补写（label 持久化已不在此
   *      承载：W1 起活跃 label 唯一写入口 = set_session_name RPC）。
   *   3. session_end 终态写入（W4，ADR 0042）—— 让 scanner 读到终态，前端无需预加载历史。
   *
   * @param stopReason pi agent_end 的 stopReason。
   *   outcome 映射：'error'→error，'aborted'→stopped，其余→done。
   *   aborted 走 stopped 与 message-dispatcher.abort 路径一致（abort 写 stopped 后若 pi 仍发
   *   agent_end{stopReason:'aborted'}，此处也写 stopped，两条 session_end 一致不冲突）。
   * @param willRetry [chat-flow-consistency willRetry 分层，design-turn-statemachine 缺陷 1
   *   方案 A] pi agent_end 恒带的中间失败标志：true = 本次 error 是 pi 自动重试的中间失败、
   *   turn 并未结束（attempt 级终态而非回合级终态）——**跳过终态 sidecar 写入**（否则重试
   *   成功前的每次中间失败都写 error 终态，重试期间进程崩溃会停在 error）。'settling' 转移
   *   与 project sidecar 兜底保留——attempt 间隙的真实阶段就是 settling（retry 续跑的
   *   turn-start 会把 turn 推回 generating，机器全组合表已覆盖该路径）。
   */
  handleTurnEndSideEffects(sessionId: string, stopReason?: string, willRetry?: boolean): void {
    const session = this.deps.getSession(sessionId)
    if (!session) return
    applySessionOccupancyTransition(session, this.deps.getMessageBus(), 'settling')
    // D14 语义修正：agent_end 兜底补写归属（turn_end 时仍未落盘则在此补写）。
    this.deps.tryPersistProjectBinding(session)
    // W4：写 session_end 终态。aborted→stopped（与 abort 路径一致），error→error，其余→done。
    // willRetry=true（中间失败）跳过——终态写入是回合级副作用，attempt 级失败不落盘。
    if (willRetry === true) return
    const outcome = stopReason === 'error' ? 'error'
      : stopReason === 'aborted' ? 'stopped'
        : 'done'
    this.deps.persistSessionOutcome(sessionId, outcome)
    // [remote-use-mobile-v2 §6.3 fallback] 回合终态即整表广播（既有 config.sessions
    // 通道补发）：未读信号的「新终态」触发源——客户端以 status 翻转（done/error/stopped）
    // diff 点亮非活跃会话未读。willRetry attempt 级失败已在上方提前 return（不写终态也
    // 不广播——回合未结束，终态边沿未发生）。频度契约 = 每回合终态恰好一帧（事件边界
    // 去重，禁定时器合帧；护栏单测 broadcast-session-list-fanout.test.ts 钉住）。异常
    // 隔离依赖事件链调用方的 per-event try/catch（session-rename-fanout 同款）。
    this.deps.broadcastSessionList?.()
  }

  /**
   * agent_settled 副作用（session-dead 2026-09-10 补丁）：run 级联结束 → occupancy #4 'idle'
   * 转移（session-dead-structural-fixes D2 挂点迁移，u3b——原直写 isGenerating=false 改调
   * 'idle' 行，原语原子完成「isGenerating=false 派生 + turn='idle' 合并」；interpreter 侧 #4
   * 幂等去重，settled 边沿时派生视图即时归位）。
   *
   * 与上方 agent_end 副作用的分工（pi 实装依据）：`agent_end` 由 Agent 每次 attempt 发出，
   * retry / auto-compaction 续跑会**重发**，本身不是 run 终点；真正的终点是 `_runAgentPrompt`
   * 的 `finally` 中 `_emitAgentSettled()`（pi dist/core/agent-session.js:772-786），且存在
   * 「post-run 尾段返回 false 直接 settle」这条不含 agent_end 的收尾路径（同文件 :787+）。
   *
   * 缺本挂点的后果：occupancy 的占用复位只依赖 agent_end。若 prompt 恰落在「post-run 尾段」
   *（_flushPendingBashMessages 等 I/O，可达百毫秒级、**每次 run 结束都经过**）窗口，则
   * agent_end 已发而 settle 未完成 → isGenerating 永久残留 true：occupancy 已被 #4 复位为
   * idle（前端照常 flush），但 busy 预检读 occupancy → 后续每条消息被拒，只能等 abort /
   * 进程退出（幽灵忙碌，与本次事故同类）。
   *
   * 语义依据：agent_settled = run 级联结束（pi finally），此刻必无 turn 在跑 → 'idle' 转移正确。
   * 反向竞态（本复位晚于「新 run 受理 prompt」的置位）由 pi 的活跃 run 直拒兜住：pi 对活跃
   * run 的 prompt 抛 "Agent is already processing"（锚点 pi 1.0.0 dist/core/agent-session.js
   * prompt，run 活跃时 prompt 直拒）——投递内核按真失败首败即停显式上报、不反转 occupancy
   *（原 busy 反转纠偏转移已随忙闲门禁退役，u5a：受理即出站下文本投递恒带 streamingBehavior，
   * pi 忙时入队不拒，见 session-delivery-registry promptAwaitingCompaction 注释），occupancy
   * 以本挂点的 'idle' 复位为准。
   */
  handleAgentSettledSideEffects(sessionId: string): void {
    const session = this.deps.getSession(sessionId)
    if (!session) return
    applySessionOccupancyTransition(session, this.deps.getMessageBus(), 'idle')
  }

  /**
   * 拉取上下文用量并触发广播（restoreSession / forkSession 兜底用）。
   *
   * W12：广播职责归 usage fetch 挂钩（publishContextFromSnapshot）——本方法只做「查询即
   * 失效」（fetchContext 内 markDirty → 防抖重新拉取 → 快照应用后挂钩发布）。fetchContext 返回
   * null（compact 后无值）时不失效，快照保持旧值——对齐旧「null 不广播」语义。
   * 注意：挂钩发布的广播可能早于前端订阅新 sessionId 通道（时序竞争，见架构约定 #7），
   * 前端 useContextUsage composable 的恢复路径（每次切入视图拉 session.getContext）保证到达。
   * fire-and-forget 语义：失败不阻塞 session 恢复。
   */
  async fetchAndBroadcastContext(sessionId: string): Promise<void> {
    try {
      await this.deps.fetchContext(sessionId)
    // eslint-disable-next-line taste/no-silent-catch -- 兜底拉取失败无影响（前端主动拉是主路径）
    } catch (e) {
      console.warn('[session-service] fetchAndBroadcastContext failed:', e)
    }
  }

  // ── 快照派生视图族（原 Facade 私有方法族逐字随迁）──

  /**
   * W7/W8：注册 per-session 实例组（四实例）并 refetch 播种。
   * 配置即登记表条目（replicated-states.config.ts）；fetch 统一走窄访问器（fetchStateSnapshot /
   * fetchSessionStatsSnapshot / fetchCommandsSnapshot，复用 rpc-client 对应方法）。
   * 幂等注册（同 id 重复注册先 dispose 旧实例，防定时器泄漏）。
   */
  registerReplicatedStates(sessionId: string): SessionReplicatedStates {
    const existing = this.replicatedStates.get(sessionId)
    if (existing) {
      existing.thinkingLevel.dispose()
      existing.modelId.dispose()
      existing.usage.dispose()
      existing.commands.dispose()
    }
    // W12：modelId / thinkingLevel 的 fetch 走带 state_changed 发布挂钩的包装（快照应用后
    // 组合派生视图）；usage / commands 的 fetch 各自带发布挂钩（fetchSessionStatsSnapshot /
    // fetchCommandsSnapshot），无需裸 fetchState。
    // [code-harden RT-4#3] diagnosticLabel：实例身份进失败 warn 日志（字段域 + sessionId），
    // 快照退避/耗尽不再零线索。
    const fetchStateForStateChanged = () => this.fetchStateSnapshotWithStatePublish(sessionId)
    const states: SessionReplicatedStates = {
      thinkingLevel: new ReplicatedState({
        ...createThinkingLevelStateConfig(fetchStateForStateChanged),
        diagnosticLabel: `thinkingLevel(${sessionId})`,
      }),
      modelId: new ReplicatedState({
        ...createModelIdStateConfig(fetchStateForStateChanged),
        diagnosticLabel: `modelId(${sessionId})`,
      }),
      usage: new ReplicatedState({
        ...createUsageStateConfig(() => this.fetchSessionStatsSnapshot(sessionId)),
        diagnosticLabel: `usage(${sessionId})`,
      }),
      commands: new ReplicatedState({
        ...createCommandsStateConfig(() => this.fetchCommandsSnapshot(sessionId)),
        diagnosticLabel: `commands(${sessionId})`,
      }),
    }
    this.replicatedStates.set(sessionId, states)
    states.thinkingLevel.refetch()
    states.modelId.refetch()
    states.usage.refetch()
    states.commands.refetch()
    return states
  }

  /**
   * W7：get_state 快照拉取——thinkingLevel / modelId 实例的唯一 fetch 入口
   * （复用 rpc-client getState）。无活跃 client 时抛错 → 实例按快照失败处理（退避重试 +
   * 保留旧值，W6 核心不变量 2）。
   */
  private async fetchStateSnapshot(sessionId: string): Promise<Record<string, unknown> | undefined> {
    const client = this.deps.pm.getClient(sessionId)
    if (!client) {
      throw new Error(`[session-service] get_state unavailable: no active pi client for session ${sessionId}`)
    }
    return client.getState()
  }

  /**
   * W8：get_session_stats 快照拉取——usage 实例的唯一 fetch 入口（复用 rpc-client
   * getSessionStats）。无活跃 client 抛错 → 实例按快照失败退避重试 + 保留旧值。
   *
   * W12：fetch 成功后排一次 context.update 发布（setTimeout 0 宏任务——fetch promise
   * resolve 后 doFetch 的 applySnapshot 在微任务链上先于宏任务执行，发布读到的必是已应用
   * 快照）。播种 refetch / context 事件失效（applyContextUpdate）/ fetchContext 查询失效 /
   * switchModel 失效的每次 fetch 都经本入口 ⇒ stateSnapshot 的 context last-value 恒 ==
   * owner 快照（「派生一次」，D7）。fetch 失败（throw）不发布——快照未变。
   *
   * D1（context-consistency Phase 1）：fetch 成功且派生视图为空快照（pi tokens=null 合法无值）
   * 时挂钩改发「无值占位帧」（仅含 sessionId，typeKey='context' last-value 显式登记无值态，
   * 切回的 stateSnapshot 回放可区分「该 session 无值」与「从未收到帧」）。空派生视图判定在
   * fetch 返回值上做而非实例 .get()——ownerSnapshotMerge 对空快照保持旧值，.get() 拿到的
   * 是旧值不是「空」；.get() 为 undefined（从未 fetch 成功 / 退避窗口）时值可能马上就来，
   * 不发占位帧防消费方误写 no-value。
   */
  private async fetchSessionStatsSnapshot(sessionId: string): Promise<Record<string, unknown> | undefined> {
    const client = this.deps.pm.getClient(sessionId)
    if (!client) {
      throw new Error(`[session-service] get_session_stats unavailable: no active pi client for session ${sessionId}`)
    }
    const stats = await client.getSessionStats() as Record<string, unknown> | undefined
    const noValue = isUsageNoValueProjection(stats)
    // pi 真值到达（tokens 为 number）即清压缩估算——服务序「pi 真值 > 压缩估算 > 占位」。
    // cu 非对象的协议异常形态不清（fetchSnapshot 将 throw，估算保持兑底语义）。
    if (readContextUsageTokens(stats) !== undefined) this.compactionContextEstimates.delete(sessionId)
    setTimeout(() => {
      if (noValue) {
        // 压缩估算在场（pi 随附窗口已知）→ 发「估算帧」而非无值占位帧：压缩后无新 turn
        // 窗口内前端「已用」显示压缩后推算值而非 0。窗口缺失（模型未配 contextWindow 等）
        // 无从算 percent，退回占位帧（renderer 三字段全定义才算合法帧）。
        const estimate = this.compactionContextEstimates.get(sessionId)
        const contextWindow = readContextUsageWindow(stats)
        if (estimate !== undefined && contextWindow !== undefined) {
          this.publishContextEstimateFrame(sessionId, estimate, contextWindow)
        } else {
          this.publishContextNoValuePlaceholder(sessionId)
        }
      } else {
        this.publishContextFromSnapshot(sessionId)
      }
      this.publishStateChangedFromSnapshot(sessionId)
    }, 0)
    return stats
  }

  /**
   * W12：读 usage 实例快照发布 context.update（state topic，last-value == owner 快照）。
   * 三字段任一 undefined 不发布（快照未就绪——fetch 失败退避 / 播种竞速窗口；真无值走
   * publishContextNoValuePlaceholder 占位帧，见 fetchSessionStatsSnapshot D1 注释）。
   */
  private publishContextFromSnapshot(sessionId: string): void {
    if (!this.deps.hasSession(sessionId)) return // session 已销毁：不 publish（防 bus 重建已 clearSession 的 entry）
    const snapshot = this.replicatedStates.get(sessionId)?.usage.get()
    if (
      snapshot?.inputTokens === undefined
      || snapshot?.usagePercent === undefined
      || snapshot?.contextLimit === undefined
    ) return
    const msg: ServerMessage = {
      type: 'context.update',
      id: `ctx_${Date.now()}`,
      payload: { sessionId, inputTokens: snapshot.inputTokens, contextLimit: snapshot.contextLimit, usagePercent: snapshot.usagePercent },
    }
    this.deps.getMessageBus()?.publish(sessionId, msg)
  }

  /**
   * D1（context-consistency Phase 1）：无值占位帧——仅含 sessionId 的 context.update。
   * 触发条件 = 本次 fetch 成功且派生视图为空快照（pi tokens=null；见 fetchSessionStatsSnapshot
   * 的判定注释）。写入 typeKey='context' 的 last-value 后，stateSnapshot 回放能区分「该
   * session 无值」与「从未收到帧」。协议层语义：字段缺失 = 无值（0 基线帧已随 D1 消失）。
   */
  private publishContextNoValuePlaceholder(sessionId: string): void {
    if (!this.deps.hasSession(sessionId)) return // session 已销毁：不 publish（防 bus 重建已 clearSession 的 entry）
    const msg: ServerMessage = {
      type: 'context.update',
      id: `ctx_${Date.now()}`,
      payload: { sessionId },
    }
    this.deps.getMessageBus()?.publish(sessionId, msg)
  }

  /**
   * 压缩估算帧（形状与真值帧一致：三字段齐备——renderer 的合法帧判据是三字段全定义）。
   * usagePercent = 估算 tokens / pi 随附窗口换算（无值窗口内 pi 无权威 percent 可读），
   * 四舍五入取整与真值帧同口径，100 封顶（估算越过窗口的极端形态不产荒谬百分数）。
   * 发布门与占位帧同款：session 已销毁不 publish（防 bus 重建已 clearSession 的 entry）。
   */
  private publishContextEstimateFrame(sessionId: string, estimatedTokens: number, contextWindow: number): void {
    if (!this.deps.hasSession(sessionId)) return
    const usagePercent = Math.min(Math.round((estimatedTokens / contextWindow) * PERCENT_MULTIPLIER), PERCENT_CAP)
    const msg: ServerMessage = {
      type: 'context.update',
      id: `ctx_${Date.now()}`,
      payload: { sessionId, inputTokens: estimatedTokens, contextLimit: contextWindow, usagePercent },
    }
    this.deps.getMessageBus()?.publish(sessionId, msg)
  }

  /**
   * fetchContext 无值分支的压缩估算兑底：pi tokens=null（压缩后无新 turn）且压缩估算在场时，
   * 用估算 + pi 随附窗口合成 context.update payload 形状——renderer 恢复拉取路径（
   * session.getContext）与广播路径（估算帧）同源同值（同一条估算事实，两路不各算各的）。
   * 无估算 / cu 缺失（model 未知时 contextUsage 整个 undefined）→ null（调用方维持既有
   * null 语义，前端显无值）。窗口缺失时 contextLimit=0、usagePercent 缺省（renderer
   * hasPercent=false 只显用量不显百分比，与真值帧同形）。
   */
  resolveFetchContextFallback(
    sessionId: string,
    cu: { tokens: unknown; contextWindow: unknown } | undefined,
  ): { inputTokens: number; contextLimit: number; usagePercent?: number } | null {
    const estimate = this.compactionContextEstimates.get(sessionId)
    if (estimate === undefined || typeof cu !== 'object' || cu === null) return null
    const contextWindow = typeof cu.contextWindow === 'number' ? cu.contextWindow : 0
    return {
      inputTokens: estimate,
      contextLimit: contextWindow,
      usagePercent: contextWindow > 0 ? Math.min(Math.round((estimate / contextWindow) * PERCENT_MULTIPLIER), PERCENT_CAP) : undefined,
    }
  }

  /**
   * W8：get_commands 快照拉取——commands 实例的唯一 fetch 入口（复用 rpc-client getCommands）。
   * 无活跃 client 抛错 → 实例按快照失败退避重试 + 保留旧值。
   *
   * W12：fetch 成功后排一次 session.commands 发布（setTimeout 0 宏任务——fetch promise
   * resolve 后 doFetch 的 applySnapshot 在微任务链上先于宏任务执行，发布读到的必是已应用
   * 快照）。播种 refetch / 查询即失效（getCommands）/ 防抖重新拉取的每次 fetch 都经本入口 ⇒
   * stateSnapshot 的 commands last-value 恒 == owner 快照（「派生一次」，D7）。fetch 失败
   * （throw）不发布——快照未变，无需刷新 last-value。
   */
  private async fetchCommandsSnapshot(sessionId: string): Promise<unknown> {
    const client = this.deps.pm.getClient(sessionId)
    if (!client) {
      throw new Error(`[session-service] get_commands unavailable: no active pi client for session ${sessionId}`)
    }
    const result = await client.getCommands()
    setTimeout(() => this.publishCommandsSnapshot(sessionId), 0)
    return result
  }

  /** W12：读 commands 实例快照发布 session.commands（state topic，last-value == owner 快照）。 */
  private publishCommandsSnapshot(sessionId: string): void {
    if (!this.deps.hasSession(sessionId)) return // session 已销毁：不 publish（防 bus 重建已 clearSession 的 entry）
    const commands = this.replicatedStates.get(sessionId)?.commands.get()?.commands
    if (commands === undefined) return // 快照未就绪（首次拉取失败窗口）：不发（对齐旧路径失败不发）
    const msg: ServerMessage = { type: 'session.commands', payload: { sessionId, commands } }
    this.deps.getMessageBus()?.publish(sessionId, msg)
  }

  /**
   * W12：读 modelId / thinkingLevel 两实例快照组合发布 session.state_changed
   *（state topic，payload 全字段来自实例快照）。
   *
   * 触发点 = 各实例的 fetch 成功挂钩（fetchStateSnapshotWithStatePublish /
   * fetchSessionStatsSnapshot）——任一实例快照应用后刷新组合，全部收敛后 last-value 为
   * 终态组合（中间态帧由下方 diff 抑制去重，renderer 幂等覆盖）。
   * 快照缺失字段 fallback 双写缓存（session.modelId / thinkingLevel）——登记的永久形态
   * （PR #185 S2 裁决，2026-08-20）：播种 refetch 实例异步竞速，先落定者即触发本发布，
   * 未落定实例 .get() 为 undefined；get_state 失败退避（1s/5s/15s）窗口同理。缓存由
   * switchModel / setThinkingLevel RPC 成功后直写保持最新，兜底值即 pi 生效值。
   * D1（context-consistency Phase 1）：usage 三字段已从本帧删除——usage 只经 context.update
   * 一条帧贯穿，本方法不再派生 usage（旧「无快照 ?? 0 基线」随协议删除）。
   * diff 抑制：thinkingLevel 的 30s 周期兜底重新拉取会高频触发挂钩，同值组合不重复发帧。
   */
  private publishStateChangedFromSnapshot(sessionId: string): void {
    if (!this.deps.hasSession(sessionId)) return // session 已销毁：不 publish（防 bus 重建已 clearSession 的 entry）
    const session = this.deps.getSession(sessionId)
    const states = this.replicatedStates.get(sessionId)
    if (!session || !states) return
    const payload = buildStateChangedPayload(sessionId, session, states)
    const last = this.lastPublishedStateChanged.get(sessionId)
    if (last && stateChangedPayloadEquals(last, payload)) return
    this.lastPublishedStateChanged.set(sessionId, payload)
    // wave:perf-w09（D1-2）：session.state_changed 单通道走 bus publish
    //（wave:perf-w06：state_changed 已入 bus 的 STATE_TYPE_KEY_MAP——publish 分配 seq 写
    // stateSnapshot、不入 streamRing，重连由 stateSnapshot 恢复。）
    const stateMsg: ServerMessage = {
      type: 'session.state_changed',
      id: `push_${Date.now()}`,
      payload,
    }
    this.deps.getMessageBus()?.publish(sessionId, stateMsg)
  }

  /**
   * W12：modelId / thinkingLevel 实例的 fetch 包装——get_state 快照应用后挂钩发布
   * session.state_changed（组合派生视图）。与 fetchStateSnapshot 的关系：多一层「fetch 落定
   * （成功或失败）→ setTimeout 0 宏任务发布」（宏任务晚于 doFetch 的 applySnapshot 微任务
   * 链，成功路径发布读到的必是已应用快照）。失败路径同样排发布：payload 走快照缺失的
   * fallback 双写缓存（永久形态，见 publishStateChangedFromSnapshot 注释）——对齐旧
   * broadcastSessionState「get_state 失败不阻塞、thinkingLevel 回退缓存值」语义；
   * rethrow 由 finally 透传，实例退避重试语义不变。
   */
  private async fetchStateSnapshotWithStatePublish(sessionId: string): Promise<Record<string, unknown> | undefined> {
    try {
      return await this.fetchStateSnapshot(sessionId)
    } finally {
      setTimeout(() => this.publishStateChangedFromSnapshot(sessionId), 0)
    }
  }

  // ── 销毁清理（Facade removeSessionEntry 第 12 步直调，与 TraceSync.onSessionDisposed 并列）──

  /**
   * W7/W8 + W12：销毁 per-session 实例组与 state_changed diff 基线（主动删 + 进程退出
   * 汇聚点）。dispose 停防抖/退避/周期兜底全部定时器；基线随 session 销毁清除（防同 id
   * 重建后误判同值）。幂等（无实例组时 no-op）。
   */
  onSessionDisposed(sessionId: string): void {
    const replicated = this.replicatedStates.get(sessionId)
    if (replicated) {
      replicated.thinkingLevel.dispose()
      replicated.modelId.dispose()
      replicated.usage.dispose()
      replicated.commands.dispose()
      this.replicatedStates.delete(sessionId)
    }
    this.lastPublishedStateChanged.delete(sessionId)
    this.compactionContextEstimates.delete(sessionId)
  }
}
