/**
 * Subagent 提取器 —— 从 session entry 列表派生 SubagentRecord[]。
 *
 * [W18] 本文件重构为 entry 扫描器：`scanSubagentEntries(entries)` 是 subagent 列表唯一派生
 * 函数，实时（entry_appended 失效 → get_entries 增量/全量拉取）与冷启动（磁盘 JSONL 全量
 * 解析 → getSubagents RPC）两条通路都调它（D4「实时与重开走同一份扫描代码」，模式 2 双
 * 管线消亡）。
 *
 * 数据来源优先级：
 * 1. **自描述 `subagent-record` entry（W16 v1，权威）**：pi-subagent-workflow 在 record 状态
 *    迁移点（register/archive/reportSessionTransition）经 pi.appendEntry 落完整快照（customType
 *    常量 = @zhushanwen/subagent-core 的 SUBAGENT_RECORD_CUSTOM_TYPE，经 barrel 消费）。读取方无需逆向解析 toolCall/toolResult。
 * 2. **legacy 解析（降级兜底）**：无自描述 entry 命中（W16 改造前创建的旧 session）时走
 *    旧双管线的磁盘解析逻辑——从 toolCall/toolResult/bg-notify 配对重建。降级表现 = 旧
 *    session 数据滞后但可用（登记表 #8 标注）。
 *
 * legacy JSONL 中的 entry 模式（pi-subagent-workflow，仅 background 模式）：
 * 1. assistant message 含 toolCall{name:'subagent', arguments:{action:'start', startParam:{task, slug, agent?, model?, thinkingLevel?, fork?, worktree?, ...}}}
 * 2. toolResult message 含 content[0].text = JSON 字符串，解析后含：
 *    - background 模式：{action:'start', subagentId, sessionFile:null, bgResponse:{status:'running', message:'detached...'}}
 *    - list 模式：{action:'list', subagentId:null, sessionFile:null, listResponse:{running, items:[{subagentId, agent, status, sessionFile, model, totalTokens, duration}]}}
 * 3. custom_message customType:'subagent-bg-notify' 含 details:{id, status:'running'|'closed'（legacy 兼容 done/failed/cancelled）, agent, model, result, error, startedAt, endedAt, closedReason?, round?}
 *    （background 完成终态 / 对话模式轮次完成时注入，可用来更新状态）
 *
 * 2026-07-13 对齐 pi-subagent-workflow feat-ask-user-gui 分支：
 * - startParam 新增 slug（短标签），extractor 提取到 SubagentRecord.slug
 * - 移除 sync 模式分支（新版只有 background）
 * - 旧 session JSONL（startParam 无 slug）slug 兜底空串
 *
 * 2026-08-25 P5：分协议历史读取链（record.engine 路由 + ①reader ②journal ③outcome
 * 三级降级）独立到 ./subagent-engine-history.ts——本文件保持纯 entry 扫描器职责。
 *
 * 2026-09-02 dual-track-convergence D1：engineHandle 检查收敛到 core
 * session-view-types.parseEngineHandle 单一实现（读写两侧共用），本地
 * projectEngineHandle 删除。
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, basename } from 'node:path'
import { getSubagentSessionDir } from '../../infra/pi/pi-paths.js'
import { parseBgNotifyDetails } from '@taiji/shared'
// notify 通道 customType 词表单源（extension-protocol，与壳写点同源）
import { SUBAGENT_BG_NOTIFY_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'
// subagent-record 词表已收 core 单源（runtime 派生视图经 core barrel 消费；shared 副本仅剩 renderer 消费）
import {
  classifySubagentRecordEntryData,
  SUBAGENT_RECORD_CUSTOM_TYPE,
  type SubagentRecordRegisteredEntryData,
  type SubagentRecordSettledEntryData,
} from '@zhushanwen/subagent-core'
import { extractRecordsFromSessionFile, type SessionFileExtraction } from './session-file-extraction.js'
import { normalizeSubagentStatus } from './subagent-status.js'
import { isEnoent } from '../../utils/errors.js'
import { warnOnce } from '../../utils/warn-once.js'
import type { NormalizedSubagentStatus } from './subagent-status.js'
import type { SubagentRecord, BgNotifyRecord } from '@taiji/shared'

/** subagent toolCall 的 arguments 结构（start action） */
interface SubagentStartArgs {
  action: 'start'
  startParam: {
    agent?: string
    slug?: string
    task?: string
    model?: string
    thinkingLevel?: string
    fork?: boolean
    worktree?: boolean
    maxTurns?: number
    graceTurns?: number
    skillPath?: string
    appendSystemPrompt?: string[]
    cwd?: string
  }
}

