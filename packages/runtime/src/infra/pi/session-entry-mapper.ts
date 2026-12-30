/**
 * mapSessionEntries — session entry → 伪消息映射的共享单点（converter M1）。
 *
 * 把 pi session JSONL entry 数组映射为三类产物，供 RPC/文件两条历史读取链路共用：
 * - messages：五类 entry（message 透传 / compaction / branch_summary / model_change / custom_message）转成的伪消息，
 *   role 集合与 RPC get_messages 返回对齐，供 convertPiHistory 单点消费（AGENTS.md 关键规则 9）。
 * - entryIds：与 messages 平行对齐的来源 entry id（替代旧 __entryId 注入，M1 不再塞消息体）。
 * - customDataEntries：纯数据 custom entry（type:'custom'，不进 LLM 上下文），按需读取。
 *
 * M1 只建 mapper + 类型 + SSOT，不接入 rebuildHistoryFromEntries / getHistoryFromFilePath（M2/M3 才接入）。
 *
 * 映射逻辑整体迁移自 session-history.ts mapEntriesToPiMessages（逻辑不重新发明），差异：
 * ① 不注入 __entryId（改平行 entryIds 数组）；
 * ② display 覆写归 shared `resolveNoticeDisplay` 单点判别（判据 = extension-protocol 系统消息
 *    登记表），本文件不再维护 customType 集合。
 *
 * 为什么必须是共享单点（教训）：曾因 RPC/文件两路各自维护 entry 筛选实现，覆盖倒挂——
 * RPC 路径只放行 message + client-msg-id，compaction/branch_summary/custom_message 三类
 * 被丢弃（活跃重开丢压缩记录），离线文件路径反而完整；修一处漏一处的循环正是本次收敛
 * 单点的动因（「判别前置到数据入口，下游不做二次猜测」）。新增 entry 类型只改此处。
 */
import type { Message } from '@taiji/shared'
import type { PiSessionEntry, PiSessionCustomEntry } from './pi-protocol.js'
import type { PiSessionCustomMessageEntry } from './pi-session-data.js'
import { resolveNoticeDisplay } from '@taiji/shared'

/** 单条映射落点：伪消息 + 来源 entry id 平行入列（messages[i] ↔ entryIds[i] 不错位）。 */
function pushMapped(messages: unknown[], entryIds: string[], id: string, message: unknown): void {
  messages.push(message)
  entryIds.push(id)
}

/** 条件 timestamp 字段（RT-3#6：畸形 timestamp 省略字段而非注入 NaN / Date.now()）。 */
function tsField(ts: number | undefined): { timestamp: number } | undefined {
  return ts !== undefined ? { timestamp: ts } : undefined
}

/** custom_message case 体：display 覆写（归 shared `resolveNoticeDisplay` 单点，链路 = 'reload'）
 *  + 畸形降级（content 非字符串 → 空串）。覆写语义见函数内注释。 */
function pushCustomMessageEntry(
  messages: unknown[],
  entryIds: string[],
  entry: PiSessionCustomMessageEntry,
  entryTs: (timestamp: unknown) => number | undefined,
): void {
  // display 归 shared 单点判别（判据 = extension-protocol 系统消息登记表），链路 = 'reload'
  // （历史映射：本 mapper 是 RPC（entry-tree-builder）与文件（session-history）两条 reload
  //   路径的共享单点，覆写在此做即覆盖全部 reload 链路）：
  //   完成通知类（audience='result'）→ 恒隐藏（用户可见形态由 core 折叠聚合行承担）；
  //   subagent-directive → 解析成功才显示（畸形降级隐藏，与 live 侧解析失败不广播对称）
  //     ——live 侧不覆写（可见气泡由广播 overlay 产出），故本判定只覆盖 reload；
  //   其余按登记值 / 持久化值透传。
  // 历史缺陷是三处各写一套覆写且语义相反，现已收敛到 shared（apply-entry 与 store overlay
  // 同源；core 侧传 'live'，本文件传 'reload'）。
  const display = resolveNoticeDisplay(entry.customType, entry.display, entry.details, 'reload')
  pushMapped(messages, entryIds, entry.id, {
    role: 'custom',
    customType: entry.customType,
    // 畸形降级：content 非字符串时默认空串（session JSONL 截断/损坏不抛错）
    content: typeof entry.content === 'string' ? entry.content : '',
    details: entry.details,
    display,
    ...tsField(entryTs(entry.timestamp)),
  })
}

