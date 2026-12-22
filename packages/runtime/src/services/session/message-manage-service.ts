/**
 * MessageManageService — message_manage 撤回/编辑统一编排（unified-delivery-semantics
 * v13.1 E 档，design §6；api §2 回执表 / §4 locateEntry）。
 *
 * 职责：一条入口、两层语义。判定顺序统一为「会话记录里有没有」（registry.locateEntry）：
 * - pending（未落会话记录）：revoke = 排队承诺收回（内核 cancel + 磁盘 discard 行）；
 *   edit = 同 id 重新受理耐久（磁盘记录同 id 后者覆盖；meta.rev 已随内核删除，回执不再
 *   携 rev）；
 * - landed（已落会话记录）：复用既有 revokeMessage / editAndResend 编排（V-12 单向：
 *   本服务调它们；两编排【不】反向调用本服务），回执与 session.revokeMessage 同形
 *   （无 entriesAffected）。
 *
 * 能力声明制：landed 层 rewind 需要目标引擎支持树导航（`__taiji_nav__` 命令探测，由
 * 被委托编排内的 requireCommand fail-closed 探测承载）；探测不过 = 引擎无树导航 →
 * `{unsupported:"tree-navigation"}`——不得降级成「追加一句忽略上一条」并声称已撤回。
 *
 * 六码闭集（message_manage 侧新词表，与 shared RevokeMessageErrorCode 两词表映射：
 * busy 同形复用；no-target≠no-mapping；extension-missing 映射 unsupported 独立形态；
 * workflow-running 按 E 档硬约束 1「无在途执行、无后台 WorkflowRun…否则 busy」折叠进
 * busy；content-blocked = landed edit 的 BeforeSend 否决 + [F2/E1] edit 空正文前置拒绝
 * 「编辑内容不可出站」同族两用）：
 *   busy / no-target / not-user-message / nav-failed / pi-reclaimed / content-blocked
 *
 * [C05-4/C01-3 追加码] persist-failed：pending 层撤销/编辑的耐久写盘失败（内核 ack 写
 * 失败 parked failed / discard 行与同 id 覆盖行写失败）——目标在且意图未兑现，回执
 * 显式失败（写盘恢复后重试即补落），不折叠 no-target（「persist 抛错 → 回执 rejected」
 * 全称句成立的唯一缺口补齐）。
 *
 * 落点声明（d5 影响面 §2.1「波 6 终裁」，v13.1 修剪波 2 已接线）：agent 工具面 =
 * subagent-workflow 扩展 message_manage 工具（snake_case，deferred），经
 * SESSION_MANAGER_MARKER select 通道 {action:'manage', params} 转发至本服务
 *（SessionManagerHandler manage action 路由，组合根 createMessageManageService 装配）。
 * 不新增 WS 帧；既有 session.revokeMessage / session.editAndResend RPC 已标
 * @deprecated（renderer 仍可调，V-12 单向）。
 */
import { randomUUID } from 'node:crypto'

import type { SessionRevokeMessageReply } from '@taiji/shared'
import type {
  DeliveryLocateKey,
  DeliveryLocateOutcome,
  QueuedEditOutcome,
  SessionDeliveryRegistry,
} from './session-delivery-registry.js'
import { DeliveryLocateAmbiguousError, DeliveryTranscriptReadError } from './session-delivery-registry.js'
import type { EditResendOutcome } from './edit-resend-orchestrator.js'
import type { RevokeMessageErrorCode } from '@taiji/shared'

/** message_manage 失败码闭集（本文件头注释映射表为 SSOT；改码先改映射表）。persist-failed = [C05-4/C01-3] 撤销/编辑的耐久写盘失败（目标在、意图未兑现，不再折叠 no-target）。ambiguous = [C09-1] content 模糊键多条命中（唯一性裁决拒绝默选，回执不含命中承诺全文）。 */
export type MessageManageErrorCode =
  | 'busy'
  | 'no-target'
  | 'not-user-message'
  | 'nav-failed'
  | 'pi-reclaimed'
  | 'content-blocked'
  | 'persist-failed'
  | 'ambiguous'

/**
 * message_manage 回执（api §2 表，逐字段对齐；action 值 = 过去式结果词 revoked/edited）：
 * - pending revoke：`{action:"revoked", layer:"pending", revoked:true, content}`（content
 *   = 剥出站裸标记的承诺原文；[C09-1] content 键定位时 = 调用方提供的定位子串，不回吐全文）；
 * - pending edit：`{action:"edited", layer:"pending"}`（meta.rev 已随内核删除，回执恒不携
 *   rev——消费方 subagent-workflow message-manage-tool 对 rev 条件渲染，字段缺席即空段）；
 * - landed revoke/edit：`{action, layer:"landed", revoked:true, content}`（与既有
 *   session.revokeMessage 同形——content = transcript 原文 raw 含标记，无 entriesAffected）；
 * - 失败：`{revoked:false, error:<码>}`（含 [C05-4] persist-failed：耐久写盘失败）；
 * - 引擎无树导航：`{unsupported:"tree-navigation"}`。
 */
