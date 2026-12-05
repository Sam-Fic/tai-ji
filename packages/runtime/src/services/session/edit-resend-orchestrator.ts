/**
 * EditResendOrchestrator — 编辑重发编排（edit-resend 设计「选定方案实现要点 1」的落点，
 * 表 2 F1：单 RPC、revoking hold 临界区内完成「定位 → 校验 → 受理 → 树回退 → 复核 →
 * 派生态失效 → 出站放行」）。
 *
 * 职责：`session.editAndResend {sessionId, targetId, content, clientUuid}` 的领域
 * 编排——把 pi 会话树回退到目标 user entry 的父节点（`__taiji_nav__ <entryId> taiji:edited`
 * 信令 + label 持久化锚），复核通过后放行经投递内核（dispatcher.sendMessage = BeforeSend
 * hook + submitToKernel，与 delivery.submit 同一受理面）受理的编辑后文本出站，使新 prompt
 * 成为父节点下的第一条，旧 user 与旧 assistant 离开活跃链（模型上下文不再含旧消息，
 * G01/G03/G04）。
 *
 * [c2 outbox 先行重排（wave-2.5 / A-02-02 登记窗消除）] 受理（sendMessage → 内核 persist
 * 落盘 outbox record）前移到 nav 信令之前，出站由 revoking hold 挂起到 finally 释放边沿：
 * 满足全仓投递共有的「受理前 persist 先于一切副作用」不变量（delivery.ts:1028-1037 同款，
 * ADR-0122 创建顺序契约），「nav 落盘与内核受理之间」的不可自动恢复崩溃窗（A-02-02 登记
 * 形态）结构性消除——最坏崩溃形态退化为「编辑退化为追发、零数据丢失」（CW-4 可行性探针
 * 16/16）。残余形态登记：崩溃落在 record 落盘与 label 落盘之间 → 重启重放把编辑稿发到旧
 * leaf（追发，界面如实显示）。受理成功即记 acceptedClientUuid；返回 ok 前的任何失败分支
 * 或异常经 finally 撤销受理条目（registry.cancel 既有撤销管道，消费回执；hold 释放前撤销
 * 保证零出站——撤销未兑现形态见 finally 注释的 R1-02 部分修与内核残余登记），失败码语义
 * 与旧时序一致（树状态由失败点自述；撤销未兑现时升级 nav-failed 不确定族）。
 *
 * 与 RevokeOrchestrator 的分工（设计表 1 A-rt-class）：pi 树语义纯函数共享
 * session-tree-snapshot.ts，两编排各自持有临界区、reply 语义与失败码路由。差异点：
 * - 幂等语义不同：撤回对「目标不在链但在文件」回幂等成功；编辑重发改拒绝 no-mapping
 *   （设计表 5 I1——目标离开活跃链也可能是前序回退把 leaf 挪到了别处，继续投递会把编辑稿
 *   挂到无关分支）。
 * - 受理在临界区内且先于信令：revoking hold 置位期内核新受理条目的出站挂起到 hold 释放
 *   边沿（E-06），「编辑稿是回退后新 leaf 上的第一条」对 cancel 步之后无并发受理成立
 *   （设计难点 1 收窄后的取舍：cancel 后受理的并发条目按受理序先于编辑稿出站，不破上下文
 *   隔离）。
 * - 信令携带 label 参数：`taiji:edited` 落 LabelEntry 持久化锚，重启后回退不复活（G06）；
 *   文件审计可区分撤回与编辑重发（E-24：生产代码无按 label 值分流的消费方）。
 * - 成功不需要 transcript 原文：reply 成功臂携带内核受理回执（DeliverySubmitResult）。
 *
 * wave-1 修复的守卫序（失败即拒绝）：入口载荷形态守卫（进 hold 前，'content-blocked'）→
 * 目标 role=user 校验（受理前，no-mapping）→ 链完整性预检（受理前，nav-failed）→ active
 * 清扫（集合 = 编排入口快照，不扫 hold 后新受理）→ 二次空闲复查（受理前，busy，不受理）
 * → 受理后 occupancy 复查（R1-01 wave-3；busy，已受理条目经 finally 撤销；复查通过后至
 * 信令执行点存在一次 getCommands RPC 往返的残余窗，R2-05 wave-4 登记）——以上全部先于
 * 受理与树操作——复核段盘面验证（文件尾 label 锚 + 非常规文件前置）在信令与复核之后：
 * nav-failed + 防御性失效，不投递。
 *
 * ADR-0190：本编排零定时器、零墙钟判定；等待全部走事件边沿（hold 释放边沿、RPC resolve）。
 */
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { TAIJI_NAV_COMMAND, TAIJI_NAV_LABEL_EDITED } from '@taiji/shared'
import type { RevokeMessageErrorCode, SendPromptReason } from '@taiji/shared'
import type { IPiEngine } from '../ports/pi-engine.js'
import type { IManagedSessionView } from './types.js'
import {
  isOccupiedForTreeRewind,
  locateTarget,
  readTreeSnapshot,
  verifyTreeRewind,
  walkActiveChain,
} from './session-tree-snapshot.js'
import type { DeliverySubmitResult, SessionDeliveryRegistry } from './session-delivery-registry.js'
import type { SystemCommandOutcome } from './message-dispatcher.js'

