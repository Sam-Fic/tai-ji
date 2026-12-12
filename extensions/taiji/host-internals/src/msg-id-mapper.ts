/**
 * Client UUID ↔ user entry ID mapping.
 *
 * taiji appends `<!--taiji:msg:u-<uuid>-->` to RPC prompts. The input hook strips
 * every marker and queues the client UUID together with a digest of the submitted
 * text, then returns the stripped text. After a user message is persisted, the
 * next message_start / turn_end / agent_end hook writes a custom entry that maps
 * the client UUID to the persisted user entry ID.
 *
 * Pending state is a FIFO queue held in the registerMsgIdMapper closure
 * (development-guide §2.3 闭包状态隔离：input 与生命周期钩子在同一次注册中共享闭包，
 * 禁模块级 let——jiti 双路径加载会让模块实例分裂，状态随之分裂)。
 * pi 1.0.0 prompt() runs the input hook at submit time and only persists queued
 * user entries later, so
 * several markers can be pending at once (steer/followUp while streaming) — a
 * single slot let the last marker overwrite earlier ones and bound every mapping
 * to the wrong entry (prune B4-1/C8-1). Queue ↔ persistence alignment (prune
 * RV2-3/RV2-4 重做，基线 = pre-RV3 顺序捕获 + 惰性跳头)：
 * - 顺序捕获为主：落盘 user entry 先尝试按提交摘要匹配队头；摘要不命中时扫描更深的
 *   队列项，仍不命中时按提交形态分流——idle 提交（InputEvent.streamingBehavior 为
 *   undefined，pi 只在非流式提交时向 input 钩子传 undefined）按队列顺序把队头绑定到
 *   本条落盘消息；steer/followUp 排队提交则跳过绑定：本条落盘消息可能是 extension
 *   注入的 steer/followUp 消息（注入无 taiji 标记不进本队列，又先于排队 prompt drain
 *   落盘），无条件绑定把队头 clientUuid 错绑到注入消息、经 flush 对象身份反查落盘且
 *   队头真实映射永久丢失（消费面 entry-tree-builder 重载错挂 / 撤回错命中）——跳过
 *   绑定保留待下一钩子，改写类排队提示的映射就此丢失（重载不回填，方向安全），队列
 *   上限兜底内存。摘要只作幽灵证据，不作捕获前提——pi 1.0.0 在 input 钩子之后还会
 *   改写持久化文本（非流式 prompt 路径的图片归一化提示追加：`_normalizePromptImages`
 *   的 hints 尾附 user 文本，锚点与探针见 docs/pi-semantics.json PS-109 / `/skill:`
 *   展开落盘为 `<skill …>` 块 / 提示模板展开），改写后摘要恒不等，纯摘要捕获让这些
 *   合法提示永不绑定（RV2-3 复现的真实缺陷）。
 * - 惰性跳头清幽灵：仅当更深的队列项与落盘 entry 摘要精确匹配（队头不匹配）时，才
 *   判定队头起的前缀是永不落盘的幽灵（pi 拒绝 prompt / 撤销收回），整段清除并 warn
 *   一次后绑定匹配项。不做基于 turn 计数的定时清除——pi 的 steering 队列默认
 *   one-at-a-time，同一 run 内第 k 条排队项要跨 k 个 turn_end 才落盘，任何按边距计数
 *   的清除窗都会误清合法排队项（RV2-4 复现：第 3 条 steer 在轮到自己的 turn_end 上被
 *   GHOST_TURN_LIMIT=3 清除，pi 随后照常落盘，映射永不写入）。无匹配证据时幽灵保留
 *   在队列里，由队列长度上限兜底内存。
 * - 队列长度上限：入队时超限 warn + 拒新（标记仍剥离，条目不排队 = 该提示重载不回填
 *   映射，方向安全）。幽灵只能在「撤销重投」这类场景逐条积累，上限把最坏情况收敛为
 *   有界降级而非无界增长。
 */

import type {
  AgentEndEvent,
  ExtensionAPI,
  ExtensionContext,
  InputEvent,
  MessageEndEvent,
  MessageStartEvent,
  TurnEndEvent,
} from '@earendil-works/pi-coding-agent'
import { getLogger } from '@zhushanwen/pi-extension-logger'

const logger = getLogger('taiji-client-msg-id-mapper')

// [双侧同构字面量] 标记格式 SSOT = 发送侧（core useChat 经 shared markerLiteral 尾附）；本扩展
// 剥离与 runtime 侧 clientUuid 提取（skill-notice-publisher.ts 的 BUBBLE_ANCHOR_MARKER_RE）
// 与本文件同构字面量，两侧禁单侧修改（收敛 shared 不可行——extension 独立发布体系不依赖
// @taiji/shared）。发送侧把权威标记追加在文本末尾，正文可能粘贴字面标记 → 提取统一取末个匹配。
const TAG_MATCH = /<!--taiji:msg:(u-[0-9a-fA-F-]{36})-->/
const TAG_STRIP = /<!--taiji:msg:u-[0-9a-fA-F-]{36}-->/g
const ENTRY_TYPE = 'taiji.client-msg-id'
/**
 * 待落盘映射队列长度上限（prune RV2-4，最小可行值）：同时排队的 steer/followUp 远小于
 * 此值；上限只兜「幽灵只进不出」的最坏积累（撤销重投风暴），触顶 = 该提示不排队不映射
 * （标记仍剥离），warn 一次可归因。
 */