export type MessageManageReply =
  | { action: 'revoked'; layer: 'pending'; revoked: true; content: string }
  | { action: 'edited'; layer: 'pending' }
  | { action: 'revoked'; layer: 'landed'; revoked: true; content: string }
  | { action: 'edited'; layer: 'landed'; revoked: true; content: string }
  | { revoked: false; error: MessageManageErrorCode }
  | { unsupported: 'tree-navigation' }

/** message_manage 入参（design §6 E 档工具面参数集：action + target + 三定位键）。 */
export interface MessageManageInput { // oe-exempt:20261209:framework:message_manage 参数契约接口（api §6 工具面形状 SSOT，单实现常态；工具面接线时原样消费）
  action: 'revoke' | 'edit'
  /** 定位键：会话记录条目 id（landed 直查）。 */
  entryId?: string
  /** 定位键：投递承诺 id（精确匹配，F41）。 */
  deliveryId?: string
  /** revoke：pending 模糊定位键；edit：替换后的新正文（[F2/E1] edit 必填非空——缺省/
   * 空串在 manageMessage 入口前置拒绝 content-blocked，协议层
   * isSessionManagerManageParams edit 分支同要求）。 */
  content?: string
}

/** 编排依赖（窄注入；getter 形态对齐 RevokeOrchestratorDeps.registry——组合根装配序晚绑定）。 */
export interface MessageManageServiceDeps { // oe-exempt:20261209:framework:装配依赖注入契约（DI 端口先立，组合根构造单实现常态——EditResendOrchestratorDeps 同款形态）
  /** 投递注册表（locateEntry / revokeQueued / editQueued 消费面）。 */
  registry(): SessionDeliveryRegistry | undefined
  /** 既有撤回编排入口（sessionService.revokeMessage 同形——V-12 复用，不反向）。 */
  revokeMessage(sessionId: string, targetId: string): Promise<SessionRevokeMessageReply>
  /** 既有编辑重发编排入口（sessionService.editAndResend 同形）。 */
  editAndResend(
    sessionId: string,
    targetId: string,
    content: string,
    clientUuid: string,
  ): Promise<EditResendOutcome>
}

/**
 * message_manage 定位键构造（edit 的 content 是新正文不作定位键；revoke 的 content
 * 是模糊定位键）。
 */
function manageLocateKeyOf(input: MessageManageInput): DeliveryLocateKey {
  return {
    ...(input.entryId !== undefined ? { entryId: input.entryId } : {}),
    ...(input.deliveryId !== undefined ? { deliveryId: input.deliveryId } : {}),
    ...(input.action === 'revoke' && input.content !== undefined ? { content: input.content } : {}),
  }
}

/**
 * edit 入口前置拒绝（先于定位、零副作用）[F2/E1]：缺省/空串若放行，pending 层会把
 * 承诺覆盖成空文本（重启回放空消息）、landed 层会先回退会话树再重发空稿（用户消息被
 * 抹掉且不可从 transcript 恢复）——模型一次漏参即不可逆内容损失。content-blocked 同
 * 族语义「编辑内容不可出站」。edit 的 content 是新正文不作定位键：无 id 键 = 目标不可
 * 寻址（no-target）。非 edit action 返回 null（不设门）。
 */
function editPreconditionReply(input: MessageManageInput): MessageManageReply | null {
  if (input.action !== 'edit') return null
  if (input.content === undefined || input.content === '') return { revoked: false, error: 'content-blocked' }
  if (input.entryId === undefined && input.deliveryId === undefined) return { revoked: false, error: 'no-target' }
  return null
}

/**
 * 定位 + 错误码映射（manageMessage 的定位段）：会话记录读失败 = nav-failed（可重试）；
 * [C09-1] content 模糊键多条命中 = 歧义拒绝（回执不含命中承诺全文，不默选最早）；
 * miss = no-target。返回 { reply } = 已失败收场；返回 { locate } = 继续按层分流。
 */