/** subagent toolResult 的解析结构 */
interface SubagentToolResultData {
  action: string
  subagentId: string | null
  sessionFile: string | null
  bgResponse?: {
    status: string
    message?: string
  }
  listResponse?: {
    running: number
    items: Array<{
      subagentId: string
      agent?: string
      status?: string
      sessionFile?: string
      model?: string
      totalTokens?: number
      duration?: number
      /** L2 关闭原因（仅 status='closed' 的 item 有值，pi-subagent-workflow v4 A-6） */
      closedReason?: string
    }>
  }
}

/** bg-notify 单条记录复用 shared/message.ts 的 BgNotifyRecord（不再本地重复定义） */

/** [legacy] subagent toolCall startParam 的映射字段（按 toolCallId 索引） */
interface LegacySubagentToolCall {
  agent: string
  slug: string
  task: string
}

/** [legacy] listResponse item（background 模式状态更新，按 subagentId 索引） */
type LegacySubagentListItem = NonNullable<NonNullable<SubagentToolResultData['listResponse']>['items']>[number]

/** 自描述 entry 可选字符串字段检查（typeof string ? 值 : undefined） */
function optString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

/** 自描述 entry 可选数值字段检查（typeof number ? 值 : undefined） */
function optNumber(v: unknown): number | undefined {
  return typeof v === 'number' ? v : undefined
}

/**
 * origin 字面量检查（H2 R3-1 修复：自描述派生透传 origin，renderer 侧栏计数 / 后台工作
 * 指示 / 列表桶按 `origin === 'workflow'` 负向过滤）。检查语义对齐 core record-store.ts
 * readEntryOriginFields：仅认 'tool' | 'workflow' 字面量，非法值/缺省 → undefined =
 * "tool" 语义（存量 record 零迁移）。
 */
function projectOrigin(v: unknown): 'tool' | 'workflow' | undefined {
  return v === 'workflow' || v === 'tool' ? v : undefined
}

/** plain object 判定（LLM 可控的 JSON.parse 产物 shape 检查用） */
function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * entry data.engineHandle → shared engineHandle（U1）。检查已收敛到 core 单一实现
 * parseEngineHandle（dual-track-convergence D1 双检查收敛：此前本文件的
 * projectEngineHandle 与 subagent-engine-history 的 extractRecordEngineHandle 两份
 * guard 各自演进，收敛取本侧的严格语义——sessionRef 含非 string 值整体拒绝）：
 * - poolKey 缺失/非 string/空串 → 整个字段不映射（定位符不完整，读侧降级 outcome-only）
 * - sessionRef 非 plain object 或含非 string 值 → 整个字段不映射；键不枚举整体透传
 * - eventsPath optString（可选）
 */

/** JSONL 中的 message entry 结构（简化） */
interface JsonlMessageEntry {
  type: string
  id?: string
  message?: {
    role?: string
    content?: unknown
    toolCallId?: string
    toolName?: string
  }
}

/** JSONL 中的 custom / custom_message entry 结构 */
interface JsonlCustomEntry {
  type: string
  customType?: string
  data?: unknown
  details?: unknown
  timestamp?: string
}

/**
 * [W18] entry 扫描器：从 entry 列表派生 SubagentRecord[]。
 *
 * 实时（session-service 增量拉取）与冷启动（getSubagents 磁盘全量）唯一共用派生函数：
 * 1. 先扫自描述 `subagent-record` entry（W16 v1 完整快照，同 id 后到覆盖——extension 在
 *    状态迁移点 append，后者更新）；命中（≥1 条有效）直接返回自描述派生列表。
 * 2. 无命中（W16 前创建的旧 session）→ legacy 解析兜底（toolCall/toolResult/bg-notify
 *    配对重建，数据滞后但可用）。
 *
 * entries 来源两种形态同构（pi SessionEntry 内存对象与 JSONL 行反序列化），type 判定
 * 'custom'（pi appendCustomEntry；workflow-extractor 实测注释同源）。
 */
export function scanSubagentEntries(entries: unknown[]): SubagentRecord[] {
  const selfDescribed = collectSelfDescribedSubagentRecords(entries)
  if (selfDescribed !== null) return selfDescribed
  return extractSubagentsFromEntriesLegacy(entries)
}