/** 盘面验证的文件尾读窗（字节）：锚是 nav resolve 前的最后一条落盘 entry，窗口只需覆盖
 * 锚行与其后少量并发追加；64KB（65_536）对 JSONL 行宽（消息行可含富文本）留足余量且不全文读。 */
const LABEL_ANCHOR_TAIL_WINDOW_BYTES = 65_536

/**
 * 编排依赖（窄注入，测试可 mock；组合根在 session-service 装配）。前七项与
 * RevokeOrchestratorDeps 同形同注释锚（同一组合根装配点同款七件），第八项 sendMessage
 * 指向 dispatcher.sendMessage 的受理组合点（ISessionService.sendMessage 同形签名）。
 */
export interface EditResendOrchestratorDeps { // oe-exempt:20261201:framework:装配依赖注入契约（DI 端口先立，组合根构造单实现常态——RevokeOrchestratorDeps 同款形态）
  /** occupancy 空闲检查数据源（四维 turn/compacting/bash/handingOff 的权威派生视图）。 */
  getSession(sessionId: string): IManagedSessionView | undefined
  /** pi 拉活（数据范围 + 信令前置交接共用；失败回 pi-reclaimed）。 */
  ensureActive(sessionId: string): Promise<IPiEngine>
  /** workflow running 检查（session_tree 会触发 subagent-workflow 终止后台 run——照搬撤回前置检查）。 */
  hasRunningWorkflow(sessionId: string): Promise<boolean>
  /** 派生态失效（records 丢 cursor 全量重建；时序契约同撤回——只允许在复核通过或不确定态后触发）。 */
  invalidateDerivedState(sessionId: string): void
  /** 插件信号广播路径（notifyEntryInvalidation(sid, 'taiji:revoked') 同串——单一失效信号串，未来订阅方零改动）。 */
  notifyEntryInvalidation(sessionId: string): void
  /** 投递内核注册表读取（getter 延迟解析——注册表晚于编排构造；undefined = 组合根未接线 → 显式抛错）。 */
  registry(): SessionDeliveryRegistry | undefined
  /** 系统信令入口（MessageDispatcher.sendSystemCommand 旁路——不经 hook / 不经内核，仅回退信令走此通道）。 */
  sendSystemCommand(
    sessionId: string,
    commandLine: string,
    requireCommand: string,
  ): Promise<SystemCommandOutcome>
  /**
   * 编辑后文本的投递入口（MessageDispatcher.sendMessage = BeforeSend hook + submitToKernel，
   * 与 delivery.submit 同一受理面——hook veto / transform 对编辑稿生效，非第二提交通道）。
   * 不传 images（P-07-5 wave-1 死契约面清理：编辑重发链路无生产者）与 requireCommand
   *（编辑稿不是命令，command-missing 形态不可达；dispatcher 本形参保留，禁改清单）。
   */
  sendMessage(
    sessionId: string,
    content: string,
    images?: Array<{ data: string; mimeType: string }>,
    clientUuid?: string,
  ): Promise<{ blocked: boolean; rejected?: boolean; receipt?: DeliverySubmitResult; reason?: SendPromptReason }>
}

/**
 * 编排终态。ok 臂携带内核受理回执（handler 映射为 reply 成功臂 submit + segments 登记）。
 * error 臂（reason = 失败点自述短句，P-05-04 wave-1 修复：reply 失败臂透传给前端 toast
 * 原因段；信封臂 handler 不消费——envelope message 已承载）：
 * - RevokeMessageErrorCode 六码 → handler 原样落 reply 失败臂（领域回执）。c2 重排后 nav
 *   信令类六码发生在受理之后——失败分支经 finally 撤销已受理条目（撤销成功 = 零出站），
 *   树状态由失败点自述（nav 前失败 = 未动，nav 传输失败 = 不确定）；撤销未兑现 → 升级
 *   nav-failed + 防御性失效（R1-02 wave-3 部分修）；
 * - 'content-blocked'（P-04-01 wave-1 修复新增的第七领域码）→ 编辑稿文本形态守卫拒绝
 *   （命令形态文本），发生在进 revoking hold 之前——零受理零树操作，handler 原样落 reply
 *   失败臂（shared reply 闭集已同步）；
 * - 'blocked' → BeforeSend hook 否决（c2 重排后在受理阶段、nav 信令之前发生：树未动、
 *   内核零条目），handler 映射为 message_blocked error envelope（runtime 已广播 message.error
 *   错误气泡；core 收敛改为重拉 + 回填 + toast——重拉会抹掉气泡，toast 承载原因）；
 * - 'kernel-unwired'（runtime 内部标记码，不出 wire）→ sendMessage receipt 缺席的「内核
 *   未接线」形态（组合根异常，受理事实不成立），handler 映射为 delivery_unsupported error
 *   envelope（delivery.submit handler 同款显式处理）。api.md 的 EditResendOutcome error
 *   联合已含 kernel-unwired 载体（文档与实现对账口径一致）。
 */
export type EditResendOutcome =
  | { ok: true; receipt: DeliverySubmitResult }
  | { ok: false; error: RevokeMessageErrorCode | 'content-blocked' | 'blocked' | 'kernel-unwired'; reason: string }

