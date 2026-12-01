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
 * error 臂：
 * - RevokeMessageErrorCode 六码 → handler 原样落 reply 失败臂（领域回执，六码全部发生在
 *   投递之前）；
 * - 'blocked' → BeforeSend hook 否决，handler 映射为 message_blocked error envelope（runtime
 *   已广播 message.error 错误气泡——树已回退，core 不重拉 history，保留气泡）；
 * - 'kernel-unwired'（runtime 内部标记码，不出 wire）→ sendMessage 受理后 receipt 缺席的
 *   「内核未接线」形态（组合根异常），handler 映射为 delivery_unsupported error envelope
 *   （delivery.submit handler 同款显式处理）。api.md 的 EditResendOutcome error 联合未给
 *   该形态载体，此处以内部标记码承载并在 handler 侧翻译（最小合理方向，报告已标注）。
 */
export type EditResendOutcome =
  | { ok: true; receipt: DeliverySubmitResult }
  | { ok: false; error: RevokeMessageErrorCode | 'blocked' | 'kernel-unwired' }

function warn(...args: unknown[]): void {
  console.warn('[edit-resend-orchestrator]', ...args)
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
    const registry = this.deps.registry()
    if (!registry) {
      // 组合根未接线（生产不可达——index.ts 必创建注册表）：显式抛错走 error envelope
      //（revoke 编排同款 fail-fast；六码是领域回执不含内部装配错误）
      throw new Error('delivery registry not wired (composition root) — editAndResend unavailable')
    }
    // ── 入口同步临界区（置位先行，封 check-then-act 缝隙；与撤回互斥——另一撤回/编辑在途即 busy）──
    if (!registry.beginRevokeHold(sessionId)) {
      return { ok: false, error: 'busy' }
    }
    try {
      // 空闲检查（同步、无 await——occupancy 四维；core 的 isActive 早退是第一道，本判定是权威）
      if (isOccupiedForTreeRewind(this.deps.getSession(sessionId))) {
        return { ok: false, error: 'busy' }
      }
      // workflow running 检查（临界区后第一个 await——session_tree 会终止后台 run，照搬撤回）
      if (await this.deps.hasRunningWorkflow(sessionId)) {
        return { ok: false, error: 'workflow-running' }
      }

      // ── 内核 active 条目全量 cancel（必须在自身投递之前：防回退窗口内在途 prompt 挂到新 leaf）──
      await this.cancelAllActiveEntries(registry, sessionId)

      // ── 数据范围拉活 + 定位 + 信令前校验 ────────────────────────────────────────
      let client: IPiEngine
      try {
        client = await this.deps.ensureActive(sessionId)
      } catch (e) {
        console.error(`[edit-resend-orchestrator] ensureActive failed, sid=${sessionId}`, e)
        return { ok: false, error: 'pi-reclaimed' }
      }
      const before = await readTreeSnapshot(client)
      if (!before) {
        warn(`nav-failed: pre-signal get_entries read failed, sid=${sessionId}, targetId=${targetId}`)
        return { ok: false, error: 'nav-failed' }
      }
      const located = locateTarget(before, targetId)
      if (!located) {
        return { ok: false, error: 'no-mapping' }
      }
      // 信令前校验（用 nav 前数据）：目标不在活跃链 → 拒绝 no-mapping，不发信令、不投递
      //（I1——与撤回的幂等成功分支不同：目标离开活跃链也可能是前序回退把 leaf 挪到了别处，
      // 继续投递会把编辑稿挂到无关分支；重试（reply 丢失后再点）不会双发，core 重拉 history
      // 后用户看到「编辑后的消息已发出」的事实）。
      const pre = walkActiveChain(before)
      if (!pre.ids.has(located.entryId)) {
        return { ok: false, error: 'no-mapping' }
      }
      // 顺取 expectedParentId（目标 parentId，append-only 文件中不可变——唯一取数点）
      const expectedParentId = before.byId.get(located.entryId)?.parentId ?? null

      // ── 回退信令（label 锚 = taiji:edited，持久化使重启后回退不复活）──────────────
      const outcome = await this.deps.sendSystemCommand(
        sessionId,
        `/${TAIJI_NAV_COMMAND} ${located.entryId} ${TAIJI_NAV_LABEL_EDITED}`,
        TAIJI_NAV_COMMAND,
      )
      if (outcome.kind === 'extension-missing' || outcome.kind === 'pi-reclaimed') {
        return { ok: false, error: outcome.kind }
      }
      if (outcome.kind === 'error') {
        // prompt 传输级失败：无法确认树状态——nav-failed（信令可能已送达 pi，树状态不确定）
        warn(`nav-failed: nav command transport error, sid=${sessionId}, targetId=${targetId}, entryId=${located.entryId}, message=${outcome.message}`)
        return { ok: false, error: 'nav-failed' }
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
          return { ok: false, error: 'nav-failed' }
        case 'chain-broken':
          warn(`nav-failed: active chain broken/cyclic after rewind, sid=${sessionId}, targetId=${targetId}, entryId=${located.entryId}, expectedParentId=${expectedParentId}`)
          this.invalidateDerived(sessionId)
          return { ok: false, error: 'nav-failed' }
        case 'target-on-chain':
          warn(`nav-failed: target still on active path after rewind, sid=${sessionId}, targetId=${targetId}, entryId=${located.entryId}`)
          this.invalidateDerived(sessionId)
          return { ok: false, error: 'nav-failed' }
        case 'parent-not-reached':
          warn(`nav-failed: expected parent not reached after rewind, sid=${sessionId}, targetId=${targetId}, entryId=${located.entryId}, expectedParentId=${expectedParentId}`)
          this.invalidateDerived(sessionId)
          return { ok: false, error: 'nav-failed' }
      }

      // ── 派生态失效两路（复核通过后；恒配对入口同撤回 invalidateDerived 语义）─────────
      this.invalidateDerived(sessionId)

      // ── 投递（临界区内：revoking hold 持有期内核新受理条目出站挂起到 finally 释放边沿）──
      const sent = await this.deps.sendMessage(sessionId, content, images, clientUuid)
      if (sent.blocked) {
        // hook 否决：dispatcher 已广播 message.error（错误气泡）；树已回退 + 派生态已失效，
        // handler 映射 message_blocked envelope（core 不重拉 history、保留气泡）。
        return { ok: false, error: 'blocked' }
      }
      if (!sent.receipt) {
        // 内核未接线（组合根异常形态，delivery.submit handler 同款显式处理）：受理事实不成立，
        // handler 映射 delivery_unsupported envelope。
        return { ok: false, error: 'kernel-unwired' }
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
   * 内核 active 条目全量作废（撤回 cancelAllActiveEntries 同款）：空闲前置下 active 条目
   * 必然晚于回退点提交，逐条走既有 cancel 管道；单条失败不阻断主链（warn 留痕）。编排直调
   * registry.cancel 不产生 delivery.cancel reply——被作废条目的原文回填结构性不发生（编辑稿
   * 是唯一焦点，防双回填竞争）。必须在自身投递之前（cancel 步之后受理的并发条目与编辑稿
   * 在同一释放边沿按受理序出站——设计难点 1 收窄后的取舍，不破上下文隔离）。
   */
  private async cancelAllActiveEntries(registry: SessionDeliveryRegistry, sessionId: string): Promise<void> {
    const ids = (registry.entries(sessionId)?.active ?? []).map((e) => e.id)
    for (const id of ids) {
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
}
