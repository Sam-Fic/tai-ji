/**
 * EditResendOrchestrator — 编辑重发编排：单遍顺序「树回退确认 → outbox 新记录」。
 *
 * 职责：`session.editAndResend {sessionId, targetId, content, clientUuid}` 的领域
 * 编排——把 pi 会话树回退到目标 user entry 的父节点（`__taiji_nav__ <entryId> taiji:edited`
 * 信令 + label 持久化锚），get_entries 复核确认后放行经投递内核（dispatcher.sendMessage =
 * BeforeSend hook + submitToKernel，与 delivery.submit 同一受理面）受理的编辑后文本出站，
 * 使新 prompt 成为父节点下的第一条，旧 user 与旧 assistant 离开活跃链。
 *
 * 回退确证 = 对 pi navigateTree promise + get_entries 复核的信任；无盘面尾读验证（旧的
 * 64KB 文件尾 label 锚读取 / FIFO 守卫 / stat 门全链已删——pi 同步 append 落盘是 pi 侧
 * 事实，runtime 不做盘面增信）。
 *
 * [受理后置（c2 先受理后回退退役）] 编辑稿受理（sendMessage → 内核 persist 落盘 outbox）
 * 是编排最后一步，在树回退确认与派生态失效之后：c2 为消除「nav 落盘与内核受理之间登记窗」
 * 引入的受理后 occupancy 三复查与 finally 撤销受理条目机制随之退役——受理的两个失败形态
 *（hook veto / 内核未接线）都在内核提交之前短路、零内核条目（message-dispatcher
 * runAcceptance 结构保证），finally 只剩 hold 释放。残余形态登记：受理（persist 落盘）与
 * 编排返回之间的崩溃 = 编辑稿退化为追发（树已回退、旧消息离活跃链，界面如实显示）。
 *
 * 与 RevokeOrchestrator 的分工（设计表 1 A-rt-class）：pi 树语义纯函数共享
 * session-tree-snapshot.ts，两编排各自持有临界区、reply 语义与失败码路由。差异点：
 * - 幂等语义不同：撤回对「目标不在链但在文件」回幂等成功；编辑重发改拒绝 no-mapping
 *   （目标离开活跃链也可能是前序回退把 leaf 挪到了别处，继续投递会把编辑稿挂到无关分支）。
 * - 受理在临界区内且在回退确认后：revoking hold 置位期内核新受理条目的出站挂起到 hold
 *   释放边沿（E-06），编辑稿受理后立即返回、finally 释放 hold 后按受理序出站。
 * - 信令携带 label 参数：`taiji:edited` 落 LabelEntry 持久化锚，重启后回退不复活（G06）；
 *   文件审计可区分撤回与编辑重发（E-24：生产代码无按 label 值分流的消费方）。
 * - 成功不需要 transcript 原文：reply 成功臂携带内核受理回执（DeliverySubmitResult）。
 *
 * 守卫序（失败即拒绝）：入口载荷形态守卫（进 hold 前，'content-blocked'）→ 目标 role=user
 * 校验（受理前，no-mapping）→ 链完整性预检（受理前，nav-failed）→ active 清扫（集合 =
 * 编排入口快照）→ 二次空闲复查（信令前最后一道，busy，不受理）——以上全部先于信令与树
 * 操作；复核段四裁决失败为不确定态（nav-failed + 防御性失效，不投递）。
 *
 * ADR-0190：本编排零定时器、零墙钟判定；等待全部走事件边沿（hold 释放边沿、RPC resolve）。
 */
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
import { isStaleNavigateRejection } from './nav-bridge-rejection.js'
import { toErrorMessage } from '../../utils/errors.js'

