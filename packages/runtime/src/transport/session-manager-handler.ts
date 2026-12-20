/**
 * SessionManagerHandler — 处理 agent-managed session 请求。
 *
 * pi extension 通过 select 通道 + SESSION_MANAGER_MARKER 发送 session 管理请求，
 * runtime event-adapter 检测 marker 后路由到本 handler 的 handle() 方法。
 *
 * 11 个 action：create / send / history / status / list / abort / delete / archive /
 * watch（notify-once D2/D6；delete/archive 终局双 action 见 session-manager-archive-delete U3）/
 * manage（v13.1 E 档 message_manage 工具面转发，执行体 = MessageManageService）/
 * setModel（2026-12 set_session_model 工具面：switchModel + setThinkingLevel 串联）。
 * 响应通过 sendExtensionUiResponse 回写 pi（select value 通道）。
 *
 * notify-once 桥接（设计 U3）：本 handler 是债权传输映射（ClaimLedger）的受理侧——
 * send/create 受理点 arm、watch 单键寻址路由（fail-closed / wait / catch-up 三分支）、
 * handleAbort 入口同步抹除、respond 前二次存在性校验；state→协议 reason 的词形映射
 * （toWatchRespondPayload）、respond 回执循环（deliverRespondTargets）与终局死亡收尾序列
 * （settleClaimsOnDeath）以导出函数形态供组合根 index.ts 共用（settle/death 路径），
 * 保证映射与收尾序列各自单点。undelivered 计数不在映射上（投递日志派生，
 * readUndelivered 选项注入）。
 *
 * [架构备注，PR #189 review] 本 handler 承载业务编排（存在性门 / list 组装（合并/检索/
 * 分页/发起方维度计数）/ history tailTurns 截断；notify-once 导出助手 collectStderrTail /
 * toWatchRespondPayload /
 * deliverRespondTargets / settleClaimsOnDeath 供组合根 index.ts 反向 import 共用，及
 * node:crypto randomUUID 的 lifetimeNotifyId 生成），与 transport「纯路由」定义有偏差；
 * 迁移 services/session/（interface 经 ports 暴露）是既定方向、待后续 wave——助手与
 * node:crypto 依赖随迁，组合根消费方同步消失。当前留在 transport 与 Quota/Preset handler
 * 先例一致。
 */
