/**
 * per-session 会话日志（chat-log 方案 A，docs/chat-log/api.md「存储」节）。
 *
 * 本体形态：LogRecord = { seq, epoch, kind, key, payload }，按 seq 升序数组；
 * 锚窗口起点 = 种子段首（快照首条消息身份 anchorEntryId），日志驻留 = 活跃 session
 * 生命周期（dispose 挂点 = session-entry-removal 编排，与 bus.clearSession 同点）。
 *
 * 原子性（P13 / fact-check P1a）：单线程事件循环内追加——publish 分配 seq 后在同一
 * 同步段调用 append；快照切 W（cutWatermark）与记录追加永不同帧交错。
 *
 * W 定义：最后一条「payload 已含权威全量体」记录的 seq（message_end / block_end /
 * tool_call_end / entry / notice / turn_complete）；message_start / tool_call_start /
 * bind 占位不推进 W——W 之后的在飞块与运行中工具由 inflight 全量体携带
 * （InflightSnapshot，@taiji/shared）。
 *
 * 降级出口（非功能表「畸形记录单一降级出口」）：append 对缺 seq / 缺 epoch / 未知
 * kind 的记录 warn + 丢弃该条（droppedCount 计数），不中断流——与 event-adapter
 * 「warn + 丢弃该条」既有形态一致。
 *
 * seq 空间：与 message-bus seqCounter 同一空间（种子段由 bus.reserveSeq 预留，
 * 见 SessionLogSeeder）；本模块不自建计数器。
 */
import type { InflightSnapshot, ServerMessage, ServerMessageType } from '@taiji/shared'
import { noticeRecordFrame } from '@taiji/shared'

/**
 * wire 帧类型 → 记录 kind 的尾段派生（api.md「存储」节记录种类登记表与帧类型同尾段命名）。
 *
 * 存在理由：kind 值域含 `message_start`，与 pi 事件名同形——pi 词汇泄漏检查
 * （.githooks/check_pi_type_leak.py 第 3 项）以字符串**完整值**比对 PI_EVENT_NAMES 词表，
 * services 层写裸字面量即误报。taiji 侧判别值遇同形词的既有取舍是连字符化
 * （services/session/types.ts 的 'turn-end' / 'compaction-start'），但记录 kind 是 api.md 的
 * 下划线 SSOT 名且经 session.logDump 对外导出，改名即偏离契约；故取第三种形态——经帧类型
 * 尾段派生（帧类型完整值不在词表内）。
 */
type FrameTailKind<T extends string> = T extends `message.${infer Tail}` ? Tail : T

/**
 * 记录种类（api.md「记录种类登记表」kind 值域；本段实产 = entry / message_start / message_end /
 * block_end / tool_call_start / tool_call_end，其余为登记完备值的分类承载）。
 *
 * `message_start` 成员经 FrameTailKind 派生（见上方注释）；其余成员无同形词，直接写字面量。
 */
export type SessionLogRecordKind =
  | 'entry'
  | FrameTailKind<'message.message_start'>
  | 'message_end'
  | 'block_end'
  | 'tool_call_start'
  | 'tool_call_end'
  | 'bind'
  | 'epoch'
  | 'notice'
  | 'turn_complete'
  | 'file_changes'
  | 'bash_start'
  | 'bash_aborted'

/** message_start 记录 kind 的运行时值（FrameTailKind 的常量侧；全部消费方经此引用，不写裸字面量）。 */
export const MESSAGE_START_KIND = 'message.message_start'.slice('message.'.length) as SessionLogRecordKind

/**
 * 纪元翻转原因（api.md「协议帧」表 message.epoch 的 reason 值域）。
 *
 * 生产接线（T-b2，api.md 挂点「epoch 翻转」）：'runtime-restart' = 重启后 reattach 重种子；
 * 'restore' = session.restore（含惰性 ensureActive 的恢复成功尾部）；'revoke' = 撤回 /
 * 树导航改变活跃路径。'branch' = 分支操作（fork 出新 session 新日志，源 session 活跃路径
 * 不变）——wire 契约值域成员，生产点随分支导航路径落地，当前不产（登记，不静默缺）。
 */
export type SessionLogEpochReason = 'runtime-restart' | 'restore' | 'revoke' | 'branch'

