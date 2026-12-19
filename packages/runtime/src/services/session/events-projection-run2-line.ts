/**
 * workflow2 journal 行解析器（run 域换源 B11① 的域行解析注入面）。
 *
 * 与 events-projection-run-line.ts（旧编排域 `.record.jsonl` 行解析器）同构分离：
 * 词表 SSOT = core workflow2 domain types（`@zhushanwen/subagent-core/workflow2`
 * 子路径导出的 9 类事件 type 联合），本文件只做「行 → WorkflowRunEvent(wf2)」的
 * 最宽共同判定（JSON 对象 + type 落词表 + ts 有限数值 + seq 正安全整数 + v===1）。
 *
 * 旧格式（`.record.jsonl`）由调用方按文件名排除（裁决 2=A 一刀切拒读），本解析器
 * 不承担旧词表识别——type 词表相交面（run.interrupted / run.resumed 等同名词）以
 * `v === 1` 信封字段区分：workflow2 事件恒带 `v: 1`，旧编排事件无 v 字段。
 * 坏行返回 undefined 交 tailer 计数（宽容跳过，不卡游标）。
 */
import type { WorkflowEventType, WorkflowRunEvent } from '@zhushanwen/subagent-core/workflow2'

/**
 * workflow2 事件 type 词表（SSOT = core workflow2 WorkflowEventType 类型联合——
 * core 侧无运行期清单导出，本元组 + 双向编译锁跟随，漂移在编译期显形；
 * 先例 = events-projection-run-line.ts 的 RUN_EVENT_TYPE_SET 同款形态）。
 */
const WF2_EVENT_TYPES = [
  'run.created', 'phase.entered', 'step.started', 'step.settled', 'run.logged',
  'model.overridden', 'run.interrupted', 'run.resumed', 'run.settled',
] as const satisfies readonly WorkflowEventType[]

// 编译锁①：元组含联合外值 → satisfies 编译红。
// 编译锁②：联合成员缺席元组 → Exclude 非 never → 三元求值 never，赋值处编译红。
const _assertWf2EventTypeWordlist: Exclude<
  WorkflowEventType,
  (typeof WF2_EVENT_TYPES)[number]
> extends never ? true : never = true

const WF2_EVENT_TYPE_SET: ReadonlySet<string> = new Set<string>(WF2_EVENT_TYPES)

/**
 * workflow2 journal 文件行解析器（event-tail parseLine 注入面，workflow2 域）。
 * 词表外 / 坏行返回 undefined。
 */
export function parseWorkflow2EventFileLine(line: string): WorkflowRunEvent | undefined {
  const trimmed = line.trim()
  if (trimmed.length === 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const rec = parsed as { type?: unknown; ts?: unknown; seq?: unknown; v?: unknown }
  if (rec.v !== 1) return undefined
  if (typeof rec.type !== 'string' || !WF2_EVENT_TYPE_SET.has(rec.type)) return undefined
  if (typeof rec.ts !== 'number' || !Number.isFinite(rec.ts)) return undefined
  if (typeof rec.seq !== 'number' || !Number.isSafeInteger(rec.seq) || rec.seq < 1) return undefined
  return normalizeLegacyWorkflow2Event(parsed as Record<string, unknown>) as WorkflowRunEvent
}

/**
 * [Batch A 兼容读] 旧 workflow2 journal 帧键名归一（与 core journal-store
 * normalizeLegacyJournalEvent 同形）：run.created 的 mainSessionId 旧键 = rootSessionId；
 * step.* 事件顶层与 result 信封的 memberSubagentId 旧键 = memberRecordId。
 * 写侧只写新键；读侧在行解析层归一。
 */
function normalizeLegacyWorkflow2Event(record: Record<string, unknown>): Record<string, unknown> {
  let out = record
  if (
    out.type === 'run.created' &&
    out.mainSessionId === undefined &&
    typeof out.rootSessionId === 'string'
  ) {
    const { rootSessionId, ...rest } = out
    out = { ...rest, mainSessionId: rootSessionId }
  }
  if (out.memberSubagentId === undefined && typeof out.memberRecordId === 'string') {
    const { memberRecordId, ...rest } = out
    out = { ...rest, memberSubagentId: memberRecordId }
  }
  const result = out.result
  if (typeof result === 'object' && result !== null && !Array.isArray(result)) {
    const r = result as Record<string, unknown>
    if (r.memberSubagentId === undefined && typeof r.memberRecordId === 'string') {
      const { memberRecordId, ...rest } = r
      out = { ...out, result: { ...rest, memberSubagentId: memberRecordId } }
    }
  }
  return out
}

/** workflow2 journal 文件名判定：`<runId>.jsonl` 且排除旧格式 `*.record.jsonl`。 */
export function isWorkflow2JournalFileName(fileName: string): boolean {
  return fileName.endsWith('.jsonl') && !fileName.endsWith('.record.jsonl')
}

/** workflow2 journal 文件名 → runId（调用方先过 isWorkflow2JournalFileName）。 */
export function runIdOfWorkflow2JournalFileName(fileName: string): string {
  return fileName.slice(0, -'.jsonl'.length)
}
