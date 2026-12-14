/**
 * SessionSummaryPublisher —— 会话摘要投影与增量发布单点（E 程序方案 B，design §2）。
 *
 * 计算器分层：纯投影（读事实源 → build → 逐字段 diff → 发帧），合法产出（idle/终态/
 * 零计数）不是错误；不发任何裁决性内容（裁决归各域状态机）。单点意义：投影逻辑散落
 * 各触发点 = 第二事实源复发；「无变化不发」的 diff 是防风暴的根（F3）。
 *
 * 事实源（全部 O(1) 读，fact-check P3）：
 * - 注册表路径：SessionService.toSummary（view + git + sidecar outcome 尾读 + 派生视图
 *   计数 + 挂起表计数 + exited 簿记，M2 dead 投影在 build 内合成）；
 * - 磁盘路径：SessionScanner.summaryOf（scanned meta，收割/冷会话 upsert 用）。
 *
 * 出站契约（F11 删除裁定）：帧走 broker.broadcast 全局通道（wire = shared protocol.ts
 * 'session.summary' / 'session.removed' / 'config.archivesMeta'），**不经 message-bus**
 * （无 seq、无 ring、无 stateSnapshot 回放；TOPIC_TABLE 注释同源，机器检查
 * scripts/check-summary-channel.mjs 断言本模块出站唯一 = broadcast）。丢帧收敛 = 重连 /
 * 进列表页拉取 config.sessions 快照（ADR-0097 拉为主），不重试不排队。
 *
 * diff 缓存生命周期：进程内存态（per-session 上次发布版），无持久化；进程重启即空 =
 * 首个边沿对触达会话重发一次（客户端 upsert 幂等，无害）；删除边沿移除缓存条目。
 *
 * per-notify 异常隔离（design 非功能表第 1 行）：单次投影异常不得沿事件链冒泡打断
 * 消息处理链——try/catch + warn 显形（broadcastSessionListSafe 先例），不反噬调用链。
 *
 * **[已退役] legacyBroadcastSessionList（E 程序 Phase 2 收尾）**：过渡期「每次实际发帧
 * 附带一次 config.sessions 整表广播」已随双壳消费端（core applySummaryUpsert /
 * applySessionRemoved 经 SessionApiPort 增量订阅）接线退役——组合根不再注入（deps 缺省
 * = 纯增量帧形态），config.sessions 帧面收敛为拉取快照职责（sendInitialState + reply）。
 * 可选成员保留 = 退役形态的显式载体（测试护栏沿用），组合根注入回归即防线红
 * （check-summary-channel.mjs 广播面白名单）。
 */
import type { ServerMessage, SessionSummary } from '@taiji/shared'
import type { IManagedSessionView } from './types.js'

/** 帧类型（wire SSOT = shared protocol.ts；此处只做判别字面量的本地窄化）。 */
const SUMMARY_FRAME_TYPE = 'session.summary'
const REMOVED_FRAME_TYPE = 'session.removed'
const ARCHIVES_META_FRAME_TYPE = 'config.archivesMeta'

/** 摘要变化来源（观测日志归因用，不参与 diff/发帧语义）。 */
export type SummaryChangeSource =
  | 'turn-end'
  | 'delivery-accepted'
  | 'occupancy'
  | 'counts'
  | 'pending-ui'
  | 'structural'
  | 'git'
  | 'terminal'
  | 'archive'

/** session.removed 帧的 reason 封闭枚举（wire SSOT = shared protocol.ts）。 */
export type SessionRemoveReason = 'deleted' | 'deleteByCwd' | 'archived' | 'purged'

