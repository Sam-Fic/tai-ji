/**
 * Session 文件历史读取工具
 *
 * 从 .jsonl session 文件解析消息历史。经 ISessionStore port 访问 scanSessions（发现）+
 * convertHistory（翻译，透传 entryIds）。entry → 伪消息映射复用 infra 共享单点
 * mapSessionEntries（converter M3），与 RPC 路径（rebuildHistoryFromEntries）共用单点，
 * by construction 保证两路径覆盖一致（AGENTS.md 关键规则 9：可重开恢复）。
 *
 * 字节预算（crash-resilience §3.3 D5 / 实施计划 u4b-history-budget）：
 * - ①档 getHistoryFromFilePath：statSync 预检超 READ_PRECHECK_MAX_BYTES（32MB）→
 *   逆序分块读返回最近预算窗口（RECENT_TURNS turns × MAX_BYTES 字节帽双预算）+
 *   truncated 标记（不拒绝——通路的价值就是给内容）。
 *   消费方：getSubagentHistory / getAgentCallHistory（session-records.ts——subagent
 *   历史恰是巨型 JSONL 高发源）。[u6] getFullHistory（前端「加载更多」）消费方已随
 *   全量通路退役（D4 中期：session.history 游标翻页替代），getHistoryFromFile 包装同点删除。
 * - ②档 tailReadHistory 尾读 fallback：分块扩窗（从尾部按 1MB 块向前扩，凑够
 *   HISTORY_BUDGET.RECENT_TURNS 即停并向前确认是否真有更早 turn，总读取量上限 32MB）
 *   替代「凑不够 20 turns 就全量读」的现行路径——离线 fallback 不再是无界读；maxBytes
 *   （reader 归一缺省 HISTORY_BUDGET.MAX_BYTES）叠加字节预算，与活跃路径同一预算逻辑。
 *
 * 游标翻页（crash-resilience §3.3 D4 中期，u6-paging-protocol）：collectRecentTurnEntriesFromTail
 * 扩展 cursorId 定位——逆序扫描遇 cursor entry 行时丢弃已收集的更新侧行，从更旧行继续
 * 凑 N turns，即「锚点之前的最近窗口」；与 SessionHistoryReader 的索引窗口选择
 *（history-reader.ts selectIndexWindow）共用 turn 边界判定与首 turn 豁免/字节预算判定实现
 *（infra/pi/turn-index-types.ts 的 isUserMessageBoundary / exceedsTurnByteBudget 单点）。
 */

import { readFile } from 'node:fs/promises'
import { statSync } from 'node:fs'
import type { Message, SegmentsMetadataFile } from '@taiji/shared'
import { HISTORY_BUDGET, READ_PRECHECK_MAX_BYTES } from '@taiji/shared'
import type { ISessionStore } from './ports/session.js'
import { isEnoent } from '../utils/errors.js'
import { parseJsonl, type JsonlParseOptions } from '../utils/jsonl.js'
import { warnOnce } from '../utils/warn-once.js'
import { applyEntryEndTimes, mapSessionEntries, computeActivePathEntries } from '../infra/pi/session-entry-mapper.js'
import { backfillConvertedSegments } from '../infra/pi/entry-tree-builder.js'
import { exceedsTurnByteBudget, isUserMessageBoundary } from '../infra/pi/turn-index-types.js'
import type { PiSessionEntry } from '../infra/pi/pi-protocol.js'
import { forEachReversedLineChunk } from '../utils/history-reverse-read.js'
import { findModelChangeBaselineBefore } from '../infra/pi/session-model-tail-read.js'

/**
 * 过滤出 object entry 并收窄为 PiSessionEntry[]（供 mapSessionEntries 消费）。
 *
 * parseJsonl 可能返回非 object JSON 值（裸数字/字符串/null/畸形行 parse 出的非对象值——
 * 本文件读路径数据来源 = 全量 readFile + forEachReversedLineChunk 交付行 + history-reader
 * 索引窗口字节区间交付行，经 parseJsonl 解析），而 mapSessionEntries 的 switch(entry.type)
 * 要求 entry 是 object（非 object 访问 .type 会抛错）。此处前置过滤，mapper 只处理 object
 * entry。
 *
 * [turn-boundary-index 复用出口] 导出供 history-reader.ts 的 readEntriesAtOffset 复用
 *（索引窗口字节区间逐行 parse 后的同款前置过滤，单点不复制）。
 *
 * bashExecution 以 type:'message' + message.role:'bashExecution' 存储（W2 已验证：pi
 * session-manager appendMessage 把 message 包成 SessionMessageEntry），走 mapper 的 message
 * 分支透传，convertPiHistory 的 bashExecution 分支正确还原，无需单独处理。
 */