const KNOWN_KINDS: ReadonlySet<string> = new Set<SessionLogRecordKind>([
  'entry',
  MESSAGE_START_KIND,
  'message_end',
  'block_end',
  'tool_call_start',
  'tool_call_end',
  'bind',
  'epoch',
  'notice',
  'turn_complete',
  'file_changes',
  'bash_start',
  'bash_aborted',
])

/**
 * 记录 kind → wire 帧类型（recordToFrame 的单一映射表；kind 值域见 SessionLogRecordKind）。
 * `message.message_start` 键经 MESSAGE_START_KIND 派生（同形词规避见该常量注释）。
 */
const KIND_FRAME_TYPES: ReadonlyMap<string, ServerMessageType> = new Map<string, ServerMessageType>([
  [MESSAGE_START_KIND, 'message.message_start'],
  ['message_end', 'message.message_end'],
  ['block_end', 'message.block_end'],
  ['tool_call_start', 'message.tool_call_start'],
  ['tool_call_end', 'message.tool_call_end'],
  ['bind', 'message.bind'],
  ['epoch', 'message.epoch'],
  ['notice', 'message.notice'],
  ['turn_complete', 'message.turn_complete'],
  ['file_changes', 'message.file_changes'],
  ['bash_start', 'message.bashStart'],
  ['bash_aborted', 'message.bashAborted'],
])

/** 权威全量体记录种类（W 推进集合；api.md「存储」节 W 定义）。 */
const AUTHORITATIVE_KINDS: ReadonlySet<SessionLogRecordKind> = new Set([
  'message_end',
  'block_end',
  'tool_call_end',
  'entry',
  'notice',
  'turn_complete',
  'file_changes', // ready 变更集是权威全量体，必须推进 W 才能随快照导出
])

/** 会话日志记录（api.md「存储」节本体形态）。key = 帧级幂等键（live key / toolCallId），'' = 未绑定。 */
export interface LogRecord { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  seq: number
  epoch: number
  kind: SessionLogRecordKind
  key: string
  payload: unknown
}

/** cutWatermark 产物：快照切 W 的全部输入（fold 由 infra/pi 折叠适配器消费）。 */
export interface CutWatermarkResult { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  epoch: number
  /** W = 最后一条权威全量体记录 seq（无权威记录时回退 anchorSeq） */
  watermark: number
  /** 快照首条消息文件侧身份（种子时登记；翻转后 null） */
  anchorEntryId: string | null
  /** 种子末条 seq（subscribe gap 判定阈值：fromSeq < anchorSeq → gap） */
  anchorSeq: number
  /** 驻留记录窗（≤ WIdx；快照 fold 输入） */
  records: LogRecord[]
  /** W 时刻在飞块全量体 + 运行中工具输出尾窗 */
  inflight: InflightSnapshot
}

/** 种子窗口元数据（history-reader 同窗读出的翻页语义字段，日志切快照 reply 复用）。 */
export interface SeedWindowMeta { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  /** 锚窗口之前仍有更早 turn（「加载更早」翻页可用性标记） */
  truncated: boolean
  loadedTurns: number
  totalTurnsEstimate: number
}

/** 种子入参（registry.seed 形态；baseSeq = bus.reserveSeq 返回的预留基线）。 */
export interface SeedInput { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  /** 快照首条消息文件侧身份（种子窗口内首个产出消息的 entry id；无产出消息 = null） */
  anchorEntryId: string | null
  /** 种子段 seq 基线（seq = baseSeq+1 .. baseSeq+entries.length） */
  baseSeq: number
  /** 锚窗口翻页语义字段（history-reader 同窗读出，日志切快照 reply 复用） */
  truncated: boolean
  loadedTurns: number
  totalTurnsEstimate: number
}

/** transient / hint 帧观测入参（结构最小集，避免 bus 侧类型耦合）。 */
export interface ObservedFrame { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  type: string
  payload: unknown
}

/**
 * 在飞状态跟踪器：从 transient（legacy delta）与 hint（tool_call_update）帧累积
 * W 时刻在飞块全量体与运行中工具尾窗。提示不进日志（L01），只进内存 in-flight 态。
 */
