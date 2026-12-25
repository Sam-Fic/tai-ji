import { statSync } from 'node:fs'
import { join } from 'node:path'
import type { ConfirmedEntry, FileChangeRecord, InflightSnapshot, Message, NoticeRecord, PathVersion, SegmentsMetadataFile } from '@taiji/shared'
import { overrideSubagentDirectiveDisplay, resolveNoticeDisplay, SUBAGENT_DIRECTIVE_CUSTOM_TYPE, extractLastMessageId } from '@taiji/shared'
// paths.ts 是 Node-only 模块，刻意不从 shared barrel 导出；Node 端从子路径 import
import { getAttachmentsDir } from '@taiji/shared/paths'
import { isPiSessionId } from '@taiji/shared/session-store-paths'
import { applyEntry, createInitialChatViewState, replayEntries } from '@taiji/core/domain/chat/apply-entry'
/** reload 转换链输入的 entry 形态（从 infra/pi 函数签名派生，services 层不拼写 PiXxx 词汇）。 */
type ReloadScopeEntry = Parameters<typeof applyEntryEndTimes>[1][number]
import { applyEntryEndTimes } from '../../infra/pi/session-entry-mapper.js'
import { backfillConvertedSegments } from '../../infra/pi/entry-tree-builder.js'
import type { InflightTracker } from './event-interpreter-inflight-tracker.js'
import { countUserTurns, isRecord, readRegularFileSync, readTailFileEntries, selectActiveEntries, selectActiveEntriesFromLeaf, selectWindowEntries, type TailFileEntry, type TailLine } from './tail-reader-file.js'
import { lineMatchesPending, type PendingConfirm } from './tail-reader-frame.js'
import type { TailReaderSnapshot, TailReaderSnapshotQuery } from './tail-reader-types.js'

/**
 * 超阈值行按需解析的身份一致性判定（[prune RV2-10]）：解析产物顶层 id 与行骨架 entryId
 * （oversizeLineFields 首/尾锚）一致才放行。重复 id 键下 JSON.parse 末键获胜，可与骨架锚
 * 分歧——伪造行借分歧产出 id 不在序号表的消息（缺 ordinal 快照消息：core 开发壳
 * applySnapshot 抛错、生产壳静默丢行）。不一致 = 畸形行：本函数落一条可归因 warn（骨架
 * 锚 vs 解析产物），调用方有界跳过；解析产物非对象同样视为不一致（inline 分支的
 * malformed 口径）。
 */
/** pi user message content 的文本化（string 或 text parts 数组——extractMessageId 输入）。 */
function piContentTextOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const part of content) {
    const p = part as { type?: unknown; text?: unknown }
    if (p && p.type === 'text' && typeof p.text === 'string') text += p.text
  }
  return text
}

function checkOversizeIdConsistent(parsed: unknown, item: TailFileEntry, filePath: string | undefined): boolean {
  if (!isRecord(parsed)) return false
  const parsedId = parsed['id']
  const consistent = typeof parsedId === 'string' ? parsedId === item.entryId : item.entryId === ''
  if (!consistent) {
    console.warn(`[tail-reader] oversize line skipped id mismatch (skeleton vs parsed) ordinal=${item.ordinal} skeleton=${item.entryId === '' ? '(none)' : item.entryId} parsed=${typeof parsedId === 'string' ? parsedId : '(none)'} path=${filePath ?? 'unknown'}`)
  }
  return consistent
}