export function filterObjectEntries(entries: unknown[]): PiSessionEntry[] {
  // parseJsonl 可能返回非 object（裸数字/字符串/null），mapSessionEntries 的
  // switch(entry.type) 要求 entry 是 object。前置过滤后 cast 为 PiSessionEntry[]（运行时降级，
  // mapper 按 entry.type 结构访问，非合规字段走 default 跳过）。不用类型谓词，保留 unknown[]
  // 到 PiSessionEntry[] 的 cast（TS 认为充分重叠；谓词会收窄成 Record<string,unknown>[] 导致
  // 与 PiSessionEntry 联合不重叠报 TS2352）。
  return entries.filter((e) => typeof e === 'object' && e !== null) as PiSessionEntry[]
}

/**
 * 畸形行 dropCount 观测（RT-8#13）：半截 JSONL 此前静默丢轮次（entry 级丢失无归因）。
 * 累计后 report() warn-once（同文件跨次读只出声一次，防历史翻页刷屏）。
 *
 * [turn-boundary-index 复用出口] 导出供 history-reader.ts 的 readEntriesAtOffset 复用
 *（索引窗口字节区间逐行 parse 的同款归因，单点不复制；watcher 按调用创建，warn-once
 * key 含文件路径天然按文件隔离）。
 */
export function makeMalformedLineWatcher(filePath: string): { opts: JsonlParseOptions; report: () => void } {
  let dropped = 0
  return {
    opts: {
      onMalformedLine: () => {
        dropped += 1
      },
    },
    report: () => {
      if (dropped === 0) return
      warnOnce(
        `jsonl:${filePath}`,
        `[session-history] session 文件含 ${dropped} 行畸形 JSON（对应轮次/字段缺失，历史记录不完整）: ${filePath}。` +
          '常见原因：pi 写入被中断（崩溃/磁盘满）产生的半截行',
      )
    },
  }
}

/**
 * [u6] 离线历史窗口查询参数（session.history 协议参数的文件读路径派生视图）。
 * cursor/limitTurns/maxBytes 语义与活跃路径共用（D4：活跃/离线两路径同一参数语义）。
 */
export interface HistoryWindowQuery {
  /** turn 边界锚点 entryId：返回该锚点之前的最近窗口；缺省 = 最近窗口（u4b 现状）。 */
  cursor?: string
  /** 窗口 turns 数（缺省 HISTORY_BUDGET.RECENT_TURNS）。 */
  limitTurns?: number
  /**
   * 字节预算（缺省由 reader 归一 HISTORY_BUDGET.MAX_BYTES 默认传入——离线尾读与游标
   * 翻页同源，D4「活跃 doGetHistory 与离线尾读合并为同一预算逻辑」；①档
   * getHistoryFromFilePath 超限路径同样透传该缺省，与②档同源）。
   */
  maxBytes?: number
}

/**
 * 文件读链的 sidecar 注入（session-cold-switch-perf 尾读快路径）：segments.json 元数据
 * 由调用方（SessionHistoryReader 尾读编排，持 sessionId）读好后传入，convertWindowEntries
 * 据此对 user message 回填结构化 Segment[]（图片/文件/技能 chip）——对齐全量重建路径
 *（rebuildHistoryFromEntries backfillSegments）的消息内容。null/缺省 = 不回填（现状
 * 纯文本降级，行为等价）。
 */
export interface TailReadSidecarOpts {
  segmentsMetadata?: SegmentsMetadataFile | null
}

/**
 * W1 H4：从 .jsonl session 文件**尾读**最近 maxTurns 个 turn 的历史。
 *
 * 尾读走预算窗口（分块扩窗，D5②），避免大 session 文件全量读取。返回 TailReadResult
 * （含 truncated 标志）。getHistory 的文件 fallback 走此函数（默认尾读）。
 *
 * [u6] query.cursor 存在时切游标窗口（锚点之前的最近 N turns，见
 * collectRecentTurnEntriesFromTail 的 cursorId 定位）；cursor 未命中（已清理/超扫描域）→
 * 空页 + truncated=false（翻页到头语义，不报错）。
 *
 * [session-cold-switch-perf] sidecar.segmentsMetadata 传入时尾读窗口做 segments 回填
 *（与全量重建路径同一判定链，见 TailReadSidecarOpts）。
 */
export async function getHistoryTailFromFile(
  sessionId: string,
  sessionStore: ISessionStore,
  maxTurns: number = HISTORY_BUDGET.RECENT_TURNS,
  query?: HistoryWindowQuery,
  sidecar?: TailReadSidecarOpts,
): Promise<TailReadResult> {
  // wave:perf-w26（D9-1 消费方分层，plan M-3）：路径解析 force 旁路目录 TTL 缓存——
  // pi 是外部进程写文件（首个 assistant 后落盘），刚落盘 session 在 TTL 窗口内也必须
  // 解析到文件路径；离线 session 的尾读 fallback 不受 TTL 窗口陈旧影响。
  const target = sessionStore.scanSessions({ force: true }).find(s => s.id === sessionId)
  if (!target) return { messages: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 }
  return tailReadHistory(target.filePath, sessionStore, maxTurns, query, sidecar)
}

