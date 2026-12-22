/**
 * 运行日志事件推送的类型定义（event-push-channel 协议范围）。
 *
 * 契约两端：
 *   - 写侧（生产）：@zhushanwen/pi-subagent-workflow 壳层（src/host/log-reporter.ts）
 *     监听 subagent-core 的运行日志落盘出口回调（notifyLogAppended），经 select
 *     通道带回执推送；
 *   - 读侧（消费）：taiji runtime event-adapter 的 marker 路由分支 → log-report-router
 *     → SessionEventProjection（applyLogReport：seq 缺口判定 → 缺口触发本地补读 → fold）。
 *
 * 语义锚点（设计 §3.3）：推送报告只携带事件本体（事件信封自带 seq），不另设水位协商
 * ——消费方 per 文件持两个水位（字节偏移 = 补读起点、已折叠最大 seq = 去重判据），
 * 重复投递由域 fold 的 seq 单调检查构造性幂等。确认回执 = runtime 同步 fold 应用后
 * resolve（回执 = 「已应用」而非「已接收」）。
 */

/**
 * 运行日志域词表（单 marker 载荷判别字段——设计 §3.4 D2：推送方/接收方/通道语义同构，不拆双 marker）。
 * - run / record：旧 workflow2 / subagent 域（runtime 旧 sink 消费）；
 * - workflow-next：workflow 域重做 next 的 run 事件推送（B5/G5-3；runtime 新投影消费，
 *   帧所有权判据 = domain，命中即整帧归新域不落旧 sink）。
 */
export type SubagentLogDomain = 'run' | 'record' | 'workflow-next'

/**
 * 单条运行日志事件（run 域 = run log 行 / 子代理域 = 子代理事件行——域内
 * 词表校验归读侧与文件行同一解析器，本层只校验跨域共同信封）。
 */
export interface SubagentRunLogEvent { // oe-exempt:20261003:framework:跨进程 marker 通道 wire 协议契约（形状检查消费，协议类型先立）
  /** 事件类型（域词表成员资格由读侧按域校验）。 */
  type: string
  /** 事件时点（ms epoch；信封必填）。 */
  ts: number
  /**
   * 运行日志行序号（写入方 JsonlEventStream.append 统一分配）。缺省 = W1 前存量
   * 无 seq 行（设计 §3.3 兼容条款：无 seq 事件不参与缺口判定，fold 按状态机语义幂等）。
   */
  seq?: number
  /** 域内载荷字段原样透传（写侧 = 刚落盘的行对象，无二次塑形）。 */
  [key: string]: unknown
}

/**
 * 单帧运行日志事件报告（pi 进程 → runtime，经 select 通道，title = SUBAGENT_LOG_MARKER，
 * options = [JSON.stringify(本形状)]）。单帧只覆盖一个文件（fileKey 单数——设计 §3.4：
 * fileKey = runId 或 sa-id；多文件积压由写侧按组逐帧发送）。
 */
export interface SubagentLogReport { // oe-exempt:20261003:framework:跨进程 marker 通道 wire 协议契约（单帧报告形状，协议类型先立）
  /** 事件所属域（run / 子代理判别）。 */
  domain: SubagentLogDomain
  /** 文件键：run 域 = runId，子代理域 = 子代理 id（sa-id）。 */
  fileKey: string
  /** 本帧事件（写入序；写侧落盘提交点之后的增量批次）。 */
  events: SubagentRunLogEvent[]
  /**
   * 上报所属 session（ctx.sessionManager.getSessionId()）。pi 延迟写入窗口内可能取
   * 不到——缺席时消费方按无法归属丢弃整帧（不 fold 不 ack），不视为协议错误
   * （归属权威 = 连接的 sessionId，本字段只作在场性判据）。
   */
  sessionId?: string
  /** 产生时点（ms epoch，pi 进程内取值）。诊断/乱序排查用，消费方不依赖其单调性。 */
  emittedAt: number
}

/**
 * select 通道的确认回包（runtime event-adapter 处理完帧后 resolve 给 pi 侧的
 * JSON 字符串）。回执语义 = 「已应用」（runtime 同步完成 fold 应用后 resolve，
 * 设计 §3.4 D7 生效回执）——写侧非本字符串即未确认：首败 warn 留证 + 缓冲丢弃
 * 不重推（完整性由消费方 seq 缺口补读收敛，设计 §3.3 D5）。
 */
export const LOG_REPORT_ACK = '{"ack":true}' as const

/** 运行时形状检查（信任边界：帧内容来自 select 通道 payload，LLM/外部可控 JSON）。 */

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** 单事件信封检查：type 非空串、ts 有限数值、seq 缺省或正安全整数。 */
function isSubagentRunLogEvent(v: unknown): v is SubagentRunLogEvent {
  if (!isRecord(v)) return false
  if (typeof v.type !== 'string' || v.type === '') return false
  if (typeof v.ts !== 'number' || !Number.isFinite(v.ts)) return false
  if (v.seq !== undefined && (typeof v.seq !== 'number' || !Number.isSafeInteger(v.seq) || v.seq < 1)) {
    return false
  }
  return true
}

/**
 * SubagentLogReport 形状检查：domain 落域词表、fileKey 非空串、events 逐条
 * 过信封检查、sessionId 缺席或 string。event-adapter 路由分支消费；非法帧返回
 * false（调用方丢弃，不 fold 不 ack）。
 */
export function isSubagentLogReport(v: unknown): v is SubagentLogReport {
  if (!isRecord(v)) return false
  if (v.domain !== 'run' && v.domain !== 'record' && v.domain !== 'workflow-next') return false
  if (typeof v.fileKey !== 'string' || v.fileKey === '') return false
  if (!Array.isArray(v.events)) return false
  for (const event of v.events) {
    if (!isSubagentRunLogEvent(event)) return false
  }
  if (typeof v.emittedAt !== 'number') return false
  if (v.sessionId !== undefined && typeof v.sessionId !== 'string') return false
  return true
}

/** 确认回包形状检查（pi 侧 reporter 消费——非本字符串即未确认）。 */
export function isLogReportAck(v: unknown): v is typeof LOG_REPORT_ACK {
  return v === LOG_REPORT_ACK
}