/** 阶段失败载体（拆出的编排阶段私有方法统一形态：failure.outcome 原样上抛给调用方返回）。 */
type PhaseFailure = { ok: false; outcome: EditResendOutcome }

/** 信令前校验阶段产物（成功臂 = 定位结果 + 顺取的 expectedParentId）。 */
type PreparedRewindTarget =
  | { ok: true; located: { entryId: string; content: string }; expectedParentId: string | null }
  | PhaseFailure

/** 受理 + 信令阶段产物（成功臂 = 内核受理回执）。 */
type AcceptedEditDraft =
  | { ok: true; receipt: DeliverySubmitResult }
  | PhaseFailure

function warn(...args: unknown[]): void {
  console.warn('[edit-resend-orchestrator]', ...args)
}

/**
 * 编辑稿文本形态守卫（P-04-01 / P-04-05 wave-1 修复，编排入口、进 hold 之前）：content
 * trim 后以 `/` 开头一律拒绝——`/__taiji_nav__ …` 形态的编辑稿经内核 isUnmarkedEntry 判为
 * 命令裸出站、pi 当控制信号执行（二次回退 / 伪造审计锚 / G01 失守）；尾附投递标记不能中和
 * 用户文本命令（handler 忽略 tokens[2+]）。守卫只拒绝不改写用户内容，返回原因短句
 *（P-05-04 reason 段数据源）；合法形态返回 null。（P-06-02 的 images 形态攻击面随 images
 * 链路整体删除（P-07-5 wave-1）结构性闭合——payload 无该字段，无形态可伪。）
 */
function commandFormRejectionReason(content: string): string | null {
  if (content.trim().startsWith('/')) {
    return 'edited text starts with "/" (command form rejected)'
  }
  return null
}

export class EditResendOrchestrator {
  constructor(private readonly deps: EditResendOrchestratorDeps) {}

  async editAndResend(
    sessionId: string,
    targetId: string,
    content: string,
    clientUuid: string,
  ): Promise<EditResendOutcome> {
    // ── 编辑稿文本形态守卫（P-04-01 wave-1 修复）：进 hold 前拒绝，零副作用 ──
    const formRejection = commandFormRejectionReason(content)
    if (formRejection) {
      return { ok: false, error: 'content-blocked', reason: formRejection }
    }
    const registry = this.deps.registry()
    if (!registry) {
      // 组合根未接线（生产不可达——index.ts 必创建注册表）：显式抛错走 error envelope
      //（revoke 编排同款 fail-fast；六码是领域回执不含内部装配错误）
      throw new Error('delivery registry not wired (composition root) — editAndResend unavailable')
    }
    // ── 入口同步临界区（置位先行，封 check-then-act 缝隙；与撤回互斥——另一撤回/编辑在途即 busy）──
    if (!registry.beginRevokeHold(sessionId)) {
      return { ok: false, error: 'busy', reason: 'another revoke/edit orchestration in progress' }
    }
    // 受理记账位（c2 重排）：置位 = sendMessage 已受理（内核条目已创建、outbox record 已
    // 耐久落盘）；置位后任何失败分支 / 异常经 finally 撤销该条目。succeeded 单独记——
    // 成功返回不撤销。两标志都在 try 外声明供 finally 判定。
    let acceptedClientUuid: string | undefined
    let succeeded = false
    // try 段异常记账（R2-01 wave-4）：finally 的「撤销未兑现」升级 return 不得覆盖 try 段
    // 原异常——catch 记账后原样上抛，升级分支据 tryError 让位（原错误优先）。
    let tryError: unknown
    try {
      // 清扫集合在编排入口冻结（P-04-04 wave-1 修复）：只扫置位时刻已 active 的条目集，
      // 不扫 hold 后新受理条目（hold 挂起出站、释放边沿按受理序先于编辑稿出站——E-06，
      // 本就无需清扫；后置读活动集会把窗口内新受理条目误作废）。本编排自己的受理条目
      //（c2 重排后 submit 先于信令）不在本集合——快照取于受理之前。
      const sweepEntryIds = this.snapshotActiveEntryIds(registry, sessionId)
      // 空闲检查（同步、无 await——occupancy 四维；core 的 isActive 早退是第一道，本判定是权威）
      if (isOccupiedForTreeRewind(this.deps.getSession(sessionId))) {
        return { ok: false, error: 'busy', reason: 'session busy (occupancy)' }
      }
      // workflow running 检查（临界区后第一个 await——session_tree 会终止后台 run，照搬撤回）
      if (await this.deps.hasRunningWorkflow(sessionId)) {
        return { ok: false, error: 'workflow-running', reason: 'session has a running workflow' }
      }

      // ── 数据范围拉活 + 定位 + 信令前校验（阶段体见 prepareRewindTarget）─────────────
      const prepared = await this.prepareRewindTarget(sessionId, targetId)
      if (!prepared.ok) return prepared.outcome

      // ── 清扫 + 二次空闲复查 + 受理编辑稿（阶段体见 acceptEditDraft）─────────────────
      const draft = await this.acceptEditDraft(registry, sessionId, targetId, sweepEntryIds, content, clientUuid)
      if (!draft.ok) return draft.outcome
      // 受理成功记账位：此后任何失败分支 / 异常由 finally 撤销该条目（含 reason 消费）。
      acceptedClientUuid = clientUuid

      // ── 受理后 occupancy 复查 + 回退信令（阶段体见 signalRewind）────────────────────
      const signalled = await this.signalRewind(sessionId, targetId, prepared.located)
      if (!signalled.ok) return signalled.outcome

      // ── 复核 + 盘面验证（阶段体见 verifyRewind；G05：回退确认只能 reply 后 get_entries
      // 校验，通过后才放行出站）────────────────────────────────────────────────────
      const verifyFailure = await this.verifyRewind(sessionId, targetId, prepared.located, prepared.expectedParentId)
      if (verifyFailure) return verifyFailure

      // ── 派生态失效两路（复核通过后；恒配对入口同撤回 invalidateDerived 语义）─────────
      this.invalidateDerived(sessionId)

      succeeded = true
      return { ok: true, receipt: draft.receipt }
    } catch (e) {
      // 原异常记账后原样上抛（R2-01 wave-4）：升级分支据 tryError 判定让位，finally 内
      // return 不再覆盖 try 段异常。
      tryError = e
      throw e
    } finally {
      // ── 受理条目撤销（c2，撤销管道与升级语义见 reclaimAcceptedEntryInFinally）+ revoking
      // hold 释放（try/finally 全路径——泄漏 = 该 session 后续提交永久 queued；释放必须先于
      // finally 内的 return 覆盖，否则撤销/升级分支会跳过释放）──
      const cancelNotSettled = await this.reclaimAcceptedEntryInFinally(registry, sessionId, acceptedClientUuid, succeeded)
      registry.endRevokeHold(sessionId)
      if (cancelNotSettled && tryError === undefined) {
        return { ok: false, error: 'nav-failed', reason: 'accepted entry cancel failed (tree state uncertain)' }
      }
      if (cancelNotSettled) {
        // 原异常优先（R2-01 wave-4）：try 段异常在途时不以升级 reply 覆盖——撤销未兑现
        // 事实连同原异常经 warn 留痕，随原异常上抛（handler error envelope 兜底）。
        warn(`accepted entry cancel not settled (nav-failed upgrade suppressed, original exception takes priority), sid=${sessionId}, id=${acceptedClientUuid}`, tryError)
      }
    }
  }

