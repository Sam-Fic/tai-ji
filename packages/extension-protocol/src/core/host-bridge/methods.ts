/**
 * Host Bridge 方法契约：主体身份、调用上下文、方法策略与方法登记表。
 *
 * 身份口径（议题 1）：
 * - ownerSessionId：归属主会话 id（artifact / 评论 / GUI 广播用）；
 * - callerSessionId：调用进程自身当前 Session.id（主 pi = 当前会话，孙 pi =
 *   Subagent.sessionId 指向的孙 Session）；
 * - 两者均由认证 principal 在 runtime 推导，不信 payload（payload 里的 sessionId
 *   只能是业务参数，不能覆盖身份）。
 *
 * 方法策略（设计 §6.3）：`allow: 'main' | 'any'` 是 runtime 的结构约束——
 * 孙进程未加载某扩展不是唯一防线，MethodPolicy 在 runtime 二次拦截。
 */
import type { HostBridgeFeature, HostBridgeMethod } from './constants'

export type BridgeActor = {
  kind: 'main' | 'subagent'
  subagentId?: string
  runId?: string
}

export type BridgePrincipal =
  | {
      kind: 'main'
      processInstanceId: string
      runtimeEpoch: string
    }
  | {
      kind: 'subagent'
      processInstanceId: string
      runtimeEpoch: string
      rootProcessInstanceId: string
      parentProcessInstanceId: string
      rootSessionId: string
      subagentId: string
      runId: string
      depth: number
      childPid?: number
    }

export type BridgeCallContext = {
  principal: BridgePrincipal
  processInstanceId: string
  /** 归属主会话 id（artifact / 评论 / GUI 广播用） */
  ownerSessionId: string
  /** 调用进程自身当前 Session.id（主 = 当前会话，孙 = 孙 Session.id） */
  callerSessionId: string
  actor: BridgeActor
  /** 请求级取消信号（cancel 帧映射到此） */
  signal: AbortSignal
  /** 幂等键（方法声明 required/optional 时由调用方提供） */
  idempotencyKey?: string
}

export type MethodPolicy = {
  /** 允许的主体范围；'main' = 仅主 pi（孙进程调用返回 not_authorized） */
  allow: 'main' | 'any'
  /** 是否真 dialog（进 HostDialogQueue）；缺省 false */
  interactive?: boolean
  /** 幂等要求 */
  idempotency?: 'none' | 'optional' | 'required'
  /** 需要的能力特性（hello_ok.features 协商；缺席则方法视为不可用） */
  feature?: HostBridgeFeature
}

/**
 * 方法名 → 策略（method contract map 闭集）。表外方法 method_not_found。
 * 默认策略：allow 'any'、非交互、无幂等要求。
 */
export const HOST_BRIDGE_METHOD_POLICIES: Readonly<Record<HostBridgeMethod, MethodPolicy>> = {
  // ── 机器 RPC（无真人对话框）──
  'artifact.register': { allow: 'any', feature: 'artifact' },
  'artifact.present': { allow: 'any', feature: 'artifact' },
  'artifact.comments_list': { allow: 'any', feature: 'artifact' },
  'artifact.comment_respond': { allow: 'any', feature: 'artifact' },
  'canvas.call': { allow: 'any', feature: 'canvas' },
  'workflow.control': { allow: 'main', feature: 'workflow-control' },
  'session.create': { allow: 'main', feature: 'session-manager', idempotency: 'required' },
  'session.send': { allow: 'any', feature: 'session-manager', idempotency: 'optional' },
  'session.history': { allow: 'any', feature: 'session-manager' },
  'session.status': { allow: 'any', feature: 'session-manager' },
  'session.list': { allow: 'main', feature: 'session-manager' },
  'session.abort': { allow: 'main', feature: 'session-manager' },
  'session.delete': { allow: 'main', feature: 'session-manager', idempotency: 'required' },
  'session.archive': { allow: 'main', feature: 'session-manager', idempotency: 'required' },
  'session.watch': { allow: 'main', feature: 'session-manager' },
  'session.set_model': { allow: 'main', feature: 'session-manager' },
  'message.manage': { allow: 'any', feature: 'session-manager' },
  'subagent_log.report': { allow: 'any' },
  // ── 命令式控制（runtime → pi 反向方法）──
  'system_prompt.get_current': { allow: 'main', feature: 'commands' },
  'session.navigate_tree': { allow: 'main', feature: 'commands' },
  'session.inject_custom_message': { allow: 'main', feature: 'commands' },
  'background.reconcile': { allow: 'main', feature: 'commands' },
  'context.compact': { allow: 'main', feature: 'commands' },
  'models.refresh': { allow: 'main', feature: 'commands' },
  'plan.abort': { allow: 'main', feature: 'commands' },
  'subagent.cancel': { allow: 'main', feature: 'commands' },
  'subagent.message': { allow: 'main', feature: 'commands' },
  'subagent.start': { allow: 'main', feature: 'commands' },
  'subagent.model_set': { allow: 'main', feature: 'commands' },
  // ── 对话框与 GUI（真 dialog 进 HostDialogQueue；notify/widget 不进队列）──
  'ui.select': { allow: 'any', interactive: true, feature: 'ui-dialog' },
  'ui.confirm': { allow: 'any', interactive: true, feature: 'ui-dialog' },
  'ui.input': { allow: 'any', interactive: true, feature: 'ui-dialog' },
  'ui.editor': { allow: 'any', interactive: true, feature: 'ui-dialog' },
  'ui.form': { allow: 'any', interactive: true, feature: 'ui-dialog' },
  'ui.notify': { allow: 'any', feature: 'ui-dialog' },
  'gui.widget_set': { allow: 'any', feature: 'ui-dialog' },
  'plan.review': { allow: 'any', interactive: true, feature: 'ui-dialog' },
  'permission.approval': { allow: 'any', interactive: true, feature: 'ui-dialog' },
  'scheduler.create': { allow: 'any', interactive: true, feature: 'ui-dialog' },
  // ── 主体签发（父进程为下一代签发独立票据）──
  'host.issue_child_bootstrap': { allow: 'any', feature: 'child-bootstrap' },
  // 主 pi 侧进程级方法（runtime → pi）：孙 pi bootstrap 签发 + READY 长等待
  'host.openHostBridge': { allow: 'main', feature: 'child-bootstrap' },
  'host.bridgeReady': { allow: 'main', feature: 'child-bootstrap' },
}

/**
 * 真 dialog 方法闭集（HostDialogQueue 只收这些；ui.notify / gui.widget_set 不进队列，
 * canvas.* 是纯机器 RPC 移出队列）。
 */
export const HOST_DIALOG_METHODS = [
  'ui.select',
  'ui.confirm',
  'ui.input',
  'ui.editor',
  'ui.form',
  'plan.review',
  'permission.approval',
  'scheduler.create',
] as const

export function isHostDialogMethod(method: string): boolean {
  return (HOST_DIALOG_METHODS as readonly string[]).includes(method)
}

export function policyForMethod(method: string): MethodPolicy | undefined {
  return (HOST_BRIDGE_METHOD_POLICIES as Record<string, MethodPolicy | undefined>)[method]
}