/** ①档文件直读结果（crash-resilience §3.3 D5①：超预检阈值时 truncated=true）。 */
export interface HistoryFileReadResult {
  messages: Message[]
  truncated: boolean
}

/**
 * 从指定文件路径读取 .jsonl session 历史并转换为 Message[]。
 *
 * 底层函数——getHistoryFromFile（主 session）和 SessionService.getSubagentHistory
 * （subagent session）共用此转换链路。subagent JSONL 格式与主 session 一致
 * （pi SessionManager._persist 写入），parseJsonl + filter + convertHistory 零适配复用。
 *
 * D5①：statSync 预检超 READ_PRECHECK_MAX_BYTES（32MB）→ 逆序分块读最近预算窗口
 * （HISTORY_BUDGET.RECENT_TURNS 个完整 turn，叠加 HISTORY_BUDGET.MAX_BYTES 字节帽，
 * 与②档同源）+ truncated 标记，不拒绝——消费方（subagent/agent-call 历史面板）的
 * 价值就是给内容，拒绝等于功能缺失。
 */
export async function getHistoryFromFilePath(filePath: string, sessionStore: ISessionStore): Promise<HistoryFileReadResult> {
  // statSync 预检（D5①）。ENOENT 与下方 readFile catch 同语义（预检与打开之间的
  // TOCTOU 删除窗口由两处共同覆盖），非 ENOENT（如 EACCES）原样上抛（现状语义不变）。
  let fileSize: number
  try {
    fileSize = statSync(filePath).size
  } catch (e) {
    if (isEnoent(e)) {
      console.warn(`[session-history] session file missing, returning empty history: ${filePath}`)
      return { messages: [], truncated: false }
    }
    throw e
  }

  if (fileSize >= READ_PRECHECK_MAX_BYTES) {
    // 与②档同源透传字节预算（HISTORY_BUDGET.MAX_BYTES）：>32MB 文件的最近 20 turn 再超
    // 字节帽时，窗口在 turn 边界处受帽截断（truncated 如实置位）——不透传时 reply 可能
    // 被撑爆成 payload_too_large envelope，①档消费方（subagent/agent-call 历史面板，
    // 无翻页）的「加载更早」指引在该面板不成立（死路 UX）。首 turn 豁免语义由
    // collectRecentTurnEntriesFromTail 内置。
    const loaded = collectRecentTurnEntriesFromTail(filePath, HISTORY_BUDGET.RECENT_TURNS, { maxBytes: HISTORY_BUDGET.MAX_BYTES })
    // 预检后文件被竞态删除（openSync 失败）→ 空结果不抛（对齐规则 #6 降级语义）
    if (!loaded) return { messages: [], truncated: false }
    return {
      messages: convertWindowEntries(loaded.entries, sessionStore, undefined, undefined, { filePath }),
      truncated: loaded.truncated,
    }
  }

  // 现状全量读路径（< 32MB，行为不变）
  let content: string
  try {
    content = await readFile(filePath, 'utf-8')
  } catch (e) {
    // Session 文件可能已被外部删除（pi 进程异常退出未 flush、用户手动清理等）
    if (isEnoent(e)) {
      console.warn(`[session-history] session file missing, returning empty history: ${filePath}`)
      return { messages: [], truncated: false }
    }
    throw e
  }
  // 经共享转换单点（convertWindowEntries：mapper + port 翻译 + endedAt 回填），
  // filterObjectEntries 前置过滤非 object（parseJsonl 可能返回裸数字/字符串/null）
  // ——与①②档同一条链，避免全量读路径漏掉 entry 专属回填（如产出结束时刻）。
  const malformed = makeMalformedLineWatcher(filePath)
  const entries = parseJsonl(content, malformed.opts)
  malformed.report()
  return { messages: convertWindowEntries(filterObjectEntries(entries), sessionStore), truncated: false }
}

/**
 * 历史窗口读取结果（通用形状：①②档文件读与活跃 getHistory 预算窗口共用）。
 * truncated=true 表示窗口外仍有历史（前端据此显隐「加载更多」）。
 * totalTurnsEstimate：turn 总数估计——读到文件头时是精确总量；分块扩窗提前停止时
 * 是诚实下界（= loadedTurns，窗口外 turn 数未知），配合 truncated=true 表达「至少 N 轮」。
 */
export interface HistoryWindowResult {
  messages: Message[]
  truncated: boolean
  loadedTurns: number
  totalTurnsEstimate: number
}