  /**
   * 编排入口的 active 条目 id 快照（P-04-04 清扫集合数据源；快照时机语义见调用点注释）。
   */
  private snapshotActiveEntryIds(registry: SessionDeliveryRegistry, sessionId: string): string[] {
    return (registry.entries(sessionId)?.active ?? []).map((e) => e.id)
  }

  /**
   * [编排阶段 1] 数据范围拉活 + 定位 + 信令前校验（cyc 重构拆出——判定序与返回码逐字保持
   * 原内联段；prepareRewindTarget 只读树快照，零副作用零受理）。
   */
  private async prepareRewindTarget(sessionId: string, targetId: string): Promise<PreparedRewindTarget> {
    let client: IPiEngine
    try {
      client = await this.deps.ensureActive(sessionId)
    } catch (e) {
      console.error(`[edit-resend-orchestrator] ensureActive failed, sid=${sessionId}`, e)
      return { ok: false, outcome: { ok: false, error: 'pi-reclaimed', reason: 'ensureActive failed' } }
    }
    const before = await readTreeSnapshot(client)
    if (!before) {
      warn(`nav-failed: pre-signal get_entries read failed, sid=${sessionId}, targetId=${targetId}`)
      return { ok: false, outcome: { ok: false, error: 'nav-failed', reason: 'pre-signal get_entries read failed' } }
    }
    const located = locateTarget(before, targetId)
    if (!located) {
      return { ok: false, outcome: { ok: false, error: 'no-mapping', reason: 'target not found in session file' } }
    }
    // 目标 role=user 校验（P-07-2 / P-04-03 / A-01-06 wave-1 修复，先于任何树操作）：
    // pi navigateTree 对非 user 目标走 else 分支把 leaf 移到目标自身（含）并追加锚落盘，
    // 编排复核后才报 nav-failed——失败回执带持久化副作用。编辑目标恒为 user 消息 entry，
    // 非 user 目标信令前拒绝 no-mapping（零信令零树操作）。
    const targetEntry = before.byId.get(located.entryId)
    if (!targetEntry || targetEntry.type !== 'message' || targetEntry.message?.role !== 'user') {
      warn(`no-mapping: edit target is not a user message entry, sid=${sessionId}, targetId=${targetId}, entryId=${located.entryId}`)
      return { ok: false, outcome: { ok: false, error: 'no-mapping', reason: 'edit target is not a user message entry' } }
    }
    // 信令前校验（用 nav 前数据）：目标不在活跃链 → 拒绝 no-mapping，不发信令、不投递
    //（I1——与撤回的幂等成功分支不同：目标离开活跃链也可能是前序回退把 leaf 挪到了别处，
    // 继续投递会把编辑稿挂到无关分支；重试（reply 丢失后再点）不会双发，core 重拉 history
    // 后用户看到「编辑后的消息已发出」的事实）。
    const pre = walkActiveChain(before)
    if (!pre.ids.has(located.entryId)) {
      return { ok: false, outcome: { ok: false, error: 'no-mapping', reason: 'target not on active chain' } }
    }
    // 链完整性预检（P-05-02 / P-05-03 wave-1 修复）：活跃链断裂（环 / parentId 悬空）时
    // 回退落点不可信——信令前拒绝 nav-failed 且零树操作（原形态依赖 pi 抛 Entry not found
    // 兜底，或更恶劣：回退已落盘后复核 chain-broken 回失败回执 + 树已改动、重试 no-mapping
    // 卡死）。
    if (!pre.complete) {
      warn(`nav-failed: pre-signal active chain broken/cyclic, sid=${sessionId}, targetId=${targetId}, entryId=${located.entryId}`)
      return { ok: false, outcome: { ok: false, error: 'nav-failed', reason: 'active chain broken pre-signal' } }
    }
    // 顺取 expectedParentId（目标 parentId，append-only 文件中不可变——唯一取数点）
    const expectedParentId = targetEntry.parentId ?? null
    return { ok: true, located, expectedParentId }
  }

