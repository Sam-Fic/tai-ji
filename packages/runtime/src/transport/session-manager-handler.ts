/**
 * SessionManagerHandler — 处理 agent-managed session 请求。
 *
 * pi extension 通过 select 通道 + SESSION_MANAGER_MARKER 发送 session 管理请求，
 * runtime event-adapter 检测 marker 后路由到本 handler 的 handle() 方法。
 *
 * 9 个 action：create / send / history / status / list / abort / delete / archive /
 * watch（notify-once D2/D6；delete/archive 终局双 action 见 session-manager-archive-delete U3）。
 * 响应通过 sendExtensionUiResponse 回写 pi（select value 通道）。
 *
 * notify-once 桥接（设计 U3）：本 handler 是债权状态机（ClaimLedger）的受理侧——
 * send/create 受理点 arm、watch 单键寻址路由（fail-closed / wait / catch-up 三分支）、
 * handleAbort 入口同步抹除、respond 前二次存在性校验；state→协议 reason 的词形映射
 * （toWatchRespondPayload）、respond 回执循环（deliverRespondTargets）与终局死亡收尾序列
 * （settleClaimsOnDeath）以导出函数形态供组合根 index.ts 共用（settle/death 路径），
 * 保证映射与收尾序列各自单点。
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
// 通知债权状态机（u-claims）：本 handler 是其唯一受理侧消费方；组合根 index.ts 经
// 本模块导出的映射/回执助手（toWatchRespondPayload 等）消费同一批素材。
import type { ClaimLedger, DeathCause, RespondPayload, RespondTarget, SettleOutcome } from '../services/session/notify-claims.js'
// ArchiveError 值导入（handle() catch 对归档域错误的 instanceof 特判，code 透传）；
// ArchiveService 仅类型导入（可选注入，缺省 = 停用象限报可操作错误）。
import { ArchiveError } from '../services/archive/archive-service.js'
import type { ArchiveService } from '../services/archive/archive-service.js'
import { toErrorMessage } from '../utils/errors.js'
import { SESSION_MANAGER_ACTIONS } from '@zhushanwen/extension-protocol'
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
  SessionManagerWatchRespondPayload,
} from '@zhushanwen/extension-protocol'

/** send 失败时附带的恢复指引（target 不可达：先查状态再重试投递） */
const SEND_UNREACHABLE_HINT =
  'target session unreachable; retry send_to_session after checking get_session_status'

/**
 * 按 sessionId 寻址的 action 在目标不在册时的统一文案（session-free-interconnect）：
 * 「不在册」一句话涵盖未知 / 已删除 / 已归档三类不可达（归档态不可被 agent 寻址，
 * 恢复归用户）——不区分具体成因，防借差异化文案探测 sessionId 存在性。归属维度已
 * 退役（任意会话互操作）：在册（内存 summary 或磁盘扫描）即放行，不在册即本文案。
 */
const TARGET_NOT_FOUND_ERROR = 'target session not found'

/** send 失败附带的恢复指引（目标不在册）：统一导向 re-list 而非重试同一 id */
const TARGET_NOT_FOUND_HINT =
  'the id is unknown, deleted, or archived — re-list with list_sessions instead of retrying the same id'

/** abort 对「在册但无活进程」（仅磁盘在册的冷会话）的显式错误：不泄露 dispatcher 内部文案（A5） */
const TARGET_NOT_RUNNING_ERROR = 'target session is not running — nothing to abort'

/** includeArchived 时归档服务缺席的可操作错误（停用象限显式报错，不静默降级成「无归档」假象） */
const ARCHIVE_WIRING_MISSING_ERROR =
  'archive service is not available in this runtime — includeArchived requires the taiji desktop runtime with archive wiring'

/** list 分页参数：缺省页大小与上限（导航便利非安全边界——越界收窄不报错） */
const LIST_DEFAULT_LIMIT = 20
const LIST_MAX_LIMIT = 100

/** archive action 在归档服务未装配时的可操作错误（缺省注入 = 停用象限显式报错，不静默） */
const ARCHIVE_SERVICE_MISSING_ERROR =
  'archive service is not available in this runtime — archive_session requires the taiji desktop runtime with archive wiring'

/** list 分页参数收窄：向下取整后夹进 [min, max]（非整数取整、越界夹边——导航便利非安全边界） */
function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const n = Math.floor(value ?? fallback)
  return Math.min(Math.max(n, min), max)
}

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

