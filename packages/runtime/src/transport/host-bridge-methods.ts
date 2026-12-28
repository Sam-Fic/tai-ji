/**
 * Host Bridge runtime 侧方法登记（C1 分域迁移）：transport handler → MethodRouter。
 *
 * 纪律：bridge 方法与旧 marker 通道调同一 handler 方法（同一业务 service，不形成两份
 * 业务状态）；业务域原始错误码透传（MethodRouter 按 error.code/message/hint 原样回帧，
 * 不压成 invalid_params）。session 身份由认证 principal 推导（ctx.ownerSessionId），
 * 不信 payload 里的 sessionId。
 */
import type { BridgeCallContext, MethodPolicy } from '@zhushanwen/extension-protocol/host-bridge'
import { SESSION_MANAGER_ACTIONS, type SessionManagerAction } from '@zhushanwen/extension-protocol'
import type { ArtifactFeatureMessageHandler } from './artifact-feature-message-handler.js'
import type { CanvasMessageHandler } from './canvas-message-handler.js'
import type { SessionManagerHandler } from './session-manager-handler.js'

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
            return sessionManager.invokeAction(action, sessionId, toParamsRecord(params), ctx.idempotencyKey ?? '')
          },
        }),
      )
    }
  }
  return () => {
    for (const off of offs) off()
  }
}