/** [prune C7-6] 快照装配纯函数的输入契约，仅本文件与 tail-reader.ts 装配点使用，不对外导出。 */
interface TailReaderSnapshotSource {
  filePath: string | undefined
  cursor: number
  tailOrdinal: number
  tailEntryId: string | undefined
  pathVersion: PathVersion
  alias: ReadonlyMap<string, string>
  aliasRevision: number
  /** 已确认（配对或直通发出确认帧）的 entryId 集合：文件领先行与待确认副本互斥的判据。 */
  confirmedEntryIds?: ReadonlySet<string>
  confirmationsRevision?: number
  tracker: InflightTracker
  observedMessageStart: boolean
  observedTurnComplete: boolean
  active: boolean | undefined
  pendingConfirm: readonly PendingConfirm[]
  notices: ReadonlyMap<string, NoticeRecord>
  fileChanges: ReadonlyMap<string, FileChangeRecord>
  fileCache: TailReaderFileSnapshotCache
  /** segments.json sidecar 元数据（user 气泡结构化 segments 回填源；null = 无 sidecar 全降级）。 */
  segmentsMetadata?: SegmentsMetadataFile | null
  /** sidecar 新鲜度 token（mtime ms），参与快照缓存键。 */
  segmentsMetadataMtime?: number
  /**
   * [prune A1-2/B4-3] tracker 开启时的水位（ordinal ≤ 该值的窗口行一律免疫「前缀排除」②）。
   * 这些行是本 runtime 生命周期之前落盘的历史事实行，不在 confirmedEntryIds 只因跨生命周期，
   * 正文前缀（流式起步的「好的」等常见开头）不构成「有在途副本」的证据。
   */
  trackerFloorOrdinal?: number
}

type TailReaderFileSnapshot = Pick<TailReaderSnapshot,
  'messages' | 'truncated' | 'loadedTurns' | 'totalTurnsEstimate' | 'leafEntryId' | 'windowStartOrdinal' | 'lastModel'
>

/**
 * segments.json sidecar 解析缓存（[prune B6-3]）：key = 文件路径，值按 mtime+size 判新鲜——
 * 命中不再同步 readFileSync + JSON.parse 整份 sidecar（每张快照一次的重复解析随会话龄线性
 * 变重）。解析失败（损坏）同样按 (mtime,size) 缓存，warn 随之为一次性（同一文件版本只报
 * 一次，文件再变才复检）。缓存按插入序淘汰，容量有界。
 */
interface SidecarCacheEntry { // oe-exempt:20261202:framework:sidecar 解析缓存条目，单实现常态
  mtimeMs: number
  size: number
  parsed: SegmentsMetadataFile | null
}
const SIDECAR_CACHE_CAPACITY = 32
const sidecarCache = new Map<string, SidecarCacheEntry>() // @data-owner #107（纯派生可重建读缓存，失效/淘汰语义见登记表主表 #107）

/**
 * segments.json sidecar 同步读取（快照装配段无 await）。文件缺失/损坏 → null（user 气泡
 * 全降级为纯文本，与 history-reader 异步路径同语义）。mtime 一并返回作缓存新鲜度 token。
 * [prune C7-9] 损坏降级不再静默：首次遇到该文件版本时落一条 warn（含路径与错误类）。
 * [prune RV-1] 常规文件守卫（与 B5-1 同构漏口封堵）：路径是渲染端可控输入，被 FIFO /
 * 设备 / 目录占位时直接 readFileSync 会在 open 处阻塞事件循环——stat 判型 + 经
 * readRegularFileSync（O_NONBLOCK 打开 + fstat 复核）读取，非常规文件降级 null + warn。
 */
export function readSegmentsSidecarSync(sessionId: string): { metadata: SegmentsMetadataFile | null; mtime: number } {
  if (!isPiSessionId(sessionId)) return { metadata: null, mtime: 0 }
  const filePath = join(getAttachmentsDir(sessionId), 'segments.json')
  const stat = statRegularSidecar(filePath)
  if (stat === undefined) return { metadata: null, mtime: 0 }
  const cached = sidecarCache.get(filePath)
  if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return { metadata: cached.parsed, mtime: cached.parsed === null ? 0 : stat.mtimeMs }
  }
  const { parsed, warnReason } = parseSegmentsSidecar(filePath)
  if (warnReason !== undefined) {
    console.warn(`[tail-reader] segments sidecar unreadable, user bubble segments degraded to plain text path=${filePath} error=${warnReason}`) // PRUNE2-C7-9-SIDECAR-WARN
  }
  sidecarCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, parsed }) // PRUNE2-B6-3-SIDECAR-CACHE
  trimSidecarCache()
  return { metadata: parsed, mtime: parsed === null ? 0 : stat.mtimeMs }
}