/** [HISTORICAL] N1 修复期旧名，= HistoryWindowResult 别名（保留既有 import 兼容）。 */
export type TailReadResult = HistoryWindowResult

/**
 * collectRecentTurnEntriesFromTail 的逆序扫描收集状态（visit 回调与后处理共享）。
 */
interface TailWindowScan {
  /** 倒序（新→旧）累积的完整行。 */
  linesDesc: string[]
  /** 与 linesDesc 平行的 turn 边界标记。 */
  turnFlagsDesc: boolean[]
  /**
   * turn 边界入列快照（栈顶 = 最近收集的 turn）：idx = 边界行落入的 linesDesc 下标，
   * accBefore = 边界行入列前的累计字节（= 更新侧完整 turns 字节合计）。字节预算
   * 超界回退最后一个 turn 时据此截断——扫描序里 turn 的尾部行先于其边界行收集，
   * 回退必须连同尾部行一并截除（对齐索引窗口选择 selectIndexWindow「超界 turn
   * 不入窗」）。
   */
  turnStartStack: Array<{ idx: number; accBefore: number }>
  /** 已入窗 turn 数。 */
  turnCount: number
  /** 已入窗行字节累计。 */
  accBytes: number
  /** cursor 是否已定位（未定位时更新侧行不收集——cursor miss 时不得把更新侧误当锚前区域）。 */
  cursorSeen: boolean
  /**
   * 停止原因：'budget' = 字节预算超界停止（触发停止的边界行 = 确凿的更早 turn →
   * truncated 恒 true）；'maxTurns' = 凑够 turn 数自然停止（真有更早 turn 与否需确认
   * 扫描定论——A6：恰好 maxTurns 的文件不得误报）；undefined = 读到文件头 / 32MB
   * 上限截停（由 summary.fullyScanned 区分）。
   */
  stopReason: 'budget' | 'maxTurns' | undefined
  /** maxTurns 停止后的确认扫描发现更早 turn 边界（true = 窗口外确有更早历史）。 */
  confirmedOlderTurn: boolean
  /** 凑够 maxTurns 后停止收集（行不再入列，窗口已定）、只做更早边界确认。 */
  collecting: boolean
}

/** cursor 命中判定：行内任一 object entry 的 id 等于 cursorId。 */
function lineMatchesCursor(parsed: unknown[], cursorId: string | undefined): boolean {
  return parsed.some(
    (e) => typeof e === 'object' && e !== null && (e as Record<string, unknown>).id === cursorId,
  )
}

/** cursor 命中后重置全部收集状态（丢弃更新侧，从下一行即锚前区域重新累计）。 */
function resetScanForCursor(scan: TailWindowScan): void {
  scan.cursorSeen = true
  scan.linesDesc.length = 0
  scan.turnFlagsDesc.length = 0
  scan.turnStartStack.length = 0
  scan.turnCount = 0
  scan.accBytes = 0
  scan.collecting = true
}

/** 字节预算超界回退最后一个已收集 turn（含其尾部行）。 */
function rollbackLastTurn(scan: TailWindowScan): void {
  const popped = scan.turnStartStack.pop()
  if (!popped) return
  const keepLen = scan.turnStartStack.length > 0 ? scan.turnStartStack[scan.turnStartStack.length - 1].idx + 1 : 0
  scan.linesDesc.length = keepLen
  scan.turnFlagsDesc.length = keepLen
  scan.accBytes = popped.accBefore
  scan.turnCount--
}

/**
 * 收集态单行入列（turn 边界栈维护 + 字节累计）；凑够 maxTurns 后停止收集转入确认
 * 扫描（当前块内剩余更早行不再入列；truncated 由确认扫描结论决定——恰好 maxTurns
 * 的文件扫到文件头即 false，A6）。
 */
function collectLineIntoWindow(scan: TailWindowScan, line: string, isTurn: boolean, maxTurns: number): void {
  if (isTurn) scan.turnStartStack.push({ idx: scan.linesDesc.length, accBefore: scan.accBytes })
  scan.linesDesc.push(line)
  scan.turnFlagsDesc.push(isTurn)
  scan.accBytes += Buffer.byteLength(line, 'utf-8')
  if (isTurn) scan.turnCount++
  if (scan.turnCount >= maxTurns) scan.collecting = false
}

