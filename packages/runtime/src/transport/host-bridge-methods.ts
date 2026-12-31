/**
 * Host Bridge runtime 侧方法登记（C1 分域迁移）：transport handler → MethodRouter。
 *
 * 纪律：bridge 方法与旧 marker 通道调同一 handler 方法（同一业务 service，不形成两份
 * 业务状态）；业务域原始错误码透传（MethodRouter 按 error.code/message/hint 原样回帧，
 * 不压成 invalid_params）。session 身份由认证 principal 推导（ctx.ownerSessionId），
 * 不信 payload 里的 sessionId。
 */
import type { BridgeCallContext, MethodPolicy } from '@zhushanwen/extension-protocol/host-bridge'
import {
  HOST_DIALOG_METHOD_FRAME,
  HOST_DIALOG_METHODS,
} from '@zhushanwen/extension-protocol/host-bridge'
import { SESSION_MANAGER_ACTIONS, type SessionManagerAction } from '@zhushanwen/extension-protocol'
import { randomUUID } from 'node:crypto'
import { buildRichInteractionFrame } from './rich-interaction-frame.js'
import type { ArtifactFeatureMessageHandler } from './artifact-feature-message-handler.js'
import type { CanvasMessageHandler } from './canvas-message-handler.js'
import type { SessionManagerHandler } from './session-manager-handler.js'
import type { HostDialogQueue } from '../services/host-dialog-queue.js'

export type HostBridgeMethodRegistration = {
  policy?: Partial<MethodPolicy>
  handle: (params: unknown, ctx: BridgeCallContext) => Promise<unknown> | unknown
}

/** runtime 侧 MethodRouter.register 的结构端口（避免 transport 层依赖 infra 实例）。 */
export type HostBridgeMethodRegistrar = (method: string, registration: HostBridgeMethodRegistration) => () => void

export type TransportHostBridgeMethodDeps = {
  artifactFeatureHandler?: ArtifactFeatureMessageHandler
  canvasHandler?: CanvasMessageHandler
  sessionManagerHandler?: SessionManagerHandler
  /**
   * bridge dialog 登记口（C1 对话框域；生产 = server.registerBridgeDialog 薄委托）：
   * 登记 pending 单表 + 广播 extension.dialog 帧。respond 钩子由本模块封装传入
   * （作答 value / 终结 null 均经钩子回填 bridge call）。
   */
  registerBridgeDialog?: (
    sessionId: string,
    requestId: string,
    method: string,
    payload: Record<string, unknown>,
    respond: (value: unknown) => void,
    origin?: string,
  ) => void
  /** bridge dialog 串行队列（C1；生产 = server.dialogQueue）：handler 入队，pump 串行 + 跨队列互斥。 */
  dialogQueue?: HostDialogQueue
  /** current 被取消/断连时的统一结算口（生产 = server.cancelBridgeDialogById 薄委托）。 */
  cancelBridgeDialog?: (requestId: string) => void
}

function requireOwnerSession(ctx: BridgeCallContext, method: string): string {
  if (ctx.ownerSessionId === '') {
    throw Object.assign(new Error(`${method}: owner session id unresolved`), { code: 'not_connected' })
  }
  return ctx.ownerSessionId
}

/** params 顶层必须是非数组对象（fail-closed guard，畸形折叠为空对象交业务校验拒）。 */
function toParamsRecord(params: unknown): Record<string, unknown> {
  return typeof params === 'object' && params !== null && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : {}
}

/** artifact 四个机器 RPC 方法 ↔ marker action 一一对应（publish 无 bridge 方法，见 method contract map）。 */
const ARTIFACT_METHOD_ACTIONS = {
  'artifact.register': 'register',
  'artifact.present': 'present',
  'artifact.comments_list': 'comments_list',
  'artifact.comment_respond': 'comment_respond',
} as const

/** session-manager action ↔ bridge 方法名（词表 SSOT = SESSION_MANAGER_ACTIONS；watch 不入 bridge 面）。 */
const SESSION_MANAGER_METHOD_BY_ACTION: Readonly<Record<SessionManagerAction, string>> = {
  create: 'session.create',
  send: 'session.send',
  history: 'session.history',
  status: 'session.status',
  list: 'session.list',
  abort: 'session.abort',
  delete: 'session.delete',
  archive: 'session.archive',
  watch: 'session.watch',
  manage: 'message.manage',
  setModel: 'session.set_model',
}