function statRegularSidecar(filePath: string): { mtimeMs: number; size: number; isFile(): boolean } | undefined {
  let stat: { mtimeMs: number; size: number; isFile(): boolean }
  try {
    stat = statSync(filePath)
  } catch {
    return undefined
  }
  if (stat.isFile()) return stat // PRUNE4-RV1-SIDECAR-STAT-GATE
  console.warn(`[tail-reader] segments sidecar is not a regular file, user bubble segments degraded to plain text path=${filePath}`)
  return undefined
}

function parseSegmentsSidecar(filePath: string): { parsed: SegmentsMetadataFile | null; warnReason?: string } {
  try {
    const value: unknown = JSON.parse(readRegularFileSync(filePath)) // PRUNE4-RV1-SIDECAR-REGULAR-GUARD
    if (isRecord(value) && Array.isArray(value['entries'])) return { parsed: value as unknown as SegmentsMetadataFile }
    return { parsed: null, warnReason: 'shape-invalid (entries array missing)' }
  } catch (error) {
    // [prune C7-9] user 气泡结构化段整体降级为纯文本是可观察的数据损失，必须留痕：
    // warn 一次性（同一 (mtime,size) 只报一次，见上方缓存命中分支），含路径与错误类。
    // [prune RV-1] 非常规文件占位（stat→open 窗口置换）同样走本降级，不阻塞事件循环。
    return { parsed: null, warnReason: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }
  }
}

function trimSidecarCache(): void {
  while (sidecarCache.size > SIDECAR_CACHE_CAPACITY) {
    const oldest = sidecarCache.keys().next().value
    if (oldest === undefined) break
    sidecarCache.delete(oldest)
  }
}

/** tracker 开启中消息的累计正文（按 key 聚合 text 块）——文件行 × 在途层互斥的精确判据。 */
function trackerOpenTexts(source: TailReaderSnapshotSource): Map<string, string> {
  const tracked = source.tracker.snapshot()
  const parts = new Map<string, string[]>()
  for (const block of tracked.blocks) {
    if (block.type !== 'text') continue
    const list = parts.get(block.key) ?? []
    list.push(block.text)
    parts.set(block.key, list)
  }
  const texts = new Map<string, string>()
  for (const open of tracked.openMessages ?? []) {
    texts.set(open.key, (parts.get(open.key) ?? []).join(''))
  }
  return texts
}

/** 文件 entry 的 message 正文（text 部分串联；超阈值行无 body → 空串，不参与匹配）。 */
function entryMessageText(entry: Record<string, unknown>): string {
  const message = entry['message']
  if (!isRecord(message)) return ''
  const content = message['content']
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part): part is Record<string, unknown> => isRecord(part))
    .filter((part) => part['type'] === 'text' && typeof part['text'] === 'string')
    .map((part) => part['text'] as string)
    .join('')
}

/**
 * [chat-log filelog F01] 快照 messages × 临时层互斥：窗口里满足以下任一条件的**未确认**文件行
 * 不进 messages——该行由临时层副本承载，配对确认到达后经 D-27 落持久层：
 * ① 与某个待确认帧命中（lineMatchesPending，含超阈值弱匹配）——pending 段承载；
 * ② 与某个 tracker 开启中消息同 role 且 tracker 正文是该行正文的前缀——在途段承载
 *   （pi 已在 message_end 落盘、runtime 尚未消费 end 事件的窗口；摘要级判定不误伤
 *   「重复内容的连续两条消息」，已确认行不参与——历史同内容消息保持原位）。
 *   [prune A1-2/B4-3] ② 只作用于 tracker 开启之后落盘的窗口行（ordinal > floor）：
 *   历史行（≤ floor）一律免疫——它们不在 confirmedEntryIds 只因跨 runtime 生命周期，
 *   正文前缀不构成「有在途副本」的证据。开启后落盘行的排除语义保留（F01core 契约：
 *   快照不得同时含持久层与在途副本）。
 * 每个待确认项至多排除一行，取**最后**一条命中行（待确认对应最新消息）。
 */