/**
 * 逆序分块收集最近预算窗口的 entries（①档超限路径与②档尾读共用，D5）。
 *
 * 从文件尾按 1MB 块向前扩窗扫描（forEachReversedLineChunk），倒序累计 turn 边界，
 * 凑够 maxTurns 后停止收集（窗口已定），继续向前**确认**是否真有更早 turn（读到文件头
 * 或发现下一边界即停）；字节预算超界在 turn 边界处停止（超界 turn 不入窗）。总读取量
 * 上限 READ_PRECHECK_MAX_BYTES（32MB），到上限仍未凑够返回已凑部分 + truncated 标记。
 * **消除「凑不够就全量读」的现行 fallback**。
 *
 * [u6] 游标定位（cursorId 传入时）：逆序扫描（新→旧）遇 cursor entry 行时，丢弃此前
 * 收集的行（那是 cursor 更新侧），其后收集的即「cursor 之前」区域——凑够 N turns 即停。
 * cursor 行本身不返回（锚所在 turn 已在 renderer 分区中）。cursor 未命中（读到头 /
 * 32MB 上限仍未遇）→ cursorMiss=true（调用方按翻页到头返回空页，不报错——D4 空游标边界）。
 *
 * [u6] 字节预算（maxBytes 传入时启用；游标翻页路径与离线尾读路径由 reader 归一默认
 * 传入 HISTORY_BUDGET.MAX_BYTES）：与索引窗口选择 history-reader selectIndexWindow 同语义——首个
 * turn 豁免（超限完整放行）、后续 turn 超界**不入窗**（回退该 turn 已收集行，含其先于
 * 边界行收集的尾部行），turn 原子性不切。超界停止处必有更早 turn（触发停止的边界行
 * 本身）→ truncated=true 如实置位。
 *
 * maxTurns 停止语义（A6 修复）：凑够 maxTurns 后窗口已定，但不立即终止扫描——转入
 * 「更早 turn 边界确认」（只找边界、行不再入列），扫到文件头仍无边界 → truncated=false
 *（恰好 maxTurns 的文件实无更早历史，不得误报「加载更早」）；发现任一边界 → true；
 * 32MB 上限截停无法确认 → 保守 true。
 *
 * 窗口起点对齐（entry 原子性）：分块停止时最前一行可能落在某 turn 中间（前半未读）——
 * 非全文件扫描时把起点对齐到已读区域内第一个 turn 边界（残段丢弃，同 turn entry 不拆）；
 * 全文件扫描（fullyScanned）时窗口含全部行（对齐现行 windowStart=0 行为，头部孤儿段保留）。
 *
 * 返回 null = 文件 open 失败（ENOENT/EACCES 竞态，规则 #6 / B6 同语义不抛）。
 */
function collectRecentTurnEntriesFromTail(
  filePath: string,
  maxTurns: number,
  opts?: { maxBytes?: number; cursorId?: string },
): { entries: PiSessionEntry[]; truncated: boolean; loadedTurns: number; totalTurnsEstimate: number; cursorMiss: boolean } | null {
  const maxBytes = opts?.maxBytes
  const cursorId = opts?.cursorId
  const scan: TailWindowScan = {
    linesDesc: [],
    turnFlagsDesc: [],
    turnStartStack: [],
    turnCount: 0,
    accBytes: 0,
    cursorSeen: cursorId === undefined,
    stopReason: undefined,
    confirmedOlderTurn: false,
    collecting: true,
  }
  // RT-8#13：逆序分块 + 窗口二次 parse 两阶段共用一个畸形行 watcher（行级丢失累计一次）
  const malformed = makeMalformedLineWatcher(filePath)
  const summary = forEachReversedLineChunk(
    filePath,
    // maxTotalBytes 显式注入 shared SSOT（工具自身零 shared 依赖，纯 IO 形态）
    { maxTotalBytes: READ_PRECHECK_MAX_BYTES },
    ({ lines }) => {
      for (let i = lines.length - 1; i >= 0; i--) {
        const parsed = parseJsonl(lines[i], malformed.opts)
        if (!scan.cursorSeen) {
          // cursor 命中判定与 turn 判定共用同一 parse。命中行本身不收集（锚所在 turn
          // 已在 renderer 分区），并丢弃此前收集的更新侧——从下一行（更旧）即锚前区域。
          if (lineMatchesCursor(parsed, cursorId)) resetScanForCursor(scan)
          continue
        }
        const isTurn = parsed.length > 0 && isUserMessageBoundary(parsed[0])
        if (!scan.collecting) {
          // 确认扫描：发现任一更早 turn 边界即可定论（提前终止，不读更早块）；
          // 扫到文件头仍无 → truncated=false（A6：无更早历史不给截断提示）
          if (isTurn) {
            scan.confirmedOlderTurn = true
            return false
          }
          continue
        }
        // 边界行处判定：accBytes 已含最后 turn 全部行（该 turn 已完整入列），首 turn
        // 豁免与字节帽判定经 exceedsTurnByteBudget 单点（与索引窗口选择同源）——超界
        // 不入窗（回退已收集的该 turn 行），turn 原子性不切。
        if (isTurn && exceedsTurnByteBudget(scan.turnCount, scan.accBytes, maxBytes)) {
          if (scan.turnCount > 1) rollbackLastTurn(scan)
          scan.stopReason = 'budget'
          return false
        }
        collectLineIntoWindow(scan, lines[i], isTurn, maxTurns)
      }
    },
  )
  if (summary.openFailed) return null
  if (!scan.cursorSeen) {
    // cursor 未命中：空页 + 翻页到头语义（D4 空游标边界——不报错）
    return { entries: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0, cursorMiss: true }
  }

  const lines = scan.linesDesc.reverse() // 正序
  const turnFlags = scan.turnFlagsDesc.reverse()
  let startIdx = 0
  if (!summary.fullyScanned) {
    // 窗口起点对齐 turn 边界（entry 原子性）：分块停止 / 上限截停时首行可能是残 turn
    const firstTurn = turnFlags.indexOf(true)
    startIdx = firstTurn === -1 ? lines.length : firstTurn
  }
  const windowLines = lines.slice(startIdx)
  // 逐行 parse（turn 判定阶段已跳过畸形行的边界计数），窗口行二次 parse 换取收集期
  // 不驻留 parsed 对象图——行文本驻留（≤32MB 上限）远小于 parse 后对象图
  const entries = filterObjectEntries(windowLines.flatMap((line) => parseJsonl(line, malformed.opts)))
  malformed.report()
  const loadedTurns = turnFlags.slice(startIdx).filter(Boolean).length
  return {
    entries,
    // truncated 判定三来源：①字节预算超界停止（触发停止的边界行 = 确凿更早 turn）
    // ②确认扫描发现更早 turn 边界 ③未读到文件头（32MB 上限截停——窗口外内容未知，
    // 保守 true，宁可多显示「加载更早」也别漏）。三者皆否 = 已扫到文件头且无更早
    // turn → false（恰好 maxTurns 的小文件不再误报，A6）。
    truncated: scan.stopReason === 'budget' || scan.confirmedOlderTurn || !summary.fullyScanned,
    loadedTurns,
    totalTurnsEstimate: summary.fullyScanned ? scan.turnCount : loadedTurns,
    cursorMiss: false,
  }
}

