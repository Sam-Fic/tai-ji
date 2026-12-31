/**
 * quota-call-monitor —— 调用计数驱动的额度刷新判定（quota-call-refresh §G1/G2）。
 *
 * 背景：额度浮层原有四条刷新触发（挂载首查 / 配置变更清缓存 / 10 分钟定时 / hover），
 * 高频调用时两次刷新之间最多隔 10 分钟。本模块把「每 N 次 provider 调用刷一次」的
 * 计数与阈值判定落在 renderer。两个入口共用同一计数器 Map、同一 quota.enabled 过滤、
 * 同一阈值读取与同一触发链（`fetchProviderQuota`）：
 *
 * - 主入口 {@link recordProviderCall}：信号源 = 主会话 assistant `message.message_end`
 *   （一条 = 一次 provider 往返，含 aborted/error 轮），归属 = 帧到达时会话 live state
 *   的 modelId（assistant entry 不自带 model，无自归因数据源）；
 * - 引擎入口 {@link recordEngineCall}：信号源 = subagent/workflow 的
 *   `session.subagentEntriesAppended` 帧 entries 中 assistant message 条数，归属 = 帧
 *   `model`（孙进程自报生效模型，裁决③：禁归因到主 agent 当前模型）。
 *
 * 计数口径（design.md「计数口径」节，逐条对应）：
 * - 计数器按 provider 维度维护「距上次刷新以来的调用数」，非全局单计数（全局计数会把
 *   低调用 provider 的额度也刷掉 → 无效 HTTP 与失败态污染）；
 * - 去重键 = messageId（按会话分区的有界集合，每会话 1024 条 FIFO）——同一 JS 上下文内的重复
 *   投递（ring 回放）不双计；跨重载不去重（计数器与集合同被清零），可能立即触发一次
 *   刷新，属可接受方向（刷新尽力而为，10 分钟定时兜底）；
 * - messageId 缺席 = 键 `${sid}:undefined`（interpreter 未见过 message_start 时帧不带
 *   messageId），同键碰撞至多漏去重一帧，方向安全；
 * - 阈值每次计数事件现读 settings store（无缓存副本）——热变更对下一次计数事件生效；
 * - 归零时机 = markPending 返回 true 时（触发被接受才消费计数）；pending 复用返回
 *   false 时计数保留，在途查询落定后的下一个计数事件重新触发（无紧循环）；
 * - 单帧批量超出阈值的余量丢弃，不进下一周期（刷新尽力而为，不做历史追补）。
 *
 * 全部跳过型过滤、不抛错：任一环节不满足即静默返回（少计方向安全），帧处理链不被
 * 计数逻辑打断。
 */
import type { PiEntry, PiToolCallEntryForm } from '@taiji/shared'
import {
  QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT,
  QUOTA_CALL_REFRESH_THRESHOLD_MAX,
  QUOTA_CALL_REFRESH_THRESHOLD_MIN,
  isAggregationModelRef,
  splitCompositeModelId,
} from '@taiji/shared'
import { getSettingsStore } from '@taiji/core'
import { useSessionLiveStateStore } from '@/stores/session-live-state'
import { useQuotaStore } from '@/stores/quota'
import { fetchProviderQuota } from './useQuotaQuery'

/**
 * 去重集合容量上限（**每会话**的 FIFO 键数上界——长会话帧数线性增长的防泄漏闸）。
 *
 * 必须 ≥ MessageBus stream ring 容量（DEFAULT_RING_CAPACITY = 1000）：message_end 走
 * TOPIC_TABLE fallback = stream 入 ring，重订阅全量回放的帧数上界 = ring 容量；单会话
 * 去重容量小于它时，被淘汰最旧键的重复投递会漏拦截 → 双计 → 伪触发（多发一次真实
 * HTTP，F03-1/F06-1）。1024 = ring 容量 + 余量。
 *
 * 按会话分区（D4-2）：全局单集合时「1024 ≥ 1000」不成立——跨会话噪声同样占键，被回放
 * 会话的键可能被别的会话的噪声挤掉。分区后每个会话独立持有 ring 容量级的键空间，
 * 淘汰只影响本会话更早的键。
 */