function computePendingExclusions(window: readonly TailFileEntry[], source: TailReaderSnapshotSource): Set<number> {
  const excluded = new Set<number>()
  if (source.pendingConfirm.length === 0 && (source.tracker.snapshot().openMessages?.length ?? 0) === 0) return excluded
  const confirmedEntryIds = source.confirmedEntryIds
  const openTexts = trackerOpenTexts(source)
  const floorOrdinal = source.trackerFloorOrdinal ?? -1
  const consumed = new Set<string>()
  for (let index = window.length - 1; index >= 0; index -= 1) {
    const item = window[index]!
    if (confirmedEntryIds !== undefined && confirmedEntryIds.has(item.entryId)) continue
    const pending = source.pendingConfirm.find((candidate) => !consumed.has(candidate.key) && lineMatchesPending(tailLineFromEntry(item), candidate))
    if (pending !== undefined) {
      excluded.add(item.ordinal)
      consumed.add(pending.key)
      continue
    }
    if (item.ordinal <= floorOrdinal) continue // PRUNE-A1-2-FLOOR-GUARD PRUNE-B4-3-FLOOR-GUARD
    // tracker 开启中消息的完成体已在文件（role assistant + 前缀正文），在途副本代表它
    if (matchesTrackerOpenText(item, openTexts)) excluded.add(item.ordinal)
  }
  return excluded
}

function tailLineFromEntry(item: TailFileEntry): TailLine {
  return {
    ordinal: item.ordinal,
    entryId: item.entryId,
    ...(item.type !== undefined ? { type: item.type } : {}),
    ...(item.role !== undefined ? { role: item.role } : {}),
    parentId: item.parentId ?? undefined,
    bytes: item.bytes,
    oversize: item.oversize,
    ...(item.entry !== undefined ? { entry: item.entry as unknown as NonNullable<ConfirmedEntry['entry']> } : {}),
  }
}

function matchesTrackerOpenText(item: TailFileEntry, openTexts: ReadonlyMap<string, string>): boolean {
  if (item.role !== 'assistant' || item.entry === undefined) return false
  const entryText = entryMessageText(item.entry)
  if (entryText === '') return false
  for (const text of openTexts.values()) {
    if (text !== '' && entryText.startsWith(text)) return true
  }
  return false
}

/**
 * [chat-log filelog F-05] 快照消息补齐 reload 转换链：display 覆写（'reload' 链路语义，
 * subagent-directive 可见）→ 用户 segments sidecar 回填 → assistant endedAt 回填。
 * 快照是 reload 语义的产物（切回 / 重连 / 冷 hydrate 都走这里），只走 applyEntry 的 live
 * 判定会丢 segments / endedAt，并把 live 恒隐藏的定向子代理气泡错误带进快照。
 */
function applyReloadTransforms(messages: Message[], window: readonly TailFileEntry[], segmentsMetadata: SegmentsMetadataFile | null): void {
  for (const message of messages) {
    if (message.customType === undefined) continue
    // [m1] 定向子代理气泡经 shared 覆写单点（与 core filelog 确认路径同一判别——两链路
    // 派生深度一致）；其余 customType 维持 resolveNoticeDisplay 的 reload 判别。
    if (message.customType === SUBAGENT_DIRECTIVE_CUSTOM_TYPE) {
      const overridden = overrideSubagentDirectiveDisplay(message)
      if (overridden !== message) Object.assign(message, overridden)
      continue
    }
    const display = resolveNoticeDisplay(message.customType, message.display, message.details, 'reload')
    if (display !== message.display) message.display = display
  }
  const scoped: ReloadScopeEntry[] = []
  for (const item of window) {
    if (item.entry === undefined) continue
    scoped.push(item.entry as unknown as ReloadScopeEntry)
  }
  backfillConvertedSegments(messages, scoped, segmentsMetadata)
  applyEntryEndTimes(messages, scoped)
}

/** 只缓存文件派生视图，不保存第二份 entry 日志；游标、路径、别名或待确认集变化即失效。 */
export class TailReaderFileSnapshotCache {
  private key: string | undefined
  private value: TailReaderFileSnapshot | undefined
  /** [prune RV-2] 断链诊断与值同缓存：命中态返回缓存期装配的断链（否则缓存命中的装配
   * 看不到 chainBreak，回收门会误判「无断链」而基于坍缩窗口回收记录）。 */
  private chainBreak: { entryId: string; parentId: string } | undefined