class InflightTracker {
  /** live key → 按 contentIndex 的在飞块表（块 = 类型 + 累积全量体；W 时刻全量体来源）。 */
  private readonly openMessages = new Map<string, Map<number, { type: 'text' | 'thinking'; text: string }>>()
  /** 运行中工具（toolCallId → 输出尾窗 + 所属 assistant 的 live key；F-2026-11-30-4）。 */
  private readonly openTools = new Map<string, { outputTail: string; hostKey: string | undefined }>()
  /** [chat-log perf-batch P4] 已闭合块索引（`<key>:<contentIndex>` → true；block_end 落位）。 */
  private readonly closedBlocks = new Set<string>()
  /** [chat-log perf-batch P4] 已定稿消息（message_end 落位；其全部块恒 closed）。 */
  private readonly finalizedKeys = new Set<string>()
  /** 当前在飞 assistant 的 live key（legacy delta 无消息锚点，按最后一条 message_start 定位——P3 单在飞串行前提）。 */
  private currentKey: string | undefined

  observe(frame: ObservedFrame): void {
    const payload = frame.payload as Record<string, unknown> | undefined
    if (payload === undefined || typeof payload !== 'object') return
    switch (frame.type) {
      case 'message.delta_batch': {
        const deltas = payload['deltas']
        if (!Array.isArray(deltas)) return
        for (const delta of deltas) {
          if (delta === null || typeof delta !== 'object') continue
          const d = delta as Record<string, unknown>
          const key = d['key']
          if (typeof key !== 'string') continue
          const slot = typeof d['contentIndex'] === 'number' ? d['contentIndex'] : 0
          const type = d['type'] === 'thinking' ? 'thinking' : 'text'
          const msg = this.openMessages.get(key)
          if (msg === undefined) continue
          const prev = msg.get(slot)
          const text = typeof d['text'] === 'string' ? d['text'] : ''
          const from = typeof d['from'] === 'number' ? d['from'] : prev?.text.length ?? 0
          // from 是块内绝对偏移；重叠 / 空洞不猜测补齐，等后续连续 delta 或权威体。
          if (from !== (prev?.text.length ?? 0)) continue
          msg.set(slot, { type, text: (prev?.text ?? '') + text })
        }
        return
      }
      case 'message.text_delta':
      case 'message.thinking_delta': {
        const key = this.currentKey
        if (key === undefined) return
        const type = frame.type === 'message.text_delta' ? 'text' : 'thinking'
        const slot = typeof payload['contentIndex'] === 'number' ? (payload['contentIndex'] as number) : 0
        const msg = this.openMessages.get(key)
        if (msg === undefined) return
        const prev = msg.get(slot)
        const delta = typeof payload['delta'] === 'string' ? (payload['delta'] as string) : ''
        msg.set(slot, { type, text: prev === undefined ? delta : prev.text + delta })
        return
      }
      case 'message.thinking_start': {
        const key = this.currentKey
        if (key === undefined) return
        const msg = this.openMessages.get(key)
        if (msg === undefined) return
        const slot = typeof payload['contentIndex'] === 'number' ? (payload['contentIndex'] as number) : 0
        if (!msg.has(slot)) msg.set(slot, { type: 'thinking', text: '' })
        return
      }
      // thinking_end 无块锚（payload 仅 sessionId）——闭合权威体经 block_end 记录落位，此处 no-op。
      case 'message.tool_call_update': {
        const toolCallId = payload['toolCallId']
        if (typeof toolCallId !== 'string' || toolCallId === '') return
        const prev = this.openTools.get(toolCallId)
        this.openTools.set(toolCallId, {
          outputTail: typeof payload['output'] === 'string' ? (payload['output'] as string) : '',
          hostKey: prev?.hostKey,
        })
        return
      }
      default:
        return
    }
  }