/**
 * 收集自描述 subagent-record entry（登记 §3.3 后 = v2 注册/终态条目对）。
 *
 * data schema = core record-entry.ts 的 v2 条目契约（registered / settled）——与
 * events-projection 的 scanV2RecordEntries 消费同一 classify 单源；runtime 只取
 * shared SubagentRecord 派生需要的字段（eventLog/displayItems 等扩展内部字段不进
 * runtime 契约）。
 *
 * @returns null = 无有效命中（走 legacy 兜底）；SubagentRecord[] = 命中（同 id 后到覆盖）。
 * 版本不认识的 entry 跳过并 warn（可观测，对齐 workflow-extractor R4 版本漂移语义）；
 * 全部无效视同无命中。
 */
function collectSelfDescribedSubagentRecords(entries: unknown[]): SubagentRecord[] | null {
  const pairs = new Map<string, V2SubagentPair>()
  for (const entry of entries) collectV2SubagentPair(entry, pairs)
  const records: SubagentRecord[] = []
  for (const [id, pair] of pairs) {
    const record = projectV2SubagentRecord(id, pair)
    if (record !== null) records.push(record)
  }
  return records.length > 0 ? records : null
}

/** 每 id 的 v2 条目对（registered 定身份 / settled 定终局，后到覆盖）。 */
interface V2SubagentPair {
  registered?: SubagentRecordRegisteredEntryData
  settled?: SubagentRecordSettledEntryData
}

/**
 * 单条 entry → v2 条目对（type/customType/data/版本逐层检查，坏 entry 静默丢弃）。
 * 版本不认识（missing-v / future-v / unknown-kind）或旧形态 warn 留证——与
 * events-projection 的 scanV2RecordEntries 同一 classify 判定。
 */
function collectV2SubagentPair(entry: unknown, pairs: Map<string, V2SubagentPair>): void {
  if (typeof entry !== 'object' || entry === null) return
  const e = entry as JsonlCustomEntry
  if (e.type !== 'custom' || e.customType !== SUBAGENT_RECORD_CUSTOM_TYPE) return
  const classification = classifySubagentRecordEntryData(e.data)
  if (!classification.ok) {
    if (classification.reason !== 'wrong-type') {
      console.warn(
        `[subagent-extractor] subagent-record entry not consumable (reason=${classification.reason}, v=${String((e.data as { v?: unknown } | null | undefined)?.v)}) — ` +
          `extension/runtime version skew, or a removed legacy shape; skip this entry. Fix: align schema with ` +
          `packages/subagent-core/src/execution/persistence/record-entry.ts (v2 current).`,
      )
    }
    return
  }
  const v2 = classification.entry
  if (typeof v2.id !== 'string') return
  const pair = pairs.get(v2.id) ?? {}
  if (v2.kind === 'registered') pair.registered = v2
  else pair.settled = v2
  pairs.set(v2.id, pair)
}

/**
 * settled 终态条目 → 映射字段块（projectV2SubagentRecord 拆出）：终局统计与结果域
 * 缺省 undefined、sessionFile 缺省 null（与 legacy 映射同形）、status 按终态条目
 * 在场性归一（idle / running）。
 */
function v2SettledProjection(
  settled: SubagentRecordSettledEntryData | undefined,
): Pick<SubagentRecord, 'sessionFile' | 'status' | 'stopReason' | 'turns' | 'totalTokens' | 'model' | 'thinkingLevel' | 'endedAt' | 'error' | 'result'> {
  return {
    sessionFile: settled?.sessionFile ?? null,
    status: settled !== undefined ? 'idle' : 'running',
    stopReason: settled?.stopReason,
    turns: settled?.turns,
    totalTokens: settled?.totalTokens,
    model: settled?.model,
    thinkingLevel: settled?.thinkingLevel,
    endedAt: settled?.endedAt,
    error: settled?.error,
    result: settled?.result,
  }
}

/**
 * v2 条目对 → SubagentRecord（身份取注册条目，终局取终态条目）。缺注册条目的终态行
 * 不成实体（身份无所出）→ null。v2 契约不承载的字段（closedReason / worktree /
 * patchFile 等）缺席——权威源在 manifest 与子 session 文件。（settled 域组装拆见
 * v2SettledProjection。）
 */
function projectV2SubagentRecord(id: string, pair: V2SubagentPair): SubagentRecord | null {
  const registered = pair.registered
  if (registered === undefined) return null
  const settled = pair.settled
  const startedAt = registered.startedAt
  const endedAt = settled?.endedAt
  return {
    subagentId: id,
    agent: registered.agent,
    slug: registered.slug,
    task: registered.task,
    startedAt,
    endedAt,
    elapsedSeconds: deriveElapsedSeconds(startedAt, endedAt),
    origin: projectOrigin(registered.origin),
    parentRunId: registered.parentRunId,
    stepIndex: registered.stepIndex,
    ...v2SettledProjection(settled),
    ...(settled?.engine !== undefined ? { engine: settled.engine } : {}),
    ...(settled?.engineHandle !== undefined ? { engineHandle: settled.engineHandle } : {}),
  }
}