  clear(): void {
    this.key = undefined
    this.value = undefined
    this.chainBreak = undefined
  }

  /**
   * 读失败（B5-2/C7-1 单一降级出口的快照侧）：`readFailed` 在场 = 本次全量读失败——
   * 返回上一良好缓存值（或空文件视图）供调用方持有，调用方必须按「读失败」处置
   * （显式请求回错误形态、推送跳过），绝不把 entries 当真值装配成功形态快照。
   */
  read(source: TailReaderSnapshotSource, query?: TailReaderSnapshotQuery): { value: TailReaderFileSnapshot; readFailed?: string; chainBreak?: { entryId: string; parentId: string } } {
    const key = snapshotCacheKey(source, query)
    if (key === this.key && this.value !== undefined) return { value: this.value, chainBreak: this.chainBreak } // PRUNE4-RV2-CHAINBREAK-IN-CACHE
    return this.computeValue(source, query, key)
  }

  private computeValue(
    source: TailReaderSnapshotSource,
    query: TailReaderSnapshotQuery | undefined,
    key: string,
  ): { value: TailReaderFileSnapshot; readFailed?: string; chainBreak?: { entryId: string; parentId: string } } {
    const leafEntryId = query?.leafEntryId === undefined ? source.tailEntryId ?? null : query.leafEntryId
    const fileRead = readTailFileEntries(source.filePath, source.cursor, query?.includeOversizeBodies === true)
    if (fileRead.readFailed !== undefined) {
      // 读失败：保留上一良好状态（缓存不写入），错误随返回值上交（单一降级出口）。
      const fallback = this.value ?? emptySnapshotValue(leafEntryId)
      return { value: fallback, readFailed: fileRead.readFailed }
    }
    const selection = selectActiveEntriesFromLeaf(fileRead.entries, leafEntryId)
    const active = selection.entries
    const window = selectWindowEntries(active, query)
    // [prune B6-2] 超阈值正文按窗口收敛解析：只有最终窗口内的超阈值行才 JSON.parse（D-29
    // 「显式 history 窗口是超阈值正文的独立按需读路径」）——窗口外行只保留骨架。
    if (query?.includeOversizeBodies === true && fileRead.oversizeRawByOrdinal !== undefined) {
      resolveOversizeWindow(window, fileRead.oversizeRawByOrdinal, source.filePath)
    }
    // [chat-flow-v2 M3] 窗口含 model_change 时从内存活跃路径前缀段取最近一条 model_change
    // 作基线（selectWindowEntries 返回 active 后缀切片，前缀已在内存——零新增读盘）。
    const lastModel = selectPrefixLastModel(active, window)
    const excluded = computePendingExclusions(window, source)
    const ordinalByEntryId = new Map<string, number>()
    for (const item of window) ordinalByEntryId.set(item.entryId, item.ordinal)
    const messages = buildSnapshotMessages(window, excluded, ordinalByEntryId, source, lastModel)
    applyReloadTransforms(messages, window, source.segmentsMetadata ?? null)
    this.key = key
    this.value = {
      messages,
      truncated: window.length < active.length,
      loadedTurns: countUserTurns(window),
      totalTurnsEstimate: countUserTurns(active),
      leafEntryId,
      windowStartOrdinal: window[0]?.ordinal ?? 0,
      lastModel,
    }
    this.chainBreak = selection.chainBreak
    return { value: this.value, chainBreak: selection.chainBreak }
  }
}

function emptySnapshotValue(leafEntryId: string | null): TailReaderFileSnapshot {
  return {
    messages: [],
    truncated: false,
    loadedTurns: 0,
    totalTurnsEstimate: 0,
    leafEntryId,
    windowStartOrdinal: 0,
    lastModel: undefined,
  }
}

