/**
 * 孙 pi READY 长等待（事件驱动，无墙钟超时）。
 *
 * runtime 收到孙进程有效 hello 后向父连接发 `host.lifecycle` 事件
 * `{ type:'child.ready', childProcessInstanceId }`；READY 前断连/被撤销发
 * `{ type:'child.ready_failed', childProcessInstanceId, reason }`。主 pi 的
 * `host/bridgeReady` 应答与 subagent-core reverse-router 共用本函数结算。
 *
 * 结算表放 globalThis 槽（Symbol.for + version）：esbuild 把非 pi 依赖 inline 进
 * 各扩展 bundle，模块级 Map 会各自分裂；槽同版本共享（版本不一致忽略，按未就绪处理）。
 */
import { getHostBridgeChannel } from './channel'
import type { HostBridgeChannel } from './channel'

const CHILD_READY_SLOT_KEY = 'taiji.pi-bridge.child-ready'
const CHILD_READY_SLOT_VERSION = 1

export type ChildReadySettlement =
  | { state: 'ready' }
  | { state: 'failed'; reason: string }

type Slot = {
  version: number
  settlements: Map<string, ChildReadySettlement>
  waiters: Map<string, Array<(s: ChildReadySettlement) => void>>
  subscribedChannel?: HostBridgeChannel
}

function slot(): Slot {
  const key = Symbol.for(CHILD_READY_SLOT_KEY)
  const existing = (globalThis as Record<string | symbol, unknown>)[key]
  if (typeof existing === 'object' && existing !== null) {
    const rec = existing as Slot
    if (rec.version === CHILD_READY_SLOT_VERSION) return rec
  }
  const created: Slot = {
    version: CHILD_READY_SLOT_VERSION,
    settlements: new Map(),
    waiters: new Map(),
  }
  ;(globalThis as Record<string | symbol, unknown>)[key] = created
  return created
}

function settle(childProcessInstanceId: string, settlement: ChildReadySettlement): void {
  const s = slot()
  s.settlements.set(childProcessInstanceId, settlement)
  const list = s.waiters.get(childProcessInstanceId)
  if (list === undefined) return
  s.waiters.delete(childProcessInstanceId)
  for (const w of list) w(settlement)
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * 早期订阅（MF-4①）：channel 可用（bootstrap connect 成功）即装事实缓存订阅——
 * runtime 的 child.ready 事件可能先于首次 bridgeReady 调用到达，晚订阅会永久丢帧
 * （等待者永挂）。幂等；awaitChildBridgeReady 内部再次调用是 no-op。
 */
export function subscribeHostLifecycle(channel: HostBridgeChannel): void {
  subscribe(channel)
}

function subscribe(channel: HostBridgeChannel): void {
  const s = slot()
  if (s.subscribedChannel === channel) return
  s.subscribedChannel = channel
  channel.on('host.lifecycle', (payload) => {
    if (!isRecord(payload)) return
    const childId = payload.childProcessInstanceId
    if (typeof childId !== 'string' || childId === '') return
    if (payload.type === 'child.ready') settle(childId, { state: 'ready' })
    else if (payload.type === 'child.ready_failed') {
      settle(childId, {
        state: 'failed',
        reason: typeof payload.reason === 'string' ? payload.reason : 'child bridge failed before ready',
      })
    }
  })
}

/**
 * 等待孙 pi READY。事件未到达时挂起普通 promise（无超时、不判死）。
 * 通道未装配（standalone / 旧 host）时 reject `not_connected`。
 */
export function awaitChildBridgeReady(childProcessInstanceId: string): Promise<ChildReadySettlement> {
  const channel = getHostBridgeChannel()
  if (channel === undefined) {
    return Promise.reject(
      Object.assign(new Error('host bridge channel not configured'), { code: 'not_connected' }),
    )
  }
  subscribe(channel)
  const s = slot()
  const known = s.settlements.get(childProcessInstanceId)
  if (known !== undefined) return Promise.resolve(known)
  return new Promise<ChildReadySettlement>((resolve) => {
    const list = s.waiters.get(childProcessInstanceId) ?? []
    list.push(resolve)
    s.waiters.set(childProcessInstanceId, list)
  })
}
