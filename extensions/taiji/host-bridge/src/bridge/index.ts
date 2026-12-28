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
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from '@earendil-works/pi-coding-agent'
import {
  HOST_BRIDGE_BOOTSTRAP_COMMAND,
  decodeBootstrapArg,
  getHostBridgeChannel,
  HOST_BRIDGE_PROTOCOL_VERSION,
  installDeferredMethods,
  subscribeHostLifecycle,
  type BridgeBootstrapPayload,
} from '@zhushanwen/extension-protocol/host-bridge'
import { SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'
import { assertCrossSessionSendDetails } from '@zhushanwen/extension-protocol/contracts'
import { installPiBridgeClient, type PiBridgeClient } from './client'

const OWNER = 'pi-host-bridge'

type SessionState = {
  ctx: ExtensionContext
  sessionId: string
  unregister: Array<() => void>
}

/** 最近一次 bootstrap 命令上下文（navigateTree 能力持有面；重 bootstrap 覆盖）。 */
let latestCommandCtx: ExtensionCommandContext | undefined
/** 当前会话态（bootstrap 与 session_start 谁后到都据此发 handlers_ready）。 */
let currentSession: SessionState | undefined
let generation = 0
let client: PiBridgeClient | undefined
let piRef: ExtensionAPI | undefined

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
  // 延迟方法（其他扩展 mount 期经 registerDeferredMethod 登记的提供者）——bootstrap
  // 后与每次 session_start 都重 flush（channel.registerMethod 同 owner 幂等覆盖）。
  installDeferredMethods(ch)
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
      // label 闭集校验（与旧命令链 host-commands.ts NAV_LABEL 闭集同构手抄，缺省 revoked）
      const NAV_LABELS = ['taiji:revoked', 'taiji:edited'] as const
      const label = typeof p.label === 'string' && (NAV_LABELS as readonly string[]).includes(p.label)
        ? p.label
        : 'taiji:revoked'
      const nav: unknown = readMember(latestCommandCtx, 'navigateTree')
      if (typeof nav !== 'function') {
        throw Object.assign(new Error('navigateTree unavailable in this context'), { code: 'method_unavailable' })
      }
      const result: unknown = await (
        nav as (id: string, opts?: { summarize?: boolean; label?: string }) => Promise<unknown>
      ).call(latestCommandCtx, p.entryId, { summarize: false, label })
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
    // MF-11：details 契约断言 fail-closed（对齐旧命令链 internals/host-commands.ts：
    // 畸形 details 不写 session；同源函数经 extension-protocol/contracts 子出口，无手抄）。
    let details: unknown
    try {
      details = assertCrossSessionSendDetails(p.details)
    } catch (error) {
      throw Object.assign(
        new Error(`session.inject_custom_message rejected details: ${error instanceof Error ? error.message : String(error)}`),
        { code: 'invalid_params' },
      )
    }
    pi.sendMessage(
      {
        customType: SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE,
        content: p.content,
        display: true,
        details,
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
    handler: async (args: string, commandCtx: ExtensionCommandContext) => {
      // 命令上下文捕获（MF-2）：pi 1.8.0 的 navigateTree 只挂 createCommandContext()
      // （runner.js:760，session_start 事件上下文无此成员）——bootstrap 是本扩展唯一
      // 命令入口，其 handler 第二参即 ExtensionCommandContext，长期可用（guarded lazy
      // getters 读时求值）。navigate_tree bridge handler 由此取 navigate 能力。
      latestCommandCtx = commandCtx
      const payload: BridgeBootstrapPayload = decodeBootstrapArg(args)
      const existing = client
      if (existing !== undefined && existing.state === 'ready' && existing.processInstanceId === payload.processInstanceId) {
        return // 相同 bootstrap 重复到达且当前 READY：幂等，不重建连接
      }
      client = installPiBridgeClient(payload)
      await client.connect()
      // MF-4①：channel 可用即订阅 host.lifecycle 事实缓存——child.ready 先于首次
      // bridgeReady 调用到达不丢失（事件驱动结算，无轮询）。
      subscribeHostLifecycle(client)
      installDeferredMethods(client)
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
    // MF-7：注销 session 级 handler 时同步失效 server 端代际（switch_session 空窗可见，
    // isMainReady 转 false；已挂起 waiter 保留等新代际，不失败）。
    client?.emitEvent('host.lifecycle', { type: 'handlers_unready' })
  })

}