  /**
   * [编排阶段 2] 清扫 → 二次空闲复查 → 受理编辑稿（返回内核受理回执）。时序与返回码逐字
   * 保持原内联段；受理记账位（acceptedClientUuid）由调用方在本阶段成功返回后立即置位——
   * 早于阶段 3（受理后复查 + 信令），保证「受理后任何失败都经 finally 撤销」的 c2 契约。
   */
  private async acceptEditDraft(
    registry: SessionDeliveryRegistry,
    sessionId: string,
    targetId: string,
    sweepEntryIds: readonly string[],
    content: string,
    clientUuid: string,
  ): Promise<AcceptedEditDraft> {
    // ── 内核 active 条目清扫（P-04-04 wave-1 修复：集合 = 编排入口快照内的 active id 集）──
    // 必须在自身投递之前（防回退窗口内在途 prompt 挂到新 leaf）；置于信令前校验之后 =
    // 「失败即拒绝」——前置拒绝（no-mapping / nav-failed / busy）不产生清扫副作用，不误作废
    // 窗口内其他编排刚受理的条目（如前继编辑稿出站前的静默作废窗）。
    await this.cancelAllActiveEntries(registry, sessionId, sweepEntryIds)
    // 二次空闲复查（A-01-01 wave-1 修复；「信令前最后一道」职责由受理后复查承担——
    // R1-01 wave-3，见下方受理段）：入口一次性 occupancy 检查可被在途窗口绕过——被
    // cancel 判定的卡住条目在信令前恢复出站会把 turn 置 dispatching，此时发 nav 会被真
    // pi isStreaming 拒绝且并发条目落点分裂。occupancy / active 重取，非空闲 → 释放
    // hold 回 busy 族失败，不发信令不投递（active 重取的语义由 occupancy 承载：出站恢复
    // 必经 markDispatchingIfIdle 先置 turn，occupancy 是忙闲唯一权威存储）。
    if (isOccupiedForTreeRewind(this.deps.getSession(sessionId))) {
      warn(`busy: occupancy turned busy before accept, sid=${sessionId}, targetId=${targetId}`)
      return { ok: false, outcome: { ok: false, error: 'busy', reason: 'session turned busy before nav signal' } }
    }

    // ── 受理编辑稿（c2 outbox 先行重排：受理前移到 nav 信令之前）────────────────────
    // dispatcher.sendMessage = BeforeSend hook + submitToKernel：hook 否决在受理阶段短路
    //（树未动、内核零条目）；受理成功即 persistBeforeAccept 同步落盘 outbox record（内核
    // 受理即耐久），出站被 revoking hold 挂起到 finally 释放边沿——「登记窗」（nav 落盘与
    // 内核受理之间的不可自动恢复段）结构性消除（A-02-02 / CW-4）。
    const sent = await this.deps.sendMessage(sessionId, content, undefined, clientUuid)
    if (sent.blocked) {
      // hook 否决：dispatcher 已广播 message.error（错误气泡）；受理事实不成立（hook 在
      // 内核提交之前短路），树未动零条目，handler 映射 message_blocked envelope。
      return { ok: false, outcome: { ok: false, error: 'blocked', reason: 'blocked by plugin hook' } }
    }
    if (!sent.receipt) {
      // 内核未接线（组合根异常形态，delivery.submit handler 同款显式处理）：受理事实不成立，
      // handler 映射 delivery_unsupported envelope。
      return { ok: false, outcome: { ok: false, error: 'kernel-unwired', reason: 'delivery registry unwired' } }
    }
    return { ok: true, receipt: sent.receipt }
  }

