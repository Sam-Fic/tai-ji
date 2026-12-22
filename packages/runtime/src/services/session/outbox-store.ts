import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  createEmptyOutboxState,
  type OutboxMessage,
  type OutboxPresenceProbe,
  type OutboxState,
  type OutboxStorage,
} from '@zhushanwen/session-delivery'
import { isRegularFileSync, specialFileKindOf } from '@zhushanwen/extension-protocol/fs-guard'
import { extractLastMessageId, isMessageId } from '@taiji/shared'
import { getSessionOutboxPath } from '@taiji/shared/paths'
import { isEnoent } from '../../utils/errors.js'
import { atomicWrite } from '../../utils/fs-utils.js'
import { quarantineCorruptFile } from '../../utils/json-store.js'
import { piContentText } from '../../infra/pi/pi-protocol.js'

/**
 * outbox 存储（消息域 L2）：状态变换全部走 @zhushanwen/session-delivery outbox.ts 契约
 * 纯函数，本文件只管磁盘 IO 与存在性探测的最小接线。
 */

const OUTBOX_JSON_INDENT_SPACES = 2

export interface OutboxStoreOptions {
  /** 数据根目录（测试注入）；缺省 getDataDir() 推导。 */
  dataDir?: string
}

/**
 * 每 session 一个 outbox.json（路径单源 = shared getSessionOutboxPath，ADR-0141）。
 * load：缺失/损坏 → 隔离留底 + 空态不抛；save：tmp+rename 原子写，失败上抛由调用方显式上报。
 */
export function createOutboxStore(options: OutboxStoreOptions = {}): OutboxStorage {
  const outboxFileOf = (sessionId: string): string => getSessionOutboxPath(sessionId, options.dataDir)
  return {
    load(sessionId) {
      const file = outboxFileOf(sessionId)
      if (existsSync(file) && !isRegularFileSync(file)) {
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
      atomicWrite(file, JSON.stringify(state, null, OUTBOX_JSON_INDENT_SPACES))
    },
  }
}

function isOutboxImageShape(value: unknown): value is { data: string; mimeType: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const i = value as Record<string, unknown>
  return typeof i['data'] === 'string' && typeof i['mimeType'] === 'string'
}

function isOutboxMessageShape(value: unknown): value is OutboxMessage {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const m = value as Record<string, unknown>
  if (m['images'] !== undefined) {
    if (!Array.isArray(m['images']) || !m['images'].every(isOutboxImageShape)) return false
  }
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

export interface OutboxPresenceProbeOptions {
  /** 活跃 pi entries 读取（调用方绑定 pm/sessionId；pi 不可用返回 undefined，同 readActivePiEntries）。 */
  readActivePiEntries: () => Promise<{ entries: readonly unknown[] } | undefined>
}

/**
 * pi entries 来源的存在性探测：user entry 文本 extractMessageId 构建命中集合判
 * present/absent；pi 不可用（client 缺失/查询抛错）→ 恒 unknown，调用方走 deferred
 * 等事件边沿（不设时间窗）。
 */
export async function createOutboxPresenceProbe(options: OutboxPresenceProbeOptions): Promise<OutboxPresenceProbe> {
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