const DEDUP_CAPACITY = 1024

/**
 * 距上次刷新以来的调用计数（providerId → count）。
 *
 * taste:allow-no-data-owner W24-EX-C 非 GUI 数据技术结构：调用计数是刷新触发的判定
 * 簿记（阈值达到即归零），不呈现、不落盘、无消费方读取本体——额度数据本体在主表 #72
 * （runtime QuotaService 单写方 + renderer stores/quota.ts）。登记见
 * docs/architecture/data-source-registry.md #72 例外列。
 */
const callCounts = new Map<string, number>()

/**
 * 有界去重集合（sessionId → 该会话的 messageId 集合；每会话 FIFO 淘汰）。
 *
 * taste:allow-no-data-owner W24-EX-C 非 GUI 数据技术结构：重复投递去重簿记，条目为
 * 消息 id 串，非 GUI 数据本体；每会话容量 1024 FIFO 淘汰，进程重载清零。分区键 =
 * 会话 id（D4-2）：全局单集合会被跨会话噪声挤爆。登记见
 * docs/architecture/data-source-registry.md #72 例外列。
 */
const seenCallKeysBySession = new Map<string, Set<string>>()

/** 记录 messageId 进所属会话的去重集合（超容量淘汰本会话最旧键；已存在不改变插入序）。 */
function markSeenCallKey(sessionId: string, messageId: string): boolean {
  let keys = seenCallKeysBySession.get(sessionId)
  if (keys === undefined) {
    keys = new Set<string>()
    seenCallKeysBySession.set(sessionId, keys)
  }
  if (keys.has(messageId)) return false
  keys.add(messageId)
  if (keys.size > DEDUP_CAPACITY) {
    const oldest = keys.values().next().value
    if (oldest !== undefined) keys.delete(oldest)
  }
  return true
}

/** 从 live state 复合 modelId（"provider/modelId"）取 provider 段；非法形态返回 undefined。 */
function providerSegmentOf(modelId: string): string | undefined {
  return splitCompositeModelId(modelId).providerId
}

/**
 * 阈值读取（每次计数事件现读，无缓存副本——热变更对下一次计数事件生效）。
 *
 * 合法性兜底：store 值非正整数 1–10000（NaN/0/负数/非整数——理论不可达，runtime 写侧已
 * 校验、读侧损坏回落缺省；兜底防的是「store 被非协议路径写入」的形态）时回落缺省 50。
 * 没有兜底时 NaN 阈值令 `count < threshold` 恒 false → 每个计数事件都触发（F06-2）。
 */
function readThreshold(): number {
  const raw = getSettingsStore().quotaCallRefresh.value?.config.threshold
  if (typeof raw === 'number'
    && Number.isInteger(raw)
    && raw >= QUOTA_CALL_REFRESH_THRESHOLD_MIN
    && raw <= QUOTA_CALL_REFRESH_THRESHOLD_MAX) {
    return raw
  }
  return QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT
}

/**
 * 主路径计数入口：一条 assistant message_end = 一次 provider 调用。
 *
 * 由 core ROUTE_TABLE 'message.message_end' 条目的 sessionEffect 经
 * useMessageEffects.createInboundEffects 的 onAssistantMessageEnd 调用。
 *
 * @param sessionId 帧归属会话（live state 读模型的键）
 * @param messageId 去重键来源；缺席 = interpreter 未持有 currentMessageId 的帧
 */