/**
 * elapsedSeconds 派生：entry 无 duration 字段（extension 快照不含），从 startedAt/
 * endedAt 差值派生（与 legacy 的 listResponse.duration 同语义，秒）。
 */
function deriveElapsedSeconds(startedAt: number | undefined, endedAt: number | undefined): number | undefined {
  return startedAt !== undefined && endedAt !== undefined && endedAt >= startedAt
    // eslint-disable-next-line no-magic-numbers -- 1000 = ms→s 换算常数，无语义歧义
    ? Math.round((endedAt - startedAt) / 1000)
    : undefined
}


/**
 * 从主 session JSONL 文件提取 SubagentRecord[]（冷启动 / getSubagents RPC 路径）。
 *
 * 读取/预检/降级语义走 ./session-file-extraction.ts 共享骨架（与 workflow-extractor
 * 同一实现）；本函数只注入日志标签、降级文案与 scanSubagentEntries 扫描器。
 *
 * 读失败分级（renderer 侧栏 stale 检查的契约前提，由骨架承担）：
 * - 文件不存在（ENOENT）→ 返回空数组（合法边界：pi session 文件延迟写入，首条 assistant
 *   前 file 可能不存在——文件都没有必然无 subagent）。
 * - 其他读错误（EACCES / EISDIR 等）→ 原样上抛（RPC 报错，renderer catch 保留旧分区并
 *   显示重试态；降级 [] 会让 renderer 的空结果检查把「读失败」与「真实删空」混淆）。
 * 文件存在但无 subagent 调用时返回空数组（真实删空语义）。
 *
 * [G3 / crash-resilience D5⑤] READ_PRECHECK 预检（> 32MB 降级空列表 + oversize 标记
 * + warn 留痕）语义见骨架文件。
 */
export function extractSubagentsFromSessionFile(filePath: string): SessionFileExtraction<SubagentRecord> {
  return extractRecordsFromSessionFile(filePath, {
    warnTag: 'subagent-extractor',
    subject: 'subagent',
    scan: scanSubagentEntries,
  })
}

/**
 * [legacy] 旧双管线的磁盘解析逻辑（W18 前的 extractSubagentsFromSessionFile 主体）。
 *
 * 降级兜底：仅当 session 无自描述 subagent-record entry（W16 改造前创建）时被
 * scanSubagentEntries 调用。W16 前创建的存量 session 由此路径继续可见（不静默丢失）。
 */
function extractSubagentsFromEntriesLegacy(entries: unknown[]): SubagentRecord[] {
  // 提取主 session 的 cwd（首行 session entry），用于推导 subagent session 目录
  const mainCwd = findLegacyMainCwd(entries)

  // 收集 subagent toolCall（按 toolCallId 索引）
  const toolCalls = new Map<string, LegacySubagentToolCall>()
  // 收集 subagent toolResult（按 toolCallId 索引）
  const toolResults = new Map<string, SubagentToolResultData>()
  // 收集 bg-notify（按 subagentId 索引）。复用 shared 的 BgNotifyRecord 类型，
  // 解析逻辑统一走 parseBgNotifyDetails（正确处理 single + batch 两种形态）。
  const bgNotifies = new Map<string, BgNotifyRecord>()
  // 收集 list response 中的 items（background 模式状态更新）
  const listItems = new Map<string, LegacySubagentListItem>()

  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) continue
    const e = entry as JsonlMessageEntry & JsonlCustomEntry

    // 处理 message entry（assistant toolCall + toolResult 解析）
    if (e.type === 'message' && e.message) {
      collectLegacyMessageEntry(e.message, toolCalls, toolResults)
    }

    // 处理 custom_message entry：找 subagent-bg-notify
    // 用 parseBgNotifyDetails 统一解析 single + batch 两种形态（pi notifier 滑动窗口 60s 合并），
    // 避免 batch 形态 {batch:true, items:[...]} 时 details.id 为 undefined 整批被丢弃。
    if (e.type === 'custom_message' && e.customType === SUBAGENT_BG_NOTIFY_CUSTOM_TYPE) {
      collectLegacyBgNotifies(e.details, bgNotifies)
    }
  }

  collectLegacyListItems(toolResults, listItems)

  // 构造 SubagentRecord[]（toolCall × toolResult 配对）
  return buildLegacySubagentRecords(toolCalls, toolResults, listItems, bgNotifies, mainCwd)
}