  /**
   * [编排阶段 3] 受理后 occupancy 复查 + 回退信令。时序与返回码逐字保持原内联段。
   */
  private async signalRewind(
    sessionId: string,
    targetId: string,
    located: { entryId: string },
  ): Promise<PhaseFailure | { ok: true }> {
    // ── 受理后 occupancy 复查（R1-01 wave-3 修复，镜像 B16 形态）：c2 重排把 await
    // sendMessage（BeforeSend hook 链，无上界——A-02-01 登记）插到 B16 二次空闲复查与
    // 信令之间，hook 等待期内 session 转忙不被任何复查捕获：turn=generating 时信令被真
    // pi isStreaming 拒绝、回执由 busy 漂移为 nav-failed；handingOff 维置位时信令照发、
    // 树在交接编排在途窗口被回退（isOccupiedForTreeRewind 明示要拦的形态）。信令前对
    // occupancy 再复查一次（同步、无 await）：非空闲 → 撤销已受理条目（finally）+ 回
    // busy 族失败 + 零信令，「信令前最后一道」口径恢复成立。
    if (isOccupiedForTreeRewind(this.deps.getSession(sessionId))) {
      warn(`busy: occupancy turned busy after accept, sid=${sessionId}, targetId=${targetId}`)
      return { ok: false, outcome: { ok: false, error: 'busy', reason: 'session turned busy after accept (pre-signal recheck)' } }
    }

    // ── 回退信令（label 锚 = taiji:edited，持久化使重启后回退不复活）──────────────
    const outcome = await this.deps.sendSystemCommand(
      sessionId,
      `/${TAIJI_NAV_COMMAND} ${located.entryId} ${TAIJI_NAV_LABEL_EDITED}`,
      TAIJI_NAV_COMMAND,
    )
    if (outcome.kind === 'extension-missing' || outcome.kind === 'pi-reclaimed') {
      return { ok: false, outcome: { ok: false, error: outcome.kind, reason: `nav command outcome: ${outcome.kind}` } }
    }
    if (outcome.kind === 'error') {
      // prompt 传输级失败：无法确认树状态——nav-failed（信令可能已送达 pi，树状态不确定）
      warn(`nav-failed: nav command transport error, sid=${sessionId}, targetId=${targetId}, entryId=${located.entryId}, message=${outcome.message}`)
      return { ok: false, outcome: { ok: false, error: 'nav-failed', reason: 'nav command transport error' } }
    }
    return { ok: true }
  }

  /**
   * [编排阶段 3] 复核 + 盘面验证（复核前重取 pi 句柄 + verifyTreeRewind 四裁决 + 文件尾
   * label 锚）。返回 null = 复核通过（调用方继续）；返回 outcome = 失败（不确定态分支已做
   * 防御性失效）。判定序与 warn 串逐字保持原内联段。
   */
  private async verifyRewind(
    sessionId: string,
    targetId: string,
    located: { entryId: string },
    expectedParentId: string | null,
  ): Promise<EditResendOutcome | null> {
    // ── 复核（G05：回退确认只能 reply 后 get_entries 校验；通过后才放行出站）──────────
    // 复核前重取 pi 句柄（c2 附带随手修 / CW-3 P2 假阴性消除）：pi 在编排中途单独死亡时，
    // ensureActive 惰性重生后返回同一新句柄；信令前捕获的句柄对已死进程读必败，会把
    // 「已成功回退」误判为 nav-failed（假阴性回执）。ensureActive 对已附着会话是幂等读取
    //（pi 死亡时等待重生，无墙钟，ADR-0190 合规）。
    let client: IPiEngine
    try {
      client = await this.deps.ensureActive(sessionId)
    } catch (e) {
      // 重生失败：树状态不确定（信令可能已送达临终 pi）——防御性失效 + pi-reclaimed，
      // 已受理条目由 finally 撤销。
      console.error(`[edit-resend-orchestrator] verify ensureActive failed, sid=${sessionId}`, e)
      this.invalidateDerived(sessionId)
      return { ok: false, error: 'pi-reclaimed', reason: 'verify: ensureActive failed' }
    }
    // [post-signal 防御性失效] 四分支全失效（acceptance B5 裁决口径——复核不过即防御性
    // 派生态失效）：read-failed / chain-broken / parent-not-reached 为校验未能确证的不确定
    // 态；target-on-chain 虽可证「读取时刻树未回退」，失效幂等（树未回退时全量重算收敛到
    // 同态零副作用）——统一防御形态零成本，且消除「信令与复核读取之间树被并发改动」的
    // 残影窗口（append-only 文件下回退后目标不可能回到活跃链，防御取向优先于冗余规避；
    // 撤回编排的对称分支不在本枝范围，维持现状）。
    const after = await readTreeSnapshot(client)
    const verdict = verifyTreeRewind(after, located, expectedParentId)
    switch (verdict) {
      case 'ok':
        break
      case 'read-failed':
        warn(`nav-failed: post-signal get_entries read failed, sid=${sessionId}, targetId=${targetId}, entryId=${located.entryId}`)
        this.invalidateDerived(sessionId)
        return { ok: false, error: 'nav-failed', reason: 'verify: get_entries read failed' }
      case 'chain-broken':
        warn(`nav-failed: active chain broken/cyclic after rewind, sid=${sessionId}, targetId=${targetId}, entryId=${located.entryId}, expectedParentId=${expectedParentId}`)
        this.invalidateDerived(sessionId)
        return { ok: false, error: 'nav-failed', reason: 'verify: active chain broken after rewind' }
      case 'target-on-chain':
        warn(`nav-failed: target still on active path after rewind, sid=${sessionId}, targetId=${targetId}, entryId=${located.entryId}`)
        this.invalidateDerived(sessionId)
        return { ok: false, error: 'nav-failed', reason: 'verify: target still on active chain' }
      case 'parent-not-reached':
        warn(`nav-failed: expected parent not reached after rewind, sid=${sessionId}, targetId=${targetId}, entryId=${located.entryId}, expectedParentId=${expectedParentId}`)
        this.invalidateDerived(sessionId)
        return { ok: false, error: 'nav-failed', reason: 'verify: expected parent not reached' }
    }

    // ── 盘面验证（P-05-01 wave-1 修复）：session 文件尾读 label 锚——pi 同步 append 落盘
    //（_persist = appendFileSync），nav resolve 后锚应在文件尾；缺失 = 落盘失败形态（只读
    // 文件下 pi 内存树成功而文件零变更，reply edited:true 会产出「重启后回退复活」的假成功）。
    // 锚缺失按不确定态处置：防御性失效 + nav-failed，不放行出站。
    if (!this.verifyLabelAnchorPersisted(sessionId, located.entryId)) {
      warn(`nav-failed: label anchor missing from session file tail (persist failed?), sid=${sessionId}, targetId=${targetId}, entryId=${located.entryId}`)
      this.invalidateDerived(sessionId)
      return { ok: false, error: 'nav-failed', reason: 'label anchor missing from session file tail' }
    }
    return null
  }