const MAX_PENDING_CLIENT_UUID_QUEUE = 32

/** 一条待落盘映射：clientUuid、提交内容摘要与投递形态在 input（排队时刻）入队，userMessage 由 user message_end 捕获。 */
interface PendingUserMapping { // oe-exempt:20261201:framework:模块内部队列项，单实现常态
  clientUuid: string
  digest: string
  /** 提交时 InputEvent.streamingBehavior：非空 = 流式中排队的 steer/followUp 提交，undefined = idle 提交。 */
  streamingBehavior?: InputEvent['streamingBehavior']
  userMessage?: object
}

/** FNV-1a 32 位摘要常量（偏移基数 / 素数 / 十六进制基数）：只做同进程内的提交内容比对，不承担跨进程身份。 */
const FNV_OFFSET_BASIS = 0x811c9dc5
const FNV_PRIME = 0x01000193
const HEX_RADIX = 16

function digestOf(text: string): string {
  let hash = FNV_OFFSET_BASIS
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, FNV_PRIME)
  }
  return (hash >>> 0).toString(HEX_RADIX)
}

/** pi user message 的文本形态（content 字符串或 text 块数组串联），供摘要比对。 */
function messageTextOf(message: unknown): string {
  if (typeof message !== 'object' || message === null || !('content' in message)) return ''
  const content = (message as { content: unknown }).content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (typeof block !== 'object' || block === null || !('type' in block)) return undefined
      const shaped = block as { type: unknown; text?: unknown }
      return shaped.type === 'text' && typeof shaped.text === 'string' ? shaped.text : undefined
    })
    .filter((text): text is string => typeof text === 'string')
    .join('')
}

function extractClientUuid(text: string): string | undefined {
  const matches = [...text.matchAll(new RegExp(TAG_MATCH.source, 'g'))]
  return matches[matches.length - 1]?.[1]
}

/** sessionManager 宿主形态：pi 1.0.0 实装带 getEntries（对象身份反查），测试桩可能只有 getLeafId。 */
interface HostSessionManager {
  getEntries?: () => Array<{ id?: string; message?: unknown }>
  getLeafId?: () => string | null
}

/**
 * 从 sessionManager 按对象身份反查 user message 自身的 entry id（C8-1 平台精确信号）；
 * `getEntries()` 不可用（非 pi 宿主 / 测试桩）返回 undefined，调用方退回 leaf 代理。
 */
function resolveUserEntryId(sessionManager: HostSessionManager | undefined, userMessage: object): string | undefined {
  const getEntries = sessionManager?.getEntries
  if (typeof getEntries !== 'function') return undefined
  const hit = getEntries.call(sessionManager).find((entry) => entry.message === userMessage) // PRUNE-C8-1-IDENTITY-GUARD
  return typeof hit?.id === 'string' && hit.id !== '' ? hit.id : undefined
}