/** [legacy] 主 session 的 cwd 提取（首条 session entry，用于推导 subagent session 目录） */
function findLegacyMainCwd(entries: unknown[]): string | null {
  const sessionEntry = entries.find(
    (e): e is Record<string, unknown> =>
      typeof e === 'object' && e !== null && (e as { type?: string }).type === 'session',
  )
  return typeof sessionEntry?.cwd === 'string' ? sessionEntry.cwd : null
}

/** [legacy] message entry 分流：assistant 的 subagent toolCall 收集 + toolResult 解析 */
function collectLegacyMessageEntry(
  msg: NonNullable<JsonlMessageEntry['message']>,
  toolCalls: Map<string, LegacySubagentToolCall>,
  toolResults: Map<string, SubagentToolResultData>,
): void {
  const role = msg.role
  const content = msg.content

  if (role === 'assistant' && Array.isArray(content)) {
    collectLegacyToolCalls(content, toolCalls)
  }

  if (role === 'toolResult' && msg.toolName === 'subagent' && msg.toolCallId) {
    const parsed = parseLegacyToolResultContent(msg.content)
    if (parsed) toolResults.set(msg.toolCallId, parsed)
  }
}

/** [legacy] assistant content blocks 中的 subagent start toolCall 收集（按 toolCallId 索引） */
function collectLegacyToolCalls(content: unknown[], toolCalls: Map<string, LegacySubagentToolCall>): void {
  for (const block of content) {
    const call = parseLegacyToolCallBlock(block)
    if (call) toolCalls.set(call.id, call.info)
  }
}

/**
 * [legacy] 单个 content block → subagent start toolCall（非命中返回 null）。
 * agent 兜底对齐 pi-subagent-workflow DEFAULT_AGENT_NAME。LLM 没传 agent 时 pi 实际启动的就是
 * general-purpose，不是"未知"。真实值会在 record 合并时被 notify.agent 覆盖（见 agent 优先级链）。
 */
function parseLegacyToolCallBlock(block: unknown): { id: string; info: LegacySubagentToolCall } | null {
  if (typeof block !== 'object' || block === null) return null
  const b = block as { type?: string; name?: string; id?: string; arguments?: unknown }
  if (b.type !== 'toolCall' || b.name !== 'subagent' || !b.id || typeof b.arguments !== 'object') return null
  // arguments 是 LLM 生成的 toolCall 参数（不可信源）——逐字段 shape 检查后映射
  // （type-safety review：对齐自描述路径检查风格，畸形字段缺省走下游 ?? 兜底）
  const args = projectSubagentStartArgs(b.arguments)
  if (!args) return null
  return {
    id: b.id,
    info: {
      agent: args.startParam.agent ?? 'general-purpose',
      slug: args.startParam.slug ?? '',
      task: args.startParam.task ?? '',
    },
  }
}

/**
 * [legacy] LLM 生成的 subagent toolCall arguments → 受控形状映射。
 * action 非 'start' 或 startParam 非 plain object 时返回 null（坏 block 跳过）；
 * startParam 内字段逐个 typeof 收窄（畸形值 undefined，下游 ?? 兜底）。
 */
function projectSubagentStartArgs(raw: unknown): SubagentStartArgs | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (r.action !== 'start') return null
  if (typeof r.startParam !== 'object' || r.startParam === null || Array.isArray(r.startParam)) return null
  const p = r.startParam as Record<string, unknown>
  return {
    action: 'start',
    startParam: {
      agent: optString(p.agent),
      slug: optString(p.slug),
      task: optString(p.task),
    },
  }
}

/**
 * [legacy] toolResult message content → 解析结果（首个 text block 的 JSON）。
 * 无 text block / 非合法 JSON（如错误消息 "startParam is required"）返回 null 跳过该条。
 * parse 产物经 projectLegacyToolResultData 逐字段 shape 检查（LLM toolResult 文本不可信）。
 */
function parseLegacyToolResultContent(content: unknown): SubagentToolResultData | null {
  if (!Array.isArray(content) || content.length === 0) return null
  const firstBlock = content[0] as { type?: string; text?: string }
  if (firstBlock?.type !== 'text' || typeof firstBlock.text !== 'string') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(firstBlock.text)
  } catch {
    return null
  }
  return projectLegacyToolResultData(parsed)
}