/**
 * watch respond 写回通道（boolean 传导，D7①）：true = 已写入发起方 pi 进程 stdin
 * （写入失败 false 传导）；pi 侧无独立消费确认——rpc-mode 收行后按 id resolve 既有
 * pending 项（pi 实装 dist/modes/rpc/rpc-mode.js handleInputLine 的 extension_ui_response
 * 分支按 id resolve pendingExtensionRequests，1.0.0 实读；既有锚
 * rpc-client.ts:1129-1133）。watch 长挂 select 无 timeout，pi 侧不超时清项（PS-59）；
 * 写成功未消费的残余无定时回收（TTL 清扫已随 ADR-0122 退役）——runtime 债权侧经
 * onRespond 即时清账，pi 侧迟到行无 pending 项即静默丢弃（rpc-mode.js handleInputLine，
 * 1.0.0 实读）。
 */
export type WatchRespondFn = (
  parentSid: string,
  watchId: string,
  payload: SessionManagerWatchRespondPayload,
) => boolean

/** respond payload 的 additive 采集项（death/settle/catch-up 路径按需携带，查不到不填）。 */
export interface WatchRespondExtra {
  /** 通知正文 `Full transcript:` 指针行数据源（D9；经 session 服务读取，缺席整行省略） */
  sessionFilePath?: string
  /** death 应答携带：exit 诊断通路复刻（forceQuit / 信号杀 → null） */
  exitCode?: number | null
  /** death 应答携带：stderr 尾部摘要（400 字截尾，见 collectStderrTail） */
  stderrTail?: string
}

/** stderr 摘要上限（迁移自 completion-backflow：诊断价值 > 完整性，防爆量撑爆文案）。 */
const STDERR_TAIL_LIMIT = 400

/** 采集 stderr 尾部摘要（death 汇聚点用）：空串 → undefined（缺席不填），超长取末 400 字。 */
export function collectStderrTail(stderr: string): string | undefined {
  if (stderr === '') return undefined
  return stderr.length > STDERR_TAIL_LIMIT ? stderr.slice(-STDERR_TAIL_LIMIT) : stderr
}

/**
 * settle 提取裁决（session-free-interconnect G12；api.md「settle 提取裁决」段权威）：
 * 该会话有任意在册债权（claims.hasClaimsOf，任意 kind / state）且 summary.sessionFile
 * 在位时才读文件提取 outcome，否则返回 null 且不读文件——短路语义保留，判据从
 * spawnSource 改为在册债权：任意会话互操作后用户创建的会话也是通知目标，其
 * error/stopped 回合不得经「非 managed 一律不读」短路谎报 completed。
 * null 经 toWatchRespondPayload settled 分支映射为 completed（与原回流口径一致）。
 * 组合根 index.ts subscribeAgentSettledIn 回调消费（readOutcome = sessionStore
 * .extractSessionOutcome 透传）；探针 p-sfi-handler.mjs SFI-C3 与真机 SFI-C01 直测本助手。
 */
export function extractSettleOutcomeFor(
  claims: ClaimLedger,
  sessionId: string,
  summary: { sessionFile?: string } | undefined,
  readOutcome: (sessionFile: string) => SettleOutcome,
): SettleOutcome {
  if (!claims.hasClaimsOf(sessionId)) return null
  const sessionFile = summary?.sessionFile
  return sessionFile !== undefined ? readOutcome(sessionFile) : null
}

/**
 * state→协议 reason 词形映射（u-bridge 承载的协议 SSOT 消费点，F3 裁定：ClaimLedger
 * 内部态不 import 协议，映射归本模块）：
 * settled→outcome（done/null→completed、error→failed、stopped→stopped）/
 * aborted→cancelled / death→exited·deleted（cause 分派）/ orphaned→orphaned。
 * 非 cancelled 的 claim 命中路径恒回带 sessionId（D-4）；fail-closed（无 claim）由调用方
 * 构造 {reason:'cancelled'}，不携 sessionId。
 */
/** settled outcome → 协议 reason 词形（done→completed、error→failed、stopped→stopped；null 视同 done）。 */
const SETTLED_REASON_BY_OUTCOME: Record<Exclude<SettleOutcome, null>, 'completed' | 'failed' | 'stopped'> = {
  done: 'completed',
  error: 'failed',
  stopped: 'stopped',
}

