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
  /**
   * [M4] 顺序捕获队头（per-session clientUuid）：空闲投递（occupancy idle）的 prompt 发起
   * 前置位（session-delivery-registry deliverOne 门控，busy/steer 不置位）；受理抛错或
   * handled 终局（永无 message_end 回执的终局族）回收。内核串行投递保证空闲 prompt 之后
   * 首条 user message_end 归属本条——pi `/skill:` 展开改写（PS-24/PS-27）使登记摘要与
   * 落盘文本两侧必然失配，摘要/前缀两级都不命中时按序捕获。
   */
  private readonly promptHeads = new Map<string, string>()

  /**
   * [M4] 顺序捕获队头置位（deliverOne 调 prompt 前、仅会话占用态空闲时调用——判定与
   * markDispatchingIfIdle 同源）。幂等覆盖（同 session 串行投递下旧队头必已被 end/消费）。
   */
  beginPrompt(sessionId: string, clientUuid: string): void {
    this.promptHeads.set(sessionId, clientUuid)
  }

  /** [M4] 顺序捕获队头回收（受理抛错 / handled 终局）。非当前队头 no-op。 */
  endPrompt(sessionId: string, clientUuid: string): void {
    if (this.promptHeads.get(sessionId) === clientUuid) this.promptHeads.delete(sessionId)
  }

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
    // 规范化后「登记文本是落盘文本前缀」即同一提交，取最长前缀命中弹出：队列可含前缀
    // 包含对（B 以 A 为前缀）且 steer 乱序落盘时，短项 A 也是 B 落盘文本的前缀，按队列序
    // 取首个命中会误弹 A（PS-109/PS-24 改写归一化使 B' 仍以 A.text 开头，放大该形态）；
    // 等长并列取队首，保持同文 FIFO 序。
    let index = queue.findIndex((item) => item.digest === digestOf(normalized))
    if (index < 0) {
      // PRUNE-C8-2-PREFIX-FALLBACK
      index = -1
      let longest = 0
      for (const [i, item] of queue.entries()) {
        if (item.text !== '' && normalized.startsWith(item.text) && item.text.length > longest) {
          longest = item.text.length
          index = i
        }
      }
    }
    if (index < 0) {
      // [M4] 第三级顺序捕获：两级摘要匹配都未命中且队头已置位（空闲投递的 prompt 在途）→
      // 按序弹出返回。`/skill:` 展开改写（PS-24/PS-27）后落盘文本与登记文本两侧必然失配，
      // 摘要无解；内核串行投递保证空闲 prompt 之后首条 user message_end 归属本条。
      // 忙时（steer/queued 排队后乱序消费）队头未置位 → undefined，退回 `m-<uuid>`（现状）。
      const head = this.promptHeads.get(sessionId)
      if (head === undefined) return undefined
      this.promptHeads.delete(sessionId)
      this.remove(sessionId, head) // 同 clientUuid 的队列登记一并弹出（防其摘要/前缀在后续 message_end 上误命中）
      return head
    }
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
    this.promptHeads.delete(sessionId)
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