/**
 * [legacy] toolResult 文本 JSON.parse 产物 → 受控形状映射。
 *
 * parse 成功≠形状正确（任意合法 JSON 值——string/number/array 都能 parse 成功），原实现
 * 裸断言会让畸形值透传：`sessionFile: number` 直达 SubagentRecord.sessionFile，下游
 * readFileSync 对非 string 会 throw。此处逐字段 typeof 收窄：非 plain object 整条丢弃
 * （返回 null）；出参 string 字段畸形归 null/''；listResponse items 元素级映射。
 */
function projectLegacyToolResultData(parsed: unknown): SubagentToolResultData | null {
  if (!isPlainRecord(parsed)) return null
  const bg = isPlainRecord(parsed.bgResponse)
    ? {
      status: optString(parsed.bgResponse.status) ?? '',
      ...(optString(parsed.bgResponse.message) !== undefined
        ? { message: optString(parsed.bgResponse.message) }
        : {}),
    }
    : undefined
  let listResponse: SubagentToolResultData['listResponse']
  if (isPlainRecord(parsed.listResponse)) {
    const list = parsed.listResponse
    const items = Array.isArray(list.items)
      ? list.items
        .filter(isPlainRecord)
        .map((item) => ({
          subagentId: optString(item.subagentId) ?? '',
          agent: optString(item.agent),
          status: optString(item.status),
          sessionFile: optString(item.sessionFile),
          model: optString(item.model),
          totalTokens: optNumber(item.totalTokens),
          duration: optNumber(item.duration),
          closedReason: optString(item.closedReason),
        }))
      : []
    listResponse = { running: optNumber(list.running) ?? 0, items }
  }
  return {
    action: optString(parsed.action) ?? '',
    subagentId: optString(parsed.subagentId) ?? null,
    sessionFile: optString(parsed.sessionFile) ?? null,
    ...(bg !== undefined ? { bgResponse: bg } : {}),
    ...(listResponse !== undefined ? { listResponse } : {}),
  }
}

/**
 * [legacy] subagent-bg-notify 收集（按 subagentId 索引）。
 * 同 id 后到的覆盖先到的（理论上同一 subagent 只 notify 一次）。
 */
function collectLegacyBgNotifies(details: unknown, bgNotifies: Map<string, BgNotifyRecord>): void {
  const parsed = parseBgNotifyDetails(details)
  if (!parsed) return
  const records: BgNotifyRecord[] = 'batch' in parsed ? parsed.items : [parsed]
  for (const record of records) {
    bgNotifies.set(record.id, record)
  }
}

/** [legacy] toolResult 的 listResponse items 合并（按 subagentId 索引，同 id 后到覆盖） */
function collectLegacyListItems(
  toolResults: Map<string, SubagentToolResultData>,
  listItems: Map<string, LegacySubagentListItem>,
): void {
  for (const tr of toolResults.values()) {
    const items = tr.listResponse?.items
    if (!items) continue
    for (const item of items) {
      if (item.subagentId) listItems.set(item.subagentId, item)
    }
  }
}

/**
 * [legacy] toolCall × toolResult 配对构造 SubagentRecord[]。
 * 仅 background 模式（pi-subagent-workflow 只有 background）——有 bgResponse 的配对才产出
 * 记录；同 subagentId 去重（首个配对胜出）。
 */
function buildLegacySubagentRecords(
  toolCalls: Map<string, LegacySubagentToolCall>,
  toolResults: Map<string, SubagentToolResultData>,
  listItems: Map<string, LegacySubagentListItem>,
  bgNotifies: Map<string, BgNotifyRecord>,
  mainCwd: string | null,
): SubagentRecord[] {
  const records: SubagentRecord[] = []
  const seenIds = new Set<string>()
  for (const [toolCallId, tc] of toolCalls) {
    const tr = toolResults.get(toolCallId)
    if (!tr?.bgResponse) continue
    const subagentId = tr.subagentId ?? 'unknown'
    if (seenIds.has(subagentId)) continue
    seenIds.add(subagentId)
    // 从 listResponse items 或 bg-notify 更新状态
    records.push(
      buildLegacySubagentRecord(subagentId, tc, tr, listItems.get(subagentId), bgNotifies.get(subagentId), mainCwd),
    )
  }
  return records
}