export interface SessionSummaryPublisherDeps { // oe-exempt:20261215:framework:投影器依赖注入范围（组合根构造期固定，单实现常态——同 SubagentModelGatewayDeps 先例）
  /** 注册表路径 view 查询（在场性判定 + toSummary 输入）。 */
  getSessionView(sessionId: string): IManagedSessionView | undefined
  /** 注册表路径 summary 构造（SessionService.toSummary：含 outcome/exited/counts/pendingUi 投影）。 */
  buildActiveSummary(sessionId: string): SessionSummary | undefined
  /** 磁盘路径 summary 构造（scanned meta；注册表不在册时用——收割/冷会话 upsert）。 */
  buildScannedSummary(sessionId: string): SessionSummary | undefined
  /** 全表侧栏 summary（flushAll 的 O(N) 读源；= listPersistedSessions 平铺）。 */
  listAllSidebarSummaries(): SessionSummary[]
  /** 归档角标（archiveCount 帧级伴随元数据；缺席 = 不携带）。 */
  getArchiveCount?(): number | undefined
  /** 出站：broker.broadcast 全局通道（全部 OPEN 连接；F11 唯一出站形态）。 */
  broadcast(msg: ServerMessage): void
  /** ServerMessage.push 帧 id。 */
  nextPushId(): string
  /**
   * [已退役 Phase 2] 既有 config.sessions 整表广播的过渡注入点（组合根已停止注入——
   * 见模块头注释）。缺省 = 纯增量帧形态；成员保留供测试护栏注入断言过渡行为不再发生。
   */
  legacyBroadcastSessionList?(): void
}

/** 归档域边沿的 upsert 伴随元数据（F14：unarchive 携 archiveCount）。 */
export interface SummaryChangeMeta { // oe-exempt:20261215:framework:帧级伴随元数据契约（archiveCount 携带面，单实现常态）
  archiveCount?: number
}

export interface SessionSummaryPublisher { // oe-exempt:20261215:framework:计算器单点（E 程序 E3：投影器唯一实现 = createSessionSummaryPublisher，第二实现是反目标——DI 面先立供组合根闭包装配与测试替身）
  /** 单会话边沿：build → 与上次发布版逐字段 diff → 有变化才 broadcast（无变化 = 零帧）。 */
  notifySessionChanged(sessionId: string, source: SummaryChangeSource, meta?: SummaryChangeMeta): void
  /** 多会话批量（deleteByCwd / 收割批）：逐会话 diff。 */
  notifySessionsChanged(sessionIds: readonly string[], source: SummaryChangeSource): void
  /** 结构性移除：broadcast session.removed + 缓存条目删除。 */
  notifySessionRemoved(sessionId: string, reason: SessionRemoveReason, archiveCount?: number): void
  /** 结构性移除批量（deleteByCwd）。 */
  notifySessionsRemoved(sessionIds: readonly string[], reason: SessionRemoveReason, archiveCount?: number): void
  /** git 边沿全表 diff（O(N) 读 + 逐会话 diff，无变化零帧——F12 简化裁定）。 */
  flushAll(): void
  /**
   * 归档角标小帧（OQ-2）：压缩开始/结束边沿发布 config.archivesMeta；消费 = 桌面归档
   * 视图（Phase 2 接线）。触发点 #13（压缩完成）的列表内容零变化 → diff 恒空不发
   * summary，角标即时性由本帧承载。
   */
  notifyArchivesMeta(source: SummaryChangeSource): void
}

/** 上次发布版缓存（per-session；进程内存态）。 */
type LastPublishedMap = Map<string, SessionSummary>

/** 逐字段浅比较（undefined 与缺省键等价——序列化后同形）。 */
function summaryEquals(a: SessionSummary, b: SessionSummary): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  const left = a as unknown as Record<string, unknown>
  const right = b as unknown as Record<string, unknown>
  for (const key of keys) {
    if (left[key] !== right[key]) return false
  }
  return true
}

