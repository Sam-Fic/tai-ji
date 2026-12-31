/**
 * 会话文件读取路径（单轨，W1 流式扫描）：冷启动按块读 + 行预过滤 + 仅子代理族与
 * plan-state 条目进结果（[U5 plan 冷路径归一 D6] 起 plan-state 条目同批进产出——
 * getPlanState 冷启动派生的喂数通道；不整串落盘、不解析全部对话行），运行日志派生
 * 视图的 entry 源（events-projection.ts 消费）。同步驱动（readSync）供同步回执链
 * （buildProjection / reconcileProjectionOnQuery）；异步驱动 scanRecordFamilyInSegments
 * 供异步整建/续读（fs.promises 读盘，行切分状态机单源共用）。
 *
 * 无文件大小门槛（2026-12-31 用户裁决废弃 READ_PRECHECK 32MB 超限放弃提取）：流式扫描
 * 内存占用 = 单 chunk + 命中行，与文件大小无关，任意大小的会话文件都完整提取——
 * 实测 37MB 会话曾被 32MB 预检降级为空列表（subagent 列表不可见事故）。
 * 旧的全量读 + oversize 预检骨架（extractRecordsFromSessionFile）已随阈值一并退役。
 *
 * 错误分级契约（renderer 侧栏 stale 检查的前提）：
 * - ENOENT → 空列表 + 游标原地不动（pi session 文件延迟写入的合法窗口）
 * - 其他读错误 → 原样上抛（RPC 报错，renderer catch 保留旧分区 + 重试态，不与「真实删空」混淆）
 */