export function recordProviderCall(sessionId: string, messageId?: string): void {
  const dbg = (reason: string): void => {
    // 决策留痕（debug 级，默认不输出；TAIJI_AGENT_DEBUG 场景排障「为什么不刷新」用）
    console.debug('[quota-call-monitor] skip', { sessionId, reason })
  }

  // ① 去重：同一 JS 上下文内的重复投递（ring 回放）不双计。缺席 messageId 按
  // 「无可去重键」处理——退化为 `${sid}:undefined` 同键，至多漏去重一帧。
  if (!markSeenCallKey(sessionId, messageId ?? 'undefined')) {
    dbg('dedup')
    return
  }

  // ② live state 读模型。undefined = 显式未知（该会话从未回执/冷读未完成）→ 跳过：
  // 禁止回退其他会话的值，也禁止归因到主 agent 当前模型（裁决③）。
  const modelId = useSessionLiveStateStore().liveStateOf(sessionId)?.modelId
  if (modelId === undefined) {
    dbg('live-state-unknown')
    return
  }
  // 聚合路由虚拟键（aggregation/<routeId>）不归属任何 settings provider 条目——
  // 显式跳过（v1 不展开路由成员；member 的调用由各自的 message_end 单独计数）。
  if (isAggregationModelRef(modelId)) {
    dbg('aggregation-virtual-key')
    return
  }
  const providerId = providerSegmentOf(modelId)
  if (providerId === undefined) {
    dbg('model-ref-malformed')
    return
  }

  // ③ quota.enabled 过滤：未启用额度的 provider 不计数也不触发——不过滤会向 store 写
  // 失败态甚至发真实 HTTP（T2 零触发、store 无失败态）。
  const enabled = getSettingsStore().providers.value.some((p) => p.id === providerId && p.quota?.enabled)
  if (!enabled) {
    dbg('quota-not-enabled')
    return
  }

  // ④ 计数 + 阈值判定。阈值现读（无缓存副本）：配置变更本身不发起 provider 请求，
  // 新阈值对下一次计数事件生效（裁决④ 过渡语义）。
  const count = (callCounts.get(providerId) ?? 0) + 1
  const threshold = readThreshold()
  if (count < threshold) {
    callCounts.set(providerId, count)
    return
  }

  // ⑤ 过阈触发。门 = pending 槽：markPending false = 已有查询在途 → **保留计数**，等在途
  // 查询落定后的下一个计数事件重新触发（触发只由计数事件驱动，无紧循环）。
  // 计数保留 = 本次增量必须先落 Map 再返回：直接 return 会把整批增量丢弃（F03-2/QCR-C07-01，
  // 违反 design.md 计数口径与 api.md 挂点表共同声明的语义）。
  if (!useQuotaStore().markPending(providerId)) {
    callCounts.set(providerId, count) // pending-held-retain: 保留增量（F03-2/QCR-C07-01）
    dbg('pending-held')
    return
  }
  // 槽位已由本次触发占用（pendingHeld=true 交给执行体，避免同一槽被双 claim 后执行体
  // 被自己的并发保护挡掉而永不发请求）；释放仍由执行体 finally 承担。
  callCounts.delete(providerId)
  console.debug('[quota-call-monitor] trigger', { providerId, count, threshold })
  void fetchProviderQuota(providerId, true).catch((e) => {
    // fire-and-forget 触发链的兜底留痕：查询失败已由执行体写 store error（保留旧 data），
    // 此处只防未消费 rejection 噪音
    console.debug('[quota-call-monitor] fetch rejected:', e instanceof Error ? e.message : e)
  })
}