/** mapSessionEntries 返回类型。 */
export interface MappedSessionEntries {
  /** 五类 entry 转成的伪消息数组（供 convertPiHistory 消费）。 */
  messages: unknown[]
  /** 与 messages 平行对齐的来源 entry id（entryIds[i] = messages[i] 来源 entry 的 id）。 */
  entryIds: string[]
  /** 纯数据 custom entry（type:'custom'，不进 messages / LLM 上下文）。 */
  customDataEntries: PiSessionCustomEntry[]
}

/**
 * ISO timestamp → ms；畸形处理（RT-3#6，M7）：
 * - 非字符串（缺失/类型错）→ undefined；
 * - `new Date(str).getTime()` 非有限值（无法解析的畸形串）→ undefined；
 * - 两种情况各记一次 warn（按本次映射聚合，见 mapSessionEntries / applyEntryEndTimes）。
 *
 * 为什么禁用旧兜底 `Date.now()`：用当前时刻伪装原始时刻会让畸形数据不可追溯
 * （排序/时长计算拿到的是「读取时刻」而非「发生时刻」），NaN 更会穿透到
 * endedAt/时长计算并广播（且 NaN 进 liftHistoryToEntries 的 `new Date(NaN).toISOString()`
 * 直接抛 RangeError）。undefined 语义 = 「该 entry 无可用时刻」——mapSessionEntries 侧
 * 省略 timestamp 字段（消费侧 lift 的缺失兜底单点落定），applyEntryEndTimes 侧不回填
 * （消费侧回退消息体 timestamp，与「缺席 entry」既有降级一致）。
 */
function toMs(timestamp: unknown): number | undefined {
  if (typeof timestamp !== 'string') return undefined
  const ms = new Date(timestamp).getTime()
  return Number.isFinite(ms) ? ms : undefined
}

/** toMs 的畸形计数 + 聚合 warn（每次映射一条，畸形数据需人工修文件）。 */
class MalformedTimestampTracker {
  private count = 0

  note(): void {
    this.count++
  }

  warnIfAny(context: string): void {
    if (this.count > 0) {
      console.warn(`[session-entry-mapper] ${context}: ${this.count} entry/entries with missing or malformed timestamp — treated as absent (no fabricated time)`)
    }
  }
}

/**
 * 用 entry 时间戳回填 assistant 消息的 `Message.endedAt`（消息产出结束时刻）。
 *
 * 为什么需要独立回填步（而不在 reducer 里派生）：entry 时间戳是**持久化链路专有**数据——
 * pi 在 `appendMessage`（message_end 之后）才写 entry，故 entry.timestamp ≈ 该 assistant
 * 消息产出结束；live 链路的合成 entry.timestamp 同义（= 运行时到达时刻 ≈ pi appendMessage
 * 落盘时刻，见 event-adapter handleMessageEnd 的 [chat-flow-consistency D3 修正]）。若把
 * 已回填字段进 reducer，live 侧 `Date.now()` 与 reload 侧 entry 时间戳的毫秒差会直接打穿
 * store 级 live≡reload 等价性断言（apply-entry 两路喂入必须逐字节同构）。故保持 reducer
 * 纯净，本函数只在历史转换产物上做一层展示字段回填，与 `backfillSegments` 同一层级
 * （同为 reload 专属增强）。
 *
 * 语义与降级：
 * - 只处理 assistant 消息（user/system 无「产出结束」语义，不再让「已工作」时长被 system
 *   消息时间戳污染）。
 * - 关联键 = `Message.piEntryId` ↔ `entry.id`（转换时经平行 entryIds 回填，见 MF5）。
 * - `entry.timestamp < message.timestamp`（时钟回拨/畸形数据）→ 不回填，消费侧回退 timestamp。
 * - 缺席 entry（截断窗口）→ 不写，消费侧回退 timestamp（与修复前行为等价）。
 *
 * 回溯性：entry 时间戳一直在 session JSONL / get_entries 里，历史 session 无需迁移即修好
 * 「单条 assistant 的 turn 恒显 1s」问题。
 */
export function applyEntryEndTimes(messages: Message[], entries: PiSessionEntry[]): void {
  const endTimeByEntryId = new Map<string, number>()
  const malformed = new MalformedTimestampTracker()
  for (const entry of entries) {
    if (entry.type !== 'message' || typeof entry.id !== 'string') continue
    const ms = toMs(entry.timestamp)
    if (ms === undefined) {
      // 畸形/缺失 timestamp：不回填（消费侧回退消息体 timestamp），计数显形（RT-3#6）
      malformed.note()
      continue
    }
    endTimeByEntryId.set(entry.id, ms)
  }
  malformed.warnIfAny('applyEntryEndTimes')
  if (endTimeByEntryId.size === 0) return
  for (const msg of messages) {
    if (msg.role !== 'assistant' || msg.piEntryId === undefined) continue
    const endTime = endTimeByEntryId.get(msg.piEntryId)
    if (endTime !== undefined && endTime >= msg.timestamp) msg.endedAt = endTime
  }
}

