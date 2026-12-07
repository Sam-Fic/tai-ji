/**
 * 活跃路径核对（filelog F-12 / prune A1-1、A3-2）：同步 reply 之后的异步核对段。
 * services 层会话域——祖先链核对 / 导航 vs 良性竞争判定 / pathVersion 递增 / 重建快照
 * 广播都在本模块；transport 只经 `SessionChatLogPort.verifyLeafAfterReply`（FileLogService
 * 实装）交请求快照与窗口，不做业务决策（runtime-layering §2）。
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

/** [prune A3-2] 文件链向上回溯的有界跳数：会话文件是线性 append-only，正常链深远小于此；只用于找「pi 认识的锚」。 */
const LEAF_RETRY_MAX_HOPS = 8

/**
 * 同步 reply 之后的异步核对段。只读活跃 pi，不 ensureActive；
 * 文件在回复后继续增长属于良性竞争，只有 pi leaf 明确导航才翻转路径并广播新快照。
 *
 * [prune A1-1] 每次 await 之后复查会话在场（尾读器未 dispose）：销毁后的迟到 continuation
 * 不得经 bumpPathVersion 的 ensure 复活僵尸 reader，也不得向已销毁会话广播。
 *
 * [prune A3-2] Entry not found 的回退可达化：① 退回处理链上持续登记的「最后一个 pi 已确认
 * entry id」（配对成功即登记，见 TailReader.buildPairedFrame；核对成功也回填，见下）；
 * ② 不在册时沿**文件链**向上找 pi 认识的锚（文件尾是 pi 不认识的行时，其 parent 必是 pi
 * 写出的真实 entry）——两条回退都命中后，pi 叶子若在文件链上（含未知尾行的前缀段）= 文件
 * 领先的良性竞争，不判导航、不递增 pathVersion、不重广播相同内容的快照。
 */
type LeafEntries = { entries: unknown[]; leafId: string | null }

// [prune A3-2] Entry not found 的回退：① 退回处理链上持续登记的「最后一个 pi 已确认
// entry id」；② 不在册时沿**文件链**向上找 pi 认识的锚（文件尾是 pi 不认识的行时，其
// parent 必是 pi 写出的真实 entry）。两条回退都命中后由调用方判定良性竞争。
function leafRetryCandidates(
  sessionId: string,
  fileLeaf: string | undefined,
  deps: SessionLeafVerifyDeps,
): { candidates: string[]; fileChain: string[] } {
  const candidates: string[] = []
  const lastPiEntryId = deps.chatLog.lastPiEntryId?.(sessionId)
  if (lastPiEntryId !== undefined && lastPiEntryId !== fileLeaf) candidates.push(lastPiEntryId)
  let cursorId: string | undefined = fileLeaf
  const fileChain = cursorId !== undefined ? [cursorId] : []
  for (let hop = 0; hop < LEAF_RETRY_MAX_HOPS && cursorId !== undefined; hop += 1) {
    const parent = deps.chatLog.fileParentEntryId?.(sessionId, cursorId) // PRUNE2-A3-2-CHAIN-RETRY
    if (parent === undefined || fileChain.includes(parent)) break
    cursorId = parent
    fileChain.push(parent)
    if (!candidates.includes(parent)) candidates.push(parent)
  }
  return { candidates, fileChain }
}

async function retryLeafEntries(
  sessionId: string,
  fileLeaf: string | undefined,
  disposed: () => boolean,
  deps: SessionLeafVerifyDeps,
  notFoundError: unknown,
): Promise<{ result: LeafEntries; fileChain: string[] } | undefined> {
  if (disposed()) return undefined // PRUNE2-A1-1-ALIVE-RECHECK
  const { candidates, fileChain } = leafRetryCandidates(sessionId, fileLeaf, deps)
  for (const since of candidates) {
    try {
      const result = await deps.getPiEntries(sessionId, since)
      if (result !== undefined) return { result, fileChain }
      break
    } catch (retryError) {
      if (!isEntryNotFound(retryError)) {
        console.warn('[chat-log] leaf verification retry failed; synchronous snapshot retained', { sessionId, error: retryError })
        return undefined
      }
    }
    if (disposed()) return undefined
  }
  console.warn('[chat-log] leaf verification failed; synchronous snapshot retained', { sessionId, error: notFoundError })
  return undefined
}

async function fetchLeafEntries(
  sessionId: string,
  fileLeaf: string | undefined,
  disposed: () => boolean,
  deps: SessionLeafVerifyDeps,
): Promise<{ result: LeafEntries; fileChain: string[] } | undefined> {
  try {
    const result = await deps.getPiEntries(sessionId, fileLeaf)
    return result === undefined ? undefined : { result, fileChain: [] } // 显式请求无应答：无可核对内容，同步快照原样保留
  } catch (error) {
    if (!isEntryNotFound(error)) {
      console.warn('[chat-log] leaf verification failed; synchronous snapshot retained', { sessionId, error })
      return undefined
    }
    return retryLeafEntries(sessionId, fileLeaf, disposed, deps, error)
  }
}

function recordLeafAnchor(deps: SessionLeafVerifyDeps, sessionId: string, result: LeafEntries): void {
  const latestEntryId = result.entries.at(-1)
  if (latestEntryId !== undefined && typeof latestEntryId === 'object' && latestEntryId !== null
    && typeof (latestEntryId as Record<string, unknown>)['id'] === 'string') {
    deps.chatLog.notePiEntryId?.(sessionId, (latestEntryId as Record<string, unknown>)['id'] as string)
    return
  }
  if (typeof result.leafId === 'string') {
    // [prune A3-2] entries 为空时 pi 叶子本身也是 pi 认识的锚：回填登记，下一次核对的重试
    // 直接可用（不再依赖「恰有非空 entries」才在册）。
    deps.chatLog.notePiEntryId?.(sessionId, result.leafId)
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
  const { result, fileChain } = fetched
  if (disposed()) return // PRUNE2-A1-1-ALIVE-RECHECK
  recordLeafAnchor(deps, sessionId, result)
  if (fileTailIsAncestor(fileLeaf, result.leafId, result.entries)) return
  // [prune A3-2] pi 叶子在文件链上（本核对的回退沿文件链走过它）= 文件领先且尾部含 pi
  // 不认识的行——同步快照保留，不判导航（旧行为把同一状态逐请求判成导航：pathVersion
  // 每请求 +1 并重广播内容完全相同的快照）。
  if (fileChain.includes(result.leafId ?? '')) return // PRUNE2-A3-2-BENIGN-CHAIN
  const current = deps.chatLog.pathVersion?.(sessionId)
  if (current !== undefined && (current.instance !== pathVersion.instance || current.n !== pathVersion.n)) return
  deps.chatLog.bumpPathVersion?.(sessionId)
  publishRebuiltSnapshot(sessionId, result.leafId, deps)
}
