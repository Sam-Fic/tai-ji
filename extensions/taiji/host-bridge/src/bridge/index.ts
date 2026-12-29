/**
 * Host Bridge pi 侧装配：bootstrap 内部命令 + session 级方法注册 + handlers_ready。
 *
 * 时序（设计 §7）：
 * - runtime 经 stdin 内部命令 `/__taiji_host_bridge_bootstrap__ <base64(JSON)>` 下发
 *   独立票据；handler 连接 socket 并 hello/hello_ok 握手（唯一 READY 事实）；
 * - 每次 session_start 完成 session 级方法注册后发 `handlers_ready` 事件（带
 *   generation）——runtime 空窗调用挂起 pending promise 等此事件结算（不超时、不判死）；
 * - session_shutdown 注销 session 级方法并清空会话期状态（handler 不捕获失效旧 ctx）；
 * - 重复 bootstrap 且当前 READY 幂等，不重建连接。
 *
 * 进程槽（MF-1-11）：全部模块状态存 globalThis[Symbol.for] 槽（与 PiBridgeClient /
 * deferred-methods 同范式）。pi reload（loader moduleCache:false 重求值）会重建模块级
 * let，模块级状态复位 → generation 回 1 被 runtime 代际水位拒收 → bridge 永久不可
 * READY（runtime→pi 控制调用无超时挂死）。槽延续使 generation 跳 reload 单调递增、
 * currentSession/client 跨 reload 可见（session_shutdown 先注销再清空会话期状态，
 * 重加载后不重复注销不漏注销）。
 *
 * command ctx 生命周期（MF-1-3）：bootstrap 命令 handler 的 ctx 只在当前 session 有效
 * （pi 1.8 在 switch/new/fork/reload 后 invalidate，navigateTree 先 assertActive）；
 * session_shutdown 清 latestCommandCtx，失效时 navigate_tree 抛 method_unavailable
 * （消息含 stale after session replacement）。该错误在调用 navigateTree 之前抛、零副作用：
 * runtime 侧 callPiBridge 仍然上抛（outcome=answered），由撤回 / 编辑重发两编排的
 * catch 分支以 isStaleNavigateRejection 识别后回退 `/__taiji_nav__` 命令链（每次现场
 * 生成 command ctx，天然不 stale）；其余 answered 失败仍按明确失败 nav-failed 处理。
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

/** 进程槽内状态形状（generation 跨 reload 单调递增；client / currentSession 跨 reload 可见）。 */
type BridgeRuntimeState = {
  version: number
  latestCommandCtx: ExtensionCommandContext | undefined
  currentSession: SessionState | undefined
  generation: number
  client: PiBridgeClient | undefined
  piRef: ExtensionAPI | undefined
}

const PROCESS_STATE_SLOT_KEY = 'taiji.pi-host-bridge.runtime'
const PROCESS_STATE_SLOT_VERSION = 1

/** 进程级运行时状态槽（Symbol.for 跨 bundle/reload 延续；version 校验防跨版本错配）。 */
function runtimeState(): BridgeRuntimeState {
  const holder = globalThis as Record<string | symbol, unknown>
  const key = Symbol.for(PROCESS_STATE_SLOT_KEY)
  const existing = holder[key]
  if (typeof existing === 'object' && existing !== null) {
    const rec = existing as Partial<BridgeRuntimeState>
    if (rec.version !== PROCESS_STATE_SLOT_VERSION) {
      throw new Error(
        `host bridge runtime slot version mismatch (slot=${String(rec.version)} expected=${PROCESS_STATE_SLOT_VERSION}); ` +
          'a different pi-host-bridge build already claimed this process slot',
      )
    }
    return existing as BridgeRuntimeState
  }
  const fresh: BridgeRuntimeState = {
    version: PROCESS_STATE_SLOT_VERSION,
    latestCommandCtx: undefined,
    currentSession: undefined,
    generation: 0,
    client: undefined,
    piRef: undefined,
  }
  holder[key] = fresh
  return fresh
}

const state = runtimeState()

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

/** 会话替换/reload 后 command ctx 失效的可识别错误（runtime 的 isStaleNavigateRejection 识别后回退命令链）。 */
function staleCommandCtxError(): Error {
  return Object.assign(
    new Error('navigateTree unavailable: command ctx stale after session replacement or reload'),
    { code: 'method_unavailable' },
  )
}

