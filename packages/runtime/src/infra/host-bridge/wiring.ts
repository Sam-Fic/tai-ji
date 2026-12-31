/**
 * Host Bridge 组合根接线（runtime 侧）：监听 + 主主体登记 + bootstrap 下发 + 撤销。
 *
 * 主 pi bootstrap 走 stdin 内部命令 `/__taiji_host_bridge_bootstrap__ <base64(JSON)>`：
 * - requireCommand 先确认命令已注册（getCommands 命中），未注册不发送（防 slash 文本进 LLM）；
 * - 不记录命令参数（票据只存进程内存）；
 * - 连接绑定进程实例（processInstanceId 随机 attachment id），sessionId 按请求受理时
 *   经 processManager.getSessionIdByClient 动态求值（rekey / switch_session 自动反映）。
 */
import { randomUUID } from 'node:crypto'
import {
  ChannelRpcError,
  HOST_BRIDGE_BOOTSTRAP_COMMAND,
  HOST_BRIDGE_ENDPOINT_FAMILY,
  encodeBootstrapArg,
  type BridgeBootstrapPayload,
  type SubagentRawStdoutPayload,
} from '@zhushanwen/extension-protocol/host-bridge'
import { getIpcEndpoint } from '@taiji/shared/ipc-endpoint'
import { HostBridgeServer, type BridgeCallIdentity } from './server'
import { MethodRouter, type MethodRegistration } from './method-router'
import { PrincipalRegistry, type Binding } from './principal-registry'
import { parseSubagentRawStdoutPayload } from '../pi/raw-stdout-payload.js'

/** 主 pi 目标的最小结构面（RpcClient 天然满足；测试可注入替身）。 */
export type BootstrapTarget = {
  getCommands(): Promise<Array<{ name: string }>>
  prompt(content: string): Promise<unknown>
  onExit?(cb: (code: number | null, stderr: string) => void): () => void
}

export type HostBridgeRuntimeDeps = {
  dataDir: string
  /** 动态会话 id 解析（rekey / switch_session 后自动反映） */
  resolveSessionIdOf: (target: BootstrapTarget) => string | undefined
  onLog?: (msg: string, detail?: Record<string, unknown>) => void
  onSubagentRawStdout: (sessionId: string, payload: SubagentRawStdoutPayload, producerProcessInstanceId?: string) => void
}

export type HostBridgeRuntime = {
  server: HostBridgeServer
  /** 断连收尸回调注入点（MF-5：组合根接 dialogQueue.cancelByOrigin；undefined = 未接线） */
  setConnectionClosedHandler(handler: (processInstanceId: string, kind: 'main' | 'subagent', binding?: Binding) => void): void
  router: MethodRouter
  start(): Promise<void>
  stop(): Promise<void>
  attachMain(target: BootstrapTarget): string
  detachMain(target: BootstrapTarget): void
  registerMethod(method: string, registration: MethodRegistration): () => void
  processInstanceIdOf(target: BootstrapTarget): string | undefined
  /** 会话 → 主 pi 连接（rekey/switch_session 后按请求受理时求值） */
  mainProcessInstanceIdForSession(sessionId: string): string | undefined
  /** 主 pi 连接已 READY 且 session 级 handlers 已注册（handlers_ready 事件驱动） */
  isMainReady(sessionId: string): boolean
  /** runtime → 主 pi 反向调用（handlers_ready 事件驱动等待，无超时） */
  callPiForSession(
    sessionId: string,
    method: string,
    params?: unknown,
    options?: { signal?: AbortSignal; waitReady?: boolean },
  ): Promise<unknown>
}