/**
 * entries → Message[]（共享 mapper + port 翻译 + entry 专属回填，全量读与①②档窗口共用单点）。
 *
 * [message-revoke U6a] 活跃路径裁剪接入：leafId 取窗口/文件**最后一条** entry 的 id——
 * pi 树重放规则（重启后叶子 = 文件最后一条 entry；PS-60 实锚 dist/core/session-manager.js:673
 * `_buildIndex` 文件序循环置 leafId=entry.id、:616 `_setSessionFile` 加载路径）保证文件尾即
 * 活跃叶子；撤回后 label
 * entry 落文件尾，被撤子树条目按文件序先于 label，经 computeActivePathEntries 沿 parentId
 * 回溯滤除（离线尾读 / oversize 窗口 / 全量文件读 / 游标窗口四条路径共用本单点，被撤分支
 * 在文件源路径同样不渲染）。已知边界（设计 D3 允许的降级面）：turn 计数与字节预算在
 * collect 阶段按原始行计算（含旧分支行）→ 分支 session 的窗口可能欠填（可见 turns 少于
 * 预算）、totalTurnsEstimate 偏大——内容正确性优先，truncated=true 时「加载更多」可继续
 * 翻页补全。末条 entry 无 string id（畸形文件尾）→ leafId undefined → 不裁剪（现行为降级）。
 *
 * 回填步骤 applyEntryEndTimes：用 entry 时间戳写 assistant 消息的产出结束时刻（Message.endedAt，
 * pi 落盘于 message_end → ≈ 该消息产出结束）；turn 聚合口径（「已工作」时长/时刻区间）
 * 依赖它，且该数据只在持久化 entry 上有（live 链路走自己的时钟，见 shared Message.endedAt 注释）。
 *
 * [turn-boundary-index 复用出口] 导出供 history-reader.ts 的索引窗口转换复用（设计 §3.1
 * 「消息转换」：读出的原始窗口继续进入本链，AX5——性能改造不另写一套消息语义）。
 *
 * orphanToolResults 可选 out 数组（turn-boundary-index 跨窗口配对，设计 §4.4/§5）：窗口内
 * 无法配对的 toolResult（其 toolCall 在窗口外更早 turn 段）经本链 push 出来，供索引窗口
 * 读取编排（history-reader）按索引补读配对 turn 段后重 fold；不传时行为不变（reducer 内
 * warn 丢弃，全量读 / ①②档窗口无跨窗口配对需求）。
 *
 * windowSource 可选（模型切换行的窗口基线，chat-flow-v2）：窗口不含文件头且含 model_change
 * 时，窗口内第一条 model_change 之前没有更早记录，reducer 会把它记成基线而不出切换行。
 * 传入窗口来源后，从活跃路径上第一条 entry 的真实父亲回溯，找到窗口起点处的生效模型，
 * 以一条基线伪消息前插（不产消息，只让 reducer 有「上一模型」可比）。窗口含文件头或没有
 * 切换记录时不读文件。见 findModelChangeBaselineBefore。
 */