/**
 * 活跃路径裁剪纯函数（message-revoke U6a；导出 SSOT——runtime 派生读者按 census §4.1
 * 复用本函数，不自含重复实现）。
 *
 * 语义：pi session 文件是 append-only 树（每个 entry 带 parentId，根为 null；pi 全部
 * append* 统一 `parentId = this.leafId` 追加）；模型/对话流视角的「活跃上下文」= 从叶子
 * 沿 parentId 回溯到根的链（pi 树重放规则：重启后叶子 = 文件最后一条 entry——PS-60
 * 实锚 dist/core/session-manager.js:673 `_buildIndex` 文件序循环置 leafId=entry.id、
 * :616 `_setSessionFile` 加载路径）。撤回
 * （navigateTree 回退）后被撤子树仍在文件里（审计保留）但不在活跃路径上——本函数把
 * entries 映射为活跃路径子集，供历史重建链喂入既有映射（被撤分支不渲染，G2 二分的
 * 「未来状态随树」路径）。
 *
 * 契约：
 * - leafId === undefined → 原数组原样返回（同一引用）：缺省 = 现行为（全文件），
 *   既有无分支 session 行为构造性不变；
 * - leafId 不在 entries 的 id 集合中 → warn 后原样返回（fail-safe：leafId 与 entries
 *   不匹配属上游异常，宁可多显示也不清空历史）；
 * - 病态树降级：无父链接（parentId null / 非 string）的 entry 多于一个 → warn 后原样
 *   返回。合法 pi 文件恰一个根（首条 entry）；多根 = 文件损坏/非 pi 产出，活跃路径
 *   语义未定义，退回裁剪前行为（顺带覆盖截断链路的中间损坏形态——断链残根同判）；
 * - 输出保持输入顺序（文件序 = 根→叶正序），只做成员过滤不做重排；
 * - 回溯链在 parentId === null（到达根）、parentId 指向集合外节点（增量/截断窗口的
 *   正常边界，如尾读窗口首条的父亲在窗口外）时终止；环状 parentId（文件损坏）由
 *   已访问集防御，不死循环。
 *
 * 泛型结构约束宽松（id/parentId 运行时校验）：调用方可能持 port 收窄类型（如
 * get_entries 响应的域内收窄）而非完整 PiSessionEntry——按原类型透传；id 非 string 的
 * entry 不可被索引/命中，不在活跃路径上（派生视图语义，非垃圾容忍契约）。
 */
export function computeActivePathEntries<T extends { id?: unknown; parentId?: unknown }>(
  entries: T[],
  leafId: string | undefined,
): T[] {
  if (leafId === undefined) return entries
  const entryById = new Map<string, T>()
  let rootLikeCount = 0
  for (const e of entries) {
    if (typeof e.id !== 'string') continue
    entryById.set(e.id, e)
    if (typeof e.parentId !== 'string') rootLikeCount++
  }
  if (!entryById.has(leafId)) {
    console.warn(
      `[session-entry-mapper] computeActivePathEntries: leafId ${leafId} not found among ${entries.length} entries — skipping active-path trim (unexpected response shape; showing full set)`,
    )
    return entries
  }
  if (rootLikeCount > 1) {
    console.warn(
      `[session-entry-mapper] computeActivePathEntries: ${rootLikeCount} entries without parent link (valid pi tree has exactly one root) — skipping active-path trim (malformed tree; showing full set)`,
    )
    return entries
  }
  const active = new Set<string>()
  let cursor: string | undefined = leafId
  while (cursor !== undefined && !active.has(cursor)) {
    const e = entryById.get(cursor)
    if (e === undefined) break // 父节点在集合外（窗口边界/文件损坏）→ 链终止
    active.add(cursor)
    cursor = typeof e.parentId === 'string' ? e.parentId : undefined
  }
  return entries.filter((e) => typeof e.id === 'string' && active.has(e.id))
}