export function registerMsgIdMapper(pi: ExtensionAPI): void {
  // 待落盘映射队列（§2.3 闭包状态隔离）：同一次注册的 input / message_end / flush 钩子共享
  // 本闭包；模块级 let 会在 jiti 双路径加载下分裂实例（写一侧、读另一侧）。
  const pendingMappings: PendingUserMapping[] = []

  pi.on('input', (event: InputEvent) => {
    try {
      if (event.source !== 'rpc') return { action: 'continue' as const }
      const clientUuid = extractClientUuid(event.text)
      if (clientUuid === undefined) return { action: 'continue' as const }
      const submitted = event.text.replace(TAG_STRIP, '').trimEnd()
      // 队列长度上限（prune RV2-4）：超限 warn + 拒新，标记仍剥离（提示照常提交，只是
      // 重载不回填映射）。幽灵只能在撤销重投场景逐条积累，上限兜住最坏内存与错位规模。
      if (pendingMappings.length >= MAX_PENDING_CLIENT_UUID_QUEUE) { // PRUNE5-RV2-4-QUEUE-CAP-GUARD
        logger.warn('pending client-uuid queue at cap; prompt submitted without mapping tracking', {
          detail: `cap=${MAX_PENDING_CLIENT_UUID_QUEUE} clientUuid=${clientUuid}`,
        })
        return { action: 'transform' as const, text: submitted }
      }
      pendingMappings.push({
        clientUuid,
        digest: digestOf(submitted),
        streamingBehavior: event.streamingBehavior, // 归属证据门槛的判定依据（idle 提交为 undefined）
      }) // PRUNE-B4-1-QUEUE-GUARD
      return { action: 'transform' as const, text: submitted }
    } catch (error) {
      logger.error('input hook error', { detail: String(error) })
      return undefined
    }
  })

  pi.on('message_end', (event: MessageEndEvent) => {
    try {
      if (event.message.role !== 'user') return undefined
      const message = event.message as unknown
      if (typeof message !== 'object' || message === null) return undefined
      const digest = digestOf(messageTextOf(message))
      const headIndex = pendingMappings.findIndex((item) => item.userMessage === undefined)
      if (headIndex < 0) return undefined
      // ① 顺序捕获（主形态）：队头摘要命中 = 队头即本条落盘消息。
      if (pendingMappings[headIndex]!.digest === digest) {
        pendingMappings[headIndex]!.userMessage = message
        return undefined
      }
      // ② 惰性跳头（prune RV2-3）：更深的未捕获队列项与落盘 entry 摘要精确匹配 = 队头起
      // 的前缀是永不落盘的幽灵（pi 拒绝 prompt / 撤销收回）——整段清除 + warn 一次后绑定
      // 匹配项。无此证据不动队头（不按 turn 计数定时清除，RV2-4）。
      const deeperIndex = pendingMappings.findIndex((item) => item.userMessage === undefined && item.digest === digest)
      if (deeperIndex > headIndex) {
        pendingMappings.splice(headIndex, deeperIndex - headIndex) // PRUNE5-RV2-3-GHOST-SKIP-GUARD
        logger.warn('purged ghost pending mappings skipped by a deeper exact match', {
          detail: `count=${deeperIndex - headIndex}`,
        })
        pendingMappings[headIndex]!.userMessage = message
        return undefined
      }
      // ③ 顺序捕获兜底：摘要不命中 = pi 在 input 钩子后改写了持久化文本（非流式 prompt
      // 的图片归一化提示追加〔PS-109〕/ `/skill:` 展开为 `<skill …>` 块 / 提示模板展开）。
      // 摘要只作幽灵证据，不作捕获前提（RV2-3：纯摘要捕获让改写类提示永不绑定）。
      // 归属证据门槛：队头是 steer/followUp 排队提交时，本条落盘消息可能不是队头的——
      // extension 注入消息无标记不进队列、又先于排队 prompt drain 落盘，无条件绑定把
      // 队头 clientUuid 错绑到注入消息并经 flush 对象身份反查落盘（队头真实映射永久
      // 丢失）。跳过绑定保留待下一钩子（改写类排队提示的映射就此丢失：重载不回填，
      // 方向安全；队列上限兜底内存）。idle 提交（streamingBehavior undefined）后紧随
      // 落盘的就是本条用户消息，保留顺序捕获。
      if (pendingMappings[headIndex]!.streamingBehavior === undefined) {
        pendingMappings[headIndex]!.userMessage = message // PRUNE5-RV2-3-ORDER-CAPTURE-GUARD
      }
    } catch (error) {
      logger.error('message_end hook error', { detail: String(error) })
    }
    return undefined
  })

  const flush = (ctx: ExtensionContext): void => {
    try {
      const sessionManager = (ctx as { sessionManager: HostSessionManager | undefined }).sessionManager
      // 按队列序消费**已捕获**项：未捕获项（含队头幽灵）不阻塞后继已落盘消息的映射写入；
      // 已捕获项之间保持队列序 = 落盘序（捕获按落盘顺序发生）。已捕获但身份反查尚未出结果
      // （entry 尚未可见）时停止，保持已捕获段「落盘顺序 = 写入顺序」。写入成功才出队
      // （appendEntry 抛错 / 身份未出都保留 pending，下一钩子幂等重试）。leaf 代理一次 flush
      // 至多消费一项（getLeafId 只能指名一个 entry），身份反查可连续消费多项。
      while (pendingMappings.length > 0) {
        const index = pendingMappings.findIndex((item) => item.userMessage !== undefined)
        if (index < 0) break
        const item = pendingMappings[index]!
        // 精确信号优先（对象身份反查）；宿主不带 getEntries（测试桩 / 非 pi 宿主）才退回
        // leaf 代理。
        const identityId = resolveUserEntryId(sessionManager, item.userMessage!)
        const userEntryId = identityId
          ?? (typeof sessionManager?.getEntries !== 'function' ? sessionManager?.getLeafId?.() ?? undefined : undefined)
        if (!userEntryId) break
        pi.appendEntry(ENTRY_TYPE, {
          clientUuid: item.clientUuid,
          userEntryId,
        })
        pendingMappings.splice(index, 1)
        if (identityId === undefined) break
      }
    } catch (error) {
      logger.error('flush error', { detail: String(error) })
    }
  }

  pi.on('message_start', (_event: MessageStartEvent, ctx: ExtensionContext) => flush(ctx))
  pi.on('turn_end', (_event: TurnEndEvent, ctx: ExtensionContext) => flush(ctx))
  pi.on('agent_end', (_event: AgentEndEvent, ctx: ExtensionContext) => flush(ctx))
}