// 待确认集与在途开启集参与缓存键：排除了哪些行取决于当前待确认帧与 tracker 开启消息
//（通常为空，命中态不受影响；正文长度随 delta 变化 → 流式中的快照按新键重算）；
// 排除水位（tracker 开启时刻的 ordinal）参与键——开启新回合后免疫范围随之推进。
function snapshotCacheKey(source: TailReaderSnapshotSource, query?: TailReaderSnapshotQuery): string {
  let openTextTotal = 0
  let openCount = 0
  for (const text of trackerOpenTexts(source).values()) {
    openCount += 1
    openTextTotal += text.length
  }
  const pendingSig = source.pendingConfirm
    .map((pending) => `${pending.key}:${pending.role}:${pending.bytes}:${pending.digestKey ?? ''}:${pending.forwarded ? 'f' : ''}`)
    .join('|')
  return JSON.stringify([
    source.filePath,
    source.cursor,
    source.tailOrdinal,
    source.tailEntryId,
    source.pathVersion.instance,
    source.pathVersion.n,
    source.aliasRevision,
    source.confirmationsRevision ?? 0,
    pendingSig,
    `${openCount}:${openTextTotal}`,
    source.trackerFloorOrdinal ?? -1,
    source.segmentsMetadataMtime ?? 0,
    query?.limitTurns,
    query?.maxBytes,
    query?.leafEntryId === undefined ? 'absent' : query.leafEntryId,
    query?.includeOversizeBodies === true,
  ])
}

// [prune RV-4] B4-2 形状校验的同构补口：按需解析的行与 scanTailLine inline 分支
// 同守卫——message 行 message 缺失 / null / role 非字符串 / id 非字符串时按畸形行
// 处理（有界跳过 + warn，不进 replayEntries → applyEntry），伪造超阈值行不得让
// session.history 抛 TypeError。
function resolveOversizeEntry(
  raw: string,
  item: TailFileEntry,
  filePath: string | undefined,
): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (isRecord(parsed) && parsed['type'] === 'message') { // PRUNE4-RV4-OVERSIZE-SHAPE-GUARD
      const message = parsed['message']
      if (!isRecord(message) || typeof message['role'] !== 'string' || typeof parsed['id'] !== 'string') {
        console.warn(`[tail-reader] oversize line skipped malformed message shape ordinal=${item.ordinal} path=${filePath ?? 'unknown'}`)
        return undefined
      }
    }
    // [prune RV2-10] 身份一致性核对：按需解析产物的 id 必须与行骨架 entryId 一致
    // （oversizeLineFields 的首/尾锚与 JSON.parse 在重复 id 键下可分歧——伪造行带末位
    // 异 id 让 replay 产出缺 ordinal 的快照消息：core 开发壳 applySnapshot 抛错、生产
    // 壳静默丢行）。骨架无锚（entryId 空）而解析产物带 id 同样视为不一致；两侧都无
    // id 的非 message 行不经本判定（applyEntry 既有语义承担）。
    if (!checkOversizeIdConsistent(parsed, item, filePath)) return undefined // PRUNE5-RV2-10-ID-MATCH-GUARD
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function resolveOversizeWindow(
  window: readonly TailFileEntry[],
  oversizeRawByOrdinal: ReadonlyMap<number, string>,
  filePath: string | undefined,
): void {
  for (const item of window) {
    if (!item.oversize || item.entry !== undefined) continue
    const raw = oversizeRawByOrdinal.get(item.ordinal)
    if (raw === undefined) continue
    const parsed = resolveOversizeEntry(raw, item, filePath)
    if (parsed !== undefined) item.entry = parsed
  }
}

/**
 * [chat-flow-v2 M3] 活跃路径前缀段（window 之前）最近一条 model_change 的生效模型。
 * 窗口含 model_change 才取（无切换记录的窗口不需要基线——reducer 首条只写基线不出行，
 * 无基线与 undefined 基线同语义）；前缀无切换记录 → undefined。窗口是 active 的后缀切片，
 * 前缀已在内存，零新增读盘。
 */