/** [legacy] 单条 background subagent → SubagentRecord（notify/listItem 双源回退链） */
function buildLegacySubagentRecord(
  subagentId: string,
  tc: LegacySubagentToolCall,
  tr: SubagentToolResultData,
  listItem: LegacySubagentListItem | undefined,
  notify: BgNotifyRecord | undefined,
  mainCwd: string | null,
): SubagentRecord {
  // [U6/D5] 归一明细一体化：status 两态直出 + legacy 值的展示位合成（stopReason/
  // closedReason/chatMode）由归一层产出——原 resolveLegacyClosedReason 的「仅 closed
  // 才派生」检查内化到归一明细（closed 分支才返回 derivedClosedReason）。
  const norm = resolveLegacySubagentStatus(notify, listItem)
  return {
    subagentId,
    // sessionFile 回退查找：listResponse/bg-notify 都不带 sessionFile 时，
    // 扫描 subagent session 目录用 startedAt 时间戳匹配最近的 JSONL 文件。
    sessionFile: resolveLegacySessionFile(listItem, tr, notify, mainCwd),
    // agent 优先级：bg-notify（pi 执行期真实值）> listResponse item > toolCall startParam（LLM 传的，兜底 general-purpose）
    agent: notify?.agent ?? listItem?.agent ?? tc.agent,
    slug: tc.slug,
    task: tc.task,
    status: norm.status,
    model: notify?.model ?? listItem?.model,
    totalTokens: listItem?.totalTokens,
    elapsedSeconds: listItem?.duration,
    startedAt: notify?.startedAt,
    endedAt: notify?.endedAt,
    error: notify?.error,
    closedReason: norm.derivedClosedReason,
    // [U6/D5] legacy 值展示位合成（done→completed / failed|crashed→failed /
    // cancelled→cancelled / closed→deriveClosedDisplay 派生）——legacy 路径 entry
    // 无自带 stopReason 字段（W16 前产物），合成值即唯一来源；chatMode 形态位已随
    // modeless 波4 字段消亡删除。
    stopReason: norm.derivedStopReason,
  }
}

/**
 * [legacy] status 归一（[U6/D5] 归一明细版）：v4 起 notify.status 是两态枚举
 * （running/closed，详见头部契约注释），legacy 值 done/failed/cancelled 仅为历史
 * session 数据保留；走 normalizeSubagentStatus 统一兼容上游变体（completed/error/
 * crashed 等）并产出展示位合成。notify 缺失时回落 listItem.status（[review 修复]
 * 删除原 `?? normalizeSubagentStatus(tr.bgResponse.status)` 右支——归一恒返回非空
 * 明细，?? 右支永不可达）。
 */
function resolveLegacySubagentStatus(
  notify: BgNotifyRecord | undefined,
  listItem: LegacySubagentListItem | undefined,
): NormalizedSubagentStatus {
  return normalizeSubagentStatus(notify ? notify.status : listItem?.status, {
    // legacy closed 派生上下文：notify 优先（终态时点更晚，与原 resolveLegacyClosedReason
    // 的优先级一致）。
    closedReason: notify?.closedReason ?? listItem?.closedReason,
    error: notify?.error,
  })
}

/** [legacy] sessionFile 三级回退：listItem → toolResult → startedAt 时间戳匹配目录扫描 */
function resolveLegacySessionFile(
  listItem: LegacySubagentListItem | undefined,
  tr: SubagentToolResultData,
  notify: BgNotifyRecord | undefined,
  mainCwd: string | null,
): string | null {
  let resolvedSessionFile = listItem?.sessionFile ?? tr.sessionFile ?? null
  if (!resolvedSessionFile && mainCwd) {
    resolvedSessionFile = findSubagentSessionFile(mainCwd, notify?.startedAt)
  }
  return resolvedSessionFile
}

/**
 * 时间戳匹配窗口（ms）。subagent JSONL 文件名含 ISO 时间戳，
 * 与 bg-notify.startedAt 的差值在此窗口内视为匹配。
 */

/**
 * 在 subagent session 目录中查找最匹配的 JSONL 文件。
 *
 * 当 background subagent 的 sessionFile 丢失（bg-notify 不带、无 listResponse）时，
 * 用 startedAt 时间戳匹配文件名中 ISO 时间戳最近的 .jsonl 文件。
 *
 * 目录语义：本链仅对 W16 前创建的旧 session 可达（新 session 恒有 v2 自描述
 * subagent-record entry，scanSubagentEntries 命中即返回、不经此链）；旧 session 的
 * subagent jsonl 存量未迁移仍在旧布局目录（getSubagentSessionDir，存量保留静置），
 * 读旧布局即存量数据的正确来源，不是布局反转遗漏。
 *
 * @param mainCwd 主 session 的 cwd（用于推导 subagent session 目录）
 * @param startedAt bg-notify 的 startedAt 时间戳（ms）。缺失时返回最近的文件。
 */
