import { createHash } from 'node:crypto'
import { segmentsToText, stripDeliveryMarkers, type Segment } from '@taiji/shared'

interface PendingUserKey { // oe-exempt:20261202:framework:模块内部数据形态，单实现常态
  digest: string
  /** 规范化文本（剥标记 + trimEnd），C8-2 前缀匹配兜底用（摘要不可反推前缀）。 */
  text: string
  clientUuid: string
}

/**
 * 摘要取材的规范化文本。结构化 content 数组经 segmentsToText 还原成与 register 侧
 * （injection.text = segmentsToPrompt 的字符串产物）逐字一致的形态再取摘要——pi 文件侧的
 * user content 是 segments 数组，text+skill 两段若只拼接 text 部分，skill tag 丢失 →
 * 两侧摘要必然失配 → live user key 退化为 entry id，锚定 face（skill 内联行）live 相位
 * 断裂（真机 F-R3 实测的 chip 轮缺口）。text/skill 两类参与摘要；其余段类型（image/file/…）
 * 不参与（本摘要只服务纯文本与 skill 锚定的 live key 配对）。
 */
function messageText(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  const segments: Segment[] = []
  for (const part of content) {
    if (typeof part !== 'object' || part === null || Array.isArray(part)) continue
    const record = part as Record<string, unknown>
    if (record['type'] === 'text' && typeof record['text'] === 'string') {
      segments.push({ type: 'text', text: record['text'] })
    } else if (record['type'] === 'skill' && typeof record['name'] === 'string') {
      const location = typeof record['location'] === 'string' ? record['location'] : undefined
      segments.push(location !== undefined ? { type: 'skill', name: record['name'], location } : { type: 'skill', name: record['name'] })
    }
  }
  return segmentsToText(segments)
}

/** 登记侧与消费侧共用的规范化：剥内部投递标记 + 去尾部空白。 */
function normalizeOf(content: unknown): string | undefined {
  const text = messageText(content)
  if (text === undefined) return undefined
  return stripDeliveryMarkers(text).trimEnd()
}

function digestOf(normalized: string): string {
  return createHash('sha256').update(normalized).digest('hex')
}

/** Per-session FIFO of delivery clientUuid values keyed by marker-stripped content digest. */
export class UserKeyRegistry {
  private readonly queues = new Map<string, PendingUserKey[]>()

  register(sessionId: string, content: unknown, clientUuid: string | undefined): void {
    if (clientUuid === undefined || !clientUuid.startsWith('u-')) return
    const normalized = normalizeOf(content)
    if (normalized === undefined) return
    const queue = this.queues.get(sessionId) ?? []
    queue.push({ digest: digestOf(normalized), text: normalized, clientUuid })
    this.queues.set(sessionId, queue)
  }

  take(sessionId: string, content: unknown): string | undefined {
    const normalized = normalizeOf(content)
    if (normalized === undefined) return undefined
    const queue = this.queues.get(sessionId)
    if (queue === undefined) return undefined
    // 精确摘要优先；未命中走前缀兜底（C8-2）：pi 对大图会把提示文本追加到用户文本尾部
    //（image-process 归一化改写，不经 taiji），登记侧摘要取注入前文本 → 摘要必失配。
    // 规范化后「登记文本是落盘文本前缀」即同一提交，按队列序取首个命中项并弹出。
    let index = queue.findIndex((item) => item.digest === digestOf(normalized))
    if (index < 0) {
      index = queue.findIndex((item) => item.text !== '' && normalized.startsWith(item.text)) // PRUNE-C8-2-PREFIX-FALLBACK
    }
    if (index < 0) return undefined
    const [item] = queue.splice(index, 1)
    if (queue.length === 0) this.queues.delete(sessionId)
    return item?.clientUuid
  }

  remove(sessionId: string, clientUuid: string): void {
    const queue = this.queues.get(sessionId)
    if (queue === undefined) return
    const next = queue.filter((item) => item.clientUuid !== clientUuid)
    if (next.length === 0) this.queues.delete(sessionId)
    else this.queues.set(sessionId, next)
  }

  update(sessionId: string, clientUuid: string, content: unknown): void {
    this.remove(sessionId, clientUuid)
    this.register(sessionId, content, clientUuid)
  }

  clear(sessionId: string): void {
    this.queues.delete(sessionId)
  }
}

/**
 * 进程级单例用户键登记表（投递内核 clientUuid ↔ pi 文件侧 user entry 的 live key 配对锚）。
 *
 * // @data-owner #105 —— per-session FIFO 摘要队列（{digest, text, clientUuid}，见上方
 * `queues`）。权威源 = delivery 提交侧登记（message-dispatcher 受理回执的 clientUuid）
 * + pi 文件侧消费（event-interpreter 的 message_end{user} 经 attachLiveUserKey 取键）；
 * 唯一写入口 = UserKeyRegistry 方法族（register / take / update / remove / clear）；
 * 清理挂点 = session-delivery-registry dispose 的 clear。纯瞬时协调簿记：不落盘、
 * runtime 重启即弃（登记表 #105）。
 */
export const userKeyRegistry = new UserKeyRegistry()

export function attachLiveUserKey(
  sessionId: string,
  payload: { key?: string },
  content: unknown,
  keys: UserKeyRegistry,
): void {
  const key = keys.take(sessionId, content)
  if (key !== undefined) payload.key = key
}