function emitHandlersReady(): void {
  if (state.client === undefined || state.client.state !== 'ready') return
  state.generation += 1
  state.client.emitEvent('host.lifecycle', {
    type: 'handlers_ready',
    sessionId: state.currentSession?.sessionId ?? '',
    generation: state.generation,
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
  if (state.piRef !== undefined) offs.push(registerCrossSessionSend(state.piRef))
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
      const commandCtx = state.latestCommandCtx
      if (commandCtx === undefined) throw staleCommandCtxError()
      const nav: unknown = readMember(commandCtx, 'navigateTree')
      if (typeof nav !== 'function') {
        throw Object.assign(new Error('navigateTree unavailable in this context'), { code: 'method_unavailable' })
      }
      let result: unknown
      try {
        result = await (
          nav as (id: string, opts?: { summarize?: boolean; label?: string }) => Promise<unknown>
        ).call(commandCtx, p.entryId, { summarize: false, label })
      } catch (error) {
        // pi 1.8 command ctx assertActive：session 替换/reload 后抛"stale after session
        // replacement"——归为 stale command ctx 错误并就地失效，runtime 回退命令链重建导航。
        const message = error instanceof Error ? error.message : String(error)
        if (message.includes('stale after session replacement')) {
          state.latestCommandCtx = undefined
          const stale = staleCommandCtxError()
          stale.message = `${stale.message} (${message})`
          throw stale
        }
        throw error
      }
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
  state.piRef = pi
  pi.registerCommand(HOST_BRIDGE_BOOTSTRAP_COMMAND, {
    description: 'Internal: bootstrap the taiji host bridge connection (ticket delivered by runtime)',
    handler: async (args: string, commandCtx: ExtensionCommandContext) => {
      // 命令上下文捕获（MF-2）：pi 1.8.0 的 navigateTree 只挂 createCommandContext()
      // （runner.js:760，session_start 事件上下文无此成员）——bootstrap 是本扩展唯一
      // 命令入口，其 handler 第二参即 ExtensionCommandContext（guarded lazy getters
      // 读时求值）。navigate_tree bridge handler 由此取 navigate 能力；ctx 只在本
      // session 有效（session_shutdown 清空，失效归 method_unavailable + stale 消息）。
      state.latestCommandCtx = commandCtx
      const payload: BridgeBootstrapPayload = decodeBootstrapArg(args)
      const existing = state.client
      if (existing !== undefined && existing.state === 'ready' && existing.processInstanceId === payload.processInstanceId) {
        return // 相同 bootstrap 重复到达且当前 READY：幂等，不重建连接
      }
      state.client = installPiBridgeClient(payload)
      await state.client.connect()
      // MF-4①：channel 可用即订阅 host.lifecycle 事实缓存——child.ready 先于首次
      // bridgeReady 调用到达不丢失（事件驱动结算，无轮询）。
      subscribeHostLifecycle(state.client)
      installDeferredMethods(state.client)
      const session = state.currentSession
      if (session !== undefined) {
        for (const off of session.unregister) off()
        state.currentSession = { ...session, unregister: registerSessionMethods(session.ctx) }
        emitHandlersReady()
      }
    },
  })

  pi.on('session_start', async (_event: unknown, ctx: ExtensionContext) => {
    for (const off of state.currentSession?.unregister ?? []) off()
    const unregister = registerSessionMethods(ctx)
    state.currentSession = { ctx, sessionId: sessionIdOf(ctx), unregister }
    if (getHostBridgeChannel()?.state === 'ready') emitHandlersReady()
  })

  pi.on('session_shutdown', async () => {
    for (const off of state.currentSession?.unregister ?? []) off()
    // 会话期状态整体清空：不留 stale ctx / sessionId（重复 bootstrap 不复用旧 ctx）；
    // command ctx 同属旧 session，同步失效（下一次 navigate_tree 报 stale 走命令链）。
    state.currentSession = undefined
    state.latestCommandCtx = undefined
    // MF-7：注销 session 级 handler 时同步失效 server 端代际（switch_session 空窗可见，
    // isMainReady 转 false；已挂起 waiter 保留等新代际，不失败）。
    state.client?.emitEvent('host.lifecycle', { type: 'handlers_unready' })
  })

}