import { closeSync, openSync, readSync } from 'node:fs'
import { open as openAsync, stat as statAsync, type FileHandle } from 'node:fs/promises'
import { tryStatOrNull } from '../../utils/stat-or-null.js'
import { warnOnce } from '../../utils/warn-once.js'
import {
  SUBAGENT_RECORD_CUSTOM_TYPE,
} from '@zhushanwen/subagent-core'
import { PLAN_STATE_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'

// ── 冷启动流式扫描 ─────────────

/**
 * 行预过滤线索（substring 先行，命中才 JSON.parse——会话文件主体是对话 entry，
 * 子代理族条目是稀疏少数；线索取宽：误命中无害，解析后由扫描器形状过滤；
 * 漏命中有害：记录消失）。覆盖 v1/v2 条目族 + legacy 解析所需的 message/
 * session/bg-notify 形态。
 */
const RECORD_FAMILY_LINE_HINTS: readonly string[] = [
  SUBAGENT_RECORD_CUSTOM_TYPE, // v1 快照 + v2 注册/终态条目
  PLAN_STATE_CUSTOM_TYPE, // [U5 plan 冷路径归一 D6] plan-state 条目——续读链是 getPlanState
  // 冷启动 plan 派生的唯一喂数通道（读路径归一，全文解析已退役）；漏掉它 = plan 冷启动
  // 派生永远为空（「线索取宽：漏命中有害」的本族成员）
  'subagent-bg-notify', // legacy bg-notify custom_message
  '"subagent"', // legacy toolCall（"name":"subagent"）/ toolResult（"toolName":"subagent"）
  '"type":"session"', // legacy 主 cwd 提取（findLegacyMainCwd）
]

/** 流式扫描的读块大小（256KiB = 262_144：行平均 <2KB，跨块行拼接余量充足）。 */
const STREAM_CHUNK_BYTES = 262_144

/** 行边界字节（0x0A）：UTF-8 多字节序列的续字节均 ≥ 0x80，按字节找行界构造性安全。 */
const LINE_FEED_BYTE = 0x0a
/** 残行缓冲的容量倍增系数（逐块追加 O(1) 摊销——超长行不产生逐块全量拷贝）。 */
const PENDING_GROWTH_FACTOR = 2

/** 流式扫描结果：子代理族 entry 列表 + 续读游标（[U1 续读化] 游标登记点）。 */
export interface RecordFamilyScanResult {
  entries: unknown[]
  /**
   * 扫描到达的字节偏移（下一轮续读起点，恒落在完整行边界——末段无尾随换行的残行
   * 不计入，等下次拼齐；恰无尾随换行的完整末行例外：可整体解析即消费，游标推进到
   * EOF）。append-only 前提下游标只经实际读取推进，size 与游标相等
   * 即「已读到文件尾」（零重算核对判据，见 session-records续读核对）。
   */
  nextOffset: number
  /** true = 文件 size 小于 startOffset（截断/重写形态——调用方唯一应整体重建的场景）。 */
  truncated: boolean
  /**
   * [U3 分片扫描] true = 本片软预算（maxBytes）用尽且未到文件尾——调用方继续排下一片；
   * 缺省（undefined/false）= 已读到文件尾。仅在 maxBytes 生效时可能为 true。
   */
  hasMore?: boolean
}

/**
 * 主 session 文件的子代理族条目流式扫描（运行日志派生视图的 entry 源喂入面；
 * [U1 续读化] 起点参数化——startOffset 缺省 0 = 冷启动全量，>0 = 从已读游标续读
 * 增量段）。append-only 前提（AS1）下 startOffset 处恒为行边界（游标只在读完
 * 文件时登记），续读段首行即完整行。
 *
 * [U3 分片扫描] opts.maxBytes = 单片软预算：本片最多推进的字节量（到完整行边界即
 * 停，hasMore: true）。异步整建/续读任务按片调度（每片经 fs.promises 读盘，await 读
 * 本身即让出事件循环——主线程只做切行/过滤/解析，预算语义见 session-records
 * QUERY_SYNC_BUDGET_BYTES）。软预算在行尾兑现：
 * 残行跨预算时本片推进到该行末尾（超支 ≤ 一行；会话行无 MB 级形态，登记为边界
 * 语义非风险）。缺省 = 单片读全程（既有语义不变）。
 *
 * 与上方全文兼容路径的区别：按块读 + 行预过滤 + 仅子代理族 entry 进结果。
 * ENOENT / 打开失败 → 空条目、游标原地不动（pi session 文件延迟写入的合法窗口，
 * 与既有骨架分级一致：缺文件必然无子代理；归零会诱导上层把重写后的文件当增量续读）。
 *
 * 实现注：残行按字节（Buffer）拼接、完整行区按 0x0A 切分后逐行 utf8 解码——
 * 分片中途退出需要字节级行边界定位（nextOffset 恒行边界的载体）；UTF-8 多字节
 * 序列的续字节均 ≥ 0x80，0x0A 只出现在 ASCII 区间，按字节切行构造性不截断
 * 多字节字符（替代早前的字符串 carry 拼接——块边界截断多字节字符会产生 U+FFFD）。
 * 行切分/预算判定状态机由 sync/async 两条读驱动共用（createLineChunkScan），两条
 * 通路行为单源。
 */
/** 软预算用尽判定（行边界停点）：分片预算满且未到 EOF（剩余交下片，hasMore 语义）。 */
function isSoftBudgetExhausted(
  maxBytes: number | undefined,
  boundaryOffset: number,
  startOffset: number,
  size: number,
): boolean {
  return maxBytes !== undefined && boundaryOffset - startOffset >= maxBytes && boundaryOffset < size
}

/**
 * 末段（无尾随换行）消费（复杂度拆出）：仅当残行可整体解析为完整行（截断点恰在行尾、
 * 只缺换行符）才消费并把游标推进到 EOF（完整末行的零重算稳定态）；解析失败 = 并发
 * 观测到的半行，不消费、游标停在残行起点（= 最后一个换行之后，仍是行边界），下次
 * 续读拼齐——半行其余字节若落在游标之后会被当独立行解析失败跳过（entry 静默丢失面），
 * 「恒落行边界」的接口语义由此在 EOF 路径成立（分片停点路径同款语义）。
 */
function consumeTailSegment(
  filePath: string,
  pending: Buffer,
  pendingLen: number,
  eofPosition: number,
  entries: unknown[],
): number {
  const tail = pending.toString('utf8', 0, pendingLen)
  let tailIsCompleteLine = false
  try {
    JSON.parse(tail)
    tailIsCompleteLine = true
  } catch {
    tailIsCompleteLine = false
  }
  if (!tailIsCompleteLine) {
    return eofPosition - pendingLen
  }
  collectRecordFamilyLine(filePath, tail, entries)
  return eofPosition
}

/**
 * 单片扫描状态机（sync / async 两条 IO 驱动共用单源）：行拼接、行预过滤、软预算停点、
 * 末段收尾与超界防御都在这里——sync readSync 与 async fs.promises 只负责按 chunkCap 填
 * 缓冲，行为逐字节等价由本状态机保证（无两份切行逻辑可漂移）。
 */
interface LineChunkScanState {
  readonly chunkCap: number
  readonly position: number
  feed(chunk: Buffer, bytesRead: number): { done: true; result: RecordFamilyScanResult } | { done: false }
  end(): RecordFamilyScanResult
}

function createLineChunkScan(
  filePath: string,
  startOffset: number,
  maxBytes: number | undefined,
  size: number,
): LineChunkScanState {
  // 分片形态下读块对齐片预算（块内无行界检查点——块大于预算时单片会超支到块尾）
  const chunkCap = maxBytes !== undefined ? Math.min(STREAM_CHUNK_BYTES, maxBytes) : STREAM_CHUNK_BYTES
  const entries: unknown[] = []
  // 残行缓冲：自有容量倍增 buffer（不共享读块内存——读驱动复用 chunk 覆写）。
  // 逐块追加 O(1) 摊销（无换行的超长行不产生逐块全量拷贝）；残段移动用同 buffer
  // 重叠 copy（memmove 语义）。
  let pending = Buffer.allocUnsafe(chunkCap)
  let pendingLen = 0
  let position = startOffset
  const appendPending = (chunk: Buffer, bytesRead: number): void => {
    if (pendingLen + bytesRead > pending.length) {
      const grown = Buffer.allocUnsafe(Math.max(pending.length * PENDING_GROWTH_FACTOR, pendingLen + bytesRead))
      pending.copy(grown, 0, 0, pendingLen)
      pending = grown
    }
    chunk.copy(pending, pendingLen, 0, bytesRead)
    pendingLen += bytesRead
  }
  return {
    chunkCap,
    get position(): number {
      return position
    },
    feed(chunk, bytesRead) {
      position += bytesRead
      appendPending(chunk, bytesRead)
      const lastNewline = pending.lastIndexOf(LINE_FEED_BYTE, pendingLen - 1)
      if (lastNewline === -1) return { done: false }
      const restLen = pendingLen - (lastNewline + 1)
      const boundaryOffset = position - restLen // 完整行区末尾 = 行边界（字节精确）
      for (const line of pending.toString('utf8', 0, lastNewline).split('\n')) {
        collectRecordFamilyLine(filePath, line, entries)
      }
      if (isSoftBudgetExhausted(maxBytes, boundaryOffset, startOffset, size)) {
        // 软预算用尽：停在行边界，剩余交下片（hasMore 语义）
        return { done: true, result: { entries, nextOffset: boundaryOffset, truncated: false, hasMore: true } }
      }
      // 残段移到缓冲头部（重叠 copy = memmove）
      pending.copy(pending, 0, lastNewline + 1, pendingLen)
      pendingLen = restLen
      return { done: false }
    },
    end() {
      // 末段（无尾随换行）：仅当残行可整体解析为完整行才消费并把游标推进到 EOF
      // （consumeTailSegment 头注）；解析失败 = 并发半行，游标停残行起点。
      if (pendingLen > 0) {
        return { entries, nextOffset: consumeTailSegment(filePath, pending, pendingLen, position, entries), truncated: false }
      }
      return { entries, nextOffset: position, truncated: false }
    },
  }
}

export function scanRecordFamilyEntriesFromSessionFile(
  filePath: string,
  startOffset = 0,
  opts?: { maxBytes?: number },
): RecordFamilyScanResult {
  const fileStat = tryStatOrNull(filePath)
  if (!fileStat) return { entries: [], nextOffset: startOffset, truncated: false }
  const size = fileStat.size
  if (size < startOffset) {
    return { entries: [], nextOffset: 0, truncated: true }
  }
  let fd: number
  try {
    fd = openSync(filePath, 'r')
  } catch {
    return { entries: [], nextOffset: startOffset, truncated: false }
  }
  try {
    const scan = createLineChunkScan(filePath, startOffset, opts?.maxBytes, size)
    const chunk = Buffer.alloc(scan.chunkCap)
    for (;;) {
      const bytesRead = readSync(fd, chunk, 0, scan.chunkCap, scan.position)
      if (bytesRead === 0) break
      const outcome = scan.feed(chunk, bytesRead)
      if (outcome.done) return outcome.result
    }
    return scan.end()
  } finally {
    closeSync(fd)
  }
}

/**
 * 异步驱动（fs.promises）的单片扫描：读盘在 libuv 线程池执行，主线程仅在每块到达后
 * 走同一份 LineChunkScanState 切行/过滤/解析；await handle.read 本身即事件循环让出点，
 * 不引入定时器切片。stat/open 失败分级与同步函数一致（空结果 + 游标不动）。
 */
async function scanRecordFamilyEntriesFromSessionFileAsync(
  filePath: string,
  startOffset: number,
  maxBytes: number,
): Promise<RecordFamilyScanResult> {
  let size: number
  try {
    size = (await statAsync(filePath)).size
  } catch {
    return { entries: [], nextOffset: startOffset, truncated: false }
  }
  if (size < startOffset) {
    return { entries: [], nextOffset: 0, truncated: true }
  }
  let handle: FileHandle
  try {
    handle = await openAsync(filePath, 'r')
  } catch {
    return { entries: [], nextOffset: startOffset, truncated: false }
  }
  try {
    const scan = createLineChunkScan(filePath, startOffset, maxBytes, size)
    const chunk = Buffer.alloc(scan.chunkCap)
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, scan.chunkCap, scan.position)
      if (bytesRead === 0) break
      const outcome = scan.feed(chunk, bytesRead)
      if (outcome.done) return outcome.result
    }
    return scan.end()
  } finally {
    await handle.close()
  }
}