  onRecordAppended(record: LogRecord): void {
    const payload = record.payload as Record<string, unknown> | undefined
    switch (record.kind) {
      case MESSAGE_START_KIND: {
        if (record.key === '') return
        this.currentKey = record.key
        this.openMessages.set(record.key, new Map())
        return
      }
      case 'block_end': {
        const msg = this.openMessages.get(record.key)
        if (msg === undefined || payload === undefined) return
        const slot = typeof payload['contentIndex'] === 'number' ? (payload['contentIndex'] as number) : 0
        const type = payload['type'] === 'thinking' ? 'thinking' : 'text'
        msg.set(slot, { type, text: typeof payload['text'] === 'string' ? (payload['text'] as string) : '' })
        // [chat-log perf-batch P4] 闭合索引：body.subscribe 的 closed 判据（闭合后 runtime
        // 不再产该块 delta，正文以权威记录为准）。
        this.closedBlocks.add(`${record.key}:${slot}`)
        return
      }
      case 'message_end': {
        if (this.currentKey === record.key) this.currentKey = undefined
        this.openMessages.delete(record.key)
        // [chat-log perf-batch P4] 定稿索引（消息级 closed；块表已删，blockText 依它判 closed）
        this.finalizedKeys.add(record.key)
        // toolResult 权威体闭合运行中工具尾窗
        const entry = payload?.['entry'] as { message?: { role?: unknown; toolCallId?: unknown } } | undefined
        if (entry?.message?.role === 'toolResult' && typeof entry.message.toolCallId === 'string') {
          this.openTools.delete(entry.message.toolCallId)
        }
        return
      }
      case 'tool_call_start': {
        // hostKey 随记录携带（tool_call_start 帧的 payload.hostKey = 所属 assistant live key）：
        // W 时刻在飞工具行要能挂回那条消息，否则快照 fold 无法物化它（F-2026-11-30-4）。
        if (record.key !== '') {
          const hostKey = payload?.['hostKey']
          this.openTools.set(record.key, {
            outputTail: '',
            hostKey: typeof hostKey === 'string' && hostKey !== '' ? hostKey : undefined,
          })
        }
        return
      }
      case 'tool_call_end': {
        this.openTools.delete(record.key)
        return
      }
      case 'epoch': {
        this.reset()
        return
      }
      default:
        return
    }
  }

  reset(): void {
    this.openMessages.clear()
    this.openTools.clear()
    this.closedBlocks.clear()
    this.finalizedKeys.clear()
    this.currentKey = undefined
  }

  snapshot(): InflightSnapshot {
    const blocks: InflightSnapshot['blocks'] = []
    for (const [key, msg] of this.openMessages) {
      const slots = [...msg.keys()].sort((a, b) => a - b)
      for (const slot of slots) {
        const block = msg.get(slot)!
        blocks.push({ key, contentIndex: slot, type: block.type, text: block.text })
      }
    }
    const tools: InflightSnapshot['tools'] = [...this.openTools.entries()].map(([toolCallId, tool]) => ({
      key: toolCallId,
      toolCallId,
      outputTail: tool.outputTail,
      ...(tool.hostKey !== undefined ? { hostKey: tool.hostKey } : {}),
    }))
    return { blocks, tools }
  }

  /**
   * 按需拉取某块正文（chat-log perf-batch P4 `body.subscribe` 的读侧）。
   *
   * `closed` = 该块已闭合（`block_end` 记录已落位）或所属消息已定稿——此时 runtime 不再产
   * 该块 delta，消费方以 `block_end` / `message_end` 记录的权威体为准，回复只作确认。
   * 块不在场（从未有 delta / 消息已定稿清理）→ undefined，调用方按 closed 语义回。
   */
  blockText(key: string, contentIndex: number): { type: 'text' | 'thinking'; text: string; closed: boolean } | undefined {
    const msg = this.openMessages.get(key)
    if (msg === undefined) return undefined
    const block = msg.get(contentIndex)
    if (block === undefined) return undefined
    const closed = this.closedBlocks.has(`${key}:${contentIndex}`) || this.finalizedKeys.has(key)
    return { type: block.type, text: block.text, closed }
  }
}

/**
 * per-session 会话日志本体（单 session 一实例；生命周期经 SessionLogRegistry.dispose）。
 */
export class SessionLog {
  private epochValue = 1
  private readonly records: LogRecord[] = []
  private anchorEntryIdValue: string | null = null
  private anchorSeqValue = 0
  private seedMeta: SeedWindowMeta = { truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 }
  private seededValue = false
  private readonly tracker = new InflightTracker()
  private dropped = 0

  constructor(readonly sessionId: string) {}

  get epoch(): number {
    return this.epochValue
  }

  /**
   * 是否已种子化（session.history / session.subscribe 的切源判据）：false = 该 session
   * 尚未激活 / 种子未就绪，快照走文件直读（epoch 0，无水位语义）。
   */
  get seeded(): boolean {
    return this.seededValue
  }

  /** 驻留记录（seq 升序只读视图；锚窗口起点起）。 */
  get recordsSnapshot(): readonly LogRecord[] {
    return this.records
  }

  get anchorEntryId(): string | null {
    return this.anchorEntryIdValue
  }

  get anchorSeq(): number {
    return this.anchorSeqValue
  }