/**
 * 引擎路径计数入口（quota-call-refresh §G2/G3）：subagent/workflow 的 provider 调用。
 *
 * 信号源 = runtime SubagentTee 发布的 `session.subagentEntriesAppended` 帧（经 core
 * ROUTE_TABLE 条目 → useMessageEffects.handleSubagentEntries 并行调本入口）。计数口径 =
 * 帧 `entries` 中 `type==='message' && message.role==='assistant'` 的条数，每条 = 一次
 * provider 调用（与主路径「一条 assistant message_end = 一次调用」同口径）。
 *
 * 归属 = 帧 `model` 字段（子代理生效模型 canonical "provider/id"，由发送侧每子代理
 * 已验证 stamp 随 subagent.raw_stdout `payload.model` → tee 透传：get_state
 * 回执回读播种（先于 assistant entry 定稿）+ set_model switched 回读更新）——**不**是主 agent 当前模型（裁决③：孙进程
 * 生效模型不取主会话模型，用户事后切主 agent 即错配）。
 * `model` 缺席（stamp 未播种 / 旧形态帧）或形态非法（无 `/` 段）→ 整帧跳过（不猜 provider，
 * 少计方向安全）。
 *
 * 无需去重：该帧是 state-no-key topic（不入 ring、无回放，A4 已核实）。
 *
 * @param mainSessionId 帧归属主会话（仅调试留痕，不参与归属判定）
 * @param subagentId record id（仅调试留痕）
 * @param model 帧 model 字段（可缺席）
 * @param entries 帧 entries
 */
export function recordEngineCall(
  mainSessionId: string,
  subagentId: string,
  model: string | undefined,
  entries: Array<PiEntry | PiToolCallEntryForm>,
): void {
  const dbg = (reason: string): void => {
    console.debug('[quota-call-monitor] engine skip', { mainSessionId, subagentId, reason })
  }

  // ① 批量计数：一帧 N 条 assistant message entry = N 次 provider 调用。非 assistant
  // message entry（user/toolResult）与 toolCall overlay 形态不计。
  let calls = 0
  for (const entry of entries) {
    const e = entry as { type?: unknown; message?: { role?: unknown } }
    if (e.type === 'message' && e.message?.role === 'assistant') calls += 1
  }
  if (calls === 0) {
    dbg('no-assistant-entry')
    return
  }

  // ② 归属 = 帧 model 的 provider 段。缺席 / 非法（无斜杠段）→ 整帧跳过（不虚构归属，
  // 也不回退到主 agent 当前模型——裁决③）。
  const providerId = typeof model === 'string' ? providerSegmentOf(model) : undefined
  if (providerId === undefined) {
    dbg('model-missing-or-malformed')
    return
  }
  // 聚合路由虚拟键（aggregation/<routeId>）同主入口显式跳过：v1 不展开路由成员，member 的
  // 调用由各自的帧单独计数（settings 中无该 provider 条目，quota.enabled 亦会自然过滤——
  // 双判据是为与主入口口径一致）。
  if (typeof model === 'string' && isAggregationModelRef(model)) {
    dbg('aggregation-virtual-key')
    return
  }

  // ③ quota.enabled 过滤（同主入口）：未启用额度不计数也不触发。
  const enabled = getSettingsStore().providers.value.some((p) => p.id === providerId && p.quota?.enabled)
  if (!enabled) {
    dbg('quota-not-enabled')
    return
  }

  // ④ 计数 + 阈值判定（与主入口同一 Map、同一阈值读取、同一归零语义：markPending 成功
  // 才消费计数；pending 复用返回 false 时计数保留，等在途落定后的下一个计数事件）。
  const count = (callCounts.get(providerId) ?? 0) + calls
  const threshold = readThreshold()
  if (count < threshold) {
    callCounts.set(providerId, count)
    return
  }

  // ⑤ 过阈触发。门 = pending 槽（与主入口完全一致——含 pending 挡下时保留计数：
  // 批量增量先落 Map 再返回，F03-2/QCR-C07-01）。
  if (!useQuotaStore().markPending(providerId)) {
    callCounts.set(providerId, count) // pending-held-retain: 保留增量（F03-2/QCR-C07-01）
    dbg('pending-held')
    return
  }
  callCounts.delete(providerId)
  console.debug('[quota-call-monitor] engine trigger', { mainSessionId, subagentId, providerId, calls, threshold })
  void fetchProviderQuota(providerId, true).catch((e) => {
    console.debug('[quota-call-monitor] fetch rejected:', e instanceof Error ? e.message : e)
  })
}

