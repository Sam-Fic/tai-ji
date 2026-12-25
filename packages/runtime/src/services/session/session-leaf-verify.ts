/**
 * 活跃路径核对（filelog F-12 / prune A1-1）：同步 reply 之后的异步核对段。
 * services 层会话域——祖先链核对 / 导航判定 / pathVersion 递增 / 重建快照广播都在本模块；
 * transport 只经 `SessionChatLogPort.verifyLeafAfterReply`（FileLogService 实装）交请求快照
 * 与窗口，不做业务决策（runtime-layering §2）。
 *
 * [消息域两态内核] 旧 prune A3-2 的「lastPiEntryId 在册退回 + 文件链 8 跳向上猜锚」回退链
 * 已删——pi session 文件只有 pi 一个写者，猜链是对不存在的 taiji 侧尾部写入的补偿。游标
 * 失效（Entry not found）显式处理：无游标重拉一次全量快照（pi 权威读侧，不猜父链）；全量
 * 重拉仍失败或无应答 → 上报错误、保留同步快照。良性竞争判定只留一条：「文件尾是 pi 叶子
 * 祖先 → 不判导航」（fileTailIsAncestor，基于 pi 返回的 entries 本体，无链猜测）。
 */
import type { ServerMessage } from '@taiji/shared'
import type { ChatLogSnapshotView, SessionChatLogPort } from '../ports/session-chat-log.js'
import { buildSessionSnapshotReply } from './session-snapshot.js'

/** [prune C7-6] 本文件依赖契约，不对外导出。 */
interface SessionLeafVerifyDeps { // oe-exempt:20261202:framework:快照核对依赖契约，单实现常态
  chatLog: SessionChatLogPort
  /** 触发请求的窗口参数（filelog F-12）：导航重建的推送快照沿用同一窗口，防默认窗口缩回覆盖请求窗口。 */
  window?: { limitTurns?: number; maxBytes?: number }
  getPiEntries(sessionId: string, since?: string): Promise<{ entries: unknown[]; leafId: string | null } | undefined>
  publish(sessionId: string, frame: ServerMessage): void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 「文件尾是 pi 叶子祖先 → 不判导航」单条判定：沿 pi 返回的 entries 本体从 pi 叶子向上走
 * parentId 链，命中文件尾（含自等）= 同步快照落后于 pi 的良性竞争（文件快照是 pi 叶子的
 * 祖先前缀），不翻转路径；否则 = pi 叶子明确导航（离同步快照所在分支），判导航。
 */
function fileTailIsAncestor(fileLeaf: string | undefined, leafId: string | null, entries: readonly unknown[]): boolean {
  if (leafId === (fileLeaf ?? null)) return true
  if (leafId === null || fileLeaf === undefined) return false
  const byId = new Map<string, Record<string, unknown>>()
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry['id'] !== 'string') continue
    byId.set(entry['id'], entry)
  }
  const seen = new Set<string>()
  let current: string | null = leafId
  while (current !== null && !seen.has(current)) {
    if (current === fileLeaf) return true
    seen.add(current)
    const entry = byId.get(current)
    current = entry !== undefined && typeof entry['parentId'] === 'string' ? entry['parentId'] : null
  }
  return false
}

function isEntryNotFound(error: unknown): boolean {
  return error instanceof Error && error.message.includes('Entry not found')
}

type LeafEntries = { entries: unknown[]; leafId: string | null }

/**
 * 拉取核对数据源：优先按文件尾游标增量读；游标失效（Entry not found——pi 已导航/裁剪，
 * 游标不在其认知内）→ 不猜父链，显式无游标重拉一次全量快照。全量重拉仍抛错或 pi 无应答
 * → 上报错误（warn），调用方保留同步快照原样不动。
 */
