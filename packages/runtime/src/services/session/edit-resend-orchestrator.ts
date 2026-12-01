/**
 * EditResendOrchestrator — 编辑重发编排（edit-resend 设计「选定方案实现要点 1」的落点，
 * 表 2 F1：单 RPC、revoking hold 临界区内完成「定位 → 信令前校验 → 树回退 → 复核 →
 * 派生态失效 → 投递」）。
 *
 * 职责：`session.editAndResend {sessionId, targetId, content, clientUuid, images?}` 的领域
 * 编排——把 pi 会话树回退到目标 user entry 的父节点（`__taiji_nav__ <entryId> taiji:edited`
 * 信令 + label 持久化锚），复核通过后经投递内核（dispatcher.sendMessage = BeforeSend hook
 * + submitToKernel，与 delivery.submit 同一受理面）投递编辑后文本，使新 prompt 成为父节点
 * 下的第一条，旧 user 与旧 assistant 离开活跃链（模型上下文不再含旧消息，G01/G03/G04）。
 *
 * 与 RevokeOrchestrator 的分工（设计表 1 A-rt-class）：pi 树语义纯函数共享
 * session-tree-snapshot.ts，两编排各自持有临界区、reply 语义与失败码路由。差异点：
 * - 幂等语义不同：撤回对「目标不在链但在文件」回幂等成功；编辑重发改拒绝 no-mapping
 *   （设计表 5 I1——目标离开活跃链也可能是前序回退把 leaf 挪到了别处，继续投递会把编辑稿
 *   挂到无关分支）。
 * - 投递在临界区内：revoking hold 置位期内核新受理条目的出站挂起到 hold 释放边沿（E-06），
 *   「编辑稿是回退后新 leaf 上的第一条」对 cancel 步之后无并发受理成立（设计难点 1 收窄
 *   后的取舍：cancel 后受理的并发条目按受理序先于编辑稿出站，不破上下文隔离）。
 * - 信令携带 label 参数：`taiji:edited` 落 LabelEntry 持久化锚，重启后回退不复活（G06）；
 *   文件审计可区分撤回与编辑重发（E-24：生产代码无按 label 值分流的消费方）。
 * - 成功不需要 transcript 原文：reply 成功臂携带内核受理回执（DeliverySubmitResult）。
 *
 * wave-1 修复的守卫序（失败即拒绝，全部先于树操作与投递）：入口载荷形态守卫（进 hold 前，
 * 'content-blocked'）→ 目标 role=user 校验（信令前，no-mapping）→ 链完整性预检（信令前，
 * nav-failed）→ active 清扫（集合 = 编排入口快照，不扫 hold 后新受理）→ 信令前二次空闲复查
 *（busy，不发信令）→ 复核后盘面验证（文件尾 label 锚，nav-failed）。
 *
 * ADR-0190：本编排零定时器、零墙钟判定；等待全部走事件边沿（hold 释放边沿、RPC resolve）。
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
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
 * 锚行与其后少量并发追加；64KB 对 JSONL 行宽（消息行可含富文本）留足余量且不全文读。 */
const LABEL_ANCHOR_TAIL_WINDOW_BYTES = 64 * 1024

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
   * 不传 requireCommand（编辑稿不是命令，command-missing 形态不可达）。
   */
  sendMessage(
    sessionId: string,
    content: string,
    images?: Array<{ data: string; mimeType: string }>,
    clientUuid?: string,
    requireCommand?: string,
  ): Promise<{ blocked: boolean; rejected?: boolean; receipt?: DeliverySubmitResult; reason?: SendPromptReason }>
}

