/**
 * RevokeOrchestrator — 消息撤回编排（message-revoke 设计 §3.3 D2 的 runtime 落点）。
 *
 * 职责：`session.revokeMessage {sessionId, targetId}` 的领域编排——入口同步临界区（置位
 * revoking + 空闲/互斥检查）→ 定位 entryId（targetId 双形态分派）→ 信令前校验（幂等判定 +
 * 顺取 expectedParentId）→ sendSystemCommand 触发 pi navigateTree + prompt resolve 后
 * get_entries 复核一次 → 派生态失效（校验通过后，时序契约见 acquireTargetContext 的派生态
 * 失效时序注释）→ reply（D2 ⑥/D7/D8）。
 *
 * [与 registry 收回逻辑合流（消息域两态内核）] 编排不再做逐条 cancel 收回（旧 D4 全量清扫
 * 已删——registry 单条撤销通道（delivery.cancel / message_manage pending revoke）的语义
 * 已是「删 pending + 尽力 clear_queue」，编排层再逐条重复同一管道属双写）。条目处置归位：
 * 已 delivered 条目随树回退离开活跃路径（append-only 文件原行仍在，仅离链，无需收回）；
 * 排队（pending）条目的撤销归 registry 单条撤销通道按需显式发起，撤销编排不再代清扫。
 *
 * 树语义纯函数（readTreeSnapshot / walkActiveChain / locateTarget / 空闲判定 / 复核三判定）
 * 已搬至共享模块 session-tree-snapshot.ts（edit-resend 设计表 1 A-rt-class：两个编排各持
 * 临界区与失败码路由，只共享纯函数），本文件 import 消费——行为逐字节不变。
 *
 * 关键契约（注释锚三处——hold 释放 / 末尾锚 / entry.id 集合谓词，见各 inline 注释）：
 * - revoking hold 的置位在编排最前（入口同步临界区内）、释放 = try/finally 全路径；
 * - ③ b 裸标记通道锚定 entry 文本**末尾位置**命中（恒尾附构造）；
 * - ⑤ 校验谓词按回溯链 **entry.id 集合**判定，禁字符串包含判法。
 *
 * 依赖经构造注入（窄接口）：投递内核注册表经 deps.registry（getter 形态——组合根装配序
 * 下注册表晚于编排构造，对齐 SessionDeliveryDeps.getMessageBus 同款晚期读取）；
 * 撤回信号广播路径经 deps.notifyEntryInvalidation（MessageDispatcher.submitToKernel
 * 构造注入收编同款，[MF-1-7] 原进程内活动槽 activeRevocationSignalNotifier 已删除）。
 */
import { TAIJI_NAV_COMMAND } from '@taiji/shared'
import type { SessionRevokeMessageReply } from '@taiji/shared'
import type { IPiEngine } from '../ports/pi-engine.js'
import {
  locateTarget,
  readTreeSnapshot,
  verifyTreeRewind,
  walkActiveChain,
  isOccupiedForTreeRewind,
} from './session-tree-snapshot.js'
import type { IManagedSessionView } from './types.js'
import type { SessionDeliveryRegistry } from './session-delivery-registry.js'
import type { SystemCommandOutcome } from './message-dispatcher.js'
import { isStaleNavigateRejection } from './nav-bridge-rejection.js'
import { toErrorMessage } from '../../utils/errors.js'

/**
 * 撤回失效信号的 customType（双侧同构字面量，域字符串自由域、零 RPC 契约变更）：
 * 与 host-internals navigateTree 的 LabelEntry label 'taiji:revoked'、scheduler-manager 插件
 * 订阅串三侧同串。组合根经 deps.notifyEntryInvalidation 注入的回调把它转
 * pluginService.notifyEntryInvalidation(sessionId, 本串) 广播给插件 Worker。
 * 本常量不搬入 session-tree-snapshot.ts：check-cross-process-literals.mjs 把本串钉死在
 * 本文件与 host-commands.ts 双文件（E-24），抽纯函数时字面量生产点保持原位。
 */
export const REVOKED_SIGNAL_CUSTOM_TYPE = 'taiji:revoked'

/** legacy wire targetId 的 `u-` 前缀（乐观气泡 id 词形）：剥除后按裸 uuid messageId 定位。 */
const LEGACY_CLIENT_UUID_PREFIX = 'u-'