  /**
   * [finally 段] 受理条目撤销（c2）：受理成功后、成功返回前的任何失败分支 / 异常 → 既有撤销管道
   * 取回条目（hold 仍在位时撤销——先于 endRevokeHold，撤销与释放之间无出站窗口；
   * DeliveryReclaimError 被 isUserReclaimRejection 识别为用户意图兑现，不出错误气泡，
   * CW-4 B 实证零出站）。撤销结果消费（R1-02 wave-3 部分修）：cancel 未兑现（终局记录
   * 落盘失败 → 条目 failed 留守 active 集，hold 释放后 deliverOne 续走——编排侧无出站
   * 闸可阻，根残余登记为内核 persist 失败期出站不可阻，同边界 D 族既有内核暴露面）时，
   * reply 升级为不确定族 nav-failed + 防御性失效——不再以失败点自述（如 extension-missing
   * 的「树未动」）回执，UI 按 nav-failed 重拉 history 收敛到磁盘事实，重试决策基于事实。
   * 返回 cancelNotSettled 供调用方升级判定（升级 reply 仅在 try 段无异常在途时生效——
   * R2-01 wave-4：原异常优先，撤销未兑现事实以 log 留痕随原异常上抛）。
   */
  private async reclaimAcceptedEntryInFinally(
    registry: SessionDeliveryRegistry,
    sessionId: string,
    acceptedClientUuid: string | undefined,
    succeeded: boolean,
  ): Promise<boolean> {
    let cancelNotSettled = false
    if (acceptedClientUuid !== undefined && !succeeded) {
      try {
        const cancelOutcome = await registry.cancel(sessionId, acceptedClientUuid)
        if (!cancelOutcome.cancelled) {
          warn(`accepted entry not cancelled (kernel reconcile fallback), sid=${sessionId}, id=${acceptedClientUuid}, reason=${cancelOutcome.reason ?? 'unknown'}`)
          cancelNotSettled = true
        }
      } catch (e) {
        warn(`accepted entry cancel threw (kernel reconcile fallback), sid=${sessionId}, id=${acceptedClientUuid}`, e)
        cancelNotSettled = true
      }
      if (cancelNotSettled) {
        // 防御性失效加防护（R2-01 wave-4）：本调用是 finally 段在 endRevokeHold 之前唯一
        // 的可抛语句，抛错会跳过 hold 释放（泄漏 = 该 session 后续提交永久 queued）——
        // 失效失败降级为 log 留痕，endRevokeHold 必达（try/finally 全路径释放硬契约）。
        try {
          this.invalidateDerived(sessionId)
        } catch (invalidationError) {
          warn(`defensive invalidation threw during finally (hold release proceeds), sid=${sessionId}, id=${acceptedClientUuid}`, invalidationError)
        }
      }
    }
    return cancelNotSettled
  }

  /**
   * 派生态失效 + 插件信号广播恒配对（撤回 invalidateDerived 同款）：records 全量重算路径与
   * 插件镜像重建路径消费同一「活跃路径已变更」事实。失效串沿用 'taiji:revoked'（单一失效
   * 信号串，编辑重发不另立串——现无订阅方，未来订阅方零改动）。调用点 = 复核段不确定态
   *（ensureActive 重取失败 + 复核四防御分支，含 target-on-chain——acceptance B5 防御性失效
   * 裁决口径）+ 确认点。
   */
  private invalidateDerived(sessionId: string): void {
    this.deps.invalidateDerivedState(sessionId)
    this.deps.notifyEntryInvalidation(sessionId)
  }