function collectRecordFamilyLine(filePath: string, line: string, entries: unknown[]): void {
  if (line.length === 0) return
  let hit = false
  for (const hint of RECORD_FAMILY_LINE_HINTS) {
    if (line.includes(hint)) {
      hit = true
      break
    }
  }
  if (!hit) return
  try {
    entries.push(JSON.parse(line))
  } catch (e) {
    // 坏行宽容跳过 + warnOnce 留证（与 JSONL 全文解析器的逐行容忍语义一致；
    // 按文件去重防坏行密集的旧文件刷屏）
    warnOnce(
      `record-family-scan:${filePath}`,
      `[session-file-extraction] record family scan skipped a malformed line in ${filePath}`,
      e instanceof Error ? e.message : e,
    )
  }
}

/**
 * [U3 异步读入通道] 子代理族条目分片扫描生成器：每片 ≤ segmentBudgetBytes（软预算，
 * 行边界停），每片经 fs.promises 异步读盘（read 在 libuv 线程池执行，await 读即让出
 * 事件循环——查询应答与 /health 等请求可交错，无定时器切片）。到文件尾（或 truncated）
 * 即止，不追任务执行期间的新追加——游标推进到扫描时点 EOF，剩余增量留给
 * 下一轮核对（收敛语义，见 session-records异步读入任务）。
 *
 * 单源义务：分片调度节奏（片大小与读/切行状态机）只有这一份——异步整建（events-projection
 * buildInSegments）与超预算续读（session-records异步任务）两个消费方共用，防两处漂移；
 * 同步回执链（buildProjection / reconcileProjectionOnQuery）用同状态机的 sync 驱动。
 */
export async function* scanRecordFamilyInSegments(
  filePath: string,
  startOffset: number,
  segmentBudgetBytes: number,
): AsyncGenerator<RecordFamilyScanResult> {
  let offset = startOffset
  for (;;) {
    const scan = await scanRecordFamilyEntriesFromSessionFileAsync(filePath, offset, segmentBudgetBytes)
    yield scan
    if (scan.truncated || !scan.hasMore) return
    offset = scan.nextOffset
  }
}