/** 编排依赖（窄注入，测试可 mock；组合根在 session-service 装配）。 */
export interface RevokeOrchestratorDeps {
  /** occupancy 空闲检查数据源（①——四维 turn/compacting/bash/handingOff 的权威派生视图）。 */
  getSession(sessionId: string): IManagedSessionView | undefined
  /** pi 拉活（④ 数据范围 + ⑤ 信令前置交接共用；失败回 pi-reclaimed——D1/A10 无感拉活）。 */
  ensureActive(sessionId: string): Promise<IPiEngine>
  /**
   * workflow running 检查（①——D2 待验证② 落点核实结论：subagent-workflow 内存态在
   * pi 进程内不可同步达，runtime 侧唯一权威通道 = 磁盘 JSONL 扫描（W17 workflow-record
   * entry，run 启动冷路径立即落盘）。异步通道 → 临界区后第一个 await；安全性不依赖
   * 归属——置位先行已封 check-then-act 缝隙，「无 await」只是 occupancy 检查与置位
   * 同段的二层加固（设计 D2 ①原文）。
   */
  hasRunningWorkflow(sessionId: string): Promise<boolean>
  /**
   * 派生态失效（⑤ 树回退校验通过后——注入窄接口：plan-state 等未来状态派生视图失效。
   * 组合根以 no-op 占位实现，U6d 接线点——SessionRecords 丢 cursor 强制全量重建；U6d
   * committed 后替换为真实调用，主 agent 核销该接线点）。调用时点契约：失效经
   * SessionRecords 同步触发 fire-and-forget 全量重算，重算消费调用时点的树快照——
   * 必须后置到树回退确认之后，信令前触发是无效失效（重建消费撤回前数据，时序推导见
   * acquireTargetContext 的派生态失效时序注释）。
   */
  invalidateDerivedState(sessionId: string): void
  /**
   * 撤回信号广播路径（[MF-1-7] 窄注入，取代原 activeRevocationSignalNotifier 活动槽）：
   * 树回退确认后转 pluginService.notifyEntryInvalidation(sid, REVOKED_SIGNAL_CUSTOM_TYPE)。
   * 未接线（存量测试构造 / 无插件子系统的装配）时由注入方自降级 no-op。
   */
  notifyEntryInvalidation(sessionId: string): void
  /**
   * 投递内核注册表读取（[MF-1-7] 窄注入，getter 形态——组合根装配序下注册表晚于编排
   * 构造；getter 延迟解析，getter 形态对齐 SessionDeliveryDeps.getMessageBus）。
   * undefined = 组合根未接线 → revokeMessage 显式抛错（fail-fast 语义保持）。
   */
  registry(): SessionDeliveryRegistry | undefined
  /**
   * Host Bridge 直发端口（C1 命令式控制；缺席 → {ok:false} 走旧命令链）。
   * 拒绝形态分流：stale command ctx（isStaleNavigateRejection，副作用前拒绝）视同未发帧
   * 回退旧命令链；其余 throw 为已发帧后失败，明确失败 nav-failed 不回退（禁止双发）。
   */
  callPiBridge?(
    sessionId: string,
    method: string,
    params?: unknown,
  ): Promise<{ ok: true; value: unknown } | { ok: false }>
  /** 系统信令入口（⑤——MessageDispatcher.sendSystemCommand，不经 hook / 不经内核）。 */
  sendSystemCommand(
    sessionId: string,
    commandLine: string,
    requireCommand: string,
  ): Promise<SystemCommandOutcome>
}

export class RevokeOrchestrator {
  constructor(private readonly deps: RevokeOrchestratorDeps) {}