function findSubagentSessionFile(mainCwd: string, startedAt: number | undefined): string | null {
  const listing = listSubagentJsonlFiles(mainCwd)
  if (!listing) return null

  if (startedAt === undefined) {
    return findLatestSubagentFile(listing.dir, listing.files)
  }

  // 有 startedAt → 匹配文件名 ISO 时间戳最近的文件
  return findTimestampMatchedSubagentFile(listing.dir, listing.files, startedAt)
}

/**
 * 列出 subagent session 目录下的候选 JSONL 文件（目录解析 + 存在性 + 列目录三步，任一失败
 * 返回 null）。fs 调用时序保持原样：getSubagentSessionDir → existsSync → readdirSync → filter。
 * RT-5#6：目录推导失败/目录不可读不再静默——subagent 历史不可见须可归因（warn 一次，
 * 按 cwd/dir 去重）；目录不存在（从未跑过 subagent）与 ENOENT（TOCTOU 删除）保持安静。
 */
function listSubagentJsonlFiles(mainCwd: string): { dir: string; files: string[] } | null {
  let dir: string
  try {
    dir = getSubagentSessionDir(mainCwd)
  } catch (e) {
    warnOnce(
      `subagent-dir:${mainCwd}`,
      `[subagent-extractor] subagent session dir derivation failed, subagent history not shown: cwd=${mainCwd}`,
      e instanceof Error ? e.message : e,
    )
    return null
  }
  if (!existsSync(dir)) return null

  let files: string[]
  try {
    // [W1 / D3] 后缀白名单结构性忽略 *.events 文件族（record 事件文件无 .jsonl 后缀
    // ——与 records 目录同 cwd 树相邻，防御性按后缀排除：误读会拿事件行当 session 行）
    files = readdirSync(dir).filter(
      (f) => f.endsWith('.jsonl') && !f.endsWith('.finalized') && !f.endsWith('.events'),
    )
  } catch (e) {
    if (!isEnoent(e)) {
      warnOnce(
        dir,
        `[subagent-extractor] subagent session dir unreadable, subagent history not shown: dir=${dir}`,
        e instanceof Error ? e.message : e,
      )
    }
    return null
  }
  if (files.length === 0) return null

  return { dir, files }
}

/** 无 startedAt 兜底：返回最近修改（mtime 最大）的文件；全部 stat 失败返回 null。 */
function findLatestSubagentFile(dir: string, files: string[]): string | null {
  let latest: { file: string; mtime: number } | null = null
  for (const f of files) {
    try {
      const mtime = statSync(join(dir, f)).mtimeMs
      if (!latest || mtime > latest.mtime) latest = { file: f, mtime }
    // eslint-disable-next-line taste/no-silent-catch -- stat 失败（文件被并发删除等），跳过该文件
    } catch { /* skip unreadable file */ }
  }
  return latest ? join(dir, latest.file) : null
}

/** 有 startedAt：匹配文件名 ISO 时间戳最近邻的文件（事实最近匹配，无时间窗猜测——
 *  ADR-0122：原 60s 窗口阈值已删，最近邻即裁决）。无可解析时间戳文件返回 null。 */
function findTimestampMatchedSubagentFile(dir: string, files: string[], startedAt: number): string | null {
  const targetTime = startedAt
  let best: { file: string; diff: number } | null = null
  for (const f of files) {
    const fileTime = parseIsoFromFilename(f)
    if (fileTime === null) continue
    const diff = Math.abs(fileTime - targetTime)
    if (!best || diff < best.diff) best = { file: f, diff }
  }
  return best ? join(dir, best.file) : null
}

/**
 * 从 subagent JSONL 文件名解析 ISO 时间戳为 ms。
 * 文件名格式：2026-07-12T17-09-01-293Z_<uuid>.jsonl
 */
function parseIsoFromFilename(filename: string): number | null {
  // 取 .jsonl 前的部分，按 _ 分割取第一段（ISO 时间戳部分）
  const tsPart = basename(filename, '.jsonl').split('_')[0]
  // 文件名的 ISO 时间戳用 - 替代了 :（文件系统安全），还原
  // 2026-07-12T17-09-01-293Z → 2026-07-12T17:09:01.293Z
  const match = tsPart.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/)
  if (!match) return null
  const [, y, mo, d, h, mi, s, ms] = match
  const iso = `${y}-${mo}-${d}T${h}:${mi}:${s}.${ms}Z`
  const time = Date.parse(iso)
  return Number.isNaN(time) ? null : time
}

// 状态归一化已下沉至 ./subagent-status.ts 的 normalizeSubagentStatus（runtime 实时路径与磁盘路径共用，
// 避免两份手写实现漂移）。历史 bug：event-interpreter 的三元缺 completed/crashed 归一。