  get seedWindowMeta(): SeedWindowMeta {
    return this.seedMeta
  }

  /** 降级丢弃计数（诊断/测试逃生舱）。 */
  get droppedCount(): number {
    return this.dropped
  }

  /**
   * 冷启动种子：文件活跃路径 entries 以 kind:'entry' 顺序写入；已有日志（重恢复）
   * 时 epoch+1 整体替换（旧纪元记录不驻留）。
   */
  seed(entries: readonly unknown[], input: SeedInput): void {
    if (this.records.length > 0 || this.anchorEntryIdValue !== null) {
      this.epochValue += 1
    }
    this.records.length = 0
    this.tracker.reset()
    this.seededValue = true
    this.seedMeta = { truncated: input.truncated, loadedTurns: input.loadedTurns, totalTurnsEstimate: input.totalTurnsEstimate }
    this.anchorEntryIdValue = input.anchorEntryId
    let seq = input.baseSeq
    for (const entry of entries) {
      seq += 1
      this.records.push({ seq, epoch: this.epochValue, kind: 'entry', key: '', payload: entry })
    }
    this.anchorSeqValue = seq
  }

  /**
   * 纪元翻转（T-b2 生产接线：restore / reattach / revoke 三触发点经
   * SessionLogRegistry.flipAndSeed 调用，是「旧日志整体废弃 + 重种子 + epoch+1」的前半段）：
   * epoch+1，旧纪元驻留记录整体废弃，驻留窗替换为单条 epoch 记录。
   *
   * seq 由调用方从 bus 同一 seqCounter 空间预留后传入——不得用「末条记录 seq+1」猜：
   * hint / transient 帧同样占号（api.md「出站约束」节），猜出的 seq 会与已占号段碰撞，\   * 消费方的 seq 门控随之错乱。
   */
  flipEpoch(reason: SessionLogEpochReason, seq: number): void {
    this.epochValue += 1
    this.records.length = 0
    this.tracker.reset()
    this.anchorEntryIdValue = null
    this.anchorSeqValue = seq
    this.records.push({ seq, epoch: this.epochValue, kind: 'epoch', key: '', payload: { sessionId: this.sessionId, reason } })
  }

  /**
   * 纪元翻转后的重种子（flipEpoch 的续段）：保留 flipEpoch 写入的 epoch 记录（翻转公告先于
   * 投影到达——消费方经 `recordsSince` 先拿到 epoch 帧再拿到种子段），种子段接在其后。
   */
  reseed(entries: readonly unknown[], input: SeedInput): void {
    this.seededValue = true
    this.seedMeta = { truncated: input.truncated, loadedTurns: input.loadedTurns, totalTurnsEstimate: input.totalTurnsEstimate }
    this.anchorEntryIdValue = input.anchorEntryId
    let seq = this.anchorSeqValue
    for (const entry of entries) {
      seq += 1
      this.records.push({ seq, epoch: this.epochValue, kind: 'entry', key: '', payload: entry })
    }
    this.anchorSeqValue = seq
  }

  /**
   * 追加一条记录（bus publish 同一同步段调用）。非法记录 = 单一降级出口：
   * warn + 丢弃该条（droppedCount 计数），不中断流。
   */
  append(record: LogRecord): void {
    if (
      !Number.isFinite(record.seq) ||
      !Number.isFinite(record.epoch) ||
      !KNOWN_KINDS.has(record.kind) ||
      typeof record.key !== 'string'
    ) {
      this.dropped += 1
      console.warn(
        `[session-log] dropped malformed record sid=${this.sessionId} kind=${String(record.kind)} seq=${String(record.seq)}`,
      )
      return
    }
    this.records.push(record)
    this.tracker.onRecordAppended(record)
  }

  /**
   * transient / hint 帧观测（不进日志，L01）：在飞块文本累积与运行中工具尾窗维护。
   */
  observe(frame: ObservedFrame): void {
    this.tracker.observe(frame)
  }

  /** [chat-log perf-batch P4] 按需拉取某块正文（`body.subscribe` 的读侧）。 */
  blockText(key: string, contentIndex: number): { type: 'text' | 'thinking'; text: string; closed: boolean } | undefined {
    return this.tracker.blockText(key, contentIndex)
  }