export function convertWindowEntries(
  entries: PiSessionEntry[],
  sessionStore: ISessionStore,
  segmentsMetadata?: SegmentsMetadataFile | null,
  orphanToolResults?: unknown[],
  windowSource?: WindowSource,
): Message[] {
  // 文件路径喂入前剥 session header 行：pi getEntries() RPC 已滤除（dist/core/
  // session-manager.js getEntries 的 `e.type !== "session"`，0.84.4 实锚），而 parseJsonl
  // 文件直读原样含 header——header 有 id 无 parentId，会与真根 entry 一起把
  // computeActivePathEntries 的单根检查顶成多根降级（warn + 原样返回），活跃路径裁剪
  // 静默失效、被撤分支从文件源路径渲染。header 本就不进映射产物，剥除零行为差异，仅恢复
  // 裁剪生效（喂数语义与 RPC 路径对齐；session-file-utils.trimFileEntriesToActivePath 同款
  // 剥除——文件路径喂数变换的两个消费点各自单点持有）。
  // 类型注记：header 形态不在 PiSessionEntry 联合内（pi 类型层的已知盲区——它只在文件
  // raw 首行存在，历史调用点把 parseJsonl 输出直接断言成 PiSessionEntry[]），故谓词经
  // unknown 中转比较；此 filter 即运行时检查本体。
  const hasHeader = entries.some((e) => (e as { type?: unknown }).type === 'session')
  const scoped = entries.filter((e) => (e as { type?: unknown }).type !== 'session')
  const last = scoped[scoped.length - 1]
  const leafId = last !== undefined && typeof last.id === 'string' ? last.id : undefined
  const { messages, entryIds, customDataEntries } = mapSessionEntries(scoped, leafId)
  const baseline = hasHeader ? undefined : windowModelBaseline(scoped, leafId, windowSource)
  if (baseline !== undefined) {
    messages.unshift({ role: 'modelChange', provider: baseline.provider, modelId: baseline.modelId })
    entryIds.unshift(MODEL_BASELINE_ENTRY_ID)
  }
  const converted = sessionStore.convertHistory(messages, entryIds, orphanToolResults)
  // [session-cold-switch-perf] segments.json sidecar 回填（尾读窗口对齐全量路径的消息
  // 内容——图片/文件/技能 chip）：与 rebuildHistoryFromEntries 第 2-4 步同一判定链
  //（backfillConvertedSegments 单源复用）。回填先于 endedAt 回填，顺序对齐全量路径
  //（convert → backfill → endTimes）。metadata 缺省 null = 不回填（现状纯文本降级）。
  if (segmentsMetadata) {
    backfillConvertedSegments(converted, customDataEntries, scoped, segmentsMetadata)
  }
  applyEntryEndTimes(converted, scoped)
  return converted
}

/** 窗口来源：这段 entries 读自哪个文件、起点在哪（模型切换行的窗口基线查找用）。 */
export interface WindowSource {
  filePath: string
  /** 窗口起点的字节偏移：只向前读 [0, endOffset)；缺省 = 读到文件末尾（父链只指向更早的 entry，结果相同，多读一段）。 */
  endOffset?: number
}

/** 前插的基线伪消息在 entryIds 里的占位 id：基线不产消息，这个值不进任何输出。 */
const MODEL_BASELINE_ENTRY_ID = 'window-model-baseline'

/**
 * 窗口模型基线：窗口里有切换记录才读文件；从活跃路径上第一条 entry 的真实父亲回溯
 * （窗口第一条若属于被撤分支，它的父亲链不是当前路径）。
 */
function windowModelBaseline(
  scoped: PiSessionEntry[],
  leafId: string | undefined,
  windowSource: WindowSource | undefined,
): { provider: string; modelId: string } | undefined {
  if (windowSource === undefined) return undefined
  if (!scoped.some((e) => e.type === 'model_change')) return undefined
  const first = computeActivePathEntries(scoped, leafId)[0]
  const fromParentId = first !== undefined && typeof first.parentId === 'string' ? first.parentId : null
  return findModelChangeBaselineBefore(windowSource.filePath, fromParentId, windowSource.endOffset)
}