  async revokeMessage(sessionId: string, targetId: string): Promise<SessionRevokeMessageReply> {
    const registry = this.deps.registry()
    if (!registry) {
      // 组合根未接线（生产不可达——index.ts 必创建注册表）：显式失败走 error envelope，
      // 不静默降级（「失败要出声」；D8 六码是领域回执不含内部装配错误）
      throw new Error('delivery registry not wired (composition root) — revoke unavailable')
    }
    // ── ① 入口同步临界区（置位先行，封 check-then-act 缝隙）───────────────────────
    // 互斥自检排除自身 = 置位返回值：并发第二撤回在此被挡（回 busy），第一撤回的后续
    // 步骤不会被自身 hold 干扰（sendSystemCommand 不经内核，不受 revoking hold 影响）。
    if (!registry.beginRevokeHold(sessionId)) {
      return { sessionId, revoked: false, error: 'busy' }
    }
    try {
      // ① 空闲检查（同步、无 await——occupancy 四维 turn/compacting/bash/handingOff）
      if (isOccupiedForTreeRewind(this.deps.getSession(sessionId))) {
        return { sessionId, revoked: false, error: 'busy' }
      }
      // ① workflow running 检查（临界区后第一个 await——落点见 deps.hasRunningWorkflow 注释）
      if (await this.deps.hasRunningWorkflow(sessionId)) {
        return { sessionId, revoked: false, error: 'workflow-running' }
      }

      // ── 数据范围拉活 + ③ 定位 + ④ 信令前校验（含全部前置终态分支）────────────────
      const prelude = await this.acquireTargetContext(sessionId, targetId)
      if (!('client' in prelude)) return prelude // 前置终态（busy 码族 / no-mapping / 幂等 revoked）
      const { client, located, expectedParentId } = prelude

      // ── ⑤ 信令 + prompt resolve 后校验 ──────────────────────────────────────────
      // Host Bridge 直发（C1 命令式控制，与 edit-resend signalRewind 同款）：READY →
      // session.navigate_tree（label 缺省 taiji:revoked 由 pi handler 闭集缺省承担）；
      // {ok:false} → 旧命令链（仅未发帧前）；stale command ctx 拒绝（session 替换后
      // pi 侧在调用 navigateTree 之前就拒绝，零副作用）同走旧命令链；其余已发帧后失败
      // throw = nav-failed 不回退（禁止双发）。
      let outcome: SystemCommandOutcome
      if (this.deps.callPiBridge !== undefined) {
        let bridged: { ok: true; value: unknown } | { ok: false } | undefined
        try {
          bridged = await this.deps.callPiBridge(sessionId, 'session.navigate_tree', {
            entryId: located.entryId,
          })
        } catch (e) {
          if (!isStaleNavigateRejection(e)) {
            warn(`nav-failed: bridge navigate_tree failed (post-send failure, no fallback), sid=${sessionId}, entryId=${located.entryId}, message=${toErrorMessage(e)}`)
            return { sessionId, revoked: false, error: 'nav-failed' }
          }
          warn(`nav fallback: bridge navigate_tree rejected stale command ctx (no side effect), sid=${sessionId}, entryId=${located.entryId}`)
        }
        outcome = bridged?.ok === true ? { kind: 'sent' } : await this.deps.sendSystemCommand(
          sessionId,
          `/${TAIJI_NAV_COMMAND} ${located.entryId}`,
          TAIJI_NAV_COMMAND,
        )
      } else {
        outcome = await this.deps.sendSystemCommand(
          sessionId,
          `/${TAIJI_NAV_COMMAND} ${located.entryId}`,
          TAIJI_NAV_COMMAND,
        )
      }
      if (outcome.kind === 'extension-missing' || outcome.kind === 'pi-reclaimed') {
        return { sessionId, revoked: false, error: outcome.kind }
      }
      if (outcome.kind === 'error') {
        // prompt 传输级失败：无法确认树状态——nav-failed（重试安全：④ 幂等判定兜住）
        warn(`nav-failed: nav command transport error, sid=${sessionId}, targetId=${targetId}, entryId=${located.entryId}, message=${outcome.message}`)
        return { sessionId, revoked: false, error: 'nav-failed' }
      }
      // [post-signal 防御性失效] 下方三个 nav-failed 分支（校验读失败 / 活跃链断裂 /
      // parentReached 不过）的共同前提：nav 信令已送达 pi（sendSystemCommand 已 resolve），
      // 树可能已实际回退而校验未能确证——三处均补派生态失效。失效幂等：树未回退时全量
      // 重算消费未变树，收敛到同态零副作用；已回退时立即按撤回后树清残影，不等用户重试
      // （重试前存在残影窗口）。与⑤′的差别 = 时机证据强度：⑤′是树回退确证后的失效，
      // 此处是不确定态的防御性失效。判定本体 = 共享纯函数 verifyTreeRewind（本编排按
      // 裁决表执行失效副作用——「target-on-chain 刻意不失效」的不对称在此落点）。
      const verifyOutcome = await this.verifyRewind(sessionId, client, targetId, located, expectedParentId)
      if (verifyOutcome !== null) return verifyOutcome

      // ── ⑤′ 派生态失效（树回退确认后——时序契约见 acquireTargetContext 的派生态失效时序注释）：
      // 此刻触发的全量重算消费撤回后树，被撤派生（plan 残影等）随活跃路径裁剪收敛清除。
      this.invalidateDerived(sessionId)

      // ── ⑥ reply：revoked:true + transcript 原文（含投递裸标记，raw 不剥）──────────
      return { sessionId, revoked: true, content: located.content }
    } finally {
      // ── revoking hold 释放（注释锚①——D2 硬契约）─────────────────────────────────
      // try/finally 覆盖①-⑥全部路径含 busy / workflow-running / no-mapping /
      // pi-reclaimed / nav-failed 提前 return：泄漏形态 = 该 session 后续提交永久
      // queued 死轮询（恢复通道仅重启 app）。幂等（dispose 已清场时 no-op）。
      registry.endRevokeHold(sessionId)
    }
  }