function selectPrefixLastModel(
  active: readonly TailFileEntry[],
  window: readonly TailFileEntry[],
): { provider: string; modelId: string } | undefined {
  const windowStart = window[0]?.ordinal
  const windowHasModelChange = window.some((item) => modelChangeOf(item.entry) !== undefined)
  if (!windowHasModelChange) return undefined
  for (let index = active.length - 1; index >= 0; index -= 1) {
    const item = active[index]!
    if (windowStart !== undefined && item.ordinal >= windowStart) continue
    const model = modelChangeOf(item.entry)
    if (model !== undefined) return model
  }
  return undefined
}

/** model_change entry 的生效模型字段子集（防御解析：type / provider / modelId 缺一即非基线）。 */
function modelChangeOf(entry: unknown): { provider: string; modelId: string } | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined
  const record = entry as Record<string, unknown>
  if (record['type'] !== 'model_change') return undefined
  const provider = record['provider']
  const modelId = record['modelId']
  if (typeof provider !== 'string' || typeof modelId !== 'string') return undefined
  if (provider === '' && modelId === '') return undefined
  return { provider, modelId }
}

function buildSnapshotMessages(
  window: readonly TailFileEntry[],
  excluded: ReadonlySet<number>,
  ordinalByEntryId: ReadonlyMap<string, number>,
  source: TailReaderSnapshotSource,
  lastModel: { provider: string; modelId: string } | undefined,
): Message[] {
  const replayable = window.filter((item) => item.entry !== undefined && !excluded.has(item.ordinal))
  // user 气泡 id = 投递标记的 messageId（marker 即身份，从 entry 原文全文提取；取不到
  // 保留原 id——reload 与 live 同一 id 空间的锚）。
  const messageIdByEntryId = new Map<string, string>()
  for (const item of replayable) {
    const entry = item.entry as unknown as { type?: unknown; id?: unknown; message?: { role?: unknown; content?: unknown } } | undefined
    if (entry?.type !== 'message' || typeof entry.id !== 'string' || entry.message?.role !== 'user') continue
    const messageId = extractLastMessageId(piContentTextOf(entry.message.content))
    if (messageId !== null) messageIdByEntryId.set(entry.id, messageId)
  }
  // [chat-flow-v2 M3] 重放初始态带前缀模型基线：窗口内首个 model_change 与基线比较出行
  //（与游标翻页路径 convertWindowEntries 的基线语义一致——两路派生收敛）。
  return replayEntries(
    replayable.map((item) => item.entry as unknown as NonNullable<ConfirmedEntry['entry']>),
    lastModel !== undefined ? { ...createInitialChatViewState(), lastModel } : undefined,
  ).messages.map((message) => {
    // [chat-log filelog R1/F-02] 派生消息（compaction / custom_message / branch_summary /
    // model_change / bashExecution / custom role）不写 piEntryId，其 id 就是来源 entry id——
    // 序号/别名/messageId 查表按 `piEntryId ?? id`，并把解析到的 entry id 回填 piEntryId
    // （否则 core 快照按缺 ordinal 丢弃：dev 抛错、生产静默丢行，切回后这些内容全部消失）。
    const sourceEntryId = message.piEntryId ?? message.id
    const ordinal = ordinalByEntryId.get(sourceEntryId)
    const alias = source.alias.get(sourceEntryId)
    const messageId = message.role === 'user' ? messageIdByEntryId.get(sourceEntryId) : undefined
    return {
      ...message,
      ...(message.piEntryId === undefined && ordinal !== undefined ? { piEntryId: sourceEntryId } : {}),
      ...(alias !== undefined || messageId !== undefined ? { id: alias ?? messageId ?? message.id } : {}),
      ...(ordinal !== undefined ? { ordinal } : {}),
    }
  })
}

export function tailReaderPendingMessages(pendingConfirm: readonly PendingConfirm[]): Message[] {
  const messages: Message[] = []
  for (const pending of pendingConfirm) {
    const payload = pending.frame.payload
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) continue
    const entry = (payload as Record<string, unknown>)['entry']
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const derived = applyEntry(
      createInitialChatViewState(),
      entry as unknown as NonNullable<ConfirmedEntry['entry']>,
    ).messages[0]
    if (derived === undefined) continue
    messages.push({ ...derived, id: pending.key, status: 'complete' })
  }
  return messages
}

