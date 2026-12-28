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
  HOST_BRIDGE_BOOTSTRAP_COMMAND,
  HOST_BRIDGE_ENDPOINT_FAMILY,
  encodeBootstrapArg,
  type BridgeBootstrapPayload,
} from '@zhushanwen/extension-protocol/host-bridge'
import { getIpcEndpoint } from '@taiji/shared/ipc-endpoint'
import { HostBridgeServer, type BridgeCallIdentity } from './server'
import { MethodRouter, type MethodRegistration } from './method-router'
import { PrincipalRegistry, type Binding } from './principal-registry'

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
}

export type HostBridgeRuntime = {
  server: HostBridgeServer
  router: MethodRouter
  start(): Promise<void>
  stop(): Promise<void>
  attachMain(target: BootstrapTarget): string
  detachMain(target: BootstrapTarget): void
  registerMethod(method: string, registration: MethodRegistration): () => void
  processInstanceIdOf(target: BootstrapTarget): string | undefined
}

export function createHostBridgeRuntime(deps: HostBridgeRuntimeDeps): HostBridgeRuntime {
  const address = getIpcEndpoint().addressFor(deps.dataDir, HOST_BRIDGE_ENDPOINT_FAMILY)
  const registry = new PrincipalRegistry(address)
  const router = new MethodRouter()
  const mainOfTarget = new WeakMap<BootstrapTarget, string>()
  const log = deps.onLog ?? (() => {})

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
    onLog: (msg, detail) => log(msg, detail),
  })

  async function attachMain(target: BootstrapTarget): Promise<string> {
    const existing = mainOfTarget.get(target)
    if (existing !== undefined) return existing
    const processInstanceId = `main-${randomUUID()}`
    mainOfTarget.set(target, processInstanceId)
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
      server.revoke(pid)
    },
    registerMethod(method: string, registration: MethodRegistration): () => void {
      return router.register(method, registration)
    },
    processInstanceIdOf(target: BootstrapTarget): string | undefined {
      return mainOfTarget.get(target)
    },
  }
}
