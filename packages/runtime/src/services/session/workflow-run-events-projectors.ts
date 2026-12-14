/**
 * workflow 事件流条目的单字段截断原语（自 workflow-run-events-reader 拆出的共享层；
 * workflow2 事件投影 workflow2-events-entry 消费）。纯函数零 IO。
 *
 * （旧 record 事件 → WorkflowRunEventEntry 的逐成员投影族 projectRunEventEntry 已随
 * E28 旧读臂拆除退役——现行唯一事件投影 = workflow2-events-entry。）
 */
import {
  WORKFLOW_RUN_EVENT_TRUNCATE_BYTES,
  type WorkflowRunEventTruncatedField,
} from '@taiji/shared'

/**
 * 单字段 UTF-8 字节截断：超限逐 code point 收缩到字节上限内（不切坏多字节字符——
 * 截断值经 WS JSON 传输，非法 UTF-8 序列会在序列化时变 U+FFFD）。阈值 = shared
 * WORKFLOW_RUN_EVENT_TRUNCATE_BYTES 单源（禁另立第二常量）。
 */
function truncateUtf8ByBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false }
  let bytes = 0
  let end = 0
  for (const ch of text) {
    const charBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + charBytes > maxBytes) break
    bytes += charBytes
    end += ch.length
  }
  return { text: text.slice(0, end), truncated: true }
}

/** 截断 + 标注收集：被截断时把字段名记入 truncatedFields（本行标注清单，缺省不造键）。 */
function applyTruncation(
  text: string,
  field: WorkflowRunEventTruncatedField,
  truncatedFields: WorkflowRunEventTruncatedField[],
): string {
  const result = truncateUtf8ByBytes(text, WORKFLOW_RUN_EVENT_TRUNCATE_BYTES)
  if (result.truncated) truncatedFields.push(field)
  return result.text
}

/** 对象载荷 → 截断 JSON 文本（JSON.parse 产物无循环引用，stringify 失败属异常形态随通道错误上抛）。 */
export function truncateJsonPayload(
  value: Record<string, unknown> | undefined,
  field: WorkflowRunEventTruncatedField,
  truncatedFields: WorkflowRunEventTruncatedField[],
): string | undefined {
  if (value === undefined) return undefined
  return applyTruncation(JSON.stringify(value), field, truncatedFields)
}

/** 文本载荷 → 截断（缺省不造键）。 */
export function truncateTextPayload(
  value: string | undefined,
  field: WorkflowRunEventTruncatedField,
  truncatedFields: WorkflowRunEventTruncatedField[],
): string | undefined {
  if (value === undefined) return undefined
  return applyTruncation(value, field, truncatedFields)
}