/**
 * 把 pi session JSONL entry 数组映射为 { messages, entryIds, customDataEntries }。
 *
 * [message-revoke U6a] leafId 可选参数：提供时先经 computeActivePathEntries 裁剪为活跃
 * 路径再映射（裁剪收在这一共享单点，保证各读取链 by construction 一致）；缺省 = 原样
 * 全文件映射。
 *
 * 映射规则（迁移自 mapEntriesToPiMessages）：
 * - message → 透传 message 体（不注入 __entryId，改用平行 entryIds）
 * - compaction → { role:'compactionSummary', summary, tokensBefore, timestamp }
 * - custom_message → { role:'custom', customType, content, details, display, timestamp }；
 *   display 归 shared `resolveNoticeDisplay` 单点判别（判据 = extension-protocol 系统消息
 *   登记表），本文件不再维护 customType 集合——完成通知类（audience='result'）恒隐藏、
 *   subagent-directive 按 dualReader 例外覆写为可见（解析成功才放行），其余按登记值 /
 *   持久化值透传
 * - branch_summary → { role:'branchSummary', summary, fromId, timestamp }
 * - model_change → { role:'modelChange', provider, modelId, timestamp }（wire 伪角色：lift 时
 *   还原成专用 entry 喂 reducer；不映射则重开后模型切换行消失）
 * - custom → 进 customDataEntries（不进 messages）
 * - 其余（label/session_info 等未建模类型）→ 跳过
 *
 * 畸形降级：custom_message 无 content → 默认空串，不抛错（session JSONL 可能被截断/损坏）。
 */
export function mapSessionEntries(entries: PiSessionEntry[], leafId?: string): MappedSessionEntries {
  // [message-revoke U6a] 活跃路径裁剪：leafId 缺省时 computeActivePathEntries 原样返回
  //（同一引用），既有调用零开销零行为变化
  const scoped = computeActivePathEntries(entries, leafId)
  const messages: unknown[] = []
  const entryIds: string[] = []
  const customDataEntries: PiSessionCustomEntry[] = []
  const malformed = new MalformedTimestampTracker()

  // RT-3#6：entry timestamp 畸形（非字符串/不可解析）→ 省略 timestamp 字段而非注入
  // NaN/Date.now()（NaN 会打穿消费链，Date.now() 伪装原始时刻不可追溯）；缺失兜底由
  // liftHistoryToEntries 的单点（typeof number ? : Date.now()）落定，语义同迁移前。
  const entryTs = (timestamp: unknown): number | undefined => {
    const ms = toMs(timestamp)
    if (ms === undefined) malformed.note()
    return ms
  }

  for (const entry of scoped) {
    switch (entry.type) {
      case 'message': {
        // 透传 message 体（不注入 __entryId，改用平行 entryIds）
        pushMapped(messages, entryIds, entry.id, entry.message)
        break
      }
      case 'compaction': {
        pushMapped(messages, entryIds, entry.id, {
          role: 'compactionSummary',
          summary: entry.summary,
          tokensBefore: entry.tokensBefore,
          ...tsField(entryTs(entry.timestamp)),
        })
        break
      }
      case 'model_change': {
        // 模型切换记录：映射为 wire 伪角色 modelChange，liftHistoryToEntries 还原成专用 entry，
        // 与尾读确认路径携带的 model_change entry 走 reducer 同一分支
        pushMapped(messages, entryIds, entry.id, {
          role: 'modelChange',
          provider: entry.provider,
          modelId: entry.modelId,
          ...tsField(entryTs(entry.timestamp)),
        })
        break
      }
      case 'custom_message':
        pushCustomMessageEntry(messages, entryIds, entry, entryTs)
        break
      case 'context_edit': {
        // pi 1.0.0 上下文编辑（pi 1.8.0 auto-retry 链路对失败 attempt 的省略记录）。
        // [auto-retry-aggregate 方案 A] 不再丢弃：映射为 wire 伪角色 contextEdit，
        // liftHistoryToEntries 还原成专用 entry 喂 reducer（与 modelChange 同模式）——
        // 重放链据此把被省略的 error message 标记 retryOmitted（live ≡ reload 规则 9：
        // live 侧尾读确认帧直通同一 reducer 分支）。replacement 原样透传（reducer 只
        // 消费 null 省略形态）。目标 entry（被省略的 error message）与 context_edit 在
        // pi 落盘序中恒相邻（同 turn 内），窗口分页按 turn 边界切不会分离两者。
        pushMapped(messages, entryIds, entry.id, {
          role: 'contextEdit',
          targetId: entry.targetId,
          replacement: entry.replacement,
          ...tsField(entryTs(entry.timestamp)),
        })
        break
      }
      case 'branch_summary': {
        pushMapped(messages, entryIds, entry.id, {
          role: 'branchSummary',
          summary: entry.summary,
          fromId: entry.fromId,
          ...tsField(entryTs(entry.timestamp)),
        })
        break
      }
      case 'custom': {
        // 纯数据 entry，不进 messages / LLM 上下文，由消费侧按需读取（如 client-msg-id 映射）
        customDataEntries.push(entry)
        break
      }
      default: {
        // label / session_info / 未建模类型 → 跳过
        break
      }
    }
  }

  malformed.warnIfAny('mapSessionEntries')

  return { messages, entryIds, customDataEntries }
}