async function fetchLeafEntries(
  sessionId: string,
  fileLeaf: string | undefined,
  disposed: () => boolean,
  deps: SessionLeafVerifyDeps,
): Promise<LeafEntries | undefined> {
  try {
    return await deps.getPiEntries(sessionId, fileLeaf) // 显式请求无应答：无可核对内容，同步快照原样保留
  } catch (error) {
    if (!isEntryNotFound(error)) {
      console.warn('[chat-log] leaf verification failed; synchronous snapshot retained', { sessionId, error })
      return undefined
    }
    // 游标失效：无游标全量重拉一次（pi 权威读侧；不猜父链、不沿文件链构造锚）
    if (disposed()) return undefined
    try {
      return await deps.getPiEntries(sessionId)
    } catch (fullError) {
      console.warn('[chat-log] leaf verification failed; synchronous snapshot retained', { sessionId, error: fullError })
      return undefined
    }
  }
}

function publishRebuiltSnapshot(sessionId: string, leafId: string | null, deps: SessionLeafVerifyDeps): void {
  const rebuilt = deps.chatLog.snapshot(sessionId, {
    leafEntryId: leafId,
    ...(deps.window?.limitTurns !== undefined ? { limitTurns: deps.window.limitTurns } : {}),
    ...(deps.window?.maxBytes !== undefined ? { maxBytes: deps.window.maxBytes } : {}),
    includeOversizeBodies: false,
    checkIdentity: false,
  })
  if (rebuilt === undefined) return
  // [prune RV-8] 导航重建遇读失败走单一降级出口（B5-2/C7-1 同一口径）：持有上一良好快照
  // （不广播、不推空快照）+ warn——bumpPathVersion 已清空快照缓存时，重建读失败会装配出
  // 「messages:[] + known-empty」形态，被剥掉 readFailed 后当成功快照广播会让 core 按
  // 规则 1 整体清空对话流。恢复可读后的下次快照由正常路径收敛。
  if (rebuilt.readFailed !== undefined) { // PRUNE4-RV8-REBUILD-READFAILED-HOLD
    console.warn('[chat-log] leaf-verify rebuild hit a read failure; synchronous snapshot retained', { sessionId, error: rebuilt.readFailed })
    return
  }
  deps.publish(sessionId, {
    type: 'session.snapshot',
    payload: buildSessionSnapshotReply(sessionId, rebuilt),
  })
}

/**
 * 同步 reply 之后的异步核对段。只读活跃 pi，不 ensureActive；
 * 文件在回复后继续增长属于良性竞争，只有 pi leaf 明确导航才翻转路径并广播新快照。
 *
 * [prune A1-1] 每次 await 之后复查会话在场（尾读器未 dispose）：销毁后的迟到 continuation
 * 不得经 bumpPathVersion 的 ensure 复活僵尸 reader，也不得向已销毁会话广播。
 */
export async function verifySessionLeafAfterReply(
  sessionId: string,
  cut: ChatLogSnapshotView,
  deps: SessionLeafVerifyDeps,
): Promise<void> {
  if (cut.pathVersion === undefined) return
  const pathVersion = cut.pathVersion
  const fileLeaf = cut.leafEntryId ?? undefined
  // 在场复查（A1-1）：hasTailState 缺省成员的 mock 形态无法判定 → 按「未销毁」放行（既有行为）。
  const disposed = (): boolean => deps.chatLog.hasTailState?.(sessionId) === false
  const fetched = await fetchLeafEntries(sessionId, fileLeaf, disposed, deps)
  if (fetched === undefined) return
  if (disposed()) return // PRUNE2-A1-1-ALIVE-RECHECK
  if (fileTailIsAncestor(fileLeaf, fetched.leafId, fetched.entries)) return
  const current = deps.chatLog.pathVersion?.(sessionId)
  if (current !== undefined && (current.instance !== pathVersion.instance || current.n !== pathVersion.n)) return
  deps.chatLog.bumpPathVersion?.(sessionId)
  publishRebuiltSnapshot(sessionId, fetched.leafId, deps)
}