export function registerTransportHostBridgeMethods(
  registrar: HostBridgeMethodRegistrar,
  deps: TransportHostBridgeMethodDeps,
): () => void {
  const offs: Array<() => void> = []
  const artifact = deps.artifactFeatureHandler
  if (artifact !== undefined) {
    for (const [method, action] of Object.entries(ARTIFACT_METHOD_ACTIONS)) {
      offs.push(
        registrar(method, {
          handle: (params, ctx) => {
            const sessionId = requireOwnerSession(ctx, method)
            return artifact.invokeAction(sessionId, action, params)
          },
        }),
      )
    }
  }
  const canvas = deps.canvasHandler
  if (canvas !== undefined) {
    offs.push(
      registrar('canvas.call', {
        handle: (params, ctx) => {
          const sessionId = requireOwnerSession(ctx, 'canvas.call')
          return canvas.invokeCanvasCall(sessionId, params)
        },
      }),
    )
  }
  const sessionManager = deps.sessionManagerHandler
  if (sessionManager !== undefined) {
    for (const action of SESSION_MANAGER_ACTIONS) {
      const method = SESSION_MANAGER_METHOD_BY_ACTION[action]
      offs.push(
        registrar(method, {
          handle: (params, ctx) => {
            const sessionId = requireOwnerSession(ctx, method)
            // MF-11：idempotencyKey 双通道传递——requestId 参数位置保留（watch 分支语义）
            // 之外再经 params.__idempotencyKey 注入，handleSend 据此生成确定性 deliveryId
            //（sendChecked 按 id 判重，跨 active 重放不产生第二条投递）。
            const normalized = toParamsRecord(params)
            const enriched = ctx.idempotencyKey !== undefined && ctx.idempotencyKey !== ''
              ? { ...normalized, __idempotencyKey: ctx.idempotencyKey }
              : normalized
            return sessionManager.invokeAction(action, sessionId, enriched, ctx.idempotencyKey ?? '')
          },
        }),
      )
    }
  }
  const registerBridgeDialog = deps.registerBridgeDialog
  const dialogQueue = deps.dialogQueue
  if (registerBridgeDialog !== undefined) {
    for (const method of HOST_DIALOG_METHODS) {
      const frame = HOST_DIALOG_METHOD_FRAME[method]
      offs.push(
        registrar(method, {
          handle: (params, ctx) => {
            const sessionId = requireOwnerSession(ctx, method)
            const requestId = `hb-${randomUUID()}`
            // 帧 payload 单源构造（MF-10）：isFormQuestion 过滤 / allowCancel 归一 /
            // expectTurn 条件落键 / plan.review docs 不透传，与 legacy event-adapter
            // 同一组规则（rich-interaction-frame.ts）；sessionId / requestId 由本点后写。
            const payload = buildRichInteractionFrame(frame.dialogKind, frame.variantKeys, params)
            payload.sessionId = sessionId
            payload.requestId = requestId
            // 经 HostDialogQueue 入队：每 root 串行（pump 到 current 才登记 pending 表 +
            // 广播帧），跨队列互斥在 pump 内查挂起单表（旧链 marker 请求计入）。
            if (dialogQueue !== undefined) {
              return dialogQueue.enqueue({
                requestId,
                rootSessionId: sessionId,
                originProcessInstanceId: ctx.processInstanceId,
                actor: ctx.actor,
                method,
                payload,
                signal: ctx.signal,
                onCurrentCancelled: () => deps.cancelBridgeDialog?.(requestId),
                present: () =>
                  new Promise<unknown>((resolve) => {
                    registerBridgeDialog(sessionId, requestId, method, payload, resolve, ctx.processInstanceId)
                  }),
              })
            }
            return new Promise((resolve) => {
              registerBridgeDialog(sessionId, requestId, method, payload, resolve)
            })
          },
        }),
      )
    }
  }
  return () => {
    for (const off of offs) off()
  }
}