  /**
   * 内核 active 条目作废（撤回 cancelAllActiveEntries 同款语义）：清扫集合 = 编排入口快照
   * 内的 active 条目 id 集（P-04-04 wave-1 修复——不扫 hold 后新受理条目：它们被 revoking
   * hold 挂起出站、释放边沿按受理序先于编辑稿出站（E-06），本就无需清扫；后置读活动集会把
   * 窗口内新受理条目误作废）。逐条走既有 cancel 管道；单条失败不阻断主链（warn 留痕）。编排
   * 直调 registry.cancel 不产生 delivery.cancel reply——被作废条目的原文回填结构性不发生（
   * 编辑稿是唯一焦点，防双回填竞争）。必须在自身投递之前（cancel 步之后受理的并发条目与
   * 编辑稿在同一释放边沿按受理序出站——设计难点 1 收窄后的取舍，不破上下文隔离）。
   */
  private async cancelAllActiveEntries(
    registry: SessionDeliveryRegistry,
    sessionId: string,
    sweepEntryIds: readonly string[],
  ): Promise<void> {
    for (const id of sweepEntryIds) {
      try {
        const outcome = await registry.cancel(sessionId, id)
        if (!outcome.cancelled) {
          warn(`active entry not cancelled (delivered form leaves active path via tree rewind), sid=${sessionId}, id=${id}, reason=${outcome.reason ?? 'unknown'}`)
        }
      } catch (e) {
        warn(`active entry cancel threw (continuing), sid=${sessionId}, id=${id}`, e)
      }
    }
  }

  /**
   * 盘面验证（P-05-01 wave-1 修复）：session 文件尾读 label 锚——pi navigateTree 的
   * appendLabelChange 经 _appendEntry 同步 appendFileSync 落盘，nav resolve 后锚应在文件尾；
   * 只读文件 / 落盘失败形态下 pi 内存树成功而文件零变更（内存与文件分叉），复核对「锚是否
   * 落盘」盲会产出 edited:true 的假成功、重启后回退复活。只读文件尾（有界窗口，不全文读），
   * 找 label===taiji:edited 且 targetId===entryId 的锚行。
   *
   * 增信边界（fail-open 刻意选择）：sessionFilePath 缺席（替身装配）或读失败时跳过验证按
   * 内存复核结果放行——本验证是「锚确实落盘」的增信，不是门槛；文件不可读时无从核对，
   * 硬拒绝会把替身装配与读侧故障一律打成 nav-failed（读写权限分离：写失败形态下读恒可达，
   * 攻击形态 EACCES 只落在写侧，故读侧 fail-open 不弱化对攻击面的覆盖）。
   * 非常规文件形态例外（R1-03 wave-3；R2-02 wave-4 statSync 跟随符号链接）：路径真实
   * 文件形态非常规（FIFO / 目录占位；符号链接按链接目标判定）= 盘面结构性不可证（读它
   * 会挂起或必抛），按不确定态处置返回 false（调用方 nav-failed + 防御性失效）——与
   * 「读侧故障放行」的边界差异：故障形态不改变文件本体，常规文件下次可证；非常规形态 =
   * session 文件本体已非 pi JSONL，内存复核与磁盘分叉不可弥合。
   */
  private verifyLabelAnchorPersisted(sessionId: string, entryId: string): boolean {
    const sessionFilePath = this.deps.getSession(sessionId)?.sessionFilePath
    if (!sessionFilePath) return true
    let fd: number | undefined
    try {
      // 非常规文件前置（R1-03 wave-3 修复；R2-02 wave-4 改 statSync，与先例同口径）：
      // FIFO 无写端时 openSync('r') 本身同步永久阻塞，调用点在 runtime 主线程编排体内——
      // 阻塞整个事件循环且 revoking hold 置位（finally 未执行），该 session 后续提交全部
      // queued；目录占位 read 抛 EISDIR。statSync 跟随符号链接（镜像
      // session-model-tail-read.ts:92 先例真实形态）：链接到常规 JSONL 的 session 文件按
      // 链接目标的真实文件形态判定、照常验证；FIFO / 目录占位（含指向它们的链接）在 open
      // 之前拦下——非常规形态 = 盘面无从核对的落盘事实不可证形态，按不确定态处置（同锚
      // 缺失分支，nav-failed + 防御性失效）。
      if (!statSync(sessionFilePath).isFile()) {
        warn(`nav-failed: session file is not a regular file (fifo/dir placeholder?), sid=${sessionId}, entryId=${entryId}`)
        return false
      }
      fd = openSync(sessionFilePath, 'r')
      const { size } = fstatSync(fd)
      const windowBytes = Math.min(size, LABEL_ANCHOR_TAIL_WINDOW_BYTES)
      const buffer = Buffer.alloc(windowBytes)
      readSync(fd, buffer, 0, windowBytes, size - windowBytes)
      const lines = buffer.toString('utf-8').split('\n')
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i]?.trim()
        if (!line) continue
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          continue
        }
        const entry = parsed as Partial<{ type: unknown; label: unknown; targetId: unknown }> | null | undefined
        if (entry?.type === 'label' && entry.label === TAIJI_NAV_LABEL_EDITED && entry.targetId === entryId) return true
      }
      return false
    } catch (e) {
      // 读侧故障（文件被删 / 权限）：无从核对，按内存复核结果放行（见上方 fail-open 边界）。
      warn(`label anchor tail read failed (skip disk verification), sid=${sessionId}, entryId=${entryId}`, e)
      return true
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }
}