  /**
   * ④ 前数据范围前置段：拉活 + 一次 get_entries（③④ 共用——设计 D2 ③「同一次
   * get_entries」）+ ③ 定位 + ④ 信令前校验。返回上下文（含 ④ 校验取出的
   * expectedParentId）或前置终态 reply（拉活失败 pi-reclaimed / 读失败 nav-failed /
   * 定位失败与不在活跃链 no-mapping / 幂等已撤 revoked:true）——调用方按 `'client' in`
   * 判别后原样返回或继续 ⑤。
   */
  private async acquireTargetContext(
    sessionId: string,
    targetId: string,
  ): Promise<
    | { client: IPiEngine; located: { entryId: string; content: string }; expectedParentId: string | null }
    | SessionRevokeMessageReply
  > {
    // 拉活失败回 pi-reclaimed（A10：无感拉活是常态，失败才是终态码）。
    let client: IPiEngine
    try {
      client = await this.deps.ensureActive(sessionId)
    } catch (e) {
      console.error(`[revoke-orchestrator] ensureActive failed, sid=${sessionId}`, e)
      return { sessionId, revoked: false, error: 'pi-reclaimed' }
    }
    // get_entries 失败归 nav-failed（可重试语义——与 ⑤ 校验读失败同族；重试时若撤回
    // 实际已成功，④ 幂等判定兜住不误报 no-mapping）
    const before = await readTreeSnapshot(client)
    if (!before) {
      warn(`nav-failed: pre-signal get_entries read failed, sid=${sessionId}, targetId=${targetId}`)
      return { sessionId, revoked: false, error: 'nav-failed' }
    }

    // ── ③ 定位目标 entryId ─────────────────────────────────────────────────────
    // [身份换源 mid-state] wire targetId 兼容 legacy `u-<uuid>` 词形（renderer 乐观气泡 id）：
    // locateTarget 锚定面只认裸 uuid messageId（isMessageId），u- 前缀在此剥除后进定位；
    // 非 uuid 形态（pi entryId 直用）不受影响。L4 协议 messageId 换源后随 wire 词形一并退役。
    const locateId = targetId.startsWith(LEGACY_CLIENT_UUID_PREFIX) ? targetId.slice(LEGACY_CLIENT_UUID_PREFIX.length) : targetId
    const located = locateTarget(before, locateId)
    if (!located) return { sessionId, revoked: false, error: 'no-mapping' }

    // ── 派生态失效时序（不在信令前触发——后置到⑤ 校验通过后的失效点）──────────────
    // 失效经 SessionRecords 同步触发 fire-and-forget 全量重算，重算消费的是调用时点的
    // 树快照——信令前调用时树尚未回退，无参 getEntries 先于信令到达 pi（同一 client
    // 顺序处理），返回撤回前快照 → 全量重建派生被撤残影 + cursor 回写撤回前 leafId，
    // 信令生效后增量批「保持基线」→ 残影永续。信令前失效 = 无效失效（时序错位缺陷的
    // 从根源修复落点）。

    // ── ④ 信令前校验（用 nav 前数据——放⑤则恒假/恒真皆失效）──────────────────────
    const pre = walkActiveChain(before)
    if (!pre.ids.has(located.entryId)) {
      // 二次判定：目标在全文件存在 → 已被前序撤回带走（含 reply 丢失重试形态）→
      // 幂等回 revoked:true + 原文（重试同样完成 D7 草稿回填闭环）；不存在 → no-mapping。
      // 两分支均不发信令——防复活性跳转（对旧分支目标的 navigateTree 会把叶子挪回去）。
      if (before.byId.has(located.entryId)) {
        // 幂等分支同样触发派生态失效：首次尝试可能已「信令送达 + 树回退、但⑤校验读失败
        // 归 nav-failed」（失效未触发，残影仍在）；重试此刻触发的全量重算消费的已是撤回
        // 后树（时序合法——与⑤′同款后置契约）。
        this.invalidateDerived(sessionId)
        return { sessionId, revoked: true, content: located.content }
      }
      return { sessionId, revoked: false, error: 'no-mapping' }
    }
    // 顺取 M.parentId = expectedParentId（append-only 文件中不可变，时序安全——唯一取数点）
    const expectedParentId = before.byId.get(located.entryId)?.parentId ?? null
    return { client, located, expectedParentId }
  }