async function locateForManage(
  registry: SessionDeliveryRegistry,
  target: string,
  key: DeliveryLocateKey,
): Promise<{ reply: MessageManageReply } | { locate: DeliveryLocateOutcome }> {
  let locate: DeliveryLocateOutcome | null
  try {
    locate = await registry.locateEntry(target, key)
  } catch (e) {
    if (e instanceof DeliveryTranscriptReadError) return { reply: { revoked: false, error: 'nav-failed' } }
    // [C09-1] content 模糊键多条命中：歧义拒绝（回执不含命中承诺全文，不默选最早）
    if (e instanceof DeliveryLocateAmbiguousError) return { reply: { revoked: false, error: 'ambiguous' } }
    throw e
  }
  if (locate === null) return { reply: { revoked: false, error: 'no-target' } }
  return { locate }
}

export class MessageManageService {
  constructor(private readonly deps: MessageManageServiceDeps) {}

  /**
   * message_manage 唯一编排入口：定位（entryId → deliveryId → content）→ 按层分流。
   * 定位 miss = no-target；会话记录读失败 = nav-failed（可重试）；landed edit 的非
   * user 条目 = not-user-message（editAndResend 要求 user 形态，fail-fast 省一次
   * hold 获取）；revoke 的 pending 撤销失败（已投递竞态）重定位一次落 landed 层。
   */
  async manageMessage(target: string, input: MessageManageInput): Promise<MessageManageReply> {
    const registry = this.deps.registry()
    if (!registry) {
      // 组合根未接线（生产不可达）：显式失败不静默降级（revoke-orchestrator 同款口径）
      throw new Error('delivery registry not wired (composition root) — message_manage unavailable')
    }
    const precondition = editPreconditionReply(input)
    if (precondition) return precondition
    const key = manageLocateKeyOf(input)
    const located = await locateForManage(registry, target, key)
    if ('reply' in located) return located.reply
    const { locate } = located
    if (locate.layer === 'pending') return await this.managePending(registry, target, input, locate, key)
    return await this.manageLandedChecked(target, input, locate)
  }

  /** pending 层分流：revoke = 排队承诺收回；edit = 同 id 重新受理耐久。 */
  private async managePending(
    registry: SessionDeliveryRegistry,
    target: string,
    input: MessageManageInput,
    locate: Extract<DeliveryLocateOutcome, { layer: 'pending' }>,
    key: DeliveryLocateKey,
  ): Promise<MessageManageReply> {
    return input.action === 'revoke'
      ? await this.managePendingRevoke(registry, target, input, locate, key)
      : await this.managePendingEdit(registry, target, input, locate)
  }

  /** landed 层入口：edit 要求 user 条目（重发形态前提；custom_message / assistant 条目不可
   * 作编辑重发目标）。revoke 不设 role 门——rewind 是结构性回退，目标资格由被委托
   * 编排的定位与幂等判定承载。 */
  private async manageLandedChecked(
    target: string,
    input: MessageManageInput,
    locate: Extract<DeliveryLocateOutcome, { layer: 'landed' }>,
  ): Promise<MessageManageReply> {
    if (input.action === 'edit' && locate.role !== 'user') {
      return { revoked: false, error: 'not-user-message' }
    }
    return await this.manageLanded(target, input, locate)
  }

  /**
   * pending 层 revoke：排队承诺收回（内核 cancel + 磁盘 discard 行）。撤销失败
   * （已投递竞态）重定位一次落 landed 层；busy / persist-failed 显式回执不重定位。
   */
  private async managePendingRevoke(
    registry: SessionDeliveryRegistry,
    target: string,
    input: MessageManageInput,
    locate: Extract<DeliveryLocateOutcome, { layer: 'pending' }>,
    key: DeliveryLocateKey,
  ): Promise<MessageManageReply> {
    const outcome = await registry.revokeQueued(target, locate.deliveryId)
    if (outcome.revoked) {
      // [C09-1] content 模糊键定位的撤销回执只回显调用方提供的定位子串，不回吐承诺
      // 全文——调用方除定位子串外对目标会话排队正文零先验，全文回吐 = 跨会话探测
      // 通道；id 键定位 = 调用方本就持有该承诺的发送侧先验，全文回显维持既有契约。
      let contentEcho: string = outcome.content ?? locate.content
      if (key.content !== undefined && key.deliveryId === undefined) contentEcho = key.content
      return { action: 'revoked', layer: 'pending', revoked: true, content: contentEcho }
    }
    // [C01-2] 出站交接窗忙拒：文本已交接底层通道，撤销待出站完成后下一边沿重试
    //（不重定位——busy 是本边沿的终态应答，非 no-target）。
    if (outcome.reason === 'busy') return { revoked: false, error: 'busy' }
    // [C05-4] 撤销终局/discard 写盘失败：目标在且意图未兑现，显式 persist-failed
    //（不再重定位折叠成 no-target）；写盘恢复后重试即补落终局。
    if (outcome.reason === 'persist-failed') return { revoked: false, error: 'persist-failed' }
    // 撤销失败的典型竞态 = 定位后已投递（already delivered）：重定位一次落 landed
    const reLocated = await registry.locateEntry(target, { deliveryId: locate.deliveryId })
    if (reLocated?.layer === 'landed') {
      return await this.manageLanded(target, input, reLocated)
    }
    return { revoked: false, error: 'no-target' }
  }