/** legacy wire targetId 的 `u-` 前缀（乐观气泡 id 词形）：剥除后按裸 uuid messageId 定位。 */
const LEGACY_CLIENT_UUID_PREFIX = 'u-'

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
  /** 派生态失效（子代理丢 cursor 全量重建；时序契约同撤回——只允许在复核通过或不确定态后触发）。 */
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
   * Host Bridge 直发端口（C1 命令式控制；生产 = ProcessManager.callPiBridge）：通道
   * READY → {ok:true,value}；未 READY → {ok:false}（走旧命令链，仅未发帧前）。已发
   * 帧后的失败 throw（明确失败，不回退重发——禁止双发）；例外 = stale command ctx
   * 拒绝（isStaleNavigateRejection，pi 侧在调用 navigateTree 之前就拒绝、零副作用）
   * ——视同未发帧回退旧命令链。
   */
  callPiBridge?(
    sessionId: string,
    method: string,
    params?: unknown,
  ): Promise<{ ok: true; value: unknown } | { ok: false }>
  /**
   * 编辑后文本的投递入口（MessageDispatcher.sendMessage = BeforeSend hook + submitToKernel，
   * 与 delivery.submit 同一受理面——hook veto / transform 对编辑稿生效，非第二提交通道）。
   * 不传 images（编辑重发链路无生产者）与 requireCommand（编辑稿不是命令，command-missing
   * 形态不可达；dispatcher 本形参保留，禁改清单）。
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
 * error 臂（reason = 失败点自述短句，reply 失败臂透传给前端 toast 原因段；信封臂 handler
 * 不消费——envelope message 已承载）：
 * - RevokeMessageErrorCode 六码 → handler 原样落 reply 失败臂（领域回执）。树回退类六码
 *   （nav-failed 族）发生在受理之前——编辑稿零受理零出站，树状态由失败点自述；
 * - 'content-blocked'（第七领域码）→ 编辑稿文本形态守卫拒绝（命令形态文本），发生在进
 *   revoking hold 之前——零受理零树操作，handler 原样落 reply 失败臂（shared reply 闭集
 *   已同步）；
 * - 'blocked' → BeforeSend hook 否决（受理阶段、树回退确认之后发生：树已回退、内核零条目，
 *   失败回执明示编辑未发出），handler 映射为 message_blocked error envelope（runtime 已
 *   广播 message.error 错误气泡；core 收敛改为重拉 + 回填 + toast——重拉会抹掉气泡，toast
 *   承载原因）；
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

/** 受理阶段产物（成功臂 = 内核受理回执）。 */
type AcceptedEditDraft =
  | { ok: true; receipt: DeliverySubmitResult }
  | PhaseFailure

function warn(...args: unknown[]): void {
  console.warn('[edit-resend-orchestrator]', ...args)
}