/**
 * 全文件序号表补扫（[prune RV-9]）：返回 false = 读失败（序号表不完整且不得标 complete，
 * 下一调用重试）；true = 表完整。旧实现丢弃 readFailed 并让调用方把不完整序号表标
 * ordinalComplete——读失败被折叠成「空序号表」，后续按表标注的 ordinal 静默缺行。
 */
export function readTailFileEntryOrdinals(
  filePath: string,
  alias: ReadonlyMap<string, string>,
  target: Map<string, number>,
): boolean {
  const read = readTailReaderEntriesSince(filePath, Number.MAX_SAFE_INTEGER, alias, -1, false) // PRUNE4-RV9-DUMP-READFAILED
  if (read.readFailed !== undefined) return false
  for (const entry of read.entries) {
    target.set(entry.entryId, entry.ordinal)
  }
  return true
}

export function buildTailReaderSnapshot(
  sessionId: string,
  source: TailReaderSnapshotSource,
  query?: TailReaderSnapshotQuery,
  /** [prune B5-3] 装配诊断出参：活跃路径回溯遇断链时由调用方落 warn + pathVersion 递增。 */
  diag?: { chainBreak?: { entryId: string; parentId: string } },
): TailReaderSnapshot {
  const file = source.fileCache.read(source, query)
  if (diag !== undefined) diag.chainBreak = file.chainBreak
  const tracked = source.tracker.snapshot()
  if (file.readFailed !== undefined) {
    // 读失败（B5-2）：不装配成功形态快照——上交错误信号，由调用方按读失败处置
    // （显式请求回错误形态、推送跳过），持久层上一良好状态在消费方原样保留。
    return {
      sessionId,
      ...file.value,
      watermark: source.tailOrdinal,
      pathVersion: source.pathVersion,
      inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
      pending: [],
      notices: [],
      fileChanges: [],
      readFailed: file.readFailed,
    }
  }
  const inflight: InflightSnapshot = tracked.state === 'known-present'
    ? tracked
    : {
      ...tracked,
      state: source.observedMessageStart || source.observedTurnComplete
        ? 'known-empty'
        : source.active === true
          ? 'unknown'
          : 'known-empty',
    }
  return {
    sessionId,
    ...file.value,
    watermark: source.tailOrdinal,
    pathVersion: source.pathVersion,
    inflight,
    pending: tailReaderPendingMessages(source.pendingConfirm),
    notices: [...source.notices.values()].sort((a, b) => a.afterOrdinal - b.afterOrdinal),
    fileChanges: [...source.fileChanges.values()].sort((a, b) => (a.afterOrdinal ?? -1) - (b.afterOrdinal ?? -1)),
  }
}

/**
 * 游标前缀段确认序列读出（[prune RV-9]）：`readFailed` 在场 = 本次读失败，`entries` 不得
 * 当「空确认序列」用——调用方必须走读失败处置（session.logDump 回错误形态、序号表不标
 * complete），不得把读失败折叠成成功空形态。
 */
export function readTailReaderEntriesSince(
  filePath: string | undefined,
  cursor: number,
  alias: ReadonlyMap<string, string>,
  fromOrdinal: number,
  activeOnly = true,
): { entries: ConfirmedEntry[]; readFailed?: string } {
  const fileRead = readTailFileEntries(filePath, cursor)
  if (fileRead.readFailed !== undefined) return { entries: [], readFailed: fileRead.readFailed }
  const selection = activeOnly ? selectActiveEntries(fileRead.entries) : { entries: fileRead.entries }
  const entries = selection.entries
  return {
    entries: entries
      .filter((item) => item.ordinal > fromOrdinal)
      .map((item) => {
        const key = alias.get(item.entryId)
        return {
          ordinal: item.ordinal,
          entryId: item.entryId,
          ...(key !== undefined ? { key } : {}),
          ...(item.entry !== undefined ? { entry: item.entry as unknown as NonNullable<ConfirmedEntry['entry']> } : {}),
          ...(item.type !== undefined ? { type: item.type } : {}),
        }
      }),
  }
}
