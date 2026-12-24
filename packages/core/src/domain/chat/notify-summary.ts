/**
 * bg-notify 边界聚合派生视图（D5，对话流系统通知渲染升级）——隐藏完成通知本体 → 展示数字。
 *
 * 独立成模块的理由（变化原因）：本文件是「通知载荷 → 计数/成败/耗时」的解析聚合范围，与
 * message-turns.ts 的「消息序列 → turn 分组」是两个变化原因（前者随载荷形态/判据演进，
 * 后者随分组规则演进）；且 message-turns.ts 已触及 eslint max-lines 门禁（500 计数行），
 * 聚合逻辑内联会把该文件推过线。消费方唯一（message-turns 规则 2 分支），派生结果存
 * TurnGroup.notifySummary / MessageTurn.notifySummary，渲染层零解析零回扫。
 *
 * 数据链：Message.details → 防御解析（@taiji/shared 单点 SSOT）→ 去重 + 判据 + 耗时聚合
 * （本文件）→ NotifySummary → Turn.vue 渲染。
 */
import {
  COMPLETE_NOTIFY_CUSTOM_TYPES,
  deriveClosedDisplay,
  parseBackgroundBashDetails,
  parseBgNotifyDetails,
  parseManagedSessionNotify,
  parseQuotaWatchFinishedNotify,
  parseSubagentGroupNotifyDetails,
  parseWorkflowResultNotify,
} from '@taiji/shared'
import type { BgNotifyRecord, Message } from '@taiji/shared'
// notify 通道 customType 词表单源（extension-protocol，与壳写点同源）
import { MANAGED_SESSION_NOTIFY_CONTRACT, QuotaWatchFinishedContract } from '@zhushanwen/extension-protocol/contracts'
import { SUBAGENT_GROUP_NOTIFY_CUSTOM_TYPE, WORKFLOW_RESULT_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'

/** bg-notify 单条记录的成败三态（D5 判据输出）：成功 / 失败 / 中性（取消、判据不可得）。 */
export type NotifyOutcome = 'success' | 'failed' | 'neutral'

/**
 * bg-notify 边界行聚合派生视图（D5）：分组层从隐藏完成通知本体派生的全部展示数字。
 * 「N 个后台任务完成 · M 失败 ●●● · 26m03s」的四类信息一一对应本结构字段。
 */
export interface NotifySummary {
  /** 去重后 record 数（single→1 / batch→items.length / workflow-result→1） */
  count: number
  /** 去重后判失败数 */
  failedCount: number
  /** 去重后非成功非失败数（cancelled / 消息级 parse null / workflow neutral） */
  neutralCount: number
  /** 去重后逐子代理判定（序 = 子代理首见序）——状态点列按此序逐点渲染 */
  outcomes: NotifyOutcome[]
  /** 去重后实际含 endedAt 值记录（含 endedAt >= startedAt 检查）的 max(endedAt) − min(startedAt)；
   *  无含值记录时不写入（= 不显耗时）。workflow 无时间字段不计入。 */
  durationMs?: number
}

/** 聚合中间记录：bg-notify 单条/批成员与 workflow-result 归一形态（去重 + 判据 + 耗时共用） */
interface NotifyRecordEntry {
  /** 去重键：BgNotifyRecord.id（轮终 key `id:round` 的 id 部）/ workflow details.runId /
   *  quota-watch 终态消息 msg.id（dmg-r1-4）/ 组交付 `notifyId:subagentId`（按成员去重） */
  key: string
  /** 轮次排序键（round ?? -1；归档/提示类无 round 让位于轮终；workflow 无轮次概念恒 -1） */
  turn: number
  outcome: NotifyOutcome
  /** 耗时聚合输入（workflow 无时间字段 → 缺席，不计入） */
  startedAt?: number
  endedAt?: number
}

/** 隐藏通知消息的展开结果：子代理列表 + 消息级解析失败计数 */
interface NotifyExtraction {
  records: NotifyRecordEntry[]
  /** 消息级 parse null（details 缺失/畸形：旧 session / 第三方写入）——不产出 record、
   *  不计入 count，只增 neutralCount（D5）。 */
  unparsed: number
}

/** bg-notify 单条判据两段式（D5）：① status 分派（legacy 五值联集）② running/closed 走
 *  shared deriveClosedDisplay 复用（与侧边栏派生视图同一函数——cancelled 中性 / gc+error 失败 /
 *  其余含 parent-* 级联关闭成功，勿回退成「error 有值即 failed」）。 */
function judgeBgNotifyRecord(record: BgNotifyRecord): NotifyOutcome {
  switch (record.status) {
    case 'done':
      return 'success'
    case 'failed':
      return 'failed'
    case 'cancelled':
      return 'neutral'
    case 'running':
    case 'closed': {
      const display = deriveClosedDisplay({
        closedReason: record.closedReason,
        error: record.error,
      })
      if (display === 'done') return 'success'
      return display === 'failed' ? 'failed' : 'neutral'
    }
    default:
      // 防御枚举漂移：解析只放行五值联集，未来新增 status 值落中性（不冒充成功）
      return 'neutral'
  }
}

/** 隐藏通知消息 → 子代理列表（D5 子代理口径）：subagent-bg-notify single→1 /
 *  batch→items.length；workflow-result→1（去重键 details.runId）；managed-session-notify→1
 *  （去重键 details.notifyId，D9）；quota-watch:finished→1（去重键 msg.id——投递侧一次守望
 *  终态 = 一条消息（arm.ts 每终态一次 deliverWatchFinished），session 不作去重键，否则同窗
 *  同 session 第二次守望终态被吞计致 count/failedCount 失真，dmg-r1-4）。
 *  message 级 parse null
 *  → 零子代理 + unparsed 1。 */
function extractNotifyRecords(msg: Message): NotifyExtraction {
  if (msg.customType === WORKFLOW_RESULT_CUSTOM_TYPE) {
    const notify = parseWorkflowResultNotify(msg.details)
    if (!notify) return { records: [], unparsed: 1 }
    return {
      records: [
        {
          key: notify.runId,
          turn: -1,
          outcome: notify.outcome === 'completed' ? 'success' : notify.outcome,
        },
      ],
      unparsed: 0,
    }
  }
  if (msg.customType === MANAGED_SESSION_NOTIFY_CONTRACT.customType) {
    const parsed = parseManagedSessionNotify(msg.details)
    if (!parsed) return { records: [], unparsed: 1 }
    return {
      records: [{ key: parsed.notifyId, turn: -1, outcome: parsed.outcome }],
      unparsed: 0,
    }
  }
  if (msg.customType === QuotaWatchFinishedContract.customType) {
    const parsed = parseQuotaWatchFinishedNotify(msg.details)
    if (!parsed) return { records: [], unparsed: 1 }
    return {
      // 去重键 = msg.id（dmg-r1-4）：details 无 per-watch 唯一位（startedAtMs 只进投递
      // 幂等键、deliveryId 契约可选但生产端不写入），而投递侧一次终态 = 一条消息，
      // msg.id 即 per-watch 唯一位；session 作键会把同窗第二次守望终态吞计。
      records: [{ key: msg.id, turn: -1, outcome: parsed.outcome }],
      unparsed: 0,
    }
  }
  // subagent 组交付（subagent-domain-redesign §6.2 M2）：一次交付一条消息，聚合按
  // 成员展开（count = 成员数、失败成员进 failedCount）——与 batch 展开成员同口径。
  // 去重键 = notifyId + 成员 subagentId：同次交付重放（notifyId 幂等键）按成员去重，
  // 成员之间互不吞计（只用 notifyId 会让同次交付的多成员在去重时折叠成首成员一条，
  // 失败成员被首成员的成败冒充）；round = -1 恒让位于轮终记录；无逐成员时间字段，
  // 不计入耗时聚合。
  if (msg.customType === SUBAGENT_GROUP_NOTIFY_CUSTOM_TYPE) {
    const parsed = parseSubagentGroupNotifyDetails(msg.details)
    if (!parsed) return { records: [], unparsed: 1 }
    return {
      records: parsed.members.map((m) => ({
        key: `${parsed.notifyId}:${m.subagentId}`,
        turn: -1,
        outcome: m.status === 'failed' ? 'failed' : m.status === 'cancelled' ? 'neutral' : 'success',
      })),
      unparsed: 0,
    }
  }
  const details = parseBgNotifyDetails(msg.details)
  if (!details) return { records: [], unparsed: 1 }
  // batch 形态经 U9 在投递层展平归单层；此处只展开一层（存量嵌套载荷的成员会被
  // parseSingleRecord 逐条拒绝，属 U9 前历史数据，解析侧零改动——D5 已登记）
  const items = 'batch' in details ? details.items : [details]
  return {
    records: items.map((record) => ({
      key: record.id,
      turn: record.turn ?? -1,
      outcome: judgeBgNotifyRecord(record),
      startedAt: record.startedAt,
      endedAt: record.endedAt,
    })),
    unparsed: 0,
  }
}

/** 子代理去重（D5）：同 id 取 round 最大者（round ?? -1 排序：归档/提示类让位于轮终；
 *  全部无 round 时取首条）。Map 保序——去重后序 = 子代理首见序（状态点列按此序渲染）。 */
function dedupeNotifyRecords(entries: NotifyRecordEntry[]): NotifyRecordEntry[] {
  const byKey = new Map<string, NotifyRecordEntry>()
  for (const entry of entries) {
    const prev = byKey.get(entry.key)
    if (prev === undefined || entry.turn > prev.turn) byKey.set(entry.key, entry)
  }
  return [...byKey.values()]
}

/** 耗时聚合（D5）：去重后实际含 endedAt 值记录（endedAt >= startedAt 检查，排除时钟回拨
 *  的负贡献）的 max(endedAt) − min(startedAt)——聚合集合 = 含值记录本身，混合组耗时只由
 *  这些记录贡献；无含值记录 → undefined（不显耗时）。 */
function aggregateNotifyDuration(records: NotifyRecordEntry[]): number | undefined {
  let maxEnd = Number.NEGATIVE_INFINITY
  let minStart = Number.POSITIVE_INFINITY
  let hasValue = false
  for (const r of records) {
    if (r.startedAt === undefined || r.endedAt === undefined || r.endedAt < r.startedAt) continue
    hasValue = true
    if (r.endedAt > maxEnd) maxEnd = r.endedAt
    if (r.startedAt < minStart) minStart = r.startedAt
  }
  return hasValue ? maxEnd - minStart : undefined
}

/** bg-notify 边界聚合归一本函数（D5）：message-turns 两个 MessageTurn 构造点共用
 *  （reuseOrRebuildTurn 重建分支 / 全量版 toRenderItems）——无空白组返回 undefined。 */
export function deriveNotifySummary(hiddenNotifies: Message[]): NotifySummary | undefined {
  if (hiddenNotifies.length === 0) return undefined
  const entries: NotifyRecordEntry[] = []
  let neutralCount = 0
  for (const msg of hiddenNotifies) {
    const { records, unparsed } = extractNotifyRecords(msg)
    entries.push(...records)
    neutralCount += unparsed
  }
  const records = dedupeNotifyRecords(entries)
  let failedCount = 0
  for (const record of records) {
    if (record.outcome === 'failed') failedCount += 1
    else if (record.outcome === 'neutral') neutralCount += 1
  }
  const summary: NotifySummary = {
    count: records.length,
    failedCount,
    neutralCount,
    outcomes: records.map((record) => record.outcome),
  }
  const durationMs = aggregateNotifyDuration(records)
  if (durationMs !== undefined) summary.durationMs = durationMs
  return summary
}

// ── 完成通知收纳明细行
// settle 收纳后 TurnMeta 展开区的逐条明细行数据。与 NotifySummary 同属「载荷解析聚合轴」：
// 判据/字段读取全部收敛在解析单点（shared 四 parser），渲染层零解析。

/** 收纳明细行的通知类型（三通道 + 托管会话 + 额度守望 + subagent 组第六成员） */
export type FoldedNoticeType = 'bash' | 'subagent' | 'workflow' | 'managed' | 'quota-watch' | 'subagent-group'

/** 一条被收纳完成通知的明细行视图（展开区一行 = 图标 → 类型词 → 摘要 → 状态 → 耗时 → id） */
export interface FoldedNoticeRow {
  type: FoldedNoticeType
  /** 一行摘要（bash = 命令原文 / subagent = agent 名 / workflow = run 名 / managed = notifyId /
   *  quota-watch = providerId）；解析不出语义字段的兜底 = 空串（行内摘要列留白，不冒充内容） */
  summary: string
  /** 悬停全文（subagent = result/error 全文；bash = 命令原文；quota-watch = 通知原文 content；
   *  其余回退 summary） */
  fullText: string
  /** 三态判定：成功 / 失败 / 中性（timeout、cancelled、判据不可得——不冒充成功） */
  outcome: NotifyOutcome
  /** bash 专有：exitCode（timeout 语义为 null）与 endReason——状态列显 `exit N` / 超时词 */
  exitCode?: number | null
  endReason?: 'natural' | 'timeout'
  /** 耗时 ms（bash / subagent 有；workflow / managed / quota-watch 无时间字段 → undefined 不显） */
  durationMs?: number
  /** 任务身份（bash taskId / subagent record id / workflow runId / managed notifyId /
   *  quota-watch sessionId） */
  id: string
}

/** 单条 background-bash 完成通知 → 明细行（解析 null 返回 null，消费侧跳过——消息另有
 *  兜底原文行通道，本函数不负责）。outcome 判据与 SystemNotice bashNotice 同口径：
 *  exit 0 成功 / exit N 失败 / timeout 与 exitCode 缺失中性（外部行现状不 warn，同档）。 */
function bashNoticeRow(msg: Message): FoldedNoticeRow | null {
  const bash = parseBackgroundBashDetails(msg.details)
  if (!bash) return null
  let outcome: NotifyOutcome
  if (bash.endReason === 'timeout' || bash.exitCode === null) {
    outcome = 'neutral'
  } else if (bash.exitCode === 0) {
    outcome = 'success'
  } else {
    outcome = 'failed'
  }
  return {
    type: 'bash',
    summary: bash.command,
    fullText: bash.command,
    outcome,
    exitCode: bash.exitCode,
    endReason: bash.endReason,
    durationMs: bash.durationMs,
    id: bash.taskId,
  }
}

/** 单条 subagent-bg-notify 通知消息 → 明细行列表（单条 / batch 展开与 D5 同口径；
 *  解析失败返回空列表）。summary 取 agent 名，result/error 全文进 fullText 悬停。 */
function subagentNoticeRows(msg: Message): FoldedNoticeRow[] {
  const details = parseBgNotifyDetails(msg.details)
  if (!details) return []
  const items = 'batch' in details ? details.items : [details]
  return items.map((record) => ({
    type: 'subagent' as const,
    summary: record.agent,
    fullText: record.result ?? record.error ?? record.agent,
    outcome: judgeBgNotifyRecord(record),
    durationMs:
      record.endedAt !== undefined && record.startedAt <= record.endedAt
        ? record.endedAt - record.startedAt
        : undefined,
    id: record.id,
  }))
}

/** 单条 workflow-result 通知消息 → 明细行（解析 null 返回 null）。summary 取 run 名
 *  （旧载荷缺失回退空串，不回退 runId——id 列已单列，摘要列不重复技术键）；fullText
 *  取通知原文 content（结果/错误原文与 spill、run log 路径所在处），缺省回退 name/runId。 */
function workflowNoticeRow(msg: Message): FoldedNoticeRow | null {
  const notify = parseWorkflowResultNotify(msg.details)
  if (!notify) return null
  const content = typeof msg.content === 'string' ? msg.content : ''
  return {
    type: 'workflow',
    summary: notify.name ?? '',
    fullText: content !== '' ? content : (notify.name ?? notify.runId),
    outcome: notify.outcome === 'completed' ? 'success' : notify.outcome,
    id: notify.runId,
  }
}

/** 单条 managed-session-notify 通知消息 → 明细行（解析 null 返回 null）。 */
function managedNoticeRow(msg: Message): FoldedNoticeRow | null {
  const parsed = parseManagedSessionNotify(msg.details)
  if (!parsed) return null
  return {
    type: 'managed',
    summary: parsed.notifyId,
    fullText: parsed.notifyId,
    outcome: parsed.outcome,
    id: parsed.notifyId,
  }
}

/** 单条 subagent-group-notify 通知消息 → 明细行（解析 null 返回空列表）。一次交付一行：
 *  summary = 组名（含交付序号），悬停全文 = 通知原文 content（每成员一行索引 + 文件
 *  指针即悬停要读的全文），聚合成败 = 任一成员 failed → failed / 任一 cancelled →
 *  neutral / 其余 success；id = groupId。 */
function subagentGroupNoticeRow(msg: Message): FoldedNoticeRow | null {
  const parsed = parseSubagentGroupNotifyDetails(msg.details)
  if (!parsed) return null
  const failed = parsed.members.some((m) => m.status === 'failed')
  const cancelled = parsed.members.some((m) => m.status === 'cancelled')
  const outcome: NotifyOutcome = failed ? 'failed' : cancelled ? 'neutral' : 'success'
  const content = typeof msg.content === 'string' ? msg.content : ''
  return {
    type: 'subagent-group',
    summary: `#${parsed.delivery} ${parsed.groupId}`,
    fullText: content !== '' ? content : parsed.resultFile,
    outcome,
    id: parsed.groupId,
  }
}

/** 单条 quota-watch:finished 通知消息 → 明细行（解析 null 返回 null）。summary 取守望
 *  providerId，id 取归属 sessionId；悬停全文 = 通知原文 content（唤醒/失败正文即悬停要读的
 *  全文，同 bash「命令原文」口径），缺/非串回退 providerId。无时长字段（守望等待时长未进
 *  details）→ durationMs 缺席不显。 */
function quotaWatchNoticeRow(msg: Message): FoldedNoticeRow | null {
  const parsed = parseQuotaWatchFinishedNotify(msg.details)
  if (!parsed) return null
  const content = typeof msg.content === 'string' ? msg.content : ''
  return {
    type: 'quota-watch',
    summary: parsed.providerId,
    fullText: content !== '' ? content : parsed.providerId,
    outcome: parsed.outcome,
    id: parsed.sessionId,
  }
}

/**
 * 被收纳完成通知消息列表 → 展开明细行
 * 输入 = MessageTurn.foldedNotices（分组层按到达序附着，消息原地搬家不复制不转换）；
 * 输出序 = 输入序（batch 形态原地展开成员序）。bash 消息解析失败时跳过（消息保持
 * 现状外部行渲染，不产生明细行——与「外部行是临时形态、失败降级回外部」一致）。
 * 纯函数：相同输入相同输出，无副作用。
 */
export function deriveFoldedNoticeRows(messages: Message[]): FoldedNoticeRow[] {
  const rows: FoldedNoticeRow[] = []
  for (const msg of messages) {
    if (msg.role !== 'system') continue
    const custom = msg.customType
    if (custom === WORKFLOW_RESULT_CUSTOM_TYPE) {
      const row = workflowNoticeRow(msg)
      if (row) rows.push(row)
      continue
    }
    if (custom === MANAGED_SESSION_NOTIFY_CONTRACT.customType) {
      const row = managedNoticeRow(msg)
      if (row) rows.push(row)
      continue
    }
    // 额度守望（quota-watch:finished ∈ COMPLETE_NOTIFY 泛化集合）须先于泛化分支分派：
    // 其 details 无 bg-notify 必需键（id/status/agent/startedAt），走泛化 subagentNoticeRows
    // 解析必 null → 明细行恒空（round-2 dmg-r2-1）。subagent-group-notify 同理前置
    // （details 形状不同族，泛化解析必 null）。
    if (custom === QuotaWatchFinishedContract.customType) {
      const row = quotaWatchNoticeRow(msg)
      if (row) rows.push(row)
      continue
    }
    if (custom === SUBAGENT_GROUP_NOTIFY_CUSTOM_TYPE) {
      const row = subagentGroupNoticeRow(msg)
      if (row) rows.push(row)
      continue
    }
    if (custom !== undefined && COMPLETE_NOTIFY_CUSTOM_TYPES.has(custom)) {
      rows.push(...subagentNoticeRows(msg))
      continue
    }
    const row = bashNoticeRow(msg)
    if (row) rows.push(row)
  }
  return rows
}