/**
 * 编辑稿文本形态守卫（编排入口、进 hold 之前）：content trim 后以 `/` 开头一律拒绝——
 * `/__taiji_nav__ …` 形态的编辑稿经内核 isUnmarkedEntry 判为命令裸出站、pi 当控制信号执行
 *（二次回退 / 伪造审计锚）；尾附投递标记不能中和用户文本命令（handler 忽略 tokens[2+]）。
 * 守卫只拒绝不改写用户内容，返回原因短句（reply reason 段数据源）；合法形态返回 null。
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
    // ── 编辑稿文本形态守卫：进 hold 前拒绝，零副作用 ──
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
    try {
      // 清扫集合在编排入口冻结：只扫置位时刻已 active 的条目集，不扫 hold 后新受理条目
      //（hold 挂起出站、释放边沿按受理序先于编辑稿出站——E-06，本就无需清扫；后置读活动集
      // 会把窗口内新受理条目误作废）。本编排自己的受理条目在最后一步、快照取于其前。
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

      // ── active 清扫（防回退窗口内在途 prompt 挂到新 leaf）──────────────────────────
      await this.cancelAllActiveEntries(registry, sessionId, sweepEntryIds)
      // 二次空闲复查（信令前最后一道）：入口一次性 occupancy 检查可被在途窗口绕过——清扫
      // await 窗口内卡住条目恢复出站会把 turn 置 dispatching，此时发 nav 会被真 pi
      // isStreaming 拒绝且并发条目落点分裂。occupancy 重取，非空闲 → busy 族失败，不发信令
      // 不投递（出站恢复必经 markDispatchingIfIdle 先置 turn，occupancy 是忙闲唯一权威存储）。
      if (isOccupiedForTreeRewind(this.deps.getSession(sessionId))) {
        warn(`busy: occupancy turned busy before signal, sid=${sessionId}, targetId=${targetId}`)
        return { ok: false, error: 'busy', reason: 'session turned busy before nav signal' }
      }

      // ── 回退信令（阶段体见 signalRewind）────────────────────────────────────────────
      const signalled = await this.signalRewind(sessionId, targetId, prepared.located)
      if (!signalled.ok) return signalled.outcome

      // ── 复核（G05：回退确认只能 reply 后 get_entries 校验，通过后才放行出站；阶段体见
      // verifyRewind）─────────────────────────────────────────────────────────────────
      const verifyFailure = await this.verifyRewind(sessionId, targetId, prepared.located, prepared.expectedParentId)
      if (verifyFailure) return verifyFailure

      // ── 派生态失效两路（树回退确认后；恒配对入口同撤回 invalidateDerived 语义）────────
      this.invalidateDerived(sessionId)

      // ── 受理编辑稿（单遍顺序最后一步：outbox 新记录；失败形态零内核条目，见文件头）────
      const draft = await this.acceptEditDraft(sessionId, content, clientUuid)
      if (!draft.ok) return draft.outcome
      return { ok: true, receipt: draft.receipt }
    } finally {
      // revoking hold 释放（try/finally 全路径——泄漏 = 该 session 后续提交永久 queued）。
      // 无受理条目回收：受理是最后一步，其失败形态（hook veto / 内核未接线）都在内核提交
      // 之前短路、零内核条目；受理成功即成功返回（文件头「受理后置」注）。
      registry.endRevokeHold(sessionId)
    }
  }

  /**
   * 编排入口的 active 条目 id 快照（清扫集合数据源；快照时机语义见调用点注释）。
   */
  private snapshotActiveEntryIds(registry: SessionDeliveryRegistry, sessionId: string): string[] {
    return (registry.entries(sessionId)?.active ?? []).map((e) => e.id)
  }

  /**
   * [编排阶段 1] 数据范围拉活 + 定位 + 信令前校验（只读树快照，零副作用零受理）。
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
    // [身份换源 mid-state] wire targetId 兼容 legacy `u-<uuid>` 词形（live 态乐观气泡 id，
    // renderer 两空间——与 revoke-orchestrator 同款）：locateTarget 锚定面只认裸 uuid
    // messageId（isMessageId），u- 前缀在此剥除后进定位；非 uuid 形态（pi entryId 直用）
    // 不受影响。L4 协议 messageId 换源后随 wire 词形一并退役。
    const locateId = targetId.startsWith(LEGACY_CLIENT_UUID_PREFIX) ? targetId.slice(LEGACY_CLIENT_UUID_PREFIX.length) : targetId
    const located = locateTarget(before, locateId)
    if (!located) {
      return { ok: false, outcome: { ok: false, error: 'no-mapping', reason: 'target not found in session file' } }
    }
    // 目标 role=user 校验（先于任何树操作）：pi navigateTree 对非 user 目标走 else 分支把
    // leaf 移到目标自身（含）并追加锚落盘，编排复核后才报 nav-failed——失败回执带持久化
    // 副作用。编辑目标恒为 user 消息 entry，非 user 目标信令前拒绝 no-mapping（零信令零树
    // 操作）。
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
    // 链完整性预检：活跃链断裂（环 / parentId 悬空）时回退落点不可信——信令前拒绝
    // nav-failed 且零树操作（原形态依赖 pi 抛 Entry not found 兜底，或更恶劣：回退已落盘后
    // 复核 chain-broken 回失败回执 + 树已改动、重试 no-mapping 卡死）。
    if (!pre.complete) {
      warn(`nav-failed: pre-signal active chain broken/cyclic, sid=${sessionId}, targetId=${targetId}, entryId=${located.entryId}`)
      return { ok: false, outcome: { ok: false, error: 'nav-failed', reason: 'active chain broken pre-signal' } }
    }
    // 顺取 expectedParentId（目标 parentId，append-only 文件中不可变——唯一取数点）
    const expectedParentId = targetEntry.parentId ?? null
    return { ok: true, located, expectedParentId }
  }

  /**
   * 内核 active 条目作废（撤回侧同语义；清扫集合 = 编排入口快照内的 active 条目 id 集——
   * 不扫 hold 后新受理条目：它们被 revoking hold 挂起出站、释放边沿按受理序先于编辑稿出站
   *（E-06），本就无需清扫；后置读活动集会把窗口内新受理条目误作废）。逐条走既有 cancel
   * 管道；单条失败不阻断主链（warn 留痕）。编排直调 registry.cancel 不产生 delivery.cancel
   * reply——被作废条目的原文回填结构性不发生（编辑稿是唯一焦点，防双回填竞争）。必须在
   * 回退信令之前（cancel 步之后受理的并发条目与编辑稿在同一释放边沿按受理序出站——设计
   * 难点 1 收窄后的取舍，不破上下文隔离）。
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
   * [编排阶段 2] 回退信令（label 锚 = taiji:edited，持久化使重启后回退不复活）。
   */
  private async signalRewind(
    sessionId: string,
    targetId: string,
    located: { entryId: string },
  ): Promise<PhaseFailure | { ok: true }> {
    // Host Bridge 直发（C1 命令式控制）：通道 READY → session.navigate_tree 反向方法
    //（pi 侧 handler 直调 navigateTree，返回 {cancelled}——树状态由阶段 3 复核兜底）；
    // 未 READY（{ok:false}）→ 旧命令链（仅未发帧前）；stale command ctx 拒绝（session
    // 替换后 pi 侧在调用 navigateTree 之前就拒绝，零副作用）同走旧命令链；其余已发帧后
    // 失败 throw = 明确失败（nav-failed，不回退重发——禁止双发）。
    if (this.deps.callPiBridge !== undefined) {
      try {
        const bridged = await this.deps.callPiBridge(sessionId, 'session.navigate_tree', {
          entryId: located.entryId,
          label: TAIJI_NAV_LABEL_EDITED,
        })
        if (bridged.ok) return { ok: true }
      } catch (e) {
        if (!isStaleNavigateRejection(e)) {
          warn(`nav-failed: bridge navigate_tree failed (post-send failure, no fallback), sid=${sessionId}, entryId=${located.entryId}, message=${toErrorMessage(e)}`)
          return { ok: false, outcome: { ok: false, error: 'nav-failed', reason: 'nav bridge call failed' } }
        }
        warn(`nav fallback: bridge navigate_tree rejected stale command ctx (no side effect), sid=${sessionId}, entryId=${located.entryId}`)
      }
    }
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
   * [编排阶段 3] 复核（复核前重取 pi 句柄 + verifyTreeRewind 四裁决）。返回 null = 复核
   * 通过（调用方继续）；返回 outcome = 失败（不确定态分支已做防御性失效）。
   */
  private async verifyRewind(
    sessionId: string,
    targetId: string,
    located: { entryId: string },
    expectedParentId: string | null,
  ): Promise<EditResendOutcome | null> {
    // 复核前重取 pi 句柄：pi 在编排中途单独死亡时，ensureActive 惰性重生后返回同一新句柄；
    // 信令前捕获的句柄对已死进程读必败，会把「已成功回退」误判为 nav-failed（假阴性回执）。
    // ensureActive 对已附着会话是幂等读取（pi 死亡时等待重生，无墙钟，ADR-0190 合规）。
    let client: IPiEngine
    try {
      client = await this.deps.ensureActive(sessionId)
    } catch (e) {
      // 重生失败：树状态不确定（信令可能已送达临终 pi）——防御性失效 + pi-reclaimed。
      console.error(`[edit-resend-orchestrator] verify ensureActive failed, sid=${sessionId}`, e)
      this.invalidateDerived(sessionId)
      return { ok: false, error: 'pi-reclaimed', reason: 'verify: ensureActive failed' }
    }
    // [post-signal 防御性失效] 四分支全失效（裁决口径——复核不过即防御性派生态失效）：
    // read-failed / chain-broken / parent-not-reached 为校验未能确证的不确定态；
    // target-on-chain 虽可证「读取时刻树未回退」，失效幂等（树未回退时全量重算收敛到同态
    // 零副作用）——统一防御形态零成本，且消除「信令与复核读取之间树被并发改动」的残影
    // 窗口（append-only 文件下回退后目标不可能回到活跃链，防御取向优先于冗余规避；撤回
    // 编排的对称分支维持其「target-on-chain 刻意不失效」现状）。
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
    return null
  }

  /**
   * [编排阶段 4] 受理编辑稿（单遍顺序最后一步：outbox 新记录）。dispatcher.sendMessage =
   * BeforeSend hook + submitToKernel：hook 否决 / 内核未接线都在内核提交之前短路（受理事实
   * 不成立、零内核条目）；受理成功即 persistBeforeAccept 同步落盘 outbox 子代理（内核受理
   * 即耐久），出站被 revoking hold 挂起到 finally 释放边沿后按受理序出站。
   */
  private async acceptEditDraft(
    sessionId: string,
    content: string,
    clientUuid: string,
  ): Promise<AcceptedEditDraft> {
    const sent = await this.deps.sendMessage(sessionId, content, undefined, clientUuid)
    if (sent.blocked) {
      // hook 否决：dispatcher 已广播 message.error（错误气泡）；受理事实不成立（hook 在
      // 内核提交之前短路），内核零条目，handler 映射 message_blocked envelope。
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
   * 派生态失效 + 插件信号广播恒配对（撤回 invalidateDerived 同款）：子代理全量重算路径与
   * 插件镜像重建路径消费同一「活跃路径已变更」事实。失效串沿用 'taiji:revoked'（单一失效
   * 信号串，编辑重发不另立串——现无订阅方，未来订阅方零改动）。调用点 = 复核段不确定态
   *（ensureActive 重取失败 + 复核四防御分支，含 target-on-chain——防御性失效裁决口径）+
   * 确认点。
   */
  private invalidateDerived(sessionId: string): void {
    this.deps.invalidateDerivedState(sessionId)
    this.deps.notifyEntryInvalidation(sessionId)
  }
}
