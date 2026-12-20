import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  createEmptyOutboxState,
  OUTBOX_FILE_NAME,
  type OutboxMessage,
  type OutboxPresenceProbe,
  type OutboxState,
} from '@zhushanwen/session-delivery'
import { isRegularFileSync, specialFileKindOf } from '@zhushanwen/extension-protocol/fs-guard'
import { extractLastMessageId, isMessageId } from '@taiji/shared'
import { getSessionStoreDir } from '@taiji/shared/paths'
import { assertPiSessionId } from '@taiji/shared/session-store-paths'
import { isEnoent } from '../../utils/errors.js'
import { atomicWrite } from '../../utils/fs-utils.js'
import { quarantineCorruptFile } from '../../utils/json-store.js'
import { piContentText } from '../../infra/pi/pi-protocol.js'

/**
 * outbox 存储（消息域 L2）：状态变换全部走 @zhushanwen/session-delivery outbox.ts 契约
 * 纯函数，本文件只管磁盘 IO 与存在性探测的最小接线。
 */

/** 同步形态的 outbox 存储端口（契约 OutboxStorage 的同步版；调用方要 Promise 形态自行包一层）。 */
export interface SyncOutboxStorage { // oe-exempt:20261221:wip:L2 存储层先行交付，消费方在 L3 startup-wiring
  load(sessionId: string): OutboxState
  save(sessionId: string, state: OutboxState): void
}

export interface OutboxStoreOptions { // oe-exempt:20261221:wip:L2 存储层先行交付，消费方在 L3 startup-wiring
  /** 数据根目录（测试注入）；缺省 getDataDir() 推导。 */
  dataDir?: string
}

/**
 * 每 session 一个 outbox.json（session 存储树镜像推导，ADR-0141；paths.ts 具名函数
 * 正式登记留 L6）。load：缺失/损坏 → 隔离留底 + 空态不抛；save：tmp+rename 原子写，
 * 失败上抛由调用方显式上报。
 */
export function createOutboxStore(options: OutboxStoreOptions = {}): SyncOutboxStorage { // oe-exempt:20261221:wip:L2 存储层先行交付，消费方在 L3 startup-wiring
  const outboxFileOf = (sessionId: string): string => {
    assertPiSessionId(sessionId)
    return join(getSessionStoreDir(options.dataDir), sessionId, OUTBOX_FILE_NAME)
  }
  return {
    load(sessionId) {
      const file = outboxFileOf(sessionId)
      if (existsSync(file) && !isRegularFileSync(file)) {
        // [C05-3] FIFO/socket/device 不 open（readFileSync 开 FIFO 永久挂起无墙钟可依，ADR-0190）
        quarantineCorruptFile(file, { tag: 'outbox-store', reason: `not a regular file (${specialFileKindOf(file)})`, cause: new Error('non-regular file') })
        return createEmptyOutboxState()
      }
      let raw: string
      try {
        raw = readFileSync(file, 'utf8')
      } catch (e) {
        if (!isEnoent(e)) quarantineCorruptFile(file, { tag: 'outbox-store', reason: 'read failed', cause: e })
        return createEmptyOutboxState()
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch (e) {
        quarantineCorruptFile(file, { tag: 'outbox-store', reason: 'parse failed', cause: e })
        return createEmptyOutboxState()
      }
      if (isOutboxStateShape(parsed)) return parsed
      quarantineCorruptFile(file, { tag: 'outbox-store', reason: 'shape mismatch', cause: new Error('not an OutboxState') })
      return createEmptyOutboxState()
    },
    save(sessionId, state) {
      const file = outboxFileOf(sessionId)
      const dir = dirname(file)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      atomicWrite(file, JSON.stringify(state, null, 2))
    },
  }
}

function isOutboxMessageShape(value: unknown): value is OutboxMessage {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const m = value as Record<string, unknown>
  return (
    isMessageId(m['messageId']) &&
    typeof m['content'] === 'string' &&
    (m['intent'] === 'steer' || m['intent'] === 'followUp') &&
    typeof m['createdAt'] === 'number' &&
    typeof m['attempted'] === 'boolean'
  )
}

function isOutboxStateShape(value: unknown): value is OutboxState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  if (!Array.isArray(v['pending']) || !v['pending'].every(isOutboxMessageShape)) return false
  const last = v['lastDelivered']
  return last === null || isOutboxMessageShape(last)
}

export interface OutboxPresenceProbeOptions { // oe-exempt:20261221:wip:L2 存储层先行交付，消费方在 L3 startup-wiring
  /** 活跃 pi entries 读取（调用方绑定 pm/sessionId；pi 不可用返回 undefined，同 readActivePiEntries）。 */
  readActivePiEntries: () => Promise<{ entries: readonly unknown[] } | undefined>
}

/**
 * pi entries 来源的存在性探测：user entry 文本 extractMessageId 构建命中集合判
 * present/absent；pi 不可用（client 缺失/查询抛错）→ 恒 unknown，调用方走 deferred
 * 等事件边沿（不设时间窗）。
 */
export async function createOutboxPresenceProbe(options: OutboxPresenceProbeOptions): Promise<OutboxPresenceProbe> { // oe-exempt:20261221:wip:L2 存储层先行交付，消费方在 L3 startup-wiring
  const delivered = await deliveredMessageIdsOf(options.readActivePiEntries)
  if (delivered === null) return () => 'unknown'
  return (messageId) => (delivered.has(messageId) ? 'present' : 'absent')
}

async function deliveredMessageIdsOf(
  read: OutboxPresenceProbeOptions['readActivePiEntries'],
): Promise<Set<string> | null> {
  let entries: readonly unknown[]
  try {
    const result = await read()
    if (!result) return null
    entries = result.entries
  } catch {
    return null
  }
  const ids = new Set<string>()
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) continue
    const v = entry as { type?: unknown; message?: { role?: unknown; content?: unknown } }
    if (v.type !== 'message' || v.message?.role !== 'user') continue
    const id = extractLastMessageId(piContentText(v.message.content))
    if (id !== null) ids.add(id)
  }
  return ids
}