  /**
   * ⑤ post-signal 校验（prompt resolve 后）：读 post 快照 + 三判定（判定本体 =
   * session-tree-snapshot.verifyTreeRewind 纯函数）。返回 null = 树回退确证（调用方走
   * ⑤′/⑥ 收尾）；返回 reply = 终态回复（调用方原样返回——失效裁决见调用点
   * [post-signal 防御性失效] 注释）。
   */
  private async verifyRewind(
    sessionId: string,
    client: IPiEngine,
    targetId: string,
    located: { entryId: string },
    expectedParentId: string | null,
  ): Promise<SessionRevokeMessageReply | null> {
    const after = await readTreeSnapshot(client)
    const verdict = verifyTreeRewind(after, located, expectedParentId)
    switch (verdict) {
      case 'ok':
        return null
      case 'read-failed':
        warn(`nav-failed: post-signal get_entries read failed, sid=${sessionId}, targetId=${targetId}, entryId=${located.entryId}`)
        this.invalidateDerived(sessionId)
        return { sessionId, revoked: false, error: 'nav-failed' }
      case 'chain-broken':
        warn(`nav-failed: active chain broken/cyclic after rewind, sid=${sessionId}, targetId=${targetId}, entryId=${located.entryId}, expectedParentId=${expectedParentId}`)
        this.invalidateDerived(sessionId)
        return { sessionId, revoked: false, error: 'nav-failed' }
      case 'target-on-chain':
        // 此分支刻意不失效（与其他三分支相反）：目标仍在活跃链 = 树确证未回退（回退后
        // 目标必不在活跃链），无残影产生——树未回退时失效收敛到同态，纯冗余调用；
        // nav-failed 语义 = 本轮未完成，重试走④正常路径。
        warn(`nav-failed: target still on active path after rewind, sid=${sessionId}, targetId=${targetId}, entryId=${located.entryId}`)
        return { sessionId, revoked: false, error: 'nav-failed' }
      case 'parent-not-reached':
        warn(`nav-failed: expected parent not reached after rewind, sid=${sessionId}, targetId=${targetId}, entryId=${located.entryId}, expectedParentId=${expectedParentId}`)
        this.invalidateDerived(sessionId)
        return { sessionId, revoked: false, error: 'nav-failed' }
    }
  }

  /**
   * 派生态失效 + 撤回信号广播（恒配对入口——全部失效点唯一走此处，结构性杜绝单路径）：
   * SessionRecords 全量重算路径（invalidateDerivedState）与插件镜像重建路径（经
   * deps.notifyEntryInvalidation 注入回调广播 REVOKED_SIGNAL_CUSTOM_TYPE）消费同一
   * 「活跃路径已变更」事实，只失效子代理路径会
   * 复现 scheduler-manager 面板残留缺陷（插件镜像折叠输入含被撤子树 op）。调用点 =
   * ④ 幂等分支 + ⑤ post-signal 三防御分支 + ⑤′ 确认点——均为树回退已确认或防御性
   * 不确定态，广播的镜像重建幂等（重新拉取经 readEntries 活跃路径过滤，树未回退时收敛到
   * 同态）。「目标仍在活跃链」分支刻意双双不调用（树确证未回退，无残影产生）。
   */
  private invalidateDerived(sessionId: string): void {
    this.deps.invalidateDerivedState(sessionId)
    this.deps.notifyEntryInvalidation(sessionId)
  }
}

function warn(...args: unknown[]): void {
  console.warn('[revoke-orchestrator]', ...args)
}