export function activePathEntriesOf(entries: PiSessionEntry[]): PiSessionEntry[] {
  const scoped = entries.filter((e) => (e as { type?: unknown }).type !== 'session')
  const last = scoped[scoped.length - 1]
  const leafId = last !== undefined && typeof last.id === 'string' ? last.id : undefined
  return computeActivePathEntries(scoped, leafId)
}

/**
 * W1 H4：尾读 JSONL 历史，按 turn 边界加载最近 maxTurns 个完整 turn（分块扩窗，D5②）。
 *
 * 对应 FR-3 + AC-5/6/12。从文件尾部按 1MB 块向前扩窗，倒序计数 turn（user message 为
 * 边界，D11），凑够 maxTurns 个完整 turn 或读到文件头即停（总读取量上限 32MB），
 * 经 convertHistory 转换。**「凑不够 maxTurns 就全量读」的现行 fallback 已删除**。
 *
 * N1 修复：返回 TailReadResult（含 truncated 标志），前端据此控制「加载更多」显隐，
 * 避免空 session 闪现按钮。
 *
 * [u6] query.cursor 存在时切游标窗口（锚点之前的最近 N turns + 字节预算）；cursor 未命中
 * → 空页 + truncated=false（翻页到头，不报错）。
 *
 * 规则 #6：文件不存在返回空结果不抛（pi 延迟写入）。
 * AC-12：末行损坏由逆序读的残行丢弃语义承接（INVAR-tail-3 同源）。
 *
 * [session-cold-switch-perf] sidecar.segmentsMetadata 传入时尾读窗口做 segments 回填
 *（与全量重建路径同一判定链，见 TailReadSidecarOpts）。
 */
export async function tailReadHistory(
  filePath: string,
  sessionStore: ISessionStore,
  maxTurns: number = HISTORY_BUDGET.RECENT_TURNS,
  query?: HistoryWindowQuery,
  sidecar?: TailReadSidecarOpts,
): Promise<TailReadResult> {
  const emptyPage: TailReadResult = { messages: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 }
  // 规则 #6：文件不存在（ENOENT，pi 延迟落盘常态）空页 + warn；其余 stat 失败
  //（EACCES/EIO 等）原样上抛——压成空页会把「读不了」伪装成「历史为空」假成功
  //（RT-5#4，与上方 getHistoryFromFilePath 的 statSync 预检同款分级；打开期竞态由
  // collect 的 openFailed 语义兜底，同样不抛）
  let fileSize: number
  try {
    fileSize = statSync(filePath).size
  } catch (e) {
    if (isEnoent(e)) {
      console.warn(`[session-history] session file missing, returning empty window: ${filePath}`)
      return emptyPage
    }
    throw e
  }
  if (fileSize === 0) return emptyPage

  const loaded = collectRecentTurnEntriesFromTail(filePath, maxTurns, {
    maxBytes: query?.maxBytes,
    cursorId: query?.cursor,
  })
  if (!loaded || loaded.cursorMiss) return emptyPage

  // AC-5 turn 外扩（D14）：若窗口首条是孤立 toolResult（窗口外有对应 assistant），
  // 本尾读链 warn 丢弃（不额外拉取）；索引窗口读取链（history-reader）已按 turn 边界
  // 索引实现跨窗口补读配对（convertWindowEntries 的 orphanToolResults out 参数）。
  return {
    messages: convertWindowEntries(
      loaded.entries,
      sessionStore,
      sidecar?.segmentsMetadata ?? null,
      undefined,
      { filePath },
    ),
    truncated: loaded.truncated,
    loadedTurns: loaded.loadedTurns,
    totalTurnsEstimate: loaded.totalTurnsEstimate,
  }
}

/**
 * 尾读窗口的**原始 entry** 出口（chat-log T-b1 种子扫描专用：索引零 turn 兼容链下，日志
 * 种子仍要拿到文件尾窗的 entry 原文——custom_message / compaction 等不产 turn 边界的内容
 * 不能因索引零 turn 从种子里丢段）。
 *
 * 与 tailReadHistory 的差异只在出口：同一 collectRecentTurnEntriesFromTail 窗口内核，
 * 不转消息、不过 sidecar、不传 cursor（种子无翻页语义）。返回 null = 窗口未成立
 * （文件不存在 / 空文件 / 游标未命中形态——种子路径无 cursor，等价「空窗」）。
 */
export function collectTailWindowEntries(
  filePath: string,
  maxTurns: number,
  maxBytes?: number,
): { entries: PiSessionEntry[]; truncated: boolean; loadedTurns: number; totalTurnsEstimate: number } | null {
  const loaded = collectRecentTurnEntriesFromTail(filePath, maxTurns, { maxBytes })
  if (loaded === null || loaded.cursorMiss) return null
  return { entries: loaded.entries, truncated: loaded.truncated, loadedTurns: loaded.loadedTurns, totalTurnsEstimate: loaded.totalTurnsEstimate }
}