export function toWatchRespondPayload(
  payload: RespondPayload,
  sessionId: string,
  extra: WatchRespondExtra = {},
): SessionManagerWatchRespondPayload {
  const file = extra.sessionFilePath !== undefined ? { sessionFilePath: extra.sessionFilePath } : {}
  switch (payload.type) {
    case 'settled': {
      const reason = payload.outcome === null ? 'completed' : SETTLED_REASON_BY_OUTCOME[payload.outcome]
      return { reason, sessionId, settleSeq: payload.settleSeq, fulfillsN: payload.fulfills, ...file }
    }
    case 'aborted':
      return { reason: 'cancelled', sessionId }
    case 'death':
      return {
        reason: payload.cause === 'delete' ? 'deleted' : 'exited',
        sessionId,
        deathSeq: payload.deathSeq,
        fulfillsN: payload.fulfills,
        ...file,
        ...(extra.exitCode !== undefined ? { exitCode: extra.exitCode } : {}),
        ...(extra.stderrTail !== undefined ? { stderrTail: extra.stderrTail } : {}),
      }
    case 'orphaned':
      return { reason: 'orphaned', sessionId, ...file }
  }
}

/**
 * respond 素材回执循环（D7① boolean 传导）：逐条 respond → onRespond(ok)。
 * 每条 RespondTarget 恰回一次 onRespond（D-8 bridge 契约）；respond 失败 → warn 留痕
 *（notifyId/sessionId/reason）+ onRespond(false) → orphaned + undelivered 计数。
 */
export function deliverRespondTargets(
  claims: ClaimLedger,
  targets: readonly RespondTarget[],
  respond: WatchRespondFn,
  extra: WatchRespondExtra = {},
): void {
  for (const t of targets) {
    const payload = toWatchRespondPayload(t.payload, t.sessionId, extra)
    const ok = respond(t.parentSid, t.watchId, payload) === true
    if (!ok) {
      console.warn(
        `[notify-claims] watch respond failed — notifyId=${t.notifyId} sessionId=${t.sessionId} reason=${payload.reason}`,
      )
    }
    claims.onRespond(t.parentSid, t.notifyId, ok)
  }
}

/**
 * 终局死亡收尾序列（D5 汇聚点的唯一实装；组合根 speakSessionDeath 消费——delete /
 * forceQuit / 非 respawn 链 exit / 熔断 / 'archive' 处置登记五点全部经它收尾，新死亡
 * 发声点一律经此、禁手抄）：
 * onSessionDeath 同 deathSeq 批终结全部种类债权（即时删除，含 abortClaims 覆盖不到的
 * lifetime）→ terminated 非空则逐 target respond（携 sessionFilePath / exitCode / stderrTail）
 * → clearSession 清残留记录 + seq/undelivered 计数器（迟到 exit 路径查无记录自然静默）。
 *
 * 顺序不变量 = ClaimLedger 文件头「调用序约定」（先 onSessionDeath 取素材、后 clearSession，
 * 反序会使死亡批量查无记录）。幂等：重复调用空批空转（不占 deathSeq、无二次 respond），
 * clearSession 无条件执行。sessionFilePath 取值：extra 显式值优先（崩溃 stash 的退出现场），
 * 缺省经 resolveSessionFile 现查；查不到不填（payload 整行省略）。
 */
export function settleClaimsOnDeath(
  claims: ClaimLedger,
  sessionId: string,
  cause: DeathCause,
  respond: WatchRespondFn,
  resolveSessionFile: (sessionId: string) => string | undefined,
  extra: WatchRespondExtra = {},
): void {
  const batch = claims.onSessionDeath(sessionId, cause)
  if (batch.terminated.length > 0) {
    deliverRespondTargets(claims, batch.targets, respond, {
      sessionFilePath: extra.sessionFilePath ?? resolveSessionFile(sessionId),
      ...(extra.exitCode !== undefined ? { exitCode: extra.exitCode } : {}),
      ...(extra.stderrTail !== undefined ? { stderrTail: extra.stderrTail } : {}),
    })
  }
  claims.clearSession(sessionId)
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
  /** 广播 session 列表变更（create 成功后触发） */
  broadcastSessionList: () => void
  /**
   * 通知债权状态机（notify-once U2/U3，组合根 index.ts 构造后经 server 注入）。
   * **可选 = 停用语义**：缺席（存量测试 / 退化装配）时不 arm、willNotify 恒 false、
   * watch 走 fail-closed 'cancelled'（旧 runtime 兼容象限的静默降级形态），undeliveredResults 恒 0。
   */
  claims?: ClaimLedger
  /**
   * 归档服务（session-manager-archive-delete U3，组合根构造后经 server.setServices
   * optional.archive → assembleSessionManagerHandler 注入）：archive action 的执行体。
   * **可选 = 停用语义**：缺席时 archive action 报可操作错误（ARCHIVE_SERVICE_MISSING_ERROR），
   * 不静默；delete 不消费本依赖（执行体 = sessionService.delete，必在）。
   */
  archiveService?: ArchiveService
}