  /** pending 层 edit：同 id 重新受理耐久（磁盘记录同 id 后者覆盖）。 */
  private async managePendingEdit(
    registry: SessionDeliveryRegistry,
    target: string,
    input: MessageManageInput,
    locate: Extract<DeliveryLocateOutcome, { layer: 'pending' }>,
  ): Promise<MessageManageReply> {
    const outcome: QueuedEditOutcome = await registry.editQueued(target, locate.deliveryId, input.content ?? '')
    if (outcome.edited) return { action: 'edited', layer: 'pending' }
    // [C07-6] 出站批内已交接 edit 忙拒映射（闭集 busy）。
    if (outcome.reason === 'busy') return { revoked: false, error: 'busy' }
    // [C01-3/C07-11/C07-13] 耐久覆盖写失败：目标在且编辑未落盘，显式 persist-failed
    //（不再折叠 no-target——「persist 抛错 → 回执 rejected」全称句成立）。
    if (outcome.reason === 'persist-failed') return { revoked: false, error: 'persist-failed' }
    return { revoked: false, error: 'no-target' }
  }

  /** landed 层：委托既有编排并映射回执（V-12 单向复用）。 */
  private async manageLanded(
    target: string,
    input: MessageManageInput,
    locate: Extract<DeliveryLocateOutcome, { layer: 'landed' }>,
  ): Promise<MessageManageReply> {
    if (input.action === 'revoke') {
      const reply = await this.deps.revokeMessage(target, locate.entryId)
      if (reply.revoked) {
        return { action: 'revoked', layer: 'landed', revoked: true, content: reply.content || locate.content }
      }
      return this.mapOrchestratorError(reply.error)
    }
    // landed edit：重发用新 deliveryId（E 档硬约束 3——旧条目不复活，防判重吞掉新内容）
    const clientUuid = `u-${randomUUID()}`
    const outcome = await this.deps.editAndResend(target, locate.entryId, input.content ?? '', clientUuid)
    if (outcome.ok) {
      return { action: 'edited', layer: 'landed', revoked: true, content: locate.content }
    }
    if (outcome.error === 'blocked' || outcome.error === 'kernel-unwired') {
      // blocked = BeforeSend hook 否决（树未动、零受理）；kernel-unwired = 组合根异常。
      // 前者按「新正文被拒」归 content-blocked（同族：编辑内容不可出站），后者不折叠——
      // 显式抛错由调用方收尾（revoke-orchestrator 装配缺失同款口径）。
      if (outcome.error === 'kernel-unwired') {
        throw new Error(`message_manage edit blocked by unwired kernel: ${outcome.reason}`)
      }
      return { revoked: false, error: 'content-blocked' }
    }
    return this.mapOrchestratorError(outcome.error)
  }

  /** 六码映射（本文件头注释映射表为本映射的 SSOT）。 */
  private mapOrchestratorError(error: RevokeMessageErrorCode | 'content-blocked'): MessageManageReply {
    switch (error) {
      case 'busy':
      case 'workflow-running': // E 档硬约束 1：无后台 WorkflowRun 才可 rewind，否则 busy
        return { revoked: false, error: 'busy' }
      case 'no-mapping':
        return { revoked: false, error: 'no-target' }
      case 'extension-missing':
        // 能力声明制：`__taiji_nav__` 命令探测不过 = 引擎无树导航——显式 unsupported，
        // 不得假装成功（design §6 E 档能力声明制行）。
        return { unsupported: 'tree-navigation' }
      case 'nav-failed':
        return { revoked: false, error: 'nav-failed' }
      case 'pi-reclaimed':
        return { revoked: false, error: 'pi-reclaimed' }
      case 'content-blocked':
        return { revoked: false, error: 'content-blocked' }
    }
  }
}

/** 组合根/测试装配入口（deps getter 形态——注册表晚于服务构造时延迟解析）。 */
export function createMessageManageService(deps: MessageManageServiceDeps): MessageManageService {
  return new MessageManageService(deps)
}