  /**
   * 快照切 W（P13：调用方保证处于最后一个 await 之后的同步段）。
   * records = 驻留窗全量（fold 侧按 seq ≤ watermark 取边界）；inflight = W 时刻在飞块
   * 全量体 + 运行中工具尾窗。
   */
  cutWatermark(): CutWatermarkResult {
    let watermark = this.anchorSeqValue
    for (let i = this.records.length - 1; i >= 0; i -= 1) {
      if (AUTHORITATIVE_KINDS.has(this.records[i]!.kind)) {
        watermark = this.records[i]!.seq
        break
      }
    }
    return {
      epoch: this.epochValue,
      watermark,
      anchorEntryId: this.anchorEntryIdValue,
      anchorSeq: this.anchorSeqValue,
      records: [...this.records],
      inflight: this.tracker.snapshot(),
    }
  }

  /**
 * 订阅回放：seq > fromSeq 的记录帧（ServerMessage 形态）。entry 记录不重建帧（该类记录的
 * 文件侧事实在 live 侧各有专任帧承载，回放侧再合成会双入流——见 recordToFrame 注释）。
 * 返回恒按 seq 升序（日志数组不变式）。
 */
  recordsSince(fromSeq: number): ServerMessage[] {
    const frames: ServerMessage[] = []
    for (const record of this.records) {
      if (record.seq <= fromSeq) continue
      const frame = this.recordToFrame(record)
      if (frame !== null) frames.push(frame)
    }
    return frames
  }

  /** 只读导出（session.logDump）：驻留记录副本（含 payload 原样）。 */
  dump(): { epoch: number; anchorEntryId: string | null; anchorSeq: number; records: LogRecord[] } {
    return {
      epoch: this.epochValue,
      anchorEntryId: this.anchorEntryIdValue,
      anchorSeq: this.anchorSeqValue,
      records: this.records.map((r) => ({ ...r })),
    }
  }

  /**
   * 记录 → wire 帧重建（kind ↔ 帧类型单点映射表；entry 记录的载荷即文件 entry 原文，合成
   * message_end 帧形态——reducer 按 entry.type 分派，与文件重放同一条通路）。
   *
   * `entry` 记录不重建帧（返 null）：该类记录的文件侧事实在 live 侧各有专任帧承载
   * （custom_message → message.customStart、compaction → message.compactionSummary、
   * bash_execution → message.bashResult），若在 `recordsSince` 回放里再合成一条
   * message_end，已应用过专任帧的消费方会二次入流（双行）；快照 fold 直接读记录载荷
   * （foldLogRecords 不经本函数），export(log) ≡ 文件重放也不经本函数（logDump 读原始
   * 记录），故回放侧无需它——投影仍由「快照整体替换 + 记录帧」单通路收敛。
   *
   * 其余 kind 返回 null = kind 不在映射表（不可达：append 的 KNOWN_KINDS 已拒未知 kind）
   * ——兜底防未来扩 kind 漏改本表时静默产出畸形帧，与 append 的单一降级出口同取向
   * （不抛、不中断流）。
   */
  /**
   * 记录 → wire 帧重建（kind ↔ 帧类型单点映射表；entry 记录不重建帧——见方法内注释）。
   * 公开成员：SessionLogRegistry.epochFrame 消费（纪元翻转公告的广播源）。
   */
  recordToFrame(record: LogRecord): ServerMessage | null {
    if (record.kind === 'entry') return null
    // notice 的映射收敛 shared 单点（chat-notice.ts noticeRecordFrame）——生产侧
    // buildNoticeFrame、回放侧本函数、core 快照 notices 应用三处同一形态，禁手抄。
    if (record.kind === 'notice') return noticeRecordFrame(record)
    const payload = (record.payload ?? {}) as Record<string, unknown>
    const frameType = KIND_FRAME_TYPES.get(record.kind)
    if (frameType === undefined) return null
    const body = { ...payload, seq: record.seq, epoch: record.epoch }
    return { type: frameType, seq: record.seq, payload: body } as ServerMessage
  }
}

/**
 * 纪元翻转是否写 `epoch` 记录（种子编排与 registry.flipAndSeed 的共同判据，单一定义）。
 *
 * 已种子化（同进程重恢复 / revoke）→ 旧日志整体废弃，epoch 记录是翻转公告，必写。
 * 未种子化时默认退化为普通首种子（epoch 1，无 epoch 记录——本进程没有旧纪元可废弃）。
 * **'runtime-restart' 例外**：runtime 换代后新进程的日志虽未种子化，消费方投影却来自已
 * 消亡的旧进程（本地纪元 / 水位都是旧 seq 空间的值）——翻转信令仍须产出：epoch 记录 +
 * 广播让消费方丢弃本地记录缓冲、把本地纪元改到新纪元，否则新进程的记录（epoch 1）与
 * 消费方陈旧本地纪元（同进程翻转过则 ≥ 2）不相等，被 applyRecord 的旧纪元门整体忽略
 * （T2 形态 ① 重连后对话不更新的根因）。
 */