/**
 * SessionManagerHandler — 处理 agent-managed session 的 9 个 action（含 notify-once watch 纯应答通道）。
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
   * @param action          9 个 action 之一，或 marker 解析失败哨兵 '__malformed__'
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
      // 错误闭环：respond({error}) 走同一 select value 通道。
      // create 已成功但后续步骤失败时，handleCreate 在错误对象上携带 sessionId
      // → 附 sessionId + hint 恢复路径（设计文档 §5.2 原子性 catch 面）。
      const errorResult: SessionManagerErrorResult = { error: toErrorMessage(e) }
      // ArchiveError 特判（session-manager-archive-delete 决策 5）：归档域结构化错误码
      // additive 透传（如 archive_generating）——善后层恢复指引的第一跳；非归档域错误无 code。
      if (e instanceof ArchiveError) {
        errorResult.code = e.code
      }
      const createdId = (e as { sessionId?: string }).sessionId
      if (createdId) {
        errorResult.sessionId = createdId
        errorResult.hint = 'use send_to_session to retry'
      }
      this.respond(parentSessionId, requestId, errorResult)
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
   * 查找，回退腿——覆盖重启后仅落盘的冷会话）。send/history/status/abort/delete/
   * archive 六个按 id 寻址的 action 与 watch 二次校验共用本谓词；已归档/已删除/
   * 从未存在目标两数据源均查无 → false（统一文案，涵盖三类不可达）。发起方身份
   * 只读路由上下文，params 不参与判定。
   */
  private sessionExists(sessionId: string): boolean {
    if (this.opts.sessionService.getSummary(sessionId) !== undefined) return true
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
    const { cwd, label, prompt, model } = params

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
    const session = await this.opts.sessionService.create(cwd, label, {
      spawnSource: 'agent',
      parentAgentSessionId: parentSessionId,
      persistLabel: true,
      projectId: parentProjectId,
      modelOverride: model,
    })

    // 2. broadcastSessionList（先于 sendMessage，opts 注入回调）
    // broadcast 失败不阻断 create 结果（解耦：已广播的侧栏可见性不受 sendMessage 影响）
    try {
      this.opts.broadcastSessionList()
    } catch (e) {
      // broadcast 失败只 warn，不阻断 create 的 respond
      console.warn('[session-manager] broadcastSessionList failed:', toErrorMessage(e))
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
   * 初始 prompt 直投（拆分自 handleCreate 步骤 3 后半）：sendDirect 受理回执
   * （await 成功）即 markInjected（create 路径直调无 envelope 载体，新 session 必
   * idle 无 settled 竞态——D2 两路径锚差异）。
   * 原子回滚（D2）：sendDirect throw → claim 与 lifetime 一并静默 disarm（E7 同族：
   * 无 respond、无 undelivered 计数），错误对象携 sessionId 走外层 catch 的恢复路径。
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
      await this.opts.delivery.sendDirect(sessionId, prompt)
      if (claims && claimArmed && notifyId !== undefined) {
        claims.markInjected(parentSessionId, notifyId)
      }
    } catch (e) {
      if (claims) {
        if (claimArmed && notifyId !== undefined) claims.disarmDeliveryFailed(parentSessionId, notifyId)
        claims.disarmDeliveryFailed(parentSessionId, lifetimeNotifyId)
      }
      throw Object.assign(new Error(toErrorMessage(e)), { sessionId })
    }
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
    // 存在性门（session-free-interconnect）：内存在册 ‖ 磁盘在册即放行（冷会话经 delivery
    // 的 ensureActive 惰性拉起）；不在册（未知/已删/已归档）统一文案 + re-list hint。
    if (!this.sessionExists(sessionId)) {
      return { error: TARGET_NOT_FOUND_ERROR, hint: TARGET_NOT_FOUND_HINT }
    }
    // notify-once D2 受理点 arm：notifyId 缺省/畸形 → 不 arm + willNotify:false + once 日志；
    // 形态合法但同键重复 → isError 回包（幂等不变量的执行点）。arm 在投递前——
    // 投递失败路径（catch 同步 disarm）保证失败不留幽灵记录（E7：零通知零 undelivered 计数）。
    const claims = this.opts.claims
    const validNotifyId = isSessionManagerNotifyId(notifyId)
    if (!validNotifyId) {
      logNotifyIdAbsence('send')
    }
    let armedNotifyId: string | undefined
    if (validNotifyId && claims) {
      const armResult = claims.arm({ parentSid: parentSessionId, notifyId, kind: 'claim', sessionId })
      if (!armResult.ok) {
        return { error: 'duplicate notifyId — claim already armed for this agent session' }
      }
      armedNotifyId = notifyId
    }
    const armed = armedNotifyId !== undefined
    try {
      // D1 申报制：agent 通路出站文本不附裸标记（无回执锚点），申报 'acceptance' = 受理
      // 即落地（缺省 'marker' 会让该条目永挂 in-flight，死锁形态复发——接入义务见 ADR-0074）
      await this.opts.delivery
        .getOrCreateDelivery(sessionId)
        .sendChecked(
          {
            payload: { kind: 'text', content: prompt },
            // notifyId 穿 envelope additive meta（D2）：delivery 内核 onSettled 回执读 meta
            // 完成 armed→injected 受理锚定；parentSid 同携（回执侧无须反查归属）。
            // rejected 回执 → 投递失败路径 disarm。
            ...(armed ? { meta: { notifyId: armedNotifyId, parentSid: parentSessionId } } : {}),
          },
          // D1 申报制：agent 通路出站文本不附裸标记（无回执锚点），申报 'acceptance' = 受理
          // 即落地（缺省 'marker' 会让该条目永挂 in-flight，死锁形态复发——接入义务见 ADR-0074）
          { receiptAnchor: 'acceptance' },
        )
      // [session-manager-send-sidecar-stale] 受理成功（含排队：queued 同样是新周期受理）
      // → 清上一回合终态 sidecar，对齐 GUI 通路 message-dispatcher.runAcceptance 受理成功
      // 后 clearSessionOutcome 的 dmg-r1-1 口径（同一写入口，双受理通路不双实现）。不清则
      // agent 在子会话 abort/error 终态后继续 send，新回合终态被旧终态的第一终态优先检查
      // 吞掉，重启后侧栏滞留旧终态。失败路径（catch 分支）不清：被拒的提交不开启新周期。
      this.opts.sessionService.clearSessionOutcome(sessionId)
      return { queued: true, willNotify: armed }
    } catch (e) {
      // 投递失败路径（D2 状态机）：armed → 静默删除（主 agent 已同步收到工具 error）
      if (armedNotifyId !== undefined) claims?.disarmDeliveryFailed(parentSessionId, armedNotifyId)
      return { error: toErrorMessage(e), hint: SEND_UNREACHABLE_HINT }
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

    // tailTurns 截断：从末尾保留指定 turn 数
    if (tailTurns && tailTurns > 0 && messages.length > 0) {
      let userCount = 0
      let cutIndex = messages.length
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user') {
          userCount++
          if (userCount >= tailTurns) {
            cutIndex = i
            break
          }
        }
      }
      // user turn 数不足 tailTurns 时回退返回全部历史（而非 messages.length 处截断成空列表）
      if (userCount < tailTurns) cutIndex = 0
      return {
        messages: messages.slice(cutIndex),
        truncated: cutIndex > 0 || truncated,
      }
    }

    return { messages, truncated }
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
    const summary = this.opts.sessionService.getSummary(sessionId)

    if (summary) {
      return {
        status: summary.status,
        // W3：SessionSummary.modelId 已删（三状态字段退役），改读 lifecycle 注册表记录的
        // 同名双写缓存字段（IManagedSessionView.modelId；summary 本就只覆盖活跃会话，
        // getSession 同范围，值与原派生逐字一致）。
        modelId: this.opts.sessionService.getSession(sessionId)?.modelId || undefined,
        undeliveredResults: this.opts.claims?.undeliveredCount(sessionId, parentSessionId) ?? 0,
      }
    }
    // 内存查无 → 磁盘扫描回退（冷会话：扫描态 status，modelId 缺省）
    const scanned = this.findScanned(sessionId)
    if (scanned) {
      return {
        status: scanned.status,
        undeliveredResults: this.opts.claims?.undeliveredCount(sessionId, parentSessionId) ?? 0,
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
  private async handleList(parentSessionId: string, params: SessionManagerListParams): Promise<SessionManagerListResult> {
    // 数据源 1：侧栏扫描面（活跃 + 磁盘扫描合并；不分归属/来源——R1「全部会话」口径）
    let entries: SessionManagerSessionSummary[] = this.opts.sessionService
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

    // 数据源 2（可选）：归档簿记并入（C1——归档域唯一入口 listArchiveEntries；归档条目无
    // spawnSource/parentAgentSessionId（簿记不载），lastActiveAt 按 archivedAt 折算）。
    // archiveService 缺席时整体报错（不静默降级成「无归档」假象）。
    if (params.includeArchived === true) {
      const archiveService = this.opts.archiveService
      if (!archiveService) {
        throw new Error(ARCHIVE_WIRING_MISSING_ERROR)
      }
      const scannedIds = new Set(entries.map((s) => s.id))
      for (const ledger of archiveService.listArchiveEntries()) {
        if (scannedIds.has(ledger.sessionId)) continue // 同 id 让位扫描面
        entries.push({
          id: ledger.sessionId,
          label: ledger.name !== '' ? ledger.name : ledger.sessionId,
          cwd: ledger.cwd,
          status: 'archived',
          lastActiveAt: Date.parse(ledger.archivedAt),
          archived: true,
        })
      }
    }

    // 全局重排：lastActiveAt 倒序（G6），并列按 id 码元序升序（分页确定性，G8）
    entries.sort((a, b) => {
      const at = a.lastActiveAt ?? 0
      const bt = b.lastActiveAt ?? 0
      if (at !== bt) return bt - at
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })

    // search 过滤（G9）：trim 空不过滤；否则大小写不敏感子串命中 label / sessionId / cwd 任一
    const needle = (params.search ?? '').trim().toLowerCase()
    if (needle !== '') {
      entries = entries.filter(
        (s) =>
          s.label.toLowerCase().includes(needle) ||
          s.id.toLowerCase().includes(needle) ||
          s.cwd.toLowerCase().includes(needle),
      )
    }

    // 分页切片（G8）：越界收窄不报错（导航便利非安全边界）
    const total = entries.length
    const limit = clampInt(params.limit, LIST_DEFAULT_LIMIT, 1, LIST_MAX_LIMIT)
    const offset = clampInt(params.offset, 0, 0, Number.MAX_SAFE_INTEGER)
    const page = entries.slice(offset, offset + limit)

    return {
      sessions: page,
      total,
      hasMore: offset + page.length < total,
      // 发起方名下全量未送达数（父级维度；与分页/检索参数无关；claims 停用象限恒 0）
      undeliveredResults: this.opts.claims?.undeliveredCountForParent(parentSessionId) ?? 0,
    }
  }

  /**
   * abort 分支 + notify-once D4 主 abort 抹除钉位：入口**同步** `abortClaims`（先于
   * `await sessionService.abort`——防 abort 诱发的 settled('stopped') 在 await 间隙
   * 抢先兑现，场景6 时序性假红）；已挂 watch 的 claim 立即 respond 'cancelled'
   *（静默收尾，D3 例外1）+ onRespond 回执，无 watch 者当场删除。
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
    const claims = this.opts.claims
    if (claims) {
      const batch = claims.abortClaims(sessionId)
      deliverRespondTargets(claims, batch.targets, this.watchRespond)
    }
    // source='agent'：agent 经 session_manager 工具发起的 abort 是协作式收尾（无升级窗），
    // 成功路径终态 reason 写 'Agent aborted (session_manager)'——agent 发起的显式停止
    // 不是用户操作，写用户停止文案 = 终态谎报。
    await this.opts.sessionService.abort(sessionId, 'agent')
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
    // 存在性门：不在册（未知/已删/已归档——归档态不可再归档，恢复归用户）统一文案
    if (!this.sessionExists(sessionId)) {
      throw new Error(TARGET_NOT_FOUND_ERROR)
    }
    const archiveService = this.opts.archiveService
    if (!archiveService) {
      throw new Error(ARCHIVE_SERVICE_MISSING_ERROR)
    }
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
        if (!this.sessionExists(t.sessionId)) {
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
}
