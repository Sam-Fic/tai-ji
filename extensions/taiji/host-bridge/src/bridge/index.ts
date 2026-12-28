/**
 * Host Bridge pi 侧装配：bootstrap 内部命令 + session 级方法注册 + handlers_ready。
 *
 * 时序（设计 §7）：
 * - runtime 经 stdin 内部命令 `/__taiji_host_bridge_bootstrap__ <base64(JSON)>` 下发
 *   独立票据；handler 连接 socket 并 hello/hello_ok 握手（唯一 READY 事实）；
 * - 每次 session_start 完成 session 级方法注册后发 `handlers_ready` 事件（带
 *   generation）——runtime 空窗调用挂起 pending promise 等此事件结算（不超时、不判死）；
 * - session_shutdown 注销 session 级方法（handler 不捕获失效旧 ctx）；
 * - 重复 bootstrap 且当前 READY 幂等，不重建连接。
 */
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import {
  HOST_BRIDGE_BOOTSTRAP_COMMAND,
  decodeBootstrapArg,
  getHostBridgeChannel,
  HOST_BRIDGE_PROTOCOL_VERSION,
  type BridgeBootstrapPayload,
} from '@zhushanwen/extension-protocol/host-bridge'
import { SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'
import { installPiBridgeClient, type PiBridgeClient } from './client'

const OWNER = 'pi-host-bridge'

type SessionState = {
  ctx: ExtensionContext
  sessionId: string
  unregister: Array<() => void>
}

/** 当前会话态（bootstrap 与 session_start 谁后到都据此发 handlers_ready）。 */
let currentSession: SessionState | undefined
let generation = 0
let client: PiBridgeClient | undefined
let piRef: ExtensionAPI | undefined

/** 孙进程就绪结算表（child.ready / child.ready_failed 事件到达即落定；无墙钟超时）。 */
type ChildSettlement =
  | { state: 'ready' }
  | { state: 'failed'; reason: string }
const childSettlements = new Map<string, ChildSettlement>()
const childWaiters = new Map<string, Array<(s: ChildSettlement) => void>>()
let processMethodsOff: Array<() => void> = []
let lifecycleSubscribed = false

function settleChild(childProcessInstanceId: string, settlement: ChildSettlement): void {
  childSettlements.set(childProcessInstanceId, settlement)
  const waiters = childWaiters.get(childProcessInstanceId)
  if (waiters === undefined) return
  childWaiters.delete(childProcessInstanceId)
  for (const w of waiters) w(settlement)
}

function waitChildReady(childProcessInstanceId: string): Promise<ChildSettlement> {
  const known = childSettlements.get(childProcessInstanceId)
  if (known !== undefined) return Promise.resolve(known)
  return new Promise<ChildSettlement>((resolve) => {
    const list = childWaiters.get(childProcessInstanceId) ?? []
    list.push(resolve)
    childWaiters.set(childProcessInstanceId, list)
  })
}

/** 进程级方法（不随 session 注销）：孙 pi bootstrap 签发与就绪长等待。 */
function registerProcessMethods(): void {
  const ch = getHostBridgeChannel()
  if (ch === undefined) return
  if (!lifecycleSubscribed) {
    lifecycleSubscribed = true
    ch.on('host.lifecycle', (payload) => {
      if (!isRecord(payload)) return
      const childId = payload.childProcessInstanceId
      if (typeof childId !== 'string' || childId === '') return
      if (payload.type === 'child.ready') settleChild(childId, { state: 'ready' })
      else if (payload.type === 'child.ready_failed') {
        settleChild(childId, {
          state: 'failed',
          reason: typeof payload.reason === 'string' ? payload.reason : 'child bridge failed before ready',
        })
      }
    })
  }
  if (processMethodsOff.length > 0) return
  processMethodsOff = [
    ch.registerMethod(OWNER, 'host.openHostBridge', async (params) => {
      const p = paramsRecord(params)
      return ch.call('host.issue_child_bootstrap', p)
    }),
    ch.registerMethod(OWNER, 'host.bridgeReady', async (params) => {
      const p = paramsRecord(params)
      const childId = p.processInstanceId
      if (typeof childId !== 'string' || childId === '') {
        throw Object.assign(new Error('processInstanceId required'), { code: 'invalid_params' })
      }
      const settlement = await waitChildReady(childId)
      if (settlement.state === 'failed') {
        throw Object.assign(new Error(settlement.reason), { code: 'transport_closed' })
      }
      return { ready: true }
    }),
  ]
}

function sessionIdOf(ctx: ExtensionContext): string {
  const manager: unknown = ctx.sessionManager
  if (!isRecord(manager)) return ''
  const getSessionId = manager.getSessionId
  if (typeof getSessionId !== 'function') return ''
  try {
    const id: unknown = (getSessionId as () => unknown).call(manager)
    return typeof id === 'string' ? id : ''
  } catch {
    return ''
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** params 顶层必须是非数组对象（fail-closed guard，之后按字段逐项校验）。 */
function paramsRecord(params: unknown): Record<string, unknown> {
  return isRecord(params) ? params : {}
}

/** 动态读取可选成员（session_start 的 ctx 是 ExtensionContext，navigateTree 只在命令 ctx 上声明）。 */
function readMember(target: unknown, key: string): unknown {
  if (typeof target !== 'object' || target === null) return undefined
  return Reflect.get(target, key) as unknown
}

function emitHandlersReady(): void {
  if (client === undefined || client.state !== 'ready') return
  generation += 1
  client.emitEvent('host.lifecycle', {
    type: 'handlers_ready',
    sessionId: currentSession?.sessionId ?? '',
    generation,
    v: HOST_BRIDGE_PROTOCOL_VERSION,
  })
}

function registerSessionMethods(ctx: ExtensionContext): Array<() => void> {
  const ch = getHostBridgeChannel()
  if (ch === undefined) return []
  const offs: Array<() => void> = []
  if (piRef !== undefined) offs.push(registerCrossSessionSend(piRef))
  offs.push(
    ch.registerMethod(OWNER, 'system_prompt.get_current', async () => {
      const fullText = ctx.getSystemPrompt()
      return { fullText, charCount: fullText.length }
    }),
  )
  offs.push(
    ch.registerMethod(OWNER, 'session.navigate_tree', async (params) => {
      const p = paramsRecord(params)
      if (typeof p.entryId !== 'string' || p.entryId === '') {
        throw Object.assign(new Error('entryId required'), { code: 'invalid_params' })
      }
      const label = typeof p.label === 'string' ? p.label : undefined
      const nav: unknown = readMember(ctx, 'navigateTree')
      if (typeof nav !== 'function') {
        throw Object.assign(new Error('navigateTree unavailable in this context'), { code: 'method_unavailable' })
      }
      const result: unknown = await (
        nav as (id: string, opts?: { summarize?: boolean; label?: string }) => Promise<unknown>
      ).call(ctx, p.entryId, { summarize: false, ...(label !== undefined ? { label } : {}) })
      const cancelled = isRecord(result) && result.cancelled === true
      return { cancelled }
    }),
  )
  return offs
}

function registerCrossSessionSend(pi: ExtensionAPI): () => void {
  const ch = getHostBridgeChannel()
  if (ch === undefined) return () => {}
  return ch.registerMethod(OWNER, 'session.inject_custom_message', async (params) => {
    const p = paramsRecord(params)
    if (typeof p.content !== 'string') {
      throw Object.assign(new Error('content must be a string'), { code: 'invalid_params' })
    }
    if (p.deliverAs !== undefined && p.deliverAs !== 'steer' && p.deliverAs !== 'followUp') {
      throw Object.assign(new Error('deliverAs must be steer or followUp'), { code: 'invalid_params' })
    }
    pi.sendMessage(
      {
        customType: SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE,
        content: p.content,
        display: true,
        details: p.details,
      },
      { triggerTurn: true, ...(p.deliverAs !== undefined ? { deliverAs: p.deliverAs as 'steer' | 'followUp' } : {}) },
    )
    return { accepted: true }
  })
}

export function registerHostBridge(pi: ExtensionAPI): void {
  piRef = pi
  pi.registerCommand(HOST_BRIDGE_BOOTSTRAP_COMMAND, {
    description: 'Internal: bootstrap the taiji host bridge connection (ticket delivered by runtime)',
    handler: async (args: string) => {
      const payload: BridgeBootstrapPayload = decodeBootstrapArg(args)
      const existing = client
      if (existing !== undefined && existing.state === 'ready' && existing.processInstanceId === payload.processInstanceId) {
        return // 相同 bootstrap 重复到达且当前 READY：幂等，不重建连接
      }
      client = installPiBridgeClient(payload)
      await client.connect()
      registerProcessMethods()
      if (currentSession !== undefined) {
        registerSessionMethods(currentSession.ctx)
        emitHandlersReady()
      }
    },
  })

  pi.on('session_start', async (_event: unknown, ctx: ExtensionContext) => {
    for (const off of currentSession?.unregister ?? []) off()
    const unregister = registerSessionMethods(ctx)
    currentSession = { ctx, sessionId: sessionIdOf(ctx), unregister }
    if (getHostBridgeChannel()?.state === 'ready') emitHandlersReady()
  })

  pi.on('session_shutdown', async () => {
    for (const off of currentSession?.unregister ?? []) off()
    if (currentSession !== undefined) currentSession = { ...currentSession, unregister: [] }
  })

}