import { randomUUID } from 'node:crypto'
import type { ISessionService } from '../interfaces.js'
import type { SessionSummary } from '@taiji/shared'
import type { SessionDeliveryRegistry } from '../services/session/session-delivery-registry.js'
// DR-1：变更中守卫只读查询（登记已上移到服务层挂点：SessionService 门面 delete /
// lifecycle.deleteByCwd 聚合逐项 / ArchiveService.archive——见守卫模块文件头）。
import { sessionMutationGuard } from '../services/session/session-mutation-guard.js'
// 通知债权状态机（u-claims）：本 handler 是其唯一受理侧消费方；组合根 index.ts 经
// 本模块 re-export 的映射/回执助手（toWatchRespondPayload 等）消费同一批素材。
import type { ClaimLedger } from '../services/session/notify-claims.js'
import type { ArchiveService } from '../services/archive/archive-service.js'
import { toErrorMessage } from '../utils/errors.js'
import { SESSION_MANAGER_ACTIONS, SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'
import {
  isSessionManagerCreateParams,
  isSessionManagerSendParams,
  isSessionManagerHistoryParams,
  isSessionManagerStatusParams,
  isSessionManagerListParams,
  isSessionManagerAbortParams,
  isSessionManagerDeleteParams,
  isSessionManagerArchiveParams,
  isSessionManagerWatchParams,
  isSessionManagerManageParams,
  isSessionManagerSetModelParams,
  isSessionManagerNotifyId,
} from '@zhushanwen/extension-protocol'
import type {
  SessionManagerAction,
  SessionManagerParams,
  SessionManagerCreateParams,
  SessionManagerSendParams,
  SessionManagerHistoryParams,
  SessionManagerStatusParams,
  SessionManagerListParams,
  SessionManagerAbortParams,
  SessionManagerDeleteParams,
  SessionManagerArchiveParams,
  SessionManagerCreateResult,
  SessionManagerSendResult,
  SessionManagerHistoryResult,
  SessionManagerStatusResult,
  SessionManagerListResult,
  SessionManagerSessionSummary,
  SessionManagerAbortResult,
  SessionManagerDeleteResult,
  SessionManagerArchiveResult,
  SessionManagerErrorResult,
  SessionManagerWatchParams,
  SessionManagerManageParams,
  SessionManagerSetModelParams,
  SessionManagerSetModelResult,
  SessionManagerWatchRespondPayload,
} from '@zhushanwen/extension-protocol'
import type { MessageManageReply, MessageManageService } from '../services/session/message-manage-service.js'
import {
  deliverRespondTargets,
  toWatchRespondPayload,
  type WatchRespondFn,
} from './session-manager-notify-bridge.js'
import {
  ARCHIVE_SERVICE_MISSING_ERROR,
  MESSAGE_MANAGE_MISSING_ERROR,
  TARGET_NOT_FOUND_ERROR,
  TARGET_NOT_FOUND_HINT,
  TARGET_NOT_RUNNING_ERROR,
  buildCrossSendDetails,
  crossSessionSourceLabel,
  formatHandlerCatchError,
  formatSendDispatchFailure,
  listAndPaginateSessions,
  sliceHistoryTailTurns,
} from './session-manager-query-helpers.js'

// notify-once 桥接与 settle 读链助手已拆出至 './session-manager-notify-bridge.ts'；
// 本文件 re-export 维持既有导入路径（组合根 index.ts 与测试零改动）。
export {
  collectStderrTail,
  deliverRespondTargets,
  extractSettleOutcomeFor,
  settleClaimsOnDeath,
  toWatchRespondPayload,
  type WatchRespondExtra,
  type WatchRespondFn,
} from './session-manager-notify-bridge.js'

/**
 * 「send/create 未带 notifyId → 不 arm」once 日志（D6 兼容矩阵象限2 / 附录 C-3）：
 * 每进程只记一条，作混装象限（旧 extension + 新 runtime，通知功能整体退化）的观测信号。
 * 档位 = console.info（logger tee）：warn/debug 两通道在 handler 测试中被既有断言 spy 占用，
 * 且此处非异常只是降级陈述。模块级布尔（handler 为组合根单例）。
 */
let notifyIdAbsenceLogged = false
function logNotifyIdAbsence(action: 'send' | 'create'): void {
  if (notifyIdAbsenceLogged) return
  notifyIdAbsenceLogged = true
  console.info(
    `[session-manager] ${action} arrived without a valid notifyId — notify-once claim not armed, no completion notification will be delivered (legacy extension quadrant, log once)`,
  )
}

/** dispatch 的统一返回形状：即时应答 action 的结果 + 错误闭环（send 同步失败 / create 后置失败）——watch 纯应答通道三分支（fail-closed / 挂等 / 晚 respond）均返回 null，不产生本形状 */
type SessionManagerDispatchResult =
  | SessionManagerCreateResult
  | SessionManagerSendResult
  | SessionManagerHistoryResult
  | SessionManagerStatusResult
  | SessionManagerListResult
  | SessionManagerAbortResult
  | SessionManagerDeleteResult
  | SessionManagerArchiveResult
  | SessionManagerSetModelResult
  | MessageManageReply
  | SessionManagerErrorResult

/**
 * 单个 action 的分发路由：params 类型检查与执行体成对登记。
 * 检查是类型谓词——通过后 params 在类型层即收窄为 P，免除旧 switch
 * 每分支一次的 as unknown as 断言（检查与执行体同表登记，天然不会漂移）。
 */
interface SessionManagerRoute<P> {
  isParams: (v: unknown) => v is P
  /** requestId 仅 watch 分支消费（deferred respond 的寻址键 = watchId）；其余分支忽略。 */
  run: (parentSessionId: string, params: P, requestId: string) => Promise<SessionManagerDispatchResult | null>
}

/** SessionManagerHandler 构造选项 */
export interface SessionManagerHandlerOptions {
  sessionService: ISessionService
  /**
   * sd-u5：delivery 装配（send 排队投递 + create 初始 prompt 直投）。
   * 组合根注入 sessionId 单例注册表（design.md §3.1 调用方 B / §3.4 单例约束）。
   */
  delivery: SessionDeliveryRegistry
  /**
   * 向 pi 发送 extension_ui_response（sessionId = 发起方 session，requestId 只在其 pending 表有效）。
   * 返回 boolean 作 watch respond 的 D7① 失败传导：true = 已写入发起方 pi 进程 stdin
   * （写入失败 false 传导），pi 侧无独立消费确认——rpc-mode 收行后按 id resolve 既有
   * pending 项（pi 实装 dist/modes/rpc/rpc-mode.js handleInputLine 的 extension_ui_response
   * 分支按 id resolve pendingExtensionRequests，1.0.0 实读；既有锚
   * rpc-client.ts:1129-1133）；
   * void/undefined（client 缺失、旧测试替身）一律按失败计（`=== true` 收敛）。
   */
  sendExtensionUiResponse: (sessionId: string, requestId: string, response: unknown, method?: string) => boolean | void
  /** 摘要增量 upsert（E 程序触发点 #9：agent-managed create 后单会话帧；publisher diff
   * 无变化零帧） */
  notifySessionChanged: (sessionId: string) => void
  /**
   * 通知债权传输映射（notify-once U2/U3，组合根 index.ts 构造后经 server 注入）。
   * **可选 = 停用语义**：缺席（存量测试 / 退化装配）时不 arm、willNotify 恒 false、
   * watch 走 fail-closed 'cancelled'（旧 runtime 兼容象限的静默降级形态）。
   */
  claims?: ClaimLedger
  /**
   * undelivered 计数读侧（message-domain L5：投递日志派生，读侧实装 = bridge
   * countUndeliveredFromDeliveryLog，server 装配端接线；缺席 = 恒 0）。
   * 参数 = (发起方 sessionId, 目标 sessionId?)：目标维度过滤 managed 通知。
   */
  readUndelivered?: (parentSessionId: string, targetSessionId?: string) => number
  /**
   * 归档服务（session-manager-archive-delete U3，组合根构造后经 server.setServices
   * optional.archive → assembleSessionManagerHandler 注入）：archive action 的执行体。
   * **可选 = 停用语义**：缺席时 archive action 报可操作错误（ARCHIVE_SERVICE_MISSING_ERROR），
   * 不静默；delete 不消费本依赖（执行体 = sessionService.delete，必在）。
   */
  archiveService?: ArchiveService
  /**
   * message_manage 能力层（unified-delivery-semantics v13.1 E 档，组合根
   * createMessageManageService 构造后经 server optional 注入）：manage action 的执行体。
   * **可选 = 停用语义**：缺席时 manage action 报可操作错误
   * （MESSAGE_MANAGE_MISSING_ERROR），不静默降级。
   */
  messageManage?: MessageManageService
}

/**
 * SessionManagerHandler — 处理 agent-managed session 的 11 个 action（含 notify-once watch 纯应答通道）。
 *
 * handle() 是唯一入口，由 EventInterpreter.onSessionManagerRequest 调用。
 * dispatch() 纯分发（各分支只 return 结果），回写统一由 respond() 收尾；
 * 错误走同一通道 respond({error})。
 */
export class SessionManagerHandler {
  constructor(private readonly opts: SessionManagerHandlerOptions) {}

  /**
   * 处理 session manager 请求。
   *
   * @param requestId       pi extension_ui_request id（回写 response 用；watch 分支 = watchId）
   * @param parentSessionId 发起方 session id（response 直发其 pi 进程；create 时注入为父 id）
   * @param action          11 个 action 之一，或 marker 解析失败哨兵 '__malformed__'
   * @param params          action 对应的参数（已由 event-adapter 解析）
   */
  async handle(
    requestId: string,
    parentSessionId: string,
    action: SessionManagerAction | '__malformed__',
    params: Record<string, unknown>,
  ): Promise<void> {
    // 无法识别的 action（'__malformed__' = marker 解析失败；集合外值 = 协议外 action）
    // 统一回 cancelled（select value null），不走正常分发。
    if (action === '__malformed__' || !(SESSION_MANAGER_ACTIONS as readonly string[]).includes(action)) {
      this.opts.sendExtensionUiResponse(parentSessionId, requestId, null, 'select')
      return
    }

    try {
      const result = await this.dispatch(action, parentSessionId, params, requestId)
      // null = watch 分支已自行收尾（fail-closed / 立即 respond / 挂等 deferred）——
      // watch 的应答键是 watchId 且多数路径晚于本次调用返回，不走常规 respond。
      if (result === null) return
      this.respond(parentSessionId, requestId, result)
    } catch (e) {
      this.respond(parentSessionId, requestId, formatHandlerCatchError(e))
    }
  }

  /** respond 通过 select value 通道回写 pi（发起方 session） */
  private respond(parentSessionId: string, requestId: string, data: unknown): void {
    this.opts.sendExtensionUiResponse(parentSessionId, requestId, JSON.stringify(data), 'select')
  }

  /**
   * watch 应答写回（boolean 传导，D7①）：true = 已写入发起方 pi 进程 stdin（写入失败
   * false 传导），pi 侧无独立消费确认（resolve 机制锚见上方 WatchRespondFn JSDoc）。
   * respond 失败（client 缺失 / 写入失败）→ false 交回执循环转 orphaned + 计数。
   */
  private respondWatch(parentSid: string, watchId: string, payload: SessionManagerWatchRespondPayload): boolean {
    return this.opts.sendExtensionUiResponse(parentSid, watchId, JSON.stringify(payload), 'select') === true
  }

  /** 组合根共用的 respond 适配（settle/death 路径把素材交给同一写回通道语义）。 */
  readonly watchRespond: WatchRespondFn = (parentSid, watchId, payload) =>
    this.respondWatch(parentSid, watchId, payload)

  /**
   * 从 session 服务读 session 文件路径（respond payload 的 optional sessionFilePath，D-transcript）：
   * 内存态优先（活跃 session），回退持久化摘要（扫描/删除前现场）；查不到不填（缺席整行省略）。
   */
  private resolveSessionFile(sessionId: string): string | undefined {
    return (
      this.opts.sessionService.getSummary(sessionId)?.sessionFile ??
      this.opts.sessionService.getSession(sessionId)?.sessionFilePath ??
      undefined
    )
  }

  /** undelivered 计数（message-domain L5：投递日志派生，读侧经 readUndelivered 选项注入；
   *  缺席 = 恒 0——停用象限与退化装配口径）。 */
  private undeliveredResults(parentSessionId: string, targetSessionId?: string): number {
    return this.opts.readUndelivered?.(parentSessionId, targetSessionId) ?? 0
  }

  /**
   * action 路由表（查表分发）：params 检查与 handler 成对登记，新增 action
   * 只加一行，不再以 6 路 &&/|| 检查链 + switch 推高 dispatch 圈复杂度
   * （metrics-gate maxCyclomatic=15 检查）。
   */
  private readonly routes: {
    readonly [K in SessionManagerAction]: SessionManagerRoute<SessionManagerParams[K]>
  } = {
      create: {
        isParams: isSessionManagerCreateParams,
        run: (parentSessionId, params) => this.handleCreate(parentSessionId, params),
      },
      send: {
        isParams: isSessionManagerSendParams,
        run: (parentSessionId, params) => this.handleSend(parentSessionId, params),
      },
      history: {
        isParams: isSessionManagerHistoryParams,
        run: (parentSessionId, params) => this.handleHistory(parentSessionId, params),
      },
      status: {
        isParams: isSessionManagerStatusParams,
        run: (parentSessionId, params) => this.handleStatus(parentSessionId, params),
      },
      list: {
        isParams: isSessionManagerListParams,
        run: (parentSessionId, params) => this.handleList(parentSessionId, params),
      },
      abort: {
        isParams: isSessionManagerAbortParams,
        run: (parentSessionId, params) => this.handleAbort(parentSessionId, params),
      },
      delete: {
        isParams: isSessionManagerDeleteParams,
        run: (parentSessionId, params) => this.handleDelete(parentSessionId, params),
      },
      archive: {
        isParams: isSessionManagerArchiveParams,
        run: (parentSessionId, params) => this.handleArchive(parentSessionId, params),
      },
      watch: {
        isParams: isSessionManagerWatchParams,
        run: (parentSessionId, params, requestId) => this.handleWatch(requestId, parentSessionId, params),
      },
      manage: {
        isParams: isSessionManagerManageParams,
        run: (parentSessionId, params) => this.handleManage(parentSessionId, params),
      },
      setModel: {
        isParams: isSessionManagerSetModelParams,
        run: (_parentSessionId, params) => this.handleSetModel(params),
      },
    }

  /**
   * action 分发：查表执行（检查 → handler），回写统一由 handle/respond 收尾。
   *
   * 信任边界检查（与 action 侧 '__malformed__' narrowing 同等防线）：params 来自
   * extension_ui_request（LLM 可控 JSON），逐 action 校验，非法即 throw 走 handle
   * 的 respond({error}) 错误闭环——禁止把畸形字段以 undefined 静默流入 sessionService。
   * 泛型 K 使映射表索引化简为 SessionManagerRoute<SessionManagerParams[K]>，
   * 检查通过后 params 类型自动收窄，无需断言（关联联合的标准写法）。
   */
  private async dispatch<K extends SessionManagerAction>(
    action: K,
    parentSessionId: string,
    params: Record<string, unknown>,
    requestId: string,
  ): Promise<SessionManagerDispatchResult | null> {
    const route: SessionManagerRoute<SessionManagerParams[K]> = this.routes[action]
    if (!route.isParams(params)) {
      throw new Error(`invalid params for session-manager action '${action}'`)
    }
    return route.run(parentSessionId, params, requestId)
  }

  /**
   * 目标存在性校验（session-free-interconnect：归属门改存在性门）：内存在册
   * （getSummary 命中，快路径）‖ 磁盘扫描在册（listPersistedSessions 扁平化按 id
   * 查找，回退腿——覆盖重启后仅落盘的冷会话）。send/history/abort/delete/archive
   * 五个按 id 寻址 action 与 watch 二次校验共用本谓词（card-07-1 措辞更正：status 需返回
   * summary 故自带 getSummary+findScanned 双源查找，不经本谓词）；已归档/已删除/从未存在
   * 目标两数据源均查无 → false（统一文案，涵盖三类不可达）。发起方身份只读路由上下文，
   * params 不参与判定。
   *
   * 另两道否决腿（均在内存腿判定处）：
   * - card-03-2 变更中目标（delete/archive await 窗口；DR-1 起守卫登记在服务层挂点：
   *   SessionService 门面 delete / lifecycle.deleteByCwd 聚合逐项 / ArchiveService.archive，
   *   GUI 与 agent 两类入口同源）→ false：新 claim 无法写入记录、并发变更型 action 第二者
   *   在门口被拒；handler 只读查询守卫单例，不再自维护登记集合；
   * - card-06-1（R5 裁决）btw 旁路线：活跃线 surface==='btw' 一律判不存在——旁路线只能
   *   操作别的 session、不能被操作。磁盘扫描面已由 scanner 只列 sidebar 过滤，此处只挡内存腿。
   */
  private sessionExists(sessionId: string): boolean {
    if (sessionMutationGuard.isMutating(sessionId)) return false
    const summary = this.opts.sessionService.getSummary(sessionId)
    if (summary !== undefined) return summary.surface !== 'btw'
    return this.opts.sessionService
      .listPersistedSessions()
      .some((g) => g.sessions.some((s) => s.id === sessionId))
  }

  /**
   * 磁盘扫描面按 id 查找（list 数据源与冷会话 status 读点共用）：listPersistedSessions
   * 返回按 cwd 分组的侧栏面，扁平化后线性查找。仅磁盘在册的目标（冷会话）经此取得
   * 扫描态 summary。
   */
  private findScanned(sessionId: string): SessionSummary | undefined {
    return this.opts.sessionService
      .listPersistedSessions()
      .flatMap((g) => g.sessions)
      .find((s) => s.id === sessionId)
  }

  /**
   * create 分支：四步串行时序 + notify-once 受理点 arm（设计 D2/D5）。
   *
   * 债权面（U3 接线）：
   * - claim：仅 create 携 prompt 时可能产生——notifyId 缺省/畸形 → 不 arm + willNotify:false
   *   + once 日志（象限2 观测信号）；形态合法但同键重复 → throw（幂等不变量执行点，
   *   错误对象携 sessionId 走恢复路径）。
   * - lifetime：claims 在册时无条件 arm（与 claim 双键独立，杜绝撞幂等键），
   *   `lifetimeNotifyId` 恒随结果返回（claims 缺席 = 停用象限：仍返键但未入册，
   *   extension 开表将 fail-closed 静默收尾）。
   * - 原子回滚（D2）：sendDirect throw → claim 与 lifetime 一并静默 disarm（会话存但
   *   extension 收到 error 不会开表，留记录必悬挂）。
   */
  private async handleCreate(parentSessionId: string, params: SessionManagerCreateParams): Promise<SessionManagerCreateResult> {
    const { cwd, label, prompt, model, thinkingLevel } = params

    // 0. project 归属继承（u8，设计文档 D8）：子会话随父会话归入同一 project。
    // 侧栏命名 project 视图按 projectId 过滤，不继承会让派发出的子会话在用户当前
    // 视图里直接消失。父会话此刻必然活跃（发起方 = 路由上下文，内存态可得；
    // getSummary 已透传 projectId）。归属决策不交给 LLM：不新增工具参数，
    // 服务端单侧推导（params.projectId 即使被携带也不读取）。
    //
    // E6（设计文档 §7.5）日志分级（dev→fix r1）：两种「projectId 不可得」成因不同，
    // 噪声级别也不同——父 summary 真读不到才是异常（warn，含问题语气）；
    // summary 在但 projectId 为空 = 「父项目本就是默认项目」的正常降级（debug，
    // 仅陈述 fallback 事实）。两者都属正常降级路径：不 throw、不阻断创建
    //（恢复路径：侧栏右键「归入项目」）。
    const parentSummary = this.opts.sessionService.getSummary(parentSessionId)
    const parentProjectId = parentSummary?.projectId
    if (!parentSummary) {
      console.warn(
        `[session-manager] parent session ${parentSessionId} summary unavailable; child session falls back to default project`,
      )
    } else if (!parentProjectId) {
      console.debug(
        `[session-manager] parent session ${parentSessionId} has no projectId; child session falls back to default project`,
      )
    }

    // 1. SessionService.create —— spawnSource/parentAgentSessionId 服务端注入：
    // 父 session 由路由上下文（interpreter sessionId）决定，不信任 extension 请求参数（防伪造父 id）
    // A'（2026-08-24）：persistLabel=true —— agent 传 label 时是显式命名（语义性），
    // 持久化且防 auto-rename 覆盖；未传 label 则 no-op（见 session-lifecycle persistExplicitLabel）
    // projectId：undefined 时空值检查（persistCreateSidecars）跳过 sidecar 落盘 = 落默认项目。
    // modelOverride：extension 侧已对 ctx.modelRegistry 全等校验（同 agentDir 派生，与子进程
    // 同目录——见 pi-session-manager src/model-param.ts）；此处只透传，语义 = C-RL-6 最高优先
    // （agent-managed create 不携 presetId，preset 档不可达），经 buildPresetClientOptions
    // 落 pi spawn --model + readBackCreateState 的生效值播种与 L2 对账探针。
    // 缺省（undefined）= 全局默认模型档，与既有行为逐字节一致。
    // thinkingLevel：extension 侧已按四象限解析成终值（缺省继承 / 显式钳制），本层只透传——
    // buildPresetClientOptions → spawn `--thinking`。
    const session = await this.opts.sessionService.create(cwd, label, {
      spawnSource: 'agent',
      parentAgentSessionId: parentSessionId,
      persistLabel: true,
      projectId: parentProjectId,
      modelOverride: model,
      thinkingOverride: thinkingLevel,
    })

    // 2. notifySessionChanged（先于 sendMessage，opts 注入回调）
    // 失败不阻断 create 结果（解耦：侧栏可见性不受 sendMessage 影响）
    try {
      this.opts.notifySessionChanged(session.id)
    } catch (e) {
      // 失败只 warn，不阻断 create 的 respond
      console.warn('[session-manager] notifySessionChanged failed:', toErrorMessage(e))
    }

    // 3. sendMessage：初始 prompt 同一 handler 调用内注入（设计文档 §5.2——
    // create+send 原子完成，避免"已创建无内容"中间态；broadcast 先于此步，
    // prompt 注入失败时错误对象携带 sessionId，走外层 catch 的恢复路径）
    // sd-u5：直投不走内核队列（D7 末行——新 session 必 idle 无竞态，port 层同款
    // ensureActive+prompt 直发），失败照旧 throw 维持 create+send 原子性契约。
    const wantsClaim = prompt !== undefined && prompt !== ''
    const { claimArmed, lifetimeNotifyId } = this.armCreateClaims(parentSessionId, session.id, wantsClaim, params.notifyId)

    if (wantsClaim && typeof prompt === 'string') {
      await this.injectInitialPrompt(parentSessionId, session.id, prompt, claimArmed, params.notifyId, lifetimeNotifyId)
    }

    return {
      sessionId: session.id,
      status: 'created',
      // W3：SessionSummary.modelId 已删（三状态字段退役，状态归状态层），创建时生效
      // 模型改读 lifecycle 注册表记录的同名双写缓存字段（IManagedSessionView.modelId，
      // 值与原 summary 派生逐字一致）。
      modelId: this.opts.sessionService.getSession(session.id)?.modelId || undefined,
      // 生效档位同为读回播种值（get_state → metaOverride），非请求值
      thinkingLevel: this.opts.sessionService.getSession(session.id)?.thinkingLevel || undefined,
      willNotify: claimArmed,
      lifetimeNotifyId,
    }
  }

  /**
   * notify-once 受理点 arm（create 路径 D2/D5 拆分自 handleCreate 步骤 3 前半）：
   * - claim：仅 create 携 prompt 时可能产生——notifyId 缺省/畸形 → 不 arm + willNotify:false
   *   + once 日志（象限2 观测信号）；形态合法但同键重复 → throw（幂等不变量执行点，
   *   错误对象携 sessionId 走恢复路径）。
   * - lifetime：claims 在册时无条件 arm（与 claim 双键独立，杜绝撞幂等键），
   *   `lifetimeNotifyId` 恒随结果返回（claims 缺席 = 停用象限：仍返键但未入册，
   *   extension 开表将 fail-closed 静默收尾）。
   * - claim arm 先于 lifetime arm（claim 重复时早抛，不留未开表的 lifetime 悬挂）。
   */
  private armCreateClaims(
    parentSessionId: string,
    sessionId: string,
    wantsClaim: boolean,
    notifyId: string | undefined,
  ): { claimArmed: boolean; lifetimeNotifyId: string } {
    const claims = this.opts.claims
    let claimArmed = false
    if (wantsClaim) {
      if (!isSessionManagerNotifyId(notifyId)) {
        logNotifyIdAbsence('create')
      } else if (claims) {
        const armResult = claims.arm({ parentSid: parentSessionId, notifyId, kind: 'claim', sessionId })
        if (!armResult.ok) {
          throw Object.assign(new Error('duplicate notifyId — claim already armed for this agent session'), {
            sessionId,
          })
        }
        claimArmed = true
      }
    }
    const lifetimeNotifyId = `sm-${randomUUID()}`
    if (claims) {
      const lt = claims.arm({ parentSid: parentSessionId, notifyId: lifetimeNotifyId, kind: 'lifetime', sessionId })
      if (!lt.ok) {
        // uuid 碰撞理论不可达；防御性回滚已 arm 的 claim，不留下无主记录
        if (claimArmed && notifyId !== undefined) claims.disarmDeliveryFailed(parentSessionId, notifyId)
        throw Object.assign(new Error('duplicate lifetime notifyId'), { sessionId })
      }
    }
    return { claimArmed, lifetimeNotifyId }
  }

  /**
   * 初始 prompt 直投（拆分自 handleCreate 步骤 3 后半）。
   * v13.1 D3 注入锚：sendDirect 携带债权 meta（notifyId/parentSid）——prompt 被 pi
   * 受理（执行派发事实，registry deliverOne 统一驱动）经 onDispatchAccepted 锚定
   * injected；本方法不再直调 markInjected（受理/直投 await ≠ 注入）。create/send
   * 两路径锚合一（send 路径 = deliverCustomOne 同锚）。
   * 原子回滚（D8）：sendDirect throw = 直投未受理、**无投递承诺产生**（不走内核
   * persist）→ claim 与 lifetime 一并静默 disarm（E7 同族：无 respond、无 undelivered
   * 计数），错误对象携 sessionId 走外层 catch 的恢复路径。
   */
  private async injectInitialPrompt(
    parentSessionId: string,
    sessionId: string,
    prompt: string,
    claimArmed: boolean,
    notifyId: string | undefined,
    lifetimeNotifyId: string,
  ): Promise<void> {
    const claims = this.opts.claims
    try {
      await this.opts.delivery.sendDirect(
        sessionId,
        prompt,
        claimArmed && notifyId !== undefined ? { notifyId, parentSid: parentSessionId } : undefined,
      )
    } catch (e) {
      if (claims) {
        if (claimArmed && notifyId !== undefined) claims.disarmDeliveryFailed(parentSessionId, notifyId)
        claims.disarmDeliveryFailed(parentSessionId, lifetimeNotifyId)
      }
      throw Object.assign(new Error(toErrorMessage(e)), { sessionId })
    }
  }

  /** card-09-2 §3.2：来源只取路由上下文（parentSessionId），不信 params；label 从父会话
   * summary 读（不可得即省略，UI 回退短 id），换行压平并截 200 字。 */
  private resolveSourceLabel(parentSessionId: string): string | undefined {
    try {
      return crossSessionSourceLabel(this.opts.sessionService.getSummary(parentSessionId)?.label)
    } catch {
      return undefined
    }
  }

  /** notify-once D2 受理点 arm：notifyId 缺省/畸形 → 不 arm + once 日志；形态合法但同键
   * 重复 → isError 回包（幂等不变量的执行点）。arm 在投递前——投递失败路径（catch 同步
   * disarm）保证失败不留幽灵记录（E7：零通知零 undelivered 计数）。 */
  private armNotifyClaim(
    parentSessionId: string,
    sessionId: string,
    notifyId: string | undefined,
  ): { armedNotifyId: string | undefined } | SessionManagerErrorResult {
    const claims = this.opts.claims
    if (!isSessionManagerNotifyId(notifyId)) {
      logNotifyIdAbsence('send')
    }
    let armedNotifyId: string | undefined
    if (isSessionManagerNotifyId(notifyId) && claims) {
      const armResult = claims.arm({ parentSid: parentSessionId, notifyId, kind: 'claim', sessionId })
      if (!armResult.ok) {
        return { error: 'duplicate notifyId — claim already armed for this agent session' }
      }
      armedNotifyId = notifyId
    }
    return { armedNotifyId }
  }

  /**
   * send 分支（sd-u5：busy 直接拒绝 → 排队投递）。
   *
   * 走 delivery 内核的 sendChecked：目标 idle 立即投递、busy 入队在下一 turn
   * 边界注入（agent 立即收到 {queued: true}，不再出现 {blocked, rejected}）。
   * 失败（目标 pi 进程不可达等同步失败）不 throw、不走前端 banner（D7 错误广播
   * 替换项）——同步返回 error + hint 给 select 通道，agent 立即可见。
   */
  private async handleSend(
    parentSessionId: string,
    params: SessionManagerSendParams,
  ): Promise<SessionManagerSendResult | SessionManagerErrorResult> {
    const { sessionId, prompt, notifyId } = params
    const sourceLabel = this.resolveSourceLabel(parentSessionId)
    const deliveryId = randomUUID()
    const details = buildCrossSendDetails(parentSessionId, sessionId, deliveryId, sourceLabel)
    // 存在性门（session-free-interconnect）：内存在册 ‖ 磁盘在册即放行（冷会话经 delivery
    // 的 ensureActive 惰性拉起）；不在册（未知/已删/已归档）统一文案 + re-list hint。
    if (!this.sessionExists(sessionId)) {
      return { error: TARGET_NOT_FOUND_ERROR, hint: TARGET_NOT_FOUND_HINT }
    }
    const armOutcome = this.armNotifyClaim(parentSessionId, sessionId, notifyId)
    if ('error' in armOutcome) return armOutcome
    const armedNotifyId = armOutcome.armedNotifyId
    const armed = armedNotifyId !== undefined
    try {
      // D1 申报制：agent 通路出站文本不附裸标记（无回执锚点），申报 'acceptance' = 受理
      // 即落地（缺省 'marker' 会让该条目永挂 in-flight，死锁形态复发——接入义务见 ADR-0074）
      await this.opts.delivery
        .getOrCreateDelivery(sessionId)
        .sendChecked(
          {
            // card-09-2：agent 通路改走 custom_message——content 原样进模型，来源/回执
            // 凭据只在 details（不进 content/LLM）；不经 splitComposed / skill 注入 / 裸标记。
            payload: {
              kind: 'custom',
              customType: SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE,
              content: prompt,
              display: true,
              details,
            },
            // notifyId 穿 envelope additive meta（D2）：delivery 内核 onSettled 回执读 meta
            // 完成 armed→injected 受理锚定；parentSid 同携（回执侧无须反查归属）。
            // rejected 回执 → 投递失败路径 disarm。
            ...(armed ? { meta: { notifyId: armedNotifyId, parentSid: parentSessionId } } : {}),
          },
          // 显式条目 id = details.deliveryId（回执/重放判重同源）。receiptAnchor 保持
          // 'acceptance'（受理即送达的口径例外锁定）。onFailure 申报已随 v13.1 D9 失败
          // 政策统一移除：首败承诺留队（custom 缺省 retain → queued 边沿重投）+ 显式
          // 上报，重放以会话记录对账接管——不再「失败即出队」无痕消失。
          { id: deliveryId, receiptAnchor: 'acceptance' },
        )
      // [session-manager-send-sidecar-stale] 受理成功（含排队：queued 同样是新周期受理）
      // → 清上一回合终态 sidecar，对齐 GUI 通路 message-dispatcher.runAcceptance 受理成功
      // 后 clearSessionOutcome 的 dmg-r1-1 口径（同一写入口，双受理通路不双实现）。不清则
      // agent 在子会话 abort/error 终态后继续 send，新回合终态被旧终态的第一终态优先检查
      // 吞掉，重启后侧栏滞留旧终态。失败路径（catch 分支）不清：被拒的提交不开启新周期。
      this.opts.sessionService.clearSessionOutcome(sessionId)
      return { queued: true, willNotify: armed }
    } catch (e) {
      return formatSendDispatchFailure({
        claims: this.opts.claims,
        parentSessionId,
        sessionId,
        armedNotifyId,
        error: e,
      })
    }
  }

  /** history 分支：含 tailTurns 截断 */
  private async handleHistory(parentSessionId: string, params: SessionManagerHistoryParams): Promise<SessionManagerHistoryResult> {
    const { sessionId, tailTurns } = params
    // 存在性门：不在册拒绝；在册冷会话走离线读（getHistory 活跃/离线两路径共用语义）
    if (!this.sessionExists(sessionId)) {
      throw new Error(TARGET_NOT_FOUND_ERROR)
    }
    const { messages, truncated } = await this.opts.sessionService.getHistory(sessionId)
    return sliceHistoryTailTurns(messages, truncated, tailTurns)
  }

  /**
   * status 分支：从 getSummary 组装（存在性门语义，session-free-interconnect）。目标
   * 不在册（内存与磁盘皆无：未知/已删/已归档）→ 成功态 `{status:'not_found', undeliveredResults:0}`
   * （不抛错——not_found 是查询结果不是错误）；仅磁盘在册（冷会话）→ 扫描态 status、
   * modelId 缺省；活跃 → 内存 status + modelId。undeliveredResults = 该目标名下、
   * 发起方自己的未送达数（父级维度计数，claims 停用象限恒 0）。
   */
  private async handleStatus(parentSessionId: string, params: SessionManagerStatusParams): Promise<SessionManagerStatusResult> {
    const { sessionId } = params
    // card-03-2/card-06-1：变更中目标（delete/archive await 窗口，DR-1 起查询服务层守卫
    // 单例）与 btw 旁路线 → 与不在册同形（not_found），不给窗口内新查询/写入记录任何存在性表象。
    if (sessionMutationGuard.isMutating(sessionId)) {
      return { status: 'not_found', undeliveredResults: 0 }
    }
    const summary = this.opts.sessionService.getSummary(sessionId)

    if (summary) {
      if (summary.surface === 'btw') {
        return { status: 'not_found', undeliveredResults: 0 }
      }
      return {
        status: summary.status,
        // W3：SessionSummary.modelId 已删（三状态字段退役），改读 lifecycle 注册表记录的
        // 同名双写缓存字段（IManagedSessionView.modelId；summary 本就只覆盖活跃会话，
        // getSession 同范围，值与原派生逐字一致）。
        modelId: this.opts.sessionService.getSession(sessionId)?.modelId || undefined,
        undeliveredResults: this.undeliveredResults(parentSessionId, sessionId),
      }
    }
    // 内存查无 → 磁盘扫描回退（冷会话：扫描态 status，modelId 缺省）
    const scanned = this.findScanned(sessionId)
    if (scanned) {
      return {
        status: scanned.status,
        undeliveredResults: this.undeliveredResults(parentSessionId, sessionId),
      }
    }
    return { status: 'not_found', undeliveredResults: 0 }
  }

  /**
   * list 分支：全量列会话（session-free-interconnect，G6-G9）——组装顺序：
   *   扁平化 → includeArchived 并入归档簿记（同 id 让位扫描面）→ 全局按 lastActiveAt
   *   倒序重排（扫描面按 cwd 分组丢失全局序，须重排；并列按 id 码元序升序保证分页确定）
   *   → search 过滤（trim 空不过滤；大小写不敏感子串命中 label/sessionId/cwd 任一）
   *   → total / 切片（limit 缺省 20、向下取整夹 [1,100]；offset 向下取整、负数按 0）。
   * params 夹带额外字段不拒绝也不读取（guard 非封闭键集）——发起方身份恒取路由上下文，
   * 身份判定不可被 params 伪造。undeliveredResults = 发起方名下全量未送达数
   * （undeliveredCountForParent，与分页/检索无关）。
   */
  /** 数据源 1：侧栏扫描面（活跃 + 磁盘扫描合并；不分归属/来源——R1「全部会话」口径）。 */
  private listScanEntries(): SessionManagerSessionSummary[] {
    return this.opts.sessionService
      .listPersistedSessions()
      .flatMap((g) => g.sessions)
      .map((s) => ({
        id: s.id,
        label: s.label,
        cwd: s.cwd,
        status: s.status,
        lastActiveAt: s.lastActiveAt,
        spawnSource: s.spawnSource,
        parentAgentSessionId: s.parentAgentSessionId,
      }))
  }

  private async handleList(parentSessionId: string, params: SessionManagerListParams): Promise<SessionManagerListResult> {
    return listAndPaginateSessions({
      scanEntries: this.listScanEntries(),
      archiveService: this.opts.archiveService,
      listParams: params,
      undeliveredResults: this.undeliveredResults(parentSessionId),
    })
  }

  /**
   * abort 分支（card-01-2 副作用后置 + notify-once D4）：先 await sessionService.abort——
   * 成功后才做 claim 侧副作用（abortClaims + respond cancelled）；失败则调用方收错误
   * （handle catch 统一映射 card-07-2 内核文案）、债权零损伤。旧序（入口同步 abortClaims
   * 先于 await）为防 abort 诱发的 settled('stopped') 在 await 间隙抢先兑现——新序下该竞态
   * 的表现：settled('stopped') 可能先兑现响应（词形真实：turn 确实停止），后到的
   * abortClaims cancelled 响应为同 watch 重复应答（pi 侧无 pending 即静默丢弃），无静默丢失。
   */
  private async handleAbort(parentSessionId: string, params: SessionManagerAbortParams): Promise<SessionManagerAbortResult> {
    const { sessionId } = params
    // 存在性门：不在册（未知/已删/已归档）统一文案；仅磁盘在册（冷会话，无活进程）→
    // 显式 not running（不往下走——dispatcher 内部「Session <id> not found」文案不外泄，A5）
    if (!this.sessionExists(sessionId)) {
      throw new Error(TARGET_NOT_FOUND_ERROR)
    }
    if (this.opts.sessionService.getSummary(sessionId) === undefined) {
      throw new Error(TARGET_NOT_RUNNING_ERROR)
    }
    // card-01-2：动作先落地，成功后才做 claim 侧副作用——失败路径债权零损伤（不回滚问题消失）。
    // source='agent'：agent 经 session_manager 工具发起的 abort 是协作式收尾（无升级窗），
    // 成功路径终态 reason 写 'Agent aborted (session_manager)'——agent 发起的显式停止
    // 不是用户操作，写用户停止文案 = 终态谎报。
    await this.opts.sessionService.abort(sessionId, 'agent')
    const claims = this.opts.claims
    if (claims) {
      // card-08-1：只清发起方自己的 claim（parent 维度过滤）——他父在册债权留给真实收尾链
      // 结算（DR-11 以代码真实行为为准：abort 只中止目标当前回合、进程保留，他父债权经
      // agent_settled → settle(X,'stopped') 兑现，不经死亡处置），第三方 abort 不再静默
      // 作废他人 willNotify 承诺。
      const batch = claims.abortClaims(sessionId, parentSessionId)
      deliverRespondTargets(claims, batch.targets, this.watchRespond)
    }
    return { success: true }
  }

  /**
   * delete 分支（session-manager-archive-delete 决策 5）：真删除权威 = sessionService.delete
   * （death latch 'delete' → 组合根 speakSessionDeath 发声 → 挂起 watch 自动收 'deleted'；
   * 整树废纸篓 + 侧栏消失均服务内建）——handler 不手动收尾债权（与 handleArchive 的差异：
   * delete 的收尾由删除链内建的死亡处置汇聚点完成，重复收尾会与 'deleted' 词形冲突）。
   * 存在性门（含磁盘回退）：父会话重启后子会话呈扫描态仍可被寻址；已归档目标不可被
   * agent 删除（不在扫描面，恢复归用户）——与未知/已删同统一文案。
   */
  private async handleDelete(parentSessionId: string, params: SessionManagerDeleteParams): Promise<SessionManagerDeleteResult> {
    const { sessionId } = params
    if (!this.sessionExists(sessionId)) {
      throw new Error(TARGET_NOT_FOUND_ERROR)
    }
    // DR-1：变更中登记在服务层门面（sessionService.delete 内 acquire/finally release）——
    // handler 不再自维护登记（GUI session.delete 同一窗口同一事实源），本处只保留存在性门。
    await this.opts.sessionService.delete(sessionId)
    return { sessionId, deleted: true }
  }

  /**
   * archive 分支（session-manager-archive-delete 决策 2/5）：扩展归属校验 → 归档服务执行 →
   * 回包。债权收尾不经本 handler——归档 teardown（archive-service.ts teardownForArchive）
   * 向死亡处置汇聚点发 'archive' 处置登记，组合根 subscribeSessionDeathDisposition 对该值
   * 统一 speakSessionDeath(sid, 'exit')：一次终结全部种类债权（含 abortClaims 覆盖不到的
   * lifetime），挂起 watch 统一收 'exited'，清残留记录与 undelivered 计数器。GUI 侧栏归档
   * （session-message-handler.ts handleSessionArchive）与本 agent 工具入口同经该登记到达
   * 单一汇聚点，两入口同判、不再依赖各入口自觉调用。
   *
   * 时序不变量：处置登记在归档前置三门之后（archive-service 内部序）——三门任一拒绝
   * （archive_generating 等）时不发登记，债权零损伤（先收尾会把「等完成通知再重试」的
   * 在途债权不可逆抹除）。claims 缺席 = 停用象限：无债权可收，登记空转无害。
   * pendingExitDeaths latch 属组合根私有，handler 侧不涉及。
   */
  private async handleArchive(parentSessionId: string, params: SessionManagerArchiveParams): Promise<SessionManagerArchiveResult> {
    const { sessionId } = params
    // 存在性门：不在册（未知/已删/已归档——归档态不可再归档，恢复归用户）统一文案；
    // card-03-2/card-03-3：变更中目标（另一 delete/archive 在途）同判不存在（门口互斥）。
    if (!this.sessionExists(sessionId)) {
      throw new Error(TARGET_NOT_FOUND_ERROR)
    }
    const archiveService = this.opts.archiveService
    if (!archiveService) {
      throw new Error(ARCHIVE_SERVICE_MISSING_ERROR)
    }
    // DR-1：变更中登记在归档执行体（archiveService.archive 内 acquire/finally release）——
    // handler 不再自维护登记（GUI session.archive 同一窗口同一事实源）。
    await archiveService.archive(sessionId)
    return { sessionId, archived: true }
  }

  /**
   * watch 分支（notify-once D2 纯应答通道）：单键寻址 (调用方 parentSid, notifyId)，
   * parentSid 取自路由上下文（连接身份）不由 params 传入。三分支：
   * - fail-closed：查无 claim（含 claims 停用象限）→ 立即 respond cancelled（无 claim 可回带，
   *   不携 sessionId——D-4），防长挂 select 泄漏；
   * - wait：未兑现 → 挂等（单 watch 槽新覆盖旧，被覆盖的旧 watch 永不 respond，
   *   悬 promise 已知无害 P1）——本次调用零 respond，应答由 settle/death/abort 路径晚达；
   * - respond：已兑现/已终结 → 立即应答，**respond 前二次存在性校验**（session-free-interconnect：
   *   归属失效→cancelled 分支已删除——存在性门下无归属概念）：目标不在册（内存与磁盘皆无）
   *   → 'exited'（死亡通知不凭空消失，'deleted' 仅由删除编排点登记）；目标在册（活跃或仅
   *   磁盘在册）→ 快照应答。
   * 应答后一律 onRespond 回执（D7①：true 删记录 / false 转 orphaned）。
   */
  private async handleWatch(
    watchId: string,
    parentSessionId: string,
    params: SessionManagerWatchParams,
  ): Promise<null> {
    const claims = this.opts.claims
    if (!claims) {
      // 停用象限：无 claim 可寻址 → 与 fail-closed 同形（extension 静默 unregister 收尾）
      this.respondWatch(parentSessionId, watchId, { reason: 'cancelled' })
      return null
    }
    const routing = claims.openWatch(parentSessionId, params.notifyId, watchId)
    switch (routing.action) {
      case 'fail-closed':
        this.respondWatch(parentSessionId, watchId, { reason: 'cancelled' })
        return null
      case 'wait':
        // deferred：无应答对象变更，promise 挂起至 settle/death/abort 路径晚达
        return null
      case 'respond': {
        const t = routing.target
        let payload: SessionManagerWatchRespondPayload
        if (t.payload.type === 'death') {
          // card-03-1：死亡 catch-up——payload 是死亡结算点登记的真实终态（cause/deathSeq/
          // fulfills），权威于存在性推断：直接映射。删除后的目标必不在册，走「不在册→exited」
          // 推断会把真实 'deleted' 误报成 'exited'。
          payload = toWatchRespondPayload(t.payload, t.sessionId, {
            sessionFilePath: this.resolveSessionFile(t.sessionId),
          })
        } else if (!this.sessionExists(t.sessionId)) {
          // 二次校验：目标已不在（内存与磁盘皆无）→ 按 'exited' 应答
          //（运行时无法区分 delete/exit，统一归 'deleted' 之外的 'exited'；'deleted' 仅由删除编排点显式登记）
          payload = { reason: 'exited', sessionId: t.sessionId }
        } else {
          // 目标在册（活跃或仅磁盘在册）→ 快照应答（归属维度已退役，无 cancelled 分支）
          payload = toWatchRespondPayload(t.payload, t.sessionId, {
            sessionFilePath: this.resolveSessionFile(t.sessionId),
          })
        }
        const ok = this.respondWatch(parentSessionId, watchId, payload)
        claims.onRespond(t.parentSid, t.notifyId, ok)
        return null
      }
    }
  }

  /**
   * manage 分支（v13.1 E 档）：message_manage 工具面的转发执行体——嵌套
   * {action:'manage', params} 载荷路由到 MessageManageService.manageMessage（定位
   * entryId → deliveryId → content + pending/landed 两层语义 + 回执表见 api §2）。
   * 回执 = MessageManageReply 联合（JSON-serializable），respond 通道原样回写；
   * 服务抛错（registry 未装配等）由 handle 的 catch 折叠 error envelope。
   * 停用象限：组合根漏装配 → 可操作错误（不静默降级，archiveService 同式）。
   */
  private async handleManage(
    _parentSessionId: string,
    params: SessionManagerManageParams,
  ): Promise<MessageManageReply | SessionManagerErrorResult> {
    if (!this.opts.messageManage) {
      return { error: MESSAGE_MANAGE_MISSING_ERROR }
    }
    return this.opts.messageManage.manageMessage(params.target, {
      action: params.action,
      ...(params.entryId !== undefined ? { entryId: params.entryId } : {}),
      ...(params.deliveryId !== undefined ? { deliveryId: params.deliveryId } : {}),
      ...(params.content !== undefined ? { content: params.content } : {}),
    })
  }

  /**
   * setModel 分支（2026-12 set_session_model 工具面）：模型切换 + 档位落地。
   *
   * 为什么不新写编排：switchModel 已含激活前置（冷会话 restore 拉活）、模型快照
   * 自愈（一次刷新重试）、get_state 读回、三个 replicated state 失效、session.modelId
   * 直写与错误三型归因。本方法只做两步串联与回包。
   *
   * 为什么 switchModel 后必须显式 setThinkingLevel：pi 的 set_model 会把档位重置为
   * 「该模型 per-model 默认 / 全局默认」（agent-session.js _getThinkingLevelForModelSwitch），
   * 不是四象限解析出的值——「只给 model → 该模型最高档」不显式落就不成立。
   *
   * 部分成功如实报：模型已切、档位失败 → 报错并点明当前模型已生效（不回滚——回滚是
   * 第二次写，会把状态带到更坏的位置）。
   */
  private async handleSetModel(params: SessionManagerSetModelParams): Promise<SessionManagerSetModelResult> {
    const { sessionId, provider, modelId, thinkingLevel } = params
    const effectiveModel = await this.opts.sessionService.switchModel(sessionId, provider, modelId)
    let effectiveThinking: string
    try {
      effectiveThinking = await this.opts.sessionService.setThinkingLevel(sessionId, thinkingLevel)
    } catch (e) {
      throw Object.assign(
        new Error(
          `model switched to "${effectiveModel}" but setting thinkingLevel `
          + `"${thinkingLevel}" failed: ${toErrorMessage(e)}`,
        ),
        { sessionId, model: effectiveModel },
      )
    }
    return { sessionId, model: effectiveModel, thinkingLevel: effectiveThinking }
  }
}