export function registerSubagentRawStdoutBridgeMethod(
  router: MethodRouter,
  onRawStdout: (sessionId: string, payload: SubagentRawStdoutPayload, producerProcessInstanceId?: string) => void,
  options?: { registry?: PrincipalRegistry },
): void {
  router.register('subagent.raw_stdout', {
    // policy.allow 与 HOST_BRIDGE_METHOD_POLICIES 闭集声明保持一致（契约一致性测试对拍）。
    policy: { allow: 'any', feature: 'commands' },
    handle: (params, ctx) => {
      const payload = parseSubagentRawStdoutPayload(params)
      if (payload === undefined) {
        throw Object.assign(new Error('subagent.raw_stdout requires subagentId ([A-Za-z0-9_-]+) and lines (string[])'), {
          code: 'invalid_params',
        })
      }
      // 根会话身份取自认证 principal（主桥当前绑定会话 / 子桥 rootSessionId），payload.mainSessionId
      // 必须与它一致——路由按核对后的 sessionId，绝不按 payload 单方面声明跨会话路由。
      const sessionId = ctx.principal.kind === 'subagent' ? ctx.principal.rootSessionId : ctx.ownerSessionId
      if (sessionId === '') {
        throw Object.assign(new Error('subagent.raw_stdout session is not bound yet'), { code: 'not_authorized' })
      }
      if (payload.mainSessionId === undefined || payload.mainSessionId !== sessionId) {
        throw Object.assign(new Error('subagent.raw_stdout mainSessionId missing or mismatches caller root session'), {
          code: 'not_authorized',
        })
      }
      if (
        ctx.principal.kind === 'subagent' &&
        options?.registry !== undefined &&
        !options.registry.isRawStdoutTargetAllowed(ctx.principal, payload.subagentId)
      ) {
        throw Object.assign(new Error('subagent.raw_stdout subagentId is outside caller authorized subtree'), {
          code: 'not_authorized',
        })
      }
      // 数据帧（有行）与标记帧（degraded:true / end:true）都投递 hub；纯空行数据帧仍过滤。
      if (payload.lines.length > 0 || payload.degraded === true || payload.end === true) {
        onRawStdout(sessionId, payload, ctx.processInstanceId)
      }
      return { ok: true }
    },
  })
}