/**
 * 编排终态。ok 臂携带内核受理回执（handler 映射为 reply 成功臂 submit + segments 登记）。
 * error 臂（reason = 失败点自述短句，P-05-04 wave-1 修复：reply 失败臂透传给前端 toast
 * 原因段；信封臂 handler 不消费——envelope message 已承载）：
 * - RevokeMessageErrorCode 六码 → handler 原样落 reply 失败臂（领域回执，六码全部发生在
 *   投递之前）；
 * - 'content-blocked'（P-04-01 / P-06-02 wave-1 修复新增的第七领域码）→ 编辑稿载荷形态守卫
 *   拒绝（命令形态文本 / images 非法形态），发生在进 revoking hold 之前——零树操作零投递，
 *   handler 原样落 reply 失败臂（shared reply 闭集已同步）；
 * - 'blocked' → BeforeSend hook 否决，handler 映射为 message_blocked error envelope（runtime
 *   已广播 message.error 错误气泡——树已回退，core 不重拉 history，保留气泡）；
 * - 'kernel-unwired'（runtime 内部标记码，不出 wire）→ sendMessage 受理后 receipt 缺席的
 *   「内核未接线」形态（组合根异常），handler 映射为 delivery_unsupported error envelope
 *   （delivery.submit handler 同款显式处理）。api.md 的 EditResendOutcome error 联合未给
 *   该形态载体，此处以内部标记码承载并在 handler 侧翻译（最小合理方向，报告已标注）。
 */
export type EditResendOutcome =
  | { ok: true; receipt: DeliverySubmitResult }
  | { ok: false; error: RevokeMessageErrorCode | 'content-blocked' | 'blocked' | 'kernel-unwired'; reason: string }

function warn(...args: unknown[]): void {
  console.warn('[edit-resend-orchestrator]', ...args)
}

/**
 * 编辑稿载荷形态守卫（P-04-01 / P-04-05 / P-06-02 wave-1 修复，编排入口、进 hold 之前）：
 * - content trim 后以 `/` 开头一律拒绝——`/__taiji_nav__ …` 形态的编辑稿经内核 isUnmarkedEntry
 *   判为命令裸出站、pi 当控制信号执行（二次回退 / 伪造审计锚 / G01 失守）；尾附投递标记不能
 *   中和用户文本命令（handler 忽略 tokens[2+]）。
 * - images 形态非法（非数组 / 元素缺 data 或 mimeType 非字符串）拒绝——畸形形态经内核原样
 *   进 payload、真 pi _normalizePromptImages 抛 TypeError，失败发生在树回退之后（稿未进树、
 *   草稿不回填的恶劣形态），收口 = 受理前拒绝。
 * 守卫只拒绝不改写用户内容，返回原因短句（P-05-04 reason 段数据源）；合法形态返回 null。
 */