/** 上次发布版缓存实例（模块级单例持有在 createSessionSummaryPublisher 闭包内）。 */
export function createSessionSummaryPublisher(deps: SessionSummaryPublisherDeps): SessionSummaryPublisher {
  const lastPublished: LastPublishedMap = new Map()

  /** 单会话 build：注册表路径优先，磁盘路径兜底（注册表不在册 = 收割/冷会话）。 */
  function buildSummary(sessionId: string): SessionSummary | undefined {
    if (deps.getSessionView(sessionId) !== undefined) {
      return deps.buildActiveSummary(sessionId)
    }
    return deps.buildScannedSummary(sessionId)
  }

  /**
   * 实际发帧（diff 命中后）：session.summary upsert + [过渡] 整表广播。
   * per-notify try/catch 在 notify 入口统一承担（build 阶段异常同样隔离）。
   */
  function publishUpsert(sessionId: string, summary: SessionSummary, meta?: SummaryChangeMeta): void {
    lastPublished.set(sessionId, summary)
    deps.broadcast({
      type: SUMMARY_FRAME_TYPE,
      id: deps.nextPushId(),
      payload: { sessionId, session: summary, ...(meta?.archiveCount !== undefined ? { archiveCount: meta.archiveCount } : {}) },
    })
    deps.legacyBroadcastSessionList?.()
  }

  function notifySessionChanged(sessionId: string, source: SummaryChangeSource, meta?: SummaryChangeMeta): void {
    try {
      const summary = buildSummary(sessionId)
      if (summary === undefined) return // 两路径均不可得（延迟落盘窗口 / 磁盘竞态）：静默跳过，重连拉取收敛
      const previous = lastPublished.get(sessionId)
      if (previous !== undefined && summaryEquals(previous, summary)) {
        // 无变化不发（防风暴根）。归档边沿的 archiveCount 伴随元数据不参与 diff 判定——
        // meta 携带与内容变化正交，diff 空时元数据也不重复发（unarchive 必有内容变化）。
        return
      }
      publishUpsert(sessionId, summary, meta)
    } catch (e) {
      console.warn(`[session-summary-publisher] notifySessionChanged failed (non-blocking, sid=${sessionId}, source=${source}):`, e)
    }
  }

  function notifySessionsChanged(sessionIds: readonly string[], source: SummaryChangeSource): void {
    for (const sid of sessionIds) notifySessionChanged(sid, source)
  }

  function notifySessionRemoved(sessionId: string, reason: SessionRemoveReason, archiveCount?: number): void {
    try {
      lastPublished.delete(sessionId)
      deps.broadcast({
        type: REMOVED_FRAME_TYPE,
        id: deps.nextPushId(),
        payload: { sessionId, reason, ...(archiveCount !== undefined ? { archiveCount } : {}) },
      })
      deps.legacyBroadcastSessionList?.()
    } catch (e) {
      console.warn(`[session-summary-publisher] notifySessionRemoved failed (non-blocking, sid=${sessionId}, reason=${reason}):`, e)
    }
  }

  function notifySessionsRemoved(sessionIds: readonly string[], reason: SessionRemoveReason, archiveCount?: number): void {
    for (const sid of sessionIds) notifySessionRemoved(sid, reason, archiveCount)
  }

  function flushAll(): void {
    // git 边沿全表 diff（F12 简化裁定）：逐会话走 notifySessionChanged 的 diff（无变化零帧）。
    // 批量边沿本身不抛（notify 内部隔离），本方法无额外编排。
    try {
      const summaries = deps.listAllSidebarSummaries()
      for (const summary of summaries) {
        const sid = summary.id
        const previous = lastPublished.get(sid)
        if (previous !== undefined && summaryEquals(previous, summary)) continue
        publishUpsert(sid, summary)
      }
    } catch (e) {
      console.warn('[session-summary-publisher] flushAll failed (non-blocking):', e)
    }
  }

  function notifyArchivesMeta(source: SummaryChangeSource): void {
    try {
      const archiveCount = deps.getArchiveCount?.()
      if (archiveCount === undefined) return // 归档服务未注入（旧装配）：帧缺省，角标消费方按 0 隐藏
      deps.broadcast({
        type: ARCHIVES_META_FRAME_TYPE,
        id: deps.nextPushId(),
        payload: { archiveCount },
      })
      deps.legacyBroadcastSessionList?.()
    } catch (e) {
      console.warn(`[session-summary-publisher] notifyArchivesMeta failed (non-blocking, source=${source}):`, e)
    }
  }

  return {
    notifySessionChanged,
    notifySessionsChanged,
    notifySessionRemoved,
    notifySessionsRemoved,
    flushAll,
    notifyArchivesMeta,
  }
}