export function createHostBridgeRuntime(deps: HostBridgeRuntimeDeps): HostBridgeRuntime {
  const address = getIpcEndpoint().addressFor(deps.dataDir, HOST_BRIDGE_ENDPOINT_FAMILY)
  const registry = new PrincipalRegistry(address)
  const router = new MethodRouter()
  const mainOfTarget = new WeakMap<BootstrapTarget, string>()
  const mainTargets = new Map<string, BootstrapTarget>()
  const log = deps.onLog ?? (() => {})
  let connectionClosedHandler: ((processInstanceId: string, kind: 'main' | 'subagent', binding?: Binding) => void) | undefined

  const resolveIdentity = (binding: Binding): BridgeCallIdentity => {
    if (binding.kind === 'main') {
      const sid = binding.resolveSessionId() ?? ''
      return { ownerSessionId: sid, callerSessionId: sid, actor: { kind: 'main' } }
    }
    return {
      ownerSessionId: binding.rootSessionId,
      callerSessionId: binding.callerSessionId,
      actor: { kind: 'subagent', subagentId: binding.subagentId, runId: binding.runId },
    }
  }

  const server = new HostBridgeServer({
    address,
    registry,
    router,
    resolveIdentity,
    // 孙 pi 有效 hello → 向父连接发 child.ready（主 pi 的 host/bridgeReady 长等待据此结算）
    onChildReady: (parentProcessInstanceId, childProcessInstanceId) => {
      server.emitEvent(parentProcessInstanceId, 'host.lifecycle', {
        type: 'child.ready',
        childProcessInstanceId,
      })
    },
    // READY 前断连/被撤销 → child.ready_failed（明确失败，不重试猜测）
    onChildReadyFailed: (parentProcessInstanceId, childProcessInstanceId, reason) => {
      server.emitEvent(parentProcessInstanceId, 'host.lifecycle', {
        type: 'child.ready_failed',
        childProcessInstanceId,
        reason,
      })
    },
    onLog: (msg, detail) => log(msg, detail),
    onConnectionClosed: (processInstanceId, kind, binding) => connectionClosedHandler?.(processInstanceId, kind, binding),
  })

  // 父主体为下一代签发独立票据（host.issue_child_bootstrap）：root 归属从认证主体继承，
  // 不接受 payload 覆盖；孙进程身份由 runtime 认证 principal 推导。
  router.register('host.issue_child_bootstrap', {
    policy: { allow: 'any', feature: 'child-bootstrap' },
    handle: (params, ctx) => {
      const p = typeof params === 'object' && params !== null && !Array.isArray(params)
        ? (params as Record<string, unknown>)
        : {}
      const subagentId = p.subagentId
      const runId = p.runId
      if (typeof subagentId !== 'string' || subagentId === '' || typeof runId !== 'string' || runId === '') {
        throw Object.assign(new Error('subagentId and runId are required'), { code: 'invalid_params' })
      }
      return registry.issueChild({
        parentProcessInstanceId: ctx.processInstanceId,
        subagentId,
        runId,
        ...(typeof p.rootSessionId === 'string' ? { rootSessionId: p.rootSessionId } : {}),
        ...(typeof p.callerSessionId === 'string' ? { callerSessionId: p.callerSessionId } : {}),
        ...(typeof p.childPid === 'number' ? { childPid: p.childPid } : {}),
      })
    },
  })

  registerSubagentRawStdoutBridgeMethod(router, deps.onSubagentRawStdout, { registry })

  async function attachMain(target: BootstrapTarget): Promise<string> {
    const existing = mainOfTarget.get(target)
    if (existing !== undefined) return existing
    const processInstanceId = `main-${randomUUID()}`
    mainOfTarget.set(target, processInstanceId)
    mainTargets.set(processInstanceId, target)
    const binding = registry.registerMain(processInstanceId, () => deps.resolveSessionIdOf(target))
    const payload: BridgeBootstrapPayload = {
      address,
      runtimeEpoch: binding.runtimeEpoch,
      processInstanceId,
      ticket: binding.ticket,
      kind: 'main',
    }
    try {
      const commands = await target.getCommands()
      if (!commands.some((c) => c.name === HOST_BRIDGE_BOOTSTRAP_COMMAND)) {
        log('host-bridge bootstrap skipped: command not registered', { processInstanceId })
        return processInstanceId
      }
      await target.prompt(`/${HOST_BRIDGE_BOOTSTRAP_COMMAND} ${encodeBootstrapArg(payload)}`)
    } catch (err) {
      log('host-bridge bootstrap dispatch failed', { processInstanceId, error: err instanceof Error ? err.message : String(err) })
    }
    return processInstanceId
  }

  return {
    server,
    router,
    setConnectionClosedHandler(handler: (processInstanceId: string, kind: 'main' | 'subagent', binding?: Binding) => void): void {
      connectionClosedHandler = handler
    },
    async start(): Promise<void> {
      await server.listen()
    },
    async stop(): Promise<void> {
      await server.close()
    },
    attachMain(target: BootstrapTarget): string {
      void attachMain(target)
      return mainOfTarget.get(target) ?? ''
    },
    detachMain(target: BootstrapTarget): void {
      const pid = mainOfTarget.get(target)
      if (pid === undefined) return
      mainOfTarget.delete(target)
      mainTargets.delete(pid)
      server.revoke(pid)
    },
    registerMethod(method: string, registration: MethodRegistration): () => void {
      return router.register(method, registration)
    },
    processInstanceIdOf(target: BootstrapTarget): string | undefined {
      return mainOfTarget.get(target)
    },
    mainProcessInstanceIdForSession(sessionId: string): string | undefined {
      for (const [pid, target] of mainTargets) {
        // MF-6：跳过已退出 client 的登记残留（pi 异常退出经 destroySession → detachMain
        // 撤销；此处兜底防死 client 占位会话路由）。
        if ((target as { exited?: boolean }).exited === true) continue
        if (deps.resolveSessionIdOf(target) === sessionId) return pid
      }
      return undefined
    },
    isMainReady(sessionId: string): boolean {
      const pid = this.mainProcessInstanceIdForSession(sessionId)
      if (pid === undefined) return false
      const conn = server.connectionOf(pid)
      return conn !== undefined && !conn.closed && conn.handlersReadyGeneration !== undefined
    },
    callPiForSession(sessionId, method, params, options) {
      const pid = this.mainProcessInstanceIdForSession(sessionId)
      if (pid === undefined) {
        return Promise.reject(
          new ChannelRpcError({
            code: 'not_connected',
            message: `no main pi bridge connection for session ${sessionId}`,
            method,
            requestId: '',
            outcome: 'not_sent',
          }),
        )
      }
      return server.callPi(pid, method, params, options)
    },
  }
}