function contentFormRejectionReason(
  content: string,
  images: Array<{ data: string; mimeType: string }> | undefined,
): string | null {
  if (content.trim().startsWith('/')) {
    return 'edited text starts with "/" (command form rejected)'
  }
  if (images !== undefined) {
    if (!Array.isArray(images)) return 'images payload is not an array'
    for (const img of images) {
      const shape = img as Partial<{ data: unknown; mimeType: unknown }> | null | undefined
      if (!shape || typeof shape.data !== 'string' || shape.data === '' || typeof shape.mimeType !== 'string' || shape.mimeType === '') {
        return 'images payload element malformed (data/mimeType strings required)'
      }
    }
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
    images?: Array<{ data: string; mimeType: string }>,
  ): Promise<EditResendOutcome> {
    // ── 编辑稿载荷形态守卫（P-04-01 / P-06-02 wave-1 修复）：进 hold 前拒绝，零副作用 ──
    const formRejection = contentFormRejectionReason(content, images)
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
      // 清扫集合在编排入口冻结（P-04-04 wave-1 修复）：只扫置位时刻已 active 的条目集，
      // 不扫 hold 后新受理条目（hold 挂起出站、释放边沿按受理序先于编辑稿出站——E-06，
      // 本就无需清扫；后置读活动集会把窗口内新受理条目误作废）。
      const sweepEntryIds = (registry.entries(sessionId)?.active ?? []).map((e) => e.id)
      // 空闲检查（同步、无 await——occupancy 四维；core 的 isActive 早退是第一道，本判定是权威）
      if (isOccupiedForTreeRewind(this.deps.getSession(sessionId))) {
        return { ok: false, error: 'busy', reason: 'session busy (occupancy)' }
      }
      // workflow running 检查（临界区后第一个 await——session_tree 会终止后台 run，照搬撤回）
      if (await this.deps.hasRunningWorkflow(sessionId)) {
        return { ok: false, error: 'workflow-running', reason: 'session has a running workflow' }
      }

      // ── 数据范围拉活 + 定位 + 信令前校验 ────────────────────────────────────────
      let client: IPiEngine
      try {
        client = await this.deps.ensureActive(sessionId)
      } catch (e) {
        console.error(`[edit-resend-orchestrator] ensureActive failed, sid=${sessionId}`, e)
        return { ok: false, error: 'pi-reclaimed', reason: 'ensureActive failed' }
      }
      const before = await readTreeSnapshot(client)
      if (!before) {
        warn(`nav-failed: pre-signal get_entries read failed, sid=${sessionId}, targetId=${targetId}`)
        return { ok: false, error: 'nav-failed', reason: 'pre-signal get_entries read failed' }
      }
      const located = locateTarget(before, targetId)
      if (!located) {
        return { ok: false, error: 'no-mapping', reason: 'target not found in session file' }
      }
      // 目标 role=user 校验（P-07-2 / P-04-03 / A-01-06 wave-1 修复，先于任何树操作）：
      // pi navigateTree 对非 user 目标走 else 分支把 leaf 移到目标自身（含）并追加锚落盘，
      // 编排复核后才报 nav-failed——失败回执带持久化副作用。编辑目标恒为 user 消息 entry，
      // 非 user 目标信令前拒绝 no-mapping（零信令零树操作）。
      const targetEntry = before.byId.get(located.entryId)
      if (!targetEntry || targetEntry.type !== 'message' || targetEntry.message?.role !== 'user') {
        warn(`no-mapping: edit target is not a user message entry, sid=${sessionId}, targetId=${targetId}, entryId=${located.entryId}`)
        return { ok: false, error: 'no-mapping', reason: 'edit target is not a user message entry' }
      }
      // 信令前校验（用 nav 前数据）：目标不在活跃链 → 拒绝 no-mapping，不发信令、不投递
      //（I1——与撤回的幂等成功分支不同：目标离开活跃链也可能是前序回退把 leaf 挪到了别处，
      // 继续投递会把编辑稿挂到无关分支；重试（reply 丢失后再点）不会双发，core 重拉 history
      // 后用户看到「编辑后的消息已发出」的事实）。
      const pre = walkActiveChain(before)
      if (!pre.ids.has(located.entryId)) {
        return { ok: false, error: 'no-mapping', reason: 'target not on active chain' }
      }
      // 链完整性预检（P-05-02 / P-05-03 wave-1 修复）：活跃链断裂（环 / parentId 悬空）时
      // 回退落点不可信——信令前拒绝 nav-failed 且零树操作（原形态依赖 pi 抛 Entry not found
      // 兜底，或更恶劣：回退已落盘后复核 chain-broken 回失败回执 + 树已改动、重试 no-mapping
      // 卡死）。
      if (!pre.complete) {
        warn(`nav-failed: pre-signal active chain broken/cyclic, sid=${sessionId}, targetId=${targetId}, entryId=${located.entryId}`)
        return { ok: false, error: 'nav-failed', reason: 'active chain broken pre-signal' }
      }
      // 顺取 expectedParentId（目标 parentId，append-only 文件中不可变——唯一取数点）
      const expectedParentId = targetEntry.parentId ?? null

      // ── 内核 active 条目清扫（P-04-04 wave-1 修复：集合 = 编排入口快照内的 active id 集）──
      // 必须在自身投递之前（防回退窗口内在途 prompt 挂到新 leaf）；置于信令前校验之后 =
      // 「失败即拒绝」——前置拒绝（no-mapping / nav-failed / busy）不产生清扫副作用，不误作废
      // 窗口内其他编排刚受理的条目（如前继编辑稿出站前的静默作废窗）。
      await this.cancelAllActiveEntries(registry, sessionId, sweepEntryIds)
      // 二次空闲复查（A-01-01 wave-1 修复，信令前最后一道）：入口一次性 occupancy 检查可被
      // 在途窗口绕过——被 cancel 判定的卡住条目在信令前恢复出站会把 turn 置 dispatching，
      // 此时发 nav 会被真 pi isStreaming 拒绝且并发条目落点分裂。occupancy / active 重取，
      // 非空闲 → 释放 hold 回 busy 族失败，不发信令不投递（active 重取的语义由 occupancy
      // 承载：出站恢复必经 markDispatchingIfIdle 先置 turn，occupancy 是忙闲唯一权威存储）。
      if (isOccupiedForTreeRewind(this.deps.getSession(sessionId))) {
        warn(`busy: occupancy turned busy before nav signal, sid=${sessionId}, targetId=${targetId}`)
        return { ok: false, error: 'busy', reason: 'session turned busy before nav signal' }
      }

      // ── 回退信令（label 锚 = taiji:edited，持久化使重启后回退不复活）──────────────
      const outcome = await this.deps.sendSystemCommand(
        sessionId,
        `/${TAIJI_NAV_COMMAND} ${located.entryId} ${TAIJI_NAV_LABEL_EDITED}`,
        TAIJI_NAV_COMMAND,
      )
      if (outcome.kind === 'extension-missing' || outcome.kind === 'pi-reclaimed') {
        return { ok: false, error: outcome.kind, reason: `nav command outcome: ${outcome.kind}` }
      }
      if (outcome.kind === 'error') {
        // prompt 传输级失败：无法确认树状态——nav-failed（信令可能已送达 pi，树状态不确定）
        warn(`nav-failed: nav command transport error, sid=${sessionId}, targetId=${targetId}, entryId=${located.entryId}, message=${outcome.message}`)
        return { ok: false, error: 'nav-failed', reason: 'nav command transport error' }
      }

      // ── 复核（G05：回退确认只能 reply 后 get_entries 校验；通过后才投递）────────────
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
      // 锚缺失按不确定态处置：防御性失效 + nav-failed，不投递。
      if (!this.verifyLabelAnchorPersisted(sessionId, located.entryId)) {
        warn(`nav-failed: label anchor missing from session file tail (persist failed?), sid=${sessionId}, targetId=${targetId}, entryId=${located.entryId}`)
        this.invalidateDerived(sessionId)
        return { ok: false, error: 'nav-failed', reason: 'label anchor missing from session file tail' }
      }

      // ── 派生态失效两路（复核通过后；恒配对入口同撤回 invalidateDerived 语义）─────────
      this.invalidateDerived(sessionId)

      // ── 投递（临界区内：revoking hold 持有期内核新受理条目出站挂起到 finally 释放边沿）──
      const sent = await this.deps.sendMessage(sessionId, content, images, clientUuid)
      if (sent.blocked) {
        // hook 否决：dispatcher 已广播 message.error（错误气泡）；树已回退 + 派生态已失效，
        // handler 映射 message_blocked envelope（core 不重拉 history、保留气泡）。
        return { ok: false, error: 'blocked', reason: 'blocked by plugin hook' }
      }
      if (!sent.receipt) {
        // 内核未接线（组合根异常形态，delivery.submit handler 同款显式处理）：受理事实不成立，
        // handler 映射 delivery_unsupported envelope。
        return { ok: false, error: 'kernel-unwired', reason: 'delivery registry unwired' }
      }
      return { ok: true, receipt: sent.receipt }
    } finally {
      // ── revoking hold 释放（try/finally 全路径——泄漏 = 该 session 后续提交永久 queued）──
      registry.endRevokeHold(sessionId)
    }
  }

  /**
   * 派生态失效 + 插件信号广播恒配对（撤回 invalidateDerived 同款）：records 全量重算路径与
   * 插件镜像重建路径消费同一「活跃路径已变更」事实。失效串沿用 'taiji:revoked'（单一失效
   * 信号串，编辑重发不另立串——现无订阅方，未来订阅方零改动）。调用点 = 复核四防御分支
   *（含 target-on-chain——acceptance B5 防御性失效裁决口径）+ 确认点。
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
   */
  private verifyLabelAnchorPersisted(sessionId: string, entryId: string): boolean {
    const sessionFilePath = this.deps.getSession(sessionId)?.sessionFilePath
    if (!sessionFilePath) return true
    let fd: number | undefined
    try {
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