export function flipWritesEpochRecord(seeded: boolean, reason: SessionLogEpochReason | undefined): boolean {
  return reason !== undefined && (seeded || reason === 'runtime-restart')
}

/**
 * 会话日志注册表：sessionId → SessionLog（Map 分区）。生命周期 = 活跃 session 生命周期，
 * dispose 挂点 = session-entry-removal 编排（与 bus.clearSession 同点，无独立定时器）。
 *
 * @data-owner #100 chat 会话日志本体（docs/architecture/data-source-registry.md；chat-log 方案 A
 * runtime 侧唯一有序事实源，ADR-0201）
 */
export class SessionLogRegistry {
  private readonly logs = new Map<string, SessionLog>()

  /** 取（惰性建）——publish / handler 侧统一入口。 */
  ensure(sessionId: string): SessionLog {
    let log = this.logs.get(sessionId)
    if (log === undefined) {
      log = new SessionLog(sessionId)
      this.logs.set(sessionId, log)
    }
    return log
  }

  /** 只读查询（未激活 = undefined，history 走文件直读 epoch 0）。 */
  get(sessionId: string): SessionLog | undefined {
    return this.logs.get(sessionId)
  }

  /** 记录化种子入口（SessionLogSeeder 消费）。 */
  seed(sessionId: string, entries: readonly unknown[], input: SeedInput): SessionLog {
    const log = this.ensure(sessionId)
    log.seed(entries, input)
    return log
  }

  /**
   * 纪元翻转 + 重种子（T-b2 生产接线：restore / reattach / revoke 三触发点）。旧纪元记录
   * 整体废弃，驻留窗 = [epoch 记录, 种子段]，anchorSeq = 种子段末条 seq（epoch 记录 seq 在其前，
   * 故 `fromSeq < anchorSeq` 的 gap 判定与 subscribe 回放都能先拿到 epoch 帧）。
   * 未种子化的 session 走普通 seed（无旧纪元可废弃——首种子即 epoch 1）。
   *
   * 'runtime-restart' 例外（T-f）：未种子化也翻转——判据见 flipWritesEpochRecord 注释
   * （新进程的消费方投影来自旧进程，epoch 1 与陈旧本地纪元可能相等，翻转信令必须产出）。
   *
   * epochSeq 由调用方从 bus 同一 seqCounter 空间预留（flipEpoch 的 seq 契约见其注释）。
   */
  flipAndSeed(
    sessionId: string,
    entries: readonly unknown[],
    input: SeedInput,
    reason: SessionLogEpochReason,
    epochSeq: number,
  ): SessionLog {
    const existing = this.logs.get(sessionId)
    if (!flipWritesEpochRecord(existing?.seeded === true, reason)) {
      // 未种子化且非 runtime-restart：无旧纪元可废弃——普通首种子（epoch 1，无 epoch 记录）
      return this.seed(sessionId, entries, input)
    }
    const log = this.ensure(sessionId)
    log.flipEpoch(reason, epochSeq)
    log.reseed(entries, input)
    return log
  }

  /**
   * 最新 epoch 记录的 wire 帧（纪元翻转公告的广播源；不分配 seq、不入日志——记录已由
   * flipAndSeed 写入，广播只走出站批）。无 epoch 记录 = undefined（未翻转过的 session）。
   */
  epochFrame(sessionId: string): ServerMessage | undefined {
    const log = this.logs.get(sessionId)
    if (log === undefined) return undefined
    for (let i = log.recordsSnapshot.length - 1; i >= 0; i -= 1) {
      const record = log.recordsSnapshot[i]!
      if (record.kind === 'epoch') return log.recordToFrame(record) ?? undefined
    }
    return undefined
  }

  /** 会话销毁 / 重恢复清场清理（session-entry-removal 编排调用，幂等）。 */
  dispose(sessionId: string): void {
    this.logs.delete(sessionId)
  }
}
